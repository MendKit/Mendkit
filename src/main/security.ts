import { BrowserWindow } from 'electron';
import { Engine } from '../engine/runner';
import { Catalog, RunSummary } from '../engine/types';
import { registerNetTools } from './nettools';
import { registerSignin } from './signin';
import { registerUninstall } from './uninstall';
import { registerVirus } from './virus';

/**
 * MERGE HOOK (agent/security-tools): virus removal, sign-in help, network tools and the full uninstaller.
 * main.ts calls this once; each feature keeps its handlers in its own file.
 */
export function registerSecurity(ctx: { engine: Engine; catalog: Catalog; getWin: () => BrowserWindow | null; technician: () => boolean; noteToolRun: (s: RunSummary) => void }): void {
  registerVirus(ctx);
  registerSignin(ctx);
  registerNetTools(ctx);
  registerUninstall(ctx);
}
