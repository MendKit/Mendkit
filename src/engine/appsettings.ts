import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { freeTarget, hashFile, stagedFiles } from './migrate';
import { PathMap, rewriteText } from './pathmap';
import { normKey, RegKeyDump, RegistryIO, RegType, sameValue, UndoValue } from './registry';
import { Platform } from './types';

/**
 * Settings rules for common programs, in the spirit of Microsoft USMT's MigApp.xml: for each program, how to
 * tell it is installed and its version, which files, folders and registry keys hold its settings on each
 * system, what to leave out, and which versions can take them. The rules are data: definitions/appsettings.json,
 * plus the technician's own rules (learn mode) in appsettings.user.json in MendKit's data folder.
 *
 * Passwords, sign-in tokens, cookies, keys and licence codes are never read: every rule's own exclusions are
 * joined by the patterns below, which apply to every file, folder, registry key and value, whatever a rule says.
 *
 * Restoring changes the new computer, so everything it replaces is copied to MendKit's undo folder first and a
 * record is written before anything changes; the Undo Center puts it back. A customer's own data files (kind
 * "data") are never replaced and never removed by an undo: an arriving file whose name is taken is saved beside it.
 */

// ---------------------------------------------------------------------------------------------------------
// What is never moved
// ---------------------------------------------------------------------------------------------------------

/** File and folder names that hold passwords, tokens, cookies, keys, password databases or licence files. */
export const SECRET_FILE =
  /pass(word|wd|phrase)|credential|secret|token|cookie|oauth|keychain|keyring|wallet|(^|[^a-z])(pass|pwd|vault|auth|logins?)([^a-z]|$)|^(key[34]\.db|cert[89]\.db|signons\.sqlite|login data( for account)?(-journal)?|web data(-journal)?|local state|\.git-credentials|\.netrc|_netrc|id_(rsa|dsa|ecdsa|ed25519)|authorized_keys|license\.sublime_license|rarreg\.key|local storage|session storage|indexeddb|service worker)$|\.(pem|key|keyx|pfx|p12|kdbx|kdb|ppk|gpg|jks|keystore|sst|ovpn)$/i;
/** Registry value names and settings-file keys that hold secrets or licence codes. */
export const SECRET_VALUE = /pass(word|wd|phrase)?|pwd|secret|token|credential|cookie|private.?key|api.?key|access.?key|auth.?(code|key|data|info)|licen[cs]e.?(key|code)|product.?(key|id)|serial(.?(number|no|key))?$|activation|reg.?(code|key)|unlock.?code|stream.?key/i;
/** Registry key names that hold secrets or licences as a whole. */
export const SECRET_KEY = /^(credentials?|secrets?|tokens?|passwords?|auth|oauth|license|licensing|licenses|activation|registration)$/i;

/** Known stores of saved passwords and sign-ins. No rule may reach into one (checked by the tests). */
export const KNOWN_STORES: Record<Platform, string[]> = {
  win32: ['%APPDATA%\\Microsoft\\Credentials', '%LOCALAPPDATA%\\Microsoft\\Credentials', '%APPDATA%\\Microsoft\\Protect', '%LOCALAPPDATA%\\Microsoft\\Vault', '%APPDATA%\\Microsoft\\SystemCertificates', '%LOCALAPPDATA%\\Google\\Chrome\\User Data', '%LOCALAPPDATA%\\Microsoft\\Edge\\User Data', '%APPDATA%\\Mozilla\\Firefox\\Profiles', '%USERPROFILE%\\.ssh', '%USERPROFILE%\\.git-credentials'],
  darwin: ['~/Library/Keychains', '~/Library/Cookies', '~/Library/Application Support/Google/Chrome', '~/.ssh', '~/Library/Accounts'],
  linux: ['~/.local/share/keyrings', '~/.ssh', '~/.gnupg', '~/.config/google-chrome', '~/.mozilla/firefox', '~/.password-store'],
};

/**
 * Places that start programs by themselves (at sign-in, with every shell, through Explorer or COM) and policy
 * keys. No rule may restore into one: a rule file shared by someone else, or a rule that arrived from another
 * computer, must not be able to plant something that runs on the new computer. Checked for MendKit's own rules,
 * the technician's, imported ones and those that come with a move.
 */
export const AUTOSTART_KEY = /\\(Classes|Policies)(\\|$)|\\Microsoft\\Windows\\CurrentVersion\\(Run|RunOnce|RunOnceEx|RunServices|RunServicesOnce|Policies|ShellServiceObjectDelayLoad|Explorer\\(StartupApproved|Shell Folders|User Shell Folders|ShellExecuteHooks|Browser Helper Objects))(\\|$)|\\Microsoft\\Windows NT\\CurrentVersion\\(Winlogon|Image File Execution Options|Windows|SilentProcessExit|AppCompatFlags)(\\|$)|\\Microsoft\\(Command Processor|Active Setup)(\\|$)/i;
const SHELL_START = '\\.(bashrc|bash_profile|bash_login|profile|zshrc|zprofile|zshenv|zlogin|xprofile|xinitrc|xsessionrc|pam_environment)';
export const AUTOSTART_PATH: Record<Platform, RegExp> = {
  win32: /\\Start Menu\\Programs\\Startup(\\|$)/i,
  darwin: new RegExp(`^~/(Library/(LaunchAgents|LaunchDaemons|StartupItems)|${SHELL_START}|\\.config/fish)(/|$)`),
  linux: new RegExp(`^~/(\\.config/(autostart|systemd|environment\\.d|fish)|${SHELL_START})(/|$)`),
};

/** Caches, logs and lock files: left out of every settings folder. */
export const DEFAULT_EXCLUDE = ['Cache', 'Caches', 'cache', 'Code Cache', 'GPUCache', 'ShaderCache', 'DawnCache', 'GrShaderCache', 'Crashpad', 'CrashDumps', 'crashes', 'Crash Reports', 'logs', 'Logs', '*.log', '*.lock', 'lock', '.lock', 'parent.lock', 'lockfile', '*.tmp', 'Temp', 'tmp', 'thumbnails', 'Thumbnails', '*.dmp'];

// ---------------------------------------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------------------------------------

export interface FileLoc {
  id: string;
  label: string;
  /** settings: the program's own settings (replaced, with a backup). data: the customer's files (never replaced). */
  kind?: 'settings' | 'data';
  win32?: string | string[];
  darwin?: string | string[];
  linux?: string | string[];
  /** Names or patterns (* and ?) to leave out anywhere below. */
  exclude?: string[];
  /** Only these files directly in the folder. */
  only?: string[];
  /** Text files (patterns) whose paths are rewritten for the new computer. */
  rewrite?: string[];
  /** A cleaner applied to matching files before they leave the old computer: filezilla, ini-secrets, json-secrets. */
  sanitize?: { name: string; files: string[] };
  /** Not ticked unless the technician ticks it. */
  optional?: boolean;
  /** Can be very large (game libraries, device backups): shown with its size. */
  large?: boolean;
  /** The files work on the other systems too, so they can go to a Mac or Linux computer (or back). */
  crossSystem?: boolean;
}

export interface RegLoc {
  id: string;
  label: string;
  key: string;
  /** Subkeys (relative, patterns) to leave out. */
  skipKeys?: string[];
  /** Value names (patterns) to leave out, on top of SECRET_VALUE. */
  skipValues?: string[];
}

export type CompatRule = 'any' | 'newer-or-same' | 'same-major';

export interface SettingsRule {
  id: string;
  name: string;
  /** The app in definitions/apps.json this rule belongs to. */
  app?: string;
  detect: {
    win32?: { arp?: string[]; appx?: string; files?: string[]; builtin?: boolean };
    darwin?: { apps?: string[]; builtin?: boolean };
    linux?: { bins?: string[]; flatpak?: string; snap?: string; builtin?: boolean };
  };
  files?: FileLoc[];
  registry?: RegLoc[];
  compat: { rule: CompatRule; min?: string; note?: string };
  /** Programs that must be closed while their settings are restored, per system (process names). */
  closeFirst?: Partial<Record<Platform, string[]>>;
  before?: string;
  after?: string;
  note?: string;
  /** A rule from the technician's own rules file. */
  user?: boolean;
}

export interface RuleSet {
  rules: SettingsRule[];
  problems: string[];
}

const ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VARS: Record<Platform, string[]> = {
  win32: ['APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'PROGRAMDATA', 'PUBLIC', 'DOCUMENTS', 'PROGRAMFILES', 'PROGRAMFILES(X86)'],
  darwin: [],
  linux: [],
};

export const locPaths = (l: FileLoc, p: Platform): string[] => {
  const v = l[p];
  return v === undefined ? [] : Array.isArray(v) ? v : [v];
};

/** Plain-language problems with one rule. Empty when it is fine. */
export function ruleProblems(r: SettingsRule): string[] {
  const out: string[] = [];
  const at = `Settings rule "${r.id}"`;
  if (!ID.test(String(r.id ?? ''))) out.push(`${at}: the id must be lower-case letters, digits and dashes`);
  if (!r.name || typeof r.name !== 'string') out.push(`${at}: no name`);
  if (!r.detect || typeof r.detect !== 'object' || !Object.keys(r.detect).length) out.push(`${at}: no way to tell the program is installed (detect)`);
  for (const [p, d] of Object.entries(r.detect ?? {})) {
    for (const re of (d as { arp?: string[] }).arp ?? []) {
      try {
        new RegExp(re, 'i');
      } catch {
        out.push(`${at}: the ${p} detect pattern "${re}" is not valid`);
      }
    }
  }
  if (!r.compat || !['any', 'newer-or-same', 'same-major'].includes(r.compat.rule)) out.push(`${at}: compat.rule must be any, newer-or-same or same-major`);
  if (r.compat?.min && !/^\d+(\.\d+)*$/.test(r.compat.min)) out.push(`${at}: compat.min must be a version number`);
  if (!(r.files?.length || r.registry?.length || r.after || r.note)) out.push(`${at}: moves nothing and says nothing`);
  const ids = new Set<string>();
  for (const l of r.files ?? []) {
    if (!ID.test(l.id) || ids.has(l.id)) out.push(`${at}: location "${l.id}" has a bad or repeated id`);
    ids.add(l.id);
    if (!l.label) out.push(`${at}, ${l.id}: no label`);
    const all = (['win32', 'darwin', 'linux'] as Platform[]).flatMap((p) => locPaths(l, p).map((t) => ({ p, t })));
    if (!all.length) out.push(`${at}, ${l.id}: no path for any system`);
    for (const { p, t } of all) out.push(...templateProblems(t, p).map((m) => `${at}, ${l.id} (${p}): ${m}`));
    for (const n of [...(l.exclude ?? []), ...(l.only ?? []), ...(l.rewrite ?? [])]) if (/[\\/]/.test(n)) out.push(`${at}, ${l.id}: "${n}" must be a name or pattern, not a path`);
    for (const n of l.only ?? []) if (SECRET_FILE.test(n)) out.push(`${at}, ${l.id}: "${n}" looks like a password, key or sign-in store`);
    if (l.sanitize && !SANITIZERS[l.sanitize.name]) out.push(`${at}, ${l.id}: unknown cleaner "${l.sanitize.name}"`);
    if (l.kind === 'data' && (l.rewrite?.length || l.sanitize)) out.push(`${at}, ${l.id}: data files are copied as they are, never changed`);
  }
  for (const g of r.registry ?? []) {
    if (!ID.test(g.id) || ids.has(g.id)) out.push(`${at}: registry location "${g.id}" has a bad or repeated id`);
    ids.add(g.id);
    const k = normKey(g.key);
    if (!k) out.push(`${at}, ${g.id}: "${g.key}" is not a key under HKCU or HKLM`);
    else if (!/^(HKCU\\Software\\|HKLM\\SOFTWARE\\)/i.test(k)) out.push(`${at}, ${g.id}: settings keys must be under HKCU\\Software or HKLM\\SOFTWARE`);
    else if (/^(HKCU\\Software|HKLM\\SOFTWARE)(\\(WOW6432Node|Microsoft|Classes|Policies))?$/i.test(k)) out.push(`${at}, ${g.id}: "${g.key}" is too wide; name the program's own key`);
    if (k && k.split('\\').some((s) => SECRET_KEY.test(s))) out.push(`${at}, ${g.id}: "${g.key}" looks like a password or licence store`);
    if (k && AUTOSTART_KEY.test(k)) out.push(`${at}, ${g.id}: "${g.key}" is a place that starts programs by itself or holds policies`);
    for (const s of [...(g.skipKeys ?? []), ...(g.skipValues ?? [])]) {
      try {
        new RegExp(s, 'i');
      } catch {
        out.push(`${at}, ${g.id}: the pattern "${s}" is not valid`);
      }
    }
  }
  for (const t of [r.before, r.after, r.note, r.compat?.note]) if (t && /!/.test(t)) out.push(`${at}: no exclamation marks in its text`);
  return out;
}

/** Problems with one path template: unknown variables, relative paths, ".." and paths into password stores. */
export function templateProblems(t: string, p: Platform): string[] {
  const out: string[] = [];
  if (p === 'win32') {
    const vars = [...t.matchAll(/%([^%]+)%/g)].map((m) => m[1].toUpperCase());
    if (!/^%[^%]+%/.test(t)) out.push(`"${t}" must start with a folder variable such as %APPDATA%`);
    for (const v of vars) if (!VARS.win32.includes(v)) out.push(`"${t}" uses %${v}%, which MendKit does not know`);
    if (/\//.test(t)) out.push(`"${t}" must use backslashes`);
  } else {
    if (!t.startsWith('~/')) out.push(`"${t}" must start with ~/ (the home folder)`);
    if (/\\/.test(t)) out.push(`"${t}" must use forward slashes`);
  }
  const segs = t.split(/[\\/]/);
  if (segs.some((s) => s === '..' || s === '.')) out.push(`"${t}" must not contain . or ..`);
  // A pattern in place of the program's own folder (%APPDATA%\*, ~/.config/*) would take every program's settings.
  const wideAt = p === 'win32' ? 1 : segs[1] === '.local' && segs[2] === 'share' ? 3 : segs[1] === 'Library' && /^(Application Support|Preferences|Containers|Group Containers)$/.test(segs[2] ?? '') ? 3 : segs[1] === '.config' || segs[1] === 'Library' ? 2 : 1;
  if (segs.length < 2 || (segs.length === 2 && segs[1] === '*') || (segs[wideAt] ?? '').includes('*')) out.push(`"${t}" is too wide; name the program's own folder`);
  if (AUTOSTART_PATH[p].test(t)) out.push(`"${t}" is a place that starts programs by itself`);
  if (segs.slice(1).some((s) => SECRET_FILE.test(s) && !s.includes('*'))) out.push(`"${t}" looks like a password, key or sign-in store`);
  const low = t.toLowerCase().replace(/\//g, '\\');
  for (const store of KNOWN_STORES[p]) {
    const s = store.toLowerCase().replace(/\//g, '\\');
    if (low === s || low.startsWith(s + '\\') || s.startsWith(low + '\\')) out.push(`"${t}" reaches the saved-password store ${store}`);
  }
  return out;
}

export function loadSettingsRules(definitionsDir: string, userFile?: string): RuleSet {
  const builtIn = JSON.parse(fs.readFileSync(path.join(definitionsDir, 'appsettings.json'), 'utf8')) as { rules: SettingsRule[] };
  const problems: string[] = [];
  const rules: SettingsRule[] = [];
  const ids = new Set<string>();
  for (const r of builtIn.rules) {
    const p = ruleProblems(r);
    if (p.length || ids.has(r.id)) throw new Error(p.length ? p.join('; ') : `Duplicate settings rule ${r.id}`);
    ids.add(r.id);
    rules.push(r);
  }
  for (const r of userFile ? readUserRules(userFile) : []) {
    const p = ruleProblems(r);
    if (p.length) problems.push(...p);
    else if (ids.has(r.id)) problems.push(`Your rule "${r.id}" has the same id as one of MendKit's and was not used. Rename it.`);
    else {
      ids.add(r.id);
      rules.push({ ...r, user: true });
    }
  }
  return { rules, problems };
}

/** The technician's own rules (learn mode). A missing file is an empty list; an unreadable one is kept aside, never overwritten. */
export function readUserRules(file: string): SettingsRule[] {
  if (!fs.existsSync(file)) return [];
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (d?.mendkit === 'appsettings' && Array.isArray(d.rules)) return d.rules;
  } catch {
    /* kept aside below */
  }
  const aside = `${file}.unreadable-${Date.now()}`;
  fs.renameSync(file, aside);
  return [];
}

export function writeUserRules(file: string, rules: SettingsRule[]): void {
  const clean = rules.map(({ user: _u, ...r }) => r);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.mendkit-part`;
  fs.writeFileSync(tmp, JSON.stringify({ mendkit: 'appsettings', version: 1, rules: clean }, null, 1));
  fs.renameSync(tmp, file);
}

// ---------------------------------------------------------------------------------------------------------
// Versions
// ---------------------------------------------------------------------------------------------------------

/** The numbers of a version, ignoring words around it: "8.6.9 (64-bit)" is [8, 6, 9]. Empty when there is none. */
export function parseVersion(v: string | undefined | null): number[] {
  const m = /\d+(\.\d+)*/.exec(String(v ?? ''));
  return m ? m[0].split('.').map(Number) : [];
}

export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Can settings from version `oldV` go onto version `newV`? The answer, and why in one sentence. */
export function compatible(r: Pick<SettingsRule, 'compat' | 'name'>, oldV: string, newV: string): { ok: boolean | null; why: string } {
  const o = parseVersion(oldV);
  const n = parseVersion(newV);
  if (r.compat.min && n.length && compareVersions(newV, r.compat.min) < 0) return { ok: false, why: `${r.name} ${newV} is older than ${r.compat.min}, the first version these settings work with. Update it first.` };
  if (r.compat.rule === 'any') return { ok: true, why: o.length && n.length ? `Settings from ${oldV} work in ${newV}.` : 'These settings work with any version.' };
  if (!o.length || !n.length) return { ok: null, why: `MendKit could not read ${!o.length ? 'the old' : 'the new'} version, so it cannot check the settings fit. Tick it only if both are the same version or the new one is newer.` };
  if (r.compat.rule === 'same-major' && o[0] !== n[0]) return { ok: false, why: `The old computer had version ${oldV} and this one has ${newV}. ${r.name} keeps these settings per main version, so they would not be read.` };
  if (compareVersions(newV, oldV) < 0) return { ok: false, why: `The old computer had a newer version (${oldV}) than this one (${newV}). Update ${r.name} here first, then restore.` };
  return { ok: true, why: compareVersions(newV, oldV) === 0 ? `Same version on both computers (${newV}).` : `Settings from ${oldV} work in the newer ${newV}.` };
}

// ---------------------------------------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------------------------------------

/** Where the folder variables point on one computer. */
export interface PathEnv {
  platform: Platform;
  home: string;
  appData?: string;
  localAppData?: string;
  programData?: string;
  public?: string;
  documents?: string;
  programFiles?: string;
  programFilesX86?: string;
}

export function pathEnvFrom(platform: Platform, home: string, env: NodeJS.ProcessEnv, documents?: string): PathEnv {
  if (platform !== 'win32') return { platform, home, documents: documents ?? path.posix.join(home, 'Documents') };
  return {
    platform,
    home,
    appData: env.APPDATA ?? path.win32.join(home, 'AppData', 'Roaming'),
    localAppData: env.LOCALAPPDATA ?? path.win32.join(home, 'AppData', 'Local'),
    programData: env.ProgramData ?? env.PROGRAMDATA ?? 'C:\\ProgramData',
    public: env.PUBLIC ?? 'C:\\Users\\Public',
    documents: documents ?? path.win32.join(home, 'Documents'),
    programFiles: env.ProgramFiles ?? env.PROGRAMFILES ?? 'C:\\Program Files',
    programFilesX86: env['ProgramFiles(x86)'] ?? env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)',
  };
}

/** A template with its variables filled in (globs left as they are), or null when a variable is not known here. */
export function expandTemplate(t: string, e: PathEnv): string | null {
  if (e.platform !== 'win32') return t.startsWith('~/') ? path.posix.join(e.home, t.slice(2)) : null;
  const map: Record<string, string | undefined> = { APPDATA: e.appData, LOCALAPPDATA: e.localAppData, USERPROFILE: e.home, PROGRAMDATA: e.programData, PUBLIC: e.public, DOCUMENTS: e.documents, PROGRAMFILES: e.programFiles, 'PROGRAMFILES(X86)': e.programFilesX86 };
  let bad = false;
  const out = t.replace(/%([^%]+)%/g, (_m, v: string) => {
    const x = map[v.toUpperCase()];
    if (!x) bad = true;
    return x ?? '';
  });
  return bad ? null : out;
}

const globRe = (g: string, win: boolean) => new RegExp(`^${g.split(/([*?])/).map((s) => (s === '*' ? '.*' : s === '?' ? '.' : s.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`, win ? 'i' : '');
export const matchName = (pattern: string, name: string, win = true): boolean => globRe(pattern, win).test(name);

/**
 * Every existing path a template names on this computer, with the names its * parts matched (in order), so
 * the same names can be used on the new computer. `readdir` is fs.readdirSync, or a stand-in in the tests.
 */
export function resolveTemplate(t: string, e: PathEnv, readdir: (p: string) => string[] = (p) => fs.readdirSync(p), exists: (p: string) => boolean = (p) => fs.existsSync(p)): { path: string; parts: string[] }[] {
  const full = expandTemplate(t, e);
  if (!full) return [];
  const P = e.platform === 'win32' ? path.win32 : path.posix;
  const segs = full.split(P.sep);
  let acc: { path: string; parts: string[] }[] = [{ path: segs[0] || P.sep, parts: [] }];
  for (const s of segs.slice(1)) {
    if (!s) continue;
    const next: { path: string; parts: string[] }[] = [];
    for (const a of acc) {
      if (/[*?]/.test(s)) {
        let names: string[] = [];
        try {
          names = readdir(a.path);
        } catch {
          continue;
        }
        for (const n of names.sort()) if (matchName(s, n, e.platform === 'win32')) next.push({ path: P.join(a.path, n), parts: [...a.parts, n] });
      } else next.push({ path: P.join(a.path, s), parts: a.parts });
    }
    acc = next;
  }
  return acc.filter((a) => exists(a.path));
}

/** The path a template names on the new computer, with the * parts filled in from the old computer's names. */
export function targetFromTemplate(t: string, e: PathEnv, parts: string[]): string | null {
  const full = expandTemplate(t, e);
  if (!full) return null;
  let i = 0;
  const P = e.platform === 'win32' ? path.win32 : path.posix;
  const out = full
    .split(P.sep)
    .map((s) => (/[*?]/.test(s) ? parts[i++] : s))
    .join(P.sep);
  return i === parts.length && parts.every((x) => x && !/[\\/]/.test(x) && x !== '..' && x !== '.') ? out : null;
}

/**
 * The Linux variant a template belongs to: native (~/.config), Flatpak (~/.var/app/<id>) or Snap (~/snap/<name>),
 * so settings go to the same kind of install on the new computer.
 */
export function linuxVariant(t: string): { kind: 'native' | 'flatpak' | 'snap'; id?: string } {
  const f = /^~\/\.var\/app\/([^/]+)\//.exec(t);
  if (f) return { kind: 'flatpak', id: f[1] };
  const s = /^~\/snap\/([^/]+)\//.exec(t);
  if (s) return { kind: 'snap', id: s[1] };
  return { kind: 'native' };
}

/**
 * True when a restore target is somewhere settings may go: inside the user's home or ProgramData (Windows), and
 * never inside the system's own folders. Checked on the new computer for every path, including those in a
 * manifest that arrived from the other computer.
 */
export function targetAllowed(p: string, e: PathEnv): boolean {
  const P = e.platform === 'win32' ? path.win32 : path.posix;
  const norm = (x: string) => (e.platform === 'win32' ? P.resolve(x).toLowerCase() : P.resolve(x));
  const t = norm(p);
  const inside = (root?: string) => !!root && (t === norm(root) || t.startsWith(norm(root) + P.sep));
  if (!P.isAbsolute(p) || p.split(/[\\/]/).includes('..')) return false;
  if (e.platform === 'win32') {
    if (/^[a-z]:\\windows(\\|$)/i.test(t)) return false;
    return inside(e.home) || inside(e.programData) || inside(e.public);
  }
  return inside(e.home);
}

// ---------------------------------------------------------------------------------------------------------
// Cleaners (applied on the old computer, to a copy, before anything leaves it)
// ---------------------------------------------------------------------------------------------------------

export const SANITIZERS: Record<string, (text: string) => string> = {
  /**
   * FileZilla's site list and recent servers: saved passwords removed, and sites that used them set to ask
   * for the password instead (Logontype 1 "Normal" and 4 "Account" become 2 "Ask for password").
   */
  filezilla: (t) =>
    t
      .replace(/[ \t]*<Pass\b[^>]*\/>\r?\n?/g, '')
      .replace(/[ \t]*<Pass\b[^>]*>[\s\S]*?<\/Pass>\r?\n?/g, '')
      .replace(/<Logontype>\s*[14]\s*<\/Logontype>/g, '<Logontype>2</Logontype>')
      .replace(/(<Setting name="(Proxy password|Master password encryptor)"[^>]*>)[\s\S]*?(<\/Setting>)/g, '$1$3'),
  /** INI files: every line whose key looks like a password, token or licence code is left out. */
  'ini-secrets': (t) =>
    t
      .split(/(?<=\n)/)
      .filter((l) => {
        const m = /^\s*([^=;#[\r\n]+?)\s*=/.exec(l);
        return !m || !SECRET_VALUE.test(m[1]);
      })
      .join(''),
  /**
   * XML settings files (Kodi's guisettings.xml, advancedsettings.xml, sources.xml): the text of every element whose
   * name, or whose id, name or key attribute, looks like a password or token is emptied (<pass>x</pass>,
   * <setting id="services.webserverpassword">x</setting>), such attributes are emptied (password="x"), and a
   * user name and password written into an address (smb://ann:secret@nas/Movies) are taken out of it.
   */
  'xml-secrets': (t) =>
    t
      .replace(/(<([A-Za-z_][\w:.-]*)\b[^>]*?\b(?:id|name|key)\s*=\s*"([^"]*)"[^>]*>)([^<]*)(<\/\2>)/g, (m, open: string, _tag: string, attr: string, _v: string, close: string) => (SECRET_VALUE.test(attr) ? `${open}${close}` : m))
      .replace(/(<([A-Za-z_][\w:.-]*)\b[^>]*>)([^<]*)(<\/\2>)/g, (m, open: string, tag: string, _v: string, close: string) => (SECRET_VALUE.test(tag) ? `${open}${close}` : m))
      .replace(/(\s([A-Za-z_][\w:.-]*)\s*=\s*)"([^"]*)"/g, (m, pre: string, name: string) => (SECRET_VALUE.test(name) ? `${pre}""` : m))
      .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@<>"']*:[^\s/@<>"']*@/gi, '$1'),
  /** JSON files: every property whose name looks like a password, token or licence code is removed. */
  'json-secrets': (t) => {
    const clean = (v: unknown): unknown => {
      if (Array.isArray(v)) return v.map(clean);
      if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([k]) => !SECRET_VALUE.test(k)).map(([k, x]) => [k, clean(x)]));
      return v;
    };
    try {
      return JSON.stringify(clean(JSON.parse(t)), null, 2);
    } catch {
      return '';
    }
  },
};

// ---------------------------------------------------------------------------------------------------------
// Collecting on the old computer
// ---------------------------------------------------------------------------------------------------------

/** One folder or file to send, from one rule location on the old computer. */
export interface CollectUnit {
  ruleId: string;
  locId: string;
  label: string;
  kind: 'settings' | 'data';
  /** The template it was found by, and the names its * parts matched. */
  template: string;
  parts: string[];
  path: string;
  isFile: boolean;
  /** Exact names to leave out anywhere below: the rule's own, the defaults, and every name that looks secret. */
  exclude: string[];
  only?: string[];
  rewrite?: string[];
  sanitize?: { name: string; files: string[] };
  files: number;
  bytes: number;
  optional: boolean;
  large: boolean;
}

/**
 * Walks a folder once, without following links, and returns the names to leave out (exact names, as the
 * migration's file walk takes them) together with the size of what is left. Patterns in `exclude` and every
 * name that looks like a secret become exact names; walking stops counting after `limit` files.
 */
export function measureFolder(root: string, exclude: string[], win: boolean, defaults = true, limit = 200000): { exclude: string[]; files: number; bytes: number } {
  const patterns = defaults ? [...exclude, ...DEFAULT_EXCLUDE] : exclude;
  const out = new Set(patterns.filter((p) => !/[*?]/.test(p)));
  const globs = patterns.filter((p) => /[*?]/.test(p));
  let files = 0;
  let bytes = 0;
  const stack = [root];
  while (stack.length && files < limit) {
    const dir = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of ents) {
      const lower = [...out].some((x) => (win ? x.toLowerCase() === d.name.toLowerCase() : x === d.name));
      if (lower) continue;
      if (SECRET_FILE.test(d.name) || globs.some((g) => matchName(g, d.name, win))) {
        out.add(d.name);
        continue;
      }
      if (d.isSymbolicLink()) continue;
      const full = path.join(dir, d.name);
      if (d.isDirectory()) stack.push(full);
      else if (d.isFile()) {
        files++;
        try {
          bytes += fs.statSync(full).size;
        } catch {
          /* unreadable: the transfer reports it */
        }
      }
    }
  }
  return { exclude: [...out], files, bytes };
}

/** What each chosen rule would send from this computer. Only locations that exist here are listed. */
export function planCollection(rules: SettingsRule[], e: PathEnv): CollectUnit[] {
  const out: CollectUnit[] = [];
  const win = e.platform === 'win32';
  for (const r of rules) {
    for (const l of r.files ?? []) {
      const seen = new Set<string>();
      for (const t of locPaths(l, e.platform)) {
        for (const hit of resolveTemplate(t, e)) {
          const key = win ? hit.path.toLowerCase() : hit.path;
          if (seen.has(key)) continue;
          seen.add(key);
          let st: fs.Stats;
          try {
            st = fs.lstatSync(hit.path);
          } catch {
            continue;
          }
          if (st.isSymbolicLink()) continue;
          const base = path.basename(hit.path);
          if (SECRET_FILE.test(base)) continue;
          const isFile = st.isFile();
          // Data folders keep their contents as they are: only the rule's own exclusions and the secrets rule apply.
          const m = isFile ? { exclude: [], files: 1, bytes: st.size } : measureFolder(hit.path, l.exclude ?? [], win, l.kind !== 'data');
          const exclude = m.exclude;
          const only = l.only?.filter((n) => !SECRET_FILE.test(n));
          out.push({ ruleId: r.id, locId: l.id, label: l.label, kind: l.kind ?? 'settings', template: t, parts: hit.parts, path: hit.path, isFile, exclude, only, rewrite: l.rewrite, sanitize: l.sanitize, files: m.files, bytes: m.bytes, optional: !!l.optional, large: !!l.large });
        }
      }
    }
  }
  return out;
}

/** Registry locations of the chosen rules, read with every secret left out. */
export async function readRuleRegistry(rule: SettingsRule, reg: RegistryIO): Promise<{ locId: string; dumps: RegKeyDump[]; truncated: boolean }[]> {
  const out: { locId: string; dumps: RegKeyDump[]; truncated: boolean }[] = [];
  for (const g of rule.registry ?? []) {
    const key = normKey(g.key);
    if (!key) continue;
    const r = await reg.read({ keys: [key], skipKeys: [...(g.skipKeys ?? []), `(^|\\\\)(${SECRET_KEY.source.slice(2, -2)})$`], skipValues: [...(g.skipValues ?? []), SECRET_VALUE.source], max: 20000 });
    // The patterns ran in PowerShell; check again here so a value that slipped through never travels.
    const dumps = r.dumps
      .filter((d) => !d.key.slice(key.length).split('\\').some((s) => s && SECRET_KEY.test(s)))
      .map((d) => ({ key: d.key, values: d.values.filter((v) => !SECRET_VALUE.test(v.n)) }));
    if (dumps.length) out.push({ locId: g.id, dumps, truncated: r.truncated });
  }
  return out;
}

/** Copies one file through a cleaner into the staging folder. Returns false when the cleaner emptied it. */
export function sanitizeCopy(src: string, dest: string, cleaner: string): boolean {
  const text = fs.readFileSync(src, 'utf8');
  const clean = SANITIZERS[cleaner](text);
  if (!clean.trim()) return false;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, clean);
  return true;
}

// ---------------------------------------------------------------------------------------------------------
// Restoring on the new computer
// ---------------------------------------------------------------------------------------------------------

/** One file MendKit wrote while restoring, with what it replaced. */
export interface FileChange {
  path: string;
  /** added: there was no file. replaced: the old one is in `backup`. */
  action: 'added' | 'replaced';
  backup?: string;
  /** SHA-256 of what MendKit wrote: an undo only touches the file while it is still exactly this. */
  sha256: string;
}

/** What the Undo Center keeps for one restore or one copied program. */
export interface ChangeRecord {
  id: string;
  kind: 'settings' | 'copy';
  when: string;
  title: string;
  platform: Platform;
  files: FileChange[];
  /** Folders MendKit created, deepest last: removed on undo only when empty. */
  dirs: string[];
  values: UndoValue[];
  /** Registry keys MendKit created (copied programs): removed on undo with everything under them. */
  keys: string[];
  /** Other things a copied program got: shortcuts (with their target), the folders made for them, tasks, firewall rules. */
  extras?: { kind: 'shortcut' | 'task' | 'firewall' | 'folder'; name: string; target?: string }[];
  /** A copied program's own folder on this computer, and its maker (an undo checks the keys it removes carry these names). */
  folder?: string;
  publisher?: string;
  /** Customer files copied in without replacing anything. Listed, never removed by an undo. */
  dataAdded?: string[];
  /** The computer and account it was made on (thisComputer): never acted on anywhere else. */
  computer?: string;
  status: 'in-progress' | 'done';
}

export const sha256 = (b: Buffer | string): string => crypto.createHash('sha256').update(b).digest('hex');

export function readJournal(file: string): ChangeRecord[] {
  try {
    const d = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(d) ? d : [];
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' && fs.existsSync(file)) fs.renameSync(file, `${file}.unreadable-${Date.now()}`);
    return [];
  }
}

export function writeJournal(file: string, list: ChangeRecord[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.mendkit-part`;
  fs.writeFileSync(tmp, JSON.stringify(list, null, 1));
  fs.renameSync(tmp, file);
}

let computerId: string | null = null;

/**
 * This computer and account, for undo records. MendKit run from a USB stick (portable mode) keeps its data folder,
 * and so its undo records, on the stick: a record made on one customer's computer must never be acted on on the
 * next one (a program of the same version installed there would match a copy's files and keys). The system's own
 * id for the computer (Windows MachineGuid, the Mac's hardware UUID, Linux's machine-id), which does not change
 * when the computer is renamed or a Mac joins another network, and the home folder; the host name only when the
 * id cannot be read.
 */
export function thisComputer(): string {
  if (computerId) return computerId;
  let id = '';
  try {
    if (process.platform === 'linux') id = fs.readFileSync('/etc/machine-id', 'utf8').trim();
    else if (process.platform === 'win32') id = /MachineGuid\s+REG_SZ\s+(\S+)/i.exec(execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe'), ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64'], { encoding: 'utf8', windowsHide: true, timeout: 15000 }))?.[1] ?? '';
    else if (process.platform === 'darwin') id = /"IOPlatformUUID" = "([^"]+)"/.exec(execFileSync('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 15000 }))?.[1] ?? '';
  } catch {
    /* not readable: the host name instead */
  }
  computerId = `${id || os.hostname()}|${os.homedir()}`.toLowerCase();
  return computerId;
}

/** Adds or replaces one record, marked with the computer it was made on. */
export function saveRecord(file: string, rec: ChangeRecord): void {
  rec.computer ??= thisComputer();
  writeJournal(file, [...readJournal(file).filter((r) => r.id !== rec.id), rec]);
}

/**
 * A record is only acted on when it is one MendKit's own restore could have written: every backup inside the
 * undo folder, every path one settings may go to, every registry key under HKCU\Software or HKLM\SOFTWARE (or
 * a copied program's own places). The journal is in the user's own folder, so a changed record must not be
 * able to make an undo write or delete anywhere else.
 */
export function recordProblems(rec: ChangeRecord, undoDir: string, e: PathEnv, allowPath: (p: string) => boolean = (p) => targetAllowed(p, e), allowDir: (p: string) => boolean = allowPath): string[] {
  const out: string[] = [];
  if (rec.computer && rec.computer !== thisComputer()) out.push('it was made on another computer (MendKit run from a USB stick keeps its records with it), so it is not used here');
  const P = e.platform === 'win32' ? path.win32 : path.posix;
  const inUndo = (p: string) => P.resolve(p).toLowerCase().startsWith(P.resolve(undoDir).toLowerCase() + P.sep);
  for (const f of rec.files ?? []) {
    if (!allowPath(f.path)) out.push(`${f.path} is not a place MendKit restores to`);
    if (f.action === 'replaced' && (!f.backup || !inUndo(f.backup))) out.push(`the backup of ${f.path} is not in MendKit's undo folder`);
    if (!/^[0-9a-f]{64}$/.test(String(f.sha256))) out.push(`${f.path} has no fingerprint`);
  }
  for (const d of rec.dirs ?? []) if (!allowDir(d)) out.push(`${d} is not a place MendKit restores to`);
  for (const v of rec.values ?? []) {
    const k = normKey(v.key);
    if (!k || !/^(HKCU\\Software\\|HKLM\\SOFTWARE\\)/i.test(k)) out.push(`${v.key} is not a key MendKit restores to`);
  }
  if (rec.kind === 'settings' && rec.keys?.length) out.push('a settings restore never creates keys to remove');
  return out;
}

export interface RestoreUnit {
  label: string;
  kind: 'settings' | 'data';
  /** Folder (or the single file) as it arrived from the old computer. */
  from: string;
  isFile: boolean;
  /** Where it goes on this computer. */
  to: string;
  rewrite?: string[];
}

export interface RestoreLog {
  write: (t: string) => void;
}

/**
 * Lists the files one unit would write, without writing: for each, whether it adds, replaces (with a
 * backup) or is already there, for settings; and whether it would be saved under another name, for data.
 */
function unitFiles(u: RestoreUnit): { from: string; to: string; rel: string }[] {
  if (u.isFile) {
    // The newest copy if this file arrived more than once (MendKit 0.21.0 kept each under "(migrated)").
    let from = u.from;
    if (u.kind === 'settings') {
      try {
        const dir = path.dirname(u.from);
        from = stagedFiles(dir, fs.readdirSync(dir)).find((f) => f.name === path.basename(u.from))?.file ?? u.from;
      } catch {
        /* as it is */
      }
    }
    return [{ from, to: u.to, rel: path.basename(u.to) }];
  }
  const out: { from: string; to: string; rel: string }[] = [];
  const stack = [''];
  while (stack.length) {
    const rel = stack.pop()!;
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(path.join(u.from, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    const files: string[] = [];
    for (const d of ents) {
      const r = rel ? path.join(rel, d.name) : d.name;
      if (d.isDirectory()) stack.push(r);
      else if (d.isFile() && !d.name.endsWith('.mendkit-part')) files.push(d.name);
    }
    // Settings: one file per name, the newest copy (MendKit 0.21.0 kept a file that arrived twice as "(migrated)").
    // The customer's data files keep every name.
    const here = path.join(u.from, rel);
    const list = u.kind === 'settings' ? stagedFiles(here, files) : files.map((n) => ({ name: n, file: path.join(here, n) }));
    for (const f of list) {
      const r = rel ? path.join(rel, f.name) : f.name;
      out.push({ from: f.file, to: path.join(u.to, r), rel: r });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

/**
 * Restores one rule's files and registry values. Order, so a crash never leaves a change without its way back:
 * every file that will be replaced is copied to the undo folder first, then the record is written (status
 * in-progress), then files are written, then registry values (all or nothing), then the record is completed.
 */
export async function restoreSettings(o: {
  recordId: string;
  title: string;
  platform: Platform;
  units: RestoreUnit[];
  registry: { key: string; values: { n: string; t: RegType; d: string | string[] | number }[] }[];
  map: PathMap | null;
  reg: RegistryIO | null;
  undoDir: string;
  journal: string;
  log: RestoreLog;
}): Promise<{ record: ChangeRecord; added: number; replaced: number; same: number; dataSavedBeside: string[]; registryWritten: number; registryFailed: string | null }> {
  const rec: ChangeRecord = { id: o.recordId, kind: 'settings', when: new Date().toISOString(), title: o.title, platform: o.platform, files: [], dirs: [], values: [], keys: [], dataAdded: [], status: 'in-progress' };
  const backupDir = path.join(o.undoDir, o.recordId);
  const plan: { from: string; to: string; content: Buffer; action: 'added' | 'replaced' | 'same'; backup?: string; data: boolean }[] = [];
  const dataSavedBeside: string[] = [];
  let n = 0;
  for (const u of o.units) {
    for (const f of unitFiles(u)) {
      let content = fs.readFileSync(f.from);
      if (u.kind === 'settings' && o.map && (u.rewrite ?? []).some((g) => matchName(g, path.basename(f.to), o.platform === 'win32'))) {
        const r = rewriteText(content.toString('utf8'), o.map);
        if (r.count) {
          content = Buffer.from(r.text, 'utf8');
          o.log.write(`  ${r.count} path${r.count === 1 ? '' : 's'} rewritten in ${path.basename(f.to)}\n`);
        }
      }
      if (u.kind === 'data') {
        plan.push({ from: f.from, to: f.to, content, action: 'added', data: true });
        continue;
      }
      let action: 'added' | 'replaced' | 'same' = 'added';
      try {
        const st = fs.lstatSync(f.to);
        if (!st.isFile()) throw new Error(`${f.to} is a folder or link here, so it was left alone`);
        action = sha256(fs.readFileSync(f.to)) === sha256(content) ? 'same' : 'replaced';
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      }
      plan.push({ from: f.from, to: f.to, content, action, data: false, backup: action === 'replaced' ? path.join(backupDir, `${++n}-${path.basename(f.to)}`) : undefined });
    }
  }
  // 1. Backups.
  for (const p of plan) {
    if (p.action !== 'replaced' || !p.backup) continue;
    fs.mkdirSync(path.dirname(p.backup), { recursive: true });
    fs.copyFileSync(p.to, p.backup, fs.constants.COPYFILE_EXCL);
  }
  // 2. The record, before anything changes.
  rec.files = plan.filter((p) => !p.data && p.action !== 'same').map((p) => ({ path: p.to, action: p.action as 'added' | 'replaced', backup: p.backup, sha256: sha256(p.content) }));
  saveRecord(o.journal, rec);
  // 3. Files.
  let added = 0;
  let replaced = 0;
  let same = 0;
  for (const p of plan) {
    if (p.action === 'same') {
      same++;
      continue;
    }
    const dir = path.dirname(p.to);
    const made = mkdirRecorded(dir);
    rec.dirs.push(...made.filter((d) => !rec.dirs.includes(d)));
    if (p.data) {
      // The customer's own files: never replace; a different file of the same name stays and this one goes beside it.
      const place = await freeTarget(p.to, p.content.length, 'migrated', sha256(p.content));
      if (place.exists) {
        same++;
        continue;
      }
      fs.writeFileSync(place.target, p.content, { flag: 'wx' });
      rec.dataAdded!.push(place.target);
      if (place.target !== p.to) dataSavedBeside.push(place.target);
      added++;
      continue;
    }
    // Written to a new file beside it, then moved into place, so a crash never leaves half a settings file.
    const part = `${p.to}.mendkit-part`;
    try {
      fs.writeFileSync(part, p.content);
      fs.renameSync(part, p.to);
    } catch (e) {
      fs.rmSync(part, { force: true });
      saveRecord(o.journal, rec);
      throw new Error(`${p.to} could not be written (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). Close the program and try again; what was already restored can be put back from the Undo Center.`);
    }
    o.log.write(`  ${p.action === 'replaced' ? 'replaced (old copy kept)' : 'added'}: ${p.to}\n`);
    if (p.action === 'replaced') replaced++;
    else added++;
  }
  saveRecord(o.journal, rec);
  // 4. Registry values, all or nothing.
  let registryWritten = 0;
  let registryFailed: string | null = null;
  const ops = o.registry.flatMap((k) => k.values.map((v) => ({ key: k.key, n: v.n, t: v.t, d: rewriteValue(v.t, v.d, o.map), mode: 'set' as const })));
  if (ops.length) {
    if (!o.reg) registryFailed = 'This computer has no registry.';
    else {
      const r = await o.reg.apply(ops);
      if (r.rolledBack) registryFailed = r.results.find((x) => x.done === 'failed')?.err ?? 'A value could not be written';
      else {
        for (const x of r.results) {
          if (x.done !== 'wrote') continue;
          const op = ops.find((p) => p.key === x.key && p.n === x.n)!;
          rec.values.push({ key: x.key, n: x.n, wrote: { t: op.t, d: op.d }, prev: x.prev });
          registryWritten++;
        }
        if (r.createdKeys.length) o.log.write(`  new registry keys: ${r.createdKeys.join(', ')}\n`);
      }
    }
  }
  rec.status = 'done';
  saveRecord(o.journal, rec);
  return { record: rec, added, replaced, same, dataSavedBeside, registryWritten, registryFailed };
}

/** Registry strings that hold paths are rewritten; every other value goes as it is. */
export function rewriteValue(t: RegType, d: string | string[] | number, map: PathMap | null): string | string[] | number {
  if (!map) return d;
  if ((t === 'String' || t === 'ExpandString') && typeof d === 'string') return rewriteText(d, map).text;
  if (t === 'MultiString' && Array.isArray(d)) return d.map((x) => rewriteText(x, map).text);
  return d;
}

/** Makes a folder and every missing parent, returning the ones it made (top first). */
export function mkdirRecorded(dir: string): string[] {
  const made: string[] = [];
  let d = path.resolve(dir);
  const missing: string[] = [];
  while (!fs.existsSync(d)) {
    missing.unshift(d);
    const up = path.dirname(d);
    if (up === d) break;
    d = up;
  }
  for (const m of missing) {
    fs.mkdirSync(m);
    made.push(m);
  }
  return made;
}

export interface UndoOutcome {
  restored: number;
  removed: number;
  /** Changed after MendKit wrote it, so left alone. */
  leftAlone: string[];
  failed: string[];
  complete: boolean;
}

/**
 * Puts back what one record changed. A file is only touched while it is still exactly what MendKit wrote; a
 * registry value likewise. Replaced files get their saved copy back; added files are removed; folders MendKit
 * made are removed only when empty. The customer's data files are never removed.
 */
export async function undoRecord(rec: ChangeRecord, reg: RegistryIO | null, log: RestoreLog): Promise<UndoOutcome> {
  const out: UndoOutcome = { restored: 0, removed: 0, leftAlone: [], failed: [], complete: true };
  for (const f of [...rec.files].reverse()) {
    let cur: string | null = null;
    try {
      cur = sha256(fs.readFileSync(f.path));
    } catch {
      cur = null;
    }
    if (cur === null) {
      if (f.action === 'replaced') out.leftAlone.push(`${f.path} (no longer there)`);
      continue;
    }
    if (cur !== f.sha256) {
      out.leftAlone.push(`${f.path} (changed since MendKit restored it)`);
      continue;
    }
    try {
      if (f.action === 'replaced' && f.backup) {
        fs.copyFileSync(f.backup, `${f.path}.mendkit-part`);
        fs.renameSync(`${f.path}.mendkit-part`, f.path);
        out.restored++;
        log.write(`  put back: ${f.path}\n`);
      } else {
        fs.unlinkSync(f.path);
        out.removed++;
        log.write(`  removed: ${f.path}\n`);
      }
    } catch (e) {
      out.failed.push(`${f.path}: ${(e as Error).message}`);
    }
  }
  for (const d of [...rec.dirs].reverse()) {
    try {
      if (fs.readdirSync(d).length === 0) fs.rmdirSync(d);
    } catch {
      /* gone already, or not empty: left as it is */
    }
  }
  if (rec.values.length || rec.keys.length) {
    if (!reg) out.failed.push('The registry could not be reached.');
    else {
      const r = await reg.undo(rec.values, rec.keys);
      for (const x of r.results) {
        if (x.done === 'restored') out.restored++;
        else if (x.done === 'removed') out.removed++;
        else if (x.done === 'changed') out.leftAlone.push(`${x.key}\\${x.n} (changed since MendKit wrote it)`);
        else if (x.done === 'failed') out.failed.push(`${x.key}\\${x.n}: ${x.err ?? 'could not be changed'}`);
      }
      for (const k of r.keys) if (k.done === 'failed') out.failed.push(`${k.key}: ${k.err ?? 'could not be removed'}`);
        else if (k.done === 'removed') out.removed++;
    }
  }
  out.complete = !out.failed.length;
  return out;
}

/** True when a registry value is exactly what a record says MendKit wrote. */
export const wroteSame = (v: UndoValue, cur: { t: RegType; d: unknown } | undefined): boolean => !!cur && sameValue(cur, v.wrote);
