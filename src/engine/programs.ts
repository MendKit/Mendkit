import { execFile } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppDef, loadApps } from './apps';
import { cells } from './appupdates';
import { CollectUnit, compatible, expandTemplate, FileLoc, linuxVariant, loadSettingsRules, locPaths, matchName, PathEnv, pathEnvFrom, planCollection, readRuleRegistry, RestoreUnit, sanitizeCopy, SECRET_FILE, SECRET_KEY, SECRET_VALUE, SettingsRule, targetAllowed, targetFromTemplate } from './appsettings';
import { LicenseDef, loadLicenses, matchLicense } from './licenses';
import { ItemSpec } from './migrate';
import { ReportItem, ReportSection, SectionProvider, Verdict } from './premove';
import { RegistryIO, RegKeyDump } from './registry';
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

export interface SectionOptions extends ClassifyOptions {
  technician?: boolean;
  /** Sizes of each rule location on this computer, when measured (planCollection). */
  units?: CollectUnit[];
}

/**
 * The Programs section of the pre-move report: one item per program (id "program:<id>"), one per program whose
 * settings MendKit can move ("settings:<rule>"), and one per data or large location ("data:<rule>:<loc>").
 * Copy items are only ticked in Technician mode, and never by default.
 */
export function programsReportSection(programs: Program[], data: ProgramData, o: SectionOptions & { from: Platform }): ReportSection {
  const items: ReportItem[] = [];
  const target = o.target ?? o.from;
  for (const p of programs) {
    items.push({
      id: `program:${p.id}`,
      name: p.version && !p.name.includes(p.version) ? `${p.name} ${p.version}` : p.name,
      verdict: p.verdict,
      detail: p.verdict === 'copy' && !o.technician ? `${p.why} Turn on Technician mode to copy it.` : p.why,
      bytes: p.verdict === 'copy' ? p.sizeBytes : undefined,
      selected: p.verdict === 'reinstall' && !p.replacement,
      before: p.before,
      after: p.after,
      technical: [p.technical, p.install ? `${p.install.manager} ${p.install.pkg}${p.install.how === 'table' ? ' (matched by name)' : ''}${p.install.available ? `, offers ${p.install.available}` : ''}` : ''].filter(Boolean).join('; '),
    });
  }
  const used = new Set(programs.flatMap((p) => p.rules));
  for (const r of data.rules) {
    if (!used.has(r.id) && !(r.detect[o.from] as { builtin?: boolean } | undefined)?.builtin) continue;
    const units = (o.units ?? []).filter((u) => u.ruleId === r.id);
    const settings = units.filter((u) => u.kind === 'settings' && !u.large);
    const cross = target !== o.from;
    const crossOk = (r.files ?? []).filter((l) => l.crossSystem).map((l) => l.id);
    const movable = cross ? settings.filter((u) => crossOk.includes(u.locId)) : settings;
    const regs = (r.registry ?? []).length && o.from === 'win32' && !cross;
    if (o.units && !movable.length && !regs && !r.after && !r.note) continue;
    const prog = programs.find((p) => p.rules.includes(r.id));
    // Not measured on this computer (the units were not given): judge by the rule's own locations.
    const declared = o.units ? [] : (r.files ?? []).filter((l) => locPaths(l, o.from).length && l.kind !== 'data' && !l.large && (!cross || l.crossSystem)).map((l) => l.label);
    const what = [...new Set([...movable.map((u) => u.label.toLowerCase()), ...declared.map((l) => l.toLowerCase()), ...(regs ? (r.registry ?? []).map((g) => g.label.toLowerCase()) : [])])];
    const nothing = !movable.length && !declared.length && !regs;
    items.push({
      id: `settings:${r.id}`,
      name: `${r.name} settings`,
      verdict: nothing ? 'skip' : 'move',
      detail: nothing
        ? cross && settings.length
          ? `${r.name}'s settings only work on ${SYS[o.from]}, so they stay behind.`
          : r.note ?? `Nothing to move for ${r.name}: ${r.after ?? 'its settings come from its account.'}`
        : `Moves ${what.join(', ')}. They are restored once ${r.name} is installed on the new computer, onto ${r.compat.rule === 'same-major' ? 'the same main version' : r.compat.rule === 'any' ? 'any version' : 'the same or a newer version'}${prog?.version ? ` (here ${prog.version})` : ''}.${r.note ? ` ${r.note}` : ''}`,
      bytes: movable.reduce((n, u) => n + u.bytes, 0) || undefined,
      files: movable.reduce((n, u) => n + u.files, 0) || undefined,
      selected: !nothing,
      before: r.before,
      after: r.after,
      technical: [...movable.map((u) => u.path), ...(regs ? (r.registry ?? []).map((g) => g.key) : [])].join('; ') || undefined,
    });
    for (const u of units.filter((x) => x.kind === 'data' || x.large)) {
      const loc = (r.files ?? []).find((l) => l.id === u.locId)!;
      if (cross && !loc.crossSystem) continue;
      items.push({
        id: `data:${r.id}:${u.locId}:${u.parts.join('|')}`,
        name: `${u.label}${u.parts.length ? ` (${u.parts.join(', ')})` : ''}`,
        verdict: 'move',
        detail: u.kind === 'data' ? `${u.label} for ${r.name}. Copied to the same place on the new computer; a file already there is never replaced.` : `${u.label}: large, so it is only moved when ticked.`,
        bytes: u.bytes,
        files: u.files,
        selected: !u.optional && !u.large,
        technical: u.path,
      });
    }
  }
  return { id: 'programs', title: 'Programs', items };
}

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
export const programsSection: SectionProvider = async () => {
  const c = context;
  const data = loadProgramData(c.definitionsDir, c.userRulesFile);
  const inv = await readInventory(c);
  const programs = classify(inv, data, { target: c.target, targetManager: c.targetManager });
  const env = pathEnvFrom(inv.platform, inv.home || os.homedir(), process.env, inv.documents);
  const used = new Set(programs.flatMap((p) => p.rules));
  const units = planCollection(data.rules.filter((r) => used.has(r.id) || (r.detect[inv.platform] as { builtin?: boolean } | undefined)?.builtin), env);
  return programsReportSection(programs, data, { from: inv.platform, target: c.target, technician: c.technician, units });
};

// ---------------------------------------------------------------------------------------------------------
// What travels: the manifest and the extra migration items
// ---------------------------------------------------------------------------------------------------------

/** What the old computer sends about its programs, saved as programs.json in the first program item. */
export interface ProgramsManifest {
  format: 1;
  tag: string;
  computer: string;
  platform: Platform;
  made: string;
  home: string;
  user: string;
  /** Programs to reinstall (ticked) and the ones to note (manual), as the old computer judged them. */
  programs: { id: string; name: string; version: string; verdict: Verdict; app?: string; install?: InstallSource; before?: string; after?: string; why: string; license?: string; ticked: boolean }[];
  settings: {
    ruleId: string;
    name: string;
    version: string;
    /** The rule as the old computer had it, for rules this computer may not have (the technician's own). */
    rule: SettingsRule;
    units: { item: string; locId: string; label: string; kind: 'settings' | 'data'; template: string; parts: string[]; isFile: boolean; file?: string; crossSystem: boolean }[];
    registry: { locId: string; file: string; keys: number; values: number; truncated: boolean }[];
  }[];
  /** Programs copied across (Technician mode, Windows): their plans, saved beside the manifest. */
  copies: { programId: string; name: string; plan: string; items: { item: string; part: string }[] }[];
}

/** What the technician ticked in the Programs step. */
export interface ProgramSelection {
  /** A random tag for this move, kept so a migration run again resumes into the same folders. */
  tag: string;
  target: Platform;
  /** Report item ids that are ticked. */
  ticked: string[];
}

export const newTag = (): string => crypto.randomBytes(5).toString('hex');
export const PROGRAM_ITEM = /^prog-([0-9a-f]{10})-(\d{1,4})$/;
export const programItemId = (tag: string, n: number): string => `prog-${tag}-${n}`;

/**
 * Where an arriving program item goes on the new computer: under the incoming folder, one subfolder per move
 * (tag) and item. Any other id is not a program item.
 */
export function programItemRoot(incoming: string, id: string): string | undefined {
  const m = PROGRAM_ITEM.exec(id);
  return m ? path.join(incoming, m[1], m[2]) : undefined;
}

/**
 * MERGE HOOK (agent/migrate-apps): the extra migration items for program settings. Given the report's ticks,
 * returns ItemSpec entries for the network link, the drive backup and the old-drive import, with the
 * registry data and the manifest written into MendKit's own staging folder (item 0). Nothing on the old
 * computer is changed: settings files are read where they are, and only files that need cleaning (FileZilla's
 * saved passwords) are copied, cleaned, into the staging folder.
 */
export async function programMigrationItems(o: {
  selection: ProgramSelection;
  programs: Program[];
  data: ProgramData;
  env: PathEnv;
  inv: Inventory;
  reg: RegistryIO | null;
  stagingRoot: string;
  /** Extra items and plans for programs copied across (from copyacross.ts), already numbered. */
  copies?: { programId: string; name: string; planFile: string; items: { spec: ItemSpec; part: string }[] }[];
}): Promise<{ items: ItemSpec[]; manifest: ProgramsManifest; staging: string }> {
  const { selection: sel, data, env } = o;
  const ticked = new Set(sel.ticked);
  const staging = path.join(o.stagingRoot, sel.tag, '0');
  fs.rmSync(path.join(o.stagingRoot, sel.tag), { recursive: true, force: true });
  fs.mkdirSync(staging, { recursive: true });
  const cross = sel.target !== o.inv.platform;
  const items: ItemSpec[] = [];
  let n = 0;
  const manifest: ProgramsManifest = {
    format: 1,
    tag: sel.tag,
    computer: o.inv.computer,
    platform: o.inv.platform,
    made: new Date().toISOString(),
    home: o.inv.home,
    user: o.inv.user,
    programs: o.programs.filter((p) => p.verdict === 'reinstall' || p.verdict === 'manual').map((p) => ({ id: p.id, name: p.name, version: p.version, verdict: p.verdict, app: p.app, install: p.install, before: p.before, after: p.after, why: p.why, license: p.license, ticked: ticked.has(`program:${p.id}`) })),
    settings: [],
    copies: [],
  };
  const rules = data.rules.filter((r) => ticked.has(`settings:${r.id}`) || [...ticked].some((t) => t.startsWith(`data:${r.id}:`)));
  const units = planCollection(rules, env);
  for (const r of rules) {
    const prog = o.programs.find((p) => p.rules.includes(r.id));
    const entry: ProgramsManifest['settings'][number] = { ruleId: r.id, name: r.name, version: prog?.version ?? '', rule: r, units: [], registry: [] };
    for (const u of units.filter((x) => x.ruleId === r.id)) {
      const loc = (r.files ?? []).find((l) => l.id === u.locId) as FileLoc;
      const isData = u.kind === 'data' || u.large;
      const want = isData ? ticked.has(`data:${r.id}:${u.locId}:${u.parts.join('|')}`) : ticked.has(`settings:${r.id}`);
      if (!want || (cross && !loc.crossSystem)) continue;
      const id = programItemId(sel.tag, ++n);
      const win = o.inv.platform === 'win32';
      const needsCleaning = (f: string) => !!u.sanitize && u.sanitize.files.some((g) => matchName(g, f, win));
      const add = (spec: ItemSpec, isFile: boolean, file?: string) => {
        items.push(spec);
        entry.units.push({ item: spec.id, locId: u.locId, label: u.label, kind: u.kind, template: u.template, parts: u.parts, isFile, file, crossSystem: !!loc.crossSystem });
      };
      if (u.sanitize) {
        // Files that need cleaning (saved passwords) are copied, cleaned, into staging and sent from there; the
        // rest are read where they are. Both arrive into the same place on the new computer.
        const dir = path.join(staging, `clean-${n}`);
        const names = u.isFile ? [path.basename(u.path)] : fs.readdirSync(u.path).filter((f) => !u.exclude.includes(f) && !SECRET_FILE.test(f) && fs.statSync(path.join(u.path, f)).isFile());
        for (const f of names.filter(needsCleaning)) sanitizeCopy(u.isFile ? u.path : path.join(u.path, f), path.join(dir, f), u.sanitize.name);
        if (u.isFile) {
          if (fs.existsSync(path.join(dir, names[0]))) add({ id, label: `${r.name}: ${u.label} (cleaned)`, root: dir, only: [names[0]] }, true, names[0]);
          continue;
        }
        add({ id, label: `${r.name}: ${u.label}`, root: u.path, exclude: [...u.exclude, ...fs.readdirSync(u.path).filter(needsCleaning)], only: u.only }, false);
        if (fs.existsSync(dir)) add({ id: programItemId(sel.tag, ++n), label: `${r.name}: ${u.label} (cleaned)`, root: dir }, false);
        continue;
      }
      if (u.isFile) add({ id, label: `${r.name}: ${u.label}`, root: path.dirname(u.path), only: [path.basename(u.path)] }, true, path.basename(u.path));
      else add({ id, label: `${r.name}: ${u.label}`, root: u.path, exclude: u.exclude, only: u.only }, false);
    }
    if (o.inv.platform === 'win32' && !cross && o.reg && ticked.has(`settings:${r.id}`) && r.registry?.length) {
      for (const g of await readRuleRegistry(r, o.reg)) {
        const file = `registry-${r.id}-${g.locId}.json`;
        fs.writeFileSync(path.join(staging, file), JSON.stringify(g.dumps));
        entry.registry.push({ locId: g.locId, file, keys: g.dumps.length, values: g.dumps.reduce((x, d) => x + d.values.length, 0), truncated: g.truncated });
      }
    }
    if (entry.units.length || entry.registry.length) manifest.settings.push(entry);
  }
  for (const c of o.copies ?? []) {
    const planName = `copy-${manifest.copies.length + 1}.json`;
    fs.copyFileSync(c.planFile, path.join(staging, planName));
    const its: { item: string; part: string }[] = [];
    for (const it of c.items) {
      const id = programItemId(sel.tag, ++n);
      items.push({ ...it.spec, id });
      its.push({ item: id, part: it.part });
    }
    manifest.copies.push({ programId: c.programId, name: c.name, plan: planName, items: its });
  }
  if (n > 9999) throw new Error('Too many program items for one move. Untick some settings and try again.');
  fs.writeFileSync(path.join(staging, 'programs.json'), JSON.stringify(manifest, null, 1));
  items.unshift({ id: programItemId(sel.tag, 0), label: 'Programs: the list, and registry settings', root: staging });
  return { items, manifest, staging };
}

// ---------------------------------------------------------------------------------------------------------
// On the new computer
// ---------------------------------------------------------------------------------------------------------

/** The newest complete manifest that arrived, with the folder its items are in. */
export function readIncoming(incoming: string): { manifest: ProgramsManifest; dir: string } | null {
  let best: { manifest: ProgramsManifest; dir: string } | null = null;
  let tags: string[] = [];
  try {
    tags = fs.readdirSync(incoming).filter((t) => /^[0-9a-f]{10}$/.test(t));
  } catch {
    return null;
  }
  for (const t of tags) {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(incoming, t, '0', 'programs.json'), 'utf8')) as ProgramsManifest;
      if (m.format !== 1 || m.tag !== t || !Array.isArray(m.programs)) continue;
      if (!best || m.made > best.manifest.made) best = { manifest: m, dir: path.join(incoming, t) };
    } catch {
      /* not complete yet */
    }
  }
  return best;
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
 * What can be restored here, rule by rule: the program must be installed and its version must take the
 * settings; every target must be a place settings may go (inside the home folder or ProgramData). Registry
 * values only go to Windows from Windows.
 */
export function restorePlan(m: ProgramsManifest, dir: string, here: Inventory, env: PathEnv, local: SettingsRule[]): RestorePlanItem[] {
  const out: RestorePlanItem[] = [];
  for (const s of m.settings) {
    const r = local.find((x) => x.id === s.ruleId) ?? s.rule;
    const det = detectRule(r, here);
    const units: RestoreUnit[] = [];
    let noPlace = '';
    for (const u of s.units) {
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
      const m2 = PROGRAM_ITEM.exec(u.item);
      if (!m2 || m2[1] !== m.tag || (u.isFile && (!u.file || /[\\/]/.test(u.file)))) continue;
      const itemDir = path.join(dir, m2[2]);
      units.push({ label: u.label, kind: u.kind, from: u.isFile ? path.join(itemDir, u.file!) : itemDir, isFile: u.isFile, to, rewrite: loc.rewrite });
    }
    const registry: RestorePlanItem['registry'] = [];
    if (here.platform === 'win32' && m.platform === 'win32') {
      for (const g of s.registry) {
        try {
          const dumps = JSON.parse(fs.readFileSync(path.join(dir, '0', g.file), 'utf8')) as RegKeyDump[];
          const top = (r.registry ?? []).find((x) => x.id === g.locId)?.key;
          // Only keys under the rule's own key, under HKCU\Software or HKLM\SOFTWARE, and never a value that looks secret.
          for (const d of dumps) if (top && (d.key.toLowerCase() === top.toLowerCase() || d.key.toLowerCase().startsWith(top.toLowerCase() + '\\')) && /^(HKCU\\Software\\|HKLM\\SOFTWARE\\)/i.test(d.key) && !d.key.split('\\').some((x) => SECRET_KEY.test(x))) registry.push({ key: d.key, values: d.values.filter((v) => !SECRET_VALUE.test(v.n)) });
        } catch {
          /* not arrived */
        }
      }
    }
    const base = { ruleId: s.ruleId, name: s.name, oldVersion: s.version, newVersion: det.version, units, registry, closeFirst: r.closeFirst?.[here.platform] ?? [], after: r.after };
    const hasData = units.some((u) => u.kind === 'data');
    if (!units.length && !registry.length) out.push({ ...base, status: noPlace ? 'no-place' : 'nothing', why: noPlace || 'Nothing for this program arrived that fits this computer.', ticked: false });
    else if (!det.installed && !hasData) out.push({ ...base, status: 'not-installed', why: `${s.name} is not installed here yet. Install it first (Reinstall above), then restore its settings.`, ticked: false });
    else {
      const c = det.installed ? compatible(r, s.version, det.version) : { ok: true, why: 'Only data files, which are copied without replacing anything.' };
      if (c.ok === false) out.push({ ...base, status: 'incompatible', why: c.why, ticked: false });
      else if (c.ok === null) out.push({ ...base, status: 'unknown-version', why: c.why, ticked: false });
      else out.push({ ...base, status: 'ready', why: c.why, ticked: true });
    }
  }
  return out;
}

/** The programs to reinstall here, with what this computer already has. */
export function installPlanHere(m: ProgramsManifest, here: Inventory, data: ProgramData, manager: PackageManager | null): { id: string; name: string; oldVersion: string; source?: InstallSource; already: boolean; note: string; ticked: boolean }[] {
  const out: { id: string; name: string; oldVersion: string; source?: InstallSource; already: boolean; note: string; ticked: boolean }[] = [];
  const herePrograms = classify(here, data);
  for (const p of m.programs.filter((x) => x.verdict === 'reinstall')) {
    const app = p.app ? data.apps.find((a) => a.id === p.app) : undefined;
    let src: InstallSource | undefined = p.install;
    if (here.platform !== m.platform || (src && src.manager !== 'winget' && src.manager !== 'brew' && src.manager !== 'flatpak' && src.manager !== manager)) src = app ? sourceOn(app, here.platform, manager) : undefined;
    const already = herePrograms.find((h) => (h.app && h.app === p.app) || (h.install && src && h.install.pkg.toLowerCase() === src.pkg.toLowerCase()) || h.name === p.name);
    const note = already
      ? `Already installed here${already.version ? ` (${already.version})` : ''}.`
      : !src
        ? 'MendKit has no installer for it on this computer.'
        : `${src.how === 'exact' ? 'The same package as on the old computer' : 'Matched by name'}: ${src.manager} ${src.pkg.replace(/^cask:/, '')}${p.version ? `. The old computer had ${p.version}; ${src.manager === 'winget' || src.manager === 'brew' || src.manager === 'flatpak' ? 'this installs the newest version' : 'this installs the distribution\'s version'}` : ''}.`;
    out.push({ id: p.id, name: p.name, oldVersion: p.version, source: src, already: !!already, note, ticked: p.ticked && !already && !!src });
  }
  return out;
}
