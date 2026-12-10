/**
 * Check a copy: compares a folder with a copy of it (files copied by hand, recovered to a USB drive, moved
 * to a new computer) and lists what did not make it across. Only reads both folders.
 * Names are matched the way the copy will have them: Unicode forms are evened out (a Mac writes accents
 * differently from Windows), a name that differs only in capitals counts as the same file, and a file
 * MendKit kept beside one of the same name ("name (restored).ext") counts as copied.
 */
import * as fs from 'fs';
import * as path from 'path';
import { BUNDLE, Cancelled, JUNK_FILE } from './snapshot';

export interface Tree {
  /** Relative path (forward slashes, NFC) to size. */
  files: Map<string, number>;
  partial: boolean;
  unreadable: number;
}

export interface TreeOptions {
  maxFiles?: number;
  cancelled?: () => boolean;
  onProgress?: (files: number) => void;
}

export async function listTree(root: string, opts: TreeOptions = {}): Promise<Tree> {
  const maxFiles = opts.maxFiles ?? 500000;
  const files = new Map<string, number>();
  let unreadable = 0;
  let partial = false;
  const stack = [''];
  let tick = 0;
  while (stack.length) {
    if (opts.cancelled?.()) throw new Cancelled();
    if (files.size >= maxFiles) {
      partial = true;
      break;
    }
    const rel = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      unreadable++;
      continue;
    }
    for (const e of entries) {
      if (JUNK_FILE.test(e.name) || e.isSymbolicLink()) continue;
      const r = (rel ? `${rel}/${e.name}` : e.name).normalize('NFC');
      if (e.isDirectory()) {
        // System folders a drive carries for itself are not part of what was copied.
        if (!rel && /^(\$RECYCLE\.BIN|System Volume Information|\.Trashes|\.Spotlight-V100|\.fseventsd|\.TemporaryItems|\.Trash-\d+|lost\+found)$/i.test(e.name)) continue;
        if (BUNDLE.test(e.name)) {
          files.set(r, -1);
          continue;
        }
        stack.push(rel ? `${rel}/${e.name}` : e.name);
      } else if (e.isFile()) {
        let size = 0;
        try {
          size = (await fs.promises.lstat(path.join(root, rel, e.name))).size;
        } catch {
          unreadable++;
        }
        files.set(r, size);
      }
    }
    if (++tick % 200 === 0) opts.onProgress?.(files.size);
  }
  opts.onProgress?.(files.size);
  return { files, partial, unreadable };
}

export interface CopyComparison {
  /** Files in the original with a copy of the same size. */
  same: number;
  /** Matched only by ignoring capitals, or kept beside a same-named file as "(restored)". */
  matchedLoosely: number;
  /** In the original, no copy at all. */
  missing: string[];
  /** A copy exists but its size differs. */
  different: { path: string; original: number; copy: number }[];
  /** In the copy only. */
  extra: number;
  /** Same size but different contents (only when contents were compared). */
  contentDiffers: string[];
  contentsChecked: number;
  originalFiles: number;
  copyFiles: number;
  partial: boolean;
  unreadable: number;
}

/** "a/b/photo.jpg" kept beside an existing file as "a/b/photo (restored).jpg", "(restored 2)", "(migrated)". */
function besideNames(rel: string): RegExp {
  const ext = path.posix.extname(rel);
  const stem = rel.slice(0, rel.length - ext.length).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${stem} \\((restored|migrated|copy)( \\d+)?\\)${ext.replace('.', '\\.')}$`, 'i');
}

/** Matches every file of the original with its copy. Pairs of the same size are returned for a content check. */
export function compareTrees(original: Tree, copy: Tree): { result: CopyComparison; pairs: [string, string][] } {
  const lower = new Map<string, string>();
  for (const k of copy.files.keys()) if (!lower.has(k.toLowerCase())) lower.set(k.toLowerCase(), k);
  const used = new Set<string>();
  const result: CopyComparison = { same: 0, matchedLoosely: 0, missing: [], different: [], extra: 0, contentDiffers: [], contentsChecked: 0, originalFiles: original.files.size, copyFiles: copy.files.size, partial: original.partial || copy.partial, unreadable: original.unreadable + copy.unreadable };
  const pairs: [string, string][] = [];
  const byDir = new Map<string, string[]>();
  for (const k of copy.files.keys()) {
    const d = path.posix.dirname(k).toLowerCase();
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d)!.push(k);
  }
  for (const [rel, size] of original.files) {
    let match = copy.files.has(rel) ? rel : undefined;
    let loose = false;
    if (!match) {
      match = lower.get(rel.toLowerCase());
      loose = !!match;
    }
    const sizeOk = (k: string) => size < 0 || copy.files.get(k) === size;
    if (!match || !sizeOk(match)) {
      // MendKit's restore and migration keep an arriving file beside one of the same name.
      const re = besideNames(rel);
      const beside = (byDir.get(path.posix.dirname(rel).toLowerCase()) ?? []).find((k) => re.test(k) && sizeOk(k) && !used.has(k));
      if (beside) {
        match = beside;
        loose = true;
      }
    }
    if (!match) {
      result.missing.push(rel);
      continue;
    }
    used.add(match);
    if (!sizeOk(match)) {
      result.different.push({ path: rel, original: size, copy: copy.files.get(match)! });
      continue;
    }
    if (loose) result.matchedLoosely++;
    else result.same++;
    if (size > 0) pairs.push([rel, match]);
  }
  for (const k of copy.files.keys()) if (!used.has(k)) result.extra++;
  return { result, pairs };
}

/** True when two files hold the same bytes. Reads both in 1 MB pieces and stops at the first difference. */
export async function sameContents(a: string, b: string): Promise<boolean> {
  const fa = await fs.promises.open(a, 'r');
  try {
    const fb = await fs.promises.open(b, 'r');
    try {
      const ba = Buffer.alloc(1 << 20);
      const bb = Buffer.alloc(1 << 20);
      for (;;) {
        const [ra, rb] = await Promise.all([fa.read(ba, 0, ba.length, null), fb.read(bb, 0, bb.length, null)]);
        if (ra.bytesRead !== rb.bytesRead) return false;
        if (ra.bytesRead === 0) return true;
        if (!ba.subarray(0, ra.bytesRead).equals(bb.subarray(0, rb.bytesRead))) return false;
      }
    } finally {
      await fb.close();
    }
  } finally {
    await fa.close();
  }
}

/** A plain list of what is missing or different, for the technician to keep or work through. */
export function comparisonCsv(r: CopyComparison, originalRoot: string, copyRoot: string): string {
  const q = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['Result', 'File', 'Size in the original', 'Size in the copy'], ['Original folder', originalRoot, '', ''], ['Copy folder', copyRoot, '', '']];
  for (const m of r.missing) rows.push(['Not in the copy', m, '', '']);
  for (const d of r.different) rows.push(['Different size', d.path, String(d.original), String(d.copy)]);
  for (const c of r.contentDiffers) rows.push(['Different contents', c, '', '']);
  return rows.map((x) => x.map(q).join(',')).join('\r\n') + '\r\n';
}
