import * as path from 'path';
import { CommandDef } from './types';

/**
 * Image a failing drive with GNU ddrescue (free, GPL): every sector that can still be read is copied to an image
 * file on another drive, easy parts first, and a map file records what has been read, so a stopped copy carries
 * on where it left off. Files are then recovered from the image, never from the failing drive again.
 *
 * Kept free of Electron so the map reading, the readout and the command lines can be tested.
 */

export type BlockStatus = '?' | '*' | '/' | '-' | '+';

export interface MapBlock {
  pos: number;
  size: number;
  status: BlockStatus;
}

export interface DdrescueMap {
  /** Where ddrescue is (or stopped). */
  currentPos: number;
  /** What it was doing: ? copying, * trimming, / scraping, - retrying, F filling, G generating, + finished. */
  currentStatus: string;
  currentPass: number;
  blocks: MapBlock[];
  /** From the comment lines, when present. */
  version: string;
  commandLine: string;
}

/**
 * Reads a ddrescue map file (called a logfile before version 1.20). Comment lines start with #; the first data
 * line is the current position and status; every other line is a block: position, size and status in hex or
 * decimal. Returns null when the text is not a map file.
 */
export function parseMapfile(text: string): DdrescueMap | null {
  const lines = text.split(/\r?\n/);
  let version = '';
  let commandLine = '';
  let head: string[] | null = null;
  const blocks: MapBlock[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      const v = /ddrescue version ([\d.]+\S*)/.exec(line);
      if (v) version = v[1];
      const c = /^#\s*Command line:\s*(.+)$/.exec(line);
      if (c) commandLine = c[1].trim();
      continue;
    }
    const f = line.split(/\s+/);
    if (!head) {
      head = f;
      continue;
    }
    if (f.length < 3 || !/^[?*/\-+]$/.test(f[2])) return null;
    const pos = Number(f[0]);
    const size = Number(f[1]);
    if (!Number.isFinite(pos) || !Number.isFinite(size) || pos < 0 || size < 0) return null;
    blocks.push({ pos, size, status: f[2] as BlockStatus });
  }
  if (!head || head.length < 2) return null;
  const currentPos = Number(head[0]);
  if (!Number.isFinite(currentPos)) return null;
  return { currentPos, currentStatus: head[1], currentPass: Number(head[2]) || 0, blocks, version, commandLine };
}

export interface ImagingReadout {
  /** Bytes the map covers: the drive's size once ddrescue has started. */
  total: number;
  rescued: number;
  nonTried: number;
  nonTrimmed: number;
  nonScraped: number;
  bad: number;
  /** Separate stretches of bad sectors. */
  badAreas: number;
  /** Share of the drive read, 0 to 100, to two places. */
  percent: number;
  /** ddrescue says it has finished, and nothing is left untried. */
  finished: boolean;
}

/** What has been read and what is bad, from a map. A total larger than the map (a drive's known size) counts the rest as not tried. */
export function mapReadout(map: DdrescueMap, knownSize = 0): ImagingReadout {
  const r: ImagingReadout = { total: 0, rescued: 0, nonTried: 0, nonTrimmed: 0, nonScraped: 0, bad: 0, badAreas: 0, percent: 0, finished: false };
  let prevBad = false;
  let end = 0;
  for (const b of [...map.blocks].sort((a, z) => a.pos - z.pos)) {
    end = Math.max(end, b.pos + b.size);
    if (b.status === '+') r.rescued += b.size;
    else if (b.status === '?') r.nonTried += b.size;
    else if (b.status === '*') r.nonTrimmed += b.size;
    else if (b.status === '/') r.nonScraped += b.size;
    else if (b.status === '-') r.bad += b.size;
    const isBad = b.status === '-';
    if (isBad && !prevBad) r.badAreas++;
    prevBad = isBad;
  }
  r.total = Math.max(end, knownSize);
  if (knownSize > end) r.nonTried += knownSize - end;
  r.percent = r.total ? Math.floor((r.rescued / r.total) * 10000) / 100 : 0;
  r.finished = map.currentStatus === '+' && r.nonTried === 0;
  return r;
}

const units = ['B', 'kB', 'MB', 'GB', 'TB'];
/** Sizes as ddrescue and drive makers count them (1 kB = 1000 bytes). */
export function size(n: number): string {
  let v = n;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${u === 0 ? v : v >= 100 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

/** The readout in plain words, with its level for the results screen and the reports. */
export function readoutWords(r: ImagingReadout): { level: 'good' | 'attention' | 'problem'; text: string } {
  const unread = r.nonTried + r.nonTrimmed + r.nonScraped;
  const parts = [`Read ${r.percent.toFixed(2)}% of the drive (${size(r.rescued)} of ${size(r.total)}).`];
  if (r.bad) parts.push(`Bad: ${size(r.bad)} in ${r.badAreas} area${r.badAreas === 1 ? '' : 's'} could not be read.`);
  else parts.push('No bad sectors.');
  if (unread) parts.push(`Not read yet: ${size(unread)}. Run it again to carry on where it stopped.`);
  const level = r.percent >= 99.99 && !r.bad ? 'good' : r.percent >= 90 ? 'attention' : 'problem';
  if (level === 'attention' && r.bad) parts.push('Most files should still open; those that used the bad areas may be damaged.');
  if (level === 'problem') parts.push('Much of the drive could not be read. Recover what you can from the image, and consider a data recovery lab for the rest.');
  return { level, text: parts.join(' ') };
}

// ---------- The command lines ----------

export interface ImagingJob {
  /** The failing drive: /dev/sdb, /dev/nvme0n1, or /dev/rdisk4 on a Mac. */
  source: string;
  /** The image file on another drive, or a whole replacement drive (cloning, which erases it). */
  dest: string;
  map: string;
  /** Pass 1 copies the easy parts and skips the slow ones; pass 2 goes back for what was skipped. */
  pass: 1 | 2;
  /** Writing onto a whole drive rather than into a file. */
  toDrive: boolean;
  /** Tests only: a map of good and bad areas for ddrescue to pretend (its --test-mode). Never set by the app. */
  testMap?: string;
  /** Onto a whole drive: what it looked like when it was chosen, checked again by the script just before ddrescue writes. */
  expect?: { size: number; model: string; serial: string };
}

/**
 * ddrescue's arguments. Pass 1: no scraping (-n), so the drive is not ground over its bad areas before the
 * good parts are safe. Pass 2: direct reads (-d, not on a Mac) and three retries of the bad areas (-r3).
 * -f is only given when writing onto a whole drive, which ddrescue otherwise refuses.
 */
export function ddrescueArgs(platform: string, job: ImagingJob): string[] {
  const a: string[] = [];
  if (job.pass === 1) a.push('-n');
  else {
    if (platform === 'linux') a.push('-d');
    a.push('-r3');
  }
  if (job.toDrive) a.push('-f');
  if (job.testMap) a.push(`--test-mode=${job.testMap}`);
  a.push(job.source, job.dest, job.map);
  return a;
}

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Shell lines that stop with exit 1 unless the drive at `dev` still has the size, model and serial it had when the
 * technician chose it. Run as root right before ddrescue writes: the password prompt comes between MendKit's own
 * check and the write, and drive names (/dev/sdc, disk4) move to another drive when sticks are replugged.
 * A model MendKit could not read ("Drive") or an empty serial is not compared; the size always is.
 */
export function targetCheck(platform: string, dev: string, expect: { size: number; model: string; serial: string }): string {
  const changed = `{ echo "The drives changed since the list was shown (another drive now has this name). Nothing was written; choose the replacement drive again."; exit 1; }`;
  const model = expect.model.trim() && expect.model.trim() !== 'Drive' ? expect.model.trim() : '';
  if (platform === 'darwin') {
    const id = dev.replace(/^\/dev\/r?/, '');
    if (!/^disk\d+$/.test(id)) throw new Error('Bad disk');
    return [
      `info=$(diskutil info ${id} 2>/dev/null) || { echo "The replacement drive is no longer connected. Nothing was written."; exit 1; }`,
      `echo "$info" | grep -q ${shq(`(${expect.size} Bytes)`)} || ${changed}`,
      ...(model ? [`[ "$(echo "$info" | sed -n 's/^ *Device \\/ Media Name: *//p' | sed 's/ *$//')" = ${shq(model)} ] || ${changed}`] : []),
      `if echo "$info" | grep -Eq 'Mount Point: +/$'; then echo "That drive holds the running system. Nothing was written."; exit 1; fi`,
    ].join('\n');
  }
  if (!/^\/dev\/[a-z0-9]+$/.test(dev)) throw new Error('Bad device');
  return [
    `[ -b ${shq(dev)} ] || { echo "The replacement drive is no longer connected. Nothing was written."; exit 1; }`,
    `[ "$(lsblk -dnbo SIZE ${shq(dev)} 2>/dev/null | tr -d ' ')" = ${shq(String(expect.size))} ] || ${changed}`,
    ...(expect.serial.trim() ? [`[ "$(lsblk -dno SERIAL ${shq(dev)} 2>/dev/null | sed 's/^ *//;s/ *$//')" = ${shq(expect.serial.trim())} ] || ${changed}`] : []),
    ...(model ? [`[ "$(lsblk -dno MODEL ${shq(dev)} 2>/dev/null | sed 's/^ *//;s/ *$//')" = ${shq(model)} ] || ${changed}`] : []),
  ].join('\n');
}

/**
 * One pass as a step. ddrescue runs in the background of a small script, so Cancel (TERM) reaches it and it
 * saves its map before stopping; the map is read by MendKit for progress. Its own screen output is not
 * readable in a log, so it is kept in a file beside the map and its last lines shown at the end.
 */
export function ddrescueStep(platform: string, ddrescue: string, job: ImagingJob, label: string, owner?: { uid: number; gid: number }): CommandDef {
  const args = ddrescueArgs(platform, job);
  const out = `${job.map}.screen.txt`;
  const chownMine = owner ? `chown ${owner.uid}:${owner.gid} ${[job.map, out, ...(job.toDrive ? [] : [job.dest])].map(shq).join(' ')} 2>/dev/null` : ':';
  if (job.toDrive && !job.expect) throw new Error('A copy onto a drive needs the drive as it was chosen, to check it again first.');
  const script = [
    // Onto a whole drive: the drive is checked again here, as root, just before ddrescue writes to it.
    ...(job.toDrive && job.expect ? [targetCheck(platform, job.dest, job.expect)] : []),
    // A folder made here (as root) is handed to the person, so they can move or delete the image later.
    `[ -d ${shq(path.posix.dirname(job.map))} ] || { mkdir -p ${shq(path.posix.dirname(job.map))} ${owner ? `&& chown ${owner.uid}:${owner.gid} ${shq(path.posix.dirname(job.map))} ` : ''}; } || exit 1`,
    `${[ddrescue, ...args].map(shq).join(' ')} >${shq(out)} 2>&1 &`,
    'p=$!',
    `stop() { kill -TERM $p 2>/dev/null; wait $p; ${chownMine}; echo "Stopped. The map is saved; running the same pass again carries on from here."; exit 130; }`,
    'trap stop TERM INT HUP',
    'wait $p',
    'rc=$?',
    chownMine,
    `tail -c 2000 ${shq(out)} | tr '\\r' '\\n' | sed 's/\\x1b\\[[0-9;]*[A-Za-z]//g' | grep -E 'rescued|bad areas|Finished|Interrupted|error|Error' | tail -n 4`,
    'echo "ddrescue finished with code $rc."',
    'exit $rc',
  ].join('\n');
  return {
    id: `ddrescue-pass-${job.pass}`,
    name: job.pass === 1 ? `Copy the readable parts of ${label} (pass 1)` : `Go back for the hard parts of ${label} (pass 2)`,
    description: '',
    exec: 'sh',
    args: ['-c', script],
    admin: true,
    heavy: true,
    timeoutMinutes: 7 * 24 * 60,
    typicalMinutes: 120,
    literalArgs: true,
    friendly: {
      title: job.pass === 1 ? 'Copy the readable parts' : 'Retry the hard parts',
      ok: 'This pass finished. The readout below says how much was read.',
      problem: 'This pass did not finish. The map is saved, so running it again carries on where it stopped.',
      notes: [
        { pattern: 'Permission denied|Operation not permitted', level: 'problem', message: 'ddrescue was not allowed to read the drive. Run MendKit as administrator (root).' },
        { pattern: 'No space left on device', level: 'problem', message: 'The drive holding the image is full. Free up space there or choose a bigger drive, then run it again; the map lets it carry on.' },
        { pattern: 'Output file exists and is not a regular file|is not a regular file', level: 'problem', message: 'ddrescue refused to write onto a drive without being told to. Nothing was written.' },
      ],
    },
  };
}

/**
 * Guards for an imaging job, checked before anything runs. The image must not be on the drive being copied,
 * the map must belong to this drive (an old map from another rescue would make ddrescue skip what it thinks
 * is done), and there must be room for the whole drive.
 */
export function imagingProblems(o: { sourceDisk: string; destDisk: string; systemDisk: string; sourceSize: number; destFree: number; toDrive: boolean; destSize?: number; mapCommandLine?: string; source: string; resuming: boolean }): string[] {
  const out: string[] = [];
  if (!o.sourceDisk || !o.destDisk) out.push('MendKit could not tell which drives these are. Choose them again.');
  else if (o.sourceDisk === o.destDisk) out.push(o.toDrive ? 'The replacement drive is the same drive as the one being copied. Choose a different drive.' : 'The image would be saved on the drive being copied. Writing to a failing drive can destroy what is left on it: choose a folder on a different drive.');
  if (o.toDrive && o.destDisk && o.destDisk === o.systemDisk) out.push('The replacement drive is the drive this system is running from. MendKit never writes over it.');
  if (o.toDrive && o.destSize !== undefined && o.destSize < o.sourceSize) out.push(`The replacement drive (${size(o.destSize)}) is smaller than the drive being copied (${size(o.sourceSize)}). A copy onto a drive needs one at least as large.`);
  if (!o.toDrive && !o.resuming && o.destFree < o.sourceSize) out.push(`The image needs ${size(o.sourceSize)} and the chosen drive has ${size(o.destFree)} free. Choose a bigger drive.`);
  if (o.resuming && o.mapCommandLine && !o.mapCommandLine.includes(o.source)) out.push('The map file in that folder belongs to a different drive. Choose an empty folder, or the folder of this drive\'s earlier copy.');
  return out;
}

/** The name the image and its map get, from the drive's model and serial: the same drive always gets the same names, so a second run resumes. */
export function imageNames(model: string, serial: string, dir: string, sep: 'posix' | 'win32' = 'posix'): { image: string; map: string } {
  const base = `${model || 'Drive'} ${serial || ''}`.trim().replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'Drive';
  const join = sep === 'win32' ? path.win32.join : path.posix.join;
  return { image: join(dir, `${base}.img`), map: join(dir, `${base}.ddrescue-map`) };
}
