import { app, ipcMain } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { EngineEvent, RunSummary } from '../engine/types';
import { analyse, Finding, fixStep, JournalContext, loadHijackLists, readUndoJournal, undoDetails, undoStep, UndoRecord, writeUndoJournal } from '../engine/hijack';
import { hostsFilePath, readHijackFacts } from './hijackprobe';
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
  // Only records MendKit's own fixes could have written are read: the file is in the user's own folder, and an
  // undo may run with administrator rights.
  const journalCtx = (): JournalContext => ({ platform: process.platform, backupDir: backupDir(), home: os.homedir(), hostsFile: hostsFilePath() });
  const readJournal = (): UndoRecord[] => readUndoJournal(journalFile(), journalCtx());
  const writeJournal = (j: UndoRecord[]) => writeUndoJournal(journalFile(), j);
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
    // Each change is recorded as soon as its step succeeds, so a crash or restart half-way never leaves a
    // change MendKit made without its way back.
    const done = new Set<number>();
    const onEvent = (e: EngineEvent) => {
      if (e.type !== 'step-end' || e.result.status !== 'ok' || !built[e.index] || done.has(e.index)) return;
      done.add(e.index);
      writeJournal([...readJournal(), built[e.index].record]);
    };
    engine.on('event', onEvent);
    let summary: RunSummary;
    try {
      summary = await engine.runSteps('hijack-fix', 'Put back hijacked settings', 'command', built.map((b) => b.step), { elevated: isElevated() });
    } finally {
      engine.off('event', onEvent);
    }
    // Findings that were put back cannot be fixed twice from the same scan.
    built.forEach((b, i) => {
      if (summary.steps.find((s) => s.command === b.step.id)?.status === 'ok') last.delete(pick[i].id);
    });
    return summary;
  });

  ipcMain.handle('hijack-undo-list', () => readJournal().map((r) => ({ id: r.id, when: r.when, title: r.title, check: r.check, details: undoDetails(r) })));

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
