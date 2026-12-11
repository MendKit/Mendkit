import * as path from 'path';
import { CommandDef, Platform } from './types';

/**
 * Virus removal: one guided job, in the order a technician works. The steps, their order, what each runs and
 * what it may change; the job's record (what each step found, removed, quarantined or left, and why); readers for
 * Microsoft Defender's history, the offline scan's log, Malwarebytes and AdwCleaner reports, ClamAV and rkhunter
 * output, and XProtect; and the before-and-after summary for the job and customer reports.
 *
 * The rules: every step can be skipped (with a reason, which goes in the report); a step runs only after every
 * earlier chosen step has finished or been skipped; nothing runs without the preview and its question; tools are
 * set to quarantine, never to delete, where they allow it; and nothing from Kaspersky is ever used.
 */

export type VirusStepId = 'safety-net' | 'look' | 'defender' | 'offline' | 'xprotect' | 'clamav' | 'rkhunter' | 'malwarebytes' | 'adwcleaner' | 'eset' | 'remote' | 'hijack' | 'browser' | 'summary';

export interface VirusStepDef {
  id: VirusStepId;
  title: string;
  /** What it is for, in one or two sentences. */
  about: string;
  /** What runs and what it may change: shown in the preview and in the question before it runs. */
  preview: Partial<Record<Platform, string>>;
  platforms: Platform[];
  minutes: number;
  /** Ticked in the preview unless the technician unticks it. */
  defaultOn: boolean;
  /** MendKit runs it; review = MendKit scans and the technician ticks what goes; outside = the tool's own window. */
  how: 'auto' | 'review' | 'outside' | 'summary';
  restarts?: boolean;
  /** Free tools the step installs from the catalog (definitions/tools.json) when they are missing. */
  tools?: Partial<Record<Platform, string[]>>;
  /** The step's tool is free for home use only (its maker sells a licence for business use). */
  homeUseOnly?: boolean;
}

const ALL: Platform[] = ['win32', 'darwin', 'linux'];

export const VIRUS_STEPS: VirusStepDef[] = [
  {
    id: 'safety-net',
    title: 'Safety point',
    about: 'A way back before anything changes.',
    preview: { win32: 'Saves a Windows restore point. If it cannot be saved, the job waits for you to decide.', darwin: 'Saves a Time Machine local snapshot.', linux: 'Saves a Timeshift snapshot, where Timeshift is installed and set up.' },
    platforms: ALL,
    minutes: 2,
    defaultOn: true,
    how: 'auto',
  },
  {
    id: 'look',
    title: 'What is running and starting',
    about: 'A record of everything that starts with the computer, before any cleaning, with the suspicious ones marked. The summary compares it with the same list at the end.',
    preview: { win32: 'Reads the startup programs, sign-in and scheduled tasks, services and hidden WMI tasks. Changes nothing.', darwin: 'Reads launch agents and daemons and cron jobs. Changes nothing.', linux: 'Reads autostart programs, systemd units, cron jobs and /etc/ld.so.preload. Changes nothing.' },
    platforms: ALL,
    minutes: 2,
    defaultOn: true,
    how: 'auto',
  },
  {
    id: 'defender',
    title: 'Microsoft Defender: update and full scan',
    about: 'Brings Defender\'s virus definitions up to date, then scans every file. Defender quarantines what it finds, as it is set to; the step then reads its history.',
    preview: { win32: 'Runs Defender\'s definition update and a full scan (usually 30 to 90 minutes). Defender quarantines threats (its own default); quarantined items can be restored in Windows Security, Protection history.' },
    platforms: ['win32'],
    minutes: 60,
    defaultOn: true,
    how: 'auto',
  },
  {
    id: 'offline',
    title: 'Microsoft Defender offline scan',
    about: 'Scans before Windows starts, which finds malware that hides while Windows is running (rootkits). Use it when the full scan found something, or the symptoms continue.',
    preview: { win32: 'Restarts the computer straight away and scans for about 15 minutes before Windows starts. Save and close everything first. After the restart, open MendKit again: this job continues and reads the result from Defender\'s history.' },
    platforms: ['win32'],
    minutes: 20,
    defaultOn: false,
    how: 'auto',
    restarts: true,
  },
  {
    id: 'xprotect',
    title: 'XProtect and Gatekeeper',
    about: 'macOS\'s own malware protection: whether XProtect is up to date and Gatekeeper is on.',
    preview: { darwin: 'Reads XProtect\'s version and last update, Gatekeeper, and whether security responses install by themselves. Changes nothing.' },
    platforms: ['darwin'],
    minutes: 1,
    defaultOn: true,
    how: 'auto',
  },
  {
    id: 'clamav',
    title: 'ClamAV scan',
    about: 'A second opinion from the open-source ClamAV scanner on the places malware usually sits. You choose what goes to the quarantine.',
    preview: { darwin: 'Installs ClamAV with Homebrew if needed, downloads its virus definitions into MendKit\'s own folder, and scans Downloads, Desktop, Documents, the startup folders, Applications and the temporary folders. Nothing is moved until you tick it; ticked files go to MendKit\'s quarantine, and the Undo Center can put them back.', linux: 'Installs ClamAV from the distribution if needed, downloads its virus definitions into MendKit\'s own folder, and scans Downloads, Desktop, Documents, the autostart folders, /opt and the temporary folders. Nothing is moved until you tick it; ticked files go to MendKit\'s quarantine, and the Undo Center can put them back.' },
    platforms: ['darwin', 'linux'],
    minutes: 20,
    defaultOn: true,
    how: 'review',
    tools: { darwin: ['clamav'], linux: ['clamav'] },
  },
  {
    id: 'rkhunter',
    title: 'rkhunter rootkit check',
    about: 'Checks system programs and settings for signs of a rootkit. It warns often about harmless changes (a package update, a new user), so read each warning before acting.',
    preview: { linux: 'Installs rkhunter from the distribution if needed and runs its check as administrator. Changes nothing; it only reports.' },
    platforms: ['linux'],
    minutes: 5,
    defaultOn: true,
    how: 'auto',
    tools: { linux: ['rkhunter'] },
  },
  {
    id: 'malwarebytes',
    title: 'Second opinion: Malwarebytes',
    about: 'Malwarebytes finds adware and unwanted programs Defender lets through. It runs in its own window; MendKit reads its report afterwards.',
    preview: { win32: 'Installs Malwarebytes from winget if needed and opens it. Click Scan there, then Quarantine. Note: Malwarebytes installs with a trial of its paid real-time protection, which runs beside Defender until it ends; remove Malwarebytes afterwards from the Undo Center unless the owner wants to keep it.' },
    platforms: ['win32'],
    minutes: 15,
    defaultOn: true,
    how: 'outside',
    tools: { win32: ['malwarebytes'] },
    homeUseOnly: true,
  },
  {
    id: 'adwcleaner',
    title: 'Second opinion: AdwCleaner',
    about: 'AdwCleaner removes adware, toolbars and browser hijackers. MendKit runs its scan, shows what it found, and only then asks it to quarantine.',
    preview: { win32: 'Installs AdwCleaner from winget if needed and runs its scan (nothing is removed). Then, if you choose, its clean, which moves what it found into its quarantine (C:\\AdwCleaner\\Quarantine; put back from AdwCleaner\'s own Quarantine screen). Some items finish at the next restart.' },
    platforms: ['win32'],
    minutes: 5,
    defaultOn: true,
    how: 'review',
    tools: { win32: ['adwcleaner'] },
    homeUseOnly: true,
  },
  {
    id: 'eset',
    title: 'Second opinion: ESET Online Scanner',
    about: 'A third engine, from ESET\'s own website. It runs in its own window, cleans and quarantines what it finds (it never deletes), and is removed by itself when it closes.',
    preview: { win32: 'Downloads ESET Online Scanner from ESET (download.eset.com), checks it is signed by ESET, and opens it. Choose Full scan there. Type what it found into MendKit afterwards, from its results page.' },
    platforms: ['win32'],
    minutes: 45,
    defaultOn: false,
    how: 'outside',
  },
  {
    id: 'remote',
    title: 'Remote access programs',
    about: 'Programs that let someone else control the computer, as fake support callers install. You tick what goes; loose program files are quarantined.',
    preview: { win32: 'Scans for 39 remote-control programs. Removal runs each program\'s own uninstaller and quarantines loose copies, only for the ones you tick.', darwin: 'Scans for remote-control programs that are installed or running. Remove the ones you do not want with their own uninstaller.', linux: 'Scans for remote-control programs. Removal uninstalls the package and quarantines loose copies, only for the ones you tick.' },
    platforms: ALL,
    minutes: 3,
    defaultOn: true,
    how: 'review',
  },
  {
    id: 'hijack',
    title: 'Hijacked settings',
    about: 'Settings malware changes behind the scenes: hosts file, proxy, DNS, antivirus exclusions, redirected programs, shortcuts.',
    preview: { win32: 'Reads the settings. Only the ones you tick are put back, each with its old value kept for the Undo Center.', darwin: 'Reads the settings. Only the ones you tick are put back, each with its old value kept for the Undo Center.', linux: 'Reads the settings. Only the ones you tick are put back, each with its old value kept for the Undo Center.' },
    platforms: ALL,
    minutes: 2,
    defaultOn: true,
    how: 'review',
  },
  {
    id: 'browser',
    title: 'Browser cleanup',
    about: 'Unwanted extensions, sites allowed to show fake virus pop-ups, and settings forced in by adware.',
    preview: { win32: 'Reads every browser profile. Only what you tick is removed; extensions go to quarantine and the Undo Center can put them back. Close the browsers first.', darwin: 'Reads every browser profile. Only what you tick is removed; extensions go to quarantine and the Undo Center can put them back. Close the browsers first.', linux: 'Reads every browser profile. Only what you tick is removed; extensions go to quarantine and the Undo Center can put them back. Close the browsers first.' },
    platforms: ALL,
    minutes: 3,
    defaultOn: true,
    how: 'review',
  },
  {
    id: 'summary',
    title: 'Before and after',
    about: 'What was found, what was removed or quarantined, what was left and why, for the job report and the customer report.',
    preview: { win32: 'Reads the startup list again and compares it with the start. Writes the summary to Reports.', darwin: 'Reads the startup list again and compares it with the start. Writes the summary to Reports.', linux: 'Reads the startup list again and compares it with the start. Writes the summary to Reports.' },
    platforms: ALL,
    minutes: 2,
    defaultOn: true,
    how: 'summary',
  },
];

/** The steps for one system, in the order they run. */
export function virusPlan(p: Platform): VirusStepDef[] {
  return VIRUS_STEPS.filter((s) => s.platforms.includes(p));
}

// ---------------------------------------------------------------------------------------------------------
// The job's record
// ---------------------------------------------------------------------------------------------------------

export type Outcome = 'quarantined' | 'removed' | 'cleaned' | 'blocked' | 'left' | 'failed' | 'reported';

export interface Finding {
  source: string;
  name: string;
  where: string;
  outcome: Outcome;
  /** Why it was left, or what happened to it, in plain words. */
  why?: string;
  severity?: string;
}

export type StepState = 'pending' | 'running' | 'waiting' | 'done' | 'skipped' | 'failed';

export interface StepRecord {
  state: StepState;
  at?: string;
  skipReason?: string;
  found: Finding[];
  notes: string[];
}

export interface LookItem {
  kind: string;
  name: string;
  command: string;
  /** Why it looks suspicious, or empty. */
  suspicious: string;
}

export interface VirusJob {
  id: string;
  started: string;
  platform: Platform;
  /** The steps ticked in the preview, in plan order. */
  chosen: VirusStepId[];
  steps: Partial<Record<VirusStepId, StepRecord>>;
  offline?: { startedAt: string; read?: boolean };
  before?: LookItem[];
  after?: LookItem[];
  finished?: string;
  summaryLog?: string;
}

export function newJob(p: Platform, chosen: string[], now = new Date()): VirusJob {
  const plan = virusPlan(p);
  const want = new Set(chosen);
  // The summary always comes last; the rest are as ticked.
  const ids = plan.filter((s) => want.has(s.id) || s.id === 'summary').map((s) => s.id);
  if (ids.length < 2) throw new Error('Tick at least one step besides the summary.');
  const steps: VirusJob['steps'] = {};
  for (const id of ids) steps[id] = { state: 'pending', found: [], notes: [] };
  return { id: now.toISOString().replace(/[:.]/g, '-'), started: now.toISOString(), platform: p, chosen: ids, steps };
}

const finished = (s?: StepRecord) => !!s && (s.state === 'done' || s.state === 'skipped' || s.state === 'failed');

/** The next step to do, in order: the first chosen step not finished or skipped. */
export function nextStep(job: VirusJob): VirusStepId | null {
  return job.chosen.find((id) => !finished(job.steps[id])) ?? null;
}

/** Why a step cannot run yet: an earlier chosen step is not finished or skipped, or it was not chosen. */
export function runRefusal(job: VirusJob, id: VirusStepId): string | null {
  const at = job.chosen.indexOf(id);
  if (at < 0) return 'That step was not ticked in the preview for this job.';
  if (job.finished) return 'This job is finished. Start a new one to run more steps.';
  if (job.offline && !job.offline.read && id !== 'offline') return 'The offline scan was started: read its result first (Read the offline scan result).';
  const before = job.chosen.slice(0, at).find((x) => !finished(job.steps[x]));
  if (before) return `Finish or skip "${virusPlan(job.platform).find((s) => s.id === before)!.title}" first: the steps run in order.`;
  return null;
}

/** Skips a step, with the technician's reason (which goes into the report). The summary cannot be skipped. */
export function skipStep(job: VirusJob, id: VirusStepId, reason: string, now = new Date()): VirusJob {
  if (id === 'summary') throw new Error('The summary is what goes into the reports, so it is never skipped.');
  const r = String(reason ?? '').trim();
  if (r.length < 3) throw new Error('Say briefly why this step is skipped; it goes into the report.');
  const refusal = runRefusal(job, id);
  if (refusal && !/offline scan was started/.test(refusal)) throw new Error(refusal);
  return { ...job, steps: { ...job.steps, [id]: { ...(job.steps[id] ?? { found: [], notes: [] }), state: 'skipped', skipReason: r.slice(0, 300), at: now.toISOString() } } };
}

export function recordStep(job: VirusJob, id: VirusStepId, patch: Partial<StepRecord>, now = new Date()): VirusJob {
  const cur = job.steps[id] ?? { state: 'pending' as StepState, found: [], notes: [] };
  return { ...job, steps: { ...job.steps, [id]: { ...cur, ...patch, found: patch.found ?? cur.found, notes: patch.notes ?? cur.notes, at: now.toISOString() } } };
}

// ---------------------------------------------------------------------------------------------------------
// What is running and starting: the suspicious ones
// ---------------------------------------------------------------------------------------------------------

/** Plain reasons an autostart entry looks like malware, or empty. Heuristics only: a technician decides. */
export function suspiciousReason(command: string, extra: { signed?: boolean | null; missing?: boolean; publisher?: string } = {}): string {
  const c = command.toLowerCase();
  if (/powershell(\.exe)?\b[^|]*\s-(e|en|enc|encodedcommand)\s/.test(c) || /frombase64string|downloadstring|invoke-expression|\biex\b|net\.webclient|invoke-webrequest.*\|\s*iex/.test(c)) return 'runs a hidden or downloaded PowerShell script';
  if (/\bmshta(\.exe)?\b|javascript:|vbscript:/.test(c)) return 'runs a script through mshta or a script link';
  if (/\b(wscript|cscript)(\.exe)?\b.*\.(js|jse|vbs|vbe|wsf)\b/.test(c)) return 'runs a script file at start';
  if (/\bregsvr32(\.exe)?\b.*\/i:\s*https?:/.test(c) || /\brundll32(\.exe)?\b.*(appdata|\\temp\\|\\users\\public\\|javascript)/.test(c)) return 'loads code through rundll32 or regsvr32 from an unusual place';
  if (/(curl|wget)\b[^|;]*\|\s*(ba|z|da)?sh\b|base64\s+(-d|--decode)|\/dev\/shm\/|\bnohup\b.*\/tmp\//.test(c)) return 'downloads or decodes something and runs it';
  if (/\\appdata\\local\\temp\\|\\windows\\temp\\|\\users\\public\\|^"?[a-z]:\\programdata\\[^\\]+\.(exe|dll|scr|bat|cmd|vbs|js)\b|\/tmp\/|\/var\/tmp\//.test(c)) return 'runs from a temporary or shared folder';
  if (/\\appdata\\(roaming|local)\\[a-z0-9]{8,}\\[a-z0-9]{6,}\.exe/.test(c) && !/\\(microsoft|google|mozilla|discord|spotify|zoom|slack|teams|whatsapp|dropbox)/.test(c)) return 'runs a randomly named program from AppData';
  if (/\/\.[a-z0-9_-]+\/[^ ]+/.test(c) && !/\/\.(local|config|cargo|nvm|npm|rbenv|pyenv|vscode|deno|bun|sdkman)\//.test(c)) return 'runs a program from a hidden folder';
  if (/\.(scr|pif)\b/.test(c)) return 'runs a screen saver or PIF file at start';
  if (extra.missing) return 'points at a file that is no longer there (left behind by something removed)';
  if (extra.signed === false && /\\appdata\\|\\programdata\\/.test(c)) return 'unsigned program in AppData or ProgramData';
  return '';
}

/** Compares the two startup lists: what went, what is new, and what suspicious entries are still there. */
export function compareLook(before: LookItem[], after: LookItem[]): { gone: LookItem[]; added: LookItem[]; stillSuspicious: LookItem[] } {
  const key = (i: LookItem) => `${i.kind}|${i.name}|${i.command}`.toLowerCase();
  const a = new Set(after.map(key));
  const b = new Set(before.map(key));
  return { gone: before.filter((i) => !a.has(key(i))), added: after.filter((i) => !b.has(key(i))), stillSuspicious: after.filter((i) => i.suspicious) };
}

// ---------------------------------------------------------------------------------------------------------
// Microsoft Defender
// ---------------------------------------------------------------------------------------------------------

/** Defender's full scan. Quarantine is Defender's own default action for threats; MendKit does not change it. */
export const DEFENDER_FULL: CommandDef = {
  id: 'virus-defender-full',
  name: 'Microsoft Defender full scan',
  description: 'Scans every file on the computer with Microsoft Defender.',
  exec: '%ProgramFiles%\\Windows Defender\\MpCmdRun.exe',
  args: ['-Scan', '-ScanType', '2'],
  admin: true,
  heavy: true,
  typicalMinutes: 60,
  timeoutMinutes: 480,
  okExitCodes: [0, 2],
  safety: { level: 'routine' },
  friendly: {
    title: 'Microsoft Defender full scan',
    ok: 'The full scan finished. Its findings are read from Defender\'s history in the next step.',
    problem: 'The full scan did not finish. Open Windows Security, Virus & threat protection, to see why.',
    notes: [{ pattern: '800106ba|0x800106BA', level: 'attention', message: 'Microsoft Defender is turned off, usually because another antivirus is installed. Run a full scan from that antivirus\'s own window instead, and record what it found.' }],
  },
};

/** Defender's history since the job started (or the offline scan started). Read-only. */
export function defenderHistoryScript(sinceIso: string): string {
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(sinceIso)) throw new Error('Bad time');
  return `$ErrorActionPreference = 'SilentlyContinue'
$since = [datetime]::Parse('${sinceIso}', $null, [Globalization.DateTimeStyles]::RoundtripKind)
$d = @(Get-MpThreatDetection | Where-Object { $_.InitialDetectionTime -ge $since -or $_.LastThreatStatusChangeTime -ge $since -or $_.RemediationTime -ge $since })
$t = @(Get-MpThreat)
$s = Get-MpComputerStatus
@{ detections = @($d | ForEach-Object { @{ id = [string]$_.ThreatID; time = $(if ($_.InitialDetectionTime) { $_.InitialDetectionTime.ToUniversalTime().ToString('o') } else { '' }); status = [int]$_.ThreatStatusID; action = [int]$_.CleaningActionID; success = [bool]$_.ActionSuccess; resources = @($_.Resources | ForEach-Object { [string]$_ }); process = [string]$_.ProcessName } }); threats = @($t | ForEach-Object { @{ id = [string]$_.ThreatID; name = [string]$_.ThreatName; severity = [int]$_.SeverityID; active = [bool]$_.IsActive; executed = [bool]$_.DidThreatExecute } }); enabled = [bool]$s.AntivirusEnabled; realtime = [bool]$s.RealTimeProtectionEnabled; signatures = [string]$s.AntivirusSignatureVersion; signatureAge = [int]$s.AntivirusSignatureAge } | ConvertTo-Json -Depth 5 -Compress`;
}

const SEVERITY: Record<number, string> = { 0: 'unknown', 1: 'low', 2: 'moderate', 4: 'high', 5: 'severe' };
/** ThreatStatusID in MSFT_MpThreatDetection. */
const DEFENDER_STATUS: Record<number, Outcome> = { 0: 'reported', 1: 'left', 2: 'cleaned', 3: 'quarantined', 4: 'removed', 5: 'left', 6: 'blocked', 102: 'failed', 103: 'failed', 104: 'failed', 105: 'failed', 106: 'failed', 107: 'failed' };

/** "file:_C:\x\eicar.com" as "C:\x\eicar.com"; "regkey:_HKLM\..." as "registry: HKLM\..."; processes and containers named. */
export function defenderResource(r: string): string {
  const m = /^(\w+):_(.*)$/.exec(r.trim());
  if (!m) return r.trim();
  const kind = m[1].toLowerCase();
  return kind === 'file' || kind === 'containerfile' ? m[2] : kind === 'regkey' || kind === 'regkeyvalue' ? `registry: ${m[2]}` : kind === 'process' ? `running program (${m[2]})` : kind === 'webfile' ? `download: ${m[2].split('|')[0]}` : `${kind}: ${m[2]}`;
}

/** Defender's history as findings: what it found since `since`, and what happened to each. */
export function parseDefenderHistory(raw: any, source = 'Microsoft Defender'): { findings: Finding[]; enabled: boolean | null; active: string[] } {
  const arr = (x: unknown): any[] => (Array.isArray(x) ? x : x === null || x === undefined ? [] : typeof x === 'object' && Array.isArray((x as any).value) ? (x as any).value : [x]);
  const threats = new Map(arr(raw?.threats).map((t) => [String(t.id), t]));
  const findings: Finding[] = [];
  const seen = new Set<string>();
  for (const d of arr(raw?.detections)) {
    const t = threats.get(String(d.id));
    const name = String(t?.name ?? `Threat ${d.id}`);
    const status = Number(d.status);
    let outcome: Outcome = DEFENDER_STATUS[status] ?? 'reported';
    if (outcome !== 'failed' && d.success === false && [1, 0].includes(status)) outcome = 'failed';
    const where = arr(d.resources).map((r) => defenderResource(String(r))).filter(Boolean).slice(0, 4).join('; ');
    const key = `${name}|${where}|${outcome}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const why = outcome === 'left' ? (status === 5 ? 'Allowed: someone told Defender to allow it. Check it is something the owner chose (Windows Security, Protection history).' : 'Defender found it but has not acted yet. Open Windows Security, Protection history, and choose Remove or Quarantine.') : outcome === 'failed' ? 'Defender could not finish dealing with it. Restart and run the offline scan, or remove it with the second-opinion tools.' : undefined;
    findings.push({ source, name, where, outcome, why, severity: SEVERITY[Number(t?.severity)] ?? undefined });
  }
  const active = arr(raw?.threats).filter((t) => t.active).map((t) => String(t.name));
  return { findings, enabled: raw && typeof raw.enabled === 'boolean' ? raw.enabled : null, active };
}

export const OFFLINE_SCAN: CommandDef = {
  id: 'virus-offline-scan',
  name: 'Start the Microsoft Defender offline scan',
  description: 'Restarts the computer into Microsoft Defender\'s offline scan.',
  exec: 'powershell.exe',
  args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', "$ProgressPreference='SilentlyContinue'; Start-MpWDOScan -ErrorAction Stop; 'OFFLINE_SCAN_STARTED'"],
  admin: true,
  typicalMinutes: 1,
  friendly: {
    title: 'Microsoft Defender offline scan',
    ok: 'The offline scan is starting: the computer restarts now and scans for about 15 minutes. Afterwards, open MendKit and continue the virus removal job.',
    problem: 'The offline scan could not be started. Microsoft Defender may be turned off by another antivirus; use that antivirus\'s own boot-time scan instead.',
  },
};

/** The offline scan's own log (C:\Windows\Microsoft Antimalware\Support\msssWrapper.log): did it finish? */
export function parseOfflineLog(text: string): { ran: boolean; ok: boolean; code: string } {
  const lines = [...text.matchAll(/Offline scan completed with (0x[0-9a-f]{8})/gi)];
  const last = lines[lines.length - 1];
  if (!last) return { ran: /offline scan/i.test(text), ok: false, code: '' };
  return { ran: true, ok: /^0x0{8}$/i.test(last[1]), code: last[1] };
}

// ---------------------------------------------------------------------------------------------------------
// AdwCleaner and Malwarebytes
// ---------------------------------------------------------------------------------------------------------

/**
 * AdwCleaner's command line (Malwarebytes' documentation): /eula accepts the licence, /scan only lists, /clean
 * quarantines, /noreboot never restarts by itself. /preinstalled is never passed: software that came with the
 * computer is the owner's to decide on.
 */
export function adwcleanerArgs(mode: 'scan' | 'clean'): string[] {
  return mode === 'scan' ? ['/eula', '/scan', '/noreboot'] : ['/eula', '/clean', '/noreboot'];
}

/** Where winget puts AdwCleaner (a portable program): the command link, then the package folders. */
export function adwcleanerCandidates(env: Record<string, string | undefined>): string[] {
  const local = env.LOCALAPPDATA ?? '';
  const pf = env.ProgramFiles ?? 'C:\\Program Files';
  return [path.win32.join(local, 'Microsoft', 'WinGet', 'Links', 'adwcleaner.exe'), path.win32.join(pf, 'WinGet', 'Links', 'adwcleaner.exe'), path.win32.join(local, 'Microsoft', 'WinGet', 'Packages'), path.win32.join(pf, 'WinGet', 'Packages')];
}

/**
 * An AdwCleaner log (C:\AdwCleaner\Logs\AdwCleaner[S00].txt for a scan, [C00] for a clean). Sections look like
 * "***** [ Folders ] *****", then one line per item: the detection name (scan) or what was done (clean), then the
 * item, separated by several spaces.
 */
export function parseAdwLog(text: string): { mode: 'scan' | 'clean' | 'unknown'; findings: Finding[]; failed: number; rebootNeeded: boolean } {
  const mode = /#\s*Mode:\s*Clean/i.test(text) ? 'clean' : /#\s*Mode:\s*Scan/i.test(text) ? 'scan' : 'unknown';
  const failed = Number(/#\s*Failed:\s*(\d+)/i.exec(text)?.[1] ?? 0);
  const findings: Finding[] = [];
  let section = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const sec = /^\*{3,}\s*\[\s*(.+?)\s*\]\s*\*{3,}$/.exec(line);
    if (sec) {
      section = sec[1];
      continue;
    }
    if (!section || !line || /^No (malicious|preinstalled)/i.test(line) || /^#|^\*+$|^\[\+\]|^AdwCleaner\[/i.test(line) || /EOF/.test(line)) continue;
    const parts = line.split(/\s{2,}|\t+/);
    if (parts.length < 2) continue;
    const [label, ...rest] = parts;
    const where = rest.join(' ').trim();
    const action = label.toLowerCase();
    let outcome: Outcome = mode === 'scan' ? 'left' : 'quarantined';
    let name = mode === 'scan' ? label : section;
    if (mode !== 'scan') {
      if (/not\s+(deleted|quarantined|removed)|failed/.test(action)) outcome = 'failed';
      else if (/deleted|quarantined|removed|cleaned|repaired|restored/.test(action)) outcome = 'quarantined';
      else name = label;
    }
    findings.push({ source: 'AdwCleaner', name, where: where.slice(0, 300), outcome, why: outcome === 'left' ? 'Found by the scan; quarantine it with "Quarantine what AdwCleaner found".' : outcome === 'failed' ? 'AdwCleaner could not move it. Restart the computer and run AdwCleaner again.' : undefined });
  }
  return { mode, findings, failed, rebootNeeded: /reboot|restart/i.test(text) && /required|needed|pending/i.test(text) };
}

/**
 * A Malwarebytes scan report (C:\ProgramData\Malwarebytes\MBAMService\ScanResults\*.json). The layout has changed
 * between versions and some are encrypted, so this looks for any object naming a threat, with a path and what was
 * done; an unreadable report says so instead of guessing.
 */
export function parseMbamReport(text: string): { readable: boolean; findings: Finding[]; when: string } {
  let j: any;
  try {
    j = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { readable: false, findings: [], when: '' };
  }
  const findings: Finding[] = [];
  const when = String(j?.dateTime ?? j?.scanStartTime ?? j?.startTime ?? '');
  const seen = new Set<string>();
  const nameOf = (o: any) => o?.threatName ?? o?.threat_name ?? o?.detectionName ?? (o?.type && o?.name && /threat|malware|pup|pum|adware|trojan/i.test(String(o?.name)) ? o.name : undefined);
  const visit = (o: any, inherited: { name?: string; action?: string }, depth: number) => {
    if (!o || typeof o !== 'object' || depth > 8) return;
    if (Array.isArray(o)) return o.forEach((x) => visit(x, inherited, depth + 1));
    const name = nameOf(o) ?? inherited.name;
    const action = String(o.action ?? o.actionTaken ?? o.status ?? o.remediationStatus ?? inherited.action ?? '');
    const where = String(o.path ?? o.objectPath ?? o.filePath ?? o.location ?? o.key ?? o.objectName ?? '');
    if (name && where) {
      const key = `${name}|${where}`;
      if (!seen.has(key)) {
        seen.add(key);
        const a = action.toLowerCase();
        const outcome: Outcome = /quarantin/.test(a) ? 'quarantined' : /delet|remov/.test(a) ? 'removed' : /fail|error/.test(a) ? 'failed' : /ignor|exclu|allow|none|detected|found/.test(a) || !a ? 'left' : 'reported';
        findings.push({ source: 'Malwarebytes', name: String(name), where: where.slice(0, 300), outcome, why: outcome === 'left' ? 'Found but not quarantined in Malwarebytes. Quarantine it there, or check it is something the owner wants.' : undefined });
      }
    }
    for (const v of Object.values(o)) if (v && typeof v === 'object') visit(v, { name, action: action || inherited.action }, depth + 1);
  };
  visit(j, {}, 0);
  return { readable: true, findings, when };
}

/** ESET Online Scanner: from ESET's own download server, checked for ESET's signature before it is opened. */
export const ESET_SCANNER = { url: 'https://download.eset.com/com/eset/tools/online_scanner/latest/esetonlinescanner.exe', page: 'https://www.eset.com/int/home/online-scanner/', signer: /\bESET,? spol\. s r\.o\./i, file: 'esetonlinescanner.exe' };

/** Makers MendKit never downloads or runs anything from (the owner's rule). */
export const NEVER_FROM = /kaspersky|kaspersky\.com|kaspersky lab/i;

// ---------------------------------------------------------------------------------------------------------
// macOS and Linux
// ---------------------------------------------------------------------------------------------------------

/** freshclam's settings for MendKit's own definitions folder, so the system's ClamAV setup is never touched. */
export function freshclamConfig(dbDir: string): string {
  return [`DatabaseDirectory ${dbDir}`, 'DatabaseMirror database.clamav.net', 'ConnectTimeout 30', 'ReceiveTimeout 120', ''].join('\n');
}

/** The folders ClamAV scans: where downloads and startup programs sit, not the whole drive. */
export function clamTargets(p: Platform, home: string, exists: (x: string) => boolean): string[] {
  const own = ['Downloads', 'Desktop', 'Documents'].map((d) => path.posix.join(home, d));
  const more = p === 'darwin' ? [path.posix.join(home, 'Library/LaunchAgents'), '/Library/LaunchAgents', '/Library/LaunchDaemons', '/Applications', '/tmp', '/private/var/tmp'] : [path.posix.join(home, '.config/autostart'), path.posix.join(home, '.local/bin'), '/etc/xdg/autostart', '/opt', '/tmp', '/var/tmp', '/dev/shm'];
  return [...own, ...more].filter(exists);
}

export function clamscanArgs(dbDir: string, targets: string[]): string[] {
  return [`--database=${dbDir}`, '--recursive', '--infected', '--max-filesize=200M', '--max-scansize=400M', '--exclude-dir=/Library/Caches', '--exclude-dir=\\.Trash', ...targets];
}

/** clamscan's output: one "path: Name FOUND" line per detection, then its summary. */
export function parseClamscan(text: string): { findings: Finding[]; scanned: number | null; infected: number | null; errors: number } {
  const findings: Finding[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^(.+?):\s+(\S+)\s+FOUND$/.exec(line.trim());
    if (m) findings.push({ source: 'ClamAV', name: m[2], where: m[1], outcome: 'left', why: 'Found by the scan. Tick it to move it to the quarantine.' });
  }
  const num = (k: string) => {
    const v = new RegExp(`^${k}:\\s*(\\d+)`, 'mi').exec(text)?.[1];
    return v === undefined ? null : Number(v);
  };
  const errors = (text.match(/^.+: (Access denied|Can't open file|lstat\(\) failed).*$/gim) ?? []).length;
  return { findings, scanned: num('Scanned files'), infected: num('Infected files'), errors };
}

/** rkhunter's check. --rwo prints only the warnings; exit code 1 means there were some. */
export const RKHUNTER_ARGS = ['--check', '--sk', '--nocolors', '--rwo'];

export function parseRkhunter(text: string): { warnings: string[] } {
  const out: string[] = [];
  let cur = '';
  for (const line of text.split(/\r?\n/)) {
    if (/^Warning:/.test(line)) {
      if (cur) out.push(cur);
      cur = line.replace(/^Warning:\s*/, '').trim();
    } else if (cur && /^\s{2,}\S/.test(line)) cur += ` ${line.trim()}`;
    else if (cur) {
      out.push(cur);
      cur = '';
    }
  }
  if (cur) out.push(cur);
  return { warnings: out };
}

/** rkhunter warnings that are usually harmless, with what to check. */
export function rkhunterAdvice(w: string): string {
  if (/file properties have changed|properties have changed/i.test(w)) return 'Usually a system update changed the program; run "sudo rkhunter --propupd" after checking the package manager updated it.';
  if (/hidden (file|directory) found/i.test(w)) return 'Often a normal hidden file (/etc/.updated, /dev/.udev); check what it is before acting.';
  if (/SSH.*root.*access|PermitRootLogin/i.test(w)) return 'SSH lets root sign in. Turn it off in /etc/ssh/sshd_config unless it is needed.';
  if (/script replacement/i.test(w)) return 'A system command is a script; on many distributions this is normal (egrep, fgrep, ldd, which).';
  return 'Check this before acting: rkhunter reports changes, not proof of an infection.';
}

/** XProtect version, last update, Gatekeeper and automatic security responses. */
export function xprotectVerdict(f: { version: string; lastUpdate: string | null; gatekeeper: boolean | null; autoSecurity: boolean | null }, now = new Date()): Finding[] {
  const out: Finding[] = [];
  const age = f.lastUpdate ? Math.floor((now.getTime() - new Date(f.lastUpdate).getTime()) / 86400000) : null;
  if (age !== null && age > 45) out.push({ source: 'XProtect', name: 'XProtect is out of date', where: `version ${f.version || 'unknown'}, updated ${age} days ago`, outcome: 'left', why: 'Open System Settings, General, Software Update, Automatic Updates, and turn on "Install Security Responses and system files".' });
  if (f.gatekeeper === false) out.push({ source: 'Gatekeeper', name: 'Gatekeeper is turned off', where: 'spctl --status', outcome: 'left', why: 'Any app can open without a check. Turn it on with "sudo spctl --master-enable", unless the owner turned it off on purpose.' });
  if (f.autoSecurity === false) out.push({ source: 'XProtect', name: 'Security responses do not install by themselves', where: 'Software Update settings', outcome: 'left', why: 'Turn on "Install Security Responses and system files" in Software Update, Automatic Updates.' });
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// The before-and-after summary
// ---------------------------------------------------------------------------------------------------------

export interface SummaryLine {
  id: string;
  title: string;
  level: 'good' | 'info' | 'attention' | 'problem';
  message: string;
  detail: string[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const itemText = (f: Finding) => `${f.name}${f.where && f.where !== f.name ? ` (${f.where})` : ''}`;

/**
 * The summary for the job report and the customer report: what was found, what was removed or quarantined, what was
 * left and why (including steps skipped, with the technician's reason), and the startup list before and after.
 * Every line's id starts with "record-", so the job report always includes it.
 */
export function virusSummary(job: VirusJob): SummaryLine[] {
  const plan = virusPlan(job.platform);
  const title = (id: VirusStepId) => plan.find((s) => s.id === id)?.title ?? id;
  const all = job.chosen.flatMap((id) => job.steps[id]?.found ?? []);
  const gone = all.filter((f) => ['quarantined', 'removed', 'cleaned', 'blocked'].includes(f.outcome));
  const left = all.filter((f) => ['left', 'failed', 'reported'].includes(f.outcome));
  const skipped = job.chosen.filter((id) => job.steps[id]?.state === 'skipped');
  const failedSteps = job.chosen.filter((id) => job.steps[id]?.state === 'failed');
  const out: SummaryLine[] = [];
  const before = job.before ?? [];
  const sus = before.filter((i) => i.suspicious);
  out.push({ id: 'record-virus-before', title: 'Before cleaning', level: 'info', message: job.before ? `${plural(before.length, 'program')} set to start with the computer, ${sus.length ? `${sus.length} of them suspicious: ${sus.slice(0, 6).map((i) => `${i.name} (${i.suspicious})`).join('; ')}${sus.length > 6 ? '; and more' : ''}` : 'none of them suspicious'}.` : 'The startup list was not read at the start (the step was skipped).', detail: before.map((i) => `${i.kind}: ${i.name} -> ${i.command}${i.suspicious ? `  [${i.suspicious}]` : ''}`) });
  const sources = [...new Set(all.map((f) => f.source))];
  out.push({ id: 'record-virus-found', title: 'What was found', level: all.length ? 'attention' : 'good', message: all.length ? `${plural(all.length, 'item')} found: ${sources.map((s) => `${s} ${all.filter((f) => f.source === s).length}`).join(', ')}.` : 'No scan found malware or unwanted programs.', detail: all.map((f) => `${f.source}: ${itemText(f)} -> ${f.outcome}${f.severity ? ` (${f.severity})` : ''}`) });
  if (gone.length) out.push({ id: 'record-virus-removed', title: 'Removed or quarantined', level: 'good', message: `${plural(gone.length, 'item')}: ${gone.slice(0, 10).map((f) => `${itemText(f)}, ${f.outcome} by ${f.source}`).join('; ')}${gone.length > 10 ? `; and ${gone.length - 10} more (the log lists them all)` : ''}. Quarantined items can be restored from the tool that quarantined them, or MendKit's Undo Center.`, detail: gone.map((f) => `${f.outcome}: ${itemText(f)} [${f.source}]`) });
  const leftWords = [...left.map((f) => `${itemText(f)} (${f.source}): ${f.why ?? 'left as it was'}`), ...skipped.map((id) => `${title(id)} was skipped: ${job.steps[id]?.skipReason}`), ...failedSteps.map((id) => `${title(id)} did not finish: ${(job.steps[id]?.notes ?? []).slice(-1)[0] ?? 'see the log'}`)];
  out.push({ id: 'record-virus-left', title: 'Left, and why', level: left.some((f) => f.outcome === 'failed') || failedSteps.length ? 'problem' : leftWords.length ? 'attention' : 'good', message: leftWords.length ? leftWords.slice(0, 8).join(' ') + (leftWords.length > 8 ? ` And ${leftWords.length - 8} more (the log lists them all).` : '') : 'Nothing was left: every step ran and everything found was dealt with.', detail: leftWords });
  if (job.before && job.after) {
    const c = compareLook(job.before, job.after);
    out.push({ id: 'record-virus-after', title: 'After cleaning', level: c.stillSuspicious.length ? 'attention' : 'good', message: `${plural(job.after.length, 'program')} now start with the computer (${job.before.length} before). ${c.gone.length ? `${plural(c.gone.length, 'entry', 'entries')} went: ${c.gone.slice(0, 6).map((i) => i.name).join(', ')}${c.gone.length > 6 ? ', and more' : ''}.` : 'None went.'}${c.added.length ? ` ${plural(c.added.length, 'entry', 'entries')} appeared: ${c.added.slice(0, 4).map((i) => i.name).join(', ')}.` : ''}${c.stillSuspicious.length ? ` Still suspicious: ${c.stillSuspicious.slice(0, 5).map((i) => i.name).join(', ')}. Check each with the owner and turn it off in Startup items if nobody knows it.` : ''}`, detail: c.stillSuspicious.map((i) => `still suspicious: ${i.name} -> ${i.command}`) });
  }
  if (all.length) out.push({ id: 'record-virus-advice', title: 'What the owner should do now', level: 'info', message: 'From another device that is known to be clean, change the passwords of the email account and of any bank or shop used on this computer, and turn on two-step verification. If anyone was given remote access or card details, call the bank.', detail: [] });
  return out;
}
