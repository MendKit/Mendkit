/**
 * Before-and-after snapshot of a customer's computer, taken at check-in and again before hand-back:
 * programs, accounts, security settings, startup items, printers, devices with a problem, and a list of
 * the files in the customer's folders (names and sizes only, never what is inside them). Comparing the two
 * shows what the repair changed and proves that no file went missing. This file holds the comparison and
 * the file walker (no Electron, so both can be tested anywhere); src/main/jobprobe.ts reads the computer.
 * Nothing here changes anything.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

export type SecurityKey = 'firewall' | 'antivirus' | 'encryption' | 'autoLogin' | 'activated' | 'gatekeeper' | 'sip' | 'uac';

/** How each security setting is named, and which value is the safe one. */
/** The name without its explanation in brackets, for a sentence under a title that already has it. */
export const shortName = (key: SecurityKey): string => SECURITY[key].name.replace(/ \(.*\)$/, '');

export const SECURITY: Record<SecurityKey, { name: string; good: boolean }> = {
  firewall: { name: 'The firewall', good: true },
  antivirus: { name: 'Antivirus protection', good: true },
  encryption: { name: 'Drive encryption', good: true },
  autoLogin: { name: 'Automatic sign-in', good: false },
  activated: { name: 'Windows activation', good: true },
  gatekeeper: { name: 'Gatekeeper (the check on downloaded apps)', good: true },
  sip: { name: 'System Integrity Protection', good: true },
  uac: { name: 'The permission prompt (UAC)', good: true },
};

export interface FolderSpec {
  /** "documents" for the account MendKit runs in, "ann:documents" for another account. */
  id: string;
  label: string;
  root: string;
}

export interface FolderStat extends FolderSpec {
  files: number;
  bytes: number;
  /** Not listed completely: see `skipped`. */
  partial: boolean;
  /**
   * Folders inside it (relative, forward slashes) that were not listed, because they could not be read or
   * the walk stopped before reaching them. '' stands for the whole folder. Files under these are not compared.
   */
  skipped?: string[];
  /** Set when the folder could not be read at all, or stopped answering part-way (a drive removed). */
  error?: string;
}

export interface MachineSnapshot {
  at: string;
  host: string;
  user: string;
  os: string;
  /** Program name to version ('' when the version is not known). */
  apps: Record<string, string> | null;
  startup: string[] | null;
  accounts: string[] | null;
  admins: string[] | null;
  printers: string[] | null;
  /** Devices with a problem (Windows Device Manager errors, Linux devices without a driver). */
  devices: string[] | null;
  security: Partial<Record<SecurityKey, boolean | null>>;
  freeGb: number | null;
  driveHealthy: boolean | null;
  batteryPercent: number | null;
  folders: FolderStat[];
  files: number;
  partial: boolean;
}

export interface Change {
  id: string;
  level: 'good' | 'info' | 'attention' | 'problem';
  title: string;
  message: string;
  items?: string[];
}

/** Files that change by themselves or are rebuilt by the system: never counted, never missed. */
export const JUNK_FILE = /^(\.DS_Store|\.localized|desktop\.ini|thumbs\.db|ehthumbs\.db|\.directory|Icon\r)$|^~\$|^\._|^\.~lock\..*#$/i;
/** Mac packages that look like folders (a Photos library, an app): listed as one item, not walked. */
export const BUNDLE = /\.(photoslibrary|photolibrary|migratedphotolibrary|musiclibrary|tvlibrary|imovielibrary|fcpbundle|aplibrary|lrlibrary|app|band|logicx|pages|numbers|key|rtfd|bundle)$/i;

/** The few file system calls the walkers make. Tests pass their own to stand in for a locked folder or a pulled drive. */
export interface WalkFs {
  readdir(dir: string): Promise<Pick<fs.Dirent, 'name' | 'isDirectory' | 'isFile' | 'isSymbolicLink'>[]>;
  size(file: string): Promise<number>;
  /** True when the path is a folder that can be read now. */
  readable(dir: string): Promise<boolean>;
}

export const realFs: WalkFs = {
  readdir: (d) => fs.promises.readdir(d, { withFileTypes: true }),
  size: async (f) => (await fs.promises.lstat(f)).size,
  readable: async (d) => {
    try {
      if (!(await fs.promises.stat(d)).isDirectory()) return false;
      await fs.promises.access(d, fs.constants.R_OK);
      return true;
    } catch {
      return false;
    }
  },
};

export interface WalkOptions {
  maxFiles?: number;
  /** Time in milliseconds after which the walk stops and the result is marked partial. */
  maxMs?: number;
  cancelled?: () => boolean;
  onProgress?: (files: number, folder: string) => void;
  fsx?: WalkFs;
}

export interface FileList {
  /** "folder id/relative/path" (forward slashes) to size in bytes; -1 for a package listed as one item. */
  files: Map<string, number>;
  folders: FolderStat[];
  partial: boolean;
}

export class Cancelled extends Error {
  constructor() {
    super('Stopped. Nothing was saved.');
  }
}

/** More unlisted folders than this and the whole folder is treated as not listed. */
const MAX_SKIPPED = 2000;

/**
 * Lists every file under each folder with its size. Symbolic links and junctions are not followed, so a
 * link to another drive or back up the tree cannot loop or reach outside the customer's folders. A folder
 * that is the root of another listed folder is skipped (OneDrive holding Documents is listed once).
 * A folder inside that cannot be read is noted in `skipped`, not taken as empty; a folder that stops
 * answering part-way (its drive removed) gets an error and none of its files, rather than half of them.
 */
export async function walkFolders(specs: FolderSpec[], opts: WalkOptions = {}): Promise<FileList> {
  const fsx = opts.fsx ?? realFs;
  const maxFiles = opts.maxFiles ?? 400000;
  const until = Date.now() + (opts.maxMs ?? 4 * 60000);
  const files = new Map<string, number>();
  const roots = new Set(specs.map((s) => path.resolve(s.root)));
  const folders: FolderStat[] = [];
  let stopped = false;
  let tick = 0;
  for (const spec of specs) {
    const stat: FolderStat = { ...spec, files: 0, bytes: 0, partial: false };
    folders.push(stat);
    if (stopped) {
      stat.partial = true;
      stat.skipped = [''];
      continue;
    }
    if (!(await fsx.readable(spec.root))) {
      stat.error = 'could not be read';
      continue;
    }
    const skipped: string[] = [];
    const mine: string[] = [];
    const stack: string[] = [''];
    while (stack.length) {
      if (opts.cancelled?.()) throw new Cancelled();
      if (files.size >= maxFiles || Date.now() > until) {
        stopped = true;
        skipped.push(...stack);
        break;
      }
      const rel = stack.pop()!;
      const dir = path.join(spec.root, rel);
      let entries: Awaited<ReturnType<WalkFs['readdir']>>;
      try {
        entries = await fsx.readdir(dir);
      } catch {
        if (rel === '' || !(await fsx.readable(spec.root))) {
          stat.error = rel === '' ? 'could not be read' : 'stopped answering during the check';
          break;
        }
        skipped.push(rel);
        continue;
      }
      for (const e of entries) {
        if (JUNK_FILE.test(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        const full = path.join(dir, e.name);
        if (e.isSymbolicLink()) continue;
        if (e.isDirectory()) {
          if (roots.has(path.resolve(full))) continue;
          if (BUNDLE.test(e.name)) {
            files.set(`${spec.id}/${r}`, -1);
            mine.push(`${spec.id}/${r}`);
            stat.files++;
            continue;
          }
          stack.push(r);
        } else if (e.isFile()) {
          let size = 0;
          try {
            size = await fsx.size(full);
          } catch {
            /* gone or locked: still listed, as size 0 */
          }
          files.set(`${spec.id}/${r}`, size);
          mine.push(`${spec.id}/${r}`);
          stat.files++;
          stat.bytes += size;
        }
      }
      if (++tick % 200 === 0) opts.onProgress?.(files.size, spec.label);
    }
    if (stat.error) {
      // Half a list would look like files gone missing: drop what was read and report the folder instead.
      for (const k of mine) files.delete(k);
      stat.files = 0;
      stat.bytes = 0;
      continue;
    }
    if (skipped.length) {
      stat.partial = true;
      stat.skipped = skipped.length > MAX_SKIPPED ? [''] : skipped.sort();
    }
  }
  opts.onProgress?.(files.size, '');
  return { files, folders, partial: folders.some((f) => f.partial) };
}

/** The file list as a compact gzip file, so a large list takes little room in MendKit's data folder. */
export function packFiles(files: Map<string, number>): Buffer {
  return zlib.gzipSync(Buffer.from(JSON.stringify([...files]), 'utf8'));
}
export function unpackFiles(data: Buffer): Map<string, number> {
  const arr = JSON.parse(zlib.gunzipSync(data).toString('utf8'));
  if (!Array.isArray(arr)) throw new Error('not a file list');
  return new Map(arr.filter((x: unknown) => Array.isArray(x) && typeof x[0] === 'string' && typeof x[1] === 'number') as [string, number][]);
}

export interface FileComparison {
  kept: number;
  /** In the check-in list and nowhere now. May be cut short when saved: missingCount has the real number. */
  missing: string[];
  missingCount?: number;
  /** Not where it was, but a file with the same name and size is in another folder now. */
  moved: string[];
  movedCount?: number;
  changed: number;
  added: number;
  /** Files in the check-in list that sit in a folder that could not be listed this time (or last time): not compared. */
  unchecked: number;
  /** Folders that were not listed completely, so some of their files were not compared. */
  incomplete: string[];
  /** Folders that held files at check-in and cannot be read now (gone, no longer allowed, or the drive removed). */
  unreadable: string[];
}

const baseName = (k: string) => k.slice(k.lastIndexOf('/') + 1);
const folderOf = (k: string) => k.slice(0, k.indexOf('/'));

/** For each folder id: 'all' when none of it can be compared, else the set of its subfolders that were not listed. */
function notListed(folders: FolderStat[]): Map<string, 'all' | Set<string>> {
  const out = new Map<string, 'all' | Set<string>>();
  for (const f of folders) {
    if (f.error || f.skipped?.includes('')) out.set(f.id, 'all');
    else if (f.skipped?.length) out.set(f.id, new Set(f.skipped));
  }
  return out;
}

/** True when this file lies in a folder that was not listed (either time), so it cannot be compared. */
function unknownIn(k: string, lists: Map<string, 'all' | Set<string>>[], known: Set<string>[]): boolean {
  const id = folderOf(k);
  for (const known1 of known) if (!known1.has(id)) return true;
  for (const l of lists) {
    const s = l.get(id);
    if (!s) continue;
    if (s === 'all') return true;
    let rel = k.slice(id.length + 1);
    for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/')) {
      rel = rel.slice(0, i);
      if (s.has(rel)) return true;
    }
  }
  return false;
}

type Listing = FileList | { files: Map<string, number>; folders: FolderStat[] };

export function compareFiles(before: Listing, after: Listing): FileComparison {
  const lists = [notListed(before.folders), notListed(after.folders)];
  const known = [new Set(before.folders.map((f) => f.id)), new Set(after.folders.map((f) => f.id))];
  const unknown = (k: string) => unknownIn(k, lists, known);
  // A folder that was read at check-in and cannot be read now is reported as a whole, rather than as every file in it gone.
  const unreadable = after.folders.filter((f) => f.error && before.folders.some((b) => b.id === f.id && !b.error && b.files > 0)).map((f) => f.label);
  const gone = new Set(after.folders.filter((f) => unreadable.includes(f.label)).map((f) => f.id));
  const lost = before.folders.filter((b) => !b.error && b.files > 0 && !known[1].has(b.id)).map((b) => b.label);
  const incomplete = [...new Set([...before.folders, ...after.folders].filter((f) => (f.partial || f.error) && !unreadable.includes(f.label)).map((f) => f.label).concat(lost))];
  const newOnes = new Map<string, number>();
  for (const [k, size] of after.files) {
    if (before.files.has(k) || unknown(k)) continue;
    const key = `${baseName(k).toLowerCase()}|${size}`;
    newOnes.set(key, (newOnes.get(key) ?? 0) + 1);
  }
  const out: FileComparison = { kept: 0, missing: [], moved: [], changed: 0, added: 0, unchecked: 0, unreadable, incomplete };
  for (const [k, size] of before.files) {
    const now = after.files.get(k);
    if (now !== undefined) {
      out.kept++;
      if (now !== size && size >= 0) out.changed++;
      continue;
    }
    if (unknown(k)) {
      if (!gone.has(folderOf(k))) out.unchecked++;
      continue;
    }
    const key = `${baseName(k).toLowerCase()}|${size}`;
    const n = newOnes.get(key) ?? 0;
    if (n > 0) {
      newOnes.set(key, n - 1);
      out.moved.push(k);
    } else out.missing.push(k);
  }
  for (const k of after.files.keys()) if (!before.files.has(k) && !unknown(k)) out.added++;
  out.added -= out.moved.length;
  return out;
}

/** The comparison as it is kept in MendKit's job record: long lists cut short, with their real length. */
export function trimComparison(c: FileComparison, keep = 2000): FileComparison {
  return { ...c, missing: c.missing.slice(0, keep), missingCount: c.missingCount ?? c.missing.length, moved: c.moved.slice(0, Math.min(keep, 500)), movedCount: c.movedCount ?? c.moved.length };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const listDiff = (a: string[] | null, b: string[] | null) => (a && b ? { gone: a.filter((x) => !b.includes(x)), added: b.filter((x) => !a.includes(x)) } : { gone: [], added: [] });
/** Turns "documents/Taxes/2024.pdf" into "Documents/Taxes/2024.pdf" using the folder labels. */
export function fileLabel(k: string, folders: FolderStat[]): string {
  const id = folderOf(k);
  return `${folders.find((f) => f.id === id)?.label ?? id}/${k.slice(id.length + 1)}`;
}

const ORDER = ['problem', 'attention', 'info', 'good'];

/**
 * Who reads the comparison: the technician at hand-back (what to do before it goes home), an owner who took
 * their own snapshot in simple mode (what to do themselves), or the customer reading the job report (what
 * was found, without instructions meant for the technician).
 */
export type Audience = 'technician' | 'owner' | 'customer';

/** What changed between the first snapshot and now, in plain words, worst first. */
export function compareSnapshots(before: MachineSnapshot, after: MachineSnapshot, files?: FileComparison | null, audience: Audience = 'technician'): Change[] {
  const out: Change[] = [];
  const add = (c: Change) => out.push(c);
  const tech = audience === 'technician';
  const owner = audience === 'owner';
  const since = owner ? 'the snapshot' : 'check-in';
  const atFirst = owner ? 'when the snapshot was taken' : 'at check-in';
  const theirs = tech ? "the customer's folders" : 'your folders';
  const s = (n: number, one: string, many: string) => (n === 1 ? one : many);

  if (files) {
    const folders = [...after.folders, ...before.folders];
    const missing = files.missingCount ?? files.missing.length;
    const moved = files.movedCount ?? files.moved.length;
    if (files.unreadable.length) {
      const n = files.unreadable.length;
      add({ id: 'folders-unreadable', level: 'problem', title: 'Folders that cannot be read now', message: `${files.unreadable.join(', ')} held files ${atFirst} and cannot be read now.${tech ? ` Check ${s(n, 'it is', 'they are')} still there, and that ${s(n, 'its', 'their')} drive is connected, before handing the computer back.` : owner ? ` If ${s(n, 'it is', 'they are')} on an external drive, connect it and compare again.` : ''}`, items: files.unreadable });
    }
    if (missing) {
      const was = s(missing, 'was', 'were');
      const is = s(missing, 'is', 'are');
      const advice = tech ? ` Find ${s(missing, 'it', 'them')} before handing the computer back, and restore from your backup if needed.` : owner ? ` Look in the Recycle Bin (the Trash on a Mac) first, then in a backup if you have one.` : '';
      add({ id: 'files-missing', level: 'problem', title: `Files missing since ${since}`, message: `${plural(missing, 'file')} that ${was} in ${theirs} ${atFirst} ${is} not there now.${advice}`, items: files.missing.slice(0, 300).map((k) => fileLabel(k, folders)) });
    } else if (!files.unreadable.length) {
      const n = files.kept + moved;
      add({ id: 'files-kept', level: 'good', title: tech ? 'Customer files' : 'Your files', message: `${n === 1 ? 'The 1 file' : `All ${plural(n, 'file')}`} ${files.unchecked ? 'that could be compared' : `that ${s(n, 'was', 'were')} in ${theirs} ${atFirst}`} ${s(n, 'is', 'are')} still there${moved ? ` (${plural(moved, 'file')} in another folder now)` : ''}.` });
    }
    if (moved) add({ id: 'files-moved', level: 'info', title: 'Files moved', message: `${plural(moved, 'file')} moved to another folder (a file with the same name and size is there now).`, items: files.moved.slice(0, 100).map((k) => fileLabel(k, folders)) });
    if (files.changed || files.added) add({ id: 'files-changed', level: 'info', title: 'Files changed or added', message: [files.changed ? `${plural(files.changed, 'file')} changed size` : '', files.added ? `${plural(files.added, 'new file')}` : ''].filter(Boolean).join(', ') + ` since ${since}. Using the computer, updates and downloads do this.` });
    if (files.incomplete.length) add({ id: 'files-incomplete', level: 'info', title: 'Not every folder was compared', message: `These folders were too large to list completely, or part of them could not be read: ${files.incomplete.join(', ')}.${files.unchecked ? ` ${plural(files.unchecked, 'file')} in them could not be compared.` : ''}`, items: files.incomplete });
  }

  if (before.apps && after.apps) {
    const gone = Object.keys(before.apps).filter((n) => !(n in after.apps!)).sort();
    const added = Object.keys(after.apps).filter((n) => !(n in before.apps!)).sort();
    const updated = Object.keys(after.apps).filter((n) => n in before.apps! && before.apps![n] && after.apps![n] && before.apps![n] !== after.apps![n]).sort();
    const need = tech ? ` Make sure the customer did not need ${s(gone.length, 'it', 'them')}.` : owner ? ` If you still need ${s(gone.length, 'it', 'them')}, install ${s(gone.length, 'it', 'them')} again.` : '';
    if (gone.length) add({ id: 'apps-removed', level: 'attention', title: `Programs removed since ${since}`, message: `${plural(gone.length, 'program')} that ${s(gone.length, 'was', 'were')} installed ${atFirst} ${s(gone.length, 'is', 'are')} gone.${need}`, items: gone });
    if (added.length) add({ id: 'apps-added', level: 'info', title: 'Programs added', message: `${plural(added.length, 'program')} installed since ${since}.${tech ? ' Remove any the customer does not need.' : ''}`, items: added });
    if (updated.length) add({ id: 'apps-updated', level: 'info', title: 'Programs updated', message: `${plural(updated.length, 'program')} updated since ${since}.`, items: updated.map((n) => `${n}: ${before.apps![n]} to ${after.apps![n]}`) });
  }

  const acc = listDiff(before.accounts, after.accounts);
  if (acc.added.length) add({ id: 'accounts-added', level: tech || owner ? 'attention' : 'info', title: 'New accounts on the computer', message: `${acc.added.join(', ')} ${s(acc.added.length, 'was', 'were')} added since ${since}.${tech ? ' Remove any account made for the repair.' : owner ? ' Ask whoever worked on the computer whether they added it.' : ''}`, items: acc.added });
  if (acc.gone.length) add({ id: 'accounts-removed', level: 'attention', title: 'Accounts removed', message: `${acc.gone.join(', ')} ${s(acc.gone.length, 'was', 'were')} on the computer ${atFirst} and ${s(acc.gone.length, 'is', 'are')} not now (or ${s(acc.gone.length, 'is', 'are')} turned off).`, items: acc.gone });
  const adm = listDiff(before.admins, after.admins);
  if (adm.added.length) add({ id: 'admins-added', level: 'attention', title: 'New administrators', message: `${adm.added.join(', ')} can now change everything on this computer.${tech ? ' Take that away again if it was only for the repair.' : ''}`, items: adm.added });

  const dev = listDiff(before.devices, after.devices);
  if (dev.added.length) add({ id: 'devices-new', level: 'problem', title: 'Devices with a new problem', message: `${plural(dev.added.length, 'device')} that worked ${atFirst} ${s(dev.added.length, 'has', 'have')} a problem now.`, items: dev.added });
  if (dev.gone.length) add({ id: 'devices-fixed', level: 'good', title: 'Devices fixed', message: `${plural(dev.gone.length, 'device')} that had a problem ${atFirst} ${s(dev.gone.length, 'works', 'work')} now.`, items: dev.gone });

  const pr = listDiff(before.printers, after.printers);
  if (pr.gone.length) add({ id: 'printers-removed', level: 'attention', title: 'Printers removed', message: `${pr.gone.join(', ')} ${s(pr.gone.length, 'was', 'were')} set up ${atFirst} and ${s(pr.gone.length, 'is', 'are')} not now.${tech ? ` Add ${s(pr.gone.length, 'it', 'them')} back if the customer still uses ${s(pr.gone.length, 'it', 'them')}.` : ''}`, items: pr.gone });
  if (pr.added.length) add({ id: 'printers-added', level: 'info', title: 'Printers added', message: `${pr.added.join(', ')}.`, items: pr.added });

  const st = listDiff(before.startup, after.startup);
  if (st.gone.length || st.added.length)
    add({ id: 'startup', level: 'info', title: 'Programs that start with the computer', message: [st.gone.length ? `${plural(st.gone.length, 'item')} no longer ${s(st.gone.length, 'starts', 'start')} with the computer` : '', st.added.length ? `${plural(st.added.length, 'new item')} ${s(st.added.length, 'starts', 'start')} with it` : ''].filter(Boolean).join('; ') + '.', items: [...st.gone.map((x) => `No longer starts: ${x}`), ...st.added.map((x) => `Now starts: ${x}`)] });

  for (const key of Object.keys(SECURITY) as SecurityKey[]) {
    const b = before.security[key];
    const a = after.security[key];
    if (typeof a !== 'boolean' || typeof b !== 'boolean' || a === b) continue;
    const sec = { ...SECURITY[key], short: shortName(key) };
    if (a === sec.good) add({ id: `security-${key}`, level: 'good', title: sec.name, message: `${sec.short} ${key === 'autoLogin' ? 'is off now' : key === 'activated' ? 'is done now' : 'is on now'} (it was ${key === 'autoLogin' ? 'on' : key === 'activated' ? 'not activated' : 'off'} ${atFirst}).` });
    else if (key === 'autoLogin') add({ id: `security-${key}`, level: 'problem', title: sec.name, message: `Automatic sign-in was turned on since ${since}, so anyone who turns the computer on gets in.${tech ? ' Turn it off unless the customer asked for it.' : ''}` });
    else add({ id: `security-${key}`, level: 'problem', title: sec.name, message: `${sec.short} was ${key === 'activated' ? 'done' : 'on'} ${atFirst} and is ${key === 'activated' ? 'not' : 'off'} now.${tech ? ' Put it back before handing the computer back.' : owner ? ' Turn it back on, or ask whoever worked on the computer why it is off.' : ''}` });
  }

  if (before.driveHealthy === true && after.driveHealthy === false) add({ id: 'drive', level: 'problem', title: 'Drive health', message: `The drive was healthy ${atFirst} and reports a problem now.${tech ? " Back up the customer's files and plan a replacement." : ' Back up your files now.'}` });
  if (before.freeGb !== null && after.freeGb !== null && Math.abs(after.freeGb - before.freeGb) >= 1)
    add({ id: 'space', level: 'info', title: 'Free space', message: `${before.freeGb} GB free ${atFirst}, ${after.freeGb} GB now.` });
  return out.sort((x, y) => ORDER.indexOf(x.level) - ORDER.indexOf(y.level));
}

/** One line about a snapshot for the screen: when, and what it holds. */
export function snapshotLine(s: MachineSnapshot): string {
  const parts = [];
  if (s.apps) parts.push(plural(Object.keys(s.apps).length, 'program'));
  parts.push(`${plural(s.files, 'file')} in ${plural(s.folders.filter((f) => !f.error).length, 'folder')}`);
  if (s.accounts) parts.push(plural(s.accounts.length, 'account'));
  if (s.printers) parts.push(plural(s.printers.length, 'printer'));
  return `${new Date(s.at).toLocaleString()}: ${parts.join(', ')}${s.partial ? ' (some folders only partly listed)' : ''}.`;
}
