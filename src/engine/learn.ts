import * as fs from 'fs';
import * as path from 'path';
import { FileLoc, PathEnv, RegLoc, ruleProblems, SECRET_FILE, SECRET_KEY, SettingsRule } from './appsettings';
import { normKey } from './registry';
import { Platform } from './types';

/**
 * Learn mode (Technician mode): the technician picks a program, MendKit records which registry keys and
 * folders it reads and writes while the technician uses it for a minute, and the result can be saved as a
 * settings rule of the technician's own.
 *
 * Windows: Event Tracing for Windows, built in, started and stopped with logman: the kernel's registry and
 * file providers, in a session named MendKit-Learn writing to a file in MendKit's data folder. Nothing extra
 * is installed. The session always ends: on Stop, on Cancel, at a time limit, when MendKit starts again after
 * a crash, and by a separate watchdog process that stops it and deletes the trace even if MendKit itself is
 * gone. The trace file is deleted as soon as it has been read.
 *
 * Linux: the program is started under strace (when it is installed), which reports every file it opens.
 * macOS, and Linux without strace or for Flatpak and Snap apps: the files that change in the user's
 * settings folders while the program is used are listed. That cannot tell programs apart, so names that
 * match the program are shown first. (fs_usage needs the administrator password and the Mac's DTrace tools
 * are blocked by System Integrity Protection, so they are not used.)
 */

// ---------------------------------------------------------------------------------------------------------
// Windows: the trace session
// ---------------------------------------------------------------------------------------------------------

export const LEARN_SESSION = 'MendKit-Learn';
/** Microsoft-Windows-Kernel-Registry and Microsoft-Windows-Kernel-File. */
export const REGISTRY_PROVIDER = '{70EB4F03-C1DE-4F73-A051-33D13D5413BD}';
export const FILE_PROVIDER = '{EDD08927-9CC4-4E65-B970-C2560FB5C289}';
/** File names, create, write, delete, rename and new-file events (no reads, which are by far the most). */
export const FILE_KEYWORDS = '0x1E90';
/** The longest a trace may run, in minutes, before the watchdog stops it. */
export const LEARN_MAX_MINUTES = 10;

/** The logman providers file: one provider per line. */
export const providersFile = (): string => `${REGISTRY_PROVIDER} 0xFFFFFFFFFFFFFFFF 0x5\r\n${FILE_PROVIDER} ${FILE_KEYWORDS} 0x5\r\n`;

/** logman arguments. The session writes one file, at most 1 GB; a full file stops recording rather than growing. */
export const etwStartArgs = (etl: string, pf: string): string[] => ['create', 'trace', LEARN_SESSION, '-ow', '-o', etl, '-pf', pf, '-bs', '1024', '-nb', '64', '512', '-max', '1024', '-ets'];
/** The same with one provider, for the fallback that adds the second with update. */
export const etwStartOneArgs = (etl: string): string[] => ['create', 'trace', LEARN_SESSION, '-ow', '-o', etl, '-p', REGISTRY_PROVIDER, '0xFFFFFFFFFFFFFFFF', '0x5', '-bs', '1024', '-nb', '64', '512', '-max', '1024', '-ets'];
export const etwAddFileArgs = (): string[] => ['update', 'trace', LEARN_SESSION, '-p', FILE_PROVIDER, FILE_KEYWORDS, '0x5', '-ets'];
export const etwStopArgs = (): string[] => ['stop', LEARN_SESSION, '-ets'];

/**
 * The watchdog: a separate hidden PowerShell that waits, then stops the session and deletes the trace folder.
 * It outlives MendKit, so a crash cannot leave a trace recording. The folder is read from the environment.
 */
export const WATCHDOG_SCRIPT = String.raw`
Start-Sleep -Seconds ([int]$env:MK_WAIT)
& logman.exe stop MendKit-Learn -ets 2>&1 | Out-Null
'stopped: ' + $LASTEXITCODE
if ($env:MK_DIR -and (Split-Path -Leaf $env:MK_DIR) -like 'learn-*') {
  for ($i = 0; $i -lt 10 -and (Test-Path -LiteralPath $env:MK_DIR); $i++) {
    Start-Sleep -Seconds 2
    try { Remove-Item -LiteralPath $env:MK_DIR -Recurse -Force -ErrorAction Stop } catch { 'not deleted yet: ' + $_.Exception.Message }
  }
}
'done'
`;

/**
 * Starts the watchdog through Windows' own Start-Process, from a short-lived PowerShell: a console program that
 * Node starts detached has no console, and Windows PowerShell then runs nothing. A process started this way is
 * not tied to MendKit, so it outlives it. The folder and wait go in its environment, never on a command line.
 * MK_LOG (checks only) keeps its output in a file.
 */
export const WATCHDOG_LAUNCH_SCRIPT = String.raw`
$in = Get-Content -LiteralPath $env:MK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
$env:MK_WAIT = [string][int]$in.wait
$env:MK_DIR = [string]$in.dir
$exe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$a = @{ FilePath = $exe; ArgumentList = @('-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', [string]$in.enc); WorkingDirectory = $env:SystemRoot; WindowStyle = 'Hidden'; PassThru = $true }
if ($in.log) { $a.RedirectStandardOutput = [string]$in.log }
$p = Start-Process @a
[IO.File]::WriteAllText($env:MK_OUT, (@{ pid = $p.Id } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
`;

/** Starts the watchdog for this trace folder; returns its process id (0 if Windows did not say). */
export async function startWatchdog(dir: string, seconds: number, runPs: <T>(script: string, input: unknown, timeoutMs?: number) => Promise<T>, log?: string): Promise<number> {
  const enc = Buffer.from(`$ProgressPreference='SilentlyContinue';${WATCHDOG_SCRIPT}`, 'utf16le').toString('base64');
  const r = await runPs<{ pid?: number }>(WATCHDOG_LAUNCH_SCRIPT, { enc, wait: Math.max(1, Math.round(seconds)), dir, log: log ?? '' }, 60000);
  return Number(r?.pid) || 0;
}

/**
 * Lists the program's processes every two seconds while the trace runs: the one MendKit started, its children,
 * and anything running from the program's own folder. One JSON line per check.
 */
export const PROCESS_WATCH_SCRIPT = String.raw`
$root = [int]$env:MK_PID; $dir = $env:MK_FOLDER; $seen = @{}; if ($root -gt 0) { $seen[$root] = $true }
while ($true) {
  $all = @(Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, ExecutablePath)
  $grew = $true
  while ($grew) { $grew = $false; foreach ($p in $all) { if (-not $seen.ContainsKey([int]$p.ProcessId) -and ($seen.ContainsKey([int]$p.ParentProcessId) -or ($dir -and $p.ExecutablePath -and $p.ExecutablePath.StartsWith($dir + '\', [StringComparison]::OrdinalIgnoreCase)))) { $seen[[int]$p.ProcessId] = $true; $grew = $true } } }
  [Console]::Out.WriteLine((@{ pids = @($seen.Keys) } | ConvertTo-Json -Compress))
  [Console]::Out.Flush()
  Start-Sleep -Seconds 2
}
`;

/**
 * Reads the trace for the program's processes only and writes one JSON line per event with the few fields
 * learn mode uses (never the data a program wrote into the registry). The first line maps \Device\HarddiskVolumeN
 * to drive letters and gives this account's SID. Input and output files come from the environment.
 */
export const TRACE_READ_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$in = Get-Content -LiteralPath $env:MK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
Add-Type -Namespace MK -Name Dos -MemberDefinition '[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern uint QueryDosDevice(string name, System.Text.StringBuilder target, int max);'
$drives = @{}
foreach ($d in [IO.DriveInfo]::GetDrives()) { $n = $d.Name.Substring(0, 2); $sb = New-Object System.Text.StringBuilder 1024; if ([MK.Dos]::QueryDosDevice($n, $sb, 1024) -gt 0) { $drives[$sb.ToString()] = $n } }
$w = New-Object IO.StreamWriter($in.out, $false, (New-Object Text.UTF8Encoding($false)))
$w.WriteLine((@{ drives = $drives; sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value } | ConvertTo-Json -Compress))
$want = @('KeyObject', 'BaseObject', 'BaseName', 'RelativeName', 'KeyName', 'ValueName', 'Status', 'FileObject', 'FileName', 'FilePath', 'CreateOptions')
$regGuid = [guid]'70eb4f03-c1de-4f73-a051-33d13d5413bd'
$names = @{}; $script:count = 0
$pidset = @{}; foreach ($p in @($in.pids)) { $pidset[[int]$p] = $true }
function MkEmit($e) {
  $k = "$($e.ProviderId)|$($e.Id)|$($e.Version)"
  if (-not $names.ContainsKey($k)) { $x = [xml]$e.ToXml(); $names[$k] = @($x.Event.EventData.Data | ForEach-Object { $_.Name }) }
  $n = $names[$k]; $d = @{}
  for ($i = 0; $i -lt $n.Count -and $i -lt $e.Properties.Count; $i++) { if ($want -contains $n[$i]) { $d[$n[$i]] = [string]$e.Properties[$i].Value } }
  $v = if ($e.ProviderId -eq $regGuid) { 'r' } else { 'f' }
  $w.WriteLine((@{ v = $v; i = $e.Id; p = $e.ProcessId; d = $d } | ConvertTo-Json -Compress))
  $script:count++
}
$xpath = '*[System[' + ((@($in.pids) | ForEach-Object { "Execution[@ProcessID=$_]" }) -join ' or ') + ']]'
$mode = 'xpath'
try {
  Get-WinEvent -Path $in.etl -Oldest -FilterXPath $xpath -ErrorAction Stop | ForEach-Object { MkEmit $_ }
} catch {
  if ($_.Exception.Message -notmatch 'No events were found') {
    $mode = 'all'
    Get-WinEvent -Path $in.etl -Oldest -ErrorAction SilentlyContinue | ForEach-Object { if ($pidset.ContainsKey([int]$_.ProcessId)) { MkEmit $_ } }
  }
}
$w.WriteLine((@{ done = $script:count; mode = $mode } | ConvertTo-Json -Compress))
$w.Close()
[IO.File]::WriteAllText($env:MK_OUT, (@{ done = $script:count; mode = $mode } | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding($false)))
`;

type Run = (cmd: string, args: string[]) => Promise<{ code: number; out: string }>;

/**
 * Starts the learn-mode session writing into `dir` (MendKit's own folder): any session of the same name left by
 * a crash is stopped first. Both providers at once from a providers file, or, where logman refuses that, one
 * provider and then the other added to the running session. Throws, with logman's words, if neither works.
 */
export async function etwStart(dir: string, run: Run): Promise<void> {
  const pf = path.join(dir, 'providers.txt');
  const etl = path.join(dir, 'learn.etl');
  fs.writeFileSync(pf, providersFile());
  await run('logman.exe', etwStopArgs());
  let r = await run('logman.exe', etwStartArgs(etl, pf));
  if (r.code !== 0) {
    await run('logman.exe', etwStopArgs());
    r = await run('logman.exe', etwStartOneArgs(etl));
    if (r.code === 0) r = await run('logman.exe', etwAddFileArgs());
  }
  if (r.code !== 0) {
    await run('logman.exe', etwStopArgs());
    throw new Error(`Windows did not start the trace: ${r.out.trim().split('\n').pop() || `logman ended with code ${r.code}`}`);
  }
}

/** Reads the stopped session's file for these processes, through TRACE_READ_SCRIPT. */
export async function etwRead(dir: string, pids: number[], runPs: <T>(script: string, input: unknown, timeoutMs?: number) => Promise<T>): Promise<TraceFacts> {
  const out = path.join(dir, 'events.jsonl');
  await runPs(TRACE_READ_SCRIPT, { etl: path.join(dir, 'learn.etl'), out, pids }, 900000);
  return parseEtwLines(fs.existsSync(out) ? fs.readFileSync(out, 'utf8').split('\n') : []);
}

// ---------------------------------------------------------------------------------------------------------
// Reading what the trace saw
// ---------------------------------------------------------------------------------------------------------

export interface Access {
  path: string;
  read: number;
  wrote: number;
}

export interface TraceFacts {
  registry: Access[];
  files: Access[];
  events: number;
  mode?: string;
}

const REG_READ = new Set([2, 4, 7, 8, 9, 10]);
const REG_WRITE = new Set([1, 3, 5, 6, 11]);
const FILE_WRITE_DISPOSITIONS = new Set([0, 2, 4, 5]);

/** A kernel registry name (\REGISTRY\USER\S-1-5-...\Software\x) as HKCU\Software\x or HKLM\SOFTWARE\x, or null for others. */
export function kernelKey(name: string, sid: string): string | null {
  const m = /^\\REGISTRY\\(MACHINE|USER)\\(.*)$/i.exec(name.trim());
  if (!m) return null;
  if (m[1].toUpperCase() === 'MACHINE') return `HKLM\\${m[2]}`;
  const [who, ...rest] = m[2].split('\\');
  if (!rest.length) return null;
  if (sid && who.toLowerCase() === `${sid.toLowerCase()}_classes`) return `HKCU\\Software\\Classes\\${rest.join('\\')}`;
  if (sid && who.toLowerCase() !== sid.toLowerCase()) return null;
  if (!sid && !/^S-1-5-21-/i.test(who)) return null;
  return `HKCU\\${rest.join('\\')}`;
}

/** A kernel file name (\Device\HarddiskVolume3\Users\x) with its drive letter (C:\Users\x), or null for other devices. */
export function dosPath(name: string, drives: Record<string, string>): string | null {
  if (/^[A-Za-z]:\\/.test(name)) return name;
  for (const [dev, letter] of Object.entries(drives)) {
    if (name.toLowerCase() === dev.toLowerCase()) return `${letter}\\`;
    if (name.toLowerCase().startsWith(dev.toLowerCase() + '\\')) return letter + name.slice(dev.length);
  }
  return null;
}

/**
 * Turns the reader's JSON lines into the keys and files each was read or written. Key names are rebuilt the
 * way the kernel reports them: an open names its key relative to a key opened before (BaseObject), so the
 * names of open keys are followed by their handle.
 */
export function parseEtwLines(lines: string[]): TraceFacts {
  let drives: Record<string, string> = {};
  let sid = '';
  let mode: string | undefined;
  const keyNames = new Map<string, string>();
  const fileNames = new Map<string, string>();
  const reg = new Map<string, Access>();
  const files = new Map<string, Access>();
  let events = 0;
  const touch = (m: Map<string, Access>, p: string, w: boolean) => {
    const k = p.toLowerCase();
    const a = m.get(k) ?? { path: p, read: 0, wrote: 0 };
    if (w) a.wrote++;
    else a.read++;
    m.set(k, a);
  };
  const join = (a: string, b: string) => (!b ? a : !a ? b : `${a.replace(/\\+$/, '')}\\${b.replace(/^\\+/, '')}`);
  for (const line of lines) {
    if (!line.trim()) continue;
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.drives) {
      drives = e.drives;
      sid = String(e.sid ?? '');
      continue;
    }
    if (e.done !== undefined) {
      mode = e.mode;
      continue;
    }
    const d = e.d ?? {};
    const ok = d.Status === undefined || d.Status === '' || d.Status === '0';
    events++;
    if (e.v === 'r') {
      const id = Number(e.i);
      let full = '';
      if (id === 1 || id === 2) {
        const rel = String(d.RelativeName ?? '');
        const base = String(d.BaseName ?? '') || keyNames.get(String(d.BaseObject ?? '')) || '';
        full = /^\\REGISTRY\\/i.test(rel) ? rel : join(base, rel);
        if (ok && d.KeyObject && full) keyNames.set(String(d.KeyObject), full);
      } else {
        const kn = String(d.KeyName ?? '');
        full = /^\\REGISTRY\\/i.test(kn) ? kn : (keyNames.get(String(d.KeyObject ?? '')) ?? '');
      }
      if (!ok || !full) continue;
      const k = kernelKey(full, sid);
      if (!k) continue;
      if (REG_WRITE.has(id)) touch(reg, k, true);
      else if (REG_READ.has(id)) touch(reg, k, false);
      continue;
    }
    const id = Number(e.i);
    const raw = String(d.FileName ?? d.FilePath ?? '');
    if ((id === 12 || id === 30) && raw) {
      const p = dosPath(raw, drives);
      if (d.FileObject) fileNames.set(String(d.FileObject), p ?? '');
      if (!p) continue;
      const disp = (Number(d.CreateOptions) >>> 24) & 0xff;
      touch(files, p, id === 30 || FILE_WRITE_DISPOSITIONS.has(disp));
    } else if (id === 16) {
      const p = fileNames.get(String(d.FileObject ?? ''));
      if (p) touch(files, p, true);
    } else if ((id === 26 || id === 27) && raw) {
      const p = dosPath(raw, drives);
      if (p) touch(files, p, true);
    }
  }
  return { registry: [...reg.values()], files: [...files.values()], events, mode };
}

// ---------------------------------------------------------------------------------------------------------
// Linux: strace
// ---------------------------------------------------------------------------------------------------------

/** strace arguments: every file the program and its children open, with the paths of the folders they are relative to. */
export const straceArgs = (out: string, program: string, args: string[] = []): string[] => ['-f', '-qq', '-y', '-e', 'trace=%file', '-o', out, '--', program, ...args];

/** The files a strace log shows opened, created, renamed or removed. Failed calls are left out. */
export function parseStrace(text: string): Access[] {
  const files = new Map<string, Access>();
  const touch = (p: string, w: boolean) => {
    const a = files.get(p) ?? { path: p, read: 0, wrote: 0 };
    if (w) a.wrote++;
    else a.read++;
    files.set(p, a);
  };
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^\d+\s+/, '');
    const m = /^(\w+)\((.*)\)\s+=\s+(-?\d+)/.exec(line);
    if (!m || Number(m[3]) < 0) continue;
    const [, call, argText] = m;
    const strs = [...argText.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((x) => x[1].replace(/\\(.)/g, '$1'));
    const dir = /^(?:AT_FDCWD|\d+)<([^>]+)>/.exec(argText)?.[1];
    const abs = (p: string) => (p.startsWith('/') ? p : dir ? path.posix.join(dir, p) : '');
    if (/^(open|openat|openat2|creat)$/.test(call) && strs[0]) {
      const p = abs(strs[0]);
      if (p) touch(p, call === 'creat' || /O_(WRONLY|RDWR|CREAT|TRUNC|APPEND)/.test(argText));
    } else if (/^(mkdir|mkdirat|unlink|unlinkat|rmdir|rename|renameat|renameat2|link|linkat|symlink|symlinkat)$/.test(call)) {
      for (const s of strs) {
        const p = abs(s);
        if (p) touch(p, true);
      }
    }
  }
  return [...files.values()];
}

// ---------------------------------------------------------------------------------------------------------
// macOS and Linux without strace: what changed
// ---------------------------------------------------------------------------------------------------------

export type Snapshot = Map<string, number>;

/** The modification times of files under some folders, a few levels deep, without following links. */
export function snapshot(roots: string[], depth = 5, limit = 150000): Snapshot {
  const out: Snapshot = new Map();
  const stack = roots.map((r) => ({ p: r, d: 0 }));
  while (stack.length && out.size < limit) {
    const { p, d } = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const full = path.join(p, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (d < depth && !/^(Caches?|cache|Logs?|GPUCache|Code Cache|Crashpad|thumbnails)$/i.test(e.name)) stack.push({ p: full, d: d + 1 });
      } else if (e.isFile()) {
        try {
          out.set(full, fs.statSync(full).mtimeMs);
        } catch {
          /* gone */
        }
      }
    }
  }
  return out;
}

/** Files added or changed between two snapshots. */
export function changedFiles(before: Snapshot, after: Snapshot): Access[] {
  const out: Access[] = [];
  for (const [p, m] of after) {
    const b = before.get(p);
    if (b === undefined || b !== m) out.push({ path: p, read: 0, wrote: 1 });
  }
  return out;
}

/** The folders to watch on macOS and Linux. */
export function watchRoots(platform: Platform, home: string): string[] {
  const j = (...p: string[]) => path.posix.join(home, ...p);
  if (platform === 'darwin') return [j('Library', 'Preferences'), j('Library', 'Application Support'), j('Library', 'Containers'), j('Library', 'Group Containers')];
  return [j('.config'), j('.local', 'share'), j('.var', 'app'), j('snap')];
}

// ---------------------------------------------------------------------------------------------------------
// From accesses to settings: system noise out, one folder or key per place
// ---------------------------------------------------------------------------------------------------------

export interface LearnedPlace {
  /** A folder variable template (%APPDATA%\Notepad++, ~/.config/vlc) or a registry key. */
  place: string;
  kind: 'folder' | 'key';
  wrote: boolean;
  /** Writes and reads seen under it. */
  writes: number;
  reads: number;
  /** Matches the program's name or maker, so it is very likely its own. */
  named: boolean;
  /** Can go into a settings rule (inside the user's folders or ProgramData, or HKCU\Software, HKLM\SOFTWARE). */
  savable: boolean;
  /** Why it cannot be saved, when it cannot. */
  note?: string;
  examples: string[];
}

export interface LearnResult {
  places: LearnedPlace[];
  /** How many reads and writes were left out as system noise. */
  noise: number;
  events: number;
}

const SYSTEM_VENDORS = /^(microsoft|classes|policies|wow6432node|registeredapplications|clients|intel|nvidia( corporation)?|amd|ati technologies|realtek|khronos|oem|google\\chrome|mozilla\\firefox|apple inc\.|apple computer, inc\.|clsid|appdatalow|wow6432node\\microsoft)$/i;
const WIN_FILE_NOISE = [
  /^[a-z]:\\windows(\\|$)/i,
  /^[a-z]:\\\$/i,
  /^[a-z]:\\(pagefile|hiberfil|swapfile)\.sys$/i,
  /^[a-z]:\\system volume information/i,
  /^[a-z]:\\programdata\\(microsoft|package cache|regid\.)/i,
  /^[a-z]:\\program files( \(x86\))?\\(common files|windowsapps|windows defender|microsoft)/i,
  /\\appdata\\local\\(temp|microsoft|packages|d3dscache|nvidia|amd|crashdumps|iconcache|connecteddevicesplatform|comms|elevateddiagnostics|virtualstore|programs\\common)(\\|$)/i,
  /\\appdata\\roaming\\microsoft(\\|$)/i,
  /\\appdata\\locallow\\(microsoft|intel|nvidia)(\\|$)/i,
  /\\ntuser\.dat/i,
  /\.(dll|exe|mui|ttf|otf|fon|ttc|nls|manifest|cat|pnf|ax|ocx|cpl|drv|sys)$/i,
  /\\desktop\.ini$/i,
];
const POSIX_FILE_NOISE = [/\/\.cache(\/|$)/, /\/\.local\/share\/(fonts|mime|icons|applications|recently-used\.xbel|Trash|gvfs-metadata|sounds|themes)(\/|$)/, /\/\.config\/(dconf|pulse|gtk-[234]\.0|fontconfig|ibus|mimeapps\.list|user-dirs|session|autostart|menus|xsettingsd|kdeglobals|KDE|kde\.org|QtProject\.conf|Trolltech\.conf|enchant|procps)(\/|$)/, /\/\.(Xauthority|ICEauthority|pki|nv|icons|themes|fonts|dbus|gnupg|ssh|mozilla|bashrc|profile|bash_history|zsh_history|lesshst|viminfo|sudo_as_admin_successful)(\/|$)/, /\/Library\/(Caches|Logs|Saved Application State|Autosave Information|HTTPStorages|WebKit|Cookies|Keychains|Metadata|Biome|Daemon Containers|Mail|Messages|Calendars|Suggestions|IdentityServices|Accounts|Sharing|Assistant|Siri|Safari|Photos|Group Containers\/group\.com\.apple|Containers\/com\.apple)/, /\/Library\/Preferences\/(com\.apple|\.GlobalPreferences|ByHost|loginwindow|pbs)/];

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/\(.*?\)|\b(x64|x86|64-bit|32-bit|version|v?\d[\d.]*)\b/g, ' ')
    .split(/[^a-z0-9+]+/)
    .filter((w) => w.length >= 3 && !['the', 'and', 'for', 'inc', 'ltd', 'llc', 'gmbh', 'corporation', 'software', 'studio', 'app', 'desktop', 'free', 'pro'].includes(w));

/** True when a path or key carries one of the program's words (from its name or maker). */
export function namedFor(place: string, name: string, publisher: string): boolean {
  const p = place.toLowerCase().replace(/[^a-z0-9+]/g, '');
  return [...words(name), ...words(publisher)].some((w) => p.includes(w));
}

/** The settings folder template a file path belongs to on Windows, or null. */
export function winFolderOf(p: string, e: PathEnv, installDir?: string): { template: string; savable: boolean; note?: string } | null {
  const P = path.win32;
  const low = p.toLowerCase();
  const under = (root?: string) => !!root && (low === root.toLowerCase() || low.startsWith(root.toLowerCase() + '\\'));
  const first = (root: string) => p.slice(root.length + 1).split('\\')[0];
  if (installDir && under(installDir)) return { template: installDir, savable: false, note: 'Written inside the program\'s own folder: these settings travel with the program when it is copied across, not in a settings rule.' };
  const places: [string | undefined, string][] = [
    [e.appData, '%APPDATA%'],
    [e.localAppData, '%LOCALAPPDATA%'],
    [e.programData, '%PROGRAMDATA%'],
    [e.documents, '%DOCUMENTS%'],
    [e.public ? P.join(e.public, 'Documents') : undefined, '%PUBLIC%\\Documents'],
  ];
  for (const [root, v] of places) {
    if (root && under(root) && low !== root.toLowerCase()) {
      const f = first(root);
      return { template: `${v}\\${f}`, savable: !SECRET_FILE.test(f), note: SECRET_FILE.test(f) ? 'Looks like a password or sign-in store, so it is never moved.' : undefined };
    }
  }
  if (under(e.home) && low !== e.home.toLowerCase()) {
    const f = first(e.home);
    if (/^(appdata|desktop|documents|downloads|music|pictures|videos|onedrive.*|ntuser.*)$/i.test(f)) return null;
    return { template: `%USERPROFILE%\\${f}`, savable: !SECRET_FILE.test(f) };
  }
  return null;
}

/** The settings folder template a file path belongs to on macOS or Linux, or null. */
export function posixFolderOf(p: string, home: string): { template: string; savable: boolean } | null {
  if (!p.startsWith(home + '/')) return null;
  const rel = p.slice(home.length + 1).split('/');
  const pick = (n: number) => (rel.length > n ? `~/${rel.slice(0, n + 1).join('/')}` : null);
  let t: string | null = null;
  if (rel[0] === 'Library' && ['Preferences', 'Application Support', 'Containers', 'Group Containers'].includes(rel[1])) t = pick(2);
  else if (rel[0] === '.config' || rel[0] === 'snap') t = pick(1);
  else if (rel[0] === '.local' && rel[1] === 'share') t = pick(2);
  else if (rel[0] === '.var' && rel[1] === 'app') t = pick(2);
  else if (rel[0].startsWith('.') && rel.length > 1) t = `~/${rel[0]}`;
  if (!t) return null;
  return { template: t, savable: !t.split('/').slice(1).some((s) => SECRET_FILE.test(s)) };
}

/**
 * The places a program used, without system noise: one per settings folder (first level under AppData,
 * ProgramData, ~/.config and so on) and one per program registry key (the vendor key, or vendor\product
 * when everything was under one product). Places named after the program come first.
 */
export function summarizeLearn(facts: TraceFacts, o: { platform: Platform; env: PathEnv; name: string; publisher: string; installDir?: string }): LearnResult {
  let noise = 0;
  const places = new Map<string, LearnedPlace>();
  const add = (place: string, kind: 'folder' | 'key', a: Access, savable: boolean, note?: string) => {
    const k = place.toLowerCase();
    const cur = places.get(k) ?? { place, kind, wrote: false, writes: 0, reads: 0, named: namedFor(place, o.name, o.publisher), savable, note, examples: [] };
    cur.writes += a.wrote;
    cur.reads += a.read;
    cur.wrote ||= a.wrote > 0;
    if (cur.examples.length < 5 && !cur.examples.includes(a.path)) cur.examples.push(a.path);
    places.set(k, cur);
  };
  if (o.platform === 'win32') {
    // Registry: program keys only. Microsoft's own keys and the drivers' are what every program reads.
    const progWords = [...words(o.name), ...words(o.publisher)];
    const byVendor = new Map<string, Access[]>();
    for (const a of facts.registry) {
      const k = normKey(a.path);
      const m = k ? /^(HKCU\\Software|HKLM\\SOFTWARE(?:\\WOW6432Node)?)\\([^\\]+)(?:\\(.*))?$/i.exec(k) : null;
      if (!k || !m) {
        noise += a.read + a.wrote;
        continue;
      }
      const vendor = m[2];
      const ms = /^microsoft$/i.test(vendor) && m[3] && progWords.some((w) => m[3].toLowerCase().split('\\')[0].replace(/[^a-z0-9+]/g, '').includes(w));
      if ((SYSTEM_VENDORS.test(vendor) && !ms) || SECRET_KEY.test(vendor)) {
        noise += a.read + a.wrote;
        continue;
      }
      const group = ms ? `${m[1]}\\${vendor}\\${m[3].split('\\')[0]}` : `${m[1]}\\${vendor}`;
      byVendor.set(group.toLowerCase(), [...(byVendor.get(group.toLowerCase()) ?? []), { ...a, path: k }]);
    }
    for (const list of byVendor.values()) {
      // One product under the vendor: name it (HKCU\Software\SimonTatham\PuTTY), else the vendor key.
      const first = list[0].path.split('\\');
      const depth = /\\Microsoft\\/i.test(list[0].path) ? 4 : 3;
      const children = new Set(list.map((a) => a.path.split('\\')[depth]?.toLowerCase()).filter(Boolean));
      const top = children.size === 1 && list.every((a) => a.path.split('\\').length > depth) ? first.slice(0, depth + 1).join('\\') : first.slice(0, depth).join('\\');
      const real = list.find((a) => a.path.toLowerCase().startsWith(top.toLowerCase()))!.path.split('\\').slice(0, top.split('\\').length).join('\\');
      for (const a of list) add(real, 'key', a, /^(HKCU\\Software\\|HKLM\\SOFTWARE\\)/i.test(real) && real.split('\\').length >= 3);
    }
    for (const a of facts.files) {
      if (WIN_FILE_NOISE.some((r) => r.test(a.path)) || (o.installDir && a.path.toLowerCase().startsWith(o.installDir.toLowerCase() + '\\') && !a.wrote)) {
        noise += a.read + a.wrote;
        continue;
      }
      const f = winFolderOf(a.path, o.env, o.installDir);
      // A document the program opened is the customer's work, not its settings: only a folder named after the program counts.
      if (!f || (/^%(DOCUMENTS|PUBLIC)%/.test(f.template) && !namedFor(f.template, o.name, o.publisher))) {
        noise += a.read + a.wrote;
        continue;
      }
      add(f.template, 'folder', a, f.savable, f.note);
    }
  } else {
    for (const a of facts.files) {
      if (POSIX_FILE_NOISE.some((r) => r.test(a.path))) {
        noise += a.read + a.wrote;
        continue;
      }
      const f = posixFolderOf(a.path, o.env.home);
      if (!f) {
        noise += a.read + a.wrote;
        continue;
      }
      add(f.template, 'folder', a, f.savable);
    }
  }
  const list = [...places.values()].sort((a, b) => Number(b.named) - Number(a.named) || Number(b.wrote) - Number(a.wrote) || b.writes + b.reads - (a.writes + a.reads) || a.place.localeCompare(b.place));
  return { places: list, noise, events: facts.events };
}

/** Turns the places the technician ticked into a settings rule of their own, checked like MendKit's own. */
export function ruleFromLearn(o: { name: string; platform: Platform; places: LearnedPlace[]; existing: string[]; detectName?: string; when?: Date }): { rule: SettingsRule; problems: string[] } {
  const slug = o.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'program';
  let id = `my-${slug}`;
  for (let i = 2; o.existing.includes(id); i++) id = `my-${slug}-${i}`;
  const stem = (o.detectName ?? o.name).replace(/\s*[\d.]+.*$/, '').replace(/\s*\(.*$/, '').trim() || o.name;
  const esc = stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const files: FileLoc[] = o.places.filter((p) => p.kind === 'folder' && p.savable).map((p, i) => ({ id: `folder-${i + 1}`, label: p.place, [o.platform]: p.place }) as FileLoc);
  const registry: RegLoc[] = o.platform === 'win32' ? o.places.filter((p) => p.kind === 'key' && p.savable).map((p, i) => ({ id: `key-${i + 1}`, label: p.place, key: p.place })) : [];
  const detect: SettingsRule['detect'] = o.platform === 'win32' ? { win32: { arp: [`^${esc}`] } } : o.platform === 'darwin' ? { darwin: { apps: [`${stem}.app`] } } : { linux: { bins: [stem.toLowerCase().replace(/\s+/g, '-')] } };
  const rule: SettingsRule = { id, name: o.name, detect, files: files.length ? files : undefined, registry: registry.length ? registry : undefined, compat: { rule: 'newer-or-same' }, note: `Recorded by learn mode on ${(o.when ?? new Date()).toISOString().slice(0, 10)}.` };
  return { rule, problems: ruleProblems(rule) };
}
