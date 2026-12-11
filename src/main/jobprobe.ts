import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { onPath } from '../engine/catalog';
import { HandbackFacts } from '../engine/handback';
import { Cancelled, FileList, FolderSpec, MachineSnapshot, walkFolders } from '../engine/snapshot';
import { gatherFacts } from './advisor';
import { psList } from './hijackprobe';
import { friendlyOsName, powershellScript } from './system';

/**
 * Reads what the job screen compares (src/main/job.ts): programs, accounts, printers, devices with a
 * problem and security settings, the customer's folders (file names and sizes, never their contents), and
 * the things a technician forgets before hand-back. Read-only. Kept apart from Electron so the
 * real-machine checks can run it with plain Node. Nothing here reads a password: automatic sign-in is
 * read as on or off, never the password Windows or macOS keeps for it.
 */

const win = process.platform === 'win32';
const mac = process.platform === 'darwin';
const arr = (x: unknown): string[] => psList(x === '' ? null : x).map((v) => String(v).trim()).filter(Boolean);
const bool = (x: unknown): boolean | null => (typeof x === 'boolean' ? x : null);
const sh = (cmd: string, timeout = 20000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => execFile('sh', ['-c', cmd], { timeout, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }, (err, out) => resolve({ ok: !err, out: String(out ?? '').trim() })));
const read = (f: string) => {
  try {
    return fs.readFileSync(f, 'utf8');
  } catch {
    return '';
  }
};
const readdir = (d: string) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

// ---------- The computer as it is now (read-only) ----------

/** Programs, accounts, printers, devices with a problem and security settings, without the file list. */
export const WIN_SNAPSHOT = `
$ErrorActionPreference='SilentlyContinue'
$apps=@{}
foreach ($k in @('HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')) {
  foreach ($p in @(Get-ItemProperty -Path $k)) {
    $n=[string]$p.DisplayName
    if (-not $n.Trim() -or $p.SystemComponent -eq 1 -or $p.ParentKeyName -or $p.ReleaseType) { continue }
    $apps[$n.Trim()]=[string]$p.DisplayVersion
  }
}
$accounts=@(Get-LocalUser | Where-Object { $_.Enabled } | ForEach-Object { [string]$_.Name })
$admins=@()
try { $admins=@(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | ForEach-Object { ([string]$_.Name -split '\\\\')[-1] }) } catch {
  $g=(New-Object Security.Principal.SecurityIdentifier 'S-1-5-32-544').Translate([Security.Principal.NTAccount]).Value.Split('\\')[-1]
  $admins=@(([ADSI]"WinNT://$env:COMPUTERNAME/$g,group").psbase.Invoke('Members') | ForEach-Object { [string]$_.GetType().InvokeMember('Name','GetProperty',$null,$_,$null) })
}
$printers=@(Get-Printer | ForEach-Object { [string]$_.Name })
$devices=@(Get-CimInstance Win32_PnPEntity | Where-Object { $_.ConfigManagerErrorCode -and $_.ConfigManagerErrorCode -notin 0,45 } | ForEach-Object { '{0} (code {1})' -f $(if ($_.Name) { $_.Name } elseif ($_.Description) { $_.Description } else { $_.PNPDeviceID }), $_.ConfigManagerErrorCode })
$av=@(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct)
$avOn=$null
if ($av.Count) { $avOn=[bool](@($av | Where-Object { (([int]$_.productState -shr 12) -band 0xF) -eq 1 }).Count) }
$fw=@(Get-NetFirewallProfile)
$fwOn=$null
if ($fw.Count) { $fwOn=-not [bool](@($fw | Where-Object { [string]$_.Enabled -ne 'True' }).Count) }
# BitLocker state of the Windows drive, readable without administrator rights: 1 on, 2 off, 3 encrypting,
# 4 decrypting, 5 on with protection paused, 6 on and locked (the same codes src/engine/encryption.ts reads).
$b=[int](New-Object -ComObject Shell.Application).NameSpace("$env:SystemDrive\\").Self.ExtendedProperty('System.Volume.BitLockerProtection')
$enc=$null
if ($b -in 1,3,5,6) { $enc=$true } elseif ($b -in 2,4) { $enc=$false }
$lic=Get-CimInstance SoftwareLicensingProduct -Filter "ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f' AND PartialProductKey IS NOT NULL" | Select-Object -First 1
$act=$null
if ($lic) { $act=([int]$lic.LicenseStatus -eq 1) }
# Only whether automatic sign-in is on. The password Windows keeps for it (DefaultPassword) is never read.
$auto=([string](Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Winlogon' -Name AutoAdminLogon).AutoAdminLogon -eq '1')
# The permission prompt (UAC): off when it is switched off, or set to never notify.
$sys=Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System' -ErrorAction SilentlyContinue
$uac=$null
if ($sys) { $uac=-not (($null -ne $sys.EnableLUA -and [int]$sys.EnableLUA -eq 0) -or ($null -ne $sys.ConsentPromptBehaviorAdmin -and [int]$sys.ConsentPromptBehaviorAdmin -eq 0)) }
[pscustomobject]@{ apps=$apps; accounts=$accounts; admins=$admins; printers=$printers; devices=$devices; antivirus=$avOn; firewall=$fwOn; encryption=$enc; activated=$act; autoLogin=$auto; uac=$uac } | ConvertTo-Json -Depth 3 -Compress
`;

/** The things a technician forgets: a restart waiting, paused updates, Safe Mode left on, BitLocker suspended. */
export const WIN_HANDBACK = `
$ErrorActionPreference='SilentlyContinue'
$since=[datetime]::Parse('__SINCE__', [Globalization.CultureInfo]::InvariantCulture)
$pend=(Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Component Based Servicing\\RebootPending') -or (Test-Path 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\WindowsUpdate\\Auto Update\\RebootRequired')
$pause=[string](Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\WindowsUpdate\\UX\\Settings').PauseUpdatesExpiryTime
$admin=([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$safe=([string](Get-CimInstance Win32_ComputerSystem).BootupState -match 'Fail-safe')
$q=[int](New-Object -ComObject Shell.Application).NameSpace("$env:SystemDrive\\").Self.ExtendedProperty('System.Volume.BitLockerProtection')
$susp=$null
if ($q -in 0,1,2,3,4,6) { $susp=$false } elseif ($q -eq 5) { $susp=$true }
if ($admin) {
  $bcd=(& bcdedit.exe /enum '{current}') -join [Environment]::NewLine
  if ($bcd -match '(?m)^safeboot\\s') { $safe=$true }
  $bl=Get-BitLockerVolume -MountPoint $env:SystemDrive
  if ($bl) { $susp=([string]$bl.ProtectionStatus -eq 'Off' -and [string]$bl.VolumeStatus -ne 'FullyDecrypted') }
}
$crash=@(Get-WinEvent -FilterHashtable @{ LogName='System'; Id=41; ProviderName='Microsoft-Windows-Kernel-Power'; StartTime=$since }).Count + @(Get-WinEvent -FilterHashtable @{ LogName='System'; Id=1001; ProviderName='Microsoft-Windows-WER-SystemErrorReporting'; StartTime=$since }).Count
[pscustomobject]@{ restart=$pend; paused=$pause; safe=$safe; suspended=$susp; crashes=$crash } | ConvertTo-Json -Compress
`;

export interface Probe {
  apps: Record<string, string> | null;
  startup: string[] | null;
  accounts: string[] | null;
  admins: string[] | null;
  printers: string[] | null;
  devices: string[] | null;
  security: MachineSnapshot['security'];
}

async function windowsStartup(scripts: string): Promise<string[] | null> {
  const out = await new Promise<string>((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(scripts, 'windows-startup.ps1')], { windowsHide: true, timeout: 180000, maxBuffer: 8 * 1024 * 1024 }, (_e, o) => resolve(String(o ?? ''))));
  try {
    const j = JSON.parse(out.trim() || 'null');
    return j === null ? null : [...new Set((Array.isArray(j) ? j : [j]).filter((x: any) => x && x.enabled !== false && x.name).map((x: any) => String(x.name)))].sort();
  } catch {
    return null;
  }
}

async function probeWindows(scripts: string): Promise<Probe> {
  const [d, startup] = await Promise.all([powershellScript(WIN_SNAPSHOT, 120000), windowsStartup(scripts)]);
  if (!d) return { apps: null, startup, accounts: null, admins: null, printers: null, devices: null, security: {} };
  const apps: Record<string, string> = {};
  if (d.apps && typeof d.apps === 'object') for (const [k, v] of Object.entries(d.apps)) apps[k] = String(v ?? '');
  return {
    apps,
    startup,
    accounts: arr(d.accounts).sort(),
    admins: arr(d.admins).sort(),
    printers: arr(d.printers).sort(),
    devices: arr(d.devices).sort(),
    security: { antivirus: bool(d.antivirus), firewall: bool(d.firewall), encryption: bool(d.encryption), activated: bool(d.activated), autoLogin: bool(d.autoLogin), uac: bool(d.uac) },
  };
}

/** Printers set up through CUPS (macOS and Linux). */
async function cupsPrinters(): Promise<string[] | null> {
  if (!onPath('lpstat')) return null;
  const r = await sh('LC_ALL=C lpstat -e 2>/dev/null');
  return r.out.split('\n').map((s) => s.trim()).filter(Boolean).sort();
}

async function probeMac(): Promise<Probe> {
  const home = os.homedir();
  const apps: Record<string, string> = {};
  const list = await sh('for a in /Applications/*.app /Applications/*/*.app "$HOME"/Applications/*.app; do [ -d "$a" ] || continue; v=$(plutil -extract CFBundleShortVersionString raw -o - "$a/Contents/Info.plist" 2>/dev/null || defaults read "$a/Contents/Info" CFBundleShortVersionString 2>/dev/null); printf "%s\\t%s\\n" "$(basename "$a" .app)" "$v"; done', 60000);
  for (const line of list.out.split('\n')) {
    const [name, ver] = line.split('\t');
    if (name) apps[name.trim()] = (ver ?? '').trim();
  }
  const startup: string[] = [];
  for (const dir of [path.join(home, 'Library/LaunchAgents'), '/Library/LaunchAgents', '/Library/LaunchDaemons']) for (const n of readdir(dir)) if (n.endsWith('.plist') && !n.startsWith('com.apple.')) startup.push(n.replace(/\.plist$/, ''));
  const users = await sh('dscl . list /Users UniqueID');
  const accounts = users.ok ? users.out.split('\n').map((l) => l.trim().split(/\s+/)).filter(([n, id]) => n && !n.startsWith('_') && Number(id) >= 501 && Number(id) < 100000).map(([n]) => n).sort() : null;
  const adm = await sh('dscl . read /Groups/admin GroupMembership');
  const admins = adm.ok ? adm.out.replace(/^GroupMembership:\s*/, '').split(/\s+/).filter((n) => n && n !== 'root').sort() : null;
  const [fw, fv, gk, sip, auto] = await Promise.all([
    sh('/usr/libexec/ApplicationFirewall/socketfilterfw --getglobalstate'),
    sh('fdesetup status'),
    sh('spctl --status'),
    sh('csrutil status'),
    sh('defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser'),
  ]);
  return {
    apps,
    startup: startup.sort(),
    accounts,
    admins,
    printers: await cupsPrinters(),
    devices: null,
    security: {
      firewall: /enabled|State = [12]/i.test(fw.out) ? true : /disabled|State = 0/i.test(fw.out) ? false : null,
      encryption: /FileVault is On/i.test(fv.out) ? true : /FileVault is Off/i.test(fv.out) ? false : null,
      gatekeeper: /assessments enabled/i.test(gk.out) ? true : /assessments disabled/i.test(gk.out) ? false : null,
      sip: /status: enabled/i.test(sip.out) ? true : /status: disabled/i.test(sip.out) ? false : null,
      autoLogin: auto.ok && !!auto.out,
    },
  };
}

/** Linux display managers' automatic login: GDM, LightDM and SDDM. Null when none of them is set up here. */
export function linuxAutoLogin(files: Record<string, string>): boolean | null {
  let seen = false;
  for (const [f, t] of Object.entries(files)) {
    if (!t) continue;
    seen = true;
    const live = t.split('\n').filter((l) => !/^\s*[#;]/.test(l)).join('\n');
    if (/gdm/.test(f) && /^\s*AutomaticLoginEnable\s*=\s*true\s*$/im.test(live)) return true;
    if (/lightdm/.test(f) && /^\s*autologin-user\s*=\s*\S+/im.test(live)) return true;
    if (/sddm/.test(f) && /\[Autologin\][^[]*^\s*User\s*=\s*\S+/im.test(live)) return true;
  }
  return seen ? false : null;
}

/** The Name= of a .desktop file's main section, unless it is hidden from menus. */
export function desktopName(text: string): string | null {
  const main = text.split(/^\[(?!Desktop Entry\])/m)[0];
  if (/^(NoDisplay|Hidden)\s*=\s*true/im.test(main) || /^Type\s*=\s*(?!Application)/im.test(main)) return null;
  return /^Name\s*=\s*(.+)$/m.exec(main)?.[1]?.trim() ?? null;
}

async function probeLinux(): Promise<Probe> {
  const home = os.homedir();
  const apps: Record<string, string> = {};
  for (const dir of ['/usr/share/applications', '/usr/local/share/applications', path.join(home, '.local/share/applications'), '/var/lib/flatpak/exports/share/applications', path.join(home, '.local/share/flatpak/exports/share/applications'), '/var/lib/snapd/desktop/applications']) {
    for (const n of readdir(dir)) {
      if (!n.endsWith('.desktop')) continue;
      const name = desktopName(read(path.join(dir, n)));
      if (name) apps[name] = '';
    }
  }
  const startup = new Set<string>();
  const hiddenByUser = new Set<string>();
  for (const n of readdir(path.join(home, '.config/autostart'))) {
    const t = read(path.join(home, '.config/autostart', n));
    if (/^(Hidden=true|X-GNOME-Autostart-enabled=false)$/m.test(t)) hiddenByUser.add(n);
    else if (n.endsWith('.desktop')) startup.add(/^Name=(.+)$/m.exec(t)?.[1]?.trim() || n);
  }
  for (const n of readdir('/etc/xdg/autostart')) {
    if (!n.endsWith('.desktop') || hiddenByUser.has(n)) continue;
    const t = read(path.join('/etc/xdg/autostart', n));
    if (!/^Hidden=true$/m.test(t)) startup.add(/^Name=(.+)$/m.exec(t)?.[1]?.trim() || n);
  }
  const passwd = read('/etc/passwd');
  const accounts = passwd
    ? passwd.split('\n').map((l) => l.split(':')).filter((p) => p.length >= 7 && Number(p[2]) >= 1000 && Number(p[2]) < 60000 && !/(nologin|false)$/.test(p[6])).map((p) => p[0]).sort()
    : null;
  const group = read('/etc/group');
  const admins = group ? [...new Set(group.split('\n').map((l) => l.split(':')).filter((p) => ['sudo', 'wheel', 'admin'].includes(p[0])).flatMap((p) => (p[3] ?? '').split(',').map((x) => x.trim()).filter(Boolean)))].sort() : null;
  let devices: string[] | null = null;
  if (onPath('lspci')) {
    const r = await sh("lspci -k 2>/dev/null | awk '/^[0-9a-f]/{if(dev && !drv) print dev; dev=$0; drv=0} /Kernel driver in use/{drv=1} END{if(dev && !drv) print dev}'");
    devices = r.ok ? r.out.split('\n').map((l) => l.replace(/^\S+\s+/, '').trim()).filter(Boolean).sort() : null;
  }
  let firewall: boolean | null = null;
  const ufw = read('/etc/ufw/ufw.conf');
  if (ufw) firewall = /^\s*ENABLED\s*=\s*yes/im.test(ufw);
  if (firewall !== true && onPath('firewall-cmd')) firewall = (await sh('systemctl is-active firewalld')).out === 'active';
  let encryption: boolean | null = null;
  const root = await sh('findmnt -no SOURCE / 2>/dev/null');
  // btrfs shows its subvolume after the device: /dev/nvme0n1p2[/@]
  const dev = root.out.replace(/\[.*\]$/, '').replace(/'/g, '');
  if (root.ok && dev.startsWith('/dev/')) {
    const chain = await sh(`lsblk -s -no TYPE '${dev}' 2>/dev/null`);
    if (chain.ok && chain.out) encryption = /\bcrypt\b/.test(chain.out);
  }
  const dm: Record<string, string> = {};
  for (const f of ['/etc/gdm3/custom.conf', '/etc/gdm/custom.conf', '/etc/lightdm/lightdm.conf', '/etc/sddm.conf']) dm[f] = read(f);
  for (const d of ['/etc/lightdm/lightdm.conf.d', '/usr/share/lightdm/lightdm.conf.d', '/etc/sddm.conf.d']) for (const n of readdir(d)) if (n.endsWith('.conf')) dm[path.join(d, n)] = read(path.join(d, n));
  return { apps, startup: [...startup].sort(), accounts, admins, printers: await cupsPrinters(), devices, security: { firewall, encryption, autoLogin: linuxAutoLogin(dm) } };
}

/** Programs, accounts, printers, devices and security settings on this computer. `scripts` is MendKit's scripts folder. */
export function probeMachine(scripts: string): Promise<Probe> {
  return win ? probeWindows(scripts) : mac ? probeMac() : probeLinux();
}

/** Restart waiting, paused updates, Safe Mode, BitLocker and crashes since check-in. */
export async function handbackFacts(since: string): Promise<Pick<HandbackFacts, 'restartPending' | 'updatesPausedUntil' | 'safeMode' | 'bitlockerSuspended' | 'crashesSince'>> {
  const out = { restartPending: null as boolean | null, updatesPausedUntil: null as string | null, safeMode: null as boolean | null, bitlockerSuspended: null as boolean | null, crashesSince: null as number | null };
  const sinceMs = new Date(since).getTime();
  if (win) {
    const safe = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(since) ? since : new Date(sinceMs || Date.now()).toISOString();
    const d = await powershellScript(WIN_HANDBACK.replace('__SINCE__', safe), 90000);
    if (d) Object.assign(out, { restartPending: bool(d.restart), updatesPausedUntil: d.paused ? String(d.paused) : null, safeMode: bool(d.safe), bitlockerSuspended: bool(d.suspended), crashesSince: typeof d.crashes === 'number' ? d.crashes : null });
    return out;
  }
  const newer = (dir: string, re: RegExp) => readdir(dir).filter((n) => re.test(n)).filter((n) => {
    try {
      return fs.statSync(path.join(dir, n)).mtimeMs >= sinceMs;
    } catch {
      return false;
    }
  }).length;
  if (mac) {
    out.crashesSince = newer('/Library/Logs/DiagnosticReports', /\.panic$|^panic-full-/);
    return out;
  }
  out.crashesSince = fs.existsSync('/var/crash') ? newer('/var/crash', /\.crash$/) : null;
  if (fs.existsSync('/var/run/reboot-required')) out.restartPending = true;
  else if (fs.existsSync('/etc/debian_version')) out.restartPending = false;
  else if (onPath('needs-restarting')) {
    const r = await new Promise<number | null>((resolve) => execFile('needs-restarting', ['-r'], { timeout: 30000 }, (err) => resolve(err ? ((err as { code?: number }).code ?? null) : 0)));
    out.restartPending = r === 1 ? true : r === 0 ? false : null;
  } else if (fs.existsSync('/usr/lib/modules')) out.restartPending = !fs.existsSync(path.join('/usr/lib/modules', os.release()));
  return out;
}

// ---------- The customer's folders and the whole snapshot ----------

const OTHER_USER_SKIP = /^(Public|Default|Default User|All Users|Shared|Guest|desktop\.ini|\.localized|lost\+found|WDAGUtilityAccount|defaultuser\d*)$/i;

/**
 * The customer's folders: `mine` (Desktop, Documents and so on of the account MendKit runs in, from the
 * system), OneDrive on Windows, and the same folders of every other account this account can read.
 */
export function folderSpecs(mine: FolderSpec[], opts: { platform?: NodeJS.Platform; home?: string; usersRoot?: string; oneDrive?: string } = {}): FolderSpec[] {
  const platform = opts.platform ?? process.platform;
  const home = path.resolve(opts.home ?? os.homedir());
  const specs: FolderSpec[] = [];
  const isDir = (p: string) => {
    try {
      return fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  };
  for (const m of mine) if (m.root && isDir(m.root) && path.resolve(m.root) !== home && !specs.some((x) => path.resolve(x.root) === path.resolve(m.root))) specs.push(m);
  const od = opts.oneDrive ?? (platform === 'win32' ? process.env.OneDrive : undefined);
  if (od && isDir(od) && !specs.some((x) => path.resolve(x.root) === path.resolve(od))) specs.push({ id: 'onedrive', label: 'OneDrive', root: od });
  const usersRoot = opts.usersRoot ?? (platform === 'win32' ? path.join(process.env.SystemDrive || 'C:', '\\Users') : platform === 'darwin' ? '/Users' : '/home');
  const subs: [string, string][] = [['Desktop', 'Desktop'], ['Documents', 'Documents'], ['Pictures', 'Pictures'], ['Music', 'Music'], platform === 'darwin' ? ['Movies', 'Movies'] : ['Videos', 'Videos'], ['Downloads', 'Downloads'], ...(platform === 'win32' ? [['OneDrive', 'OneDrive'] as [string, string]] : [])];
  for (const name of readdir(usersRoot).sort()) {
    if (OTHER_USER_SKIP.test(name)) continue;
    const userHome = path.join(usersRoot, name);
    if (path.resolve(userHome) === home) continue;
    for (const [sub, label] of subs) {
      const root = path.join(userHome, sub);
      try {
        if (!fs.statSync(root).isDirectory()) continue;
        fs.readdirSync(root);
        specs.push({ id: `${name}:${sub.toLowerCase()}`, label: `${name}: ${label}`, root });
      } catch {
        /* not there, or this account may not read it */
      }
    }
  }
  return specs;
}

/** Reads the computer: programs, settings, and the names and sizes of the files in the customer's folders. Changes nothing. */
export async function snapshotMachine(opts: { specs: FolderSpec[]; scripts: string; cancelled?: () => boolean; onProgress?: (files: number, folder: string) => void; maxMs?: number; maxFiles?: number }): Promise<{ snap: MachineSnapshot; list: FileList }> {
  const [facts, probe, list] = await Promise.all([gatherFacts(), probeMachine(opts.scripts), walkFolders(opts.specs, { cancelled: opts.cancelled, onProgress: opts.onProgress, maxMs: opts.maxMs, maxFiles: opts.maxFiles })]);
  if (opts.cancelled?.()) throw new Cancelled();
  let freeGb: number | null = null;
  try {
    const st = fs.statfsSync(win ? `${process.env.SystemDrive || 'C:'}\\` : '/');
    freeGb = Math.round(((st.bavail * st.bsize) / 1024 ** 3) * 10) / 10;
  } catch {
    /* unknown */
  }
  let user = '';
  try {
    user = os.userInfo().username;
  } catch {
    /* no name for this account */
  }
  const snap: MachineSnapshot = {
    at: new Date().toISOString(),
    host: os.hostname(),
    user,
    os: friendlyOsName(),
    ...probe,
    freeGb,
    driveHealthy: facts.driveHealthy,
    batteryPercent: facts.batteryPercent !== null ? Math.round(facts.batteryPercent) : null,
    folders: list.folders,
    files: list.files.size,
    partial: list.partial,
  };
  return { snap, list };
}

/** Free space on the system drive, as a percentage, or null. */
export function freePercent(): number | null {
  try {
    const st = fs.statfsSync(win ? `${process.env.SystemDrive || 'C:'}\\` : '/');
    return st.blocks ? (100 * st.bavail) / st.blocks : null;
  } catch {
    return null;
  }
}
