import * as fs from 'fs';

/**
 * A read-only reader for Windows registry hive files (NTUSER.DAT, SOFTWARE) taken from an old drive.
 *
 * It reads the file's bytes into memory and never opens it for writing, so it cannot change the old drive.
 * It is used on a Mac or Linux computer (where Windows' own `reg load` does not exist), and on Windows when
 * MendKit is not running as administrator. On Windows as administrator, MendKit loads a COPY of the hive with
 * `reg load` instead (see olddrive.ts), which also replays the hive's transaction logs.
 *
 * Format (Microsoft's "regf"): a 4096-byte base block, then hive bins ("hbin") holding cells. Every cell starts
 * with a signed 32-bit size (negative when in use). Offsets inside the hive count from the first hive bin.
 */

export type RegValue = { type: number; data: string | number | string[] | Buffer };
/** A key as read: its values by name (lower case keys for lookup, original names kept) and its subkeys by name. */
export interface HiveKey {
  name: string;
  values: Map<string, { name: string; value: RegValue }>;
  subkeys: () => HiveKey[];
}

export const REG_SZ = 1;
export const REG_EXPAND_SZ = 2;
export const REG_BINARY = 3;
export const REG_DWORD = 4;
export const REG_DWORD_BIG_ENDIAN = 5;
export const REG_MULTI_SZ = 7;
export const REG_QWORD = 11;

const HBIN_START = 4096;
/** Limits so a damaged hive cannot make the reader loop or allocate without end. */
const MAX_LIST = 200000;
const MAX_DEPTH = 64;

export class HiveError extends Error {}

export class Hive {
  private constructor(private readonly buf: Buffer) {}

  /** Reads a hive file. The file is opened read-only and closed straight away. */
  static open(file: string): Hive {
    return Hive.fromBuffer(fs.readFileSync(file));
  }

  static fromBuffer(buf: Buffer): Hive {
    if (buf.length < HBIN_START + 32 || buf.toString('ascii', 0, 4) !== 'regf') throw new HiveError('This is not a Windows registry file');
    if (buf.toString('ascii', HBIN_START, HBIN_START + 4) !== 'hbin') throw new HiveError('The registry file is damaged (no hive bins)');
    return new Hive(buf);
  }

  /** The cell's data at a hive offset, without its size field. */
  private cell(off: number): Buffer {
    const at = HBIN_START + off;
    if (off < 0 || at + 4 > this.buf.length) throw new HiveError('The registry file is damaged (bad cell offset)');
    const size = Math.abs(this.buf.readInt32LE(at));
    if (size < 8 || at + size > this.buf.length) throw new HiveError('The registry file is damaged (bad cell size)');
    return this.buf.subarray(at + 4, at + size);
  }

  root(): HiveKey {
    return this.key(this.buf.readUInt32LE(0x24), 0);
  }

  private key(off: number, depth: number): HiveKey {
    if (depth > MAX_DEPTH) throw new HiveError('The registry file is damaged (keys nested too deeply)');
    const c = this.cell(off);
    if (c.toString('ascii', 0, 2) !== 'nk') throw new HiveError('The registry file is damaged (expected a key)');
    const flags = c.readUInt16LE(2);
    const subCount = c.readUInt32LE(20);
    const subList = c.readUInt32LE(28);
    const valCount = c.readUInt32LE(36);
    const valList = c.readUInt32LE(40);
    const nameLen = c.readUInt16LE(72);
    const raw = c.subarray(76, 76 + nameLen);
    const name = flags & 0x20 ? raw.toString('latin1') : raw.toString('utf16le');
    const values = new Map<string, { name: string; value: RegValue }>();
    if (valCount && valCount !== 0xffffffff && valList !== 0xffffffff) {
      const list = this.cell(valList);
      for (let i = 0; i < Math.min(valCount, MAX_LIST, Math.floor(list.length / 4)); i++) {
        try {
          const v = this.value(list.readUInt32LE(i * 4));
          values.set(v.name.toLowerCase(), v);
        } catch {
          /* one damaged value does not hide the others */
        }
      }
    }
    const subkeys = (): HiveKey[] => {
      if (!subCount || subList === 0xffffffff) return [];
      const out: HiveKey[] = [];
      for (const o of this.listOffsets(subList, 0)) {
        try {
          out.push(this.key(o, depth + 1));
        } catch {
          /* skip a damaged subkey */
        }
      }
      return out;
    };
    return { name, values, subkeys };
  }

  /** Offsets of subkeys from an lf, lh, li or ri list. */
  private listOffsets(off: number, depth: number): number[] {
    if (depth > 4) return [];
    const c = this.cell(off);
    const sig = c.toString('ascii', 0, 2);
    const n = Math.min(c.readUInt16LE(2), MAX_LIST);
    const out: number[] = [];
    if (sig === 'lf' || sig === 'lh') for (let i = 0; i < n && 4 + i * 8 + 4 <= c.length; i++) out.push(c.readUInt32LE(4 + i * 8));
    else if (sig === 'li') for (let i = 0; i < n && 4 + i * 4 + 4 <= c.length; i++) out.push(c.readUInt32LE(4 + i * 4));
    else if (sig === 'ri') for (let i = 0; i < n && 4 + i * 4 + 4 <= c.length; i++) out.push(...this.listOffsets(c.readUInt32LE(4 + i * 4), depth + 1));
    return out;
  }

  private value(off: number): { name: string; value: RegValue } {
    const c = this.cell(off);
    if (c.toString('ascii', 0, 2) !== 'vk') throw new HiveError('The registry file is damaged (expected a value)');
    const nameLen = c.readUInt16LE(2);
    const sizeRaw = c.readUInt32LE(4);
    const dataOff = c.readUInt32LE(8);
    const type = c.readUInt32LE(12);
    const flags = c.readUInt16LE(16);
    const raw = c.subarray(20, 20 + nameLen);
    const name = nameLen === 0 ? '' : flags & 1 ? raw.toString('latin1') : raw.toString('utf16le');
    const inline = (sizeRaw & 0x80000000) !== 0;
    const size = sizeRaw & 0x7fffffff;
    let data: Buffer;
    if (inline) data = c.subarray(8, 8 + Math.min(size, 4));
    else if (size === 0) data = Buffer.alloc(0);
    else {
      const d = this.cell(dataOff);
      // Data larger than 16344 bytes is split over several cells behind a "db" record.
      if (size > 16344 && d.toString('ascii', 0, 2) === 'db') {
        const count = d.readUInt16LE(2);
        const segs = this.cell(d.readUInt32LE(4));
        const parts: Buffer[] = [];
        let left = size;
        for (let i = 0; i < count && left > 0; i++) {
          const s = this.cell(segs.readUInt32LE(i * 4));
          const take = Math.min(left, 16344, s.length);
          parts.push(s.subarray(0, take));
          left -= take;
        }
        data = Buffer.concat(parts);
      } else data = d.subarray(0, Math.min(size, d.length));
    }
    return { name, value: decodeValue(type, data) };
  }
}

/** Turns raw value bytes into text, a number, a list of text, or bytes. */
export function decodeValue(type: number, data: Buffer): RegValue {
  const str = (b: Buffer) => {
    let s = b.toString('utf16le');
    const nul = s.indexOf('\0');
    if (nul >= 0) s = s.slice(0, nul);
    return s;
  };
  switch (type) {
    case REG_SZ:
    case REG_EXPAND_SZ:
      return { type, data: str(data) };
    case REG_MULTI_SZ:
      return { type, data: data.toString('utf16le').split('\0').filter((x) => x.length) };
    case REG_DWORD:
      return { type, data: data.length >= 4 ? data.readUInt32LE(0) : 0 };
    case REG_DWORD_BIG_ENDIAN:
      return { type, data: data.length >= 4 ? data.readUInt32BE(0) : 0 };
    case REG_QWORD:
      return { type, data: data.length >= 8 ? Number(data.readBigUInt64LE(0)) : 0 };
    default:
      return { type, data: Buffer.from(data) };
  }
}

/** Finds a key by a path such as "Software\\Microsoft\\Office", ignoring letter case. Null when it is not there. */
export function findKey(root: HiveKey, keyPath: string): HiveKey | null {
  let cur: HiveKey | null = root;
  for (const part of keyPath.split('\\').filter(Boolean)) {
    if (!cur) return null;
    cur = cur.subkeys().find((k) => k.name.toLowerCase() === part.toLowerCase()) ?? null;
  }
  return cur;
}

/** One value's text, or '' when it is missing or not text. */
export function textValue(k: HiveKey | null, name: string): string {
  const v = k?.values.get(name.toLowerCase())?.value;
  if (!v) return '';
  if (typeof v.data === 'string') return v.data;
  if (typeof v.data === 'number') return String(v.data);
  if (Array.isArray(v.data)) return v.data.join('\n');
  // Outlook keeps account names and servers as UTF-16 text in REG_BINARY values.
  if (Buffer.isBuffer(v.data) && v.data.length % 2 === 0) return v.data.toString('utf16le').replace(/\0+$/, '');
  return '';
}

/**
 * The plain shape both ways of reading an old hive end in: Windows' `reg load` plus PowerShell, and the reader
 * above. Keys are full paths from the hive's root, separated by "\", in their original letter case; values
 * are text, numbers, lists or base64 for binary data. Lookups ignore letter case (see dumpKey).
 */
export interface HiveDump {
  keys: Record<string, { values: Record<string, { type: number; data: string | number | string[] }>; subkeys: string[] }>;
}

/** Reads the listed key paths (and the keys under each, to `depth` levels) into a HiveDump. */
export function dumpHive(h: Hive, paths: string[], depth = 3): HiveDump {
  const out: HiveDump = { keys: {} };
  const visit = (k: HiveKey, full: string, left: number) => {
    const values: HiveDump['keys'][string]['values'] = {};
    for (const { name, value } of k.values.values()) values[name] = { type: value.type, data: Buffer.isBuffer(value.data) ? value.data.toString('base64') : value.data };
    const subs = k.subkeys();
    out.keys[full] = { values, subkeys: subs.map((s) => s.name) };
    if (left > 0) for (const s of subs) visit(s, `${full}\\${s.name}`, left - 1);
  };
  const root = h.root();
  for (const p of paths) {
    const k = findKey(root, p);
    if (k) visit(k, p, depth);
  }
  return out;
}

/** A key from a dump, found whatever its letter case. */
export function dumpKey(d: HiveDump, keyPath: string): HiveDump['keys'][string] | null {
  if (d.keys[keyPath]) return d.keys[keyPath];
  const want = keyPath.toLowerCase();
  for (const [k, v] of Object.entries(d.keys)) if (k.toLowerCase() === want) return v;
  return null;
}

/** A value's text from a dump ('' when missing). Binary values (base64) holding UTF-16 text are decoded. */
export function dumpText(d: HiveDump, keyPath: string, name: string): string {
  const k = dumpKey(d, keyPath);
  if (!k) return '';
  const hit = Object.entries(k.values).find(([n]) => n.toLowerCase() === name.toLowerCase())?.[1];
  if (!hit) return '';
  if (typeof hit.data === 'number') return String(hit.data);
  if (Array.isArray(hit.data)) return hit.data.join('\n');
  if (hit.type === REG_BINARY) {
    const b = Buffer.from(hit.data, 'base64');
    return b.length % 2 === 0 ? b.toString('utf16le').replace(/\0+$/, '') : '';
  }
  return hit.data;
}
