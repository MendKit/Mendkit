/**
 * Run against a built copy of MendKit on a Mac or Linux machine (the CI builds the app with
 * electron-builder first; on Linux it installs the .deb). Starts the real app the way the Finder or a
 * desktop menu does and uses it through the same calls its own screens make, so a feature that only
 * breaks once MendKit is packed into its archive (a scan that cannot read its results, a helper file
 * another program cannot open) fails here:
 *   - files other programs read sit outside the app archive,
 *   - the screens' read-only calls all answer,
 *   - a single command and a whole recipe run, and their saved results and logs can be read back,
 *   - the Updates screen's Check button works,
 *   - the monthly schedule is created pointing at a program that exists, and removed again,
 *   - the scheduled start (--run=... --unattended) runs its recipe and saves the result.
 * Usage: node dist/scripts/packaged-check.js <MendKit program>
 *   Mac:      release/mac-arm64/MendKit.app/Contents/MacOS/MendKit
 *   Linux:    /opt/MendKit/mendkit   (needs a display: run under xvfb-run)
 *   AppImage: release/MendKit-<version>-x86_64.AppImage, started as a double-click does
 */
import { ChildProcess, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { RunSummary } from '../engine/types';
import { fail, section, sh, tail } from './real-lib';

const root = path.join(__dirname, '..', '..');
const mac = process.platform === 'darwin';

/** The few things an app opened from the Finder is given; on Linux a desktop session passes its own. */
function appEnv(): NodeJS.ProcessEnv {
  if (!mac) return { ...process.env };
  const keep = ['HOME', 'USER', 'LOGNAME', 'TMPDIR', 'SHELL', 'LANG', '__CF_USER_TEXT_ENCODING', 'SSH_AUTH_SOCK'];
  return { ...Object.fromEntries(keep.filter((k) => process.env[k]).map((k) => [k, process.env[k]])), PATH: '/usr/bin:/bin:/usr/sbin:/sbin' };
}

/** A small Chrome DevTools client: enough to run a line of JavaScript in MendKit's window. */
class Window {
  private n = 0;
  private waiting = new Map<number, (m: any) => void>();
  private constructor(private ws: any) {
    ws.addEventListener('message', (e: { data: string }) => {
      const m = JSON.parse(String(e.data));
      if (m.id && this.waiting.has(m.id)) {
        this.waiting.get(m.id)!(m);
        this.waiting.delete(m.id);
      }
    });
  }
  static async open(port: number, child: ChildProcess, seconds: number): Promise<Window> {
    const until = Date.now() + seconds * 1000;
    let last = '';
    while (Date.now() < until) {
      if (child.exitCode !== null) throw new Error(`MendKit closed during start (exit code ${child.exitCode})`);
      try {
        const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; url: string; webSocketDebuggerUrl: string }[];
        const page = targets.find((t) => t.type === 'page' && /index\.html/.test(t.url));
        last = targets.map((t) => `${t.type} ${t.url}`).join(', ');
        if (page) {
          const ws = new (globalThis as any).WebSocket(page.webSocketDebuggerUrl);
          await new Promise<void>((ok, bad) => {
            ws.addEventListener('open', () => ok());
            ws.addEventListener('error', (e: { message?: string }) => bad(new Error(`could not connect to the window: ${e.message ?? ''}`)));
          });
          const w = new Window(ws);
          // The page's own script must have loaded: window.mendkit comes from the preload.
          for (let i = 0; i < 60; i++) {
            if ((await w.js('typeof window.mendkit === "object" && document.readyState === "complete"').catch(() => false)) === true) return w;
            await new Promise((r) => setTimeout(r, 500));
          }
          throw new Error('the window opened but MendKit\'s own script did not load');
        }
      } catch (e) {
        last = (e as Error).message;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    throw new Error(`MendKit's window did not open within ${seconds} seconds (${last})`);
  }
  private send(method: string, params: object): Promise<any> {
    const id = ++this.n;
    return new Promise((resolve) => {
      this.waiting.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async js(expression: string, minutes = 5): Promise<any> {
    const timer = new Promise<never>((_r, bad) => setTimeout(() => bad(new Error(`no answer after ${minutes} minutes`)), minutes * 60000).unref());
    const m = await Promise.race([this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }), timer]);
    if (m.error) throw new Error(m.error.message);
    if (m.result.exceptionDetails) throw new Error(String(m.result.exceptionDetails.exception?.description ?? m.result.exceptionDetails.text).split('\n')[0]);
    return m.result.result.value;
  }
  /** Calls one of the functions MendKit's screens use, with plain values. */
  async call<T = any>(fn: string, args: unknown[] = [], minutes = 5): Promise<T> {
    const text = await this.js(`(async () => JSON.stringify((await window.mendkit.${fn}(...${JSON.stringify(args)})) ?? null))()`, minutes);
    return JSON.parse(text) as T;
  }
  close(): void {
    try {
      this.ws.close();
    } catch {
      /* already closed */
    }
  }
}

function start(exe: string, args: string[]): { child: ChildProcess; text: () => string } {
  let text = '';
  // Chromium refuses to run as root with its sandbox on; only a developer's container runs this as root.
  const child = spawn(exe, [...args, ...(process.getuid?.() === 0 ? ['--no-sandbox'] : [])], { env: appEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
  const add = (d: Buffer) => (text = (text + d.toString()).slice(-6000));
  child.stdout?.on('data', add);
  child.stderr?.on('data', add);
  child.on('error', (e) => (text += `\ncould not start: ${e.message}`));
  return { child, text: () => text };
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise((r) => child.once('exit', r)), new Promise((r) => setTimeout(r, 8000))]);
  if (child.exitCode === null) child.kill('SIGKILL');
}

const brief = (v: unknown): string => {
  if (Array.isArray(v)) return `${v.length} item(s)`;
  if (v && typeof v === 'object') return `{${Object.keys(v).slice(0, 8).join(', ')}}`;
  return JSON.stringify(v);
};

function checkSummary(what: string, s: RunSummary, mustBeOk: (command: string) => boolean): void {
  if (!s?.steps?.length) return fail(`${what}: no steps came back`);
  for (const st of s.steps) {
    console.log(`    ${st.status.padEnd(11)} ${st.friendly?.level?.padEnd(9)} ${st.name}: ${st.friendly?.message ?? ''}`);
    if (st.status === 'error') fail(`${what}: ${st.command} could not start (${st.note})`);
    else if (!st.friendly?.message) fail(`${what}: ${st.command} gave no plain-language result`);
    else if (mustBeOk(st.command) && st.status !== 'ok') fail(`${what}: ${st.command} gave ${st.status} (${st.note ?? ''})`);
  }
  if (!s.logFile || !fs.existsSync(s.logFile) || !fs.existsSync(s.logFile.replace(/\.log$/, '.json'))) fail(`${what}: the log or the saved result is missing (${s.logFile})`);
}

async function main() {
  const exe = path.resolve(process.argv[2] ?? '');
  if (!process.argv[2] || !fs.existsSync(exe)) throw new Error(`Give the path of the MendKit program to test (got "${process.argv[2] ?? ''}")`);
  const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version as string;

  // 1. Files other programs read must be real files beside the archive, not inside it.
  section('Files outside the app archive');
  // An AppImage is one file: its contents are looked at unpacked (which needs no FUSE).
  const appImage = !mac && /\.AppImage$/i.test(exe);
  let resources = mac ? path.join(path.dirname(path.dirname(exe)), 'Resources') : path.join(path.dirname(fs.realpathSync(exe)), 'resources');
  if (appImage) {
    const x = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-appimage-'));
    const r = spawnSync(exe, ['--appimage-extract'], { cwd: x, encoding: 'utf8', maxBuffer: 64 << 20 });
    if (r.status !== 0) fail(`the AppImage could not be unpacked: ${r.stderr || r.error}`);
    resources = path.join(x, 'squashfs-root', 'resources');
  }
  if (!fs.existsSync(path.join(resources, 'app.asar'))) fail(`no app.asar in ${resources}`);
  const unpacked = path.join(resources, 'app.asar.unpacked', 'definitions', 'scripts');
  const scripts = fs.readdirSync(path.join(root, 'definitions', 'scripts'));
  const lost = scripts.filter((f) => !fs.existsSync(path.join(unpacked, f)) || fs.readFileSync(path.join(unpacked, f), 'utf8') !== fs.readFileSync(path.join(root, 'definitions', 'scripts', f), 'utf8'));
  if (lost.length) fail(`not unpacked from app.asar: ${lost.join(', ')}`);
  else console.log(`  ${scripts.length} script files sit beside the archive`);
  // Shell scripts among them must parse with this system's own sh.
  for (const f of scripts.filter((n) => n.endsWith('.sh'))) if (sh('/bin/sh', ['-n', path.join(unpacked, f)]).code !== 0) fail(`${f} from the built app does not parse with /bin/sh`);
  if (!mac) {
    const type = path.join(resources, 'package-type');
    console.log(`  package type: ${fs.existsSync(type) ? fs.readFileSync(type, 'utf8').trim() : 'none recorded'}`);
  }

  // 2. Start the app and use it.
  section('Start the built app');
  const port = 9300 + Math.floor(Math.random() * 500);
  const app = start(exe, [`--remote-debugging-port=${port}`, '--remote-allow-origins=*']);
  let win: Window;
  try {
    win = await Window.open(port, app.child, 90);
  } catch (e) {
    await stop(app.child);
    return fail(`${(e as Error).message}\n${tail(app.text(), 3000)}`);
  }
  let logs = '';
  try {
    const v = await win.call<string>('appVersion');
    if (v !== version) fail(`the app says version ${v}, the source is ${version}`);
    const cat = await win.call<{ platform: string; commands: { id: string }[]; recipes: { id: string }[] }>('catalog');
    const tools = await win.call<{ supported: boolean; manager: string | null; tools: unknown[] }>('tools');
    console.log(`  MendKit ${v} started: ${cat.commands.length} commands, ${cat.recipes.length} recipes, package manager ${tools.manager}, ${tools.tools.length} tools`);
    if (cat.platform !== process.platform || cat.commands.length < 20 || !cat.recipes.length) fail(`the command list did not load properly: ${brief(cat)}`);
    // Opened from the Finder, MendKit must still find Homebrew; on Linux the system's package manager.
    const want = mac ? (sh('sh', ['-c', 'ls /opt/homebrew/bin/brew /usr/local/bin/brew 2>/dev/null']).out.trim() ? 'brew' : null) : sh('sh', ['-c', 'command -v apt-get dnf pacman zypper']).out.trim() ? 'any' : null;
    if (want && !tools.manager) fail('the built app did not find the package manager');
    if (want === 'brew' && tools.manager !== 'brew') fail(`the built app found ${tools.manager}, not Homebrew`);

    section('Read-only calls from every screen');
    const calls = [
      'settings', 'systemInfo', 'specs', 'temps', 'systemDrives', 'symptoms', 'guides', 'updateCategories', 'scheduleStatus', 'history', 'changes', 'reports', 'profiles', 'tweaks',
      'selfUpdateState', 'helpInfo', 'checkinList', 'quarantineList', 'cacheInfo', 'isos', 'passwordGuides', 'permList', 'permNeedsSetup', 'toolsStatus', 'crashScan', 'browserScan',
      'remoteScan', 'healthHistory', 'healthHistoryNow', 'recoverInfo', 'phoneScan', 'usbInfo', 'reinstallInfo', 'backupPlan', 'migScan', 'wipeDrives', 'wipeFreeTargets', 'imageInfo',
      'driverTools', 'usbDevices', 'online', 'advisor', 'snapshotGet',
      'burninInfo', 'memtestInfo', 'healthStatus', 'shopInfo', // [bench-shop]
      ...(mac ? ['macStartupScan', 'macSpaceScan', 'macVolumes', 'appUpdatesChoose'] : ['linuxStartupScan', 'linuxSpaceScan', 'linuxEol', 'linuxBootInfo', 'linuxUpgradeCheck']),
    ];
    for (const fn of calls) {
      const t0 = Date.now();
      try {
        const r = await win.call(fn, [], 6);
        console.log(`  ${fn.padEnd(18)} ${String(Math.round((Date.now() - t0) / 100) / 10).padStart(5)}s  ${brief(r)}`);
        if (r === null || r === undefined) fail(`${fn} answered with nothing`);
      } catch (e) {
        fail(`${fn} failed in the built app: ${(e as Error).message}`);
      }
    }
    const info = await win.call<Record<string, unknown>>('systemInfo');
    if (!Object.values(info).some((x) => typeof x === 'string' && x.length > 2)) fail(`system information is empty: ${JSON.stringify(info).slice(0, 300)}`);
    if (!mac) {
      // MendKit gets root through pkexec only: the Permissions screen must not say repairs can run without it.
      const admin = (await win.call<{ id: string; state: string }[]>('permList')).find((p) => p.id === 'admin');
      const pkexec = sh('sh', ['-c', 'command -v pkexec']).code === 0;
      if (!admin) fail('the Permissions screen has no row for the password prompt');
      else if ((admin.state === 'granted') !== pkexec) fail(`the Permissions screen says the password prompt is "${admin.state}", but pkexec is ${pkexec ? '' : 'not '}installed`);
      else console.log(`  Permissions screen: password prompt ${admin.state} (pkexec ${pkexec ? 'installed' : 'missing'})`);
    }

    section('Run a command and a recipe, and read the results back');
    await win.call('setMode', ['technician']);
    const one = await win.call<RunSummary>('runCommand', ['os-info']);
    checkSummary('os-info', one, () => true);
    logs = path.dirname(one.logFile);
    const recipe = await win.call<RunSummary>('runRecipe', ['network-check', false], 10);
    // Ping is not allowed out of GitHub's machines; the other steps must work. Cloudflare's speed server
    // now and then stalls or turns these machines away: allowed only when MendKit says that is what happened.
    checkSummary('network-check', recipe, (c) => !/^ping-/.test(c) && c !== 'speed-test');
    const speed = recipe.steps?.find((st) => st.command === 'speed-test');
    if (speed && speed.status !== 'ok' && !/speed test (server|download)/i.test(speed.friendly?.message ?? '')) fail(`the speed test failed without saying why: ${speed.friendly?.message}`);
    const reports = await win.call<RunSummary[]>('reports');
    for (const s of [one, recipe]) {
      if (!reports.some((r) => r.logFile === s.logFile)) fail(`the Reports screen does not list ${path.basename(s.logFile)}`);
      const text = await win.call<string>('reportLog', [path.basename(s.logFile)]);
      if (!/Finished .* - (completed|stopped)/.test(text)) fail(`the log of ${s.title} read back through the app is incomplete: ${tail(text, 300)}`);
    }
    console.log(`  both runs are on the Reports screen and their logs read back (${logs})`);
    const hist = await win.call<{ entries: { title: string }[] }>('history');
    if (!hist.entries?.length) fail('job history is empty after two runs');

    // On Linux the CI may let this user through the desktop's password prompt (a polkit rule stands in
    // for typing the password): then administrator steps must really run as root through pkexec.
    const adminPrompt = !mac && process.env.MENDKIT_CHECK_PKEXEC === '1';
    if (adminPrompt) {
      section('Administrator steps through the desktop\'s password prompt (pkexec)');
      for (const id of ['hardware-errors', 'security-status']) {
        const s = await win.call<RunSummary>('runCommand', [id]);
        checkSummary(id, s, () => true);
      }
    }

    section('Check-in job, hand-back checks and Check a copy through the app');
    {
      const ci = await win.call<{ id: string }>('checkinSave', [{ customer: { name: 'MendKit CI', phone: '', email: '' }, device: 'CI machine', problem: 'Test', accessories: 'Charger', condition: '', notes: '', backupOk: true }]);
      const refuses = async (fn: string, args: unknown[]) => {
        try {
          await win.call(fn, args);
          return false;
        } catch {
          return true;
        }
      };
      try {
        const t0 = Date.now();
        const snap = await win.call<{ files: number; os: string; folders: { label: string; files: number; error?: string }[] }>('jobSnapshot', [ci.id, false], 10);
        console.log(`  check-in snapshot (${Math.round((Date.now() - t0) / 1000)}s): ${snap.files} files in ${snap.folders.map((f) => `${f.label} ${f.error ?? f.files}`).join(', ')}; ${snap.os}`);
        if (!snap.os || !Array.isArray(snap.folders)) fail(`the check-in snapshot is incomplete: ${JSON.stringify(snap).slice(0, 300)}`);
        if (!(await refuses('jobSnapshot', [ci.id]))) fail('the check-in snapshot was replaced without the confirmation');
        const back = await win.call<{ checks: { id: string; level: string; title: string; message: string; report?: string }[] }>('jobHandback', [ci.id], 10);
        for (const c of back.checks) console.log(`    ${c.level.padEnd(9)} ${c.title}: ${c.message}`);
        if (!back.checks.length || back.checks.some((c) => !c.report) || back.checks.some((c) => c.id === 'files-missing')) fail('the hand-back checks are empty, lack report wording, or found files missing on an unchanged machine');
        const saved = await win.call<{ password: string[] }>('jobSave', [ci.id, { found: 'Customer password: hunter2', done: 'Cleaned up', parts: '', advice: '' }, { accessories: true }]);
        if (saved.password.join() !== 'found') fail(`a password in the notes was not flagged: ${JSON.stringify(saved)}`);
        const job = await win.call<{ record: { before?: unknown; checks?: unknown[]; ticks: Record<string, boolean> }; manual: unknown[] }>('jobGet', [ci.id]);
        if (!job.record.before || !job.record.checks?.length || !job.manual.length || !job.record.ticks.accessories) fail('the job did not keep its snapshot, checks, tick list or ticks');
        const a = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-cc-a-'));
        const b = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-cc-b-'));
        for (const [n, t] of [['one.txt', 'one'], ['Re\u0301sume\u0301.txt', 'cv'], ['two.txt', 'two']]) fs.writeFileSync(path.join(a, n), t);
        fs.writeFileSync(path.join(b, 'one.txt'), 'one');
        fs.writeFileSync(path.join(b, 'R\u00e9sum\u00e9.txt'), 'CV');
        const cc = await win.call<{ level: string; headline: string; counts: { missing: number; contentDiffers: number; same: number } }>('copyCheck', [a, b, true], 5);
        console.log(`  check a copy: ${cc.headline}`);
        if (cc.level !== 'problem' || cc.counts.missing !== 1 || cc.counts.contentDiffers !== 1 || cc.counts.same !== 1) fail(`Check a copy gave the wrong result: ${JSON.stringify(cc)}`);
        if (!(await refuses('copyCheck', [a, path.join(a, 'inside'), false]))) fail('Check a copy accepted a copy inside the original');
        fs.rmSync(a, { recursive: true, force: true });
        fs.rmSync(b, { recursive: true, force: true });
      } finally {
        if (!(await refuses('checkinDelete', [ci.id]))) fail('a check-in was deleted without the confirmation');
        await win.call('checkinDelete', [ci.id, true]);
        if (!(await refuses('jobGet', [ci.id]))) fail('the job is still there after its check-in was deleted');
      }
    }

    // [bench-shop] A short burn-in through the built app: the graphics window loads from the app archive, and the
    // drive helper runs as the app's own program; a burn-in refuses to start without its question answered.
    section('Burn-in through the app (30 seconds)');
    {
      const refused = await win.call('burninStart', [{ parts: ['cpu'], minutes: 1, noSensorsOk: true }]).then(() => false, () => true);
      if (!refused) fail('a burn-in started without the confirmation');
      const info = await win.call<{ volumes: { dir: string; name: string; system: boolean }[] }>('burninInfo');
      const vol = info.volumes.find((v) => v.system) ?? info.volumes[0];
      const before = vol ? fs.readdirSync(vol.dir).filter((n) => n.startsWith('MendKit burn-in test')).length : 0;
      const s = await win.call<RunSummary>('burninStart', [{ parts: ['cpu', 'gpu', 'drives'], mode: 'together', minutes: 0.5, writeDirs: vol ? [vol.dir] : [], writeMb: 64, gpuVisible: true, noSensorsOk: true, stopOnError: false }, true], 3);
      for (const st of s.steps) console.log(`    ${st.friendly.level.padEnd(9)} ${st.friendly.title}: ${st.friendly.message}`);
      const by = (id: string) => s.steps.find((x) => x.command === id);
      if (by('burnin-cpu')?.friendly.level !== 'good') fail('the processor load did not pass in the built app');
      const gpu = by('burnin-gpu');
      if (!gpu || (gpu.friendly.level === 'skipped' && !/not available|software|could not/.test(gpu.friendly.message)) || gpu.friendly.level === 'problem') fail(`the graphics load did not run or say why: ${gpu?.friendly.message}`);
      if (vol && !s.steps.some((x) => x.command === 'burnin-drives' && x.friendly.level === 'good')) fail('the write test did not run in the built app (the drive helper)');
      if (vol && fs.readdirSync(vol.dir).filter((n) => n.startsWith('MendKit burn-in test')).length !== before) fail('the write test left its folder behind');
    }

    section('Updates screen: Check');
    const rows = await win.call<{ id: string; name: string; hasCheck: boolean }[]>('updateCategories');
    console.log(`  rows: ${rows.map((r) => r.id).join(', ')}`);
    const row = rows.find((r) => r.id === (mac ? 'apps' : 'system'));
    if (!row?.hasCheck) fail(`the Updates screen has no ${mac ? 'Homebrew apps' : 'System updates'} row with a Check button`);
    else {
      const s = await win.call<RunSummary>('runUpdate', [row.id, 'check'], 15);
      // Refreshing apt's lists needs the desktop's password prompt, which only works here with the polkit rule.
      checkSummary(`Check ${row.name}`, s, (c) => mac || adminPrompt || c !== 'apt-update');
    }
    if (mac) {
      const ask = path.join(path.dirname(logs), 'askpass.sh');
      if (!fs.existsSync(ask) || !(fs.statSync(ask).mode & 0o100) || sh('/bin/sh', ['-n', ask]).code !== 0) fail(`the password dialog script is missing or not runnable: ${ask}`);
      else console.log('  the password dialog script for sudo and Homebrew is in place and runnable');
    }

    section('Monthly schedule');
    const st = await win.call<{ supported: boolean; enabled: boolean }>('scheduleStatus');
    if (!st.supported) console.log('  not offered on this system');
    else {
      let on: { enabled: boolean } | null = null;
      try {
        on = await win.call('scheduleSet', [true, false]);
      } catch (e) {
        // GitHub's Linux machine has no systemd session for the user, which a desktop always has.
        if (mac) fail(`the schedule could not be turned on: ${(e as Error).message}`);
        else console.log(`  ::warning::the timer could not be enabled here: ${(e as Error).message}`);
      }
      const file = mac ? path.join(os.homedir(), 'Library', 'LaunchAgents', 'com.mendkit.maintenance.plist') : path.join(os.homedir(), '.config', 'systemd', 'user', 'mendkit-maintenance.service');
      if (on || fs.existsSync(file)) {
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
        const prog = mac ? /<array><string>([^<]+)<\/string>/.exec(text)?.[1] : /^ExecStart="((?:[^"\\]|\\.)+)"/m.exec(text)?.[1];
        if (!prog) fail(`the schedule file names no program: ${file}\n${text}`);
        else if (!fs.existsSync(prog) || !(fs.statSync(prog).mode & 0o111)) fail(`the schedule would start "${prog}", which is not a program that exists`);
        // While an AppImage runs, its program sits in a temporary mount that is gone once it closes.
        else if (appImage && prog !== fs.realpathSync(exe)) fail(`the schedule would start "${prog}" inside the AppImage's temporary mount, not the AppImage file ${exe}`);
        else if (/app\.asar/.test(text)) fail('the schedule points inside the app archive');
        else if (!/--run=light-maintenance/.test(text) || !/--unattended/.test(text)) fail(`the schedule does not ask for the monthly check: ${text}`);
        else console.log(`  schedule created, starting ${prog} --run=light-maintenance --unattended`);
        if (on && !on.enabled) fail('the schedule was written but MendKit reports it as off');
      }
      const off = await win.call<{ enabled: boolean }>('scheduleSet', [false, false]).catch((e) => ({ enabled: true, error: String(e) }));
      if (off.enabled || fs.existsSync(file)) fail(`the schedule was not removed again: ${JSON.stringify(off)}`);
      else console.log('  schedule removed again');
    }
  } catch (e) {
    fail(`${(e as Error).message}\n${tail(app.text(), 2000)}`);
  } finally {
    win.close();
    await stop(app.child);
  }

  // 3. The scheduled start: exactly what the monthly schedule runs.
  section('Scheduled start: --run=light-maintenance --unattended');
  if (!logs) return fail('skipped: the log folder is not known');
  const before = new Set(fs.readdirSync(logs));
  const job = start(exe, ['--run=light-maintenance', '--unattended']);
  const until = Date.now() + 12 * 60000;
  let saved = '';
  while (Date.now() < until && !saved) {
    saved = fs.readdirSync(logs).find((f) => !before.has(f) && /_light-maintenance\.json$/.test(f)) ?? '';
    if (!saved && job.child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  // A run with nothing to report closes by itself; one with something to show stays open for the customer.
  await Promise.race([new Promise((r) => job.child.once('exit', r)), new Promise((r) => setTimeout(r, 5000))]);
  const closed = job.child.exitCode !== null;
  await stop(job.child);
  if (!saved) return fail(`the scheduled start saved no result within 12 minutes\n${tail(job.text(), 3000)}`);
  const s = JSON.parse(fs.readFileSync(path.join(logs, saved), 'utf8')) as RunSummary;
  console.log(`  ${s.title}: ${s.outcome}, ${s.overall}; the app ${closed ? 'closed by itself' : 'stayed open to show the result'}`);
  // Steps that need a password are skipped in an unattended run; none may fail to start.
  checkSummary('scheduled run', s, () => false);
  // "A drive is almost full" must be about a real drive, not a read-only image that is always full
  // (Snap apps, an AppImage's own mount, a CD).
  const du = s.steps.find((x) => x.command === 'disk-usage');
  if (du && /almost full/i.test(du.friendly?.message ?? '')) {
    const real = sh('df', ['-P', '/', os.homedir()]).out;
    if (!/\s(9[5-9]|100)%\s/.test(real)) fail(`Disk usage says a drive is almost full, but this computer's drives are not:\n${real}`);
  }
  if (s.overall === 'good' && !closed) fail('the scheduled run found nothing to report but the app did not close');
}
main().catch((e) => fail(String(e?.stack ?? e)));
