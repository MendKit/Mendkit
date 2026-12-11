import { app, BrowserWindow, dialog, ipcMain, net } from 'electron';
import { execFile, spawn } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { copyHive } from '../engine/olddrive';
import { Hive } from '../engine/regf';
import { bitlockerUnlockArgs, clamavSteps, injectionArchive, memtesterSize, memtesterStep, mountStep, offlineWindowsInfo, RESCUE_LAUNCHER, rescueLayout, rescueReadme, RescuePart, untar, validRecoveryKey, INJECTION_DIR } from '../engine/rescueusb';
import { ActionStep, Engine } from '../engine/runner';
import { requireConfirmed } from '../engine/safety';
import { CommandDef, RunSummary } from '../engine/types';
import { linuxDiskOf, lsblkJson, onPathPosix } from './diskprobe';
import { isElevated, powershellScript } from './system';

/**
 * The MendKit Rescue USB: built on the technician's computer onto a Ventoy stick (SystemRescue from its own
 * site, the MendKit AppImage from MendKit's releases, checked against its SHA-256, and the small starter), and
 * rescue mode, which is MendKit started from that stick on a computer that will not start.
 */

const run = (cmd: string, args: string[], timeout = 30000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => resolve({ ok: !err, out: `${stdout}${stderr}` })));
const sha256File = (f: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(f).on('data', (d) => h.update(d)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });

export const inRescueMode = (): boolean => process.argv.includes('--rescue');

export function registerRescue(ctx: { engine: Engine; getWin: () => BrowserWindow | null; bucket: string }): void {
  const { engine } = ctx;
  let stick: { dir: string; free: number; fs: string; ventoy: boolean } | null = null;
  let iso: { path: string; name: string; size: number } | null = null;
  let stop = false;

  // ---------- Building the stick ----------

  const findIsos = () => {
    const out: { path: string; name: string; size: number }[] = [];
    for (const d of [app.getPath('downloads'), path.join(os.homedir(), 'Downloads')]) {
      try {
        for (const n of fs.readdirSync(d)) if (/^systemrescue.*\.iso$/i.test(n)) out.push({ path: path.join(d, n), name: n, size: fs.statSync(path.join(d, n)).size });
      } catch {
        /* no folder */
      }
    }
    return out.filter((x, i) => out.findIndex((y) => y.path === x.path) === i).sort((a, b) => b.name.localeCompare(a.name));
  };
  const selfAppImage = () => {
    const a = process.env.APPIMAGE;
    return a && fs.existsSync(a) && /^MendKit-[\d.]+-x86_64\.AppImage$/.test(path.basename(a)) ? a : null;
  };

  ipcMain.handle('rescue-info', () => {
    const isos = findIsos();
    if (!iso && isos[0]) iso = isos[0];
    return { platform: process.platform, version: app.getVersion(), appImage: selfAppImage() ? 'this copy' : 'download', isos, iso, stick };
  });

  ipcMain.handle('rescue-pick-iso', async () => {
    const r = await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the SystemRescue ISO you downloaded', defaultPath: app.getPath('downloads'), properties: ['openFile'], filters: [{ name: 'ISO', extensions: ['iso'] }] });
    if (r.canceled || !r.filePaths[0]) return iso;
    iso = { path: r.filePaths[0], name: path.basename(r.filePaths[0]), size: fs.statSync(r.filePaths[0]).size };
    return iso;
  });

  /** SHA-256 of the ISO, to compare with the one on SystemRescue's download page. */
  ipcMain.handle('rescue-iso-hash', async () => (iso ? sha256File(iso.path) : null));

  ipcMain.handle('rescue-pick-stick', async () => {
    const r = process.env.MENDKIT_TEST_USB ? { canceled: false, filePaths: [process.env.MENDKIT_TEST_USB] } : await dialog.showOpenDialog(ctx.getWin()!, { title: 'Choose the Ventoy USB stick', properties: ['openDirectory'] });
    if (r.canceled || !r.filePaths[0]) return stick;
    const dir = r.filePaths[0];
    let free = 0;
    try {
      const st = fs.statfsSync(dir);
      free = st.bavail * st.bsize;
    } catch {
      /* unknown */
    }
    let label = path.basename(dir);
    let fsName = '';
    if (process.platform === 'win32') {
      const v = await powershellScript(`Get-Volume -DriveLetter '${dir.slice(0, 1).replace(/[^A-Za-z]/g, '')}' | Select-Object FileSystemLabel,FileSystem | ConvertTo-Json -Compress`);
      label = String(v?.FileSystemLabel ?? '');
      fsName = String(v?.FileSystem ?? '');
    } else {
      const f = await run(process.platform === 'darwin' ? 'sh' : 'findmnt', process.platform === 'darwin' ? ['-c', `diskutil info "$(df -P '${dir.replace(/'/g, '')}' | tail -1 | cut -d' ' -f1)" | sed -n 's/^ *File System Personality: *//p'`] : ['-no', 'FSTYPE', '-T', dir]);
      fsName = f.out.trim();
    }
    stick = { dir, free, fs: fsName, ventoy: /^ventoy$/i.test(label) || fs.existsSync(path.join(dir, 'ventoy')) };
    return stick;
  });

  const layout = () => {
    if (!stick || !iso) throw new Error('Choose the Ventoy stick and the SystemRescue ISO first.');
    const self = selfAppImage();
    let existing: string | null = null;
    try {
      existing = fs.readFileSync(path.join(stick.dir, 'ventoy', 'ventoy.json'), 'utf8');
    } catch {
      /* none yet */
    }
    const isoOn = path.join(stick.dir, iso.name);
    return rescueLayout({ root: stick.dir, ventoy: stick.ventoy, isoName: iso.name, isoSize: iso.size, isoThere: fs.existsSync(isoOn) && fs.statSync(isoOn).size === iso.size, appImageName: self ? path.basename(self) : `MendKit-${app.getVersion()}-x86_64.AppImage`, appImageSize: self ? fs.statSync(self).size : 160e6, free: stick.free, fs: stick.fs, existingVentoyJson: existing });
  };
  ipcMain.handle('rescue-plan', () => layout());

  ipcMain.handle('rescue-cancel', () => {
    stop = true;
    engine.cancel();
  });

  ipcMain.handle('rescue-build', async (): Promise<RunSummary> => {
    const plan = layout();
    if (plan.problems.length) throw new Error(plan.problems.join(' '));
    const dir = stick!.dir;
    const theIso = iso!;
    stop = false;
    const mk = path.join(dir, 'MendKit');
    let appImageName = '';
    const copyFile = async (from: string | Readable, to: string, total: number, write: (t: string) => void, signal: AbortSignal) => {
      const part = `${to}.mendkit-part`;
      let done = 0;
      let last = 0;
      const src = typeof from === 'string' ? fs.createReadStream(from, { highWaterMark: 4 * 1024 * 1024 }) : from;
      src.on('data', (d: Buffer) => {
        done += d.length;
        if (stop || signal.aborted) src.destroy(new Error('Cancelled'));
        if (Date.now() - last > 1500) {
          last = Date.now();
          write(`${total ? ((done / total) * 100).toFixed(1) : '?'}%  ${(done / 1e9).toFixed(2)} GB copied\n`);
        }
      });
      try {
        await pipeline(src, fs.createWriteStream(part));
        fs.renameSync(part, to);
      } catch (err) {
        fs.rmSync(part, { force: true });
        throw err;
      }
    };
    const steps: ActionStep[] = [];
    if (!fs.existsSync(path.join(dir, theIso.name)) || fs.statSync(path.join(dir, theIso.name)).size !== theIso.size) {
      steps.push({ id: 'rescue-usb-iso', name: `Copy ${theIso.name}`, admin: false, ok: 'SystemRescue is on the stick.', problem: 'SystemRescue could not be copied to the stick.', action: async (write, signal) => {
        // A different file of the same name on the stick is the technician's: never replaced.
        if (fs.existsSync(path.join(dir, theIso.name))) return { ok: false, note: `A different file named ${theIso.name} is already on the stick. Rename or remove it, then build again.` };
        await copyFile(theIso.path, path.join(dir, theIso.name), theIso.size, write, signal);
        return { ok: true, note: `${theIso.name} copied.` };
      } });
    }
    steps.push({ id: 'rescue-usb-app', name: 'Put MendKit for Linux (AppImage) on the stick', admin: false, ok: 'MendKit for Linux is on the stick.', problem: 'MendKit for Linux could not be put on the stick.', action: async (write, signal) => {
      fs.mkdirSync(mk, { recursive: true });
      const self = selfAppImage();
      if (self) {
        appImageName = path.basename(self);
        const to = path.join(mk, appImageName);
        if (fs.existsSync(to) && fs.statSync(to).size === fs.statSync(self).size) return { ok: true, note: `${appImageName} is already on the stick.` };
        if (fs.existsSync(to)) return { ok: false, note: `A different ${appImageName} is already on the stick. Delete it from the stick's MendKit folder, then build again.` };
        await copyFile(self, to, fs.statSync(self).size, write, signal);
        return { ok: true, note: `${appImageName} copied from this computer.` };
      }
      // The same AppImage every Linux user downloads, checked against the SHA-256 published with the release.
      const info = (await (await net.fetch(`${ctx.bucket}/version.json`, { cache: 'no-store' })).json()) as any;
      const f = info?.files?.appimage;
      if (!f?.name || !/^MendKit-[\d.]+-x86_64\.AppImage$/.test(f.name) || !/^[0-9a-f]{64}$/i.test(String(f.sha256))) return { ok: false, note: 'The download information for MendKit\'s AppImage is incomplete. Try again later.' };
      appImageName = f.name;
      const to = path.join(mk, appImageName);
      if (fs.existsSync(to) && (await sha256File(to)) === String(f.sha256).toLowerCase()) return { ok: true, note: `${appImageName} is already on the stick and checks out.` };
      if (fs.existsSync(to)) return { ok: false, note: `${appImageName} on the stick does not match the published one. Delete it from the stick's MendKit folder, then build again.` };
      write(`Downloading ${f.name} (${Math.round(Number(f.size) / 1e6)} MB)...\n`);
      const res = await net.fetch(`${ctx.bucket}/${f.name}`);
      if (!res.ok || !res.body) return { ok: false, note: `The download failed (${res.status}). Check the internet connection.` };
      await copyFile(Readable.fromWeb(res.body as any), to, Number(f.size), write, signal);
      if ((await sha256File(to)) !== String(f.sha256).toLowerCase()) {
        fs.rmSync(to, { force: true });
        return { ok: false, note: 'The downloaded AppImage did not match its published SHA-256, so it was deleted. Try again.' };
      }
      return { ok: true, note: `${appImageName} downloaded and checked (SHA-256).` };
    } });
    steps.push({ id: 'rescue-usb-starter', name: 'Add the starter and Ventoy settings', admin: false, ok: 'The starter is on the stick.', problem: 'The starter could not be written.', action: async (write) => {
      fs.mkdirSync(mk, { recursive: true });
      fs.writeFileSync(path.join(mk, 'mendkit-rescue.txt'), rescueReadme(app.getVersion(), theIso.name));
      fs.writeFileSync(path.join(mk, 'start-mendkit.sh'), RESCUE_LAUNCHER, { mode: 0o755 });
      fs.mkdirSync(path.join(dir, 'ventoy'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'ventoy', 'mendkit-rescue-injection.tar.gz'), injectionArchive());
      const vj = path.join(dir, 'ventoy', 'ventoy.json');
      // The technician's own Ventoy settings are kept, and the file as it was is saved beside it first.
      if (fs.existsSync(vj) && !fs.existsSync(`${vj}.mendkit-backup`)) fs.copyFileSync(vj, `${vj}.mendkit-backup`);
      fs.writeFileSync(vj, layout().ventoyJson!);
      write('Ventoy will add the MendKit starter to SystemRescue when it starts.\n');
      return { ok: true };
    } });
    steps.push({ id: 'rescue-usb-check', name: 'Check the stick', admin: false, ok: 'Everything on the stick checks out.', problem: 'Something on the stick is not right.', notes: [{ pattern: 'Checked: (.+)', level: 'good', message: 'Rescue USB ready: $1 Start the broken computer from it and choose SystemRescue; MendKit starts by itself.' }], action: async (write) => {
      const bad: string[] = [];
      if (fs.statSync(path.join(dir, theIso.name)).size !== theIso.size) bad.push('the ISO is the wrong size');
      const app1 = path.join(mk, appImageName);
      if (!appImageName || !fs.existsSync(app1) || fs.statSync(app1).size < 50e6) bad.push('the AppImage is missing or too small');
      const inj = untar(require('zlib').gunzipSync(fs.readFileSync(path.join(dir, 'ventoy', 'mendkit-rescue-injection.tar.gz'))));
      if (!inj.some((e) => e.path === `${INJECTION_DIR}/hook.sh`)) bad.push('the injection archive is damaged');
      const vj = JSON.parse(fs.readFileSync(path.join(dir, 'ventoy', 'ventoy.json'), 'utf8'));
      if (!vj.injection?.some((e: any) => e.image === `/${theIso.name}`)) bad.push('ventoy.json has no entry for SystemRescue');
      if (bad.length) return { ok: false, note: `Not right: ${bad.join('; ')}.` };
      write(`Checked: ${theIso.name}, ${appImageName} and the starter are on the stick.\n`);
      return { ok: true };
    } });
    return engine.runSteps('rescue-usb', 'Build the MendKit Rescue USB', 'command', steps, { elevated: isElevated() });
  });

  // ---------- Rescue mode (MendKit started from the stick, as root, on Linux) ----------

  let parts: RescuePart[] = [];
  const mounts = new Map<string, string>();
  const requireRescue = () => {
    if (!inRescueMode() || process.platform !== 'linux') throw new Error('This works in MendKit Rescue (started from the Rescue USB).');
  };

  ipcMain.handle('rescue-mode', async () => {
    if (!inRescueMode()) return { active: false };
    let j: any = {};
    try {
      j = JSON.parse(await lsblkJson());
    } catch {
      /* none */
    }
    const stickDev = (await run('findmnt', ['-no', 'SOURCE', '/run/mendkit-stick'])).out.trim();
    const stickDisk = stickDev ? await linuxDiskOf(stickDev).catch(() => '') : '';
    parts = [];
    for (const d of j.blockdevices ?? []) {
      if (d.type !== 'disk' || /^\/dev\/(loop|sr|zram)/.test(d.path) || d.path === stickDisk) continue;
      for (const p of d.children ?? []) if (p.type === 'part' && p.fstype) parts.push({ path: p.path, disk: d.path, fs: String(p.fstype), label: String(p.label ?? ''), size: Number(p.size) || 0 });
    }
    const memFree = Math.floor(os.freemem() / 1024 / 1024);
    return {
      active: true,
      root: isElevated(),
      tools: Object.fromEntries(['ddrescue', 'smartctl', 'memtester', 'clamscan', 'cryptsetup', 'dislocker', 'photorec', 'ntfs-3g'].map((t) => [t, !!onPathPosix(t)])),
      memFreeMb: memFree,
      memTestMb: memtesterSize(memFree),
      parts: parts.map((p, i) => ({ ...p, id: `p${i}`, bitlocker: /bitlocker/i.test(p.fs), mounted: mounts.get(p.path) ?? '' })),
    };
  });

  ipcMain.handle('rescue-mount', async (_e, id: string, repair: boolean, confirmed?: boolean) => {
    requireRescue();
    const p = parts[Number(String(id).slice(1))];
    if (!p) throw new Error('Choose the partition again.');
    // Opening for writing is a repair: only after the question on the screen.
    if (repair === true) requireConfirmed(confirmed, 'Opening the drive for repair');
    const dir = `/run/mendkit/${path.basename(p.path)}`;
    const s = await engine.runSteps('rescue-mount', `Open ${p.label || p.path}`, 'command', [mountStep(p, dir, repair === true)], { elevated: isElevated() });
    if (s.overall !== 'problem') mounts.set(p.path, dir);
    return { summary: s, dir };
  });

  ipcMain.handle('rescue-unlock', async (_e, id: string, key: string) => {
    requireRescue();
    const p = parts[Number(String(id).slice(1))];
    if (!p) throw new Error('Choose the partition again.');
    if (!validRecoveryKey(String(key))) throw new Error('That is not a BitLocker recovery key. It is 48 digits in eight groups of six, from the Microsoft account (account.microsoft.com/devices/recoverykey), a printout, or the company\'s IT.');
    if (!onPathPosix('cryptsetup')) throw new Error('cryptsetup is not in this rescue system, so BitLocker drives cannot be opened here.');
    const name = `mendkit-bl-${path.basename(p.path)}`;
    // The key goes in on standard input only: never in a command line, a log or a report.
    const code = await new Promise<number>((resolve) => {
      const c = spawn('cryptsetup', bitlockerUnlockArgs(p.path, name), { stdio: ['pipe', 'ignore', 'ignore'] });
      c.on('error', () => resolve(-1));
      c.on('close', (n) => resolve(n ?? -1));
      c.stdin.end(String(key).trim());
    });
    if (code !== 0) throw new Error('The drive did not open with that key. Check the key matches this drive (the Key ID shown at the BitLocker recovery screen), and try again.');
    const dir = `/run/mendkit/${path.basename(p.path)}`;
    const unlocked: RescuePart = { ...p, path: `/dev/mapper/${name}`, fs: 'ntfs' };
    const s = await engine.runSteps('rescue-mount', `Open the BitLocker drive ${p.label || p.path} read-only`, 'command', [mountStep(unlocked, dir, false)], { elevated: isElevated() });
    if (s.overall !== 'problem') mounts.set(p.path, dir);
    return { summary: s, dir };
  });

  ipcMain.handle('rescue-smart', async () => {
    requireRescue();
    const disks = [...new Set(parts.map((p) => p.disk))];
    const steps: CommandDef[] = disks.map((d, i) => ({ id: `rescue-smart-${i + 1}`, name: `Drive health of ${d}`, description: '', exec: 'smartctl', args: ['-H', '-A', d], admin: true, okExitCodes: [0, 4], typicalMinutes: 1, friendly: { title: `Drive health: ${d}`, ok: `${d} reports that it is healthy.`, problem: `${d}: health could not be read.`, notes: [{ pattern: 'FAILED|FAILING_NOW', level: 'problem', message: `${d} is failing. Image it before anything else (Image a failing drive).` }, { pattern: 'Current_Pending_Sector\\s.*\\s([1-9]\\d*)$', level: 'problem', message: `${d} has sectors it can no longer read. Image it first.` }, { pattern: 'PASSED|SMART Health Status: OK', level: 'good', message: `${d} reports that it is healthy.` }] } }));
    return engine.runSteps('rescue-smart', 'Rescue: drive health', 'command', steps, { elevated: isElevated() });
  });

  ipcMain.handle('rescue-memtest', async (_e, mb: number, loops: number) => {
    requireRescue();
    const size = Math.max(64, Math.min(Math.floor(Number(mb) || 0), memtesterSize(Math.floor(os.freemem() / 1024 / 1024))));
    return engine.runSteps('rescue-memtest', 'Rescue: memory test', 'command', [memtesterStep(size, Math.max(1, Math.min(10, Math.floor(Number(loops) || 1))))], { elevated: isElevated() });
  });

  ipcMain.handle('rescue-clamav', async (_e, dir: string) => {
    requireRescue();
    if (![...mounts.values()].includes(String(dir))) throw new Error('Open the drive first; the scan reads only drives MendKit opened read-only.');
    return engine.runSteps('rescue-clamav', 'Rescue: malware scan', 'command', clamavSteps(String(dir), !!onPathPosix('clamscan')), { elevated: isElevated() });
  });

  /** Windows facts from the drive's registry (copies of the SOFTWARE and SYSTEM hives, read with MendKit's own reader). */
  ipcMain.handle('rescue-windows', async (_e, dir: string) => {
    const root = String(dir);
    const cfg = path.join(root, 'Windows', 'System32', 'config');
    if (!fs.existsSync(cfg)) throw new Error('No Windows installation in that folder.');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-hive-'));
    const open = (name: string) => {
      try {
        return Hive.open(copyHive(path.join(cfg, name), tmp));
      } catch {
        return null;
      }
    };
    const info = offlineWindowsInfo(open('SOFTWARE'), open('SYSTEM'));
    const lines = [
      `Windows: ${[info.product, info.version, info.build && `build ${info.build}`].filter(Boolean).join(', ') || 'not readable'}`,
      `Computer name: ${info.computerName || 'not recorded'}`,
      `Registered to: ${[info.owner, info.organization].filter(Boolean).join(', ') || 'not recorded'}`,
      `Installed: ${info.installed || 'not recorded'}; time zone: ${info.timeZone || 'not recorded'}`,
      `Last shut down properly: ${info.lastShutdown ? new Date(info.lastShutdown).toLocaleString() : 'not recorded'}`,
    ];
    const steps: ActionStep[] = lines.map((l, i) => ({ id: `rescue-windows-${i + 1}`, name: l.split(':')[0], admin: false, ok: l, problem: l, action: async (write) => {
      write(`${l}\n`);
      return { ok: true, note: l };
    } }));
    const s = await engine.runSteps('rescue-windows', 'Rescue: Windows on the internal drive', 'command', steps, { elevated: isElevated() });
    fs.rmSync(tmp, { recursive: true, force: true });
    return { info, summary: s };
  });
}
