import { BrowserWindow } from 'electron';
import { Engine } from '../engine/runner';
import { Catalog } from '../engine/types';
import { registerDebloat } from './debloat';
import { registerEncryption } from './encryption';
import { registerHijack } from './hijack';
import { registerNewBuild } from './newbuild';
import { registerSysinfo } from './sysinfo';
import { registerToolbox } from './toolbox';

/**
 * Hijacked settings, drive encryption and recovery key, the new build check, and the Windows suite:
 * removing preinstalled apps, system information, and the repair toolbox.
 */
export function registerFeatures2(ctx: { engine: Engine; catalog: Catalog; getWin: () => BrowserWindow | null; technician: () => boolean }): void {
  registerHijack({ engine: ctx.engine });
  registerEncryption(ctx);
  registerNewBuild();
  registerDebloat({ engine: ctx.engine });
  registerSysinfo(ctx);
  registerToolbox(ctx);
}
