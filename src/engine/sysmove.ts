/**
 * Settings that are not files: Wi-Fi networks, printers, mapped network drives, the desktop (wallpaper, pinned
 * apps, default apps), fonts and certificates. The old computer reads them into a SettingsBundle; it travels
 * with the move (over the encrypted link, in a drive backup, or read from an old drive); and the new computer
 * turns it into an apply plan. Every change in the plan carries a safety block (what it changes, how it is
 * undone), runs only after a question on the screen that the main process checks for, and is recorded so the
 * Undo Center can put it back. Nothing already on the new computer is replaced.
 */
import * as path from 'path';
import { OutlookInfo } from './outlook';
import { cupsAddPrinterCommand, defaultPrinterCommand, PrinterInfo, printbrmRestoreCommand, printerPlans, removePrinterCommand, windowsAddPrinterCommand, windowsSharedPrinterCommand } from './printers';
import { CommandDef, Platform, SafetyDef } from './types';
import { macSecurity, needsKey, nmcliAddArgs, stripKeys, WifiProfile, wifiPlan, windowsProfileXml } from './wifi';

export interface MappedDrive {
  /** Windows drive letter (Z), or '' for a Mac or Linux bookmark. */
  letter: string;
  /** \\server\share on Windows, smb://server/share elsewhere. Never a user name or password. */
  path: string;
}

export interface DesktopInfo {
  /** The wallpaper image, inside the settings folder that travels with the move (wallpaper/<name>). */
  wallpaper?: { file: string; name: string };
  /** Pinned apps by name (Windows taskbar, Mac Dock, Linux favourites), for the list of what to pin again. */
  pins: string[];
  /** Mac: the Dock's apps, as file URLs (file:///Applications/Safari.app/). */
  dockApps?: string[];
  /** Linux GNOME or Cinnamon: the favourite apps' desktop file ids. */
  favorites?: { schema: 'org.gnome.shell' | 'org.cinnamon'; ids: string[] };
  /** The default app for each kind of file or link: what (web browser, mail, PDF), app name, and on Linux its desktop id. */
  defaults: { what: string; mime: string; app: string; id?: string }[];
}

export interface FontInfo {
  /** The font's name as Windows lists it ("Lato Bold (TrueType)"), or the file name elsewhere. */
  name: string;
  /** The font file's name. The file itself moves as the "fonts" item. */
  file: string;
}

export interface CertInfo {
  subject: string;
  issuer: string;
  /** SHA-1 thumbprint, upper-case hex: the certificate's id in Windows and in the Mac keychain. */
  thumb: string;
  expires: string;
  hasKey: boolean;
  /** The private key can be exported (Windows marks some keys as not exportable when they are installed). */
  exportable: boolean;
  /** Inside the settings folder: certs/<thumb>.cer, or certs/<thumb>.pfx when the key came too. */
  file?: string;
  withKey?: boolean;
}

export interface SettingsBundle {
  mendkit: 'settings';
  version: 1;
  platform: Platform;
  computer: string;
  user: string;
  home: string;
  made: string;
  wifi: WifiProfile[];
  /** True when the Wi-Fi passwords came with it (live link, or ticked for a drive backup). */
  wifiKeys: boolean;
  printers: PrinterInfo[];
  /** Windows: PrintBrm's export of every queue, port and driver, inside the settings folder. */
  printbrm?: string;
  /** The processor kind the PrintBrm export's drivers are for (x64, arm64). */
  arch?: string;
  drives: MappedDrive[];
  desktop: DesktopInfo;
  fonts: FontInfo[];
  certs: CertInfo[];
  outlook: OutlookInfo | null;
  /** What could not be read, in plain words. */
  notes: string[];
}

export function emptyBundle(platform: Platform, computer: string, user: string, home: string): SettingsBundle {
  return { mendkit: 'settings', version: 1, platform, computer, user, home, made: new Date().toISOString(), wifi: [], wifiKeys: false, printers: [], drives: [], desktop: { pins: [], defaults: [] }, fonts: [], certs: [], outlook: null, notes: [] };
}

/** The bundle as it may be written to a drive: Wi-Fi passwords only when the person ticked that they may be. */
export function bundleForDrive(b: SettingsBundle, keysReadableOnDrive: boolean): SettingsBundle {
  return keysReadableOnDrive ? { ...b } : { ...b, wifi: stripKeys(b.wifi), wifiKeys: false };
}

/** Reads a bundle that arrived (from a drive or the other computer), refusing anything that is not one. */
export function readBundle(json: unknown): SettingsBundle {
  const b = json as SettingsBundle;
  if (!b || b.mendkit !== 'settings' || !['win32', 'darwin', 'linux'].includes(b.platform)) throw new Error('These are not settings saved by MendKit');
  const arr = <T>(x: T[] | undefined): T[] => (Array.isArray(x) ? x : []);
  return { ...b, wifi: arr(b.wifi).filter((w) => w && typeof w.ssid === 'string' && w.ssid.length > 0 && w.ssid.length <= 64), printers: arr(b.printers).filter((p) => p && typeof p.name === 'string'), drives: arr(b.drives).filter((d) => d && typeof d.path === 'string'), desktop: { pins: arr(b.desktop?.pins).map(String), defaults: arr(b.desktop?.defaults), ...(b.desktop?.wallpaper ? { wallpaper: b.desktop.wallpaper } : {}), ...(b.desktop?.dockApps ? { dockApps: arr(b.desktop.dockApps).map(String) } : {}), ...(b.desktop?.favorites ? { favorites: b.desktop.favorites } : {}) }, fonts: arr(b.fonts), certs: arr(b.certs), notes: arr(b.notes).map(String), outlook: b.outlook ?? null };
}

// ---------- mapped drives ----------

/** \\server\share\folder as smb://server/share/folder (spaces and other characters written the way URLs need). */
export function uncToSmb(unc: string): string | null {
  const parts = unc.replace(/\//g, '\\').split('\\').filter(Boolean);
  if (!/^\\\\/.test(unc.replace(/\//g, '\\')) || parts.length < 2) return null;
  return `smb://${parts.map((p) => encodeURIComponent(p)).join('/')}`;
}

/** smb://server/share as \\server\share. */
export function smbToUnc(url: string): string | null {
  const m = /^smb:\/\/(?:[^@/]*@)?([^/]+)\/(.+?)\/?$/i.exec(url);
  if (!m) return null;
  return `\\\\${decodeURIComponent(m[1])}\\${m[2].split('/').map(decodeURIComponent).join('\\')}`;
}

/** Mapped drives from Windows' HKCU\Network list (letter and RemotePath only; the user name is not read). */
export function drivesFromWindows(list: { letter?: string; path?: string }[]): MappedDrive[] {
  return list.filter((d) => /^[A-Za-z]$/.test(String(d.letter ?? '')) && /^\\\\[^\\]+\\[^\\]+/.test(String(d.path ?? ''))).map((d) => ({ letter: String(d.letter).toUpperCase(), path: String(d.path) }));
}

/** Network places in a GTK bookmarks file (Linux file managers). */
export function drivesFromBookmarks(text: string): MappedDrive[] {
  return text.split('\n').map((l) => l.trim().split(' ')[0]).filter((u) => /^(smb|sftp|nfs|afp|ftp|dav|davs):\/\//i.test(u)).map((u) => ({ letter: '', path: u.replace(/\/\/[^@/]*@/, '//') }));
}

// ---------- apply plan ----------

/** What is on the new computer already, so nothing is replaced. */
export interface HereNow {
  platform: Platform;
  wifi: string[];
  printers: string[];
  printerDrivers?: string[];
  /** The processor kind of this computer (x64, arm64), for PrintBrm's drivers. */
  arch?: string;
  /** Windows drive letters in use (local drives and mapped drives). */
  letters?: string[];
  /** Linux: the GTK bookmarks file's lines. */
  bookmarks?: string[];
  /** Linux: desktop file ids installed here, for favourites and default apps. */
  desktopIds?: string[];
  /** Mac: app bundles installed here (/Applications/Safari.app). */
  macApps?: string[];
  linuxDesktop?: 'gnome' | 'cinnamon' | 'kde' | 'xfce' | 'other';
  fonts?: string[];
  certs?: string[];
  /** Windows: the Wi-Fi adapter exists (netsh works); Mac: its device name (en0). */
  wifiDevice?: string | null;
}

export type ApplyAction =
  | { kind: 'wifi-windows'; profile: WifiProfile }
  | { kind: 'wifi-nmcli'; profile: WifiProfile }
  | { kind: 'pfx-import'; cert: CertInfo }
  | { kind: 'wallpaper'; file: string }
  | { kind: 'bookmark'; url: string };

export type UndoRecord =
  | { kind: 'wifi'; platform: Platform; name: string; device?: string }
  | { kind: 'printer'; platform: Platform; name: string }
  | { kind: 'drive'; letter: string }
  | { kind: 'bookmark'; url: string }
  | { kind: 'wallpaper'; platform: Platform; previous: string; schema?: string }
  | { kind: 'dock'; backup: string }
  | { kind: 'favorites'; schema: string; previous: string }
  | { kind: 'default-app'; mime: string; previous: string }
  | { kind: 'font'; valueName: string }
  | { kind: 'cert'; platform: Platform; thumb: string }
  /** Browser data put in place after a move: each file and the copy kept of what it replaced. */
  | { kind: 'browser'; name: string; placed: { path: string; backup: string | null }[]; backupDir: string };

export interface ApplyEntry {
  id: string;
  section: 'wifi' | 'printers' | 'drives' | 'desktop' | 'fonts' | 'certs';
  name: string;
  verdict: 'move' | 'manual' | 'skip';
  detail: string;
  after?: string;
  /** A Settings page that does the rest by hand (ms-settings:defaultapps). */
  page?: string;
  safety?: SafetyDef;
  command?: CommandDef;
  action?: ApplyAction;
  /** Filled in by the main process before the change runs (it may need the value as it is now). */
  undo?: UndoRecord;
  /** For a change that adds several things at once (fonts): one record each. */
  undos?: UndoRecord[];
  technical?: string;
}

/** The safety block for each kind of change, checked by the safety test like a catalog command's. */
export const APPLY_SAFETY: Record<ApplyEntry['section'] | 'wallpaper' | 'pins' | 'defaults', SafetyDef> = {
  wifi: { level: 'change', warn: 'Adds the Wi-Fi networks from the old computer, with their passwords where they came. Networks already saved here are left as they are.', undo: 'Undo Center, Settings from the old computer, Put back: the networks MendKit added are removed.' },
  printers: { level: 'change', warn: 'Adds printers from the old computer. Printers already on this computer are never replaced.', undo: 'Undo Center, Settings from the old computer, Put back: the printers MendKit added are removed again.' },
  drives: { level: 'change', warn: 'Adds the old computer\'s network drives (paths only, never a user name or password). Windows connects them at the next sign-in and asks for the password if the server needs one.', undo: 'Undo Center, Settings from the old computer, Put back: the drive letters MendKit added are removed.' },
  desktop: { level: 'change', warn: 'Changes the desktop to match the old computer.', undo: 'Undo Center, Settings from the old computer, Put back.' },
  wallpaper: { level: 'change', warn: 'Sets the wallpaper from the old computer. The picture is copied into Pictures first.', undo: 'Undo Center, Settings from the old computer, Put back: the previous wallpaper comes back.' },
  pins: { level: 'change', warn: 'Sets the apps in the Dock or favourites to the ones from the old computer that are installed here.', undo: 'Undo Center, Settings from the old computer, Put back: the previous list comes back.' },
  defaults: { level: 'change', warn: 'Makes the old computer\'s default apps the defaults here, where the same app is installed.', undo: 'Undo Center, Settings from the old computer, Put back: the previous default app comes back.' },
  fonts: { level: 'change', warn: 'Installs the fonts from the old computer for this account. Fonts already here are left as they are.', undo: 'Undo Center, Settings from the old computer, Put back: the fonts are uninstalled again (the files stay in the fonts folder).' },
  certs: { level: 'change', warn: 'Adds the old computer\'s personal certificates to this account. A certificate already here is left as it is.', undo: 'Undo Center, Settings from the old computer, Put back: the certificates MendKit added are removed.' },
};

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const cmd = (id: string, name: string, exec: string, args: string[], admin: boolean, safety: SafetyDef, ok: string, problem: string, notes?: CommandDef['friendly'] extends infer F ? F extends { notes?: infer N } ? N : never : never): CommandDef => ({ id, name, description: '', exec, args, admin, literalArgs: true, typicalMinutes: 1, timeoutMinutes: 5, safety, friendly: { title: name, ok, problem, ...(notes ? { notes } : {}) } });

/** Windows: one mapped drive, written where Windows keeps them (HKCU\Network), only when the letter is free. */
export function windowsDriveCommand(d: MappedDrive): CommandDef {
  if (!/^[A-Z]$/.test(d.letter)) throw new Error('Bad drive letter');
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$k = ${psq(`HKCU:\\Network\\${d.letter}`)}`,
    `if ((Test-Path -LiteralPath $k) -or (Test-Path -LiteralPath ${psq(`${d.letter}:\\`)})) { 'MK_LETTER_TAKEN'; exit 0 }`,
    '$null = New-Item -Path $k',
    `New-ItemProperty -LiteralPath $k -Name RemotePath -Value ${psq(d.path)} -PropertyType String | Out-Null`,
    "New-ItemProperty -LiteralPath $k -Name ConnectionType -Value 1 -PropertyType DWord | Out-Null",
    "New-ItemProperty -LiteralPath $k -Name ProviderName -Value 'Microsoft Windows Network' -PropertyType String | Out-Null",
    "New-ItemProperty -LiteralPath $k -Name ProviderType -Value 131072 -PropertyType DWord | Out-Null",
    "New-ItemProperty -LiteralPath $k -Name DeferFlags -Value 4 -PropertyType DWord | Out-Null",
    "'MK_DRIVE_ADDED'",
  ].join('\n');
  return cmd(`move-drive-${d.letter}`, `Map ${d.letter}: to ${d.path}`, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], false, APPLY_SAFETY.drives, `${d.letter}: will connect to ${d.path} at the next sign-in.`, `${d.letter}: could not be mapped. Map it in File Explorer, This PC, Map network drive.`, [{ pattern: 'MK_LETTER_TAKEN', level: 'info', message: `${d.letter}: is already used on this computer, so it was left as it is. Map ${d.path} to another letter in File Explorer.` }]);
}

/** Windows: sets the wallpaper (the picture has already been copied into Pictures). */
export function wallpaperCommand(platform: Platform, file: string, linuxSchema?: string): CommandDef {
  const ok = 'The wallpaper from the old computer is set.';
  const problem = 'The wallpaper could not be set. Right-click the desktop and choose the picture from Pictures, Wallpaper from old computer.';
  if (platform === 'win32') {
    const script = [
      `$f = ${psq(file)}`,
      "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class MkWallpaper { [DllImport(\"user32.dll\", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool SystemParametersInfo(int a, int b, string c, int d); }'",
      'if (-not [MkWallpaper]::SystemParametersInfo(20, 0, $f, 3)) { exit 1 }',
      "'MK_WALLPAPER_SET'",
    ].join('\n');
    return cmd('move-wallpaper', 'Set the wallpaper', 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], false, APPLY_SAFETY.wallpaper, ok, problem);
  }
  if (platform === 'darwin') {
    const as = `tell application "System Events" to tell every desktop to set picture to POSIX file "${file.replace(/[\\"]/g, '\\$&')}"`;
    return cmd('move-wallpaper', 'Set the wallpaper', 'osascript', ['-e', as], false, APPLY_SAFETY.wallpaper, ok, `${problem} MendKit needs permission to control System Events (Permissions in the menu).`);
  }
  const schema = linuxSchema ?? 'org.gnome.desktop.background';
  const uri = `file://${file.split('/').map(encodeURIComponent).join('/')}`;
  const dark = schema === 'org.gnome.desktop.background' ? `; gsettings writable ${schema} picture-uri-dark >/dev/null 2>&1 && gsettings set ${schema} picture-uri-dark ${shq(uri)}` : '';
  return cmd('move-wallpaper', 'Set the wallpaper', 'sh', ['-c', `gsettings set ${schema} picture-uri ${shq(uri)}${dark}`], false, APPLY_SAFETY.wallpaper, ok, problem);
}

/** Mac: the Dock's apps from the old Mac that are installed on this one, with the Dock as it is saved first. */
export function dockCommand(apps: string[], backup: string): CommandDef {
  const dicts = apps.map((u) => `<dict><key>tile-data</key><dict><key>file-data</key><dict><key>_CFURLString</key><string>${u.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]!)}</string><key>_CFURLStringType</key><integer>15</integer></dict></dict><key>tile-type</key><string>file-tile</string></dict>`);
  const args = ['-c', `defaults export com.apple.dock ${shq(backup)} && defaults write com.apple.dock persistent-apps -array ${dicts.map(shq).join(' ')} && killall Dock && echo MK_DOCK_SET`];
  return cmd('move-dock', 'Put the old Mac\'s apps in the Dock', 'sh', args, false, APPLY_SAFETY.pins, 'The Dock now has the apps from the old Mac that are installed here.', 'The Dock could not be changed. Drag the apps into the Dock from Applications.');
}

/** Linux: GNOME or Cinnamon favourites. */
export function favoritesCommand(schema: string, ids: string[]): CommandDef {
  if (!/^org\.(gnome\.shell|cinnamon)$/.test(schema)) throw new Error('Bad schema');
  const list = `[${ids.map((i) => `'${i.replace(/['\\]/g, '')}'`).join(', ')}]`;
  return cmd('move-favorites', 'Pin the old computer\'s favourite apps', 'gsettings', ['set', schema, 'favorite-apps', list], false, APPLY_SAFETY.pins, 'The favourite apps from the old computer that are installed here are pinned.', 'The favourite apps could not be set. Right-click each app and choose Pin to Dash or Add to panel.');
}

/** Linux: one default app (xdg-mime). */
export function defaultAppCommand(mime: string, id: string): CommandDef {
  if (!/^[\w.+-]+\/[\w.+-]+$/.test(mime) || !/^[\w.+-]+\.desktop$/.test(id)) throw new Error('Bad default app');
  return cmd(`move-default-${mime.replace(/\W+/g, '-')}`, `Open ${mime} with ${id.replace(/\.desktop$/, '')}`, 'xdg-mime', ['default', id, mime], false, APPLY_SAFETY.defaults, `${id.replace(/\.desktop$/, '')} now opens ${mime}.`, 'The default app could not be set. Set it in Settings, Default Applications.');
}

/** Windows: registers fonts that arrived in this account's fonts folder (HKCU), only names not already there. */
export function windowsFontsCommand(fonts: FontInfo[], dir: string): CommandDef {
  // Each pair is added with a leading comma, so one font is not flattened into two strings.
  // Only a file name from the bundle, joined to this account's fonts folder: never a path elsewhere.
  const lines = fonts.map((f) => `$fonts += ,@(${psq(f.name)}, ${psq(path.win32.join(dir, path.win32.basename(String(f.file))))})`);
  const script = [
    "$ErrorActionPreference = 'Continue'",
    "$k = 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'",
    'if (-not (Test-Path -LiteralPath $k)) { $null = New-Item -Path $k -Force }',
    "Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class MkFonts { [DllImport(\"gdi32.dll\", CharSet = CharSet.Unicode)] public static extern int AddFontResource(string f); }'",
    '$added = 0',
    '$fonts = @()',
    ...lines,
    'foreach ($f in $fonts) {',
    '  if (-not (Test-Path -LiteralPath $f[1])) { continue }',
    '  if ($null -ne (Get-ItemProperty -LiteralPath $k -Name $f[0] -ErrorAction SilentlyContinue)) { continue }',
    '  New-ItemProperty -LiteralPath $k -Name $f[0] -Value $f[1] -PropertyType String | Out-Null',
    '  [void][MkFonts]::AddFontResource($f[1]); $added++',
    '}',
    "'MK_FONTS_ADDED ' + $added",
  ].join('\n');
  return cmd('move-fonts', 'Install the fonts from the old computer', 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], false, APPLY_SAFETY.fonts, 'The fonts from the old computer are installed for this account.', 'The fonts could not be installed. Open the fonts folder in Documents and double-click each font, then Install.', [{ pattern: 'MK_FONTS_ADDED (\\d+)', level: 'good', message: '$1 fonts from the old computer are installed for this account.' }]);
}

/** Linux: tells the font cache about fonts that arrived in ~/.local/share/fonts. Nothing else changes. */
export function linuxFontCacheCommand(): CommandDef {
  return { id: 'move-fonts-cache', name: 'Make the new fonts available', description: '', exec: 'fc-cache', args: ['-f'], admin: false, typicalMinutes: 1, safety: { level: 'routine' }, friendly: { title: 'Fonts', ok: 'The fonts from the old computer can be used now.', problem: 'The font list could not be refreshed. Sign out and back in to use the new fonts.' } };
}

/** A public certificate (no private key) added to this account. */
export function certImportCommand(platform: Platform, c: CertInfo, file: string): CommandDef | null {
  if (!/^[0-9A-F]{40}$/.test(c.thumb)) return null;
  const ok = `The certificate for ${c.subject} was added.`;
  const problem = `The certificate for ${c.subject} could not be added.`;
  if (platform === 'win32') {
    const script = `if (Test-Path -LiteralPath ${psq(`Cert:\\CurrentUser\\My\\${c.thumb}`)}) { 'MK_ALREADY_THERE'; exit 0 }; Import-Certificate -FilePath ${psq(file)} -CertStoreLocation 'Cert:\\CurrentUser\\My' -ErrorAction Stop | Out-Null; 'MK_CERT_ADDED'`;
    return cmd(`move-cert-${c.thumb}`, `Add the certificate ${c.subject}`, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], false, APPLY_SAFETY.certs, ok, problem, [{ pattern: 'MK_ALREADY_THERE', level: 'info', message: 'This certificate was already here.' }]);
  }
  if (platform === 'darwin') return cmd(`move-cert-${c.thumb}`, `Add the certificate ${c.subject}`, 'sh', ['-c', `security find-certificate -Z -a "$HOME/Library/Keychains/login.keychain-db" | grep -q ${c.thumb} && { echo MK_ALREADY_THERE; exit 0; }; security import ${shq(file)} -k "$HOME/Library/Keychains/login.keychain-db" && echo MK_CERT_ADDED`], false, APPLY_SAFETY.certs, ok, problem, [{ pattern: 'MK_ALREADY_THERE', level: 'info', message: 'This certificate was already here.' }]);
  // Linux: the shared NSS store Chrome and other programs use (Firefox keeps its own).
  const nick = `MendKit ${c.thumb.slice(0, 8)}`;
  return cmd(`move-cert-${c.thumb}`, `Add the certificate ${c.subject}`, 'sh', ['-c', `command -v certutil >/dev/null || { echo MK_NO_CERTUTIL; exit 1; }; mkdir -p "$HOME/.pki/nssdb"; [ -f "$HOME/.pki/nssdb/cert9.db" ] || certutil -N -d "sql:$HOME/.pki/nssdb" --empty-password; certutil -L -d "sql:$HOME/.pki/nssdb" -n ${shq(nick)} >/dev/null 2>&1 && { echo MK_ALREADY_THERE; exit 0; }; certutil -A -d "sql:$HOME/.pki/nssdb" -n ${shq(nick)} -t ',,' -i ${shq(file)} && echo MK_CERT_ADDED`], false, APPLY_SAFETY.certs, ok, problem, [{ pattern: 'MK_NO_CERTUTIL', level: 'attention', message: 'This needs the certutil program (the libnss3-tools or nss-tools package). Install it and run this again, or import the certificate in the browser\'s settings.' }, { pattern: 'MK_ALREADY_THERE', level: 'info', message: 'This certificate was already here.' }]);
}

/** Fonts as Windows lists them: from a Windows computer by their own names, from elsewhere by file name. */
const winFonts = (b: SettingsBundle, fresh: FontInfo[]): FontInfo[] => (b.platform === 'win32' ? fresh : fresh.filter((f) => /\.(ttf|otf|ttc|otc)$/i.test(f.file)).map((f) => ({ ...f, name: `${f.file.replace(/\.[^.]+$/, '')} (TrueType)` })));

/** What happens to every setting in the bundle on this computer, with the change to run for each that can move. */
export function applyPlan(b: SettingsBundle, here: HereNow, opts: { settingsDir: string; fontsDir?: string; dockBackup?: string; picturesDir?: string }): ApplyEntry[] {
  const out: ApplyEntry[] = [];
  const t = here.platform;
  // A file named in the bundle, inside the settings folder that came with it. The bundle is data from another
  // computer or a drive: a name that leads out of that folder ("../../x") is treated as missing.
  const root = path.resolve(opts.settingsDir);
  const inDir = (rel: string): string | null => {
    const p = path.resolve(root, ...String(rel ?? '').split(/[\\/]/));
    return p.startsWith(root + path.sep) ? p : null;
  };
  // Wi-Fi
  const haveWifi = new Set(here.wifi.map((n) => n.toLowerCase()));
  b.wifi.forEach((w, i) => {
    const id = `wifi:${i}`;
    if (haveWifi.has((w.name || w.ssid).toLowerCase()) || haveWifi.has(w.ssid.toLowerCase())) {
      out.push({ id, section: 'wifi', name: w.ssid, verdict: 'skip', detail: `${w.ssid} is already saved on this computer, so it is left as it is.` });
      return;
    }
    const p = wifiPlan(w, t, b.wifiKeys);
    const e: ApplyEntry = { id, section: 'wifi', name: w.ssid, verdict: p.verdict, detail: p.detail, ...(p.after ? { after: p.after } : {}), safety: APPLY_SAFETY.wifi, technical: `${w.kind}${w.hidden ? ', hidden' : ''}${w.autoConnect ? ', joins by itself' : ''}${w.eap ? `, ${w.eap}` : ''}` };
    if (p.verdict === 'move') {
      if (t === 'win32' && windowsProfileXml(w)) e.action = { kind: 'wifi-windows', profile: w };
      else if (t === 'linux' && nmcliAddArgs(w)) e.action = { kind: 'wifi-nmcli', profile: w };
      else if (t === 'darwin' && macSecurity(w) && here.wifiDevice && /^en\d+$/.test(here.wifiDevice)) {
        const sec = macSecurity(w)!;
        e.command = cmd(`move-wifi-${i}`, `Add the Wi-Fi network ${w.ssid}`, 'networksetup', ['-addpreferredwirelessnetworkatindex', here.wifiDevice, w.ssid, '0', sec, ...(needsKey(w) && w.key ? [w.key] : [])], true, APPLY_SAFETY.wifi, `${w.ssid} was added.`, `${w.ssid} could not be added. Join it from the Wi-Fi menu.`);
      } else {
        e.verdict = 'manual';
        e.detail = `${w.ssid} cannot be added on this computer${t === 'darwin' && !here.wifiDevice ? ' (no Wi-Fi was found)' : ''}.`;
        e.after = `Join ${w.ssid} from the Wi-Fi menu.`;
      }
      if (e.verdict === 'move') e.undo = { kind: 'wifi', platform: t, name: t === 'darwin' ? w.ssid : w.name || w.ssid, ...(t === 'darwin' && here.wifiDevice ? { device: here.wifiDevice } : {}) };
    }
    out.push(e);
  });
  // Printers
  const printbrm = t === 'win32' && b.platform === 'win32' && !!b.printbrm && !!inDir(b.printbrm) && (!b.arch || !here.arch || b.arch === here.arch);
  const plans = printerPlans(b.printers, t, { have: here.printers, drivers: here.printerDrivers, printbrm });
  if (printbrm && plans.some((p) => p.how === 'printbrm')) {
    out.push({ id: 'printers-printbrm', section: 'printers', name: `Printers from the old computer (${plans.filter((p) => p.how === 'printbrm').length})`, verdict: 'move', detail: `Put back with their drivers and ports by Windows' own printer migration: ${plans.filter((p) => p.how === 'printbrm').map((p) => p.printer.name).join(', ')}. A printer already here keeps its own settings.`, safety: APPLY_SAFETY.printers, command: printbrmRestoreCommand(inDir(b.printbrm!)!) });
  }
  plans.forEach((p, i) => {
    if (p.how === 'printbrm') return;
    const e: ApplyEntry = { id: `printer:${i}`, section: 'printers', name: p.printer.name, verdict: p.verdict, detail: p.detail, ...(p.after ? { after: p.after } : {}), safety: APPLY_SAFETY.printers, technical: [p.printer.driver, p.printer.uri ?? p.printer.host].filter(Boolean).join(', ') };
    if (p.verdict === 'move') {
      const c = p.how === 'windows-port' ? windowsAddPrinterCommand(p.printer, i) : p.how === 'windows-shared' ? windowsSharedPrinterCommand(p.printer, i) : p.how === 'cups-driverless' ? cupsAddPrinterCommand(p.printer, i) : null;
      if (c) {
        e.command = c;
        e.undo = { kind: 'printer', platform: t, name: p.how === 'cups-driverless' ? c.name.replace(/^Add the printer /, '') : p.how === 'windows-shared' ? p.printer.uri ?? p.printer.name : p.printer.name };
      } else {
        e.verdict = 'manual';
        e.after = `Add ${p.printer.name} from the system printer settings.`;
      }
    }
    out.push(e);
  });
  const def = b.printers.find((p) => p.isDefault && p.connection !== 'virtual');
  if (def && out.some((e) => e.section === 'printers' && e.verdict === 'move' && (e.name === def.name || e.id === 'printers-printbrm'))) {
    out.push({ id: 'printer-default', section: 'printers', name: `Default printer: ${def.name}`, verdict: 'move', detail: `${def.name} becomes the default printer, as on the old computer.${t === 'win32' ? ' If "Let Windows manage my default printer" is on, Windows may change it again.' : ''}`, safety: defaultPrinterCommand(t, def.name).safety, command: defaultPrinterCommand(t, def.name) });
  }
  // Mapped network drives (paths only)
  const letters = new Set((here.letters ?? []).map((l) => l.toUpperCase()));
  const marks = new Set((here.bookmarks ?? []).map((l) => l.split(' ')[0]));
  b.drives.forEach((d, i) => {
    const id = `drive:${i}`;
    const unc = d.path.startsWith('\\\\') ? d.path : smbToUnc(d.path);
    const smb = d.path.startsWith('\\\\') ? uncToSmb(d.path) : d.path;
    const name = d.letter ? `${d.letter}: ${d.path}` : d.path;
    if (t === 'win32') {
      if (!unc || !d.letter) return out.push({ id, section: 'drives', name, verdict: 'manual', detail: `${d.path} was a network place on the old computer.`, after: `In File Explorer, This PC, Map network drive, enter ${unc ?? d.path}.` });
      if (letters.has(d.letter)) return out.push({ id, section: 'drives', name, verdict: 'manual', detail: `${d.letter}: is already used on this computer.`, after: `In File Explorer, This PC, Map network drive: choose a free letter and enter ${unc}.` });
      return out.push({ id, section: 'drives', name, verdict: 'move', detail: `${d.letter}: will connect to ${unc} at the next sign-in. The password is asked for then if the server needs one.`, safety: APPLY_SAFETY.drives, command: windowsDriveCommand({ letter: d.letter, path: unc }), undo: { kind: 'drive', letter: d.letter } });
    }
    if (t === 'linux' && smb) {
      if (marks.has(smb)) return out.push({ id, section: 'drives', name, verdict: 'skip', detail: `${smb} is already in the file manager's list.` });
      return out.push({ id, section: 'drives', name, verdict: 'move', detail: `${smb} is added to the file manager's list of places. It asks for the password when opened.`, safety: APPLY_SAFETY.drives, action: { kind: 'bookmark', url: smb }, undo: { kind: 'bookmark', url: smb } });
    }
    out.push({ id, section: 'drives', name, verdict: 'manual', detail: `${d.path} was a network drive on the old computer.`, after: t === 'darwin' ? `In the Finder: Go, Connect to Server, type ${smb ?? d.path}, click + to keep it, then Connect.` : `Connect to ${smb ?? d.path} from the file manager.` });
  });
  // Desktop
  const wp = b.desktop.wallpaper;
  const wpFile = wp ? inDir(wp.file) : null;
  if (wp && wpFile) {
    const linuxOk = t !== 'linux' || here.linuxDesktop === 'gnome' || here.linuxDesktop === 'cinnamon';
    out.push(linuxOk
      ? { id: 'wallpaper', section: 'desktop', name: 'Wallpaper', verdict: 'move', detail: `The picture "${wp.name}" is copied into Pictures, Wallpaper from old computer, and set as the wallpaper.`, safety: APPLY_SAFETY.wallpaper, action: { kind: 'wallpaper', file: wpFile } }
      : { id: 'wallpaper', section: 'desktop', name: 'Wallpaper', verdict: 'manual', detail: 'The picture is copied into Pictures, Wallpaper from old computer. This desktop sets wallpapers from its own settings.', action: { kind: 'wallpaper', file: wpFile }, after: 'Right-click the desktop, choose the wallpaper setting and pick the picture from Pictures, Wallpaper from old computer.' });
  }
  if (t === 'darwin' && b.platform === 'darwin' && b.desktop.dockApps?.length && opts.dockBackup) {
    const haveApps = new Set((here.macApps ?? []).map((a) => a.replace(/\/$/, '').toLowerCase()));
    const keep = b.desktop.dockApps.filter((u) => {
      const p = decodeURIComponent(u.replace(/^file:\/\//, '')).replace(/\/$/, '').toLowerCase();
      return haveApps.has(p);
    });
    const missing = b.desktop.dockApps.length - keep.length;
    if (keep.length) out.push({ id: 'dock', section: 'desktop', name: 'Apps in the Dock', verdict: 'move', detail: `The Dock gets the ${keep.length} apps from the old Mac's Dock that are installed here${missing ? `; ${missing} are not installed yet and can be dragged in later` : ''}.`, safety: APPLY_SAFETY.pins, command: dockCommand(keep, opts.dockBackup), undo: { kind: 'dock', backup: opts.dockBackup } });
  } else if (t === 'linux' && b.desktop.favorites?.ids.length && (here.linuxDesktop === 'gnome' || here.linuxDesktop === 'cinnamon')) {
    const schema = here.linuxDesktop === 'gnome' ? 'org.gnome.shell' : 'org.cinnamon';
    const ids = new Set(here.desktopIds ?? []);
    const keep = b.desktop.favorites.ids.filter((x) => ids.has(x));
    if (keep.length) out.push({ id: 'favorites', section: 'desktop', name: 'Favourite apps', verdict: 'move', detail: `${keep.length} favourite apps from the old computer that are installed here are pinned.`, safety: APPLY_SAFETY.pins, command: favoritesCommand(schema, keep), undo: { kind: 'favorites', schema, previous: '' } });
  } else if (b.desktop.pins.length) {
    out.push({ id: 'pins', section: 'desktop', name: 'Pinned apps', verdict: 'manual', detail: `${t === 'win32' ? 'Windows does not let programs pin apps to the taskbar or Start' : 'Pinned apps cannot be moved between these systems'}, so here is the list from the old computer: ${b.desktop.pins.slice(0, 20).join(', ')}${b.desktop.pins.length > 20 ? ', and more' : ''}.`, after: t === 'win32' ? 'Open Start, find each app, right-click it and choose Pin to taskbar or Pin to Start.' : t === 'darwin' ? 'Drag each app from Applications into the Dock.' : 'Right-click each app in the app menu and choose Pin or Add to favourites.', page: t === 'win32' ? 'ms-settings:taskbar' : undefined });
  }
  if (b.desktop.defaults.length) {
    if (t === 'linux') {
      const ids = new Set(here.desktopIds ?? []);
      for (const d of b.desktop.defaults) {
        const id = `default:${d.mime}`;
        if (d.id && ids.has(d.id)) out.push({ id, section: 'desktop', name: `${d.what}: ${d.app}`, verdict: 'move', detail: `${d.app} opens ${d.what.toLowerCase()} again, as on the old computer.`, safety: APPLY_SAFETY.defaults, command: defaultAppCommand(d.mime, d.id), undo: { kind: 'default-app', mime: d.mime, previous: '' } });
        else out.push({ id, section: 'desktop', name: `${d.what}: ${d.app}`, verdict: 'manual', detail: `${d.app} was the default for ${d.what.toLowerCase()}; it is not installed here.`, after: `Install ${d.app}, then make it the default in Settings, Default Applications.` });
      }
    } else {
      const list = b.desktop.defaults.map((d) => `${d.what}: ${d.app}`).join('; ');
      out.push({ id: 'defaults', section: 'desktop', name: 'Default apps', verdict: 'manual', detail: `${t === 'win32' ? 'Windows protects default apps so only the person can change them' : 'macOS asks the person to confirm each default app'}. On the old computer: ${list}.`, after: t === 'win32' ? 'Open Settings, Apps, Default apps, click each app in the list and choose what it opens.' : 'Web browser: System Settings, Desktop & Dock, Default web browser. Others: select a file in the Finder, File, Get Info, Open with, choose the app, Change All.', page: t === 'win32' ? 'ms-settings:defaultapps' : undefined });
    }
  }
  // Fonts
  if (b.fonts.length) {
    const have = new Set((here.fonts ?? []).map((f) => f.toLowerCase()));
    const fresh = b.fonts.filter((f) => !have.has(f.name.toLowerCase()) && !have.has(f.file.toLowerCase()));
    const already = b.fonts.length - fresh.length;
    if (t === 'win32' && opts.fontsDir && fresh.length) out.push({ id: 'fonts', section: 'fonts', name: `Fonts (${fresh.length})`, verdict: 'move', detail: `${fresh.length} fonts from the old computer are installed for this account${already ? `; ${already} were already here` : ''}.`, safety: APPLY_SAFETY.fonts, command: windowsFontsCommand(winFonts(b, fresh), opts.fontsDir), undos: winFonts(b, fresh).map((f) => ({ kind: 'font' as const, valueName: f.name })), technical: fresh.map((f) => f.name).join('\n') });
    else if (t === 'linux' && fresh.length) out.push({ id: 'fonts', section: 'fonts', name: `Fonts (${fresh.length})`, verdict: 'move', detail: `${fresh.length} fonts arrive in this account's fonts folder and are made available.`, command: linuxFontCacheCommand(), technical: fresh.map((f) => f.name).join('\n') });
    else if (fresh.length) out.push({ id: 'fonts', section: 'fonts', name: `Fonts (${fresh.length})`, verdict: 'skip', detail: `${fresh.length} fonts arrive in this account's Fonts folder, where the Mac finds them by itself.` });
  }
  // Certificates
  const haveCerts = new Set((here.certs ?? []).map((c) => c.toUpperCase()));
  b.certs.forEach((c) => {
    const id = `cert:${c.thumb}`;
    const name = `Certificate: ${c.subject}`;
    if (haveCerts.has(c.thumb.toUpperCase())) return out.push({ id, section: 'certs', name, verdict: 'skip', detail: 'This certificate is already here.' });
    if (new Date(c.expires).getTime() < Date.now()) return out.push({ id, section: 'certs', name, verdict: 'skip', detail: `This certificate ran out on ${c.expires.slice(0, 10)}, so it is not added.` });
    const certFile = c.file ? inDir(c.file) : null;
    if (!certFile) return out.push({ id, section: 'certs', name, verdict: 'manual', detail: c.hasKey && !c.exportable ? 'Its private key was marked "not exportable" when it was installed, so the system will not hand it over.' : 'It could not be read on the old computer.', after: `Ask ${c.issuer} for the certificate again, or export it on the old computer from the certificate manager.` });
    if (c.withKey) {
      if (t === 'darwin') return out.push({ id, section: 'certs', name, verdict: 'manual', detail: 'The certificate and its private key arrive as a .pfx file protected by the password chosen on the old computer.', after: 'Double-click the .pfx file in Documents, Certificates from old computer. Keychain Access opens and asks for that password.' });
      return out.push({ id, section: 'certs', name, verdict: 'move', detail: 'Added with its private key, using the password chosen on the old computer.', safety: APPLY_SAFETY.certs, action: { kind: 'pfx-import', cert: { ...c, file: certFile } }, undo: { kind: 'cert', platform: t, thumb: c.thumb } });
    }
    const command = certImportCommand(t, c, certFile);
    if (!command) return out.push({ id, section: 'certs', name, verdict: 'manual', detail: 'This certificate cannot be added automatically.', after: 'Import it from Documents, Certificates from old computer.' });
    out.push({ id, section: 'certs', name, verdict: 'move', detail: 'Added without a private key (the key stays on the old computer).', safety: APPLY_SAFETY.certs, command, undo: { kind: 'cert', platform: t, thumb: c.thumb } });
  });
  return out;
}

/** The command that takes back one change. Built from the record's fields, never from saved command text. */
export function undoCommand(r: UndoRecord): CommandDef | null {
  const safety: SafetyDef = { level: 'change', warn: 'Takes back a setting MendKit brought from the old computer.', undo: 'Apply the settings from the old computer again in Migrate.' };
  const mk = (id: string, name: string, exec: string, args: string[], admin = false) => cmd(id, name, exec, args, admin, safety, `${name}: done.`, `${name} did not work. Change it back in the system settings.`);
  switch (r.kind) {
    case 'wifi':
      if (r.platform === 'win32') return mk('move-undo-wifi', `Remove the Wi-Fi network ${r.name}`, 'netsh.exe', ['wlan', 'delete', 'profile', `name=${r.name}`]);
      if (r.platform === 'darwin') {
        if (!/^en\d+$/.test(r.device ?? '')) return null;
        return mk('move-undo-wifi', `Remove the Wi-Fi network ${r.name}`, 'networksetup', ['-removepreferredwirelessnetwork', r.device!, r.name], true);
      }
      return mk('move-undo-wifi', `Remove the Wi-Fi network ${r.name}`, 'nmcli', ['connection', 'delete', 'id', r.name]);
    case 'printer':
      return removePrinterCommand(r.platform, r.name);
    case 'drive':
      if (!/^[A-Z]$/.test(r.letter)) return null;
      return mk('move-undo-drive', `Remove the mapped drive ${r.letter}:`, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$k = ${psq(`HKCU:\\Network\\${r.letter}`)}; if (Test-Path -LiteralPath $k) { Remove-Item -LiteralPath $k }`]);
    case 'wallpaper':
      if (!r.previous) return null;
      return wallpaperCommand(r.platform, r.previous, r.schema);
    case 'dock':
      return mk('move-undo-dock', 'Put the Dock back as it was', 'sh', ['-c', `defaults import com.apple.dock ${shq(r.backup)} && killall Dock`]);
    case 'favorites':
      if (!/^org\.(gnome\.shell|cinnamon)$/.test(r.schema) || !r.previous) return null;
      return mk('move-undo-favorites', 'Put the favourite apps back', 'gsettings', ['set', r.schema, 'favorite-apps', r.previous]);
    case 'default-app':
      if (!r.previous) return null;
      return defaultAppCommand(r.mime, r.previous);
    case 'font':
      return mk('move-undo-font', `Take away the font ${r.valueName}`, 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$k = 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'; if ($null -ne (Get-ItemProperty -LiteralPath $k -Name ${psq(r.valueName)} -ErrorAction SilentlyContinue)) { Remove-ItemProperty -LiteralPath $k -Name ${psq(r.valueName)} }`]);
    case 'browser':
      return null; // put back by MendKit itself (Migrate's Undo Center handles it)
    case 'cert':
      if (!/^[0-9A-F]{40}$/i.test(r.thumb)) return null;
      if (r.platform === 'win32') return mk('move-undo-cert', 'Remove a certificate MendKit added', 'powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$c = ${psq(`Cert:\\CurrentUser\\My\\${r.thumb.toUpperCase()}`)}; if (Test-Path -LiteralPath $c) { Remove-Item -LiteralPath $c }`]);
      if (r.platform === 'darwin') return mk('move-undo-cert', 'Remove a certificate MendKit added', 'security', ['delete-certificate', '-Z', r.thumb.toUpperCase()]);
      return mk('move-undo-cert', 'Remove a certificate MendKit added', 'sh', ['-c', `certutil -D -d "sql:$HOME/.pki/nssdb" -n ${shq(`MendKit ${r.thumb.toUpperCase().slice(0, 8)}`)}`]);
    case 'bookmark':
      return null; // done in the main process: the one line MendKit added is taken out of the bookmarks file
  }
}

/** Plain words for an undo record, for the Undo Center. */
export function undoLabel(r: UndoRecord): string {
  switch (r.kind) {
    case 'wifi':
      return `Wi-Fi network ${r.name}`;
    case 'printer':
      return `Printer ${r.name}`;
    case 'drive':
      return `Mapped drive ${r.letter}:`;
    case 'bookmark':
      return `Network place ${r.url}`;
    case 'wallpaper':
      return 'Wallpaper';
    case 'dock':
      return 'Apps in the Dock';
    case 'favorites':
      return 'Favourite apps';
    case 'default-app':
      return `Default app for ${r.mime}`;
    case 'font':
      return `Font ${r.valueName}`;
    case 'cert':
      return `Certificate ${r.thumb.slice(0, 8)}`;
    case 'browser':
      return `${r.name} bookmarks and history from the old computer`;
  }
}
