import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Check, HandbackFacts, handbackChecks, jobReportHtml, JobReportData, ManualItem, manualItems } from '../engine/handback';
import { Cancelled, Change, compareFiles, compareSnapshots, FileComparison, FileList, FolderSpec, MachineSnapshot, packFiles, unpackFiles, walkFolders } from '../engine/snapshot';
import { compareSpeed, speedScore } from '../engine/speed';
import { TweakManager } from '../engine/tweaks';
import { Catalog, RunSummary } from '../engine/types';
import { gatherFacts } from './advisor';
import { checkinHooks, readCheckIns } from './checkin';
import { quickOnline } from './offline';
import { scriptsDir } from './paths';
import { handbackFacts, probeMachine } from './jobprobe';
import { friendlyOsName, isElevated } from './system';

/**
 * The job screen behind a check-in: a snapshot of the computer at check-in, the technician's notes, the
 * hand-back checks (a second snapshot compared with the first, plus the things technicians forget), and
 * the job report for the customer. Everything here only reads the computer; it writes only MendKit's own
 * files in its data folder (jobs/<check-in id>.*), which go when the check-in is deleted.
 */

export interface JobRecord {
  notes: { found: string; done: string; parts: string; advice: string };
  ticks: Record<string, boolean>;
  before?: MachineSnapshot;
  after?: MachineSnapshot;
  comparison?: Change[];
  checks?: Check[];
  checksAt?: string;
}

const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const readdir = (d: string) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

/** The customer's folders: those of the account MendKit runs in, and the same folders of every other account it can read. */
export function folderSpecs(): FolderSpec[] {
  const specs: FolderSpec[] = [];
  const mine: [Parameters<typeof app.getPath>[0], string][] = [['desktop', 'Desktop'], ['documents', 'Documents'], ['pictures', 'Pictures'], ['music', 'Music'], ['videos', mac ? 'Movies' : 'Videos'], ['downloads', 'Downloads']];
  for (const [id, label] of mine) {
    try {
      const p = app.getPath(id);
      if (p && fs.statSync(p).isDirectory() && path.resolve(p) !== path.resolve(os.homedir())) specs.push({ id, label, root: p });
    } catch {
      /* this account has no such folder */
    }
  }
  if (win && process.env.OneDrive && fs.existsSync(process.env.OneDrive)) specs.push({ id: 'onedrive', label: 'OneDrive', root: process.env.OneDrive });
  const usersRoot = win ? path.join(process.env.SystemDrive || 'C:', '\\Users') : mac ? '/Users' : '/home';
  const me = path.resolve(os.homedir());
  for (const name of readdir(usersRoot).sort()) {
    if (/^(Public|Default|Default User|All Users|Shared|Guest|desktop\.ini|\.localized|lost\+found|WDAGUtilityAccount)$/i.test(name)) continue;
    const home = path.join(usersRoot, name);
    if (path.resolve(home) === me) continue;
    const subs: [string, string][] = [['Desktop', 'Desktop'], ['Documents', 'Documents'], ['Pictures', 'Pictures'], ['Music', 'Music'], [mac ? 'Movies' : 'Videos', mac ? 'Movies' : 'Videos'], ['Downloads', 'Downloads'], ...(win ? [['OneDrive', 'OneDrive'] as [string, string]] : [])];
    for (const [sub, label] of subs) {
      const root = path.join(home, sub);
      try {
        if (!fs.statSync(root).isDirectory()) continue;
        fs.readdirSync(root);
        specs.push({ id: `${name}:${sub.toLowerCase()}`, label: `${name}: ${label}`, root });
      } catch {
        /* not there, or this account may not read it */
      }
    }
  }
  return specs;
}

let cancelRequested = false;

/** Reads the computer: programs, settings and the customer's files. Changes nothing. */
export async function takeMachineSnapshot(extra: FolderSpec[] = [], onProgress?: (files: number, folder: string) => void): Promise<{ snap: MachineSnapshot; list: FileList }> {
  cancelRequested = false;
  const specs = folderSpecs();
  for (const e of extra) if (!specs.some((s) => s.id === e.id)) specs.push(e);
  const [facts, probe, list] = await Promise.all([gatherFacts(), probeMachine(scriptsDir()), walkFolders(specs, { cancelled: () => cancelRequested, onProgress })]);
  if (cancelRequested) throw new Cancelled();
  let freeGb: number | null = null;
  try {
    const s = fs.statfsSync(win ? `${process.env.SystemDrive || 'C:'}\\` : '/');
    freeGb = Math.round(((s.bavail * s.bsize) / 1024 ** 3) * 10) / 10;
  } catch {
    /* unknown */
  }
  const snap: MachineSnapshot = {
    at: new Date().toISOString(),
    host: os.hostname(),
    user: os.userInfo().username,
    os: friendlyOsName(),
    ...probe,
    freeGb,
    driveHealthy: facts.driveHealthy,
    batteryPercent: facts.batteryPercent !== null ? Math.round(facts.batteryPercent) : null,
    folders: list.folders,
    files: list.files.size,
    partial: list.partial,
  };
  return { snap, list };
}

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

/** Removes MendKit's own job files for a check-in that is being deleted. */
export function removeJobFiles(id: string): void {
  if (!ID.test(id)) return;
  for (const f of [recordFile(id), listFile(id, 'before'), listFile(id, 'after')]) fs.rmSync(f, { force: true });
}

function checkinFor(id: string) {
  if (!ID.test(String(id))) throw new Error('That check-in was not found.');
  const c = readCheckIns().find((x) => x.id === id);
  if (!c) throw new Error('That check-in was not found. It may have been deleted.');
  return c;
}

export function registerJob(ctx: { catalog: Catalog; logDir: string; tweakMgr: TweakManager; getWin: () => BrowserWindow | null; settings: { helpContact?: { name: string; email: string; phone: string } } }): void {
  const userData = app.getPath('userData');
  checkinHooks.deleted.push(removeJobFiles);

  const progress = (phase: string) => (files: number, folder: string) => ctx.getWin()?.webContents.send('mendkit:job', { phase, files, folder });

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
          const lines = s.steps.filter((x) => ['problem', 'attention'].includes(x.friendly?.level)).map((x) => `${x.friendly.title}: ${x.friendly.message}`);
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

  ipcMain.handle('job-snapshot', async (_e, id: string) => {
    const c = checkinFor(id);
    const { snap, list } = await takeMachineSnapshot([], progress('before'));
    fs.mkdirSync(jobsDir(), { recursive: true });
    fs.writeFileSync(listFile(c.id, 'before'), packFiles(list.files));
    const r = readRecord(c.id);
    // A new check-in snapshot makes any earlier hand-back comparison meaningless.
    writeRecord(c.id, { ...r, before: snap, after: undefined, comparison: undefined, checks: undefined, checksAt: undefined });
    return snap;
  });

  ipcMain.handle('job-handback', async (_e, id: string) => {
    const c = checkinFor(id);
    const r = readRecord(c.id);
    const beforeFiles = r.before ? readList(c.id, 'before') : null;
    // Folders listed at check-in are listed again even if they are gone now, so a lost folder shows.
    const { snap, list } = await takeMachineSnapshot(r.before?.folders.filter((f) => !f.error).map(({ id: fid, label, root }) => ({ id: fid, label, root })) ?? [], progress('after'));
    fs.mkdirSync(jobsDir(), { recursive: true });
    fs.writeFileSync(listFile(c.id, 'after'), packFiles(list.files));
    const files: FileComparison | null = r.before && beforeFiles ? compareFiles({ files: beforeFiles, folders: r.before.folders }, list) : null;
    progress('checks')(list.files.size, '');
    const [online, extra] = await Promise.all([quickOnline().catch(() => null), handbackFacts(c.created)]);
    let freePercent: number | null = null;
    try {
      const s = fs.statfsSync(win ? `${process.env.SystemDrive || 'C:'}\\` : '/');
      freePercent = (100 * s.bavail) / s.blocks;
    } catch {
      /* unknown */
    }
    const ch = changesSince(c.created);
    const facts: HandbackFacts = { platform: process.platform, elevated: isElevated(), online, driveHealthy: snap.driveHealthy, freePercent, batteryPercent: snap.batteryPercent, toolsInstalled: ch.tools, settingsChanged: ch.tweaks, ...extra };
    const checks = handbackChecks(facts, r.before ?? null, snap, files);
    const comparison = r.before ? compareSnapshots(r.before, snap, files) : [];
    const next: JobRecord = { ...readRecord(c.id), after: snap, checks, checksAt: new Date().toISOString(), comparison };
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
    return true;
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
      comparison: r.comparison ?? null,
      checks: r.checks ?? null,
      checksAt: r.checksAt,
      ticks: items.map((i) => ({ text: i.text, done: !!r.ticks[i.id] })),
    };
  };

  ipcMain.handle('job-report', async (_e, id: string, how: 'pdf' | 'print') => {
    const data = reportData(id);
    const html = jobReportHtml(data);
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false } });
    try {
      await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      if (how === 'print') return await new Promise<boolean>((resolve) => w.webContents.print({ printBackground: true }, (ok) => resolve(ok)));
      const safeName = (data.customer.name || 'customer').replace(/[^\p{L}\p{N} .-]+/gu, '').trim().slice(0, 60) || 'customer';
      const r = await dialog.showSaveDialog(ctx.getWin()!, { title: 'Save the job report', defaultPath: path.join(app.getPath('documents'), `Service report - ${safeName} - ${new Date().toISOString().slice(0, 10)}.pdf`), filters: [{ name: 'PDF', extensions: ['pdf'] }] });
      if (r.canceled || !r.filePath) return null;
      fs.writeFileSync(r.filePath, await w.webContents.printToPDF({ pageSize: 'Letter', printBackground: true, }));
      return r.filePath;
    } finally {
      w.destroy();
    }
  });
}
