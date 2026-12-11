/**
 * Desktop shortcuts that app updates put back. Many installers (Zoom, Adobe Reader, VLC and others) add their
 * desktop icon again on every update, even after it was deleted. MendKit notes which shortcuts are on the desktop
 * before the updates run and, afterwards, moves the new ones into a folder: never deleted, and dragged back to the
 * desktop to put one back.
 */
import * as fs from 'fs';
import * as path from 'path';

/** Shortcut files: links to programs and web links. */
const SHORTCUT = /\.(lnk|url)$/i;

/** The account's desktop and, on Windows, the desktop every account shares (where most installers put icons). */
export function desktopFolders(desktop: string, publicDir?: string): string[] {
  const out = [desktop];
  if (publicDir) out.push(path.join(publicDir, 'Desktop'));
  return out.filter((d, i) => out.findIndex((x) => path.resolve(x).toLowerCase() === path.resolve(d).toLowerCase()) === i);
}

/** The shortcut files on these desktops now (full paths). */
export function shortcutsNow(folders: string[]): Set<string> {
  const out = new Set<string>();
  for (const dir of folders) {
    let names: fs.Dirent[] = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of names) if (d.isFile() && SHORTCUT.test(d.name)) out.add(path.join(dir, d.name));
  }
  return out;
}

/**
 * Moves the shortcuts that appeared since `before` into `keepDir` (a subfolder per desktop). Nothing is deleted;
 * a name already taken in the folder gets a number. Returns what was moved and what could not be (the shared
 * desktop needs administrator rights).
 */
export function moveNewShortcuts(folders: string[], before: Set<string>, keepDir: string): { moved: { from: string; to: string }[]; failed: { file: string; reason: string }[] } {
  const moved: { from: string; to: string }[] = [];
  const failed: { file: string; reason: string }[] = [];
  const now = shortcutsNow(folders);
  for (const f of now) {
    if (before.has(f)) continue;
    const sub = folders.findIndex((d) => path.resolve(path.dirname(f)).toLowerCase() === path.resolve(d).toLowerCase()) === 0 ? 'Desktop' : 'Shared desktop';
    const ext = path.extname(f);
    const stem = path.basename(f, ext);
    try {
      fs.mkdirSync(path.join(keepDir, sub), { recursive: true });
      let to = path.join(keepDir, sub, `${stem}${ext}`);
      for (let n = 2; fs.existsSync(to) && n < 100; n++) to = path.join(keepDir, sub, `${stem} (${n})${ext}`);
      fs.renameSync(f, to);
      moved.push({ from: f, to });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      failed.push({ file: f, reason: code === 'EPERM' || code === 'EACCES' ? 'needs administrator rights' : code === 'EXDEV' ? 'on another drive' : code ?? (err as Error).message });
    }
  }
  return { moved, failed };
}
