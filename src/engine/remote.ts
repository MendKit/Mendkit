import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Remote-access audit: recognises remote-support programs so the owner can see what can reach
 * their computer and decide what stays. Nothing here removes anything; it only matches what a
 * scan found against the list in definitions/remote-tools.json and plans a removal for review.
 */

export interface RemoteToolDef {
  id: string;
  name: string;
  /** Lower-case fragments looked for in program, service and process names. */
  match: string[];
  /** File-name patterns (with * wildcards) for the program files. */
  exe: string[];
  /** Arguments that make this product's own uninstaller run without prompts. */
  silent?: string;
  /** Part of the operating system: listed, never removed. */
  builtin?: boolean;
  note?: string;
}

export interface RawScan {
  /** PerUser: read from this account's own uninstall list (HKCU), which any program running as the account can write. */
  programs: { DisplayName?: string; Publisher?: string; UninstallString?: string; QuietUninstallString?: string; InstallLocation?: string; PSChildName?: string; PerUser?: boolean }[];
  processes: { Name?: string; Path?: string; Id?: number }[];
  services: { Name?: string; DisplayName?: string; PathName?: string; State?: string; StartMode?: string }[];
  files: string[];
}

export interface RemoteFinding {
  id: string;
  name: string;
  note?: string;
  builtin: boolean;
  installed: { name: string; publisher: string; uninstall: string; quiet: string; msi: string; location: string; perUser?: boolean }[];
  running: { name: string; path: string; pid: number }[];
  services: { name: string; display: string; state: string; start: string }[];
  /** Program files found outside any installed copy: downloads, portable copies, leftovers. */
  files: string[];
}

export function loadRemoteTools(definitionsDir: string): RemoteToolDef[] {
  const list = JSON.parse(fs.readFileSync(path.join(definitionsDir, 'remote-tools.json'), 'utf8')) as RemoteToolDef[];
  const ids = new Set<string>();
  for (const t of list) {
    if (!t.id || !t.name || !Array.isArray(t.match) || !Array.isArray(t.exe) || ids.has(t.id)) throw new Error(`Bad or duplicate remote tool definition: ${JSON.stringify(t)}`);
    if (t.match.some((m) => m.length < 4 || m !== m.toLowerCase())) throw new Error(`Remote tool "${t.id}" has a match fragment that is too short or not lower-case`);
    ids.add(t.id);
  }
  return list;
}

const glob = (pattern: string) => new RegExp('^' + pattern.toLowerCase().replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
const base = (p: string) => p.replace(/^.*[\\/]/, '').toLowerCase();
const lower = (s: unknown) => String(s ?? '').toLowerCase();

/** The exe file-name patterns of every tool, for the file search. */
export function exePatterns(defs: RemoteToolDef[]): string[] {
  return [...new Set(defs.flatMap((d) => d.exe))];
}

/** Sorts what a scan found into one finding per recognised product. */
export function matchScan(raw: RawScan, defs: RemoteToolDef[]): RemoteFinding[] {
  const out: RemoteFinding[] = [];
  for (const d of defs) {
    const globs = d.exe.map(glob);
    const hits = (s: string) => d.match.some((m) => s.includes(m));
    const isExe = (p: string) => globs.some((g) => g.test(base(p)));
    // Linux package and Flatpak names run words together ("libsuitesparseconfig7" holds "parsec"): there a
    // product's name must start a word. (agent/security-tools)
    const wordHits = (s: string) => d.match.some((m) => new RegExp(`(^|[^a-z0-9])${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(s));
    const installed = raw.programs
      .filter((p) => (/^(pkg|flatpak):/.test(String(p.UninstallString ?? '')) ? wordHits(lower(p.DisplayName)) : hits(lower(p.DisplayName))))
      .map((p) => {
        const un = String(p.UninstallString ?? '');
        const msi = /msiexec/i.test(un) ? (/\{[0-9A-Fa-f-]{36}\}/.exec(un)?.[0] ?? (/^\{[0-9A-Fa-f-]{36}\}$/.test(String(p.PSChildName ?? '')) ? String(p.PSChildName) : '')) : '';
        return { name: String(p.DisplayName), publisher: String(p.Publisher ?? ''), uninstall: un, quiet: String(p.QuietUninstallString ?? ''), msi, location: String(p.InstallLocation ?? '').replace(/[\\/]+$/, ''), ...(p.PerUser ? { perUser: true } : {}) };
      });
    const running = raw.processes.filter((p) => p.Path && (isExe(p.Path) || hits(lower(p.Path)))).map((p) => ({ name: String(p.Name ?? ''), path: String(p.Path), pid: Number(p.Id) }));
    const services = raw.services
      .filter((s) => hits(lower(s.Name)) || hits(lower(s.DisplayName)) || hits(lower(s.PathName)) || isExe(String(s.PathName ?? '').replace(/^"([^"]+)".*$/, '$1').replace(/\s+[-/].*$/, '')))
      .map((s) => ({ name: String(s.Name), display: String(s.DisplayName ?? s.Name), state: String(s.State ?? ''), start: String(s.StartMode ?? '') }));
    // Files inside an installed copy go when it is uninstalled; only list the ones outside.
    const inside = (f: string) => installed.some((i) => i.location && lower(f).startsWith(lower(i.location) + '\\'));
    const files = [...new Set(raw.files.filter((f) => (isExe(f) || (f.startsWith('/') && hits(lower(base(f))))) && !inside(f)))];
    if (installed.length || running.length || services.length || files.length) out.push({ id: d.id, name: d.name, note: d.note, builtin: !!d.builtin, installed, running, services, files });
  }
  return out;
}

/** True for a file that runs as a program on macOS or Linux: executable, and a compiled program or a script. */
function isProgramFile(file: string, st: fs.Stats): boolean {
  if (!st.isFile() || !(st.mode & 0o111) || st.size < 4) return false;
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const head = Buffer.alloc(4);
      fs.readSync(fd, head, 0, 4, 0);
      // An executable bit alone proves nothing (every file copied from a FAT USB stick has one): it must be an
      // ELF program or a script with a #! line.
      return head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46])) || (head[0] === 0x23 && head[1] === 0x21);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

/**
 * Loose copies of remote-access programs on macOS or Linux: real program files and folders only, never a
 * person's own files that happen to carry a product's name ("TeamViewer invoices" on the Desktop).
 * - A downloaded installer or self-contained program (.AppImage, .run, .deb, .rpm) named after a product.
 * - A program file (ELF or #! script, executable) named after a product.
 * - A folder named after a product directly inside a system install folder (`system`, such as /opt).
 * - A folder named after a product in the person's own folders only when it holds a program file named after
 *   the same product (an unpacked download, such as teamviewer/tv_bin/TeamViewer).
 * Archives (.tar.gz) and documents are never listed: they cannot run.
 */
export function findLoosePrograms(defs: RemoteToolDef[], user: string[], system: string[] = [], depth = 3): string[] {
  const fragments = defs.filter((d) => !d.builtin).flatMap((d) => d.match);
  const named = (n: string) => {
    const l = n.toLowerCase();
    return fragments.filter((m) => l.includes(m));
  };
  const holdsProgram = (dir: string, frags: string[], left: number): boolean => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isFile() && frags.some((m) => e.name.toLowerCase().includes(m))) {
        try {
          if (isProgramFile(p, fs.statSync(p))) return true;
        } catch {
          /* gone */
        }
      } else if (e.isDirectory() && left > 1 && holdsProgram(p, frags, left - 1)) return true;
    }
    return false;
  };
  const out: string[] = [];
  const visit = (dir: string, level: number, sys: boolean) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      const frags = named(e.name);
      if (e.isDirectory()) {
        if (frags.length && ((sys && level === 1) || holdsProgram(p, frags, depth))) out.push(p);
        else if (level < depth) visit(p, level + 1, sys);
      } else if (e.isFile() && frags.length) {
        if (/\.(appimage|run|deb|rpm)$/i.test(e.name)) out.push(p);
        else {
          try {
            if (isProgramFile(p, fs.statSync(p))) out.push(p);
          } catch {
            /* gone */
          }
        }
      }
    }
  };
  for (const r of user) visit(r, 1, false);
  for (const r of system) visit(r, 1, true);
  return out;
}

export interface RemovalPlan {
  pids: number[];
  services: string[];
  uninstall: { name: string; msi: string; quiet: string; command: string; silent: string }[];
  /**
   * Copies installed for one account only, whose uninstall command line comes from that account's own list
   * (HKCU). Anything running as the account can write that line, so it is never run as administrator: only
   * from a MendKit that is not elevated, with the account's own rights.
   */
  userUninstall: { name: string; msi: string; quiet: string; command: string; silent: string }[];
  files: string[];
}

/** What removing one finding involves. Built-in tools are never planned for removal. */
export function removalPlan(f: RemoteFinding, defs: RemoteToolDef[]): RemovalPlan {
  if (f.builtin) return { pids: [], services: [], uninstall: [], userUninstall: [], files: [] };
  const def = defs.find((d) => d.id === f.id);
  const job = (i: RemoteFinding['installed'][number]) => ({ name: i.name, msi: i.msi, quiet: i.quiet, command: i.uninstall, silent: def?.silent ?? '' });
  const all = f.installed.filter((i) => i.msi || i.quiet || i.uninstall);
  return {
    pids: f.running.map((r) => r.pid).filter((n) => Number.isInteger(n) && n > 4),
    services: f.services.map((s) => s.name),
    // A per-account copy registered with Windows Installer is removed by its product code alone, which runs no
    // text from the account's list, so it can go with the others.
    uninstall: all.filter((i) => !i.perUser || i.msi).map(job),
    userUninstall: all.filter((i) => i.perUser && !i.msi).map(job),
    files: f.files,
  };
}

/** How long to wait for one maker's uninstaller, in seconds: silent ones, and ones that open a window to answer. */
export const UNINSTALL_WAIT = { silent: 5 * 60, interactive: 15 * 60 };

/**
 * Windows: stops, uninstalls or sets aside a remote-access program. One fixed script; what to act on arrives as
 * data in a job file, never as script text.
 * Each uninstaller is waited for together with everything it starts (an uninstaller often hands over to a copy
 * of itself and exits), within a time limit. When the limit passes, or Cancel is pressed (the stop file
 * appears), the uninstaller is left running, never ended part-way, and the output says which one.
 */
export const REMOTE_ACT_SCRIPT = `
$ErrorActionPreference='Continue'
$job = Get-Content -LiteralPath $env:MENDKIT_JOB -Raw | ConvertFrom-Json
function Stopping { $job.stop -and (Test-Path -LiteralPath $job.stop) }
# What a process started after $since, and what those started, leaving out programs that stay open by design
# (File Explorer restarted by an uninstaller, a browser opened on a "sorry to see you go" page).
function Kids($id, $since) { @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$id" -ErrorAction SilentlyContinue | Where-Object { $_.CreationDate -ge $since -and $_.Name -notmatch '^(explorer|msedge|chrome|firefox|iexplore|opera|brave)\\.exe$' }) | ForEach-Object { $_.ProcessId; Kids $_.ProcessId $since } }
function Start-Waited($file, $argList, $hidden, $seconds) {
  # Start-Process -Wait waits for the process and everything it starts; it runs beside this script so the
  # time limit and the stop file can be checked while it waits.
  $ps = [PowerShell]::Create()
  [void]$ps.AddCommand('Start-Process').AddParameter('FilePath', $file).AddParameter('ArgumentList', $argList).AddParameter('Wait').AddParameter('PassThru')
  if ($hidden) { [void]$ps.AddParameter('WindowStyle', 'Hidden') }
  $since = (Get-Date).AddSeconds(-2)
  $h = $ps.BeginInvoke()
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while (-not $h.AsyncWaitHandle.WaitOne(1000)) {
    if (Stopping) { return 'stopped' }
    if ($sw.Elapsed.TotalSeconds -ge $seconds) { return 'timeout' }
  }
  $p = $null
  try { $p = @($ps.EndInvoke($h))[0] } catch { "Could not start it: $($_.Exception.Message)" }
  # Start-Process -Wait tracks what the program starts only from a moment after it has started, so a program
  # it hands over to straight away (or one that leaves Windows' tracking) is not waited for. Those are found
  # by their parent and waited for too, within the same limit.
  if ($p) {
    for (;;) {
      $left = @(Kids $p.Id $since | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
      if (-not $left.Count) { break }
      if (Stopping) { return 'stopped' }
      if ($sw.Elapsed.TotalSeconds -ge $seconds) { return 'timeout' }
      Start-Sleep -Seconds 1
    }
  }
  return 'done'
}
if ($job.action -eq 'stop') {
  foreach ($s in $job.services) { if (Stopping) { 'STOPPED_EARLY'; break }; Stop-Service -Name $s -Force -ErrorAction SilentlyContinue; Set-Service -Name $s -StartupType Disabled -ErrorAction SilentlyContinue; "Stopped and disabled the service $s" }
  foreach ($p in $job.pids) { if (Stopping) { 'STOPPED_EARLY'; break }; $x = Get-Process -Id $p -ErrorAction SilentlyContinue; if ($x) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue; "Closed $($x.Name)" } }
}
if ($job.action -eq 'uninstall') {
  foreach ($u in $job.uninstall) {
    if (Stopping) { "UNINSTALL_NOT_STARTED $($u.name)"; continue }
    "Uninstalling $($u.name)"
    $limit = [int]$job.waitSilent
    if ($u.msi) { $r = Start-Waited 'msiexec.exe' @('/x', $u.msi, '/qn', '/norestart') $true $limit }
    elseif ($u.quiet) { $r = Start-Waited 'cmd.exe' ('/c "' + $u.quiet + '"') $true $limit }
    elseif ($u.silent) { $r = Start-Waited 'cmd.exe' ('/c "' + $u.command + ' ' + $u.silent + '"') $true $limit }
    else { "Its uninstaller has opened. Follow its prompts to finish."; $limit = [int]$job.waitInteractive; $r = Start-Waited 'cmd.exe' ('/c "' + $u.command + '"') $false $limit }
    if ($r -eq 'timeout') { $m = [Math]::Max(1, [int][Math]::Floor($limit / 60)); "UNINSTALL_WAITING $($u.name) after $m minute$(if ($m -ne 1) { 's' })" }
    elseif ($r -eq 'stopped') { "UNINSTALL_LEFT_RUNNING $($u.name)" }
    else { "Finished: $($u.name)" }
  }
}
if ($job.action -eq 'quarantine') {
  New-Item -ItemType Directory -Force -Path $job.dir | Out-Null
  foreach ($f in $job.files) {
    if (Stopping) { 'STOPPED_EARLY'; break }
    if (Test-Path -LiteralPath $f.from) { Move-Item -LiteralPath $f.from -Destination $f.to -Force -ErrorAction SilentlyContinue; if (Test-Path -LiteralPath $f.to) { "Set aside $($f.from)" } else { "COULD_NOT_MOVE $($f.from)" } }
  }
}
`;

/** Plain results for an uninstall step, from what REMOTE_ACT_SCRIPT printed. */
export const UNINSTALL_NOTES = [
  {
    pattern: 'UNINSTALL_WAITING (.+?) after (\\d+ minutes?)',
    level: 'attention' as const,
    message: "$1's uninstaller has not finished after $2. Its window may be waiting for an answer: look for it on the taskbar and finish it there. MendKit stopped waiting and left it open, so nothing was ended half-way. Scan again afterwards to check it is gone.",
  },
];

/** Runs REMOTE_ACT_SCRIPT for one job. Cancel (the signal) is passed on through a stop file the script checks. */
export function runRemoteAct(job: object, write: (t: string) => void, signal: AbortSignal | undefined, tmpDir: string, wait = UNINSTALL_WAIT): Promise<{ ok: boolean; note?: string }> {
  const name = `mendkit-job-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const file = path.join(tmpDir, `${name}.json`);
  const stop = path.join(tmpDir, `${name}.stop`);
  fs.writeFileSync(file, JSON.stringify({ ...job, stop, waitSilent: wait.silent, waitInteractive: wait.interactive }));
  const onAbort = () => {
    try {
      fs.writeFileSync(stop, '');
    } catch {
      /* the script ends on its own */
    }
  };
  signal?.addEventListener('abort', onAbort);
  if (signal?.aborted) onAbort();
  return new Promise((resolve) => {
    const encoded = Buffer.from(REMOTE_ACT_SCRIPT, 'utf16le').toString('base64');
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, MENDKIT_JOB: file } });
    let out = '';
    const onData = (b: Buffer) => {
      const t = b.toString('utf8');
      out += t;
      write(t);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const finish = (r: { ok: boolean; note?: string }) => {
      signal?.removeEventListener('abort', onAbort);
      for (const f of [file, stop]) fs.rmSync(f, { force: true });
      resolve(r);
    };
    child.on('error', (e) => finish({ ok: false, note: e.message }));
    child.on('close', (code) => {
      const left = /UNINSTALL_LEFT_RUNNING (.+)/.exec(out)?.[1]?.trim();
      const waiting = /UNINSTALL_WAITING (.+?) after/.exec(out)?.[1]?.trim();
      if (left) finish({ ok: false, note: `${left}'s uninstaller was still running and was left to finish on its own; MendKit did not end it. Scan again afterwards to see what is left.` });
      else if (/UNINSTALL_NOT_STARTED|STOPPED_EARLY/.test(out)) finish({ ok: false, note: 'Stopped before every part of this step was done. Scan again to see what is left.' });
      else if (waiting) finish({ ok: false, note: `${waiting}'s uninstaller has not finished. It was left open.` });
      else if (/COULD_NOT_MOVE/.test(out)) finish({ ok: false, note: 'Some files were in use and could not be set aside. Restart the computer and scan again.' });
      else finish(code === 0 ? { ok: true } : { ok: false, note: `Exit code ${code}` });
    });
  });
}
