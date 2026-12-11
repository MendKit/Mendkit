/**
 * App updates: the desktop shortcuts the updates add are moved into a folder afterwards (never deleted); the ones
 * that were there before stay, and a shortcut that cannot be moved is reported.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { desktopFolders, moveNewShortcuts, shortcutsNow } from '../engine/shortcuts';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`update shortcuts: ${msg}`);
};

export function updateShortcutsTests(): void {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-icons-'));
  try {
    const desk = path.join(tmp, 'ann', 'Desktop');
    const pub = path.join(tmp, 'Public');
    fs.mkdirSync(desk, { recursive: true });
    fs.mkdirSync(path.join(pub, 'Desktop'), { recursive: true });
    fs.writeFileSync(path.join(desk, 'Chrome.lnk'), 'kept');
    fs.writeFileSync(path.join(desk, 'notes.txt'), 'not a shortcut');
    const folders = desktopFolders(desk, pub);
    must(folders.length === 2, `desktops: ${folders}`);
    const before = shortcutsNow(folders);
    // The updates run: Zoom and Adobe put their icons back, one on each desktop; a document is saved there too.
    fs.writeFileSync(path.join(desk, 'Zoom.lnk'), 'new');
    fs.writeFileSync(path.join(pub, 'Desktop', 'Adobe Acrobat.lnk'), 'new');
    fs.writeFileSync(path.join(desk, 'report.docx'), 'a document');
    const keep = path.join(tmp, 'kept');
    fs.mkdirSync(path.join(keep, 'Desktop'), { recursive: true });
    fs.writeFileSync(path.join(keep, 'Desktop', 'Zoom.lnk'), 'from an earlier run');
    const r = moveNewShortcuts(folders, before, keep);
    must(r.moved.length === 2 && !r.failed.length, `moved: ${JSON.stringify(r)}`);
    must(fs.existsSync(path.join(desk, 'Chrome.lnk')) && fs.existsSync(path.join(desk, 'report.docx')) && fs.existsSync(path.join(desk, 'notes.txt')), 'a shortcut that was there before, or a file that is not a shortcut, was moved');
    must(!fs.existsSync(path.join(desk, 'Zoom.lnk')) && fs.readFileSync(path.join(keep, 'Desktop', 'Zoom (2).lnk'), 'utf8') === 'new', 'a new shortcut was not moved, or an earlier one in the folder was replaced');
    must(fs.readFileSync(path.join(keep, 'Shared desktop', 'Adobe Acrobat.lnk'), 'utf8') === 'new', 'a new shortcut on the shared desktop was not moved');
    // A shortcut that cannot be moved (the shared desktop without administrator rights) is reported, not lost.
    if (process.platform !== 'win32' && process.getuid?.() !== 0) {
      fs.writeFileSync(path.join(pub, 'Desktop', 'VLC.lnk'), 'new');
      fs.chmodSync(path.join(pub, 'Desktop'), 0o555);
      const r2 = moveNewShortcuts(folders, shortcutsNow([desk]), path.join(tmp, 'kept2'));
      fs.chmodSync(path.join(pub, 'Desktop'), 0o755);
      must(r2.failed.some((f) => f.reason === 'needs administrator rights') && fs.existsSync(path.join(pub, 'Desktop', 'VLC.lnk')), `a shortcut that could not be moved: ${JSON.stringify(r2)}`);
    }
    console.log('update shortcuts: new desktop shortcuts moved into a folder (nothing deleted, numbered when taken), earlier ones and other files left, unmovable ones reported OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
