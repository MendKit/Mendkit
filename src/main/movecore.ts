/**
 * Migrate, the core additions: the pre-move report and its customer copy, settings (Wi-Fi, printers, mapped
 * drives, desktop, fonts, certificates) captured on the old computer and applied on the new one through the
 * safety system, Outlook and game saves, accounts with other names, settings from an old drive's registry,
 * the move record and the final top-up. The handlers for sending, receiving, backing up and restoring stay in
 * main.ts and call into this file.
 */
import { app, BrowserWindow, ipcMain, shell } from 'electron';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AccountRef, planAccounts, rewriteArrived, rootsForPlan, USER_FOLDERS } from '../engine/accounts';
import { BrowserSpot, browserSpots, chromiumWaiting, firefoxWaiting, Placed, PLACED_NAMES, placeChromium, placeFirefox, undoPlaced } from '../engine/browserdata';
import { execFileSync } from 'child_process';
import { GameDef, gameNotes, loadGames } from '../engine/gamesaves';
import { ArrivedFile, ItemSpec, MigrateSummary, PeerInfo, scanItems } from '../engine/migrate';
import { moreItems, moreRoots, oldMoreItems, SETTINGS_ITEM } from '../engine/moveitems';
import { bitlockerAdvice, hiveFiles, isLiveProfile, OLD_HIVE_KEYS, oldItems, OldProfile, readOldHive, HIVE_SWEEP_SCRIPT } from '../engine/olddrive';
import { bundleFromOldLinux, bundleFromOldWindows } from '../engine/oldsettings';
import { outlookPlan } from '../engine/outlook';
import { ASSUMED_SPEED, buildReport, fileResults, ItemResult, LinkKind, matchResults, PreMoveReport, premoveHtml, ReportItem, ReportSection, reportText, withEstimate } from '../engine/premove';
import { requireConfirmed } from '../engine/safety';
import { thisComputer } from '../engine/appsettings';
import { ActionStep, Engine } from '../engine/runner';
import { ApplyEntry, applyPlan, bundleForDrive, readBundle, SettingsBundle, undoCommand, undoLabel, UndoRecord } from '../engine/sysmove';
import { listMoveRecords, MoveRecord, topUpWords } from '../engine/topup';
import { CommandDef, Platform, RunSummary } from '../engine/types';
import { needsKey } from '../engine/wifi';
import { addBookmark, addWifiNmcli, addWifiWindows, captureSettings, currentValue, importPfx, lockedBitlocker, placeWallpaper, probeHere, removeBookmark } from './moveprobe';
import { ITEM_SUPPLIERS, MoveContext, MoveRole, REPORT_PROVIDERS } from './movehooks';
import { isElevated } from './system';
import { saveNewFile } from './job';

/** The settings that came with a move, waiting to be applied. Held in memory: it may hold Wi-Fi passwords. */
interface Pending {
  bundle: SettingsBundle;
  /** Where the settings' files (wallpaper, certificates, the printer export) are on this computer. */
  dir: string;
  from: string;
  when: string;
}

export interface MoveCoreCtx {
  engine: Engine;
  getWin: () => BrowserWindow | null;
  settings: { helpContact?: { name: string; email: string; phone: string } };
  technician: () => boolean;
  /** This account's own items (main.ts migrateItems). */
  baseItems: () => ItemSpec[];
  /** The profiles found on the old drive chosen in Copy from an old drive. */
  oldProfile: (index: number) => OldProfile | undefined;
}

const SETTINGS_PARTS = ['set-wifi', 'set-printers', 'set-drives', 'set-desktop', 'set-certs'] as const;

export function registerMoveCore(ctx: MoveCoreCtx) {
  const data = app.getPath('userData');
  // Move records per computer: MendKit run from a USB stick keeps them with it, and a top-up on one customer's
  // computer must only see the moves into that computer.
  const movesDir = path.join(data, 'moves', crypto.createHash('sha256').update(thisComputer()).digest('hex').slice(0, 16));
  const arrivedDir = path.join(data, 'arrived-settings');
  const undoFile = path.join(data, 'move-undo.json');
  const speedFile = path.join(data, 'move-speed.json');
  const defs = path.join(app.getAppPath(), 'definitions');
  let games: GameDef[] = [];
  try {
    games = loadGames(defs);
  } catch {
    games = [];
  }
  const platform = process.platform as Platform;
  const home = os.homedir();
  const dirs = () => ({ platform, home, appData: app.getPath('appData'), localAppData: process.env.LOCALAPPDATA, documents: app.getPath('documents'), programFilesX86: process.env['ProgramFiles(x86)'] });
  let pending: Pending | null = null;
  let lastReport: { report: PreMoveReport; role: MoveRole } | null = null;
  let lastResults: ItemResult[] = [];

  // A hive left loaded by a run that was stopped is unloaded at start (it is MendKit's own copy, never the old drive).
  // Quietly, without a job of its own: only hives named MendKit-Old-<8 hex digits> are touched.
  if (platform === 'win32' && isElevated()) {
    setTimeout(() => {
      require('child_process').execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', HIVE_SWEEP_SCRIPT], { windowsHide: true, timeout: 60000 }, () => undefined);
    }, 5000);
  }

  /**
   * An id for this computer and account, so the other side's move record for it is found again at the top-up. A
   * random id kept in MendKit's data folder, mixed with the computer and account: MendKit run from a USB stick
   * keeps its data folder on the stick, and every old computer it ran on must still get its own record.
   */
  const machineId = (): string => {
    const f = path.join(data, 'machine-id');
    let v = '';
    try {
      v = fs.readFileSync(f, 'utf8').trim();
    } catch {
      /* first time */
    }
    if (!/^[0-9a-f]{16,64}$/.test(v)) {
      v = crypto.randomBytes(16).toString('hex');
      fs.writeFileSync(f, v);
    }
    return crypto.createHash('sha256').update(`${v}|${thisComputer()}`).digest('hex').slice(0, 32);
  };
  const info = () => ({ machine: machineId(), platform, user: os.userInfo().username, home, version: app.getVersion() });

  // ----- items -----
  const supplierCtx = (role: MoveRole, extra: Partial<MoveContext> = {}): MoveContext => ({ role, platform, home, ...extra });
  /** Everything this computer can send: its own folders and settings, Outlook, fonts, games, and the plugged-in suppliers. */
  /** Ids of items the plugged-in parts gave: their own report sections list them, so Files and app settings does not. [migrate-apps] */
  const supplied = new Set<string>();
  const sendItems = async (role: MoveRole, settingsDir?: string | null): Promise<ItemSpec[]> => {
    const out = [...ctx.baseItems(), ...moreItems(dirs(), games, settingsDir)];
    for (const s of ITEM_SUPPLIERS) if (s.items) for (const it of await s.items(supplierCtx(role))) out.push(it), supplied.add(it.id);
    const seen = new Set<string>();
    return out.filter((i) => (seen.has(i.id) ? false : (seen.add(i.id), true)));
  };
  /** Where everything lands on this computer for a given sender. */
  const extraRoots = (role: MoveRole, settingsDir: string, from?: PeerInfo | { platform?: string; home?: string; user?: string }): Record<string, string> => {
    const r = moreRoots(dirs(), games, settingsDir, from?.platform);
    for (const s of ITEM_SUPPLIERS) if (s.roots) Object.assign(r, s.roots(supplierCtx(role, { from })));
    return r;
  };
  const newArrivalDir = () => {
    const d = path.join(arrivedDir, new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(d, { recursive: true });
    return d;
  };

  // ----- accounts on this computer -----
  /** Accounts on this computer that files can go to: this one always; others only as administrator on Windows (elsewhere the system does not let MendKit write into another person's folders). */
  const localAccounts = (): AccountRef[] => {
    const me: AccountRef = { name: os.userInfo().username, home, platform };
    if (platform !== 'win32' || !isElevated()) return [me];
    const users = path.dirname(home);
    const out = [me];
    try {
      for (const n of fs.readdirSync(users)) {
        const h = path.join(users, n);
        if (/^(public|default|default user|all users|defaultapppool)$/i.test(n) || path.resolve(h) === path.resolve(home)) continue;
        if (fs.existsSync(path.join(h, 'NTUSER.DAT'))) out.push({ name: n, home: h, platform });
      }
    } catch {
      /* only this account */
    }
    return out;
  };
  /** The folders of an account on this computer: this account's from the system, another's from its usual layout. */
  const accountItems = (a: AccountRef): ItemSpec[] => (path.resolve(a.home) === path.resolve(home) ? ctx.baseItems() : oldItems({ name: a.name, home: a.home, platform, systemRoot: path.dirname(path.dirname(a.home)) }));
  let receiveAccount: string | null = null;
  ipcMain.handle('move-accounts', () => ({ accounts: localAccounts().map((a) => ({ name: a.name, home: a.home, me: path.resolve(a.home) === path.resolve(home) })), canOthers: platform === 'win32' && isElevated(), current: receiveAccount ?? home }));

  // ----- receiving (network) -----
  let topUpPeer: string | null = null;
  let records = new Map<string, MoveRecord>();
  let rewriteQueue: { peer?: string; prefix?: string; files: string[]; from: { home: string; platform: string }; to: { home: string; platform: Platform } }[] = [];
  let receiveNotes: string[] = [];
  const recordFor = (peer: PeerInfo): MoveRecord => {
    const id = peer.machine ?? `name-${peer.name}`;
    let r = records.get(id);
    if (!r) records.set(id, (r = new MoveRecord(movesDir, id, peer.name)));
    return r;
  };
  /** Options for startDestination: where things land, the top-up, the move record and the settings. */
  /**
   * Where files a move replaced are kept: on this computer's own disk (never a portable MendKit's USB stick), out of
   * the customer's way, one folder per receive.
   */
  const replacedDir = () => {
    const base = platform === 'win32' ? process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local') : platform === 'darwin' ? path.join(home, 'Library', 'Application Support') : path.join(home, '.local', 'share');
    return path.join(base, 'MendKit Replaced', new Date().toISOString().replace(/[:.]/g, '-'));
  };
  const destinationOptions = (opts: { topUp?: string | null; account?: string | null; keepBoth?: boolean }) => {
    topUpPeer = opts.topUp ?? null;
    receiveAccount = opts.account ?? null;
    for (const r of records.values()) r.flush();
    records = new Map();
    rewriteQueue = [];
    receiveNotes = [];
    // Made when something arrives for it, so waiting on the Receive screen leaves no empty folders behind.
    const settingsDir = path.join(arrivedDir, new Date().toISOString().replace(/[:.]/g, '-'));
    return {
      info: info(),
      rootsFor: (peer: PeerInfo) => {
        const accounts = localAccounts();
        const target = accounts.find((a) => path.resolve(a.home) === path.resolve(receiveAccount ?? home)) ?? accounts[0];
        const fromPlatform = (peer.platform as Platform) ?? platform;
        const fromAcc: AccountRef = { name: peer.user ?? peer.name, home: peer.home ?? `/${peer.name}`, platform: fromPlatform };
        // Other accounts sent in the same move go to the account of the same name here, or else into the chosen one
        // (each in a "From <name>" folder when several share an account).
        const extras = (peer.accounts ?? []).map((a) => ({ n: a.n, from: { name: a.name, home: a.home, platform: fromPlatform }, to: accounts.find((x) => x.name.toLowerCase() === a.name.toLowerCase()) ?? target }));
        const plans = planAccounts([{ from: fromAcc, to: target }, ...extras.map(({ from, to }) => ({ from, to }))]);
        const roots: Record<string, string> = { ...extraRoots('receive', settingsDir, peer), ...rootsForPlan(accountItems(target), plans[0]) };
        const pid = peer.machine ?? `name-${peer.name}`;
        if (peer.home && peer.platform) rewriteQueue.push({ peer: pid, files: [], from: { home: peer.home, platform: peer.platform }, to: { home: target.home, platform } });
        for (const x of extras) {
          const plan = plans.find((p) => p.from.home === x.from.home);
          if (!plan) continue;
          for (const [id, r] of Object.entries(rootsForPlan(accountItems(plan.to), plan))) roots[`u${x.n}:${id}`] = r;
          if (peer.platform) rewriteQueue.push({ peer: pid, prefix: `u${x.n}:`, files: [], from: { home: x.from.home, platform: peer.platform }, to: { home: plan.to.home, platform } });
          if (plan.note) receiveNotes.push(plan.note);
        }
        return roots;
      },
      // A move run again (MendKit closed, the connection dropped) skips what already arrived from this computer.
      movedBeforeFor: (peer: PeerInfo) => recordFor(peer),
      // The programs and settings that come with a move land in MendKit's own folder: a newer copy replaces the older.
      ownFolder: data,
      // A new computer: a file already at a file's place is replaced, and the one replaced kept (unless Keep both).
      ...(opts.keepBoth === true ? {} : { replaceKeepIn: replacedDir() }),
      topUpFor: (peer: PeerInfo) => {
        if (!topUpPeer) return null;
        const id = peer.machine ?? `name-${peer.name}`;
        if (id !== topUpPeer) return null;
        return recordFor(peer);
      },
      onArrived: (peer: PeerInfo, f: ArrivedFile) => {
        recordFor(peer).add(f);
        const m = /^(u\d+:)(.*)$/.exec(f.item);
        // This sender's latest move (receiving stays on, so a second computer can send in the same session).
        const pid = peer.machine ?? `name-${peer.name}`;
        const q = [...rewriteQueue].reverse().find((x) => x.peer === pid && (x.prefix ?? '') === (m ? m[1] : ''));
        if (f.how !== 'same' && !USER_FOLDERS.has(m ? m[2] : f.item) && q) q.files.push(f.target);
      },
      onSettings: (peer: PeerInfo, raw: unknown) => {
        try {
          const bundle = readBundle(raw);
          pending = { bundle, dir: settingsDir, from: peer.name, when: new Date().toISOString() };
          // The copy kept on disk has no Wi-Fi passwords; the passwords stay in memory until applied.
          fs.mkdirSync(settingsDir, { recursive: true });
          fs.writeFileSync(path.join(settingsDir, 'settings.json'), JSON.stringify(bundleForDrive(bundle, false), null, 2));
        } catch {
          /* not a bundle: ignored */
        }
      },
    };
  };
  /** After a transfer arrived: save the move record, rewrite the old home folder in settings that just arrived. */
  const afterReceive = async (): Promise<string[]> => {
    const notes: string[] = [...receiveNotes];
    for (const r of records.values()) r.flush();
    const arrived = rewriteQueue.flatMap((q) => q.files);
    for (const q of rewriteQueue) {
      const files = q.files;
      q.files = []; // each file is rewritten once, even when the same session receives again
      const done = await rewriteArrived(files, q.from, q.to);
      const n = done.reduce((a, d) => a + d.count, 0);
      if (n) notes.push(`${n} mention${n === 1 ? '' : 's'} of the old account's folder (${q.from.home}) in ${done.length} settings file${done.length === 1 ? '' : 's'} now point to ${q.to.home}.`);
    }
    for (const s of ITEM_SUPPLIERS) if (s.afterArrival) notes.push(...(await s.afterArrival(supplierCtx('receive'), arrived).catch(() => [])));
    return notes;
  };
  ipcMain.handle('move-topups', () => listMoveRecords(movesDir).map((r) => ({ peer: r.peer, name: r.peerName, first: r.firstMove, last: r.lastMove, files: r.files })));

  // ----- capture on the old computer -----
  /** Captures the ticked settings into a fresh folder that goes with the move. */
  const capture = async (parts: string[], o: { keys: boolean; macAskWifi?: boolean; pfxPassword?: string | null; light?: boolean }): Promise<{ bundle: SettingsBundle; dir: string }> => {
    const dir = path.join(data, 'outgoing-settings', new Date().toISOString().replace(/[:.]/g, '-'));
    const bundle = await captureSettings({ computer: os.hostname(), staging: dir, wifiKeys: o.keys && parts.includes('set-wifi'), macAskWifi: o.macAskWifi, pfxPassword: parts.includes('set-certs') ? o.pfxPassword ?? null : null, elevated: isElevated(), light: o.light });
    if (!parts.includes('set-wifi')) bundle.wifi = [];
    if (!parts.includes('set-printers')) {
      bundle.printers = [];
      delete bundle.printbrm;
    }
    if (!parts.includes('set-drives')) bundle.drives = [];
    if (!parts.includes('set-desktop')) bundle.desktop = { pins: [], defaults: [] };
    if (!parts.includes('set-certs')) bundle.certs = [];
    return { bundle, dir };
  };
  /** Removes MendKit's own folder of settings files made for one move (it can hold password-protected certificates). */
  const dropStaging = (dir: string | null) => {
    if (dir && dir.startsWith(path.join(data, 'outgoing-settings'))) fs.rmSync(dir, { recursive: true, force: true });
  };

  // ----- the pre-move report -----
  const fileItem = (s: { id: string; label: string; files: number; bytes: number }, root: string): ReportItem => ({ id: s.id, name: s.label, verdict: 'move', selected: true, detail: USER_FOLDERS.has(s.id) ? `${s.files.toLocaleString()} files.` : 'App settings, without saved passwords, cookies or caches.', bytes: s.bytes, files: s.files, technical: root });
  const settingsSection = (b: SettingsBundle, role: MoveRole): ReportSection => {
    const items: ReportItem[] = [];
    const keysCome = role === 'send' || (role === 'olddrive' && b.wifiKeys);
    const ent = b.wifi.filter((w) => w.kind === 'enterprise');
    const plain = b.wifi.filter((w) => w.kind !== 'enterprise');
    if (plain.length) items.push({ id: 'set-wifi', name: `Wi-Fi networks (${plain.length})`, verdict: 'move', selected: true, detail: role === 'send' ? `${plain.map((w) => w.ssid).slice(0, 6).join(', ')}${plain.length > 6 ? ' and more' : ''}, with their passwords over the encrypted link${platform === 'darwin' ? ' (when you let macOS hand them over)' : ''}.` : role === 'backup' ? 'The network names. The passwords go on the drive only if you tick that below, and are then readable by anyone who has the drive.' : keysCome ? 'The network names and passwords, read from the old drive.' : 'The network names only: an old drive cannot give the passwords (they are encrypted for the old computer).', after: !keysCome ? 'Join each Wi-Fi network from the Wi-Fi menu and type its password (often on a sticker on the router).' : undefined, technical: plain.map((w) => `${w.ssid}: ${w.kind}${w.hidden ? ', hidden' : ''}`).join('\n') });
    for (const w of ent) items.push({ id: `wifi-ent-${w.ssid}`, name: `Work or school Wi-Fi: ${w.ssid}`, verdict: 'manual', selected: false, detail: `Signs in with each person's own account (${w.eap ?? '802.1X'}), so there is no shared password to move.`, after: `Join ${w.ssid} from the Wi-Fi menu and sign in with the work or school account.` });
    const real = b.printers.filter((p) => p.connection !== 'virtual');
    if (real.length) items.push({ id: 'set-printers', name: `Printers (${real.length})`, verdict: 'move', selected: true, detail: `${real.map((p) => p.name).slice(0, 5).join(', ')}${real.length > 5 ? ' and more' : ''}. Network printers are added on the new computer${b.printbrm || (platform === 'win32' && role !== 'olddrive' && isElevated()) ? ', with their drivers when it runs Windows' : ''}; a printer whose driver cannot move is listed with its make and model.`, after: real.some((p) => p.connection === 'usb') ? 'Plug the USB printers into the new computer.' : undefined, technical: real.map((p) => `${p.name}: ${p.driver || 'driver unknown'}, ${p.connection}${p.uri ? ` ${p.uri}` : ''}`).join('\n') });
    if (b.drives.length) items.push({ id: 'set-drives', name: `Mapped network drives (${b.drives.length})`, verdict: 'move', selected: true, detail: 'The drive letters and network paths only, never a user name or password. The new computer asks for the password when it connects.', technical: b.drives.map((d) => `${d.letter ? `${d.letter}: ` : ''}${d.path}`).join('\n') });
    const d = b.desktop;
    if (d.wallpaper || d.pins.length || d.defaults.length) items.push({ id: 'set-desktop', name: 'Desktop: wallpaper, pinned apps, default apps', verdict: 'move', selected: true, detail: `${d.wallpaper ? 'The wallpaper. ' : ''}${d.pins.length ? `${d.pins.length} pinned apps${platform === 'win32' ? ' (Windows lets only the person pin them, so they are listed)' : ''}. ` : ''}${d.defaults.length ? `Default apps (${d.defaults.map((x) => x.app).join(', ')})${platform !== 'linux' ? ', listed with the Settings page to set them, because the system protects them' : ''}.` : ''}`.trim(), after: d.pins.length && platform === 'win32' ? 'Pin the apps listed in the results to the taskbar and Start again (right-click, Pin to taskbar).' : undefined });
    if (b.certs.length) items.push({ id: 'set-certs', name: `Personal certificates (${b.certs.length})`, verdict: 'move', selected: true, detail: role === 'olddrive' ? 'The public certificates. Their private keys are encrypted for the old computer and cannot come off its drive.' : 'The public certificates. Their private keys only if you choose that and set a password for them.', technical: b.certs.map((c) => `${c.subject} (${c.thumb.slice(0, 8)}, until ${c.expires.slice(0, 10)}${c.hasKey ? ', has a private key' : ''})`).join('\n') });
    for (const n of b.notes) items.push({ id: `note-${crypto.createHash('sha1').update(n).digest('hex').slice(0, 8)}`, name: 'Note', verdict: 'skip', selected: false, detail: n });
    return { id: 'settings', title: 'Settings', items };
  };
  const leftBehind = (role: MoveRole): ReportSection => ({
    id: 'left',
    title: 'What does not move, and why',
    items: [
      { id: 'passwords', name: 'Saved passwords and cookies in browsers', verdict: 'manual', selected: false, detail: 'Browsers lock them to the old computer. Use the browser\'s own sync or password export (Migrate, Move saved passwords).', before: 'Turn on sync in each browser, or export its passwords (Migrate, Move saved passwords).' },
      { id: 'programs', name: 'Programs themselves', verdict: 'manual', selected: false, detail: REPORT_PROVIDERS.some((p) => p.id === 'programs') ? 'Programs are installed fresh on the new computer, from the app list or the Programs section, not copied. Only a program with no installer to be had can be copied across, in Technician mode, from the Programs section.' : 'Programs are installed fresh on the new computer from the app list, not copied.' },
      { id: 'mail-accounts', name: 'Email and other account sign-ins', verdict: 'manual', selected: false, detail: 'Accounts are signed in again on the new computer; their passwords are not moved.' },
      { id: 'system', name: 'Windows, macOS or Linux itself, drivers and caches', verdict: 'skip', selected: false, detail: 'The new computer has its own system; caches and temporary files are made again.' },
      ...(role === 'olddrive' ? [{ id: 'dpapi', name: 'Wi-Fi passwords and certificate keys on the old drive', verdict: 'skip' as const, selected: false, detail: 'They are encrypted for the old computer\'s own sign-in, which only that computer can undo.' }] : []),
    ],
  });
  const gamesSection = (items: { id: string; label: string; files: number; bytes: number; root: string }[], notes: { id: string; name: string; detail: string }[]): ReportSection | null => {
    const out: ReportItem[] = items.map((g) => ({ id: g.id, name: g.label, verdict: 'move', selected: true, detail: `${g.files.toLocaleString()} files.`, bytes: g.bytes, files: g.files, technical: g.root }));
    for (const n of notes) out.push({ id: `game-note-${n.id}`, name: n.name, verdict: n.detail.includes('Documents') ? 'skip' : 'manual', selected: false, detail: n.detail, ...(n.detail.includes('Documents') ? {} : { after: `${n.name}: sign in on the new computer to get the saves back.` }) });
    return out.length ? { id: 'games', title: 'Game saves', items: out } : null;
  };

  /** Builds the report for sending, backing up, or copying from an old drive. */
  const makeReport = async (role: MoveRole, old?: { profile: OldProfile; bundle: SettingsBundle | null; apps: string[] }): Promise<PreMoveReport> => {
    const outlookIds = new Set(['outlook-pst', 'outlook-signatures', 'outlook-templates', 'outlook-autocomplete']);
    const items = old ? [...oldItems(old.profile), ...oldMoreItems(old.profile, games)] : await sendItems(role);
    const scanned = await scanItems(items);
    const root = new Map(items.map((i) => [i.id, i.root]));
    const bundle = old ? old.bundle : (await capture([...SETTINGS_PARTS], { keys: false, light: true }).then((c) => (dropStaging(c.dir), c.bundle)));
    const providers: { id: string; title: string; run: () => Promise<ReportSection | null> }[] = [
      { id: 'files', title: 'Files and app settings', run: async () => ({ id: 'files', title: 'Files and app settings', items: scanned.filter((s) => !outlookIds.has(s.id) && !s.id.startsWith('game-') && s.id !== SETTINGS_ITEM && !supplied.has(s.id)).map((s) => fileItem(s, root.get(s.id) ?? '')) }) },
      { id: 'apps', title: 'Apps', run: async () => ({ id: 'apps', title: 'Apps', items: [{ id: 'app-list', name: old ? `App list (${old.apps.length} found on the old drive)` : 'List of installed apps', verdict: 'reinstall', selected: old ? old.apps.length > 0 : true, detail: old ? `A best guess from the old program folders: ${old.apps.slice(0, 10).join(', ')}${old.apps.length > 10 ? ' and more' : ''}.` : `The new computer reinstalls the apps it can match, even on a different system.${REPORT_PROVIDERS.some((p) => p.id === 'programs') ? ' The Programs section lists the same programs one by one, with their settings: to leave a program out, untick it there and do not use "Reinstall apps from the old computer" for it.' : ''}`, after: 'On the new computer, click "Reinstall apps from the old computer" on the results screen.' }] }) },
      { id: 'settings', title: 'Settings', run: async () => (bundle ? settingsSection(bundle, role) : null) },
      {
        id: 'outlook',
        title: 'Outlook',
        run: async () => {
          if (!bundle?.outlook) return null;
          const lines = outlookPlan(bundle.outlook, platform, { classic: bundle.outlook.classic, newOutlook: bundle.outlook.newOutlook });
          const sizes = new Map(scanned.map((s) => [s.id, s]));
          return { id: 'outlook', title: 'Outlook', items: lines.map((l) => ({ id: l.id, name: l.name, verdict: l.verdict === 'move' && !sizes.has(l.id) ? 'skip' : l.verdict, selected: l.verdict === 'move' && sizes.has(l.id), detail: l.detail, before: l.before, after: l.after, bytes: sizes.get(l.id)?.bytes ?? l.bytes, files: sizes.get(l.id)?.files ?? l.files, technical: l.technical })) };
        },
      },
      { id: 'games', title: 'Game saves', run: async () => gamesSection(scanned.filter((s) => s.id.startsWith('game-')).map((s) => ({ ...s, root: root.get(s.id) ?? '' })), old ? [] : gameNotes(games, platform, dirs(), (p) => fs.existsSync(p))) },
      // ----- Sections from other parts of MendKit (programs) are plugged in through src/main/movehooks.ts -----
      ...REPORT_PROVIDERS.map((p) => ({ id: p.id, title: p.title, run: () => p.run(supplierCtx(role, old ? { old: old.profile } : {})) })),
      { id: 'left', title: 'What does not move, and why', run: async () => leftBehind(role) },
    ];
    const r = await buildReport(old ? `${old.profile.name}'s old drive` : os.hostname(), platform, providers);
    const link: LinkKind = role === 'backup' ? 'drive' : role === 'olddrive' ? 'olddrive' : 'unknown';
    const measured = readSpeed(link);
    return withEstimate(r, { bytesPerSecond: measured ?? ASSUMED_SPEED[link], measured: !!measured, link, parallel: role === 'send' ? 4 : 1 });
  };
  const readSpeed = (link: LinkKind): number | null => {
    try {
      const s = JSON.parse(fs.readFileSync(speedFile, 'utf8'));
      return typeof s[link] === 'number' && s[link] > 0 ? s[link] : null;
    } catch {
      return null;
    }
  };
  const saveSpeed = (link: LinkKind, bps: number) => {
    if (!(bps > 0)) return;
    let s: Record<string, number> = {};
    try {
      s = JSON.parse(fs.readFileSync(speedFile, 'utf8'));
    } catch {
      /* first time */
    }
    s[link] = Math.round(bps);
    fs.writeFileSync(speedFile, JSON.stringify(s, null, 2));
  };

  // The report made last for each role: coming back to Send (after the Programs screen, say) shows it again with
  // the same ticks instead of looking through the whole computer again. "Look again" makes a new one.
  const madeReports = new Map<MoveRole, { report: PreMoveReport; at: number }>();
  ipcMain.handle('move-report', async (_e, role: string, o?: { reuse?: boolean }) => {
    if (role !== 'send' && role !== 'backup') throw new Error('Bad role');
    // Reused only while it is still the last report made (a Back up report in between re-reads the programs).
    const had = o?.reuse === true ? madeReports.get(role) : undefined;
    const report = had && Date.now() - had.at < 30 * 60 * 1000 && lastReport?.report === had.report ? had.report : await makeReport(role);
    if (report !== had?.report) madeReports.set(role, { report, at: Date.now() });
    if (lastReport?.report !== report) {
      lastReport = { report, role };
      lastResults = [];
    }
    return report;
  });
  ipcMain.handle('move-report-save', async (_e, how: string, mode: string, unticked: string[]) => {
    if (!lastReport) throw new Error('Make the report first');
    const { applyTicks } = await import('../engine/premove');
    const report = applyTicks(lastReport.report, Array.isArray(unticked) ? unticked.map(String) : []);
    const results = lastResults.length ? matchResults(report, lastResults) : undefined;
    const html = premoveHtml(report, { mode: mode === 'technician' && ctx.technician() ? 'technician' : 'simple', results, shop: ctx.settings.helpContact, version: app.getVersion() });
    let file: string | null = null;
    if (how !== 'print') {
      file = await saveNewFile(ctx.getWin(), 'Save the move report', app.getPath('documents'), `Move report - ${report.computer.replace(/[^\p{L}\p{N} .'-]+/gu, '').slice(0, 60)} - ${new Date().toISOString().slice(0, 10)}.pdf`, { name: 'PDF', extensions: ['pdf'] });
      if (!file) return null;
    }
    const w = new BrowserWindow({ show: false, webPreferences: { javascript: false } });
    try {
      await w.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      if (how === 'print') return await new Promise<boolean>((resolve) => w.webContents.print({ printBackground: true }, (ok) => resolve(ok)));
      // "wx": fails if something appeared at that name since the question, rather than replacing it.
      fs.writeFileSync(file!, await w.webContents.printToPDF({ pageSize: 'Letter', printBackground: true }), { flag: 'wx' });
      return file;
    } finally {
      w.destroy();
    }
  });
  ipcMain.handle('move-results', () => (lastReport && lastResults.length ? matchResults(lastReport.report, lastResults) : []));

  /** After a send, backup or old-drive copy: what happened to each report item. */
  const noteResults = (role: MoveRole, s: MigrateSummary, scannedIds: { id: string; label: string; files: number }[], settingsSent: string[]) => {
    if (!lastReport) return;
    const res: ItemResult[] = [];
    // Any report item whose id is a migration item that went (in any section, the plugged-in ones too) gets its file results.
    const report = lastReport.report;
    for (const sec of report.sections) {
      const mine = scannedIds.filter((x) => sec.items.some((i) => i.id === x.id));
      if (mine.length) res.push(...fileResults(sec.id, mine, s.failed, s.cancelled));
      for (const sk of s.skippedItems ?? []) if (sec.items.some((i) => i.id === sk.id)) res.push({ key: `${sec.id}/${sk.id}`, outcome: 'failed', detail: sk.reason });
    }
    for (const p of settingsSent) res.push({ key: `settings/${p}`, outcome: s.cancelled ? 'partly' : 'moved', detail: role === 'send' ? 'Sent to the new computer. Apply it there (Apply settings from the old computer).' : role === 'backup' ? 'Saved with the backup. Apply it after restoring.' : 'Read from the old drive. Apply it on this computer.' });
    if (s.appsListed) res.push({ key: 'apps/app-list', outcome: 'moved', detail: `A list of ${s.appsListed} apps went with the move.` });
    lastResults = res;
    // Results the plugged-in parts work out themselves (programs reinstalled or copied, for example).
    for (const sup of ITEM_SUPPLIERS) if (sup.results) void sup.results(supplierCtx(role)).then((r) => lastResults.push(...r), () => undefined);
    if (s.speed && s.copiedBytes > 50e6) saveSpeed(role === 'backup' ? 'drive' : role === 'olddrive' ? 'olddrive' : 'unknown', s.speed);
  };

  // ----- old drive: settings from its registry, and several accounts -----
  const oldSettings = async (p: OldProfile, dir: string): Promise<SettingsBundle | null> => {
    if (p.platform === 'linux') return bundleFromOldLinux(p);
    if (p.platform !== 'win32') return null;
    const f = hiveFiles(p);
    const runner = platform === 'win32' && isElevated() ? { run: (script: string) => runPs(script) } : undefined;
    const nt = f.ntuser ? await readOldHive(f.ntuser, OLD_HIVE_KEYS.ntuser, { workDir: os.tmpdir(), useReg: !!runner, runner, depth: 6 }) : null;
    const sw = f.software ? await readOldHive(f.software, OLD_HIVE_KEYS.software, { workDir: os.tmpdir(), useReg: !!runner, runner, depth: 2 }) : null;
    const b = bundleFromOldWindows(p, nt?.dump ?? null, sw?.dump ?? null, dir);
    for (const r of [nt, sw]) if (r?.problem) b.notes.push(r.problem);
    return b;
  };
  const runPs = (script: string): Promise<string> =>
    new Promise((resolve) => {
      const { execFile } = require('child_process') as typeof import('child_process');
      execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, timeout: 300000, maxBuffer: 64 * 1024 * 1024 }, (_err, out) => resolve(String(out ?? '')));
    });
  ipcMain.handle('move-old-report', async (_e, index: number, apps: string[]) => {
    const profile = ctx.oldProfile(Number(index));
    if (!profile || isLiveProfile(profile.home, home)) throw new Error('Choose the old drive first');
    const dir = newArrivalDir();
    const bundle = await oldSettings(profile, dir);
    if (bundle) pending = { bundle, dir, from: `${profile.name}'s old drive`, when: new Date().toISOString() };
    const report = await makeReport('olddrive', { profile, bundle, apps: Array.isArray(apps) ? apps.map(String) : [] });
    lastReport = { report, role: 'olddrive' };
    lastResults = [];
    return report;
  });
  ipcMain.handle('move-bitlocker', async () => {
    const locked = await lockedBitlocker().catch(() => [] as string[]);
    return { locked, advice: locked.length ? bitlockerAdvice(platform, locked.join(', ')) : bitlockerAdvice(platform) };
  });

  // ----- applying the settings on the new computer -----
  const planNow = async (): Promise<{ entries: ApplyEntry[]; here: Awaited<ReturnType<typeof probeHere>> }> => {
    if (!pending) throw new Error('No settings from an old computer are waiting. They come with Receive, Restore or Copy from an old drive.');
    const here = await probeHere();
    const entries = applyPlan(pending.bundle, here, { settingsDir: pending.dir, fontsDir: platform === 'win32' ? path.join(process.env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local'), 'Microsoft', 'Windows', 'Fonts') : undefined, dockBackup: platform === 'darwin' ? path.join(data, `dock-before-${Date.now()}.plist`) : undefined, picturesDir: app.getPath('pictures') });
    return { entries, here };
  };
  /** The plan for the screen: no passwords, ever. */
  const forScreen = (e: ApplyEntry) => ({ id: e.id, section: e.section, name: e.name, verdict: e.verdict, detail: e.detail, after: e.after, page: e.page, warn: e.safety?.warn, undo: e.safety?.undo, technical: e.technical, withKey: e.action?.kind === 'pfx-import' });
  ipcMain.handle('move-settings', async () => {
    if (!pending) return null;
    const { entries } = await planNow();
    return { from: pending.from, when: pending.when, keys: pending.bundle.wifiKeys && pending.bundle.wifi.some((w) => needsKey(w) && !!w.key), entries: entries.map(forScreen), notes: pending.bundle.notes };
  });
  ipcMain.handle('move-settings-open', (_e, page: string) => {
    if (!/^ms-settings:[a-z-]+$/.test(String(page))) throw new Error('Bad page');
    if (platform === 'win32') shell.openExternal(String(page));
    return platform === 'win32';
  });
  /** Every record in the settings undo journal (also those of other computers, when MendKit runs from a USB stick). */
  const readUndoAll = (): (UndoRecord & { id: string; when: string; from: string; computer?: string })[] => {
    try {
      const l = JSON.parse(fs.readFileSync(undoFile, 'utf8'));
      return Array.isArray(l) ? l : [];
    } catch {
      return [];
    }
  };
  /** The records made on this computer: a change made on another customer's computer is never put back here. */
  const readUndo = () => readUndoAll().filter((r) => !r.computer || r.computer === thisComputer());
  const writeUndo = (l: unknown[]) => fs.writeFileSync(undoFile, JSON.stringify(l, null, 2));

  ipcMain.handle('move-settings-apply', async (_e, ids: string[], confirmed?: boolean, pfxPassword?: string) => {
    // Changes the new computer's settings: only after the question on the screen.
    requireConfirmed(confirmed, 'Applying the settings from the old computer');
    const { entries, here } = await planNow();
    const want = new Set(Array.isArray(ids) ? ids.map(String) : []);
    const chosen = entries.filter((e) => want.has(e.id) && (e.verdict === 'move' || e.action?.kind === 'wallpaper') && (e.command || e.action));
    if (!chosen.length) throw new Error('Tick at least one setting to apply');
    const from = pending!.from;
    const recs: { step: string; recs: UndoRecord[] }[] = [];
    const steps: (CommandDef | ActionStep)[] = [];
    for (const e of chosen) {
      // Values as they are now, so the Undo Center can put them back.
      if (e.undo?.kind === 'favorites') e.undo.previous = await currentValue('favorites', e.undo.schema);
      if (e.undo?.kind === 'default-app') e.undo.previous = await currentValue('default-app', e.undo.mime);
      const rs = [...(e.undo ? [e.undo] : []), ...(e.undos ?? [])];
      if (e.command) {
        steps.push(e.command);
        recs.push({ step: e.command.id, recs: rs });
        continue;
      }
      const a = e.action!;
      const id = `move-${e.id.replace(/[^\w-]+/g, '-')}`;
      const step = (name: string, ok: string, problem: string, fn: () => Promise<{ ok: boolean; note?: string }>): ActionStep => ({ id, name, admin: false, ok, problem, action: async () => fn() });
      if (a.kind === 'wifi-windows') steps.push(step(`Add the Wi-Fi network ${a.profile.ssid}`, `${a.profile.ssid} was added.`, `${a.profile.ssid} could not be added. Join it from the Wi-Fi menu.`, () => addWifiWindows(a.profile, isElevated())));
      else if (a.kind === 'wifi-nmcli') steps.push(step(`Add the Wi-Fi network ${a.profile.ssid}`, `${a.profile.ssid} was added.`, `${a.profile.ssid} could not be added. Join it from the Wi-Fi menu.`, () => addWifiNmcli(a.profile)));
      else if (a.kind === 'bookmark') steps.push(step(`Add the network place ${a.url}`, `${a.url} is in the file manager's list.`, 'The network place could not be added.', () => addBookmark(a.url)));
      else if (a.kind === 'pfx-import') {
        if (!pfxPassword) throw new Error(`Type the password chosen on the old computer for the certificate ${a.cert.subject}.`);
        steps.push(step(`Add the certificate ${a.cert.subject} with its private key`, 'The certificate and its private key were added.', 'The certificate could not be added.', () => importPfx(a.cert.file!, pfxPassword)));
      } else if (a.kind === 'wallpaper') {
        const set = e.verdict === 'move';
        const prev = here.wallpaper ?? '';
        steps.push(step(set ? 'Set the wallpaper' : 'Copy the wallpaper into Pictures', set ? 'The wallpaper from the old computer is set.' : 'The wallpaper picture is in Pictures, Wallpaper from old computer.', 'The wallpaper could not be set. Choose it from Pictures, Wallpaper from old computer.', async () => {
          const placed = await placeWallpaper(a.file, app.getPath('pictures'));
          if (!set) return { ok: true };
          const { wallpaperCommand } = await import('../engine/sysmove');
          const schema = platform === 'linux' && here.linuxDesktop === 'cinnamon' ? 'org.cinnamon.desktop.background' : undefined;
          const def = wallpaperCommand(platform, placed, schema);
          const r = await new Promise<number>((resolve) => require('child_process').execFile(def.exec, def.args, { windowsHide: true, timeout: 60000 }, (err: any) => resolve(err ? 1 : 0)));
          return r === 0 ? { ok: true } : { ok: false, note: 'The picture is in Pictures, Wallpaper from old computer; set it from the desktop settings.' };
        }));
        if (set && prev) rs.push({ kind: 'wallpaper', platform, previous: prev, ...(platform === 'linux' && here.linuxDesktop === 'cinnamon' ? { schema: 'org.cinnamon.desktop.background' } : {}) });
      }
      recs.push({ step: id, recs: rs });
    }
    const summary = await ctx.engine.runSteps('move-settings', 'Settings from the old computer', 'command', steps, { elevated: isElevated() });
    // Record what can be put back, for every change that went through.
    let log = '';
    try {
      log = fs.readFileSync(summary.logFile, 'utf8');
    } catch {
      /* the records still say what was asked for */
    }
    const journal = readUndoAll();
    const when = new Date().toISOString();
    const computer = thisComputer();
    for (const st of summary.steps) {
      if (st.status !== 'ok') continue;
      const r = recs.find((x) => x.step === st.command);
      let list = r?.recs ?? [];
      if (st.command === 'move-printers-printbrm') {
        const m = /MK_ADDED_PRINTERS ([^\r\n]*)/.exec(log);
        let names: string[] = [];
        try {
          names = m && m[1].trim() ? ([] as unknown[]).concat(JSON.parse(m[1]) ?? []).map(String) : [];
        } catch {
          names = [];
        }
        list = names.map((name) => ({ kind: 'printer', platform, name }));
      }
      for (const rec of list) journal.push({ ...rec, id: crypto.randomBytes(6).toString('hex'), when, from, computer });
    }
    writeUndo(journal);
    // Matched back to the report, when the move started here.
    if (lastReport) for (const st of summary.steps) lastResults.push({ key: `settings/${st.command}`, outcome: st.status === 'ok' ? 'moved' : 'failed', detail: st.friendly.message });
    // The passwords are no longer needed once used: networks not chosen keep theirs only until MendKit closes.
    return summary;
  });
  ipcMain.handle('move-undo-list', () => readUndo().map((r) => ({ id: r.id, when: r.when, from: r.from, label: undoLabel(r) })));
  ipcMain.handle('move-undo', async (_e, id: string) => {
    const r = readUndo().find((x) => x.id === String(id));
    if (!r) throw new Error('MendKit has no record of that change');
    let summary: RunSummary;
    if (r.kind === 'bookmark') summary = await ctx.engine.runSteps('move-undo', `Put back: ${undoLabel(r)}`, 'command', [{ id: 'move-undo-bookmark', name: `Remove ${r.url} from the file manager's list`, admin: false, ok: 'Removed.', problem: 'It could not be removed.', action: async () => removeBookmark(r.url) }], { elevated: isElevated() });
    else if (r.kind === 'browser') {
      const spot = spotsHere().find((s) => s.name === r.name);
      summary = await ctx.engine.runSteps('move-undo', `Put back: ${undoLabel(r)}`, 'command', [{ id: 'move-undo-browser', name: `Put ${r.name}'s own bookmarks and history back`, admin: false, ok: 'Put back.', problem: 'It could not be put back.', action: async () => {
        if (spot && browserOpen(spot)) return { ok: false, note: closeFirstNote(spot, runningNow() === null) };
        // Only files MendKit itself put in place, inside the browser's own folder, are touched.
        const within = (dir: string, p: string) => {
          const rel = path.relative(path.resolve(dir), path.resolve(p));
          return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
        };
        // Every entry must be a browser file MendKit changes, directly in that browser's folder, with its kept copy in
        // MendKit's own backup folder: otherwise nothing is touched.
        const list: unknown[] = Array.isArray(r.placed) ? r.placed : [];
        const good = (p: any): p is Placed =>
          !!spot && typeof p?.path === 'string' && PLACED_NAMES.has(path.basename(p.path)) && path.resolve(path.dirname(p.path)) === path.resolve(spot.dir) && (p.backup === null || (typeof p.backup === 'string' && within(browserBackups, p.backup)));
        if (!spot || !list.length || !list.every(good) || typeof r.backupDir !== 'string' || !within(browserBackups, r.backupDir)) return { ok: false, note: 'The record of this change is not valid, so nothing was changed.' };
        const placed = list as Placed[];
        undoPlaced(placed, r.backupDir);
        return { ok: true, note: `${r.name} opens with the bookmarks and history it had before the move. The old computer's are kept in ${r.backupDir}.` };
      } }], { elevated: isElevated() });
    }
    else {
      const def = undoCommand(r);
      if (!def) throw new Error(r.kind === 'wallpaper' || r.kind === 'favorites' || r.kind === 'default-app' ? 'There was nothing set before, so there is nothing to put back. Change it in the system settings.' : 'This change cannot be put back automatically.');
      summary = await ctx.engine.runSteps('move-undo', `Put back: ${undoLabel(r)}`, 'command', [def], { elevated: isElevated() });
    }
    if (summary.steps[0]?.status === 'ok') writeUndo(readUndoAll().filter((x) => x.id !== r.id));
    return summary;
  });

  // ----- browser data: the old computer's bookmarks and history, shown by the browser here -----
  const browserBackups = path.join(data, 'browser-backups');
  const spotsHere = () => browserSpots(platform, home, process.env.LOCALAPPDATA, app.getPath('appData'));
  /** The process names running now (lower case, without .exe), or null when they cannot be read. */
  const runningNow = (): Set<string> | null => {
    try {
      const out = platform === 'win32' ? execFileSync('tasklist.exe', ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 15000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split(/\r?\n/).map((l) => /^"([^"]+)"/.exec(l)?.[1].replace(/\.exe$/i, '') ?? '') : execFileSync('ps', platform === 'darwin' ? ['-axco', 'comm='] : ['-eo', 'comm='], { timeout: 15000, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\n');
      return new Set(out.map((s) => s.trim().toLowerCase()).filter(Boolean));
    } catch {
      return null;
    }
  };
  /** Open, or not known (the process list could not be read): either way nothing is changed. */
  const browserOpen = (s: BrowserSpot, run = runningNow()) => run === null || s.processes.some((p) => run.has(p.toLowerCase()));
  const closeFirstNote = (s: BrowserSpot, unknown = false) => unknown ? `MendKit could not check whether ${s.name} is open, so nothing was changed. Close ${s.name} and try again.` : `${s.name} is still open. Close it and try again.${s.id === 'edge' && platform === 'win32' ? ' Edge can keep running after its window is closed: right-click its icon by the clock and choose Close, or turn off Startup boost in Edge\'s settings, System and performance (or restart the computer, then do this before opening Edge).' : ''}`;
  /** Browsers here with bookmarks and history from the old computer that they do not show yet. */
  const browsersWaiting = (): BrowserSpot[] => spotsHere().filter((s) => (s.kind === 'chromium' ? chromiumWaiting(s.dir).length > 0 : firefoxWaiting(s.dir) !== null));
  ipcMain.handle('browser-waiting', () => {
    const list = browsersWaiting();
    const run = list.length ? runningNow() : new Set<string>();
    return list.map((s) => ({ id: s.id, name: s.name, open: browserOpen(s, run), note: browserOpen(s, run) ? closeFirstNote(s, run === null) : '' }));
  });
  // The Receive screen: browsers and mail open on this computer lock their files, so a move could not replace them.
  ipcMain.handle('move-open-programs', () => {
    const run = runningNow();
    if (!run) return [];
    const progs = [...spotsHere().map((s) => ({ name: s.name, processes: s.processes })), { name: 'Thunderbird', processes: ['thunderbird', 'thunderbird-bin'] }];
    return progs.filter((p) => p.processes.some((x) => run.has(x.toLowerCase()))).map((p) => p.name);
  });
  ipcMain.handle('browser-place', async (_e, ids: string[], confirmed?: boolean) => {
    requireConfirmed(confirmed, 'Putting the browser data from the old computer in place');
    const want = new Set((Array.isArray(ids) ? ids : []).map(String));
    const list = browsersWaiting().filter((s) => want.has(s.id));
    if (!list.length) throw new Error('No browser here has bookmarks or history from the old computer waiting.');
    const from = 'the old computer';
    const steps: ActionStep[] = list.map((s) => ({
      id: `browser-place-${s.id}`,
      name: `${s.name}: bookmarks and history from the old computer`,
      admin: false,
      ok: 'In place.',
      problem: 'Not put in place.',
      action: async (write) => {
        const run = runningNow();
        if (browserOpen(s, run)) return { ok: false, note: closeFirstNote(s, run === null) };
        const dir = path.join(browserBackups, `${s.id}-${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`);
        // Filled by the engine before each change, so a failure part-way leaves a full record.
        let placed: Placed[] = [];
        let note = '';
        try {
          if (s.kind === 'chromium') {
            const r = placeChromium(s.dir, dir, placed);
            write(`${s.dir}: ${r.files.join(', ')}\n`);
            note = `${s.name} now shows the old computer's ${r.files.filter((f) => f !== 'Bookmarks').length ? 'history' : ''}${r.files.includes('Bookmarks') && r.files.length > 1 ? ' and ' : ''}${r.files.includes('Bookmarks') ? 'bookmarks' : ''}.${r.bookmarksAdded !== null ? ` ${r.bookmarksAdded} bookmarks were added to the ones already here (in "From the old computer" where there were some).` : ''}`;
          } else {
            const r = placeFirefox(s.dir, dir, placed);
            if (!r) return { ok: false, note: 'The profile from the old computer was not found.' };
            write(`${s.dir}: opens ${r.profile}\n`);
            note = `Firefox now opens the old computer's profile (${r.profile}). Its own profile from this computer is kept: about:profiles switches back.`;
          }
        } catch (err) {
          // Part-way: what was changed is put back now. Only if that fails too is it left for the Undo Center.
          const why = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
          try {
            undoPlaced(placed, dir);
            placed = [];
            return { ok: false, note: `${s.name}'s data could not be put in place (${why}), so it was left as it was. Close ${s.name} (and anything else using its files) and try again.` };
          } catch {
            return { ok: false, note: `${s.name}'s data could not be put in place (${why}). Migrate, Undo Center puts back what was changed.` };
          }
        } finally {
          // Recorded whenever something stayed changed, so it can be put back.
          if (placed.length) {
            const journal = readUndoAll();
            journal.push({ kind: 'browser', name: s.name, placed, backupDir: dir, id: crypto.randomBytes(6).toString('hex'), when: new Date().toISOString(), from, computer: thisComputer() });
            writeUndo(journal);
          }
        }
        return { ok: true, note: `${note} What was here before is kept; the Undo Center puts it back.` };
      },
    }));
    return ctx.engine.runSteps('browser-place', 'Browser data from the old computer', 'command', steps, { elevated: isElevated() });
  });

  /** Notes from the plugged-in parts after files arrived from a drive (restore, old drive). */
  const afterArrivalHooks = async (role: MoveRole, files: string[]): Promise<string[]> => {
    const out: string[] = [];
    for (const sup of ITEM_SUPPLIERS) if (sup.afterArrival) out.push(...(await sup.afterArrival(supplierCtx(role), files).catch(() => [])));
    return out;
  };

  return {
    afterArrivalHooks,
    /** The items on an old drive: its user folders and app settings, Outlook, fonts and game saves. */
    oldSendItems: (p: OldProfile) => [...oldItems(p), ...oldMoreItems(p, games), ...ITEM_SUPPLIERS.flatMap((sup) => { const r = sup.items?.(supplierCtx('olddrive', { old: p })); return Array.isArray(r) ? r : []; })],
    games: () => games,
    sendItems,
    extraRoots,
    newArrivalDir,
    destinationOptions,
    afterReceive,
    /** Writes out the move records now (a move stopped part-way, or MendKit closing). */
    flushRecords: () => {
      for (const r of records.values()) {
        try {
          r.flush();
        } catch {
          /* best effort */
        }
      }
    },
    info,
    capture,
    dropStaging,
    noteResults,
    topUpWords,
    localAccounts,
    accountItems,
    machineId,
    /** Settings that arrived (network, restore, old drive), held for the Apply screen. */
    setPending: (bundle: SettingsBundle, dir: string, fromName: string) => {
      pending = { bundle, dir, from: fromName, when: new Date().toISOString() };
    },
    hasPending: () => !!pending,
    /** Browsers with the old computer's bookmarks and history waiting to be put in place. */
    browsersWaiting: () => browsersWaiting().map((s) => s.name),
    pendingSummary: () => (pending ? { from: pending.from, wifi: pending.bundle.wifi.length, printers: pending.bundle.printers.length } : null),
    reportText: () => (lastReport ? reportText(lastReport.report, ctx.technician() ? 'technician' : 'simple', lastResults.length ? matchResults(lastReport.report, lastResults) : undefined) : ''),
    planAccounts,
  };
}

export type MoveCore = ReturnType<typeof registerMoveCore>;
