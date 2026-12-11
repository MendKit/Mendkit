/**
 * Real-machine checks for the bench and shop features, called at the end of windows-check, mac-check and
 * linux-check (GitHub's Windows and Mac machines, its Ubuntu machine and seven Linux distributions). Only
 * what a CI machine can do without harm:
 *   - the burn-in's sensors, drives and hardware-error reports read for real;
 *   - a one-minute burn-in (processor, a little memory, a read of the system drive where MendKit may open it
 *     and of a test image, and the write test in a temporary folder) with low temperature limits, so a
 *     machine that reports temperatures also shows the automatic stop working;
 *   - the memory test's results in the Windows event log (none is fine), memtester where it is installed;
 *   - the job queue in a temporary shared folder used by two processes at once;
 *   - a health check-in dry run.
 * Everything it makes is in temporary folders, removed at the end.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import * as B from '../engine/burnin';
import { currentPlatform, loadCatalog, onPath } from '../engine/catalog';
import { computerKey, isComputerKey } from '../engine/computerkey';
import { thisComputer } from '../engine/appsettings';
import { healthFindings } from '../engine/healthcheckin';
import { memdiagResult, memtesterResult, parseMemdiagEvents, parseMemtester } from '../engine/memtest';
import { Engine } from '../engine/runner';
import { cleanJob, JobQueue } from '../engine/shopqueue';
import { availableMemory, hardwareErrorsSince, listDisks, listVolumes, makeSampler, readMemdiagXml } from '../main/burninprobe';
import { BurnIn, saveBurnIn } from '../main/burninrun';
import { healthFacts, probeRun } from '../main/healthprobe';
import { fail, section, sh } from './real-lib';

const say = (m: string) => console.log(`  ${m}`);
const win = process.platform === 'win32';
const mac = process.platform === 'darwin';

function worker(root: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [path.join(root, 'dist', 'scripts', 'benchshop-queue-worker.js'), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    c.stdout.on('data', (d) => (out += d));
    c.stderr.on('data', (d) => (err += d));
    c.on('exit', (code) => (code === 0 ? resolve(out.trim()) : reject(new Error(err))));
  });
}

export async function benchShopReal(o: { root: string; elevated: boolean }): Promise<void> {
  section('Burn-in, memory test, job queue and health check-in on this machine');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-benchshop-real-'));
  try {
    // 1. Sensors, drives and hardware error reports.
    const sampler = makeSampler({ driveTemps: o.elevated });
    const s1 = await sampler.sample(0);
    say(`sensors: ${s1.temps.length} temperatures (${s1.temps.slice(0, 5).map((t) => `${t.name} ${t.celsius} °C [${t.kind}]`).join(', ') || 'none'}), processor ${s1.cpuMHz ?? '?'} MHz, slowed ${s1.throttled}, graphics busy ${s1.gpuBusy ?? '?'}%, battery ${JSON.stringify(s1.battery)}${s1.pressure ? `, pressure ${s1.pressure}` : ''}. ${sampler.note()}`);
    if (win && s1.cpuMHz === null && s1.throttled === null) fail('Windows\' processor counters (Win32_PerfFormattedData_Counters_ProcessorInformation) could not be read');
    if (mac && s1.throttled === null) fail('pmset -g therm could not be read');
    const disks = await listDisks(o.elevated);
    const vols = await listVolumes();
    say(`drives: ${disks.map((d) => `${d.name}${d.system ? ' [system]' : ''}${d.readable ? ' [readable]' : ''}`).join('; ') || 'none listed'}`);
    say(`volumes for the write test: ${vols.map((v) => `${v.name} ${Math.round(v.freeBytes / 1024 ** 3)} GB free`).join('; ') || 'none'}`);
    if ((win || mac) && !disks.length) fail('no drives were listed');
    if ((win || mac) && !vols.length) fail('no volume was offered for the write test');
    if (disks.some((d) => !d.device || d.bytes < 512 * 1024 * 1024)) fail(`a drive was listed wrongly: ${JSON.stringify(disks)}`);
    const he = await hardwareErrorsSince(new Date(Date.now() - 7 * 86400000));
    say(`hardware error reports in the last week: ${JSON.stringify(he)}`);
    if (win && !he) fail('the Windows hardware error log (WHEA) could not be read');

    // 2. A one-minute burn-in with low limits.
    const img = path.join(tmp, 'disk.img');
    fs.writeFileSync(img, Buffer.alloc(64 * 1048576, 7));
    const wdir = path.join(tmp, 'write');
    fs.mkdirSync(wdir);
    const st = fs.statfsSync(wdir);
    const free = st.bavail * st.bsize;
    const sys = disks.find((d) => d.system && d.readable);
    const testDisks = [{ id: 'img', name: 'Test image', device: img, bytes: 64 * 1048576, system: false, readable: true }, ...(sys ? [sys] : [])];
    const opts = B.cleanOptions({ parts: ['cpu', 'memory', 'drives'], mode: 'together', minutes: 1, limits: { cpu: 60, gpu: 60, nvme: 55, drive: 50 }, readDisks: testDisks.map((d) => d.id), writeDirs: [wdir], writeMb: 128, stopOnError: true, noSensorsOk: true });
    const gb = 1024 ** 3;
    const b = new BurnIn(opts, {
      sampler,
      disks: testDisks,
      volumes: [{ dir: wdir, name: 'Temporary folder', freeBytes: free, totalBytes: st.blocks * st.bsize, system: true }],
      version: 'check',
      node: process.execPath,
      privileged: false,
      elevated: o.elevated,
      sampleSeconds: 5,
      // About a gigabyte of memory: enough to exercise the patterns without crowding the CI machine.
      memoryAvailable: async () => Math.min(await availableMemory(), Math.max(1.5 * gb, os.totalmem() * 0.2) + gb + 64 * 1048576),
      hardwareErrors: hardwareErrorsSince,
      markerFile: path.join(tmp, 'burnin-running.json'),
    });
    const t0 = Date.now();
    const r = await b.run();
    const secs = Math.round((Date.now() - t0) / 1000);
    for (const x of B.burnInResults(r)) say(`${x.level.padEnd(9)} ${x.title}: ${x.message}`);
    say(`ended "${r.ended}" after ${secs}s: ${r.endReason}`);
    if (!['done', 'heat'].includes(r.ended)) fail(`the burn-in ended "${r.ended}": ${r.endReason}`);
    // Records belong to this computer by its own id (a technician's USB stick visits many).
    const key = computerKey();
    say(`computer key ${key} (from ${thisComputer().split('|')[0] === os.hostname().toLowerCase() ? 'the host name: the system id could not be read' : 'the system\'s own id'})`);
    if (!isComputerKey(key) || r.computer !== key) fail(`the burn-in record is not tied to this computer: ${r.computer} / ${key}`);
    if ((win || mac) && thisComputer().split('|')[0] === os.hostname().toLowerCase()) fail('the computer\'s own id (MachineGuid or hardware UUID) could not be read');
    if (r.ended === 'heat') say('a sensor passed the low test limit, so the automatic stop was shown working on real hardware');
    if (secs > 110) fail(`a one-minute burn-in took ${secs}s`);
    if (!r.cpu || !r.cpu.units || r.cpu.errors) fail(`the processor load did not run cleanly: ${JSON.stringify(r.cpu)}`);
    if (r.memory && r.memory.mb >= 256 && (r.memory.errors || !r.memory.gb)) fail(`the memory test did not run cleanly: ${JSON.stringify(r.memory)}`);
    const rd = r.drives.find((d) => d.id === 'read:img');
    const wr = r.drives.find((d) => d.mode === 'write');
    if (!rd || rd.skipped || !rd.reads || rd.errors) fail(`the test image was not read: ${JSON.stringify(rd)}`);
    if (!wr || wr.skipped || !wr.mb || wr.errors || wr.mismatches) fail(`the write test did not run cleanly: ${JSON.stringify(wr)}`);
    if (sys) {
      const sd = r.drives.find((d) => d.id === `read:${sys.id}`);
      say(`system drive ${sys.name}: ${JSON.stringify(sd)}`);
      if (!sd || sd.skipped || !sd.reads || sd.errors) fail(`the system drive was not read read-only: ${JSON.stringify(sd)}`);
    }
    if (fs.readdirSync(wdir).length) fail(`the write test left files behind: ${fs.readdirSync(wdir).join(', ')}`);
    if (fs.existsSync(path.join(tmp, 'burnin-running.json'))) fail('the burn-in marker was not removed');
    if (win && !r.hardwareErrors) fail('hardware error reports were not read during the burn-in');
    const saved = saveBurnIn(path.join(tmp, 'logs'), r);
    const cert = B.certificateHtml({ record: r, shop: { name: '', phone: '', email: '' }, machine: { maker: '', model: os.hostname(), serial: '' }, specs: [{ label: 'Processor', value: os.cpus()[0]?.model ?? '' }] });
    if (!fs.existsSync(saved.logFile) || !/Burn-in test certificate/.test(cert) || !new RegExp(B.VERDICT_TEXT[B.verdict(r)]).test(cert)) fail('the burn-in was not saved, or its certificate is incomplete');

    // 3. Memory test results.
    if (win) {
      const q = sh('wevtutil.exe', ['qe', 'System', "/q:*[System[Provider[@Name='Microsoft-Windows-MemoryDiagnostics-Results']]]", '/f:RenderedXml', '/rd:true', '/c:1']);
      if (q.code !== 0) fail(`the memory test query is not valid for wevtutil: ${q.err || q.out}`);
      const ev = parseMemdiagEvents(await readMemdiagXml());
      const res = memdiagResult(ev);
      say(`Windows Memory Diagnostic: ${ev.length} result${ev.length === 1 ? '' : 's'} in the event log. ${res.title}: ${res.message}`);
    } else if (process.platform === 'linux' && onPath('memtester')) {
      const m = sh('memtester', ['32M', '1'], { timeout: 300000 });
      const res = memtesterResult(parseMemtester(m.out + m.err));
      say(`memtester on 32 MB: ${res.level} ${res.title}: ${res.message}`);
      if (res.level === 'problem' || !parseMemtester(m.out + m.err).done) fail(`memtester did not finish cleanly: ${(m.out + m.err).slice(-400)}`);
    } else say(mac ? 'Mac: Apple Diagnostics runs from the start-up screen; nothing to run here.' : 'memtester is not installed here; skipped.');

    // 4. The job queue in a temporary shared folder, used by two processes at once.
    const folder = path.join(tmp, 'Shared');
    fs.mkdirSync(folder);
    const q = new JobQueue(folder, 'CHECK');
    const job = await q.create({ customer: { name: 'CI customer', phone: '', email: '' }, problem: 'start' }, 'CI');
    const [w1, w2] = await Promise.all([worker(o.root, [folder, 'CI-A', 'notes', job.id, '10', 'phone', '555-0001']), worker(o.root, [folder, 'CI-B', 'notes', job.id, '10', 'problem', 'done'])]);
    const fin = q.read(job.id)!;
    say(`two processes: ${w1}; ${w2}; ${fin.notes.length} notes, rev ${fin.rev}`);
    if (fin.notes.length !== 20 || fin.customer.phone !== '555-0001' || fin.problem !== 'done') fail(`two processes lost edits in the job queue: ${JSON.stringify({ notes: fin.notes.length, phone: fin.customer.phone, problem: fin.problem })}`);
    const [c1, c2] = await Promise.all([worker(o.root, [folder, 'CI-A', 'create', '8']), worker(o.root, [folder, 'CI-B', 'create', '8'])]);
    const nums = [...JSON.parse(c1).numbers, ...JSON.parse(c2).numbers];
    if (new Set(nums).size !== 16) fail(`two processes got the same job number: ${nums}`);
    const all = await q.list();
    if (all.jobs.length !== 17 || all.problems.length) fail(`the queue lists ${all.jobs.length} jobs with problems ${JSON.stringify(all.problems)}`);
    if (fs.readdirSync(path.join(q.root, '.locks')).length || fs.readdirSync(q.jobsDir).some((n) => n.endsWith('.tmp'))) fail('the job queue left locks or temporary files');
    const cut = cleanJob(fin);
    fs.writeFileSync(path.join(q.jobsDir, `${job.id}.json`), JSON.stringify(cut).slice(0, 100));
    const probs: string[] = [];
    if (!q.read(job.id, probs) || !probs.length) fail('a job file cut short was not recovered on this file system');
    say(`job queue: 2 processes, ${nums.length} unique numbers, a cut-short file recovered (${probs[0]?.slice(0, 60)}...)`);

    // 5. Health check-in dry run.
    const defs = path.join(o.root, 'definitions');
    const catalog = loadCatalog(defs, currentPlatform());
    const eng = new Engine(catalog, path.join(tmp, 'engine-logs'));
    const probe = await probeRun(eng, catalog);
    const facts = await healthFacts({ userData: tmp, summary: probe });
    const findings = healthFindings(facts);
    say(`health facts: ${JSON.stringify(facts)}`);
    for (const f of findings) say(`${f.level.padEnd(9)} ${f.title}: ${f.message}`);
    if (!findings.length) fail('the health check-in found nothing to report at all');
    if (facts.freePercent === null) fail('free space was not read');
    if (win && facts.security.antivirus === null && facts.security.firewall === null) fail('Windows security (antivirus and firewall) was not read');
    if (mac && facts.gatekeeper === null) fail('Gatekeeper was not read');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// Run on its own: node dist/scripts/benchshop-real.js
if (require.main === module) {
  benchShopReal({ root: path.join(__dirname, '..', '..'), elevated: process.platform === 'win32' ? false : process.getuid?.() === 0 }).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
