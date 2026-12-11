'use strict';
// The job behind a check-in (technician mode): a snapshot at check-in, notes, the hand-back checks, the
// tick list and the job report for the customer. Before and after (simple mode, in the Undo Center): one
// snapshot of this computer, compared later. Check a copy (Migrate screen and Repair tools, both modes).
// Loaded after app.js and uses its helpers. Everything here only reads the computer, except where a
// question comes first.

const jobUi = { status: null };
// [bench-shop] Sections other files add to the end of a check-in's job screen: f(view, checkinId, job).
const JOB_EXTRAS = [];
const copyUi = { original: '', copy: '', contents: true, status: null, last: null, busy: false };

function jobStatus(text) {
  migSafeStatus(text);
  if (jobUi.status && jobUi.status.isConnected) jobUi.status.textContent = text;
}

api.onJob((p) => {
  // A progress note can arrive after the result: once the job is over it is ignored.
  if (!state.running) return;
  jobStatus(p.phase === 'checks' ? 'Checking settings, updates, crashes and security...' : `Listing files: ${Number(p.files).toLocaleString()} so far${p.folder ? ` (${p.folder})` : ''}...`);
});

/** Plain-language results, worst first, in the look of the other result screens. Long lists open on request. */
function resultList(items, opts = {}) {
  const list = el('div', { className: 'results' });
  for (const c of items) {
    const body = el('div', {}, el('strong', { textContent: c.title }), el('p', { textContent: c.message }));
    const names = c.items || [];
    if (names.length && (c.level !== 'good' || opts.goodItems)) {
      const first = 12;
      const ul = el('ul', { className: 'found' }, ...names.slice(0, first).map((t) => el('li', { textContent: t })));
      body.append(ul);
      const hidden = names.length - first;
      if (hidden > 0) {
        const more = el('button', { className: 'ghost', textContent: `Show all ${names.length.toLocaleString()}` });
        more.onclick = () => {
          ul.append(...names.slice(first).map((t) => el('li', { textContent: t })));
          more.remove();
          if (c.more) body.append(el('small', { textContent: `and ${c.more.toLocaleString()} more in the saved list` }));
        };
        body.append(el('div', { className: 'toolbar' }, more));
      } else if (c.more) body.append(el('small', { textContent: `and ${c.more.toLocaleString()} more in the saved list` }));
    }
    const act = opts.action && c.action ? opts.action(c.action) : null;
    if (act) body.append(el('div', { className: 'toolbar' }, act));
    list.append(el('div', { className: `result ${c.level}` }, el('div', { className: `icon ${c.level}`, textContent: ICONS[c.level] }), body));
  }
  return list;
}

/** One line about a snapshot: when, and what it holds. */
function snapLine(s) {
  const n = (x, one, many) => `${Number(x).toLocaleString()} ${x === 1 ? one : many || `${one}s`}`;
  const parts = [];
  if (s.apps) parts.push(n(Object.keys(s.apps).length, 'program'));
  parts.push(`${n(s.files, 'file')} in ${n(s.folders.filter((f) => !f.error).length, 'folder')}`);
  if (s.accounts) parts.push(n(s.accounts.length, 'account'));
  if (s.printers) parts.push(n(s.printers.length, 'printer'));
  return `Taken ${new Date(s.at).toLocaleString()}: ${parts.join(', ')}${s.partial ? '. Some folders were too large or locked to list completely' : ''}.`;
}

/** Opens the screen that helps with a hand-back check. */
function jobAction(action) {
  const open = {
    undo: ['Open the Undo Center', () => show('undo')],
    updates: ['Open Updates', () => show('updates')],
    crash: ['Open the Crash Analyzer', () => show('crash')],
    space: ['Free up space', () => (state.info.platform === 'win32' ? showWinSpace() : state.info.platform === 'darwin' ? showMacSpace() : showLinuxSpace())],
  }[action];
  if (!open) return null;
  const b = el('button', { className: 'ghost', textContent: open[0] });
  b.onclick = () => open[1]();
  return b;
}

const NOTE_FIELDS = [
  ['found', 'What you found'],
  ['done', 'What you did'],
  ['parts', 'Parts used or ordered'],
  ['advice', 'Advice for the customer'],
];

// ---------- The job behind a check-in ----------

async function showJob(id) {
  const view = $('#view');
  view.replaceChildren();
  let j;
  try {
    j = await api.jobGet(id);
  } catch (err) {
    migSafeStatus(errText(err));
    show('checkin');
    return;
  }
  const c = j.checkin;
  const r = j.record;
  const back = el('button', { className: 'ghost', textContent: 'Back to Check-in' });
  back.onclick = () => show('checkin');
  view.append(
    el('h1', { textContent: `Job: ${c.customer.name}` }),
    el('p', { className: 'lead', textContent: `${c.device}. Checked in ${new Date(c.created).toLocaleString()}.${c.problem ? ` Reported: ${c.problem}` : ''}` }),
    el('div', { className: 'toolbar' }, back),
  );
  jobUi.status = el('p', { className: 'lead mig-status' });
  view.append(jobUi.status);
  const again = () => state.screen === 'checkin' && $('#view').contains(jobUi.status) && showJob(id);

  // 1. Snapshot at check-in
  view.append(el('h2', { textContent: '1. Snapshot at check-in' }));
  const snap = el('div', { className: 'card up' });
  const takeIt = (call) => run(async () => {
    jobStatus('Reading programs, accounts and settings, and listing the files in the customer\'s folders...');
    const s = await call();
    jobStatus(`Snapshot taken: ${s.files.toLocaleString()} files.`);
    again();
  }, () => api.jobCancel());
  if (!r.before) {
    const go = el('button', { className: 'run', textContent: 'Take the snapshot' });
    go.onclick = () => takeIt(() => api.jobSnapshot(id, false));
    snap.append(
      el('p', { className: 'lead', textContent: 'Records how the computer came in: its programs, accounts, security settings, startup items, printers, devices with a problem, and the names and sizes of the files in the customer\'s folders. File contents and passwords are not read. Kept on this computer only, and deleted with the check-in.' }),
      el('div', { className: 'toolbar' }, go),
      el('p', { className: 'dim', textContent: 'Take it before you change anything. It takes a minute or two, longer on a computer with a very large number of files.' }),
    );
  } else {
    const redo = el('button', { className: 'ghost run', textContent: 'Take it again' });
    redo.onclick = () => confirmFirst(redo, {
      title: 'Replace the check-in snapshot?',
      lines: ['The snapshot is the record of how the computer came in. Taking it again replaces it, so anything the repair has changed since would count as how it came in, and missing files would no longer show.'],
      undo: 'The earlier snapshot cannot be brought back.',
      yes: 'Yes, replace it',
    }, () => takeIt(() => api.jobSnapshot(id, true)));
    const folders = r.before.folders.map((f) => `${f.label}: ${f.error ? f.error : `${f.files.toLocaleString()} file${f.files === 1 ? '' : 's'}${f.partial ? ' (not all listed)' : ''}`}`);
    snap.append(el('p', { className: 'lead', textContent: snapLine(r.before) }), el('ul', { className: 'found' }, ...folders.map((t) => el('li', { textContent: t }))), el('div', { className: 'toolbar' }, redo));
  }
  view.append(snap);

  // 2. Notes for the report
  view.append(el('h2', { textContent: '2. Notes for the report' }));
  const boxes = {};
  const form = el('div', { className: 'form' });
  for (const [k, label] of NOTE_FIELDS) {
    boxes[k] = el('textarea', { className: 'text', rows: 3, value: r.notes[k] || '' });
    form.append(el('label', { className: 'field' }, el('span', { textContent: label }), boxes[k]));
  }
  const warn = el('div', { className: 'notice bad', hidden: true });
  const ticks = { ...r.ticks };
  const save = async () => {
    const res = await api.jobSave(id, Object.fromEntries(NOTE_FIELDS.map(([k]) => [k, boxes[k].value])), ticks);
    const names = (res.password || []).map((k) => NOTE_FIELDS.find((x) => x[0] === k)[1]);
    warn.hidden = !names.length;
    warn.replaceChildren(el('span', {}, el('strong', { textContent: 'This looks like a password. ' }), `${names.join(', ')} ${names.length === 1 ? 'seems' : 'seem'} to hold a password or PIN. The report is printed for the customer and may be kept or shared: take passwords out of the notes. Keep them on the paper check-in sheet instead, and destroy it at hand-back.`));
    return names;
  };
  const saveBtn = el('button', { className: 'ghost', textContent: 'Save notes' });
  saveBtn.onclick = () => save().then(() => jobStatus('Notes saved.')).catch((err) => jobStatus(errText(err)));
  for (const k of Object.keys(boxes)) boxes[k].onchange = () => save().catch(() => undefined);
  view.append(form, el('div', { className: 'toolbar' }, saveBtn), warn);

  // 3. Before you hand it back
  view.append(el('h2', { textContent: '3. Before you hand it back' }));
  const checksBox = el('div');
  const runChecks = el('button', { className: 'run', textContent: r.checks ? 'Run the checks again' : 'Run the hand-back checks' });
  runChecks.onclick = () => run(async () => {
    jobStatus('Taking a second snapshot to compare with the first...');
    await api.jobHandback(id);
    jobStatus('Hand-back checks done.');
    again();
  }, () => api.jobCancel());
  const measure = el('button', { className: 'ghost run', textContent: c.afterScore ? 'Measure speed again' : 'Measure speed now' });
  measure.onclick = () => run(async () => {
    jobStatus('Measuring speed...');
    const m = await api.checkinMeasure(id, 'after');
    jobStatus(`Speed score ${m.beforeScore ? `${m.beforeScore.score} at check-in, ` : ''}${m.afterScore.score} now.`);
    again();
  });
  view.append(
    el('p', { className: 'lead', textContent: `${r.before ? 'Takes a second snapshot and compares it with the one from check-in, then' : 'Without a check-in snapshot the customer\'s files cannot be compared. It still'} checks what is easy to forget: a restart waiting, updates paused, Safe Mode left on, BitLocker paused, the firewall and antivirus, automatic sign-in, tools left installed and settings changed. Changes nothing.` }),
    el('div', { className: 'toolbar' }, runChecks, measure),
    el('p', { className: 'dim', textContent: c.beforeScore ? `Speed score ${c.beforeScore.score} at check-in${c.afterScore ? `, ${c.afterScore.score} now` : ''} (out of 100).` : 'Speed was not measured at check-in.' }),
    checksBox,
  );
  if (r.checks) {
    const n = (lvl) => r.checks.filter((x) => x.level === lvl).length;
    const left = n('problem') + n('attention');
    checksBox.append(el('p', { className: 'lead', textContent: `Checked ${new Date(r.checksAt).toLocaleString()}. ${left ? `${left} to sort out before hand-back.` : 'Nothing left to sort out.'}${n('skipped') ? ` ${n('skipped')} could not be checked.` : ''}` }), resultList(r.checks, { action: jobAction }));
    const inChecks = new Set(r.checks.map((x) => x.id));
    const other = (r.comparison || []).filter((x) => !inChecks.has(x.id));
    if (other.length) {
      const d = el('details', {}, el('summary', { textContent: `Other changes since check-in (${other.length})` }), resultList(other, { goodItems: true }));
      checksBox.append(d);
    }
  }
  if (j.manual.length) {
    const list = el('div', { className: 'ticklist' });
    for (const m of j.manual) {
      const box = el('input', { type: 'checkbox', checked: !!ticks[m.id] });
      box.onchange = () => {
        ticks[m.id] = box.checked;
        save().catch((err) => jobStatus(errText(err)));
      };
      const row = el('div', { className: 'tickrow' }, el('label', { className: 'check' }, box, el('span', { textContent: m.text })));
      if (m.screen) {
        const b = el('button', { className: 'ghost', textContent: 'Open' });
        b.onclick = () => show(m.screen);
        row.append(b);
      }
      list.append(row);
    }
    view.append(el('h2', { textContent: 'Check by hand' }), el('p', { className: 'dim', textContent: 'Ticks are saved as you go and printed on the report.' }), list);
  }

  // 4. Job report
  view.append(el('h2', { textContent: '4. Job report for the customer' }));
  const report = async (how, anchor) => {
    const make = () => run(async () => {
      jobStatus('Building the report...');
      const out = await api.jobReport(id, how);
      jobStatus(how === 'print' ? (out ? 'Sent to the printer.' : 'Printing was cancelled.') : out ? `Report saved to ${out}` : 'Report not saved.');
    });
    let pw;
    try {
      pw = await save();
    } catch (err) {
      return jobStatus(errText(err));
    }
    if (!pw.length) return make();
    // A password in the notes would be printed for the customer: ask before it goes into the report.
    confirmFirst(anchor, { title: 'The notes look like they hold a password', lines: [`${pw.join(', ')} ${pw.length === 1 ? 'seems' : 'seem'} to hold a password or PIN, which would be printed in the report. Take it out of the notes first, unless it is not a password.`], yes: 'Make the report anyway', danger: false }, make);
  };
  const pdf = el('button', { className: 'run', textContent: 'Save the report (PDF)' });
  pdf.onclick = () => report('pdf', pdf);
  const print = el('button', { className: 'ghost run', textContent: 'Print the report' });
  print.onclick = () => report('print', print);
  const shop = el('button', { className: 'ghost', textContent: 'Shop details' });
  shop.onclick = () => showHelp();
  const heading = [j.shop.name, j.shop.phone, j.shop.email].filter((x) => x && x.trim()).join(', ');
  view.append(
    el('p', { className: 'lead', textContent: 'One or two pages: the computer, what the customer reported, what you found and did, parts, the checks MendKit ran during the job, the speed score before and after, what changed since check-in, the hand-back checks and the tick list. It holds no passwords and nothing from inside the customer\'s files.' }),
    el('p', { className: 'dim', textContent: heading ? `At the top of the report: ${heading}.` : 'No shop name is set, so the report has no heading. Click Shop details and fill in Technician contact.' }),
    el('div', { className: 'toolbar' }, pdf, print, shop),
  );
  for (const f of JOB_EXTRAS) f(view, id, j); // [bench-shop]
  view.scrollTop = 0;
  syncButtons();
}

// ---------- Before and after (simple mode, in the Undo Center) ----------

UNDO_EXTRAS.push(async (view, again) => {
  let s;
  try {
    s = await api.snapshotGet();
  } catch {
    return;
  }
  if (state.screen !== 'undo') return;
  view.append(el('h2', { textContent: 'Before and after' }));
  const box = el('div', { className: 'card up' });
  const take = (call) => run(async () => {
    migSafeStatus('Reading programs, accounts and settings, and listing the files in your folders...');
    const snap = await call();
    migSafeStatus(`Snapshot taken: ${snap.files.toLocaleString()} files.`);
    again();
  }, () => api.jobCancel());
  if (!s.before) {
    const go = el('button', { className: 'run', textContent: 'Take a snapshot' });
    go.onclick = () => take(() => api.snapshotTake(false));
    box.append(
      el('p', { className: 'lead', textContent: 'Before someone works on this computer, or before a big update, take a snapshot. Afterwards, compare: MendKit lists files that went missing, programs and accounts added or removed, and security settings that changed.' }),
      el('div', { className: 'toolbar' }, go),
      el('p', { className: 'dim', textContent: 'It records the names and sizes of your files, never what is inside them, and no passwords. The snapshot stays on this computer until you delete it.' }),
    );
    view.append(box);
    return;
  }
  const cmp = el('button', { className: 'run', textContent: 'Compare with now' });
  cmp.onclick = () => run(async () => {
    migSafeStatus('Taking a second snapshot to compare with the first...');
    const r = await api.snapshotCompare();
    const bad = r.comparison.filter((x) => x.level === 'problem').length;
    migSafeStatus(bad ? `${bad} thing${bad === 1 ? '' : 's'} to look at. Details in the Undo Center.` : 'Compared. Nothing went missing.');
    again();
  }, () => api.jobCancel());
  const redo = el('button', { className: 'ghost run', textContent: 'Take a new snapshot' });
  redo.onclick = () => confirmFirst(redo, { title: 'Replace the snapshot?', lines: ['The new snapshot replaces the one taken earlier, so later comparisons start from now. Anything that has gone missing since the earlier one would no longer show.'], undo: 'The earlier snapshot cannot be brought back.', yes: 'Yes, replace it' }, () => take(() => api.snapshotTake(true)));
  const forget = twoStep('Delete the snapshot', 'Deletes the snapshot and its list of file names from this computer. Your files are not touched.', async () => {
    await api.snapshotForget(true);
    again();
  });
  box.append(el('p', { className: 'lead', textContent: snapLine(s.before) }), el('div', { className: 'toolbar' }, cmp, redo, forget));
  view.append(box);
  if (s.comparison && s.after) {
    const bad = s.comparison.filter((x) => x.level === 'problem' || x.level === 'attention').length;
    view.append(el('p', { className: 'lead', textContent: `Compared ${new Date(s.after.at).toLocaleString()}. ${bad ? `${bad} thing${bad === 1 ? '' : 's'} to look at.` : s.comparison.length ? 'Nothing to worry about.' : 'Nothing changed.'}` }));
    if (s.comparison.length) view.append(resultList(s.comparison));
  }
});

// ---------- Check a copy ----------

api.onCopyCheck((p) => {
  // A progress note can arrive after the result: once the check is over it is ignored.
  if (!copyUi.busy) return;
  let text = '';
  if (p.phase === 'original') text = `Listing the original: ${p.files.toLocaleString()} files so far...`;
  else if (p.phase === 'copy') text = `Listing the copy: ${p.files.toLocaleString()} files so far...`;
  else if (p.phase === 'contents') {
    text = `Comparing contents: ${p.done.toLocaleString()} of ${p.total.toLocaleString()} files (${fmtSize(p.bytesDone)} of ${fmtSize(p.bytesTotal)})...`;
    setProgress(p.bytesTotal ? p.bytesDone / p.bytesTotal : p.total ? p.done / p.total : 0);
  }
  migSafeStatus(text);
  if (copyUi.status && copyUi.status.isConnected) copyUi.status.textContent = text;
});

async function showCopyCheck() {
  const from = state.screen;
  const f = macFrame('Check a copy', 'Compares a folder with a copy of it and lists every file that did not make it across, or arrived different. Use it after copying files by hand, after a backup or a migration, or on files recovered to a USB drive. Only reads both folders: nothing is changed.');
  f.back.onclick = () => show(from === 'search' ? 'migrate' : from);
  f.bar.append(f.back);
  copyUi.status = f.status;
  const row = (which, label) => {
    const shown = el('span', { className: 'path', textContent: copyUi[which] || 'Not chosen yet' });
    const pick = el('button', { className: 'ghost', textContent: copyUi[which] ? 'Change' : 'Choose...' });
    pick.onclick = async () => {
      const p = await api.copyPick(which);
      if (!p) return;
      copyUi[which] = p;
      shown.textContent = p;
      pick.textContent = 'Change';
    };
    return el('tr', {}, el('th', { textContent: label }), el('td', {}, shown), el('td', { className: 'act' }, pick));
  };
  const contents = el('input', { type: 'checkbox', checked: copyUi.contents });
  contents.onchange = () => (copyUi.contents = contents.checked);
  const go = el('button', { className: 'run', textContent: 'Check the copy' });
  f.holder.append(
    el('table', {}, row('original', 'Original folder'), row('copy', 'Folder with the copy')),
    el('label', { className: 'check' }, contents, ' Also compare what is inside each file (slower: reads every file on both sides, but finds copies that are damaged without changing size)'),
    el('div', { className: 'toolbar' }, go),
    el('p', { className: 'dim', textContent: 'For a MendKit backup, choose the folder inside its "files" folder that matches the original, such as files/documents. Names that differ only in capitals, names changed so Windows or a USB drive can hold them, and files kept beside one of the same name as "(restored)" or "(migrated)" count as copied.' }),
  );
  const out = el('div');
  f.holder.append(out);
  go.onclick = () => run(async () => {
    out.replaceChildren();
    f.status.textContent = 'Starting...';
    let r;
    copyUi.busy = true;
    try {
      r = await api.copyCheck(copyUi.original, copyUi.copy, copyUi.contents);
    } catch (err) {
      f.status.textContent = errText(err);
      migSafeStatus(errText(err));
      return;
    } finally {
      copyUi.busy = false;
    }
    setProgress(null);
    copyUi.last = r;
    f.status.textContent = '';
    migSafeStatus(r.headline);
    paintCopyCheck(out, r);
  }, () => api.copyCheckCancel());
  if (copyUi.last && copyUi.last.original === copyUi.original && copyUi.last.copy === copyUi.copy) paintCopyCheck(out, copyUi.last);
  syncButtons();
}

/** The result of Check a copy (split from the check so the screen can be drawn from sample data). */
function paintCopyCheck(out, r) {
  out.replaceChildren(el('div', { className: `result-head ${r.level}` },
    el('div', { className: `icon big ${r.level}`, textContent: ICONS[r.level] }),
    el('div', {}, el('h2', { textContent: r.headline }), el('p', { className: 'lead', textContent: `${r.counts.originalFiles.toLocaleString()} files (${fmtSize(r.counts.originalBytes)}) in the original, ${r.counts.copyFiles.toLocaleString()} in the copy.${r.counts.contentsToCheck ? ` Contents of ${r.counts.contentsChecked.toLocaleString()} compared.` : ''}` }))));
  // Simple mode leaves out the files that are only in the copy unless that is all there is to say.
  const lines = state.mode === 'technician' ? r.lines : r.lines.filter((l) => l.id !== 'extra' || r.lines.length === 1);
  out.append(resultList(lines));
  const bar = el('div', { className: 'result-foot' });
  if (state.mode === 'technician' || r.level !== 'good') {
    const csv = el('button', { className: 'ghost', textContent: 'Save the list (CSV)' });
    csv.onclick = async () => {
      try {
        const file = await api.copyCheckCsv();
        if (file) migSafeStatus(`List saved to ${file}`);
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    bar.append(csv);
  }
  out.append(bar);
}

ALL_TOOLS.push(['Check a copy', 'Compare a folder with a copy of it (a backup, a migration, files copied by hand or recovered to a USB drive) and list every file that is missing or different. Only reads.', () => showCopyCheck()]);
