/**
 * Run on a real Mac (the CI runs it on GitHub's macOS machines). Uses MendKit the way a technician does,
 * from the same short PATH and with the same password hook the app has when started from the Finder,
 * and fails when a feature does not work:
 *   - every read-only command runs and gives a sensible result (one of them through the root shell),
 *   - the Updates screen's Check button works for macOS and for Homebrew apps,
 *   - every tool in the catalog still exists in Homebrew and is not disabled,
 *   - a formula and an app (cask) from the catalog are installed and removed through Homebrew,
 *   - app updates: the previous release of a formula, of an app and of an app that installs a .pkg are
 *     put in place, Check for app updates must list all three, and updating one at a time through MendKit
 *     must bring that one up to date and leave the others alone. The .pkg update proves the password
 *     hook does not leave Homebrew waiting.
 * Without --install (or CI=true) only the read-only parts run, so it is safe on a working Mac.
 * Usage: node dist/scripts/mac-check.js [--install]
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadApps } from '../engine/apps';
import { programsReal } from './programs-real';
import { drivesReal } from './drives-real'; // drives-usb
import { loadCatalog, withToolPaths } from '../engine/catalog';
import { AppUpdate, appUpdateCommands, MAC_ASKPASS_SCRIPT, parseBrewOutdated, updateCategoriesFor, updateSteps } from '../engine/appupdates';
import { Engine, installedListCommands, installedTools, toolCheckCommand } from '../engine/runner';
import { CommandDef, ToolDef } from '../engine/types';
import { Allowed, checkSteps, fail, recordOutput, runDefs, runIds, section, sh, SPEED_SERVER_ALLOWED, tail } from './real-lib';
import { features2Real, sudoShell } from './features2-real';
import { jobsReal } from './jobs-real';
import { benchShopReal } from './benchshop-real'; // [bench-shop]
import { migrateReal } from './migrate-real';
import { infoReal } from './winsuite-real';
import { securityReal } from './security-real'; // agent/security-tools

const defs = path.join(__dirname, '..', '..', 'definitions');
const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN || '';
const mayInstall = !!process.env.CI || process.argv.includes('--install');

/** Setup steps of this check (not MendKit's own commands) run Homebrew without its side jobs, to save time. */
const quickBrew = () => ({ ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_INSTALL_CLEANUP: '1', HOMEBREW_NO_ENV_HINTS: '1', HOMEBREW_NO_INSTALLED_DEPENDENTS_CHECK: '1' });
const brew = (args: string[], quick = true) => sh('brew', args, { env: quick ? quickBrew() : process.env, timeout: 15 * 60000 });

async function get(url: string): Promise<string> {
  const api = url.startsWith('https://api.github.com/');
  const r = await fetch(url, { headers: api ? { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } : {} });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
}

interface Old {
  kind: 'formula' | 'cask';
  name: string;
  /** What the previous release was, as the definition names it (a version for apps, the download for formulas). */
  was: string;
  file: string;
}

/**
 * The definition of the release before the current one, from Homebrew's own history on GitHub. Looked up
 * each run, so the check keeps working as new versions come out.
 */
async function previousRelease(kind: 'formula' | 'cask', name: string): Promise<Old> {
  const repo = kind === 'cask' ? 'Homebrew/homebrew-cask' : 'Homebrew/homebrew-core';
  const file = `${kind === 'cask' ? 'Casks' : 'Formula'}/${name[0]}/${name}.rb`;
  const key = (text: string) => (kind === 'cask' ? /^\s*version "([^"]+)"/m : /^\s*url "([^"]+)"/m).exec(text)?.[1] ?? '';
  const commits = JSON.parse(await get(`https://api.github.com/repos/${repo}/commits?path=${encodeURIComponent(file)}&per_page=40`)) as { sha: string }[];
  if (!commits.length) throw new Error(`no history for ${file}`);
  const current = await get(`https://raw.githubusercontent.com/${repo}/${commits[0].sha}/${file}`);
  // Homebrew leaves apps that update themselves off its list of updates, so they cannot be used here.
  if (/^\s*auto_updates true/m.test(current)) throw new Error(`${name} updates itself, so Homebrew would not list it`);
  if (/^\s*(disable|deprecate)! /m.test(current)) throw new Error(`${name} is being retired by Homebrew`);
  const now = key(current);
  for (const c of commits.slice(1)) {
    const text = await get(`https://raw.githubusercontent.com/${repo}/${c.sha}/${file}`);
    const k = key(text);
    if (k && k !== now) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-old-'));
      fs.writeFileSync(path.join(dir, `${name}.rb`), text);
      return { kind, name, was: k, file: path.join(dir, `${name}.rb`) };
    }
  }
  throw new Error(`${name}: no earlier release in its last ${commits.length} changes`);
}

const TAP = 'mendkit-ci/old';

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A throwaway password, only ever given to root on GitHub's disposable Macs. */
const CI_PASSWORD = 'mendkit-ci-throwaway';

interface PasswordMode {
  /** Stands in for MendKit's password dialog: types the password, or presses Cancel. */
  askpass: string;
  /** How many times sudo has asked so far. */
  asked: () => number;
  cancel: (on: boolean) => void;
  restore: () => void;
}

/**
 * On a customer's Mac, sudo asks for the password and MendKit's dialog answers through SUDO_ASKPASS.
 * GitHub's Macs let this user run sudo without a password, so that hook is never used there. On those
 * disposable machines only, sudo is made to ask (for a throwaway root password), and a stand-in for the
 * dialog answers, or cancels, and records each time it was asked. Returns why it was not done otherwise.
 */
function passwordMode(): PasswordMode | string {
  if (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted') return 'only done on GitHub\'s disposable Macs';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-pw-'));
  fs.chmodSync(dir, 0o755);
  const log = path.join(dir, 'asked.log');
  const cancelled = path.join(dir, 'cancel');
  const askpass = path.join(dir, 'askpass.sh');
  // Pressing Cancel in the real dialog: osascript prints nothing and exits 1.
  fs.writeFileSync(askpass, `#!/bin/sh\necho "$*" >> ${shq(log)}\nif [ -e ${shq(cancelled)} ]; then echo "execution error: User canceled. (-128)" >&2; exit 1; fi\nprintf '%s\\n' ${shq(CI_PASSWORD)}\n`, { mode: 0o755 });
  fs.writeFileSync(log, '');
  const user = os.userInfo().username;
  const backup = path.join(dir, 'sudoers.orig');
  const pw = sh('/usr/bin/sudo', ['-n', '/usr/bin/dscl', '.', '-passwd', '/Users/root', CI_PASSWORD]);
  if (pw.code !== 0) return `root could not be given a password: ${pw.out}${pw.err}`;
  // Added at the very end, so it is the last rule that matches and wins over the runner's NOPASSWD rule.
  const lines = ['', '# MendKit CI only: sudo asks for a password, as on a customer Mac', `Defaults:${user} rootpw`, `${user} ALL=(ALL) PASSWD: ALL`];
  const edit = `set -e; cp -p /etc/sudoers ${shq(backup)}; t=$(mktemp); cat /etc/sudoers > "$t"; printf '%s\\n' ${lines.map(shq).join(' ')} >> "$t"; /usr/sbin/visudo -c -q -f "$t"; cat "$t" > /etc/sudoers; rm -f "$t"`;
  const ed = sh('/usr/bin/sudo', ['-n', '/bin/sh', '-c', edit]);
  if (ed.code !== 0) return `sudo could not be made to ask for a password: ${ed.out}${ed.err}`;
  const asked = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
  const restore = () => {
    fs.rmSync(cancelled, { force: true });
    const r = sh('/usr/bin/sudo', ['-A', '/bin/sh', '-c', `cat ${shq(backup)} > /etc/sudoers`], { env: { ...process.env, SUDO_ASKPASS: askpass } });
    if (r.code !== 0 || sh('/usr/bin/sudo', ['-n', 'true']).code !== 0) fail(`the runner's sudo settings could not be put back: ${r.out}${r.err}`);
  };
  sh('/usr/bin/sudo', ['-K']);
  const n = sh('/usr/bin/sudo', ['-n', 'true']);
  if (n.code === 0) {
    restore();
    return `sudo still asks for no password:\n${sh('/usr/bin/sudo', ['-n', '-l']).out}`;
  }
  const a = sh('/usr/bin/sudo', ['-A', 'true'], { env: { ...process.env, SUDO_ASKPASS: askpass } });
  if (a.code !== 0 || asked() !== 1) {
    restore();
    return `sudo did not take the password through the askpass hook (exit ${a.code}, asked ${asked()} times): ${a.err}`;
  }
  sh('/usr/bin/sudo', ['-K']);
  console.log(`  sudo now asks ${user} for a password, as on a customer's Mac; a stand-in for MendKit's dialog answers`);
  return { askpass, asked, cancel: (on) => (on ? fs.writeFileSync(cancelled, '') : fs.rmSync(cancelled, { force: true })), restore };
}

/** The installer receipts a .pkg app leaves (its uninstall pkgutil ids) that are present now. */
function receipts(name: string): string[] {
  const r = brew(['info', '--cask', '--json=v2', name]);
  let ids: string[] = [];
  try {
    const art = (JSON.parse(r.out).casks?.[0]?.artifacts ?? []) as Record<string, unknown>[];
    for (const a of art) for (const u of (a.uninstall ?? []) as { pkgutil?: string | string[] }[]) ids = ids.concat(u?.pkgutil ?? []);
  } catch {
    /* none */
  }
  return ids.filter((id) => /^[\w.-]+$/.test(id) && sh('pkgutil', ['--pkg-info', id]).code === 0);
}

/**
 * Installs the previous release of the first candidate that works, from a throwaway tap. Once the tap is
 * removed again, Homebrew measures the installed copy against its normal catalog and sees it as out of date.
 */
async function installOld(kind: 'formula' | 'cask', candidates: string[], tapDir: string): Promise<Old | null> {
  for (const name of candidates) {
    try {
      if (brew(['list', kind === 'cask' ? '--cask' : '--formula', name]).code === 0) {
        console.log(`  ${name}: already installed on this machine, left alone`);
        continue;
      }
      const old = await previousRelease(kind, name);
      const dir = path.join(tapDir, kind === 'cask' ? 'Casks' : 'Formula');
      fs.mkdirSync(dir, { recursive: true });
      fs.copyFileSync(old.file, path.join(dir, `${name}.rb`));
      const r = brew(['install', kind === 'cask' ? '--cask' : '--formula', `${TAP}/${name}`]);
      fs.rmSync(path.join(dir, `${name}.rb`), { force: true });
      if (r.code !== 0) {
        console.log(`  ${name}: the previous release (${old.was}) did not install, trying the next candidate\n${tail(r.out + r.err, 1200)}`);
        continue;
      }
      console.log(`  ${name}: previous release in place (${old.was})`);
      return old;
    } catch (e) {
      console.log(`  ${name}: ${(e as Error).message}, trying the next candidate`);
    }
  }
  return null;
}

async function main() {
  if (process.platform !== 'darwin') throw new Error('Run this on a Mac');
  // The environment MendKit has when opened from the Finder: a short PATH plus the folders it adds itself,
  // no Homebrew settings, and its password dialog as sudo's askpass hook.
  for (const k of Object.keys(process.env)) if (/^HOMEBREW_/.test(k)) delete process.env[k];
  process.env.PATH = withToolPaths('/usr/bin:/bin:/usr/sbin:/sbin');
  const askpass = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mk-askpass-')), 'askpass.sh');
  fs.writeFileSync(askpass, MAC_ASKPASS_SCRIPT, { mode: 0o700 });
  process.env.SUDO_ASKPASS = askpass;
  const syntax = sh('/bin/sh', ['-n', askpass]);
  if (syntax.code !== 0) fail(`the password dialog script does not parse: ${syntax.err}`);

  console.log(`System: macOS ${sh('sw_vers', ['-productVersion']).out.trim()} ${os.arch()}, ${sh('brew', ['--version']).out.trim().split('\n')[0] || 'no Homebrew'}`);
  const cat = loadCatalog(defs, 'darwin');
  if (cat.manager !== 'brew') return fail('Homebrew was not found from the PATH MendKit uses when opened from the Finder');
  const eng = new Engine(cat, fs.mkdtempSync(path.join(os.tmpdir(), 'mk-mac-')), () => spawn('/usr/bin/sudo', ['-A', '--', '/bin/sh', '-s'], { stdio: 'pipe', env: process.env }));
  const out = recordOutput(eng);
  const opts = { elevated: false };
  const all = JSON.parse(fs.readFileSync(path.join(defs, 'commands.darwin.json'), 'utf8')) as CommandDef[];

  // 1. Every read-only command.
  section('Read-only commands');
  const cloud = 'GitHub\'s machines are not allowed to send ping';
  const allowed: Record<string, Allowed> = {
    'ping-internet': { status: ['failed'], why: cloud },
    'ping-router': { status: ['failed'], why: cloud },
    'speed-test': SPEED_SERVER_ALLOWED,
    'printer-list': { status: ['failed'], why: 'no printer is set up here' },
    'security-status': { level: ['problem'], why: 'GitHub\'s Macs have System Integrity Protection turned off' },
  };
  const ro = all.filter((c) => c.readOnly && cat.commands.has(c.id)).map((c) => c.id);
  await runIds(eng, out, 'Read-only checks', ro, opts, allowed);
  console.log(`  ${ro.length} run`);

  // 2. The Updates screen: Check for each row.
  section('Updates screen: Check');
  const has = (id: string) => cat.commands.has(id);
  const rows = updateCategoriesFor('darwin', has);
  for (const want of ['macos', 'apps']) if (!rows.some((r) => r.id === want)) fail(`the Updates screen has no "${want}" row`);
  const appsRow = rows.find((r) => r.id === 'apps');
  if (appsRow) await runIds(eng, out, `Check ${appsRow.name}`, updateSteps(appsRow, 'check', has), opts);

  // 3. Every catalog tool still exists in Homebrew and can be installed.
  section('Catalog tools in Homebrew');
  let bad = 0;
  for (const t of cat.tools) {
    const pkg = t.packages.brew!;
    const cask = pkg.startsWith('cask:');
    const r = brew(['info', '--json=v2', cask ? '--cask' : '--formula', cask ? pkg.slice(5) : pkg]);
    let d: { disabled?: boolean; deprecated?: boolean; disable_reason?: string; deprecation_reason?: string; disable_date?: string } | undefined;
    try {
      const j = JSON.parse(r.out);
      d = (cask ? j.casks : j.formulae)?.[0];
    } catch {
      /* reported below */
    }
    if (r.code !== 0 || !d) {
      bad++;
      fail(`${t.id}: Homebrew has no ${pkg}: ${tail(r.err, 300)}`);
    } else if (d.disabled) {
      bad++;
      fail(`${t.id}: Homebrew has disabled ${pkg} (${d.disable_reason ?? 'no reason given'}), so Install fails`);
    } else if (d.deprecated) console.log(`::warning::${t.id}: Homebrew has deprecated ${pkg} (${d.deprecation_reason ?? 'no reason given'}${d.disable_date ? `, to be disabled ${d.disable_date}` : ''})`);
  }
  console.log(`  ${cat.tools.length - bad} of ${cat.tools.length} can be installed`);
  // The apps Reinstall apps and the setup profiles install through Homebrew.
  const apps = loadApps(defs).filter((a) => a.brew);
  const noApp: string[] = [];
  for (const a of apps) {
    const cask = a.brew!.startsWith('cask:');
    const r = brew(['info', '--json=v2', cask ? '--cask' : '--formula', cask ? a.brew!.slice(5) : a.brew!]);
    let d: { disabled?: boolean } | undefined;
    try {
      const j = JSON.parse(r.out);
      d = (cask ? j.casks : j.formulae)?.[0];
    } catch {
      /* counted below */
    }
    if (r.code !== 0 || !d || d.disabled) noApp.push(`${a.id} (${a.brew}${d?.disabled ? ', disabled' : ''})`);
  }
  console.log(`  apps: ${apps.length - noApp.length} of ${apps.length} can be installed`);
  if (noApp.length) fail(`Homebrew cannot install these apps: ${noApp.join(', ')}`);

  // Programs (Migrate): the installed apps sorted, and learn mode's changed-files watch.
  await programsReal(path.join(__dirname, '..', '..'), { change: mayInstall });
  // Drives and USB kits: ddrescue from a disk image, and the install USB written to a disk image (drives-usb).
  await drivesReal(path.join(__dirname, '..', '..'), { change: mayInstall });
  if (!mayInstall) return console.log('\nRead-only parts done. Run with --install on a test Mac for the install and update checks.');

  // 4. Install and remove a formula and an app through Homebrew, as the Tools screen does.
  section('Install and remove tools');
  const isInstalled = (t: ToolDef) => {
    const c = toolCheckCommand(t, 'brew');
    return sh(c[0], c.slice(1)).code === 0;
  };
  const free = (ids: string[]) => ids.map((id) => cat.tools.find((t) => t.id === id)).find((t): t is ToolDef => !!t && !isInstalled(t));
  for (const t of [free(['ncdu', 'iperf3', 'mtr']), free(['stats', 'grandperspective', 'appcleaner'])]) {
    if (!t) {
      fail('no test tool is available that is not already installed');
      continue;
    }
    checkSteps(`Install ${t.name}`, await eng.runTool(t.id, 'install', opts), out);
    if (!isInstalled(t)) fail(`${t.name} is not installed after Install`);
    const lists = installedListCommands('brew').map((c) => sh(c[0], c.slice(1)).out);
    if (!installedTools(cat.tools, 'brew', lists).includes(t.id)) fail(`the Tools screen would not show ${t.name} as installed`);
    checkSteps(`Remove ${t.name}`, await eng.runTool(t.id, 'remove', opts), out);
    if (isInstalled(t)) fail(`${t.name} is still installed after Remove`);
  }

  // 5. App updates the way a technician picks them.
  section('App updates: previous releases are listed, and only the chosen one is updated');
  brew(['untap', '--force', TAP]);
  const tapped = brew(['tap-new', '--no-git', TAP]);
  const repo = brew(['--repository', TAP]).out.trim();
  if (tapped.code !== 0 || !repo) return fail(`could not make a test tap: ${tail(tapped.out + tapped.err, 600)}`);
  // An app from MendKit's own catalog first; the others are small apps that do not update themselves
  // (Homebrew leaves self-updating apps off its list, so they would never be shown).
  const cask = await installOld('cask', ['rustdesk', 'knockknock', 'hiddenbar', 'lulu'], repo);
  // An app whose installer is a .pkg: Homebrew runs it through sudo, where the password hook comes in.
  const pkg = await installOld('cask', ['git-credential-manager', 'powershell', 'zulu'], repo);
  const formula = await installOld('formula', ['htop', 'iperf3', 'mtr', 'btop'], repo);
  const un = brew(['untap', '--force', TAP]);
  if (un.code !== 0) fail(`could not remove the test tap: ${tail(un.out + un.err, 400)}`);
  // An app's install record names the tap it came from. A real old copy names Homebrew's own tap, so the
  // record is made to say the same; Homebrew then measures the copy against its normal catalog.
  const caskroom = brew(['--caskroom']).out.trim();
  for (const o of [cask, pkg]) {
    const receipt = o ? path.join(caskroom, o.name, '.metadata', 'INSTALL_RECEIPT.json') : '';
    if (!receipt || !fs.existsSync(receipt)) continue;
    const j = JSON.parse(fs.readFileSync(receipt, 'utf8'));
    if (j?.source?.tap === TAP) {
      j.source.tap = 'homebrew/cask';
      fs.writeFileSync(receipt, JSON.stringify(j));
    }
  }
  if (!cask) fail('no app (cask) could be put back to its previous release');
  if (!pkg) fail('no .pkg app could be put back to its previous release');
  if (!formula) fail('no formula could be put back to its previous release');

  // What the app does for "Check for app updates": brew update, then brew outdated --json=v2.
  const listNow = (): AppUpdate[] => {
    const r = sh('brew', ['outdated', '--json=v2']);
    const l = parseBrewOutdated(r.out);
    if (r.code !== 0 || (!l.length && !/"formulae"/.test(r.out))) fail(`brew outdated --json=v2 could not be read: ${tail(r.out + r.err, 600)}`);
    return l;
  };
  sh('brew', ['update']);
  const list = listNow();
  console.log(`  ${list.length} updates listed: ${list.map((u) => `${u.id} ${u.current} -> ${u.available}`).join(', ')}`);
  const find = (o: Old | null, l: AppUpdate[]) => (o ? l.find((u) => u.id === `${o.kind}:${o.name}`) : undefined);
  for (const o of [cask, pkg, formula]) {
    if (!o) continue;
    const u = find(o, list);
    if (!u) {
      fail(`the previous release of ${o.name} is not on the update list`);
      const kind = o.kind === 'cask' ? '--cask' : '--formula';
      console.log(tail(`${brew(['outdated', kind, '--greedy', '--verbose']).out}\n${brew(['list', kind, '--versions', o.name]).out}\n${brew(['info', kind, o.name]).out}`, 2500));
      if (o.kind === 'cask') console.log(tail(sh('sh', ['-c', `cat "${caskroom}/${o.name}/.metadata/INSTALL_RECEIPT.json"; ls -R "${caskroom}/${o.name}" | head -30`]).out, 2500));
    }
    else if (!u.current || !u.available || u.current === u.available) fail(`${o.name} is listed without proper versions: ${JSON.stringify(u)}`);
  }
  const versions = (o: Old) => brew(['list', o.kind === 'cask' ? '--cask' : '--formula', '--versions', o.name]).out.trim();

  // From here on, sudo asks for a password as it does on a customer's Mac (on GitHub's machines only).
  section('Password dialog: sudo asks for the password, as on a customer\'s Mac');
  const pwm = passwordMode();
  if (typeof pwm === 'string') {
    if (process.env.GITHUB_ACTIONS === 'true') fail(`the password dialog could not be tested: ${pwm}`);
    else console.log(`  not tested: ${pwm}`);
  }
  const pw = typeof pwm === 'string' ? null : pwm;
  const mendkitAskpass = process.env.SUDO_ASKPASS;
  if (pw) process.env.SUDO_ASKPASS = pw.askpass;
  try {
    // Cancel in the dialog while a .pkg app updates: the update must stop at once, say why, and leave the
    // old copy installed (Homebrew removes the old copy before installing the new one).
    const pu = pkg ? find(pkg, list) : undefined;
    if (pw && pkg && pu) {
      section(`Update ${pkg.name} and press Cancel in the password dialog`);
      const had = receipts(pkg.name);
      const was = versions(pkg);
      sh('/usr/bin/sudo', ['-K']);
      pw.cancel(true);
      const n0 = pw.asked();
      const t0 = Date.now();
      const s = await eng.runSteps('update-cancelled', `Update ${pkg.name}`, 'command', appUpdateCommands('darwin', [pu]), opts);
      pw.cancel(false);
      const secs = Math.round((Date.now() - t0) / 1000);
      const st = s.steps[0];
      const text = out.get(`app-update-cask:${pkg.name}`) ?? '';
      console.log(`  ${st?.status} ${st?.friendly.level} ${secs}s, asked ${pw.asked() - n0} time(s): ${st?.friendly.message}`);
      if (pw.asked() === n0) fail(`the ${pkg.name} update never asked for the password:\n${tail(text, 1500)}`);
      if (!st || st.status === 'ok') fail(`the ${pkg.name} update reported success although the password was not given`);
      if (secs > 300) fail(`the ${pkg.name} update took ${secs}s to stop after Cancel`);
      if (!/password/i.test(st?.friendly.message ?? '')) fail(`after Cancel the result does not say the password was not entered: "${st?.friendly.message}"\n${tail(text, 1500)}`);
      if (versions(pkg) !== was) fail(`after Cancel ${pkg.name} changed from "${was}" to "${versions(pkg)}"`);
      const left = receipts(pkg.name);
      if (!had.length) console.log(`  ::warning::${pkg.name} lists no installer receipts, so only its version was compared`);
      if (had.some((id) => !left.includes(id))) fail(`after Cancel ${pkg.name}'s installer receipts are gone (${had.join(', ')}; now ${left.join(', ') || 'none'}): the old copy was removed`);
      if (!find(pkg, listNow())) fail(`after Cancel ${pkg.name} is no longer on the update list`);
      else console.log(`  ${pkg.name} is still ${was}${had.length ? ` with its installer receipts (${had.join(', ')})` : ''}, and still on the update list`);
    }

    // One at a time: the chosen one must end up to date, the others exactly as they were.
    section('App updates: only the chosen one is updated');
    const order = [cask, pkg, formula].filter((o): o is Old => !!o && !!find(o, list));
    for (let i = 0; i < order.length; i++) {
      const o = order[i];
      const u = find(o, list)!;
      const others = order.slice(i + 1);
      const before = others.map(versions);
      sh('/usr/bin/sudo', ['-K']);
      const n0 = pw?.asked() ?? 0;
      const t0 = Date.now();
      const s = await runDefs(eng, out, `Update ${o.name}`, appUpdateCommands('darwin', [u]), opts);
      const asked = (pw?.asked() ?? 0) - n0;
      if (s.steps.length !== 1) fail(`choosing ${o.name} gave ${s.steps.length} steps`);
      const after = listNow();
      if (find(o, after)) fail(`${o.name} is still on the update list after its update (${versions(o)})`);
      else if (s.steps[0]?.status === 'ok') console.log(`  ${o.name} is now ${versions(o)} (${Math.round((Date.now() - t0) / 1000)}s${pw ? `, password asked ${asked} time(s)` : ''})`);
      if (!new RegExp(`\\b${u.available.split(/[,_]/)[0].replace(/[.+]/g, '\\$&')}`).test(versions(o))) fail(`${o.name} should be at ${u.available} but Homebrew says: ${versions(o)}`);
      others.forEach((x, n) => {
        if (versions(x) !== before[n] || !find(x, after)) fail(`updating ${o.name} also changed ${x.name}: ${before[n]} became ${versions(x)}`);
      });
      if (others.length) console.log(`  not chosen, left alone: ${others.map(versions).join('; ')}`);
      if (o === pkg) {
        const text = out.get(`app-update-cask:${pkg.name}`) ?? '';
        if (!/installer|\.pkg/i.test(text)) fail(`the ${pkg.name} update did not run a .pkg installer, so the password hook was not used:\n${tail(text, 1500)}`);
        else if (pw && !asked) fail(`the ${pkg.name} update ran its .pkg installer without asking for the password`);
        else console.log(`  ${pkg.name}: its .pkg installer ran through sudo${pw ? ', which asked for the password through the hook, and finished' : ' with the hook set (sudo asked for no password here)'}`);
      }
    }

    // MendKit's own administrator steps: one root shell per run, opened through the password dialog.
    if (pw) {
      section('Administrator steps: the password dialog opens MendKit\'s root shell');
      sh('/usr/bin/sudo', ['-K']);
      let n0 = pw.asked();
      await runIds(eng, out, 'An administrator step, password typed', ['profiles-list'], opts);
      if (pw.asked() === n0) fail('the administrator step did not ask for the password');
      sh('/usr/bin/sudo', ['-K']);
      pw.cancel(true);
      n0 = pw.asked();
      const t0 = Date.now();
      const s = await eng.runCommands('admin-cancelled', 'An administrator step, password cancelled', ['profiles-list'], opts);
      pw.cancel(false);
      const st = s.steps[0];
      const secs = Math.round((Date.now() - t0) / 1000);
      console.log(`  Cancel: ${st?.status} ${st?.friendly.level} ${secs}s, asked ${pw.asked() - n0} time(s): ${st?.friendly.message}`);
      if (pw.asked() === n0) fail('the administrator step did not ask for the password');
      if (st?.status !== 'needs-admin') fail(`after Cancel the administrator step gave ${st?.status}, expected it to be skipped`);
      if (secs > 60) fail(`after Cancel the administrator step took ${secs}s to give up`);
    }
  } finally {
    pw?.restore();
    process.env.SUDO_ASKPASS = mendkitAskpass;
  }

  // A name that was never on the list must be refused before anything runs.
  if (appUpdateCommands('darwin', [{ id: 'formula:htop; rm -rf ~', name: 'x', current: '1', available: '2' }]).length) fail('an unsafe app id was turned into a command');

  // Hijacked settings and drive encryption, with the proxy, DNS and hosts fixes run for real through sudo.
  await features2Real({ root: path.join(__dirname, '..', '..'), elevated: false, privileged: sudoShell('/usr/bin/sudo'), change: !!process.env.CI });
  // Before and after, the hand-back checks and Check a copy, read and compared on this Mac.
  await jobsReal({ root: path.join(__dirname, '..', '..') });
  await migrateReal({ root: path.join(__dirname, '..', '..'), elevated: false, privileged: sudoShell('/usr/bin/sudo'), change: !!process.env.CI });
  await infoReal(path.join(__dirname, '..', '..'), 'darwin');
  // [bench-shop] Burn-in, memory test, job queue and health check-in, as far as a CI machine allows.
  await benchShopReal({ root: path.join(__dirname, '..', '..'), elevated: false });
  // agent/security-tools: virus removal, sign-in help, network tools and the uninstaller.
  await securityReal({ root: path.join(__dirname, '..', '..'), elevated: false, change: !!process.env.CI });
}
main().catch((e) => fail(String(e?.stack ?? e)));
