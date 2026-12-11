import { ipcMain } from 'electron';
import { requireConfirmed } from '../engine/safety';
import { DiskHealth, failingDriveError, heavyOnDrive } from '../engine/smart';
import { CommandDef } from '../engine/types';
import { diskOfPath, forgetHealth, readHealth, systemDiskId } from './diskprobe';
import { scriptsDir } from './paths';

/**
 * Failing drive, image first. Before a job that works a drive hard (a repairing disk check, defragmenting, a
 * full scan, a backup that reads everything and reads it again to check it, a deep search for deleted files),
 * the main process looks at that drive's own health record. If it is failing, the job is refused with a
 * message the screen turns into a choice: image the drive first, or carry on. Carrying on is the technician's
 * explicit choice for that drive, asked in a question and remembered for 30 minutes.
 */

const acks = new Map<string, number>();
const ACK_MS = 30 * 60 * 1000;

async function failing(ids: (string | null)[]): Promise<DiskHealth | null> {
  const want = ids.filter((x): x is string => !!x);
  if (!want.length) return null;
  let list: DiskHealth[] = [];
  try {
    list = await readHealth(scriptsDir());
  } catch {
    return null; // health unknown: nothing to warn about
  }
  for (const id of want) {
    const h = list.find((x) => x.id === id && x.failing);
    if (h && !((acks.get(id) ?? 0) > Date.now())) return h;
  }
  return null;
}

/** Throws the failing-drive refusal when one of these drives is failing and the technician has not chosen to carry on. */
export async function guardHeavy(job: string, diskIds: (string | null)[]): Promise<void> {
  const h = await failing(diskIds);
  if (h) throw new Error(failingDriveError(h, job));
}

/** For catalog commands and recipes: these work on the drive the system runs from. */
export async function guardCommands(defs: Pick<CommandDef, 'exec' | 'args'>[]): Promise<void> {
  const job = defs.map((d) => heavyOnDrive(d)).find(Boolean);
  if (!job) return;
  await guardHeavy(job, [await systemDiskId(scriptsDir(), 60 * 1000).catch(() => null)]);
}

/** For a job on a folder or drive letter: the drive that holds it. */
export async function guardPath(job: string, p: string): Promise<void> {
  await guardHeavy(job, [await diskOfPath(p).catch(() => null)]);
}

export function registerDrivesGuard(): void {
  // Drive health for the screens (the Dashboard notice, the imaging and SSD screens). Read-only.
  ipcMain.handle('drives-health', async (_e, force?: boolean) => {
    if (force === true) forgetHealth();
    const list = await readHealth(scriptsDir(), force === true);
    return { list, system: await systemDiskId(scriptsDir()).catch(() => null) };
  });
  // "Carry on anyway" for one failing drive: asked under the warning, refused here without that answer.
  ipcMain.handle('drives-failing-ack', (_e, id: string, confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Carrying on with a failing drive');
    acks.set(String(id), Date.now() + ACK_MS);
    return true;
  });
}
