/**
 * Run on Windows (the CI runs it on GitHub's Windows machines).
 * Parses every PowerShell script MendKit carries, in the command list and inside the app's code,
 * with PowerShell's own parser, then runs the read-only Windows commands and checks their results map
 * to plain language. Usage: node dist/scripts/windows-check.js
 */
import { execFile, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog } from '../engine/catalog';
import { Engine, friendlyFor } from '../engine/runner';
import { REMOTE_ACT_SCRIPT, runRemoteAct, UNINSTALL_NOTES } from '../engine/remote';
import { CommandDef } from '../engine/types';
import { winSpaceCategories } from '../engine/wintools';
import { forcesFromRegistry, policyConcerns, regRemoveArgs } from '../engine/browsers';
import { upgradePlan } from '../engine/upgrade';
import { publisherDownload, newestLink } from '../engine/publisher';
import { offlineInstallCommand } from '../engine/offline';
import { grantAccessCommand, grantRecord, lockedFolders, revokeAccessCommand } from '../engine/olddrive';
import { selfTempFolder, startupToggle } from '../engine/wintools';
import { windowsElevated } from '../main/system';
import { runSafetyChecks } from './safety-check';
import { backdate } from './bug-hunt-tests';
import { features2Real } from './features2-real';
import { jobsReal } from './jobs-real';
import { benchShopReal } from './benchshop-real'; // [bench-shop]
import { winsuiteReal } from './winsuite-real';
import { migrateReal } from './migrate-real';
import { programsReal } from './programs-real';
import { drivesReal } from './drives-real'; // drives-usb
import { securityReal } from './security-real'; // agent/security-tools

const root = path.join(__dirname, '..', '..');
const defs = path.join(root, 'definitions');
const fail = (m: string) => {
  console.error(`FAIL: ${m}`);
  process.exitCode = 1;
};

/** PowerShell's parser reports syntax errors without running anything. */
function parse(name: string, script: string): void {
  const file = path.join(os.tmpdir(), `mk-ps-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
  fs.writeFileSync(file, script, 'utf8');
  const check = `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }; exit 1 }`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { encoding: 'utf8' });
  fs.rmSync(file, { force: true });
  if (r.status !== 0) fail(`${name}: ${(r.stdout || r.stderr).trim()}`);
}

/** Scripts written as template strings in the TypeScript sources; ${...} parts become a placeholder string. */
function embeddedScripts(): { name: string; script: string }[] {
  const out: { name: string; script: string }[] = [];
  const dir = path.join(root, 'src', 'main');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
    const src = fs.readFileSync(path.join(dir, f), 'utf8');
    const re = /(?:powershellScript\(|const [A-Z_]+ = )`([\s\S]*?)`[,;)]/g;
    let m: RegExpExecArray | null;
    let n = 0;
    while ((m = re.exec(src))) {
      if (!/\$\w|Get-|ConvertTo-Json|Write-Output/.test(m[1])) continue;
      // Undo template-literal escaping and stand in for interpolations.
      // \${...} is PowerShell's own ${...} syntax; plain ${...} is a TypeScript value, stood in for by 0.
      const script = m[1]
        .replace(/\\\$\{/g, '\u0000')
        .replace(/\$\{[^}]*\}/g, '0')
        .replace(/\u0000/g, '${')
        .replace(/\\`/g, '`')
        .replace(/\\\$/g, '$')
        .replace(/\\\\/g, '\\');
      out.push({ name: `${f} script ${++n}`, script });
    }
    // One-line scripts in plain quotes: powershellScript("...") and powershellJson('...').
    const q = /powershell(?:Script|Json)\((["'])((?:\\.|(?!\1).)*)\1/g;
    while ((m = q.exec(src))) out.push({ name: `${f} script ${++n}`, script: m[2].replace(/\\(["'\\])/g, '$1') });
  }
  return out;
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Run this on Windows');
  const cmds = JSON.parse(fs.readFileSync(path.join(defs, 'commands.win32.json'), 'utf8')) as CommandDef[];
  let parsed = 0;
  for (const c of cmds) {
    if (!/powershell/i.test(c.exec)) continue;
    const i = c.args.findIndex((a) => /^-Command$/i.test(a));
    if (i < 0) continue;
    parse(`command ${c.id}`, c.args.slice(i + 1).join(' '));
    parsed++;
  }
  for (const e of embeddedScripts()) {
    parse(e.name, e.script);
    parsed++;
  }
  const psDir = path.join(defs, 'scripts');
  for (const f of fs.existsSync(psDir) ? fs.readdirSync(psDir).filter((n) => n.endsWith('.ps1')) : []) {
    parse(`definitions/scripts/${f}`, fs.readFileSync(path.join(psDir, f), 'utf8'));
    parsed++;
  }
  // Cleanup commands built in code (Free up space).
  for (const c of winSpaceCategories({ local: process.env.LOCALAPPDATA ?? '', temp: process.env.TEMP ?? '' })) {
    const st = c.step as CommandDef | null;
    if (st && 'exec' in st && /powershell/i.test(st.exec)) {
      parse(`free up space: ${c.id}`, st.args[st.args.indexOf('-Command') + 1]);
      parsed++;
    }
  }
  console.log(`PowerShell: ${parsed} scripts parsed`);

  // Read-only scripts run for real and must print the JSON MendKit expects.
  const space = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(psDir, 'windows-space.ps1')], { encoding: 'utf8', timeout: 600000 });
  try {
    const r = JSON.parse(space.stdout.trim() || 'null');
    const ids = winSpaceCategories({ local: '', temp: '' }).map((c) => c.id).filter((id) => id !== 'component');
    const missing = ids.filter((id) => !(id in (r?.sizes ?? {})));
    if (missing.length || !(Number(r.total) > 0)) throw new Error(`sizes missing for ${missing.join(', ')}`);
    console.log(`free up space: measured ${ids.length} categories, ${Object.entries(r.sizes).map(([k, v]) => `${k} ${Math.round(Number(v) / 1048576)} MB`).join(', ')}`);
  } catch (e) {
    fail(`windows-space.ps1 output: ${(e as Error).message}: ${space.stdout.slice(0, 300)} ${space.stderr.slice(0, 300)}`);
  }
  const startup = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(psDir, 'windows-startup.ps1')], { encoding: 'utf8', timeout: 180000 });
  try {
    const items = JSON.parse(startup.stdout.trim() || 'null');
    if (!Array.isArray(items)) throw new Error('not a list');
    const kinds = [...new Set(items.map((i: any) => i.kind))];
    if (items.some((i: any) => !i.kind || !('enabled' in i) || !i.name)) throw new Error('an item lacks kind, name or enabled');
    console.log(`startup items: ${items.length} found (${kinds.join(', ')})`);
  } catch (e) {
    fail(`windows-startup.ps1 output: ${(e as Error).message}: ${startup.stdout.slice(0, 300)} ${startup.stderr.slice(0, 300)}`);
  }

  // Names with accents and symbols: a startup item called "Zoë’s Müsic ★" must come back from the script
  // letter for letter, or turning it off writes to a value that does not exist and changes nothing.
  try {
    const name = 'MendKit t\u00e9st Zo\u00eb\u2019s M\u00fcsic \u2605';
    const run = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
    const approved = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
    spawnSync('reg.exe', ['add', run, '/v', name, '/t', 'REG_SZ', '/d', '"C:\\Windows\\System32\\cmd.exe" /c exit', '/f']);
    const list = () => JSON.parse(spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(psDir, 'windows-startup.ps1')], { encoding: 'utf8', timeout: 180000 }).stdout.trim() || '[]') as any[];
    try {
      const names = list().filter((i) => i.kind === 'run').map((i) => String(i.name));
      const item = list().find((i) => i.kind === 'run' && i.name === name);
      if (!item) throw new Error(`the name came back changed: ${JSON.stringify(names.filter((n) => /MendKit/.test(n)))}`);
      if (item.enabled !== true) throw new Error('a new startup item should read as on');
      const off = startupToggle({ ...item, id: 'w0' }, false);
      const r = spawnSync(off.exec, off.args, { encoding: 'utf8' });
      const after = list().find((i) => i.kind === 'run' && i.name === name);
      if (r.status !== 0 || !after || after.enabled !== false) throw new Error(`turning it off did not take: ${r.stdout} ${r.stderr} ${JSON.stringify(after)}`);
      console.log(`startup items: "${name}" read letter for letter and turned off`);
    } finally {
      spawnSync('reg.exe', ['delete', run, '/v', name, '/f']);
      spawnSync('reg.exe', ['delete', approved, '/v', name, '/f']);
    }
  } catch (e) {
    fail(`startup item with accents: ${(e as Error).message}`);
  }

  // Administrator rights: MendKit's answer matches Windows' own, with the Server service running and stopped.
  // (`net session`, the first test, depends on that service on some Windows versions; the integrity level,
  // the second test, depends on nothing.)
  try {
    const admin = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"], { encoding: 'utf8' }).stdout.trim() === 'True';
    if (windowsElevated() !== admin) throw new Error(`MendKit says ${windowsElevated()}, Windows says ${admin}`);
    if (admin) {
      const stop = spawnSync('net.exe', ['stop', 'LanmanServer', '/y'], { encoding: 'utf8', timeout: 120000 });
      const state = /STATE\s*:\s*\d+\s+(\w+)/.exec(spawnSync('sc.exe', ['query', 'LanmanServer'], { encoding: 'utf8' }).stdout)?.[1] ?? 'unknown';
      const ns = spawnSync('net.exe', ['session'], { encoding: 'utf8' });
      const seen = windowsElevated();
      spawnSync('net.exe', ['start', 'LanmanServer'], { encoding: 'utf8', timeout: 120000 });
      if (!seen) throw new Error('with the Server service stopped, an administrator was taken for a standard user');
      console.log(`administrator check: right with the Server service running, and with it ${state} (net stop exit ${stop.status}; net session exit ${ns.status}${ns.status ? `: ${String(ns.stderr).trim().split(/\r?\n/)[0]}` : ''})`);
    } else console.log('administrator check: matches Windows (not elevated here)');
  } catch (e) {
    fail(`administrator check: ${(e as Error).message}`);
  }

  // DISM answers in English whatever language Windows is in, because MendKit reads "repairable" from its
  // answer: in any other language damaged system files used to be reported as "No damage is recorded".
  try {
    const d = loadCatalog(defs, 'win32').commands.get('dism-check')!;
    if (!d.args.includes('/English')) throw new Error('dism-check does not ask for English');
    const r = spawnSync(d.exec, d.args, { encoding: 'utf8', timeout: 600000 });
    if (r.status !== 0 || !/No component store corruption detected|repairable/i.test(r.stdout)) throw new Error(`exit ${r.status}: ${r.stdout.slice(-400)} ${r.stderr.slice(-200)}`);
    console.log(`DISM quick check with /English: ${/repairable/i.test(r.stdout) ? 'repairable damage' : 'no damage'} reported in English`);
  } catch (e) {
    fail(`DISM in English: ${(e as Error).message}`);
  }

  // The temp clean-up step leaves the folder a portable MendKit unpacked itself into, and clears the rest.
  try {
    const cat0 = loadCatalog(defs, 'win32');
    const script = cat0.commands.get('temp-cleanup')!.args.slice(-1)[0];
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-temp-'));
    const self = path.join(scratch, '2abcXYZ portable');
    fs.mkdirSync(path.join(self, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(self, 'resources', 'windows-startup.ps1'), 'script');
    fs.mkdirSync(path.join(scratch, 'junk'));
    fs.writeFileSync(path.join(scratch, 'junk', 'a.tmp'), 'x');
    // The same script, pointed at a scratch folder instead of the real temp folders.
    const target = '$env:TEMP, "$env:SystemRoot\\Temp"';
    if (!script.includes(target)) throw new Error('the clean-up script changed; update this check');
    const scoped = script.replace(target, '$env:MK_SCRATCH');
    // The folder to keep is found even when the temp folder comes in its short form (C:\Users\RUNNER~1\..., as
    // on this machine) and the program's own path in the long form.
    const short = scratch;
    fs.writeFileSync(path.join(self, 'MendKit.exe'), '');
    const exe = path.join(fs.realpathSync.native(self), 'MendKit.exe');
    const found = selfTempFolder(exe, short);
    // Temporary files from the last day are always kept, so everything here is made two days old: only the portable folder rule can save it.
    backdate(scratch, 2);
    if (path.basename(found) !== path.basename(self)) throw new Error(`portable folder not found from ${exe} with temp ${short}: "${found}"`);
    const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', scoped], { encoding: 'utf8', env: { ...process.env, MK_SCRATCH: short, MENDKIT_KEEP: found } });
    if (!fs.existsSync(path.join(self, 'resources', 'windows-startup.ps1')) || fs.existsSync(path.join(scratch, 'junk'))) throw new Error(`kept ${fs.existsSync(self)}, junk left ${fs.existsSync(path.join(scratch, 'junk'))}, temp given as ${short}, keep ${found}: ${r.stdout} ${r.stderr}`);
    // The same from the Free up space screen's own step.
    fs.mkdirSync(path.join(scratch, 'junk2'));
    backdate(path.join(scratch, 'junk2'), 2);
    await (winSpaceCategories({ local: '', temp: short, keep: found }).find((c) => c.id === 'user-temp')!.step as any).action(() => undefined);
    if (!fs.existsSync(exe) || fs.existsSync(path.join(scratch, 'junk2'))) throw new Error(`Free up space: kept ${fs.existsSync(exe)}, junk left ${fs.existsSync(path.join(scratch, 'junk2'))}`);
    const all = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', scoped], { encoding: 'utf8', env: { ...process.env, MK_SCRATCH: scratch, MENDKIT_KEEP: '' } });
    if (fs.readdirSync(scratch).length) throw new Error(`with nothing to keep the folder was not emptied: ${all.stdout} ${all.stderr}`);
    console.log(`temp clean-up: a portable copy in the temp folder is kept, everything else is cleared (temp folder given as ${short}, program at ${exe})`);
  } catch (e) {
    fail(`temp clean-up: ${(e as Error).message}`);
  }

  // Browser cleanup: a made-up adware policy in this account's registry is found, read and removed.
  try {
    const key = 'HKCU\\SOFTWARE\\Policies\\Google\\Chrome';
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    spawnSync('reg.exe', ['add', key, '/v', 'HomepageLocation', '/t', 'REG_SZ', '/d', 'http://search.example/', '/f']);
    spawnSync('reg.exe', ['add', `${key}\\ExtensionInstallForcelist`, '/v', '1', '/t', 'REG_SZ', '/d', `${id};https://clients2.google.com/service/update2/crx`, '/f']);
    const pol = spawnSync('reg.exe', ['query', 'HKCU\\SOFTWARE\\Policies', '/s'], { encoding: 'utf8' }).stdout;
    const found = forcesFromRegistry('HKCU', pol, '').find((f) => f.browser === 'Google Chrome');
    if (!found || !found.extensionIds.includes(id) || policyConcerns(found.settings).length < 2) throw new Error(`policy not read: ${JSON.stringify(found)} ${pol.slice(0, 400)}`);
    const saveAs = path.join(os.tmpdir(), 'mk-policy.reg');
    const rm = spawnSync('powershell.exe', regRemoveArgs(found.location, saveAs), { encoding: 'utf8' });
    const left = spawnSync('reg.exe', ['query', key], { encoding: 'utf8' });
    if (rm.status !== 0 || left.status === 0 || !fs.existsSync(saveAs)) throw new Error(`policy not removed: ${rm.stdout} ${rm.stderr}`);
    console.log(`browser cleanup: found ${found.settings.length} policy settings, removed them and saved ${fs.statSync(saveAs).size} bytes`);
  } catch (e) {
    fail(`browser policy: ${(e as Error).message}`);
  }

  // Windows 11 upgrade readiness reads real values (the runner is Windows Server, so the plan says "already").
  const up = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(psDir, 'windows-upgrade.ps1')], { encoding: 'utf8', timeout: 180000 });
  try {
    const f = JSON.parse(up.stdout.trim());
    for (const k of ['admin', 'product', 'build', 'cpu', 'ramGb', 'firmware', 'partitionStyle', 'diskGb', 'freeGb', 'verdicts']) if (!(k in f)) throw new Error(`missing ${k}`);
    if (!(f.build > 0) || !f.cpu || !(f.ramGb > 0) || !(f.diskGb > 0)) throw new Error('empty values');
    const plan = upgradePlan({ ...f, build: 19045, verdicts: [].concat(f.verdicts ?? []) });
    console.log(`windows 11 readiness: ${f.product} ${f.build}, ${f.cpu}, TPM ${f.tpm?.version ?? 'unknown'}, Secure Boot ${f.secureBoot}, firmware ${f.firmware}, ${f.partitionStyle}, ${f.freeGb} GB free. As Windows 10: ${plan.state}: ${plan.checks.map((c) => `${c.id} ${c.level}`).join(', ')}`);
  } catch (e) {
    fail(`windows-upgrade.ps1 output: ${(e as Error).message}: ${up.stdout.slice(0, 400)} ${up.stderr.slice(0, 400)}`);
  }

  // Phone helper: with no phone plugged in, the list is empty but must still be valid JSON.
  const phones = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(psDir, 'windows-phone.ps1'), '-List'], { encoding: 'utf8', timeout: 180000 });
  try {
    const j = JSON.parse(phones.stdout.trim() || 'null');
    if (!Array.isArray(j)) throw new Error('not a list');
    console.log(`phones: ${j.length} found`);
  } catch (e) {
    fail(`windows-phone.ps1 -List output: ${(e as Error).message}: ${phones.stdout.slice(0, 300)} ${phones.stderr.slice(0, 300)}`);
  }

  // Old drive: a profile only its old owner may open is locked, and MendKit's command opens it.
  try {
    const home = path.join(os.tmpdir(), 'mk-old', 'Users', 'Ann');
    fs.mkdirSync(path.join(home, 'Documents'), { recursive: true });
    fs.writeFileSync(path.join(home, 'Documents', 'letter.txt'), 'hello');
    spawnSync('icacls.exe', [home, '/inheritance:r', '/grant:r', 'SYSTEM:(OI)(CI)F', '/T', '/C', '/Q']);
    spawnSync('icacls.exe', [home, '/setowner', 'SYSTEM', '/T', '/C', '/Q']);
    const prof = { name: 'Ann', home, platform: 'win32' as const, systemRoot: path.dirname(path.dirname(home)) };
    const before = lockedFolders(prof);
    const sid = /"(S-1-[\d-]+)"/.exec(spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8' }).stdout)?.[1];
    const who = { user: os.userInfo().username, uid: 0, sid };
    const saved = path.join(os.tmpdir(), `mk-acl-${Date.now()}.txt`);
    const cmd = grantAccessCommand('win32', home, who, saved);
    const r = spawnSync(cmd.exec, cmd.args, { encoding: 'utf8', timeout: 300000 });
    const after = lockedFolders(prof);
    const text = fs.readFileSync(path.join(home, 'Documents', 'letter.txt'), 'utf8');
    if (!before.length || after.length || text !== 'hello' || !/ACCESS_GRANTED/.test(r.stdout)) throw new Error(`before ${before.length}, after ${after.length}: ${r.stdout.slice(-400)} ${r.stderr.slice(-300)}`);
    console.log(`old drive access: ${before.length} closed folder(s) opened`);
    // The permissions as they were are saved first, and the grant can be taken back.
    if (!/ACL_SAVED/.test(r.stdout) || !fs.existsSync(saved) || fs.statSync(saved).size === 0) throw new Error(`the old permissions were not saved first: ${r.stdout.slice(-300)}`);
    const acl = () => spawnSync('icacls.exe', [path.join(home, 'Documents')], { encoding: 'utf8' }).stdout;
    const granted = acl();
    const undo = revokeAccessCommand(grantRecord('win32', home, who, r.stdout, saved));
    const u = spawnSync(undo.exec, undo.args, { encoding: 'utf8', timeout: 300000 });
    const me = os.userInfo().username.toLowerCase();
    if (!/ACCESS_REMOVED/.test(u.stdout) || !granted.toLowerCase().includes(`\\${me}:`) || acl().toLowerCase().includes(`\\${me}:`)) throw new Error(`the permission was not taken back: before ${granted} after ${acl()} ${u.stdout.slice(-300)}`);
    // With the permission gone the folder is closed to this account again, as it was before MendKit touched it.
    if (!lockedFolders(prof).length) throw new Error('the folder is still open after the permission was taken back');
    console.log('old drive access: permissions saved first, and the grant taken back again (the folder is closed again)');
  } catch (e) {
    fail(`old drive access: ${(e as Error).message}`);
  }

  // Ping, Wi-Fi and the speed test read numbers, not translated text. Run for real against this machine and a
  // local test server that is slow, stalls or refuses, the way a customer's line can.
  try {
    const cat1 = loadCatalog(defs, 'win32');
    const script = (id: string) => cat1.commands.get(id)!.args.slice(-1)[0];
    const ps = (s: string) => new Promise<{ out: string; code: number | null }>((resolve) => {
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', s], { windowsHide: true, timeout: 300000 }, (err, stdout, stderr) => resolve({ out: `${stdout}${stderr}`, code: err ? ((err as any).code ?? 1) : 0 }));
    });
    const ping = await ps(script('ping-internet').replace("$target='1.1.1.1'", "$target='127.0.0.1'"));
    if (!/PING_LOSS: 0%/.test(ping.out) || !/PING_AVG_MS: \d+/.test(ping.out)) throw new Error(`ping of this machine: ${ping.out}`);
    const wifi = await ps(script('wifi-signal'));
    if (!/WIFI_SIGNAL: \d+|WIFI_API_UNAVAILABLE/.test(wifi.out) || /WIFI_API_ERROR/.test(wifi.out)) throw new Error(`the Wi-Fi API part did not run: ${wifi.out.slice(-600)}`);
    // This machine has no Wi-Fi: netsh fails, and the step must say so rather than "details were read".
    if (/WIFI_API_UNAVAILABLE/.test(wifi.out) && wifi.code === 0) throw new Error(`a computer without Wi-Fi is reported as fine: ${wifi.out.slice(-300)}`);
    console.log(`ping and Wi-Fi: ping read from .NET (${/PING_AVG_MS: \d+/.exec(ping.out)?.[0]}); Wi-Fi API: ${/WIFI_\w+: .*/.exec(wifi.out)?.[0]}`);

    const http = require('http');
    const server = http.createServer((req: any, res: any) => {
      res.on('error', () => undefined);
      if (req.url === '/error') return res.writeHead(429).end('slow down');
      res.writeHead(200, { 'Content-Length': 25000000 });
      if (req.url === '/fast') return res.end(Buffer.alloc(25000000));
      if (req.url === '/stall') return res.write(Buffer.alloc(100000));
      const t = setInterval(() => (res.destroyed ? clearInterval(t) : res.write(Buffer.alloc(65536))), 100); // about 5 Mbps
      req.on('close', () => clearInterval(t));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const speed = script('speed-test');
    const target = "$u='https://speed.cloudflare.com/__down?bytes=25000000'; $limit=90; $stall=15";
    if (!speed.includes(target)) throw new Error('the speed test script changed; update this check');
    const st = cat1.commands.get('speed-test')!;
    const run = async (url: string) => {
      const r = await ps(speed.replace(target, `$u='${url}'; $limit=6; $stall=3`));
      return { ...r, say: friendlyFor(st, r.code === 0 ? 'ok' : 'failed', r.out) };
    };
    try {
      const slow = await run(`http://127.0.0.1:${port}/slow`);
      if (slow.code !== 0 || slow.say.level !== 'attention' || !/Download speed is about [\d.]+ Mbps, which is slow: only \d+ MB of the 25 MB test file arrived in 6 seconds/.test(slow.say.message)) throw new Error(`slow line: ${slow.say.message} (${slow.out.trim()})`);
      const fast = await run(`http://127.0.0.1:${port}/fast`);
      if (fast.code !== 0 || fast.say.level !== 'info' || /slow/.test(fast.say.message)) throw new Error(`fast line: ${fast.say.message} (${fast.out.trim()})`);
      const stall = await run(`http://127.0.0.1:${port}/stall`);
      if (stall.code === 0 || !/stalled, twice/.test(stall.say.message)) throw new Error(`stalled download: ${stall.say.message} (${stall.out.trim()})`);
      const refused = await run(`http://127.0.0.1:${port}/error`);
      if (refused.code === 0 || !/turned the test away \(HTTP 429\)/.test(refused.say.message)) throw new Error(`server error: ${refused.say.message} (${refused.out.trim()})`);
      const nobody = await run('http://127.0.0.1:1/');
      if (nobody.code === 0 || !/could not be reached/.test(nobody.say.message)) throw new Error(`unreachable server: ${nobody.say.message} (${nobody.out.trim()})`);
      console.log(`speed test: slow line measured (${/[\d.]+ Mbps/.exec(slow.say.message)?.[0]}), and stalled, refused and unreachable told apart`);
    } finally {
      server.close();
    }
  } catch (e) {
    fail(`ping, Wi-Fi and speed test: ${(e as Error).message}`);
  }

  // The system file check's result comes from the CBS log (English in every Windows language). /verifyonly here,
  // so the test machine is not repaired.
  if (windowsElevated()) {
    try {
      const sfc = loadCatalog(defs, 'win32').commands.get('sfc')!;
      const s = sfc.args.slice(-1)[0];
      if (!s.includes(') /scannow')) throw new Error('the sfc script changed; update this check');
      const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', s.replace(') /scannow', ') /verifyonly')], { encoding: 'utf8', timeout: 40 * 60000 });
      const out = `${r.stdout}${r.stderr}`.replace(/\u0000/g, '');
      const marker = /SFC_RESULT: (\w+)/.exec(out)?.[1];
      if (!marker || marker === 'UNKNOWN') throw new Error(`no result read from the CBS log (${marker}): ${out.slice(-1500)}`);
      console.log(`system file check (verify only): ${marker}, read from the CBS log; ${friendlyFor(sfc, r.status === 0 ? 'ok' : 'failed', out).message}`);
    } catch (e) {
      fail(`system file check: ${(e as Error).message}`);
    }
  }

  // Removing a remote-access program: the maker's uninstaller is waited for with everything it starts (it often
  // hands over to a copy of itself and exits), but only up to a time limit, and Cancel stops the waiting. In both
  // cases the uninstaller is left running, never ended half-way.
  try {
    parse('remote access job script', REMOTE_ACT_SCRIPT);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-un-'));
    const fake = (name: string, seconds: number) => {
      const done = path.join(dir, `${name}.done`);
      const cmd = path.join(dir, `${name}.cmd`);
      // Like an NSIS uninstaller: starts its real worker and exits at once.
      fs.writeFileSync(cmd, `@echo off\r\nstart "" /b powershell.exe -NoProfile -Command "Start-Sleep ${seconds}; Set-Content -LiteralPath '${done}' done"\r\nexit /b 0\r\n`);
      return { done, job: { action: 'uninstall', uninstall: [{ name, msi: '', quiet: cmd, command: cmd, silent: '' }] } };
    };
    const waitFor = async (f: string, s: number) => {
      for (let i = 0; i < s && !fs.existsSync(f); i++) await new Promise((r) => setTimeout(r, 1000));
      return fs.existsSync(f);
    };
    let out = '';
    const w = (t: string) => (out += t);
    // 1. Waited for until the worker it handed over to has finished.
    const a = fake('Handover', 6);
    let t0 = Date.now();
    const ra = await runRemoteAct(a.job, w, undefined, dir, { silent: 60, interactive: 60 });
    if (!ra.ok || !fs.existsSync(a.done) || Date.now() - t0 < 5000) throw new Error(`an uninstaller that hands over to another process was not waited for: ${JSON.stringify(ra)} after ${Date.now() - t0} ms: ${out}`);
    // 2. A time limit: the step ends with a plain message, and the uninstaller carries on.
    const b = fake('Slow Remote', 25);
    out = '';
    t0 = Date.now();
    const rb = await runRemoteAct(b.job, w, undefined, dir, { silent: 4, interactive: 4 });
    const sayB = friendlyFor({ id: 'u', name: 'u', description: '', exec: '', args: [], admin: true, friendly: { title: 'u', ok: '', problem: 'p', notes: UNINSTALL_NOTES } }, 'failed', out);
    if (rb.ok || Date.now() - t0 > 20000 || !/^Slow Remote's uninstaller has not finished after 1 minute\. /.test(sayB.message) || !/taskbar/.test(sayB.message)) throw new Error(`the time limit did not end the wait with a clear message: ${JSON.stringify(rb)} ${sayB.message} after ${Date.now() - t0} ms: ${out}`);
    if (!(await waitFor(b.done, 40))) throw new Error('the uninstaller was ended when the time limit passed');
    // 3. Cancel: stops waiting at once, says the uninstaller was left to finish, and does not end it.
    const c = fake('Cancelled Remote', 20);
    out = '';
    const ctl = new AbortController();
    setTimeout(() => ctl.abort(), 2000);
    t0 = Date.now();
    const rc = await runRemoteAct(c.job, w, ctl.signal, dir, { silent: 120, interactive: 120 });
    if (rc.ok || Date.now() - t0 > 15000 || !/left to finish on its own/.test(rc.note ?? '')) throw new Error(`Cancel did not stop the wait plainly: ${JSON.stringify(rc)} after ${Date.now() - t0} ms: ${out}`);
    if (!(await waitFor(c.done, 40))) throw new Error('Cancel ended the uninstaller part-way');
    console.log('remote access removal: an uninstaller that hands over is waited for; the time limit and Cancel leave it running and say so');
  } catch (e) {
    fail(`remote access uninstall wait: ${(e as Error).message}`);
  }

  // The safety rules hold on Windows too (paths, the restore point gate, never overwriting).
  try {
    await runSafetyChecks(root);
  } catch (e) {
    fail((e as Error).message);
  }

  // Temp cleanup for real: files changed in the last day stay, older ones go.
  try {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-temp-'));
    fs.mkdirSync(path.join(temp, 'installer in use'));
    fs.mkdirSync(path.join(temp, 'old folder'));
    fs.writeFileSync(path.join(temp, 'installer in use', 'setup.msi'), 'x');
    fs.writeFileSync(path.join(temp, 'old folder', 'x.tmp'), 'x');
    fs.writeFileSync(path.join(temp, 'old.tmp'), 'x');
    fs.writeFileSync(path.join(temp, 'new.tmp'), 'x');
    const past = new Date(Date.now() - 3 * 86400000);
    for (const f of ['old.tmp', path.join('old folder', 'x.tmp'), 'old folder', 'installer in use']) fs.utimesSync(path.join(temp, f), past, past);
    // Links planted in the temp folder (by an installer, or by anything that wants an elevated clean-up to delete
    // for it): an old junction straight in it, and one inside an old folder. Their targets must survive.
    const victims = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-victim-'));
    const victim = (name: string) => {
      const d = path.join(victims, name);
      fs.mkdirSync(d);
      fs.writeFileSync(path.join(d, 'customer file.docx'), 'precious');
      fs.utimesSync(path.join(d, 'customer file.docx'), past, past);
      fs.utimesSync(d, past, past);
      return d;
    };
    const v1 = victim('linked'), v2 = victim('nested');
    fs.symlinkSync(v1, path.join(temp, 'old link'), 'junction');
    fs.mkdirSync(path.join(temp, 'old folder with link', 'sub'), { recursive: true });
    fs.symlinkSync(v2, path.join(temp, 'old folder with link', 'inner link'), 'junction');
    // A read-only file deeper in, as installers leave them.
    fs.writeFileSync(path.join(temp, 'old folder with link', 'sub', 'setup.log'), 'x');
    fs.chmodSync(path.join(temp, 'old folder with link', 'sub', 'setup.log'), 0o444);
    for (const f of ['old link', path.join('old folder with link', 'inner link'), path.join('old folder with link', 'sub', 'setup.log'), path.join('old folder with link', 'sub'), 'old folder with link']) fs.lutimesSync(path.join(temp, f), past, past);
    if (fs.lstatSync(path.join(temp, 'old link')).mtimeMs > Date.now() - 86400000) throw new Error('could not backdate the junction for the test');
    const tc = cmds.find((c) => c.id === 'temp-cleanup')!;
    // TEMP points at a scratch folder. The machine's own Windows temp folder is cleaned by the same rule, which is fine on a test machine.
    const r = spawnSync(tc.exec, tc.args, { encoding: 'utf8', env: { ...process.env, TEMP: temp, PSModulePath: undefined } as NodeJS.ProcessEnv });
    const left = fs.readdirSync(temp).sort().join(',');
    if (left !== 'installer in use,new.tmp' || !fs.existsSync(path.join(temp, 'installer in use', 'setup.msi'))) throw new Error(`left behind: ${left}; ${r.stdout} ${r.stderr}`);
    for (const v of [v1, v2]) if (!fs.existsSync(path.join(v, 'customer file.docx'))) throw new Error(`a junction in the temp folder made the clean-up delete what it points at (${v}); ${r.stdout} ${r.stderr}`);
    console.log(`temp cleanup: old files and old links deleted, what the links point at kept, files from the last day kept (${r.stdout.trim()})`);
    // For the record: what plain Remove-Item -Recurse (as 0.19.6 used) does with a junction on this machine.
    const probe = path.join(temp, 'probe link');
    const v3 = victim('probe');
    fs.symlinkSync(v3, probe, 'junction');
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Remove-Item -LiteralPath '${probe.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue`], { encoding: 'utf8' });
    console.log(`  (Windows PowerShell's Remove-Item -Recurse on a junction ${fs.existsSync(path.join(v3, 'customer file.docx')) ? 'left the target alone' : 'DELETED the files in the target'} on this machine)`);
    const probeDir = path.join(temp, 'probe folder');
    const v4 = victim('probe nested');
    fs.mkdirSync(probeDir);
    fs.symlinkSync(v4, path.join(probeDir, 'inner'), 'junction');
    spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Remove-Item -LiteralPath '${probeDir.replace(/'/g, "''")}' -Recurse -Force -ErrorAction SilentlyContinue`], { encoding: 'utf8' });
    console.log(`  (and on a folder with a junction inside it ${fs.existsSync(path.join(v4, 'customer file.docx')) ? 'left the target alone' : 'DELETED the files in the target'})`);
  } catch (e) {
    fail(`temp cleanup: ${(e as Error).message}`);
  }

  // The app update safety net relies on winget's "not installed" code. Check it is what MendKit expects.
  {
    const r = spawnSync('winget.exe', ['list', '--id', 'MendKit.NotARealPackage', '--exact', '--accept-source-agreements', '--disable-interactivity'], { encoding: 'utf8' });
    const hex = `0x${((r.status ?? 0) >>> 0).toString(16).toUpperCase().padStart(8, '0')}`;
    if (hex !== '0x8A150014') fail(`winget list for a missing app gave ${hex}, not 0x8A150014: the reinstall safety net would not notice a removed app`);
    else console.log('app update safety net: winget reports a missing app with the code MendKit checks for');
  }

  const cat = loadCatalog(defs, 'win32');
  const readOnly = cmds.filter((c) => !c.admin && !['flush-dns'].includes(c.id) && cat.commands.has(c.id)).map((c) => c.id);
  const eng = new Engine(cat, fs.mkdtempSync(path.join(os.tmpdir(), 'mk-win-')));
  const s = await eng.runCommands('windows-check', 'Read-only checks', readOnly, { elevated: false });
  for (const st of s.steps) {
    console.log(`  ${st.status.padEnd(8)} ${st.name}: ${st.friendly?.message ?? ''}`);
    if (!st.friendly?.message) fail(`${st.command} gave no plain-language result`);
  }

  // Tool installs from an elevated MendKit, the way a technician runs it. Process Explorer only installs per
  // user, which winget refuses from an administrator context unless asked for all users; HWiNFO's catalog
  // entry often points at a download the publisher has replaced.
  // Offline installers from the publisher: Process Explorer's zip is saved, checked, and installed from the cache.
  {
    const tool = cat.tools.find((t) => t.id === 'procexp')!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-pub-'));
    const f = await publisherDownload(tool, dir, (u) => fetch(u) as any, (x) => process.stdout.write(`    ${x}`));
    const cmd = offlineInstallCommand(tool, { tool: tool.id, wingetId: '', version: f.version, file: f.file, size: 0, sha256: '', installerType: f.installerType, downloaded: '' }, dir);
    const r = spawnSync(cmd.exec, cmd.args, { encoding: 'utf8' });
    const target = path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Sysinternals', f.file);
    if (r.status !== 0 || !fs.existsSync(target)) fail(`offline install of Process Explorer failed: ${r.stdout} ${r.stderr}`);
    console.log(`  offline: Process Explorer saved from Microsoft as ${f.file} and installed from the cache to ${target}`);
    if (newestLink('<a href="/files/hwi64_812.exe">x</a> <a href="/files/hwi64_856.exe">y</a> hwi64_99.exe', 'hwi64_\\d+\\.exe') !== 'hwi64_856.exe') fail('newest link on a download page picked wrongly');
    try {
      const h = await publisherDownload(cat.tools.find((t) => t.id === 'hwinfo')!, fs.mkdtempSync(path.join(os.tmpdir(), 'mk-hw-')), (u) => fetch(u) as any, () => undefined);
      console.log(`  offline: HWiNFO ${h.version} saved from the publisher (${h.file})`);
    } catch (e) {
      // HWiNFO's site turns away cloud servers like this one; on a normal connection it answers.
      console.log(`  offline: HWiNFO from the publisher here: ${(e as Error).message.slice(0, 200)}`);
    }
  }

  for (const id of ['procexp', 'hwinfo']) {
    const r = await eng.runTool(id, 'install', { elevated: true });
    const st = r.steps[0];
    console.log(`  install ${id}: ${st.status}: ${st.friendly?.message ?? ''}`);
    if (st.status !== 'ok') console.log(fs.readFileSync(r.logFile, 'utf8').replace(/[\r\u2588\u2592-]{3,}/g, ' ').slice(-2500));
    // HWiNFO's site refuses downloads from cloud servers like this one; there the plain message is enough.
    if (st.status !== 'ok' && !(id === 'hwinfo' && /publisher's website \(https:\/\/www\.hwinfo\.com/.test(st.friendly?.message ?? ''))) fail(`installing ${id} failed: ${st.friendly?.message}`);
  }

  // App updates the way a technician picks them: an old 7-Zip is listed by Check for app updates,
  // and updating just that one through MendKit brings it up to date.
  {
    const { parseWingetUpgrade, appUpdateCommands } = require('../engine/appupdates');
    const w = (a: string[]) => spawnSync('winget.exe', a, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    w(['install', '--id', '7zip.7zip', '--exact', '--version', '23.01', '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity', '--force']);
    const list = parseWingetUpgrade(w(['upgrade', '--accept-source-agreements', '--disable-interactivity']).stdout);
    console.log(`  app updates listed: ${list.map((u: { id: string; source?: string }) => `${u.id} (${u.source})`).join(', ')}`);
    const seven = list.find((u: { id: string }) => u.id === '7zip.7zip');
    if (!seven || seven.current !== '23.01' || seven.source !== 'winget') fail(`old 7-Zip was not listed properly: ${JSON.stringify(seven)}`);
    const r = await eng.runSteps('app-updates-selected', 'Update 1 app', 'command', appUpdateCommands('win32', [seven]), { elevated: true });
    console.log(`  update 7-Zip: ${r.steps[0].status}: ${r.steps[0].friendly?.message}`);
    const after = parseWingetUpgrade(w(['upgrade', '--accept-source-agreements', '--disable-interactivity']).stdout);
    if (r.steps[0].status !== 'ok' || after.some((u: { id: string }) => u.id === '7zip.7zip')) fail(`updating the chosen app did not work: ${fs.readFileSync(r.logFile, 'utf8').slice(-2000)}`);
    // Every update script must at least be valid PowerShell, Store apps included.
    for (const c of appUpdateCommands('win32', [...list, { id: '9NZKPSTSNW4P', name: "Xbox Game Bar's test", current: '1', available: '2', source: 'msstore' }])) {
      const file = path.join(os.tmpdir(), 'mk-update-check.ps1');
      fs.writeFileSync(file, '\ufeff' + c.args[3]);
      const parse = spawnSync('powershell.exe', ['-NoProfile', '-Command', `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); $e.Count`], { encoding: 'utf8' });
      if (parse.stdout.trim() !== '0') fail(`update script for ${c.name} is not valid PowerShell: ${parse.stdout}`);
    }
    console.log('  app update scripts parse as PowerShell OK');
  }

  // Hijacked settings, drive encryption and the new build check, with their fixes run for real.
  await features2Real({ root, elevated: windowsElevated(), change: !!process.env.CI });
  // Before and after, the hand-back checks and Check a copy, read and compared on this machine.
  await jobsReal({ root });

  // The Windows repair suite: every tweak on and off, and the safe repairs for real.
  if (process.env.CI) await winsuiteReal(root);
  // Migrate's settings: read here, and with CI planted, changed and undone for real.
  await migrateReal({ root, elevated: windowsElevated(), change: !!process.env.CI });
  // Programs (Migrate): verdicts, registry, learn mode, copy across and settings restore. Changes only on CI machines.
  await programsReal(root, { change: !!process.env.CI });
  // Drives and USB kits: answer files read by .NET, the disks and SSD checks, and the install USB on a VHD (drives-usb).
  await drivesReal(root, { change: !!process.env.CI });
  // [bench-shop] Burn-in, memory test, job queue and health check-in, as far as a CI machine allows.
  await benchShopReal({ root, elevated: windowsElevated() });
  // agent/security-tools: virus removal, sign-in help, network tools and the uninstaller (changes only on CI machines).
  await securityReal({ root, elevated: windowsElevated(), change: !!process.env.CI });
}
main().catch((e) => fail(String(e?.stack ?? e)));
