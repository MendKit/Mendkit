import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { thisComputer } from './appsettings';
import { CopyPlan, planNames } from './copyacross';
import { installFolder, ProgramKind } from './programs';
import { Platform } from './types';

/**
 * The full uninstaller. One program at a time, chosen by the technician:
 *   1. the installed programs, with size, maker and install date;
 *   2. the program's own uninstaller (Windows), the Trash or its own uninstaller app (Mac), or the package
 *      manager (Linux), with the remote access audit's time limits and Cancel;
 *   3. a scan for what it left, using Programs' discovery (src/engine/copyacross.ts, COPY_PLAN_SCRIPT): its
 *      folders, AppData and ProgramData folders, registry keys under its maker and product names, keys and values
 *      pointing into its old folder, shortcuts, scheduled tasks, services and firewall rules;
 *   4. those leftovers grouped, with only clear leftovers ticked: never anything shared with another installed
 *      program (the same maker or product key, a folder another program lives in, a DLL Windows counts as shared,
 *      a common folder), never a driver;
 *   5. the ticked ones moved to a quarantine (registry exported first, folders moved, tasks and firewall rules
 *      saved), kept for 30 days, with Put back in the Undo Center.
 *
 * It never uninstalls anything but the one program chosen, and it is not reachable from any update path: app
 * updates never uninstall (see docs/SAFETY.md).
 */

export type UninstallSource = 'msi' | 'exe' | 'app' | 'brew' | 'package' | 'flatpak' | 'snap';

export interface UninstallEntry {
  id: string;
  name: string;
  version: string;
  publisher: string;
  sizeBytes: number | null;
  installed: string | null;
  location: string;
  source: UninstallSource;
  /** The program's own uninstall command (Windows), and its quiet one where the maker gives it. */
  uninstall?: string;
  quiet?: string;
  msi?: string;
  hive?: 'HKLM' | 'HKCU';
  wow?: boolean;
  key?: string;
  icon?: string;
  /** Mac bundle id; Linux package or Flatpak id. */
  bundle?: string;
  pkg?: string;
  manager?: string;
  /** A runtime, system part or updater other programs may need: the question says so. */
  shared: boolean;
  kind: string;
  /** Why it cannot be uninstalled from MendKit, if it cannot. */
  blocked?: string;
}

/** Windows: Apps and features as Windows keeps it, with the install date and quiet uninstall command. Read-only. */
export const WIN_UNINSTALL_LIST_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$list = New-Object System.Collections.ArrayList
$views = @(@{ h = 'HKLM'; p = 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'; w = $false }, @{ h = 'HKLM'; p = 'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'; w = $true }, @{ h = 'HKCU'; p = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'; w = $false })
foreach ($v in $views) {
  $hive = if ($v.h -eq 'HKLM') { [Microsoft.Win32.RegistryHive]::LocalMachine } else { [Microsoft.Win32.RegistryHive]::CurrentUser }
  $k = ([Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Registry64)).OpenSubKey($v.p)
  if ($null -eq $k) { continue }
  foreach ($n in $k.GetSubKeyNames()) {
    $s = $k.OpenSubKey($n); if ($null -eq $s) { continue }
    $dn = [string]$s.GetValue('DisplayName')
    if ($dn) { [void]$list.Add(@{ key = $n; hive = $v.h; wow = $v.w; name = $dn; version = [string]$s.GetValue('DisplayVersion'); publisher = [string]$s.GetValue('Publisher'); location = [string]$s.GetValue('InstallLocation'); icon = [string]$s.GetValue('DisplayIcon'); uncmd = [string]$s.GetValue('UninstallString'); quiet = [string]$s.GetValue('QuietUninstallString'); date = [string]$s.GetValue('InstallDate'); system = [int]$s.GetValue('SystemComponent'); msi = [int]$s.GetValue('WindowsInstaller'); noremove = [int]$s.GetValue('NoRemove'); parent = [string]$s.GetValue('ParentKeyName'); release = [string]$s.GetValue('ReleaseType'); size = [int64]$s.GetValue('EstimatedSize') }) }
    $s.Close()
  }
}
@{ entries = @($list) } | ConvertTo-Json -Depth 4 -Compress
`;

const arr = (x: unknown): any[] => (Array.isArray(x) ? x : x === null || x === undefined ? [] : typeof x === 'object' && Array.isArray((x as any).value) ? (x as any).value : [x]);
const re = (s: string) => new RegExp(s, 'i');

/** The program kind (definitions/program-kinds.json) a name or maker belongs to. */
export function kindFor(name: string, publisher: string, kinds: ProgramKind[], on: Platform): ProgramKind | undefined {
  return kinds.find((k) => (!k.on || k.on.includes(on)) && (k.names.some((n) => re(n).test(name)) || (k.publishers ?? []).some((p) => publisher && re(p).test(publisher))));
}
const SHARED_KINDS = new Set(['runtime', 'windows-part', 'update', 'updater']);

const GUID = /\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}/;

/** "20261210" as an ISO date. */
const winDate = (d: string): string | null => {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(d.trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};

/** Apps and features, as the technician sees it there: no parts of other programs, no updates, no system parts. */
export function winUninstallEntries(raw: any, kinds: ProgramKind[]): UninstallEntry[] {
  const s = (x: unknown) => (x === null || x === undefined ? '' : String(x)).trim();
  const out: UninstallEntry[] = [];
  const seen = new Set<string>();
  const sorted = arr(raw?.entries).sort((a, b) => Number(!!a.wow) - Number(!!b.wow) || (a.hive === 'HKLM' ? -1 : 1) - (b.hive === 'HKLM' ? -1 : 1));
  for (const e of sorted) {
    const name = s(e.name);
    if (!name || Number(e.system) === 1 || s(e.parent) || /^(Update|Hotfix|Security Update)/i.test(s(e.release)) || /^(Security Update|Update|Hotfix) for |\(KB\d{6,}\)/i.test(name)) continue;
    const dedupe = `${name}|${s(e.version)}`.toLowerCase();
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const hive = e.hive === 'HKCU' ? 'HKCU' : 'HKLM';
    const uncmd = s(e.uncmd);
    const msi = Number(e.msi) === 1 || /msiexec/i.test(uncmd) ? (GUID.exec(s(e.key))?.[0] ?? GUID.exec(uncmd)?.[0] ?? '') : '';
    const k = kindFor(name, s(e.publisher), kinds, 'win32');
    const entry: UninstallEntry = {
      id: `win:${hive}${e.wow ? '32' : ''}:${s(e.key)}`,
      name,
      version: s(e.version),
      publisher: s(e.publisher),
      sizeBytes: Number(e.size) > 0 ? Number(e.size) * 1024 : null,
      installed: winDate(s(e.date)),
      location: installFolder({ location: s(e.location).replace(/^"|"$/g, ''), icon: s(e.icon), uninstallCmd: uncmd }),
      source: msi ? 'msi' : 'exe',
      uninstall: uncmd,
      quiet: s(e.quiet) || undefined,
      msi: msi || undefined,
      hive,
      wow: !!e.wow,
      key: s(e.key),
      icon: s(e.icon),
      shared: !!k && SHARED_KINDS.has(k.id),
      kind: k?.id ?? '',
    };
    if (Number(e.noremove) === 1) entry.blocked = 'Its maker marks it as not removable from Apps and features.';
    else if (!uncmd && !msi) entry.blocked = 'Windows has no uninstaller recorded for it. Use the maker\'s own instructions.';
    out.push(entry);
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The uninstall job for the remote access audit's script (src/engine/remote.ts, REMOTE_ACT_SCRIPT): the program's
 * own uninstaller, in its own window unless the technician chose quiet, with the same time limits and Cancel.
 * A Windows Installer program runs "msiexec /x {code}" (its own removal screens), never the entry's /I (repair).
 */
export function uninstallJob(e: UninstallEntry, quiet: boolean): { action: 'uninstall'; uninstall: { name: string; msi: string; quiet: string; command: string; silent: string }[] } {
  if (e.source !== 'msi' && e.source !== 'exe') throw new Error('Not a Windows program');
  if (e.blocked) throw new Error(e.blocked);
  if (e.msi && !GUID.test(e.msi)) throw new Error('Bad product code');
  const command = e.msi ? `MsiExec.exe /X${GUID.exec(e.msi)![0]}` : String(e.uninstall ?? '');
  // Quiet: the maker's own quiet command, or Windows Installer's quiet removal; otherwise its own window.
  const item = quiet ? (e.msi ? { name: e.name, msi: GUID.exec(e.msi)![0], quiet: '', command, silent: '' } : { name: e.name, msi: '', quiet: e.quiet ?? '', command, silent: '' }) : { name: e.name, msi: '', quiet: '', command, silent: '' };
  if (!item.msi && !item.quiet && !item.command) throw new Error('No uninstaller is recorded for it.');
  return { action: 'uninstall', uninstall: [item] };
}

/**
 * A program installed for one account only keeps its uninstall line in that account's own registry, which anything
 * running as the account can rewrite: MendKit never runs that line as administrator (as in the remote access audit).
 * A Windows Installer program is removed by its product code, which runs no text from that list.
 */
export function perUserProblem(e: UninstallEntry, elevated: boolean): string | null {
  return e.hive === 'HKCU' && !e.msi && elevated ? `${e.name} was installed for one account only. MendKit does not run that kind of uninstaller as administrator, because any program on that account can change what it runs. Close MendKit, open it again without administrator rights (or remove it in Settings, Apps) while signed in as that person.` : null;
}

// ---------------------------------------------------------------------------------------------------------
// Leftovers
// ---------------------------------------------------------------------------------------------------------

export type LeftoverKind = 'folder' | 'file' | 'regkey' | 'regvalue' | 'service' | 'task' | 'firewall' | 'shortcut' | 'note';

export interface Leftover {
  id: string;
  group: string;
  kind: LeftoverKind;
  label: string;
  detail: string;
  /** Ticked for the technician: only clear leftovers. */
  ticked: boolean;
  /** MendKit can quarantine it (drivers, system folders and the like are listed only). */
  removable: boolean;
  why: string;
  path?: string;
  key?: string;
  value?: { key: string; name: string; t: string; d: unknown };
  service?: string;
  task?: { name: string; xml: string };
  rule?: CopyPlan['firewall'][number];
  bytes?: number;
  /** Shortcuts: which folder their path is in (StartMenu, CommonStartMenu, Desktop, CommonDesktop). */
  where?: string;
}

/** %ProgramFiles% and the like, as Windows expands them, for comparing with paths that exist. */
export const expandEnv = (p: string, env: Record<string, string | undefined> = process.env): string => p.replace(/%([^%]+)%/g, (w, v: string) => env[v] ?? env[Object.keys(env).find((k) => k.toLowerCase() === v.toLowerCase()) ?? ''] ?? w);

/** Facts read after the uninstaller ran, besides the discovery plan: what still exists, Windows' shared DLL list. */
export interface LeftoverFacts {
  /** Lower-case paths that exist now. */
  exists: string[];
  /** Lower-case paths from SharedDLLs (files Windows counts as shared between programs). */
  sharedDlls: string[];
  /** Values elsewhere that point into the old folder (compatibility settings, the program list Windows keeps). */
  pointing: { key: string; name: string; t: string; d: unknown }[];
}

const low = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();
const inside = (child: string, parent: string) => !!parent && (low(child) === low(parent) || low(child).startsWith(`${low(parent)}\\`) || low(child).startsWith(`${low(parent)}/`));

/** Folders Windows or many programs share: never offered as a leftover, whatever their name. */
export function commonFolder(p: string): boolean {
  const x = low(p).replace(/\//g, '\\');
  return /^[a-z]:$/.test(x) || /^[a-z]:\\(windows|program files|program files \(x86\)|programdata|users|perflogs|recovery|system volume information)$/.test(x) || /^[a-z]:\\windows\\/.test(x) || /\\(common files|microsoft shared|windowsapps|microsoft|windows|packages|temp|start menu|programs|startup|desktop)$/.test(x) || /^[a-z]:\\users\\[^\\]+$/.test(x) || /^[a-z]:\\users\\[^\\]+\\appdata(\\(local|roaming|locallow))?$/.test(x);
}

/** The program file at the start of a command line, as Windows would find it. */
export function exeOf(command: string): string {
  const c = command.trim();
  if (c.startsWith('"')) return c.slice(1, Math.max(1, c.indexOf('"', 1)));
  const m = /^(.+?\.(exe|com|bat|cmd|dll|sys|scr))(\s|$|,)/i.exec(c);
  return m ? m[1] : c.split(/\s+/)[0];
}

/** The program a scheduled task starts, from its XML. */
export const taskExe = (xml: string): string => (/<Command>([^<]+)<\/Command>/i.exec(xml)?.[1] ?? '').replace(/&quot;/g, '"').trim().replace(/^"(.*)"$/, '$1');

const norm = (s: string) => s.replace(/[^A-Za-z0-9+]/g, '').toLowerCase();

/** Keys straight under SOFTWARE that the discovery never takes (COPY_PLAN_SCRIPT's skip list): shared by many programs. */
const SHARED_ROOTS = /^(Microsoft|Classes|Policies|WOW6432Node|RegisteredApplications|Clients|Intel|NVIDIA|AMD|Google|Mozilla|Apple Inc\.|Oracle|Adobe)$/i;

/**
 * Sorts what the discovery found after the uninstaller ran into leftovers. Only clear ones are ticked: things
 * named after this program or pointing into its old folder, whose target is gone, and that no other installed
 * program shares. Everything shared, common or a driver is listed unticked (or only listed) with the reason.
 */
export function classifyLeftovers(o: { program: { name: string; publisher: string; folder: string }; plan: CopyPlan; facts: LeftoverFacts; others: { name: string; publisher: string; location: string }[]; env?: Record<string, string | undefined> }): Leftover[] {
  const { plan, facts } = o;
  const exists = new Set(facts.exists.map(low));
  const there = (p: string) => !!p && exists.has(low(expandEnv(p, o.env)));
  const folder = o.program.folder;
  const folderThere = there(folder);
  const others = o.others.filter((x) => x.name.toLowerCase() !== o.program.name.toLowerCase());
  const otherNames = new Map<string, string>();
  for (const x of others) for (const n of planNames(x.name, x.publisher).names) if (!otherNames.has(n)) otherNames.set(n, x.name);
  const own = planNames(o.program.name, o.program.publisher);
  // The maker's own names (its full name and first word), whatever the program is called. A folder or key named
  // after the maker can hold every product of theirs (Adobe, Contoso): it is never ticked, and says so when another
  // of their products is still installed. Only a program named exactly after its maker (Zoom) may have it ticked.
  const makerWords = (publisher: string) => {
    const pub = publisher.replace(/,?\s+(inc|ltd|llc|gmbh|corp(oration)?|co|limited|software|team)\.?$/i, '').trim();
    return [pub, pub.split(/\s+/)[0] ?? ''].map(norm).filter((x) => x.length >= 3);
  };
  const ownMakers = new Set(makerWords(o.program.publisher));
  const sameMaker = (seg: string): string | null => {
    const n = norm(seg);
    const other = others.find((x) => makerWords(x.publisher).includes(n) || planNames(x.name, x.publisher).names.includes(n));
    return other ? `${other.name}, by the same maker, is still installed and may keep its settings there` : null;
  };
  const makerLevel = (seg: string) => ownMakers.has(norm(seg)) && norm(seg) !== own.names[0];
  // Named after only the program's first word ("Logitech" for Logitech G HUB): that is usually the maker, whatever
  // the publisher says (it is often blank), so it is treated as the maker's.
  const firstWordOnly = (seg: string) => norm(seg) !== own.names[0] && own.names.slice(1).includes(norm(seg));
  const sharedBy = (p: string): string | null => {
    const prog = others.find((x) => x.location && (inside(x.location, p) || inside(p, x.location)));
    if (prog) return `${prog.name} is installed there too`;
    if (facts.sharedDlls.some((d) => inside(d, p))) return 'Windows lists a shared file inside it (SharedDLLs) that other programs may use';
    return null;
  };
  const sharedName = (seg: string): string | null => {
    const n = norm(seg);
    const other = otherNames.get(n);
    return other ? `${other}, still installed, uses the same name` : null;
  };
  const out: Leftover[] = [];
  let n = 0;
  const add = (l: Omit<Leftover, 'id'>) => out.push({ id: `L${n++}`, ...l });

  if (folder && folderThere) {
    const common = commonFolder(folder);
    const shared = sharedBy(folder);
    add({ group: 'Program folder', kind: 'folder', label: folder, detail: `${plan.folderFiles} file(s), ${Math.round(plan.folderBytes / 1048576)} MB`, path: folder, bytes: plan.folderBytes, removable: !common, ticked: !common && !shared, why: common ? 'A folder Windows or many programs share: never removed.' : shared ? `Left unticked: ${shared}.` : 'Its own program folder, left behind by its uninstaller.' });
  }
  for (const f of plan.folders) {
    if (!there(f.path)) continue;
    const common = commonFolder(f.path);
    const base = path.win32.basename(f.path);
    const shared = sharedBy(f.path) ?? sharedName(base) ?? (ownMakers.has(norm(base)) ? sameMaker(base) : null);
    const makerOnly = makerLevel(base) || firstWordOnly(base);
    add({ group: 'Its own folders', kind: 'folder', label: `${f.base === 'PROGRAMDATA' ? 'ProgramData' : f.base === 'APPDATA' ? 'AppData\\Roaming' : 'AppData\\Local'}\\${f.name}`, detail: `${f.files} file(s), ${Math.round(f.bytes / 1048576)} MB`, path: f.path, bytes: f.bytes, removable: !common, ticked: !common && !shared && !makerOnly, why: common ? 'A shared folder: never removed.' : shared ? `Left unticked: ${shared}.` : makerOnly ? 'Named after the maker, not the program: other programs by the same maker may use it.' : 'Settings and data it kept for itself. It may hold the owner\'s own work (saved files, game saves): check before removing.' });
  }
  const unKey = /\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\/i;
  for (const k of plan.topKeys) {
    if (unKey.test(k)) continue;
    const dump = plan.dumps.find((d) => d.key.toLowerCase() === k.toLowerCase());
    const seg = k.split('\\').pop() ?? '';
    const pointsElsewhere = others.find((x) => x.location && (dump ? JSON.stringify(dump.values).toLowerCase().includes(low(x.location).replace(/\\/g, '\\\\')) : false));
    const isMakerKey = /^HK(LM|CU)\\SOFTWARE(\\WOW6432Node)?\\[^\\]+(\\[^\\]+)?$/i.test(k);
    const shared = pointsElsewhere ? `it points at ${pointsElsewhere.name}, still installed` : isMakerKey ? (sharedName(seg) ?? (ownMakers.has(norm(seg)) ? sameMaker(seg) : null)) : null;
    // A key straight under SOFTWARE named after the maker (or only the program's first word), or one the discovery
    // never takes (Microsoft, Classes, Policies, the big makers), can hold every product of theirs: listed, never removed.
    const topLevel = /^HK(LM|CU)\\SOFTWARE(\\WOW6432Node)?\\[^\\]+$/i.test(k);
    const makerWide = topLevel && (makerLevel(seg) || firstWordOnly(seg) || SHARED_ROOTS.test(seg));
    const makerOnly = isMakerKey && (makerLevel(seg) || makerWide);
    const where = /\\App Paths\\/i.test(k) ? 'App Paths' : /\\CLSID\\/i.test(k) ? 'COM class' : /\\shellex\\/i.test(k) ? 'Explorer menu handler' : /\\Classes\\Applications\\/i.test(k) ? 'Open with entry' : /\\Classes\\/i.test(k) ? 'File type' : 'Settings key';
    const tick = !shared && !makerOnly && (isMakerKey || !folderThere);
    if (makerWide) {
      add({ group: 'Registry', kind: 'note', label: k, detail: `${where}${dump ? `, ${dump.values.length} value(s)` : ''}`, removable: false, ticked: false, why: `Named after the maker${firstWordOnly(seg) && !makerLevel(seg) ? ' (the first word of the program\'s name)' : ''}, not the program: it can hold the settings of every program by that maker${shared ? ` (${shared})` : ''}. Listed only: MendKit never removes a maker's whole key.` });
      continue;
    }
    add({ group: 'Registry', kind: 'regkey', label: k, detail: `${where}${dump ? `, ${dump.values.length} value(s)` : ''}`, key: k, removable: true, ticked: tick, why: shared ? `Left unticked: ${shared}.` : makerOnly ? 'Named after the maker, not the program: other programs by the same maker may keep their settings in it.' : tick ? (isMakerKey ? 'Its own settings key, named after it.' : 'Points into its old folder, which is gone.') : 'Points into its folder, which is still there: remove the folder first, or leave it.' });
  }
  for (const r of plan.runs) {
    const exe = exeOf(r.d);
    const gone = !there(exe);
    add({ group: 'Starts with Windows', kind: 'regvalue', label: `${r.n}`, detail: `${r.key}: ${r.d}`, value: { key: r.key, name: r.n, t: r.t, d: r.d }, removable: true, ticked: gone, why: gone ? 'Starts a program that is no longer there.' : 'The program it starts is still there.' });
  }
  for (const v of facts.pointing) {
    const exe = /^[a-z]:\\/i.test(v.name) ? v.name.replace(/\.(FriendlyAppName|ApplicationCompany)$/i, '') : exeOf(String(v.d));
    const gone = !there(exe);
    add({ group: 'Registry', kind: 'regvalue', label: v.name, detail: `${v.key}`, value: v, removable: true, ticked: gone, why: gone ? 'A value pointing into its old folder, at a file that is gone.' : 'Points at a file that is still there.' });
  }
  for (const s of plan.services) {
    const exe = exeOf(s.path.replace(/^\\\?\?\\/, ''));
    const gone = !there(exe);
    if (s.kernel) add({ group: 'Services', kind: 'note', label: s.display || s.name, detail: `Driver ${s.name}: ${s.path}`, removable: false, ticked: false, why: 'A driver: MendKit never removes drivers. Use Device Manager, or the maker\'s own removal tool.' });
    else add({ group: 'Services', kind: 'service', label: s.display || s.name, detail: `Service ${s.name}: ${s.path}`, service: s.name, removable: true, ticked: gone, why: gone ? 'A service whose program is gone: it can no longer start.' : 'Its program is still there.' });
  }
  for (const t of plan.tasks) {
    const exe = taskExe(t.xml);
    const gone = !!exe && !there(exe);
    add({ group: 'Scheduled tasks', kind: 'task', label: t.name, detail: exe || 'no program', task: { name: t.name, xml: t.xml }, removable: true, ticked: gone, why: gone ? 'Starts a program that is no longer there.' : 'The program it starts is still there.' });
  }
  for (const f of plan.firewall) {
    const gone = !there(f.program);
    add({ group: 'Firewall rules', kind: 'firewall', label: f.display || f.name, detail: `${f.direction} ${f.action}: ${f.program}`, rule: f, removable: true, ticked: gone, why: gone ? 'A firewall rule for a program that is no longer there.' : 'The program it allows is still there.' });
  }
  for (const s of plan.shortcuts) {
    const gone = !there(s.target);
    const p = s.rel;
    add({ group: 'Shortcuts', kind: 'shortcut', label: path.win32.basename(p), detail: `${s.where === 'StartMenu' || s.where === 'CommonStartMenu' ? 'Start menu' : 'Desktop'}${s.where.startsWith('Common') ? ' (all accounts)' : ''}: ${s.target}`, path: p, where: s.where, removable: true, ticked: gone, why: gone ? 'Opens a program that is no longer there.' : 'Opens a program that is still there.' });
  }
  return out;
}

/** macOS: where an app keeps its own things (AppCleaner's list), by bundle id and app name. */
export function macLeftoverCandidates(home: string, app: { name: string; bundle: string }): string[] {
  const L = path.posix.join(home, 'Library');
  const b = app.bundle;
  const n = app.name;
  const out = [
    ...(b ? [`Application Support/${b}`, `Caches/${b}`, `Preferences/${b}.plist`, `Containers/${b}`, `Saved Application State/${b}.savedState`, `HTTPStorages/${b}`, `HTTPStorages/${b}.binarycookies`, `WebKit/${b}`, `Cookies/${b}.binarycookies`, `Application Scripts/${b}`, `LaunchAgents/${b}.plist`] : []),
    ...(n ? [`Application Support/${n}`, `Caches/${n}`, `Logs/${n}`] : []),
  ];
  return [...new Set(out)].map((x) => path.posix.join(L, x));
}

/** Linux: the usual per-account folders named after a package, a Flatpak id or the program's name. */
export function linuxLeftoverCandidates(home: string, names: string[], flatpak?: string): string[] {
  const out: string[] = [];
  for (const raw of names) {
    const n = raw.trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._+-]{1,80}$/.test(n)) continue;
    out.push(path.posix.join(home, '.config', n), path.posix.join(home, '.local', 'share', n), path.posix.join(home, '.cache', n), path.posix.join(home, `.${n}`));
  }
  if (flatpak && /^[A-Za-z0-9._-]+$/.test(flatpak)) out.push(path.posix.join(home, '.var', 'app', flatpak));
  return [...new Set(out)];
}

/** Mac and Linux leftovers: the candidates that exist, ticked unless another installed app uses the same name. */
export function homeLeftovers(candidates: string[], exists: (p: string) => boolean, otherNames: string[], size: (p: string) => number = () => 0): Leftover[] {
  const others = new Set(otherNames.map((x) => x.toLowerCase()));
  const out: Leftover[] = [];
  candidates.filter(exists).forEach((p, i) => {
    const base = path.posix.basename(p).replace(/\.(plist|savedState|binarycookies)$/, '').replace(/^\./, '').toLowerCase();
    const shared = others.has(base);
    const group = /\/Library\/Preferences\//.test(p) ? 'Settings' : /\/(Caches|\.cache)\//.test(p) ? 'Caches' : /\/LaunchAgents\//.test(p) ? 'Starts with the computer' : 'Its own folders';
    out.push({ id: `L${i}`, group, kind: 'folder', label: p, detail: '', path: p, bytes: size(p), removable: true, ticked: !shared, why: shared ? 'Left unticked: another installed app uses the same name.' : group === 'Caches' ? 'A cache it made; nothing is lost.' : 'Its own settings and data. It may hold the owner\'s own work: check before removing.' });
  });
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Quarantine and Put back
// ---------------------------------------------------------------------------------------------------------

export const QUARANTINE_DAYS = 30;

export interface QItem {
  kind: LeftoverKind;
  label: string;
  /** Where it was (a path, a registry key). */
  from: string;
  /** Where MendKit keeps it: the moved folder or file, the exported .reg, the saved task XML. */
  to?: string;
  value?: { key: string; name: string; t: string; d: unknown };
  service?: string;
  task?: { name: string };
  rule?: CopyPlan['firewall'][number];
}

export interface QRecord {
  id: string;
  when: string;
  expires: string;
  platform: Platform;
  program: string;
  /** The quarantine folders this record owns (one per drive on Windows). */
  dirs: string[];
  items: QItem[];
  /** The computer it was made on (MendKit run from a USB stick keeps its records with it). */
  computer?: string;
}

/**
 * Where a leftover goes: on the same drive as the item, so folders move instead of copying. On Windows the system
 * drive uses ProgramData\MendKit\Quarantine; another drive gets "<drive>\MendKit Quarantine". Elsewhere it is
 * MendKit's own data folder.
 */
export function quarantineDirFor(p: string, o: { platform: Platform; stamp: string; programData: string; userData: string }): string {
  if (o.platform !== 'win32') return path.join(o.userData, 'Quarantine', `uninstall-${o.stamp}`);
  const drive = /^([a-z]):/i.exec(p)?.[1]?.toUpperCase();
  const sys = /^([a-z]):/i.exec(o.programData)?.[1]?.toUpperCase();
  return !drive || drive === sys ? path.win32.join(o.programData, 'MendKit', 'Quarantine', `uninstall-${o.stamp}`) : path.win32.join(`${drive}:\\`, 'MendKit Quarantine', `uninstall-${o.stamp}`);
}

/** Only MendKit's own quarantine folders, as quarantineDirFor names them. */
export function ownQuarantineDir(d: string, platform: Platform, userData: string, programData: string): boolean {
  if (platform === 'win32') {
    const x = d.replace(/\//g, '\\');
    return new RegExp(`^${programData.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}\\\\MendKit\\\\Quarantine\\\\uninstall-[0-9TZ-]{20,30}$`, 'i').test(x) || /^[A-Z]:\\MendKit Quarantine\\uninstall-[0-9TZ-]{20,30}$/i.test(x);
  }
  return path.dirname(d) === path.join(userData, 'Quarantine') && /^uninstall-[0-9TZ-]{20,30}$/.test(path.basename(d));
}

/**
 * The record lives in the user's own folder and Put back runs with administrator rights, so only a record MendKit's
 * own clean-up could have written is used: its folders are MendKit quarantine folders, every saved copy is inside
 * them, registry keys are under HKLM or HKCU (services only under Services\<name>), and values are plain.
 */
export function qRecordProblems(r: QRecord, platform: Platform, userData: string, programData: string): string[] {
  const out: string[] = [];
  if (!r || r.platform !== platform || !Array.isArray(r.items) || !Array.isArray(r.dirs) || !r.dirs.length) return ['it is incomplete or from another kind of computer'];
  if (r.computer && r.computer !== thisComputer()) return ['it was made on another computer (MendKit run from a USB stick keeps its records with it), so it is not used here'];
  if (r.dirs.some((d) => !ownQuarantineDir(d, platform, userData, programData))) out.push('it names a folder that is not a MendKit quarantine');
  const inDirs = (p?: string) => !!p && r.dirs.some((d) => inside(p, d) && !/(^|[\\/])\.\.([\\/]|$)/.test(p));
  for (const i of r.items) {
    const bad = (why: string) => out.push(`${i.label}: ${why}`);
    if (['folder', 'file', 'shortcut'].includes(i.kind)) {
      if (!inDirs(i.to)) bad('its saved copy is not in the quarantine');
      if (!i.from || /[\u0000-\u001f]/.test(i.from) || (platform === 'win32' ? !/^[a-z]:\\/i.test(i.from) : !path.isAbsolute(i.from))) bad('where it goes back to is not a full path');
    } else if (i.kind === 'regkey') {
      if (!/^HK(LM|CU)\\[^\u0000-\u001f]+$/i.test(i.from) || /^HKLM\\SYSTEM\\/i.test(i.from) || !inDirs(i.to) || !/\.reg$/i.test(i.to ?? '')) bad('not a registry key MendKit exports');
    } else if (i.kind === 'service') {
      if (!/^[A-Za-z0-9_.\- ]{1,256}$/.test(i.service ?? '') || !inDirs(i.to) || !/\.reg$/i.test(i.to ?? '')) bad('not a service MendKit saved');
    } else if (i.kind === 'regvalue') {
      const v = i.value;
      if (!v || !/^HK(LM|CU)\\(SOFTWARE|Software)\\/.test(v.key) || !['String', 'ExpandString', 'MultiString', 'DWord', 'QWord', 'Binary'].includes(v.t)) bad('not a value MendKit removes');
    } else if (i.kind === 'task') {
      if (!i.task || !/^\\[^\u0000-\u001f]+$/.test(i.task.name) || /^\\Microsoft\\/i.test(i.task.name) || !inDirs(i.to) || !/\.xml$/i.test(i.to ?? '')) bad('not a task MendKit saved');
    } else if (i.kind === 'firewall') {
      if (!i.rule || typeof i.rule.name !== 'string' || /[\u0000-\u001f]/.test(i.rule.name)) bad('not a firewall rule MendKit saved');
    } else bad('not something MendKit quarantines');
  }
  return out;
}

export const expired = (r: QRecord, now = new Date()): boolean => new Date(r.expires).getTime() < now.getTime();

/**
 * Windows: moves the ticked leftovers into the quarantine. One fixed script; what to act on arrives as data in a
 * job file. A registry key is deleted only after its export succeeded; a folder is moved, never deleted; a task
 * and a firewall rule are saved before they are removed. Prints DONE or FAILED per item.
 */
export const WIN_QUARANTINE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$job = Get-Content -LiteralPath $env:MENDKIT_JOB -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($it in $job.items) {
  try {
    if ($it.kind -in @('folder', 'shortcut', 'file')) {
      if (-not (Test-Path -LiteralPath $it.from)) { "GONE $($it.n)"; continue }
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $it.to) | Out-Null
      Move-Item -LiteralPath $it.from -Destination $it.to
    } elseif ($it.kind -eq 'regkey') {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $it.to) | Out-Null
      & reg.exe export $it.from $it.to /y | Out-Null
      if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $it.to)) { throw 'the export failed, so the key was left' }
      & reg.exe delete $it.from /f | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'it could not be deleted' }
    } elseif ($it.kind -eq 'regvalue') {
      # Only the value the scan saw: a same-named value that now holds something else (another program's) is left.
      $rk = Get-Item -LiteralPath ('Registry::' + $it.value.key) -ErrorAction SilentlyContinue
      if ($null -eq $rk -or @($rk.GetValueNames()) -notcontains $it.value.name) { "GONE $($it.n)"; continue }
      $now = $rk.GetValue($it.value.name, $null, 'DoNotExpandEnvironmentNames')
      if ($now -is [string] -and $now -cne [string]$it.value.d) { "FAILED $($it.n) it changed after the scan (another program may use the same name now), so it was left"; continue }
      Remove-ItemProperty -LiteralPath ('Registry::' + $it.value.key) -Name $it.value.name
    } elseif ($it.kind -eq 'service') {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $it.to) | Out-Null
      & reg.exe export ('HKLM\SYSTEM\CurrentControlSet\Services\' + $it.service) $it.to /y | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'the export failed, so the service was left' }
      & sc.exe delete $it.service | Out-Null
      if ($LASTEXITCODE -ne 0) { throw 'it could not be deleted' }
    } elseif ($it.kind -eq 'task') {
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $it.to) | Out-Null
      $p = $it.task.name.Substring(0, $it.task.name.LastIndexOf('\') + 1); $n = $it.task.name.Substring($it.task.name.LastIndexOf('\') + 1)
      [IO.File]::WriteAllText($it.to, [string](Export-ScheduledTask -TaskPath $p -TaskName $n), [Text.Encoding]::Unicode)
      Unregister-ScheduledTask -TaskPath $p -TaskName $n -Confirm:$false
    } elseif ($it.kind -eq 'firewall') {
      Remove-NetFirewallRule -Name $it.rule.name
    }
    "DONE $($it.n)"
  } catch { "FAILED $($it.n) $($_.Exception.Message)" }
}
`;

/** Windows: puts a quarantine record's items back, never over anything that has appeared in their place. */
export const WIN_PUTBACK_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
# reg.exe prints its success line on standard error, which Windows PowerShell turns into an error under Stop: the
# exit code decides.
function MkImport($file) { $ErrorActionPreference = 'Continue'; & reg.exe import $file 2>&1 | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'reg import failed' } }
$job = Get-Content -LiteralPath $env:MENDKIT_JOB -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($it in $job.items) {
  try {
    if ($it.kind -in @('folder', 'shortcut', 'file')) {
      if (Test-Path -LiteralPath $it.from) { "IN_THE_WAY $($it.n)"; continue }
      if (-not (Test-Path -LiteralPath $it.to)) { "MISSING $($it.n)"; continue }
      New-Item -ItemType Directory -Force -Path (Split-Path -Parent $it.from) | Out-Null
      Move-Item -LiteralPath $it.to -Destination $it.from
    } elseif ($it.kind -eq 'regkey') {
      if (Test-Path -LiteralPath ('Registry::' + $it.from)) { "IN_THE_WAY $($it.n)"; continue }
      MkImport $it.to
    } elseif ($it.kind -eq 'service') {
      if (Test-Path -LiteralPath ('Registry::HKLM\SYSTEM\CurrentControlSet\Services\' + $it.service)) { "IN_THE_WAY $($it.n)"; continue }
      MkImport $it.to
      "RESTART_NEEDED $($it.n)"
    } elseif ($it.kind -eq 'regvalue') {
      $k = 'Registry::' + $it.value.key
      if ((Test-Path -LiteralPath $k) -and ($null -ne (Get-ItemProperty -LiteralPath $k -Name $it.value.name -ErrorAction SilentlyContinue))) { "IN_THE_WAY $($it.n)"; continue }
      if (-not (Test-Path -LiteralPath $k)) { New-Item -Path $k -Force | Out-Null }
      $d = $it.value.d
      if ($it.value.t -eq 'Binary') { $d = [Convert]::FromBase64String([string]$d) } elseif ($it.value.t -eq 'MultiString') { $d = [string[]]@($d) } elseif ($it.value.t -eq 'DWord') { $d = [BitConverter]::ToInt32([BitConverter]::GetBytes([uint32]$d), 0) } elseif ($it.value.t -eq 'QWord') { $d = [BitConverter]::ToInt64([BitConverter]::GetBytes([uint64]$d), 0) }
      New-ItemProperty -LiteralPath $k -Name $it.value.name -PropertyType $it.value.t -Value $d | Out-Null
    } elseif ($it.kind -eq 'task') {
      $p = $it.task.name.Substring(0, $it.task.name.LastIndexOf('\') + 1); $n = $it.task.name.Substring($it.task.name.LastIndexOf('\') + 1)
      if (Get-ScheduledTask -TaskPath $p -TaskName $n -ErrorAction SilentlyContinue) { "IN_THE_WAY $($it.n)"; continue }
      Register-ScheduledTask -TaskPath $p -TaskName $n -Xml ([IO.File]::ReadAllText($it.to)) | Out-Null
    } elseif ($it.kind -eq 'firewall') {
      if (Get-NetFirewallRule -Name $it.rule.name -ErrorAction SilentlyContinue) { "IN_THE_WAY $($it.n)"; continue }
      $a = @{ Name = $it.rule.name; DisplayName = $(if ($it.rule.display) { $it.rule.display } else { $it.rule.name }); Direction = $it.rule.direction; Action = $it.rule.action; Program = $it.rule.program; Enabled = $(if ($it.rule.enabled) { 'True' } else { 'False' }) }
      if ($it.rule.profile -and $it.rule.profile -ne 'Any') { $a.Profile = $it.rule.profile }
      if ($it.rule.protocol -and $it.rule.protocol -ne 'Any') { $a.Protocol = $it.rule.protocol; if ($it.rule.localPort -and $it.rule.localPort -ne 'Any') { $a.LocalPort = $it.rule.localPort -split ',' }; if ($it.rule.remotePort -and $it.rule.remotePort -ne 'Any') { $a.RemotePort = $it.rule.remotePort -split ',' } }
      New-NetFirewallRule @a | Out-Null
    }
    "DONE $($it.n)"
  } catch { "FAILED $($it.n) $($_.Exception.Message)" }
}
`;

/** Windows: extra facts for the leftover scan. Input (MK_IN): paths to test, the old folder. Read-only. */
export const WIN_LEFTOVER_FACTS_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$in = Get-Content -LiteralPath $env:MK_IN -Raw -Encoding UTF8 | ConvertFrom-Json
$exists = @(@($in.paths) | Where-Object { $_ -and (Test-Path -LiteralPath $_) } | ForEach-Object { ([string]$_).ToLower() })
$shared = @((Get-Item -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\SharedDLLs').GetValueNames() | ForEach-Object { $_.ToLower() })
$like = ([string]$in.folder).TrimEnd('\') + '\'
$pointing = New-Object System.Collections.ArrayList
if ($like.Length -gt 4) {
  foreach ($k in @('HKCU\Software\Classes\Local Settings\Software\Microsoft\Windows\Shell\MuiCache', 'HKCU\Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Compatibility Assistant\Store', 'HKCU\Software\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers', 'HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\AppCompatFlags\Layers')) {
    $key = Get-Item -LiteralPath ('Registry::' + $k); if (-not $key) { continue }
    foreach ($n in $key.GetValueNames()) {
      if ($n.StartsWith($like, [StringComparison]::OrdinalIgnoreCase)) {
        $kind = [string]$key.GetValueKind($n); $v = $key.GetValue($n, $null, 'DoNotExpandEnvironmentNames')
        $d = if ($v -is [byte[]]) { [Convert]::ToBase64String($v) } else { $v }
        [void]$pointing.Add(@{ key = $k; name = $n; t = $kind; d = $d })
      }
    }
  }
}
@{ exists = $exists; sharedDlls = $shared; pointing = @($pointing) } | ConvertTo-Json -Depth 4 -Compress | Set-Content -LiteralPath $env:MK_OUT -Encoding UTF8
`;

/** Everything the leftover classification needs to know exists: the folder, targets of runs, tasks, rules, shortcuts, services. */
export function pathsToTest(folder: string, plan: CopyPlan): string[] {
  const out = new Set<string>([folder, ...plan.folders.map((f) => f.path), ...plan.runs.map((r) => exeOf(r.d)), ...plan.tasks.map((t) => taskExe(t.xml)), ...plan.firewall.map((f) => f.program), ...plan.shortcuts.map((s) => s.target), ...plan.services.map((s) => exeOf(s.path.replace(/^\\\?\?\\/, '')))]);
  return [...out].map((p) => expandEnv(p)).filter((p) => /^[a-z]:\\/i.test(p));
}

/** The quarantine job for the Windows script: each ticked leftover with where its saved copy goes. */
export function quarantineJob(items: Leftover[], o: { stamp: string; programData: string; userData: string; startMenu: Record<string, string> }): { n: number; kind: LeftoverKind; label: string; from: string; to?: string; value?: Leftover['value']; service?: string; task?: { name: string }; rule?: Leftover['rule'] }[] {
  return items.filter((i) => i.removable && i.kind !== 'note').map((i, n) => {
    const safe = (s: string) => s.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 80);
    if (i.kind === 'shortcut') {
      const base = o.startMenu[i.where ?? ''];
      if (!base || !i.path || /(^|\\)\.\.(\\|$)/.test(i.path)) throw new Error(`MendKit does not know where the shortcut ${i.label} is`);
      const from = path.win32.join(base, i.path);
      return { n, kind: i.kind, label: i.label, from, to: path.win32.join(quarantineDirFor(from, { platform: 'win32', ...o }), `${n}-${safe(path.win32.basename(from))}`) };
    }
    if (i.kind === 'folder' || i.kind === 'file') return { n, kind: i.kind, label: i.label, from: i.path!, to: path.win32.join(quarantineDirFor(i.path!, { platform: 'win32', ...o }), `${n}-${safe(path.win32.basename(i.path!))}`) };
    const dir = quarantineDirFor(o.programData, { platform: 'win32', ...o });
    if (i.kind === 'regkey') return { n, kind: i.kind, label: i.label, from: i.key!, to: path.win32.join(dir, `${n}-registry.reg`) };
    if (i.kind === 'service') return { n, kind: i.kind, label: i.label, from: `HKLM\\SYSTEM\\CurrentControlSet\\Services\\${i.service}`, service: i.service, to: path.win32.join(dir, `${n}-service-${safe(i.service!)}.reg`) };
    if (i.kind === 'task') return { n, kind: i.kind, label: i.label, from: i.task!.name, task: { name: i.task!.name }, to: path.win32.join(dir, `${n}-task.xml`) };
    if (i.kind === 'firewall') return { n, kind: i.kind, label: i.label, from: i.rule!.name, rule: i.rule };
    return { n, kind: i.kind, label: i.label, from: `${i.value!.key}\\${i.value!.name}`, value: i.value };
  });
}

/** Reads the DONE and FAILED lines the scripts print. */
export function scriptOutcome(out: string): { done: number[]; failed: { n: number; why: string }[]; inTheWay: number[]; missing: number[]; restart: boolean } {
  const nums = (tag: string) => [...out.matchAll(new RegExp(`^${tag} (\\d+)`, 'gm'))].map((m) => Number(m[1]));
  return { done: nums('DONE'), failed: [...out.matchAll(/^FAILED (\d+) (.*)$/gm)].map((m) => ({ n: Number(m[1]), why: m[2].trim() })), inTheWay: nums('IN_THE_WAY'), missing: nums('MISSING'), restart: /^RESTART_NEEDED/m.test(out) };
}

/** Mac and Linux: moves a leftover into the quarantine (across drives by copying, then removing the original). */
export function moveAside(from: string, to: string): void {
  fs.mkdirSync(path.dirname(to), { recursive: true });
  if (fs.existsSync(to)) throw new Error(`${to} is already in use`);
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    fs.cpSync(from, to, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false, verbatimSymlinks: true });
    fs.rmSync(from, { recursive: true, force: true });
  }
}

/** Runs one of the fixed Windows scripts above with its data in a job file (never as script text); prints go to `write`. */
export function runPsJob(script: string, job: object, write: (t: string) => void, tmpDir: string): Promise<string> {
  const file = path.join(tmpDir, `mendkit-uninstall-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(job), 'utf8');
  return new Promise((resolve) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`$ProgressPreference='SilentlyContinue';${script}`, 'utf16le').toString('base64')], { windowsHide: true, env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PSMODULEPATH')), MENDKIT_JOB: file } }); // Windows PowerShell's own module path, never PowerShell 7's
    let out = '';
    const on = (b: Buffer) => {
      out += b.toString('utf8');
      write(b.toString('utf8'));
    };
    child.stdout.on('data', on);
    child.stderr.on('data', on);
    const done = () => {
      fs.rmSync(file, { force: true });
      resolve(out);
    };
    child.on('close', done);
    child.on('error', (e) => {
      out += e.message;
      done();
    });
  });
}
