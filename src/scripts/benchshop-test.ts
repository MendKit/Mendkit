/**
 * Tests for the bench and shop features (run by npm test through smoke-test):
 *   - burn-in: the plan, the automatic stop on heat, the battery and macOS pressure, sensor output from each
 *     system, results and the certificate, a real short run stopped by a sampler that heats up, the drive
 *     helper reading an image and writing (then deleting) a test file, and a run cut short by a restart;
 *   - the graphics load's set-up and numbers, headless, with a stand-in WebGL 2 context;
 *   - the memory test: Windows event XML and memtester output;
 *   - the job queue: locks, two "computers" in one process and two real processes at once, merging,
 *     conflicts, a file cut short, a sync program's copy, unique job numbers, search and the spreadsheet;
 *   - the intake form and label, and QR codes (read back two ways, and known values);
 *   - the health check-in rules, notification and opt-out;
 *   - that no password field exists anywhere in job data.
 */
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as B from '../engine/burnin';
import * as H from '../engine/healthcheckin';
import * as M from '../engine/memtest';
import { encodeQr, formatBits, penalty, qrPixels, qrSvg, readMatrix } from '../engine/qr';
import { consentLines, intakeFormHtml, labelHtml } from '../engine/shopforms';
import * as Q from '../engine/shopqueue';
import { CPU_UNIT, DRIVE_HELPER, makeSampler, startHelper } from '../main/burninprobe';
import { BurnIn, burnInSummary, latestBurnIn, markerName, recoverInterrupted, saveBurnIn } from '../main/burninrun';
import { computerKey, isComputerKey, savedMachineFor } from '../engine/computerkey';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`bench-shop: ${msg}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- QR ----------

function qrTests(root: string): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const jsQR = require(path.join(root, 'renderer', 'vendor', 'jsQR.js')) as (d: Uint8ClampedArray, w: number, h: number) => { data: string } | null;
  // Known values from the standard: format information for level L mask 0 and level M mask 0.
  must(formatBits('L', 0) === 0x77c4 && formatBits('M', 0) === 0x5412 && formatBits('H', 7) === 0x083b, 'QR format bits do not match the standard\'s table');
  let n = 0;
  for (const ecl of ['L', 'M', 'Q', 'H'] as const) {
    for (const len of [1, 17, 42, 61, 100, 180, 300, 600, 1000]) {
      const text = Array.from({ length: len }, (_, i) => String.fromCharCode(32 + ((i * 7 + len) % 94))).join('');
      let q;
      try {
        q = encodeQr(text, ecl);
      } catch {
        continue; // too long for this level
      }
      n++;
      must(readMatrix(q.modules).text === text, `QR ${ecl} v${q.version}: did not read back what was written`);
      const px = qrPixels(q, 3);
      must(jsQR(px.data, px.width, px.height)?.data === text, `QR ${ecl} v${q.version}: jsQR could not read it`);
    }
  }
  // Every mask gives a valid symbol (the penalty only picks the best one).
  for (let m = 0; m < 8; m++) {
    const q = encodeQr('mendkit-job:00000000-0000-4000-8000-000000000000', 'M', { mask: m });
    must(readMatrix(q.modules).mask === m && penalty(q.modules) > 0, `QR mask ${m} cannot be read back`);
  }
  // Accented text survives (UTF-8), and a label with a few damaged modules still scans.
  const accent = encodeQr('Renée Müller – job 42');
  must(readMatrix(accent.modules).text === 'Renée Müller – job 42', 'QR lost accented letters');
  const id = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
  const lab = encodeQr(Q.qrPayload(id), 'M');
  const dmg = lab.modules.map((r) => r.slice());
  for (const [x, y] of [[12, 14], [20, 22], [25, 13], [14, 27]]) dmg[y][x] = !dmg[y][x];
  const px = qrPixels({ ...lab, modules: dmg }, 4);
  must(jsQR(px.data, px.width, px.height)?.data === Q.qrPayload(id), 'a label with four damaged modules no longer scans');
  must(/^<svg [^>]*viewBox="0 0 41 41"/.test(qrSvg(lab)), 'label QR SVG has the wrong size');
  console.log(`QR codes: ${n} symbols across four levels read back by MendKit and by jsQR, known format values, every mask, accents, damaged label OK`);
}

// ---------- Burn-in ----------

const sample = (t: number, temps: [string, number][], extra: Partial<B.Sample> = {}): B.Sample => ({ t, temps: temps.map(([n, c]) => B.reading(n, c)), cpuMHz: 3000, throttled: false, gpuBusy: null, gpuMHz: null, battery: null, ...extra });

function burnInLogic(): void {
  // Plan
  const opts = B.cleanOptions({ parts: ['drives', 'cpu', 'gpu', 'memory'], mode: 'sequence', minutes: 60 });
  const plan = B.planBurnIn(opts);
  must(plan.map((p) => p.parts[0]).join() === 'cpu,memory,gpu,drives' && plan.every((p, i) => p.startSec === i * 900 && p.endSec === (i + 1) * 900), `one at a time: ${JSON.stringify(plan)}`);
  const tog = B.planBurnIn({ parts: ['cpu', 'gpu'], mode: 'together', minutes: 15 });
  must(tog.length === 1 && tog[0].parts.join() === 'cpu,gpu' && tog[0].endSec === 900, 'together runs every part for the whole time');
  must(B.planBurnIn({ parts: ['cpu', 'memory', 'gpu'], mode: 'sequence', minutes: 4 * 60 + 1 }).slice(-1)[0].endSec === 241 * 60, 'the last part gets the remainder');
  must(B.planText({ parts: ['cpu', 'memory'], mode: 'sequence', minutes: 240 }) === 'Processor 2 h, then Memory 2 h: 4 h in all.', `plan text: ${B.planText({ parts: ['cpu', 'memory'], mode: 'sequence', minutes: 240 })}`);
  for (const bad of [{ parts: [] }, { parts: ['cpu'], minutes: 0 }, { parts: ['cpu'], minutes: 2000 }, { parts: ['toaster'] }]) {
    let threw = false;
    try {
      B.cleanOptions(bad as never);
    } catch {
      threw = true;
    }
    must(threw, `bad burn-in options accepted: ${JSON.stringify(bad)}`);
  }
  const lim = B.cleanLimits({ cpu: 300, gpu: 10, nvme: 'x' as never });
  must(lim.cpu === 105 && lim.gpu === 50 && lim.nvme === B.DEFAULT_LIMITS.nvme, `limits are not kept in a safe range: ${JSON.stringify(lim)}`);
  must(B.cleanOptions({ parts: ['drives'], minutes: 5, writeMb: 999999 }).writeMb === 16384, 'the write test file size is not capped');

  // Sensors by name
  const kinds: [string, B.SensorKind][] = [['coretemp - Package id 0', 'cpu'], ['k10temp - Tctl', 'cpu'], ['CPU Package', 'cpu'], ['amdgpu - edge', 'gpu'], ['amdgpu - junction', 'gpu-hotspot'], ['GPU Hot Spot', 'gpu-hotspot'], ['GPU - NVIDIA GeForce RTX 3060', 'gpu'], ['nvme - Composite', 'nvme'], ['Drive - WDC WD10EZEX', 'drive'], ['drivetemp - temp1', 'drive'], ['acpitz - temp1', 'other'], ['System thermal zone', 'other']];
  for (const [n, k] of kinds) must(B.sensorKind(n) === k, `sensor "${n}" read as ${B.sensorKind(n)}, expected ${k}`);

  // Auto-stop
  const L = B.DEFAULT_LIMITS;
  must(!B.decideStop([sample(5, [['CPU Package', 94]])], L).stop, 'stopped under the limit');
  must(!B.decideStop([sample(5, [['CPU Package', 80]]), sample(10, [['CPU Package', 96]])], L).stop, 'one reading at the limit stopped it (needs two in a row)');
  const two = B.decideStop([sample(5, [['CPU Package', 95]]), sample(10, [['CPU Package', 96]])], L);
  must(two.stop && two.part === 'cpu' && /95 °C/.test(two.reason ?? ''), `two readings at the limit did not stop it: ${JSON.stringify(two)}`);
  must(B.decideStop([sample(5, [['CPU Package', 100.5]])], L).stop, 'a reading 5 °C over the limit did not stop it at once');
  must(!B.decideStop([sample(5, [['amdgpu - junction', 100]]), sample(10, [['amdgpu - junction', 101]])], L).stop, 'a graphics hot spot was held to the edge limit');
  must(B.decideStop([sample(5, [['amdgpu - edge', 91]]), sample(10, [['amdgpu - edge', 92]])], L).part === 'gpu', 'graphics edge over its limit did not stop it');
  must(B.decideStop([sample(5, [['nvme - Composite', 76]]), sample(10, [['nvme - Composite', 77]])], L).part === 'drives', 'an NVMe drive over its limit did not stop it');
  must(B.decideStop([sample(5, [['Drive - WDC', 61]]), sample(10, [['Drive - WDC', 61]])], L).part === 'drives', 'a hard drive over 60 °C did not stop it');
  must(!B.decideStop([sample(5, [['acpitz - temp1', 110]])], L).stop, 'a board sensor with no limit stopped the run');
  must(B.decideStop([sample(5, [], { pressure: 'Trapping' })], L).stop && !B.decideStop([sample(5, [], { pressure: 'Heavy' })], L).stop, 'macOS thermal pressure not handled');
  must(B.decideStop([sample(5, [], { battery: { percent: 15, charging: false } })], L).part === 'battery' && !B.decideStop([sample(5, [], { battery: { percent: 15, charging: true } })], L).stop, 'a low battery not handled');
  must(B.decideStop([sample(5, [['CPU Package', 71]]), sample(10, [['CPU Package', 72]])], B.cleanLimits({ cpu: 70 })).stop, 'a lower limit set by the technician was not used');

  // Sensor output from each system
  const sj = B.parseSensorsJson(JSON.stringify({ 'coretemp-isa-0000': { Adapter: 'ISA adapter', 'Package id 0': { temp1_input: 61, temp1_max: 100 }, 'Core 0': { temp2_input: 58 } }, 'nvme-pci-0100': { Composite: { temp1_input: 44.85 } }, 'acpitz-acpi-0': { temp1: { temp1_input: 27.8 } } }));
  must(sj.length === 4 && sj.find((r) => r.name === 'coretemp - Package id 0')?.kind === 'cpu' && sj.find((r) => r.name === 'nvme - Composite')?.celsius === 44.9, `sensors -j read wrongly: ${JSON.stringify(sj)}`);
  must(B.parseSensorsJson('not json').length === 0, 'bad sensors output not ignored');
  const nv = B.parseNvidiaSmi('NVIDIA GeForce RTX 3060, 71, 98, 1875\r\n');
  must(nv.temps[0].celsius === 71 && nv.temps[0].kind === 'gpu' && nv.busy === 98 && nv.mhz === 1875, `nvidia-smi read wrongly: ${JSON.stringify(nv)}`);
  const pmIntel = B.parsePowermetrics('**** SMC sensors ****\nCPU die temperature: 87.31 C\nGPU die temperature: 70.00 C\nCPU Average frequency as fraction of nominal: 117.45% (2700.25 Mhz)\n**** Thermal pressure ****\nCurrent pressure level: Moderate\n');
  must(pmIntel.temps.length === 2 && pmIntel.temps[0].kind === 'cpu' && pmIntel.cpuMHz === 2700.25 && pmIntel.pressure === 'Moderate', `Intel Mac powermetrics read wrongly: ${JSON.stringify(pmIntel)}`);
  const pmArm = B.parsePowermetrics('E-Cluster HW active frequency: 1020 MHz\nP-Cluster HW active frequency: 3204 MHz\nGPU HW active frequency: 1398 MHz\nGPU HW active residency:  97.12% (389 MHz:   0%)\nCurrent pressure level: Nominal\n');
  must(!pmArm.temps.length && pmArm.cpuMHz === 3204 && pmArm.gpuBusy === 97.12 && pmArm.gpuMHz === 1398 && pmArm.pressure === 'Nominal', `Apple silicon powermetrics read wrongly: ${JSON.stringify(pmArm)}`);
  must(B.parsePmsetTherm('CPU_Scheduler_Limit \t= 100\nCPU_Available_CPUs \t= 8\nCPU_Speed_Limit \t= 63\n').throttled === true && B.parsePmsetTherm('Note: No thermal warning level has been recorded\n').throttled === false, 'pmset -g therm read wrongly');
  const bat = B.parsePmsetBatt("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1234)\t18%; discharging; 1:02 remaining present: true\n");
  must(bat?.percent === 18 && bat.charging === false && B.parsePmsetBatt("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t80%; charging; 0:40 remaining\n")?.charging === true, `pmset -g batt read wrongly: ${JSON.stringify(bat)}`);
  const ws = B.parseWinSample({ temps: [{ name: 'Intel Core i7 - CPU Package', c: 78.5 }, { name: 'bad', c: 0 }], perf: 112, limit: 85, baseMHz: 2600, lhmClock: null, gpuBusy: 64.4, battery: { percent: 55, status: 1 } });
  must(ws.temps.length === 1 && ws.temps[0].kind === 'cpu' && ws.cpuMHz === 2912 && ws.throttled === true && ws.gpuBusy === 64 && ws.battery?.charging === false, `Windows sample read wrongly: ${JSON.stringify(ws)}`);
  must(B.parseWinSample({ temps: [], perf: 100, limit: 100, baseMHz: 3000, lhmClock: 4512.3 }).cpuMHz === 4512 && B.parseWinSample({}).throttled === null, 'Windows clock from LibreHardwareMonitor or unknown throttling read wrongly');
  // Review: Win32_Battery reports 4 (Low) and 5 (Critical) while discharging; only mains power and charging count as charging.
  for (const [status, charging] of [[1, false], [2, true], [3, true], [4, false], [5, false], [6, true], [9, true], [11, false]] as const) must(B.parseWinSample({ battery: { percent: 12, status } }).battery?.charging === charging, `Windows battery status ${status} read as ${charging ? 'on battery' : 'charging'}`);
  must(B.decideStop([sample(5, [], { ...B.parseWinSample({ battery: { percent: 12, status: 4 } }), temps: [] })], L).part === 'battery', 'a laptop at 12% with Windows saying "Low" did not stop the burn-in');
  // Review: LibreHardwareMonitor's "Distance to TjMax" is degrees below the limit, not a temperature.
  must(B.parseWinSample({ temps: [{ name: 'Intel Core i7 - CPU Core #1 Distance to TjMax', c: 62 }, { name: 'Intel Core i7 - CPU Package', c: 40 }] }).temps.map((t) => t.name).join() === 'Intel Core i7 - CPU Package', 'a "Distance to TjMax" sensor was read as a temperature');
  // Review: a temperature that stops being readable mid-run stops the run (it must not go on as if all were well).
  const cpuT = (t: number) => sample(t, [['CPU Package', 70]]);
  const none = (t: number) => sample(t, [['acpitz - temp1', 40]]);
  const lost = B.decideStop([cpuT(5), none(10), none(15), none(20)], L);
  must(lost.stop && lost.part === 'sensors' && /processor temperature could no longer be read/.test(lost.reason ?? ''), `processor readings lost for three samples did not stop the run: ${JSON.stringify(lost)}`);
  must(!B.decideStop([cpuT(5), cpuT(10), none(15), none(20)], L).stop, 'two missed readings stopped the run (one odd sample must not)');
  must(!B.decideStop([none(5), none(10), none(15), none(20)], L).stop, 'a run agreed without temperatures was stopped for having none');
  must(B.decideStop([sample(5, [['CPU Package', 60], ['GPU - RTX', 70]]), cpuT(10), cpuT(15), cpuT(20)], L).part === 'sensors', 'graphics readings lost did not stop the run');
  must(B.verdict(record({ ended: 'sensors', endReason: lost.reason!, ran: ['cpu'], cpu: { threads: 8, units: 100, errors: 0, firstErrors: [] } })) === 'incomplete', 'a run stopped for lost temperatures must not pass');

  // Memory size kept safe
  const G = 1024 ** 3;
  const m8 = B.safeMemoryMb(8 * G, 6 * G);
  must(m8.mb > 0 && m8.mb * 1024 * 1024 <= 4 * G && m8.mb % 64 === 0, `8 GB computer: ${m8.mb} MB`);
  must(B.safeMemoryMb(8 * G, 1.2 * G).mb === 0, 'memory was tested with too little free');
  must(B.safeMemoryMb(64 * G, 60 * G).mb * 1024 * 1024 <= 32 * G, 'more than half the memory would be tested');
}

function record(over: Partial<B.BurnInRecord>): B.BurnInRecord {
  const o = B.cleanOptions({ parts: ['cpu', 'gpu', 'memory', 'drives'], minutes: 60, readDisks: ['d'] });
  return { version: '9.9', options: o, startedAt: '2026-01-02T10:00:00.000Z', finishedAt: '2026-01-02T11:00:00.000Z', ended: 'done', endReason: 'Every part tested finished.', seconds: 3600, ran: ['cpu', 'gpu', 'memory', 'drives'], cpu: { threads: 16, units: 50000, errors: 0, firstErrors: [] }, memory: { mb: 8192, passes: 3, gb: 140, errors: 0, firstErrors: [], limitedBy: 'Kept 3 GB free.' }, gpu: { frames: 140000, p50: 24, p95: 26, p99: 30, max: 40, spikes: 0, stalls: 0, mismatches: 0, contextLost: 0, renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11)', software: false, iterations: 900 }, drives: [{ id: 'read:d', name: 'Samsung SSD 980 (1000 GB)', mode: 'read', mb: 9000, reads: 9000, errors: 0, slow: 0, mismatches: 0, mbPerSec: 2100, maxMs: 12, firstErrors: [] }], samples: [sample(5, [['CPU Package', 70], ['GPU Core', 66]]), sample(10, [['CPU Package', 84], ['GPU Core', 75], ['nvme - Composite', 52]], { throttled: true })], hardwareErrors: { corrected: 0, fatal: 0, lines: [] }, sensorsNote: '', ...over };
}

function burnInResultsAndCertificate(): void {
  const ok = record({});
  must(B.verdict(ok) === 'pass', `a clean run did not pass: ${JSON.stringify(B.burnInResults(ok))}`);
  const fails: [string, Partial<B.BurnInRecord>][] = [
    ['processor error', { cpu: { threads: 16, units: 5, errors: 1, firstErrors: ['Thread 3 gave a wrong answer.'] } }],
    ['memory error', { memory: { mb: 8192, passes: 1, gb: 10, errors: 3, firstErrors: [], limitedBy: '' } }],
    ['graphics check picture', { gpu: { ...ok.gpu!, mismatches: 2 } }],
    ['graphics driver reset', { gpu: { ...ok.gpu!, contextLost: 1 } }],
    ['drive read error', { drives: [{ ...ok.drives[0], errors: 4 }] }],
    ['overheating', { ended: 'heat', endReason: 'CPU Package reached 99 °C (210 °F); the limit for processor is 95 °C.' }],
    ['restart during the run', { ended: 'crashed', endReason: 'The computer restarted.' }],
    ['fatal hardware error', { hardwareErrors: { corrected: 0, fatal: 1, lines: ['WHEA event 18'] } }],
  ];
  for (const [what, over] of fails) must(B.verdict(record(over)) === 'fail', `${what} did not fail the burn-in`);
  must(B.verdict(record({ ended: 'stopped', endReason: 'Stopped by the technician.' })) === 'incomplete', 'a run the technician stopped was given a verdict');
  const sw = B.burnInResults(record({ gpu: { ...ok.gpu!, software: true, renderer: 'SwiftShader' } })).find((r) => r.part === 'gpu');
  must(sw?.level === 'skipped' && /software/.test(sw.message), 'software graphics were counted as a tested card');
  must(B.burnInResults(record({ hardwareErrors: { corrected: 2, fatal: 0, lines: [] } })).some((r) => r.part === 'hw' && r.level === 'attention'), 'corrected hardware errors not reported');
  must(B.burnInResults(record({ samples: [sample(5, [])] })).some((r) => r.part === 'temps' && r.level === 'skipped'), 'a run with no temperature readings does not say so');
  must(/slowed itself/.test(B.burnInResults(ok).find((r) => r.part === 'cpu')!.message), 'throttling not reported');

  const shop = { name: 'Corner Computer Repair', phone: '555-0142', email: 'bench@corner.example' };
  const html = B.certificateHtml({ record: ok, shop, machine: { maker: 'Dell', model: 'OptiPlex 7090', serial: 'ABC1234' }, specs: [{ label: 'Processor', value: 'Intel Core i7-11700' }, { label: 'Memory', value: '16 GB' }], job: { number: 42, customer: 'Ann <Example>' }, technician: 'Sam' });
  for (const want of ['Corner Computer Repair', '555-0142', 'bench@corner.example', 'Burn-in test certificate', 'Dell OptiPlex 7090', 'ABC1234', 'Intel Core i7-11700', '16 GB', 'PASSED', '42, Ann &lt;Example&gt;', 'Processor', 'Graphics', 'Memory', 'Samsung SSD 980', 'processor 95 °C', 'Tested by: Sam', 'Made with MendKit 9.9', 'CPU Package', 'highest 84 °C']) must(html.includes(want), `the certificate is missing "${want}"`);
  must(!html.includes('Ann <Example>'), 'the certificate does not escape text');
  const bare = B.certificateHtml({ record: record({ ended: 'heat', endReason: 'Too hot.' }), shop: { name: '', phone: '', email: '' }, machine: { maker: '', model: '', serial: '' }, specs: [] });
  must(bare.includes('FAILED') && !bare.includes('class="shop"') && !/Hadlock|Corner Computer/i.test(bare), 'a certificate with no shop set must have no shop heading');
  const tested = B.certificateHtml({ record: record({ machine: { maker: 'Lenovo', model: 'ThinkPad T14', serial: 'PF1' } }), shop, machine: { maker: 'Lenovo', model: 'ThinkPad T14', serial: 'PF1' }, specs: [] });
  must(tested.includes('Lenovo ThinkPad T14') && tested.includes('PF1'), 'the certificate does not describe the tested computer');
  const sum = burnInSummary(ok, '/x/a_burn-in.log');
  must(sum.overall === 'good' && sum.steps[0].command === 'burnin-verdict' && sum.steps.some((s) => s.command === 'burnin-gpu'), 'the burn-in summary for Reports and the job report is wrong');
  console.log('burn-in: plan, limits, auto-stop on heat, battery and macOS pressure, sensor output from all three systems, results, verdicts and certificate OK');
}

/** A fake sampler whose processor heats up 6 °C a reading: the run must stop itself for heat. */
async function burnInRun(tmp: string): Promise<void> {
  let t = 60;
  const sampler = { sample: async (s: number) => sample(s, [['CPU Package', (t += 6)]]), note: () => '', feedPowermetrics: () => undefined, stop: () => undefined };
  const marker = path.join(tmp, 'running.json');
  const lives: unknown[] = [];
  const b = new BurnIn(B.cleanOptions({ parts: ['cpu'], minutes: 2, limits: { cpu: 80 } }), { sampler, disks: [], volumes: [], version: 't', privileged: false, sampleSeconds: 0.25, onLive: (l) => lives.push(l), markerFile: marker });
  const t0 = Date.now();
  const r = await b.run();
  must(r.ended === 'heat' && /reached (8\d|9\d) °C/.test(r.endReason) && Date.now() - t0 < 20000, `the burn-in did not stop itself for heat: ${r.ended} ${r.endReason}`);
  must(r.cpu && r.cpu.units > 0 && r.cpu.errors === 0, `the processor load did not run or gave errors: ${JSON.stringify(r.cpu)}`);
  must(B.verdict(r) === 'fail' && !fs.existsSync(marker) && lives.length > 0, 'stopping for heat must fail the burn-in, remove the marker and show the live view');
  // The reference answer the threads check against is the same every time.
  const unit = new Function(`return (${CPU_UNIT})`)();
  const buf = Buffer.alloc(65536);
  for (let k = 0; k < buf.length; k++) buf[k] = (k * 31 + 7) & 255;
  must(unit(require('crypto'), buf) === unit(require('crypto'), buf), 'the processor check is not repeatable');

  // The technician's Stop ends it as "not finished".
  const cool = { ...sampler, sample: async (s: number) => sample(s, [['CPU Package', 50]]) };
  const b2 = new BurnIn(B.cleanOptions({ parts: ['cpu'], minutes: 2 }), { sampler: cool, disks: [], volumes: [], version: 't', privileged: false, sampleSeconds: 0.25 });
  setTimeout(() => b2.stop(), 800);
  const r2 = await b2.run();
  must(r2.ended === 'stopped' && B.verdict(r2) === 'incomplete', `Stop did not end the run as not finished: ${r2.ended}`);

  // Review: the temperature program closes part-way (readings stop coming): the run stops itself, not finished.
  let n = 0;
  const fading = { ...sampler, sample: async (s: number) => (++n <= 3 ? sample(s, [['CPU Package', 55]]) : sample(s, [])) };
  const bLost = new BurnIn(B.cleanOptions({ parts: ['cpu'], minutes: 2 }), { sampler: fading, disks: [], volumes: [], version: 't', privileged: false, sampleSeconds: 0.25 });
  const tl = Date.now();
  const rLost = await bLost.run();
  must(rLost.ended === 'sensors' && /could no longer be read/.test(rLost.endReason) && Date.now() - tl < 20000 && B.verdict(rLost) === 'incomplete', `a burn-in whose temperatures stopped being readable went on: ${rLost.ended} ${rLost.endReason}`);

  // Drives: an image read across its whole size, and a write test that leaves nothing behind.
  const img = path.join(tmp, 'disk.img');
  fs.writeFileSync(img, Buffer.alloc(24 * 1048576, 1));
  const wdir = path.join(tmp, 'write');
  fs.mkdirSync(wdir);
  fs.writeFileSync(path.join(wdir, 'customer file.txt'), 'keep me');
  const b3 = new BurnIn(B.cleanOptions({ parts: ['drives'], minutes: 0.5, readDisks: ['img'], writeDirs: [wdir], writeMb: 64 }), { sampler: cool, disks: [{ id: 'img', name: 'Image', device: img, bytes: 24 * 1048576, system: false, readable: true }], volumes: [{ dir: wdir, name: 'Test folder', freeBytes: 100 * 1024 ** 3, totalBytes: 200 * 1024 ** 3, system: false }], version: 't', privileged: false, node: process.execPath, sampleSeconds: 0.5 });
  setTimeout(() => b3.stop(), 4000);
  const r3 = await b3.run();
  const rd = r3.drives.find((d) => d.mode === 'read');
  const wr = r3.drives.find((d) => d.mode === 'write');
  must(rd && rd.reads > 0 && rd.errors === 0 && !rd.skipped, `the drive read did not run: ${JSON.stringify(rd)}`);
  must(wr && wr.mb > 0 && wr.errors === 0 && wr.mismatches === 0 && !wr.skipped, `the write test did not run: ${JSON.stringify(wr)}`);
  must(wr!.mb <= 2 * 64 && wr!.reads >= 64, `the write test must write its file twice at most (to spare SSDs) and keep reading it back: ${wr!.mb} MB written, ${wr!.reads} reads`);
  must(fs.readdirSync(wdir).join() === 'customer file.txt' && fs.readFileSync(path.join(wdir, 'customer file.txt'), 'utf8') === 'keep me', `the write test left files behind or touched others: ${fs.readdirSync(wdir).join()}`);
  // The helper opens drives read-only: never for writing.
  must(!/open\(t\.device, '(w|r\+|a)/.test(DRIVE_HELPER) && /open\(t\.device, 'r'\)/.test(DRIVE_HELPER) && /open\(file, 'wx\+'\)/.test(DRIVE_HELPER), 'the drive helper must open drives read-only and create its test file only if it is not there');
  // A drive that cannot be opened is reported, not counted as failed.
  const child = startHelper({ targets: [{ id: 'gone', mode: 'read', device: path.join(tmp, 'no-such-disk'), bytes: 1048576 }], endAt: Date.now() + 5000, privileged: false, node: process.execPath });
  let out = '';
  child.stdout?.on('data', (d) => (out += d));
  await new Promise((r) => child.on('exit', r));
  must(/"type":"skipped","id":"gone","why":"ENOENT"/.test(out), `a missing drive was not reported: ${out}`);

  // A run cut short: MendKit closed (not finished), or the computer restarted (fails), with its leftovers removed.
  const left = path.join(wdir, 'MendKit burn-in test abc123');
  fs.mkdirSync(left);
  fs.writeFileSync(path.join(left, 'test.tmp'), 'x');
  const opts = B.cleanOptions({ parts: ['cpu', 'drives'], minutes: 60, writeDirs: [wdir] });
  const logs = path.join(tmp, 'logs');
  // A USB stick's MendKit visits many computers: a marker from another computer is left alone, files and all.
  const here = computerKey();
  const other = computerKey('another computer|/home/someone');
  must(isComputerKey(here) && isComputerKey(other) && here !== other && computerKey() === here && markerName(here) !== markerName(other), 'computer keys are not stable, distinct 32-character keys');
  // Review: the maker, model and serial saved by a portable MendKit on the last customer's computer are not this one's.
  const savedHere = JSON.stringify({ maker: 'Dell Inc.', model: 'Latitude 5420', serial: 'ABC1234', computer: here });
  must(savedMachineFor(savedHere, here)?.serial === 'ABC1234', 'this computer\'s saved details were not used');
  must(savedMachineFor(savedHere, other) === null && savedMachineFor(JSON.stringify({ maker: 'HP', model: 'x', serial: 'OLD' }), here) === null && savedMachineFor('not json', here) === null, 'another computer\'s model and serial (or a file without its key) were taken for this computer');
  const extrasSrc = fs.readFileSync(path.join(path.dirname(path.dirname(__dirname)), 'src', 'main', 'extras.ts'), 'utf8');
  must(/savedMachineFor\(fs\.readFileSync\(machineFile/.test(extrasSrc) && /fs\.rmSync\(machineFile/.test(extrasSrc) && /computer: computerKey\(\) \}\)\)/.test(extrasSrc), 'machine.json must be saved with this computer\'s key and another computer\'s removed at start');
  fs.writeFileSync(marker, JSON.stringify({ startedAt: new Date(Date.now() - os.uptime() * 1000 - 3600000).toISOString(), pid: 1, options: opts, version: 't', computer: other }));
  must((await recoverInterrupted(marker, logs, here)) === null && fs.existsSync(marker) && fs.existsSync(path.join(left, 'test.tmp')), 'another computer\'s burn-in marker was acted on here');
  fs.writeFileSync(marker, JSON.stringify({ startedAt: new Date(Date.now() - 5000).toISOString(), pid: 1, options: opts, version: 't', computer: here }));
  const s1 = await recoverInterrupted(marker, logs);
  must(s1 && s1.overall === 'attention' && /MendKit closed/.test(s1.steps[0].friendly.message) && !fs.existsSync(marker) && !fs.existsSync(left) && fs.existsSync(path.join(wdir, 'customer file.txt')), 'a burn-in cut short by MendKit closing was not reported, or its test file was not removed');
  fs.writeFileSync(marker, JSON.stringify({ startedAt: new Date(Date.now() - os.uptime() * 1000 - 3600000).toISOString(), pid: 1, options: opts, version: 't', computer: here }));
  const s2 = await recoverInterrupted(marker, logs);
  must(s2 && s2.overall === 'problem' && s2.steps.some((x) => /restarted/.test(x.friendly.title)), 'a restart during a burn-in did not fail it');
  must(await recoverInterrupted(marker, logs) === null, 'a burn-in was reported twice');
  must(r.computer === here, 'a burn-in record does not name the computer it ran on');
  const saved = saveBurnIn(logs, r);
  // "Last burn-in" is this computer's, even when a newer one from another computer is in the same logs folder.
  const foreign = { ...r, computer: other, startedAt: new Date(Date.now() + 60000).toISOString(), machine: { maker: 'Other', model: 'Customer B laptop', serial: 'B1' } };
  saveBurnIn(logs, foreign);
  const latest = latestBurnIn(logs, here);
  must(latest && latest.record.computer === here && latest.record.startedAt !== foreign.startedAt && latestBurnIn(logs, other)?.record.machine?.model === 'Customer B laptop', 'the last burn-in shown is another computer\'s');
  must(fs.existsSync(saved.logFile) && fs.existsSync(saved.logFile.replace(/\.log$/, '.burnin')) && JSON.parse(fs.readFileSync(saved.logFile.replace(/\.log$/, '.json'), 'utf8')).steps.length > 1, 'the burn-in was not saved for Reports and the certificate');
  // The sampler reads this computer without failing, whatever it has.
  const s = await makeSampler().sample(0);
  must(Array.isArray(s.temps), 'the sampler failed');
  console.log(`burn-in run: stopped itself for heat at ${r.endReason.match(/\d+ °C/)?.[0]}, Stop, drive read and write test (nothing left behind), a missing drive, runs cut short by closing or a restart, markers and "last burn-in" kept per computer OK`);
}

// ---------- Graphics load (headless) ----------

function fakeGl(opts: { renderer?: string; pixels?: () => number[]; compileFails?: boolean; onRead?: () => void } = {}) {
  const calls: string[] = [];
  const shaders: { type: number; src: string }[] = [];
  let lost = false;
  const gl: any = {
    VERTEX_SHADER: 35633, FRAGMENT_SHADER: 35632, COMPILE_STATUS: 35713, LINK_STATUS: 35714, ARRAY_BUFFER: 34962, STATIC_DRAW: 35044, FLOAT: 5126, TEXTURE_2D: 3553, RGBA: 6408, UNSIGNED_BYTE: 5121, FRAMEBUFFER: 36160, COLOR_ATTACHMENT0: 36064, TRIANGLES: 4, RENDERER: 7937,
    createShader: (type: number) => ({ type }),
    shaderSource: (s: any, src: string) => shaders.push({ type: s.type, src }),
    compileShader: () => calls.push('compile'),
    getShaderParameter: () => !opts.compileFails,
    getShaderInfoLog: () => 'ERROR: 0:1: syntax error',
    createProgram: () => ({}),
    attachShader: () => calls.push('attach'),
    linkProgram: () => calls.push('link'),
    getProgramParameter: () => true,
    getProgramInfoLog: () => '',
    useProgram: () => calls.push('use'),
    createBuffer: () => ({}), bindBuffer: () => undefined, bufferData: (_t: number, d: Float32Array) => calls.push(`buffer ${d.length}`),
    getAttribLocation: (_p: unknown, n: string) => (calls.push(`attrib ${n}`), 0), enableVertexAttribArray: () => undefined, vertexAttribPointer: () => undefined,
    getUniformLocation: (_p: unknown, n: string) => (calls.push(`uniform ${n}`), { n }),
    createTexture: () => ({}), bindTexture: () => undefined, texImage2D: () => calls.push('texture'), createFramebuffer: () => ({}), bindFramebuffer: () => undefined, framebufferTexture2D: () => calls.push('fbo'),
    viewport: () => undefined, uniform1f: () => undefined, uniform1i: (_l: unknown, v: number) => calls.push(`iter ${v}`), uniform2f: () => undefined,
    drawArrays: () => calls.push('draw'),
    readPixels: (_x: number, _y: number, w: number, h: number, _f: number, _t: number, px: Uint8Array) => {
      calls.push(`read ${w}x${h}`);
      if (w === 1) opts.onRead?.();
      if (w > 1 && opts.pixels) px.set(opts.pixels().slice(0, px.length));
    },
    isContextLost: () => lost,
    getExtension: (n: string) => (n === 'WEBGL_debug_renderer_info' ? { UNMASKED_RENDERER_WEBGL: 37446 } : null),
    getParameter: (p: number) => (p === 37446 ? opts.renderer ?? 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0)' : 'WebGL 2.0'),
  };
  let listener: ((e: { preventDefault: () => void }) => void) | null = null;
  const canvas = { width: 1280, height: 720, getContext: (k: string) => (k === 'webgl2' ? gl : null), addEventListener: (_n: string, f: any) => (listener = f), loseContext: () => ((lost = true), listener?.({ preventDefault: () => undefined })) };
  return { gl, canvas, calls, shaders };
}

function gpuTests(root: string): void {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const G = require(path.join(root, 'renderer', 'gpuload.js'));
  must(G.VERT.startsWith('#version 300 es') && G.FRAG.startsWith('#version 300 es') && /precision highp float/.test(G.FRAG), 'the shaders must be WebGL 2 (GLSL ES 3.00) with high precision');
  for (const u of ['uTime', 'uIter', 'uRes']) must(new RegExp(`uniform \\w+ ${u};`).test(G.FRAG), `the fragment shader does not declare ${u}`);
  must(/for \(int i = 0; i < \d+; i\+\+\)/.test(G.FRAG) && /if \(i >= uIter\) break;/.test(G.FRAG), 'the shader loop must have a constant bound (GLSL ES) and stop at uIter');
  // Set-up: two shaders compiled, linked, a full-screen pair of triangles, the uniforms, the check-picture framebuffer.
  let now = 0;
  // A fast card: each frame takes 5 ms between the draw and the read-back.
  const f = fakeGl({ pixels: () => Array(64 * 64 * 4).fill(100), onRead: () => (now += 5) });
  const load = G.create(f.canvas, { now: () => now, iterations: 64 });
  must(f.shaders.length === 2 && f.shaders[0].type === 35633 && f.shaders[1].type === 35632 && f.shaders[1].src === G.FRAG, 'the shaders were not compiled as vertex then fragment');
  for (const c of ['link', 'use', 'buffer 12', 'attrib aPos', 'uniform uTime', 'uniform uIter', 'uniform uRes', 'texture', 'fbo']) must(f.calls.includes(c), `graphics set-up did not ${c}`);
  // Frames: each one is timed by reading a pixel back; the work per frame steers to about 25 ms.
  for (let i = 0; i < 6; i++) load.frame();
  must(f.calls.filter((c) => c === 'read 1x1').length === 6 && f.calls.filter((c) => c === 'read 64x64').length === 1, 'frames are not timed by a read-back, or the check picture was not drawn once');
  must(load.state.iterations > 64, `a fast card was not given more work: ${load.state.iterations}`);
  must(G.nextIterations(1000, 100) === 800 && G.nextIterations(1000, 25) === 1000 && G.nextIterations(8192, 1) === 8192 && G.nextIterations(16, 999) === 16, 'the work per frame is not steered in small, bounded steps');
  // The check picture drawn again later: the same picture passes, a different one is an error.
  now += 6000;
  load.frame();
  must(load.stats().mismatches === 0 && load.stats().checks === 2, 'the same check picture was counted as an error');
  const g2 = fakeGl({ pixels: (() => { let k = 0; return () => Array(64 * 64 * 4).fill((k++ % 2) * 200); })() });
  let t2 = 0;
  const bad = G.create(g2.canvas, { now: () => t2 });
  bad.frame();
  t2 += 6000;
  bad.frame();
  must(bad.stats().mismatches === 1, 'a check picture that came out different was not counted');
  must(!G.picturesDiffer([10, 20, 30, 255], [11, 21, 29, 255]) && G.picturesDiffer([10, 20, 30, 255], [90, 20, 30, 255]), 'tiny rounding differences must be allowed, real differences not');
  g2.canvas.loseContext();
  must(bad.stats().contextLost === 1 && bad.frame() === false, 'a lost graphics context was not noticed');
  // Software rendering is recognised, and a failed compile says why.
  must(G.create(fakeGl({ renderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)' }).canvas).stats().software && G.isSoftware('llvmpipe (LLVM 15.0.7, 256 bits)') && !G.isSoftware('Apple M2 Pro'), 'software rendering not recognised');
  let why = '';
  try {
    G.create(fakeGl({ compileFails: true }).canvas);
  } catch (e) {
    why = (e as Error).message;
  }
  must(/could not compile the test shader: ERROR/.test(why), `a shader that does not compile gave: ${why}`);
  const none = G.runInWindow({ getContext: () => null });
  must(/WebGL 2 is not available/.test(none.stats().error) && none.stats().frames === 0, 'no WebGL 2 must be reported in plain words');
  const st = G.frameStats([10, 10, 10, 10, 10, 10, 10, 10, 10, 80, 1500]);
  must(st.frames === 11 && st.p50 === 10 && st.spikes === 2 && st.stalls === 1 && st.max === 1500, `frame statistics wrong: ${JSON.stringify(st)}`);
  console.log('graphics load (headless): WebGL 2 shaders, set-up, timed frames, work steered to 25 ms, check pictures, lost context, software rendering OK');
}

// ---------- Memory test ----------

const EVT = (id: number, at: string, msg: string, provider = M.MEMDIAG_PROVIDER) => `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System><Provider Name='${provider}' Guid='{5F92BC59-248F-4111-86A9-E393E12C6139}'/><EventID>${id}</EventID><Version>0</Version><Level>4</Level><Task>0</Task><Opcode>0</Opcode><Keywords>0x8000000000000000</Keywords><TimeCreated SystemTime='${at}'/><EventRecordID>9871</EventRecordID><Correlation/><Execution ProcessID='1032' ThreadID='4021'/><Channel>System</Channel><Computer>DESKTOP-7Q2</Computer><Security UserID='S-1-5-18'/></System><EventData><Data Name='TestType'>1</Data></EventData><RenderingInfo Culture='en-US'><Message>${msg}</Message><Level>Information</Level><Provider>Microsoft-Windows-MemoryDiagnostics-Results</Provider></RenderingInfo></Event>`;

function memTests(): void {
  const xml = [EVT(1201, '2026-12-09T15:04:11.1234567Z', 'The Windows Memory Diagnostic tested the computer&apos;s memory and detected no errors'), EVT(7036, '2026-12-09T15:05:00Z', 'other', 'Service Control Manager'), EVT(1102, '2026-11-01T09:00:00Z', 'The Windows Memory Diagnostic tested the computer&apos;s memory and detected hardware errors.')].join('\r\n');
  const ev = M.parseMemdiagEvents(xml);
  must(ev.length === 2 && ev[0].id === 1201 && ev[0].errors === false && ev[1].errors === true && ev[0].message.includes("computer's memory"), `memory test events read wrongly: ${JSON.stringify(ev)}`);
  must(M.memdiagResult(ev).level === 'good' && /found no errors/.test(M.memdiagResult(ev).message), 'no errors not reported');
  must(M.memdiagResult([ev[1]]).level === 'problem' && /Memtest86\+/.test(M.memdiagResult([ev[1]]).message), 'errors not reported with what to do');
  must(M.memdiagResult(ev, '2026-12-10T08:00:00Z').title === 'Waiting for the restart', 'an older result was shown for a test not run yet');
  must(M.memdiagResult([], null).title === 'No result yet', 'an empty event log is fine and must say so');
  must(M.parseMemdiagEvents('<Event><System><Provider Name=\'Microsoft-Windows-MemoryDiagnostics-Results\'/><EventID>1101</EventID><TimeCreated SystemTime=\'2020-01-01T00:00:00Z\'/></System></Event>')[0]?.errors === false, 'the older Windows event id 1101 not read');
  must(M.parseMemdiagEvents('').length === 0 && M.parseMemdiagEvents('garbage <Event>').length === 0, 'no events must give an empty list');

  const bs = (s: string) => `${s}\b\b\b\b\b\b\b\b\b\b\b           \b\b\b\b\b\b\b\b\b\b\b`;
  const tests = ['Stuck Address', 'Random Value', 'Compare XOR', 'Compare SUB', 'Compare MUL', 'Compare DIV', 'Compare OR', 'Compare AND', 'Sequential Increment', 'Solid Bits', 'Block Sequential', 'Checkerboard', 'Bit Spread', 'Bit Flip', 'Walking Ones', 'Walking Zeroes', '8-bit Writes', '16-bit Writes'];
  const clean = `memtester version 4.6.0 (64-bit)\nCopyright (C) 2001-2020 Charles Cazabon.\nLicensed under the GNU General Public License version 2 (only).\n\npagesize is 4096\npagesizemask is 0xfffffffffffff000\nwant 2048MB (2147483648 bytes)\ngot  2048MB (2147483648 bytes), trying mlock ...locked.\nLoop 1/1:\n${tests.map((t) => `  ${t.padEnd(20)}: ${bs('testing  12')}ok`).join('\n')}\n\nDone.\n`;
  const p = M.parseMemtester(clean);
  must(p.tests.length === 18 && p.tests.every((x) => x.ok) && p.locked === true && p.done && p.gotMb === 2048, `memtester output read wrongly: ${JSON.stringify(p)}`);
  must(M.memtesterResult(p).level === 'good' && /2\.0 GB/.test(M.memtesterResult(p).message), 'a clean memtester run not reported as good');
  const failed = clean.replace(`  ${'Compare XOR'.padEnd(20)}: ${bs('testing  12')}ok`, `  ${'Compare XOR'.padEnd(20)}: FAILURE: 0x5555555555555555 != 0x5555555555555554 at offset 0x01a2b3c0.`);
  const pf = M.parseMemtester(failed);
  must(pf.failures.length === 1 && pf.tests.find((x) => x.name === 'Compare XOR')?.ok === false && M.memtesterResult(pf).level === 'problem' && /Compare XOR/.test(M.memtesterResult(pf).message), `a memtester failure was not reported: ${JSON.stringify(pf.failures)}`);
  const unlocked = clean.replace('trying mlock ...locked.', 'trying mlock ...insufficient permission.\nTrying again, unlocked:\nwant 2048MB (2147483648 bytes)\ngot  2048MB (2147483648 bytes)\nContinuing with unlocked memory; testing will be slower and less reliable.');
  must(M.parseMemtester(unlocked).locked === false && M.memtesterResult(M.parseMemtester(unlocked)).level === 'attention', 'unlocked memory not noted');
  must(M.memtesterResult(M.parseMemtester(clean.replace('Done.', ''))).level === 'attention', 'an unfinished memtester run counted as passed');
  must(M.requestedOn({ at: '2026-12-10T08:00:00Z', computer: 'a'.repeat(32) }, 'a'.repeat(32)) === '2026-12-10T08:00:00Z' && M.requestedOn({ at: '2026-12-10T08:00:00Z', computer: 'b'.repeat(32) }, 'a'.repeat(32)) === null && M.requestedOn({ at: '2026-12-10T08:00:00Z' }, 'a'.repeat(32)) === null, 'a memory test asked for on another computer was taken as asked for here');
  must(M.memtesterCommand(2048).args.join(' ') === '2048M 1' && M.memtesterCommand(2048).admin && M.memtesterCommand(10).args[0] === '64M', 'memtester command wrong');
  must(M.appleDiagnosticsSteps(true).some((s) => /Command \(⌘\) and D/.test(s)) && M.appleDiagnosticsSteps(false).some((s) => /hold the D key/.test(s)) && M.APPLE_MEMORY_CODES.some((c) => c.code === 'PPM001'), 'Apple Diagnostics steps wrong');
  console.log('memory test: Windows event XML (both event ids, waiting for the restart, none), memtester output (clean, failure, unlocked, unfinished), Apple Diagnostics OK');
}

// ---------- Job queue ----------

const walkKeys = (x: unknown, out: string[] = []): string[] => {
  if (Array.isArray(x)) x.forEach((v) => walkKeys(v, out));
  else if (x && typeof x === 'object') for (const [k, v] of Object.entries(x)) out.push(k), walkKeys(v, out);
  return out;
};
const PW_KEY = /pass(word|code|wd)?|\bpin\b|secret|credential|token/i;

function runWorker(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(root, 'dist', 'scripts', 'benchshop-queue-worker.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.on('exit', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(`queue worker ${args[1]} failed: ${err}`))));
  });
}

async function queueTests(root: string, tmp: string): Promise<void> {
  const folder = path.join(tmp, 'Shared');
  fs.mkdirSync(folder);
  const a = new Q.JobQueue(folder, 'FRONT-DESK');
  const b = new Q.JobQueue(path.join(folder, 'MendKit Jobs'), 'BENCH-2');
  must(a.root === b.root && a.root.endsWith('MendKit Jobs'), 'choosing the folder or its "MendKit Jobs" folder must be the same queue');

  // No password fields, ever: unknown fields are dropped, and password-like text is refused.
  const sneaky = Q.cleanJob({ customer: { name: 'Ann', password: 'x' }, password: 'hunter2', computer: { pin: '1234' }, notes: [{ text: 'ok', secret: 'y' }] });
  must(!walkKeys(sneaky).some((k) => PW_KEY.test(k)), `a password field got into a job: ${walkKeys(sneaky).filter((k) => PW_KEY.test(k))}`);
  must(!walkKeys(Q.cleanJob({})).some((k) => PW_KEY.test(k)), 'the job format has a password field');
  for (const text of ['Password: hunter2', 'pin is 4321', 'login = ann2024']) {
    let threw = '';
    try {
      await a.create({ customer: { name: 'Ann', phone: '', email: '' }, problem: text }, 'Sam');
    } catch (e) {
      threw = (e as Error).message;
    }
    must(/does not keep passwords/.test(threw), `"${text}" was not refused`);
  }

  // Create, numbers, and the file on disk.
  const j1 = await a.create({ customer: { name: 'Ann Example', phone: '555-0101', email: 'ann@example.com' }, computer: { ...Q.emptyComputer(), description: 'HP laptop' }, problem: 'Slow' }, 'Sam');
  const j2 = await b.create({ customer: { name: 'Bob Sample', phone: '', email: '' }, problem: 'No sound' }, 'Lee');
  must(j1.number === 1 && j2.number === 2 && j1.status === 'checked-in' && j1.history.length === 1, `numbers or status wrong: ${j1.number}, ${j2.number}`);
  const onDisk = JSON.parse(fs.readFileSync(path.join(a.jobsDir, `${j1.id}.json`), 'utf8'));
  must(!walkKeys(onDisk).some((k) => PW_KEY.test(k)) && onDisk.customer.name === 'Ann Example', 'the saved job file is wrong or holds a password field');

  // Two computers edit the same job: lists merge, different fields merge, the same field is a conflict.
  const baseA = a.read(j1.id)!;
  const baseB = b.read(j1.id)!;
  const mineA = Q.cleanJob(baseA);
  mineA.notes.push({ id: crypto.randomUUID(), at: new Date().toISOString(), by: 'Sam', text: 'Ran a scan' });
  mineA.status = 'diagnosing';
  mineA.customer.phone = '555-0199';
  const ra = await a.save(baseA, mineA, 'Sam');
  must(!ra.merged && !ra.conflicts.length && ra.job.rev === 2 && ra.job.history.some((h) => h.text === 'Status: Diagnosing'), 'a plain save failed');
  const mineB = Q.cleanJob(baseB);
  mineB.notes.push({ id: crypto.randomUUID(), at: new Date().toISOString(), by: 'Lee', text: 'Ordered a fan' });
  mineB.parts.push({ id: crypto.randomUUID(), at: new Date().toISOString(), by: 'Lee', text: 'Fan', price: Q.parsePrice('$12.50'), edited: new Date().toISOString() });
  mineB.problem = 'Slow and noisy';
  const rb = await b.save(baseB, mineB, 'Lee');
  must(rb.merged && !rb.conflicts.length && rb.job.notes.length === 2 && rb.job.parts[0].price === 1250 && rb.job.status === 'diagnosing' && rb.job.customer.phone === '555-0199' && rb.job.problem === 'Slow and noisy', `two computers' edits were not merged: ${JSON.stringify({ merged: rb.merged, notes: rb.job.notes.length, status: rb.job.status, phone: rb.job.customer.phone })}`);
  // Both change the phone from the same starting point: asked, nothing written until chosen.
  const base2 = a.read(j1.id)!;
  const x = Q.cleanJob(base2);
  x.customer.phone = '555-1111';
  await a.save(base2, x, 'Sam');
  const y = Q.cleanJob(base2);
  y.customer.phone = '555-2222';
  y.notes.push({ id: crypto.randomUUID(), at: new Date().toISOString(), by: 'Lee', text: 'Called the customer' });
  const before = fs.readFileSync(path.join(a.jobsDir, `${j1.id}.json`), 'utf8');
  const rc = await b.save(base2, y, 'Lee');
  must(rc.conflicts.length === 1 && rc.conflicts[0].field === 'customer.phone' && rc.conflicts[0].theirs === '555-1111' && fs.readFileSync(path.join(a.jobsDir, `${j1.id}.json`), 'utf8') === before, 'a field both changed was not asked about, or was written anyway');
  const rr = await b.save(base2, y, 'Lee', { 'customer.phone': 'mine' });
  must(!rr.conflicts.length && rr.job.customer.phone === '555-2222' && rr.job.notes.some((n) => n.text === 'Called the customer') && rr.job.notes.length === 3, 'choosing "mine" did not save, or lost notes');
  // A removed part stays removed when an older copy is merged in.
  const base3 = a.read(j1.id)!;
  const z = Q.cleanJob(base3);
  z.parts = [];
  const rz = await a.save(base3, z, 'Sam');
  must(rz.job.parts.length === 0 && rz.job.removed.length === 1, 'removing a part did not record it');
  const old = Q.cleanJob(base3);
  old.notes.push({ id: crypto.randomUUID(), at: new Date().toISOString(), by: 'Lee', text: 'late note' });
  const ro = await b.save(base3, old, 'Lee');
  must(ro.job.parts.length === 0 && ro.job.notes.some((n) => n.text === 'late note'), 'a merge brought back a removed part');

  // Locks: one holder at a time; a lock left by a computer that stopped is broken after a while.
  const order: string[] = [];
  await Promise.all([a.withLock(j2.id, () => order.push('a1', 'a2')), b.withLock(j2.id, () => order.push('b1', 'b2'))]);
  must(/^(a1,a2,b1,b2|b1,b2,a1,a2)$/.test(order.join()), `two holders of the same lock: ${order}`);
  const lockFile = path.join(a.root, '.locks', `${j2.id}.lock`);
  fs.writeFileSync(lockFile, '{"machine":"GONE"}');
  const fast = new Q.JobQueue(folder, 'FAST', { lockStaleMs: 300, lockWaitMs: 3000 });
  const t0 = Date.now();
  await fast.withLock(j2.id, () => undefined);
  must(Date.now() - t0 >= 250 && !fs.existsSync(lockFile), 'a stale lock was not broken, or was broken too soon');
  fs.writeFileSync(lockFile, '{"machine":"BUSY"}');
  const impatient = new Q.JobQueue(folder, 'X', { lockStaleMs: 60000, lockWaitMs: 300 });
  let waitMsg = '';
  await impatient.withLock(j2.id, () => undefined).catch((e) => (waitMsg = e.message));
  must(/Another MendKit is saving this job/.test(waitMsg), 'a held lock was not waited for');
  fs.rmSync(lockFile);

  // A file cut short: the last good copy is put back. With no good copy, it is moved aside, never deleted.
  const file1 = path.join(a.jobsDir, `${j1.id}.json`);
  const good = a.read(j1.id)!;
  fs.writeFileSync(file1, fs.readFileSync(file1, 'utf8').slice(0, 200));
  const probs: string[] = [];
  const back = a.read(j1.id, probs);
  must(back && back.id === j1.id && probs.length === 1 && /cut short/.test(probs[0]) && JSON.parse(fs.readFileSync(file1, 'utf8')).id === j1.id, `a cut-short job file was not recovered: ${probs}`);
  must(back!.rev === good.rev - 1, 'the recovered copy is not the version before the last save');
  const j3 = await a.create({ customer: { name: 'Cut Short', phone: '', email: '' } }, 'Sam');
  fs.writeFileSync(path.join(a.jobsDir, `${j3.id}.json`), '{"format":1,"id":"');
  const l1 = await a.list();
  must(!l1.jobs.some((j) => j.id === j3.id) && l1.problems.some((p) => /moved to/.test(p)) && fs.readdirSync(path.join(a.root, 'damaged')).length === 1, 'a damaged job with no earlier copy was not moved aside and reported');
  // A sync program's conflicted copy is merged in and moved aside; MendKit's own stale temporary files go.
  const cur = a.read(j2.id)!;
  const copy = Q.cleanJob(cur);
  copy.notes.push({ id: crypto.randomUUID(), at: new Date().toISOString(), by: 'Lee', text: 'From the other laptop' });
  copy.fieldTimes.status = new Date(Date.now() + 1000).toISOString();
  copy.status = 'waiting-parts';
  fs.writeFileSync(path.join(a.jobsDir, `${j2.id} (BENCH-2's conflicted copy 2026-12-10).json`), JSON.stringify(copy));
  const stale = path.join(a.jobsDir, '.~mk-old.json-abc.tmp');
  fs.writeFileSync(stale, 'half');
  fs.utimesSync(stale, new Date(Date.now() - 3600000), new Date(Date.now() - 3600000));
  const l2 = await a.list();
  const m2 = l2.jobs.find((j) => j.id === j2.id)!;
  must(m2.status === 'waiting-parts' && m2.notes.some((n) => n.text === 'From the other laptop') && l2.problems.some((p) => /sync program/.test(p)) && fs.readdirSync(path.join(a.root, 'merged-copies')).length === 1, 'a sync program\'s copy was not merged');
  must(!fs.existsSync(stale) && !fs.readdirSync(a.jobsDir).some((n) => /conflicted/.test(n)), 'leftovers were not tidied');

  // Two real processes at once: notes from both kept, fields from both kept, nothing broken.
  const shared = await a.create({ customer: { name: 'Busy Job', phone: '1', email: '' }, problem: 'start' }, 'Sam');
  const [o1, o2] = await Promise.all([runWorker(root, [folder, 'PROC-A', 'notes', shared.id, '12', 'phone', '555-7777']), runWorker(root, [folder, 'PROC-B', 'notes', shared.id, '12', 'problem', 'Fixed fan'])]);
  const fin = a.read(shared.id)!;
  must(fin.notes.length === 24 && fin.notes.filter((n) => n.by === 'PROC-A').length === 12 && fin.customer.phone === '555-7777' && fin.problem === 'Fixed fan' && fin.rev === 25, `two processes lost edits: ${fin.notes.length} notes, rev ${fin.rev}, ${o1} ${o2}`);
  must(JSON.parse(o1).merged + JSON.parse(o2).merged >= 12, 'the two processes never had to merge');
  must(!fs.readdirSync(path.join(a.root, '.locks')).length && !fs.readdirSync(a.jobsDir).some((n) => n.endsWith('.tmp')), 'locks or temporary files left behind');
  const [c1, c2] = await Promise.all([runWorker(root, [folder, 'PROC-A', 'create', '10']), runWorker(root, [folder, 'PROC-B', 'create', '10'])]);
  const nums = [...JSON.parse(c1).numbers, ...JSON.parse(c2).numbers].sort((p: number, q: number) => p - q);
  must(new Set(nums).size === 20 && nums[19] - nums[0] === 19, `two computers got the same job number: ${nums}`);

  // A technician's USB stick: one MendKit, its check-ins from two customers' computers. A job counts as on this
  // computer only by the computer's own key, never because its check-in happens to be on the stick.
  const pcA = computerKey('MACHINEGUID-A|c:\\users\\ann');
  const pcB = computerKey('MACHINEGUID-B|c:\\users\\bob');
  const ciA = crypto.randomUUID();
  const ciB = crypto.randomUUID();
  const onStick = [ciA, ciB];
  const jA = Q.cleanJob({ ...(await a.create({ customer: { name: 'Customer A', phone: '', email: '' } }, 'Sam')), computer: { checkinId: ciA, computerId: pcA, hostname: 'DESKTOP-1' } });
  const jB = Q.cleanJob({ ...(await a.create({ customer: { name: 'Customer B', phone: '', email: '' } }, 'Sam')), computer: { checkinId: ciB, computerId: pcB, hostname: 'DESKTOP-1' } });
  must(jA.computer.computerId === pcA && Q.cleanJob({ computer: { computerId: 'MACHINEGUID-A' } }).computer.computerId === '', 'the computer key is not kept, or a raw id was accepted');
  must(Q.linkedHere(jA, pcA, onStick) && !Q.linkedHere(jA, pcB, onStick) && !Q.linkedHere(jB, pcA, onStick) && !Q.linkedHere(jA, pcA, [ciB]), 'a job showed as linked to the wrong computer');
  must(Q.jobForComputer([jA, jB], pcB, onStick)?.customer.name === 'Customer B' && Q.jobForComputer([jA, jB], pcA, onStick)?.customer.name === 'Customer A' && Q.jobForComputer([jA, jB], computerKey('third|x'), onStick) === null, 'one customer\'s job was found on another customer\'s computer');
  must(Q.jobForComputer([{ ...jB, status: 'picked-up' as const }], pcB, onStick) === null, 'a picked-up job is still linked');
  // Relinking to another computer is recorded in the job's history.
  const baseL = a.read(jA.id)!;
  const relink = Q.cleanJob(baseL);
  relink.computer = { ...relink.computer, checkinId: ciA, computerId: pcA };
  const rl = await a.save(baseL, relink, 'Sam');
  must(rl.job.computer.computerId === pcA && rl.job.history.some((h) => /Linked to the computer/.test(h.text)), 'linking a job to a computer is not saved or not in its history');

  // Search, filter, the spreadsheet.
  const { jobs } = await a.list();
  must(Q.filterJobs(jobs, { text: 'ann' }).length === 1 && Q.filterJobs(jobs, { text: '5550101' }).length === 0 && Q.filterJobs(jobs, { text: '555-2222' }).length === 1, 'search by customer or phone wrong');
  must(Q.filterJobs(jobs, { status: 'waiting-parts' }).length === 1 && Q.filterJobs(jobs, { status: 'open' }).length === jobs.length, 'filter by status wrong');
  // The date boxes give local dates.
  const d0 = new Date();
  const today = `${d0.getFullYear()}-${String(d0.getMonth() + 1).padStart(2, '0')}-${String(d0.getDate()).padStart(2, '0')}`;
  must(Q.filterJobs(jobs, { from: today, to: today }).length === jobs.length && Q.filterJobs(jobs, { to: '2000-01-01' }).length === 0, 'filter by date wrong');
  must(Q.filterJobs(jobs, {})[0].number > Q.filterJobs(jobs, {})[1].number, 'newest job is not first');
  const csv = Q.jobsCsv([Q.cleanJob({ ...jobs[0], customer: { name: '=HYPERLINK("http://x")', phone: '', email: '' } })]);
  must(csv.startsWith('﻿Job,Status,Customer') && csv.includes(`"'=HYPERLINK(""http://x"")"`), 'the spreadsheet does not neutralise formulas');
  for (const [t, want] of [['mendkit-job:3F2504E0-4F89-41D3-9A0C-0305E82C3301', { id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' }], ['42', { number: 42 }], ['#0042', { number: 42 }], ['Job 7', { number: 7 }], ['hello', null]] as const) must(JSON.stringify(Q.parseJobRef(t)) === JSON.stringify(want), `"${t}" read as ${JSON.stringify(Q.parseJobRef(t))}`);
  must((await a.find({ number: 2 }))[0].id === j2.id && (await a.find({ id: j1.id }))[0].id === j1.id, 'finding a job by number or label failed');
  must(Q.parsePrice('59.99') === 5999 && Q.parsePrice('€12,5') === 1250 && Q.parsePrice('abc') === null && Q.fmtDuration(3 * 3600000 + 5 * 60000) === '3:05', 'price or time format wrong');
  // Shared settings.
  a.writeShared({ fee: '$49, taken off the repair', labelSize: 'address' });
  must(b.readShared().fee === '$49, taken off the repair' && b.readShared().labelSize === 'address', 'shared settings not shared');
  // Every job file in the folder: no password field anywhere.
  for (const n of fs.readdirSync(a.jobsDir).filter((x) => x.endsWith('.json'))) must(!walkKeys(JSON.parse(fs.readFileSync(path.join(a.jobsDir, n), 'utf8'))).some((k) => PW_KEY.test(k)), `${n} holds a password field`);
  console.log(`job queue: no password fields, two computers merged, conflicts asked, removals kept, locks (stale broken), cut-short and damaged files, a sync copy, two processes (${fin.notes.length} notes, ${nums.length} unique numbers), jobs tied to their computer's own key (a USB stick with two customers' check-ins), search, filters and CSV OK`);
}

function formsTests(): void {
  const j = Q.cleanJob({ id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301', number: 42, created: '2026-12-10T15:00:00Z', customer: { name: 'Ann <Example>', phone: '555-0101', email: 'ann@example.com' }, computer: { description: 'HP laptop, silver', maker: 'HP', model: 'EliteBook 840 G5', serial: '5CG8' }, problem: 'Very slow, pop-ups', accessories: 'Charger and laptop bag', condition: 'Cracked hinge', technician: 'Sam' });
  const shop = { name: 'Corner Computer Repair', phone: '555-0142', email: 'bench@corner.example' };
  const f = intakeFormHtml(j, shop, { fee: '$49, taken off the repair price', version: '9.9' });
  for (const want of ['Corner Computer Repair', '555-0142', 'bench@corner.example', 'Repair intake form', 'Job 42', 'Ann &lt;Example&gt;', '555-0101', 'ann@example.com', 'HP laptop, silver', 'HP EliteBook 840 G5', '5CG8', 'Very slow, pop-ups', 'Cracked hinge', '&#9745; Charger or power cable', '&#9745; Bag or case', '&#9744; Mouse or keyboard', 'Other:', 'Sign-in password', 'write it here by hand', 'never typed into', 'failing can stop working completely', 'files on it may be lost', 'backup', 'I agree to the diagnostic fee: $49, taken off the repair price.', 'Customer signature', 'Date', 'Received by', '<svg']) must(f.includes(want), `the intake form is missing "${want}"`);
  must(!f.includes('Ann <Example>'), 'the intake form does not escape text');
  must(!/<input/i.test(f) && !/value=/.test(f), 'the intake form must not have a field to type into');
  const blank = intakeFormHtml(Q.cleanJob({ number: 1 }), { name: '', phone: '', email: '' }, { fee: '', version: '9.9' });
  must(!blank.includes('class="shop"') && !/Hadlock|Corner Computer/i.test(blank) && blank.includes('diagnostic fee of ________________'), 'a form with no shop set must have no shop heading, and a blank fee line');
  must(consentLines('').length === 4 && consentLines('$40').some((c) => c.includes('$40')), 'consent lines wrong');
  for (const size of Q.LABEL_SIZES) {
    const l = labelHtml(j, size, shop.name);
    must(l.includes('Job 42') && l.includes('Ann &lt;Example&gt;') && l.includes(new Date('2026-12-10T15:00:00Z').toLocaleDateString()) && l.includes('<svg') && l.includes('@page'), `the ${size} label is missing something`);
    // The QR code on the label holds the job's id: read it back from the SVG's modules.
    const d = /<path d="([^"]+)"/.exec(l)![1];
    const dim = Number(/viewBox="0 0 (\d+) \1"/.exec(l)![1]);
    const border = 2;
    const size2 = dim - border * 2;
    const mods = Array.from({ length: size2 }, () => Array(size2).fill(false));
    for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)/g)) for (let k = 0; k < Number(m[3]); k++) mods[Number(m[2]) - border][Number(m[1]) - border + k] = true;
    must(readMatrix(mods).text === Q.qrPayload(j.id), `the ${size} label's QR code does not hold the job id`);
  }
  console.log('intake form and label: shop from Technician contact (none built in), customer, computer, accessories, password line by hand only, consents, signatures; label number, name, date and a QR code that reads back OK');
}

function healthTests(root: string): void {
  const now = Date.parse('2026-12-10T12:00:00Z');
  const base: H.HealthFacts = { platform: 'win32', drives: [{ name: 'Samsung SSD', healthy: true }], driveCheck: 'good', freePercent: 40, freeGb: 200, backup: { found: true, last: '2026-12-05T12:00:00Z', what: 'File History' }, weekly: null, updates: { lastInstalled: '2026-12-01T00:00:00Z', waiting: null }, security: { antivirus: true, firewall: true } };
  const good = H.healthFindings(base, now);
  must(H.worstLevel(good) === 'good' && good.length === 5, `a healthy computer: ${JSON.stringify(good)}`);
  const settings = H.cleanHealthSettings({ on: true, since: '2026-11-01', shop: { name: 'Corner Computer Repair', phone: '555-0142', email: 'bench@corner.example' }, job: 42, customer: 'Ann', notes: 'x' });
  must(H.healthNotification(good, settings) === null, 'a notification for a healthy computer');
  must(!('customer' in settings) && !('notes' in settings) && !walkKeys(settings).some((k) => PW_KEY.test(k)), 'the health check-in keeps more than the shop contact and job number');
  const cases: [string, Partial<H.HealthFacts>, string, H.HealthFinding['level']][] = [
    ['failing drive', { drives: [{ name: 'WDC Blue', healthy: false }] }, 'drive', 'problem'],
    ['SMART problem', { drives: [], driveCheck: 'problem' }, 'drive', 'problem'],
    ['almost full', { freePercent: 3, freeGb: 7 }, 'space', 'problem'],
    ['low space', { freePercent: 8, freeGb: 20 }, 'space', 'attention'],
    ['backup out of date', { backup: { found: true, last: '2026-09-01T12:00:00Z', what: 'File History' } }, 'backup', 'attention'],
    ['no backup', { backup: { found: false, last: null, what: '' } }, 'backup', 'attention'],
    ['weekly backup stopped', { weekly: { enabled: true, lastRun: '2026-11-01T12:00:00Z', lastOk: true } }, 'backup', 'attention'],
    ['updates stuck', { updates: { lastInstalled: '2026-08-01T00:00:00Z', waiting: null } }, 'updates', 'attention'],
    ['many updates', { updates: { lastInstalled: null, waiting: 40 } }, 'updates', 'attention'],
    ['antivirus off', { security: { antivirus: false, firewall: true } }, 'antivirus', 'problem'],
    ['firewall off', { security: { antivirus: true, firewall: false } }, 'firewall', 'attention'],
    ['Gatekeeper off', { platform: 'darwin', security: { antivirus: null, firewall: null }, gatekeeper: false }, 'gatekeeper', 'attention'],
  ];
  for (const [what, over, id, level] of cases) {
    const fs1 = H.healthFindings({ ...base, ...over }, now);
    const hit = fs1.find((x) => x.id === id);
    must(hit && hit.level === level && fs1[0].level !== 'good', `${what}: ${JSON.stringify(fs1)}`);
    const n = H.healthNotification(fs1, settings)!;
    must(n && n.title.includes(fs1[0].title) && n.body.includes('Corner Computer Repair') && n.body.includes('555-0142') && n.body.includes('bench@corner.example'), `${what}: the notification must name the problem and the shop: ${JSON.stringify(n)}`);
  }
  const unknown = H.healthFindings({ platform: 'linux', drives: [], driveCheck: null, freePercent: null, freeGb: null, backup: { found: null, last: null, what: '' }, weekly: null, updates: { lastInstalled: null, waiting: null }, security: { antivirus: null, firewall: null } }, now);
  must(unknown.length === 0, 'things that could not be read were guessed');
  const noShop = H.healthNotification(H.healthFindings({ ...base, freePercent: 3, freeGb: 5 }, now), H.cleanHealthSettings({ on: true }))!;
  must(/your computer shop/.test(noShop.body) && !/Hadlock/i.test(noShop.body), 'with no shop saved the notification must not name one');
  // Tied to the computer it was turned on for: on any other computer (a USB stick's or a copied data folder) it is off.
  const keyHere = computerKey();
  const onFor = H.cleanHealthSettings({ on: true, computer: keyHere, shop: settings.shop });
  must(H.onHere(onFor, keyHere) && !H.onHere(onFor, computerKey('another|x')) && !H.onHere(H.cleanHealthSettings({ on: true }), keyHere) && H.cleanHealthSettings({ computer: 'MACHINEGUID' }).computer === '', 'the health check-in is not tied to the computer it was turned on for');
  // The opt-out: off is the default, turning it off needs no question (the customer may do it any time); turning it on does.
  must(H.cleanHealthSettings({}).on === false && H.cleanHealthSettings({ on: 'yes' }).on === false, 'the health check-in must be off unless turned on');
  const allow = JSON.parse(fs.readFileSync(path.join(root, 'definitions', 'safety-allowlist.json'), 'utf8')).handlers;
  must(allow.confirmed.channels.includes('health-enable') && allow.ownData.channels.includes('health-disable') && allow.confirmed.channels.includes('burnin-start') && allow.confirmed.channels.includes('memtest-schedule'), 'the health check-in, burn-in and memory test confirmations are not in the safety allowlist');
  const src = fs.readFileSync(path.join(root, 'src', 'main', 'healthcheckin.ts'), 'utf8');
  const dis = src.slice(src.indexOf("ipcMain.handle('health-disable'"), src.indexOf("ipcMain.handle('health-check-now'"));
  must(dis && !/requireConfirmed|technician\(\)/.test(dis), 'the customer must be able to turn the health check-in off without a question or Technician mode');
  const ui = fs.readFileSync(path.join(root, 'renderer', 'healthcheckin.js'), 'utf8');
  must(/DASH_EXTRAS\.push/.test(ui) && /healthDisable\(\)/.test(ui) && /helpEmail\(/.test(ui), 'the Dashboard must offer Turn off, and the email must be Get help\'s own draft');
  must(!/\b(smtp|nodemailer|sendmail|fetch\(|https?\.request)/i.test(src + ui), 'the health check-in must not send anything by itself');
  console.log('health check-in: findings for drives, space, backups, updates and security, nothing guessed, notification names the problem and the shop, minimal data, tied to its computer, off by default and the customer can turn it off OK');
}

export async function benchShopTests(root: string): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-benchshop-'));
  try {
    qrTests(root);
    burnInLogic();
    burnInResultsAndCertificate();
    await burnInRun(tmp);
    gpuTests(root);
    memTests();
    await queueTests(root, tmp);
    formsTests();
    healthTests(root);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  benchShopTests(path.join(__dirname, '..', '..')).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}

export { sleep };
