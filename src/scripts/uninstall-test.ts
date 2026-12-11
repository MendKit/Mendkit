/**
 * Tests for the full uninstaller: the program list, the uninstall command for each kind of program, the leftover
 * sort (shared things never ticked), the quarantine and its records, Put back on real folders, and the rule that
 * no update path can reach it. Sample data only; the real machine is in security-real.ts.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { thisComputer } from '../engine/appsettings';
import { CopyPlan, planFrom } from '../engine/copyacross';
import { loadProgramKinds } from '../engine/programs';
import { toolCommand } from '../engine/runner';
import { dangerProblems, loadAllowlist } from '../engine/safety';
import * as U from '../engine/uninstall';

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`uninstaller test: ${msg}`);
}

export async function uninstallTests(root: string): Promise<void> {
  const defs = path.join(root, 'definitions');
  const kinds = loadProgramKinds(defs);
  const fixture = JSON.parse(fs.readFileSync(path.join(root, 'test', 'fixtures', 'uninstall-entries.json'), 'utf8'));
  const MSI = '{12345678-1234-1234-1234-123456789ABC}';
  const extra = [
    { key: MSI, hive: 'HKLM', wow: true, name: 'Contoso Accounts', version: '5.1', publisher: 'Contoso Ltd', location: 'D:\\Apps\\Contoso Accounts', icon: '', uncmd: `MsiExec.exe /I${MSI}`, quiet: '', date: '20261102', system: 0, msi: 1, noremove: 0, parent: '', release: '', size: 2048 },
    { key: 'Contoso Backup', hive: 'HKLM', wow: false, name: 'Contoso Backup', version: '2.0', publisher: 'Contoso Ltd', location: 'C:\\Program Files\\Contoso\\Backup', icon: '', uncmd: '"C:\\Program Files\\Contoso\\Backup\\unins000.exe"', quiet: '"C:\\Program Files\\Contoso\\Backup\\unins000.exe" /SILENT', date: '20250101', system: 0, msi: 0, noremove: 0, parent: '', release: '', size: 100 },
    { key: 'PerUserApp', hive: 'HKCU', wow: false, name: 'Per User App', version: '1', publisher: 'X', location: 'C:\\Users\\Ann\\AppData\\Local\\PerUserApp', icon: '', uncmd: '"C:\\Users\\Ann\\AppData\\Local\\PerUserApp\\uninstall.exe"', system: 0, msi: 0, parent: '', release: '', size: 1 },
    { key: 'Locked', hive: 'HKLM', wow: false, name: 'Locked Tool', version: '1', publisher: 'Y', location: '', icon: '', uncmd: 'x.exe', system: 0, msi: 0, noremove: 1, parent: '', release: '', size: 1 },
    { key: 'Hidden', hive: 'HKLM', wow: false, name: 'Hidden Part', version: '1', publisher: 'Y', location: '', icon: '', uncmd: 'x.exe', system: 1, msi: 0, parent: '', release: '', size: 1 },
    { key: 'KB1', hive: 'HKLM', wow: false, name: 'Security Update for Office (KB5002700)', version: '1', publisher: 'Microsoft', location: '', icon: '', uncmd: 'x.exe', system: 0, msi: 0, parent: 'Office', release: 'Security Update', size: 1 },
  ];
  const list = U.winUninstallEntries({ entries: [...fixture.entries, ...extra] }, kinds);
  const get = (n: string) => list.find((e) => e.name === n)!;
  assert(list.length > 10 && !list.some((e) => e.name === 'Hidden Part' || /KB5002700/.test(e.name)), 'system parts and updates are not listed (as in Apps and features)');
  const acc = get('Contoso Accounts');
  assert(acc.source === 'msi' && acc.msi === MSI && acc.installed === '2026-11-02' && acc.sizeBytes === 2048 * 1024 && acc.wow && acc.id === `win:HKLM32:${MSI}`, `MSI entry ${JSON.stringify(acc)}`);
  assert(get('Locked Tool').blocked && /not removable/.test(get('Locked Tool').blocked!), 'NoRemove programs are offered');
  assert(list.filter((e) => /Visual C\+\+|\.NET|WebView2/.test(e.name)).every((e) => e.shared) && list.some((e) => e.shared), 'runtimes are not marked as shared');
  // The program's own uninstaller: Windows Installer removal (/X, never the entry's /I repair), the maker's quiet line.
  const j1 = U.uninstallJob(acc, false);
  assert(j1.uninstall.length === 1 && j1.uninstall[0].command === `MsiExec.exe /X${MSI}` && !j1.uninstall[0].msi && !j1.uninstall[0].quiet, `interactive MSI ${JSON.stringify(j1)}`);
  assert(U.uninstallJob(acc, true).uninstall[0].msi === MSI, 'quiet MSI by product code');
  const bk = get('Contoso Backup');
  assert(U.uninstallJob(bk, false).uninstall[0].command === bk.uninstall && !U.uninstallJob(bk, false).uninstall[0].quiet && U.uninstallJob(bk, true).uninstall[0].quiet === bk.quiet, 'exe uninstall lines');
  let blocked = false;
  try {
    U.uninstallJob(get('Locked Tool'), false);
  } catch {
    blocked = true;
  }
  assert(blocked, 'a program marked not removable was uninstalled');
  assert(/one account only/.test(U.perUserProblem(get('Per User App'), true) ?? '') && U.perUserProblem(get('Per User App'), false) === null && U.perUserProblem(acc, true) === null, 'a per-account uninstall line would run as administrator');

  // Leftovers: a discovery plan read after the uninstaller ran.
  const plan: CopyPlan = planFrom({
    name: 'Contoso Accounts', folder: 'D:\\Apps\\Contoso Accounts', folderBytes: 5_000_000, folderFiles: 12, mainExe: '',
    dumps: [{ key: 'HKLM\\SOFTWARE\\WOW6432Node\\Contoso Ltd\\Contoso Accounts', values: [{ n: 'Path', t: 'String', d: 'D:\\Apps\\Contoso Accounts' }] }, { key: 'HKLM\\SOFTWARE\\Contoso', values: [{ n: 'Shared', t: 'String', d: 'C:\\Program Files\\Contoso\\Backup' }] }],
    topKeys: ['HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + MSI, 'HKLM\\SOFTWARE\\WOW6432Node\\Contoso Ltd\\Contoso Accounts', 'HKLM\\SOFTWARE\\Contoso', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\accounts.exe', 'HKLM\\SOFTWARE\\Classes\\CLSID\\{AAAAAAAA-0000-0000-0000-000000000001}'],
    runs: [{ key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', n: 'ContosoTray', t: 'String', d: '"D:\\Apps\\Contoso Accounts\\tray.exe" /min' }, { key: 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', n: 'Helper', t: 'ExpandString', d: '%MK_TEST_PF%\\Contoso\\Backup\\helper.exe' }],
    services: [{ name: 'ContosoSvc', display: 'Contoso Service', path: '"D:\\Apps\\Contoso Accounts\\svc.exe"', kernel: false }, { name: 'ContosoDrv', display: 'Contoso Driver', path: '\\??\\D:\\Apps\\Contoso Accounts\\drv.sys', kernel: true }],
    tasks: [{ name: '\\Contoso Update', xml: '<Task><Actions><Exec><Command>"D:\\Apps\\Contoso Accounts\\upd.exe"</Command></Exec></Actions></Task>', needsPassword: false }],
    firewall: [{ name: '{FW-1}', display: 'Contoso Accounts', direction: 'Inbound', action: 'Allow', profile: 'Any', protocol: 'TCP', localPort: '8080', remotePort: 'Any', program: 'D:\\Apps\\Contoso Accounts\\accounts.exe', enabled: true }],
    folders: [{ base: 'APPDATA', name: 'Contoso Ltd\\Contoso Accounts', path: 'C:\\Users\\Ann\\AppData\\Roaming\\Contoso Ltd\\Contoso Accounts', bytes: 1000, files: 3 }, { base: 'PROGRAMDATA', name: 'Contoso', path: 'C:\\ProgramData\\Contoso', bytes: 10, files: 1 }, { base: 'LOCALAPPDATA', name: 'Gone', path: 'C:\\Users\\Ann\\AppData\\Local\\Gone', bytes: 0, files: 0 }],
    shortcuts: [{ where: 'CommonStartMenu', rel: 'Contoso\\Contoso Accounts.lnk', target: 'D:\\Apps\\Contoso Accounts\\accounts.exe', args: '', workdir: '', icon: '', desc: '' }, { where: 'Desktop', rel: 'Backup.lnk', target: 'C:\\Program Files\\Contoso\\Backup\\backup.exe', args: '', workdir: '', icon: '', desc: '' }],
  });
  const others = list.filter((e) => e.id !== acc.id).map((e) => ({ name: e.name, publisher: e.publisher, location: e.location }));
  const facts: U.LeftoverFacts = { exists: ['D:\\Apps\\Contoso Accounts', 'C:\\Users\\Ann\\AppData\\Roaming\\Contoso Ltd\\Contoso Accounts', 'C:\\ProgramData\\Contoso', 'C:\\Program Files\\Contoso\\Backup\\backup.exe', 'C:\\PF\\Contoso\\Backup\\helper.exe'].map((x) => x.toLowerCase()), sharedDlls: [], pointing: [{ key: 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\MuiCache', name: 'D:\\Apps\\Contoso Accounts\\accounts.exe.FriendlyAppName', t: 'String', d: 'Contoso Accounts' }] };
  const items = U.classifyLeftovers({ program: { name: acc.name, publisher: acc.publisher, folder: acc.location }, plan, facts, others, env: { MK_TEST_PF: 'C:\\PF' } });
  const by = (label: string) => items.find((i) => i.label === label)!;
  assert(!items.some((i) => /\\Uninstall\\/.test(i.label)), 'the uninstall entry is listed as a leftover');
  assert(by('D:\\Apps\\Contoso Accounts').ticked && by('D:\\Apps\\Contoso Accounts').removable, 'its own folder is not ticked');
  assert(by('HKLM\\SOFTWARE\\WOW6432Node\\Contoso Ltd\\Contoso Accounts').ticked, 'its own maker\\product key is not ticked');
  // Shared: the key named "Contoso" points at Contoso Backup, which is still installed.
  const sharedKey = by('HKLM\\SOFTWARE\\Contoso');
  assert(!sharedKey.ticked && /Contoso Backup/.test(sharedKey.why), `a key another installed program uses was ticked: ${sharedKey.why}`);
  // Keys pointing into the folder are left while the folder is still there.
  assert(!by('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\accounts.exe').ticked && /still there/.test(by('HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\accounts.exe').why), 'App Paths key ticked while the folder is still there');
  assert(by('ContosoTray').ticked && !by('Helper').ticked, 'run values: missing target ticked, existing (expanded %VAR%) not');
  assert(by('Contoso Service').ticked && by('Contoso Service').kind === 'service' && by('Contoso Driver').kind === 'note' && !by('Contoso Driver').removable && !by('Contoso Driver').ticked, 'services and drivers');
  assert(by('\\Contoso Update').ticked && by('Contoso Accounts').kind === 'firewall' && by('Contoso Accounts').ticked, 'task and firewall rule');
  assert(by('Contoso Accounts.lnk').ticked && !by('Backup.lnk').ticked, 'shortcuts: dead one ticked, working one not');
  const appdata = by('AppData\\Roaming\\Contoso Ltd\\Contoso Accounts');
  assert(appdata.ticked && /check before/.test(appdata.why), 'its AppData folder');
  const pd = by('ProgramData\\Contoso');
  assert(!pd.ticked, `a folder named after the maker (shared by its other programs) was ticked: ${pd.why}`);
  assert(!items.some((i) => /\\Gone$/.test(i.label)), 'a folder that is not there was listed');
  assert(items.some((i) => i.kind === 'regvalue' && /MuiCache/.test(i.detail) && i.ticked), 'a value pointing at a file that is gone was not ticked');
  assert(U.taskExe('<Exec><Command>"C:\\A B\\u.exe"</Command></Exec>') === 'C:\\A B\\u.exe', 'task program in quotes');
  // A shared DLL inside the folder, or another program inside it: never ticked; common folders never removable.
  const withDll = U.classifyLeftovers({ program: { name: acc.name, publisher: acc.publisher, folder: acc.location }, plan, facts: { ...facts, sharedDlls: ['d:\\apps\\contoso accounts\\common.dll'] }, others });
  assert(!withDll.find((i) => i.label === 'D:\\Apps\\Contoso Accounts')!.ticked && /SharedDLLs/.test(withDll.find((i) => i.label === 'D:\\Apps\\Contoso Accounts')!.why), 'a folder with a shared DLL was ticked');
  const nested = U.classifyLeftovers({ program: { name: acc.name, publisher: acc.publisher, folder: acc.location }, plan, facts, others: [...others, { name: 'Contoso Plugin', publisher: 'Contoso Ltd', location: 'D:\\Apps\\Contoso Accounts\\plugins' }] });
  assert(!nested.find((i) => i.label === 'D:\\Apps\\Contoso Accounts')!.ticked, 'a folder another installed program lives in was ticked');

  // The maker's own key and folder hold every product of theirs: never ticked, and named when another product of
  // theirs is still installed (as the migration review found for the copy undo). The program named exactly after its
  // maker (Zoom) may have its own key ticked when nothing else by them is installed.
  const makerCase = (name: string, publisher: string, keys: string[], folders: { base: 'APPDATA' | 'LOCALAPPDATA' | 'PROGRAMDATA'; name: string; path: string }[], othersHere: { name: string; publisher: string; location: string }[]) =>
    U.classifyLeftovers({ program: { name, publisher, folder: '' }, plan: planFrom({ name, folder: '', topKeys: keys, folders: folders.map((f) => ({ ...f, bytes: 1, files: 1 })) }), facts: { exists: folders.map((f) => f.path.toLowerCase()), sharedDlls: [], pointing: [] }, others: othersHere });
  const reader = makerCase('Adobe Acrobat Reader DC', 'Adobe Inc.', ['HKCU\\Software\\Adobe', 'HKLM\\SOFTWARE\\Adobe\\Adobe Acrobat Reader DC'], [{ base: 'APPDATA', name: 'Adobe', path: 'C:\\Users\\Ann\\AppData\\Roaming\\Adobe' }], [{ name: 'Creative Cloud', publisher: 'Adobe Inc.', location: 'C:\\Program Files\\Adobe\\Adobe Creative Cloud' }]);
  const rk = reader.find((i) => i.label === 'HKCU\\Software\\Adobe')!;
  const rf = reader.find((i) => i.label === 'AppData\\Roaming\\Adobe')!;
  assert(!rk.ticked && /Creative Cloud, by the same maker/.test(rk.why), `the maker's whole key was ticked while another of their products is installed: ${rk.why}`);
  assert(!rf.ticked && /Creative Cloud/.test(rf.why), `the maker's folder was ticked while another of their products is installed: ${rf.why}`);
  assert(reader.find((i) => i.label === 'HKLM\\SOFTWARE\\Adobe\\Adobe Acrobat Reader DC')!.ticked, 'the product\'s own key under the maker was not ticked');
  const alone = makerCase('Zebra Notes', 'Zebra Labs', ['HKCU\\Software\\Zebra', 'HKCU\\Software\\Zebra Labs'], [], []);
  assert(alone.every((i) => !i.ticked && /Named after the maker/.test(i.why)), `a maker-named key was ticked: ${JSON.stringify(alone.map((i) => [i.label, i.ticked]))}`);
  const zoom = makerCase('Zoom', 'Zoom Video Communications, Inc.', ['HKCU\\Software\\Zoom'], [], []);
  assert(zoom[0].ticked, `a program named after its maker lost its own key: ${zoom[0].why}`);
  const zoomShared = makerCase('Zoom', 'Zoom Video Communications, Inc.', ['HKCU\\Software\\Zoom'], [], [{ name: 'Zoom Outlook Plugin', publisher: 'Zoom Video Communications, Inc.', location: '' }]);
  assert(!zoomShared[0].ticked && /Zoom Outlook Plugin/.test(zoomShared[0].why), 'a maker key was ticked while another product of theirs is installed');
  // Review: a maker's whole key is never offered for removal (listed only), also when the publisher is blank and
  // the key is found by the program's first word, and the big shared roots never are, however they got in.
  assert(rk.kind === 'note' && !rk.removable && alone.filter((i) => /^HKCU\\Software\\Zebra/.test(i.label)).every((i) => i.kind === 'note' && !i.removable), `a maker's whole key was offered for removal: ${JSON.stringify(alone.map((i) => [i.label, i.kind, i.removable]))}`);
  const blankPub = makerCase('Logitech G HUB', '', ['HKLM\\SOFTWARE\\Logitech', 'HKLM\\SOFTWARE\\WOW6432Node\\Logitech'], [{ base: 'PROGRAMDATA', name: 'Logitech', path: 'C:\\ProgramData\\Logitech' }], []);
  assert(blankPub.filter((i) => i.group === 'Registry').every((i) => !i.removable && !i.ticked) && !blankPub.find((i) => i.label === 'ProgramData\\Logitech')!.ticked, `with no publisher, the key and folder named after the first word (the maker) were ticked or offered: ${JSON.stringify(blankPub.map((i) => [i.label, i.removable, i.ticked]))}`);
  const roots = makerCase('Some Tool', '', ['HKLM\\SOFTWARE\\Microsoft', 'HKCU\\Software\\Classes', 'HKLM\\SOFTWARE\\WOW6432Node\\Policies'], [], []);
  assert(roots.length === 3 && roots.every((i) => !i.removable && !i.ticked), 'Microsoft, Classes or Policies offered for removal');
  assert(makerCase('Zoom', '', ['HKCU\\Software\\Zoom'], [], [])[0].removable, 'a program named exactly after its key lost it');
  assert(U.commonFolder('C:\\Program Files') && U.commonFolder('C:\\Program Files (x86)\\Common Files') && U.commonFolder('C:\\Users\\Ann\\AppData\\Roaming') && U.commonFolder('C:\\') && !U.commonFolder('C:\\Program Files\\Contoso'), 'common folders');
  const commonPlan = U.classifyLeftovers({ program: { name: 'X', publisher: '', folder: 'C:\\Program Files' }, plan: planFrom({ folder: 'C:\\Program Files' }), facts: { exists: ['c:\\program files'], sharedDlls: [], pointing: [] }, others: [] });
  assert(commonPlan.length === 1 && !commonPlan[0].removable && !commonPlan[0].ticked, 'Program Files itself offered for removal');
  assert(U.exeOf('"C:\\A B\\x.exe" /s') === 'C:\\A B\\x.exe' && U.exeOf('C:\\A\\x.exe /s') === 'C:\\A\\x.exe' && U.exeOf('C:\\Program Files\\A B\\x.exe,0') === 'C:\\Program Files\\A B\\x.exe', 'program from a command line');

  // The quarantine job: same drive as the item, registry exported first.
  const job = U.quarantineJob(items.filter((i) => i.ticked), { stamp: '2026-12-10T10-00-00-000Z', programData: 'C:\\ProgramData', userData: 'C:\\Users\\Ann\\AppData\\Roaming\\MendKit', startMenu: { StartMenu: 'C:\\Users\\Ann\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs', CommonStartMenu: 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs', Desktop: 'C:\\Users\\Ann\\Desktop', CommonDesktop: 'C:\\Users\\Public\\Desktop' } });
  const folderJob = job.find((x) => x.from === 'D:\\Apps\\Contoso Accounts')!;
  assert(folderJob.to!.startsWith('D:\\MendKit Quarantine\\uninstall-2026-12-10T10-00-00-000Z\\'), `a folder on D: was not quarantined on D: (${folderJob.to})`);
  const lnk = job.find((x) => x.kind === 'shortcut')!;
  assert(lnk.from === 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\Contoso\\Contoso Accounts.lnk' && lnk.to!.startsWith('C:\\ProgramData\\MendKit\\Quarantine\\uninstall-'), `shortcut job ${JSON.stringify(lnk)}`);
  assert(job.filter((x) => x.kind === 'regkey').every((x) => /\.reg$/.test(x.to!)) && job.find((x) => x.kind === 'service')!.to!.endsWith('.reg') && job.find((x) => x.kind === 'task')!.to!.endsWith('.xml'), 'registry, service and task saved first');
  assert(/reg\.exe export[^\n]*\n[^\n]*LASTEXITCODE -ne 0 -or -not \(Test-Path/.test(U.WIN_QUARANTINE_SCRIPT) && U.WIN_QUARANTINE_SCRIPT.indexOf('reg.exe export') < U.WIN_QUARANTINE_SCRIPT.indexOf('reg.exe delete') && !/Remove-Item\s/.test(U.WIN_QUARANTINE_SCRIPT), 'a registry key could be deleted without its export, or something is deleted instead of moved');
  assert(!/Remove-Item|reg\.exe delete|-Force -Recurse/.test(U.WIN_PUTBACK_SCRIPT) && /IN_THE_WAY/.test(U.WIN_PUTBACK_SCRIPT), 'Put back must never replace anything');
  let traversal = false;
  try {
    U.quarantineJob([{ ...items.find((i) => i.kind === 'shortcut')!, path: '..\\..\\Windows\\x.lnk' }], { stamp: 'x', programData: 'C:\\ProgramData', userData: '', startMenu: { CommonStartMenu: 'C:\\ProgramData\\Start' } });
  } catch {
    traversal = true;
  }
  assert(traversal, 'a shortcut path with .. was accepted');

  // Records: only one MendKit could have written is used, and it expires after 30 days.
  const dirs = [...new Set(job.filter((x) => x.to).map((x) => U.quarantineDirFor(x.to!, { platform: 'win32', stamp: '2026-12-10T10-00-00-000Z', programData: 'C:\\ProgramData', userData: '' })))];
  const rec: U.QRecord = { id: 'r', when: '2026-12-10T10:00:00Z', expires: '2027-01-09T10:00:00Z', platform: 'win32', program: acc.name, dirs, items: job.map((x) => ({ kind: x.kind, label: x.label, from: x.from, to: x.to, value: x.value, service: x.service, task: x.task, rule: x.rule })) };
  assert(U.qRecordProblems(rec, 'win32', 'C:\\Users\\Ann\\AppData\\Roaming\\MendKit', 'C:\\ProgramData').length === 0, `a good record was refused: ${U.qRecordProblems(rec, 'win32', '', 'C:\\ProgramData')}`);
  const tamper = (f: (r: U.QRecord) => void) => {
    const c = JSON.parse(JSON.stringify(rec)) as U.QRecord;
    f(c);
    return U.qRecordProblems(c, 'win32', '', 'C:\\ProgramData').length > 0;
  };
  assert(tamper((c) => (c.dirs = ['C:\\Windows'])) && tamper((c) => (c.items[0].to = 'C:\\Windows\\System32\\x')) && tamper((c) => c.items.push({ kind: 'regkey', label: 'x', from: 'HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip', to: `${dirs[0]}\\x.reg` })) && tamper((c) => c.items.push({ kind: 'task', label: 'x', from: '\\Microsoft\\Windows\\Defrag', task: { name: '\\Microsoft\\Windows\\Defrag' }, to: `${dirs[0]}\\t.xml` })) && tamper((c) => (c.platform = 'linux')) && tamper((c) => c.items.push({ kind: 'folder', label: 'x', from: 'C:\\x', to: `${dirs[0]}\\..\\..\\x` })), 'a tampered record was accepted');
  // Records stay with their computer: one made on another (MendKit from a USB stick) is never acted on here.
  assert(U.qRecordProblems({ ...rec, computer: thisComputer() }, 'win32', '', 'C:\\ProgramData').length === 0 && /another computer/.test(U.qRecordProblems({ ...rec, computer: 'other-machine-id|c:\\users\\bob' }, 'win32', '', 'C:\\ProgramData').join()), 'a quarantine record from another computer was accepted');
  // A removed value must still hold what the scan saw (a same-named entry of another program is left), and Put back
  // judges reg import by its exit code (it reports success on standard error).
  assert(/GetValue\(\$it\.value\.name[^\n]*\n[^\n]*-cne \[string\]\$it\.value\.d/.test(U.WIN_QUARANTINE_SCRIPT), 'a startup value is removed without checking it is still the one the scan saw');
  assert(/function MkImport[^\n]*ErrorActionPreference = 'Continue'[^\n]*LASTEXITCODE/.test(U.WIN_PUTBACK_SCRIPT) && !/& reg\.exe import \$it\.to/.test(U.WIN_PUTBACK_SCRIPT), 'reg import is judged by its standard error');
  assert(U.expired(rec, new Date('2027-01-10T00:00:00Z')) && !U.expired(rec, new Date('2026-12-20T00:00:00Z')), '30 days');
  assert(U.ownQuarantineDir('C:\\ProgramData\\MendKit\\Quarantine\\uninstall-2026-12-10T10-00-00-000Z', 'win32', '', 'C:\\ProgramData') && U.ownQuarantineDir('E:\\MendKit Quarantine\\uninstall-2026-12-10T10-00-00-000Z', 'win32', '', 'C:\\ProgramData') && !U.ownQuarantineDir('C:\\ProgramData\\MendKit\\Quarantine', 'win32', '', 'C:\\ProgramData') && !U.ownQuarantineDir('C:\\Users', 'win32', '', 'C:\\ProgramData'), 'own quarantine folders');
  const so = U.scriptOutcome('DONE 0\r\nFAILED 1 Access is denied.\r\nIN_THE_WAY 2\r\nRESTART_NEEDED 3\r\nDONE 3\r\n');
  assert(so.done.join() === '0,3' && so.failed[0].n === 1 && /denied/.test(so.failed[0].why) && so.inTheWay.join() === '2' && so.restart, 'script results');

  // Mac and Linux: leftovers found, moved to the quarantine and put back for real.
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-uninstall-'));
  try {
    const home = path.join(tmp, 'home');
    const mk = (p: string, file = 'x') => {
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, file);
    };
    mk(path.join(home, 'Library/Application Support/com.contoso.notes/db.sqlite'), 'notes');
    mk(path.join(home, 'Library/Preferences/com.contoso.notes.plist'), 'prefs');
    mk(path.join(home, 'Library/Caches/com.contoso.notes/c'), 'cache');
    mk(path.join(home, 'Library/Application Support/Notes/keep'), 'apple notes');
    const mac = U.homeLeftovers(U.macLeftoverCandidates(home, { name: 'Notes', bundle: 'com.contoso.notes' }), (p) => fs.existsSync(p), ['Notes']);
    assert(mac.length === 4 && mac.filter((i) => i.ticked).length === 3 && !mac.find((i) => i.label.endsWith('Application Support/Notes'))!.ticked, `Mac leftovers ${JSON.stringify(mac.map((i) => [i.label, i.ticked]))}`);
    mk(path.join(home, '.config/vlc/vlcrc'), 'cfg');
    mk(path.join(home, '.var/app/org.videolan.VLC/data'), 'd');
    const lin = U.homeLeftovers(U.linuxLeftoverCandidates(home, ['vlc', 'bad name; rm'], 'org.videolan.VLC'), (p) => fs.existsSync(p), []);
    assert(lin.length === 2 && lin.every((i) => i.ticked) && !U.linuxLeftoverCandidates(home, ['../etc']).length, 'Linux leftovers');
    const userData = path.join(tmp, 'ud');
    const qdir = U.quarantineDirFor('', { platform: 'linux', stamp: '2026-12-10T10-00-00-000Z', programData: '', userData });
    const items2: U.QItem[] = [];
    for (const [n, i] of mac.filter((x) => x.ticked).entries()) {
      const to = path.join(qdir, `${n}-${path.basename(i.path!)}`);
      U.moveAside(i.path!, to);
      items2.push({ kind: 'folder', label: i.label, from: i.path!, to });
    }
    assert(!fs.existsSync(path.join(home, 'Library/Preferences/com.contoso.notes.plist')) && fs.readdirSync(qdir).length === 3, 'leftovers were not moved to the quarantine');
    const rec2: U.QRecord = { id: 'm', when: '', expires: '2027-01-01T00:00:00Z', platform: 'linux', program: 'Notes', dirs: [qdir], items: items2 };
    assert(U.qRecordProblems(rec2, 'linux', userData, '').length === 0 && U.ownQuarantineDir(qdir, 'linux', userData, ''), `Linux record ${U.qRecordProblems(rec2, 'linux', userData, '')}`);
    // Put back, but never over something new in its place.
    mk(path.join(home, 'Library/Preferences/com.contoso.notes.plist'), 'new prefs');
    let blockedBack = 0;
    for (const i of items2) {
      if (fs.existsSync(i.from)) {
        blockedBack++;
        continue;
      }
      U.moveAside(i.to!, i.from);
    }
    assert(blockedBack === 1 && fs.readFileSync(path.join(home, 'Library/Preferences/com.contoso.notes.plist'), 'utf8') === 'new prefs' && fs.readFileSync(path.join(home, 'Library/Application Support/com.contoso.notes/db.sqlite'), 'utf8') === 'notes', 'Put back replaced something, or did not put back');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // Linux removals: the same guard as removing a tool (nothing else may go with it).
  const allow = loadAllowlist(defs);
  for (const m of ['apt', 'dnf', 'zypper', 'pacman', 'flatpak'] as const) {
    const c = { ...toolCommand({ id: 'program-vlc', name: 'VLC', job: '', description: '', license: 'free', packages: { [m]: m === 'flatpak' ? 'org.videolan.VLC' : 'vlc' } }, 'remove', m), id: 'uninstall-program' };
    assert(dangerProblems(c, allow.commands).length === 0, `${m} removal not on the allowlist: ${dangerProblems(c, allow.commands)}`);
    if (['apt', 'dnf', 'zypper'].includes(m)) assert(/MK_NEEDED_BY/.test(c.args.join(' ')), `${m} removal does not check what else would go`);
    if (m === 'flatpak') assert(!c.args.includes('--delete-data'), 'Flatpak removal deletes the app data');
  }

  // Separate from every update path: app updates never reach the uninstaller (the owner's rule).
  for (const f of ['src/engine/appupdates.ts', 'src/main/updater.ts', 'src/engine/update.ts']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8');
    assert(!/engine\/uninstall|main\/uninstall|uninstall-run|uninstallJob|runRemoteAct/.test(src), `${f} can reach the uninstaller`);
  }
  // Review: on a Mac and Linux the quarantine stays on the customer's computer, never in a portable copy's data folder on the stick.
  const mainSrc = fs.readFileSync(path.join(root, 'src', 'main', 'uninstall.ts'), 'utf8');
  assert(/const qBase = \(\) => \(platform === 'win32' \? userData\(\) : path\.join\(app\.getPath\('appData'\), 'MendKit'\)\)/.test(mainSrc) && !/quarantineDirFor\([^)]*userData: userData\(\)/.test(mainSrc) && !/qRecordProblems\([^)]*userData\(\)/.test(mainSrc), 'the Mac and Linux quarantine must stay on the computer, not in MendKit\'s (portable) data folder');
  console.log('uninstaller: program list (hidden parts, runtimes, MSI, per-account), own uninstaller commands, leftovers (shared never ticked, drivers never removed), quarantine jobs and records, Mac and Linux move and Put back, separate from updates OK');
}
