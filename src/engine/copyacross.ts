import * as fs from 'fs';
import * as path from 'path';
import { ChangeRecord, FileChange, mkdirRecorded, PathEnv, readJournal, recordProblems, saveRecord, SECRET_FILE, SECRET_KEY, SECRET_VALUE, sha256, thisComputer, undoRecord, writeJournal } from './appsettings';
import { ItemSpec, stagedFiles } from './migrate';
import { PathMap, rewritePath } from './pathmap';
import { ApplyOp, normKey, RegKeyDump, RegistryIO, RegType, UndoValue } from './registry';
import { approvedData } from './wintools';

/**
 * Copy a program across (Technician mode, Windows), for programs with no installer source that look safe to
 * copy: the 'copy' verdict. Like PCmover, MendKit finds what the program needs on the old computer, copies it
 * over the encrypted link, puts it in place on the new computer with paths rewritten, switches its startup
 * entries off at first, and test-starts it. Everything it adds is recorded, so the Undo Center (or one click
 * when the test fails) removes exactly that and nothing else.
 *
 * It never moves services or drivers: a program that has one is refused here and given the 'manual' verdict.
 * On the new computer nothing is ever replaced: if the program's folder or its registry keys are already
 * there, the copy is refused; a value or file that exists is kept.
 */

export interface Shortcut {
  /** Start menu or Desktop, for this account or all accounts. */
  where: 'StartMenu' | 'CommonStartMenu' | 'Desktop' | 'CommonDesktop';
  /** Path below that folder, ending in .lnk. */
  rel: string;
  target: string;
  args: string;
  workdir: string;
  icon: string;
  desc: string;
}

export interface CopyPlan {
  format: 1;
  name: string;
  version: string;
  publisher: string;
  /** The program's folder on the old computer. */
  folder: string;
  folderBytes: number;
  folderFiles: number;
  mainExe: string;
  /** Registry keys (the uninstall entry, the maker's keys, App Paths, COM classes, file types, shell handlers), values as they are. */
  dumps: RegKeyDump[];
  /** The keys at the top of what is recreated; none may exist on the new computer. */
  topKeys: string[];
  /** Run entries (registry startup), recreated switched off. */
  runs: { key: string; n: string; t: RegType; d: string }[];
  services: { name: string; display: string; path: string; kernel: boolean }[];
  tasks: { name: string; xml: string; needsPassword: boolean }[];
  firewall: { name: string; display: string; direction: string; action: string; profile: string; protocol: string; localPort: string; remotePort: string; program: string; enabled: boolean }[];
  /** Its folders in AppData and ProgramData. */
  folders: { base: 'APPDATA' | 'LOCALAPPDATA' | 'PROGRAMDATA'; name: string; path: string; bytes: number; files: number }[];
  shortcuts: Shortcut[];
  /** What the old computer's folders were, for rewriting paths. */
  home: string;
  sid: string;
  truncated: boolean;
}

/**
 * The plan probe: reads, never changes. Input (MK_IN): the program's name, maker, folder and uninstall key.
 * Output (MK_OUT): a CopyPlan without its format field.
 */
export const COPY_PLAN_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$in = Get-Content -LiteralPath $env:MK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
$folder = ([string]$in.folder).TrimEnd('\')
$like = $folder + '\'
function MkIn($s) { if (-not $s) { return $false }; $t = ([string]$s).Trim().Trim('"'); return $t.StartsWith($like, [StringComparison]::OrdinalIgnoreCase) -or ([string]$s).IndexOf($like, [StringComparison]::OrdinalIgnoreCase) -ge 0 }
function MkBase($h) { if ($h -eq 'HKLM') { [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::LocalMachine, [Microsoft.Win32.RegistryView]::Registry64) } else { [Microsoft.Win32.RegistryKey]::OpenBaseKey([Microsoft.Win32.RegistryHive]::CurrentUser, [Microsoft.Win32.RegistryView]::Registry64) } }
function MkOpen($k) { $i = $k.IndexOf('\'); (MkBase $k.Substring(0, $i)).OpenSubKey($k.Substring($i + 1), $false) }
function MkGet($key, $n) {
  $kind = $key.GetValueKind($n); $v = $key.GetValue($n, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  switch ($kind.ToString()) {
    'String' { @{ t = 'String'; d = [string]$v } } 'ExpandString' { @{ t = 'ExpandString'; d = [string]$v } } 'MultiString' { @{ t = 'MultiString'; d = @([string[]]$v) } }
    'DWord' { @{ t = 'DWord'; d = [uint32][BitConverter]::ToUInt32([BitConverter]::GetBytes([int32]$v), 0) } } 'QWord' { @{ t = 'QWord'; d = ([uint64][BitConverter]::ToUInt64([BitConverter]::GetBytes([int64]$v), 0)).ToString() } }
    'Binary' { @{ t = 'Binary'; d = [Convert]::ToBase64String([byte[]]$v) } } default { if ($v -is [byte[]]) { @{ t = 'None'; d = [Convert]::ToBase64String([byte[]]$v) } } else { @{ t = 'None'; d = '' } } }
  }
}
$dumps = New-Object System.Collections.ArrayList; $tops = New-Object System.Collections.ArrayList; $script:count = 0; $script:cut = $false
$secretV = [regex]::new($in.secretValue, 'IgnoreCase'); $secretK = [regex]::new($in.secretKey, 'IgnoreCase')
function MkDump($k) {
  if ($script:cut) { return }
  $key = MkOpen $k; if ($null -eq $key) { return }
  try {
    $vals = New-Object System.Collections.ArrayList
    foreach ($n in $key.GetValueNames()) { if ($secretV.IsMatch($n)) { continue }; if ($key.GetValueKind($n).ToString() -eq 'Unknown') { continue }; $v = MkGet $key $n; [void]$vals.Add(@{ n = $n; t = $v.t; d = $v.d }) }
    $script:count += $vals.Count; if ($script:count -gt 20000) { $script:cut = $true; return }
    [void]$dumps.Add(@{ key = $k; values = @($vals) })
    foreach ($s in $key.GetSubKeyNames()) { if (-not $secretK.IsMatch($s)) { MkDump "$k\$s" } }
  } finally { $key.Close() }
}
function MkTop($k) { foreach ($t in $tops) { if ($k.StartsWith("$t\", [StringComparison]::OrdinalIgnoreCase) -or $k -ieq $t) { return } }; [void]$tops.Add($k); MkDump $k }
# The uninstall entry, so the program is listed in Apps and features.
$un = if ($in.hive -eq 'HKCU') { 'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall' } elseif ($in.wow) { 'HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall' } else { 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall' }
MkTop "$un\$($in.key)"
# The maker's keys: Software\<product>, or Software\<maker>\<product> (never a maker's whole key).
$skip = '^(Microsoft|Classes|Policies|WOW6432Node|RegisteredApplications|Clients|Intel|NVIDIA|AMD|Google|Mozilla|Apple Inc\.|Oracle|Adobe)$'
$names = @($in.names | Where-Object { $_ -and $_.Length -ge 3 })
foreach ($root in @('HKLM\SOFTWARE', 'HKLM\SOFTWARE\WOW6432Node', 'HKCU\Software')) {
  $r = MkOpen $root; if ($null -eq $r) { continue }
  foreach ($c in $r.GetSubKeyNames()) {
    if ($c -match $skip) { continue }
    $cn = ($c -replace '[^A-Za-z0-9+]', '').ToLower()
    if ($names -contains $cn) { MkTop "$root\$c"; continue }
    if (@($in.makers) -contains $cn) { $m = MkOpen "$root\$c"; if ($m) { foreach ($p in $m.GetSubKeyNames()) { if ($names -contains (($p -replace '[^A-Za-z0-9+]', '').ToLower())) { MkTop "$root\$c\$p" } }; $m.Close() } }
  }
  $r.Close()
}
# App Paths, COM classes, file types and shell handlers that point into the program's folder.
$clsids = New-Object System.Collections.ArrayList
foreach ($root in @('HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths', 'HKCU\Software\Microsoft\Windows\CurrentVersion\App Paths')) { $r = MkOpen $root; if ($r) { foreach ($c in $r.GetSubKeyNames()) { $k = MkOpen "$root\$c"; if ($k -and ((MkIn $k.GetValue('')) -or (MkIn $k.GetValue('Path')))) { MkTop "$root\$c" }; if ($k) { $k.Close() } }; $r.Close() } }
foreach ($root in @('HKLM\SOFTWARE\Classes\CLSID', 'HKLM\SOFTWARE\WOW6432Node\Classes\CLSID', 'HKCU\Software\Classes\CLSID')) {
  $r = MkOpen $root; if ($null -eq $r) { continue }
  foreach ($c in $r.GetSubKeyNames()) { foreach ($s in @('InprocServer32', 'LocalServer32')) { $k = MkOpen "$root\$c\$s"; if ($k) { if (MkIn $k.GetValue('')) { MkTop "$root\$c"; [void]$clsids.Add($c.ToLower()) }; $k.Close() } } }
  $r.Close()
}
foreach ($root in @('HKLM\SOFTWARE\Classes', 'HKCU\Software\Classes')) {
  $r = MkOpen $root; if ($null -eq $r) { continue }
  foreach ($c in $r.GetSubKeyNames()) {
    $cn = ($c -replace '[^A-Za-z0-9+]', '').ToLower()
    if ($c.StartsWith('.') -or -not (@($names) | Where-Object { $cn.Contains($_) })) { continue }
    $sh = MkOpen "$root\$c\shell"; if ($null -eq $sh) { continue }
    foreach ($verb in $sh.GetSubKeyNames()) { $cmd = MkOpen "$root\$c\shell\$verb\command"; if ($cmd) { if (MkIn $cmd.GetValue('')) { MkTop "$root\$c" }; $cmd.Close() } }
    $sh.Close()
  }
  foreach ($exe in @(Get-ChildItem -LiteralPath $folder -Filter *.exe -File | ForEach-Object { $_.Name })) { $a = "$root\Applications\$exe"; $k = MkOpen $a; if ($k) { $k.Close(); MkTop $a } }
  foreach ($h in @('*', 'Directory', 'Directory\Background', 'Folder', 'Drive', 'AllFilesystemObjects')) { foreach ($kind in @('ContextMenuHandlers', 'DragDropHandlers', 'PropertySheetHandlers')) { $hk = "$root\$h\shellex\$kind"; $r2 = MkOpen $hk; if ($r2) { foreach ($c in $r2.GetSubKeyNames()) { $k = MkOpen "$hk\$c"; $v = ''; if ($k) { $v = [string]$k.GetValue(''); $k.Close() }; $id = if ($c -match '^\{') { $c } else { $v }; if ($clsids -contains $id.ToLower()) { MkTop "$hk\$c" } }; $r2.Close() } } }
  $r.Close()
}
# Startup entries (Run keys).
$runs = New-Object System.Collections.ArrayList
foreach ($rk in @('HKCU\Software\Microsoft\Windows\CurrentVersion\Run', 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Run', 'HKLM\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run')) { $k = MkOpen $rk; if ($k) { foreach ($n in $k.GetValueNames()) { $v = MkGet $k $n; if ($v.t -match 'String' -and (MkIn $v.d)) { [void]$runs.Add(@{ key = $rk; n = $n; t = $v.t; d = $v.d }) } }; $k.Close() } }
# Services and drivers (refused), scheduled tasks and firewall rules.
$svc = @(Get-CimInstance Win32_Service | Where-Object { MkIn $_.PathName } | ForEach-Object { @{ name = [string]$_.Name; display = [string]$_.DisplayName; path = [string]$_.PathName; kernel = $false } })
$drv = @(Get-CimInstance Win32_SystemDriver | Where-Object { MkIn $_.PathName } | ForEach-Object { @{ name = [string]$_.Name; display = [string]$_.DisplayName; path = [string]$_.PathName; kernel = $true } })
$tasks = @(Get-ScheduledTask | Where-Object { @($_.Actions | Where-Object { (MkIn $_.Execute) -or (MkIn $_.WorkingDirectory) }).Count -gt 0 } | ForEach-Object { @{ name = "$($_.TaskPath)$($_.TaskName)"; xml = [string](Export-ScheduledTask -TaskName $_.TaskName -TaskPath $_.TaskPath); needsPassword = ([string]$_.Principal.LogonType -match 'Password|S4U') } })
$fw = @(Get-NetFirewallApplicationFilter | Where-Object { MkIn $_.Program } | ForEach-Object { $app = $_; $rule = $app | Get-NetFirewallRule; $port = $rule | Get-NetFirewallPortFilter; @{ name = [string]$rule.Name; display = [string]$rule.DisplayName; direction = [string]$rule.Direction; action = [string]$rule.Action; profile = [string]$rule.Profile; protocol = [string]$port.Protocol; localPort = (@($port.LocalPort) -join ','); remotePort = (@($port.RemotePort) -join ','); program = [string]$app.Program; enabled = ([string]$rule.Enabled -eq 'True') } })
# Its folders in AppData and ProgramData.
$folders = New-Object System.Collections.ArrayList
foreach ($b in @(@{ v = 'APPDATA'; p = $env:APPDATA }, @{ v = 'LOCALAPPDATA'; p = $env:LOCALAPPDATA }, @{ v = 'PROGRAMDATA'; p = $env:ProgramData })) {
  foreach ($d in @(Get-ChildItem -LiteralPath $b.p -Directory -Force)) {
    $dn = ($d.Name -replace '[^A-Za-z0-9+]', '').ToLower()
    if ($d.Name -match $skip -or ($d.Attributes -band [IO.FileAttributes]::ReparsePoint)) { continue }
    $hits = @()
    if ($names -contains $dn) { $hits += $d } elseif (@($in.makers) -contains $dn) { $hits += @(Get-ChildItem -LiteralPath $d.FullName -Directory -Force | Where-Object { $names -contains (($_.Name -replace '[^A-Za-z0-9+]', '').ToLower()) }) }
    foreach ($h in $hits) { $files = @(Get-ChildItem -LiteralPath $h.FullName -Recurse -File -Force); [void]$folders.Add(@{ base = $b.v; name = $h.FullName.Substring($b.p.Length + 1); path = $h.FullName; bytes = [int64](($files | Measure-Object Length -Sum).Sum); files = $files.Count }) }
  }
}
# Start menu and Desktop shortcuts that start something in its folder.
$shell = New-Object -ComObject WScript.Shell
$shortcuts = New-Object System.Collections.ArrayList
foreach ($w in @(@{ k = 'StartMenu'; p = [Environment]::GetFolderPath('Programs') }, @{ k = 'CommonStartMenu'; p = [Environment]::GetFolderPath('CommonPrograms') }, @{ k = 'Desktop'; p = [Environment]::GetFolderPath('DesktopDirectory') }, @{ k = 'CommonDesktop'; p = [Environment]::GetFolderPath('CommonDesktopDirectory') })) {
  if (-not $w.p) { continue }
  foreach ($f in @(Get-ChildItem -LiteralPath $w.p -Recurse -Filter *.lnk -File -Force)) { $s = $shell.CreateShortcut($f.FullName); if (MkIn $s.TargetPath) { [void]$shortcuts.Add(@{ where = $w.k; rel = $f.FullName.Substring($w.p.Length + 1); target = [string]$s.TargetPath; args = [string]$s.Arguments; workdir = [string]$s.WorkingDirectory; icon = [string]$s.IconLocation; desc = [string]$s.Description }) } }
}
$all = @(Get-ChildItem -LiteralPath $folder -Recurse -File -Force)
$main = ''
$icon = ([string]$in.icon).Trim().Trim('"') -replace ',-?\d+$', ''
if ((MkIn $icon) -and $icon -match '\.exe$' -and (Test-Path -LiteralPath $icon)) { $main = $icon }
if (-not $main) { $sc = @($shortcuts | Where-Object { $_.target -match '\.exe$' } | Select-Object -First 1); if ($sc) { $main = $sc[0].target } }
if (-not $main) { $e = @(Get-ChildItem -LiteralPath $folder -Filter *.exe -File | Where-Object { $_.Name -notmatch 'unins|setup|update|crash|helper' } | Sort-Object Length -Descending | Select-Object -First 1); if ($e) { $main = $e[0].FullName } }
$out = @{ name = [string]$in.name; version = [string]$in.version; publisher = [string]$in.publisher; folder = $folder; folderBytes = [int64](($all | Measure-Object Length -Sum).Sum); folderFiles = $all.Count; mainExe = $main; dumps = @($dumps); topKeys = @($tops); runs = @($runs); services = @($svc + $drv); tasks = $tasks; firewall = $fw; folders = @($folders); shortcuts = @($shortcuts); home = $env:USERPROFILE; sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value; truncated = $script:cut }
[IO.File]::WriteAllText($env:MK_OUT, ($out | ConvertTo-Json -Depth 8 -Compress), (New-Object Text.UTF8Encoding($false)))
`;

/** The name words the probe looks for: the program's name without version or architecture, and its maker. */
export function planNames(name: string, publisher: string): { names: string[]; makers: string[] } {
  const strip = (s: string) => s.replace(/\(.*?\)/g, ' ').replace(/\b(v?\d+([.]\d+)*|x64|x86|64-bit|32-bit|version)\b/gi, ' ').trim();
  const key = (s: string) => s.replace(/[^A-Za-z0-9+]/g, '').toLowerCase();
  const n = strip(name);
  const names = [...new Set([key(n), key(n.split(/\s+/)[0] ?? '')].filter((x) => x.length >= 3))];
  const pub = publisher.replace(/,?\s+(inc|ltd|llc|gmbh|corp(oration)?|co|limited|software|team)\.?$/i, '').trim();
  const makers = [...new Set([key(pub), key(pub.split(/\s+/)[0] ?? '')].filter((x) => x.length >= 3 && !names.includes(x)))];
  return { names, makers };
}

/** Normalises the probe's answer (PowerShell's one-item lists) into a plan. */
export function planFrom(raw: any): CopyPlan {
  const a = <T>(x: T | T[] | null | undefined): T[] => (Array.isArray(x) ? x : x === null || x === undefined ? [] : [x]);
  const s = (x: unknown) => (x === null || x === undefined ? '' : String(x));
  return {
    format: 1,
    name: s(raw?.name),
    version: s(raw?.version),
    publisher: s(raw?.publisher),
    folder: s(raw?.folder),
    folderBytes: Number(raw?.folderBytes) || 0,
    folderFiles: Number(raw?.folderFiles) || 0,
    mainExe: s(raw?.mainExe),
    dumps: a<any>(raw?.dumps).map((d) => ({ key: s(d.key), values: a<any>(d.values).map((v) => ({ n: s(v.n), t: v.t, d: v.t === 'MultiString' ? a(v.d).map(String) : v.d })) })),
    topKeys: a<string>(raw?.topKeys).map(String),
    runs: a<any>(raw?.runs).map((r) => ({ key: s(r.key), n: s(r.n), t: r.t, d: s(r.d) })),
    services: a<any>(raw?.services).map((v) => ({ name: s(v.name), display: s(v.display), path: s(v.path), kernel: !!v.kernel })),
    tasks: a<any>(raw?.tasks).map((t) => ({ name: s(t.name), xml: s(t.xml), needsPassword: !!t.needsPassword })),
    firewall: a<any>(raw?.firewall).map((f) => ({ name: s(f.name), display: s(f.display), direction: s(f.direction), action: s(f.action), profile: s(f.profile), protocol: s(f.protocol), localPort: s(f.localPort), remotePort: s(f.remotePort), program: s(f.program), enabled: !!f.enabled })),
    folders: a<any>(raw?.folders).map((f) => ({ base: f.base, name: s(f.name), path: s(f.path), bytes: Number(f.bytes) || 0, files: Number(f.files) || 0 })),
    shortcuts: a<any>(raw?.shortcuts).map((x) => ({ where: x.where, rel: s(x.rel), target: s(x.target), args: s(x.args), workdir: s(x.workdir), icon: s(x.icon), desc: s(x.desc) })),
    home: s(raw?.home),
    sid: s(raw?.sid),
    truncated: !!raw?.truncated,
  };
}

/** Why this program cannot be copied across, in plain words. Empty when it can. */
export function copyRefusals(p: CopyPlan): string[] {
  const out: string[] = [];
  if (!p.folder || !/^[a-z]:\\/i.test(p.folder)) out.push('Windows does not say where it is installed.');
  else if (/^[a-z]:\\(windows|program files( \(x86\))?|programdata|users)\\?$/i.test(p.folder) || /^[a-z]:\\windows\\/i.test(p.folder) || /\\(common files|microsoft shared|windowsapps)(\\|$)/i.test(p.folder)) out.push(`Its folder (${p.folder}) is one Windows or other programs share, so it cannot be copied on its own.`);
  const drv = p.services.filter((x) => x.kernel);
  const svc = p.services.filter((x) => !x.kernel);
  if (drv.length) out.push(`It installs a driver (${drv.map((x) => x.display || x.name).join(', ')}). Drivers are never copied: install the program with its own installer.`);
  if (svc.length) out.push(`It runs as a Windows service (${svc.map((x) => x.display || x.name).join(', ')}). Services are never copied: install the program with its own installer.`);
  if (!p.mainExe) out.push('MendKit could not find the program file to start, so it could not test the copy.');
  if (p.folderBytes > 20 * 1024 ** 3) out.push('Its folder is larger than 20 GB: install it with its own installer instead.');
  if (p.truncated) out.push('It has more registry settings than MendKit copies (20,000 values): install it with its own installer instead.');
  return out;
}

/** The items to send for a copy: its folder and its AppData and ProgramData folders. Secrets are never sent. */
export function copyItems(p: CopyPlan): { spec: ItemSpec; part: string }[] {
  const ex = (dir: string) => {
    const out: string[] = [];
    try {
      for (const n of fs.readdirSync(dir)) if (SECRET_FILE.test(n)) out.push(n);
    } catch {
      /* unreadable: the transfer reports it */
    }
    return out;
  };
  return [
    { spec: { id: '', label: `${p.name}: program folder`, root: p.folder, exclude: ex(p.folder) }, part: 'program' },
    ...p.folders.map((f) => ({ spec: { id: '', label: `${p.name}: ${f.base === 'PROGRAMDATA' ? 'ProgramData' : 'AppData'}\\${f.name}`, root: f.path, exclude: [...ex(f.path), 'Cache', 'Logs', 'logs', 'Temp', 'CrashDumps'], skip: SECRET_FILE }, part: `${f.base}|${f.name}` })),
  ];
}

const STARTUP_APPROVED: Record<string, string> = {
  'hkcu\\software\\microsoft\\windows\\currentversion\\run': 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
  'hklm\\software\\microsoft\\windows\\currentversion\\run': 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run',
  'hklm\\software\\wow6432node\\microsoft\\windows\\currentversion\\run': 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run32',
};

/** Where things go on the new computer, with every path rewritten. */
export interface CopyTargets {
  folder: string;
  map: PathMap;
  /** Each staged part (program, APPDATA|name...) and the folder it goes to. */
  parts: { part: string; from: string; to: string }[];
}

export function copyTargets(p: CopyPlan, staged: { part: string; dir: string }[], env: PathEnv, map: PathMap): CopyTargets {
  const folder = rewritePath(p.folder, map);
  const base: Record<string, string | undefined> = { APPDATA: env.appData, LOCALAPPDATA: env.localAppData, PROGRAMDATA: env.programData };
  const parts = staged.flatMap((s) => {
    if (s.part === 'program') return [{ part: s.part, from: s.dir, to: folder }];
    const [b, name] = s.part.split('|');
    const root = base[b];
    if (!root || !name || name.split(/[\\/]/).some((x) => !x || x === '..' || x === '.')) return [];
    return [{ part: s.part, from: s.dir, to: path.win32.join(root, name) }];
  });
  return { folder, map, parts };
}

/** The registry operations for a copy: every value added only where it is missing, paths rewritten, Run entries switched off. */
export function copyRegistryOps(p: CopyPlan, map: PathMap): { ops: ApplyOp[]; approved: ApplyOp[] } {
  const rw = (t: RegType, d: unknown): string | string[] | number => (t === 'String' || t === 'ExpandString' ? rewritePath(String(d), map).replace(new RegExp(escapeRe(p.folder), 'gi'), () => rewritePath(p.folder, map)) : t === 'MultiString' ? (d as string[]).map((x) => rewritePath(x, map)) : (d as string | number));
  const ops: ApplyOp[] = [];
  for (const d of p.dumps) {
    const k = normKey(d.key);
    if (!k || k.split('\\').some((s) => SECRET_KEY.test(s))) continue;
    const values = d.values.filter((v) => !SECRET_VALUE.test(v.n));
    if (!values.length) ops.push({ key: k, n: '', t: 'None', d: '', mode: 'add', keyOnly: true });
    for (const v of values) ops.push({ key: k, n: v.n, t: v.t, d: rw(v.t, v.d), mode: 'add' });
  }
  const approved: ApplyOp[] = [];
  for (const r of p.runs) {
    const k = normKey(r.key);
    if (!k) continue;
    ops.push({ key: k, n: r.n, t: r.t, d: rw(r.t, r.d), mode: 'add' });
    const a = STARTUP_APPROVED[k.toLowerCase()];
    if (a) approved.push({ key: a, n: r.n, t: 'Binary', d: Buffer.from(approvedData(false), 'hex').toString('base64'), mode: 'set' });
  }
  return { ops, approved };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A scheduled task's XML set to be registered switched off: the task's own <Enabled> (in <Settings>, never a
 * trigger's) is set to false, or added when the task has none (Windows takes a missing one as on). Registered
 * this way, a task with a registration trigger does not run the moment it is created.
 */
export function taskSwitchedOff(xml: string): string {
  const m = /<Settings>([\s\S]*?)<\/Settings>/.exec(xml);
  if (!m) return /<Settings\s*\/>/.test(xml) ? xml.replace(/<Settings\s*\/>/, () => '<Settings><Enabled>false</Enabled></Settings>') : xml.replace(/<\/Task>\s*$/, () => '<Settings><Enabled>false</Enabled></Settings></Task>');
  const inner = /<Enabled>\s*(true|false)\s*<\/Enabled>/.test(m[1]) ? m[1].replace(/<Enabled>\s*(true|false)\s*<\/Enabled>/, () => '<Enabled>false</Enabled>') : `<Enabled>false</Enabled>${m[1]}`;
  return xml.slice(0, m.index) + `<Settings>${inner}</Settings>` + xml.slice(m.index + m[0].length);
}

/** Shortcuts, scheduled tasks and firewall rules for the new computer, with paths rewritten. Tasks needing a password are left out. */
export function copyExtras(p: CopyPlan, map: PathMap): { shortcuts: Shortcut[]; tasks: { name: string; xml: string }[]; firewall: CopyPlan['firewall']; skipped: string[] } {
  const rw = (s: string) => (s ? rewritePath(s, map).replace(new RegExp(escapeRe(p.folder), 'gi'), () => rewritePath(p.folder, map)) : s);
  const skipped: string[] = [];
  const tasks = p.tasks.filter((t) => {
    if (t.needsPassword) skipped.push(`The scheduled task "${t.name}" runs with a saved password, which is never moved: create it again by hand if it is wanted.`);
    return !t.needsPassword;
  }).map((t) => ({ name: t.name, xml: taskSwitchedOff(t.xml.replace(new RegExp(escapeRe(p.folder), 'gi'), () => rewritePath(p.folder, map)).replace(/<UserId>[^<]*<\/UserId>/g, '')) }));
  const shortcuts = p.shortcuts.filter((s) => /\.lnk$/i.test(s.rel) && !s.rel.split(/[\\/]/).some((x) => x === '..' || !x)).map((s) => ({ ...s, target: rw(s.target), workdir: rw(s.workdir), icon: rw(s.icon), args: rw(s.args) }));
  const firewall = p.firewall.map((f) => ({ ...f, program: rw(f.program) }));
  return { shortcuts, tasks, firewall, skipped };
}

/**
 * Creates the shortcuts, the scheduled tasks (switched off) and the firewall rules, each only where nothing of
 * that name exists, and reports what it made. Input (MK_IN): { shortcuts, tasks, firewall, folder }.
 */
export const COPY_EXTRAS_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$in = Get-Content -LiteralPath $env:MK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
$made = New-Object System.Collections.ArrayList; $notes = New-Object System.Collections.ArrayList
$places = @{ StartMenu = [Environment]::GetFolderPath('Programs'); CommonStartMenu = [Environment]::GetFolderPath('CommonPrograms'); Desktop = [Environment]::GetFolderPath('DesktopDirectory'); CommonDesktop = [Environment]::GetFolderPath('CommonDesktopDirectory') }
$shell = New-Object -ComObject WScript.Shell
foreach ($s in @($in.shortcuts)) {
  try {
    $root = $places[[string]$s.where]; if (-not $root) { continue }
    $p = Join-Path $root $s.rel
    if (Test-Path -LiteralPath $p) { [void]$notes.Add("Kept the shortcut already at $p"); continue }
    $dir = Split-Path -Parent $p; if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null; [void]$made.Add(@{ kind = 'folder'; name = $dir }) }
    $l = $shell.CreateShortcut($p); $l.TargetPath = $s.target; $l.Arguments = $s.args; $l.WorkingDirectory = $s.workdir; if ($s.icon) { $l.IconLocation = $s.icon }; $l.Description = $s.desc; $l.Save()
    [void]$made.Add(@{ kind = 'shortcut'; name = $p; target = $s.target })
  } catch { [void]$notes.Add("A shortcut could not be made: $($_.Exception.Message)") }
}
foreach ($t in @($in.tasks)) {
  try {
    $leaf = Split-Path -Leaf $t.name; $tp = $t.name.Substring(0, $t.name.Length - $leaf.Length); if (-not $tp) { $tp = '\' }
    if (Get-ScheduledTask -TaskName $leaf -TaskPath $tp -ErrorAction SilentlyContinue) { [void]$notes.Add("Kept the scheduled task already called $($t.name)"); continue }
    Register-ScheduledTask -TaskName $leaf -TaskPath $tp -Xml $t.xml | Out-Null
    Disable-ScheduledTask -TaskName $leaf -TaskPath $tp | Out-Null
    [void]$made.Add(@{ kind = 'task'; name = $t.name })
  } catch { [void]$notes.Add("The scheduled task $($t.name) could not be made: $($_.Exception.Message)") }
}
foreach ($f in @($in.firewall)) {
  try {
    $name = 'MendKit-' + [guid]::NewGuid().ToString()
    $a = @{ Name = $name; DisplayName = $f.display; Direction = $f.direction; Action = $f.action; Program = $f.program; Enabled = $(if ($f.enabled) { 'True' } else { 'False' }) }
    if ($f.profile -and $f.profile -ne 'Any') { $a.Profile = $f.profile }
    if ($f.protocol -and $f.protocol -ne 'Any') { $a.Protocol = $f.protocol; if ($f.localPort -and $f.localPort -ne 'Any') { $a.LocalPort = $f.localPort.Split(',') }; if ($f.remotePort -and $f.remotePort -ne 'Any') { $a.RemotePort = $f.remotePort.Split(',') } }
    New-NetFirewallRule @a | Out-Null
    [void]$made.Add(@{ kind = 'firewall'; name = $name })
  } catch { [void]$notes.Add("The firewall rule $($f.display) could not be made: $($_.Exception.Message)") }
}
[IO.File]::WriteAllText($env:MK_OUT, (@{ made = @($made); notes = @($notes) } | ConvertTo-Json -Depth 4 -Compress), (New-Object Text.UTF8Encoding($false)))
`;

/** Removes exactly the shortcuts, tasks and firewall rules a copy made. A shortcut changed since is left alone. */
export const COPY_EXTRAS_UNDO_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$in = Get-Content -LiteralPath $env:MK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
$done = New-Object System.Collections.ArrayList; $left = New-Object System.Collections.ArrayList
$shell = New-Object -ComObject WScript.Shell
$items = @($in.extras); [array]::Reverse($items)
foreach ($x in $items) {
  try {
    if ($x.kind -eq 'shortcut') { if (-not (Test-Path -LiteralPath $x.name)) { continue }; if ($shell.CreateShortcut($x.name).TargetPath -ne $x.target) { [void]$left.Add("$($x.name) (changed since)"); continue }; [IO.File]::Delete($x.name); [void]$done.Add($x.name) }
    elseif ($x.kind -eq 'folder') { if ((Test-Path -LiteralPath $x.name) -and -not (Get-ChildItem -LiteralPath $x.name -Force)) { [IO.Directory]::Delete($x.name); [void]$done.Add($x.name) } }
    elseif ($x.kind -eq 'task') { $leaf = Split-Path -Leaf $x.name; $tp = $x.name.Substring(0, $x.name.Length - $leaf.Length); if (-not $tp) { $tp = '\' }; if (Get-ScheduledTask -TaskName $leaf -TaskPath $tp -ErrorAction SilentlyContinue) { Unregister-ScheduledTask -TaskName $leaf -TaskPath $tp -Confirm:$false; [void]$done.Add($x.name) } }
    elseif ($x.kind -eq 'firewall') { if ($x.name -like 'MendKit-*' -and (Get-NetFirewallRule -Name $x.name -ErrorAction SilentlyContinue)) { Remove-NetFirewallRule -Name $x.name; [void]$done.Add($x.name) } }
  } catch { [void]$left.Add("$($x.name): $($_.Exception.Message)") }
}
[IO.File]::WriteAllText($env:MK_OUT, (@{ done = @($done); left = @($left) } | ConvertTo-Json -Depth 4 -Compress), (New-Object Text.UTF8Encoding($false)))
`;

/**
 * Starts the copied program, waits, checks it is still running or has shown a window, and closes it again
 * (politely first; a process from the copied folder that is still running after that is stopped).
 * Input (MK_IN): { exe, folder, seconds }.
 */
export const TEST_START_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$in = Get-Content -LiteralPath $env:MK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
$like = ([string]$in.folder).TrimEnd('\') + '\'
$r = @{ started = $false; running = $false; window = $false; exitCode = $null; error = '' }
try {
  $p = Start-Process -FilePath $in.exe -WorkingDirectory (Split-Path -Parent $in.exe) -PassThru
  $r.started = $true
  for ($i = 0; $i -lt [int]$in.seconds; $i++) {
    Start-Sleep -Seconds 1
    $mine = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($like, [StringComparison]::OrdinalIgnoreCase) })
    if (@($mine | Where-Object { $_.MainWindowHandle -ne 0 }).Count) { $r.window = $true }
    if ($r.window -and $i -ge 3) { break }
  }
  $p.Refresh()
  $mine = @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($like, [StringComparison]::OrdinalIgnoreCase) })
  $r.running = $mine.Count -gt 0
  if (-not $r.running -and $p.HasExited) { $r.exitCode = $p.ExitCode }
  foreach ($x in $mine) { try { [void]$x.CloseMainWindow() } catch { } }
  Start-Sleep -Seconds 5
  foreach ($x in @(Get-Process | Where-Object { $_.Path -and $_.Path.StartsWith($like, [StringComparison]::OrdinalIgnoreCase) })) { try { Stop-Process -Id $x.Id -Force } catch { } }
} catch { $r.error = $_.Exception.Message }
[IO.File]::WriteAllText($env:MK_OUT, ($r | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
`;

/** The test-start's answer in plain words. A program that ran for the whole wait, or showed a window, passed. */
export function testVerdict(r: { started: boolean; running: boolean; window: boolean; exitCode: number | null; error: string }, name: string): { ok: boolean; message: string } {
  if (!r.started) return { ok: false, message: `${name} could not be started: ${r.error || 'Windows refused to run it'}.` };
  if (r.window || r.running) return { ok: true, message: `${name} started${r.window ? ' and opened its window' : ' and kept running'}, then was closed again.` };
  return { ok: false, message: `${name} started but stopped straight away${r.exitCode !== null ? ` (exit code ${r.exitCode})` : ''}. It probably needs something its installer sets up.` };
}

/**
 * Puts the copied files in place, never replacing anything: a file already at the target is kept and listed.
 * Every file added is recorded (with its fingerprint) and every folder made, in a record saved before each
 * file is written, so an undo always knows what to take away.
 */
export function placeFiles(t: CopyTargets, rec: ChangeRecord, journal: string, write: (s: string) => void): { added: number; kept: string[] } {
  let added = 0;
  const kept: string[] = [];
  for (const part of t.parts) {
    const stack = [''];
    while (stack.length) {
      const rel = stack.pop()!;
      let ents: fs.Dirent[];
      try {
        ents = fs.readdirSync(path.join(part.from, rel), { withFileTypes: true });
      } catch {
        continue;
      }
      const names: string[] = [];
      for (const d of ents) {
        const r = rel ? path.join(rel, d.name) : d.name;
        if (d.isDirectory()) {
          stack.push(r);
          continue;
        }
        if (!d.isFile() || d.name.endsWith('.mendkit-part')) continue;
        names.push(d.name);
      }
      // One file per name, the newest copy (MendKit 0.21.0 kept a file that arrived twice as "(migrated)").
      for (const f of stagedFiles(path.join(part.from, rel), names)) {
        const r = rel ? path.join(rel, f.name) : f.name;
        const to = path.join(part.to, r);
        if (fs.existsSync(to)) {
          kept.push(to);
          continue;
        }
        const made = mkdirRecorded(path.dirname(to));
        rec.dirs.push(...made);
        const content = fs.readFileSync(f.file);
        const change: FileChange = { path: to, action: 'added', sha256: sha256(content) };
        rec.files.push(change);
        saveRecord(journal, rec);
        fs.writeFileSync(to, content, { flag: 'wx' });
        added++;
      }
    }
    write(`  ${part.part === 'program' ? 'program folder' : part.part.replace('|', '\\')}: ${part.to}\n`);
  }
  return { added, kept };
}

/** The values a copy wrote inside keys that were there before (a created key is removed as a whole instead). */
export function valuesOutsideCreated(results: { key: string; n: string; done: string; prev: { exists: boolean } }[], ops: ApplyOp[], created: string[]): UndoValue[] {
  const inside = (k: string) => created.some((c) => k.toLowerCase() === c.toLowerCase() || k.toLowerCase().startsWith(c.toLowerCase() + '\\'));
  return results
    .filter((r) => r.done === 'wrote' && !inside(r.key))
    .map((r) => {
      const op = ops.find((o) => o.key === r.key && o.n === r.n)!;
      return { key: r.key, n: r.n, wrote: { t: op.t, d: op.d }, prev: r.prev };
    });
}

/** Places a copied program may add to on the new computer: its own folder, the user's folders, ProgramData, the Start menu. */
export function copyPathAllowed(p: string, env: PathEnv, folder: string): boolean {
  const low = path.win32.resolve(p).toLowerCase();
  const under = (r?: string) => !!r && (low === r.toLowerCase() || low.startsWith(r.toLowerCase().replace(/\\+$/, '') + '\\'));
  if (/^[a-z]:\\windows(\\|$)/i.test(low)) return false;
  return under(folder) || under(env.home) || under(env.programData) || under(env.public);
}

/**
 * A folder a copy made on the way to the program's folder (C:\Program Files\Maker for C:\Program Files\Maker\App).
 * Only folders the copy itself created are recorded, and an undo only removes them when they are empty; drive roots
 * and Windows' own top folders are never accepted.
 */
export function copyParentAllowed(d: string, folder: string): boolean {
  const low = path.win32.resolve(d).toLowerCase().replace(/\\+$/, '');
  const f = path.win32.resolve(folder).toLowerCase();
  if (!f.startsWith(low + '\\')) return false;
  return !/^[a-z]:$/.test(low) && !/^[a-z]:\\(windows|program files|program files \(x86\)|programdata|users)$/.test(low) && !/^[a-z]:\\windows\\/.test(low);
}

const PROTECTED_VENDOR = /^(microsoft|classes|policies|wow6432node|clients|registeredapplications|intel|nvidia|amd|google|mozilla|apple inc\.|oracle|adobe|odbc|khronos)$/i;
const PROTECTED_CLASS = /^(clsid|\*|directory|folder|drive|allfilesystemobjects|applications|interface|typelib|appid|wow6432node|local settings|systemfileassociations|mime|protocols|component categories|record|installer)$/i;

/**
 * A registry key an undo may remove with everything under it: only the kinds of key a copy creates (a
 * program's own vendor key, its uninstall entry and App Paths entry, a COM class, a file type, a shell handler),
 * never a key Windows or many programs share. Checked before every undo, as the record is in the user's folder.
 */
export function copyKeyDeletable(key: string): boolean {
  const k = normKey(key);
  if (!k) return false;
  const m = /^(HKCU\\Software|HKLM\\SOFTWARE)\\(.+)$/i.exec(k);
  if (!m) return false;
  let parts = m[2].split('\\');
  if (/^wow6432node$/i.test(parts[0])) parts = parts.slice(1);
  if (!parts.length) return false;
  const p = parts.map((x) => x.toLowerCase());
  if (p[0] === 'microsoft') return p.length === 5 && p[1] === 'windows' && p[2] === 'currentversion' && (p[3] === 'uninstall' || p[3] === 'app paths');
  if (p[0] === 'classes') {
    if (p.length === 2) return !PROTECTED_CLASS.test(parts[1]) && !parts[1].startsWith('.');
    if (p.length === 3 && (p[1] === 'clsid' || p[1] === 'applications')) return p[1] === 'applications' || /^\{[0-9a-f-]{36}\}$/i.test(parts[2]);
    const sh = p.indexOf('shellex');
    return sh >= 2 && sh === p.length - 3 && ['contextmenuhandlers', 'dragdrophandlers', 'propertysheethandlers'].includes(p[sh + 1]) && ['*', 'directory', 'folder', 'drive', 'allfilesystemobjects', 'background'].includes(p[sh - 1]);
  }
  return !PROTECTED_VENDOR.test(parts[0]);
}

/**
 * Whether an undo may act on a copy record: files only in the copied program's folder, the user's folders,
 * ProgramData and the Start menu; keys only of the kinds a copy creates, and a maker's key only when it
 * carries the program's or maker's name. The journal is in the user's own folder and the undo runs as
 * administrator, so a changed record must not reach anything else.
 */
export function copyRecordProblems(r: ChangeRecord, undoDir: string, env: PathEnv): string[] {
  const folder = r.folder ?? '';
  const out = recordProblems({ ...r, kind: 'copy', keys: [] }, undoDir, env, (x) => copyPathAllowed(x, env, folder), (x) => copyPathAllowed(x, env, folder) || copyParentAllowed(x, folder));
  if (!folder || /^[a-z]:\\(windows|program files( \(x86\))?|programdata|users)?\\?$/i.test(folder) || /^[a-z]:\\windows\\/i.test(folder)) out.push(`${folder || 'The program folder'} is not a folder a copy could have made`);
  const { names, makers } = planNames(r.title.replace(/ \(copied across\)$/, ''), r.publisher ?? '');
  for (const k of r.keys ?? []) {
    const rest = (normKey(k) ?? '').replace(/^(HKCU\\Software|HKLM\\SOFTWARE)(\\WOW6432Node)?/i, '');
    const vendor = !/^\\(Classes|Microsoft)\\/i.test(rest);
    const flat = rest.toLowerCase().replace(/[^a-z0-9+]/g, '');
    if (!copyKeyDeletable(k) || (vendor && ![...names, ...makers].some((n) => flat.includes(n)))) out.push(`${k} is not a key a copied program could have added`);
  }
  for (const x of r.extras ?? []) {
    if (x.kind === 'firewall' && !/^MendKit-[0-9a-f-]{36}$/i.test(x.name)) out.push(`${x.name} is not a firewall rule MendKit made`);
    if ((x.kind === 'shortcut' || x.kind === 'folder') && !copyPathAllowed(x.name, env, folder)) out.push(`${x.name} is not a place a copy puts shortcuts`);
  }
  return out;
}

export const copyRecords = (journal: string): ChangeRecord[] => readJournal(journal).filter((r) => r.kind === 'copy');

type RunPs = <T>(script: string, input: unknown, timeoutMs?: number) => Promise<T>;

/**
 * Puts a copied program in place on this computer: refused when its folder or its registry keys are already
 * here; files never replace anything; registry values only added; startup entries added switched off;
 * shortcuts, tasks (switched off) and firewall rules made; then the program is started once and closed.
 * The record is saved before each change, so the Undo Center (or one click after a failed test) removes
 * exactly what was added. Used by the Programs step and by the Windows real-machine check.
 */
export async function applyCopy(o: { plan: CopyPlan; staged: { part: string; dir: string }[]; env: PathEnv; map: PathMap; reg: RegistryIO; journal: string; recordId: string; runPs: RunPs; write: (s: string) => void; testSeconds?: number }): Promise<{ ok: boolean; note: string; tested: boolean }> {
  const { plan, map, write } = o;
  const refusals = copyRefusals(plan);
  if (refusals.length) return { ok: false, note: refusals.join(' '), tested: false };
  const t = copyTargets(plan, o.staged, o.env, map);
  if (fs.existsSync(t.folder) && fs.readdirSync(t.folder).length) return { ok: false, note: `${t.folder} is already there, so the copy was refused: ${plan.name} may already be installed. Nothing was changed.`, tested: false };
  const ops = copyRegistryOps(plan, map);
  const present = await o.reg.exists(plan.topKeys);
  if (present.length) return { ok: false, note: `${plan.name} already has settings in the registry here (${present[0]}), so the copy was refused. Nothing was changed.`, tested: false };
  const rec: ChangeRecord = { id: o.recordId, kind: 'copy', when: new Date().toISOString(), title: `${plan.name} (copied across)`, platform: 'win32', files: [], dirs: [], values: [], keys: [], extras: [], status: 'in-progress', folder: t.folder, publisher: plan.publisher, computer: thisComputer() };
  const save = () => writeJournal(o.journal, [...readJournal(o.journal).filter((x) => x.id !== rec.id), rec]);
  const placed = placeFiles(t, rec, o.journal, write);
  const r = await o.reg.apply(ops.ops);
  if (r.rolledBack) {
    await undoRecord(rec, null, { write });
    writeJournal(o.journal, readJournal(o.journal).filter((x) => x.id !== rec.id));
    return { ok: false, note: `The registry part could not be written (${r.results.find((x) => x.done === 'failed')?.err ?? 'refused'}), so the copied files were removed again. Nothing is left behind.`, tested: false };
  }
  rec.keys = r.createdKeys.filter((k) => copyKeyDeletable(k));
  // Values written inside a created key that an undo may not remove whole (a shared key such as Classes\CLSID that
  // was missing here) are recorded one by one, so the undo still takes each of them back.
  rec.values = valuesOutsideCreated(r.results, ops.ops, rec.keys);
  for (const k of r.createdKeys.filter((x) => !rec.keys.includes(x))) write(`The registry key ${k} was made for this copy and is left (empty) by an undo; the values in it are taken back.\n`);
  save();
  // A startup entry is switched off only where this copy added it: a same-named entry that was already here (and
  // so was kept) is never touched.
  const approved = ops.approved.filter((a) => r.results.some((x) => x.done === 'wrote' && x.n === a.n && STARTUP_APPROVED[(normKey(x.key) ?? '').toLowerCase()] === a.key));
  const a = await o.reg.apply(approved);
  if (a.rolledBack) {
    // The entries could not be switched off: they are taken out again rather than left to start at the next sign-in.
    const runs = rec.values.filter((v) => STARTUP_APPROVED[(normKey(v.key) ?? '').toLowerCase()]);
    if (runs.length) await o.reg.undo(runs, []);
    rec.values = rec.values.filter((v) => !runs.includes(v));
    write(`The startup entries could not be switched off (${a.results.find((x) => x.done === 'failed')?.err ?? 'refused'}), so they were not added.\n`);
  } else rec.values.push(...valuesOutsideCreated(a.results, approved, []));
  save();
  const ex = copyExtras(plan, map);
  const made = await o.runPs<{ made: NonNullable<ChangeRecord['extras']> | NonNullable<ChangeRecord['extras']>[number]; notes: string[] | string }>(COPY_EXTRAS_SCRIPT, { shortcuts: ex.shortcuts, tasks: ex.tasks, firewall: ex.firewall }).catch((err) => ({ made: [], notes: [String((err as Error).message ?? err)] }));
  rec.extras = Array.isArray(made.made) ? made.made : made.made ? [made.made] : [];
  rec.status = 'done';
  save();
  for (const n of [...ex.skipped, ...(Array.isArray(made.notes) ? made.notes : made.notes ? [made.notes] : [])]) write(`${n}\n`);
  if (placed.kept.length) write(`Kept files already there (not replaced): ${placed.kept.length}\n`);
  write(`Registry keys added: ${rec.keys.length}; values added to existing keys: ${rec.values.length}; startup entries switched off: ${plan.runs.length}\n`);
  const test = await o.runPs<{ started: boolean; running: boolean; window: boolean; exitCode: number | null; error: string }>(TEST_START_SCRIPT, { exe: rewritePath(plan.mainExe, map), folder: t.folder, seconds: o.testSeconds ?? 10 }, 120000);
  const v = testVerdict(test, plan.name);
  write(`${v.message}\n`);
  if (!v.ok) return { ok: false, note: `${v.message} Use "Undo this copy" (or the Undo Center) to remove exactly what was added.`, tested: true };
  return { ok: true, note: `${v.message} ${placed.added} files added. Its startup entries are switched off: turn them on in Startup items if wanted. The Undo Center can remove it.`, tested: true };
}

/** Puts back one record (settings or a copied program): shortcuts, tasks and firewall rules first, then files and registry. */
export async function undoChanges(rec: ChangeRecord, reg: RegistryIO | null, runPs: RunPs, write: (s: string) => void): Promise<{ complete: boolean; note: string }> {
  const notes: string[] = [];
  if (rec.extras?.length) {
    const r = await runPs<{ done: string[] | string; left: string[] | string }>(COPY_EXTRAS_UNDO_SCRIPT, { extras: rec.extras }).catch((err) => ({ done: [], left: [String((err as Error).message ?? err)] }));
    for (const d of ([] as string[]).concat(r.done ?? [])) if (d) write(`  removed: ${d}\n`);
    notes.push(...([] as string[]).concat(r.left ?? []).filter(Boolean));
  }
  const out = await undoRecord(rec, reg, { write });
  notes.push(...out.leftAlone.map((x) => `Left alone: ${x}`), ...out.failed);
  for (const n of notes) write(`${n}\n`);
  const complete = out.complete && !notes.some((n) => !n.startsWith('Left alone'));
  return { complete, note: `${out.restored} put back, ${out.removed} removed${out.leftAlone.length ? `, ${out.leftAlone.length} left alone because they changed after MendKit wrote them` : ''}.${out.failed.length ? ` ${out.failed.length} could not be changed; the log says why.` : ''}` };
}
