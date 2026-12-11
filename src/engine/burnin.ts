/**
 * Burn-in: the plan, the temperature limits and when to stop, reading sensor output from each system, the
 * results in plain words and the certificate for the customer. Only logic and text: the loads themselves run
 * in src/main/burninrun.ts (processor, memory, drives) and renderer/gpuload.js (graphics), so this file can be
 * tested anywhere.
 *
 * Nothing in a burn-in may risk the hardware: every part has a temperature limit (configurable, with
 * defaults below what each kind of part is built for), and the run stops by itself when a limit is reached,
 * when a laptop's battery runs low, or when macOS reports heavy thermal pressure. Drives are only read,
 * unless a write test is chosen, and that writes only a temporary file in the drive's free space.
 */

export const PARTS = ['cpu', 'gpu', 'memory', 'drives'] as const;
export type Part = (typeof PARTS)[number];
export const PART_NAME: Record<Part, string> = { cpu: 'Processor', gpu: 'Graphics', memory: 'Memory', drives: 'Drives' };

export interface Limits {
  /** Processor: stop at this temperature (°C). */
  cpu: number;
  /** Graphics: stop at this temperature. A "hot spot" or "junction" sensor is allowed `hotspotExtra` more. */
  gpu: number;
  hotspotExtra: number;
  /** NVMe drives. */
  nvme: number;
  /** Other drives (SATA SSDs and hard drives). */
  drive: number;
  /** Laptops on battery: stop below this charge (%). */
  batteryMin: number;
}

/**
 * Defaults a few degrees under where each kind of part protects itself: most processors throttle at 95 to
 * 105 °C, graphics cards at about 90 °C at the edge (hot spot about 105 °C), NVMe drives at about 75 to 85 °C,
 * and SATA SSDs and hard drives are rated to about 60 to 70 °C.
 */
export const DEFAULT_LIMITS: Limits = { cpu: 95, gpu: 90, hotspotExtra: 15, nvme: 75, drive: 60, batteryMin: 20 };
/** Readings at or over a limit this many times in a row stop the run; one this far over stops it at once. */
export const SUSTAIN = 2;
export const HARD_MARGIN = 5;
export const PRESET_MINUTES = [15, 60, 240];
export const MAX_MINUTES = 24 * 60;

export function cleanLimits(x: Partial<Limits> | undefined): Limits {
  const n = (v: unknown, lo: number, hi: number, d: number) => (Number.isFinite(Number(v)) ? Math.min(hi, Math.max(lo, Math.round(Number(v)))) : d);
  const o = x ?? {};
  return {
    cpu: n(o.cpu, 50, 105, DEFAULT_LIMITS.cpu),
    gpu: n(o.gpu, 50, 100, DEFAULT_LIMITS.gpu),
    hotspotExtra: n(o.hotspotExtra, 0, 20, DEFAULT_LIMITS.hotspotExtra),
    nvme: n(o.nvme, 40, 85, DEFAULT_LIMITS.nvme),
    drive: n(o.drive, 35, 70, DEFAULT_LIMITS.drive),
    batteryMin: n(o.batteryMin, 5, 80, DEFAULT_LIMITS.batteryMin),
  };
}

export interface BurnInOptions {
  parts: Part[];
  /** All chosen parts at once, or one after another sharing the time equally. */
  mode: 'together' | 'sequence';
  /** Total time. */
  minutes: number;
  limits: Limits;
  /** Disks to read a sample of (ids from the drive list). */
  readDisks: string[];
  /** Folders on drives to write a temporary test file in. Empty: drives are only read. */
  writeDirs: string[];
  /** Size of each temporary test file. */
  writeMb: number;
  gpuVisible: boolean;
  stopOnError: boolean;
  /** Run although no processor temperature can be read (the technician agreed). */
  noSensorsOk: boolean;
}

export interface Phase {
  parts: Part[];
  startSec: number;
  endSec: number;
}

/** The order parts run in, one at a time: the quick-to-fail ones first. */
const ORDER: Part[] = ['cpu', 'memory', 'gpu', 'drives'];

export function cleanOptions(x: Partial<Omit<BurnInOptions, 'limits'>> & { limits?: Partial<Limits> }): BurnInOptions {
  const parts = ORDER.filter((p) => Array.isArray(x.parts) && x.parts.includes(p));
  if (!parts.length) throw new Error('Choose at least one part to test.');
  const minutes = Math.round(Number(x.minutes) * 10) / 10;
  if (!Number.isFinite(minutes) || minutes < 0.5 || minutes > MAX_MINUTES) throw new Error(`Choose a time between half a minute and ${MAX_MINUTES / 60} hours.`);
  const strings = (v: unknown) => (Array.isArray(v) ? [...new Set(v.map(String))].slice(0, 16) : []);
  return {
    parts,
    mode: x.mode === 'sequence' ? 'sequence' : 'together',
    minutes,
    limits: cleanLimits(x.limits),
    readDisks: strings(x.readDisks),
    writeDirs: strings(x.writeDirs),
    writeMb: Math.min(16384, Math.max(64, Math.round(Number(x.writeMb) || 1024))),
    gpuVisible: x.gpuVisible !== false,
    stopOnError: x.stopOnError !== false,
    noSensorsOk: x.noSensorsOk === true,
  };
}

/** When each part runs. Together: all for the whole time. One at a time: each gets an equal share, in ORDER. */
export function planBurnIn(o: Pick<BurnInOptions, 'parts' | 'mode' | 'minutes'>): Phase[] {
  const total = Math.round(o.minutes * 60);
  const parts = ORDER.filter((p) => o.parts.includes(p));
  if (!parts.length) return [];
  if (o.mode === 'together' || parts.length === 1) return [{ parts, startSec: 0, endSec: total }];
  const share = Math.floor(total / parts.length);
  return parts.map((p, i) => ({ parts: [p], startSec: i * share, endSec: i === parts.length - 1 ? total : (i + 1) * share }));
}

export const fmtMinutes = (m: number) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${Math.round(m % 60)} min` : ''}` : `${Math.round(m * 10) / 10} min`);

/** The plan in words, for the screen and the certificate. */
export function planText(o: Pick<BurnInOptions, 'parts' | 'mode' | 'minutes'>): string {
  const ph = planBurnIn(o);
  if (ph.length === 1) return `${ph[0].parts.map((p) => PART_NAME[p]).join(', ')}${ph[0].parts.length > 1 ? ' together' : ''} for ${fmtMinutes(o.minutes)}.`;
  return `${ph.map((p) => `${PART_NAME[p.parts[0]]} ${fmtMinutes((p.endSec - p.startSec) / 60)}`).join(', then ')}: ${fmtMinutes(o.minutes)} in all.`;
}

// ---------- Sensors ----------

export type SensorKind = 'cpu' | 'gpu' | 'gpu-hotspot' | 'nvme' | 'drive' | 'other';

/** What a temperature sensor measures, from its name. Unknown sensors are watched but have no limit. */
export function sensorKind(name: string): SensorKind {
  const n = name.toLowerCase();
  if (/nvme|composite/.test(n)) return 'nvme';
  if (/^drive\b|drivetemp|\bssd\b|\bhdd\b|\bdisk\b|\bsata\b/.test(n)) return 'drive';
  if (/gpu|graphics|amdgpu|nouveau|radeon|nvidia|geforce|\bedge\b|junction|\bmem\b.*gpu|i915/.test(n)) return /hot ?spot|junction/.test(n) ? 'gpu-hotspot' : 'gpu';
  if (/cpu|core|package|tctl|tdie|tccd|coretemp|k10temp|zenpower|processor|x86_pkg|soc|die temperature|p-core|e-core/.test(n)) return 'cpu';
  return 'other';
}

export function limitFor(kind: SensorKind, l: Limits): number | null {
  return kind === 'cpu' ? l.cpu : kind === 'gpu' ? l.gpu : kind === 'gpu-hotspot' ? l.gpu + l.hotspotExtra : kind === 'nvme' ? l.nvme : kind === 'drive' ? l.drive : null;
}

export interface Reading {
  name: string;
  celsius: number;
  kind: SensorKind;
}

export interface Sample {
  /** Seconds since the start. */
  t: number;
  temps: Reading[];
  /** Average processor clock now, MHz. */
  cpuMHz: number | null;
  /** True when the system says the processor is held below its normal speed for heat or power. */
  throttled: boolean | null;
  throttleWhy?: string;
  /** Graphics busy %, from the system (not from MendKit's own frame timing). */
  gpuBusy: number | null;
  gpuMHz: number | null;
  battery: { percent: number; charging: boolean } | null;
  /** macOS thermal pressure: Nominal, Moderate, Heavy, Trapping, Sleeping. */
  pressure?: string;
}

export const reading = (name: string, celsius: number): Reading => ({ name, celsius: Math.round(celsius * 10) / 10, kind: sensorKind(name) });

/** lm-sensors' `sensors -j`: chips, then features, then "temp1_input" values. */
export function parseSensorsJson(text: string): Reading[] {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  const out: Reading[] = [];
  for (const [chip, feats] of Object.entries<any>(j ?? {})) {
    if (!feats || typeof feats !== 'object') continue;
    const chipName = chip.replace(/-(isa|pci|acpi|virtual|platform|i2c|nvme|hid)-[0-9a-f]+$/i, '');
    for (const [label, vals] of Object.entries<any>(feats)) {
      if (!vals || typeof vals !== 'object') continue;
      const key = Object.keys(vals).find((k) => /^temp\d+_input$/.test(k));
      const c = key ? Number(vals[key]) : NaN;
      if (Number.isFinite(c) && c > 0 && c < 150) out.push(reading(`${chipName} - ${label}`, c));
    }
  }
  return out;
}

/** nvidia-smi --query-gpu=name,temperature.gpu,utilization.gpu,clocks.gr,clocks_throttle_reasons.active --format=csv,noheader,nounits */
export function parseNvidiaSmi(text: string): { temps: Reading[]; busy: number | null; mhz: number | null; throttled: boolean | null } {
  const temps: Reading[] = [];
  let busy: number | null = null;
  let mhz: number | null = null;
  let throttled: boolean | null = null;
  for (const line of text.split(/\r?\n/)) {
    const p = line.split(',').map((x) => x.trim());
    if (p.length < 3 || !p[0]) continue;
    const t = Number(p[1]);
    if (Number.isFinite(t) && t > 0) temps.push({ name: `GPU - ${p[0]}`, celsius: t, kind: 'gpu' });
    const u = Number(p[2]);
    if (Number.isFinite(u)) busy = Math.max(busy ?? 0, u);
    const c = Number(p[3]);
    if (Number.isFinite(c) && c > 0) mhz = Math.max(mhz ?? 0, c);
    // Bit mask of reasons; 0x1 is "idle" and 0x4 "applications clocks setting", neither is heat or power.
    const r = p[4] ? parseInt(p[4], 16) : NaN;
    if (Number.isFinite(r)) throttled = (throttled ?? false) || (r & ~0x5) !== 0;
  }
  return { temps, busy, mhz, throttled };
}

/** One block of `powermetrics --samplers cpu_power,gpu_power,thermal[,smc]` output (macOS, as administrator). */
export function parsePowermetrics(text: string): { temps: Reading[]; cpuMHz: number | null; gpuBusy: number | null; gpuMHz: number | null; pressure: string | null } {
  const temps: Reading[] = [];
  const num = (re: RegExp) => {
    const m = re.exec(text);
    return m ? Number(m[1]) : null;
  };
  for (const m of text.matchAll(/^(CPU|GPU) die temperature:\s*([\d.]+)\s*C/gim)) temps.push({ name: `${m[1].toUpperCase()} die`, celsius: Number(m[2]), kind: m[1].toUpperCase() === 'CPU' ? 'cpu' : 'gpu' });
  const clusters = [...text.matchAll(/^[EP]\d*-Cluster HW active frequency:\s*(\d+)\s*MHz/gim)].map((m) => Number(m[1]));
  const intel = num(/CPU Average frequency as fraction of nominal:\s*[\d.]+%\s*\(([\d.]+)\s*Mhz\)/i);
  const pressure = /Current pressure level:\s*(\w+)/i.exec(text)?.[1] ?? null;
  return {
    temps,
    cpuMHz: intel ?? (clusters.length ? Math.max(...clusters) : null),
    gpuBusy: num(/GPU (?:HW )?active residency:\s*([\d.]+)%/i),
    gpuMHz: num(/GPU (?:HW )?active frequency:\s*([\d.]+)\s*MHz/i),
    pressure,
  };
}

/** `pmset -g therm` (no administrator rights needed): a CPU speed limit under 100 means the Mac is holding back. */
export function parsePmsetTherm(text: string): { throttled: boolean | null; why?: string } {
  const lim = /CPU_Speed_Limit\s*=\s*(\d+)/i.exec(text);
  if (lim) return Number(lim[1]) < 100 ? { throttled: true, why: `speed limited to ${lim[1]}%` } : { throttled: false };
  if (/thermal warning level has been recorded|No thermal warning level/i.test(text)) return { throttled: false };
  const w = /thermal warning level set to (\d+)/i.exec(text);
  return w ? { throttled: Number(w[1]) > 0, why: `thermal warning level ${w[1]}` } : { throttled: null };
}

export function parsePmsetBatt(text: string): { percent: number; charging: boolean } | null {
  const m = /(\d+)%;\s*([a-z ]+);/i.exec(text);
  if (!m) return null;
  return { percent: Number(m[1]), charging: !/discharging/i.test(m[2]) && (/AC Power/i.test(text) || /charg|charged|finishing/i.test(m[2])) };
}

/** The JSON MendKit's Windows sampling script prints (see WIN_SAMPLE in src/main/burninprobe.ts). */
export function parseWinSample(j: any): Omit<Sample, 't'> {
  const temps: Reading[] = (Array.isArray(j?.temps) ? j.temps : j?.temps ? [j.temps] : [])
    .map((t: any) => ({ name: String(t?.name ?? ''), c: Number(t?.c) }))
    // LibreHardwareMonitor lists "Distance to TjMax" as a temperature: it is degrees below the limit, not a reading.
    .filter((t: any) => t.name && t.c > 0 && t.c < 150 && !/distance to tj ?max/i.test(t.name))
    .map((t: any) => reading(t.name, t.c));
  const perf = Number(j?.perf);
  const limit = Number(j?.limit);
  const base = Number(j?.baseMHz);
  const lhmClock = Number(j?.lhmClock);
  const cpuMHz = lhmClock > 0 ? Math.round(lhmClock) : base > 0 && perf > 0 ? Math.round((base * perf) / 100) : null;
  const busy = Number(j?.gpuBusy);
  const bat = j?.battery;
  return {
    temps,
    cpuMHz,
    throttled: Number.isFinite(limit) && j?.limit !== null && j?.limit !== undefined ? limit < 100 : null,
    throttleWhy: Number.isFinite(limit) && limit < 100 ? `Windows reports the processor held to ${Math.round(limit)}% of its normal speed` : undefined,
    gpuBusy: Number.isFinite(busy) && j?.gpuBusy !== null && j?.gpuBusy !== undefined ? Math.min(100, Math.round(busy)) : null,
    gpuMHz: Number(j?.gpuMHz) > 0 ? Math.round(Number(j.gpuMHz)) : null,
    // Win32_Battery's BatteryStatus: 2 on mains power, 3 full, 6 to 9 charging. 1 is discharging, and 4 (Low) and
    // 5 (Critical) are discharging too, so anything else counts as on battery and the low-battery stop applies.
    battery: bat && Number.isFinite(Number(bat.percent)) ? { percent: Number(bat.percent), charging: [2, 3, 6, 7, 8, 9].includes(Number(bat.status)) } : null,
  };
}

// ---------- When to stop ----------

export interface StopDecision {
  stop: boolean;
  reason?: string;
  part?: Part | 'battery' | 'sensors';
}

/** Samples in a row without a temperature that was being read before: then the run stops instead of going on blind. */
export const LOST_SAMPLES = 3;

const partOf = (k: SensorKind): Part | null => (k === 'cpu' ? 'cpu' : k === 'gpu' || k === 'gpu-hotspot' ? 'gpu' : k === 'nvme' || k === 'drive' ? 'drives' : null);

/**
 * Decides after each sample whether the run must stop now. A sensor at or over its limit for SUSTAIN
 * samples in a row stops it; one HARD_MARGIN degrees over stops it at once (a single odd reading does not).
 * `history` is the samples so far, newest last.
 */
export function decideStop(history: Sample[], l: Limits): StopDecision {
  const now = history[history.length - 1];
  if (!now) return { stop: false };
  const f = (c: number) => Math.round((c * 9) / 5 + 32);
  for (const r of now.temps) {
    const lim = limitFor(r.kind, l);
    if (lim === null) continue;
    const part = partOf(r.kind)!;
    const over = (s: Sample) => s.temps.some((x) => x.name === r.name && x.celsius >= lim);
    const recent = history.slice(-SUSTAIN);
    if (r.celsius >= lim + HARD_MARGIN || (recent.length === SUSTAIN && recent.every(over))) {
      return { stop: true, part, reason: `${r.name} reached ${Math.round(r.celsius)} °C (${f(r.celsius)} °F); the limit for ${PART_NAME[part].toLowerCase()} is ${lim} °C. The test stopped so nothing overheats.` };
    }
  }
  // A temperature that was being read and then stops answering (the monitoring program closed, a reading timed out
  // under load) leaves the test without its guard against heat: stop rather than carry on as if all were well.
  for (const [what, kinds, part] of [['processor', ['cpu'], 'cpu'], ['graphics', ['gpu', 'gpu-hotspot'], 'gpu']] as const) {
    const has = (s: Sample) => s.temps.some((t) => (kinds as readonly SensorKind[]).includes(t.kind));
    if (history.length > LOST_SAMPLES && has(history[history.length - LOST_SAMPLES - 1]) && history.slice(-LOST_SAMPLES).every((s) => !has(s))) {
      return { stop: true, part: 'sensors', reason: `The ${what} temperature could no longer be read (${LOST_SAMPLES} readings in a row), so MendKit could not stop the test if the ${part === 'cpu' ? 'processor' : 'graphics card'} got too hot. The test stopped. Check that the temperature program (LibreHardwareMonitor on Windows) is still open, then start again.` };
    }
  }
  if (now.pressure && /trapping|sleeping|critical/i.test(now.pressure)) return { stop: true, part: 'cpu', reason: `macOS reports ${now.pressure.toLowerCase()} thermal pressure: the Mac is too hot to carry on. The test stopped so nothing overheats.` };
  if (now.battery && !now.battery.charging && now.battery.percent < l.batteryMin) return { stop: true, part: 'battery', reason: `The battery is down to ${now.battery.percent}% and not charging. Plug the charger in and start again.` };
  return { stop: false };
}

// ---------- Results ----------

export interface GpuStats {
  frames: number;
  /** Milliseconds per frame. */
  p50: number;
  p95: number;
  p99: number;
  max: number;
  /** Frames over 2.5 times the median (and over 50 ms): stutters. */
  spikes: number;
  /** Frames over a second: the graphics driver stalled. */
  stalls: number;
  /** The check picture came out different from the first time: a calculation or memory error on the card. */
  mismatches: number;
  contextLost: number;
  /** What the graphics driver calls itself (ANGLE renderer string). */
  renderer: string;
  /** Software rendering (no hardware graphics driver): the card was not tested. */
  software: boolean;
  iterations: number;
  error?: string;
}

export interface DriveResult {
  id: string;
  name: string;
  mode: 'read' | 'write';
  /** MB read, or written and read back. */
  mb: number;
  reads: number;
  errors: number;
  /** Reads that took over a second: often a weak area of a hard drive. */
  slow: number;
  /** Mismatches between what was written and read back. */
  mismatches: number;
  mbPerSec: number | null;
  maxMs: number | null;
  firstErrors: string[];
  skipped?: string;
}

export interface BurnInRecord {
  version: string;
  options: BurnInOptions;
  startedAt: string;
  finishedAt: string;
  /** Why it ended: done (time up), stopped (technician), heat (auto-stop), error (stop on first error), battery, sensors (temperatures no longer readable), crashed. */
  ended: 'done' | 'stopped' | 'heat' | 'error' | 'battery' | 'sensors' | 'crashed';
  endReason: string;
  seconds: number;
  ran: Part[];
  cpu: { threads: number; units: number; errors: number; firstErrors: string[] } | null;
  memory: { mb: number; passes: number; gb: number; errors: number; firstErrors: string[]; limitedBy: string } | null;
  gpu: GpuStats | null;
  drives: DriveResult[];
  samples: Sample[];
  /** Windows hardware error reports (WHEA) during the run, Linux machine-check errors. */
  hardwareErrors: { corrected: number; fatal: number; lines: string[] } | null;
  sensorsNote: string;
  /** The computer it ran on (computerKey), and its identity and parts as they were then, for the certificate. */
  computer?: string;
  machine?: { maker: string; model: string; serial: string };
  specs?: { label: string; value: string }[];
  /** The shop job linked to that computer, when there was one. */
  job?: { number: number; customer: string } | null;
}

export interface PartResult {
  part: Part | 'temps' | 'hw';
  level: 'good' | 'attention' | 'problem' | 'skipped' | 'info';
  title: string;
  message: string;
}

/** Peak readings per sensor kind, worst first. */
export function peaks(samples: Sample[]): { name: string; kind: SensorKind; max: number }[] {
  const m = new Map<string, { name: string; kind: SensorKind; max: number }>();
  for (const s of samples) for (const r of s.temps) m.set(r.name, { name: r.name, kind: r.kind, max: Math.max(m.get(r.name)?.max ?? -Infinity, r.celsius) });
  return [...m.values()].sort((a, b) => b.max - a.max);
}

/** Share of samples in which the processor was held back. */
export function throttleShare(samples: Sample[]): number | null {
  const known = samples.filter((s) => s.throttled !== null);
  return known.length ? known.filter((s) => s.throttled).length / known.length : null;
}

const C = (c: number) => `${Math.round(c)} °C (${Math.round((c * 9) / 5 + 32)} °F)`;

/** Each part's result in plain words, then temperatures and hardware errors. */
export function burnInResults(r: BurnInRecord): PartResult[] {
  const out: PartResult[] = [];
  const mins = Math.max(1, Math.round(r.seconds / 60));
  const pk = peaks(r.samples);
  const hottest = (kinds: SensorKind[]) => pk.find((p) => kinds.includes(p.kind));
  const ran = (p: Part) => r.ran.includes(p);
  const heat = (p: Part) => r.ended === 'heat' && r.endReason && new RegExp(PART_NAME[p], 'i').test(r.endReason);

  if (r.options.parts.includes('cpu')) {
    if (!ran('cpu') || !r.cpu) out.push({ part: 'cpu', level: 'skipped', title: 'Processor', message: 'Not tested: the run ended before the processor\'s turn.' });
    else {
      const t = hottest(['cpu']);
      const th = throttleShare(r.samples);
      if (r.cpu.errors) out.push({ part: 'cpu', level: 'problem', title: 'Processor', message: `${r.cpu.errors} calculation error${r.cpu.errors === 1 ? '' : 's'} under load: the processor gave a wrong answer to a sum it had answered correctly before. This points to an unstable processor, memory or power supply, or an overclock. ${r.cpu.firstErrors.slice(0, 2).join(' ')}`.trim() });
      else if (heat('cpu')) out.push({ part: 'cpu', level: 'problem', title: 'Processor', message: `Stopped for heat after ${mins} min. ${r.endReason} Clean the fans and vents, check the cooler is seated and renew the thermal paste.` });
      else out.push({ part: 'cpu', level: th !== null && th > 0.25 ? 'attention' : 'good', title: 'Processor', message: `All ${r.cpu.threads} processor threads ran at full load with no calculation errors (${r.cpu.units.toLocaleString()} checked).${t ? ` Hottest: ${C(t.max)}.` : ''}${th !== null && th > 0 ? ` It slowed itself to stay cool or within its power limit for ${Math.round(th * 100)}% of the time${th > 0.25 ? ': check the cooling' : ', which is normal for a short while'}.` : ''}` });
    }
  }
  if (r.options.parts.includes('memory')) {
    const m = r.memory;
    if (!ran('memory') || !m) out.push({ part: 'memory', level: 'skipped', title: 'Memory', message: 'Not tested: the run ended before the memory\'s turn.' });
    else if (m.mb < 256) out.push({ part: 'memory', level: 'skipped', title: 'Memory', message: `Not tested: too little memory was free to test without slowing the computer down (${m.limitedBy}). Close programs and run it again, or use Memtest86+ from the ISO Library.` });
    else if (m.errors) out.push({ part: 'memory', level: 'problem', title: 'Memory', message: `${m.errors.toLocaleString()} memory error${m.errors === 1 ? '' : 's'}: what was written did not read back the same. Run Memtest86+ to find which module, then replace it. ${m.firstErrors.slice(0, 2).join(' ')}`.trim() });
    else out.push({ part: 'memory', level: 'good', title: 'Memory', message: `${(m.mb / 1024).toFixed(1)} GB tested with ${m.passes ? `${m.passes} full pass${m.passes === 1 ? '' : 'es'} of patterns` : 'part of a pass of patterns (a full pass takes longer)'} (${m.gb.toFixed(m.gb < 10 ? 1 : 0)} GB written and checked) with no errors. ${m.limitedBy}` });
  }
  if (r.options.parts.includes('gpu')) {
    const g = r.gpu;
    if (!ran('gpu') || !g) out.push({ part: 'gpu', level: 'skipped', title: 'Graphics', message: 'Not tested: the run ended before the graphics\' turn.' });
    else if (g.error && !g.frames) out.push({ part: 'gpu', level: 'skipped', title: 'Graphics', message: `Not tested: ${g.error}` });
    else if (g.software) out.push({ part: 'gpu', level: 'skipped', title: 'Graphics', message: `Not tested: graphics ran in software (${g.renderer || 'no hardware driver'}), so the graphics card was not used. Install the graphics driver, or check the card is seated and powered, then run it again.` });
    else if (g.contextLost || g.mismatches || g.stalls) {
      const why = [g.contextLost ? `the graphics driver stopped responding ${g.contextLost} time${g.contextLost === 1 ? '' : 's'}` : '', g.mismatches ? `${g.mismatches} check picture${g.mismatches === 1 ? '' : 's'} came out wrong` : '', g.stalls ? `${g.stalls} freeze${g.stalls === 1 ? '' : 's'} over a second` : ''].filter(Boolean).join(', ');
      out.push({ part: 'gpu', level: 'problem', title: 'Graphics', message: `${why[0].toUpperCase()}${why.slice(1)}. This points to a faulty or overheating graphics card, a weak power supply, or a driver problem: update the driver, check temperatures and power cables, and run it again.` });
    } else if (heat('gpu')) out.push({ part: 'gpu', level: 'problem', title: 'Graphics', message: `Stopped for heat. ${r.endReason} Clean the card's fans and check the case airflow.` });
    else {
      const t = hottest(['gpu', 'gpu-hotspot']);
      const steady = g.p50 > 0 ? g.p99 / g.p50 : 1;
      out.push({ part: 'gpu', level: g.spikes > Math.max(5, g.frames * 0.02) ? 'attention' : 'good', title: 'Graphics', message: `${g.renderer || 'The graphics card'} rendered ${g.frames.toLocaleString()} frames with every check picture correct. Frame time ${g.p50.toFixed(1)} ms typical, ${g.p99.toFixed(1)} ms at worst 1%${steady > 2.5 ? ', uneven' : ', steady'}${g.spikes ? `, ${g.spikes} stutter${g.spikes === 1 ? '' : 's'}` : ''}.${t ? ` Hottest: ${C(t.max)}.` : ''}` });
    }
  }
  if (r.options.parts.includes('drives')) {
    if (!r.drives.length) out.push({ part: 'drives', level: 'skipped', title: 'Drives', message: ran('drives') ? 'No drive was chosen, or none could be read.' : 'Not tested: the run ended before the drives\' turn.' });
    for (const d of r.drives) {
      const title = `${d.mode === 'write' ? 'Write test' : 'Drive'}: ${d.name}`;
      if (d.skipped) out.push({ part: 'drives', level: 'skipped', title, message: d.skipped });
      else if (d.errors || d.mismatches) out.push({ part: 'drives', level: 'problem', title, message: `${d.errors ? `${d.errors} read error${d.errors === 1 ? '' : 's'}` : ''}${d.errors && d.mismatches ? ' and ' : ''}${d.mismatches ? `${d.mismatches} block${d.mismatches === 1 ? '' : 's'} read back different from what was written` : ''}. Copy the customer's files off this drive now and replace it. ${d.firstErrors.slice(0, 2).join(' ')}`.trim() });
      else if (d.slow > 3) out.push({ part: 'drives', level: 'attention', title, message: `No errors, but ${d.slow} reads took over a second (slowest ${Math.round(d.maxMs ?? 0)} ms). On a hard drive this is often an area going weak: check its health (SMART) and keep a backup.` });
      else out.push({ part: 'drives', level: 'good', title, message: d.mode === 'write' ? `${d.mb.toLocaleString()} MB written to a temporary file (twice at most, to spare the drive), read back and checked with no errors. The file was deleted.` : `${d.reads.toLocaleString()} samples (${d.mb.toLocaleString()} MB) read from across the whole drive with no errors${d.mbPerSec ? `, ${Math.round(d.mbPerSec)} MB/s` : ''}${d.maxMs !== null ? `, slowest read ${Math.round(d.maxMs)} ms` : ''}.` });
    }
  }
  const pkHot = pk.filter((p) => p.kind !== 'other').slice(0, 6);
  if (!r.samples.some((s) => s.temps.some((t) => t.kind === 'cpu'))) out.push({ part: 'temps', level: 'skipped', title: 'Temperatures', message: r.sensorsNote || 'No processor temperature could be read, so the hardware\'s own protection was the only guard against heat.' });
  else out.push({ part: 'temps', level: r.ended === 'heat' ? 'problem' : 'info', title: 'Temperatures', message: `Highest: ${pkHot.map((p) => `${p.name} ${C(p.max)}`).join('; ')}.` });
  const h = r.hardwareErrors;
  if (h && (h.corrected || h.fatal)) out.push({ part: 'hw', level: h.fatal ? 'problem' : 'attention', title: 'Hardware error reports', message: `${h.fatal ? `${h.fatal} serious hardware error${h.fatal === 1 ? '' : 's'}` : ''}${h.fatal && h.corrected ? ' and ' : ''}${h.corrected ? `${h.corrected} corrected hardware error${h.corrected === 1 ? '' : 's'}` : ''} reported by the system during the test. Corrected errors under load often mean an unstable processor, memory or overclock. ${h.lines.slice(0, 2).join(' ')}`.trim() });
  else if (h) out.push({ part: 'hw', level: 'good', title: 'Hardware error reports', message: 'The system reported no hardware errors during the test.' });
  if (r.ended === 'crashed') out.push({ part: 'hw', level: 'problem', title: 'The computer restarted', message: r.endReason });
  return out;
}

export type Verdict = 'pass' | 'fail' | 'incomplete';

/**
 * Pass: every part that ran passed and the run finished. Fail: anything failed (including stopping for heat
 * or a crash). Incomplete: stopped by the technician, the battery, or nothing could be tested.
 */
export function verdict(r: BurnInRecord, results = burnInResults(r)): Verdict {
  if (r.ended === 'crashed' || r.ended === 'heat' || results.some((x) => x.level === 'problem')) return 'fail';
  if (r.ended === 'stopped' || r.ended === 'battery' || r.ended === 'sensors') return 'incomplete';
  const tested = results.filter((x) => ['cpu', 'gpu', 'memory', 'drives'].includes(x.part) && x.level !== 'skipped');
  return tested.length ? 'pass' : 'incomplete';
}

export const VERDICT_TEXT: Record<Verdict, string> = { pass: 'PASSED', fail: 'FAILED', incomplete: 'NOT FINISHED' };

// ---------- The certificate ----------

export interface CertificateData {
  record: BurnInRecord;
  shop: { name: string; phone: string; email: string };
  machine: { maker: string; model: string; serial: string };
  specs: { label: string; value: string }[];
  /** Shop job number and customer, when the burn-in belongs to a job in the queue. */
  job?: { number: number; customer: string } | null;
  technician?: string;
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const MARK: Record<string, string> = { good: 'Pass', info: 'Note', attention: 'Check', problem: 'Fail', skipped: 'Not tested' };

/** The burn-in certificate, in the job report's style, for PDF or print. */
export function certificateHtml(d: CertificateData): string {
  const r = d.record;
  const results = burnInResults(r);
  const v = verdict(r, results);
  const shopLine = [d.shop.phone, d.shop.email].filter((x) => x && x.trim()).map(esc).join(' &middot; ');
  const machine = [d.machine.maker, d.machine.model].filter(Boolean).join(' ');
  const row = (k: string, val: string) => (val && val.trim() ? `<tr><th>${esc(k)}</th><td>${esc(val)}</td></tr>` : '');
  const lim = r.options.limits;
  const pk = peaks(r.samples).filter((p) => p.kind !== 'other').slice(0, 8);
  const clocks = r.samples.map((s) => s.cpuMHz).filter((x): x is number => x !== null);
  const th = throttleShare(r.samples);
  const color = v === 'pass' ? '#2e8a50' : v === 'fail' ? '#c0392b' : '#b5770f';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Burn-in certificate ${esc(machine)}</title><style>
body{font:12.5px/1.5 "Segoe UI",Helvetica,Arial,sans-serif;color:#1c2b2d;margin:30px 38px}
.head{display:flex;justify-content:space-between;align-items:flex-end;border-bottom:2px solid #1c2b2d;padding-bottom:8px;margin-bottom:14px}
.shop{font-size:17px;font-weight:700}.shopline{color:#4d6164}h1{font-size:20px;margin:0}.dim{color:#5b6f72}
h2{font-size:14px;margin:18px 0 6px;padding-bottom:3px;border-bottom:1px solid #d5e0e0;page-break-after:avoid}
table{border-collapse:collapse;width:100%}th{text-align:left;width:26%;vertical-align:top;padding:3px 10px 3px 0;color:#4d6164;font-weight:600}td{padding:3px 0;vertical-align:top}
tr{page-break-inside:avoid}
table.checks td{padding:4px 0;border-bottom:1px solid #eef3f3}td.mark{width:13%;font-weight:700;padding-right:8px}
tr.good td.mark{color:#2e8a50}tr.info td.mark{color:#4d6164}tr.attention td.mark{color:#b5770f}tr.problem td.mark{color:#c0392b}tr.skipped td.mark{color:#7a8b8d}
.verdict{border:2px solid ${color};color:${color};font-size:24px;font-weight:800;letter-spacing:2px;text-align:center;padding:10px;margin:14px 0 4px;border-radius:6px}
.why{text-align:center;color:#4d6164;margin-bottom:8px}
.sign{margin-top:36px;display:flex;gap:40px;page-break-inside:avoid}.sign div{flex:1;border-top:1px solid #1c2b2d;padding-top:4px;font-size:11px}
.foot{margin-top:18px;color:#7a8b8d;font-size:10.5px}
</style></head><body>
<div class="head"><div>${d.shop.name.trim() ? `<div class="shop">${esc(d.shop.name)}</div>` : ''}${shopLine ? `<div class="shopline">${shopLine}</div>` : ''}<h1>Burn-in test certificate</h1></div><div class="dim">${esc(new Date(r.finishedAt).toLocaleDateString())}</div></div>
<table>${d.job ? row('Job', `${d.job.number}${d.job.customer ? `, ${d.job.customer}` : ''}`) : ''}${row('Computer', machine)}${row('Serial number', d.machine.serial)}${d.specs.map((s) => row(s.label, s.value)).join('')}</table>
<div class="verdict">${VERDICT_TEXT[v]}</div>
<div class="why">${esc(r.endReason)}</div>
<h2>The test</h2>
<table>${row('Started', new Date(r.startedAt).toLocaleString())}${row('Ran for', fmtMinutes(r.seconds / 60) + (r.ended === 'done' ? '' : ` of ${fmtMinutes(r.options.minutes)} planned`))}${row('Plan', planText(r.options))}${row('Temperature limits', `processor ${lim.cpu} °C, graphics ${lim.gpu} °C (hot spot ${lim.gpu + lim.hotspotExtra} °C), NVMe drives ${lim.nvme} °C, other drives ${lim.drive} °C`)}${row('Drives', r.options.writeDirs.length ? 'read across the whole drive, plus a temporary test file written and checked in free space' : 'read only, across the whole drive')}</table>
<h2>Results</h2>
<table class="checks">${results.map((x) => `<tr class="${esc(x.level)}"><td class="mark">${esc(MARK[x.level] ?? x.level)}</td><td><strong>${esc(x.title)}</strong>: ${esc(x.message)}</td></tr>`).join('')}</table>
${pk.length || clocks.length ? `<h2>Temperatures and speed</h2><table>${pk.map((p) => row(p.name, `highest ${C(p.max)}`)).join('')}${clocks.length ? row('Processor speed', `${Math.round(Math.min(...clocks))} to ${Math.round(Math.max(...clocks))} MHz under load`) : ''}${th !== null ? row('Slowed to stay cool', th ? `${Math.round(th * 100)}% of the time` : 'never') : ''}</table>` : ''}
<div class="sign"><div>Tested by${d.technician ? `: ${esc(d.technician)}` : ''}</div><div>Date</div></div>
<div class="foot">Made with MendKit ${esc(r.version)}, a free repair toolkit. A burn-in shows the computer was stable under heavy load for the time tested; it cannot promise a part will not fail later.</div>
</body></html>`;
}

/** The safe amount of memory to test: leaves the larger of 1.5 GB or a fifth of all memory free, and never more than half of it. */
export function safeMemoryMb(totalBytes: number, availableBytes: number): { mb: number; limitedBy: string } {
  const MB = 1024 * 1024;
  const reserve = Math.max(1.5 * 1024 * MB, totalBytes * 0.2);
  const half = totalBytes * 0.5;
  const usable = Math.min(availableBytes - reserve, half, 48 * 1024 * MB);
  const mb = Math.max(0, Math.floor(usable / (64 * MB)) * 64);
  const why = availableBytes - reserve <= half ? `Kept ${(reserve / 1024 / MB).toFixed(1)} GB free so the computer stays responsive; the memory the system and open programs use is not tested from here (Memtest86+ tests all of it).` : 'Half the memory was tested so the computer stays responsive; Memtest86+ tests all of it.';
  return { mb, limitedBy: why };
}
