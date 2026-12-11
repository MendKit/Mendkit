import { app, BrowserWindow, net, session, dialog, ipcMain, shell } from 'electron';
import * as os from 'os';
import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { currentPlatform, loadCatalog, onPath, withToolPaths } from '../engine/catalog';
import { ActionStep, directToolDirs, Engine, installedListCommands, installedTools, toolCheckCommand } from '../engine/runner';
import { CommandDef, EngineEvent, Level, RunSummary, StepResult, ToolDef } from '../engine/types';
import { publisherDownload, publisherInstall } from '../engine/publisher';
import { AppUpdate, parseWingetUpgrade, parseBrewOutdated, appUpdateCommands, updateCategoriesFor, updateSteps, MAC_ASKPASS_SCRIPT } from '../engine/appupdates';
import { AppList, installPlan, loadApps, missingPackages, normalizeAppList, registerMozillaProfiles } from '../engine/apps';
import { detectApps } from './apps';
import { advise } from '../engine/advisor';
import { isRisky, requireConfirmed, SAFETY_NET, wantsNet } from '../engine/safety';
import { registerExtras } from './extras';
import { registerRemoteAudit } from './remote-audit';
import { notify, registerBatch3, unattendedRecipe } from './batch3';
import { gatherFacts } from './advisor';
import { JobHandle, readBackup, runBackup, runImport, runRestore } from '../engine/backup';
import { currentDesktops, gsettings, linuxDesktop, linuxTweaksAvailable, loadTweaks, macDefaults, memoryRegistry, TweakManager, windowsRegistry } from '../engine/tweaks';
import { AccessGrant, findProfiles, grantAccessCommand, grantRecord, isLiveProfile, lockedFolders, oldApps, oldItems, OldProfile, revokeAccessCommand } from '../engine/olddrive';
import { registerBatch4 } from './batch4';
import { registerMacTools } from './mactools';
import { registerPermissions } from './permissions';
import { registerLinuxTools } from './linuxtools';
import { registerSwitchLinux } from './switchlinux';
import { registerWinTools } from './wintools';
import { registerBrowsers } from './browsers';
import { registerRecover } from './recover';
import { registerUpgrade } from './upgrade';
import { registerPhone } from './phone';
import { registerHistory } from './history';
import { registerCheckIn } from './checkin';
import { registerFeatures2 } from './features2';
import { registerSecurity } from './security'; // agent/security-tools
import { registerJob } from './job';
import { registerCopyCheck } from './copycheck';
import { registerUpdater } from './updater';
import { offlineInstallSteps, quickOnline, readCache, registerOffline } from './offline';
import { applyPortableMode, jobScheduled, jobsSupported, registerBatch5, scheduleJob, Job } from './batch5';
import { adoptInstalls, browserSpots, CHROMIUM_FILES } from '../engine/browserdata';
import { desktopFolders, moveNewShortcuts, shortcutsNow } from '../engine/shortcuts';
import { addressesForDisplay, DestinationHandle, discover, failureAdvice, ItemSpec, KEEP_PAIRING_MS, KeptPairing, KeptPairings, localAddresses, MigrateEvent, MigrateSummary, runSource, scanItems, ScannedItem, SourceHandle, startDestination } from '../engine/migrate';
import { getSpecs, getDrives, getSystemInfo, getTemps, isElevated } from './system';
import { MoveCore, registerMoveCore } from './movecore';
import { SETTINGS_ITEM } from '../engine/moveitems';
import { bundleForDrive, readBundle } from '../engine/sysmove';
import { planAccounts, rewriteArrived, rootsForPlan, USER_FOLDERS } from '../engine/accounts';
import { selfTempFolder } from '../engine/wintools';
// Drives and USB kits (agent/drives-usb): failing-drive guard, imaging, SSD upgrade, Rescue USB, Windows install USB.
import { registerDrivesUsb } from './drivesusb';
import { guardCommands, guardPath } from './drivesguard';
import { healthAfterMaintenance, registerBenchShop } from './benchshop'; // [bench-shop]
// [migrate-apps] Programs: verdicts, settings, copy across and learn mode (src/main/programs.ts; plugged into the move in movehooks.ts).
import { registerPrograms } from './programs';

type Mode = 'simple' | 'technician';
interface Settings {
  mode: Mode;
  helpContact?: { name: string; email: string; phone: string };
}

let win: BrowserWindow | null = null;
let engine: Engine;
let logDir: string;
let settingsFile: string;
let settings: Settings = { mode: 'simple' };
/** What would be lost if MendKit closed now (a move running), or null. Set by the Migrate handlers. */
let closeGuard: (() => { message: string; detail: string } | null) | null = null;
/** Called once MendKit is closing for good, to write out what a move in progress has recorded. */
let onClosing: (() => void) | null = null;
let closeAnyway = false;

function loadSettings(): void {
  try {
    const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
    if (s.mode === 'simple' || s.mode === 'technician') settings.mode = s.mode;
    if (s.helpContact && typeof s.helpContact === 'object') settings.helpContact = { name: String(s.helpContact.name ?? ''), email: String(s.helpContact.email ?? ''), phone: String(s.helpContact.phone ?? '') };
  } catch {
    /* first run */
  }
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#0b1416',
    title: 'MendKit',
    icon: path.join(app.getAppPath(), 'renderer', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.loadFile(path.join(app.getAppPath(), 'renderer', 'index.html'));
  // Closing during a move (or a repair) asks first: the work stops, though files already copied stay.
  win.on('close', (e) => {
    const w = win;
    const why = closeAnyway || !w ? null : closeGuard?.() ?? (engine?.isBusy() ? { message: 'MendKit is still working on a job.', detail: 'Closing now stops it part-way.' } : null);
    if (!why || !w) {
      onClosing?.();
      return;
    }
    e.preventDefault();
    void dialog.showMessageBox(w, { type: 'warning', buttons: ['Keep MendKit open', 'Close anyway'], defaultId: 0, cancelId: 0, noLink: true, title: 'MendKit', message: why.message, detail: why.detail }).then((r) => {
      if (r.response !== 1) return;
      closeAnyway = true;
      w.close();
    });
  });
  win.on('closed', () => (win = null));
}

/**
 * How admin steps get root on macOS and Linux: one shell per run, started through the system's own
 * password prompt (polkit on Linux, a macOS dialog through sudo's askpass hook). Windows uses UAC instead.
 */
function macAskpass(): string {
  const askpass = path.join(app.getPath('userData'), 'askpass.sh');
  fs.writeFileSync(askpass, MAC_ASKPASS_SCRIPT, { mode: 0o700 });
  return askpass;
}

function privilegedSpawner(): (() => ChildProcess) | undefined {
  if (process.platform === 'linux' && onPath('pkexec')) return () => spawn('pkexec', ['/bin/sh', '-s'], { stdio: 'pipe' });
  if (process.platform === 'darwin') {
    return () => spawn('/usr/bin/sudo', ['-A', '--', '/bin/sh', '-s'], { stdio: 'pipe', env: { ...process.env, SUDO_ASKPASS: macAskpass() } });
  }
  return undefined;
}

function registerIpc(): void {
  const catalog = loadCatalog(path.join(app.getAppPath(), 'definitions'), currentPlatform());
  if (process.platform === 'darwin') process.env.SUDO_ASKPASS = macAskpass();
  engine = new Engine(catalog, logDir, privilegedSpawner());
  engine.on('event', (e: EngineEvent) => win?.webContents.send('mendkit:event', e));

  ipcMain.handle('system-info', () => getSystemInfo());
  ipcMain.handle('system-drives', () => getDrives());
  ipcMain.handle('specs', () => getSpecs());
  ipcMain.handle('temps', () => getTemps());
  ipcMain.handle('settings-get', () => settings);
  ipcMain.handle('settings-set-mode', (_e, mode: Mode) => {
    if (mode !== 'simple' && mode !== 'technician') throw new Error('Bad mode');
    settings.mode = mode;
    fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2));
    return settings;
  });
  ipcMain.handle('catalog', () => ({
    platform: catalog.platform,
    commands: [...catalog.commands.values()].map(({ id, name, description, admin, heavy, needsRestart, typicalMinutes, safety }) => ({
      id,
      name,
      description,
      admin,
      safety: safety ?? { level: 'read' },
      // Windows saves a restore point before a single risky command; recipes carry their own.
      restorePointFirst: catalog.platform === 'win32' && wantsNet({ safety }) && catalog.commands.has(SAFETY_NET.win32),
      heavy: !!heavy,
      needsRestart: !!needsRestart,
      typicalMinutes: typicalMinutes ?? 1,
    })),
    recipes: catalog.recipes.map((r) => {
      const steps = r.steps[catalog.platform] ?? [];
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        simpleMode: r.simpleMode,
        steps: steps.map((s) => catalog.commands.get(s.command)!.name),
        detail: steps.map((s) => {
          const c = catalog.commands.get(s.command)!;
          return { name: c.friendly?.title ?? c.name, description: c.description, admin: c.admin, needsRestart: !!c.needsRestart, minutes: c.typicalMinutes ?? 1, gate: !!s.gate, safety: c.safety ?? { level: 'read' } };
        }),
        typicalMinutes: steps.reduce((sum, s) => sum + (catalog.commands.get(s.command)!.typicalMinutes ?? 1), 0),
        needsAdmin: steps.some((s) => catalog.commands.get(s.command)!.admin),
      };
    }),
  }));

  ipcMain.handle('run-recipe', (_e, id: string, overrideGates: boolean) => {
    const recipe = catalog.recipes.find((r) => r.id === id);
    if (!recipe) throw new Error('Unknown recipe');
    if (settings.mode === 'simple' && !recipe.simpleMode) throw new Error('This recipe needs Technician mode');
    // drives-usb: a recipe that works the drive hard (disk check, defragment, full scan) first checks the drive is not failing.
    return guardCommands((recipe.steps[catalog.platform] ?? []).map((s) => catalog.commands.get(s.command)).filter((c): c is NonNullable<typeof c> => !!c)).then(() =>
      engine.runRecipe(id, { elevated: isElevated(), overrideGates: settings.mode === 'technician' && overrideGates === true }));
  });
  ipcMain.handle('run-command', async (_e, id: string, confirmed?: boolean, overrideGates?: boolean) => {
    if (settings.mode !== 'technician') throw new Error('Single commands need Technician mode');
    const def = catalog.commands.get(String(id));
    if (!def) throw new Error('Unknown command');
    // A command that changes or deletes something only runs after the screen's confirmation, and on Windows
    // after a restore point, so there is a way back.
    if (isRisky(def)) requireConfirmed(confirmed, def.name);
    await guardCommands([def]); // drives-usb: refused on a failing drive until the technician chooses to carry on
    if (catalog.platform === 'win32' && wantsNet(def)) return engine.runGuarded(SAFETY_NET.win32, def.id, { elevated: isElevated(), overrideGates: overrideGates === true });
    return engine.runCommand(def.id, { elevated: isElevated() });
  });
  ipcMain.handle('cancel', () => engine.cancel());

  ipcMain.handle('tools', () => ({
    supported: catalog.manager !== null,
    manager: catalog.manager,
    tools: catalog.tools.map(({ id, name, job, description, license, homeUseOnly }) => ({ id, name, job, description, license, homeUseOnly: !!homeUseOnly })),
    // Tools MendKit installed itself. Any other installed tool is the customer's own copy.
    byMendKit: extras.mendkitInstalled(),
  }));
  ipcMain.handle('tools-status', async (): Promise<string[]> => {
    // Tools installed from the publisher's zip (when winget could not) are found by their program file.
    const direct = catalog.tools.filter((t) => t.windowsZip && directToolDirs(process.env).some((d) => fs.existsSync(path.join(d, t.windowsZip!.exe)))).map((t) => t.id);
    return [...new Set([...(await toolsStatus()), ...direct])];
  });
  const toolsStatus = async (): Promise<string[]> => {
    const installed: string[] = [];
    if (!catalog.manager) return installed;
    const manager = catalog.manager;
    // Fast path: one listing of everything installed, instead of one question per tool.
    const text = (cmd: string[]) => new Promise<string | null>((resolve) => execFile(cmd[0], cmd.slice(1), { windowsHide: true, timeout: 120000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => resolve(err ? null : String(stdout))));
    if (manager === 'winget') {
      const tmp = path.join(app.getPath('temp'), `mendkit-installed-${Date.now()}.json`);
      await text(['winget.exe', 'export', '-o', tmp, '--accept-source-agreements', '--disable-interactivity']);
      try {
        const data = JSON.parse(fs.readFileSync(tmp, 'utf8'));
        const ids: string[] = (Array.isArray(data?.Sources) ? data.Sources : []).flatMap((s: any) => (Array.isArray(s?.Packages) ? s.Packages : [])).map((p: any) => String(p?.PackageIdentifier ?? ''));
        if (ids.length) return installedTools(catalog.tools, manager, [ids.join('\n')]);
      } catch {
        /* fall through to the slow way */
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    } else {
      const outs = await Promise.all(installedListCommands(manager).map(text));
      if (outs.length && outs.every((o) => o !== null)) return installedTools(catalog.tools, manager, outs as string[]);
    }
    // Slow path: ask about each tool, four at a time. Exit code 0 means it is installed.
    const check = (t: (typeof catalog.tools)[number]) => toolCheckCommand(t, manager);
    const queue = [...catalog.tools];
    const worker = async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        const tool = t;
        const found = await new Promise<boolean>((resolve) =>
          execFile(check(tool)[0], check(tool).slice(1), { windowsHide: true, timeout: 60000 }, (err) => resolve(!err)),
        );
        if (found) installed.push(tool.id);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return installed;
  };
  ipcMain.handle('tools-install-many', (_e, ids: string[]) => {
    if (settings.mode !== 'technician') throw new Error('Installing tools needs Technician mode');
    const list = [...new Set((Array.isArray(ids) ? ids : []).map(String))];
    if (!list.length) throw new Error('Tick at least one tool');
    return installTools(list).then((s) => (extras.noteToolRun(s), s));
  });
  // With no internet on Windows, tools in the offline cache are installed from there instead of through winget.
  const installTools = async (ids: string[]): Promise<RunSummary> => {
    if ((process.platform === 'win32' || process.platform === 'linux') && readCache().size && !(await quickOnline())) {
      return engine.runSteps('install-tools', `Install ${ids.length} tool${ids.length === 1 ? '' : 's'} from the offline cache`, 'tool', await offlineInstallSteps(catalog, ids), { elevated: isElevated() });
    }
    const summary = ids.length === 1 ? await engine.runTool(ids[0], 'install', { elevated: isElevated() }) : await engine.runToolInstalls(ids, { elevated: isElevated() });
    // winget's catalog can list a download the publisher has removed (HWiNFO): get the newest one from the
    // publisher instead, through Chromium's own network stack, and put that result in place of the failure.
    if (process.platform !== 'win32') return summary;
    const retry = summary.steps.filter((st) => st.status === 'failed').map((st) => catalog.tools.find((t) => `install-${t.id}` === st.command)).filter((t): t is ToolDef => !!t && !!t.windowsDownload);
    if (!retry.length) return summary;
    const again = await engine.runSteps('install-publisher', 'Install from the publisher', 'tool', retry.map((t) => ({
      id: `install-${t.id}`,
      name: `Install ${t.name} from the publisher`,
      admin: false,
      ok: `${t.name} was installed from the publisher's own download (winget's link was out of date), signature checked.`,
      problem: `${t.name} could not be installed.`,
      action: async (write) => {
        const dir = fs.mkdtempSync(path.join(app.getPath('temp'), 'mendkit-pub-'));
        try {
          const f = await publisherDownload(t, dir, (u) => net.fetch(u), write);
          const out = await publisherInstall(t, dir, f, isElevated());
          write(`${out}\n`);
          return /MK_DIRECT_OK/.test(out) ? { ok: true } : { ok: false, note: out.replace(/^MK_DIRECT_FAILED\s*/, 'It did not install: ') };
        } catch (e) {
          // Last resort: open the publisher's download page so the file can be fetched by hand in the browser.
          const page = t.windowsDownload?.sources[0]?.page;
          if (page && page.startsWith('https://')) shell.openExternal(page);
          return { ok: false, note: `${(e as Error).message}${page ? ' The download page has been opened in your web browser.' : ''}` };
        } finally {
          fs.rmSync(dir, { recursive: true, force: true });
        }
      },
    })), { elevated: isElevated() });
    for (const st of again.steps) summary.steps = summary.steps.map((x) => (x.command === st.command ? st : x));
    return summary;
  };
  ipcMain.handle('app-version', () => app.getVersion());
  ipcMain.handle('guides', () => JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'definitions', 'guides.json'), 'utf8')));
  ipcMain.handle('tool-action', (_e, id: string, action: string, confirmed?: boolean) => {
    if (settings.mode !== 'technician') throw new Error('Installing tools needs Technician mode');
    if (action !== 'install' && action !== 'remove') throw new Error('Bad action');
    // Removing uninstalls a program, which may be the customer's own copy: only after the screen's confirmation.
    if (action === 'remove') requireConfirmed(confirmed, 'Removing a tool');
    return (action === 'install' ? installTools([String(id)]) : engine.runTool(id, action, { elevated: isElevated() })).then((s) => (extras.noteToolRun(s), s));
  });

  // ----- Tweaks -----
  const defsDir = path.join(app.getAppPath(), 'definitions');
  // Windows registry, macOS defaults, or on Linux gsettings (GNOME, Cinnamon), KDE config files and xfconf (XFCE).
  // MENDKIT_TEST_TWEAKS=1 swaps in an in-memory registry with the Windows tweak list, so the screen can be tested anywhere.
  const testTweaks = process.env.MENDKIT_TEST_TWEAKS === '1';
  const tweakBackend = testTweaks ? memoryRegistry() : catalog.platform === 'win32' ? windowsRegistry : catalog.platform === 'darwin' ? macDefaults : linuxDesktop;
  const desktops = currentDesktops();
  const tweakData = testTweaks || catalog.platform !== 'linux' ? loadTweaks(defsDir, testTweaks ? 'win32' : catalog.platform) : loadTweaks(defsDir, 'linux', (all) => linuxTweaksAvailable(all, desktops));
  const tweakMgr = new TweakManager(tweakData.tweaks, tweakBackend ?? gsettings, path.join(app.getPath('userData'), 'tweak-journal.json'));
  const extras = registerExtras({ engine, catalog, logDir, tweakMgr, getWin: () => win, settings, saveSettings: () => fs.writeFileSync(settingsFile, JSON.stringify(settings, null, 2)) });
  registerRemoteAudit(engine);
  const techOnly = () => {
    if (settings.mode !== 'technician') throw new Error('Tweaks need Technician mode');
  };
  ipcMain.handle('tweaks', async () => ({
    supported: tweakBackend !== null && tweakData.tweaks.length > 0,
    tweaks: tweakData.tweaks.map(({ id, name, description, group, admin, needsSignOut }) => ({ id, name, description, group, admin, needsSignOut: !!needsSignOut })),
    presets: tweakData.presets,
    status: await tweakMgr.status(),
    undoable: tweakMgr.journalIds(),
  }));
  ipcMain.handle('tweaks-apply', async (_e, desired: Record<string, boolean>) => {
    techOnly();
    const status = await tweakMgr.status();
    const steps = tweakData.tweaks.filter((t) => typeof desired?.[t.id] === 'boolean' && desired[t.id] !== status[t.id]).map((t) => tweakMgr.step(t.id, desired[t.id]));
    if (!steps.length) return null;
    return engine.runActions('tweaks', 'Apply tweaks', 'tweak', steps, { elevated: isElevated() });
  });
  ipcMain.handle('tweaks-undo-all', () => {
    techOnly();
    const steps = tweakMgr.journalIds().map((id) => tweakMgr.step(id, false));
    if (!steps.length) return null;
    return engine.runActions('tweaks-undo', 'Undo MendKit tweaks', 'tweak', steps, { elevated: isElevated() });
  });
  ipcMain.handle('tweaks-export', async (_e, ids: string[]) => {
    techOnly();
    const r = await dialog.showSaveDialog(win!, { title: 'Export tweak preset', defaultPath: 'mendkit-tweaks.json', filters: [{ name: 'MendKit tweaks', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return null;
    const known = new Set(tweakData.tweaks.map((t) => t.id));
    const on = (Array.isArray(ids) ? ids : []).map(String).filter((id) => known.has(id));
    fs.writeFileSync(r.filePath, JSON.stringify({ mendkit: 'tweaks', version: 1, on }, null, 2));
    return { file: r.filePath, count: on.length };
  });
  ipcMain.handle('tweaks-import', async () => {
    techOnly();
    const r = await dialog.showOpenDialog(win!, { title: 'Import tweak preset', properties: ['openFile'], filters: [{ name: 'MendKit tweaks', extensions: ['json'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const data = JSON.parse(fs.readFileSync(r.filePaths[0], 'utf8'));
    if (data.mendkit !== 'tweaks' || !Array.isArray(data.on)) throw new Error('That file is not a MendKit tweaks export');
    const known = new Set(tweakData.tweaks.map((t) => t.id));
    return data.on.map(String).filter((id: string) => known.has(id));
  });
  ipcMain.handle('restart-explorer', () => {
    techOnly();
    if (process.platform !== 'win32') return false;
    spawn('cmd.exe', ['/c', 'taskkill /f /im explorer.exe & start explorer.exe'], { windowsHide: true, detached: true, stdio: 'ignore' });
    return true;
  });

  // ----- Migration -----
  const appsFile = path.join(app.getPath('userData'), 'apps-from-other-computer.json');
  const mig = (e: object) => win?.webContents.send('mendkit:migrate', e);
  const size = (b: number) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.max(b ? 1 : 0, Math.round(b / 1024 ** 2))} MB`);
  let dest: DestinationHandle | null = null;
  let source: SourceHandle | null = null;
  /** A send is being prepared or running (reading the settings comes before the connection). */
  let sendBusy = false;
  let stopFind: (() => void) | null = null;
  // Pairings kept in memory, never on disk, so the next move between the same two computers needs no new code.
  const receivePairings = new KeptPairings();
  let sendPairing: (KeptPairing & { peer: string; host: string; port: number; until: number }) | null = null;
  const forgetSendPairing = () => {
    sendPairing?.key.fill(0);
    sendPairing = null;
  };
  const keptSend = () => {
    if (sendPairing && sendPairing.until <= Date.now()) {
      forgetSendPairing();
      mig({ phase: 'pairing-kept', peer: null });
    }
    return sendPairing;
  };
  /** MendKit's own data folder is never sent or backed up, even when it sits in Downloads or on the Desktop (portable). */
  const notOurData = (items: ItemSpec[]): ItemSpec[] => items.map((i) => ({ ...i, skipPaths: [...(i.skipPaths ?? []), app.getPath('userData')] }));

  /**
   * Chrome, Edge and Brave: bookmarks, history, the sites' icons, the most visited sites and the address bar's
   * suggestions. Never passwords, cookies or autofill. Close the browser first on the old computer: it keeps
   * its history locked while open.
   */
  const browserItems = (): ItemSpec[] =>
    browserSpots(process.platform as 'win32' | 'darwin' | 'linux', os.homedir(), process.env.LOCALAPPDATA, app.getPath('appData'))
      .filter((s) => s.kind === 'chromium')
      .map((s) => ({ id: s.item, label: `${s.name} ${s.id === 'edge' ? 'favourites' : 'bookmarks'} and history`, root: s.dir, only: CHROMIUM_FILES }));
  /** What can be moved, and where it lives on this computer. Password stores, cookies and caches are left out. */
  const migrateItems = (): ItemSpec[] => {
    const items: ItemSpec[] = [
      { id: 'desktop', label: 'Desktop', root: app.getPath('desktop') },
      { id: 'documents', label: 'Documents', root: app.getPath('documents') },
      { id: 'pictures', label: 'Pictures', root: app.getPath('pictures') },
      { id: 'music', label: 'Music', root: app.getPath('music') },
      { id: 'videos', label: 'Videos', root: app.getPath('videos') },
      { id: 'downloads', label: 'Downloads', root: app.getPath('downloads') },
    ];
    if (process.platform === 'win32') {
      const roaming = app.getPath('appData');
      const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
      const secrets = ['logins.json', 'logins-backup.json', 'key4.db', 'cert9.db', 'cookies.sqlite', 'cookies.sqlite-wal', 'parent.lock', 'lock', 'cache2', 'startupCache', 'Crash Reports'];
      items.push(
        { id: 'firefox', label: 'Firefox profile (bookmarks, history, add-ons)', root: path.join(roaming, 'Mozilla', 'Firefox'), exclude: secrets },
        { id: 'thunderbird', label: 'Thunderbird mail and settings', root: path.join(roaming, 'Thunderbird'), exclude: secrets },
        { id: 'libreoffice', label: 'LibreOffice settings', root: path.join(roaming, 'LibreOffice') },
        { id: 'vscode', label: 'VS Code settings', root: path.join(roaming, 'Code', 'User'), exclude: ['workspaceStorage', 'globalStorage', 'History'] },
        ...browserItems(),
      );
    }
    if (process.platform !== 'win32') {
      const home = os.homedir();
      const mac = process.platform === 'darwin';
      const support = mac ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
      const secrets = ['logins.json', 'logins-backup.json', 'key4.db', 'cert9.db', 'cookies.sqlite', 'cookies.sqlite-wal', 'parent.lock', 'lock', '.parentlock', 'cache2', 'startupCache', 'Crash Reports', 'Pending Pings'];
      items.push(
        { id: 'firefox', label: 'Firefox profile (bookmarks, history, add-ons)', root: mac ? path.join(support, 'Firefox') : path.join(home, '.mozilla', 'firefox'), exclude: secrets },
        { id: 'thunderbird', label: 'Thunderbird mail and settings', root: mac ? path.join(home, 'Library', 'Thunderbird') : path.join(home, '.thunderbird'), exclude: secrets },
        { id: 'libreoffice', label: 'LibreOffice settings', root: path.join(support, mac ? 'LibreOffice' : 'libreoffice') },
        { id: 'vscode', label: 'VS Code settings', root: path.join(support, 'Code', 'User'), exclude: ['workspaceStorage', 'globalStorage', 'History'] },
        ...browserItems(),
      );
    }
    // If a user folder is not set up, the system reports the home folder itself; never treat that as one item.
    const home = path.resolve(os.homedir());
    const seen = new Set<string>();
    return items.filter((i) => {
      const root = path.resolve(i.root);
      if (root === home || seen.has(root)) return false;
      seen.add(root);
      return true;
    });
  };

  // ----- App matching between systems -----
  const appTable = loadApps(path.join(app.getAppPath(), 'definitions'));
  const hasFlatpak = process.platform === 'linux' && onPath('flatpak');
  // Linux: app packages this distribution does not carry under the listed name, found in the background
  // at start, so installs fall back to Flatpak instead of failing.
  const nativeMissing = new Set<string>();
  const linuxManager = process.platform === 'linux' ? catalog.manager : null;
  if (linuxManager) {
    const ok = (cmd: string[]) => new Promise<boolean>((resolve) => execFile(cmd[0], cmd.slice(1), { timeout: 60000 }, (err) => resolve(!err)));
    void missingPackages(linuxManager, appTable.map((a) => a[linuxManager]).filter((x): x is string => !!x), ok).then((list) => list.forEach((n) => nativeMissing.add(n)), () => undefined);
  }
  const unavailable = (pkg: string) => nativeMissing.has(pkg);
  registerSwitchLinux({ appTable });
  registerBatch3({ engine, catalog, tweakMgr, presets: tweakData.presets, appTable, hasFlatpak, unavailable, getWin: () => win, logDir, noteToolRun: extras.noteToolRun });
  registerBatch4({ engine, getWin: () => win, logDir });
  registerMacTools({ engine, getWin: () => win });
  registerPermissions();
  registerLinuxTools({ engine });
  registerWinTools({ engine });
  registerBrowsers({ engine });
  registerRecover({ engine, getWin: () => win });
  registerDrivesUsb({ engine, getWin: () => win, logDir, shop: () => settings.helpContact?.name ?? '' }); // drives-usb
  registerUpgrade({ engine });
  registerPhone({ engine, getWin: () => win });
  registerHistory();
  registerCheckIn();
  registerUpdater({ getWin: () => win, busy: () => engine.isBusy() || job !== null });
  registerOffline({ engine, catalog, getWin: () => win });
  registerBatch5({ engine, getWin: () => win, portable });
  registerFeatures2({ engine, catalog, getWin: () => win, technician: () => settings.mode === 'technician' });
  // agent/security-tools: virus removal, sign-in help, network tools, full uninstaller (src/main/security.ts).
  registerSecurity({ engine, catalog, getWin: () => win, technician: () => settings.mode === 'technician', noteToolRun: extras.noteToolRun });
  registerPrograms({ engine, catalog, getWin: () => win, technician: () => settings.mode === 'technician' }); // [migrate-apps]
  // The job behind a check-in (snapshots, hand-back checks, job report), Before and after, and Check a copy.
  registerJob({ catalog, logDir, tweakMgr, getWin: () => win, settings });
  registerCopyCheck({ getWin: () => win });
  registerBenchShop({ engine, catalog, logDir, getWin: () => win, settings, technician: () => settings.mode === 'technician', portable }); // [bench-shop]
  // Migrate's pre-move report, settings, Outlook, game saves, accounts, the old drive's registry and the top-up.
  const core: MoveCore = registerMoveCore({ engine, getWin: () => win, settings, technician: () => settings.mode === 'technician', baseItems: () => migrateItems(), oldProfile: (i) => oldProfiles[i] });
  const receivedApps = (): AppList | null => {
    try {
      return normalizeAppList(JSON.parse(fs.readFileSync(appsFile, 'utf8')), appTable);
    } catch {
      return null;
    }
  };
  const appPlan = () => {
    const list = receivedApps();
    return list ? { list, plan: installPlan(list, appTable, catalog.manager, hasFlatpak, unavailable) } : null;
  };
  const canInstallApps = () => {
    const p = appPlan();
    return !!p && (p.plan.wingetImport || p.plan.installs.length > 0);
  };

  /** After files arrive: list migrated Firefox and Thunderbird profiles, and turn clashing bookmark files into something importable. */
  const finishArrival = (m: MigrateSummary): string[] => {
    const notes: string[] = [];
    const roots = Object.fromEntries(migrateItems().map((i) => [i.id, i.root]));
    for (const [id, name] of [['firefox', 'Firefox'], ['thunderbird', 'Thunderbird']] as const) {
      // A new computer: the old computer's profiles.ini replaced this one's, so the program opens the old profile.
      // A copy installed in another folder here is pointed at it too (it would otherwise start an empty profile).
      const ini = (m.replaced ?? []).find((r) => r.file === `${id}/profiles.ini`);
      if (ini && roots[id]) {
        try {
          adoptInstalls(roots[id], ini.keptAt, (m.replaced ?? []).find((r) => r.file === `${id}/installs.ini`)?.keptAt ?? null);
        } catch {
          /* the old computer's file stays as it arrived */
        }
        notes.push(`${name} opens the old computer's profile. This computer's own (new, empty) profile is left in its folder, unused.`);
        continue;
      }
      try {
        const added = roots[id] ? registerMozillaProfiles(roots[id]) : [];
        // Firefox: "Put browser data in place" makes it the profile Firefox opens. Thunderbird: switched by hand.
        if (added.length && id === 'thunderbird') notes.push(`${name} already had a profile here, so the one from the old computer was added beside it. Open ${name}'s profile manager (about:profiles) to switch to "${added[0]}".`);
      } catch {
        /* leave the profile folders as they arrived */
      }
    }
    // The browser here already had its own bookmarks and history (or profile), so the old computer's arrived beside
    // them and the browser does not show them yet: one click puts them in place (with the browser closed).
    const waiting = core.browsersWaiting();
    if (waiting.length) notes.push(`${waiting.join(', ')} already had ${waiting.length === 1 ? 'its' : 'their'} own bookmarks and history here, so the old computer's arrived beside them. Close ${waiting.length === 1 ? 'it' : 'them'}, then choose "Put browser data in place" to see the old computer's bookmarks and history there.`);
    return notes;
  };

  const saveMigration = (m: MigrateSummary, startedAt: Date, extraNotes: string[] = []): RunSummary => {
    const base = path.join(logDir, `${startedAt.toISOString().replace(/[:.]/g, '-')}_migration`);
    const lines: string[] = [];
    const step = (id: string, name: string, level: Level, message: string): StepResult => ({ command: id, name, status: level === 'attention' || level === 'problem' ? 'failed' : 'ok', exitCode: null, seconds: 0, friendly: { level, title: name, message } });
    const steps: StepResult[] = [step('copied', 'Files copied', 'good', `${m.copied.toLocaleString()} files (${size(m.copiedBytes)}) were copied and checked.`)];
    const where = m.role === 'backup' ? 'in the backup' : m.role === 'restore' ? 'on this computer' : 'on the new computer';
    if (m.skipped) steps.push(step('skipped', 'Already there', 'info', `${m.skipped.toLocaleString()} files were already ${where} and were left alone.`));
    if (m.replaced?.length) {
      const n = m.replaced.length;
      // The receive's own folder: ...\MendKit Replaced\<time>.
      const parts = m.replaced[0].keptAt.split(path.sep);
      const at = parts.indexOf('MendKit Replaced');
      const dir = at >= 0 ? parts.slice(0, at + 2).join(path.sep) : path.dirname(m.replaced[0].keptAt);
      steps.push(step('replaced', 'Replaced', 'info', `${n.toLocaleString()} ${n === 1 ? 'file was' : 'files were'} already on this computer under the same name and ${n === 1 ? 'was' : 'were'} replaced by the old computer's. The ${n === 1 ? 'one' : 'ones'} replaced ${n === 1 ? 'is' : 'are'} kept in ${dir}; delete that folder once the customer is happy.`));
      lines.push('', 'Replaced (the earlier file kept):', ...m.replaced.map((r) => `  ${r.file}  ->  kept at ${r.keptAt}`));
    }
    if (m.shortcutsHere?.length) {
      const n = m.shortcutsHere.length;
      steps.push(step('shortcuts', 'Shortcuts', 'info', `${n.toLocaleString()} ${n === 1 ? 'shortcut was' : 'shortcuts were'} already here under the same name (the programs are installed on this computer), so the old computer's ${n === 1 ? 'was' : 'were'} not added beside ${n === 1 ? 'it' : 'them'}. The log lists them.`));
      lines.push('', 'Shortcuts already here (not added again):', ...m.shortcutsHere.map((f) => `  ${f}`));
    }
    if (m.renamed?.length) {
      // Names such as "Invoice 1:2.pdf" from a Mac: Windows (or a FAT, exFAT or NTFS drive) cannot hold them.
      const show = m.renamed.slice(0, 5).map((r) => `"${path.posix.basename(r.file)}" as "${path.posix.basename(r.savedAs)}"`).join(', ');
      steps.push(step('renamed', 'Saved under another name', 'info', `${m.renamed.length.toLocaleString()} ${m.renamed.length === 1 ? 'file has a name' : 'files have names'} this computer or drive cannot use, so ${m.renamed.length === 1 ? 'it was' : 'they were'} saved with a look-alike character instead: ${show}${m.renamed.length > 5 ? ', and more (the log lists them all)' : ''}. Nothing was replaced.`));
      lines.push('', 'Saved under another name (the original name cannot be used here):', ...m.renamed.map((r) => `  ${r.file}  ->  ${r.savedAs}`));
    }
    if (m.failed.length) {
      steps.push(step('failed', 'Not copied', 'attention', `${m.failed.length.toLocaleString()} ${m.failed.length === 1 ? 'file' : 'files'} could not be copied. ${failureAdvice(m.failed)}`));
    }
    if (m.topUp) {
      steps.push(step('topup', 'Top up', 'info', core.topUpWords(m.topUp)));
      lines.push('', 'Top up:', ...m.topUp.added.map((f) => `  NEW      ${f}`), ...m.topUp.updated.map((f) => `  UPDATED  ${f}`), ...m.topUp.keptBoth.map((f) => `  BESIDE   ${f} (changed on both computers)`), ...(m.topUp.deletedHere ?? []).map((f) => `  LEFT OUT ${f} (deleted on this computer, not brought back)`), `  ${m.topUp.unchanged} unchanged`);
    }
    if (m.skippedItems?.length) steps.push(step('left-out', 'Left out', 'attention', `${m.skippedItems.map((x) => x.label).join(', ')}: ${m.skippedItems[0].reason}`));
    if (m.speed && m.role !== 'destination') steps.push(step('speed', 'Speed', 'info', `${Math.max(1, Math.round(m.speed / 1e6))} MB/s${m.parallel && m.parallel > 1 ? `, ${m.parallel} files at a time` : ''}.`));
    for (const [i, note] of extraNotes.entries()) steps.push(step(`more-${i}`, 'Note', /older MendKit/.test(note) ? 'attention' : 'info', note));
    const arriving = m.role === 'destination' || m.role === 'restore';
    if (arriving) for (const [i, note] of finishArrival(m).entries()) steps.push(step(`note-${i}`, 'App settings', 'info', note));
    if (m.appsListed) {
      let text = m.role === 'source' ? 'was sent.' : 'was saved with the backup.';
      const p = arriving ? appPlan() : null;
      if (p) {
        if (p.plan.wingetImport) text = 'is ready. Use "Reinstall apps" to install the ones winget can find.';
        else {
          const none = p.plan.unmatched;
          text = `arrived. ${p.plan.installs.length} can be reinstalled here with "Reinstall apps".` + (none.length ? ` ${none.length} have no automatic match on this kind of computer: ${none.slice(0, 12).join(', ')}${none.length > 12 ? ' and more (listed in the log)' : ''}.` : '');
          lines.push('', 'Apps with no automatic match here:', ...none.map((n) => `  ${n}`));
        }
      }
      steps.push(step('apps', 'App list', 'info', `A list of ${m.appsListed} apps ${text}`));
    }
    const summary: RunSummary = {
      id: 'migration',
      title: m.role === 'source' ? `Sent to ${m.peer}` : m.role === 'destination' ? `Received from ${m.peer}` : m.role === 'backup' ? `Backed up to ${m.peer}` : / on the old drive$/.test(m.peer) ? `Copied ${m.peer}` : `Restored from the backup of ${m.peer}`,
      kind: 'migrate',
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      outcome: m.cancelled ? 'cancelled' : 'completed',
      overall: m.cancelled ? 'problem' : m.failed.length ? 'attention' : 'good',
      needsRestart: false,
      steps,
      logFile: `${base}.log`,
    };
    const plan = core.reportText();
    if (plan && (m.role === 'source' || m.role === 'backup' || / on the old drive$/.test(m.peer))) lines.push('', plan);
    lines.unshift(`MendKit migration: ${summary.title}`, `Started ${summary.startedAt}`, `Finished ${summary.finishedAt}${m.cancelled ? ' (stopped early)' : ''}`, `${m.copied} copied (${size(m.copiedBytes)}), ${m.skipped} already there, ${m.failed.length} failed, ${m.seconds}s`, '');
    for (const f of m.failed) lines.push(`FAILED ${f.file}: ${f.reason}`);
    fs.writeFileSync(summary.logFile, lines.join('\n') + '\n');
    fs.writeFileSync(`${base}.json`, JSON.stringify(summary, null, 2));
    return summary;
  };
  let job: JobHandle | null = null;
  let backupDir: string | null = null;
  let restoreDir: string | null = null;
  const exportApps = (): Promise<unknown> => detectApps(appTable, catalog.manager, app.getPath('temp'));
  closeGuard = () => {
    if (source || sendBusy || dest?.busy) return { message: 'A move between computers is still running.', detail: 'Closing MendKit stops it. Files already copied stay where they are: start the move again later and it carries on, skipping what already arrived.' };
    if (job) return { message: 'A backup, restore or copy is still running.', detail: 'Closing MendKit stops it. Files already copied stay where they are, and running it again skips them.' };
    return null;
  };
  onClosing = () => {
    core.flushRecords();
    receivePairings.forget();
    forgetSendPairing();
  };

  /** Stops listening (and a move arriving now). Nothing else: a send, a backup or a restore carries on. */
  const stopReceiving = () => {
    dest?.stop();
    dest = null;
    core.flushRecords();
  };

  // Receiving: listening for the old computer. A move that already arrived keeps its app list until a move from
  // another computer arrives (the engine handles that), so starting to receive again loses nothing.
  ipcMain.handle('mig-receive', async (_e, opts?: { topUp?: string; account?: string; allowOlder?: boolean; keepBoth?: boolean }) => {
    if (dest?.busy) throw new Error('A move is arriving right now. Wait for it to finish, or stop it first.');
    // Never cancels other work: a send from this computer, or a backup, restore or copy, finishes first.
    if (source || sendBusy) throw new Error('This computer is sending a move right now. Wait for it to finish (or cancel it) before receiving here.');
    if (job) throw new Error('A backup, restore or copy is running. Wait for it to finish (or cancel it) before receiving here.');
    stopReceiving();
    const roots = Object.fromEntries(migrateItems().map((i) => [i.id, i.root]));
    let started = new Date();
    const topUp = typeof opts?.topUp === 'string' ? opts.topUp : null;
    const account = typeof opts?.account === 'string' && core.localAccounts().some((a) => a.home === opts.account) ? opts.account : null;
    // The technician chose "Accept an older MendKit" after reading that its pairing is weaker: only files then.
    const allowLegacy = opts?.allowOlder === true;
    dest = await startDestination({
      name: os.hostname(),
      roots,
      appsFile,
      allowLegacy,
      pairings: receivePairings,
      ...core.destinationOptions({ topUp, account, keepBoth: opts?.keepBoth === true }),
      onEvent: (e: MigrateEvent) => {
        if (e.phase === 'paired') started = new Date();
        if (e.phase === 'error') core.flushRecords();
        if (e.phase === 'done') {
          void core.afterReceive().then((notes) => mig({ phase: 'done', summary: saveMigration(e.summary, started, notes), canInstallApps: canInstallApps(), canApplySettings: core.hasPending() }));
        } else mig(e);
      },
    });
    return { code: dest.code, port: dest.port, name: os.hostname(), addresses: localAddresses(), direct: addressesForDisplay(), topUp, allowOlder: allowLegacy, keepBoth: opts?.keepBoth === true };
  });
  // Stop receiving: also forgets the pairings, so the old computer needs a new code after this. With keepPairing
  // (a new code, another account, a top-up), only the listening starts again. Nothing else is stopped.
  ipcMain.handle('mig-stop', (_e, o?: { keepPairing?: boolean }) => {
    stopReceiving();
    if (o?.keepPairing !== true) receivePairings.forget();
  });
  // Disconnect (old computer): forgets the pairing kept for the next move. A move in progress is not touched.
  ipcMain.handle('mig-disconnect', () => {
    forgetSendPairing();
    mig({ phase: 'pairing-kept', peer: null });
  });
  /** What the Migrate screens show after a screen change: a computer paired for the next move, and whether one is running. */
  ipcMain.handle('mig-live', () => {
    const p = keptSend();
    return { sendPaired: p ? { peer: p.peer, host: p.host, port: p.port } : null, receivePaired: receivePairings.peers(), receiving: !!dest, arriving: !!dest?.busy, sending: !!source };
  });
  ipcMain.handle('mig-find', () => {
    stopFind?.();
    stopFind = discover((peer) => mig({ phase: 'peer', ...peer }));
  });
  ipcMain.handle('mig-scan', async () => ({ items: await scanItems(await core.sendItems('send')), canApps: process.platform !== 'linux' || catalog.manager !== null || hasFlatpak }));
  /** An address typed or found: a name, IPv4, or IPv6 (a direct cable's fe80::...%interface). */
  const goodHost = (h: string) => /^[A-Za-z0-9.\-]{1,253}$/.test(h) || /^[0-9A-Fa-f:]{2,45}(%[A-Za-z0-9_.\-]{1,32})?$/.test(h);
  ipcMain.handle('mig-send', async (_e, host: string, port: number, code: string, ids: string[], includeApps: boolean, opts?: { macAskWifi?: boolean; pfxPassword?: string; accounts?: string[]; olderPeer?: boolean }) => {
    if (source || sendBusy) throw new Error('A move is already running. Wait for it to finish, or press Cancel.');
    sendBusy = true;
    try {
      return await sendNow(host, port, code, ids, includeApps, opts);
    } finally {
      sendBusy = false;
    }
  });
  const sendNow = async (host: string, port: number, code: string, ids: string[], includeApps: boolean, opts?: { macAskWifi?: boolean; pfxPassword?: string; accounts?: string[]; olderPeer?: boolean }) => {
    // No code: the computer this one paired with before, with the pairing kept from then.
    const kept = String(code) === '' && opts?.olderPeer !== true ? keptSend() : null;
    if (String(code) === '' && !kept) throw new Error('The pairing with the new computer has ended (MendKit was closed on one of them, or it was more than 12 hours ago). Type the code the new computer shows now.');
    if (kept) [host, port] = [kept.host, kept.port];
    if (!goodHost(String(host))) throw new Error('That does not look like a computer address');
    if (!kept && !/^\d{6}$/.test(String(code))) throw new Error('The code is six digits');
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('Bad port');
    if (!kept) forgetSendPairing();
    const want = new Set(Array.isArray(ids) ? ids.map(String) : []);
    // The technician said the new computer has MendKit 0.20 or earlier: its pairing is weaker, so settings
    // (Wi-Fi passwords, certificates) are not even read, and the engine sends only the 0.20 items.
    const olderPeer = opts?.olderPeer === true;
    const parts = olderPeer ? [] : [...want].filter((i) => i.startsWith('set-'));
    const pfx = typeof opts?.pfxPassword === 'string' && opts.pfxPassword.length >= 8 ? opts.pfxPassword : null;
    // The ticked settings are read now, with the Wi-Fi passwords: they travel only over this encrypted link.
    const cap = parts.length ? await core.capture(parts, { keys: true, macAskWifi: opts?.macAskWifi === true, pfxPassword: pfx }) : null;
    try {
      const items = notOurData((await core.sendItems('send', cap?.dir)).filter((i) => want.has(i.id) || (i.id === SETTINGS_ITEM && !!cap)));
      // Other people's accounts on this computer, in the same move (Windows as administrator only: elsewhere the
      // system does not let MendKit read another person's folders). Their items carry "u<n>:" before the id.
      const others = core.localAccounts().filter((a, i) => i > 0 && Array.isArray(opts?.accounts) && opts!.accounts.includes(a.home));
      const accounts = others.map((a, k) => ({ n: k + 1, name: a.name, home: a.home }));
      for (const a of accounts) items.push(...core.accountItems({ name: a.name, home: a.home, platform: process.platform as 'win32' | 'darwin' | 'linux' }).filter((i) => want.has(i.id)).map((i) => ({ ...i, id: `u${a.n}:${i.id}`, label: `${a.name}: ${i.label}` })));
      if (!items.length && !includeApps) throw new Error('Choose at least one thing to move');
      const apps = includeApps === true ? await exportApps() : null;
      const started = new Date();
      let sentItems: ScannedItem[] = [];
      const notes: string[] = [];
      const handle = runSource({ host: String(host), port: p, code: String(code), name: os.hostname(), items, apps, info: { ...core.info(), ...(accounts.length ? { accounts } : {}) }, settings: cap?.bundle ?? null, legacyPeer: olderPeer, resume: kept ? { id: kept.id, key: kept.key } : undefined, onPairing: (kp) => {
        if (!kp) forgetSendPairing();
        else sendPairing = { id: kp.id, key: kp.key, peer: kp.peer, host: String(host), port: p, until: Date.now() + KEEP_PAIRING_MS };
        mig({ phase: 'pairing-kept', peer: kp?.peer ?? null });
      }, onEvent: (e) => {
        if (e.phase === 'manifest') sentItems = e.items;
        if (e.phase === 'older-peer') notes.push(e.message);
        if (e.phase !== 'done') mig(e);
      } });
      source = handle;
      try {
        const m = await handle.done;
        core.noteResults('send', m, sentItems, notes.length ? [] : parts);
        return saveMigration(m, started, notes);
      } finally {
        if (source === handle) source = null;
      }
    } finally {
      core.dropStaging(cap?.dir ?? null);
    }
  };
  // ----- Passwords helper (guidance only; MendKit never reads or moves saved passwords) -----
  const passwordGuides = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'definitions', 'passwords.json'), 'utf8')) as { id: string; name: string; best: string; export: string; page: string }[];
  /** Where each browser's program lives on this computer, or null if it is not installed. */
  const browserProgram = (id: string): string | null => {
    const firstFile = (list: string[]) => list.find((p) => fs.existsSync(p)) ?? null;
    if (process.platform === 'darwin') {
      const apps: Record<string, string> = { firefox: 'Firefox', chrome: 'Google Chrome', edge: 'Microsoft Edge', brave: 'Brave Browser' };
      return firstFile([`/Applications/${apps[id]}.app`, path.join(os.homedir(), 'Applications', `${apps[id]}.app`)]) ? apps[id] : null;
    }
    if (process.platform === 'linux') {
      const bins: Record<string, string[]> = { firefox: ['firefox'], chrome: ['google-chrome', 'google-chrome-stable'], edge: ['microsoft-edge', 'microsoft-edge-stable'], brave: ['brave-browser', 'brave'] };
      return (bins[id] ?? []).find(onPath) ?? null;
    }
    const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), 'AppData', 'Local');
    const pf = process.env['ProgramFiles'] ?? 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)';
    const rel: Record<string, string[]> = {
      firefox: ['Mozilla Firefox\\firefox.exe'],
      chrome: ['Google\\Chrome\\Application\\chrome.exe'],
      edge: ['Microsoft\\Edge\\Application\\msedge.exe'],
      brave: ['BraveSoftware\\Brave-Browser\\Application\\brave.exe'],
    };
    return firstFile((rel[id] ?? []).flatMap((r) => [path.join(pf, r), path.join(pf86, r), path.join(local, r)]));
  };
  const browserInstalled = (id: string): boolean => browserProgram(id) !== null;
  ipcMain.handle('password-guides', () => passwordGuides.map((g) => ({ id: g.id, name: g.name, best: g.best, export: g.export, installed: browserInstalled(g.id) })));
  ipcMain.handle('password-open', async (_e, id: string) => {
    // Opens the browser's own password page so the user can export or turn on sync themselves.
    const g = passwordGuides.find((x) => x.id === id);
    if (!g) throw new Error('Unknown browser');
    // Addresses like about:logins or chrome://... only work inside that browser, so start the browser
    // itself with the address. Handing them to the system would look for an app in the Store instead.
    const program = browserProgram(g.id);
    if (!program) throw new Error(`${g.name} is not installed on this computer`);
    const child = process.platform === 'darwin' ? spawn('open', ['-na', program, '--args', g.page], { detached: true, stdio: 'ignore' }) : spawn(program, [g.page], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
    return true;
  });

  ipcMain.handle('mig-cancel', () => {
    source?.cancel();
    job?.cancel();
  });

  // Backup to and restore from an external drive. The folder always comes from the system folder picker.
  const freeGb = (dir: string): number | null => {
    try {
      const st = fs.statfsSync(dir);
      return Math.round((st.bavail * st.bsize) / 1024 ** 3);
    } catch {
      return null;
    }
  };
  ipcMain.handle('mig-pick-backup', async () => {
    const r = await dialog.showOpenDialog(win!, { title: 'Choose the external drive or folder for the backup', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const chosen = r.filePaths[0];
    backupDir = /^MendKit-Backup/i.test(path.basename(chosen)) ? chosen : path.join(chosen, `MendKit-Backup-${os.hostname()}`);
    return { dir: backupDir, freeGb: freeGb(chosen), exists: fs.existsSync(path.join(backupDir, 'manifest.json')) };
  });
  ipcMain.handle('mig-backup', async (_e, ids: string[], includeApps: boolean, opts?: { wifiKeysOnDrive?: boolean; pfxPassword?: string }) => {
    if (!backupDir) throw new Error('Choose where to save the backup first');
    await guardPath('a backup that reads every file and reads it again to check it', os.homedir()); // drives-usb
    const want = new Set(Array.isArray(ids) ? ids.map(String) : []);
    const parts = [...want].filter((i) => i.startsWith('set-'));
    // Wi-Fi passwords go on the drive only when the person ticked the box that says they will be readable there.
    const keysOnDrive = opts?.wifiKeysOnDrive === true;
    const pfx = typeof opts?.pfxPassword === 'string' && opts.pfxPassword.length >= 8 ? opts.pfxPassword : null;
    const cap = parts.length ? await core.capture(parts, { keys: keysOnDrive, pfxPassword: pfx }) : null;
    try {
      const items = notOurData((await core.sendItems('backup', cap?.dir)).filter((i) => want.has(i.id) || (i.id === SETTINGS_ITEM && !!cap)));
      if (!items.length) throw new Error('Choose at least one thing to back up');
      const apps = includeApps === true ? await exportApps() : null;
      const started = new Date();
      if (cap) {
        fs.mkdirSync(backupDir, { recursive: true });
        fs.writeFileSync(path.join(backupDir, 'settings.json'), JSON.stringify(bundleForDrive(cap.bundle, keysOnDrive), null, 2));
      }
      let sentItems: ScannedItem[] = [];
      const handle = runBackup({ dir: backupDir, computer: os.hostname(), items, apps, home: os.homedir(), onEvent: (e) => {
        if (e.phase === 'manifest') sentItems = e.items;
        mig(e);
      } });
      job = handle;
      try {
        const m = await handle.done;
        core.noteResults('backup', m, sentItems, parts);
        return saveMigration(m, started, keysOnDrive && cap?.bundle.wifiKeys ? ['The Wi-Fi passwords are on the backup drive, as you chose: anyone who has the drive can read them. Keep it somewhere safe.'] : []);
      } finally {
        if (job === handle) job = null;
      }
    } finally {
      core.dropStaging(cap?.dir ?? null);
    }
  });
  ipcMain.handle('mig-pick-restore', async () => {
    const r = await dialog.showOpenDialog(win!, { title: 'Choose the MendKit backup folder', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    let dir = r.filePaths[0];
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) {
      // The drive itself was chosen: use the backup inside it if there is exactly one.
      const inside = fs.readdirSync(dir).filter((n) => fs.existsSync(path.join(dir, n, 'manifest.json')));
      if (inside.length === 1) dir = path.join(dir, inside[0]);
    }
    const m = readBackup(dir);
    restoreDir = dir;
    const here = new Set([...migrateItems().map((i) => i.id), ...Object.keys(core.extraRoots('restore', os.tmpdir(), { platform: m.platform }))]);
    return { dir, computer: m.computer, platform: m.platform, createdAt: m.createdAt, items: m.items.filter((i) => i.id !== SETTINGS_ITEM).map((i) => ({ ...i, available: here.has(i.id) })), hasApps: !!m.apps, hasSettings: fs.existsSync(path.join(dir, 'settings.json')) };
  });
  ipcMain.handle('mig-restore', async (_e, ids: string[]) => {
    if (!restoreDir) throw new Error('Choose the backup folder first');
    fs.rmSync(appsFile, { force: true });
    fs.rmSync(`${appsFile}.from`, { force: true });
    const m0 = readBackup(restoreDir);
    const arrival = core.newArrivalDir();
    const roots = { ...core.extraRoots('restore', arrival, { platform: m0.platform }), ...Object.fromEntries(migrateItems().map((i) => [i.id, i.root])) };
    const started = new Date();
    const want = Array.isArray(ids) ? ids.map(String) : [];
    const arrived: string[] = [];
    const handle = runRestore({ dir: restoreDir, roots, itemIds: [...want, ...(fs.existsSync(path.join(restoreDir, 'settings.json')) ? [SETTINGS_ITEM] : [])], appsFile, onEvent: mig, onArrived: (item, t) => !USER_FOLDERS.has(item) && arrived.push(t) });
    job = handle;
    try {
      const m = await handle.done;
      // Settings that mention the backed-up account's folder point at this account's (same kind of computer only).
      const notes: string[] = [];
      if (m0.home) {
        const done = await rewriteArrived(arrived, { home: m0.home, platform: m0.platform }, { home: os.homedir(), platform: process.platform as 'win32' | 'darwin' | 'linux' });
        const c = done.reduce((a, d) => a + d.count, 0);
        if (c) notes.push(`${c} mention${c === 1 ? '' : 's'} of the old account's folder (${m0.home}) in settings now point to ${os.homedir()}.`);
      }
      notes.push(...(await core.afterArrivalHooks('restore', arrived)));
      try {
        core.setPending(readBundle(JSON.parse(fs.readFileSync(path.join(restoreDir, 'settings.json'), 'utf8'))), arrival, `the backup of ${m0.computer}`);
      } catch {
        /* no settings in this backup */
      }
      return { summary: saveMigration(m, started, notes), canInstallApps: canInstallApps(), canApplySettings: core.hasPending() };
    } finally {
      if (job === handle) job = null;
    }
  });
  // Regular file backups: the same backup as "Back up to a drive", run weekly by the system's scheduler.
  const planFile = path.join(app.getPath('userData'), 'backup-plan.json');
  const BACKUP_JOB: Job = { id: 'backup', label: 'MendKit weekly backup', args: ['--backup', '--unattended'], weekday: 'FRI', time: '12:30' };
  const readPlan = (): { dir: string; lastRun?: string; lastOk?: boolean } | null => {
    try {
      const p = JSON.parse(fs.readFileSync(planFile, 'utf8'));
      return typeof p.dir === 'string' ? p : null;
    } catch {
      return null;
    }
  };
  ipcMain.handle('backup-plan', async () => {
    const p = readPlan();
    return { supported: jobsSupported(), enabled: !!p && (await jobScheduled(BACKUP_JOB)), dir: p?.dir ?? null, connected: !!p && (fs.existsSync(p.dir) || fs.existsSync(path.dirname(p.dir))), lastRun: p?.lastRun ?? null, lastOk: p?.lastOk ?? null, when: 'every Friday at 12:30' };
  });
  ipcMain.handle('backup-plan-pick', async () => {
    const r = await dialog.showOpenDialog(win!, { title: 'Choose the external drive for the weekly backup', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const chosen = r.filePaths[0];
    const dir = /^MendKit-Backup/i.test(path.basename(chosen)) ? chosen : path.join(chosen, `MendKit-Backup-${os.hostname()}`);
    fs.writeFileSync(planFile, JSON.stringify({ ...(readPlan() ?? {}), dir }, null, 2));
    return dir;
  });
  ipcMain.handle('backup-plan-set', async (_e, on: boolean) => {
    if (on === true && !readPlan()) throw new Error('Choose the backup drive first');
    await scheduleJob(BACKUP_JOB, on === true);
  });
  plannedBackup = async (): Promise<RunSummary> => {
    const p = readPlan();
    const started = new Date();
    if (!p || !fs.existsSync(path.dirname(p.dir))) {
      const now = started.toISOString();
      return { id: 'weekly-backup', title: 'Weekly backup', kind: 'migrate', startedAt: now, finishedAt: now, outcome: 'stopped', overall: 'attention', needsRestart: false, logFile: '', steps: [{ command: 'drive', name: 'Backup drive', status: 'failed', exitCode: null, seconds: 0, friendly: { level: 'attention', title: 'The backup drive is not connected', message: p ? `This week's backup was skipped because ${p.dir} could not be reached. Connect the drive, then use "Back up now" in Migrate.` : 'No backup drive has been chosen. Open Migrate to set one.' } }] };
    }
    // The same items a backup made by hand offers (Outlook files, fonts, game saves too); settings need the person there.
    const handle = runBackup({ dir: p.dir, computer: os.hostname(), items: notOurData((await core.sendItems('backup')).filter((i) => i.id !== SETTINGS_ITEM)), apps: await exportApps().catch(() => null), onEvent: mig });
    job = handle;
    try {
      const s = saveMigration(await handle.done, started);
      fs.writeFileSync(planFile, JSON.stringify({ ...p, lastRun: new Date().toISOString(), lastOk: s.overall !== 'problem' }, null, 2));
      return s;
    } finally {
      if (job === handle) job = null;
    }
  };

  // Migrate from a drive taken out of another computer. The folder always comes from the system folder picker.
  let oldProfiles: OldProfile[] = [];
  ipcMain.handle('old-pick', async () => {
    const r = process.env.MENDKIT_TEST_OLD ? { canceled: false, filePaths: [process.env.MENDKIT_TEST_OLD] } : await dialog.showOpenDialog(win!, { title: 'Choose the old drive, or the Users or home folder on it', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = r.filePaths[0];
    const mine = path.resolve(os.homedir());
    const found = findProfiles(dir).filter((p) => path.resolve(p.home) !== mine);
    if (!found.length) throw new Error('No user folders were found there. Choose the old drive itself, its Users or home folder, or one person\'s folder.');
    oldProfiles = found;
    return { dir, profiles: found.map((p) => ({ name: p.name, platform: p.platform, home: p.home })) };
  });
  ipcMain.handle('old-scan', async (_e, index: number) => {
    const p = oldProfiles[Number(index)];
    if (!p) throw new Error('Choose the old drive first');
    const here = new Set([...migrateItems().map((i) => i.id), ...Object.keys(core.extraRoots('olddrive', os.tmpdir(), { platform: p.platform }))]);
    const items = await scanItems(core.oldSendItems(p));
    const apps = oldApps(p, appTable);
    return { items: items.map((i) => ({ ...i, available: here.has(i.id) })), apps: apps ? apps.apps.map((id) => appTable.find((a) => a.id === id)?.name ?? id) : [], locked: lockedFolders(p).map((d) => path.relative(p.home, d) || p.name), elevated: isElevated() };
  });
  /**
   * Lets this account read an old profile the old computer's permissions keep closed. It only runs when the
   * technician asks for it, never on a folder that belongs to someone who uses this computer, and what it
   * changed is written down so the Undo Center can take it back.
   */
  const grantsFile = path.join(app.getPath('userData'), 'access-grants.json');
  const readGrants = (): AccessGrant[] => {
    try {
      const list = JSON.parse(fs.readFileSync(grantsFile, 'utf8'));
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  ipcMain.handle('old-grant', async (_e, index: number, confirmed?: boolean) => {
    const p = oldProfiles[Number(index)];
    if (!p) throw new Error('Choose the old drive first');
    requireConfirmed(confirmed, 'Changing who may read these folders');
    if (isLiveProfile(p.home, os.homedir())) throw new Error(`${p.name}'s folder belongs to someone who uses this computer, so MendKit will not change its permissions. Sign in as ${p.name} to copy their files, or copy them with an administrator account in the file manager.`);
    const me = os.userInfo();
    let sid: string | undefined;
    if (process.platform === 'win32') {
      const out = await new Promise<string>((resolve) => execFile('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { windowsHide: true }, (_err, o) => resolve(String(o ?? ''))));
      sid = /"(S-1-[\d-]+)"/.exec(out)?.[1];
    }
    const who = { user: me.username, uid: me.uid, sid };
    const dir = path.join(app.getPath('userData'), 'permission-backups');
    fs.mkdirSync(dir, { recursive: true });
    const backup = path.join(dir, `${new Date().toISOString().replace(/[:.]/g, '-')}.txt`);
    const summary = await engine.runSteps('old-access', 'Get permission to read the old files', 'command', [grantAccessCommand(process.platform, p.home, who, backup)], { elevated: isElevated() });
    if (summary.steps[0]?.status === 'ok') {
      let log = '';
      try {
        log = fs.readFileSync(summary.logFile, 'utf8');
      } catch {
        /* the record still says what was asked for */
      }
      fs.writeFileSync(grantsFile, JSON.stringify([...readGrants(), grantRecord(process.platform, p.home, who, log, fs.existsSync(backup) ? backup : undefined)], null, 2));
    }
    return summary;
  });
  ipcMain.handle('access-grants', () => readGrants().map((g) => ({ id: g.id, when: g.when, home: g.home, kind: g.kind })));
  ipcMain.handle('access-undo', async (_e, id: string) => {
    const g = readGrants().find((x) => x.id === String(id));
    if (!g) throw new Error('MendKit has no record of that permission');
    const summary = await engine.runSteps('old-access-undo', 'Take back permission to read the old files', 'command', [revokeAccessCommand(g)], { elevated: isElevated() });
    if (summary.steps[0]?.status === 'ok') fs.writeFileSync(grantsFile, JSON.stringify(readGrants().filter((x) => x.id !== g.id), null, 2));
    return summary;
  });
  /**
   * Copies one or several people's files from the old drive. `also` maps more old profiles (by index) to accounts
   * on this computer (by home folder); several old accounts going into one account each get a "From <name>" folder.
   */
  ipcMain.handle('old-import', async (_e, index: number, ids: string[], includeApps: boolean, also?: { index: number; to: string }[], to?: string) => {
    const p = oldProfiles[Number(index)];
    if (!p) throw new Error('Choose the old drive first');
    const want = new Set(Array.isArray(ids) ? ids.map(String) : []);
    const locals = core.localAccounts();
    const target = (h?: string) => locals.find((a) => a.home === h) ?? locals[0];
    const maps = [{ from: { name: p.name, home: p.home, platform: p.platform }, to: target(to), profile: p }];
    for (const a of Array.isArray(also) ? also : []) {
      const q = oldProfiles[Number(a?.index)];
      if (q && !maps.some((m) => m.profile === q)) maps.push({ from: { name: q.name, home: q.home, platform: q.platform }, to: target(String(a.to ?? '')), profile: q });
    }
    const plans = planAccounts(maps.map(({ from, to }) => ({ from, to })));
    if (![...want].some((i) => core.oldSendItems(p).some((x) => x.id === i)) && !includeApps) throw new Error('Choose at least one thing to copy');
    fs.rmSync(appsFile, { force: true });
    fs.rmSync(`${appsFile}.from`, { force: true });
    const started = new Date();
    const total: MigrateSummary = { role: 'restore', peer: `${p.name}'s files on the old drive`, copied: 0, copiedBytes: 0, skipped: 0, failed: [], seconds: 0, appsListed: 0, cancelled: false };
    const notes: string[] = [];
    let first: ScannedItem[] = [];
    for (const [n, plan] of plans.entries()) {
      const prof = maps.find((m) => m.profile.home === plan.from.home)!.profile;
      const items = core.oldSendItems(prof).filter((i) => want.has(i.id));
      const roots = { ...core.extraRoots('olddrive', os.tmpdir(), { platform: prof.platform }), ...rootsForPlan(core.accountItems(plan.to), plan) };
      const arrived: string[] = [];
      const handle = runImport({ peer: `${prof.name}'s files on the old drive`, items: items.filter((i) => roots[i.id]), roots, apps: n === 0 && includeApps === true ? oldApps(prof, appTable) : null, appsFile, onEvent: (e) => {
        if (e.phase === 'manifest' && n === 0) first = e.items;
        mig(e);
      }, onArrived: (item, t) => !USER_FOLDERS.has(item) && arrived.push(t) });
      job = handle;
      try {
        const m = await handle.done;
        total.copied += m.copied;
        total.copiedBytes += m.copiedBytes;
        total.skipped += m.skipped;
        total.failed.push(...m.failed);
        total.seconds += m.seconds;
        total.appsListed += m.appsListed;
        total.cancelled ||= m.cancelled;
        if (m.renamed) (total.renamed ??= []).push(...m.renamed);
        if (plan.note) notes.push(plan.note);
        const done = await rewriteArrived(arrived, { home: windowsHomeOnOld(prof), platform: prof.platform }, { home: plan.to.home, platform: process.platform as 'win32' | 'darwin' | 'linux' });
        const c = done.reduce((a, d) => a + d.count, 0);
        if (c) notes.push(`${c} mention${c === 1 ? '' : 's'} of ${prof.name}'s old folder in settings now point to ${plan.to.home}.`);
        notes.push(...(await core.afterArrivalHooks('olddrive', arrived)));
        if (m.cancelled) break;
      } finally {
        if (job === handle) job = null;
      }
    }
    if (plans.length > 1) total.peer = `${plans.map((x) => x.from.name).join(' and ')}'s files on the old drive`;
    core.noteResults('olddrive', total, first, core.hasPending() ? ['set-wifi', 'set-printers', 'set-drives', 'set-desktop', 'set-certs'].filter((x) => want.has(x)) : []);
    return { summary: saveMigration(total, started, notes), canInstallApps: canInstallApps(), canApplySettings: core.hasPending() };
  });
  /** The old computer's own name for a profile's folder (C:\Users\Ann), for rewriting paths in its settings. */
  const windowsHomeOnOld = (p: OldProfile): string => (p.platform === 'win32' ? `C:\\Users\\${path.basename(p.home)}` : p.platform === 'darwin' ? `/Users/${path.basename(p.home)}` : `/home/${path.basename(p.home)}`);

  ipcMain.handle('mig-install-apps', () => {
    const p = appPlan();
    if (!p) throw new Error('No app list has been received');
    if (p.plan.wingetImport) {
      const file = `${appsFile}.winget.json`;
      fs.writeFileSync(file, JSON.stringify(p.list.winget));
      return engine.runAppImport(file, { elevated: isElevated() });
    }
    if (!p.plan.installs.length) throw new Error('None of the listed apps can be installed automatically on this computer');
    return engine.runAppInstalls(p.plan.installs.map((i) => ({ name: i.app.name, manager: i.manager, pkg: i.pkg })), { elevated: isElevated() });
  });

  ipcMain.handle('reports', (): RunSummary[] =>
    fs
      .readdirSync(logDir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .reverse()
      .slice(0, 100)
      // One unreadable report (cut short by a crash or a full drive) must not hide all the others.
      .flatMap((f) => {
        try {
          const s = JSON.parse(fs.readFileSync(path.join(logDir, f), 'utf8')) as RunSummary;
          return s && Array.isArray(s.steps) && typeof s.title === 'string' ? [s] : [];
        } catch {
          return [];
        }
      }),
  );
  ipcMain.handle('report-log', (_e, file: string) => {
    const full = path.join(logDir, path.basename(String(file)));
    if (!full.endsWith('.log')) throw new Error('Bad log file');
    return fs.readFileSync(full, 'utf8');
  });
  ipcMain.handle('open-logs', () => shell.openPath(logDir));

  // ----- Symptom picker and upgrade advisor -----
  ipcMain.handle('symptoms', () => {
    const list = JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'definitions', 'symptoms.json'), 'utf8')) as { id: string; label: string; recipe: string }[];
    return list
      .map((s) => ({ ...s, r: catalog.recipes.find((r) => r.id === s.recipe) }))
      .filter((s) => s.r)
      .map((s) => ({ id: s.id, label: s.label, recipe: s.recipe, description: s.r!.description, minutes: (s.r!.steps[catalog.platform] ?? []).reduce((n, st) => n + (catalog.commands.get(st.command)?.typicalMinutes ?? 1), 0) }));
  });
  ipcMain.handle('advisor', async (): Promise<RunSummary> => {
    const started = new Date();
    const advice = advise(await gatherFacts(), started.getFullYear());
    const base = path.join(logDir, `${started.toISOString().replace(/[:.]/g, '-')}_upgrade-advice`);
    const verdictLevel: Level = advice.verdict === 'keep' ? 'good' : advice.verdict === 'upgrade' ? 'attention' : 'problem';
    const steps: StepResult[] = [{ id: 'verdict', level: verdictLevel, title: 'Verdict', message: advice.headline }, ...advice.findings].map((f) => ({
      command: f.id,
      name: f.title,
      status: f.level === 'problem' || f.level === 'attention' ? 'failed' : 'ok',
      exitCode: null,
      seconds: 0,
      friendly: { level: f.level, title: f.title, message: f.message },
    }));
    const summary: RunSummary = {
      id: 'upgrade-advice',
      title: 'Is this computer worth fixing?',
      kind: 'recipe',
      startedAt: started.toISOString(),
      finishedAt: new Date().toISOString(),
      outcome: 'completed',
      overall: advice.verdict === 'keep' ? 'good' : advice.verdict === 'upgrade' ? 'attention' : 'problem',
      needsRestart: false,
      steps,
      logFile: `${base}.log`,
    };
    fs.writeFileSync(summary.logFile, [`MendKit upgrade advice, ${started.toLocaleString()}`, '', ...steps.map((s) => `[${s.friendly.level}] ${s.friendly.title}: ${s.friendly.message}`)].join('\n') + '\n');
    fs.writeFileSync(`${base}.json`, JSON.stringify(summary, null, 2));
    return summary;
  });

  // ----- Updates: OS, apps and drivers in one place -----
  // Each category maps to existing catalog commands; categories whose commands are missing are dropped.
  const updateCategories = updateCategoriesFor(catalog.platform, (id) => catalog.commands.has(id));
  // Commands the Updates screen is allowed to run, so it bypasses the Technician-only gate safely.
  const updateCommandIds = new Set(updateCategories.flatMap((c) => [c.refresh, c.check, c.install].filter((x): x is string => !!x && catalog.commands.has(x))));

  ipcMain.handle('update-categories', () =>
    updateCategories.map((c) => ({ id: c.id, name: c.name, description: c.description, hasCheck: !!c.check, hasInstall: !!c.install, installSafety: catalog.commands.get(c.install ?? '')?.safety ?? null, installLabel: c.installLabel ?? 'Install updates', openWindowsUpdate: !!c.openWindowsUpdate, choose: !!c.choose })),
  );
  // App updates to choose from: the list is kept here, so only apps it named can be installed.
  let appUpdateList: AppUpdate[] = [];
  const capture = (exec: string, args: string[]) =>
    new Promise<string>((resolve) => execFile(exec, args, { windowsHide: true, timeout: 600000, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8' }, (_e, out) => resolve(String(out ?? ''))));
  ipcMain.handle('app-updates-choose', async () => {
    if (process.platform === 'win32') appUpdateList = parseWingetUpgrade(await capture('winget.exe', ['upgrade', '--accept-source-agreements', '--disable-interactivity']));
    else if (process.platform === 'darwin') {
      await capture('brew', ['update']);
      appUpdateList = parseBrewOutdated(await capture('brew', ['outdated', '--json=v2']));
    } else appUpdateList = [];
    return appUpdateList;
  });
  ipcMain.handle('app-updates-selected', (_e, ids: string[], overrideGates?: boolean, o?: { removeShortcuts?: boolean }) => {
    const want = new Set(Array.isArray(ids) ? ids.map(String) : []);
    const chosen = appUpdateList.filter((u) => want.has(u.id));
    if (!chosen.length) throw new Error('Choose at least one app to update');
    const title = `Update ${chosen.length} app${chosen.length === 1 ? '' : 's'}`;
    const steps: (CommandDef | ActionStep)[] = appUpdateCommands(catalog.platform, chosen);
    // Windows: the desktop shortcuts the updates add back (Zoom, Adobe Reader, VLC...) are moved into a folder
    // afterwards, when ticked. Only ones that were not on the desktop before the updates; nothing is deleted.
    if (catalog.platform === 'win32' && o?.removeShortcuts === true) {
      const folders = desktopFolders(app.getPath('desktop'), process.env.PUBLIC);
      const before = shortcutsNow(folders);
      const keep = path.join(process.env.LOCALAPPDATA ?? app.getPath('appData'), 'MendKit Removed Shortcuts', new Date().toISOString().replace(/[:.]/g, '-'));
      steps.push({
        id: 'app-updates-shortcuts',
        name: 'Remove the desktop shortcuts the updates added',
        admin: false,
        ok: 'Done.',
        problem: 'Some could not be moved.',
        action: async (write) => {
          const r = moveNewShortcuts(folders, before, keep);
          for (const m of r.moved) write(`Moved ${m.from} to ${m.to}\n`);
          for (const f of r.failed) write(`Left ${f.file}: ${f.reason}\n`);
          const names = (l: string[]) => l.map((f) => path.basename(f).replace(/\.(lnk|url)$/i, '')).join(', ');
          if (!r.moved.length && !r.failed.length) return { ok: true, note: 'The updates added no desktop shortcuts.' };
          const moved = r.moved.length ? `Moved ${r.moved.length} new desktop shortcut${r.moved.length === 1 ? '' : 's'} (${names(r.moved.map((m) => m.from))}) to ${keep}. Drag one back to the desktop to keep it.` : '';
          const left = r.failed.length ? ` Left on the desktop: ${names(r.failed.map((f) => f.file))} (${r.failed[0].reason}${r.failed[0].reason === 'needs administrator rights' ? ': run MendKit as administrator, or delete them by hand' : ''}).` : '';
          return { ok: !r.failed.length, note: `${moved}${left}`.trim() };
        },
      });
    }
    // Windows: a restore point first whenever MendKit can save one (it needs administrator rights). If it cannot
    // be saved, no app is updated, unless the technician ticked "Go ahead even if a restore point cannot be saved".
    if (catalog.platform === 'win32' && isElevated() && catalog.commands.has(SAFETY_NET.win32))
      return engine.runStepsGuarded(SAFETY_NET.win32, 'app-updates-selected', title, steps, { elevated: true, overrideGates: settings.mode === 'technician' && overrideGates === true }, 'A restore point could not be saved, so no app was updated. This often happens while a Windows update is waiting for a restart: restart the computer and try again.');
    return engine.runSteps('app-updates-selected', title, 'command', steps, { elevated: isElevated() });
  });
  ipcMain.handle('run-update', (_e, catId: string, action: string, confirmed?: boolean) => {
    const cat = updateCategories.find((c) => c.id === String(catId));
    if (!cat) throw new Error('Unknown update category');
    const risky = action === 'check' ? undefined : catalog.commands.get(cat.install ?? '');
    if (risky && isRisky(risky)) requireConfirmed(confirmed, risky.name);
    const ids = updateSteps(cat, action === 'check' ? 'check' : 'install', (id) => updateCommandIds.has(id));
    if (!ids.length) throw new Error('Nothing to run for this category');
    const title = action === 'check' ? `Check ${cat.name.toLowerCase()}` : `Install ${cat.name.toLowerCase()}`;
    return engine.runCommands(`update-${cat.id}-${action}`, title, ids, { elevated: isElevated() });
  });
  ipcMain.handle('open-windows-update', () => {
    if (process.platform === 'win32') shell.openExternal('ms-settings:windowsupdate');
    return process.platform === 'win32';
  });

  ipcMain.handle('relaunch-elevated', () => {
    if (process.platform !== 'win32') return { ok: false, message: 'On macOS and Linux, admin steps arrive in a later phase.' };
    const quote = (s: string) => `'${s.replace(/'/g, "''")}'`;
    const argList = app.isPackaged ? '' : ` -ArgumentList ${quote(`"${app.getAppPath()}"`)}`;
    const ps = `Start-Process -FilePath ${quote(process.execPath)}${argList} -Verb RunAs`;
    // Let go of the one-window lock first, or the administrator copy would see this one and close itself.
    app.releaseSingleInstanceLock();
    return new Promise((resolve) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true, stdio: 'ignore' });
      p.on('close', (code) => {
        if (code === 0) {
          resolve({ ok: true });
          app.quit();
        } else {
          app.requestSingleInstanceLock();
          resolve({ ok: false, message: 'Administrator access was not granted.' });
        }
      });
      p.on('error', () => {
        app.requestSingleInstanceLock();
        resolve({ ok: false, message: 'Could not ask for administrator access.' });
      });
    });
  });
}

const portable = applyPortableMode();
// One window at a time, so two copies never run repairs side by side. Scheduled runs are separate and short-lived.
const background = process.argv.includes('--unattended');
if (!background && !app.requestSingleInstanceLock()) app.quit();
app.on('second-instance', (_e, argv) => {
  if (argv.includes('--unattended') || !win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});
/** Set by registerIpc: runs the planned file backup and returns its summary. */
let plannedBackup: (() => Promise<RunSummary>) | null = null;

// Windows PowerShell 5.1, which MendKit runs for its checks, cannot load its own modules when it inherits
// PowerShell 7's module path (MendKit started from pwsh); without one it builds its own.
if (process.platform === 'win32') delete process.env.PSModulePath;
// The single-file portable copy unpacks itself into the temporary folder: cleanup steps are told to leave that folder alone.
if (process.platform === 'win32') process.env.MENDKIT_KEEP = selfTempFolder(process.execPath, os.tmpdir());

app.whenReady().then(() => {
  // Apps started from the Finder or a desktop menu get a short PATH that misses Homebrew and local tools.
  if (process.platform !== 'win32') process.env.PATH = withToolPaths(process.env.PATH);
  logDir = path.join(app.getPath('userData'), 'logs');
  settingsFile = path.join(app.getPath('userData'), 'settings.json');
  fs.mkdirSync(logDir, { recursive: true });
  loadSettings();
  registerIpc();
  // The hardware tests use the camera and microphone; allow them for MendKit's own window only.
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => cb(permission === 'media' && wc === win?.webContents));
  createWindow();
  engine.on('event', (e: EngineEvent) => {
    if (e.type === 'run-end' && win && !win.isFocused() && !unattendedRecipe()) {
      const s = e.summary;
      notify('MendKit has finished', `${s.title}: ${s.overall === 'good' ? 'everything looks good' : s.overall === 'attention' ? 'a few things need attention' : 'a problem was found'}.`, () => win?.show());
    }
  });
  if (process.argv.includes('--backup') && process.argv.includes('--unattended')) {
    win?.minimize();
    win?.webContents.once('did-finish-load', async () => {
      try {
        const s = await plannedBackup!();
        if (s.overall === 'good') return app.quit();
        win?.webContents.send('mendkit:show-summary', s);
        notify('MendKit weekly backup', s.steps[0]?.friendly.title === 'The backup drive is not connected' ? 'The backup drive is not connected, so this week\'s backup was skipped.' : 'The backup finished, but some files need attention. Click to see the details.', () => {
          win?.restore();
          win?.show();
        });
      } catch {
        app.quit();
      }
    });
  }
  const auto = unattendedRecipe();
  if (auto) {
    // Scheduled or scripted run: stay out of the way, and only speak up if something needs attention.
    win?.minimize();
    win?.webContents.once('did-finish-load', async () => {
      try {
        const s = await engine.runRecipe(auto, { elevated: isElevated(), noPrompt: true });
        // [bench-shop] With the health check-in on, the customer is told what needs attention and who to contact.
        if (await healthAfterMaintenance(s)) return;
        if (s.overall === 'good') return app.quit();
        win?.webContents.send('mendkit:show-summary', s);
        notify('MendKit monthly check', s.overall === 'problem' ? 'A problem was found. Click to see the details.' : 'A few things need attention. Click to see the details.', () => {
          win?.restore();
          win?.show();
        });
      } catch {
        app.quit();
      }
    });
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (engine?.isBusy()) engine.cancel();
  app.quit();
});
