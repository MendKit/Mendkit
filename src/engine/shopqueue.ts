/**
 * The shop job queue: one JSON file per job in a folder the technician picks (a network share or a synced
 * folder), shared by every MendKit in the shop.
 *
 * Writing is safe when several computers use the folder at once:
 *   - every write goes to a temporary file first and is then renamed over the job file, so a reader never
 *     sees half a file, and the version before it is kept in .prev/ in case a file is cut short anyway
 *     (a computer switched off part-way, or a sync program copying a file as it changes);
 *   - a short lock file (.locks/<id>.lock, created only if it is not there) is held while a job is read,
 *     merged and written, so two MendKits never write the same job at the same moment;
 *   - each save names the version it started from. When someone else saved in between, the two are merged
 *     field by field: notes, time and parts from both are kept, a field only one side changed takes that
 *     side's value, and a field both changed differently is returned as a conflict for the technician to
 *     choose. Copies a sync program made of a job ("Job (Ann's conflicted copy).json") are merged too.
 *
 * Personal data stays in this folder: customer name and contact, the computer, the problem and the work.
 * There is no password field, and text that looks like a password is refused (passwords are written by
 * hand on the paper intake form only). Nothing here is deleted except MendKit's own lock and temporary files.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isComputerKey } from './computerkey';
import { mentionsPassword } from './handback';
import { toCsv } from './sysinfo';

export const JOB_STATUSES = ['checked-in', 'diagnosing', 'waiting-parts', 'waiting-customer', 'in-progress', 'ready', 'picked-up'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const STATUS_LABEL: Record<JobStatus, string> = {
  'checked-in': 'Checked in',
  diagnosing: 'Diagnosing',
  'waiting-parts': 'Waiting for parts',
  'waiting-customer': 'Waiting for customer',
  'in-progress': 'In progress',
  ready: 'Ready for pick-up',
  'picked-up': 'Picked up',
};

export interface JobComputer {
  /** What the customer or technician calls it: "Dell laptop, black". */
  description: string;
  maker: string;
  model: string;
  serial: string;
  os: string;
  cpu: string;
  memory: string;
  hostname: string;
  /** The check-in on that computer (its snapshot, hand-back checks and job report). */
  checkinId: string;
  /**
   * The computer's own key (computerKey: a hash of the system's id for it). A MendKit on a technician's USB stick
   * holds the check-ins of many customers' computers; only this says which computer the job is linked to.
   */
  computerId: string;
  linkedAt: string;
}

export interface JobNote {
  id: string;
  at: string;
  by: string;
  text: string;
}
export interface JobTime {
  id: string;
  start: string;
  stop: string | null;
  by: string;
  edited: string;
}
export interface JobPart {
  id: string;
  at: string;
  by: string;
  text: string;
  /** In cents, or null when no price was given. */
  price: number | null;
  edited: string;
}
export interface JobHandback {
  at: string;
  problems: number;
  attention: number;
  lines: string[];
}

export interface ShopJob {
  format: 1;
  id: string;
  number: number;
  created: string;
  createdBy: string;
  customer: { name: string; phone: string; email: string };
  computer: JobComputer;
  problem: string;
  accessories: string;
  condition: string;
  status: JobStatus;
  technician: string;
  notes: JobNote[];
  time: JobTime[];
  parts: JobPart[];
  /** Status changes and links, in order. */
  history: JobNote[];
  /** Ids of notes, parts and time entries someone removed, so a merge does not bring them back. */
  removed: string[];
  links: { snapshotAt: string; handback: JobHandback | null; reportAt: string };
  rev: number;
  updated: string;
  updatedBy: string;
  /** When each single-value field last changed, for merging two copies that have no common version. */
  fieldTimes: Record<string, string>;
}

/** The single-value fields, merged one by one. */
export const SCALAR_FIELDS = ['customer.name', 'customer.phone', 'customer.email', 'problem', 'accessories', 'condition', 'status', 'technician', 'computer', 'links.snapshotAt', 'links.handback', 'links.reportAt'] as const;
export type ScalarField = (typeof SCALAR_FIELDS)[number];
export const FIELD_LABEL: Record<ScalarField, string> = {
  'customer.name': 'Customer name',
  'customer.phone': 'Phone',
  'customer.email': 'Email',
  problem: 'Problem reported',
  accessories: 'Left with it',
  condition: 'Condition',
  status: 'Status',
  technician: 'Technician',
  computer: 'Computer',
  'links.snapshotAt': 'Check-in snapshot',
  'links.handback': 'Hand-back checks',
  'links.reportAt': 'Job report',
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isJobId = (s: unknown): s is string => typeof s === 'string' && UUID.test(s);
/** What the job label's QR code holds. */
export const qrPayload = (id: string) => `mendkit-job:${id}`;
/** A scanned QR code or a typed job number, as something to look up. */
export function parseJobRef(text: string): { id: string } | { number: number } | null {
  const t = String(text ?? '').trim();
  const m = /^mendkit-job:([0-9a-f-]{36})$/i.exec(t);
  if (m && isJobId(m[1])) return { id: m[1].toLowerCase() };
  if (isJobId(t)) return { id: t.toLowerCase() };
  const n = /^(?:job\s*)?#?\s*0*(\d{1,7})$/i.exec(t);
  return n ? { number: Number(n[1]) } : null;
}

// ---------- Cleaning what comes in ----------

const str = (v: unknown, n: number) => String(v ?? '').replace(/\u0000/g, '').slice(0, n);
const iso = (v: unknown) => {
  const d = new Date(String(v ?? ''));
  return isNaN(d.getTime()) ? '' : d.toISOString();
};
const idOr = (v: unknown) => (isJobId(v) ? String(v).toLowerCase() : crypto.randomUUID());

export function emptyComputer(): JobComputer {
  return { description: '', maker: '', model: '', serial: '', os: '', cpu: '', memory: '', hostname: '', checkinId: '', computerId: '', linkedAt: '' };
}

function cleanComputer(c: any): JobComputer {
  const e = emptyComputer();
  const o = c && typeof c === 'object' ? c : {};
  return {
    description: str(o.description, 300),
    maker: str(o.maker, 100),
    model: str(o.model, 150),
    serial: str(o.serial, 100),
    os: str(o.os, 150),
    cpu: str(o.cpu, 200),
    memory: str(o.memory, 60),
    hostname: str(o.hostname, 100),
    checkinId: isJobId(o.checkinId) ? String(o.checkinId) : e.checkinId,
    computerId: isComputerKey(o.computerId) ? o.computerId : e.computerId,
    linkedAt: iso(o.linkedAt),
  };
}

function cleanHandback(h: any): JobHandback | null {
  if (!h || typeof h !== 'object' || !iso(h.at)) return null;
  return { at: iso(h.at), problems: Math.max(0, Math.round(Number(h.problems) || 0)), attention: Math.max(0, Math.round(Number(h.attention) || 0)), lines: (Array.isArray(h.lines) ? h.lines : []).slice(0, 30).map((l: unknown) => str(l, 300)) };
}

const list = <T>(x: unknown, f: (o: any) => T | null, max = 2000): T[] => (Array.isArray(x) ? x.slice(0, max).map(f).filter((v): v is T => v !== null) : []);
const cleanNote = (o: any): JobNote | null => (o && typeof o === 'object' && str(o.text, 4000).trim() ? { id: idOr(o.id), at: iso(o.at) || new Date().toISOString(), by: str(o.by, 80), text: str(o.text, 4000) } : null);
const cleanTime = (o: any): JobTime | null => (o && iso(o.start) ? { id: idOr(o.id), start: iso(o.start), stop: iso(o.stop) || null, by: str(o.by, 80), edited: iso(o.edited) || iso(o.start) } : null);
export function parsePrice(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v >= 0 && v < 1e9 ? Math.round(v) : null;
  const m = /^\s*[^\d.,-]{0,3}\s*(\d{1,7})(?:[.,](\d{1,2}))?\s*$/.exec(String(v));
  return m ? Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, '0')) : 0) : null;
}
const cleanPart = (o: any): JobPart | null => (o && str(o.text, 300).trim() ? { id: idOr(o.id), at: iso(o.at) || new Date().toISOString(), by: str(o.by, 80), text: str(o.text, 300), price: typeof o.price === 'number' ? parsePrice(o.price) : null, edited: iso(o.edited) || iso(o.at) || new Date().toISOString() } : null);

/**
 * A job built only from the fields MendKit knows, each cut to a sensible length. Anything else in the file
 * (a field added by hand, or a password someone put there) is dropped.
 */
export function cleanJob(raw: any): ShopJob {
  const o = raw && typeof raw === 'object' ? raw : {};
  const status = (JOB_STATUSES as readonly string[]).includes(o.status) ? (o.status as JobStatus) : 'checked-in';
  const ft: Record<string, string> = {};
  if (o.fieldTimes && typeof o.fieldTimes === 'object') for (const f of SCALAR_FIELDS) if (iso(o.fieldTimes[f])) ft[f] = iso(o.fieldTimes[f]);
  const created = iso(o.created) || new Date().toISOString();
  return {
    format: 1,
    id: idOr(o.id),
    number: Math.max(0, Math.round(Number(o.number) || 0)),
    created,
    createdBy: str(o.createdBy, 100),
    customer: { name: str(o.customer?.name, 200), phone: str(o.customer?.phone, 60), email: str(o.customer?.email, 200) },
    computer: cleanComputer(o.computer),
    problem: str(o.problem, 4000),
    accessories: str(o.accessories, 500),
    condition: str(o.condition, 2000),
    status,
    technician: str(o.technician, 80),
    notes: list(o.notes, cleanNote),
    time: list(o.time, cleanTime),
    parts: list(o.parts, cleanPart, 500),
    history: list(o.history, cleanNote),
    removed: [...new Set((Array.isArray(o.removed) ? o.removed : []).filter(isJobId).map((x: string) => x.toLowerCase()))] as string[],
    links: { snapshotAt: iso(o.links?.snapshotAt), handback: cleanHandback(o.links?.handback), reportAt: iso(o.links?.reportAt) },
    rev: Math.max(0, Math.round(Number(o.rev) || 0)),
    updated: iso(o.updated) || created,
    updatedBy: str(o.updatedBy, 100),
    fieldTimes: ft,
  };
}

/** The free-text fields of a job that are printed or shared, with their names. */
function freeText(j: ShopJob): [string, string][] {
  return [
    ['Problem reported', j.problem],
    ['Left with it', j.accessories],
    ['Condition', j.condition],
    ['Computer', j.computer.description],
    ...j.notes.map((n) => ['Note', n.text] as [string, string]),
    ...j.parts.map((p) => ['Part', p.text] as [string, string]),
  ];
}

/** Text that looks like a password, by field. MendKit does not keep passwords: such a save is refused. */
export function passwordFields(j: ShopJob): string[] {
  return [...new Set(freeText(j).filter(([, v]) => mentionsPassword(v)).map(([k]) => k))];
}

// ---------- Merging ----------

function getField(j: ShopJob, f: ScalarField): unknown {
  const [a, b] = f.split('.');
  return b ? (j as any)[a][b] : (j as any)[a];
}
function setField(j: ShopJob, f: ScalarField, v: unknown): void {
  const [a, b] = f.split('.');
  const val = v === undefined ? v : JSON.parse(JSON.stringify(v));
  if (b) (j as any)[a][b] = val;
  else (j as any)[a] = val;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function mergeItems<T extends { id: string }>(a: T[], b: T[], removed: Set<string>, when: (x: T) => string, order: (x: T) => string): T[] {
  const byId = new Map<string, T>();
  for (const x of [...a, ...b]) {
    const have = byId.get(x.id);
    if (!have) byId.set(x.id, x);
    else if (when(x) > when(have) || (when(x) === when(have) && JSON.stringify(x) > JSON.stringify(have))) byId.set(x.id, x);
  }
  return [...byId.values()].filter((x) => !removed.has(x.id)).sort((x, y) => (order(x) < order(y) ? -1 : order(x) > order(y) ? 1 : x.id < y.id ? -1 : 1));
}

function mergeLists(out: ShopJob, a: ShopJob, b: ShopJob): void {
  const removed = new Set([...a.removed, ...b.removed]);
  out.removed = [...removed].sort();
  out.notes = mergeItems(a.notes, b.notes, removed, (x) => x.at, (x) => x.at);
  out.history = mergeItems(a.history, b.history, removed, (x) => x.at, (x) => x.at);
  out.time = mergeItems(a.time, b.time, removed, (x) => x.edited, (x) => x.start);
  out.parts = mergeItems(a.parts, b.parts, removed, (x) => x.edited, (x) => x.at);
}

export interface Conflict {
  field: ScalarField;
  label: string;
  mine: unknown;
  theirs: unknown;
  theirsBy: string;
  theirsAt: string;
}

/**
 * Three-way merge: `base` is the version both sides started from. Lists are joined (removals kept), a field
 * only one side changed takes that change, and a field both changed differently is a conflict. Until the
 * technician chooses, a conflicting field keeps their (the saved) value; `resolve` picks per field.
 */
export function mergeJobs(base: ShopJob, mine: ShopJob, theirs: ShopJob, resolve: Partial<Record<ScalarField, 'mine' | 'theirs'>> = {}): { job: ShopJob; conflicts: Conflict[] } {
  const out = cleanJob(theirs);
  const conflicts: Conflict[] = [];
  for (const f of SCALAR_FIELDS) {
    const b = getField(base, f);
    const m = getField(mine, f);
    const t = getField(theirs, f);
    if (same(m, t) || same(m, b)) continue; // nothing to do: out already holds theirs
    if (same(t, b) || resolve[f] === 'mine') {
      setField(out, f, m);
      out.fieldTimes[f] = mine.fieldTimes[f] ?? new Date().toISOString();
      continue;
    }
    if (resolve[f] === 'theirs') continue;
    conflicts.push({ field: f, label: FIELD_LABEL[f], mine: m, theirs: t, theirsBy: theirs.updatedBy, theirsAt: theirs.updated });
  }
  mergeLists(out, mine, theirs);
  return { job: out, conflicts };
}

/** Two copies with no common version (a sync program's conflicted copy): each field from whichever changed it last. */
export function mergeCopies(a: ShopJob, b: ShopJob): ShopJob {
  const out = cleanJob(a.rev >= b.rev ? a : b);
  for (const f of SCALAR_FIELDS) {
    const ta = a.fieldTimes[f] ?? '';
    const tb = b.fieldTimes[f] ?? '';
    const pick = ta >= tb ? a : b;
    setField(out, f, getField(pick, f));
    if (pick.fieldTimes[f]) out.fieldTimes[f] = pick.fieldTimes[f];
  }
  mergeLists(out, a, b);
  out.rev = Math.max(a.rev, b.rev);
  return out;
}

// ---------- Which job belongs to this computer ----------

/**
 * True when the job is linked to this computer: the same computer key, and its check-in is in this MendKit's
 * check-ins. A check-in id alone is not enough: a USB stick's MendKit holds other customers' check-ins too.
 */
export function linkedHere(j: ShopJob, computer: string, checkinIds: Iterable<string>): boolean {
  if (!j.computer.checkinId || !isComputerKey(computer) || j.computer.computerId !== computer) return false;
  for (const id of checkinIds) if (id === j.computer.checkinId) return true;
  return false;
}

/** The open job linked to this computer (the newest, if it came in more than once), or null. */
export function jobForComputer(jobs: ShopJob[], computer: string, checkinIds: Iterable<string>): ShopJob | null {
  const ids = [...checkinIds];
  return jobs.filter((j) => j.status !== 'picked-up' && linkedHere(j, computer, ids)).sort((a, b) => b.number - a.number)[0] ?? null;
}

// ---------- Plain-language helpers ----------

export function timeSpentMs(j: ShopJob, now = Date.now()): number {
  return j.time.reduce((sum, t) => sum + Math.max(0, (t.stop ? new Date(t.stop).getTime() : now) - new Date(t.start).getTime()), 0);
}
export const fmtDuration = (ms: number) => {
  const m = Math.round(ms / 60000);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`;
};
export const fmtMoney = (cents: number | null) => (cents === null ? '' : (cents / 100).toFixed(2));
export const partsTotal = (j: ShopJob) => j.parts.reduce((s, p) => s + (p.price ?? 0), 0);
export const openTimer = (j: ShopJob, by?: string) => j.time.find((t) => !t.stop && (by === undefined || t.by === by)) ?? null;

export interface JobFilter {
  /** 'open' (not picked up), 'all', or one status. */
  status?: string;
  text?: string;
  from?: string;
  to?: string;
}

/** Jobs matching the filter, newest number first. Text matches the number, customer, contact, computer and problem. */
export function filterJobs(jobs: ShopJob[], f: JobFilter = {}): ShopJob[] {
  const words = String(f.text ?? '').toLowerCase().split(/\s+/).filter(Boolean);
  const from = f.from ? new Date(`${f.from.slice(0, 10)}T00:00:00`).getTime() : -Infinity;
  const to = f.to ? new Date(`${f.to.slice(0, 10)}T23:59:59.999`).getTime() : Infinity;
  return jobs
    .filter((j) => (!f.status || f.status === 'all' ? true : f.status === 'open' ? j.status !== 'picked-up' : j.status === f.status))
    .filter((j) => {
      const t = new Date(j.created).getTime();
      return t >= from && t <= to;
    })
    .filter((j) => {
      if (!words.length) return true;
      const hay = [String(j.number), `#${j.number}`, j.customer.name, j.customer.phone, j.customer.phone.replace(/\D/g, ''), j.customer.email, j.computer.description, j.computer.maker, j.computer.model, j.computer.serial, j.problem, j.technician, STATUS_LABEL[j.status]].join(' ').toLowerCase();
      return words.every((w) => hay.includes(w));
    })
    .sort((a, b) => b.number - a.number || (a.created < b.created ? 1 : -1));
}

/** The queue as a spreadsheet (formulas made plain text). */
export function jobsCsv(jobs: ShopJob[], now = Date.now()): string {
  // Local dates, as the screen shows them (YYYY-MM-DD sorts well in a spreadsheet).
  const day = (s: string) => (s ? new Date(s).toLocaleDateString('en-CA') : '');
  return toCsv([
    ['Job', 'Status', 'Customer', 'Phone', 'Email', 'Computer', 'Model', 'Serial', 'Problem', 'Technician', 'Checked in', 'Last change', 'Time spent (h:mm)', 'Parts', 'Parts total', 'Notes'],
    ...jobs.map((j) => [
      String(j.number),
      STATUS_LABEL[j.status],
      j.customer.name,
      j.customer.phone,
      j.customer.email,
      j.computer.description,
      [j.computer.maker, j.computer.model].filter(Boolean).join(' '),
      j.computer.serial,
      j.problem.replace(/\s+/g, ' ').slice(0, 300),
      j.technician,
      day(j.created),
      day(j.updated),
      fmtDuration(timeSpentMs(j, now)),
      j.parts.map((p) => `${p.text}${p.price !== null ? ` (${fmtMoney(p.price)})` : ''}`).join('; '),
      fmtMoney(partsTotal(j)),
      String(j.notes.length),
    ]),
  ]);
}

// ---------- The folder ----------

export const QUEUE_DIR = 'MendKit Jobs';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** A short wait without giving up the thread, for retrying a read that met a rename on Windows. */
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export interface QueueOptions {
  /** A lock older than this is left over from a computer that stopped part-way, and is broken. */
  lockStaleMs?: number;
  lockWaitMs?: number;
}

export interface SaveResult {
  job: ShopJob;
  conflicts: Conflict[];
  /** True when someone else had saved since this version was opened, and their changes were merged in. */
  merged: boolean;
}

export class JobQueue {
  readonly root: string;
  readonly machine: string;
  private staleMs: number;
  private waitMs: number;

  /** `folder` is the folder the technician chose; the queue lives in its "MendKit Jobs" folder. */
  constructor(folder: string, machine = os.hostname(), o: QueueOptions = {}) {
    this.root = JobQueue.resolveRoot(folder);
    this.machine = String(machine).slice(0, 100) || 'MendKit';
    this.staleMs = o.lockStaleMs ?? 30000;
    this.waitMs = o.lockWaitMs ?? 15000;
  }

  static resolveRoot(folder: string): string {
    const abs = path.resolve(folder);
    return path.basename(abs) === QUEUE_DIR ? abs : path.join(abs, QUEUE_DIR);
  }

  get jobsDir() {
    return path.join(this.root, 'jobs');
  }
  private file(id: string) {
    return path.join(this.jobsDir, `${id}.json`);
  }
  private prev(id: string) {
    return path.join(this.jobsDir, '.prev', `${id}.json`);
  }
  private lockFile(id: string) {
    return path.join(this.root, '.locks', `${id}.lock`);
  }

  /** Creates the folders (and a note saying what they are). Safe to call every time. */
  ensure(): void {
    for (const d of [this.jobsDir, path.join(this.jobsDir, '.prev'), path.join(this.root, 'numbers'), path.join(this.root, '.locks')]) fs.mkdirSync(d, { recursive: true });
    try {
      fs.writeFileSync(path.join(this.root, 'README.txt'), 'MendKit shop job queue.\r\nOne file per job in "jobs". Every MendKit in the shop that is set to this folder reads and writes it.\r\nPlease do not edit the files by hand. Keep this folder on the shop\'s own computers or share; it holds customers\' names and contact details.\r\n', { flag: 'wx' });
    } catch {
      /* already there */
    }
  }

  /** Writes text to a file so readers see the old or the new file, never half of one. */
  private writeAtomic(target: string, text: string): void {
    const tmp = path.join(path.dirname(target), `.~mk-${path.basename(target)}-${crypto.randomBytes(6).toString('hex')}.tmp`);
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    for (let i = 0; ; i++) {
      try {
        fs.renameSync(tmp, target);
        return;
      } catch (e) {
        // Windows refuses a rename while another program has the file open for a moment.
        if (i >= 20) {
          fs.rmSync(tmp, { force: true });
          throw e;
        }
        pause(50 + i * 25);
      }
    }
  }

  private readText(file: string): string | null {
    for (let i = 0; ; i++) {
      try {
        return fs.readFileSync(file, 'utf8');
      } catch (e: any) {
        if (e?.code === 'ENOENT') return null;
        if (i >= 10) throw e;
        pause(40 + i * 20);
      }
    }
  }

  /** Holds the job's lock while `fn` runs. A lock left by a computer that stopped part-way is broken after a while. */
  async withLock<T>(id: string, fn: () => T): Promise<T> {
    const lf = this.lockFile(id);
    fs.mkdirSync(path.dirname(lf), { recursive: true });
    const until = Date.now() + this.waitMs;
    for (;;) {
      try {
        fs.writeFileSync(lf, JSON.stringify({ machine: this.machine, pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
        break;
      } catch (e: any) {
        if (e?.code !== 'EEXIST') throw e;
        try {
          if (Date.now() - fs.statSync(lf).mtimeMs > this.staleMs) {
            fs.rmSync(lf, { force: true });
            continue;
          }
        } catch {
          continue; // released meanwhile
        }
        if (Date.now() > until) throw new Error('Another MendKit is saving this job and has not finished. Wait a moment and try again. If it keeps happening, check that the shared folder is reachable from every computer.');
        await sleep(30 + Math.random() * 90);
      }
    }
    try {
      return fn();
    } finally {
      fs.rmSync(lf, { force: true });
    }
  }

  /**
   * Reads one job. A file that cannot be read (cut short part-way through a write) is replaced by the last
   * good copy, which is reported. A file with no good copy is moved to "damaged" (never deleted) and reported.
   */
  read(id: string, problems: string[] = []): ShopJob | null {
    if (!isJobId(id)) return null;
    const text = this.readText(this.file(id));
    if (text === null) return null;
    try {
      const j = cleanJob(JSON.parse(text));
      if (j.id !== id.toLowerCase()) throw new Error('id');
      return j;
    } catch {
      const prevText = this.readText(this.prev(id));
      try {
        if (prevText === null) throw new Error('none');
        const j = cleanJob(JSON.parse(prevText));
        this.writeAtomic(this.file(id), JSON.stringify(j, null, 1));
        problems.push(`Job ${j.number}'s file was cut short (a computer was switched off, or a sync program copied it, while it was being saved). The copy from ${new Date(j.updated).toLocaleString()} was put back; changes saved after that are lost.`);
        return j;
      } catch {
        const dir = path.join(this.root, 'damaged');
        fs.mkdirSync(dir, { recursive: true });
        const to = path.join(dir, `${id}-${Date.now()}.json`);
        try {
          fs.renameSync(this.file(id), to);
        } catch {
          /* someone else moved it */
        }
        problems.push(`A job file could not be read and there is no earlier copy. It was moved to ${to}; open it in a text editor to see what can be saved.`);
        return null;
      }
    }
  }

  /**
   * Every job, with problems found on the way: damaged files put back, copies a sync program made merged in,
   * two jobs with the same number, and MendKit's own temporary files left by a computer that stopped.
   */
  async list(): Promise<{ jobs: ShopJob[]; problems: string[] }> {
    this.ensure();
    const problems: string[] = [];
    const names = fs.readdirSync(this.jobsDir);
    const jobs = new Map<string, ShopJob>();
    for (const n of names) {
      const m = /^([0-9a-f-]{36})\.json$/i.exec(n);
      if (m && isJobId(m[1])) {
        const j = this.read(m[1], problems);
        if (j) jobs.set(j.id, j);
      }
    }
    for (const n of names) {
      if (n.startsWith('.') || !n.toLowerCase().endsWith('.json') || /^([0-9a-f-]{36})\.json$/i.test(n)) continue;
      // A copy a sync program made when two computers changed the job at once.
      let copy: ShopJob;
      try {
        copy = cleanJob(JSON.parse(fs.readFileSync(path.join(this.jobsDir, n), 'utf8')));
      } catch {
        continue;
      }
      const done = path.join(this.root, 'merged-copies');
      fs.mkdirSync(done, { recursive: true });
      const merged = await this.withLock(copy.id, () => {
        const main = this.read(copy.id, problems);
        const j = main ? mergeCopies(main, copy) : copy;
        j.rev += 1;
        this.writeAtomic(this.file(j.id), JSON.stringify(j, null, 1));
        fs.renameSync(path.join(this.jobsDir, n), path.join(done, `${Date.now()}-${n}`));
        return j;
      });
      jobs.set(merged.id, merged);
      problems.push(`Job ${merged.number}: a copy the sync program made ("${n}") was merged in and moved to "merged-copies".`);
    }
    // Leftovers from a computer that stopped part-way through a save: MendKit's own temporary files only.
    for (const n of names) {
      if (!/^\.~mk-.*\.tmp$/.test(n)) continue;
      const f = path.join(this.jobsDir, n);
      try {
        if (Date.now() - fs.statSync(f).mtimeMs > 10 * 60000) fs.rmSync(f, { force: true });
      } catch {
        /* gone */
      }
    }
    const byNumber = new Map<number, ShopJob[]>();
    for (const j of jobs.values()) byNumber.set(j.number, [...(byNumber.get(j.number) ?? []), j]);
    for (const [n, js] of byNumber) if (js.length > 1) problems.push(`${js.length} jobs have the number ${n} (made on different computers while the shared folder was not reachable): ${js.map((j) => j.customer.name || 'no name').join(', ')}. Scan the label or search by name to open the right one.`);
    return { jobs: [...jobs.values()], problems };
  }

  /** The next free job number, claimed so another computer cannot take it at the same moment. */
  private claimNumber(id: string): number {
    const dir = path.join(this.root, 'numbers');
    fs.mkdirSync(dir, { recursive: true });
    let n = 1 + Math.max(0, ...fs.readdirSync(dir).map((x) => Number(x)).filter((x) => Number.isInteger(x)));
    for (;;) {
      try {
        fs.writeFileSync(path.join(dir, String(n)), id, { flag: 'wx' });
        return n;
      } catch (e: any) {
        if (e?.code !== 'EEXIST') throw e;
        n++;
      }
    }
  }

  /** A new job, checked in now, with the next number. */
  async create(input: Partial<ShopJob>, by: string): Promise<ShopJob> {
    this.ensure();
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    const j = cleanJob({ ...input, id, created: now, createdBy: this.machine, status: input.status ?? 'checked-in', notes: [], time: [], parts: [], history: [], removed: [], rev: 1, updated: now, updatedBy: this.machine });
    j.technician = j.technician || str(by, 80);
    if (!j.customer.name.trim()) throw new Error('Enter the customer\'s name.');
    const pw = passwordFields(j);
    if (pw.length) throw new Error(passwordMessage(pw));
    for (const f of SCALAR_FIELDS) j.fieldTimes[f] = now;
    j.history.push({ id: crypto.randomUUID(), at: now, by: str(by, 80), text: `Checked in on ${this.machine}` });
    return this.withLock(id, () => {
      j.number = this.claimNumber(id);
      this.writeAtomic(this.file(id), JSON.stringify(j, null, 1));
      return j;
    });
  }

  /**
   * Saves `mine`, which the technician edited from `base`. If nobody else saved in between it is written as
   * it is. Otherwise their changes are merged in; fields both changed come back as conflicts, and nothing is
   * written until the technician chooses (`resolve`) for each.
   */
  async save(base: ShopJob, mine: ShopJob, by: string, resolve: Partial<Record<ScalarField, 'mine' | 'theirs'>> = {}): Promise<SaveResult> {
    const b = cleanJob(base);
    const m = cleanJob(mine);
    if (b.id !== m.id) throw new Error('These are two different jobs.');
    const pw = passwordFields(m);
    if (pw.length) throw new Error(passwordMessage(pw));
    const now = new Date().toISOString();
    const who = str(by, 80);
    // Removed items become tombstones, so a merge with an older copy does not bring them back.
    const keep = new Set([...m.notes, ...m.parts, ...m.time].map((x) => x.id));
    for (const x of [...b.notes, ...b.parts, ...b.time]) if (!keep.has(x.id) && !m.removed.includes(x.id)) m.removed.push(x.id);
    for (const f of SCALAR_FIELDS) if (!same(getField(b, f), getField(m, f))) m.fieldTimes[f] = now;
    if (m.status !== b.status) m.history.push({ id: crypto.randomUUID(), at: now, by: who, text: `Status: ${STATUS_LABEL[m.status]}` });
    if (m.computer.checkinId && (m.computer.checkinId !== b.computer.checkinId || m.computer.computerId !== b.computer.computerId)) m.history.push({ id: crypto.randomUUID(), at: now, by: who, text: `Linked to the computer ${m.computer.hostname || m.computer.model || ''}`.trim() });
    return this.withLock(m.id, () => {
      const theirs = this.read(m.id);
      if (!theirs) throw new Error(`Job ${m.number} is no longer in the shared folder. It may have been moved or the folder is not reachable.`);
      let out: ShopJob;
      let conflicts: Conflict[] = [];
      const merged = theirs.rev !== b.rev;
      if (!merged) out = m;
      else {
        ({ job: out, conflicts } = mergeJobs(b, m, theirs, resolve));
        if (conflicts.length) return { job: theirs, conflicts, merged };
      }
      out.rev = theirs.rev + 1;
      out.updated = now;
      out.updatedBy = this.machine;
      // Keep the version being replaced, in case this write is cut short.
      const cur = this.readText(this.file(m.id));
      if (cur !== null) this.writeAtomic(this.prev(m.id), cur);
      this.writeAtomic(this.file(m.id), JSON.stringify(out, null, 1));
      return { job: out, conflicts: [], merged };
    });
  }

  async find(ref: { id: string } | { number: number }): Promise<ShopJob[]> {
    if ('id' in ref) {
      const j = this.read(ref.id);
      return j ? [j] : [];
    }
    return (await this.list()).jobs.filter((j) => j.number === ref.number);
  }

  /** Settings every MendKit using this folder shares: the diagnostic fee and the label size. */
  readShared(): { fee: string; labelSize: LabelSize } {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(this.root, 'shop.json'), 'utf8'));
      return { fee: str(j.fee, 200), labelSize: (LABEL_SIZES as readonly string[]).includes(j.labelSize) ? j.labelSize : 'small' };
    } catch {
      return { fee: '', labelSize: 'small' };
    }
  }
  writeShared(s: { fee: string; labelSize: string }): void {
    this.ensure();
    this.writeAtomic(path.join(this.root, 'shop.json'), JSON.stringify({ fee: str(s.fee, 200), labelSize: (LABEL_SIZES as readonly string[]).includes(s.labelSize) ? s.labelSize : 'small' }, null, 1));
  }
}

export const LABEL_SIZES = ['small', 'address', 'sheet'] as const;
export type LabelSize = (typeof LABEL_SIZES)[number];

export function passwordMessage(fields: string[]): string {
  return `${fields.join(', ')} ${fields.length === 1 ? 'looks' : 'look'} like ${fields.length === 1 ? 'it holds' : 'they hold'} a password or PIN. MendKit does not keep passwords: the customer writes theirs by hand on the paper intake form. Take it out and save again.`;
}
