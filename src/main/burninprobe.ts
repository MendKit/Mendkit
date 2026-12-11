/**
 * Burn-in: reading this computer while it is under load, and the loads themselves. No Electron here, so the
 * real-machine checks (windows-check, mac-check, linux-check) can run a short burn-in with plain Node.
 *
 *   - Sensors: Windows through LibreHardwareMonitor when it is running (else the ACPI zone, drive and NVIDIA
 *     readings MendKit already uses) plus Windows' own processor and graphics counters; Linux through
 *     lm-sensors (`sensors -j`) or /sys/class/hwmon, cpufreq and the throttle counters; macOS through
 *     `pmset -g therm` and, with administrator rights, powermetrics.
 *   - Loads: processor threads that check every answer, memory filled with patterns and checked, and drives
 *     read across their whole surface (opened read-only) or, when chosen, a temporary file written in free
 *     space and read back. Nothing is ever written to a drive directly.
 */
import { ChildProcess, execFile, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { onPath } from '../engine/catalog';
import { MEMDIAG_PROVIDER } from '../engine/memtest';
import { parseNvidiaSmi, parsePmsetBatt, parsePmsetTherm, parsePowermetrics, parseSensorsJson, parseWinSample, reading, Reading, Sample } from '../engine/burnin';
import { getTemps, powershellScript } from './system';

const run = (cmd: string, args: string[], timeout = 15000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') })));
const readNum = (f: string): number | null => {
  try {
    const n = Number(fs.readFileSync(f, 'utf8').trim());
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
};
const ls = (d: string) => {
  try {
    return fs.readdirSync(d);
  } catch {
    return [];
  }
};

// ---------- Sensors ----------

export const WIN_SAMPLE = `
$ErrorActionPreference='SilentlyContinue'; $t=@(); $lhmClock=$null; $gpuBusy=$null; $gpuMHz=$null
$lhm=@(Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Sensor)
if($lhm.Count){
  $hw=@{}; Get-CimInstance -Namespace root/LibreHardwareMonitor -ClassName Hardware | ForEach-Object { $hw[$_.Identifier]=$_.Name }
  foreach($s in $lhm){
    if($s.SensorType -eq 'Temperature'){ $t+=[pscustomobject]@{name=($hw[$s.Parent]+' - '+$s.Name); c=[math]::Round($s.Value,1)} }
    elseif($s.SensorType -eq 'Clock' -and $s.Name -like 'CPU Core*' -and $s.Value -gt $lhmClock){ $lhmClock=$s.Value }
    elseif($s.SensorType -eq 'Load' -and $s.Name -eq 'GPU Core'){ $gpuBusy=$s.Value }
    elseif($s.SensorType -eq 'Clock' -and $s.Name -eq 'GPU Core'){ $gpuMHz=$s.Value }
  }
} else {
  Get-CimInstance -Namespace root/wmi -ClassName MSAcpi_ThermalZoneTemperature | ForEach-Object { $t+=[pscustomobject]@{name='System thermal zone'; c=[math]::Round($_.CurrentTemperature/10-273.15,1)} }
  if($env:MK_DRIVE_TEMPS -eq '1'){ Get-PhysicalDisk | ForEach-Object { $r=$_ | Get-StorageReliabilityCounter; if($r.Temperature){ $t+=[pscustomobject]@{name=('Drive - '+$_.FriendlyName); c=[double]$r.Temperature} } } }
}
$p=Get-CimInstance Win32_PerfFormattedData_Counters_ProcessorInformation -Filter "Name='_Total'"
if($gpuBusy -eq $null){ $g=@(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine | Where-Object { $_.Name -like '*engtype_3D' }); if($g.Count){ $gpuBusy=($g | Measure-Object UtilizationPercentage -Sum).Sum } }
$n=@(& nvidia-smi --query-gpu=name,temperature.gpu,utilization.gpu,clocks.gr --format=csv,noheader,nounits 2>$null)
$b=Get-CimInstance Win32_Battery | Select-Object -First 1
[pscustomobject]@{ temps=@($t); perf=$p.PercentProcessorPerformance; limit=$p.PercentPerformanceLimit; baseMHz=$p.ProcessorFrequency; lhmClock=$lhmClock; gpuBusy=$gpuBusy; gpuMHz=$gpuMHz; nvidia=@($n); battery=$(if($b){ [pscustomobject]@{percent=$b.EstimatedChargeRemaining; status=$b.BatteryStatus} } else { $null }) } | ConvertTo-Json -Depth 4 -Compress
`;

export interface Sampler {
  /** One reading of everything that can be read here. Never throws. */
  sample(t: number): Promise<Sample>;
  /** What could not be read, in plain words (empty when the processor temperature can be read). */
  note(): string;
  /** Text output from powermetrics (Mac, as administrator), fed in by the burn-in helper. */
  feedPowermetrics(text: string): void;
  stop(): void;
}

/** powermetrics prints every 5 seconds: a reading older than this means it stopped, and counts as no reading. */
export const PM_FRESH_MS = 20000;

export function makeSampler(o: { driveTemps?: boolean } = {}): Sampler {
  let lastThrottle: number | null = null;
  let pm = '';
  let pmBlock = '';
  // When powermetrics last gave a complete reading: an old one is not used (it would hide a stopped powermetrics).
  let pmAt = 0;
  let note = '';
  const base: Omit<Sample, 't'> = { temps: [], cpuMHz: null, throttled: null, gpuBusy: null, gpuMHz: null, battery: null };
  return {
    feedPowermetrics(text: string) {
      pm += text;
      // Each sample starts with a line of asterisks: keep the last complete one.
      const parts = pm.split(/\n\*{3,} Sampled system activity/);
      if (parts.length > 2) {
        pmBlock = parts[parts.length - 2];
        pm = parts[parts.length - 1];
        pmAt = Date.now();
      }
    },
    note: () => note,
    stop() {
      /* nothing running between samples */
    },
    async sample(t: number): Promise<Sample> {
      const s: Sample = { t, ...base, temps: [] };
      try {
        if (process.platform === 'win32') {
          process.env.MK_DRIVE_TEMPS = o.driveTemps ? '1' : '0';
          const j = await powershellScript(WIN_SAMPLE, 25000);
          if (j) {
            Object.assign(s, parseWinSample(j));
            const nv = parseNvidiaSmi((Array.isArray(j.nvidia) ? j.nvidia : j.nvidia ? [j.nvidia] : []).join('\n'));
            s.temps.push(...nv.temps.filter((x) => !s.temps.some((y) => y.name === x.name)));
            if (s.gpuBusy === null) s.gpuBusy = nv.busy;
            if (s.gpuMHz === null) s.gpuMHz = nv.mhz;
          }
          note = s.temps.some((x) => x.kind === 'cpu') ? '' : 'Windows does not report the processor temperature by itself. Install LibreHardwareMonitor from Tools and leave it open, then MendKit reads the processor, graphics and drive temperatures and stops the test if one gets too hot.';
        } else if (process.platform === 'linux') {
          let temps: Reading[] = [];
          if (onPath('sensors')) temps = parseSensorsJson((await run('sensors', ['-j'], 8000)).out);
          if (!temps.length) temps = (await getTemps()).temps.map((x) => reading(x.name, x.celsius));
          s.temps = temps;
          const cpus = ls('/sys/devices/system/cpu').filter((d) => /^cpu\d+$/.test(d));
          const mhz = cpus.map((c) => readNum(`/sys/devices/system/cpu/${c}/cpufreq/scaling_cur_freq`)).filter((x): x is number => x !== null);
          if (mhz.length) s.cpuMHz = Math.round(mhz.reduce((a, b) => a + b, 0) / mhz.length / 1000);
          // Intel keeps a count of the times each core was slowed for heat: a rise means it happened since the last sample.
          const counts = cpus.flatMap((c) => ['core_throttle_count', 'package_throttle_count'].map((f) => readNum(`/sys/devices/system/cpu/${c}/thermal_throttle/${f}`))).filter((x): x is number => x !== null);
          if (counts.length) {
            const sum = counts.reduce((a, b) => a + b, 0);
            s.throttled = lastThrottle !== null && sum > lastThrottle;
            if (s.throttled) s.throttleWhy = 'the processor reported slowing down for heat';
            lastThrottle = sum;
          }
          for (const card of ls('/sys/class/drm').filter((d) => /^card\d+$/.test(d))) {
            const busy = readNum(`/sys/class/drm/${card}/device/gpu_busy_percent`);
            if (busy !== null) s.gpuBusy = Math.max(s.gpuBusy ?? 0, busy);
            try {
              const cur = /(\d+)Mhz \*/i.exec(fs.readFileSync(`/sys/class/drm/${card}/device/pp_dpm_sclk`, 'utf8'));
              if (cur) s.gpuMHz = Number(cur[1]);
            } catch {
              /* not an AMD card */
            }
          }
          if (onPath('nvidia-smi')) {
            const nv = parseNvidiaSmi((await run('nvidia-smi', ['--query-gpu=name,temperature.gpu,utilization.gpu,clocks.gr', '--format=csv,noheader,nounits'], 8000)).out);
            s.temps.push(...nv.temps);
            s.gpuBusy = nv.busy ?? s.gpuBusy;
            s.gpuMHz = nv.mhz ?? s.gpuMHz;
          }
          const bat = ls('/sys/class/power_supply').find((d) => /^BAT/i.test(d));
          if (bat) {
            const pct = readNum(`/sys/class/power_supply/${bat}/capacity`);
            let status = '';
            try {
              status = fs.readFileSync(`/sys/class/power_supply/${bat}/status`, 'utf8').trim();
            } catch {
              /* unknown */
            }
            if (pct !== null) s.battery = { percent: pct, charging: !/discharging/i.test(status) };
          }
          note = s.temps.some((x) => x.kind === 'cpu') ? '' : 'No processor temperature sensor was found. Install lm-sensors (Tools) and run "sudo sensors-detect" once, then MendKit can stop the test if the processor gets too hot.';
        } else if (process.platform === 'darwin') {
          const [therm, batt] = await Promise.all([run('pmset', ['-g', 'therm'], 5000), run('pmset', ['-g', 'batt'], 5000)]);
          const th = parsePmsetTherm(therm.out);
          s.throttled = th.throttled;
          s.throttleWhy = th.why;
          s.battery = parsePmsetBatt(batt.out);
          if (pmBlock && Date.now() - pmAt < PM_FRESH_MS) {
            const p = parsePowermetrics(pmBlock);
            s.temps = p.temps;
            s.cpuMHz = p.cpuMHz;
            s.gpuBusy = p.gpuBusy;
            s.gpuMHz = p.gpuMHz;
            if (p.pressure) {
              s.pressure = p.pressure;
              if (/heavy|trapping|sleeping|critical/i.test(p.pressure)) {
                s.throttled = true;
                s.throttleWhy = `macOS reports ${p.pressure.toLowerCase()} thermal pressure`;
              } else if (s.throttled === null) s.throttled = false;
            }
          }
          note = s.temps.some((x) => x.kind === 'cpu') || s.pressure ? '' : 'macOS only shares temperatures and thermal pressure with administrator rights. Tick "Read temperatures (asks for the password)" so MendKit can stop the test if the Mac gets too hot.';
        }
      } catch {
        /* a reading that fails is left empty */
      }
      return s;
    },
  };
}

/** Memory that can be used without pushing other programs out: Windows and Linux report it; macOS counts inactive and purgeable pages too. */
export async function availableMemory(): Promise<number> {
  if (process.platform !== 'darwin') return os.freemem();
  const r = await run('vm_stat', [], 5000);
  const page = Number(/page size of (\d+) bytes/.exec(r.out)?.[1] ?? 16384);
  const n = (k: string) => Number(new RegExp(`Pages ${k}:\\s+(\\d+)`).exec(r.out)?.[1] ?? 0);
  const pages = n('free') + n('inactive') + n('purgeable') + n('speculative');
  return pages ? pages * page : os.freemem();
}

// ---------- Drives ----------

export interface DiskInfo {
  id: string;
  name: string;
  /** The device opened read-only: \\.\PhysicalDriveN, /dev/sda, /dev/rdisk0. */
  device: string;
  bytes: number;
  system: boolean;
  /** Whether MendKit can open it now (false: needs administrator rights). */
  readable: boolean;
}

export interface VolumeInfo {
  /** Folder a temporary test file can go in. */
  dir: string;
  name: string;
  freeBytes: number;
  totalBytes: number;
  system: boolean;
}

const canRead = (dev: string) => {
  try {
    fs.closeSync(fs.openSync(dev, 'r'));
    return true;
  } catch {
    return false;
  }
};

export async function listDisks(elevated: boolean): Promise<DiskInfo[]> {
  if (process.platform === 'win32') {
    const raw = await powershellScript('@(Get-Disk | Select-Object Number,FriendlyName,Size,BusType,IsBoot,IsSystem,OperationalStatus) | ConvertTo-Json -Compress', 20000);
    return (Array.isArray(raw) ? raw : raw ? [raw] : [])
      .filter((d: any) => Number(d.Size) >= 512 * 1024 * 1024)
      .map((d: any) => ({ id: `disk${d.Number}`, name: `${d.FriendlyName ?? 'Disk'} (${Math.round(Number(d.Size) / 1e9)} GB${d.BusType ? `, ${d.BusType}` : ''})`, device: `\\\\.\\PhysicalDrive${d.Number}`, bytes: Number(d.Size), system: !!(d.IsBoot || d.IsSystem), readable: elevated }));
  }
  if (process.platform === 'linux') {
    const r = await run('lsblk', ['-J', '-b', '-d', '-o', 'NAME,SIZE,TYPE,MODEL,TRAN,ROTA,MOUNTPOINT'], 10000);
    let j: any = {};
    try {
      j = JSON.parse(r.out);
    } catch {
      return [];
    }
    const root = (await run('findmnt', ['-n', '-o', 'SOURCE', '/'], 5000)).out.trim();
    return (j.blockdevices ?? [])
      .filter((d: any) => d.type === 'disk' && Number(d.size) >= 512 * 1024 * 1024 && !/^(zram|ram|loop)/.test(d.name))
      .map((d: any) => {
        const dev = `/dev/${d.name}`;
        return { id: d.name, name: `${(d.model ?? '').trim() || d.name} (${Math.round(Number(d.size) / 1e9)} GB${d.tran ? `, ${String(d.tran).toUpperCase()}` : ''}${d.rota === true || d.rota === '1' ? ', hard drive' : ''})`, device: dev, bytes: Number(d.size), system: !!root && root.startsWith(dev), readable: canRead(dev) };
      });
  }
  if (process.platform === 'darwin') {
    const list = (await run('diskutil', ['list', 'physical'], 10000)).out;
    const out: DiskInfo[] = [];
    for (const m of list.matchAll(/^\/dev\/(disk\d+) \(([^)]*)\):/gm)) {
      const info = (await run('diskutil', ['info', '-plist', m[1]], 10000)).out;
      const bytes = Number(/<key>(?:TotalSize|Size)<\/key>\s*<integer>(\d+)<\/integer>/.exec(info)?.[1] ?? 0);
      const media = /<key>MediaName<\/key>\s*<string>([^<]*)<\/string>/.exec(info)?.[1] ?? m[1];
      if (bytes >= 512 * 1024 * 1024) out.push({ id: m[1], name: `${media.trim() || m[1]} (${Math.round(bytes / 1e9)} GB, ${m[2]})`, device: `/dev/r${m[1]}`, bytes, system: m[1] === 'disk0', readable: canRead(`/dev/r${m[1]}`) });
    }
    return out;
  }
  return [];
}

export async function listVolumes(): Promise<VolumeInfo[]> {
  const tmp = os.tmpdir();
  if (process.platform === 'win32') {
    const raw = await powershellScript("@(Get-Volume | Where-Object { $_.DriveLetter -and $_.DriveType -in 'Fixed','Removable' -and $_.Size -gt 0 } | Select-Object DriveLetter,FileSystemLabel,FileSystem,Size,SizeRemaining) | ConvertTo-Json -Compress", 20000);
    const sys = (process.env.SystemDrive ?? 'C:').toUpperCase().slice(0, 1);
    return (Array.isArray(raw) ? raw : raw ? [raw] : []).map((v: any) => {
      const L = String(v.DriveLetter).toUpperCase();
      return { dir: L === sys ? tmp : `${L}:\\`, name: `${L}: ${v.FileSystemLabel || 'drive'}`, freeBytes: Number(v.SizeRemaining), totalBytes: Number(v.Size), system: L === sys };
    });
  }
  const r = await run('df', ['-kP'], 10000);
  const out: VolumeInfo[] = [];
  for (const line of r.out.split('\n').slice(1)) {
    const p = line.trim().split(/\s+/);
    if (p.length < 6 || !p[0].startsWith('/dev/')) continue;
    const mount = p.slice(5).join(' ');
    if (/^\/(boot|snap|System\/Volumes\/(VM|Preboot|Update|xarts|iSCPreboot|Hardware))/.test(mount) || (process.platform === 'darwin' && mount === '/')) continue;
    const system = mount === '/' || mount === '/System/Volumes/Data' || tmp.startsWith(mount === '/' ? '/' : `${mount}/`);
    let dir = system ? tmp : mount;
    if (!system && mount === path.parse(os.homedir()).root) dir = tmp;
    try {
      fs.accessSync(dir, fs.constants.W_OK);
    } catch {
      continue;
    }
    const name = system ? `${process.platform === 'darwin' ? 'Macintosh HD' : 'System drive'} (${mount})` : mount;
    if (!out.some((v) => v.dir === dir)) out.push({ dir, name, freeBytes: Number(p[3]) * 1024, totalBytes: Number(p[1]) * 1024, system });
  }
  return out;
}

// ---------- Memory test results (Windows) ----------

/** Windows Memory Diagnostic's results in the System log, newest first, as event XML (empty when there are none or off Windows). */
export function readMemdiagXml(): Promise<string> {
  if (process.platform !== 'win32') return Promise.resolve('');
  return run('wevtutil.exe', ['qe', 'System', `/q:*[System[Provider[@Name='${MEMDIAG_PROVIDER}']]]`, '/f:RenderedXml', '/rd:true', '/c:10'], 30000).then((r) => r.out);
}

// ---------- Hardware error reports ----------

/** Windows hardware error reports (WHEA) since a time; Linux machine-check and EDAC lines in the kernel log. Null when they cannot be read. */
export async function hardwareErrorsSince(since: Date): Promise<{ corrected: number; fatal: number; lines: string[] } | null> {
  if (process.platform === 'win32') {
    const j = await powershellScript(`$s=[datetime]::Parse('${since.toISOString()}').ToLocalTime(); $e=@(Get-WinEvent -FilterHashtable @{LogName='System'; ProviderName='Microsoft-Windows-WHEA-Logger'; StartTime=$s} -ErrorAction SilentlyContinue); [pscustomobject]@{ok=$true; corrected=@($e | Where-Object { $_.Level -ge 3 }).Count; fatal=@($e | Where-Object { $_.Level -le 2 -and $_.Level -gt 0 }).Count; lines=@($e | Select-Object -First 5 | ForEach-Object { $_.TimeCreated.ToString('HH:mm') + ' WHEA event ' + $_.Id + ': ' + (($_.Message -split [char]10)[0]).Trim() }) } | ConvertTo-Json -Compress`, 30000);
    return j?.ok ? { corrected: Number(j.corrected) || 0, fatal: Number(j.fatal) || 0, lines: (Array.isArray(j.lines) ? j.lines : j.lines ? [j.lines] : []).map(String) } : null;
  }
  if (process.platform === 'linux' && onPath('journalctl')) {
    const r = await run('journalctl', ['-k', '--since', `@${Math.floor(since.getTime() / 1000)}`, '--no-pager', '-q', '-o', 'cat'], 15000);
    if (!r.ok) return null;
    const hits = r.out.split('\n').filter((l) => /\bmce\b|machine check|hardware error|\bEDAC\b.*\b(CE|UE)\b/i.test(l));
    const fatal = hits.filter((l) => /\bUE\b|uncorrect|fatal|panic/i.test(l)).length;
    return { corrected: hits.length - fatal, fatal, lines: hits.slice(0, 5).map((l) => l.trim().slice(0, 200)) };
  }
  return null;
}

/** After a burn-in that never finished: did the computer restart since it started, and why (Windows names a crash). */
export async function restartedSince(started: Date): Promise<{ restarted: boolean; detail: string }> {
  const bootedAt = Date.now() - os.uptime() * 1000;
  const restarted = bootedAt > started.getTime() + 30000;
  let detail = '';
  if (restarted && process.platform === 'win32') {
    const j = await powershellScript(`$s=[datetime]::Parse('${started.toISOString()}').ToLocalTime(); $e=@(Get-WinEvent -FilterHashtable @{LogName='System'; Id=41,1001,6008; StartTime=$s} -ErrorAction SilentlyContinue | Select-Object -First 3); @($e | ForEach-Object { $_.Id }) | ConvertTo-Json -Compress`, 30000);
    const ids = (Array.isArray(j) ? j : j !== null && j !== undefined ? [j] : []).map(Number);
    detail = ids.includes(1001) ? ' Windows recorded a blue screen.' : ids.includes(41) || ids.includes(6008) ? ' Windows recorded that it lost power or stopped without shutting down.' : '';
  }
  if (restarted && process.platform === 'darwin') {
    const panics = ls('/Library/Logs/DiagnosticReports').filter((f) => /\.panic$/.test(f) && fs.statSync(path.join('/Library/Logs/DiagnosticReports', f)).mtimeMs > started.getTime());
    if (panics.length) detail = ' macOS recorded a kernel panic.';
  }
  return { restarted, detail };
}

// ---------- The loads ----------

/** One unit of processor work: SHA-256 rounds and floating-point sums. The same code gives the reference answer. */
export const CPU_UNIT = `function (crypto, buf) {
  let h = buf;
  for (let r = 0; r < 48; r++) h = crypto.createHash('sha256').update(h).update(buf).digest();
  let x = 0;
  for (let k = 1; k < 150000; k++) x += Math.sqrt(k) * Math.sin(k * 0.001) / (1 + (k & 7));
  return h.toString('hex') + ':' + x;
}`;

export const CPU_WORKER = `
const { workerData, parentPort } = require('worker_threads');
const crypto = require('crypto');
const c = new Int32Array(workerData.sab);
const i = workerData.index, n = workerData.n;
const buf = Buffer.alloc(65536);
for (let k = 0; k < buf.length; k++) buf[k] = (k * 31 + 7) & 255;
const unit = (${CPU_UNIT});
let told = 0;
while (Atomics.load(c, 0) === 0) {
  const got = unit(crypto, buf);
  Atomics.add(c, 1 + i, 1);
  if (got !== workerData.expect) {
    Atomics.add(c, 1 + n + i, 1);
    if (told++ < 3) parentPort.postMessage({ thread: i, at: Date.now() });
  }
}`;

export const MEM_WORKER = `
const { workerData, parentPort } = require('worker_threads');
const flag = new Int32Array(workerData.flag);
const st = new Float64Array(workerData.stats); // passes, bytes checked, errors, MB held
const CH = 64 * 1024 * 1024 / 4;
const chunks = [];
const err = (msg) => { st[2]++; if (st[2] <= 5) parentPort.postMessage({ error: msg }); };
const stop = () => Atomics.load(flag, 0) !== 0;
// The main thread lowers the target when other programs need the memory back.
const target = () => Atomics.load(flag, 1);
function grow() { while (chunks.length * 64 < target() && !stop()) { try { chunks.push(new Uint32Array(CH)); } catch { break; } } while (chunks.length * 64 > target()) chunks.pop(); st[3] = chunks.length * 64; }
function xs(s) { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; return s >>> 0; }
function check(a, ci, want, name) {
  for (let i = 0; i < a.length; i++) if (a[i] !== want(i)) { err('Memory: pattern ' + name + ' read back 0x' + a[i].toString(16) + ' instead of 0x' + want(i).toString(16) + ' at ' + ((ci * CH + i) * 4 / 1048576).toFixed(1) + ' MB of the test area.'); }
}
let pass = 0;
while (!stop()) {
  grow();
  if (!chunks.length) { Atomics.wait(flag, 0, 0, 500); continue; }
  const seed = (pass * 2654435761 + 1) >>> 0;
  const pats = [
    ['address', (i, ci) => ((ci * CH + i) ^ seed) >>> 0],
    ['zeros', () => 0],
    ['ones', () => 0xffffffff],
    ['checkerboard', (i) => (i & 1 ? 0xaaaaaaaa : 0x55555555)],
    ['inverse checkerboard', (i) => (i & 1 ? 0x55555555 : 0xaaaaaaaa)],
    ['walking bit', (i) => (1 << ((i + pass) & 31)) >>> 0],
  ];
  for (const [name, f] of pats) {
    for (let ci = 0; ci < chunks.length && !stop(); ci++) { const a = chunks[ci]; if (name === 'zeros') a.fill(0); else if (name === 'ones') a.fill(0xffffffff); else for (let i = 0; i < a.length; i++) a[i] = f(i, ci); }
    for (let ci = 0; ci < chunks.length && !stop(); ci++) { check(chunks[ci], ci, (i) => f(i, ci), name); st[1] += chunks[ci].length * 4; }
    if (stop()) break;
  }
  if (stop()) break;
  // Random values, made again from the same seed to check them.
  for (let ci = 0; ci < chunks.length && !stop(); ci++) { let s = (seed ^ (ci + 1) * 40503) >>> 0 || 1; const a = chunks[ci]; for (let i = 0; i < a.length; i++) { s = xs(s); a[i] = s; } }
  for (let ci = 0; ci < chunks.length && !stop(); ci++) { let s = (seed ^ (ci + 1) * 40503) >>> 0 || 1; const a = chunks[ci]; for (let i = 0; i < a.length; i++) { s = xs(s); if (a[i] !== s) err('Memory: random values read back wrong at ' + ((ci * CH + i) * 4 / 1048576).toFixed(1) + ' MB of the test area.'); } st[1] += a.length * 4; }
  if (!stop()) st[0] = ++pass;
}
chunks.length = 0;
st[3] = 0;`;

/**
 * The drive test, run as its own process (Node, or MendKit itself with ELECTRON_RUN_AS_NODE). Reads a sample
 * spread across each whole drive, opened read-only; or writes a temporary file in a folder, reads it back and
 * deletes it. Stops when its input closes (MendKit pressed Stop, or closed), at the deadline, or when MendKit
 * goes away. On a Mac it also passes on powermetrics' readings when asked (it runs as administrator there).
 * Arguments: one JSON object, the last command-line argument.
 */
export const DRIVE_HELPER = `
const fs = require('fs'); const path = require('path'); const cp = require('child_process');
const a = JSON.parse(process.argv[process.argv.length - 1]);
let stop = false;
const out = (m) => { try { process.stdout.write(JSON.stringify(m) + '\\n'); } catch {} };
process.stdin.on('end', () => (stop = true)); process.stdin.on('close', () => (stop = true)); process.stdin.on('error', () => (stop = true)); process.stdin.resume();
const ppid = process.ppid;
const tick = setInterval(() => { if (process.ppid !== ppid || Date.now() > a.endAt) stop = true; }, 500);
let pm = null;
if (a.powermetrics) {
  pm = cp.spawn('/usr/bin/powermetrics', ['--samplers', a.powermetrics, '-i', '5000'], { stdio: ['ignore', 'pipe', 'ignore'] });
  pm.stdout.on('data', (d) => out({ type: 'pm', text: d.toString() }));
  pm.on('error', () => out({ type: 'pm-error' }));
}
const MB = 1048576;
async function readDrive(t) {
  const r = { id: t.id, reads: 0, bytes: 0, errors: 0, slow: 0, maxMs: 0, firstErrors: [], ms: 0 };
  let fh;
  try { fh = await fs.promises.open(t.device, 'r'); } catch (e) { out({ type: 'skipped', id: t.id, why: e.code || e.message }); return; }
  const buf = Buffer.allocUnsafe(MB);
  const blocks = Math.floor(t.bytes / MB);
  const t0 = Date.now();
  try {
    while (!stop && blocks > 0) {
      const N = Math.min(256, blocks);
      for (let k = 0; k < N && !stop; k++) {
        const pos = Math.min(blocks - 1, Math.floor(((k + Math.random()) * blocks) / N)) * MB;
        const s = process.hrtime.bigint();
        try { const x = await fh.read(buf, 0, MB, pos); r.bytes += x.bytesRead; }
        catch (e) { r.errors++; if (r.firstErrors.length < 5) r.firstErrors.push('Read error at ' + (pos / 1e9).toFixed(2) + ' GB: ' + (e.code || e.message) + '.'); }
        const ms = Number(process.hrtime.bigint() - s) / 1e6;
        r.reads++; if (ms > 1000) r.slow++; if (ms > r.maxMs) r.maxMs = ms;
        if (r.reads % 8 === 0) out({ type: 'progress', ...r, ms: Date.now() - t0 });
      }
    }
  } finally { await fh.close().catch(() => {}); }
  out({ type: 'done', ...r, ms: Date.now() - t0 });
}
function fillBlock(buf, seed) { let s = seed >>> 0 || 1; for (let i = 0; i < buf.length; i += 4) { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; buf.writeUInt32LE(s, i); } }
async function writeTest(t) {
  const r = { id: t.id, reads: 0, bytes: 0, written: 0, errors: 0, slow: 0, maxMs: 0, mismatches: 0, firstErrors: [], ms: 0 };
  let dir = null, file = null, fh = null;
  const t0 = Date.now();
  try {
    dir = fs.mkdtempSync(path.join(t.dir, 'MendKit burn-in test '));
    file = path.join(dir, 'test.tmp');
    fh = await fs.promises.open(file, 'wx+');
    const w = Buffer.allocUnsafe(MB), b = Buffer.allocUnsafe(MB);
    // The file is written twice at most, so the test adds little wear to an SSD; after that it is only read back.
    const writes = t.passes || 2;
    let pass = 0;
    while (!stop) {
      const wp = Math.min(pass, writes - 1);
      if (pass >= writes) { await new Promise((res) => setTimeout(res, 2000)); if (stop) break; }
      for (let i = 0; i < t.mb && !stop && pass < writes; i++) {
        fillBlock(w, (wp * 7919 + i + 1) * 2654435761);
        const s = process.hrtime.bigint();
        try { await fh.write(w, 0, MB, i * MB); if (i % 64 === 63) await fh.sync(); }
        catch (e) { r.errors++; if (r.firstErrors.length < 5) r.firstErrors.push('Write error at ' + i + ' MB of the test file: ' + (e.code || e.message) + '.'); if (e.code === 'ENOSPC') { stop = true; break; } }
        const ms = Number(process.hrtime.bigint() - s) / 1e6; if (ms > 1000) r.slow++; if (ms > r.maxMs) r.maxMs = ms;
        r.bytes += MB; r.written += MB;
        if (i % 16 === 0) out({ type: 'progress', ...r, ms: Date.now() - t0 });
      }
      if (stop) break;
      await fh.sync();
      for (let i = 0; i < t.mb && !stop; i++) {
        fillBlock(w, (wp * 7919 + i + 1) * 2654435761);
        try { const x = await fh.read(b, 0, MB, i * MB); r.reads++; r.bytes += x.bytesRead; if (x.bytesRead !== MB || !b.equals(w)) { r.mismatches++; if (r.firstErrors.length < 5) r.firstErrors.push('Block at ' + i + ' MB read back different from what was written.'); } }
        catch (e) { r.errors++; if (r.firstErrors.length < 5) r.firstErrors.push('Read error at ' + i + ' MB of the test file: ' + (e.code || e.message) + '.'); }
        if (i % 16 === 0) out({ type: 'progress', ...r, ms: Date.now() - t0 });
      }
      pass++;
    }
  } catch (e) { out({ type: 'skipped', id: t.id, why: e.code || e.message }); }
  finally {
    if (fh) await fh.close().catch(() => {});
    if (file) try { fs.unlinkSync(file); } catch {}
    if (dir) try { fs.rmdirSync(dir); } catch {}
  }
  out({ type: 'done', ...r, ms: Date.now() - t0 });
}
Promise.all((a.targets || []).map((t) => (t.mode === 'write' ? writeTest(t) : readDrive(t)))).then(async () => {
  while (pm && !stop) await new Promise((r) => setTimeout(r, 300));
  if (pm) pm.kill();
  clearInterval(tick);
  out({ type: 'end' });
  process.exit(0);
});`;

export interface HelperTarget {
  id: string;
  mode: 'read' | 'write';
  device?: string;
  bytes?: number;
  dir?: string;
  mb?: number;
  /** Write test: how many times the file is written before it is only read back (2). */
  passes?: number;
}

/**
 * Starts the drive helper. `privileged`: ask the system for administrator rights first (pkexec on Linux, sudo
 * with MendKit's password dialog on a Mac), for reading drives only an administrator may open.
 */
export function startHelper(o: { targets: HelperTarget[]; endAt: number; powermetrics?: string; privileged: boolean; node?: string }): ChildProcess {
  const node = o.node ?? process.execPath;
  const args = ['-e', DRIVE_HELPER, JSON.stringify({ targets: o.targets, endAt: o.endAt, powermetrics: o.powermetrics })];
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
  if (o.privileged && process.platform === 'linux') return spawn('pkexec', ['/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', node, ...args], { stdio: 'pipe', env });
  if (o.privileged && process.platform === 'darwin') return spawn('/usr/bin/sudo', ['-A', '--', '/usr/bin/env', 'ELECTRON_RUN_AS_NODE=1', node, ...args], { stdio: 'pipe', env });
  return spawn(node, args, { stdio: 'pipe', env, windowsHide: true });
}
