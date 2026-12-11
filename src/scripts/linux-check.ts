/**
 * Run on a real Linux system (the CI runs it in Ubuntu, Debian, Mint, Fedora, Arch and openSUSE containers,
 * and on GitHub's Ubuntu machine). Uses MendKit the way a technician does and fails when a feature does not
 * work on this distribution:
 *   - every read-only command runs and gives a sensible result,
 *   - the Updates screen's Check button works for each kind of update this system has,
 *   - every tool in the catalog has a package in this distribution's repositories,
 *   - two tools are installed and removed through the package manager, and one is saved to the offline
 *     cache and installed from it,
 *   - with --flatpak: Flathub is turned on, an app is installed from it, an old version of it is
 *     updated through the Updates screen's Flatpak row, and it is removed again.
 * As root (containers) steps run directly; otherwise they go through MendKit's root shell, started with
 * sudo instead of the desktop's password prompt.
 * Without --install (or CI=true) only the read-only parts run, so it is safe on a working computer.
 * Usage: node dist/scripts/linux-check.js [--install] [--flatpak]
 */
import { spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog, onPath } from '../engine/catalog';
import { updateCategoriesFor, updateSteps } from '../engine/appupdates';
import { CONTROL_PACKAGE, installPlan, loadApps, missingPackages, packageAvailableCommand } from '../engine/apps';
import { programsReal } from './programs-real';
import { drivesReal } from './drives-real'; // drives-usb
import { parseOsRelease } from '../engine/eol';
import { OLD_KERNELS_SCRIPT, parseKernelPlan } from '../engine/kernels';
import { linuxDownloadCommand, offlineInstallCommand, offlineSupport } from '../engine/offline';
import { Engine, installedListCommands, installedTools, toolCheckCommand, toolCommand } from '../engine/runner';
import { CommandDef, PackageManager, ToolDef } from '../engine/types';
import { Allowed, checkSteps, fail, recordOutput, runDefs, runIds, section, sh, SPEED_SERVER_ALLOWED } from './real-lib';
import { features2Real, sudoShell } from './features2-real';
import { jobsReal } from './jobs-real';
import { benchShopReal } from './benchshop-real'; // [bench-shop]
import { migrateReal } from './migrate-real';
import { infoReal } from './winsuite-real';
import { securityReal } from './security-real'; // agent/security-tools

const defs = path.join(__dirname, '..', '..', 'definitions');
const isRoot = process.getuid?.() === 0;
const mayInstall = !!process.env.CI || process.argv.includes('--install');
const opts = { elevated: isRoot };
const newEngine = (cat: ReturnType<typeof loadCatalog>) => {
  const eng = new Engine(cat, fs.mkdtempSync(path.join(os.tmpdir(), 'mk-linux-')), isRoot ? undefined : () => spawn('sudo', ['-n', '/bin/sh', '-s'], { stdio: 'pipe' }));
  return { eng, out: recordOutput(eng) };
};

const exits0 = async (cmd: string[]) => sh(cmd[0], cmd.slice(1)).code === 0;

const installed = (t: ToolDef, m: PackageManager) => {
  const c = toolCheckCommand(t, m);
  return sh(c[0], c.slice(1)).code === 0;
};

async function flatpakCheck(): Promise<void> {
  if (!isRoot) throw new Error('Run the Flatpak check as root (sudo): there is no desktop password prompt here.');
  const app = 'org.mozilla.firefox';
  section('Flatpak: turn on Flathub the way MendKit does');
  let cat = loadCatalog(defs, 'linux');
  let { eng, out } = newEngine(cat);
  await runIds(eng, out, 'Turn on Flathub', ['flathub-enable'], opts);
  if (!onPath('flatpak')) return fail('flatpak is still missing after Turn on Flathub');
  // The app loads its command list at start, so a restarted MendKit sees the Flatpak commands.
  cat = loadCatalog(defs, 'linux');
  ({ eng, out } = newEngine(cat));
  for (const id of ['flatpak-update', 'flatpak-unused', 'flatpak-repair']) if (!cat.commands.has(id)) fail(`${id} is not offered although flatpak is installed`);

  section('Flatpak: every app MendKit installs from Flathub is still there');
  const ids = loadApps(defs).filter((a) => a.flatpak).map((a) => a.flatpak!);
  const gone = ids.filter((id) => sh('flatpak', ['remote-info', 'flathub', id]).code !== 0);
  console.log(`  ${ids.length - gone.length} of ${ids.length} found`);
  if (gone.length) fail(`Flathub no longer has: ${gone.join(', ')}`);

  section(`Flatpak: install ${app} as Reinstall apps does`);
  const s = await eng.runAppInstalls([{ name: 'Firefox', manager: 'flatpak', pkg: app }], opts);
  checkSteps('Install a Flatpak app', s, out);
  if (sh('flatpak', ['info', app]).code !== 0) return fail(`${app} is not installed after the install step`);
  const listed = sh('flatpak', ['list', '--app', '--columns=application']).out.split('\n').map((l) => l.trim());
  if (!listed.includes(app)) fail(`the installed-apps listing MendKit reads does not show ${app}: ${listed.join(', ')}`);

  section('Flatpak: an old version is updated by the Updates screen');
  const commitOf = () => sh('flatpak', ['info', '--show-commit', app]).out.trim();
  const newest = commitOf();
  const log = sh('flatpak', ['remote-info', '--log', 'flathub', app]).out;
  const commits = [...log.matchAll(/^\s*Commit:\s*([0-9a-f]{64})/gm)].map((m) => m[1]);
  const old = commits.find((c) => c !== newest);
  if (!old) return fail(`Flathub lists no older version of ${app}: ${log.slice(0, 600)}`);
  const down = sh('flatpak', ['update', '-y', '--noninteractive', `--commit=${old}`, app]);
  if (down.code !== 0 || commitOf() !== old) return fail(`could not put an old ${app} in place: ${down.out.slice(-800)} ${down.err.slice(-800)}`);
  const waiting = sh('flatpak', ['remote-ls', '--updates', '--columns=application']).out.split('\n').map((l) => l.trim());
  if (!waiting.includes(app)) fail(`flatpak does not list the old ${app} as having an update: ${waiting.join(', ')}`);
  console.log(`  old version in place (${old.slice(0, 12)}), newest is ${newest.slice(0, 12)}`);
  const row = updateCategoriesFor('linux', (id) => cat.commands.has(id)).find((c) => c.id === 'flatpak');
  if (!row) return fail('the Updates screen has no Flatpak row although flatpak is installed');
  await runIds(eng, out, 'Install Flatpak app updates', updateSteps(row, 'install', (id) => cat.commands.has(id)), opts);
  if (commitOf() !== newest) fail(`${app} is at ${commitOf().slice(0, 12)} after the update, expected ${newest.slice(0, 12)}`);
  else console.log(`  ${app} is up to date again`);

  section('Flatpak: cleanup commands, then remove the test app');
  await runIds(eng, out, 'Flatpak cleanup', ['flatpak-unused', 'flatpak-repair'], opts);
  if (sh('flatpak', ['info', app]).code !== 0) fail(`${app} was removed by a cleanup command`);
  const rm = toolCommand({ id: 'test-app', name: 'Firefox', job: '', description: '', license: 'free', packages: { flatpak: app } }, 'remove', 'flatpak');
  await runDefs(eng, out, 'Remove the test Flatpak app', [rm], opts);
  if (sh('flatpak', ['info', app]).code === 0) fail(`${app} is still installed after Remove`);
}

async function main() {
  if (process.platform !== 'linux') throw new Error('Run this on Linux');
  const osr = parseOsRelease(fs.existsSync('/etc/os-release') ? fs.readFileSync('/etc/os-release', 'utf8') : '');
  const systemd = fs.existsSync('/run/systemd/system');
  console.log(`System: ${osr.PRETTY_NAME ?? 'unknown'}, ${isRoot ? 'as root' : 'as a normal user with sudo'}, ${systemd ? 'systemd running' : 'no systemd (container)'}`);
  if (process.argv.includes('--flatpak')) return mayInstall ? flatpakCheck() : fail('the Flatpak check installs software: add --install on a test machine');

  const cat = loadCatalog(defs, 'linux');
  const m = cat.manager;
  if (!m) return fail('no package manager found');
  const { eng, out } = newEngine(cat);
  const all = JSON.parse(fs.readFileSync(path.join(defs, 'commands.linux.json'), 'utf8')) as CommandDef[];

  // 1. Every read-only command.
  section('Read-only commands');
  // The whole home folder is scanned for viruses: too slow for a check, and ClamAV is not installed here.
  const skip = new Set(['clamav-scan']);
  const cloud = 'GitHub\'s machines are not allowed to send ping';
  const noSystemd = 'this container has no running systemd';
  const allowed: Record<string, Allowed> = {
    'ping-internet': { status: ['failed'], why: cloud },
    'ping-router': { status: ['failed'], why: cloud },
    'speed-test': SPEED_SERVER_ALLOWED,
    'printer-list': { status: ['failed'], why: 'no printer is set up here' },
    'wifi-signal': { status: ['failed'], why: 'there is no Wi-Fi here' },
    'smart-health': { status: ['failed'], why: 'virtual drives report no health' },
    ...(systemd ? {} : { 'failed-services': { status: ['failed'], why: noSystemd }, 'journal-errors': { status: ['failed'], why: noSystemd }, 'boot-time': { status: ['failed'], level: ['problem'], why: noSystemd } }),
  };
  const ro = all.filter((c) => c.readOnly && cat.commands.has(c.id) && !skip.has(c.id)).map((c) => c.id);
  const notHere = all.filter((c) => c.readOnly && !cat.commands.has(c.id)).map((c) => c.id);
  await runIds(eng, out, 'Read-only checks', ro, opts, allowed);
  console.log(`  ${ro.length} run; not on this system: ${notHere.join(', ') || 'none'}`);

  // Old kernels (Free up space and dnf-old-kernels): the list with this system's own package tools. Nothing is removed.
  section('Old kernels: what would be removed (listing only)');
  {
    const k = sh('sh', ['-c', OLD_KERNELS_SCRIPT, 'mendkit', '--list']);
    const plan = parseKernelPlan(k.out);
    console.log(`  running ${plan.running ?? '?'}, spare ${plan.spare ?? 'none'}, old: ${plan.old.join(' ') || 'none'}${plan.none ? ` (${plan.none})` : ''}`);
    if (k.code !== 0 || !/KERNEL(S_UNSUPPORTED|S_RUNNING_UNLISTED|_RUNNING)/.test(k.out)) fail(`the old-kernel list did not run: ${k.out.slice(-400)}`);
    const uname = sh('uname', ['-r']).out.trim();
    const packaged = m === 'apt' ? sh('dpkg-query', ['-W', `linux-image-${uname}`]).code === 0 : m === 'dnf' ? sh('rpm', ['-q', `kernel-core-${uname.replace(/\+.*$/, '')}`]).code === 0 : false;
    if (packaged && plan.running !== uname.replace(/\+.*$/, '')) fail(`the running kernel ${uname} is installed as a package but was not recognised: ${k.out.slice(-400)}`);
    if (plan.old.includes(uname) || (plan.spare && plan.old.includes(plan.spare))) fail('the running kernel or the spare is listed for removal');
  }

  // 2. The Updates screen: Check for each row this system has.
  section('Updates screen: Check');
  const has = (id: string) => cat.commands.has(id);
  const rows = updateCategoriesFor('linux', has);
  if (!rows.some((r) => r.id === 'system')) fail(`the Updates screen has no System updates row on ${m}`);
  for (const r of rows) {
    const ids = r.check ? updateSteps(r, 'check', has) : [];
    if (!ids.length) {
      console.log(`  ${r.name}: no Check button`);
      continue;
    }
    await runIds(eng, out, `Check ${r.name}`, ids, opts, { 'fwupd-refresh': { status: ['failed'], why: 'a virtual machine has no firmware to update' }, 'fwupd-list': { status: ['failed'], why: 'a virtual machine has no firmware to update' } });
  }

  // 3. Every catalog tool has a package here.
  section(`Catalog tools in this distribution's repositories (${m})`);
  if (!(await exits0(packageAvailableCommand(m, CONTROL_PACKAGE)!))) fail(`${m} cannot be asked which packages exist (${CONTROL_PACKAGE} was not found)`);
  const gone = new Set(await missingPackages(m, cat.tools.map((t) => t.packages[m]!), exits0));
  const missing = cat.tools.filter((t) => gone.has(t.packages[m]!));
  console.log(`  ${cat.tools.length - missing.length} of ${cat.tools.length} found`);
  if (missing.length) fail(`${m} has no package for: ${missing.map((t) => `${t.id} (${t.packages[m]})`).join(', ')}`);
  // The apps Reinstall apps and the setup profiles install. A distribution may lack one under the listed
  // name; MendKit must then plan Flatpak (or say it cannot install it), never a package that does not exist.
  const table = loadApps(defs);
  const apps = table.filter((a) => a[m]);
  const noApp = new Set(await missingPackages(m, apps.map((a) => a[m]!), exits0));
  console.log(`  apps: ${apps.length - noApp.size} of ${apps.length} found under their ${m} name`);
  const plan = installPlan({ format: 2, platform: 'linux', winget: null, apps: table.map((a) => a.id), other: [] }, table, m, true, (p) => noApp.has(p));
  for (const a of apps.filter((x) => noApp.has(x[m]!))) {
    const how = plan.installs.find((i) => i.app.id === a.id);
    console.log(`::warning::${osr.PRETTY_NAME}: no ${m} package "${a[m]}" for ${a.name}; MendKit ${how ? `installs it from ${how.manager} (${how.pkg})` : 'lists it as not installable here'}`);
    if (how && how.manager === m) fail(`${a.name} would be installed from a ${m} package that does not exist`);
  }

  // Programs (Migrate): the desktop programs sorted, and learn mode under strace in a test home folder.
  await programsReal(path.join(__dirname, '..', '..'), { change: mayInstall, manager: m });
  // Drives and USB kits: ddrescue, PhotoRec on an image, read-only rescue mounts and the install USB on loop devices (drives-usb).
  await drivesReal(path.join(__dirname, '..', '..'), { change: mayInstall, manager: m });
  if (!mayInstall) return console.log('\nRead-only parts done. Run with --install on a test machine for the install checks.');

  // 4. Install and remove tools through the package manager, as the Tools screen does.
  section('Install and remove tools');
  const pick = ['htop', 'ncdu', 'iperf3', 'mtr', 'nmap'].map((id) => cat.tools.find((t) => t.id === id)).filter((t): t is ToolDef => !!t && !installed(t, m) && !missing.includes(t));
  if (pick.length < 2) return fail(`fewer than two test tools are available and not yet installed (${pick.map((t) => t.id).join(', ')})`);
  for (const t of pick.slice(0, 2)) {
    const ins = await eng.runTool(t.id, 'install', opts);
    checkSteps(`Install ${t.name}`, ins, out);
    if (!installed(t, m)) fail(`${t.name} is not installed after Install`);
    const lists = installedListCommands(m).map((c) => sh(c[0], c.slice(1)).out);
    if (!installedTools(cat.tools, m, lists).includes(t.id)) fail(`the Tools screen would not show ${t.name} as installed`);
    const bin = sh('sh', ['-c', `command -v ${t.id}`]);
    if (bin.code !== 0) fail(`${t.name} was installed but its program "${t.id}" is not on the PATH`);
    const rem = await eng.runTool(t.id, 'remove', opts);
    checkSteps(`Remove ${t.name}`, rem, out);
    if (installed(t, m)) fail(`${t.name} is still installed after Remove`);
  }

  // 5. The offline cache: save a tool's packages, then install from the folder with no download.
  section('Offline cache: save a tool, then install it from the saved packages');
  const t = pick[0];
  const folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mk-cache-')), t.id);
  const dl = linuxDownloadCommand(m, t.packages[m]!, path.join(folder, 'pkgs'));
  if (!dl) console.log(`  not offered with ${m}`);
  else {
    await runDefs(eng, out, 'Save for offline use', [{ id: `cache-dl-${t.id}`, name: `Download ${t.name}`, description: '', exec: dl[0], args: dl.slice(1), admin: true, friendly: { title: t.name, ok: `${t.name} was downloaded.`, problem: `${t.name} could not be downloaded.` } }], opts);
    const dir = path.join(folder, 'pkgs');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => /\.(deb|rpm|pkg\.tar\.\w+)$/.test(n)) : [];
    console.log(`  saved ${files.length} package file(s): ${files.join(', ')}`);
    if (!files.some((n) => n.startsWith(t.packages[m]!))) fail(`the saved packages do not include ${t.packages[m]}`);
    if (installed(t, m)) fail(`saving ${t.name} for offline use installed it`);
    const entry = { tool: t.id, wingetId: '', version: '', file: 'pkgs', size: 0, sha256: '', installerType: `linux-${m}`, downloaded: '' };
    if (offlineSupport(entry) !== 'install') fail(`a saved ${m} tool is not installable offline`);
    await runDefs(eng, out, 'Install from the offline cache', [offlineInstallCommand(t, entry, folder)], opts);
    if (!installed(t, m)) fail(`${t.name} is not installed after installing from the offline cache`);
    checkSteps(`Remove ${t.name}`, await eng.runTool(t.id, 'remove', opts), out);
  }

  // Hijacked settings, drive encryption and the new build check, with the hosts and launcher fixes run for real.
  await features2Real({ root: path.join(defs, '..'), elevated: isRoot, privileged: sudoShell(), change: mayInstall });
  // Before and after, the hand-back checks and Check a copy, read and compared on this distribution.
  await jobsReal({ root: path.join(defs, '..') });
  await migrateReal({ root: path.join(defs, '..'), elevated: isRoot, privileged: sudoShell(), change: mayInstall });
  await infoReal(path.join(defs, '..'), 'linux');
  // [bench-shop] Burn-in, memory test, job queue and health check-in, as far as a CI machine allows.
  await benchShopReal({ root: path.join(defs, '..'), elevated: isRoot });
  // agent/security-tools: virus removal, sign-in help, network tools and the uninstaller (accounts made and removed on CI).
  const sudoN = !isRoot && spawnSync('sudo', ['-n', 'true']).status === 0;
  await securityReal({ root: path.join(defs, '..'), elevated: isRoot, change: mayInstall, asRoot: sudoN ? ['sudo', '-n'] : undefined });
}
main().catch((e) => fail(String(e?.stack ?? e)));
