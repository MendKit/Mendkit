import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { DiskFacts, linuxDisks, macDisks, windowsDisks } from '../engine/disks';
import { linuxParentDisk } from '../engine/recoverplus';
import { DiskHealth, fromDiskutilInfo, fromSmartctlJson, fromWindowsDisks } from '../engine/smart';
import { macPhysicalDisk } from '../engine/wipe';

/**
 * Reads the drives on this computer: each physical drive, its partitions, health and BitLocker state, which
 * drive the system runs from, and which drive a folder is on. Read-only. No Electron here, so the real-machine
 * checks can use it under plain Node.
 */

const run = (cmd: string, args: string[], timeout = 60000): Promise<{ ok: boolean; out: string }> =>
  new Promise((resolve) => execFile(cmd, args, { windowsHide: true, timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => resolve({ ok: !err, out: String(stdout ?? '') })));

export const onPathPosix = (bin: string): string | null => {
  for (const d of [...(process.env.PATH ?? '').split(':'), '/usr/sbin', '/sbin', '/usr/bin', '/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/sbin']) {
    if (d && fs.existsSync(path.join(d, bin))) return path.join(d, bin);
  }
  return null;
};

const LSBLK_COLS = 'NAME,PATH,SIZE,TYPE,MOUNTPOINT,FSTYPE,LABEL,MODEL,SERIAL,TRAN,RM,HOTPLUG,ROTA,PTTYPE,PARTTYPENAME,START,FSUSED';

/** lsblk with the columns MendKit uses; older lsblk without some of them is asked again with fewer. */
export async function lsblkJson(): Promise<string> {
  if (process.env.MENDKIT_TEST_LSBLK_DISKS) return process.env.MENDKIT_TEST_LSBLK_DISKS;
  let r = await run('lsblk', ['-J', '-b', '-o', LSBLK_COLS]);
  if (!r.ok) r = await run('lsblk', ['-J', '-b', '-o', 'NAME,PATH,SIZE,TYPE,MOUNTPOINT,FSTYPE,LABEL,MODEL,SERIAL,TRAN,RM,HOTPLUG,ROTA,PTTYPE']);
  return r.out;
}

/** Health from udisks (Linux, no root needed): ATA drives' SMART verdict and bad sector count. */
async function udisksHealth(dev: string): Promise<DiskHealth | null> {
  if (!onPathPosix('udisksctl')) return null;
  const b = await run('udisksctl', ['info', '-b', dev], 10000);
  const drive = /Drive:\s+'([^']+)'/.exec(b.out)?.[1];
  if (!drive || drive === '/') return null;
  const d = await run('udisksctl', ['info', '-p', drive.replace('/org/freedesktop/UDisks2/', '')], 10000);
  const failing = /SmartFailing:\s+true/.exec(d.out);
  const bad = Number(/SmartNumBadSectors:\s+(\d+)/.exec(d.out)?.[1] ?? 0);
  if (!/SmartSupported:\s+true/.test(d.out)) return null;
  const reasons: string[] = [];
  if (failing) reasons.push('The drive reports that it is failing (its own health check did not pass).');
  if (bad > 0) reasons.push(`${bad} bad sector${bad === 1 ? '' : 's'} recorded.`);
  return { id: dev, name: /Model:\s+(.+)/.exec(d.out)?.[1]?.trim() ?? 'Drive', serial: /Serial:\s+(.+)/.exec(d.out)?.[1]?.trim() ?? '', failing: !!failing || bad > 10, warning: !failing && bad > 0 && bad <= 10, reasons, source: 'smartctl' };
}

let healthCache: { at: number; list: DiskHealth[] } | null = null;

/** Every drive's health, from the drive's own record. Kept for ten minutes, since reading it can take a few seconds. */
export async function readHealth(scripts: string, force = false): Promise<DiskHealth[]> {
  if (process.env.MENDKIT_TEST_HEALTH) return JSON.parse(process.env.MENDKIT_TEST_HEALTH);
  if (!force && healthCache && Date.now() - healthCache.at < 10 * 60 * 1000) return healthCache.list;
  let list: DiskHealth[] = [];
  if (process.platform === 'win32') {
    list = fromWindowsDisks((await windowsDisksJson(scripts, force ? 0 : 60 * 1000)).trim());
  } else {
    const smartctl = onPathPosix('smartctl');
    const root = typeof process.getuid === 'function' && process.getuid() === 0;
    const devs = process.platform === 'darwin'
      ? [...new Set([...(await run('diskutil', ['list', 'physical'])).out.matchAll(/^\/dev\/(disk\d+)/gm)].map((m) => m[1]))]
      : linuxDisks(await lsblkJson()).map((d) => d.id);
    for (const dev of devs) {
      let h: DiskHealth | null = null;
      if (smartctl && (root || process.platform === 'darwin')) h = fromSmartctlJson((await run(smartctl, ['-j', '-a', process.platform === 'darwin' ? `/dev/${dev}` : dev], 30000)).out, dev);
      if (!h && process.platform === 'darwin') h = fromDiskutilInfo((await run('diskutil', ['info', dev])).out, dev);
      if (!h && process.platform === 'linux') h = await udisksHealth(dev);
      if (h) list.push(h);
    }
  }
  healthCache = { at: Date.now(), list };
  return list;
}

export function forgetHealth(): void {
  healthCache = null;
  winDisks = null;
}

let winDisks: { at: number; text: string } | null = null;
/**
 * The Windows disk script's output. Only the failing-drive guard accepts a reading up to a minute old; every list
 * the screens show, and every check before writing to a drive, reads the disks afresh.
 */
async function windowsDisksJson(scripts: string, maxAgeMs = 0): Promise<string> {
  if (process.env.MENDKIT_TEST_WIN_DISKS) return process.env.MENDKIT_TEST_WIN_DISKS;
  if (maxAgeMs > 0 && winDisks && Date.now() - winDisks.at < maxAgeMs) return winDisks.text;
  const text = (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(scripts, 'windows-disks.ps1')], 90000)).out;
  winDisks = { at: Date.now(), text };
  return text;
}

/** Every physical drive, with its partitions and health. */
export async function listDisks(scripts: string, maxAgeMs = 0): Promise<DiskFacts[]> {
  if (process.platform === 'win32') {
    const text = (await windowsDisksJson(scripts, maxAgeMs)).trim();
    const health = fromWindowsDisks(text);
    healthCache = { at: Date.now(), list: health };
    return windowsDisks(text, health);
  }
  const health = await readHealth(scripts);
  if (process.platform === 'darwin') {
    const list = await run('sh', ['-c', 'diskutil list -plist physical | plutil -convert json -o - -']);
    let j: any = {};
    try {
      j = JSON.parse(list.out);
    } catch {
      return [];
    }
    for (const d of j.AllDisksAndPartitions ?? []) {
      const info = await run('sh', ['-c', `diskutil info -plist ${String(d.DeviceIdentifier).replace(/[^a-z0-9]/g, '')} | plutil -convert json -o - -`]);
      try {
        d.info = JSON.parse(info.out);
      } catch {
        d.info = {};
      }
    }
    return macDisks(JSON.stringify(j), health, (await systemDiskId(scripts)) ?? 'disk0');
  }
  const sys = (await run('findmnt', ['-no', 'SOURCE', '/'])).out.trim().replace(/\[.*\]$/, '');
  return linuxDisks(await lsblkJson(), health, sys ? [sys] : []);
}

/** The physical drive a folder is on: a Windows disk number, /dev/sda, or disk0. Null when it cannot be told. */
export async function diskOfPath(p: string): Promise<string | null> {
  let at = p;
  while (!fs.existsSync(at) && path.dirname(at) !== at) at = path.dirname(at);
  if (process.platform === 'win32') {
    const letter = /^([A-Za-z]):/.exec(path.win32.resolve(at))?.[1];
    if (!letter) return null;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Partition -DriveLetter '${letter}').DiskNumber`], 30000);
    const n = r.out.trim();
    return /^\d+$/.test(n) ? n : null;
  }
  if (process.platform === 'darwin') {
    const dev = /^(\/dev\/\S+)/m.exec((await run('df', ['-P', at])).out.split('\n').slice(1).join('\n'))?.[1];
    if (!dev) return null;
    return macPhysicalDisk(dev, (await run('diskutil', ['list'])).out);
  }
  const src = (await run('findmnt', ['-no', 'SOURCE', '-T', at])).out.trim().split('\n')[0].replace(/\[.*\]$/, '');
  if (!src.startsWith('/dev/')) return null;
  return linuxDiskOf(src);
}

/** The whole drive under a Linux device, following LUKS, LVM and partitions down to the disk. */
export async function linuxDiskOf(dev: string): Promise<string> {
  const r = await run('lsblk', ['-nspo', 'PATH,TYPE', dev]);
  const disk = r.out.split('\n').map((l) => l.trim().split(/\s+/)).find((f) => f[1] === 'disk')?.[0];
  return disk ?? linuxParentDisk(dev);
}

/** The drive the system runs from. maxAgeMs: how old a Windows reading may be (the failing-drive guard only). */
export async function systemDiskId(scripts: string, maxAgeMs = 0): Promise<string | null> {
  if (process.platform === 'win32') {
    const d = (await listDisks(scripts, maxAgeMs)).find((x) => x.system);
    return d ? d.id : null;
  }
  return diskOfPath('/');
}
