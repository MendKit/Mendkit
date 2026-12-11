/**
 * Accounts: moving one or several people's files to accounts on the new computer, which may have other names,
 * and rewriting settings that hold the old account's folder (C:\Users\old) to the new one where that is safe.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ItemSpec } from './migrate';
import { Platform } from './types';

export interface AccountRef {
  name: string;
  home: string;
  platform: Platform;
}

export interface AccountMapping {
  from: AccountRef;
  to: AccountRef;
}

export interface AccountPlan {
  from: AccountRef;
  to: AccountRef;
  /** When several old accounts go into one, each one's files go into a folder of their own, named here. */
  subfolder: string | null;
  /** Whether this old account's app settings (browser profiles, editor settings) go in. Only one per new account. */
  settings: boolean;
  note?: string;
}

/** The user folders (files). Everything else is app settings, which an account can only take from one person. */
export const USER_FOLDERS = new Set(['desktop', 'documents', 'pictures', 'music', 'videos', 'downloads']);

const winName = (s: string) => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').slice(0, 60) || 'Old account';
/** A home folder as a key: Windows names ignore letter case; a Mac's or Linux computer's may not ("ann" and "Ann" are two people there). */
const normHome = (h: string, platform?: Platform) => {
  const k = h.replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return platform === 'win32' ? k.toLowerCase() : k;
};

/**
 * Works out where each old account's things go. One old account into one new account: straight into its
 * folders. Two or more into the same new account: each person's files go into "From <name>" inside each folder,
 * so nothing mixes or is mistaken for the other person's, and app settings come from the first of them only
 * (one browser profile per account), with a note saying so.
 */
export function planAccounts(maps: AccountMapping[]): AccountPlan[] {
  const fromKey = (m: AccountMapping) => normHome(m.from.home, m.from.platform);
  const toKey = (m: AccountMapping) => normHome(m.to.home, m.to.platform);
  const byTarget = new Map<string, AccountMapping[]>();
  for (const m of maps) {
    const k = toKey(m);
    byTarget.set(k, [...(byTarget.get(k) ?? []), m]);
  }
  const seenFrom = new Set<string>();
  // "From <name>" folders already given out in each new account, compared the way any drive compares names
  // (letter case ignored), so two people's files never share one: "ann" and "Ann", or "a:b" and "a_b".
  const used = new Map<string, Set<string>>();
  const out: AccountPlan[] = [];
  for (const m of maps) {
    const fk = fromKey(m);
    if (seenFrom.has(fk)) continue; // the same old account mapped twice: the first mapping wins
    seenFrom.add(fk);
    const group = byTarget.get(toKey(m))!.filter((g, i, a) => a.findIndex((x) => fromKey(x) === fromKey(g)) === i);
    if (group.length === 1) {
      out.push({ from: m.from, to: m.to, subfolder: null, settings: true });
      continue;
    }
    const first = fromKey(group[0]) === fk;
    const taken = used.get(toKey(m)) ?? new Set<string>();
    used.set(toKey(m), taken);
    let sub = `From ${winName(m.from.name)}`;
    for (let n = 2; taken.has(sub.toLowerCase()); n++) sub = `From ${winName(m.from.name)} (${n})`;
    taken.add(sub.toLowerCase());
    out.push({
      from: m.from,
      to: m.to,
      subfolder: sub,
      settings: first,
      note: first ? `${group.length} old accounts go into ${m.to.name}: each one's files are kept in a "From <name>" folder, and the app settings come from ${m.from.name}.` : `${m.from.name}'s files go into "${sub}" folders in ${m.to.name}'s account. ${m.from.name}'s app settings (browser profile and the rest) are left out, because ${m.to.name} already takes ${group[0].from.name}'s.`,
    });
  }
  return out;
}

/** The item roots for one planned account: user folders inside the person's own subfolder, settings only when allowed. */
export function rootsForPlan(items: ItemSpec[], plan: AccountPlan): Record<string, string> {
  const out: Record<string, string> = {};
  for (const i of items) {
    if (USER_FOLDERS.has(i.id)) out[i.id] = plan.subfolder ? path.join(i.root, plan.subfolder) : i.root;
    else if (plan.settings) out[i.id] = i.root;
  }
  return out;
}

// ---------- rewriting old folder paths in settings ----------

/** Settings files that hold folder paths as text and are safe to rewrite once they have arrived. */
export const REWRITE_NAMES = new Set(['prefs.js', 'user.js', 'settings.json', 'registrymodifications.xcu', 'profiles.ini', 'installs.ini', 'recently-used.xbel']);
const MAX_REWRITE = 20 * 1024 * 1024;

const reEsc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Replaces the old account's home folder with the new one in a settings file's text. Only whole folder names
 * are replaced: C:\Users\Ann becomes C:\Users\Anna, but C:\Users\Anne, C:\Users\Ann.old and C:\Users\Ann-2 are
 * left alone. The forms settings files use are all handled: C:\Users\Ann, C:\\Users\\Ann (escaped in JSON and
 * JavaScript), C:/Users/Ann, file:///C:/Users/Ann and URL-escaped names (%20). Windows names are matched
 * whatever their letter case, Mac and Linux names exactly.
 */
export function rewritePaths(text: string, fromHome: string, toHome: string, platform: Platform): { text: string; count: number } {
  const win = platform === 'win32';
  const from = fromHome.replace(/[\\/]+$/, '');
  const to = toHome.replace(/[\\/]+$/, '');
  if (!from || !to || from === to) return { text, count: 0 };
  // What may follow the folder's name: a separator, a quote, the end of the value. Never a letter, digit, ".", "-" or "_".
  const after = '(?=[\\\\/"\'<>\\s;,|)\\]}&]|$)';
  // In the escaped form a separator is two backslashes: "C:\\Users\\Ann\u00e9" is the folder Anné, not Ann.
  const afterEscaped = '(?=\\\\\\\\|\\\\"|[/"\'<>\\s;,|)\\]}&]|$)';
  const forms: [string, string, string][] = [];
  if (win) {
    const fb = from.replace(/\//g, '\\');
    const tb = to.replace(/\//g, '\\');
    forms.push([fb.replace(/\\/g, '\\\\'), tb.replace(/\\/g, '\\\\'), afterEscaped]); // escaped: C:\\Users\\Ann
    forms.push([fb, tb, after]); // C:\Users\Ann
    forms.push([fb.replace(/\\/g, '/'), tb.replace(/\\/g, '/'), after]); // C:/Users/Ann and file:///C:/Users/Ann
    const enc = (p: string) => p.replace(/\\/g, '/').split('/').map((s) => encodeURIComponent(s).replace(/%3A/gi, ':')).join('/');
    if (enc(fb) !== fb.replace(/\\/g, '/')) forms.push([enc(fb), enc(tb), after]);
  } else {
    forms.push([from, to, after]);
    const enc = (p: string) => p.split('/').map(encodeURIComponent).join('/');
    if (enc(from) !== from) forms.push([enc(from), enc(to), after]);
  }
  // What may come before the folder's name. Windows: anything but a letter, digit, "_" or "." (a drive letter
  // cannot follow a folder name, D:\Backup\C:\Users\Ann is not Ann's folder). Mac and Linux: only the start of a
  // value (a quote, "=", a bracket, a space, the start of the text) or "file://", so /mnt/Sauvegardé/home/ann,
  // /srv/-/home/ann and nas:/home/ann (another computer's folder) are left alone.
  const before = win ? '(?<![A-Za-z0-9_.])' : '(?<=^|[\\s"\'=,;(\\[{<>|]|file://)';
  let count = 0;
  let out = text;
  // Longest form first, so the escaped form is not half-replaced by the plain one.
  for (const [f, t, a] of forms.sort((x, y) => y[0].length - x[0].length)) {
    const re = new RegExp(`${before}${reEsc(f)}${a}`, win ? 'gi' : 'gm');
    out = out.replace(re, () => {
      count++;
      return t;
    });
  }
  return { text: out, count };
}

/**
 * Rewrites the old home folder in settings files that arrived in this move, when it is safe: the same kind of
 * system on both sides (a Windows path means nothing on a Mac), a different folder name, a known settings file,
 * not too big, and plain text. Each file is written beside itself and swapped in, so a full drive cannot leave
 * half a file. Only files MendKit put there in this move are given here, never the customer's own files.
 */
export async function rewriteArrived(files: string[], from: { home: string; platform: string }, to: { home: string; platform: Platform }): Promise<{ file: string; count: number }[]> {
  if (from.platform !== to.platform || !from.home || !to.home) return [];
  const same = to.platform === 'win32' ? from.home.toLowerCase() === to.home.toLowerCase() : from.home === to.home;
  if (same) return [];
  const out: { file: string; count: number }[] = [];
  for (const file of files) {
    if (!REWRITE_NAMES.has(path.basename(file).toLowerCase())) continue;
    try {
      const st = await fs.promises.stat(file);
      if (!st.isFile() || st.size > MAX_REWRITE) continue;
      const buf = await fs.promises.readFile(file);
      if (buf.includes(0)) continue; // not text
      const text = buf.toString('utf8');
      if (Buffer.byteLength(text, 'utf8') !== buf.length && text.includes('\uFFFD')) continue; // not UTF-8: leave it
      const r = rewritePaths(text, from.home, to.home, to.platform);
      if (!r.count) continue;
      const tmp = `${file}.mendkit-part`;
      await fs.promises.writeFile(tmp, r.text);
      await fs.promises.utimes(tmp, st.atime, st.mtime);
      await fs.promises.rename(tmp, file);
      out.push({ file, count: r.count });
    } catch {
      /* left as it arrived */
    }
  }
  return out;
}
