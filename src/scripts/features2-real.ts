/**
 * Real-machine checks for Hijacked settings, Drive encryption and recovery key, and the New build check.
 * Called at the end of windows-check, mac-check and linux-check, so it runs on GitHub's Windows and Mac
 * machines, its Ubuntu machine and in seven Linux distributions.
 *
 * Every probe reads this machine for real and must give sensible results. With `change` (CI only), the
 * fixes and their undo run for real on settings planted for the test, through MendKit's engine and root
 * shell as the app runs them: a hosts file line, a Linux launcher, and on Windows a proxy, a program
 * redirect, a Defender exclusion, a browser shortcut and DNS servers; on a Mac a proxy and DNS servers.
 * Each planted setting is removed again at the end, whatever happened.
 */
import { ChildProcess, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Engine } from '../engine/runner';
import { Catalog, CommandDef } from '../engine/types';
import * as H from '../engine/hijack';
import { encryptionChecks } from '../engine/encryption';
import { buildChecks } from '../engine/newbuild';
import { readHijackFacts, windowsHijackRaw } from '../main/hijackprobe';
import { readEncryptionFacts } from '../main/encryptionprobe';
import { readBuildFacts } from '../main/newbuildprobe';

const fail = (m: string) => {
  console.error(`FAIL: ${m}`);
  process.exitCode = 1;
};
const say = (m: string) => console.log(`  ${m}`);
const ps = (script: string) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout: 120000 });

export interface RealOptions {
  root: string;
  /** MendKit runs with administrator rights (Windows elevated, or root). */
  elevated: boolean;
  /** Starts a root shell when not elevated (sudo -n on CI machines). */
  privileged?: () => ChildProcess;
  /** Plant settings and fix them for real (CI machines only). */
  change: boolean;
}

/** Runs a shell line as root: directly when already root, otherwise with sudo -n. */
function asRoot(o: RealOptions, script: string): { code: number | null; out: string } {
  const r = o.elevated ? spawnSync('/bin/sh', ['-c', script], { encoding: 'utf8' }) : spawnSync('sudo', ['-n', '/bin/sh', '-c', script], { encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

export async function features2Real(o: RealOptions): Promise<void> {
  console.log('\n== Hijacked settings, drive encryption and the new build check on this machine');
  const lists = H.loadHijackLists(path.join(o.root, 'definitions'));
  const cat: Catalog = { platform: process.platform as Catalog['platform'], manager: null, recipes: [], tools: [], commands: new Map() };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-f2real-'));
  const eng = new Engine(cat, path.join(tmp, 'logs'), o.elevated ? undefined : o.privileged);
  const backups = path.join(tmp, 'backups');
  fs.mkdirSync(backups);
  const scan = async () => H.analyse(await readHijackFacts({ elevated: o.elevated, browsers: lists.browsers.linux }), lists);
  const find = (checks: H.CheckResult[], pred: (f: H.Finding) => boolean) => checks.flatMap((c) => c.findings).find(pred);
  const runStep = async (s: CommandDef | ReturnType<typeof H.undoStep>) => {
    const r = await eng.runSteps('f2', 'f2', 'command', [s], { elevated: o.elevated });
    const st = r.steps[0];
    if (st.status !== 'ok') say(`    ${st.status}: ${st.friendly.message} ${fs.readFileSync(r.logFile, 'utf8').slice(-1500)}`);
    return st;
  };
  /** Fixes one finding through the engine, checks the result, puts it back, checks again. */
  const roundTrip = async (what: string, finding: H.Finding | undefined, fixed: () => boolean, back: () => boolean) => {
    if (!finding?.fix) return fail(`${what}: the planted setting was not found by the scan`);
    say(`${what}: found as "${finding.title}" (${finding.level})`);
    const { step, record } = H.fixStep(process.platform, finding, 0, backups);
    const st = await runStep(step);
    if (st.status !== 'ok' || !fixed()) return fail(`${what}: the fix did not work (${st.status}: ${st.friendly.message})`);
    say(`${what}: fixed`);
    const un = await runStep(H.undoStep(record));
    if (un.status !== 'ok' || !back()) return fail(`${what}: putting it back did not work (${un.status}: ${un.friendly.message})`);
    say(`${what}: put back exactly`);
  };

  try {
    // 1. Every probe reads this machine.
    if (process.platform === 'win32') {
      const facts = await readHijackFacts({ elevated: o.elevated, browsers: [] });
      if (!facts.proxies?.some((p) => p.id === 'win-user')) fail(`this account's proxy settings were not read: ${JSON.stringify(facts.proxies)}`);
      if (!facts.winlogon?.some((w) => w.hive === 'HKLM' && w.name === 'Shell' && w.value)) fail(`the sign-in shell was not read: ${JSON.stringify(facts.winlogon)}`);
      if (!facts.dns?.length) fail('no network adapter was read for DNS');
    }
    const checks = await scan();
    for (const c of checks) say(`${c.level.padEnd(9)} ${c.name}: ${c.findings.map((f) => `${f.title} [${f.level}]`).join('; ') || c.message}`);
    const hosts = checks.find((c) => c.id === 'hosts');
    if (!hosts || hosts.level === 'skipped') fail('the hosts file could not be read');
    for (const id of process.platform === 'win32' ? ['proxy', 'dns', 'winlogon', 'ifeo'] : ['proxy', 'dns']) if (checks.find((c) => c.id === id)?.level === 'skipped') fail(`the ${id} check could not read this machine`);
    if (process.platform === 'win32' && checks.find((c) => c.id === 'winlogon')?.findings.length) fail('a clean machine shows a changed sign-in shell');
    const enc = await readEncryptionFacts({ elevated: o.elevated });
    for (const c of encryptionChecks(enc)) say(`encryption: ${c.level.padEnd(9)} ${c.title}`);
    if (process.platform === 'win32' && o.elevated && !enc.win?.volumes) fail('BitLocker volumes could not be read with administrator rights');
    if (process.platform === 'darwin' && enc.mac?.filevault === 'unknown') fail('FileVault state could not be read');
    if (process.platform === 'linux' && enc.linux?.luks === null && spawnSync('lsblk', ['--version']).status === 0) fail('lsblk is here but encrypted drives could not be listed');
    if (process.platform !== 'darwin') {
      const b = await readBuildFacts({ elevated: o.elevated });
      for (const c of buildChecks(b)) say(`new build: ${c.level.padEnd(9)} ${c.title}`);
      if (process.platform === 'win32' && (!b.memory?.length || !b.gpus || !b.disks?.length || !b.firmware)) fail(`the new build check could not read this machine: ${JSON.stringify({ memory: b.memory?.length, gpus: b.gpus?.length, disks: b.disks?.length, firmware: !!b.firmware })}`);
      if (process.platform === 'linux' && b.disks === null && spawnSync('lsblk', ['--version']).status === 0) fail('the new build check could not list the drives');
    }
    if (!o.change) return;

    // 2. Hosts file: a planted redirect is found, taken out, and put back.
    const hostsFile = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts';
    const original = fs.readFileSync(hostsFile);
    const planted = `${original.toString('utf8').replace(/\s*$/, '')}${os.EOL}203.0.113.77 www.mendkit-hijack-test.example.com${os.EOL}`;
    const write = (text: Buffer | string) => {
      if (process.platform === 'win32' || o.elevated) return fs.writeFileSync(hostsFile, text);
      const f = path.join(tmp, 'hosts-write');
      fs.writeFileSync(f, text);
      const r = asRoot(o, `cat '${f}' > /etc/hosts`);
      if (r.code !== 0) throw new Error(`could not write /etc/hosts as root: ${r.out}`);
    };
    const hasLine = (re: RegExp) => re.test(fs.readFileSync(hostsFile, 'utf8'));
    let rootOk = process.platform === 'win32' || o.elevated || asRoot(o, 'true').code === 0;
    if (!rootOk) say('hosts file: skipped, sudo needs a password on this machine');
    else {
      try {
        write(planted);
        // A name that is not a well-known site, sent to a server set by hand: offered, not ticked.
        const f = find(await scan(), (x) => x.id === 'hosts:other' && x.items.some((i) => i.includes('mendkit-hijack-test')));
        if (f?.ticked) fail('a hosts line for a name that is not a well-known site was ticked for removal');
        // Adware marks the hosts file hidden, system and read-only so it cannot be cleaned: fixed and put back anyway, marks kept.
        // One attrib call for all three: attrib will not change a hidden or system file unless told both together.
        const attrib = (...a: string[]) => spawnSync('attrib.exe', [...a, hostsFile], { encoding: 'utf8' });
        const marks = () => (spawnSync('attrib.exe', [hostsFile], { encoding: 'utf8' }).stdout ?? '').slice(0, 12);
        if (process.platform === 'win32') {
          attrib('+h', '+s', '+r');
          if (!/R/.test(marks()) || !/S/.test(marks()) || !/H/.test(marks())) fail(`could not mark the hosts file hidden, system and read-only for the test: "${marks()}"`);
        }
        try {
          await roundTrip('hosts file', f, () => hasLine(/^# Taken out by MendKit [\d-]+: 203\.0\.113\.77 www\.mendkit-hijack-test/m), () => hasLine(/^203\.0\.113\.77 www\.mendkit-hijack-test/m) && !hasLine(/Taken out by MendKit/));
          if (process.platform === 'win32' && !/R/.test(marks()) || process.platform === 'win32' && !/S/.test(marks()) || process.platform === 'win32' && !/H/.test(marks())) fail(`the hosts file lost its hidden, system or read-only mark: "${marks()}"`);
        } finally {
          if (process.platform === 'win32') attrib('-h', '-s', '-r');
        }
      } finally {
        write(original);
        if (!fs.readFileSync(hostsFile).equals(original)) fail('the hosts file was not put back as it was before the test');
      }
    }

    // 3. Linux: a launcher with a website added, in this account's own applications folder.
    if (process.platform === 'linux') {
      const dir = path.join(os.homedir(), '.local', 'share', 'applications');
      const file = path.join(dir, 'mendkit-test-firefox.desktop');
      const text = '[Desktop Entry]\nType=Application\nName=Firefox test\nExec=firefox %u http://www.mendkit-hijack-test.example.com\n';
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, text);
      try {
        const f = find(await scan(), (x) => x.check === 'shortcuts' && x.items.includes(file));
        await roundTrip('browser launcher', f, () => fs.readFileSync(file, 'utf8').includes('Exec=firefox %u\n'), () => fs.readFileSync(file, 'utf8') === text);
      } finally {
        fs.rmSync(file, { force: true });
      }
    }

    // 4. Windows: proxy, program redirect, Defender exclusion, browser shortcut and DNS.
    if (process.platform === 'win32') await windowsRoundTrips(o, scan, find, roundTrip, tmp, async (st) => (await eng.runSteps('f2', 'f2', 'command', [st], { elevated: o.elevated })).steps[0]);

    // 5. Mac: a proxy and DNS servers on the first network service.
    if (process.platform === 'darwin' && rootOk) await macRoundTrips(o, scan, find, roundTrip);
  } catch (e) {
    fail(`features2 real-machine checks: ${(e as Error).stack ?? e}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

type Scan = () => Promise<H.CheckResult[]>;
type Find = (c: H.CheckResult[], p: (f: H.Finding) => boolean) => H.Finding | undefined;
type RoundTrip = (what: string, f: H.Finding | undefined, fixed: () => boolean, back: () => boolean) => Promise<void>;

async function windowsRoundTrips(o: RealOptions, scan: Scan, find: Find, roundTrip: RoundTrip, tmp: string, runStepRaw: (s: CommandDef | ReturnType<typeof H.undoStep>) => Promise<import('../engine/types').StepResult>): Promise<void> {
  if (!o.elevated) return say('Windows fixes: skipped, MendKit is not running as administrator here');
  const get = (script: string) => ps(`$ErrorActionPreference='SilentlyContinue'; ${script}`).stdout.trim();
  const IS = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

  // Proxy for this account: a local adware-style proxy, with the connection settings blob switched to proxy.
  const saved = get(`$k = Get-Item -LiteralPath '${IS}'; $c = Get-Item -LiteralPath '${IS}\\Connections'; @{ e = $k.GetValue('ProxyEnable'); s = $k.GetValue('ProxyServer'); b = $(if ($c.GetValue('DefaultConnectionSettings')) { [Convert]::ToBase64String($c.GetValue('DefaultConnectionSettings')) } else { $null }) } | ConvertTo-Json -Compress`);
  const before = JSON.parse(saved || '{}');
  try {
    const r = ps(`Set-ItemProperty -LiteralPath '${IS}' -Name ProxyEnable -Value 1 -Type DWord; Set-ItemProperty -LiteralPath '${IS}' -Name ProxyServer -Value '127.0.0.1:8877'; $b = (Get-Item -LiteralPath '${IS}\\Connections').GetValue('DefaultConnectionSettings'); if ($b) { $b[8] = 3; Set-ItemProperty -LiteralPath '${IS}\\Connections' -Name DefaultConnectionSettings -Value $b -Type Binary }`);
    if (r.status !== 0) throw new Error(`could not plant a proxy: ${r.stderr}`);
    const now = () => Number(get(`(Get-Item -LiteralPath '${IS}').GetValue('ProxyEnable')`));
    const checks = await scan();
    const f = find(checks, (x) => x.id === 'proxy:win-user');
    if (!f) {
      // Show what was planted and what the probe read, so a failure here can be understood from the log.
      say(`planted: ${get(`$k = Get-Item -LiteralPath '${IS}'; $c = Get-Item -LiteralPath '${IS}\\Connections'; @{ e = $k.GetValue('ProxyEnable'); s = $k.GetValue('ProxyServer'); b = $(if ($c.GetValue('DefaultConnectionSettings')) { [Convert]::ToBase64String($c.GetValue('DefaultConnectionSettings')) } else { $null }) } | ConvertTo-Json -Compress`)}`);
      const facts = await readHijackFacts({ elevated: true, browsers: [] });
      say(`read: ${JSON.stringify(facts.proxies)}`);
      const raw = await windowsHijackRaw();
      say(`raw keys: ${Object.keys(raw ?? {}).join(', ')}; raw proxy: ${JSON.stringify(raw?.proxy).slice(0, 1500)}`);
      say(`proxy check: ${JSON.stringify(checks.find((c) => c.id === 'proxy'))}`);
    }
    await roundTrip('proxy for this account', f, () => now() === 0, () => now() === 1);
  } finally {
    ps(`Set-ItemProperty -LiteralPath '${IS}' -Name ProxyEnable -Value ${Number(before.e) || 0} -Type DWord; ${before.s ? `Set-ItemProperty -LiteralPath '${IS}' -Name ProxyServer -Value '${String(before.s).replace(/'/g, "''")}'` : `Remove-ItemProperty -LiteralPath '${IS}' -Name ProxyServer -ErrorAction SilentlyContinue`}; ${before.b ? `Set-ItemProperty -LiteralPath '${IS}\\Connections' -Name DefaultConnectionSettings -Value ([Convert]::FromBase64String('${before.b}')) -Type Binary` : ''}`);
  }

  // A program redirect (Image File Execution Options), as malware sets on antivirus tools.
  const IFEO = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options\\mendkit-hijack-test.exe';
  try {
    ps(`New-Item -Path '${IFEO}' -Force | Out-Null; Set-ItemProperty -LiteralPath '${IFEO}' -Name Debugger -Value 'C:\\mendkit-test\\notreal.exe'`);
    const dbg = () => get(`(Get-Item -LiteralPath '${IFEO}').GetValue('Debugger')`);
    const f = find(await scan(), (x) => x.check === 'ifeo' && x.title.startsWith('mendkit-hijack-test.exe'));
    await roundTrip('program redirect', f, () => dbg() === '', () => dbg() === 'C:\\mendkit-test\\notreal.exe');
  } finally {
    ps(`Remove-Item -LiteralPath '${IFEO}' -Recurse -Force -ErrorAction SilentlyContinue`);
  }

  // The same redirect written as REG_EXPAND_SZ (%windir%...), as it often is: found, fixed, and put back with its type.
  try {
    ps(`New-Item -Path '${IFEO}' -Force | Out-Null; New-ItemProperty -LiteralPath '${IFEO}' -Name Debugger -PropertyType ExpandString -Value '%windir%\\mendkit-test\\notreal.exe' -Force | Out-Null`);
    const raw = () => get(`$k = Get-Item -LiteralPath '${IFEO}'; "$($k.GetValueKind('Debugger'))|$($k.GetValue('Debugger', $null, 'DoNotExpandEnvironmentNames'))"`);
    const f = find(await scan(), (x) => x.check === 'ifeo' && x.title.startsWith('mendkit-hijack-test.exe'));
    await roundTrip('program redirect (REG_EXPAND_SZ)', f, () => !/notreal/.test(raw()), () => raw() === 'ExpandString|%windir%\\mendkit-test\\notreal.exe');
  } finally {
    ps(`Remove-Item -LiteralPath '${IFEO}' -Recurse -Force -ErrorAction SilentlyContinue`);
  }

  // A registry fix that cannot write its second value puts the first one back and says so.
  const RB = 'HKCU:\\Software\\MendKitReviewTest';
  try {
    ps(`New-Item -Path '${RB}' -Force | Out-Null; New-ItemProperty -LiteralPath '${RB}' -Name A -PropertyType DWord -Value 1 -Force | Out-Null`);
    const bad: H.Finding = { id: 'x', check: 'proxy', level: 'problem', title: 'Roll-back test', message: '', items: [], admin: false, ticked: true, fix: { kind: 'reg', ops: [{ key: RB, name: 'A', t: 'DWord', from: 1, to: 0 }, { key: RB, name: 'B', t: 'DWord', from: null, to: 'not a number' }] } };
    const st = await runStepRaw(H.fixStep('win32', bad, 0, path.join(tmp)).step);
    const a = get(`(Get-Item -LiteralPath '${RB}').GetValue('A')`);
    const b = get(`(Get-Item -LiteralPath '${RB}').GetValue('B')`);
    if (st.status === 'ok' || a !== '1' || b !== '' || !/put back the ones it had already written/.test(st.friendly.message)) fail(`a registry fix that failed half-way was not rolled back: ${st.status}, A=${a}, B=${b}, ${st.friendly.message}`);
    else say('registry fix that fails half-way: rolled back');
  } finally {
    ps(`Remove-Item -LiteralPath '${RB}' -Recurse -Force -ErrorAction SilentlyContinue`);
  }

  // DataBasePath set by malware as REG_SZ: put back as REG_EXPAND_SZ (REG_SZ "%SystemRoot%" would never expand).
  const TP = 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters';
  const dbWas = get(`$k = Get-Item -LiteralPath '${TP}'; "$($k.GetValueKind('DataBasePath'))|$($k.GetValue('DataBasePath', $null, 'DoNotExpandEnvironmentNames'))"`);
  try {
    const tmpEtc = path.join(tmp, 'etc');
    fs.mkdirSync(tmpEtc, { recursive: true });
    ps(`New-ItemProperty -LiteralPath '${TP}' -Name DataBasePath -PropertyType String -Value '${tmpEtc.replace(/'/g, "''")}' -Force | Out-Null`);
    const kind = () => get(`$k = Get-Item -LiteralPath '${TP}'; "$($k.GetValueKind('DataBasePath'))|$($k.GetValue('DataBasePath', $null, 'DoNotExpandEnvironmentNames'))"`);
    const f = find(await scan(), (x) => x.id === 'hosts:folder');
    await roundTrip('hosts folder (DataBasePath)', f, () => kind() === 'ExpandString|%SystemRoot%\\System32\\drivers\\etc', () => kind() === `String|${tmpEtc}`);
  } finally {
    const [k, v] = dbWas.split('|');
    ps(`New-ItemProperty -LiteralPath '${TP}' -Name DataBasePath -PropertyType ${k === 'String' ? 'String' : 'ExpandString'} -Value '${(v || '%SystemRoot%\\System32\\drivers\\etc').replace(/'/g, "''")}' -Force | Out-Null`);
    if (get(`$k = Get-Item -LiteralPath '${TP}'; "$($k.GetValueKind('DataBasePath'))|$($k.GetValue('DataBasePath', $null, 'DoNotExpandEnvironmentNames'))"`) !== dbWas) fail(`DataBasePath was not put back as it was before the test (${dbWas})`);
  }

  // A Defender exclusion, when Defender is here.
  const EX = 'C:\\MendKitExclusionTest';
  const added = ps(`Add-MpPreference -ExclusionPath '${EX}' -ErrorAction Stop`);
  if (added.status !== 0) say(`Defender exclusion: skipped, Defender cannot be changed here (${added.stderr.trim().split('\n')[0]})`);
  else {
    try {
      const has = () => get(`(Get-MpPreference).ExclusionPath -contains '${EX}'`) === 'True';
      const f = find(await scan(), (x) => x.check === 'defender' && x.title.endsWith(EX));
      await roundTrip('Defender exclusion', f, () => !has(), () => has());
    } finally {
      ps(`Remove-MpPreference -ExclusionPath '${EX}' -ErrorAction SilentlyContinue`);
    }
  }

  // A browser shortcut on this account's desktop with a website added.
  const desk = get("[Environment]::GetFolderPath('Desktop')");
  const lnk = path.join(desk, 'Google Chrome.lnk');
  const existed = fs.existsSync(lnk);
  const keep = path.join(tmp, 'kept.lnk');
  if (existed) fs.copyFileSync(lnk, keep);
  const args = () => get(`(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}').Arguments`);
  try {
    ps(`$s = (New-Object -ComObject WScript.Shell).CreateShortcut('${lnk.replace(/'/g, "''")}'); $s.TargetPath = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'; $s.Arguments = '--profile-directory=Default http://www.mendkit-hijack-test.example.com'; $s.Save()`);
    const f = find(await scan(), (x) => x.check === 'shortcuts' && x.items.includes(lnk));
    await roundTrip('browser shortcut', f, () => args() === '--profile-directory=Default', () => args() === '--profile-directory=Default http://www.mendkit-hijack-test.example.com');
  } finally {
    if (existed) fs.copyFileSync(keep, lnk);
    else fs.rmSync(lnk, { force: true });
  }

  // DNS typed in by hand on the connected adapter (public servers, so the machine stays online).
  // The adapter with the default route: on Azure an accelerated-networking adapter is up but has no IP of its own.
  const alias = get("(Get-NetIPConfiguration | Where-Object { $_.IPv4DefaultGateway } | Select-Object -First 1).InterfaceAlias");
  if (!alias) return say('DNS: skipped, no connected adapter');
  const guid = get(`(Get-NetAdapter -Name '${alias}').InterfaceGuid`);
  const reg = `HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\${guid}`;
  const before4 = get(`(Get-Item -LiteralPath '${reg}').GetValue('NameServer')`);
  const staticDns = () => get(`(Get-Item -LiteralPath '${reg}').GetValue('NameServer')`);
  try {
    const r = ps(`Set-DnsClientServerAddress -InterfaceAlias '${alias}' -ServerAddresses @('1.1.1.1','8.8.8.8') -ErrorAction Stop`);
    if (r.status !== 0) throw new Error(`could not set DNS on ${alias}: ${r.stderr}`);
    const f = find(await scan(), (x) => x.id === `dns:${alias}`);
    if (!f) {
      const raw = await windowsHijackRaw();
      say(`raw dns: ${JSON.stringify(raw?.dns).slice(0, 2000)}`);
    }
    if (f && f.fix && (f as any).fix.kind === 'win-dns') {
      // Set by hand again after the fix: the undo leaves the new servers alone.
      const { step, record } = H.fixStep('win32', f, 5, tmp);
      if ((await runStepRaw(step)).status === 'ok') {
        ps(`Set-DnsClientServerAddress -InterfaceAlias '${alias}' -ServerAddresses @('9.9.9.9') -ErrorAction Stop`);
        const un = await runStepRaw(H.undoStep(record));
        if (un.status === 'ok' || staticDns() !== '9.9.9.9') fail(`the DNS undo overwrote servers set after the fix: ${un.status}, now ${staticDns()}`);
        else say('DNS undo: leaves servers set after the fix alone');
        ps(`Set-DnsClientServerAddress -InterfaceAlias '${alias}' -ServerAddresses @('1.1.1.1','8.8.8.8') -ErrorAction Stop`);
      }
    }
    await roundTrip(`DNS on ${alias}`, f, () => staticDns() === '', () => /^1\.1\.1\.1[ ,]8\.8\.8\.8$/.test(staticDns()));
  } finally {
    ps(before4 ? `Set-DnsClientServerAddress -InterfaceAlias '${alias}' -ServerAddresses @(${before4.split(/[ ,]+/).map((x) => `'${x}'`).join(',')})` : `Set-DnsClientServerAddress -InterfaceAlias '${alias}' -ResetServerAddresses`);
  }
}

async function macRoundTrips(o: RealOptions, scan: Scan, find: Find, roundTrip: RoundTrip): Promise<void> {
  const ns = (...args: string[]) => spawnSync('/usr/sbin/networksetup', args, { encoding: 'utf8' }).stdout;
  const svc = ns('-listallnetworkservices').split('\n').slice(1).map((s) => s.trim()).find((s) => s && !s.startsWith('*'));
  if (!svc) return say('Mac network settings: skipped, no network service');
  const q = `'${svc.replace(/'/g, `'\\''`)}'`;
  const was = ns('-getwebproxy', svc);
  const dnsWas = ns('-getdnsservers', svc).split('\n').map((s) => s.trim()).filter((s) => /^[\d.:a-f]+$/i.test(s));
  try {
    if (asRoot(o, `/usr/sbin/networksetup -setwebproxy ${q} 127.0.0.1 8877`).code !== 0) throw new Error('could not plant a proxy');
    const on = () => /Enabled: Yes/.test(ns('-getwebproxy', svc));
    const f = find(await scan(), (x) => x.id === `proxy:mac:${svc}`);
    await roundTrip(`proxy on ${svc}`, f, () => !on(), () => on() && /Server: 127\.0\.0\.1/.test(ns('-getwebproxy', svc)));
  } finally {
    asRoot(o, /Enabled: Yes/.test(was) ? `/usr/sbin/networksetup -setwebproxy ${q} '${/Server: (.*)/.exec(was)?.[1] ?? ''}' '${/Port: (.*)/.exec(was)?.[1] ?? ''}'` : `/usr/sbin/networksetup -setwebproxystate ${q} off`);
  }
  try {
    if (asRoot(o, `/usr/sbin/networksetup -setdnsservers ${q} 1.1.1.1 8.8.8.8`).code !== 0) throw new Error('could not plant DNS servers');
    const dns = () => ns('-getdnsservers', svc);
    const f = find(await scan(), (x) => x.id === `dns:mac:${svc}`);
    await roundTrip(`DNS on ${svc}`, f, () => /aren't any DNS Servers/i.test(dns()), () => /1\.1\.1\.1\s+8\.8\.8\.8/.test(dns()));
  } finally {
    asRoot(o, `/usr/sbin/networksetup -setdnsservers ${q} ${dnsWas.length ? dnsWas.join(' ') : 'empty'}`);
  }
}

/** For the real-machine scripts: the root shell MendKit's engine uses on a CI machine (sudo with no password). */
export const sudoShell = (sudo = 'sudo') => () => spawn(sudo, ['-n', '/bin/sh', '-s'], { stdio: 'pipe' });
