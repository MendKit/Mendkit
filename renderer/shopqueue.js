'use strict';
// The shop job queue (Technician mode): every job in the shop's shared folder, searchable, with the intake
// form and the QR label to print, notes, a timer, parts, and the link to this computer's check-in (snapshot,
// hand-back checks, job report). A label is opened by scanning it with the camera (jsQR) or typing its number.
// Loaded after app.js and job.js and uses their helpers.

SCREENS.push({ id: 'queue', name: 'Job queue', simple: false });
(NAV_GROUPS.find((g) => g[0] === 'Shop') || NAV_GROUPS[NAV_GROUPS.length - 1])[1].unshift('queue');
EXTRA_SCREENS.queue = (view) => renderQueue(view);

const shopUi = { filter: { status: 'open', text: '', from: '', to: '' }, info: null, scan: null, cur: null };
const SHOP_STATUS = [
  ['checked-in', 'Checked in'],
  ['diagnosing', 'Diagnosing'],
  ['waiting-parts', 'Waiting for parts'],
  ['waiting-customer', 'Waiting for customer'],
  ['in-progress', 'In progress'],
  ['ready', 'Ready for pick-up'],
  ['picked-up', 'Picked up'],
];
const statusName = (s) => (SHOP_STATUS.find((x) => x[0] === s) || [s, s])[1];
const fmtDur = (ms) => {
  const m = Math.round(ms / 60000);
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
};
const money = (c) => (c === null || c === undefined ? '' : (c / 100).toFixed(2));
const timeSpent = (j) => j.time.reduce((s, t) => s + Math.max(0, (t.stop ? new Date(t.stop) : new Date()) - new Date(t.start)), 0);
const parseMoney = (v) => {
  const m = /^\s*[^\d.,-]{0,3}\s*(\d{1,7})(?:[.,](\d{1,2}))?\s*$/.exec(String(v || ''));
  return m ? Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, '0')) : 0) : null;
};
const uid = () => crypto.randomUUID();

function stopScan() {
  if (shopUi.scan) shopUi.scan();
  shopUi.scan = null;
}

function shopStatus(text) {
  migSafeStatus(text);
  const s = document.querySelector('#view .shop-status');
  if (s) s.textContent = text;
}

async function renderQueue(view) {
  stopScan();
  let info;
  try {
    info = await api.shopInfo();
  } catch (err) {
    view.append(el('p', { className: 'lead', textContent: errText(err) }));
    return;
  }
  shopUi.info = info;
  if (state.screen !== 'queue' || !view.isConnected) return;
  view.replaceChildren(el('h1', { textContent: 'Job queue' }), el('p', { className: 'lead', textContent: 'Every repair in the shop, shared by every MendKit that uses the same folder. Check jobs in, print the intake form and a label for the computer, track status, notes, time and parts, and link a job to the computer in front of you.' }));
  const status = el('p', { className: 'lead mig-status shop-status', role: 'status' });
  view.append(status);
  if (!info.folder || !info.reachable) return queueSetup(view, info);

  const newBtn = el('button', { className: 'run', textContent: 'New job' });
  newBtn.onclick = () => newJobForm(view);
  const scanBtn = el('button', { className: 'ghost', textContent: 'Scan a label' });
  const scanBox = el('div');
  scanBtn.onclick = () => startScanner(scanBox);
  const find = el('input', { type: 'search', className: 'text short', placeholder: 'Job number' });
  const openBtn = el('button', { className: 'ghost', textContent: 'Open' });
  const doFind = () => openJobRef(find.value, scanBox);
  openBtn.onclick = doFind;
  find.onkeydown = (e) => e.key === 'Enter' && doFind();
  const csv = el('button', { className: 'ghost', textContent: 'Export (CSV)' });
  csv.onclick = async () => {
    try {
      const r = await api.shopExportCsv(shopUi.filter);
      shopStatus(r ? `${r.count} job${r.count === 1 ? '' : 's'} saved to ${r.file}` : 'Not saved.');
    } catch (err) {
      shopStatus(errText(err));
    }
  };
  view.append(el('div', { className: 'toolbar' }, newBtn, scanBtn, find, openBtn, csv), scanBox);

  // Search and filter
  const f = shopUi.filter;
  const st = el('select', { className: 'text short' }, el('option', { value: 'open', textContent: 'Open jobs' }), el('option', { value: 'all', textContent: 'All jobs' }), ...SHOP_STATUS.map(([v, t]) => el('option', { value: v, textContent: t })));
  st.value = f.status;
  const text = el('input', { type: 'search', className: 'text', placeholder: 'Customer, phone, computer or problem', value: f.text });
  const from = el('input', { type: 'date', className: 'text short', value: f.from, title: 'Checked in from' });
  const to = el('input', { type: 'date', className: 'text short', value: f.to, title: 'Checked in up to' });
  const listBox = el('div');
  const draw = async () => {
    Object.assign(f, { status: st.value, text: text.value, from: from.value, to: to.value });
    let r;
    try {
      r = await api.shopList(f);
    } catch (err) {
      listBox.replaceChildren(el('p', { className: 'lead', textContent: errText(err) }));
      return;
    }
    if (!listBox.isConnected) return;
    listBox.replaceChildren(...r.problems.map((p) => el('div', { className: 'notice' }, el('span', { textContent: p }))));
    if (!r.jobs.length) return listBox.append(el('div', { className: 'placeholder', textContent: r.total ? 'No job matches the search.' : 'No jobs yet. Click New job when a customer brings a computer in.' }));
    const t = el('table', { className: 'shop-list' });
    t.append(el('tr', {}, ...['Job', 'Customer', 'Computer', 'Status', 'Checked in', 'Time', 'Technician', ''].map((h) => el('th', { textContent: h }))));
    for (const j of r.jobs) {
      const open = el('button', { className: 'ghost', textContent: 'Open' });
      open.onclick = () => showShopJob(j.id);
      t.append(el('tr', {},
        el('td', { className: 'nowrap' }, el('strong', { textContent: String(j.number) })),
        el('td', {}, el('strong', { textContent: j.customer.name }), el('br'), el('small', { textContent: [j.customer.phone, j.customer.email].filter(Boolean).join(', ') })),
        el('td', { textContent: [j.computer.description, [j.computer.maker, j.computer.model].filter(Boolean).join(' ')].filter(Boolean).join(': ') }),
        el('td', {}, el('span', { className: `job-status s-${j.status}`, textContent: statusName(j.status) })),
        el('td', { className: 'nowrap dim', textContent: new Date(j.created).toLocaleDateString() }),
        el('td', { className: 'nowrap', textContent: j.time.length ? fmtDur(timeSpent(j)) : '' }),
        el('td', { textContent: j.technician }),
        el('td', { className: 'act' }, open)));
    }
    listBox.append(el('p', { className: 'dim', textContent: `${r.jobs.length} of ${r.total} job${r.total === 1 ? '' : 's'}.` }), t);
  };
  st.onchange = draw;
  from.onchange = draw;
  to.onchange = draw;
  let timer = null;
  text.oninput = () => {
    clearTimeout(timer);
    timer = setTimeout(draw, 250);
  };
  view.append(el('div', { className: 'toolbar' }, st, text, from, el('span', { className: 'dim', textContent: 'to' }), to), listBox);
  draw();

  // Settings
  const name = el('input', { type: 'text', className: 'text short', placeholder: 'Your name', value: info.technician });
  const saveName = el('button', { className: 'ghost', textContent: 'Save' });
  saveName.onclick = () => api.shopSetTech(name.value).then(() => shopStatus('Saved.')).catch((err) => shopStatus(errText(err)));
  const fee = el('input', { type: 'text', className: 'text', placeholder: 'For example: $49, taken off the repair price', value: info.shared.fee });
  const size = el('select', { className: 'text short' }, el('option', { value: 'small', textContent: 'Label printer, 62 x 29 mm' }), el('option', { value: 'address', textContent: 'Address label, 3.5 x 1.1 in' }), el('option', { value: 'sheet', textContent: 'Plain paper (cut out)' }));
  size.value = info.shared.labelSize;
  const saveShared = el('button', { className: 'ghost', textContent: 'Save for every computer' });
  saveShared.onclick = () => api.shopSetShared({ fee: fee.value, labelSize: size.value }).then(() => shopStatus('Saved in the shared folder.')).catch((err) => shopStatus(errText(err)));
  const change = el('button', { className: 'ghost', textContent: 'Choose another folder' });
  change.onclick = () => api.shopPickFolder().then((r) => r && show('queue')).catch((err) => shopStatus(errText(err)));
  const disc = twoStep('Disconnect this computer', 'This computer forgets the shared folder. The jobs stay in the folder for the other computers. Do this on a customer\'s computer before it goes home.', async () => {
    await api.shopDisconnect();
    show('queue');
  });
  view.append(el('details', { className: 'shop-settings' }, el('summary', { textContent: 'Settings' }),
    el('p', { className: 'dim', textContent: `Shared folder: ${info.root}` }),
    el('div', { className: 'toolbar' }, el('label', { className: 'field inline' }, el('span', { textContent: 'Technician at this computer' }), name), saveName),
    el('div', { className: 'toolbar' }, el('label', { className: 'field inline' }, el('span', { textContent: 'Diagnostic fee on the intake form' }), fee), el('label', { className: 'field inline' }, el('span', { textContent: 'Labels' }), size), saveShared),
    el('p', { className: 'dim', textContent: info.shop.name ? `Forms and labels are headed: ${[info.shop.name, info.shop.phone, info.shop.email].filter(Boolean).join(', ')} (Get help, Technician contact on this computer).` : 'No shop name is set on this computer, so forms have no heading. Fill in Get help, Technician contact.' }),
    el('div', { className: 'toolbar' }, change, disc)));
  syncButtons();
}

function queueSetup(view, info) {
  const name = el('input', { type: 'text', className: 'text short', placeholder: 'Your name', value: info.technician });
  const pick = el('button', { className: 'run', textContent: info.folder ? 'Choose the folder again' : 'Choose the shared folder' });
  pick.onclick = async () => {
    try {
      if (name.value.trim()) await api.shopSetTech(name.value);
      if (await api.shopPickFolder()) show('queue');
    } catch (err) {
      shopStatus(errText(err));
    }
  };
  if (info.folder && !info.reachable) view.append(el('div', { className: 'notice' }, el('span', { textContent: `The shared folder ${info.folder} cannot be reached. Check the network connection or that the sync program is running, then open this screen again.` })));
  view.append(
    el('h2', { textContent: 'Set up the shared folder' }),
    el('p', { className: 'lead', textContent: 'Pick a folder every computer in the shop can reach: a shared network folder (a NAS or a Windows share), or a folder kept in step by OneDrive, Dropbox or Google Drive. MendKit keeps one small file per job there, in a "MendKit Jobs" folder, and never asks for the folder\'s password.' }),
    el('div', { className: 'notice info' }, el('span', { textContent: 'Jobs hold customers\' names and contact details. Use a folder only the shop\'s own computers can reach, and disconnect a customer\'s computer from it before it goes home (Settings, Disconnect this computer).' })),
    el('div', { className: 'toolbar' }, el('label', { className: 'field inline' }, el('span', { textContent: 'Technician at this computer' }), name), pick),
  );
  syncButtons();
}

// ---------- Finding a job: typed number or scanned label ----------

async function openJobRef(text, box) {
  if (!String(text || '').trim()) return;
  let list;
  try {
    list = await api.shopFind(text);
  } catch (err) {
    return shopStatus(errText(err));
  }
  if (!list.length) return shopStatus(`No job matches "${text}". Type the number on the label, or scan it.`);
  if (list.length === 1) return showShopJob(list[0].id);
  box.replaceChildren(el('p', { className: 'lead', textContent: `${list.length} jobs have this number. Choose one:` }), ...list.map((j) => {
    const b = el('button', { className: 'ghost', textContent: `${j.number}: ${j.customer.name}, ${new Date(j.created).toLocaleDateString()}` });
    b.onclick = () => showShopJob(j.id);
    return b;
  }));
}

/** Reads the label's QR code with the camera. jsQR finds and decodes it in each picture. */
async function startScanner(box) {
  stopScan();
  const video = el('video', { className: 'scan-video', autoplay: true, muted: true });
  video.setAttribute('playsinline', '');
  const msg = el('p', { className: 'lead', textContent: 'Hold the label in front of the camera, about a hand\'s width away.' });
  const stopB = el('button', { className: 'ghost', textContent: 'Stop scanning' });
  box.replaceChildren(el('div', { className: 'scan-box' }, video, el('div', {}, msg, stopB)));
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false });
  } catch (err) {
    msg.textContent = `The camera could not be opened (${err.name || err}). Check it is not in use by another program and that MendKit may use it (Permissions), or type the job number instead.`;
    return;
  }
  video.srcObject = stream;
  const canvas = document.createElement('canvas');
  const ctx2 = canvas.getContext('2d', { willReadFrequently: true });
  let done = false;
  const stop = () => {
    done = true;
    stream.getTracks().forEach((t) => t.stop());
    clearInterval(loop);
  };
  shopUi.scan = stop;
  stopB.onclick = () => {
    stopScan();
    box.replaceChildren();
  };
  const loop = setInterval(() => {
    if (done || !box.isConnected) return stopScan();
    if (video.readyState < 2) return;
    const w = Math.min(800, video.videoWidth);
    const h = Math.round((video.videoHeight / video.videoWidth) * w) || 0;
    if (!w || !h) return;
    canvas.width = w;
    canvas.height = h;
    ctx2.drawImage(video, 0, 0, w, h);
    const code = jsQR(ctx2.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' });
    if (!code) return;
    const m = /^mendkit-job:([0-9a-f-]{36})$/i.exec(code.data.trim());
    if (!m) return (msg.textContent = 'That code is not a MendKit job label.');
    stopScan();
    box.replaceChildren();
    showShopJob(m[1].toLowerCase());
  }, 250);
}

// ---------- New job ----------

function newJobForm(view) {
  const input = (label, opts = {}) => {
    const i = opts.area ? el('textarea', { className: 'text', rows: 3 }) : el('input', { className: 'text', type: opts.type || 'text' });
    return [el('label', { className: 'field' }, el('span', { textContent: label }), i), i];
  };
  const [nameRow, name] = input('Customer name');
  const [phoneRow, phone] = input('Phone', { type: 'tel' });
  const [mailRow, mail] = input('Email', { type: 'email' });
  const [devRow, dev] = input('Computer (make, model, colour)');
  const [probRow, prob] = input('What is wrong, in their words', { area: true });
  const [accRow, acc] = input('Left with it (charger, bag, mouse)');
  const [condRow, cond] = input('Condition (scratches, cracks, missing keys)', { area: true });
  const create = el('button', { className: 'big run', textContent: 'Check in' });
  const cancel = el('button', { className: 'ghost', textContent: 'Cancel' });
  cancel.onclick = () => show('queue');
  view.replaceChildren(el('h1', { textContent: 'New job' }), el('p', { className: 'lead', textContent: 'The next job number is given when you check in. Then print the intake form for the customer to read and sign, and the label for the computer.' }),
    el('div', { className: 'notice info' }, el('span', { textContent: 'Do not type the customer\'s password anywhere in MendKit. If you need it, the customer writes it by hand on the printed intake form.' })),
    el('p', { className: 'lead mig-status shop-status', role: 'status' }),
    el('div', { className: 'form' }, nameRow, phoneRow, mailRow, devRow, probRow, accRow, condRow, el('div', { className: 'result-foot' }, create, cancel)));
  name.focus();
  create.onclick = async () => {
    try {
      const j = await api.shopCreate({ customer: { name: name.value, phone: phone.value, email: mail.value }, computer: { description: dev.value }, problem: prob.value, accessories: acc.value, condition: cond.value });
      await showShopJob(j.id);
      shopStatus(`Checked in as job ${j.number}. Print the intake form and the label below.`);
    } catch (err) {
      shopStatus(errText(err));
    }
  };
}

// ---------- One job ----------

async function showShopJob(id) {
  stopScan();
  if (state.screen !== 'queue') show('queue');
  const view = $('#view');
  let job;
  let info;
  try {
    [job, info] = await Promise.all([api.shopGet(id), api.shopInfo()]);
  } catch (err) {
    return shopStatus(errText(err));
  }
  shopUi.info = info;
  shopUi.cur = { base: job };
  paintShopJob(view);
}

/** Saves a change made to a copy of the job. Edits made elsewhere meanwhile are merged; a field both changed is asked about. */
async function shopSave(change, resolve) {
  const base = shopUi.cur.base;
  const mine = JSON.parse(JSON.stringify(base));
  change(mine);
  let r;
  try {
    r = await api.shopSave(base, mine, resolve);
  } catch (err) {
    shopStatus(errText(err));
    return false;
  }
  if (r.conflicts.length) {
    showConflicts(r, base, mine);
    return false;
  }
  shopUi.cur.base = r.job;
  paintShopJob($('#view'));
  shopStatus(r.merged ? `Saved. ${r.job.updatedBy} had changed this job meanwhile: both sets of changes are kept.` : 'Saved.');
  return true;
}

/**
 * Someone else changed the same fields at the same time. The technician picks per field; the choice goes back
 * with the version this computer started from, so the main process merges again and keeps everyone's notes.
 */
function showConflicts(r, base, mine) {
  const box = document.querySelector('#view .shop-conflicts') || el('div', { className: 'shop-conflicts' });
  const pick = {};
  const show2 = (v) => (v === null || v === undefined || v === '' ? '(empty)' : typeof v === 'object' ? (v.description || v.model || v.at || JSON.stringify(v)).toString().slice(0, 120) : String(v).slice(0, 300));
  const rows = r.conflicts.map((c) => {
    const a = el('input', { type: 'radio', name: `c-${c.field}`, checked: true });
    const b = el('input', { type: 'radio', name: `c-${c.field}` });
    pick[c.field] = () => (a.checked ? 'mine' : 'theirs');
    return el('div', { className: 'card' }, el('strong', { textContent: c.label }), el('label', { className: 'check' }, a, ` Yours: ${show2(c.mine)}`), el('label', { className: 'check' }, b, ` Saved by ${c.theirsBy} at ${new Date(c.theirsAt).toLocaleTimeString()}: ${show2(c.theirs)}`));
  });
  const go = el('button', { className: 'run', textContent: 'Save with these choices' });
  go.onclick = async () => {
    const resolve = Object.fromEntries(Object.entries(pick).map(([k, f]) => [k, f()]));
    let res;
    try {
      res = await api.shopSave(base, mine, resolve);
    } catch (err) {
      return shopStatus(errText(err));
    }
    if (res.conflicts.length) return showConflicts(res, base, mine);
    box.remove();
    shopUi.cur.base = res.job;
    paintShopJob($('#view'));
    shopStatus('Saved, with your choices and everyone\'s notes, time and parts.');
  };
  box.replaceChildren(el('div', { className: 'notice' }, el('span', {}, el('strong', { textContent: 'Someone else changed this job at the same time. ' }), 'Their notes, time and parts are kept with yours. For the fields below you both changed, choose which to keep.')), ...rows, el('div', { className: 'toolbar' }, go));
  const view = $('#view');
  if (!box.isConnected) view.prepend(box);
  view.scrollTop = 0;
}

function paintShopJob(view) {
  const j = shopUi.cur.base;
  const info = shopUi.info;
  const who = info.who;
  view.replaceChildren();
  view.scrollTop = 0;
  const back = el('button', { className: 'ghost', textContent: 'Back to the queue' });
  back.onclick = () => show('queue');
  const reload = el('button', { className: 'ghost', textContent: 'Reload' });
  reload.onclick = () => showShopJob(j.id);
  view.append(el('h1', { textContent: `Job ${j.number}: ${j.customer.name}` }), el('p', { className: 'lead', textContent: `Checked in ${new Date(j.created).toLocaleString()}${j.technician ? ` by ${j.technician}` : ''}. Last saved ${new Date(j.updated).toLocaleString()} on ${j.updatedBy}.` }), el('div', { className: 'toolbar' }, back, reload), el('p', { className: 'lead mig-status shop-status', role: 'status' }));

  // Status and timer
  const st = el('select', { className: 'text short' }, ...SHOP_STATUS.map(([v, t]) => el('option', { value: v, textContent: t })));
  st.value = j.status;
  st.onchange = () => shopSave((m) => (m.status = st.value));
  const open = j.time.find((t) => !t.stop && t.by === who);
  const timerBtn = el('button', { className: open ? 'run danger' : 'run', textContent: open ? `Stop the timer (started ${new Date(open.start).toLocaleTimeString()})` : 'Start the timer' });
  timerBtn.onclick = () => shopSave((m) => {
    const now = new Date().toISOString();
    const t = m.time.find((x) => !x.stop && x.by === who);
    if (t) Object.assign(t, { stop: now, edited: now });
    else m.time.push({ id: uid(), start: now, stop: null, by: who, edited: now });
  });
  const others = j.time.filter((t) => !t.stop && t.by !== who);
  view.append(el('div', { className: 'toolbar' }, el('label', { className: 'field inline' }, el('span', { textContent: 'Status' }), st), timerBtn, el('span', { className: 'dim', textContent: `Time on this job: ${fmtDur(timeSpent(j))}${others.length ? `. Timer running for ${others.map((t) => t.by).join(', ')}` : ''}.` })));

  // Details
  const field = (label, value, area) => {
    const i = area ? el('textarea', { className: 'text', rows: 2, value }) : el('input', { className: 'text', type: 'text', value });
    return [el('label', { className: 'field' }, el('span', { textContent: label }), i), i];
  };
  const [r1, name] = field('Customer name', j.customer.name);
  const [r2, phone] = field('Phone', j.customer.phone);
  const [r3, mail] = field('Email', j.customer.email);
  const [r4, dev] = field('Computer', j.computer.description);
  const [r5, prob] = field('Problem reported', j.problem, true);
  const [r6, acc] = field('Left with it', j.accessories);
  const [r7, cond] = field('Condition', j.condition, true);
  const [r8, tech] = field('Technician', j.technician);
  const saveDetails = el('button', { className: 'ghost', textContent: 'Save details' });
  saveDetails.onclick = () => shopSave((m) => {
    m.customer = { name: name.value, phone: phone.value, email: mail.value };
    m.computer.description = dev.value;
    Object.assign(m, { problem: prob.value, accessories: acc.value, condition: cond.value, technician: tech.value });
  });
  view.append(el('details', { open: false }, el('summary', { textContent: 'Customer and computer' }), el('div', { className: 'form' }, r1, r2, r3, r4, r5, r6, r7, r8, el('div', { className: 'toolbar' }, saveDetails))));
  if (j.problem) view.append(el('p', { className: 'lead', textContent: `Reported: ${j.problem}` }));

  // Paperwork
  view.append(el('h2', { textContent: 'Intake form and label' }));
  const out = (what, how, label, cls) => {
    const b = el('button', { className: cls || 'ghost', textContent: label });
    b.onclick = () => api.shopPrint(j.id, what, how).then((r) => shopStatus(how === 'print' ? (r ? 'Sent to the printer.' : 'Printing was cancelled.') : r ? `Saved to ${r}` : 'Not saved.')).catch((err) => shopStatus(errText(err)));
    return b;
  };
  view.append(el('p', { className: 'dim', textContent: 'The intake form has the customer\'s details, what is wrong, what they left, its condition, a line for them to write a password by hand if you need it, the consent boxes and signature lines. The label carries the job number, name, date and a QR code: scan it with Scan a label, or type the number, to open the job.' }), el('div', { className: 'toolbar' }, out('intake', 'print', 'Print the intake form', 'run'), out('intake', 'pdf', 'Intake form (PDF)'), out('label', 'print', 'Print the label'), out('label', 'pdf', 'Label (PDF)')));

  // The computer
  view.append(el('h2', { textContent: 'The computer' }));
  // Linked here: the same computer (its own key) and its check-in is in this MendKit, which on a USB stick also
  // holds other customers' check-ins.
  const here = !!j.computer.checkinId && j.computer.computerId === info.computer && info.checkins.includes(j.computer.checkinId);
  const c = j.computer;
  const facts = [c.maker || c.model ? `${[c.maker, c.model].filter(Boolean).join(' ')}` : '', c.serial ? `serial ${c.serial}` : '', c.os, c.cpu, c.memory].filter(Boolean).join(', ');
  if (here) {
    const openJob = el('button', { className: 'run', textContent: 'Open the check-in on this computer' });
    openJob.onclick = () => {
      show('checkin');
      showJob(c.checkinId);
    };
    const sync = el('button', { className: 'ghost', textContent: 'Send the snapshot and hand-back results to this job' });
    sync.onclick = () => api.shopSyncResults(j.id).then((r) => {
      shopUi.cur.base = r.job;
      paintShopJob($('#view'));
      shopStatus('The job now shows this computer\'s snapshot and hand-back checks.');
    }).catch((err) => shopStatus(errText(err)));
    const rep = el('button', { className: 'ghost', textContent: 'Save the job report (PDF)' });
    rep.onclick = () => run(async () => {
      const f = await api.jobReport(c.checkinId, 'pdf');
      if (!f) return shopStatus('Report not saved.');
      const r = await api.shopSyncResults(j.id, true);
      shopUi.cur.base = r.job;
      paintShopJob($('#view'));
      shopStatus(`Report saved to ${f}`);
    });
    view.append(el('p', { className: 'lead', textContent: `This job is linked to this computer${facts ? ` (${facts})` : ''}. Its check-in holds the snapshot, the hand-back checks and the job report.` }), el('div', { className: 'toolbar' }, openJob, sync, rep));
  } else {
    const attach = el('button', { className: 'run', textContent: c.checkinId ? 'Start work on this computer instead' : 'Start work on this computer' });
    const doAttach = () => run(async () => {
      shopStatus('Linking the job to this computer and measuring its speed (about 10 seconds)...');
      const r = await api.shopAttach(j.id);
      if (r.conflicts && r.conflicts.length) return shopStatus('Someone saved this job at the same moment. Click Start work on this computer again.');
      shopUi.info = await api.shopInfo();
      shopUi.cur.base = r.job;
      paintShopJob($('#view'));
      shopStatus('Linked. Open the check-in on this computer and take the snapshot before you change anything.');
    });
    attach.onclick = () => (c.checkinId ? confirmFirst(attach, { title: 'Link this job to this computer instead?', lines: [`It is linked to ${c.hostname || 'another computer'}${facts ? ` (${facts})` : ''}. Its check-in there is kept; the job will point to a new check-in on this computer.`], yes: 'Link it here', danger: false }, doAttach) : doAttach());
    view.append(el('p', { className: 'lead', textContent: c.checkinId ? `Linked to ${c.hostname || 'another computer'}${facts ? ` (${facts})` : ''} on ${new Date(c.linkedAt).toLocaleString()}.` : 'Not linked to a computer yet. On the customer\'s computer, open this job (scan the label) and click Start work on this computer: MendKit checks it in there, records its model and serial number, and the snapshot, hand-back checks and job report all belong to this job.' }), el('div', { className: 'toolbar' }, attach));
  }
  const l = j.links;
  const linkLines = [l.snapshotAt ? `Snapshot at check-in: ${new Date(l.snapshotAt).toLocaleString()}.` : '', l.handback ? `Hand-back checks ${new Date(l.handback.at).toLocaleString()}: ${l.handback.problems} problem${l.handback.problems === 1 ? '' : 's'}, ${l.handback.attention} to check.` : '', l.reportAt ? `Job report made ${new Date(l.reportAt).toLocaleString()}.` : ''].filter(Boolean);
  if (linkLines.length) view.append(el('ul', { className: 'found' }, ...linkLines.map((t) => el('li', { textContent: t })), ...(l.handback ? l.handback.lines.map((t) => el('li', { className: 'dim', textContent: t })) : [])));
  if (here) {
    const hb = el('div');
    view.append(hb);
    healthHandbackCard(hb, j.number);
  }

  // Notes
  view.append(el('h2', { textContent: 'Notes' }));
  const note = el('textarea', { className: 'text wide', rows: 2, placeholder: 'What you found, did, or told the customer' });
  const addNote = el('button', { className: 'ghost', textContent: 'Add note' });
  addNote.onclick = () => note.value.trim() && shopSave((m) => m.notes.push({ id: uid(), at: new Date().toISOString(), by: who, text: note.value.trim() }));
  const notes = [...j.notes].reverse().map((n) => el('div', { className: 'shop-note' }, el('small', { className: 'dim', textContent: `${new Date(n.at).toLocaleString()}, ${n.by}` }), el('p', { textContent: n.text })));
  view.append(el('div', { className: 'toolbar' }, note, addNote), ...notes);

  // Parts
  view.append(el('h2', { textContent: 'Parts used' }));
  const ptext = el('input', { type: 'text', className: 'text', placeholder: 'Part, for example "Samsung 870 EVO 500 GB SSD"' });
  const pprice = el('input', { type: 'text', className: 'text tiny', placeholder: 'Price' });
  const addPart = el('button', { className: 'ghost', textContent: 'Add part' });
  addPart.onclick = () => {
    if (!ptext.value.trim()) return;
    const price = pprice.value.trim() ? parseMoney(pprice.value) : null;
    if (pprice.value.trim() && price === null) return shopStatus('Type the price as a number, for example 59.99.');
    const now = new Date().toISOString();
    shopSave((m) => m.parts.push({ id: uid(), at: now, by: who, text: ptext.value.trim(), price, edited: now }));
  };
  view.append(el('div', { className: 'toolbar' }, ptext, pprice, addPart));
  if (j.parts.length) {
    const t = el('table');
    for (const p of j.parts) {
      const del = twoStep('Remove', `Removes "${p.text}" from this job's parts list.`, () => shopSave((m) => (m.parts = m.parts.filter((x) => x.id !== p.id))));
      t.append(el('tr', {}, el('td', { textContent: p.text }), el('td', { className: 'nowrap', textContent: money(p.price) }), el('td', { className: 'dim', textContent: p.by }), el('td', { className: 'act' }, del)));
    }
    const total = j.parts.reduce((s, p) => s + (p.price || 0), 0);
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: 'Total' })), el('td', {}, el('strong', { textContent: money(total) })), el('td'), el('td')));
    view.append(t);
  }

  if (j.history.length) view.append(el('details', {}, el('summary', { textContent: `History (${j.history.length})` }), el('ul', { className: 'found' }, ...j.history.map((h) => el('li', { textContent: `${new Date(h.at).toLocaleString()}, ${h.by}: ${h.text}` })))));
  syncButtons();
}

// The check-in's job screen shows the shop job it belongs to, and the hand-back extras.
JOB_EXTRAS.push(async (view, checkinId) => {
  const box = el('div');
  view.append(box);
  let info;
  try {
    info = await api.shopInfo();
  } catch {
    return;
  }
  let job = null;
  if (info.folder && info.reachable && state.mode === 'technician') {
    try {
      job = (await api.shopList({ status: 'all' })).jobs.find((x) => x.computer.checkinId === checkinId && x.computer.computerId === info.computer) || null;
    } catch {
      /* the folder is not reachable now */
    }
  }
  if (!box.isConnected) return;
  if (job) {
    const openQ = el('button', { className: 'ghost', textContent: 'Open the shop job' });
    openQ.onclick = () => {
      show('queue');
      showShopJob(job.id);
    };
    const sync = el('button', { className: 'ghost', textContent: 'Send the results to the shop job' });
    sync.onclick = () => api.shopSyncResults(job.id).then(() => jobStatus(`Shop job ${job.number} updated.`)).catch((err) => jobStatus(errText(err)));
    box.append(el('h2', { textContent: `Shop job ${job.number}` }), el('p', { className: 'lead', textContent: `${statusName(job.status)}. ${job.time.length ? `${fmtDur(timeSpent(job))} logged. ` : ''}The snapshot and hand-back checks here can be sent to the job in the queue.` }), el('div', { className: 'toolbar' }, openQ, sync));
  }
  box.append(el('h2', { textContent: 'Before it goes home' }));
  if (info.folder) {
    const disc = twoStep('Disconnect from the job queue', 'This computer forgets the shop\'s shared folder. The jobs stay there for the shop\'s computers.', async () => {
      await api.shopDisconnect();
      showJob(checkinId);
    });
    box.append(el('div', { className: 'notice' }, el('span', { textContent: 'This computer is connected to the shop\'s job queue. If it is the customer\'s computer, disconnect it before hand-back, so it keeps no path to other customers\' jobs.' }), disc));
  }
  const hb = el('div');
  box.append(hb);
  healthHandbackCard(hb, job ? job.number : null);
});
