/**
 * Reads for the System information screen. Kept free of Electron so the real-machine checks can call them.
 * The product key and Wi-Fi passwords are returned to the screen only: nothing here writes them to a log,
 * the job history or the console, and the Wi-Fi export files that hold passwords are deleted straight away.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ActivationRaw, decodeProductKey, InstalledProgram, isGenericKey, parseWlanXml, programsFromMac, programsFromTabs, programsFromUninstall, WifiNetwork } from '../engine/sysinfo';
import { nmFields, psList } from './hijackprobe';
import { powershellScript } from './system';

const exec = (cmd: string, args: string[], opts: { cwd?: string; timeout?: number } = {}): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: opts.timeout ?? 60000, maxBuffer: 16 * 1024 * 1024, cwd: opts.cwd, encoding: 'utf8' }, (err: any, stdout) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout ?? '') }));
  });

export const WIN_ACTIVATION = `
$ErrorActionPreference = 'SilentlyContinue'
$p = Get-CimInstance SoftwareLicensingProduct -Filter "ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f' AND PartialProductKey IS NOT NULL" | Select-Object -First 1
$s = Get-CimInstance SoftwareLicensingService
$cv = Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion'
$st = $null
if ($p) { $st = [int]$p.LicenseStatus }
@{ product = [string]$cv.ProductName; edition = [string]$cv.EditionID; build = [string]$cv.CurrentBuild; status = $st; channel = [string]$p.ProductKeyChannel; partial = [string]$p.PartialProductKey; firmware = [bool]$s.OA3xOriginalProductKey } | ConvertTo-Json -Compress
`;

export const WIN_PRODUCT_KEY = `
$ErrorActionPreference = 'SilentlyContinue'
$d = (Get-ItemProperty 'HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion').DigitalProductId
$f = (Get-CimInstance SoftwareLicensingService).OA3xOriginalProductKey
$id = ''
if ($d) { $id = [Convert]::ToBase64String([byte[]]$d) }
@{ id = $id; firmware = [string]$f } | ConvertTo-Json -Compress
`;

export const WIN_PROGRAMS = `
$ErrorActionPreference = 'SilentlyContinue'
$keys = 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKLM:\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*', 'HKCU:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'
$list = @(foreach ($k in $keys) { Get-ItemProperty $k | Where-Object { $_.DisplayName } | ForEach-Object { @{ name = [string]$_.DisplayName; version = [string]$_.DisplayVersion; publisher = [string]$_.Publisher; date = [string]$_.InstallDate; size = [int64]$_.EstimatedSize; system = [int]$_.SystemComponent; parent = [string]$_.ParentKeyName; release = [string]$_.ReleaseType } } })
$store = @(Get-AppxPackage | Where-Object { -not $_.IsFramework -and [string]$_.SignatureKind -eq 'Store' } | ForEach-Object { @{ name = [string]$_.Name; version = [string]$_.Version } })
@{ list = $list; store = $store } | ConvertTo-Json -Depth 4 -Compress
`;

export async function readActivation(): Promise<ActivationRaw | null> {
  if (process.platform !== 'win32') return null;
  return powershellScript(WIN_ACTIVATION, 90000);
}

export interface ProductKeys {
  installed: string | null;
  installedGeneric: boolean;
  firmware: string | null;
}

export async function readProductKeys(): Promise<ProductKeys | null> {
  if (process.platform !== 'win32') return null;
  const r = await powershellScript(WIN_PRODUCT_KEY, 90000);
  if (!r) return null;
  const installed = r.id ? decodeProductKey(Buffer.from(String(r.id), 'base64')) : null;
  const firmware = /^[A-Z0-9]{5}(-[A-Z0-9]{5}){4}$/.test(String(r.firmware ?? '')) ? String(r.firmware) : null;
  return { installed, installedGeneric: !!installed && isGenericKey(installed), firmware };
}

/**
 * Runs netsh's profile export in a private temporary folder, reads the files, and deletes the folder straight
 * away (the files hold the passwords in plain text when withKeys is set). Also used by Migrate, which keeps the
 * profiles in memory only. Nothing here writes a profile or a key anywhere else.
 */
export async function exportWlanXml(withKeys: boolean): Promise<{ xml: string[]; note: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-wlan-'));
  try {
    // netsh writes to the folder it runs in when no folder is named, so paths with spaces need no quoting.
    const r = await exec('netsh.exe', ['wlan', 'export', 'profile', ...(withKeys ? ['key=clear'] : [])], { cwd: dir });
    const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.xml'));
    if (!files.length) return { xml: [], note: r.code !== 0 && /wlansvc|AutoConfig/i.test(r.out) ? 'This computer has no Wi-Fi, or its Wi-Fi service is not running.' : '' };
    return { xml: files.map((f) => fs.readFileSync(path.join(dir, f), 'utf8')), note: '' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function windowsWlanProfiles(withKeys: boolean): Promise<{ profiles: ReturnType<typeof parseWlanXml>[]; note: string }> {
  const { xml, note } = await exportWlanXml(withKeys);
  return { profiles: xml.map((x) => parseWlanXml(x)).filter(Boolean), note };
}

async function macWifiDevice(): Promise<string | null> {
  const r = await exec('networksetup', ['-listallhardwareports']);
  const m = /Hardware Port: (?:Wi-Fi|AirPort)\s*\nDevice: (\S+)/.exec(r.out);
  return m ? m[1] : null;
}

/** Saved Wi-Fi networks, without their passwords. */
export async function listWifi(): Promise<{ networks: WifiNetwork[]; note: string }> {
  if (process.platform === 'win32') {
    const { profiles, note } = await windowsWlanProfiles(false);
    const seen = new Set<string>();
    const networks = profiles.filter((p) => p && !seen.has(p.name) && seen.add(p.name)).map((p) => ({ name: p!.name, security: p!.security, hasPassword: p!.hasPassword }));
    return { networks, note: networks.length ? '' : note || 'No saved Wi-Fi networks were found.' };
  }
  if (process.platform === 'darwin') {
    const dev = await macWifiDevice();
    if (!dev) return { networks: [], note: 'This Mac has no Wi-Fi.' };
    const r = await exec('networksetup', ['-listpreferredwirelessnetworks', dev]);
    const networks = r.out
      .split('\n')
      .slice(1)
      .map((l) => l.trim())
      .filter(Boolean)
      .map((name) => ({ name, security: '', hasPassword: true }));
    return { networks, note: networks.length ? '' : 'No saved Wi-Fi networks were found.' };
  }
  const r = await exec('nmcli', ['-t', '-f', 'NAME,TYPE', 'connection', 'show']);
  if (r.code !== 0) return { networks: [], note: 'Saved Wi-Fi networks can be listed when NetworkManager is in use. This system does not use it.' };
  const networks = r.out
    .split('\n')
    .map(nmFields)
    .filter((f) => f[1] === '802-11-wireless' && f[0])
    .map((f) => ({ name: f[0], security: '', hasPassword: true }));
  return { networks, note: networks.length ? '' : 'No saved Wi-Fi networks were found.' };
}

/** One saved network's password, only when asked for on the screen. */
export async function wifiPassword(name: string): Promise<{ password: string | null; note: string }> {
  name = String(name ?? '');
  if (!name || name.length > 64 || /[\0\r\n]/.test(name)) throw new Error('That is not a Wi-Fi network name.');
  if (process.platform === 'win32') {
    const { profiles } = await windowsWlanProfiles(true);
    const p = profiles.find((x) => x?.name === name);
    if (!p) return { password: null, note: 'That network is no longer saved on this computer.' };
    if (!p.hasPassword) return { password: null, note: 'This network has no password.' };
    if (p.password === null) return { password: null, note: /Enterprise/.test(p.security) ? 'This network signs in with a user name and password of its own (a work or school network), not a shared Wi-Fi password.' : 'Windows did not hand over the password. On the Dashboard, click Restart as administrator, then try again.' };
    return { password: p.password, note: '' };
  }
  if (process.platform === 'darwin') {
    // macOS asks for the Mac's own password in a window of its own before it hands this over.
    const r = await exec('security', ['find-generic-password', '-D', 'AirPort network password', '-a', name, '-w'], { timeout: 180000 });
    const pw = r.out.replace(/\n$/, '');
    return r.code === 0 && pw ? { password: pw, note: '' } : { password: null, note: 'The password was not shown. macOS asks for the Mac\'s own password first: click Show password again and enter it in the window that opens.' };
  }
  const r = await exec('nmcli', ['-s', '-g', '802-11-wireless-security.psk', 'connection', 'show', 'id', name]);
  const pw = r.out.replace(/\n$/, '');
  return r.code === 0 && pw ? { password: pw, note: '' } : { password: null, note: 'The password could not be read. The network may have no password, or it is saved for another user.' };
}

/** Everything installed, for the inventory file. */
export async function readPrograms(): Promise<InstalledProgram[]> {
  if (process.platform === 'win32') {
    const r = await powershellScript(WIN_PROGRAMS, 120000);
    if (!r) return [];
    const list = programsFromUninstall(psList(r.list));
    for (const a of psList(r.store)) list.push({ name: String(a.name), version: String(a.version ?? ''), publisher: '', installed: '', sizeMb: null, source: 'Microsoft Store' });
    return list;
  }
  if (process.platform === 'darwin') {
    const r = await exec('system_profiler', ['SPApplicationsDataType', '-json'], { timeout: 180000 });
    return programsFromMac(r.out);
  }
  const out: InstalledProgram[] = [];
  const dpkg = await exec('dpkg-query', ['-W', '-f', '${Package}\\t${Version}\\n']);
  if (dpkg.code === 0) out.push(...programsFromTabs(dpkg.out, 'Package (apt)'));
  else {
    const rpm = await exec('rpm', ['-qa', '--qf', '%{NAME}\\t%{VERSION}-%{RELEASE}\\t%{VENDOR}\\n']);
    if (rpm.code === 0) out.push(...programsFromTabs(rpm.out, 'Package (rpm)'));
    else {
      const pac = await exec('pacman', ['-Q']);
      if (pac.code === 0) out.push(...programsFromTabs(pac.out.replace(/ /g, '\t'), 'Package (pacman)'));
    }
  }
  const flat = await exec('flatpak', ['list', '--app', '--columns=name,version,origin']);
  if (flat.code === 0) out.push(...programsFromTabs(flat.out, 'Flatpak'));
  const snap = await exec('snap', ['list']);
  if (snap.code === 0) out.push(...programsFromTabs(snap.out.split('\n').slice(1).map((l) => l.trim().split(/\s+/).slice(0, 2).join('\t')).join('\n'), 'Snap'));
  return out;
}
