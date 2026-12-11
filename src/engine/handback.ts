/**
 * "Before you hand it back": the checks a technician runs before returning a computer, and the job report
 * the customer takes home. The facts come from src/main/jobprobe.ts (all read-only); this file only turns
 * them into plain-language results and the report's HTML, so both can be tested anywhere.
 */
import { Change, compareSnapshots, FileComparison, MachineSnapshot, SECURITY, SecurityKey, shortName } from './snapshot';

export interface HandbackFacts {
  platform: string;
  elevated: boolean;
  online: boolean | null;
  driveHealthy: boolean | null;
  freePercent: number | null;
  restartPending: boolean | null;
  /** ISO date Windows Update is paused until, or null. */
  updatesPausedUntil: string | null;
  /** In Safe Mode now, or set to start in Safe Mode every time (Windows). */
  safeMode: boolean | null;
  /** BitLocker is on but its protection is suspended (Windows). */
  bitlockerSuspended: boolean | null;
  /** Blue screens, kernel panics or sudden power losses since check-in. */
  crashesSince: number | null;
  batteryPercent: number | null;
  /** Tools MendKit installed during this job that are still installed. */
  toolsInstalled: string[];
  /** Settings MendKit changed during this job (tweaks) that are still changed. */
  settingsChanged: string[];
}

export interface Check {
  id: string;
  level: 'good' | 'info' | 'attention' | 'problem' | 'skipped';
  title: string;
  /** For the technician: what was found and what to do about it. */
  message: string;
  /** For the customer's report: what was found, without the technician's instructions. */
  report?: string;
  /** A screen or tool that helps: undo, space, updates, crash. */
  action?: string;
  items?: string[];
}

export interface ManualItem {
  id: string;
  text: string;
  platforms?: string[];
  /** Shown only when the check-in lists accessories; {accessories} is replaced by them. */
  needsAccessories?: boolean;
  screen?: string;
}

const ORDER = ['problem', 'attention', 'skipped', 'info', 'good'];

type Add = (c: Check) => void;

/** Security settings as they are now, judged against check-in where that is known. */
function securityChecks(platform: string, before: MachineSnapshot | null, after: MachineSnapshot, add: Add): void {
  const keys: SecurityKey[] = platform === 'win32' ? ['antivirus', 'firewall', 'activated', 'encryption', 'autoLogin', 'uac'] : platform === 'darwin' ? ['firewall', 'gatekeeper', 'sip', 'encryption', 'autoLogin'] : ['firewall', 'encryption', 'autoLogin'];
  for (const key of keys) {
    const now = after.security[key];
    const was = before?.security[key];
    const s = { ...SECURITY[key], name: shortName(key), title: SECURITY[key].name };
    if (typeof now !== 'boolean') continue;
    if (now === s.good) {
      const text = key === 'autoLogin' ? 'Automatic sign-in is off: the computer asks for the password.' : key === 'activated' ? 'Windows is activated.' : `${s.name} is on.`;
      add({ id: key, level: 'good', title: s.title, message: text, report: text });
      continue;
    }
    const changed = typeof was === 'boolean' && was === s.good;
    if (key === 'autoLogin') {
      add(changed
        ? { id: key, level: 'problem', title: s.title, message: 'Automatic sign-in was turned on during the repair. Turn it off so the computer asks for the password again, unless the customer asked for it.', report: 'Automatic sign-in is on: the computer starts without asking for a password.' }
        : { id: key, level: 'attention', title: s.title, message: `Automatic sign-in is on, so anyone who turns the computer on gets in${was === true ? ' (it was on at check-in too)' : ''}. Ask the customer whether they want it.`, report: `Automatic sign-in is on${was === true ? ', as it was when the computer came in' : ''}: the computer starts without asking for a password.` });
    } else if (key === 'encryption') {
      add(changed
        ? { id: key, level: 'problem', title: s.title, message: 'The drive was encrypted at check-in and is not now. Turn encryption back on, and give the customer the new recovery key.', report: 'The drive was encrypted when the computer came in and is not encrypted now.' }
        : { id: key, level: 'info', title: s.title, message: `The drive is not encrypted${was === false ? ', as at check-in' : ''}. Mention it to the customer if the computer is a laptop.`, report: 'The drive is not encrypted. Encryption protects your files if the computer is lost or stolen.' });
    } else if (key === 'uac') {
      // Often turned off on purpose during the repair (Tweaks, "Turn off the permission prompts"): always flagged.
      add({ id: key, level: 'problem', title: s.title, message: `The permission prompt (UAC) is off${changed ? ' since check-in' : ''}, so programs change Windows without asking. Turn it back on: Tweaks, Security, untick "Turn off the permission prompts (UAC) while you work".`, report: 'Windows does not ask before programs make changes (UAC is set to never notify, or off).' });
    } else if (key === 'activated') {
      add({ id: key, level: changed ? 'problem' : 'attention', title: s.title, message: changed ? 'Windows was activated at check-in and is not now. Activate it again (Settings, System, Activation) before handing it back; a hardware change can cause this.' : 'Windows is not activated. Check Settings, System, Activation, and tell the customer.', report: 'Windows is not activated. Settings, System, Activation shows why.' });
    } else {
      add({ id: key, level: changed ? 'problem' : 'attention', title: s.title, message: changed ? `${s.name} was on at check-in and is off now. Turn it back on before handing the computer back.` : `${s.name} is off${was === false ? ' (it was off at check-in too)' : ''}. Turn it on unless the customer has a reason to keep it off.`, report: `${s.name} is off${was === false ? ', as it was when the computer came in' : ''}.` });
    }
  }
}

/** Comparison results that belong among the hand-back checks: the customer's files and anything that got worse. */
const FROM_COMPARISON = ['files-missing', 'folders-unreadable', 'files-kept', 'accounts-added', 'admins-added', 'devices-new', 'apps-removed', 'printers-removed', 'drive'];

/**
 * The automatic hand-back checks, worst first. `files` is the file comparison with the check-in snapshot,
 * when there is one: missing files and new accounts are part of the checks.
 */
export function handbackChecks(f: HandbackFacts, before: MachineSnapshot | null, after: MachineSnapshot, files: FileComparison | null, now = new Date()): Check[] {
  const out: Check[] = [];
  const add: Add = (c) => out.push(c);
  const win = f.platform === 'win32';

  // The customer's files first: the one thing that cannot go wrong.
  if (!before) add({ id: 'files', level: 'skipped', title: 'Customer files', message: 'No check-in snapshot was taken, so there is nothing to compare the files with. Take one at check-in next time.', report: 'Not compared: no snapshot was taken when the computer came in.' });
  if (before) {
    const forCustomer = new Map(compareSnapshots(before, after, files, 'customer').map((c) => [c.id, c.message]));
    for (const c of compareSnapshots(before, after, files, 'technician')) {
      if (FROM_COMPARISON.includes(c.id)) add({ id: c.id, level: c.level, title: c.title, message: c.message, report: forCustomer.get(c.id), items: c.items });
    }
  }
  const driveFromComparison = out.some((c) => c.id === 'drive');

  if (f.online === true) add({ id: 'online', level: 'good', title: 'Internet', message: 'This computer is connected to the internet.', report: 'Connects to the internet.' });
  else if (f.online === false) add({ id: 'online', level: 'attention', title: 'Internet', message: 'No internet connection right now. If it is not on the customer\'s own network yet, check it connects once it is home.', report: 'Not connected to the internet when checked (it may not have been on your network yet).' });

  if (f.driveHealthy === false && !driveFromComparison) add({ id: 'drive', level: 'problem', title: 'Drive health', message: 'The drive reports a problem. Make sure the customer knows, and that their files are backed up.', report: 'The drive reports a problem. Keep a backup of your files and plan to replace the drive.' });
  else if (f.driveHealthy === true) add({ id: 'drive', level: 'good', title: 'Drive health', message: 'The drive reports no problems.', report: 'The drive reports no problems.' });

  if (f.freePercent !== null) {
    const p = Math.round(f.freePercent);
    add(p < 5 ? { id: 'space', level: 'problem', title: 'Free space', message: `Only ${p}% of the drive is free. Free up space before handing it back: updates fail and the computer slows down when the drive is this full.`, report: `Only ${p}% of the drive is free. Updates fail and the computer slows down when the drive is this full.`, action: 'space' }
      : p < 10 ? { id: 'space', level: 'attention', title: 'Free space', message: `${p}% of the drive is free. Free up some space, or tell the customer it is nearly full.`, report: `${p}% of the drive is free: it is nearly full.`, action: 'space' }
      : { id: 'space', level: 'good', title: 'Free space', message: `${p}% of the drive is free.`, report: `${p}% of the drive is free.` });
  }

  if (f.restartPending === true) add({ id: 'restart', level: 'attention', title: 'Restart needed', message: 'Updates or repairs are waiting for a restart. Restart once more and let it finish, so the customer does not get a long update the first time they turn it on.', report: 'Updates were waiting for a restart.' });
  else if (f.restartPending === false) add({ id: 'restart', level: 'good', title: 'Restart needed', message: 'Nothing is waiting for a restart.', report: 'No updates are waiting for a restart.' });

  if (win && f.safeMode === true) add({ id: 'safe-mode', level: 'problem', title: 'Safe Mode', message: 'Windows is set to start in Safe Mode. Open System Configuration (msconfig), Boot, untick Safe boot, and restart.', report: 'Windows was set to start in Safe Mode.' });
  if (win && f.bitlockerSuspended === true) add({ id: 'bitlocker', level: 'problem', title: 'BitLocker protection', message: 'BitLocker is suspended, so the drive is not protected. Resume it: Control Panel, BitLocker Drive Encryption, Resume protection.', report: 'BitLocker protection was paused.' });
  else if (win && f.bitlockerSuspended === null && !f.elevated) add({ id: 'bitlocker', level: 'skipped', title: 'BitLocker protection', message: 'Not checked: reading whether BitLocker is suspended needs MendKit running as administrator.', report: 'Not checked.' });

  if (win && f.updatesPausedUntil) {
    const until = new Date(f.updatesPausedUntil);
    if (!isNaN(until.getTime()) && until > now) add({ id: 'updates-paused', level: 'attention', title: 'Windows Update', message: `Windows Update is paused until ${until.toLocaleDateString()}. Resume it unless the customer asked for the pause.`, report: `Windows Update is paused until ${until.toLocaleDateString()}.`, action: 'updates' });
  }

  securityChecks(f.platform, before, after, add);

  if (f.crashesSince !== null) add(f.crashesSince > 0 ? { id: 'crashes', level: 'attention', title: 'Crashes since check-in', message: `${f.crashesSince} crash${f.crashesSince === 1 ? '' : 'es'} or sudden power loss${f.crashesSince === 1 ? '' : 'es'} since check-in. Make sure they were from your own testing, not the fault coming back.`, report: `${f.crashesSince} crash${f.crashesSince === 1 ? '' : 'es'} or sudden power loss${f.crashesSince === 1 ? '' : 'es'} recorded while the computer was in for repair (testing causes some).`, action: 'crash' } : { id: 'crashes', level: 'good', title: 'Crashes since check-in', message: 'No crashes or sudden power losses since check-in.', report: 'No crashes or sudden power losses while the computer was in for repair.' });

  if (f.toolsInstalled.length) add({ id: 'tools', level: 'attention', title: 'Tools installed during the job', message: `MendKit installed ${f.toolsInstalled.join(', ')} during this job. Remove the ones the customer does not need in the Undo Center.`, report: `Repair tools left installed: ${f.toolsInstalled.join(', ')}.`, action: 'undo', items: f.toolsInstalled });
  if (f.settingsChanged.length) add({ id: 'settings', level: 'info', title: 'Settings changed during the job', message: `MendKit changed ${f.settingsChanged.length} setting${f.settingsChanged.length === 1 ? '' : 's'} during this job. The Undo Center can put each one back.`, report: `${f.settingsChanged.length} setting${f.settingsChanged.length === 1 ? ' was' : 's were'} changed: ${f.settingsChanged.join(', ')}.`, action: 'undo', items: f.settingsChanged });

  if (f.batteryPercent !== null && f.batteryPercent < 70) add({ id: 'battery', level: 'info', title: 'Battery', message: `The battery holds ${Math.round(f.batteryPercent)}% of its original charge. Tell the customer a new battery would make it last longer away from the charger.`, report: `The battery holds ${Math.round(f.batteryPercent)}% of its original charge. A new battery would make it last longer away from the charger.` });

  return out.sort((a, b) => ORDER.indexOf(a.level) - ORDER.indexOf(b.level));
}

/** The manual tick list for this computer, with the accessories from the check-in filled in. */
export function manualItems(items: ManualItem[], platform: string, accessories: string): ManualItem[] {
  return items
    .filter((i) => !i.platforms || i.platforms.includes(platform))
    .filter((i) => !i.needsAccessories || accessories.trim())
    .map((i) => ({ ...i, text: i.text.replace('{accessories}', accessories.trim()) }));
}

/**
 * True when a note looks like it holds a password or PIN (technicians often write the customer's on the job
 * sheet). The job report is printed for the customer, so the screen warns before it goes into the report.
 * "Reset the Wi-Fi password" is advice, not a password, and is not flagged.
 */
export function mentionsPassword(text: string): boolean {
  return /\b(pass(word|code|wd)?|pw|pwd|pin|login)\s*(is|was|=|:|-)\s*\S+/i.test(text) || /\b(password|passcode|pin)\s+["'“][^"'”]+["'”]/i.test(text);
}

// ---------- Job report ----------

export interface JobReportData {
  generatedAt: string;
  version: string;
  shop: { name: string; phone: string; email: string };
  customer: { name: string; phone: string; email: string };
  device: string;
  machine: { maker: string; model: string; serial: string };
  os: string;
  checkedIn: string;
  returned?: string;
  problem: string;
  accessories: string;
  condition: string;
  notes: { found: string; done: string; parts: string; advice: string };
  runs: { title: string; startedAt: string; overall: string; lines: string[] }[];
  changes: { tweaks: string[]; tools: string[] };
  speed: { before: number; after: number | null; lines: string[] } | null;
  /** The before-and-after comparison in the customer's words (compareSnapshots with 'customer'). */
  comparison: Change[] | null;
  checks: Check[] | null;
  checksAt?: string;
  ticks: { text: string; done: boolean }[];
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const para = (s: string) => esc(s.trim()).replace(/\n+/g, '<br>');
const MARK: Record<string, string> = { good: 'OK', info: 'Note', attention: 'Check', problem: 'Problem', skipped: 'Not checked' };
const RESULT: Record<string, string> = { good: 'Everything looked good', attention: 'Some things needed attention', problem: 'A problem was found' };
const when = (iso: string | undefined) => {
  const d = new Date(iso ?? '');
  return isNaN(d.getTime()) ? '' : d.toLocaleString();
};

/**
 * The report for the customer: what they brought it in for, what was found and done, and how it was
 * left. Only the shop details the technician typed appear at the top; MendKit adds no branding of its own
 * beyond the small line at the foot. Holds no passwords and nothing from inside the customer's files: the
 * file comparison gives counts, and names only of files that are missing.
 */
export function jobReportHtml(d: JobReportData): string {
  const row = (k: string, v: string) => (v && v.trim() ? `<tr><th>${esc(k)}</th><td>${para(v)}</td></tr>` : '');
  const section = (title: string, body: string) => (body.trim() ? `<h2>${esc(title)}</h2>${body}` : '');
  const shopLine = [d.shop.phone, d.shop.email].filter((x) => x && x.trim()).map(esc).join(' &middot; ');
  const machine = [d.machine.maker, d.machine.model].filter(Boolean).join(' ');
  const runs = d.runs.length
    ? `<table class="runs">${d.runs.map((r) => `<tr><td class="when">${esc(when(r.startedAt))}</td><td><strong>${esc(r.title)}</strong>: ${esc(RESULT[r.overall] ?? r.overall)}${r.lines.length ? `<ul>${r.lines.slice(0, 12).map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}</td></tr>`).join('')}</table>`
    : '';
  const changes = [d.changes.tools.length ? `<p>Tools installed: ${esc(d.changes.tools.join(', '))}.</p>` : '', d.changes.tweaks.length ? `<p>Settings changed: ${esc(d.changes.tweaks.join(', '))}.</p>` : ''].join('');
  const speed = d.speed ? `<p class="big">Speed score ${d.speed.before}${d.speed.after !== null ? ` before, ${d.speed.after} after` : ' at check-in'} (out of 100)</p>${d.speed.lines.length ? `<ul>${d.speed.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>` : ''}` : '';
  const list = (items: { level: string; title: string; message: string; report?: string; items?: string[] }[]) =>
    `<table class="checks">${items.map((c) => `<tr class="${esc(c.level)}"><td class="mark">${esc(MARK[c.level] ?? c.level)}</td><td><strong>${esc(c.title)}</strong>: ${esc(c.report ?? c.message)}${c.items && c.items.length && c.level !== 'good' ? `<div class="items">${c.items.slice(0, 15).map(esc).join('<br>')}${c.items.length > 15 ? `<br>and ${c.items.length - 15} more` : ''}</div>` : ''}</td></tr>`).join('')}</table>`;
  // What the checks already say is not repeated under "Before and after".
  const inChecks = new Set((d.checks ?? []).map((c) => c.id));
  const comparison = d.comparison ? d.comparison.filter((c) => !inChecks.has(c.id)) : [];
  const checks = d.checks && d.checks.length ? `${d.checksAt ? `<p class="dim">Checked ${esc(when(d.checksAt))}.</p>` : ''}${list(d.checks)}` : '';
  const ticks = d.ticks.length ? `<ul class="ticks">${d.ticks.map((t) => `<li>${t.done ? '&#9745;' : '&#9744;'} ${esc(t.text)}</li>`).join('')}</ul>` : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Service report ${esc(d.customer.name)}</title><style>
body{font:12.5px/1.5 "Segoe UI",Helvetica,Arial,sans-serif;color:#1c2b2d;margin:30px 38px}
.head{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #1c2b2d;padding-bottom:8px;margin-bottom:14px}
.shop{font-size:17px;font-weight:700}.shopline{color:#4d6164}h1{font-size:20px;margin:0}.dim{color:#5b6f72}
h2{font-size:14px;margin:18px 0 6px;padding-bottom:3px;border-bottom:1px solid #d5e0e0;page-break-after:avoid}
table{border-collapse:collapse;width:100%}th{text-align:left;width:26%;vertical-align:top;padding:3px 10px 3px 0;color:#4d6164;font-weight:600}td{padding:3px 0;vertical-align:top}
tr{page-break-inside:avoid}
table.runs td.when{width:26%;color:#4d6164;padding-right:10px}table.runs ul{margin:2px 0 4px;padding-left:18px}
table.checks td{padding:4px 0;border-bottom:1px solid #eef3f3}td.mark{width:13%;font-weight:700;padding-right:8px}
tr.good td.mark{color:#2e8a50}tr.info td.mark{color:#4d6164}tr.attention td.mark{color:#b5770f}tr.problem td.mark{color:#c0392b}tr.skipped td.mark{color:#7a8b8d}
.items{color:#4d6164;font-size:11.5px;margin-top:2px;overflow-wrap:anywhere}.big{font-size:15px;font-weight:600;margin:4px 0}
ul.ticks{list-style:none;padding-left:0}ul.ticks li{margin:3px 0}
.sign{margin-top:36px;display:flex;gap:40px;page-break-inside:avoid}.sign div{flex:1;border-top:1px solid #1c2b2d;padding-top:4px;font-size:11px}
.foot{margin-top:18px;color:#7a8b8d;font-size:10.5px}
</style></head><body>
<div class="head"><div>${d.shop.name.trim() ? `<div class="shop">${esc(d.shop.name)}</div>` : ''}${shopLine ? `<div class="shopline">${shopLine}</div>` : ''}<h1>Computer service report</h1></div><div class="dim">${esc(new Date(d.generatedAt).toLocaleDateString())}</div></div>
<table>${row('Customer', d.customer.name)}${row('Phone', d.customer.phone)}${row('Email', d.customer.email)}${row('Computer', d.device)}${row('Model', machine)}${row('Serial number', d.machine.serial)}${row('System', d.os)}${row('Checked in', when(d.checkedIn))}${d.returned ? row('Returned', when(d.returned)) : ''}${row('Left with it', d.accessories)}${row('Condition', d.condition)}</table>
${section('What the problem was', `${d.problem.trim() ? `<p><strong>Reported:</strong> ${para(d.problem)}</p>` : ''}${d.notes.found.trim() ? `<p><strong>Found:</strong> ${para(d.notes.found)}</p>` : ''}`)}
${section('What was done', `${d.notes.done.trim() ? `<p>${para(d.notes.done)}</p>` : ''}${runs ? `<p class="dim">Checks and repairs run with MendKit:</p>${runs}` : ''}${changes}`)}
${section('Parts', d.notes.parts.trim() ? `<p>${para(d.notes.parts)}</p>` : '')}
${section('Speed', speed)}
${section('Before and after', comparison.length ? list(comparison) : '')}
${section('Checked before hand-back', `${checks}${ticks}`)}
${section('Advice', d.notes.advice.trim() ? `<p>${para(d.notes.advice)}</p>` : '')}
<div class="sign"><div>Customer signature</div><div>Date</div></div>
<div class="foot">Made with MendKit ${esc(d.version)}, a free repair toolkit.</div>
</body></html>`;
}
