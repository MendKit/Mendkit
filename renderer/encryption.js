'use strict';
// Drive encryption and recovery key: BitLocker (with the key shown, saved, paused and resumed), FileVault and
// Activation Lock on a Mac, LUKS on Linux. Loaded after app.js and uses its helpers.

async function showEncryption() {
  const f = macFrame('Drive encryption and recovery key', 'Check this before a firmware (BIOS) update, a motherboard or drive repair, a reinstall or moving a drive to another computer. An encrypted drive then asks for its recovery key, and without it the files are gone for good.');
  const again = el('button', { className: 'ghost', textContent: 'Check again' });
  again.onclick = () => showEncryption();
  f.bar.append(again, f.back);
  f.status.textContent = 'Reading the drives...';
  let r;
  try {
    r = await api.encryptionScan();
  } catch (err) {
    f.status.textContent = errText(err);
    return;
  }
  if (!f.holder.isConnected) return;
  paintEncryption(f, r);
}

/** Paints the encryption results (split from the scan so the screen can be checked with sample data). */
function paintEncryption(f, r) {
  f.status.textContent = '';
  if (r.platform === 'win32' && !r.elevated) f.holder.append(adminNotice());
  const keyBox = el('div');
  const showKeys = async (mount, b) => {
    b.disabled = true;
    try {
      const keys = await api.encryptionKeys(mount);
      keyBox.replaceChildren(el('h2', { textContent: `Recovery key for ${mount}` }), el('p', { className: 'dim', textContent: 'When the computer asks for the recovery key it shows a key ID. Match the start of the ID, then type the 48 digits next to it. Anyone with this key can read the drive, so do not leave it on screen.' }));
      for (const k of keys) keyBox.append(el('div', { className: 'card' }, el('div', { className: 'k', textContent: `Key ID ${k.id.replace(/[{}]/g, '')}` }), el('div', { className: 'v mono', textContent: k.password })));
      const hide = el('button', { className: 'ghost', textContent: 'Hide the key' });
      hide.onclick = () => keyBox.replaceChildren();
      keyBox.append(el('div', { className: 'toolbar' }, hide));
      keyBox.scrollIntoView({ behavior: 'smooth' });
    } catch (err) {
      migSafeStatus(errText(err));
    }
    b.disabled = false;
  };
  const button = (c, a) => {
    const mount = c.mount;
    switch (a) {
      case 'show-key': {
        const b = el('button', { className: 'ghost', textContent: 'Show the recovery key' });
        b.onclick = () => showKeys(mount, b);
        return b;
      }
      case 'save-key': {
        const b = el('button', { className: 'ghost', textContent: 'Save the key to a file' });
        b.onclick = async () => {
          try {
            const file = await api.encryptionSaveKey(mount);
            if (file) migSafeStatus(`Recovery key saved to ${file}. Keep it away from the computer, and tell the customer where it is.`);
          } catch (err) {
            migSafeStatus(errText(err));
          }
        };
        return b;
      }
      case 'suspend': {
        const b = el('button', { className: 'ghost run', textContent: 'Pause protection for one restart' });
        b.onclick = () => confirmFirst(b, { title: `Pause BitLocker on ${mount} for one restart?`, lines: ['Do this just before a firmware (BIOS) update or hardware change, so the computer does not ask for the recovery key afterwards. Until the next restart the drive unlocks without checking the security chip.', 'Protection comes back on by itself after one restart.'], undo: 'Resume protection on this screen, or restart once.', yes: 'Yes, pause it', danger: false }, () => run(async () => showResults(await api.encryptionSuspend(mount, true))));
        return b;
      }
      case 'resume': {
        const b = el('button', { className: 'run', textContent: 'Resume protection' });
        b.onclick = () => confirmFirst(b, { title: `Resume BitLocker on ${mount}?`, lines: ['The drive is locked to this computer\'s security chip again, as it was before it was paused.'], undo: 'Pause it again on this screen.', yes: 'Yes, resume it', danger: false }, () => run(async () => showResults(await api.encryptionResume(mount, true))));
        return b;
      }
      case 'add-key': {
        const b = el('button', { className: 'run', textContent: 'Add a recovery key' });
        b.onclick = () => confirmFirst(b, { title: `Add a recovery key to ${mount}?`, lines: ['BitLocker makes a new 48-digit recovery key for this drive. Nothing else changes: the drive still unlocks as it does now.', 'Afterwards, show the key and save it to a USB stick or print it, and give it to the customer.'], undo: 'Undo Center, "Recovery keys MendKit added".', yes: 'Yes, add one', danger: false }, () => run(async () => showResults(await api.encryptionAddKey(mount, true))));
        return b;
      }
      case 'open-msa': {
        const b = el('button', { className: 'ghost', textContent: 'Microsoft account key page' });
        b.onclick = () => api.encryptionOpen('msa');
        return b;
      }
      case 'open-filevault': {
        const b = el('button', { className: 'ghost', textContent: 'Open FileVault settings' });
        b.onclick = () => api.encryptionOpen('filevault');
        return b;
      }
      case 'open-bitlocker': {
        const b = el('button', { className: 'ghost', textContent: 'Open BitLocker settings' });
        b.onclick = () => api.encryptionOpen('bitlocker').catch((err) => migSafeStatus(errText(err)));
        return b;
      }
      case 'restart-admin': {
        if (r.elevated) return '';
        const b = el('button', { className: 'ghost', textContent: 'Restart as administrator' });
        b.onclick = async () => {
          const x = await api.relaunchElevated();
          if (!x.ok) migSafeStatus(x.message);
        };
        return b;
      }
      default:
        return '';
    }
  };
  const list = el('div', { className: 'results' });
  for (const c of r.checks) {
    const acts = c.actions.map((a) => button(c, a)).filter(Boolean);
    list.append(el('div', { className: `result ${c.level}` }, el('div', { className: `icon ${c.level}`, textContent: ICONS[c.level] }), el('div', {}, el('strong', { textContent: c.title }), el('p', { textContent: c.message }), ...(acts.length ? [el('div', { className: 'toolbar' }, ...acts)] : []))));
  }
  f.holder.append(list, keyBox);
  if (r.platform === 'win32') f.holder.append(el('p', { className: 'lead note', textContent: 'Before a BIOS update: save the key, then pause (suspend) protection, then update. After hardware work: check here that protection is back on before the computer goes home.' }));
  syncButtons();
}

/** The Undo Center's section for recovery keys this screen added. */
async function encryptionUndoSection(view) {
  let list = [];
  try {
    list = await api.encryptionAddedKeys();
  } catch {
    return;
  }
  if (!list.length || !view.isConnected) return;
  view.append(el('h2', { textContent: 'Recovery keys MendKit added' }), el('p', { className: 'dim', textContent: 'BitLocker recovery keys added on the Drive encryption screen. Remove one only if the customer does not want it; the drive keeps unlocking as before, but a saved copy of that key stops working.' }));
  const t = el('table');
  for (const k of list) {
    const b = el('button', { className: 'ghost run', textContent: 'Remove' });
    b.onclick = () => confirmFirst(b, { title: `Remove the recovery key MendKit added to ${k.mount}?`, lines: ['A printed or saved copy of that key stops working. If it is the drive\'s only recovery key, the drive has no recovery key again. MendKit will not remove it if it is the only way left to unlock the drive.'], yes: 'Yes, remove it' }, () => run(async () => showResults(await api.encryptionRemoveAddedKey(k.id, true))));
    t.append(el('tr', {}, el('td', {}, el('strong', { textContent: `${k.mount} key ${k.id.replace(/[{}]/g, '').slice(0, 8)}` }), el('br'), el('small', { textContent: `Added ${new Date(k.when).toLocaleString()}` })), el('td', { className: 'act' }, b)));
  }
  view.append(t);
  syncButtons();
}

ALL_TOOLS.push(['Drive encryption and recovery key', 'Before a BIOS update, motherboard or drive repair, or a reinstall: is the drive encrypted (BitLocker, FileVault, LUKS), is there a recovery key, and where is it? Shows and saves the BitLocker key, adds one where none exists, pauses protection for one restart, and checks Activation Lock on a Mac.', () => showEncryption()]);
UNDO_EXTRAS.push(encryptionUndoSection);
