import { REPORT_STEPS } from '../engine/disks';
import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Check, HandbackFacts, handbackChecks, jobReportHtml, JobReportData, ManualItem, manualItems, mentionsPassword } from '../engine/handback';
import { Change, compareFiles, compareSnapshots, FileComparison, FolderSpec, MachineSnapshot, packFiles, trimComparison, unpackFiles } from '../engine/snapshot';
import { requireConfirmed } from '../engine/safety';
import { compareSpeed, speedScore } from '../engine/speed';
import { TweakManager } from '../engine/tweaks';
import { Catalog, RunSummary } from '../engine/types';
import { checkinHooks, readCheckIns } from './checkin';
import { quickOnline } from './offline';
import { scriptsDir } from './paths';
import { folderSpecs, freePercent, handbackFacts, snapshotMachine } from './jobprobe';
import { friendlyOsName, isElevated } from './system';

/**
 * The job screen behind a check-in: a snapshot of the computer at check-in, the technician's notes, the
 * hand-back checks (a second snapshot compared with the first, plus the things technicians forget), and
 * the job report for the customer. Simple mode has one snapshot of its own ("own"): taken before someone
 * works on the computer, compared afterwards.
 *
 * Everything here only reads the computer. It writes only MendKit's own files in its data folder
 * (jobs/<check-in id>.*, jobs/own.*), which go when the check-in or the snapshot is deleted, and a report
 * PDF where the technician chooses, never over a file that is already there.
 */

export interface JobRecord {
  notes: { found: string; done: string; parts: string; advice: string };
  ticks: Record<string, boolean>;
  before?: MachineSnapshot;
  after?: MachineSnapshot;
  /** The file comparison of the last hand-back check, with long lists cut short. */
  files?: FileComparison | null;
  comparison?: Change[];
  checks?: Check[];
  checksAt?: string;
}

const ID = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|own)$/i;
const readdir = (d: string) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

// ---------- MendKit's own job files ----------

const jobsDir = () => path.join(app.getPath('userData'), 'jobs');
const recordFile = (id: string) => path.join(jobsDir(), `${id}.json`);
const listFile = (id: string, which: 'before' | 'after') => path.join(jobsDir(), `${id}-${which}.files.gz`);
const emptyRecord = (): JobRecord => ({ notes: { found: '', done: '', parts: '', advice: '' }, ticks: {} });

function readRecord(id: string): JobRecord {
  try {
    const j = JSON.parse(fs.readFileSync(recordFile(id), 'utf8'));
    return { ...emptyRecord(), ...j, notes: { ...emptyRecord().notes, ...(j.notes ?? {}) }, ticks: j.ticks && typeof j.ticks === 'object' ? j.ticks : {} };
  } catch {
    return emptyRecord();
  }
}
function writeRecord(id: string, r: JobRecord): void {
  fs.mkdirSync(jobsDir(), { recursive: true });
  fs.writeFileSync(recordFile(id), JSON.stringify(r));
}
function readList(id: string, which: 'before' | 'after'): Map<string, number> | null {
  try {
    return unpackFiles(fs.readFileSync(listFile(id, which)));
  } catch {
    return null;
  }
}

/** [bench-shop] The notes, snapshots and hand-back checks of a check-in, for the shop job queue. */
export const jobRecordFor = (id: string): JobRecord | null => (ID.test(String(id)) && id !== 'own' ? readRecord(id) : null);

/** Removes MendKit's own job files (notes, snapshots and file lists) for a check-in or snapshot being deleted. */
export function removeJobFiles(id: string): void {
  if (!ID.test(id)) return;
  for (const f of [recordFile(id), listFile(id, 'before'), listFile(id, 'after')]) fs.rmSync(f, { force: true });
}

function checkinFor(id: string) {
  if (!ID.test(String(id)) || id === 'own') throw new Error('That check-in was not found.');
  const c = readCheckIns().find((x) => x.id === id);
  if (!c) throw new Error('That check-in was not found. It may have been deleted.');
  return c;
}

/** A name for a new file in `dir` that nothing is using yet: "name.pdf", else "name (2).pdf" and so on. */
export function freeName(dir: string, name: string): string {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let n = 1; n < 1000; n++) {
    const p = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    if (!fs.existsSync(p)) return p;
  }
  return path.join(dir, `${stem} ${Date.now()}${ext}`);
}

/**
 * Asks where to save a new file and refuses a file that is already there, so a report never replaces one
 * of the customer's files. Returns null when the save was cancelled.
 */
export async function saveNewFile(win: BrowserWindow | null, title: string, dir: string, name: string, filter: { name: string; extensions: string[] }): Promise<string | null> {
  const opts = { title, defaultPath: freeName(dir, name), filters: [filter], properties: ['showOverwriteConfirmation' as const, 'createDirectory' as const] };
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  if (r.canceled || !r.filePath) return null;
  if (fs.existsSync(r.filePath)) throw new Error(`A file called "${path.basename(r.filePath)}" is already there. MendKit does not replace files: save again and choose another name.`);
  return r.filePath;
}

export function registerJob(ctx: { catalog: Catalog; logDir: string; tweakMgr: TweakManager; getWin: () => BrowserWindow | null; settings: { helpContact?: { name: string; email: string; phone: string } } }): void {
  const userData = app.getPath('userData');
  checkinHooks.deleted.push(removeJobFiles);

  let cancelRequested = false;
  let busy = false;
  const progress = (phase: string) => (files: number, folder: string) => ctx.getWin()?.webContents.send('mendkit:job', { phase, files, folder });
  const mine = (): FolderSpec[] => {
    const out: FolderSpec[] = [];
    const ids: [Parameters<typeof app.getPath>[0], string][] = [['desktop', 'Desktop'], ['documents', 'Documents'], ['pictures', 'Pictures'], ['music', 'Music'], ['videos', process.platform === 'darwin' ? 'Movies' : 'Videos'], ['downloads', 'Downloads']];
    const home = path.resolve(os.homedir());
    for (const [id, label] of ids) {
      let root = '';
      try {
        root = app.getPath(id);
      } catch {
        /* the system names no such folder */
      }
      // Linux without XDG folder settings reports the home folder itself: the usual ~/Documents is used instead.
      if (!root || path.resolve(root) === home) root = path.join(home, label);
      out.push({ id, label, root });
    }
    return out;
  };
  /** One snapshot at a time: a second click while one runs is refused, not started twice. */
  const take = async (phase: string, extra: FolderSpec[]) => {
    if (busy) throw new Error('A snapshot is already being taken. Wait for it to finish, or press Stop.');
    busy = true;
    cancelRequested = false;
    try {
      const specs = folderSpecs(mine());
      // Folders listed the first time are listed again even if they are gone now, so a lost folder shows.
      for (const e of extra) if (!specs.some((s) => s.id === e.id)) specs.push(e);
      return await snapshotMachine({ specs, scripts: scriptsDir(), cancelled: () => cancelRequested, onProgress: progress(phase) });
    } finally {
      busy = false;
    }
  };
  const again = (r: JobRecord) => r.before?.folders.filter((f) => !f.error).map(({ id, label, root }) => ({ id, label, root })) ?? [];

  /** MendKit runs since check-in, with what each found that needs attention. */
  const runsSince = (since: string) => {
    const t = new Date(since).getTime();
    return readdir(ctx.logDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .flatMap((f) => {
        try {
          const s = JSON.parse(fs.readFileSync(path.join(ctx.logDir, f), 'utf8')) as RunSummary;
          if (!s || !Array.isArray(s.steps) || new Date(s.startedAt).getTime() < t) return [];
          // drives-usb: recovered file counts, the imaging readout and the SSD checks are reported even when good.
          // agent/security-tools: steps named "record-..." (a virus job's before and after, an owner's confirmation) are always kept.
          const lines = s.steps.filter((x) => ['problem', 'attention'].includes(x.friendly?.level) || REPORT_STEPS.test(String(x.command)) || /^record-/.test(String(x.command))).map((x) => `${x.friendly.title}: ${x.friendly.message}`);
          return [{ title: s.title, startedAt: s.startedAt, overall: s.overall, outcome: s.outcome, lines: [...new Set(lines)] }];
        } catch {
          return [];
        }
      });
  };
  /** Tools MendKit installed and settings it changed since check-in, that are still in place. */
  const changesSince = (since: string) => {
    const t = new Date(since).getTime();
    let tools: Record<string, string> = {};
    try {
      tools = JSON.parse(fs.readFileSync(path.join(userData, 'tools-installed-by-mendkit.json'), 'utf8'));
    } catch {
      /* none */
    }
    return {
      tools: Object.entries(tools).filter(([, when]) => new Date(when).getTime() >= t).map(([id]) => ctx.catalog.tools.find((x) => x.id === id)?.name ?? id),
      tweaks: ctx.tweakMgr.journalEntries().filter((e) => new Date(e.appliedAt).getTime() >= t).map((e) => e.name),
    };
  };
  const manual = (): ManualItem[] => {
    try {
      return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'definitions', 'handback.json'), 'utf8'));
    } catch {
      return [];
    }
  };
  const machine = () => {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(userData, 'machine.json'), 'utf8'));
      return { maker: String(m.maker ?? ''), model: String(m.model ?? ''), serial: String(m.serial ?? '') };
    } catch {
      return { maker: '', model: '', serial: '' };
    }
  };
  /** Takes the first snapshot for a job. The handlers ask for confirmation first when it replaces one. */
  const first = async (id: string) => {
    const { snap, list } = await take('before', []);
    fs.mkdirSync(jobsDir(), { recursive: true });
    fs.writeFileSync(listFile(id, 'before'), packFiles(list.files));
    fs.rmSync(listFile(id, 'after'), { force: true });
    // A new first snapshot makes any earlier comparison meaningless.
    writeRecord(id, { ...readRecord(id), before: snap, after: undefined, files: undefined, comparison: undefined, checks: undefined, checksAt: undefined });
    return snap;
  };
  /** A second snapshot, compared with the first. */
  const second = async (id: string) => {
    const r = readRecord(id);
    const beforeFiles = r.before ? readList(id, 'before') : null;
    const { snap, list } = await take('after', again(r));
    fs.mkdirSync(jobsDir(), { recursive: true });
    fs.writeFileSync(listFile(id, 'after'), packFiles(list.files));
    const files = r.before && beforeFiles ? compareFiles({ files: beforeFiles, folders: r.before.folders }, list) : null;
    return { r, snap, files };
  };

  // ----- Check-in jobs (technician mode) -----

  ipcMain.handle('job-get', (_e, id: string) => {
    const c = checkinFor(id);
    const r = readRecord(c.id);
    return {
      checkin: { ...c, beforeScore: c.before ? speedScore(c.before) : null, afterScore: c.after ? speedScore(c.after) : null },
      record: r,
      runs: runsSince(c.created),
      changes: changesSince(c.created),
      manual: manualItems(manual(), process.platform, c.accessories),
      shop: ctx.settings.helpContact ?? { name: '', email: '', phone: '' },
      platform: process.platform,
      elevated: isElevated(),
    };
  });

  ipcMain.handle('job-snapshot', async (_e, id: string, confirmed?: boolean) => {
    const c = checkinFor(id);
    // The check-in snapshot is the proof of how the computer came in: replacing it only after the screen's question.
    if (readRecord(c.id).before) requireConfirmed(confirmed, 'Replacing the check-in snapshot');
    return first(c.id);
  });

  ipcMain.handle('job-handback', async (_e, id: string) => {
    const c = checkinFor(id);
    const { r, snap, files } = await second(c.id);
    progress('checks')(snap.files, '');
    const [online, extra] = await Promise.all([quickOnline().catch(() => null), handbackFacts(c.created)]);
    const ch = changesSince(c.created);
    const facts: HandbackFacts = { platform: process.platform, elevated: isElevated(), online, driveHealthy: snap.driveHealthy, freePercent: freePercent(), batteryPercent: snap.batteryPercent, toolsInstalled: ch.tools, settingsChanged: ch.tweaks, ...extra };
    const checks = handbackChecks(facts, r.before ?? null, snap, files);
    const comparison = r.before ? compareSnapshots(r.before, snap, files, 'technician') : [];
    const next: JobRecord = { ...readRecord(c.id), after: snap, files: files ? trimComparison(files) : null, checks, checksAt: new Date().toISOString(), comparison };
    writeRecord(c.id, next);
    return next;
  });

  ipcMain.handle('job-cancel', () => {
    cancelRequested = true;
  });

  ipcMain.handle('job-save', (_e, id: string, notes: Partial<JobRecord['notes']>, ticks: Record<string, boolean>) => {
    const c = checkinFor(id);
    const r = readRecord(c.id);
    const clean = (v: unknown) => String(v ?? '').slice(0, 5000);
    r.notes = { found: clean(notes?.found), done: clean(notes?.done), parts: clean(notes?.parts), advice: clean(notes?.advice) };
    r.ticks = Object.fromEntries(Object.entries(ticks && typeof ticks === 'object' ? ticks : {}).filter(([k]) => /^[a-z0-9-]{1,40}$/.test(k)).map(([k, v]) => [k, !!v]));
    writeRecord(c.id, r);
    // The report is printed for the customer: the screen warns about any note that looks like it holds a password.
    return { saved: true, password: Object.entries(r.notes).filter(([, v]) => mentionsPassword(v)).map(([k]) => k) };
  });

  const reportData = (id: string): JobReportData => {
    const c = checkinFor(id);
    const r = readRecord(c.id);
    const items = manualItems(manual(), process.platform, c.accessories);
    const speed = c.before ? (c.after ? (() => {
      const cmp = compareSpeed(c.before!, c.after!);
      return { before: cmp.before, after: cmp.after, lines: cmp.lines };
    })() : { before: speedScore(c.before).score, after: null, lines: [] }) : null;
    return {
      generatedAt: new Date().toISOString(),
      version: app.getVersion(),
      shop: ctx.settings.helpContact ?? { name: '', email: '', phone: '' },
      customer: c.customer,
      device: c.device,
      machine: machine(),
      os: friendlyOsName(),
      checkedIn: c.created,
      returned: c.closed,
      problem: c.problem,
      accessories: c.accessories,
      condition: c.condition,
      notes: r.notes,
      runs: runsSince(c.created).map(({ title, startedAt, overall, lines }) => ({ title, startedAt, overall, lines })),
      changes: changesSince(c.created),
      speed,
      // The comparison in the customer's words, not the technician's to-do list.
      comparison: r.before && r.after ? compareSnapshots(r.before, r.after, r.files ?? null, 'customer') : null,
      checks: r.checks ?? null,
      checksAt: r.checksAt,
      ticks: items.map((i) => ({ text: i.text, done: !!r.ticks[i.id] })),
    };
  };

  ipcMain.handle('job-report', async (_e, id: string, how: 'pdf' | 'print') => {
    const data = reportData(id);
    const html = jobReportHtml(data);
    let file: string | null = null;
    if (how !== 'print') {
      const safeName = (data.customer.name || 'customer').replace(/[^\p{L}\p{N} .-]+/gu, '').trim().slice(0, 60) || 'customer';
      file = await saveNewFile(ctx.getWin(), 'Save the job report', app.getPath('documents'), `Service report - ${safeName} - ${new Date().toISOString().slice(0, 10)}.pdf`, { name: 'PDF', extensions: ['pdf'] });
      if (!file) return null;
    }
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false } });
    try {
      await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      if (how === 'print') return await new Promise<boolean>((resolve) => w.webContents.print({ printBackground: true }, (ok) => resolve(ok)));
      const pdf = await w.webContents.printToPDF({ pageSize: 'Letter', printBackground: true });
      // "wx": fails if something appeared at that name since the question, rather than replacing it.
      fs.writeFileSync(file!, pdf, { flag: 'wx' });
      return file;
    } finally {
      w.destroy();
    }
  });

  // ----- Before and after, simple mode: one snapshot of this computer's own -----

  ipcMain.handle('snapshot-get', () => {
    const r = readRecord('own');
    return { before: r.before ?? null, after: r.after ?? null, comparison: r.comparison ?? null };
  });
  ipcMain.handle('snapshot-take', (_e, confirmed?: boolean) => {
    if (readRecord('own').before) requireConfirmed(confirmed, 'Replacing the earlier snapshot');
    return first('own');
  });
  ipcMain.handle('snapshot-compare', async () => {
    if (!readRecord('own').before) throw new Error('There is no snapshot to compare with yet. Take one first.');
    const { r, snap, files } = await second('own');
    const comparison = compareSnapshots(r.before!, snap, files, 'owner');
    writeRecord('own', { ...readRecord('own'), after: snap, files: files ? trimComparison(files) : null, comparison });
    return { before: r.before, after: snap, comparison };
  });
  ipcMain.handle('snapshot-forget', (_e, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Deleting the snapshot');
    removeJobFiles('own');
    return true;
  });
}
