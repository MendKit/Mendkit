'use strict';
// Virus removal (one guided job) and Sign-in help. Loaded after app.js and uses its helpers (el, api, run,
// macFrame, confirmFirst, showResults, adminNotice, migSafeStatus, errText, ensureTechnician, syncButtons).

const VSTATE = { pending: 'To do', running: 'Running', waiting: 'Waiting for you', done: 'Done', skipped: 'Skipped', failed: 'Did not finish' };
const VLEVEL = { pending: 'info', running: 'info', waiting: 'attention', done: 'good', skipped: 'skipped', failed: 'problem' };
const OUTCOME_WORD = { quarantined: 'quarantined', removed: 'removed', cleaned: 'put back', blocked: 'blocked', left: 'left', failed: 'could not be removed', reported: 'reported' };

/** Results of a step, shown in the job's own screen (the job stays on screen between steps). */
function inlineResults(holder, s) {
  if (!s || !s.steps) return;
  const box = el('div', { className: 'results vr-inline' });
  for (const st of s.steps) {
    const f = st.friendly || { level: st.status === 'ok' ? 'good' : 'problem', title: st.name, message: st.note || st.status };
    box.append(el('div', { className: `result ${f.level}` }, el('div', { className: `icon ${f.level}`, textContent: ICONS[f.level] }), el('div', {}, el('strong', { textContent: f.title }), el('p', { textContent: f.message }))));
  }
  holder.append(box);
}

function findingList(found, opts = {}) {
  const ul = el('ul', { className: 'found' });
  for (const f of found.slice(0, opts.max || 40)) ul.append(el('li', { textContent: `${f.source}: ${f.name}${f.where && f.where !== f.name ? ` (${f.where})` : ''}, ${OUTCOME_WORD[f.outcome] || f.outcome}${f.why && opts.why !== false ? `. ${f.why}` : ''}` }));
  if (found.length > (opts.max || 40)) ul.append(el('li', { textContent: `and ${found.length - (opts.max || 40)} more (the summary lists them all)` }));
  return ul;
}

async function showVirus(lastRun) {
  const f = macFrame('Virus removal', 'One guided job, in the order a technician works: a safety point, a record of what starts with the computer, the built-in scanner, second opinions, remote access programs, hijacked settings and the browsers, then a before-and-after summary for the job report and the customer. Every step says what it does first and can be skipped.');
  f.bar.append(f.back);
  let p;
  try {
    p = await api.virusPlan();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!f.holder.isConnected) return;
  if (p.platform === 'win32' && !p.elevated) f.holder.append(adminNotice());
  if (state.mode !== 'technician') {
    const tech = el('button', { className: 'ghost', textContent: 'Turn on Technician mode' });
    tech.onclick = async () => {
      await ensureTechnician();
      showVirus();
    };
    f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: 'Virus removal is a technician job: it installs scanners, restarts the computer for the offline scan and removes programs. Turn on Technician mode to run it.' }), tech));
  }
  if (p.job && !p.job.finished) return paintVirusJob(f, p, lastRun);
  paintVirusPreview(f, p);
}

/** The preview: every step, what it runs and what it may change, ticked or not. Nothing runs from here. */
function paintVirusPreview(f, p) {
  if (p.job && p.job.finished) f.holder.append(el('div', { className: 'notice info' }, el('span', { textContent: `The last job finished ${new Date(p.job.finished).toLocaleString()}. Its before-and-after summary is in Reports. Start a new job below.` })));
  f.holder.append(el('h2', { textContent: 'The plan' }), el('p', { className: 'dim', textContent: 'Untick a step to leave it out. Each one asks again before it runs, and any step can be skipped later with a reason, which goes into the report.' }));
  const picks = [];
  const t = el('table');
  for (const s of p.steps) {
    const box = el('input', { type: 'checkbox', checked: s.defaultOn, disabled: s.id === 'summary' });
    picks.push({ s, box });
    const tags = [s.restarts && el('span', { className: 'tag hot', textContent: 'restarts the computer' }), s.how === 'outside' && el('span', { className: 'tag', textContent: 'runs in its own window' }), s.how === 'review' && el('span', { className: 'tag', textContent: 'you choose what goes' }), s.homeUseOnly && el('span', { className: 'tag', textContent: 'check licence for business use' }), ...s.tools.filter((x) => !x.installed).map((x) => el('span', { className: 'tag', textContent: `installs ${x.name}` }))].filter(Boolean);
    t.append(el('tr', {}, el('td', { className: 'chk' }, box), el('td', {}, el('strong', { textContent: s.title }), ...tags, el('span', { className: 'tag', textContent: `about ${s.minutes} min` }), el('br'), el('small', { textContent: s.about }), el('br'), el('small', { className: 'dim', textContent: s.preview }))));
  }
  f.holder.append(t);
  const go = el('button', { className: 'big run', textContent: 'Start the job' });
  go.onclick = () => {
    const chosen = picks.filter((x) => x.box.checked).map((x) => x.s.id);
    if (chosen.length < 2) return migSafeStatus('Tick at least one step besides the summary.');
    const start = async (replace) => {
      try {
        await api.virusStart(chosen, replace);
        showVirus();
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    if (p.job && !p.job.finished) confirmFirst(go, { title: 'Start a new job?', lines: ['The job already under way is set aside: its steps so far stay in Reports, but its summary will not be written.'], yes: 'Yes, start a new job', danger: false }, () => start(true));
    else start(false);
  };
  f.holder.append(el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Quarantine, never delete: each tool is used in the way that keeps a copy (Defender, Malwarebytes, AdwCleaner and ESET quarantine; ClamAV findings and loose remote-access files go to MendKit\'s quarantine, which the Undo Center can put back). Nothing from Kaspersky is used.' }));
  syncButtons();
}

function paintVirusJob(f, p, lastRun) {
  const job = p.job;
  const steps = p.steps.filter((s) => job.chosen.includes(s.id));
  const next = job.chosen.find((id) => !['done', 'skipped', 'failed'].includes((job.steps[id] || {}).state));
  f.status.textContent = `Job started ${new Date(job.started).toLocaleString()}. ${steps.filter((s) => ['done', 'skipped', 'failed'].includes((job.steps[s.id] || {}).state)).length} of ${steps.length} steps finished.`;
  if (job.offline && !job.offline.read) {
    const rd = el('button', { className: 'big run', textContent: 'Read the offline scan result' });
    rd.onclick = () => run(async () => showVirus(await api.virusOfflineResult()));
    f.holder.append(el('div', { className: 'notice info' }, el('span', { textContent: `The offline scan was started ${new Date(job.offline.startedAt).toLocaleString()}. Once the computer has restarted and you are signed in again, read its result: MendKit takes it from Defender's history.` }), rd));
  }
  for (const s of steps) {
    const rec = job.steps[s.id] || { state: 'pending', found: [], notes: [] };
    const lvl = VLEVEL[rec.state] || 'info';
    const body = el('div', {}, el('strong', { textContent: s.title }), el('span', { className: 'tag', textContent: VSTATE[rec.state] || rec.state }));
    if (rec.skipReason) body.append(el('p', { className: 'dim', textContent: `Skipped: ${rec.skipReason}` }));
    for (const n of rec.notes || []) if (n) body.append(el('p', { className: 'dim', textContent: n }));
    if (rec.found && rec.found.length && rec.state !== 'waiting') body.append(findingList(rec.found, { why: false, max: 8 }));
    const card = el('div', { className: `result ${lvl} vr-step` }, el('div', { className: `icon ${lvl}`, textContent: ICONS[lvl] }), body);
    f.holder.append(card);
    if (s.id === next) {
      body.append(el('p', { textContent: s.about }), el('p', { className: 'dim', textContent: s.preview }));
      if (lastRun && lastRun.summary) inlineResults(body, lastRun.summary);
      virusStepActions(body, s, rec, p);
    }
  }
  const leave = el('button', { className: 'ghost', textContent: 'Abandon this job' });
  leave.onclick = () => confirmFirst(leave, { title: 'Abandon this job?', lines: ['MendKit forgets this job. Nothing on the computer changes, and the steps already run stay in Reports, but no before-and-after summary is written.'], yes: 'Yes, abandon it', danger: false }, async () => {
    await api.virusAbandon();
    showVirus();
  });
  f.holder.append(el('div', { className: 'result-foot' }, leave));
  syncButtons();
}

/** The buttons for the step whose turn it is. */
function virusStepActions(body, s, rec, p) {
  const bar = el('div', { className: 'result-foot' });
  body.append(bar);
  const again = (r) => showVirus(r);
  const skip = el('button', { className: 'ghost', textContent: 'Skip this step' });
  skip.onclick = () => {
    const reason = el('input', { className: 'text', placeholder: 'Why it is skipped (goes into the report)' });
    const ok = el('button', { className: 'run', textContent: 'Skip it' });
    ok.onclick = async () => {
      try {
        await api.virusSkip(s.id, reason.value);
        again();
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    bar.after(el('div', { className: 'notice info' }, el('span', {}, el('strong', { textContent: 'Skip this step?' }), el('p', { textContent: 'Say why in a few words, for example "Customer declined" or "Another antivirus is installed".' }), reason), ok));
    reason.focus();
  };
  const runStep = (label, lines, danger) => {
    const b = el('button', { className: 'big run', textContent: label });
    b.onclick = () => confirmFirst(b, { title: `${s.title}: run it now?`, lines, yes: 'Yes, run it', danger: !!danger }, () => run(async () => again(await api.virusRun(s.id, true))));
    return b;
  };
  if (s.id === 'summary') {
    const b = el('button', { className: 'big run', textContent: 'Write the before-and-after summary' });
    b.onclick = () => run(async () => {
      const r = await api.virusSummary();
      showResults(r.summary);
      $('#view').append(el('div', { className: 'notice info' }, el('span', { textContent: 'This summary is in Reports, and in the job report of the open check-in. Save customer report (PDF) above gives the owner a copy.' })));
    });
    bar.append(b);
    return;
  }
  if (s.id === 'offline') {
    const b = el('button', { className: 'big run danger', textContent: 'Restart into the offline scan' });
    b.onclick = () => confirmFirst(b, { title: 'Restart the computer now for the offline scan?', lines: ['The computer restarts straight away, with no further warning, and scans for about 15 minutes before Windows starts. Save and close every open file and program first.', 'Afterwards, sign in, open MendKit and come back to Virus removal: the job continues from here and reads the result from Defender\'s history.'], yes: 'Yes, restart now' }, () => run(async () => again(await api.virusOfflineStart(true))));
    bar.append(b, skip);
    return;
  }
  if (rec.state === 'waiting') return virusWaiting(body, bar, s, rec, skip, again);
  if (['remote', 'hijack', 'browser'].includes(s.id)) {
    const b = el('button', { className: 'big run', textContent: 'Scan' });
    b.onclick = () => virusReviewScan(body, s);
    bar.append(b, skip);
    return;
  }
  bar.append(runStep(s.id === 'safety-net' && (rec.notes || []).some(Boolean) ? 'Try again' : 'Run this step', [s.preview], false), skip);
}

/** Steps that wait for the technician: a scanner's own window, or findings to choose from. */
function virusWaiting(body, bar, s, rec, skip, again) {
  if (s.id === 'malwarebytes') {
    const b = el('button', { className: 'big run', textContent: 'Read Malwarebytes\' report' });
    b.onclick = () => run(async () => again({ job: await api.virusMbamRead() }));
    bar.append(b, skip);
    return;
  }
  if (s.id === 'eset') {
    const n = el('input', { className: 'text', type: 'number', min: 0, value: 0, ariaLabel: 'Number of detections' });
    const cleaned = el('input', { type: 'checkbox', checked: true });
    const names = el('input', { className: 'text', placeholder: 'Names of what it found (optional)' });
    const b = el('button', { className: 'big run', textContent: 'Record ESET\'s results' });
    b.onclick = async () => {
      try {
        await api.virusRecord('eset', { eset: { found: Number(n.value), cleaned: cleaned.checked, names: names.value } });
        again();
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    body.insertBefore(el('div', { className: 'form' }, el('label', { className: 'field' }, el('span', { textContent: 'Detections ESET found' }), n), el('label', { className: 'field' }, el('span', { textContent: 'What they were' }), names), el('label', { className: 'check' }, cleaned, ' ESET cleaned or quarantined all of them')), bar);
    bar.append(b, skip);
    return;
  }
  // AdwCleaner and ClamAV: the findings, then quarantine or leave.
  body.insertBefore(el('p', { textContent: `${rec.found.length} found. Read each one; ask the owner about anything they may use.` }), bar);
  const picks = [];
  const t = el('table');
  for (const fd of rec.found) {
    const box = el('input', { type: 'checkbox', checked: true });
    picks.push({ fd, box });
    t.append(el('tr', {}, el('td', { className: 'chk' }, ...(s.id === 'clamav' ? [box] : [])), el('td', {}, el('strong', { textContent: fd.name }), el('br'), el('small', { textContent: fd.where }))));
  }
  body.insertBefore(t, bar);
  const q = el('button', { className: 'big run', textContent: s.id === 'adwcleaner' ? 'Quarantine what AdwCleaner found' : 'Quarantine the ticked files' });
  q.onclick = () => {
    const files = picks.filter((x) => x.box.checked).map((x) => x.fd.where);
    if (s.id === 'clamav' && !files.length) return migSafeStatus('Tick at least one file, or choose Leave them.');
    confirmFirst(q, { title: s.id === 'adwcleaner' ? 'Let AdwCleaner quarantine everything it found?' : `Quarantine ${files.length} file${files.length === 1 ? '' : 's'}?`, lines: [s.id === 'adwcleaner' ? 'AdwCleaner moves each item into C:\\AdwCleaner\\Quarantine. Its own Quarantine screen can put any of them back. Close the browsers first; some items finish at the next restart.' : 'Each file is moved into MendKit\'s quarantine folder, not deleted. Undo Center, Quarantined files, puts any of them back.'], undo: s.id === 'adwcleaner' ? 'open AdwCleaner, Quarantine, tick the item and Restore.' : 'Undo Center, Quarantined files, Put back.', yes: 'Yes, quarantine', danger: false }, () => run(async () => again(s.id === 'adwcleaner' ? await api.virusAdwClean(true) : await api.virusClamQuarantine(files, true))));
  };
  const keep = el('button', { className: 'ghost', textContent: 'Leave them' });
  keep.onclick = () => confirmFirst(keep, { title: 'Leave everything that was found?', lines: ['Each item stays where it is and is listed in the summary as found and left, with the reason that you chose to leave it.'], yes: 'Yes, leave them', danger: false }, async () => {
    try {
      await api.virusFinishStep(s.id);
      again();
    } catch (err) {
      migSafeStatus(errText(err));
    }
  });
  bar.append(q, keep, skip);
}

/**
 * Remote access programs, hijacked settings and browser items: the same scans and removals as their own screens
 * (with their own questions and undo), shown here so the job carries on, and recorded for the summary.
 */
async function virusReviewScan(body, s) {
  const panel = el('div', { className: 'vr-review' });
  body.querySelectorAll('.vr-review').forEach((n) => n.remove());
  body.append(panel);
  panel.append(el('p', { className: 'lead mig-status', textContent: 'Scanning...' }));
  const status = panel.firstChild;
  const record = async (data, summary) => {
    try {
      await api.virusRecord(s.id, data);
      showVirus(summary ? { summary } : undefined);
    } catch (err) {
      status.textContent = errText(err);
    }
  };
  try {
    if (s.id === 'remote') {
      const r = await api.remoteScan();
      const found = r.findings.map((x) => ({ name: x.name, where: [...x.installed.map((i) => i.location || i.name), ...x.files].slice(0, 2).join('; ') }));
      if (!r.findings.length) return record({ found: [], acted: [] });
      status.textContent = `${r.findings.length} remote access program${r.findings.length === 1 ? '' : 's'} found. Tick the ones nobody here set up.`;
      const picks = r.findings.map((x) => ({ x, box: el('input', { type: 'checkbox', disabled: x.builtin || !r.canRemove }) }));
      const t = el('table');
      for (const { x, box } of picks) t.append(el('tr', {}, el('td', { className: 'chk' }, box), el('td', {}, el('strong', { textContent: x.name }), ...(x.running.length ? [el('span', { className: 'tag hot', textContent: 'running now' })] : []), el('br'), el('small', { textContent: [...x.installed.map((i) => `Installed: ${i.name}`), ...x.files.map((p) => `File: ${p}`)].slice(0, 3).join('. ') }))));
      panel.append(t);
      const go = el('button', { className: 'big run', textContent: r.canRemove ? 'Remove the ticked programs' : 'Record and carry on' });
      go.onclick = () => {
        const chosen = picks.filter((p) => p.box.checked).map((p) => p.x);
        if (!chosen.length || !r.canRemove) return record({ found, acted: r.canRemove ? [] : r.findings.map((x) => ({ name: x.name, where: found.find((y) => y.name === x.name).where, outcome: 'reported', why: 'Removal is not built for this system: remove it with its own uninstaller.' })) });
        confirmFirst(go, { title: `Remove ${chosen.length} program${chosen.length === 1 ? '' : 's'}?`, lines: ['Each is closed, its service stopped and turned off, its own uninstaller run, and loose program files moved to MendKit\'s quarantine.', ...chosen.map((c) => c.name)], undo: 'reinstall the program; quarantined files go back from the Undo Center.', yes: 'Yes, remove them' }, () => run(async () => {
          const sum = await api.remoteRemove(chosen.map((c) => c.id), true);
          const acted = chosen.map((c) => {
            const mine = sum.steps.filter((st) => st.command.endsWith(`-${c.id}`) || st.command.includes(`-${c.id}-`));
            const bad = mine.find((st) => st.status !== 'ok' && !/^stop-/.test(st.command));
            const q = mine.some((st) => /^quarantine/.test(st.command) && st.status === 'ok');
            return { name: c.name, where: found.find((y) => y.name === c.name).where, outcome: bad ? 'failed' : q && !mine.some((st) => /uninstall/.test(st.command)) ? 'quarantined' : 'removed', why: bad ? bad.friendly.message : undefined };
          });
          await record({ found, acted }, sum);
        }));
      };
      panel.append(el('div', { className: 'result-foot' }, go));
    } else if (s.id === 'hijack') {
      const r = await api.hijackScan();
      const all = r.checks.flatMap((c) => c.findings.filter((fd) => fd.level === 'problem' || fd.level === 'attention').map((fd) => ({ ...fd, check: c.name })));
      const found = all.map((fd) => ({ name: fd.title, where: fd.check }));
      if (!all.length) return record({ found: [], acted: [] });
      status.textContent = `${all.length} setting${all.length === 1 ? '' : 's'} to look at. Clear problems are ticked for you.`;
      const picks = [];
      for (const fd of all) {
        const box = el('input', { type: 'checkbox', checked: !!fd.ticked, disabled: !fd.fix });
        if (fd.fix) picks.push({ fd, box });
        panel.append(el('div', { className: `result ${fd.level}` }, el('div', { className: 'chk' }, box), el('div', {}, el('strong', { textContent: fd.title }), el('p', { textContent: fd.message }), ...(fd.fix ? [el('small', { className: 'dim', textContent: fd.fixLabel || 'Put this back' })] : [el('small', { className: 'dim', textContent: 'Reported only: the text says what to do by hand.' })]))));
      }
      const go = el('button', { className: 'big run', textContent: 'Put back the ticked settings' });
      const reported = all.filter((fd) => !fd.fix).map((fd) => ({ name: fd.title, where: fd.check, outcome: 'reported', why: `MendKit reports this but does not change it: ${fd.message}` }));
      go.onclick = () => {
        const chosen = picks.filter((p) => p.box.checked);
        if (!chosen.length) return record({ found, acted: reported });
        confirmFirst(go, { title: `Put back ${chosen.length} setting${chosen.length === 1 ? '' : 's'}?`, lines: [...chosen.slice(0, 8).map((p) => p.fd.title), 'Close the browsers first. On a work or school computer, check with its IT department before changing proxy or DNS settings.'], undo: 'Undo Center, "Hijacked settings put back".', yes: 'Yes, put them back', danger: false }, () => run(async () => {
          const sum = await api.hijackFix(chosen.map((p) => p.fd.id), true);
          const acted = chosen.map((p, i) => {
            const st = sum.steps.find((x) => x.command === `hijack-fix-${i}`) || sum.steps[i];
            return { name: p.fd.title, where: p.fd.check, outcome: st && st.status === 'ok' ? 'cleaned' : 'failed', why: st && st.status !== 'ok' ? st.friendly.message : undefined };
          });
          await record({ found, acted: [...acted, ...reported] }, sum);
        }));
      };
      panel.append(el('div', { className: 'result-foot' }, go));
    } else {
      const r = await api.browserScan();
      const items = [];
      for (const pr of r.profiles) {
        for (const x of pr.extensions) items.push({ kind: 'ext', profile: pr.id, browser: `${pr.browser}: ${pr.name}`, id: x.id, name: `Extension: ${x.name}`, tick: x.sideloaded && !x.forced, why: [x.sideloaded && 'not from the store', x.forced && 'forced in from outside', !x.enabled && 'turned off'].filter(Boolean).join(', ') });
        if (pr.notifications.length) items.push({ kind: 'notif', profile: pr.id, browser: `${pr.browser}: ${pr.name}`, name: `${pr.notifications.length} site(s) allowed to show notifications`, tick: true, why: pr.notifications.slice(0, 3).join(', ') });
      }
      for (const fo of r.forces) items.push({ kind: 'force', id: fo.id, browser: fo.browser, name: fo.kind === 'policy' ? `${fo.browser} policy` : `${fo.browser} extension installed by another program`, tick: false, why: fo.concerns.join(', ') || 'no sign of adware', disabled: !fo.removable });
      const found = items.map((x) => ({ name: x.name, where: x.browser }));
      if (!items.length) return record({ found: [], acted: [] });
      const open = [...new Set(r.profiles.filter((x) => x.running).map((x) => x.browser))];
      status.textContent = `${items.length} item${items.length === 1 ? '' : 's'} in the browsers.${open.length ? ` Close ${open.join(' and ')} first: changes are only made while a browser is closed.` : ''}`;
      const picks = items.map((x) => ({ x, box: el('input', { type: 'checkbox', checked: x.tick, disabled: !!x.disabled }) }));
      const t = el('table');
      for (const { x, box } of picks) t.append(el('tr', {}, el('td', { className: 'chk' }, box), el('td', {}, el('strong', { textContent: x.name }), el('br'), el('small', { textContent: `${x.browser}${x.why ? `. ${x.why}` : ''}` }))));
      panel.append(t);
      const go = el('button', { className: 'big run', textContent: 'Clean the ticked items' });
      go.onclick = () => {
        const chosen = picks.filter((p) => p.box.checked).map((p) => p.x);
        if (!chosen.length) return record({ found, acted: [] });
        const pick = { extensions: chosen.filter((x) => x.kind === 'ext').map((x) => ({ profile: x.profile, id: x.id })), notifications: [...new Set(chosen.filter((x) => x.kind === 'notif').map((x) => x.profile))], forces: chosen.filter((x) => x.kind === 'force').map((x) => x.id) };
        confirmFirst(go, { title: `Clean ${chosen.length} item${chosen.length === 1 ? '' : 's'}?`, lines: ['Extensions go to MendKit\'s quarantine with their saved data; settings files are copied first. If the browser syncs, remove an extension in its other computers too.'], undo: 'Undo Center puts extensions and settings back.', yes: 'Yes, clean them', danger: false }, () => run(async () => {
          const sum = await api.browserClean(pick);
          const acted = chosen.map((x) => {
            const st = sum.steps.find((y) => y.command === (x.kind === 'force' ? `force-${x.id}` : `browser-${x.profile}`));
            return { name: x.name, where: x.browser, outcome: st && st.status === 'ok' ? 'removed' : 'failed', why: st && st.status !== 'ok' ? st.friendly.message : undefined };
          });
          await record({ found, acted }, sum);
        }));
      };
      panel.append(el('div', { className: 'result-foot' }, go));
    }
  } catch (err) {
    status.textContent = errText(err);
  }
  syncButtons();
}

// ---------------------------------------------------------------------------------------------------------
// Sign-in help
// ---------------------------------------------------------------------------------------------------------

async function showSignin() {
  const f = macFrame('Sign-in help', 'For an owner who cannot get into their own computer or account. Only the ways the owner is meant to use: Microsoft\'s and Apple\'s own recovery pages, an administrator resetting a local account on this computer, a password reset disk, and a spare administrator account as a safety net. MendKit never bypasses sign-in or reads a password.');
  f.bar.append(f.back);
  let r;
  try {
    r = await api.signinInfo();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!f.holder.isConnected) return;
  if (state.mode !== 'technician') {
    const tech = el('button', { className: 'ghost', textContent: 'Turn on Technician mode' });
    tech.onclick = async () => {
      await ensureTechnician();
      showSignin();
    };
    f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: 'Resetting passwords and adding accounts is for technicians, with the owner\'s confirmation recorded first. The recovery pages below work in any mode.' }), tech));
  }
  // Official recovery for online accounts.
  for (const g of r.guides) {
    if (g.id === 'apple' && r.platform !== 'darwin') {
      f.holder.append(el('details', {}, el('summary', { textContent: g.title }), signinGuide(g)));
      continue;
    }
    f.holder.append(el('h2', { textContent: g.title }), signinGuide(g));
  }
  f.holder.append(el('h2', { textContent: 'Accounts on this computer' }));
  if (r.problem) f.holder.append(el('p', { className: 'dim', textContent: r.problem }));
  if (r.platform === 'win32' && !r.elevated) f.holder.append(adminNotice());
  const t = el('table');
  const work = el('div');
  for (const a of r.accounts) {
    const b = el('button', { className: 'ghost run', textContent: 'Reset its password' });
    b.disabled = !!a.refusal && !/Mac/.test(a.refusal);
    b.onclick = () => signinResetFlow(work, a, r);
    const type = a.source === 'local' ? 'local account' : a.source === 'microsoft' ? 'Microsoft account' : a.source === 'work' ? 'work or school account' : a.source === 'domain' ? 'domain account' : 'unknown';
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: a.name }), ...(a.full ? [el('span', { className: 'dim', textContent: ` ${a.full}` })] : []), el('span', { className: 'tag', textContent: type }), ...(a.admin ? [el('span', { className: 'tag', textContent: 'administrator' })] : []), ...(a.current ? [el('span', { className: 'tag', textContent: 'signed in now' })] : []), ...(!a.enabled ? [el('span', { className: 'tag', textContent: 'turned off' })] : []), ...(a.refusal ? [el('br'), el('small', { className: 'dim', textContent: a.refusal })] : [])), el('td', { className: 'act' }, b)));
  }
  f.holder.append(t, work);
  if (r.platform === 'win32') {
    const disk = el('button', { className: 'ghost', textContent: 'Make a password reset disk' });
    disk.onclick = async () => {
      try {
        await api.signinResetDisk();
        migSafeStatus('Windows\' Forgotten Password Wizard is open. Plug in a USB stick, follow it, and type this account\'s current password when it asks.');
      } catch (err) {
        migSafeStatus(errText(err));
      }
    };
    f.holder.append(el('h2', { textContent: 'Password reset disk' }), el('p', { className: 'dim', textContent: 'For the local account signed in now: a USB stick that resets its password at the sign-in screen if it is forgotten. Windows makes it with its own wizard and asks for the current password. Keep the stick somewhere safe: anyone who has it can get into the account. It does not work for Microsoft accounts.' }), el('div', { className: 'toolbar' }, disk));
  }
  f.holder.append(el('h2', { textContent: 'Safety-net administrator' }), el('p', { className: 'dim', textContent: 'A second administrator account, with a password the owner writes down and keeps away from the computer. If the main account\'s password is lost, the owner signs in with this one and resets it. The Undo Center can remove it.' }));
  const adminBox = el('div');
  if (r.platform === 'darwin') {
    const open = el('button', { className: 'ghost', textContent: 'Open Users & Groups' });
    open.onclick = () => api.signinOpen('accounts');
    adminBox.append(el('ol', { className: 'guide' }, el('li', { textContent: 'Open Users & Groups (button below) and click Add User.' }), el('li', { textContent: 'Choose Administrator, give it a name and a password the owner writes down, and click Create User.' }), el('li', { textContent: 'Record the owner\'s confirmation in the check-in notes.' })), el('div', { className: 'toolbar' }, open));
  } else signinAddAdminForm(adminBox, r);
  f.holder.append(adminBox);
  syncButtons();
}

function signinGuide(g) {
  const box = el('div');
  box.append(el('ol', { className: 'guide' }, ...g.steps.map((x) => el('li', { textContent: x }))), el('p', { className: 'dim', textContent: 'What the provider asks for:' }), el('ul', { className: 'found' }, ...g.proof.map((x) => el('li', { textContent: x }))));
  const bar = el('div', { className: 'toolbar' });
  for (const pg of g.pages) {
    const b = el('button', { className: 'ghost', textContent: pg.label.replace(/^[^:]+: /, '') });
    b.title = pg.url;
    b.onclick = () => api.signinOpen(pg.id);
    bar.append(b);
  }
  box.append(bar);
  return box;
}

/** The owner's confirmation: who asked, and how the technician knows the computer is theirs. No passwords. */
function authForm(r, account, accountName, action, onDone) {
  const owner = el('input', { className: 'text', placeholder: 'Owner\'s full name' });
  const how = el('select', { className: 'text', ariaLabel: 'How ownership was checked' }, el('option', { value: '', textContent: 'How was ownership checked?' }), ...r.checks.map((c) => el('option', { value: c.id, textContent: c.label })));
  const detail = el('input', { className: 'text', placeholder: 'Details (receipt number, ID type seen; never a password)' });
  const tech = el('input', { className: 'text', placeholder: 'Technician' });
  const ci = el('select', { className: 'text', ariaLabel: 'Check-in' }, el('option', { value: '', textContent: 'No check-in' }), ...r.checkins.map((c) => el('option', { value: c.id, textContent: c.label })));
  const save = el('button', { className: 'run', textContent: 'Record the confirmation' });
  const said = el('p', { className: 'dim' });
  save.onclick = async () => {
    try {
      const a = await api.signinAuthorise({ owner: owner.value, check: how.value, detail: detail.value, technician: tech.value, account, accountName, action, checkin: ci.value });
      said.textContent = `Recorded ${new Date(a.when).toLocaleString()}. It goes into the job record with the reset.`;
      [owner, how, detail, tech, ci, save].forEach((x) => (x.disabled = true));
      onDone(a.id);
    } catch (err) {
      said.textContent = errText(err);
    }
  };
  return el('div', { className: 'form' }, el('label', { className: 'field' }, el('span', { textContent: 'Owner' }), owner), el('label', { className: 'field' }, el('span', { textContent: 'Ownership checked by' }), how), el('label', { className: 'field' }, el('span', { textContent: 'Details' }), detail), el('label', { className: 'field' }, el('span', { textContent: 'Technician' }), tech), el('label', { className: 'field' }, el('span', { textContent: 'Check-in' }), ci), el('div', { className: 'result-foot' }, save), said);
}

async function signinResetFlow(work, a, r) {
  work.replaceChildren(el('h2', { textContent: `Reset the password of ${a.name}` }));
  if (r.platform === 'darwin') {
    const open = el('button', { className: 'ghost', textContent: 'Open Users & Groups' });
    open.onclick = () => api.signinOpen('accounts');
    work.append(el('p', { textContent: 'Record the owner\'s confirmation first, then reset it in macOS\'s own settings:' }), authForm(r, a.id, a.name, 'reset', () => undefined), el('ol', { className: 'guide' }, el('li', { textContent: 'Open Users & Groups (button below), click the info button beside the account, then Reset Password.' }), el('li', { textContent: 'Type an administrator\'s password when asked, then the new password twice.' }), el('li', { textContent: 'Tell the owner what happens to the login keychain (below).' })), el('ul', { className: 'found' }, ...r.warnings.map((w) => el('li', { textContent: w }))), el('div', { className: 'toolbar' }, open));
    return;
  }
  work.append(el('p', { className: 'lead', textContent: '1. Record the owner\'s confirmation.' }));
  const step2 = el('div');
  work.append(authForm(r, a.id, a.name, 'reset', async (authId) => {
    step2.replaceChildren(el('p', { className: 'lead', textContent: '2. Tell the owner what becomes unreadable.' }));
    const loss = await api.signinLoss(a.id).catch(() => []);
    step2.append(el('div', { className: 'notice' }, el('span', {}, el('strong', { textContent: 'A reset from another account is not the same as changing the password while signed in.' }), el('ul', { className: 'found' }, ...r.warnings.map((w) => el('li', { textContent: w }))), ...(loss.length ? [el('p', { textContent: `${a.name}'s profile has: ${loss.join(', ')}.` })] : []))));
    const ack = el('input', { type: 'checkbox' });
    const pw = el('input', { className: 'text', type: 'password', autocomplete: 'new-password', placeholder: 'New password' });
    const pw2 = el('input', { className: 'text', type: 'password', autocomplete: 'new-password', placeholder: 'New password again' });
    const go = el('button', { className: 'big run danger', textContent: 'Reset the password' });
    go.onclick = () => {
      if (!ack.checked) return migSafeStatus('Tick the box once the owner has heard what becomes unreadable.');
      confirmFirst(go, { title: `Reset the password of ${a.name}?`, lines: [...r.warnings, 'The new password is passed straight to the system and is not written anywhere by MendKit.'], undo: 'none for what becomes unreadable; the owner can change the password again after signing in.', yes: 'Yes, reset it' }, () => run(async () => {
        try {
          showResults(await api.signinReset(a.id, authId, pw.value, pw2.value, ack.checked, true));
        } finally {
          pw.value = '';
          pw2.value = '';
        }
      }));
    };
    step2.append(el('label', { className: 'check' }, ack, ' The owner understands what becomes unreadable and wants the reset'), el('p', { className: 'lead', textContent: '3. Type the new password twice.' }), el('div', { className: 'form' }, el('label', { className: 'field' }, el('span', { textContent: 'New password' }), pw), el('label', { className: 'field' }, el('span', { textContent: 'Again' }), pw2)), el('div', { className: 'result-foot' }, go));
    syncButtons();
  }), step2);
  work.scrollIntoView({ behavior: 'smooth' });
}

function signinAddAdminForm(box, r) {
  const name = el('input', { className: 'text', placeholder: r.platform === 'linux' ? 'Account name, such as spareadmin' : 'Account name, such as Spare Admin' });
  const full = el('input', { className: 'text', placeholder: 'Full name (optional)' });
  const pw = el('input', { className: 'text', type: 'password', autocomplete: 'new-password', placeholder: 'Password' });
  const pw2 = el('input', { className: 'text', type: 'password', autocomplete: 'new-password', placeholder: 'Password again' });
  const auth = el('div');
  const next = el('button', { className: 'ghost', textContent: 'Next: the owner\'s confirmation' });
  next.onclick = () => {
    if (!name.value.trim()) return migSafeStatus('Type the account name first.');
    name.disabled = true;
    auth.replaceChildren(authForm(r, `new:${name.value.trim().toLowerCase()}`, name.value.trim(), 'add-admin', (authId) => {
      const go = el('button', { className: 'big run', textContent: 'Add the administrator' });
      go.onclick = () => confirmFirst(go, { title: `Add the administrator account ${name.value.trim()}?`, lines: ['A new account with full control of this computer. Write its password down for the owner and keep it away from the computer.'], undo: 'Undo Center, "Accounts MendKit added", Remove (its home folder is kept).', yes: 'Yes, add it', danger: false }, () => run(async () => {
        try {
          showResults(await api.signinAddAdmin(name.value.trim(), full.value, authId, pw.value, pw2.value, true));
        } finally {
          pw.value = '';
          pw2.value = '';
        }
      }));
      auth.append(el('div', { className: 'form' }, el('label', { className: 'field' }, el('span', { textContent: 'Password' }), pw), el('label', { className: 'field' }, el('span', { textContent: 'Again' }), pw2)), el('div', { className: 'result-foot' }, go));
      syncButtons();
    }));
  };
  box.append(el('div', { className: 'form' }, el('label', { className: 'field' }, el('span', { textContent: 'Account name' }), name), el('label', { className: 'field' }, el('span', { textContent: 'Full name' }), full)), el('div', { className: 'toolbar' }, next), auth);
}

/** Undo Center: administrator accounts MendKit added. */
async function signinUndoSection(view) {
  let list = [];
  try {
    list = await api.signinAddedList();
  } catch {
    return;
  }
  if (!list.length || !view.isConnected) return;
  view.append(el('h2', { textContent: 'Accounts MendKit added' }), el('p', { className: 'dim', textContent: 'Safety-net administrator accounts added from Sign-in help. Remove one only if the owner no longer wants it; its home folder is kept.' }));
  const t = el('table');
  for (const rec of list) {
    const b = el('button', { className: 'ghost run', textContent: 'Remove' });
    b.onclick = () => confirmFirst(b, { title: `Remove the account ${rec.name}?`, lines: ['The account can no longer sign in. Its home folder, if it was used, stays on the computer.'], yes: 'Yes, remove it' }, () => run(async () => showResults(await api.signinAddedRemove(rec.id, true))));
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: rec.name }), el('br'), el('small', { textContent: `Added ${new Date(rec.when).toLocaleString()}` })), el('td', { className: 'act' }, b)));
  }
  view.append(t);
  syncButtons();
}

ALL_TOOLS.unshift(['Virus removal', 'One guided job for an infected computer: a safety point, what starts with it, the built-in scanner (and Defender\'s offline scan), second opinions, remote access programs, hijacked settings and the browsers, then a before-and-after summary for the job report and the customer.', () => showVirus(), 'virus malware infected trojan adware pup cleanup removal defender malwarebytes adwcleaner eset clamav rkhunter xprotect quarantine']);
ALL_TOOLS.push(['Sign-in help', 'An owner locked out of their computer or account: Microsoft and Apple account recovery, resetting a local account from another administrator, a password reset disk, and a spare administrator account. With the owner\'s confirmation recorded first.', () => showSignin(), 'forgot password locked out reset password sign in login microsoft account apple id local account administrator reset disk']);
UNDO_EXTRAS.push(signinUndoSection);
