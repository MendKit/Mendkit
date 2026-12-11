import { app, BrowserWindow, dialog, ipcMain } from 'electron';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ddrescueStep, imageNames, imagingProblems, mapReadout, parseMapfile, readoutWords, size } from '../engine/ddrescue';
import { DiskFacts, diskFingerprint, diskLine } from '../engine/disks';
import { readOnlyOptions } from '../engine/rescueusb';
import { ActionStep, Engine } from '../engine/runner';
import { CommandDef, RunSummary } from '../engine/types';
import { diskOfPath, listDisks, onPathPosix, systemDiskId } from './diskprobe';
import { scriptsDir } from './paths';
import { isElevated } from './system';

/**
 * Failing drive: image first. Copies a failing drive with GNU ddrescue to an image file on another drive (or,
 * typed-confirmed, straight onto a replacement drive), with a map file so it can stop and carry on, then opens
 * the image read-only to copy files from it. Linux (including the Rescue USB) and macOS; on Windows ddrescue is
 * not available, so the screen sends the technician to the Rescue USB and can still read a map and search an image.
 */

const run = (cmd: string, args: string[], timeout = 60000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}` })));

export function findDdrescue(): string | null {
  if (process.platform === 'win32') return null;
  return onPathPosix('ddrescue');
}

/** The device ddrescue reads: the raw device on a Mac (much faster), the disk itself on Linux. */
const deviceOf = (d: DiskFacts) => (process.platform === 'darwin' ? `/dev/r${d.id}` : d.id);

/** A mounted partition of the drive holds a Windows installation, people's folders or a MendKit backup. */
function holdsPeoplesData(d: DiskFacts): boolean {
  return d.parts.some((p) => {
    const root = process.platform === 'win32' ? (p.mount ? `${p.mount}\\` : '') : p.mount;
    if (!root) return false;
    try {
      return fs.existsSync(path.join(root, 'Windows', 'System32')) || fs.existsSync(path.join(root, 'Users')) || fs.existsSync(path.join(root, 'home')) || fs.readdirSync(root).some((n) => /^MendKit-Backup/i.test(n));
    } catch {
      return false;
    }
  });
}

export function registerImaging(ctx: { engine: Engine; getWin: () => BrowserWindow | null; rescue: () => boolean; keepPaths: () => string[] }): void {
  const { engine } = ctx;
  let disks: DiskFacts[] = [];
  let shown = new Map<string, string>();
  const opened: { image: string; how: 'loop' | 'hdiutil'; dev: string; dirs: string[] }[] = [];

  const refresh = async () => {
    disks = await listDisks(scriptsDir());
    shown = new Map(disks.map((d) => [d.id, diskFingerprint(d)]));
    return disks;
  };

  ipcMain.handle('image2-info', async () => {
    const list = await refresh();
    const sys = await systemDiskId(scriptsDir()).catch(() => null);
    return {
      platform: process.platform,
      elevated: isElevated(),
      rescue: ctx.rescue(),
      ddrescue: findDdrescue(),
      supported: process.platform !== 'win32',
      why: process.platform === 'win32' ? 'GNU ddrescue does not run on Windows. Start the computer (or one with the failing drive connected) from the MendKit Rescue USB, and image it there. Back on Windows, this screen can read the result and search the image.' : '',
      system: sys,
      disks: list.map((d) => ({ id: d.id, line: diskLine(d), size: d.size, system: d.system || d.id === sys, failing: !!d.health?.failing, warning: !!d.health?.warning, reasons: d.health?.reasons ?? [], removable: d.removable, fingerprint: diskFingerprint(d) })),
    };
  });

  ipcMain.handle('image2-pick-folder', async () => {
    const r = process.env.MENDKIT_TEST_PICK ? { canceled: false, filePaths: [process.env.MENDKIT_TEST_PICK] } : await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose a folder on a different drive for the image', properties: ['openDirectory', 'createDirectory'] });
    if (r.canceled || !r.filePaths[0]) return null;
    const dir = r.filePaths[0];
    let free = 0;
    try {
      const st = fs.statfsSync(dir);
      free = st.bavail * st.bsize;
    } catch {
      /* unknown */
    }
    return { dir, free, disk: await diskOfPath(dir).catch(() => null) };
  });

  /** What will happen: names of the image and map, whether it carries on from an earlier copy, and any reason it cannot. */
  const plan = async (o: { source: string; dir?: string; target?: string }) => {
    const src = disks.find((d) => d.id === String(o.source));
    if (!src) throw new Error('Choose the failing drive again.');
    const sys = await systemDiskId(scriptsDir()).catch(() => '');
    const toDrive = !!o.target;
    const target = toDrive ? disks.find((d) => d.id === String(o.target)) : undefined;
    if (toDrive && !target) throw new Error('Choose the replacement drive again.');
    const names = toDrive ? { image: deviceOf(target!), map: path.join(app.getPath('userData'), 'imaging', imageNames(src.name, src.serial, '').map.replace(/^\//, '')) } : imageNames(src.name, src.serial, String(o.dir), process.platform === 'win32' ? 'win32' : 'posix');
    let mapText: string | null = null;
    try {
      mapText = fs.readFileSync(names.map, 'utf8');
    } catch {
      /* first run */
    }
    const map = mapText ? parseMapfile(mapText) : null;
    let free = 0;
    if (!toDrive) {
      try {
        const st = fs.statfsSync(String(o.dir));
        free = st.bavail * st.bsize;
      } catch {
        /* unknown */
      }
    }
    const destDisk = toDrive ? target!.id : await diskOfPath(String(o.dir)).catch(() => '');
    const problems = imagingProblems({ sourceDisk: src.id, destDisk: destDisk ?? '', systemDisk: sys ?? '', sourceSize: src.size, destFree: free, toDrive, destSize: target?.size, mapCommandLine: map?.commandLine, source: deviceOf(src), resuming: !!map });
    if ((src.system || src.id === sys) && !ctx.rescue()) problems.push('This is the drive the computer is running from. Image it from the MendKit Rescue USB instead, so nothing writes to it while it is copied.');
    if (toDrive && target!.system) problems.push('MendKit never writes over the drive the system runs from.');
    if (toDrive) {
      // Never the drive MendKit runs from or keeps its data on (a Technician USB, or the Rescue USB in rescue mode).
      const keep = [...ctx.keepPaths(), ...(ctx.rescue() ? ['/run/mendkit-stick'] : [])];
      for (const k of keep) {
        if ((await diskOfPath(k).catch(() => null)) === target!.id) {
          problems.push('The replacement drive holds MendKit itself or its data (the Technician or Rescue USB). Choose another drive.');
          break;
        }
      }
      if (holdsPeoplesData(target!)) problems.push('The replacement drive holds a Windows installation, people\'s folders or a MendKit backup. A replacement drive is erased: choose an empty or new drive.');
    }
    const readout = map ? mapReadout(map, src.size) : null;
    return { src, target, names, map, problems, readout, words: readout ? readoutWords(readout) : null };
  };
  ipcMain.handle('image2-plan', async (_e, o: { source: string; dir?: string; target?: string }) => {
    const p = await plan(o);
    return { image: p.names.image, map: p.names.map, resuming: !!p.map, problems: p.problems, readout: p.readout, words: p.words };
  });

  ipcMain.handle('image2-run', async (_e, o: { source: string; dir?: string; target?: string; pass: number; confirm?: string; fingerprint?: string }): Promise<RunSummary> => {
    const toDrive = !!o.target;
    // Copying onto a whole drive destroys what is on it: the typed word, and the drive checked again now.
    if (toDrive && String(o.confirm) !== 'ERASE') throw new Error('Type ERASE to confirm. Everything on the replacement drive will be replaced.');
    const dd = findDdrescue();
    if (!dd) throw new Error(process.platform === 'win32' ? 'ddrescue does not run on Windows. Use the MendKit Rescue USB.' : 'GNU ddrescue is not installed. Install it from Tools first.');
    const before = new Map(shown);
    await refresh();
    if (toDrive) {
      const t = disks.find((d) => d.id === String(o.target));
      if (!t || before.get(t.id) !== diskFingerprint(t) || String(o.fingerprint) !== diskFingerprint(t)) throw new Error('The drives have changed since the list was shown, so nothing was written. Choose the replacement drive again from the new list.');
    }
    const src = disks.find((d) => d.id === String(o.source));
    if (!src || before.get(src.id) !== diskFingerprint(src)) throw new Error('The failing drive is no longer the one that was shown. Choose it again.');
    const p = await plan(o);
    if (p.problems.length) throw new Error(p.problems.join(' '));
    fs.mkdirSync(path.dirname(p.names.map), { recursive: true });
    const pass = o.pass === 2 ? 2 : 1;
    const owner = process.platform === 'win32' ? undefined : { uid: os.userInfo().uid, gid: os.userInfo().gid };
    const label = src.name;
    const step: CommandDef = ddrescueStep(process.platform, dd, { source: deviceOf(src), dest: p.names.image, map: p.names.map, pass, toDrive, expect: toDrive ? { size: p.target!.size, model: p.target!.name, serial: p.target!.serial } : undefined }, label, owner);
    const steps: CommandDef[] = [];
    if (toDrive) {
      step.safety = { level: 'remove', warn: `Replaces everything on ${diskLine(p.target!)} with a copy of the failing drive.`, undo: 'Cannot be undone: what was on the replacement drive is gone.' };
      // Release the replacement drive's partitions first, so nothing else writes to it during the copy.
      const t = p.target!;
      steps.push(process.platform === 'darwin'
        ? { id: 'ddrescue-release', name: 'Release the replacement drive', description: '', exec: 'diskutil', args: ['unmountDisk', `/dev/${t.id}`], admin: false, typicalMinutes: 1, friendly: { title: 'Drive released', ok: 'The replacement drive was released.', problem: 'The replacement drive is in use and could not be released.' } }
        : { id: 'ddrescue-release', name: 'Release the replacement drive', description: '', exec: 'sh', args: ['-c', `for m in $(lsblk -nrpo PATH '${t.id}' | tail -n +2); do umount "$m" 2>/dev/null; done; true`], admin: true, literalArgs: true, typicalMinutes: 1, friendly: { title: 'Drive released', ok: 'The replacement drive was released.', problem: 'The replacement drive could not be released.' } });
    }
    const readout: ActionStep = {
      id: 'ddrescue-readout',
      name: 'How much was read',
      admin: false,
      ok: 'Readout written.',
      problem: 'The map could not be read.',
      notes: [
        { pattern: 'Readout \\(good\\): (.+)', level: 'good', message: '$1' },
        { pattern: 'Readout \\(attention\\): (.+)', level: 'attention', message: '$1' },
        { pattern: 'Readout \\(problem\\): (.+)', level: 'problem', message: '$1' },
      ],
      action: async (write) => {
        const m = parseMapfile(fs.readFileSync(p.names.map, 'utf8'));
        if (!m) return { ok: false, note: 'The map file could not be read.' };
        const w = readoutWords(mapReadout(m, src.size));
        write(`Readout (${w.level}): ${w.text} Image: ${p.names.image}. Map: ${p.names.map}.\n`);
        return { ok: true };
      },
    };
    // ddrescue's own screen is not readable in a log: the map is read every few seconds for progress instead.
    const timer = setInterval(() => {
      try {
        const m = parseMapfile(fs.readFileSync(p.names.map, 'utf8'));
        if (!m) return;
        const r = mapReadout(m, src.size);
        engine.emit('event', { type: 'output', text: `${r.percent.toFixed(2)}%  read ${size(r.rescued)} of ${size(r.total)}, bad ${size(r.bad)} in ${r.badAreas} area${r.badAreas === 1 ? '' : 's'}\n` });
      } catch {
        /* not written yet */
      }
    }, 5000);
    try {
      return await engine.runSteps('image-failing-drive', `Image a failing drive: ${label} (pass ${pass})`, 'command', [...steps, step, readout], { elevated: isElevated() });
    } finally {
      clearInterval(timer);
    }
  });

  /** Reads any map file the technician points at, for example one made on the Rescue USB. */
  ipcMain.handle('image2-readout', async () => {
    const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the ddrescue map file', properties: ['openFile'], filters: [{ name: 'ddrescue map', extensions: ['ddrescue-map', 'map', 'log'] }, { name: 'All files', extensions: ['*'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const m = parseMapfile(fs.readFileSync(r.filePaths[0], 'utf8'));
    if (!m) throw new Error('That file is not a ddrescue map.');
    const rd = mapReadout(m);
    return { file: r.filePaths[0], readout: rd, words: readoutWords(rd), command: m.commandLine };
  });

  /** Opens an image read-only, so its files can be copied (Copy from an old drive) or searched. */
  ipcMain.handle('image2-open', async () => {
    const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the disk image to open read-only', properties: ['openFile'], filters: [{ name: 'Disk images', extensions: ['img', 'dd', 'raw'] }, { name: 'All files', extensions: ['*'] }] });
    if (r.canceled || !r.filePaths[0]) return null;
    const image = r.filePaths[0];
    if (process.platform === 'win32') throw new Error('Windows cannot open a raw disk image by itself. Search it with Recover deleted files (From a disk image), or open it on the Rescue USB or a Mac.');
    if (process.platform === 'darwin') {
      const a = await run('hdiutil', ['attach', '-readonly', '-nobrowse', '-imagekey', 'diskimage-class=CRawDiskImage', image], 120000);
      const dev = /^(\/dev\/disk\d+)\s/m.exec(a.out)?.[1];
      if (!a.ok || !dev) throw new Error('macOS could not open the image.');
      const dirs = [...a.out.matchAll(/\t(\/Volumes\/[^\n]+)$/gm)].map((m) => m[1].trim());
      opened.push({ image, how: 'hdiutil', dev, dirs });
      return { image, dirs, note: dirs.length ? 'Opened read-only. Use Migrate, Copy from an old drive, and choose the folder below.' : 'The image opened, but macOS could not read any of its partitions (NTFS and Linux partitions need the Rescue USB or a Linux computer).' };
    }
    // A private folder of MendKit's own (not a name anyone could guess and plant in /tmp before the root script writes there).
    const base = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-image-')), 'open');
    const qb = `'${base.replace(/'/g, `'\\''`)}'`;
    const opts = ['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'ntfs', 'vfat', 'exfat', 'hfsplus'].map((f) => `${f}) o='${readOnlyOptions(f)!.options}'; t='${readOnlyOptions(f)!.type}';;`).join(' ');
    const script = [
      `l=$(losetup -r -P -f --show '${image.replace(/'/g, `'\\''`)}') || { echo "The image could not be opened."; exit 1; }`,
      'blockdev --setro "$l"',
      'udevadm settle 2>/dev/null; sleep 1',
      `mkdir -p ${qb}`,
      `echo "LOOP $l" > ${qb}.txt`,
      'for p in $(lsblk -nrpo PATH "$l" | tail -n +2) "$l"; do',
      '  f=$(lsblk -nro FSTYPE "$p" | head -n 1); [ -n "$f" ] || continue',
      `  case "$f" in ${opts} *) continue;; esac`,
      `  d=${qb}/$(basename "$p"); mkdir -p "$d"`,
      '  if mount -t "$t" -o "$o" "$p" "$d" 2>/dev/null || { [ "$f" = ntfs ] && ntfs-3g -o ro "$p" "$d" 2>/dev/null; }; then echo "DIR $d" >> ' + `${qb}.txt; echo "Opened $p ($f) read-only at $d"; else rmdir "$d"; fi`,
      'done',
      `chmod 644 ${qb}.txt`,
    ].join('\n');
    const def: CommandDef = { id: 'image-open', name: 'Open the image read-only', description: '', exec: 'sh', args: ['-c', script], admin: true, literalArgs: true, typicalMinutes: 1, friendly: { title: 'Image opened', ok: 'The image is open read-only.', problem: 'The image could not be opened.' } };
    const s = await engine.runSteps('image-open', 'Open a disk image read-only', 'command', [def], { elevated: isElevated() });
    let lines: string[] = [];
    try {
      lines = fs.readFileSync(`${base}.txt`, 'utf8').split('\n');
    } catch {
      /* failed */
    }
    const dev = lines.find((l) => l.startsWith('LOOP '))?.slice(5) ?? '';
    const dirs = lines.filter((l) => l.startsWith('DIR ')).map((l) => l.slice(4));
    if (dev) opened.push({ image, how: 'loop', dev, dirs });
    return { image, dirs, summary: s, note: dirs.length ? 'Opened read-only. Use Migrate, Copy from an old drive, and choose the folder below.' : 'No partition in the image could be opened. Search it with Recover deleted files (From a disk image) instead.' };
  });

  ipcMain.handle('image2-close', async () => {
    const steps: CommandDef[] = [];
    for (const o of opened.splice(0)) {
      if (o.how === 'hdiutil') await run('hdiutil', ['detach', o.dev, '-force']);
      else steps.push({ id: 'image-close', name: `Close ${path.basename(o.image)}`, description: '', exec: 'sh', args: ['-c', `${o.dirs.map((d) => `umount '${d}' 2>/dev/null; rmdir '${d}' 2>/dev/null;`).join(' ')} losetup -d '${o.dev}'; true`], admin: true, literalArgs: true, typicalMinutes: 1, friendly: { title: 'Image closed', ok: 'The image was closed.', problem: 'The image could not be closed; restart to release it.' } });
    }
    return steps.length ? engine.runSteps('image-close', 'Close disk images', 'command', steps, { elevated: isElevated() }) : null;
  });
}
