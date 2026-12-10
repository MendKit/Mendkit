import { app, ipcMain } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { RunSummary } from '../engine/types';
import { analyse, Finding, fixStep, loadHijackLists, undoStep, UndoRecord } from '../engine/hijack';
import { readHijackFacts } from './hijackprobe';
import { isElevated } from './system';

/**
 * Hijacked settings: scan (read-only), put back the findings the technician ticks (each kept in a journal
 * with what was there before), and the Undo Center's list and undo for those fixes.
 */
export function registerHijack(ctx: { engine: Engine }): void {
  const { engine } = ctx;
  const lists = loadHijackLists(path.join(app.getAppPath(), 'definitions'));
  const journalFile = () => path.join(app.getPath('userData'), 'hijack-undo.json');
  const backupDir = () => path.join(app.getPath('userData'), 'hijack-backups');
  const readJournal = (): UndoRecord[] => {
    try {
      const j = JSON.parse(fs.readFileSync(journalFile(), 'utf8'));
      return Array.isArray(j) ? j : [];
    } catch {
      return [];
    }
  };
  const writeJournal = (j: UndoRecord[]) => fs.writeFileSync(journalFile(), JSON.stringify(j, null, 2));
  let last: Map<string, Finding> = new Map();

  ipcMain.handle('hijack-scan', async () => {
    const facts = await readHijackFacts({ elevated: isElevated(), browsers: lists.browsers.linux });
    const checks = analyse(facts, lists);
    last = new Map(checks.flatMap((c) => c.findings).map((f) => [f.id, f]));
    return { checks, elevated: isElevated(), platform: process.platform };
  });

  ipcMain.handle('hijack-fix', async (_e, ids: string[], confirmed?: boolean): Promise<RunSummary> => {
    requireConfirmed(confirmed, 'Putting back hijacked settings');
    const pick = (Array.isArray(ids) ? ids : []).map((id) => last.get(String(id))).filter((f): f is Finding => !!f && !!f.fix);
    if (!pick.length) throw new Error('Nothing that MendKit can put back was ticked. Scan again, then tick the items to fix.');
    fs.mkdirSync(backupDir(), { recursive: true });
    const built = pick.map((f, n) => fixStep(process.platform, f, n, backupDir()));
    const summary = await engine.runSteps('hijack-fix', 'Put back hijacked settings', 'command', built.map((b) => b.step), { elevated: isElevated() });
    const done = built.filter((b) => summary.steps.find((s) => s.command === b.step.id)?.status === 'ok').map((b) => b.record);
    if (done.length) writeJournal([...readJournal(), ...done]);
    // Findings that were put back cannot be fixed twice from the same scan.
    for (const b of built) if (done.includes(b.record)) last.delete(pick[built.indexOf(b)].id);
    return summary;
  });

  ipcMain.handle('hijack-undo-list', () => readJournal().map((r) => ({ id: r.id, when: r.when, title: r.title, check: r.check })));

  ipcMain.handle('hijack-undo', async (_e, id: string): Promise<RunSummary> => {
    const rec = readJournal().find((r) => r.id === String(id));
    if (!rec) throw new Error('MendKit has no record of that change. It may have been put back already.');
    if (rec.platform !== process.platform) throw new Error('That change was made on another system and cannot be put back here.');
    const step = undoStep(rec);
    const summary = await engine.runSteps('hijack-undo', `Put back: ${rec.title}`, 'command', [step], { elevated: isElevated() });
    if (summary.steps[0]?.status === 'ok') writeJournal(readJournal().filter((r) => r.id !== rec.id));
    return summary;
  });
}
