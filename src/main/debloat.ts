import { app, ipcMain, shell } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { RunSummary } from '../engine/types';
import { loadBloatLists, Offer, offers, reinstallCommand, removeCommand, RemovedApp, removedApps } from '../engine/debloat';
import { scanInstalledApps } from './debloatprobe';
import { isElevated } from './system';

/** Remove preinstalled apps (Windows): scan, remove the ticked ones, and install them again from the Undo Center. */
export function registerDebloat(ctx: { engine: Engine }): void {
  const { engine } = ctx;
  const lists = loadBloatLists(path.join(app.getAppPath(), 'definitions'));
  const journal = () => path.join(app.getPath('userData'), 'removed-apps.json');
  const read = (): RemovedApp[] => {
    try {
      const j = JSON.parse(fs.readFileSync(journal(), 'utf8'));
      return Array.isArray(j) ? j : [];
    } catch {
      return [];
    }
  };
  const write = (j: RemovedApp[]) => fs.writeFileSync(journal(), JSON.stringify(j, null, 2));
  const winOnly = () => {
    if (process.platform !== 'win32') throw new Error('Removing preinstalled apps is for Windows.');
  };
  let last: Offer[] = [];

  ipcMain.handle('debloat-scan', async () => {
    winOnly();
    const installed = await scanInstalledApps();
    if (!installed) throw new Error('The list of installed apps could not be read. Try again, or restart the computer if it keeps happening.');
    last = offers(installed, lists);
    return { offers: last, admin: isElevated() };
  });

  ipcMain.handle('debloat-remove', async (_e, names: string[], alsoNewAccounts: boolean, confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Removing apps');
    winOnly();
    const pick = last.filter((o) => (Array.isArray(names) ? names : []).includes(o.name));
    if (!pick.length) throw new Error('Nothing was ticked. Scan again, then tick the apps to remove.');
    const steps = pick.map((o) => removeCommand(o, lists, !!alsoNewAccounts && isElevated()));
    const s = await engine.runSteps('debloat-remove', `Remove ${pick.length} preinstalled app${pick.length === 1 ? '' : 's'}`, 'command', steps, { elevated: isElevated() });
    const status = (o: Offer) => s.steps.find((st) => st.command === steps[pick.indexOf(o)].id)?.status;
    // A removal that failed part-way may have removed the app for this account already: look again, so it still
    // gets its Undo Center record.
    const unsure = pick.some((o) => status(o) === 'failed' || status(o) === 'cancelled');
    const done = removedApps(pick, status, unsure ? await scanInstalledApps().catch(() => null) : null);
    if (done.length) write([...read().filter((r) => !done.some((d) => d.name === r.name)), ...done.map((d) => ({ name: d.name, title: d.title, store: d.store, gone: d.gone, when: new Date().toISOString(), newAccounts: !!alsoNewAccounts && isElevated() }))]);
    last = last.filter((o) => !done.includes(o));
    return s;
  });

  ipcMain.handle('debloat-removed', () => read());

  ipcMain.handle('debloat-reinstall', async (_e, name: string): Promise<RunSummary> => {
    winOnly();
    const rec = read().find((r) => r.name === String(name));
    if (!rec) throw new Error('MendKit has no record of removing that app.');
    if (rec.gone) throw new Error(`Microsoft no longer offers ${rec.title}, so it cannot be installed again.`);
    if (!rec.store) throw new Error(`${rec.title} is not in MendKit's Store list. Open the Microsoft Store, search for ${rec.title} and click Get.`);
    const s = await engine.runSteps('debloat-reinstall', `Install ${rec.title} again`, 'tool', [reinstallCommand(rec.title, rec.store)], { elevated: isElevated() });
    if (s.steps[0]?.status === 'ok') write(read().filter((r) => r.name !== rec.name));
    return s;
  });

  ipcMain.handle('debloat-open-store', (_e, name: string) => {
    const rec = read().find((r) => r.name === String(name));
    if (!rec) throw new Error('MendKit has no record of removing that app.');
    return shell.openExternal(rec.store ? `ms-windows-store://pdp/?productid=${rec.store}` : `ms-windows-store://search/?query=${encodeURIComponent(rec.title)}`);
  });
}
