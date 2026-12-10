import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { compareContents, compareTrees, comparisonCsv, copyCheckProblem, CopyComparison, copyVerdict, listTree } from '../engine/copycheck';
import { Cancelled } from '../engine/snapshot';
import { saveNewFile } from './job';

/**
 * Check a copy: the screen picks two folders, MendKit lists both, matches every file of the original with
 * its copy and, when asked, compares their contents. Only reads both folders; the one file it writes is the
 * list the technician asks to save, as a new file.
 */
export function registerCopyCheck(ctx: { getWin: () => BrowserWindow | null }): void {
  let cancelled = false;
  let busy = false;
  let last: CopyComparison | null = null;
  const send = (p: object) => ctx.getWin()?.webContents.send('mendkit:copycheck', p);
  /** At most this many names per line go to the screen; the saved list has them all. */
  const SHOW = 400;

  ipcMain.handle('copy-pick', async (_e, which: string) => {
    const opts = { title: which === 'copy' ? 'Choose the folder with the copy' : 'Choose the original folder', properties: ['openDirectory' as const, 'treatPackageAsDirectory' as const] };
    const win = ctx.getWin();
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : r.filePaths[0] ?? null;
  });

  ipcMain.handle('copy-check', async (_e, original: unknown, copy: unknown, contents: unknown) => {
    const folder = (p: unknown, what: string) => {
      if (typeof p !== 'string' || !p || !path.isAbsolute(p)) throw new Error(`Choose the ${what} first.`);
      try {
        if (!fs.statSync(p).isDirectory()) throw new Error('not a folder');
      } catch {
        throw new Error(`The ${what} (${p}) is not there now. Check its drive is connected.`);
      }
      return p;
    };
    const o = folder(original, 'original folder');
    const c = folder(copy, 'folder with the copy');
    const problem = copyCheckProblem(o, c);
    if (problem) throw new Error(problem);
    if (busy) throw new Error('A copy is already being checked. Wait for it to finish, or press Stop.');
    busy = true;
    cancelled = false;
    try {
      const a = await listTree(o, 'original', { cancelled: () => cancelled, onProgress: (files) => send({ phase: 'original', files }) });
      const b = await listTree(c, 'copy', { cancelled: () => cancelled, onProgress: (files) => send({ phase: 'copy', files }) });
      const { result, pairs } = compareTrees(a, b);
      if (contents === true) await compareContents(result, pairs, a, b, { cancelled: () => cancelled, onProgress: (done, total, bytesDone, bytesTotal) => send({ phase: 'contents', done, total, bytesDone, bytesTotal }) });
      last = result;
      const v = copyVerdict(result);
      return {
        ...v,
        lines: v.lines.map((l) => ({ ...l, items: l.items?.slice(0, SHOW), more: Math.max(0, (l.items?.length ?? 0) - SHOW) })),
        counts: { originalFiles: result.originalFiles, originalBytes: result.originalBytes, copyFiles: result.copyFiles, same: result.same, loose: result.matchedLoosely, missing: result.missing.length, different: result.different.length, contentDiffers: result.contentDiffers.length, unchecked: result.unchecked.length, extra: result.extra, contentsChecked: result.contentsChecked, contentsToCheck: result.contentsToCheck },
        original: o,
        copy: c,
      };
    } catch (err) {
      if (err instanceof Cancelled) throw new Error('Stopped before the end. Nothing was changed.');
      throw err;
    } finally {
      busy = false;
    }
  });

  ipcMain.handle('copy-check-cancel', () => {
    cancelled = true;
  });

  ipcMain.handle('copy-check-csv', async () => {
    if (!last) throw new Error('Check a copy first.');
    const file = await saveNewFile(ctx.getWin(), 'Save the list', app.getPath('documents'), `Copy check ${new Date().toISOString().slice(0, 10)}.csv`, { name: 'CSV', extensions: ['csv'] });
    if (!file) return null;
    fs.writeFileSync(file, comparisonCsv(last), { flag: 'wx' });
    return file;
  });
}
