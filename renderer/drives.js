'use strict';
// Drives and USB kits: Recover deleted files, Image a failing drive (and the warning before heavy jobs on a
// failing drive), the SSD upgrade assistant, the MendKit Rescue USB (and rescue mode), and the Windows install
// USB kit. Loaded after app.js and uses its helpers (el, macFrame, run, showResults, confirmFirst, ...).

const dsize = (b) => (b >= 1e12 ? `${(b / 1e12).toFixed(1)} TB` : b >= 1e9 ? `${Math.round(b / 1e9)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`);
const dnote = (text, cls = '') => el('div', { className: `notice ${cls}`.trim() }, el('span', { textContent: text }));
const dbutton = (text, fn, cls = 'ghost') => {
  const b = el('button', { className: cls, textContent: text });
  b.onclick = () => Promise.resolve(fn(b)).catch((err) => migSafeStatus(errText(err)));
  return b;
};
const dlist = (checks) => {
  const list = el('div', { className: 'results' });
  for (const c of checks) list.append(el('div', { className: `result ${c.level}` }, el('div', { className: `icon ${c.level}`, textContent: ICONS[c.level] }), el('div', {}, el('p', { textContent: c.text }))));
  return list;
};
const erasebox = () => el('input', { type: 'text', className: 'text confirm', placeholder: 'Type ERASE to confirm' });

// ---------- Failing drive: image first ----------

/**
 * Called by run() in app.js when a job was refused because its drive is failing. Shows the choice: image the
 * drive first, or carry on (asked again under the button). Returns true when it handled the error.
 */
function onFailingDrive(err, start, cancel) {
  const msg = String((err && err.message) || err);
  const at = msg.indexOf('MENDKIT-FAILING-DRIVE');
  if (at < 0) return false;
  let info = null;
  try {
    const rest = msg.slice(at + 'MENDKIT-FAILING-DRIVE'.length).trim();
    info = JSON.parse(rest.slice(0, rest.indexOf('} ') + 1));
  } catch {
    info = null;
  }
  const words = msg.slice(msg.indexOf('} ', at) + 2);
  $('#runStatus').textContent = info ? `Not started: ${info.name} is failing.` : 'Not started: the drive is failing.';
  const view = $('#view');
  const image = dbutton('Image this drive first', () => showImaging(info && info.id), 'run');
  const anyway = el('button', { className: 'ghost', textContent: 'Carry on anyway' });
  anyway.onclick = () => confirmFirst(anyway, { title: `Run ${info ? info.job : 'it'} on a failing drive?`, lines: ['The drive may not survive it, and what can still be read could be lost. Only carry on if the data is already safe (backed up or imaged), or does not matter.'], yes: 'Yes, carry on' }, async () => {
    await api.drivesFailingAck(info ? info.id : '', true);
    run(start, cancel);
  });
  const box = el('div', { className: 'notice failing-drive' }, el('span', {}, el('strong', { textContent: 'This drive is failing' }), el('p', { textContent: words })), image, anyway);
  view.querySelectorAll('.failing-drive').forEach((n) => n.remove());
  view.prepend(box);
  view.scrollTop = 0;
  return true;
}

/** On the Dashboard: a failing drive, said first, with the way out. */
function drivesDashboardNotice(view) {
  const slot = el('div');
  view.querySelector('h1') ? view.querySelector('h1').after(slot) : view.prepend(slot);
  api.drivesHealth().then((h) => {
    const bad = (h.list || []).filter((d) => d.failing);
    if (!bad.length || !slot.isConnected) return;
    for (const d of bad) slot.append(el('div', { className: 'notice failing-drive' }, el('span', {}, el('strong', { textContent: `${d.name} is failing` }), el('p', { textContent: `${d.reasons.join(' ')} Copy it to an image before any repair, disk check, scan or backup; MendKit asks first before any of those on this drive.` })), dbutton('Image it first', () => showImaging(d.id), 'run')));
  }).catch(() => {});
}

async function showImaging(preselect) {
  const f = macFrame('Image a failing drive', 'Copies every part of a failing drive that can still be read to an image on another drive, easy parts first, with GNU ddrescue. A map file records what has been read, so it can stop and carry on. Then files are recovered from the image, never from the failing drive again.');
  f.bar.append(f.back);
  f.status.textContent = 'Reading the drives and their health...';
  let r;
  try {
    r = await api.image2Info();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  f.status.textContent = '';
  const readMap = dbutton('Read a map file', async () => {
    const m = await api.image2Readout();
    if (m) f.holder.append(dnote(`${m.file}: ${m.words.text}`, m.words.level === 'good' ? 'good' : ''));
  });
  const openImg = dbutton('Open an image read-only', async () => {
    const o = await api.image2Open();
    if (!o) return;
    const copy = dbutton('Copy files from it', () => {
      mig.role = 'olddrive';
      show('migrate');
    });
    f.holder.append(dnote(`${o.note}${o.dirs.length ? ` ${o.dirs.join(', ')}` : ''}`, 'info'), el('div', { className: 'toolbar' }, copy, dbutton('Close the image', () => run(async () => { const s = await api.image2Close(); if (s) showResults(s); }))));
  });
  const search = dbutton('Search an image for deleted files', () => showRecover('image'));
  if (!r.supported) {
    f.holder.append(dnote(r.why, 'info'), el('div', { className: 'toolbar' }, dbutton('Make the MendKit Rescue USB', () => showRescueUsb(), 'run'), readMap, search));
    return syncButtons();
  }
  if (!r.ddrescue) {
    f.holder.append(el('div', { className: 'notice info' }, el('span', { textContent: 'GNU ddrescue is not installed. It is free and open source; install it from Tools (it is already on the MendKit Rescue USB).' }), dbutton('Install ddrescue', () => run(async () => {
      await api.toolsInstallMany(['ddrescue']);
      showImaging(preselect);
    }), 'big')));
  }
  if (!r.elevated && r.platform === 'linux') f.holder.append(dnote('MendKit asks for your password when the copy starts: reading a drive directly needs administrator rights.', 'info'));
  const pick = { source: preselect || '', dir: '', target: '', mode: 'file', fp: '' };
  f.holder.append(el('h2', { textContent: '1. The failing drive' }));
  const t = el('table');
  for (const d of r.disks) {
    const radio = el('input', { type: 'radio', name: 'imgSrc', value: d.id, checked: d.id === pick.source, disabled: d.system && !r.rescue });
    radio.onchange = () => {
      pick.source = d.id;
      refresh();
    };
    const tags = [d.failing ? el('span', { className: 'tag bad', textContent: 'failing' }) : d.warning ? el('span', { className: 'tag warn', textContent: 'needs watching' }) : '', d.system ? el('span', { className: 'tag', textContent: 'this system runs from it' }) : ''];
    t.append(el('tr', {}, el('td', { className: 'chk' }, radio), el('td', {}, el('strong', { textContent: d.line }), ...tags, d.reasons.length ? el('p', { className: 'dim', textContent: d.reasons.join(' ') }) : '', d.system && !r.rescue ? el('p', { className: 'dim', textContent: 'Image this one from the MendKit Rescue USB, so nothing writes to it while it is copied.' }) : '')));
  }
  f.holder.append(t);
  f.holder.append(el('h2', { textContent: '2. Where the copy goes' }));
  const fileRadio = el('input', { type: 'radio', name: 'imgTo', checked: true });
  const driveRadio = el('input', { type: 'radio', name: 'imgTo' });
  const where = el('span', { className: 'dim', textContent: 'No folder chosen' });
  const chooseDir = dbutton('Choose a folder on a different drive', async () => {
    const d = await api.image2PickFolder();
    if (!d) return;
    pick.dir = d.dir;
    where.textContent = `${d.dir} (${dsize(d.free)} free)`;
    refresh();
  });
  const targetSel = el('select', { className: 'text' });
  const confirm = erasebox();
  fileRadio.onchange = () => {
    pick.mode = 'file';
    refresh();
  };
  driveRadio.onchange = () => {
    pick.mode = 'drive';
    refresh();
  };
  targetSel.onchange = () => {
    pick.target = targetSel.value;
    refresh();
  };
  const driveBox = el('div', { hidden: true }, el('p', { className: 'lead note', textContent: 'Everything on the replacement drive is replaced by the copy. It must be at least as large as the failing drive. The drive this system runs from is never listed.' }), el('div', { className: 'toolbar' }, targetSel), el('div', { className: 'toolbar' }, confirm));
  f.holder.append(el('label', { className: 'check' }, fileRadio, ' To an image file on another drive (recommended)'), el('div', { className: 'toolbar' }, chooseDir, where), el('label', { className: 'check' }, driveRadio, ' Straight onto a replacement drive (erases it)'), driveBox);
  const planBox = el('div');
  const pass1 = el('button', { className: 'big run', textContent: 'Pass 1: copy the readable parts' });
  const pass2 = el('button', { className: 'run', textContent: 'Pass 2: go back for the hard parts' });
  f.holder.append(el('h2', { textContent: '3. Copy' }), planBox, el('div', { className: 'result-foot' }, pass1, pass2), el('p', { className: 'lead note', textContent: 'Pass 1 skips the slow, damaged areas so the good parts are safe first. Pass 2 goes back for what was skipped, retrying each bad area three times. Cancel stops either one; running it again carries on from the map.' }));
  f.holder.append(el('h2', { textContent: 'Afterwards' }), el('div', { className: 'toolbar' }, openImg, search, readMap));
  let plan = null;
  async function refresh() {
    driveBox.hidden = pick.mode !== 'drive';
    if (pick.mode === 'drive') {
      const src = r.disks.find((d) => d.id === pick.source);
      const options = r.disks.filter((d) => !d.system && d.id !== pick.source && (!src || d.size >= src.size));
      targetSel.replaceChildren(el('option', { value: '', textContent: options.length ? 'Choose the replacement drive' : 'No drive large enough is connected' }), ...options.map((d) => el('option', { value: d.id, textContent: d.line, selected: d.id === pick.target })));
    }
    planBox.replaceChildren();
    plan = null;
    if (!pick.source || (pick.mode === 'file' && !pick.dir) || (pick.mode === 'drive' && !pick.target)) return;
    try {
      plan = await api.image2Plan({ source: pick.source, dir: pick.mode === 'file' ? pick.dir : undefined, target: pick.mode === 'drive' ? pick.target : undefined });
    } catch (err) {
      planBox.append(dnote(errText(err)));
      return;
    }
    if (plan.problems.length) planBox.append(dlist(plan.problems.map((p) => ({ level: 'problem', text: p }))));
    else planBox.append(el('p', { className: 'dim', textContent: pick.mode === 'file' ? `Image: ${plan.image}. Map: ${plan.map}.` : `Map: ${plan.map}.` }));
    if (plan.resuming && plan.words) planBox.append(dnote(`An earlier copy of this drive is there. ${plan.words.text}`, plan.words.level === 'good' ? 'good' : 'info'));
  }
  const go = (pass) => {
    if (!pick.source) return migSafeStatus('Choose the failing drive.');
    if (!plan) return migSafeStatus(pick.mode === 'file' ? 'Choose a folder on a different drive.' : 'Choose the replacement drive.');
    if (plan.problems.length) return migSafeStatus(plan.problems[0]);
    const o = { source: pick.source, pass, dir: pick.mode === 'file' ? pick.dir : undefined, target: pick.mode === 'drive' ? pick.target : undefined };
    if (pick.mode === 'drive') {
      if (confirm.value.trim() !== 'ERASE') return migSafeStatus('Type ERASE in the box to confirm. Everything on the replacement drive will be replaced.');
      const d = r.disks.find((x) => x.id === pick.target);
      o.confirm = confirm.value.trim();
      o.fingerprint = d && d.fingerprint;
    }
    run(async () => showResults(await api.image2Run(o)));
  };
  pass1.onclick = () => go(1);
  pass2.onclick = () => go(2);
  refresh();
  syncButtons();
}

// ---------- Recover deleted files ----------

async function showRecover(start) {
  const f = macFrame('Recover deleted files', 'Start with the places a deleted file usually still is. If it is not there, search the drive itself, or a disk image of it.');
  f.bar.append(f.back);
  f.holder.append(dnote('Stop using the drive the files were on. Every file saved to it from now on (downloads, installs, even browsing) can overwrite what you want back. For a memory card or USB drive, take it out and keep it aside until you are ready to search it.'));
  f.status.textContent = 'Checking where deleted files might be...';
  let r;
  try {
    r = await api.recoverInfo();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  f.status.textContent = '';
  f.holder.append(el('h2', { textContent: 'Look here first' }));
  const t = el('table');
  for (const p of r.places) {
    const cell = el('td', { className: 'act' });
    if (p.open) cell.append(dbutton(p.open, () => api.recoverOpenPlace(p.id)));
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: p.name }), p.found ? el('span', { className: 'tag', textContent: p.found }) : '', el('br'), el('small', { textContent: p.detail })), cell));
  }
  f.holder.append(t);

  f.holder.append(el('h2', { textContent: 'Search the drive' }));
  const win = r.platform === 'win32';
  const tool = { id: win && r.winfr ? 'winfr' : 'photorec' };
  if (win) {
    f.holder.append(el('p', { className: 'dim', textContent: 'Two free tools. Windows File Recovery (by Microsoft) reads an NTFS drive\'s own file table first, so recently deleted files usually keep their names and folders; for memory cards, USB sticks and formatted drives it searches by content. PhotoRec (open source) searches by content everywhere, and reads disk images.' }));
    const wf = el('input', { type: 'radio', name: 'recTool', checked: tool.id === 'winfr', disabled: !r.winfr });
    const pr = el('input', { type: 'radio', name: 'recTool', checked: tool.id === 'photorec', disabled: !r.photorec });
    wf.onchange = () => (tool.id = 'winfr');
    pr.onchange = () => (tool.id = 'photorec');
    const row = el('div', { className: 'toolbar' }, el('label', { className: 'check' }, wf, ` Windows File Recovery${r.winfr ? '' : ' (not installed)'}`), el('label', { className: 'check' }, pr, ` PhotoRec${r.photorec ? '' : ' (not installed)'}`));
    if (!r.winfr) row.append(dbutton('Install Windows File Recovery', () => run(async () => { showResults(await api.recoverInstallWinfr()); })));
    if (!r.photorec) row.append(dbutton('Install PhotoRec', () => run(async () => { await api.toolsInstallMany(['testdisk']); showRecover(start); })));
    f.holder.append(row);
    if (!r.winfr && !r.photorec) f.holder.append(dnote('Install one of them on this computer, not on the drive you are recovering from if you can help it.', 'info'));
  } else {
    f.holder.append(el('p', { className: 'dim', textContent: 'PhotoRec (free and open source, part of TestDisk) reads the whole drive, finds the remains of deleted files and copies them to another drive. It never changes the drive being searched. File names and folders are usually lost: you get files such as f0012345.jpg, sorted into Photos, Documents, Videos and Music.' }));
    if (r.platform === 'darwin') f.holder.append(el('p', { className: 'dim', textContent: 'On a Mac this is for USB drives, memory cards and disk images. A Mac\'s built-in drive is encrypted and clears deleted space, so files deleted from it can only come back from Time Machine or iCloud.' }));
    if (!r.photorec) {
      f.holder.append(el('div', { className: 'notice info' }, el('span', { textContent: 'PhotoRec is not installed yet. Install it on this computer, not on the drive you are recovering from.' }), dbutton('Install PhotoRec', () => run(async () => { await api.toolsInstallMany(['testdisk']); showRecover(start); }), 'big')));
      return syncButtons();
    }
  }
  const picked = { volume: start === 'image' ? 'image' : '', image: '', dest: '' };
  const vt = el('table');
  const warnBox = el('div');
  const showWarn = (v) => warnBox.replaceChildren(...(v && v.warnings && v.warnings.length ? [el('div', { className: 'notice' }, el('span', {}, el('strong', { textContent: 'This writes to the drive you are recovering from' }), ...v.warnings.map((w) => el('p', { textContent: w }))))] : []));
  for (const v of r.volumes) {
    const radio = el('input', { type: 'radio', name: 'recVol', value: v.id });
    radio.onchange = () => {
      picked.volume = v.id;
      showWarn(v);
    };
    const name = `${v.label || v.device}${v.mount && win ? ` (${v.mount.slice(0, 2)})` : ''}`;
    const info = [fmtSize(v.size), v.fs, v.removable ? 'removable' : 'inside the computer'].filter(Boolean).join(', ');
    const notes = [];
    if (v.system) notes.push('This is the drive the system runs from. Search it only if the files were here, and save the results to a USB drive.');
    if (v.internalSsd) notes.push('An SSD inside the computer: deleted files are usually wiped within minutes, so the chance is low.');
    vt.append(el('tr', {}, el('td', { className: 'chk' }, radio), el('td', {}, el('strong', { textContent: name }), el('br'), el('small', { textContent: info }), ...notes.map((n) => el('p', { className: 'dim', textContent: n })))));
  }
  const imgRadio = el('input', { type: 'radio', name: 'recVol', value: 'image', checked: picked.volume === 'image' });
  const imgName = el('span', { className: 'dim', textContent: 'No image chosen' });
  imgRadio.onchange = () => {
    picked.volume = 'image';
    showWarn(null);
  };
  vt.append(el('tr', {}, el('td', { className: 'chk' }, imgRadio), el('td', {}, el('strong', { textContent: 'A disk image' }), el('br'), el('small', { textContent: 'An image made by Image a failing drive (or ddrescue). The failing drive is not touched again.' }), el('div', { className: 'toolbar' }, dbutton('Choose the image', async () => {
    const i = await api.recoverPickImage();
    if (!i) return;
    picked.image = i.path;
    picked.volume = 'image';
    imgRadio.checked = true;
    imgName.textContent = `${i.path} (${fmtSize(i.size)})`;
  }), imgName))));
  f.holder.append(el('h3', { textContent: '1. Where the files were' }), vt, warnBox);
  f.holder.append(el('h3', { textContent: '2. What to look for' }));
  const kinds = [['photos', 'Photos'], ['documents', 'Documents (PDF, Word, Excel, PowerPoint, Outlook)'], ['videos', 'Videos'], ['music', 'Music and recordings'], ['everything', 'Everything (slower, many more files)']];
  const boxes = kinds.map(([id, label]) => {
    const box = el('input', { type: 'checkbox', checked: id === 'photos' || id === 'documents' });
    f.holder.append(el('label', { className: 'check' }, box, ` ${label}`), el('br'));
    return { id, box };
  });
  const every = boxes.find((b) => b.id === 'everything').box;
  every.onchange = () => boxes.forEach((b) => b.id !== 'everything' && (b.box.disabled = every.checked));
  const whole = el('input', { type: 'checkbox' });
  f.holder.append(el('h3', { textContent: 'If the drive was formatted' }), el('label', { className: 'check' }, whole, ' The drive or card was formatted, or the computer says it needs formatting. Searches all of it, not only its free space (Windows File Recovery: extensive mode).'));
  f.holder.append(el('h3', { textContent: '3. Where to save what is found' }));
  const where = el('p', { className: 'dim', textContent: 'Choose a folder on a different drive, such as a USB drive with enough free space. MendKit refuses a folder on the drive being searched.' });
  f.holder.append(el('div', { className: 'toolbar' }, dbutton('Choose a folder', async () => {
    const d = await api.recoverPickDest();
    if (!d) return;
    picked.dest = d;
    where.textContent = d;
  })), where);
  const go = el('button', { className: 'big run', textContent: 'Start searching' });
  go.onclick = () => {
    if (!picked.volume) return migSafeStatus('Choose where the files were.');
    if (picked.volume === 'image' && !picked.image) return migSafeStatus('Choose the disk image.');
    if (!picked.dest) return migSafeStatus('Choose where to save what is found.');
    const groups = every.checked ? ['everything'] : boxes.filter((b) => b.box.checked && b.id !== 'everything').map((b) => b.id);
    if (!groups.length) return migSafeStatus('Tick at least one kind of file.');
    const useTool = picked.volume === 'image' ? 'photorec' : tool.id;
    run(async () => {
      const res = await api.recoverStart({ volume: picked.volume, image: picked.image, dest: picked.dest, groups, whole: whole.checked, tool: useTool });
      showResults(res.summary);
      const lost = res.tool === 'winfr' && res.mode === 'regular' ? 'Most kept their names and folders.' : 'File names and folders are usually lost with this kind of search: the files have new names such as f0012345.jpg. Open each folder and look through them.';
      $('#view').append(el('div', { className: 'notice good' }, el('span', { textContent: `${res.found} file${res.found === 1 ? '' : 's'} saved in ${res.folder}. ${lost} Some may be partly overwritten and will not open.` }), dbutton('Open the recovered files', () => api.recoverOpenPlace('folder'), '')));
    });
  };
  f.holder.append(el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: `A search takes from a few minutes for a memory card to several hours for a large drive. The panel at the bottom shows how many files have been found so far, and Cancel stops it; files found up to then are kept. If the drive is failing, MendKit stops first and offers to image it. ${win ? (r.elevated ? '' : 'Restart MendKit as administrator first: Windows only lets administrators read a drive directly.') : 'MendKit asks for your password, because reading a drive directly needs administrator rights.'}` }));
  syncButtons();
}

// ---------- SSD upgrade assistant ----------

async function showSsd() {
  const f = macFrame('SSD upgrade assistant', 'Moves this computer from its old drive to a new SSD. Checks both drives, chooses between cloning with Rescuezilla and a fresh install with MendKit\'s migration, walks you through it, and checks the result.');
  f.bar.append(dbutton('Check again', () => showSsd()), f.back);
  f.status.textContent = 'Reading the drives...';
  let r;
  try {
    r = await api.ssdScan();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  f.status.textContent = '';
  if (!r.source) {
    f.holder.append(dnote('MendKit could not tell which drive this system runs from.'));
    return;
  }
  f.holder.append(el('h2', { textContent: '1. The drives' }), el('p', {}, el('strong', { textContent: 'Old drive (this system runs from it): ' }), document.createTextNode(r.source.line)));
  const sel = el('select', { className: 'text' }, el('option', { value: '', textContent: r.candidates.length ? 'Choose the new SSD' : 'No other drive is connected' }), ...r.candidates.map((c) => el('option', { value: c.id, textContent: `${c.line}${c.empty ? ', empty' : ''}` })));
  const messy = el('input', { type: 'checkbox' });
  f.holder.append(el('div', { className: 'toolbar' }, el('span', { textContent: 'New drive:' }), sel), el('label', { className: 'check' }, messy, ' The old Windows is not worth keeping (slow, full of leftovers, or was infected): start fresh and bring the files across.'));
  const out = el('div');
  f.holder.append(el('div', { className: 'toolbar' }, dbutton('Check both drives', async () => {
    const p = await api.ssdPlan(sel.value || null, messy.checked);
    const steps = el('ol', { className: 'guide' }, ...p.steps.map((s) => el('li', { textContent: s })));
    const links = el('div', { className: 'toolbar' },
      dbutton('Drive encryption', () => showEncryption()),
      dbutton('Image a failing drive', () => showImaging()),
      dbutton('ISO Library (Rescuezilla)', () => showFiltered('isos', 'rescuezilla')),
      dbutton('Windows install USB', () => showWinUsb()),
      dbutton('Copy from an old drive', () => { mig.role = 'olddrive'; show('migrate'); }));
    if (r.platform === 'win32') links.append(dbutton('Disk Management', () => api.ssdOpen('disk-management')));
    out.replaceChildren(el('h2', { textContent: p.method === 'stop' ? p.headline : `2. ${p.headline}` }), dlist(p.checks), ...(p.steps.length ? [el('h2', { textContent: '3. Step by step' }), steps, links] : []));
  }, 'run')), out);
  f.holder.append(el('h2', { textContent: 'After the move' }), el('p', { className: 'dim', textContent: 'Start the computer from the new drive, open MendKit and run these checks: it started from the new drive, TRIM is on, the partitions are aligned, the recovery environment is set up, and BitLocker is back on if it was before. The results go into the job report.' }), el('div', { className: 'toolbar' }, dbutton('Check the new drive', () => run(async () => showResults(await api.ssdAfter())), 'run')));
  if (r.saved && r.saved.target) f.holder.append(el('p', { className: 'lead note', textContent: `Planned on ${new Date(r.saved.at).toLocaleDateString()}: ${r.saved.method === 'clone' ? 'clone' : 'fresh install'} onto ${r.saved.target.name}.` }));
  syncButtons();
}

// ---------- MendKit Rescue USB ----------

async function showRescueUsb() {
  const f = macFrame('MendKit Rescue USB', 'For computers that will not start. Adds SystemRescue (a small, official Linux live system) and MendKit for Linux to your Technician USB (Ventoy). Started from the stick, MendKit copies files off the internal drive, tests the drives and memory, images a failing drive, scans for malware and reads the Windows settings, with the internal drive opened read-only.');
  f.bar.append(f.back);
  let info;
  try {
    info = await api.rescueInfo();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  f.holder.append(el('p', { className: 'dim', textContent: 'Why SystemRescue: it is free and official, about 1 GB, starts on new (UEFI) and older (BIOS) computers, Ventoy supports it, and it already holds ddrescue, smartmontools, memtester, PhotoRec, ntfs-3g and BitLocker support, so the stick works without internet. It does not start with Secure Boot on: turn Secure Boot off for the rescue session (have the BitLocker recovery key first if the drive uses BitLocker).' }));
  const stickLine = el('span', { className: 'dim', textContent: info.stick ? info.stick.dir : 'No stick chosen' });
  const isoLine = el('span', { className: 'dim', textContent: info.iso ? `${info.iso.name} (${dsize(info.iso.size)})` : 'No ISO chosen' });
  const planBox = el('div');
  const paint = async () => {
    planBox.replaceChildren();
    try {
      const p = await api.rescuePlan();
      planBox.append(el('h3', { textContent: 'What goes on the stick' }), el('ul', { className: 'guide' }, ...p.items.map((i) => el('li', { textContent: `${i.path}: ${i.what}${i.size > 1e7 ? ` (${dsize(i.size)})` : ''}` }))));
      if (p.problems.length) planBox.append(dlist(p.problems.map((t) => ({ level: 'problem', text: t }))));
      for (const n of p.notes) planBox.append(dnote(n, 'info'));
    } catch (err) {
      planBox.append(el('p', { className: 'dim', textContent: errText(err) }));
    }
  };
  f.holder.append(el('h2', { textContent: '1. The Technician USB (Ventoy)' }), el('div', { className: 'toolbar' }, dbutton('Choose the stick', async () => {
    const s = await api.rescuePickStick();
    if (!s) return;
    stickLine.textContent = `${s.dir} (${dsize(s.free)} free${s.fs ? `, ${s.fs}` : ''})${s.ventoy ? ', Ventoy found' : ', Ventoy not found'}`;
    paint();
  }), stickLine, dbutton('How to put Ventoy on a stick', () => openGuide('ventoy'))));
  f.holder.append(el('h2', { textContent: '2. SystemRescue' }), el('div', { className: 'toolbar' }, dbutton('Open the download page', () => api.isoOpen(['systemrescue'])), dbutton('Choose the ISO', async () => {
    const i = await api.rescuePickIso();
    if (i) isoLine.textContent = `${i.name} (${dsize(i.size)})`;
    paint();
  }), isoLine), el('div', { className: 'toolbar' }, dbutton('Show its SHA-256', async (b) => {
    b.disabled = true;
    const h = await api.rescueIsoHash();
    b.disabled = false;
    if (h) f.holder.insertBefore(dnote(`SHA-256: ${h}. Compare it with the one on SystemRescue's download page; if they differ, download the ISO again.`, 'info'), planBox);
  })));
  f.holder.append(el('h2', { textContent: '3. Build' }), planBox, el('div', { className: 'result-foot' }, dbutton('Build the Rescue USB', () => run(async () => showResults(await api.rescueBuild()), api.rescueCancel), 'big run')), el('p', { className: 'lead note', textContent: 'Nothing on the stick is erased or replaced: SystemRescue, the MendKit folder and the starter are added, and your Ventoy settings file is kept (a copy of it is saved first). MendKit for Linux comes from this computer if it is the AppImage, otherwise from MendKit\'s releases, checked against its published SHA-256.' }));
  if (info.stick || info.iso) paint();
  syncButtons();
}

/** Rescue mode: MendKit started from the Rescue USB on a computer that will not start. */
async function showRescueMode() {
  const f = macFrame('MendKit Rescue', 'Running from the Rescue USB. The computer\'s own drives are opened read-only, so nothing on them changes, unless you choose a repair.');
  f.bar.append(dbutton('Refresh', () => showRescueMode()));
  let r;
  try {
    r = await api.rescueMode();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!r.active) {
    f.status.textContent = 'This is not the Rescue USB.';
    return;
  }
  const missing = Object.entries(r.tools).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) f.holder.append(dnote(`Not in this rescue system: ${missing.join(', ')}. The parts that need them are not offered.`, 'info'));
  f.holder.append(el('h2', { textContent: 'The computer\'s drives' }));
  const t = el('table');
  const opened = [];
  for (const p of r.parts) {
    if (p.mounted) opened.push(p.mounted);
    const acts = el('td', { className: 'act' });
    if (p.bitlocker) {
      const key = el('input', { type: 'password', className: 'text', placeholder: 'BitLocker recovery key (48 digits)', autocomplete: 'off' });
      acts.append(key, dbutton('Unlock read-only', () => run(async () => {
        const res = await api.rescueUnlock(p.id, key.value);
        key.value = '';
        showResults(res.summary);
      })));
    } else if (!p.mounted) {
      acts.append(dbutton('Open read-only', () => run(async () => { showResults((await api.rescueMount(p.id, false)).summary); })));
      const rep = el('button', { className: 'ghost', textContent: 'Open for repair' });
      rep.onclick = () => confirmFirst(rep, { title: `Open ${p.label || p.path} for repair?`, lines: ['The drive can then be written to. Do this only to repair it (a disk check, deleting malware), and only after files are copied off or it is imaged if it is failing.'], undo: 'Cannot be undone once something writes to the drive. Restart the rescue stick to open it read-only again.' }, () => run(async () => { showResults((await api.rescueMount(p.id, true, true)).summary); }));
      acts.append(rep);
    }
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: `${p.label || p.path}` }), el('span', { className: 'tag', textContent: p.bitlocker ? 'BitLocker' : p.fs }), el('br'), el('small', { textContent: `${p.path}, ${dsize(p.size)}${p.mounted ? `, open at ${p.mounted}` : ''}` }), p.bitlocker ? el('p', { className: 'dim', textContent: 'Locked by BitLocker. It opens only with its 48-digit recovery key: from the customer\'s Microsoft account (account.microsoft.com/devices/recoverykey), a printout, or their company\'s IT. The key is used once and never saved.' }) : ''), acts));
  }
  f.holder.append(t);
  const dirSel = el('select', { className: 'text' }, ...(opened.length ? opened.map((d) => el('option', { value: d, textContent: d })) : [el('option', { value: '', textContent: 'Open a drive first' })]));
  const mb = el('input', { type: 'number', className: 'text', value: String(r.memTestMb), min: '64', step: '64' });
  const loops = el('input', { type: 'number', className: 'text', value: '1', min: '1', max: '10' });
  const card = (title, text, ...kids) => el('div', { className: 'card up' }, el('strong', { textContent: title }), el('p', { className: 'lead', textContent: text }), el('div', { className: 'toolbar' }, ...kids));
  f.holder.append(el('h2', { textContent: 'What to do' }), el('div', { className: 'toolbar' }, el('span', { textContent: 'Opened drive:' }), dirSel));
  f.holder.append(
    card('Copy files off', 'Copy the customer\'s files and settings to another drive (Migrate, Copy from an old drive). Choose the opened folder above in it.', dbutton('Copy from an old drive', () => { mig.role = 'olddrive'; show('migrate'); }, 'run')),
    card('Test the drives', 'Each drive\'s own health record (SMART).', dbutton('Test the drives', () => run(async () => showResults(await api.rescueSmart())), 'run')),
    card('Test the memory', `memtester tests the free memory (${r.memFreeMb} MB free now). For every byte of memory, use Memtest86+ from the ISO Library.`, el('label', {}, 'MB ', mb), el('label', {}, 'Passes ', loops), dbutton('Test the memory', () => run(async () => showResults(await api.rescueMemtest(Number(mb.value), Number(loops.value)))), 'run')),
    card('Image a failing drive', 'Copy a failing drive to an image on another drive with ddrescue, before anything else.', dbutton('Image a failing drive', () => showImaging(), 'run')),
    card('Scan for malware', 'ClamAV scans the opened drive read-only and lists what it finds; nothing is removed. It needs an internet connection to download today\'s signatures (a scan with old signatures misses recent malware).', dbutton('Scan the opened drive', () => run(async () => showResults(await api.rescueClamav(dirSel.value))), 'run')),
    card('Windows on this drive', 'Reads the Windows version, computer name, owner and last proper shutdown from the registry, without starting Windows. For the full report of what would move, use Copy from an old drive.', dbutton('Read the Windows details', () => run(async () => showResults((await api.rescueWindows(dirSel.value)).summary)), 'run')),
  );
  syncButtons();
}

// ---------- Windows install USB ----------

async function showWinUsb() {
  const f = macFrame('Windows install USB', 'A Windows 10 or 11 install stick from Microsoft\'s ISO, with an answer file made from your choices: the account, region, keyboard and time zone, no privacy questions, fewer suggested apps, and optionally your setup profile run at the first sign-in. Windows Setup still asks which drive to install on: the answer file never chooses or erases a disk.');
  f.bar.append(f.back);
  let r;
  try {
    r = await api.winusbInfo();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  const o = { account: { kind: 'local', name: 'User', password: '', changeAtFirstSignIn: true }, skipPrivacy: true, uiLanguage: '', locale: 'en-US', keyboard: '0409:00000409', timeZone: '', noBloat: true, win11Bypass: false, edition: '', computerName: '', profileId: '', driverPicks: [] };
  const tzGuess = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone;
    } catch {
      return '';
    }
  })();
  // 1. ISO
  const isoLine = el('span', { className: 'dim', textContent: 'No ISO chosen' });
  const isoBox = el('div');
  const langSel = el('select', { className: 'text' }, ...r.regions.map(([l, name]) => el('option', { value: l, textContent: name })));
  const showIso = (i) => {
    if (!i) return;
    isoLine.textContent = `${i.name} (${dsize(i.size)})`;
    o.uiLanguage = i.language || '';
    if (i.language) langSel.value = i.language;
    const c = i.check;
    isoBox.replaceChildren(...(c ? [dlist([...c.problems.map((t) => ({ level: 'problem', text: t })), ...(c.ok ? [{ level: 'good', text: `Windows installation media for ${c.arch === 'arm64' ? 'ARM' : '64-bit PCs'}.` }] : []), ...(c.split ? [{ level: 'info', text: `install.wim is ${dsize(c.image.size)}, over FAT32's 4 GB limit: on a dedicated stick it is split into pieces of 3,800 MB, which Windows Setup reads as one.` }] : [])])] : [el('p', { className: 'dim', textContent: 'MendKit checks the ISO when it writes the stick.' })]));
  };
  f.holder.append(el('h2', { textContent: '1. Windows ISO' }), el('div', { className: 'toolbar' }, dbutton('Windows 11 download page', () => api.isoOpen(['win11'])), dbutton('Windows 10 download page', () => api.isoOpen(['win10'])), dbutton('Choose the ISO', async () => showIso(await api.winusbPickIso()))), ...(r.isos.length ? [el('div', { className: 'toolbar' }, el('span', { className: 'dim', textContent: 'In Downloads:' }), ...r.isos.map((i) => dbutton(i.name, async () => showIso(await api.winusbPickIso(i.path)))))] : []), isoLine, isoBox, el('div', { className: 'toolbar' }, el('span', { textContent: 'Language of the ISO:' }), langSel));
  langSel.onchange = () => (o.uiLanguage = langSel.value);
  if (r.iso) showIso(r.iso);
  // 2. Choices
  f.holder.append(el('h2', { textContent: '2. Choices' }));
  const local = el('input', { type: 'radio', name: 'wuAcct', checked: true });
  const msa = el('input', { type: 'radio', name: 'wuAcct' });
  const name = el('input', { type: 'text', className: 'text', value: 'User', maxLength: 20 });
  const pw = el('input', { type: 'password', className: 'text', placeholder: 'Password (leave empty)', autocomplete: 'new-password' });
  const ask = el('input', { type: 'checkbox', checked: true });
  ask.onchange = () => {
    pw.disabled = ask.checked;
    if (ask.checked) pw.value = '';
  };
  pw.disabled = true;
  f.holder.append(el('label', { className: 'check' }, local, ' A local account: '), name, el('label', { className: 'check' }, ask, ' the customer chooses the password at the first sign-in'), pw, el('br'), el('label', { className: 'check' }, msa, ' The customer signs in with a Microsoft account during setup (needs internet)'));
  if (pw) f.holder.append(el('p', { className: 'lead note', textContent: 'A password typed here is stored in the answer file on the stick in Windows\' own encoding, which hides it from a glance only; anyone with the stick can decode it. MendKit never logs it. Wipe or remove the answer file after the install.' }));
  const region = el('select', { className: 'text' }, ...r.regions.map(([l, n]) => el('option', { value: l, textContent: n, selected: l === 'en-US' })));
  const kb = el('select', { className: 'text' }, ...r.keyboards.map(([k, n]) => el('option', { value: k, textContent: n })));
  region.onchange = () => {
    const def = r.regions.find(([l]) => l === region.value);
    if (def) kb.value = def[2];
  };
  const tz = el('select', { className: 'text' }, ...r.timeZones.map((z) => el('option', { value: z, textContent: z })));
  const TZMAP = { 'America/Los_Angeles': 'Pacific Standard Time', 'America/Denver': 'Mountain Standard Time', 'America/Phoenix': 'US Mountain Standard Time', 'America/Chicago': 'Central Standard Time', 'America/New_York': 'Eastern Standard Time', 'America/Anchorage': 'Alaskan Standard Time', 'Pacific/Honolulu': 'Hawaiian Standard Time', 'Europe/London': 'GMT Standard Time', 'Europe/Berlin': 'W. Europe Standard Time', 'Europe/Paris': 'Romance Standard Time', 'Australia/Sydney': 'AUS Eastern Standard Time', 'America/Halifax': 'Atlantic Standard Time', 'Asia/Kolkata': 'India Standard Time', 'Asia/Tokyo': 'Tokyo Standard Time' };
  tz.value = TZMAP[tzGuess] || 'Pacific Standard Time';
  const privacy = el('input', { type: 'checkbox', checked: true });
  const bloat = el('input', { type: 'checkbox', checked: true });
  const edition = el('select', { className: 'text' }, el('option', { value: '', textContent: 'Let Setup choose (uses the key in the computer, if any)' }), el('option', { value: 'home', textContent: 'Home' }), el('option', { value: 'pro', textContent: 'Pro' }));
  const pcname = el('input', { type: 'text', className: 'text', placeholder: 'Computer name (optional)', maxLength: 15 });
  const bypass = el('input', { type: 'checkbox' });
  f.holder.append(
    el('div', { className: 'toolbar' }, el('span', { textContent: 'Region:' }), region, el('span', { textContent: 'Keyboard:' }), kb),
    el('div', { className: 'toolbar' }, el('span', { textContent: 'Time zone:' }), tz, el('span', { textContent: 'Edition:' }), edition, pcname),
    el('label', { className: 'check' }, privacy, ' Skip the licence, OEM and privacy questions (the optional data settings are left off)'), el('br'),
    el('label', { className: 'check' }, bloat, ' Fewer suggested apps: stop Windows installing "suggested" consumer apps by itself, where Windows allows it (Home and Pro still come with their built-in apps; remove those with Remove preinstalled apps)'), el('br'),
    el('label', { className: 'check' }, bypass, ' Windows 11 on unsupported hardware: skip the TPM, Secure Boot, memory and processor checks'),
    el('p', { className: 'lead note', textContent: 'Microsoft does not support Windows 11 on hardware that fails these checks: it may withhold updates, including security updates, and shows a "requirements not met" notice. Processors without SSE4.2 and POPCNT cannot run Windows 11 24H2 at all. MendKit asks again before it makes such a stick.' }),
  );
  const prof = el('select', { className: 'text' }, el('option', { value: '', textContent: 'No setup profile' }), ...r.profiles.map((p) => el('option', { value: p.id, textContent: p.name })));
  f.holder.append(el('div', { className: 'toolbar' }, el('span', { textContent: 'At the first sign-in, run:' }), prof), el('p', { className: 'lead note', textContent: 'A portable MendKit and the chosen profile go on the stick. Windows Setup copies them to C:\\MendKit, and at the first sign-in MendKit shows the profile and runs it after a one-minute countdown (or straight away with Start now).' }));
  // Drivers
  const drvBox = el('div');
  const paintDrivers = (d) => {
    drvBox.replaceChildren();
    if (!d || !d.dir) return;
    if (!d.drivers.length) {
      drvBox.append(el('p', { className: 'dim', textContent: `No storage or network controller drivers in ${d.dir}.` }));
      return;
    }
    o.driverPicks = d.drivers.map((x) => x.folder);
    drvBox.append(el('p', { className: 'dim', textContent: `${d.drivers.length} of ${d.total} drivers are for storage or network controllers, the ones Setup may need to see the drive or get online:` }), ...d.drivers.map((x) => {
      const b = el('input', { type: 'checkbox', checked: true });
      b.onchange = () => (o.driverPicks = b.checked ? [...new Set([...o.driverPicks, x.folder])] : o.driverPicks.filter((p) => p !== x.folder));
      return el('label', { className: 'switch' }, b, `${x.name} (${x.cls === 'Net' ? 'network' : 'storage'})`);
    }));
  };
  f.holder.append(el('h3', { textContent: 'Drivers from the old computer (optional)' }), el('div', { className: 'toolbar' }, dbutton('Choose the driver backup', async () => paintDrivers(await api.winusbPickDrivers())), ...(r.driverBackup ? [dbutton('Use this computer\'s driver backup', async () => paintDrivers(await api.winusbPickDrivers(r.driverBackup)))] : [])), drvBox);
  const gather = () => ({
    ...o,
    account: msa.checked ? { kind: 'microsoft' } : { kind: 'local', name: name.value.trim(), password: ask.checked ? '' : pw.value, changeAtFirstSignIn: ask.checked },
    skipPrivacy: privacy.checked,
    uiLanguage: langSel.value || o.uiLanguage,
    locale: region.value,
    keyboard: kb.value,
    timeZone: tz.value,
    noBloat: bloat.checked,
    win11Bypass: bypass.checked,
    edition: edition.value,
    computerName: pcname.value.trim(),
    profileId: prof.value,
  });
  const preview = el('pre', { className: 'answer-file', hidden: true });
  const previewNote = el('div');
  f.holder.append(el('div', { className: 'toolbar' }, dbutton('Show the answer file', async () => {
    const p = await api.winusbPreview(gather());
    preview.hidden = !p.xml;
    preview.textContent = p.xml;
    previewNote.replaceChildren(p.problems.length ? dlist(p.problems.map((t) => ({ level: 'problem', text: t }))) : dnote('The answer file passed its check against the settings Windows Setup expects.', 'good'));
  }), dbutton('Save the answer file', async () => {
    const file = await api.winusbSaveAnswer(gather());
    if (file) migSafeStatus(`Saved ${file}.`);
  })), previewNote, preview);
  // 3. Where
  f.holder.append(el('h2', { textContent: '3. The stick' }));
  const viaVentoy = el('input', { type: 'radio', name: 'wuHow', checked: true });
  const viaStick = el('input', { type: 'radio', name: 'wuHow' });
  const vLine = el('span', { className: 'dim', textContent: 'No stick chosen' });
  const stickSel = el('select', { className: 'text' });
  const confirm = erasebox();
  let sticks = [];
  const loadSticks = async () => {
    sticks = await api.winusbSticks();
    stickSel.replaceChildren(el('option', { value: '', textContent: sticks.length ? 'Choose the USB stick to erase' : 'No USB stick of 8 GB or more is connected' }), ...sticks.map((s) => el('option', { value: s.id, textContent: `${s.line}${s.holds ? `. Holds: ${s.holds}` : ''}` })));
  };
  const stickBox = el('div', { hidden: true }, el('p', { className: 'lead note', textContent: 'The stick is erased and set up as FAT32, which starts with Secure Boot on every UEFI computer. Only USB sticks and memory cards are listed; never the drive this system runs from, a drive MendKit or the ISO is on.' }), el('div', { className: 'toolbar' }, stickSel, dbutton('Refresh the list', () => loadSticks())), el('div', { className: 'toolbar' }, confirm));
  viaVentoy.onchange = () => (stickBox.hidden = true);
  viaStick.onchange = () => {
    stickBox.hidden = false;
    loadSticks();
  };
  f.holder.append(el('label', { className: 'check' }, viaVentoy, ' Add it to the Technician USB (Ventoy): nothing is erased, the ISO goes on as it is'), el('div', { className: 'toolbar' }, dbutton('Choose the Ventoy stick', async () => {
    const v = await api.winusbPickVentoy();
    if (v) vLine.textContent = `${v.dir} (${dsize(v.free)} free)`;
  }), vLine), el('label', { className: 'check' }, viaStick, ' Make a dedicated install stick (erases it; works where Ventoy cannot with Secure Boot)'), stickBox);
  if (r.platform !== 'win32' && !r.wimlib) f.holder.append(dnote('wimlib is not installed. A dedicated stick needs it when the ISO\'s install image is over 4 GB (most Windows 11 ISOs). Install it from Tools, or use the Technician USB.', 'info'));
  const go = el('button', { className: 'big run', textContent: 'Make the install USB' });
  go.onclick = () => {
    const opts = { ...gather(), method: viaStick.checked ? 'stick' : 'ventoy' };
    if (opts.method === 'stick') {
      const s = sticks.find((x) => x.id === stickSel.value);
      if (!s) return migSafeStatus('Choose the USB stick to erase.');
      if (confirm.value.trim() !== 'ERASE') return migSafeStatus('Type ERASE in the box to confirm. Everything on the stick will be destroyed.');
      opts.stick = s.id;
      opts.confirm = confirm.value.trim();
      opts.fingerprint = s.fingerprint;
    }
    const start = () => run(async () => showResults(await api.winusbBuild(opts)));
    if (opts.win11Bypass) confirmFirst(go, { title: 'Make a stick that installs Windows 11 on unsupported hardware?', lines: ['Microsoft does not support it. Updates, including security updates, may be withheld, and a later version of Windows 11 may refuse to install. Tell the customer before you hand it back.'], yes: 'Yes, make it' }, () => {
      opts.confirmed = true;
      start();
    });
    else start();
  };
  f.holder.append(el('div', { className: 'result-foot' }, go));
  syncButtons();
}

/** At the first sign-in on a computer set up from a MendKit install USB: the shop's profile, with a countdown. */
async function showFirstLogon(fl) {
  const f = macFrame('Finishing setup', `${fl.shop ? `${fl.shop} set this computer up to install and configure the following, ` : 'This computer was set up to install and configure the following, '}once, now that Windows has started for the first time.`);
  let plan;
  try {
    plan = await api.profilePlan(fl.id);
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  const items = [...plan.apps.map((a) => `Install ${a}`), ...plan.tools.map((t) => `Install ${t}`), ...plan.tweaks.map((t) => t.name)];
  f.holder.append(el('h2', { textContent: `Setup profile: ${fl.name}` }), el('ul', { className: 'guide' }, ...items.map((i) => el('li', { textContent: i }))));
  let left = 60;
  const count = el('p', { className: 'lead', role: 'status' });
  let timer = null;
  const begin = () => {
    clearInterval(timer);
    count.textContent = '';
    run(async () => {
      const res = await api.profileApply(fl.id, true);
      await api.firstLogonDone();
      showResults(res.summary);
    });
  };
  const now = dbutton('Start now', () => begin(), 'big run');
  const stop = dbutton('Do not set up now', async () => {
    clearInterval(timer);
    count.textContent = 'Not started. It can be run later from Setup Profiles (Technician mode).';
    await api.firstLogonDone();
  });
  f.holder.append(count, el('div', { className: 'result-foot' }, now, stop));
  if (plan.nothing) {
    count.textContent = 'Everything in the profile is already in place.';
    await api.firstLogonDone();
    return;
  }
  const tick1 = () => {
    count.textContent = `Starting in ${left} seconds.`;
    if (left-- <= 0) begin();
  };
  tick1();
  timer = setInterval(tick1, 1000);
}

/** Started from app.js's init: rescue mode and the first sign-in open their own screen instead of the Dashboard. */
async function drivesStartup() {
  try {
    const fl = await api.firstLogonInfo();
    if (fl) {
      show('dashboard');
      showFirstLogon(fl);
      return true;
    }
    const rm = await api.rescueMode();
    if (rm && rm.active) {
      if (state.mode !== 'technician') state.mode = (await api.setMode('technician')).mode;
      show('dashboard');
      showRescueMode();
      return true;
    }
  } catch {
    /* fall through to the Dashboard */
  }
  return false;
}

/** On Backup & Erase and the ISO Library: the ways in. */
function drivesCards(view) {
  const card = (title, text, label, fn) => el('div', { className: 'card up' }, el('strong', { textContent: title }), el('p', { className: 'lead', textContent: text }), el('div', { className: 'toolbar' }, dbutton(label, fn, 'run')));
  view.append(el('h2', { textContent: 'Drives and USB kits' }), el('div', { className: 'cards' },
    card('Image a failing drive', 'Copy a failing drive to an image with ddrescue before anything else, then recover from the image.', 'Image a failing drive', () => showImaging()),
    card('SSD upgrade', 'Move this computer to a new SSD: clone with Rescuezilla, or install fresh and migrate. Checks before and after.', 'SSD upgrade assistant', () => showSsd()),
    card('MendKit Rescue USB', 'For computers that will not start: SystemRescue and MendKit on the Technician USB.', 'Rescue USB', () => showRescueUsb()),
    card('Windows install USB', 'Windows 10 or 11 with an answer file: account, region, no privacy questions, drivers and your setup profile.', 'Windows install USB', () => showWinUsb())));
}

ALL_TOOLS.push(
  ['Image a failing drive', 'Copies a failing drive to an image on another drive with GNU ddrescue (easy parts first, resumable), shows how much was read and how much is bad, then opens the image read-only to copy files from it. On Windows, from the MendKit Rescue USB.', () => showImaging(), 'ddrescue clone dying drive clicking bad sectors image backup'],
  ['SSD upgrade assistant', 'Hard disk to SSD: checks both drives (health, sizes, space used, partitions, BitLocker), chooses between a Rescuezilla clone and a fresh install with migration, walks through it, and checks TRIM, alignment, recovery and BitLocker afterwards.', () => showSsd(), 'ssd hdd clone upgrade rescuezilla clonezilla new drive'],
  ['MendKit Rescue USB', 'For computers that will not start: adds SystemRescue and MendKit to the Technician USB. From it, copy files off, test drives and memory, image a failing drive, scan for malware and read Windows settings, with the drive read-only.', () => showRescueUsb(), 'boot usb live linux systemrescue wont start dead computer'],
  ['Windows install USB', 'A Windows 10 or 11 install stick with an answer file: local or Microsoft account, region, keyboard, time zone, no privacy questions, fewer suggested apps, drivers from the old computer, and your setup profile at the first sign-in.', () => showWinUsb(), 'autounattend unattended install windows 11 usb rufus bypass tpm'],
);
