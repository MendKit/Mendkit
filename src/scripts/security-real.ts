/**
 * Real-machine checks for virus removal, sign-in help, network tools and the full uninstaller. Called at the end
 * of windows-check, mac-check and linux-check, so it runs on GitHub's Windows and Mac machines, its Ubuntu machine
 * and in seven Linux distributions.
 *
 * Read-only parts run everywhere. With `change` (CI machines only) it also does, and always undoes:
 *   - Windows: a Defender scan of a test folder holding the EICAR test file, which must end up quarantined and in
 *     Defender's history as MendKit reads it; a tiny test program installed, uninstalled through its own
 *     uninstaller, its leftovers found, moved to the quarantine and put back; a throwaway local account whose
 *     password is reset (checked by signing in with it) and a safety-net administrator added and removed; DNS
 *     servers set and put back; ESET Online Scanner downloaded and its signature checked (not run).
 *   - Linux: a throwaway account reset with chpasswd and an administrator added and removed; on GitHub's Ubuntu
 *     machine, ClamAV finding the EICAR test file, which is quarantined and put back.
 *   - Everywhere: a sweep of the machine's own subnet (never beyond it) and DNS timing.
 * The EICAR test string is kept encoded here, so no scanner flags MendKit's own files.
 */
import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { COPY_PLAN_SCRIPT, planFrom, planNames } from '../engine/copyacross';
import { SECRET_KEY, SECRET_VALUE } from '../engine/appsettings';
import { onPath } from '../engine/catalog';
import * as N from '../engine/nettools';
import { loadProgramKinds, psJson } from '../engine/programs';
import { runPsJson } from '../engine/registry';
import { runRemoteAct } from '../engine/remote';
import { Engine } from '../engine/runner';
import * as S from '../engine/signin';
import { Catalog, Platform } from '../engine/types';
import * as U from '../engine/uninstall';
import * as V from '../engine/virus';
import { dnsServersHere, dnsTimings, readDnsTarget, readGateway, readWifi, sweepNetwork } from '../main/netprobe';
import { readAccounts } from '../main/signinprobe';
import { readUninstallList } from '../main/uninstall';
import { defenderHistory, downloadEset, look, xprotectFacts } from '../main/virusprobe';

const fail = (m: string) => {
  console.error(`FAIL: ${m}`);
  process.exitCode = 1;
};
const say = (m: string) => console.log(`  ${m}`);
const platform = process.platform as Platform;
const EICAR = () => Buffer.from('WDVPIVAlQEFQWzRcUFpYNTQoUF4pN0NDKTd9JEVJQ0FSLVNUQU5EQVJELUFOVElWSVJVUy1URVNULUZJTEUhJEgrSCo=', 'base64').toString('latin1');
const pw = () => `Mk-${crypto.randomBytes(9).toString('base64url')}-9a`;
const ps = (script: string, timeout = 300000) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface SecurityRealOptions {
  root: string;
  elevated: boolean;
  change: boolean;
  /** How to run a command as root when not root (sudo -n on CI machines). */
  asRoot?: string[];
}

export async function securityReal(o: SecurityRealOptions): Promise<void> {
  const defs = path.join(o.root, 'definitions');
  console.log('\n== Virus removal, sign-in help, network tools and the uninstaller on this machine');
  for (const [name, fn] of [['scripts', scripts], ['network', network], ['virus', virus], ['signin', signin], ['uninstall', uninstall]] as const) {
    try {
      await fn(o, defs);
    } catch (e) {
      fail(`${name}: ${(e as Error).stack ?? e}`);
    }
  }
}

/** Every PowerShell script these features carry parses with PowerShell's own parser. */
async function scripts(): Promise<void> {
  if (platform !== 'win32') return;
  const all: [string, string][] = [
    ['uninstall list', U.WIN_UNINSTALL_LIST_SCRIPT], ['quarantine', U.WIN_QUARANTINE_SCRIPT], ['put back', U.WIN_PUTBACK_SCRIPT], ['leftover facts', U.WIN_LEFTOVER_FACTS_SCRIPT],
    ['accounts', S.WIN_ACCOUNTS_SCRIPT], ['loss', S.WIN_LOSS_SCRIPT('C:\\Users\\x')], ['reset', S.WIN_RESET_SCRIPT('S-1-5-21-1-2-3-1001')], ['add admin', S.WIN_ADD_ADMIN_SCRIPT('Spare', 'Spare Admin')],
    ['defender history', V.defenderHistoryScript('2026-01-01T00:00:00Z')], ['dns target', N.WIN_DNS_TARGET_SCRIPT],
    ['dns set', N.dnsSetCommand({ kind: 'win', alias: 'Wi-Fi', static: [] }, ['1.1.1.1', '1.0.0.1']).args[5]], ['dns undo', N.dnsUndoCommand({ id: 'x', when: '', platform: 'win32', title: '', target: { kind: 'win', alias: 'Wi-Fi', static: ['8.8.8.8'] }, set: ['1.1.1.1'] }).args[5]],
    ['remove admin', S.removeAddedAdminCommand({ id: 'x', when: '', platform: 'win32', name: 'Spare', key: 'S-1-5-21-1-2-3-1009' })[6]],
  ];
  for (const [name, script] of all) {
    const file = path.join(os.tmpdir(), `mk-sec-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
    fs.writeFileSync(file, `\ufeff${script}`, 'utf8');
    const r = ps(`$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$e); $e.Count; $e | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }`);
    fs.rmSync(file, { force: true });
    if (r.stdout.trim().split(/\r?\n/)[0] !== '0') fail(`the ${name} script is not valid PowerShell: ${r.stdout}`);
  }
  say(`${all.length} PowerShell scripts parse`);
}

async function network(o: SecurityRealOptions, defs: string): Promise<void> {
  const nets = N.localNets();
  const plan = N.sweepPlan(nets);
  say(`networks: ${nets.map((n) => `${n.iface} ${n.address}/${n.cidr}${n.private ? '' : ' (public)'}`).join(', ')}; ${plan.targets.length} addresses to sweep`);
  if (plan.targets.some((t) => !N.inLocalSubnet(t, nets) || !N.isPrivateV4(t))) fail('the sweep reaches outside the local subnet');
  const t0 = Date.now();
  const r = await sweepNetwork({ oui: N.loadOui(defs) });
  say(`sweep: ${r.devices.length} device(s) in ${Math.round((Date.now() - t0) / 1000)}s: ${r.devices.slice(0, 6).map((d) => `${d.ip} ${d.label}`).join('; ')}`);
  if (r.devices.some((d) => !d.isSelf && !N.inLocalSubnet(d.ip, nets))) fail('a device outside the local subnet was listed');
  const gw = await readGateway();
  say(`router: ${gw ?? 'none'}; page ${N.routerUrl(gw, nets) ?? 'not offered (not on a private network)'}`);
  if (await N.tcpProbe('127.0.0.1', 1, 1500) === 'open') fail('port 1 on this machine answered');
  const servers = dnsServersHere(gw);
  const timing = await dnsTimings(servers, 1);
  for (const t of [...timing.current, ...timing.publics]) say(`DNS ${t.label} (${t.server}): median ${t.median ?? '-'} ms, ${t.failures} failed`);
  if (![...timing.current, ...timing.publics].some((t) => t.samples.length)) (process.env.CI ? fail : (m: string) => say(`WARN ${m}`))('no DNS server answered a single lookup');
  say(N.dnsAdvice(timing.current, timing.publics).text);
  const w = await readWifi();
  say(`Wi-Fi: ${w.problem ?? `${w.networks.length} network(s)${w.locationNeeded ? ' (location permission needed)' : ''}`}`);
  const target = await readDnsTarget();
  say(`DNS connection: ${target.describe || target.why}`);
  // Set the DNS servers and put them back, as the app does (Windows CI machines, administrator).
  if (o.change && platform === 'win32' && o.elevated && target.target?.kind === 'win') {
    const t = target.target;
    const cat: Catalog = { platform, manager: null, recipes: [], tools: [], commands: new Map() };
    const eng = new Engine(cat, fs.mkdtempSync(path.join(os.tmpdir(), 'mk-dns-')));
    const now = () => ps(`(Get-DnsClientServerAddress -InterfaceAlias '${t.alias.replace(/'/g, "''")}' -AddressFamily IPv4).ServerAddresses -join ','`).stdout.trim();
    const was = now();
    try {
      const s = await eng.runSteps('net-dns-set', 'Set DNS', 'command', [N.dnsSetCommand(t, ['1.1.1.1', '1.0.0.1'])], { elevated: true });
      if (s.steps[0].status !== 'ok' || now() !== '1.1.1.1,1.0.0.1') fail(`DNS was not set: ${s.steps[0].friendly.message} (${now()})`);
      const u = await eng.runSteps('net-dns-undo', 'Put back DNS', 'command', [N.dnsUndoCommand({ id: 'x', when: '', platform, title: '', target: t, set: ['1.1.1.1', '1.0.0.1'] })], { elevated: true });
      if (u.steps[0].status !== 'ok' || now() !== was) fail(`DNS was not put back: ${u.steps[0].friendly.message} (${now()} instead of ${was})`);
      else say(`DNS set to Cloudflare and put back (${was})`);
    } finally {
      if (now() !== was) ps(`Set-DnsClientServerAddress -InterfaceAlias '${t.alias.replace(/'/g, "''")}' ${t.static.length ? `-ServerAddresses @(${t.static.map((x) => `'${x}'`).join(',')})` : '-ResetServerAddresses'}`);
    }
  }
}

async function virus(o: SecurityRealOptions, defs: string): Promise<void> {
  const items = await look(platform, path.join(defs, 'scripts'));
  say(`what starts: ${items.length} entries, ${items.filter((i) => i.suspicious).length} marked suspicious${items.filter((i) => i.suspicious).length ? `: ${items.filter((i) => i.suspicious).slice(0, 3).map((i) => `${i.name} (${i.suspicious})`).join('; ')}` : ''}`);
  if (platform === 'win32' && !items.length) fail('nothing was read from what starts with Windows');
  if (platform === 'darwin') {
    const x = await xprotectFacts();
    say(`XProtect ${x.version || 'unknown'}, updated ${x.lastUpdate ?? 'unknown'}, Gatekeeper ${x.gatekeeper}`);
    if (!x.version) fail('XProtect\'s version could not be read');
  }
  if (platform === 'win32') {
    const h = await defenderHistory(new Date(Date.now() - 86400000).toISOString());
    say(`Defender history readable: ${h.readable}; enabled ${h.enabled}; ${h.findings.length} finding(s) in the last day`);
    if (o.change) await defenderEicar();
    if (o.change) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-eset-'));
      try {
        const d = await downloadEset(dir, (u) => fetch(u) as any);
        say(`ESET Online Scanner downloaded from ESET and signed by: ${d.signer}`);
        if (!V.ESET_SCANNER.signer.test(d.signer)) fail(`ESET's scanner signer is ${d.signer}`);
      } catch (e) {
        // A wrong address or a bad signature is MendKit's problem; a network hiccup on the CI machine is not.
        const m = (e as Error).message;
        if (/answered 404|not signed by ESET/.test(m)) fail(`ESET Online Scanner: ${m}`);
        else say(`WARN ESET Online Scanner could not be downloaded here: ${m}`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  }
  if (platform === 'linux' && o.change && process.env.GITHUB_ACTIONS && onPath('apt-get') && o.asRoot) await clamEicar(o);
}

/**
 * Windows: Defender scans a folder holding the EICAR test file; MendKit must read it back as quarantined.
 * GitHub's Windows machines exclude whole drives from Defender; on CI the exclusion that covers the test folder is
 * lifted for the scan and put back afterwards.
 */
async function defenderEicar(): Promise<void> {
  const mp = path.win32.join(process.env.ProgramFiles || 'C:\\Program Files', 'Windows Defender', 'MpCmdRun.exe');
  if (!fs.existsSync(mp)) return say('SKIP EICAR: Microsoft Defender is not installed here');
  const state = ps(`$s = Get-MpComputerStatus -ErrorAction SilentlyContinue; if (-not $s -or -not $s.AntivirusEnabled) { 'OFF' } else { 'ON' }; @((Get-MpPreference).ExclusionPath) -join '|'`).stdout.split(/\r?\n/);
  if (state[0]?.trim() !== 'ON') return say('SKIP EICAR: Microsoft Defender antivirus is turned off on this machine');
  const dir = fs.mkdtempSync(path.join('C:\\', 'mk-eicar-'));
  const file = path.join(dir, 'eicar-test.com');
  const norm = (x: string) => x.toLowerCase().replace(/\\+$/, '');
  const lifted = process.env.GITHUB_ACTIONS ? (state[1] ?? '').split('|').map((x) => x.trim()).filter((x) => x && (norm(dir) === norm(x) || norm(dir).startsWith(`${norm(x)}\\`))) : [];
  const since = new Date(Date.now() - 2000).toISOString();
  try {
    for (const x of lifted) ps(`Remove-MpPreference -ExclusionPath '${x.replace(/'/g, "''")}'`);
    if (lifted.length) {
      // Defender takes a moment to drop an exclusion: wait until it no longer lists it.
      for (let i = 0; i < 15; i++) {
        const now = ps(`@((Get-MpPreference).ExclusionPath) -join '|'`).stdout.trim().split('|').map((x) => x.trim().toLowerCase());
        if (!lifted.some((x) => now.includes(x.toLowerCase()))) break;
        await sleep(1000);
      }
      say(`Defender exclusion lifted for the test: ${lifted.join(', ')}`);
    }
    try {
      fs.writeFileSync(file, EICAR(), { encoding: 'latin1' });
    } catch {
      /* real-time protection took it as it was written: also a detection */
    }
    const r = spawnSync(mp, ['-Scan', '-ScanType', '3', '-File', dir], { encoding: 'utf8', timeout: 300000 });
    const poll = async (tries: number) => {
      for (let i = 0; i < tries; i++) {
        const f = (await defenderHistory(since)).findings.find((x) => /EICAR/i.test(x.name));
        if (f) return f;
        await sleep(2000);
      }
      return undefined;
    };
    let found = await poll(15);
    if (!found) {
      // The same scan through Defender's PowerShell module, as the app's full scan step would see it.
      ps(`Start-MpScan -ScanType CustomScan -ScanPath '${dir}'`);
      found = await poll(15);
    }
    if (!found) {
      const st = ps(`$s = Get-MpComputerStatus; "mode=$($s.AMRunningMode) av=$($s.AntivirusEnabled) rtp=$($s.RealTimeProtectionEnabled) sig=$($s.AntivirusSignatureVersion) engine=$($s.AMEngineVersion)"; 'excl=' + (@((Get-MpPreference).ExclusionPath) -join '|'); 'file=' + (Test-Path -LiteralPath '${file}')`).stdout.trim().replace(/\r?\n/g, '; ');
      // A Defender in passive mode (another antivirus or a management policy in charge) scans without acting.
      if (!/mode=Normal/i.test(st)) return say(`SKIP EICAR: Defender is not the active antivirus here (${st})`);
      return fail(`Defender's history has no EICAR detection after the scan (exit ${r.status}; ${st}): ${(r.stdout || '').slice(-200)}`);
    }
    say(`Defender found ${found.name} at ${found.where}: ${found.outcome}`);
    const gone = ['quarantined', 'removed', 'cleaned', 'blocked'];
    // Defender records the detection first and its action a moment later.
    const settled = async (tries: number) => {
      for (let i = 0; i < tries; i++) {
        const f = (await defenderHistory(since)).findings.filter((x) => /EICAR/i.test(x.name));
        const done = f.find((x) => gone.includes(x.outcome));
        if (done) return done;
        await sleep(2000);
      }
      return undefined;
    };
    let acted = gone.includes(found.outcome) ? found : await settled(30);
    if (!acted) {
      // Left as "detected" (this machine's Defender has no default action): what Windows Security's "Start actions" does.
      const mode = ps(`(Get-MpComputerStatus).AMRunningMode`).stdout.trim();
      say(`Defender left it as detected (running mode ${mode || 'unknown'}); asking it to act on it (Remove-MpThreat)`);
      ps('Remove-MpThreat');
      acted = await settled(30);
    }
    if (!acted) fail('Defender did not quarantine or remove the EICAR test file, as MendKit reads its history');
    else say(`MendKit read it back as ${acted.outcome}`);
    if (fs.existsSync(file)) fail('the EICAR test file is still there after Defender dealt with it');
  } finally {
    for (const x of lifted) ps(`Add-MpPreference -ExclusionPath '${x.replace(/'/g, "''")}'`);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Ubuntu machine: ClamAV (MendKit's own definitions folder) finds EICAR; MendKit quarantines it and puts it back. */
async function clamEicar(o: SecurityRealOptions): Promise<void> {
  const root = (args: string[]) => spawnSync(o.asRoot![0], [...o.asRoot!.slice(1), ...args], { encoding: 'utf8', timeout: 900000, env: { ...process.env, DEBIAN_FRONTEND: 'noninteractive' } });
  if (!onPath('clamscan') && root(['apt-get', 'install', '-y', '-qq', 'clamav']).status !== 0) return say('SKIP ClamAV: it could not be installed');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-clam-'));
  try {
    const db = path.join(base, 'db');
    fs.mkdirSync(db);
    fs.writeFileSync(path.join(base, 'freshclam.conf'), V.freshclamConfig(db));
    const f = spawnSync('freshclam', [`--config-file=${path.join(base, 'freshclam.conf')}`, `--datadir=${db}`], { encoding: 'utf8', timeout: 900000 });
    if (![0, 1].includes(f.status ?? -1) || !fs.readdirSync(db).length) return say(`SKIP ClamAV: its definitions could not be downloaded (${(f.stdout + f.stderr).split('\n').slice(-3).join(' ')})`);
    const target = path.join(base, 'Downloads');
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'eicar-test.com'), EICAR());
    const s = spawnSync('clamscan', V.clamscanArgs(db, [target]), { encoding: 'utf8', timeout: 900000 });
    const p = V.parseClamscan(s.stdout);
    say(`ClamAV: ${p.findings.map((x) => `${x.name} in ${x.where}`).join(', ') || 'nothing'} (exit ${s.status})`);
    const hit = p.findings.find((x) => /eicar/i.test(x.name));
    if (!hit) return fail('ClamAV did not find the EICAR test file');
    const q = path.join(base, 'Quarantine', 'virus-test', '0-eicar-test.com.quarantined');
    U.moveAside(hit.where, q);
    if (fs.existsSync(hit.where) || !fs.existsSync(q)) fail('the ClamAV finding was not quarantined');
    U.moveAside(q, hit.where);
    if (!fs.existsSync(hit.where)) fail('the quarantined file was not put back');
    else say('the finding was quarantined and put back');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
}

async function signin(o: SecurityRealOptions): Promise<void> {
  const { accounts, problem } = await readAccounts();
  say(`accounts: ${accounts.map((a) => `${a.name}${a.admin ? ' (admin)' : ''}${a.current ? ' (signed in)' : ''} [${a.source}]`).join(', ') || problem}`);
  const me = accounts.find((a) => a.current);
  const now = new Date();
  const auth = (a: S.LocalAccount): S.Authorisation => ({ id: 'ci', when: now.toISOString(), owner: 'CI Owner', check: 'known-customer', detail: '', technician: 'CI', account: a.id, accountName: a.name, action: 'reset' });
  if (me && !/running in/.test(S.resetRefusal(me, { platform, elevated: o.elevated, canAsk: true, auth: auth(me), now }) ?? '')) fail('the current account could be reset');
  if (!o.change) return;
  if (platform === 'win32' && o.elevated) {
    const name = `mkci${crypto.randomBytes(3).toString('hex')}`;
    const spare = `mkspare${crypto.randomBytes(2).toString('hex')}`;
    const first = pw();
    const second = pw();
    const check = (password: string) => S.stdinRunner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p = [Console]::In.ReadLine(); Add-Type -AssemblyName System.DirectoryServices.AccountManagement; $c = New-Object System.DirectoryServices.AccountManagement.PrincipalContext('Machine'); $c.ValidateCredentials('${name}', $p)`], `${password}\n`);
    try {
      const made = await S.stdinRunner('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; $p = [Console]::In.ReadLine(); if (-not $p) { 'NO_STDIN'; exit 2 }; try { $s = New-Object Security.SecureString; foreach ($ch in $p.ToCharArray()) { $s.AppendChar($ch) }; New-LocalUser -Name '${name}' -Password $s | Out-Null; 'CREATED' } catch { 'FAILED: ' + $_.Exception.Message; exit 1 }`], `${first}\n`);
      if (!/CREATED/.test(made.out)) return fail(`the throwaway account could not be made (exit ${made.code}): ${made.out.split(first).join('***')}`);
      const listed = await readAccounts();
      const acc = listed.accounts.find((a) => a.name.toLowerCase() === name.toLowerCase());
      if (!acc || acc.source !== 'local' || acc.current) return fail(`the throwaway account was not listed as a local account: ${JSON.stringify(acc)}; listed: ${listed.accounts.map((a) => `${a.name} [${a.source}]`).join(', ') || listed.problem}`);
      const why = S.resetRefusal(acc, { platform, elevated: true, canAsk: false, auth: auth(acc), now });
      if (why) return fail(`the reset was refused: ${why}`);
      const log: string[] = [];
      const r = await S.resetStep(platform, acc, second, { elevated: true }).action((t) => log.push(t), new AbortController().signal);
      if (!r.ok) return fail(`the reset failed: ${log.join('')}`);
      if (log.join('').includes(second)) fail('the new password reached the log');
      const okNew = (await check(second)).out.trim();
      const okOld = (await check(first)).out.trim();
      if (okNew !== 'True' || okOld !== 'False') fail(`after the reset the new password signs in: ${okNew}, the old one: ${okOld}`);
      else say(`throwaway account ${name}: password reset through standard input, the new one signs in and the old one does not`);
      const add = await S.stdinRunner('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', S.WIN_ADD_ADMIN_SCRIPT(spare, 'CI spare')], `${pw()}\n`);
      const rec = S.addedAdminRecord(platform, spare, add.out);
      if (!rec) return fail(`the safety-net administrator was not added: ${add.out}`);
      // Get-LocalGroupMember stops at a member it cannot name; the group's own member list is the fallback.
      const isAdmin = ps(`$sid = '${rec.key}'; try { @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | Where-Object { [string]$_.SID -eq $sid }).Count } catch { $g = (New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')).Translate([Security.Principal.NTAccount]).Value.Split('\\')[-1]; @(([ADSI]"WinNT://./$g,group").psbase.Invoke('Members') | Where-Object { (New-Object Security.Principal.SecurityIdentifier($_.GetType().InvokeMember('objectSid', 'GetProperty', $null, $_, $null), 0)).Value -eq $sid }).Count }`).stdout.trim();
      if (isAdmin !== '1') fail('the safety-net account is not an administrator');
      const rm = S.removeAddedAdminCommand(rec);
      const gone = spawnSync(rm[0], rm.slice(1), { encoding: 'utf8' });
      if (!/ADMIN_REMOVED/.test(gone.stdout)) fail(`the safety-net administrator was not removed: ${gone.stdout}`);
      else say(`safety-net administrator ${spare} added to Administrators (by SID) and removed again`);
    } finally {
      ps(`Remove-LocalUser -Name '${name}' -ErrorAction SilentlyContinue; Remove-LocalUser -Name '${spare}' -ErrorAction SilentlyContinue`);
    }
  }
  if (platform === 'linux' && (o.elevated || o.asRoot) && onPath('useradd') && onPath('chpasswd')) {
    const asRoot = o.elevated ? [] : o.asRoot!;
    const root = (args: string[], input?: string) => spawnSync(asRoot[0] ?? args[0], asRoot.length ? [...asRoot.slice(1), ...args] : args.slice(1), { encoding: 'utf8', input });
    const name = `mkci${crypto.randomBytes(3).toString('hex')}`;
    const spare = `mkspare${crypto.randomBytes(2).toString('hex')}`;
    const hash = () => (root(['getent', 'shadow', name]).stdout.split(':')[1] ?? '').trim();
    let spareHome = '';
    try {
      if (root(['useradd', '-m', '-s', '/bin/sh', name]).status !== 0) return fail('the throwaway account could not be made');
      root(['chpasswd'], `${name}:${pw()}\n`);
      const h1 = hash();
      const acc = (await readAccounts()).accounts.find((a) => a.name === name);
      if (!acc) return fail('the throwaway account was not listed');
      const log: string[] = [];
      const r = await S.resetStep(platform, acc, pw(), { elevated: o.elevated, asRoot }).action((t) => log.push(t), new AbortController().signal);
      const h2 = hash();
      if (!r.ok || !h2 || h1 === h2 || /^[!*]/.test(h2)) fail(`the reset did not change the password (${log.join('').slice(-200)})`);
      else say(`throwaway account ${name}: password reset with chpasswd through standard input`);
      const group = /^sudo:/m.test(fs.readFileSync('/etc/group', 'utf8')) ? 'sudo' : /^wheel:/m.test(fs.readFileSync('/etc/group', 'utf8')) ? 'wheel' : null;
      if (!group) return say('SKIP safety-net administrator: no sudo or wheel group here');
      const add = await S.stdinRunner(asRoot[0] ?? '/bin/sh', [...asRoot.slice(1), ...(asRoot.length ? ['/bin/sh'] : []), '-c', S.linuxAddAdminScript(spare, 'CI spare', group)], `${pw()}\n`);
      const rec = S.addedAdminRecord(platform, spare, add.out);
      if (!rec) return fail(`the safety-net administrator was not added: ${add.out}`);
      spareHome = root(['getent', 'passwd', spare]).stdout.split(':')[5]?.trim() ?? '';
      if (!root(['id', '-nG', spare]).stdout.split(/\s+/).includes(group)) fail(`the safety-net account is not in ${group}`);
      const rm = S.removeAddedAdminCommand(rec);
      const gone = root(rm);
      if (!/ADMIN_REMOVED/.test(gone.stdout)) fail(`the safety-net administrator was not removed: ${gone.stdout}${gone.stderr}`);
      else say(`safety-net administrator ${spare} added to ${group} and removed again`);
    } finally {
      root(['userdel', '-r', name]);
      root(['userdel', '-r', spare]);
      // Removing an added administrator keeps its home folder (by design); the check's own throwaway one goes too.
      if (new RegExp(`^/[^\\s]*/${spare}$`).test(spareHome)) root(['rm', '-rf', '--', spareHome]);
    }
  }
}

/** Windows: a tiny test program, uninstalled by its own uninstaller; its leftovers found, quarantined and put back. */
async function uninstall(o: SecurityRealOptions, defs: string): Promise<void> {
  const manager = platform === 'win32' ? 'winget' : platform === 'darwin' ? 'brew' : onPath('apt-get') ? 'apt' : onPath('dnf') ? 'dnf' : onPath('pacman') ? 'pacman' : onPath('zypper') ? 'zypper' : null;
  const list = await readUninstallList(defs, manager as never).catch((e) => (fail(`the program list could not be read: ${e.message}`), []));
  say(`installed programs: ${list.length} (${list.slice(0, 5).map((e) => `${e.name}${e.sizeBytes ? ` ${Math.round(e.sizeBytes / 1048576)} MB` : ''}${e.installed ? ` ${e.installed}` : ''}`).join(', ')}${list.length > 5 ? ', ...' : ''})`);
  if (platform === 'win32' && !list.length) fail('no programs were listed on Windows');
  if (!(o.change && platform === 'win32' && o.elevated)) return;
  const appRoot = 'C:\\Program Files\\Zebrafinch Test App';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-uninstall-'));
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const programData = process.env.ProgramData || 'C:\\ProgramData';
  const qdir = U.quarantineDirFor('C:\\x', { platform, stamp, programData, userData: tmp });
  const setup = `$ErrorActionPreference = 'Stop'
$root = '${appRoot}'
New-Item -ItemType Directory -Force "$root\\bin" | Out-Null
Copy-Item "$env:SystemRoot\\System32\\whoami.exe" "$root\\bin\\zftest.exe"
Set-Content "$root\\data.txt" 'left by the test program'
$u = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZebrafinchTestApp'
New-Item $u -Force | Out-Null
$v = @{ DisplayName = 'Zebrafinch Test App'; Publisher = 'Zebrafinch Labs'; DisplayVersion = '1.0'; InstallLocation = $root; DisplayIcon = "$root\\bin\\zftest.exe"; InstallDate = '20261210'; UninstallString = 'cmd.exe /c rmdir /s /q "${appRoot}\\bin" & reg delete "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZebrafinchTestApp" /f' }
foreach ($k in $v.Keys) { New-ItemProperty -LiteralPath $u -Name $k -Value $v[$k] -Force | Out-Null }
New-ItemProperty -LiteralPath $u -Name EstimatedSize -PropertyType DWord -Value 12 -Force | Out-Null
New-Item 'HKLM:\\SOFTWARE\\Zebrafinch Labs\\Zebrafinch Test App' -Force | Out-Null
New-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Zebrafinch Labs\\Zebrafinch Test App' -Name Path -Value $root -Force | Out-Null
New-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name 'ZebrafinchTray' -Value ('"' + $root + '\\bin\\zftest.exe" /tray') -Force | Out-Null
$s = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'Zebrafinch Test App.lnk')); $s.TargetPath = "$root\\bin\\zftest.exe"; $s.Save()
Register-ScheduledTask -TaskName 'Zebrafinch Test App Update' -Action (New-ScheduledTaskAction -Execute "$root\\bin\\zftest.exe") -Trigger (New-ScheduledTaskTrigger -Once -At (Get-Date).AddYears(5)) -Force | Out-Null
New-NetFirewallRule -Name 'ZebrafinchTestAppRule' -DisplayName 'Zebrafinch Test App' -Direction Inbound -Action Allow -Program "$root\\bin\\zftest.exe" | Out-Null
New-Item -ItemType Directory -Force "$env:APPDATA\\Zebrafinch Test App" | Out-Null; Set-Content "$env:APPDATA\\Zebrafinch Test App\\settings.ini" 'x'
'SET_UP'`;
  const present = () => ps(`@((Test-Path '${appRoot}'), (Test-Path 'HKLM:\\SOFTWARE\\Zebrafinch Labs\\Zebrafinch Test App'), ($null -ne (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ZebrafinchTray -ErrorAction SilentlyContinue)), (Test-Path (Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'Zebrafinch Test App.lnk')), ($null -ne (Get-ScheduledTask -TaskName 'Zebrafinch Test App Update' -ErrorAction SilentlyContinue)), ($null -ne (Get-NetFirewallRule -Name ZebrafinchTestAppRule -ErrorAction SilentlyContinue)), (Test-Path "$env:APPDATA\\Zebrafinch Test App")) -join ','`).stdout.trim();
  try {
    const st = ps(setup);
    if (!/SET_UP/.test(st.stdout)) return fail(`the test program could not be set up: ${st.stdout}${st.stderr}`);
    const kinds = loadProgramKinds(defs);
    const entry = U.winUninstallEntries(await psJson(U.WIN_UNINSTALL_LIST_SCRIPT, 180000), kinds).find((e) => e.name === 'Zebrafinch Test App');
    if (!entry || entry.installed !== '2026-12-10' || entry.sizeBytes !== 12 * 1024 || entry.location?.toLowerCase() !== appRoot.toLowerCase()) return fail(`the test program is not listed properly: ${JSON.stringify(entry)}`);
    // As the app does: what belongs to it is read before its uninstaller runs (it removes its own uninstall entry).
    const { names, makers } = planNames(entry.name, entry.publisher);
    const plan = planFrom(await runPsJson(COPY_PLAN_SCRIPT, { name: entry.name, version: entry.version, publisher: entry.publisher, folder: entry.location, key: entry.key, hive: entry.hive, wow: entry.wow, icon: entry.icon ?? '', names, makers, secretValue: SECRET_VALUE.source, secretKey: SECRET_KEY.source }, 600000));
    const out: string[] = [];
    const r = await runRemoteAct(U.uninstallJob(entry, false), (t) => out.push(t), undefined, tmp, { silent: 120, interactive: 120 });
    const after = U.winUninstallEntries(await psJson(U.WIN_UNINSTALL_LIST_SCRIPT, 180000), kinds);
    if (!r.ok || after.some((e) => e.name === entry.name)) return fail(`its own uninstaller did not remove it: ${out.join('')}`);
    say('the test program was removed by its own uninstaller, with the remote access audit\'s time limits');
    const facts = await runPsJson<U.LeftoverFacts>(U.WIN_LEFTOVER_FACTS_SCRIPT, { paths: U.pathsToTest(entry.location!, plan), folder: entry.location }, 300000);
    const arr = (x: unknown) => (Array.isArray(x) ? x : x ? [x] : []);
    const items = U.classifyLeftovers({ program: { name: entry.name, publisher: entry.publisher, folder: entry.location }, plan, facts: { exists: arr(facts.exists).map(String), sharedDlls: arr(facts.sharedDlls).map(String), pointing: arr(facts.pointing) }, others: after.map((e) => ({ name: e.name, publisher: e.publisher, location: e.location })) });
    say(`leftovers: ${items.map((i) => `${i.group}: ${i.label}${i.ticked ? ' [ticked]' : ''}`).join('; ')}`);
    const want = [(i: U.Leftover) => i.kind === 'folder' && i.label === appRoot, (i: U.Leftover) => i.kind === 'regkey' && /Zebrafinch Labs\\Zebrafinch Test App$/.test(i.label), (i: U.Leftover) => i.kind === 'regvalue' && i.label === 'ZebrafinchTray', (i: U.Leftover) => i.kind === 'shortcut', (i: U.Leftover) => i.kind === 'task', (i: U.Leftover) => i.kind === 'firewall', (i: U.Leftover) => i.kind === 'folder' && /Zebrafinch Test App$/.test(i.label) && /AppData/.test(i.label)];
    for (const [n, w] of want.entries()) if (!items.some((i) => w(i) && i.ticked)) fail(`leftover ${n} was not found and ticked`);
    const startMenu = { StartMenu: path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Start Menu', 'Programs'), CommonStartMenu: path.join(programData, 'Microsoft', 'Windows', 'Start Menu', 'Programs'), Desktop: path.join(os.homedir(), 'Desktop'), CommonDesktop: path.join(process.env.PUBLIC || 'C:\\Users\\Public', 'Desktop') };
    const job = U.quarantineJob(items.filter((i) => i.ticked), { stamp, programData, userData: tmp, startMenu });
    // A same-named startup entry that now starts something else (another program's) is left alone.
    const runItem = job.find((j) => j.kind === 'regvalue' && j.label === 'ZebrafinchTray');
    if (runItem) {
      const other = '"C:\\Other Maker\\other.exe" /tray';
      ps(`Set-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ZebrafinchTray -Value '${other}'`);
      const r1 = U.scriptOutcome(await U.runPsJob(U.WIN_QUARANTINE_SCRIPT, { items: [runItem] }, () => undefined, tmp));
      const still = ps(`(Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ZebrafinchTray).ZebrafinchTray`).stdout.trim();
      if (r1.done.length || !/changed after the scan/.test(r1.failed[0]?.why ?? '') || still !== other) fail(`a same-named startup entry of another program was removed: ${JSON.stringify(r1)} (${still})`);
      else say('a same-named startup entry that changed after the scan was left alone');
      ps(`Set-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ZebrafinchTray -Value '${String(runItem.value?.d).replace(/'/g, "''")}'`);
    }
    const q = U.scriptOutcome(await U.runPsJob(U.WIN_QUARANTINE_SCRIPT, { items: job }, () => undefined, tmp));
    if (q.failed.length || q.done.length !== job.length) fail(`not every leftover was quarantined: ${JSON.stringify(q.failed)}`);
    if (present() !== 'False,False,False,False,False,False,False') fail(`leftovers still there after the quarantine: ${present()}`);
    else say(`${job.length} leftovers moved to the quarantine (registry exported, task and rule saved)`);
    const rec: U.QRecord = { id: stamp, when: '', expires: '', platform, program: entry.name, dirs: [...new Set(job.filter((j) => j.to).map((j) => U.quarantineDirFor(j.to!, { platform, stamp, programData, userData: tmp })))], items: job.map((j) => ({ kind: j.kind, label: j.label, from: j.from, to: j.to, value: j.value, service: j.service, task: j.task, rule: j.rule })) };
    const bad = U.qRecordProblems(rec, platform, tmp, programData);
    if (bad.length) fail(`MendKit's own record was refused: ${bad}`);
    const b = U.scriptOutcome(await U.runPsJob(U.WIN_PUTBACK_SCRIPT, { items: rec.items.map((i, n) => ({ ...i, n })) }, () => undefined, tmp));
    if (b.failed.length || b.done.length !== rec.items.length) fail(`not everything was put back: ${JSON.stringify(b)}`);
    if (present() !== 'True,True,True,True,True,True,True') fail(`after Put back: ${present()}`);
    else say('Put back restored every leftover');
  } finally {
    ps(`Remove-Item -LiteralPath '${appRoot}' -Recurse -Force -ErrorAction SilentlyContinue; Remove-Item 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\ZebrafinchTestApp', 'HKLM:\\SOFTWARE\\Zebrafinch Labs' -Recurse -Force -ErrorAction SilentlyContinue; Remove-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name ZebrafinchTray -ErrorAction SilentlyContinue; Remove-Item (Join-Path ([Environment]::GetFolderPath('CommonPrograms')) 'Zebrafinch Test App.lnk') -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName 'Zebrafinch Test App Update' -Confirm:$false -ErrorAction SilentlyContinue; Remove-NetFirewallRule -Name ZebrafinchTestAppRule -ErrorAction SilentlyContinue; Remove-Item "$env:APPDATA\\Zebrafinch Test App" -Recurse -Force -ErrorAction SilentlyContinue; Remove-Item '${qdir}', 'D:\\MendKit Quarantine\\uninstall-${stamp}' -Recurse -Force -ErrorAction SilentlyContinue`);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  securityReal({ root: path.join(__dirname, '..', '..'), elevated: platform === 'win32' ? false : process.getuid?.() === 0, change: process.argv.includes('--change') }).catch((e) => fail(String(e)));
}
