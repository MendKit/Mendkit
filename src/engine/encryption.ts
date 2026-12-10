/**
 * Drive encryption and the recovery key, checked before hardware or firmware work. A BitLocker drive asks
 * for its 48-digit recovery key after a firmware update, a motherboard repair or a drive moved to another
 * computer; without the key the customer's files are gone. A FileVault Mac needs a password or its recovery
 * key, Activation Lock needs the Apple Account, and a LUKS drive needs its passphrase.
 *
 * src/main/encryption.ts reads the computer; this file turns what it read into plain-language results with
 * the action that helps, and builds the PowerShell for the few changes (pause and resume protection, add a
 * recovery key, remove the key MendKit added). No Electron here, so it is tested anywhere.
 */
import { CommandDef, Level } from './types';

export interface WinProtector {
  type: string;
  id: string;
}

export interface WinVolume {
  mount: string;
  /** OperatingSystem, Data or FixedData */
  type: string;
  /** FullyEncrypted, FullyDecrypted, EncryptionInProgress, DecryptionInProgress, EncryptionPaused ... */
  status: string;
  /** On, Off or Unknown */
  protection: string;
  percent: number;
  method: string;
  /** Locked or Unlocked */
  lock: string;
  autoUnlock: boolean;
  protectors: WinProtector[];
  /** Restarts left before protection resumes by itself, while paused. */
  suspendCount?: number | null;
}

export interface EncryptionFacts {
  platform: 'win32' | 'darwin' | 'linux';
  elevated: boolean;
  win?: {
    /** Without administrator rights: the BitLocker state Explorer shows for each fixed drive (1 on, 2 off, 3 encrypting, 4 decrypting, 5 paused, 6 locked). */
    quick: { mount: string; state: number }[];
    /** With administrator rights. */
    volumes: WinVolume[] | null;
    /** Windows' own record of the key being saved to an account (BitLocker Management log). */
    backups: { when: string; text: string }[];
    microsoftAccount: boolean;
    workAccount: boolean;
    domain: boolean;
  };
  mac?: {
    filevault: 'on' | 'off' | 'encrypting' | 'decrypting' | 'unknown';
    percent: number | null;
    recovery: string[] | null;
    activationLock: boolean | null;
    appleSilicon: boolean;
    t2: boolean;
  };
  linux?: {
    luks: { device: string; mapper: string | null; mount: string | null; size: string }[] | null;
    tpmUnlock: string[];
    crypttab: string[];
  };
}

export type EncAction = 'show-key' | 'save-key' | 'add-key' | 'suspend' | 'resume' | 'open-msa' | 'open-filevault' | 'open-bitlocker' | 'restart-admin';

/**
 * HELD FOR THIS RELEASE. MendKit's BitLocker actions (show the recovery key, save it to a file, pause and
 * resume protection, add a recovery key, remove the key MendKit added) stay switched off until they have been
 * tested on a real BitLocker laptop. The read-only drive encryption status stays, and FileVault and LUKS are
 * not affected. While this is false the screen leaves the buttons out (shownChecks), offers Windows' own
 * BitLocker settings instead, and the main process refuses every one of those actions (refuseHeldBitLocker).
 * To turn them back on, set this to true; the tests check both ways.
 */
export const BITLOCKER_ACTIONS_ON = false;

/** The actions the switch above holds back. */
export const BITLOCKER_HELD_ACTIONS: EncAction[] = ['show-key', 'save-key', 'suspend', 'resume', 'add-key'];

export const BITLOCKER_HELD_TEXT = 'MendKit\'s BitLocker buttons are switched off in this version until they have been tested on more BitLocker computers. Use Windows\' own BitLocker settings instead.';

/** Refuses a held BitLocker action. Called first by every one of them in the main process. */
export function refuseHeldBitLocker(on = BITLOCKER_ACTIONS_ON): void {
  if (!on) throw new Error(BITLOCKER_HELD_TEXT);
}

/**
 * The checks as the screen shows them. While the BitLocker actions are held, their buttons are left out, the
 * text says what to do in Windows instead, and a button opens Windows' BitLocker settings.
 */
export function shownChecks(checks: EncCheck[], on = BITLOCKER_ACTIONS_ON): EncCheck[] {
  if (on) return checks;
  return checks.map((c) => {
    const message = c.message.replace(' Showing and saving the key needs MendKit running as administrator.', ' To save it, use Windows\' BitLocker settings: Back up your recovery key.');
    const held = c.actions.filter((a) => BITLOCKER_HELD_ACTIONS.includes(a));
    if (!held.length) return { ...c, message };
    const how = held.includes('add-key')
      ? `To add one, open Terminal as administrator and type: manage-bde -protectors -add ${c.mount ?? 'C:'} -RecoveryPassword. Then save it with Back up your recovery key in Windows' BitLocker settings.`
      : held.includes('resume')
        ? 'Resume it in Windows\' BitLocker settings (Resume protection), or restart once if it was paused for one restart.'
        : `In Windows' BitLocker settings, Back up your recovery key saves or prints it${held.includes('suspend') ? ', and Suspend protection pauses it before a firmware update. Check here afterwards that protection is back on' : ''}.`;
    return { ...c, message: `${message} ${how}`, actions: [...c.actions.filter((a) => !held.includes(a)), 'open-bitlocker'] };
  });
}

export interface EncCheck {
  id: string;
  level: Level;
  title: string;
  message: string;
  /** Drive letter or volume the actions apply to. */
  mount?: string;
  actions: EncAction[];
}

const WIN_STATE: Record<number, string> = { 1: 'encrypted', 2: 'not encrypted', 3: 'being encrypted', 4: 'being decrypted', 5: 'encrypted, protection paused', 6: 'encrypted and locked' };

/** True when a Windows volume holds data that is encrypted (fully, or part-way). */
const encrypted = (v: WinVolume) => !/FullyDecrypted/i.test(v.status);
const hasRecovery = (v: WinVolume) => v.protectors.some((p) => /RecoveryPassword/i.test(p.type));
/** Encrypted, but with no key yet: "waiting for activation" on device encryption. */
const clearKey = (v: WinVolume) => encrypted(v) && !v.protectors.length;

function windowsChecks(f: EncryptionFacts): EncCheck[] {
  const w = f.win!;
  const out: EncCheck[] = [];
  if (!w.volumes) {
    for (const q of w.quick) {
      const word = WIN_STATE[q.state];
      if (!word) continue;
      out.push({ id: `quick:${q.mount}`, level: q.state === 2 ? 'info' : 'attention', title: `${q.mount} is ${word}`, message: q.state === 2 ? 'Files on this drive can be read in any computer. Nothing to save before hardware work.' : 'This drive is protected by BitLocker. Before a firmware update, a motherboard repair or moving the drive, make sure the recovery key is saved. Showing and saving the key needs MendKit running as administrator.', mount: q.mount, actions: q.state === 2 ? [] : ['restart-admin', 'open-msa'] });
    }
    if (!out.length) out.push({ id: 'quick', level: 'skipped', title: 'Drive encryption', message: 'The encryption state could not be read. Restart MendKit as administrator to see it.', actions: ['restart-admin'] });
    return out;
  }
  const backedUp = w.backups.length > 0;
  for (const v of w.volumes) {
    const sys = /OperatingSystem/i.test(v.type);
    const name = `${v.mount}${sys ? ' (Windows drive)' : ''}`;
    if (!encrypted(v)) {
      out.push({ id: `vol:${v.mount}`, level: 'info', title: `${name} is not encrypted`, message: 'Files on this drive can be read in any computer. Nothing to save before hardware work. If this is a laptop, mention to the customer that encryption protects their files if it is lost or stolen.', mount: v.mount, actions: [] });
      continue;
    }
    if (/^Locked$/i.test(v.lock.trim())) {
      out.push({ id: `vol:${v.mount}`, level: 'attention', title: `${name} is locked`, message: 'The drive is encrypted and locked, so its files cannot be read. Unlock it in File Explorer with its password or recovery key before working on it.', mount: v.mount, actions: ['open-msa'] });
      continue;
    }
    if (clearKey(v)) {
      out.push({ id: `vol:${v.mount}`, level: 'info', title: `Encryption on ${name} is waiting to be switched on`, message: 'The drive is encrypted but not locked yet (device encryption waits for someone to sign in with a Microsoft account). Files can still be read if the drive is moved, and no recovery key is needed.', mount: v.mount, actions: [] });
      continue;
    }
    if (/EncryptionInProgress|DecryptionInProgress/i.test(v.status)) {
      const enc = /Encryption/i.test(v.status);
      out.push({ id: `vol:${v.mount}:progress`, level: 'info', title: `${name} is being ${enc ? 'encrypted' : 'decrypted'}: ${Math.round(v.percent)}%`, message: 'Leave the computer on and plugged in until it finishes. It carries on after a restart.', mount: v.mount, actions: [] });
    }
    if (!hasRecovery(v)) {
      out.push({ id: `vol:${v.mount}:nokey`, level: 'problem', title: `${name} has no recovery key`, message: sys ? 'The drive is encrypted, but no recovery key exists. If the security chip ever refuses to unlock it (after a firmware update, a motherboard repair or a hardware fault), nothing can get the files back. Add a recovery key now, then save it.' : 'The drive is encrypted, but no recovery key exists. If its password or key file is lost, or the drive stops unlocking by itself, nothing can get the files back. Add a recovery key now, then save it.', mount: v.mount, actions: ['add-key'] });
      continue;
    }
    const paused = /Off/i.test(v.protection);
    if (paused) {
      const n = v.suspendCount;
      out.push({ id: `vol:${v.mount}:paused`, level: 'attention', title: `Protection is paused on ${name}`, message: `The drive is encrypted but unlocks without checking${n ? `, for ${n} more restart${n === 1 ? '' : 's'}` : n === 0 ? ' until protection is resumed' : ''}. That is right during a firmware update. Resume protection before the computer goes back to the customer.`, mount: v.mount, actions: ['resume', 'show-key', 'save-key'] });
    } else {
      out.push({
        id: `vol:${v.mount}:key`,
        level: backedUp ? 'good' : 'attention',
        title: `${name} is encrypted and has a recovery key`,
        message: backedUp
          ? 'Windows recorded saving the key to an account (listed below). Before firmware or hardware work, make sure the customer can get to it, or save a copy now. Pause protection for one restart before a firmware update.'
          : `MendKit found no record on this computer of the key being saved to an account. That does not prove it was not saved${w.microsoftAccount ? ' (this computer is signed in with a Microsoft account, which usually keeps it)' : ''}. Save a copy now, or check account.microsoft.com/devices/recoverykey while signed in as the customer.`,
        mount: v.mount,
        // Pausing for a number of restarts only exists for the Windows drive; a data drive would stay paused.
        actions: sys ? ['show-key', 'save-key', 'suspend', 'open-msa'] : ['show-key', 'save-key', 'open-msa'],
      });
    }
    if (!sys && v.autoUnlock) out.push({ id: `vol:${v.mount}:auto`, level: 'info', title: `${name} unlocks by itself`, message: 'This drive unlocks automatically once Windows has started. Moved to another computer it needs its own recovery key, so save that too.', mount: v.mount, actions: ['show-key', 'save-key'] });
  }
  if (w.backups.length) out.push({ id: 'backups', level: 'info', title: 'Windows recorded saving the key', message: w.backups.slice(0, 5).map((b) => `${new Date(b.when).toLocaleDateString()}: ${b.text}`).join(' '), actions: [] });
  return out;
}

function macChecks(f: EncryptionFacts): EncCheck[] {
  const m = f.mac!;
  const out: EncCheck[] = [];
  const rec = m.recovery ?? [];
  const personal = rec.some((r) => /personal recovery/i.test(r));
  const icloud = rec.some((r) => /icloud recovery/i.test(r));
  const inst = rec.some((r) => /institutional recovery/i.test(r));
  if (m.filevault === 'off') out.push({ id: 'filevault', level: 'info', title: 'FileVault is off', message: `The Mac's files are not protected by a password at start-up.${m.appleSilicon || m.t2 ? ' The internal drive is still encrypted by the Mac\'s own security chip, so it can only be read inside this Mac: back up before any logic board repair.' : ''}`, actions: ['open-filevault'] });
  else if (m.filevault === 'unknown') out.push({ id: 'filevault', level: 'skipped', title: 'FileVault', message: 'FileVault\'s state could not be read.', actions: ['open-filevault'] });
  else {
    const way = [personal && 'a recovery key the customer was shown when FileVault was turned on', icloud && 'their Apple Account', inst && 'an organisation\'s recovery key'].filter(Boolean);
    out.push({
      id: 'filevault',
      level: way.length ? 'good' : 'attention',
      title: m.filevault === 'on' ? 'FileVault is on' : `FileVault is ${m.filevault === 'encrypting' ? 'encrypting' : 'decrypting'}${m.percent !== null ? `: ${Math.round(m.percent)}%` : ''}`,
      message: way.length
        ? `The Mac asks for a password at start-up. If the password is forgotten it can be unlocked with ${way.join(' or ')}. Ask the customer for one of these before you start.`
        : m.recovery === null
          ? 'The Mac asks for a password at start-up. MendKit could not read which recovery methods are set. Ask the customer for their password before you start.'
          : 'The Mac asks for a password at start-up and no recovery key or Apple Account is set to unlock it. Only an account password can. Make sure the customer knows it before you start.',
      actions: ['open-filevault'],
    });
  }
  if (m.activationLock === true) out.push({ id: 'activation-lock', level: 'attention', title: 'Activation Lock is on', message: 'After the Mac is erased or reinstalled, it asks for the Apple Account that set it up. Make sure the customer knows that password, or has signed out of Find My, before you erase anything.', actions: [] });
  else if (m.activationLock === false) out.push({ id: 'activation-lock', level: 'good', title: 'Activation Lock is off', message: 'The Mac can be erased and set up again without the previous owner\'s Apple Account.', actions: [] });
  if ((m.appleSilicon || m.t2) && m.filevault !== 'off') out.push({ id: 'board', level: 'info', title: 'Files are tied to this Mac', message: 'On this Mac the internal drive can only be read by its own logic board. If the board fails, the files cannot be recovered from the drive: make sure there is a backup before repair work.', actions: [] });
  return out;
}

function linuxChecks(f: EncryptionFacts): EncCheck[] {
  const l = f.linux!;
  const out: EncCheck[] = [];
  if (l.luks === null) return [{ id: 'luks', level: 'skipped', title: 'Drive encryption', message: 'The drive list could not be read (lsblk is missing).', actions: [] }];
  if (!l.luks.length) return [{ id: 'luks', level: 'info', title: 'No encrypted drives', message: 'Files on these drives can be read in any computer. Nothing to save before hardware work.', actions: [] }];
  for (const v of l.luks) {
    const sys = v.mount === '/';
    out.push({ id: `luks:${v.device}`, level: sys ? 'attention' : 'info', title: `${v.device} is encrypted (LUKS)${sys ? ', and holds the system' : v.mount ? `, open at ${v.mount}` : v.mapper ? '' : ', closed'}`, message: sys ? 'The computer asks for the passphrase at start-up. Ask the customer for it before you start: without it the files cannot be read, and MendKit cannot get it back.' : 'This drive needs its passphrase to open. Ask the customer for it if the work involves this drive.', actions: [] });
  }
  if (l.tpmUnlock.length) out.push({ id: 'tpm', level: 'attention', title: 'Unlocks with the security chip (TPM)', message: 'A firmware update, a Secure Boot change or a motherboard repair makes it ask for the passphrase or recovery key instead. Make sure the customer has one before that work.', actions: [] });
  return out;
}

/** Plain-language results, worst first. */
export function encryptionChecks(f: EncryptionFacts): EncCheck[] {
  const list = f.platform === 'win32' ? windowsChecks(f) : f.platform === 'darwin' ? macChecks(f) : linuxChecks(f);
  const order: Level[] = ['problem', 'attention', 'skipped', 'info', 'good'];
  return list.sort((a, b) => order.indexOf(a.level) - order.indexOf(b.level));
}

/** "Personal Recovery User" and the like, from diskutil apfs listCryptoUsers. */
export const cryptoUserTypes = (out: string): string[] => [...out.matchAll(/Type:\s*(.+)$/gm)].map((m) => m[1].trim());

/** fdesetup status: "FileVault is On." / "Encryption in progress: Percent completed = 34.2" */
export function parseFdesetup(out: string): { filevault: 'on' | 'off' | 'encrypting' | 'decrypting' | 'unknown'; percent: number | null } {
  const pct = /Percent completed = ([\d.]+)/i.exec(out);
  if (/Encryption in progress/i.test(out)) return { filevault: 'encrypting', percent: pct ? Number(pct[1]) : null };
  if (/Decryption in progress/i.test(out)) return { filevault: 'decrypting', percent: pct ? Number(pct[1]) : null };
  if (/FileVault is On/i.test(out)) return { filevault: 'on', percent: null };
  if (/FileVault is Off/i.test(out)) return { filevault: 'off', percent: null };
  return { filevault: 'unknown', percent: null };
}

/** LUKS volumes from lsblk -J (with their open mappings and where those are mounted). */
export function luksFromLsblk(json: string): { device: string; mapper: string | null; mount: string | null; size: string }[] {
  const out: { device: string; mapper: string | null; mount: string | null; size: string }[] = [];
  const walk = (nodes: any[]) => {
    for (const n of nodes ?? []) {
      if (n.fstype === 'crypto_LUKS') {
        const crypt = (n.children ?? []).find((c: any) => c.type === 'crypt');
        // The system may sit on LVM inside the encrypted volume: look one level further for "/".
        const mounts = (c: any): string[] => [c?.mountpoint, ...(c?.mountpoints ?? []), ...((c?.children ?? []).flatMap(mounts))].filter(Boolean);
        const all = crypt ? mounts(crypt) : [];
        out.push({ device: n.path ?? `/dev/${n.name}`, mapper: crypt ? crypt.path ?? `/dev/mapper/${crypt.name}` : null, mount: all.includes('/') ? '/' : all[0] ?? null, size: String(n.size ?? '') });
      }
      walk(n.children);
    }
  };
  try {
    walk(JSON.parse(json).blockdevices);
  } catch {
    /* unreadable: none listed */
  }
  return out;
}

/** /etc/crypttab lines that unlock with the TPM or a security key. */
export const tpmLines = (crypttab: string): string[] => crypttab.split('\n').filter((l) => !/^\s*#/.test(l) && /tpm2-device|tpm2-pcrs|fido2-device/.test(l));

/** Drive letters accepted from the screen: C: and the like, nothing else. */
export const isMount = (m: unknown): m is string => typeof m === 'string' && /^[A-Z]:$/i.test(m);

const ps = (id: string, name: string, script: string, ok: string, problem: string, notes: { pattern: string; level: Level; message: string }[] = []): CommandDef => ({
  id,
  name,
  description: name,
  exec: 'powershell.exe',
  args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ProgressPreference='SilentlyContinue'; ${script}`],
  admin: true,
  safety: { level: 'change', warn: name, undo: 'See the Drive encryption screen.' },
  typicalMinutes: 1,
  friendly: { title: name, ok, problem, notes },
});

/** Pauses BitLocker for one restart, so a firmware update does not ask for the recovery key. */
export function suspendCommand(mount: string): CommandDef {
  if (!isMount(mount)) throw new Error('Not a drive letter');
  // Windows counts restarts only for the Windows drive (DisableKeyProtectors: "only available on OS volumes"):
  // paused on a data drive it would stay paused, so only the Windows drive is paused.
  return ps('bitlocker-suspend', `Pause BitLocker on ${mount} for one restart`, `$v = Get-BitLockerVolume -MountPoint '${mount}' -ErrorAction Stop; if ("$($v.VolumeType)" -ne 'OperatingSystem') { 'NOT_WINDOWS_DRIVE'; exit 3 }; Suspend-BitLocker -MountPoint '${mount}' -RebootCount 1 -ErrorAction Stop | Out-Null; 'PAUSED'`, `Protection is paused until the next restart; it then resumes by itself. Update the firmware or do the hardware work now. The Drive encryption screen can resume it straight away.`, 'Protection could not be paused. The log has the reason.', [{ pattern: 'NOT_WINDOWS_DRIVE', level: 'attention', message: 'Not paused: only the Windows drive is paused for one restart. Other drives do not need it for a firmware update.' }]);
}

export function resumeCommand(mount: string): CommandDef {
  if (!isMount(mount)) throw new Error('Not a drive letter');
  return ps('bitlocker-resume', `Resume BitLocker on ${mount}`, `Resume-BitLocker -MountPoint '${mount}' -ErrorAction Stop | Out-Null; 'RESUMED'`, 'Protection is on again: the drive is locked to this computer\'s security chip.', 'Protection could not be resumed. The log has the reason.');
}

/** Adds a recovery password and prints its ID (NEW_KEY_ID) so MendKit can record it and remove it again. */
export function addKeyCommand(mount: string): CommandDef {
  if (!isMount(mount)) throw new Error('Not a drive letter');
  return ps('bitlocker-add-key', `Add a recovery key to ${mount}`, `$before = @((Get-BitLockerVolume -MountPoint '${mount}' -ErrorAction Stop).KeyProtector | ForEach-Object { $_.KeyProtectorId }); Add-BitLockerKeyProtector -MountPoint '${mount}' -RecoveryPasswordProtector -ErrorAction Stop -WarningAction SilentlyContinue | Out-Null; $new = @((Get-BitLockerVolume -MountPoint '${mount}').KeyProtector | Where-Object { $_.KeyProtectorType -eq 'RecoveryPassword' -and $before -notcontains $_.KeyProtectorId }); "NEW_KEY_ID: $($new[0].KeyProtectorId)"`, 'A recovery key was added. Show it and save it now (to a USB stick or on paper), and tell the customer where it is.', 'A recovery key could not be added. The log has the reason.');
}

/**
 * Removes only the recovery key MendKit added (by its ID), never the last way to unlock the drive. The key is
 * looked for on every drive, because a drive letter can change (a USB or data drive plugged in elsewhere).
 */
export function removeAddedKeyCommand(mount: string, id: string): CommandDef {
  if (!isMount(mount) || !/^\{[0-9A-F-]{36}\}$/i.test(id)) throw new Error('Not a drive letter or key ID');
  return ps(
    'bitlocker-remove-added-key',
    `Remove the recovery key MendKit added to ${mount}`,
    `$id = '${id}'; $v = @(Get-BitLockerVolume -ErrorAction Stop | Where-Object { @($_.KeyProtector | Where-Object { $_.KeyProtectorId -eq $id -and "$($_.KeyProtectorType)" -eq 'RecoveryPassword' }).Count })[0]; if (-not $v) { $was = Get-BitLockerVolume -MountPoint '${mount}' -ErrorAction SilentlyContinue; if ($was -and "$($was.LockStatus)" -eq 'Unlocked') { 'ALREADY_GONE'; exit 0 }; 'KEY_DRIVE_MISSING'; exit 3 }; if (@($v.KeyProtector).Count -lt 2) { 'ONLY_KEY_LEFT'; exit 3 }; Remove-BitLockerKeyProtector -MountPoint $v.MountPoint -KeyProtectorId $id -ErrorAction Stop | Out-Null; "REMOVED from $($v.MountPoint)"`,
    'The recovery key MendKit added was removed. The drive unlocks as it did before.',
    'The key could not be removed. The log has the reason.',
    [
      { pattern: 'ONLY_KEY_LEFT', level: 'attention', message: 'Not removed: it is the only way left to unlock the drive.' },
      { pattern: 'KEY_DRIVE_MISSING', level: 'attention', message: 'Not removed: the drive with that key is not connected, or is locked. Connect and unlock it, then try again.' },
      { pattern: 'ALREADY_GONE', level: 'good', message: 'That key had already been removed.' },
    ],
  );
}

/** Watches a job's output for the ID of the key just added, even when the line arrives in pieces. */
export function keyIdWatcher(): { feed: (text: string) => void; id: () => string } {
  let buf = '';
  let found = '';
  return {
    feed: (text: string) => {
      buf = (buf + text).slice(-4000);
      const m = /NEW_KEY_ID: (\{[0-9A-F-]{36}\})/i.exec(buf);
      if (m) found = m[1];
    },
    id: () => found,
  };
}

/**
 * Why a recovery key must not be saved on the chosen drive, or null when it may. A key is useless where it can
 * only be read once the drive it unlocks is open: on that drive itself, on another drive that is encrypted and
 * unlocks by itself with it, or on the encrypted Windows drive (if Windows asks for its key, nothing on it can
 * be read). An encrypted USB stick with its own password is fine.
 */
export function saveKeyRefusal(mount: string, target: string, info: { encrypted: boolean; autoUnlock: boolean; system: boolean } | null): string | null {
  const letter = /^([A-Z]:)/i.exec(target)?.[1]?.toUpperCase();
  if (!letter) return null;
  if (letter === mount.toUpperCase()) return `Choose another drive, such as a USB stick: a key saved on ${mount} cannot be read when ${mount} is locked.`;
  if (info?.encrypted && (info.autoUnlock || info.system)) return `Choose another drive, such as a USB stick: ${letter} is encrypted with BitLocker too and only opens once this computer has started, so a key saved there cannot be read when ${mount} is locked or the computer stops working.`;
  return null;
}

/** The text file saved for the customer: which computer and drive, the key's ID and the key. */
export function keyFileText(o: { computer: string; mount: string; keys: { id: string; password: string }[]; when: Date }): string {
  const lines = [
    'BitLocker recovery key',
    '',
    `Computer: ${o.computer}`,
    `Drive: ${o.mount}`,
    `Saved: ${o.when.toLocaleString()}`,
    '',
    'When the computer asks for a BitLocker recovery key, it shows a key ID. Find the matching ID below and type the recovery key next to it.',
    '',
  ];
  for (const k of o.keys) lines.push(`Key ID: ${k.id.replace(/[{}]/g, '')}`, `Recovery key: ${k.password}`, '');
  lines.push('Keep this file somewhere safe and away from the computer, such as a USB stick in a drawer or a printed copy. Anyone with this key can read the drive.');
  return lines.join('\r\n');
}
