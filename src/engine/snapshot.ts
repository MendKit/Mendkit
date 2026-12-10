/**
 * Before-and-after snapshot of a customer's computer, taken at check-in and again before hand-back:
 * programs, accounts, security settings, startup items, printers, devices with a problem, and a list of
 * the files in the customer's folders. Comparing the two shows what the repair changed and proves that
 * no file went missing. This file holds the comparison and the file walker (no Electron, so both can be
 * tested anywhere); src/main/job.ts reads the computer. Nothing here changes anything.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as zlib from 'zlib';

export type SecurityKey = 'firewall' | 'antivirus' | 'encryption' | 'autoLogin' | 'activated' | 'gatekeeper' | 'sip';

/** How each security setting is named, and which value is the safe one. */
export const SECURITY: Record<SecurityKey, { name: string; good: boolean }> = {
  firewall: { name: 'The firewall', good: true },
  antivirus: { name: 'Antivirus protection', good: true },
  encryption: { name: 'Drive encryption', good: true },
  autoLogin: { name: 'Automatic sign-in', good: false },
  activated: { name: 'Windows activation', good: true },
  gatekeeper: { name: 'Gatekeeper (the check on downloaded apps)', good: true },
  sip: { name: 'System Integrity Protection', good: true },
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
  /** The walk stopped early in this folder (too many files or too long), so it was not listed completely. */
  partial: boolean;
  /** Set when the folder could not be read at all. */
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

export interface WalkOptions {
  maxFiles?: number;
  /** Time in milliseconds after which the walk stops and the result is marked partial. */
  maxMs?: number;
  cancelled?: () => boolean;
  onProgress?: (files: number, folder: string) => void;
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

/**
 * Lists every file under each folder with its size. Symbolic links and junctions are not followed, so a
 * link to another drive or back up the tree cannot loop or reach outside the customer's folders. A folder
 * that is the root of another listed folder is skipped (OneDrive holding Documents is listed once).
 */
export async function walkFolders(specs: FolderSpec[], opts: WalkOptions = {}): Promise<FileList> {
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
      continue;
    }
    try {
      if (!fs.statSync(spec.root).isDirectory()) throw new Error('not a folder');
      fs.accessSync(spec.root, fs.constants.R_OK);
    } catch {
      stat.error = 'could not be read';
      continue;
    }
    const stack: string[] = [''];
    while (stack.length) {
      if (opts.cancelled?.()) throw new Cancelled();
      if (files.size >= maxFiles || Date.now() > until) {
        stopped = true;
        stat.partial = true;
        break;
      }
      const rel = stack.pop()!;
      const dir = path.join(spec.root, rel);
      let entries: fs.Dirent[];
      try {
        entries = await fs.promises.readdir(dir, { withFileTypes: true });
      } catch {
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
            stat.files++;
            continue;
          }
          stack.push(r);
        } else if (e.isFile()) {
          let size = 0;
          try {
            size = (await fs.promises.lstat(full)).size;
          } catch {
            /* gone or locked: still listed, as size 0 */
          }
          files.set(`${spec.id}/${r}`, size);
          stat.files++;
          stat.bytes += size;
        }
      }
      if (++tick % 200 === 0) opts.onProgress?.(files.size, spec.label);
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
  /** In the check-in list and nowhere now. */
  missing: string[];
  /** Not where it was, but a file with the same name and size is in another folder now. */
  moved: string[];
  changed: number;
  added: number;
  /** Folders that were not listed completely, so files in them were not compared. */
  incomplete: string[];
  /** Folders that held files at check-in and cannot be read now (gone, or no longer allowed). */
  unreadable: string[];
}

const baseName = (k: string) => k.slice(k.lastIndexOf('/') + 1);

export function compareFiles(before: FileList | { files: Map<string, number>; folders: FolderStat[] }, after: FileList | { files: Map<string, number>; folders: FolderStat[] }): FileComparison {
  // A folder only partly listed either time is not compared. One that was read at check-in and cannot be
  // read now is reported as a whole, rather than as every file in it gone.
  const skip = new Set([...before.folders.filter((f) => f.partial || f.error), ...after.folders.filter((f) => f.partial || f.error)].map((f) => f.id));
  const unreadable = after.folders.filter((f) => f.error && before.folders.some((b) => b.id === f.id && !b.error && b.files > 0)).map((f) => f.label);
  const folderOf = (k: string) => k.slice(0, k.indexOf('/'));
  const newOnes = new Map<string, number>();
  for (const [k, size] of after.files) if (!before.files.has(k)) newOnes.set(`${baseName(k).toLowerCase()}|${size}`, (newOnes.get(`${baseName(k).toLowerCase()}|${size}`) ?? 0) + 1);
  const out: FileComparison = { kept: 0, missing: [], moved: [], changed: 0, added: 0, unreadable, incomplete: [...new Set([...before.folders, ...after.folders].filter((f) => f.partial || (f.error && !unreadable.includes(f.label))).map((f) => f.label))] };
  for (const [k, size] of before.files) {
    const now = after.files.get(k);
    if (now !== undefined) {
      out.kept++;
      if (now !== size && size >= 0) out.changed++;
      continue;
    }
    if (skip.has(folderOf(k))) continue;
    const key = `${baseName(k).toLowerCase()}|${size}`;
    const n = newOnes.get(key) ?? 0;
    if (n > 0) {
      newOnes.set(key, n - 1);
      out.moved.push(k);
    } else out.missing.push(k);
  }
  for (const k of after.files.keys()) if (!before.files.has(k)) out.added++;
  out.added -= out.moved.length;
  return out;
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const listDiff = (a: string[] | null, b: string[] | null) => (a && b ? { gone: a.filter((x) => !b.includes(x)), added: b.filter((x) => !a.includes(x)) } : { gone: [], added: [] });
/** Turns "documents/Taxes/2024.pdf" into "Documents/Taxes/2024.pdf" using the folder labels. */
export function fileLabel(k: string, folders: FolderStat[]): string {
  const id = k.slice(0, k.indexOf('/'));
  return `${folders.find((f) => f.id === id)?.label ?? id}/${k.slice(id.length + 1)}`;
}

const ORDER = ['problem', 'attention', 'info', 'good'];

/** What changed between check-in and now, in plain words, worst first. */
export function compareSnapshots(before: MachineSnapshot, after: MachineSnapshot, files?: FileComparison | null): Change[] {
  const out: Change[] = [];
  const add = (c: Change) => out.push(c);

  if (files) {
    const folders = [...after.folders, ...before.folders];
    if (files.unreadable.length) add({ id: 'folders-unreadable', level: 'problem', title: 'Folders that cannot be read now', message: `${files.unreadable.join(', ')} held files at check-in and cannot be read now. Check ${files.unreadable.length === 1 ? 'it is' : 'they are'} still there before handing the computer back.`, items: files.unreadable });
    if (files.missing.length)
      add({ id: 'files-missing', level: 'problem', title: 'Files missing since check-in', message: `${plural(files.missing.length, 'file')} that ${files.missing.length === 1 ? 'was' : 'were'} in the customer's folders at check-in ${files.missing.length === 1 ? 'is' : 'are'} not there now. Find ${files.missing.length === 1 ? 'it' : 'them'} before handing the computer back, and restore from your backup if needed.`, items: files.missing.slice(0, 300).map((k) => fileLabel(k, folders)) });
    else if (!files.unreadable.length) add({ id: 'files-kept', level: 'good', title: 'Customer files', message: `All ${plural(files.kept, 'file')} that were in the customer's folders at check-in are still there.` });
    if (files.moved.length) add({ id: 'files-moved', level: 'info', title: 'Files moved', message: `${plural(files.moved.length, 'file')} moved to another folder (the same name and size is there now).`, items: files.moved.slice(0, 100).map((k) => fileLabel(k, folders)) });
    if (files.changed || files.added) add({ id: 'files-changed', level: 'info', title: 'Files changed or added', message: [files.changed ? `${plural(files.changed, 'file')} changed size` : '', files.added ? `${plural(files.added, 'new file')}` : ''].filter(Boolean).join(', ') + ' since check-in. Using the computer, updates and downloads do this.' });
    if (files.incomplete.length) add({ id: 'files-incomplete', level: 'info', title: 'Not every folder was compared', message: `These folders were too large to list completely or could not be read, so their files were not compared: ${files.incomplete.join(', ')}.` });
  }

  if (before.apps && after.apps) {
    const gone = Object.keys(before.apps).filter((n) => !(n in after.apps!)).sort();
    const added = Object.keys(after.apps).filter((n) => !(n in before.apps!)).sort();
    const updated = Object.keys(after.apps).filter((n) => n in before.apps! && before.apps![n] && after.apps![n] && before.apps![n] !== after.apps![n]).sort();
    if (gone.length) add({ id: 'apps-removed', level: 'attention', title: 'Programs removed since check-in', message: `${plural(gone.length, 'program')} that ${gone.length === 1 ? 'was' : 'were'} installed at check-in ${gone.length === 1 ? 'is' : 'are'} gone. Make sure the customer did not need ${gone.length === 1 ? 'it' : 'them'}.`, items: gone });
    if (added.length) add({ id: 'apps-added', level: 'info', title: 'Programs added', message: `${plural(added.length, 'program')} installed since check-in. Remove any the customer does not need.`, items: added });
    if (updated.length) add({ id: 'apps-updated', level: 'info', title: 'Programs updated', message: `${plural(updated.length, 'program')} updated since check-in.`, items: updated.map((n) => `${n}: ${before.apps![n]} to ${after.apps![n]}`) });
  }

  const acc = listDiff(before.accounts, after.accounts);
  if (acc.added.length) add({ id: 'accounts-added', level: 'attention', title: 'New accounts on the computer', message: `${acc.added.join(', ')} ${acc.added.length === 1 ? 'was' : 'were'} added since check-in. Remove any account made for the repair.`, items: acc.added });
  if (acc.gone.length) add({ id: 'accounts-removed', level: 'attention', title: 'Accounts removed', message: `${acc.gone.join(', ')} ${acc.gone.length === 1 ? 'was' : 'were'} on the computer at check-in and ${acc.gone.length === 1 ? 'is' : 'are'} not now (or ${acc.gone.length === 1 ? 'is' : 'are'} turned off).`, items: acc.gone });
  const adm = listDiff(before.admins, after.admins);
  if (adm.added.length) add({ id: 'admins-added', level: 'attention', title: 'New administrators', message: `${adm.added.join(', ')} can now change everything on this computer. Take that away again if it was only for the repair.`, items: adm.added });

  const dev = listDiff(before.devices, after.devices);
  if (dev.added.length) add({ id: 'devices-new', level: 'problem', title: 'Devices with a new problem', message: `${plural(dev.added.length, 'device')} that worked at check-in ${dev.added.length === 1 ? 'has' : 'have'} a problem now.`, items: dev.added });
  if (dev.gone.length) add({ id: 'devices-fixed', level: 'good', title: 'Devices fixed', message: `${plural(dev.gone.length, 'device')} that had a problem at check-in ${dev.gone.length === 1 ? 'works' : 'work'} now.`, items: dev.gone });

  const pr = listDiff(before.printers, after.printers);
  if (pr.gone.length) add({ id: 'printers-removed', level: 'attention', title: 'Printers removed', message: `${pr.gone.join(', ')} ${pr.gone.length === 1 ? 'was' : 'were'} set up at check-in and ${pr.gone.length === 1 ? 'is' : 'are'} not now. Add ${pr.gone.length === 1 ? 'it' : 'them'} back if the customer still uses ${pr.gone.length === 1 ? 'it' : 'them'}.`, items: pr.gone });
  if (pr.added.length) add({ id: 'printers-added', level: 'info', title: 'Printers added', message: `${pr.added.join(', ')}.`, items: pr.added });

  const st = listDiff(before.startup, after.startup);
  if (st.gone.length || st.added.length)
    add({ id: 'startup', level: 'info', title: 'Programs that start with the computer', message: [st.gone.length ? `${plural(st.gone.length, 'item')} no longer ${st.gone.length === 1 ? 'starts' : 'start'} with the computer` : '', st.added.length ? `${plural(st.added.length, 'new item')} ${st.added.length === 1 ? 'starts' : 'start'} with it` : ''].filter(Boolean).join('; ') + '.', items: [...st.gone.map((s) => `No longer starts: ${s}`), ...st.added.map((s) => `Now starts: ${s}`)] });

  for (const key of Object.keys(SECURITY) as SecurityKey[]) {
    const b = before.security[key];
    const a = after.security[key];
    if (typeof a !== 'boolean' || typeof b !== 'boolean' || a === b) continue;
    const s = SECURITY[key];
    if (a === s.good) add({ id: `security-${key}`, level: 'good', title: s.name, message: `${s.name} ${key === 'autoLogin' ? 'is off now' : key === 'activated' ? 'is done now' : 'is on now'} (it was ${key === 'autoLogin' ? 'on' : key === 'activated' ? 'not activated' : 'off'} at check-in).` });
    else add({ id: `security-${key}`, level: 'problem', title: s.name, message: key === 'autoLogin' ? 'Automatic sign-in was turned on since check-in, so anyone who turns the computer on gets in. Turn it off unless the customer asked for it.' : `${s.name} was ${key === 'activated' ? 'done' : 'on'} at check-in and is ${key === 'activated' ? 'not' : 'off'} now. Put it back before handing the computer back.` });
  }

  if (before.driveHealthy === true && after.driveHealthy === false) add({ id: 'drive', level: 'problem', title: 'Drive health', message: 'The drive was healthy at check-in and reports a problem now. Back up the customer\'s files and plan a replacement.' });
  if (before.freeGb !== null && after.freeGb !== null && Math.abs(after.freeGb - before.freeGb) >= 1)
    add({ id: 'space', level: 'info', title: 'Free space', message: `${before.freeGb} GB free at check-in, ${after.freeGb} GB now.` });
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
