import * as fs from 'fs';
import * as path from 'path';
import { CommandDef } from './types';
import { RECOVER_GROUPS } from './recover';

/**
 * Recover deleted files, the parts added to PhotoRec's search (src/engine/recover.ts): Windows File Recovery
 * (winfr, Microsoft's free command-line tool from the Microsoft Store) on Windows, reading PhotoRec's own log
 * and report, the checks that the results go to a different drive, and the summary for the reports.
 */

// ---------- Windows File Recovery ----------

/** Where winfr is: the Microsoft Store puts a starter for it in WindowsApps. */
export function findWinfr(env: Record<string, string | undefined>, exists: (p: string) => boolean = fs.existsSync): string | null {
  const candidates = [path.win32.join(env.LOCALAPPDATA ?? '', 'Microsoft', 'WindowsApps', 'winfr.exe'), path.win32.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'winfr.exe'), env.MENDKIT_WINFR ?? ''];
  for (const c of candidates) if (c && exists(c)) return c;
  return null;
}

/** The Microsoft Store id of Windows File Recovery, for winget's msstore source. */
export const WINFR_STORE_ID = '9N26S50LN705';

/** File name patterns per kind of file, for winfr's /n filter. */
export function winfrFilters(groups: string[]): string[] {
  if (groups.includes('everything')) return [];
  const exts = [...new Set(RECOVER_GROUPS.filter((g) => groups.includes(g.id)).flatMap((g) => g.exts))];
  return exts.map((e) => `*.${e}`);
}

/**
 * Which winfr mode suits the drive. Regular mode reads NTFS's own file table, so recently deleted files come
 * back with their names and folders. Extensive mode is for anything else: FAT and exFAT (memory cards and USB
 * sticks), a formatted drive, or a damaged one.
 */
export function winfrMode(fsName: string, formatted: boolean): 'regular' | 'extensive' {
  return /^ntfs$/i.test(fsName.trim()) && !formatted ? 'regular' : 'extensive';
}

/**
 * winfr's arguments: source drive letter, destination folder, mode, filters, and /a so it does not stop to ask.
 * The source and destination must be different drives; winfr refuses otherwise, and so does MendKit, earlier.
 */
export function winfrArgs(sourceLetter: string, destFolder: string, mode: 'regular' | 'extensive', groups: string[]): string[] {
  const letter = sourceLetter.replace(/[^A-Za-z]/g, '').slice(0, 1).toUpperCase();
  if (!letter) throw new Error('No source drive letter');
  if (path.win32.parse(path.win32.resolve(destFolder)).root.slice(0, 1).toUpperCase() === letter) throw new Error('The recovered files must go to a different drive');
  return [`${letter}:`, destFolder, `/${mode}`, ...winfrFilters(groups).flatMap((f) => ['/n', f]), '/a'];
}

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * The search as one step: winfr runs with its window hidden while the number of files saved so far is printed,
 * then "Finished. N files found." as for PhotoRec, so the results screen and the reports read both the same way.
 */
export function winfrStep(winfr: string, sourceLetter: string, folder: string, mode: 'regular' | 'extensive', groups: string[], what: string): CommandDef {
  const args = winfrArgs(sourceLetter, folder, mode, groups);
  const argLine = args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)).join(' ');
  const script = [
    "$ErrorActionPreference='Stop'",
    `$d = ${psq(folder)}`,
    'New-Item -ItemType Directory -Force -Path $d | Out-Null',
    `$p = Start-Process -FilePath ${psq(winfr)} -ArgumentList ${psq(argLine)} -WorkingDirectory $d -WindowStyle Hidden -PassThru`,
    "$count = { @(Get-ChildItem -LiteralPath $d -Recurse -File -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike '*.log' }).Count }",
    '$i = 0; while (-not $p.HasExited) { Start-Sleep -Seconds 2; $i++; if ($i % 10 -eq 0) { "Found so far: $(& $count) files" } }',
    '$p.WaitForExit(); if ($p.ExitCode) { "Windows File Recovery stopped with code $($p.ExitCode)." }',
    '"Finished. $(& $count) files found."',
  ].join('; ');
  return {
    id: 'recover-winfr',
    name: `Search ${what} with Windows File Recovery`,
    description: '',
    exec: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', script],
    admin: true,
    heavy: true,
    literalArgs: true,
    typicalMinutes: mode === 'regular' ? 20 : 90,
    timeoutMinutes: 24 * 60,
    friendly: {
      title: `Search ${what}`,
      ok: 'The search finished.',
      problem: 'The search did not finish.',
      notes: [
        { pattern: 'same physical partition', level: 'problem', message: 'Windows File Recovery refused because the results would go to the drive being searched. Choose a folder on another drive.' },
        { pattern: 'Finished\\. 0 files found', level: 'attention', message: 'No files were found. On an SSD inside a computer, deleted files are usually wiped within minutes. Try again with "The drive was formatted" ticked (extensive mode), or with PhotoRec.' },
        { pattern: 'Finished\\. (\\d+) files found', level: 'good', message: 'Files found and saved: $1. The drive that was searched was not changed.' },
      ],
    },
  };
}

// ---------- PhotoRec's log and report ----------

export interface PhotorecLog {
  /** The final "Total: N files found". */
  total: number;
  /** Per file type, from lines such as "jpg: 2/2 recovered". */
  byType: Record<string, number>;
  /** PhotoRec's own error lines (it could not write, the disk could not be opened). */
  errors: string[];
  /** It reached its last line, "PhotoRec exited normally." */
  normalExit: boolean;
  /** Sectors it could not make sense of: usually overwritten or never used space. */
  unknownSectors: number;
}

/** Reads photorec.log (written by /log in the folder it runs from). */
export function parsePhotorecLog(text: string): PhotorecLog {
  const out: PhotorecLog = { total: 0, byType: {}, errors: [], normalExit: /PhotoRec exited normally/.test(text), unknownSectors: 0 };
  // A search run more than once in the same folder appends to the log: read only the last run.
  const runs = text.split(/\n(?=\S{3} \S{3} [ \d]\d \d\d:\d\d:\d\d \d{4}\s*\n)/);
  const last = runs[runs.length - 1];
  for (const line of last.split(/\r?\n/)) {
    const t = /^Total:\s*(\d+) files? found/.exec(line);
    if (t) out.total = Number(t[1]);
    const ty = /^([a-z0-9]+):\s*(\d+)\/(\d+) recovered/i.exec(line);
    if (ty) out.byType[ty[1].toLowerCase()] = (out.byType[ty[1].toLowerCase()] ?? 0) + Number(ty[2]);
    if (/^Cannot (create|open)|^Can't open|No such file or directory|Permission denied|is read-only/i.test(line)) out.errors.push(line.trim());
    const u = /^(\d+) sectors contain unknown data/.exec(line);
    if (u) out.unknownSectors = Number(u[1]);
  }
  return out;
}

/** The files listed in a PhotoRec report.xml (DFXML): name and size. */
export function parsePhotorecReport(xml: string): { name: string; size: number }[] {
  const out: { name: string; size: number }[] = [];
  for (const m of xml.matchAll(/<fileobject>([\s\S]*?)<\/fileobject>/g)) {
    const name = /<filename>([^<]*)<\/filename>/.exec(m[1])?.[1];
    const sz = /<filesize>(\d+)<\/filesize>/.exec(m[1])?.[1];
    if (name) out.push({ name: path.basename(name), size: Number(sz) || 0 });
  }
  return out;
}

// ---------- Where the results go ----------

/**
 * True when the results would be written to the drive being recovered. Both are compared as physical drives
 * (disk numbers on Windows, whole-disk devices elsewhere), so another partition of the same drive counts as the
 * same drive: writing there can still land on the space being recovered when partitions are damaged, and a
 * failing drive should not be written to at all.
 */
export function sameDrive(sourceDisk: string, destDisk: string): boolean {
  // macOS names one drive /dev/rdisk4, /dev/disk4, disk4 or (a volume on it) disk4s1: all the same drive.
  const norm = (d: string) => d.trim().toLowerCase().replace(/^(?:\/dev\/r?)?(disk\d+)(?:s\d+)*$/, '$1');
  return !!sourceDisk && !!destDisk && norm(sourceDisk) === norm(destDisk);
}

/** The whole-disk device behind a Linux partition: /dev/sdb1 -> /dev/sdb, /dev/nvme0n1p2 -> /dev/nvme0n1, /dev/mmcblk0p1 -> /dev/mmcblk0. */
export function linuxParentDisk(dev: string): string {
  const m = /^(\/dev\/(?:nvme\d+n\d+|mmcblk\d+|loop\d+))p\d+$/.exec(dev);
  if (m) return m[1];
  const s = /^(\/dev\/[a-z]+)\d+$/.exec(dev);
  return s ? s[1] : dev;
}

/**
 * Things that would write to the drive being recovered, said before the search starts. Every one of them can
 * overwrite the very files being looked for.
 */
export function sourceWriteWarnings(o: { platform: string; sourceIsSystem: boolean; toolInstalled: boolean; appOnSource: boolean }): string[] {
  const out: string[] = [];
  if (o.sourceIsSystem) {
    out.push('This is the drive the computer runs from, so the computer itself keeps writing to it (updates, browser caches, page file). Stop using it for anything else until the search is done.');
    if (!o.toolInstalled) out.push(`Installing ${o.platform === 'win32' ? 'the recovery tool' : 'PhotoRec'} writes to this drive. If the files are very important, run the portable MendKit from the Technician USB on another computer and connect this drive to it instead.`);
  }
  if (o.appOnSource) out.push('MendKit itself, with its logs, is on this drive, so each run writes a little to it. For the best chance, start the portable MendKit from a USB stick.');
  return out;
}

// ---------- For the reports ----------

/** The plain summary that goes on the results screen, the customer report and the job report. */
export function recoverSummary(o: { tool: 'photorec' | 'winfr'; mode?: 'regular' | 'extensive'; sorted: Record<string, number>; total: number; folder: string; source: string }): string {
  const parts = Object.entries(o.sorted)
    .filter(([, n]) => n > 0)
    .map(([k, n]) => `${k} ${n.toLocaleString('en-US')}`);
  const names = o.tool === 'winfr' && o.mode === 'regular'
    ? 'Most keep their names and folders.'
    : 'File names and folders are usually lost with this kind of search: the files get new names such as f0012345.jpg. Open each folder and look through them.';
  if (!o.total) return `No deleted files were found on ${o.source}. The drive was not changed.`;
  return `${o.total.toLocaleString('en-US')} file${o.total === 1 ? '' : 's'} recovered from ${o.source}${parts.length ? ` (${parts.join(', ')})` : ''}, saved in ${o.folder}. ${names} Some may be partly overwritten and will not open.`;
}

/** Counts every file under a folder (winfr keeps the original folders, so its results are nested). */
export function countFiles(dir: string): number {
  let n = 0;
  const walk = (d: string) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.isFile() && !/\.log$/i.test(e.name) && e.name !== 'report.xml') n++;
    }
  };
  walk(dir);
  return n;
}

/** Counts by kind (Photos, Documents, ...) for results that keep their folders, as winfr's do. Nothing is moved. */
export function countByKind(dir: string): Record<string, number> {
  const counts: Record<string, number> = {};
  const groupOf = (ext: string) => RECOVER_GROUPS.find((g) => g.exts.includes(ext))?.label ?? 'Other';
  const walk = (d: string) => {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else if (e.isFile() && !/\.log$/i.test(e.name)) {
        const k = groupOf(path.extname(e.name).slice(1).toLowerCase());
        counts[k] = (counts[k] ?? 0) + 1;
      }
    }
  };
  walk(dir);
  return counts;
}
