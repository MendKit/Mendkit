import { app, ipcMain } from 'electron';
import * as path from 'path';
import { Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { loadToolbox, toolboxGroups, toolboxPlan } from '../engine/toolbox';
import { Catalog, CommandDef, RunSummary } from '../engine/types';
import { isElevated } from './system';
import { guardCommands } from './drivesguard';

/** The repair toolbox: tick repairs from groups and run them in one job, with a restore point first. */
export function registerToolbox(ctx: { engine: Engine; catalog: Catalog; technician: () => boolean }): void {
  const tb = loadToolbox(path.join(app.getAppPath(), 'definitions'));

  ipcMain.handle('toolbox-groups', () => toolboxGroups(tb, ctx.catalog));

  ipcMain.handle('toolbox-run', async (_e, ids: string[], confirmed?: boolean, overrideGates?: boolean): Promise<RunSummary> => {
    if (!ctx.technician()) throw new Error('The repair toolbox needs Technician mode. Turn on Technician mode, then try again.');
    const plan = toolboxPlan(tb, ctx.catalog, ids);
    // Anything that changes or deletes something runs only after the screen's question, after a restore point.
    if (plan.risky) requireConfirmed(confirmed, 'Running these repairs');
    await guardCommands(plan.steps.filter((x): x is CommandDef => 'exec' in x)); // drives-usb: failing drive, image first
    const title = `Repair toolbox: ${plan.steps.length} repair${plan.steps.length === 1 ? '' : 's'}`;
    const opts = { elevated: isElevated(), overrideGates: overrideGates === true };
    const net = ctx.catalog.platform === 'win32' ? 'restore point' : 'snapshot';
    if (plan.net) return ctx.engine.runStepsGuarded(plan.net, 'repair-toolbox', title, plan.steps, opts, `The ${net} could not be saved, so no repair was run. To run them anyway, tick "Carry on without a ${net}" and click Run again.`);
    return ctx.engine.runCommands('repair-toolbox', title, plan.steps.map((s) => s.id), opts);
  });
}
