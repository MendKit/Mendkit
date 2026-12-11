import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { ChildProcess, execFile, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { onPath } from '../engine/catalog';
import { ActionStep, Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { Catalog, Platform } from '../engine/types';
import * as crypto from 'crypto';
import { ItemSpec } from '../engine/migrate';
import { ReportSection } from '../engine/premove';
import { OldProfile } from '../engine/olddrive';
import { oldProgramsPlan } from '../engine/oldprograms';
import { ItemSupplier, MoveContext } from './movehooks';
import { homePathMap, rewritePath } from '../engine/pathmap';
import { ChangeRecord, PathEnv, pathEnvFrom, readJournal, readUserRules, recordProblems, restoreSettings, ruleProblems, SECRET_FILE, SECRET_KEY, SECRET_VALUE, SettingsRule, thisComputer, undoRecord, writeJournal, writeUserRules } from '../engine/appsettings';
import { arrivalNote, classify, copiesHere, CopyCheck, Inventory, installPlanHere, liveProgramsPlan, loadProgramData, planReportSection, Program, PROGRAM_SLOTS, ProgramData, ProgramsPlan, readIncoming, readInventory, restorePlan, setProgramsContext, slotItem, writeStaging } from '../engine/programs';
import { windowsRegistryIO, RegistryIO, runPsJson } from '../engine/registry';
import { applyCopy, COPY_PLAN_SCRIPT, copyItems, copyRecordProblems, CopyPlan, copyRefusals, planFrom, planNames, undoChanges } from '../engine/copyacross';
import { describeOfficeKeys, loadLicenses, OFFICE_KEYS_SCRIPT } from '../engine/licenses';
import { changedFiles, etwRead, etwStart, etwStopArgs, LEARN_MAX_MINUTES, LearnResult, parseStrace, PROCESS_WATCH_SCRIPT, ruleFromLearn, snapshot, Snapshot, startWatchdog, straceArgs, summarizeLearn, watchRoots } from '../engine/learn';
import { isElevated } from './system';
import { psJson } from '../engine/programs';

/**
 * Programs (Migrate): the Programs section of the move report and the items behind it on the old computer (or
 * old drive); reinstall, settings restore and copy across on the new one; learn mode; the licences list and
 * Office keys; and the Undo Center's records. main.ts calls registerPrograms once; the move itself reaches
 * programsReportSection and programsSupplier through src/main/movehooks.ts.
 */

interface Ctx {
  engine: Engine;
  catalog: Catalog;
  getWin: () => BrowserWindow | null;
  technician: () => boolean;
}

const userData = () => app.getPath('userData');
const defs = () => path.join(app.getAppPath(), 'definitions');
const files = {
  selection: () => path.join(userData(), 'programs-selection.json'),
  outgoing: () => path.join(userData(), 'programs-outgoing'),
  // One folder per computer: MendKit run from a USB stick must never offer one customer's programs on the next one's computer.
  incoming: () => path.join(userData(), 'programs-incoming', crypto.createHash('sha256').update(thisComputer()).digest('hex').slice(0, 16)),
  journal: () => path.join(userData(), 'programs-undo.json'),
  undoDir: () => path.join(userData(), 'programs-undo'),
  userRules: () => path.join(userData(), 'appsettings.user.json'),
  learn: () => path.join(userData(), 'learn-traces'),
  plans: () => path.join(userData(), 'programs-plans'),
};
const platform = process.platform as Platform;
const env = (): PathEnv => pathEnvFrom(platform, os.homedir(), process.env, app.getPath('documents'));
const reg = (): RegistryIO | null => (platform === 'win32' ? windowsRegistryIO : null);
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

// ---------------------------------------------------------------------------------------------------------
// The old computer: the plan behind the Programs section of the move report
// ---------------------------------------------------------------------------------------------------------

let data: ProgramData | null = null;
/** This computer's programs, read for learn mode, copy checks and the report. */
let hereRead: { at: number; inv: Inventory; programs: Program[] } | null = null;
/** The plan behind the last Programs section for this computer: the slots the report's ticks refer to. */
let livePlan: { plan: ProgramsPlan; at: number; stagedAt: number; items: ItemSpec[] } | null = null;
/** Plans for old drives, by the profile's folder. */
const oldPlans = new Map<string, { plan: ProgramsPlan | null; items: ItemSpec[] | null }>();
const plans = new Map<string, CopyPlan>();
let catalogRef: Catalog | null = null;
let technicianRef: () => boolean = () => false;

const loadData = (): ProgramData => (data = loadProgramData(defs(), files.userRules()));

async function readHere(fresh = false): Promise<{ inv: Inventory; programs: Program[] }> {
  if (!fresh && hereRead && Date.now() - hereRead.at < 120000) return hereRead;
  const inv = await readInventory({ definitionsDir: defs(), manager: catalogRef?.manager ?? null, tempDir: app.getPath('temp') });
  hereRead = { at: Date.now(), inv, programs: classify(inv, loadData(), {}) };
  return hereRead;
}

/** The plan for copying one program across, read from this computer (Windows). */
async function planCopy(p: Program, inv: Inventory): Promise<CopyPlan> {
  const cached = plans.get(p.id);
  if (cached) return cached;
  if (platform !== 'win32' || !p.entry || !p.location) throw new Error(`${p.name} cannot be copied across from this computer.`);
  const { names, makers } = planNames(p.name, p.publisher);
  const e = inv.win?.entries.find((x) => x.key === p.entry!.key && x.hive === p.entry!.hive && x.wow === p.entry!.wow);
  const raw = await runPsJson<any>(COPY_PLAN_SCRIPT, { name: p.name, version: p.version, publisher: p.publisher, folder: p.location, key: p.entry.key, hive: p.entry.hive, wow: p.entry.wow, icon: e?.icon ?? '', names, makers, secretValue: SECRET_VALUE.source, secretKey: SECRET_KEY.source }, 600000);
  const plan = planFrom(raw);
  plans.set(p.id, plan);
  return plan;
}

const copyCheck = async (p: Program, inv: Inventory): Promise<CopyCheck> => {
  const plan = await planCopy(p, inv);
  return { plan, folderBytes: plan.folderBytes, folderFiles: plan.folderFiles, refusals: copyRefusals(plan), items: copyItems(plan) };
};

/** Builds the plan for this computer: its programs, their settings and registry values, and copy checks in Technician mode. */
async function buildLivePlan(): Promise<NonNullable<typeof livePlan>> {
  plans.clear();
  const h = await readHere(true);
  const plan = await liveProgramsPlan({ definitionsDir: defs(), userRulesFile: files.userRules(), manager: catalogRef?.manager ?? null, tempDir: app.getPath('temp'), technician: technicianRef(), reg: reg(), readInventory: async () => h.inv, copyCheck });
  livePlan = { plan, at: Date.now(), stagedAt: 0, items: [] };
  return livePlan;
}

// ---------------------------------------------------------------------------------------------------------
// Plugged into the move (src/main/movehooks.ts)
// ---------------------------------------------------------------------------------------------------------

/**
 * The Programs section of the pre-move report. On the old computer it reads this computer; for Copy from an old
 * drive it reads the old drive's registry files. A plan made moments ago (by the items below, for the same
 * report) is used again, so the report's lines and the items that travel are the same slots.
 */
export async function programsReportSection(ctx?: MoveContext): Promise<ReportSection | null> {
  if (!catalogRef) return null;
  if (ctx?.old) {
    const plan = oldPlan(ctx.old, true);
    if (!plan) return { id: 'programs', title: 'Programs', items: [{ id: 'old-not-windows', name: 'Programs', verdict: 'skip', selected: false, detail: `Programs on an old ${ctx.old.platform === 'darwin' ? 'Mac' : 'Linux'} drive are not listed one by one. Reinstall them from the app list above, and their settings come with the app settings.` }] };
    return planReportSection(plan);
  }
  const p = livePlan && Date.now() - livePlan.at < 90000 ? livePlan : await buildLivePlan();
  return planReportSection(p.plan);
}

/** The old drive's plan for this profile, made once (and again for a new report). */
function oldPlan(p: OldProfile, fresh = false): ProgramsPlan | null {
  const had = oldPlans.get(p.home);
  if (had && !fresh) return had.plan;
  let plan: ProgramsPlan | null = null;
  try {
    plan = oldProgramsPlan(p, loadData(), { workDir: app.getPath('temp'), here: platform, technician: technicianRef(), manager: catalogRef?.manager ?? null });
  } catch {
    plan = null;
  }
  oldPlans.set(p.home, { plan, items: null });
  return plan;
}

/** Every slot of the plan as a migration item; the move sends the ones whose report line is ticked. */
function liveItems(): ItemSpec[] | Promise<ItemSpec[]> {
  const fresh = livePlan && Date.now() - livePlan.stagedAt < 300000 && livePlan.items.length ? livePlan : null;
  if (fresh) return fresh.items;
  return (async () => {
    const lp = livePlan ?? (await buildLivePlan());
    lp.items = writeStaging(lp.plan, files.outgoing()).items;
    lp.stagedAt = Date.now();
    return lp.items;
  })();
}

function oldDriveItems(p: OldProfile): ItemSpec[] {
  const had = oldPlans.get(p.home);
  if (had?.items) return had.items;
  const plan = had ? had.plan : oldPlan(p);
  if (!plan) return [];
  const items = writeStaging(plan, path.join(files.outgoing(), 'old-drive')).items;
  oldPlans.set(p.home, { plan, items });
  return items;
}

/** Where each slot lands here: one folder per sending computer (a top-up or a move run again finds it), a new one per backup or old drive. */
function slotRoots(ctx: MoveContext): Record<string, string> {
  const f = ctx.from;
  const name = ctx.role === 'receive' && f?.home ? `from-${crypto.createHash('sha1').update(`${f.platform ?? ''}|${f.home}|${f.user ?? ''}`).digest('hex').slice(0, 12)}` : `${ctx.role}-${stamp()}-${crypto.randomBytes(3).toString('hex')}`;
  const dir = path.join(files.incoming(), name);
  const out: Record<string, string> = {};
  for (let n = 0; n < PROGRAM_SLOTS; n++) out[slotItem(n)] = path.join(dir, String(n));
  return out;
}

export const programsSupplier: ItemSupplier = {
  id: 'programs',
  items: (ctx) => {
    if (!catalogRef) return [];
    if (ctx.old) return oldDriveItems(ctx.old);
    if (ctx.role !== 'send' && ctx.role !== 'backup') return [];
    return liveItems();
  },
  roots: (ctx) => (catalogRef ? slotRoots(ctx) : {}),
  afterArrival: async () => {
    const note = arrivalNote(readIncoming(files.incoming()));
    return note ? [note] : [];
  },
};

// ---------------------------------------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------------------------------------

const exec = (cmd: string, args: string[], timeout = 60000): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (err: any, stdout) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout ?? '') })));

/** The names of the programs running now, without .exe. */
async function runningNames(): Promise<string[]> {
  if (platform === 'win32') return (await exec('tasklist.exe', ['/fo', 'csv', '/nh'])).out.split(/\r?\n/).map((l) => /^"([^"]+)"/.exec(l)?.[1].replace(/\.exe$/i, '') ?? '').filter(Boolean);
  return (await exec('ps', platform === 'darwin' ? ['-axco', 'comm='] : ['-eo', 'comm='])).out.split('\n').map((s) => s.trim()).filter(Boolean);
}

const globRe = (g: string) => new RegExp(`^${g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');


// ---------------------------------------------------------------------------------------------------------
// Learn mode state
// ---------------------------------------------------------------------------------------------------------

interface LearnSession {
  kind: 'etw' | 'strace' | 'changes';
  dir: string;
  name: string;
  publisher: string;
  installDir?: string;
  pids: Set<number>;
  watcher?: ChildProcess;
  watchdog?: number;
  child?: ChildProcess;
  straceOut?: string;
  before?: Snapshot;
  timer?: NodeJS.Timeout;
  started: number;
}
let learn: LearnSession | null = null;
let lastLearn: { result: LearnResult; name: string; detectName: string } | null = null;

function stopEtwNow(): void {
  if (platform === 'win32') spawnSync('logman.exe', etwStopArgs(), { windowsHide: true, timeout: 30000 });
}

/** Stops whatever learn mode started. The trace folder is deleted unless the trace is still to be read. */
async function endLearn(keepTrace: boolean): Promise<void> {
  const s = learn;
  learn = null;
  if (!s) return;
  if (s.timer) clearTimeout(s.timer);
  if (s.kind === 'etw') stopEtwNow();
  // strace stops tracing and lets the program go on its own (Stop also closes the program, see learn-stop).
  if (s.kind === 'strace' && s.child?.pid) {
    try {
      process.kill(s.child.pid, 'SIGTERM');
    } catch {
      /* already ended */
    }
  }
  try {
    s.watcher?.kill();
  } catch {
    /* gone */
  }
  try {
    if (s.watchdog) process.kill(s.watchdog);
  } catch {
    /* gone */
  }
  if (!keepTrace) fs.rmSync(s.dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------------------------------------

export function registerPrograms(ctx: Ctx): void {
  const { engine, catalog } = ctx;
  catalogRef = catalog;
  technicianRef = ctx.technician;
  setProgramsContext({ definitionsDir: defs(), userRulesFile: files.userRules(), manager: catalog.manager, tempDir: app.getPath('temp') });
  const techOnly = (what: string) => {
    if (!ctx.technician()) throw new Error(`${what} needs Technician mode.`);
  };

  // A learn-mode trace left running by a crash is stopped, and any trace files left behind are deleted.
  if (platform === 'win32') spawn('logman.exe', etwStopArgs(), { windowsHide: true, stdio: 'ignore' }).on('error', () => undefined);
  fs.rmSync(files.learn(), { recursive: true, force: true });
  process.on('exit', () => {
    if (learn?.kind === 'etw') stopEtwNow();
    if (learn) fs.rmSync(learn.dir, { recursive: true, force: true });
  });

  // ----- The old computer: what copying a program across needs (Technician mode) -----
  ipcMain.handle('programs-copy-list', async () => {
    techOnly('Copying a program across');
    if (platform !== 'win32') return [];
    const h = await readHere(true);
    return h.programs.filter((p) => p.verdict === 'copy').map((p) => ({ id: p.id, name: p.name, version: p.version, why: p.why }));
  });

  ipcMain.handle('programs-copy-plan', async (_e, id: string) => {
    techOnly('Copying a program across');
    const h = await readHere();
    const p = h.programs.find((x) => x.id === String(id));
    if (!p) throw new Error('Check the programs again first.');
    plans.delete(p.id);
    const plan = await planCopy(p, h.inv);
    const refusals = copyRefusals(plan);
    return {
      refusals,
      folder: plan.folder,
      bytes: plan.folderBytes,
      files: plan.folderFiles,
      keys: plan.topKeys,
      runs: plan.runs.map((r) => r.n),
      tasks: plan.tasks.map((t) => t.name),
      firewall: plan.firewall.map((f) => f.display),
      folders: plan.folders.map((f) => `${f.base === 'PROGRAMDATA' ? 'ProgramData' : f.base === 'APPDATA' ? 'AppData\\Roaming' : 'AppData\\Local'}\\${f.name}`),
      shortcuts: plan.shortcuts.map((s) => s.rel),
      mainExe: plan.mainExe,
    };
  });

  ipcMain.handle('licenses-list', () => loadLicenses(defs()).map((l) => ({ id: l.id, name: l.name, kind: l.kind, before: l.before, after: l.after, keyNote: l.keyNote, key: l.key })));

  // Product keys: only on a click, only to the screen. Never written to a log, report or the job history.
  ipcMain.handle('office-keys', async () => {
    if (platform !== 'win32') return { keys: [], note: 'Office product keys are read on Windows only. On a Mac, Office is tied to the Microsoft account it was installed with.' };
    const raw = await psJson(OFFICE_KEYS_SCRIPT, 120000);
    const keys = describeOfficeKeys(raw);
    return { keys, note: keys.length ? '' : 'No Microsoft Office registration was found on this computer.' };
  });

  // ----- The new computer -----
  let hereCache: { at: number; inv: Inventory } | null = null;
  const here = async (fresh = false): Promise<Inventory> => {
    if (!fresh && hereCache && Date.now() - hereCache.at < 60000) return hereCache.inv;
    const i = await readInventory({ definitionsDir: defs(), manager: catalog.manager, tempDir: app.getPath('temp') });
    hereCache = { at: Date.now(), inv: i };
    return i;
  };
  const incomingState = async (fresh: boolean) => {
    const got = readIncoming(files.incoming());
    if (!got) return null;
    const d = loadData();
    const h = await here(fresh);
    const m = got.manifest;
    const installs = installPlanHere(got, h, d, catalog.manager);
    const restore = restorePlan(got, h, env(), d.rules);
    const arrivedCopies = copiesHere(got);
    const copies = arrivedCopies.map((c) => {
      const status = platform !== 'win32' ? 'This computer is not running Windows.' : !c.complete ? 'Its program folder did not arrive. Tick it in the move report and move again.' : '';
      return { id: c.programId, name: c.name, ok: !status, status };
    });
    return { got, m, installs, restore, copies, arrivedCopies };
  };

  ipcMain.handle('programs-incoming', async (_e, fresh?: boolean) => {
    const s = await incomingState(fresh === true);
    if (!s) return null;
    const { m } = s;
    return {
      from: { computer: m.computer, platform: m.platform, made: m.made },
      here: platform,
      technician: ctx.technician(),
      installs: s.installs,
      restore: s.restore.map((r) => ({ ruleId: r.ruleId, name: r.name, status: r.status, why: r.why, oldVersion: r.oldVersion, newVersion: r.newVersion, ticked: r.ticked, closeFirst: r.closeFirst, after: r.after, what: [...new Set(r.units.map((u) => u.label))].concat(r.registry.length ? [`${r.registry.reduce((n, k) => n + k.values.length, 0)} registry values`] : []) })),
      copies: s.copies,
      manual: m.programs.filter((p) => p.verdict === 'manual').map((p) => ({ id: p.id, name: p.name, why: p.why, before: p.before, after: p.after })),
    };
  });

  ipcMain.handle('programs-install', async (_e, ids: string[], confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Installing programs');
    const s = await incomingState(false);
    if (!s) throw new Error('No programs list has arrived on this computer.');
    const want = new Set((Array.isArray(ids) ? ids : []).map(String));
    const pick = s.installs.filter((i) => want.has(i.id) && i.source && !i.already);
    if (!pick.length) throw new Error('Tick at least one program that can be installed here.');
    const r = await engine.runAppInstalls(pick.map((i) => ({ name: i.name, manager: i.source!.manager, pkg: i.source!.pkg })), { elevated: isElevated() });
    hereCache = null;
    return r;
  });

  ipcMain.handle('programs-restore', async (_e, ids: string[], confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Restoring program settings');
    const s = await incomingState(true);
    if (!s) throw new Error('No program settings have arrived on this computer.');
    const want = new Set((Array.isArray(ids) ? ids : []).map(String));
    // Ready ones, and in Technician mode those whose versions could not be read (the screen says so before).
    const pick = s.restore.filter((r) => want.has(r.ruleId) && (r.status === 'ready' || (r.status === 'unknown-version' && ctx.technician())));
    if (!pick.length) throw new Error('Tick at least one program whose settings can be restored here.');
    const m = s.m;
    const map = homePathMap({ from: m.platform, to: platform, fromHome: m.home, toHome: os.homedir() });
    const running = await runningNames();
    const steps: ActionStep[] = pick.map((r) => ({
      id: `restore-${r.ruleId}`,
      name: `Restore ${r.name} settings`,
      admin: false,
      ok: `${r.name} settings were restored. What they replaced is kept, and the Undo Center can put it back.`,
      problem: `${r.name} settings were not restored.`,
      action: async (write) => {
        const open = r.closeFirst.filter((c) => running.some((n) => globRe(c).test(n)));
        if (open.length) return { ok: false, note: `${r.name} is open (${open.join(', ')}). Close it, then restore again. Nothing was changed.` };
        const out = await restoreSettings({ recordId: `settings-${r.ruleId}-${stamp()}`, title: `${r.name} settings`, platform, units: r.units, registry: r.registry, map: map.pairs.length ? map : null, reg: reg(), undoDir: files.undoDir(), journal: files.journal(), log: { write } });
        const parts = [`${out.added} added`, `${out.replaced} replaced (old copies kept)`, `${out.same} already the same`];
        if (out.registryWritten) parts.push(`${out.registryWritten} registry values set`);
        if (out.dataSavedBeside.length) write(`Saved beside a different file of the same name:\n${out.dataSavedBeside.map((p) => `  ${p}`).join('\n')}\n`);
        if (out.registryFailed) return { ok: false, note: `Files: ${parts.join(', ')}. The registry part was not changed: ${out.registryFailed}. The Undo Center can put the files back.` };
        return { ok: true, note: `${parts.join(', ')}.${out.dataSavedBeside.length ? ` ${out.dataSavedBeside.length} of the customer's files were saved beside a different file of the same name.` : ''}${r.after ? ` ${r.after}` : ''}` };
      },
    }));
    return engine.runSteps('programs-restore', 'Restore program settings', 'migrate', steps, { elevated: isElevated() });
  });

  ipcMain.handle('programs-copy', async (_e, ids: string[], confirmed?: boolean) => {
    techOnly('Copying a program across');
    requireConfirmed(confirmed, 'Copying programs across');
    if (platform !== 'win32') throw new Error('Copying a program across works between Windows computers.');
    if (!isElevated()) throw new Error('Copying a program across needs administrator rights: click Restart as administrator on the Dashboard first.');
    const s = await incomingState(false);
    if (!s) throw new Error('No programs have arrived on this computer.');
    const want = new Set((Array.isArray(ids) ? ids : []).map(String));
    const m = s.m;
    const e = env();
    const failedTests: { name: string; recordId: string }[] = [];
    const steps: ActionStep[] = [];
    for (const c of s.arrivedCopies.filter((x) => want.has(x.programId) && x.complete)) {
      const plan = planFrom(c.plan);
      const recordId = `copy-${stamp()}-${steps.length}`;
      steps.push({
        id: `copy-${steps.length}`,
        name: `Copy ${c.name} across`,
        admin: true,
        ok: `${c.name} was copied across and started.`,
        problem: `${c.name} was not copied across.`,
        action: async (write) => {
          const map = homePathMap({ from: 'win32', to: 'win32', fromHome: plan.home || m.home, toHome: e.home, extra: fs.existsSync(path.win32.parse(plan.folder).root) ? [] : [{ from: plan.folder, to: path.win32.join(e.programFiles ?? 'C:\\Program Files', path.win32.basename(plan.folder)) }] });
          const staged = c.staged.filter((x) => fs.existsSync(x.dir));
          const r = await applyCopy({ plan, staged, env: e, map, reg: windowsRegistryIO, journal: files.journal(), recordId, runPs: runPsJson, write });
          if (r.tested && !r.ok) failedTests.push({ name: c.name, recordId });
          return { ok: r.ok, note: r.note };
        },
      });
    }
    if (!steps.length) throw new Error('Tick at least one program that arrived for copying.');
    const summary = await engine.runSteps('programs-copy', 'Copy programs across', 'migrate', steps, { elevated: true });
    return { summary, failedTests };
  });

  ipcMain.handle('programs-clear-incoming', (_e, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Deleting the received program data');
    fs.rmSync(files.incoming(), { recursive: true, force: true });
    return true;
  });

  // ----- Undo Center -----
  const validRecord = (r: ChangeRecord): string[] => (r.kind === 'copy' ? copyRecordProblems(r, files.undoDir(), env()) : recordProblems(r, files.undoDir(), env()));
  ipcMain.handle('programs-undo-list', () =>
    readJournal(files.journal())
      .filter((r) => r.platform === platform)
      .map((r) => ({ id: r.id, kind: r.kind, title: r.title, when: r.when, status: r.status, details: [`${r.files.length} file${r.files.length === 1 ? '' : 's'}`, ...(r.values.length ? [`${r.values.length} registry value${r.values.length === 1 ? '' : 's'}`] : []), ...(r.keys.length ? [`${r.keys.length} registry key${r.keys.length === 1 ? '' : 's'}`] : []), ...((r.extras ?? []).length ? [`${(r.extras ?? []).length} shortcuts, tasks or firewall rules`] : [])], problems: validRecord(r) })),
  );

  ipcMain.handle('programs-undo', async (_e, id: string, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Putting back what Programs changed');
    const rec = readJournal(files.journal()).find((r) => r.id === String(id));
    if (!rec) throw new Error('MendKit has no record of that change. It may have been put back already.');
    const bad = validRecord(rec);
    if (bad.length) throw new Error(`MendKit will not use this record, because it does not look like one MendKit wrote: ${bad[0]}.`);
    const step: ActionStep = {
      id: 'programs-undo',
      name: `Put back: ${rec.title}`,
      admin: rec.kind === 'copy',
      ok: 'Put back as it was.',
      problem: 'Not everything could be put back.',
      action: async (write) => {
        const out = await undoChanges(rec, reg(), runPsJson, write);
        if (out.complete) writeJournal(files.journal(), readJournal(files.journal()).filter((r) => r.id !== rec.id));
        return { ok: out.complete, note: out.note };
      },
    };
    return engine.runSteps('programs-undo', `Put back: ${rec.title}`, 'migrate', [step], { elevated: isElevated() });
  });

  // ----- Learn mode -----
  ipcMain.handle('learn-start', async (_e, opts: { programId?: string; exe?: string }, confirmed?: boolean) => {
    techOnly('Learn mode');
    requireConfirmed(confirmed, 'Starting learn mode');
    if (learn) throw new Error('Learn mode is already recording. Click Stop first.');
    const h = opts?.programId ? await readHere() : null;
    const p = h?.programs.find((x) => x.id === String(opts?.programId ?? ''));
    let exe = String(opts?.exe ?? '');
    if (!exe && p) {
      if (platform === 'darwin' && p.location) exe = p.location;
      else if (platform === 'win32' && p.location) {
        const e = h?.inv.win?.entries.find((x) => p.entry && x.key === p.entry.key);
        const icon = String(e?.icon ?? '').replace(/^"|"$/g, '').replace(/,-?\d+$/, '');
        exe = /\.exe$/i.test(icon) && fs.existsSync(icon) ? icon : (fs.readdirSync(p.location).filter((f) => /\.exe$/i.test(f) && !/unins|setup|update|crash/i.test(f)).map((f) => path.join(p.location!, f))[0] ?? '');
      } else if (platform === 'linux' && p.install) exe = p.install.manager === 'flatpak' ? `flatpak:${p.install.pkg}` : p.install.pkg;
    }
    if (!exe) throw new Error('Choose the program file to start (Browse), or pick a program from the list.');
    const name = p?.name ?? path.basename(exe).replace(/\.(exe|app)$/i, '');
    const dir = path.join(files.learn(), `learn-${stamp()}`);
    fs.mkdirSync(dir, { recursive: true });
    const s: LearnSession = { kind: 'changes', dir, name, publisher: p?.publisher ?? '', installDir: p?.location, pids: new Set(), started: Date.now() };
    if (platform === 'win32') {
      if (!isElevated()) throw new Error('Learn mode records with Windows\' own event tracing, which needs administrator rights. Click Restart as administrator on the Dashboard, then try again.');
      if (!/\.exe$/i.test(exe) || !fs.existsSync(exe)) throw new Error(`${exe} is not a program file on this computer.`);
      s.kind = 'etw';
      s.installDir = s.installDir ?? path.dirname(exe);
      try {
        await etwStart(dir, (c, a) => exec(c, a));
      } catch (err) {
        fs.rmSync(dir, { recursive: true, force: true });
        throw err;
      }
      learn = s;
      const enc = (script: string) => Buffer.from(`$ProgressPreference='SilentlyContinue';${script}`, 'utf16le').toString('base64');
      // The watchdog outlives MendKit: it stops the trace and deletes its folder at the time limit whatever happens.
      try {
        s.watchdog = await startWatchdog(dir, LEARN_MAX_MINUTES * 60, runPsJson);
      } catch {
        await endLearn(false);
        throw new Error('The timer that stops the trace by itself could not be started, so the trace was stopped and deleted. Try again; if it happens again, restart MendKit.');
      }
      s.child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
      s.child.on('error', () => undefined);
      s.child.unref();
      if (s.child.pid) s.pids.add(s.child.pid);
      s.watcher = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc(PROCESS_WATCH_SCRIPT)], { windowsHide: true, env: { ...process.env, MK_PID: String(s.child.pid ?? 0), MK_FOLDER: s.installDir ?? '' } });
      let buf = '';
      s.watcher.stdout?.on('data', (d) => {
        buf += String(d);
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 1);
          try {
            for (const x of [].concat(JSON.parse(line).pids ?? [])) s.pids.add(Number(x));
          } catch {
            /* partial */
          }
        }
      });
      s.watcher.on('error', () => undefined);
    } else {
      const flat = exe.startsWith('flatpak:') ? exe.slice(8) : '';
      const strace = platform === 'linux' && !flat && onPath('strace');
      if (!strace) s.before = snapshot(watchRoots(platform, os.homedir()));
      learn = s;
      if (strace) {
        s.kind = 'strace';
        s.straceOut = path.join(dir, 'strace.txt');
        s.child = spawn('strace', straceArgs(s.straceOut, exe), { detached: true, stdio: 'ignore' });
      } else if (platform === 'darwin') s.child = spawn('open', ['-a', exe], { stdio: 'ignore' });
      else s.child = spawn(flat ? 'flatpak' : exe, flat ? ['run', flat] : [], { detached: true, stdio: 'ignore' });
      s.child.on('error', () => undefined);
      s.child.unref();
    }
    s.timer = setTimeout(() => {
      if (learn === s) void endLearn(false);
    }, LEARN_MAX_MINUTES * 60000);
    return { kind: s.kind, name, minutes: LEARN_MAX_MINUTES };
  });

  ipcMain.handle('learn-cancel', async () => {
    await endLearn(false);
    return true;
  });

  ipcMain.handle('learn-stop', async () => {
    const s = learn;
    if (!s) throw new Error('Learn mode is not recording. It may have stopped at its time limit; start it again.');
    await endLearn(true);
    try {
      let facts;
      if (s.kind === 'etw') {
        facts = await etwRead(s.dir, [...s.pids], runPsJson);
      } else if (s.kind === 'strace') {
        try {
          process.kill(-(s.child?.pid ?? 0));
        } catch {
          /* already closed */
        }
        facts = { registry: [], files: parseStrace(fs.existsSync(s.straceOut!) ? fs.readFileSync(s.straceOut!, 'utf8') : ''), events: 0 };
      } else facts = { registry: [], files: changedFiles(s.before!, snapshot(watchRoots(platform, os.homedir()))), events: 0 };
      const result = summarizeLearn(facts, { platform, env: env(), name: s.name, publisher: s.publisher, installDir: s.installDir });
      lastLearn = { result, name: s.name, detectName: s.name };
      return { kind: s.kind, name: s.name, ...result, seconds: Math.round((Date.now() - s.started) / 1000) };
    } finally {
      fs.rmSync(s.dir, { recursive: true, force: true });
    }
  });

  ipcMain.handle('learn-save', (_e, picks: number[], name: string) => {
    techOnly('Learn mode');
    if (!lastLearn) throw new Error('Record a program first.');
    const chosen = (Array.isArray(picks) ? picks : []).map(Number).map((i) => lastLearn!.result.places[i]).filter((p) => p && p.savable);
    if (!chosen.length) throw new Error('Tick at least one folder or key that can be saved.');
    const d = loadData();
    const mine = readUserRules(files.userRules());
    const { rule, problems } = ruleFromLearn({ name: String(name || lastLearn.name).slice(0, 80), platform, places: chosen, existing: d.rules.map((r) => r.id), detectName: lastLearn.detectName });
    if (problems.length) throw new Error(`The rule could not be saved: ${problems[0]}`);
    writeUserRules(files.userRules(), [...mine, rule]);
    data = null;
    return { id: rule.id, name: rule.name };
  });

  ipcMain.handle('rules-list', () => {
    const d = loadData();
    return { builtIn: d.rules.filter((r) => !r.user).length, mine: d.rules.filter((r) => r.user).map((r) => ({ id: r.id, name: r.name, note: r.note ?? '', places: [...(r.files ?? []).map((f) => f.label), ...(r.registry ?? []).map((g) => g.key)] })), problems: d.ruleProblems };
  });

  ipcMain.handle('rules-export', async () => {
    const mine = readUserRules(files.userRules());
    if (!mine.length) throw new Error('You have no rules of your own to export yet.');
    const r = await dialog.showSaveDialog(ctx.getWin()!, { title: 'Export your settings rules', defaultPath: 'mendkit-settings-rules.json', filters: [{ name: 'MendKit settings rules', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    if (fs.existsSync(r.filePath) && path.resolve(r.filePath) === path.resolve(files.userRules())) throw new Error('Choose another place than MendKit\'s own rules file.');
    writeUserRules(r.filePath, mine);
    return { file: r.filePath, count: mine.length };
  });

  ipcMain.handle('rules-import', async () => {
    const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Import settings rules', properties: ['openFile'], filters: [{ name: 'MendKit settings rules', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    let incoming: SettingsRule[];
    try {
      const d = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
      if (d?.mendkit !== 'appsettings' || !Array.isArray(d.rules)) throw new Error('not ours');
      incoming = d.rules;
    } catch {
      throw new Error('That file is not a MendKit settings rules export.');
    }
    const d = loadData();
    const mine = readUserRules(files.userRules());
    const added: string[] = [];
    const refused: string[] = [];
    for (const rule of incoming) {
      const p = ruleProblems(rule);
      if (p.length) refused.push(`${rule?.name ?? rule?.id ?? 'A rule'}: ${p[0]}`);
      else if (d.rules.some((x) => x.id === rule.id)) refused.push(`${rule.name}: you already have a rule with the id "${rule.id}"`);
      else {
        mine.push(rule);
        added.push(rule.name);
      }
    }
    writeUserRules(files.userRules(), mine);
    data = null;
    return { added, refused };
  });

  ipcMain.handle('rules-delete', (_e, id: string, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Deleting a settings rule');
    const mine = readUserRules(files.userRules());
    if (!mine.some((r) => r.id === String(id))) throw new Error('That rule is not one of yours.');
    writeUserRules(files.userRules(), mine.filter((r) => r.id !== String(id)));
    data = null;
    return true;
  });

  ipcMain.handle('programs-installed-list', async () => (await readHere()).programs.filter((p) => p.verdict !== 'skip').map((p) => ({ id: p.id, name: p.name, location: p.location ?? '' })));

  ipcMain.handle('learn-pick-exe', async () => {
    techOnly('Learn mode');
    const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the program to record', properties: platform === 'darwin' ? ['openFile', 'treatPackageAsDirectory'] : ['openFile'], defaultPath: platform === 'win32' ? process.env.ProgramFiles : platform === 'darwin' ? '/Applications' : '/usr/bin', filters: platform === 'win32' ? [{ name: 'Programs', extensions: ['exe'] }] : undefined });
    if (r.canceled || !r.filePaths[0]) return null;
    const f = r.filePaths[0];
    if (SECRET_FILE.test(path.basename(f))) throw new Error('Choose the program file itself.');
    return f;
  });
}
