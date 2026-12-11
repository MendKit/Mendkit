/**
 * The pre-move report: before a migration starts, what it will move, reinstall, copy across or leave behind,
 * and why. Several parts of MendKit add a section each (user folders and settings, Windows items such as Wi-Fi
 * and printers, programs), all in this one shape, so the screen, the customer copy and the results read the same.
 */

/**
 * - move: copied as it is (files, settings).
 * - reinstall: installed fresh on the new computer (winget, the Store, Homebrew, the package manager), then its
 *   settings are brought across.
 * - copy: no installer source, so the program itself is copied across and test-started (technician mode).
 * - manual: cannot be moved by MendKit; `detail`, `before` and `after` say what the person does instead.
 * - skip: found but left behind on purpose (caches, items already on the new computer, unticked).
 */
export type Verdict = 'move' | 'reinstall' | 'copy' | 'manual' | 'skip';

export interface ReportItem {
  /** Unique within its section; used for ticks and for matching results back to the report. */
  id: string;
  name: string;
  verdict: Verdict;
  /** One plain sentence: what will happen, or why not and what to do instead. */
  detail: string;
  bytes?: number;
  files?: number;
  /** Ticked to be included. 'manual' and 'skip' items are information and are never ticked. */
  selected: boolean;
  /** To do on the OLD computer before the move, such as signing out of a license that is tied to it. */
  before?: string;
  /** To do on the NEW computer afterwards, such as signing in again. */
  after?: string;
  /** Extra detail shown only in technician mode (paths, registry keys, package ids). */
  technical?: string;
}

export interface ReportSection {
  id: string;
  title: string;
  items: ReportItem[];
}

export interface PreMoveReport {
  computer: string;
  system: 'win32' | 'darwin' | 'linux';
  /** ISO time the report was made. */
  made: string;
  sections: ReportSection[];
  /** Rough time for everything ticked, at a measured or assumed speed. */
  estimate?: { bytes: number; seconds: number; speed: string };
}

/** A section supplier: each part of MendKit that adds to the report exports one of these. */
export type SectionProvider = () => Promise<ReportSection | null>;

export function totals(r: PreMoveReport): { bytes: number; files: number; selected: number; manual: number } {
  let bytes = 0, files = 0, selected = 0, manual = 0;
  for (const s of r.sections) {
    for (const i of s.items) {
      if (i.verdict === 'manual') manual++;
      if (!i.selected) continue;
      selected++;
      bytes += i.bytes ?? 0;
      files += i.files ?? 0;
    }
  }
  return { bytes, files, selected, manual };
}

/** Collects the sections; a provider that fails adds a section saying so instead of stopping the report. */
export async function buildReport(computer: string, system: PreMoveReport['system'], providers: { id: string; title: string; run: SectionProvider }[]): Promise<PreMoveReport> {
  const sections: ReportSection[] = [];
  for (const p of providers) {
    try {
      const s = await p.run();
      if (s && s.items.length) sections.push(s);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sections.push({ id: p.id, title: p.title, items: [{ id: 'error', name: p.title, verdict: 'manual', selected: false, detail: `This part could not be checked: ${msg}` }] });
    }
  }
  return { computer, system, made: new Date().toISOString(), sections };
}

// ---------- Added for the migration report: estimate, ticks, plain and technician views, results, customer copy ----------

/** How the files travel, for the assumed speed before one is measured. */
export type LinkKind = 'direct' | 'cable' | 'wifi' | 'drive' | 'olddrive' | 'unknown';

/** Speeds assumed until one is measured, in bytes per second (conservative, so the estimate is not too short). */
export const ASSUMED_SPEED: Record<LinkKind, number> = { direct: 100e6, cable: 80e6, wifi: 15e6, drive: 60e6, olddrive: 50e6, unknown: 15e6 };

/** Seconds for a move: the bytes at the speed, plus a little per file (each is opened, checked and confirmed), shared by the files in flight. */
export function estimateSeconds(bytes: number, files: number, bytesPerSecond: number, parallel = 1, perFile = 0.004): number {
  const speed = Math.max(1, bytesPerSecond);
  return Math.round(bytes / speed + (files * perFile) / Math.max(1, parallel));
}

export function fmtBytes(b: number): string {
  if (b >= 1024 ** 4) return `${(b / 1024 ** 4).toFixed(1)} TB`;
  if (b >= 1024 ** 3) return `${(b / 1024 ** 3).toFixed(1)} GB`;
  if (b >= 1024 ** 2) return `${Math.round(b / 1024 ** 2)} MB`;
  return b > 0 ? `${Math.max(1, Math.round(b / 1024))} KB` : '0 MB';
}

/** "about 25 minutes", "about 2 hours 10 minutes", "under a minute". */
export function fmtDuration(seconds: number): string {
  if (seconds < 60) return 'under a minute';
  const m = Math.round(seconds / 60);
  if (m < 60) return `about ${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60);
  const r = Math.round((m % 60) / 5) * 5;
  return `about ${h} hour${h === 1 ? '' : 's'}${r ? ` ${r} minutes` : ''}`;
}

/** The speed in words: "110 MB/s, measured" or "about 15 MB/s over Wi-Fi (not measured yet)". */
export function speedWords(bytesPerSecond: number, measured: boolean, link: LinkKind): string {
  const mb = Math.max(1, Math.round(bytesPerSecond / 1e6));
  const over: Record<LinkKind, string> = { direct: 'a direct cable', cable: 'a network cable', wifi: 'Wi-Fi', drive: 'the drive', olddrive: 'the old drive', unknown: 'the network' };
  return measured ? `${mb} MB/s, measured over ${over[link]}` : `about ${mb} MB/s over ${over[link]} (not measured yet)`;
}

/** The report with its time estimate filled in for what is ticked. */
export function withEstimate(r: PreMoveReport, s: { bytesPerSecond: number; measured: boolean; link: LinkKind; parallel?: number }): PreMoveReport {
  const t = totals(r);
  return { ...r, estimate: { bytes: t.bytes, seconds: estimateSeconds(t.bytes, t.files, s.bytesPerSecond, s.parallel ?? 1, s.link === 'drive' || s.link === 'olddrive' ? 0.002 : 0.004), speed: speedWords(s.bytesPerSecond, s.measured, s.link) } };
}

/** One item's key in the whole report: "<section>/<item>". */
export const itemKey = (sectionId: string, itemId: string): string => `${sectionId}/${itemId}`;

/** True for an item a tick box can leave out (only things that will move; manual and skip items are information). */
export const tickable = (i: ReportItem): boolean => i.verdict === 'move' || i.verdict === 'reinstall' || i.verdict === 'copy';

/** The report with the given keys left out (unticked); everything else that can move stays as it was. */
export function applyTicks(r: PreMoveReport, unticked: string[]): PreMoveReport {
  const off = new Set(unticked);
  return { ...r, sections: r.sections.map((s) => ({ ...s, items: s.items.map((i) => (tickable(i) && off.has(itemKey(s.id, i.id)) ? { ...i, selected: false } : i)) })) };
}

/** The keys of every ticked item. */
export function tickedKeys(r: PreMoveReport): string[] {
  return r.sections.flatMap((s) => s.items.filter((i) => i.selected && tickable(i)).map((i) => itemKey(s.id, i.id)));
}

/** What to do on the old computer first and on the new one afterwards, without repeats, for ticked and manual items. */
export function beforeAfter(r: PreMoveReport): { before: string[]; after: string[] } {
  const before: string[] = [];
  const after: string[] = [];
  for (const s of r.sections) {
    for (const i of s.items) {
      if (!(i.selected || i.verdict === 'manual')) continue;
      if (i.before && !before.includes(i.before)) before.push(i.before);
      if (i.after && !after.includes(i.after)) after.push(i.after);
    }
  }
  return { before, after };
}

export type Outcome = 'moved' | 'skipped' | 'failed' | 'partly';

/** One item's result after the move, as the main process works it out from the transfer and the settings run. */
export interface ItemResult {
  key: string;
  outcome: Outcome;
  detail?: string;
}

export interface ResultRow {
  key: string;
  section: string;
  name: string;
  /** not-run: it was ticked but nothing came back for it; left-out: unticked; manual: for the person to do. */
  outcome: Outcome | 'not-run' | 'left-out' | 'manual' | 'not-moved';
  detail: string;
}

/** The report's items matched to what happened, in the report's order, so the results read like the plan. */
export function matchResults(r: PreMoveReport, results: ItemResult[]): ResultRow[] {
  const by = new Map(results.map((x) => [x.key, x]));
  const rows: ResultRow[] = [];
  for (const s of r.sections) {
    for (const i of s.items) {
      const key = itemKey(s.id, i.id);
      const got = by.get(key);
      if (got) rows.push({ key, section: s.title, name: i.name, outcome: got.outcome, detail: got.detail ?? i.detail });
      else if (i.verdict === 'manual') rows.push({ key, section: s.title, name: i.name, outcome: 'manual', detail: i.after ?? i.detail });
      else if (i.verdict === 'skip') rows.push({ key, section: s.title, name: i.name, outcome: 'not-moved', detail: i.detail });
      else if (!i.selected) rows.push({ key, section: s.title, name: i.name, outcome: 'left-out', detail: 'Left out (not ticked).' });
      else rows.push({ key, section: s.title, name: i.name, outcome: 'not-run', detail: 'Nothing was reported for this. Run the move again, or check it by hand.' });
    }
  }
  return rows;
}

/**
 * Per item results from a file transfer: an item whose files all arrived (or were already there) moved, one with
 * some failures moved partly, one where every file failed failed. Failed files are labelled "<item label or
 * id>/<file>" in the transfer's summary.
 */
export function fileResults(sectionId: string, items: { id: string; label: string; files: number }[], failed: { file: string; reason: string }[], cancelled = false): ItemResult[] {
  return items.map((it) => {
    const mine = failed.filter((f) => f.file.startsWith(`${it.label}/`) || f.file.startsWith(`${it.id}/`));
    const key = itemKey(sectionId, it.id);
    if (cancelled && !mine.length) return { key, outcome: 'partly' as const, detail: 'The move was stopped before the end; run it again to finish (what arrived stays).' };
    if (!mine.length) return { key, outcome: 'moved' as const, detail: `${it.files.toLocaleString()} files moved or already there.` };
    if (mine.length >= it.files) return { key, outcome: 'failed' as const, detail: `None of the ${it.files.toLocaleString()} files could be copied: ${mine[0].reason}.` };
    return { key, outcome: 'partly' as const, detail: `${(it.files - mine.length).toLocaleString()} of ${it.files.toLocaleString()} files moved; ${mine.length.toLocaleString()} could not be copied (${mine[0].reason}).` };
  });
}

const VERDICT_WORDS: Record<Verdict, string> = { move: 'Moves', reinstall: 'Reinstalled', copy: 'Copied across', manual: 'You do this', skip: 'Stays behind' };
const OUTCOME_WORDS: Record<ResultRow['outcome'], string> = { moved: 'Moved', skipped: 'Already there', failed: 'Not moved', partly: 'Partly moved', 'not-run': 'No result', 'left-out': 'Left out', manual: 'To do', 'not-moved': 'Not moved' };

/** The report as plain text, for the log and the Technician mode copy. */
export function reportText(r: PreMoveReport, mode: 'simple' | 'technician', results?: ResultRow[]): string {
  const lines: string[] = [`Pre-move report for ${r.computer}, ${new Date(r.made).toLocaleString()}`];
  const t = totals(r);
  lines.push(`Ticked: ${t.selected} items, ${fmtBytes(t.bytes)}, ${t.files.toLocaleString()} files.${r.estimate ? ` Estimated time: ${fmtDuration(r.estimate.seconds)} at ${r.estimate.speed}.` : ''}`);
  const res = new Map((results ?? []).map((x) => [x.key, x]));
  for (const s of r.sections) {
    lines.push('', s.title);
    for (const i of s.items) {
      const key = itemKey(s.id, i.id);
      const rr = res.get(key);
      const size = i.bytes || i.files ? ` (${[i.files ? `${i.files.toLocaleString()} files` : '', i.bytes ? fmtBytes(i.bytes) : ''].filter(Boolean).join(', ')})` : '';
      lines.push(`  [${rr ? OUTCOME_WORDS[rr.outcome] : i.selected || !tickable(i) ? VERDICT_WORDS[i.verdict] : 'Left out'}] ${i.name}${size}: ${rr ? rr.detail : i.detail}`);
      if (mode === 'technician' && i.technical) for (const l of i.technical.split('\n')) lines.push(`      ${l}`);
    }
  }
  const ba = beforeAfter(r);
  if (ba.before.length) lines.push('', 'On the old computer first:', ...ba.before.map((b, n) => `  ${n + 1}. ${b}`));
  if (ba.after.length) lines.push('', 'On the new computer afterwards:', ...ba.after.map((b, n) => `  ${n + 1}. ${b}`));
  return lines.join('\n');
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * The customer copy (PDF or print), in the look of the job report: the shop heading the technician typed, what
 * moves and what stays behind and why, the time, what to do before and after, and (after the move) what
 * happened to each item. The simple copy leaves out paths and technical detail. Holds no passwords.
 */
export function premoveHtml(r: PreMoveReport, o: { mode: 'simple' | 'technician'; results?: ResultRow[]; shop?: { name: string; phone: string; email: string }; customer?: string; version: string; to?: string }): string {
  const t = totals(r);
  const res = new Map((o.results ?? []).map((x) => [x.key, x]));
  const shopLine = o.shop ? [o.shop.phone, o.shop.email].filter((x) => x && x.trim()).map(esc).join(' &middot; ') : '';
  const cls = (v: string) => ({ moved: 'good', skipped: 'info', partly: 'attention', failed: 'problem', 'not-run': 'attention', 'left-out': 'skipped', manual: 'info', 'not-moved': 'skipped', move: 'good', reinstall: 'good', copy: 'good', skip: 'skipped' })[v] ?? 'info';
  const sections = r.sections
    .map((s) => {
      const rows = s.items
        .map((i) => {
          const rr = res.get(itemKey(s.id, i.id));
          const left = !rr && tickable(i) && !i.selected;
          const mark = rr ? OUTCOME_WORDS[rr.outcome] : left ? 'Left out' : VERDICT_WORDS[i.verdict];
          const size = i.bytes ? ` <span class="dim">(${esc(fmtBytes(i.bytes))}${i.files ? `, ${esc(i.files.toLocaleString())} files` : ''})</span>` : '';
          const tech = o.mode === 'technician' && i.technical ? `<div class="items">${esc(i.technical).replace(/\n/g, '<br>')}</div>` : '';
          return `<tr class="${cls(rr ? rr.outcome : left ? 'left-out' : i.verdict)}"><td class="mark">${esc(mark)}</td><td><strong>${esc(i.name)}</strong>${size}: ${esc(rr ? rr.detail : left ? 'Left out (not ticked).' : i.detail)}${tech}</td></tr>`;
        })
        .join('');
      return `<h2>${esc(s.title)}</h2><table class="checks">${rows}</table>`;
    })
    .join('');
  const ba = beforeAfter(r);
  const list = (title: string, items: string[]) => (items.length ? `<h2>${esc(title)}</h2><ol>${items.map((x) => `<li>${esc(x)}</li>`).join('')}</ol>` : '');
  const moved = o.results ? o.results.filter((x) => x.outcome === 'moved' || x.outcome === 'skipped').length : 0;
  const notMoved = o.results ? o.results.filter((x) => x.outcome === 'failed' || x.outcome === 'partly' || x.outcome === 'not-run').length : 0;
  const head = o.results ? `<p class="big">${moved} moved, ${notMoved} need attention.</p>` : `<p class="big">${t.selected} things move${r.estimate ? `, ${esc(fmtDuration(r.estimate.seconds))}` : ''}.</p><p class="dim">${esc(fmtBytes(t.bytes))}, ${esc(t.files.toLocaleString())} files${r.estimate ? `, at ${esc(r.estimate.speed)}` : ''}.</p>`;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Moving to a new computer</title><style>
body{font:12.5px/1.5 "Segoe UI",Helvetica,Arial,sans-serif;color:#1c2b2d;margin:30px 38px}
.head{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #1c2b2d;padding-bottom:8px;margin-bottom:14px}
.shop{font-size:17px;font-weight:700}.shopline{color:#4d6164}h1{font-size:20px;margin:0}.dim{color:#5b6f72}
h2{font-size:14px;margin:18px 0 6px;padding-bottom:3px;border-bottom:1px solid #d5e0e0;page-break-after:avoid}
table{border-collapse:collapse;width:100%}td{padding:4px 0;vertical-align:top;border-bottom:1px solid #eef3f3}tr{page-break-inside:avoid}
td.mark{width:17%;font-weight:700;padding-right:8px}
tr.good td.mark{color:#2e8a50}tr.info td.mark{color:#4d6164}tr.attention td.mark{color:#b5770f}tr.problem td.mark{color:#c0392b}tr.skipped td.mark{color:#7a8b8d}
.items{color:#4d6164;font-size:11px;margin-top:2px;overflow-wrap:anywhere;font-family:Consolas,Menlo,monospace}.big{font-size:15px;font-weight:600;margin:4px 0}
ol{margin:4px 0;padding-left:20px}li{margin:3px 0}
.foot{margin-top:18px;color:#7a8b8d;font-size:10.5px}
</style></head><body>
<div class="head"><div>${o.shop && o.shop.name.trim() ? `<div class="shop">${esc(o.shop.name)}</div>` : ''}${shopLine ? `<div class="shopline">${shopLine}</div>` : ''}<h1>${o.results ? 'Moving to a new computer: what was moved' : 'Moving to a new computer: what will move'}</h1></div><div class="dim">${esc(new Date(r.made).toLocaleDateString())}</div></div>
<table><tr><td class="mark dim">From</td><td>${esc(r.computer)}</td></tr>${o.to ? `<tr><td class="mark dim">To</td><td>${esc(o.to)}</td></tr>` : ''}${o.customer ? `<tr><td class="mark dim">For</td><td>${esc(o.customer)}</td></tr>` : ''}</table>
${head}
${list('On the old computer, before the move', ba.before)}
${sections}
${list('On the new computer, afterwards', ba.after)}
<div class="foot">Saved passwords, keys and cookies are not part of this report. Made with MendKit ${esc(o.version)}, a free repair toolkit.</div>
</body></html>`;
}
