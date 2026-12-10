'use strict';
// Remove preinstalled apps (Windows). Loaded after app.js and uses its helpers.

async function showDebloat() {
  const f = macFrame('Remove preinstalled apps', 'Apps that came with Windows or the computer maker and are rarely wanted: games, news, adverts for other services. Apps that are usually not wanted are ticked; look at the rest. Windows itself, the Store, Edge, security and anything Windows needs are never listed. Removed apps can be installed again from the Undo Center, except the ones Microsoft no longer offers, which say so; for some, MendKit can only search the Store.');
  const scan = el('button', { className: 'big', textContent: 'Find apps' });
  f.bar.append(scan, f.back);
  scan.onclick = async () => {
    scan.disabled = true;
    f.status.textContent = 'Reading the installed apps...';
    let r;
    try {
      r = await api.debloatScan();
    } catch (err) {
      f.status.textContent = errText(err);
      scan.disabled = false;
      return;
    }
    scan.disabled = false;
    scan.textContent = 'Find again';
    paintDebloat(f, r);
  };
}

/** Paints the list (split from the scan so the screen can be checked with sample data). */
function paintDebloat(f, r) {
  f.holder.replaceChildren();
  if (!r.offers.length) {
    f.status.textContent = 'None of the apps MendKit knows as preinstalled extras are on this computer.';
    return;
  }
  const junk = r.offers.filter((o) => o.junk);
  f.status.textContent = `${r.offers.length} preinstalled app${r.offers.length === 1 ? '' : 's'} found, ${junk.length} usually not wanted.`;
  const picks = [];
  const section = (title, lead, list) => {
    if (!list.length) return;
    f.holder.append(el('h2', { textContent: title }), el('p', { className: 'dim', textContent: lead }));
    const t = el('table');
    for (const o of list) {
      const box = el('input', { type: 'checkbox', checked: o.junk });
      picks.push({ o, box });
      const where = [o.user ? 'installed for this account' : '', o.provisioned ? 'installs for new accounts' : ''].filter(Boolean).join(', ');
      const name = el('td', {}, el('strong', { textContent: o.title }), ...(o.gone ? [el('span', { className: 'tag', textContent: 'cannot be installed again' })] : o.store ? [] : [el('span', { className: 'tag', textContent: 'reinstall by Store search' })]), el('br'), el('small', { textContent: `${o.name}${where ? `, ${where}` : ''}` }));
      if (o.note) name.append(el('br'), el('small', { className: 'dim', textContent: o.note }));
      t.append(el('tr', {}, el('td', { className: 'chk' }, box), name));
    }
    f.holder.append(t);
  };
  section('Usually not wanted', 'Games, news, trial and advertising apps. Ticked for you.', junk);
  section('Optional: keep if the customer uses them', 'Useful to some people. Ask before removing.', r.offers.filter((o) => !o.junk));
  const all = el('input', { type: 'checkbox', disabled: !r.admin });
  f.holder.append(el('label', { className: 'switch' }, all, r.admin ? ' Also stop them installing for accounts made from now on' : ' Also stop them installing for new accounts (needs MendKit running as administrator)'));
  const go = el('button', { className: 'big run', textContent: 'Remove selected' });
  go.onclick = () => {
    const chosen = picks.filter((p) => p.box.checked).map((p) => p.o);
    if (!chosen.length) return migSafeStatus('Tick at least one app to remove.');
    const gone = chosen.filter((o) => o.gone);
    const unsure = chosen.filter((o) => !o.gone && !o.store);
    confirmFirst(go, {
      title: `Remove ${chosen.length} app${chosen.length === 1 ? '' : 's'}?`,
      lines: [chosen.slice(0, 12).map((o) => o.title).join(', ') + (chosen.length > 12 ? `, and ${chosen.length - 12} more` : '') + '.', all.checked ? 'They are removed for this account and will not install for accounts made from now on.' : 'They are removed for this account only.', 'Their own data (such as game progress) goes with them.', ...chosen.filter((o) => /only copy/.test(o.note || '')).map((o) => `${o.title}: ${o.note}`), gone.length ? `${gone.map((o) => o.title).join(', ')} cannot be installed again: Microsoft no longer offers ${gone.length === 1 ? 'it' : 'them'}.` : '', unsure.length ? `${unsure.map((o) => o.title).join(', ')}: MendKit can only search the Store for ${unsure.length === 1 ? 'it' : 'them'} afterwards, and Microsoft may no longer offer ${unsure.length === 1 ? 'it' : 'them'}.` : ''],
      undo: 'Undo Center, "Apps MendKit removed": Install again, or Open in the Store.',
      yes: 'Yes, remove them',
    }, () => run(async () => showResults(await api.debloatRemove(chosen.map((o) => o.name), all.checked, true))));
  };
  f.holder.append(el('div', { className: 'result-foot' }, go));
  syncButtons();
}

/** The Undo Center's section for apps this screen removed. */
async function debloatUndoSection(view) {
  if (state.info.platform !== 'win32') return;
  let list = [];
  try {
    list = await api.debloatRemoved();
  } catch {
    return;
  }
  if (!list.length || !view.isConnected) return;
  view.append(el('h2', { textContent: 'Apps MendKit removed' }), el('p', { className: 'dim', textContent: 'Preinstalled apps removed on the Remove preinstalled apps screen. Install again puts back the current version from the Microsoft Store; the app starts fresh.' }));
  const t = el('table');
  for (const a of list) {
    const acts = el('td', { className: 'act' });
    if (a.gone) {
      acts.append(el('small', { className: 'dim', textContent: 'Microsoft no longer offers this app' }));
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: a.title }), el('br'), el('small', { textContent: `Removed ${new Date(a.when).toLocaleString()}` })), acts));
      continue;
    }
    if (a.store) {
      const b = el('button', { className: 'ghost run', textContent: 'Install again' });
      b.onclick = () => run(async () => showResults(await api.debloatReinstall(a.name)));
      acts.append(b);
    }
    const s = el('button', { className: 'ghost', textContent: 'Open in the Store' });
    s.onclick = () => api.debloatOpenStore(a.name).catch((err) => migSafeStatus(errText(err)));
    acts.append(s);
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: a.title }), el('br'), el('small', { textContent: `Removed ${new Date(a.when).toLocaleString()}${a.newAccounts ? ', also for new accounts' : ''}` })), acts));
  }
  view.append(t);
  syncButtons();
}

WIN_TOOLS.push(['Remove preinstalled apps', 'Removes the games, news, trial and advertising apps that came with Windows or the computer maker. Windows, the Store, Edge and security are never listed, and removed apps can be installed again from the Undo Center.', () => showDebloat(), 'bloatware debloat junk crapware uninstall candy crush xbox news solitaire clipchamp']);
UNDO_EXTRAS.push(debloatUndoSection);
