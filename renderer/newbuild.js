'use strict';
// New build check (Windows and Linux): the mistakes a freshly built or repaired desktop often has, in one
// read-only pass, then the tests to run before it goes home. Loaded after app.js and uses its helpers.

function openGuide(id) {
  state.guide = id;
  show('guides');
}

async function showNewBuild() {
  const f = macFrame('New build check', 'For a computer you have just built, or after swapping its memory, graphics card, drive or motherboard. Checks memory speed and slots, which port the monitor is in, graphics and other drivers, new drives that are not set up, firmware settings and the wired network speed. Changes nothing.');
  const again = el('button', { className: 'ghost', textContent: 'Check again' });
  again.onclick = () => showNewBuild();
  f.bar.append(again, f.back);
  if (!['win32', 'linux'].includes(state.info.platform)) {
    f.status.textContent = 'The new build check is for Windows and Linux computers. Macs are not built from parts.';
    return;
  }
  f.status.textContent = 'Reading the hardware. This takes up to a minute...';
  let r;
  try {
    r = await api.buildScan();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!f.holder.isConnected) return;
  paintNewBuild(f, r);
}

/** Paints the build results (split from the scan so the screen can be checked with sample data). */
function paintNewBuild(f, r) {
  const n = (lvl) => r.checks.filter((c) => c.level === lvl).length;
  const found = [n('problem') && `${n('problem')} to fix`, n('attention') && `${n('attention')} to look at`, n('skipped') && `${n('skipped')} could not be checked`].filter(Boolean);
  f.status.textContent = n('problem') + n('attention') ? `${found.join(', ')}. Details below.` : `Nothing to fix${n('skipped') ? ` in what could be read (${n('skipped')} could not be checked)` : ''}. Run the tests below before it goes home.`;
  if (r.facts.laptop) f.holder.append(el('p', { className: 'lead note', textContent: 'This looks like a laptop, so the desktop-only checks (memory speed profile, memory slots, monitor port) are left out.' }));
  const act = (a) => {
    const label = { 'disk-management': r.platform === 'win32' ? 'Open Disk Management' : 'Open the disk tool', 'device-manager': 'Open Device Manager', stress: 'Processor stress test', memtest: 'Memory test', 'firmware-help': 'How to open the firmware settings', drivers: 'Updates and drivers' }[a];
    if (!label || (a === 'device-manager' && r.platform !== 'win32')) return '';
    const b = el('button', { className: 'ghost', textContent: label });
    b.onclick = async () => {
      try {
        if (a === 'disk-management' || a === 'device-manager') await api.buildOpen(a);
        else if (a === 'stress') show('hardware');
        else if (a === 'memtest') r.platform === 'win32' ? await api.crashMemtest() : showFiltered('isos', 'memtest');
        else if (a === 'firmware-help') openGuide('basics-firmware');
        else if (a === 'drivers') show('updates');
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    return b;
  };
  const list = el('div', { className: 'results' });
  for (const c of r.checks) {
    const body = el('div', {}, el('strong', { textContent: c.title }));
    if (c.message) body.append(el('p', { textContent: c.message }));
    if (c.items && c.items.length) body.append(el('ul', { className: 'found' }, ...c.items.map((t) => el('li', { textContent: t }))));
    const acts = (c.actions || []).map(act).filter(Boolean);
    if (acts.length) body.append(el('div', { className: 'toolbar' }, ...acts));
    list.append(el('div', { className: `result ${c.level}` }, el('div', { className: `icon ${c.level}`, textContent: ICONS[c.level] }), body));
  }
  f.holder.append(list);
  // The tests a build should pass before it goes home, in the order to run them.
  const steps = [
    ['Processor stress test', 'Every core at full load for 10 to 30 minutes. It should not freeze, and stay under about 90 °C.', () => show('hardware')],
    ['Memory test', r.platform === 'win32' ? 'Windows Memory Diagnostic checks the memory after a restart. For a longer test, MemTest86 from the ISO Library.' : 'MemTest86 or Memtest86+ from the ISO Library, started from a USB stick.', () => (r.platform === 'win32' ? api.crashMemtest() : showFiltered('isos', 'memtest'))],
    ['Drive health', 'Reads each drive\'s own health record and the battery, if there is one.', () => showPreview('health-report')],
    ['Updates and drivers', 'Install every system update and the graphics and chipset drivers.', () => show('updates')],
  ];
  const t = el('table');
  steps.forEach(([name, text, fn], i) => {
    const b = el('button', { className: 'ghost', textContent: 'Open' });
    b.onclick = () => Promise.resolve(fn()).catch((err) => migSafeStatus(errText(err)));
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: `${i + 1}. ${name}` }), el('br'), el('small', { textContent: text })), el('td', { className: 'act' }, b)));
  });
  f.holder.append(el('h2', { textContent: 'Then test it' }), t);
  syncButtons();
}

const NEW_BUILD_TOOL = ['New build check', 'For a newly built or upgraded desktop: memory running below its rated speed (XMP or EXPO off) or on one channel, the monitor in the motherboard port, missing graphics or chipset drivers, a new drive not set up, Secure Boot and TPM, and a wired network stuck at 100 Mbps.', () => showNewBuild()];
WIN_TOOLS.push(NEW_BUILD_TOOL);
LINUX_TOOLS.push(NEW_BUILD_TOOL);
