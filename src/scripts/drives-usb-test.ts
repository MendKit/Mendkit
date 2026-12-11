/**
 * Drives and USB kits, tested without touching a real drive: drive health and the failing-drive guard,
 * ddrescue maps and the readout, Recover deleted files (PhotoRec's log and report, Windows File Recovery, the
 * same-drive refusal), the SSD upgrade plan and the checks afterwards, the answer file for every option
 * (checked against the elements Windows Setup expects), the Windows 11 bypass, an install.wim over 4 GB, the
 * Rescue USB layout and its starter, drive fingerprints, and the safety rules for everything here.
 * Run by npm test (src/scripts/smoke-test.ts), and alone: node dist/scripts/drives-usb-test.js
 */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { ddrescueArgs, ddrescueStep, imageNames, imagingProblems, mapReadout, parseMapfile, readoutWords, targetCheck } from '../engine/ddrescue';
import { DiskFacts, diskFingerprint, layoutEnd, linuxDisks, macDisks, REPORT_STEPS, usedBytes, windowsDisks } from '../engine/disks';
import { countByKind, linuxParentDisk, parsePhotorecLog, parsePhotorecReport, recoverSummary, sameDrive, sourceWriteWarnings, winfrArgs, winfrFilters, winfrMode, winfrStep } from '../engine/recoverplus';
import { bitlockerUnlockArgs, clamavSteps, filetimeToIso, injectionArchive, INJECTION_DIR, INJECTION_HOOK, memtesterStep, mergeInjection, mountStep, offlineWindowsInfo, readOnlyOptions, RESCUE_LAUNCHER, RESCUE_PROFILE, rescueLayout, tar, untar, validRecoveryKey } from '../engine/rescueusb';
import { dangerProblems, loadAllowlist, looksMutating, DANGEROUS, safetyProblems } from '../engine/safety';
import { failingDriveError, fromDiskutilInfo, fromSmartctlJson, fromWindowsDisks, heavyOnDrive, parseFailingDriveError } from '../engine/smart';
import { afterChecks, alignment, planUpgrade, trimOn, winreEnabled } from '../engine/ssdupgrade';
import { CommandDef } from '../engine/types';
import { buildUnattend, encodePassword, optionProblems, parseXml, redactUnattend, unattendCommands, UnattendOptions, validateUnattend, WIN11_BYPASS_PE } from '../engine/unattend';
import { checkIso, FAT32_MAX_FILE, infClass, isoLanguage, linuxWriteScript, macWriteScript, mergeVentoyJson, pickSetupDrivers, SPLIT_MB, stickExtras, windowsWriteScript, writeProgress } from '../engine/winusb';
import { sameDrive as sameShownDrive } from '../engine/wipe';
import { Hive, REG_BINARY, REG_SZ } from '../engine/regf';
import { buildHive } from './migrate-core-test';
import { loadCatalog, PLATFORMS } from '../engine/catalog';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`drives and USB kits: ${msg}`);
};
const throws = (fn: () => unknown, re: RegExp, msg: string) => {
  try {
    fn();
  } catch (err) {
    must(re.test((err as Error).message), `${msg} (threw "${(err as Error).message}")`);
    return;
  }
  throw new Error(`drives and USB kits: ${msg} (did not throw)`);
};
const shOk = (script: string) => spawnSync('sh', ['-n', '-c', script], { encoding: 'utf8' });

function testHealth(): void {
  const healthy = JSON.stringify({ device: { name: '/dev/sda' }, model_name: 'WDC WD5000LPVX', serial_number: 'WX1', smart_status: { passed: true }, ata_smart_attributes: { table: [{ id: 5, name: 'Reallocated_Sector_Ct', raw: { value: 0 } }, { id: 197, name: 'Current_Pending_Sector', raw: { value: 0 } }] } });
  const pending = JSON.stringify({ device: { name: '/dev/sdb' }, model_name: 'ST1000LM035', smart_status: { passed: true }, ata_smart_attributes: { table: [{ id: 5, name: 'Reallocated_Sector_Ct', raw: { value: 8 } }, { id: 197, name: 'Current_Pending_Sector', raw: { value: 24 } }] } });
  // Some drives pack other counters into the high bytes of the raw value: only the low 32 bits count.
  const packed = JSON.stringify({ model_name: 'X', smart_status: { passed: true }, ata_smart_attributes: { table: [{ id: 5, raw: { value: 2 ** 40 } }] } });
  const failed = JSON.stringify({ model_name: 'Y', smart_status: { passed: false }, ata_smart_attributes: { table: [{ id: 1, name: 'Raw_Read_Error_Rate', when_failed: 'now', raw: { value: 1 } }] } });
  const nvme = JSON.stringify({ model_name: 'Samsung 970', nvme_smart_health_information_log: { critical_warning: 0, available_spare: 3, available_spare_threshold: 10, media_errors: 2, percentage_used: 104 } });
  const h1 = fromSmartctlJson(healthy)!;
  must(h1 && !h1.failing && !h1.warning && h1.id === '/dev/sda' && h1.serial === 'WX1', `healthy drive read wrongly: ${JSON.stringify(h1)}`);
  const h2 = fromSmartctlJson(pending)!;
  must(h2.failing && /24 sectors could not be read/.test(h2.reasons.join(' ')) && /8 sectors have been replaced/.test(h2.reasons.join(' ')), `pending sectors not failing: ${JSON.stringify(h2)}`);
  must(!fromSmartctlJson(packed)!.failing && !fromSmartctlJson(packed)!.warning, 'a packed raw value was read as millions of reallocated sectors');
  must(fromSmartctlJson(failed)!.failing, 'a failed health check was not failing');
  const n = fromSmartctlJson(nvme)!;
  must(n.failing && /spare/i.test(n.reasons.join(' ')), `NVMe spare below threshold not failing: ${JSON.stringify(n)}`);
  must(fromSmartctlJson('{"smartctl":{"messages":[{"string":"Unknown USB bridge"}]}}') === null && fromSmartctlJson('not json') === null, 'a drive with no health data must give no verdict');
  const w = fromWindowsDisks(JSON.stringify([{ number: 0, name: 'Samsung SSD', serial: 'S1', health: 'Healthy', status: 'OK' }, { number: 1, name: 'WD Blue', serial: 'W1', health: 'Warning', status: 'Predictive Failure' }, { number: 2, name: 'Old', health: 'Healthy', readErrorsUncorrected: 7 }]));
  must(w.length === 3 && !w[0].failing && w[1].failing && w[2].failing && w[1].id === '1', `Windows health read wrongly: ${JSON.stringify(w)}`);
  must(fromDiskutilInfo('   Device / Media Name:      APPLE SSD\n   SMART Status:             Failing\n', 'disk0')!.failing && fromDiskutilInfo('   SMART Status:             Not Supported\n', 'disk2') === null, 'macOS SMART status read wrongly');

  // Which jobs are too heavy for a failing drive, over the real catalogs.
  must(heavyOnDrive({ exec: 'chkdsk.exe', args: ['C:', '/f', '/r'] })?.includes('repairs'), 'CHKDSK /f /r not seen as a repair');
  must(heavyOnDrive({ exec: 'chkdsk.exe', args: ['C:', '/scan'] })?.includes('full disk check'), 'CHKDSK /scan not seen as heavy');
  must(heavyOnDrive({ exec: 'powershell.exe', args: ['-Command', 'Start-MpScan -ScanType FullScan'] }) && heavyOnDrive({ exec: 'defrag.exe', args: ['C:', '/O'] }) && heavyOnDrive({ exec: 'wbadmin.exe', args: ['start', 'backup'] }) && heavyOnDrive({ exec: 'sh', args: ['-c', 'e2fsck -f -y /dev/sda2'] }), 'a heavy job was not recognised');
  must(!heavyOnDrive({ exec: 'powershell.exe', args: ['-Command', 'Get-PhysicalDisk | Format-Table'] }) && !heavyOnDrive({ exec: 'smartctl', args: ['-H', '/dev/sda'] }), 'a light read was treated as heavy');
  let heavy = 0;
  for (const p of PLATFORMS) for (const c of loadCatalog(path.join(__dirname, '..', '..', 'definitions'), p, () => true).commands.values()) if (heavyOnDrive(c)) heavy++;
  must(heavy >= 5, `only ${heavy} catalog commands are recognised as heavy on a drive`);
  const err = failingDriveError(h2, 'a disk check that repairs the drive (CHKDSK)');
  const back = parseFailingDriveError(`Error invoking remote method 'run-command': Error: ${err}`);
  must(back && back.id === '/dev/sdb' && back.job.includes('CHKDSK') && /Image a failing drive/.test(err), `failing-drive refusal does not round-trip: ${err}`);
  console.log(`drive health: SMART (ATA, NVMe), Windows and macOS verdicts read; ${heavy} catalog commands guarded on a failing drive OK`);
}

function testDdrescue(tmp: string): void {
  const finished = '# Mapfile. Created by GNU ddrescue version 1.27\n# Command line: ddrescue -n /dev/sdb /media/usb/WD.img /media/usb/WD.ddrescue-map\n# Start time:   2026-12-10 22:22:55\n# Finished\n# current_pos  current_status  current_pass\n0x01FF0000     +               1\n#      pos        size  status\n0x00000000  0x02000000  +\n';
  const m = parseMapfile(finished)!;
  must(m && m.version === '1.27' && m.currentStatus === '+' && m.currentPass === 1 && m.blocks.length === 1 && m.commandLine.includes('/dev/sdb'), `finished map read wrongly: ${JSON.stringify(m)}`);
  const r = mapReadout(m);
  must(r.finished && r.percent === 100 && r.bad === 0 && r.total === 0x2000000, `readout wrong: ${JSON.stringify(r)}`);
  must(readoutWords(r).level === 'good' && /No bad sectors/.test(readoutWords(r).text), 'a clean copy is not reported as good');
  // Partway, with bad areas and blocks still to try; an old map without the pass column.
  const partial = '# Rescue Logfile. Created by GNU ddrescue version 1.19\n0x00800000     ?\n0x00000000  0x00400000  +\n0x00400000  0x00001000  -\n0x00401000  0x000FF000  +\n0x00500000  0x00002000  -\n0x00502000  0x00001000  /\n0x00503000  0x00001000  *\n0x00504000  0x002FC000  ?\n0x00800000  0x00800000  +\n';
  const p = parseMapfile(partial)!;
  const pr = mapReadout(p, 0x1000000);
  must(p.currentPass === 0 && pr.bad === 0x3000 && pr.badAreas === 2 && pr.nonScraped === 0x1000 && pr.nonTrimmed === 0x1000 && pr.nonTried === 0x2FC000 && !pr.finished, `partial map wrong: ${JSON.stringify(pr)}`);
  const w = readoutWords(pr);
  must(w.level === 'problem' || w.level === 'attention', 'a partial copy reported as good');
  must(/Bad: 12\.3 kB in 2 areas/.test(w.text) && /Not read yet/.test(w.text), `readout words: ${w.text}`);
  must(mapReadout(parseMapfile('0x0 +\n0x0 0x100 +\n')!, 0x200).nonTried === 0x100, 'a drive larger than the map: the rest must count as not tried');
  must(parseMapfile('hello\nworld') === null && parseMapfile('0x0 +\n0x0 0x10 X\n') === null && parseMapfile('') === null, 'garbage accepted as a map file');
  // Command lines: pass 1 never scrapes; pass 2 retries; -f only onto a whole drive.
  must(ddrescueArgs('linux', { source: '/dev/sdb', dest: '/m/x.img', map: '/m/x.map', pass: 1, toDrive: false }).join(' ') === '-n /dev/sdb /m/x.img /m/x.map', 'pass 1 arguments');
  must(ddrescueArgs('linux', { source: '/dev/sdb', dest: '/dev/sdc', map: '/m/x.map', pass: 2, toDrive: true }).join(' ') === '-d -r3 -f /dev/sdb /dev/sdc /m/x.map', 'pass 2 onto a drive');
  must(!ddrescueArgs('darwin', { source: '/dev/rdisk4', dest: '/V/x.img', map: '/V/x.map', pass: 2, toDrive: false }).includes('-d'), 'direct reads asked for on a Mac');
  const st = ddrescueStep('linux', '/usr/bin/ddrescue', { source: '/dev/sdb', dest: "/media/it's here/x.img", map: "/media/it's here/x.map", pass: 1, toDrive: false }, 'WD', { uid: 1000, gid: 1000 });
  must(shOk(st.args[1]).status === 0, `ddrescue step script is not valid sh: ${shOk(st.args[1]).stderr}`);
  must(/trap stop TERM/.test(st.args[1]) && st.literalArgs && st.admin, 'ddrescue step must stop cleanly on Cancel and run as written');
  // Review: onto a replacement drive, the root script checks the drive again (size, serial, model) just before
  // ddrescue writes: the password prompt sits between MendKit's own check and the write.
  throws(() => ddrescueStep('linux', 'ddrescue', { source: '/dev/sdb', dest: '/dev/sdc', map: '/m/x.map', pass: 1, toDrive: true }, 'x'), /needs the drive as it was chosen/, 'a copy onto a drive without the drive to check again');
  const expect = { size: 1000204886016, model: 'WDC WD10EZEX-08W', serial: "WD-WCC6Y4JN'1" };
  const onto = ddrescueStep('linux', '/usr/bin/ddrescue', { source: '/dev/sdb', dest: '/dev/sdc', map: '/m/x.map', pass: 1, toDrive: true, expect }, 'WD').args[1];
  must(shOk(onto).status === 0 && onto.indexOf("lsblk -dnbo SIZE '/dev/sdc'") >= 0 && onto.indexOf("lsblk -dnbo SIZE '/dev/sdc'") < onto.indexOf("'/usr/bin/ddrescue'"), `the drive must be checked again in the script, before ddrescue: ${shOk(onto).stderr}`);
  const stubDir = path.join(tmp, 'stub');
  fs.mkdirSync(stubDir, { recursive: true });
  const runCheck = (check: string, stub: string, name: string) => {
    fs.writeFileSync(path.join(stubDir, name), `#!/bin/sh\n${stub}\n`, { mode: 0o755 });
    return spawnSync('sh', ['-c', check.replace(/\[ -b '\/dev\/sdc' \]/, 'true')], { encoding: 'utf8', env: { ...process.env, PATH: `${stubDir}:${process.env.PATH}` } });
  };
  const lsblkSays = (size: string, serial: string, model: string) => `case "$*" in *SIZE*) echo "${size}";; *SERIAL*) echo "  ${serial}  ";; *MODEL*) echo "${model}   ";; esac`;
  const linCheck = targetCheck('linux', '/dev/sdc', expect);
  must(runCheck(linCheck, lsblkSays('1000204886016', "WD-WCC6Y4JN'1", 'WDC WD10EZEX-08W'), 'lsblk').status === 0, 'the same replacement drive was refused');
  const other = runCheck(linCheck, lsblkSays('1000204886016', 'WD-OTHER', 'WDC WD10EZEX-08W'), 'lsblk');
  must(other.status === 1 && /Nothing was written/.test(other.stdout), `a different drive of the same model and size (replugged under the same name) was not refused: ${other.stdout}`);
  must(runCheck(targetCheck('linux', '/dev/sdc', { size: 64e9, model: 'Drive', serial: '' }), lsblkSays('64000000000', '', ''), 'lsblk').status === 0, 'a drive with no model or serial to read was refused although its size matches');
  must(runCheck(targetCheck('linux', '/dev/sdc', { size: 64e9, model: 'Drive', serial: '' }), lsblkSays('32000000000', '', ''), 'lsblk').status === 1, 'a drive of another size was not refused');
  const macCheck = targetCheck('darwin', '/dev/rdisk4', { size: 500107862016, model: 'Samsung SSD 860 EVO', serial: '' });
  must(shOk(macCheck).status === 0 && /diskutil info disk4/.test(macCheck), 'Mac check');
  const diskutilSays = (size: number, media: string, mount = '') => `printf '   Device Identifier:         disk4\\n   Device / Media Name:       ${media}\\n   Disk Size:                 500.1 GB (${size} Bytes) (exactly 976773168 512-Byte-Units)\\n${mount}'`;
  must(runCheck(macCheck, diskutilSays(500107862016, 'Samsung SSD 860 EVO'), 'diskutil').status === 0, 'the same Mac drive was refused');
  must(runCheck(macCheck, diskutilSays(500107862016, 'Crucial MX500'), 'diskutil').status === 1, 'a different Mac drive of the same size was not refused');
  must(runCheck(macCheck, diskutilSays(500107862016, 'Samsung SSD 860 EVO', '   Mount Point:               /\\n'), 'diskutil').status === 1, 'the Mac system drive was not refused');
  const imaging = fs.readFileSync(path.join(path.dirname(path.dirname(__dirname)), 'src', 'main', 'imaging.ts'), 'utf8');
  must(/expect: toDrive \? \{ size: p\.target!\.size, model: p\.target!\.name, serial: p\.target!\.serial \}/.test(imaging) && /ctx\.keepPaths\(\)/.test(imaging) && /\/run\/mendkit-stick/.test(imaging) && /holdsPeoplesData\(target!\)/.test(imaging), 'imaging must check the replacement drive again in the script and refuse the drive MendKit runs from or one holding people\'s data');
  // The guards.
  const base = { sourceDisk: '/dev/sdb', destDisk: '/dev/sdc', systemDisk: '/dev/sda', sourceSize: 500e9, destFree: 600e9, toDrive: false, source: '/dev/sdb', resuming: false };
  must(!imagingProblems(base).length, 'a good imaging plan was refused');
  must(/image would be saved on the drive being copied/.test(imagingProblems({ ...base, destDisk: '/dev/sdb' }).join(' ')), 'an image on the failing drive itself was not refused');
  must(/same drive/.test(imagingProblems({ ...base, destDisk: '/dev/sdb', toDrive: true, destSize: 1e12 }).join(' ')), 'copying a drive onto itself was not refused');
  must(/running from|never writes over/.test(imagingProblems({ ...base, destDisk: '/dev/sda', toDrive: true, destSize: 1e12 }).join(' ')), 'the system drive was accepted as the replacement');
  must(/smaller/.test(imagingProblems({ ...base, toDrive: true, destSize: 250e9 }).join(' ')), 'a smaller replacement drive was accepted');
  must(/needs 500 GB/.test(imagingProblems({ ...base, destFree: 100e9 }).join(' ')), 'too little room was not refused');
  must(/different drive/.test(imagingProblems({ ...base, resuming: true, mapCommandLine: 'ddrescue -n /dev/sdx a b' }).join(' ')), 'a map of another drive was accepted');
  const names = imageNames('WDC WD5000/LPVX', 'WX1 2', '/m', 'posix');
  must(names.image === '/m/WDC-WD5000-LPVX-WX1-2.img' && names.map === '/m/WDC-WD5000-LPVX-WX1-2.ddrescue-map', `image names: ${JSON.stringify(names)}`);
  fs.writeFileSync(path.join(tmp, 'x'), '');
  console.log('ddrescue: map files (new and old), readout, arguments, Cancel, and the same-drive, system-drive and size refusals OK');
}

function testRecover(root: string): void {
  const log = parsePhotorecLog(fs.readFileSync(path.join(root, 'test', 'fixtures', 'drives', 'photorec.log'), 'utf8'));
  must(log.total === 2 && log.byType.jpg === 2 && log.normalExit && !log.errors.length && log.unknownSectors === 65448, `PhotoRec log read wrongly: ${JSON.stringify(log)}`);
  const failedLog = 'Thu Dec 10 22:22:49 2026\nCommand line: PhotoRec ...\nCannot create file /x/recup_dir.1/f0000164.jpg: No such file or directory\nPhotoRec has been stopped\nPass 1 +0 file\njpg: 0/2 recovered\nTotal: 0 files found\n\nPhotoRec exited normally.\n';
  const fl = parsePhotorecLog(failedLog);
  must(fl.total === 0 && fl.errors.length === 1, 'PhotoRec write error not found in its log');
  const two = parsePhotorecLog(`${failedLog}\nFri Dec 11 08:00:00 2026\nCommand line: PhotoRec ...\nTotal: 5 files found\n`);
  must(two.total === 5 && !two.errors.length, 'only the last run of an appended log must count');
  const rep = parsePhotorecReport(fs.readFileSync(path.join(root, 'test', 'fixtures', 'drives', 'report.xml'), 'utf8'));
  must(rep.length === 2 && rep[0].name === 'f0000164.jpg' && rep[0].size === 20707, `PhotoRec report read wrongly: ${JSON.stringify(rep)}`);
  // Windows File Recovery.
  must(winfrMode('NTFS', false) === 'regular' && winfrMode('NTFS', true) === 'extensive' && winfrMode('exFAT', false) === 'extensive' && winfrMode('FAT32', false) === 'extensive', 'winfr mode chosen wrongly');
  const a = winfrArgs('e', 'F:\\Recovered files', 'regular', ['photos']);
  must(a[0] === 'E:' && a[1] === 'F:\\Recovered files' && a[2] === '/regular' && a.includes('/n') && a.includes('*.jpg') && a[a.length - 1] === '/a', `winfr args: ${a.join(' ')}`);
  throws(() => winfrArgs('E', 'e:\\out', 'extensive', ['photos']), /different drive/, 'winfr into the same drive');
  must(!winfrFilters(['everything']).length, 'everything must not filter');
  const ws = winfrStep('C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps\\winfr.exe', 'E', 'F:\\Rec', 'extensive', ['documents'], 'CARD');
  must(ws.literalArgs && ws.admin && ws.friendly!.notes!.some((n) => /files found/.test(n.pattern)), 'winfr step');
  // The results never go to the drive being searched.
  must(sameDrive('1', '1') && !sameDrive('1', '2') && sameDrive('/dev/rdisk4', 'disk4') && sameDrive('/dev/sdb', '/dev/sdb') && !sameDrive('', ''), 'same physical drive not recognised');
  must(linuxParentDisk('/dev/sdb1') === '/dev/sdb' && linuxParentDisk('/dev/nvme0n1p2') === '/dev/nvme0n1' && linuxParentDisk('/dev/mmcblk0p1') === '/dev/mmcblk0' && linuxParentDisk('/dev/sdc') === '/dev/sdc', 'partition to disk');
  const warn = sourceWriteWarnings({ platform: 'win32', sourceIsSystem: true, toolInstalled: false, appOnSource: true });
  must(warn.length === 3 && /Installing the recovery tool writes to this drive/.test(warn.join(' ')), `warnings about writing to the source: ${warn.join(' | ')}`);
  must(!sourceWriteWarnings({ platform: 'linux', sourceIsSystem: false, toolInstalled: true, appOnSource: false }).length, 'a USB card warned about writing to itself');
  const sum = recoverSummary({ tool: 'photorec', sorted: { Photos: 1200, Documents: 34 }, total: 1234, folder: '/media/usb/Recovered files', source: 'CARD' });
  must(/1,234 files recovered from CARD \(Photos 1,200, Documents 34\)/.test(sum) && /names and folders are usually lost/.test(sum), `summary: ${sum}`);
  must(/keep their names/.test(recoverSummary({ tool: 'winfr', mode: 'regular', sorted: { Photos: 3 }, total: 3, folder: 'F:\\R', source: 'C:' })), 'winfr regular mode keeps names');
  must(/No deleted files/.test(recoverSummary({ tool: 'photorec', sorted: {}, total: 0, folder: 'x', source: 'CARD' })), 'nothing found summary');
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-kinds-'));
  fs.mkdirSync(path.join(d, 'Users', 'Ann'), { recursive: true });
  for (const f of ['a.JPG', 'b.docx', 'c.xyz', 'winfr.log']) fs.writeFileSync(path.join(d, 'Users', 'Ann', f), 'x');
  const k = countByKind(d);
  must(k.Photos === 1 && k.Documents === 1 && k.Other === 1 && !('undefined' in k), `counting kept folders: ${JSON.stringify(k)}`);
  fs.rmSync(d, { recursive: true, force: true });
  must(REPORT_STEPS.test('recover-sort') && REPORT_STEPS.test('ddrescue-readout') && REPORT_STEPS.test('ssd-check-3') && !REPORT_STEPS.test('recover-scan'), 'report steps');
  console.log('recover: PhotoRec log and report, Windows File Recovery arguments and mode, same-drive refusal, warnings and the report summary OK');
}

const disk = (o: Partial<DiskFacts>): DiskFacts => ({ id: '0', name: 'Drive', serial: '', size: 500e9, bus: 'SATA', media: 'HDD', removable: false, system: false, style: 'GPT', parts: [], health: null, ...o });

function testSsd(): void {
  const parts = [{ number: 1, offset: 1048576, size: 100 * 1048576, type: 'EFI', fs: 'FAT32', label: '', mount: '', used: null, bitlocker: '' as const }, { number: 2, offset: 101 * 1048576, size: 16 * 1048576, type: 'Reserved', fs: '', label: '', mount: '', used: null, bitlocker: '' as const }, { number: 3, offset: 117 * 1048576, size: 400e9, type: 'Basic data', fs: 'NTFS', label: '', mount: 'C:', used: 120e9, bitlocker: '' as const }, { number: 4, offset: 117 * 1048576 + 400e9, size: 750 * 1048576, type: 'Recovery', fs: 'NTFS', label: '', mount: '', used: null, bitlocker: '' as const }];
  const src = disk({ id: '0', name: 'WDC WD5000', serial: 'WX1', system: true, parts });
  const end = layoutEnd(src);
  must(end > 400e9 && usedBytes(src) > 120e9, 'layout end and used bytes');
  const big = disk({ id: '1', name: 'Samsung 870 EVO', serial: 'S5', size: 1000e9, media: 'SSD', bus: 'USB', removable: true });
  const p = planUpgrade(src, big);
  must(p.method === 'clone' && p.steps.some((s) => s.includes('serial S5')) && p.steps.some((s) => s.includes('Extend')), `clone plan: ${JSON.stringify(p)}`);
  const small = disk({ id: '1', name: 'SSD 256', size: 256e9, media: 'SSD' });
  must(planUpgrade(src, small).method === 'fresh' && /partitions end at/.test(planUpgrade(src, small).checks.map((c) => c.text).join(' ')), 'a smaller SSD that holds the files must mean a fresh install');
  must(planUpgrade(src, disk({ id: '1', size: 120e9, media: 'SSD' })).method === 'stop', 'an SSD too small for the files was not refused');
  must(planUpgrade({ ...src, health: { id: '0', name: 'WD', serial: '', failing: true, warning: false, reasons: ['24 sectors could not be read.'], source: 'smartctl' } }, big).method === 'fresh', 'a failing source must not be cloned');
  must(planUpgrade(src, big, { messy: true }).method === 'fresh', 'a messy install must mean a fresh one');
  must(planUpgrade(src, { ...big, id: '0' }).method === 'stop' && planUpgrade(src, { ...big, system: true }).method === 'stop', 'the source or the system drive was accepted as the target');
  must(planUpgrade(src, null).method === 'stop', 'no target');
  const bl = { ...src, parts: parts.map((x) => (x.mount === 'C:' ? { ...x, bitlocker: 'on' as const } : x)) };
  must(planUpgrade(bl, big).method === 'clone' && planUpgrade(bl, big).checks.some((c) => c.level === 'attention' && /BitLocker is on/.test(c.text)) && planUpgrade(bl, big).steps[0].includes('pause'), 'BitLocker on must ask to pause before cloning');
  const locked = { ...src, parts: parts.map((x) => (x.mount === 'C:' ? { ...x, bitlocker: 'locked' as const } : x)) };
  must(planUpgrade(locked, big).method === 'stop', 'a locked BitLocker drive must stop the plan');
  // After the move.
  must(trimOn('NTFS DisableDeleteNotify = 0  (Allows TRIM operations to be sent to the storage device)\nReFS DisableDeleteNotify = 0') === true && trimOn('DisableDeleteNotify = 1') === false && trimOn('discard:4096 fstrim:enabled') === true && trimOn('') === null, 'TRIM state read wrongly');
  must(winreEnabled('Windows Recovery Environment (Windows RE) and system reset configuration\n    Windows RE status:         Enabled\n') === true && winreEnabled('    Windows RE status:         Disabled') === false, 'reagentc read wrongly');
  must(alignment([1048576, 105906176]) === 'ideal' && alignment([32256]) === 'misaligned' && alignment([1048576 + 4096]) === 'ok' && alignment([]) === 'unknown', 'alignment');
  const after = afterChecks({ platform: 'win32', systemDisk: { id: '1', name: 'Samsung 870 EVO', serial: 'S5', size: 1000e9, media: 'SSD' }, planned: { name: 'Samsung 870 EVO', serial: 'S5', size: 1000e9 }, trimText: 'NTFS DisableDeleteNotify = 1', offsets: [1048576, 105906176], reagentc: 'Windows RE status:         Disabled', bitlocker: 'suspended', bitlockerBefore: 'on', unallocated: 500e9 });
  must(after[0].level !== 'good' && after.some((c) => /started from the new drive/.test(c.text)) && after.some((c) => /TRIM is off/.test(c.text)) && after.some((c) => /recovery environment is off/.test(c.text)) && after.some((c) => /still paused/.test(c.text)) && after.some((c) => /500 GB at the end/.test(c.text)), `after checks: ${JSON.stringify(after)}`);
  must(afterChecks({ platform: 'win32', systemDisk: { id: '0', name: 'WDC WD5000', serial: 'WX1', size: 500e9, media: 'HDD' }, planned: { name: 'Samsung 870 EVO', serial: 'S5', size: 1000e9 }, trimText: '', offsets: [] }).some((c) => c.level === 'problem' && /not the new drive/.test(c.text)), 'starting from the old drive was not caught');
  console.log('SSD upgrade: clone or fresh install decided from health, sizes, layout and BitLocker; refusals; TRIM, alignment, recovery and BitLocker checks OK');
}

function testDisks(): void {
  const win = windowsDisks(JSON.stringify([{ number: 0, name: 'Samsung SSD', serial: 'S1 ', size: 512e9, bus: 'NVMe', style: 'GPT', system: true, boot: true, media: 'SSD', health: 'Healthy', parts: [{ number: 1, offset: 1048576, size: 104857600, gptType: '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}' }, { number: 3, offset: 122683392, size: 500e9, gptType: '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}', letter: 'C', fs: 'NTFS', volSize: 500e9, remaining: 380e9, bitlocker: { volumeStatus: 'FullyEncrypted', protection: 'Off', lock: 'Unlocked' } }] }, { number: 2, name: 'SanDisk Cruzer', serial: '', size: 32e9, bus: 'USB', style: 'MBR', parts: [] }]));
  must(win.length === 2 && win[0].system && win[0].parts[0].type === 'EFI' && win[0].parts[1].mount === 'C:' && win[0].parts[1].used === 120e9 && win[0].parts[1].bitlocker === 'suspended' && win[1].removable && win[0].serial === 'S1', `Windows disks: ${JSON.stringify(win)}`);
  const lin = linuxDisks(JSON.stringify({ blockdevices: [{ name: 'sda', path: '/dev/sda', size: 500e9, type: 'disk', model: 'WDC ', serial: 'W1', tran: 'sata', rm: false, rota: true, pttype: 'gpt', children: [{ name: 'sda1', path: '/dev/sda1', size: 536870912, type: 'part', fstype: 'vfat', mountpoint: '/boot/efi', start: 2048, parttypename: 'EFI System' }, { name: 'sda2', path: '/dev/sda2', size: 499e9, type: 'part', fstype: 'crypto_LUKS', start: 1050624, children: [{ name: 'luks', path: '/dev/mapper/luks', type: 'crypt', fstype: 'ext4', mountpoint: '/', fsused: 80e9 }] }] }, { name: 'sdb', path: '/dev/sdb', size: 64e9, type: 'disk', model: 'Ultra', tran: 'usb', rm: '1', rota: '0', children: [{ name: 'sdb1', path: '/dev/sdb1', size: 64e9, type: 'part', fstype: 'BitLocker' }] }, { name: 'loop0', path: '/dev/loop0', type: 'disk', size: 1 }] }));
  must(lin.length === 2 && lin[0].system && lin[0].media === 'HDD' && lin[0].parts[0].offset === 2048 * 512 && lin[0].parts[1].used === 80e9 && lin[0].parts[1].mount === '/' && lin[1].removable && !lin[1].system && lin[1].media === 'SSD' && lin[1].parts[0].bitlocker === 'locked', `Linux disks: ${JSON.stringify(lin)}`);
  const mac = macDisks(JSON.stringify({ AllDisksAndPartitions: [{ DeviceIdentifier: 'disk0', Size: 500e9, Content: 'GUID_partition_scheme', Partitions: [{ DeviceIdentifier: 'disk0s1', Size: 314572800, Content: 'EFI' }], info: { Internal: true, SolidState: true, MediaName: 'APPLE SSD' } }, { DeviceIdentifier: 'disk4', Size: 64e9, Content: 'FDisk_partition_scheme', info: { Internal: false, SolidState: false, BusProtocol: 'USB' } }] }), [], 'disk0');
  must(mac.length === 2 && mac[0].system && mac[0].media === 'SSD' && mac[1].removable && mac[1].style === 'MBR', `Mac disks: ${JSON.stringify(mac)}`);
  // Fingerprints: a drive that moved to another number, or another drive given this number, no longer matches.
  const a = disk({ id: '2', name: 'SanDisk Cruzer', serial: 'A1', size: 32e9, bus: 'USB' });
  must(diskFingerprint(a) === diskFingerprint({ ...a, parts: [] }) && diskFingerprint(a) !== diskFingerprint({ ...a, serial: 'B2' }) && diskFingerprint(a) !== diskFingerprint({ ...a, size: 64e9 }) && diskFingerprint(a) !== diskFingerprint({ ...a, id: '3' }), 'drive fingerprints do not tell drives apart');
  must(sameShownDrive({ id: '2', name: 'x', size: 1, detail: 'd' }, { id: '2', name: 'x', size: 1, detail: 'd' }) && !sameShownDrive({ id: '2', name: 'x', size: 1, detail: 'd' }, { id: '2', name: 'y', size: 1, detail: 'd' }), 'secure erase fingerprint check');
  console.log('disks: Windows, Linux and macOS inventories, partitions, BitLocker and fingerprints OK');
}

const BASE: UnattendOptions = { account: { kind: 'local', name: 'Ann', changeAtFirstSignIn: true }, skipPrivacy: true, uiLanguage: 'en-US', locale: 'en-US', keyboard: '0409:00000409', timeZone: 'Pacific Standard Time', noBloat: true, win11Bypass: false, edition: '', computerName: '' };

function testUnattend(tmp: string): void {
  // Every option, alone and together, gives a file that passes the check against Windows Setup's elements.
  const variants: [string, UnattendOptions][] = [
    ['defaults', BASE],
    ['local account with a password', { ...BASE, account: { kind: 'local', name: 'Ann Lee', password: 'Pa$$ <&> "word"' } }],
    ['Microsoft account', { ...BASE, account: { kind: 'microsoft' } }],
    ['privacy questions left', { ...BASE, skipPrivacy: false }],
    ['UK region and keyboard', { ...BASE, locale: 'en-GB', keyboard: '0809:00000809', timeZone: 'GMT Standard Time' }],
    ['French Canadian', { ...BASE, uiLanguage: 'fr-CA', locale: 'fr-CA', keyboard: '0c0c:00001009', timeZone: 'Eastern Standard Time' }],
    ['bloat left', { ...BASE, noBloat: false }],
    ['Windows 11 bypass', { ...BASE, win11Bypass: true }],
    ['Home edition', { ...BASE, edition: 'home' }],
    ['Pro edition and a name', { ...BASE, edition: 'pro', computerName: 'SHOP-PC-01' }],
    ['setup profile', { ...BASE, setupKit: 'kit-2026-12-10-abc123' }],
    ['ARM', { ...BASE, arch: 'arm64' }],
    ['everything', { ...BASE, account: { kind: 'local', name: 'Bob', password: 'x' }, win11Bypass: true, edition: 'pro', computerName: 'BOB', setupKit: 'kit-1', noBloat: true, skipPrivacy: true }],
  ];
  const xmllint = spawnSync('xmllint', ['--version']).status === 0;
  for (const [name, o] of variants) {
    const xml = buildUnattend(o);
    const bad = validateUnattend(xml);
    must(!bad.length, `answer file "${name}" failed its check: ${bad.join('; ')}`);
    parseXml(xml);
    if (xmllint) {
      const f = path.join(tmp, 'a.xml');
      fs.writeFileSync(f, xml);
      const r = spawnSync('xmllint', ['--noout', f], { encoding: 'utf8' });
      must(r.status === 0, `answer file "${name}" is not well-formed for xmllint: ${r.stderr}`);
    }
    // Never a disk choice, never a command that formats, deletes or partitions.
    must(!/DiskConfiguration|WillWipeDisk|InstallTo/.test(xml), `answer file "${name}" chooses a disk`);
    for (const c of unattendCommands(xml)) for (const d of DANGEROUS) must(!d.pattern.test(c.command), `answer file "${name}" runs ${d.id} text: ${c.command}`);
    for (const c of unattendCommands(xml)) must(c.command.length <= (c.pass === 'specialize' ? 259 : 1024), `a command is longer than Windows allows: ${c.command}`);
  }
  // What each option puts in the file.
  const local = buildUnattend(BASE);
  must(/<HideOnlineAccountScreens>true/.test(local) && /<LocalAccount wcm:action="add">[\s\S]*<Name>Ann<\/Name>/.test(local) && /<Group>Administrators<\/Group>/.test(local) && /logonpasswordchg:yes/.test(local) && /<LogonCount>1<\/LogonCount>/.test(local), 'local account with the password chosen at first sign-in');
  const pw = buildUnattend({ ...BASE, account: { kind: 'local', name: 'Ann', password: 'Secret123' } });
  must(!pw.includes('Secret123') && pw.includes(encodePassword('Secret123')) && /<PlainText>false/.test(pw) && !/logonpasswordchg/.test(pw), 'a typed password must be encoded, not plain');
  must(Buffer.from(encodePassword('ab'), 'base64').toString('utf16le') === 'abPassword', 'password encoding is not Windows Setup\'s');
  must(!redactUnattend(pw).includes(encodePassword('Secret123')) && /\(hidden\)/.test(redactUnattend(pw)), 'the preview shows the password');
  const msa = buildUnattend({ ...BASE, account: { kind: 'microsoft' } });
  must(!/LocalAccount|AutoLogon|HideOnlineAccountScreens/.test(msa), 'a Microsoft account setup must not create a local account or hide the sign-in');
  must(/<ProtectYourPC>3/.test(local) && /<HideEULAPage>true/.test(local) && !/ProtectYourPC|HideEULAPage/.test(buildUnattend({ ...BASE, skipPrivacy: false })), 'privacy questions');
  const uk = buildUnattend({ ...BASE, locale: 'en-GB', keyboard: '0809:00000809', timeZone: 'GMT Standard Time' });
  must((uk.match(/<UserLocale>en-GB</g) ?? []).length === 2 && (uk.match(/<InputLocale>0809:00000809</g) ?? []).length === 2 && /<TimeZone>GMT Standard Time</.test(uk) && (uk.match(/<UILanguage>en-US</g) ?? []).length === 3, 'region, keyboard and time zone (and Setup in the ISO language)');
  must(/DisableWindowsConsumerFeatures/.test(local) && /reg\.exe load/.test(local) && /reg\.exe unload/.test(local) && /SilentInstalledAppsEnabled \/t REG_DWORD \/d 0/.test(local) && !/ContentDeliveryManager/.test(buildUnattend({ ...BASE, noBloat: false })), 'no consumer bloat');
  // The Windows 11 bypass: the hardware checks in Setup's own pass, later upgrades allowed; nothing of it when off.
  const by = buildUnattend({ ...BASE, win11Bypass: true });
  const pe = by.slice(by.indexOf('<settings pass="windowsPE">'), by.indexOf('</settings>'));
  for (const c of WIN11_BYPASS_PE) must(pe.includes(c.replace(/"/g, '&quot;')), `Windows 11 bypass misses: ${c}`);
  must(/LabConfig[\s\S]*BypassTPMCheck[\s\S]*BypassSecureBootCheck[\s\S]*BypassRAMCheck[\s\S]*BypassCPUCheck/.test(pe) && /AllowUpgradesWithUnsupportedTPMOrCPU/.test(by) && !/LabConfig|AllowUpgradesWithUnsupported/.test(local), 'Windows 11 bypass');
  must(/<Key>VK7JG-NPHTM-C97JM-9MPGT-3V66T<\/Key>/.test(buildUnattend({ ...BASE, edition: 'pro' })) && !/<ProductKey>/.test(local), 'edition key');
  const kit = buildUnattend({ ...BASE, setupKit: 'kit-1' });
  must(/MendKit-Setup\\kit-1\\kit\.txt/.test(kit) && /first-logon\.cmd/.test(kit) && /robocopy/.test(kit), 'setup profile at first sign-in');
  // The check catches what Windows Setup would not accept.
  const bads: [string, string, RegExp][] = [
    ['not XML', '<unattend><settings>', /Not valid XML/],
    ['unknown setting', local.replace('<HideEULAPage>', '<HideEulaPage>').replace('</HideEULAPage>', '</HideEulaPage>'), /HideEulaPage is not a setting/],
    ['a list item without wcm:action', local.replace('<LocalAccount wcm:action="add">', '<LocalAccount>'), /needs wcm:action/],
    ['orders with a gap', by.replace('<Order>2</Order>', '<Order>7</Order>'), /Order values must be 1, 2, 3/],
    ['a setting in the wrong pass', local.replace('<settings pass="oobeSystem">', '<settings pass="specialize2">'), /Unknown pass/],
    ['a wiped disk', local.replace('<UserData>', '<DiskConfiguration><WillShowUI>Never</WillShowUI></DiskConfiguration><UserData>'), /never choose or wipe a disk|DiskConfiguration is not a setting/],
    ['a bad boolean', local.replace('<HideEULAPage>true', '<HideEULAPage>yes'), /true or false/],
    ['a long name', buildUnattend({ ...BASE, computerName: 'ABC' }).replace('<ComputerName>ABC', '<ComputerName>ABCDEFGHIJKLMNOP'), /most allowed is 15/],
    ['the wrong token', local.replace(/publicKeyToken="31bf3856ad364e35"/, 'publicKeyToken="0000"'), /wrong publicKeyToken/],
    ['a Ventoy variable', local.replace('Ann', () => 'An$$n'), /Ventoy/],
  ];
  for (const [name, xml, re] of bads) must(validateUnattend(xml).some((p) => re.test(p)), `the answer file check missed: ${name} (${validateUnattend(xml).join('; ')})`);
  // Choices that cannot work are refused in plain words.
  must(optionProblems({ ...BASE, account: { kind: 'local', name: 'Administrator' } }).length && optionProblems({ ...BASE, account: { kind: 'local', name: 'a/b' } }).length && optionProblems({ ...BASE, computerName: '1234' }).length && optionProblems({ ...BASE, timeZone: 'Mars' }).length, 'bad choices accepted');
  throws(() => buildUnattend({ ...BASE, account: { kind: 'local', name: '' } }), /1 to 20 characters/, 'an empty account name');
  console.log(`answer files: ${variants.length} option sets pass the check against Windows Setup's elements${xmllint ? ' and xmllint' : ''}; Windows 11 bypass, passwords encoded and hidden, no disk choices, ${bads.length} bad files caught OK`);
}

function testInstallUsb(tmp: string): void {
  // install.wim over 4 GB: split for FAT32; under it: copied as it is; an install.esd over 4 GB: refused.
  const files = (wim: number, extra: { path: string; size: number }[] = []) => [{ path: 'setup.exe', size: 100000 }, { path: 'sources/boot.wim', size: 700e6 }, { path: 'sources/install.wim', size: wim }, { path: 'efi/boot/bootx64.efi', size: 2e6 }, { path: 'boot/bootsect.exe', size: 100000 }, ...extra];
  const big = checkIso(files(5.6e9));
  must(big.ok && big.split && big.arch === 'amd64' && big.bootsect && big.copyBytes < 1e9, `install.wim over 4 GB: ${JSON.stringify(big)}`);
  const small = checkIso(files(3.9e9));
  must(small.ok && !small.split, 'an install.wim under 4 GB must not be split');
  must(checkIso(files(FAT32_MAX_FILE)).split === false && checkIso(files(FAT32_MAX_FILE + 1)).split === true, 'the 4 GB limit is off by one');
  const esd = checkIso([{ path: 'setup.exe', size: 1 }, { path: 'sources/boot.wim', size: 1 }, { path: 'sources/install.esd', size: 4.5e9 }, { path: 'efi/boot/bootx64.efi', size: 1 }]);
  must(!esd.ok && /cannot be split/.test(esd.problems.join(' ')), 'an install.esd over 4 GB must be refused for FAT32');
  must(!checkIso([{ path: 'README.TXT', size: 10 }]).ok, 'a non-Windows ISO accepted');
  must(checkIso([{ path: 'setup.exe', size: 1 }, { path: 'sources/boot.wim', size: 1 }, { path: 'sources/install.wim', size: 1 }, { path: 'efi/boot/bootaa64.efi', size: 1 }]).arch === 'arm64', 'ARM ISO');
  must(isoLanguage('[EditionID]\n[Available UI Languages]\nen-us = 3\n[Fallback Languages]\n') === 'en-US' && isoLanguage('[Available UI Languages]\r\nfr-ca = 3\r\n') === 'fr-CA', 'ISO language');
  const w = { disk: '3', expect: { size: 32010928128, model: "SanDisk Cruzer's", serial: '4C53' }, iso: 'C:\\Users\\Tech\\Downloads\\Win11_24H2_English_x64.iso', staging: 'C:\\MK\\staging', label: 'WININSTALL', uiLanguage: 'en-US' };
  const ps = windowsWriteScript(w);
  must(ps.indexOf('Get-Disk -Number 3') < ps.indexOf('Clear-Disk') && /\$d\.IsBoot -or \$d\.IsSystem/.test(ps) && /-ne 32010928128/.test(ps) && /'SanDisk Cruzer''s'/.test(ps) && /'4C53'/.test(ps) && /'USB','SD','MMC'/.test(ps), 'the Windows script must check the stick (number, size, model, serial, bus, not system) before clearing it');
  must(ps.indexOf("lang.ini") < ps.indexOf('Clear-Disk') && ps.indexOf('install.esd') < ps.indexOf('Clear-Disk'), 'the ISO must be checked before the stick is erased');
  must(/-gt 4294967295\)/.test(ps) && /\/Split-Image/.test(ps) && new RegExp(`/FileSize:${SPLIT_MB}`).test(ps) && /\/XF install\.wim/.test(ps) && /-FileSystem FAT32/.test(ps) && /-PartitionStyle MBR/.test(ps) && /bootsect\.exe/.test(ps), 'the Windows script must split install.wim over 4 GB with DISM onto FAT32');
  must(/-Size 32010928128|-Size 34359738368/.test(ps) || /-Size \d+ -IsActive/.test(ps), 'partition size');
  throws(() => windowsWriteScript({ ...w, disk: '3; Clear-Disk 0' }), /Bad disk/, 'a disk number that is not a number');
  const ln = linuxWriteScript({ ...w, disk: '/dev/sdc', iso: "/home/tech/Downloads/Win 11's.iso", staging: '/home/tech/.config/MendKit/winusb/staging/kit-1' });
  must(shOk(ln).status === 0, `Linux write script is not valid sh: ${shOk(ln).stderr}`);
  must(ln.indexOf('/sys/block/sdc/size') < ln.indexOf('wipefs') && ln.indexOf('lang.ini') < ln.indexOf('wipefs') && /4294967295/.test(ln) && /wimlib-imagex' split/.test(ln) && /mkfs\.vfat -F 32/.test(ln) && /'\/dev\/sdc1'/.test(ln), 'the Linux script must check the stick and the ISO before erasing, and split with wimlib');
  must(/case "\$m" in \/\|\/boot/.test(ln), 'the Linux script must refuse a drive holding the running system');
  // Review: checked again just before erasing (after the ISO was opened, which takes a while), with the serial and
  // the connection too, on all three systems: drive names and numbers move when sticks are replugged.
  const lnErase = ln.indexOf('wipefs -a');
  must((ln.match(/^check$/gm) ?? []).length === 2 && ln.lastIndexOf('\ncheck\n', lnErase) > ln.indexOf('lang.ini') && /\[ "\$serial" = '4C53' \]/.test(ln) && /lsblk -dno TRAN '\/dev\/sdc'/.test(ln), 'the Linux script must check the stick (with its serial and USB connection) again just before erasing');
  must(!/lsblk -dno TRAN/.test(linuxWriteScript({ ...w, disk: '/dev/loop7', testBus: 'loop' })), 'test bus on Linux');
  const psErase = ps.indexOf('Clear-Disk -Number');
  must((ps.match(/\$d = Test-Stick/g) ?? []).length === 2 && ps.lastIndexOf('$d = Test-Stick', psErase) > ps.indexOf('lang.ini'), 'the Windows script must check the stick again just before Clear-Disk');
  // Behaviour of the copy part with this system's sh: folders and files copied, install.wim left for the split.
  const sim = path.join(tmp, 'copysim');
  fs.mkdirSync(path.join(sim, 'iso', 'sources', 'sub dir'), { recursive: true });
  fs.mkdirSync(path.join(sim, 'usb'), { recursive: true });
  fs.mkdirSync(path.join(sim, 'staging'), { recursive: true });
  fs.writeFileSync(path.join(sim, 'iso', 'setup.exe'), 'x');
  fs.writeFileSync(path.join(sim, 'iso', 'sources', 'install.wim'), 'big');
  fs.writeFileSync(path.join(sim, 'iso', 'sources', 'sub dir', 'a b.txt'), 'y');
  fs.writeFileSync(path.join(sim, 'staging', 'autounattend.xml'), '<x/>');
  const copyPart = ln.slice(ln.indexOf('echo "STEP 4'), ln.indexOf('if [ "$split" = 1 ]; then\n  echo "STEP 5'));
  const r = spawnSync('sh', ['-c', `fail() { echo "$1"; exit 1; }\nmi='${sim}/iso'; mu='${sim}/usb'; split=1\n${copyPart}`], { encoding: 'utf8' });
  must(r.status === 0 && fs.existsSync(path.join(sim, 'usb', 'setup.exe')) && fs.existsSync(path.join(sim, 'usb', 'sources', 'sub dir', 'a b.txt')) && !fs.existsSync(path.join(sim, 'usb', 'sources', 'install.wim')), `the Linux copy part does not copy as it should: ${r.stdout}${r.stderr}`);
  throws(() => linuxWriteScript({ ...w, disk: '/dev/sdc; rm -rf /' }), /Bad device/, 'a bad device name');
  must(/\/dev\/nvme0n1p1/.test(linuxWriteScript({ ...w, disk: '/dev/nvme0n1', staging: '/s' })), 'partition naming for nvme and loop devices');
  const mac = macWriteScript({ ...w, disk: 'disk4', iso: '/Users/tech/Downloads/Win11.iso', staging: '/tmp/s' }, '/opt/homebrew/bin/wimlib-imagex');
  must(shOk(mac).status === 0 && mac.indexOf('(32010928128 Bytes)') < mac.indexOf('eraseDisk') && /Device Location: \+External/.test(mac) && /eraseDisk 'MS-DOS FAT32' 'WININSTALL' MBR disk4/.test(mac), `Mac write script: ${shOk(mac).stderr}`);
  must((mac.match(/^check$/gm) ?? []).length === 2 && mac.lastIndexOf('\ncheck\n', mac.indexOf('diskutil eraseDisk')) > mac.indexOf('lang.ini') && mac.includes("Media Name: *//p' | sed 's/ *$//')\" = 'SanDisk Cruzer'\\''s' ]"), `the Mac script must check the stick (with its name) again just before erasing: ${mac.slice(0, 900)}`);
  must(!/Device Location/.test(macWriteScript({ ...w, disk: 'disk4', staging: '/s', testBus: 'image' })), 'test bus');
  must(writeProgress('STEP 4: copying') === 0.5 && writeProgress('nothing') === null, 'progress');
  // Drivers: only storage and network controllers.
  must(infClass('[Version]\nSignature="$WINDOWS NT$"\nClass=SCSIAdapter\nClassGuid={4d36e97b}\n') === 'SCSIAdapter' && infClass('[Version]\r\n Class = "Net"\r\n') === 'Net', 'INF class');
  const picked = pickSetupDrivers([{ folder: 'iaStorVD.inf_amd64', text: '[Version]\nClass=SCSIAdapter' }, { folder: 'e1d.inf_amd64', text: '[Version]\nClass=Net' }, { folder: 'nvlddmkm.inf_amd64', text: '[Version]\nClass=Display' }, { folder: 'storahci.inf', text: '[Version]\nClass=HDC' }]);
  must(picked.map((p) => p.folder).join() === 'iaStorVD.inf_amd64,e1d.inf_amd64,storahci.inf', `drivers picked: ${JSON.stringify(picked)}`);
  // What goes on the stick.
  const ex = stickExtras({ answerFile: '<x/>', ventoy: false, drivers: [{ folder: '/b/iaStorVD.inf_amd64' }], kit: { id: 'kit-1', exe: '/c/MendKit.exe', profile: '{}', profileName: 'Shop standard', shop: 'Hadlock' } });
  const paths = ex.map((e) => e.path);
  must(paths.includes('autounattend.xml') && paths.includes('$WinPEDriver$/01-iaStorVD.inf_amd64') && paths.includes('MendKit-Setup/kit-1/kit.txt') && paths.includes('MendKit-Setup/kit-1/MendKit.exe') && paths.includes('MendKit-Setup/kit-1/setup/profile.json') && paths.includes('MendKit-Setup/kit-1/first-logon.cmd') && paths.includes('MendKit-Setup/kit-1/portable'), `stick layout: ${paths.join(', ')}`);
  const vex = stickExtras({ answerFile: '<x/>', ventoy: true, answerName: 'mendkit-kit-1.xml', drivers: [{ folder: '/b/e1d' }], kit: { id: 'kit-1', exe: '/c/M.exe', profile: '{}', profileName: 'p', shop: '' } });
  must(vex.some((e) => e.path === 'ventoy/script/mendkit-kit-1.xml') && !vex.some((e) => e.path.startsWith('$WinPEDriver$')) && vex.some((e) => e.path.startsWith('MendKit-Setup/kit-1/drivers/')), 'on a Ventoy stick, drivers stay with the kit, not in $WinPEDriver$ for every later install');
  const fl = ex.find((e) => e.path.endsWith('first-logon.cmd'))!.text!;
  must(/done\.txt/.test(fl) && /--first-logon=/.test(fl), 'first-logon.cmd runs once');
  // Ventoy settings: MendKit's entries added, the technician's kept, a broken file left alone.
  const mine = mergeVentoyJson(JSON.stringify({ control: [{ VTOY_DEFAULT_MENU_MODE: '1' }], auto_install: [{ image: '/Other.iso', template: '/x.xml' }] }), { autoInstall: [{ image: '/Win11.iso', template: '/ventoy/script/mendkit-kit-1.xml' }] });
  const j = JSON.parse(mine);
  must(j.control[0].VTOY_DEFAULT_MENU_MODE === '1' && j.auto_install.length === 2 && j.auto_install[1].template[0] === '/ventoy/script/mendkit-kit-1.xml' && j.auto_install[1].autosel === 1, `ventoy.json merge: ${mine}`);
  const again = JSON.parse(mergeVentoyJson(mine, { autoInstall: [{ image: '/Win11.iso', template: '/ventoy/script/mendkit-kit-2.xml' }] }));
  must(again.auto_install.length === 2 && again.auto_install[1].template.length === 2 && again.auto_install[1].template[0].includes('kit-2'), 'a second kit for the same ISO is added as a choice');
  throws(() => mergeVentoyJson('{ broken', {}), /not valid JSON/, 'a broken ventoy.json must be left alone');
  fs.writeFileSync(path.join(tmp, 'y'), '');
  console.log('Windows install USB: install.wim over 4 GB split (DISM, wimlib), ESD refused, ISO checked before erasing, stick re-checked (size, model, serial, bus), drivers, kit, Ventoy settings, scripts valid OK');
}

/**
 * The Rescue USB starter against a real block device, when this test runs as root on Linux with loop devices: an
 * ext4 file system whose journal needs replaying stands in for a customer's drive in a USB dock. The starter
 * looks for the stick on it and must leave it exactly as it was (a plain read-only mount would replay the journal).
 */
function launcherJournalCheck(tmp: string): void {
  if (process.platform !== 'linux' || typeof process.getuid !== 'function' || process.getuid() !== 0) return;
  const has = (c: string) => spawnSync('sh', ['-c', `command -v ${c}`]).status === 0;
  if (!['losetup', 'mkfs.ext4', 'debugfs', 'blockdev'].every(has)) return;
  const dir = path.join(tmp, 'journal');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  const img = path.join(dir, 'customer.img');
  fs.writeFileSync(img, Buffer.alloc(0));
  fs.truncateSync(img, 64 * 1024 * 1024);
  if (spawnSync('mkfs.ext4', ['-q', '-F', img]).status !== 0) return;
  spawnSync('debugfs', ['-w', '-R', 'feature needs_recovery', img]);
  const loop = spawnSync('losetup', ['-f', '--show', img], { encoding: 'utf8' }).stdout.trim();
  if (!/^\/dev\/loop\d+$/.test(loop)) return;
  try {
    const before = fs.readFileSync(img);
    // lsblk stand-in: the loop device is a partition of a USB disk, and there is no "Ventoy" label.
    fs.writeFileSync(path.join(dir, 'bin', 'lsblk'), `#!/bin/sh\ncase "$*" in\n  "-nrpo PATH,TYPE,TRAN,RM") echo "/dev/mkfake disk usb 1";;\n  "-nrpo PATH,TYPE /dev/mkfake") echo "/dev/mkfake disk"; echo "${loop} part";;\nesac\nexit 0\n`, { mode: 0o755 });
    const script = RESCUE_LAUNCHER.replace('log=/tmp/mendkit-rescue.log', `log='${dir}/log'`).replace('mnt=/run/mendkit-stick', `mnt='${dir}/mnt'`);
    const r = spawnSync('sh', ['-c', script], { encoding: 'utf8', env: { ...process.env, PATH: `${path.join(dir, 'bin')}:${process.env.PATH}` } });
    must(r.status === 1 && /not found/.test(r.stdout), `the starter run against a stand-in drive: ${r.stdout}${r.stderr}`);
    must(Buffer.compare(before, fs.readFileSync(img)) === 0, 'the Rescue USB starter wrote to a customer\'s USB drive while looking for the stick (journal replayed)');
    must(spawnSync('blockdev', ['--getro', loop], { encoding: 'utf8' }).stdout.trim() === '0', 'the starter left a drive that is not the stick read-only');
  } finally {
    spawnSync('umount', [path.join(dir, 'mnt')]);
    spawnSync('losetup', ['-d', loop]);
  }
}

function testRescue(tmp: string): void {
  // tar round trip, long paths, and the system tar reads it.
  const long = `a/${'b'.repeat(90)}/${'c'.repeat(60)}.txt`;
  const t = tar([{ path: 'a' }, { path: long, data: 'hello' }, { path: 'a/x.sh', data: '#!/bin/sh\n', mode: 0o755 }]);
  const back = untar(t);
  must(back.length === 3 && back[1].path === long && back[1].data.toString() === 'hello' && back[2].mode === 0o755 && back[0].dir, `tar round trip: ${JSON.stringify(back.map((b) => b.path))}`);
  const arch = injectionArchive();
  const outer = untar(zlib.gunzipSync(arch));
  must(outer.some((e) => e.path === `${INJECTION_DIR}/hook.sh` && e.mode === 0o755) && outer.some((e) => e.path === `${INJECTION_DIR}/sysroot.tar.gz`), `injection archive: ${outer.map((e) => e.path).join(', ')}`);
  const sys = untar(zlib.gunzipSync(outer.find((e) => e.path.endsWith('sysroot.tar.gz'))!.data));
  for (const want of ['sysroot/usr/local/bin/mendkit-rescue', 'sysroot/etc/xdg/autostart/mendkit-rescue.desktop', 'sysroot/etc/profile.d/zz-mendkit-rescue.sh', 'sysroot/usr/share/applications/mendkit-rescue.desktop']) must(sys.some((e) => e.path === want), `sysroot misses ${want}`);
  must(sys.find((e) => e.path.endsWith('mendkit-rescue'))!.mode === 0o755, 'the starter must be executable');
  for (const [name, script] of [['launcher', RESCUE_LAUNCHER], ['hook', INJECTION_HOOK], ['profile', RESCUE_PROFILE]]) must(shOk(script).status === 0, `${name} is not valid sh: ${shOk(script).stderr}`);
  must(/mount -o ro/.test(RESCUE_LAUNCHER) && !/mount -o rw|mount -o remount,rw/.test(RESCUE_LAUNCHER) && /--readonly/.test(RESCUE_LAUNCHER) && /--no-sandbox/.test(RESCUE_LAUNCHER), 'the starter must open the stick read-only and start MendKit as root without Chromium\'s sandbox');
  // Review: a plain read-only mount replays an ext4 or XFS journal (it writes), so every partition the starter tries
  // while looking for the stick (a customer's drive in a USB dock among them) is set read-only in the kernel first.
  const probe = RESCUE_LAUNCHER.slice(RESCUE_LAUNCHER.indexOf('for dev in'), RESCUE_LAUNCHER.indexOf('  done'));
  must(probe.indexOf('blockdev --setro "$dev" 2>/dev/null || continue') > 0 && probe.indexOf('blockdev --setro "$dev"') < probe.indexOf('mount -o ro "$dev"') && /\[ "\$was" = 0 \] && blockdev --setrw "\$dev"/.test(probe), 'the starter must set each partition it tries read-only before mounting it, and put it back after');
  launcherJournalCheck(tmp);
  // The hook, run against a stand-in for the start-up system: the files land in the new root.
  if (spawnSync('tar', ['--version']).status === 0) {
    const fake = path.join(tmp, 'initramfs');
    fs.mkdirSync(path.join(fake, 'new_root', 'etc'), { recursive: true });
    fs.writeFileSync(path.join(fake, 'init'), '#!/usr/bin/ash\nrun_hookfunctions run_hook hook $HOOKS\nrun_latehook\nexec switch_root /new_root /sbin/init\n');
    fs.writeFileSync(path.join(tmp, 'inj.tar.gz'), arch);
    must(spawnSync('tar', ['-xzf', path.join(tmp, 'inj.tar.gz'), '-C', fake]).status === 0, 'the system tar cannot read the injection archive');
    const hook = fs.readFileSync(path.join(fake, INJECTION_DIR, 'hook.sh'), 'utf8').replace(/\/init\b/g, `${fake}/init`).replace(new RegExp(`/${INJECTION_DIR}`, 'g'), `${fake}/${INJECTION_DIR}`);
    const r = spawnSync('sh', ['-c', hook], { encoding: 'utf8' });
    must(r.status === 0, `the injection hook failed: ${r.stderr}`);
    const init = fs.readFileSync(path.join(fake, 'init'), 'utf8');
    must(/run_latehook\nsh .*copy\.sh \/new_root\n/.test(init), `the hook did not add the copy after run_latehook: ${init}`);
    // (copy.sh was written by the rewritten hook, so it already points at the stand-in folder.)
    const copy = fs.readFileSync(path.join(fake, INJECTION_DIR, 'copy.sh'), 'utf8');
    must(spawnSync('sh', ['-c', copy, 'copy', path.join(fake, 'new_root')]).status === 0, 'the copy into the new root failed');
    must(fs.existsSync(path.join(fake, 'new_root', 'usr', 'local', 'bin', 'mendkit-rescue')) && fs.existsSync(path.join(fake, 'new_root', 'etc', 'xdg', 'autostart', 'mendkit-rescue.desktop')), 'the starter did not land in the new root');
    must(spawnSync('sh', ['-c', copy, 'copy', path.join(fake, 'new_root')]).status === 0, 'the copy must run only once');
  }
  // The layout plan.
  const ok = rescueLayout({ root: '/media/tech/Ventoy', ventoy: true, isoName: 'systemrescue-13.03-amd64.iso', isoSize: 1.2e9, isoThere: false, appImageName: 'MendKit-0.21.0-x86_64.AppImage', appImageSize: 160e6, free: 20e9, fs: 'exfat', existingVentoyJson: JSON.stringify({ injection: [{ image: '/other.iso', archive: '/x.tar.gz' }], theme: { file: '/t.txt' } }) });
  const paths = ok.items.map((i) => i.path);
  must(!ok.problems.length && paths[0] === 'systemrescue-13.03-amd64.iso' && paths.includes('MendKit/MendKit-0.21.0-x86_64.AppImage') && paths.includes('MendKit/mendkit-rescue.txt') && paths.includes('ventoy/mendkit-rescue-injection.tar.gz') && paths.includes('ventoy/ventoy.json'), `Rescue USB layout: ${JSON.stringify(ok)}`);
  const vj = JSON.parse(ok.ventoyJson!);
  must(vj.theme.file === '/t.txt' && vj.injection.length === 2 && vj.injection[1].image === '/systemrescue-13.03-amd64.iso' && vj.injection[1].archive === '/ventoy/mendkit-rescue-injection.tar.gz', 'the stick\'s own Ventoy settings must be kept');
  must(JSON.parse(mergeInjection(ok.ventoyJson, '/systemrescue-13.03-amd64.iso')).injection.length === 2, 'building twice must not add the entry twice');
  must(!rescueLayout({ ...({} as any), root: '/x', ventoy: true, isoName: 'systemrescue-13.03-amd64.iso', isoSize: 1e9, isoThere: true, appImageName: 'MendKit-0.21.0-x86_64.AppImage', appImageSize: 1e8, free: 5e8, fs: 'exfat', existingVentoyJson: null }).items.some((i) => i.path.endsWith('.iso')), 'an ISO already on the stick is copied again');
  must(/Install Ventoy/.test(rescueLayout({ root: '/x', ventoy: false, isoName: 'systemrescue-13.03-amd64.iso', isoSize: 1e9, isoThere: false, appImageName: 'MendKit-0.21.0-x86_64.AppImage', appImageSize: 1e8, free: 50e9, fs: 'vfat', existingVentoyJson: null }).problems.join(' ')), 'a stick without Ventoy accepted');
  must(/needs \d+ GB free/.test(rescueLayout({ root: '/x', ventoy: true, isoName: 'systemrescue-13.03-amd64.iso', isoSize: 1.2e9, isoThere: false, appImageName: 'MendKit-0.21.0-x86_64.AppImage', appImageSize: 1.6e8, free: 1e9, fs: 'exfat', existingVentoyJson: null }).problems.join(' ')), 'too little room accepted');
  must(/not valid JSON/.test(rescueLayout({ root: '/x', ventoy: true, isoName: 'systemrescue-13.03-amd64.iso', isoSize: 1e9, isoThere: true, appImageName: 'MendKit-0.21.0-x86_64.AppImage', appImageSize: 1e8, free: 50e9, fs: 'exfat', existingVentoyJson: '{ nope' }).problems.join(' ')), 'a broken ventoy.json must stop the build');
  must(/only with SystemRescue/.test(rescueLayout({ root: '/x', ventoy: true, isoName: 'ubuntu-24.04.iso', isoSize: 6e9, isoThere: true, appImageName: 'MendKit-0.21.0-x86_64.AppImage', appImageSize: 1e8, free: 50e9, fs: 'exfat', existingVentoyJson: null }).notes.join(' ')), 'another ISO must be noted');
  // Rescue mode: read-only unless a repair is chosen.
  must(readOnlyOptions('ext4')!.options === 'ro,noload' && readOnlyOptions('xfs')!.options === 'ro,norecovery' && readOnlyOptions('ntfs')!.options === 'ro' && readOnlyOptions('btrfs')!.options.includes('nologreplay') && readOnlyOptions('zfs') === null, 'read-only mount options must never replay a journal');
  const part = { path: '/dev/sda3', disk: '/dev/sda', fs: 'ntfs', label: 'Windows', size: 500e9 };
  const ro = mountStep(part, '/run/mendkit/sda3', false);
  must(ro.args[1].indexOf('blockdev --setro') < ro.args[1].indexOf('mount ') && /-o ro /.test(ro.args[1]) && /ntfs-3g -o ro/.test(ro.args[1]) && ro.safety!.level === 'read' && shOk(ro.args[1]).status === 0, 'opening a drive must set it read-only first');
  const rw = mountStep(part, '/run/mendkit/sda3', true);
  must(/blockdev --setrw/.test(rw.args[1]) && rw.safety!.level === 'change' && !safetyProblems(rw).length, 'opening for repair must be a confirmed change');
  must(/-o rw /.test(mountStep({ ...part, fs: 'ext4' }, '/d', true).args[1]) && !/noload/.test(mountStep({ ...part, fs: 'ext4' }, '/d', true).args[1]), 'repair mount options');
  must(bitlockerUnlockArgs('/dev/sda3', 'mendkit-bl-sda3').join(' ') === 'open --type bitlk --readonly --key-file=- /dev/sda3 mendkit-bl-sda3', 'BitLocker opens read-only with the key on standard input, never in the arguments');
  throws(() => bitlockerUnlockArgs('/dev/sda3;x', 'n'), /Bad device/, 'a bad device for BitLocker');
  must(validRecoveryKey('111111-222222-333333-444444-555555-123453-000000-654654') && !validRecoveryKey('111111-222222-333333-444444-555555-123453-000000-777777') && !validRecoveryKey('123456-111111-222222-333333-444444-555555-666666-777777') && !validRecoveryKey('000000-111111'), 'recovery key format (groups divisible by 11)');
  must(memtesterStep(2048, 2).args.join(' ') === '2048M 2' && memtesterStep(2048, 2).friendly!.notes!.some((n) => n.pattern === 'FAILURE' && n.level === 'problem'), 'memtester');
  const cl = clamavSteps('/run/mendkit/sda3', false);
  must(cl.length === 3 && cl[2].exec === 'clamscan' && !cl[2].args.includes('--remove') && !cl[2].args.some((a) => /--move|--remove/.test(a)) && cl[1].friendly!.notes!.some((n) => /Build time/.test(n.pattern)), 'ClamAV must only scan, and say how old its signatures are');
  // Windows facts from an offline drive.
  const sz = (s: string) => Buffer.from(`${s}\0`, 'utf16le');
  const dw = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32LE(n);
    return b;
  };
  const ft = Buffer.alloc(8);
  ft.writeBigUInt64LE(BigInt(Date.UTC(2026, 10, 1, 12, 0, 0)) * 10000n + 116444736000000000n);
  const software = Hive.fromBuffer(buildHive({ name: 'ROOT', children: [{ name: 'Microsoft', children: [{ name: 'Windows NT', children: [{ name: 'CurrentVersion', values: [{ name: 'ProductName', type: REG_SZ, data: sz('Windows 10 Pro') }, { name: 'EditionID', type: REG_SZ, data: sz('Professional') }, { name: 'DisplayVersion', type: REG_SZ, data: sz('24H2') }, { name: 'CurrentBuild', type: REG_SZ, data: sz('26100') }, { name: 'UBR', type: 4, data: dw(2605) }, { name: 'InstallDate', type: 4, data: dw(1735689600) }, { name: 'RegisteredOwner', type: REG_SZ, data: sz('Ann') }] }] }] }] }));
  const system = Hive.fromBuffer(buildHive({ name: 'ROOT', children: [{ name: 'Select', values: [{ name: 'Current', type: 4, data: dw(1) }] }, { name: 'ControlSet001', children: [{ name: 'Control', children: [{ name: 'ComputerName', children: [{ name: 'ComputerName', values: [{ name: 'ComputerName', type: REG_SZ, data: sz('ANN-LAPTOP') }] }] }, { name: 'TimeZoneInformation', values: [{ name: 'TimeZoneKeyName', type: REG_SZ, data: sz('Pacific Standard Time') }] }, { name: 'Windows', values: [{ name: 'ShutdownTime', type: REG_BINARY, data: ft }] }] }] }] }));
  const info = offlineWindowsInfo(software, system);
  must(info.product === 'Windows 11 Pro' && info.build === '26100.2605' && info.installed === '2025-01-01' && info.owner === 'Ann' && info.computerName === 'ANN-LAPTOP' && info.timeZone === 'Pacific Standard Time' && info.lastShutdown.startsWith('2026-11-01T12:00'), `offline Windows facts: ${JSON.stringify(info)}`);
  must(filetimeToIso(Buffer.alloc(8)) === '' && offlineWindowsInfo(null, null).product === '', 'empty hives');
  console.log('Rescue USB: layout plan, Ventoy settings kept, injection archive and its hook (run against a stand-in start-up system), starter read-only, rescue mounts read-only first, BitLocker key never in arguments, offline Windows facts OK');
}

function testSafety(root: string): void {
  // Everything these features build is held to the same rules as the catalog.
  const allow = loadAllowlist(path.join(root, 'definitions'));
  const built: CommandDef[] = [];
  const w = { disk: '/dev/sdc', expect: { size: 1, model: 'm', serial: 's' }, iso: '/i.iso', staging: '/s', label: 'WININSTALL', uiLanguage: 'en-US' };
  built.push({ id: 'winusb-write', name: '', description: '', exec: 'sh', args: ['-c', linuxWriteScript(w)], admin: true, safety: { level: 'remove', warn: 'Erases everything on the chosen stick.', undo: 'Cannot be undone.' } });
  built.push({ id: 'winusb-write', name: '', description: '', exec: 'sh', args: ['-c', macWriteScript({ ...w, disk: 'disk4' })], admin: true, safety: { level: 'remove', warn: 'Erases everything on the chosen stick.', undo: 'Cannot be undone.' } });
  built.push({ id: 'winusb-write', name: '', description: '', exec: 'powershell.exe', args: ['-Command', windowsWriteScript({ ...w, disk: '3' })], admin: true, safety: { level: 'remove', warn: 'Erases everything on the chosen stick.', undo: 'Cannot be undone.' } });
  for (const pass of [1, 2] as const) built.push(ddrescueStep('linux', 'ddrescue', { source: '/dev/sdb', dest: '/m/x.img', map: '/m/x.map', pass, toDrive: false }, 'x'));
  const part = { path: '/dev/sda3', disk: '/dev/sda', fs: 'ext4', label: '', size: 1 };
  built.push(mountStep(part, '/d', false), mountStep(part, '/d', true), memtesterStep(100, 1), ...clamavSteps('/d', false));
  built.push(winfrStep('w.exe', 'E', 'F:\\R', 'regular', ['photos'], 'x'));
  let n = 0;
  for (const c of built) {
    n++;
    const p = dangerProblems(c, allow.commands, 'drives ');
    must(!p.length, p.join('; '));
    if (c.safety) must(!safetyProblems(c).length, safetyProblems(c).join('; '));
    if (c.safety?.level === 'read') must(!looksMutating(c), `${c.id} is marked read but changes something`);
  }
  // The read-only mount must be read-only by the safety rules too: no "change" text in it.
  must(!/\brm -|mkfs|wipefs|--setrw/.test(mountStep(part, '/d', false).args[1]), 'the read-only open holds writing text');
  // The screens: risky choices only from inside a question, and the typed ERASE sent as typed.
  const ui = fs.readFileSync(path.join(root, 'renderer', 'drives.js'), 'utf8');
  for (const call of ['rescueMount(p.id, true, true)', 'drivesFailingAck(info ? info.id : \'\', true)']) {
    const at = ui.indexOf(`api.${call}`);
    must(at > 0 && /confirmFirst\(/.test(ui.slice(Math.max(0, at - 700), at)), `api.${call} is not behind a question`);
  }
  must(!/confirm: 'ERASE'|confirm = 'ERASE'/.test(ui) && /o\.confirm = confirm\.value\.trim\(\)/.test(ui) && /opts\.confirm = confirm\.value\.trim\(\)/.test(ui), 'the erase screens must send what was typed');
  must(/opts\.confirmed = true;\s*start\(\)/.test(ui.slice(ui.indexOf('if (opts.win11Bypass) confirmFirst'), ui.indexOf('if (opts.win11Bypass) confirmFirst') + 600)), 'the Windows 11 bypass must be confirmed in a question');
  // The main process refuses what the screens should never send.
  const main = ['imaging.ts', 'winusb.ts', 'rescue.ts', 'drivesguard.ts'].map((f) => fs.readFileSync(path.join(root, 'src', 'main', f), 'utf8')).join('\n');
  // Review: the burn-in's drive test reads (or writes to) a drive for the whole test, so it is a heavy job too.
  const bench = fs.readFileSync(path.join(root, 'src', 'main', 'benchtests.ts'), 'utf8');
  const startAt = bench.indexOf("ipcMain.handle('burnin-start'");
  must(startAt > 0 && /await guardHeavy\(/.test(bench.slice(startAt, bench.indexOf('new BurnIn(', startAt))), 'the burn-in drive test must go through the failing-drive guard before it starts');
  must(/String\(o\.confirm\) !== 'ERASE'/.test(main) && /before\.get\(t\.id\) !== diskFingerprint\(t\)/.test(main) && /before\.get\(d\.id\) !== diskFingerprint\(d\)/.test(main), 'the main process must check the typed ERASE and the fingerprint again');
  must(/d\.removable && !d\.system && !keep\.has\(d\.id\)/.test(main), 'install sticks: removable, never the system drive or a drive MendKit needs');
  must(/stdin\.end\(String\(key\)\.trim\(\)\)/.test(main) && !/console\.log\([^)]*key/.test(main), 'the BitLocker key must go only to cryptsetup\'s standard input');
  console.log(`safety: ${n} commands built by these features pass the allowlist and safety rules; risky choices behind questions; ERASE and fingerprints re-checked in the main process OK`);
}

export async function drivesUsbTests(root: string): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mk-drives-'));
  try {
    testHealth();
    testDdrescue(tmp);
    testRecover(root);
    testSsd();
    testDisks();
    testUnattend(tmp);
    testInstallUsb(tmp);
    testRescue(tmp);
    testSafety(root);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  drivesUsbTests(path.join(__dirname, '..', '..')).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
