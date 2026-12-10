import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { RunSummary } from '../engine/types';
import { addKeyCommand, encryptionChecks, isMount, keyFileText, removeAddedKeyCommand, resumeCommand, suspendCommand } from '../engine/encryption';
import { readEncryptionFacts, windowsRecoveryKeys } from './encryptionprobe';
import { isElevated } from './system';

/**
 * Drive encryption and recovery key: read the state, show and save the BitLocker recovery key, pause
 * protection for one restart before firmware work and resume it, and add a recovery key where none exists
 * (recorded, so the Undo Center can remove exactly that key again).
 */
export function registerEncryption(ctx: { engine: Engine; getWin: () => BrowserWindow | null }): void {
  const { engine } = ctx;
  const win = process.platform === 'win32';
  const journalFile = () => path.join(app.getPath('userData'), 'encryption-added-keys.json');
  type Added = { id: string; mount: string; when: string };
  const readAdded = (): Added[] => {
    try {
      const j = JSON.parse(fs.readFileSync(journalFile(), 'utf8'));
      return Array.isArray(j) ? j : [];
    } catch {
      return [];
    }
  };
  const needWindowsAdmin = () => {
    if (!win) throw new Error('This is for Windows drives encrypted with BitLocker.');
    if (!isElevated()) throw new Error('Reading the recovery key needs MendKit running as administrator. On the Dashboard, click Restart as administrator, then try again.');
  };

  ipcMain.handle('encryption-scan', async () => {
    const facts = await readEncryptionFacts({ elevated: isElevated() });
    return { checks: encryptionChecks(facts), facts, elevated: isElevated(), platform: process.platform };
  });

  ipcMain.handle('encryption-keys', async (_e, mount: string) => {
    needWindowsAdmin();
    if (!isMount(mount)) throw new Error('Not a drive letter');
    const keys = await windowsRecoveryKeys(mount);
    if (!keys.length) throw new Error(`No recovery key could be read for ${mount}.`);
    return keys;
  });

  ipcMain.handle('encryption-save-key', async (_e, mount: string) => {
    needWindowsAdmin();
    if (!isMount(mount)) throw new Error('Not a drive letter');
    const keys = await windowsRecoveryKeys(mount);
    if (!keys.length) throw new Error(`No recovery key could be read for ${mount}.`);
    const w = ctx.getWin();
    const opts = { title: 'Save the recovery key', defaultPath: `BitLocker recovery key ${os.hostname()} ${mount.replace(':', '')}.txt`, filters: [{ name: 'Text file', extensions: ['txt'] }] };
    const r = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts);
    if (r.canceled || !r.filePath) return null;
    // A key kept on the drive it unlocks cannot be read when that drive is locked.
    if (path.parse(path.resolve(r.filePath)).root.toUpperCase().startsWith(mount.toUpperCase())) throw new Error(`Choose another drive, such as a USB stick: a key saved on ${mount} cannot be read when ${mount} is locked.`);
    fs.writeFileSync(r.filePath, keyFileText({ computer: os.hostname(), mount, keys, when: new Date() }));
    return r.filePath;
  });

  const runOne = (id: string, title: string, def: ReturnType<typeof suspendCommand>): Promise<RunSummary> => engine.runSteps(id, title, 'command', [def], { elevated: isElevated() });

  ipcMain.handle('encryption-suspend', async (_e, mount: string, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Pausing BitLocker');
    if (!win || !isMount(mount)) throw new Error('Not a BitLocker drive');
    return runOne('bitlocker-suspend', `Pause BitLocker on ${mount} for one restart`, suspendCommand(mount));
  });

  ipcMain.handle('encryption-resume', async (_e, mount: string, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Resuming BitLocker');
    if (!win || !isMount(mount)) throw new Error('Not a BitLocker drive');
    return runOne('bitlocker-resume', `Resume BitLocker on ${mount}`, resumeCommand(mount));
  });

  ipcMain.handle('encryption-add-key', async (_e, mount: string, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Adding a recovery key');
    if (!win || !isMount(mount)) throw new Error('Not a BitLocker drive');
    let id = '';
    const sub = (e: { type: string; text?: string }) => {
      const m = e.type === 'output' ? /NEW_KEY_ID: (\{[0-9A-F-]{36}\})/i.exec(e.text ?? '') : null;
      if (m) id = m[1];
    };
    engine.on('event', sub);
    let s: RunSummary;
    try {
      s = await runOne('bitlocker-add-key', `Add a recovery key to ${mount}`, addKeyCommand(mount));
    } finally {
      engine.off('event', sub);
    }
    if (s.steps[0]?.status === 'ok' && id) fs.writeFileSync(journalFile(), JSON.stringify([...readAdded(), { id, mount, when: new Date().toISOString() }], null, 2));
    return s;
  });

  ipcMain.handle('encryption-added-keys', () => readAdded());

  ipcMain.handle('encryption-remove-added-key', async (_e, id: string, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Removing the recovery key MendKit added');
    if (!win) throw new Error('This is for Windows drives encrypted with BitLocker.');
    const rec = readAdded().find((a) => a.id === String(id));
    if (!rec) throw new Error('MendKit has no record of adding that key.');
    const s = await runOne('bitlocker-remove-added-key', `Remove the recovery key MendKit added to ${rec.mount}`, removeAddedKeyCommand(rec.mount, rec.id));
    if (s.steps[0]?.status === 'ok') fs.writeFileSync(journalFile(), JSON.stringify(readAdded().filter((a) => a.id !== rec.id), null, 2));
    return s;
  });

  ipcMain.handle('encryption-open', (_e, what: string) => {
    if (what === 'msa') return shell.openExternal('https://account.microsoft.com/devices/recoverykey');
    if (what === 'filevault' && process.platform === 'darwin') return shell.openExternal('x-apple.systempreferences:com.apple.preference.security?FileVault');
    throw new Error('Unknown page');
  });
}
