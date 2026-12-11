/**
 * Tests for the Windows repair suite: the repair commands, recipes and symptoms, every Windows tweak turned
 * on and off against an in-memory registry, the presets, bloatware removal rules, the information tools and
 * the repair toolbox. Run by the smoke test (npm test). On its own: node dist/scripts/winsuite-test.js
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog } from '../engine/catalog';
import { Engine } from '../engine/runner';
import { Catalog, CommandDef } from '../engine/types';
import { loadTweaks, memoryRegistry, TweakManager } from '../engine/tweaks';
import { globMatch, InstalledPackage, isProtected, loadBloatLists, offers, reinstallCommand, removeCommand, removedApps, safeName } from '../engine/debloat';
import { dangerProblems, loadAllowlist, PS_DELETE_NO_LINKS } from '../engine/safety';
import { decodeProductKey, describeActivation, encodeProductKey, inventoryCsv, isGenericKey, parseWlanXml, programsFromMac, programsFromTabs, programsFromUninstall, specsText, toCsv } from '../engine/sysinfo';
import { winSpaceCategories } from '../engine/wintools';
import { loadToolbox, toolboxGroups, toolboxPlan, toolboxProblems } from '../engine/toolbox';
import { installedFromScan } from '../main/debloatprobe';
import * as ENC from '../engine/encryption';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`winsuite: ${msg}`);
};

/** Commands that drop the network, restart a driver or start a long install must never run in the CI's non-administrator pass. */
const NOT_ON_A_CHECK_MACHINE = ['ip-renew', 'graphics-restart', 'apps-reregister-all', 'netfx35-on', 'vcredist-repair', 'firewall-reset', 'chkdsk-schedule', 'wmi-salvage', 'driver-restore', 'search-index-rebuild'];

/** Every command the Windows suite added or changed. */
const SUITE_COMMANDS = ['start-search-restart', 'start-reregister', 'store-reset', 'store-reregister', 'apps-reregister-all', 'secapp-reset', 'search-index-rebuild', 'wmi-check', 'wmi-salvage', 'icon-cache-rebuild', 'font-cache-rebuild', 'time-sync', 'chkdsk-schedule', 'event-errors', 'profile-check', 'activation-info', 'firewall-reset', 'ip-renew', 'graphics-restart', 'driver-restore', 'vcredist-repair', 'netfx35-on', 'office-repair', 'onedrive-reset', 'teams-cache', 'windows-update-reset'];

function repairs(defs: string): void {
  const cat = loadCatalog(defs, 'win32', () => true);
  // The engine replaces %NAME% in a command's text before it runs. None of the suite's commands may hold text
  // that this would change, unless the command asks for its text to be left alone (literalArgs).
  for (const id of SUITE_COMMANDS) {
    const c = cat.commands.get(id);
    must(c, `${id} is missing from the catalog`);
    must(c!.literalArgs || !/%[^%]+%/.test([c!.exec, ...c!.args].join(' ')), `${id} holds %NAME% text that the engine would replace before PowerShell sees it`);
  }
  for (const id of NOT_ON_A_CHECK_MACHINE) must(cat.commands.get(id)?.admin, `${id} must need administrator rights, so the read-only pass in windows-check never runs it`);
  const recipes = JSON.parse(fs.readFileSync(path.join(defs, 'recipes.json'), 'utf8')) as { id: string; steps: Record<string, { command: string }[]> }[];
  const symptoms = JSON.parse(fs.readFileSync(path.join(defs, 'symptoms.json'), 'utf8')) as { id: string; label: string; recipe: string }[];
  const ids = new Set<string>();
  for (const s of symptoms) {
    must(!ids.has(s.id), `symptom ${s.id} is listed twice`);
    ids.add(s.id);
    must(recipes.some((r) => r.id === s.recipe), `symptom ${s.id} uses a recipe that does not exist: ${s.recipe}`);
    must(!/!/.test(s.label), `symptom ${s.id} has an exclamation mark`);
  }
  // Every new repair is reachable from the Repair screen's command list, and the symptom ones from the Dashboard.
  for (const [sym, cmd] of [['start-search', 'start-reregister'], ['store-apps', 'store-reregister'], ['missing-file', 'vcredist-repair'], ['empty-desktop', 'profile-check'], ['clock', 'time-sync'], ['icons', 'icon-cache-rebuild'], ['onedrive', 'onedrive-reset'], ['teams', 'teams-cache'], ['office', 'office-repair'], ['security-app', 'secapp-reset']]) {
    const s = symptoms.find((x) => x.id === sym);
    const r = recipes.find((x) => x.id === s?.recipe);
    must(r?.steps.win32?.some((st) => st.command === cmd), `the "${sym}" symptom does not run ${cmd}`);
  }
  // The Windows Update reset keeps everything it moves.
  const wu = cat.commands.get('windows-update-reset')!;
  const script = wu.args[wu.args.length - 1];
  must(/catroot2/.test(script) && /qmgr/.test(script) && !/Remove-Item/.test(script), 'the Windows Update reset must set catroot2 and the download queue aside, never delete them');
  // Every repair that keeps a copy says where it is.
  for (const c of cat.commands.values()) if (c.safety?.backup) must(c.safety.undo && c.safety.undo.length > 20, `${c.id} keeps a copy but does not say where`);
  // Temp, error-report and crash-dump folders others can write to are cleared with the shared link-safe delete.
  must(cat.commands.get('temp-cleanup')!.args.slice(-1)[0].includes(PS_DELETE_NO_LINKS), 'temp-cleanup must hold the shared link-safe delete (PS_DELETE_NO_LINKS in src/engine/safety.ts) exactly as written there');
  for (const c of winSpaceCategories({ local: 'L', temp: 'T' }).filter((x) => ['win-temp', 'wer', 'dumps'].includes(x.id))) {
    const text = (c.step as CommandDef).args.join(' ');
    must(text.includes(PS_DELETE_NO_LINKS) && !/\| ?Remove-Item[^;|]*-Recurse/.test(text), `Free up space "${c.id}" must clear its folders with MkDel, never Remove-Item -Recurse`);
  }
  // The disk check answers chkdsk's question in the system's own language: the letter for yes is read from the
  // question it asks (J/N in German, O/N in French, S/N in Spanish), since a "Y" is refused there.
  const ck = cat.commands.get('chkdsk-schedule')!.args.slice(-1)[0];
  const pat = /\[regex\]::Matches\(\$q, '\(\?i\)([^']+)'\)/.exec(ck)?.[1];
  must(pat && !/'Y' \| chkdsk/.test(ck), 'the disk check must read the yes letter from chkdsk\'s own question');
  const yes = (q: string) => [...q.matchAll(new RegExp(pat!, 'gi'))].pop()?.[1] ?? 'Y';
  const prompts: [string, string][] = [
    ['Chkdsk cannot run because the volume is in use by another process.  Would you like to schedule this volume to be checked the next time the system restarts? (Y/N) N', 'Y'],
    ['CHKDSK kann nicht ausgeführt werden, da das Volume von einem anderen Prozess verwendet wird. Soll die Überprüfung beim nächsten Neustart des Systems ausgeführt werden? (J/N) N', 'J'],
    ['Voulez-vous que ce volume soit vérifié au prochain redémarrage du système ? (O/N) N', 'O'],
    ['¿Desea programar la comprobación de este volumen la próxima vez que se reinicie el sistema? (S/N) N', 'S'],
    ['Czy chcesz zaplanować sprawdzenie tego woluminu przy następnym ponownym uruchomieniu systemu? (T/N) N', 'T'],
    ['Выполнить проверку этого тома при следующей перезагрузке системы? [Y(да)/N(нет)] N', 'Y'],
  ];
  for (const [q, want] of prompts) must(yes(q) === want, `the disk check would answer "${yes(q)}" to: ${q}`);
}

async function tweaks(defs: string, tmp: string): Promise<void> {
  const { tweaks: all, presets } = loadTweaks(defs, 'win32');
  must(all.length >= 55, `only ${all.length} Windows tweaks`);
  const groups = new Set(all.map((t) => t.group));
  for (const g of ['Privacy', 'Interface', 'Performance', 'Power', 'Updates', 'Gaming', 'Services', 'Security']) must(groups.has(g), `no ${g} tweaks`);
  for (const p of ['standard', 'minimal', 'privacy', 'shop', 'gaming']) must(presets.some((x) => x.id === p), `the ${p} preset is missing`);
  // Never a service or setting that security or updates depend on.
  const SERVICE_NEVER = /\\Services\\(WinDefend|wuauserv|BITS|UsoSvc|mpssvc|SecurityHealthService|WdNisSvc|Sense|wscsvc|CryptSvc|TrustedInstaller|EventLog)$/i;
  for (const t of all) {
    for (const e of t.entries) {
      must(!SERVICE_NEVER.test(e.path), `tweak ${t.id} changes a service security or updates depend on`);
      must(e.on !== e.off, `tweak ${t.id} has the same value on and off for ${e.name}`);
      if (e.type === 'REG_DWORD') must(/^\d+$/.test(e.on) && (e.off === null || /^\d+$/.test(e.off)), `tweak ${t.id} has a REG_DWORD that is not a number`);
      must(/^HK(CU|LM)\\/.test(e.path), `tweak ${t.id} writes outside HKCU and HKLM`);
    }
    must(!/!/.test(t.name + t.description), `tweak ${t.id} has an exclamation mark`);
    if (t.group === 'Security') must(!/Disable(AntiSpyware|AntiVirus|Realtime)|EnableLUA|SmartScreen/i.test(JSON.stringify(t.entries)), `the security tweak ${t.id} weakens protection`);
  }
  // Every tweak on, then off, against an in-memory registry that starts with Windows' own defaults: the
  // registry ends exactly as it began, and the journal is empty again.
  const reg = memoryRegistry();
  for (const t of all) for (const e of t.entries) if (e.off !== null) await reg.set(e.path, e.name, e.type, e.off);
  const snapshot = async () => JSON.stringify(await Promise.all(all.flatMap((t) => t.entries.map((e) => reg.get(e.path, e.name)))));
  const start = await snapshot();
  const journal = path.join(tmp, 'tweaks.json');
  const mgr = new TweakManager(all, reg, journal);
  const cat: Catalog = { platform: 'win32', manager: null, recipes: [], tools: [], commands: new Map() };
  const eng = new Engine(cat, path.join(tmp, 'logs'));
  for (const t of all) {
    if (t.detectOnly) continue; // changed by a command (powercfg), which the in-memory registry cannot run
    must(!(await mgr.isOn(t)), `tweak ${t.id} reads as on with Windows' defaults`);
    const on = await eng.runSteps('on', t.name, 'tweak', [mgr.step(t.id, true)], { elevated: true });
    must(on.steps[0].status === 'ok' && (await mgr.isOn(t)), `tweak ${t.id} did not turn on`);
    const off = await eng.runSteps('off', t.name, 'tweak', [mgr.step(t.id, false)], { elevated: true });
    must(off.steps[0].status === 'ok' && !(await mgr.isOn(t)), `tweak ${t.id} did not turn off`);
  }
  must((await snapshot()) === start, 'turning every tweak on and off did not leave the registry as it was');
  // A value that was REG_EXPAND_SZ with %windir% in it before a tweak comes back exactly, type and text,
  // even with the variable set (the tweak engine writes through reg.exe, never through %NAME% replacement).
  process.env.MK_WINSUITE_VAR = 'C:\\Expanded';
  for (const t of all.filter((x) => !x.detectOnly).slice(0, 12)) {
    const e = t.entries[0];
    const before = { type: 'REG_EXPAND_SZ', data: '%MK_WINSUITE_VAR%\\System32\\x.exe' };
    await reg.set(e.path, e.name, before.type, before.data);
    await eng.runSteps('on', t.name, 'tweak', [mgr.step(t.id, true)], { elevated: true });
    await eng.runSteps('off', t.name, 'tweak', [mgr.step(t.id, false)], { elevated: true });
    const after = await reg.get(e.path, e.name);
    must(after.exists && after.type === before.type && after.data === before.data, `tweak ${t.id} did not put back a REG_EXPAND_SZ value exactly: ${JSON.stringify(after)}`);
    await (e.off === null ? reg.del(e.path, e.name) : reg.set(e.path, e.name, e.type, e.off));
  }
  delete process.env.MK_WINSUITE_VAR;
  must(mgr.journalIds().length === 0, 'the tweak journal is not empty after turning everything off');
}

function debloat(defs: string): void {
  const lists = loadBloatLists(defs);
  const allow = loadAllowlist(defs).commands;
  // Never offered, whatever the scan says: the Store, App Installer, Edge, security, runtimes and Windows' own parts.
  for (const n of ['Microsoft.WindowsStore', 'Microsoft.DesktopAppInstaller', 'Microsoft.MicrosoftEdge.Stable', 'Microsoft.MicrosoftEdgeDevToolsClient', 'Microsoft.SecHealthUI', 'Microsoft.VCLibs.140.00', 'Microsoft.UI.Xaml.2.8', 'Microsoft.NET.Native.Runtime.2.2', 'Microsoft.WindowsAppRuntime.1.5', 'Microsoft.HEIFImageExtension', 'Microsoft.VP9VideoExtensions', 'Microsoft.AAD.BrokerPlugin', 'MicrosoftWindows.Client.WebExperience', 'Microsoft.Windows.ShellExperienceHost', 'Microsoft.WindowsTerminal', 'Microsoft.Windows.Photos'])
    must(isProtected(n, lists), `${n} must be protected`);
  for (const a of lists.apps) {
    must(a.name && !/!/.test(a.name) && a.name.length < 60, `bloatware entry ${a.match} needs a plain name`);
    must(!lists.protected.some((p) => globMatch(p, a.match) || globMatch(a.match, p)), `bloatware entry ${a.match} overlaps a protected app`);
    must(!a.store || /^[0-9A-Z]{12}$/.test(a.store), `bloatware entry ${a.match} has a Store ID that is not 12 letters and digits: ${a.store}`);
    must(!a.gone || (!a.store && /cannot be installed again/.test(a.note ?? '')), `bloatware entry ${a.match} is no longer offered by Microsoft, so it needs no Store ID and a note saying it cannot be installed again`);
    must(safeName(a.match.replace(/\*/g, 'x')), `bloatware entry ${a.match} has characters that cannot be used safely`);
    if (!a.match.includes('*')) {
      const cmd = removeCommand({ name: a.match, title: a.name }, lists, true);
      must(cmd.safety?.level === 'remove' && cmd.admin, `${a.match}: removing it must be marked remove, and for new accounts need administrator`);
      must(!removeCommand({ name: a.match, title: a.name }, lists, false).admin, `${a.match}: removing it for this account only must not need administrator`);
      const d = dangerProblems(cmd, allow);
      must(!d.length, `${a.match}: ${d.join('; ')}`);
    }
  }
  const paint3d = removeCommand({ name: 'Microsoft.MSPaint', title: 'Paint 3D' }, lists, false);
  must(/^Cannot be undone/.test(paint3d.safety?.undo ?? ''), 'removing an app Microsoft no longer offers must say it cannot be undone');
  // An app MendKit has no Store ID for is not promised an "Install again": only a Store search, which may find nothing.
  const money = removeCommand({ name: 'Microsoft.BingFinance', title: 'Money' }, lists, false);
  must(/Open in the Store/.test(money.safety?.undo ?? '') && !/Install again/.test(money.safety?.undo ?? '') && !/install it again/.test(money.friendly?.ok ?? ''), `removing an app without a Store ID promises a reinstall: ${money.safety?.undo} / ${money.friendly?.ok}`);
  must(/can only search the Store/.test(fs.readFileSync(path.join(defs, '..', 'renderer', 'debloat.js'), 'utf8')), 'the removal question must say which apps MendKit can only search the Store for');
  must(/cannot be installed again: Microsoft no longer offers/.test(fs.readFileSync(path.join(defs, '..', 'renderer', 'debloat.js'), 'utf8')), 'the removal question must name apps that cannot be installed again');
  const ticked = lists.apps.filter((a) => a.junk).map((a) => a.match);
  for (const keep of ['Microsoft.WindowsCalculator', 'Microsoft.WindowsCamera', 'Microsoft.WindowsAlarms', 'Microsoft.MicrosoftOfficeHub', 'Microsoft.OutlookForWindows', 'Microsoft.YourPhone', 'MicrosoftCorporationII.QuickAssist', 'MSTeams', 'MicrosoftTeams', 'Facebook.Facebook', 'BytedanceU.TikTok', 'Disney.37853FC22B2CE', 'SpotifyAB.SpotifyMusic', '5319275A.WhatsAppDesktop'])
    must(!ticked.some((m) => globMatch(m, keep)), `${keep} is useful to many people (or installed on purpose) and must not be ticked by default`);
  for (const junk of ['Microsoft.BingNews', 'king.com.CandyCrushSaga', 'Microsoft.Getstarted', 'Microsoft.MixedReality.Portal'])
    must(ticked.some((m) => globMatch(m, junk)), `${junk} should be ticked as not wanted`);

  // What the scan gives: PowerShell 5.1 can wrap a list as {value, Count}; system and non-removable apps are never offered.
  const scan = installedFromScan({
    user: { value: [
      { name: 'Microsoft.BingNews', full: 'Microsoft.BingNews_1_x64', system: false, nonRemovable: false },
      { name: 'Microsoft.WindowsStore', full: 'Microsoft.WindowsStore_1_x64', system: false, nonRemovable: false },
      { name: 'Microsoft.ZuneMusic', full: 'Microsoft.ZuneMusic_1_x64', system: true, nonRemovable: false },
      { name: 'Microsoft.GetHelp', full: 'Microsoft.GetHelp_1_x64', system: false, nonRemovable: true },
      { name: 'Contoso.Unknown', full: 'Contoso.Unknown_1_x64', system: false, nonRemovable: false },
      { name: "Bad'Name", full: 'x', system: false, nonRemovable: false },
    ], Count: 6 },
    provisioned: 'king.com.CandyCrushSaga',
  });
  must(scan.length === 7 && scan.find((p) => p.name === 'king.com.CandyCrushSaga')?.provisioned, 'the scan reading lost an app or the apps set up for new accounts');
  const off = offers(scan, lists).map((o) => o.name);
  must(off.includes('Microsoft.BingNews') && off.includes('king.com.CandyCrushSaga'), `listed junk apps must be offered: ${off}`);
  for (const n of ['Microsoft.WindowsStore', 'Microsoft.ZuneMusic', 'Microsoft.GetHelp', 'Contoso.Unknown', "Bad'Name"]) must(!off.includes(n), `${n} must never be offered`);
  const refuse = (name: string) => {
    try {
      removeCommand({ name, title: name }, lists, false);
      return false;
    } catch {
      return true;
    }
  };
  for (const n of ['Microsoft.WindowsStore', 'Microsoft.DesktopAppInstaller', 'Microsoft.MicrosoftEdge.Stable', 'Contoso.Unknown', "Microsoft.BingNews'; Remove-Item C:\\ -Recurse; '", 'Microsoft.BingNews*']) must(refuse(n), `removing ${n} must be refused`);
  must(removeCommand({ name: 'Microsoft.BingNews', title: 'News' }, lists, true).literalArgs && reinstallCommand('News', '9WZDNCRFHVFW').literalArgs, 'app removal and reinstall commands must be run as written, without %NAME% replacement');
  // A removal for this account that worked, followed by a failure for new accounts, still gets its Undo Center record.
  const picked = [
    { name: 'Microsoft.BingNews', user: true, provisioned: true },
    { name: 'Microsoft.Getstarted', user: true, provisioned: false },
    { name: 'Microsoft.Todos', user: true, provisioned: false },
    { name: 'Microsoft.GetHelp', user: false, provisioned: true },
  ];
  const st: Record<string, string> = { 'Microsoft.BingNews': 'failed', 'Microsoft.Getstarted': 'ok', 'Microsoft.Todos': 'failed', 'Microsoft.GetHelp': 'needs-admin' };
  const afterScan: InstalledPackage[] = [
    { name: 'Microsoft.BingNews', fullName: '', user: false, provisioned: true, system: false, nonRemovable: false },
    { name: 'Microsoft.Todos', fullName: 'x', user: true, provisioned: false, system: false, nonRemovable: false },
    { name: 'Microsoft.GetHelp', fullName: '', user: false, provisioned: true, system: false, nonRemovable: false },
  ];
  const rec = removedApps(picked, (o) => st[o.name], afterScan).map((o) => o.name);
  must(rec.join() === 'Microsoft.BingNews,Microsoft.Getstarted', `removed apps recorded for the Undo Center: ${rec}`);
  must(removedApps(picked, (o) => st[o.name], null).map((o) => o.name).join() === 'Microsoft.Getstarted', 'without a scan afterwards only finished removals may be recorded');
  // Mail and Calendar and People can hold the only copy of a customer's mail and contacts (POP accounts).
  for (const m of ['microsoft.windowscommunicationsapps', 'Microsoft.People']) must(/only copy/.test(lists.apps.find((a) => a.match === m)?.note ?? ''), `${m} must warn that it can hold the only copy of mail or contacts`);
  must(reinstallCommand('News', '9WZDNCRFHVFW').args.join(' ') === 'install --id 9WZDNCRFHVFW --source msstore --accept-package-agreements --accept-source-agreements --disable-interactivity', 'reinstalling must use the Store ID from the msstore source');
  let bad = false;
  try {
    reinstallCommand('x', 'Contoso.App; calc');
  } catch {
    bad = true;
  }
  must(bad, 'a reinstall with something that is not a Store ID must be refused');
}

function sysinfo(): void {
  // Product keys: decoding is the exact inverse of encoding, for old-style keys and keys with N in every place.
  const KEY_CHARS = 'BCDFGHJKMPQRTVWXY2346789';
  const samples = ['VK7JG-NPHTM-C97JM-9MPGT-3V66T', 'YTMG3-N6DKC-DKB77-7M9GH-8HVX7', 'W269N-WFGWX-YVC9B-4J6C9-T83GF', 'BBBBB-BBBBB-BBBBB-BBBBB-BBBBB', 'QRTVW-XY234-6789B-CDFGH-JKMPQ'];
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let i = 0; i < 24; i++) {
    const body = Array.from({ length: 24 }, () => KEY_CHARS[Math.floor(rnd() * 24)]).join('');
    const k = body.slice(0, i) + 'N' + body.slice(i);
    samples.push(k.match(/.{5}/g)!.join('-'));
  }
  for (const k of samples) must(decodeProductKey(encodeProductKey(k)) === k, `product key ${k} did not decode back to itself (got ${decodeProductKey(encodeProductKey(k))})`);
  must(decodeProductKey(Buffer.alloc(20)) === null, 'a short DigitalProductId must give no key');
  must(isGenericKey('vk7jg-nphtm-c97jm-9mpgt-3v66t') && !isGenericKey('QRTVW-XY234-6789B-CDFGH-JKMPQ'), 'generic Windows keys must be recognised, and only those');

  // Activation in plain words.
  const a = describeActivation({ product: 'Windows 10 Pro', build: '22631', status: 1, channel: 'Retail', partial: '3V66T', firmware: true });
  must(a.product === 'Windows 11 Pro' && a.activated && a.level === 'good' && a.keyEnds === '3V66T', `Windows 11 activation read wrong: ${JSON.stringify(a)}`);
  must(describeActivation({ product: 'Windows 10 Home', build: '19045', status: 1, channel: 'OEM:DM' }).product === 'Windows 10 Home', 'Windows 10 must stay Windows 10');
  const kms = describeActivation({ product: 'Windows 10 Pro', build: '22631', status: 1, channel: 'Volume:GVLK' });
  must(kms.level === 'attention' && /unofficial activation tool/.test(kms.note), 'activation from a licence server must be pointed out');
  must(describeActivation({ status: 0, channel: 'Retail' }).level === 'problem', 'not activated must be a problem');
  const none = describeActivation({ status: null });
  must(!none.activated && /No Windows product key/.test(none.note), 'no key installed must say so');
  for (const x of [a, kms, none]) must(!/!/.test(x.note + x.status + x.licence), 'activation wording must not shout');

  // Wi-Fi profiles exported by netsh.
  const xml = (name: string, auth: string, key: string | null, prot = false) => `<?xml version="1.0"?><WLANProfile><name>${name}</name><SSIDConfig><SSID><name>${name}</name></SSID></SSIDConfig><MSM><security><authEncryption><authentication>${auth}</authentication></authEncryption>${key === null ? '' : `<sharedKey><keyType>passPhrase</keyType><protected>${prot}</protected><keyMaterial>${key}</keyMaterial></sharedKey>`}</security></MSM></WLANProfile>`;
  const home = parseWlanXml(xml('Home &amp; Garden', 'WPA2PSK', 'p&lt;ss&amp;word'));
  must(home?.name === 'Home & Garden' && home.password === 'p<ss&word' && home.security === 'WPA2-Personal', `a Wi-Fi profile with its password was read wrong: ${JSON.stringify(home)}`);
  const locked = parseWlanXml(xml('Office', 'WPA3SAE', '01000000D08C9DDF0115D1118C7A00C04FC297EB', true));
  must(locked?.hasPassword && locked.password === null, 'an encrypted Wi-Fi key must not be shown as the password');
  const cafe = parseWlanXml(xml('Cafe', 'open', null));
  must(cafe && !cafe.hasPassword && cafe.password === null && /Open/.test(cafe.security), 'an open network has no password');
  must(parseWlanXml('<WLANProfile></WLANProfile>') === null, 'a profile with no name must be skipped');

  // Installed software: updates, system parts and duplicates left out; spreadsheet-safe file.
  const list = programsFromUninstall([
    { name: 'Mozilla Firefox (x64 en-GB)', version: '120.0', publisher: 'Mozilla', date: '20240105', size: 240000 },
    { name: 'Mozilla Firefox (x64 en-GB)', version: '120.0', publisher: 'Mozilla' },
    { name: 'Security Update for Microsoft Office (KB1234567)', version: '1' },
    { name: 'Some driver part', system: 1 },
    { name: 'Office part', parent: 'Office16' },
    { name: 'Hotfix thing', release: 'Hotfix' },
    { name: '=HYPERLINK("http://x")', version: '1', publisher: 'Evil, "Inc"' },
    { name: '' },
  ]);
  must(list.length === 2 && list[0].installed === '2024-01-05' && list[0].sizeMb === 234, `the Uninstall list was filtered wrong: ${JSON.stringify(list)}`);
  const csv = inventoryCsv(list, 'PC-1', new Date(2024, 0, 2));
  must(csv.startsWith('\ufeff') && csv.includes(`"'=HYPERLINK(""http://x"")"`) && csv.includes('"Evil, ""Inc"""') && csv.includes('\r\nName,Version,Publisher,Installed,Size (MB),Source\r\n'), `the inventory file is not spreadsheet-safe: ${csv}`);
  must(toCsv([['-1+2', '@x', 'plain']]).includes("'-1+2,'@x,plain"), 'cells that start like a formula must be made plain text');
  must(programsFromTabs('bash\t5.2\nzlib1g\t1.2\n\n', 'apt').length === 2, 'package lists must be read line by line');
  const mac = programsFromMac(JSON.stringify({ SPApplicationsDataType: [{ _name: 'Safari', version: '17.1', obtained_from: 'apple', lastModified: '2024-01-02T03:04:05Z' }, { _name: 'Zoom', version: '5', obtained_from: 'identified_developer', signed_by: ['Developer ID Application: Zoom'] }] }));
  must(mac.length === 2 && mac[0].publisher === 'Apple' && mac[0].installed === '2024-01-02' && mac[0].source === 'Apple' && mac[1].publisher === 'Zoom' && mac[1].source === 'Identified developer', `the Mac app list was read wrong: ${JSON.stringify(mac)}`);
  must(programsFromMac('not json').length === 0, 'a broken Mac app list must give an empty list');
  const txt = specsText('PC-1', [{ title: 'Processor', rows: [{ k: 'Model', v: 'Intel' }, { k: 'Cores', v: '4' }] }], new Date());
  must(txt.includes('Processor\r\n---------\r\nModel  Intel\r\nCores  4'), `the specs file is laid out wrong: ${txt}`);
}

function toolbox(root: string, defs: string): void {
  const tb = loadToolbox(defs);
  const ids = Object.fromEntries((['win32', 'darwin', 'linux'] as const).map((p) => [p, new Set((JSON.parse(fs.readFileSync(path.join(defs, `commands.${p}.json`), 'utf8')) as { id: string }[]).map((c) => c.id))])) as Record<'win32' | 'darwin' | 'linux', Set<string>>;
  const probs = toolboxProblems(tb, ids);
  must(!probs.length, `toolbox: ${probs.join('; ')}`);
  const win = loadCatalog(defs, 'win32', () => true);
  const groups = toolboxGroups(tb, win);
  const listed = groups.flatMap((g) => g.items.map((i) => i.id));
  // The new Windows repairs are all in the toolbox, and the network ones come last.
  for (const id of ['start-reregister', 'store-reregister', 'wmi-salvage', 'icon-cache-rebuild', 'firewall-reset', 'windows-update-reset', 'sfc', 'dism-restore', 'office-repair', 'teams-cache', 'driver-restore']) must(listed.includes(id), `${id} should be in the repair toolbox`);
  must(groups[groups.length - 1].id === 'network', 'the network repairs must run last, because the connection drops');
  const plan = toolboxPlan(tb, win, ['ip-reset', 'sfc', 'temp-cleanup']);
  must(plan.steps.map((s) => s.id).join() === 'temp-cleanup,sfc,ip-reset' && plan.risky && plan.net === 'restore-point', `the toolbox runs in the wrong order or without a restore point: ${plan.steps.map((s) => s.id)}`);
  const safe = toolboxPlan(tb, win, ['wmi-check', 'sfc']);
  must(!safe.risky && safe.net === null, 'repairs that change nothing need no question and no restore point');
  for (const bad of [['format-c'], ['restore-point'], []]) {
    let threw = false;
    try {
      toolboxPlan(tb, win, bad);
    } catch {
      threw = true;
    }
    must(threw, `the toolbox must refuse ${JSON.stringify(bad)}`);
  }
  // On Linux, commands for another package manager are left out of the catalog, and so out of the toolbox.
  const lin = loadCatalog(defs, 'linux', (bin) => bin !== 'dnf' && bin !== 'pacman' && bin !== 'zypper' && bin !== 'pacman-key' && bin !== 'paccache');
  const linIds = toolboxGroups(tb, lin).flatMap((g) => g.items.map((i) => i.id));
  must(linIds.includes('apt-configure') && !linIds.includes('dnf-check'), 'the Linux toolbox must only show this system\'s package manager');
  // Each system sees its own wording, and a row's warning says something its description does not already say.
  const mac = loadCatalog(defs, 'darwin', () => true);
  const allLin = loadCatalog(defs, 'linux', () => true);
  for (const [cat, name] of [[win, 'Windows'], [mac, 'Mac'], [allLin, 'Linux']] as const) {
    for (const g of toolboxGroups(tb, cat)) {
      if (cat !== win) must(!/windows/i.test(`${g.title} ${g.about}`), `the ${name} toolbox group "${g.title}" talks about Windows: ${g.about}`);
      for (const it of g.items) {
        const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2));
        const d = words(it.description);
        const w = words(it.warn);
        if (!w.size) continue;
        const shared = [...d].filter((x) => w.has(x)).length / Math.min(d.size, w.size);
        must(shared < 0.8, `${name} toolbox: "${it.name}" shows nearly the same words twice (description "${it.description}", warning "${it.warn}")`);
      }
    }
  }

  // The screens ask before anything that changes the computer, and never show a password or key outside the screen.
  const r = (f: string) => fs.readFileSync(path.join(root, 'renderer', f), 'utf8');
  const tbx = r('toolbox.js');
  must(/if \(!risky\.length\) return start\(\);\s*confirmFirst\(go,/.test(tbx), 'the toolbox must ask before running repairs that change something');
  const db = r('debloat.js');
  must(db.indexOf('confirmFirst(go') > 0 && db.indexOf('confirmFirst(go') < db.indexOf('api.debloatRemove('), 'removing apps must ask first');
  const si = r('sysinfo.js');
  must(!/console\.|migSafeStatus\([^)]*(value|password|key)/i.test(si), 'the System information screen must not send a password or key anywhere but the screen');
  for (const f of ['sysinfo.ts', 'sysinfoprobe.ts']) must(!/console\.|appendFileSync|engine\.run[^(]*\([^)]*(password|key)/i.test(fs.readFileSync(path.join(root, 'src', 'main', f), 'utf8')), `src/main/${f} must not log a password or product key`);
  for (const f of ['debloat.js', 'sysinfo.js', 'toolbox.js']) must(!/!['"`]/.test(r(f).replace(/!\w|!=|!\(|!\[/g, '')), `${f} has an exclamation mark in its wording`);
}

/**
 * The BitLocker actions follow one switch (ENC.BITLOCKER_ACTIONS_ON, on since they were held in 0.20.0). Off: no
 * button for them on the screen, and every one refused by the main process. On: everything as designed, the guide
 * describes the buttons, and a new recovery key can never reach the run log.
 */
function bitlockerHeld(root: string): void {
  const v = (o: Partial<ENC.WinVolume>): ENC.WinVolume => ({ mount: 'C:', type: 'OperatingSystem', status: 'FullyEncrypted', protection: 'On', percent: 100, method: 'XtsAes128', lock: 'Unlocked', autoUnlock: false, protectors: [{ type: 'Tpm', id: '{A}' }, { type: 'RecoveryPassword', id: '{B}' }], ...o });
  const facts: ENC.EncryptionFacts = { platform: 'win32', elevated: true, win: { quick: [], volumes: [v({}), v({ mount: 'D:', type: 'Data', autoUnlock: true }), v({ mount: 'E:', type: 'Data', protectors: [{ type: 'ExternalKey', id: '{C}' }] }), v({ mount: 'F:', type: 'Data', protection: 'Off', suspendCount: 0 })], backups: [], microsoftAccount: true, workAccount: false, domain: false } };
  const checks = ENC.encryptionChecks(facts);
  const actions = (cs: ENC.EncCheck[]) => cs.flatMap((c) => c.actions);
  for (const a of ENC.BITLOCKER_HELD_ACTIONS) must(actions(checks).includes(a), `the sample should offer ${a} when the actions are on`);
  must(JSON.stringify(ENC.shownChecks(checks, true)) === JSON.stringify(checks), 'with the BitLocker actions on, the screen must show the checks unchanged');
  must(ENC.BITLOCKER_ACTIONS_ON, 'the BitLocker actions were switched back on: BITLOCKER_ACTIONS_ON must be true');
  must(JSON.stringify(ENC.shownChecks(checks)) === JSON.stringify(checks), 'with the switch on, the screen must offer every BitLocker action');
  const shown = ENC.shownChecks(checks, false);
  for (const a of ENC.BITLOCKER_HELD_ACTIONS) must(!actions(shown).includes(a), `held BitLocker action ${a} is still offered on the screen`);
  for (const c of shown.filter((x, i) => checks[i].actions.some((a) => ENC.BITLOCKER_HELD_ACTIONS.includes(a)))) must(c.actions.includes('open-bitlocker') && /BitLocker settings|manage-bde/.test(c.message), `${c.id} must say what to do in Windows instead`);
  must(/manage-bde -protectors -add E: -RecoveryPassword/.test(shown.find((c) => c.id === 'vol:E::nokey')?.message ?? ''), 'a drive with no recovery key must say how to add one with Windows');
  let threw = false;
  try {
    ENC.refuseHeldBitLocker(false);
  } catch {
    threw = true;
  }
  must(threw, 'a held BitLocker action must be refused');
  ENC.refuseHeldBitLocker(true);
  ENC.refuseHeldBitLocker();
  // A new recovery key must never reach the run log: the cmdlet's output (which holds it) and its warning (which
  // prints it) are thrown away, and the step prints only the key's ID. Showing and saving read the key outside the
  // runner, so it is never logged either.
  const add = ENC.addKeyCommand('C:');
  const addText = JSON.stringify(add);
  must(/Add-BitLockerKeyProtector[^|]*-WarningAction SilentlyContinue[^|]*\| Out-Null/.test(addText), 'adding a key must discard the cmdlet output and warning, which contain the new key');
  must(!/RecoveryPassword(?!Protector|')/.test(addText.replace(/KeyProtectorType -eq 'RecoveryPassword'/g, '')), 'adding a key must never print a RecoveryPassword value');
  must(/NEW_KEY_ID/.test(addText), 'adding a key must print only the new key ID');
  const probe = fs.readFileSync(path.join(root, 'src', 'main', 'encryptionprobe.ts'), 'utf8');
  must(/export async function windowsRecoveryKeys[\s\S]{0,200}powershellScript\(/.test(probe), 'the recovery key must be read outside the run log (powershellScript)');
  // Every held action refuses first thing in the main process, and the screen and the Undo Center follow the switch.
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'encryption.ts'), 'utf8');
  for (const ch of ['encryption-keys', 'encryption-save-key', 'encryption-suspend', 'encryption-resume', 'encryption-add-key', 'encryption-remove-added-key']) {
    const at = main.indexOf(`ipcMain.handle('${ch}'`);
    must(at >= 0 && /^[^\n]*\n\s*refuseHeldBitLocker\(\);/.test(main.slice(at)), `${ch} must refuse first thing while the BitLocker actions are held`);
  }
  must(/checks: shownChecks\(encryptionChecks\(facts\)\)/.test(main) && /'encryption-added-keys', \(\) => \(BITLOCKER_ACTIONS_ON \? readAdded\(\) : \[\]\)/.test(main), 'the scan and the Undo Center must follow the BitLocker switch');
  must(/case 'open-bitlocker'/.test(fs.readFileSync(path.join(root, 'renderer', 'encryption.js'), 'utf8')), 'the screen must offer Windows\' BitLocker settings');
  const guide = (JSON.parse(fs.readFileSync(path.join(root, 'definitions', 'guides.json'), 'utf8')) as { id: string }[]).find((g) => g.id === 'mk-encryption');
  must(/click Save the key to a file/i.test(JSON.stringify(guide)) && /click Add a recovery key/i.test(JSON.stringify(guide)), 'with the BitLocker actions on, the guide must describe MendKit\'s buttons');
  must(!/switched off in this version/i.test(JSON.stringify(guide)), 'the drive encryption guide still says the BitLocker buttons are switched off');
}

export async function winsuiteTests(root: string): Promise<void> {
  const defs = path.join(root, 'definitions');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-winsuite-'));
  try {
    repairs(defs);
    console.log('windows suite: repairs, recipes and symptoms connected; network-dropping repairs never run by a check pass OK');
    await tweaks(defs, tmp);
    console.log('windows suite: every tweak on and off leaves the registry exactly as it was; no security or update service touched OK');
    debloat(defs);
    console.log('windows suite: app removal never offers the Store, App Installer, Edge, security or system apps; removals can be undone, and apps Microsoft retired say they cannot OK');
    sysinfo();
    console.log('windows suite: product keys, activation, Wi-Fi profiles, installed software and specs files read and written correctly OK');
    toolbox(root, defs);
    console.log('windows suite: repair toolbox lists real commands, runs them in order with a restore point first, and asks first OK');
    bitlockerHeld(root);
    console.log('BitLocker actions held for this release: no buttons, refused by the main process, Windows\' own settings offered instead; read-only status unchanged OK');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  winsuiteTests(path.join(__dirname, '..', '..')).catch((err) => {
    console.error(String(err?.stack ?? err));
    process.exit(1);
  });
}
