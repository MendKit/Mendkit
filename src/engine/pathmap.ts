import { rewritePaths } from './accounts';
import { Platform } from './types';

/**
 * Old-to-new path rewriting for program settings and copied programs: the old user folder becomes the new one
 * (C:\Users\Ann to C:\Users\ann.smith), a program moved to another drive gets its new folder, and between
 * systems the user folders map to their counterparts (Videos to Movies on a Mac).
 *
 * Text on the same kind of system goes through Migrate's own rewritePaths (accounts.ts), pair by pair, so
 * settings files are rewritten the same way whichever part of Migrate brought them. What it does not cover is
 * here: between different systems (separators and the user folders' names), and single path values (registry
 * strings, shortcut targets) with a program folder that moved. Pinned by src/scripts/programs-test.ts.
 */

export interface PathPair {
  from: string;
  to: string;
}

export interface PathMap {
  from: Platform;
  to: Platform;
  /** Longest first, so a user's Documents folder is matched before the user's home. */
  pairs: PathPair[];
}

const sepOf = (p: Platform) => (p === 'win32' ? '\\' : '/');
const trimSep = (s: string) => (/^[A-Za-z]:[\\/]?$|^\/$/.test(s) ? s : s.replace(/[\\/]+$/, ''));

/** The user folders each system has, by the name used for them on that system. */
const USER_FOLDERS: Record<Platform, Record<string, string>> = {
  win32: { desktop: 'Desktop', documents: 'Documents', downloads: 'Downloads', music: 'Music', pictures: 'Pictures', videos: 'Videos' },
  darwin: { desktop: 'Desktop', documents: 'Documents', downloads: 'Downloads', music: 'Music', pictures: 'Pictures', videos: 'Movies' },
  linux: { desktop: 'Desktop', documents: 'Documents', downloads: 'Downloads', music: 'Music', pictures: 'Pictures', videos: 'Videos' },
};

/**
 * The map for one move: home to home, plus the user folders when the systems differ (or when given), plus
 * any extra pairs (a program folder on another drive). Pairs whose ends are the same are left out.
 */
export function homePathMap(o: { from: Platform; to: Platform; fromHome: string; toHome: string; extra?: PathPair[] }): PathMap {
  const pairs: PathPair[] = [...(o.extra ?? [])];
  const fs = sepOf(o.from);
  const ts = sepOf(o.to);
  const fh = trimSep(o.fromHome);
  const th = trimSep(o.toHome);
  if (o.from !== o.to) {
    for (const k of Object.keys(USER_FOLDERS[o.from])) pairs.push({ from: `${fh}${fs}${USER_FOLDERS[o.from][k]}`, to: `${th}${ts}${USER_FOLDERS[o.to][k]}` });
  }
  pairs.push({ from: fh, to: th });
  const kept = pairs.map((p) => ({ from: trimSep(p.from), to: trimSep(p.to) })).filter((p) => p.from && p.to && !samePath(p.from, p.to, o.from, o.to));
  kept.sort((a, b) => b.from.length - a.from.length);
  return { from: o.from, to: o.to, pairs: kept };
}

function samePath(a: string, b: string, fp: Platform, tp: Platform): boolean {
  if (fp !== tp) return false;
  return fp === 'win32' ? a.toLowerCase().replace(/\//g, '\\') === b.toLowerCase().replace(/\//g, '\\') : a === b;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Converts the separators of the part after a replaced prefix for the new system. */
function convertRest(rest: string, m: PathMap, style: 'back' | 'fwd' | 'esc'): string {
  if (m.from === m.to) return rest;
  if (m.to === 'win32') return style === 'esc' ? rest.replace(/\//g, '\\\\') : style === 'back' ? rest.replace(/\//g, '\\') : rest;
  return style === 'esc' ? rest.replace(/\\\\/g, '/') : rest.replace(/\\/g, '/');
}

function toStyle(p: string, m: PathMap, style: 'back' | 'fwd' | 'esc'): string {
  if (m.to !== 'win32') return p.replace(/\\/g, '/');
  if (style === 'fwd') return p.replace(/\\/g, '/');
  if (style === 'esc') return p.replace(/\//g, '\\').replace(/\\/g, '\\\\');
  return p.replace(/\//g, '\\');
}

/** One path value (a registry string, a shortcut target): its prefix rewritten, nothing else touched. */
export function rewritePath(p: string, m: PathMap): string {
  for (const pair of m.pairs) {
    const win = m.from === 'win32';
    const norm = (s: string) => (win ? s.replace(/\//g, '\\').toLowerCase() : s);
    const head = norm(p.slice(0, pair.from.length));
    if (head !== norm(pair.from)) continue;
    const next = p.charAt(pair.from.length);
    if (next && next !== '\\' && next !== '/') continue;
    const style = win ? (p.slice(0, pair.from.length).includes('/') ? 'fwd' : 'back') : m.to === 'win32' ? 'back' : 'fwd';
    return toStyle(pair.to, m, style) + convertRest(p.slice(pair.from.length), m, style);
  }
  return p;
}

/**
 * Every path inside a piece of text (a settings file, a JSON document, a registry string) with its prefix
 * rewritten. Windows paths are found written with backslashes, with forward slashes (file:///C:/Users/...)
 * and JSON-escaped (C:\\Users\\...), whatever their letter case; a prefix only matches a whole folder name,
 * so C:\Users\Ann does not match C:\Users\Anna. Between systems, the separators in the rest of the path are
 * converted up to the first character that cannot be part of a path in such files ( " ' < > | * ? ; , = and
 * line ends).
 */
export function rewriteText(text: string, m: PathMap): { text: string; count: number } {
  if (!m.pairs.length || !text) return { text, count: 0 };
  if (m.from === m.to) {
    let count = 0;
    let out = text;
    for (const pair of m.pairs) {
      const r = rewritePaths(out, pair.from, pair.to, m.from);
      out = r.text;
      count += r.count;
    }
    return { text: out, count };
  }
  const win = m.from === 'win32';
  const alts: { re: string; pair: PathPair; style: 'back' | 'fwd' | 'esc' }[] = [];
  for (const pair of m.pairs) {
    if (win) {
      const parts = pair.from.split(/[\\/]+/).filter((x, i) => x || i === 0);
      alts.push({ re: parts.map(esc).join('\\\\\\\\'), pair, style: 'esc' });
      alts.push({ re: parts.map(esc).join('\\\\'), pair, style: 'back' });
      alts.push({ re: parts.map(esc).join('/'), pair, style: 'fwd' });
    } else alts.push({ re: esc(pair.from), pair, style: m.to === 'win32' ? 'back' : 'fwd' });
  }
  // Longest pattern first within the alternation, so the escaped form wins over the plain one at the same place.
  const order = alts.map((a, i) => ({ ...a, i })).sort((a, b) => b.re.length - a.re.length);
  const end = m.from === m.to ? '' : `([^"'<>|*?;,=\\r\\n]*)`;
  // Only a path that starts here: never the end of a longer one (/backup/home/ann is not Ann's folder), as in
  // rewritePaths (accounts.ts).
  const before = win ? '(?<![A-Za-z0-9_.])' : '(?<=^|[\\s"\'=,;(\\[{<>|]|file://)';
  const re = new RegExp(`${before}(${order.map((a) => `(${a.re})`).join('|')})(?=[\\\\/"'<>|*?;,=\\s)\\]}]|$)${end}`, win ? 'gi' : 'gm');
  let count = 0;
  const out = text.replace(re, (...args: string[]) => {
    const groups = args.slice(2, 2 + order.length);
    const k = groups.findIndex((g) => g !== undefined);
    if (k < 0) return args[0];
    const a = order[k];
    const rest = m.from === m.to ? '' : (args[2 + order.length] ?? '');
    count++;
    return toStyle(a.pair.to, m, a.style) + convertRest(rest, m, a.style);
  });
  return { text: out, count };
}
