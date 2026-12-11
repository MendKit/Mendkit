import { app, BrowserWindow, ipcMain, shell } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { certificateHtml, cleanOptions, DEFAULT_LIMITS, GpuStats, PRESET_MINUTES, safeMemoryMb } from '../engine/burnin';
import { onPath } from '../engine/catalog';
import { appleDiagnosticsSteps, APPLE_MEMORY_CODES, requestedOn, memdiagResult, MEMTEST86_READING, memtesterCommand, memtesterResult, parseMemdiagEvents, parseMemtester } from '../engine/memtest';
import { requireConfirmed } from '../engine/safety';
import { Engine } from '../engine/runner';
import { RunSummary } from '../engine/types';
import { availableMemory, hardwareErrorsSince, listDisks, listVolumes, makeSampler, readMemdiagXml } from './burninprobe';
import { BurnIn, GpuDriver, latestBurnIn, markerName, readBurnIn, recoverInterrupted, saveBurnIn } from './burninrun';
import { computerKey } from '../engine/computerkey';
import { diskOfPath } from './diskprobe';
import { guardHeavy } from './drivesguard';
import { saveNewFile } from './job';
import { friendlyOsName, getSpecs, isElevated } from './system';

/**
 * Burn-in and memory test (Hardware Tests). The loads and the record are in burninrun.ts and burninprobe.ts;
 * this file adds MendKit's window: the graphics load window, the live view, the certificate, and the memory
 * test on each system. A burn-in only starts after the screen's question; it writes nothing on the computer
 * but its own records and, when the write test is chosen, a temporary file it deletes again.
 */

export interface BenchCtx {
  engine: Engine;
  logDir: string;
  getWin: () => BrowserWindow | null;
  settings: { helpContact?: { name: string; email: string; phone: string } };
  /** The shop job this computer is linked to, for the certificate. */
  jobRef: () => Promise<{ number: number; customer: string } | null>;
}

const userFile = (n: string) => path.join(app.getPath('userData'), n);

function machine(): { maker: string; model: string; serial: string } {
  try {
    const m = JSON.parse(fs.readFileSync(userFile('machine.json'), 'utf8'));
    return { maker: String(m.maker ?? ''), model: String(m.model ?? ''), serial: String(m.serial ?? '') };
  } catch {
    return { maker: '', model: '', serial: '' };
  }
}

/** The computer's main parts, for the certificate. */
async function certSpecs(gpu: GpuStats | null): Promise<{ label: string; value: string }[]> {
  const secs = await getSpecs().catch(() => []);
  const row = (title: RegExp, key: RegExp) => secs.filter((s) => title.test(s.title)).flatMap((s) => s.rows.filter((r) => key.test(r.k)).map((r) => r.v));
  const out: { label: string; value: string }[] = [];
  out.push({ label: 'Processor', value: row(/^Processor/, /^Model$/)[0] || os.cpus()[0]?.model?.trim() || '' });
  out.push({ label: 'Memory', value: row(/^Memory$/, /^Installed$/)[0] || `${Math.round(os.totalmem() / 1024 ** 3)} GB` });
  const graphics = row(/^Graphics$/, /^Adapter/).map((v) => v.split(', ')[0]);
  out.push({ label: 'Graphics', value: graphics.join('; ') || (gpu && !gpu.software ? gpu.renderer : '') });
  out.push({ label: 'Storage', value: row(/^Storage$/, /^Drive \d/).map((v) => v.split(', ').slice(0, 2).join(' ')).join('; ') });
  out.push({ label: 'System', value: friendlyOsName() });
  return out.filter((x) => x.value);
}

/** The graphics load: MendKit's own page in a window of its own (shown, or hidden). */
function gpuDriver(): GpuDriver {
  let w: BrowserWindow | null = null;
  let last: GpuStats | null = null;
  let crashed = '';
  const gone = (_e: unknown, d: { type: string; reason: string }) => {
    if (d.type === 'GPU' && d.reason !== 'clean-exit') crashed = `the graphics process stopped (${d.reason}), which usually means the graphics driver crashed`;
  };
  const read = async (): Promise<GpuStats | null> => {
    if (!w || w.isDestroyed()) return last ? { ...last, error: last.error || crashed || undefined } : null;
    try {
      const s = (await w.webContents.executeJavaScript('window.mkGpuStats ? window.mkGpuStats() : null', true)) as GpuStats | null;
      if (s) last = { ...s, contextLost: s.contextLost + (crashed ? 1 : 0), error: s.error || crashed || undefined };
    } catch {
      /* the page is busy or gone: keep the last numbers */
    }
    return last;
  };
  return {
    async start(visible: boolean) {
      crashed = '';
      last = null;
      app.on('child-process-gone', gone);
      w = new BrowserWindow({ show: false, width: 960, height: 600, title: 'MendKit graphics load', backgroundColor: '#000000', autoHideMenuBar: true, webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: false } });
      w.webContents.on('render-process-gone', (_e, d) => (crashed = `the graphics load window stopped (${d.reason})`));
      w.on('closed', () => (w = null));
      await w.loadFile(path.join(app.getAppPath(), 'renderer', 'gpuload.html'));
      if (visible) w.showInactive();
    },
    stats: read,
    async stop() {
      const s = await read();
      if (w && !w.isDestroyed()) {
        await w.webContents.executeJavaScript('window.mkGpuStop && window.mkGpuStop()', true).catch(() => undefined);
        w.destroy();
      }
      w = null;
      app.removeListener('child-process-gone', gone as never);
      return s;
    },
  };
}

export function registerBenchTests(ctx: BenchCtx): void {
  // One marker per computer: a USB stick's MendKit visits many, and only this one can tell whether it restarted.
  const marker = userFile(markerName(computerKey()));
  // A burn-in still marked as running means the computer restarted or MendKit closed during it.
  void recoverInterrupted(marker, ctx.logDir, computerKey()).catch(() => undefined);

  let current: BurnIn | null = null;
  const send = (e: object) => ctx.getWin()?.webContents.send('mendkit:burnin', e);

  ipcMain.handle('burnin-info', async () => {
    const elevated = isElevated();
    const sampler = makeSampler();
    const [disks, volumes, avail, s] = await Promise.all([listDisks(elevated).catch(() => []), listVolumes().catch(() => []), availableMemory(), sampler.sample(0)]);
    const mem = safeMemoryMb(os.totalmem(), avail);
    const last = latestBurnIn(ctx.logDir);
    return {
      platform: process.platform,
      elevated,
      threads: os.cpus().length,
      memory: { totalGb: Math.round(os.totalmem() / 1024 ** 3), testMb: mem.mb, limitedBy: mem.limitedBy },
      disks,
      volumes: volumes.map((v) => ({ ...v, freeGb: Math.round(v.freeBytes / 1024 ** 3) })),
      sensors: { cpu: s.temps.some((t) => t.kind === 'cpu') || !!s.pressure, temps: s.temps.slice(0, 12), note: sampler.note() },
      gpu: app.getGPUFeatureStatus(),
      limits: DEFAULT_LIMITS,
      presets: PRESET_MINUTES,
      canAskRoot: process.platform === 'darwin' || (process.platform === 'linux' && onPath('pkexec')),
      running: !!current,
      last: last ? { logFile: last.logFile, startedAt: last.record.startedAt, ended: last.record.ended } : null,
    };
  });

  ipcMain.handle('burnin-start', async (_e, raw: unknown, confirmed?: boolean, macTemps?: boolean) => {
    // Heavy load makes the computer hot and loud: only after the screen's question, which lists the parts and the limits.
    requireConfirmed(confirmed, 'A burn-in test');
    if (current) throw new Error('A burn-in is already running.');
    if (ctx.engine.isBusy()) throw new Error('Another job is running. Wait for it to finish first.');
    const o = cleanOptions(raw as never);
    // Failing drive, image first: reading a failing drive for the whole test (or writing a test file to it) can be
    // the last thing it does. Refused until the technician chooses Image this drive first or Carry on anyway.
    if (o.parts.includes('drives') && (o.readDisks.length || o.writeDirs.length)) {
      const reads = o.readDisks.map((id) => (process.platform === 'win32' ? id.replace(/^disk/, '') : process.platform === 'linux' ? `/dev/${id}` : id));
      const writes = await Promise.all(o.writeDirs.map((d) => diskOfPath(d).catch(() => null)));
      await guardHeavy('a burn-in that reads the drive, or writes a test file to it, for the whole test', [...reads, ...writes]);
    }
    const sampler = makeSampler({ driveTemps: isElevated() });
    const first = await sampler.sample(0);
    const pm = process.platform === 'darwin' && macTemps === true ? `cpu_power,gpu_power,thermal${os.arch() === 'x64' ? ',smc' : ''}` : '';
    if (!first.temps.some((t) => t.kind === 'cpu') && !first.pressure && !pm && !o.noSensorsOk) throw new Error('No processor temperature can be read, so MendKit could not stop the test if it got too hot. Answer the question about running without temperature readings first.');
    const [disks, volumes] = await Promise.all([o.readDisks.length ? listDisks(isElevated()) : Promise.resolve([]), o.writeDirs.length ? listVolumes() : Promise.resolve([])]);
    const b = new BurnIn(o, {
      sampler,
      gpu: o.parts.includes('gpu') ? gpuDriver() : null,
      disks,
      volumes,
      version: app.getVersion(),
      node: process.execPath,
      privileged: process.platform !== 'win32',
      elevated: isElevated(),
      powermetrics: pm,
      onLive: (l) => send({ type: 'live', live: l }),
      hardwareErrors: hardwareErrorsSince,
      markerFile: marker,
    });
    current = b;
    send({ type: 'start', options: o });
    try {
      const rec = await b.run();
      // The certificate describes the computer that was tested, whatever computer it is printed on later.
      rec.machine = machine();
      rec.specs = await certSpecs(rec.gpu).catch(() => []);
      rec.job = await ctx.jobRef().catch(() => null);
      const s = saveBurnIn(ctx.logDir, rec);
      send({ type: 'end', summary: s });
      return s;
    } finally {
      current = null;
    }
  });

  ipcMain.handle('burnin-stop', () => {
    current?.stop();
    return !!current;
  });

  /** The certificate for a saved burn-in (the newest when no log is named), as a PDF or printed. */
  ipcMain.handle('burnin-certificate', async (_e, logFile: string | null, how: 'pdf' | 'print') => {
    const found = logFile ? { record: readBurnIn(ctx.logDir, String(logFile)), logFile: String(logFile) } : latestBurnIn(ctx.logDir, computerKey());
    const r = found?.record;
    if (!r) throw new Error('There is no saved burn-in on this computer to make a certificate from. Run one first.');
    // The computer as it was when tested. A record without it can only be described on the computer it ran on.
    if (!r.machine && r.computer !== computerKey()) throw new Error('That burn-in was run on another computer. Make its certificate on that computer.');
    const m = r.machine ?? machine();
    const html = certificateHtml({ record: r, shop: ctx.settings.helpContact ?? { name: '', email: '', phone: '' }, machine: m, specs: r.specs?.length ? r.specs : await certSpecs(r.gpu), job: r.job ?? null });
    let file: string | null = null;
    if (how !== 'print') {
      file = await saveNewFile(ctx.getWin(), 'Save the burn-in certificate', app.getPath('documents'), `Burn-in certificate - ${[m.maker, m.model].filter(Boolean).join(' ').replace(/[^\p{L}\p{N} .-]+/gu, '').trim() || 'computer'} - ${r.finishedAt.slice(0, 10)}.pdf`, { name: 'PDF', extensions: ['pdf'] });
      if (!file) return null;
    }
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false } });
    try {
      await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      if (how === 'print') return await new Promise<boolean>((resolve) => w.webContents.print({ printBackground: true }, (ok) => resolve(ok)));
      const pdf = await w.webContents.printToPDF({ pageSize: 'Letter', printBackground: true });
      fs.writeFileSync(file!, pdf, { flag: 'wx' });
      return file;
    } finally {
      w.destroy();
    }
  });

  // ---------- Memory test ----------

  const requested = userFile('memtest-requested.json');
  // Asked for on this computer only: a USB stick's MendKit must not say "waiting for the restart" on the next one.
  const readRequested = (): string | null => {
    try {
      return requestedOn(JSON.parse(fs.readFileSync(requested, 'utf8')), computerKey());
    } catch {
      return null;
    }
  };
  ipcMain.handle('memtest-info', async () => {
    const base = { platform: process.platform, reading: MEMTEST86_READING, isos: ['memtest', 'memtest86'] };
    if (process.platform === 'win32') {
      const events = parseMemdiagEvents(await readMemdiagXml());
      return { ...base, elevated: isElevated(), requestedAt: readRequested(), result: memdiagResult(events, readRequested()), events: events.slice(0, 5) };
    }
    if (process.platform === 'darwin') return { ...base, appleSilicon: os.arch() === 'arm64', steps: appleDiagnosticsSteps(os.arch() === 'arm64'), codes: APPLE_MEMORY_CODES };
    const mem = safeMemoryMb(os.totalmem(), await availableMemory());
    return { ...base, memtester: onPath('memtester'), testMb: mem.mb, limitedBy: mem.limitedBy, canAskRoot: isElevated() || onPath('pkexec') };
  });

  ipcMain.handle('memtest-schedule', async (_e, confirmed?: boolean) => {
    // Windows Memory Diagnostic restarts the computer (now, or at the next restart): only after the question.
    requireConfirmed(confirmed, 'Scheduling the memory test');
    if (process.platform !== 'win32') throw new Error('Windows Memory Diagnostic is part of Windows.');
    const exe = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'MdSched.exe');
    if (!fs.existsSync(exe)) throw new Error('Windows Memory Diagnostic (MdSched.exe) is not on this computer.');
    fs.writeFileSync(requested, JSON.stringify({ at: new Date().toISOString(), computer: computerKey() }));
    const err = await shell.openPath(exe);
    if (err) throw new Error(`Windows Memory Diagnostic could not be opened: ${err}`);
    return true;
  });

  ipcMain.handle('memtest-run', async (): Promise<RunSummary> => {
    if (process.platform !== 'linux') throw new Error('memtester runs on Linux.');
    if (!onPath('memtester')) throw new Error('memtester is not installed. Install it from Tools (search "memtester"), then try again.');
    const { mb } = safeMemoryMb(os.totalmem(), await availableMemory());
    if (mb < 256) throw new Error('Too little memory is free to test without slowing the computer down. Close programs and try again, or use Memtest86+ from the ISO Library.');
    const def = memtesterCommand(mb);
    const s = await ctx.engine.runSteps('memory-test', 'Memory test (memtester)', 'command', [def], { elevated: isElevated() });
    // The plain-language result comes from memtester's own output.
    let text = '';
    try {
      text = fs.readFileSync(s.logFile, 'utf8');
    } catch {
      /* no log */
    }
    if (s.steps[0] && s.steps[0].status !== 'needs-admin' && s.steps[0].status !== 'cancelled') {
      const r = memtesterResult(parseMemtester(text));
      s.steps[0].friendly = { level: r.level === 'info' ? 'good' : r.level, title: r.title, message: r.message };
      s.overall = r.level === 'problem' ? 'problem' : r.level === 'attention' ? 'attention' : 'good';
      try {
        fs.writeFileSync(s.logFile.replace(/\.log$/, '.json'), JSON.stringify(s, null, 2));
      } catch {
        /* the result is still returned */
      }
    }
    return s;
  });
}
