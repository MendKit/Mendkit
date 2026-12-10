import * as crypto from 'crypto';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { countApps } from './apps';

/**
 * Computer-to-computer migration over the local network.
 *
 * The Destination listens and shows a six-digit code. The Source connects, both sides do an
 * X25519 key exchange, and the session keys are derived from the shared secret AND the code
 * (scrypt), so a connection without the right code cannot read or send anything.
 * Every frame after that is AES-256-GCM. Files are verified with SHA-256 before they are kept.
 */

export const BEACON_PORT = 47600;
export const DEFAULT_PORT = 47601;
const MAGIC = 'mendkit-migrate-1';
const CHUNK = 256 * 1024;
const MAX_FRAME = 8 * 1024 * 1024;
const T_JSON = 1;
const T_CHUNK = 2;

export interface ItemSpec {
  id: string;
  label: string;
  root: string;
  /** File or folder names to leave out anywhere under the root (saved passwords, caches, locks). */
  exclude?: string[];
  /** If set, only these files directly under the root are moved. */
  only?: string[];
}

export interface ScannedItem {
  id: string;
  label: string;
  files: number;
  bytes: number;
}

export interface MigrateSummary {
  role: 'source' | 'destination' | 'backup' | 'restore';
  peer: string;
  copied: number;
  copiedBytes: number;
  skipped: number;
  failed: { file: string; reason: string }[];
  /** Files saved under another name because this computer or drive cannot hold the original one. */
  renamed?: { file: string; savedAs: string }[];
  seconds: number;
  appsListed: number;
  cancelled: boolean;
}

export type MigrateEvent =
  | { phase: 'waiting' | 'paired' | 'locked'; peer?: string }
  | { phase: 'manifest'; peer: string; items: ScannedItem[]; totalBytes: number; totalFiles: number }
  | { phase: 'progress'; bytesDone: number; totalBytes: number; filesDone: number; totalFiles: number; current: string }
  | { phase: 'done'; summary: MigrateSummary }
  | { phase: 'error'; message: string };

// ---------- encrypted channel ----------

export class Channel {
  private buf: Buffer[] = [];
  private len = 0;
  private waiter: (() => void) | null = null;
  private drainers: (() => void)[] = [];
  private closed = false;
  private sendCtr = 0n;
  private recvCtr = 0n;
  private sendKey: Buffer | null = null;
  private recvKey: Buffer | null = null;

  constructor(public readonly sock: net.Socket) {
    sock.on('data', (d: Buffer) => {
      this.buf.push(d);
      this.len += d.length;
      if (this.len > 4 * MAX_FRAME) sock.pause();
      this.wake();
    });
    const end = () => {
      this.closed = true;
      this.wake();
    };
    sock.on('close', end);
    sock.on('error', end);
  }

  private wake(): void {
    const w = this.waiter;
    this.waiter = null;
    w?.();
    if (this.closed) {
      // Nothing more will be sent: let go of anyone waiting for room in the send buffer.
      const d = this.drainers;
      this.drainers = [];
      for (const fail of d) fail();
    }
  }

  close(): void {
    this.sock.destroy();
  }

  private async read(n: number): Promise<Buffer> {
    while (this.len < n) {
      if (this.closed) throw new Error('The connection closed');
      await new Promise<void>((r) => (this.waiter = r));
    }
    const all = this.buf.length === 1 ? this.buf[0] : Buffer.concat(this.buf);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.buf = rest.length ? [rest] : [];
    this.len = rest.length;
    if (this.len < MAX_FRAME && this.sock.isPaused()) this.sock.resume();
    return out;
  }

  private write(b: Buffer): Promise<void> {
    if (this.closed) return Promise.reject(new Error('The connection closed'));
    return new Promise((resolve, reject) => {
      if (this.sock.write(b)) return resolve();
      // The other computer can go away while this one waits for room to send (Wi-Fi dropped, lid closed):
      // then 'drain' never comes, so the wait also ends when the connection closes.
      const fail = () => {
        this.sock.removeListener('drain', ok);
        reject(new Error('The connection closed'));
      };
      const ok = () => {
        this.drainers = this.drainers.filter((x) => x !== fail);
        resolve();
      };
      this.drainers.push(fail);
      this.sock.once('drain', ok);
    });
  }

  private async readPlain(): Promise<any> {
    const n = (await this.read(4)).readUInt32BE(0);
    if (n > 4096) throw new Error('Bad handshake');
    return JSON.parse((await this.read(n)).toString('utf8'));
  }

  private writePlain(obj: unknown): Promise<void> {
    const body = Buffer.from(JSON.stringify(obj), 'utf8');
    const head = Buffer.alloc(4);
    head.writeUInt32BE(body.length);
    return this.write(Buffer.concat([head, body]));
  }

  /** Key exchange. Both sides must use the same code or nothing after this can be read. */
  async handshake(role: 'source' | 'destination', code: string): Promise<void> {
    const kp = crypto.generateKeyPairSync('x25519');
    const myPub = kp.publicKey.export({ type: 'spki', format: 'der' });
    let peerPub: Buffer;
    if (role === 'source') {
      await this.writePlain({ magic: MAGIC, pub: myPub.toString('base64') });
      peerPub = Buffer.from(String((await this.readPlain()).pub), 'base64');
    } else {
      const hello = await this.readPlain();
      if (hello.magic !== MAGIC) throw new Error('Not a MendKit connection');
      peerPub = Buffer.from(String(hello.pub), 'base64');
      await this.writePlain({ pub: myPub.toString('base64') });
    }
    const secret = crypto.diffieHellman({ privateKey: kp.privateKey, publicKey: crypto.createPublicKey({ key: peerPub, type: 'spki', format: 'der' }) });
    const [srcPub, dstPub] = role === 'source' ? [myPub, peerPub] : [peerPub, myPub];
    const salt = crypto.createHash('sha256').update(secret).update(srcPub).update(dstPub).digest();
    const keys = await new Promise<Buffer>((resolve, reject) => crypto.scrypt(code, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? reject(e) : resolve(k))));
    const a = keys.subarray(0, 32);
    const b = keys.subarray(32, 64);
    [this.sendKey, this.recvKey] = role === 'source' ? [a, b] : [b, a];
  }

  private nonce(ctr: bigint): Buffer {
    const n = Buffer.alloc(12);
    n.writeBigUInt64BE(ctr, 4);
    return n;
  }

  async send(type: number, payload: Buffer): Promise<void> {
    const c = crypto.createCipheriv('aes-256-gcm', this.sendKey!, this.nonce(this.sendCtr++));
    const ct = Buffer.concat([c.update(Buffer.from([type])), c.update(payload), c.final(), c.getAuthTag()]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(ct.length);
    await this.write(Buffer.concat([head, ct]));
  }

  sendJson(obj: unknown): Promise<void> {
    return this.send(T_JSON, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  async recv(): Promise<{ type: number; payload: Buffer }> {
    const n = (await this.read(4)).readUInt32BE(0);
    if (n < 17 || n > MAX_FRAME) throw new Error('Bad frame');
    const body = await this.read(n);
    const d = crypto.createDecipheriv('aes-256-gcm', this.recvKey!, this.nonce(this.recvCtr++));
    d.setAuthTag(body.subarray(n - 16));
    let plain: Buffer;
    try {
      plain = Buffer.concat([d.update(body.subarray(0, n - 16)), d.final()]);
    } catch {
      throw new Error('wrong-code');
    }
    return { type: plain[0], payload: plain.subarray(1) };
  }

  async recvJson(expect?: string): Promise<any> {
    for (;;) {
      const f = await this.recv();
      if (f.type !== T_JSON) throw new Error('Unexpected data');
      const obj = JSON.parse(f.payload.toString('utf8'));
      // "Still working" while the other side compares a large file: only sent to a copy that knows it.
      if (obj.t === 'busy') continue;
      if (expect && obj.t !== expect) throw new Error(`Expected ${expect}, got ${obj.t}`);
      return obj;
    }
  }

  /**
   * Runs `work` (reading a large file to compare it), telling the other side every 20 seconds that this side is
   * still busy, so neither gives up on a quiet connection. Only used when the other side understands it.
   */
  async busyWhile<T>(work: Promise<T>, tell: boolean): Promise<T> {
    if (!tell) return work;
    const timer = setInterval(() => this.sendJson({ t: 'busy' }).catch(() => undefined), 20000);
    try {
      return await work;
    } finally {
      clearInterval(timer);
    }
  }
}

/** What this copy of MendKit can do in a transfer, told to the other side in hello and welcome. */
const FEATURES = ['hash'];

// ---------- file walking ----------

export async function* walk(spec: ItemSpec): AsyncGenerator<{ abs: string; rel: string }> {
  const exclude = new Set((spec.exclude ?? []).map((x) => x.toLowerCase()));
  if (spec.only) {
    for (const name of spec.only) {
      const abs = path.join(spec.root, name);
      try {
        if ((await fs.promises.lstat(abs)).isFile()) yield { abs, rel: name };
      } catch {
        /* not present */
      }
    }
    return;
  }
  const stack: string[] = [''];
  while (stack.length) {
    const relDir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(path.join(spec.root, relDir), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (exclude.has(e.name.toLowerCase())) continue;
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) stack.push(rel);
      else if (e.isFile()) yield { abs: path.join(spec.root, rel), rel }; // links and special files are skipped
    }
  }
}

/** Counts files and bytes for each item so the user can choose what to move. */
export async function scanItems(specs: ItemSpec[]): Promise<ScannedItem[]> {
  const out: ScannedItem[] = [];
  for (const spec of specs) {
    let files = 0;
    let bytes = 0;
    for await (const f of walk(spec)) {
      try {
        bytes += (await fs.promises.stat(f.abs)).size;
        files++;
      } catch {
        /* unreadable */
      }
    }
    if (files > 0) out.push({ id: spec.id, label: spec.label, files, bytes });
  }
  return out;
}

// ---------- names ----------

/** Characters Windows (and FAT, exFAT and NTFS drives) cannot hold in a name, and the visible look-alike used instead. */
const WIN_LOOKALIKE: Record<string, string> = { '<': '\uFF1C', '>': '\uFF1E', ':': '\uFF1A', '"': '\uFF02', '\\': '\uFF3C', '|': '\uFF5C', '?': '\uFF1F', '*': '\uFF0A' };
const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i;

/**
 * A file or folder name Windows can hold. Names that are fine already come back unchanged. Characters Windows
 * refuses become look-alikes (":" becomes the full-width "："), control characters become their visible
 * symbols, a trailing dot or space (which Windows drops) becomes a look-alike, and reserved device names
 * (CON, NUL, COM1 and so on) gain a "_".
 */
export function windowsName(name: string): string {
  // eslint-disable-next-line no-control-regex
  let out = name.replace(/[<>:"\\|?*]/g, (c) => WIN_LOOKALIKE[c]).replace(/[\x01-\x1f]/g, (c) => String.fromCharCode(0x2400 + c.charCodeAt(0)));
  out = out.replace(/[. ]+$/, (m) => m.replace(/\./g, '\uFF0E').replace(/ /g, '\u2420'));
  const dot = out.indexOf('.');
  const stem = dot < 0 ? out : out.slice(0, dot);
  if (WIN_RESERVED.test(stem.trimEnd())) out = `${stem}_${dot < 0 ? '' : out.slice(dot)}`;
  return out;
}

/** A relative path ("a/b/c") with every part made into a name Windows can hold. */
export function windowsRel(rel: string): string {
  return rel.split('/').map(windowsName).join('/');
}

/** The name a file arriving with this relative path gets on this system: unchanged, except on Windows. */
export function localRel(rel: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? windowsRel(rel) : rel;
}

/**
 * Resolves a relative path ("a/b/c", always with forward slashes) under root, refusing anything that leaves
 * it: empty parts, "." and "..", absolute paths and NUL. Every other character is part of the name. On macOS
 * and Linux a name may hold ":" or "\", so those are kept; on Windows they would be read as a drive or a
 * folder, so the name is first made into one Windows can hold (localRel).
 */
export function safeTarget(root: string, rel: string, platform: NodeJS.Platform = process.platform): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const segs = rel.split('/');
  for (const s of segs) {
    if (s === '' || s === '.' || s === '..' || s.includes('\0')) throw new Error('The name would place the file outside the chosen folder');
  }
  const base = p.resolve(root);
  const target = p.resolve(base, ...localRel(rel, platform).split('/'));
  if (!target.startsWith(base.endsWith(p.sep) ? base : base + p.sep)) throw new Error('The name would place the file outside the chosen folder');
  return target;
}

/** Plain words for why one file could not be copied. */
export function reason(err: unknown): string {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EBUSY' || code === 'EPERM' || code === 'EACCES') return 'The file is open in another program or is protected';
  if (code === 'ENOSPC') return 'The drive is full';
  if (code === 'EFBIG') return 'The file is too big for this drive (FAT32 drives stop at 4 GB per file)';
  if (code === 'EINVAL' || code === 'EILSEQ') return 'This drive cannot hold a file with this name';
  if (code === 'ENAMETOOLONG') return 'The name or folder path is too long for this drive';
  return (err as Error).message;
}

/** True when an error means the drive refused the name itself (a FAT, exFAT or NTFS drive given ":" or "?"). */
export function nameRefused(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'EINVAL' || code === 'EILSEQ';
}

/**
 * One plain-language sentence set for the files a run could not copy, grouped by why, so the summary does not
 * blame open programs for a full drive or a name the drive cannot hold.
 */
export function failureAdvice(failed: { reason: string }[]): string {
  const groups: [RegExp, (n: number) => string][] = [
    [/open in another program|protected/i, (n) => `${n === 1 ? '1 was' : `${n} were`} open in another program or protected: close your programs and run it again to pick ${n === 1 ? 'it' : 'them'} up.`],
    [/damaged/i, (n) => `${n === 1 ? '1 copy' : `${n} copies`} on the backup drive ${n === 1 ? 'is' : 'are'} damaged.`],
    [/full|too big/i, (n) => `${n === 1 ? '1 did' : `${n} did`} not fit: the drive ran out of room or cannot hold very large files.`],
    [/name|path is too long|outside the chosen folder/i, (n) => `${n === 1 ? '1 has' : `${n} have`} a name or folder path this drive cannot hold.`],
    [/did not match|could not finish reading|could not be read|connection/i, (n) => `${n === 1 ? '1 was' : `${n} were`} cut short or changed while being copied: run it again to pick ${n === 1 ? 'it' : 'them'} up.`],
  ];
  const counts = groups.map(() => 0);
  let other = 0;
  for (const f of failed) {
    const i = groups.findIndex(([re]) => re.test(f.reason));
    if (i < 0) other++;
    else counts[i]++;
  }
  const parts = groups.flatMap(([, say], i) => (counts[i] ? [say(counts[i])] : []));
  if (other) parts.push(`${other === 1 ? '1 failed' : `${other} failed`} for another reason.`);
  return `${parts.join(' ')} The log lists each file and the reason.`;
}

// ---------- content ----------

/** SHA-256 of a file's content. */
export function hashFile(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(file)
      .on('data', (d) => hash.update(d))
      .on('end', () => resolve(hash.digest('hex')))
      .on('error', reject);
  });
}

/**
 * Where an arriving file goes without ever replacing a different file: its own name if that is free or already
 * holds the same content, else "name (restored)", "name (restored 2)" and so on.
 * A different size proves the files differ. The same size proves nothing, so the content is compared by
 * SHA-256: `sha256` is the arriving file's hash, or a function that fetches it only when it is needed. When
 * it cannot be had, a file of the same size is not taken as the same file: the arriving one goes beside it,
 * and `same` lists those files so the caller can compare once the copy has arrived.
 */
export async function freeTarget(target: string, size: number, suffix: string, sha256?: string | (() => Promise<string | null>)): Promise<{ target: string; exists: boolean; same: string[] }> {
  let want: string | null | undefined = typeof sha256 === 'string' ? sha256 : sha256 ? undefined : null;
  const wanted = async (): Promise<string | null> => {
    if (want === undefined) want = typeof sha256 === 'function' ? await sha256() : null;
    return want;
  };
  const same: string[] = [];
  const ext = path.extname(target);
  const stem = target.slice(0, target.length - ext.length);
  for (let n = 0; n < 10000; n++) {
    const cand = n === 0 ? target : `${stem} (${suffix}${n === 1 ? '' : ` ${n}`})${ext}`;
    let st: fs.Stats;
    try {
      st = await fs.promises.stat(cand);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { target: cand, exists: false, same };
      continue; // cannot be looked at: never write there
    }
    if (!st.isFile() || st.size !== size) continue;
    const w = await wanted();
    if (!w) {
      same.push(cand);
      continue;
    }
    let have: string | null = null;
    try {
      have = await hashFile(cand);
    } catch {
      /* unreadable: treat as different */
    }
    if (have === w) return { target: cand, exists: true, same };
  }
  throw new Error('Too many copies of this file are already here');
}

/** True when one of these files holds content with this SHA-256 (the arriving file is already here). */
export async function sameContent(files: string[], sha256: string): Promise<boolean> {
  for (const f of files) {
    try {
      if ((await hashFile(f)) === sha256) return true;
    } catch {
      /* unreadable: not the same */
    }
  }
  return false;
}

/**
 * Puts a finished temporary copy in its place without replacing anything: if something appeared at `target`
 * while the copy was being made, the next free "(suffix N)" name is used instead. Returns where it went.
 */
export async function settle(part: string, target: string, suffix: string, size: number): Promise<string> {
  let to = target;
  try {
    await fs.promises.lstat(to);
    to = (await freeTarget(target, size, suffix)).target;
  } catch {
    /* still free */
  }
  await fs.promises.rename(part, to);
  return to;
}

// ---------- discovery ----------

function broadcastAddresses(): string[] {
  const out = new Set<string>(['255.255.255.255']);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const ip = a.address.split('.').map(Number);
      const mask = a.netmask.split('.').map(Number);
      out.add(ip.map((o, i) => (o | (~mask[i] & 255)) & 255).join('.'));
    }
  }
  return [...out];
}

export function localAddresses(): string[] {
  return Object.values(os.networkInterfaces())
    .flatMap((l) => l ?? [])
    .filter((a) => a.family === 'IPv4' && !a.internal)
    .map((a) => a.address);
}

/** Source side: listens for Destination computers announcing themselves on the network. */
export function discover(onPeer: (peer: { name: string; host: string; port: number }) => void): () => void {
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', () => undefined);
  sock.on('message', (msg, rinfo) => {
    try {
      const m = JSON.parse(msg.toString('utf8'));
      if (m.magic === MAGIC && typeof m.port === 'number') onPeer({ name: String(m.name).slice(0, 64), host: rinfo.address, port: m.port });
    } catch {
      /* not ours */
    }
  });
  sock.bind(BEACON_PORT);
  return () => {
    try {
      sock.close();
    } catch {
      /* already closed */
    }
  };
}

// ---------- destination ----------

export interface DestinationHandle {
  code: string;
  port: number;
  stop(): void;
}

export async function startDestination(opts: {
  name: string;
  roots: Record<string, string>;
  /** Where to save the list of apps the old computer sends. */
  appsFile?: string;
  onEvent: (e: MigrateEvent) => void;
  port?: number;
  beacon?: boolean;
}): Promise<DestinationHandle> {
  const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  let failures = 0;
  let active: Channel | null = null;
  let stopped = false;

  const server = net.createServer((sock) => {
    if (active || failures >= 5) {
      sock.destroy();
      return;
    }
    const ch = new Channel(sock);
    active = ch;
    sock.setTimeout(120000, () => sock.destroy());
    receive(ch)
      .catch((err: Error) => {
        if (err.message === 'wrong-code') {
          failures++;
          opts.onEvent(failures >= 5 ? { phase: 'locked' } : { phase: 'error', message: 'Someone entered the wrong code. Check the six digits and try again.' });
        } else if (!stopped) {
          opts.onEvent({ phase: 'error', message: err.message });
        }
      })
      .finally(() => {
        ch.close();
        active = null;
      });
  });

  async function receive(ch: Channel): Promise<void> {
    await ch.handshake('destination', code);
    const hello = await ch.recvJson('hello');
    const peer = String(hello.name).slice(0, 64);
    // An older MendKit on the other computer cannot send a file's hash on request: then a file of the same size
    // is received anyway and compared once it has arrived.
    const peerHashes = Array.isArray(hello.features) && hello.features.includes('hash');
    await ch.sendJson({ t: 'welcome', name: opts.name, roots: Object.keys(opts.roots), features: FEATURES });
    opts.onEvent({ phase: 'paired', peer });

    const manifest = await ch.recvJson('manifest');
    const totalBytes = Number(manifest.totalBytes) || 0;
    const totalFiles = Number(manifest.totalFiles) || 0;
    let appsListed = 0;
    if (manifest.apps && opts.appsFile) {
      fs.writeFileSync(opts.appsFile, JSON.stringify(manifest.apps));
      appsListed = countApps(manifest.apps);
    }
    opts.onEvent({ phase: 'manifest', peer, items: manifest.items ?? [], totalBytes, totalFiles });
    await ch.sendJson({ t: 'ready' });

    const t0 = Date.now();
    const summary: MigrateSummary = { role: 'destination', peer, copied: 0, copiedBytes: 0, skipped: 0, failed: [], seconds: 0, appsListed, cancelled: false };
    let bytesDone = 0;
    let filesDone = 0;
    let lastEmit = 0;
    const progress = (current: string, force = false) => {
      const now = Date.now();
      if (!force && now - lastEmit < 200) return;
      lastEmit = now;
      opts.onEvent({ phase: 'progress', bytesDone, totalBytes, filesDone, totalFiles, current });
    };

    for (;;) {
      const msg = await ch.recvJson();
      if (msg.t === 'done') break;
      if (msg.t !== 'file') throw new Error('Unexpected message');
      const label = `${msg.item}/${msg.rel}`;
      const size = Number(msg.size) || 0;
      const rel = String(msg.rel);
      const root = opts.roots[String(msg.item)];
      const skip = async (why: string) => {
        summary.failed.push({ file: label, reason: why });
        await ch.sendJson({ t: 'file-reply', action: 'skip' });
      };
      if (!root) {
        await skip('This computer has no matching folder');
        continue;
      }
      let target: string;
      try {
        target = safeTarget(root, rel);
      } catch (err) {
        await skip(reason(err));
        continue;
      }
      // On Windows a name such as "Invoice 1:2.pdf" from a Mac is saved with a look-alike character.
      let renamed = localRel(rel) !== rel;
      // Never overwrite, and never take a file of the same size for the same file: the content decides. A copy
      // that can send its file's hash is asked for it only when a file of the same size is already here.
      const askHash = peerHashes
        ? async (): Promise<string | null> => {
            await ch.sendJson({ t: 'file-reply', action: 'hash' });
            const h = await ch.recvJson('file-hash');
            return typeof h.sha256 === 'string' && /^[0-9a-f]{64}$/.test(h.sha256) ? h.sha256 : null;
          }
        : undefined;
      let place: { target: string; exists: boolean; same: string[] };
      try {
        place = await ch.busyWhile(freeTarget(target, size, 'migrated', askHash), peerHashes);
      } catch (err) {
        await skip(reason(err));
        continue;
      }
      if (place.exists) {
        summary.skipped++;
        filesDone++;
        bytesDone += size;
        progress(label);
        await ch.sendJson({ t: 'file-reply', action: 'skip' });
        continue;
      }
      target = place.target;
      await ch.sendJson({ t: 'file-reply', action: 'send' });
      const hash = crypto.createHash('sha256');
      let fh: fs.promises.FileHandle | null = null;
      let error: string | null = null;
      let part = `${target}.mendkit-part`;
      const open = async (t: string) => {
        await fs.promises.mkdir(path.dirname(t), { recursive: true });
        return fs.promises.open(`${t}.mendkit-part`, 'w');
      };
      try {
        try {
          fh = await open(target);
        } catch (err) {
          // A drive that cannot hold the name (a FAT, exFAT or NTFS drive given ":" on a Mac or Linux computer):
          // save it under a name Windows can hold instead, and say so.
          if (process.platform === 'win32' || !nameRefused(err) || windowsRel(rel) === rel) throw err;
          const alt = await freeTarget(safeTarget(root, windowsRel(rel)), size, 'migrated');
          target = alt.target;
          renamed = true;
          place.same = alt.same;
          part = `${target}.mendkit-part`;
          fh = await open(target);
        }
      } catch (err) {
        error = reason(err);
      }
      for (;;) {
        let f: { type: number; payload: Buffer };
        try {
          f = await ch.recv();
        } catch (err) {
          // The connection dropped part-way through this file: do not leave the unfinished piece behind.
          await fh?.close().catch(() => undefined);
          await fs.promises.unlink(part).catch(() => undefined);
          throw err;
        }
        if (f.type === T_CHUNK) {
          bytesDone += f.payload.length;
          progress(label);
          if (fh && !error) {
            try {
              hash.update(f.payload);
              await fh.write(f.payload);
            } catch (err) {
              error = reason(err);
            }
          }
          continue;
        }
        const end = JSON.parse(f.payload.toString('utf8'));
        if (end.t !== 'file-end') throw new Error('Unexpected message');
        await fh?.close();
        const got = hash.digest('hex');
        if (!error && end.aborted) error = 'The old computer could not finish reading this file';
        if (!error && got !== end.sha256) error = 'The copy did not match the original';
        if (!error) {
          try {
            // An older MendKit could not be asked for the hash: compare with the files of the same size now.
            if (await ch.busyWhile(sameContent(place.same, got), peerHashes)) {
              await fs.promises.unlink(part).catch(() => undefined);
              target = '';
            } else {
              target = await settle(part, target, 'migrated', size);
              const m = new Date(Number(msg.mtime) || Date.now());
              await fs.promises.utimes(target, m, m);
            }
          } catch (err) {
            error = reason(err);
          }
        }
        break;
      }
      filesDone++;
      if (error) {
        fs.promises.unlink(part).catch(() => undefined);
        summary.failed.push({ file: label, reason: error });
      } else if (!target) {
        summary.skipped++;
      } else {
        summary.copied++;
        summary.copiedBytes += size;
        if (renamed) (summary.renamed ??= []).push({ file: label, savedAs: `${msg.item}/${path.relative(root, target).split(path.sep).join('/')}` });
      }
      await ch.sendJson({ t: 'file-ack', ok: !error, error, already: !error && !target });
    }
    summary.seconds = Math.round((Date.now() - t0) / 1000);
    progress('', true);
    await ch.sendJson({ t: 'done-ack' });
    opts.onEvent({ phase: 'done', summary });
  }

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', () => {
      // The usual port is taken: let the system pick one.
      server.once('error', reject);
      server.listen(0, () => resolve((server.address() as net.AddressInfo).port));
    });
    server.listen(opts.port ?? DEFAULT_PORT, () => resolve((server.address() as net.AddressInfo).port));
  });

  let beacon: dgram.Socket | null = null;
  let timer: NodeJS.Timeout | null = null;
  if (opts.beacon !== false) {
    beacon = dgram.createSocket('udp4');
    beacon.on('error', () => undefined);
    beacon.bind(() => {
      beacon!.setBroadcast(true);
      const msg = Buffer.from(JSON.stringify({ magic: MAGIC, name: opts.name, port }));
      const tick = () => broadcastAddresses().forEach((a) => beacon!.send(msg, BEACON_PORT, a, () => undefined));
      tick();
      timer = setInterval(tick, 2000);
    });
  }
  opts.onEvent({ phase: 'waiting' });

  return {
    code,
    port,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      try {
        beacon?.close();
      } catch {
        /* already closed */
      }
      active?.close();
      server.close();
    },
  };
}

// ---------- source ----------

export interface SourceHandle {
  done: Promise<MigrateSummary>;
  cancel(): void;
}

export function runSource(opts: {
  host: string;
  port: number;
  code: string;
  name: string;
  items: ItemSpec[];
  /** The winget export of installed apps, or null. */
  apps: unknown | null;
  onEvent: (e: MigrateEvent) => void;
}): SourceHandle {
  let cancelled = false;
  let ch: Channel | null = null;

  const done = (async (): Promise<MigrateSummary> => {
    // Count everything first so the connection is not left idle during a long scan.
    const scanned = await scanItems(opts.items);
    const sock = await new Promise<net.Socket>((resolve, reject) => {
      const s = net.connect({ host: opts.host, port: opts.port, timeout: 10000 });
      s.once('connect', () => {
        s.setTimeout(120000, () => s.destroy());
        resolve(s);
      });
      s.once('timeout', () => {
        s.destroy();
        reject(new Error('The other computer did not answer. Check that it is waiting on the Receive screen and that its firewall allows MendKit.'));
      });
      s.once('error', () => reject(new Error('Could not reach the other computer. Check the address and that both computers are on the same network.')));
    });
    ch = new Channel(sock);
    try {
      await ch.handshake('source', opts.code);
      await ch.sendJson({ t: 'hello', name: opts.name, features: FEATURES });
      let welcome: any;
      try {
        welcome = await ch.recvJson('welcome');
      } catch {
        throw new Error('The code did not match. Check the six digits shown on the new computer.');
      }
      const peer = String(welcome.name).slice(0, 64);
      const peerKnowsBusy = Array.isArray(welcome.features) && welcome.features.includes('hash');
      opts.onEvent({ phase: 'paired', peer });

      const totalBytes = scanned.reduce((n, i) => n + i.bytes, 0);
      const totalFiles = scanned.reduce((n, i) => n + i.files, 0);
      await ch.sendJson({ t: 'manifest', items: scanned, totalBytes, totalFiles, apps: opts.apps });
      await ch.recvJson('ready');
      opts.onEvent({ phase: 'manifest', peer, items: scanned, totalBytes, totalFiles });

      const t0 = Date.now();
      const appsListed = countApps(opts.apps);
      const summary: MigrateSummary = { role: 'source', peer, copied: 0, copiedBytes: 0, skipped: 0, failed: [], seconds: 0, appsListed, cancelled: false };
      let bytesDone = 0;
      let filesDone = 0;
      let lastEmit = 0;
      const progress = (current: string, force = false) => {
        const now = Date.now();
        if (!force && now - lastEmit < 200) return;
        lastEmit = now;
        opts.onEvent({ phase: 'progress', bytesDone, totalBytes, filesDone, totalFiles, current });
      };
      const buf = Buffer.allocUnsafe(CHUNK);

      outer: for (const spec of opts.items) {
        for await (const f of walk(spec)) {
          if (cancelled) break outer;
          const label = `${spec.label}/${f.rel}`;
          let fh: fs.promises.FileHandle;
          let st: fs.Stats;
          try {
            fh = await fs.promises.open(f.abs, 'r');
            st = await fh.stat();
          } catch (err) {
            summary.failed.push({ file: label, reason: (err as NodeJS.ErrnoException).code === 'EBUSY' ? 'The file is open in another program' : 'The file could not be read' });
            filesDone++;
            continue;
          }
          try {
            await ch.sendJson({ t: 'file', item: spec.id, rel: f.rel, size: st.size, mtime: st.mtimeMs });
            let reply = await ch.recvJson('file-reply');
            if (reply.action === 'hash') {
              // A file of the same size is already there: the other computer compares content, not size.
              let sha256: string | null = null;
              try {
                sha256 = await ch.busyWhile(hashFile(f.abs), peerKnowsBusy);
              } catch {
                /* unreadable now: the other side then keeps both */
              }
              await ch.sendJson({ t: 'file-hash', sha256 });
              reply = await ch.recvJson('file-reply');
            }
            if (reply.action === 'skip') {
              summary.skipped++;
              bytesDone += st.size;
              filesDone++;
              progress(label);
              continue;
            }
            const hash = crypto.createHash('sha256');
            let aborted = false;
            for (;;) {
              let n: number;
              try {
                n = (await fh.read(buf, 0, CHUNK, null)).bytesRead;
              } catch {
                aborted = true;
                break;
              }
              if (n === 0) break;
              const chunk = buf.subarray(0, n);
              hash.update(chunk);
              await ch.send(T_CHUNK, chunk);
              bytesDone += n;
              progress(label);
              if (cancelled) {
                aborted = true;
                break;
              }
            }
            await ch.sendJson({ t: 'file-end', sha256: hash.digest('hex'), aborted });
            const ack = await ch.recvJson('file-ack');
            filesDone++;
            if (ack.ok && ack.already) summary.skipped++;
            else if (ack.ok) {
              summary.copied++;
              summary.copiedBytes += st.size;
            } else if (!cancelled) {
              summary.failed.push({ file: label, reason: String(ack.error ?? 'Not saved') });
            }
          } finally {
            await fh.close();
          }
        }
      }
      summary.cancelled = cancelled;
      summary.seconds = Math.round((Date.now() - t0) / 1000);
      progress('', true);
      await ch.sendJson({ t: 'done' });
      await ch.recvJson('done-ack');
      opts.onEvent({ phase: 'done', summary });
      return summary;
    } finally {
      ch.close();
    }
  })();

  return {
    done,
    cancel() {
      cancelled = true;
    },
  };
}
