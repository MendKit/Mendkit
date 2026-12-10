import { BrowserWindow, dialog, ipcMain, SaveDialogOptions } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import { Engine } from '../engine/runner';
import { describeActivation, InstalledProgram, inventoryCsv, specsText } from '../engine/sysinfo';
import { getSpecs, isElevated } from './system';
import { listWifi, readActivation, readProductKeys, readPrograms, wifiPassword } from './sysinfoprobe';

/**
 * System information: activation, the product key (on a click), saved Wi-Fi networks and their passwords
 * (on a click), the installed software list and the specs, saved as files. Results go to the screen only
 * and are never written to the log or the job history.
 */
export function registerSysinfo(ctx: { engine: Engine; getWin: () => BrowserWindow | null }): void {
  const save = async (opts: SaveDialogOptions, text: string): Promise<string | null> => {
    const w = ctx.getWin();
    const r = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    fs.writeFileSync(r.filePath, text);
    return r.filePath;
  };
  const stamp = () => new Date().toISOString().slice(0, 10);
  let programs: InstalledProgram[] | null = null;

  ipcMain.handle('sysinfo-activation', async () => {
    const r = await readActivation();
    return r ? describeActivation(r) : null;
  });
  ipcMain.handle('sysinfo-product-key', () => readProductKeys());
  ipcMain.handle('sysinfo-wifi', () => listWifi());
  ipcMain.handle('sysinfo-wifi-password', (_e, name: string) => wifiPassword(name));
  ipcMain.handle('sysinfo-programs', async () => {
    programs = await readPrograms();
    const bySource: Record<string, number> = {};
    for (const p of programs) bySource[p.source] = (bySource[p.source] ?? 0) + 1;
    return { count: programs.length, bySource };
  });
  ipcMain.handle('sysinfo-save-programs', async () => {
    programs ??= await readPrograms();
    if (!programs.length) throw new Error('The list of installed software could not be read.');
    return save({ title: 'Save the installed software list', defaultPath: `Installed software ${os.hostname()} ${stamp()}.csv`, filters: [{ name: 'Spreadsheet (CSV)', extensions: ['csv'] }] }, inventoryCsv(programs, os.hostname(), new Date()));
  });
  // Copies the drivers to Public Documents with the catalog's own command, so it shows in the job history.
  ipcMain.handle('sysinfo-driver-backup', () => {
    if (process.platform !== 'win32') throw new Error('Driver backup is for Windows.');
    return ctx.engine.runCommand('driver-backup', { elevated: isElevated() });
  });
  ipcMain.handle('sysinfo-save-specs', async () => {
    const sections = [...(await getSpecs())];
    const act = process.platform === 'win32' ? await readActivation() : null;
    if (act) {
      const a = describeActivation(act);
      sections.push({ title: 'Windows licence', rows: [{ k: 'Windows', v: a.product }, { k: 'Activation', v: a.status }, { k: 'Licence', v: a.licence }, ...(a.keyEnds ? [{ k: 'Key ends in', v: a.keyEnds }] : []), { k: 'Key in the firmware', v: a.firmwareKey ? 'Yes' : 'No' }] });
    }
    return save({ title: 'Save the system information', defaultPath: `System information ${os.hostname()} ${stamp()}.txt`, filters: [{ name: 'Text file', extensions: ['txt'] }] }, specsText(os.hostname(), sections, new Date()));
  });
}
