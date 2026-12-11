import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AppDef, AppList } from './apps';
import { dumpHive, Hive, HiveDump, HiveError } from './regf';
import { CHROMIUM_FILES } from './browserdata';
import { ItemSpec } from './migrate';
import { CommandDef, Platform } from './types';

/**
 * Reading user data off a drive taken out of another computer (or a mounted backup image).
 * Nothing here writes to the old drive.
 */

export interface OldProfile {
  name: string;
  home: string;
  platform: Platform;
  /** The top of the old system (the folder that holds Users or home), used to look for installed apps. */
  systemRoot: string;
}

const SKIP = new Set(['public', 'default', 'default user', 'all users', 'shared', 'guest', 'defaultapppool', 'lost+found', '.localized']);
const SECRETS = ['logins.json', 'logins-backup.json', 'key4.db', 'cert9.db', 'cookies.sqlite', 'cookies.sqlite-wal', 'parent.lock', 'lock', '.parentlock', 'cache2', 'startupCache', 'Crash Reports', 'Pending Pings'];

const isDir = (p: string): boolean => {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const dirs = (p: string): string[] => {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
};
/** Finds a child folder whatever its letter case (an NTFS drive mounted on Linux is case-sensitive). */
const child = (dir: string, name: string): string | null => {
  const hit = dirs(dir).find((d) => d.toLowerCase() === name.toLowerCase());
  return hit ? path.join(dir, hit) : null;
};

function profileKind(home: string): Platform | null {
  if (child(home, 'AppData') || fs.existsSync(path.join(home, 'NTUSER.DAT'))) return 'win32';
  if (child(home, 'Library')) return 'darwin';
  if (['.config', '.bashrc', '.profile', '.local'].some((n) => fs.existsSync(path.join(home, n)))) return 'linux';
  return null;
}

/** Looks for user profiles on an old drive. `root` can be the drive, a Users or home folder, or one profile. */
export function findProfiles(root: string): OldProfile[] {
  const out: OldProfile[] = [];
  const seen = new Set<string>();
  const addFrom = (container: string, systemRoot: string, fallback: Platform) => {
    for (const name of dirs(container)) {
      if (SKIP.has(name.toLowerCase()) || name.startsWith('.')) continue;
      const home = path.join(container, name);
      if (seen.has(home)) continue;
      const kind = profileKind(home) ?? (dirs(home).some((d) => ['documents', 'desktop', 'pictures'].includes(d.toLowerCase())) ? fallback : null);
      if (!kind) continue;
      seen.add(home);
      out.push({ name, home, platform: kind, systemRoot });
    }
  };
  const users = child(root, 'Users');
  if (users) addFrom(users, root, child(root, 'Windows') ? 'win32' : 'darwin');
  const old = child(root, 'Windows.old');
  const oldUsers = old ? child(old, 'Users') : null;
  if (old && oldUsers) addFrom(oldUsers, old, 'win32');
  const home = child(root, 'home');
  if (home) addFrom(home, root, 'linux');
  if (!out.length) {
    // The folder picked may itself be a Users/home folder, or one profile.
    const self = profileKind(root);
    if (self) out.push({ name: path.basename(root), home: root, platform: self, systemRoot: path.dirname(path.dirname(root)) });
    else addFrom(root, path.dirname(root), /^users$/i.test(path.basename(root)) ? 'win32' : 'linux');
  }
  return out;
}

/** The same items a live migration offers, located inside an old profile. */
export function oldItems(p: OldProfile): ItemSpec[] {
  const h = p.home;
  const sub = (...names: string[]): string => {
    let cur = h;
    for (const n of names) cur = child(cur, n) ?? path.join(cur, n);
    return cur;
  };
  const items: ItemSpec[] = [
    { id: 'desktop', label: 'Desktop', root: sub('Desktop') },
    { id: 'documents', label: 'Documents', root: sub('Documents') },
    { id: 'pictures', label: 'Pictures', root: sub('Pictures') },
    { id: 'music', label: 'Music', root: sub('Music') },
    { id: 'videos', label: 'Videos', root: p.platform === 'darwin' ? sub('Movies') : sub('Videos') },
    { id: 'downloads', label: 'Downloads', root: sub('Downloads') },
  ];
  // Windows can redirect user folders into OneDrive; offer those too when they hold files.
  if (p.platform === 'win32') {
    for (const [id, label, name] of [['desktop', 'Desktop', 'Desktop'], ['documents', 'Documents', 'Documents'], ['pictures', 'Pictures', 'Pictures']] as const) {
      const od = sub('OneDrive', name);
      const plain = items.find((i) => i.id === id)!;
      if (isDir(od) && dirs(plain.root).length + files(plain.root) === 0) plain.root = od;
      void label;
    }
  }
  const vs = ['workspaceStorage', 'globalStorage', 'History'];
  if (p.platform === 'win32') {
    items.push(
      { id: 'firefox', label: 'Firefox profile (bookmarks, history, add-ons)', root: sub('AppData', 'Roaming', 'Mozilla', 'Firefox'), exclude: SECRETS },
      { id: 'thunderbird', label: 'Thunderbird mail and settings', root: sub('AppData', 'Roaming', 'Thunderbird'), exclude: SECRETS },
      { id: 'libreoffice', label: 'LibreOffice settings', root: sub('AppData', 'Roaming', 'LibreOffice') },
      { id: 'vscode', label: 'VS Code settings', root: sub('AppData', 'Roaming', 'Code', 'User'), exclude: vs },
      { id: 'chrome-bookmarks', label: 'Chrome bookmarks and history', root: sub('AppData', 'Local', 'Google', 'Chrome', 'User Data', 'Default'), only: CHROMIUM_FILES },
      { id: 'edge-bookmarks', label: 'Edge favourites and history', root: sub('AppData', 'Local', 'Microsoft', 'Edge', 'User Data', 'Default'), only: CHROMIUM_FILES },
      { id: 'brave-bookmarks', label: 'Brave bookmarks and history', root: sub('AppData', 'Local', 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default'), only: CHROMIUM_FILES },
    );
  } else if (p.platform === 'darwin') {
    const s = ['Library', 'Application Support'];
    items.push(
      { id: 'firefox', label: 'Firefox profile (bookmarks, history, add-ons)', root: sub(...s, 'Firefox'), exclude: SECRETS },
      { id: 'thunderbird', label: 'Thunderbird mail and settings', root: sub('Library', 'Thunderbird'), exclude: SECRETS },
      { id: 'libreoffice', label: 'LibreOffice settings', root: sub(...s, 'LibreOffice') },
      { id: 'vscode', label: 'VS Code settings', root: sub(...s, 'Code', 'User'), exclude: vs },
      { id: 'chrome-bookmarks', label: 'Chrome bookmarks and history', root: sub(...s, 'Google', 'Chrome', 'Default'), only: CHROMIUM_FILES },
      { id: 'edge-bookmarks', label: 'Edge favourites and history', root: sub(...s, 'Microsoft Edge', 'Default'), only: CHROMIUM_FILES },
      { id: 'brave-bookmarks', label: 'Brave bookmarks and history', root: sub(...s, 'BraveSoftware', 'Brave-Browser', 'Default'), only: CHROMIUM_FILES },
    );
  } else {
    items.push(
      { id: 'firefox', label: 'Firefox profile (bookmarks, history, add-ons)', root: sub('.mozilla', 'firefox'), exclude: SECRETS },
      { id: 'thunderbird', label: 'Thunderbird mail and settings', root: sub('.thunderbird'), exclude: SECRETS },
      { id: 'libreoffice', label: 'LibreOffice settings', root: sub('.config', 'libreoffice') },
      { id: 'vscode', label: 'VS Code settings', root: sub('.config', 'Code', 'User'), exclude: vs },
      { id: 'chrome-bookmarks', label: 'Chrome bookmarks and history', root: sub('.config', 'google-chrome', 'Default'), only: CHROMIUM_FILES },
      { id: 'edge-bookmarks', label: 'Edge favourites and history', root: sub('.config', 'microsoft-edge', 'Default'), only: CHROMIUM_FILES },
      { id: 'brave-bookmarks', label: 'Brave bookmarks and history', root: sub('.config', 'BraveSoftware', 'Brave-Browser', 'Default'), only: CHROMIUM_FILES },
    );
  }
  return items;
}

function files(dir: string): number {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.toLowerCase() !== 'desktop.ini').length;
  } catch {
    return 0;
  }
}

const norm = (s: string): string => s.toLowerCase().replace(/\.app$/, '').replace(/[^a-z0-9]/g, '');

/**
 * Works out which known apps were installed on the old system from its program folders.
 * This is a best guess from folder names; it cannot see every app.
 */
export function oldApps(p: OldProfile, table: AppDef[]): AppList | null {
  const names = new Set<string>();
  if (p.platform === 'win32') {
    for (const pf of ['Program Files', 'Program Files (x86)']) {
      const dir = child(p.systemRoot, pf);
      if (!dir) continue;
      for (const d of dirs(dir)) {
        names.add(norm(d));
        for (const d2 of dirs(path.join(dir, d))) names.add(norm(d2)), names.add(norm(d + d2));
      }
    }
    const local = child(p.home, 'AppData') ? path.join(child(p.home, 'AppData')!, 'Local', 'Programs') : '';
    for (const d of dirs(local)) names.add(norm(d));
  } else if (p.platform === 'darwin') {
    for (const dir of [child(p.systemRoot, 'Applications'), child(p.home, 'Applications')]) if (dir) for (const d of dirs(dir)) if (/\.app$/i.test(d)) names.add(norm(d));
  } else {
    return null;
  }
  if (!names.size) return null;
  const alias: Record<string, string[]> = { vlc: ['videolan', 'vlc'], vscode: ['microsoftvscode', 'visualstudiocode'], '7zip': ['7zip'], libreoffice: ['libreoffice'], obs: ['obsstudio'], teams: ['microsoftteams', 'teams'] };
  const apps = table
    .filter((a) => {
      const keys = [norm(a.name), ...(a.macApp ? [norm(a.macApp)] : []), ...(alias[a.id] ?? [])];
      return keys.some((k) => k.length >= 3 && [...names].some((n) => n === k || (k.length >= 5 && n.includes(k))));
    })
    .map((a) => a.id);
  return apps.length ? { format: 2, platform: p.platform, winget: null, apps, other: [] } : null;
}

/** Folders in an old profile that this account is not allowed to open (the old computer's permissions). */
export function lockedFolders(p: OldProfile): string[] {
  const names = ['', 'Desktop', 'Documents', 'Pictures', 'Downloads', 'Music', 'Videos', 'Movies', p.platform === 'win32' ? 'AppData' : p.platform === 'darwin' ? 'Library' : '.config'];
  const out: string[] = [];
  for (const n of names) {
    const d = n ? child(p.home, n) : p.home;
    if (!d) continue;
    try {
      fs.readdirSync(d);
    } catch (e) {
      if (['EACCES', 'EPERM'].includes((e as NodeJS.ErrnoException).code ?? '')) out.push(d);
    }
  }
  return out;
}

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** What was done to give this account access, kept so the Undo Center can take it away again. */
export interface AccessGrant {
  id: string;
  when: string;
  platform: string;
  home: string;
  /** How access was given: an added permission, a mounted drive's ownership being ignored, or wider file modes. */
  kind: 'acl' | 'ownership-ignored' | 'modes';
  user: string;
  uid: number;
  sid?: string;
  /** The permissions as they were before, saved first (Windows ACLs, or Linux file modes). */
  backup?: string;
}

/**
 * True when a folder is a user's folder on the computer MendKit is running on, not one from an old drive:
 * it sits beside this account's own folder, or in the system's usual place for users (C:\Users, /Users,
 * /home). The usual place counts too, so running as root or from an account kept elsewhere changes nothing.
 */
export function isLiveProfile(home: string, myHome: string, platform: string = process.platform, systemDrive: string = process.env.SystemDrive || 'C:'): boolean {
  const win = platform === 'win32';
  const norm = (p: string) => (win ? p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : p.replace(/\/+$/, ''));
  const cut = (p: string) => p.slice(0, Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')));
  const h = norm(home);
  if (!h.includes(win ? '\\' : '/')) return false;
  const roots = [norm(cut(norm(myHome))), win ? norm(`${systemDrive}\\Users`) : platform === 'darwin' ? '/Users' : '/home'].filter(Boolean);
  return roots.includes(norm(cut(h))) || (!win && h === '/root');
}

/**
 * The command that lets this account read an old profile. Windows: give this account read access (taking
 * ownership for the Administrators group first where even that is refused). Mac: for a drive plugged in,
 * ignore the old computer's ownership on that volume (nothing on it changes); otherwise add a read-only
 * permission for this account. Linux: add a read-only permission for this account.
 * When `backup` names a file, the permissions as they are now are saved there first.
 */
export function grantAccessCommand(platform: string, home: string, who: { user: string; uid: number; sid?: string }, backup?: string): CommandDef {
  const ok = 'This account can now read the old files. The files themselves were not changed, only who may read them. The Undo Center can take the permission away again.';
  // The folder's name comes from the old drive: run as written, so a name with %NAME% in it is not changed.
  const base = { id: 'old-access', name: 'Get permission to read the old user folder', description: '', admin: true, typicalMinutes: 3, timeoutMinutes: 60, literalArgs: true };
  const notes = [{ pattern: 'ACCESS_PARTIAL', level: 'attention' as const, message: 'Most folders can now be read, but some still refused. Files in those are skipped when copying.' }];
  if (platform === 'win32') {
    const sid = who.sid ? `*${who.sid}` : who.user;
    const script = [
      "$ErrorActionPreference='Continue'",
      `$h = ${psq(home)}`,
      ...(backup ? [`icacls $h /save ${psq(backup)} /T /C /Q *> $null`, `if (Test-Path -LiteralPath ${psq(backup)}) { 'ACL_SAVED' }`] : []),
      `$r = icacls $h /grant ${psq(`${sid}:(OI)(CI)RX`)} /T /C /Q 2>&1 | Out-String`,
      "if ($r -match 'Failed processing ([1-9]\\d*)') {",
      "  'Taking ownership of the old folder for the Administrators group, then trying again (this can take a few minutes)...'",
      "  'OWNER_CHANGED'",
      '  takeown /F $h /R /D Y /A *> $null',
      `  $r = icacls $h /grant ${psq(`${sid}:(OI)(CI)RX`)} /T /C /Q 2>&1 | Out-String`,
      '}',
      '$r.Trim()',
      "if ($r -match 'Failed processing ([1-9]\\d*)') { 'ACCESS_PARTIAL' } else { 'ACCESS_GRANTED' }",
    ].join('\n');
    return { ...base, exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script], friendly: { title: base.name, ok, problem: 'Permission could not be given.', notes } };
  }
  if (platform === 'darwin') {
    const vol = /^\/Volumes\/[^/]+/.exec(home)?.[0];
    const script = vol
      ? `diskutil disableOwnership ${shq(vol)} && echo ACCESS_GRANTED`
      : `chmod -R +a ${shq(`${who.user} allow list,search,readattr,readextattr,readsecurity,read,file_inherit,directory_inherit`)} ${shq(home)} 2>/dev/null; echo ACCESS_GRANTED`;
    return { ...base, exec: 'sh', args: ['-c', script], friendly: { title: base.name, ok: vol ? 'The old drive\'s ownership is now ignored on this Mac, so every file on it can be read. Nothing on the drive was changed. The Undo Center can turn ownership back on.' : ok, problem: 'Permission could not be given.', notes } };
  }
  // Linux: an added permission where the file system takes one; otherwise wider file modes, with the old modes saved first.
  const save = backup ? `find ${shq(home)} -xdev \\( -type f -o -type d \\) -exec stat -c '%a %n' {} + > ${shq(backup)} 2>/dev/null; ` : '';
  const script = `if command -v setfacl >/dev/null 2>&1 && setfacl -R -m u:${who.uid}:rX ${shq(home)} 2>/dev/null; then echo ACCESS_GRANTED; else ${save}chmod -R o+rX ${shq(home)} && echo MODES_CHANGED && echo ACCESS_GRANTED; fi`;
  return { ...base, exec: 'sh', args: ['-c', script], friendly: { title: base.name, ok, problem: 'Permission could not be given.', notes } };
}

/** The record to keep after a grant, worked out from what the command printed. */
export function grantRecord(platform: string, home: string, who: { user: string; uid: number; sid?: string }, output: string, backup?: string): AccessGrant {
  const kind: AccessGrant['kind'] = platform === 'darwin' && /^\/Volumes\/[^/]+/.test(home) ? 'ownership-ignored' : /MODES_CHANGED/.test(output) ? 'modes' : 'acl';
  const when = new Date().toISOString();
  return { id: when.replace(/[:.]/g, '-'), when, platform, home, kind, user: who.user, uid: who.uid, sid: who.sid, backup };
}

/** The command that takes back what grantAccessCommand gave. It is built from the record's fields, never from saved command text. */
export function revokeAccessCommand(g: AccessGrant): CommandDef {
  const base = { id: 'old-access-undo', name: 'Take back permission to read the old user folder', description: '', admin: true, typicalMinutes: 3, timeoutMinutes: 60, literalArgs: true };
  const friendly = { title: base.name, ok: 'The permission MendKit added was taken away again.', problem: 'The permission could not be taken away. If the old drive is not connected, connect it and try again.' };
  if (g.platform === 'win32') {
    const sid = g.sid ? `*${g.sid}` : g.user;
    if (g.sid && !/^S-1-[\d-]+$/.test(g.sid)) throw new Error('Bad account id');
    const script = [`$h = ${psq(g.home)}`, "if (-not (Test-Path -LiteralPath $h)) { 'NOT_CONNECTED'; exit 1 }", `icacls $h /remove:g ${psq(sid)} /T /C /Q 2>&1 | Out-String`, "'ACCESS_REMOVED'"].join('\n');
    return { ...base, exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script], friendly };
  }
  if (!Number.isInteger(g.uid) || g.uid < 0) throw new Error('Bad account id');
  let script: string;
  if (g.kind === 'ownership-ignored') script = `diskutil enableOwnership ${shq(/^\/Volumes\/[^/]+/.exec(g.home)?.[0] ?? g.home)} && echo ACCESS_REMOVED`;
  else if (g.platform === 'darwin') script = `chmod -R -a ${shq(`${g.user} allow list,search,readattr,readextattr,readsecurity,read,file_inherit,directory_inherit`)} ${shq(g.home)} 2>/dev/null; echo ACCESS_REMOVED`;
  else if (g.kind === 'modes') script = `[ -s ${shq(g.backup ?? '')} ] || { echo NO_SAVED_MODES; exit 1; }; while IFS= read -r line; do m=\${line%% *}; f=\${line#* }; [ -e "$f" ] && chmod "$m" "$f"; done < ${shq(g.backup ?? '')}; echo ACCESS_REMOVED`;
  else script = `[ -d ${shq(g.home)} ] || { echo NOT_CONNECTED; exit 1; }; setfacl -R -x u:${g.uid} ${shq(g.home)} && echo ACCESS_REMOVED`;
  return { ...base, exec: 'sh', args: ['-c', script], friendly };
}

// ---------- Settings from the old drive's own registry (NTUSER.DAT and the SOFTWARE hive) ----------

/**
 * The registry keys read from an old Windows drive. Everything else in the hives is left alone. Values that hold
 * passwords (Outlook's, Wi-Fi keys, which are encrypted for the old computer anyway) are never in these keys.
 */
export const OLD_HIVE_KEYS = {
  ntuser: [
    'Network',
    'Printers\\Connections',
    'Control Panel\\Desktop',
    'Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
    'Software\\Microsoft\\Office\\16.0\\Outlook\\Profiles',
    'Software\\Microsoft\\Office\\15.0\\Outlook\\Profiles',
    'Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\http\\UserChoice',
    'Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\mailto\\UserChoice',
    'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.pdf\\UserChoice',
    'Software\\Microsoft\\Windows NT\\CurrentVersion\\Windows',
  ],
  software: ['Microsoft\\Windows NT\\CurrentVersion\\Print\\Printers', 'Microsoft\\Windows NT\\CurrentVersion\\NetworkList\\Profiles', 'Microsoft\\Office\\ClickToRun\\Configuration'],
};

/** Where an old Windows profile's hives are: its NTUSER.DAT and the old system's SOFTWARE hive (when the whole drive is there). */
export function hiveFiles(p: OldProfile): { ntuser: string | null; software: string | null } {
  const fileIn = (dir: string | null, name: string): string | null => {
    if (!dir) return null;
    try {
      const hit = fs.readdirSync(dir).find((f) => f.toLowerCase() === name.toLowerCase());
      return hit && fs.statSync(path.join(dir, hit)).isFile() ? path.join(dir, hit) : null;
    } catch {
      return null;
    }
  };
  const win = child(p.systemRoot, 'Windows');
  const sys32 = win ? child(win, 'System32') : null;
  const config = sys32 ? child(sys32, 'config') : null;
  return { ntuser: p.platform === 'win32' ? fileIn(p.home, 'NTUSER.DAT') : null, software: p.platform === 'win32' ? fileIn(config, 'SOFTWARE') : null };
}

/**
 * Copies a hive and its transaction logs (.LOG1, .LOG2) into a folder on THIS computer, so that loading it can
 * never write to the old drive (Windows replays the logs into the file it loads). Returns the copy.
 */
export function copyHive(file: string, intoDir: string): string {
  fs.mkdirSync(intoDir, { recursive: true });
  const base = path.basename(file);
  const out = path.join(intoDir, base);
  fs.copyFileSync(file, out, fs.constants.COPYFILE_EXCL);
  const dir = path.dirname(file);
  for (const f of fs.readdirSync(dir)) {
    if (f.toLowerCase() === `${base}.log1`.toLowerCase() || f.toLowerCase() === `${base}.log2`.toLowerCase()) {
      try {
        fs.copyFileSync(path.join(dir, f), path.join(intoDir, f), fs.constants.COPYFILE_EXCL);
      } catch {
        /* a log that cannot be read: the hive is still usable */
      }
    }
  }
  return out;
}

/** A name for a loaded hive that cannot clash with Windows' own: MendKit-Old-<8 hex>. */
export const hiveMountName = (): string => `MendKit-Old-${crypto.randomBytes(4).toString('hex')}`;
export const isHiveMountName = (s: string): boolean => /^MendKit-Old-[0-9a-f]{8}$/.test(s);

/**
 * Windows, as administrator: the PowerShell that loads a hive copy under HKU\<name>, reads the listed keys (to
 * `depth` levels) as JSON, and always unloads it again, even when reading fails. PowerShell keeps handles to
 * the keys it read until they are collected, so it collects them and tries the unload up to five times.
 * Prints MK_UNLOADED, or MK_UNLOAD_FAILED when Windows would not let go (then MendKit tries again later).
 */
export function hiveLoadScript(copy: string, name: string, keys: string[], depth = 3): string {
  if (!isHiveMountName(name)) throw new Error('Bad hive name');
  const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$name = ${psq(name)}; $file = ${psq(copy)}`,
    `$keys = @(${keys.map(psq).join(', ')})`,
    "$out = @{}",
    "& reg.exe load \"HKU\\$name\" $file 2>&1 | Out-Null",
    "if ($LASTEXITCODE -ne 0) { 'MK_LOAD_FAILED'; exit 2 }",
    'try {',
    '  function Dump($path, $rel, $left) {',
    '    $k = Get-Item -LiteralPath $path -ErrorAction SilentlyContinue',
    '    if (-not $k) { return }',
    '    $vals = @{}',
    '    foreach ($v in $k.GetValueNames()) {',
    "      $kind = $k.GetValueKind($v); $d = $k.GetValue($v, $null, 'DoNotExpandEnvironmentNames')",
    "      $t = switch ($kind) { 'String' {1} 'ExpandString' {2} 'Binary' {3} 'DWord' {4} 'MultiString' {7} 'QWord' {11} 'None' {0} default {-1} }",
    '      if ($d -is [byte[]]) { $d = [Convert]::ToBase64String($d) }',
    '      $vals[$v] = @{ type = $t; data = $d }',
    '    }',
    '    $subs = @($k.GetSubKeyNames())',
    '    $script:out[$rel] = @{ values = $vals; subkeys = $subs }',
    '    $k.Close()',
    '    if ($left -gt 0) { foreach ($s in $subs) { Dump "$path\\$s" "$rel\\$s" ($left - 1) } }',
    '  }',
    `  foreach ($r in $keys) { Dump "Registry::HKEY_USERS\\$name\\$r" $r ${depth} }`,
    "  'MK_DUMP ' + (@{ keys = $out } | ConvertTo-Json -Depth 12 -Compress)",
    '} catch {',
    "  'MK_READ_FAILED ' + $_.Exception.Message",
    '} finally {',
    '  $ok = $false',
    '  for ($i = 0; $i -lt 5 -and -not $ok; $i++) {',
    '    [gc]::Collect(); [gc]::WaitForPendingFinalizers()',
    '    & reg.exe unload "HKU\\$name" 2>&1 | Out-Null',
    '    $ok = ($LASTEXITCODE -eq 0)',
    '    if (-not $ok) { Start-Sleep -Milliseconds 500 }',
    '  }',
    "  if ($ok) { 'MK_UNLOADED' } else { 'MK_UNLOAD_FAILED' }",
    '}',
  ].join('\n');
}

/** The PowerShell that unloads MendKit's hives left loaded by an earlier run that was stopped (HKU\MendKit-Old-*). */
export const HIVE_SWEEP_SCRIPT = [
  "$left = @(Get-ChildItem -LiteralPath 'Registry::HKEY_USERS' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '^MendKit-Old-[0-9a-f]{8}$' } | ForEach-Object { $_.PSChildName })",
  'foreach ($n in $left) { [gc]::Collect(); & reg.exe unload "HKU\\$n" 2>&1 | Out-Null; if ($LASTEXITCODE -eq 0) { "MK_SWEPT $n" } else { "MK_STILL_LOADED $n" } }',
].join('\n');

export interface HiveRunner {
  /** Loads the copy under the name, reads the keys and unloads it; returns what the script printed. */
  run(script: string, signal?: AbortSignal): Promise<string>;
}

export interface HiveRead {
  dump: HiveDump | null;
  /** The hive copy was let go of. When false, MendKit unloads it at its next start (the copy is MendKit's own, so the old drive is never affected). */
  unloaded: boolean;
  /** What went wrong, in plain words. */
  problem?: string;
}

/**
 * Reads an old hive. The file is always copied to this computer first; the old drive is only read.
 * As administrator on Windows the copy is loaded with `reg load` under a temporary name and always unloaded
 * (hiveLoadScript); a run stopped part-way is cleaned up by HIVE_SWEEP_SCRIPT at the next start. Everywhere
 * else (Mac, Linux, Windows without administrator rights) the copy is read by MendKit's own read-only reader.
 */
export async function readOldHive(file: string, keys: string[], opts: { workDir: string; useReg: boolean; runner?: HiveRunner; signal?: AbortSignal; depth?: number }): Promise<HiveRead> {
  const dir = fs.mkdtempSync(path.join(opts.workDir, 'mk-hive-'));
  let copy: string;
  try {
    copy = copyHive(file, dir);
  } catch (err) {
    dropDir(dir);
    return { dump: null, unloaded: true, problem: `The registry file on the old drive could not be read (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}).` };
  }
  try {
    if (!opts.useReg || !opts.runner) {
      try {
        return { dump: dumpHive(Hive.open(copy), keys, opts.depth ?? 3), unloaded: true };
      } catch (err) {
        return { dump: null, unloaded: true, problem: err instanceof HiveError ? `${err.message}.` : `The registry file could not be read (${(err as Error).message}).` };
      }
    }
    const name = hiveMountName();
    let out = '';
    try {
      out = await opts.runner.run(hiveLoadScript(copy, name, keys, opts.depth ?? 3), opts.signal);
    } catch (err) {
      out = `MK_READ_FAILED ${(err as Error).message}`;
    }
    const unloaded = /MK_UNLOADED/.test(out) || /MK_LOAD_FAILED/.test(out);
    const m = /MK_DUMP (\{[\s\S]*\})\s*$/m.exec(out);
    let dump: HiveDump | null = null;
    if (m) {
      try {
        dump = JSON.parse(m[1]) as HiveDump;
      } catch {
        dump = null;
      }
    }
    if (!dump) {
      // reg load refused (a damaged hive) or the read failed: MendKit's own reader on the same copy.
      try {
        dump = dumpHive(Hive.open(copy), keys, opts.depth ?? 3);
      } catch {
        /* nothing more to try */
      }
    }
    return { dump, unloaded, ...(unloaded ? {} : { problem: 'Windows did not let go of the copy of the old registry. MendKit unloads it the next time it starts; the old drive itself was not changed.' }), ...(!dump ? { problem: 'The old computer\'s registry could not be read. Files still copy; the settings listed in it (printers, mapped drives, Outlook accounts) do not.' } : {}) };
  } finally {
    // The copy is MendKit's own; a copy still loaded cannot be deleted and is left for the next start.
    dropDir(dir);
  }
}

/** Removes MendKit's own hive copy folder. Windows refuses while the copy is still loaded: then it stays, and the answer (with its note) still comes back. */
function dropDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* still loaded: unloaded and removed at the next start */
  }
}

// ---------- A drive locked by BitLocker ----------

/** Words for a drive that is locked by BitLocker (or another encryption), for the person to unlock it first. */
export function bitlockerAdvice(platform: string, where?: string): string {
  const key = 'The recovery key is 48 digits. For a home computer it is usually in the owner\'s Microsoft account (aka.ms/myrecoverykey); for a work or school computer the IT department has it. The unlock screen shows a key ID: the right key starts with the same characters.';
  if (platform === 'win32') return `${where ? `${where} is` : 'The old drive is'} locked by BitLocker. In File Explorer, double-click the drive, choose More options, Enter recovery key, and type the key. Then choose the drive in MendKit again. ${key}`;
  if (platform === 'linux') return `${where ? `${where} is` : 'The old drive is'} locked by BitLocker. Open it in the Files app: it asks for the BitLocker recovery key and unlocks it (or run: sudo cryptsetup bitlkOpen /dev/<partition> oldwindows, then mount /dev/mapper/oldwindows). Then choose it in MendKit. ${key}`;
  return `The old drive appears to be locked by BitLocker, which macOS cannot open. Unlock and copy it from a Windows or Linux computer instead. ${key}`;
}

/** True when a folder could not be listed because its drive is locked (BitLocker on Windows reports it this way). */
export function looksLocked(err: unknown): boolean {
  const e = err as NodeJS.ErrnoException;
  return e?.code === 'EPERM' || e?.code === 'EACCES' || e?.code === 'UNKNOWN' || /locked|bitlocker/i.test(e?.message ?? '');
}

/** Linux: partitions lsblk reports as BitLocker (not yet unlocked). `json` is `lsblk -J -o NAME,FSTYPE,MOUNTPOINT,SIZE,LABEL`. */
export function bitlockerFromLsblk(json: string): { device: string; size: string; label: string }[] {
  const out: { device: string; size: string; label: string }[] = [];
  const walkDev = (d: any) => {
    if (!d) return;
    if (String(d.fstype ?? '').toLowerCase() === 'bitlocker') out.push({ device: `/dev/${d.name}`, size: String(d.size ?? ''), label: String(d.label ?? '') });
    for (const c of d.children ?? []) walkDev(c);
  };
  try {
    for (const d of JSON.parse(json).blockdevices ?? []) walkDev(d);
  } catch {
    /* not lsblk output */
  }
  return out;
}

/** Windows: maps a path from the old computer (C:\Users\Ann\...) onto the drive as it is connected now. */
export function onOldDrive(p: OldProfile, oldPath: string): string | null {
  const m = /^[A-Za-z]:\\(.*)$/.exec(oldPath.replace(/\//g, '\\'));
  if (!m) return null;
  const rel = m[1].split('\\').filter(Boolean);
  if (rel.some((s) => s === '..' || s === '.')) return null;
  let cur = p.systemRoot;
  for (const s of rel) cur = child(cur, s) ?? path.join(cur, s);
  return cur;
}
