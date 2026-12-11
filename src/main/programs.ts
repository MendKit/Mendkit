import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { ChildProcess, execFile, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { onPath } from '../engine/catalog';
import { ActionStep, Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { Catalog, Platform } from '../engine/types';
import { ItemSpec, ScannedItem, scanItems } from '../engine/migrate';
import { homePathMap, rewritePath } from '../engine/pathmap';
import { ChangeRecord, CollectUnit, PathEnv, pathEnvFrom, planCollection, readJournal, readUserRules, recordProblems, restoreSettings, ruleProblems, SECRET_FILE, SECRET_KEY, SECRET_VALUE, SettingsRule, undoRecord, writeJournal, writeUserRules } from '../engine/appsettings';
import { classify, Inventory, installPlanHere, loadProgramData, newTag, Program, PROGRAM_ITEM, programItemRoot, programMigrationItems, ProgramData, programsReportSection, ProgramSelection, readIncoming, readInventory, restorePlan, setProgramsContext } from '../engine/programs';
import { windowsRegistryIO, RegistryIO, runPsJson } from '../engine/registry';
import { COPY_EXTRAS_SCRIPT, COPY_EXTRAS_UNDO_SCRIPT, COPY_PLAN_SCRIPT, copyExtras, copyItems, copyKeyDeletable, copyRecordProblems, CopyPlan, copyRefusals, copyRegistryOps, copyTargets, placeFiles, planFrom, planNames, TEST_START_SCRIPT, testVerdict, valuesOutsideCreated } from '../engine/copyacross';
import { describeOfficeKeys, loadLicenses, OFFICE_KEYS_SCRIPT } from '../engine/licenses';
import { changedFiles, etwAddFileArgs, etwStartArgs, etwStartOneArgs, etwStopArgs, LEARN_MAX_MINUTES, LearnResult, parseEtwLines, parseStrace, PROCESS_WATCH_SCRIPT, providersFile, ruleFromLearn, snapshot, Snapshot, straceArgs, summarizeLearn, TRACE_READ_SCRIPT, WATCHDOG_SCRIPT, watchRoots } from '../engine/learn';
import { isElevated } from './system';
import { psJson } from '../engine/programs';

/**
 * Programs (Migrate): the report and choices on the old computer, and reinstall, settings restore and copy
 * across on the new one; learn mode; the licences list and Office keys; and the Undo Center's records.
 *
 * MERGE NOTE (agent/migrate-apps): main.ts calls registerPrograms once, and uses programItemsForSend,
 * programScanRow, withProgramRoots, isProgramItemId and programsArrivalNote where migration items are built
 * and received. When the shared "extra migration items" place exists, move those calls there.
 */

export const PROGRAMS_ITEM_ID = 'programs';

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
  incoming: () => path.join(userData(), 'programs-incoming'),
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
// State of the old computer's report
// ---------------------------------------------------------------------------------------------------------

let data: ProgramData | null = null;
let inv: Inventory | null = null;
let programs: Program[] = [];
let units: CollectUnit[] = [];
let lastIds = new Set<string>();
const plans = new Map<string, CopyPlan>();

const loadData = (): ProgramData => (data = loadProgramData(defs(), files.userRules()));

function readSelection(): ProgramSelection | null {
  try {
    const s = JSON.parse(fs.readFileSync(files.selection(), 'utf8'));
    if (typeof s.tag === 'string' && /^[0-9a-f]{10}$/.test(s.tag) && Array.isArray(s.ticked) && ['win32', 'darwin', 'linux'].includes(s.target)) return s;
  } catch {
    /* none */
  }
  return null;
}

async function ensureReport(target: Platform, catalog: Catalog): Promise<void> {
  const d = loadData();
  inv = await readInventory({ definitionsDir: defs(), manager: catalog.manager, tempDir: app.getPath('temp') });
  programs = classify(inv, d, { target });
  const used = new Set(programs.flatMap((p) => p.rules));
  units = planCollection(d.rules.filter((r) => used.has(r.id) || (r.detect[platform] as { builtin?: boolean } | undefined)?.builtin), env());
}

/** The plan for copying one program across, read from this computer (Windows). */
async function planCopy(p: Program): Promise<CopyPlan> {
  const cached = plans.get(p.id);
  if (cached) return cached;
  if (platform !== 'win32' || !p.entry || !p.location) throw new Error(`${p.name} cannot be copied across from this computer.`);
  const { names, makers } = planNames(p.name, p.publisher);
  const e = inv?.win?.entries.find((x) => x.key === p.entry!.key && x.hive === p.entry!.hive && x.wow === p.entry!.wow);
  const raw = await runPsJson<any>(COPY_PLAN_SCRIPT, { name: p.name, version: p.version, publisher: p.publisher, folder: p.location, key: p.entry.key, hive: p.entry.hive, wow: p.entry.wow, icon: e?.icon ?? '', names, makers, secretValue: SECRET_VALUE.source, secretKey: SECRET_KEY.source }, 600000);
  const plan = planFrom(raw);
  plans.set(p.id, plan);
  return plan;
}

// ---------------------------------------------------------------------------------------------------------
// Hooks for main.ts (send and receive)
// ---------------------------------------------------------------------------------------------------------

let catalogRef: Catalog | null = null;

/** The items the Programs step chose, for Send and Back up to a drive. Empty when nothing was chosen. */
export async function programItemsForSend(): Promise<ItemSpec[]> {
  const sel = readSelection();
  if (!sel || !sel.ticked.length || !catalogRef) return [];
  if (!inv || !data) await ensureReport(sel.target, catalogRef);
  const copies: { programId: string; name: string; planFile: string; items: { spec: ItemSpec; part: string }[] }[] = [];
  fs.mkdirSync(files.plans(), { recursive: true });
  for (const p of programs.filter((x) => x.verdict === 'copy' && sel.ticked.includes(`program:${x.id}`))) {
    const plan = await planCopy(p);
    if (copyRefusals(plan).length) continue;
    const planFile = path.join(files.plans(), `${p.id.replace(/[^A-Za-z0-9.-]/g, '_')}.json`);
    fs.writeFileSync(planFile, JSON.stringify(plan));
    copies.push({ programId: p.id, name: p.name, planFile, items: copyItems(plan) });
  }
  const r = await programMigrationItems({ selection: sel, programs, data: data!, env: env(), inv: inv!, reg: reg(), stagingRoot: files.outgoing(), copies });
  return r.items;
}

/** One line for the Send and backup lists, when the Programs step has chosen something. */
export async function programScanRow(): Promise<ScannedItem | null> {
  const sel = readSelection();
  if (!sel || !sel.ticked.length) return null;
  const items = await programItemsForSend().catch(() => []);
  if (!items.length) return null;
  const scanned = await scanItems(items);
  const n = sel.ticked.filter((t) => t.startsWith('settings:')).length;
  const r = sel.ticked.filter((t) => t.startsWith('program:')).length;
  return { id: PROGRAMS_ITEM_ID, label: `Programs: ${r} to reinstall or copy, settings for ${n} (chosen in Programs)`, files: scanned.reduce((x, i) => x + i.files, 0), bytes: scanned.reduce((x, i) => x + i.bytes, 0) };
}

export const isProgramItemId = (id: string): boolean => id === PROGRAMS_ITEM_ID || PROGRAM_ITEM.test(id);

/**
 * The receiving roots with program items added: an id "prog-<move>-<n>" goes into MendKit's incoming folder
 * for that move. A Proxy, so the transfer code (migrate.ts, backup.ts) needs no change to accept them.
 */
export function withProgramRoots<T extends Record<string, string>>(base: T): T {
  const incoming = files.incoming();
  return new Proxy(base, { get: (t, k) => (typeof k === 'string' && !(k in t) ? programItemRoot(incoming, k) : (t as any)[k]) });
}

/** A note for the migration results when program data arrived. */
export function programsArrivalNote(): string | null {
  const got = readIncoming(files.incoming());
  if (!got) return null;
  const m = got.manifest;
  return `The programs list from ${m.computer}${m.settings.length ? `, with settings for ${m.settings.length} program${m.settings.length === 1 ? '' : 's'},` : ''} arrived. Open Migrate, Programs, to reinstall them and put their settings back.`;
}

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
  watchdog?: ChildProcess;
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
  try {
    s.watcher?.kill();
  } catch {
    /* gone */
  }
  try {
    s.watchdog?.kill();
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

  // ----- The old computer: the report and the choices -----
  ipcMain.handle('programs-report', async (_e, target: string) => {
    const t = (['win32', 'darwin', 'linux'].includes(target) ? target : platform) as Platform;
    await ensureReport(t, catalog);
    const section = programsReportSection(programs, data!, { from: inv!.platform, target: t, technician: ctx.technician(), units });
    lastIds = new Set(section.items.map((i) => i.id));
    const sel = readSelection();
    return {
      section,
      platform,
      target: t,
      computer: inv!.computer,
      technician: ctx.technician(),
      problems: data!.ruleProblems,
      kinds: Object.fromEntries(programs.map((p) => [`program:${p.id}`, { kind: p.kind, license: p.license, copy: p.verdict === 'copy' }])),
      ticked: sel && sel.target === t ? sel.ticked.filter((x) => lastIds.has(x)) : null,
    };
  });

  ipcMain.handle('programs-choose', (_e, ticked: string[], target: string) => {
    if (!lastIds.size) throw new Error('Check the programs first.');
    const t = (['win32', 'darwin', 'linux'].includes(target) ? target : platform) as Platform;
    const list = [...new Set((Array.isArray(ticked) ? ticked : []).map(String).filter((x) => lastIds.has(x)))];
    const copyIds = programs.filter((p) => p.verdict === 'copy' && list.includes(`program:${p.id}`));
    if (copyIds.length && !ctx.technician()) throw new Error('Copying a program across needs Technician mode.');
    for (const p of copyIds) {
      const plan = plans.get(p.id);
      if (!plan) throw new Error(`Click "Check what it needs" for ${p.name} before choosing to copy it.`);
      if (copyRefusals(plan).length) throw new Error(`${p.name} cannot be copied across: ${copyRefusals(plan)[0]}`);
    }
    const old = readSelection();
    const sel: ProgramSelection = { tag: old && old.target === t ? old.tag : newTag(), target: t, ticked: list };
    fs.writeFileSync(files.selection(), JSON.stringify(sel, null, 1));
    return { reinstall: list.filter((x) => x.startsWith('program:')).length - copyIds.length, copy: copyIds.length, settings: list.filter((x) => x.startsWith('settings:')).length, data: list.filter((x) => x.startsWith('data:')).length };
  });

  ipcMain.handle('programs-forget-choices', () => {
    fs.rmSync(files.selection(), { force: true });
    fs.rmSync(files.outgoing(), { recursive: true, force: true });
    return true;
  });

  ipcMain.handle('programs-copy-plan', async (_e, id: string) => {
    techOnly('Copying a program across');
    const p = programs.find((x) => `program:${x.id}` === String(id) || x.id === String(id));
    if (!p) throw new Error('Check the programs again first.');
    plans.delete(p.id);
    const plan = await planCopy(p);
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
    const installs = installPlanHere(m, h, d, catalog.manager);
    const restore = restorePlan(m, got.dir, h, env(), d.rules);
    const copies = m.copies.map((c) => {
      const planFile = path.join(got.dir, '0', c.plan);
      const arrived = fs.existsSync(planFile) && c.items.every((it) => fs.existsSync(programItemRoot(files.incoming(), it.item)!));
      const status = platform !== 'win32' ? 'This computer is not running Windows.' : !arrived ? 'Its files have not all arrived. Run the migration again to finish it.' : '';
      return { id: c.programId, name: c.name, ok: !status, status };
    });
    return { got, m, installs, restore, copies };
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
    for (const c of m.copies.filter((x) => want.has(x.programId))) {
      const plan = planFrom(JSON.parse(fs.readFileSync(path.join(s.got.dir, '0', c.plan), 'utf8')));
      const recordId = `copy-${stamp()}-${steps.length}`;
      steps.push({
        id: `copy-${steps.length}`,
        name: `Copy ${c.name} across`,
        admin: true,
        ok: `${c.name} was copied across and started.`,
        problem: `${c.name} was not copied across.`,
        action: async (write) => {
          const refusals = copyRefusals(plan);
          if (refusals.length) return { ok: false, note: refusals.join(' ') };
          const map = homePathMap({ from: 'win32', to: 'win32', fromHome: plan.home || m.home, toHome: e.home, extra: fs.existsSync(path.win32.parse(plan.folder).root) ? [] : [{ from: plan.folder, to: path.win32.join(e.programFiles ?? 'C:\\Program Files', path.win32.basename(plan.folder)) }] });
          const staged = c.items.map((it) => ({ part: it.part, dir: programItemRoot(files.incoming(), it.item)! }));
          const t = copyTargets(plan, staged, e, map);
          if (fs.existsSync(t.folder) && fs.readdirSync(t.folder).length) return { ok: false, note: `${t.folder} is already there, so the copy was refused: ${c.name} may already be installed. Nothing was changed.` };
          const ops = copyRegistryOps(plan, map);
          const present = await windowsRegistryIO.exists(plan.topKeys);
          if (present.length) return { ok: false, note: `${c.name} already has settings in the registry here (${present[0]}), so the copy was refused. Nothing was changed.` };
          const rec: ChangeRecord = { id: recordId, kind: 'copy', when: new Date().toISOString(), title: `${c.name} (copied across)`, platform: 'win32', files: [], dirs: [], values: [], keys: [], extras: [], status: 'in-progress', folder: t.folder, publisher: plan.publisher };
          const journal = files.journal();
          const kept = placeFiles(t, rec, journal, write);
          const r = await windowsRegistryIO.apply(ops.ops);
          if (r.rolledBack) {
            await undoRecord(rec, null, { write });
            writeJournal(journal, readJournal(journal).filter((x) => x.id !== rec.id));
            return { ok: false, note: `The registry part could not be written (${r.results.find((x) => x.done === 'failed')?.err ?? 'refused'}), so the copied files were removed again. Nothing is left behind.` };
          }
          rec.keys = r.createdKeys.filter((k) => copyKeyDeletable(k));
          rec.values = valuesOutsideCreated(r.results, ops.ops, r.createdKeys);
          const a = await windowsRegistryIO.apply(ops.approved);
          rec.values.push(...valuesOutsideCreated(a.results.map((x) => ({ ...x, prev: x.prev })), ops.approved, []).map((v) => v));
          writeJournal(journal, [...readJournal(journal).filter((x) => x.id !== rec.id), rec]);
          const ex = copyExtras(plan, map);
          const made = await runPsJson<{ made: { kind: 'shortcut' | 'task' | 'firewall' | 'folder'; name: string; target?: string }[]; notes: string[] }>(COPY_EXTRAS_SCRIPT, { shortcuts: ex.shortcuts, tasks: ex.tasks, firewall: ex.firewall }).catch((err) => ({ made: [], notes: [String(err.message ?? err)] }));
          rec.extras = Array.isArray(made.made) ? made.made : made.made ? [made.made as any] : [];
          rec.status = 'done';
          writeJournal(journal, [...readJournal(journal).filter((x) => x.id !== rec.id), rec]);
          for (const n of [...ex.skipped, ...(Array.isArray(made.notes) ? made.notes : [])]) write(`${n}\n`);
          if (kept.kept.length) write(`Kept files already there (not replaced): ${kept.kept.length}\n`);
          write(`Startup entries switched off: ${plan.runs.length}\n`);
          const exe = rewritePath(plan.mainExe, map);
          const test = await runPsJson<{ started: boolean; running: boolean; window: boolean; exitCode: number | null; error: string }>(TEST_START_SCRIPT, { exe, folder: t.folder, seconds: 10 }, 120000);
          const v = testVerdict(test, c.name);
          write(`${v.message}\n`);
          if (!v.ok) {
            failedTests.push({ name: c.name, recordId });
            return { ok: false, note: `${v.message} Use "Undo this copy" (or the Undo Center) to remove exactly what was added.` };
          }
          return { ok: true, note: `${v.message} ${kept.added} files added. Its startup entries are switched off: turn them on in Startup items if wanted. The Undo Center can remove it.` };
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
        const notes: string[] = [];
        if (rec.extras?.length) {
          const r = await runPsJson<{ done: string[]; left: string[] }>(COPY_EXTRAS_UNDO_SCRIPT, { extras: rec.extras }).catch((err) => ({ done: [], left: [String(err.message ?? err)] }));
          for (const d of Array.isArray(r.done) ? r.done : [r.done]) if (d) write(`  removed: ${d}\n`);
          notes.push(...(Array.isArray(r.left) ? r.left : [r.left]).filter(Boolean));
        }
        const out = await undoRecord(rec, reg(), { write });
        notes.push(...out.leftAlone.map((x) => `Left alone: ${x}`), ...out.failed);
        if (out.complete && !notes.some((n) => !n.startsWith('Left alone'))) writeJournal(files.journal(), readJournal(files.journal()).filter((r) => r.id !== rec.id));
        for (const n of notes) write(`${n}\n`);
        return { ok: out.complete, note: `${out.restored} put back, ${out.removed} removed${out.leftAlone.length ? `, ${out.leftAlone.length} left alone because they changed after MendKit wrote them` : ''}.${out.failed.length ? ` ${out.failed.length} could not be changed; the log says why.` : ''}` };
      },
    };
    return engine.runSteps('programs-undo', `Put back: ${rec.title}`, 'migrate', [step], { elevated: isElevated() });
  });

  // ----- Learn mode -----
  ipcMain.handle('learn-start', async (_e, opts: { programId?: string; exe?: string }, confirmed?: boolean) => {
    techOnly('Learn mode');
    requireConfirmed(confirmed, 'Starting learn mode');
    if (learn) throw new Error('Learn mode is already recording. Click Stop first.');
    const p = programs.find((x) => x.id === String(opts?.programId ?? ''));
    let exe = String(opts?.exe ?? '');
    if (!exe && p) {
      if (platform === 'darwin' && p.location) exe = p.location;
      else if (platform === 'win32' && p.location) {
        const e = inv?.win?.entries.find((x) => p.entry && x.key === p.entry.key);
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
      const pf = path.join(dir, 'providers.txt');
      fs.writeFileSync(pf, providersFile());
      stopEtwNow();
      let r = await exec('logman.exe', etwStartArgs(path.join(dir, 'learn.etl'), pf));
      if (r.code !== 0) {
        r = await exec('logman.exe', etwStartOneArgs(path.join(dir, 'learn.etl')));
        if (r.code === 0) r = await exec('logman.exe', etwAddFileArgs());
      }
      if (r.code !== 0) {
        stopEtwNow();
        fs.rmSync(dir, { recursive: true, force: true });
        throw new Error(`Windows did not start the trace: ${r.out.trim().split('\n').pop() || `logman ended with code ${r.code}`}`);
      }
      learn = s;
      const enc = (script: string) => Buffer.from(`$ProgressPreference='SilentlyContinue';${script}`, 'utf16le').toString('base64');
      // The watchdog outlives MendKit: it stops the trace and deletes its folder at the time limit whatever happens.
      s.watchdog = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', enc(WATCHDOG_SCRIPT)], { windowsHide: true, detached: true, stdio: 'ignore', env: { ...process.env, MK_WAIT: String(LEARN_MAX_MINUTES * 60), MK_DIR: dir } });
      s.watchdog.unref();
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
        const out = path.join(s.dir, 'events.jsonl');
        await runPsJson(TRACE_READ_SCRIPT, { etl: path.join(s.dir, 'learn.etl'), out, pids: [...s.pids] }, 900000);
        facts = parseEtwLines(fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n') : []);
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

  ipcMain.handle('programs-installed-list', () => programs.filter((p) => p.verdict !== 'skip').map((p) => ({ id: p.id, name: p.name, location: p.location ?? '' })));

  ipcMain.handle('learn-pick-exe', async () => {
    techOnly('Learn mode');
    const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the program to record', properties: platform === 'darwin' ? ['openFile', 'treatPackageAsDirectory'] : ['openFile'], defaultPath: platform === 'win32' ? process.env.ProgramFiles : platform === 'darwin' ? '/Applications' : '/usr/bin', filters: platform === 'win32' ? [{ name: 'Programs', extensions: ['exe'] }] : undefined });
    if (r.canceled || !r.filePaths[0]) return null;
    const f = r.filePaths[0];
    if (SECRET_FILE.test(path.basename(f))) throw new Error('Choose the program file itself.');
    return f;
  });
}
