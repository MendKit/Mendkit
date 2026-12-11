'use strict';
const api = window.mendkit;
const $ = (sel) => document.querySelector(sel);
const el = (tag, props = {}, ...kids) => {
  const n = Object.assign(document.createElement(tag), props);
  // A box with only a placeholder still gets a name that screen readers say.
  if (props.placeholder && !props.ariaLabel && !props.title) n.setAttribute('aria-label', props.placeholder);
  // Links that act like buttons can be reached with Tab and opened with Enter.
  if (tag === 'a' && !props.href) {
    n.tabIndex = 0;
    n.setAttribute('role', 'link');
    n.addEventListener('keydown', (e) => e.key === 'Enter' && n.click());
  }
  for (const k of kids) n.append(k);
  return n;
};

const SCREENS = [
  { id: 'dashboard', name: 'Dashboard', simple: true },
  { id: 'repair', name: 'Repair', simple: false },
  { id: 'tools', name: 'Tools', simple: false },
  { id: 'migrate', name: 'Migrate', simple: true },
  { id: 'tweaks', name: 'Tweaks', simple: false },
  { id: 'updates', name: 'Updates', simple: true },
  { id: 'hardware', name: 'Hardware Tests', simple: true },
  { id: 'crash', name: 'Crash Analyzer', simple: true },
  { id: 'setup', name: 'Setup Profiles', simple: false },
  { id: 'drive', name: 'Backup & Erase', simple: false },
  { id: 'reinstall', name: 'Reinstall assistant', simple: false, hidden: true },
  { id: 'switch', name: 'Switch to Linux', simple: true, hidden: true },
  { id: 'isos', name: 'ISO Library', simple: true },
  { id: 'undo', name: 'Undo Center', simple: true },
  { id: 'guides', name: 'How-To Guides', simple: true },
  { id: 'checkin', name: 'Check-in', simple: false },
  { id: 'reports', name: 'Reports', simple: true },
  { id: 'permissions', name: 'Permissions', simple: true },
  { id: 'search', name: 'Search', simple: true, hidden: true },
];

// [bench-shop] Screens, Hardware Tests and Dashboard parts added by other files (benchtests.js, shopqueue.js, healthcheckin.js).
const EXTRA_SCREENS = {};
const HW_EXTRAS = [];
const DASH_EXTRAS = [];

const state = { mode: 'simple', screen: 'dashboard', info: null, catalog: null, running: false, toolStatus: null, symptoms: [], guide: null };

// The menu in sections, so a technician finds a screen by the job in hand. Technician mode names the
// sections; Simple mode only leaves a small gap between them. A screen not listed here goes under "More".
const NAV_GROUPS = [
  ['', ['dashboard']],
  ['Fix', ['repair', 'tools', 'tweaks', 'updates']],
  ['Test', ['hardware', 'crash']],
  ['Files and backups', ['migrate', 'drive', 'undo']],
  ['Shop', ['checkin', 'reports', 'setup', 'isos']],
  ['Help', ['guides', 'permissions']],
];

function renderNav() {
  const nav = $('#nav');
  nav.replaceChildren();
  const visible = SCREENS.filter((s) => !s.hidden && !(state.mode === 'simple' && !s.simple));
  const listed = new Set(NAV_GROUPS.flatMap(([, ids]) => ids));
  for (const [title, ids] of [...NAV_GROUPS, ['More', visible.filter((s) => !listed.has(s.id)).map((s) => s.id)]]) {
    const items = ids.map((id) => visible.find((s) => s.id === id)).filter(Boolean);
    if (!items.length) continue;
    if (nav.childNodes.length) nav.append(state.mode === 'technician' && title ? el('div', { className: 'nav-group', textContent: title }) : el('div', { className: 'nav-group gap', ariaHidden: 'true' }));
    for (const s of items) {
      const a = el('button', { type: 'button', textContent: s.name, className: 'nav-item' + (s.id === state.screen ? ' active' : '') + (s.soon ? ' soon' : '') });
      if (s.id === state.screen) a.setAttribute('aria-current', 'page');
      a.onclick = () => show(s.id);
      nav.append(a);
    }
  }
  $('#techToggle').checked = state.mode === 'technician';
  document.body.classList.toggle('simple', state.mode === 'simple');
  const badge = $('#adminBadge');
  const elevated = state.info && state.info.elevated;
  const posix = state.info && state.info.platform !== 'win32';
  badge.textContent = elevated ? 'Administrator' : posix ? 'Asks for password when needed' : 'Standard rights';
  badge.className = 'badge ' + (elevated || posix ? 'ok' : 'warn');
}

function show(id) {
  // A hardware test left running would keep the camera or microphone on and swallow every key press.
  if (hwStop) {
    hwStop();
    hwStop = null;
  }
  const s = SCREENS.find((x) => x.id === id);
  state.screen = !s || (state.mode === 'simple' && !s.simple) ? 'dashboard' : id;
  renderNav();
  // Counts screen draws, so a screen still reading data can tell it has been replaced and add nothing.
  state.shown = (state.shown || 0) + 1;
  const view = $('#view');
  view.replaceChildren();
  view.scrollTop = 0;
  const cur = SCREENS.find((x) => x.id === state.screen);
  if (cur.soon) {
    view.append(el('h1', { textContent: cur.name }), el('div', { className: 'placeholder', textContent: cur.soon }));
  } else if (cur.id === 'dashboard') renderDashboard(view);
  else if (cur.id === 'repair') renderRepair(view);
  else if (cur.id === 'search') renderSearch(view);
  else if (cur.id === 'updates') renderUpdates(view);
  else if (cur.id === 'guides') renderGuides(view);
  else if (cur.id === 'isos') renderIsos(view);
  else if (cur.id === 'hardware') renderHardware(view);
  else if (cur.id === 'setup') renderSetup(view);
  else if (cur.id === 'crash') renderCrash(view);
  else if (cur.id === 'drive') renderDrive(view);
  else if (cur.id === 'reinstall') renderReinstall(view);
  else if (cur.id === 'undo') renderUndo(view);
  else if (cur.id === 'tools') renderTools(view);
  else if (cur.id === 'tweaks') renderTweaks(view);
  else if (cur.id === 'migrate') renderMigrate(view);
  else if (cur.id === 'permissions') renderPermissions(view);
  else if (cur.id === 'switch') renderSwitch(view);
  else if (cur.id === 'checkin') renderCheckIn(view);
  else if (cur.id === 'reports') renderReports(view);
  else if (EXTRA_SCREENS[cur.id]) EXTRA_SCREENS[cur.id](view); // [bench-shop]
  if (state.online === false && ['tools', 'updates', 'isos', 'setup'].includes(state.screen)) view.prepend(el('div', { className: 'notice offline' }, el('span', { textContent: 'This computer has no internet connection. Installs, updates and downloads will fail until it is back. Repairs, hardware tests, migration, tweaks and erasing still work.' })));
}

function card(k, v, cls) {
  return el('div', { className: 'card' }, el('div', { className: 'k', textContent: k }), el('div', { className: 'v ' + (cls || ''), textContent: v }));
}

function adminNotice() {
  const btn = el('button', { textContent: 'Restart as administrator' });
  btn.onclick = async () => {
    btn.disabled = true;
    const r = await api.relaunchElevated();
    if (!r.ok) {
      btn.disabled = false;
      $('#runStatus').textContent = r.message;
    }
  };
  return el('div', { className: 'notice' }, el('span', { textContent: 'Most repair steps need administrator rights. Without them those steps are skipped.' }), btn);
}

/** A small line chart of one value over time. */
function sparkline(values) {
  const w = 140;
  const h = 30;
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
  svg.setAttribute('width', w);
  svg.setAttribute('height', h);
  svg.setAttribute('class', 'spark');
  svg.setAttribute('aria-hidden', 'true');
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, k) => `${(k / Math.max(1, values.length - 1)) * (w - 4) + 2},${h - 3 - ((v - min) / span) * (h - 6)}`);
  const line = document.createElementNS(NS, 'polyline');
  line.setAttribute('points', pts.join(' '));
  svg.append(line);
  return svg;
}

/** Health over time on the Dashboard: warnings from the trends, then a line per measure. */
function renderHealthHistory(slot, h) {
  slot.replaceChildren();
  for (const t of h.trends) {
    const b = el('button', { className: 'ghost', textContent: t.id === 'space' ? 'Free up space' : t.id === 'crashes' ? 'Crash Analyzer' : 'Back up now' });
    b.onclick = () => (t.id === 'space' ? (state.info.platform === 'win32' ? showWinSpace() : state.info.platform === 'darwin' ? showMacSpace() : showLinuxSpace()) : t.id === 'crashes' ? show('crash') : show('migrate'));
    slot.append(el('div', { className: `notice ${t.level === 'problem' ? 'bad' : ''}` }, el('span', {}, el('strong', { textContent: `${t.title}. ` }), t.message), ...(t.id === 'battery' || t.id === 'temperature' || t.id === 'wear' ? [] : [b])));
  }
  const hist = h.history;
  const rows = [
    ['Free space', 'freeGb', (v) => `${v} GB`],
    ['Battery capacity', 'batteryPercent', (v) => `${Math.round(v)}%`],
    ['SSD wear used', 'wear', (v) => `${Math.round(v)}%`],
    ['Drive read errors', 'driveErrors', (v) => String(v)],
    ['Crashes in 30 days', 'crashes', (v) => String(v)],
  ].map(([name, key, fmt]) => [name, hist.filter((x) => typeof x[key] === 'number').map((x) => ({ at: x.at, v: x[key] })), fmt]).filter(([, pts]) => pts.length);
  const details = el('details', {}, el('summary', { textContent: hist.length > 1 ? `Health over time: ${hist.length} daily records since ${new Date(hist[0].at).toLocaleDateString()}` : 'Health over time' }));
  if (hist.length < 2) details.append(el('p', { className: 'dim', textContent: 'MendKit writes down this computer\'s free space, drive health, battery capacity and crashes once a day while it is open. After a few days, changes show here and MendKit warns when something is getting worse.' }));
  else {
    const t = el('table', { className: 'trend' });
    for (const [name, pts, fmt] of rows) {
      const first = pts[0];
      const last = pts[pts.length - 1];
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: name })), el('td', { className: 'act' }, pts.length > 1 ? sparkline(pts.map((p) => p.v)) : ''), el('td', { textContent: pts.length > 1 ? `${fmt(first.v)} on ${new Date(first.at).toLocaleDateString()}, ${fmt(last.v)} now` : `${fmt(last.v)} now` })));
    }
    details.append(t);
  }
  if (h.trends.length) details.open = true;
  slot.append(details);
}

// ---------- Search everything ----------

/** Switches to Technician mode when a result needs a technician screen. */
async function ensureTechnician() {
  if (state.mode === 'technician') return;
  state.mode = (await api.setMode('technician')).mode;
}
/** Opens a screen and types the words into its own search box, so its list is filtered to them. */
async function showFiltered(id, words) {
  await ensureTechnician();
  show(id);
  setTimeout(() => {
    const box = $('#view').querySelector('input.search');
    if (box) {
      box.value = words;
      box.dispatchEvent(new Event('input'));
    }
  }, 300);
}

let searchIndex = null;
/** Everything that can be found, built once per mode change: fixes, steps, tools, guides, settings, screens. */
async function buildSearchIndex() {
  const items = [];
  const add = (kind, title, text, open, extra = {}) => items.push({ kind, title, text, open, ...extra });
  for (const s of state.symptoms) add('Fix a problem', s.label, s.description, () => showPreview(s.recipe, s.label), { weight: 6 });
  const viaSymptom = new Set(state.symptoms.map((s) => s.recipe));
  for (const r of state.catalog.recipes) if (!viaSymptom.has(r.id)) add('Fix a problem', r.name, r.description, () => showPreview(r.id), { weight: 4 });
  const tools = [...ALL_TOOLS, ...(state.info.platform === 'win32' ? WIN_TOOLS : state.info.platform === 'darwin' ? MAC_TOOLS : LINUX_TOOLS)];
  // A tool can carry search words as a fourth item: [name, description, open function, keywords].
  for (const [name, desc, fn, keywords] of tools) add('Repair tools', name, desc, () => fn(), { weight: 5, keywords });
  add('Repair tools', 'Remote access audit', 'Scans for remote-control programs that phone and pop-up scammers ask people to install, and removes the ones you choose.', () => showRemoteAudit(), { weight: 5, keywords: 'scam scammer teamviewer anydesk' });
  add('Repair tools', 'Is this computer worth fixing?', 'Keep, upgrade or replace verdict from the memory, drive, age, battery and Windows 11 readiness.', () => run(async () => showResults(await api.advisor())), { weight: 3, keywords: 'replace upgrade old' });
  for (const c of state.catalog.commands) add('Single repair steps', c.name, c.description, () => showFiltered('repair', c.name), { weight: 1 });
  for (const sc of SCREENS) if (!sc.hidden && sc.id !== 'search') add('Screens', sc.name, '', () => (sc.simple ? show(sc.id) : ensureTechnician().then(() => show(sc.id))), { weight: 2 });
  for (const t of state.catalog.tools ?? []) add('Free tools to install', t.name, `${t.job ?? ''}. ${t.description ?? ''}`, () => showFiltered('tools', t.name));
  try {
    const guides = await api.guides();
    const mine = { win32: /Windows/, darwin: /mac/i, linux: /Linux|Ubuntu|Fedora|Mint/ }[state.info.platform];
    for (const g of guides) {
      if (mine && g.systems && !mine.test(g.systems)) continue;
      const body = (g.sections ?? []).map((sec) => `${sec.heading ?? ''} ${(sec.steps ?? []).map((x) => (typeof x === 'string' ? x : `${x.t ?? ''} ${x.tip ?? ''} ${x.see ?? ''}`)).join(' ')}`).join(' ');
      add('How-to guides', g.title, g.summary ?? '', () => {
        state.guide = g.id;
        show('guides');
      }, { keywords: body });
    }
  } catch {
    /* guides not available */
  }
  try {
    const tw = await api.tweaks();
    for (const t of tw.tweaks ?? tw ?? []) add('Settings you can undo', t.name ?? t.title, t.description ?? '', () => showFiltered('tweaks', t.name ?? t.title));
  } catch {
    /* no tweaks */
  }
  searchIndex = items.map((i) => MendKitSearch.prepare(i));
  return searchIndex;
}

const SEARCH_ORDER = ['Fix a problem', 'Repair tools', 'How-to guides', 'Single repair steps', 'Settings you can undo', 'Free tools to install', 'Screens'];
async function renderSearch(view) {
  const q = state.searchQuery || '';
  view.append(el('h1', { textContent: q ? `Results for "${q}"` : 'Search' }));
  if (!q.trim()) return view.append(el('p', { className: 'lead', textContent: 'Type a word or a problem in the box at the top left, such as printer, pop-ups, slow, wifi or deleted photos.' }));
  const index = searchIndex ?? (await buildSearchIndex());
  if (state.screen !== 'search') return;
  const found = MendKitSearch.search(index, q);
  if (!found.length) return view.append(el('p', { className: 'lead', textContent: 'Nothing matches. Try another word for the problem, such as "internet" for wifi, or browse the Repair screen.' }));
  view.append(el('p', { className: 'lead', textContent: `${found.length} result${found.length === 1 ? '' : 's'}. The best match for the problem is usually in "Fix a problem" or "Repair tools".` }));
  for (const kind of SEARCH_ORDER) {
    const group = found.filter((f) => f.kind === kind);
    if (!group.length) continue;
    view.append(el('h2', { textContent: `${kind} (${group.length})` }));
    const t = el('table');
    const rowFor = (f) => {
      const b = el('button', { className: 'ghost', textContent: kind === 'Fix a problem' ? 'Start' : 'Open' });
      b.onclick = () => f.open();
      const desc = f.text ? (f.text.length > 220 ? `${f.text.slice(0, 217)}...` : f.text) : '';
      return el('tr', {}, el('td', {}, el('strong', { textContent: f.title }), desc ? el('br') : '', desc ? el('small', { textContent: desc }) : ''), el('td', { className: 'act' }, b));
    };
    const first = group.slice(0, 6);
    first.forEach((f) => t.append(rowFor(f)));
    view.append(t);
    if (group.length > first.length) {
      const more = el('button', { className: 'ghost', textContent: `Show all ${group.length}` });
      more.onclick = () => {
        group.slice(6).forEach((f) => t.append(rowFor(f)));
        more.remove();
      };
      view.append(el('div', { className: 'toolbar' }, more));
    }
  }
}

{
  const box = $('#globalSearch');
  let timer = null;
  box.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      state.searchQuery = box.value;
      if (box.value.trim()) show('search');
      else if (state.screen === 'search') show('dashboard');
    }, 180);
  };
  box.onkeydown = (e) => {
    if (e.key === 'Escape') {
      box.value = '';
      box.oninput();
      box.blur();
    }
  };
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      box.focus();
      box.select();
    }
  });
}

function renderDashboard(view) {
  const i = state.info;
  view.append(el('h1', { textContent: 'Dashboard' }), el('p', { className: 'lead', textContent: state.mode === 'simple' ? 'Choose what is wrong, or let MendKit check and clean up the whole computer.' : 'A quick look at this computer.' }));
  if (typeof drivesDashboardNotice === 'function') drivesDashboardNotice(view); // drives-usb: a failing drive, said first
  if (i.platform === 'win32') {
    const slot = el('div');
    view.append(slot);
    api.windowsEol().then((e) => {
      if (!e || e.state === 'ok' || !slot.isConnected) return;
      const date = (d) => new Date(d + 'T12:00:00').toLocaleDateString();
      const up = el('button', { className: 'ghost', textContent: 'Windows 11 upgrade' });
      up.onclick = () => showWinUpgrade();
      if (e.esuEnds) {
        const b = el('button', { className: 'ghost', textContent: 'Switch to Linux' });
        b.onclick = () => show('switch');
        slot.append(el('div', { className: 'notice' }, el('span', { textContent: `Windows 10 stopped getting regular security updates on ${date(e.ends)}. Extended Security Updates keep it safe until ${date(e.esuEnds)} if it is enrolled (Settings, Windows Update). Upgrade to Windows 11 if this computer qualifies, or switch it to Linux.` }), up, b));
      } else slot.append(el('div', { className: 'notice' }, el('span', { textContent: `${e.name} ${e.state === 'ended' ? 'stopped getting' : 'stops getting'} security updates on ${date(e.ends)}. Install the newest version of Windows 11 from Windows Update.` }), up));
    }).catch(() => {});
  }
  if (i.platform === 'linux') {
    const slot = el('div');
    view.append(slot);
    api.linuxEol().then((e) => {
      if (!e || e.state === 'ok' || !slot.isConnected) return;
      const b = el('button', { className: 'ghost', textContent: 'Upgrade' });
      b.onclick = () => {
        if (state.mode !== 'technician') {
          state.mode = 'technician';
          api.setMode('technician');
        }
        show('repair');
        showLinuxUpgrade();
      };
      slot.append(el('div', { className: 'notice' }, el('span', { textContent: `${e.name} ${e.state === 'ended' ? 'no longer gets security updates (support ended' : 'stops getting security updates soon (on'} ${new Date(e.ends + 'T12:00:00').toLocaleDateString()}). ${e.advice}` }), b));
    }).catch(() => {});
  }
  if (i.platform === 'darwin') {
    const slot = el('div');
    view.append(slot);
    api.permList().then((list) => {
      const missing = list.filter((p) => p.required && p.state === 'denied');
      if (!missing.length || !slot.isConnected) return;
      const b = el('button', { className: 'ghost', textContent: 'Set up permissions' });
      b.onclick = () => show('permissions');
      slot.append(el('div', { className: 'notice' }, el('span', { textContent: `MendKit is missing ${missing.map((p) => p.name).join(' and ')}, so some repairs and transfers cannot reach every file.` }), b));
    }).catch(() => {});
  }
  const cards = el('div', { className: 'cards' });
  cards.append(card('Computer', i.hostname), card('System', i.osName), card('Processor', i.cpu), card('Memory', i.memoryGb + ' GB'));
  if (i.diskFreeGb !== null) {
    const low = i.diskFreeGb / i.diskTotalGb < 0.1;
    cards.append(card('System drive', `${i.diskFreeGb} GB free of ${i.diskTotalGb} GB`, low ? 'warn' : ''));
  }
  // Drive health takes a moment to read on Windows, so it is added when it arrives and kept for later visits.
  const driveCards = (list) => {
    const after = cards.querySelector('.card.last') || null;
    for (const d of list) cards.insertBefore(card(`${d.type || 'Drive'}: ${d.name}`, d.health, d.health === 'Healthy' ? 'good' : 'bad'), after);
  };
  if (state.drives) driveCards(state.drives);
  else
    api.systemDrives().then((list) => {
      state.drives = list;
      if (cards.isConnected) driveCards(list);
    });
  api.history().then((h) => {
    if (!cards.isConnected || !h.entries.length) return;
    const last = h.entries.find((e) => e.kind === 'recipe');
    if (!last) return;
    const c = card('Last serviced', `${new Date(last.startedAt).toLocaleDateString()}: ${last.title}`, last.overall === 'good' ? 'good' : 'warn');
    c.classList.add('last');
    cards.append(c);
  });
  // Simple mode puts the fixes first and this computer's details after them; Technician mode the other way round.
  const simple = state.mode === 'simple';
  const facts = el('div', { className: 'dash-facts' });
  const fixes = el('div', { className: 'dash-fixes' });
  const later = el('div', { className: 'dash-later' });
  view.append(...(simple ? [fixes, facts, later] : [facts, fixes, later]));
  if (simple) facts.append(el('h2', { textContent: 'This computer' }));
  facts.append(cards);
  const specsBtn = el('button', { className: 'ghost', textContent: 'View all specs and temperatures' });
  const specsBox = el('div', { id: 'specs', hidden: true });
  specsBtn.onclick = () => {
    specsBox.hidden = !specsBox.hidden;
    specsBtn.textContent = specsBox.hidden ? 'View all specs and temperatures' : 'Hide specs and temperatures';
    if (!specsBox.hidden) loadSpecs(specsBox);
  };
  const helpBtn = el('button', { className: 'ghost', textContent: 'Get help' });
  helpBtn.onclick = () => showHelp();
  facts.append(el('div', { className: 'specs-bar toolbar' }, specsBtn, helpBtn), specsBox);
  if (i.platform === 'win32' && !i.elevated) (simple ? fixes : facts).append(adminNotice());
  const healthSlot = el('div');
  facts.append(healthSlot);
  api.healthHistory().then((h) => {
    if (healthSlot.isConnected) renderHealthHistory(healthSlot, h);
  }).catch(() => {});

  const std = state.catalog.recipes.find((r) => r.id === 'standard-service');
  if (std) {
    const btn = el('button', { className: 'big run', textContent: 'Fix my computer' });
    btn.onclick = () => showPreview(std.id);
    fixes.append(
      el('div', { className: 'hero' },
        el('div', {}, el('strong', { textContent: std.name }), el('p', { textContent: `${std.description} About ${std.typicalMinutes} minutes. You can keep using the computer while it runs.` })),
        btn),
    );
  }
  // Symptom picker: choose what is wrong and MendKit runs the matching checks and fixes.
  if (state.symptoms.length) {
    const grid = el('div', { className: 'symptoms' });
    for (const s of state.symptoms) {
      const b = el('button', { className: 'ghost run symptom', title: `${s.description} About ${s.minutes} min.` }, el('strong', { textContent: s.label }), el('small', { textContent: s.description }));
      b.onclick = () => showPreview(s.recipe, s.label);
      grid.append(b);
    }
    fixes.append(el('h2', { textContent: 'What is the problem?' }), grid);
  }
  const adv = el('button', { className: 'ghost run', textContent: 'Check this computer' });
  adv.onclick = () => run(async () => showResults(await api.advisor()));
  later.append(el('div', { className: 'hero slim' }, el('div', {}, el('strong', { textContent: 'Is this computer worth fixing?' }), el('p', { textContent: 'Looks at memory, drive type, age, battery and Windows 11 readiness, and gives a keep, upgrade or replace verdict. Changes nothing.' })), adv));
  const audit = el('button', { className: 'ghost', textContent: 'Check for remote access' });
  audit.onclick = () => showRemoteAudit();
  later.append(el('div', { className: 'hero slim' }, el('div', {}, el('strong', { textContent: 'Did someone connect to this computer?' }), el('p', { textContent: 'Scans for remote-control programs, which phone and pop-up scammers ask people to install. Shows what it finds first; nothing is removed unless you choose it.' })), audit));
  const viaSymptom = new Set(state.symptoms.map((s) => s.recipe));
  const quick = el('div', { className: 'cards' });
  for (const r of state.catalog.recipes.filter((x) => x.id !== 'standard-service' && x.simpleMode && !viaSymptom.has(x.id))) {
    const b = el('button', { className: 'ghost run', textContent: 'Run' });
    b.onclick = () => showPreview(r.id);
    quick.append(el('div', { className: 'card' }, el('div', { className: 'v', textContent: r.name }), el('p', { className: 'lead', textContent: r.description }), b));
  }
  later.append(el('h2', { textContent: 'Other fixes' }), quick);
  for (const f of DASH_EXTRAS) f({ view, facts, fixes, later }); // [bench-shop]
  syncButtons();
}

let tempTimer = null;

async function paintTemps(box) {
  const r = await api.temps();
  if (!box.isConnected) return;
  box.replaceChildren();
  const cards = el('div', { className: 'cards' });
  for (const t of r.temps) {
    const f = Math.round(t.celsius * 9 / 5 + 32);
    cards.append(card(t.name, `${Math.round(t.celsius)} \u00b0C / ${f} \u00b0F`, t.celsius >= 90 ? 'bad' : t.celsius >= 75 ? 'warn' : 'good'));
  }
  if (r.temps.length) box.append(cards);
  else if (!r.note) box.append(el('p', { className: 'lead', textContent: 'No temperature readings are available yet.' }));
  if (r.note) box.append(el('p', { className: 'lead note', textContent: r.note }));
}

async function loadSpecs(box) {
  clearInterval(tempTimer);
  box.replaceChildren(el('p', { className: 'lead', textContent: 'Reading hardware details...' }));
  const tempBox = el('div');
  const sections = await api.specs();
  if (!box.isConnected || box.hidden) return;
  box.replaceChildren(el('h2', { textContent: 'Temperatures' }), tempBox);
  await paintTemps(tempBox);
  tempTimer = setInterval(() => {
    if (!tempBox.isConnected || box.hidden) return clearInterval(tempTimer);
    paintTemps(tempBox);
  }, 10000);
  for (const s of sections) {
    const t = el('table', { className: 'spec' });
    for (const r of s.rows) t.append(el('tr', {}, el('th', { textContent: r.k }), el('td', { textContent: r.v })));
    box.append(el('h2', { textContent: s.title }), t);
  }
}

function renderRepair(view) {
  view.append(el('h1', { textContent: 'Repair' }), el('p', { className: 'lead', textContent: 'Recipes run their steps in order. Single commands run on their own.' }));
  if (state.info.platform === 'win32' && !state.info.elevated) view.append(adminNotice());
  const override = el('input', { type: 'checkbox', id: 'override' });
  // The search and the jump links stay at the top while the long lists scroll.
  const jump = (label, id) => {
    const b = el('button', { className: 'chip', textContent: label });
    b.onclick = () => scrollToEl(view.querySelector(`#${id}`));
    return b;
  };
  view.append(el('div', { className: 'toolbar' }, searchBar(view, 'Search tools, recipes and commands'), el('span', { className: 'jump' }, jump('Tools', 'rp-tools'), jump('Recipes', 'rp-recipes'), jump('Single commands', 'rp-commands'))), noMatch());
  const feature = (title, text, btn) => el('div', { className: 'hero slim' }, el('div', {}, el('strong', { textContent: title }), el('p', { textContent: text })), btn);
  const auditBtn = el('button', { className: 'ghost', textContent: 'Open' });
  auditBtn.onclick = () => showRemoteAudit();
  view.append(feature('Remote access audit', 'Scans installed programs, running programs, services, Program Files and every user\'s AppData, Downloads, Desktop and Documents for remote-control tools, then lets you choose which to remove.', auditBtn));
  const reBtn = el('button', { className: 'ghost', textContent: 'Open' });
  reBtn.onclick = () => show('reinstall');
  view.append(feature('Reinstall assistant', 'When repairs do not hold, reinstall the system over itself and keep files, apps and settings. MendKit checks the computer is ready and walks you through it.', reBtn));
  if (state.info.platform === 'win32') {
    const swBtn = el('button', { className: 'ghost', textContent: 'Open' });
    swBtn.onclick = () => show('switch');
    view.append(feature('Switch to Linux', 'For computers that cannot run Windows 11. Checks the hardware, lists what replaces each app, and walks through backing up and installing Linux Mint.', swBtn));
  }
  view.append(el('h2', { id: 'rp-tools', textContent: 'Cleanup and recovery' }));
  const at = el('table', { className: 'searchable' });
  at.id = 'allTools';
  for (const [name, desc, fn] of ALL_TOOLS) {
    const b = el('button', { className: 'ghost', textContent: 'Open' });
    b.onclick = () => fn();
    at.append(el('tr', { className: 'searchable' }, el('td', {}, el('strong', { textContent: name }), el('br'), el('small', { textContent: desc })), el('td', { className: 'act' }, b)));
  }
  view.append(at);
  if (state.info.platform === 'darwin') {
    view.append(el('h2', { textContent: 'Mac tools' }));
    const mt = el('table', { className: 'searchable' });
    for (const [name, desc, fn] of MAC_TOOLS) {
      const b = el('button', { className: 'ghost', textContent: 'Open' });
      b.onclick = () => fn();
      mt.append(el('tr', { className: 'searchable' }, el('td', {}, el('strong', { textContent: name }), el('br'), el('small', { textContent: desc })), el('td', { className: 'act' }, b)));
    }
    view.append(mt);
  }
  if (state.info.platform === 'win32') {
    view.append(el('h2', { textContent: 'Windows tools' }));
    const wt = el('table', { className: 'searchable' });
    wt.id = 'winTools';
    for (const [name, desc, fn] of WIN_TOOLS) {
      const b = el('button', { className: 'ghost', textContent: 'Open' });
      b.onclick = () => fn();
      wt.append(el('tr', { className: 'searchable' }, el('td', {}, el('strong', { textContent: name }), el('br'), el('small', { textContent: desc })), el('td', { className: 'act' }, b)));
    }
    view.append(wt);
  }
  if (state.info.platform === 'linux') {
    view.append(el('h2', { textContent: 'Linux tools' }));
    const lt = el('table', { className: 'searchable' });
    for (const [name, desc, fn] of LINUX_TOOLS) {
      const b = el('button', { className: 'ghost', textContent: 'Open' });
      b.onclick = () => fn();
      lt.append(el('tr', { className: 'searchable' }, el('td', {}, el('strong', { textContent: name }), el('br'), el('small', { textContent: desc })), el('td', { className: 'act' }, b)));
    }
    view.append(lt);
  }
  view.append(el('h2', { id: 'rp-recipes', textContent: 'Recipes' }));
  const rt = el('table', { className: 'searchable' });
  for (const r of state.catalog.recipes) {
    const b = el('button', { className: 'ghost run', textContent: 'Run' });
    b.onclick = () => showPreview(r.id, null, override.checked);
    rt.append(el('tr', { className: 'searchable' },
      el('td', {}, el('strong', { textContent: r.name }), el('br'), el('small', { textContent: `${r.description} ${r.steps.length} steps, about ${r.typicalMinutes} min.` })),
      el('td', { className: 'act' }, b)));
  }
  view.append(rt, el('label', { className: 'switch' }, override, 'Continue even if a restore point cannot be created'));

  view.append(el('h2', { id: 'rp-commands', textContent: 'Single commands' }));
  const ct = el('table', { className: 'searchable' });
  ct.append(el('tr', {}, el('th', { textContent: 'Command' }), el('th', { textContent: 'Time' }), el('th')));
  for (const c of state.catalog.commands) {
    const b = el('button', { className: 'ghost run', textContent: 'Run' });
    // Commands that change settings or delete something ask first; the rest run straight away.
    b.onclick = () => (isRisky(c) ? confirmFirst(b, safetyQuestion(c), () => run(() => api.runCommand(c.id, true, override.checked))) : run(() => api.runCommand(c.id)));
    const name = el('td', {}, el('strong', { textContent: c.name }));
    if (c.safety.level === 'change') name.append(el('span', { className: 'tag hot', textContent: 'changes settings' }));
    if (c.safety.level === 'remove') name.append(el('span', { className: 'tag hot', textContent: 'deletes' }));
    if (c.admin) name.append(el('span', { className: 'tag', textContent: 'admin' }));
    if (c.needsRestart) name.append(el('span', { className: 'tag', textContent: 'restart' }));
    name.append(el('br'), el('small', { textContent: c.description }));
    ct.append(el('tr', { className: 'searchable' }, name, el('td', { className: 'nowrap dim', textContent: `~${c.typicalMinutes} min` }), el('td', { className: 'act' }, b)));
  }
  view.append(ct);
  syncButtons();
}

/** Check-in form, open check-ins, and the before/after speed score. */
async function renderCheckIn(view) {
  view.append(el('h1', { textContent: 'Check-in' }), el('p', { className: 'lead', textContent: 'Write down who left the computer and why, and measure its speed. Then open the job to take a snapshot of how it came in, run the hand-back checks when the work is done, and print the job report for the customer.' }));
  const input = (label, opts = {}) => {
    const i = opts.area ? el('textarea', { className: 'text', rows: 3 }) : el('input', { className: 'text', type: opts.type || 'text' });
    const row = el('label', { className: 'field' }, el('span', { textContent: label }), i);
    return [row, i];
  };
  const [nameRow, name] = input('Customer name');
  const [phoneRow, phone] = input('Phone', { type: 'tel' });
  const [mailRow, mail] = input('Email', { type: 'email' });
  const [devRow, dev] = input('Computer (make, model, colour)');
  const [probRow, prob] = input('What is wrong, in their words', { area: true });
  const [accRow, acc] = input('Left with it (charger, bag, mouse)');
  const [condRow, cond] = input('Condition (scratches, cracks, missing keys)', { area: true });
  const [noteRow, note] = input('Notes', { area: true });
  dev.value = `${state.info.hostname}: ${state.info.osName}`;
  const backup = el('input', { type: 'checkbox', checked: true });
  const save = el('button', { className: 'big run', textContent: 'Check in and measure speed' });
  const form = el('div', { className: 'form' }, nameRow, phoneRow, mailRow, devRow, probRow, accRow, condRow, noteRow, el('label', { className: 'check' }, backup, ' The customer agrees to a backup of their files if the work needs one'), el('div', { className: 'result-foot' }, save));
  view.append(el('h2', { textContent: 'New check-in' }), form, el('p', { className: 'dim', textContent: 'The speed test takes about 10 seconds: it writes and deletes a 256 MB test file, times the processor, and counts memory, free space and start-up programs. Kept on this computer only.' }));
  const listBox = el('div');
  view.append(el('h2', { textContent: 'Check-ins' }), listBox);
  const draw = async () => {
    const list = await api.checkinList();
    listBox.replaceChildren();
    if (!list.length) return listBox.append(el('div', { className: 'placeholder', textContent: 'No check-ins yet. When a customer leaves a computer, fill in the form above.' }));
    const t = el('table');
    for (const c of list) {
      const after = el('button', { className: 'ghost run', textContent: c.after ? 'Measure again' : 'Measure after' });
      after.onclick = () => run(async () => {
        migSafeStatus('Measuring...');
        await api.checkinMeasure(c.id, 'after');
        migSafeStatus('Measured.');
        show('checkin');
      });
      const job = el('button', { textContent: 'Open job' });
      job.onclick = () => showJob(c.id);
      const print = el('button', { className: 'ghost', textContent: 'Print' });
      print.onclick = () => api.checkinPrint(c.id).catch((e) => migSafeStatus(errText(e)));
      const del = twoStep('Delete', 'Deletes this check-in, its job notes and its snapshots from this computer. The customer\'s files are not touched. It cannot be undone.', async () => {
        await api.checkinDelete(c.id, true);
        draw();
      });
      const score = c.beforeScore ? `${c.beforeScore.score}${c.afterScore ? ` \u2192 ${c.afterScore.score}` : ''}` : 'not measured';
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: c.customer.name }), el('br'), el('small', { textContent: `${new Date(c.created).toLocaleDateString()}: ${c.device}${c.problem ? `. ${c.problem.slice(0, 120)}` : ''}` })), el('td', { textContent: `Speed ${score}` }), el('td', { className: 'act' }, job, after, print, del)));
    }
    listBox.append(t);
  };
  save.onclick = () => run(async () => {
    const c = await api.checkinSave({ customer: { name: name.value, phone: phone.value, email: mail.value }, device: dev.value, problem: prob.value, accessories: acc.value, condition: cond.value, notes: note.value, backupOk: backup.checked });
    migSafeStatus('Saved. Measuring speed...');
    const m = await api.checkinMeasure(c.id, 'before');
    migSafeStatus(`Checked in. Speed score ${m.beforeScore.score} out of 100. Take the snapshot next, before you change anything.`);
    showJob(c.id);
  });
  draw();
}

async function renderReports(view) {
  const open = el('button', { className: 'ghost', textContent: 'Open logs folder' });
  open.onclick = () => api.openLogs();
  const hist = await api.history();
  const m = hist.machine;
  const who = [m.maker, m.model].filter(Boolean).join(' ');
  const exp = el('button', { className: 'ghost', textContent: 'Export job history (CSV)' });
  exp.onclick = async () => {
    const f = await api.historyExport();
    if (f) migSafeStatus(`Job history saved to ${f}`);
  };
  if (state.screen !== 'reports') return;
  view.append(el('h1', { textContent: 'Reports' }), el('p', { className: 'lead', textContent: `Every run on this computer is saved with its full output.${who || m.serial ? ` This computer: ${who || 'unknown model'}${m.serial ? `, serial ${m.serial}` : ''}.` : ''}` }), el('div', { className: 'toolbar' }, open, exp));
  const list = await api.reports();
  if (state.screen !== 'reports' || !view.isConnected) return;
  if (!list.length) return view.append(el('div', { className: 'placeholder', textContent: 'Nothing has been run yet. Every repair, check and install you run is listed here with its results.' }));
  const t = el('table');
  t.append(el('tr', {}, el('th', { textContent: 'When' }), el('th', { textContent: 'Job' }), el('th', { textContent: 'Result' }), el('th')));
  for (const r of list) {
    const ok = r.steps.filter((s) => s.status === 'ok').length;
    const acts = el('td', { className: 'act' });
    const v = el('button', { className: 'ghost', textContent: 'View results' });
    v.onclick = () => showResults(r);
    acts.append(v);
    if (state.mode === 'technician') {
      const b = el('button', { className: 'ghost', textContent: 'View log' });
      b.onclick = () => showLog(r);
      acts.append(' ', b);
    }
    const res = state.mode === 'simple' ? HEADLINES[r.overall || 'attention'] : `${r.outcome}, ${ok} of ${r.steps.length} steps OK${r.needsRestart ? ', restart needed' : ''}`;
    t.append(el('tr', {},
      el('td', { className: 'nowrap dim', textContent: new Date(r.startedAt).toLocaleString() }),
      el('td', { textContent: r.title }),
      el('td', { textContent: res, className: (r.overall ? r.overall === 'good' : r.outcome === 'completed' && ok === r.steps.length) ? 'good' : 'warn' }),
      acts));
  }
  view.append(t);
}

/** Preview: says in plain words what a recipe will do, before anything runs. */
function showPreview(recipeId, label, overrideGates) {
  const r = state.catalog.recipes.find((x) => x.id === recipeId);
  if (!r) return;
  const view = $('#view');
  view.replaceChildren();
  const needsAdmin = r.detail.some((d) => d.admin);
  const restart = r.detail.some((d) => d.needsRestart);
  view.append(el('h1', { textContent: label ? `${label}: ${r.name}` : r.name }), el('p', { className: 'lead', textContent: `${r.description} ${r.detail.length} step${r.detail.length === 1 ? '' : 's'}, about ${r.typicalMinutes} minutes. Nothing has run yet.` }));
  if (needsAdmin && state.info.platform === 'win32' && !state.info.elevated) view.append(adminNotice());
  if (restart) view.append(el('div', { className: 'notice' }, el('span', { textContent: 'The computer will need a restart afterwards to finish these changes.' })));
  const list = el('ol', { className: 'guide preview' });
  for (const d of r.detail) {
    const li = el('li', {}, el('strong', { textContent: d.name }), ` (about ${d.minutes} min)`);
    if (d.gate) li.append(el('span', { className: 'tag', textContent: 'must succeed to continue' }));
    if (d.needsRestart) li.append(el('span', { className: 'tag', textContent: 'restart' }));
    if (d.admin && state.mode === 'technician') li.append(el('span', { className: 'tag', textContent: 'admin' }));
    if (isRisky(d)) li.append(el('span', { className: 'tag hot', textContent: d.safety.level === 'remove' ? 'deletes' : 'changes settings' }));
    li.append(el('br'), el('span', { className: 'dim', textContent: d.description }));
    // Steps that change settings or delete something say so here, before anything runs, with the way back.
    if (isRisky(d)) li.append(el('span', { className: 'step-risk' }, d.safety.warn || '', el('span', { className: 'dim', textContent: `To undo: ${d.safety.undo}` })));
    list.append(li);
  }
  const after = el('select', { className: 'text' }, el('option', { value: '', textContent: 'When it finishes: do nothing' }), el('option', { value: 'restart', textContent: 'When it finishes: restart the computer' }), el('option', { value: 'shutdown', textContent: 'When it finishes: shut down' }));
  const start = el('button', { className: 'big run', textContent: 'Start' });
  start.onclick = () => run(async () => {
    const summary = await api.runRecipe(r.id, !!overrideGates);
    showResults(summary);
    if (after.value && summary.outcome === 'completed') {
      await api.power(after.value);
      const cancel = el('button', { textContent: 'Cancel it' });
      cancel.onclick = async () => {
        await api.power('cancel');
        note.remove();
      };
      const note = el('div', { className: 'notice' }, el('span', { textContent: `The computer will ${after.value === 'restart' ? 'restart' : 'shut down'} in one minute.` }), cancel);
      $('#view').prepend(note);
    }
  });
  const back = el('button', { className: 'ghost', textContent: 'Back' });
  back.onclick = () => show(state.screen);
  view.append(el('h2', { textContent: 'What it will do, in order' }), list, el('div', { className: 'result-foot' }, start, ...(state.info.platform === 'win32' ? [after] : []), back), el('p', { className: 'lead note', textContent: 'You can leave it to run. MendKit shows a notification when it finishes if its window is not in front.' }));
  if (state.mode === 'technician') {
    const img = el('a', { className: 'link', textContent: 'Make a full backup image first' });
    img.onclick = () => show('drive');
    view.append(el('p', { className: 'lead note' }, img));
  }
  view.scrollTop = 0;
  syncButtons();
}

/** "Get help": pass the report to a technician and start a remote support session. */
async function showHelp(logFile) {
  const view = $('#view');
  const info = await api.helpInfo();
  view.replaceChildren();
  const c = info.contact;
  view.append(el('h1', { textContent: 'Get help' }), el('p', { className: 'lead', textContent: 'Send what MendKit found to a technician, and let them connect to this computer if you both agree.' }));
  if (c.name || c.email || c.phone) view.append(el('div', { className: 'card' }, el('div', { className: 'k', textContent: 'Your technician' }), el('div', { className: 'v', textContent: [c.name, c.phone, c.email].filter(Boolean).join('  |  ') })));
  else view.append(el('p', { className: 'lead note', textContent: 'No technician contact is saved yet. You can still email the report to anyone you choose.' }));
  const text = await api.helpText(logFile);
  const mail = el('button', { textContent: 'Email this report' });
  mail.onclick = () => api.helpEmail(logFile);
  const copy = el('button', { className: 'ghost', textContent: 'Copy report text' });
  copy.onclick = async () => {
    await navigator.clipboard.writeText(text);
    migSafeStatus('Report text copied. Paste it into a message to your technician.');
  };
  view.append(el('h2', { textContent: '1. Send the report' }), el('p', { className: 'lead', textContent: 'Email opens a draft in your own mail program. Nothing is sent until you press Send.' }), el('div', { className: 'toolbar' }, mail, copy), el('pre', { className: 'report-text', textContent: text }));
  view.append(el('h2', { textContent: '2. Remote support' }));
  if (info.rustdesk) {
    const rd = el('button', { textContent: 'Open RustDesk' });
    rd.onclick = () => api.helpRustdesk();
    view.append(el('p', { className: 'lead', textContent: 'Open RustDesk and read the ID and one-time password on its left side to your technician. You can watch everything they do and close the connection at any time.' }), el('div', { className: 'toolbar' }, rd));
  } else if (info.canInstallRustdesk) {
    const ins = el('button', { className: 'run', textContent: 'Install RustDesk' });
    ins.onclick = () => run(async () => {
      await api.helpInstallRustdesk();
      showHelp(logFile);
    });
    view.append(el('p', { className: 'lead', textContent: 'RustDesk is a free remote support program. It is not installed on this computer yet.' }), el('div', { className: 'toolbar' }, ins));
  } else view.append(el('p', { className: 'lead', textContent: 'RustDesk is not installed. Download it from rustdesk.com.' }));
  view.append(el('div', { className: 'notice' }, el('span', { textContent: 'Only share the ID and password with someone you contacted yourself. A caller or pop-up that asks you to install a remote tool is a scam.' })));
  if (state.mode === 'technician') {
    const f = (ph, v) => el('input', { type: 'text', className: 'text', placeholder: ph, value: v });
    const [n, ph, em] = [f('Name or shop', c.name), f('Phone', c.phone), f('Email', c.email)];
    const save = el('button', { className: 'ghost', textContent: 'Save contact' });
    save.onclick = async () => {
      try {
        await api.helpSetContact({ name: n.value, phone: ph.value, email: em.value });
        showHelp(logFile);
      } catch (err) {
        migSafeStatus(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      }
    };
    view.append(el('h2', { textContent: 'Technician contact (Technician mode)' }), el('div', { className: 'toolbar' }, n, ph, em, save));
  }
  const back = el('button', { className: 'ghost', textContent: 'Back to Dashboard' });
  back.onclick = () => show('dashboard');
  view.append(el('div', { className: 'result-foot' }, back));
  view.scrollTop = 0;
  syncButtons();
}

/** Scrolls a part of the screen into view, without the glide when the system asks for less motion. */
function scrollToEl(node) {
  if (node) node.scrollIntoView({ behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' });
}

/** A search box that hides the rows (and empty groups) of the screen's tables that do not match. */
function searchBar(view, placeholder) {
  const input = el('input', { type: 'search', className: 'text search', placeholder });
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    for (const row of view.querySelectorAll('tr.searchable')) row.hidden = !!q && !row.textContent.toLowerCase().includes(q);
    for (const t of view.querySelectorAll('table.searchable')) {
      const any = [...t.querySelectorAll('tr.searchable')].some((r) => !r.hidden);
      t.hidden = !any;
      const head = t.previousElementSibling;
      if (head && head.tagName === 'H2') head.hidden = !any;
    }
    const none = view.querySelector('.no-match');
    if (none) none.hidden = [...view.querySelectorAll('tr.searchable')].some((r) => !r.hidden);
  };
  return input;
}
const noMatch = () => el('p', { className: 'lead no-match', textContent: 'Nothing matches that search.', hidden: true });

const HEADLINES = { good: 'Everything looks good', attention: 'A few things need attention', problem: 'MendKit found a problem' };
const ICONS = { good: '\u2713', info: 'i', attention: '!', problem: '\u2715', skipped: '\u2013' };
const ORDER = ['problem', 'attention', 'skipped', 'info', 'good'];

async function showLog(r) {
  setOutputHidden(false);
  $('#stepList').replaceChildren();
  $('#output').textContent = await api.reportLog(r.logFile);
  outChars = $('#output').textContent.length;
  $('#runStatus').textContent = `Log: ${r.title}, ${new Date(r.startedAt).toLocaleString()}`;
}

/** Plain-language results screen. Technician mode adds the raw details and a log button. */
function showResults(r) {
  const view = $('#view');
  view.replaceChildren();
  view.scrollTop = 0;
  const overall = r.overall || 'attention';
  const steps = r.steps.map((s) => ({ ...s, friendly: s.friendly || { level: s.status === 'ok' ? 'good' : 'problem', title: s.name, message: s.note || s.status } }));
  const count = (lvl) => steps.filter((s) => s.friendly.level === lvl).length;
  const parts = [];
  if (count('good') + count('info')) parts.push(`${count('good') + count('info')} fine`);
  if (count('attention')) parts.push(`${count('attention')} to look at`);
  if (count('problem')) parts.push(`${count('problem')} with a problem`);
  if (count('skipped')) parts.push(`${count('skipped')} skipped`);
  // A good verdict can still list something to look at (the advisor's "keep" with little free space); say both.
  const toLook = count('attention') + count('problem');
  const headline = overall === 'good' && toLook ? `Good overall: ${toLook} thing${toLook === 1 ? '' : 's'} to look at` : HEADLINES[overall];
  view.append(
    el('div', { className: 'result-head ' + overall },
      el('div', { className: 'icon big ' + overall, textContent: ICONS[overall] }),
      el('div', {}, el('h1', { textContent: headline }), el('p', { className: 'lead', textContent: `${r.title}${/[.?!]$/.test(r.title) ? '' : '.'} ${new Date(r.startedAt).toLocaleString()}. ${steps.length} check${steps.length === 1 ? '' : 's'}: ${parts.join(', ')}.` }))),
  );
  if (r.outcome === 'stopped') view.append(el('div', { className: 'notice' }, el('span', { textContent: 'MendKit stopped early to stay safe. Nothing after the failed step was run.' })));
  if (r.outcome === 'cancelled') view.append(el('div', { className: 'notice' }, el('span', { textContent: 'This run was cancelled before it finished.' })));
  if (r.needsRestart) view.append(el('div', { className: 'notice' }, el('span', { textContent: 'Restart your computer to finish these changes.' })));
  if (steps.some((s) => s.status === 'needs-admin') && state.info.platform === 'win32' && !state.info.elevated) view.append(adminNotice());
  if (r.id === 'popups') {
    const bc = el('button', { className: 'ghost', textContent: 'Browser cleanup' });
    bc.onclick = () => showBrowserClean();
    const hj = el('button', { className: 'ghost', textContent: 'Hijacked settings' });
    hj.onclick = () => showHijack();
    view.append(el('div', { className: 'notice info' }, el('span', { textContent: 'Pop-ups usually come from the browser: a website allowed to show notifications, or an unwanted extension. Browser cleanup lists and removes both. If they keep coming back, Hijacked settings checks the hosts file, proxy, DNS and shortcuts adware changes.' }), bc, hj));
  }

  const list = el('div', { className: 'results' });
  for (const s of [...steps].sort((a, b) => ORDER.indexOf(a.friendly.level) - ORDER.indexOf(b.friendly.level))) {
    const body = el('div', {}, el('strong', { textContent: s.friendly.title }), el('p', { textContent: s.friendly.message }));
    if (state.mode === 'technician') {
      body.append(el('small', { textContent: `${s.name}: ${s.status}${s.exitCode !== null ? `, exit code ${s.exitCode}` : ''}${s.note ? `, ${s.note}` : ''}, ${s.seconds}s` }));
    }
    list.append(el('div', { className: 'result ' + s.friendly.level }, el('div', { className: 'icon ' + s.friendly.level, textContent: ICONS[s.friendly.level] }), body));
  }
  view.append(list);
  const back = el('button', { textContent: 'Back to Dashboard' });
  back.onclick = () => show('dashboard');
  const foot = el('div', { className: 'result-foot' }, back);
  if (r.logFile) {
    const pdf = el('button', { className: 'ghost', textContent: 'Save customer report (PDF)' });
    pdf.onclick = async () => {
      migSafeStatus('Building the report...');
      try {
        const out = await api.customerReport(r.logFile);
        migSafeStatus(out ? `Report saved to ${out.file}. Health score ${out.score} out of 100.` : 'Report not saved.');
      } catch (err) {
        migSafeStatus('The report could not be made: ' + String(err.message || err));
      }
    };
    foot.append(pdf);
  }
  if (overall !== 'good') {
    const help = el('button', { className: 'ghost', textContent: 'Get help' });
    help.onclick = () => showHelp(r.logFile);
    foot.append(help);
  }
  if (state.mode === 'technician') {
    const lg = el('button', { className: 'ghost', textContent: 'View full log' });
    lg.onclick = () => showLog(r);
    foot.append(lg);
  }
  view.append(foot);
  view.scrollTop = 0;
}

// ---------- How-To Guides ----------

const GROUP_LEAD = {
  'Start here': 'New to fixing computers? Read these first. They explain the words and everyday skills the other guides use.',
  'Using MendKit': 'One guide for each part of MendKit, in the order you are most likely to need them.',
  Windows: 'Windows repairs and upgrades, step by step.',
  Mac: 'Mac repairs you do yourself, outside MendKit.',
  Linux: 'Installing MendKit on Linux, switching from Windows, drivers, startup repair, upgrades and everyday fixes.',
  Tools: 'Every tool on the Tools screen: what it is for, how to install it, how to use it step by step, and what the results mean.',
};
const stepText = (st) => (typeof st === 'string' ? st : [st.t, st.see, st.tip, st.warn, ...(st.ex || [])].filter(Boolean).join(' '));
const guideText = (g) => [g.title, g.summary, ...(g.need || []), ...g.sections.flatMap((x) => [x.heading, ...x.steps.map(stepText)])].join(' ');

/** One guide, laid out for someone following along at the computer: numbered steps, what they will see, tips and warnings. */
/** An example box. Lines starting with "> " are things to type, shown as code with a Copy button. */
function guideExample(lines) {
  const box = el('div', { className: 'g-call g-ex' }, el('strong', { textContent: lines.length > 1 ? 'Examples' : 'Example' }));
  for (const line of lines) {
    if (line.startsWith('> ')) {
      const cmd = line.slice(2);
      const copy = el('button', { className: 'ghost g-copy no-print', textContent: 'Copy' });
      copy.onclick = (e) => {
        e.stopPropagation();
        navigator.clipboard.writeText(cmd).then(() => {
          copy.textContent = 'Copied';
          setTimeout(() => (copy.textContent = 'Copy'), 1500);
        });
      };
      box.append(el('div', { className: 'g-cmd' }, el('code', { textContent: cmd }), copy));
    } else box.append(el('div', { className: 'g-ex-line', textContent: line }));
  }
  return box;
}

function isStepSection(sec) {
  return sec.kind ? sec.kind === 'steps' : /^How to|^Step|^Install/.test(sec.heading);
}

// Simple line icons per guide group, drawn in the group's colour.
const GUIDE_ICON = {
  'Start here': '<path d="M12 3l9 4.5-9 4.5-9-4.5z"/><path d="M6 10v5c3 2 9 2 12 0v-5"/>',
  'Using MendKit': '<path d="M14.5 6.5a4 4 0 0 0-5.3 5.3L4 17l3 3 5.2-5.2a4 4 0 0 0 5.3-5.3l-2.4 2.4-2.6-.6-.6-2.6z"/>',
  Windows: '<rect x="3.5" y="3.5" width="7.5" height="7.5"/><rect x="13" y="3.5" width="7.5" height="7.5"/><rect x="3.5" y="13" width="7.5" height="7.5"/><rect x="13" y="13" width="7.5" height="7.5"/>',
  Mac: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  Linux: '<path d="M4 6l5 5-5 5"/><path d="M12 18h8"/>',
  Tools: '<rect x="3" y="7" width="18" height="12" rx="2"/><path d="M9 7V5h6v2M3 12h18"/>',
};
const GROUP_CLASS = { 'Start here': 'g-start', 'Using MendKit': 'g-mk', Windows: 'g-win', Mac: 'g-mac', Linux: 'g-linux', Tools: 'g-tools' };
function guideIcon(g) {
  const d = el('div', { className: `guide-icon ${GROUP_CLASS[g.group] || ''}` });
  d.innerHTML = `<svg viewBox="0 0 24 24" width="30" height="30" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${GUIDE_ICON[g.group] || GUIDE_ICON.Tools}</svg>`;
  return d;
}

function renderGuide(view, g, all) {
  const back = el('button', { className: 'ghost', textContent: 'All guides' });
  back.onclick = () => {
    state.guide = null;
    show('guides');
  };
  const print = el('button', { className: 'ghost', textContent: 'Print this guide' });
  print.onclick = () => window.print();
  const bar = el('div', { className: 'toolbar no-print' }, back, print);
  const tool = g.tool && state.catalog.tools && state.catalog.tools.find((t) => t.id === g.tool);
  if (tool) {
    const b = el('button', { className: 'run', textContent: `Install ${tool.name}` });
    b.onclick = () => {
      if (state.mode !== 'technician') {
        state.mode = 'technician';
        api.setMode('technician');
      }
      show('tools');
    };
    bar.append(b);
  }
  if (g.screen && SCREENS.some((x) => x.id === g.screen)) {
    const b = el('button', { className: 'run', textContent: `Open ${SCREENS.find((x) => x.id === g.screen).name}` });
    b.onclick = () => {
      const sc = SCREENS.find((x) => x.id === g.screen);
      if (!sc.simple && state.mode !== 'technician') {
        state.mode = 'technician';
        api.setMode('technician');
      }
      show(g.screen);
    };
    bar.append(b);
  }
  const LEVEL = { Easy: 'easy', 'Needs care': 'care', 'Takes care': 'hard' };
  const hero = el('div', { className: 'guide-hero' }, guideIcon(g), el('div', {}, el('h1', { textContent: g.title }), el('p', { className: 'lead', textContent: g.summary })));
  view.append(bar, hero);
  const meta = el('div', { className: 'guide-meta' });
  for (const [k, v, cls] of [['Works on', g.systems, ''], ['Time', g.time, ''], ['Difficulty', g.level, LEVEL[g.level] || '']]) if (v) meta.append(el('span', { className: cls }, el('small', { textContent: k }), el('strong', { textContent: v })));
  if (meta.childNodes.length) view.append(meta);
  const stepCount = g.sections.reduce((n, sec) => n + (isStepSection(sec) ? sec.steps.length : 0), 0);
  state.guideDone = state.guideDone || {};
  const done = (state.guideDone[g.id] = state.guideDone[g.id] || new Set());
  const bar2 = el('div', { className: 'guide-progress no-print' });
  const fill = el('i');
  const label = el('span');
  bar2.append(el('div', { className: 'track' }, fill), label);
  const paintProgress = () => {
    const n = done.size;
    fill.style.width = stepCount ? `${(100 * n) / stepCount}%` : '0';
    label.textContent = n === stepCount && n ? 'All steps done. Nice work.' : `${n} of ${stepCount} steps done. Tick each step as you go.`;
    bar2.classList.toggle('complete', n === stepCount && n > 0);
  };
  if (stepCount) view.append(bar2);
  if (g.need && g.need.length) view.append(el('div', { className: 'guide-need' }, el('strong', { textContent: 'You will need' }), el('ul', {}, ...g.need.map((n) => el('li', { textContent: n })))));
  if (g.sections.length > 3) {
    const toc = el('div', { className: 'guide-toc no-print' });
    g.sections.forEach((sec, i) => {
      const a = el('button', { className: 'chip', textContent: `${i + 1}. ${sec.heading}` });
      a.onclick = () => scrollToEl(view.querySelector(`#gs-${i}`));
      toc.append(a);
    });
    view.append(el('div', { className: 'guide-jump no-print' }, el('strong', { textContent: 'Jump to' }), toc));
  }
  let stepNo = 0;
  g.sections.forEach((sec, i) => {
    view.append(el('h2', { id: `gs-${i}`, className: 'guide-h2' }, el('span', { className: 'part', textContent: String(i + 1) }), sec.heading));
    const numbered = isStepSection(sec);
    const list = el(numbered ? 'ol' : 'ul', { className: 'guide' + (numbered ? ' steps' : ' points') });
    for (const st of sec.steps) {
      const o = typeof st === 'string' ? { t: st } : st;
      const body = el('div', { className: 'g-body' }, el('p', { className: 'g-text', textContent: o.t }));
      if (o.see) body.append(el('div', { className: 'g-call g-see' }, el('div', {}, el('strong', { textContent: "What you'll see" }), el('span', { textContent: o.see }))));
      if (o.tip) body.append(el('div', { className: 'g-call g-tip' }, el('div', {}, el('strong', { textContent: 'Tip' }), el('span', { textContent: o.tip }))));
      if (o.warn) body.append(el('div', { className: 'g-call g-warn' }, el('div', {}, el('strong', { textContent: 'Careful' }), el('span', { textContent: o.warn }))));
      if (o.ex && o.ex.length) body.append(guideExample(o.ex));
      if (!numbered) {
        list.append(el('li', {}, body));
        continue;
      }
      const key = `${i}:${stepNo++}`;
      const li = el('li', { className: done.has(key) ? 'done' : '' });
      const tick = el('button', { className: 'g-num', title: 'Mark this step done', ariaLabel: 'Mark this step done' });
      tick.onclick = () => {
        if (done.has(key)) done.delete(key);
        else done.add(key);
        li.classList.toggle('done', done.has(key));
        paintProgress();
      };
      li.append(tick, body);
      list.append(li);
    }
    view.append(list);
  });
  paintProgress();
  const rel = (g.related || []).map((id) => all.find((x) => x.id === id)).filter(Boolean);
  if (rel.length) {
    view.append(el('h2', { className: 'no-print', textContent: 'Related guides' }));
    const row = el('div', { className: 'toolbar no-print' });
    for (const r of rel) {
      const b = el('button', { className: 'ghost', textContent: r.title });
      b.onclick = () => {
        state.guide = r.id;
        show('guides');
      };
      row.append(b);
    }
    view.append(row);
  }
  view.scrollTop = 0;
}

async function renderGuides(view) {
  const guides = await api.guides();
  if (state.screen !== 'guides') return;
  const open = guides.find((g) => g.id === state.guide);
  if (open) return renderGuide(view, open, guides);
  view.append(el('h1', { textContent: 'How-To Guides' }), el('p', { className: 'lead', textContent: 'Step-by-step instructions for MendKit and for every tool in the Tools screen.' }));
  const search = el('input', { type: 'text', className: 'text', placeholder: 'Search the guides' });
  const holder = el('div');
  const paint = () => {
    const q = search.value.trim().toLowerCase();
    holder.replaceChildren();
    for (const group of [...new Set(guides.map((g) => g.group))]) {
      const hits = guides.filter((g) => g.group === group && (!q || guideText(g).toLowerCase().includes(q)));
      if (!hits.length) continue;
      holder.append(el('h2', { textContent: group === 'Tools' ? 'Tool guides' : group }));
      if (GROUP_LEAD[group]) holder.append(el('p', { className: 'dim', textContent: GROUP_LEAD[group] }));
      const cards = el('div', { className: 'cards' });
      for (const g of hits) {
        const c = el('div', { className: `card guide-card ${GROUP_CLASS[g.group] || ''}`, tabIndex: 0, role: 'link' }, el('strong', { textContent: g.title }), el('p', { className: 'lead', textContent: g.summary }), el('small', { className: 'dim', textContent: [g.systems, g.time, g.level].filter(Boolean).join(', ') }));
        c.onkeydown = (e) => e.key === 'Enter' && c.onclick();
        c.onclick = () => {
          state.guide = g.id;
          show('guides');
        };
        cards.append(c);
      }
      holder.append(cards);
    }
    if (!holder.children.length) holder.append(el('p', { className: 'lead', textContent: 'No guide matches that search.' }));
  };
  search.oninput = paint;
  view.append(search, holder);
  paint();
}

// ---------- Remote access audit ----------

async function showRemoteAudit() {
  const view = $('#view');
  view.replaceChildren();
  const back = el('button', { className: 'ghost', textContent: 'Back' });
  back.onclick = () => show(state.screen);
  view.append(el('h1', { textContent: 'Remote access audit' }), el('p', { className: 'lead', textContent: 'Looks for programs that let someone else see or control this computer. Scammers ask people to install these; technicians and IT departments also use them legitimately. The scan only looks. You decide what to remove.' }));
  const status = el('p', { className: 'lead mig-status', role: 'status' });
  const holder = el('div');
  const scan = el('button', { className: 'big', textContent: 'Scan this computer' });
  view.append(el('div', { className: 'toolbar' }, scan, back), status, holder);
  if (state.info.platform === 'win32' && !state.info.elevated) view.insertBefore(adminNotice(), status);

  scan.onclick = async () => {
    if (state.running) return migSafeStatus('MendKit is busy with another job. Wait for it to finish first.');
    scan.disabled = true;
    status.textContent = 'Scanning installed programs, running programs, services and program folders. This can take a few minutes...';
    setProgress(0.5);
    let r;
    try {
      r = await api.remoteScan();
    } catch (err) {
      status.textContent = 'The scan could not finish: ' + String(err.message || err);
      scan.disabled = false;
      return setProgress(null);
    }
    setProgress(null);
    scan.disabled = false;
    scan.textContent = 'Scan again';
    holder.replaceChildren();
    const found = r.findings;
    if (!found.length) {
      status.textContent = '';
      holder.append(el('div', { className: 'result-head good' }, el('div', { className: 'icon big good', textContent: ICONS.good }), el('div', {}, el('h1', { textContent: 'No remote access programs found' }), el('p', { className: 'lead', textContent: `MendKit checked for ${r.known} known remote-control products and found none installed, running or sitting in the usual folders.${r.elevated || state.info.platform !== 'win32' ? '' : ' Other users\' folders were not checked because MendKit is not running as administrator.'}` }))));
      return;
    }
    status.textContent = `Found ${found.length} remote access program${found.length === 1 ? '' : 's'}. Tick the ones you do not recognise or no longer want.`;
    const picks = [];
    for (const f of found) {
      const box = el('input', { type: 'checkbox', disabled: f.builtin || !r.canRemove });
      picks.push({ id: f.id, box });
      const lines = [];
      for (const i of f.installed) lines.push(`Installed: ${i.name}${i.publisher ? ` (${i.publisher})` : ''}${i.location ? `, in ${i.location}` : ''}`);
      for (const p of f.running) lines.push(`Running now: ${p.path}`);
      for (const s of f.services) lines.push(`Service: ${s.display} (${s.state || 'unknown'}, starts ${String(s.start || 'unknown').toLowerCase()})`);
      for (const p of f.files) lines.push(`Program file: ${p}`);
      const body = el('div', {}, el('strong', { textContent: f.name }));
      if (f.running.length) body.append(el('span', { className: 'tag hot', textContent: 'running now' }));
      if (f.services.some((s) => /auto/i.test(s.start))) body.append(el('span', { className: 'tag hot', textContent: 'starts with the computer' }));
      if (f.builtin) body.append(el('span', { className: 'tag', textContent: 'part of Windows' }));
      if (f.note) body.append(el('p', { className: 'dim', textContent: f.note }));
      const ul = el('ul', { className: 'found' });
      for (const l of lines) ul.append(el('li', { textContent: l }));
      body.append(ul);
      holder.append(el('div', { className: 'result ' + (f.running.length ? 'attention' : '') }, el('div', { className: 'chk' }, box), body));
    }
    if (!r.canRemove) {
      holder.append(el('p', { className: 'lead note', textContent: 'Removal is built for Windows so far. On this system, remove the ones you do not want with the system\'s own uninstaller.' }));
      return;
    }
    const remove = el('button', { className: 'big run', textContent: 'Remove selected' });
    remove.onclick = () => {
      const ids = picks.filter((p) => p.box.checked).map((p) => p.id);
      if (!ids.length) return migSafeStatus('Tick at least one program to remove.');
      const names = found.filter((f) => ids.includes(f.id)).map((f) => f.name);
      holder.replaceChildren(
        el('h2', { textContent: `Remove ${names.length} program${names.length === 1 ? '' : 's'}?` }),
        el('ul', { className: 'guide' }, ...names.map((n) => el('li', { textContent: n }))),
        el('p', { className: 'lead', textContent: 'MendKit will close each one, stop and disable its service, run its own uninstaller, and move any loose copies of its program file into a quarantine folder. Quarantined files can be put back from the Undo Center. An uninstaller window may open and ask you to confirm.' }),
      );
      const go = el('button', { className: 'big run', textContent: 'Yes, remove them' });
      go.onclick = () => run(async () => {
        const summary = await api.remoteRemove(ids, true);
        showResults(summary);
        $('#view').append(el('div', { className: 'notice' }, el('span', { textContent: 'If a stranger had access: restart the computer and scan again, then change your email and banking passwords from a different device, and call your bank if you entered or showed any account details.' })));
      });
      const cancel = el('button', { className: 'ghost', textContent: 'Cancel' });
      cancel.onclick = () => showRemoteAudit();
      holder.append(el('div', { className: 'result-foot' }, go, cancel));
      status.textContent = '';
      syncButtons();
    };
    holder.append(el('div', { className: 'result-foot' }, remove), el('p', { className: 'lead note', textContent: 'Keep any program your own technician, employer or family set up. If you are not sure who installed something, ask before removing it.' }));
    syncButtons();
  };
  view.scrollTop = 0;
}

// ---------- Permissions ----------

let permTimer = null;
async function renderPermissions(view) {
  const plat = state.info.platform;
  const first = !!state.firstRun;
  view.append(
    el('h1', { textContent: first ? 'Welcome to MendKit' : 'Permissions' }),
    el('p', { className: 'lead', textContent: (first ? 'Before you start, give MendKit the permissions it needs. ' : '') + (plat === 'darwin' ? 'macOS asks you to allow some things yourself. MendKit checks each one and opens the right page in System Settings. This screen updates by itself when you come back.' : 'MendKit checks each one and opens the right settings page when something is switched off. This screen updates by itself when you come back.') }),
  );
  const holder = el('div');
  const foot = el('div', { className: 'result-foot' });
  view.append(holder, foot);
  let busy = false;
  const paint = async (list) => {
    if (!holder.isConnected) return;
    list = list || (await api.permList());
    holder.replaceChildren();
    for (const p of list) {
      const ok = p.state === 'granted' || p.state === 'not-needed';
      const level = ok ? 'good' : p.state === 'unknown' ? 'info' : p.required ? 'problem' : 'attention';
      const body = el('div', {}, el('strong', { textContent: p.name }), el('span', { className: 'tag' + (ok ? '' : p.required ? ' hot' : ''), textContent: p.stateText }));
      if (!p.required) body.append(el('span', { className: 'tag', textContent: 'optional' }));
      body.append(el('p', { className: 'dim', textContent: p.why }));
      if (!ok && p.help) body.append(el('p', { textContent: p.help }));
      const acts = el('div', { className: 'toolbar' });
      if (!ok && p.canAsk) {
        const b = el('button', { className: 'run', textContent: plat === 'win32' && p.id === 'admin' ? 'Restart as administrator' : p.id === 'notifications' ? 'Send a test' : 'Allow' });
        b.onclick = async () => {
          busy = true;
          b.disabled = true;
          try {
            if (plat === 'win32' && p.id === 'admin') await api.relaunchElevated();
            else await paint(await api.permAsk(p.id));
          } catch (err) {
            migSafeStatus(errText(err));
          }
          busy = false;
          b.disabled = false;
        };
        acts.append(b);
      }
      if (!ok && p.canOpen) {
        const b = el('button', { className: 'ghost', textContent: 'Open Settings' });
        b.onclick = () => api.permOpen(p.id).catch((err) => migSafeStatus(errText(err)));
        acts.append(b);
      }
      if (acts.childNodes.length) body.append(acts);
      holder.append(el('div', { className: 'result ' + (level === 'good' ? '' : level) }, el('div', { className: 'icon ' + level, textContent: ICONS[level] || '' }), body));
    }
    const missing = list.filter((p) => p.required && p.state !== 'granted' && p.state !== 'not-needed');
    foot.replaceChildren();
    if (plat === 'darwin' && list.some((p) => p.id === 'full-disk' && p.state !== 'granted')) {
      const r = el('button', { className: 'ghost', textContent: 'Restart MendKit' });
      r.onclick = () => api.permRestart();
      foot.append(el('p', { className: 'lead note', textContent: 'Turned Full Disk Access on but it still shows Not allowed? Restart MendKit. After a MendKit update, macOS can keep an old switch that no longer works: select MendKit in the list, click − to remove it, then add it again.' }), r, ' ');
    }
    const go = el('button', { className: 'big', textContent: first ? (missing.length ? 'Skip for now' : 'Start using MendKit') : 'Done' });
    go.onclick = async () => {
      await api.permDone();
      state.firstRun = false;
      show('dashboard');
    };
    foot.append(go);
    if (first && missing.length) foot.append(el('p', { className: 'dim', textContent: 'You can come back to this any time from Permissions in the menu.' }));
  };
  await paint();
  clearInterval(permTimer);
  // Re-check while the screen is open, so switches turned on in Settings show up without a click.
  permTimer = setInterval(() => {
    if (!holder.isConnected) return clearInterval(permTimer);
    if (!busy && document.hasFocus()) paint();
  }, 2500);
}

// ---------- Windows tools ----------

/** Mac and Linux tools: [name, description, open function]. */
const MAC_TOOLS = [
  ['Startup items', 'See every program set to start with the Mac or run in the background, who made it, and remove the ones you do not want.', showMacStartup],
  ['Free up space', 'Measure caches, old device backups, update files, the Trash and large files, then choose what to delete.', showMacSpace],
  ['Fix an app that will not open', 'For apps macOS says are "damaged" or "can\'t be opened": clears the download block, and can re-sign the app for this Mac.', showMacAppFix],
  ['Check another drive', 'Check or repair an external drive or USB stick plugged into this Mac.', showMacDrive],
];

const LINUX_TOOLS = [
  ['Startup items', 'Programs and services that start with the computer or when you sign in. Turn off the ones you do not need, and back on again later.', showLinuxStartup],
  ['Free up space', 'Measure caches, downloaded update files, old logs, old kernels and Snap versions, the Trash and large files, then choose what to delete.', showLinuxSpace],
  ['Repair a system that will not start', 'From a Linux live USB: check the file system and rebuild the startup menu (GRUB) and startup files of the installed system.', showLinuxBoot],
  ['Upgrade to the next version', 'Checks the computer is ready, then upgrades Ubuntu, Linux Mint or Fedora to the next release.', showLinuxUpgrade],
];

/** Tools on every system: [name, description, open function]. */
const ALL_TOOLS = [
  ['Recover deleted files', 'Get back deleted photos and documents: first from the Recycle Bin or Trash, Previous Versions, File History or Time Machine, then with a deep search of the drive or memory card (PhotoRec).', () => showRecover()],
  ['Phone photos and backups', 'Copy photos and videos off an iPhone or Android phone by USB, into a folder per month, skipping ones already copied. Also lists the iPhone and iPad backups on this computer and how old they are.', () => showPhone()],
  ['Browser cleanup', 'Pop-ups, a changed home page or search engine, or toolbars nobody installed: lists every extension, the sites allowed to show notifications, and settings forced in by other programs, then removes the ones you choose. Chrome, Edge, Brave, Vivaldi and Firefox.', () => showBrowserClean()],
];

// Recover deleted files (showRecover) is in drives.js, with Image a failing drive and the USB kits.

async function showPhone() {
  const f = macFrame('Phone photos and backups', 'Copy photos and videos off a phone plugged in with its USB cable, and check the iPhone and iPad backups kept on this computer.');
  const scan = el('button', { className: 'big', textContent: 'Look for phones' });
  f.bar.append(scan, f.back);
  const prep = el('div', { className: 'notice info' }, el('span', { textContent: 'Before you look: plug the phone in and unlock it. iPhone: tap Trust and enter the passcode. Android: pull down from the top, tap the USB notification, and choose File transfer (or Transfer photos). The phone must stay unlocked while copying.' }));
  f.holder.append(prep);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Looking for phones and counting their photos. A phone with many photos takes a minute...';
    let r;
    try {
      r = await api.phoneScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return;
    }
    scan.disabled = false;
    scan.textContent = 'Look again';
    f.status.textContent = '';
    f.holder.replaceChildren(prep);
    f.holder.append(el('h2', { textContent: 'Copy photos and videos' }));
    if (r.platform === 'darwin') {
      const ic = el('button', { className: 'ghost', textContent: 'Open Image Capture' });
      ic.onclick = () => api.phoneOpen('imagecapture');
      f.holder.append(el('div', { className: 'notice info' }, el('span', { textContent: 'On a Mac, Image Capture copies from an iPhone, and from an Android phone set to Transfer photos (PTP). Choose the phone on the left, pick a folder in "Import To", and click Download All. Turn on "Keep originals" in the iPhone\'s Settings, Photos, Transfer to Mac or PC, to get the original photos.' }), ic));
    } else if (!r.devices.length) {
      f.holder.append(el('p', { className: 'lead', textContent: r.platform === 'linux' ? 'No phone found. Unlock it, choose File transfer on it, and open it once in the file manager so the desktop connects to it, then look again.' : 'No phone found. Unlock it, tap Trust (iPhone) or choose File transfer (Android), and look again. An iPhone may need Apple\'s Devices app installed once for Windows to see it.' }));
      if (r.platform === 'win32') {
        const ad = el('button', { className: 'ghost', textContent: 'Get Apple Devices' });
        ad.onclick = () => api.phoneOpen('apple-devices');
        f.holder.append(el('div', { className: 'toolbar' }, ad));
      }
    } else {
      const picked = { device: '', name: '', dest: '' };
      const t = el('table');
      for (const d of r.devices) {
        const radio = el('input', { type: 'radio', name: 'phoneDev', disabled: d.locked || !d.count });
        radio.onchange = () => Object.assign(picked, { device: d.id, name: d.name });
        const info = d.locked ? 'Locked, or not trusted yet: unlock it and tap Trust (iPhone) or choose File transfer (Android), then look again.' : `${d.count.toLocaleString()} photos and videos, ${fmtSize(d.bytes)}`;
        t.append(el('tr', {}, el('td', { className: 'chk' }, radio), el('td', {}, el('strong', { textContent: d.name }), el('br'), el('small', { textContent: info }))));
      }
      const where = el('p', { className: 'dim', textContent: `Choose a folder. A folder named after the phone is made inside it, with one folder per month. Your Pictures folder is ${r.pictures}.` });
      const pick = el('button', { className: 'ghost', textContent: 'Choose a folder' });
      pick.onclick = async () => {
        const d = await api.phonePickDest();
        if (!d) return;
        picked.dest = d;
        where.textContent = d;
      };
      const go = el('button', { className: 'big run', textContent: 'Copy new photos and videos' });
      go.onclick = () => {
        if (!picked.device) return migSafeStatus('Choose the phone.');
        if (!picked.dest) return migSafeStatus('Choose where to put the photos.');
        run(async () => {
          const res = await api.phoneCopy(picked);
          showResults(res.summary);
          const open = el('button', { textContent: 'Open the folder' });
          open.onclick = () => api.phoneOpen('folder');
          $('#view').append(el('div', { className: 'notice good' }, el('span', { textContent: `Saved in ${res.folder}. Nothing on the phone was changed or deleted. Check the photos open before deleting anything from the phone.` }), open));
        });
      };
      f.holder.append(t, el('div', { className: 'toolbar' }, pick), where, el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Copies only: nothing is deleted from the phone. Photos already copied (same name and size) are skipped, so it is safe to run again. Messages, WhatsApp and app data are not included; those move with the phone\'s own transfer or backup.' }));
    }

    f.holder.append(el('h2', { textContent: 'iPhone and iPad backups on this computer' }));
    if (!r.backupsReadable) f.holder.append(el('p', { className: 'lead', textContent: 'MendKit needs Full Disk Access to read the backups. Open Permissions in the menu and turn it on.' }));
    else if (!r.backups.length) f.holder.append(el('p', { className: 'dim', textContent: r.platform === 'linux' ? 'iPhone backups are made with Finder on a Mac or Apple Devices (or iTunes) on Windows.' : 'There are no iPhone or iPad backups on this computer. If the phone is not backed up to iCloud, back it up here: plug it in and use ' + (r.platform === 'darwin' ? 'Finder (choose the phone in the sidebar, then Back Up Now).' : 'Apple Devices or iTunes (choose the phone, then Back Up Now).') }));
    else {
      const bt = el('table');
      bt.append(el('tr', {}, el('th', { textContent: 'Device' }), el('th', { textContent: 'Last backup' }), el('th', { textContent: 'Encrypted' })));
      for (const b of r.backups) {
        const age = b.date ? Math.floor((Date.now() - new Date(b.date).getTime()) / 86400000) : null;
        bt.append(el('tr', {}, el('td', {}, el('strong', { textContent: b.name }), el('br'), el('small', { textContent: `${b.model}${b.ios ? `, iOS ${b.ios}` : ''}` })), el('td', { textContent: b.date ? `${new Date(b.date).toLocaleDateString()}${age > 30 ? ` (${age} days ago)` : ''}` : 'unknown' }), el('td', { textContent: b.encrypted === null ? 'unknown' : b.encrypted ? 'Yes' : 'No' })));
      }
      const ob = el('button', { className: 'ghost', textContent: 'Show the backup folder' });
      ob.onclick = () => api.phoneOpen('backups');
      f.holder.append(bt, el('p', { className: 'dim', textContent: 'An encrypted backup also keeps saved passwords, Wi-Fi and Health data; its password is needed to restore it. A backup more than a month old is missing recent photos and messages.' }), el('div', { className: 'toolbar' }, ob));
    }
    syncButtons();
  };
}

async function showBrowserClean() {
  const f = macFrame('Browser cleanup', 'Finds what changes the browsers on this computer: extensions, websites allowed to show notifications (the usual cause of fake virus warnings in the corner of the screen), and settings forced in from outside the browser. Nothing changes until you tick it and press Clean.');
  const scan = el('button', { className: 'big', textContent: 'Scan' });
  f.bar.append(scan, f.back);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Reading every browser profile...';
    let r;
    try {
      r = await api.browserScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return;
    }
    scan.disabled = false;
    scan.textContent = 'Scan again';
    f.holder.replaceChildren();
    const extPicks = [];
    const notifPicks = [];
    const forcePicks = [];
    const open = [...new Set(r.profiles.filter((p) => p.running).map((p) => p.browser.replace(/ \((Snap|Flatpak)\)$/, '')))];
    f.status.textContent = r.profiles.length
      ? `${r.profiles.length} browser profile${r.profiles.length === 1 ? '' : 's'} found.${open.length ? ` Close ${open.join(' and ')} before cleaning: changes are only made while a browser is closed.` : ''}`
      : 'No Chrome, Edge, Brave, Vivaldi or Firefox profiles were found for this account.';
    if (r.forces.length) {
      f.holder.append(el('h2', { textContent: 'Set from outside the browser' }), el('p', { className: 'dim', textContent: 'Policies and extensions put there by another program. Adware uses these so its settings come back and its extensions cannot be removed. Workplaces and schools use them on purpose: if this computer is managed by one, leave these alone.' }));
      const quiet = el('details', {}, el('summary', { textContent: '' }));
      for (const fo of [...r.forces].sort((a, b) => b.concerns.length - a.concerns.length)) {
        const box = el('input', { type: 'checkbox', disabled: !fo.removable });
        if (fo.removable) forcePicks.push({ id: fo.id, box });
        const body = el('div', {}, el('strong', { textContent: fo.kind === 'policy' ? `${fo.browser} policy` : `${fo.browser} extension installed by another program` }));
        if (fo.admin) body.append(el('span', { className: 'tag', textContent: 'needs administrator' }));
        for (const c of fo.concerns) body.append(el('span', { className: 'tag hot', textContent: c }));
        const ul = el('ul', { className: 'found' }, el('li', { textContent: `Where: ${fo.location}` }));
        for (const s of fo.settings.slice(0, 8)) ul.append(el('li', { textContent: s }));
        if (fo.settings.length > 8) ul.append(el('li', { textContent: `and ${fo.settings.length - 8} more` }));
        body.append(ul);
        if (!fo.removable) body.append(el('p', { className: 'dim', textContent: 'This comes from a configuration profile. Remove it in System Settings, General, Device Management, if you do not recognise it.' }));
        const row = el('div', { className: 'result ' + (fo.concerns.length ? 'attention' : '') }, el('div', { className: 'chk' }, box), body);
        (fo.concerns.length || !fo.removable ? f.holder : quiet).append(row);
      }
      const n = quiet.children.length - 1;
      if (n) {
        quiet.firstChild.textContent = `${n} other setting${n === 1 ? '' : 's'} with nothing adware usually changes`;
        f.holder.append(quiet);
      }
    }
    for (const p of r.profiles) {
      f.holder.append(el('h2', { textContent: `${p.browser}: ${p.name}` }));
      if (p.running) f.holder.append(el('p', { className: 'dim', textContent: `${p.browser.replace(/ \((Snap|Flatpak)\)$/, '')} is open. Close every window of it before cleaning.` }));
      const settings = [p.homepage && `Home page: ${p.homepage}`, p.startupPages.length && `Opens at start: ${p.startupPages.join(', ')}`, p.search && `Search engine: ${p.search}`].filter(Boolean);
      if (settings.length) {
        const reset = el('button', { className: 'ghost', textContent: 'Open the reset page' });
        reset.onclick = async () => {
          try {
            const url = await api.browserOpenReset(p.id);
            migSafeStatus(`Opened ${url}. If the browser did not go there, type that address into its address bar.`);
          } catch (err) {
            migSafeStatus(errText(err));
          }
        };
        f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: `${settings.join('. ')}. If you did not choose these, use the browser's own reset, which puts back the home page, start-up pages and search engine and turns off extensions without deleting bookmarks or passwords.` }), reset));
      }
      if (!p.extensions.length) f.holder.append(el('p', { className: 'dim', textContent: 'No extensions.' }));
      for (const x of p.extensions) {
        const box = el('input', { type: 'checkbox', checked: x.sideloaded && !x.forced });
        extPicks.push({ profile: p.id, id: x.id, box });
        const body = el('div', {}, el('strong', { textContent: x.name }));
        if (!x.enabled) body.append(el('span', { className: 'tag', textContent: 'turned off' }));
        if (x.sideloaded) body.append(el('span', { className: 'tag hot', textContent: 'not from the store' }));
        else if (!x.fromStore) body.append(el('span', { className: 'tag', textContent: 'store not recorded' }));
        if (x.forced) body.append(el('span', { className: 'tag hot', textContent: 'forced in from outside' }));
        body.append(el('ul', { className: 'found' }, el('li', { textContent: `Added: ${x.installed ? new Date(x.installed).toLocaleDateString() : 'unknown'}` }), el('li', { textContent: `ID: ${x.id}` })));
        if (x.forced) body.append(el('p', { className: 'dim', textContent: 'Remove the outside setting above as well, or it will come straight back.' }));
        f.holder.append(el('div', { className: 'result ' + (x.sideloaded || x.forced ? 'attention' : '') }, el('div', { className: 'chk' }, box), body));
      }
      if (p.notifications.length) {
        const box = el('input', { type: 'checkbox', checked: true });
        notifPicks.push({ id: p.id, box });
        const ul = el('ul', { className: 'found' });
        for (const s of p.notifications.slice(0, 12)) ul.append(el('li', { textContent: s }));
        if (p.notifications.length > 12) ul.append(el('li', { textContent: `and ${p.notifications.length - 12} more` }));
        f.holder.append(el('div', { className: 'result attention' }, el('div', { className: 'chk' }, box), el('div', {}, el('strong', { textContent: `Stop ${p.notifications.length} site${p.notifications.length === 1 ? '' : 's'} showing notifications` }), ul, el('p', { className: 'dim', textContent: 'Sites can ask again later. Allow only the ones you use, such as email or chat.' }))));
      }
    }
    if (extPicks.length || notifPicks.length || forcePicks.length) {
      const go = el('button', { className: 'big run', textContent: 'Clean selected' });
      go.onclick = () => {
        const pick = { extensions: extPicks.filter((x) => x.box.checked).map(({ profile, id }) => ({ profile, id })), notifications: notifPicks.filter((x) => x.box.checked).map((x) => x.id), forces: forcePicks.filter((x) => x.box.checked).map((x) => x.id) };
        if (!pick.extensions.length && !pick.notifications.length && !pick.forces.length) return migSafeStatus('Tick at least one item.');
        run(async () => showResults(await api.browserClean(pick)));
      };
      f.holder.append(el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Extensions not from the store are ticked for you; check the rest yourself. If the browser is signed in with sync turned on, a removed extension can come back from another computer: remove it there too, or in the browser\'s extension page while signed in. The old settings and extension files are kept and can be put back from the Undo Center.' }));
    }
    syncButtons();
  };
}

/** Filled in as each Windows tool is added: [name, description, open function]. */
const WIN_TOOLS = [
  ['Windows 11 upgrade', 'Can this computer run Windows 11? Checks every requirement in plain words, fixes what can be fixed (firmware settings, the drive layout, space), then starts Microsoft\'s own upgrade. Keeps files and apps.', () => showWinUpgrade()],
  ['Startup items', 'Programs, scheduled tasks and background services that start with Windows, who made each one, and a switch to turn it off or back on. Uses the same setting as Task Manager.', () => showWinStartup()],
  ['Free up space', 'Measure temporary files, downloaded updates, upgrade leftovers, browser caches, old iPhone backups, Windows.old and large files, then choose what to delete.', () => showWinSpace()],
];

/** A button that needs a second click, with the warning shown in between. */
/**
 * Asks before anything that changes settings or deletes something. The question opens right under the
 * button that was clicked and says what will happen and how to undo it. Harmless actions never come here.
 * opts: { title, lines: [text], undo, yes, danger }
 */
function confirmFirst(anchor, opts, action) {
  document.querySelectorAll('.confirm-box').forEach((n) => (n.closest('tr.confirm-row') || n).remove());
  const yes = el('button', { className: opts.danger === false ? 'run' : 'run danger', textContent: opts.yes || 'Yes, go ahead' });
  const no = el('button', { className: 'ghost', textContent: 'Cancel' });
  const box = el('div', { className: 'notice confirm-box' },
    el('span', {},
      el('strong', { textContent: opts.title }),
      ...(opts.lines || []).filter(Boolean).map((t) => el('p', { textContent: t })),
      ...(opts.undo ? [el('p', { className: 'dim', textContent: `To undo: ${opts.undo}` })] : [])),
    yes, no);
  const row = anchor.closest('tr');
  const holder = row ? el('tr', { className: 'confirm-row' }, el('td', { colSpan: 12 }, box)) : box;
  const close = () => holder.remove();
  no.onclick = () => {
    close();
    anchor.focus();
  };
  box.onkeydown = (e) => e.key === 'Escape' && no.onclick();
  yes.onclick = () => {
    close();
    action();
  };
  if (row) row.after(holder);
  else (anchor.closest('.toolbar, .result-foot') || anchor).after(holder);
  no.focus();
}

/** The words shown before a catalog command that changes or deletes something. */
function safetyQuestion(c) {
  const s = c.safety || {};
  return {
    title: s.level === 'remove' ? `${c.name}: this deletes or uninstalls something` : `${c.name}: this changes settings on this computer`,
    lines: [s.warn, c.restorePointFirst ? 'MendKit saves a Windows restore point first. If that cannot be saved, the command does not run.' : s.backup || ''],
    undo: s.undo,
    yes: 'Yes, run it',
  };
}
const isRisky = (c) => !!c.safety && (c.safety.level === 'change' || c.safety.level === 'remove');

/** A button that asks before it acts: the warning opens under it with a clear yes and a cancel. */
function twoStep(label, warning, action) {
  const b = el('button', { className: 'ghost', textContent: label });
  b.onclick = () => confirmFirst(b, { title: `${label}?`, lines: [warning] }, action);
  return b;
}

async function showWinUpgrade() {
  const f = macFrame('Windows 11 upgrade', 'Checks whether this computer can run Windows 11, fixes what a setting can fix, then starts Microsoft\'s own upgrade. Files, apps and settings are kept.');
  const again = el('button', { className: 'ghost', textContent: 'Check again' });
  again.onclick = () => showWinUpgrade();
  f.bar.append(again, f.back);
  f.status.textContent = 'Checking this computer...';
  let r;
  try {
    r = await api.upgradeCheck();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  const { plan, facts } = r;
  f.status.textContent = '';
  const level = { already: 'good', ready: 'good', fixable: 'attention', unsupported: 'problem' }[plan.state];
  f.holder.append(el('div', { className: 'result-head ' + level }, el('div', { className: 'icon big ' + level, textContent: ICONS[level] }), el('div', {}, el('h2', { textContent: plan.headline }), el('p', { className: 'lead', textContent: `${facts.product}${facts.version ? ` ${facts.version}` : ''}, build ${facts.build}. ${facts.cpu}, ${facts.ramGb} GB memory.` }))));
  if (!r.elevated && plan.state !== 'already') f.holder.append(adminNotice());

  if (plan.state === 'already') {
    const e = await api.windowsEol().catch(() => null);
    const wu = el('button', { className: 'ghost', textContent: 'Open Windows Update' });
    wu.onclick = () => api.upgradeOpen('esu');
    const msg = e && e.ends ? (e.state === 'ended' ? `${e.name} stopped getting security updates on ${new Date(e.ends + 'T12:00:00').toLocaleDateString()}. Install the newest version from Windows Update.` : `${e.name} gets security updates until ${new Date(e.ends + 'T12:00:00').toLocaleDateString()}.`) : 'Keep it up to date with Windows Update.';
    f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: msg }), wu));
    return;
  }

  const fixButton = (c) => {
    const go = (fn, after) => run(async () => {
      const res = await fn();
      showResults(res);
      if (after) after();
    });
    switch (c.fix) {
      case 'firmware-tpm':
      case 'firmware-uefi':
        return twoStep('Restart into firmware settings', 'The computer will restart in 10 seconds into its firmware settings. Save your work first. There, look under Security or Advanced for TPM, Intel PTT or AMD fTPM, and under Boot for Secure Boot and UEFI. Save and exit with the key shown (often F10).', () => go(() => api.upgradeFirmware(true)));
      case 'mbr2gpt':
        return twoStep('Convert the drive to GPT', 'Microsoft\'s MBR2GPT tool checks the drive first and only converts if it is safe. Afterwards the computer will NOT start until you switch the firmware from Legacy/CSM to UEFI. Back up first, and save the BitLocker recovery key if the drive is encrypted.', () => go(() => api.upgradeMbr2gpt(true)));
      case 'space': {
        const b = el('button', { className: 'ghost', textContent: 'Free up space' });
        b.onclick = () => showWinSpace();
        return b;
      }
      case 'activate':
      case 'bitlocker-key': {
        const b = el('button', { className: 'ghost', textContent: c.fix === 'activate' ? 'Open activation' : 'Find the recovery key' });
        b.onclick = () => api.upgradeOpen(c.fix);
        return b;
      }
      case 'recheck': {
        const b = el('button', { className: 'ghost', textContent: 'Ask Windows to check' });
        b.onclick = () => go(api.upgradeRecheck, () => {
          const back = el('button', { textContent: 'Back to the upgrade check' });
          back.onclick = () => showWinUpgrade();
          $('#view').append(el('div', { className: 'result-foot' }, back));
        });
        return b;
      }
      default:
        return null;
    }
  };
  const list = el('div', { className: 'results' });
  for (const c of plan.checks) {
    const lvl = c.level === 'unknown' ? 'skipped' : c.level;
    const body = el('div', {}, el('strong', { textContent: c.name }), el('p', { textContent: c.message }));
    const btn = fixButton(c);
    if (btn) body.append(el('div', { className: 'toolbar' }, btn));
    list.append(el('div', { className: 'result ' + lvl }, el('div', { className: 'icon ' + lvl, textContent: ICONS[lvl] }), body));
  }
  f.holder.append(list);

  if (plan.state === 'ready') {
    const start = el('button', { className: 'big run', textContent: 'Start the upgrade' });
    start.onclick = () => run(async () => showResults(await api.upgradeStart()));
    const backup = el('button', { className: 'ghost', textContent: 'Back up first' });
    backup.onclick = () => show('migrate');
    f.holder.append(el('div', { className: 'result-foot' }, start, backup), el('p', { className: 'lead note', textContent: 'MendKit downloads Microsoft\'s Windows 11 Installation Assistant, checks Microsoft signed it, and opens it. It takes about an hour and restarts a few times. Keep a laptop plugged in. For 10 days afterwards, Settings, System, Recovery can go back to Windows 10.' }));
  }
  if (plan.state === 'fixable') f.holder.append(el('p', { className: 'lead note', textContent: 'Work through the items marked above, then click Check again at the top. After changing firmware settings, "Ask Windows to check" updates Windows\' own answer.' }));
  if (plan.state === 'unsupported') {
    f.holder.append(el('h2', { textContent: 'Choices for this computer' }));
    const t = el('table');
    const row = (name, desc, ...buttons) => t.append(el('tr', {}, el('td', {}, el('strong', { textContent: name }), el('br'), el('small', { textContent: desc })), el('td', { className: 'act' }, ...buttons)));
    const esu = el('button', { className: 'ghost', textContent: 'Open Windows Update' });
    esu.onclick = () => api.upgradeOpen('esu');
    row('Keep Windows 10, with security updates until 12 October 2027', 'Microsoft\'s Extended Security Updates are free for home computers. In Windows Update, look for "Enroll now" (it may ask to sign in with a Microsoft account). It buys time; the computer still needs a plan before then.', esu);
    const sw = el('button', { className: 'ghost', textContent: 'Switch to Linux' });
    sw.onclick = () => show('switch');
    row('Switch to Linux', 'Free, kept up to date for years, and runs well on older hardware. The Switch to Linux assistant checks the hardware and lists what replaces each app.', sw);
    if (plan.bypassPossible) {
      const allow = twoStep('Allow the upgrade', 'Microsoft does not support Windows 11 on this processor: it may not get every update, and Microsoft may ask you to go back. Back up first. After this, get the Windows 11 ISO from the ISO Library, open it, and run setup.exe.', () => run(async () => showResults(await api.upgradeAllowUnsupported())));
      const iso = el('button', { className: 'ghost', textContent: 'ISO Library' });
      iso.onclick = () => show('isos');
      row('Upgrade anyway', 'Microsoft documents a setting that lets Windows Setup upgrade a computer whose processor is not on the list, as long as it has a TPM 1.2 or 2.0 chip. It still needs UEFI start-up, so fix that above first. It works, but is unsupported: updates are not guaranteed.', allow, iso);
    }
    row('Replace the computer', 'Often the best value when several things are missing. "Is this computer worth fixing?" on the Dashboard weighs it up.');
    f.holder.append(t);
  }
  syncButtons();
}

async function showWinSpace() {
  const f = macFrame('Free up space', 'Measures what can safely go. Nothing is deleted until you tick it and press Delete. Run MendKit as administrator so Windows\' own files can be cleared too.');
  const scan = el('button', { className: 'big', textContent: 'Measure' });
  f.bar.append(scan, f.back);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Measuring. A full drive can take a few minutes...';
    setProgress(0.4);
    let r;
    try {
      r = await api.winSpaceScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return setProgress(null);
    }
    setProgress(null);
    scan.disabled = false;
    scan.textContent = 'Measure again';
    f.holder.replaceChildren();
    f.status.textContent = `${r.free} free of ${r.total}.`;
    const picks = [];
    const t = el('table');
    for (const it of r.items) {
      const cell = el('td', { className: 'act' });
      if (it.reportOnly) {
        const b = el('button', { className: 'ghost', textContent: 'Show' });
        b.onclick = () => api.winReveal(r.downloads);
        cell.append(b);
      } else {
        const box = el('input', { type: 'checkbox', checked: it.preset });
        picks.push({ id: it.id, box });
        cell.append(box);
      }
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: it.name }), el('br'), el('small', { textContent: it.detail })), el('td', { textContent: it.size }), cell));
    }
    if (!r.items.length) f.holder.append(el('p', { className: 'lead', textContent: 'Nothing large enough to bother with was found.' }));
    else {
      const go = el('button', { className: 'big run', textContent: 'Delete selected' });
      go.onclick = () => {
        const ids = picks.filter((p) => p.box.checked).map((p) => p.id);
        if (!ids.length) return migSafeStatus('Tick at least one item to delete.');
        // Items that cannot be made again are asked about first; caches and temporary files are not.
        const risky = r.items.filter((it) => ids.includes(it.id) && it.confirm);
        const start = () => run(async () => showResults(await api.winSpaceClean(ids, true)));
        if (risky.length) confirmFirst(go, { title: 'Some of the ticked items cannot be brought back', lines: risky.map((it) => `${it.name}: ${it.confirm}`), yes: 'Yes, delete them' }, start);
        else start();
      };
      f.holder.append(t, el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Deleted files do not go to the Recycle Bin, except device backups, which do. Temporary files changed in the last day are kept. Close browsers before clearing their caches. Windows.old and upgrade leftovers are cleared by Windows\' own Disk Cleanup, which shows its own progress window.' }));
    }
    if (r.large.length) {
      f.holder.append(el('h2', { textContent: 'Large files' }), el('p', { className: 'dim', textContent: 'Files over 1 GB in your folders. Look at each yourself; MendKit will not delete them.' }));
      const lt = el('table');
      for (const x of r.large) {
        const b = el('button', { className: 'ghost', textContent: 'Show in folder' });
        b.onclick = () => api.winReveal(x.path);
        lt.append(el('tr', {}, el('td', { textContent: x.label }), el('td', { className: 'act' }, b)));
      }
      f.holder.append(lt);
    }
    syncButtons();
  };
}

async function showWinStartup() {
  const f = macFrame('Startup items', 'Everything that starts with Windows, apart from Windows itself. Turning an item off stops it starting; the program stays installed and can be turned back on here or in Task Manager.');
  const scan = el('button', { className: 'big', textContent: 'Scan' });
  f.bar.append(scan, f.back);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Reading startup programs and checking who signed each one. This takes up to a minute...';
    setProgress(0.4);
    let r;
    try {
      r = await api.winStartupScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return setProgress(null);
    }
    setProgress(null);
    scan.disabled = false;
    scan.textContent = 'Scan again';
    f.holder.replaceChildren();
    const on = r.items.filter((i) => i.enabled);
    const off = r.items.filter((i) => !i.enabled);
    f.status.textContent = `${on.length} item${on.length === 1 ? '' : 's'} start with Windows${off.length ? `, and ${off.length} ${off.length === 1 ? 'is' : 'are'} turned off` : ''}.${r.elevated ? '' : ' Items for every account, scheduled tasks and services need MendKit running as administrator.'}`;
    const picks = [];
    const groups = [
      ['When you sign in', (i) => i.kind === 'run' || i.kind === 'folder'],
      ['Scheduled tasks at sign-in or start-up', (i) => i.kind === 'task'],
      ['Background services', (i) => i.kind === 'service'],
    ];
    for (const [title, test] of groups) {
      const list = on.filter(test).sort((a, b) => (a.essential === b.essential ? (a.hardware === b.hardware ? a.name.localeCompare(b.name) : a.hardware - b.hardware) : a.essential - b.essential));
      if (!list.length) continue;
      f.holder.append(el('h2', { textContent: title }));
      for (const it of list) {
        const box = el('input', { type: 'checkbox', disabled: !!it.essential });
        if (!it.essential) picks.push({ id: it.id, box });
        const body = el('div', {}, el('strong', { textContent: it.name }));
        if (it.essential) body.append(el('span', { className: 'tag', textContent: 'part of Windows' }));
        if (it.missing) body.append(el('span', { className: 'tag', textContent: 'program missing' }));
        if (it.signed === false) body.append(el('span', { className: 'tag hot', textContent: 'not signed' }));
        if (it.hardware) body.append(el('span', { className: 'tag', textContent: 'hardware helper' }));
        body.append(el('ul', { className: 'found' },
          el('li', { textContent: `Made by: ${it.signer || it.publisher || 'unknown'}` }),
          el('li', { textContent: `Runs: ${it.file || it.command}` }),
          el('li', { textContent: `For: ${it.scope === 'user' ? 'your account' : 'everyone on this computer'}` })));
        if (it.missing) body.append(el('p', { className: 'dim', textContent: 'The program it starts is gone: a leftover from something uninstalled. Safe to turn off.' }));
        if (it.hardware) body.append(el('p', { className: 'dim', textContent: 'Belongs to a hardware maker (sound, touchpad, graphics or similar). Leave it on unless you know it is not needed.' }));
        f.holder.append(el('div', { className: 'result ' + (it.signed === false ? 'attention' : '') }, el('div', { className: 'chk' }, box), body));
      }
    }
    if (picks.length) {
      const go = el('button', { className: 'big run', textContent: 'Turn off selected' });
      go.onclick = () => {
        const ids = picks.filter((p) => p.box.checked).map((p) => p.id);
        if (!ids.length) return migSafeStatus('Tick at least one item.');
        run(async () => showResults(await api.winStartupOff(ids)));
      };
      f.holder.append(el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Not sure what something is? Search its name before turning it off. Restart afterwards and check everything still works.' }));
    }
    if (off.length) {
      f.holder.append(el('h2', { textContent: 'Turned off' }));
      const t = el('table');
      for (const o of off) {
        const b = el('button', { className: 'ghost', textContent: 'Turn back on' });
        b.onclick = () => run(async () => showResults(await api.winStartupOn([o.id])));
        t.append(el('tr', {}, el('td', { textContent: `${o.name}${o.kind === 'service' ? ' (service)' : o.kind === 'task' ? ' (scheduled task)' : ''}` }), el('td', { className: 'act' }, b)));
      }
      f.holder.append(t);
    }
    syncButtons();
  };
}

// ---------- Switch to Linux ----------

async function renderSwitch(view) {
  const back = el('button', { className: 'ghost', textContent: 'Back to Dashboard' });
  back.onclick = () => show('dashboard');
  view.append(el('div', { className: 'toolbar' }, back), el('h1', { textContent: 'Switch to Linux' }), el('p', { className: 'lead', textContent: 'For a computer that cannot run Windows 11, or whose owner wants a free system that keeps getting updates. Linux Mint looks and works much like Windows. Work through the steps in order; nothing changes on this computer until step 4.' }));
  if (state.info.platform !== 'win32') {
    view.append(el('p', { className: 'lead', textContent: 'Run this on the Windows computer that will switch. On a computer that already runs Linux, use the "First setup after installing Linux" recipe and the "New Linux computer" setup profile.' }));
    return;
  }
  const status = el('p', { className: 'lead mig-status', textContent: 'Checking the hardware and the installed programs. This takes a minute or two...' });
  view.append(status);
  setProgress(0.4);
  let r;
  try {
    r = await api.switchCheck();
  } catch (err) {
    status.textContent = errText(err);
    return setProgress(null);
  }
  setProgress(null);
  if (state.screen !== 'switch') return;
  const head = { good: ['good', 'This computer is a good fit for Linux'], 'extra-steps': ['attention', 'Linux will run well, with a few extra steps'], 'not-recommended': ['problem', 'Linux is not recommended on this computer'] }[r.verdict];
  status.replaceWith(el('div', { className: 'result-head ' + head[0] }, el('div', { className: 'icon big ' + head[0], textContent: ICONS[head[0]] }), el('div', {}, el('h1', { textContent: head[1] }), el('p', { className: 'lead', textContent: r.verdict === 'not-recommended' ? 'See the red items below.' : `Recommended: ${r.distro}.` }))));
  view.append(el('h2', { textContent: '1. The hardware' }));
  for (const c of r.checks) view.append(el('div', { className: 'result ' + (c.level === 'good' ? '' : c.level) }, el('div', { className: 'icon ' + c.level, textContent: ICONS[c.level] }), el('div', {}, el('strong', { textContent: c.title }), el('p', { textContent: c.text }))));

  view.append(el('h2', { textContent: '2. The apps' }), el('p', { className: 'dim', textContent: 'Windows programs do not run on Linux. Here is what takes their place. Show this list to the owner before going ahead.' }));
  const t = el('table');
  t.append(el('tr', {}, el('th', { textContent: 'On Windows' }), el('th', { textContent: 'On Linux' })));
  for (const a of [...r.apps, ...r.replacements]) t.append(el('tr', {}, el('td', { textContent: a.name }), el('td', { textContent: a.linux, className: a.ok ? '' : 'warn' })));
  view.append(t);
  if (r.unknown.length) {
    const d = el('details', {}, el('summary', { textContent: `${r.unknown.length} other programs (check any the owner relies on)` }), el('ul', { className: 'found' }, ...r.unknown.map((n) => el('li', { textContent: n }))));
    view.append(d);
  }

  const btn = (label, fn) => {
    const b = el('button', { className: 'ghost', textContent: label });
    b.onclick = fn;
    return b;
  };
  const guide = (id) => () => {
    state.guide = id;
    show('guides');
  };
  view.append(
    el('h2', { textContent: '3. Back up the files' }),
    el('p', { textContent: 'Copy everything to an external drive with MendKit, so it can be restored on Linux. Also note down Wi-Fi passwords and make sure browser passwords are synced or exported (Move saved passwords).' }),
    el('div', { className: 'toolbar' }, btn('Back up to a drive', () => show('migrate')), btn('How to back up', guide('mk-drive-backup'))),
    el('h2', { textContent: '4. Make the Linux USB stick' }),
    el('p', { textContent: `Download ${r.distro} and write it to a USB stick of 8 GB or more with Rufus or Ventoy.` }),
    el('div', { className: 'toolbar' }, btn('Open the ISO Library', () => show('isos')), btn('Rufus guide', guide('rufus')), btn('Ventoy guide', guide('ventoy'))),
    el('h2', { textContent: '5. Install Linux' }),
    el('p', { textContent: 'Start the computer from the stick, try Linux first to check Wi-Fi, sound and the screen work, then install. The guide walks through every screen.' }),
    el('div', { className: 'toolbar' }, btn('Open the installation guide', guide('switch-linux'))),
    el('h2', { textContent: '6. After installing' }),
    el('p', { textContent: 'Install MendKit on the new Linux system, run the "First setup after installing Linux" recipe, apply the "New Linux computer" setup profile, then Restore from a drive to bring the files and apps back.' }),
  );
}

// ---------- Linux tools ----------

async function showLinuxStartup() {
  const f = macFrame('Startup items', 'Programs that start when you sign in, and services that start with the computer. Ones the system needs are shown but cannot be ticked. Turning something off does not uninstall it.');
  const scan = el('button', { className: 'big', textContent: 'Scan' });
  f.bar.append(scan, f.back);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Reading startup programs and services...';
    let r;
    try {
      r = await api.linuxStartupScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return;
    }
    scan.disabled = false;
    scan.textContent = 'Scan again';
    f.holder.replaceChildren();
    const optional = r.items.filter((i) => !i.essential);
    f.status.textContent = `${optional.length} item${optional.length === 1 ? '' : 's'} can be turned off. Tick the ones you do not use.`;
    const picks = [];
    for (const [title, kinds] of [['When you sign in', ['autostart', 'user-service']], ['With the computer', ['system-service']]]) {
      const list = r.items.filter((i) => kinds.includes(i.kind)).sort((a, b) => a.essential - b.essential);
      if (!list.length) continue;
      f.holder.append(el('h2', { textContent: title }));
      for (const it of list) {
        const box = el('input', { type: 'checkbox', disabled: it.essential });
        if (!it.essential) picks.push({ id: it.id, box });
        const body = el('div', {}, el('strong', { textContent: it.name }));
        if (it.essential) body.append(el('span', { className: 'tag', textContent: 'needed by the system' }));
        body.append(el('p', { className: 'dim', textContent: it.detail }));
        f.holder.append(el('div', { className: 'result' }, el('div', { className: 'chk' }, box), body));
      }
    }
    if (picks.length) {
      const go = el('button', { className: 'big run', textContent: 'Turn off selected' });
      go.onclick = () => {
        const ids = picks.filter((p) => p.box.checked).map((p) => p.id);
        if (!ids.length) return migSafeStatus('Tick at least one item.');
        run(async () => showResults(await api.linuxStartupOff(ids)));
      };
      f.holder.append(el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Services for the whole computer ask for your password. If you are not sure what something does, search its name before turning it off.' }));
    }
    if (r.off.length) {
      f.holder.append(el('h2', { textContent: 'Turned off by MendKit' }));
      const t = el('table');
      for (const o of r.off) {
        const b = el('button', { className: 'ghost', textContent: 'Turn back on' });
        b.onclick = () => run(async () => showResults(await api.linuxStartupOn(o.id)));
        t.append(el('tr', {}, el('td', { textContent: `${o.name} (${new Date(o.when).toLocaleDateString()})` }), el('td', { className: 'act' }, b)));
      }
      f.holder.append(t);
    }
    if (r.cron.length) f.holder.append(el('h2', { textContent: 'Scheduled jobs (crontab)' }), el('ul', { className: 'found' }, ...r.cron.map((c) => el('li', { textContent: c }))), el('p', { className: 'dim', textContent: 'To change these, run crontab -e in Terminal.' }));
    syncButtons();
  };
}

async function showLinuxSpace() {
  const f = macFrame('Free up space', 'Measures what can safely go. Nothing is deleted until you tick it and press Delete.');
  const scan = el('button', { className: 'big', textContent: 'Measure' });
  f.bar.append(scan, f.back);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Measuring. This can take a minute...';
    setProgress(0.5);
    let r;
    try {
      r = await api.linuxSpaceScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return setProgress(null);
    }
    setProgress(null);
    scan.disabled = false;
    scan.textContent = 'Measure again';
    f.holder.replaceChildren();
    f.status.textContent = r.free ? `${r.free} free of ${r.total}.` : '';
    const picks = [];
    const t = el('table');
    for (const it of r.items) {
      const box = el('input', { type: 'checkbox', checked: it.preset });
      picks.push({ id: it.id, box });
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: it.name }), el('br'), el('small', { textContent: it.detail })), el('td', { textContent: it.size }), el('td', { className: 'act' }, box)));
    }
    if (!r.items.length) f.holder.append(el('p', { className: 'lead', textContent: 'Nothing large enough to bother with was found.' }));
    else {
      const go = el('button', { className: 'big run', textContent: 'Delete selected' });
      go.onclick = () => {
        const ids = picks.filter((p) => p.box.checked).map((p) => p.id);
        if (!ids.length) return migSafeStatus('Tick at least one item to delete.');
        // Items that cannot be made again are asked about first; caches and temporary files are not.
        const risky = r.items.filter((it) => ids.includes(it.id) && it.confirm);
        const start = () => run(async () => showResults(await api.linuxSpaceClean(ids, true)));
        if (risky.length) confirmFirst(go, { title: 'Some of the ticked items cannot be brought back', lines: risky.map((it) => `${it.name}: ${it.confirm}`), yes: 'Yes, delete them' }, start);
        else start();
      };
      f.holder.append(t, el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Deleted files do not go to the Trash. Items for the whole computer ask for your password.' }));
    }
    if (r.large.length) {
      f.holder.append(el('h2', { textContent: 'Large files' }), el('p', { className: 'dim', textContent: 'Files over 1 GB in your folders. Look at each yourself; MendKit will not delete them.' }));
      const lt = el('table');
      for (const x of r.large) {
        const b = el('button', { className: 'ghost', textContent: 'Show in folder' });
        b.onclick = () => api.linuxReveal(x.path);
        lt.append(el('tr', {}, el('td', { textContent: x.label }), el('td', { className: 'act' }, b)));
      }
      f.holder.append(lt);
    }
    syncButtons();
  };
}

async function showLinuxBoot() {
  const f = macFrame('Repair a system that will not start', 'Run this from a Linux live USB (for example the Ubuntu or Mint installer, choosing "Try"), on the computer whose Linux will not start. It repairs the installed system on the drive.');
  f.bar.append(f.back);
  let info;
  try {
    info = await api.linuxBootInfo();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!info.live) f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: 'This does not look like a live USB session. Repairing the system you are running from can fail; for that, use "Rebuild the startup menu" and "Rebuild the startup files" in Repair instead.' })));
  if (info.locked.length) f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: `Encrypted partitions (${info.locked.join(', ')}) are locked. Open the Files app, click the encrypted drive, type its password, then come back and open this screen again.` })));
  if (info.lvm) {
    const b = el('button', { className: 'ghost', textContent: 'Look for LVM partitions' });
    b.onclick = () => run(async () => {
      showResults(await api.linuxBootLvm());
    });
    f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: 'This drive uses LVM. If the system partition is not listed below, click this first.' }), b));
  }
  if (!info.roots.length) {
    f.status.textContent = 'No Linux system partitions were found. Unlock encrypted drives first, or check the drive is connected.';
    return;
  }
  const sel = el('select', { className: 'text' });
  for (const r of info.roots) sel.append(el('option', { value: r.path, textContent: r.label }));
  const fsck = el('input', { type: 'checkbox', checked: true });
  const grub = el('input', { type: 'checkbox', checked: true });
  const initr = el('input', { type: 'checkbox', checked: false });
  const go = el('button', { className: 'big run', textContent: 'Repair it' });
  go.onclick = () => confirmFirst(go, {
    title: `Repair the system on ${sel.value}?`,
    lines: [
      fsck.checked ? 'The file system check fixes what it finds without asking. On a drive that is failing, that can lose files: copy anything important off first if the drive has been making errors.' : '',
      grub.checked ? 'The boot loader is installed again on that drive, replacing the one there. Another system that starts from the same drive may need its menu entry rebuilt.' : '',
      initr.checked ? 'The start-up images of the installed system are rebuilt.' : '',
    ],
    undo: 'These repairs cannot be undone. Back up the drive first if in doubt (Disk image, or Migrate).',
    yes: 'Yes, repair it',
  }, () => run(async () => showResults(await api.linuxBootRepair(sel.value, { fsck: fsck.checked, grub: grub.checked, initramfs: initr.checked }, true))));
  f.holder.append(
    el('h2', { textContent: '1. The installed system\'s partition' }),
    el('p', { className: 'dim', textContent: 'Choose the partition holding the installed Linux (usually the largest ext4 or btrfs one). MendKit checks it really holds a system before changing anything.' }),
    sel,
    el('h2', { textContent: '2. What to repair' }),
    el('label', { className: 'switch' }, fsck, 'Check and repair the file system (the partition must not be open)'),
    el('label', { className: 'switch' }, grub, `Reinstall and rebuild the startup menu (GRUB, ${info.uefi ? 'UEFI' : 'legacy BIOS'})`),
    el('label', { className: 'switch' }, initr, 'Rebuild the startup files (initramfs), for a system that stops at a black screen or "emergency mode"'),
    el('div', { className: 'result-foot' }, go),
    el('p', { className: 'lead note', textContent: 'Needs the internet for Fedora. Afterwards, remove the USB stick and restart.' }),
  );
  syncButtons();
}

async function showLinuxUpgrade() {
  const f = macFrame('Upgrade to the next version', 'Moves this computer to the next release of its Linux, keeping files, apps and settings. Checks come first; nothing starts until you click.');
  f.bar.append(f.back);
  f.status.textContent = 'Checking the computer is ready...';
  let r;
  try {
    r = await api.linuxUpgradeCheck();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  f.status.textContent = r.name;
  for (const c of r.checks) f.holder.append(el('div', { className: 'result ' + (c.level === 'good' ? '' : c.level) }, el('div', { className: 'icon ' + c.level, textContent: ICONS[c.level] }), el('div', {}, el('span', { textContent: c.text }))));
  if (r.method === 'manual') {
    f.holder.append(el('p', { className: 'lead', textContent: 'MendKit does not run upgrades for this distribution. Follow its own release notes.' }));
    return;
  }
  const blocked = r.checks.some((c) => c.level === 'problem');
  const go = el('button', { className: 'big run', textContent: r.method === 'fedora' ? `Download Fedora ${r.fedoraNext}` : 'Start the upgrade', disabled: blocked });
  go.onclick = () => run(async () => {
    const res = await api.linuxUpgradeStart();
    if (res && res.launched) {
      migSafeStatus(`${res.launched} has opened. Follow its steps; it asks for your password and takes an hour or more.`);
      return;
    }
    showResults(res);
    const reboot = el('button', { className: 'big run', textContent: 'Restart and upgrade' });
    reboot.onclick = () => confirmFirst(reboot, { title: 'Restart and upgrade now?', lines: ['The computer restarts straight away and installs the new Fedora release. That takes up to an hour, and it cannot be used or switched off until it finishes. Save and close everything first.'], undo: 'An upgrade cannot be undone by MendKit. Restore a Timeshift snapshot or your backup to go back.', yes: 'Yes, restart and upgrade' }, () => run(async () => showResults(await api.linuxUpgradeReboot(true))));
    $('#view').append(el('div', { className: 'notice info' }, el('span', { textContent: 'When the download has finished without errors, save your work and click Restart and upgrade. The computer restarts, upgrades (30 to 60 minutes) and restarts again.' }), reboot));
  });
  f.holder.append(el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: blocked ? 'Fix the items marked in red first.' : r.method === 'fedora' ? 'MendKit downloads the new release, then you restart to install it.' : 'The distribution\'s own upgrade tool opens and guides you through it.' }));
  syncButtons();
}

// ---------- Mac tools ----------

/** Common frame for the Mac tool screens: title, lead, a status line and a holder for results. */
function macFrame(title, lead) {
  const view = $('#view');
  view.replaceChildren();
  view.scrollTop = 0;
  // Back returns to the screen the tool was opened from (Repair, the Dashboard or the search results).
  const back = el('button', { className: 'ghost', textContent: 'Back' });
  back.onclick = () => show(state.screen);
  const status = el('p', { className: 'lead mig-status', role: 'status' });
  const holder = el('div');
  const bar = el('div', { className: 'toolbar' });
  view.append(el('h1', { textContent: title }), el('p', { className: 'lead', textContent: lead }), bar, status, holder);
  view.scrollTop = 0;
  return { view, back, status, holder, bar };
}
const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

async function showMacStartup() {
  const f = macFrame('Startup items', 'Programs set to start with the Mac or run in the background, leaving out Apple\'s own. Most belong to apps you installed. Removing one stops it starting; the app itself stays.');
  const scan = el('button', { className: 'big', textContent: 'Scan' });
  f.bar.append(scan, f.back);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Reading startup items and checking who signed each one...';
    let r;
    try {
      r = await api.macStartupScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return;
    }
    scan.disabled = false;
    scan.textContent = 'Scan again';
    f.holder.replaceChildren();
    f.status.textContent = r.items.length ? `${r.items.length} startup or background item${r.items.length === 1 ? '' : 's'} not made by Apple. Tick the ones you do not recognise or no longer want.` : 'Nothing but Apple\'s own items starts with this Mac.';
    const picks = [];
    for (const it of r.items) {
      const box = el('input', { type: 'checkbox' });
      picks.push({ id: it.id, box });
      const body = el('div', {}, el('strong', { textContent: it.label }));
      if (it.running) body.append(el('span', { className: 'tag hot', textContent: 'running now' }));
      if (it.missing) body.append(el('span', { className: 'tag', textContent: 'program missing' }));
      if (it.signer === 'Not signed') body.append(el('span', { className: 'tag hot', textContent: 'not signed' }));
      body.append(el('ul', { className: 'found' },
        el('li', { textContent: `Made by: ${it.signer}` }),
        el('li', { textContent: `Runs: ${it.program || 'unknown'}` }),
        el('li', { textContent: `For: ${it.scope === 'user' ? 'your account' : it.scope === 'system' ? 'the whole Mac, before anyone signs in' : 'every account'}` }),
        el('li', { textContent: `File: ${it.file}` })));
      if (it.missing) body.append(el('p', { className: 'dim', textContent: 'The program it starts is gone, so this is a leftover from something removed. Safe to remove.' }));
      f.holder.append(el('div', { className: 'result ' + (it.signer === 'Not signed' ? 'attention' : '') }, el('div', { className: 'chk' }, box), body));
    }
    if (r.items.length) {
      const remove = el('button', { className: 'big run', textContent: 'Remove selected' });
      remove.onclick = () => {
        const ids = picks.filter((p) => p.box.checked).map((p) => p.id);
        if (!ids.length) return migSafeStatus('Tick at least one item to remove.');
        run(async () => showResults(await api.macStartupRemove(ids)));
      };
      f.holder.append(el('div', { className: 'result-foot' }, remove), el('p', { className: 'lead note', textContent: 'Items for every account or the whole Mac need your Mac password. Removed items are moved aside, not deleted.' }));
    }
    if (r.loginItems.length) {
      f.holder.append(el('h2', { textContent: 'Login items' }), el('p', { className: 'dim', textContent: 'Apps that open when you sign in.' }));
      const t = el('table');
      for (const n of r.loginItems) {
        const b = el('button', { className: 'ghost', textContent: 'Remove' });
        b.onclick = () => confirmFirst(b, { title: `Stop ${n} opening when you sign in?`, lines: ['It is taken off the login items list. The app itself is not removed.'], undo: 'Add it again in System Settings, General, Login Items.', yes: 'Yes, take it off the list', danger: false }, async () => {
          try {
            await api.macLoginItemRemove(n);
            b.closest('tr').remove();
          } catch (err) {
            migSafeStatus(errText(err));
          }
        });
        t.append(el('tr', {}, el('td', { textContent: n }), el('td', { className: 'act' }, b)));
      }
      f.holder.append(t);
    }
    syncButtons();
  };
}

async function showMacSpace() {
  const f = macFrame('Free up space', 'Measures what can safely go. Nothing is deleted until you tick it and press Delete.');
  const scan = el('button', { className: 'big', textContent: 'Measure' });
  f.bar.append(scan, f.back);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Measuring. Large folders can take a minute...';
    setProgress(0.5);
    let r;
    try {
      r = await api.macSpaceScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return setProgress(null);
    }
    setProgress(null);
    scan.disabled = false;
    scan.textContent = 'Measure again';
    f.holder.replaceChildren();
    f.status.textContent = r.free ? `${r.free} free of ${r.total}.` : '';
    const picks = [];
    const t = el('table');
    for (const it of r.items) {
      const cell = el('td', { className: 'act' });
      if (it.reportOnly) {
        const b = el('button', { className: 'ghost', textContent: 'Show' });
        b.onclick = () => api.macReveal(it.paths[0]);
        cell.append(b);
      } else {
        const box = el('input', { type: 'checkbox', checked: /^(caches|logs|ios-updates|mail-downloads|xcode)$/.test(it.id) });
        picks.push({ id: it.id, box });
        cell.append(box);
      }
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: it.name }), el('br'), el('small', { textContent: it.detail })), el('td', { textContent: it.size }), cell));
    }
    if (!r.items.length) f.holder.append(el('p', { className: 'lead', textContent: 'Nothing large enough to bother with was found.' }));
    else f.holder.append(t);
    if (picks.length) {
      const go = el('button', { className: 'big run', textContent: 'Delete selected' });
      go.onclick = () => {
        const ids = picks.filter((p) => p.box.checked).map((p) => p.id);
        if (!ids.length) return migSafeStatus('Tick at least one item to delete.');
        // Items that cannot be made again are asked about first; caches and temporary files are not.
        const risky = r.items.filter((it) => ids.includes(it.id) && it.confirm);
        const start = () => run(async () => showResults(await api.macSpaceClean(ids, true)));
        if (risky.length) confirmFirst(go, { title: 'Some of the ticked items cannot be brought back', lines: risky.map((it) => `${it.name}: ${it.confirm}`), yes: 'Yes, delete them' }, start);
        else start();
      };
      f.holder.append(el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Deleted files do not go to the Trash. If the Trash or a device backup cannot be deleted, give MendKit Full Disk Access in System Settings, Privacy & Security.' }));
    }
    if (r.large.length) {
      f.holder.append(el('h2', { textContent: 'Large files' }), el('p', { className: 'dim', textContent: 'Files over 1 GB in your folders. Look at each yourself; MendKit will not delete them.' }));
      const lt = el('table');
      for (const x of r.large) {
        const b = el('button', { className: 'ghost', textContent: 'Show in Finder' });
        b.onclick = () => api.macReveal(x.path);
        lt.append(el('tr', {}, el('td', { textContent: x.label }), el('td', { className: 'act' }, b)));
      }
      f.holder.append(lt);
    }
    syncButtons();
  };
}

async function showMacAppFix() {
  const f = macFrame('Fix an app that will not open', 'When macOS says an app "is damaged and can\'t be opened" or "cannot be checked for malicious software", it is usually just blocked because it came from the internet without Apple\'s approval. Only do this for apps you trust, from their maker\'s own website.');
  const pick = el('button', { className: 'big', textContent: 'Choose the app' });
  f.bar.append(pick, f.back);
  pick.onclick = async () => {
    let a;
    try {
      a = await api.macAppPick();
    } catch (err) {
      return (f.status.textContent = errText(err));
    }
    if (!a) return;
    f.holder.replaceChildren();
    f.status.textContent = '';
    const resign = el('input', { type: 'checkbox', checked: !a.signedOk });
    f.holder.append(
      el('h2', { textContent: a.name }),
      el('ul', { className: 'found' },
        el('li', { textContent: a.quarantined ? 'Blocked as downloaded from the internet: yes' : 'Blocked as downloaded from the internet: no' }),
        el('li', { textContent: a.signedOk ? 'Signature: valid' : `Signature: not valid (${a.signNote || 'no details'})` })),
      el('label', { className: 'switch' }, resign, 'Also re-sign it on this Mac (for apps that still say "damaged" afterwards)'),
    );
    const go = el('button', { className: 'big run', textContent: `Fix ${a.name}` });
    go.onclick = () => run(async () => showResults(await api.macAppFix(a.path, resign.checked)));
    f.holder.append(el('div', { className: 'result-foot' }, go));
    syncButtons();
  };
}

async function showMacDrive() {
  const f = macFrame('Check another drive', 'Checks the file system on an external drive or USB stick. To check the Mac\'s own drive, use the Disk check recipe instead.');
  f.bar.append(f.back);
  let vols = [];
  try {
    vols = await api.macVolumes();
  } catch (err) {
    f.status.textContent = errText(err);
  }
  if (!vols.length) {
    f.status.textContent = 'No other drives are connected. Plug one in, then open this again.';
    return;
  }
  const sel = el('select');
  for (const v of vols) sel.append(el('option', { value: v.id, textContent: v.label }));
  const repair = el('input', { type: 'checkbox' });
  const go = el('button', { className: 'big run', textContent: 'Check drive' });
  repair.onchange = () => (go.textContent = repair.checked ? 'Repair drive' : 'Check drive');
  go.onclick = () => run(async () => showResults(await api.macVolumeCheck(sel.value, repair.checked)));
  f.holder.append(sel, el('label', { className: 'switch' }, repair, 'Repair problems it finds (asks for your Mac password; the drive is unavailable while it runs)'), el('div', { className: 'result-foot' }, go));
  syncButtons();
}

// ---------- ISO Library ----------

async function renderIsos(view) {
  view.append(el('h1', { textContent: 'ISO Library' }), el('p', { className: 'lead', textContent: 'Installer and rescue images worth keeping on a technician USB stick. Tick the ones you want and MendKit opens each official download page, so you always get the current version from the publisher.' }));
  const isos = await api.isos();
  if (state.screen !== 'isos') return;
  if (state.mode === 'technician') await usbCard(view);
  if (state.screen !== 'isos') return;
  if (state.mode === 'technician' && typeof drivesCards === 'function') drivesCards(view); // drives-usb
  const boxes = [];
  const go = el('button', { className: 'primary', textContent: 'Open selected download pages' });
  const count = () => {
    const n = boxes.filter((b) => b.box.checked).length;
    go.textContent = n ? `Open ${n} download page${n === 1 ? '' : 's'}` : 'Open selected download pages';
  };
  const all = el('button', { className: 'ghost', textContent: 'Select all' });
  const none = el('button', { className: 'ghost', textContent: 'Clear selection' });
  const setAll = (on) => {
    // Select all only ticks what the search is showing.
    for (const b of boxes) if (!on || !b.row.hidden) b.box.checked = on;
    count();
  };
  all.onclick = () => setAll(true);
  none.onclick = () => setAll(false);
  go.onclick = async () => {
    const ids = boxes.filter((b) => b.box.checked).map((b) => b.id);
    if (!ids.length) return migSafeStatus('Tick at least one item first.');
    const n = await api.isoOpen(ids);
    migSafeStatus(`Opened ${n} download page${n === 1 ? '' : 's'} in your browser.`);
  };
  view.append(el('div', { className: 'toolbar' }, searchBar(view, 'Search the ISO library'), all, none, go), noMatch());
  for (const group of [...new Set(isos.map((i) => i.group))]) {
    view.append(el('h2', { textContent: group }));
    const t = el('table', { className: 'searchable' });
    for (const i of isos.filter((x) => x.group === group)) {
      const box = el('input', { type: 'checkbox' });
      box.onchange = count;
      boxes.push({ id: i.id, box });
      const one = el('button', { className: 'ghost', textContent: 'Open page' });
      one.onclick = () => api.isoOpen([i.id]);
      const row = el('tr', { className: 'searchable' }, el('td', { className: 'chk' }, box), el('td', {}, el('strong', { textContent: i.name }), el('span', { className: 'tag', textContent: i.size }), el('span', { className: 'tag', textContent: i.site }), el('br'), el('small', { textContent: i.description })), el('td', { className: 'act' }, one));
      boxes[boxes.length - 1].row = row;
      t.append(row);
    }
    view.append(t);
  }
  const guide = el('button', { className: 'ghost', textContent: 'How to make the USB stick' });
  guide.onclick = () => {
    state.guide = 'ventoy';
    show('guides');
  };
  view.append(el('div', { className: 'notice info' }, el('span', { textContent: 'To use these, install Ventoy on a USB stick once, then copy the ISO files onto it. The stick then offers a menu of them at startup.' }), guide));
}

async function usbCard(view) {
  const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const info = await api.usbInfo();
  const box = el('div', { className: 'card up' }, el('strong', { textContent: 'Build a technician USB' }), el('p', { className: 'lead', textContent: `Copies a portable MendKit (runs on ${info.system} with nothing to install, and keeps its logs on the stick) and your downloaded ISO files onto a USB stick. Put Ventoy on the stick first if you want it to start computers from the ISOs.` }));
  if (info.portable) box.append(el('p', { className: 'lead note', textContent: `This is a portable copy. Its settings and logs are kept in ${info.dataDir}.` }));
  const target = el('span', { className: 'dim', textContent: 'No drive chosen' });
  let chosen = null;
  const pick = el('button', { className: 'ghost', textContent: 'Choose the USB stick' });
  pick.onclick = async () => {
    try {
      const t = await api.usbPick();
      if (!t) return;
      chosen = t;
      target.textContent = `${t.dir} (${t.free} free)${t.ventoy ? ', Ventoy found' : ''}`;
      target.className = '';
    } catch (err) {
      migSafeStatus(errText(err));
    }
  };
  const appBox = el('input', { type: 'checkbox', checked: info.canCopyApp, disabled: !info.canCopyApp });
  const cacheBox = el('input', { type: 'checkbox', checked: !!info.cache.count && info.canCopyApp, disabled: !info.cache.count || !info.canCopyApp });
  const list = el('div', { className: 'ticks' });
  let isoBoxes = [];
  const paint = (items) => {
    isoBoxes = items.map((i) => ({ path: i.path, box: el('input', { type: 'checkbox', checked: true }), name: `${i.name} (${i.size})` }));
    list.replaceChildren(el('label', { className: 'switch' }, appBox, `Portable MendKit (${info.appSize})`), ...(info.cache.count ? [el('label', { className: 'switch', title: 'The portable MendKit installs these when there is no internet' }, cacheBox, `Offline installers (${info.cache.count} tool${info.cache.count === 1 ? '' : 's'}, ${info.cache.size})`)] : []), ...isoBoxes.map((b) => el('label', { className: 'switch' }, b.box, b.name)));
  };
  paint(info.isos);
  const add = el('button', { className: 'ghost', textContent: 'Add ISO files' });
  add.onclick = async () => paint(await api.usbAddIsos());
  const go = el('button', { className: 'run', textContent: 'Copy to the stick' });
  go.onclick = () => {
    if (!chosen) return migSafeStatus('Choose the USB stick first.');
    run(async () => showResults(await api.usbBuild(appBox.checked, isoBoxes.filter((b) => b.box.checked).map((b) => b.path), appBox.checked && cacheBox.checked)), api.usbCancel);
  };
  box.append(el('div', { className: 'toolbar' }, pick, target), list, el('p', { className: 'lead note', textContent: info.isos.length ? 'ISO files found in your Downloads folder are listed. Nothing already on the stick is removed.' : 'No ISO files were found in your Downloads folder. Download some from the list below, then use Add ISO files.' }), el('div', { className: 'toolbar' }, add, go));
  view.append(box);
  syncButtons();
}

// ---------- Reinstall assistant ----------

async function renderReinstall(view) {
  const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  view.append(el('h1', { textContent: 'Reinstall assistant' }), el('p', { className: 'lead', textContent: 'Checking this computer...' }));
  const info = await api.reinstallInfo();
  if (state.screen !== 'reinstall') return;
  view.lastChild.textContent = `Reinstalls the system over itself when repairs do not hold. This computer: ${info.system}.`;
  view.append(el('h2', { textContent: 'Before you start' }));
  const list = el('div', { className: 'results' });
  for (const c of info.checks) list.append(el('div', { className: 'result ' + c.level }, el('div', { className: 'icon ' + c.level, textContent: ICONS[c.level] }), el('div', {}, el('p', { className: 'plain', textContent: c.text }))));
  const img = el('button', { className: 'ghost', textContent: 'Make a backup image' });
  img.onclick = () => show('drive');
  const files = el('button', { className: 'ghost', textContent: 'Back up files to a drive' });
  files.onclick = () => {
    mig.role = 'backup';
    show('migrate');
  };
  view.append(list, el('div', { className: 'toolbar' }, img, files));
  const steps = (items) => el('ol', { className: 'guide' }, ...items.map((t) => el('li', { textContent: t })));
  if (info.platform === 'win32') {
    const rec = el('button', { className: 'run', textContent: 'Open Windows Recovery settings' });
    rec.onclick = () => api.reinstallOpenRecovery();
    view.append(el('div', { className: 'card up' }, el('strong', { textContent: 'Option 1: Reinstall through Windows Update (easiest)' }), el('p', { className: 'lead', textContent: 'Windows 11 (23H2 and later) can download a fresh copy of itself and reinstall, keeping files, apps and settings. It needs a working internet connection and takes about an hour.' }), steps(['Click the button below.', 'Next to "Fix problems using Windows Update", click "Reinstall now".', 'Leave the computer plugged in. It restarts by itself when it is ready.']), el('div', { className: 'toolbar' }, rec)));
    const chosen = el('span', { className: 'dim', textContent: 'No ISO chosen' });
    const pick = el('button', { className: 'ghost', textContent: 'Choose the Windows ISO' });
    const go = el('button', { className: 'run', textContent: 'Start the repair install' });
    let have = false;
    pick.onclick = async () => {
      const f = await api.reinstallPickIso();
      if (!f) return;
      have = true;
      chosen.textContent = `${f.path} (${f.size})`;
      chosen.className = '';
    };
    go.onclick = async () => {
      if (!have) return migSafeStatus('Choose the Windows ISO file first.');
      try {
        const r = await api.reinstallStart();
        migSafeStatus(`Windows Setup was started from drive ${r.letter}:. Follow the steps listed under Option 2.`);
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    const iso = el('button', { className: 'ghost', textContent: 'Get a Windows ISO' });
    iso.onclick = () => show('isos');
    view.append(el('div', { className: 'card up' }, el('strong', { textContent: 'Option 2: Repair install from a Windows ISO' }), el('p', { className: 'lead', textContent: `Use this on Windows 10, when Option 1 is missing or fails, or with no internet. The ISO must be the same Windows (10 or 11), the same language${info.lang ? ` (${info.lang})` : ''} and the same or a newer version, or Setup will not offer to keep apps.` }), el('div', { className: 'toolbar' }, iso, pick, chosen), steps(['Click "Start the repair install". MendKit opens the ISO and starts Windows Setup.', 'In Setup, choose "Change how Setup downloads updates" and "Not right now" if the computer is offline.', 'On "Choose what to keep", pick "Keep personal files and apps". If that choice is greyed out, the ISO does not match this Windows: stop and get the right one.', 'Click Install. The computer restarts several times over 30 to 90 minutes.', 'Afterwards, run Updates in MendKit, then check Device Manager for missing drivers.']), el('div', { className: 'toolbar' }, go)));
    view.append(el('div', { className: 'card up' }, el('strong', { textContent: 'If Windows will not start at all' }), el('p', { className: 'lead', textContent: 'Copy the files off first with Migrate, "Copy from an old drive" (from another computer), then install Windows fresh from a USB stick made with the ISO Library.' })));
  } else if (info.platform === 'darwin') {
    view.append(el('div', { className: 'card up' }, el('strong', { textContent: 'Reinstall macOS, keeping your files' }), el('p', { className: 'lead', textContent: 'macOS Recovery reinstalls the system without erasing your files, apps or settings, as long as you do not erase the disk first.' }), steps(['Make a Time Machine backup first.', 'Shut the Mac down.', 'Apple silicon: hold the power button until "Loading startup options" shows, then choose Options. Intel: turn it on and hold Command-R.', 'Choose "Reinstall macOS" and pick the usual startup disk. Do not open Disk Utility and do not erase anything.', 'Leave it plugged in and connected to the internet. It takes about an hour.'])));
  } else {
    const iso = el('button', { className: 'ghost', textContent: 'Open the ISO Library' });
    iso.onclick = () => show('isos');
    view.append(el('div', { className: 'card up' }, el('strong', { textContent: 'Reinstall Linux, keeping your home folder' }), el('p', { className: 'lead', textContent: 'How this works depends on the distribution. In every case, back up your home folder to another drive first.' }), steps(['Try the lighter fix first: in Repair, run the package repair and reinstall commands for your package manager.', 'Download the same distribution and version from the ISO Library and write it to a USB stick.', 'Start the computer from the stick and begin the installer.', 'Ubuntu and Mint offer "Reinstall" (keeps home and tries to keep apps). On others, choose manual partitioning, reuse the existing partitions and do not tick "format" on the one holding /home.', 'After it finishes, use Setup Profiles or Migrate to put apps and settings back.']), el('div', { className: 'toolbar' }, iso)));
  }
  syncButtons();
}

// ---------- Undo Center ----------

/** Extra Undo Center sections added by feature files (renderer/hijack.js, renderer/encryption.js): (view, again) => Promise. */
const UNDO_EXTRAS = [];
async function renderUndo(view) {
  view.append(el('h1', { textContent: 'Undo Center' }), el('p', { className: 'lead', textContent: 'Everything MendKit has changed on this computer, with a way to put each thing back.' }));
  const drawn = state.shown;
  const here = () => state.screen === 'undo' && state.shown === drawn;
  const c = await api.changes();
  if (!here()) return;
  const again = () => state.screen === 'undo' && show('undo');
  view.append(el('h2', { textContent: 'Settings MendKit changed' }));
  if (!c.tweaks.length) view.append(el('p', { className: 'lead', textContent: 'No settings are currently changed by MendKit.' }));
  else {
    const t = el('table');
    for (const tw of c.tweaks) {
      const b = el('button', { className: 'ghost run', textContent: 'Put back' });
      b.onclick = async () => {
        await run(() => api.undoTweak(tw.id));
        again();
      };
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: tw.name }), el('br'), el('small', { textContent: `Changed ${new Date(tw.appliedAt).toLocaleString()}` })), el('td', { className: 'act' }, b)));
    }
    view.append(t);
  }
  const grants = await api.accessGrants();
  if (!here()) return;
  if (grants.length) {
    view.append(el('h2', { textContent: 'Permissions MendKit gave' }), el('p', { className: 'dim', textContent: 'Given so this account could read a user folder on an old drive. Connect the drive before taking one back.' }));
    const t = el('table');
    for (const g of grants) {
      const b = el('button', { className: 'ghost run', textContent: 'Take back' });
      b.onclick = async () => {
        await run(async () => showResults(await api.accessUndo(g.id)));
      };
      const what = g.kind === 'ownership-ignored' ? 'Ownership ignored on the drive' : g.kind === 'modes' ? 'Files opened for reading' : 'Read permission added';
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: g.home }), el('br'), el('small', { textContent: `${what}, ${new Date(g.when).toLocaleString()}` })), el('td', { className: 'act' }, b)));
    }
    view.append(t);
  }
  view.append(el('h2', { textContent: 'Tools MendKit installed' }));
  if (!c.tools.length) view.append(el('p', { className: 'lead', textContent: 'MendKit has not installed any tools that are still recorded.' }));
  else {
    const t = el('table');
    for (const tool of c.tools) {
      const b = el('button', { className: 'ghost run', textContent: 'Remove' });
      b.onclick = () => confirmFirst(b, { title: `Uninstall ${tool.name}?`, lines: ['MendKit installed this tool. Removing it uninstalls it from this computer.'], undo: 'Install it again from the Tools screen.', yes: 'Yes, uninstall it' }, async () => {
        await run(() => api.undoTool(tool.id, true));
        again();
      });
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: tool.name }), el('br'), el('small', { textContent: `Installed ${new Date(tool.when).toLocaleString()}` })), el('td', { className: 'act' }, b)));
    }
    view.append(t);
  }
  const q = await api.quarantineList();
  if (!here()) return;
  if (q.length) {
    view.append(el('h2', { textContent: 'Files set aside by MendKit' }));
    const t = el('table');
    for (const f of q) {
      const b = el('button', { className: 'ghost', textContent: 'Put back' });
      b.onclick = async () => {
        try {
          migSafeStatus(`Put back ${await api.quarantineRestore(f.id)}`);
        } catch (err) {
          migSafeStatus(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
        }
        again();
      };
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: f.tool }), el('br'), el('small', { textContent: `${f.from}, set aside ${new Date(f.when).toLocaleString()}` })), el('td', { className: 'act' }, b)));
    }
    view.append(t);
  }
  for (const extra of UNDO_EXTRAS) await extra(view, again);
  if (!here()) return;
  view.append(el('h2', { textContent: 'Repairs and cleanups' }));
  if (c.systemRestore) {
    const sr = el('button', { textContent: 'Open System Restore' });
    sr.onclick = () => api.openSystemRestore();
    view.append(el('div', { className: 'notice info' }, el('span', { textContent: 'Repairs cannot be reversed one by one. MendKit saves a restore point named "MendKit before repair" first; System Restore takes Windows back to it. Your personal files are not affected. Deleted temporary files cannot be brought back.' }), sr));
  } else view.append(el('p', { className: 'lead', textContent: 'Repairs cannot be reversed one by one. Where a snapshot was taken first (Time Machine or Timeshift), restore from that snapshot.' }));
  if (c.jobs.length) {
    const t = el('table');
    t.append(el('tr', {}, el('th', { textContent: 'When' }), el('th', { textContent: 'Job' }), el('th', { textContent: 'Result' })));
    for (const j of c.jobs) t.append(el('tr', {}, el('td', { textContent: new Date(j.startedAt).toLocaleString() }), el('td', { textContent: j.title }), el('td', { textContent: HEADLINES[j.overall] || j.overall })));
    view.append(t);
  }
  syncButtons();
}

// ---------- MendKit's own updates ----------

function paintSelfUpdate(box, u) {
  box.id = 'selfUpdate';
  box.replaceChildren(el('strong', { textContent: 'MendKit itself' }));
  const line = {
    idle: `You have version ${u.current}.`,
    checking: 'Checking for a newer version...',
    none: `You have the latest version (${u.current}).`,
    available: `Version ${u.version} is available. You have ${u.current}.`,
    downloading: `Downloading version ${u.version}... ${u.percent || 0}%`,
    ready: `Version ${u.version} is downloaded and ready to install.`,
    error: u.message || 'The update check did not work.',
  }[u.status];
  box.append(el('p', { className: 'lead', textContent: line }));
  const bar = el('div', { className: 'toolbar' });
  if (u.status === 'available') {
    const b = el('button', { textContent: u.mode === 'auto' ? 'Download the update' : 'Get the new version' });
    b.onclick = async () => {
      await api.selfUpdateDownload();
      if (u.mode === 'manual') migSafeStatus('The download was opened in your browser. Close MendKit, then run the file it saves.');
    };
    bar.append(b);
    if (u.mode === 'manual') box.append(el('p', { className: 'lead note', textContent: 'This copy of MendKit cannot replace itself, so the new installer opens in your browser.' }));
  } else if (u.status === 'ready') {
    const b = el('button', { textContent: 'Restart and install' });
    b.onclick = async () => {
      if (state.running) return migSafeStatus('Wait for the current job to finish, then install the update.');
      try {
        await api.selfUpdateInstall();
      } catch (err) {
        migSafeStatus(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      }
    };
    bar.append(b, el('span', { className: 'dim', textContent: 'It also installs by itself the next time MendKit is closed.' }));
  } else if (u.status !== 'checking' && u.status !== 'downloading') {
    const b = el('button', { className: 'ghost', textContent: 'Check for a new version' });
    b.onclick = () => api.selfUpdateCheck();
    bar.append(b);
  }
  box.append(bar);
}

api.onSelfUpdate((u) => {
  const badge = $('#updateBadge');
  badge.hidden = !(u.status === 'available' || u.status === 'ready');
  badge.textContent = u.status === 'ready' ? 'Update ready to install' : `Update available: ${u.version}`;
  const box = $('#selfUpdate');
  if (box) paintSelfUpdate(box, u);
});

/** Lists apps with updates waiting and lets the user tick which ones to update. */
async function paintAppUpdates(chk, list, net) {
  if (state.running) return;
  chk.disabled = true;
  chk.textContent = 'Checking...';
  list.replaceChildren(el('p', { className: 'dim', textContent: 'Looking for updates. This can take a minute.' }));
  let ups = [];
  try {
    ups = await api.appUpdatesChoose();
  } catch (e) {
    list.replaceChildren(el('p', { className: 'lead', textContent: `Updates could not be checked: ${e.message || e}` }));
  }
  chk.disabled = false;
  chk.textContent = 'Check again';
  if (!ups.length) {
    if (!list.querySelector('.lead')) list.replaceChildren(el('p', { className: 'lead good-text', textContent: 'All your apps are up to date.' }));
    return;
  }
  const rows = ups.map((u) => ({ u, box: el('input', { type: 'checkbox', checked: !u.explicit }) }));
  const count = el('span', { className: 'dim' });
  const go = el('button', { className: 'run' });
  const paint = () => {
    const n = rows.filter((r) => r.box.checked).length;
    go.textContent = n ? `Update ${n} selected` : 'Update selected';
    go.disabled = !n;
    count.textContent = `${ups.length} update${ups.length === 1 ? '' : 's'} available`;
  };
  const selAll = el('button', { className: 'ghost', textContent: 'Select all' });
  const selNone = el('button', { className: 'ghost', textContent: 'Select none' });
  selAll.onclick = () => {
    rows.forEach((r) => (r.box.checked = true));
    paint();
  };
  selNone.onclick = () => {
    rows.forEach((r) => (r.box.checked = false));
    paint();
  };
  const t = el('table', { className: 'pick-table' });
  t.append(el('tr', {}, el('th', {}), el('th', { textContent: 'App' }), el('th', { textContent: 'Installed' }), el('th', { textContent: 'New version' })));
  for (const r of rows) {
    r.box.onchange = paint;
    const label = el('label', { className: 'pick-name' }, el('strong', { textContent: r.u.name }), el('small', { className: 'dim', textContent: r.u.explicit ? `${r.u.id}. Only updates when chosen on its own.` : r.u.id }));
    const tr = el('tr', {}, el('td', { className: 'act' }, r.box), el('td', {}, label), el('td', { textContent: r.u.current || 'unknown' }), el('td', {}, el('span', { className: 'ver-new', textContent: r.u.available })));
    tr.onclick = (e) => {
      if (e.target !== r.box) {
        r.box.checked = !r.box.checked;
        paint();
      }
    };
    t.append(tr);
  }
  go.onclick = () => {
    const ids = rows.filter((r) => r.box.checked).map((r) => r.u.id);
    if (ids.length) run(async () => showResults(await api.appUpdatesSelected(ids, net.override(), net.opts())));
  };
  paint();
  list.replaceChildren(el('div', { className: 'toolbar' }, count, selAll, selNone), t, el('div', { className: 'toolbar' }, go));
}

/**
 * What protects app updates, said before they run. On Windows with administrator rights a restore point is
 * saved first; in Technician mode there is a choice to go ahead if it cannot be saved.
 */
function appUpdateNet() {
  const win = state.info.platform === 'win32';
  const canSave = win && state.info.elevated;
  const text = !win
    ? 'Each app is updated on its own, so one that fails does not stop the rest. MendKit never uninstalls an app.'
    : canSave
      ? 'MendKit saves a restore point first, then checks each app after its update: one that its own update removed is installed again. MendKit never uninstalls an app.'
      : 'MendKit is not running as administrator, so it cannot save a restore point first, and Windows asks for permission for each app that needs it. Restart as administrator (above) to update them all after one question, or turn off the permission prompts in Tweaks, Security while you work. Each app is still checked after its update: one that its own update removed is installed again.';
  const box = el('input', { type: 'checkbox' });
  const els = [el('p', { className: 'lead note', textContent: text })];
  if (canSave && state.mode === 'technician') els.push(el('label', { className: 'switch' }, box, 'Go ahead even if a restore point cannot be saved'));
  // Windows: many installers put their desktop icon back on every update. Ticked unless the technician unticked it.
  let keepIcons = false;
  try {
    keepIcons = localStorage.getItem('mendkit.updates.keepShortcuts') === '1';
  } catch {
    keepIcons = false;
  }
  const icons = el('input', { type: 'checkbox', checked: !keepIcons });
  icons.onchange = () => {
    try {
      localStorage.setItem('mendkit.updates.keepShortcuts', icons.checked ? '0' : '1');
    } catch {
      /* remembered for this screen only */
    }
  };
  if (win) els.push(el('label', { className: 'switch' }, icons, 'Remove the desktop shortcuts the updates add (moved into a folder, not deleted)'));
  return { text, els, undo: win ? 'Use the restore point (Undo Center, Open System Restore), or install the older version from the maker\'s website.' : 'Install the older version from the maker\'s website.', override: () => box.checked, opts: () => ({ removeShortcuts: win && icons.checked }) };
}

async function renderUpdates(view) {
  view.append(el('h1', { textContent: 'Updates' }), el('p', { className: 'lead', textContent: 'Check for and install updates for the system and your apps. Check shows what is available without changing anything.' }));
  const selfBox = el('div', { className: 'card up' });
  view.append(selfBox);
  paintSelfUpdate(selfBox, await api.selfUpdateState());
  const cats = await api.updateCategories();
  if (state.screen !== 'updates') return;
  if (!cats.length) return view.append(el('div', { className: 'placeholder', textContent: 'No update source was found on this computer.' }));
  if (state.info.platform === 'win32' && !state.info.elevated && cats.some((c) => c.hasInstall)) view.append(adminNotice());
  for (const c of cats) {
    const box = el('div', { className: 'card up' });
    box.append(el('strong', { textContent: c.name }), el('p', { className: 'lead', textContent: c.description }));
    const bar = el('div', { className: 'toolbar' });
    if (c.openWindowsUpdate) {
      const b = el('button', { textContent: 'Open Windows Update' });
      b.onclick = () => api.openWindowsUpdate();
      bar.append(b);
      box.append(bar);
      view.append(box);
      continue;
    }
    if (c.choose) {
      const chk = el('button', { className: 'run', textContent: 'Check for app updates' });
      const all = el('button', { className: 'ghost run', textContent: 'Update everything' });
      const net = appUpdateNet();
      // Everything goes through the same one-app-at-a-time updates, so one failure does not stop the rest and each gets its own fix.
      // It changes every app on the computer, so it says which ones and asks first.
      all.onclick = async () => {
        let ups = null;
        await run(async () => {
          ups = await api.appUpdatesChoose();
        });
        if (!ups) return;
        if (!ups.length) return list.replaceChildren(el('p', { className: 'lead good-text', textContent: 'All your apps are up to date.' }));
        const names = ups.map((u) => u.name);
        confirmFirst(all, {
          title: `Update all ${ups.length} app${ups.length === 1 ? '' : 's'}?`,
          lines: [`${names.slice(0, 12).join(', ')}${names.length > 12 ? `, and ${names.length - 12} more` : ''}.`, net.text],
          undo: net.undo,
          yes: 'Yes, update them',
          danger: false,
        }, () => run(async () => showResults(await api.appUpdatesSelected(ups.map((u) => u.id), net.override(), net.opts()))));
      };
      const list = el('div', { className: 'pick-list' });
      chk.onclick = () => paintAppUpdates(chk, list, net);
      bar.append(chk, all);
      box.append(bar, ...net.els, list);
      view.append(box);
      continue;
    }
    if (c.hasCheck) {
      const chk = el('button', { className: 'ghost run', textContent: 'Check' });
      chk.onclick = () => run(async () => showResults(await api.runUpdate(c.id, 'check')));
      bar.append(chk);
    }
    if (c.hasInstall) {
      const ins = el('button', { className: 'run', textContent: c.installLabel || 'Install updates' });
      const go = () => run(async () => showResults(await api.runUpdate(c.id, 'install', true)));
      ins.onclick = () => (c.installSafety && isRisky({ safety: c.installSafety }) ? confirmFirst(ins, { title: `${c.name}: check before installing`, lines: [c.installSafety.warn], undo: c.installSafety.undo, yes: 'Yes, install them' }, go) : go());
      bar.append(ins);
    }
    box.append(bar);
    view.append(box);
  }
  // Manufacturer driver tools (Windows)
  const dt = await api.driverTools();
  if (state.screen !== 'updates') return;
  if (dt.supported) {
    const box = el('div', { className: 'card up' }, el('strong', { textContent: 'Drivers from the manufacturer' }), el('p', { className: 'lead', textContent: dt.tools.length ? `The maker's own update tool is the safest source for BIOS, firmware and drivers${dt.maker ? ` on this ${dt.maker} computer` : ''}.` : 'No maker update tool is in the catalog for this computer. Windows Update\'s optional updates carry most maker drivers.' }));
    const bar = el('div', { className: 'toolbar' });
    for (const t of dt.tools) {
      const b = el('button', { className: 'run', textContent: `Install ${t.name}`, title: t.description });
      b.onclick = () => run(async () => showResults(await api.driverToolInstall(t.id)));
      const g = el('a', { className: 'link', textContent: 'How to use it' });
      g.onclick = () => {
        state.guide = t.id;
        show('guides');
      };
      bar.append(b, g);
    }
    const opt = el('button', { className: 'ghost', textContent: 'Open optional driver updates' });
    opt.onclick = () => api.openOptionalUpdates();
    bar.append(opt);
    box.append(bar);
    view.append(box);
  }
  // Scheduled light maintenance
  const sch = await api.scheduleStatus();
  if (state.screen !== 'updates') return;
  if (sch.supported) {
    const box = el('div', { className: 'card up' }, el('strong', { textContent: 'Monthly light maintenance' }), el('p', { className: 'lead', textContent: 'On the 1st of each month at noon, MendKit checks drive health, cleans up, scans for malware and looks at updates and backup. It stays silent unless something needs attention.' }));
    const upd = el('input', { type: 'checkbox', checked: sch.withUpdates });
    const state2 = el('span', { className: sch.enabled ? 'good' : 'dim', textContent: sch.enabled ? 'Scheduled' : 'Not scheduled' });
    const toggle = el('button', { textContent: sch.enabled ? 'Turn off' : 'Turn on' });
    const set = async (on) => {
      try {
        await api.scheduleSet(on, upd.checked);
        show('updates');
      } catch (err) {
        await show('updates');
        migSafeStatus(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
      }
    };
    toggle.onclick = () => set(!sch.enabled);
    upd.onchange = () => sch.enabled && set(true);
    box.append(el('div', { className: 'toolbar' }, toggle, state2, el('label', { className: 'switch' }, upd, 'Also install app updates')));
    if (state.info.platform === 'win32') box.append(el('p', { className: 'lead note', textContent: 'With app updates, a restore point is saved first. If it cannot be saved, the app updates wait for next month. MendKit never uninstalls an app; one that its own update removed is installed again.' }));
    if (state.info.platform === 'win32' && !sch.elevated && !sch.enabled) box.append(el('p', { className: 'lead note', textContent: 'Turn it on while MendKit is running as administrator, or the monthly run will skip the cleanup and scan steps.' }));
    const now = el('button', { className: 'ghost run', textContent: 'Run it now' });
    now.onclick = () => showPreview(upd.checked ? 'light-maintenance-updates' : 'light-maintenance');
    box.append(el('div', { className: 'toolbar' }, now));
    view.append(box);
  }
  syncButtons();
}

// ---------- Setup Profiles ----------

async function renderSetup(view, editing) {
  const data = await api.profiles();
  if (state.screen !== 'setup') return;
  view.replaceChildren();
  if (editing) {
    const p = editing;
    const name = el('input', { type: 'text', className: 'text', placeholder: 'Profile name', value: p.name || '' });
    const desc = el('input', { type: 'text', className: 'text wide', placeholder: 'What it is for (optional)', value: p.description || '' });
    const group = (title, items, picked) => {
      const boxes = [];
      const grid = el('div', { className: 'ticks' });
      for (const it of items) {
        const box = el('input', { type: 'checkbox', checked: picked.includes(it.id) });
        boxes.push({ id: it.id, box });
        grid.append(el('label', { className: 'switch' + (it.available === false ? ' dim' : ''), title: it.available === false ? 'Not available on this kind of computer' : '' }, box, it.name));
      }
      view.append(el('h2', { textContent: title }), grid);
      return { ids: () => boxes.filter((b) => b.box.checked).map((b) => b.id), set: (ids) => boxes.forEach((b) => (b.box.checked = ids.includes(b.id))) };
    };
    view.append(el('h1', { textContent: p.id ? 'Edit profile' : 'New profile' }), el('div', { className: 'toolbar' }, name, desc));
    const apps = group('Apps to install', data.apps, p.apps || []);
    const detect = el('button', { className: 'ghost', textContent: 'Tick the apps installed on this computer' });
    detect.onclick = async () => {
      migSafeStatus('Looking at what is installed...');
      apps.set([...new Set([...apps.ids(), ...(await api.profileDetect())])]);
      migSafeStatus('Ticked the apps found on this computer.');
    };
    view.append(el('div', { className: 'toolbar' }, detect));
    const tools = group('Tools to install', data.tools, p.tools || []);
    const preset = el('select', { className: 'text' }, el('option', { value: '', textContent: 'No preset' }), ...data.presets.map((x) => el('option', { value: x.id, textContent: `${x.name} preset`, selected: p.tweakPreset === x.id })));
    view.append(el('h2', { textContent: 'Tweaks' }), el('div', { className: 'toolbar' }, preset));
    const tweaks = data.tweaks.length ? group('Extra tweaks', data.tweaks, p.tweaks || []) : { ids: () => p.tweaks || [] };
    const save = el('button', { textContent: 'Save profile' });
    save.onclick = async () => {
      if (!name.value.trim()) return migSafeStatus('Give the profile a name.');
      await api.profileSave({ id: p.builtin ? '' : p.id, name: name.value, description: desc.value, apps: apps.ids(), tools: tools.ids(), tweaks: tweaks.ids(), tweakPreset: preset.value });
      renderSetup(view);
    };
    const cancel = el('button', { className: 'ghost', textContent: 'Cancel' });
    cancel.onclick = () => renderSetup(view);
    view.append(el('div', { className: 'result-foot' }, save, cancel));
    view.scrollTop = 0;
    return;
  }
  view.append(el('h1', { textContent: 'Setup Profiles' }), el('p', { className: 'lead', textContent: 'A profile is a saved bundle of apps, tools and tweaks. Apply one to set up a new computer in a single run.' }));
  const add = el('button', { textContent: 'New profile' });
  add.onclick = () => renderSetup(view, { apps: [], tools: [], tweaks: [] });
  const imp = el('button', { className: 'ghost', textContent: 'Import' });
  imp.onclick = async () => {
    try {
      if (await api.profileImport()) renderSetup(view);
    } catch (err) {
      migSafeStatus(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
  };
  view.append(el('div', { className: 'toolbar' }, add, imp));
  const nameOf = (list, id) => (list.find((x) => x.id === id) || { name: id }).name;
  for (const p of data.profiles) {
    const parts = [];
    if (p.apps.length) parts.push(`Apps: ${p.apps.map((id) => nameOf(data.apps, id)).join(', ')}`);
    const tools = p.tools.filter((id) => data.tools.some((t) => t.id === id));
    if (tools.length) parts.push(`Tools: ${tools.map((id) => nameOf(data.tools, id)).join(', ')}`);
    if (p.tweakPreset) parts.push(`Tweaks: ${nameOf(data.presets, p.tweakPreset)} preset${p.tweaks.length ? ` plus ${p.tweaks.length} more` : ''}`);
    else if (p.tweaks.length) parts.push(`Tweaks: ${p.tweaks.length}`);
    const apply = el('button', { className: 'run', textContent: 'Apply to this computer' });
    // It installs programs and changes settings, so it lists each one and asks first.
    apply.onclick = async () => {
      let plan;
      try {
        plan = await api.profilePlan(p.id);
      } catch (err) {
        return migSafeStatus(errText(err));
      }
      if (plan.nothing) return migSafeStatus('Nothing in this profile applies to this computer, or it is all in place already.');
      const list = (names) => `${names.slice(0, 15).join(', ')}${names.length > 15 ? `, and ${names.length - 15} more` : ''}.`;
      confirmFirst(apply, {
        title: `Apply "${p.name}" to this computer?`,
        lines: [
          plan.apps.length ? `Installs these apps: ${list(plan.apps)}` : '',
          plan.tools.length ? `Installs these tools: ${list(plan.tools)}` : '',
          ...(plan.tweaks.length ? [`Changes ${plan.tweaks.length} setting${plan.tweaks.length === 1 ? '' : 's'}:`, ...plan.tweaks.map((t) => `${t.name}: ${t.description}`)] : []),
          plan.unmatched.length ? `Not available on this kind of computer, so not installed: ${plan.unmatched.join(', ')}.` : '',
        ],
        undo: `${plan.tweaks.length ? 'Tweaks, Undo all MendKit tweaks (or untick one and Apply) puts each setting back as it was. ' : ''}${plan.apps.length || plan.tools.length ? 'Apps and tools can be uninstalled afterwards (Tools screen, or the system\'s own list of installed apps).' : ''}`.trim(),
        yes: 'Yes, apply it',
        danger: false,
      }, () => run(async () => {
        const r = await api.profileApply(p.id, true);
        showResults(r.summary);
        if (r.unmatched.length) $('#view').append(el('div', { className: 'notice' }, el('span', { textContent: `Not available on this kind of computer, so not installed: ${r.unmatched.join(', ')}.` })));
      }));
    };
    const edit = el('button', { className: 'ghost', textContent: p.builtin ? 'Copy and edit' : 'Edit' });
    edit.onclick = () => renderSetup(view, p.builtin ? { ...p, name: `${p.name} (copy)` } : p);
    const exp = el('button', { className: 'ghost', textContent: 'Export' });
    exp.onclick = async () => {
      const f = await api.profileExport(p.id);
      if (f) migSafeStatus(`Profile saved to ${f}`);
    };
    const bar = el('div', { className: 'toolbar' }, apply, edit, exp);
    if (!p.builtin) {
      const del = el('button', { className: 'ghost', textContent: 'Delete' });
      del.onclick = () => confirmFirst(del, { title: `Delete the profile "${p.name}"?`, lines: ['The saved list of apps, tools and tweaks is deleted from MendKit. Nothing is uninstalled from this computer.'], undo: 'Export the profile first if you may want it back.', yes: 'Yes, delete it' }, async () => {
        await api.profileDelete(p.id);
        renderSetup(view);
      });
      bar.append(del);
    }
    // Name and tag on one line, then what it is for, then what it installs and changes, one line each.
    view.append(el('div', { className: 'card up' }, el('div', { className: 'card-title' }, el('strong', { textContent: p.name }), ...(p.builtin ? [el('span', { className: 'tag', textContent: 'built in' })] : [])), ...(p.description ? [el('p', { className: 'lead', textContent: p.description })] : []), ...(parts.length ? [el('ul', { className: 'card-facts' }, ...parts.map((t) => el('li', { textContent: t })))] : []), bar));
  }
  syncButtons();
}

// ---------- Hardware Tests ----------

let hwStop = null;
function renderHardware(view) {
  if (hwStop) hwStop();
  hwStop = null;
  view.append(el('h1', { textContent: 'Hardware Tests' }), el('p', { className: 'lead', textContent: 'Hands-on checks for the parts a repair should prove: keyboard, screen, speakers, microphone, camera, ports and the processor under load.' }));
  const area = el('div', { className: 'hw-area' });
  const tests = [
    ['Keyboard', 'Press every key and watch it light up.', hwKeyboard],
    ['Screen', 'Full-screen colours for spotting dead pixels and backlight faults.', hwScreen],
    ['Speakers', 'Plays a tone through the left, then the right speaker.', hwSpeakers],
    ['Microphone', 'Shows a live level meter while you speak.', hwMic],
    ['Camera', 'Shows the live camera picture.', hwCamera],
    ['USB ports', 'Lists connected devices so you can test each port.', hwUsb],
    ['Processor stress test', 'Runs every core at full load and records the highest temperatures.', hwStress],
    ...HW_EXTRAS, // [bench-shop]
  ];
  const grid = el('div', { className: 'symptoms' });
  for (const [name, text, fn] of tests) {
    const b = el('button', { className: 'ghost symptom' }, el('strong', { textContent: name }), el('small', { textContent: text }));
    b.setAttribute('aria-pressed', 'false');
    b.onclick = () => {
      if (hwStop) hwStop();
      hwStop = null;
      // The chosen test is marked, and its panel (under the list) is brought into view so the click visibly does something.
      grid.querySelectorAll('.symptom').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
      area.replaceChildren(el('h2', { textContent: name }));
      fn(area);
      scrollToEl(area);
    };
    grid.append(b);
  }
  const drive = el('button', { className: 'ghost', textContent: 'Drive health and battery report' });
  drive.onclick = () => showPreview('health-report');
  view.append(grid, el('div', { className: 'toolbar' }, drive), area);
}

function hwKeyboard(area) {
  const rows = ['Escape F1 F2 F3 F4 F5 F6 F7 F8 F9 F10 F11 F12 Delete', 'Backquote Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Minus Equal Backspace', 'Tab KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP BracketLeft BracketRight Backslash', 'CapsLock KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Semicolon Quote Enter', 'ShiftLeft KeyZ KeyX KeyC KeyV KeyB KeyN KeyM Comma Period Slash ShiftRight', 'ControlLeft MetaLeft AltLeft Space AltRight ControlRight ArrowLeft ArrowUp ArrowDown ArrowRight'];
  const label = (c) => c.replace(/^Key|^Digit/, '').replace('Arrow', '').replace('Left', ' L').replace('Right', ' R').replace('Backquote', '`').replace('Minus', '-').replace('Equal', '=').replace('Bracket L', '[').replace('Bracket R', ']').replace('Backslash', '\\').replace('Semicolon', ';').replace('Quote', "'").replace('Comma', ',').replace('Period', '.').replace('Slash', '/').replace('Escape', 'Esc').replace('Backspace', 'Bksp').replace('Control', 'Ctrl').replace('Meta', 'Win').replace('CapsLock', 'Caps');
  const keys = new Map();
  const board = el('div', { className: 'kb' });
  for (const r of rows) {
    const line = el('div', { className: 'kb-row' });
    for (const code of r.split(' ')) {
      const k = el('span', { className: 'key' + (code === 'Space' ? ' space' : ''), textContent: label(code) });
      keys.set(code, k);
      line.append(k);
    }
    board.append(line);
  }
  const howToStop = 'To stop, click Stop the test or press Esc twice quickly.';
  const info = el('p', { className: 'lead', textContent: `Press each key once. Tested keys turn green. Keys not on this layout show in the list underneath. ${howToStop}` });
  const extra = el('p', { className: 'lead' });
  const others = new Set();
  const count = () => (info.textContent = `${[...keys.values()].filter((k) => k.classList.contains('hit')).length} of ${keys.size} keys tested. Tested keys turn green. ${howToStop}`);
  // The test takes every key, Tab included, so it also needs a way out that works from the keyboard.
  let lastEsc = 0;
  const stop = el('button', { className: 'ghost', textContent: 'Stop the test' });
  const end = () => {
    window.removeEventListener('keydown', down, true);
    if (hwStop === end) hwStop = null;
    info.textContent = 'Keyboard test stopped. Keys work normally again.';
    stop.textContent = 'Test again';
    stop.onclick = () => {
      area.replaceChildren(area.firstChild);
      hwKeyboard(area);
    };
    stop.focus();
  };
  stop.onclick = end;
  const down = (e) => {
    e.preventDefault();
    if (e.code === 'Escape') {
      if (e.timeStamp - lastEsc < 600) return end();
      lastEsc = e.timeStamp;
    }
    const k = keys.get(e.code);
    if (k) k.classList.add('hit');
    else {
      others.add(e.code);
      extra.textContent = `Other keys pressed: ${[...others].join(', ')}`;
    }
    count();
  };
  window.addEventListener('keydown', down, true);
  hwStop = end;
  const reset = el('button', { className: 'ghost', textContent: 'Start again' });
  reset.onclick = () => {
    keys.forEach((k) => k.classList.remove('hit'));
    others.clear();
    extra.textContent = '';
    count();
  };
  area.append(info, board, extra, el('div', { className: 'toolbar' }, reset, stop));
}

function hwScreen(area) {
  const colours = ['#ff0000', '#00ff00', '#0000ff', '#ffffff', '#000000', '#808080'];
  const go = el('button', { textContent: 'Start the screen test' });
  go.onclick = async () => {
    const full = el('div', { className: 'fullscreen-test' });
    let i = 0;
    let closed = false;
    // Closing never depends on full-screen mode having worked: the overlay is always removed.
    const close = () => {
      if (closed) return;
      closed = true;
      window.removeEventListener('keydown', onKey, true);
      document.removeEventListener('fullscreenchange', onChange);
      full.remove();
      if (document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
      if (hwStop === close) hwStop = null;
    };
    const next = () => {
      i++;
      if (i >= colours.length) close();
      else full.style.background = colours[i];
    };
    const onKey = (e) => {
      e.preventDefault();
      if (e.key === 'Escape') close();
      else if (e.key === ' ' || e.key === 'Enter' || e.key === 'ArrowRight') next();
    };
    const onChange = () => {
      if (!document.fullscreenElement) close();
    };
    full.style.background = colours[0];
    full.onclick = next;
    document.body.append(full);
    window.addEventListener('keydown', onKey, true);
    hwStop = close;
    try {
      await full.requestFullscreen();
      document.addEventListener('fullscreenchange', onChange);
    } catch {
      /* full screen was refused: the test still covers the whole window */
    }
  };
  area.append(el('p', { className: 'lead', textContent: 'The screen fills with red, green, blue, white, black and grey. Click (or press Space) to move to the next colour. After the last colour it closes by itself; Esc stops it at any time. Look for dots that stay dark or lit, and for uneven brightness on white and grey.' }), el('div', { className: 'toolbar' }, go));
}

function hwSpeakers(area) {
  const ctx = new AudioContext();
  hwStop = () => ctx.close();
  const tone = (pan) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const p = ctx.createStereoPanner();
    osc.frequency.value = 440;
    gain.gain.value = 0.25;
    p.pan.value = pan;
    osc.connect(gain).connect(p).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 1.2);
  };
  const mk = (text, pan) => {
    const b = el('button', { className: 'ghost', textContent: text });
    b.onclick = () => tone(pan);
    return b;
  };
  area.append(el('p', { className: 'lead', textContent: 'Each button plays a one-second tone. Left should come only from the left speaker and right only from the right. No sound at all points to the volume, the output device or the driver; run "No sound" from the Dashboard.' }), el('div', { className: 'toolbar' }, mk('Left speaker', -1), mk('Both speakers', 0), mk('Right speaker', 1)));
}

async function hwMic(area) {
  const msg = el('p', { className: 'lead', textContent: 'Asking for the microphone...' });
  const meter = el('div', { className: 'meter' }, el('div'));
  area.append(msg, meter);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ctx = new AudioContext();
    const an = ctx.createAnalyser();
    ctx.createMediaStreamSource(stream).connect(an);
    const data = new Uint8Array(an.fftSize);
    let alive = true;
    hwStop = () => {
      alive = false;
      stream.getTracks().forEach((t) => t.stop());
      ctx.close();
    };
    msg.textContent = `Speak into the microphone. The bar should move. Using: ${stream.getAudioTracks()[0].label || 'default microphone'}.`;
    const tick = () => {
      if (!alive) return;
      an.getByteTimeDomainData(data);
      let peak = 0;
      for (const v of data) peak = Math.max(peak, Math.abs(v - 128));
      meter.firstChild.style.width = `${Math.min(100, (peak / 128) * 160)}%`;
      requestAnimationFrame(tick);
    };
    tick();
  } catch {
    msg.textContent = 'No microphone could be opened. Check that one is connected and that microphone access is allowed in the system privacy settings.';
  }
}

async function hwCamera(area) {
  const msg = el('p', { className: 'lead', textContent: 'Asking for the camera...' });
  const video = el('video', { autoplay: true, muted: true, className: 'cam' });
  area.append(msg, video);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true });
    hwStop = () => stream.getTracks().forEach((t) => t.stop());
    video.srcObject = stream;
    msg.textContent = `You should see a live picture. Using: ${stream.getVideoTracks()[0].label || 'default camera'}.`;
  } catch {
    msg.textContent = 'No camera could be opened. Check for a privacy shutter or camera key, then run "Camera does not work" from the Dashboard.';
  }
}

async function hwUsb(area) {
  const msg = el('p', { className: 'lead', textContent: 'Reading connected devices...' });
  const list = el('ul', { className: 'guide' });
  const again = el('button', { className: 'ghost', textContent: 'Refresh' });
  area.append(msg, el('div', { className: 'toolbar' }, again), list);
  let before = null;
  const load = async () => {
    const now = await api.usbDevices();
    list.replaceChildren(...now.map((d) => el('li', { className: before && !before.includes(d) ? 'good' : '', textContent: d + (before && !before.includes(d) ? '  (new)' : '') })));
    const added = before ? now.filter((d) => !before.includes(d)).length : 0;
    msg.textContent = before ? (added ? `${added} new device${added === 1 ? '' : 's'} appeared, so that port works. Move the device to the next port and refresh again.` : 'Nothing new appeared. If you just plugged something in, that port or the device may be faulty.') : `${now.length} USB devices are connected. Plug a stick or mouse into one port, click Refresh, and it should appear as new. Repeat for each port.`;
    before = now;
  };
  again.onclick = load;
  load();
}

function hwStress(area) {
  const mins = el('select', { className: 'text' }, ...[2, 5, 10, 20, 30].map((m) => el('option', { value: m, textContent: `${m} minutes`, selected: m === 5 })));
  const go = el('button', { className: 'run', textContent: 'Start' });
  const stop = el('button', { className: 'ghost', textContent: 'Stop', hidden: true });
  const msg = el('p', { className: 'lead mig-status', role: 'status' });
  stop.onclick = () => api.stressStop();
  go.onclick = () => {
    stop.hidden = false;
    run(async () => {
      msg.textContent = 'Running every processor thread at full load...';
      const s = await api.stressStart(Number(mins.value));
      stop.hidden = true;
      showResults(s);
    }, api.stressStop);
  };
  area.append(el('p', { className: 'lead', textContent: 'Loads every processor thread and samples the temperature sensors every five seconds. A healthy computer finishes without freezing and stays under about 90 °C. Plug a laptop into power, and expect the fans to get loud. On Windows, open LibreHardwareMonitor first so temperatures can be read.' }), el('div', { className: 'toolbar' }, mins, go, stop), msg);
  syncButtons();
}

api.onStress((e) => {
  setProgress(e.total ? e.elapsed / e.total : 0);
  $('#runStatus').textContent = `Stress test: ${Math.floor(e.elapsed / 60)}:${String(e.elapsed % 60).padStart(2, '0')} of ${Math.floor(e.total / 60)}:00${e.sensors ? `, hottest sensor ${Math.round(e.hottest)} °C` : ', no temperature sensors'}`;
});
api.onShowSummary((s) => showResults(s));

// Size answers arrive one by one while the Tools screen is open; only the current screen's handler gets them.
let cacheSizeHandler = null;
api.onCacheSize((e) => cacheSizeHandler && document.querySelector('#view table') && cacheSizeHandler(e));

async function renderTools(view) {
  cacheSizeHandler = null;
  const [data, cacheNow] = await Promise.all([api.tools(), api.cacheInfo()]);
  if (state.screen !== 'tools') return;
  let cache = cacheNow;
  const how = { winget: 'winget, straight from each publisher', brew: 'Homebrew', apt: 'apt', dnf: 'dnf', pacman: 'pacman', zypper: 'zypper' }[data.manager] || '';
  view.append(el('h1', { textContent: 'Tools' }), el('p', { className: 'lead', textContent: data.supported ? `Trusted repair tools, installed through ${how}.` : 'Trusted repair tools.' }));
  if (!data.supported) return view.append(el('div', { className: 'placeholder', textContent: state.info.platform === 'darwin' ? 'Tools on macOS are installed through Homebrew, which is not on this Mac yet. Install it from brew.sh, then reopen MendKit.' : 'No supported package manager (apt, dnf, pacman or zypper) was found on this computer.' }));
  const t = el('table', { className: 'searchable' });
  const allBox = el('input', { type: 'checkbox', title: 'Select all' });
  t.append(el('tr', {}, el('th', { className: 'chk' }, allBox), el('th', { textContent: 'Tool' }), el('th', { textContent: 'Job' }), el('th', { textContent: 'Status' }), ...(cache.supported ? [el('th', { textContent: 'Offline' })] : []), el('th')));
  const rows = new Map();
  const many = el('button', { className: 'primary', textContent: 'Install selected' });
  const ticked = () => [...rows.values()].filter((r) => r.box.checked).map((r) => r.tool.id);
  const picked = () => [...rows.values()].filter((r) => r.box.checked && !(state.toolStatus || []).includes(r.tool.id)).map((r) => r.tool.id);

  const save = el('button', { className: 'ghost run', textContent: 'Save selected for offline use' });
  const unsave = el('button', { className: 'ghost', textContent: 'Remove selected from the cache' });
  const saveNote = el('span', { className: 'dim' });
  const count = () => {
    const n = picked().length;
    many.textContent = n ? `Install ${n} selected` : 'Install selected';
    const t = ticked().filter((id) => cache.cachable.includes(id));
    let bytes = 0;
    let unknown = 0;
    for (const id of t) {
      const sz = cache.entries[id] ? cache.entries[id].size : cache.sizes[id];
      if (sz) bytes += sz;
      else unknown++;
    }
    save.textContent = t.length ? `Save ${t.length} for offline use` : 'Save selected for offline use';
    saveNote.textContent = t.length && bytes ? `About ${fmtSize(bytes)}${unknown ? `, plus ${unknown} of unknown size` : ''}. ${fmtSize(cache.free)} free where the cache is kept.` : '';
  };
  const selAll = el('button', { className: 'ghost', textContent: 'Select all not installed' });
  const selNone = el('button', { className: 'ghost', textContent: 'Clear selection' });
  const setAll = (on) => {
    // Select all only ticks what the search is showing.
    for (const r of rows.values()) if (!on || (!r.row.hidden && !(state.toolStatus || []).includes(r.tool.id))) r.box.checked = on;
    allBox.checked = on;
    count();
  };
  selAll.onclick = () => setAll(true);
  selNone.onclick = () => setAll(false);
  allBox.onchange = () => setAll(allBox.checked);
  many.onclick = async () => {
    const ids = picked();
    if (!ids.length) return migSafeStatus('Tick at least one tool to install.');
    await run(async () => showResults(await api.toolsInstallMany(ids)));
    state.toolStatus = null;
  };
  // Offline installers (Windows): saved copies that install with no internet.
  const offCol = cache.supported;
  if (offCol) {
    const box = el('div', { className: 'card up' });
    const paintCard = () => {
      const n = Object.keys(cache.entries).length;
      const status = state.online === false ? 'No internet right now: ticked tools install from the offline cache.' : n ? `${n} tool${n === 1 ? '' : 's'} saved (${cache.totalText}).` : 'Nothing saved yet.';
      const where = el('p', { className: 'lead note', textContent: `Kept in ${cache.dir}. A technician USB can carry them: tick "Offline installers" when you build one in the ISO Library.${cache.linux ? ' On Linux each tool is saved with the packages it needs that this computer lacks, so install them on the same Linux version.' : ''}` });
      const pick = el('button', { className: 'ghost', textContent: 'Change folder' });
      pick.onclick = async () => {
        cache = await api.cachePickDir(false);
        show('tools');
      };
      const open = el('button', { className: 'ghost', textContent: 'Open folder' });
      open.onclick = () => api.cacheOpenDir();
      const sizes = el('button', { className: 'ghost', textContent: 'Check download sizes' });
      sizes.onclick = async () => {
        sizes.disabled = true;
        sizes.textContent = 'Checking sizes...';
        cache.sizes = await api.cacheSizes();
        sizes.textContent = 'Sizes checked';
        count();
      };
      box.replaceChildren(
        el('strong', { textContent: 'Offline installers' }),
        el('p', { className: 'lead', textContent: `Save installers now, install them later on a computer with no internet. ${status}` }),
        where,
        el('div', { className: 'toolbar' }, save, unsave, ...(cache.linux ? [] : [sizes]), open, pick, ...(cache.isDefault ? [] : [(() => {
          const reset = el('button', { className: 'ghost', textContent: 'Use the default folder' });
          reset.onclick = async () => {
            cache = await api.cachePickDir(true);
            show('tools');
          };
          return reset;
        })()])),
        el('div', { className: 'toolbar' }, saveNote),
      );
    };
    paintCard();
    save.onclick = async () => {
      const ids = ticked().filter((id) => cache.cachable.includes(id));
      if (!ids.length) return migSafeStatus('Tick the tools to save for offline use. Store apps cannot be saved.');
      await run(async () => showResults(await api.cacheDownload(ids)), api.cacheCancel);
    };
    unsave.onclick = async () => {
      const ids = ticked().filter((id) => cache.entries[id]);
      if (!ids.length) return migSafeStatus('Tick saved tools to remove them from the cache.');
      cache = await api.cacheRemove(ids);
      show('tools');
    };
    view.append(box);
    cacheSizeHandler = ({ id, size }) => {
      cache.sizes[id] = size;
      const r = rows.get(id);
      if (r && !cache.entries[id]) r.off.textContent = size ? `~${fmtSize(size)}` : 'size unknown';
      count();
    };
  }
  view.append(el('div', { className: 'toolbar' }, searchBar(view, 'Search tools by name or job'), selAll, selNone, many), noMatch());
  for (const tool of [...data.tools].sort((a, b) => a.job.localeCompare(b.job) || a.name.localeCompare(b.name))) {
    const name = el('td', {}, el('strong', { textContent: tool.name }), el('span', { className: 'tag', textContent: tool.license === 'open-source' ? 'open source' : 'free' }));
    if (tool.homeUseOnly) name.append(el('span', { className: 'tag', textContent: 'check licence for business use' }));
    name.append(el('br'), el('small', { textContent: tool.description }));
    const status = el('td', { className: 'dim nowrap', textContent: 'Checking...' });
    const btn = el('button', { className: 'ghost run', textContent: 'Install', disabled: true });
    const box = el('input', { type: 'checkbox', ariaLabel: `Select ${tool.name}` });
    box.onchange = count;
    const guide = el('a', { className: 'link', textContent: 'How to use it' });
    guide.onclick = () => {
      state.guide = tool.id;
      show('guides');
    };
    name.append(' ', guide);
    const e = cache.entries[tool.id];
    const off = el('td', { className: e ? 'good' : 'dim' });
    if (e) off.textContent = `Saved ${e.version}, ${fmtSize(e.size)}${e.support === 'portable' ? ' (runs without installing)' : e.support === 'unsupported' ? ' (run by hand)' : ''}`;
    else if (!cache.cachable.includes(tool.id)) off.textContent = cache.supported ? 'Cannot be saved' : '';
    else if (cache.sizes[tool.id]) off.textContent = `~${fmtSize(cache.sizes[tool.id])}`;
    const row = el('tr', { className: 'searchable' }, el('td', { className: 'chk' }, box), name, el('td', { textContent: tool.job }), status, ...(cache.supported ? [off] : []), el('td', { className: 'act' }, btn));
    rows.set(tool.id, { status, btn, tool, box, row, off });
    t.append(row);
  }
  view.append(t);
  const paint = (installed) => {
    for (const { status, btn, tool, box } of rows.values()) {
      const has = installed.includes(tool.id);
      status.textContent = has ? 'Installed' : 'Not installed';
      status.className = has ? 'good nowrap' : 'dim nowrap';
      btn.textContent = has ? 'Remove' : state.online === false && cache.entries[tool.id] ? 'Install from cache' : 'Install';
      btn.disabled = state.running;
      const act = async () => {
        await run(() => api.toolAction(tool.id, has ? 'remove' : 'install', true));
        state.toolStatus = null;
        if (state.screen === 'tools') show('tools');
      };
      // Removing uninstalls the program, so it asks first, and says whose copy it is.
      const mine = (data.byMendKit || []).includes(tool.id);
      btn.onclick = () => (has
        ? confirmFirst(btn, {
          title: `Uninstall ${tool.name} from this computer?`,
          lines: [mine ? 'MendKit installed this tool. Removing it uninstalls it.' : 'MendKit did not install this. It was already on the computer, so it may be the customer\'s own copy, with their settings. Removing it uninstalls it for everyone who uses this computer.', state.info.platform === 'linux' ? 'If another program needs it, nothing is removed and the result says which program.' : ''],
          undo: 'Install it again from this screen. Settings the program kept may not come back.',
          yes: 'Yes, uninstall it',
        }, act)
        : act());
    }
  };
  if (!state.toolStatus) state.toolStatus = await api.toolsStatus();
  paint(state.toolStatus);
}

function syncButtons() {
  document.querySelectorAll('button.run').forEach((b) => (b.disabled = state.running));
  $('#cancelBtn').hidden = !state.running;
  document.body.classList.toggle('running', state.running);
}

// Lists with a tick box (or a choice) in their first cell: a click anywhere on the row ticks it, as it would on
// the box itself, and each box is named after its row so screen readers say what it ticks. Clicks on the row's
// own buttons, links and fields still do only their own job.
{
  const view = $('#view');
  const boxOf = (row) => row && row.querySelector(':scope > .chk > input[type="checkbox"], :scope > .chk > input[type="radio"]');
  view.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.target.closest('button, a, input, select, textarea, label, summary, [contenteditable]')) return;
    const row = e.target.closest('tr, .result');
    const box = boxOf(row);
    if (!box || box.disabled || row.classList.contains('confirm-row') || row.closest('table.pick-table')) return;
    if (box.type === 'radio') {
      if (box.checked) return;
      box.checked = true;
    } else box.checked = !box.checked;
    box.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const name = (box) => {
    if (box.labels?.length || box.getAttribute('aria-label') || box.title) return;
    const row = box.closest('tr, .result');
    const title = row && row.querySelector('strong');
    if (title) box.setAttribute('aria-label', title.textContent);
  };
  new MutationObserver((list) => {
    for (const m of list) for (const n of m.addedNodes) if (n.nodeType === 1) n.querySelectorAll('.chk > input').forEach(name);
  }).observe(view, { childList: true, subtree: true });
}

/** Folds the output in the bottom panel away, or opens it again. The choice is kept for next time. */
function setOutputHidden(hide, remember = true) {
  document.body.classList.toggle('out-hidden', hide);
  const b = $('#outToggle');
  b.textContent = hide ? 'Show output' : 'Hide output';
  b.setAttribute('aria-expanded', String(!hide));
  if (remember) {
    try {
      localStorage.setItem('mk-output-hidden', hide ? '1' : '0');
    } catch {
      /* not kept */
    }
  }
}
$('#outToggle').onclick = () => setOutputHidden(!document.body.classList.contains('out-hidden'));
setOutputHidden((() => {
  try {
    return localStorage.getItem('mk-output-hidden') === '1';
  } catch {
    return false;
  }
})(), false);

async function run(start, cancel) {
  if (state.running) {
    // Say why nothing happened instead of ignoring the click.
    $('#runStatus').textContent = 'MendKit is still busy with another job. Wait for it to finish, or press Cancel in this panel, then try again.';
    $('#console').classList.add('flash');
    setTimeout(() => $('#console').classList.remove('flash'), 1200);
    return;
  }
  state.running = true;
  state.cancel = cancel || null;
  $('#console').classList.remove('failed');
  syncButtons();
  $('#output').textContent = '';
  outChars = 0;
  $('#stepList').replaceChildren();
  try {
    await start();
  } catch (err) {
    // drives-usb: a job refused because its drive is failing offers "image it first" or "carry on" (drives.js).
    if (typeof onFailingDrive === 'function' && onFailingDrive(err, start, cancel)) $('#console').classList.add('failed');
    else {
      // The job could not start or stopped with an error: the panel turns red so the message is not missed.
      $('#runStatus').textContent = String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
      $('#console').classList.add('failed');
    }
  }
  state.running = false;
  state.cancel = null;
  setTimeout(() => !state.running && setProgress(null), 1500);
  syncButtons();
}

/** Progress bar in the bottom panel. Pass a fraction from 0 to 1, or null to hide it. */
function setProgress(f) {
  $('#bar').hidden = f === null;
  $('#pct').textContent = f === null ? '' : `${Math.round(f * 100)}%`;
  if (f !== null) $('#barFill').style.width = `${Math.max(0, Math.min(1, f)) * 100}%`;
}
const prog = { weights: [], done: 0, cur: 0, started: 0, name: '', sawPercent: false, timer: null };
const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
/** Shows the running step's elapsed time, and moves the bar by time for steps that print no percentage. */
function tick() {
  if (!state.running || !prog.started) return;
  const ms = Date.now() - prog.started;
  const usual = prog.weights[prog.cur] || 1;
  $('#runStatus').textContent = `Running step ${prog.cur + 1} of ${prog.weights.length}: ${prog.name} (${clock(ms)} so far, usually about ${usual} min)`;
  if (!prog.sawPercent) stepProgress(Math.min(0.9, ms / (usual * 60000)));
}
function stepProgress(frac) {
  const total = prog.weights.reduce((a, b) => a + b, 0) || 1;
  setProgress((prog.done + (prog.weights[prog.cur] || 0) * frac) / total);
}
const fmtSize = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.max(b ? 1 : 0, Math.round(b / 1024 ** 2))} MB`);

// ---------- Tweaks ----------

async function renderTweaks(view) {
  view.append(el('h1', { textContent: 'Tweaks' }), el('p', { className: 'lead', textContent: 'Tick what you want on, then Apply. MendKit remembers the old values so every change can be undone.' }));
  const data = await api.tweaks();
  if (state.screen !== 'tweaks') return;
  if (!data.supported) return view.append(el('div', { className: 'placeholder', textContent: 'No tweaks are available for this desktop. MendKit has tweaks for GNOME, Cinnamon (Linux Mint), KDE Plasma and XFCE.' }));
  const win = state.info.platform === 'win32';
  if (win && !state.info.elevated) view.append(adminNotice());
  const desired = { ...data.status };
  const boxes = new Map();
  const applyBtn = el('button', { className: 'primary' });
  const refresh = () => {
    const n = data.tweaks.filter((t) => desired[t.id] !== data.status[t.id]).length;
    applyBtn.textContent = n ? `Apply ${n} change${n === 1 ? '' : 's'}` : 'Apply changes';
    applyBtn.disabled = false;
    for (const [id, b] of boxes) b.checked = desired[id];
  };
  const bar = el('div', { className: 'toolbar' });
  for (const p of data.presets) {
    const b = el('button', { className: 'ghost', textContent: `${p.name} preset`, title: p.description });
    b.onclick = () => {
      for (const id of p.tweaks) desired[id] = true;
      refresh();
    };
    bar.append(b);
  }
  const imp = el('button', { className: 'ghost', textContent: 'Import' });
  imp.onclick = async () => {
    const ids = await api.tweaksImport().catch(() => null);
    if (!ids) return;
    for (const id of ids) desired[id] = true;
    refresh();
  };
  const exp = el('button', { className: 'ghost', textContent: 'Export ticked' });
  exp.onclick = async () => {
    const r = await api.tweaksExport(data.tweaks.filter((t) => desired[t.id]).map((t) => t.id));
    if (r) $('#runStatus').textContent = `Saved ${r.count} tweaks to ${r.file}`;
  };
  // Runs a tweak change, then shows what happened (applied, skipped for admin, failed) instead of
  // silently returning to the list, so it is always clear whether the change took effect.
  const runTweaks = (start, nothingMsg) =>
    run(async () => {
      const summary = await start();
      if (!summary) {
        migSafeStatus(nothingMsg);
        return;
      }
      showResults(summary);
    });
  const undo = el('button', { className: 'ghost run', textContent: `Undo all MendKit tweaks (${data.undoable.length})` });
  undo.disabled = !data.undoable.length;
  undo.onclick = () => runTweaks(() => api.tweaksUndoAll(), 'There were no MendKit tweaks to undo.');
  applyBtn.onclick = () => {
    if (!data.tweaks.some((t) => desired[t.id] !== data.status[t.id])) return migSafeStatus('Nothing to apply yet. Tick or untick a setting first; the button shows how many changes are waiting.');
    runTweaks(() => api.tweaksApply(desired), 'Nothing to apply - the settings already match what you ticked.');
  };
  bar.append(imp, exp, undo, applyBtn);
  view.append(bar);
  for (const group of [...new Set(data.tweaks.map((t) => t.group))]) {
    view.append(el('h2', { textContent: group }));
    const t = el('table');
    for (const tw of data.tweaks.filter((x) => x.group === group)) {
      const box = el('input', { type: 'checkbox' });
      box.onchange = () => {
        desired[tw.id] = box.checked;
        refresh();
      };
      boxes.set(tw.id, box);
      const name = el('td', {}, el('strong', { textContent: tw.name }));
      if (tw.admin) name.append(el('span', { className: 'tag', textContent: 'admin' }));
      if (tw.needsSignOut) name.append(el('span', { className: 'tag', textContent: 'shows after sign-out' }));
      if (data.undoable.includes(tw.id)) name.append(el('span', { className: 'tag', textContent: 'set by MendKit' }));
      name.append(el('br'), el('small', { textContent: tw.description }));
      t.append(el('tr', {}, el('td', { className: 'chk' }, box), name, el('td', { className: 'act ' + (data.status[tw.id] ? 'good' : ''), textContent: data.status[tw.id] ? 'On now' : 'Off now' })));
    }
    view.append(t);
  }
  if (win) {
    const rx = el('button', { className: 'ghost', textContent: 'Restart Explorer' });
    rx.onclick = () => api.restartExplorer();
    view.append(el('div', { className: 'notice info' }, el('span', { textContent: 'Some changes only show after you sign out or restart Explorer (the taskbar flashes for a moment).' }), rx));
  }
  refresh();
}

// ---------- Migrate ----------

// Kept while MendKit is open, whichever screen is shown: leaving Migrate (or going back to its menu) never stops
// receiving, a move in progress or a pairing. Only Stop receiving, Disconnect or Cancel do.
const mig = { role: null, recv: null, peers: new Map(), paint: null, status: null, sending: null, last: null, sendMemo: { ticks: new Map(), report: null, at: 0 }, paired: null };

function migSafeStatus(text) {
  $('#runStatus').textContent = text;
  // A short message in the bottom panel lights it for a moment, so it is noticed far from the button.
  const c = $('#console');
  c.classList.remove('failed', 'told');
  void c.offsetWidth;
  c.classList.add('told');
  clearTimeout(migSafeStatus.timer);
  migSafeStatus.timer = setTimeout(() => c.classList.remove('told'), 1800);
}
function migStatus(text) {
  $('#runStatus').textContent = text;
  if (mig.status && mig.status.isConnected) mig.status.textContent = text;
}

function renderMigrate(view) {
  view.append(el('h1', { textContent: 'Migrate' }), el('p', { className: 'lead', textContent: 'Move files, settings and an app list from an old computer to a new one, over your network or with an external drive.' }));
  if (!mig.role) {
    migLiveCard(view);
    const pick = (role, title, text) => {
      const b = el('button', { className: 'big', textContent: title });
      b.onclick = () => {
        mig.role = role;
        show('migrate');
      };
      return el('div', { className: 'card choice' }, el('p', { className: 'lead', textContent: text }), b);
    };
    view.append(el('h2', { textContent: 'Over the network' }), el('div', { className: 'cards' },
      pick('send', 'Send from this computer', 'This is the OLD computer. Its files are copied to the new one. Nothing is deleted here.'),
      pick('receive', 'Receive on this computer', 'This is the NEW computer. Files arrive here. A file already here with the same name is replaced (the one replaced is kept aside), so there are no duplicates.')));
    view.append(el('h2', { textContent: 'With an external drive' }), el('div', { className: 'cards' },
      pick('backup', 'Back up to a drive', 'Copies this computer\'s files, settings and app list to an external drive or USB stick.'),
      pick('restore', 'Restore from a drive', 'Copies a MendKit backup from a drive onto this computer. Nothing already here is overwritten.')));
    // [migrate-apps] Programs: verdicts, settings, copy across and learn mode (renderer/programs.js).
    view.append(el('h2', { textContent: 'Programs and their settings' }), el('div', { className: 'cards' },
      pick('programs', 'Programs', 'On the new computer: install the programs that came with a move and put their settings back. Also licences, Office keys, copy-across checks and learn mode. On the old computer, programs are part of the move report.')));
    view.append(el('h2', { textContent: 'From a computer that will not start' }), el('div', { className: 'cards' },
      pick('olddrive', 'Copy from an old drive', 'Take the drive out of the old computer and connect it to this one (a USB adapter or dock works), or open a backup image of it. MendKit finds the people on it and copies their files and settings here.')));
    // Top up before hand-back: offered once a move has arrived on this computer.
    const topBox = el('div');
    view.append(topBox);
    api.moveTopups().then((tops) => {
      if (!tops.length || !topBox.isConnected) return;
      const t = tops[0];
      const b = el('button', { className: 'big', textContent: `Top up from ${t.name}` });
      b.onclick = () => {
        mig.role = 'receive';
        mig.recv = null;
        mig.recvOpts = { topUp: t.peer };
        show('migrate');
      };
      topBox.append(el('h2', { textContent: 'Before hand-back' }), el('div', { className: 'cards' }, el('div', { className: 'card choice' }, el('p', { className: 'lead', textContent: `${t.name} moved ${t.files.toLocaleString()} files here on ${new Date(t.last).toLocaleString()}. If it was used since, a top-up copies only what is new or changed there, and never replaces what was changed here.` }), b)));
    }, () => undefined);
    const apply = el('button', { className: 'big', textContent: 'Apply settings from the old computer' });
    apply.onclick = () => movePlus.applyScreen();
    view.append(el('h2', { textContent: 'Settings from the old computer' }), el('div', { className: 'cards' },
      el('div', { className: 'card choice' }, el('p', { className: 'lead', textContent: 'After a move: add the old computer\'s Wi-Fi networks, printers, network drives, wallpaper, fonts and certificates here. Nothing already here is replaced; each change can be put back.' }), apply)));
    const check = el('button', { className: 'big', textContent: 'Check a copy' });
    check.onclick = () => showCopyCheck();
    view.append(el('h2', { textContent: 'Make sure nothing was left behind' }), el('div', { className: 'cards' },
      el('div', { className: 'card choice' }, el('p', { className: 'lead', textContent: 'Compare a folder with its copy: a backup, a migration, or files copied by hand. Lists every file that is missing or different. Only reads both folders.' }), check)));
    const planBox = el('div', { className: 'card up' });
    view.append(el('h2', { textContent: 'Keep a regular backup' }), planBox);
    paintBackupPlan(planBox);
    const pw = el('button', { className: 'ghost', textContent: 'Move saved passwords' });
    pw.onclick = () => {
      mig.role = 'passwords';
      show('migrate');
    };
    view.append(el('div', { className: 'notice info' }, el('span', { textContent: 'Saved passwords are not moved with the files above, because browsers lock them to each computer. MendKit can show you the safe way to move them yourself.' }), pw));
    return;
  }
  // Back to the Migrate choices: receiving, a move in progress and the pairing all carry on (the files first, then
  // the programs, with no new code). Stop receiving and Disconnect end them.
  const back = el('button', { className: 'ghost', textContent: 'Back to Migrate' });
  back.onclick = () => {
    mig.role = null;
    show('migrate');
  };
  view.append(el('div', { className: 'toolbar' }, back));
  mig.status = el('p', { className: 'lead mig-status', role: 'status' });
  if (mig.role === 'receive') renderReceive(view);
  else if (mig.role === 'backup') renderBackup(view);
  else if (mig.role === 'restore') renderRestore(view);
  else if (mig.role === 'passwords') renderPasswords(view);
  else if (mig.role === 'olddrive') renderOldDrive(view);
  else if (mig.role === 'programs') renderPrograms(view); // [migrate-apps]
  else renderSend(view);
}

async function renderReceive(view) {
  if (!mig.recv) {
    try {
      mig.recv = await api.migReceive(mig.recvOpts || {});
    } catch (err) {
      return view.append(el('div', { className: 'notice bad' }, el('span', { textContent: 'Could not start receiving: ' + (err.message || err) })));
    }
  }
  if (state.screen !== 'migrate' || mig.role !== 'receive') return;
  const r = mig.recv;
  const addr = movePlus.addressText(r);
  await movePlus.receiveOptions(view);
  if (state.screen !== 'migrate' || mig.role !== 'receive') return;
  const restart = async (allowOlder) => {
    if (await migArriving()) return;
    // A new code (or listening again): a computer that paired here can still send without one.
    await api.migStop({ keepPairing: true });
    mig.recv = null;
    mig.recvOpts = { ...(mig.recvOpts || {}), allowOlder: allowOlder || undefined };
    show('migrate');
  };
  const stop = el('button', { className: 'ghost', textContent: 'Stop receiving' });
  stop.onclick = () => confirmFirst(stop, {
    title: 'Stop receiving on this computer?',
    lines: ['MendKit stops listening, and the old computer needs a new code to send again.', 'A move arriving right now stops. Files that already arrived stay, and sending again carries on where it stopped.'],
    undo: 'Choose Receive again: it shows a new code.',
    yes: 'Yes, stop receiving',
  }, async () => {
    await api.migStop();
    mig.recv = null;
    mig.recvOpts = {};
    mig.role = null;
    setProgress(null);
    if (!state.running) $('#runStatus').textContent = 'Ready';
    show('migrate');
  });
  // The code works for one pairing only: it changes after every try (right or wrong) and after 10 minutes.
  mig.codeEl = el('div', { className: 'code', textContent: `${r.code.slice(0, 3)} ${r.code.slice(3)}` });
  const fresh = el('button', { className: 'ghost', textContent: 'New code' });
  fresh.onclick = () => restart(r.allowOlder);
  if (r.allowOlder) {
    const stopOlder = el('button', { className: 'ghost', textContent: 'Stop accepting an older MendKit' });
    stopOlder.onclick = () => restart(false);
    view.append(el('div', { className: 'notice' }, el('span', {},
      el('strong', { textContent: 'Accepting an older MendKit (0.20 or earlier). ' }),
      'Its pairing is weaker: someone on this network who gets the old computer to connect to them instead could work out the code. From such a computer only files move: settings, Wi-Fi passwords and certificates stay behind. An old computer with MendKit 0.21 or later still pairs the strong way.'), stopOlder));
  }
  // Filled when a computer with an older MendKit tries to connect and is refused.
  mig.olderBox = el('div');
  mig.olderBox.onAccept = () => restart(true);
  view.append(
    el('div', { className: 'hero code-hero' },
      el('div', {}, el('strong', { textContent: 'Type this code on the old computer' }),
        el('p', { textContent: `On the old computer open MendKit, choose Migrate, then Send, pick "${r.name}" and type the code. If this computer is not listed there, type this address instead: ${addr}. The code works once: it changes after every try and every 10 minutes.` })),
      mig.codeEl),
    el('div', { className: 'toolbar' }, fresh, stop),
    mig.olderBox,
    el('p', { className: 'lead note', textContent: 'If Windows asks, allow MendKit on private networks. Both computers must be on the same network, or joined by a cable: an Ethernet cable straight between them, or a USB-C or Thunderbolt cable (Thunderbolt networking) is fastest.' }),
    mig.status);
  const live = await api.migLive().catch(() => null);
  if (state.screen !== 'migrate' || mig.role !== 'receive') return;
  if (live && live.receivePaired.length) {
    view.insertBefore(el('div', { className: 'notice info' }, el('span', { textContent: `Paired with ${live.receivePaired.join(', ')}. It can send again (the programs after the files, or a move that stopped part-way) without a new code, until MendKit is closed here or you choose Stop receiving.` })), mig.status);
  }
  if (mig.last && mig.last.role === 'receive') view.insertBefore(migLastCard(), mig.status);
  // Open browsers and mail hold their files: on a new computer their data could not be replaced while they run.
  const open = r.keepBoth ? [] : await api.moveOpenPrograms().catch(() => []);
  if (state.screen !== 'migrate' || mig.role !== 'receive') return;
  if (open.length) {
    const names = open.join(', ');
    view.insertBefore(el('div', { className: 'notice' }, el('span', { textContent: `Close ${names} on this computer before the old computer sends. While ${open.length === 1 ? 'it is' : 'they are'} open, ${open.length === 1 ? 'its' : 'their'} files are locked and the old computer's bookmarks, history and settings cannot replace them (send again after closing to pick them up).${open.includes('Edge') ? ' Edge can keep running after its window is closed: right-click its icon by the clock and choose Close.' : ''}` })), mig.status);
  }
  if (live && live.arriving) return; // the progress keeps coming in below
  if (!state.running) setProgress(null); // a finished move's bar is not left at 100% while waiting for the next
  migStatus(r.topUp ? 'Waiting for the old computer to send again (top up)...' : 'Waiting for the old computer...');
}

/** True (and says why) when a move is arriving: listening again would stop it. */
async function migArriving() {
  const live = await api.migLive().catch(() => null);
  if (!live || !live.arriving) return false;
  migSafeStatus('A move is arriving right now. Wait for it to finish first.');
  return true;
}

/** The last move's results, still there after looking at other screens. */
function migLastCard() {
  const r = mig.last.summary;
  const b = el('button', { className: 'ghost', textContent: 'See the results' });
  b.onclick = () => {
    showResults(r);
    if (mig.last.canInstallApps) addAppsButton();
    movePlus.afterResults(mig.last.event || r);
  };
  return el('div', { className: 'notice info' }, el('span', { textContent: `${r.title}: finished ${new Date(r.finishedAt).toLocaleString()}.` }), b);
}

/** Migrate's choices screen: what is still going on (receiving, a move, a pairing kept for the next move). */
function migLiveCard(view) {
  const box = el('div');
  view.append(box);
  api.migLive().then((live) => {
    if (!box.isConnected || !live) return;
    const open = (role, text) => {
      const b = el('button', { textContent: text });
      b.onclick = () => {
        mig.role = role;
        show('migrate');
      };
      return b;
    };
    const rows = [];
    if (live.sending || mig.sending) rows.push(el('div', { className: 'notice info' }, el('span', { textContent: `Sending to ${(mig.sending && mig.sending.peer) || (live.sendPaired && live.sendPaired.peer) || 'the new computer'}: ${$('#runStatus').textContent}` }), open('send', 'Open Send')));
    else if (live.sendPaired) rows.push(el('div', { className: 'notice info' }, el('span', { textContent: `Paired with ${live.sendPaired.peer}: the next move to it needs no code (the programs after the files, or a move that stopped part-way).` }), open('send', 'Open Send')));
    if (live.receiving) rows.push(el('div', { className: 'notice info' }, el('span', { textContent: live.arriving ? `A move is arriving: ${$('#runStatus').textContent}` : `Receiving is on${live.receivePaired.length ? `, paired with ${live.receivePaired.join(', ')}` : ''}. The old computer can send whenever it is ready.` }), open('receive', 'Open Receive')));
    if (rows.length) box.append(...rows);
  }, () => undefined);
  movePlus.browserButton(box, true);
}

/** Receive screen: an older MendKit was refused. Accepting it is a choice made after reading what it means. */
function migOlderRefused(message) {
  const box = mig.olderBox;
  if (!box || !box.isConnected || box.childNodes.length) return;
  const accept = el('button', { className: 'ghost', textContent: 'Accept an older MendKit' });
  accept.onclick = () => confirmFirst(accept, {
    title: 'Accept an old computer with MendKit 0.20 or earlier?',
    lines: [
      'Its pairing is weaker. Someone on this network who gets the old computer to connect to them instead can try every code on their own equipment and may find it within minutes.',
      'Only files move from it. Settings, Wi-Fi passwords and certificates stay behind, nothing is sent for other accounts, and a top-up does not replace earlier copies.',
      'Better: update MendKit on the old computer, then send again.',
    ],
    undo: 'Choose "Stop accepting an older MendKit", or Stop receiving.',
    yes: 'Yes, accept the older MendKit',
  }, () => box.onAccept());
  box.append(el('div', { className: 'notice' }, el('span', { textContent: message }), accept));
}

function addAppsButton() {
  const b = el('button', { className: 'run', textContent: 'Reinstall apps from the old computer' });
  b.onclick = () => run(() => api.migInstallApps());
  $('.result-foot').prepend(b);
  syncButtons();
}

/** The "what to move" checklist shared by Send and Back up. */
function itemChecklist(view, scan, appsText) {
  const t = el('table');
  const checks = [];
  for (const it of scan.items) {
    const box = el('input', { type: 'checkbox', checked: true });
    checks.push({ id: it.id, box });
    t.append(el('tr', {}, el('td', { className: 'chk' }, box), el('td', {}, el('strong', { textContent: it.label })), el('td', { className: 'act', textContent: `${it.files.toLocaleString()} files, ${fmtSize(it.bytes)}` })));
  }
  const appsBox = el('input', { type: 'checkbox', checked: scan.canApps });
  if (scan.canApps) t.append(el('tr', {}, el('td', { className: 'chk' }, appsBox), el('td', {}, el('strong', { textContent: 'List of installed apps' }), el('br'), el('small', { textContent: appsText })), el('td')));
  view.append(t, el('p', { className: 'lead note', textContent: 'Saved passwords and sign-ins are not included. Use each browser\'s own sync or export for those. Close your programs first so their files can be read.' }));
  return { ids: () => checks.filter((c) => c.box.checked).map((c) => c.id), apps: () => scan.canApps && appsBox.checked, bytes: () => scan.items.filter((it) => checks.find((c) => c.id === it.id).box.checked).reduce((n, it) => n + it.bytes, 0) };
}

async function renderPasswords(view) {
  view.append(el('p', { className: 'lead', textContent: 'Each browser keeps your saved passwords encrypted with a key tied to this computer, so the files cannot simply be copied. The safe way is the browser\'s own sync or its password export. MendKit does not read your passwords; it just opens the right page for you.' }));
  const guides = await api.passwordGuides();
  if (state.screen !== 'migrate' || mig.role !== 'passwords') return;
  const installed = guides.filter((g) => g.installed);
  const list = installed.length ? installed : guides;
  if (!installed.length) view.append(el('p', { className: 'lead note', textContent: 'No supported browser was detected, so here is the guidance for all of them.' }));
  for (const g of list) {
    const box = el('div', { className: 'card pw' });
    box.append(el('strong', { textContent: g.name }));
    box.append(el('p', {}, el('span', { className: 'pw-tag', textContent: 'Best' }), ' ' + g.best));
    box.append(el('p', {}, el('span', { className: 'pw-tag', textContent: 'Or export' }), ' ' + g.export));
    if (g.installed) {
      const b = el('button', { className: 'ghost', textContent: `Open ${g.name}'s password page` });
      b.onclick = () => api.passwordOpen(g.id);
      box.append(b);
    }
    view.append(box);
  }
  view.append(el('p', { className: 'lead note', textContent: 'If you export to a file, treat it as sensitive: it holds your passwords in plain text. Import it on the new computer, then delete the file and empty the Recycle Bin or Trash.' }));
}

async function renderBackup(view) {
  view.append(el('h2', { textContent: '1. What to back up' }));
  const list = await movePlus.reportBox(view, 'backup');
  if (state.screen !== 'migrate' || mig.role !== 'backup') return;
  list.bytes = () => (list.report && list.report.estimate ? list.report.estimate.bytes : 0);
  view.append(el('h2', { textContent: '2. Where to save it' }));
  const where = el('p', { className: 'lead', textContent: 'No drive chosen yet.' });
  const go = el('button', { className: 'big run', textContent: 'Start backup', disabled: true });
  let picked = null;
  const choose = el('button', { className: 'ghost', textContent: 'Choose drive or folder' });
  choose.onclick = async () => {
    const r = await api.migPickBackup();
    if (!r) return;
    picked = r;
    const need = list.bytes();
    const tight = r.freeGb !== null && need / 1024 ** 3 > r.freeGb;
    where.textContent = `${r.dir}${r.freeGb !== null ? ` (${r.freeGb} GB free)` : ''}${r.exists ? '. A backup is already there; only new and changed files will be copied.' : ''}${tight ? ` Warning: you chose ${fmtSize(need)} and the drive may not have room.` : ''}`;
    where.className = 'lead' + (tight ? ' warn' : '');
    go.disabled = state.running;
  };
  go.onclick = () => {
    if (!picked) return;
    let opts;
    try {
      opts = list.opts();
    } catch (err) {
      return migStatus(err.message);
    }
    migStatus('Starting backup...');
    run(async () => {
      const summary = await api.migBackup(list.ids(), list.apps(), opts);
      setProgress(1);
      $('#runStatus').textContent = `${summary.title}: finished.`;
      showResults(summary);
      movePlus.afterResults(summary);
    }, api.migCancel).then(() => mig.status && mig.status.isConnected && (mig.status.textContent = $('#runStatus').textContent));
  };
  view.append(el('div', { className: 'toolbar' }, choose), where,
    el('p', { className: 'lead note', textContent: 'The backup is a normal folder you can browse. It is not encrypted, so keep the drive somewhere safe.' }),
    el('div', { className: 'toolbar' }, go), mig.status);
}

function renderRestore(view) {
  const info = el('div');
  const choose = el('button', { textContent: 'Choose backup folder' });
  choose.onclick = async () => {
    let b;
    try {
      b = await api.migPickRestore();
    } catch (err) {
      return migStatus(String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, ''));
    }
    if (!b) return;
    info.replaceChildren(el('p', { className: 'lead', textContent: `Backup of "${b.computer}" made ${new Date(b.createdAt).toLocaleString()}. Folder: ${b.dir}` }), el('h2', { textContent: '2. What to restore' }));
    const t = el('table');
    const checks = [];
    for (const it of b.items) {
      const box = el('input', { type: 'checkbox', checked: it.available, disabled: !it.available });
      checks.push({ id: it.id, box });
      t.append(el('tr', {}, el('td', { className: 'chk' }, box), el('td', {}, el('strong', { textContent: it.label }), ...(it.available ? [] : [el('br'), el('small', { textContent: 'Not available on this kind of computer' })])), el('td', { className: 'act', textContent: `${it.files.toLocaleString()} files, ${fmtSize(it.bytes)}` })));
    }
    const go = el('button', { className: 'big run', textContent: 'Start restore' });
    go.onclick = () => {
      migStatus('Starting restore...');
      run(async () => {
        const r = await api.migRestore(checks.filter((c) => c.box.checked).map((c) => c.id));
        setProgress(1);
        $('#runStatus').textContent = `${r.summary.title}: finished.`;
        showResults(r.summary);
        if (r.canInstallApps) addAppsButton();
        movePlus.afterResults({ canApplySettings: r.canApplySettings });
      }, api.migCancel).then(() => mig.status && mig.status.isConnected && (mig.status.textContent = $('#runStatus').textContent));
    };
    info.append(t, el('p', { className: 'lead note', textContent: `Files already on this computer are not overwritten. A different file with the same name is kept alongside as "name (restored)".${b.hasApps ? ' The backup includes an app list you can reinstall afterwards.' : ''}${b.hasSettings ? ' It also holds settings (Wi-Fi, printers and more): after the restore, choose Apply settings from the old computer.' : ''}` }), el('div', { className: 'toolbar' }, go));
    syncButtons();
  };
  view.append(el('h2', { textContent: '1. Where the backup is' }), el('div', { className: 'toolbar' }, choose), info, mig.status);
}

async function paintBackupPlan(box) {
  const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const p = await api.backupPlan();
  if (!box.isConnected) return;
  box.replaceChildren(el('strong', { textContent: 'Weekly backup to an external drive' }), el('p', { className: 'lead', textContent: `MendKit copies your files, settings and app list to the drive ${p.when}. Only new and changed files are copied. It stays silent unless the drive is missing or a file could not be copied.` }));
  const status = [];
  status.push(p.dir ? `Drive folder: ${p.dir}${p.connected ? '' : ' (not connected right now)'}` : 'No backup drive chosen yet.');
  if (p.lastRun) status.push(`Last backup: ${new Date(p.lastRun).toLocaleString()}${p.lastOk === false ? ', with problems' : ''}.`);
  box.append(el('p', { className: 'lead note', textContent: status.join(' ') }));
  const pick = el('button', { className: 'ghost', textContent: p.dir ? 'Change the drive' : 'Choose the backup drive' });
  pick.onclick = async () => {
    await api.backupPlanPick();
    paintBackupPlan(box);
  };
  const bar = el('div', { className: 'toolbar' }, pick);
  if (p.supported) {
    const toggle = el('button', { textContent: p.enabled ? 'Turn off the weekly backup' : 'Turn on the weekly backup', className: p.enabled ? 'ghost' : '' });
    toggle.onclick = async () => {
      try {
        await api.backupPlanSet(!p.enabled);
      } catch (err) {
        migSafeStatus(errText(err));
      }
      paintBackupPlan(box);
    };
    bar.append(toggle, el('span', { className: p.enabled ? 'good' : 'dim', textContent: p.enabled ? 'Scheduled' : 'Not scheduled' }));
  }
  const sys = el('button', { className: 'ghost', textContent: state.info.platform === 'win32' ? 'Open File History' : state.info.platform === 'darwin' ? 'Open Time Machine' : 'Open the system backup tool' });
  sys.onclick = async () => {
    const r = await api.backupOpenSystem();
    migSafeStatus(r.ok ? `${r.name} opened. Choose a drive there to let the system keep its own backups as well.` : r.name);
  };
  bar.append(sys);
  box.append(bar);
}

function renderOldDrive(view) {
  const info = el('div');
  const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  const choose = el('button', { textContent: 'Choose the old drive' });
  choose.onclick = async () => {
    let d;
    try {
      d = await api.oldPick();
    } catch (err) {
      migStatus(errText(err));
      info.replaceChildren();
      return movePlus.bitlockerHelp(info);
    }
    if (!d) return;
    const kinds = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
    const who = el('select', { className: 'text' }, ...d.profiles.map((p, i) => el('option', { value: i, textContent: `${p.name} (${kinds[p.platform]})` })));
    const detail = el('div');
    const load = async (granted = false) => {
      detail.replaceChildren(el('p', { className: 'lead', textContent: 'Looking at what is in that folder...' }));
      let scan;
      try {
        scan = await api.oldScan(Number(who.value));
      } catch (err) {
        return detail.replaceChildren(el('p', { className: 'lead', textContent: errText(err) }));
      }
      // The old computer's permissions keep some folders closed: open them for this account, once.
      if (scan.locked.length && !granted) {
        const platform = state.info.platform;
        if (platform === 'win32' && !scan.elevated) {
          detail.replaceChildren(el('div', { className: 'notice' }, el('span', { textContent: `The old computer's permissions keep ${scan.locked.join(', ')} closed. Restart MendKit as administrator; it then opens them for you and carries on.` })), adminNotice());
          return;
        }
        // Changing who may read someone's folders is the technician's choice, so it waits for a click.
        const ask = el('button', { className: 'run', textContent: 'Give this account permission to read them' });
        const skip = el('button', { className: 'ghost', textContent: 'Carry on without them' });
        const how = platform === 'win32'
          ? 'MendKit adds read-only permission for this account to that user folder on the old drive. Where Windows refuses even that, it first makes the Administrators group the owner of those folders.'
          : platform === 'darwin'
            ? 'For a drive that is plugged in, MendKit tells this Mac to ignore the old computer\'s ownership on it. Otherwise it adds read-only permission for this account.'
            : 'MendKit adds read-only permission for this account to that user folder on the old drive.';
        detail.replaceChildren(
          el('div', { className: 'notice' }, el('span', {},
            el('strong', { textContent: `The old computer's permissions keep these folders closed: ${scan.locked.join(', ')}.` }),
            el('p', { textContent: `${how} The files themselves are not changed, and the permission can be taken away again from the Undo Center.${platform === 'win32' ? '' : ' Enter this computer\'s password if asked.'}` }))),
          el('div', { className: 'toolbar' }, ask, skip));
        skip.onclick = () => load(true);
        ask.onclick = async () => {
          ask.disabled = true;
          try {
            const r = await api.oldGrant(Number(who.value), true);
            const st = r.steps[0];
            if (st && st.status !== 'ok') migStatus(st.friendly?.message || 'Permission could not be given.');
          } catch (err) {
            migStatus(errText(err));
          }
          load(true);
        };
        return;
      }
      detail.replaceChildren(el('h2', { textContent: '3. What to copy' }));
      if (scan.locked.length) detail.append(el('div', { className: 'notice' }, el('span', { textContent: `Still closed: ${scan.locked.join(', ')}. Files in ${scan.locked.length === 1 ? 'it' : 'them'} are skipped. ${state.info.platform === 'darwin' ? 'Check MendKit has Full Disk Access (Permissions in the menu).' : 'A drive protected by BitLocker or FileVault has to be unlocked first.'}` })));
      if (!scan.items.length) {
        detail.append(el('p', { className: 'lead', textContent: 'No files could be read there. If the old drive came from a Windows computer, start MendKit as administrator and try again.' }));
        await movePlus.bitlockerHelp(detail);
      }
      // Whose account the files go into, and other people on the old drive copied in the same run.
      const acc = await api.moveAccounts().catch(() => null);
      const accounts = acc ? acc.accounts : [];
      const pickAccount = (selected) => el('select', { className: 'text' }, ...accounts.map((a) => el('option', { value: a.home, textContent: a.me ? `${a.name} (this account)` : a.name, selected: a.home === selected })));
      const mainTo = pickAccount((accounts.find((a) => a.me) || {}).home);
      const others = [];
      if (accounts.length > 1 || d.profiles.length > 1) {
        const box = el('div', { className: 'card up mv-options' }, el('strong', { textContent: 'Accounts' }), el('p', { className: 'lead note', textContent: `${d.profiles[Number(who.value)].name}'s files go into:` }), mainTo);
        d.profiles.forEach((p, i) => {
          if (i === Number(who.value)) return;
          const tick = el('input', { type: 'checkbox' });
          const to = pickAccount((accounts.find((a) => a.me) || {}).home);
          others.push({ index: i, tick, to });
          box.append(el('label', { className: 'mv-opt' }, tick, ` Also copy ${p.name}'s files, into `), to);
        });
        box.append(el('p', { className: 'lead note', textContent: acc && acc.canOthers ? 'When two old accounts go into one, each person\'s files go into a "From <name>" folder so nothing mixes, and the app settings come from the first.' : 'Other accounts on this computer can be chosen when MendKit runs as administrator on Windows. On a Mac or Linux computer, sign in as each person and copy their files there.' }));
        detail.append(box);
      }
      const list = await movePlus.reportBox(detail, 'olddrive', { index: Number(who.value), apps: scan.apps });
      const go = el('button', { className: 'big run', textContent: 'Start copying' });
      go.onclick = () => {
        migStatus('Starting...');
        run(async () => {
          const also = others.filter((o) => o.tick.checked).map((o) => ({ index: o.index, to: o.to.value }));
          const r = await api.oldImport(Number(who.value), list.ids(), list.apps(), also, mainTo.value);
          setProgress(1);
          $('#runStatus').textContent = `${r.summary.title}: finished.`;
          showResults(r.summary);
          if (r.canInstallApps) addAppsButton();
          movePlus.afterResults({ canApplySettings: r.canApplySettings });
        }, api.migCancel).then(() => mig.status && mig.status.isConnected && (mig.status.textContent = $('#runStatus').textContent));
      };
      detail.append(el('p', { className: 'lead note', textContent: 'Nothing on the old drive is changed. Files already on this computer are not overwritten; a different file with the same name is kept alongside as "name (restored)". Saved passwords and cookies are not copied.' }), el('div', { className: 'toolbar' }, go));
      syncButtons();
    };
    who.onchange = () => load();
    info.replaceChildren(el('p', { className: 'lead', textContent: `Folder: ${d.dir}` }), el('h2', { textContent: '2. Whose files' }), el('div', { className: 'toolbar' }, who), detail);
    load();
  };
  view.append(el('h2', { textContent: '1. Where the old drive is' }), el('p', { className: 'lead', textContent: 'Choose the drive itself, the Users (or home) folder on it, or one person\'s folder. A drive that clicks, disappears or reads very slowly is failing: copy the most important folders first.' }), el('div', { className: 'toolbar' }, choose), info, mig.status);
}

// ---------- Crash Analyzer ----------

async function renderCrash(view) {
  view.append(el('h1', { textContent: 'Crash Analyzer' }), el('p', { className: 'lead', textContent: 'Reading the crash records from the last 30 days...' }));
  let a;
  try {
    a = await api.crashScan();
  } catch (err) {
    if (state.screen === 'crash') view.lastChild.textContent = 'The crash records could not be read.';
    return;
  }
  if (state.screen !== 'crash') return;
  view.lastChild.remove();
  view.append(el('div', { className: 'result-head ' + a.overall }, el('div', { className: 'icon big ' + a.overall, textContent: ICONS[a.overall] }), el('div', {}, el('h1', { textContent: a.headline }), el('p', { className: 'lead', textContent: a.summary }))));
  if (state.info.platform === 'win32' && !a.elevated) view.append(el('div', { className: 'notice' }, el('span', { textContent: 'Some crash records can only be read as administrator. Restart MendKit as administrator for the full picture.' })));
  const when = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  if (a.findings.length) {
    view.append(el('h2', { textContent: 'What was found' }));
    const list = el('div', { className: 'results' });
    for (const f of a.findings) list.append(el('div', { className: 'result ' + f.level }, el('div', { className: 'icon ' + f.level, textContent: ICONS[f.level] }), el('div', {}, el('strong', { textContent: `${f.title}${f.count > 1 ? `, ${f.count} times` : ''}` }), el('p', { textContent: f.explanation }), el('small', { textContent: `Most recent: ${when(f.last)}` }))));
    view.append(list);
  }
  if (a.advice.length) {
    view.append(el('h2', { textContent: 'What to do, in order' }));
    const list = el('div', { className: 'results' });
    a.advice.forEach((ad, i) => {
      const row = el('div', { className: 'result advice' }, el('div', { className: 'icon info', textContent: String(i + 1) }), el('div', { className: 'grow' }, el('p', { className: 'plain', textContent: ad.text })));
      if (ad.action) {
        const b = el('button', { className: 'ghost', textContent: ad.action.label });
        b.onclick = async () => {
          if (ad.action.type === 'recipe') showPreview(ad.action.id);
          else if (ad.action.type === 'memtest') {
            await api.crashMemtest();
            migSafeStatus('Windows Memory Diagnostic opened. Choose "Restart now and check for problems". The result shows after Windows starts again.');
          } else show(SCREENS.find((x) => x.id === ad.action.id && (state.mode === 'technician' || x.simple)) ? ad.action.id : 'dashboard');
        };
        row.append(b);
      }
      list.append(row);
    });
    view.append(list);
  }
  if (a.events.length) {
    view.append(el('h2', { textContent: `Timeline (${a.events.length})` }));
    const t = el('table');
    const rows = a.events.map((e) => el('tr', {}, el('td', { textContent: when(e.time) }), el('td', {}, el('strong', { textContent: e.title }), ...(state.mode === 'technician' && e.detail ? [el('br'), el('small', { textContent: e.detail })] : []))));
    rows.slice(0, 15).forEach((r) => t.append(r));
    view.append(t);
    if (rows.length > 15) {
      const more = el('button', { className: 'ghost', textContent: `Show all ${rows.length}` });
      more.onclick = () => {
        rows.slice(15).forEach((r) => t.append(r));
        more.remove();
      };
      view.append(el('div', { className: 'toolbar' }, more));
    }
  }
  const again = el('button', { className: 'ghost', textContent: 'Scan again' });
  again.onclick = () => show('crash');
  view.append(el('div', { className: 'result-foot' }, again));
}

// ---------- Backup image and secure erase ----------

async function renderDrive(view) {
  const errText = (err) => String(err.message || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
  view.append(el('h1', { textContent: 'Backup & Erase' }), el('p', { className: 'lead', textContent: 'Make a full backup image before a risky repair, and erase files or drives so they cannot be recovered.' }));
  const [img, free, drives] = await Promise.all([api.imageInfo(), api.wipeFreeTargets(), api.wipeDrives()]);
  if (state.screen !== 'drive') return;

  // Backup image
  const ib = el('div', { className: 'card up' }, el('strong', { textContent: `Backup image before repair (${img.method})` }), el('p', { className: 'lead', textContent: img.note }));
  if (img.supported) {
    const usable = img.targets.filter((t) => t.ok);
    const sel = el('select', { className: 'text' }, ...img.targets.map((t) => el('option', { value: t.id, textContent: t.ok ? t.label : `${t.label} - ${t.why}`, disabled: !t.ok, selected: usable[0] && usable[0].id === t.id })));
    const go = el('button', { className: 'run', textContent: 'Create the backup image' });
    go.onclick = () => run(async () => showResults(await api.imageStart(sel.value)));
    if (usable.length) ib.append(el('div', { className: 'toolbar' }, sel, go));
    else ib.append(el('p', { className: 'lead note', textContent: img.targets.length ? 'None of the connected drives can hold the image. Connect an NTFS drive with enough free space.' : 'Connect an external drive with enough free space, then open this screen again.' }));
    if (img.usedBytes) ib.append(el('p', { className: 'lead note', textContent: `The image needs about ${fmtSize(img.usedBytes)}. To put it back, start Windows recovery (hold Shift while choosing Restart), then Troubleshoot, Advanced options, System Image Recovery.` }));
  }
  view.append(ib, el('h2', { textContent: 'Secure erase' }), el('div', { className: 'notice' }, el('span', { textContent: 'Erasing cannot be undone. On solid-state drives (SSD, NVMe, USB sticks) old copies can survive an overwrite; for those, erase the whole drive or use the maker\'s secure erase.' })));

  const confirmBox = () => el('input', { type: 'text', className: 'text confirm', placeholder: 'Type ERASE to confirm' });

  // Files and folders
  const fb = el('div', { className: 'card up' }, el('strong', { textContent: 'Erase chosen files and folders' }), el('p', { className: 'lead', textContent: 'Overwrites each file with random data, then deletes it. Use it for documents that must not be recoverable.' }));
  const flist = el('ul', { className: 'guide' });
  const fconfirm = confirmBox();
  const fgo = el('button', { className: 'run danger', textContent: 'Erase them' });
  let ready = false;
  const paint = (items) => {
    ready = items.some((i) => !i.blocked);
    flist.replaceChildren(...items.map((i) => el('li', { className: i.blocked ? 'dim' : '', textContent: i.blocked ? `${i.path} - protected, will not be erased` : `${i.path} (${i.files.toLocaleString()} file${i.files === 1 ? '' : 's'}, ${fmtSize(i.bytes)})` })));
  };
  const mkPick = (text, kind) => {
    const b = el('button', { className: 'ghost', textContent: text });
    b.onclick = async () => paint(await api.wipePick(kind));
    return b;
  };
  const clear = el('button', { className: 'ghost', textContent: 'Clear the list' });
  clear.onclick = async () => paint(await api.wipeClear());
  fgo.onclick = () => {
    if (!ready) return migSafeStatus('Add files or a folder to erase first.');
    if (fconfirm.value.trim() !== 'ERASE') return migSafeStatus('Type ERASE in the box to confirm. Erased files cannot be brought back.');
    run(async () => showResults(await api.wipeFilesStart(fconfirm.value.trim())), api.wipeCancel);
  };
  fb.append(el('div', { className: 'toolbar' }, mkPick('Add files', 'files'), mkPick('Add a folder', 'folder'), clear), flist, el('div', { className: 'toolbar' }, fconfirm, fgo));
  view.append(fb);
  paint(await api.wipeClear());

  // Free space
  const sb = el('div', { className: 'card up' }, el('strong', { textContent: 'Erase free space' }), el('p', { className: 'lead', textContent: 'Overwrites the empty part of a drive, so files deleted earlier cannot be recovered. Nothing that is still on the drive is touched. It can take hours on a large drive.' }));
  const ssel = el('select', { className: 'text' }, ...free.map((t) => el('option', { value: t.id, textContent: t.label })));
  const sgo = el('button', { className: 'run', textContent: 'Erase free space' });
  sgo.onclick = () => run(async () => showResults(await api.wipeFreeStart(ssel.value)), api.wipeCancel);
  sb.append(el('div', { className: 'toolbar' }, ssel, sgo));
  view.append(sb);

  // Whole drive
  const db = el('div', { className: 'card up' }, el('strong', { textContent: 'Erase a whole drive' }), el('p', { className: 'lead', textContent: 'Overwrites every part of an external or second drive with zeros. Everything on it is destroyed. The drive this computer runs from, and any drive that holds MendKit, its saved installers or the weekly backup, is never listed.' }));
  if (drives.length) {
    const dsel = el('select', { className: 'text' }, ...drives.map((d) => el('option', { value: d.id, textContent: `${d.name}, ${d.size} (${d.detail})` })));
    const dconfirm = confirmBox();
    const dgo = el('button', { className: 'run danger', textContent: 'Erase the drive' });
    dgo.onclick = () => {
      if (dconfirm.value.trim() !== 'ERASE') return migSafeStatus('Type ERASE in the box to confirm. Everything on the chosen drive will be destroyed.');
      const chosen = drives.find((d) => d.id === dsel.value);
      run(async () => showResults(await api.wipeDriveStart(dsel.value, dconfirm.value.trim(), chosen && chosen.fingerprint)), api.wipeCancel);
    };
    // A drive that holds Windows, user folders or a backup is said so plainly before ERASE is typed.
    const holds = el('p', { className: 'lead note' });
    const sayHolds = () => {
      const d = drives.find((x) => x.id === dsel.value);
      const m = d && /Holds (.+)$/.exec(d.detail);
      holds.textContent = m ? `This drive holds ${m[1]}. Make sure it is the one to erase: everything on it is destroyed, with no way back.` : '';
      holds.hidden = !m;
    };
    dsel.onchange = sayHolds;
    sayHolds();
    db.append(el('div', { className: 'toolbar' }, dsel), holds, el('div', { className: 'toolbar' }, dconfirm, dgo));
    if (state.info.platform === 'win32' && !state.info.elevated) db.append(el('p', { className: 'lead note', textContent: 'Erasing a drive needs administrator rights. Use "Restart as administrator" on the Dashboard first.' }));
  } else db.append(el('p', { className: 'lead note', textContent: 'No drive that can be erased is connected. Connect the external drive, then open this screen again.' }));
  view.append(db);

  // Whole computer
  const wb = el('div', { className: 'card up' }, el('strong', { textContent: 'Erase this whole computer (before selling or recycling)' }));
  const iso = el('button', { className: 'ghost', textContent: 'Open the ISO Library' });
  iso.onclick = () => show('isos');
  if (state.info.platform === 'win32') {
    const reset = el('button', { className: 'ghost', textContent: 'Open Reset this PC' });
    reset.onclick = () => api.wipeOpenReset();
    wb.append(el('p', { className: 'lead', textContent: 'MendKit cannot erase the drive it is running from. Use Windows Reset: choose "Remove everything", then "Change settings" and turn on "Clean data". For a drive that will leave your hands without Windows, boot ShredOS from the ISO Library instead.' }), el('div', { className: 'toolbar' }, reset, iso));
  } else if (state.info.platform === 'darwin') {
    wb.append(el('p', { className: 'lead', textContent: 'MendKit cannot erase the drive it is running from. On a Mac from 2018 or later, open System Settings, General, Transfer or Reset, then "Erase All Content and Settings". On older Macs, start in Recovery (Command-R) and erase the drive in Disk Utility.' }));
  } else {
    wb.append(el('p', { className: 'lead', textContent: 'MendKit cannot erase the drive it is running from. Write ShredOS from the ISO Library to a USB stick, start the computer from it and erase the drives there.' }), el('div', { className: 'toolbar' }, iso));
  }
  view.append(wb);
  if (typeof drivesCards === 'function') drivesCards(view); // drives-usb: imaging, SSD upgrade, Rescue USB, Windows USB
  syncButtons();
}

async function renderSend(view) {
  // A move in progress: its progress, not a new form (leaving and coming back never starts it again).
  if (mig.sending) {
    const cancel = el('button', { className: 'ghost', textContent: 'Cancel the move' });
    cancel.onclick = () => api.migCancel();
    mig.sendPanel = el('div', {}, el('h2', { textContent: `Moving to ${mig.sending.peer || 'the new computer'}` }), mig.status, el('div', { className: 'toolbar' }, cancel));
    view.append(mig.sendPanel);
    migStatus($('#runStatus').textContent);
    return;
  }
  mig.peers.clear();
  await api.migFind();
  if (state.screen !== 'migrate' || mig.role !== 'send') return;
  if (mig.last && mig.last.role === 'send') view.append(migLastCard());
  view.append(el('h2', { textContent: '1. What to move' }));
  // The ticks are kept while MendKit is open, so coming back to Send keeps the technician's choices.
  const list = await movePlus.reportBox(view, 'send', undefined, mig.sendMemo);
  if (state.screen !== 'migrate' || mig.role !== 'send') return;
  const live = await api.migLive().catch(() => null);
  if (state.screen !== 'migrate' || mig.role !== 'send') return;
  mig.paired = live && live.sendPaired ? live.sendPaired.peer : null;

  // Paired with the new computer by an earlier move: send again with no code, or pair with another computer.
  const pairBox = el('div');
  const other = el('div');
  let useCode = !mig.paired;
  mig.paintPaired = () => {
    if (!pairBox.isConnected) return;
    if (!mig.paired) useCode = true;
    pairBox.replaceChildren();
    other.hidden = !useCode;
    if (useCode || !mig.paired) return;
    const another = el('button', { className: 'ghost', textContent: 'Send to another computer' });
    another.onclick = () => {
      useCode = true;
      mig.paintPaired();
    };
    const disconnect = el('button', { className: 'ghost', textContent: 'Disconnect' });
    disconnect.onclick = async () => {
      // Forgets the pairing only: nothing running (a backup, say) is stopped.
      await api.migDisconnect();
      mig.paired = null;
      mig.paintPaired();
    };
    pairBox.append(el('div', { className: 'notice info' }, el('span', { textContent: `Paired with ${mig.paired}. Start moving sends to it again without a new code: tick the programs (or anything else) above. Files already there are skipped.` }), another, disconnect));
  };
  view.append(el('h2', { textContent: '2. The new computer' }), pairBox, other);
  const peerBox = el('div', { className: 'peers' });
  const manual = el('input', { type: 'text', placeholder: 'or type its address, like 192.168.1.20 or 169.254.10.2', className: 'text' });
  let chosen = null;
  mig.paint = () => {
    peerBox.replaceChildren();
    if (!mig.peers.size) peerBox.append(el('p', { className: 'lead', textContent: 'Searching the network... Open Migrate, then Receive, on the new computer.' }));
    // The same computer seen on two links (Wi-Fi and a direct cable) is listed once, by the cable.
    const best = new Map();
    for (const p of mig.peers.values()) {
      const k = p.id || p.host;
      const had = best.get(k);
      if (!had || (p.direct && !had.direct)) best.set(k, p);
    }
    for (const p of best.values()) {
      const b = el('button', { className: chosen === p.host ? '' : 'ghost', textContent: `${p.name} (${p.direct ? 'direct cable, ' : ''}${p.host})` });
      b.onclick = () => {
        chosen = p.host;
        manual.value = '';
        mig.paint();
      };
      peerBox.append(b);
    }
  };
  mig.paint();
  other.append(peerBox, manual);

  const code = el('input', { type: 'text', placeholder: '6 digits', className: 'text code-in', maxLength: 7, inputMode: 'numeric' });
  other.append(el('h2', { textContent: '3. The code shown on the new computer' }));
  const go = el('button', { className: 'big run', textContent: 'Start moving' });
  // Only offered after the new computer did not answer MendKit's pairing, and never ticked for the technician.
  const older = el('input', { type: 'checkbox' });
  mig.olderOffer = el('div', { className: 'notice', hidden: true }, el('span', {},
    el('label', { className: 'mv-opt' }, older, el('strong', { textContent: ' The new computer has an older MendKit (0.20 or earlier).' })),
    el('p', { textContent: 'Its pairing is weaker: someone on this network who gets this computer to connect to them instead could work out the code. Only files are sent then: settings, Wi-Fi passwords, certificates and other people\'s accounts stay behind. Better: update MendKit on the new computer.' })));
  go.onclick = () => {
    const ids = list.ids();
    let opts;
    try {
      opts = list.opts();
    } catch (err) {
      return migStatus(err.message);
    }
    if (!useCode && mig.paired) {
      // The computer paired before: no code, no address (MendKit remembers where it is).
      migStatus(`Connecting to ${mig.paired}...`);
      return startSend(mig.paired, '', 0, '', ids, list.apps(), opts);
    }
    let host = manual.value.trim() || chosen;
    let port = 47601;
    const typed = manual.value.trim();
    // "[fe80::1%eth0]:47601" or "192.168.1.20:47601"; a bare IPv6 address has several colons and no port.
    const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(typed);
    if (v6) [host, port] = [v6[1], Number(v6[2] || 47601)];
    else if (host && typed && (host.match(/:/g) || []).length === 1) [host, port] = [host.split(':')[0], Number(host.split(':')[1])];
    else if (host && mig.peers.has(host)) port = mig.peers.get(host).port;
    const digits = code.value.replace(/\D/g, '');
    if (!host) return migStatus('Choose the new computer or type its address.');
    if (digits.length !== 6) return migStatus('Type the six-digit code shown on the new computer.');
    if (older.checked && !mig.olderOffer.hidden) opts.olderPeer = true;
    migStatus('Connecting...');
    const name = (mig.peers.get(host) || {}).name || host;
    startSend(name, host, port, digits, ids, list.apps(), opts);
  };
  other.append(el('div', { className: 'toolbar' }, code), mig.olderOffer);
  view.append(el('div', { className: 'toolbar' }, go), mig.status);
  mig.paintPaired();
  syncButtons();
}

/** Starts a send. It runs on whichever screen is shown; its results show on Send, or wait there. */
function startSend(peer, host, port, digits, ids, apps, opts) {
  mig.sending = { peer };
  run(async () => {
    try {
      const summary = await api.migSend(host, port, digits, ids, apps, opts);
      setProgress(1);
      $('#runStatus').textContent = `${summary.title}: finished.`;
      mig.last = { role: 'send', summary };
      mig.sending = null;
      if (state.screen === 'migrate' && mig.role === 'send') {
        showResults(summary);
        movePlus.afterResults(summary);
      } else migSafeStatus(`${summary.title}: finished. Migrate, Send shows the results.`);
    } finally {
      mig.sending = null;
    }
  }, api.migCancel).then(() => {
    if (mig.status && mig.status.isConnected) mig.status.textContent = $('#runStatus').textContent;
    // A send that stopped (cancelled, or the connection dropped) while its progress was shown: back to the form,
    // with the same ticks. The reason stays in the bottom panel.
    if (mig.sendPanel && mig.sendPanel.isConnected) {
      const why = $('#runStatus').textContent;
      show('migrate');
      migStatus(why);
    }
    mig.sendPanel = null;
  });
}

api.onMigrate((e) => {
  if (e.phase === 'peer') {
    mig.peers.set(e.host, e);
    if (mig.paint && mig.role === 'send') mig.paint();
  } else if (e.phase === 'paired') migStatus(`Connected to ${e.peer}. Getting ready...`);
  else if (e.phase === 'manifest') migStatus(`${e.totalFiles.toLocaleString()} files, ${fmtSize(e.totalBytes)} to check and copy.`);
  else if (e.phase === 'progress') {
    setProgress(e.totalBytes ? e.bytesDone / e.totalBytes : e.totalFiles ? e.filesDone / e.totalFiles : 1);
    migStatus(`${fmtSize(e.bytesDone)} of ${fmtSize(e.totalBytes)}, ${e.filesDone.toLocaleString()} of ${e.totalFiles.toLocaleString()} files${movePlus.progressText(e)}${e.current ? ` - ${e.current}` : ''}`);
  } else if (e.phase === 'speed') migStatus(`Measured ${Math.max(1, Math.round(e.bytesPerSecond / 1e6))} MB/s, ${e.parallel} files at a time. Starting...`);
  else if (e.phase === 'older-peer') migSafeStatus(e.message);
  else if (e.phase === 'code') {
    // The one-time code changed (a pairing attempt used it, or it expired): show the new one.
    if (mig.recv) mig.recv.code = e.code;
    if (mig.codeEl && mig.codeEl.isConnected) mig.codeEl.textContent = `${e.code.slice(0, 3)} ${e.code.slice(3)}`;
    if (e.why === 'expired' && mig.role === 'receive') migStatus('The code was not used for 10 minutes, so it changed. Type the new one on the old computer.');
  } else if (e.phase === 'older-refused') {
    migStatus(e.message);
    migOlderRefused(e.message);
  } else if (e.phase === 'pairing-unanswered') {
    if (mig.olderOffer && mig.olderOffer.isConnected) mig.olderOffer.hidden = false;
  } else if (e.phase === 'error') migStatus(e.message);
  else if (e.phase === 'locked') migStatus('Five wrong codes were entered, so this computer stopped listening. Choose New code to start again.');
  else if (e.phase === 'pairing-kept') {
    mig.paired = e.peer;
    if (mig.paintPaired) mig.paintPaired();
  } else if (e.phase === 'done') {
    setProgress(1);
    mig.last = { role: 'receive', summary: e.summary, canInstallApps: e.canInstallApps, event: e };
    // On the Receive screen: the results now. Anywhere else (the Programs screen, a repair): a note, so the work
    // there is not swept away; Migrate, Receive shows the results.
    if (state.screen === 'migrate' && mig.role === 'receive') {
      migStatus('Finished.');
      showResults(e.summary);
      if (e.canInstallApps) addAppsButton();
      movePlus.afterResults(e);
    } else migSafeStatus(`${e.summary.title}: finished. Migrate, Receive shows the results.`);
  }
});

const outBuf = [];
let outPending = false;
let outChars = 0;
function flushOutput() {
  outPending = false;
  const out = $('#output');
  const text = outBuf.join('');
  outBuf.length = 0;
  if (!text) return;
  const stick = out.scrollTop + out.clientHeight >= out.scrollHeight - 30;
  // Tools that redraw one progress line send it with carriage returns; keep only the last version of each line.
  const clean = text.replace(/[^\n\r]*\r(?!\n)/g, '');
  out.append(clean);
  outChars += clean.length;
  // Keep the panel light on long runs: drop the oldest chunks (the full text is always in the log file).
  while (outChars > 300000 && out.childNodes.length > 1) {
    outChars -= out.firstChild.textContent.length;
    out.firstChild.remove();
  }
  if (stick) out.scrollTop = out.scrollHeight;
}

api.onEvent((e) => {
  const out = $('#output');
  const steps = $('#stepList');
  if (e.type === 'run-start') {
    prog.weights = e.steps.map((s) => s.minutes || 1);
    prog.done = 0;
    prog.cur = 0;
    setProgress(0);
    $('#runStatus').textContent = `Running: ${e.title}`;
    steps.replaceChildren(...e.steps.map((s) => el('li', { textContent: s.name })));
  } else if (e.type === 'step-start') {
    steps.children[e.index].className = 'running';
    prog.cur = e.index;
    prog.started = Date.now();
    prog.name = e.name;
    prog.sawPercent = false;
    clearInterval(prog.timer);
    prog.timer = setInterval(tick, 1000);
    stepProgress(0);
    $('#runStatus').textContent = `Running step ${e.index + 1} of ${steps.children.length}: ${e.name}`;
  } else if (e.type === 'step-end') {
    steps.children[e.index].className = e.result.status;
    clearInterval(prog.timer);
    prog.started = 0;
    prog.done += prog.weights[e.index] || 0;
    prog.cur = e.index + 1;
    stepProgress(0);
    if (e.result.note) steps.children[e.index].title = e.result.note;
  } else if (e.type === 'output') {
    // Tools like DISM, SFC and CHKDSK print their own percentage; use the latest one for this step.
    const pcts = e.text.match(/\d{1,3}(?:\.\d+)?\s?(?:%|percent)/g);
    if (pcts) {
      const v = parseFloat(pcts[pcts.length - 1]);
      if (v >= 0 && v <= 100) {
        prog.sawPercent = true;
        stepProgress(v / 100);
      }
    }
    // Output can arrive hundreds of times a second; it is collected and drawn once per frame.
    outBuf.push(e.text);
    if (!outPending) {
      outPending = true;
      requestAnimationFrame(flushOutput);
    }
  } else if (e.type === 'run-end') {
    const s = e.summary;
    const ok = s.steps.filter((x) => x.status === 'ok').length;
    const skipped = s.steps.filter((x) => x.status === 'needs-admin').length;
    let msg = `${s.title}: ${s.outcome}. ${ok} of ${s.steps.length} steps OK.`;
    if (skipped) msg += ` ${skipped} skipped (need administrator).`;
    if (s.stopReason) msg += ` Stopped at ${s.stopReason}.`;
    if (s.needsRestart) msg += ' Restart the computer to finish.';
    setProgress(1);
    $('#runStatus').textContent = msg;
    if (state.mode === 'simple' && s.kind !== 'tool') showResults(s);
  }
});

$('#cancelBtn').onclick = () => (state.cancel || api.cancel)();
$('#techToggle').onchange = async (ev) => {
  state.mode = (await api.setMode(ev.target.checked ? 'technician' : 'simple')).mode;
  show(state.screen);
};

(async function init() {
  api.appVersion().then((v) => ($('#version').textContent = `MendKit ${v}`));
  [state.info, state.catalog, state.mode, state.symptoms] = await Promise.all([api.systemInfo(), api.catalog(), api.settings().then((s) => s.mode), api.symptoms()]);
  const checkOnline = async () => {
    const on = await api.online();
    const changed = state.online !== on && (state.online !== undefined || !on);
    state.online = on;
    $('#netBadge').hidden = on;
    if (changed && !state.running && ['tools', 'updates', 'isos'].includes(state.screen)) show(state.screen);
  };
  $('#updateBadge').onclick = () => !state.running && show('updates');
  checkOnline(); // not awaited: with no network this can take seconds, and the first screen should not wait for it
  setInterval(checkOnline, 60000);
  // Straight after install, start on the permissions setup instead of the dashboard.
  state.firstRun = await api.permNeedsSetup().catch(() => false);
  // drives-usb: started from the Rescue USB, or at the first sign-in after a MendKit install USB.
  if (typeof drivesStartup === 'function' && (await drivesStartup())) return;
  show(state.firstRun ? 'permissions' : 'dashboard');
})();
