/**
 * The safety rules, enforced. Run by the smoke test (npm test) on every system.
 *
 * MendKit works on customers' computers, so no action may remove, overwrite or break something without the
 * technician clearly choosing it, and every risky action needs a way back. These checks fail the build when
 * a command, a recipe or a piece of code breaks that. docs/SAFETY.md lists every action and its safety net.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog, PLATFORMS } from '../engine/catalog';
import { Engine, toolCommand } from '../engine/runner';
import { Catalog, CommandDef, PackageManager, ToolDef } from '../engine/types';
import { dangerProblems, isRisky, loadAllowlist, looksMutating, recipeProblems, requireConfirmed, safetyProblems, sourceProblems } from '../engine/safety';
import { appUpdateCommands } from '../engine/appupdates';
import { OLD_KERNELS_SCRIPT } from '../engine/kernels';
import { winSpaceCategories } from '../engine/wintools';
import { regRemoveArgs } from '../engine/browsers';
import { linuxDownloadCommand } from '../engine/offline';
import { grantAccessCommand, grantRecord, isLiveProfile, revokeAccessCommand } from '../engine/olddrive';
import { freeTarget } from '../engine/backup';
import { runBackup, runRestore } from '../engine/backup';
import { driveFingerprint, isProtected, linuxDiskHolds, macPhysicalDisk } from '../engine/wipe';
import { APPLY_SAFETY, applyPlan, emptyBundle, undoCommand, UndoRecord } from '../engine/sysmove';
import { hiveLoadScript, HIVE_SWEEP_SCRIPT } from '../engine/olddrive';
import { memtesterCommand } from '../engine/memtest';

export async function runSafetyChecks(root: string): Promise<void> {
  const defs = path.join(root, 'definitions');
  const problems: string[] = [];
  const allow = loadAllowlist(defs);

  // 1. Every catalog command says what it does to the computer; risky ones carry a warning and an undo;
  //    nothing marked "read" changes anything; dangerous text is on the allowlist with a reason;
  //    and risky recipe steps come after a restore point or snapshot.
  let commands = 0;
  let risky = 0;
  for (const platform of PLATFORMS) {
    const catalog = loadCatalog(defs, platform, () => true);
    for (const c of catalog.commands.values()) {
      commands++;
      if (isRisky(c)) risky++;
      problems.push(...safetyProblems(c));
      if (c.safety?.level === 'read' && looksMutating(c)) problems.push(`${platform} "${c.id}" is marked read but its command line changes something`);
      problems.push(...dangerProblems(c, allow.commands, `${platform} `));
      // The real-machine checks run every command marked readOnly for real, so it must be one that changes nothing.
      if ((c as CommandDef & { readOnly?: boolean }).readOnly && c.safety?.level !== 'read') problems.push(`${platform} "${c.id}" is marked readOnly but its safety level is ${c.safety?.level}; only "read" commands may be run as checks`);
    }
    for (const r of catalog.recipes) problems.push(...recipeProblems(r, platform, catalog.commands));
    // A safety net that is itself risky, or missing, would make the recipe rule meaningless.
    const net = catalog.commands.get(platform === 'win32' ? 'restore-point' : 'snapshot');
    if (!net || isRisky(net)) problems.push(`${platform} has no usable restore point or snapshot command`);
  }

  // 2. Commands MendKit builds at run time are held to the same allowlist.
  const tools = JSON.parse(fs.readFileSync(path.join(defs, 'tools.json'), 'utf8')) as ToolDef[];
  const built: CommandDef[] = [];
  for (const t of tools) {
    for (const m of Object.keys(t.packages) as PackageManager[]) {
      const install = toolCommand(t, 'install', m);
      if (/\buninstall\b|\bremove\b| -R /.test([install.exec, ...install.args].join(' '))) problems.push(`Installing ${t.id} with ${m} can remove something`);
      const remove = toolCommand(t, 'remove', m);
      // apt, dnf and zypper remove dependants without asking: the removal must check first and stop if anything else would go.
      if (['apt', 'dnf', 'zypper'].includes(m) && !/MK_NEEDED_BY[^]*exit 1[^]*exec /.test(remove.args.join(' '))) problems.push(`Removing ${t.id} with ${m} does not check first whether other packages would go with it`);
      built.push(install, remove);
    }
  }
  const sample = [{ id: 'Mozilla.Firefox', name: 'Firefox', current: '1', available: '2', source: 'winget' }];
  built.push(...appUpdateCommands('win32', sample), ...appUpdateCommands('darwin', [{ id: 'cask:firefox', name: 'Firefox', current: '1', available: '2' }]));
  for (const c of appUpdateCommands('win32', sample)) if (/Run 'uninstall'|winget(\.exe)? uninstall|--uninstall-previous/.test(c.args.join(' '))) problems.push(`${c.id} can uninstall an app`);
  for (const cat of winSpaceCategories({ local: 'C:\\Users\\x\\AppData\\Local', temp: 'C:\\Users\\x\\AppData\\Local\\Temp' })) if (cat.step && 'exec' in cat.step) built.push(cat.step);
  const who = { user: 'tech', uid: 1000, sid: 'S-1-5-21-1-2-3-1001' };
  for (const [p, home] of [['win32', 'E:\\Users\\Ann'], ['darwin', '/Volumes/Old/Users/ann'], ['darwin', '/Users/Shared/old/ann'], ['linux', '/media/tech/old/home/ann']] as const) {
    const g = grantAccessCommand(p, home, who, '/tmp/acl.txt');
    built.push(g, revokeAccessCommand(grantRecord(p, home, who, '', '/tmp/acl.txt')), revokeAccessCommand(grantRecord(p, home, who, 'MODES_CHANGED', '/tmp/acl.txt')));
  }
  built.push({ id: 'force-policy', name: '', description: '', exec: 'powershell.exe', args: regRemoveArgs('HKLM\\SOFTWARE\\Policies\\Google\\Chrome', 'C:\\q\\x.reg'), admin: true });
  for (const m of ['apt', 'dnf', 'pacman', 'zypper']) {
    const line = linuxDownloadCommand(m, 'gparted', '/tmp/mk cache/gparted/files');
    if (line) built.push({ id: `offline-download-${m}`, name: '', description: '', exec: line[0], args: line.slice(1), admin: true });
  }
  // Free up space, Old kernels (Linux): kernel packages only, never apt autoremove (which removes any unneeded package).
  built.push({ id: 'space-kernels', name: '', description: '', exec: 'sh', args: ['-c', OLD_KERNELS_SCRIPT], admin: true });
  if (/autoremove/.test(OLD_KERNELS_SCRIPT) || !/uname -r/.test(OLD_KERNELS_SCRIPT) || !/apt-get -s purge/.test(OLD_KERNELS_SCRIPT) || !/rpm -e --test/.test(OLD_KERNELS_SCRIPT)) problems.push('The old-kernel removal must keep the running kernel and check with the package manager first, and must never use autoremove');
  // Migrate: every settings change built for the new computer (Wi-Fi, printers, drives, desktop, fonts, certificates)
  // and every undo of one, on each system, carries a warning and an undo, runs values from the old computer as
  // written, and never puts a Wi-Fi password in a command line except macOS's networksetup (no other way there).
  for (const [k, sd] of Object.entries(APPLY_SAFETY)) problems.push(...safetyProblems({ id: `move-${k}`, name: k, description: '', exec: 'x', args: [], admin: false, safety: sd }));
  const sb = emptyBundle('win32', 'old', 'ann', 'C:\\Users\\ann');
  sb.wifiKeys = true;
  sb.wifi = [{ ssid: 'Home %USERNAME%', name: 'Home %USERNAME%', hidden: true, kind: 'wpa2-psk', autoConnect: true, key: 'MK-SECRET-KEY' }];
  sb.printers = [{ name: 'Office', driver: 'HP Universal Printing PCL 6', connection: 'network', host: '10.0.0.5', uri: 'ipp://10.0.0.5/ipp/print', isDefault: true }];
  sb.printbrm = 'printers/p.printerExport';
  sb.drives = [{ letter: 'Y', path: '\\\\nas\\share' }];
  sb.desktop = { wallpaper: { file: 'wallpaper/w.jpg', name: 'w.jpg' }, pins: ['x'], defaults: [{ what: 'Web browser', mime: 'x-scheme-handler/http', app: 'Firefox', id: 'firefox.desktop' }], favorites: { schema: 'org.gnome.shell', ids: ['firefox.desktop'] }, dockApps: ['file:///Applications/Safari.app/'] };
  sb.fonts = [{ name: 'Lato (TrueType)', file: 'Lato.ttf' }];
  sb.certs = [{ subject: 'Ann', issuer: 'CA', thumb: 'A'.repeat(40), expires: '2099-01-01T00:00:00Z', hasKey: false, exportable: false, file: 'certs/a.cer' }];
  for (const p of PLATFORMS) {
    const here = { platform: p, wifi: [], printers: [], printerDrivers: ['HP Universal Printing PCL 6'], letters: ['C'], bookmarks: [], desktopIds: ['firefox.desktop'], macApps: ['/Applications/Safari.app'], linuxDesktop: 'gnome' as const, wifiDevice: 'en0' };
    for (const e of applyPlan({ ...sb, platform: p }, here, { settingsDir: '/tmp/s', fontsDir: 'C:\\F', dockBackup: '/tmp/d.plist' })) {
      if (e.verdict === 'move' && (e.command || e.action) && e.command?.safety?.level !== 'routine' && (!e.safety || !e.safety.undo)) problems.push(`${p} Migrate setting "${e.id}" changes the computer without a safety block`);
      if (!e.command) continue;
      built.push(e.command);
      problems.push(...safetyProblems(e.command).map((x) => `${p} Migrate: ${x}`));
      if (!e.command.literalArgs && e.command.safety?.level !== 'routine') problems.push(`${p} Migrate "${e.command.id}" must run values from the old computer as written (literalArgs)`);
      if (p !== 'darwin' && [e.command.exec, ...e.command.args].join(' ').includes('MK-SECRET-KEY')) problems.push(`${p} Migrate "${e.command.id}" puts a Wi-Fi password in a command line`);
      if (/-O\s*FORCE/i.test(e.command.args.join(' '))) problems.push('PrintBrm must never replace printers that are already there');
    }
  }
  const recs: UndoRecord[] = [{ kind: 'wifi', platform: 'win32', name: 'Home' }, { kind: 'wifi', platform: 'linux', name: 'Home' }, { kind: 'wifi', platform: 'darwin', name: 'Home', device: 'en0' }, { kind: 'printer', platform: 'win32', name: 'Office' }, { kind: 'printer', platform: 'darwin', name: 'Office' }, { kind: 'drive', letter: 'Y' }, { kind: 'wallpaper', platform: 'linux', previous: '/x.jpg' }, { kind: 'dock', backup: '/tmp/d.plist' }, { kind: 'favorites', schema: 'org.gnome.shell', previous: "['a.desktop']" }, { kind: 'default-app', mime: 'text/html', previous: 'firefox.desktop' }, { kind: 'font', valueName: 'Lato (TrueType)' }, { kind: 'cert', platform: 'win32', thumb: 'A'.repeat(40) }, { kind: 'cert', platform: 'darwin', thumb: 'A'.repeat(40) }, { kind: 'cert', platform: 'linux', thumb: 'A'.repeat(40) }];
  for (const r of recs) {
    const c = undoCommand(r);
    if (!c) problems.push(`Migrate undo for ${r.kind} cannot be built`);
    else {
      built.push(c);
      if (!c.literalArgs) problems.push(`Migrate undo "${c.id}" must run as written (literalArgs)`);
    }
  }
  // The old drive's registry: loaded from a copy, always unloaded (finally), and only under MendKit's own name.
  const hs = hiveLoadScript('C:\\t\\NTUSER.DAT', 'MendKit-Old-0123abcd', ['Network']);
  if (!/finally \{[\s\S]*reg\.exe unload/.test(hs) || /reg\.exe (add|delete|import|restore)/i.test(hs + HIVE_SWEEP_SCRIPT)) problems.push('The old drive registry script must always unload its copy and never change a hive');
  // Memory test (bench-shop): memtester only uses its own memory, so it must stay a read-only command.
  const mt = memtesterCommand(2048);
  problems.push(...safetyProblems(mt));
  if (mt.safety?.level !== 'read' || looksMutating(mt)) problems.push('The memtester command must only read');
  built.push(mt);
  for (const c of built) problems.push(...dangerProblems(c, allow.commands, 'built '));

  // Tweak presets and setup profiles are applied in one go, so none may switch on a tweak that deletes files for good.
  const presets = JSON.parse(fs.readFileSync(path.join(defs, 'tweak-presets.json'), 'utf8')) as { id: string; tweaks: Record<string, string[]> }[];
  for (const p of PLATFORMS) {
    const tweaks = JSON.parse(fs.readFileSync(path.join(defs, `tweaks.${p}.json`), 'utf8')) as { id: string; description: string }[];
    const deletes = new Set(tweaks.filter((t) => /\bfor good\b|\bpermanently\b/i.test(t.description)).map((t) => t.id));
    for (const pr of presets) for (const id of pr.tweaks[p] ?? []) if (deletes.has(id)) problems.push(`The ${pr.id} tweak preset (${p}) switches on "${id}", which deletes files for good; leave it for the technician to tick`);
  }

  // 3. MendKit's own code: every line that deletes, erases, uninstalls or changes ownership is counted and explained.
  problems.push(...sourceProblems(root, ['src/engine', 'src/main', 'definitions/scripts'], allow.sources));

  // 4. Every action a screen can start is sorted into a group, and the ones that need a confirmation check for it.
  const handlerText = fs.readdirSync(path.join(root, 'src', 'main')).map((f) => fs.readFileSync(path.join(root, 'src', 'main', f), 'utf8')).join('\n');
  const channels = [...handlerText.matchAll(/ipcMain\.handle\('([^']+)'/g)].map((m) => m[1]);
  const groups = (allow as unknown as { handlers: Record<string, { reason: string; channels: string[] }> }).handlers;
  const sorted = new Set(Object.values(groups).flatMap((g) => g.channels));
  for (const ch of channels) if (!sorted.has(ch)) problems.push(`The action "${ch}" is new: decide whether it needs a confirmation and add it to a group in definitions/safety-allowlist.json`);
  for (const ch of sorted) if (!channels.includes(ch)) problems.push(`The action "${ch}" is in the safety allowlist but no longer exists`);
  for (const ch of groups.confirmed.channels) {
    const at = handlerText.indexOf(`ipcMain.handle('${ch}'`);
    const body = handlerText.slice(at, at + 900);
    if (!/requireConfirmed\(|!== 'ERASE'/.test(body)) problems.push(`The action "${ch}" must refuse to run without a confirmation`);
  }
  // The screens must pass that confirmation only from inside a question (confirmFirst) or the typed ERASE box.
  const ui = fs.readdirSync(path.join(root, 'renderer')).filter((f) => f.endsWith('.js')).sort().map((f) => fs.readFileSync(path.join(root, 'renderer', f), 'utf8')).join('\n');
  for (const call of ['moveSettingsApply(chosen.map((e) => e.id), true', 'runCommand(c.id, true', 'toolAction(tool.id, has ? \'remove\' : \'install\', true', 'undoTool(tool.id, true', 'linuxBootRepair(', 'linuxUpgradeReboot(true', 'upgradeMbr2gpt(true', 'upgradeFirmware(true', 'checkinDelete(c.id, true', 'jobSnapshot(id, true', 'snapshotTake(true', 'snapshotForget(true', 'profileApply(p.id, true', 'programsInstall(', 'programsRestore(', 'programsCopy(', 'programsUndo(', 'learnStart(', 'rulesDelete(', 'programsClearIncoming(', 'burninStart(opts, true', 'memtestSchedule(true', 'healthEnable(true']) {
    const at = ui.indexOf(`api.${call}`);
    if (at < 0) problems.push(`The screen no longer calls api.${call}`);
    else if (!/confirmFirst\(|twoStep\(|const act = async/.test(ui.slice(Math.max(0, at - 1500), at))) problems.push(`api.${call} is not behind a question`);
  }
  if (/api\.wipe(Files|Drive)Start\([^)]*'ERASE'/.test(ui)) problems.push('The erase screens must send what was typed, not a fixed ERASE');

  if (problems.length) throw new Error(`Safety rules broken:\n  ${problems.join('\n  ')}`);

  // 5. Behaviour: the guards do what they say.
  const must = (cond: unknown, msg: string) => {
    if (!cond) throw new Error(`Safety check failed: ${msg}`);
  };
  let threw = false;
  try {
    requireConfirmed(undefined, 'x');
  } catch {
    threw = true;
  }
  must(threw, 'requireConfirmed let an unconfirmed action through');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-safety-'));
  try {
    // A single risky command does not run when its restore point fails, unless the technician overrides.
    const node = process.execPath;
    const marker = path.join(tmp, 'ran.txt');
    const cmd = (id: string, code: string): CommandDef => ({ id, name: id, description: '', exec: node, args: ['-e', code], admin: false, safety: { level: 'routine' } });
    const fake: Catalog = { platform: 'win32', manager: null, recipes: [], tools: [], commands: new Map([['restore-point', cmd('restore-point', 'process.exit(1)')], ['risky', cmd('risky', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`)]]) };
    const engine = new Engine(fake, path.join(tmp, 'logs'));
    const stopped = await engine.runGuarded('restore-point', 'risky', { elevated: true });
    must(stopped.outcome === 'stopped' && !fs.existsSync(marker), 'a risky command ran although its restore point failed');
    const forced = await engine.runGuarded('restore-point', 'risky', { elevated: true, overrideGates: true });
    must(forced.outcome === 'completed' && fs.existsSync(marker), 'the override for a failed restore point did not work');
    // App updates chosen on Windows: no restore point, no updates (unless overridden).
    fs.rmSync(marker, { force: true });
    const upd = cmd('app-update-x', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`);
    const held = await engine.runStepsGuarded('restore-point', 'app-updates-selected', 'Update 1 app', [upd], { elevated: true }, 'no restore point');
    must(held.outcome === 'stopped' && !fs.existsSync(marker) && held.steps[0].friendly.message.includes('no restore point'), 'app updates ran although the restore point failed');
    const anyway = await engine.runStepsGuarded('restore-point', 'app-updates-selected', 'Update 1 app', [upd], { elevated: true, overrideGates: true });
    must(anyway.outcome === 'completed' && fs.existsSync(marker), 'the override for app updates without a restore point did not work');

    // Copies never replace a file that is already there, including an earlier "(restored)" copy that was edited.
    const dest = path.join(tmp, 'dest');
    fs.mkdirSync(dest);
    fs.writeFileSync(path.join(dest, 'a.txt'), 'mine, edited');
    fs.writeFileSync(path.join(dest, 'a (restored).txt'), 'an earlier restore, edited too');
    const sha = (text: string) => crypto.createHash('sha256').update(text).digest('hex');
    const t = await freeTarget(path.join(dest, 'a.txt'), 3, 'restored', sha('old'));
    must(t.target.endsWith('a (restored 2).txt') && !t.exists, `freeTarget chose ${t.target}`);
    must((await freeTarget(path.join(dest, 'a.txt'), 12, 'restored', sha('mine, edited'))).exists, 'a file with the same content was not treated as already there');
    // The same size is not the same file: only the content (SHA-256) says a file is already there.
    must(!(await freeTarget(path.join(dest, 'a.txt'), 12, 'restored', sha('MINE, EDITED'))).exists, 'a changed file of the same size was treated as already there');
    must(!(await freeTarget(path.join(dest, 'a.txt'), 12, 'restored')).exists, 'a file of the same size was treated as already there without comparing content');
    const src = path.join(tmp, 'src');
    fs.mkdirSync(src);
    fs.writeFileSync(path.join(src, 'a.txt'), 'old');
    const bdir = path.join(tmp, 'backup');
    await runBackup({ dir: bdir, computer: 'pc', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, onEvent: () => undefined }).done;
    const res = await runRestore({ dir: bdir, roots: { documents: dest }, itemIds: ['documents'], onEvent: () => undefined }).done;
    must(res.copied === 1 && fs.readFileSync(path.join(dest, 'a.txt'), 'utf8') === 'mine, edited' && fs.readFileSync(path.join(dest, 'a (restored).txt'), 'utf8') === 'an earlier restore, edited too' && fs.readFileSync(path.join(dest, 'a (restored 2).txt'), 'utf8') === 'old', 'a restore wrote over a file that was already there');

    // Free up space keeps temp files from the last day, and items that cannot be made again ask first.
    const temp = path.join(tmp, 'Temp');
    fs.mkdirSync(path.join(temp, 'installer-in-use'), { recursive: true });
    fs.mkdirSync(path.join(temp, 'old-folder'));
    fs.writeFileSync(path.join(temp, 'installer-in-use', 'setup.msi'), 'x');
    fs.writeFileSync(path.join(temp, 'old-folder', 'x.tmp'), 'x');
    fs.writeFileSync(path.join(temp, 'old.tmp'), 'x');
    const past = new Date(Date.now() - 3 * 86400000);
    for (const f of ['old.tmp', path.join('old-folder', 'x.tmp'), 'old-folder', 'installer-in-use']) fs.utimesSync(path.join(temp, f), past, past);
    const cats = winSpaceCategories({ local: path.join(tmp, 'Local'), temp });
    const userTemp = cats.find((c) => c.id === 'user-temp')!.step!;
    must('action' in userTemp, 'user temp cleanup is no longer a built-in step');
    if ('action' in userTemp) await userTemp.action(() => undefined, new AbortController().signal);
    must(!fs.existsSync(path.join(temp, 'old.tmp')) && !fs.existsSync(path.join(temp, 'old-folder')) && fs.existsSync(path.join(temp, 'installer-in-use', 'setup.msi')), 'temp cleanup deleted a file from the last day, or kept old ones');
    for (const id of ['recycle', 'dumps', 'win-old', 'component', 'hiber']) must(cats.find((c) => c.id === id)?.confirm, `Free up space item "${id}" must ask first`);
    must(cats.find((c) => c.id === 'downloads')?.step === null, 'Free up space must never delete Downloads');

    // Permission grants: never on this computer's own users, and each one can be taken back.
    must(isLiveProfile('C:\\Users\\Bob', 'C:\\Users\\Tech', 'win32', 'C:') && !isLiveProfile('C:\\Windows.old\\Users\\Bob', 'C:\\Users\\Tech', 'win32', 'C:') && !isLiveProfile('E:\\Users\\Bob', 'C:\\Users\\Tech', 'win32', 'C:'), 'live Windows profiles not told apart from old ones');
    must(isLiveProfile('C:/Users/Bob/', 'D:\\Profiles\\Tech', 'win32', 'C:') && isLiveProfile('/home/bob', '/root', 'linux') && isLiveProfile('/root', '/home/tech', 'linux') && isLiveProfile('/Users/bob', '/var/root', 'darwin'), 'a user of this computer was not recognised when MendKit runs as root or from an account kept elsewhere');
    must(isLiveProfile('/home/bob', '/home/tech', 'linux') && !isLiveProfile('/media/tech/disk/home/bob', '/home/tech', 'linux') && isLiveProfile('/Users/bob', '/Users/tech', 'darwin') && !isLiveProfile('/Volumes/Old/Users/bob', '/Users/tech', 'darwin'), 'live profiles not told apart from old ones');
    const gw = grantAccessCommand('win32', 'E:\\Users\\Ann', who, 'C:\\b\\acl.txt').args[3];
    // Folder names come from the old drive: they reach the command as written, %NAME% included.
    must(['win32', 'darwin', 'linux'].every((pf) => grantAccessCommand(pf, '/x/Users/%HOME%', who).literalArgs && revokeAccessCommand(grantRecord(pf, '/x/Users/%HOME%', who, '')).literalArgs), 'old-drive permission commands must be run as written (literalArgs)');
    must(/icacls \$h \/save 'C:\\b\\acl.txt'/.test(gw) && gw.indexOf('/save') < gw.indexOf('/grant'), 'Windows permissions are not saved before they are changed');
    must(/\/remove:g '\*S-1-5-21-1-2-3-1001'/.test(revokeAccessCommand(grantRecord('win32', 'E:\\Users\\Ann', who, '')).args[3]), 'Windows permission undo wrong');
    must(/diskutil enableOwnership '\/Volumes\/Old'/.test(revokeAccessCommand(grantRecord('darwin', '/Volumes/Old/Users/ann', who, '')).args[1]), 'Mac permission undo wrong');
    must(/setfacl -R -x u:1000 /.test(revokeAccessCommand(grantRecord('linux', '/media/x/home/ann', who, 'ACCESS_GRANTED')).args[1]), 'Linux permission undo wrong');
    must(grantRecord('linux', '/media/x/home/ann', who, 'MODES_CHANGED\nACCESS_GRANTED', '/b').kind === 'modes', 'a chmod grant was not recorded as one');

    // Whole-drive erase: MendKit's own drive is recognised, and a drive that changed since it was shown is refused.
    const list = '/dev/disk0 (internal, physical):\n   0: GUID_partition_scheme *500.3 GB disk0\n\n/dev/disk4 (external, physical):\n   0: GUID_partition_scheme *64.0 GB disk4\n   2: Apple_APFS Container disk5 63.8 GB disk4s2\n\n/dev/disk5 (synthesized):\n   0: APFS Container Scheme - +63.8 GB disk5\n      Physical Store disk4s2\n   1: APFS Volume MENDKIT 2 GB disk5s1\n';
    must(macPhysicalDisk('/dev/disk5s1', list) === 'disk4' && macPhysicalDisk('/dev/disk0s2', list) === 'disk0', 'Mac drive behind a volume not found');
    must(linuxDiskHolds({ path: '/dev/sdb', children: [{ path: '/dev/sdb1', children: [{ path: '/dev/mapper/luks-1' }] }] }, ['/dev/mapper/luks-1']) && !linuxDiskHolds({ path: '/dev/sdb', children: [{ path: '/dev/sdb1' }] }, ['/dev/sda2']), 'Linux drive behind a folder not found');
    must(driveFingerprint({ id: '1', name: 'USB', size: 64, detail: 'Disk 1' }) !== driveFingerprint({ id: '1', name: 'Backup drive', size: 2000, detail: 'Disk 1' }), 'two different drives with the same number look the same');
    must(isProtected(os.homedir()) && isProtected(path.parse(os.homedir()).root), 'the home folder or a whole drive can be picked for erasing');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`safety rules: ${commands} catalog commands (${risky} that change or delete, each with a warning and an undo), ${built.length} built commands, ${channels.length} actions and the source scan OK`);
}

// Run on its own: node dist/scripts/safety-check.js
if (require.main === module) {
  runSafetyChecks(path.join(__dirname, '..', '..')).catch((err) => {
    console.error(String(err?.message ?? err));
    process.exit(1);
  });
}
