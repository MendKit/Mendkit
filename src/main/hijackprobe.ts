/**
 * Reads what the Hijacked settings check judges (src/engine/hijack.ts), on Windows, macOS and Linux.
 * Only reads. No Electron here, so the real-machine checks in CI run it as the app does.
 */
import { execFile } from 'child_process';
import { X509Certificate } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { directBlob, DnsFact, Fix, HijackFacts, isIPv4, isIPv6, parseConnectionBlob, ProxyFact, RegOp, RegValue } from '../engine/hijack';
import { powershellScript } from './system';

const run = (file: string, args: string[], timeout = 20000): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve) =>
    execFile(file, args, { windowsHide: true, timeout, maxBuffer: 16 * 1024 * 1024 }, (e, out) => resolve({ code: e ? (typeof (e as any).code === 'number' ? (e as any).code : null) : 0, out: String(out ?? '') })),
  );
const readText = (f: string): string | null => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return null;
  }
};

export const WIN_HIJACK = `
$ErrorActionPreference = 'SilentlyContinue'
function Get-MkRegValue($k, $n) { try { $key = Get-Item -LiteralPath $k -ErrorAction Stop; $v = $key.GetValue($n, $null, 'DoNotExpandEnvironmentNames'); if ($null -eq $v) { return $null }; $t = [string]$key.GetValueKind($n); if ($v -is [byte[]]) { $v = [Convert]::ToBase64String($v) } elseif ($v -is [array]) { $v = $v -join ';' }; return @{ v = $v; t = $t } } catch { return $null } }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$o = @{ admin = $admin }
$o.dataBasePath = Get-MkRegValue 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters' 'DataBasePath'
$is = 'Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
$o.proxy = @(foreach ($h in 'HKCU', 'HKLM') { $k = "$($h):\\$is"; @{ hive = $h; key = $k; enable = (Get-MkRegValue $k 'ProxyEnable'); server = (Get-MkRegValue $k 'ProxyServer'); override = (Get-MkRegValue $k 'ProxyOverride'); pac = (Get-MkRegValue $k 'AutoConfigURL'); blob = (Get-MkRegValue "$k\\Connections" 'DefaultConnectionSettings') } })
$o.perUser = Get-MkRegValue 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' 'ProxySettingsPerUser'
$o.winhttp = Get-MkRegValue "HKLM:\\$is\\Connections" 'WinHttpSettings'
$o.env = @(foreach ($s in @(@{ w = 'this account''s environment variables'; k = 'HKCU:\\Environment' }, @{ w = 'the computer''s environment variables'; k = 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment' })) { foreach ($n in 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY') { $v = Get-MkRegValue $s.k $n; if ($v) { @{ where = $s.w; name = $n; value = [string]$v.v } } } })
$o.dns = @(foreach ($a in @(Get-NetAdapter | Where-Object { $_.Status -eq 'Up' })) { $g = $a.InterfaceGuid; @{ alias = $a.Name; desc = $a.InterfaceDescription; static4 = [string](Get-MkRegValue "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters\\Interfaces\\$g" 'NameServer').v; static6 = [string](Get-MkRegValue "HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip6\\Parameters\\Interfaces\\$g" 'NameServer').v; dhcp4 = [string](Get-NetIPInterface -InterfaceIndex $a.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue).Dhcp; current = @((Get-DnsClientServerAddress -InterfaceIndex $a.ifIndex).ServerAddresses) } })
$o.defender = $null
if (Get-Command Get-MpPreference -ErrorAction SilentlyContinue) {
  $mp = Get-MpPreference
  $st = Get-MpComputerStatus
  if ($mp) {
    $ex = @(); $na = $false
    foreach ($p in @(@{ t = 'Path'; v = $mp.ExclusionPath }, @{ t = 'Process'; v = $mp.ExclusionProcess }, @{ t = 'Extension'; v = $mp.ExclusionExtension }, @{ t = 'IpAddress'; v = $mp.ExclusionIpAddress })) { foreach ($x in @($p.v)) { if (-not $x) { continue }; if ("$x" -match '^N/A') { $na = $true } else { $ex += @{ type = $p.t; value = [string]$x; policy = $false } } } }
    foreach ($p in @(@{ t = 'Path'; k = 'Paths' }, @{ t = 'Process'; k = 'Processes' }, @{ t = 'Extension'; k = 'Extensions' }, @{ t = 'IpAddress'; k = 'IpAddresses' })) { $key = Get-Item -LiteralPath "HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Exclusions\\$($p.k)"; if ($key) { foreach ($n in $key.GetValueNames()) { $ex += @{ type = $p.t; value = [string]$n; policy = $true } } } }
    $off = @()
    foreach ($n in 'DisableAntiSpyware', 'DisableAntiVirus') { if ((Get-MkRegValue 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows Defender' $n).v -eq 1) { $off += $n } }
    foreach ($n in 'DisableRealtimeMonitoring', 'DisableBehaviorMonitoring', 'DisableOnAccessProtection', 'DisableIOAVProtection', 'DisableScriptScanning') { if ((Get-MkRegValue 'HKLM:\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Real-Time Protection' $n).v -eq 1) { $off += "Real-Time Protection: $n" } }
    $o.defender = @{ exclusions = $ex; na = $na; off = $off; mode = [string]$st.AMRunningMode }
  }
}
$o.ifeo = @()
foreach ($base in 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows NT\\CurrentVersion\\Image File Execution Options') { foreach ($k in @(Get-ChildItem -LiteralPath $base)) { $d = Get-MkRegValue "$base\\$($k.PSChildName)" 'Debugger'; if ($d -and $d.v) { $o.ifeo += @{ key = "$base\\$($k.PSChildName)"; exe = $k.PSChildName; name = 'Debugger'; value = [string]$d.v; t = $d.t } } } }
$spe = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\SilentProcessExit'
foreach ($k in @(Get-ChildItem -LiteralPath $spe)) { $m = Get-MkRegValue "$spe\\$($k.PSChildName)" 'MonitorProcess'; if ($m -and $m.v) { $o.ifeo += @{ key = "$spe\\$($k.PSChildName)"; exe = $k.PSChildName; name = 'MonitorProcess'; value = [string]$m.v; t = $m.t } } }
$wl = 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
$wu = 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon'
$o.winlogon = @(@{ hive = 'HKLM'; key = $wl; name = 'Shell'; value = (Get-MkRegValue $wl 'Shell') }, @{ hive = 'HKLM'; key = $wl; name = 'Userinit'; value = (Get-MkRegValue $wl 'Userinit') }, @{ hive = 'HKCU'; key = $wu; name = 'Shell'; value = (Get-MkRegValue $wu 'Shell') })
$o.appinit = @(foreach ($k in 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Windows', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows NT\\CurrentVersion\\Windows') { @{ dlls = [string](Get-MkRegValue $k 'AppInit_DLLs').v; load = ((Get-MkRegValue $k 'LoadAppInit_DLLs').v -eq 1) } })
$o.shortcuts = @()
$ws = New-Object -ComObject WScript.Shell
$dirs = @(@{ p = [Environment]::GetFolderPath('Desktop'); a = $false }, @{ p = [Environment]::GetFolderPath('CommonDesktopDirectory'); a = $true }, @{ p = [Environment]::GetFolderPath('Programs'); a = $false }, @{ p = [Environment]::GetFolderPath('CommonPrograms'); a = $true }, @{ p = (Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch'); a = $false })
foreach ($d in $dirs) { if (-not $d.p -or -not (Test-Path -LiteralPath $d.p)) { continue }; foreach ($f in @(Get-ChildItem -LiteralPath $d.p -Filter *.lnk -Recurse -Depth 3 -File)) { $l = $ws.CreateShortcut($f.FullName); $t = [string]$l.TargetPath; if ($t -match '\\\\(chrome|msedge|firefox|brave|opera|vivaldi|iexplore|chromium)\\.exe$' -or $f.BaseName -match '^(google |microsoft |mozilla )?(chrome|edge|firefox|brave|opera|vivaldi|internet explorer|chromium)( browser)?$') { $o.shortcuts += @{ file = $f.FullName; name = $f.BaseName; target = $t; args = [string]$l.Arguments; admin = $d.a } } } }
$o.certs = @(foreach ($s in 'LocalMachine', 'CurrentUser') { foreach ($c in @(Get-ChildItem "Cert:\\$s\\Root")) { @{ name = [string]$c.Subject; store = $s; thumb = [string]$c.Thumbprint } } })
$o.userRoots = @(Get-ChildItem 'HKCU:\\Software\\Microsoft\\SystemCertificates\\Root\\Certificates' | ForEach-Object { [string]$_.PSChildName })
$o.wmi = $null
if ($admin) { $o.wmi = @(); foreach ($c in @(Get-CimInstance -Namespace root\\subscription -ClassName CommandLineEventConsumer)) { $o.wmi += @{ name = [string]$c.Name; kind = 'command'; command = "$($c.ExecutablePath) $($c.CommandLineTemplate)".Trim() } }; foreach ($c in @(Get-CimInstance -Namespace root\\subscription -ClassName ActiveScriptEventConsumer)) { $o.wmi += @{ name = [string]$c.Name; kind = 'script'; command = "$($c.ScriptFileName) $($c.ScriptText)".Trim() } } }
$o.sshd = [string](Get-Service sshd -ErrorAction SilentlyContinue).Status
$o | ConvertTo-Json -Depth 6 -Compress
`;

/**
 * A list from PowerShell's JSON. Windows PowerShell 5.1 writes some arrays held in a hashtable as
 * {"value": [...], "Count": n} instead of [...], and a single item as the item itself.
 */
export const psList = (x: any): any[] => (Array.isArray(x) ? x : x === null || x === undefined ? [] : typeof x === 'object' && Array.isArray(x.value) && 'Count' in x ? x.value : [x]);
const list = psList;

/** The raw answer of the Windows probe, for the real-machine checks to show when something is missed. */
export const windowsHijackRaw = (): Promise<any> => powershellScript(WIN_HIJACK, 120000);
const sshKeys = (text: string | null): string[] =>
  (text ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => {
      const parts = l.split(/\s+/);
      const at = parts.findIndex((p) => /^(ssh-|ecdsa-|sk-)/.test(p));
      const type = at >= 0 ? parts[at] : parts[0];
      const comment = at >= 0 ? parts.slice(at + 2).join(' ') : '';
      return `${type} key${comment ? ` labelled "${comment}"` : ' with no label'}${at > 0 ? ' (with restrictions)' : ''}`;
    });

/** Windows: proxy facts from the per-user or machine Internet Settings values. */
export function winProxyFact(p: { hive: string; key: string; enable: RegValue | null; server: RegValue | null; override: RegValue | null; pac: RegValue | null; blob: RegValue | null }): ProxyFact | null {
  const blob = p.blob ? parseConnectionBlob(String(p.blob.v)) : null;
  const enabled = blob ? (blob.flags & 2) !== 0 : Number(p.enable?.v) === 1;
  const pacUrl = blob ? (blob.flags & 4 ? blob.pac || String(p.pac?.v ?? '') : '') : String(p.pac?.v ?? '');
  const autodetect = blob ? (blob.flags & 8) !== 0 : false;
  const server = (blob && blob.proxy) || String(p.server?.v ?? '');
  const ops: RegOp[] = [];
  if (Number(p.enable?.v) === 1) ops.push({ key: p.key, name: 'ProxyEnable', t: 'DWord', from: 1, to: 0 });
  if (p.pac) ops.push({ key: p.key, name: 'AutoConfigURL', t: p.pac.t, from: p.pac.v, to: null });
  if (p.blob && blob && blob.flags & 6) ops.push({ key: `${p.key}\\Connections`, name: 'DefaultConnectionSettings', t: 'Binary', from: String(p.blob.v), to: directBlob(String(p.blob.v)) });
  const user = p.hive === 'HKCU';
  return { id: user ? 'win-user' : 'win-machine', where: user ? "This account's internet settings" : "The computer's internet settings (all accounts)", enabled, server, bypass: String(p.override?.v ?? ''), pac: pacUrl, autodetect, fix: ops.length && (enabled || pacUrl) ? { kind: 'reg', ops } : undefined, admin: !user };
}

export function winHttpFact(v: RegValue | null, key: string): ProxyFact | null {
  if (!v) return null;
  const b = parseConnectionBlob(String(v.v));
  if (!b || !(b.flags & 2)) return null;
  return { id: 'winhttp', where: 'Windows services (WinHTTP)', enabled: true, server: b.proxy, bypass: b.bypass, pac: '', fix: { kind: 'reg', ops: [{ key, name: 'WinHttpSettings', t: 'Binary', from: String(v.v), to: directBlob(String(v.v)) }] }, admin: true };
}

/** The hosts file this system reads by default. */
export const hostsFilePath = (platform = process.platform): string => (platform === 'win32' ? path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'drivers', 'etc', 'hosts') : '/etc/hosts');

/**
 * Windows reads the hosts file from DataBasePath. The fix writes the usual folder as REG_EXPAND_SZ whatever type
 * malware used, because written as REG_SZ "%SystemRoot%" is never expanded and Windows would read nothing.
 */
export function hostsFolderFact(dbp: RegValue | null, systemRoot: string, env: Record<string, string | undefined> = process.env): HijackFacts['hostsFolder'] {
  if (!dbp) return null;
  const usual = path.win32.join(systemRoot, 'System32', 'drivers', 'etc');
  const expanded = String(dbp.v).replace(/%([^%]+)%/g, (_m: string, n: string) => env[n] ?? env[n.toUpperCase()] ?? (/^(systemroot|windir)$/i.test(n) ? systemRoot : `%${n}%`));
  if (path.win32.normalize(expanded).toLowerCase().replace(/\\$/, '') === usual.toLowerCase()) return null;
  return { value: expanded, usual, fix: { kind: 'reg', ops: [{ key: 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters', name: 'DataBasePath', t: dbp.t, tt: 'ExpandString', from: dbp.v, to: '%SystemRoot%\\System32\\drivers\\etc' }] } };
}

async function windowsFacts(base: HijackFacts): Promise<HijackFacts> {
  const r = await powershellScript(WIN_HIJACK, 120000);
  const f: HijackFacts = { ...base, proxies: null, dns: null, defender: null, ifeo: null, winlogon: null, appinit: null, shortcuts: null, certs: null, wmi: null };
  const root = process.env.SystemRoot || 'C:\\Windows';
  f.systemRoot = root;
  const usual = path.win32.join(root, 'System32', 'drivers', 'etc');
  const file = path.win32.join(usual, 'hosts');
  const text = readText(file);
  f.hosts = { file, text, admin: true, error: text === null ? 'it may be missing, or locked by security software' : undefined };
  if (!r) return f;
  f.hostsFolder = hostsFolderFact(r.dataBasePath as RegValue | null, root);
  const machineProxy = Number((r.perUser as RegValue | null)?.v) === 0;
  f.proxies = list(r.proxy)
    .filter((p: any) => p.hive === 'HKCU' || machineProxy)
    .map((p: any) => winProxyFact(p))
    .filter((p): p is ProxyFact => !!p);
  const wh = winHttpFact(r.winhttp as RegValue | null, 'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections');
  if (wh) f.proxies.push(wh);
  f.envProxies = list(r.env).map((e: any) => ({ where: String(e.where), name: String(e.name), value: String(e.value) }));
  f.dns = list(r.dns).map((a: any): DnsFact => {
    const manual = [...String(a.static4 ?? '').split(/[ ,]+/), ...String(a.static6 ?? '').split(/[ ,]+/)].filter((x) => isIPv4(x) || isIPv6(x));
    const current = list(a.current).map(String);
    // Typed-in IPv4 servers on an adapter whose own address is typed in too: there is no automatic DNS to go back to.
    const v4 = manual.some((x) => isIPv4(x));
    const dhcp = !v4 ? null : /^enabled$/i.test(String(a.dhcp4 ?? '')) ? true : /^disabled$/i.test(String(a.dhcp4 ?? '')) ? false : null;
    return { id: String(a.alias), where: `${a.alias} (${a.desc})`, manual, auto: current.filter((x) => !manual.includes(x)), dhcp, fix: manual.length ? ({ kind: 'win-dns', alias: String(a.alias), servers: manual } as Fix) : undefined, admin: true };
  });
  if (r.defender) {
    const ex = list(r.defender.exclusions).map((e: any) => ({ type: e.type, value: String(e.value), policy: !!e.policy }));
    const policy = new Set(ex.filter((e) => e.policy).map((e) => `${e.type}|${e.value.toLowerCase()}`));
    const exclusions = ex.filter((e) => e.policy || !policy.has(`${e.type}|${e.value.toLowerCase()}`));
    f.defender = { exclusions: r.defender.na && !exclusions.length ? null : exclusions, unreadable: !!r.defender.na, policyOff: list(r.defender.off).map(String), running: r.defender.mode ? !/not running|passive/i.test(String(r.defender.mode)) : null };
  }
  const seen = new Set<string>();
  f.ifeo = list(r.ifeo)
    .map((e: any) => ({ key: String(e.key), exe: String(e.exe), name: e.name === 'MonitorProcess' ? ('MonitorProcess' as const) : ('Debugger' as const), value: String(e.value), t: e.t === 'ExpandString' ? ('ExpandString' as const) : ('String' as const) }))
    .filter((e) => {
      // On 64-bit Windows the 32-bit view of this key is the same key: list each entry once.
      const k = `${e.exe.toLowerCase()}|${e.name}|${e.value}`;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
  f.winlogon = list(r.winlogon).map((w: any) => ({ hive: w.hive, key: String(w.key), name: w.name, value: w.value ?? null }));
  f.appinit = list(r.appinit).map((a: any) => ({ dlls: String(a.dlls ?? ''), load: !!a.load }));
  f.shortcuts = list(r.shortcuts).map((s: any) => ({ file: String(s.file), name: String(s.name), target: String(s.target), args: String(s.args ?? ''), admin: !!s.admin }));
  const userRoots = new Set(list(r.userRoots).map((t: any) => String(t).toUpperCase()));
  f.certs = list(r.certs).map((c: any) => ({ name: String(c.name), where: c.store === 'CurrentUser' ? 'Trusted roots for this account' : 'Trusted roots for the computer', added: c.store === 'CurrentUser' && userRoots.has(String(c.thumb).toUpperCase()) }));
  f.wmi = r.wmi === null || r.wmi === undefined ? null : list(r.wmi).map((w: any) => ({ name: String(w.name), kind: String(w.kind), command: String(w.command) }));
  const serverOn = r.sshd ? /running/i.test(String(r.sshd)) : false;
  const own = path.join(os.homedir(), '.ssh', 'authorized_keys');
  const adminKeys = path.win32.join(process.env.ProgramData || 'C:\\ProgramData', 'ssh', 'administrators_authorized_keys');
  f.ssh = [
    { file: own, keys: sshKeys(readText(own)), serverOn, own: true },
    { file: adminKeys, keys: sshKeys(readText(adminKeys)), serverOn, own: false },
  ];
  return f;
}

/** "Enabled: Yes / Server: x / Port: 8080 / URL: x" from networksetup. */
export function parseNetworksetup(out: string): Record<string, string> {
  const o: Record<string, string> = {};
  for (const l of out.split('\n')) {
    const m = /^([^:]+):\s*(.*)$/.exec(l.trim());
    if (m) o[m[1].trim().toLowerCase()] = m[2].trim();
  }
  return o;
}

/** Names of certificates with trust settings set by hand, from "security dump-trust-settings". */
export const trustSettingNames = (out: string): string[] => [...out.matchAll(/^Cert \d+:\s*(.+)$/gm)].map((m) => m[1].trim());

/** networksetup -getinfo: "DHCP Configuration" (automatic) or "Manual Configuration" (address typed in). */
export function macDhcp(info: string): boolean | null {
  const first = info.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  if (/^(DHCP|BOOTP) Configuration/i.test(first)) return true;
  if (/^Manual Configuration/i.test(first)) return false;
  return null;
}

/** NetworkManager: a family whose DNS was typed in, with its address typed in too (method manual), has no automatic DNS. */
export function nmDhcp(v4dns: boolean, v6dns: boolean, m4 = '', m6 = ''): boolean | null {
  const manual = (m: string) => /^(manual|disabled|link-local|shared)$/.test(m.trim());
  if ((v4dns && manual(m4)) || (v6dns && manual(m6))) return false;
  if (!m4.trim() && !m6.trim()) return null;
  return true;
}

async function macFacts(base: HijackFacts): Promise<HijackFacts> {
  const f: HijackFacts = { ...base, proxies: [], dns: [], shortcuts: null, certs: [], cron: [] };
  const ns = '/usr/sbin/networksetup';
  const services = (await run(ns, ['-listallnetworkservices'])).out
    .split('\n')
    .slice(1)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('*'));
  for (const svc of services) {
    const get = async (what: string) => parseNetworksetup((await run(ns, [what, svc])).out);
    const [web, secure, socks, pac, wpad] = await Promise.all(['-getwebproxy', '-getsecurewebproxy', '-getsocksfirewallproxy', '-getautoproxyurl', '-getproxyautodiscovery'].map(get));
    const on = (x: Record<string, string>) => /^yes$/i.test(x.enabled ?? '');
    const hp = (x: Record<string, string>) => (on(x) ? { host: x.server ?? '', port: x.port ?? '' } : undefined);
    const fix: Fix = { kind: 'mac-proxy', service: svc, web: hp(web), secure: hp(secure), socks: hp(socks), pac: on(pac) ? pac.url : undefined };
    const enabled = on(web) || on(secure) || on(socks);
    const server = [on(web) && `web ${web.server}:${web.port}`, on(secure) && `secure web ${secure.server}:${secure.port}`, on(socks) && `SOCKS ${socks.server}:${socks.port}`].filter(Boolean).join(', ');
    f.proxies!.push({ id: `mac:${svc}`, where: `${svc} (network service)`, enabled, server, bypass: '', pac: on(pac) ? pac.url ?? '' : '', autodetect: /on/i.test(wpad['auto proxy discovery'] ?? ''), fix: enabled || on(pac) ? fix : undefined, admin: true });
    const dns = (await run(ns, ['-getdnsservers', svc])).out.split('\n').map((s) => s.trim()).filter((s) => isIPv4(s) || isIPv6(s));
    if (dns.length) f.dns!.push({ id: `mac:${svc}`, where: `${svc} (network service)`, manual: dns, auto: [], dhcp: macDhcp((await run(ns, ['-getinfo', svc])).out), fix: { kind: 'mac-dns', service: svc, servers: dns }, admin: true });
  }
  // DNS servers in use (from the router unless typed in), for spotting a changed router.
  const scutil = (await run('/usr/sbin/scutil', ['--dns'])).out;
  const first = scutil.split(/resolver #\d+/)[1] ?? '';
  const inUse = [...first.matchAll(/nameserver\[\d+\]\s*:\s*(\S+)/g)].map((m) => m[1]);
  const typed = f.dns!.flatMap((d) => d.manual);
  if (inUse.some((x) => !typed.includes(x))) f.dns!.push({ id: 'mac:in-use', where: 'DNS servers in use', manual: [], auto: inUse, admin: false });
  for (const [args, where] of [[['dump-trust-settings'], "This account's trust settings"], [['dump-trust-settings', '-d'], "The computer's trust settings"]] as const) {
    for (const name of trustSettingNames((await run('/usr/bin/security', [...args])).out)) f.certs!.push({ name, where, added: true });
  }
  const own = path.join(os.homedir(), '.ssh', 'authorized_keys');
  const sshd = await run('/bin/launchctl', ['print', 'system/com.openssh.sshd']);
  f.ssh = [{ file: own, keys: sshKeys(readText(own)), serverOn: sshd.code === 0, own: true }];
  f.cron = await cronLines();
  return f;
}

async function cronLines(): Promise<{ where: string; line: string }[]> {
  const out: { where: string; line: string }[] = [];
  const clean = (t: string | null) => (t ?? '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  for (const l of clean((await run('crontab', ['-l'])).out)) out.push({ where: 'crontab of this account', line: l });
  for (const l of clean(readText('/etc/crontab'))) out.push({ where: '/etc/crontab', line: l });
  try {
    for (const n of fs.readdirSync('/etc/cron.d')) for (const l of clean(readText(path.join('/etc/cron.d', n)))) out.push({ where: `/etc/cron.d/${n}`, line: l });
  } catch {
    /* no cron.d */
  }
  return out;
}

/** The value of a key in an ini-style file such as kioslaverc. */
export function iniValue(text: string, group: string, key: string): string | null {
  let inGroup = false;
  for (const l of text.split(/\r?\n/)) {
    const g = /^\[(.+)\]\s*$/.exec(l.trim());
    if (g) inGroup = g[1] === group;
    else if (inGroup) {
      const m = /^([^=]+)=(.*)$/.exec(l);
      if (m && m[1].trim() === key) return m[2].trim();
    }
  }
  return null;
}

/** nmcli -t output: fields split on unescaped colons. */
export const nmFields = (line: string): string[] => line.split(/(?<!\\):/).map((x) => x.replace(/\\:/g, ':'));

/** Linux .desktop launchers that start a browser: the program part of Exec and its arguments. */
export function desktopLauncher(text: string, browsers: string[]): { name: string; target: string; args: string } | null {
  const lines = text.split(/\r?\n/);
  const exec = lines.find((l) => /^Exec=/.test(l));
  if (!exec) return null;
  const words = exec.slice(5).trim().split(/\s+/);
  const at = words.findIndex((w) => browsers.includes(path.basename(w.replace(/^"|"$/g, ''))));
  if (at < 0) return null;
  const name = (lines.find((l) => /^Name=/.test(l)) ?? 'Name=Browser').slice(5).trim();
  return { name, target: words.slice(0, at + 1).join(' '), args: words.slice(at + 1).join(' ') };
}

async function linuxFacts(base: HijackFacts, browsers: string[]): Promise<HijackFacts> {
  const f: HijackFacts = { ...base, proxies: [], dns: [], shortcuts: [], certs: [], cron: [], preload: null };
  const home = os.homedir();
  // Proxy: GNOME-family desktops (gsettings) and KDE Plasma (kioslaverc).
  const mode = await run('gsettings', ['get', 'org.gnome.system.proxy', 'mode']);
  if (mode.code === 0) {
    const m = mode.out.trim().replace(/^'|'$/g, '');
    const g = async (schema: string, key: string) => (await run('gsettings', ['get', schema, key])).out.trim().replace(/^'|'$/g, '');
    if (m === 'manual') {
      const host = await g('org.gnome.system.proxy.http', 'host');
      const port = await g('org.gnome.system.proxy.http', 'port');
      const shost = await g('org.gnome.system.proxy.socks', 'host');
      const server = host ? `${host}:${port}` : shost ? `socks ${shost}:${await g('org.gnome.system.proxy.socks', 'port')}` : (await g('org.gnome.system.proxy.https', 'host')) || '';
      f.proxies!.push({ id: 'gnome', where: 'Desktop network settings (GNOME)', enabled: true, server, bypass: '', pac: '', fix: { kind: 'gsettings', schema: 'org.gnome.system.proxy', key: 'mode', from: m, to: 'none' }, admin: false });
    } else if (m === 'auto') {
      const url = await g('org.gnome.system.proxy', 'autoconfig-url');
      f.proxies!.push({ id: 'gnome', where: 'Desktop network settings (GNOME)', enabled: false, server: '', bypass: '', pac: url, autodetect: !url, fix: url ? { kind: 'gsettings', schema: 'org.gnome.system.proxy', key: 'mode', from: m, to: 'none' } : undefined, admin: false });
    }
  }
  const kio = readText(path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'kioslaverc'));
  if (kio) {
    const type = iniValue(kio, 'Proxy Settings', 'ProxyType') ?? '0';
    const tool = (await run('sh', ['-c', 'command -v kwriteconfig6 || command -v kwriteconfig5'])).out.trim();
    if (type === '1' || type === '2')
      f.proxies!.push({ id: 'kde', where: 'Desktop network settings (KDE Plasma)', enabled: type === '1', server: type === '1' ? iniValue(kio, 'Proxy Settings', 'httpProxy') ?? '' : '', bypass: '', pac: type === '2' ? iniValue(kio, 'Proxy Settings', 'Proxy Config Script') ?? '' : '', fix: tool ? { kind: 'kde-proxy', tool, from: type, to: '0' } : undefined, admin: false });
  }
  for (const n of ['http_proxy', 'https_proxy', 'all_proxy', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']) if (process.env[n]) f.envProxies.push({ where: 'the session environment', name: n, value: process.env[n]! });
  for (const l of (readText('/etc/environment') ?? '').split('\n')) {
    const m = /^\s*(https?_proxy|all_proxy)\s*=\s*"?([^"]+)"?/i.exec(l);
    if (m) f.envProxies.push({ where: '/etc/environment', name: m[1], value: m[2] });
  }
  // DNS: NetworkManager connections, or resolv.conf when there is no NetworkManager.
  const active = await run('nmcli', ['-t', '-f', 'NAME,UUID,TYPE,DEVICE', 'connection', 'show', '--active']);
  if (active.code === 0) {
    for (const line of active.out.split('\n').filter(Boolean)) {
      const [name, uuid, type, device] = nmFields(line);
      if (!uuid || /loopback|bridge|tun|wireguard|vpn/.test(type)) continue;
      // -e no: IPv6 addresses come without their colons escaped.
      const vals = (await run('nmcli', ['-e', 'no', '-t', '-g', 'ipv4.dns,ipv4.ignore-auto-dns,ipv6.dns,ipv6.ignore-auto-dns,ipv4.method,ipv6.method', 'connection', 'show', uuid])).out.split('\n');
      const ips = (s: string | undefined) => (s ?? '').replace(/\\:/g, ':').split(/[,\s|]+/).filter((x) => isIPv4(x) || isIPv6(x));
      const dns4 = ips(vals[0]);
      const dns6 = ips(vals[2]);
      const cur = (await run('nmcli', ['-t', '-g', 'IP4.DNS,IP6.DNS', 'device', 'show', device])).out;
      const manual = [...dns4, ...dns6];
      const fix: Fix | undefined = manual.length ? { kind: 'nm-dns', uuid, name, device, v4: dns4.length ? { dns: dns4.join(','), ignore: (vals[1] ?? 'no').trim() || 'no' } : undefined, v6: dns6.length ? { dns: dns6.join(','), ignore: (vals[3] ?? 'no').trim() || 'no' } : undefined } : undefined;
      f.dns!.push({ id: uuid, where: `${name} (${device})`, manual, auto: ips(cur).filter((x) => !manual.includes(x)), dhcp: nmDhcp(dns4.length > 0, dns6.length > 0, vals[4], vals[5]), fix, admin: true });
    }
  } else {
    const ns = [...(readText('/etc/resolv.conf') ?? '').matchAll(/^nameserver\s+(\S+)/gm)].map((m) => m[1]);
    if (ns.length) f.dns!.push({ id: 'resolv', where: 'DNS in use (/etc/resolv.conf)', manual: [], auto: ns, admin: true });
  }
  // Launchers in this account's own folders, which win over the system's.
  for (const dir of [path.join(home, '.local', 'share', 'applications'), path.join(home, 'Desktop')]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.desktop'));
    } catch {
      continue;
    }
    for (const n of names) {
      const file = path.join(dir, n);
      const l = desktopLauncher(readText(file) ?? '', browsers);
      if (l) f.shortcuts!.push({ file, name: l.name, target: l.target, args: l.args, admin: false });
    }
  }
  for (const dir of ['/usr/local/share/ca-certificates', '/etc/pki/ca-trust/source/anchors', '/etc/pki/trust/anchors', '/etc/ca-certificates/trust-source/anchors']) {
    const walk = (d: string, depth: number): void => {
      let ents: fs.Dirent[] = [];
      try {
        ents = fs.readdirSync(d, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory() && depth < 3) walk(p, depth + 1);
        else if (e.isFile() || e.isSymbolicLink()) {
          let name = e.name;
          try {
            name = new X509Certificate(fs.readFileSync(p)).subject.replace(/\n/g, ', ');
          } catch {
            /* not a certificate file: listed by its file name */
          }
          f.certs!.push({ name, where: p, added: true });
        }
      }
    };
    walk(dir, 0);
  }
  const keyFiles = [path.join(home, '.ssh', 'authorized_keys'), path.join(home, '.ssh', 'authorized_keys2')];
  const active2 = await run('systemctl', ['is-active', 'ssh', 'sshd']);
  const serverOn = active2.code === null ? null : /^active$/m.test(active2.out);
  f.ssh = keyFiles.map((file) => ({ file, keys: sshKeys(readText(file)), serverOn, own: true }));
  f.cron = await cronLines();
  const pre = readText('/etc/ld.so.preload');
  f.preload = pre === null ? [] : pre.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  return f;
}

/** Reads everything the Hijacked settings check needs on this computer. Only reads. */
export async function readHijackFacts(opts: { elevated: boolean; browsers: string[] }): Promise<HijackFacts> {
  const platform = process.platform as HijackFacts['platform'];
  const base: HijackFacts = { platform, elevated: opts.elevated, hostname: os.hostname(), hosts: null, proxies: null, envProxies: [], dns: null, shortcuts: null, certs: null, ssh: null, cron: null };
  if (platform === 'win32') return windowsFacts(base);
  const text = readText('/etc/hosts');
  base.hosts = { file: '/etc/hosts', text, admin: true, error: text === null ? 'it is missing or cannot be read' : undefined };
  return platform === 'darwin' ? macFacts(base) : linuxFacts(base, opts.browsers);
}
