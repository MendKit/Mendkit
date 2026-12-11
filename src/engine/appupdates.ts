import { PS_DELETE_NO_LINKS } from './safety';
import { CommandDef } from './types';

/** One app with an update waiting, as winget or Homebrew lists it. */
export interface AppUpdate {
  /** What to pass back to install it: a winget id, or "formula:name" / "cask:name" for Homebrew. */
  id: string;
  name: string;
  current: string;
  available: string;
  /** winget lists some updates only when the app is named on its own ("require explicit targeting"). */
  explicit?: boolean;
  /** winget source: winget or msstore. */
  source?: string;
}

/**
 * Reads winget's `upgrade` table. The column titles are translated on non-English Windows, so the columns
 * are found from where each title starts on the line above the row of dashes; the order is always
 * Name, Id, Version, Available, Source.
 */
/**
 * How many columns a character takes in a console: East Asian wide and full-width characters (Chinese, Japanese,
 * Korean, full-width forms, most emoji) take two, as winget counts them when it lines up its tables.
 */
function cellWidth(ch: string): number {
  const c = ch.codePointAt(0) ?? 0;
  if (c < 0x1100) return 1;
  return (c <= 0x115f) || (c >= 0x2e80 && c <= 0x303e) || (c >= 0x3041 && c <= 0x33ff) || (c >= 0x3400 && c <= 0x4dbf) || (c >= 0x4e00 && c <= 0x9fff) || (c >= 0xa000 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe4f) || (c >= 0xff00 && c <= 0xff60) || (c >= 0xffe0 && c <= 0xffe6) || (c >= 0x1f300 && c <= 0x1f64f) || (c >= 0x1f900 && c <= 0x1f9ff) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1;
}

/** A console line as characters with the column each one starts at, so columns line up as winget drew them. */
export function cells(line: string): { ch: string; col: number }[] {
  const out: { ch: string; col: number }[] = [];
  let col = 0;
  for (const ch of line) {
    out.push({ ch, col });
    col += cellWidth(ch);
  }
  return out;
}

export function parseWingetUpgrade(out: string): AppUpdate[] {
  const lines = out.split(/\r?\n/).map((l) => l.split('\r').pop() ?? '');
  const list: AppUpdate[] = [];
  let tables = 0;
  for (let i = 1; i < lines.length; i++) {
    if (!/^-{10,}\s*$/.test(lines[i])) continue;
    const head = lines[i - 1].replace(/^[\s\-\\|/]*(?=\S)/, (m) => ' '.repeat(m.length));
    // Where each title starts, in screen columns: a translated title can hold wide characters ("名称").
    const starts = cells(head).filter((c, k, all) => /\S/.test(c.ch) && (k === 0 || /\s/.test(all[k - 1].ch))).map((c) => c.col);
    if (starts.length < 4) continue;
    tables++;
    for (let j = i + 1; j < lines.length; j++) {
      const row = lines[j];
      if (!row.trim() || /^-{10,}\s*$/.test(lines[j + 1] ?? '')) break;
      const rc = cells(row);
      const col = (k: number) => rc.filter((c) => c.col >= starts[k] && (k + 1 >= starts.length || c.col < starts[k + 1])).map((c) => c.ch).join('').trim();
      // A long name can push the line out of step: fall back to splitting on runs of spaces from the right.
      let name = col(0), id = col(1), current = col(2), available = col(3), source = col(4);
      // The line after the last app starts with a count ("3 upgrades available."). An app's name can start
      // with a number too ("010 Editor", "7 Taskbar Tweaker"), so a line only ends the table when it does not
      // read as a row: an id under the Id title and a version number under Available.
      if (/^\d+ /.test(row.trim()) && !(/^[\w.+\-]+$/.test(id) && /\d/.test(available))) break;
      const parts = row.trim().split(/\s{1,}/);
      if (!/^[\w.+\-]+$/.test(id) || !available) {
        if (parts.length < 5) continue;
        [id, current, available, source] = parts.slice(-4);
        name = parts.slice(0, -4).join(' ');
      }
      if (!/^[\w.+\-]+$/.test(id) || !available) continue;
      list.push({ id, name: name.replace(/…$/, '').trim() || id, current, available, ...(/^[\w-]+$/.test(source) ? { source } : {}), ...(tables > 1 ? { explicit: true } : {}) });
    }
  }
  return list;
}

/** Reads `brew outdated --json=v2`. */
export function parseBrewOutdated(json: string): AppUpdate[] {
  try {
    const d = JSON.parse(json) as { formulae?: { name: string; installed_versions?: string[]; current_version?: string }[]; casks?: { name: string; installed_versions?: string[] | string; current_version?: string }[] };
    const v = (x: string[] | string | undefined) => (Array.isArray(x) ? x.join(', ') : (x ?? ''));
    return [
      ...(d.casks ?? []).map((c) => ({ id: `cask:${c.name}`, name: c.name, current: v(c.installed_versions), available: c.current_version ?? '' })),
      ...(d.formulae ?? []).map((f) => ({ id: `formula:${f.name}`, name: f.name, current: v(f.installed_versions), available: f.current_version ?? '' })),
    ];
  } catch {
    return [];
  }
}

const SAFE = /^[\w.+\-@/]+$/;
const q = (v: string) => `'${v.replace(/'/g, "''")}'`;

/**
 * One app's winget update, with the fixes for the usual failures. winget's own advice for each code is
 * followed: refresh the catalog for a bad download, install for all users when the per-user install is
 * refused, reinstall when the new version uses a different installer type, and hand Store apps to the
 * Microsoft Store. Each outcome prints a marker that the notes below turn into plain words.
 */
export function wingetUpdateScript(u: AppUpdate): string {
  // winget cannot replace itself while it runs: App Installer updates through the Microsoft Store.
  const src = u.id === 'Microsoft.AppInstaller' ? 'msstore' : u.source && /^[\w-]+$/.test(u.source) ? u.source : 'winget';
  if (u.id === 'Microsoft.AppInstaller')
    return [
      "try { Get-CimInstance -Namespace 'Root\\cimv2\\mdm\\dmmap' -ClassName 'MDM_EnterpriseModernAppManagement_AppManagement01' -ErrorAction Stop | Invoke-CimMethod -MethodName UpdateScanMethod -ErrorAction Stop | Out-Null; 'MK_STORE_SCAN' } catch { 'MK_STORE' }",
      "Start-Process 'ms-windows-store://downloadsandupdates'",
      'exit 0',
    ].join('\n');
  return [
    `$id = ${q(u.id)}; $src = ${q(src)}; $name = ${q(u.name)}`,
    "$common = @('--id', $id, '--exact', '--source', $src, '--accept-source-agreements', '--disable-interactivity')",
    "function Run($verb, $more) { $agree = @('--accept-package-agreements'); $o = & winget.exe $verb @common @agree @more 2>&1 | Out-String; $script:code = $LASTEXITCODE; $script:hex = '0x{0:X8}' -f $script:code; $o }",
    "$out = Run 'upgrade' @()",
    "if ($code -ne 0 -and ($out -match 'administrator context|user scope' -or $hex -match '8A15007D|8A150056')) { 'MK_RETRY_MACHINE'; $out = Run 'upgrade' @('--scope', 'machine') }",
    "if ($code -ne 0 -and $hex -match '80004004|80072EFE|80072EE2|8A150008') { 'MK_RETRY_DOWNLOAD'; Start-Sleep 10; $out = Run 'upgrade' @() }",
    "if ($code -ne 0 -and ($hex -eq '0x8A150011' -or $out -match '404|0x80190194|hash does not match')) { 'MK_RETRY_SOURCE'; winget.exe source update --disable-interactivity 2>&1 | Out-String; $out = Run 'upgrade' @() }",
    // winget cannot update this one in place: the new version uses a different installer type, the installer
    // refuses over the old version, removing the old version first failed, or the installer itself failed.
    // Nothing is ever uninstalled: the new installer is downloaded and opened so its own steps can run.
    "if ($code -ne 0 -and $src -ne 'msstore' -and ($hex -match '8A15008E|8A15010D|8A150030|8A150006|8A15002B' -or $out -match 'install technology is different')) {",
    "  $out",
    "  $dl = try { (New-Object -ComObject Shell.Application).NameSpace('shell:Downloads').Self.Path } catch { $null }",
    "  if (-not $dl) { $dl = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'Downloads' }",
    "  $dir = Join-Path $dl ('MendKit installers\\' + ($id -replace '[^\\w.-]', '_'))",
    // Last time's download is cleared first, without following any link that something put in the folder.
    `  ${PS_DELETE_NO_LINKS}; New-Item -ItemType Directory -Force -Path $dir | Out-Null; Get-ChildItem -LiteralPath $dir -Force | ForEach-Object { [void](MkDel $_) }`,
    "  $d = Run 'download' @('--download-directory', $dir); $d",
    "  if ($code -ne 0) { winget.exe source update --disable-interactivity 2>&1 | Out-String; $d = Run 'download' @('--download-directory', $dir); $d }",
    "  $f = Get-ChildItem -LiteralPath $dir -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -notmatch '^\\.ya?ml$' } | Sort-Object LastWriteTime -Descending | Select-Object -First 1",
    "  if ($code -ne 0 -or -not $f) { 'MK_NO_INSTALLER'; exit 1 }",
    "  \"Saved the new installer to $($f.FullName)\"",
    "  if ($f.Extension -match '^\\.(zip|7z)$') { Start-Process explorer.exe -ArgumentList \"\"\"$dir\"\"\"; 'MK_OPENED_FOLDER' } else { Start-Process -FilePath $f.FullName; 'MK_OPENED_INSTALLER' }",
    '  exit 1',
    '}',
    "if ($code -ne 0 -and $src -eq 'msstore') {",
    "  'MK_STORE'",
    // Ask the Store to look for updates for every Store app (works when MendKit runs as administrator), then open its downloads page.
    "  try { Get-CimInstance -Namespace 'Root\\cimv2\\mdm\\dmmap' -ClassName 'MDM_EnterpriseModernAppManagement_AppManagement01' -ErrorAction Stop | Invoke-CimMethod -MethodName UpdateScanMethod -ErrorAction Stop | Out-Null; 'MK_STORE_SCAN' } catch {}",
    "  Start-Process 'ms-windows-store://downloadsandupdates'",
    '}',
    '$out',
    // Safety net: some apps' updates remove the old version before installing the new one (winget follows the
    // app's own instructions and has no switch to stop it). If the update failed and the app is now gone,
    // install it again straight away, and say so plainly either way.
    "if ($code -ne 0 -and $src -ne 'msstore') {",
    "  $failed = $code; $failedHex = $hex",
    "  winget.exe list --id $id --exact --accept-source-agreements --disable-interactivity | Out-Null",
    "  if (('0x{0:X8}' -f $LASTEXITCODE) -eq '0x8A150014') {",
    "    'MK_APP_MISSING'; Run 'install' @()",
    "    if ($code -eq 0) { 'MK_APP_RESTORED'; exit 0 } else { 'MK_APP_LOST'; exit 1 }",
    "  }",
    "  $code = $failed; $hex = $failedHex",
    "}",
    "switch -regex ($hex) {",
    "  '8A150101|8A150103|8A150111' { 'MK_IN_USE' }",
    "  '8A150109|8A15010A|8A15010B' { 'MK_RESTART'; exit 0 }",
    "  '8A150068' { 'MK_PINNED' }",
    "  '8A15002B|8A15004F' { 'MK_NOT_APPLICABLE' }",
    "  '8A150102' { 'MK_BUSY' }",
    "  '8A150105' { 'MK_DISK_FULL' }",
    "  '8A15003A|8A15010F|8A15001B|8A15001C' { 'MK_POLICY' }",
    "  '8A15010C' { 'MK_CANCELLED' }",
    '}',
    "if ($code -ne 0 -and -not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { 'MK_NOT_ADMIN' }",
    'exit $code',
  ].join('\n');
}

function wingetNotes(n: string) {
  return [
    { pattern: 'MK_APP_LOST', level: 'problem' as const, message: `The update removed the old ${n} and then failed, and MendKit could not install ${n} again. Install it from its maker's website, or go back with a restore point (Undo Center, Open System Restore). The log has the details.` },
    { pattern: 'MK_APP_RESTORED', level: 'attention' as const, message: `The update removed the old ${n} and then failed, so MendKit installed ${n} again. Open it once to check that it works and is still signed in.` },
    { pattern: 'MK_OPENED_INSTALLER', level: 'attention' as const, message: `winget could not update ${n} by itself, so MendKit downloaded the new installer and opened it. Follow its steps to finish (close ${n} first). Nothing was removed. The installer is kept in Downloads, MendKit installers.` },
    { pattern: 'MK_OPENED_FOLDER', level: 'attention' as const, message: `winget could not update ${n} by itself. MendKit downloaded the new version and opened its folder in Downloads, MendKit installers. Nothing was removed.` },
    { pattern: 'MK_NO_INSTALLER', level: 'problem' as const, message: `winget could not update ${n}, and its new installer could not be downloaded (the maker has probably moved it). ${n} was left as it is. Update it from inside ${n} or from the maker's website.` },
    { pattern: 'Stopped: no result after', level: 'attention' as const, message: `${n}'s installer stopped responding (it may be waiting on a window that cannot be shown) and was stopped. Update it from inside ${n}, usually under Help or Settings, Check for updates.` },
    { pattern: 'MK_IN_USE', level: 'attention' as const, message: `${n} is open, so it cannot be updated. Close it, including its icon by the clock (right-click, Exit or Quit), then update it again.` },
    { pattern: 'MK_RESTART', level: 'attention' as const, message: `${n} was updated, but Windows needs a restart to finish.` },
    { pattern: 'MK_PINNED', level: 'attention' as const, message: `${n} is pinned to its current version in winget, so it is skipped. To allow updates: winget pin remove --id <id>.` },
    { pattern: 'MK_NOT_APPLICABLE', level: 'attention' as const, message: `winget lists a newer ${n}, but has no installer for this computer. Update it from inside ${n} (usually Help or Settings, Check for updates) or from the maker's website.` },
    { pattern: 'MK_BUSY', level: 'attention' as const, message: 'Another installation was running (often Windows Update). Wait for it to finish, then update again.' },
    { pattern: 'MK_DISK_FULL', level: 'problem' as const, message: 'The drive is full. Free some space and update again.' },
    { pattern: 'MK_POLICY', level: 'attention' as const, message: `A policy on this computer (school or work management) blocks installing ${n}.` },
    { pattern: 'MK_CANCELLED', level: 'attention' as const, message: `The ${n} update was cancelled, usually by clicking No on the Windows permission box.` },
    { pattern: 'MK_STORE_SCAN', level: 'attention' as const, message: `${n} comes from the Microsoft Store, which updates it itself. MendKit asked the Store to fetch its updates now and opened the Store's Downloads page: click Get updates there if it has not started.` },
    { pattern: 'MK_STORE', level: 'attention' as const, message: `${n} comes from the Microsoft Store, which updates it itself. MendKit opened the Store's Downloads page: click Get updates.` },
    // MK_NOT_ADMIN has no note here: the shared failure list (failures.ts) explains the error code when it knows it,
    // and falls back to "it may need administrator rights" when it does not.
  ];
}

/** One command per chosen app, so one failure does not stop the rest. Ids not on the list are refused. */
/**
 * Apps whose installer is a .pkg need the Mac password (sudo asks through MendKit's dialog). When it is
 * cancelled or typed wrong, Homebrew stops and keeps the old copy; say so instead of "could not be updated".
 */
export function brewPasswordNotes(name: string): NonNullable<NonNullable<CommandDef['friendly']>['notes']> {
  return [
    { pattern: 'sudo: \\d+ incorrect password attempt', level: 'attention', message: `${name} was not updated: the Mac password was typed wrong three times. Update it again and type the password of an administrator of this Mac.` },
    { pattern: 'sudo: (no password was provided|a password is required)', level: 'attention', message: `${name} was not updated because the Mac password was not entered. Its installer needs it: update it again and type the password when MendKit asks.` },
  ];
}

export function appUpdateCommands(platform: string, chosen: AppUpdate[]): CommandDef[] {
  return chosen
    .filter((u) => SAFE.test(u.id.replace(/^(cask|formula):/, '')))
    .map((u) => {
      const base = { id: `app-update-${u.id}`, name: `Update ${u.name}`, description: `${u.current} to ${u.available}`, typicalMinutes: 3, timeoutMinutes: 20 };
      if (platform === 'win32')
        return { ...base, exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', wingetUpdateScript(u)], admin: false, friendly: { title: `Update ${u.name}`, ok: `${u.name} was updated to ${u.available}.`, problem: `${u.name} could not be updated.`, notes: wingetNotes(u.name) } };
      const [kind, name] = u.id.split(':');
      return { ...base, exec: 'brew', args: ['upgrade', ...(kind === 'cask' ? ['--cask'] : []), name], admin: false, requires: 'brew', friendly: { title: `Update ${u.name}`, ok: `${u.name} was updated to ${u.available}.`, problem: `${u.name} could not be updated.`, notes: [...brewPasswordNotes(u.name), { pattern: 'is running|quit .* before', level: 'attention' as const, message: `${u.name} is open. Quit it (Command Q), then update it again.` }, { pattern: 'already installed', level: 'good' as const, message: `${u.name} is already up to date.` }] } };
    });
}

/** One row of the Updates screen. Each maps to catalog commands; rows whose commands are missing are dropped. */
export interface UpdateCategory {
  id: string;
  name: string;
  description: string;
  refresh?: string;
  check?: string;
  install?: string;
  installLabel?: string;
  openWindowsUpdate?: boolean;
  choose?: boolean;
}

export const UPDATE_CATEGORIES: Record<string, UpdateCategory[]> = {
  win32: [
    { id: 'windows', name: 'Windows and driver updates', description: 'Security fixes, feature updates and manufacturer drivers come through Windows Update.', openWindowsUpdate: true },
    { id: 'apps', name: 'App updates', description: 'Check lists every program with an update. Tick the ones to update, or update them all.', check: 'app-updates-list', install: 'app-updates-install', choose: true },
    { id: 'driver-backup', name: 'Back up installed drivers', description: 'Copies every third-party driver to Public Documents before a reinstall or a risky driver update.', install: 'driver-backup', installLabel: 'Back up drivers' },
  ],
  darwin: [
    { id: 'macos', name: 'macOS updates', description: 'System and security updates from Apple.', check: 'os-updates-list', install: 'os-updates-install' },
    { id: 'apps', name: 'App updates (Homebrew)', description: 'Check lists every Homebrew app with an update. Tick the ones to update, or update them all.', refresh: 'brew-update', check: 'brew-outdated', install: 'brew-upgrade', choose: true },
  ],
  linux: [
    { id: 'system', name: 'System updates', description: 'Updates every package on the system.', refresh: 'apt-update', check: 'apt-updates-list', install: 'apt-upgrade' },
    { id: 'system', name: 'System updates', description: 'Updates every package on the system.', check: 'dnf-updates-list', install: 'dnf-upgrade' },
    { id: 'system', name: 'System updates', description: 'Updates every package on the system.', check: 'pacman-updates-list', install: 'pacman-upgrade' },
    { id: 'system', name: 'System updates', description: 'Updates every package on the system.', check: 'zypper-updates-list', install: 'zypper-upgrade' },
    { id: 'flatpak', name: 'Flatpak app updates', description: 'Updates apps installed through Flatpak.', install: 'flatpak-update' },
    { id: 'firmware', name: 'Firmware updates', description: 'BIOS, SSD and device firmware from the maker, through fwupd.', refresh: 'fwupd-refresh', check: 'fwupd-list', install: 'fwupd-update' },
  ],
};

/** The Updates rows this computer gets: `has` says whether a catalog command exists here. */
export function updateCategoriesFor(platform: string, has: (commandId: string) => boolean): UpdateCategory[] {
  const ok = (id?: string) => !id || has(id);
  return (UPDATE_CATEGORIES[platform] ?? []).filter((c) => c.openWindowsUpdate || ((!c.check || ok(c.check)) && (!c.install || ok(c.install)) && (c.check ? ok(c.check) : ok(c.install))));
}

/** The commands the Check (or Install) button of an Updates row runs, in order. */
export function updateSteps(cat: UpdateCategory, action: 'check' | 'install', has: (commandId: string) => boolean): string[] {
  return (action === 'check' ? [cat.refresh, cat.check] : [cat.refresh, cat.install]).filter((x): x is string => !!x && has(x));
}

/**
 * The Mac password dialog sudo shows through its askpass hook (SUDO_ASKPASS). Homebrew uses it too, so app
 * updates that install a .pkg (Zoom, Teams and others) can ask for the password instead of failing without a terminal.
 */
export const MAC_ASKPASS_SCRIPT =
  '#!/bin/sh\n/usr/bin/osascript -e \'display dialog "MendKit needs your Mac password to finish this step." default answer "" with hidden answer with title "MendKit" with icon caution\' -e \'text returned of result\'\n';
