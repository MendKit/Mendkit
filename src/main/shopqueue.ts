import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { intakeFormHtml, labelHtml } from '../engine/shopforms';
import { computerKey } from '../engine/computerkey';
import { cleanJob, filterJobs, isJobId, JobFilter, jobForComputer, JobQueue, jobsCsv, LABEL_SIZES, LabelSize, linkedHere, parseJobRef, ScalarField, ShopJob } from '../engine/shopqueue';
import { addCheckIn, measureSpeed, readCheckIns } from './checkin';
import { jobRecordFor, saveNewFile } from './job';
import { friendlyOsName } from './system';

/**
 * The shop job queue (Technician mode): jobs shared by every MendKit in the shop through a folder the
 * technician picks. The folder's path and the technician's name are this computer's own settings; the jobs
 * live only in that folder. No credentials for the folder are asked for or kept: the system's own connection
 * to the share is used.
 *
 * "Start work on this computer" links a job to the computer MendKit is running on: a check-in is made here
 * (snapshot, hand-back checks, job report) and the job records the computer's model and serial number, and its
 * own key (computerKey). A MendKit on a technician's USB stick keeps the check-ins of every customer's computer
 * it was used on, so a job counts as "on this computer" only when that key matches, never by check-in alone.
 */

export interface ShopCtx {
  getWin: () => BrowserWindow | null;
  settings: { helpContact?: { name: string; email: string; phone: string } };
  technician: () => boolean;
}

interface Local {
  folder: string;
  technician: string;
}

const localFile = () => path.join(app.getPath('userData'), 'shop-queue.json');
export function readLocal(): Local {
  try {
    const j = JSON.parse(fs.readFileSync(localFile(), 'utf8'));
    return { folder: typeof j.folder === 'string' ? j.folder : '', technician: String(j.technician ?? '').slice(0, 80) };
  } catch {
    return { folder: '', technician: '' };
  }
}
const writeLocal = (l: Local) => fs.writeFileSync(localFile(), JSON.stringify(l, null, 1));

/** The shop job this computer is linked to (by its check-in here), for the burn-in certificate and the health check-in. */
export async function linkedJob(): Promise<ShopJob | null> {
  const l = readLocal();
  if (!l.folder) return null;
  const ids = new Set(readCheckIns().map((c) => c.id));
  try {
    const q = new JobQueue(l.folder);
    if (!fs.existsSync(q.jobsDir)) return null;
    const { jobs } = await q.list();
    return jobForComputer(jobs, computerKey(), ids);
  } catch {
    return null;
  }
}

function machineFacts(): Pick<ShopJob['computer'], 'maker' | 'model' | 'serial' | 'os' | 'cpu' | 'memory' | 'hostname'> {
  let m: any = {};
  try {
    m = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'machine.json'), 'utf8'));
  } catch {
    /* not read yet */
  }
  return { maker: String(m.maker ?? ''), model: String(m.model ?? ''), serial: String(m.serial ?? ''), os: friendlyOsName(), cpu: os.cpus()[0]?.model?.trim() ?? '', memory: `${Math.round(os.totalmem() / 1024 ** 3)} GB`, hostname: os.hostname() };
}

export function registerShopQueue(ctx: ShopCtx): void {
  const tech = () => {
    if (!ctx.technician()) throw new Error('The job queue needs Technician mode.');
  };
  const queue = (): JobQueue => {
    const l = readLocal();
    if (!l.folder) throw new Error('Choose the shop\'s shared folder first.');
    if (!fs.existsSync(l.folder)) throw new Error(`The shared folder ${l.folder} cannot be reached. Check the network or the sync program, then try again.`);
    return new JobQueue(l.folder);
  };
  const who = () => readLocal().technician || os.userInfo().username;
  const shop = () => ctx.settings.helpContact ?? { name: '', email: '', phone: '' };

  ipcMain.handle('shop-info', () => {
    const l = readLocal();
    let shared = { fee: '', labelSize: 'small' as LabelSize };
    let reachable = false;
    if (l.folder) {
      reachable = fs.existsSync(l.folder);
      if (reachable) shared = new JobQueue(l.folder).readShared();
    }
    return { folder: l.folder, root: l.folder ? JobQueue.resolveRoot(l.folder) : '', reachable, technician: l.technician, who: who(), shared, shop: shop(), machine: { ...machineFacts() }, computer: computerKey(), checkins: readCheckIns().map((c) => c.id), labelSizes: LABEL_SIZES };
  });

  ipcMain.handle('shop-pick-folder', async () => {
    tech();
    const opts = { title: 'Choose the shop\'s shared folder for the job queue', properties: ['openDirectory' as const, 'createDirectory' as const] };
    const w = ctx.getWin();
    const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
    if (r.canceled || !r.filePaths[0]) return null;
    const q = new JobQueue(r.filePaths[0]);
    q.ensure();
    writeLocal({ ...readLocal(), folder: r.filePaths[0] });
    return q.root;
  });

  ipcMain.handle('shop-disconnect', () => {
    // Forgets the folder on this computer (before a customer's computer goes home). The jobs stay in the folder.
    writeLocal({ ...readLocal(), folder: '' });
    return true;
  });

  ipcMain.handle('shop-set-tech', (_e, name: string) => {
    tech();
    writeLocal({ ...readLocal(), technician: String(name ?? '').trim().slice(0, 80) });
    return true;
  });

  ipcMain.handle('shop-set-shared', (_e, s: { fee: string; labelSize: string }) => {
    tech();
    queue().writeShared({ fee: String(s?.fee ?? ''), labelSize: String(s?.labelSize ?? 'small') });
    return queue().readShared();
  });

  ipcMain.handle('shop-list', async (_e, f: JobFilter) => {
    tech();
    const { jobs, problems } = await queue().list();
    return { jobs: filterJobs(jobs, f ?? {}), total: jobs.length, problems };
  });

  ipcMain.handle('shop-find', async (_e, text: string) => {
    tech();
    const ref = parseJobRef(String(text ?? ''));
    if (!ref) return [];
    return queue().find(ref);
  });

  ipcMain.handle('shop-get', (_e, id: string) => {
    tech();
    if (!isJobId(id)) throw new Error('That is not a job.');
    const j = queue().read(id);
    if (!j) throw new Error('That job is not in the shared folder.');
    return j;
  });

  ipcMain.handle('shop-create', (_e, input: Partial<ShopJob>) => {
    tech();
    return queue().create(cleanJob({ ...input, technician: input?.technician || who() }), who());
  });

  ipcMain.handle('shop-save', (_e, base: ShopJob, mine: ShopJob, resolve?: Partial<Record<ScalarField, 'mine' | 'theirs'>>) => {
    tech();
    return queue().save(base, mine, who(), resolve && typeof resolve === 'object' ? resolve : {});
  });

  /** Links the job to this computer: a check-in here (for the snapshot, hand-back checks and report) and the computer's details in the job. */
  ipcMain.handle('shop-attach', async (_e, id: string) => {
    tech();
    const q = queue();
    const j = q.read(String(id));
    if (!j) throw new Error('That job is not in the shared folder.');
    // The job's check-in is reused only on the computer it was made on (its key), not because a USB stick's
    // MendKit happens to hold a check-in with that id from another customer's computer.
    let checkinId = linkedHere(j, computerKey(), readCheckIns().map((c) => c.id)) ? j.computer.checkinId : '';
    if (!checkinId) {
      // The speed score at check-in, as the Check-in screen takes it.
      const before = (await measureSpeed().catch(() => null)) ?? undefined;
      checkinId = addCheckIn({ customer: { ...j.customer }, device: j.computer.description || `${os.hostname()}: ${friendlyOsName()}`, problem: j.problem, accessories: j.accessories, condition: j.condition, notes: `Shop job ${j.number}`, backupOk: true, before }).id;
    }
    const mine = cleanJob(j);
    mine.computer = { ...mine.computer, ...machineFacts(), description: mine.computer.description || `${os.hostname()}`, checkinId, computerId: computerKey(), linkedAt: new Date().toISOString() };
    const r = await q.save(j, mine, who());
    return { ...r, checkinId };
  });

  /** Copies what the check-in here knows (snapshot taken, hand-back checks) into the job. */
  ipcMain.handle('shop-sync-results', async (_e, id: string, reportMade?: boolean) => {
    tech();
    const q = queue();
    const j = q.read(String(id));
    if (!j) throw new Error('That job is not in the shared folder.');
    const rec = linkedHere(j, computerKey(), readCheckIns().map((c) => c.id)) ? jobRecordFor(j.computer.checkinId) : null;
    if (!rec) throw new Error('This job is not linked to this computer. Open it on the computer it is linked to, or click "Start work on this computer" first.');
    const mine = cleanJob(j);
    if (rec.before) mine.links.snapshotAt = rec.before.at;
    if (rec.checks && rec.checksAt) {
      const need = rec.checks.filter((c) => c.level === 'problem' || c.level === 'attention');
      mine.links.handback = { at: rec.checksAt, problems: rec.checks.filter((c) => c.level === 'problem').length, attention: rec.checks.filter((c) => c.level === 'attention').length, lines: need.slice(0, 20).map((c) => `${c.title}: ${c.report ?? c.message}`) };
    }
    if (reportMade === true) mine.links.reportAt = new Date().toISOString();
    return q.save(j, mine, who());
  });

  /** The intake form or the label, printed or saved as a PDF. */
  ipcMain.handle('shop-print', async (_e, id: string, what: 'intake' | 'label', how: 'print' | 'pdf') => {
    tech();
    const q = queue();
    const j = q.read(String(id));
    if (!j) throw new Error('That job is not in the shared folder.');
    const shared = q.readShared();
    const html = what === 'label' ? labelHtml(j, shared.labelSize, shop().name) : intakeFormHtml(j, shop(), { fee: shared.fee, version: app.getVersion() });
    let file: string | null = null;
    if (how === 'pdf') {
      file = await saveNewFile(ctx.getWin(), what === 'label' ? 'Save the job label' : 'Save the intake form', app.getPath('documents'), `${what === 'label' ? 'Label' : 'Intake form'} - job ${j.number}.pdf`, { name: 'PDF', extensions: ['pdf'] });
      if (!file) return null;
    }
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false } });
    try {
      await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      if (how === 'print') return await new Promise<boolean>((resolve) => w.webContents.print({ printBackground: true }, (ok) => resolve(ok)));
      const pdf = await w.webContents.printToPDF({ preferCSSPageSize: true, printBackground: true });
      fs.writeFileSync(file!, pdf, { flag: 'wx' });
      return file;
    } finally {
      w.destroy();
    }
  });

  ipcMain.handle('shop-export-csv', async (_e, f: JobFilter) => {
    tech();
    const { jobs } = await queue().list();
    const list = filterJobs(jobs, f ?? {});
    const file = await saveNewFile(ctx.getWin(), 'Export the job list', app.getPath('documents'), `Job list ${new Date().toISOString().slice(0, 10)}.csv`, { name: 'Spreadsheet (CSV)', extensions: ['csv'] });
    if (!file) return null;
    fs.writeFileSync(file, jobsCsv(list), { flag: 'wx' });
    return { file, count: list.length };
  });
}
