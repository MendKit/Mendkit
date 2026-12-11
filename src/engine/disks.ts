import { DiskHealth } from './smart';

/**
 * Every physical drive with its partitions, from each system's own tools, in one shape. Used by the SSD
 * upgrade assistant, the imaging screen and the install USB writer to say what each drive is and holds, and to
 * keep the drive the computer runs from out of every list that could write to it.
 */

export type BitLockerState = 'on' | 'off' | 'suspended' | 'locked' | 'encrypting' | 'decrypting' | '';

export interface PartFacts {
  number: number;
  /** Bytes from the start of the drive. -1 when unknown. */
  offset: number;
  size: number;
  /** EFI, Recovery, Reserved, Basic data, Linux, ... */
  type: string;
  fs: string;
  label: string;
  /** Drive letter (C:) or mount point. */
  mount: string;
  /** Bytes in use, when the system could say. */
  used: number | null;
  bitlocker: BitLockerState;
}

export interface DiskFacts {
  /** Windows disk number, /dev/sda, or disk0. */
  id: string;
  name: string;
  serial: string;
  size: number;
  bus: string;
  media: 'SSD' | 'HDD' | '';
  removable: boolean;
  /** Holds the running system (or its start-up files). */
  system: boolean;
  style: 'GPT' | 'MBR' | 'RAW' | '';
  parts: PartFacts[];
  health: DiskHealth | null;
}

const arr = (x: any): any[] => (Array.isArray(x) ? x : x === null || x === undefined ? [] : [x]);
const n = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);

const GPT_TYPES: Record<string, string> = {
  '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}': 'EFI',
  '{e3c9e316-0b5c-4db8-817d-f92df00215ae}': 'Reserved',
  '{de94bba4-06d1-4d40-a16a-bfd50179d6ac}': 'Recovery',
  '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}': 'Basic data',
};

function bitlockerFrom(v: any): BitLockerState {
  if (!v) return '';
  const vs = String(v.volumeStatus ?? '');
  const ps = String(v.protection ?? '');
  const lock = String(v.lock ?? '');
  if (/^locked$/i.test(lock.trim())) return 'locked';
  if (/EncryptionInProgress/i.test(vs)) return 'encrypting';
  if (/DecryptionInProgress/i.test(vs)) return 'decrypting';
  if (/FullyDecrypted/i.test(vs)) return 'off';
  if (/FullyEncrypted/i.test(vs)) return /^(on|1)$/i.test(ps) ? 'on' : 'suspended';
  return '';
}

/** Windows: the output of MendKit's windows-disks.ps1 (Get-Disk, Get-PhysicalDisk, Get-Partition, Get-Volume, Get-BitLockerVolume). */
export function windowsDisks(text: string, health: DiskHealth[] = []): DiskFacts[] {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  return arr(j).filter((d) => d && Number.isInteger(Number(d.number))).map((d): DiskFacts => {
    const bus = String(d.bus ?? '');
    const parts = arr(d.parts).map((p): PartFacts => {
      const gpt = String(p.gptType ?? '').toLowerCase();
      const type = GPT_TYPES[gpt] ?? (String(p.type ?? '') || (gpt ? 'Other' : ''));
      const size = n(p.size);
      return { number: n(p.number), offset: p.offset === undefined || p.offset === null ? -1 : n(p.offset), size, type, fs: String(p.fs ?? ''), label: String(p.label ?? ''), mount: p.letter ? `${String(p.letter).slice(0, 1).toUpperCase()}:` : '', used: p.remaining === undefined || p.remaining === null || !p.volSize ? null : Math.max(0, n(p.volSize) - n(p.remaining)), bitlocker: bitlockerFrom(p.bitlocker) };
    });
    const media = /ssd/i.test(String(d.media)) ? 'SSD' : /hdd/i.test(String(d.media)) ? 'HDD' : /nvme/i.test(bus) ? 'SSD' : '';
    return {
      id: String(d.number),
      name: String(d.name ?? 'Drive').trim(),
      serial: String(d.serial ?? '').trim(),
      size: n(d.size),
      bus,
      media,
      removable: /^(USB|SD|MMC)$/i.test(bus),
      system: d.system === true || d.boot === true,
      style: /gpt/i.test(String(d.style)) ? 'GPT' : /mbr/i.test(String(d.style)) ? 'MBR' : /raw/i.test(String(d.style)) ? 'RAW' : '',
      parts,
      health: health.find((h) => h.id === String(d.number)) ?? null,
    };
  });
}

/**
 * Linux: `lsblk -J -b -o NAME,PATH,SIZE,TYPE,MOUNTPOINT,FSTYPE,LABEL,MODEL,SERIAL,TRAN,RM,HOTPLUG,ROTA,PTTYPE,PARTTYPENAME,START,FSUSED`.
 * Older lsblk without START or PARTTYPENAME still works; offsets are then unknown.
 */
export function linuxDisks(text: string, health: DiskHealth[] = [], systemDevices: string[] = []): DiskFacts[] {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  const on = (v: any) => v === true || v === '1' || v === 1;
  const all = (d: any): any[] => [d, ...arr(d.children).flatMap(all)];
  return arr(j?.blockdevices)
    .filter((d: any) => d.type === 'disk' && !/^\/dev\/(loop|zram|ram|sr)/.test(String(d.path)))
    .map((d: any): DiskFacts => {
      const parts = arr(d.children).filter((p: any) => p.type === 'part').map((p: any, i: number): PartFacts => {
        const inner = all(p);
        const mount = inner.map((x) => x.mountpoint).find(Boolean) ?? '';
        const used = inner.map((x) => x.fsused).find((x) => x !== null && x !== undefined);
        const fs = String(p.fstype ?? '');
        return { number: i + 1, offset: p.start === undefined || p.start === null ? -1 : n(p.start) * 512, size: n(p.size), type: String(p.parttypename ?? ''), fs, label: String(p.label ?? ''), mount: String(mount), used: used === undefined ? null : n(used), bitlocker: /bitlocker/i.test(fs) ? 'locked' : '' };
      });
      const holds = all(d).some((x) => systemDevices.includes(String(x.path)) || ['/', '/boot', '/boot/efi', '/usr', '/home'].includes(String(x.mountpoint ?? '')));
      const tran = String(d.tran ?? '');
      return {
        id: String(d.path),
        name: String(d.model ?? 'Drive').trim(),
        serial: String(d.serial ?? '').trim(),
        size: n(d.size),
        bus: tran.toUpperCase(),
        media: /nvme/i.test(tran) || /^\/dev\/nvme/.test(String(d.path)) || d.rota === false || d.rota === '0' ? 'SSD' : on(d.rota) ? 'HDD' : '',
        removable: on(d.rm) || on(d.hotplug) || tran === 'usb',
        system: holds,
        style: d.pttype === 'gpt' ? 'GPT' : d.pttype === 'dos' ? 'MBR' : parts.length ? '' : 'RAW',
        parts,
        health: health.find((h) => h.id === String(d.path)) ?? null,
      };
    });
}

/**
 * macOS: `diskutil list -plist physical` as JSON, with `diskutil info -plist` of each whole disk merged in
 * as `info` (Internal, SolidState, BusProtocol, MediaName, IORegistryEntryName).
 */
export function macDisks(text: string, health: DiskHealth[] = [], systemDisk = 'disk0'): DiskFacts[] {
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    return [];
  }
  return arr(j?.AllDisksAndPartitions).map((d: any): DiskFacts => {
    const info = d.info ?? {};
    const parts = arr(d.Partitions).map((p: any, i: number): PartFacts => ({ number: i + 1, offset: -1, size: n(p.Size), type: String(p.Content ?? ''), fs: String(p.Content ?? ''), label: String(p.VolumeName ?? ''), mount: String(p.MountPoint ?? ''), used: null, bitlocker: '' }));
    const id = String(d.DeviceIdentifier);
    return {
      id,
      name: String(info.MediaName ?? info.IORegistryEntryName ?? 'Drive').trim(),
      serial: '',
      size: n(d.Size),
      bus: String(info.BusProtocol ?? ''),
      media: info.SolidState === true ? 'SSD' : info.SolidState === false ? 'HDD' : '',
      removable: info.Internal === false || info.RemovableMedia === true,
      system: id === systemDisk,
      style: /GUID/.test(String(d.Content)) ? 'GPT' : /FDisk/.test(String(d.Content)) ? 'MBR' : '',
      parts,
      health: health.find((h) => h.id === id) ?? null,
    };
  });
}

const units = ['B', 'KB', 'MB', 'GB', 'TB'];
/** Drive sizes as makers print them on the label (1 GB = 1,000,000,000 bytes). */
export function gbs(b: number): string {
  let v = b;
  let u = 0;
  while (v >= 1000 && u < units.length - 1) {
    v /= 1000;
    u++;
  }
  return `${u >= 3 && v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`;
}

/** A drive in one line: model, size, connection and serial, enough to tell two of the same kind apart. */
export function diskLine(d: DiskFacts): string {
  return `${d.name}, ${gbs(d.size)}${d.media ? ` ${d.media}` : ''}${d.bus ? `, ${d.bus}` : ''}${d.serial ? `, serial ${d.serial}` : ''}`;
}

/** What a drive looked like when it was chosen, for the check just before anything writes to it. */
export function diskFingerprint(d: DiskFacts): string {
  return [d.id, d.name, d.serial, d.size, d.bus].join('|');
}

/** Bytes in use on a drive. Partitions whose use is unknown count in full, so the answer never comes out too small. */
export function usedBytes(d: DiskFacts): number {
  return d.parts.reduce((t, p) => t + (p.used ?? p.size), 0);
}

/** Where the last partition ends: a copy partition for partition needs at least this much room. */
export function layoutEnd(d: DiskFacts): number {
  return d.parts.reduce((m, p) => Math.max(m, p.offset >= 0 ? p.offset + p.size : 0), 0);
}

/**
 * Steps whose good results belong in the job report too, not only their problems: recovered file counts, the
 * imaging readout, the SSD upgrade checks and the rescue findings (the customer report already lists them).
 */
export const REPORT_STEPS = /^(recover-sort|ddrescue-readout|ssd-check-\d+|rescue-usb-check|rescue-windows-\d+|rescue-smart-\d+|rescue-memtest|rescue-clamav-scan|winusb-write)$/;
