'use strict';
// System information: specs, Windows activation and product key, saved Wi-Fi networks and their passwords,
// the installed software list and a driver backup. Loaded after app.js and uses its helpers.
// The product key and passwords appear only after a click, and only on this screen: they are never
// written to the bottom panel, the log or the job history.

async function showSysinfo() {
  const f = macFrame('System information', `Everything to write down before a reinstall or for the job card: the hardware, ${state.info.platform === 'win32' ? 'the Windows licence, ' : ''}saved Wi-Fi networks and their passwords, and the installed software. Changes nothing.`);
  const saveSpecs = el('button', { className: 'ghost', textContent: 'Save as a text file' });
  saveSpecs.onclick = async () => {
    try {
      const p = await api.sysinfoSaveSpecs();
      if (p) f.status.textContent = `Saved to ${p}.`;
    } catch (err) {
      f.status.textContent = errText(err);
    }
  };
  f.bar.append(saveSpecs, f.back);
  f.status.textContent = 'Reading this computer. This takes up to a minute...';
  const win = state.info.platform === 'win32';
  const [specs, activation, wifi] = await Promise.all([api.specs().catch(() => []), win ? api.sysinfoActivation().catch(() => null) : null, api.sysinfoWifi().catch((err) => ({ networks: [], note: errText(err) }))]);
  if (!f.holder.isConnected) return;
  paintSysinfo(f, { platform: state.info.platform, specs, activation, wifi, programs: null });
  let programs;
  try {
    programs = await api.sysinfoPrograms();
  } catch (err) {
    programs = { count: 0, bySource: {}, error: errText(err) };
  }
  if (f.holder.isConnected) paintPrograms(f.holder.querySelector('#sysPrograms'), programs);
}

/** A value shown only after a click, with Copy and Hide. `get` returns { value, note }. */
function revealCell(label, get) {
  const cell = el('td', { className: 'act' });
  const btn = el('button', { className: 'ghost', textContent: label });
  const out = el('span', { className: 'secret' });
  const hide = () => {
    out.textContent = '';
    cell.replaceChildren(btn);
  };
  btn.onclick = async () => {
    btn.disabled = true;
    let r;
    try {
      r = await get();
    } catch (err) {
      r = { value: null, note: errText(err) };
    }
    btn.disabled = false;
    if (!r.value) {
      cell.replaceChildren(btn, el('br'), el('small', { className: 'dim', textContent: r.note || 'Nothing to show.' }));
      return;
    }
    out.textContent = r.value;
    const copy = el('button', { className: 'ghost', textContent: 'Copy' });
    copy.onclick = async () => {
      await navigator.clipboard.writeText(r.value);
      copy.textContent = 'Copied';
      setTimeout(() => (copy.textContent = 'Copy'), 1500);
    };
    const h = el('button', { className: 'ghost', textContent: 'Hide' });
    h.onclick = hide;
    cell.replaceChildren(el('code', {}, out), ' ', copy, h, ...(r.note ? [el('br'), el('small', { className: 'dim', textContent: r.note })] : []));
  };
  cell.append(btn);
  return cell;
}

const specTable = (rows) => {
  const t = el('table', { className: 'spec' });
  for (const r of rows) t.append(el('tr', {}, el('th', { textContent: r.k }), el('td', { textContent: r.v })));
  return t;
};

/** Paints the screen (split from the reads so it can be checked with sample data). */
function paintSysinfo(f, d) {
  f.holder.replaceChildren();
  const win = d.platform === 'win32';
  f.status.textContent = `${win ? 'Passwords and the product key appear' : 'Passwords appear'} only when you click Show, and are never saved in MendKit's logs.`;

  if (win && d.activation) {
    const a = d.activation;
    f.holder.append(el('h2', { textContent: 'Windows licence' }));
    const t = specTable([{ k: 'Windows', v: a.product }, { k: 'Activation', v: a.status }, { k: 'Licence', v: a.licence }, ...(a.keyEnds ? [{ k: 'Key ends in', v: a.keyEnds }] : []), { k: 'Key in the firmware', v: a.firmwareKey ? 'Yes: Windows activates by itself after a reinstall of the same edition' : 'No' }]);
    const keyRow = el('tr', {}, el('th', { textContent: 'Product key' }));
    keyRow.append(
      revealCell('Show product key', async () => {
        const k = await api.sysinfoProductKey();
        if (!k || (!k.installed && !k.firmware)) return { value: null, note: 'No product key could be read.' };
        const value = [k.installed && `Installed: ${k.installed}`, k.firmware && k.firmware !== k.installed && `In the firmware: ${k.firmware}`].filter(Boolean).join('   ');
        const note = k.installedGeneric ? 'The installed key is a generic key that is the same on every computer with this edition. It is not this computer\'s own licence: Windows activates from a digital licence or the firmware instead, so there is nothing more to write down.' : '';
        return { value, note };
      }),
    );
    t.append(keyRow);
    f.holder.append(t);
    if (a.note) f.holder.append(el('p', { className: `lead note ${a.level === 'problem' ? 'bad' : ''}`, textContent: a.note }));
  }

  f.holder.append(el('h2', { textContent: 'Saved Wi-Fi networks' }));
  const nets = (d.wifi && d.wifi.networks) || [];
  if (!nets.length) f.holder.append(el('p', { className: 'dim', textContent: (d.wifi && d.wifi.note) || 'No saved Wi-Fi networks were found.' }));
  else {
    if (d.platform === 'darwin') f.holder.append(el('p', { className: 'dim', textContent: 'macOS asks for the Mac\'s own password before it shows a Wi-Fi password.' }));
    const t = el('table');
    for (const n of nets) {
      const cell = n.hasPassword ? revealCell('Show password', async () => {
        const r = await api.sysinfoWifiPassword(n.name);
        return { value: r.password, note: r.note };
      }) : el('td', { className: 'act dim', textContent: 'No password' });
      t.append(el('tr', {}, el('td', {}, el('strong', { textContent: n.name }), ...(n.security ? [el('br'), el('small', { textContent: n.security })] : [])), cell));
    }
    f.holder.append(t);
  }

  f.holder.append(el('h2', { textContent: 'Installed software' }));
  const progBox = el('div', { id: 'sysPrograms' });
  f.holder.append(progBox);
  paintPrograms(progBox, d.programs);

  if (win) {
    f.holder.append(el('h2', { textContent: 'Drivers' }), el('p', { className: 'dim', textContent: 'Copies every driver that did not come with Windows (graphics, sound, network, printer and the like) to the "MendKit Driver Backup" folder in Public Documents. After a reinstall, Put back backed-up drivers in the repair toolbox installs them again.' }));
    if (!state.info.elevated) f.holder.append(adminNotice());
    const b = el('button', { className: 'run', textContent: 'Back up the drivers' });
    b.disabled = !state.info.elevated;
    b.onclick = () => run(async () => showResults(await api.sysinfoDriverBackup()));
    f.holder.append(el('div', { className: 'toolbar' }, b));
  }

  if (d.specs && d.specs.length) {
    f.holder.append(el('h2', { textContent: 'Hardware' }));
    for (const s of d.specs) f.holder.append(el('h3', { textContent: s.title }), specTable(s.rows));
  }
  syncButtons();
}

function paintPrograms(box, p) {
  if (!box) return;
  box.replaceChildren();
  if (!p) {
    box.append(el('p', { className: 'dim', textContent: 'Reading the installed software...' }));
    return;
  }
  if (p.error || !p.count) {
    box.append(el('p', { className: 'dim', textContent: p.error || 'The list of installed software could not be read.' }));
    return;
  }
  const parts = Object.entries(p.bySource || {}).map(([k, v]) => `${v} from ${k}`);
  const save = el('button', { className: 'ghost', textContent: 'Save as a spreadsheet' });
  save.onclick = async () => {
    try {
      const path = await api.sysinfoSavePrograms();
      if (path) migSafeStatus(`Saved to ${path}.`);
    } catch (err) {
      migSafeStatus(errText(err));
    }
  };
  box.append(el('p', { textContent: `${p.count} programs and packages${parts.length > 1 ? ` (${parts.join(', ')})` : ''}. The spreadsheet lists each one with its version, publisher and install date, to check against after a reinstall.` }), el('div', { className: 'toolbar' }, save));
}

ALL_TOOLS.push(['System information', 'The hardware, saved Wi-Fi networks and their passwords, a list of all installed software and, on Windows, the licence and product key: everything to save before a reinstall or for the job card.', () => showSysinfo(), 'product key licence license activation serial wifi password network key specs inventory installed programs list export csv drivers backup']);
