/**
 * Reads and changes for Migrate's settings (Wi-Fi, printers, mapped drives, desktop, fonts, certificates,
 * Outlook), on the computer MendKit runs on. Kept free of Electron so the real-machine checks can call them.
 *
 * Wi-Fi passwords and certificate passwords: read only when the move may carry them (see src/engine/wifi.ts),
 * kept in memory, never written to a log, a report or the console. Files a system exports them to are made in
 * a private temporary folder and deleted straight after they are read (the System information approach).
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { freeTarget } from '../engine/migrate';
import { markOpenPst, OutlookFile, outlookAccounts, OutlookInfo } from '../engine/outlook';
import { printersFromCups, printersFromWindows } from '../engine/printers';
import { progIdApp } from '../engine/oldsettings';
import { CertInfo, drivesFromBookmarks, drivesFromWindows, emptyBundle, HereNow, SettingsBundle } from '../engine/sysmove';
import { Platform } from '../engine/types';
import { nmcliAddArgs, nmFieldsTerse, parseNmcliShow, parseWindowsProfile, WifiProfile, windowsProfileXml } from '../engine/wifi';
import { exportWlanXml } from './sysinfoprobe';
import { childEnv } from '../engine/runner';

// Windows PowerShell 5.1 cannot load its own modules (the certificate cmdlets) with PowerShell 7's module path.
const run = (cmd: string, args: string[], opts: { timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<{ code: number; out: string; err: string }> =>
  new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout: opts.timeout ?? 60000, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', env: childEnv(cmd, opts.env ?? process.env), cwd: opts.cwd }, (err: any, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout ?? ''), err: String(stderr ?? '') }));
  });

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/** A PowerShell script's JSON output (UTF-8, no progress records), run without PowerShell 7's module path. */
async function psJson(script: string, timeout: number): Promise<any> {
  const encoded = Buffer.from(`$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;${script}`, 'utf16le').toString('base64');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { timeout });
  try {
    return JSON.parse(r.out);
  } catch {
    return null;
  }
}

export const WIN_MOVE_CAPTURE = `
$ErrorActionPreference = 'SilentlyContinue'
$o = @{}
$o.printers = @(Get-Printer | ForEach-Object { @{ Name = [string]$_.Name; DriverName = [string]$_.DriverName; PortName = [string]$_.PortName; Type = [string]$_.Type; Location = [string]$_.Location; ShareName = [string]$_.ShareName; ComputerName = [string]$_.ComputerName } })
$o.ports = @(Get-PrinterPort | ForEach-Object { @{ Name = [string]$_.Name; PrinterHostAddress = [string]$_.PrinterHostAddress; PortNumber = [int]$_.PortNumber } })
$o.default = [string](Get-CimInstance Win32_Printer -Filter 'Default=TRUE' | Select-Object -First 1).Name
$o.drives = @(Get-ChildItem -LiteralPath 'HKCU:\\Network' | ForEach-Object { @{ letter = [string]$_.PSChildName; path = [string](Get-ItemProperty -LiteralPath $_.PSPath).RemotePath } })
$o.wallpaper = [string](Get-ItemProperty -LiteralPath 'HKCU:\\Control Panel\\Desktop').WallPaper
$assoc = @(@('Web browser', 'x-scheme-handler/http', 'HKCU:\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice'), @('Email', 'x-scheme-handler/mailto', 'HKCU:\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\mailto\\UserChoice'), @('PDF files', 'application/pdf', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice'))
$o.defaults = @(foreach ($a in $assoc) { $p = [string](Get-ItemProperty -LiteralPath $a[2]).ProgId; if ($p) { @{ what = $a[0]; mime = $a[1]; prog = $p } } })
$fk = Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'
$o.fonts = @(if ($fk) { $fk.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object { @{ name = [string]$_.Name; file = [string]$_.Value } } })
$o.certs = @(Get-ChildItem -LiteralPath 'Cert:\\CurrentUser\\My' | ForEach-Object { @{ subject = [string]$_.GetNameInfo('SimpleName', $false); issuer = [string]$_.GetNameInfo('SimpleName', $true); thumb = [string]$_.Thumbprint; expires = $_.NotAfter.ToUniversalTime().ToString('o'); hasKey = [bool]$_.HasPrivateKey } })
$tb = Join-Path $env:APPDATA 'Microsoft\\Internet Explorer\\Quick Launch\\User Pinned\\TaskBar'
$o.pins = @(Get-ChildItem -LiteralPath $tb -Filter *.lnk | ForEach-Object { $_.BaseName })
$o.arch = [string]$env:PROCESSOR_ARCHITECTURE
$o.classic = [bool](Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\OUTLOOK.EXE')
$o.newOutlook = [bool](Get-AppxPackage -Name 'Microsoft.OutlookForWindows')
$o.outlookRunning = [bool](Get-Process -Name OUTLOOK)
$acc = @()
foreach ($v in '16.0', '15.0') {
  foreach ($k in @(Get-ChildItem -Path "HKCU:\\Software\\Microsoft\\Office\\$v\\Outlook\\Profiles\\*\\9375CFF0413111d3B88A00104B2A6676\\*")) {
    $e = @{}
    foreach ($n in 'Account Name', 'Email', 'IMAP Server', 'POP3 Server', 'SMTP Server', 'Service UID') {
      $d = $k.GetValue($n)
      if ($d -is [byte[]]) { $d = [Text.Encoding]::Unicode.GetString($d).TrimEnd([char]0) }
      if ($d) { $e[$n] = [string]$d }
    }
    if ($e.Count) { $acc += $e }
  }
}
$o.accounts = $acc
$o | ConvertTo-Json -Depth 5 -Compress
`;

export const WIN_MOVE_HERE = `
$ErrorActionPreference = 'SilentlyContinue'
$o = @{}
$o.printers = @(Get-Printer | ForEach-Object { [string]$_.Name })
$o.drivers = @(Get-PrinterDriver | ForEach-Object { [string]$_.Name })
$o.mapped = @(Get-ChildItem -LiteralPath 'HKCU:\\Network' | ForEach-Object { [string]$_.PSChildName })
$fk = Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'
$o.fonts = @(if ($fk) { $fk.PSObject.Properties | Where-Object { $_.Name -notlike 'PS*' } | ForEach-Object { [string]$_.Name } })
$o.certs = @(Get-ChildItem -LiteralPath 'Cert:\\CurrentUser\\My' | ForEach-Object { [string]$_.Thumbprint })
$o.wallpaper = [string](Get-ItemProperty -LiteralPath 'HKCU:\\Control Panel\\Desktop').WallPaper
$o.arch = [string]$env:PROCESSOR_ARCHITECTURE
$o.classic = [bool](Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\OUTLOOK.EXE')
$o.newOutlook = [bool](Get-AppxPackage -Name 'Microsoft.OutlookForWindows')
$o | ConvertTo-Json -Depth 4 -Compress
`;

const list = (x: unknown): any[] => (Array.isArray(x) ? x : x === null || x === undefined || x === '' ? [] : [x]);

const dirFiles = (dir: string, re: RegExp = /./): string[] => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && re.test(e.name)).map((e) => e.name);
  } catch {
    return [];
  }
};
const fileSize = (p: string) => {
  try {
    return fs.statSync(p).size;
  } catch {
    return 0;
  }
};

/** Copies a file into the settings folder that travels with the move. Returns its name there. */
function stage(from: string, staging: string, sub: string, name: string): string | null {
  try {
    const dir = path.join(staging, sub);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(from, path.join(dir, name));
    return `${sub}/${name}`;
  } catch {
    return null;
  }
}

/** Saved Wi-Fi networks on this computer. With keys only when the move may carry them; never logged. */
export async function captureWifi(withKeys: boolean, macAskEach = false): Promise<{ wifi: WifiProfile[]; note: string }> {
  if (process.platform === 'win32') {
    const { xml, note } = await exportWlanXml(withKeys);
    const out: WifiProfile[] = [];
    for (const x of xml) {
      const w = parseWindowsProfile(x);
      if (w && !out.some((o) => o.name === w.name)) out.push(withKeys ? w : { ...w, key: null });
    }
    return { wifi: out, note: withKeys && out.some((w) => w.key === null && w.kind !== 'open' && w.kind !== 'enterprise') ? 'Windows only hands over Wi-Fi passwords to an administrator: restart MendKit as administrator to bring them.' : note };
  }
  if (process.platform === 'darwin') {
    const dev = await macWifiDevice();
    if (!dev) return { wifi: [], note: 'This Mac has no Wi-Fi.' };
    const r = await run('networksetup', ['-listpreferredwirelessnetworks', dev]);
    const names = r.out.split('\n').slice(1).map((l) => l.trim()).filter(Boolean);
    const out: WifiProfile[] = [];
    for (const ssid of names) {
      let key: string | null = null;
      // macOS shows its own password window for each network; without that, only the names can be read.
      if (withKeys && macAskEach) {
        const k = await run('security', ['find-generic-password', '-D', 'AirPort network password', '-a', ssid, '-w'], { timeout: 180000 });
        key = k.code === 0 ? k.out.replace(/\n$/, '') || null : null;
      }
      out.push({ ssid, name: ssid, hidden: false, kind: 'wpa2-psk', autoConnect: true, key });
    }
    return { wifi: out, note: withKeys && !macAskEach ? 'macOS only hands over a Wi-Fi password after asking for this Mac\'s password, once for each network. Tick "Ask for the Wi-Fi passwords" to bring them.' : '' };
  }
  const r = await run('nmcli', ['-t', '-f', 'NAME,UUID,TYPE', 'connection', 'show']);
  if (r.code !== 0) return { wifi: [], note: 'Saved Wi-Fi networks can be moved when NetworkManager is in use. This system does not use it.' };
  const out: WifiProfile[] = [];
  for (const line of r.out.split('\n')) {
    const [name, uuid, type] = nmFieldsTerse(line);
    if (type !== '802-11-wireless' || !uuid) continue;
    const fields = '802-11-wireless.ssid,802-11-wireless.hidden,connection.autoconnect,802-11-wireless-security.key-mgmt,802-11-wireless-security.psk,802-11-wireless-security.wep-key0,802-1x.eap';
    const s = await run('nmcli', ['-t', ...(withKeys ? ['-s'] : []), '-f', fields, 'connection', 'show', 'uuid', uuid]);
    const w = s.code === 0 ? parseNmcliShow(s.out, name) : null;
    if (w) out.push(withKeys ? w : { ...w, key: null });
  }
  return { wifi: out, note: '' };
}

export async function macWifiDevice(): Promise<string | null> {
  const r = await run('networksetup', ['-listallhardwareports']);
  const m = /Hardware Port: (?:Wi-Fi|AirPort)\s*\nDevice: (\S+)/.exec(r.out);
  return m ? m[1] : null;
}

/** CUPS printers (Mac and Linux). */
/**
 * CUPS answers in the computer's language (French writes "nom : uri", German has its own word for the default);
 * the parsers read the English wording ("device for X: uri"), in UTF-8 so printer names with accents survive.
 */
const C_LOCALE = () => {
  const l = process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8';
  return { ...process.env, LC_ALL: l, LANG: l, LANGUAGE: '' };
};

async function cupsPrinters() {
  const v = await run('lpstat', ['-v'], { env: C_LOCALE() });
  if (v.code !== 0 && !v.out) return [];
  const d = await run('lpstat', ['-d'], { env: C_LOCALE() });
  const names = v.out.split('\n').map((l) => /^\S+\s+\S+\s+(\S+?):/.exec(l.trim())?.[1]).filter((x): x is string => !!x);
  const opts: Record<string, string> = {};
  for (const n of names) opts[n] = (await run('lpoptions', ['-p', n])).out;
  return printersFromCups(v.out, d.out, opts);
}

/**
 * Reads this computer's settings into a bundle, with the files that go with it (wallpaper, certificates, the
 * printer export) copied into `staging`. Wi-Fi passwords only when `wifiKeys`; certificate private keys only
 * when a password was chosen for them (`pfxPassword`), and never for a key Windows marks as not exportable.
 */
export async function captureSettings(o: { computer: string; staging: string; wifiKeys: boolean; macAskWifi?: boolean; pfxPassword?: string | null; elevated: boolean; light?: boolean }): Promise<SettingsBundle> {
  const platform = process.platform as Platform;
  const home = os.homedir();
  const b = emptyBundle(platform, o.computer, os.userInfo().username, home);
  fs.mkdirSync(o.staging, { recursive: true });
  const wifi = await captureWifi(o.wifiKeys, o.macAskWifi);
  b.wifi = wifi.wifi;
  b.wifiKeys = o.wifiKeys && b.wifi.some((w) => !!w.key);
  if (wifi.note) b.notes.push(wifi.note);
  if (platform === 'win32') {
    const r = (await psJson(WIN_MOVE_CAPTURE, 180000)) ?? {};
    b.printers = printersFromWindows({ printers: list(r.printers), ports: list(r.ports), default: r.default });
    b.arch = String(r.arch ?? '').toLowerCase().replace('amd64', 'x64') || undefined;
    b.drives = drivesFromWindows(list(r.drives));
    const wp = String(r.wallpaper ?? '');
    if (wp && fs.existsSync(wp)) {
      const name = path.basename(wp).replace(/^TranscodedWallpaper$/i, 'Wallpaper.jpg');
      const rel = stage(wp, o.staging, 'wallpaper', /\.[a-z0-9]{2,4}$/i.test(name) ? name : `${name}.jpg`);
      if (rel) b.desktop.wallpaper = { file: rel, name: path.basename(rel) };
    }
    b.desktop.pins = list(r.pins).map(String);
    b.desktop.defaults = list(r.defaults).map((d: any) => ({ what: String(d.what), mime: String(d.mime), app: progIdApp(String(d.prog)) }));
    const local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    const fontDir = path.join(local, 'Microsoft', 'Windows', 'Fonts');
    // Only fonts installed for this person (in their own fonts folder), not Windows' own.
    b.fonts = list(r.fonts).filter((f: any) => String(f.file).toLowerCase().startsWith(fontDir.toLowerCase()) || !/[\\/]/.test(String(f.file)) && fs.existsSync(path.join(fontDir, String(f.file)))).map((f: any) => ({ name: String(f.name), file: path.basename(String(f.file)) }));
    // Printers: Windows' own printer migration as administrator, so drivers come too.
    if (o.light) {
      /* a quick look for the report: no printer export */
    } else if (o.elevated && b.printers.some((p) => p.connection !== 'virtual')) {
      const file = path.join(o.staging, 'printers', 'printers.printerExport');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const pb = await run(path.join(process.env.windir ?? 'C:\\Windows', 'System32', 'spool', 'tools', 'PrintBrm.exe'), ['-B', '-F', file], { timeout: 900000 });
      if (pb.code === 0 && fileSize(file) > 0) b.printbrm = 'printers/printers.printerExport';
      else b.notes.push('Windows could not save the printer drivers (PrintBrm). Network printers whose driver is already on the new computer are still added; the others are listed.');
    } else if (!o.elevated && b.printers.some((p) => p.connection !== 'virtual')) b.notes.push('Printer drivers come with the move only when MendKit runs as administrator on the old computer.');
    // Certificates: the public part always; the private key only when a password was chosen for it.
    for (const c of o.light ? [] : list(r.certs)) {
      const thumb = String(c.thumb ?? '').toUpperCase();
      if (!/^[0-9A-F]{40}$/.test(thumb)) continue;
      const info: CertInfo = { subject: String(c.subject ?? ''), issuer: String(c.issuer ?? ''), thumb, expires: String(c.expires ?? ''), hasKey: !!c.hasKey, exportable: false };
      fs.mkdirSync(path.join(o.staging, 'certs'), { recursive: true });
      const cer = path.join(o.staging, 'certs', `${thumb}.cer`);
      if (c.hasKey && o.pfxPassword) {
        const pfx = path.join(o.staging, 'certs', `${thumb}.pfx`);
        const ex = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; $c = Get-Item -LiteralPath ${psq(`Cert:\\CurrentUser\\My\\${thumb}`)}; $p = ConvertTo-SecureString $env:MK_PFX_PW -AsPlainText -Force; try { Export-PfxCertificate -Cert $c -FilePath ${psq(pfx)} -Password $p -CryptoAlgorithmOption AES256_SHA256 | Out-Null } catch [System.Management.Automation.ParameterBindingException] { Export-PfxCertificate -Cert $c -FilePath ${psq(pfx)} -Password $p | Out-Null }; 'MK_PFX_OK'`], { env: { ...process.env, MK_PFX_PW: o.pfxPassword }, timeout: 60000 });
        if (/MK_PFX_OK/.test(ex.out) && fs.existsSync(pfx)) {
          b.certs.push({ ...info, exportable: true, file: `certs/${thumb}.pfx`, withKey: true });
          continue;
        }
      }
      const ex = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Export-Certificate -Cert (Get-Item -LiteralPath ${psq(`Cert:\\CurrentUser\\My\\${thumb}`)}) -FilePath ${psq(cer)} -Type CERT | Out-Null; 'MK_CER_OK'`], { timeout: 60000 });
      b.certs.push({ ...info, ...(/MK_CER_OK/.test(ex.out) ? { file: `certs/${thumb}.cer` } : {}), withKey: false });
    }
    if (o.light) b.certs = list(r.certs).filter((c: any) => /^[0-9A-F]{40}$/i.test(String(c.thumb))).map((c: any) => ({ subject: String(c.subject ?? ''), issuer: String(c.issuer ?? ''), thumb: String(c.thumb).toUpperCase(), expires: String(c.expires ?? ''), hasKey: !!c.hasKey, exportable: false }));
    if (b.certs.some((c) => c.hasKey && !c.withKey)) b.notes.push(o.pfxPassword ? 'Some private keys are marked "not exportable" by Windows and stay on the old computer.' : 'Private keys of certificates stay on the old computer unless you choose to bring them (with a password).');
    b.outlook = await outlookHere(r);
    return b;
  }
  b.printers = await cupsPrinters();
  if (platform === 'darwin') {
    const wp = await run('osascript', ['-e', 'tell application "System Events" to get POSIX path of (picture of desktop 1 as alias)'], { timeout: 20000 });
    const file = wp.out.trim();
    if (wp.code === 0 && file && fs.existsSync(file)) {
      const rel = stage(file, o.staging, 'wallpaper', path.basename(file));
      if (rel) b.desktop.wallpaper = { file: rel, name: path.basename(file) };
    }
    const dock = await run('defaults', ['export', 'com.apple.dock', '-']);
    const apps = dockAppsFromPlist(dock.out);
    if (apps.length) {
      b.desktop.dockApps = apps;
      b.desktop.pins = apps.map((u) => decodeURIComponent(u).replace(/\/$/, '').split('/').pop()!.replace(/\.app$/, ''));
    }
    b.fonts = dirFiles(path.join(home, 'Library', 'Fonts'), /\.(ttf|otf|ttc|dfont)$/i).map((f) => ({ name: f, file: f }));
    const ids = await run('security', ['find-identity', '-v']);
    for (const m of ids.out.matchAll(/\)\s+([0-9A-F]{40})\s+"([^"]+)"/g)) b.certs.push({ subject: m[2], issuer: '', thumb: m[1], expires: '9999-12-31T00:00:00.000Z', hasKey: true, exportable: false });
    if (b.certs.length) b.notes.push('On a Mac, certificates with a private key are exported from Keychain Access (File, Export Items), which asks for this Mac\'s password; a program cannot answer that for you.');
    b.outlook = fs.existsSync('/Applications/Microsoft Outlook.app') ? { classic: false, newOutlook: false, mac: true, accounts: [], pst: [], ost: [], signatures: 0, templates: 0, autocomplete: 0 } : null;
    return b;
  }
  // Linux
  try {
    b.drives = drivesFromBookmarks(fs.readFileSync(path.join(home, '.config', 'gtk-3.0', 'bookmarks'), 'utf8'));
  } catch {
    /* none */
  }
  const de = linuxDesktop();
  const bgSchema = de === 'cinnamon' ? 'org.cinnamon.desktop.background' : 'org.gnome.desktop.background';
  const uri = (await run('gsettings', ['get', bgSchema, 'picture-uri'])).out.trim().replace(/^'|'$/g, '');
  const wpFile = uri.startsWith('file://') ? decodeURIComponent(uri.slice(7)) : '';
  if (wpFile && fs.existsSync(wpFile) && !wpFile.startsWith('/usr/share/')) {
    const rel = stage(wpFile, o.staging, 'wallpaper', path.basename(wpFile));
    if (rel) b.desktop.wallpaper = { file: rel, name: path.basename(wpFile) };
  }
  if (de === 'gnome' || de === 'cinnamon') {
    const schema = de === 'gnome' ? 'org.gnome.shell' : 'org.cinnamon';
    const fav = (await run('gsettings', ['get', schema, 'favorite-apps'])).out;
    const ids = [...fav.matchAll(/'([^']+\.desktop)'/g)].map((m) => m[1]);
    if (ids.length) {
      b.desktop.favorites = { schema, ids };
      b.desktop.pins = ids.map((i) => i.replace(/\.desktop$/, ''));
    }
  }
  for (const [what, mime] of [['Web browser', 'x-scheme-handler/http'], ['Email', 'x-scheme-handler/mailto'], ['PDF files', 'application/pdf'], ['Pictures', 'image/jpeg'], ['Music', 'audio/mpeg'], ['Videos', 'video/mp4']] as const) {
    const id = (await run('xdg-mime', ['query', 'default', mime])).out.trim();
    if (/^[\w.+-]+\.desktop$/.test(id)) b.desktop.defaults.push({ what, mime, app: id.replace(/\.desktop$/, ''), id });
  }
  for (const dir of [path.join(home, '.local', 'share', 'fonts'), path.join(home, '.fonts')]) for (const f of dirFiles(dir, /\.(ttf|otf|ttc|pfb|woff2?)$/i)) b.fonts.push({ name: f, file: f });
  return b;
}

/** Outlook on this Windows computer: the data files, signatures, templates and the account list (never passwords). */
async function outlookHere(r: any): Promise<OutlookInfo | null> {
  const home = os.homedir();
  const local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA ?? path.join(home, 'AppData', 'Roaming');
  const o = path.join(local, 'Microsoft', 'Outlook');
  const docs = path.join(home, 'Documents', 'Outlook Files');
  const pst: OutlookFile[] = [...dirFiles(o, /\.pst$/i).map((f) => ({ path: path.join(o, f), bytes: fileSize(path.join(o, f)) })), ...dirFiles(docs, /\.pst$/i).map((f) => ({ path: path.join(docs, f), bytes: fileSize(path.join(docs, f)), movesWith: 'Documents' }))];
  const ost = dirFiles(o, /\.ost$/i).map((f) => ({ path: path.join(o, f), bytes: fileSize(path.join(o, f)) }));
  const info: OutlookInfo = {
    classic: !!r.classic,
    newOutlook: !!r.newOutlook,
    running: !!r.outlookRunning,
    accounts: outlookAccounts(list(r.accounts)),
    pst: await markOpenPst(pst, async (p) => (await fs.promises.open(p, 'r')).close()),
    ost,
    signatures: dirFiles(path.join(roaming, 'Microsoft', 'Signatures')).length,
    templates: dirFiles(path.join(roaming, 'Microsoft', 'Templates'), /\.oft$/i).length,
    autocomplete: dirFiles(path.join(o, 'RoamCache'), /^Stream_Autocomplete/i).length,
  };
  return info.classic || info.newOutlook || pst.length || info.signatures ? info : null;
}

/** The Dock's apps from `defaults export com.apple.dock -`. */
export function dockAppsFromPlist(xml: string): string[] {
  const at = xml.indexOf('<key>persistent-apps</key>');
  if (at < 0) return [];
  const rest = xml.slice(at);
  const end = rest.indexOf('<key>persistent-others</key>');
  const part = end > 0 ? rest.slice(0, end) : rest;
  return [...part.matchAll(/<key>_CFURLString<\/key>\s*<string>(file:\/\/[^<]+)<\/string>/g)].map((m) => m[1].replace(/&amp;/g, '&'));
}

export function linuxDesktop(env: NodeJS.ProcessEnv = process.env): HereNow['linuxDesktop'] {
  const d = String(env.XDG_CURRENT_DESKTOP ?? env.DESKTOP_SESSION ?? '').toLowerCase();
  if (/cinnamon|x-cinnamon/.test(d)) return 'cinnamon';
  if (/gnome|ubuntu|unity|pop|budgie/.test(d)) return 'gnome';
  if (/kde|plasma/.test(d)) return 'kde';
  if (/xfce/.test(d)) return 'xfce';
  return 'other';
}

function desktopIds(): string[] {
  const home = os.homedir();
  const dirs = ['/usr/share/applications', '/usr/local/share/applications', '/var/lib/flatpak/exports/share/applications', '/var/lib/snapd/desktop/applications', path.join(home, '.local', 'share', 'applications'), path.join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications')];
  return [...new Set(dirs.flatMap((d) => dirFiles(d, /\.desktop$/)))];
}

/** What is on this computer already, so applying the settings never replaces anything. */
export async function probeHere(): Promise<HereNow & { wallpaper?: string; classic?: boolean; newOutlook?: boolean }> {
  const platform = process.platform as Platform;
  const home = os.homedir();
  const wifi = (await captureWifi(false)).wifi.map((w) => w.name);
  if (platform === 'win32') {
    const r = (await psJson(WIN_MOVE_HERE, 120000)) ?? {};
    const letters = list(r.mapped).map(String);
    for (let c = 65; c <= 90; c++) if (fs.existsSync(`${String.fromCharCode(c)}:\\`)) letters.push(String.fromCharCode(c));
    const local = process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local');
    return { platform, wifi, printers: list(r.printers).map(String), printerDrivers: list(r.drivers).map(String), arch: String(r.arch ?? '').toLowerCase().replace('amd64', 'x64'), letters, fonts: [...list(r.fonts).map(String), ...dirFiles(path.join(local, 'Microsoft', 'Windows', 'Fonts'))], certs: list(r.certs).map(String), wallpaper: String(r.wallpaper ?? ''), classic: !!r.classic, newOutlook: !!r.newOutlook };
  }
  const printers = (await run('lpstat', ['-p'], { env: C_LOCALE() })).out.split('\n').map((l) => /^\S+\s+(\S+)/.exec(l)?.[1]).filter((x): x is string => !!x);
  if (platform === 'darwin') {
    const apps = ['/Applications', path.join(home, 'Applications')].flatMap((d) => {
      try {
        return fs.readdirSync(d).filter((n) => n.endsWith('.app')).map((n) => path.join(d, n));
      } catch {
        return [];
      }
    });
    const certs = [...(await run('security', ['find-certificate', '-a', '-Z', path.join(home, 'Library', 'Keychains', 'login.keychain-db')])).out.matchAll(/SHA-1 hash:\s*([0-9A-F]{40})/g)].map((m) => m[1]);
    const wp = await run('osascript', ['-e', 'tell application "System Events" to get POSIX path of (picture of desktop 1 as alias)'], { timeout: 20000 });
    return { platform, wifi, printers, macApps: apps, wifiDevice: await macWifiDevice(), fonts: dirFiles(path.join(home, 'Library', 'Fonts')), certs, wallpaper: wp.code === 0 ? wp.out.trim() : '' };
  }
  let bookmarks: string[] = [];
  try {
    bookmarks = fs.readFileSync(path.join(home, '.config', 'gtk-3.0', 'bookmarks'), 'utf8').split('\n').filter(Boolean);
  } catch {
    /* none */
  }
  const de = linuxDesktop();
  const bg = (await run('gsettings', ['get', de === 'cinnamon' ? 'org.cinnamon.desktop.background' : 'org.gnome.desktop.background', 'picture-uri'])).out.trim().replace(/^'|'$/g, '');
  return { platform, wifi, printers, bookmarks, desktopIds: desktopIds(), linuxDesktop: de, fonts: [...dirFiles(path.join(home, '.local', 'share', 'fonts')), ...dirFiles(path.join(home, '.fonts'))], certs: [], wallpaper: bg.startsWith('file://') ? decodeURIComponent(bg.slice(7)) : '' };
}

/** The value a setting has now, read just before MendKit changes it, so the Undo Center can put it back. */
export async function currentValue(kind: 'favorites' | 'default-app', key: string): Promise<string> {
  if (kind === 'favorites') return (await run('gsettings', ['get', key, 'favorite-apps'])).out.trim();
  return (await run('xdg-mime', ['query', 'default', key])).out.trim();
}

// ---------- changes (each one runs only after the question on the screen; see src/main/movecore.ts) ----------

/** Windows: adds one Wi-Fi profile. The profile (with its password) is written to a private folder and deleted straight away. */
export async function addWifiWindows(p: WifiProfile, elevated: boolean): Promise<{ ok: boolean; note?: string }> {
  const xml = windowsProfileXml(p);
  if (!xml) return { ok: false, note: 'This network cannot be added from here. Join it from the Wi-Fi menu.' };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-wlan-'));
  try {
    const file = path.join(dir, 'profile.xml');
    fs.writeFileSync(file, xml, { mode: 0o600 });
    // netsh reads the file name as written (no shell), so names with %, quotes or spaces arrive unchanged.
    const r = await run('netsh.exe', ['wlan', 'add', 'profile', `filename=${file}`, `user=${elevated ? 'all' : 'current'}`]);
    return r.code === 0 ? { ok: true } : { ok: false, note: /wlansvc|AutoConfig/i.test(r.out) ? 'This computer has no Wi-Fi, or its Wi-Fi service is not running.' : 'Windows did not accept this network. Join it from the Wi-Fi menu.' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Linux: adds one NetworkManager connection. */
export async function addWifiNmcli(p: WifiProfile): Promise<{ ok: boolean; note?: string }> {
  const args = nmcliAddArgs(p);
  if (!args) return { ok: false, note: 'This network cannot be added from here. Join it from the Wi-Fi menu.' };
  const r = await run('nmcli', args);
  return r.code === 0 ? { ok: true } : { ok: false, note: /not authorized|permission/i.test(r.err + r.out) ? 'NetworkManager did not allow this account to add networks. Join it from the Wi-Fi menu.' : 'NetworkManager did not accept this network. Join it from the Wi-Fi menu.' };
}

/** Adds a certificate with its private key. The password goes to the importer through its environment, never as an argument. */
export async function importPfx(file: string, password: string): Promise<{ ok: boolean; note?: string }> {
  if (process.platform === 'win32') {
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; Import-PfxCertificate -FilePath ${psq(file)} -CertStoreLocation 'Cert:\\CurrentUser\\My' -Password (ConvertTo-SecureString $env:MK_PFX_PW -AsPlainText -Force) | Out-Null; 'MK_PFX_OK'`], { env: { ...process.env, MK_PFX_PW: password } });
    return /MK_PFX_OK/.test(r.out) ? { ok: true } : { ok: false, note: /password/i.test(r.err) ? 'The password was not the one chosen on the old computer.' : 'Windows did not accept the certificate.' };
  }
  // Linux: the shared NSS store, with the password in a private file that is deleted straight away.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-pk12-'));
  try {
    const pw = path.join(dir, 'pw');
    fs.writeFileSync(pw, password, { mode: 0o600 });
    const db = `sql:${path.join(os.homedir(), '.pki', 'nssdb')}`;
    fs.mkdirSync(path.join(os.homedir(), '.pki', 'nssdb'), { recursive: true });
    const r = await run('pk12util', ['-i', file, '-d', db, '-w', pw]);
    return r.code === 0 ? { ok: true } : { ok: false, note: r.code === 127 || /ENOENT/.test(r.err) ? 'This needs the pk12util program (the libnss3-tools or nss-tools package).' : 'The certificate could not be added (wrong password?).' };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Copies the wallpaper picture into Pictures, Wallpaper from old computer, never replacing a file. Returns where it went. */
export async function placeWallpaper(file: string, pictures: string): Promise<string> {
  const dir = path.join(pictures, 'Wallpaper from old computer');
  await fs.promises.mkdir(dir, { recursive: true });
  const st = await fs.promises.stat(file);
  const place = await freeTarget(path.join(dir, path.basename(file)), st.size, 'migrated');
  if (place.exists) return place.target;
  await fs.promises.copyFile(file, place.target, fs.constants.COPYFILE_EXCL);
  return place.target;
}

const bookmarksFile = () => path.join(os.homedir(), '.config', 'gtk-3.0', 'bookmarks');

/** Linux: adds a network place to the file manager's list (one line), unless it is there already. */
export async function addBookmark(url: string): Promise<{ ok: boolean; note?: string }> {
  if (!/^(smb|sftp|nfs|afp|ftp|dav|davs):\/\/\S+$/i.test(url)) return { ok: false, note: 'Not a network address.' };
  const f = bookmarksFile();
  let text = '';
  try {
    text = fs.readFileSync(f, 'utf8');
  } catch {
    /* first bookmark */
  }
  if (text.split('\n').some((l) => l.split(' ')[0] === url)) return { ok: true };
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, `${text}${text && !text.endsWith('\n') ? '\n' : ''}${url}\n`);
  return { ok: true };
}

/** Takes out exactly the line MendKit added; the rest of the list is left as it is. */
export async function removeBookmark(url: string): Promise<{ ok: boolean; note?: string }> {
  const f = bookmarksFile();
  let text: string;
  try {
    text = fs.readFileSync(f, 'utf8');
  } catch {
    return { ok: true };
  }
  const lines = text.split('\n');
  const keep = lines.filter((l) => l !== url);
  if (keep.length !== lines.length) fs.writeFileSync(f, keep.join('\n'));
  return { ok: true };
}

/** Windows: the drive letters of BitLocker drives that are locked right now (Explorer's own property, no administrator needed). */
export const WIN_LOCKED_DRIVES = `
$ErrorActionPreference = 'SilentlyContinue'
$sh = New-Object -ComObject Shell.Application
$out = @(foreach ($d in [IO.DriveInfo]::GetDrives()) { $l = $d.Name.Substring(0, 2); $v = $sh.NameSpace(17).ParseName($l).ExtendedProperty('System.Volume.BitLockerProtection'); if ($v -eq 6) { $l } })
ConvertTo-Json -InputObject $out -Compress
`;

/** Drives locked by BitLocker that the person may want to unlock first. */
export async function lockedBitlocker(): Promise<string[]> {
  if (process.platform === 'win32') return list(await psJson(WIN_LOCKED_DRIVES, 60000)).map(String);
  if (process.platform === 'linux') {
    const r = await run('lsblk', ['-J', '-o', 'NAME,FSTYPE,MOUNTPOINT,SIZE,LABEL']);
    const { bitlockerFromLsblk } = await import('../engine/olddrive');
    return bitlockerFromLsblk(r.out).map((d) => `${d.device}${d.size ? ` (${d.size})` : ''}`);
  }
  return [];
}
