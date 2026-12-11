'use strict';
// Migrate, the core additions: the pre-move report with tick boxes (Send, Back up, Copy from an old drive),
// its customer copy, the results matched back to it, applying the settings from the old computer (Wi-Fi,
// printers, mapped drives, desktop, fonts, certificates) after a question, the Top up, accounts, and the
// Undo Center section for those settings. Loaded after app.js and uses its helpers.

const movePlus = {};

const MV_WORDS = { move: 'Moves', reinstall: 'Reinstalled', copy: 'Copied across', manual: 'You do this', skip: 'Stays behind' };
const MV_RESULT = { moved: 'Moved', skipped: 'Already there', failed: 'Not moved', partly: 'Partly moved', 'not-run': 'No result', 'left-out': 'Left out', manual: 'To do', 'not-moved': 'Not moved' };
const mvTickable = (i) => i.verdict === 'move' || i.verdict === 'reinstall' || i.verdict === 'copy';
const mvDuration = (s) => {
  if (s < 60) return 'under a minute';
  const m = Math.round(s / 60);
  if (m < 60) return `about ${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60);
  const r = Math.round((m % 60) / 5) * 5;
  return `about ${h} hour${h === 1 ? '' : 's'}${r ? ` ${r} minutes` : ''}`;
};

/**
 * The pre-move report with tick boxes. Simple mode: what moves, its size, what stays behind and why, and
 * what to do before and after, in short lines. Technician mode adds paths and technical detail.
 * Returns ids() (item ids and settings parts to send), apps(), unticked() and opts() for the start call.
 */
movePlus.reportBox = async function reportBox(view, role, old, memo) {
  const holder = el('div', { className: 'mv-report' }, el('p', { className: 'lead', textContent: role === 'olddrive' ? 'Reading the old drive (files, and its registry for printers, Wi-Fi names and Outlook)...' : 'Looking at what is on this computer, and how long moving it will take...' }));
  view.append(holder);
  let r;
  try {
    // memo (Send): the same report and ticks when the technician comes back, instead of looking again.
    r = role === 'olddrive' ? await api.moveOldReport(old.index, old.apps) : await api.moveReport(role, { reuse: !!(memo && memo.reuse) });
    if (memo) memo.reuse = true;
  } catch (err) {
    holder.replaceChildren(el('div', { className: 'notice bad' }, el('span', { textContent: `The report could not be made: ${errText(err)}` })));
    return { ids: () => [], apps: () => false, unticked: () => [], opts: () => ({}) };
  }
  const tech = state.mode === 'technician';
  const boxes = new Map();
  const totalLine = el('p', { className: 'lead mv-total' });
  const est = r.estimate;
  const bps = est && est.seconds > 0 ? est.bytes / est.seconds : 0;
  const paint = () => {
    let bytes = 0, files = 0, n = 0;
    for (const s of r.sections) for (const i of s.items) {
      const b = boxes.get(`${s.id}/${i.id}`);
      if (b && b.checked) {
        n++;
        bytes += i.bytes || 0;
        files += i.files || 0;
      }
    }
    const secs = bps ? bytes / bps + files * 0.004 : 0;
    totalLine.textContent = `${n} things to move: ${fmtSize(bytes)}, ${files.toLocaleString()} files.${est ? ` Time: ${mvDuration(secs)} (${est.speed}).` : ''}`;
  };
  holder.replaceChildren(totalLine);
  for (const s of r.sections) {
    const t = el('table', { className: 'mv-table' });
    for (const i of s.items) {
      if (!tech && i.verdict === 'skip' && i.name === 'Note') continue;
      const key = `${s.id}/${i.id}`;
      const kept = memo && memo.ticks.has(key) ? memo.ticks.get(key) : undefined;
      const box = el('input', { type: 'checkbox', checked: kept !== undefined ? kept : !!i.selected, disabled: !mvTickable(i) });
      if (mvTickable(i)) boxes.set(key, box);
      box.onchange = () => {
        if (memo) memo.ticks.set(key, box.checked);
        paint();
      };
      const size = i.bytes || i.files ? `${i.files ? `${i.files.toLocaleString()} files` : ''}${i.files && i.bytes ? ', ' : ''}${i.bytes ? fmtSize(i.bytes) : ''}` : '';
      const body = el('td', {}, el('strong', { textContent: i.name }), el('span', { className: `tag mv-${i.verdict}`, textContent: MV_WORDS[i.verdict] }), el('br'), el('small', { textContent: i.detail }));
      if (tech && i.technical) body.append(el('pre', { className: 'mv-tech', textContent: i.technical }));
      t.append(el('tr', {}, el('td', { className: 'chk' }, mvTickable(i) ? box : el('span')), body, el('td', { className: 'act', textContent: size })));
    }
    if (t.childNodes.length) holder.append(el('h3', { textContent: s.title }), t);
    // [migrate-apps] A plugged-in part may add its own buttons under its section (renderer/programs.js).
    const plug = window.MOVE_SECTION_EXTRAS && window.MOVE_SECTION_EXTRAS[s.id];
    if (t.childNodes.length && typeof plug === 'function') holder.append(plug(s, role));
  }
  const ba = { before: [], after: [] };
  for (const s of r.sections) for (const i of s.items) {
    if (!(i.selected || i.verdict === 'manual')) continue;
    if (i.before && !ba.before.includes(i.before)) ba.before.push(i.before);
    if (i.after && !ba.after.includes(i.after)) ba.after.push(i.after);
  }
  if (ba.before.length) holder.append(el('h3', { textContent: role === 'olddrive' ? 'Before copying' : 'On this computer first' }), el('ol', { className: 'guide' }, ...ba.before.map((x) => el('li', { textContent: x }))));
  if (ba.after.length) holder.append(el('h3', { textContent: 'On the new computer afterwards' }), el('ol', { className: 'guide' }, ...ba.after.map((x) => el('li', { textContent: x }))));
  // The questions some settings need before they move.
  const extra = el('div');
  const has = (k) => boxes.has(k);
  let keysOnDrive = null, askMac = null, pfx = null;
  if (role === 'backup' && has('settings/set-wifi')) {
    keysOnDrive = el('input', { type: 'checkbox' });
    extra.append(el('label', { className: 'mv-opt' }, keysOnDrive, ' Put the Wi-Fi passwords on the backup drive. They will be readable by anyone who has the drive. Leave this off to save the network names only.'));
  }
  if (role === 'send' && state.info.platform === 'darwin' && has('settings/set-wifi')) {
    askMac = el('input', { type: 'checkbox' });
    extra.append(el('label', { className: 'mv-opt' }, askMac, ' Ask for the Wi-Fi passwords. macOS asks for this Mac\'s password once for each network; without that only the names move.'));
  }
  if ((role === 'send' || role === 'backup') && state.info.platform === 'win32' && has('settings/set-certs')) {
    const want = el('input', { type: 'checkbox' });
    pfx = el('input', { type: 'password', className: 'text', placeholder: 'Password for the private keys (8 or more characters)', autocomplete: 'new-password', hidden: true });
    want.onchange = () => (pfx.hidden = !want.checked);
    extra.append(el('label', { className: 'mv-opt' }, want, ' Also bring the certificates\' private keys. They are saved in a file locked with the password below, which is needed again on the new computer. Keys Windows marks "not exportable" stay here.'), pfx);
  }
  // Other people's accounts on this computer, in the same move (Windows, as administrator).
  const others = [];
  if (role === 'send') {
    const acc = await api.moveAccounts().catch(() => null);
    if (acc && acc.canOthers) for (const a of acc.accounts.filter((x) => !x.me)) {
      const tick = el('input', { type: 'checkbox' });
      others.push({ home: a.home, tick });
      extra.append(el('label', { className: 'mv-opt' }, tick, ` Also send ${a.name}'s folders and app settings. On the new computer they go into the account of the same name, or into a "From ${a.name}" folder.`));
    }
  }
  if (extra.childNodes.length) holder.append(el('h3', { textContent: 'Choices' }), extra);
  // The customer copy (same look as the job report).
  const unticked = () => [...boxes.entries()].filter(([, b]) => !b.checked).map(([k]) => k);
  const pdf = el('button', { className: 'ghost', textContent: 'Save customer copy (PDF)' });
  pdf.onclick = async () => {
    try {
      const f = await api.moveReportSave('pdf', state.mode, unticked());
      migSafeStatus(f ? `Report saved to ${f}.` : 'Report not saved.');
    } catch (err) {
      migSafeStatus(`The report could not be saved: ${errText(err)}`);
    }
  };
  const prn = el('button', { className: 'ghost', textContent: 'Print' });
  prn.onclick = () => api.moveReportSave('print', state.mode, unticked()).catch((err) => migSafeStatus(errText(err)));
  const tools = el('div', { className: 'toolbar' }, pdf, prn);
  if (memo) {
    // Coming back keeps the report as it was made; this looks through the computer again (the ticks stay).
    const again = el('button', { className: 'ghost', textContent: 'Look again' });
    again.onclick = () => {
      memo.reuse = false;
      show('migrate');
    };
    tools.append(again);
  }
  holder.append(tools);
  paint();
  return {
    ids: () => [...boxes.entries()].filter(([k, b]) => b.checked && !k.startsWith('apps/')).map(([k]) => k.split('/').slice(1).join('/')),
    apps: () => !!(boxes.get('apps/app-list') && boxes.get('apps/app-list').checked),
    unticked,
    opts: () => {
      const o = {};
      if (keysOnDrive) o.wifiKeysOnDrive = keysOnDrive.checked;
      if (askMac) o.macAskWifi = askMac.checked;
      const acc = others.filter((x) => x.tick.checked).map((x) => x.home);
      if (acc.length) o.accounts = acc;
      if (pfx && !pfx.hidden) {
        if (pfx.value.length < 8) throw new Error('Type a password of 8 or more characters for the certificates\' private keys, or untick that choice.');
        o.pfxPassword = pfx.value;
      }
      return o;
    },
    report: r,
  };
};

/** Buttons on a migration's results screen: apply the settings, compare with the plan, the customer copy. */
movePlus.afterResults = async function afterResults(r) {
  const foot = $('.result-foot');
  if (!foot) return;
  movePlus.browserButton(foot);
  if (r && r.canApplySettings) {
    const b = el('button', { className: 'run', textContent: 'Apply settings from the old computer' });
    b.onclick = () => movePlus.applyScreen();
    foot.prepend(b);
  }
  const rows = await api.moveResults().catch(() => []);
  if (rows.length) {
    const cmp = el('button', { className: 'ghost', textContent: 'Compare with the plan' });
    cmp.onclick = () => {
      document.querySelectorAll('.mv-compare').forEach((n) => n.remove());
      const t = el('table', { className: 'mv-table mv-compare' });
      for (const x of rows) t.append(el('tr', { className: `mv-${x.outcome}` }, el('td', { className: 'act', textContent: MV_RESULT[x.outcome] || x.outcome }), el('td', {}, el('strong', { textContent: x.name }), el('br'), el('small', { textContent: x.detail }))));
      foot.before(el('h2', { className: 'mv-compare', textContent: 'The plan, and what happened' }), t);
    };
    const pdf = el('button', { className: 'ghost', textContent: 'Customer copy with results (PDF)' });
    pdf.onclick = async () => {
      try {
        const f = await api.moveReportSave('pdf', state.mode, []);
        migSafeStatus(f ? `Report saved to ${f}.` : 'Report not saved.');
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    foot.append(cmp, pdf);
  }
  syncButtons();
};

/** Applying the settings that came with the move: every change is listed, ticked, and asked about first. */
movePlus.applyScreen = async function applyScreen() {
  const f = macFrame('Settings from the old computer', 'Wi-Fi networks, printers, network drives, the desktop, fonts and certificates. Nothing already on this computer is replaced, and each change can be put back from the Undo Center.');
  f.bar.append(f.back);
  f.status.textContent = 'Checking what is already on this computer...';
  let p;
  try {
    p = await api.moveSettings();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!p) {
    f.status.textContent = 'No settings from an old computer are waiting. They come with Receive, Restore from a drive or Copy from an old drive.';
    return;
  }
  f.status.textContent = `From ${p.from}.`;
  const tech = state.mode === 'technician';
  const titles = { wifi: 'Wi-Fi networks', printers: 'Printers', drives: 'Network drives', desktop: 'Desktop', fonts: 'Fonts', certs: 'Certificates' };
  const boxes = [];
  let pw = null;
  for (const sec of Object.keys(titles)) {
    const list = p.entries.filter((e) => e.section === sec);
    if (!list.length) continue;
    const t = el('table', { className: 'mv-table' });
    for (const e of list) {
      const can = e.verdict === 'move' || (e.section === 'desktop' && e.id === 'wallpaper');
      const box = el('input', { type: 'checkbox', checked: can, disabled: !can });
      if (can) boxes.push({ e, box });
      const body = el('td', {}, el('strong', { textContent: e.name }), el('span', { className: `tag mv-${e.verdict}`, textContent: MV_WORDS[e.verdict] }), el('br'), el('small', { textContent: e.detail }));
      if (e.after) body.append(el('br'), el('small', { className: 'dim', textContent: `To do: ${e.after}` }));
      if (tech && e.technical) body.append(el('pre', { className: 'mv-tech', textContent: e.technical }));
      const act = el('td', { className: 'act' });
      if (e.page) {
        const b = el('button', { className: 'ghost', textContent: 'Open the Settings page' });
        b.onclick = () => api.moveSettingsOpen(e.page);
        act.append(b);
      }
      if (e.withKey && !pw) pw = el('input', { type: 'password', className: 'text', placeholder: 'Password chosen for the certificates on the old computer', autocomplete: 'off' });
      t.append(el('tr', {}, el('td', { className: 'chk' }, can ? box : el('span')), body, act));
    }
    f.holder.append(el('h2', { textContent: titles[sec] }), t);
  }
  if (p.notes && p.notes.length) f.holder.append(el('div', { className: 'notice info' }, el('span', { textContent: p.notes.join(' ') })));
  if (pw) f.holder.append(el('p', { className: 'lead note', textContent: 'Certificates with a private key need the password that was chosen on the old computer.' }), pw);
  const go = el('button', { className: 'big run', textContent: 'Apply the ticked settings' });
  go.onclick = () => {
    const chosen = boxes.filter((b) => b.box.checked).map((b) => b.e);
    if (!chosen.length) return migSafeStatus('Tick at least one setting to apply.');
    const warns = [...new Set(chosen.map((e) => e.warn).filter(Boolean))];
    confirmFirst(go, { title: `Apply ${chosen.length} setting${chosen.length === 1 ? '' : 's'} from the old computer?`, lines: [...warns, 'Nothing already on this computer is replaced.'], undo: 'Undo Center, Settings from the old computer, Put back.', yes: 'Yes, apply them' }, () =>
      run(async () => {
        const s = await api.moveSettingsApply(chosen.map((e) => e.id), true, pw ? pw.value : undefined);
        showResults(s);
      }));
  };
  f.holder.append(el('div', { className: 'toolbar' }, go));
  syncButtons();
};

/** The Receive screen's choices: which account the files go to, and Top up after an earlier move. */
movePlus.receiveOptions = async function receiveOptions(view) {
  const [acc, tops] = await Promise.all([api.moveAccounts().catch(() => null), api.moveTopups().catch(() => [])]);
  if (state.screen !== 'migrate' || mig.role !== 'receive') return;
  const box = el('div', { className: 'card up mv-options' });
  mig.recvOpts = mig.recvOpts || {};
  const restart = async () => {
    if (await migArriving()) return;
    // Listening again for another account or a top-up: a computer that paired here still needs no new code.
    await api.migStop({ keepPairing: true });
    mig.recv = null;
    show('migrate');
  };
  if (acc && acc.accounts.length > 1) {
    const sel = el('select', { className: 'text' }, ...acc.accounts.map((a) => el('option', { value: a.home, textContent: a.me ? `${a.name} (this account)` : a.name, selected: a.home === (mig.recvOpts.account || acc.current) })));
    sel.onchange = () => {
      mig.recvOpts.account = sel.value;
      restart();
    };
    box.append(el('strong', { textContent: 'Put the files in this account' }), el('p', { className: 'lead note', textContent: 'The person\'s name may differ on the new computer. Settings that mention the old folder are changed to the new one where that is safe.' }), sel);
  }
  // A new computer: replace what is already here (no duplicates). A computer already in use: keep both.
  const same = el('select', { className: 'text' },
    el('option', { value: 'replace', textContent: 'Replace them (a new computer): the old computer\'s file takes the place, the one replaced is kept aside', selected: !mig.recvOpts.keepBoth }),
    el('option', { value: 'both', textContent: 'Keep both (a computer already in use): the old computer\'s is saved beside it as "name (migrated)"', selected: !!mig.recvOpts.keepBoth }));
  same.onchange = () => {
    mig.recvOpts.keepBoth = same.value === 'both' || undefined;
    restart();
  };
  box.append(el('strong', { textContent: 'Files already on this computer with the same name' }), el('p', { className: 'lead note', textContent: 'Replaced files are kept in a "MendKit Replaced" folder on this computer (the results say where), never deleted. Program shortcuts already here are kept, and a top-up never replaces a file changed here.' }), same);
  if (tops.length) {
    const sel = el('select', { className: 'text' }, el('option', { value: '', textContent: 'No: an ordinary move' }), ...tops.map((t) => el('option', { value: t.peer, textContent: `Yes: top up from ${t.name} (moved ${new Date(t.last).toLocaleString()}, ${t.files.toLocaleString()} files)`, selected: mig.recvOpts.topUp === t.peer })));
    sel.onchange = () => {
      mig.recvOpts.topUp = sel.value || undefined;
      restart();
    };
    box.append(el('strong', { textContent: 'Top up before hand-back' }), el('p', { className: 'lead note', textContent: 'Copies only what is new or changed on the old computer since the main move, and lists it. A file changed on this computer since then is never replaced: the newer one is saved beside it.' }), sel);
  }
  if (box.childNodes.length) view.append(box);
};

/** The receive addresses, a direct cable first. */
movePlus.addressText = function addressText(r) {
  const list = (r.direct && r.direct.length ? r.direct : r.addresses.map((a) => ({ address: a, direct: false }))).map((a) => `${r.port === 47601 ? a.address : a.address.includes(':') ? `[${a.address}]:${r.port}` : `${a.address}:${r.port}`}${a.direct ? ' (direct cable)' : ''}`);
  return list.join('  or  ') || 'not connected to a network';
};

/** The speed and time left in the bottom panel while files move. */
movePlus.progressText = function progressText(e) {
  if (!e.bytesPerSecond) return '';
  return `, ${Math.max(1, Math.round(e.bytesPerSecond / 1e6))} MB/s${e.etaSeconds !== undefined ? `, ${mvDuration(e.etaSeconds)} left` : ''}`;
};

/** When no user folders were found on the chosen drive: a locked BitLocker drive is the usual reason. */
movePlus.bitlockerHelp = async function bitlockerHelp(holder) {
  const b = await api.moveBitlocker().catch(() => null);
  if (b && (b.locked.length || state.info.platform !== 'darwin')) holder.append(el('div', { className: 'notice' }, el('span', { textContent: b.locked.length ? b.advice : `If the drive is encrypted: ${b.advice}` })));
};

// The Undo Center: settings brought from the old computer.
UNDO_EXTRAS.push(async (view, again) => {
  const list = await api.moveUndoList().catch(() => []);
  if (!list.length) return;
  view.append(el('h2', { textContent: 'Settings from the old computer' }), el('p', { className: 'dim', textContent: 'Wi-Fi networks, printers, network drives, desktop, fonts and certificates that MendKit added after a move.' }));
  const t = el('table');
  for (const u of list) {
    const b = el('button', { className: 'ghost run', textContent: 'Put back' });
    b.onclick = async () => {
      await run(async () => showResults(await api.moveUndo(u.id)));
      again();
    };
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: u.label }), el('br'), el('small', { textContent: `From ${u.from}, ${new Date(u.when).toLocaleString()}` })), el('td', { className: 'act' }, b)));
  }
  view.append(t);
});

/**
 * "Put browser data in place": the old computer's bookmarks and history arrived beside the browser's own (it
 * already had a profile here), so the browser does not show them yet. Shown on a move's results and on the
 * Migrate choices while any browser here has some waiting.
 */
movePlus.browserButton = async function browserButton(holder, asCard) {
  const list = await api.browserWaiting().catch(() => []);
  if (!list.length || !holder.isConnected) return;
  const names = list.map((b) => b.name).join(', ');
  const b = el('button', { className: 'run', textContent: 'Put browser data in place' });
  b.onclick = () => confirmFirst(b, {
    title: `Show the old computer's bookmarks and history in ${names}?`,
    lines: [
      'Bookmarks: the old computer\'s are added to the ones here (in a folder "From the old computer" where there are some already). A link already here is not added twice.',
      'History, the sites\' icons, the most visited sites and the address bar\'s suggestions: the old computer\'s replace this computer\'s. Firefox: it opens the old computer\'s profile; this computer\'s stays, and about:profiles switches back.',
      `Close ${names} first.${list.some((x) => x.id === 'edge') ? ' Edge can keep running after its window is closed: right-click its icon by the clock and choose Close.' : ''} Passwords, cookies and sign-ins are never moved.`,
    ],
    undo: 'Migrate, Undo Center (Settings from the old computer) puts each browser back as it was.',
    yes: 'Yes, put them in place',
  }, () => run(async () => {
    const s = await api.browserPlace(list.map((x) => x.id), true);
    showResults(s);
  }));
  if (asCard) holder.append(el('div', { className: 'notice info' }, el('span', { textContent: `${names}: the old computer's bookmarks and history arrived, but ${list.length === 1 ? 'it does' : 'they do'} not show them yet.` }), b));
  else holder.prepend(b);
  syncButtons();
};
