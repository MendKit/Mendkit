import { ipcMain } from 'electron';
import { spawn } from 'child_process';
import { buildChecks } from '../engine/newbuild';
import { onPath } from '../engine/catalog';
import { readBuildFacts } from './newbuildprobe';
import { isElevated } from './system';

/** New build check: read-only, plus opening the system's own Disk Management and Device Manager. */
export function registerNewBuild(): void {
  ipcMain.handle('build-scan', async () => {
    const facts = await readBuildFacts({ elevated: isElevated() });
    return { checks: buildChecks(facts), facts, platform: process.platform, elevated: isElevated() };
  });

  ipcMain.handle('build-open', (_e, what: string) => {
    const start = (file: string, args: string[]) => {
      const p = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: false });
      p.on('error', () => undefined);
      p.unref();
      return true;
    };
    if (process.platform === 'win32') {
      if (what === 'disk-management') return start('mmc.exe', ['diskmgmt.msc']);
      if (what === 'device-manager') return start('mmc.exe', ['devmgmt.msc']);
    } else if (process.platform === 'linux') {
      if (what === 'disk-management') {
        for (const app of ['gnome-disks', 'gparted', 'partitionmanager']) if (onPath(app)) return start(app, []);
        throw new Error('No disk tool is installed. Install GNOME Disks or GParted from the Tools screen.');
      }
      if (what === 'device-manager') throw new Error('Linux has no Device Manager. The list above names each device without a driver.');
    }
    throw new Error('Unknown tool');
  });
}
