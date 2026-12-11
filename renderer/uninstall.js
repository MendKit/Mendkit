'use strict';
// The full uninstaller: one program at a time, its own uninstaller, then its leftovers (only clear ones ticked)
// moved to a quarantine kept 30 days. Loaded after app.js and uses its helpers.

const UN_SIZE = (b) => (b === null || b === undefined ? '' : b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= 1048576 ? `${Math.round(b / 1048576)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);

async function showUninstaller() {
  const f = macFrame('Uninstall a program completely', 'Runs a program\'s own uninstaller, then looks for what it left behind: its folders, settings in the registry, startup entries, scheduled tasks, services, firewall rules and shortcuts. Only clear leftovers are ticked; anything another program may share is left unticked. What you remove goes to a quarantine for 30 days, and the Undo Center can put it back.');
  const reload = el('button', { className: 'ghost', textContent: 'Read the list again' });
  reload.onclick = () => showUninstaller();
  f.bar.append(reload, f.back);
  if (state.mode !== 'technician') {
    const tech = el('button', { className: 'ghost', textContent: 'Turn on Technician mode' });
    tech.onclick = async () => {
      await ensureTechnician();
      showUninstaller();
    };
    f.holder.append(el('div', { className: 'notice' }, el('span', { textContent: 'Uninstalling is a technician job.' }), tech));
  }
  f.status.textContent = 'Reading the installed programs...';
  let r;
  try {
    r = await api.uninstallList();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!f.holder.isConnected) return;
  if (r.platform === 'win32' && !r.elevated) f.holder.append(adminNotice());
  f.status.textContent = `${r.programs.length} programs. Search, then click Uninstall beside the one to remove.`;
  const q = el('input', { type: 'search', className: 'text', placeholder: 'Search by name or maker' });
  const sortBy = el('select', { className: 'text', ariaLabel: 'Sort by' }, el('option', { value: 'name', textContent: 'Sort by name' }), el('option', { value: 'size', textContent: 'Largest first' }), el('option', { value: 'date', textContent: 'Newest first' }));
  const t = el('table');
  const work = el('div');
  f.holder.append(el('div', { className: 'toolbar' }, q, sortBy), work, t);
  const paint = () => {
    t.replaceChildren(el('tr', {}, el('th', { textContent: 'Program' }), el('th', { textContent: 'Size' }), el('th', { textContent: 'Installed' }), el('th', { textContent: '' })));
    const words = q.value.trim().toLowerCase();
    const rows = r.programs.filter((p) => !words || `${p.name} ${p.publisher}`.toLowerCase().includes(words));
    rows.sort((a, b) => (sortBy.value === 'size' ? (b.sizeBytes || 0) - (a.sizeBytes || 0) : sortBy.value === 'date' ? String(b.installed || '').localeCompare(String(a.installed || '')) : a.name.localeCompare(b.name)));
    for (const p of rows.slice(0, 400)) {
      const b = el('button', { className: 'ghost run', textContent: 'Uninstall' });
      b.disabled = !!p.blocked || !!p.perUser;
      b.onclick = () => unFlow(work, p, r);
      const tags = [p.shared && el('span', { className: 'tag hot', textContent: 'other programs may need it' }), p.kind === 'driver' && el('span', { className: 'tag', textContent: 'driver or maker\'s tool' }), p.kind === 'security' && el('span', { className: 'tag', textContent: 'security software' }), p.source === 'msi' && el('span', { className: 'tag', textContent: 'Windows Installer' }), p.hive === 'HKCU' && el('span', { className: 'tag', textContent: 'this account only' })].filter(Boolean);
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: p.name }), ...tags, el('br'), el('small', { className: 'dim', textContent: [p.publisher, p.version].filter(Boolean).join(', ') }), ...(p.blocked || p.perUser ? [el('br'), el('small', { className: 'dim', textContent: p.blocked || p.perUser })] : [])), el('td', { textContent: UN_SIZE(p.sizeBytes) }), el('td', { textContent: p.installed || '' }), el('td', { className: 'act' }, b)));
    }
    if (rows.length > 400) t.append(el('tr', {}, el('td', { colSpan: 4, className: 'dim', textContent: `and ${rows.length - 400} more: search to narrow the list.` })));
    syncButtons();
  };
  q.oninput = paint;
  sortBy.onchange = paint;
  paint();
}

function unFlow(work, p, r) {
  work.replaceChildren(el('h2', { textContent: `Uninstall ${p.name}` }));
  const how = r.platform === 'win32' ? `MendKit runs ${p.name}'s own uninstaller${p.source === 'msi' ? ' (Windows Installer)' : ''} in its own window: answer its questions there. It waits up to 15 minutes (5 when quiet), and Cancel in the bottom panel stops the waiting without ending the uninstaller.` : r.platform === 'darwin' ? `MendKit opens ${p.name}'s own uninstaller if it has one; otherwise it moves the app to the Trash, where it can be put back. Quit the app first.` : `MendKit removes the ${p.source === 'flatpak' ? 'Flatpak' : p.source === 'snap' ? 'Snap' : 'package'} ${p.pkg}. If removing it would take other packages with it, nothing is removed and MendKit says which.`;
  work.append(el('p', { textContent: how }));
  if (p.shared) work.append(el('div', { className: 'notice' }, el('span', { textContent: `${p.name} is a runtime or system part that other programs may need. Remove it only if you know nothing uses it; reinstalling the program that needs it puts it back.` })));
  if (p.kind === 'security') work.append(el('div', { className: 'notice info' }, el('span', { textContent: 'Security software often has its own removal tool that removes its drivers too (search the maker\'s site for "removal tool"). Make sure another antivirus, or Microsoft Defender, is on afterwards.' })));
  const quiet = el('input', { type: 'checkbox', checked: false, disabled: !(p.quiet || p.msi) });
  if (r.platform === 'win32') work.append(el('label', { className: 'check' }, quiet, p.quiet || p.msi ? ' Run it quietly, with no questions (the maker\'s own quiet removal)' : ' Quiet removal is not offered by this program'));
  const go = el('button', { className: 'big run danger', textContent: `Uninstall ${p.name}` });
  const out = el('div');
  go.onclick = () => confirmFirst(go, { title: `Uninstall ${p.name}?`, lines: [`Only ${p.name} is uninstalled; nothing else.`, how, 'Afterwards MendKit scans for leftovers and asks before moving any of them.'], undo: r.platform === 'darwin' ? 'put the app back from the Trash.' : 'install it again from its maker; its settings may not come back.', yes: 'Yes, uninstall it' }, () => run(async () => {
    const res = await api.uninstallRun(p.id, quiet.checked, true);
    out.replaceChildren();
    inlineResults(out, res.summary);
    if (!res.gone && r.platform !== 'darwin') {
      out.append(el('div', { className: 'notice' }, el('span', { textContent: `${p.name} is still installed. Its uninstaller may still be open (look on the taskbar), or it was cancelled. When it has finished, scan for leftovers.` })));
    }
    const scan = el('button', { className: 'big run', textContent: 'Scan for leftovers' });
    scan.onclick = () => unLeftovers(out, p);
    out.append(el('div', { className: 'result-foot' }, scan));
    syncButtons();
  }));
  work.append(el('div', { className: 'result-foot' }, go), out);
  work.scrollIntoView({ behavior: 'smooth' });
  syncButtons();
}

async function unLeftovers(out, p) {
  const box = el('div');
  out.querySelectorAll('.un-left').forEach((n) => n.remove());
  box.className = 'un-left';
  out.append(box);
  box.append(el('p', { className: 'lead', textContent: 'Looking for what it left behind. This takes up to a few minutes...' }));
  let r;
  try {
    r = await api.uninstallLeftovers(p.id);
  } catch (err) {
    box.replaceChildren(el('p', { className: 'lead', textContent: errText(err) }));
    return;
  }
  box.replaceChildren();
  if (!r.items.length) {
    box.append(el('div', { className: 'notice good' }, el('span', { textContent: r.folderKnown ? `Nothing of ${p.name} was left behind.` : `Windows did not record where ${p.name} was installed, so only its uninstaller could remove it. Nothing else was looked for.` })));
    return;
  }
  box.append(el('p', { textContent: `${r.items.length} leftover${r.items.length === 1 ? '' : 's'} found. Clear ones are ticked; read the rest before ticking.` }));
  const picks = [];
  const groups = [...new Set(r.items.map((i) => i.group))];
  for (const g of groups) {
    box.append(el('h3', { textContent: g }));
    const t = el('table');
    for (const i of r.items.filter((x) => x.group === g)) {
      const cb = el('input', { type: 'checkbox', checked: i.ticked, disabled: !i.removable });
      if (i.removable) picks.push({ i, cb });
      t.append(el('tr', {}, el('td', { className: 'chk' }, cb), el('td', {}, el('strong', { textContent: i.label }), el('br'), el('small', { textContent: [i.detail, UN_SIZE(i.bytes)].filter(Boolean).join(', ') }), el('br'), el('small', { className: 'dim', textContent: i.why }))));
    }
    box.append(t);
  }
  const go = el('button', { className: 'big run', textContent: 'Move the ticked leftovers to the quarantine' });
  go.onclick = () => {
    const chosen = picks.filter((x) => x.cb.checked).map((x) => x.i);
    if (!chosen.length) return migSafeStatus('Tick at least one leftover, or leave them all.');
    confirmFirst(go, { title: `Move ${chosen.length} leftover${chosen.length === 1 ? '' : 's'} to the quarantine?`, lines: ['Folders and shortcuts are moved, registry keys exported then removed, scheduled tasks and firewall rules saved then removed. Nothing is deleted.', 'They stay in the quarantine for 30 days, then MendKit deletes them.', ...chosen.slice(0, 6).map((i) => `${i.group}: ${i.label}`), chosen.length > 6 ? `and ${chosen.length - 6} more.` : ''], undo: 'Undo Center, "Leftovers in the quarantine", Put back.', yes: 'Yes, move them', danger: false }, () => run(async () => {
      const s = await api.uninstallClean(chosen.map((i) => i.id), true);
      box.replaceChildren();
      inlineResults(box, s);
      box.append(el('p', { className: 'dim', textContent: 'Restart the computer if a service or a program folder was in use.' }));
    }));
  };
  box.append(el('div', { className: 'result-foot' }, go));
  syncButtons();
}

/** Undo Center: leftovers in the quarantine, with Put back. */
async function unUndoSection(view) {
  let list = [];
  try {
    list = await api.uninstallQuarantineList();
  } catch {
    return;
  }
  if (!list.length || !view.isConnected) return;
  view.append(el('h2', { textContent: 'Leftovers in the quarantine' }), el('p', { className: 'dim', textContent: 'What the uninstaller moved aside after a program was removed. Each is kept for 30 days, then deleted. Put back restores it exactly where it was, unless something new is there now.' }));
  const t = el('table');
  for (const rec of list) {
    const b = el('button', { className: 'ghost run', textContent: 'Put back' });
    b.onclick = () => confirmFirst(b, { title: `Put back the leftovers of ${rec.program}?`, lines: [`${rec.count} item${rec.count === 1 ? '' : 's'} go back where they were: folders, registry keys, tasks, services, firewall rules and shortcuts. Anything already in their place is left alone and named in the results.`], yes: 'Yes, put them back', danger: false }, () => run(async () => showResults(await api.uninstallPutback(rec.id, true))));
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: rec.program }), el('br'), el('small', { textContent: `${rec.count} item${rec.count === 1 ? '' : 's'}, moved ${new Date(rec.when).toLocaleDateString()}, kept until ${new Date(rec.expires).toLocaleDateString()}` })), el('td', { className: 'act' }, b)));
  }
  view.append(t);
  syncButtons();
}

ALL_TOOLS.push(['Uninstall a program completely', 'Runs a program\'s own uninstaller, then finds what it left behind (folders, registry keys, startup entries, tasks, services, firewall rules, shortcuts) and moves the clear leftovers to a quarantine kept 30 days. On a Mac it also clears the app\'s Library folders; on Linux the package and its settings folders.', () => showUninstaller(), 'uninstall remove program leftovers revo bulk crap uninstaller appcleaner remove app clean registry']);
UNDO_EXTRAS.push(unUndoSection);
