import { BrowserWindow } from 'electron';
import { Engine } from '../engine/runner';
import { registerEncryption } from './encryption';
import { registerHijack } from './hijack';
import { registerNewBuild } from './newbuild';

/** Hijacked settings, drive encryption and recovery key, and the new build check. */
export function registerFeatures2(ctx: { engine: Engine; getWin: () => BrowserWindow | null }): void {
  registerHijack({ engine: ctx.engine });
  registerEncryption(ctx);
  registerNewBuild();
}
