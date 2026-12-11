'use strict';
// Programs (Migrate): a verdict for every installed program, settings rules, copying a program across, learn
// mode and the licences to deactivate. Loaded after app.js and uses its helpers (el, api, run, showResults,
// confirmFirst, twoStep, migSafeStatus, errText, fmtSize, state, show, syncButtons, adminNotice, mig).
// On the old computer the programs are a section of the move report (renderer/moveplus.js, filled by
// src/main/programs.ts through src/main/movehooks.ts); this screen finishes the move on the new computer and
// holds the technician's tools.

const PROG = { plans: new Map() };
const SYS_NAME = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
const progHere = () => state.screen === 'migrate' && mig.role === 'programs';

// [migrate-apps] Shown under the Programs section of the move report (moveplus.js looks this up by section id).
window.MOVE_SECTION_EXTRAS = window.MOVE_SECTION_EXTRAS || {};
window.MOVE_SECTION_EXTRAS.programs = () => {
  const open = el('button', { className: 'ghost', textContent: state.mode === 'technician' ? 'Licences, Office keys, copy checks and learn mode' : 'Licences and Office keys' });
  open.onclick = () => {
    mig.role = 'programs';
    show('migrate');
  };
  return el('div', { className: 'toolbar' }, el('span', { className: 'dim', textContent: 'Programs ticked here are installed on the new computer in Migrate, Programs, and their settings put back there.' }), open);
};

async function renderPrograms(view) {
  view.append(el('p', { className: 'lead', textContent: 'What happens to each program when a computer is moved: reinstalled, copied across, done by hand with the steps, or left behind. Settings for common programs move with them. Passwords and sign-ins never do.' }));
  const incoming = el('div');
  view.append(incoming);
  try {
    const inc = await api.programsIncoming(false);
    if (!progHere()) return;
    if (inc) paintIncoming(incoming, inc);
  } catch (err) {
    incoming.append(el('div', { className: 'notice bad' }, el('span', { textContent: `The programs that arrived could not be read: ${errText(err)}` })));
  }
  view.append(el('h2', { textContent: 'On the old computer' }));
  const send = el('button', { textContent: 'Go to Send' });
  send.onclick = () => {
    mig.role = 'send';
    show('migrate');
  };
  const backup = el('button', { className: 'ghost', textContent: 'Go to Back up to a drive' });
  backup.onclick = () => {
    mig.role = 'backup';
    show('migrate');
  };
  view.append(el('p', { className: 'lead', textContent: 'Programs are part of the move report. Send, Back up to a drive and Copy from an old drive each start with it: every program with what will happen to it, and the settings and data that go with it. Untick anything that should stay behind. Nothing on the old computer is changed.' }), el('div', { className: 'toolbar' }, send, backup));
  view.append(paintLicences());
  if (state.mode === 'technician' && state.info.platform === 'win32') {
    view.append(el('h2', { textContent: 'Copy a program across: what it needs' }));
    paintCopyChecks(view);
  }
  if (state.mode === 'technician') {
    view.append(el('h2', { textContent: 'Learn a program\'s settings' }));
    paintLearn(view);
  }
  syncButtons();
}

// ---------- The old computer: copy checks and licences ----------

function paintCopyChecks(view) {
  const box = el('div');
  const go = el('button', { className: 'ghost', textContent: 'List programs that can be copied across' });
  go.onclick = async () => {
    go.disabled = true;
    box.replaceChildren(el('p', { className: 'lead', textContent: 'Listing the installed programs...' }));
    try {
      const list = await api.programsCopyList();
      if (!progHere()) return;
      if (!list.length) box.replaceChildren(el('p', { className: 'lead note', textContent: 'No program here needs copying across: each one has an installer source, or must be installed by hand.' }));
      else {
        const t = el('table');
        for (const p of list) t.append(copyCheckRow(p));
        box.replaceChildren(el('p', { className: 'lead', textContent: 'These have no installer source. In the move report they can be ticked to copy across; here you can see what each one needs first.' }), t);
      }
    } catch (err) {
      box.replaceChildren(el('div', { className: 'notice bad' }, el('span', { textContent: errText(err) })));
    }
    go.disabled = false;
  };
  view.append(el('div', { className: 'toolbar' }, go), box);
}

function copyCheckRow(p) {
  const body = el('td', {}, el('strong', { textContent: `${p.name}${p.version && !p.name.includes(p.version) ? ` ${p.version}` : ''}` }), el('br'), el('small', { textContent: p.why }));
  const check = el('button', { className: 'ghost', textContent: 'Check what it needs' });
  const out = el('div');
  check.onclick = async () => {
    check.disabled = true;
    out.replaceChildren(el('p', { className: 'dim', textContent: 'Looking at its folder, registry, shortcuts, services, tasks and firewall rules...' }));
    try {
      const c = await api.programsCopyPlan(p.id);
      if (c.refusals.length) out.replaceChildren(el('div', { className: 'notice' }, el('span', { textContent: `It cannot be copied across: ${c.refusals.join(' ')}` })));
      else out.replaceChildren(el('ul', { className: 'found' }, ...[`Program folder: ${c.folder} (${c.files.toLocaleString()} files, ${fmtSize(c.bytes)})`, `Program file to test: ${c.mainExe}`, ...c.folders.map((f) => `Settings folder: ${f}`), `Registry keys: ${c.keys.length}`, ...c.shortcuts.map((s) => `Shortcut: ${s}`), ...c.runs.map((s) => `Starts with Windows: ${s} (switched off at first)`), ...c.tasks.map((s) => `Scheduled task: ${s}`), ...c.firewall.map((s) => `Firewall rule: ${s}`)].map((x) => el('li', { textContent: x }))));
    } catch (err) {
      out.replaceChildren(el('div', { className: 'notice bad' }, el('span', { textContent: errText(err) })));
    }
    check.disabled = false;
  };
  body.append(el('div', { className: 'toolbar' }, check), out);
  return el('tr', {}, body);
}

function paintLicences() {
  const box = el('div', { className: 'card up' });
  box.append(el('h3', { textContent: 'Licences to sign out of or deactivate first' }));
  box.append(el('p', { className: 'lead', textContent: 'Programs licensed to this computer (Adobe, Microsoft 365, QuickBooks, antivirus and others) are listed in the move report as "By hand", with what to do on this computer before it is wiped or handed back, and on the new one afterwards.' }));
  if (state.info.platform === 'win32') {
    const keysBtn = el('button', { className: 'ghost', textContent: 'Show Office product keys' });
    const out = el('div');
    keysBtn.onclick = async () => {
      keysBtn.disabled = true;
      try {
        // Shown on the screen only, on this click; never saved to a log or report.
        const k = await api.officeKeys();
        const hide = el('button', { className: 'ghost', textContent: 'Hide the keys' });
        hide.onclick = () => out.replaceChildren();
        out.replaceChildren(...(k.keys.length ? k.keys.map((x) => el('p', {}, el('strong', { textContent: x.product }), el('br'), x.key ? el('code', { className: 'key', textContent: x.key }) : x.last5 ? el('span', { textContent: `Last five characters: ${x.last5}` }) : el('span', { textContent: 'No key stored on this computer.' }), el('br'), el('small', { className: 'dim', textContent: x.note }))) : [el('p', { className: 'lead', textContent: k.note })]), hide);
      } catch (err) {
        out.replaceChildren(el('p', { className: 'lead', textContent: errText(err) }));
      }
      keysBtn.disabled = false;
    };
    box.append(el('div', { className: 'toolbar' }, keysBtn), out, el('p', { className: 'dim', textContent: 'Office 2003 to 2010 installed from a disc keep their full key, which MendKit can show. Office 2013 and later keep only the last five characters, and Microsoft 365 and other Click-to-Run copies keep none: they activate through the Microsoft account.' }));
  }
  return box;
}

// ---------- The new computer ----------

function paintIncoming(box, inc) {
  box.replaceChildren();
  const when = new Date(inc.from.made).toLocaleString();
  box.append(el('h2', { textContent: `On this computer: programs from ${inc.from.computer}` }), el('p', { className: 'lead', textContent: `Sent from ${SYS_NAME[inc.from.platform] || inc.from.platform} on ${when}. Install the programs first, then put their settings back.` }));
  const refresh = async () => {
    try {
      const again = await api.programsIncoming(true);
      if (progHere()) again ? paintIncoming(box, again) : box.replaceChildren();
    } catch (err) {
      migSafeStatus(errText(err));
    }
  };

  // 1. Reinstall
  if (inc.installs.length) {
    box.append(el('h3', { textContent: '1. Install the programs' }));
    const t = el('table');
    const picks = [];
    for (const i of inc.installs) {
      const b = el('input', { type: 'checkbox', checked: i.ticked, disabled: i.already || !i.source });
      if (!b.disabled) picks.push({ id: i.id, name: i.name, box: b });
      t.append(el('tr', {}, el('td', { className: 'chk' }, b), el('td', {}, el('strong', { textContent: i.name }), el('br'), el('small', { textContent: i.note }))));
    }
    const go = el('button', { className: 'run', textContent: 'Install ticked programs' });
    go.onclick = () => {
      const chosen = picks.filter((p) => p.box.checked);
      if (!chosen.length) return migSafeStatus('Tick at least one program to install.');
      confirmFirst(go, { title: `Install ${chosen.length} program${chosen.length === 1 ? '' : 's'}?`, lines: [chosen.slice(0, 10).map((p) => p.name).join(', ') + (chosen.length > 10 ? ` and ${chosen.length - 10} more` : '') + '.', 'Each is installed from winget, the Microsoft Store, Homebrew, the package manager or Flathub, at its newest version.'], undo: 'Uninstall it from the system\'s own list of installed programs (Settings, Apps on Windows).', yes: 'Yes, install them', danger: false }, () =>
        run(async () => {
          showResults(await api.programsInstall(chosen.map((p) => p.id), true));
          refresh();
        }),
      );
    };
    box.append(t, el('div', { className: 'toolbar' }, go));
  }

  // 2. Settings
  if (inc.restore.length) {
    box.append(el('h3', { textContent: '2. Put their settings back' }));
    const t = el('table');
    const picks = [];
    const word = { ready: 'Ready', 'not-installed': 'Install it first', incompatible: 'Version does not fit', 'unknown-version': 'Version unknown', 'no-place': 'No place for it', nothing: 'Nothing arrived' };
    for (const s of inc.restore) {
      const can = s.status === 'ready' || (s.status === 'unknown-version' && inc.technician);
      const b = el('input', { type: 'checkbox', checked: s.ticked, disabled: !can });
      if (can) picks.push({ s, box: b });
      const body = el('td', {}, el('strong', { textContent: s.name }), ' ', el('span', { className: 'tag', textContent: word[s.status] || s.status }), el('br'), el('small', { textContent: `${s.what.join(', ')}. ${s.why}` }));
      if (s.after) body.append(el('p', { className: 'dim', textContent: `Afterwards: ${s.after}` }));
      t.append(el('tr', {}, el('td', { className: 'chk' }, b), body));
    }
    const go = el('button', { className: 'run', textContent: 'Restore ticked settings' });
    go.onclick = () => {
      const chosen = picks.filter((p) => p.box.checked).map((p) => p.s);
      if (!chosen.length) return migSafeStatus('Tick at least one program whose settings can be restored.');
      const close = [...new Set(chosen.flatMap((s) => s.closeFirst))];
      confirmFirst(go, { title: `Restore settings for ${chosen.length} program${chosen.length === 1 ? '' : 's'}?`, lines: [chosen.map((s) => s.name).join(', ') + '.', 'Settings files already here are replaced, and MendKit keeps a copy of each one first. The customer\'s own data files are never replaced: one with the same name stays, and the arriving one is saved beside it.', close.length ? `Close these programs first: ${close.join(', ')}.` : ''], undo: 'Undo Center, "Program settings and copied programs": puts back exactly what each restore replaced.', yes: 'Yes, restore them' }, () =>
        run(async () => {
          showResults(await api.programsRestore(chosen.map((s) => s.ruleId), true));
          refresh();
        }),
      );
    };
    box.append(t, el('div', { className: 'toolbar' }, go));
  }

  // 3. Copy across
  if (inc.copies.length) {
    box.append(el('h3', { textContent: '3. Copy programs across' }));
    if (!inc.technician) box.append(el('p', { className: 'lead note', textContent: 'Copying a program across needs Technician mode.' }));
    else {
      const t = el('table');
      const picks = [];
      for (const c of inc.copies) {
        const b = el('input', { type: 'checkbox', checked: c.ok, disabled: !c.ok });
        if (c.ok) picks.push({ c, box: b });
        t.append(el('tr', {}, el('td', { className: 'chk' }, b), el('td', {}, el('strong', { textContent: c.name }), el('br'), el('small', { textContent: c.status || 'Arrived, ready to copy across.' }))));
      }
      const go = el('button', { className: 'run', textContent: 'Copy ticked programs across' });
      const after = el('div');
      go.onclick = () => {
        const chosen = picks.filter((p) => p.box.checked).map((p) => p.c);
        if (!chosen.length) return migSafeStatus('Tick at least one program to copy across.');
        confirmFirst(go, { title: `Copy ${chosen.length} program${chosen.length === 1 ? '' : 's'} across?`, lines: [chosen.map((c) => c.name).join(', ') + '.', 'Each program\'s folder, registry settings, shortcuts, scheduled tasks and firewall rules are put in place, with paths changed for this computer. Nothing already here is replaced. Startup entries are switched off at first. Each is started once to test it, then closed.', 'It needs administrator rights. Services and drivers are never copied.'], undo: 'Undo Center, or "Undo this copy" if the test fails: removes exactly what was added.', yes: 'Yes, copy them' }, () =>
          run(async () => {
            const r = await api.programsCopy(chosen.map((c) => c.id), true);
            showResults(r.summary);
            after.replaceChildren(...r.failedTests.map((f) => {
              const u = twoStep(`Undo the copy of ${f.name}`, `Removes exactly what was added for ${f.name}: its files, registry keys and values, shortcuts, tasks and firewall rules. Anything changed since is left alone.`, () => run(async () => showResults(await api.programsUndo(f.recordId, true))));
              return el('div', { className: 'notice' }, el('span', { textContent: `${f.name} did not pass its test start.` }), u);
            }));
          }),
        );
      };
      box.append(t, el('div', { className: 'toolbar' }, go), after);
    }
  }

  // By hand
  if (inc.manual.length) {
    box.append(el('h3', { textContent: 'Done by hand' }));
    const t = el('table');
    for (const m of inc.manual) {
      const body = el('td', {}, el('strong', { textContent: m.name }), el('br'), el('small', { textContent: m.why }));
      if (m.before) body.append(el('p', { className: 'dim', textContent: `Before, on the old computer: ${m.before}` }));
      if (m.after) body.append(el('p', { className: 'dim', textContent: `On this computer: ${m.after}` }));
      t.append(el('tr', {}, body));
    }
    box.append(t);
  }
  const again = el('button', { className: 'ghost', textContent: 'Check again' });
  again.onclick = refresh;
  const clear = twoStep('Delete the received program data', 'Deletes MendKit\'s own copy of what arrived for Programs (the list, settings and copied programs waiting to be put in place). Nothing already restored or installed is touched.', async () => {
    await api.programsClearIncoming(true);
    box.replaceChildren(el('p', { className: 'lead note', textContent: 'The received program data was deleted.' }));
  });
  box.append(el('div', { className: 'toolbar' }, again, clear));
  syncButtons();
}

// ---------- Learn mode ----------

function paintLearn(view) {
  const box = el('div', { className: 'card up' });
  box.append(el('p', { className: 'lead', textContent: 'For a program MendKit has no rule for: start it here, use it for a minute (change a setting, open and close a file), and MendKit lists exactly which folders and registry keys it used. Save the ones that belong to it as your own rule, and later migrations move them too.' }));
  if (state.info.platform === 'win32' && !state.info.elevated) box.append(adminNotice());
  const choice = el('select', { ariaLabel: 'Program to learn' });
  const fill = async () => {
    choice.replaceChildren(el('option', { value: '', textContent: 'Choose a program (Check programs first), or Browse' }));
    try {
      for (const p of await api.programsInstalledList()) choice.append(el('option', { value: p.id, textContent: p.name }));
    } catch {
      /* none yet */
    }
  };
  fill();
  let exe = '';
  const browse = el('button', { className: 'ghost', textContent: 'Browse...' });
  const chosen = el('span', { className: 'dim' });
  browse.onclick = async () => {
    try {
      const f = await api.learnPickExe();
      if (f) {
        exe = f;
        chosen.textContent = f;
        choice.value = '';
      }
    } catch (err) {
      migSafeStatus(errText(err));
    }
  };
  const start = el('button', { className: 'run', textContent: 'Start recording' });
  const out = el('div');
  start.onclick = () => {
    const opts = choice.value ? { programId: choice.value } : { exe };
    if (!opts.programId && !opts.exe) return migSafeStatus('Choose a program from the list, or Browse to its program file.');
    const name = choice.value ? choice.selectedOptions[0].textContent : exe;
    confirmFirst(start, { title: `Record ${name}?`, lines: [state.info.platform === 'win32' ? 'MendKit starts a Windows event trace (built into Windows, nothing is installed), then starts the program. The trace stops when you click Stop, after 10 minutes at most, or if MendKit closes, and its file is deleted once read.' : state.info.platform === 'linux' ? 'MendKit starts the program with strace when it is installed, which lists every file it opens; otherwise it lists the files that change in your settings folders while you use it.' : 'MendKit lists the files that change in your Library folders while you use the program. Close other apps first, so their changes are not mixed in.', 'Use the program for a minute: change a setting, open and close a file. Then close it and click Stop.'], yes: 'Start', danger: false }, async () => {
      try {
        const s = await api.learnStart(opts, true);
        paintRecording(out, s, () => paintRules(rules));
      } catch (err) {
        out.replaceChildren(el('div', { className: 'notice bad' }, el('span', { textContent: errText(err) })));
      }
    });
  };
  const rules = el('div');
  box.append(el('div', { className: 'toolbar' }, choice, browse, start), chosen, out);
  box.append(el('h3', { textContent: 'Your own rules' }), rules);
  paintRules(rules);
  view.append(box);
}

function paintRecording(out, s, saved) {
  const stop = el('button', { className: 'big', textContent: 'Stop' });
  const cancel = el('button', { className: 'ghost', textContent: 'Cancel' });
  const clock = el('span', { className: 'lead' });
  const t0 = Date.now();
  const timer = setInterval(() => {
    if (!clock.isConnected) return clearInterval(timer);
    const sec = Math.floor((Date.now() - t0) / 1000);
    clock.textContent = ` Recording ${s.name}: ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')} (stops by itself after ${s.minutes} minutes)`;
  }, 1000);
  cancel.onclick = async () => {
    clearInterval(timer);
    await api.learnCancel();
    out.replaceChildren(el('p', { className: 'lead note', textContent: 'Stopped. Nothing was kept.' }));
  };
  stop.onclick = async () => {
    clearInterval(timer);
    out.replaceChildren(el('p', { className: 'lead', textContent: 'Reading what the program did. A long recording takes a minute or two...' }));
    try {
      paintLearned(out, await api.learnStop(), saved);
    } catch (err) {
      out.replaceChildren(el('div', { className: 'notice bad' }, el('span', { textContent: errText(err) })));
    }
  };
  out.replaceChildren(el('div', { className: 'notice info' }, el('span', { textContent: 'Use the program now, then close it.' }), clock, stop, cancel));
}

function paintLearned(out, r, saved) {
  out.replaceChildren();
  out.append(el('p', { className: 'lead', textContent: `${r.name}: ${r.places.length} places it used, after leaving out ${r.noise.toLocaleString()} reads and writes by the system itself${r.kind === 'changes' ? ' (from the files that changed while it ran, so other programs\' changes can be mixed in: names that match it come first)' : ''}.` }));
  if (!r.places.length) return out.append(el('p', { className: 'lead note', textContent: 'Nothing that belongs to the program was seen. Use it longer, change a setting, and try again.' }));
  const t = el('table');
  const picks = [];
  r.places.forEach((p, i) => {
    const b = el('input', { type: 'checkbox', checked: p.savable && p.named && (p.wrote || p.kind === 'key'), disabled: !p.savable });
    picks.push({ i, box: b });
    t.append(el('tr', {}, el('td', { className: 'chk' }, b), el('td', {}, el('strong', { textContent: p.place }), ' ', el('span', { className: 'tag', textContent: p.wrote ? 'written' : 'read' }), p.named ? el('span', { className: 'tag', textContent: 'its name' }) : '', el('br'), el('small', { textContent: p.note || `${p.writes} writes, ${p.reads} reads. For example: ${p.examples.slice(0, 2).join(', ')}` }))));
  });
  const name = el('input', { type: 'text', className: 'text', value: r.name, ariaLabel: 'Name of the rule' });
  const save = el('button', { textContent: 'Save as my rule' });
  save.onclick = async () => {
    try {
      const s = await api.learnSave(picks.filter((p) => p.box.checked).map((p) => p.i), name.value);
      migSafeStatus(`Saved the rule "${s.name}". Later migrations move these settings too.`);
      saved();
    } catch (err) {
      migSafeStatus(errText(err));
    }
  };
  out.append(t, el('div', { className: 'toolbar' }, name, save), el('p', { className: 'lead note', textContent: 'Tick only what belongs to this program. Folders that hold passwords or sign-ins cannot be ticked, and are never moved.' }));
}

async function paintRules(box) {
  box.replaceChildren();
  let r;
  try {
    r = await api.rulesList();
  } catch (err) {
    return box.append(el('p', { className: 'lead', textContent: errText(err) }));
  }
  box.append(el('p', { className: 'dim', textContent: `MendKit has ${r.builtIn} rules of its own. Yours are kept in its data folder and used in every migration from this computer.` }));
  for (const p of r.problems) box.append(el('div', { className: 'notice' }, el('span', { textContent: p })));
  const t = el('table');
  for (const rule of r.mine) {
    const del = twoStep('Delete', `Deletes your rule "${rule.name}" from MendKit. Nothing on the computer is changed.`, async () => {
      await api.rulesDelete(rule.id, true);
      paintRules(box);
    });
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: rule.name }), el('br'), el('small', { textContent: rule.places.join(', ') })), el('td', { className: 'act' }, del)));
  }
  if (r.mine.length) box.append(t);
  const exp = el('button', { className: 'ghost', textContent: 'Export' });
  exp.onclick = async () => {
    try {
      const x = await api.rulesExport();
      if (x) migSafeStatus(`Exported ${x.count} rule${x.count === 1 ? '' : 's'} to ${x.file}`);
    } catch (err) {
      migSafeStatus(errText(err));
    }
  };
  const imp = el('button', { className: 'ghost', textContent: 'Import' });
  imp.onclick = async () => {
    try {
      const x = await api.rulesImport();
      if (x) {
        migSafeStatus(`Imported ${x.added.length} rule${x.added.length === 1 ? '' : 's'}.${x.refused.length ? ` Not imported: ${x.refused.join('; ')}` : ''}`);
        paintRules(box);
      }
    } catch (err) {
      migSafeStatus(errText(err));
    }
  };
  box.append(el('div', { className: 'toolbar' }, exp, imp));
}

// ---------- Undo Center ----------

async function programsUndoSection(view) {
  let list = [];
  try {
    list = await api.programsUndoList();
  } catch {
    return;
  }
  if (!list.length || !view.isConnected) return;
  view.append(el('h2', { textContent: 'Program settings and copied programs' }), el('p', { className: 'dim', textContent: 'Settings Migrate restored, and programs it copied across. Putting one back changes only what MendKit wrote; anything changed since is left alone.' }));
  const t = el('table');
  for (const rec of list) {
    const b = el('button', { className: 'ghost run', textContent: rec.kind === 'copy' ? 'Remove' : 'Put back' });
    b.onclick = () => confirmFirst(b, { title: rec.kind === 'copy' ? `Remove ${rec.title}?` : `Put back what "${rec.title}" replaced?`, lines: [rec.kind === 'copy' ? 'Removes exactly what was added: its files, registry keys and values, shortcuts, scheduled tasks and firewall rules. Files it wrote since, and anything changed since, are left alone.' : 'Settings files go back to the copies MendKit kept, files it added are removed, and registry values go back to what they were. Anything changed since is left alone.', rec.details.join(', ') + '.', ...(rec.problems.length ? [`MendKit will not use this record: ${rec.problems[0]}.`] : [])], yes: rec.kind === 'copy' ? 'Yes, remove it' : 'Yes, put it back' }, () =>
      run(async () => showResults(await api.programsUndo(rec.id, true))),
    );
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: rec.title }), el('br'), el('small', { textContent: `${new Date(rec.when).toLocaleString()}, ${rec.details.join(', ')}${rec.status === 'in-progress' ? ', stopped part-way' : ''}` })), el('td', { className: 'act' }, b)));
  }
  view.append(t);
  syncButtons();
}

UNDO_EXTRAS.push(programsUndoSection);
