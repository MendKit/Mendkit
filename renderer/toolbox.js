'use strict';
// The repair toolbox: tick repairs in groups and run them in one job, in a fixed order, with a restore
// point (Windows) or snapshot first whenever a ticked repair changes something. Loaded after app.js.

async function showToolbox() {
  const win = state.info.platform === 'win32';
  const f = macFrame('Repair toolbox', `Tick the repairs to run, and MendKit runs them one after another in the order shown. Before any repair that changes something, it saves a ${win ? 'restore point' : 'snapshot'}. Each repair says what it does and how to undo it.`);
  f.bar.append(f.back);
  let groups;
  try {
    groups = await api.toolboxGroups();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!f.holder.isConnected) return;
  paintToolbox(f, groups);
}

/** Paints the groups (split from the read so the screen can be checked with sample data). */
function paintToolbox(f, groups) {
  const win = state.info.platform === 'win32';
  const net = win ? 'restore point' : 'snapshot';
  f.holder.replaceChildren();
  if (!groups.length) {
    f.status.textContent = 'There are no repairs in the toolbox for this system.';
    return;
  }
  const levelTag = { change: 'changes settings', remove: 'deletes something' };
  const picks = [];
  const sum = el('p', { className: 'dim' });
  const refresh = () => {
    const on = picks.filter((p) => p.box.checked);
    const mins = on.reduce((a, p) => a + (p.c.minutes || 1), 0);
    const restart = on.some((p) => p.c.needsRestart);
    sum.textContent = on.length ? `${on.length} ticked, usually about ${mins} minute${mins === 1 ? '' : 's'} in all.${restart ? ' Some need a restart to finish.' : ''}` : 'Nothing ticked yet.';
  };
  const usual = el('button', { className: 'ghost', textContent: 'Tick the usual set' });
  usual.onclick = () => {
    picks.forEach((p) => (p.box.checked = p.c.recommended));
    refresh();
  };
  const none = el('button', { className: 'ghost', textContent: 'Untick all' });
  none.onclick = () => {
    picks.forEach((p) => (p.box.checked = false));
    refresh();
  };
  // The tick helpers share the bar with Back, so the screen opens with one row of buttons, not two.
  f.bar.querySelectorAll('.tb-pick').forEach((n) => n.remove());
  usual.classList.add('tb-pick');
  none.classList.add('tb-pick');
  f.bar.prepend(usual, none);
  if (win && !state.info.elevated) f.holder.append(adminNotice());
  if (state.mode !== 'technician') {
    const tech = el('button', { className: 'ghost', textContent: 'Turn on Technician mode' });
    tech.onclick = async () => {
      await ensureTechnician();
      showToolbox();
    };
    f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: 'The repair toolbox is for technicians: it runs single repairs without a recipe around them. For a guided fix, pick the problem on the Dashboard instead.' }), tech));
  }
  for (const g of groups) {
    f.holder.append(el('h2', { textContent: g.title }), el('p', { className: 'dim', textContent: g.about }));
    const t = el('table');
    for (const c of g.items) {
      const box = el('input', { type: 'checkbox', checked: false });
      box.onchange = refresh;
      picks.push({ c, box });
      // Changes and deletions are marked in amber, as on the Repair screen.
      const tags = [levelTag[c.level], c.needsRestart && 'needs a restart', c.admin && win && !state.info.elevated && 'needs administrator'].filter(Boolean).map((t) => el('span', { className: t === levelTag[c.level] ? 'tag hot' : 'tag', textContent: t }));
      const body = el('td', {}, el('strong', { textContent: c.name }), ...tags, el('br'), el('small', { textContent: c.description }));
      if (c.warn) body.append(el('br'), el('small', { className: 'dim', textContent: c.warn }));
      t.append(el('tr', {}, el('td', { className: 'chk' }, box), body));
    }
    f.holder.append(t);
  }
  const override = el('input', { type: 'checkbox' });
  const go = el('button', { className: 'big run', textContent: 'Run the ticked repairs' });
  go.onclick = () => {
    const chosen = picks.filter((p) => p.box.checked).map((p) => p.c);
    if (!chosen.length) return migSafeStatus('Tick at least one repair to run.');
    const ids = chosen.map((c) => c.id);
    const risky = chosen.filter((c) => c.level === 'change' || c.level === 'remove');
    const start = () => run(async () => showResults(await api.toolboxRun(ids, true, override.checked)));
    if (!risky.length) return start();
    confirmFirst(go, {
      title: `Run ${chosen.length} repair${chosen.length === 1 ? '' : 's'}? ${risky.length} of them change${risky.length === 1 ? 's' : ''} something`,
      lines: [...risky.map((c) => `${c.name}: ${c.warn || 'Changes settings on this computer.'}${c.undo ? (/^Cannot be undone/.test(c.undo) ? ` ${c.undo}` : ` To undo: ${c.undo}`) : ''}`), `MendKit saves a ${net} first. If it cannot be saved, nothing runs${override.checked ? ' (unless "Carry on" is ticked)' : ''}.`],
      undo: `go back to the ${net} saved before the repairs, or use each repair's own undo above.`,
      yes: 'Yes, run them',
    }, start);
  };
  refresh();
  sum.classList.add('run-sum');
  f.holder.append(sum, el('div', { className: 'result-foot run-foot' }, go, el('label', { className: 'switch' }, override, ` Carry on without a ${net} if one cannot be saved`)));
  syncButtons();
}

WIN_TOOLS.unshift(['Repair toolbox', 'Every Windows repair in one list, grouped: system files, Windows Update, the Start menu and Store, network, devices, Office and more. Tick what to run and it runs in order, with a restore point first.', () => showToolbox(), 'all in one repair windows repair tweaking sfc dism wmi winsock store start menu search index firewall reset icon cache']);
MAC_TOOLS.unshift(['Repair toolbox', 'The Mac repairs in one list, grouped: the startup disk, caches, devices and network. Tick what to run and it runs in order, with a snapshot first when something changes.', () => showToolbox(), 'all in one repair fix']);
LINUX_TOOLS.unshift(['Repair toolbox', 'The Linux repairs in one list, grouped: software packages, the disk and startup, devices and network. Tick what to run and it runs in order, with a snapshot first when something changes.', () => showToolbox(), 'all in one repair fix']);
