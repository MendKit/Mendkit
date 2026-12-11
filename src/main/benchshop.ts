import { BrowserWindow } from 'electron';
import { Engine } from '../engine/runner';
import { Catalog } from '../engine/types';
import { registerBenchTests } from './benchtests';
import { registerHealthCheckin } from './healthcheckin';
import { linkedJob, registerShopQueue } from './shopqueue';

/**
 * Bench and shop features: burn-in and memory test (Hardware Tests), the shop job queue, and the health
 * check-in. One call from main.ts registers them all.
 */
export function registerBenchShop(ctx: { engine: Engine; catalog: Catalog; logDir: string; getWin: () => BrowserWindow | null; settings: { helpContact?: { name: string; email: string; phone: string } }; technician: () => boolean; portable: boolean }): void {
  const jobRef = () => linkedJob().then((j) => (j ? { number: j.number, customer: j.customer.name } : null));
  registerBenchTests({ engine: ctx.engine, logDir: ctx.logDir, getWin: ctx.getWin, settings: ctx.settings, jobRef });
  registerShopQueue({ getWin: ctx.getWin, settings: ctx.settings, technician: ctx.technician });
  registerHealthCheckin({ engine: ctx.engine, catalog: ctx.catalog, logDir: ctx.logDir, getWin: ctx.getWin, settings: ctx.settings, portable: ctx.portable, technician: ctx.technician });
}

export { healthAfterMaintenance } from './healthcheckin';
