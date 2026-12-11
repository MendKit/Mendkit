import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppDef, loadApps } from './apps';
import { cells } from './appupdates';
import { CollectUnit, compatible, expandTemplate, FileLoc, linuxVariant, loadSettingsRules, locPaths, matchName, PathEnv, pathEnvFrom, planCollection, readRuleRegistry, RestoreUnit, ruleProblems, sanitizeCopy, SECRET_FILE, SECRET_KEY, SECRET_VALUE, SettingsRule, targetAllowed, targetFromTemplate } from './appsettings';
import { LicenseDef, loadLicenses, matchLicense } from './licenses';
import { ItemSpec } from './migrate';
import { ReportItem, ReportSection, SectionProvider, Verdict } from './premove';
import { RegistryIO, RegKeyDump, windowsRegistryIO } from './registry';
import { loadRemoteTools, RemoteToolDef } from './remote';
import { Equivalent } from './switch';
import { PackageManager, Platform } from './types';

/**
 * Programs: a verdict for every installed program, for the pre-move report and the Programs step of Migrate.
 *
 *   reinstall  an installer source exists: winget (by winget's own id for this copy), the Microsoft Store,
 *              Homebrew, the distribution's package manager or Flatpak. Between systems: the same app for the
 *              new system, or the replacement from the equivalents list.
 *   copy       no installer source, and the program looks safe to copy (Technician mode, Windows).
 *   manual     drivers, security software, VPNs, backup agents, server software, programs with kernel drivers
 *              or that run as a service, Store apps winget cannot install, and licences to deactivate first.
 *   skip       runtimes, redistributables, updaters and parts of the system.
 *
 * Every verdict has one plain sentence of why, and what to do before (old computer) and after (new computer).
 * Classification is pure (tested on sample uninstall entries); reading the computer is separate.
 */

// ---------------------------------------------------------------------------------------------------------
// Data
// ---------------------------------------------------------------------------------------------------------

export interface ProgramKind {
  id: string;
  verdict: Verdict;
  names: string[];
  publishers?: string[];
  /** The systems this kind is about. Default: all. */
  on?: Platform[];
  why: string;
  before?: string;
  after?: string;
}

export interface EquivalentDef extends Equivalent {
  /** The systems whose program names `match` is about. Default: Windows. */
  on?: Platform[];
  mac?: string;
  macApp?: string;
  windows?: string;
  windowsApp?: string;
}

export interface ProgramData {
  apps: AppDef[];
  kinds: ProgramKind[];
  licenses: LicenseDef[];
  remote: RemoteToolDef[];
  equivalents: EquivalentDef[];
  rules: SettingsRule[];
  ruleProblems: string[];
}

export function loadProgramKinds(definitionsDir: string): ProgramKind[] {
  const d = JSON.parse(fs.readFileSync(path.join(definitionsDir, 'program-kinds.json'), 'utf8')) as { kinds: ProgramKind[] };
  for (const k of d.kinds) {
    if (!k.id || !['skip', 'manual'].includes(k.verdict) || !Array.isArray(k.names) || !k.why) throw new Error(`Bad program kind ${JSON.stringify(k).slice(0, 80)}`);
    for (const r of [...k.names, ...(k.publishers ?? [])]) new RegExp(r, 'i');
    if (k.on && (!Array.isArray(k.on) || k.on.some((x) => !['win32', 'darwin', 'linux'].includes(x)))) throw new Error(`Program kind ${k.id}: "on" lists win32, darwin or linux`);
  }
  return d.kinds;
}

export function loadProgramData(definitionsDir: string, userRulesFile?: string): ProgramData {
  const rs = loadSettingsRules(definitionsDir, userRulesFile);
  return {
    apps: loadApps(definitionsDir),
    kinds: loadProgramKinds(definitionsDir),
    licenses: loadLicenses(definitionsDir),
    remote: loadRemoteTools(definitionsDir),
    equivalents: JSON.parse(fs.readFileSync(path.join(definitionsDir, 'linux-equivalents.json'), 'utf8')) as EquivalentDef[],
    rules: rs.rules,
    ruleProblems: rs.problems,
  };
}

// ---------------------------------------------------------------------------------------------------------
// What is installed
// ---------------------------------------------------------------------------------------------------------

/** One Windows uninstall entry (Apps and features). */
export interface WinEntry {
  key: string;
  hive: 'HKLM' | 'HKCU';
  wow: boolean;
  name: string;
  version: string;
  publisher: string;
  location: string;
  icon: string;
  /** The uninstall command line, used only to find the program's folder. */
  uninstallCmd: string;
  system: number;
  msi: number;
  parent: string;
  release: string;
  /** Kilobytes, as Windows records it. */
  size: number;
}

export interface AppxEntry {
  name: string;
  family: string;
  version: string;
  store: boolean;
  system: boolean;
  nonRemovable: boolean;
}

export interface ServiceEntry {
  name: string;
  display: string;
  path: string;
  kernel: boolean;
}

/** One row of `winget list`, with its id completed from `winget export` where the table cut it short. */
export interface WingetRow {
  name: string;
  id: string;
  version: string;
  available: string;
  source: string;
}

export interface MacApp {
  name: string;
  path: string;
  bundle: string;
  version: string;
  /** From the Mac App Store. */
  store: boolean;
  /** Carries a system extension or kernel extension. */
  extension: boolean;
}

export interface LinuxPkg {
  name: string;
  /** The name shown in the applications menu. */
  title: string;
  version: string;
  via: 'apt' | 'dnf' | 'pacman' | 'zypper' | 'flatpak' | 'snap';
}

export interface Inventory {
  platform: Platform;
  computer: string;
  user: string;
  home: string;
  documents?: string;
  win?: { entries: WinEntry[]; appx: AppxEntry[]; services: ServiceEntry[]; winget: WingetRow[] | null };
  mac?: { apps: MacApp[]; casks: { name: string; version: string }[]; formulae: { name: string; version: string }[] };
  linux?: { manager: PackageManager | null; packages: LinuxPkg[] };
}

/**
 * The Windows probe: uninstall entries from the three places Windows keeps them, Store apps, and every service
 * and driver with its program path. Read-only.
 */
export const WIN_INVENTORY_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$list = New-Object System.Collections.ArrayList
$views = @(@{ h = 'HKLM'; p = 'SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'; w = $false }, @{ h = 'HKLM'; p = 'SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'; w = $true }, @{ h = 'HKCU'; p = 'Software\Microsoft\Windows\CurrentVersion\Uninstall'; w = $false })
foreach ($v in $views) {
  $hive = if ($v.h -eq 'HKLM') { [Microsoft.Win32.RegistryHive]::LocalMachine } else { [Microsoft.Win32.RegistryHive]::CurrentUser }
  $b = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, [Microsoft.Win32.RegistryView]::Registry64)
  $k = $b.OpenSubKey($v.p)
  if ($null -eq $k) { continue }
  foreach ($n in $k.GetSubKeyNames()) {
    $s = $k.OpenSubKey($n)
    if ($null -eq $s) { continue }
    $dn = [string]$s.GetValue('DisplayName')
    if ($dn) { [void]$list.Add(@{ key = $n; hive = $v.h; wow = $v.w; name = $dn; version = [string]$s.GetValue('DisplayVersion'); publisher = [string]$s.GetValue('Publisher'); location = [string]$s.GetValue('InstallLocation'); icon = [string]$s.GetValue('DisplayIcon'); uncmd = [string]$s.GetValue('UninstallString'); system = [int]$s.GetValue('SystemComponent'); msi = [int]$s.GetValue('WindowsInstaller'); parent = [string]$s.GetValue('ParentKeyName'); release = [string]$s.GetValue('ReleaseType'); size = [int64]$s.GetValue('EstimatedSize') }) }
    $s.Close()
  }
}
$appx = @(Get-AppxPackage | Where-Object { -not $_.IsFramework -and -not $_.IsResourcePackage } | ForEach-Object { @{ name = [string]$_.Name; family = [string]$_.PackageFamilyName; version = [string]$_.Version; store = ([string]$_.SignatureKind -eq 'Store'); system = ([string]$_.SignatureKind -eq 'System'); nonRemovable = [bool]$_.NonRemovable } })
$svc = @(Get-CimInstance Win32_Service | ForEach-Object { @{ name = [string]$_.Name; display = [string]$_.DisplayName; path = [string]$_.PathName; kernel = $false } })
$drv = @(Get-CimInstance Win32_SystemDriver | ForEach-Object { @{ name = [string]$_.Name; display = [string]$_.DisplayName; path = [string]$_.PathName; kernel = $true } })
@{ entries = @($list); appx = $appx; services = @($svc + $drv); documents = [Environment]::GetFolderPath('MyDocuments'); home = $env:USERPROFILE; user = $env:USERNAME; computer = $env:COMPUTERNAME } | ConvertTo-Json -Depth 4 -Compress
`;

const arr = <T>(x: T | T[] | null | undefined): T[] => (Array.isArray(x) ? x : x === null || x === undefined ? [] : typeof x === 'object' && Array.isArray((x as unknown as { value?: T[] }).value) ? (x as unknown as { value: T[] }).value : [x]);

/** Turns the probe's JSON into entries, whatever PowerShell did to one-item lists. */
export function winInventoryFrom(raw: any, winget: WingetRow[] | null): Inventory {
  const s = (x: unknown) => (x === null || x === undefined ? '' : String(x));
  const n = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0);
  return {
    platform: 'win32',
    computer: s(raw?.computer) || os.hostname(),
    user: s(raw?.user),
    home: s(raw?.home),
    documents: s(raw?.documents) || undefined,
    win: {
      entries: arr<any>(raw?.entries).map((e) => ({ key: s(e.key), hive: e.hive === 'HKCU' ? 'HKCU' : 'HKLM', wow: !!e.wow, name: s(e.name).trim(), version: s(e.version).trim(), publisher: s(e.publisher).trim(), location: s(e.location).trim().replace(/^"|"$/g, ''), icon: s(e.icon), uninstallCmd: s(e.uncmd), system: n(e.system), msi: n(e.msi), parent: s(e.parent), release: s(e.release), size: n(e.size) })),
      appx: arr<any>(raw?.appx).map((a) => ({ name: s(a.name), family: s(a.family), version: s(a.version), store: !!a.store, system: !!a.system, nonRemovable: !!a.nonRemovable })),
      services: arr<any>(raw?.services).map((v) => ({ name: s(v.name), display: s(v.display), path: s(v.path), kernel: !!v.kernel })),
      winget,
    },
  };
}

/**
 * Reads `winget list`: Name, Id, Version, then Available and Source when any row has them. The titles are
 * translated on non-English Windows, so columns are found from where each title starts above the row of
 * dashes. Long names and ids are cut short with "…": `exported` (ids from `winget export`) completes an id.
 */
export function parseWingetList(out: string, exported: string[] = []): WingetRow[] {
  const lines = out.split(/\r?\n/).map((l) => l.split('\r').pop() ?? '');
  const rows: WingetRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    if (!/^-{10,}\s*$/.test(lines[i])) continue;
    const head = lines[i - 1].replace(/^[\s\-\\|/]*(?=\S)/, (m) => ' '.repeat(m.length));
    const hc = cells(head);
    const starts = hc.filter((c, k, all) => /\S/.test(c.ch) && (k === 0 || /\s/.test(all[k - 1].ch))).map((c) => c.col);
    if (starts.length < 3) continue;
    const body: string[][] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const row = lines[j];
      if (!row.trim()) break;
      if (/^-{10,}\s*$/.test(lines[j + 1] ?? '')) break;
      const rc = cells(row);
      body.push(starts.map((s, k) => rc.filter((c) => c.col >= s && (k + 1 >= starts.length || c.col < starts[k + 1])).map((c) => c.ch).join('').trim()));
    }
    // Four columns: the last is Source when it only ever says winget or msstore, else Available.
    const lastIsSource = starts.length === 4 && body.every((b) => !b[3] || /^(winget|msstore)$/i.test(b[3]));
    for (const b of body) {
      let id = b[1];
      if (!id) continue;
      if (id.endsWith('…')) {
        const stem = id.slice(0, -1);
        const full = exported.filter((x) => x.startsWith(stem));
        if (full.length === 1) id = full[0];
      }
      rows.push({ name: b[0], id, version: b[2] ?? '', available: starts.length >= 5 ? b[3] : starts.length === 4 && !lastIsSource ? b[3] : '', source: starts.length >= 5 ? b[4] : lastIsSource ? b[3] : '' });
    }
  }
  return rows;
}

/** Ids from a `winget export` file. */
export function exportedIds(exported: any): string[] {
  return arr<any>(exported?.Sources).flatMap((s) => arr<any>(s?.Packages)).map((p) => String(p?.PackageIdentifier ?? '')).filter(Boolean);
}

/** The winget row that is this uninstall entry: by its ARP id (the key's name), else by name and version. */
export function wingetRowFor(e: { key: string; name: string; version: string }, rows: WingetRow[]): WingetRow | undefined {
  const arpId = rows.find((r) => /^ARP\\/i.test(r.id) && r.id.split('\\').pop()?.toLowerCase() === e.key.toLowerCase());
  if (arpId) return arpId;
  const named = rows.filter((r) => !/^(ARP|MSIX)\\/i.test(r.id) && (r.name === e.name || (r.name.endsWith('…') && e.name.startsWith(r.name.slice(0, -1)))));
  if (named.length <= 1) return named[0];
  return named.find((r) => r.version === e.version || (r.version.endsWith('…') && e.version.startsWith(r.version.slice(0, -1)))) ?? named[0];
}

// ---------------------------------------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------------------------------------

export interface InstallSource {
  manager: PackageManager;
  /** The package: a winget or Store id, a cask ("cask:name"), a package or Flatpak id. */
  pkg: string;
  /** winget's own id for this copy (exact), or MendKit's table matched by name. */
  how: 'exact' | 'table' | 'package';
  /** Newer version the source offers, when it said so. */
  available?: string;
}

export interface Program {
  /** Stable within one computer's report. */
  id: string;
  name: string;
  version: string;
  publisher: string;
  verdict: Verdict;
  /** Which rule decided: a kind id, licence, store, installer, portable, unknown. */
  kind: string;
  why: string;
  before?: string;
  after?: string;
  install?: InstallSource;
  /** The app in definitions/apps.json. */
  app?: string;
  /** Settings rules that apply. */
  rules: string[];
  license?: string;
  /** Between systems: what replaces it on the new system. */
  replacement?: { name: string; text: string; app?: string };
  location?: string;
  sizeBytes?: number;
  /** Windows uninstall entry, for copying across. */
  entry?: { key: string; hive: string; wow: boolean };
  technical: string;
}

const re = (s: string) => new RegExp(s, 'i');
const norm = (p: string) => p.replace(/[\\/]+$/, '').toLowerCase();

/** The install folder of an entry: InstallLocation, or the folder of its icon or uninstaller when that is a program folder. */
export function installFolder(e: Pick<WinEntry, 'location' | 'icon' | 'uninstallCmd'>): string {
  if (e.location && /^[a-z]:\\/i.test(e.location)) return e.location.replace(/[\\/]+$/, '');
  for (const raw of [e.icon, e.uninstallCmd]) {
    const m = /^"?([a-z]:\\[^"]+?\.exe)/i.exec(String(raw ?? '').trim());
    if (m && !/\\(windows|system32|syswow64)\\|\\installer\\|\\package cache\\|\\temp\\/i.test(m[1])) return path.win32.dirname(m[1]);
  }
  return '';
}

function kindOf(name: string, publisher: string, kinds: ProgramKind[], on: Platform): ProgramKind | undefined {
  return kinds.find((k) => (!k.on || k.on.includes(on)) && k.names.some((n) => re(n).test(name)) || (k.publishers ?? []).some((p) => publisher && re(p).test(publisher)));
}

function remoteOf(name: string, remote: RemoteToolDef[]): RemoteToolDef | undefined {
  const low = name.toLowerCase();
  return remote.find((t) => !t.builtin && t.match.some((m) => low.includes(m)));
}

export function tableByWinget(id: string, apps: AppDef[]): AppDef | undefined {
  const low = id.toLowerCase();
  return apps.find((a) => [a.winget, ...(a.wingetAlso ?? [])].some((w) => w && (low === w.toLowerCase() || low.startsWith(w.toLowerCase() + '.')))) ?? apps.find((a) => a.msstore && a.msstore.toLowerCase() === low);
}

export function tableByName(name: string, apps: AppDef[]): AppDef | undefined {
  return apps.find((a) => (a.arp ?? []).some((r) => re(r).test(name)));
}

/** Settings rules whose Windows, Mac or Linux detection names this program. */
export function rulesFor(p: { name: string; app?: string; platform: Platform; appx?: string; bundlePath?: string; pkg?: string }, rules: SettingsRule[]): string[] {
  return rules
    .filter((r) => {
      if (r.app && p.app && r.app === p.app) return true;
      const d = r.detect[p.platform] as any;
      if (!d) return false;
      if (p.platform === 'win32') return (d.arp ?? []).some((x: string) => re(x).test(p.name)) || (!!d.appx && d.appx === p.appx);
      if (p.platform === 'darwin') return (d.apps ?? []).some((a: string) => p.bundlePath?.endsWith(`/${a}`));
      return (d.bins ?? []).includes(p.pkg) || d.flatpak === p.pkg || d.snap === p.pkg;
    })
    .map((r) => r.id);
}

const DEFAULT_TEXT = {
  reinstallBefore: 'Nothing to do on the old computer.',
  manualAfter: 'Install it on the new computer from the maker\'s website or the original disc.',
  copyWhy: 'There is no installer source for it, and it does not run a service or a driver, so Technician mode can copy it across and test that it starts.',
};

/** Where a cross-system move would get this app, for the new system. */
export function sourceOn(app: AppDef, target: Platform, manager: PackageManager | null): InstallSource | undefined {
  if (target === 'win32') return app.winget ? { manager: 'winget', pkg: app.winget, how: 'table' } : app.msstore ? { manager: 'winget', pkg: app.msstore, how: 'table' } : undefined;
  if (target === 'darwin') return app.brew ? { manager: 'brew', pkg: app.brew, how: 'table' } : undefined;
  if (manager && manager !== 'flatpak' && app[manager]) return { manager, pkg: app[manager]!, how: 'table' };
  return app.flatpak ? { manager: 'flatpak', pkg: app.flatpak, how: 'table' } : undefined;
}

const SYS: Record<Platform, string> = { win32: 'Windows', darwin: 'a Mac', linux: 'Linux' };
const HOW: Record<string, string> = { winget: 'winget', brew: 'Homebrew', apt: 'apt', dnf: 'dnf', pacman: 'pacman', zypper: 'zypper', flatpak: 'Flatpak' };

/** The replacement for a program with no version for the new system, from the equivalents list. */
export function replacementFor(name: string, from: Platform, target: Platform, eq: EquivalentDef[]): { name: string; text: string; app?: string } | undefined {
  const p = name.toLowerCase();
  for (const e of eq) {
    if (!(e.on ?? ['win32']).includes(from)) continue;
    if (!e.match.some((m) => new RegExp(`(^|[^a-z0-9])${m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^a-z0-9])`).test(p))) continue;
    const text = target === 'linux' ? e.linux : target === 'darwin' ? e.mac : e.windows;
    const app = target === 'linux' ? e.app : target === 'darwin' ? e.macApp : e.windowsApp;
    if (text) return { name: e.name, text, app };
  }
  return undefined;
}

/**
 * Applies the cross-system part of a verdict: the same app for the new system if MendKit's table has it, else
 * the replacement from the equivalents list (installed when ticked, if it has an app), else manual.
 */
function forTarget(p: Program, from: Platform, target: Platform, data: ProgramData, manager: PackageManager | null): Program {
  if (target === from || p.verdict === 'skip') return p;
  if (p.verdict === 'manual' && p.kind !== 'unknown' && p.kind !== 'store' && p.kind !== 'msi' && p.kind !== 'service') return { ...p, after: p.after };
  const app = p.app ? data.apps.find((a) => a.id === p.app) : undefined;
  const src = app ? sourceOn(app, target, manager) : undefined;
  if (app && src) return { ...p, verdict: 'reinstall', install: src, why: `${app.name} has a version for ${SYS[target]}: it installs from ${HOW[src.manager] ?? src.manager}.`, technical: `${p.technical}; on ${SYS[target]}: ${src.manager} ${src.pkg}` };
  const rep = replacementFor(p.name, from, target, data.equivalents);
  if (rep) {
    const rapp = rep.app ? data.apps.find((a) => a.id === rep.app) : undefined;
    const rsrc = rapp ? sourceOn(rapp, target, manager) : undefined;
    if (rapp && rsrc) return { ...p, verdict: 'reinstall', install: rsrc, app: rapp.id, replacement: rep, why: `${p.name} does not run on ${SYS[target]}. ${rep.text}. Tick it to install ${rapp.name}.`, technical: `${p.technical}; replacement ${rsrc.manager} ${rsrc.pkg}` };
    return { ...p, verdict: 'manual', replacement: rep, why: `${p.name} does not run on ${SYS[target]}. ${rep.text}.`, after: rep.text.endsWith('.') ? rep.text : `${rep.text}.` };
  }
  return { ...p, verdict: 'manual', install: undefined, why: `MendKit knows no version of ${p.name} for ${SYS[target]} and no replacement. Look for one on the maker's website.` };
}

export interface ClassifyOptions {
  /** The system the new computer runs. Default: the same as this one. */
  target?: Platform;
  /** The new computer's package manager, for Linux targets (installs fall back to Flatpak). */
  targetManager?: PackageManager | null;
}

/** Verdicts for a Windows computer's programs and Store apps. */
export function classifyWindows(inv: Inventory, data: ProgramData, o: ClassifyOptions = {}): Program[] {
  const w = inv.win!;
  const target = o.target ?? 'win32';
  const out: Program[] = [];
  const seen = new Set<string>();
  const services = w.services ?? [];
  const sorted = [...w.entries].sort((a, b) => Number(a.wow) - Number(b.wow) || (a.hive === 'HKLM' ? -1 : 1) - (b.hive === 'HKLM' ? -1 : 1));
  for (const e of sorted) {
    // Windows hides these from Apps and features too: parts of other programs and installed updates.
    if (!e.name || e.system === 1 || e.parent || /^(Update|Hotfix|Security Update)/i.test(e.release) || /^(Security Update|Update|Hotfix) for |\(KB\d{6,}\)/i.test(e.name)) continue;
    const dedupe = `${e.name}|${e.version}`.toLowerCase();
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const loc = installFolder(e);
    const base: Omit<Program, 'verdict' | 'kind' | 'why'> = {
      id: `win:${e.hive}${e.wow ? '32' : ''}:${e.key}`,
      name: e.name,
      version: e.version,
      publisher: e.publisher,
      rules: [],
      location: loc || undefined,
      sizeBytes: e.size > 0 ? e.size * 1024 : undefined,
      entry: { key: e.key, hive: e.hive, wow: e.wow },
      technical: `Apps and features entry ${e.hive}${e.wow ? ' (32-bit)' : ''}\\${e.key}${loc ? `; folder ${loc}` : ''}${e.msi ? '; Windows Installer' : ''}`,
    };
    const row = w.winget ? wingetRowFor(e, w.winget) : undefined;
    const exact = row && /^(winget|msstore)$/i.test(row.source) && !/^(ARP|MSIX)\\/i.test(row.id) && !row.id.endsWith('…') ? row : undefined;
    const app = (exact ? tableByWinget(exact.id, data.apps) : undefined) ?? tableByName(e.name, data.apps);
    base.app = app?.id;
    base.rules = rulesFor({ name: e.name, app: app?.id, platform: 'win32' }, data.rules);
    if (exact) base.technical += `; winget id ${exact.id}${exact.source ? ` (${exact.source})` : ''}`;
    out.push(forTarget(decideWindows(e, base, exact, app, loc, services, data), 'win32', target, data, o.targetManager ?? null));
  }
  const usedStore = new Set<string>();
  for (const a of w.appx ?? []) {
    if (a.system || a.nonRemovable) continue;
    // winget lists a Store app it matched under its Store id (source msstore), and one it did not as MSIX\<package>.
    const unmatched = w.winget?.some((r) => /^MSIX\\/i.test(r.id) && r.id.slice(5).toLowerCase().startsWith(a.name.toLowerCase() + '_'));
    const key = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '');
    const pkgKey = key(a.name.split('.').slice(1).join('') || a.name);
    const row = unmatched ? undefined : w.winget?.find((r) => /^msstore$/i.test(r.source) && !usedStore.has(r.id) && key(r.name).length >= 3 && (pkgKey.includes(key(r.name)) || key(r.name).includes(pkgKey)));
    if (row) usedStore.add(row.id);
    const app = (row ? tableByWinget(row.id, data.apps) : undefined) ?? data.apps.find((x) => x.msstore && row?.id === x.msstore);
    const rules = rulesFor({ name: a.name, app: app?.id, platform: 'win32', appx: a.name }, data.rules);
    const inbox = /^Microsoft\.(Windows|MicrosoftStickyNotes|MicrosoftEdge|ScreenSketch|Paint|WindowsTerminal|WindowsNotepad|Photos|ZuneMusic|ZuneVideo|GetHelp|Getstarted|People|BingWeather|BingNews|MicrosoftSolitaireCollection|Todos|PowerAutomateDesktop|OutlookForWindows|MicrosoftOfficeHub|WindowsCalculator|WindowsCamera|WindowsAlarms|WindowsSoundRecorder|WindowsFeedbackHub|WindowsMaps|YourPhone|GamingApp|Xbox|StorePurchaseApp|DesktopAppInstaller|SecHealthUI|WebMediaExtensions|HEIFImageExtension|VP9VideoExtensions|WebpImageExtension|RawImageExtension|HEVCVideoExtension|AV1VideoExtension|MPEG2VideoExtension|Ink|LanguageExperiencePack|MicrosoftTeams|Copilot|Clipchamp|BingSearch|ApplicationCompatibilityEnhancements|OneDriveSync|Edge|WidgetsPlatformRuntime|Winget|Services|Messaging|549981C3F5F10|OneConnect|Wallet|Print3D|3DBuilder|MixedReality|Microsoft3DViewer|MSPaint|SkypeApp|Office\.OneNote)/i.test(a.name) || /^(MicrosoftWindows|windows|Windows)\./.test(a.name) || /^MSTeams$/i.test(a.name) || /^Clipchamp\./i.test(a.name);
    const base = { id: `appx:${a.family}`, name: storeTitle(a.name), version: a.version, publisher: '', rules, app: app?.id, technical: `Store package ${a.family}${row ? `; Store id ${row.id}` : ''}` };
    let p: Program;
    if (inbox) p = { ...base, verdict: 'skip', kind: 'windows-part', why: 'Comes with Windows, so it is already on the new computer.' + (rules.length ? ' Its settings move separately.' : '') };
    else if (!a.store) p = { ...base, verdict: 'manual', kind: 'store', why: 'An app installed from outside the Microsoft Store (a company app or a developer copy). It needs its own installer.', after: DEFAULT_TEXT.manualAfter };
    else if (row) p = { ...base, verdict: 'reinstall', kind: 'store', install: { manager: 'winget', pkg: row.id, how: 'exact' }, why: 'A Microsoft Store app: it installs again from the Store through winget.', before: DEFAULT_TEXT.reinstallBefore, after: app?.after ?? 'Open it once and sign in if it asks.' };
    else p = { ...base, verdict: 'manual', kind: 'store', why: 'A Microsoft Store app that winget could not name, so it is reinstalled from the Store by hand.', after: `Open the Microsoft Store, sign in with the same Microsoft account, open Library and click Get beside ${storeTitle(a.name)}.` };
    out.push(forTarget(p, 'win32', target, data, o.targetManager ?? null));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** A readable title for a Store package name: "SpotifyAB.SpotifyMusic" becomes "Spotify Music". */
export function storeTitle(name: string): string {
  const parts = name.split('.');
  const words = (s: string) => s.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^Microsoft /, '');
  const last = parts.pop() ?? name;
  // Microsoft.MicrosoftEdge.Stable, Microsoft.Winget.Source: the last part only says which edition.
  if (parts.length > 1 && /^(Stable|Beta|Dev|Canary|Preview|Source|Insider)$/i.test(last)) return `${words(parts[parts.length - 1])} (${last})`;
  return words(last);
}

function decideWindows(e: WinEntry, base: Omit<Program, 'verdict' | 'kind' | 'why'>, exact: WingetRow | undefined, app: AppDef | undefined, loc: string, services: ServiceEntry[], data: ProgramData): Program {
  const kind = kindOf(e.name, e.publisher, data.kinds, 'win32');
  if (kind?.verdict === 'skip') return { ...base, verdict: 'skip', kind: kind.id, why: kind.why };
  if (kind) return { ...base, verdict: 'manual', kind: kind.id, why: kind.why, before: kind.before, after: kind.after };
  const remote = remoteOf(e.name, data.remote);
  if (remote) return { ...base, verdict: 'manual', kind: 'remote', why: `${remote.name} is a remote-control program, often left behind by fake support callers, so it is never moved. Install it fresh only if the customer uses it.`, before: 'Ask the customer whether they use it, and who set it up.', after: 'If they use it, install it from the maker\'s website and sign in again.' };
  const lic = matchLicense(e.name, data.licenses);
  if (lic) return { ...base, license: lic.id, verdict: 'manual', kind: 'licence', why: `${lic.name} is licensed to the old computer, so it must be signed out or deactivated there before it works on the new one.`, before: lic.before.join(' '), after: lic.after.join(' ') };
  const inside = (p: string) => !!loc && norm(p.replace(/^"/, '')).startsWith(norm(loc) + '\\');
  const drivers = services.filter((s) => s.kernel && inside(s.path));
  if (drivers.length) return { ...base, verdict: 'manual', kind: 'driver', why: `It installs a driver (${drivers[0].display || drivers[0].name}), which must be installed fresh with the program's own installer.`, after: DEFAULT_TEXT.manualAfter };
  if (exact) return { ...base, verdict: 'reinstall', kind: 'installer', install: { manager: 'winget', pkg: exact.id, how: 'exact', available: exact.available || undefined }, why: `winget recognises this copy (${exact.id}) and installs it again${exact.available ? `, at the newer version ${exact.available}` : ''}.`, before: app?.before ?? DEFAULT_TEXT.reinstallBefore, after: app?.after };
  if (app && (app.winget || app.msstore)) return { ...base, verdict: 'reinstall', kind: 'installer', install: { manager: 'winget', pkg: app.winget ?? app.msstore!, how: 'table' }, why: `winget did not recognise this copy, but ${app.name} installs from winget (${app.winget ?? app.msstore}) by its name.`, before: app.before ?? DEFAULT_TEXT.reinstallBefore, after: app.after };
  const svc = services.filter((s) => !s.kernel && inside(s.path));
  if (svc.length) return { ...base, verdict: 'manual', kind: 'service', why: `It runs as a Windows service (${svc[0].display || svc[0].name}), which MendKit does not move, and there is no installer source for it.`, before: 'Find its installer or download link, and its licence key if it has one.', after: DEFAULT_TEXT.manualAfter };
  if (e.msi) return { ...base, verdict: 'manual', kind: 'msi', why: 'It was installed with Windows Installer, which keeps records MendKit cannot move safely, and there is no installer source for it.', before: 'Find its installer (an .msi or setup file) or download link, and its licence key if it has one.', after: DEFAULT_TEXT.manualAfter };
  if (!loc) return { ...base, verdict: 'manual', kind: 'unknown', why: 'There is no installer source for it, and Windows does not say where it is installed, so it cannot be copied.', before: 'Find its installer or download link.', after: DEFAULT_TEXT.manualAfter };
  if (/^[a-z]:\\windows(\\|$)/i.test(loc) || /\\(common files|microsoft shared)(\\|$)/i.test(loc)) return { ...base, verdict: 'manual', kind: 'unknown', why: 'It lives in a folder Windows or other programs share, so it cannot be copied on its own.', after: DEFAULT_TEXT.manualAfter };
  return { ...base, verdict: 'copy', kind: 'portable', why: DEFAULT_TEXT.copyWhy, before: 'Close it on the old computer before the move.', after: 'Start it once on the new computer and check it works. Its startup entries are switched off at first: turn them back on in Startup items if they are wanted.' };
}

/** Verdicts for a Mac's apps. */
export function classifyMac(inv: Inventory, data: ProgramData, o: ClassifyOptions = {}): Program[] {
  const m = inv.mac!;
  const target = o.target ?? 'darwin';
  const casks = new Map(m.casks.map((c) => [c.name, c.version]));
  const out: Program[] = [];
  for (const a of m.apps) {
    const file = path.posix.basename(a.path);
    const app = data.apps.find((x) => x.macApp === file);
    const base = { id: `mac:${a.path}`, name: a.name, version: a.version, publisher: '', rules: rulesFor({ name: a.name, app: app?.id, platform: 'darwin', bundlePath: a.path }, data.rules), app: app?.id, location: a.path, technical: `${a.path}${a.bundle ? `; ${a.bundle}` : ''}` };
    const cask = app?.brew?.startsWith('cask:') && casks.has(app.brew.slice(5)) ? app.brew : undefined;
    let p: Program;
    const kind = kindOf(a.name, '', data.kinds, 'darwin');
    const lic = matchLicense(a.name, data.licenses);
    if (/^com\.apple\./.test(a.bundle) && !a.store && macBuiltIn(a.path, a.bundle)) p = { ...base, verdict: 'skip', kind: 'mac-part', why: 'Comes with macOS, so it is already on the new Mac.' };
    else if (/^com\.apple\./.test(a.bundle) && !a.store) p = { ...base, verdict: 'manual', kind: 'store', why: 'An Apple app that macOS does not include: it installs again from the App Store, or from Apple\'s developer site for Xcode.', after: /xcode/i.test(a.bundle) ? 'Install Xcode from the App Store or developer.apple.com, signed in with the same Apple Account.' : 'Open the App Store, sign in with the same Apple Account, and download it from your purchases.' };
    else if (kind?.verdict === 'skip') p = { ...base, verdict: 'skip', kind: kind.id, why: kind.why };
    else if (kind) p = { ...base, verdict: 'manual', kind: kind.id, why: kind.why, before: kind.before, after: kind.after };
    else if (lic) p = { ...base, license: lic.id, verdict: 'manual', kind: 'licence', why: `${lic.name} is licensed to the old Mac, so it must be signed out or deactivated there first.`, before: lic.before.join(' '), after: lic.after.join(' ') };
    else if (a.extension) p = { ...base, verdict: 'manual', kind: 'driver', why: 'It carries a system extension, which macOS only accepts from the app\'s own installer and the owner\'s approval.', after: 'Install it from the maker\'s website and approve its extension in System Settings, Privacy & Security.' };
    else if (cask) p = { ...base, verdict: 'reinstall', kind: 'installer', install: { manager: 'brew', pkg: cask, how: 'exact' }, why: `Homebrew installed it (${cask.slice(5)}), and installs it again.`, before: app?.before ?? DEFAULT_TEXT.reinstallBefore, after: app?.after };
    else if (a.store) p = { ...base, verdict: 'manual', kind: 'store', why: 'An App Store app: it installs again from the App Store with the same Apple Account.', after: 'Open the App Store, sign in with the same Apple Account, click your name at the bottom left and click the download button beside it.' };
    else if (app?.brew) p = { ...base, verdict: 'reinstall', kind: 'installer', install: { manager: 'brew', pkg: app.brew, how: 'table' }, why: `${app.name} installs from Homebrew (${app.brew.replace(/^cask:/, '')}).`, before: app.before ?? DEFAULT_TEXT.reinstallBefore, after: app.after };
    else p = { ...base, verdict: 'manual', kind: 'unknown', why: 'There is no installer source for it that MendKit knows.', after: 'Download it from the maker\'s website, or drag it from the old Mac\'s Applications folder: most Mac apps run when copied.' };
    out.push(forTarget(p, 'darwin', target, data, o.targetManager ?? null));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

/** Programs whose .deb or .rpm comes from the maker's own software source, not the distribution's: a new
 *  computer does not have that source, so the package name alone would not install. Arch's own repositories carry
 *  several of these, so pacman is not included. */
export const VENDOR_PACKAGES: { re: RegExp; app?: string; maker: string }[] = [
  { re: /^google-chrome-(stable|beta|unstable)$/, app: 'chrome', maker: 'Google' },
  { re: /^microsoft-edge-(stable|beta|dev)$/, app: 'edge', maker: 'Microsoft' },
  { re: /^brave-browser(-beta|-nightly)?$/, app: 'brave', maker: 'Brave' },
  { re: /^code(-insiders)?$/, app: 'vscode', maker: 'Microsoft' },
  { re: /^signal-desktop(-beta)?$/, app: 'signal', maker: 'Signal' },
  { re: /^slack-desktop$/, app: 'slack', maker: 'Slack' },
  { re: /^discord$/, app: 'discord', maker: 'Discord' },
  { re: /^zoom$/, app: 'zoom', maker: 'Zoom' },
  { re: /^spotify-client$/, app: 'spotify', maker: 'Spotify' },
  { re: /^vivaldi-(stable|snapshot)$/, app: 'vivaldi', maker: 'Vivaldi' },
  { re: /^opera-(stable|beta|developer)$/, app: 'opera', maker: 'Opera' },
  { re: /^sublime-text$/, app: 'sublime', maker: 'Sublime HQ' },
  { re: /^onlyoffice-desktopeditors$/, app: 'onlyoffice', maker: 'ONLYOFFICE' },
  { re: /^rustdesk$/, app: 'rustdesk', maker: 'RustDesk' },
  { re: /^teamviewer$/, maker: 'TeamViewer' },
  { re: /^anydesk$/, maker: 'AnyDesk' },
  { re: /^1password$/, maker: '1Password' },
  { re: /^skypeforlinux$/, maker: 'Microsoft' },
];

/** Apple's own apps that come with macOS: everything in /System, and Safari (kept in /Applications). Xcode, Pages,
 *  GarageBand and the like come from the App Store or Apple's developer site instead. */
export function macBuiltIn(appPath: string, bundle: string): boolean {
  return appPath.startsWith('/System/') || bundle === 'com.apple.Safari';
}

/** Verdicts for a Linux computer's desktop programs. */
export function classifyLinux(inv: Inventory, data: ProgramData, o: ClassifyOptions = {}): Program[] {
  const l = inv.linux!;
  const target = o.target ?? 'linux';
  const out: Program[] = [];
  for (let p of l.packages) {
    // Snaps are known by MendKit's app id or name (spotify, vlc); packages by their name for that manager, and the
    // parts of a suite (libreoffice-calc, libreoffice-writer) by the suite's package, listed once.
    const named = (a: AppDef) => (a as any)[p.via] as string | undefined;
    const vendor = ['apt', 'dnf', 'zypper'].includes(p.via) ? VENDOR_PACKAGES.find((v) => v.re.test(p.name)) : undefined;
    const app = (vendor?.app ? data.apps.find((a) => a.id === vendor.app) : undefined) ?? data.apps.find((a) => (p.via === 'flatpak' ? a.flatpak === p.name : p.via === 'snap' ? a.id === p.name || a.name.toLowerCase() === p.name : named(a) === p.name || (!!named(a) && p.name.startsWith(`${named(a)}-`))));
    if (app && !vendor && p.via !== 'flatpak' && p.via !== 'snap' && named(app) !== p.name) {
      if (out.some((o) => o.app === app.id)) continue;
      p = { ...p, name: named(app)!, title: app.name };
    }
    const base = { id: `linux:${p.via}:${p.name}`, name: p.title || p.name, version: p.version, publisher: '', rules: rulesFor({ name: p.name, app: app?.id, platform: 'linux', pkg: p.name }, data.rules), app: app?.id, technical: `${p.via} ${p.name}` };
    const kind = kindOf(p.title || p.name, '', data.kinds, 'linux');
    let v: Program;
    if (kind?.verdict === 'skip') v = { ...base, verdict: 'skip', kind: kind.id, why: kind.why };
    else if (kind) v = { ...base, verdict: 'manual', kind: kind.id, why: kind.why, before: kind.before, after: kind.after };
    else if (vendor && app?.flatpak) v = { ...base, verdict: 'reinstall', kind: 'installer', install: { manager: 'flatpak', pkg: app.flatpak, how: 'table' }, why: `Installed from ${vendor.maker}'s own software source, which a new computer does not have, so MendKit installs the Flathub version (${app.flatpak}).`, before: app.before ?? DEFAULT_TEXT.reinstallBefore, after: app.after };
    else if (vendor) v = { ...base, verdict: 'manual', kind: 'vendor', why: `Installed from ${vendor.maker}'s own software source, which a new computer does not have.`, after: `Download it from ${vendor.maker}'s website: its package adds that source, so later updates come with the system's.` };
    else if (p.via === 'snap') v = { ...base, verdict: 'reinstall', kind: 'installer', install: app?.flatpak ? { manager: 'flatpak', pkg: app.flatpak, how: 'table' } : undefined, why: app?.flatpak ? `A Snap: MendKit installs the Flatpak of ${app.name} instead (${app.flatpak}).` : 'A Snap.', after: app?.flatpak ? app.after : `Install it on the new computer with: sudo snap install ${p.name}` };
    else v = { ...base, verdict: 'reinstall', kind: 'installer', install: { manager: p.via as PackageManager, pkg: p.name, how: 'package' }, why: p.via === 'flatpak' ? `Installed from Flathub (${p.name}); it installs again from there.` : `Installed with ${p.via} (${p.name}); it installs again from the distribution's software.`, before: app?.before ?? DEFAULT_TEXT.reinstallBefore, after: app?.after };
    if (v.verdict === 'reinstall' && !v.install) v = { ...v, verdict: 'manual' };
    // A different distribution: the package name may differ; MendKit's table knows the common ones.
    if (target === 'linux' && v.install && v.install.manager !== 'flatpak' && o.targetManager && o.targetManager !== v.install.manager) {
      const src = app ? sourceOn(app, 'linux', o.targetManager) : undefined;
      v = src ? { ...v, install: src, why: `${v.why} On the new distribution it installs with ${HOW[src.manager]} (${src.pkg}).` } : { ...v, verdict: 'manual', install: undefined, why: `Installed with ${p.via} here; MendKit does not know its name on the new distribution. Search for it in the new computer's software centre.` };
    }
    out.push(forTarget(v, 'linux', target, data, o.targetManager ?? null));
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export function classify(inv: Inventory, data: ProgramData, o: ClassifyOptions = {}): Program[] {
  return inv.platform === 'win32' ? classifyWindows(inv, data, o) : inv.platform === 'darwin' ? classifyMac(inv, data, o) : classifyLinux(inv, data, o);
}

// ---------------------------------------------------------------------------------------------------------
// The report section
// ---------------------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------------------
// Reading this computer
// ---------------------------------------------------------------------------------------------------------

const run = (cmd: string, args: string[], timeout = 120000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') })));

export async function psJson(script: string, timeout = 180000): Promise<any> {
  const encoded = Buffer.from(`$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;${script}`, 'utf16le').toString('base64');
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], timeout);
  try {
    return JSON.parse(r.out);
  } catch {
    return null;
  }
}

/** `winget list` and `winget export`, read together so cut-short ids can be completed. Null when winget is missing. */
export async function readWinget(tempDir: string): Promise<WingetRow[] | null> {
  const file = path.join(tempDir, `mendkit-programs-${Date.now()}.json`);
  const exp = await run('winget.exe', ['export', '-o', file, '--include-versions', '--accept-source-agreements', '--disable-interactivity'], 240000);
  let ids: string[] = [];
  try {
    ids = exportedIds(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    /* winget missing or export failed: list alone */
  } finally {
    fs.rmSync(file, { force: true });
  }
  const list = await run('winget.exe', ['list', '--accept-source-agreements', '--disable-interactivity'], 240000);
  if (!list.out.trim() && !exp.ok) return null;
  return parseWingetList(list.out, ids);
}

export async function readWindowsInventory(tempDir = os.tmpdir()): Promise<Inventory> {
  const [raw, winget] = await Promise.all([psJson(WIN_INVENTORY_SCRIPT, 240000), readWinget(tempDir)]);
  if (!raw) throw new Error('Windows did not list its installed programs. Restart MendKit and try again.');
  return winInventoryFrom(raw, winget);
}

/** A Mac's apps in /Applications and ~/Applications, with Homebrew's casks and formulae. */
export async function readMacInventory(): Promise<Inventory> {
  const apps: MacApp[] = [];
  for (const dir of ['/Applications', '/Applications/Utilities', path.join(os.homedir(), 'Applications')]) {
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir).filter((n) => n.endsWith('.app'));
    } catch {
      continue;
    }
    for (const n of names) {
      const p = path.join(dir, n);
      const plist = path.join(p, 'Contents', 'Info.plist');
      const get = async (k: string) => (await run('plutil', ['-extract', k, 'raw', '-o', '-', plist], 10000)).out.trim();
      const [bundle, version] = await Promise.all([get('CFBundleIdentifier'), get('CFBundleShortVersionString')]);
      const ext = ['Contents/Library/SystemExtensions', 'Contents/Library/Extensions'].some((x) => fs.existsSync(path.join(p, x)));
      apps.push({ name: n.replace(/\.app$/, ''), path: p, bundle, version, store: fs.existsSync(path.join(p, 'Contents', '_MASReceipt')), extension: ext });
    }
  }
  const brewList = async (kind: string) =>
    (await run('brew', ['list', kind, '--versions'], 60000)).out
      .split('\n')
      .map((l) => l.trim().split(/\s+/))
      .filter((x) => x[0])
      .map((x) => ({ name: x[0], version: x.slice(1).join(' ') }));
  return { platform: 'darwin', computer: os.hostname(), user: os.userInfo().username, home: os.homedir(), mac: { apps, casks: await brewList('--cask'), formulae: await brewList('--formula') } };
}

/** Desktop programs on Linux: what the applications menu shows, with the package each comes from, plus Flatpaks and Snaps. */
export async function readLinuxInventory(manager: PackageManager | null): Promise<Inventory> {
  const packages: LinuxPkg[] = [];
  const desktop = '/usr/share/applications';
  let files: string[] = [];
  try {
    files = fs.readdirSync(desktop).filter((f) => f.endsWith('.desktop')).map((f) => path.join(desktop, f));
  } catch {
    /* none */
  }
  const titles = new Map<string, string>();
  for (const f of files) {
    try {
      const t = fs.readFileSync(f, 'utf8');
      if (/^NoDisplay\s*=\s*true/m.test(t) || /^OnlyShowIn\s*=/m.test(t)) continue;
      titles.set(f, /^Name\s*=\s*(.+)$/m.exec(t)?.[1].trim() ?? path.basename(f, '.desktop'));
    } catch {
      /* unreadable */
    }
  }
  const owners = new Map<string, string>();
  const shown = [...titles.keys()];
  for (let i = 0; i < shown.length; i += 200) {
    const part = shown.slice(i, i + 200);
    if (manager === 'apt') {
      for (const l of (await run('dpkg', ['-S', ...part])).out.split('\n')) {
        const m = /^([^:,]+)(?:[:,][^:]*)?: (\/.+)$/.exec(l.trim());
        if (m) owners.set(m[2], m[1]);
      }
    } else if (manager === 'dnf' || manager === 'zypper') {
      const r = await run('rpm', ['-qf', '--qf', '%{NAME}\\n', ...part]);
      r.out.split('\n').forEach((n, k) => n.trim() && !/not owned/.test(n) && part[k] && owners.set(part[k], n.trim()));
    } else if (manager === 'pacman') {
      for (const l of (await run('pacman', ['-Qo', ...part])).out.split('\n')) {
        const m = /^(\/\S+) is owned by (\S+) /.exec(l.trim());
        if (m) owners.set(m[1], m[2]);
      }
    }
  }
  const versions = new Map<string, string>();
  if (manager === 'apt') for (const l of (await run('dpkg-query', ['-W', '-f', '${Package}\t${Version}\n'])).out.split('\n')) versions.set(l.split('\t')[0], l.split('\t')[1] ?? '');
  else if (manager === 'dnf' || manager === 'zypper') for (const l of (await run('rpm', ['-qa', '--qf', '%{NAME}\t%{VERSION}\n'])).out.split('\n')) versions.set(l.split('\t')[0], l.split('\t')[1] ?? '');
  else if (manager === 'pacman') for (const l of (await run('pacman', ['-Q'])).out.split('\n')) versions.set(l.split(' ')[0], l.split(' ')[1] ?? '');
  const seen = new Set<string>();
  for (const [f, title] of titles) {
    const pkg = owners.get(f);
    if (!pkg || seen.has(pkg) || !manager || manager === 'flatpak') continue;
    // The desktop itself (settings, file manager, terminal) is part of the system, not a program to move.
    if (/^(gnome-|kde-|plasma-|xfce4?-|mate-|cinnamon|nemo|nautilus|dolphin|konsole|thunar|lxqt|budgie|yelp|software-properties|update-manager|ubuntu-|mint|apport|xdg-|desktop-file|im-config|language-selector|gdm|lightdm|sddm|systemsettings|xorg|x11-|network-manager|nm-|bluez|cups|system-config|firewall-config|seahorse|evince|eog|totem|baobab|gedit|file-roller|gucharmap|simple-scan|cheese|deja-dup|timeshift|gparted|synaptic|gnome|yast)/.test(pkg)) continue;
    seen.add(pkg);
    packages.push({ name: pkg, title, version: versions.get(pkg) ?? '', via: manager as LinuxPkg['via'] });
  }
  const flat = await run('flatpak', ['list', '--app', '--columns=application,name,version']);
  if (flat.ok) for (const l of flat.out.split('\n')) {
    const [id, name, version] = l.split('\t');
    if (id?.trim()) packages.push({ name: id.trim(), title: name?.trim() ?? id, version: version?.trim() ?? '', via: 'flatpak' });
  }
  const snap = await run('snap', ['list']);
  if (snap.ok) for (const l of snap.out.split('\n').slice(1)) {
    const [name, version] = l.trim().split(/\s+/);
    if (name && !/^(core\d*|snapd|bare|gtk-common-themes|gnome-\d|kde-frameworks|mesa-|firmware-updater|snap-store|desktop-security-center|prompting-client|cups)/.test(name)) packages.push({ name, title: name, version: version ?? '', via: 'snap' });
  }
  return { platform: 'linux', computer: os.hostname(), user: os.userInfo().username, home: os.homedir(), linux: { manager, packages } };
}

// ---------------------------------------------------------------------------------------------------------
// The pre-move report hook
// ---------------------------------------------------------------------------------------------------------

export interface ProgramsContext {
  definitionsDir: string;
  userRulesFile?: string;
  manager: PackageManager | null;
  target?: Platform;
  targetManager?: PackageManager | null;
  technician?: boolean;
  tempDir?: string;
  /** Reads this computer; the tests put a stand-in here. */
  readInventory?: () => Promise<Inventory>;
}

let context: ProgramsContext = { definitionsDir: path.join(__dirname, '..', '..', 'definitions'), manager: null };

/** Set once by the main process (where the definitions and the user's rules are, the package manager), and per report (target system, mode). */
export function setProgramsContext(c: Partial<ProgramsContext>): void {
  context = { ...context, ...c };
}

export function readInventory(c: ProgramsContext = context): Promise<Inventory> {
  if (c.readInventory) return c.readInventory();
  if (process.platform === 'win32') return readWindowsInventory(c.tempDir);
  if (process.platform === 'darwin') return readMacInventory();
  return readLinuxInventory(c.manager);
}

/**
 * MERGE HOOK (agent/migrate-apps): the Programs section for the pre-move report. Section id "programs",
 * title "Programs". Reads this computer, so it runs on the old computer.
 */
export const programsSection: SectionProvider = async () => planReportSection(await liveProgramsPlan({ ...context, reg: process.platform === 'win32' ? windowsRegistryIO : null }));

// ---------------------------------------------------------------------------------------------------------
// What travels: one migration item per line of the Programs section
// ---------------------------------------------------------------------------------------------------------

/**
 * Program items are numbered slots, "prog-0" to "prog-599". The new computer names every item it has a place
 * for before the old one says what it sends (migrate.ts, the welcome), so the names cannot depend on what is
 * on the old computer. Each line of the Programs section that can be ticked is one slot with the same id: its
 * tick decides whether it goes, and its file results come back to it (movecore.ts). Slot 0 is the list
 * (programs.json): what each slot holds.
 */
export const PROGRAM_SLOTS = 600;
export const SLOT_ITEM = /^prog-(\d{1,3})$/;
export const slotItem = (n: number): string => `prog-${n}`;

export type SlotKind = 'list' | 'install' | 'settings' | 'registry' | 'data' | 'copy';

export interface RegGroup {
  locId: string;
  dumps: RegKeyDump[];
  truncated: boolean;
}

export interface PlanSlot {
  n: number;
  kind: SlotKind;
  /** The report line; its id is slotItem(n). */
  row: ReportItem;
  programId?: string;
  ruleId?: string;
  unit?: CollectUnit;
  reg?: RegGroup & { label: string; key: string };
  copy?: { part: string; spec: ItemSpec };
}

/** A copy-across check for one program, made by the caller (copyacross.ts) on the old computer. */
export interface CopyCheck {
  plan: unknown;
  folderBytes: number;
  folderFiles: number;
  refusals: string[];
  /** The program folder first, then its AppData and ProgramData folders. */
  items: { spec: ItemSpec; part: string }[];
}

export interface ProgramsPlan {
  made: string;
  from: { computer: string; platform: Platform; home: string; user: string; oldDrive: boolean };
  programs: Program[];
  rules: SettingsRule[];
  slots: PlanSlot[];
  /** Lines without a tick box: programs done by hand, what stays behind, notes. */
  notes: ReportItem[];
  copies: { programId: string; name: string; plan: unknown; items: { slot: number; part: string }[] }[];
}

export interface PlanInput {
  inv: Inventory;
  data: ProgramData;
  /** Where this computer's (or the old profile's) folders are; null when the settings files cannot be read here. */
  env: PathEnv | null;
  technician: boolean;
  /** Registry settings per rule, read already (secrets left out). */
  registry: Map<string, RegGroup[]>;
  copies?: Map<string, CopyCheck>;
  /** Copy from an old drive: the programs are judged for this computer. */
  oldDrive?: boolean;
  target?: Platform;
  targetManager?: PackageManager | null;
  /** The old account's home folder as the old computer knew it (old drive: C:\Users\<name>). */
  fromHome?: string;
  /** Why settings could not be read, for a note line. */
  envNote?: string;
}

const SYS_NAME: Record<Platform, string> = { win32: 'Windows', darwin: 'a Mac', linux: 'Linux' };
const compatWords = (r: SettingsRule) => (r.compat.rule === 'same-major' ? 'the same main version' : r.compat.rule === 'any' ? 'any version' : 'the same or a newer version');

/** The Programs part of a move: every line of the report, and the slot each tickable line travels in. */
export function buildProgramsPlan(o: PlanInput): ProgramsPlan {
  const { inv, data } = o;
  const from = inv.platform;
  const programs = classify(inv, data, { target: o.target, targetManager: o.targetManager });
  const slots: PlanSlot[] = [];
  const notes: ReportItem[] = [];
  const copies: ProgramsPlan['copies'] = [];
  let next = 1;
  const take = (k = 1): number[] | null => {
    if (next + k > PROGRAM_SLOTS) return null;
    const out = Array.from({ length: k }, (_, i) => next + i);
    next += k;
    return out;
  };
  const full = (id: string, name: string) => notes.push({ id: `full:${id}`, name, verdict: 'manual', selected: false, detail: 'There are too many program lines for one move. Move again for this one once the first move has finished.' });
  slots.push({ n: 0, kind: 'list', row: { id: slotItem(0), name: 'The program list and these choices', verdict: 'move', selected: true, detail: 'Needed on the new computer for every program line below: what to install, and where each program\'s settings go.', files: 1 } });
  const label = (p: Program) => (p.version && !p.name.includes(p.version) ? `${p.name} ${p.version}` : p.name);
  // Moving to another kind of computer: what replaces a program there, when it does not exist there.
  const hint = (p: Program): string => {
    if (o.oldDrive) return '';
    const app = p.app ? data.apps.find((a) => a.id === p.app) : undefined;
    const bits: string[] = [];
    for (const t of (['win32', 'darwin', 'linux'] as Platform[]).filter((x) => x !== from)) {
      if (app && sourceOn(app, t, null)) continue;
      const rep = replacementFor(p.name, from, t, data.equivalents);
      if (rep) bits.push(`on ${SYS_NAME[t]}, ${rep.name}`);
    }
    return bits.length ? ` Moving to another kind of computer: ${bits.join('; ')} instead.` : '';
  };
  const tech = (p: Program) => [p.technical, p.install ? `${p.install.manager} ${p.install.pkg}${p.install.how === 'table' ? ' (matched by name)' : ''}${p.install.available ? `, offers ${p.install.available}` : ''}` : ''].filter(Boolean).join('; ');
  const skipped: Program[] = [];
  for (const p of programs) {
    if (p.verdict === 'skip') {
      skipped.push(p);
      continue;
    }
    if (p.verdict === 'reinstall') {
      const n = take();
      if (!n) {
        full(p.id, label(p));
        continue;
      }
      slots.push({ n: n[0], kind: 'install', programId: p.id, row: { id: slotItem(n[0]), name: label(p), verdict: 'reinstall', selected: true, detail: `${p.why}${hint(p)}`, before: p.before, after: p.after, technical: tech(p), files: 1 } });
      continue;
    }
    if (p.verdict === 'copy') {
      const c = o.copies?.get(p.id);
      const why = o.oldDrive
        ? 'It has no installer source. Copying a program across needs the old computer running, so install it from its own installer or disc.'
        : !o.technician
          ? `${p.why} Copying it across needs Technician mode.`
          : !c
            ? `${p.why} MendKit could not check what copying it needs.`
            : c.refusals.length
              ? `It cannot be copied across: ${c.refusals[0]}`
              : '';
      if (why || !c) {
        notes.push({ id: `program:${p.id}`, name: label(p), verdict: 'manual', selected: false, detail: why, before: p.before ?? 'Find its installer (or the disc) and its licence key if it has one.', after: p.after, technical: tech(p) });
        continue;
      }
      const ns = take(c.items.length);
      if (!ns) {
        full(p.id, label(p));
        continue;
      }
      copies.push({ programId: p.id, name: p.name, plan: c.plan, items: c.items.map((it, k) => ({ slot: ns[k], part: it.part })) });
      c.items.forEach((it, k) =>
        slots.push({
          n: ns[k],
          kind: 'copy',
          programId: p.id,
          copy: { part: it.part, spec: it.spec },
          row: {
            id: slotItem(ns[k]),
            name: k === 0 ? `${label(p)} (copied across)` : `${p.name}: its folder ${it.spec.label.replace(/^.*?: /, '')}`,
            verdict: 'copy',
            selected: false,
            detail: k === 0 ? `${p.why} Copied with its registry settings and shortcuts, started once on the new computer to check it works, and removed again in one click if it does not. Tick its folders below too.` : `Settings ${p.name} keeps for itself. Copied with it.`,
            bytes: k === 0 ? c.folderBytes : undefined,
            files: k === 0 ? c.folderFiles : undefined,
            before: k === 0 ? p.before : undefined,
            after: k === 0 ? p.after : undefined,
            technical: it.spec.root,
          },
        }),
      );
      continue;
    }
    notes.push({ id: `program:${p.id}`, name: label(p), verdict: 'manual', selected: false, detail: `${p.why}${hint(p)}`, before: p.before, after: p.after, technical: tech(p) });
  }

  const used = new Set(programs.flatMap((p) => p.rules));
  const rules = data.rules.filter((r) => used.has(r.id) || (r.detect[from] as { builtin?: boolean } | undefined)?.builtin);
  const units = o.env ? planCollection(rules, o.env) : [];
  for (const r of [...rules].sort((a, b) => a.name.localeCompare(b.name))) {
    const prog = programs.find((p) => p.rules.includes(r.id));
    const mine = units.filter((u) => u.ruleId === r.id);
    const settings = mine.filter((u) => u.kind === 'settings' && !u.large);
    const regs = from === 'win32' ? (o.registry.get(r.id) ?? []) : [];
    const lines = settings.length + regs.length;
    const back = `Put back once ${r.name} is installed on the new computer, onto ${compatWords(r)}${prog?.version ? ` (here ${prog.version})` : ''}.`;
    for (const u of settings) {
      const n = take();
      if (!n) {
        full(`${r.id}:${u.locId}`, `${r.name}: ${u.label}`);
        continue;
      }
      const loc = (r.files ?? []).find((l) => l.id === u.locId);
      const where = loc?.crossSystem ? '' : ` Only for ${from === 'win32' ? 'Windows' : from === 'darwin' ? 'a Mac' : 'Linux'}.`;
      slots.push({ n: n[0], kind: 'settings', ruleId: r.id, unit: u, row: { id: slotItem(n[0]), name: lines === 1 ? `${r.name} settings` : `${r.name}: ${u.label}${u.parts.length ? ` (${u.parts.join(', ')})` : ''}`, verdict: 'move', selected: true, detail: `${lines === 1 ? `${u.label}. ` : ''}${back}${where}${r.note ? ` ${r.note}` : ''}`, bytes: u.bytes, files: u.files, before: r.before, after: r.after, technical: u.path } });
    }
    for (const g of regs) {
      const def = (r.registry ?? []).find((x) => x.id === g.locId);
      if (!def) continue;
      const n = take();
      if (!n) {
        full(`${r.id}:${g.locId}`, `${r.name}: ${def.label}`);
        continue;
      }
      const values = g.dumps.reduce((x, d) => x + d.values.length, 0);
      slots.push({ n: n[0], kind: 'registry', ruleId: r.id, reg: { ...g, label: def.label, key: def.key }, row: { id: slotItem(n[0]), name: lines === 1 ? `${r.name} settings` : `${r.name}: ${def.label}`, verdict: 'move', selected: true, detail: `${def.label}: ${values.toLocaleString()} registry value${values === 1 ? '' : 's'}${g.truncated ? ' (the first 20,000)' : ''}. ${back} Only for Windows.${r.note && !settings.length ? ` ${r.note}` : ''}`, bytes: Buffer.byteLength(JSON.stringify(g.dumps)), files: 1, before: r.before, after: r.after, technical: def.key } });
    }
    const dataUnits = mine.filter((x) => x.kind === 'data' || x.large);
    for (const u of dataUnits) {
      const n = take();
      if (!n) {
        full(`${r.id}:${u.locId}:${u.parts.join('|')}`, u.label);
        continue;
      }
      slots.push({ n: n[0], kind: 'data', ruleId: r.id, unit: u, row: { id: slotItem(n[0]), name: `${u.label}${u.parts.length ? ` (${u.parts.join(', ')})` : ''}`, verdict: 'move', selected: !u.optional && !u.large, detail: u.kind === 'data' ? `${u.label} for ${r.name}. Copied to the same place on the new computer; a file already there is never replaced.` : `${u.label}: large, so it only moves when ticked.`, bytes: u.bytes, files: u.files, technical: u.path } });
    }
    // A rule that only carries a note (the settings come with another part of Migrate, or with the account).
    if (!(r.files ?? []).length && !(r.registry ?? []).length && (r.note || r.after) && (prog || (r.detect[from] as { builtin?: boolean } | undefined)?.builtin)) notes.push({ id: `rule:${r.id}`, name: `${r.name} settings`, verdict: 'skip', selected: false, detail: r.note ?? r.after ?? '', after: r.after });
  }
  if (o.envNote) notes.push({ id: 'settings-note', name: 'Program settings', verdict: 'skip', selected: false, detail: o.envNote });
  if (skipped.length) notes.push({ id: 'left-behind', name: `Left behind: ${skipped.length} runtime${skipped.length === 1 ? '' : 's'}, updaters and parts of the system`, verdict: 'skip', selected: false, detail: 'Each program\'s own installer puts back what it needs, and the new computer has its own system.', technical: skipped.map((p) => `${label(p)}: ${p.why}`).join('\n') });
  return { made: new Date().toISOString(), from: { computer: inv.computer, platform: from, home: o.fromHome ?? inv.home, user: inv.user, oldDrive: !!o.oldDrive }, programs, rules, slots, notes, copies };
}

/** The Programs section of the pre-move report: the list, the programs, their settings and data, then the notes. */
export function planReportSection(plan: ProgramsPlan): ReportSection {
  const programRows = [...plan.slots.filter((s) => s.kind === 'install' || s.kind === 'copy').map((s) => s.row), ...plan.notes.filter((n) => n.id.startsWith('program:') || n.id.startsWith('full:'))];
  const order = new Map(plan.programs.map((p, i) => [p.id, i]));
  const rank = (row: ReportItem) => {
    const s = plan.slots.find((x) => x.row === row);
    const id = s?.programId ?? (row.id.startsWith('program:') ? row.id.slice(8) : '');
    return (order.get(id) ?? 1e6) + (s?.copy && s.copy.part !== 'program' ? 0.5 : 0);
  };
  programRows.sort((a, b) => rank(a) - rank(b));
  const settingsRows = plan.slots.filter((s) => s.kind === 'settings' || s.kind === 'registry' || s.kind === 'data').map((s) => s.row);
  const rest = plan.notes.filter((n) => !n.id.startsWith('program:') && !n.id.startsWith('full:'));
  return { id: 'programs', title: 'Programs', items: [plan.slots[0].row, ...programRows, ...settingsRows, ...rest] };
}

/** What the old computer sends about its programs: programs.json, in slot 0. */
export interface ProgramsManifest {
  format: 2;
  computer: string;
  platform: Platform;
  made: string;
  /** The old account's home folder, for paths inside settings files. */
  home: string;
  user: string;
  oldDrive?: boolean;
  /** Programs to reinstall (each with its slot) and the ones to do by hand, as the old computer judged them. */
  programs: { slot?: number; id: string; name: string; version: string; verdict: Verdict; app?: string; install?: InstallSource; before?: string; after?: string; why: string; license?: string }[];
  settings: {
    ruleId: string;
    name: string;
    version: string;
    /** The rule as the old computer had it, for rules this computer may not have (the technician's own). */
    rule: SettingsRule;
    units: { slot: number; locId: string; label: string; kind: 'settings' | 'data'; template: string; parts: string[]; isFile: boolean; file?: string; crossSystem: boolean }[];
    registry: { slot: number; locId: string; keys: number; values: number; truncated: boolean }[];
  }[];
  /** Programs copied across (Technician mode, Windows): their plans and slots. */
  copies: { programId: string; name: string; plan: unknown; items: { slot: number; part: string }[] }[];
}

/** Copies a folder into staging, leaving out what the unit leaves out and cleaning the files that need it. */
export function stageUnit(u: CollectUnit, dest: string, win: boolean): boolean {
  const limit = 200 * 1024 * 1024;
  let total = 0;
  const skip = new Set(u.exclude.map((x) => (win ? x.toLowerCase() : x)));
  const cleanerFor = (name: string) => (u.sanitize && u.sanitize.files.some((g) => matchName(g, name, win)) ? u.sanitize.name : null);
  const copyOne = (src: string, to: string) => {
    const c = cleanerFor(path.basename(src));
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (c) sanitizeCopy(src, to, c);
    else fs.copyFileSync(src, to, fs.constants.COPYFILE_EXCL);
  };
  if (u.isFile) {
    copyOne(u.path, path.join(dest, path.basename(u.path)));
    return true;
  }
  const walk = (dir: string, rel: string, top: boolean): void => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skip.has(win ? e.name.toLowerCase() : e.name) || SECRET_FILE.test(e.name) || e.isSymbolicLink()) continue;
      if (top && u.only && !u.only.some((n) => (win ? n.toLowerCase() === e.name.toLowerCase() : n === e.name))) continue;
      const src = path.join(dir, e.name);
      if (e.isDirectory()) walk(src, path.join(rel, e.name), false);
      else if (e.isFile()) {
        total += fs.statSync(src).size;
        if (total > limit) throw new Error('too large to clean');
        copyOne(src, path.join(dest, rel, e.name));
      }
    }
  };
  walk(u.path, '', true);
  return true;
}

/**
 * Writes MendKit's own staging folder for a plan and returns one ItemSpec per slot: slot 0 the list; programs
 * to install a small file each; registry settings as JSON; settings files read where they are, except files
 * that need cleaning (saved passwords), whose folder is copied, cleaned, into staging. Nothing on the old
 * computer (or old drive) is changed.
 */
export function writeStaging(plan: ProgramsPlan, staging: string): { items: ItemSpec[]; manifest: ProgramsManifest; problems: string[] } {
  fs.rmSync(staging, { recursive: true, force: true });
  const dir = (n: number) => path.join(staging, String(n));
  fs.mkdirSync(dir(0), { recursive: true });
  const win = plan.from.platform === 'win32';
  const problems: string[] = [];
  const items: ItemSpec[] = [{ id: slotItem(0), label: 'Programs: the list', root: dir(0) }];
  const slotOf = new Map(plan.slots.filter((s) => s.kind === 'install').map((s) => [s.programId!, s.n]));
  const manifest: ProgramsManifest = {
    format: 2,
    computer: plan.from.computer,
    platform: plan.from.platform,
    made: new Date().toISOString(),
    home: plan.from.home,
    user: plan.from.user,
    ...(plan.from.oldDrive ? { oldDrive: true } : {}),
    programs: plan.programs.filter((p) => p.verdict === 'reinstall' || p.verdict === 'manual' || p.verdict === 'copy').map((p) => ({ ...(slotOf.has(p.id) ? { slot: slotOf.get(p.id) } : {}), id: p.id, name: p.name, version: p.version, verdict: p.verdict === 'copy' ? 'manual' : p.verdict, app: p.app, install: p.install, before: p.before, after: p.after, why: p.why, license: p.license })),
    settings: [],
    copies: plan.copies,
  };
  const entryFor = (ruleId: string) => {
    let e = manifest.settings.find((x) => x.ruleId === ruleId);
    if (!e) {
      const r = plan.rules.find((x) => x.id === ruleId)!;
      e = { ruleId, name: r.name, version: plan.programs.find((p) => p.rules.includes(ruleId))?.version ?? '', rule: r, units: [], registry: [] };
      manifest.settings.push(e);
    }
    return e;
  };
  for (const s of plan.slots) {
    const id = slotItem(s.n);
    if (s.kind === 'install') {
      fs.mkdirSync(dir(s.n), { recursive: true });
      fs.writeFileSync(path.join(dir(s.n), 'program.json'), JSON.stringify({ id: s.programId, name: s.row.name }));
      items.push({ id, label: `Programs: ${s.row.name}`, root: dir(s.n) });
    } else if (s.kind === 'registry' && s.reg) {
      fs.mkdirSync(dir(s.n), { recursive: true });
      fs.writeFileSync(path.join(dir(s.n), 'registry.json'), JSON.stringify(s.reg.dumps));
      entryFor(s.ruleId!).registry.push({ slot: s.n, locId: s.reg.locId, keys: s.reg.dumps.length, values: s.reg.dumps.reduce((x, d) => x + d.values.length, 0), truncated: s.reg.truncated });
      items.push({ id, label: s.row.name, root: dir(s.n) });
    } else if ((s.kind === 'settings' || s.kind === 'data') && s.unit) {
      const u = s.unit;
      const r = plan.rules.find((x) => x.id === s.ruleId)!;
      const loc = (r.files ?? []).find((l) => l.id === u.locId);
      const file = u.isFile ? path.basename(u.path) : undefined;
      if (u.sanitize) {
        try {
          stageUnit(u, dir(s.n), win);
        } catch (err) {
          problems.push(`${s.row.name}: not sent, because its files could not be cleaned of saved passwords (${(err as Error).message}).`);
          continue;
        }
        items.push({ id, label: `${s.row.name} (cleaned)`, root: dir(s.n), ...(file ? { only: [file] } : {}) });
      } else if (u.isFile) items.push({ id, label: s.row.name, root: path.dirname(u.path), only: [file!] });
      // Names that look like a password or sign-in store are checked again as the files are sent: the size scan stops
      // counting in a very large folder, and a file may appear between the report and the move.
      else items.push({ id, label: s.row.name, root: u.path, exclude: u.exclude, skip: SECRET_FILE, ...(u.only ? { only: u.only } : {}) });
      entryFor(s.ruleId!).units.push({ slot: s.n, locId: u.locId, label: u.label, kind: u.kind === 'data' ? 'data' : 'settings', template: u.template, parts: u.parts, isFile: u.isFile, ...(file ? { file } : {}), crossSystem: !!loc?.crossSystem });
    } else if (s.kind === 'copy' && s.copy) items.push({ ...s.copy.spec, id });
  }
  fs.writeFileSync(path.join(dir(0), 'programs.json'), JSON.stringify(manifest, null, 1));
  return { items, manifest, problems };
}

/** Reads this computer's programs and settings into a plan (the old computer, before a send or backup). */
export async function liveProgramsPlan(c: ProgramsContext & { reg: RegistryIO | null; copyCheck?: (p: Program, inv: Inventory) => Promise<CopyCheck | null> }): Promise<ProgramsPlan> {
  const data = loadProgramData(c.definitionsDir, c.userRulesFile);
  const inv = await readInventory(c);
  const env = pathEnvFrom(inv.platform, inv.home || os.homedir(), process.env, inv.documents);
  const programs = classify(inv, data, {});
  const used = new Set(programs.flatMap((p) => p.rules));
  const registry = new Map<string, RegGroup[]>();
  if (inv.platform === 'win32' && c.reg) {
    for (const r of data.rules.filter((x) => (used.has(x.id) || (x.detect.win32 as { builtin?: boolean } | undefined)?.builtin) && x.registry?.length)) {
      const groups = await readRuleRegistry(r, c.reg).catch(() => []);
      if (groups.length) registry.set(r.id, groups);
    }
  }
  const copies = new Map<string, CopyCheck>();
  if (c.technician && c.copyCheck) {
    for (const p of programs.filter((x) => x.verdict === 'copy')) {
      const check = await c.copyCheck(p, inv).catch(() => null);
      if (check) copies.set(p.id, check);
    }
  }
  return buildProgramsPlan({ inv, data, env, technician: !!c.technician, registry, copies });
}

// ---------------------------------------------------------------------------------------------------------
// On the new computer
// ---------------------------------------------------------------------------------------------------------

const MIGRATED = /^(.*) \(migrated(?: \d+)?\)(\.[^.\\/]*)?$/;

/** The newest copy of a file that arrived more than once (a move run again saves a changed file beside the old one). */
function newestVariant(dir: string, name: string): string | null {
  let best: { p: string; t: number } | null = null;
  let list: string[] = [];
  try {
    list = fs.readdirSync(dir);
  } catch {
    return null;
  }
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (const f of list) {
    const m = MIGRATED.exec(f);
    if (f !== name && !(m && m[1] === stem && (m[2] ?? '') === ext)) continue;
    try {
      const t = fs.statSync(path.join(dir, f)).mtimeMs;
      if (!best || t > best.t) best = { p: path.join(dir, f), t };
    } catch {
      /* gone */
    }
  }
  return best?.p ?? null;
}

export interface Incoming {
  manifest: ProgramsManifest;
  dir: string;
  /** Did anything arrive for this slot? */
  arrived: (slot: number) => boolean;
  /** Where a slot's files are. */
  slotDir: (slot: number) => string;
  /** A staged file of a slot (program.json, registry.json), the newest copy if it arrived more than once. */
  slotFile: (slot: number, name: string) => string | null;
}

/** The newest program list that arrived (from any move into this computer), with its folder. */
export function readIncoming(incoming: string): Incoming | null {
  let best: { manifest: ProgramsManifest; dir: string } | null = null;
  let sessions: string[] = [];
  try {
    sessions = fs.readdirSync(incoming).filter((t) => /^[A-Za-z0-9-]{4,64}$/.test(t));
  } catch {
    return null;
  }
  for (const t of sessions) {
    const f = newestVariant(path.join(incoming, t, '0'), 'programs.json');
    if (!f) continue;
    try {
      const m = JSON.parse(fs.readFileSync(f, 'utf8')) as ProgramsManifest;
      if (m.format !== 2 || !Array.isArray(m.programs) || !Array.isArray(m.settings) || !Array.isArray(m.copies) || !['win32', 'darwin', 'linux'].includes(m.platform)) continue;
      if (!best || m.made > best.manifest.made) best = { manifest: m, dir: path.join(incoming, t) };
    } catch {
      /* not complete yet */
    }
  }
  if (!best) return null;
  const root = best.dir;
  const slotDir = (n: number) => path.join(root, String(Math.trunc(n)));
  const arrived = (n: number) => {
    if (!Number.isInteger(n) || n < 0 || n >= PROGRAM_SLOTS) return false;
    try {
      return fs.readdirSync(slotDir(n)).length > 0;
    } catch {
      return false;
    }
  };
  return { ...best, arrived, slotDir, slotFile: (n, name) => (arrived(n) ? newestVariant(slotDir(n), name) : null) };
}

/** Is this rule's program installed on this computer, and which version? (Linux: which kind of install.) */
export function detectRule(r: SettingsRule, inv: Inventory): { installed: boolean; version: string; variant?: 'native' | 'flatpak' | 'snap' } {
  if (inv.platform === 'win32') {
    const d = r.detect.win32;
    if (!d) return { installed: false, version: '' };
    if (d.builtin) return { installed: true, version: '' };
    const e = inv.win!.entries.find((x) => (d.arp ?? []).some((p) => re(p).test(x.name)));
    if (e) return { installed: true, version: e.version };
    const a = d.appx ? inv.win!.appx.find((x) => x.name === d.appx) : undefined;
    if (a) return { installed: true, version: a.version };
    return { installed: false, version: '' };
  }
  if (inv.platform === 'darwin') {
    const d = r.detect.darwin;
    if (!d) return { installed: false, version: '' };
    if (d.builtin) return { installed: true, version: '' };
    const a = inv.mac!.apps.find((x) => (d.apps ?? []).some((n) => x.path.endsWith(`/${n}`)));
    return a ? { installed: true, version: a.version } : { installed: false, version: '' };
  }
  const d = r.detect.linux;
  if (!d) return { installed: false, version: '' };
  if (d.builtin) return { installed: true, version: '', variant: 'native' };
  const pk = inv.linux!.packages;
  const f = d.flatpak ? pk.find((p) => p.via === 'flatpak' && p.name === d.flatpak) : undefined;
  const s = d.snap ? pk.find((p) => p.via === 'snap' && p.name === d.snap) : undefined;
  const nat = pk.find((p) => p.via !== 'flatpak' && p.via !== 'snap' && (d.bins ?? []).includes(p.name));
  const onPath = (d.bins ?? []).some((b) => ['/usr/bin', '/usr/local/bin', '/bin'].some((dir) => fs.existsSync(path.join(dir, b))));
  if (nat || (onPath && !f && !s)) return { installed: true, version: nat?.version ?? '', variant: 'native' };
  if (f) return { installed: true, version: f.version, variant: 'flatpak' };
  if (s) return { installed: true, version: s.version, variant: 'snap' };
  return { installed: false, version: '' };
}

export type RestoreStatus = 'ready' | 'not-installed' | 'incompatible' | 'unknown-version' | 'no-place' | 'nothing';

export interface RestorePlanItem {
  ruleId: string;
  name: string;
  status: RestoreStatus;
  why: string;
  oldVersion: string;
  newVersion: string;
  units: RestoreUnit[];
  registry: { key: string; values: RegKeyDump['values'] }[];
  ticked: boolean;
  closeFirst: string[];
  after?: string;
}

/**
 * What can be restored here, rule by rule, from what arrived: the program must be installed and its version
 * must take the settings; every target must be a place settings may go (inside the home folder or
 * ProgramData). Registry values only go to Windows from Windows.
 */
export function restorePlan(inc: Incoming, here: Inventory, env: PathEnv, local: SettingsRule[]): RestorePlanItem[] {
  const m = inc.manifest;
  const out: RestorePlanItem[] = [];
  for (const s of m.settings) {
    // This computer's own rule when it has one. A rule only the old computer had (the technician's own) is checked
    // here like an imported one first: the list that arrived is data from another computer, so a rule in it that
    // reaches a password store or a place that starts programs by itself is not used.
    const local1 = local.find((x) => x.id === s.ruleId);
    const bad = local1 ? [] : ruleProblems(s.rule);
    if (bad.length) {
      out.push({ ruleId: s.ruleId, name: String(s.name ?? s.ruleId), oldVersion: s.version, newVersion: '', units: [], registry: [], closeFirst: [], status: 'no-place', why: `The settings rule that came with it is not one MendKit accepts (${bad[0]}), so nothing is put back.`, ticked: false });
      continue;
    }
    const r = local1 ?? s.rule;
    const det = detectRule(r, here);
    const units: RestoreUnit[] = [];
    let noPlace = '';
    for (const u of s.units) {
      if (!inc.arrived(u.slot)) continue;
      const loc = (r.files ?? []).find((l) => l.id === u.locId);
      if (!loc) continue;
      if (m.platform !== here.platform && !u.crossSystem) continue;
      const templates = locPaths(loc, here.platform);
      // Linux: the place for the kind of install this computer has (native, Flatpak or Snap), whatever the old one had.
      const variant = here.platform === 'linux' && det.variant ? templates.find((x) => linuxVariant(x).kind === det.variant) : undefined;
      const t = variant ?? (here.platform === m.platform && templates.includes(u.template) ? u.template : templates[0]);
      const to = t ? targetFromTemplate(t, env, u.parts) : null;
      if (!to || !targetAllowed(to, env) || !expandTemplate(t, env)) {
        noPlace = `${u.label} has no place on this computer.`;
        continue;
      }
      if (u.isFile && (!u.file || /[\\/]/.test(u.file))) continue;
      const from = u.isFile ? inc.slotFile(u.slot, u.file!) : inc.slotDir(u.slot);
      if (!from) continue;
      units.push({ label: u.label, kind: u.kind, from, isFile: u.isFile, to, rewrite: loc.rewrite });
    }
    const registry: RestorePlanItem['registry'] = [];
    if (here.platform === 'win32' && m.platform === 'win32') {
      for (const g of s.registry) {
        const f = inc.slotFile(g.slot, 'registry.json');
        if (!f) continue;
        try {
          const dumps = JSON.parse(fs.readFileSync(f, 'utf8')) as RegKeyDump[];
          const top = (r.registry ?? []).find((x) => x.id === g.locId)?.key;
          // Only keys under the rule's own key, under HKCU\Software or HKLM\SOFTWARE, and never a value that looks secret.
          for (const d of Array.isArray(dumps) ? dumps : []) if (top && typeof d.key === 'string' && Array.isArray(d.values) && (d.key.toLowerCase() === top.toLowerCase() || d.key.toLowerCase().startsWith(top.toLowerCase() + '\\')) && /^(HKCU\\Software\\|HKLM\\SOFTWARE\\)/i.test(d.key) && !d.key.split('\\').some((x) => SECRET_KEY.test(x))) registry.push({ key: d.key, values: d.values.filter((v) => !SECRET_VALUE.test(v.n)) });
        } catch {
          /* damaged: left out */
        }
      }
    }
    const base = { ruleId: s.ruleId, name: s.name, oldVersion: s.version, newVersion: det.version, units, registry, closeFirst: r.closeFirst?.[here.platform] ?? [], after: r.after };
    const hasData = units.some((u) => u.kind === 'data');
    if (!units.length && !registry.length) {
      if (s.units.some((u) => inc.arrived(u.slot)) || s.registry.some((g) => inc.arrived(g.slot)) || noPlace) out.push({ ...base, status: noPlace ? 'no-place' : 'nothing', why: noPlace || 'Nothing for this program arrived that fits this computer.', ticked: false });
    } else if (!det.installed && !hasData) out.push({ ...base, status: 'not-installed', why: `${s.name} is not installed here yet. Install it first (step 1), then put its settings back.`, ticked: false });
    else {
      const c = det.installed ? compatible(r, s.version, det.version) : { ok: true, why: 'Only data files, which are copied without replacing anything.' };
      if (c.ok === false) out.push({ ...base, status: 'incompatible', why: c.why, ticked: false });
      else if (c.ok === null) out.push({ ...base, status: 'unknown-version', why: c.why, ticked: false });
      else out.push({ ...base, status: 'ready', why: c.why, ticked: true });
    }
  }
  return out;
}

export interface InstallHere {
  id: string;
  name: string;
  oldVersion: string;
  source?: InstallSource;
  already: boolean;
  note: string;
  ticked: boolean;
  /** Installs something else in its place (another kind of computer). */
  instead?: string;
}

/**
 * The programs to install here: the ones ticked on the old computer (their slot arrived), and between
 * different systems the replacement for each program that does not exist here, offered unticked when the old
 * computer only listed it.
 */
export function installPlanHere(inc: Incoming, here: Inventory, data: ProgramData, manager: PackageManager | null): InstallHere[] {
  const m = inc.manifest;
  const out: InstallHere[] = [];
  const herePrograms = classify(here, data);
  const crossing = here.platform !== m.platform;
  for (const p of m.programs) {
    const chosen = p.verdict === 'reinstall' && typeof p.slot === 'number' && inc.arrived(p.slot);
    if (!chosen && !crossing) continue;
    const app = p.app ? data.apps.find((a) => a.id === p.app) : undefined;
    let src: InstallSource | undefined = p.verdict === 'reinstall' ? p.install : undefined;
    if (crossing || (src && src.manager !== 'winget' && src.manager !== 'brew' && src.manager !== 'flatpak' && src.manager !== manager)) src = app ? sourceOn(app, here.platform, manager) : undefined;
    let instead: string | undefined;
    let appId = p.app;
    if (!src && crossing) {
      const rep = replacementFor(p.name, m.platform, here.platform, data.equivalents);
      const repApp = rep?.app ? data.apps.find((a) => a.id === rep.app) : undefined;
      const rs = repApp ? sourceOn(repApp, here.platform, manager) : undefined;
      if (rep && repApp && rs) {
        src = rs;
        instead = rep.name;
        appId = repApp.id;
      } else if (!chosen) continue;
    }
    if (!chosen && !src) continue;
    const already = herePrograms.find((h) => (!!h.app && h.app === appId) || (!!h.install && !!src && h.install.pkg.toLowerCase() === src.pkg.toLowerCase()) || (!instead && h.name === p.name));
    const note = already
      ? `Already installed here${already.version ? ` (${already.version})` : ''}.`
      : !src
        ? 'MendKit has no installer for it on this computer.'
        : instead
          ? `Not made for ${here.platform === 'win32' ? 'Windows' : here.platform === 'darwin' ? 'a Mac' : 'Linux'}: installs ${instead} instead (${src.manager} ${src.pkg.replace(/^cask:/, '')}).`
          : `${src.how === 'exact' ? 'The same package as on the old computer' : 'Matched by name'}: ${src.manager} ${src.pkg.replace(/^cask:/, '')}${p.version ? `. The old computer had ${p.version}; ${src.manager === 'winget' || src.manager === 'brew' || src.manager === 'flatpak' ? 'this installs the newest version' : 'this installs the distribution\'s version'}` : ''}.`;
    out.push({ id: p.id, name: p.name, oldVersion: p.version, source: src, already: !!already, note, ticked: chosen && !already && !!src, ...(instead ? { instead } : {}) });
  }
  return out;
}

/** The programs copied across that arrived complete (Windows). */
export function copiesHere(inc: Incoming): { programId: string; name: string; plan: unknown; staged: { part: string; dir: string }[]; complete: boolean }[] {
  return inc.manifest.copies.map((c) => ({ programId: c.programId, name: c.name, plan: c.plan, staged: c.items.map((it) => ({ part: it.part, dir: inc.slotDir(it.slot) })), complete: c.items.length > 0 && inc.arrived(c.items[0].slot) }));
}

/** One line for the results screen after a move brought a program list. */
export function arrivalNote(inc: Incoming | null): string | null {
  if (!inc) return null;
  const m = inc.manifest;
  const installs = m.programs.filter((p) => typeof p.slot === 'number' && inc.arrived(p.slot)).length;
  const settings = m.settings.filter((s) => s.units.some((u) => inc.arrived(u.slot)) || s.registry.some((g) => inc.arrived(g.slot))).length;
  const copies = m.copies.filter((c) => c.items.length && inc.arrived(c.items[0].slot)).length;
  const manual = m.programs.filter((p) => p.verdict === 'manual').length;
  const parts = [installs ? `${installs} to install` : '', settings ? `settings for ${settings}` : '', copies ? `${copies} to copy across` : '', manual ? `${manual} to do by hand` : ''].filter(Boolean);
  return `Programs from ${m.computer}${parts.length ? `: ${parts.join(', ')}` : ''}. Open Migrate, Programs, to install them and put their settings back.`;
}
