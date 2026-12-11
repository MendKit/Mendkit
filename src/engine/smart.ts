/**
 * Drive health from each drive's own record (SMART), and which jobs are too heavy for a drive that is failing.
 *
 * A failing drive can die during a long job. A disk check that repairs, a defragment, a full scan or a backup
 * that reads every file (and reads it again to check it) can be the last thing it does, and a repair can make
 * what is left harder to recover. So before such a job on a failing drive, MendKit says so and offers to copy
 * the whole drive to an image first (ddrescue), and to work from the image afterwards.
 *
 * Kept free of Electron so the parsing and the rules can be tested with sample output.
 */

export interface DiskHealth {
  /** Windows disk number, /dev/sda, disk0. */
  id: string;
  name: string;
  serial: string;
  /** The drive reports that it is failing, or it has sectors it can no longer read. */
  failing: boolean;
  /** Worn or with early signs (reallocated sectors, media errors): back up soon. */
  warning: boolean;
  /** Each finding in plain words. */
  reasons: string[];
  /** Where the verdict came from. */
  source: 'smartctl' | 'windows' | 'diskutil';
}

const num = (v: unknown): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};

/**
 * One drive from `smartctl -j -a <device>` (smartmontools 7 or later). Returns null when the text is not
 * smartctl's JSON or the drive gave no health data (a USB adapter that does not pass it on, for example).
 */
export function fromSmartctlJson(text: string, id?: string): DiskHealth | null {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (!j || typeof j !== 'object') return null;
  const hasData = j.smart_status || j.ata_smart_attributes || j.nvme_smart_health_information_log;
  if (!hasData) return null;
  const reasons: string[] = [];
  let failing = false;
  let warning = false;
  if (j.smart_status && j.smart_status.passed === false) {
    failing = true;
    reasons.push('The drive reports that it is failing (its own health check did not pass).');
  }
  const attrs: any[] = Array.isArray(j.ata_smart_attributes?.table) ? j.ata_smart_attributes.table : [];
  const raw = (aid: number) => {
    const a = attrs.find((x) => Number(x?.id) === aid);
    // Some drives pack extra counters into the high bytes of the raw value; the low 32 bits are the count.
    return a ? num(a.raw?.value) % 2 ** 32 : 0;
  };
  for (const a of attrs) {
    if (String(a?.when_failed ?? '') === 'now') {
      failing = true;
      reasons.push(`"${a.name}" is past the limit the maker set for a healthy drive.`);
    }
  }
  const pending = raw(197);
  const offline = raw(198);
  const realloc = raw(5);
  const reported = raw(187);
  if (pending > 0) {
    failing = true;
    reasons.push(`${pending} sector${pending === 1 ? '' : 's'} could not be read and are waiting to be replaced (current pending sectors).`);
  }
  if (offline > 0) {
    failing = true;
    reasons.push(`${offline} sector${offline === 1 ? '' : 's'} could not be read in the drive's own background scan (offline uncorrectable).`);
  }
  if (realloc > 100) {
    failing = true;
    reasons.push(`${realloc} sectors have already been replaced with spares (reallocated). The drive is wearing out fast.`);
  } else if (realloc > 0) {
    warning = true;
    reasons.push(`${realloc} sector${realloc === 1 ? ' has' : 's have'} been replaced with spares (reallocated). Watch it and keep a backup.`);
  }
  if (reported > 0) {
    warning = true;
    reasons.push(`${reported} read error${reported === 1 ? '' : 's'} the drive could not correct (reported uncorrectable).`);
  }
  const nv = j.nvme_smart_health_information_log;
  if (nv && typeof nv === 'object') {
    if (num(nv.critical_warning) !== 0) {
      failing = true;
      reasons.push('The drive has raised a critical warning (NVMe critical warning).');
    }
    if (nv.available_spare !== undefined && nv.available_spare_threshold !== undefined && num(nv.available_spare) < num(nv.available_spare_threshold)) {
      failing = true;
      reasons.push(`Spare space is down to ${num(nv.available_spare)}%, below the maker's limit of ${num(nv.available_spare_threshold)}%.`);
    }
    if (num(nv.media_errors) > 0) {
      warning = true;
      reasons.push(`${num(nv.media_errors)} media error${num(nv.media_errors) === 1 ? '' : 's'} recorded (data the drive could not read back).`);
    }
    if (num(nv.percentage_used) >= 100) {
      warning = true;
      reasons.push(`The drive has used ${num(nv.percentage_used)}% of its rated life.`);
    }
  }
  return {
    id: String(id ?? j.device?.name ?? ''),
    name: String(j.model_name ?? j.model_family ?? 'Drive').trim(),
    serial: String(j.serial_number ?? '').trim(),
    failing,
    warning: warning && !failing,
    reasons,
    source: 'smartctl',
  };
}

/**
 * Windows: Get-PhysicalDisk joined with Get-StorageReliabilityCounter, as written by MendKit's script:
 * [{ number, name, serial, health: 'Healthy'|'Warning'|'Unhealthy', status, readErrorsUncorrected, wear }].
 */
export function fromWindowsDisks(text: string): DiskHealth[] {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  const list = Array.isArray(j) ? j : j ? [j] : [];
  return list
    .filter((d: any) => d && d.number !== undefined && d.number !== null && d.number !== '')
    .map((d: any): DiskHealth => {
      const reasons: string[] = [];
      const h = String(d.health ?? '');
      const status = String(d.status ?? '');
      let failing = /unhealthy/i.test(h) || /predictive failure|lost communication/i.test(status);
      let warning = /warning/i.test(h);
      if (failing) reasons.push(`Windows reports the drive as ${h || 'failing'}${status && !/^ok$/i.test(status) ? ` (${status})` : ''}.`);
      else if (warning) reasons.push(`Windows reports a warning for the drive${status && !/^ok$/i.test(status) ? ` (${status})` : ''}.`);
      const uncorrected = num(d.readErrorsUncorrected);
      if (uncorrected > 0) {
        failing = true;
        reasons.push(`${uncorrected} read error${uncorrected === 1 ? '' : 's'} the drive could not correct.`);
      }
      if (num(d.wear) >= 100) {
        warning = true;
        reasons.push(`The drive has used ${num(d.wear)}% of its rated life.`);
      }
      return { id: String(d.number), name: String(d.name ?? 'Drive').trim(), serial: String(d.serial ?? '').trim(), failing, warning: warning && !failing, reasons, source: 'windows' };
    });
}

/** macOS: `diskutil info diskN`. Only "Failing" counts; "Not Supported" (USB drives) says nothing. */
export function fromDiskutilInfo(text: string, id: string): DiskHealth | null {
  const m = /SMART Status:\s*(.+)/.exec(text);
  if (!m) return null;
  const v = m[1].trim();
  if (/not supported/i.test(v)) return null;
  const name = /Device \/ Media Name:\s*(.+)/.exec(text)?.[1]?.trim() ?? 'Drive';
  const failing = /failing/i.test(v);
  return { id, name, serial: '', failing, warning: false, reasons: failing ? ['macOS reports the drive\'s health as Failing.'] : [], source: 'diskutil' };
}

/** One line for a drive's state, for lists and reports. */
export function healthLine(h: DiskHealth): string {
  if (h.failing) return `${h.name}: failing. ${h.reasons.join(' ')}`;
  if (h.warning) return `${h.name}: needs watching. ${h.reasons.join(' ')}`;
  return `${h.name}: healthy.`;
}

// ---------- Jobs that are too much for a failing drive ----------

/** Command text that works the whole drive hard, with what it is in plain words. First match wins. */
export const HEAVY_ON_DRIVE: { pattern: RegExp; what: string }[] = [
  { pattern: /\bchkdsk(\.exe)?\b[^|;]*\/[fFrRxXbB]\b|\bRepair-Volume\b(?![^|;]*-Scan\b)|\bchkntfs(\.exe)?\b[^|;]*\/c\b/, what: 'a disk check that repairs the drive (CHKDSK)' },
  { pattern: /\bchkdsk(\.exe)?\b|\bRepair-Volume\b[^|;]*-Scan\b/, what: 'a full disk check (CHKDSK)' },
  { pattern: /\bdefrag(\.exe)?\b|\bOptimize-Volume\b/, what: 'defragmenting or optimising the drive' },
  { pattern: /-ScanType\s+(2|FullScan)\b|\bclamscan\b|\bclamdscan\b/, what: 'a full malware scan that reads every file' },
  { pattern: /\bwbadmin(\.exe)?\b|\btmutil\s+startbackup\b|\btimeshift\b[^|;]*--create\b/, what: 'a backup image that reads the whole drive' },
  { pattern: /\b(e2fsck|fsck(\.\w+)?|xfs_repair|fsck_apfs|fsck_hfs)\b|\bbtrfs\s+(check|scrub)\b|\bdiskutil\s+(verify|repair)(Volume|Disk)\b/, what: 'a file system check or repair' },
  { pattern: /\bsfc(\.exe)?\b[^|;]*\/scannow\b|\bDISM(\.exe)?\b[^|;]*\/RestoreHealth\b/, what: 'a repair that reads and rewrites the system files' },
  { pattern: /\bbadblocks\b|\bsmartctl\b[^|;]*-t\s+long\b/, what: 'a surface test of the whole drive' },
  { pattern: /\bcipher(\.exe)?\b[^|;]*\/w\b/, what: 'overwriting the free space' },
];

/** What a command would put a failing drive through, or null when it is light enough. */
export function heavyOnDrive(c: { exec: string; args: string[] }): string | null {
  const text = [c.exec, ...c.args].join(' ');
  return HEAVY_ON_DRIVE.find((h) => h.pattern.test(text))?.what ?? null;
}

/** The question shown before a heavy job on a failing drive: what it is, why it matters, and what to do instead. */
export function failingDriveWarning(drive: DiskHealth, job: string): string {
  return `${drive.name} is failing. ${drive.reasons[0] ?? ''} This job works the whole drive hard (${job}) and could be the last thing the drive does; what is still readable could be lost. Copy the whole drive to an image on another drive first (Image a failing drive), then work from the image.`.replace(/\s+/g, ' ').trim();
}

/** The marker the main process puts at the start of the error it throws, so the screen can offer the choice. */
export const FAILING_MARK = 'MENDKIT-FAILING-DRIVE';

/** The error message thrown when a heavy job is refused on a failing drive: marker, a JSON payload, then plain words. */
export function failingDriveError(drive: DiskHealth, job: string): string {
  const payload = JSON.stringify({ id: drive.id, name: drive.name, job, reasons: drive.reasons });
  return `${FAILING_MARK} ${payload} ${failingDriveWarning(drive, job)}`;
}

/** Reads the payload back from such an error (the screen's side). */
export function parseFailingDriveError(message: string): { id: string; name: string; job: string; reasons: string[] } | null {
  const at = message.indexOf(FAILING_MARK);
  if (at < 0) return null;
  const rest = message.slice(at + FAILING_MARK.length).trim();
  // The payload is one JSON object; find its end by counting braces outside strings.
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < rest.length; i++) {
    const ch = rest[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        return JSON.parse(rest.slice(0, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}
