/**
 * Real-machine checks for Migrate's settings, on GitHub's Windows and Mac machines and its Ubuntu machine.
 * Called at the end of windows-check, mac-check and linux-check.
 *
 * Reads run for real. With `change` (CI only), the settings changes and their undo run for real through
 * MendKit's engine, on things planted for the test: a test printer queue, a mapped drive letter, a font, a
 * certificate, a Wi-Fi profile where the machine has Wi-Fi, a registry hive saved from a test key, a network
 * place in the file manager's list. Everything planted is removed again at the end, whatever happened.
 */
import { ChildProcess, spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { HIVE_SWEEP_SCRIPT, hiveLoadScript, readOldHive } from '../engine/olddrive';
import { printbrmRestoreCommand, printersFromCups, removePrinterCommand, windowsAddPrinterCommand } from '../engine/printers';
import { dumpHive, dumpText, Hive } from '../engine/regf';
import { childEnv, Engine } from '../engine/runner';
import { certImportCommand, undoCommand, wallpaperCommand, windowsDriveCommand, windowsFontsCommand, linuxFontCacheCommand } from '../engine/sysmove';
import { Catalog, CommandDef, Platform, RunSummary } from '../engine/types';
import { TEST_CERT_B64 } from './test-cert';
import { addBookmark, addWifiNmcli, addWifiWindows, captureSettings, captureWifi, dockAppsFromPlist, importPfx, lockedBitlocker, probeHere, removeBookmark } from '../main/moveprobe';

const fail = (m: string) => {
  console.error(`FAIL: ${m}`);
  process.exitCode = 1;
};
const say = (m: string) => console.log(`  ${m}`);
const sh = (exec: string, args: string[], timeout = 120000) => spawnSync(exec, args, { encoding: 'utf8', timeout });
// Without PowerShell 7's module path (GitHub's machines start steps from pwsh), as MendKit itself runs it.
const ps = (script: string, timeout = 300000) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout, env: childEnv('powershell.exe') });

export interface MigrateRealOptions {
  root: string;
  elevated: boolean;
  privileged?: () => ChildProcess;
  change: boolean;
}

function engineFor(platform: Platform, privileged?: () => ChildProcess): Engine {
  const cat: Catalog = { platform, manager: null, commands: new Map(), recipes: [], tools: [] };
  return new Engine(cat, fs.mkdtempSync(path.join(os.tmpdir(), 'mk-move-real-')), privileged);
}
const ok = (s: RunSummary) => s.steps.every((x) => x.status === 'ok');
const why = (s: RunSummary) => s.steps.map((x) => `${x.name}: ${x.status} ${x.note ?? ''} ${x.friendly.message}`).join('; ');

/** PowerShell's parser reports syntax errors without running anything. */
function parsePs(name: string, script: string): void {
  const file = path.join(os.tmpdir(), `mk-move-ps-${crypto.randomBytes(4).toString('hex')}.ps1`);
  fs.writeFileSync(file, script, 'utf8');
  const r = ps(`$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }; exit 1 }`);
  fs.rmSync(file, { force: true });
  if (r.status !== 0) fail(`${name} is not valid PowerShell: ${(r.stdout || r.stderr).trim()}`);
}

export async function migrateReal(o: MigrateRealOptions): Promise<void> {
  console.log('\n== Migrate: settings on this machine (Wi-Fi, printers, drives, fonts, certificates, old registry)');
  if (process.platform === 'win32') return windows(o);
  if (process.platform === 'darwin') return mac(o);
  return linux(o);
}

async function windows(o: MigrateRealOptions): Promise<void> {
  // Every PowerShell Migrate builds parses.
  const scripts: [string, CommandDef | string][] = [
    ['hive load', hiveLoadScript('C:\\t\\NTUSER.DAT', 'MendKit-Old-0123abcd', ['Network', 'Control Panel\\Desktop'])],
    ['hive sweep', HIVE_SWEEP_SCRIPT],
    ['printbrm restore', printbrmRestoreCommand("C:\\it's\\p.printerExport")],
    ['add printer', windowsAddPrinterCommand({ name: "Ann's %USERNAME% printer", driver: 'x', connection: 'network', host: '10.0.0.1', isDefault: false }, 0)],
    ['map drive', windowsDriveCommand({ letter: 'Y', path: "\\\\nas\\it's" })],
    ['fonts', windowsFontsCommand([{ name: "Ann's Font (TrueType)", file: 'a.ttf' }], 'C:\\F')],
    ['wallpaper', wallpaperCommand('win32', "C:\\it's.jpg")],
    ['certificate', certImportCommand('win32', { subject: 'x', issuer: 'y', thumb: 'A'.repeat(40), expires: '2099-01-01', hasKey: false, exportable: false }, "C:\\it's.cer")!],
    ...(['wifi', 'drive', 'font', 'cert', 'printer'] as const).map((k) => [`undo ${k}`, undoCommand(k === 'wifi' ? { kind: 'wifi', platform: 'win32', name: "it's" } : k === 'drive' ? { kind: 'drive', letter: 'Y' } : k === 'font' ? { kind: 'font', valueName: "it's" } : k === 'cert' ? { kind: 'cert', platform: 'win32', thumb: 'A'.repeat(40) } : { kind: 'printer', platform: 'win32', name: "it's" })!] as [string, CommandDef]),
  ];
  for (const [name, s] of scripts) if (typeof s === 'string' || /powershell/i.test(s.exec)) parsePs(`Migrate ${name}`, typeof s === 'string' ? s : s.args[s.args.length - 1]);
  say('Migrate PowerShell (hive load and sweep, printers, drives, fonts, wallpaper, certificates and every undo) parses OK');

  const locked = await lockedBitlocker();
  if (!Array.isArray(locked)) fail('BitLocker lock check did not answer');
  if (!o.change) return;

  const eng = engineFor('win32');
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-move-stage-'));
  const tag = crypto.randomBytes(3).toString('hex');
  const printer = `MendKit Test ${tag}`;
  const copyName = `MendKit Test Copy ${tag}`;
  const port = `MendKit_Test_Port_${tag}`;
  const font = path.join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'Windows', 'Fonts', `MendKitTest${tag}.ttf`);
  const fontName = `MendKit Test ${tag} (TrueType)`;
  const regKey = `HKCU\\Software\\MendKitTest${tag}`;
  const letter = 'QRSTUVWXY'.split('').find((l) => !fs.existsSync(`${l}:\\`) && ps(`Test-Path 'HKCU:\\Network\\${l}'`).stdout.trim() !== 'True') ?? null;
  const pfxPw = `Mk-${crypto.randomBytes(6).toString('hex')}`;
  let thumb = '';
  try {
    // Plant: a printer on a TCP/IP port with an inbox driver, a certificate with an exportable key.
    const drv = ps("(Get-PrinterDriver | Where-Object { $_.Name -match 'Generic|Text Only|Microsoft Print To PDF|XPS' } | Select-Object -First 1).Name").stdout.trim();
    const planted = drv ? ps(`Add-PrinterPort -Name '${port}' -PrinterHostAddress '127.0.0.1'; Add-Printer -Name '${printer}' -DriverName '${drv.replace(/'/g, "''")}' -PortName '${port}'; 'ok'`).stdout.includes('ok') : false;
    const made = ps(`$c = New-SelfSignedCertificate -Subject 'CN=MendKit Test ${tag}' -CertStoreLocation 'Cert:\\CurrentUser\\My' -KeyExportPolicy Exportable -KeyAlgorithm RSA -KeyLength 2048 -NotAfter (Get-Date).AddDays(2); 'MK_THUMB ' + $c.Thumbprint`);
    thumb = /MK_THUMB ([0-9A-F]{40})/.exec(made.stdout)?.[1] ?? '';
    if (!thumb) fail(`the test certificate could not be made: ${(made.stdout + made.stderr).trim().slice(0, 600)}`);

    // Capture as the old computer would, with the certificate keys under a password.
    const b = await captureSettings({ computer: 'ci', staging, wifiKeys: true, pfxPassword: pfxPw, elevated: o.elevated });
    const tp = b.printers.find((p) => p.name === printer);
    if (planted && (!tp || tp.host !== '127.0.0.1' || tp.driver !== drv)) fail(`the test printer was not read: ${JSON.stringify(b.printers)}`);
    const cert = b.certs.find((c) => c.thumb === thumb);
    if (thumb && (!cert || !cert.withKey || !fs.existsSync(path.join(staging, cert.file ?? 'x')))) fail(`the test certificate and its key were not exported: ${JSON.stringify(cert)}`);
    if (o.elevated && planted && !b.printbrm) say(`PrintBrm did not export here (${b.notes.join(' ')})`);
    say(`captured: ${b.wifi.length} Wi-Fi, ${b.printers.length} printers${b.printbrm ? ' (PrintBrm export)' : ''}, ${b.drives.length} drives, ${b.fonts.length} fonts, ${b.certs.length} certificates; outlook ${b.outlook ? 'found' : 'none'}`);
    if (JSON.stringify(b).includes(pfxPw)) fail('the certificate password ended up in the settings bundle');

    // Printer: add one with the same driver at another address, then the undo.
    if (planted) {
      const add = await eng.runSteps('t', 'Add printer', 'command', [windowsAddPrinterCommand({ name: copyName, driver: drv, connection: 'network', host: '127.0.0.2', isDefault: false }, 0)], { elevated: o.elevated });
      if (!ok(add) || ps(`[bool](Get-Printer -Name '${copyName}' -ErrorAction SilentlyContinue)`).stdout.trim() !== 'True') fail(`the printer was not added: ${why(add)}`);
      const again = await eng.runSteps('t', 'Add printer again', 'command', [windowsAddPrinterCommand({ name: copyName, driver: drv, connection: 'network', host: '127.0.0.3', isDefault: false }, 0)], { elevated: o.elevated });
      if (again.steps[0].friendly.level !== 'info') fail('an existing printer was not left as it was');
      if (b.printbrm) {
        const pb = await eng.runSteps('t', 'PrintBrm restore', 'command', [printbrmRestoreCommand(path.join(staging, ...b.printbrm.split('/')))], { elevated: o.elevated });
        const log = fs.readFileSync(pb.logFile, 'utf8');
        if (!/MK_ADDED_PRINTERS \[\]/.test(log)) fail(`PrintBrm restore replaced or added printers that were already there: ${log.slice(-600)}`);
      }
      const undo = await eng.runSteps('t', 'Remove printer', 'command', [removePrinterCommand('win32', copyName)], { elevated: o.elevated });
      if (!ok(undo) || ps(`[bool](Get-Printer -Name '${copyName}' -ErrorAction SilentlyContinue)`).stdout.trim() === 'True') fail(`the printer undo did not remove it: ${why(undo)}`);
      say('printer added beside an existing one, an existing one left alone, PrintBrm never replaced, undo removed it OK');
    } else say('no inbox printer driver here, printer changes skipped');

    // Mapped drive: the path only, and its undo.
    if (letter) {
      const map = await eng.runSteps('t', 'Map drive', 'command', [windowsDriveCommand({ letter, path: `\\\\127.0.0.1\\mendkit test ${tag}` })], { elevated: o.elevated });
      const rp = ps(`(Get-ItemProperty -LiteralPath 'HKCU:\\Network\\${letter}').RemotePath; [bool](Get-ItemProperty -LiteralPath 'HKCU:\\Network\\${letter}' -Name UserName -ErrorAction SilentlyContinue)`).stdout.trim().split(/\r?\n/);
      if (!ok(map) || rp[0] !== `\\\\127.0.0.1\\mendkit test ${tag}` || rp[1] !== 'False') fail(`mapped drive wrong: ${why(map)} ${rp.join('|')}`);
      const un = await eng.runSteps('t', 'Unmap drive', 'command', [undoCommand({ kind: 'drive', letter })!], { elevated: o.elevated });
      if (!ok(un) || ps(`Test-Path 'HKCU:\\Network\\${letter}'`).stdout.trim() !== 'False') fail(`mapped drive undo: ${why(un)}`);
      say(`mapped drive ${letter}: written with its path only (no user name), undo removed it OK`);
    }

    // Font for this account, and its undo.
    fs.mkdirSync(path.dirname(font), { recursive: true });
    fs.copyFileSync(path.join(process.env.windir ?? 'C:\\Windows', 'Fonts', 'arial.ttf'), font);
    const fr = await eng.runSteps('t', 'Fonts', 'command', [windowsFontsCommand([{ name: fontName, file: path.basename(font) }], path.dirname(font))], { elevated: o.elevated });
    const has = () => ps(`[bool](Get-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts' -Name '${fontName}' -ErrorAction SilentlyContinue)`).stdout.trim();
    if (!ok(fr) || has() !== 'True') fail(`font not installed: ${why(fr)}`);
    const fu = await eng.runSteps('t', 'Font undo', 'command', [undoCommand({ kind: 'font', valueName: fontName })!], { elevated: o.elevated });
    if (!ok(fu) || has() !== 'False') fail(`font undo: ${why(fu)}`);
    say('font installed for this account and taken away again OK');

    // Certificate with its key: removed from the store, put back from the .pfx with the password, then undone.
    if (thumb && cert?.file) {
      ps(`Remove-Item -LiteralPath 'Cert:\\CurrentUser\\My\\${thumb}'`);
      const wrong = await importPfx(path.join(staging, cert.file), 'not the password');
      if (wrong.ok) fail('a certificate was added with the wrong password');
      const imp = await importPfx(path.join(staging, cert.file), pfxPw);
      const key = ps(`(Get-Item -LiteralPath 'Cert:\\CurrentUser\\My\\${thumb}').HasPrivateKey`).stdout.trim();
      if (!imp.ok || key !== 'True') fail(`the certificate with its key was not put back: ${imp.note} ${key}`);
      const cu = await eng.runSteps('t', 'Cert undo', 'command', [undoCommand({ kind: 'cert', platform: 'win32', thumb })!], { elevated: o.elevated });
      if (!ok(cu) || ps(`Test-Path -LiteralPath 'Cert:\\CurrentUser\\My\\${thumb}'`).stdout.trim() !== 'False') fail(`certificate undo: ${why(cu)}`);
      say('certificate exported with its key under a password, refused with the wrong one, added with the right one, undo removed it OK');
    }

    // Wi-Fi: a profile with odd characters, where this machine has Wi-Fi.
    const odd = { ssid: `MendKit & <Test> ${tag}`, name: `MendKit & <Test> ${tag}`, hidden: true, kind: 'wpa2-psk' as const, autoConnect: false, key: 'mendkit-test-1' };
    const w = await addWifiWindows(odd, o.elevated);
    if (w.ok) {
      const names = (await captureWifi(false)).wifi.map((x) => x.name);
      if (!names.includes(odd.name)) fail(`the Wi-Fi profile was not added: ${names.join(', ')}`);
      const wu = await eng.runSteps('t', 'Wi-Fi undo', 'command', [undoCommand({ kind: 'wifi', platform: 'win32', name: odd.name })!], { elevated: o.elevated });
      if (!ok(wu) || (await captureWifi(false)).wifi.some((x) => x.name === odd.name)) fail(`Wi-Fi undo: ${why(wu)}`);
      say('Wi-Fi profile with odd characters added from a private file (deleted straight away) and removed again OK');
    } else say(`Wi-Fi profile not added here: ${w.note} (expected on a machine without Wi-Fi)`);
    if (fs.readdirSync(os.tmpdir()).some((f) => f.startsWith('mk-wlan-'))) fail('a Wi-Fi profile file was left in the temporary folder');

    // The old drive's registry: a real hive saved from a test key, read by MendKit's own reader and by reg load.
    sh('reg.exe', ['add', `${regKey}\\Network\\Z`, '/v', 'RemotePath', '/d', '\\\\nas\\share', '/f']);
    sh('reg.exe', ['add', `${regKey}\\Big`, '/v', 'Count', '/t', 'REG_DWORD', '/d', '42', '/f']);
    // A value larger than 16 KB, which a hive stores in pieces (set through PowerShell: too long for a command line).
    ps(`New-ItemProperty -Path 'HKCU:\\Software\\MendKitTest${tag}\\Big' -Name Blob -PropertyType Binary -Value ([byte[]](@(171) * 20000)) | Out-Null`);
    const hiveFile = path.join(staging, 'NTUSER.DAT');
    const saved = sh('reg.exe', ['save', regKey, hiveFile, '/y']);
    if (saved.status !== 0) fail(`reg save failed: ${saved.stdout}${saved.stderr}`);
    else {
      const before = crypto.createHash('sha256').update(fs.readFileSync(hiveFile)).digest('hex');
      const d = dumpHive(Hive.open(hiveFile), ['Network', 'Big'], 3);
      const blob = d.keys.Big?.values?.Blob?.data;
      if (dumpText(d, 'Network\\Z', 'RemotePath') !== '\\\\nas\\share' || dumpText(d, 'Big', 'Count') !== '42' || !blob || !Buffer.from(String(blob), 'base64').equals(Buffer.alloc(20000, 171))) fail(`MendKit's hive reader misread a real hive: ${JSON.stringify(d.keys)}`.slice(0, 2000));
      if (o.elevated) {
        const r = await readOldHive(hiveFile, ['Network', 'Big'], { workDir: os.tmpdir(), useReg: true, runner: { run: async (script) => ps(script).stdout } });
        const left = ps("@(Get-ChildItem -LiteralPath 'Registry::HKEY_USERS' | Where-Object { $_.PSChildName -like 'MendKit-Old-*' }).Count").stdout.trim();
        if (!r.dump || !r.unloaded || dumpText(r.dump, 'Network\\Z', 'RemotePath') !== '\\\\nas\\share' || left !== '0') fail(`reg load of a hive copy: unloaded ${r.unloaded}, left loaded ${left}, ${r.problem ?? ''}`);
        say('a real hive read by MendKit\'s reader and by reg load of a copy, which was unloaded again OK');
      } else say('a real hive read by MendKit\'s own reader OK (reg load needs administrator)');
      if (crypto.createHash('sha256').update(fs.readFileSync(hiveFile)).digest('hex') !== before) fail('reading the hive changed the file');
    }
  } finally {
    ps(`Remove-Printer -Name '${printer}' -ErrorAction SilentlyContinue; Remove-Printer -Name '${copyName}' -ErrorAction SilentlyContinue; Start-Sleep 1; Remove-PrinterPort -Name '${port}' -ErrorAction SilentlyContinue; Get-PrinterPort | Where-Object { $_.Name -like 'MendKit_127.0.0.*' } | Remove-PrinterPort -ErrorAction SilentlyContinue`);
    if (thumb) ps(`Remove-Item -LiteralPath 'Cert:\\CurrentUser\\My\\${thumb}' -ErrorAction SilentlyContinue`);
    if (letter) ps(`Remove-Item -LiteralPath 'HKCU:\\Network\\${letter}' -ErrorAction SilentlyContinue`);
    ps(`Remove-ItemProperty -LiteralPath 'HKCU:\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts' -Name '${fontName}' -ErrorAction SilentlyContinue`);
    fs.rmSync(font, { force: true });
    sh('reg.exe', ['delete', regKey, '/f']);
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

async function mac(o: MigrateRealOptions): Promise<void> {
  const here = await probeHere();
  if (!Array.isArray(here.printers) || !Array.isArray(here.wifi)) fail('probe of this Mac failed');
  const wifi = await captureWifi(false);
  say(`Wi-Fi: ${wifi.wifi.length} networks${wifi.note ? ` (${wifi.note})` : ''}`);
  const dock = sh('defaults', ['export', 'com.apple.dock', '-']);
  say(`Dock apps read: ${dockAppsFromPlist(dock.stdout).length}`);
  if (!o.change) return;
  const eng = engineFor('darwin', o.privileged);
  const q = `MendKit_Test_${crypto.randomBytes(3).toString('hex')}`;
  const certFile = path.join(os.tmpdir(), `mk-cert-${q}.cer`);
  try {
    const add = sh('sudo', ['-n', 'lpadmin', '-p', q, '-E', '-v', 'socket://127.0.0.1:9100']);
    if (add.status !== 0) say(`test printer queue not added here (${(add.stderr || add.stdout).trim()})`);
    else {
      const v = sh('lpstat', ['-v']).stdout;
      const found = printersFromCups(v, sh('lpstat', ['-d']).stdout, {}).find((p) => p.name === q);
      if (!found || found.host !== '127.0.0.1') fail(`the test queue was not read from CUPS: ${v}`);
      const un = await eng.runSteps('t', 'Remove printer', 'command', [removePrinterCommand('darwin', q)], { elevated: false });
      if (!ok(un) || sh('lpstat', ['-p', q]).status === 0) fail(`printer undo on a Mac: ${why(un)}`);
      say('CUPS test queue read and removed by the undo OK');
    }
    // A public certificate into the login keychain, and its undo.
    const der = Buffer.from(TEST_CERT_B64, 'base64');
    fs.writeFileSync(certFile, der);
    const sha1 = crypto.createHash('sha1').update(der).digest('hex').toUpperCase();
    const c = certImportCommand('darwin', { subject: 'MendKit Test Person', issuer: '', thumb: sha1, expires: '2099-01-01', hasKey: false, exportable: false }, certFile)!;
    const r = await eng.runSteps('t', 'Cert', 'command', [c], { elevated: false });
    if (!ok(r)) say(`certificate import not possible here (${why(r)}): the login keychain may be locked on this machine`);
    else {
      const u = await eng.runSteps('t', 'Cert undo', 'command', [undoCommand({ kind: 'cert', platform: 'darwin', thumb: sha1 })!], { elevated: false });
      if (!ok(u)) fail(`certificate undo on a Mac: ${why(u)}`);
      else say('certificate added to the login keychain and removed by the undo OK');
    }
  } finally {
    sh('sudo', ['-n', 'lpadmin', '-x', q]);
    fs.rmSync(certFile, { force: true });
  }
}

async function linux(o: MigrateRealOptions): Promise<void> {
  const locked = await lockedBitlocker();
  if (!Array.isArray(locked)) fail('BitLocker check did not answer');
  const here = await probeHere();
  say(`this computer: ${here.wifi.length} Wi-Fi, ${here.printers.length} printers, desktop ${here.linuxDesktop}, ${here.desktopIds?.length ?? 0} apps`);
  if (!o.change) return;
  const eng = engineFor('linux', o.privileged);
  // A network place in the file manager's list: added once, then exactly that line taken out.
  const bm = path.join(os.homedir(), '.config', 'gtk-3.0', 'bookmarks');
  const had = fs.existsSync(bm) ? fs.readFileSync(bm, 'utf8') : null;
  const url = `smb://mendkit-test-${crypto.randomBytes(3).toString('hex')}/share`;
  try {
    await addBookmark(url);
    await addBookmark(url);
    const lines = fs.readFileSync(bm, 'utf8').split('\n').filter((l) => l === url);
    await removeBookmark(url);
    const after = fs.readFileSync(bm, 'utf8');
    if (lines.length !== 1 || after.includes(url) || (had !== null && after.replace(/\n+$/, '') !== had.replace(/\n+$/, ''))) fail('network place added twice, not removed, or other lines changed');
    else say('network place added once and removed again, other lines untouched OK');
  } finally {
    if (had === null) fs.rmSync(bm, { force: true });
    else fs.writeFileSync(bm, had);
  }
  // Fonts: the cache refresh, where fontconfig is installed.
  if (sh('sh', ['-c', 'command -v fc-cache']).status === 0) {
    const f = await eng.runSteps('t', 'Fonts', 'command', [linuxFontCacheCommand()], { elevated: false });
    if (!ok(f)) fail(`fc-cache: ${why(f)}`);
  }
  // A CUPS test queue, where a print server runs.
  const q = `MendKit_Test_${crypto.randomBytes(3).toString('hex')}`;
  if (sh('sh', ['-c', 'command -v lpadmin && lpstat -r']).stdout.includes('is running')) {
    try {
      const add = sh('sudo', ['-n', 'lpadmin', '-p', q, '-E', '-v', 'socket://127.0.0.1:9100', '-m', 'raw']);
      if (add.status !== 0) say(`test queue not added: ${(add.stderr || add.stdout).trim()}`);
      else {
        const found = printersFromCups(sh('lpstat', ['-v']).stdout, sh('lpstat', ['-d']).stdout, {}).find((p) => p.name === q);
        if (!found || found.host !== '127.0.0.1') fail('the CUPS test queue was not read');
        const un = await eng.runSteps('t', 'Remove printer', 'command', [removePrinterCommand('linux', q)], { elevated: o.elevated });
        if (!ok(un) || sh('lpstat', ['-p', q]).status === 0) fail(`printer undo: ${why(un)}`);
        say('CUPS test queue read and removed by the undo OK');
      }
    } finally {
      sh('sudo', ['-n', 'lpadmin', '-x', q]);
    }
  } else say('no print server running here, printer changes skipped');
  // NetworkManager: a Wi-Fi connection added (no Wi-Fi hardware needed for the profile) and removed again.
  if (sh('sh', ['-c', 'command -v nmcli && nmcli -t general status']).status === 0) {
    const p = { ssid: `MendKit Test: ${q}`, name: `MendKit Test ${q}`, hidden: true, kind: 'wpa2-psk' as const, autoConnect: false, key: 'mendkit-test-1' };
    const r = await addWifiNmcli(p);
    if (!r.ok) say(`Wi-Fi profile not added here: ${r.note}`);
    else {
      const got = (await captureWifi(false)).wifi.find((w) => w.name === p.name);
      if (!got || got.ssid !== p.ssid || !got.hidden) fail(`NetworkManager profile read back wrongly: ${JSON.stringify(got)}`);
      const un = await eng.runSteps('t', 'Wi-Fi undo', 'command', [undoCommand({ kind: 'wifi', platform: 'linux', name: p.name })!], { elevated: false });
      if (!ok(un)) fail(`Wi-Fi undo: ${why(un)}`);
      say('NetworkManager Wi-Fi profile (hidden, a ":" in its name) added and removed OK');
    }
  } else say('NetworkManager is not running here, Wi-Fi changes skipped');
  const b = await captureSettings({ computer: 'ci', staging: fs.mkdtempSync(path.join(os.tmpdir(), 'mk-move-stage-')), wifiKeys: false, elevated: o.elevated, light: true });
  say(`captured: ${b.wifi.length} Wi-Fi, ${b.printers.length} printers, ${b.drives.length} places, ${b.fonts.length} fonts`);
}
