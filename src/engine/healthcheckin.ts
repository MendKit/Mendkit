/**
 * Health check-in: an opt-in the technician turns on at hand-back, with the customer's agreement. Each month,
 * after the scheduled light maintenance, MendKit looks at drive health, backups, free space, updates and
 * security, and if something needs attention it tells the customer in a notification that names the problem
 * and the shop's contact, with a button that opens an email draft to the shop in their own mail program.
 *
 * Nothing is sent by itself. Sending automatically would need either a password for the shop's mail on the
 * customer's computer, or a web address anyone could post to; both were ruled out (see the guide). The
 * draft is MendKit's own Get help email (the month's findings, the computer's model and serial number): the
 * customer reads it and presses Send, or not.
 *
 * Kept on the customer's computer: on or off, when it was turned on, the shop's name, phone and email, the
 * shop's job number when known, and the last check's findings. No customer name, no file names.
 */

import { isComputerKey } from './computerkey';

export interface HealthSettings {
  on: boolean;
  /** The computer it was turned on for (computerKey). On any other computer it counts as off. */
  computer: string;
  since: string;
  shop: { name: string; phone: string; email: string };
  /** The shop's job number for this computer, so the shop can find it. */
  job: number | null;
  lastRun: string;
  lastLevel: 'good' | 'attention' | 'problem' | '';
}

export function cleanHealthSettings(x: any): HealthSettings {
  const o = x && typeof x === 'object' ? x : {};
  const s = (v: unknown, n: number) => String(v ?? '').slice(0, n);
  const d = (v: unknown) => (isNaN(new Date(String(v ?? '')).getTime()) ? '' : new Date(String(v)).toISOString());
  return {
    on: o.on === true,
    computer: isComputerKey(o.computer) ? o.computer : '',
    since: d(o.since),
    shop: { name: s(o.shop?.name, 80), phone: s(o.shop?.phone, 40), email: s(o.shop?.email, 200) },
    job: Number.isInteger(o.job) && o.job > 0 ? o.job : null,
    lastRun: d(o.lastRun),
    lastLevel: ['good', 'attention', 'problem'].includes(o.lastLevel) ? o.lastLevel : '',
  };
}

/**
 * On for this computer: turned on here, by its own key. A copy of MendKit's data folder on another computer (a
 * technician's USB stick, a migrated profile) never tells that computer's owner to call the shop.
 */
export const onHere = (s: HealthSettings, computer: string): boolean => s.on && isComputerKey(computer) && s.computer === computer;

/** What the monthly check found on this computer. null means it could not be read. */
export interface HealthFacts {
  platform: string;
  drives: { name: string; healthy: boolean | null }[];
  /** The light maintenance run's own drive check (SMART), if it ran. */
  driveCheck: 'good' | 'problem' | null;
  freePercent: number | null;
  freeGb: number | null;
  /** The system's own backup: found or not, and the last time it ran (ISO) when that is known. */
  backup: { found: boolean | null; last: string | null; what: string };
  /** MendKit's weekly backup, when it is set up. */
  weekly: { enabled: boolean; lastRun: string | null; lastOk: boolean | null } | null;
  /** When updates were last installed (Windows), or how many are waiting (Mac, Linux). */
  updates: { lastInstalled: string | null; waiting: number | null };
  security: { antivirus: boolean | null; firewall: boolean | null };
  /** macOS: Gatekeeper, which stops apps from unknown developers opening. */
  gatekeeper?: boolean | null;
}

export interface HealthFinding {
  id: string;
  level: 'good' | 'attention' | 'problem';
  title: string;
  /** For the customer: what it means and what to do, in their words. */
  message: string;
}

const days = (iso: string | null, now: number) => (iso ? Math.floor((now - new Date(iso).getTime()) / 86400000) : null);

/** The month's findings, worst first. Things that could not be read are left out rather than guessed. */
export function healthFindings(f: HealthFacts, now = Date.now()): HealthFinding[] {
  const out: HealthFinding[] = [];
  const bad = f.drives.filter((d) => d.healthy === false);
  if (bad.length || f.driveCheck === 'problem') out.push({ id: 'drive', level: 'problem', title: 'A drive is failing', message: `${bad.length ? `${bad.map((d) => d.name).join(', ')} reports` : 'The drive check reports'} a health problem. Drives that report this often stop working soon. Make sure your files are backed up today, and contact the shop.` });
  else if (f.drives.length || f.driveCheck === 'good') out.push({ id: 'drive', level: 'good', title: 'Drive health', message: 'The drives report no problems.' });

  if (f.freePercent !== null) {
    if (f.freePercent < 5) out.push({ id: 'space', level: 'problem', title: 'The drive is almost full', message: `Only ${f.freeGb ?? '?'} GB (${Math.round(f.freePercent)}%) is free. Updates fail and the computer slows down when it is this full. Delete or move large files you no longer need, or ask the shop to help.` });
    else if (f.freePercent < 10) out.push({ id: 'space', level: 'attention', title: 'Free space is low', message: `${f.freeGb ?? '?'} GB (${Math.round(f.freePercent)}%) is free. Below about 10% updates can fail. Empty the Recycle Bin or Trash and remove large files you no longer need.` });
    else out.push({ id: 'space', level: 'good', title: 'Free space', message: `${f.freeGb ?? '?'} GB (${Math.round(f.freePercent)}%) is free.` });
  }

  const wk = f.weekly;
  const wkDays = wk?.lastRun ? days(wk.lastRun, now) : null;
  const bkDays = days(f.backup.last, now);
  if (wk?.enabled && (wkDays === null ? true : wkDays > 14)) out.push({ id: 'backup', level: 'attention', title: 'Backups have stopped', message: wk.lastRun ? `The weekly backup last ran ${wkDays} days ago. Connect the backup drive and leave the computer on on Friday at lunchtime, or open MendKit and click "Back up now".` : 'The weekly backup is set up but has not run yet. Connect the backup drive.' });
  else if (wk?.enabled && wk.lastOk === false) out.push({ id: 'backup', level: 'attention', title: 'The last backup had problems', message: 'Some files were not backed up last time. Open MendKit, Reports, to see which.' });
  else if (f.backup.found === true && bkDays !== null && bkDays > 30) out.push({ id: 'backup', level: 'attention', title: 'The backup is out of date', message: `${f.backup.what || 'The backup'} last ran ${bkDays} days ago. Connect the backup drive, or check the backup is still turned on.` });
  else if (f.backup.found === false && !wk?.enabled) out.push({ id: 'backup', level: 'attention', title: 'No backup is set up', message: 'Nothing is backing up this computer\'s files. If the drive fails, photos and documents are lost. The shop can set up a backup for you.' });
  else if (f.backup.found === true || wk?.enabled) out.push({ id: 'backup', level: 'good', title: 'Backup', message: `${wk?.enabled ? 'The weekly backup is running' : f.backup.what || 'A backup is set up'}${wkDays !== null && wk?.enabled ? ` (last ${wkDays === 0 ? 'today' : `${wkDays} day${wkDays === 1 ? '' : 's'} ago`})` : bkDays !== null ? ` (last ${bkDays} day${bkDays === 1 ? '' : 's'} ago)` : ''}.` });

  const upDays = days(f.updates.lastInstalled, now);
  if (upDays !== null && upDays > 60) out.push({ id: 'updates', level: 'attention', title: 'Updates are not installing', message: `The last updates were installed ${upDays} days ago. Open Windows Update and install what is waiting; if it keeps failing, contact the shop.` });
  else if (f.updates.waiting !== null && f.updates.waiting >= 20) out.push({ id: 'updates', level: 'attention', title: 'Updates are waiting', message: `${f.updates.waiting} updates are waiting. Install them soon: many are security fixes.` });
  else if (upDays !== null || f.updates.waiting !== null) out.push({ id: 'updates', level: 'good', title: 'Updates', message: upDays !== null ? `Updates were last installed ${upDays} day${upDays === 1 ? '' : 's'} ago.` : `${f.updates.waiting} update${f.updates.waiting === 1 ? '' : 's'} waiting.` });

  if (f.security.antivirus === false) out.push({ id: 'antivirus', level: 'problem', title: 'Virus protection is off', message: 'No antivirus is turned on. Open Windows Security and turn on Virus & threat protection, or contact the shop.' });
  if (f.security.firewall === false) out.push({ id: 'firewall', level: 'attention', title: 'The firewall is off', message: 'The firewall that blocks unwanted connections is turned off. Turn it back on in the security settings, or contact the shop.' });
  if (f.security.antivirus !== false && f.security.firewall !== false && (f.security.antivirus !== null || f.security.firewall !== null)) out.push({ id: 'security', level: 'good', title: 'Security', message: 'Virus protection and the firewall are on.' });
  if (f.gatekeeper === false) out.push({ id: 'gatekeeper', level: 'attention', title: 'App protection is off', message: 'Gatekeeper, which stops harmful apps from opening, is turned off. Contact the shop to turn it back on.' });
  else if (f.gatekeeper === true) out.push({ id: 'security', level: 'good', title: 'Security', message: 'Gatekeeper app protection is on.' });

  const order = { problem: 0, attention: 1, good: 2 };
  return out.sort((a, b) => order[a.level] - order[b.level]);
}

export const worstLevel = (list: HealthFinding[]): 'good' | 'attention' | 'problem' => (list.some((x) => x.level === 'problem') ? 'problem' : list.some((x) => x.level === 'attention') ? 'attention' : 'good');

/** The notification: names the problem and the shop's contact. Null when nothing needs attention. */
export function healthNotification(list: HealthFinding[], s: HealthSettings): { title: string; body: string } | null {
  const need = list.filter((x) => x.level !== 'good');
  if (!need.length) return null;
  const who = s.shop.name.trim() || 'your computer shop';
  const first = need[0].title + (need.length > 1 ? `, and ${need.length - 1} more` : '');
  const contact = [s.shop.phone, s.shop.email].filter((x) => x && x.trim()).join(' or ');
  return { title: `Your computer needs attention: ${first}`, body: `${need[0].message.split('. ')[0]}. ${contact ? `Contact ${who} on ${contact}.` : `Contact ${who}.`} Click for details and an email to send them.` };
}
