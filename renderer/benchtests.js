'use strict';
// Hardware Tests: the burn-in (processor, graphics, memory and drives under load for a set time, with
// temperature limits, a live view and a certificate) and the memory test on each system. Loaded after
// app.js and job.js, and uses their helpers. The main process refuses to start a burn-in without the
// question below being answered.

const burn = { live: null, temps: [], status: null, area: null };

const cF = (c) => `${Math.round(c)} °C / ${Math.round((c * 9) / 5 + 32)} °F`;
const fmtMin = (m) => (m >= 60 ? `${Math.floor(m / 60)} h${m % 60 ? ` ${Math.round(m % 60)} min` : ''}` : `${Math.round(m)} min`);
const PART_LABEL = { cpu: 'Processor', gpu: 'Graphics', memory: 'Memory', drives: 'Drives' };

function verdictWord(s) {
  return s.overall === 'good' ? 'Passed' : s.overall === 'problem' ? 'Failed' : 'Not finished';
}

/** The certificate buttons for a saved burn-in. */
function certButtons(logFile, status) {
  const pdf = el('button', { textContent: 'Save the certificate (PDF)' });
  const print = el('button', { className: 'ghost', textContent: 'Print the certificate' });
  const make = (how) => api.burninCertificate(logFile, how).then((r) => status(how === 'print' ? (r ? 'Sent to the printer.' : 'Printing was cancelled.') : r ? `Certificate saved to ${r}` : 'Certificate not saved.')).catch((err) => status(errText(err)));
  pdf.onclick = () => make('pdf');
  print.onclick = () => make('print');
  return [pdf, print];
}

async function hwBurnIn(area) {
  const status = el('p', { className: 'lead mig-status', role: 'status', textContent: 'Reading the sensors, drives and memory...' });
  area.append(el('p', { className: 'lead', textContent: 'For a computer you have built or repaired: runs the processor, graphics, memory and drives at full load for a set time, watches the temperatures and stops by itself if a part gets too hot, then gives a pass or fail certificate for the customer. Drives are only read unless you choose the write test, which uses a temporary file in free space.' }), status);
  burn.status = status;
  let info;
  try {
    info = await api.burninInfo();
  } catch (err) {
    status.textContent = errText(err);
    return;
  }
  if (!area.isConnected) return;
  status.textContent = '';
  burn.area = area;
  if (info.running) return runningView(area);
  const form = el('div', { className: 'burn-form' });
  area.append(form);

  // Parts
  const part = (id, label, detail, on = true) => {
    const box = el('input', { type: 'checkbox', checked: on });
    form.append(el('label', { className: 'check' }, box, el('span', {}, el('strong', { textContent: label }), ` ${detail}`)));
    return box;
  };
  form.append(el('h3', { textContent: 'What to test' }));
  const cpu = part('cpu', 'Processor', `all ${info.threads} threads, every answer checked.`);
  const gpuNote = /software|disabled|unavailable/.test(String(info.gpu && (info.gpu.webgl2 || info.gpu.webgl))) ? ' Graphics acceleration looks off on this computer, so this may only test the software renderer.' : '';
  const gpu = part('gpu', 'Graphics', `a heavy picture drawn in its own window, with frame timing and check pictures.${gpuNote}`);
  const mem = part('memory', 'Memory', info.memory.testMb >= 256 ? `${(info.memory.testMb / 1024).toFixed(1)} GB of ${info.memory.totalGb} GB, filled with patterns and checked. ${info.memory.limitedBy}` : `not enough is free to test safely right now (${info.memory.totalGb} GB in all).`, info.memory.testMb >= 256);
  const drv = part('drives', 'Drives', 'read across the whole surface; optionally a test file written in free space.');

  // Drives
  const driveBox = el('div', { className: 'burn-sub' });
  const diskTicks = info.disks.map((d) => {
    const b = el('input', { type: 'checkbox', checked: true });
    driveBox.append(el('label', { className: 'check' }, b, el('span', { textContent: `Read ${d.name}${d.system ? ' (the drive the computer starts from)' : ''}${d.readable ? '' : info.elevated ? ': cannot be opened here' : info.platform === 'win32' ? ': needs MendKit to run as administrator' : ': asks for the administrator password'}` })));
    return { d, b };
  });
  if (!info.disks.length) driveBox.append(el('p', { className: 'dim', textContent: 'No drives could be listed.' }));
  const sizeSel = el('select', { className: 'text short' }, ...[[1024, '1 GB'], [4096, '4 GB'], [16384, '16 GB']].map(([v, t]) => el('option', { value: v, textContent: t })));
  const volTicks = info.volumes.map((v) => {
    const b = el('input', { type: 'checkbox', checked: false });
    driveBox.append(el('label', { className: 'check' }, b, el('span', { textContent: `Write a test file on ${v.name} (${v.freeGb} GB free), read it back, then delete it` })));
    return { v, b };
  });
  if (info.volumes.length) driveBox.append(el('label', { className: 'field inline' }, el('span', { textContent: 'Test file size' }), sizeSel), el('p', { className: 'dim', textContent: 'The write test never writes over anything: it makes a new file in the drive\'s free space (at most a tenth of it), and deletes it at the end, even if the test is stopped.' }));
  form.append(driveBox);
  const syncDrives = () => (driveBox.hidden = !drv.checked);
  drv.onchange = syncDrives;
  syncDrives();

  // How and how long
  form.append(el('h3', { textContent: 'How long' }));
  const together = el('input', { type: 'radio', name: 'burnmode', checked: true });
  const seq = el('input', { type: 'radio', name: 'burnmode' });
  form.append(el('div', { className: 'toolbar' }, el('label', { className: 'check' }, together, ' All together'), el('label', { className: 'check' }, seq, ' One at a time (the time is shared)')));
  const timeSel = el('select', { className: 'text short' }, ...info.presets.map((m) => el('option', { value: m, textContent: fmtMin(m), selected: m === 60 })), el('option', { value: 'custom', textContent: 'Custom' }));
  const custom = el('input', { type: 'number', className: 'text short', min: 1, max: 1440, value: 30, hidden: true, ariaLabel: 'Minutes' });
  const minutesWord = el('span', { className: 'dim', textContent: 'minutes', hidden: true });
  timeSel.onchange = () => (custom.hidden = minutesWord.hidden = timeSel.value !== 'custom');
  form.append(el('div', { className: 'toolbar' }, el('label', { className: 'field inline' }, el('span', { textContent: 'Time' }), timeSel), custom, minutesWord));
  const hideGpu = el('input', { type: 'checkbox', checked: false });
  const stopErr = el('input', { type: 'checkbox', checked: true });
  form.append(el('label', { className: 'check' }, hideGpu, ' Keep the graphics window hidden'), el('label', { className: 'check' }, stopErr, ' Stop at the first error'));

  // Limits
  const lim = info.limits;
  const num = (v, lo, hi) => el('input', { type: 'number', className: 'text tiny', value: v, min: lo, max: hi });
  const L = { cpu: num(lim.cpu, 50, 105), gpu: num(lim.gpu, 50, 100), nvme: num(lim.nvme, 40, 85), drive: num(lim.drive, 35, 70), batteryMin: num(lim.batteryMin, 5, 80) };
  const limits = el('details', {}, el('summary', { textContent: `Temperature limits: processor ${lim.cpu} °C, graphics ${lim.gpu} °C, NVMe ${lim.nvme} °C, other drives ${lim.drive} °C` }),
    el('p', { className: 'dim', textContent: 'The test stops by itself when a part stays at its limit for two readings in a row, or goes 5 °C over it once. The defaults are a few degrees under where each kind of part protects itself. A graphics card\'s hot-spot sensor is allowed 15 °C more. Laptops on battery stop below the battery limit.' }),
    el('div', { className: 'toolbar' }, ...[['Processor °C', L.cpu], ['Graphics °C', L.gpu], ['NVMe °C', L.nvme], ['Other drives °C', L.drive], ['Battery %', L.batteryMin]].map(([t, i]) => el('label', { className: 'field inline' }, el('span', { textContent: t }), i))));
  form.append(limits);

  // Sensors
  let macTemps = null;
  if (!info.sensors.cpu) {
    const n = el('div', { className: 'notice' }, el('span', { textContent: info.sensors.note || 'No processor temperature can be read on this computer.' }));
    if (info.platform === 'darwin') {
      macTemps = el('input', { type: 'checkbox', checked: true });
      n.append(el('label', { className: 'check' }, macTemps, ' Read temperatures (asks for the password)'));
    }
    form.append(n);
  } else {
    const hot = info.sensors.temps.filter((t) => t.kind !== 'other').slice(0, 4);
    form.append(el('p', { className: 'dim', textContent: `Temperatures now: ${hot.map((t) => `${t.name} ${Math.round(t.celsius)} °C`).join(', ') || 'read'}.` }));
  }

  const go = el('button', { className: 'big run', textContent: 'Start the burn-in' });
  form.append(el('div', { className: 'result-foot' }, go));
  if (info.last) {
    const lastBox = el('div', { className: 'card' }, el('div', { className: 'k', textContent: 'Last burn-in' }), el('div', { className: 'v', textContent: `${new Date(info.last.startedAt).toLocaleString()}` }), el('div', { className: 'toolbar' }, ...certButtons(info.last.logFile, (t) => (status.textContent = t))));
    form.append(lastBox);
  }

  go.onclick = () => {
    const parts = [[cpu, 'cpu'], [gpu, 'gpu'], [mem, 'memory'], [drv, 'drives']].filter(([b]) => b.checked).map(([, p]) => p);
    if (!parts.length) return (status.textContent = 'Tick at least one part to test.');
    const minutes = timeSel.value === 'custom' ? Number(custom.value) : Number(timeSel.value);
    if (!(minutes >= 1 && minutes <= 1440)) return (status.textContent = 'Choose a time between 1 minute and 24 hours.');
    const opts = {
      parts,
      mode: seq.checked ? 'sequence' : 'together',
      minutes,
      limits: Object.fromEntries(Object.entries(L).map(([k, i]) => [k, Number(i.value)])),
      readDisks: drv.checked ? diskTicks.filter((x) => x.b.checked).map((x) => x.d.id) : [],
      writeDirs: drv.checked ? volTicks.filter((x) => x.b.checked).map((x) => x.v.dir) : [],
      writeMb: Number(sizeSel.value),
      gpuVisible: !hideGpu.checked,
      stopOnError: stopErr.checked,
      noSensorsOk: !info.sensors.cpu && !(macTemps && macTemps.checked),
    };
    const writes = volTicks.filter((x) => x.b.checked && drv.checked);
    const plan = opts.mode === 'together' || parts.length === 1 ? `${parts.map((p) => PART_LABEL[p]).join(', ')}${parts.length > 1 ? ' together' : ''} for ${fmtMin(minutes)}.` : `${parts.map((p) => PART_LABEL[p]).join(', then ')}, ${fmtMin(minutes / parts.length)} each.`;
    confirmFirst(go, {
      title: 'Start the burn-in?',
      lines: [
        plan,
        'The computer gets hot and the fans loud, and it is slow to use until the test ends. Plug a laptop into power, save work in other programs, and keep the vents clear.',
        `It stops by itself if the processor reaches ${opts.limits.cpu} °C, the graphics ${opts.limits.gpu} °C, an NVMe drive ${opts.limits.nvme} °C or another drive ${opts.limits.drive} °C.`,
        parts.includes('drives') ? (writes.length ? `Drives are read, and a test file of up to ${sizeSel.selectedOptions[0].textContent} is written on ${writes.map((x) => x.v.name).join(', ')} and deleted at the end. Nothing else is written.` : 'Drives are only read. Nothing is written to them.') : '',
        opts.noSensorsOk ? 'No processor temperature can be read, so MendKit cannot stop the test for heat: only the processor\'s own protection will. Watch the computer while it runs.' : '',
      ],
      yes: opts.noSensorsOk ? 'Start without temperature readings' : 'Start the burn-in',
      danger: false,
    }, () => {
      startBurnIn(area, form);
      run(async () => paintBurnEnd(await api.burninStart(opts, true, macTemps ? macTemps.checked : false)), () => api.burninStop());
    });
  };
  syncButtons();
}

/** The live view and Stop button, in whichever Hardware Tests panel is open. */
function runningView(area) {
  const live = el('div', { className: 'burn-live' });
  const stop = el('button', { className: 'run danger', textContent: 'Stop the burn-in' });
  stop.onclick = () => api.burninStop();
  const status = el('p', { className: 'lead mig-status', role: 'status', textContent: 'A burn-in is running. The numbers update every few seconds.' });
  burn.status = status;
  burn.live = live;
  burn.area = area;
  area.append(status, live, el('div', { className: 'toolbar burn-stop' }, stop));
}

/** The result, in the panel that is open now. */
function paintBurnEnd(s) {
  const area = burn.area;
  burn.live = null;
  if (!area || !area.isConnected) return;
  area.querySelectorAll('.burn-live, .burn-stop').forEach((n) => n.remove());
  const status = burn.status && burn.status.isConnected ? burn.status : el('p', { className: 'lead mig-status', role: 'status' });
  if (!status.isConnected) area.append(status);
  status.textContent = `Burn-in ${verdictWord(s).toLowerCase()}. ${s.steps[0] ? s.steps[0].friendly.message : ''}`;
  const items = s.steps.slice(1).map((x) => ({ level: x.friendly.level, title: x.friendly.title, message: x.friendly.message }));
  const again = el('button', { className: 'ghost', textContent: 'Set up another burn-in' });
  again.onclick = () => {
    area.replaceChildren(el('h2', { textContent: 'Burn-in' }));
    hwBurnIn(area);
  };
  area.append(el('div', { className: `burn-verdict ${s.overall}`, textContent: verdictWord(s) }), resultList(items), el('div', { className: 'toolbar' }, ...certButtons(s.logFile, (t) => (status.textContent = t)), again));
}

function startBurnIn(area, form) {
  form.hidden = true;
  burn.temps = [];
  runningView(area);
  burn.status.textContent = 'Starting...';
}

/** The live view while a burn-in runs. */
function paintBurnLive(l) {
  const box = burn.live;
  if (!box || !box.isConnected) return;
  const s = l.sample || { temps: [] };
  const hot = (kinds) => s.temps.filter((t) => kinds.includes(t.kind)).reduce((m, t) => (m && m.celsius >= t.celsius ? m : t), null);
  const cpuT = hot(['cpu']);
  const gpuT = hot(['gpu', 'gpu-hotspot']);
  const drvT = hot(['nvme', 'drive']);
  if (cpuT) burn.temps.push(cpuT.celsius);
  const left = Math.max(0, l.total - l.elapsed);
  const mmss = (x) => `${Math.floor(x / 3600) ? `${Math.floor(x / 3600)}:` : ''}${String(Math.floor(x / 60) % 60).padStart(Math.floor(x / 3600) ? 2 : 1, '0')}:${String(Math.floor(x % 60)).padStart(2, '0')}`;
  burn.status.textContent = `Running: ${l.running.map((p) => PART_LABEL[p]).join(', ') || 'finishing'}${l.phases > 1 ? ` (part ${l.phase} of ${l.phases})` : ''}. ${mmss(l.elapsed)} done, ${mmss(left)} to go.`;
  setProgress(l.total ? l.elapsed / l.total : 0);
  const cards = el('div', { className: 'cards' });
  const add = (k, v, cls) => cards.append(card(k, v, cls));
  const cls = (t, lim) => (!t ? '' : t.celsius >= lim ? 'bad' : t.celsius >= lim - 10 ? 'warn' : 'good');
  add('Processor temperature', cpuT ? cF(cpuT.celsius) : s.pressure ? `Thermal pressure: ${s.pressure}` : 'Not readable', cls(cpuT, 95));
  if (l.running.includes('gpu') || gpuT) add('Graphics temperature', gpuT ? cF(gpuT.celsius) : 'Not readable', cls(gpuT, 90));
  if (drvT) add('Hottest drive', cF(drvT.celsius), cls(drvT, 70));
  add('Processor speed', s.cpuMHz ? `${s.cpuMHz.toLocaleString()} MHz${s.throttled ? ', slowed to stay cool' : ''}` : s.throttled ? 'Slowed to stay cool' : 'Not readable', s.throttled ? 'warn' : '');
  if (l.cpu) add('Processor checks', `${l.cpu.units.toLocaleString()} done, ${l.cpu.errors} wrong`, l.cpu.errors ? 'bad' : 'good');
  if (l.gpu) add('Graphics', l.gpu.software ? `Software only: ${l.gpu.renderer}` : `${l.gpu.p50.toFixed(1)} ms a frame (worst 1%: ${l.gpu.p99.toFixed(1)} ms), ${l.gpu.errors} errors${s.gpuBusy !== null && s.gpuBusy !== undefined ? `, card ${Math.round(s.gpuBusy)}% busy` : ''}`, l.gpu.software || l.gpu.errors ? 'bad' : 'good');
  if (l.memory) add('Memory', `${(l.memory.mb / 1024).toFixed(1)} GB held, ${l.memory.passes} passes, ${l.memory.gb.toFixed(1)} GB checked, ${l.memory.errors} errors`, l.memory.errors ? 'bad' : 'good');
  for (const d of l.drives) add(d.name, `${d.mb.toLocaleString()} MB, ${d.errors} errors${d.slow ? `, ${d.slow} slow reads` : ''}`, d.errors ? 'bad' : d.slow ? 'warn' : 'good');
  if (s.battery) add('Battery', `${s.battery.percent}%${s.battery.charging ? ', charging' : ', on battery'}`, s.battery.charging ? '' : 'warn');
  const parts = [cards];
  if (burn.temps.length > 2) parts.push(el('div', { className: 'burn-chart' }, el('span', { className: 'dim', textContent: 'Processor temperature so far ' }), sparkline(burn.temps.slice(-120))));
  for (const w of l.warnings) parts.push(el('p', { className: 'dim', textContent: w }));
  box.replaceChildren(...parts);
}

api.onBurnin((e) => {
  if (e.type === 'live') paintBurnLive(e.live);
});

// ---------- Memory test ----------

async function hwMemTest(area) {
  const status = el('p', { className: 'lead mig-status', role: 'status', textContent: 'Reading...' });
  area.append(status);
  let info;
  try {
    info = await api.memtestInfo();
  } catch (err) {
    status.textContent = errText(err);
    return;
  }
  if (!area.isConnected) return;
  status.textContent = '';
  if (info.platform === 'win32') {
    const r = info.result;
    area.append(el('p', { className: 'lead', textContent: 'Windows Memory Diagnostic is part of Windows. It runs before Windows starts, so the computer restarts for it and cannot be used for 15 to 30 minutes. MendKit reads the result afterwards.' }), resultList([r]));
    const sched = el('button', { className: 'run', textContent: r.title === 'Waiting for the restart' ? 'Open Windows Memory Diagnostic again' : 'Schedule Windows Memory Diagnostic' });
    sched.onclick = () => confirmFirst(sched, {
      title: 'The computer restarts for this test',
      lines: [
        'Windows Memory Diagnostic opens and asks whether to restart now or the next time the computer starts. Save your work and close programs before you choose "Restart now".',
        'The test runs before Windows starts and takes 15 to 30 minutes. Windows then starts as usual; open MendKit, Hardware Tests, Memory test to read the result.',
        info.elevated ? '' : 'Windows asks for administrator permission to open it.',
      ],
      undo: 'Click Cancel in the Windows Memory Diagnostic window to do nothing. A test set for the next start runs once only.',
      yes: 'Open Windows Memory Diagnostic',
      danger: false,
    }, async () => {
      try {
        await api.memtestSchedule(true);
        status.textContent = 'Windows Memory Diagnostic is open. Choose when to restart there.';
      } catch (err) {
        status.textContent = errText(err);
      }
    });
    area.append(el('div', { className: 'toolbar' }, sched));
  } else if (info.platform === 'linux') {
    area.append(el('p', { className: 'lead', textContent: `memtester tests memory from inside the running system: ${(info.testMb / 1024).toFixed(1)} GB of the free memory, once, leaving enough free for the computer to keep working. It asks for the administrator password so the memory can be locked in place, which makes the test reliable. ${info.limitedBy}` }));
    if (!info.memtester) {
      const ins = el('button', { className: 'run', textContent: 'Install memtester' });
      ins.onclick = () => run(async () => {
        await api.toolsInstallMany(['memtester']);
        area.replaceChildren(el('h2', { textContent: 'Memory test' }));
        hwMemTest(area);
      });
      area.append(el('div', { className: 'toolbar' }, ins));
    } else if (info.testMb < 256) area.append(el('p', { className: 'lead note', textContent: 'Too little memory is free to test safely right now. Close programs and try again, or use Memtest86+ below.' }));
    else {
      const go = el('button', { className: 'run', textContent: `Test ${(info.testMb / 1024).toFixed(1)} GB with memtester` });
      go.onclick = () => run(async () => {
        status.textContent = 'Testing memory. This takes a few minutes per gigabyte; the computer stays usable but slower.';
        const s = await api.memtestRun();
        status.textContent = '';
        area.append(resultList(s.steps.map((x) => x.friendly)));
      });
      area.append(el('div', { className: 'toolbar' }, go));
    }
  } else if (info.platform === 'darwin') {
    area.append(el('p', { className: 'lead', textContent: 'Macs have a memory and hardware test built in: Apple Diagnostics. It runs from the start-up screen, so MendKit cannot start it for you.' }), el('h3', { textContent: info.appleSilicon ? 'On this Mac (Apple silicon)' : 'On this Mac (Intel)' }), el('ol', { className: 'found' }, ...info.steps.map((t) => el('li', { textContent: t }))));
    const t = el('table', { className: 'spec' });
    for (const c of info.codes) t.append(el('tr', {}, el('th', { textContent: c.code }), el('td', { textContent: c.meaning })));
    area.append(el('h3', { textContent: 'Reading the result' }), t);
  }
  // Memtest86+, everywhere.
  const open = el('button', { className: 'ghost', textContent: 'Memtest86+ download page' });
  open.onclick = () => api.isoOpen(['memtest']);
  const lib = el('button', { className: 'ghost', textContent: 'Open the ISO Library' });
  lib.onclick = () => show('isos');
  area.append(el('h3', { textContent: 'The full test: Memtest86+' }), el('p', { className: 'lead', textContent: 'For the most thorough test, start the computer from a USB stick with Memtest86+ (in the ISO Library, with the tools to make the stick). It tests all the memory, including what the system uses, and is the test to run when a computer crashes at random or a memory error was found.' }), el('ul', { className: 'found' }, ...info.reading.map((x) => el('li', { textContent: x }))), el('div', { className: 'toolbar' }, open, lib));
  syncButtons();
}

HW_EXTRAS.push(['Burn-in', 'Processor, graphics, memory and drives under full load for 15 minutes to 4 hours, with temperature limits and a certificate.', hwBurnIn]);
HW_EXTRAS.push(['Memory test', 'Windows Memory Diagnostic, memtester on Linux, Apple Diagnostics, and Memtest86+ for the full test.', hwMemTest]);

// After a Windows memory test, the result is shown on the Dashboard once.
DASH_EXTRAS.push(({ facts }) => {
  if (state.info.platform !== 'win32') return;
  api.memtestInfo().then((m) => {
    if (!m.requestedAt || !m.result || !m.result.at || !facts.isConnected) return;
    const key = `mendkit-memtest-seen-${m.result.at}`;
    if (localStorage.getItem(key)) return;
    const b = el('button', { className: 'ghost', textContent: 'OK' });
    const n = el('div', { className: `notice ${m.result.level === 'good' ? 'good' : ''}` }, el('span', {}, el('strong', { textContent: `Memory test: ${m.result.title}. ` }), m.result.message), b);
    b.onclick = () => {
      localStorage.setItem(key, '1');
      n.remove();
    };
    facts.prepend(n);
  }).catch(() => {});
});
