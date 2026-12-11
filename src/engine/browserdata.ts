/**
 * Browser data after a move: making the browser on the new computer actually show the old computer's bookmarks
 * and history.
 *
 * A move never overwrites anything, so when the browser on the new computer already has its own profile (it
 * almost always does: Edge on every new Windows computer, and any browser opened once), the old computer's files
 * arrive beside the browser's own, as "History (migrated)", and the browser never looks at them. Firefox is the
 * same one level up: the old profile arrives in its own folder, but Firefox keeps opening the new, empty one.
 *
 * Putting them in place is a change the technician chooses, with the browser closed:
 *  - Chrome, Edge and Brave: the old bookmarks are added to the ones here (into "From the old computer" when
 *    there are bookmarks here already, links already here are not added twice); history, the sites' icons,
 *    the most visited sites and the address bar's suggestions replace the new computer's (a new computer's
 *    history is a few minutes of setting up). Everything replaced is kept in MendKit's folder first, and the
 *    Undo Center puts it back.
 *  - Firefox: the old computer's profile becomes the one Firefox opens. The new computer's profile is kept as
 *    it is (about:profiles switches back), and the Undo Center puts the old choice back.
 * Passwords, cookies, autofill and sign-ins never move (Login Data, Cookies, Web Data, key4.db, logins.json).
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { Platform } from './types';

export type BrowserId = 'chrome' | 'edge' | 'brave' | 'firefox';

export interface BrowserSpot {
  id: BrowserId;
  name: string;
  kind: 'chromium' | 'firefox';
  /** Chromium: the Default profile folder. Firefox: the folder with profiles.ini. */
  dir: string;
  /** Its process names (as tasklist or ps shows them, without .exe). */
  processes: string[];
  /** The Migrate item that carries it (the ids stay the same as in 0.20 and 0.21.0). */
  item: string;
}

/**
 * The Chromium profile files that move: bookmarks, history, the sites' icons, the most visited sites and the
 * address bar's suggestions. Never Login Data, Cookies, Web Data (autofill and cards), Local State or Preferences.
 */
export const CHROMIUM_FILES = ['Bookmarks', 'History', 'Favicons', 'Top Sites', 'Shortcuts'];

/** Where each browser keeps its data for this account. */
export function browserSpots(platform: Platform, home: string, localAppData?: string, roamingAppData?: string): BrowserSpot[] {
  if (platform === 'win32') {
    const local = localAppData ?? path.join(home, 'AppData', 'Local');
    const roaming = roamingAppData ?? path.join(home, 'AppData', 'Roaming');
    return [
      { id: 'chrome', name: 'Chrome', kind: 'chromium', dir: path.join(local, 'Google', 'Chrome', 'User Data', 'Default'), processes: ['chrome'], item: 'chrome-bookmarks' },
      { id: 'edge', name: 'Edge', kind: 'chromium', dir: path.join(local, 'Microsoft', 'Edge', 'User Data', 'Default'), processes: ['msedge'], item: 'edge-bookmarks' },
      { id: 'brave', name: 'Brave', kind: 'chromium', dir: path.join(local, 'BraveSoftware', 'Brave-Browser', 'User Data', 'Default'), processes: ['brave'], item: 'brave-bookmarks' },
      { id: 'firefox', name: 'Firefox', kind: 'firefox', dir: path.join(roaming, 'Mozilla', 'Firefox'), processes: ['firefox'], item: 'firefox' },
    ];
  }
  const mac = platform === 'darwin';
  const support = mac ? path.join(home, 'Library', 'Application Support') : path.join(home, '.config');
  return [
    { id: 'chrome', name: 'Chrome', kind: 'chromium', dir: path.join(support, mac ? path.join('Google', 'Chrome') : 'google-chrome', 'Default'), processes: mac ? ['Google Chrome'] : ['chrome'], item: 'chrome-bookmarks' },
    { id: 'edge', name: 'Edge', kind: 'chromium', dir: path.join(support, mac ? 'Microsoft Edge' : 'microsoft-edge', 'Default'), processes: mac ? ['Microsoft Edge'] : ['msedge'], item: 'edge-bookmarks' },
    { id: 'brave', name: 'Brave', kind: 'chromium', dir: path.join(support, 'BraveSoftware', 'Brave-Browser', 'Default'), processes: mac ? ['Brave Browser'] : ['brave'], item: 'brave-bookmarks' },
    { id: 'firefox', name: 'Firefox', kind: 'firefox', dir: mac ? path.join(support, 'Firefox') : path.join(home, '.mozilla', 'firefox'), processes: mac ? ['firefox'] : ['firefox', 'firefox-bin'], item: 'firefox' },
  ];
}

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Copies the old computer's file saved beside the browser's own ("name (migrated).ext", "(migrated 2)", "(restored)"), newest first. */
export function arrivedBeside(dir: string, name: string): string[] {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const re = new RegExp(`^${reEsc(stem)} \\((?:migrated|restored)(?: \\d+)?\\)${reEsc(ext)}$`);
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir).filter((n) => re.test(n));
  } catch {
    return [];
  }
  const withTime = names.flatMap((n) => {
    try {
      const st = fs.statSync(path.join(dir, n));
      return st.isFile() ? [{ p: path.join(dir, n), t: st.mtimeMs }] : [];
    } catch {
      return [];
    }
  });
  return withTime.sort((a, b) => b.t - a.t).map((x) => x.p);
}

/** A file put in place, and where the one it replaced was kept (null when nothing was there). */
export interface Placed {
  path: string;
  backup: string | null;
}

/** Moves a file, across drives too. */
function moveFile(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(from);
  }
}

/** Writes a file through a part file, so a crash never leaves half of it. */
function writeWhole(file: string, text: string): void {
  const part = `${file}.mendkit-part`;
  fs.writeFileSync(part, text);
  fs.renameSync(part, file);
}

// ---------- Chromium bookmarks ----------

/** Chromium's time: microseconds since 1601. */
const webkitNow = () => String(BigInt(Date.now()) * 1000n + 11644473600000000n);

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Adds the old computer's bookmarks to the ones here. Each top level (bookmarks bar, other bookmarks, mobile)
 * that is empty here takes the old one's as they are; one that has bookmarks here gets a folder "From the old
 * computer" at its end. A link already here is not added twice. Every added item gets a new id (and a new guid
 * if its own is taken), and the checksum is left out so the browser writes a fresh one.
 */
export function mergeBookmarks(here: any, old: any): { json: any; added: number } {
  const out = here && typeof here === 'object' && here.roots && typeof here.roots === 'object' ? here : { roots: {}, version: 1 };
  const urls = new Set<string>();
  const guids = new Set<string>();
  let maxId = 0;
  const scan = (n: any) => {
    if (!n || typeof n !== 'object') return;
    const id = Number(n.id);
    if (Number.isFinite(id) && id > maxId) maxId = id;
    if (typeof n.guid === 'string') guids.add(n.guid.toLowerCase());
    if (n.type === 'url' && typeof n.url === 'string') urls.add(n.url);
    if (Array.isArray(n.children)) n.children.forEach(scan);
  };
  Object.values(out.roots).forEach(scan);
  const guid = (g: unknown) => {
    const ok = typeof g === 'string' && GUID.test(g) && !guids.has(g.toLowerCase());
    const v = ok ? (g as string) : crypto.randomUUID();
    guids.add(v.toLowerCase());
    return v;
  };
  const now = webkitNow();
  let added = 0;
  const copy = (n: any, depth: number): any => {
    if (!n || typeof n !== 'object' || depth > 64) return null;
    if (n.type === 'url') {
      if (typeof n.url !== 'string' || !n.url || n.url.length > 65536 || urls.has(n.url)) return null;
      urls.add(n.url);
      added++;
      return { date_added: typeof n.date_added === 'string' ? n.date_added : now, date_last_used: '0', guid: guid(n.guid), id: String(++maxId), name: String(n.name ?? n.url).slice(0, 4096), type: 'url', url: n.url };
    }
    if (n.type === 'folder' || Array.isArray(n.children)) {
      const kids = (Array.isArray(n.children) ? n.children : []).map((c: any) => copy(c, depth + 1)).filter(Boolean);
      if (!kids.length) return null;
      return { children: kids, date_added: typeof n.date_added === 'string' ? n.date_added : now, date_last_used: '0', date_modified: now, guid: guid(n.guid), id: String(++maxId), name: String(n.name ?? 'Folder').slice(0, 4096), type: 'folder' };
    }
    return null;
  };
  const names: Record<string, string> = { bookmark_bar: 'Bookmarks bar', other: 'Other bookmarks', synced: 'Mobile bookmarks' };
  for (const root of ['bookmark_bar', 'other', 'synced']) {
    const from = old?.roots?.[root];
    if (!from || !Array.isArray(from.children) || !from.children.length) continue;
    const kids = from.children.map((c: any) => copy(c, 1)).filter(Boolean);
    if (!kids.length) continue;
    let to = out.roots[root];
    if (!to || typeof to !== 'object') to = out.roots[root] = { children: [], date_added: now, date_last_used: '0', date_modified: now, guid: guid(undefined), id: String(++maxId), name: names[root], type: 'folder' };
    if (!Array.isArray(to.children)) to.children = [];
    if (!to.children.length) to.children.push(...kids);
    else to.children.push({ children: kids, date_added: now, date_last_used: '0', date_modified: now, guid: guid(undefined), id: String(++maxId), name: 'From the old computer', type: 'folder' });
    to.date_modified = now;
  }
  // The browser needs all three top levels, even empty ones.
  for (const root of ['bookmark_bar', 'other', 'synced']) {
    const r = out.roots[root];
    if (!r || typeof r !== 'object') out.roots[root] = { children: [], date_added: now, date_last_used: '0', date_modified: '0', guid: guid(undefined), id: String(++maxId), name: names[root], type: 'folder' };
    else if (!Array.isArray(r.children)) r.children = [];
  }
  delete out.checksum;
  if (out.version === undefined) out.version = 1;
  return { json: out, added };
}

// ---------- what is waiting ----------

/** The Chromium files from the old computer waiting beside the browser's own. */
export function chromiumWaiting(dir: string): string[] {
  return CHROMIUM_FILES.filter((n) => arrivedBeside(dir, n).length > 0);
}

/** The old computer's default Firefox profile (relative path, as profiles.ini writes it), from its profiles.ini. */
export function defaultProfile(ini: string): string | null {
  const sections = iniSections(ini);
  const install = sections.find((s) => /^Install/i.test(s.name) && s.get('Default'));
  if (install) return install.get('Default');
  const marked = sections.find((s) => /^Profile\d+$/i.test(s.name) && s.get('Default') === '1' && s.get('Path'));
  if (marked) return marked.get('Path');
  const first = sections.find((s) => /^Profile\d+$/i.test(s.name) && s.get('Path'));
  return first ? first.get('Path') : null;
}

/** The Firefox profile from the old computer that Firefox does not open yet, or null. */
export function firefoxWaiting(root: string): { profile: string; ini: string } | null {
  const arrived = arrivedBeside(root, 'profiles.ini')[0];
  if (!arrived) return null;
  let want: string | null = null;
  try {
    want = defaultProfile(fs.readFileSync(arrived, 'utf8'));
  } catch {
    return null;
  }
  if (!want || !safeRel(want)) return null;
  try {
    if (!fs.statSync(path.join(root, want)).isDirectory()) return null;
  } catch {
    return null;
  }
  return { profile: want.replace(/\\/g, '/'), ini: arrived };
}

/** A profile path inside the Firefox folder: relative, no "..". */
const safeRel = (p: string) => !path.isAbsolute(p) && !/^[a-z]:/i.test(p) && !p.split(/[\\/]/).some((s) => s === '..' || s === '');

// ---------- ini files (profiles.ini, installs.ini) ----------

interface IniSection {
  name: string;
  get(key: string): string | null;
}

function iniSections(text: string): IniSection[] {
  const out: { name: string; values: Map<string, string> }[] = [];
  let cur: { name: string; values: Map<string, string> } | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const h = /^\[(.+)\]$/.exec(line);
    if (h) {
      cur = { name: h[1], values: new Map() };
      out.push(cur);
      continue;
    }
    const kv = /^([^=;#]+)=(.*)$/.exec(line);
    if (kv && cur) cur.values.set(kv[1].trim().toLowerCase(), kv[2].trim());
  }
  return out.map((s) => ({ name: s.name, get: (k: string) => s.values.get(k.toLowerCase()) ?? null }));
}

/**
 * Sets one key in the sections whose name matches, keeping every other line as it is (the file's own line ends).
 * `remove` takes the key out instead.
 */
export function iniSet(text: string, section: (name: string) => boolean, key: string, value: string | null): string {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let inSec = false;
  let done = false;
  const close = () => {
    if (inSec && !done && value !== null) {
      // Before the blank lines that end the section.
      let i = out.length;
      while (i > 0 && out[i - 1].trim() === '') i--;
      out.splice(i, 0, `${key}=${value}`);
    }
  };
  for (const line of lines) {
    const h = /^\s*\[(.+)\]\s*$/.exec(line);
    if (h) {
      close();
      inSec = section(h[1]);
      done = false;
      out.push(line);
      continue;
    }
    const kv = /^\s*([^=;#]+?)\s*=/.exec(line);
    if (inSec && kv && kv[1].toLowerCase() === key.toLowerCase()) {
      if (value !== null && !done) out.push(`${key}=${value}`);
      done = true;
      continue;
    }
    out.push(line);
  }
  close();
  return out.join(eol);
}

// ---------- putting things in place ----------

/**
 * Chrome, Edge or Brave (closed): the old computer's files that arrived beside the browser's own go in place.
 * Bookmarks are added to the ones here; history and the rest replace the new computer's, which are kept in
 * `backupDir` (with their journal files, so the browser never mixes the two).
 */
export function placeChromium(dir: string, backupDir: string, placed: Placed[] = []): { placed: Placed[]; bookmarksAdded: number | null; files: string[] } {
  // `placed` is filled as each change is made (before it, where it can be), so a failure part-way still leaves a
  // record of everything that was changed, for the rollback or the Undo Center.
  const files: string[] = [];
  let bookmarksAdded: number | null = null;
  for (const name of CHROMIUM_FILES) {
    const copies = arrivedBeside(dir, name);
    if (!copies.length) continue;
    const [newest, ...older] = copies;
    const here = path.join(dir, name);
    const has = fs.existsSync(here);
    if (name === 'Bookmarks') {
      let oldJson: any;
      try {
        oldJson = JSON.parse(fs.readFileSync(newest, 'utf8'));
      } catch {
        continue; // the old computer's bookmarks cannot be read: the ones here stay as they are
      }
      let hereJson: any = null;
      if (has) {
        try {
          hereJson = JSON.parse(fs.readFileSync(here, 'utf8'));
        } catch {
          hereJson = null; // not readable here: the old computer's take its place (the file here is kept first)
        }
      }
      if (hereJson) {
        const merged = mergeBookmarks(hereJson, oldJson);
        const backup = path.join(backupDir, name);
        fs.mkdirSync(backupDir, { recursive: true });
        fs.copyFileSync(here, backup, fs.constants.COPYFILE_EXCL);
        placed.push({ path: here, backup });
        writeWhole(here, JSON.stringify(merged.json, null, 3));
        moveFile(newest, path.join(backupDir, 'from old computer', path.basename(newest)));
        for (const o of older) moveFile(o, path.join(backupDir, 'from old computer', path.basename(o)));
        bookmarksAdded = merged.added;
        files.push(name);
        continue;
      }
    }
    // Replaced: the browser's own file and its journals are kept, then the old computer's takes its name.
    let backup: string | null = null;
    for (const extra of ['-journal', '-wal', '-shm', '']) {
      const f = `${here}${extra}`;
      if (!fs.existsSync(f)) continue;
      const to = path.join(backupDir, `${name}${extra}`);
      moveFile(f, to);
      if (!extra) backup = to;
      else placed.push({ path: f, backup: to });
    }
    placed.push({ path: here, backup });
    fs.renameSync(newest, here);
    for (const o of older) moveFile(o, path.join(backupDir, 'from old computer', path.basename(o)));
    files.push(name);
  }
  return { placed, bookmarksAdded, files };
}

/**
 * Firefox (closed): the old computer's profile becomes the one Firefox opens, for every Firefox installed here
 * (profiles.ini and installs.ini). Both files are kept in `backupDir` first; the new computer's own profile
 * stays as it is.
 */
export function placeFirefox(root: string, backupDir: string, placed: Placed[] = []): { profile: string; placed: Placed[] } | null {
  const w = firefoxWaiting(root);
  if (!w) return null;
  fs.mkdirSync(backupDir, { recursive: true });
  const iniFile = path.join(root, 'profiles.ini');
  let ini = '';
  if (fs.existsSync(iniFile)) {
    // Kept first; if it cannot be kept, nothing is changed (the error stops here).
    ini = fs.readFileSync(iniFile, 'utf8');
    const b = path.join(backupDir, 'profiles.ini');
    fs.copyFileSync(iniFile, b, fs.constants.COPYFILE_EXCL);
    placed.push({ path: iniFile, backup: b });
  } else {
    ini = '[General]\nStartWithLastProfile=1\nVersion=2\n';
    placed.push({ path: iniFile, backup: null });
  }
  const want = w.profile;
  const sections = iniSections(ini);
  // The profile must be listed (MendKit lists it when it arrives); otherwise it is added now.
  let mine = sections.find((s) => /^Profile\d+$/i.test(s.name) && (s.get('Path') ?? '').replace(/\\/g, '/') === want);
  if (!mine) {
    const next = Math.max(-1, ...sections.filter((s) => /^Profile\d+$/i.test(s.name)).map((s) => Number(s.name.slice(7)))) + 1;
    ini = `${ini.replace(/\s*$/, '')}\n\n[Profile${next}]\nName=${path.basename(want).replace(/^[^.]+\./, '')} (old computer)\nIsRelative=1\nPath=${want}\n`;
    mine = iniSections(ini).find((s) => s.name === `Profile${next}`);
  }
  const mineName = mine!.name;
  // Firefox 67 and later: each installed Firefox opens its [Install...] section's Default.
  ini = iniSet(ini, (n) => /^Install/i.test(n), 'Default', want);
  // Older Firefox: the profile marked Default=1.
  ini = iniSet(ini, (n) => /^Profile\d+$/i.test(n) && n !== mineName, 'Default', null);
  ini = iniSet(ini, (n) => n === mineName, 'Default', '1');
  ini = iniSet(ini, (n) => n === 'General', 'StartWithLastProfile', '1');
  writeWhole(iniFile, ini);
  const installs = path.join(root, 'installs.ini');
  if (fs.existsSync(installs)) {
    const text = fs.readFileSync(installs, 'utf8');
    const b = path.join(backupDir, 'installs.ini');
    fs.copyFileSync(installs, b, fs.constants.COPYFILE_EXCL);
    placed.push({ path: installs, backup: b });
    writeWhole(installs, iniSet(text, () => true, 'Default', want));
  }
  // The old computer's own profiles.ini and installs.ini that arrived beside these: kept, so this is not offered again.
  for (const f of [...arrivedBeside(root, 'profiles.ini'), ...arrivedBeside(root, 'installs.ini')]) moveFile(f, path.join(backupDir, 'from old computer', path.basename(f)));
  return { profile: want, placed };
}

/**
 * Undo: every file put in place goes back to what was there before (the browser closed). A file that was not
 * there before is moved into the backup folder rather than deleted, so the old computer's copy is never lost.
 */
/** The only file names putting browser data in place ever changes. */
export const PLACED_NAMES = new Set([...CHROMIUM_FILES.flatMap((n) => [n, `${n}-journal`, `${n}-wal`, `${n}-shm`]), 'profiles.ini', 'installs.ini']);

export function undoPlaced(list: Placed[], backupDir: string): void {
  for (const p of [...list].reverse()) {
    if (p.backup) {
      if (!fs.existsSync(p.backup)) throw new Error(`The copy kept of ${path.basename(p.path)} is gone, so it cannot be put back.`);
      if (fs.existsSync(p.path)) moveFile(p.path, path.join(backupDir, 'put back', `${path.basename(p.path)}-${crypto.randomBytes(3).toString('hex')}`));
      fs.copyFileSync(p.backup, p.path);
    } else if (fs.existsSync(p.path)) moveFile(p.path, path.join(backupDir, 'put back', `${path.basename(p.path)}-${crypto.randomBytes(3).toString('hex')}`));
  }
}

/**
 * After a move to a new computer replaced Firefox's (or Thunderbird's) profiles.ini with the old computer's: a copy
 * of the program installed here that the old file does not name (installed in another folder than on the old
 * computer, so Firefox gives it another install id) is pointed at the old computer's default profile too, so it
 * opens that one and does not make a new, empty profile. `mineIni` and `mineInstalls` are this computer's own files
 * as the move kept them (MendKit Replaced). Returns how many installs were pointed at the old profile.
 */
export function adoptInstalls(root: string, mineIni: string | null, mineInstalls: string | null): number {
  const iniFile = path.join(root, 'profiles.ini');
  let ini: string;
  try {
    ini = fs.readFileSync(iniFile, 'utf8');
  } catch {
    return 0;
  }
  const want = defaultProfile(ini);
  if (!want || !safeRel(want) || !fs.existsSync(path.join(root, want))) return 0;
  const read = (f: string | null) => {
    try {
      return f ? fs.readFileSync(f, 'utf8') : '';
    } catch {
      return '';
    }
  };
  const eol = ini.includes('\r\n') ? '\r\n' : '\n';
  let added = 0;
  const have = new Set(iniSections(ini).map((x) => x.name.toLowerCase()));
  let more = '';
  for (const sec of iniSections(read(mineIni))) {
    if (!/^Install[0-9A-F]+$/i.test(sec.name) || have.has(sec.name.toLowerCase())) continue;
    more += `${eol}[${sec.name}]${eol}Default=${want}${eol}Locked=1${eol}`;
    added++;
  }
  if (more) writeWhole(iniFile, `${ini.replace(/\s*$/, '')}${eol}${more}`);
  const instFile = path.join(root, 'installs.ini');
  const inst = read(instFile);
  const haveI = new Set(iniSections(inst).map((x) => x.name.toLowerCase()));
  let moreI = '';
  for (const sec of iniSections(read(mineInstalls))) {
    if (!/^[0-9A-F]+$/i.test(sec.name) || haveI.has(sec.name.toLowerCase())) continue;
    moreI += `${eol}[${sec.name}]${eol}Default=${want}${eol}Locked=1${eol}`;
  }
  if (moreI) writeWhole(instFile, `${inst.replace(/\s*$/, '')}${eol}${moreI}`);
  return added;
}
