import * as fs from 'fs';
import * as path from 'path';
import { PathEnv, SECRET_KEY, SECRET_VALUE, SettingsRule } from './appsettings';
import { copyHive, hiveFiles, OldProfile } from './olddrive';
import { buildProgramsPlan, Inventory, ProgramData, ProgramsPlan, RegGroup, WinEntry } from './programs';
import { dumpHive, Hive, HiveDump, REG_BINARY, REG_DWORD, REG_EXPAND_SZ, REG_MULTI_SZ, REG_QWORD, REG_SZ } from './regf';
import { normKey, RegKeyDump, RegValue } from './registry';
import { PackageManager, Platform } from './types';

/**
 * Programs on a dead Windows computer's drive (Copy from an old drive), read from its own registry files:
 * the installed programs from the SOFTWARE hive and the person's NTUSER.DAT, and the registry part of each
 * settings rule. The hives are copied to this computer first and read with MendKit's own read-only reader
 * (regf.ts), so the old drive is never written to; the copies are deleted afterwards.
 */

const UNINSTALL = 'Microsoft\\Windows\\CurrentVersion\\Uninstall';

type DumpValue = HiveDump['keys'][string]['values'][string];
const text = (v: DumpValue | undefined): string => (v && typeof v.data === 'string' && (v.type === REG_SZ || v.type === REG_EXPAND_SZ) ? v.data : '');
const num = (v: DumpValue | undefined): number => (v && typeof v.data === 'number' ? v.data : 0);

/** The Apps and features entries under one Uninstall key of a hive dump. */
export function entriesFromDump(d: HiveDump | null, base: string, hive: 'HKLM' | 'HKCU', wow: boolean): WinEntry[] {
  if (!d) return [];
  const out: WinEntry[] = [];
  const prefix = `${base}\\`.toLowerCase();
  for (const [k, v] of Object.entries(d.keys)) {
    if (!k.toLowerCase().startsWith(prefix)) continue;
    const key = k.slice(prefix.length);
    if (!key || key.includes('\\')) continue;
    const val = (n: string) => Object.entries(v.values).find(([x]) => x.toLowerCase() === n.toLowerCase())?.[1];
    const name = text(val('DisplayName')).trim();
    if (!name) continue;
    out.push({ key, hive, wow, name, version: text(val('DisplayVersion')).trim(), publisher: text(val('Publisher')).trim(), location: text(val('InstallLocation')).trim().replace(/^"|"$/g, ''), icon: text(val('DisplayIcon')), uninstallCmd: text(val('UninstallString')), system: num(val('SystemComponent')), msi: num(val('WindowsInstaller')), parent: text(val('ParentKeyName')), release: text(val('ReleaseType')), size: num(val('EstimatedSize')) });
  }
  return out;
}

/** A hive dump's value in the exact-type form MendKit restores; null for a type it does not restore or a number it cannot hold exactly. */
export function regValueFromDump(name: string, v: DumpValue): RegValue | null {
  switch (v.type) {
    case REG_SZ:
      return typeof v.data === 'string' ? { n: name, t: 'String', d: v.data } : null;
    case REG_EXPAND_SZ:
      return typeof v.data === 'string' ? { n: name, t: 'ExpandString', d: v.data } : null;
    case REG_MULTI_SZ:
      return Array.isArray(v.data) ? { n: name, t: 'MultiString', d: v.data.map(String) } : null;
    case REG_DWORD:
      return typeof v.data === 'number' ? { n: name, t: 'DWord', d: v.data } : null;
    case REG_QWORD:
      // The reader gives a JavaScript number: only values it holds exactly are kept.
      return typeof v.data === 'number' && Number.isSafeInteger(v.data) ? { n: name, t: 'QWord', d: String(v.data) } : null;
    case REG_BINARY:
      return typeof v.data === 'string' ? { n: name, t: 'Binary', d: v.data } : null;
    case 0:
      return typeof v.data === 'string' ? { n: name, t: 'None', d: v.data } : null;
    default:
      return null;
  }
}

/**
 * The registry part of the rules, from the old hives: HKCU keys from NTUSER.DAT, HKLM\SOFTWARE keys from the
 * SOFTWARE hive. Keys and values whose names look like secrets are left out, as on a running computer.
 */
export function registryFromHives(rules: SettingsRule[], nt: Hive | null, sw: Hive | null, max = 20000): Map<string, RegGroup[]> {
  const out = new Map<string, RegGroup[]>();
  for (const r of rules) {
    const groups: RegGroup[] = [];
    for (const g of r.registry ?? []) {
      const key = normKey(g.key);
      if (!key) continue;
      const m = /^(HKCU|HKLM)\\(.+)$/i.exec(key);
      if (!m) continue;
      const hive = m[1].toUpperCase() === 'HKCU' ? nt : sw;
      const inHive = m[1].toUpperCase() === 'HKCU' ? m[2] : m[2].replace(/^SOFTWARE\\/i, '');
      if (!hive || inHive === m[2] && m[1].toUpperCase() === 'HKLM') continue;
      let d: HiveDump;
      try {
        d = dumpHive(hive, [inHive], 12);
      } catch {
        continue;
      }
      const skip = (g.skipKeys ?? []).map((s) => new RegExp(s, 'i'));
      const dumps: RegKeyDump[] = [];
      let count = 0;
      let truncated = false;
      for (const [k, v] of Object.entries(d.keys).sort(([a], [b]) => a.localeCompare(b))) {
        const rel = k.slice(inHive.length).replace(/^\\/, '');
        if (rel && (rel.split('\\').some((s) => SECRET_KEY.test(s)) || skip.some((x) => x.test(rel)))) continue;
        const values: RegValue[] = [];
        for (const [n, val] of Object.entries(v.values)) {
          if (SECRET_VALUE.test(n)) continue;
          const rv = regValueFromDump(n, val);
          if (!rv) continue;
          if (count >= max) {
            truncated = true;
            break;
          }
          values.push(rv);
          count++;
        }
        dumps.push({ key: `${m[1].toUpperCase() === 'HKCU' ? 'HKCU\\' : 'HKLM\\SOFTWARE\\'}${k}`, values });
        if (truncated) break;
      }
      if (dumps.length) groups.push({ locId: g.id, dumps, truncated });
    }
    if (groups.length) out.set(r.id, groups);
  }
  return out;
}

/** Where an old Windows profile's folders are, read from this (Windows) computer. */
export function oldProfileEnv(p: OldProfile): PathEnv {
  const P = path.win32;
  return { platform: 'win32', home: p.home, appData: P.join(p.home, 'AppData', 'Roaming'), localAppData: P.join(p.home, 'AppData', 'Local'), documents: P.join(p.home, 'Documents'), programData: P.join(p.systemRoot, 'ProgramData'), public: P.join(p.systemRoot, 'Users', 'Public'), programFiles: P.join(p.systemRoot, 'Program Files'), programFilesX86: P.join(p.systemRoot, 'Program Files (x86)') };
}

/**
 * The Programs plan for an old drive, judged for this computer. Windows profiles only: their programs from the
 * old registry, their settings files where this computer can read Windows paths (Windows), and their registry
 * settings when this computer runs Windows too. Returns null for a Mac or Linux profile.
 */
export function oldProgramsPlan(p: OldProfile, data: ProgramData, o: { workDir: string; here: Platform; technician: boolean; manager: PackageManager | null }): ProgramsPlan | null {
  if (p.platform !== 'win32') return null;
  const f = hiveFiles(p);
  const dir = fs.mkdtempSync(path.join(o.workDir, 'mk-oldprog-'));
  let nt: Hive | null = null;
  let sw: Hive | null = null;
  const problems: string[] = [];
  try {
    for (const [which, file] of [['nt', f.ntuser], ['sw', f.software]] as const) {
      if (!file) continue;
      try {
        const h = Hive.open(copyHive(file, path.join(dir, which)));
        if (which === 'nt') nt = h;
        else sw = h;
      } catch (err) {
        problems.push(`${path.basename(file)} could not be read (${(err as Error).message})`);
      }
    }
  } finally {
    // The copies are MendKit's own; the hives are in memory now.
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const dump = (h: Hive | null, paths: string[]) => {
    if (!h) return null;
    try {
      return dumpHive(h, paths, 1);
    } catch {
      return null;
    }
  };
  const swd = dump(sw, [UNINSTALL, `WOW6432Node\\${UNINSTALL}`]);
  const ntd = dump(nt, [`Software\\${UNINSTALL}`]);
  const entries = [...entriesFromDump(swd, UNINSTALL, 'HKLM', false), ...entriesFromDump(swd, `WOW6432Node\\${UNINSTALL}`, 'HKLM', true), ...entriesFromDump(ntd, `Software\\${UNINSTALL}`, 'HKCU', false)];
  const inv: Inventory = { platform: 'win32', computer: `${p.name}'s old drive`, user: p.name, home: p.home, win: { entries, appx: [], services: [], winget: null } };
  const readable = o.here === 'win32';
  const env = readable ? oldProfileEnv(p) : null;
  const used = data.rules.filter((r) => r.registry?.length);
  const registry = readable ? registryFromHives(used, nt, sw) : new Map<string, RegGroup[]>();
  const envNote = !readable
    ? 'Program settings on a Windows drive are read when MendKit runs on Windows. Here only the programs are listed.'
    : !f.software
      ? 'The old drive\'s Windows folder was not found, so only the programs this person installed for themselves are listed. Choose the whole drive to see them all.'
      : problems.length
        ? `Part of the old registry could not be read: ${problems.join('; ')}.`
        : undefined;
  return buildProgramsPlan({ inv, data, env, technician: o.technician, registry, oldDrive: true, target: o.here, targetManager: o.manager, fromHome: `C:\\Users\\${path.win32.basename(p.home.replace(/[\\/]+$/, '')) || p.name}`, envNote });
}
