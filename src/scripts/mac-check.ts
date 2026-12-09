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
import { loadCatalog, withToolPaths } from '../engine/catalog';
import { AppUpdate, appUpdateCommands, MAC_ASKPASS_SCRIPT, parseBrewOutdated, updateCategoriesFor, updateSteps } from '../engine/appupdates';
import { Engine, installedListCommands, installedTools, toolCheckCommand } from '../engine/runner';
import { CommandDef, ToolDef } from '../engine/types';
import { Allowed, checkSteps, fail, recordOutput, runDefs, runIds, section, sh, SPEED_SERVER_ALLOWED, tail } from './real-lib';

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

  // One at a time: the chosen one must end up to date, the others exactly as they were.
  const order = [cask, pkg, formula].filter((o): o is Old => !!o && !!find(o, list));
  for (let i = 0; i < order.length; i++) {
    const o = order[i];
    const u = find(o, list)!;
    const others = order.slice(i + 1);
    const before = others.map(versions);
    const t0 = Date.now();
    const s = await runDefs(eng, out, `Update ${o.name}`, appUpdateCommands('darwin', [u]), opts);
    if (s.steps.length !== 1) fail(`choosing ${o.name} gave ${s.steps.length} steps`);
    const after = listNow();
    if (find(o, after)) fail(`${o.name} is still on the update list after its update (${versions(o)})`);
    else if (s.steps[0]?.status === 'ok') console.log(`  ${o.name} is now ${versions(o)} (${Math.round((Date.now() - t0) / 1000)}s)`);
    if (!new RegExp(`\\b${u.available.split(/[,_]/)[0].replace(/[.+]/g, '\\$&')}`).test(versions(o))) fail(`${o.name} should be at ${u.available} but Homebrew says: ${versions(o)}`);
    others.forEach((x, n) => {
      if (versions(x) !== before[n] || !find(x, after)) fail(`updating ${o.name} also changed ${x.name}: ${before[n]} became ${versions(x)}`);
    });
    if (others.length) console.log(`  not chosen, left alone: ${others.map(versions).join('; ')}`);
  }
  if (pkg && find(pkg, list)) {
    const text = out.get(`app-update-cask:${pkg.name}`) ?? '';
    if (!/installer|\.pkg/i.test(text)) fail(`the ${pkg.name} update did not run a .pkg installer, so the password hook was not exercised:\n${tail(text, 1500)}`);
    else console.log(`  ${pkg.name}: its .pkg installer ran through sudo with MendKit's password hook set, and finished`);
  }
  // A name that was never on the list must be refused before anything runs.
  if (appUpdateCommands('darwin', [{ id: 'formula:htop; rm -rf ~', name: 'x', current: '1', available: '2' }]).length) fail('an unsafe app id was turned into a command');
}
main().catch((e) => fail(String(e?.stack ?? e)));
