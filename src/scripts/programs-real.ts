/**
 * Real-machine checks for Programs (Migrate), run by windows-check, mac-check and linux-check on GitHub's
 * machines. What a CI runner can do without harm:
 *   - Windows: every Programs PowerShell script parsed; the installed programs read and sorted; registry reads
 *     and writes through PowerShell compared with the in-memory registry the tests use (exact types, add-only,
 *     all-or-nothing, undo); learn mode recorded with Windows' event tracing against a tiny test program, the
 *     trace stopped and deleted, and the watchdog stopping a session by itself; a copy planned, refused for a
 *     program with a service, and done for the tiny program into a scratch folder, test-started and undone;
 *     settings restored onto a test profile and undone. Only on CI (disposable machines): changes are made in
 *     the current account's registry and in C:\mk-programs, and all are removed again.
 *   - macOS: the installed apps read and sorted; learn mode's changed-files watch on a test preference.
 *   - Linux: the desktop programs read and sorted; learn mode under strace on a tiny program in a test home.
 * Office keys are read on Windows but never printed.
 */
import { execFileSync, spawn, spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { pathEnvFrom, readJournal, restoreSettings, SECRET_KEY, SECRET_VALUE, undoRecord } from '../engine/appsettings';
import { applyCopy, COPY_EXTRAS_SCRIPT, COPY_EXTRAS_UNDO_SCRIPT, COPY_PLAN_SCRIPT, copyRecordProblems, copyRefusals, planFrom, planNames, TEST_START_SCRIPT, undoChanges } from '../engine/copyacross';
import { changedFiles, etwRead, etwStart, etwStopArgs, parseStrace, PROCESS_WATCH_SCRIPT, snapshot, straceArgs, startWatchdog, summarizeLearn, TRACE_READ_SCRIPT, WATCHDOG_LAUNCH_SCRIPT, WATCHDOG_SCRIPT, watchRoots } from '../engine/learn';
import { describeOfficeKeys, OFFICE_KEYS_SCRIPT } from '../engine/licenses';
import { homePathMap } from '../engine/pathmap';
import { classify, liveProgramsPlan, loadProgramData, planReportSection, programsSection, psJson, readLinuxInventory, readMacInventory, readWindowsInventory, setProgramsContext, SLOT_ITEM, WIN_INVENTORY_SCRIPT, writeStaging } from '../engine/programs';
import { ApplyOp, MemoryRegistry, REG_APPLY_SCRIPT, REG_EXISTS_SCRIPT, REG_READ_SCRIPT, REG_UNDO_SCRIPT, runPsJson, windowsRegistryIO } from '../engine/registry';
import { PackageManager } from '../engine/types';

const fail = (m: string) => {
  console.error(`FAIL: ${m}`);
  process.exitCode = 1;
};
const say = (m: string) => console.log(`  ${m}`);
const section = (t: string) => console.log(`\n== Programs: ${t}`);
const must = (c: unknown, m: string) => {
  if (!c) fail(m);
  return !!c;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ps = (script: string) => spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', timeout: 300000 });
const run = (cmd: string, args: string[]) => {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  return Promise.resolve({ code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}` });
};

/** The move report's Programs section and the items behind it, on this computer: one item per tickable line, same ids. */
async function reportAndItems(tmp: string, reg: typeof windowsRegistryIO | null, manager: PackageManager | null): Promise<void> {
  section('the move report\'s Programs section and its items (prog-<n>), staged in a scratch folder');
  const plan = await liveProgramsPlan({ definitionsDir: path.join(__dirname, '..', '..', 'definitions'), manager, tempDir: tmp, reg });
  const sec = planReportSection(plan);
  const staging = fs.mkdtempSync(path.join(tmp, 'mk-prog-out-'));
  try {
    const st = writeStaging(plan, staging);
    const ticks = sec.items.filter((i) => SLOT_ITEM.test(i.id));
    must(st.items[0].id === 'prog-0' && ticks.every((i) => st.items.some((x) => x.id === i.id) || st.problems.some((pr) => pr.startsWith(i.name))), `a tickable line has no item: ${ticks.filter((i) => !st.items.some((x) => x.id === i.id)).map((i) => i.name)}`);
    must(st.items.every((i) => fs.existsSync(i.root)), `an item's folder is missing: ${st.items.filter((i) => !fs.existsSync(i.root)).map((i) => i.root)}`);
    say(`${sec.items.length} lines, ${ticks.length} with a tick, ${st.items.length} items${st.problems.length ? `; not sent: ${st.problems.join(' ')}` : ''}; registry lines ${plan.slots.filter((x) => x.kind === 'registry').length}`);
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

function sortedReport(defs: string, inv: Awaited<ReturnType<typeof readWindowsInventory>>): void {
  const data = loadProgramData(defs);
  const progs = classify(inv, data);
  const by: Record<string, number> = {};
  for (const p of progs) by[p.verdict] = (by[p.verdict] ?? 0) + 1;
  say(`${progs.length} programs: ${Object.entries(by).map(([k, v]) => `${v} ${k}`).join(', ')}`);
  for (const p of progs.slice(0, 60)) say(`${p.verdict.padEnd(9)} ${p.name}${p.version ? ` ${p.version}` : ''}: ${p.why}${p.install ? ` [${p.install.manager} ${p.install.pkg}, ${p.install.how}]` : ''}`);
  must(progs.length >= 3, `only ${progs.length} programs were found`);
  for (const p of progs) must(!!p.why && (p.verdict !== 'manual' || !!p.after), `${p.name}: verdict without its reason or steps`);
}

// ---------------------------------------------------------------------------------------------------------
// Windows
// ---------------------------------------------------------------------------------------------------------

function parse(name: string, script: string): void {
  const file = path.join(os.tmpdir(), `mk-prog-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`);
  fs.writeFileSync(file, script, 'utf8');
  const r = ps(`$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { "$($_.Extent.StartLineNumber): $($_.Message)" }; exit 1 }`);
  fs.rmSync(file, { force: true });
  if (r.status !== 0) fail(`${name} does not parse: ${(r.stdout || r.stderr).trim()}`);
}

const TINY_APP = String.raw`
using System; using System.IO; using System.Windows.Forms; using Microsoft.Win32;
class TinyApp {
  [STAThread] static int Main(string[] a) {
    var k = Registry.CurrentUser.CreateSubKey(@"Software\MendKit Tiny\TinyApp");
    k.SetValue("LastRun", DateTime.Now.ToString("o")); object theme = k.GetValue("Theme"); k.Close();
    string d = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "TinyApp");
    Directory.CreateDirectory(d); File.WriteAllText(Path.Combine(d, "settings.ini"), "theme=dark\r\n"); File.ReadAllText(Path.Combine(d, "settings.ini"));
    int secs = a.Length > 0 ? int.Parse(a[0]) : 30;
    var f = new Form(); f.Text = "TinyApp"; var t = new Timer(); t.Interval = secs * 1000; t.Tick += (s, e) => f.Close(); t.Start();
    Application.Run(f); return 0;
  }
}`;

async function windows(defs: string, change: boolean): Promise<void> {
  section('PowerShell scripts parse');
  const scripts: Record<string, string> = { WIN_INVENTORY_SCRIPT, REG_READ_SCRIPT, REG_APPLY_SCRIPT, REG_UNDO_SCRIPT, REG_EXISTS_SCRIPT, COPY_PLAN_SCRIPT, COPY_EXTRAS_SCRIPT, COPY_EXTRAS_UNDO_SCRIPT, TEST_START_SCRIPT, TRACE_READ_SCRIPT, PROCESS_WATCH_SCRIPT, WATCHDOG_SCRIPT, WATCHDOG_LAUNCH_SCRIPT, OFFICE_KEYS_SCRIPT };
  for (const [n, s] of Object.entries(scripts)) parse(n, s);
  say(`${Object.keys(scripts).length} scripts parsed`);

  section('installed programs read from the uninstall entries, Store apps and winget, and sorted');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-programs-real-'));
  const inv = await readWindowsInventory(tmp);
  say(`${inv.win!.entries.length} uninstall entries, ${inv.win!.appx.length} Store packages, ${inv.win!.services.length} services and drivers, winget: ${inv.win!.winget ? `${inv.win!.winget.length} rows` : 'not available here'}`);
  must(inv.win!.entries.length >= 5, 'fewer than five uninstall entries were read');
  must(inv.win!.services.some((s) => s.kernel), 'no drivers were listed');
  sortedReport(defs, inv);
  setProgramsContext({ definitionsDir: defs, manager: 'winget', tempDir: tmp });
  const sec = await programsSection();
  must(sec && sec.id === 'programs' && sec.items.length > 0, 'programsSection gave no section');
  await reportAndItems(tmp, windowsRegistryIO, 'winget');
  const office = describeOfficeKeys(await psJson(OFFICE_KEYS_SCRIPT, 120000));
  say(`Office licences found: ${office.length} (keys are never printed)`);
  if (!change) return;

  section('registry: PowerShell and the in-memory registry agree (types, add-only, all-or-nothing, undo)');
  const key = `HKCU\\Software\\MendKitProgramsTest-${process.pid}`;
  const ops: ApplyOp[] = [
    { key, n: 'Text', t: 'String', d: 'C:\\Users\\x', mode: 'set' },
    { key, n: 'Expand', t: 'ExpandString', d: '%USERPROFILE%\\AppData', mode: 'set' },
    { key, n: 'Lines', t: 'MultiString', d: ['one', 'two'], mode: 'set' },
    { key, n: 'One', t: 'MultiString', d: ['only'], mode: 'set' },
    { key, n: 'Big', t: 'DWord', d: 4294967295, mode: 'set' },
    { key, n: 'Q', t: 'QWord', d: '18446744073709551615', mode: 'set' },
    { key, n: 'Bin', t: 'Binary', d: 'AAEC/w==', mode: 'set' },
    { key, n: '', t: 'String', d: 'default value', mode: 'set' },
    { key: `${key}\\Sub\\Deeper`, n: 'x', t: 'String', d: 'y', mode: 'set' },
    { key: `${key}\\EmptyKey`, n: '', t: 'None', d: '', mode: 'add', keyOnly: true },
  ];
  try {
    const mem = new MemoryRegistry();
    mem.keys.set('hkcu\\software', { name: 'HKCU\\Software', values: new Map() });
    const a1 = await windowsRegistryIO.apply(ops);
    const m1 = await mem.apply(ops);
    must(JSON.stringify(a1.results.map((x) => x.done)) === JSON.stringify(m1.results.map((x) => x.done)) && a1.createdKeys.join() === m1.createdKeys.join() && !a1.rolledBack, `apply differs: ${JSON.stringify(a1)} vs ${JSON.stringify(m1)}`);
    const norm = (d: { key: string; values: { n: string; t: string; d: unknown }[] }[]) => JSON.stringify(d.map((k) => ({ key: k.key.toLowerCase(), values: [...k.values].map((v) => ({ n: v.n, t: v.t, d: v.d })).sort((x, y) => x.n.localeCompare(y.n)) })).sort((x, y) => x.key.localeCompare(y.key)));
    const real = await windowsRegistryIO.read({ keys: [key] });
    const fake = await mem.read({ keys: [key] });
    must(norm(real.dumps) === norm(fake.dumps), `read back differs:\n  real ${norm(real.dumps)}\n  mem  ${norm(fake.dumps)}`);
    const q = ps(`(Get-Item 'HKCU:\\Software\\MendKitProgramsTest-${process.pid}').GetValueKind('Expand'); (Get-Item 'HKCU:\\Software\\MendKitProgramsTest-${process.pid}').GetValue('Expand', $null, 'DoNotExpandEnvironmentNames')`);
    must(/ExpandString\s+%USERPROFILE%\\AppData/.test(q.stdout), `REG_EXPAND_SZ was not kept: ${q.stdout}`);
    const add: ApplyOp[] = [{ key, n: 'Text', t: 'String', d: 'other', mode: 'add' }, { key, n: 'New', t: 'DWord', d: 1, mode: 'add' }];
    const a2 = await windowsRegistryIO.apply(add);
    const m2 = await mem.apply(add);
    must(a2.results.map((x) => x.done).join() === 'kept,wrote' && m2.results.map((x) => x.done).join() === 'kept,wrote', `add mode must keep existing values: ${JSON.stringify(a2.results)}`);
    const bad: ApplyOp[] = [{ key, n: 'Text', t: 'String', d: 'changed', mode: 'set' }, { key: `${key}\\Rolled`, n: 'x', t: 'String', d: 'y', mode: 'set' }, { key, n: 'Bad', t: 'DWord', d: 2 ** 33, mode: 'set' }];
    const a3 = await windowsRegistryIO.apply(bad);
    const after = await windowsRegistryIO.read({ keys: [key] });
    must(a3.rolledBack && after.dumps.find((d) => d.key === key)?.values.find((v) => v.n === 'Text')?.d === 'C:\\Users\\x' && !after.dumps.some((d) => /Rolled/.test(d.key)), `a failed write must leave nothing half-done: ${JSON.stringify(a3)}`);
    const undoVals = a1.results.filter((x) => x.done === 'wrote').map((x) => ({ key: x.key, n: x.n, wrote: { t: ops.find((o) => o.key === x.key && o.n === x.n)!.t, d: ops.find((o) => o.key === x.key && o.n === x.n)!.d }, prev: x.prev }));
    await windowsRegistryIO.apply([{ key, n: 'Lines', t: 'MultiString', d: ['changed by the customer'], mode: 'set' }]);
    const u = await windowsRegistryIO.undo(undoVals, [`${key}\\Sub`]);
    must(u.results.find((x) => x.n === 'Lines')?.done === 'changed' && u.results.find((x) => x.n === 'Big')?.done === 'removed' && u.keys[0]?.done === 'removed', `undo wrong: ${JSON.stringify(u)}`);
    const left = await windowsRegistryIO.read({ keys: [key] });
    must(left.dumps.find((d) => d.key === key)?.values.map((v) => v.n).sort().join() === 'Lines,New', `after undo, only the changed value and the one added later stay: ${JSON.stringify(left.dumps)}`);
    must((await windowsRegistryIO.exists([key, `${key}\\Nope`])).length === 1, 'exists wrong');
    const sk = await windowsRegistryIO.read({ keys: [key], skipValues: [SECRET_VALUE.source], skipKeys: [`(^|\\\\)(${SECRET_KEY.source.slice(2, -2)})$`] });
    must(!!sk, 'reading with the secret filters failed');
    say('types kept (REG_EXPAND_SZ, REG_MULTI_SZ, REG_DWORD 4294967295, REG_QWORD, REG_BINARY), add-only, roll back and undo: same as the in-memory registry');
  } finally {
    ps(`Remove-Item -LiteralPath 'HKCU:\\Software\\MendKitProgramsTest-${process.pid}' -Recurse -Force -ErrorAction SilentlyContinue`);
  }

  // The tiny test program, built with the C# compiler that comes with Windows.
  const base = 'C:\\mk-programs';
  fs.rmSync(base, { recursive: true, force: true });
  const oldDir = path.join(base, 'old', 'TinyApp');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(base, 'TinyApp.cs'), TINY_APP);
  const csc = path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const exe = path.join(oldDir, 'TinyApp.exe');
  try {
    execFileSync(csc, ['/nologo', '/target:winexe', `/out:${exe}`, path.join(base, 'TinyApp.cs')], { stdio: 'pipe' });
  } catch (e) {
    fail(`the test program could not be built: ${(e as Error).message}`);
    return;
  }
  const appData = process.env.APPDATA!;
  try {
    section('learn mode: Windows event tracing on a tiny test program, stopped and deleted afterwards');
    const dir = path.join(tmp, `learn-${Date.now()}`);
    fs.mkdirSync(dir);
    await etwStart(dir, run);
    const child = spawn(exe, ['4'], { stdio: 'ignore' });
    await new Promise((r) => child.on('exit', r));
    await run('logman.exe', etwStopArgs());
    const facts = await etwRead(dir, [child.pid!], runPsJson);
    const lines = fs.existsSync(path.join(dir, 'events.jsonl')) ? fs.readFileSync(path.join(dir, 'events.jsonl'), 'utf8').split('\n') : [];
    say(`${facts.events} events (read by ${facts.mode}), ${facts.registry.length} keys, ${facts.files.length} files`);
    // With MK_RECORD_TRACE set, the whole trace of the test program (only the fields learn mode keeps) is printed
    // compressed on one line: that is how test/fixtures/learn-trace-windows-real.jsonl.gz was made.
    if (process.env.MK_RECORD_TRACE) say(`TRACE-GZ ${zlib.gzipSync(lines.join('\n')).toString('base64')}`);
    const env = pathEnvFrom('win32', os.homedir(), process.env);
    const res = summarizeLearn(facts, { platform: 'win32', env, name: 'TinyApp', publisher: 'MendKit Tiny', installDir: oldDir });
    for (const p of res.places) say(`${p.wrote ? 'wrote' : 'read '} ${p.place}${p.named ? ' (its name)' : ''}${p.savable ? '' : ' (not savable)'}`);
    must(res.places.some((p) => p.place.toLowerCase() === '%appdata%\\tinyapp' && p.wrote), 'learn mode did not find the test program\'s settings folder');
    must(res.places.some((p) => /^HKCU\\Software\\MendKit Tiny(\\TinyApp)?$/i.test(p.place) && p.wrote), 'learn mode did not find the test program\'s registry key');
    must(!res.places.some((p) => /Microsoft|\\Windows\\|Temp/i.test(p.place)), 'system noise was left in');
    fs.rmSync(dir, { recursive: true, force: true });
    const q = await run('logman.exe', ['query', 'MendKit-Learn', '-ets']);
    must(q.code !== 0, 'the trace session is still running after Stop');

    section('learn mode: the watchdog stops a forgotten trace and deletes it, without MendKit');
    const dir2 = path.join(tmp, `learn-dog-${Date.now()}`);
    fs.mkdirSync(dir2);
    await etwStart(dir2, run);
    // As MendKit starts it, with its output kept in a file for this check.
    const dogLog = path.join(tmp, `watchdog-${Date.now()}.txt`);
    const dogPid = await startWatchdog(dir2, 3, runPsJson, dogLog);
    must(dogPid > 0, 'the watchdog did not start');
    let stopped = false;
    for (let i = 0; i < 30 && !stopped; i++) {
      await sleep(2000);
      stopped = (await run('logman.exe', ['query', 'MendKit-Learn', '-ets'])).code !== 0 && !fs.existsSync(dir2);
    }
    if (!stopped) {
      const q = await run('logman.exe', ['query', 'MendKit-Learn', '-ets']);
      fail(`the watchdog (process ${dogPid}) did not stop the trace and delete its folder: session ${q.code === 0 ? 'still running' : 'stopped'}, folder ${fs.existsSync(dir2) ? `still there (${fs.readdirSync(dir2).join(', ')})` : 'gone'}; its output: ${fs.existsSync(dogLog) ? fs.readFileSync(dogLog, 'utf8').trim() || '(none)' : '(no file)'}`);
      await run('logman.exe', etwStopArgs());
      fs.rmSync(dir2, { recursive: true, force: true });
    } else say('stopped and deleted by itself');
    fs.rmSync(dogLog, { force: true });

    section('copy across: plan, refuse a program with a service, copy a tiny program into a scratch folder, test-start, undo');
    const uninst = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MendKitTinyApp';
    const vendor = 'HKCU:\\Software\\MendKit Tiny\\TinyApp';
    const lnkDir = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'MendKit Tiny');
    const setup = ps([
      `New-Item -Path '${uninst}' -Force | Out-Null`,
      `New-ItemProperty -Path '${uninst}' -Name DisplayName -Value 'TinyApp' -Force | Out-Null`,
      `New-ItemProperty -Path '${uninst}' -Name DisplayVersion -Value '1.0' -Force | Out-Null`,
      `New-ItemProperty -Path '${uninst}' -Name Publisher -Value 'MendKit Tiny' -Force | Out-Null`,
      `New-ItemProperty -Path '${uninst}' -Name InstallLocation -Value '${oldDir}' -Force | Out-Null`,
      `New-ItemProperty -Path '${uninst}' -Name DisplayIcon -PropertyType ExpandString -Value '${exe},0' -Force | Out-Null`,
      `New-Item -Path '${vendor}' -Force | Out-Null`,
      `New-ItemProperty -Path '${vendor}' -Name InstallDir -Value '${oldDir}' -Force | Out-Null`,
      `New-ItemProperty -Path '${vendor}' -Name DataDir -PropertyType ExpandString -Value '%APPDATA%\\TinyApp' -Force | Out-Null`,
      `New-ItemProperty -Path '${vendor}' -Name Count -PropertyType DWord -Value 7 -Force | Out-Null`,
      `New-ItemProperty -Path '${vendor}' -Name Recent -PropertyType MultiString -Value @('${oldDir}\\a.tny', 'b') -Force | Out-Null`,
      `New-ItemProperty -Path '${vendor}' -Name Blob -PropertyType Binary -Value ([byte[]](1,2,3)) -Force | Out-Null`,
      `New-ItemProperty -Path '${vendor}' -Name Password -Value 'never moved' -Force | Out-Null`,
      `New-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name MendKitTinyApp -Value '"${exe}" 5' -Force | Out-Null`,
      `New-Item -ItemType Directory -Path '${lnkDir}' -Force | Out-Null`,
      `$l = (New-Object -ComObject WScript.Shell).CreateShortcut('${lnkDir}\\TinyApp.lnk'); $l.TargetPath = '${exe}'; $l.WorkingDirectory = '${oldDir}'; $l.Save()`,
    ].join('; '));
    must(setup.status === 0, `the test install could not be set up: ${setup.stderr}`);
    const { names, makers } = planNames('TinyApp', 'MendKit Tiny');
    const plan = planFrom(await runPsJson(COPY_PLAN_SCRIPT, { name: 'TinyApp', version: '1.0', publisher: 'MendKit Tiny', folder: oldDir, key: 'MendKitTinyApp', hive: 'HKCU', wow: false, icon: `${exe},0`, names, makers, secretValue: SECRET_VALUE.source, secretKey: SECRET_KEY.source }, 600000));
    say(`plan: ${plan.folderFiles} files, keys ${plan.topKeys.join(' | ')}, runs ${plan.runs.length}, shortcuts ${plan.shortcuts.length}, folders ${plan.folders.map((f) => f.name).join(', ')}, program ${plan.mainExe}`);
    must(!copyRefusals(plan).length, `the tiny program was refused: ${copyRefusals(plan)}`);
    must(plan.topKeys.some((k) => /Uninstall\\MendKitTinyApp$/i.test(k)) && plan.topKeys.some((k) => /MendKit Tiny\\TinyApp$/i.test(k)), 'the plan must find the uninstall entry and the maker\'s key');
    must(plan.runs.length === 1 && plan.shortcuts.length === 1 && plan.folders.some((f) => f.base === 'APPDATA' && f.name === 'TinyApp') && /TinyApp\.exe$/i.test(plan.mainExe), 'the plan must find the startup entry, the shortcut, the AppData folder and the program file');
    must(!plan.dumps.some((d) => d.values.some((v) => v.n === 'Password')), 'a value named Password must never be read');
    const chrome = 'C:\\Program Files\\Google\\Chrome\\Application';
    if (fs.existsSync(chrome)) {
      const cn = planNames('Google Chrome', 'Google LLC');
      const cp = planFrom(await runPsJson(COPY_PLAN_SCRIPT, { name: 'Google Chrome', version: '', publisher: 'Google LLC', folder: chrome, key: 'Google Chrome', hive: 'HKLM', wow: false, icon: '', ...cn, secretValue: SECRET_VALUE.source, secretKey: SECRET_KEY.source }, 600000));
      must(copyRefusals(cp).some((r) => /service/.test(r)), `Chrome runs services from its folder and must be refused: ${copyRefusals(cp)}`);
      say(`Google Chrome refused: ${copyRefusals(cp)[0]}`);
    }
    // The "transfer": the folders as they would arrive, then the originals removed so this machine is the new computer.
    const staged = path.join(base, 'staged');
    fs.cpSync(oldDir, path.join(staged, 'program'), { recursive: true });
    fs.cpSync(path.join(appData, 'TinyApp'), path.join(staged, 'appdata'), { recursive: true });
    ps([`Remove-Item -LiteralPath '${uninst}' -Recurse -Force`, `Remove-Item -LiteralPath 'HKCU:\\Software\\MendKit Tiny' -Recurse -Force`, `Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run' -Name MendKitTinyApp -Force`, `Remove-Item -LiteralPath '${lnkDir}' -Recurse -Force`, `Remove-Item -LiteralPath '${path.join(appData, 'TinyApp')}' -Recurse -Force`].join('; '));
    const newDir = path.join(base, 'new', 'TinyApp');
    const cenv = pathEnvFrom('win32', os.homedir(), process.env);
    const map = homePathMap({ from: 'win32', to: 'win32', fromHome: os.homedir(), toHome: os.homedir(), extra: [{ from: oldDir, to: newDir }] });
    const journal = path.join(tmp, 'programs-undo.json');
    const log: string[] = [];
    const r = await applyCopy({ plan, staged: [{ part: 'program', dir: path.join(staged, 'program') }, { part: 'APPDATA|TinyApp', dir: path.join(staged, 'appdata') }], env: cenv, map, reg: windowsRegistryIO, journal, recordId: 'copy-real-1', runPs: runPsJson, write: (s) => log.push(s), testSeconds: 10 });
    for (const l of log.join('').split('\n').filter(Boolean)) say(l);
    must(r.ok && r.tested, `the copy did not pass: ${r.note}`);
    const check = ps([
      `$u = Get-Item 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MendKitTinyApp'; $v = Get-Item 'HKCU:\\Software\\MendKit Tiny\\TinyApp'`,
      `"loc=" + $u.GetValue('InstallLocation')`,
      `"icon=" + $u.GetValueKind('DisplayIcon') + ':' + $u.GetValue('DisplayIcon', $null, 'DoNotExpandEnvironmentNames')`,
      `"data=" + $v.GetValueKind('DataDir') + ':' + $v.GetValue('DataDir', $null, 'DoNotExpandEnvironmentNames')`,
      `"recent=" + ($v.GetValue('Recent') -join '|')`,
      `"count=" + $v.GetValue('Count') + ' blob=' + (($v.GetValue('Blob')) -join ',') + ' pw=' + [string]$v.GetValue('Password')`,
      `"run=" + (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').MendKitTinyApp`,
      `"approved=" + (Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run').MendKitTinyApp[0]`,
      `"lnk=" + (New-Object -ComObject WScript.Shell).CreateShortcut('${lnkDir}\\TinyApp.lnk').TargetPath`,
    ].join('; '));
    say(check.stdout.trim().replace(/\r?\n/g, ' | '));
    must(check.stdout.includes(`loc=${newDir}`) && check.stdout.includes(`icon=ExpandString:${newDir}\\TinyApp.exe,0`) && check.stdout.includes('data=ExpandString:%APPDATA%\\TinyApp') && check.stdout.includes(`recent=${newDir}\\a.tny|b`) && check.stdout.includes('count=7 blob=1,2,3 pw=') && check.stdout.includes(`run="${newDir}\\TinyApp.exe" 5`) && check.stdout.includes('approved=3') && check.stdout.includes(`lnk=${newDir}\\TinyApp.exe`), 'the copied program is not in place as planned (paths, types, startup switched off, shortcut)');
    must(fs.existsSync(path.join(newDir, 'TinyApp.exe')) && fs.existsSync(path.join(appData, 'TinyApp', 'settings.ini')), 'the copied files are missing');
    const rec = readJournal(journal).find((x) => x.id === 'copy-real-1')!;
    must(rec && !copyRecordProblems(rec, path.join(tmp, 'undo'), cenv).length, `the copy's own record was refused: ${rec ? copyRecordProblems(rec, path.join(tmp, 'undo'), cenv) : 'missing'}`);
    const u = await undoChanges(rec, windowsRegistryIO, runPsJson, (s) => say(s.trim()));
    must(u.complete, `the undo did not finish: ${u.note}`);
    const gone = ps([`"u=" + (Test-Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MendKitTinyApp')`, `"v=" + (Test-Path 'HKCU:\\Software\\MendKit Tiny')`, `"run=" + [string](Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run').MendKitTinyApp`, `"ap=" + [string](Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run').MendKitTinyApp`, `"lnk=" + (Test-Path '${lnkDir}')`].join('; '));
    say(gone.stdout.trim().replace(/\r?\n/g, ' | '));
    must(/u=False/.test(gone.stdout) && /v=False/.test(gone.stdout) && /run=\s*(\||$)/m.test(gone.stdout) && /ap=\s*(\||$)/m.test(gone.stdout) && /lnk=False/.test(gone.stdout) && !fs.existsSync(newDir) && !fs.existsSync(path.join(appData, 'TinyApp', 'settings.ini')), 'the undo did not remove exactly what the copy added');

    section('settings restored onto a test profile, then undone');
    const prof = path.join(base, 'profile');
    const pEnv = pathEnvFrom('win32', prof, { APPDATA: path.join(prof, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(prof, 'AppData', 'Local'), ProgramData: 'C:\\ProgramData' } as NodeJS.ProcessEnv);
    const target = path.join(pEnv.appData!, 'Notepad++');
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, 'config.xml'), '<new computer/>');
    const arrived = path.join(base, 'arrived', 'npp');
    fs.mkdirSync(arrived, { recursive: true });
    fs.writeFileSync(path.join(arrived, 'config.xml'), '<file path="C:\\Users\\Old\\Documents\\a.txt"/>');
    fs.writeFileSync(path.join(arrived, 'session.xml'), '<Session/>');
    const rkey = `HKCU\\Software\\MendKitRestoreTest-${process.pid}`;
    await windowsRegistryIO.apply([{ key: rkey, n: 'Path', t: 'ExpandString', d: '%USERPROFILE%\\old', mode: 'set' }]);
    try {
      const rmap = homePathMap({ from: 'win32', to: 'win32', fromHome: 'C:\\Users\\Old', toHome: prof });
      const rj = path.join(tmp, 'restore-undo.json');
      const out = await restoreSettings({ recordId: 'settings-real-1', title: 'Notepad++ settings', platform: 'win32', units: [{ label: 'Settings', kind: 'settings', from: arrived, isFile: false, to: target, rewrite: ['config.xml'] }], registry: [{ key: rkey, values: [{ n: 'Path', t: 'ExpandString', d: '%USERPROFILE%\\new' }, { n: 'Size', t: 'DWord', d: 3 }] }], map: rmap, reg: windowsRegistryIO, undoDir: path.join(tmp, 'undo'), journal: rj, log: { write: () => undefined } });
      must(out.replaced === 1 && out.added === 1 && out.registryWritten === 2 && !out.registryFailed, `restore counts wrong: ${JSON.stringify({ ...out, record: undefined })}`);
      must(fs.readFileSync(path.join(target, 'config.xml'), 'utf8') === `<file path="${prof}\\Documents\\a.txt"/>`, 'the old user folder was not rewritten in the settings file');
      const k1 = ps(`$k = Get-Item 'HKCU:\\Software\\MendKitRestoreTest-${process.pid}'; $k.GetValueKind('Path'); $k.GetValue('Path', $null, 'DoNotExpandEnvironmentNames')`);
      must(/ExpandString\s+%USERPROFILE%\\new/.test(k1.stdout), `the restored value lost its type: ${k1.stdout}`);
      const back = await undoRecord(readJournal(rj)[0], windowsRegistryIO, { write: () => undefined });
      const k2 = ps(`$k = Get-Item 'HKCU:\\Software\\MendKitRestoreTest-${process.pid}'; $k.GetValueKind('Path'); $k.GetValue('Path', $null, 'DoNotExpandEnvironmentNames'); [string]$k.GetValue('Size')`);
      must(back.complete && fs.readFileSync(path.join(target, 'config.xml'), 'utf8') === '<new computer/>' && !fs.existsSync(path.join(target, 'session.xml')) && /ExpandString\s+%USERPROFILE%\\old\s*$/.test(k2.stdout.trim()), `the undo did not put the settings back exactly: ${k2.stdout}`);
      say('replaced file backed up and put back, added file removed, REG_EXPAND_SZ back as it was, added value removed');
    } finally {
      ps(`Remove-Item -LiteralPath 'HKCU:\\Software\\MendKitRestoreTest-${process.pid}' -Recurse -Force -ErrorAction SilentlyContinue`);
    }
  } finally {
    await run('logman.exe', etwStopArgs());
    ps(`Remove-Item -LiteralPath 'HKCU:\\Software\\MendKit Tiny','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\MendKitTinyApp' -Recurse -Force -ErrorAction SilentlyContinue; Remove-ItemProperty -Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run','HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run' -Name MendKitTinyApp -ErrorAction SilentlyContinue`);
    fs.rmSync(path.join(appData, 'TinyApp'), { recursive: true, force: true });
    fs.rmSync(path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'MendKit Tiny'), { recursive: true, force: true });
    fs.rmSync(base, { recursive: true, force: true });
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------
// macOS and Linux
// ---------------------------------------------------------------------------------------------------------

async function mac(defs: string): Promise<void> {
  section('installed apps read and sorted');
  const inv = await readMacInventory();
  say(`${inv.mac!.apps.length} apps, ${inv.mac!.casks.length} Homebrew casks, ${inv.mac!.formulae.length} formulae`);
  must(inv.mac!.apps.length >= 3 && inv.mac!.apps.some((a) => a.bundle && a.version), 'the apps or their Info.plist were not read');
  sortedReport(defs, inv);
  setProgramsContext({ definitionsDir: defs, manager: 'brew' });
  must((await programsSection())?.id === 'programs', 'programsSection gave no section');
  await reportAndItems(os.tmpdir(), null, 'brew');

  section('learn mode: changed files in the Library while a preference is written');
  const before = snapshot(watchRoots('darwin', os.homedir()));
  spawnSync('defaults', ['write', 'com.mendkit.learntest', 'Colour', '-string', 'blue']);
  await sleep(2000);
  const ch = changedFiles(before, snapshot(watchRoots('darwin', os.homedir())));
  const res = summarizeLearn({ registry: [], files: ch, events: 0 }, { platform: 'darwin', env: { platform: 'darwin', home: os.homedir() }, name: 'MendKit Learntest', publisher: '' });
  for (const p of res.places.slice(0, 8)) say(`${p.place}${p.named ? ' (its name)' : ''}`);
  must(res.places.some((p) => /com\.mendkit\.learntest\.plist$/.test(p.place) && p.named), 'the changed preference file was not found');
  spawnSync('defaults', ['delete', 'com.mendkit.learntest']);
}

async function linux(defs: string, manager: PackageManager | null): Promise<void> {
  section('desktop programs read and sorted');
  const inv = await readLinuxInventory(manager);
  say(`${inv.linux!.packages.length} desktop programs (${manager ?? 'no package manager'})`);
  if (inv.linux!.packages.length) sortedReport(defs, inv);
  else say('no desktop programs on this machine (a container without a desktop)');
  setProgramsContext({ definitionsDir: defs, manager });
  must((await programsSection())?.id === 'programs', 'programsSection gave no section');
  await reportAndItems(os.tmpdir(), null, manager);

  section('learn mode: a tiny program under strace, in a test home folder');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-learn-home-'));
  try {
    const has = spawnSync('sh', ['-c', 'command -v strace'], { encoding: 'utf8' }).status === 0;
    if (!has) return say('strace is not installed here: learn mode lists the files that change instead (covered by npm test)');
    const out = path.join(home, 'strace.txt');
    const r = spawnSync('strace', straceArgs(out, '/bin/sh', ['-c', 'mkdir -p "$HOME/.config/mendkit-learntest" && echo a=1 > "$HOME/.config/mendkit-learntest/settings.ini" && cat "$HOME/.config/mendkit-learntest/settings.ini" >/dev/null']), { encoding: 'utf8', env: { ...process.env, HOME: home } });
    if (r.status !== 0 && /ptrace|Operation not permitted/i.test(r.stderr)) return say(`strace is not allowed in this container (${r.stderr.trim().split('\n')[0]}): learn mode lists the files that change instead`);
    const files = parseStrace(fs.readFileSync(out, 'utf8'));
    const res = summarizeLearn({ registry: [], files, events: 0 }, { platform: 'linux', env: { platform: 'linux', home }, name: 'MendKit Learntest', publisher: '' });
    for (const p of res.places) say(`${p.wrote ? 'wrote' : 'read '} ${p.place}`);
    must(res.places.some((p) => p.place === '~/.config/mendkit-learntest' && p.wrote && p.named), 'strace learn mode did not find the test program\'s settings folder');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

export async function programsReal(root: string, o: { change: boolean; manager?: PackageManager | null }): Promise<void> {
  const defs = path.join(root, 'definitions');
  try {
    if (process.platform === 'win32') await windows(defs, o.change);
    else if (process.platform === 'darwin') await mac(defs);
    else await linux(defs, o.manager ?? null);
  } catch (e) {
    fail(`Programs check stopped: ${(e as Error).stack ?? e}`);
  }
}
