'use strict';
// Hijacked settings: hosts file, proxy, DNS, Defender exclusions, redirected programs, sign-in programs,
// browser shortcuts, root certificates, WMI tasks, SSH keys, cron and ld.so.preload. Loaded after app.js and
// uses its helpers (el, api, run, macFrame, confirmFirst, showResults, adminNotice, migSafeStatus, errText).

const HIJACK_LEVEL_WORD = { good: 'Fine', info: 'For information', attention: 'Look at this', problem: 'Problem', skipped: 'Not checked' };

async function showHijack() {
  const f = macFrame('Hijacked settings', 'Checks the settings adware, fake support callers and some malware change behind the scenes: the hosts file, proxy and DNS servers, antivirus exclusions, programs redirected at start, browser shortcuts with a website added, and more. Scanning changes nothing. You choose what to put back, and every change can be undone.');
  const scan = el('button', { className: 'big', textContent: 'Scan' });
  f.bar.append(scan, f.back);
  if (state.info.platform === 'win32' && !state.info.elevated) f.holder.append(adminNotice());
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Reading the settings. This takes up to a minute...';
    let r;
    try {
      r = await api.hijackScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return;
    }
    scan.disabled = false;
    scan.textContent = 'Scan again';
    paintHijack(f, r);
  };
}

/** Paints the scan results (split from the scan so the screen can be checked with sample data). */
function paintHijack(f, r) {
  f.holder.replaceChildren();
  if (r.platform === 'win32' && !r.elevated) f.holder.append(adminNotice());
  const count = (lvl) => r.checks.filter((c) => c.level === lvl).length;
  const parts = [];
  if (count('problem')) parts.push(`${count('problem')} with a problem`);
  if (count('attention')) parts.push(`${count('attention')} to look at`);
  if (count('skipped')) parts.push(`${count('skipped')} not checked`);
  const fine = r.checks.length - count('problem') - count('attention') - count('skipped');
  if (fine) parts.push(`${fine} fine`);
  f.status.textContent = `${r.checks.length} checks: ${parts.join(', ')}.`;
  const picks = [];
  const order = ['problem', 'attention', 'skipped', 'info', 'good'];
  for (const c of [...r.checks].sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level))) {
    const head = el('div', { className: `result ${c.level}` }, el('div', { className: `icon ${c.level}`, textContent: ICONS[c.level] }), el('div', {}, el('strong', { textContent: c.name }), el('span', { className: 'tag', textContent: HIJACK_LEVEL_WORD[c.level] }), el('p', { textContent: c.message }), el('p', { className: 'about', textContent: c.about })));
    const box = el('div', { className: 'hijack-check' }, head);
    for (const fd of c.findings) {
      const body = el('div', {}, el('strong', { textContent: fd.title }));
      if (fd.admin && r.platform === 'win32' && !r.elevated && fd.fix) body.append(el('span', { className: 'tag', textContent: 'needs administrator' }));
      body.append(el('p', { textContent: fd.message }));
      if (fd.items.length) body.append(el('ul', { className: 'found' }, ...fd.items.slice(0, 30).map((t) => el('li', { textContent: t })), ...(fd.items.length > 30 ? [el('li', { textContent: `and ${fd.items.length - 30} more` })] : [])));
      if (fd.fix) {
        // The tick box sits with the words saying what it will do, under the finding it belongs to.
        const tick = el('input', { type: 'checkbox', checked: fd.ticked, id: `hj-${picks.length}` });
        picks.push({ id: fd.id, box: tick, title: fd.title, label: fd.fixLabel });
        body.append(el('label', { className: 'fix-pick', htmlFor: tick.id }, tick, el('span', { textContent: fd.fixLabel || 'Put this back' })));
      }
      box.append(el('div', { className: `result ${fd.level} finding` }, body));
    }
    f.holder.append(box);
  }
  if (picks.length) {
    const go = el('button', { className: 'big run', textContent: 'Put back selected' });
    go.onclick = () => {
      const chosen = picks.filter((p) => p.box.checked);
      if (!chosen.length) return migSafeStatus('Tick at least one item to put back.');
      confirmFirst(go, {
        title: `Put back ${chosen.length} setting${chosen.length === 1 ? '' : 's'}?`,
        lines: [...chosen.slice(0, 8).map((p) => `${p.title}: ${(p.label || 'put back').replace(/ \(.*\)$/, '').toLowerCase()}.`), chosen.length > 8 ? `and ${chosen.length - 8} more.` : '', 'Close the web browsers first. If this is a work or school computer, check with its IT department before changing proxy or DNS settings.'],
        undo: 'Undo Center, "Hijacked settings put back": each change can be put back on its own.',
        yes: chosen.length === 1 ? 'Yes, put it back' : 'Yes, put them back',
        danger: false,
      }, () => run(async () => showResults(await api.hijackFix(chosen.map((p) => p.id), true))));
    };
    f.holder.append(el('div', { className: 'result-foot' }, go), el('p', { className: 'lead note', textContent: 'Clear problems are ticked for you; look at the rest and tick what nobody here chose. MendKit checks each setting is still what the scan saw before changing it, and keeps the old value so the Undo Center can put it back.' }));
  } else f.holder.append(el('p', { className: 'lead note', textContent: 'Nothing here needs MendKit to change it. Anything listed for information or to look at is explained above, with what to do by hand.' }));
  syncButtons();
}

/** The Undo Center's section for settings this tool put back. */
async function hijackUndoSection(view, again) {
  let list = [];
  try {
    list = await api.hijackUndoList();
  } catch {
    return;
  }
  if (!list.length || !view.isConnected) return;
  view.append(el('h2', { textContent: 'Hijacked settings put back' }), el('p', { className: 'dim', textContent: 'Settings the Hijacked settings check changed. Put one back only if the change broke something the customer uses, such as a work proxy or a chosen DNS service.' }));
  const t = el('table');
  for (const rec of list) {
    const b = el('button', { className: 'ghost run', textContent: 'Put back' });
    // What will be written comes from the record itself, so the technician sees exactly what goes back.
    b.onclick = () => confirmFirst(b, { title: `Put back "${rec.title}"?`, lines: ['This brings back the setting exactly as it was before MendKit changed it, including anything adware had set:', ...(rec.details || [])], yes: 'Yes, put it back', danger: false }, () => run(async () => {
      showResults(await api.hijackUndo(rec.id));
    }));
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: rec.title }), el('br'), el('small', { textContent: `Changed ${new Date(rec.when).toLocaleString()}` })), el('td', { className: 'act' }, b)));
  }
  view.append(t);
  syncButtons();
}

ALL_TOOLS.push(['Hijacked settings', 'Pop-ups that come back, fake sites or antivirus that will not update: checks the hosts file, proxy and DNS servers, antivirus exclusions, programs redirected at start, browser shortcuts with a website added, added root certificates and remote sign-in keys, and puts back the ones you choose.', () => showHijack()]);
UNDO_EXTRAS.push(hijackUndoSection);
