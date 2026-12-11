import { app, ipcMain, shell } from 'electron';
import { execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { COPY_PLAN_SCRIPT, CopyPlan, planFrom, planNames } from '../engine/copyacross';
import { loadProgramKinds, psJson, readLinuxInventory } from '../engine/programs';
import { runPsJson } from '../engine/registry';
import { runRemoteAct } from '../engine/remote';
import { ActionStep, Engine, toolCommand } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { Catalog, CommandDef, PackageManager, Platform, RunSummary } from '../engine/types';
import { SECRET_KEY, SECRET_VALUE } from '../engine/appsettings';
import { classifyLeftovers, expired, homeLeftovers, kindFor, Leftover, LeftoverFacts, linuxLeftoverCandidates, macLeftoverCandidates, moveAside, ownQuarantineDir, pathsToTest, perUserProblem, QItem, qRecordProblems, QRecord, QUARANTINE_DAYS, quarantineDirFor, quarantineJob, scriptOutcome, uninstallJob, UninstallEntry, winUninstallEntries, WIN_LEFTOVER_FACTS_SCRIPT, WIN_PUTBACK_SCRIPT, WIN_QUARANTINE_SCRIPT, WIN_UNINSTALL_LIST_SCRIPT } from '../engine/uninstall';
import { isElevated } from './system';

/**
 * The full uninstaller (Technician mode). One program at a time: its own uninstaller, then a leftover scan with
 * Programs' discovery, then the ticked leftovers moved to a quarantine kept 30 days. Separate from every update
 * path: nothing here is called by app updates, and nothing here updates.
 */

const platform = process.platform as Platform;
const text = (cmd: string, args: string[], timeout = 60000): Promise<string> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (_e, out) => resolve(String(out ?? ''))));

/** The installed programs on this computer, as the uninstaller lists them. */
export async function readUninstallList(definitionsDir: string, manager: PackageManager | null): Promise<UninstallEntry[]> {
  const kinds = loadProgramKinds(definitionsDir);
  if (platform === 'win32') {
    const raw = await psJson(WIN_UNINSTALL_LIST_SCRIPT, 180000);
    if (!raw) throw new Error('Windows did not list its programs. Restart MendKit and try again.');
    return winUninstallEntries(raw, kinds);
  }
  if (platform === 'darwin') {
    const out: UninstallEntry[] = [];
    for (const dir of ['/Applications', path.join(os.homedir(), 'Applications')]) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir).filter((n) => n.endsWith('.app'));
      } catch {
        continue;
      }
      for (const n of names) {
        const p = path.join(dir, n);
        const plist = path.join(p, 'Contents', 'Info.plist');
        const get = async (k: string) => (await text('/usr/bin/plutil', ['-extract', k, 'raw', '-o', '-', plist], 10000)).trim();
        const [bundle, version] = await Promise.all([get('CFBundleIdentifier'), get('CFBundleShortVersionString')]);
        if (/^com\.apple\./.test(bundle)) continue;
        const md = (await text('/usr/bin/mdls', ['-raw', '-name', 'kMDItemPhysicalSize', '-name', 'kMDItemDateAdded', p], 10000)).split('\u0000');
        const k = kindFor(n.replace(/\.app$/, ''), '', kinds, 'darwin');
        out.push({ id: `mac:${p}`, name: n.replace(/\.app$/, ''), version, publisher: '', sizeBytes: Number(md[0]) || null, installed: /^\d{4}-\d\d-\d\d/.test(md[1] ?? '') ? md[1].slice(0, 10) : null, location: p, source: 'app', bundle, shared: false, kind: k?.id ?? '' });
      }
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }
  const inv = await readLinuxInventory(manager);
  const sizes = new Map<string, { size: number | null; date: string | null }>();
  if (manager === 'apt') for (const l of (await text('dpkg-query', ['-W', '-f', '${Package}\t${Installed-Size}\n'])).split('\n')) sizes.set(l.split('\t')[0], { size: Number(l.split('\t')[1]) * 1024 || null, date: null });
  if (manager === 'dnf' || manager === 'zypper') for (const l of (await text('rpm', ['-qa', '--qf', '%{NAME}\t%{SIZE}\t%{INSTALLTIME}\n'])).split('\n')) {
    const [n, sz, t] = l.split('\t');
    sizes.set(n, { size: Number(sz) || null, date: Number(t) ? new Date(Number(t) * 1000).toISOString().slice(0, 10) : null });
  }
  return (inv.linux?.packages ?? [])
    .map((p) => {
      const k = kindFor(p.title, '', kinds, 'linux');
      return { id: `${p.via}:${p.name}`, name: p.title, version: p.version, publisher: p.via === 'flatpak' ? 'Flatpak' : p.via === 'snap' ? 'Snap' : p.via, sizeBytes: sizes.get(p.name)?.size ?? null, installed: sizes.get(p.name)?.date ?? null, location: '', source: p.via === 'flatpak' ? 'flatpak' : p.via === 'snap' ? 'snap' : 'package', pkg: p.name, manager: p.via, shared: !!k && ['runtime', 'windows-part', 'update', 'updater'].includes(k.id), kind: k?.id ?? '' } as UninstallEntry;
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Runs one of the fixed Windows scripts with its data in a job file; prints go to the log. */
function runPsJob(script: string, job: object, write: (t: string) => void): Promise<string> {
  const file = path.join(app.getPath('temp'), `mendkit-uninstall-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(job), 'utf8');
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`$ProgressPreference='SilentlyContinue';${script}`, 'utf16le').toString('base64')], { windowsHide: true, env: { ...process.env, MENDKIT_JOB: file } });
    let out = '';
    const on = (b: Buffer) => {
      out += b.toString('utf8');
      write(b.toString('utf8'));
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    const done = () => {
      fs.rmSync(file, { force: true });
      resolve(out);
    };
    child.on('close', done);
    child.on('error', (e) => {
      out += e.message;
      done();
    });
  });
}

export function registerUninstall(ctx: { engine: Engine; catalog: Catalog; technician: () => boolean }): void {
  const { engine, catalog } = ctx;
  const defs = () => path.join(app.getAppPath(), 'definitions');
  const userData = () => app.getPath('userData');
  const programData = () => process.env.ProgramData || 'C:\\ProgramData';
  const recordsFile = () => path.join(userData(), 'uninstall-quarantine.json');
  const readRecords = (): QRecord[] => {
    try {
      const j = JSON.parse(fs.readFileSync(recordsFile(), 'utf8'));
      return Array.isArray(j) ? j : [];
    } catch {
      return [];
    }
  };
  const writeRecords = (r: QRecord[]) => fs.writeFileSync(recordsFile(), JSON.stringify(r, null, 2));
  const techOnly = () => {
    if (!ctx.technician()) throw new Error('The uninstaller is for technicians: turn on Technician mode first.');
  };
  let list: UninstallEntry[] = [];
  /** What the discovery saw before the uninstaller ran, and the folder, for the leftover scan afterwards. */
  const before = new Map<string, { entry: UninstallEntry; plan: CopyPlan | null }>();
  let leftovers: { id: string; items: Leftover[] } | null = null;

  // Leftovers kept longer than 30 days are deleted for good, only from MendKit's own quarantine folders.
  const purge = () => {
    const keep: QRecord[] = [];
    for (const r of readRecords()) {
      if (!expired(r) || qRecordProblems(r, platform, userData(), programData()).length) {
        keep.push(r);
        continue;
      }
      try {
        for (const d of r.dirs) if (ownQuarantineDir(d, platform, userData(), programData())) fs.rmSync(d, { recursive: true, force: true });
      } catch {
        keep.push(r);
      }
    }
    if (keep.length !== readRecords().length) writeRecords(keep);
  };
  try {
    purge();
  } catch {
    /* tried again next start */
  }

  const discover = async (e: UninstallEntry): Promise<CopyPlan | null> => {
    if (platform !== 'win32' || !e.location) return null;
    const { names, makers } = planNames(e.name, e.publisher);
    const raw = await runPsJson<unknown>(COPY_PLAN_SCRIPT, { name: e.name, version: e.version, publisher: e.publisher, folder: e.location, key: e.key, hive: e.hive, wow: e.wow, icon: e.icon ?? '', names, makers, secretValue: SECRET_VALUE.source, secretKey: SECRET_KEY.source }, 600000);
    return planFrom(raw);
  };

  ipcMain.handle('uninstall-list', async () => {
    list = await readUninstallList(defs(), catalog.manager);
    return { platform, elevated: isElevated(), programs: list.map((e) => ({ ...e, perUser: perUserProblem(e, isElevated()) })), quarantineDays: QUARANTINE_DAYS };
  });

  ipcMain.handle('uninstall-run', async (_e, id: string, quiet: boolean, confirmed?: boolean): Promise<{ summary: RunSummary; gone: boolean }> => {
    requireConfirmed(confirmed, 'Uninstalling a program');
    techOnly();
    const e = list.find((x) => x.id === String(id));
    if (!e) throw new Error('That program is not in the list. Read the list again.');
    if (e.blocked) throw new Error(e.blocked);
    const pu = perUserProblem(e, isElevated());
    if (pu) throw new Error(pu);
    let step: ActionStep | CommandDef;
    if (platform === 'win32') {
      if (!isElevated() && e.hive !== 'HKCU') throw new Error('Uninstalling a program for all accounts needs administrator rights. Restart MendKit as administrator (Dashboard).');
      const job = uninstallJob(e, quiet === true);
      // What the program has now, read before its uninstaller runs, so the leftover scan knows its folder and names.
      const plan = await discover(e).catch(() => null);
      before.set(e.id, { entry: e, plan });
      step = { id: 'uninstall-program', name: `Uninstall ${e.name}`, admin: e.hive !== 'HKCU', ok: `${e.name}'s uninstaller finished.`, problem: `${e.name}'s uninstaller did not finish.`, notes: [{ pattern: 'UNINSTALL_WAITING (.+?) after (\\d+ minutes?)', level: 'attention', message: "$1's uninstaller has not finished after $2. Its window may be waiting for an answer: look for it on the taskbar and finish it there. MendKit stopped waiting and left it open, so nothing was ended half-way." }], action: (write, signal) => runRemoteAct(job, write, signal, app.getPath('temp')) };
    } else if (platform === 'darwin') {
      before.set(e.id, { entry: e, plan: null });
      const own = fs.existsSync(path.dirname(e.location)) && path.dirname(e.location) !== '/Applications' ? fs.readdirSync(path.dirname(e.location)).find((n) => /^uninstall/i.test(n) && n.endsWith('.app')) : undefined;
      step = { id: 'uninstall-program', name: `Uninstall ${e.name}`, admin: false, ok: own ? `${e.name}'s own uninstaller is open. Finish it, then scan for leftovers.` : `${e.name} is in the Trash. Put it back from the Trash if it was a mistake.`, problem: `${e.name} could not be moved to the Trash. Quit it first, then try again.`, action: async (write) => {
        if (own) {
          spawn('/usr/bin/open', [path.join(path.dirname(e.location), own)], { detached: true, stdio: 'ignore' }).unref();
          write(`Opened ${own}\n`);
          return { ok: true };
        }
        await shell.trashItem(e.location);
        write(`Moved ${e.location} to the Trash\n`);
        return { ok: true };
      } };
    } else {
      before.set(e.id, { entry: e, plan: null });
      if (e.source === 'snap') {
        if (!/^[a-z0-9][a-z0-9-]{0,40}$/.test(e.pkg ?? '')) throw new Error('Not a Snap name');
        step = { id: 'uninstall-program', name: `Remove ${e.name}`, description: '', exec: 'snap', args: ['remove', e.pkg!], admin: true, literalArgs: true, typicalMinutes: 2, safety: { level: 'remove', warn: `Removes the Snap ${e.pkg}. Snap keeps a snapshot of its data for 31 days.`, undo: `snap install ${e.pkg}, then snap restore (snap saved).` }, friendly: { title: e.name, ok: `${e.name} was removed. Snap keeps a snapshot of its data for 31 days (snap saved).`, problem: `${e.name} could not be removed.` } };
      } else {
        const m = (e.source === 'flatpak' ? 'flatpak' : e.manager) as PackageManager;
        step = { ...toolCommand({ id: `program-${e.pkg}`, name: e.name, job: '', description: '', license: 'free', packages: { [m]: e.pkg! } }, 'remove', m), id: 'uninstall-program', literalArgs: true, safety: { level: 'remove', warn: `Removes ${e.name} (${e.pkg}). If anything else would be removed with it, nothing is removed.`, undo: 'Install it again from the software centre or the Tools screen.' } };
      }
    }
    const summary = await engine.runSteps('uninstall-program', `Uninstall ${e.name}`, 'command', [step], { elevated: isElevated() });
    list = await readUninstallList(defs(), catalog.manager).catch(() => list);
    const gone = platform === 'darwin' ? !fs.existsSync(e.location) : !list.some((x) => x.id === e.id);
    return { summary, gone };
  });

  ipcMain.handle('uninstall-leftovers', async (_e, id: string) => {
    techOnly();
    const b = before.get(String(id));
    if (!b) throw new Error('Uninstall the program from this screen first; the leftover scan uses what MendKit saw before.');
    const e = b.entry;
    list = await readUninstallList(defs(), catalog.manager).catch(() => list);
    if (platform !== 'darwin' && list.some((x) => x.id === e.id)) throw new Error(`${e.name} is still installed: its uninstaller may still be open or was cancelled. Finish it, then scan again.`);
    let items: Leftover[] = [];
    if (platform === 'win32') {
      const plan = e.location ? await discover(e) : null;
      if (plan) {
        const facts = await runPsJson<LeftoverFacts>(WIN_LEFTOVER_FACTS_SCRIPT, { paths: pathsToTest(e.location, plan), folder: e.location }, 300000);
        const arr = (x: unknown) => (Array.isArray(x) ? x : x ? [x] : []);
        items = classifyLeftovers({ program: { name: e.name, publisher: e.publisher, folder: e.location }, plan, facts: { exists: arr(facts.exists).map(String), sharedDlls: arr(facts.sharedDlls).map(String), pointing: arr(facts.pointing) }, others: list.map((x) => ({ name: x.name, publisher: x.publisher, location: x.location })) });
      }
    } else {
      const home = os.homedir();
      const others = list.filter((x) => x.id !== e.id).flatMap((x) => [x.name, x.bundle ?? '', x.pkg ?? '']).filter(Boolean);
      const cands = platform === 'darwin' ? macLeftoverCandidates(home, { name: e.name, bundle: e.bundle ?? '' }) : linuxLeftoverCandidates(home, [e.pkg ?? '', e.name.toLowerCase().replace(/\s+/g, '-'), e.name.toLowerCase().replace(/\s+/g, '')], e.source === 'flatpak' ? e.pkg : undefined);
      items = homeLeftovers(cands, (p) => fs.existsSync(p), others);
      // apt keeps a removed package's settings files in /etc until it is purged: listed, never removed by MendKit.
      if (e.manager === 'apt' && e.pkg && (await text('dpkg-query', ['-W', '-f', '${db:Status-Status}', e.pkg])).trim() === 'config-files') items.push({ id: `L${items.length}`, group: 'Settings kept by the system', kind: 'note', label: `${e.pkg}: settings files in /etc`, detail: `sudo apt purge ${e.pkg}`, removable: false, ticked: false, why: 'The package manager keeps these after a removal, in case it is installed again. Remove them with the command shown, if they are not needed.' });
    }
    leftovers = { id: e.id, items };
    return { program: e.name, items, folderKnown: !!e.location || platform !== 'win32' };
  });

  ipcMain.handle('uninstall-clean', async (_e, ids: string[], confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Moving leftovers to the quarantine');
    techOnly();
    if (!leftovers) throw new Error('Scan for leftovers first.');
    const want = new Set((Array.isArray(ids) ? ids : []).map(String));
    const pick = leftovers.items.filter((i) => want.has(i.id) && i.removable && i.kind !== 'note');
    if (!pick.length) throw new Error('Tick at least one leftover.');
    const name = before.get(leftovers.id)?.entry.name ?? 'a program';
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const now = new Date();
    const rec: QRecord = { id: stamp, when: now.toISOString(), expires: new Date(now.getTime() + QUARANTINE_DAYS * 86400000).toISOString(), platform, program: name, dirs: [], items: [] };
    const step: ActionStep = { id: 'uninstall-quarantine', name: `Move ${pick.length} leftover(s) of ${name} to the quarantine`, admin: platform === 'win32', ok: `The leftovers are in the quarantine for ${QUARANTINE_DAYS} days. The Undo Center can put them back.`, problem: 'Some leftovers could not be moved. The log names them.', action: async (write) => {
      let failed = 0;
      if (platform === 'win32') {
        const startMenu: Record<string, string> = { StartMenu: path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs'), CommonStartMenu: path.join(programData(), 'Microsoft', 'Windows', 'Start Menu', 'Programs'), Desktop: app.getPath('desktop'), CommonDesktop: path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop') };
        const job = quarantineJob(pick, { stamp, programData: programData(), userData: userData(), startMenu });
        const out = scriptOutcome(await runPsJob(WIN_QUARANTINE_SCRIPT, { items: job }, write));
        for (const j of job) {
          if (!out.done.includes(j.n)) continue;
          rec.items.push({ kind: j.kind, label: j.label, from: j.from, to: j.to, value: j.value, service: j.service, task: j.task, rule: j.rule });
          if (j.to) {
            const dir = quarantineDirFor(j.to, { platform, stamp, programData: programData(), userData: userData() });
            if (!rec.dirs.includes(dir)) rec.dirs.push(dir);
          }
        }
        failed = out.failed.length;
        for (const f of out.failed) write(`Could not move ${job.find((j) => j.n === f.n)?.label}: ${f.why}\n`);
      } else {
        const dir = quarantineDirFor('', { platform, stamp, programData: '', userData: userData() });
        rec.dirs.push(dir);
        pick.forEach((i, n) => {
          const to = path.join(dir, `${n}-${path.basename(i.path!)}`);
          try {
            moveAside(i.path!, to);
            rec.items.push({ kind: 'folder', label: i.label, from: i.path!, to });
            write(`Quarantined ${i.path}\n`);
          } catch (err) {
            failed++;
            write(`Could not move ${i.path}: ${(err as Error).message}\n`);
          }
        });
      }
      if (rec.items.length) writeRecords([...readRecords(), rec]);
      return failed ? { ok: false, note: `${failed} item(s) could not be moved (in use, or they need administrator rights). Restart the computer and scan again.` } : { ok: true };
    } };
    const summary = await engine.runSteps('uninstall-leftovers', `Leftovers of ${name}`, 'command', [step], { elevated: isElevated() });
    leftovers = { ...leftovers, items: leftovers.items.filter((i) => !rec.items.some((q) => q.label === i.label)) };
    return summary;
  });

  ipcMain.handle('uninstall-quarantine-list', () =>
    readRecords()
      .filter((r) => !qRecordProblems(r, platform, userData(), programData()).length)
      .map((r) => ({ id: r.id, when: r.when, expires: r.expires, program: r.program, count: r.items.length })),
  );

  ipcMain.handle('uninstall-putback', async (_e, id: string, confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Putting back leftovers');
    const r = readRecords().find((x) => x.id === String(id));
    if (!r) throw new Error('MendKit has no record of that. It may have been put back, or kept longer than 30 days and removed.');
    const bad = qRecordProblems(r, platform, userData(), programData());
    if (bad.length) throw new Error(`MendKit will not use this record, because ${bad[0]}.`);
    const step: ActionStep = { id: 'uninstall-putback', name: `Put back the leftovers of ${r.program}`, admin: platform === 'win32', ok: 'Everything is back where it was.', problem: 'Some items could not be put back. The log names them.', notes: [{ pattern: 'MK_PUTBACK_RESTART', level: 'attention', message: 'A service was put back: restart the computer for Windows to see it again.' }], action: async (write) => {
      const left: QItem[] = [];
      if (platform === 'win32') {
        const job = r.items.map((i, n) => ({ ...i, n }));
        const out = scriptOutcome(await runPsJob(WIN_PUTBACK_SCRIPT, { items: job }, write));
        for (const j of job) if (!out.done.includes(j.n)) left.push(r.items[j.n]);
        for (const n of out.inTheWay) write(`Something is already at ${job[n].from}, so ${job[n].label} was left in the quarantine.\n`);
        if (out.restart) write('MK_PUTBACK_RESTART\n');
      } else {
        for (const i of r.items) {
          try {
            if (fs.existsSync(i.from)) throw new Error(`something is already at ${i.from}`);
            moveAside(i.to!, i.from);
            write(`Put back ${i.from}\n`);
          } catch (err) {
            left.push(i);
            write(`Could not put back ${i.label}: ${(err as Error).message}\n`);
          }
        }
      }
      writeRecords(readRecords().flatMap((x) => (x.id !== r.id ? [x] : left.length ? [{ ...x, items: left }] : [])));
      return left.length ? { ok: false, note: `${left.length} item(s) are still in the quarantine.` } : { ok: true };
    } };
    return engine.runSteps('uninstall-putback', `Put back: leftovers of ${r.program}`, 'command', [step], { elevated: isElevated() });
  });
}
