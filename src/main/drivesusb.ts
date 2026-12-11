import { app, BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Engine } from '../engine/runner';
import { registerDrivesGuard } from './drivesguard';
import { registerImaging } from './imaging';
import { getCacheDir } from './offline';
import { inRescueMode, registerRescue } from './rescue';
import { registerSsd } from './ssd';
import { registerWinUsb } from './winusb';

/**
 * Drives and USB kits, registered in one place: the failing-drive guard, Image a failing drive, the SSD upgrade
 * assistant, the MendKit Rescue USB (and rescue mode), and the Windows install USB kit. Recover deleted files is
 * registered with the rest of Recover (src/main/recover.ts).
 */
export function registerDrivesUsb(ctx: { engine: Engine; getWin: () => BrowserWindow | null; logDir: string; shop: () => string }): void {
  let bucket = '';
  try {
    bucket = String(JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'definitions', 'update.json'), 'utf8')).url ?? '').replace(/\/$/, '');
  } catch {
    /* no update source: downloads are refused with a plain message */
  }
  // Folders MendKit needs: a drive holding any of them is never offered for erasing (as for secure erase).
  const keepPaths = (): string[] => {
    const list = [app.getAppPath(), process.execPath, app.getPath('userData'), ctx.logDir, os.homedir(), process.env.PORTABLE_EXECUTABLE_DIR ?? '', process.env.APPIMAGE ?? ''];
    try {
      list.push(getCacheDir());
    } catch {
      /* no offline cache */
    }
    return [...new Set(list.filter(Boolean))];
  };
  registerDrivesGuard();
  registerImaging({ engine: ctx.engine, getWin: ctx.getWin, rescue: inRescueMode, keepPaths });
  registerSsd({ engine: ctx.engine });
  registerRescue({ engine: ctx.engine, getWin: ctx.getWin, bucket });
  registerWinUsb({ engine: ctx.engine, getWin: ctx.getWin, bucket, shop: ctx.shop, keepPaths });
}
