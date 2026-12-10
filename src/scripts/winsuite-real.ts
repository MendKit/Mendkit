/**
 * Real-machine checks for the Windows repair suite, run at the end of windows-check on GitHub's Windows
 * machines (disposable virtual machines, so changes are safe there):
 *   - every Windows tweak is turned on and off through MendKit's engine, and each registry value it touches
 *     must come back exactly as it was;
 *   - the repairs that are safe on a machine MendKit does not own are run for real, with their undo where
 *     they have one: the font cache, the clock, the firewall reset (then its saved rules imported back), the
 *     disk check at restart (then cancelled), driver backup and restore, the Visual C++ runtimes, the WMI
 *     check and salvage;
 *   - app removal: the real scan, the protected apps never offered, the removal script run for real on a
 *     listed app that is not installed (so nothing is removed), and every Store ID in the list looked up in
 *     the Microsoft Store through winget;
 *   - system information: activation, the decoded product key against the last five characters Windows
 *     reports (the key itself is never printed), Wi-Fi networks, the installed software list;
 *   - the repair toolbox: a run of repairs that change nothing, through the same plan the screen uses.
 * Nothing here restarts the machine or drops its network.
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog } from '../engine/catalog';
import { Engine } from '../engine/runner';
import { loadTweaks, TweakManager, windowsRegistry } from '../engine/tweaks';
import { isProtected, loadBloatLists, offers, reinstallCommand, removeCommand } from '../engine/debloat';
import { describeActivation, inventoryCsv } from '../engine/sysinfo';
import { loadToolbox, toolboxGroups, toolboxPlan } from '../engine/toolbox';
import { scanInstalledApps } from '../main/debloatprobe';
import { listWifi, readActivation, readProductKeys, readPrograms } from '../main/sysinfoprobe';

const fail = (m: string) => {
  console.error(`FAIL: ${m}`);
  process.exitCode = 1;
};
const say = (m: string) => console.log(`  ${m}`);
const ps = (script: string) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout: 300000 });

/** Tweaks that cannot work on a cloud virtual machine, with the reason. */
const TWEAK_SKIP: Record<string, string> = {
  'hibernation-off': 'virtual machines here cannot hibernate, so powercfg refuses to turn it back on',
};

export async function winsuiteReal(root: string): Promise<void> {
  console.log('\n== Windows repair suite on this machine: every tweak on and off, safe repairs for real');
  const defs = path.join(root, 'definitions');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-winsuite-'));
  const cat = loadCatalog(defs, 'win32');
  const eng = new Engine(cat, path.join(tmp, 'logs'));
  const opts = { elevated: true };

  // 1. Tweaks: on, then off, and every value it touched is back exactly as it was.
  const { tweaks } = loadTweaks(defs, 'win32');
  const mgr = new TweakManager(tweaks, windowsRegistry, path.join(tmp, 'tweaks.json'));
  let tested = 0;
  let reversed = 0;
  for (const t of tweaks) {
    if (TWEAK_SKIP[t.id]) {
      say(`${t.id}: skipped, ${TWEAK_SKIP[t.id]}`);
      continue;
    }
    const before = await Promise.all(t.entries.map((e) => windowsRegistry.get(e.path, e.name)));
    if (await mgr.isOn(t)) {
      // Already on here: the other way round, off and then on again, must also leave it exactly as it was.
      const off = await eng.runSteps('tweak-off', t.name, 'tweak', [mgr.step(t.id, false)], opts);
      if (off.steps[0].status !== 'ok' || (await mgr.isOn(t))) {
        fail(`tweak ${t.id} (on here already) did not turn off: ${off.steps[0].note ?? off.steps[0].status}`);
        continue;
      }
      const on = await eng.runSteps('tweak-on', t.name, 'tweak', [mgr.step(t.id, true)], opts);
      const after = await Promise.all(t.entries.map((e) => windowsRegistry.get(e.path, e.name)));
      if (on.steps[0].status !== 'ok' || !(await mgr.isOn(t))) fail(`tweak ${t.id} (on here already) did not turn back on: ${on.steps[0].note ?? on.steps[0].status}`);
      else if (JSON.stringify(after) !== JSON.stringify(before)) fail(`tweak ${t.id} (on here already) did not put the registry back exactly: before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
      else {
        say(`${t.id}: already on here, so turned off and back on instead`);
        reversed++;
      }
      continue;
    }
    const on = await eng.runSteps('tweak-on', t.name, 'tweak', [mgr.step(t.id, true)], opts);
    if (on.steps[0].status !== 'ok' || !(await mgr.isOn(t))) {
      fail(`tweak ${t.id} did not turn on: ${on.steps[0].note ?? on.steps[0].status} ${fs.readFileSync(on.logFile, 'utf8').slice(-600)}`);
      continue;
    }
    const off = await eng.runSteps('tweak-off', t.name, 'tweak', [mgr.step(t.id, false)], opts);
    const after = await Promise.all(t.entries.map((e) => windowsRegistry.get(e.path, e.name)));
    if (off.steps[0].status !== 'ok' || (await mgr.isOn(t))) fail(`tweak ${t.id} did not turn off: ${off.steps[0].note ?? off.steps[0].status}`);
    else if (JSON.stringify(after) !== JSON.stringify(before)) fail(`tweak ${t.id} did not put the registry back exactly: before ${JSON.stringify(before)}, after ${JSON.stringify(after)}`);
    else tested++;
  }
  say(`tweaks: ${tested} turned on and back off, ${reversed} (on already) off and back on, of ${tweaks.length}; registry exactly as before`);

  // A value that is REG_EXPAND_SZ with %windir% in it before a tweak must come back exactly as it was: same
  // type, %windir% not replaced. Planted on this account's file extensions setting, then put back.
  {
    const t = tweaks.find((x) => x.id === 'file-extensions')!;
    const e = t.entries[0];
    const orig = await windowsRegistry.get(e.path, e.name);
    try {
      await windowsRegistry.set(e.path, e.name, 'REG_EXPAND_SZ', '%windir%\\mendkit-check.exe');
      await eng.runSteps('tweak-on', t.name, 'tweak', [mgr.step(t.id, true)], opts);
      await eng.runSteps('tweak-off', t.name, 'tweak', [mgr.step(t.id, false)], opts);
      const after = await windowsRegistry.get(e.path, e.name);
      const kind = ps(`(Get-Item 'Registry::${e.path.replace(/^HKCU/, 'HKEY_CURRENT_USER')}').GetValueKind('${e.name}')`).stdout.trim();
      if (after.type !== 'REG_EXPAND_SZ' || after.data !== '%windir%\\mendkit-check.exe' || kind !== 'ExpandString') fail(`a REG_EXPAND_SZ value was not put back exactly after a tweak: ${JSON.stringify(after)} (${kind})`);
      else say('tweaks: a REG_EXPAND_SZ value with %windir% in it came back exactly after on and off');
    } finally {
      if (orig.exists) await windowsRegistry.set(e.path, e.name, orig.type!, orig.data!);
      else await windowsRegistry.del(e.path, e.name);
    }
  }

  // 2. Repairs run for real.
  const run = async (id: string, allow: RegExp | null = null) => {
    const s = await eng.runCommands(id, id, [id], opts);
    const st = s.steps[0];
    const out = fs.readFileSync(s.logFile, 'utf8');
    const good = st.status === 'ok' && st.friendly.level !== 'problem';
    say(`${id}: ${st.status} ${st.friendly.level}: ${st.friendly.message}`);
    if (!good && !(allow && allow.test(out))) fail(`${id} gave ${st.status}/${st.friendly.level}: ${out.slice(-1500)}`);
    return { st, out };
  };
  await run('font-cache-rebuild');
  // The clock: Azure machines take their time from the host, so a refused resync is allowed when Windows says why.
  await run('time-sync', /0x800705B4|0x80072EE2|no time data|did not resync|The computer did not resync/i);
  await run('start-search-restart');
  await run('store-reregister');

  // Firewall reset, then its saved rules imported back.
  const count = () => Number(ps('(Get-NetFirewallRule).Count').stdout.trim());
  const rules = count();
  const fw = await run('firewall-reset');
  const saved = /FIREWALL_RESET: (.+\.wfw)/.exec(fw.out)?.[1]?.trim();
  if (!saved || !fs.existsSync(saved)) fail(`the firewall rules were not saved before the reset: ${saved}`);
  else {
    const back = ps(`netsh.exe advfirewall import "${saved}"`);
    const now = count();
    if (back.status !== 0 || now !== rules) fail(`importing the saved firewall rules did not put them back: ${rules} before, ${now} after: ${back.stdout}`);
    else say(`firewall: ${rules} rules saved, reset, and all ${now} imported back from the saved file`);
  }

  // Disk check at restart, then cancelled so the machine never runs it.
  const bootExec = () => ps("(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Session Manager').BootExecute -join '|'").stdout.trim();
  const be = bootExec();
  try {
    await run('chkdsk-schedule');
    if (!/autochk.*C:/i.test(bootExec())) fail(`the disk check was not set for the next start: ${bootExec()}`);
  } finally {
    ps('chkntfs.exe /d');
    if (bootExec() !== be) fail(`cancelling the disk check did not put the start-up list back: ${be} then ${bootExec()}`);
    else say('disk check: set for the next start, then cancelled with chkntfs /d');
  }

  // Driver backup, then the same drivers added back.
  await run('driver-backup');
  await run('driver-restore');

  // Visual C++ runtimes through winget.
  await run('vcredist-repair');

  // WMI: check, salvage (keeps the data), check again.
  await run('wmi-check');
  await run('wmi-salvage');
  await run('wmi-check');

  // 3. Removing preinstalled apps.
  const lists = loadBloatLists(defs);
  const installed = await scanInstalledApps();
  if (!installed || !installed.length) fail('the installed apps could not be read');
  else {
    const offered = offers(installed, lists);
    const wrong = offered.filter((o) => isProtected(o.name, lists) || installed.some((p) => p.name === o.name && (p.system || p.nonRemovable)));
    if (wrong.length) fail(`protected or system apps were offered for removal: ${wrong.map((o) => o.name)}`);
    say(`apps: ${installed.length} installed packages read, ${installed.filter((p) => p.provisioned).length} set up for new accounts, ${offered.length} offered for removal (${offered.map((o) => o.name).join(', ') || 'none'})`);
    // The removal itself, for real, on a listed app that is not here: the scripts must run and remove nothing.
    const absent = lists.apps.find((a) => !a.match.includes('*') && !installed.some((p) => p.name === a.match));
    if (absent) {
      const s = await eng.runSteps('debloat-remove', 'Remove apps', 'command', [removeCommand({ name: absent.match, title: absent.name }, lists, true)], opts);
      const out = fs.readFileSync(s.logFile, 'utf8');
      if (s.steps[0].status !== 'ok' || !/REMOVED_FOR_THIS_ACCOUNT: 0/.test(out) || !/REMOVED_FOR_NEW_ACCOUNTS: 0/.test(out)) fail(`removing ${absent.match} (not installed) did not run cleanly: ${out.slice(-1500)}`);
      else say(`app removal script: ran for real on ${absent.match} (not installed here), removed nothing, said so: ${s.steps[0].friendly.message}`);
    }
    // A real removal and reinstall, on an offered app that the Store still has (this account only).
    const real = offered.find((o) => o.store && o.user && !o.gone);
    if (real) {
      const here = () => ps(`@(Get-AppxPackage -Name '${real.name}').Count`).stdout.trim() !== '0';
      const rm = await eng.runSteps('debloat-remove', 'Remove apps', 'command', [removeCommand(real, lists, false)], opts);
      if (rm.steps[0].status !== 'ok' || here()) fail(`removing ${real.name} did not remove it: ${fs.readFileSync(rm.logFile, 'utf8').slice(-1500)}`);
      else {
        const back = await eng.runSteps('debloat-reinstall', `Install ${real.title} again`, 'tool', [reinstallCommand(real.title, real.store!)], opts);
        const log = fs.readFileSync(back.logFile, 'utf8');
        if (back.steps[0].status === 'ok' && here()) say(`app removal: ${real.name} removed for real, then installed again from the Microsoft Store (${real.store})`);
        else if (/0x8a15[0-9a-f]{4}|No applicable installer|not supported/i.test(log) && !here()) say(`app removal: ${real.name} removed for real; installing it again from the Store did not work on this Windows Server machine: ${log.trim().split('\n').slice(-3).join(' ')}`);
        else fail(`installing ${real.name} again did not work: ${log.slice(-1500)}`);
      }
    } else say('app removal: no offered app with a Store ID is installed here, so no real removal was tried');
  }
  // Every Store ID in the list must be a real Store product, so Install again works. The Store source can be
  // missing on Windows Server; then this is skipped with a note.
  const ids = [...new Set(lists.apps.map((a) => a.store).filter((x): x is string => !!x))];
  const show = (id: string) => spawnSync('winget.exe', ['show', '--id', id, '--source', 'msstore', '--accept-source-agreements', '--disable-interactivity'], { encoding: 'utf8', timeout: 120000 });
  // App Installer's own Store ID, to tell a Store source that does not work here from a wrong ID in the list.
  const probe = show('9NBLGGH4NNS1');
  if (probe.status !== 0 || !/Found /.test(probe.stdout)) say(`Store IDs: not checked, the Microsoft Store source is not usable here: ${(probe.stdout || probe.stderr || String(probe.error)).trim().split('\n').slice(-2).join(' ')}`);
  else {
    const missing: string[] = [];
    for (const id of ids) {
      const r = show(id);
      if (r.status !== 0 || !/Found /.test(r.stdout)) missing.push(`${id} (${lists.apps.find((a) => a.store === id)?.name}): ${r.stdout.trim().split('\n').pop()}`);
    }
    if (missing.length) fail(`these Store IDs in definitions/bloatware.json are not in the Microsoft Store, so Install again would fail:\n    ${missing.join('\n    ')}`);
    else say(`Store IDs: all ${ids.length} found in the Microsoft Store`);
  }

  // 4. System information. The product key is compared, never printed.
  const act = await readActivation();
  if (!act) fail('Windows activation could not be read');
  else {
    const a = describeActivation(act);
    say(`activation: ${a.product}, ${a.status}, ${a.licence}, key in the firmware: ${a.firmwareKey ? 'yes' : 'no'}`);
    const keys = await readProductKeys();
    if (!keys) fail('the product key could not be read');
    else if (a.keyEnds && keys.installed) {
      if (!keys.installed.endsWith(a.keyEnds)) fail(`the decoded product key does not end in the five characters Windows reports (${a.keyEnds})`);
      else say(`product key: decoded, ends in the same five characters Windows reports${keys.installedGeneric ? ' (a generic key)' : ''}`);
    } else say(`product key: ${keys.installed ? 'decoded' : 'none stored'}, Windows reports ${a.keyEnds ? 'a partial key' : 'no partial key'}`);
  }
  const wifi = await listWifi();
  say(`Wi-Fi: ${wifi.networks.length} saved networks${wifi.note ? `: ${wifi.note}` : ''}`);
  if (fs.readdirSync(os.tmpdir()).some((f) => f.startsWith('mk-wlan-'))) fail('the Wi-Fi export folder was left behind in the temporary folder');
  const progs = await readPrograms();
  if (progs.length < 20 || !progs.some((p) => /^Git\b|Node\.js|PowerShell/i.test(p.name))) fail(`the installed software list looks wrong: ${progs.length} entries, ${progs.slice(0, 10).map((p) => p.name)}`);
  else say(`installed software: ${progs.length} entries (${progs.filter((p) => p.source === 'Microsoft Store').length} from the Store), spreadsheet ${inventoryCsv(progs, 'ci', new Date()).length} characters`);

  // 5. The repair toolbox: the same plan the screen sends, with repairs that change nothing.
  const tb = loadToolbox(defs);
  const groups = toolboxGroups(tb, cat);
  const plan = toolboxPlan(tb, cat, ['wmi-check', 'font-cache-rebuild']);
  if (plan.risky || plan.net) fail('repairs that change nothing were planned with a question or restore point');
  const tbRun = await eng.runCommands('repair-toolbox', 'Repair toolbox', plan.steps.map((c) => c.id), opts);
  if (tbRun.steps.length !== 2 || tbRun.steps.some((x) => x.status !== 'ok')) fail(`the toolbox run failed: ${JSON.stringify(tbRun.steps.map((x) => [x.command, x.status]))}`);
  else say(`repair toolbox: ${groups.length} groups, ${groups.reduce((n, g) => n + g.items.length, 0)} repairs on this machine; ran ${plan.steps.map((c) => c.id).join(', ')} in order`);
  fs.rmSync(tmp, { recursive: true, force: true });
}

/**
 * The parts of the suite that also work on a Mac and on Linux, read for real on this machine: the installed
 * software list, saved Wi-Fi networks (passwords are never asked for here), and the repair toolbox's groups.
 * Called at the end of mac-check and linux-check.
 */
export async function infoReal(root: string, platform: 'darwin' | 'linux'): Promise<void> {
  console.log('\n== System information and repair toolbox on this machine');
  const progs = await readPrograms();
  if (progs.length < 5) fail(`the installed software list looks wrong: ${progs.length} entries`);
  else {
    const by: Record<string, number> = {};
    for (const p of progs) by[p.source] = (by[p.source] ?? 0) + 1;
    say(`installed software: ${progs.length} entries (${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(', ')}), spreadsheet ${inventoryCsv(progs, 'ci', new Date()).length} characters`);
  }
  try {
    const wifi = await listWifi();
    say(`Wi-Fi: ${wifi.networks.length} saved networks${wifi.note ? `: ${wifi.note}` : ''}`);
  } catch (err) {
    fail(`listing Wi-Fi networks threw instead of explaining: ${err}`);
  }
  const cat = loadCatalog(path.join(root, 'definitions'), platform);
  const groups = toolboxGroups(loadToolbox(path.join(root, 'definitions')), cat);
  say(`repair toolbox: ${groups.length} groups, ${groups.reduce((n, g) => n + g.items.length, 0)} repairs on this machine (${groups.map((g) => g.id).join(', ')})`);
  if (platform === 'darwin' && !groups.length) fail('the Mac repair toolbox is empty');
}
