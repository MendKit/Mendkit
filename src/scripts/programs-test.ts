/**
 * Programs (Migrate): verdicts, app and winget matching, settings rules, learn mode, path rewriting, copying a
 * program across, undo records and the licences list. Run by the smoke test (npm test); also on its own:
 * node dist/scripts/programs-test.js
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { fromWinget, loadApps } from '../engine/apps';
import {
  ChangeRecord, compatible, DEFAULT_EXCLUDE, expandTemplate, KNOWN_STORES, loadSettingsRules, locPaths, matchName, PathEnv, planCollection, readJournal, readRuleRegistry, recordProblems, resolveTemplate, restoreSettings, rewriteValue, ruleProblems, SANITIZERS, SECRET_FILE, SECRET_KEY, SECRET_VALUE, SettingsRule, targetAllowed, targetFromTemplate, templateProblems, undoRecord,
} from '../engine/appsettings';
import { copyExtras, copyItems, copyKeyDeletable, copyParentAllowed, CopyPlan, copyRecordProblems, copyRefusals, copyRegistryOps, copyTargets, placeFiles, planFrom, planNames, testVerdict, valuesOutsideCreated } from '../engine/copyacross';
import { changedFiles, dosPath, etwStartArgs, kernelKey, parseEtwLines, parseStrace, providersFile, ruleFromLearn, snapshot, straceArgs, summarizeLearn } from '../engine/learn';
import { decodeKeyAt, describeOfficeKeys, licenseProblems, loadLicenses, matchLicense, parseOspp } from '../engine/licenses';
import { runBackup, runRestore } from '../engine/backup';
import { homePathMap, rewritePath, rewriteText } from '../engine/pathmap';
import { buildProgramsPlan, classify, classifyLinux, classifyMac, classifyWindows, CopyCheck, detectRule, exportedIds, installPlanHere, Inventory, loadProgramData, parseWingetList, planReportSection, PROGRAM_SLOTS, readIncoming, replacementFor, restorePlan, SLOT_ITEM, slotItem, storeTitle, tableByName, tableByWinget, winInventoryFrom, wingetRowFor, writeStaging } from '../engine/programs';
import { entriesFromDump, oldProgramsPlan, registryFromHives, regValueFromDump } from '../engine/oldprograms';
import { dumpHive, Hive, REG_BINARY, REG_DWORD, REG_EXPAND_SZ, REG_QWORD, REG_SZ } from '../engine/regf';
import { buildHive, dw, HNode, sz } from './migrate-core-test';
import { MemoryRegistry, normKey, valueProblem } from '../engine/registry';
import { encodeProductKey } from '../engine/sysinfo';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`Programs test failed: ${msg}`);
};
const sha = (b: string | Buffer) => crypto.createHash('sha256').update(b).digest('hex');

export async function programsTests(root: string): Promise<void> {
  const defs = path.join(root, 'definitions');
  const fixtures = path.join(root, 'test', 'fixtures');
  const data = loadProgramData(defs);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-programs-'));
  try {
    verdicts(data, fixtures);
    appsAndWinget(defs, fixtures, data);
    await rules(data, tmp);
    learnMode(fixtures, tmp);
    pathRewriting();
    await copyAcross(tmp);
    await undoRecords(tmp);
    licences(defs, data);
    await endToEnd(data, tmp);
    oldDrive(data, tmp);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------

function sampleWindows(fixtures: string): { inv: Inventory; expect: Map<string, string | null>; appxExpect: Map<string, string> } {
  const f = JSON.parse(fs.readFileSync(path.join(fixtures, 'uninstall-entries.json'), 'utf8'));
  const rows = parseWingetList(fs.readFileSync(path.join(fixtures, 'winget-list.txt'), 'utf8'), ['Microsoft.VisualStudioCode', 'Mozilla.Firefox']);
  const inv = winInventoryFrom({ entries: f.entries, appx: f.appx, services: f.services, home: 'C:\\Users\\pat', user: 'pat', computer: 'OLD-PC' }, rows);
  return { inv, expect: new Map(f.entries.map((e: any) => [e.name, e.expect])), appxExpect: new Map(f.appx.map((a: any) => [storeTitle(a.name), a.expect])) };
}

function verdicts(data: ReturnType<typeof loadProgramData>, fixtures: string): void {
  const { inv, expect, appxExpect } = sampleWindows(fixtures);
  const progs = classifyWindows(inv, data);
  for (const [name, want] of expect) {
    const p = progs.find((x) => x.name === name);
    if (want === null) must(!p, `${name} is an update or hidden part and must not be listed`);
    else must(p && p.verdict === want, `${name} should be ${want}, got ${p?.verdict} (${p?.why})`);
  }
  for (const [title, want] of appxExpect) {
    const p = progs.find((x) => x.name === title);
    must(p && p.verdict === want, `Store app ${title} should be ${want}, got ${p?.verdict} (${p?.why})`);
  }
  for (const p of progs) {
    must(/^[A-Za-z0-9].*[.)]$/.test(p.why) && !/!/.test(p.why) && p.why.split(/(?<=\.) (?=[A-Z])/).length <= 3, `${p.name}: the reason must be plain sentences ending in a full stop: "${p.why}"`);
    if (p.verdict === 'manual') must(!!p.after, `${p.name}: a manual verdict must say what to do on the new computer`);
    for (const t of [p.before, p.after]) if (t) must(!/!/.test(t) && /[.)]$/.test(t.trim()), `${p.name}: before and after are plain sentences: "${t}"`);
  }
  const by = (n: string) => progs.find((x) => x.name === n)!;
  must(by('Mozilla Firefox (x64 en-US)').install?.pkg === 'Mozilla.Firefox' && by('Mozilla Firefox (x64 en-US)').install?.how === 'exact', 'Firefox must reinstall by winget\'s own id');
  must(by('Google Chrome').install?.available === '131.0.6778.109' && /131\.0\.6778\.109/.test(by('Google Chrome').why), 'the version note must name the newer version winget installs');
  must(by('Zoom Workplace (64-bit)').install?.pkg === 'Zoom.Zoom', 'a per-account program (HKCU) must match its winget row by name');
  must(by('QuickBooks Desktop Pro 2023').license === 'quickbooks' && by('Microsoft 365 - en-us').license === 'office-365', 'licensed programs must name their licence');
  must(by('Malwarebytes version 5.2.4.155').kind === 'security' && by('NordVPN').kind === 'vpn' && by('Backblaze').kind === 'backup' && by('Microsoft SQL Server 2019 (64-bit)').kind === 'server', 'security, VPN, backup and server software must be manual, by kind');
  must(by('Acme Sync Agent').kind === 'service' && by('OldCad Viewer 2.1').kind === 'msi', 'a program with a service, or installed by Windows Installer, with no installer source must be manual');
  must(by('FileZilla 3.68.1').verdict === 'copy' && by('MusicBee 3.5').verdict === 'copy', 'portable programs with no installer source must be copy candidates');
  must(by('Notepad++ (64-bit x64)').rules.includes('notepadpp') && by('Steam').rules.includes('steam') && by('7-Zip 24.08 (x64)').rules.includes('7zip'), 'programs must link to their settings rules');
  must(by('TeamViewer').kind === 'remote', 'remote-control programs must be manual');

  // The report section: every line that can be ticked is a numbered slot with the same id as the item it sends.
  const reg = new Map([['remote-desktop', [{ locId: (data.rules.find((r) => r.id === 'remote-desktop')!.registry ?? [])[0].id, dumps: [{ key: 'HKCU\\Software\\Microsoft\\Terminal Server Client\\Default', values: [{ n: 'MRU0', t: 'String' as const, d: 'server1' }] }], truncated: false }]]]);
  const plan = buildProgramsPlan({ inv, data, env: null, technician: false, registry: reg });
  const sec = planReportSection(plan);
  must(sec.id === 'programs' && sec.title === 'Programs' && sec.items[0].id === 'prog-0' && sec.items[0].selected, 'the section must be "programs", "Programs", with the list first and ticked');
  const tickable = sec.items.filter((i) => i.verdict === 'move' || i.verdict === 'reinstall' || i.verdict === 'copy');
  must(tickable.every((i) => SLOT_ITEM.test(i.id)) && new Set(sec.items.map((i) => i.id)).size === sec.items.length && plan.slots.every((s) => s.row.id === slotItem(s.n)), 'every tickable line must be a slot "prog-<n>", each id once');
  const item = (id: string) => sec.items.find((i) => i.id === id);
  must(item(`program:${by('FileZilla 3.68.1').id}`)?.verdict === 'manual' && /Technician mode/.test(item(`program:${by('FileZilla 3.68.1').id}`)!.detail), 'without Technician mode a copy candidate must be a line without a tick that says so');
  must(sec.items.filter((i) => i.verdict === 'manual' || i.verdict === 'skip').every((i) => !i.selected), 'manual and skip lines are never ticked');
  must(!sec.items.some((i) => i.verdict === 'skip' && i.id.startsWith('program:')) && /Visual C\+\+/.test(item('left-behind')?.technical ?? ''), 'what stays behind must be one line, with the programs listed in its technical detail');
  must(sec.items.some((i) => /Remote Desktop/.test(i.name) && SLOT_ITEM.test(i.id) && i.selected && /Only for Windows/.test(i.detail)), 'registry settings of a part of Windows (Remote Desktop) must be offered, ticked');
  must(/Moving to another kind of computer: .*instead/.test(sec.items.find((i) => /Notepad\+\+/.test(i.name) && i.verdict === 'reinstall')?.detail ?? ''), 'a program missing on other systems must name its replacement there');
  // Technician mode: a copy candidate with its check becomes slots for its folder and each of its own folders, never ticked.
  const fz = by('FileZilla 3.68.1');
  const check: CopyCheck = { plan: { folder: 'C:\\Program Files\\FileZilla FTP Client' }, folderBytes: 1000, folderFiles: 3, refusals: [], items: [{ spec: { id: '', label: 'FileZilla: program folder', root: 'C:\\Program Files\\FileZilla FTP Client' }, part: 'program' }, { spec: { id: '', label: 'FileZilla: AppData\\FileZilla', root: 'C:\\Users\\pat\\AppData\\Roaming\\FileZilla' }, part: 'APPDATA|FileZilla' }] };
  const tplan = buildProgramsPlan({ inv, data, env: null, technician: true, registry: new Map(), copies: new Map([[fz.id, check]]) });
  const copyRows = tplan.slots.filter((s) => s.kind === 'copy');
  must(copyRows.length === 2 && copyRows.every((s) => s.row.verdict === 'copy' && !s.row.selected) && tplan.copies[0].items.map((i) => i.slot).join() === copyRows.map((s) => s.n).join(), 'a program copied across must be one slot per folder, unticked, and its plan must name them');
  const refused = buildProgramsPlan({ inv, data, env: null, technician: true, registry: new Map(), copies: new Map([[fz.id, { ...check, refusals: ['It runs as a Windows service (X).'] }]]) });
  must(!refused.slots.some((s) => s.kind === 'copy') && /cannot be copied across: It runs as a Windows service/.test(refused.notes.find((n) => n.id === `program:${fz.id}`)?.detail ?? ''), 'a refused copy must be a line done by hand that says why');
  // More lines than slots: the rest are listed to move another time, never lost silently.
  const many: Inventory = { platform: 'linux', computer: 'big', user: 'u', home: '/home/u', linux: { manager: 'apt', packages: Array.from({ length: PROGRAM_SLOTS + 20 }, (_, i) => ({ name: `org.example.App${i}`, title: `App ${i}`, version: '1', via: 'flatpak' as const })) } };
  const mp2 = buildProgramsPlan({ inv: many, data, env: null, technician: false, registry: new Map() });
  must(mp2.slots.length === PROGRAM_SLOTS && mp2.slots.every((s) => s.n < PROGRAM_SLOTS) && mp2.notes.filter((n) => n.id.startsWith('full:')).length === 21, `slots must stop at ${PROGRAM_SLOTS} and the rest be listed: ${mp2.slots.length} slots, ${mp2.notes.filter((n) => n.id.startsWith('full:')).length} left`);

  // Between systems: the same app where it exists, the replacement where it does not.
  const mac = classifyWindows(inv, data, { target: 'darwin' });
  const m = (n: string) => mac.find((x) => x.name === n)!;
  must(m('Mozilla Firefox (x64 en-US)').install?.pkg === 'cask:firefox' && m('Mozilla Firefox (x64 en-US)').install?.manager === 'brew', 'Windows to Mac: Firefox must install from Homebrew');
  must(m('7-Zip 24.08 (x64)').install?.pkg === 'sevenzip', 'Windows to Mac: 7-Zip must install from Homebrew');
  must(m('Notepad++ (64-bit x64)').verdict === 'manual' && /TextEdit/.test(m('Notepad++ (64-bit x64)').why), `Windows to Mac: Notepad++ must suggest its replacement: ${m('Notepad++ (64-bit x64)').why}`);
  must(m('MusicBee 3.5').verdict === 'manual', 'a copy candidate cannot be copied to another system');
  must(m('Malwarebytes version 5.2.4.155').verdict === 'manual', 'security software stays manual between systems');
  const lin = classifyWindows(inv, data, { target: 'linux', targetManager: 'apt' });
  must(lin.find((x) => x.name === 'Mozilla Firefox (x64 en-US)')?.install?.manager === 'apt', 'Windows to Linux: Firefox must install with the distribution\'s manager');
  const pnet = classify({ platform: 'win32', computer: 'x', user: 'x', home: 'C:\\Users\\x', win: { entries: [{ key: 'pdn', hive: 'HKLM', wow: false, name: 'paint.net', version: '5.1', publisher: 'dotPDN LLC', location: 'C:\\Program Files\\paint.net', icon: '', uninstallCmd: '', system: 0, msi: 1, parent: '', release: '', size: 0 }], appx: [], services: [], winget: null } }, data, { target: 'linux', targetManager: 'apt' })[0];
  must(pnet.verdict === 'reinstall' && pnet.install?.pkg === 'pinta' && /Pinta/.test(pnet.why) && !!pnet.replacement, `Windows to Linux: Paint.NET must offer Pinta, installed when ticked: ${pnet.why}`);
  must(replacementFor('Microsoft Visio Professional 2019', 'win32', 'darwin', data.equivalents)?.name === 'Visio or Project', 'the equivalents list must answer for Mac targets');
  must(replacementFor('Pages', 'darwin', 'win32', data.equivalents)?.app === 'libreoffice', 'Mac programs must have Windows replacements');
  must(!replacementFor('Kate', 'win32', 'linux', data.equivalents), 'Linux-only equivalents must not match Windows programs (Switch to Linux)');

  // macOS and Linux.
  const macInv: Inventory = { platform: 'darwin', computer: 'mac', user: 'ann', home: '/Users/ann', mac: { apps: [
    { name: 'Firefox', path: '/Applications/Firefox.app', bundle: 'org.mozilla.firefox', version: '133.0', store: false, extension: false },
    { name: 'Pages', path: '/Applications/Pages.app', bundle: 'com.apple.iWork.Pages', version: '14.2', store: true, extension: false },
    { name: 'Safari', path: '/Applications/Safari.app', bundle: 'com.apple.Safari', version: '18.1', store: false, extension: false },
    { name: 'NordVPN', path: '/Applications/NordVPN.app', bundle: 'com.nordvpn.macos', version: '8', store: false, extension: false },
    { name: 'SnapClean', path: '/Applications/SnapClean.app', bundle: 'com.x.snap', version: '1', store: false, extension: true },
    { name: 'VLC', path: '/Applications/VLC.app', bundle: 'org.videolan.vlc', version: '3.0.21', store: false, extension: false },
    { name: 'Xcode', path: '/Applications/Xcode.app', bundle: 'com.apple.dt.Xcode', version: '26.6', store: false, extension: false },
    { name: 'Microsoft Edge', path: '/Applications/Microsoft Edge.app', bundle: 'com.microsoft.edgemac', version: '158.0', store: false, extension: false },
    { name: 'Calculator', path: '/System/Applications/Calculator.app', bundle: 'com.apple.calculator', version: '11.0', store: false, extension: false },
  ], casks: [{ name: 'firefox', version: '133.0' }], formulae: [] } };
  const mp = classifyMac(macInv, data);
  const mv = (n: string) => mp.find((x) => x.name === n)!;
  must(mv('Firefox').install?.how === 'exact' && mv('VLC').install?.how === 'table' && mv('Safari').verdict === 'skip' && mv('Pages').verdict === 'manual' && mv('NordVPN').verdict === 'manual' && mv('SnapClean').kind === 'driver', `Mac verdicts wrong: ${mp.map((p) => `${p.name}=${p.verdict}/${p.kind}`).join(', ')}`);
  must(mv('Calculator').verdict === 'skip' && mv('Xcode').verdict === 'manual' && mv('Microsoft Edge').verdict === 'reinstall', `Apple apps outside macOS and Windows parts on a Mac judged wrong: ${['Calculator', 'Xcode', 'Microsoft Edge'].map((n) => `${n}=${mv(n).verdict}`).join(', ')}`);
  must(mv('VLC').rules.includes('vlc'), 'Mac apps must link to their settings rules');
  const toWin = classifyMac(macInv, data, { target: 'win32' });
  must(toWin.find((x) => x.name === 'Pages')?.install?.pkg === 'TheDocumentFoundation.LibreOffice', 'Mac to Windows: Pages must offer LibreOffice');
  const linInv: Inventory = { platform: 'linux', computer: 'l', user: 'u', home: '/home/u', linux: { manager: 'apt', packages: [
    { name: 'vlc', title: 'VLC media player', version: '3.0.20', via: 'apt' },
    { name: 'org.gimp.GIMP', title: 'GNU Image Manipulation Program', version: '2.10.38', via: 'flatpak' },
    { name: 'rhythmbox', title: 'Rhythmbox', version: '3.4', via: 'apt' },
    { name: 'spotify', title: 'spotify', version: '1.2', via: 'snap' },
    { name: 'google-chrome-stable', title: 'Google Chrome', version: '158.0', via: 'apt' },
    { name: 'microsoft-edge-stable', title: 'Microsoft Edge', version: '158.0', via: 'apt' },
    { name: 'anydesk', title: 'AnyDesk', version: '6.3', via: 'apt' },
  ] } };
  const lp = classifyLinux(linInv, data, { targetManager: 'dnf' });
  must(lp.find((p) => p.name === 'VLC media player')?.install?.manager === 'dnf' && lp.find((p) => p.name === 'GNU Image Manipulation Program')?.install?.manager === 'flatpak', 'Linux to another distribution must use the new manager or Flatpak');
  must(lp.find((p) => p.name === 'spotify')?.install?.pkg === 'com.spotify.Client', 'a Snap MendKit knows must install its Flatpak');
  const lv = (n: string) => lp.find((p) => p.name === n);
  must(lv('Google Chrome')?.install?.pkg === 'com.google.Chrome' && lv('Microsoft Edge')?.install?.pkg === 'com.microsoft.Edge' && lv('AnyDesk')?.verdict === 'manual' && !lv('AnyDesk')?.install, `packages from a maker's own source must not be reinstalled by name: ${['Google Chrome', 'Microsoft Edge', 'AnyDesk'].map((n) => `${n}=${lv(n)?.verdict}/${lv(n)?.install?.pkg}`).join(', ')}`);
  const lw = classifyLinux(linInv, data, { target: 'win32' });
  must(lw.find((p) => p.name === 'Rhythmbox')?.replacement?.name === 'Music player', 'Linux to Windows: Rhythmbox must suggest a replacement');
  console.log(`programs: ${progs.length} sample Windows programs and Store apps sorted (reinstall, copy, manual, skip), plus Mac, Linux and between systems OK`);
}

function appsAndWinget(defs: string, fixtures: string, data: ReturnType<typeof loadProgramData>): void {
  const apps = loadApps(defs);
  must(storeTitle('Microsoft.MicrosoftEdge.Stable') === 'Edge (Stable)' && storeTitle('Microsoft.WindowsCalculator') === 'Windows Calculator' && storeTitle('Microsoft.Winget.Source') === 'Winget (Source)', 'Store package names must read as titles');
  must(apps.length >= 100, `the app table should cover well beyond 31 apps (has ${apps.length})`);
  const seen = new Map<string, string>();
  for (const a of apps) {
    for (const w of [a.winget, ...(a.wingetAlso ?? []), a.msstore].filter(Boolean) as string[]) {
      must(!seen.has(w.toLowerCase()), `winget id ${w} is listed for both ${seen.get(w.toLowerCase())} and ${a.id}`);
      seen.set(w.toLowerCase(), a.id);
    }
    must(a.winget || a.msstore || a.brew || a.apt || a.flatpak || a.dnf || a.pacman || a.id === 'musicbee', `${a.id} has no installer source`);
  }
  const rows = parseWingetList(fs.readFileSync(path.join(fixtures, 'winget-list.txt'), 'utf8'), ['Microsoft.VisualStudioCode']);
  must(rows.length === 16, `winget list read ${rows.length} rows`);
  const r = (n: string) => rows.find((x) => x.name === n)!;
  must(r('Google Chrome').available === '131.0.6778.109' && r('Google Chrome').source === 'winget' && r('7-Zip 24.08 (x64)').available === '', 'winget list columns read wrongly');
  must(r('Visual Studio Code').id === 'Microsoft.VisualStudioCode', 'a cut-short winget id must be completed from winget export');
  must(r('FileZilla 3.68.1').id === 'ARP\\Machine\\X64\\FileZilla Client' && r('FileZilla 3.68.1').source === '', 'ARP rows must keep their id and have no source');
  must(r('Spotify Music').source === 'msstore', 'Store rows must keep their source');
  const three = parseWingetList('Name           Id            Version\r\n-------------------------------------\r\nSome App       Some.App      1.2.3\r\n');
  must(three.length === 1 && three[0].id === 'Some.App' && three[0].version === '1.2.3' && !three[0].source, 'a three-column winget list must be read');
  const four = parseWingetList('Name       Id          Version  Source\r\n----------------------------------------\r\nSome App   Some.App    1.2.3    winget\r\n');
  must(four[0].source === 'winget' && four[0].available === '', 'a four-column list ending in Source must be read');
  must(wingetRowFor({ key: 'FileZilla Client', name: 'FileZilla 3.68.1', version: '3.68.1' }, rows)?.id.startsWith('ARP\\'), 'an uninstall entry must find its ARP row by key');
  must(wingetRowFor({ key: '{x}', name: 'Microsoft Visual C++ 2015-2022 Redistributable (x64) - 14.40.33810', version: '14.40.33810.0' }, rows)?.id === 'Microsoft.VCRedist.2015+.x64', 'a cut-short name must still find its row');
  must(tableByWinget('GIMP.GIMP.3', apps)?.id === 'gimp' && tableByWinget('Python.Python.3.12', apps)?.id === 'python3' && tableByWinget('9NKSQGP7F2NH', apps)?.id === 'whatsapp', 'versioned and Store ids must match their app');
  must(!tableByWinget('Mozilla.FirefoxDeveloperEdition', apps), 'exact matching only: Mozilla.FirefoxDeveloperEdition is not Firefox');
  must(fromWinget({ Sources: [{ Packages: [{ PackageIdentifier: 'GIMP.GIMP.2' }] }] }, apps).apps[0] === 'gimp', 'winget export must match the extra ids');
  for (const [name, id] of [['Notepad++ (64-bit x64)', 'notepadpp'], ['Steam', 'steam'], ['VLC media player', 'vlc'], ['Microsoft Edge', 'edge'], ['Microsoft Edge WebView2 Runtime', undefined], ['Steam Link', undefined], ['GIMP 2.10.38', 'gimp'], ['Opera Stable 115.0', 'opera']] as const) {
    must(tableByName(name, apps)?.id === id, `"${name}" matched ${tableByName(name, apps)?.id} by name, expected ${id}`);
  }
  must(exportedIds({ Sources: [{ Packages: [{ PackageIdentifier: 'A.B' }, { PackageIdentifier: 'C.D' }] }] }).join() === 'A.B,C.D', 'winget export ids read wrongly');
  must(data.kinds.every((k) => k.names.every((n) => new RegExp(n, 'i'))), 'every program kind pattern must be valid');
  console.log(`app table: ${apps.length} apps, every winget id unique and exact; winget list and export read, including cut-short names and ids OK`);
}

async function rules(data: ReturnType<typeof loadProgramData>, tmp: string): Promise<void> {
  must(data.rules.length >= 50, `settings rules for the common programs (has ${data.rules.length})`);
  const winEnv: PathEnv = { platform: 'win32', home: 'C:\\Users\\pat', appData: 'C:\\Users\\pat\\AppData\\Roaming', localAppData: 'C:\\Users\\pat\\AppData\\Local', programData: 'C:\\ProgramData', public: 'C:\\Users\\Public', documents: 'C:\\Users\\pat\\Documents', programFiles: 'C:\\Program Files', programFilesX86: 'C:\\Program Files (x86)' };
  let paths = 0;
  for (const r of data.rules) {
    must(!ruleProblems(r).length, ruleProblems(r).join('; '));
    for (const l of r.files ?? []) {
      for (const p of ['win32', 'darwin', 'linux'] as const) {
        for (const t of locPaths(l, p)) {
          paths++;
          must(!templateProblems(t, p).length, `${r.id}: ${templateProblems(t, p).join('; ')}`);
          const env = p === 'win32' ? winEnv : { platform: p, home: p === 'darwin' ? '/Users/pat' : '/home/pat' };
          const full = expandTemplate(t, env as PathEnv);
          must(full && (p === 'win32' ? /^[A-Z]:\\/.test(full) : full.startsWith(env.home)), `${r.id}: ${t} does not expand to a full path`);
          for (const store of KNOWN_STORES[p]) {
            const s = expandTemplate(store, env as PathEnv)!.toLowerCase();
            must(!full!.toLowerCase().startsWith(s) && !s.startsWith(full!.toLowerCase().replace(/\*.*$/, '') + (p === 'win32' ? '\\' : '/')), `${r.id}: ${t} reaches the password store ${store}`);
          }
          if (l.kind !== 'data') must(!['%PROGRAMFILES%', '%PROGRAMFILES(X86)%'].some((v) => t.toUpperCase().startsWith(v)), `${r.id}: settings never go into Program Files (only data a built-in rule names)`);
        }
      }
    }
    for (const g of r.registry ?? []) must(/^(HKCU\\Software|HKLM\\SOFTWARE)\\/i.test(normKey(g.key) ?? ''), `${r.id}: ${g.key} must be under HKCU\\Software or HKLM\\SOFTWARE`);
  }
  // The checks themselves catch bad rules.
  const bad = (r: Partial<SettingsRule>) => ruleProblems({ id: 'x', name: 'X', detect: { win32: { arp: ['^X'] } }, compat: { rule: 'any' }, files: [], note: 'n.', ...r } as SettingsRule);
  must(bad({ files: [{ id: 'a', label: 'a', win32: '%APPDATA%\\Microsoft\\Credentials' }] }).length > 0, 'a rule reaching Credential Manager must be refused');
  must(bad({ files: [{ id: 'a', label: 'a', linux: '~/.mozilla/firefox' }] }).length > 0, 'a rule reaching the Firefox profiles (passwords) must be refused');
  must(bad({ files: [{ id: 'a', label: 'a', win32: '%APPDATA%\\Thing', only: ['logins.json'] }] }).length > 0, 'a rule naming a password file must be refused');
  must(bad({ files: [{ id: 'a', label: 'a', win32: 'C:\\Thing' }] }).length > 0 && bad({ files: [{ id: 'a', label: 'a', win32: '%APPDATA%\\..\\x' }] }).length > 0 && bad({ files: [{ id: 'a', label: 'a', win32: '%APPDATA%' }] }).length > 0, 'paths without a variable, with .. or too wide must be refused');
  must(bad({ registry: [{ id: 'a', label: 'a', key: 'HKLM\\SYSTEM\\CurrentControlSet' }] }).length > 0 && bad({ registry: [{ id: 'a', label: 'a', key: 'HKCU\\Software\\Microsoft' }] }).length > 0 && bad({ registry: [{ id: 'a', label: 'a', key: 'HKCU\\Software\\X\\Credentials' }] }).length > 0, 'wide, system and credential registry keys must be refused');
  for (const n of ['logins.json', 'key4.db', 'Cookies', 'Login Data', 'token.json', 'accessToken.dat', 'id_rsa', 'vault.kdbx', 'server.pfx', 'service worker', 'Local Storage', 'credentials.json', 'auth.json', 'rarreg.key', 'License.sublime_license', 'passwords.txt']) must(SECRET_FILE.test(n), `${n} must count as a secret`);
  for (const n of ['config.xml', 'session.xml', 'KeePass.config.xml', 'keepassxc.ini', 'Passes', 'compass.json', 'plum.sqlite', 'Sessions', 'vlcrc']) must(!SECRET_FILE.test(n), `${n} must not count as a secret`);
  for (const n of ['Password', 'ProxyPassword', 'TunnelPassword', 'AuthToken', 'LicenseKey', 'SerialNumber', 'ApiKey', 'StreamKey']) must(SECRET_VALUE.test(n), `registry value ${n} must count as a secret`);
  for (const n of ['UserName', 'HostName', 'PublicKeyFile', 'WindowPos', 'Language']) must(!SECRET_VALUE.test(n), `registry value ${n} must be moved`);

  // No credential store is collected, even when it sits inside a settings folder: every rule that has a Linux or
  // Mac path is collected from a planted home folder holding settings and secrets side by side.
  for (const p of ['linux', 'darwin'] as const) {
    const home = path.join(tmp, `home-${p}`);
    const env: PathEnv = { platform: p, home };
    const rulesHere = data.rules.filter((r) => (r.files ?? []).some((l) => locPaths(l, p).length));
    for (const r of rulesHere) {
      for (const l of r.files ?? []) {
        const t = locPaths(l, p)[0];
        if (!t) continue;
        const target = targetFromTemplate(t, env, (t.match(/\*/g) ?? []).map((_, i) => `v${i + 1}`))!;
        if (/\.[a-z]+$/i.test(path.basename(target)) && !l.only) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, 'x');
          continue;
        }
        fs.mkdirSync(path.join(target, 'sub', 'Cache'), { recursive: true });
        for (const f of [...(l.only ?? ['settings.ini']), 'logins.json', 'token.json', 'Cookies', 'db.kdbx', 'app.log']) fs.writeFileSync(path.join(target, f), f);
        fs.writeFileSync(path.join(target, 'sub', 'auth.json'), 'secret');
        fs.writeFileSync(path.join(target, 'sub', 'Cache', 'x'), 'cache');
      }
    }
    const units = planCollection(rulesHere, env);
    must(units.length >= rulesHere.length - 2, `${p}: rules found ${units.length} places in the planted home`);
    for (const u of units) {
      if (u.isFile) continue;
      for (const s of ['logins.json', 'token.json', 'Cookies', 'db.kdbx', 'auth.json']) must(u.exclude.includes(s), `${p} ${u.ruleId}/${u.locId}: ${s} is not left out (${u.exclude.join(', ')})`);
      if (u.kind === 'settings') must(u.exclude.includes('Cache') && u.exclude.includes('app.log'), `${p} ${u.ruleId}: caches and logs must be left out`);
    }
  }
  // Windows templates resolve, with * parts kept for the new computer.
  const fake: Record<string, string[]> = { 'C:\\Users\\pat\\AppData\\Roaming\\GIMP': ['2.10', '3.0'], 'C:\\Users\\pat\\AppData\\Roaming\\Microsoft\\Office': ['MSO1033.acl', 'MSO1036.acl', 'Recent'], 'C:\\Users\\pat\\AppData\\Roaming\\Adobe': ['Adobe Photoshop 2024', 'Acrobat'], 'C:\\Users\\pat\\AppData\\Roaming\\Adobe\\Adobe Photoshop 2024': ['Presets'] };
  const exists = (p: string) => !!fake[p] || Object.entries(fake).some(([d, n]) => n.some((x) => path.win32.join(d, x) === p));
  const hits = resolveTemplate('%APPDATA%\\GIMP\\*', winEnv, (p) => fake[p] ?? [], exists);
  must(hits.map((h) => h.parts[0]).join() === '2.10,3.0', `GIMP version folders not found: ${JSON.stringify(hits)}`);
  must(resolveTemplate('%APPDATA%\\Microsoft\\Office\\*.acl', winEnv, (p) => fake[p] ?? [], exists).length === 2, 'AutoCorrect lists must be found by pattern');
  must(resolveTemplate('%APPDATA%\\Adobe\\Adobe Photoshop *\\Presets', winEnv, (p) => fake[p] ?? [], exists)[0]?.parts[0] === 'Adobe Photoshop 2024', 'Photoshop presets must be found per version');
  must(targetFromTemplate('%APPDATA%\\GIMP\\*', { ...winEnv, home: 'C:\\Users\\ann', appData: 'C:\\Users\\ann\\AppData\\Roaming' }, ['3.0']) === 'C:\\Users\\ann\\AppData\\Roaming\\GIMP\\3.0', 'a * part must be filled in on the new computer');
  must(targetFromTemplate('%APPDATA%\\GIMP\\*', winEnv, ['..']) === null && targetFromTemplate('%APPDATA%\\GIMP\\*', winEnv, ['a\\b']) === null, 'a name from the old computer must not leave the folder');
  must(targetAllowed('C:\\Users\\pat\\AppData\\Roaming\\x', winEnv) && targetAllowed('C:\\ProgramData\\x', winEnv) && !targetAllowed('C:\\Windows\\System32\\x', winEnv) && !targetAllowed('C:\\Program Files\\x', winEnv) && !targetAllowed('D:\\x', winEnv) && !targetAllowed('C:\\Users\\pat\\..\\bob\\x', winEnv), 'restore targets must stay in the user\'s folders and ProgramData');

  // Registry settings: secrets never read, even in a rule's own key.
  const reg = new MemoryRegistry();
  reg.set('HKCU\\Software\\SimonTatham\\PuTTY\\Sessions\\server', { n: 'HostName', t: 'String', d: 'example.org' });
  reg.set('HKCU\\Software\\SimonTatham\\PuTTY\\Sessions\\server', { n: 'ProxyPassword', t: 'String', d: 'hunter2' });
  reg.set('HKCU\\Software\\SimonTatham\\PuTTY\\Sessions\\server', { n: 'PublicKeyFile', t: 'String', d: 'C:\\Users\\pat\\key.ppk' });
  reg.set('HKCU\\Software\\SimonTatham\\PuTTY\\Credentials', { n: 'x', t: 'String', d: 'y' });
  reg.set('HKCU\\Software\\SimonTatham\\PuTTY\\SshHostKeys', { n: 'ssh-ed25519@22:example.org', t: 'String', d: '0xabc' });
  const putty = data.rules.find((r) => r.id === 'putty')!;
  const read = await readRuleRegistry(putty, reg);
  const vals = read.flatMap((g) => g.dumps.flatMap((d) => d.values.map((v) => `${d.key}\\${v.n}`)));
  must(vals.some((v) => /HostName$/.test(v)) && vals.some((v) => /PublicKeyFile$/.test(v)) && !vals.some((v) => /Password/.test(v)) && !vals.some((v) => /Credentials/.test(v)), `PuTTY: passwords and credential keys must never be read: ${vals.join(', ')}`);

  // Versions.
  const R = (rule: 'any' | 'newer-or-same' | 'same-major', min?: string) => ({ name: 'App', compat: { rule, min } });
  must(compatible(R('newer-or-same'), '8.6.9', '8.7').ok === true && compatible(R('newer-or-same'), '8.7', '8.6.9').ok === false, 'newer-or-same must refuse an older version here');
  must(compatible(R('same-major'), '3.0.20', '3.0.21').ok === true && compatible(R('same-major'), '2.2.8', '3.0.21').ok === false, 'same-major must refuse another main version');
  must(compatible(R('any'), '2.10', '3.0').ok === true && compatible(R('newer-or-same'), '', '3.0').ok === null && compatible(R('same-major', '15'), '16.0', '14.0.7').ok === false, 'any, unknown versions and minimum versions');
  must(compatible(R('newer-or-same'), '6.2.11 (49370)', '6.2.11 (49370)').ok === true && /Same version/.test(compatible(R('newer-or-same'), '1.2', '1.2.0').why), 'versions with words around them are compared by their numbers');
  for (const r of data.rules) must(compatible(r, '1.0', '1.0').ok !== false || !!r.compat.min, `${r.id}: the same version must be accepted`);

  // Cleaners: FileZilla keeps the sites and loses the passwords.
  const fz = '<FileZilla3>\n<Servers>\n<Server>\n<Host>ftp.example.org</Host>\n<Logontype>1</Logontype>\n<User>pat</User>\n<Pass encoding="base64">aHVudGVyMg==</Pass>\n</Server>\n<Server><Host>b</Host><Logontype>4</Logontype><Pass/><Account>acct</Account></Server>\n</Servers>\n<Setting name="Proxy password">secret</Setting>\n</FileZilla3>\n';
  const clean = SANITIZERS.filezilla(fz);
  must(!/<Pass/.test(clean) && !/hunter|aHVudGVy|>secret</.test(clean) && (clean.match(/<Logontype>2<\/Logontype>/g) ?? []).length === 2 && /ftp\.example\.org/.test(clean) && /<User>pat<\/User>/.test(clean), `FileZilla cleaner wrong:\n${clean}`);
  must(SANITIZERS['ini-secrets']('[a]\nname=x\npassword=y\nWebUI\\Password_PBKDF2=z\nToken = t\n') === '[a]\nname=x\n', 'the INI cleaner must drop secret lines');
  must(!/pw|tok/.test(SANITIZERS['json-secrets']('{"a":1,"password":"pw","nested":{"authToken":"tok","b":[{"apiKey":"k"}]}}')), 'the JSON cleaner must drop secret properties');
  must(DEFAULT_EXCLUDE.includes('*.log') && matchName('*.log', 'App.LOG') && !matchName('*.log', 'app.log.txt'), 'patterns match whole names');
  console.log(`settings rules: ${data.rules.length} rules, ${paths} paths valid on their systems, none reaching a password store; secrets left out of planted folders and registry keys; versions and cleaners OK`);
}

function learnMode(fixtures: string, tmp: string): void {
  must(kernelKey('\\REGISTRY\\MACHINE\\SOFTWARE\\X', 'S-1') === 'HKLM\\SOFTWARE\\X' && kernelKey('\\REGISTRY\\USER\\S-1\\Software\\X', 'S-1') === 'HKCU\\Software\\X' && kernelKey('\\REGISTRY\\USER\\S-1_Classes\\.txt', 'S-1') === 'HKCU\\Software\\Classes\\.txt' && kernelKey('\\REGISTRY\\USER\\S-1-5-18\\Software\\X', 'S-1') === null && kernelKey('\\REGISTRY\\A\\{x}', 'S-1') === null, 'kernel registry names converted wrongly');
  must(dosPath('\\Device\\HarddiskVolume3\\Users\\x', { '\\Device\\HarddiskVolume3': 'C:' }) === 'C:\\Users\\x' && dosPath('\\Device\\HarddiskVolume33\\x', { '\\Device\\HarddiskVolume3': 'C:' }) === null && dosPath('\\Device\\Mup\\s\\x', {}) === null, 'kernel file names converted wrongly');
  const facts = parseEtwLines(fs.readFileSync(path.join(fixtures, 'learn-trace-windows.jsonl'), 'utf8').split('\n'));
  const key = (k: string) => facts.registry.find((a) => a.path.toLowerCase() === k.toLowerCase());
  must(key('HKCU\\Software\\Notepad++')?.read === 3 && key('HKCU\\Software\\Notepad++\\Settings')?.wrote === 2 && key('HKLM\\SOFTWARE\\Notepad++')?.read === 2, `registry accesses read wrongly: ${JSON.stringify(facts.registry)}`);
  must(!key('HKLM\\SOFTWARE\\Notepad++\\Plugins') && !facts.registry.some((a) => /S-1-5-18/.test(a.path)), 'failed opens and other accounts must be left out');
  const file = (p: string) => facts.files.find((a) => a.path.toLowerCase() === p.toLowerCase());
  must(file('C:\\Users\\pat\\AppData\\Roaming\\Notepad++\\config.xml')?.wrote === 1 && file('C:\\Users\\pat\\AppData\\Roaming\\Notepad++\\session.xml')?.wrote === 1 && file('D:\\Projects\\notes.md')?.read === 1 && !facts.files.some((a) => /Mup|fileserver/.test(a.path)), `file accesses read wrongly: ${JSON.stringify(facts.files)}`);
  const env: PathEnv = { platform: 'win32', home: 'C:\\Users\\pat', appData: 'C:\\Users\\pat\\AppData\\Roaming', localAppData: 'C:\\Users\\pat\\AppData\\Local', programData: 'C:\\ProgramData', public: 'C:\\Users\\Public', documents: 'C:\\Users\\pat\\Documents' };
  const res = summarizeLearn(facts, { platform: 'win32', env, name: 'Notepad++ (64-bit x64)', publisher: 'Notepad++ Team', installDir: 'C:\\Program Files\\Notepad++' });
  const pl = (p: string) => res.places.find((x) => x.place.toLowerCase() === p.toLowerCase());
  must(res.places[0].place === '%APPDATA%\\Notepad++' && res.places[0].wrote && res.places[0].named && res.places[0].savable, `the program's own settings folder must come first: ${JSON.stringify(res.places.map((p) => p.place))}`);
  must(pl('HKCU\\Software\\Notepad++')?.wrote && pl('HKLM\\SOFTWARE\\Notepad++') && pl('%PROGRAMDATA%\\Notepad++'), 'the program\'s keys and ProgramData folder must be found');
  must(pl('%APPDATA%\\SecretStore')?.savable === false, 'a folder that looks like a password store must not be savable');
  must(!res.places.some((p) => /Microsoft|NVIDIA|Classes|Temp|Windows|letter to bank|\.exe|langs\.model|Mup/i.test(p.place)), `system noise left in: ${res.places.map((p) => p.place).join(', ')}`);
  must(res.noise > 0, 'noise must be counted');
  const saved = ruleFromLearn({ name: 'Notepad++', platform: 'win32', places: res.places.filter((p) => p.savable), existing: ['my-notepad'] });
  must(!saved.problems.length && saved.rule.id === 'my-notepad-2' && saved.rule.files?.some((f) => f.win32 === '%APPDATA%\\Notepad++') && saved.rule.registry?.some((g) => g.key === 'HKCU\\Software\\Notepad++'), `a learned rule must be a valid rule: ${saved.problems.join('; ')} ${JSON.stringify(saved.rule)}`);
  must(new RegExp(saved.rule.detect.win32!.arp![0], 'i').test('Notepad++ (64-bit x64)'), 'a learned rule must detect the program by its name');
  // A real trace, recorded by the Windows check on a GitHub Windows machine: a tiny program that writes
  // HKCU\Software\MendKit Tiny\TinyApp and %APPDATA%\TinyApp\settings.ini (every event it caused, as the reader keeps them).
  const real = parseEtwLines(zlib.gunzipSync(fs.readFileSync(path.join(fixtures, 'learn-trace-windows-real.jsonl.gz'))).toString('utf8').split('\n'));
  const renv: PathEnv = { platform: 'win32', home: 'C:\\Users\\runneradmin', appData: 'C:\\Users\\runneradmin\\AppData\\Roaming', localAppData: 'C:\\Users\\runneradmin\\AppData\\Local', programData: 'C:\\ProgramData', public: 'C:\\Users\\Public', documents: 'C:\\Users\\runneradmin\\Documents' };
  const rres = summarizeLearn(real, { platform: 'win32', env: renv, name: 'TinyApp', publisher: 'MendKit Tiny', installDir: 'C:\\mk-programs\\old\\TinyApp' });
  const rp = (p: string) => rres.places.find((x) => x.place.toLowerCase() === p.toLowerCase());
  must(real.events > 1000 && rp('%APPDATA%\\TinyApp')?.wrote && rp('%APPDATA%\\TinyApp')?.savable && rres.places.some((x) => /^HKCU\\Software\\MendKit Tiny(\\TinyApp)?$/i.test(x.place) && x.wrote) && rp('C:\\mk-programs\\old\\TinyApp')?.savable === false, `the recorded Windows trace was read wrongly: ${JSON.stringify(rres.places.map((x) => `${x.place} ${x.wrote ? 'wrote' : 'read'}${x.savable ? '' : ' unsavable'}`))}`);
  must(rres.places.length <= 4 && !rres.places.some((x) => /Microsoft|Windows|Nls|Temp|assembly|\.dll/i.test(x.place)) && rres.noise > 100, `the recorded Windows trace kept system noise: ${rres.places.map((x) => x.place).join(', ')} (noise ${rres.noise})`);
  const st = parseStrace(fs.readFileSync(path.join(fixtures, 'strace-vlc.txt'), 'utf8'));
  must(st.find((a) => a.path === '/home/pat/.local/share/vlc/ml.xspf')?.wrote && st.find((a) => a.path === '/home/pat/.config/vlc/vlcrc')?.read && !st.some((a) => /\.cache\/vlc\/art/.test(a.path)), `strace read wrongly: ${JSON.stringify(st)}`);
  const lres = summarizeLearn({ registry: [], files: st, events: 0 }, { platform: 'linux', env: { platform: 'linux', home: '/home/pat' }, name: 'VLC media player', publisher: '' });
  must(lres.places.map((p) => p.place).slice(0, 2).sort().join() === '~/.config/vlc,~/.local/share/vlc' && !lres.places.some((p) => /fontconfig|recently-used|lib/.test(p.place)) && lres.places.find((p) => p.place === '~/.local/share/keyrings')?.savable === false, `Linux learn results wrong: ${JSON.stringify(lres.places)}`);
  const lin = ruleFromLearn({ name: 'VLC', platform: 'linux', places: lres.places.filter((p) => p.savable), existing: [] });
  must(!lin.problems.length, `a learned Linux rule must be valid: ${lin.problems.join('; ')}`);
  // Mac and Linux without strace: what changed while the program ran.
  const d = path.join(tmp, 'watch');
  fs.mkdirSync(path.join(d, 'App'), { recursive: true });
  fs.writeFileSync(path.join(d, 'App', 'a.plist'), '1');
  fs.writeFileSync(path.join(d, 'other'), '1');
  const before = snapshot([d]);
  fs.writeFileSync(path.join(d, 'App', 'b.plist'), '2');
  fs.utimesSync(path.join(d, 'App', 'a.plist'), new Date(), new Date(Date.now() + 5000));
  const ch = changedFiles(before, snapshot([d])).map((a) => path.basename(a.path)).sort();
  must(ch.join() === 'a.plist,b.plist', `changed files wrong: ${ch}`);
  must(etwStartArgs('C:\\t\\x.etl', 'C:\\t\\p.txt').includes('-ets') && /^\{70EB4F03/i.test(providersFile()) && providersFile().split('\r\n').filter(Boolean).length === 2 && straceArgs('/t/o', '/usr/bin/vlc').join(' ') === '-f -qq -y -e trace=%file -o /t/o -- /usr/bin/vlc', 'trace commands built wrongly');
  console.log(`learn mode: sample trace read (${facts.events} events: ${facts.registry.length} keys, ${facts.files.length} files), system noise left out (${res.noise}); real Windows trace (${real.events} events) reduced to ${rres.places.length} places, saved as a valid rule; strace and changed-files OK`);
}

function pathRewriting(): void {
  const m = homePathMap({ from: 'win32', to: 'win32', fromHome: 'C:\\Users\\Ann', toHome: 'C:\\Users\\ann.smith' });
  const t = rewriteText('a=C:\\Users\\Ann\\Documents\\x.txt\nb="C:/Users/ANN/Music"\nc={"p":"C:\\\\Users\\\\Ann\\\\Pictures"}\nd=C:\\Users\\Anna\\x\ne=C:\\Users\\Ann\n', m);
  must(t.text === 'a=C:\\Users\\ann.smith\\Documents\\x.txt\nb="C:/Users/ann.smith/Music"\nc={"p":"C:\\\\Users\\\\ann.smith\\\\Pictures"}\nd=C:\\Users\\Anna\\x\ne=C:\\Users\\ann.smith\n' && t.count === 4, `same-system rewrite wrong (${t.count}):\n${t.text}`);
  const mac = homePathMap({ from: 'win32', to: 'darwin', fromHome: 'C:\\Users\\Ann', toHome: '/Users/ann' });
  must(rewriteText('file=C:\\Users\\Ann\\Videos\\clip one.mp4\n', mac).text === 'file=/Users/ann/Movies/clip one.mp4\n', `Windows to Mac wrong: ${rewriteText('file=C:\\Users\\Ann\\Videos\\clip one.mp4\n', mac).text}`);
  must(rewriteText('{"f":"C:\\\\Users\\\\Ann\\\\Documents\\\\a\\\\b.txt"}', mac).text === '{"f":"/Users/ann/Documents/a/b.txt"}', `escaped JSON to Mac wrong: ${rewriteText('{"f":"C:\\\\Users\\\\Ann\\\\Documents\\\\a\\\\b.txt"}', mac).text}`);
  const back = homePathMap({ from: 'darwin', to: 'win32', fromHome: '/Users/ann', toHome: 'C:\\Users\\Ann' });
  must(rewriteText('p=/Users/ann/Movies/x.mov;q=/Users/annabel/x', back).text === 'p=C:\\Users\\Ann\\Videos\\x.mov;q=/Users/annabel/x', `Mac to Windows wrong: ${rewriteText('p=/Users/ann/Movies/x.mov;q=/Users/annabel/x', back).text}`);
  const drive = homePathMap({ from: 'win32', to: 'win32', fromHome: 'C:\\Users\\Ann', toHome: 'C:\\Users\\Ann', extra: [{ from: 'D:\\Apps\\Foo', to: 'C:\\Program Files\\Foo' }] });
  must(rewritePath('D:\\Apps\\Foo\\foo.exe', drive) === 'C:\\Program Files\\Foo\\foo.exe' && rewritePath('d:/apps/foo/x', drive) === 'C:/Program Files/Foo/x' && rewritePath('D:\\Apps\\Foobar\\x', drive) === 'D:\\Apps\\Foobar\\x' && drive.pairs.length === 1, 'single path rewrite wrong');
  must(rewriteValue('ExpandString', '%USERPROFILE%\\x', m) === '%USERPROFILE%\\x' && rewriteValue('DWord', 5, m) === 5 && (rewriteValue('MultiString', ['C:\\Users\\Ann\\a', 'b'], m) as string[])[0] === 'C:\\Users\\ann.smith\\a', 'registry values rewritten wrongly');
  must(homePathMap({ from: 'win32', to: 'win32', fromHome: 'C:\\Users\\Ann', toHome: 'c:\\users\\ann' }).pairs.length === 0, 'the same home on both computers must rewrite nothing');
  console.log('path rewriting: user folder renamed, other systems, escaped JSON, look-alike names untouched OK');
}

function samplePlan(over: Partial<CopyPlan> = {}): CopyPlan {
  return planFrom({
    name: 'TinyApp', version: '1.0', publisher: 'Tiny Co', folder: 'D:\\Apps\\TinyApp', folderBytes: 1000, folderFiles: 3, mainExe: 'D:\\Apps\\TinyApp\\TinyApp.exe', home: 'C:\\Users\\Old', sid: 'S-1-5-21-1',
    dumps: [
      { key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TinyApp', values: [{ n: 'DisplayName', t: 'String', d: 'TinyApp' }, { n: 'InstallLocation', t: 'String', d: 'D:\\Apps\\TinyApp' }, { n: 'DisplayIcon', t: 'ExpandString', d: 'D:\\Apps\\TinyApp\\TinyApp.exe,0' }] },
      { key: 'HKCU\\Software\\Tiny Co\\TinyApp', values: [{ n: 'DataDir', t: 'String', d: 'C:\\Users\\Old\\AppData\\Roaming\\TinyApp' }, { n: 'Count', t: 'DWord', d: 7 }, { n: 'Recent', t: 'MultiString', d: 'C:\\Users\\Old\\Documents\\a.tny' }, { n: 'LicenseKey', t: 'String', d: 'ABCDE' }, { n: 'Blob', t: 'Binary', d: 'AAEC' }] },
      { key: 'HKCU\\Software\\Tiny Co\\TinyApp\\Empty', values: [] },
      { key: 'HKCU\\Software\\Tiny Co\\TinyApp\\Credentials', values: [{ n: 'x', t: 'String', d: 'y' }] },
    ],
    topKeys: ['HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TinyApp', 'HKCU\\Software\\Tiny Co\\TinyApp'],
    runs: { key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', n: 'TinyApp', t: 'String', d: '"D:\\Apps\\TinyApp\\TinyApp.exe" /tray' },
    services: [], tasks: [{ name: '\\TinyApp Update', xml: '<Task><Settings><Enabled>true</Enabled></Settings><Actions><Exec><Command>D:\\Apps\\TinyApp\\up.exe</Command></Exec></Actions><Principals><Principal><UserId>S-1-5-21-1</UserId></Principal></Principals></Task>', needsPassword: false }, { name: '\\TinyApp Report', xml: '<Task/>', needsPassword: true }],
    firewall: [{ name: 'x', display: 'TinyApp', direction: 'Inbound', action: 'Allow', profile: 'Any', protocol: 'TCP', localPort: '5000', remotePort: 'Any', program: 'D:\\Apps\\TinyApp\\TinyApp.exe', enabled: true }],
    folders: [{ base: 'APPDATA', name: 'TinyApp', path: 'C:\\Users\\Old\\AppData\\Roaming\\TinyApp', bytes: 10, files: 1 }],
    shortcuts: [{ where: 'StartMenu', rel: 'TinyApp\\TinyApp.lnk', target: 'D:\\Apps\\TinyApp\\TinyApp.exe', args: '', workdir: 'D:\\Apps\\TinyApp', icon: 'D:\\Apps\\TinyApp\\TinyApp.exe,0', desc: '' }, { where: 'Desktop', rel: '..\\evil.lnk', target: 'x', args: '', workdir: '', icon: '', desc: '' }],
    ...over,
  });
}

async function copyAcross(tmp: string): Promise<void> {
  const plan = samplePlan();
  must(plan.runs.length === 1 && plan.dumps[1].values.find((v) => v.n === 'Recent')!.d instanceof Array, 'the plan must turn PowerShell\'s one-item lists into lists');
  must(!copyRefusals(plan).length, `a clean plan was refused: ${copyRefusals(plan)}`);
  const refused = (o: Partial<CopyPlan>) => copyRefusals(samplePlan(o));
  must(/service/.test(refused({ services: [{ name: 's', display: 'Tiny Service', path: 'x', kernel: false }] }).join()) && /driver/.test(refused({ services: [{ name: 'd', display: 'Tiny Driver', path: 'x', kernel: true }] }).join()), 'services and drivers must be refused');
  must(refused({ folder: 'C:\\Program Files' }).length > 0 && refused({ folder: 'C:\\Windows\\Tiny' }).length > 0 && refused({ folder: 'C:\\Program Files\\Common Files\\Tiny' }).length > 0 && refused({ mainExe: '' }).length > 0 && refused({ folderBytes: 30 * 1024 ** 3 }).length > 0 && refused({ truncated: true } as any).length > 0, 'shared folders, no program file, huge folders and cut-short registry reads must be refused');
  const items = copyItems(plan);
  must(items.map((i) => i.part).join() === 'program,APPDATA|TinyApp' && items[1].spec.exclude?.includes('Cache'), 'copy items wrong');
  const map = homePathMap({ from: 'win32', to: 'win32', fromHome: 'C:\\Users\\Old', toHome: 'C:\\Users\\New', extra: [{ from: 'D:\\Apps\\TinyApp', to: 'C:\\Program Files\\TinyApp' }] });
  const { ops, approved } = copyRegistryOps(plan, map);
  const op = (n: string) => ops.find((o) => o.n === n)!;
  must(op('InstallLocation').d === 'C:\\Program Files\\TinyApp' && op('DisplayIcon').t === 'ExpandString' && op('DisplayIcon').d === 'C:\\Program Files\\TinyApp\\TinyApp.exe,0' && op('DataDir').d === 'C:\\Users\\New\\AppData\\Roaming\\TinyApp' && (op('Recent').d as string[])[0] === 'C:\\Users\\New\\Documents\\a.tny' && op('Count').d === 7, `registry values not rewritten right: ${JSON.stringify(ops)}`);
  must(ops.every((o) => o.mode === 'add') && !ops.some((o) => /LicenseKey/.test(o.n) || /Credentials/.test(o.key)) && ops.some((o) => o.keyOnly && /Empty$/.test(o.key)), 'copied values must only be added, without secrets, and empty keys made');
  must(op('TinyApp').d === '"C:\\Program Files\\TinyApp\\TinyApp.exe" /tray' && approved.length === 1 && approved[0].mode === 'set' && Buffer.from(String(approved[0].d), 'base64')[0] === 3 && /StartupApproved\\Run$/.test(approved[0].key), 'startup entries must be added switched off (StartupApproved 03)');
  const ex = copyExtras(plan, map);
  must(ex.tasks.length === 1 && /<Enabled>false<\/Enabled>/.test(ex.tasks[0].xml) && /C:\\Program Files\\TinyApp\\up\.exe/.test(ex.tasks[0].xml) && !/UserId/.test(ex.tasks[0].xml) && ex.skipped.length === 1 && /saved password/.test(ex.skipped[0]), 'tasks must be made switched off, for this computer, and never with a saved password');
  must(ex.shortcuts.length === 1 && ex.shortcuts[0].target === 'C:\\Program Files\\TinyApp\\TinyApp.exe' && ex.firewall[0].program === 'C:\\Program Files\\TinyApp\\TinyApp.exe', 'shortcuts and firewall rules must point at the new folder, and a shortcut path leaving its folder is dropped');
  must(planNames('TinyApp 1.0 (x64)', 'Tiny Co, Inc.').names.includes('tinyapp') && planNames('TinyApp 1.0 (x64)', 'Tiny Co, Inc.').makers.includes('tinyco'), 'name words for the plan wrong');
  for (const k of ['HKCU\\Software\\Tiny Co\\TinyApp', 'HKCU\\Software\\Tiny Co', 'HKLM\\SOFTWARE\\WOW6432Node\\Tiny Co\\TinyApp', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TinyApp', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\tiny.exe', 'HKLM\\SOFTWARE\\Classes\\CLSID\\{01234567-89ab-cdef-0123-456789abcdef}', 'HKLM\\SOFTWARE\\Classes\\TinyApp.Document', 'HKLM\\SOFTWARE\\Classes\\Applications\\tiny.exe', 'HKLM\\SOFTWARE\\Classes\\*\\shellex\\ContextMenuHandlers\\Tiny', 'HKLM\\SOFTWARE\\Classes\\Directory\\Background\\shellex\\ContextMenuHandlers\\Tiny']) must(copyKeyDeletable(k), `${k} should be removable by an undo`);
  for (const k of ['HKLM\\SOFTWARE', 'HKLM\\SOFTWARE\\Microsoft', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Run', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM\\SOFTWARE\\Classes', 'HKLM\\SOFTWARE\\Classes\\CLSID', 'HKLM\\SOFTWARE\\Classes\\.txt', 'HKLM\\SOFTWARE\\Classes\\*', 'HKLM\\SOFTWARE\\Classes\\CLSID\\notaguid', 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\x', 'HKLM\\SOFTWARE\\WOW6432Node', 'HKLM\\SOFTWARE\\Policies\\x', 'HKCU\\Software\\Google', 'HKLM\\SOFTWARE\\Classes\\Directory\\shellex\\ContextMenuHandlers', 'HKCU\\Software\\Tiny\\..\\Microsoft']) must(!copyKeyDeletable(k), `${k} must never be removed by an undo`);
  must(testVerdict({ started: true, running: true, window: false, exitCode: null, error: '' }, 'T').ok && testVerdict({ started: true, running: false, window: true, exitCode: null, error: '' }, 'T').ok && !testVerdict({ started: true, running: false, window: false, exitCode: 1, error: '' }, 'T').ok && /exit code 1/.test(testVerdict({ started: true, running: false, window: false, exitCode: 1, error: '' }, 'T').message), 'test-start verdict wrong');

  // Files put in place, never replacing, recorded; the registry part added and removed exactly.
  const staged = path.join(tmp, 'staged');
  fs.mkdirSync(path.join(staged, 'program', 'lang'), { recursive: true });
  fs.writeFileSync(path.join(staged, 'program', 'TinyApp.exe'), 'exe');
  fs.writeFileSync(path.join(staged, 'program', 'lang', 'en.txt'), 'en');
  fs.mkdirSync(path.join(staged, 'appdata'), { recursive: true });
  fs.writeFileSync(path.join(staged, 'appdata', 'settings.ini'), 'a=1');
  const newHome = path.join(tmp, 'newhome');
  const appData = path.join(newHome, 'Roaming');
  fs.mkdirSync(path.join(appData, 'TinyApp'), { recursive: true });
  fs.writeFileSync(path.join(appData, 'TinyApp', 'settings.ini'), 'mine');
  const target = path.join(tmp, 'Program Files', 'TinyApp');
  const t = { folder: target, map, parts: [{ part: 'program', from: path.join(staged, 'program'), to: target }, { part: 'APPDATA|TinyApp', from: path.join(staged, 'appdata'), to: path.join(appData, 'TinyApp') }] };
  must(copyTargets(plan, [{ part: 'program', dir: 'x' }, { part: 'APPDATA|TinyApp', dir: 'y' }, { part: 'APPDATA|..', dir: 'z' }], { platform: 'win32', home: 'C:\\Users\\New', appData: 'C:\\Users\\New\\AppData\\Roaming' }, map).parts.map((p) => p.to).join('|') === 'C:\\Program Files\\TinyApp|C:\\Users\\New\\AppData\\Roaming\\TinyApp', 'copy targets wrong, or a name leaving its folder was accepted');
  const journal = path.join(tmp, 'copy-undo.json');
  const rec: ChangeRecord = { id: 'copy-1', kind: 'copy', when: '', title: 'TinyApp (copied across)', platform: 'win32', files: [], dirs: [], values: [], keys: [], status: 'in-progress', folder: target };
  const placed = placeFiles(t, rec, journal, () => undefined);
  must(placed.added === 2 && placed.kept.length === 1 && fs.readFileSync(path.join(appData, 'TinyApp', 'settings.ini'), 'utf8') === 'mine' && readJournal(journal)[0].files.length === 2, 'copied files must never replace one already there, and each must be recorded first');
  const reg = new MemoryRegistry();
  reg.set('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', { n: 'Other', t: 'String', d: 'x.exe' });
  reg.set('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Other', { n: 'DisplayName', t: 'String', d: 'Other' });
  reg.set('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run', { n: 'Other', t: 'Binary', d: 'AgAAAA==' });
  const r1 = await reg.apply(ops);
  rec.keys = r1.createdKeys.filter(copyKeyDeletable);
  rec.values = valuesOutsideCreated(r1.results, ops, r1.createdKeys);
  const r2 = await reg.apply(approved);
  rec.values.push(...valuesOutsideCreated(r2.results, approved, []));
  must(rec.keys.length === 2 && rec.keys.includes('HKCU\\Software\\Tiny Co') && rec.values.length === 2 && reg.get('HKCU\\Software\\Tiny Co\\TinyApp', 'DisplayIcon') === undefined && reg.get('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\TinyApp', 'DisplayIcon')?.t === 'ExpandString', `registry part recorded wrongly: keys ${rec.keys}, values ${JSON.stringify(rec.values)}`);
  rec.publisher = 'Tiny Co';
  const cenv: PathEnv = { platform: 'win32', home: newHome, programData: path.join(tmp, 'ProgramData') };
  // On this Linux test machine the copy's paths are not Windows paths, so only the key checks are looked at here.
  const keyProblems = (r: ChangeRecord) => copyRecordProblems(r, path.join(tmp, 'undo'), cenv).filter((x) => /key/.test(x));
  must(!keyProblems(rec).length, `a real copy record was refused: ${keyProblems(rec)}`);
  must(copyParentAllowed('C:\\Program Files\\Tiny Co', 'C:\\Program Files\\Tiny Co\\TinyApp') && copyParentAllowed('D:\\Apps', 'D:\\Apps\\TinyApp') && !copyParentAllowed('C:\\Program Files', 'C:\\Program Files\\TinyApp') && !copyParentAllowed('C:\\Users', 'C:\\Users\\ann\\TinyApp') && !copyParentAllowed('C:\\', 'C:\\TinyApp') && !copyParentAllowed('C:\\Other', 'C:\\Program Files\\TinyApp'), 'only folders on the way to the program folder, below Windows\' own top folders, may be recorded as made by a copy');
  must(keyProblems({ ...rec, keys: ['HKLM\\SOFTWARE\\Other Vendor'] }).length && keyProblems({ ...rec, keys: ['HKLM\\SOFTWARE\\Microsoft'] }).length && copyRecordProblems({ ...rec, extras: [{ kind: 'firewall', name: 'Core Networking - DNS' }] }, path.join(tmp, 'undo'), cenv).some((x) => /firewall/.test(x)), 'a changed copy record must be refused');
  fs.writeFileSync(path.join(target, 'TinyApp.log'), 'written by the test-start');
  const u = await undoRecord(rec, reg, { write: () => undefined });
  must(u.complete && !fs.existsSync(path.join(target, 'TinyApp.exe')) && !fs.existsSync(path.join(target, 'lang')) && fs.existsSync(path.join(target, 'TinyApp.log')) && fs.readFileSync(path.join(appData, 'TinyApp', 'settings.ini'), 'utf8') === 'mine', 'undo must remove exactly what the copy added and leave everything else');
  must(!reg.keys.has('hkcu\\software\\tiny co') && !reg.keys.has('hkcu\\software\\microsoft\\windows\\currentversion\\uninstall\\tinyapp') && reg.get('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'Other')?.d === 'x.exe' && !reg.get('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', 'TinyApp') && !reg.get('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run', 'TinyApp') && reg.get('HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run', 'Other')?.d === 'AgAAAA==', 'undo must remove the keys and values the copy added, and only those');
  console.log('copy across: plan read, services, drivers and shared folders refused, paths rewritten, startup entries off, files never replaced, undo removes exactly what was added OK');
}

async function undoRecords(tmp: string): Promise<void> {
  const home = path.join(tmp, 'restore-home');
  const target = path.join(home, '.config', 'app');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'same.ini'), 'same');
  fs.writeFileSync(path.join(target, 'mine.ini'), 'new computer');
  const from = path.join(tmp, 'arrived');
  fs.mkdirSync(path.join(from, 'deep', 'er'), { recursive: true });
  fs.writeFileSync(path.join(from, 'same.ini'), 'same');
  fs.writeFileSync(path.join(from, 'mine.ini'), 'old computer, path=/home/old/Music/x');
  fs.writeFileSync(path.join(from, 'deep', 'er', 'added.ini'), 'added');
  const dataFrom = path.join(tmp, 'arrived-data');
  fs.mkdirSync(dataFrom);
  fs.writeFileSync(path.join(dataFrom, 'company.qbw'), 'old books');
  const dataTo = path.join(home, 'Books');
  fs.mkdirSync(dataTo);
  fs.writeFileSync(path.join(dataTo, 'company.qbw'), 'newer books on the new computer');
  const reg = new MemoryRegistry();
  reg.set('HKCU\\Software\\App', { n: 'Path', t: 'ExpandString', d: '%USERPROFILE%\\old' });
  const undoDir = path.join(tmp, 'undo');
  const journal = path.join(tmp, 'undo.json');
  const map = homePathMap({ from: 'linux', to: 'linux', fromHome: '/home/old', toHome: home });
  const out = await restoreSettings({ recordId: 'settings-app-1', title: 'App settings', platform: 'linux', units: [{ label: 'Settings', kind: 'settings', from, isFile: false, to: target, rewrite: ['*.ini'] }, { label: 'Books', kind: 'data', from: dataFrom, isFile: false, to: dataTo }], registry: [{ key: 'HKCU\\Software\\App', values: [{ n: 'Path', t: 'ExpandString', d: '%APPDATA%\\new' }, { n: 'Size', t: 'DWord', d: 4294967295 }] }], map, reg, undoDir, journal, log: { write: () => undefined } });
  must(out.added === 2 && out.replaced === 1 && out.same === 1 && out.registryWritten === 2, `restore counts wrong: ${JSON.stringify({ ...out, record: undefined })}`);
  must(fs.readFileSync(path.join(target, 'mine.ini'), 'utf8') === `old computer, path=${home}/Music/x`, 'paths in a settings file must be rewritten for the new computer');
  must(fs.readFileSync(path.join(dataTo, 'company.qbw'), 'utf8') === 'newer books on the new computer' && fs.readFileSync(path.join(dataTo, 'company (migrated).qbw'), 'utf8') === 'old books' && out.dataSavedBeside.length === 1, 'a data file must never be replaced: the arriving one goes beside it');
  must(reg.get('HKCU\\Software\\App', 'Path')?.t === 'ExpandString' && reg.get('HKCU\\Software\\App', 'Path')?.d === '%APPDATA%\\new' && reg.get('HKCU\\Software\\App', 'Size')?.d === 4294967295, 'registry values must keep their exact type and data');
  const rec = readJournal(journal).find((r) => r.id === 'settings-app-1')!;
  must(rec.status === 'done' && rec.files.length === 2 && rec.dataAdded?.length === 1 && rec.files.find((f) => f.action === 'replaced')?.backup?.startsWith(undoDir) && rec.values.length === 2 && rec.values[0].prev.t === 'ExpandString', `the undo record is wrong: ${JSON.stringify(rec)}`);
  const env: PathEnv = { platform: 'linux', home };
  must(!recordProblems(rec, undoDir, env).length, `a real record was refused: ${recordProblems(rec, undoDir, env)}`);
  must(recordProblems({ ...rec, files: [{ ...rec.files[0], path: '/etc/passwd' }] }, undoDir, env).length > 0 && recordProblems({ ...rec, files: rec.files.map((f) => (f.action === 'replaced' ? { ...f, backup: '/tmp/elsewhere' } : f)) }, undoDir, env).length > 0 && recordProblems({ ...rec, values: [{ ...rec.values[0], key: 'HKLM\\SYSTEM\\x' }] }, undoDir, env).length > 0 && recordProblems({ ...rec, keys: ['HKCU\\Software\\App'] }, undoDir, env).length > 0, 'a changed record must be refused');
  // Changed after the restore: left alone by the undo.
  fs.writeFileSync(path.join(target, 'deep', 'er', 'added.ini'), 'edited on the new computer');
  const u = await undoRecord(rec, reg, { write: () => undefined });
  must(fs.readFileSync(path.join(target, 'mine.ini'), 'utf8') === 'new computer' && fs.readFileSync(path.join(target, 'same.ini'), 'utf8') === 'same' && fs.readFileSync(path.join(target, 'deep', 'er', 'added.ini'), 'utf8') === 'edited on the new computer' && u.leftAlone.length === 1, 'undo must put back the replaced file and leave a file edited since');
  must(reg.get('HKCU\\Software\\App', 'Path')?.d === '%USERPROFILE%\\old' && reg.get('HKCU\\Software\\App', 'Path')?.t === 'ExpandString' && !reg.get('HKCU\\Software\\App', 'Size'), 'undo must put registry values back exactly (REG_EXPAND_SZ stays REG_EXPAND_SZ) and remove added ones');
  must(fs.existsSync(path.join(dataTo, 'company (migrated).qbw')), 'undo never removes the customer\'s data files');
  // A value changed after the restore is left alone too.
  const reg2 = new MemoryRegistry();
  const r = await reg2.apply([{ key: 'HKCU\\Software\\B', n: 'v', t: 'String', d: 'mendkit', mode: 'set' }]);
  reg2.set('HKCU\\Software\\B', { n: 'v', t: 'String', d: 'changed by the customer' });
  const u2 = await reg2.undo([{ key: 'HKCU\\Software\\B', n: 'v', wrote: { t: 'String', d: 'mendkit' }, prev: r.results[0].prev }], []);
  must(u2.results[0].done === 'changed' && reg2.get('HKCU\\Software\\B', 'v')?.d === 'changed by the customer', 'a value changed since must be left alone');
  // All or nothing: a bad value puts back what was written and removes the keys made.
  const reg3 = new MemoryRegistry();
  reg3.set('HKCU\\Software\\C', { n: 'keep', t: 'String', d: 'old' });
  const r3 = await reg3.apply([{ key: 'HKCU\\Software\\C', n: 'keep', t: 'String', d: 'new', mode: 'set' }, { key: 'HKCU\\Software\\D\\E', n: 'x', t: 'String', d: 'y', mode: 'set' }, { key: 'HKCU\\Software\\C', n: 'bad', t: 'DWord', d: 2 ** 33, mode: 'set' }]);
  must(r3.rolledBack && reg3.get('HKCU\\Software\\C', 'keep')?.d === 'old' && !reg3.keys.has('hkcu\\software\\d'), 'a failed registry write must leave nothing half-done');
  must(valueProblem({ t: 'DWord', d: -1 }) && valueProblem({ t: 'QWord', d: '18446744073709551616' }) && !valueProblem({ t: 'QWord', d: '18446744073709551615' }) && valueProblem({ t: 'Binary', d: 'not base64!' }) && !valueProblem({ t: 'MultiString', d: ['a', ''] }), 'value checks wrong');
  // A crash part-way: the record is already there, so the undo still works.
  const crashTo = path.join(home, '.config', 'crash');
  fs.mkdirSync(path.join(crashTo, 'b.ini'), { recursive: true });
  const crashFrom = path.join(tmp, 'crash-from');
  fs.mkdirSync(crashFrom);
  fs.writeFileSync(path.join(crashFrom, 'a.ini'), 'a');
  fs.writeFileSync(path.join(crashFrom, 'b.ini'), 'b');
  let threw = false;
  try {
    await restoreSettings({ recordId: 'settings-crash', title: 'Crash', platform: 'linux', units: [{ label: 'x', kind: 'settings', from: crashFrom, isFile: false, to: crashTo }], registry: [], map: null, reg: null, undoDir, journal, log: { write: () => undefined } });
  } catch {
    threw = true;
  }
  must(threw && !fs.existsSync(path.join(crashTo, 'a.ini')), 'a settings file that is a folder here must stop the restore before anything is written');
  console.log('undo records: backups first, record before changes, exact types back, edited files and values left alone, data never removed, changed records refused OK');
}

function licences(defs: string, data: ReturnType<typeof loadProgramData>): void {
  const list = loadLicenses(defs);
  for (const id of ['adobe-cc', 'office-365', 'office-retail', 'quickbooks', 'quicken', 'turbotax', 'autodesk', 'corel', 'kofax', 'norton', 'mcafee', 'bitdefender', 'kaspersky', 'eset', 'malwarebytes']) must(list.some((l) => l.id === id), `the licences list must cover ${id}`);
  for (const l of list) {
    must(!licenseProblems(l).length, licenseProblems(l).join('; '));
    must(l.before.every((s) => s.length >= 25 && s.length <= 360) && l.after.every((s) => s.length >= 25 && s.length <= 360), `${l.id}: each step is one plain sentence or two`);
  }
  must(licenseProblems({ id: 'x', name: 'X', match: ['^X'], kind: 'key', before: ['Simply click it!'], after: ['ok'], key: null, keyNote: '' }).length >= 3, 'the wording checks must catch exclamation marks, "simply", missing full stops and a missing key note');
  for (const [name, id] of [['Adobe Photoshop 2024', 'adobe-cc'], ['Adobe Creative Cloud', 'adobe-cc'], ['Microsoft 365 - en-us', 'office-365'], ['Microsoft Office Professional Plus 2010', 'office-retail'], ['QuickBooks Desktop Pro 2023', 'quickbooks'], ['TurboTax 2023', 'turbotax'], ['AutoCAD 2025 - English', 'autodesk'], ['CorelDRAW Graphics Suite 2024', 'corel'], ['Kofax Power PDF Standard', 'kofax'], ['Norton 360', 'norton']] as const) must(matchLicense(name, list)?.id === id, `${name} matched ${matchLicense(name, list)?.id}, expected ${id}`);
  must(!matchLicense('Adobe Acrobat Reader (64-bit)', list) && !matchLicense('Mozilla Firefox', list), 'free programs must not need a licence step');
  const keyNoteOffice = list.find((l) => l.id === 'office-retail')!.keyNote;
  must(/2013 and later keep only the last five/.test(keyNoteOffice) && /Click-to-Run/.test(keyNoteOffice), 'the Office entry must say plainly when a key is not stored');
  // Office keys: 2010 decoded from byte 808, 2007 from byte 52; 2013 and later, and Click-to-Run, say so.
  const k10 = 'BCDFG-HJKMP-QRTVW-XY234-6789B';
  const id10 = Buffer.alloc(1272);
  encodeProductKey(k10).subarray(52, 67).copy(id10, 808);
  const k07 = 'MHT8B-GV7XD-27KT4-W4QDH-VMGRY';
  must(decodeKeyAt(id10, 808) === k10 && decodeKeyAt(encodeProductKey(k07), 52) === k07 && decodeKeyAt(Buffer.alloc(100), 808) === null, 'Office keys decoded wrongly');
  const ospp = '---Processing--------------------------\n---------------------------------------\nPRODUCT ID: 00000-00000\nLICENSE NAME: Office 16, Office16ProPlus2019VL_MAK_AE edition\nLICENSE STATUS:  ---LICENSED---\nLast 5 characters of installed product key: 6MWKP\n---------------------------------------\n---Exiting-----------------------------\n';
  must(parseOspp(ospp)[0]?.last5 === '6MWKP', 'the Office licensing script\'s answer read wrongly');
  const keys = describeOfficeKeys({ regs: [{ version: '14.0', product: 'Microsoft Office Professional Plus 2010', id: id10.toString('base64') }, { version: '16.0', product: 'Microsoft Office Home and Business 2019', id: '' }], ospp, c2r: 'O365HomePremRetail' });
  must(keys[0].key === k10 && keys[1].key === null && /last five characters/.test(keys[1].note) && keys.some((k) => k.last5 === '6MWKP' && !k.key) && keys.some((k) => /Click-to-Run/.test(k.note)), `Office key descriptions wrong: ${JSON.stringify(keys.map((k) => ({ ...k, key: k.key ? 'set' : null })))}`);
  must(data.licenses.length === list.length, 'licences load with the program data');
  console.log(`licences: ${list.length} entries with steps for both computers in plain words; Office keys decoded (2003 to 2010) or explained (2013 and later, Click-to-Run) OK`);
}

/** The whole path on two stand-in Linux computers: report, items, a drive backup and restore, the plan here, settings restored and undone. */
async function endToEnd(data: ReturnType<typeof loadProgramData>, tmp: string): Promise<void> {
  const oldHome = path.join(tmp, 'old-home');
  const newHome = path.join(tmp, 'new-home');
  fs.mkdirSync(path.join(oldHome, '.config', 'vlc'), { recursive: true });
  fs.writeFileSync(path.join(oldHome, '.config', 'vlc', 'vlcrc'), `recent=${oldHome}/Videos/a.mp4\n`);
  fs.writeFileSync(path.join(oldHome, '.config', 'vlc', 'cookies.sqlite'), 'secret');
  fs.mkdirSync(path.join(oldHome, '.config', 'filezilla'), { recursive: true });
  fs.writeFileSync(path.join(oldHome, '.config', 'filezilla', 'sitemanager.xml'), '<Servers><Server><Host>h</Host><Logontype>1</Logontype><Pass encoding="base64">c2VjcmV0</Pass></Server></Servers>');
  fs.writeFileSync(path.join(oldHome, '.config', 'filezilla', 'layout.xml'), '<Layout/>');
  const oldInv: Inventory = { platform: 'linux', computer: 'old-pc', user: 'old', home: oldHome, linux: { manager: 'apt', packages: [{ name: 'vlc', title: 'VLC media player', version: '3.0.20', via: 'apt' }, { name: 'filezilla', title: 'FileZilla', version: '3.66', via: 'apt' }] } };
  const env: PathEnv = { platform: 'linux', home: oldHome };
  const plan = buildProgramsPlan({ inv: oldInv, data, env, technician: false, registry: new Map() });
  const sec = planReportSection(plan);
  const line = (re: RegExp) => sec.items.find((i) => re.test(i.name));
  must(line(/^VLC.* settings$/)?.bytes && line(/^FileZilla settings$/) && line(/^FileZilla 3\.66$/)?.verdict === 'reinstall', `the report must offer VLC and FileZilla and their settings: ${sec.items.map((i) => i.name)}`);
  const staged = writeStaging(plan, path.join(tmp, 'outgoing'));
  must(staged.items.every((i) => SLOT_ITEM.test(i.id)) && staged.items[0].id === 'prog-0' && sec.items.filter((i) => SLOT_ITEM.test(i.id)).every((i) => staged.items.some((x) => x.id === i.id)), 'every slot line must have its item, the list first');
  must(staged.manifest.programs.filter((p) => typeof p.slot === 'number').length === 2 && staged.manifest.settings.length === 2, `manifest wrong: ${JSON.stringify(staged.manifest.settings.map((x) => x.ruleId))}`);
  const fzItem = staged.items.find((i) => i.id === line(/^FileZilla settings$/)!.id)!;
  must(fzItem.root.startsWith(path.join(tmp, 'outgoing')) && !/Pass|c2VjcmV0/.test(fs.readFileSync(path.join(fzItem.root, 'sitemanager.xml'), 'utf8')) && fs.existsSync(path.join(fzItem.root, 'layout.xml')), 'FileZilla\'s settings must travel from a cleaned copy, never the original with its passwords');
  // VLC's folder travels as a cleaned copy (vlcrc holds network passwords): the cookie store is not in it.
  const vlcItem = staged.items.find((i) => i.id === line(/^VLC.* settings$/)!.id)!;
  must(vlcItem.exclude?.includes('cookies.sqlite') || (vlcItem.root.startsWith(path.join(tmp, 'outgoing')) && !fs.existsSync(path.join(vlcItem.root, 'cookies.sqlite')) && fs.existsSync(path.join(vlcItem.root, 'vlcrc'))), 'a cookie store in a settings folder must be left out');
  must(fs.readFileSync(path.join(oldHome, '.config', 'filezilla', 'sitemanager.xml'), 'utf8').includes('c2VjcmV0'), 'the old computer must not be changed');
  // The report's ticks decide what goes: FileZilla itself is unticked here, its settings stay ticked.
  const want = new Set(sec.items.filter((i) => i.selected && i.id !== line(/^FileZilla 3\.66$/)!.id).map((i) => i.id));
  const items = staged.items.filter((i) => want.has(i.id));
  const drive = path.join(tmp, 'drive');
  await runBackup({ dir: drive, computer: 'old-pc', items, apps: null, onEvent: () => undefined }).done;
  const incoming = path.join(tmp, 'incoming');
  const roots = Object.fromEntries(Array.from({ length: PROGRAM_SLOTS }, (_, n) => [slotItem(n), path.join(incoming, 'restore-1', String(n))]));
  const res = await runRestore({ dir: drive, roots, itemIds: items.map((i) => i.id), onEvent: () => undefined }).done;
  must(res.copied >= 4 && !res.failed.length, `restore of program items failed: ${JSON.stringify(res.failed)}`);
  const got = readIncoming(incoming)!;
  must(got && got.manifest.computer === 'old-pc' && !got.arrived(staged.manifest.programs.find((p) => p.name === 'FileZilla')!.slot!), 'the arrived list must be found, and an unticked line must not have arrived');
  // The new computer has VLC (Flatpak) but not FileZilla.
  const newInv: Inventory = { platform: 'linux', computer: 'new-pc', user: 'new', home: newHome, linux: { manager: 'dnf', packages: [{ name: 'org.videolan.VLC', title: 'VLC', version: '3.0.21', via: 'flatpak' }] } };
  const newEnv: PathEnv = { platform: 'linux', home: newHome };
  const rplan = restorePlan(got, newInv, newEnv, data.rules);
  const vlc = rplan.find((p) => p.ruleId === 'vlc')!;
  const fz = rplan.find((p) => p.ruleId === 'filezilla')!;
  must(vlc.status === 'ready' && vlc.units[0].to === path.join(newHome, '.var/app/org.videolan.VLC/config/vlc') && fz.status === 'not-installed', `restore plan wrong: ${JSON.stringify(rplan.map((p) => [p.ruleId, p.status, p.units.map((u) => u.to)]))}`);
  must(detectRule(data.rules.find((r) => r.id === 'vlc')!, newInv).variant === 'flatpak', 'the new computer\'s kind of install must decide where settings go');
  const inst = installPlanHere(got, newInv, data, 'dnf');
  must(!inst.some((i) => i.name === 'FileZilla') && inst.find((i) => i.name === 'VLC media player')?.already, `install plan here wrong: ${JSON.stringify(inst)}`);
  // Moving to another kind of computer: a program that does not exist there is offered as its replacement, unticked unless it was chosen.
  const winHere: Inventory = { platform: 'win32', computer: 'w', user: 'u', home: 'C:\\Users\\u', win: { entries: [], appx: [], services: [], winget: null } };
  const cross = installPlanHere({ ...got, manifest: { ...got.manifest, programs: [...got.manifest.programs, { id: 'x', name: 'Rhythmbox', version: '3.4', verdict: 'manual', why: 'test' }] } }, winHere, data, null);
  must(cross.find((i) => i.name === 'VLC media player')?.source?.manager === 'winget' && cross.find((i) => i.name === 'Rhythmbox')?.instead && !cross.find((i) => i.name === 'Rhythmbox')?.ticked, `between systems the same app or a replacement must be offered: ${JSON.stringify(cross.map((c) => [c.name, c.instead, c.ticked]))}`);
  // A move run again saves a changed list beside the first one: the newest is read.
  const list = path.join(got.dir, '0');
  const again = { ...got.manifest, computer: 'old-pc-again', made: new Date(Date.now() + 1000).toISOString() };
  fs.writeFileSync(path.join(list, 'programs (migrated).json'), JSON.stringify(again));
  fs.utimesSync(path.join(list, 'programs (migrated).json'), new Date(), new Date(Date.now() + 5000));
  must(readIncoming(incoming)?.manifest.computer === 'old-pc-again', 'the newest copy of the list must be read');
  const map = homePathMap({ from: 'linux', to: 'linux', fromHome: oldHome, toHome: newHome });
  const journal = path.join(tmp, 'e2e-undo.json');
  const done = await restoreSettings({ recordId: 'settings-vlc-1', title: 'VLC settings', platform: 'linux', units: vlc.units, registry: [], map, reg: null, undoDir: path.join(tmp, 'e2e-undo'), journal, log: { write: () => undefined } });
  const rc = path.join(newHome, '.var/app/org.videolan.VLC/config/vlc/vlcrc');
  must(done.added === 1 && fs.readFileSync(rc, 'utf8') === `recent=${newHome}/Videos/a.mp4\n` && !fs.existsSync(path.join(path.dirname(rc), 'cookies.sqlite')), 'VLC settings must arrive in the Flatpak\'s folder, paths rewritten, without the cookie store');
  await undoRecord(readJournal(journal)[0], null, { write: () => undefined });
  must(!fs.existsSync(path.join(newHome, '.var')), 'the undo must remove the settings and the folders it made');
  console.log('programs end to end: report lines and slots, items (cleaned, secrets left out), ticks decide what goes, drive backup and restore by slot, plan on the new computer, between systems, restore and undo OK');
}

/** Copy from an old drive: programs and registry settings from the old Windows registry files, read from copies. */
function oldDrive(data: ReturnType<typeof loadProgramData>, tmp: string): void {
  const uninstall = (children: HNode[]): HNode => ({ name: 'Microsoft', children: [{ name: 'Windows', children: [{ name: 'CurrentVersion', children: [{ name: 'Uninstall', children }] }] }] });
  const entry = (key: string, name: string, version: string, extra: { name: string; type: number; data: Buffer }[] = []): HNode => ({ name: key, values: [{ name: 'DisplayName', type: REG_SZ, data: sz(name) }, { name: 'DisplayVersion', type: REG_SZ, data: sz(version) }, ...extra] });
  const q = Buffer.alloc(8);
  q.writeBigUInt64LE(5n);
  const qBig = Buffer.alloc(8);
  qBig.writeBigUInt64LE(18446744073709551615n);
  const ntTree: HNode = { name: 'ROOT', children: [{ name: 'Software', children: [
    uninstall([entry('Firefox 120', 'Mozilla Firefox (x64 en-US)', '120.0')]),
    { name: 'SimonTatham', children: [{ name: 'PuTTY', children: [{ name: 'Sessions', children: [
      { name: 'server1', values: [{ name: 'HostName', type: REG_SZ, data: sz('server1.example') }, { name: 'PortNumber', type: REG_DWORD, data: dw(22) }, { name: 'Password', type: REG_SZ, data: sz('hunter2') }, { name: 'Logs', type: REG_EXPAND_SZ, data: sz('%USERPROFILE%\\putty.log') }, { name: 'Big', type: REG_QWORD, data: qBig }, { name: 'Small', type: REG_QWORD, data: q }, { name: 'Blob', type: REG_BINARY, data: Buffer.from([1, 2, 3]) }] },
      { name: 'Credentials', values: [{ name: 'User', type: REG_SZ, data: sz('ann') }] },
    ] }] }] },
  ] }] };
  const swTree: HNode = { name: 'ROOT', children: [
    uninstall([entry('{NPP}', 'Notepad++ (64-bit x64)', '8.6', [{ name: 'Publisher', type: REG_SZ, data: sz('Notepad++ Team') }, { name: 'InstallLocation', type: REG_SZ, data: sz('C:\\Program Files\\Notepad++') }]), entry('NVIDIA', 'NVIDIA Graphics Driver 551.23', '551.23')]),
    { name: 'WOW6432Node', children: [uninstall([entry('VC', 'Microsoft Visual C++ 2015-2022 Redistributable (x86) - 14.38.33135', '14.38.33135.0')])] },
  ] };
  const drive = path.join(tmp, 'olddrive');
  const home = path.join(drive, 'Users', 'Ann');
  const config = path.join(drive, 'Windows', 'System32', 'config');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(home, 'NTUSER.DAT'), buildHive(ntTree));
  fs.writeFileSync(path.join(config, 'SOFTWARE'), buildHive(swTree));
  const before = [sha(fs.readFileSync(path.join(home, 'NTUSER.DAT'))), sha(fs.readFileSync(path.join(config, 'SOFTWARE')))];
  const work = path.join(tmp, 'oldwork');
  fs.mkdirSync(work);
  const p = { name: 'Ann', home, platform: 'win32' as const, systemRoot: drive };
  const plan = oldProgramsPlan(p, data, { workDir: work, here: 'linux', technician: true, manager: 'apt' })!;
  const by = (re: RegExp) => plan.programs.find((x) => re.test(x.name));
  must(plan.programs.length === 4 && by(/Firefox/)?.verdict === 'reinstall' && by(/NVIDIA/)?.verdict === 'manual' && by(/Visual C\+\+/)?.verdict === 'skip', `programs on the old drive judged wrongly: ${plan.programs.map((x) => `${x.name}=${x.verdict}`)}`);
  must(by(/Firefox/)?.install?.manager !== 'winget' && plan.from.home === 'C:\\Users\\Ann' && plan.from.oldDrive, 'old-drive programs must be judged for this computer, with the old home folder as Windows knew it');
  must(plan.notes.some((n) => n.id === 'settings-note' && /read when MendKit runs on Windows/.test(n.detail)), 'reading Windows settings on another system must be explained');
  must(fs.readdirSync(work).length === 0 && sha(fs.readFileSync(path.join(home, 'NTUSER.DAT'))) === before[0] && sha(fs.readFileSync(path.join(config, 'SOFTWARE'))) === before[1], 'the old drive must not change, and the hive copies must be deleted');
  // The registry part of a rule, from the old NTUSER.DAT: exact types, secrets and inexact numbers left out.
  const nt = Hive.fromBuffer(buildHive(ntTree));
  const groups = registryFromHives(data.rules.filter((r) => r.id === 'putty'), nt, null).get('putty')!;
  const s1 = groups[0].dumps.find((d) => /Sessions\\server1$/.test(d.key))!;
  const v = (n: string) => s1.values.find((x) => x.n === n);
  must(/^HKCU\\Software\\SimonTatham\\PuTTY/.test(s1.key) && v('HostName')?.t === 'String' && v('PortNumber')?.d === 22 && v('Logs')?.t === 'ExpandString' && v('Logs')?.d === '%USERPROFILE%\\putty.log' && v('Small')?.d === '5' && v('Blob')?.d === Buffer.from([1, 2, 3]).toString('base64'), `old registry values read wrongly: ${JSON.stringify(s1.values)}`);
  must(!v('Password') && !v('Big') && !groups[0].dumps.some((d) => /Credentials/.test(d.key)), 'passwords, credential keys and numbers too big to hold exactly must be left out');
  must(entriesFromDump(dumpHive(Hive.fromBuffer(buildHive(swTree)), ['Microsoft\\Windows\\CurrentVersion\\Uninstall'], 1), 'Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM', false).find((e) => /Notepad/.test(e.name))?.location === 'C:\\Program Files\\Notepad++', 'uninstall entries must be read from the hive');
  must(regValueFromDump('x', { type: 6, data: 'AA==' }) === null, 'a registry type MendKit does not restore must be left out');
  console.log('old drive: programs from the old registry judged for this computer, registry settings with exact types and no secrets, the drive unchanged OK');
}

if (require.main === module) {
  programsTests(path.join(__dirname, '..', '..')).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
