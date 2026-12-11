import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { countApps } from './apps';
import { freeTarget, hashFile, ItemSpec, localRel, MigrateEvent, MigrateSummary, nameRefused, reason, safeTarget, ScannedItem, scanItems, settle, SHORTCUT_NAME, walk, windowsRel } from './migrate';

export { freeTarget, hashFile } from './migrate';

/**
 * Backup to, and restore from, a folder on an external drive.
 *
 * A backup is a plain folder anyone can browse:
 *   manifest.json   what is inside, where it came from, the app list
 *   index.jsonl     one line per file with its size, date and SHA-256
 *   files/<item>/…  the files themselves
 * It is not encrypted. Restore checks every file against the index, so damage on the drive is caught.
 * Files are stored under names any drive can hold (backup drives are often exFAT): a Mac's "Invoice 1:2.pdf"
 * is stored as "Invoice 1：2.pdf", and the index keeps the real name, which a restore onto a Mac or Linux
 * computer gives back.
 */

const CHUNK = 1024 * 1024;

export interface BackupManifest {
  mendkit: 'backup';
  version: 1;
  computer: string;
  platform: string;
  createdAt: string;
  items: ScannedItem[];
  apps: unknown | null;
  /** The home folder of the account backed up, so settings that mention it can be pointed at the new one. */
  home?: string;
}

interface IndexLine {
  item: string;
  /** The file's own name and folder under the item, as on the computer it came from. */
  rel: string;
  /** Where it is stored under files/<item>/, when that differs from rel. */
  stored?: string;
  size: number;
  mtime: number;
  sha256: string;
}

export interface JobHandle {
  done: Promise<MigrateSummary>;
  cancel(): void;
}

/**
 * Copies one file to `dst` through a temporary name, returning its SHA-256. With `keep` set, a file that appeared
 * at `dst` meanwhile is never replaced (the copy goes to the next free "(keep N)" name) and the place used is
 * returned; without it (MendKit's own backup copies) the older copy is replaced.
 */
async function copyHashed(src: string, dst: string, shouldStop: () => boolean, onBytes: (n: number) => void, keep?: string): Promise<{ sha256: string; to: string }> {
  await fs.promises.mkdir(path.dirname(dst), { recursive: true });
  const part = `${dst}.mendkit-part`;
  const hash = crypto.createHash('sha256');
  const input = await fs.promises.open(src, 'r');
  let output: fs.promises.FileHandle | null = null;
  try {
    output = await fs.promises.open(part, 'w');
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const { bytesRead } = await input.read(buf, 0, CHUNK, null);
      if (bytesRead === 0) break;
      const chunk = buf.subarray(0, bytesRead);
      hash.update(chunk);
      await output.write(chunk);
      onBytes(bytesRead);
      if (shouldStop()) throw new Error('Cancelled');
    }
    await output.close();
    output = null;
    const st = await input.stat();
    let to = dst;
    if (keep) to = await settle(part, dst, keep, st.size);
    else await fs.promises.rename(part, dst);
    await fs.promises.utimes(to, st.mtime, st.mtime);
    return { sha256: hash.digest('hex'), to };
  } catch (err) {
    await output?.close().catch(() => undefined);
    await fs.promises.unlink(part).catch(() => undefined);
    throw err;
  } finally {
    await input.close();
  }
}

/** Where a file is stored in the backup, under files/<item>/. */
const storedRel = (e: IndexLine): string => e.stored ?? e.rel;

function readIndex(file: string): Map<string, IndexLine> {
  const map = new Map<string, IndexLine>();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line) continue;
      const e = JSON.parse(line) as IndexLine;
      map.set(`${e.item}/${e.rel}`, e);
    }
  } catch {
    /* no index yet */
  }
  return map;
}

function progressor(onEvent: (e: MigrateEvent) => void, totalBytes: number, totalFiles: number) {
  const state = { bytesDone: 0, filesDone: 0 };
  let last = 0;
  const emit = (current: string, force = false) => {
    const now = Date.now();
    if (!force && now - last < 200) return;
    last = now;
    onEvent({ phase: 'progress', bytesDone: state.bytesDone, totalBytes, filesDone: state.filesDone, totalFiles, current });
  };
  return { state, emit };
}

/** Copies the chosen items into `dir`. Running it again on the same folder only copies what changed. */
export function runBackup(opts: { dir: string; computer: string; items: ItemSpec[]; apps: unknown | null; onEvent: (e: MigrateEvent) => void; home?: string }): JobHandle {
  let cancelled = false;
  const done = (async (): Promise<MigrateSummary> => {
    const t0 = Date.now();
    const scanned = await scanItems(opts.items);
    const totalBytes = scanned.reduce((n, i) => n + i.bytes, 0);
    const totalFiles = scanned.reduce((n, i) => n + i.files, 0);
    await fs.promises.mkdir(path.join(opts.dir, 'files'), { recursive: true });
    opts.onEvent({ phase: 'manifest', peer: opts.dir, items: scanned, totalBytes, totalFiles });

    const indexFile = path.join(opts.dir, 'index.jsonl');
    const old = readIndex(indexFile);
    // The new index starts from the old one, so files saved by an earlier run stay restorable when this run
    // is stopped early, leaves a folder out, or cannot read a file that was saved before.
    const next = new Map(old);
    const seen = new Set<string>();
    let oldManifest: BackupManifest | null = null;
    try {
      oldManifest = readBackup(opts.dir);
    } catch {
      /* first backup into this folder */
    }
    const appsListed = countApps(opts.apps);
    const summary: MigrateSummary = { role: 'backup', peer: opts.dir, copied: 0, copiedBytes: 0, skipped: 0, failed: [], seconds: 0, appsListed, cancelled: false };
    const { state, emit } = progressor(opts.onEvent, totalBytes, totalFiles);
    // Where each file is stored in the backup, so two names that the backup drive would see as one ("A.txt" and
    // "a.txt" on an exFAT drive, or "a:b" and "a：b") never share a place.
    const taken = new Map<string, string>();
    const place = (item: string, rel: string) => `${item}/${rel}`.toLowerCase();
    for (const [key, e] of next) taken.set(place(e.item, storedRel(e)), key);
    const freeStored = (item: string, rel: string, key: string): string => {
      const ext = path.posix.extname(rel);
      const stem = rel.slice(0, rel.length - ext.length);
      for (let n = 1; ; n++) {
        const cand = n === 1 ? rel : `${stem} (${n})${ext}`;
        const by = taken.get(place(item, cand));
        if (!by || by === key) return cand;
      }
    };

    outer: for (const spec of opts.items) {
      for await (const f of walk(spec)) {
        if (cancelled) break outer;
        const label = `${spec.label}/${f.rel}`;
        const key = `${spec.id}/${f.rel}`;
        seen.add(key);
        try {
          const st = await fs.promises.stat(f.abs);
          const prev = old.get(key);
          // Stored under a name any drive can hold; a file saved by an earlier run keeps its place.
          const stored = localRel(prev ? storedRel(prev) : freeStored(spec.id, windowsRel(f.rel), key));
          const dst = safeTarget(path.join(opts.dir, 'files', spec.id), stored);
          let have = false;
          try {
            // Unchanged since the last backup (same size and modified time), and its stored copy is still there.
            have = !!prev && prev.size === st.size && prev.mtime === Math.floor(st.mtimeMs) && (await fs.promises.stat(dst)).size === st.size;
          } catch {
            have = false;
          }
          if (have) {
            summary.skipped++;
            state.bytesDone += st.size;
          } else {
            const { sha256 } = await copyHashed(f.abs, dst, () => cancelled, (n) => {
              state.bytesDone += n;
              emit(label);
            });
            next.set(key, { item: spec.id, rel: f.rel, ...(stored !== f.rel ? { stored } : {}), size: st.size, mtime: Math.floor(st.mtimeMs), sha256 });
            taken.set(place(spec.id, stored), key);
            summary.copied++;
            summary.copiedBytes += st.size;
          }
        } catch (err) {
          if (!cancelled) summary.failed.push({ file: label, reason: reason(err) });
          if ((err as NodeJS.ErrnoException).code === 'ENOSPC') {
            cancelled = true;
          }
        }
        state.filesDone++;
        emit(label);
      }
    }
    // A run that went through every chosen folder drops the files that are no longer on the computer.
    // A run stopped early (Cancel, or the drive filled up) drops nothing.
    if (!cancelled) {
      // A folder that could not be opened at all this time (a network or cloud folder that is offline) says
      // nothing about which of its files still exist: what was saved from it before stays listed.
      const chosen = new Set<string>();
      for (const i of opts.items) {
        try {
          await fs.promises.readdir(i.root);
          chosen.add(i.id);
        } catch {
          /* not readable now */
        }
      }
      // Only a file that is really gone leaves the list. One that was not reached (inside a subfolder that could
      // not be read this time, or now behind a link) keeps its saved copy listed, so it can still be restored.
      const roots = new Map(opts.items.map((i) => [i.id, i.root]));
      for (const [key, e] of old) {
        if (!chosen.has(e.item) || seen.has(key)) continue;
        try {
          await fs.promises.lstat(path.join(roots.get(e.item)!, ...e.rel.split('/')));
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === 'ENOENT' || code === 'ENOTDIR') next.delete(key);
        }
      }
    }
    const lines = [...next.values()].map((e) => JSON.stringify(e));
    // Folders saved by an earlier run and not part of this one stay listed, counted from what the index holds.
    const now = new Set(scanned.map((i) => i.id));
    const kept: ScannedItem[] = [];
    for (const i of oldManifest?.items ?? []) {
      if (now.has(i.id) || kept.some((k) => k.id === i.id)) continue;
      const mine = [...next.values()].filter((e) => e.item === i.id);
      if (mine.length) kept.push({ id: i.id, label: i.label, files: mine.length, bytes: mine.reduce((n, e) => n + e.size, 0) });
    }
    // Written beside the old file and swapped in, so a full or unplugged drive cannot leave half an index.
    const swapIn = (file: string, text: string) => {
      const tmp = `${file}.mendkit-part`;
      try {
        fs.writeFileSync(tmp, text);
        fs.renameSync(tmp, file);
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw err;
      }
    };
    const manifest: BackupManifest = { mendkit: 'backup', version: 1, computer: opts.computer, platform: process.platform, createdAt: new Date().toISOString(), items: [...scanned, ...kept], apps: opts.apps ?? oldManifest?.apps ?? null, ...(opts.home ? { home: opts.home } : {}) };
    try {
      swapIn(indexFile, lines.join('\n') + (lines.length ? '\n' : ''));
      swapIn(path.join(opts.dir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    } catch (err) {
      // The files copied so far are on the drive, but the list of them could not be saved.
      summary.failed.push({ file: 'The list of backed-up files (index.jsonl)', reason: reason(err) });
    }
    summary.cancelled = cancelled;
    summary.seconds = Math.round((Date.now() - t0) / 1000);
    emit('', true);
    return summary;
  })();
  return { done, cancel: () => (cancelled = true) };
}

/** Reads a backup folder's manifest, or throws if the folder is not a MendKit backup. */
export function readBackup(dir: string): BackupManifest {
  let m: BackupManifest;
  try {
    m = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    throw new Error('That folder is not a MendKit backup. Choose the folder that contains manifest.json.');
  }
  if (m.mendkit !== 'backup' || !Array.isArray(m.items)) throw new Error('That folder is not a MendKit backup.');
  return m;
}

/**
 * Brings one file into `root` under its relative name, never replacing anything: finds its place (freeTarget),
 * then copies with `copy`. On Windows a name Windows cannot hold is changed first (localRel); on a Mac or Linux
 * computer it is changed only if the drive refuses it (a FAT, exFAT or NTFS drive given ":"). `renamed` says so.
 */
async function arrive(
  root: string,
  rel: string,
  size: number,
  suffix: string,
  sha256: string | (() => Promise<string | null>),
  copy: (target: string) => Promise<{ sha256: string; to: string }>,
): Promise<{ exists: true; shortcut?: boolean } | { exists: false; sha256: string; to: string; renamed: boolean }> {
  const go = async (name: string, renamed: boolean) => {
    const at = safeTarget(root, name);
    // A shortcut whose name is taken here is the same program's: it is not added beside it.
    if (SHORTCUT_NAME.test(at)) {
      const st = await fs.promises.lstat(at).catch(() => null);
      if (st && st.isFile()) return { exists: true as const, shortcut: true };
    }
    const place = await freeTarget(at, size, suffix, sha256);
    if (place.exists) return { exists: true as const };
    return { exists: false as const, ...(await copy(place.target)), renamed };
  };
  try {
    return await go(rel, localRel(rel) !== rel);
  } catch (err) {
    if (process.platform === 'win32' || !nameRefused(err) || windowsRel(rel) === rel) throw err;
    return go(windowsRel(rel), true);
  }
}

/** Copies items from a backup into this computer's folders. Existing files are never overwritten. */
export function runRestore(opts: { dir: string; roots: Record<string, string>; itemIds: string[]; appsFile?: string; onEvent: (e: MigrateEvent) => void; onArrived?: (item: string, target: string) => void }): JobHandle {
  let cancelled = false;
  const done = (async (): Promise<MigrateSummary> => {
    const t0 = Date.now();
    const manifest = readBackup(opts.dir);
    const want = new Set(opts.itemIds);
    const entries = [...readIndex(path.join(opts.dir, 'index.jsonl')).values()].filter((e) => want.has(e.item));
    const totalBytes = entries.reduce((n, e) => n + e.size, 0);
    const apps: any = manifest.apps;
    let appsListed = 0;
    if (apps && opts.appsFile) {
      fs.writeFileSync(opts.appsFile, JSON.stringify(apps));
      appsListed = countApps(apps);
    }
    const summary: MigrateSummary = { role: 'restore', peer: manifest.computer, copied: 0, copiedBytes: 0, skipped: 0, failed: [], seconds: 0, appsListed, cancelled: false };
    const { state, emit } = progressor(opts.onEvent, totalBytes, entries.length);
    opts.onEvent({ phase: 'manifest', peer: manifest.computer, items: manifest.items.filter((i) => want.has(i.id)), totalBytes, totalFiles: entries.length });

    for (const e of entries) {
      if (cancelled) break;
      const label = `${e.item}/${e.rel}`;
      try {
        const root = opts.roots[e.item];
        if (!root) throw new Error('This computer has no matching folder');
        const src = safeTarget(path.join(opts.dir, 'files', e.item), storedRel(e));
        const onBytes = (n: number) => {
          state.bytesDone += n;
          emit(label);
        };
        // Never overwrite: a different file already here keeps its place, and this one goes beside it. A file
        // already here with the same content (SHA-256, not just the same size) is left alone.
        const r = await arrive(root, e.rel, e.size, 'restored', e.sha256, (target) => copyHashed(src, target, () => cancelled, onBytes, 'restored'));
        if (r.exists) {
          summary.skipped++;
          if (r.shortcut) (summary.shortcutsHere ??= []).push(`${e.item}/${e.rel}`);
          state.bytesDone += e.size;
        } else {
          if (r.sha256 !== e.sha256) {
            await fs.promises.unlink(r.to).catch(() => undefined);
            throw new Error('The copy on the backup drive is damaged');
          }
          const m = new Date(e.mtime);
          await fs.promises.utimes(r.to, m, m);
          opts.onArrived?.(e.item, r.to);
          summary.copied++;
          summary.copiedBytes += e.size;
          if (r.renamed) (summary.renamed ??= []).push({ file: label, savedAs: `${e.item}/${path.relative(root, r.to).split(path.sep).join('/')}` });
        }
      } catch (err) {
        if (!cancelled) summary.failed.push({ file: label, reason: reason(err) });
      }
      state.filesDone++;
      emit(label);
    }
    summary.cancelled = cancelled;
    summary.seconds = Math.round((Date.now() - t0) / 1000);
    emit('', true);
    return summary;
  })();
  return { done, cancel: () => (cancelled = true) };
}

/**
 * Copies items straight from an old drive's folders into this computer's folders.
 * Existing files are never overwritten, and every copy is read back and compared by SHA-256.
 */
export function runImport(opts: { peer: string; items: ItemSpec[]; roots: Record<string, string>; apps?: unknown | null; appsFile?: string; onEvent: (e: MigrateEvent) => void; onArrived?: (item: string, target: string) => void }): JobHandle {
  let cancelled = false;
  const done = (async (): Promise<MigrateSummary> => {
    const t0 = Date.now();
    const scanned = await scanItems(opts.items);
    const totalBytes = scanned.reduce((n, i) => n + i.bytes, 0);
    const totalFiles = scanned.reduce((n, i) => n + i.files, 0);
    let appsListed = 0;
    if (opts.apps && opts.appsFile) {
      fs.writeFileSync(opts.appsFile, JSON.stringify(opts.apps));
      appsListed = countApps(opts.apps);
    }
    opts.onEvent({ phase: 'manifest', peer: opts.peer, items: scanned, totalBytes, totalFiles });
    const summary: MigrateSummary = { role: 'restore', peer: opts.peer, copied: 0, copiedBytes: 0, skipped: 0, failed: [], seconds: 0, appsListed, cancelled: false };
    const { state, emit } = progressor(opts.onEvent, totalBytes, totalFiles);
    outer: for (const spec of opts.items) {
      for await (const f of walk(spec)) {
        if (cancelled) break outer;
        const label = `${spec.label}/${f.rel}`;
        try {
          const root = opts.roots[spec.id];
          if (!root) throw new Error('This computer has no matching folder');
          const st = await fs.promises.stat(f.abs);
          const onBytes = (n: number) => {
            state.bytesDone += n;
            emit(label);
          };
          // Never overwrite: a different file already here keeps its place, and this one goes beside it. The old
          // drive's file is hashed only when a file of the same size is already here.
          const r = await arrive(root, f.rel, st.size, 'restored', () => hashFile(f.abs), (target) => copyHashed(f.abs, target, () => cancelled, onBytes, 'restored'));
          if (r.exists) {
            summary.skipped++;
            if (r.shortcut) (summary.shortcutsHere ??= []).push(label);
            state.bytesDone += st.size;
          } else {
            if ((await hashFile(r.to)) !== r.sha256) {
              await fs.promises.unlink(r.to).catch(() => undefined);
              throw new Error('The copy did not match the original');
            }
            summary.copied++;
            summary.copiedBytes += st.size;
            opts.onArrived?.(spec.id, r.to);
            if (r.renamed) (summary.renamed ??= []).push({ file: label, savedAs: `${spec.id}/${path.relative(root, r.to).split(path.sep).join('/')}` });
          }
        } catch (err) {
          if (!cancelled) summary.failed.push({ file: label, reason: reason(err) });
          if ((err as NodeJS.ErrnoException).code === 'ENOSPC') cancelled = true;
        }
        state.filesDone++;
        emit(label);
      }
    }
    summary.cancelled = cancelled;
    summary.seconds = Math.round((Date.now() - t0) / 1000);
    emit('', true);
    return summary;
  })();
  return { done, cancel: () => (cancelled = true) };
}
