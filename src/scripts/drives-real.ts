/**
 * Drives and USB kits on a real machine (called by windows-check, mac-check and linux-check). Only stand-ins
 * are ever written: image files, loop devices, a virtual disk (VHD) or a disk image (hdiutil), never a real
 * drive. Everything made here is removed at the end.
 *   - answer files for every option, checked and read by the system's own XML parser,
 *   - the drive inventory and health this machine reports,
 *   - ddrescue: a file with simulated bad areas, then a loop device (Linux) or disk image (Mac), resumed,
 *   - PhotoRec on a small test image (Linux; Windows and Mac in recover-check),
 *   - the Windows install USB laid out on a stand-in stick (a loop device, a VHD or a disk image) from a stand-in
 *     Windows ISO: refused when the fingerprint does not match, then written, install.wim split, and checked,
 *   - rescue mode: a stand-in internal drive opened read-only really refuses writes,
 *   - the Rescue USB layout and its injection archive read by this system's tar,
 *   - the SSD checks read from this machine (Windows).
 */
import { spawn, spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { loadCatalog } from '../engine/catalog';
import { ddrescueStep, mapReadout, parseMapfile, readoutWords } from '../engine/ddrescue';
import { photorecScan, sortRecovered, findPhotorec } from '../engine/recover';
import { parsePhotorecLog, recoverSummary } from '../engine/recoverplus';
import { injectionArchive, INJECTION_DIR, mergeInjection, mountStep, rescueLayout } from '../engine/rescueusb';
import { Engine } from '../engine/runner';
import { afterChecks, afterFactsFromWindows, SSD_AFTER_PS } from '../engine/ssdupgrade';
import { buildUnattend, UnattendOptions, validateUnattend } from '../engine/unattend';
import { linuxWriteScript, macWriteScript, windowsWriteScript } from '../engine/winusb';
import { listDisks, readHealth } from '../main/diskprobe';
import { checkSteps, fail, recordOutput, section, sh } from './real-lib';

const sha = (f: string) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const loops = () => process.platform === 'linux' && fs.existsSync('/dev/loop-control');
const has = (bin: string) => sh(process.platform === 'win32' ? 'where' : 'sh', process.platform === 'win32' ? [bin] : ['-c', `command -v ${bin}`]).code === 0;

interface Opts {
  /** CI machines: install tools and write to stand-ins. Off on a working computer. */
  change: boolean;
  manager?: string | null;
}

export async function drivesReal(root: string, o: Opts): Promise<void> {
  const plat = process.platform as 'win32' | 'darwin' | 'linux';
  const tmp = fs.mkdtempSync(path.join(plat === 'darwin' ? '/private/tmp' : os.tmpdir(), 'mk-drives-real-'));
  const isRoot = plat !== 'win32' && process.getuid?.() === 0;
  const sudo = plat !== 'win32' && !isRoot && sh('sudo', ['-n', 'true']).code === 0;
  const elevated = plat === 'win32' ? sh('net', ['session']).code === 0 : isRoot;
  const canRoot = plat === 'win32' ? elevated : isRoot || sudo;
  const engine = new Engine(loadCatalog(path.join(root, 'definitions'), plat), path.join(tmp, 'logs'), plat !== 'win32' && !isRoot && sudo ? () => spawn('sudo', ['-n', '/bin/sh', '-s'], { stdio: 'pipe' }) : undefined);
  const out = recordOutput(engine);
  const opts = { elevated };
  const cleanups: (() => void)[] = [];
  try {
    // ---------- Answer files ----------
    section('Windows install USB: answer files for every option');
    const base: UnattendOptions = { account: { kind: 'local', name: 'Ann', changeAtFirstSignIn: true }, skipPrivacy: true, uiLanguage: 'en-US', locale: 'en-US', keyboard: '0409:00000409', timeZone: 'Pacific Standard Time', noBloat: true, win11Bypass: false };
    const sets: UnattendOptions[] = [base, { ...base, account: { kind: 'microsoft' } }, { ...base, account: { kind: 'local', name: 'Bob', password: 'p<&>"\'w' } }, { ...base, win11Bypass: true, edition: 'pro', computerName: 'SHOP-01', setupKit: 'kit-1' }, { ...base, skipPrivacy: false, noBloat: false, locale: 'fr-CA', keyboard: '0c0c:00001009', timeZone: 'Eastern Standard Time' }];
    let n = 0;
    for (const s of sets) {
      const xml = buildUnattend(s);
      const bad = validateUnattend(xml);
      if (bad.length) fail(`answer file ${n} failed its check: ${bad.join('; ')}`);
      const f = path.join(tmp, `autounattend-${n++}.xml`);
      fs.writeFileSync(f, xml);
      if (plat === 'win32') {
        const r = sh('powershell.exe', ['-NoProfile', '-Command', `$x = New-Object System.Xml.XmlDocument; $x.Load('${f}'); $ns = New-Object System.Xml.XmlNamespaceManager($x.NameTable); $ns.AddNamespace('u','urn:schemas-microsoft-com:unattend'); $x.SelectNodes('//u:settings', $ns).Count`]);
        if (r.code !== 0 || Number(r.out.trim()) < 2) fail(`.NET could not read answer file ${n - 1}: ${r.out}${r.err}`);
      } else if (has('xmllint')) {
        const r = sh('xmllint', ['--noout', f]);
        if (r.code !== 0) fail(`xmllint rejected answer file ${n - 1}: ${r.err}`);
      }
    }
    console.log(`  ${n} answer files built, checked against Windows Setup's elements${plat === 'win32' ? ' and read by .NET' : has('xmllint') ? ' and xmllint' : ''}`);

    // ---------- Drives and health ----------
    section('Drives and their health on this machine');
    const scripts = path.join(root, 'definitions', 'scripts');
    const disks = await listDisks(scripts);
    for (const d of disks) console.log(`  ${d.id}: ${d.name}, ${Math.round(d.size / 1e9)} GB ${d.media} ${d.bus}${d.system ? ', system' : ''}, ${d.parts.length} partitions${d.health ? `, ${d.health.failing ? 'FAILING' : d.health.warning ? 'warning' : 'healthy'}` : ''}`);
    if (plat === 'win32') {
      if (!disks.some((d) => d.system)) fail('the drive Windows runs from was not found among the disks');
      const h = await readHealth(scripts, true);
      if (!h.length) fail('Windows reported no drive health at all');
      if (h.some((x) => x.failing)) console.log('::warning::a drive on this runner reports a problem');
      // The SSD upgrade checks, read from this machine.
      const r = JSON.parse(sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ProgressPreference='SilentlyContinue';${SSD_AFTER_PS}`], { timeout: 120000 }).out.trim() || 'null');
      const checks = afterChecks(afterFactsFromWindows(r, null));
      for (const c of checks) console.log(`  SSD check ${c.level}: ${c.text}`);
      if (!checks.some((c) => /TRIM/.test(c.text) && !/could not be checked/.test(c.text))) fail('TRIM could not be read on this machine');
      if (!checks.some((c) => /aligned|4 KB/.test(c.text))) fail('partition alignment could not be read on this machine');
    }

    // ---------- ddrescue ----------
    let dd = plat === 'win32' ? null : sh('sh', ['-c', 'command -v ddrescue']).out.trim() || null;
    if (!dd && o.change && plat !== 'win32' && canRoot) {
      section('Install GNU ddrescue the way the Tools screen does');
      checkSteps('Install ddrescue', await engine.runTool('ddrescue', 'install', opts), out);
      dd = sh('sh', ['-c', 'command -v ddrescue || ls /opt/homebrew/bin/ddrescue /usr/local/bin/ddrescue 2>/dev/null | head -1']).out.trim() || null;
    }
    if (dd) {
      section('Image a failing drive: ddrescue with simulated bad areas, resumed from its map');
      const src = path.join(tmp, 'source.bin');
      fs.writeFileSync(src, crypto.randomBytes(4 * 1024 * 1024));
      // ddrescue's test mode: the map of good and bad areas it pretends the source has.
      const test = path.join(tmp, 'bad.map');
      fs.writeFileSync(test, '# test\n0x0 +\n0x00000000 0x00100000 +\n0x00100000 0x00002000 -\n0x00102000 0x00100000 +\n0x00202000 0x00000400 -\n0x00202400 0x001FDC00 +\n');
      const img = path.join(tmp, 'out', 'source.img');
      const map = path.join(tmp, 'out', 'source.ddrescue-map');
      const owner = { uid: os.userInfo().uid, gid: os.userInfo().gid };
      for (const pass of [1, 2] as const) {
        const st = ddrescueStep(plat, dd, { source: src, dest: img, map, pass, toDrive: false, testMap: test }, 'test file', owner);
        st.admin = false;
        const s = await engine.runSteps('ddrescue-test', `ddrescue pass ${pass}`, 'command', [st], opts);
        if (s.steps[0].status !== 'ok') fail(`ddrescue pass ${pass} did not finish: ${(out.get(st.id) ?? '').slice(-600)}`);
      }
      const m = parseMapfile(fs.readFileSync(map, 'utf8'));
      if (!m) fail('the map file ddrescue wrote could not be read');
      else {
        const r = mapReadout(m, 4 * 1024 * 1024);
        const w = readoutWords(r);
        console.log(`  ${w.text}`);
        if (r.bad !== 0x2000 + 0x400 || r.badAreas !== 2 || r.rescued !== 4 * 1024 * 1024 - 0x2400 || !r.finished || w.level === 'good') fail(`readout of the simulated bad areas is wrong: ${JSON.stringify(r)}`);
        const a = fs.readFileSync(src);
        const b = fs.readFileSync(img);
        if (!a.subarray(0, 0x100000).equals(b.subarray(0, 0x100000)) || !a.subarray(0x102000, 0x202000).equals(b.subarray(0x102000, 0x202000)) || !a.subarray(0x202400).equals(b.subarray(0x202400))) fail('the good parts of the image do not match the source');
      }
      // A stand-in drive: a loop device (Linux) or an attached disk image (Mac), read as root, resumed from the map.
      if (o.change && canRoot && (plat === 'darwin' || (has('losetup') && loops()))) {
        const backing = path.join(tmp, 'drive.bin');
        fs.writeFileSync(backing, crypto.randomBytes(8 * 1024 * 1024));
        const asRoot = (cmd: string) => sh(isRoot ? 'sh' : 'sudo', isRoot ? ['-c', cmd] : ['-n', 'sh', '-c', cmd]);
        let dev = '';
        if (plat === 'linux') {
          dev = asRoot(`losetup -r -f --show '${backing}'`).out.trim();
          if (dev) cleanups.push(() => asRoot(`losetup -d ${dev}`));
        } else {
          const a = sh('hdiutil', ['attach', '-nomount', '-imagekey', 'diskimage-class=CRawDiskImage', backing]);
          dev = /^(\/dev\/disk\d+)/m.exec(a.out)?.[1]?.replace('/dev/disk', '/dev/rdisk') ?? '';
          if (dev) cleanups.push(() => sh('hdiutil', ['detach', dev.replace('rdisk', 'disk'), '-force']));
        }
        if (!dev) fail('the stand-in drive could not be attached');
        else {
          const img2 = path.join(tmp, 'dev', 'drive.img');
          const map2 = path.join(tmp, 'dev', 'drive.ddrescue-map');
          fs.mkdirSync(path.dirname(map2), { recursive: true });
          for (const pass of [1, 1, 2] as const) {
            const st = ddrescueStep(plat, dd, { source: dev, dest: img2, map: map2, pass, toDrive: false }, 'stand-in drive', owner);
            const s = await engine.runSteps('ddrescue-dev', `ddrescue ${dev}`, 'command', [st], opts);
            if (s.steps[0].status !== 'ok') fail(`ddrescue from ${dev} failed: ${(out.get(st.id) ?? '').slice(-600)}`);
          }
          const r = mapReadout(parseMapfile(fs.readFileSync(map2, 'utf8'))!, 8 * 1024 * 1024);
          if (!r.finished || r.percent !== 100 || sha(img2) !== sha(backing)) fail(`the image of ${dev} is not an exact copy: ${JSON.stringify(r)}`);
          else console.log(`  ${dev}: 100% read, the image matches it exactly, and running again resumed from the map`);
        }
      }
    } else console.log(plat === 'win32' ? '  ddrescue does not run on Windows (the Rescue USB does it)' : '  ddrescue is not installed here; skipped');

    // ---------- PhotoRec on a test image (Linux; Windows and Mac do it in recover-check) ----------
    if (plat === 'linux') {
      let pr = findPhotorec('linux', process.env as Record<string, string>);
      if (!pr && o.change && canRoot) {
        section('Install PhotoRec (TestDisk) the way the Tools screen does');
        checkSteps('Install TestDisk', await engine.runTool('testdisk', 'install', opts), out);
        pr = findPhotorec('linux', process.env as Record<string, string>);
      }
      if (pr) {
        section('Recover deleted files: PhotoRec on a disk image');
        const photo = fs.readFileSync(path.join(root, 'test', 'fixtures', 'photo.jpg'));
        const image = Buffer.alloc(8 * 1024 * 1024);
        photo.copy(image, 1024 * 1024);
        const imgFile = path.join(tmp, 'card.img');
        fs.writeFileSync(imgFile, image);
        const folder = path.join(tmp, 'Recovered files');
        const scan = photorecScan('linux', pr, { device: imgFile, partition: 'partition_none' }, folder, ['photos'], true, 'the test image', { uid: os.userInfo().uid, gid: os.userInfo().gid });
        scan.admin = false;
        const s = await engine.runSteps('recover-image', 'Recover from an image', 'command', [scan], opts);
        const log = parsePhotorecLog(fs.existsSync(path.join(folder, 'photorec.log')) ? fs.readFileSync(path.join(folder, 'photorec.log'), 'utf8') : '');
        const sorted = sortRecovered(folder);
        console.log(`  PhotoRec: ${log.total} found (log), ${JSON.stringify(sorted)}; ${recoverSummary({ tool: 'photorec', sorted, total: sorted.Photos ?? 0, folder, source: 'the test image' })}`);
        if (s.steps[0].status !== 'ok' || !(sorted.Photos >= 1) || log.total < 1) fail(`the photo was not recovered from the image: ${(out.get(scan.id) ?? '').slice(-500)}`);
        const sizes = fs.readdirSync(path.join(folder, 'Photos')).map((f) => fs.statSync(path.join(folder, 'Photos', f)).size);
        if (!sizes.includes(photo.length)) fail(`the recovered photo is not the original size (${sizes.join(', ')} vs ${photo.length})`);
      } else console.log('  PhotoRec is not installed here; skipped');
    }

    // ---------- Rescue USB layout on a folder standing in for the stick ----------
    section('Rescue USB: the layout and the injection archive, read by this system\'s tar');
    const stick = path.join(tmp, 'stick');
    fs.mkdirSync(path.join(stick, 'ventoy'), { recursive: true });
    fs.writeFileSync(path.join(stick, 'ventoy', 'ventoy.json'), JSON.stringify({ control: [{ VTOY_MENU_TIMEOUT: '10' }], injection: [{ image: '/other.iso', archive: '/o.tar.gz' }] }));
    const plan = rescueLayout({ root: stick, ventoy: true, isoName: 'systemrescue-13.03-amd64.iso', isoSize: 1.2e9, isoThere: false, appImageName: 'MendKit-0.21.0-x86_64.AppImage', appImageSize: 160e6, free: fs.statfsSync(stick).bavail * fs.statfsSync(stick).bsize, fs: 'exfat', existingVentoyJson: fs.readFileSync(path.join(stick, 'ventoy', 'ventoy.json'), 'utf8') });
    if (plan.problems.length && !/needs \d+ GB free/.test(plan.problems.join(' '))) fail(`Rescue USB layout problems: ${plan.problems.join('; ')}`);
    fs.writeFileSync(path.join(stick, 'ventoy', 'mendkit-rescue-injection.tar.gz'), injectionArchive());
    fs.writeFileSync(path.join(stick, 'ventoy', 'ventoy.json'), mergeInjection(fs.readFileSync(path.join(stick, 'ventoy', 'ventoy.json'), 'utf8'), '/systemrescue-13.03-amd64.iso'));
    const vj = JSON.parse(fs.readFileSync(path.join(stick, 'ventoy', 'ventoy.json'), 'utf8'));
    if (vj.control?.[0]?.VTOY_MENU_TIMEOUT !== '10' || vj.injection?.length !== 2) fail('the stick\'s own Ventoy settings were not kept');
    const list = sh('tar', ['-tzf', path.join(stick, 'ventoy', 'mendkit-rescue-injection.tar.gz')]);
    if (list.code !== 0 || !list.out.includes(`${INJECTION_DIR}/hook.sh`) || !list.out.includes(`${INJECTION_DIR}/sysroot.tar.gz`)) fail(`this system's tar cannot read the injection archive: ${list.err}`);
    else console.log(`  ${plan.items.length} items planned; tar lists ${list.out.trim().split('\n').length} entries in the injection archive`);

    // ---------- Rescue mode: a stand-in internal drive opened read-only ----------
    if (plat === 'linux' && o.change && canRoot && has('losetup') && loops() && has('mkfs.ext4')) {
      section('Rescue mode: a stand-in internal drive is opened read-only and refuses writes');
      const asRoot = (cmd: string) => sh(isRoot ? 'sh' : 'sudo', isRoot ? ['-c', cmd] : ['-n', 'sh', '-c', cmd]);
      const backing = path.join(tmp, 'internal.bin');
      fs.writeFileSync(backing, Buffer.alloc(32 * 1024 * 1024));
      sh('mkfs.ext4', ['-q', '-F', backing]);
      const dev = asRoot(`losetup -f --show '${backing}'`).out.trim();
      if (!dev) fail('no loop device for the stand-in internal drive');
      else {
        const dir = path.join(tmp, 'mnt-internal');
        cleanups.push(() => asRoot(`umount '${dir}' 2>/dev/null; blockdev --setrw ${dev}; losetup -d ${dev}`));
        const before = sha(backing);
        const st = mountStep({ path: dev, disk: dev, fs: 'ext4', label: 'stand-in', size: 32 * 1024 * 1024 }, dir, false);
        const s = await engine.runSteps('rescue-mount', 'Open read-only', 'command', [st], opts);
        checkSteps('Open the stand-in drive read-only', s, out);
        const ro = asRoot(`blockdev --getro ${dev}`).out.trim();
        const w = asRoot(`touch '${dir}/written' 2>&1; echo rc=$?`).out;
        asRoot(`umount '${dir}'`);
        if (ro !== '1') fail(`the stand-in drive was not set read-only in the kernel (blockdev --getro ${ro})`);
        if (!/rc=[1-9]/.test(w)) fail('a file could be written to the drive opened read-only');
        if (sha(backing) !== before) fail('opening the drive read-only changed it (journal replayed?)');
        else console.log(`  ${dev}: set read-only in the kernel, mounted without journal replay, a write refused, and not one byte changed`);
      }
    }

    // ---------- The Windows install USB laid out on a stand-in stick ----------
    if (o.change && canRoot) await installUsbOnStandIn(root, tmp, plat, engine, out, opts, isRoot, cleanups);
  } finally {
    for (const c of cleanups.reverse()) {
      try {
        c();
      } catch {
        /* keep cleaning */
      }
    }
    try {
      // Retries cover a virus scan or a just-detached disk image still holding a file for a moment.
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    } catch (e) {
      // Files a root step left in this run's own scratch folder.
      if (plat !== 'win32' && !isRoot && sudo) sh('sudo', ['-n', 'rm', '-rf', '--', tmp]);
      if (fs.existsSync(tmp)) {
        let left: string[] = [];
        try {
          left = fs.readdirSync(tmp, { recursive: true }).map(String).slice(0, 20);
        } catch {
          /* listing is only for the message */
        }
        fail(`the scratch folder ${tmp} could not be removed (${(e as Error).message}); still there: ${left.join(', ') || 'nothing listed'}`);
      }
    }
  }
}

/** A stand-in Windows ISO: the files Windows Setup media has, with a small but real install.wim. */
function fakeIsoTree(dir: string, wimFrom: (into: string, src: string) => boolean): boolean {
  for (const d of ['sources', 'efi/boot', 'boot']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  fs.writeFileSync(path.join(dir, 'setup.exe'), 'stand-in');
  fs.writeFileSync(path.join(dir, 'sources', 'boot.wim'), crypto.randomBytes(64 * 1024));
  fs.writeFileSync(path.join(dir, 'sources', 'lang.ini'), '[Available UI Languages]\r\nen-us = 3\r\n\r\n[Fallback Languages]\r\nen-us = en-us\r\n');
  fs.writeFileSync(path.join(dir, 'efi', 'boot', 'bootx64.efi'), 'stand-in');
  const payload = path.join(path.dirname(dir), 'wim-payload');
  fs.mkdirSync(payload, { recursive: true });
  fs.writeFileSync(path.join(payload, 'random.bin'), crypto.randomBytes(3 * 1024 * 1024));
  return wimFrom(path.join(dir, 'sources', 'install.wim'), payload);
}

async function installUsbOnStandIn(root: string, tmp: string, plat: string, engine: Engine, out: Map<string, string>, opts: { elevated: boolean }, isRoot: boolean, cleanups: (() => void)[]): Promise<void> {
  section('Windows install USB: written to a stand-in stick from a stand-in Windows ISO');
  const isoDir = path.join(tmp, 'iso-tree');
  const iso = path.join(tmp, 'Win11_test_English_x64.iso');
  const staging = path.join(tmp, 'staging');
  fs.mkdirSync(staging, { recursive: true });
  fs.writeFileSync(path.join(staging, 'autounattend.xml'), buildUnattend({ account: { kind: 'local', name: 'Ann', changeAtFirstSignIn: true }, skipPrivacy: true, uiLanguage: 'en-US', locale: 'en-US', keyboard: '0409:00000409', timeZone: 'Pacific Standard Time', noBloat: true, win11Bypass: false }));
  fs.mkdirSync(path.join(staging, '$WinPEDriver$', '01-test'), { recursive: true });
  fs.writeFileSync(path.join(staging, '$WinPEDriver$', '01-test', 'test.inf'), '[Version]\r\nClass=Net\r\n');
  const size = 600 * 1024 * 1024;
  if (plat === 'linux') {
    const asRoot = (cmd: string) => sh(isRoot ? 'sh' : 'sudo', isRoot ? ['-c', cmd] : ['-n', 'sh', '-c', cmd]);
    const mkiso = has('xorriso') ? 'xorriso -as mkisofs' : has('genisoimage') ? 'genisoimage' : has('mkisofs') ? 'mkisofs' : '';
    if (!mkiso || !has('wimlib-imagex') || !has('parted') || !has('mkfs.vfat') || !has('losetup') || !loops()) return console.log('  xorriso or genisoimage, wimlib, parted, dosfstools or loop devices are missing here; skipped');
    if (!fakeIsoTree(isoDir, (into, src) => sh('wimlib-imagex', ['capture', src, into, 'test', '--compress=none']).code === 0)) return fail('wimlib could not make the stand-in install.wim');
    if (sh('sh', ['-c', `${mkiso} -quiet -iso-level 3 -J -R -o '${iso}' '${isoDir}'`]).code !== 0) return fail('the stand-in ISO could not be made');
    const backing = path.join(tmp, 'stick.bin');
    fs.writeFileSync(backing, Buffer.from('MENDKIT-MARKER'));
    fs.truncateSync(backing, size);
    const dev = asRoot(`losetup -P -f --show '${backing}'`).out.trim();
    if (!dev) return fail('no loop device for the stand-in stick');
    const mnt = path.join(tmp, 'stick-mnt');
    cleanups.push(() => asRoot(`umount '${mnt}' 2>/dev/null; losetup -d ${dev}`));
    const name = dev.slice(5);
    const model = sh('sh', ['-c', `cat /sys/block/${name}/device/model 2>/dev/null | sed 's/ *$//'`]).out.trim();
    const w = { disk: dev, expect: { size, model, serial: '' }, iso, staging, label: 'WININSTALL', uiLanguage: 'en-US', splitAbove: 1024 * 1024, splitMb: 1, testBus: 'loop' };
    // The fingerprint no longer matches (another drive took this name): nothing is erased.
    const wrong = await engine.runSteps('winusb-test', 'Install USB, wrong drive', 'command', [{ id: 'winusb-write', name: 'wrong drive', description: '', exec: 'sh', args: ['-c', linuxWriteScript({ ...w, expect: { ...w.expect, size: size + 512 } })], admin: true, literalArgs: true }], opts);
    if (wrong.steps[0].status === 'ok' || !/Nothing was erased/.test(out.get('winusb-write') ?? '') || !fs.readFileSync(backing).subarray(0, 14).equals(Buffer.from('MENDKIT-MARKER'))) fail('a stick whose size no longer matched was erased');
    else console.log('  a stick whose size no longer matches is refused, and nothing on it changed');
    const good = await engine.runSteps('winusb-test', 'Install USB', 'command', [{ id: 'winusb-write', name: 'write', description: '', exec: 'sh', args: ['-c', linuxWriteScript(w)], admin: true, literalArgs: true, timeoutMinutes: 20 }], opts);
    const text = out.get('winusb-write') ?? '';
    if (good.steps[0].status !== 'ok' || !/Finished/.test(text)) return fail(`the install USB was not written: ${text.slice(-800)}`);
    fs.mkdirSync(mnt, { recursive: true });
    asRoot(`mount -o ro ${dev}p1 '${mnt}'`);
    const files = sh('sh', ['-c', `cd '${mnt}' && find . -type f | sort`]).out;
    const pieces = files.split('\n').filter((f) => /sources\/install\d*\.swm$/.test(f)).length;
    const label = sh('sh', ['-c', `lsblk -no LABEL,FSTYPE ${dev}p1`]).out.trim();
    asRoot(`umount '${mnt}'`);
    console.log(`  ${text.split('\n').filter((l) => /^STEP|Checked|pieces/.test(l)).join(' | ')}`);
    if (!/autounattend\.xml/.test(files) || !/setup\.exe/.test(files) || /install\.wim/.test(files) || pieces < 2 || !/\$WinPEDriver\$\/01-test\/test\.inf/.test(files)) fail(`the stick holds the wrong files (split pieces ${pieces}): ${files}`);
    if (!/WININSTALL\s+vfat/.test(label)) fail(`the stick is not a FAT32 drive named WININSTALL: ${label}`);
    else console.log(`  FAT32 stick: answer file, drivers, Windows files, install.wim split into ${pieces} pieces`);
    return;
  }
  if (plat === 'darwin') {
    if (!fakeIsoTree(isoDir, (into) => (fs.writeFileSync(into, crypto.randomBytes(2 * 1024 * 1024)), true))) return;
    if (sh('hdiutil', ['makehybrid', '-iso', '-joliet', '-o', iso, isoDir]).code !== 0) return fail('the stand-in ISO could not be made');
    const img = path.join(tmp, 'stick.dmg');
    if (sh('hdiutil', ['create', '-size', '600m', '-layout', 'NONE', '-type', 'UDIF', img]).code !== 0) return fail('the stand-in stick could not be made');
    const a = sh('hdiutil', ['attach', '-nomount', img]);
    const disk = /^\/dev\/(disk\d+)/m.exec(a.out)?.[1];
    if (!disk) return fail(`the stand-in stick did not attach: ${a.out}`);
    cleanups.push(() => sh('hdiutil', ['detach', `/dev/${disk}`, '-force']));
    const info = sh('diskutil', ['info', disk]).out;
    const bytes = Number(/\((\d+) Bytes\)/.exec(info)?.[1] ?? 0);
    const w = { disk, expect: { size: bytes, model: '', serial: '' }, iso, staging, label: 'WININSTALL', uiLanguage: 'en-US', testBus: 'disk image' };
    const wrong = await engine.runSteps('winusb-test', 'Install USB, wrong drive', 'command', [{ id: 'winusb-write', name: 'wrong drive', description: '', exec: 'sh', args: ['-c', macWriteScript({ ...w, expect: { ...w.expect, size: bytes + 512 } })], admin: true, literalArgs: true }], opts);
    if (wrong.steps[0].status === 'ok' || !/Nothing was erased/.test(out.get('winusb-write') ?? '')) fail('a stick whose size no longer matched was erased');
    else console.log('  a stick whose size no longer matches is refused');
    const good = await engine.runSteps('winusb-test', 'Install USB', 'command', [{ id: 'winusb-write', name: 'write', description: '', exec: 'sh', args: ['-c', macWriteScript(w)], admin: true, literalArgs: true, timeoutMinutes: 20 }], opts);
    const text = out.get('winusb-write') ?? '';
    console.log(`  ${text.split('\n').filter((l) => /^STEP|Checked|Finished/.test(l)).join(' | ')}`);
    if (good.steps[0].status !== 'ok' || !/Checked: \d+ Windows files/.test(text)) fail(`the install USB was not written on the disk image: ${text.slice(-800)}`);
    return;
  }
  // Windows: a VHD stands in for the stick, an IMAPI-made ISO for Windows media, and DISM makes and splits install.wim.
  const vhd = path.join(tmp, 'stick.vhd');
  const dp = path.join(tmp, 'dp.txt');
  const ok = fakeIsoTree(isoDir, (into, src) => sh('dism.exe', ['/English', '/Capture-Image', `/ImageFile:${into}`, `/CaptureDir:${src}`, '/Name:test', '/Compress:none'], { timeout: 300000 }).code === 0);
  if (!ok) return fail('DISM could not make the stand-in install.wim');
  const mk = `$ErrorActionPreference='Stop'
if (-not ('MkIso' -as [type])) { Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices; using System.Runtime.InteropServices.ComTypes;
public static class MkIso { public static void Save(object s, string path) { IStream i = (IStream)s; using (var f = File.Create(path)) { byte[] b = new byte[65536]; IntPtr p = Marshal.AllocHGlobal(4); try { while (true) { i.Read(b, b.Length, p); int n = Marshal.ReadInt32(p); if (n <= 0) break; f.Write(b, 0, n); } } finally { Marshal.FreeHGlobal(p); } } } }
'@ -Language CSharp }
$fsi = New-Object -ComObject IMAPI2FS.MsftFileSystemImage
$fsi.FileSystemsToCreate = 7
$fsi.VolumeName = 'WINTEST'
$fsi.Root.AddTree('${isoDir.replace(/'/g, "''")}', $false)
[MkIso]::Save($fsi.CreateResultImage().ImageStream, '${iso.replace(/'/g, "''")}')
'ok'`;
  const isoMade = sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', mk], { timeout: 180000 });
  if (!fs.existsSync(iso) || fs.statSync(iso).size < 1024 * 1024) return fail(`the stand-in ISO could not be made: ${isoMade.out}${isoMade.err}`);
  fs.writeFileSync(dp, `create vdisk file="${vhd}" maximum=600 type=expandable\nselect vdisk file="${vhd}"\nattach vdisk\n`);
  const made = sh('diskpart.exe', ['/s', dp], { timeout: 120000 });
  cleanups.push(() => {
    // Detach the stand-in stick; diskpart only if Windows' own dismount left it attached.
    const left = sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Dismount-DiskImage -ImagePath '${vhd.replace(/'/g, "''")}' | Out-Null; (Get-DiskImage -ImagePath '${vhd.replace(/'/g, "''")}').Attached`]).out.trim();
    if (left !== 'False') {
      fs.writeFileSync(dp, `select vdisk file="${vhd}"\ndetach vdisk\n`);
      sh('diskpart.exe', ['/s', dp]);
    }
  });
  const d = JSON.parse(sh('powershell.exe', ['-NoProfile', '-Command', `Get-Disk | Where-Object { $_.Location -like '*stick.vhd*' } | Select-Object Number,FriendlyName,SerialNumber,Size,BusType | ConvertTo-Json -Compress`]).out.trim() || 'null');
  if (!d || d.Number === undefined) return fail(`the stand-in stick (VHD) did not attach: ${made.out}`);
  const w = { disk: String(d.Number), expect: { size: Number(d.Size), model: String(d.FriendlyName), serial: String(d.SerialNumber ?? '').trim() }, iso, staging, label: 'WININSTALL', uiLanguage: 'en-US', splitAbove: 1024 * 1024, splitMb: 1, testBus: String(d.BusType) };
  const script = (x: typeof w) => {
    const f = path.join(tmp, `write-${Date.now()}.ps1`);
    fs.writeFileSync(f, windowsWriteScript(x));
    return f;
  };
  const wrong = await engine.runSteps('winusb-test', 'Install USB, wrong drive', 'command', [{ id: 'winusb-write', name: 'wrong drive', description: '', exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script({ ...w, expect: { ...w.expect, serial: 'NOT-THIS-ONE' } })], admin: true, literalArgs: true }], opts);
  const still = sh('powershell.exe', ['-NoProfile', '-Command', `(Get-Disk -Number ${d.Number}).PartitionStyle`]).out.trim();
  if (wrong.steps[0].status === 'ok' || !/Nothing was erased/.test(out.get('winusb-write') ?? '') || still !== 'RAW') fail(`a stick whose serial no longer matched was touched (${still})`);
  else console.log('  a stick whose serial no longer matches is refused, and it is still untouched');
  const good = await engine.runSteps('winusb-test', 'Install USB', 'command', [{ id: 'winusb-write', name: 'write', description: '', exec: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script(w)], admin: true, literalArgs: true, timeoutMinutes: 20 }], opts);
  const text = out.get('winusb-write') ?? '';
  console.log(`  ${text.split(/\r?\n/).filter((l) => /^STEP|Checked|pieces|Finished/.test(l)).join(' | ')}`);
  if (good.steps[0].status !== 'ok' || !/Finished\. The stick is drive ([A-Z]):/.test(text)) return fail(`the install USB was not written to the VHD: ${text.slice(-1200)}`);
  const letter = /Finished\. The stick is drive ([A-Z]):/.exec(text)![1];
  const fsInfo = sh('powershell.exe', ['-NoProfile', '-Command', `(Get-Volume -DriveLetter ${letter}).FileSystem`]).out.trim();
  const swm = fs.readdirSync(`${letter}:\\sources`).filter((f) => /^install\d*\.swm$/i.test(f)).length;
  if (fsInfo !== 'FAT32' || swm < 2 || fs.existsSync(`${letter}:\\sources\\install.wim`) || !fs.existsSync(`${letter}:\\autounattend.xml`) || !fs.existsSync(`${letter}:\\$WinPEDriver$\\01-test\\test.inf`)) fail(`the stick is not right: ${fsInfo}, ${swm} pieces`);
  else console.log(`  FAT32 stick on the VHD: answer file, drivers, install.wim split by DISM into ${swm} pieces`);
}
