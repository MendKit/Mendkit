/**
 * Check a copy: compares a folder with a copy of it (files copied by hand, recovered to a USB drive, moved
 * to a new computer, a MendKit backup) and lists what did not make it across. Only reads both folders.
 *
 * Names are matched the way the copy will have them: Unicode forms are evened out (a Mac writes accents
 * differently from Windows), a name that differs only in capitals counts as the same file, a name with
 * characters Windows and USB drives cannot hold counts when it arrived with look-alikes ("：" for ":"), and
 * a file MendKit kept beside one of the same name ("name (restored).ext") counts as copied.
 * Sizes are always compared; contents, when asked, by SHA-256 with the same hashing backup and migration use.
 */
import * as fs from 'fs';
import * as path from 'path';
import { hashFile } from './backup';
import { windowsRel } from './migrate';
import { Cancelled, JUNK_FILE, realFs, WalkFs } from './snapshot';

export type Side = 'original' | 'copy';

/** The original or the copy stopped answering part-way through (a USB drive pulled out, a network drive gone). */
export class DriveGone extends Error {
  constructor(public side: Side) {
    super(side === 'copy'
      ? 'The folder with the copy stopped answering part-way through the check. Its drive may have been unplugged or gone to sleep. Connect it again and check again. Nothing was changed.'
      : 'The original folder stopped answering part-way through the check. Its drive may have been unplugged or gone to sleep. Connect it again and check again. Nothing was changed.');
  }
}

export interface Tree {
  root: string;
  /** Relative path (forward slashes, Unicode NFC) to size in bytes. */
  files: Map<string, number>;
  /** The name on disk, where it differs from the key (accents written the Mac way). */
  real: Map<string, string>;
  /** Folders inside (relative, NFC) that could not be read or were not reached. '' is all of it. */
  skipped: string[];
  /** Files that are there but whose size could not be read. */
  unreadable: Set<string>;
  bytes: number;
  /** Stopped early: more files than MendKit lists at once. */
  partial: boolean;
}

export interface TreeOptions {
  maxFiles?: number;
  cancelled?: () => boolean;
  onProgress?: (files: number) => void;
  fsx?: WalkFs;
}

/** Folders a drive keeps for itself at its top level: not part of what was copied. */
const SYSTEM_DIR = /^(\$RECYCLE\.BIN|System Volume Information|\.Trashes|\.Spotlight-V100|\.fseventsd|\.TemporaryItems|\.DocumentRevisions-V100|\.Trash-\d+|lost\+found)$/i;
/** MendKit's own unfinished copy of a file, left if a copy was stopped: not a file of the customer's. */
const PART_FILE = /\.mendkit-part$/i;

/**
 * Lists every file under root with its size. Links are not followed. Mac packages (a Photos library, an
 * app) are walked into like any folder, so a library with photos missing inside it is caught.
 */
export async function listTree(root: string, side: Side, opts: TreeOptions = {}): Promise<Tree> {
  const fsx = opts.fsx ?? realFs;
  const maxFiles = opts.maxFiles ?? 500000;
  const tree: Tree = { root, files: new Map(), real: new Map(), skipped: [], unreadable: new Set(), bytes: 0, partial: false };
  if (!(await fsx.readable(root))) throw new Error(side === 'copy' ? 'The folder with the copy could not be opened. Check its drive is connected.' : 'The original folder could not be opened. Check its drive is connected.');
  const key = (rel: string) => rel.normalize('NFC');
  const stack = [''];
  let tick = 0;
  while (stack.length) {
    if (opts.cancelled?.()) throw new Cancelled();
    if (tree.files.size >= maxFiles) {
      tree.partial = true;
      tree.skipped.push(...stack.map(key));
      break;
    }
    const rel = stack.pop()!;
    let entries: Awaited<ReturnType<WalkFs['readdir']>>;
    try {
      entries = await fsx.readdir(path.join(root, rel));
    } catch {
      if (rel === '' || !(await fsx.readable(root))) throw new DriveGone(side);
      tree.skipped.push(key(rel));
      continue;
    }
    for (const e of entries) {
      if (JUNK_FILE.test(e.name) || e.isSymbolicLink()) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!rel && SYSTEM_DIR.test(e.name)) continue;
        stack.push(r);
      } else if (e.isFile()) {
        if (PART_FILE.test(e.name)) continue;
        const k = key(r);
        if (k !== r) tree.real.set(k, r);
        let size = -1;
        try {
          size = await fsx.size(path.join(root, r));
          tree.bytes += size;
        } catch {
          tree.unreadable.add(k);
        }
        tree.files.set(k, size);
      }
    }
    if (++tick % 200 === 0) opts.onProgress?.(tree.files.size);
  }
  opts.onProgress?.(tree.files.size);
  return tree;
}

export interface CopyComparison {
  originalRoot: string;
  copyRoot: string;
  originalFiles: number;
  originalBytes: number;
  copyFiles: number;
  /** Files in the original with a copy of the same name and size (and, when compared, the same contents). */
  same: number;
  /** Matched under a slightly different name: capitals, look-alike characters, or kept beside as "(restored)". */
  matchedLoosely: number;
  loose: { original: string; copy: string }[];
  /** In the original, no copy at all. */
  missing: string[];
  /** A copy exists but its size differs. */
  different: { path: string; original: number; copy: number }[];
  /** Same size but different contents (only when contents were compared). */
  contentDiffers: string[];
  /** Files that could not be read on one side, or sit in a folder of the copy that could not be read. */
  unchecked: { path: string; why: string }[];
  /** How many files only the copy has, and the first of them. */
  extra: number;
  extras: string[];
  contents: boolean;
  contentsChecked: number;
  contentsToCheck: number;
  /** The content comparison was stopped before the end. */
  contentsStopped: boolean;
  /** The original held more files than MendKit lists at once; only those listed were compared. */
  partial: boolean;
}

/**
 * A pair of files to compare by content: original key, copy key, whether the match was a loose one, and
 * other copies kept beside it as "(restored)" with the same size, tried when the first one differs.
 */
export type Pair = [string, string, boolean, string[]?];

/** "a/b/photo (restored 2).jpg" (or "(migrated)", "(copy)") gives "a/b/photo.jpg": the name it was kept beside. */
const BESIDE = /^(.*) \((?:restored|migrated|copy)(?: \d+)?\)(\.[^./]*)?$/i;
export function besideOf(k: string): string | null {
  const m = BESIDE.exec(k);
  return m ? `${m[1]}${m[2] ?? ''}` : null;
}

/** The folders above a relative path, nearest first: "a/b/c.txt" gives "a/b", "a". */
function parents(rel: string): string[] {
  const out: string[] = [];
  for (let i = rel.lastIndexOf('/'); i > 0; i = rel.lastIndexOf('/', i - 1)) out.push(rel.slice(0, i));
  return out;
}

const SAMPLE = 500;

/** Matches every file of the original with its copy. Pairs of the same size are returned for a content check. */
export function compareTrees(original: Tree, copy: Tree): { result: CopyComparison; pairs: Pair[] } {
  const lower = new Map<string, string>();
  // Copies kept beside a file of the same name, by the name they were kept beside (lower case).
  const besides = new Map<string, string[]>();
  for (const k of copy.files.keys()) {
    if (!lower.has(k.toLowerCase())) lower.set(k.toLowerCase(), k);
    const b = besideOf(k);
    if (b) besides.set(b.toLowerCase(), [...(besides.get(b.toLowerCase()) ?? []), k]);
  }
  const copySkipped = new Set(copy.skipped.map((s) => s.toLowerCase()));
  const origSkipped = new Set(original.skipped.map((s) => s.toLowerCase()));
  /** True when the copy of this file would sit in a folder of the copy that could not be listed. */
  const inSkippedCopyFolder = (rel: string) => copySkipped.has('') || [rel, windowsRel(rel)].some((r) => parents(r.toLowerCase()).some((p) => copySkipped.has(p)));
  const used = new Set<string>();
  const result: CopyComparison = {
    originalRoot: original.root, copyRoot: copy.root, originalFiles: original.files.size, originalBytes: original.bytes, copyFiles: copy.files.size,
    same: 0, matchedLoosely: 0, loose: [], missing: [], different: [], contentDiffers: [], unchecked: [], extra: 0, extras: [],
    contents: false, contentsChecked: 0, contentsToCheck: 0, contentsStopped: false, partial: original.partial,
  };
  const pairs: Pair[] = [];
  for (const [rel, size] of original.files) {
    if (original.unreadable.has(rel)) {
      result.unchecked.push({ path: rel, why: 'the original could not be read' });
      continue;
    }
    const free = (k: string | undefined) => (k !== undefined && !used.has(k) ? k : undefined);
    const win = windowsRel(rel);
    let match = free(copy.files.has(rel) ? rel : undefined);
    let loose = false;
    if (!match) {
      match = free(lower.get(rel.toLowerCase())) ?? (win !== rel ? free(copy.files.has(win) ? win : lower.get(win.toLowerCase())) : undefined);
      loose = !!match;
    }
    const sizeOk = (k: string) => copy.files.get(k) === size || copy.unreadable.has(k);
    // MendKit's restore and migration keep an arriving file beside one of the same name.
    const candidates = [...new Set([rel, win].flatMap((r) => besides.get(r.toLowerCase()) ?? []))].filter((k) => copy.files.get(k) === size);
    if (!match || !sizeOk(match)) {
      const beside = candidates.find((k) => !used.has(k));
      if (beside) {
        match = beside;
        loose = true;
      }
    }
    if (!match) {
      if (inSkippedCopyFolder(rel)) result.unchecked.push({ path: rel, why: 'its folder in the copy could not be read' });
      else result.missing.push(rel);
      continue;
    }
    used.add(match);
    if (copy.unreadable.has(match)) {
      result.unchecked.push({ path: rel, why: 'the copy could not be read' });
      continue;
    }
    if (!sizeOk(match)) {
      result.different.push({ path: rel, original: size, copy: copy.files.get(match)! });
      continue;
    }
    if (loose) {
      result.matchedLoosely++;
      if (result.loose.length < SAMPLE) result.loose.push({ original: rel, copy: match });
    } else result.same++;
    if (size > 0) pairs.push([rel, match, loose, candidates.filter((k) => k !== match && !used.has(k))]);
  }
  // Files only in the copy. One in a folder of the original that could not be listed may be its copy: not counted.
  const extras: string[] = [];
  for (const k of copy.files.keys()) {
    if (used.has(k)) continue;
    if (origSkipped.has('') || parents(k.toLowerCase()).some((p) => origSkipped.has(p))) continue;
    result.extra++;
    if (extras.length < SAMPLE) extras.push(k);
  }
  result.extras = extras.sort();
  result.missing.sort();
  return { result, pairs };
}

export interface ContentOptions {
  /** SHA-256 of a file; tests stand in a failing one. */
  hash?: (file: string) => Promise<string>;
  cancelled?: () => boolean;
  onProgress?: (done: number, total: number, bytesDone: number, bytesTotal: number) => void;
  fsx?: WalkFs;
}

/**
 * Reads both files of each pair and compares their SHA-256. A pair that differs moves from "same" to
 * "contentDiffers"; one that cannot be read moves to "unchecked". When the original or the copy stops
 * answering, the check stops with DriveGone rather than calling every remaining file unreadable.
 * Cancelling keeps what was compared so far (contentsStopped).
 */
export async function compareContents(result: CopyComparison, pairs: Pair[], original: Tree, copy: Tree, opts: ContentOptions = {}): Promise<CopyComparison> {
  const hash = opts.hash ?? hashFile;
  const fsx = opts.fsx ?? realFs;
  const where = (t: Tree, k: string) => path.join(t.root, ...(t.real.get(k) ?? k).split('/'));
  const bytesTotal = pairs.reduce((n, [k]) => n + Math.max(0, original.files.get(k) ?? 0), 0);
  let bytesDone = 0;
  let last = 0;
  result.contents = true;
  result.contentsToCheck = pairs.length;
  for (const [o, c, wasLoose, alternates] of pairs) {
    if (opts.cancelled?.()) {
      result.contentsStopped = true;
      break;
    }
    let loose = wasLoose;
    let differs = false;
    let unread = false;
    try {
      const [a, b] = await Promise.all([hash(where(original, o)), hash(where(copy, c))]);
      differs = a !== b;
      // Restored beside the customer's own file of the same name and size: the "(restored)" one may be the copy.
      for (const alt of differs ? alternates ?? [] : []) {
        if ((await hash(where(copy, alt))) !== a) continue;
        differs = false;
        if (!loose) {
          result.same--;
          result.matchedLoosely++;
          loose = true;
        }
        if (result.loose.length < SAMPLE) result.loose.push({ original: o, copy: alt });
        // The "(restored)" file is the copy; the one with the plain name is the copy folder's own.
        const at = result.extras.indexOf(alt);
        if (at >= 0) result.extras.splice(at, 1, c);
        break;
      }
    } catch {
      if (!(await fsx.readable(original.root))) throw new DriveGone('original');
      if (!(await fsx.readable(copy.root))) throw new DriveGone('copy');
      unread = true;
    }
    if (differs || unread) {
      if (loose) result.matchedLoosely--;
      else result.same--;
      if (differs) result.contentDiffers.push(o);
      else result.unchecked.push({ path: o, why: 'it could not be read to compare its contents' });
    }
    result.contentsChecked++;
    bytesDone += Math.max(0, original.files.get(o) ?? 0);
    if (Date.now() - last > 250) {
      last = Date.now();
      opts.onProgress?.(result.contentsChecked, pairs.length, bytesDone, bytesTotal);
    }
  }
  opts.onProgress?.(result.contentsChecked, pairs.length, bytesDone, bytesTotal);
  result.contentDiffers.sort();
  return result;
}

/**
 * Why two folders cannot be compared, in plain words, or null when they can. Catches the same folder twice,
 * one folder inside the other (each would count the other's files), and a MendKit backup chosen at its top
 * (its files are a level down, under files/).
 */
export function copyCheckProblem(original: string, copy: string, platform: NodeJS.Platform = process.platform): string | null {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const norm = (x: string) => {
    const r = p.resolve(x);
    return platform === 'linux' ? r : r.toLowerCase();
  };
  const a = norm(original);
  const b = norm(copy);
  if (!original || !copy) return 'Choose both folders first: the original and the copy.';
  if (a === b) return 'That is the same folder twice. Choose the original folder and, separately, the folder with the copy.';
  const inside = (x: string, y: string) => x.startsWith(y.endsWith(p.sep) ? y : y + p.sep);
  if (inside(b, a)) return 'The copy is inside the original folder, so its files would be counted as part of the original. Choose two folders that are side by side, or move the copy out first.';
  if (inside(a, b)) return 'The original is inside the folder with the copy, so its files would be counted as part of the copy. Choose the folder that holds only the copy.';
  try {
    const m = JSON.parse(fs.readFileSync(p.join(copy, 'manifest.json'), 'utf8'));
    if (m && m.mendkit === 'backup') {
      const items = Array.isArray(m.items) ? m.items.filter((i: { id?: unknown }) => typeof i?.id === 'string').map((i: { id: string; label?: string }) => `files/${i.id}${i.label ? ` for ${i.label}` : ''}`) : [];
      return `That is the top of a MendKit backup. Its files are one level down, in the "files" folder: choose the folder inside it that matches the original${items.length ? ` (${items.slice(0, 4).join(', ')})` : ''}.`;
    }
  } catch {
    /* not a MendKit backup */
  }
  return null;
}

export interface Verdict {
  level: 'good' | 'info' | 'attention' | 'problem';
  headline: string;
  lines: { id: string; level: 'good' | 'info' | 'attention' | 'problem'; title: string; message: string; items?: string[] }[];
}

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
export const sizeText = (b: number) => (b < 0 ? 'unknown size' : b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : b >= 1024 ? `${Math.round(b / 1024)} KB` : `${b} bytes`);

/** The result in plain words: a headline, then one line per kind of finding, worst first. */
export function copyVerdict(r: CopyComparison): Verdict {
  const lines: Verdict['lines'] = [];
  const bad = r.missing.length + r.different.length + r.contentDiffers.length;
  if (r.missing.length) lines.push({ id: 'missing', level: 'problem', title: 'Not in the copy', message: `${plural(r.missing.length, 'file')} in the original ${r.missing.length === 1 ? 'is' : 'are'} not in the copy. Copy ${r.missing.length === 1 ? 'it' : 'them'} again: running a MendKit backup or migration again copies only what is missing and never replaces a file.`, items: r.missing });
  if (r.different.length) lines.push({ id: 'different', level: 'problem', title: 'A different size in the copy', message: `${plural(r.different.length, 'copy', 'copies')} ${r.different.length === 1 ? 'is' : 'are'} not the same size as the original, so ${r.different.length === 1 ? 'it is' : 'they are'} cut short or a different version. Open the original to check it is the right one, then copy ${r.different.length === 1 ? 'it' : 'them'} again.`, items: r.different.map((d) => `${d.path} (original ${sizeText(d.original)}, copy ${sizeText(d.copy)})`) });
  if (r.contentDiffers.length) lines.push({ id: 'content', level: 'problem', title: 'Same size, different contents', message: `${plural(r.contentDiffers.length, 'copy', 'copies')} ${r.contentDiffers.length === 1 ? 'is' : 'are'} the same size as the original but ${r.contentDiffers.length === 1 ? 'holds' : 'hold'} different data: damaged on the way, or one side was edited since. Open both to see which is right, then copy again.`, items: r.contentDiffers });
  if (r.unchecked.length) lines.push({ id: 'unchecked', level: 'attention', title: 'Could not be checked', message: `${plural(r.unchecked.length, 'file')} could not be read, so MendKit cannot say whether ${r.unchecked.length === 1 ? 'it was' : 'they were'} copied correctly. A file open in another program, or a folder this account may not open, does this.`, items: r.unchecked.map((u) => `${u.path}: ${u.why}`) });
  if (r.partial) lines.push({ id: 'partial', level: 'attention', title: 'Not every file was listed', message: `The original holds more files than MendKit lists at once, so only the first ${plural(r.originalFiles, 'file')} ${r.originalFiles === 1 ? 'was' : 'were'} compared. Check its folders one at a time.` });
  if (r.contents && r.contentsStopped) lines.push({ id: 'stopped', level: 'attention', title: 'Contents only partly compared', message: `Stopped after ${plural(r.contentsChecked, 'file')} of ${r.contentsToCheck.toLocaleString('en-US')}. The rest were compared by name and size only.` });
  if (!r.contents) lines.push({ id: 'sizes-only', level: 'info', title: 'Contents not compared', message: 'Files were matched by name and size. A copy can be damaged without its size changing: tick "Also compare what is inside each file" and check again to read every file on both sides.' });
  if (r.matchedLoosely) lines.push({ id: 'loose', level: 'info', title: 'In the copy under a slightly different name', message: `${plural(r.matchedLoosely, 'file')} ${r.matchedLoosely === 1 ? 'is' : 'are'} in the copy with a name that differs only in capitals, has characters Windows and USB drives cannot hold changed to look-alikes (such as "：" for ":"), or was kept beside an existing file as "(restored)" or "(migrated)". These count as copied.`, items: r.loose.map((l) => `${l.original}  ->  ${l.copy}`) });
  if (r.extra) lines.push({ id: 'extra', level: 'info', title: 'Only in the copy', message: `${plural(r.extra, 'file')} ${r.extra === 1 ? 'is' : 'are'} in the copy but not in the original. That is normal when the copy's folder already held other files, or the original has had files removed since.`, items: r.extras });
  const ok = r.same + r.matchedLoosely;
  if (!bad && !r.unchecked.length && r.originalFiles) lines.push({ id: 'all', level: 'good', title: 'Every file is in the copy', message: `All ${plural(r.originalFiles, 'file')} (${sizeText(r.originalBytes)}) in the original ${r.originalFiles === 1 ? 'is' : 'are'} in the copy, with the same size${r.contents && !r.contentsStopped ? ' and the same contents' : ''}.` });
  else if (ok) lines.push({ id: 'ok', level: 'good', title: 'Copied correctly', message: `${plural(ok, 'file')} ${ok === 1 ? 'is' : 'are'} in the copy with the same size${r.contents && !r.contentsStopped ? ' and contents' : ''}.` });
  if (!r.originalFiles) lines.push({ id: 'empty', level: 'info', title: 'The original folder is empty', message: 'There are no files in the original folder to look for in the copy.' });
  const order = ['problem', 'attention', 'info', 'good'];
  lines.sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
  const level = bad ? 'problem' : r.unchecked.length || r.partial || r.contentsStopped ? 'attention' : 'good';
  const headline = bad
    ? [r.missing.length && `${plural(r.missing.length, 'file')} not in the copy`, r.different.length + r.contentDiffers.length && `${plural(r.different.length + r.contentDiffers.length, 'file')} different from the original`].filter(Boolean).join(', ')
    : r.unchecked.length
      ? `Everything that could be read is in the copy; ${plural(r.unchecked.length, 'file')} could not be checked`
      : !r.originalFiles
        ? 'The original folder is empty'
        : r.partial || r.contentsStopped
          ? 'Everything compared is in the copy, but the check was not complete'
          : `Every file is in the copy${r.contents ? ', with the same contents' : ''}`;
  return { level, headline, lines };
}

/** A plain list of what is missing or different, for the technician to keep or work through. */
export function comparisonCsv(r: CopyComparison): string {
  // A cell starting with = + - @ would be run as a formula by a spreadsheet: a leading ' keeps it text.
  const q = (v: unknown) => {
    const s = String(v ?? '');
    return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`;
  };
  const rows = [['Result', 'File', 'Size in the original', 'Size in the copy'], ['Original folder', r.originalRoot, '', ''], ['Copy folder', r.copyRoot, '', '']];
  for (const m of r.missing) rows.push(['Not in the copy', m, '', '']);
  for (const d of r.different) rows.push(['Different size', d.path, String(d.original), String(d.copy)]);
  for (const c of r.contentDiffers) rows.push(['Different contents', c, '', '']);
  for (const u of r.unchecked) rows.push(['Could not be checked', u.path, u.why, '']);
  for (const l of r.loose) rows.push(['Copied under another name', l.original, '', l.copy]);
  for (const e of r.extras) rows.push(['Only in the copy', e, '', '']);
  return rows.map((x) => x.map(q).join(',')).join('\r\n') + '\r\n';
}
