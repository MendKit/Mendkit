/**
 * Runs a burn-in: the chosen loads in their phases, a sample of the sensors every few seconds, the automatic
 * stop on heat, a low battery or the first error, and the record the results and the certificate are made
 * from. No Electron here (the graphics load is handed in as a GpuDriver), so the real-machine checks can run
 * it with plain Node.
 */
import { ChildProcess } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Worker } from 'worker_threads';
import { BurnInOptions, BurnInRecord, burnInResults, decideStop, DriveResult, fmtMinutes, GpuStats, Part, PART_NAME, planBurnIn, safeMemoryMb, Sample, VERDICT_TEXT, verdict } from '../engine/burnin';
import { computerKey } from '../engine/computerkey';
import { RunSummary, StepResult } from '../engine/types';
import { availableMemory, CPU_UNIT, CPU_WORKER, DiskInfo, HelperTarget, MEM_WORKER, restartedSince, Sampler, startHelper, VolumeInfo } from './burninprobe';

export interface GpuDriver {
  start(visible: boolean): Promise<void>;
  stats(): Promise<GpuStats | null>;
  stop(): Promise<GpuStats | null>;
}

export interface LiveState {
  elapsed: number;
  total: number;
  phase: number;
  phases: number;
  running: Part[];
  sample: Sample | null;
  cpu: { threads: number; units: number; errors: number } | null;
  memory: { mb: number; passes: number; gb: number; errors: number } | null;
  gpu: { frames: number; p50: number; p99: number; renderer: string; software: boolean; iterations: number; errors: number } | null;
  drives: { id: string; name: string; mb: number; errors: number; slow: number }[];
  warnings: string[];
}

export interface RunDeps {
  sampler: Sampler;
  gpu?: GpuDriver | null;
  disks: DiskInfo[];
  volumes: VolumeInfo[];
  version: string;
  /** The program that runs the drive helper (MendKit itself, or node). */
  node?: string;
  /** May ask for administrator rights (pkexec, sudo) to read drives only an administrator can open. */
  privileged: boolean;
  /** Already running as administrator: a drive that cannot be opened is reported, not asked about. */
  elevated?: boolean;
  /** macOS: powermetrics samplers to start with administrator rights, or empty. */
  powermetrics?: string;
  sampleSeconds?: number;
  onLive?: (s: LiveState) => void;
  hardwareErrors?: (since: Date) => Promise<{ corrected: number; fatal: number; lines: string[] } | null>;
  memoryAvailable?: () => Promise<number>;
  /** Written at the start and removed at the end, so a run cut short by a restart is found later. */
  markerFile?: string;
  /** The computer this runs on (computerKey); worked out when not given. */
  computer?: string;
}

/** The "burn-in running" marker for this computer: one per computer, as a USB stick's MendKit visits many. */
export const markerName = (computer: string = computerKey()) => `burnin-running-${computer}.json`;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The reference answer the processor threads check theirs against. */
function cpuReference(): string {
  const buf = Buffer.alloc(65536);
  for (let k = 0; k < buf.length; k++) buf[k] = (k * 31 + 7) & 255;
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const unit = new Function(`return (${CPU_UNIT})`)() as (c: typeof crypto, b: Buffer) => string;
  return unit(crypto, buf);
}

/** Two samples made one, keeping the hottest readings, so a long run's record stays small. */
function mergeSamples(a: Sample, b: Sample): Sample {
  const temps = new Map(a.temps.map((t) => [t.name, t]));
  for (const t of b.temps) if (!temps.has(t.name) || temps.get(t.name)!.celsius < t.celsius) temps.set(t.name, t);
  const min = (x: number | null, y: number | null) => (x === null ? y : y === null ? x : Math.min(x, y));
  return { t: a.t, temps: [...temps.values()], cpuMHz: min(a.cpuMHz, b.cpuMHz), throttled: a.throttled === null && b.throttled === null ? null : !!(a.throttled || b.throttled), throttleWhy: a.throttleWhy ?? b.throttleWhy, gpuBusy: a.gpuBusy === null ? b.gpuBusy : b.gpuBusy === null ? a.gpuBusy : Math.max(a.gpuBusy, b.gpuBusy), gpuMHz: a.gpuMHz ?? b.gpuMHz, battery: b.battery, pressure: b.pressure ?? a.pressure };
}

export class BurnIn {
  private stopped = false;
  private wake: (() => void) | null = null;
  private record: BurnInRecord;
  private warnings: string[] = [];

  constructor(private o: BurnInOptions, private d: RunDeps) {
    const now = new Date().toISOString();
    this.record = { version: d.version, options: o, startedAt: now, finishedAt: now, ended: 'done', endReason: '', seconds: 0, ran: [], cpu: null, memory: null, gpu: null, drives: [], samples: [], hardwareErrors: null, sensorsNote: '', computer: d.computer ?? computerKey() };
  }

  /** The technician pressed Stop. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.end('stopped', 'Stopped by the technician.');
  }

  private ending: { kind: BurnInRecord['ended']; reason: string } | null = null;
  private end(kind: BurnInRecord['ended'], reason: string): void {
    if (!this.ending) this.ending = { kind, reason };
    this.wake?.();
  }

  async run(): Promise<BurnInRecord> {
    const r = this.record;
    const t0 = Date.now();
    const phases = planBurnIn(this.o);
    const total = phases.length ? phases[phases.length - 1].endSec : 0;
    if (this.d.markerFile) {
      fs.mkdirSync(path.dirname(this.d.markerFile), { recursive: true });
      fs.writeFileSync(this.d.markerFile, JSON.stringify({ startedAt: r.startedAt, pid: process.pid, options: this.o, version: this.d.version, computer: r.computer }));
    }
    const elapsed = () => (Date.now() - t0) / 1000;
    let phaseIndex = 0;
    let running: Part[] = [];
    // Parts that are running now, and what they have done so far.
    let cpu: { workers: Worker[]; c: Int32Array; n: number; firstErrors: string[]; errors: number } | null = null;
    let mem: { worker: Worker; flag: Int32Array; st: Float64Array; firstErrors: string[]; mb: number; limitedBy: string; crashed: string } | null = null;
    let helpers: { child: ChildProcess; targets: HelperTarget[]; done: Promise<void> }[] = [];
    const drive = new Map<string, DriveResult>();
    let pmHelper: ChildProcess | null = null;
    let gpuLive: GpuStats | null = null;

    const errorsNow = () => (cpu ? cpu.errors + sumErr(cpu) : 0) + (mem ? mem.st[2] : 0) + [...drive.values()].reduce((s, x) => s + x.errors + x.mismatches, 0) + (gpuLive ? gpuLive.mismatches + gpuLive.contextLost : 0);
    const sumErr = (x: { c: Int32Array; n: number }) => Array.from({ length: x.n }, (_, i) => Atomics.load(x.c, 1 + x.n + i)).reduce((a, b) => a + b, 0);
    const sumUnits = (x: { c: Int32Array; n: number }) => Array.from({ length: x.n }, (_, i) => Atomics.load(x.c, 1 + i)).reduce((a, b) => a + b, 0);

    // Helper output: one JSON object per line.
    const listen = (child: ChildProcess, names: Map<string, { name: string; mode: 'read' | 'write' }>) =>
      new Promise<void>((resolve) => {
        let buf = '';
        const handle = (m: any) => {
          if (m.type === 'pm') this.d.sampler.feedPowermetrics(String(m.text ?? ''));
          if (!m.id || !names.has(m.id)) return;
          const meta = names.get(m.id)!;
          const cur: DriveResult = drive.get(m.id) ?? { id: m.id, name: meta.name, mode: meta.mode, mb: 0, reads: 0, errors: 0, slow: 0, mismatches: 0, mbPerSec: null, maxMs: null, firstErrors: [] };
          if (m.type === 'skipped') {
            const why = String(m.why ?? '');
            cur.skipped = /EACCES|EPERM/.test(why) ? (meta.mode === 'read' ? `MendKit needs administrator rights to read this drive's surface. ${process.platform === 'win32' ? 'Restart MendKit as administrator' : 'Allow the password prompt'} and run it again.` : 'MendKit may not write a test file there. Choose another drive.') : `It could not be ${meta.mode === 'read' ? 'opened' : 'written to'} (${why}).`;
          } else if (m.type === 'progress' || m.type === 'done') {
            Object.assign(cur, { reads: m.reads, errors: m.errors, slow: m.slow, mismatches: m.mismatches ?? 0, maxMs: m.maxMs, firstErrors: m.firstErrors ?? [], mb: Math.round((m.written ?? m.bytes) / 1048576) });
            cur.mbPerSec = m.ms > 0 ? m.bytes / 1048576 / (m.ms / 1000) : null;
          }
          drive.set(m.id, cur);
        };
        child.stdout?.on('data', (d) => {
          buf += d.toString();
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            try {
              handle(JSON.parse(line));
            } catch {
              /* not ours */
            }
          }
        });
        child.on('error', () => resolve());
        child.on('exit', (code) => {
          // pkexec 126/127 and sudo 1: the password prompt was refused or could not be shown.
          for (const [id, meta] of names) if (!drive.has(id)) drive.set(id, { id, name: meta.name, mode: meta.mode, mb: 0, reads: 0, errors: 0, slow: 0, mismatches: 0, mbPerSec: null, maxMs: null, firstErrors: [], skipped: code === 126 || code === 127 || code === 1 ? 'The administrator password was not given, so this drive was not read.' : 'The drive test stopped before it started.' });
          resolve();
        });
      });

    const startParts = async (parts: Part[], phaseEnd: number) => {
      running = parts;
      for (const p of parts) if (!r.ran.includes(p)) r.ran.push(p);
      if (parts.includes('cpu')) {
        const cores = Math.max(1, os.cpus().length);
        const n = parts.length > 1 && cores > 2 ? cores - 1 : cores;
        const c = new Int32Array(new SharedArrayBuffer(4 * (1 + 2 * n)));
        const expect = cpuReference();
        const firstErrors: string[] = [];
        const state = { workers: [] as Worker[], c, n, firstErrors, errors: 0 };
        for (let i = 0; i < n; i++) {
          const w = new Worker(CPU_WORKER, { eval: true, workerData: { sab: c.buffer, index: i, n, expect } });
          w.on('message', (m: any) => firstErrors.length < 5 && firstErrors.push(`Thread ${Number(m.thread) + 1} gave a wrong answer at ${new Date(Number(m.at)).toLocaleTimeString()}.`));
          w.on('error', (e) => {
            state.errors++;
            if (firstErrors.length < 5) firstErrors.push(`A processor thread stopped: ${e.message}`);
          });
          state.workers.push(w);
        }
        cpu = state;
      }
      if (parts.includes('memory')) {
        const avail = await (this.d.memoryAvailable ?? availableMemory)();
        const { mb, limitedBy } = safeMemoryMb(os.totalmem(), avail);
        const flag = new Int32Array(new SharedArrayBuffer(8));
        flag[1] = mb;
        const st = new Float64Array(new SharedArrayBuffer(32));
        const m = { worker: null as unknown as Worker, flag, st, firstErrors: [] as string[], mb, limitedBy, crashed: '' };
        if (mb >= 256) {
          m.worker = new Worker(MEM_WORKER, { eval: true, workerData: { flag: flag.buffer, stats: st.buffer } });
          m.worker.on('message', (x: any) => x.error && m.firstErrors.length < 5 && m.firstErrors.push(String(x.error)));
          m.worker.on('error', (e) => (m.crashed = e.message));
        }
        mem = m;
      }
      if (parts.includes('drives')) {
        const reads: HelperTarget[] = [];
        const writes: HelperTarget[] = [];
        const names = new Map<string, { name: string; mode: 'read' | 'write' }>();
        for (const id of this.o.readDisks) {
          const disk = this.d.disks.find((x) => x.id === id);
          if (!disk) continue;
          reads.push({ id: `read:${disk.id}`, mode: 'read', device: disk.device, bytes: disk.bytes });
          names.set(`read:${disk.id}`, { name: disk.name, mode: 'read' });
        }
        for (const dir of this.o.writeDirs) {
          const v = this.d.volumes.find((x) => x.dir === dir);
          if (!v) continue;
          const id = `write:${v.dir}`;
          names.set(id, { name: v.name, mode: 'write' });
          // At most a tenth of the free space, and never closer than 2 GB to full.
          const mbFit = Math.floor(Math.min(v.freeBytes * 0.1, v.freeBytes - 2 * 1024 ** 3) / 1048576);
          const mb = Math.min(this.o.writeMb, mbFit);
          if (mb < 64) drive.set(id, { id, name: v.name, mode: 'write', mb: 0, reads: 0, errors: 0, slow: 0, mismatches: 0, mbPerSec: null, maxMs: null, firstErrors: [], skipped: 'Not enough free space for a test file without filling the drive.' });
          else writes.push({ id, mode: 'write', dir: v.dir, mb });
        }
        const endAt = Date.now() + (phaseEnd - elapsed()) * 1000 + 30000;
        const needRoot = this.d.elevated ? [] : reads.filter((t) => !this.d.disks.find((x) => `read:${x.id}` === t.id)?.readable);
        const plain = reads.filter((t) => !needRoot.includes(t));
        if (needRoot.length && process.platform === 'win32') {
          for (const t of needRoot) drive.set(t.id, { id: t.id, name: names.get(t.id)!.name, mode: 'read', mb: 0, reads: 0, errors: 0, slow: 0, mismatches: 0, mbPerSec: null, maxMs: null, firstErrors: [], skipped: 'MendKit needs administrator rights to read the drive\'s surface. Click "Restart as administrator" on the Dashboard and run it again.' });
        } else if (needRoot.length && !this.d.privileged) {
          for (const t of needRoot) drive.set(t.id, { id: t.id, name: names.get(t.id)!.name, mode: 'read', mb: 0, reads: 0, errors: 0, slow: 0, mismatches: 0, mbPerSec: null, maxMs: null, firstErrors: [], skipped: 'Reading the drive\'s surface needs administrator rights, which were not available.' });
        } else if (needRoot.length) {
          const child = startHelper({ targets: needRoot, endAt, privileged: true, node: this.d.node });
          helpers.push({ child, targets: needRoot, done: listen(child, names) });
        }
        const plainTargets = [...plain, ...writes];
        if (plainTargets.length) {
          const child = startHelper({ targets: plainTargets, endAt, privileged: false, node: this.d.node });
          helpers.push({ child, targets: plainTargets, done: listen(child, names) });
        }
      }
      if (parts.includes('gpu')) {
        if (!this.d.gpu) r.gpu = { frames: 0, p50: 0, p95: 0, p99: 0, max: 0, spikes: 0, stalls: 0, mismatches: 0, contextLost: 0, renderer: '', software: false, iterations: 0, error: 'the graphics load needs MendKit\'s window (it cannot run from the command line).' };
        else
          await this.d.gpu.start(this.o.gpuVisible).catch((e: Error) => {
            r.gpu = { frames: 0, p50: 0, p95: 0, p99: 0, max: 0, spikes: 0, stalls: 0, mismatches: 0, contextLost: 0, renderer: '', software: false, iterations: 0, error: `the graphics load could not start (${e.message}).` };
          });
      }
    };

    const stopParts = async () => {
      if (cpu) {
        Atomics.store(cpu.c, 0, 1);
        await Promise.all(cpu.workers.map((w) => w.terminate().catch(() => 0)));
        const prev = r.cpu ?? { threads: 0, units: 0, errors: 0, firstErrors: [] };
        r.cpu = { threads: Math.max(prev.threads, cpu.n), units: prev.units + sumUnits(cpu), errors: prev.errors + sumErr(cpu) + cpu.errors, firstErrors: [...prev.firstErrors, ...cpu.firstErrors].slice(0, 5) };
        cpu = null;
      }
      if (mem) {
        Atomics.store(mem.flag, 0, 1);
        if (mem.worker) await mem.worker.terminate().catch(() => 0);
        r.memory = { mb: mem.mb, passes: mem.st[0], gb: mem.st[1] / 1024 ** 3, errors: mem.st[2] + (mem.crashed ? 1 : 0), firstErrors: [...mem.firstErrors, ...(mem.crashed ? [`The memory test stopped: ${mem.crashed}`] : [])], limitedBy: mem.limitedBy };
        mem = null;
      }
      if (helpers.length) {
        for (const h of helpers) h.child.stdin?.end();
        await Promise.race([Promise.all(helpers.map((h) => h.done)), sleep(20000)]);
        for (const h of helpers) if (h.child.exitCode === null && !h.child.killed) h.child.kill();
        helpers = [];
      }
      if (running.includes('gpu') && this.d.gpu && !r.gpu) {
        r.gpu = await this.d.gpu.stop().catch(() => null);
        gpuLive = null;
      }
      r.drives = [...drive.values()];
      running = [];
    };

    if (this.d.powermetrics && process.platform === 'darwin') {
      pmHelper = startHelper({ targets: [], endAt: Date.now() + total * 1000 + 60000, powermetrics: this.d.powermetrics, privileged: true, node: this.d.node });
      void listen(pmHelper, new Map());
    }

    // Sampling, the automatic stop, hardware error reports and the live view.
    let lastWhea = Date.now();
    const every = (this.d.sampleSeconds ?? 5) * 1000;
    let sampling = false;
    const sampleNow = async () => {
      if (sampling || this.ending) return;
      sampling = true;
      try {
        const s = await this.d.sampler.sample(Math.round(elapsed()));
        r.samples.push(s);
        if (r.samples.length > 2400) r.samples = r.samples.reduce<Sample[]>((acc, x, i) => (i % 2 ? (acc[acc.length - 1] = mergeSamples(acc[acc.length - 1], x), acc) : (acc.push(x), acc)), []);
        const d = decideStop(r.samples.slice(-4), this.o.limits);
        if (d.stop) this.end(d.part === 'battery' ? 'battery' : d.part === 'sensors' ? 'sensors' : 'heat', d.reason!);
        if (gpuLive === null || running.includes('gpu')) gpuLive = running.includes('gpu') && this.d.gpu ? await this.d.gpu.stats().catch(() => null) : gpuLive;
        if (mem) {
          // Give memory back as soon as other programs need it: the computer must stay responsive.
          const avail = await (this.d.memoryAvailable ?? availableMemory)();
          const reserve = Math.max(1.5 * 1024 ** 3, os.totalmem() * 0.2);
          if (avail < reserve * 0.75) {
            const held = Atomics.load(mem.flag, 1);
            const lower = Math.max(0, held - Math.ceil((reserve - avail) / 1048576 / 64) * 64);
            if (lower < held) {
              Atomics.store(mem.flag, 1, lower);
              if (!this.warnings.some((w) => w.startsWith('Memory test'))) this.warnings.push('Memory test: other programs needed memory, so the test area was made smaller.');
            }
          }
        }
        if (this.o.stopOnError && errorsNow() > 0) this.end('error', 'Stopped at the first error, as chosen.');
        if (this.d.hardwareErrors && Date.now() - lastWhea > 60000) {
          lastWhea = Date.now();
          const h = await this.d.hardwareErrors(new Date(r.startedAt)).catch(() => null);
          if (h) {
            r.hardwareErrors = h;
            if (h.fatal && this.o.stopOnError) this.end('error', 'The system reported a serious hardware error.');
          }
        }
        this.d.onLive?.(this.live(elapsed(), total, phaseIndex, phases.length, running, s, cpu, mem, gpuLive, drive));
      } finally {
        sampling = false;
      }
    };
    const timer = setInterval(() => void sampleNow(), every);

    try {
      for (phaseIndex = 0; phaseIndex < phases.length && !this.ending; phaseIndex++) {
        const ph = phases[phaseIndex];
        await startParts(ph.parts, ph.endSec);
        await sampleNow();
        while (!this.ending && elapsed() < ph.endSec) {
          await new Promise<void>((res) => {
            this.wake = res;
            setTimeout(res, Math.min(1000, Math.max(50, (ph.endSec - elapsed()) * 1000)));
          });
          this.wake = null;
          // A helper that stopped early (drive gone, password refused) does not end the run.
        }
        await stopParts();
      }
    } finally {
      clearInterval(timer);
      await stopParts().catch(() => undefined);
      if (pmHelper) {
        pmHelper.stdin?.end();
        setTimeout(() => pmHelper?.exitCode === null && pmHelper.kill(), 5000).unref();
      }
    }
    if (this.d.hardwareErrors) r.hardwareErrors = (await this.d.hardwareErrors(new Date(r.startedAt)).catch(() => null)) ?? r.hardwareErrors;
    r.finishedAt = new Date().toISOString();
    r.seconds = Math.round(elapsed());
    r.sensorsNote = this.d.sampler.note();
    if (this.ending) {
      r.ended = this.ending.kind;
      r.endReason = this.ending.reason;
    } else {
      r.ended = 'done';
    }
    const results = burnInResults(r);
    const v = verdict(r, results);
    const untested = results.filter((x) => ['cpu', 'gpu', 'memory', 'drives'].includes(x.part) && x.level === 'skipped').map((x) => x.title.toLowerCase());
    if (!r.endReason) r.endReason = v === 'pass' ? `Every part tested finished the burn-in without an error or overheating.${untested.length ? ` Not tested: ${[...new Set(untested)].join(', ')}.` : ''}` : v === 'fail' ? 'At least one part failed: see the results below.' : 'Nothing could be tested.';
    if (this.d.markerFile) fs.rmSync(this.d.markerFile, { force: true });
    return r;
  }

  private live(el: number, total: number, phase: number, phases: number, running: Part[], s: Sample, cpu: any, mem: any, gpu: GpuStats | null, drive: Map<string, DriveResult>): LiveState {
    const sum = (n: number, off: number): number => (cpu ? Array.from({ length: n }, (_, i) => Number(Atomics.load(cpu.c as Int32Array, off + i))).reduce((a, b) => a + b, 0) : 0);
    return {
      elapsed: Math.round(el),
      total,
      phase: Math.min(phase, phases - 1) + 1,
      phases,
      running,
      sample: s,
      cpu: cpu ? { threads: cpu.n, units: sum(cpu.n, 1), errors: sum(cpu.n, 1 + cpu.n) + cpu.errors } : null,
      memory: mem ? { mb: mem.st[3] || 0, passes: mem.st[0], gb: mem.st[1] / 1024 ** 3, errors: mem.st[2] } : null,
      gpu: gpu ? { frames: gpu.frames, p50: gpu.p50, p99: gpu.p99, renderer: gpu.renderer, software: gpu.software, iterations: gpu.iterations, errors: gpu.mismatches + gpu.contextLost } : null,
      drives: [...drive.values()].map((x) => ({ id: x.id, name: x.name, mb: x.mb, errors: x.errors + x.mismatches, slow: x.slow })),
      warnings: this.warnings,
    };
  }
}

// ---------- Saving, and runs cut short ----------

/** The run as MendKit's usual result (Reports, the job report), with each part's result as a step. */
export function burnInSummary(r: BurnInRecord, logFile: string): RunSummary {
  const results = burnInResults(r);
  const v = verdict(r, results);
  const steps: StepResult[] = results.map((x) => ({ command: `burnin-${x.part}`, name: x.title, status: x.level === 'problem' ? 'failed' : x.level === 'skipped' ? 'skipped' : 'ok', exitCode: null, seconds: 0, friendly: { level: x.level, title: x.title, message: x.message } }));
  steps.unshift({ command: 'burnin-verdict', name: 'Burn-in', status: v === 'fail' ? 'failed' : 'ok', exitCode: null, seconds: r.seconds, friendly: { level: v === 'pass' ? 'good' : v === 'fail' ? 'problem' : 'attention', title: `Burn-in ${VERDICT_TEXT[v].toLowerCase()}`, message: `${r.endReason} Ran for ${fmtMinutes(r.seconds / 60)}: ${r.ran.map((p) => PART_NAME[p].toLowerCase()).join(', ') || 'nothing'}.` } });
  return { id: 'burn-in', title: `Burn-in test (${VERDICT_TEXT[v].toLowerCase()})`, kind: 'recipe', startedAt: r.startedAt, finishedAt: r.finishedAt, outcome: r.ended === 'stopped' ? 'cancelled' : r.ended === 'done' ? 'completed' : 'stopped', overall: v === 'pass' ? 'good' : v === 'fail' ? 'problem' : 'attention', stopReason: r.ended === 'done' ? undefined : r.endReason, needsRestart: false, steps, logFile };
}

/** Saves the run in the logs folder: the usual summary and log, and the record the certificate is made from. */
export function saveBurnIn(logDir: string, r: BurnInRecord): RunSummary {
  fs.mkdirSync(logDir, { recursive: true });
  const base = path.join(logDir, `${new Date(r.startedAt).toISOString().replace(/[:.]/g, '-')}_burn-in`);
  const s = burnInSummary(r, `${base}.log`);
  fs.writeFileSync(`${base}.burnin`, JSON.stringify(r));
  fs.writeFileSync(s.logFile, [`MendKit burn-in test, ${new Date(r.startedAt).toLocaleString()}`, `Plan: ${r.options.parts.join(', ')} ${r.options.mode}, ${r.options.minutes} min`, ...s.steps.map((x) => `[${x.friendly.level}] ${x.friendly.title}: ${x.friendly.message}`), '', 'Samples (seconds, hottest reading, processor MHz, slowed):', ...r.samples.map((x) => `${x.t}\t${Math.max(0, ...x.temps.map((t) => t.celsius))}\t${x.cpuMHz ?? ''}\t${x.throttled ?? ''}`), `Finished ${new Date(r.finishedAt).toLocaleString()} - ${s.outcome}`].join('\n') + '\n');
  fs.writeFileSync(`${base}.json`, JSON.stringify(s, null, 2));
  return s;
}

export function readBurnIn(logDir: string, logFile: string): BurnInRecord | null {
  const f = path.join(logDir, path.basename(logFile).replace(/\.log$/, '.burnin'));
  if (!/_burn-in\.burnin$/.test(f)) return null;
  try {
    return JSON.parse(fs.readFileSync(f, 'utf8')) as BurnInRecord;
  } catch {
    return null;
  }
}

/** The newest saved burn-in run on this computer, if any (a USB stick's logs also hold other computers'). */
export function latestBurnIn(logDir: string, computer: string = computerKey()): { record: BurnInRecord; logFile: string } | null {
  let names: string[] = [];
  try {
    names = fs.readdirSync(logDir).filter((n) => n.endsWith('_burn-in.burnin')).sort();
  } catch {
    return null;
  }
  for (const n of names.reverse()) {
    const logFile = path.join(logDir, n.replace(/\.burnin$/, '.log'));
    const r = readBurnIn(logDir, logFile);
    if (r && r.computer === computer) return { record: r, logFile };
  }
  return null;
}

/**
 * A burn-in that was still running when MendKit last closed: the computer restarted (a crash or power loss
 * under load fails it) or MendKit closed. Its own temporary test files are removed, and a result is saved.
 */
export async function recoverInterrupted(markerFile: string, logDir: string, computer: string = computerKey()): Promise<RunSummary | null> {
  let m: { startedAt: string; options: BurnInOptions; version: string; pid: number; computer?: string };
  try {
    m = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
  } catch {
    return null;
  }
  // Only the computer it ran on can say whether it restarted, and has its test files: leave another's alone.
  if (m.computer !== computer) return null;
  fs.rmSync(markerFile, { force: true });
  // Test files the write test left behind when the computer stopped: only MendKit's own folders.
  for (const dir of m.options?.writeDirs ?? []) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.startsWith('MendKit burn-in test '));
    } catch {
      continue;
    }
    for (const n of names) {
      fs.rmSync(path.join(dir, n, 'test.tmp'), { force: true });
      try {
        fs.rmdirSync(path.join(dir, n));
      } catch {
        /* not empty: not only ours, leave it */
      }
    }
  }
  const started = new Date(m.startedAt);
  const re = await restartedSince(started);
  const now = new Date().toISOString();
  const r: BurnInRecord = { version: m.version, options: m.options, startedAt: m.startedAt, finishedAt: now, ended: re.restarted ? 'crashed' : 'stopped', endReason: re.restarted ? `The computer restarted or lost power during the burn-in.${re.detail} Under load this usually means overheating, a faulty power supply, unstable memory or processor, or an overclock.` : 'MendKit closed during the burn-in, so it did not finish.', seconds: 0, ran: m.options?.parts ?? [], cpu: null, memory: null, gpu: null, drives: [], samples: [], hardwareErrors: null, sensorsNote: '', computer };
  return saveBurnIn(logDir, r);
}
