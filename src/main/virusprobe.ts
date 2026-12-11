import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { signatureOf } from '../engine/publisher';
import { adwcleanerCandidates, defenderHistoryScript, ESET_SCANNER, LookItem, NEVER_FROM, parseDefenderHistory, parseMbamReport, parseOfflineLog, suspiciousReason, Finding } from '../engine/virus';
import { Platform } from '../engine/types';
import { powershellScript } from './system';

/**
 * Virus removal: reading this computer (what starts with it, Defender's history, the scanners' reports). Only
 * reads, apart from downloadEset, which saves ESET's scanner into a MendKit folder. No Electron, so the
 * real-machine checks run the same code.
 */

const text = (cmd: string, args: string[], timeout = 60000): Promise<string> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8' }, (_e, out) => resolve(String(out ?? ''))));

/** Windows: scheduled tasks that are not Windows' own, and WMI event consumers (a favourite hiding place). */
export const WIN_LOOK_EXTRA = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$tasks = @(Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\Microsoft\*' -and $_.State -ne 'Disabled' } | ForEach-Object { $t = $_; @($t.Actions | Where-Object { $_.Execute }) | ForEach-Object { @{ kind = 'task'; name = "$($t.TaskPath)$($t.TaskName)"; command = ([string]$_.Execute + ' ' + [string]$_.Arguments).Trim() } } })
$wmi = @(Get-CimInstance -Namespace root\subscription -ClassName __EventConsumer | ForEach-Object { @{ kind = 'wmi'; name = [string]$_.Name; command = [string]$(if ($_.CommandLineTemplate) { $_.CommandLineTemplate } elseif ($_.ScriptText) { 'script: ' + ([string]$_.ScriptText).Substring(0, [Math]::Min(200, ([string]$_.ScriptText).Length)) } else { $_.CimClass.CimClassName }) } } | Where-Object { $_.name -ne 'SCM Event Log Consumer' })
@{ items = @($tasks + $wmi) } | ConvertTo-Json -Depth 4 -Compress
`;

const arr = (x: unknown): any[] => (Array.isArray(x) ? x : x === null || x === undefined ? [] : [x]);

export async function lookWindows(scriptsDir: string): Promise<LookItem[]> {
  const out: LookItem[] = [];
  const startup = await text('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(scriptsDir, 'windows-startup.ps1')], 180000);
  try {
    for (const i of arr(JSON.parse(startup.trim() || '[]'))) {
      const command = String(i.command || i.file || '');
      out.push({ kind: String(i.kind), name: String(i.name), command, suspicious: suspiciousReason(command, { signed: i.signed, missing: !!i.missing, publisher: String(i.publisher ?? '') }) });
    }
  } catch {
    /* the extra list below still comes */
  }
  const extra = await powershellScript(WIN_LOOK_EXTRA, 120000);
  for (const i of arr(extra?.items)) {
    const command = String(i.command ?? '');
    // Tasks already in the startup list (sign-in and start-up tasks) are not listed twice.
    if (i.kind === 'task' && out.some((o) => o.kind === 'task' && o.name.toLowerCase() === String(i.name).toLowerCase().replace(/^\\/, ''))) continue;
    out.push({ kind: String(i.kind), name: String(i.name), command, suspicious: i.kind === 'wmi' ? suspiciousReason(command) || 'a hidden WMI task that runs a program or script' : suspiciousReason(command) });
  }
  return out;
}

const readDir = (d: string) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

export async function lookMac(): Promise<LookItem[]> {
  const out: LookItem[] = [];
  const home = os.homedir();
  for (const [dir, kind] of [[path.join(home, 'Library/LaunchAgents'), 'launch agent (this account)'], ['/Library/LaunchAgents', 'launch agent (all accounts)'], ['/Library/LaunchDaemons', 'launch daemon']] as const) {
    for (const n of readDir(dir).filter((x) => x.endsWith('.plist') && !x.startsWith('com.apple.'))) {
      const j = await text('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(dir, n)], 10000);
      let p: any = {};
      try {
        p = JSON.parse(j);
      } catch {
        /* binary or damaged: name only */
      }
      const command = [p.Program, ...(Array.isArray(p.ProgramArguments) ? p.ProgramArguments : [])].filter(Boolean).map(String).join(' ');
      out.push({ kind, name: String(p.Label ?? n.replace(/\.plist$/, '')), command, suspicious: suspiciousReason(command, { missing: !!(p.Program || p.ProgramArguments?.[0]) && !fs.existsSync(String(p.Program ?? p.ProgramArguments[0])) }) });
    }
  }
  for (const l of (await text('/usr/bin/crontab', ['-l'], 10000)).split('\n')) {
    if (!l.trim() || l.trim().startsWith('#')) continue;
    out.push({ kind: 'cron job', name: l.trim().slice(0, 60), command: l.trim(), suspicious: suspiciousReason(l) });
  }
  return out;
}

export async function lookLinux(): Promise<LookItem[]> {
  const out: LookItem[] = [];
  const home = os.homedir();
  for (const dir of [path.join(home, '.config/autostart'), '/etc/xdg/autostart']) {
    for (const n of readDir(dir).filter((x) => x.endsWith('.desktop'))) {
      let t = '';
      try {
        t = fs.readFileSync(path.join(dir, n), 'utf8');
      } catch {
        continue;
      }
      if (/^Hidden=true/m.test(t)) continue;
      const command = /^Exec=(.*)$/m.exec(t)?.[1]?.trim() ?? '';
      out.push({ kind: 'autostart', name: /^Name=(.*)$/m.exec(t)?.[1]?.trim() || n, command, suspicious: suspiciousReason(command) });
    }
  }
  // systemd units the administrator or a program added (not the distribution's own, which live in /usr/lib).
  for (const [dir, kind] of [['/etc/systemd/system', 'service'], [path.join(home, '.config/systemd/user'), 'user service']] as const) {
    for (const n of readDir(dir).filter((x) => /\.(service|timer)$/.test(x))) {
      let t = '';
      try {
        const f = path.join(dir, n);
        if (fs.lstatSync(f).isSymbolicLink() && /^\/(usr\/)?lib\//.test(fs.readlinkSync(f))) continue;
        t = fs.readFileSync(f, 'utf8');
      } catch {
        continue;
      }
      const command = /^ExecStart=[-@+!:]*(.*)$/m.exec(t)?.[1]?.trim() ?? '';
      out.push({ kind, name: n, command, suspicious: suspiciousReason(command) });
    }
  }
  const crons = [(await text('crontab', ['-l'], 10000)).split('\n')];
  for (const f of ['/etc/crontab', ...readDir('/etc/cron.d').map((x) => path.join('/etc/cron.d', x))]) {
    try {
      crons.push(fs.readFileSync(f, 'utf8').split('\n'));
    } catch {
      /* unreadable */
    }
  }
  for (const l of crons.flat()) {
    const s = l.trim();
    if (!s || s.startsWith('#') || /^[A-Z_]+=/.test(s)) continue;
    out.push({ kind: 'cron job', name: s.slice(0, 60), command: s, suspicious: suspiciousReason(s) });
  }
  try {
    const pre = fs.readFileSync('/etc/ld.so.preload', 'utf8').split('\n').map((x) => x.trim()).filter((x) => x && !x.startsWith('#'));
    for (const lib of pre) out.push({ kind: 'preloaded library', name: lib, command: lib, suspicious: 'loaded into every program (a common rootkit trick) unless the owner added it' });
  } catch {
    /* none, as usual */
  }
  return out;
}

export function look(p: Platform, scriptsDir: string): Promise<LookItem[]> {
  return p === 'win32' ? lookWindows(scriptsDir) : p === 'darwin' ? lookMac() : lookLinux();
}

/** Defender's findings since a time, with whether Defender is on and which threats are still active. */
export async function defenderHistory(sinceIso: string): Promise<ReturnType<typeof parseDefenderHistory> & { readable: boolean }> {
  const raw = await powershellScript(defenderHistoryScript(sinceIso), 120000);
  return { ...parseDefenderHistory(raw), readable: !!raw };
}

/** The offline scan's own log, readable as administrator. */
export function offlineLog(): ReturnType<typeof parseOfflineLog> & { readable: boolean } {
  const f = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft Antimalware', 'Support', 'msssWrapper.log');
  try {
    return { ...parseOfflineLog(fs.readFileSync(f, 'utf8').replace(/\u0000/g, '')), readable: true };
  } catch {
    return { ran: false, ok: false, code: '', readable: false };
  }
}

/** AdwCleaner's program, wherever winget put it. */
export function findAdwcleaner(env = process.env): string | null {
  for (const c of adwcleanerCandidates(env)) {
    if (/\.exe$/i.test(c)) {
      if (fs.existsSync(c)) return c;
      continue;
    }
    for (const d of readDir(c).filter((x) => /^Malwarebytes\.AdwCleaner/i.test(x))) {
      const exe = readDir(path.win32.join(c, d)).find((x) => /^adwcleaner.*\.exe$/i.test(x));
      if (exe) return path.win32.join(c, d, exe);
    }
  }
  return null;
}

/** AdwCleaner's newest log written since `since` (scan or clean). */
export function newestAdwLog(since: number, root = 'C:\\AdwCleaner\\Logs', kind: 'S' | 'C' | '' = ''): { file: string; text: string } | null {
  const logs = readDir(root)
    .filter((n) => new RegExp(`^AdwCleaner\\[${kind || '[SC]'}\\d+\\]\\.txt$`, 'i').test(n))
    .map((n) => ({ n, t: fs.statSync(path.win32.join(root, n)).mtimeMs }))
    .filter((x) => x.t >= since - 5000)
    .sort((a, b) => b.t - a.t);
  if (!logs[0]) return null;
  const file = path.win32.join(root, logs[0].n);
  const buf = fs.readFileSync(file);
  // AdwCleaner writes UTF-16 on some versions.
  const t = buf[0] === 0xff && buf[1] === 0xfe ? buf.toString('utf16le') : buf.toString('utf8');
  return { file, text: t };
}

/** Malwarebytes' scan reports written since `since`, read where they are plain JSON. */
export function malwarebytesReports(since: number, dir = path.win32.join(process.env.ProgramData || 'C:\\ProgramData', 'Malwarebytes', 'MBAMService', 'ScanResults')): { files: number; unreadable: number; findings: Finding[] } {
  let files = 0;
  let unreadable = 0;
  const findings: Finding[] = [];
  for (const n of readDir(dir).filter((x) => x.toLowerCase().endsWith('.json'))) {
    const f = path.win32.join(dir, n);
    try {
      if (fs.statSync(f).mtimeMs < since - 5000) continue;
      files++;
      const r = parseMbamReport(fs.readFileSync(f, 'utf8'));
      if (!r.readable) unreadable++;
      findings.push(...r.findings);
    } catch {
      unreadable++;
    }
  }
  return { files, unreadable, findings };
}

/** Where Malwarebytes' window program is. */
export function malwarebytesProgram(env = process.env): string | null {
  const f = path.win32.join(env.ProgramFiles || 'C:\\Program Files', 'Malwarebytes', 'Anti-Malware', 'mbam.exe');
  return fs.existsSync(f) ? f : null;
}

/**
 * Downloads ESET Online Scanner from ESET's own server into `dir` and keeps it only when Windows says it is signed
 * by ESET. `fetcher` is Electron's network stack in the app, Node's in the checks.
 */
export async function downloadEset(dir: string, fetcher: (u: string) => Promise<{ ok: boolean; status: number; arrayBuffer(): Promise<ArrayBuffer> }>): Promise<{ file: string; signer: string }> {
  if (NEVER_FROM.test(ESET_SCANNER.url)) throw new Error('Refused');
  const res = await fetcher(ESET_SCANNER.url);
  if (!res.ok) throw new Error(`ESET's server answered ${res.status}. Open ${ESET_SCANNER.page} and download it from there.`);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.win32.join(dir, ESET_SCANNER.file);
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const sig = await signatureOf(file);
  if (!/^Valid\|/.test(sig) || !ESET_SCANNER.signer.test(sig)) {
    fs.rmSync(file, { force: true });
    throw new Error(`The download is not signed by ESET (${sig.split('|')[0] || 'no signature'}), so it was deleted and not opened.`);
  }
  return { file, signer: sig.split('|')[1] ?? '' };
}

/** macOS: XProtect's version and last update, Gatekeeper, and automatic security responses. */
export async function xprotectFacts(): Promise<{ version: string; lastUpdate: string | null; gatekeeper: boolean | null; autoSecurity: boolean | null }> {
  const plist = ['/Library/Apple/System/Library/CoreServices/XProtect.bundle/Contents/Info.plist', '/System/Library/CoreServices/XProtect.bundle/Contents/Info.plist'].find((f) => fs.existsSync(f));
  const version = plist ? (await text('/usr/bin/plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '-o', '-', plist], 10000)).trim() : '';
  let lastUpdate: string | null = null;
  try {
    const h = JSON.parse(await text('/usr/sbin/system_profiler', ['SPInstallHistoryDataType', '-json'], 120000));
    const items = (h?.SPInstallHistoryDataType ?? []).filter((i: any) => /XProtect/i.test(String(i?._name ?? '')));
    const dates = items.map((i: any) => new Date(String(i.install_date)).getTime()).filter((t: number) => Number.isFinite(t));
    if (dates.length) lastUpdate = new Date(Math.max(...dates)).toISOString();
  } catch {
    /* unknown */
  }
  const gk = await text('/usr/sbin/spctl', ['--status'], 10000);
  const auto = (await text('/usr/bin/defaults', ['read', '/Library/Preferences/com.apple.SoftwareUpdate', 'ConfigDataInstall'], 10000)).trim();
  return { version, lastUpdate, gatekeeper: /enabled/.test(gk) ? true : /disabled/.test(gk) ? false : null, autoSecurity: auto === '1' ? true : auto === '0' ? false : null };
}
