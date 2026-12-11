import * as crypto from 'crypto';
import * as dgram from 'dgram';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { countApps } from './apps';
import { CPace, hkdf, lvCat, PakeError, POINT_BYTES, sameTag } from './pake';

/**
 * Computer-to-computer migration over the local network.
 *
 * The Destination listens and shows a six-digit one-time code. The Source connects and the two run CPace (a
 * password-authenticated key exchange, see pake.ts) with the code, then each proves it has the same key before
 * anything else is sent. Someone without the code gets one guess per pairing, and nothing in a recorded
 * pairing lets them test guesses afterwards. The code changes after every pairing and every few minutes.
 * Every key (both directions of each connection, the session id, the extra connections) comes from the CPace
 * key through HKDF. Every frame after pairing is AES-256-GCM. Files are verified with SHA-256 before they are kept.
 *
 * MendKit 0.20 and earlier used a weaker pairing (X25519 with keys from the shared secret and the code through
 * scrypt, which a recording lets someone test codes against). It is only spoken when the technician says the
 * other computer has an older MendKit, and then only the 0.20 items travel: never settings, Wi-Fi passwords,
 * certificates or other accounts.
 */

export const BEACON_PORT = 47600;
export const DEFAULT_PORT = 47601;
/** The 0.20 protocol (and the beacon, which both versions share). */
const MAGIC = 'mendkit-migrate-1';
/** The 0.21 protocol: CPace pairing. */
const MAGIC2 = 'mendkit-migrate-2';
/** CPace channel identifier: the initiator (the new computer, which sends its share first) first. */
const PAIR_CI = lvCat(Buffer.from(MAGIC2), Buffer.from('new computer (receives)'), Buffer.from('old computer (sends)'));
/** CPace associated data: the protocol and each side's role, bound into the key so neither can be swapped. */
const AD_NEW = Buffer.from(`${MAGIC2} new computer`);
const AD_OLD = Buffer.from(`${MAGIC2} old computer`);
/** The fixed CPace inputs of a pairing (for tests that check a recording). */
export const PAIRING_PARAMS = { ci: PAIR_CI, adNew: AD_NEW, adOld: AD_OLD, magic: MAGIC2, legacyMagic: MAGIC } as const;
/** How long a pairing (or the join of an extra connection) may take before the connection is dropped. */
const PAIRING_MS = 30000;
/** How long a code shown on the Receive screen stays valid when nobody uses it. */
export const CODE_LIFETIME_MS = 10 * 60 * 1000;
/** The items MendKit 0.20 could move. With an older MendKit on the other side, nothing else travels. */
/** Browser items that carry only their Bookmarks file over the older pairing, as in 0.20. */
const LEGACY_BOOKMARKS_ONLY: ReadonlySet<string> = new Set(['chrome-bookmarks', 'edge-bookmarks']);
export const LEGACY_ITEMS: ReadonlySet<string> = new Set(['desktop', 'documents', 'pictures', 'music', 'videos', 'downloads', 'firefox', 'thunderbird', 'libreoffice', 'vscode', 'chrome-bookmarks', 'edge-bookmarks']);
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
  /** If set, only files whose names end with one of these (".pst", ".oft") are moved, anywhere under the root. */
  ext?: string[];
  /** Names (files or folders, anywhere under the root) that never travel, checked as the files are sent: saved passwords and sign-in stores. */
  skip?: RegExp;
  /** Folders (full paths) under the root that are never read: MendKit's own data folder when MendKit runs from Downloads or the Desktop. */
  skipPaths?: string[];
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
  /** Items the other computer has no place for (an older MendKit there), left out of the transfer. */
  skippedItems?: { id: string; label: string; reason: string }[];
  /** The speed measured on the link, in bytes per second. */
  speed?: number;
  /** How many files were in flight at once. */
  parallel?: number;
  /** Top up only: what changed since the main move. */
  topUp?: TopUpSummary;
  /** Who sent it (destination side), when the other MendKit says. */
  from?: PeerInfo;
  /** Files that were already on the new computer and were replaced; each one replaced is kept at keptAt. */
  replaced?: { file: string; keptAt: string }[];
  /**
   * Shortcuts (.lnk, .url and the like) whose name was already taken here, usually by the same program installed
   * on this computer: the old computer's copy was not added beside it as "(migrated)".
   */
  shortcutsHere?: string[];
}

/** What a top-up did, file by file (relative names as "Documents/letter.docx"). */
export interface TopUpSummary {
  /** New on the old computer since the main move. */
  added: string[];
  /** Changed on the old computer and untouched here since the main move: the copy here was brought up to date. */
  updated: string[];
  /** Changed on the old computer AND changed here: the new version was saved beside it ("(migrated)"). */
  keptBoth: string[];
  /** Not changed on the old computer since the main move (also when removed here since: it is not brought back). */
  unchanged: number;
  /** Changed on the old computer, but MendKit's copy was deleted here since the main move: not brought back. */
  deletedHere?: string[];
}

/** What a MendKit 0.21 or later tells the other side about the computer and account it runs on. */
export interface PeerInfo {
  name: string;
  /** A random id kept by that copy of MendKit, so a top-up finds the main move it belongs to. */
  machine?: string;
  platform?: string;
  user?: string;
  home?: string;
  version?: string;
  /** Other accounts sent in the same move (their items have ids "u<n>:<item>"). */
  accounts?: { n: number; name: string; home: string }[];
}

export type MigrateEvent =
  | { phase: 'waiting' | 'paired' | 'locked'; peer?: string }
  | { phase: 'manifest'; peer: string; items: ScannedItem[]; totalBytes: number; totalFiles: number }
  | { phase: 'progress'; bytesDone: number; totalBytes: number; filesDone: number; totalFiles: number; current: string; bytesPerSecond?: number; etaSeconds?: number }
  | { phase: 'speed'; bytesPerSecond: number; parallel: number }
  | { phase: 'older-peer'; message: string }
  /** Receive screen: the one-time code changed (after a pairing attempt, or when it expired). */
  | { phase: 'code'; code: string; why: 'used' | 'expired' }
  /** Receive screen: a computer using the 0.20 pairing tried to connect and was refused (not allowed here). */
  | { phase: 'older-refused'; message: string }
  /** Send screen: the other computer did not answer the 0.21 pairing (it may be an older MendKit). */
  | { phase: 'pairing-unanswered'; message: string }
  | { phase: 'done'; summary: MigrateSummary }
  | { phase: 'error'; message: string }
  /** Send screen: the next move to this computer needs no code (peer), or that pairing ended (null). */
  | { phase: 'pairing-kept'; peer: string | null };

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

  /** One unencrypted pairing message (only used before the keys exist). */
  async readPlain(): Promise<any> {
    const n = (await this.read(4)).readUInt32BE(0);
    if (n > 4096) throw new Error('Bad handshake');
    let obj: unknown;
    try {
      obj = JSON.parse((await this.read(n)).toString('utf8'));
    } catch (err) {
      if (err instanceof SyntaxError) throw new Error('Bad handshake');
      throw err;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('Bad handshake');
    return obj;
  }

  writePlain(obj: unknown): Promise<void> {
    return this.write(plainFrame(obj));
  }

  /** Every frame from now on is encrypted with these keys (one per direction, never used by another connection). */
  setKeys(send: Buffer, recv: Buffer, confirmed: boolean): void {
    this.sendKey = send;
    this.recvKey = recv;
    this.sendCtr = 0n;
    this.recvCtr = 0n;
    this.confirmed = confirmed;
  }

  /** True once both sides proved they hold the same keys (0.21 pairing): a frame that fails then was tampered with. */
  private confirmed = false;

  /**
   * Pairs this connection with the one-time code (CPace, then key confirmation both ways) and returns the
   * session's keys. The destination side is for tests and tools; startDestination pairs with pairAsDestination.
   */
  async handshake(role: 'source' | 'destination', code: string, o: PairOptions = {}): Promise<SessionKeys> {
    if (role === 'source') return pairAsSource(this, code, o);
    const first = await this.readPlain();
    if (first.magic !== MAGIC2 || first.join !== undefined) throw new PairingError('bad-message', 'Not a MendKit 0.21 pairing');
    return pairAsDestination(this, first, code, o);
  }

  /**
   * The pairing of MendKit 0.20 and earlier: X25519, then keys from the shared secret and the code through scrypt.
   * Not a PAKE: whoever receives the old computer's first encrypted message can test codes against it on their
   * own equipment. Only used when the technician says the other computer has an older MendKit.
   * `first` is the old computer's first message when the new computer has already read it.
   */
  async legacyHandshake(role: 'source' | 'destination', code: string, first?: any): Promise<void> {
    const kp = crypto.generateKeyPairSync('x25519');
    const myPub = kp.publicKey.export({ type: 'spki', format: 'der' });
    let peerPub: Buffer;
    if (role === 'source') {
      await this.writePlain({ magic: MAGIC, pub: myPub.toString('base64') });
      peerPub = Buffer.from(String((await this.readPlain()).pub), 'base64');
    } else {
      const hello = first ?? (await this.readPlain());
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
    const [send, recv] = role === 'source' ? [a, b] : [b, a];
    this.setKeys(send, recv, false);
  }

  private nonce(ctr: bigint): Buffer {
    const n = Buffer.alloc(12);
    n.writeBigUInt64BE(ctr, 4);
    return n;
  }

  async send(type: number, payload: Buffer): Promise<void> {
    if (!this.sendKey) throw new Error('Not paired');
    const c = crypto.createCipheriv('aes-256-gcm', this.sendKey, this.nonce(this.sendCtr++));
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
    if (!this.recvKey) throw new Error('Not paired');
    const d = crypto.createDecipheriv('aes-256-gcm', this.recvKey, this.nonce(this.recvCtr++));
    d.setAuthTag(body.subarray(n - 16));
    let plain: Buffer;
    try {
      plain = Buffer.concat([d.update(body.subarray(0, n - 16)), d.final()]);
    } catch {
      // Before 0.21 the first frame was the only check of the code. After a confirmed pairing it means tampering.
      throw new Error(this.confirmed ? 'The connection was changed on the way or damaged. The transfer was stopped.' : 'wrong-code');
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

// ---------- pairing (0.21) ----------

/** An unencrypted pairing message as it goes on the wire (4-byte length, then JSON). */
function plainFrame(obj: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length);
  return Buffer.concat([head, body]);
}

/** Keys of one paired session, all from the CPace key (ISK) through HKDF-SHA-512 with the session id as salt. */
export interface SessionKeys {
  /** The CPace session id: both sides' random nonces. */
  sid: Buffer;
  /** First connection, old computer to new. */
  oldToNew: Buffer;
  /** First connection, new computer to old. */
  newToOld: Buffer;
  /** Names the session to an extra connection. Not a secret: joining also needs `laneKey`. */
  sessionId: string;
  /** Extra connections prove they belong to the session with keys from this one. */
  laneKey: Buffer;
  /**
   * Kept in memory (never on disk) by both computers for a while after pairing, so the next move between them
   * needs no new code (see resumeAsSource). The same for every move resumed from one pairing.
   */
  pairKey: Buffer;
  /** Names the kept pairing to the new computer. Not a secret: resuming also needs `pairKey`. */
  pairId: string;
}

/** A pairing both computers keep in memory after the code was used once. */
export interface KeptPairing {
  id: string;
  key: Buffer;
}

/** How long a kept pairing lasts when nobody uses it. Closing MendKit, or Stop receiving, forgets it sooner. */
export const KEEP_PAIRING_MS = 12 * 60 * 60 * 1000;

/**
 * Pairings kept in memory, never written anywhere, so that a second move between the same two computers (the
 * programs after the files, or a move run again after the connection dropped) needs no new code. Resuming needs
 * the pairing's key, which only the two computers that paired with the code have.
 */
export class KeptPairings {
  private list: { id: string; key: Buffer; peer: string; until: number }[] = [];
  constructor(private readonly ttlMs = KEEP_PAIRING_MS) {}
  remember(p: KeptPairing, peer: string): void {
    const now = Date.now();
    const keep = this.list.filter((x) => x.id !== p.id && x.until > now).slice(-3);
    // Keys no longer kept are wiped (never the one being kept: a resumed move keeps the same key).
    for (const x of this.list) if (!keep.includes(x) && x.key !== p.key) x.key.fill(0);
    this.list = [...keep, { id: p.id, key: p.key, peer, until: now + this.ttlMs }];
  }
  find(id: unknown): KeptPairing | null {
    const now = Date.now();
    for (const x of this.list) if (x.until <= now) x.key.fill(0);
    this.list = this.list.filter((x) => x.until > now);
    const want = Buffer.from(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) ? id : '', 'hex');
    for (const x of this.list) if (sameTag(Buffer.from(x.id, 'hex'), want)) return { id: x.id, key: x.key };
    return null;
  }
  /** The names of the computers paired now. */
  peers(): string[] {
    const now = Date.now();
    return this.list.filter((x) => x.until > now).map((x) => x.peer);
  }
  forget(): void {
    for (const x of this.list) x.key.fill(0);
    this.list = [];
  }
}

export interface PairOptions {
  /** Random bytes (tests use a fixed sequence to compare recordings). */
  random?: (n: number) => Buffer;
  /** Called with each unencrypted pairing message this side sends and receives, in order (tests). */
  record?: (dir: 'sent' | 'received', msg: any) => void;
}

export type PairingFailure = 'unanswered' | 'wrong-code' | 'bad-message' | 'not-proven' | 'busy' | 'locked' | 'forgotten';

/** Why a pairing did not happen. `kind` tells the screens apart; the message is in plain words. */
export class PairingError extends Error {
  constructor(readonly kind: PairingFailure, message: string) {
    super(message);
  }
}

const NONCE_BYTES = 16;

/** Base64 of exactly `len` bytes (or at most `max`), written the one canonical way; anything else is refused. */
function field(v: unknown, len: number | { max: number }): Buffer | null {
  if (typeof v !== 'string' || v.length > 400) return null;
  const b = Buffer.from(v, 'base64');
  if (b.toString('base64') !== v) return null;
  if (typeof len === 'number' ? b.length !== len : b.length > len.max) return null;
  return b;
}
const b64 = (b: Buffer) => b.toString('base64');

export function sessionKeys(isk: Buffer, sid: Buffer): SessionKeys {
  return {
    sid,
    oldToNew: hkdf(isk, sid, `${MAGIC2} control old-to-new`, 32),
    newToOld: hkdf(isk, sid, `${MAGIC2} control new-to-old`, 32),
    sessionId: hkdf(isk, sid, `${MAGIC2} session id`, 16).toString('hex'),
    laneKey: hkdf(isk, sid, `${MAGIC2} lane key`, 32),
    ...keptFrom(hkdf(isk, sid, `${MAGIC2} stay paired`, 32)),
  };
}

const keptFrom = (pairKey: Buffer): { pairKey: Buffer; pairId: string } => ({ pairKey, pairId: hkdf(pairKey, Buffer.alloc(0), `${MAGIC2} pairing id`, 16).toString('hex') });

/** A resumed move's secrets: from the kept pairing's key and both sides' fresh nonces, so no two moves share a key. */
export function resumeSecrets(pairKey: Buffer, nonceOld: Buffer, nonceNew: Buffer): { sid: Buffer; ikm: Buffer; tagOld: Buffer; tagNew: Buffer } {
  const sid = Buffer.concat([nonceOld, nonceNew]);
  const confirm = hkdf(pairKey, sid, `${MAGIC2} resume confirm`, 32);
  return {
    sid,
    ikm: hkdf(pairKey, sid, `${MAGIC2} resume session`, 64),
    tagOld: crypto.createHmac('sha256', confirm).update('old computer').digest(),
    tagNew: crypto.createHmac('sha256', confirm).update('new computer').digest(),
  };
}

/** Fresh keys for a resumed move; the kept pairing stays the same one. */
function resumedKeys(p: KeptPairing, r: { sid: Buffer; ikm: Buffer }): SessionKeys {
  return { ...sessionKeys(r.ikm, r.sid), pairKey: p.key, pairId: p.id };
}

/**
 * A move between two computers that paired earlier, without a new code (old computer's side):
 *   1. old -> new  { magic, resume: pairing id, nonce }
 *   2. new -> old  { magic, nonce, tag }   (the new computer proves it holds the kept pairing's key)
 *   3. old -> new  { tag }                 (and so does the old computer)
 * Nothing is sent before 2 is checked. Then both directions use fresh keys from the pairing key and both nonces.
 */
export async function resumeAsSource(ch: Channel, p: KeptPairing, o: PairOptions = {}): Promise<SessionKeys> {
  const random = o.random ?? crypto.randomBytes;
  const nonceOld = Buffer.from(random(NONCE_BYTES));
  await ch.writePlain({ magic: MAGIC2, resume: p.id, nonce: b64(nonceOld) });
  let m2: any;
  try {
    m2 = await ch.readPlain();
  } catch {
    throw new PairingError('unanswered', 'The new computer did not answer. Check that it still shows the Receive screen.');
  }
  if (m2.magic !== MAGIC2) throw new PairingError('unanswered', 'The other computer did not answer MendKit\'s pairing.');
  if (m2.refused === 'busy') throw new PairingError('busy', 'The new computer is busy with another transfer. Wait for it to finish, then try again.');
  if (m2.refused === 'locked') throw new PairingError('locked', 'The new computer stopped accepting connections after too many wrong codes. Choose New code there, then type the new code here.');
  if (m2.refused === 'forgotten') throw new PairingError('forgotten', 'The new computer no longer remembers this pairing (MendKit was closed there, or receiving was stopped). Type the code it shows now.');
  const nonceNew = field(m2.nonce, NONCE_BYTES);
  if (!nonceNew) throw new PairingError('bad-message', 'The other computer sent a pairing message that is not valid. Nothing was sent.');
  const r = resumeSecrets(p.key, nonceOld, nonceNew);
  if (!sameTag(r.tagNew, field(m2.tag, r.tagNew.length))) throw new PairingError('not-proven', 'The other computer could not prove it is the computer paired before, so nothing was sent. Type the code shown on the new computer to pair again.');
  await ch.writePlain({ tag: b64(r.tagOld) });
  const keys = resumedKeys(p, r);
  ch.setKeys(keys.oldToNew, keys.newToOld, true);
  return keys;
}

/** The new computer's side of a resumed move, once message 1 (`first`) has been read. */
export async function resumeAsDestination(ch: Channel, first: any, find: (id: unknown) => KeptPairing | null, o: PairOptions = {}): Promise<SessionKeys> {
  const random = o.random ?? crypto.randomBytes;
  const nonceOld = field(first.nonce, NONCE_BYTES);
  if (first.magic !== MAGIC2 || !nonceOld) throw new PairingError('bad-message', 'A pairing message that is not valid was refused.');
  const p = find(first.resume);
  if (!p) {
    await ch.writePlain({ magic: MAGIC2, refused: 'forgotten' }).catch(() => undefined);
    throw new Error('forgotten');
  }
  const nonceNew = Buffer.from(random(NONCE_BYTES));
  const r = resumeSecrets(p.key, nonceOld, nonceNew);
  await ch.writePlain({ magic: MAGIC2, nonce: b64(nonceNew), tag: b64(r.tagNew) });
  const m3 = await ch.readPlain();
  if (!sameTag(r.tagOld, field(m3.tag, r.tagOld.length))) throw new PairingError('not-proven', 'not-proven');
  const keys = resumedKeys(p, r);
  ch.setKeys(keys.newToOld, keys.oldToNew, true);
  return keys;
}

/** One extra connection's keys: from the session's lane key and both sides' fresh nonces. */
export function laneKeys(laneKey: Buffer, nonceOld: Buffer, nonceNew: Buffer): { oldToNew: Buffer; newToOld: Buffer; tagOld: Buffer; tagNew: Buffer } {
  const salt = Buffer.concat([nonceOld, nonceNew]);
  const confirm = hkdf(laneKey, salt, `${MAGIC2} lane confirm`, 32);
  return {
    oldToNew: hkdf(laneKey, salt, `${MAGIC2} lane old-to-new`, 32),
    newToOld: hkdf(laneKey, salt, `${MAGIC2} lane new-to-old`, 32),
    tagOld: crypto.createHmac('sha256', confirm).update('old computer').digest(),
    tagNew: crypto.createHmac('sha256', confirm).update('new computer').digest(),
  };
}

/**
 * The old computer's side of pairing:
 *   1. old -> new  { magic, nonce }                    (random; says "0.21 pairing")
 *   2. new -> old  { magic, nonce, y, ad }             (CPace initiator share; the session id is both nonces)
 *   3. old -> new  { y, ad, tag }                      (CPace responder share and this side's confirmation)
 *   4. new -> old  { tag }                             (sent only after the new computer checked 3)
 * Nothing but the two shares depends on the code before the confirmations, and a confirmation needs the
 * secret scalar of a side that took part. Nothing else is sent until 4 is checked.
 */
export async function pairAsSource(ch: Channel, code: string, o: PairOptions = {}): Promise<SessionKeys> {
  const random = o.random ?? crypto.randomBytes;
  const nonceOld = Buffer.from(random(NONCE_BYTES));
  const m1 = { magic: MAGIC2, nonce: b64(nonceOld) };
  await ch.writePlain(m1);
  o.record?.('sent', m1);
  let m2: any;
  try {
    m2 = await ch.readPlain();
  } catch {
    throw new PairingError('unanswered', 'The other computer did not answer MendKit\'s pairing.');
  }
  o.record?.('received', m2);
  if (m2.magic !== MAGIC2) throw new PairingError('unanswered', 'The other computer did not answer MendKit\'s pairing.');
  // Not a secret and not trusted: only so the screen can say why (anyone could also just hang up).
  if (m2.refused === 'busy') throw new PairingError('busy', 'The new computer is busy with another transfer. Wait for it to finish, or choose Stop receiving there and Receive again.');
  if (m2.refused === 'locked') throw new PairingError('locked', 'The new computer stopped accepting codes after too many wrong ones. Choose New code there, then type the new code here.');
  const nonceNew = field(m2.nonce, NONCE_BYTES);
  const yNew = field(m2.y, POINT_BYTES);
  const adNew = field(m2.ad, { max: 256 });
  if (!nonceNew || !yNew || !adNew || !adNew.equals(AD_NEW)) throw new PairingError('bad-message', 'The other computer sent a pairing message that is not valid. Nothing was sent.');
  const sid = Buffer.concat([nonceOld, nonceNew]);
  const me = new CPace('responder', Buffer.from(code, 'utf8'), PAIR_CI, sid, AD_OLD, random);
  let r;
  try {
    r = me.finish(yNew, adNew);
  } catch (err) {
    if (err instanceof PakeError) throw new PairingError('bad-message', 'The other computer sent a pairing message that is not valid. Nothing was sent.');
    throw err;
  }
  const m3 = { y: b64(me.y), ad: b64(AD_OLD), tag: b64(r.myTag) };
  await ch.writePlain(m3);
  o.record?.('sent', m3);
  let m4: any;
  try {
    m4 = await ch.readPlain();
  } catch {
    // The new computer checks our confirmation first and hangs up when it does not match: a different code.
    throw new PairingError('wrong-code', 'The code did not match. The new computer now shows a new code: type that one.');
  }
  o.record?.('received', m4);
  if (!sameTag(r.peerTag, field(m4.tag, r.peerTag.length))) throw new PairingError('not-proven', 'The other computer could not prove it knows the code, so it may not be the new computer. Nothing was sent.');
  const keys = sessionKeys(r.isk, sid);
  ch.setKeys(keys.oldToNew, keys.newToOld, true);
  return keys;
}

/** The new computer's side of pairing, once message 1 (`first`) has been read. Throws before sending 4 on any doubt. */
export async function pairAsDestination(ch: Channel, first: any, code: string, o: PairOptions = {}): Promise<SessionKeys> {
  const random = o.random ?? crypto.randomBytes;
  o.record?.('received', first);
  const nonceOld = field(first.nonce, NONCE_BYTES);
  if (first.magic !== MAGIC2 || !nonceOld) throw new PairingError('bad-message', 'A pairing message that is not valid was refused.');
  const nonceNew = Buffer.from(random(NONCE_BYTES));
  const sid = Buffer.concat([nonceOld, nonceNew]);
  const me = new CPace('initiator', Buffer.from(code, 'utf8'), PAIR_CI, sid, AD_NEW, random);
  const m2 = { magic: MAGIC2, nonce: b64(nonceNew), y: b64(me.y), ad: b64(AD_NEW) };
  await ch.writePlain(m2);
  o.record?.('sent', m2);
  const m3 = await ch.readPlain();
  o.record?.('received', m3);
  const yOld = field(m3.y, POINT_BYTES);
  const adOld = field(m3.ad, { max: 256 });
  if (!yOld || !adOld || !adOld.equals(AD_OLD)) throw new PairingError('bad-message', 'A pairing message that is not valid was refused.');
  let r;
  try {
    r = me.finish(yOld, adOld);
  } catch (err) {
    if (err instanceof PakeError) throw new PairingError('bad-message', 'A pairing message that is not valid was refused.');
    throw err;
  }
  if (!sameTag(r.peerTag, field(m3.tag, r.peerTag.length))) throw new PairingError('wrong-code', 'wrong-code');
  const m4 = { tag: b64(r.myTag) };
  await ch.writePlain(m4);
  o.record?.('sent', m4);
  const keys = sessionKeys(r.isk, sid);
  ch.setKeys(keys.newToOld, keys.oldToNew, true);
  return keys;
}

/**
 * An extra connection of a paired transfer (old computer's side):
 *   1. old -> new  { magic, join: session id, nonce }
 *   2. new -> old  { nonce, tag }   (the new computer proves it holds the session's lane key)
 *   3. old -> new  { tag }          (and so does the old computer)
 * Then both directions use keys from the lane key and both nonces, so no two connections share a key.
 */
export async function joinAsSource(ch: Channel, s: SessionKeys, o: PairOptions = {}): Promise<void> {
  const random = o.random ?? crypto.randomBytes;
  const nonceOld = Buffer.from(random(NONCE_BYTES));
  await ch.writePlain({ magic: MAGIC2, join: s.sessionId, nonce: b64(nonceOld) });
  const m2 = await ch.readPlain();
  const nonceNew = field(m2.nonce, NONCE_BYTES);
  if (!nonceNew) throw new PairingError('bad-message', 'The extra connection was refused.');
  const k = laneKeys(s.laneKey, nonceOld, nonceNew);
  if (!sameTag(k.tagNew, field(m2.tag, k.tagNew.length))) throw new PairingError('not-proven', 'An extra connection reached a computer that is not part of this transfer.');
  await ch.writePlain({ tag: b64(k.tagOld) });
  ch.setKeys(k.oldToNew, k.newToOld, true);
}

/** The new computer's side of an extra connection, once message 1 (`first`) has been read. */
export async function joinAsDestination(ch: Channel, first: any, s: SessionKeys, o: PairOptions = {}): Promise<void> {
  const random = o.random ?? crypto.randomBytes;
  const nonceOld = field(first.nonce, NONCE_BYTES);
  // The session id is compared without leaking where it differs; joining also needs the lane key below.
  const id = Buffer.from(typeof first.join === 'string' && /^[0-9a-f]{32}$/.test(first.join) ? first.join : '', 'hex');
  if (!nonceOld || !sameTag(Buffer.from(s.sessionId, 'hex'), id)) throw new Error('not-this-session');
  const nonceNew = Buffer.from(random(NONCE_BYTES));
  const k = laneKeys(s.laneKey, nonceOld, nonceNew);
  await ch.writePlain({ nonce: b64(nonceNew), tag: b64(k.tagNew) });
  const m3 = await ch.readPlain();
  if (!sameTag(k.tagOld, field(m3.tag, k.tagOld.length))) throw new Error('not-this-session');
  ch.setKeys(k.newToOld, k.oldToNew, true);
}

/**
 * What this copy of MendKit can do in a transfer, told to the other side in hello and welcome. A feature is
 * only used when both sides list it, so a MendKit 0.20 on either side gets exactly the 0.20 protocol:
 *  - hash: a file's SHA-256 can be asked for (0.20 and later).
 *  - parallel: extra encrypted connections, joined with keys from the pairing, carry files at the same time.
 *  - settings: the settings bundle (Wi-Fi, printers and the rest) is sent once, after the manifest.
 *  - probe: a short speed test after pairing, for the time estimate.
 *  - info: the computer, account and home folder of each side.
 *  - resume: both sides keep the pairing in memory for a while, so the next move needs no new code.
 */
export const FEATURES = ['hash', 'parallel', 'settings', 'probe', 'info', 'resume'];
/** Files in flight at once when both sides can (one encrypted connection each). */
export const DEFAULT_WORKERS = 4;
const MAX_WORKERS = 8;

// ---------- file walking ----------

export async function* walk(spec: ItemSpec): AsyncGenerator<{ abs: string; rel: string }> {
  const exclude = new Set((spec.exclude ?? []).map((x) => x.toLowerCase()));
  const ext = spec.ext?.map((x) => x.toLowerCase());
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
  const win = process.platform === 'win32';
  const norm = (p: string) => (win ? path.resolve(p).toLowerCase() : path.resolve(p));
  const skipPaths = new Set((spec.skipPaths ?? []).map(norm));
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
      if (exclude.has(e.name.toLowerCase()) || spec.skip?.test(e.name)) continue;
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory() && skipPaths.size && skipPaths.has(norm(path.join(spec.root, rel)))) continue;
      if (e.isDirectory()) stack.push(rel);
      else if (e.isFile() && (!ext || ext.some((x) => e.name.toLowerCase().endsWith(x)))) yield { abs: path.join(spec.root, rel), rel }; // links and special files are skipped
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
 * How a target is remembered while it is being written: Windows and Mac names ignore letter case, Linux names do
 * not; a Mac also takes "é" written as one character or as "e" and an accent as the same name.
 */
export const reserveKey = (p: string, platform: NodeJS.Platform = process.platform): string => (platform === 'linux' ? p : platform === 'darwin' ? p.normalize('NFC').toLowerCase() : p.toLowerCase());

/**
 * Where an arriving file goes without ever replacing a different file: its own name if that is free or already
 * holds the same content, else "name (restored)", "name (restored 2)" and so on.
 * A different size proves the files differ. The same size proves nothing, so the content is compared by
 * SHA-256: `sha256` is the arriving file's hash, or a function that fetches it only when it is needed. When
 * it cannot be had, a file of the same size is not taken as the same file: the arriving one goes beside it,
 * and `same` lists those files so the caller can compare once the copy has arrived.
 */
export async function freeTarget(target: string, size: number, suffix: string, sha256?: string | (() => Promise<string | null>), reserved?: Set<string>): Promise<{ target: string; exists: boolean; same: string[] }> {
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
    // Another file of the same transfer is being written there right now (files in flight at once).
    if (reserved?.has(reserveKey(cand))) continue;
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
 *
 * The file is put in place with a hard link, which the system refuses when the name is taken, so a file that
 * appears between the check and the move is never replaced; the temporary name is then removed. Where a drive
 * cannot make links (FAT, exFAT, some network shares) it looks first and then moves, as before.
 */
export async function settle(part: string, target: string, suffix: string, size: number, reserved?: Set<string>): Promise<string> {
  let to = target;
  for (let i = 0; i < 100; i++) {
    try {
      await fs.promises.link(part, to);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') break; // no links on this drive: look, then move
      to = (await freeTarget(target, size, suffix, undefined, reserved)).target;
      continue;
    }
    await fs.promises.unlink(part).catch(() => undefined);
    return to;
  }
  to = target;
  try {
    await fs.promises.lstat(to);
    to = (await freeTarget(target, size, suffix, undefined, reserved)).target;
  } catch {
    /* still free */
  }
  await fs.promises.rename(part, to);
  return to;
}

// ---------- discovery ----------

/** True for an address that only reaches computers on the same cable or link (169.254.x.x and fe80::). */
export function isLinkLocal(addr: string): boolean {
  const a = addr.replace(/^::ffff:/i, '').toLowerCase();
  return /^169\.254\./.test(a) || /^fe[89ab][0-9a-f]:/.test(a);
}

export interface LinkAddress {
  iface: string;
  address: string;
  family: 'IPv4' | 'IPv6';
  /** Only reachable over a cable straight to the other computer (or the same small network): 169.254.x.x, fe80::. */
  linkLocal: boolean;
}

/** This computer's own addresses, without the loopback. */
export function linkAddresses(ifaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = os.networkInterfaces()): LinkAddress[] {
  const out: LinkAddress[] = [];
  for (const [iface, list] of Object.entries(ifaces)) {
    for (const a of list ?? []) {
      if (a.internal) continue;
      const family = a.family === 'IPv6' || (a.family as unknown) === 6 ? 'IPv6' : 'IPv4';
      out.push({ iface, address: a.address, family, linkLocal: isLinkLocal(a.address) });
    }
  }
  return out;
}

/**
 * The addresses to show on the Receive screen: a direct cable first (Ethernet or USB-C/Thunderbolt networking
 * between the two computers, where both give themselves a 169.254.x.x address, or on Linux only an fe80::
 * address), then the home network.
 */
export function addressesForDisplay(ifaces?: NodeJS.Dict<os.NetworkInterfaceInfo[]>): { address: string; direct: boolean; iface: string }[] {
  const all = linkAddresses(ifaces);
  const v4 = all.filter((a) => a.family === 'IPv4').map((a) => ({ address: a.address, direct: a.linkLocal, iface: a.iface }));
  // An fe80:: address is only shown for a link that has no IPv4 address at all (a Linux direct cable).
  const v6 = all.filter((a) => a.family === 'IPv6' && a.linkLocal && !v4.some((x) => x.iface === a.iface)).map((a) => ({ address: `${a.address.split('%')[0]}%${a.iface}`, direct: true, iface: a.iface }));
  return [...v4, ...v6].sort((a, b) => Number(b.direct) - Number(a.direct));
}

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

/** Interfaces that have an fe80:: address, for the IPv6 beacon on a Linux direct cable. */
function ipv6LinkIfaces(): string[] {
  return [...new Set(linkAddresses().filter((a) => a.family === 'IPv6' && a.linkLocal).map((a) => a.iface))];
}

export interface FoundPeer {
  name: string;
  host: string;
  port: number;
  /** The receiving MendKit's id for this wait, so the same computer seen on two links is listed once. */
  id?: string;
  /** Seen over a direct cable (a link-local address). */
  direct: boolean;
}

/** Source side: listens for Destination computers announcing themselves on the network (and on a direct cable). */
export function discover(onPeer: (peer: FoundPeer) => void): () => void {
  const parse = (msg: Buffer, host: string) => {
    try {
      const m = JSON.parse(msg.toString('utf8'));
      if (m.magic === MAGIC && typeof m.port === 'number') onPeer({ name: String(m.name).slice(0, 64), host, port: m.port, ...(typeof m.id === 'string' ? { id: m.id.slice(0, 32) } : {}), direct: isLinkLocal(host) });
    } catch {
      /* not ours */
    }
  };
  const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
  sock.on('error', () => undefined);
  sock.on('message', (msg, rinfo) => parse(msg, rinfo.address));
  sock.bind(BEACON_PORT);
  // A Linux direct cable often has only fe80:: addresses: listen for the IPv6 beacon too.
  let sock6: dgram.Socket | null = null;
  const v6 = ipv6LinkIfaces();
  if (v6.length) {
    try {
      sock6 = dgram.createSocket({ type: 'udp6', reuseAddr: true });
      sock6.on('error', () => undefined);
      sock6.on('message', (msg, rinfo) => {
        let host = rinfo.address;
        if (isLinkLocal(host) && !host.includes('%') && v6.length === 1) host = `${host}%${v6[0]}`;
        if (!isLinkLocal(host) || host.includes('%')) parse(msg, host);
      });
      sock6.bind(BEACON_PORT, () => {
        for (const i of v6) {
          try {
            sock6!.addMembership('ff02::1', `::%${i}`);
          } catch {
            /* already a member, or not allowed here */
          }
        }
      });
    } catch {
      sock6 = null;
    }
  }
  return () => {
    for (const s of [sock, sock6]) {
      try {
        s?.close();
      } catch {
        /* already closed */
      }
    }
  };
}

// ---------- destination ----------

/** Why a file whose length differs from the announced one is not kept (grouped with "changed while copied"). */
const LENGTH_CHANGED = 'The file changed while it was being copied: its length did not match';

export interface DestinationHandle {
  /** The code to type on the old computer now. It changes after every pairing attempt and when it expires. */
  readonly code: string;
  /** A move is arriving right now. */
  readonly busy: boolean;
  port: number;
  stop(): void;
}

/** A file put in place on this computer by a transfer, for the move record that a top-up uses later. */
export interface ArrivedFile {
  item: string;
  rel: string;
  /** Where it is on this computer. */
  target: string;
  size: number;
  /** The old computer's modified time, in milliseconds. */
  mtime: number;
  sha256: string;
  /** new: saved under its own name or beside a different file; same: the same content was already there; updated: a top-up brought MendKit's own earlier copy up to date. */
  how: 'new' | 'same' | 'updated';
}

/** The main move's record of one file, which a top-up compares against. */
export interface MovedBefore {
  target: string;
  size: number;
  mtime: number;
  sha256: string;
}

export interface DestinationOptions {
  name: string;
  roots: Record<string, string>;
  /** Where to save the list of apps the old computer sends. */
  appsFile?: string;
  onEvent: (e: MigrateEvent) => void;
  port?: number;
  beacon?: boolean;
  /** This computer and account, told to a MendKit that understands it. */
  info?: Omit<PeerInfo, 'name'>;
  /** Where each item lands for this sender (another account, a subfolder per old account). Defaults to roots. */
  rootsFor?: (peer: PeerInfo) => Record<string, string>;
  /** Top up: the main move's record for this sender, or null for an ordinary transfer. */
  topUpFor?: (peer: PeerInfo) => { get(item: string, rel: string): MovedBefore | undefined } | null;
  /**
   * An ordinary move: what earlier moves from this sender put here. A move run again (after MendKit was closed or
   * the connection dropped) skips a file the record has, unchanged on both computers, without reading it again.
   */
  movedBeforeFor?: (peer: PeerInfo) => { get(item: string, rel: string): MovedBefore | undefined } | null;
  /**
   * MendKit's own data folder. What arrives inside it (the programs and settings that come with a move) is
   * MendKit's own copy, never the customer's: a move run again replaces a changed file there instead of saving
   * it beside the earlier one as "(migrated)".
   */
  ownFolder?: string;
  /** Pairings kept in memory, so the next move from a computer that paired here needs no new code. */
  pairings?: KeptPairings;
  /**
   * Moving to a new computer: a different file already at a file's place is replaced instead of keeping both
   * ("name (migrated)"). The file replaced is moved into this folder first (item/relative path), never deleted.
   * Not on the older pairing, and not in a top-up (which has its own rules for files changed here).
   */
  replaceKeepIn?: string;
  /** Every file put in place (or found already here), for the move record. */
  onArrived?: (peer: PeerInfo, f: ArrivedFile) => void;
  /** The settings bundle (Wi-Fi, printers and the rest). Held in memory by the caller; it may hold Wi-Fi passwords. */
  onSettings?: (peer: PeerInfo, bundle: unknown) => void;
  /** Most connections one sender may use at once. */
  maxWorkers?: number;
  /**
   * The technician confirmed that the old computer has MendKit 0.20 or earlier: its weaker pairing is accepted,
   * and from such a computer only the 0.20 items are taken (no settings, nothing for other accounts, no top-up
   * replacing earlier copies). A 0.21 old computer still pairs the strong way.
   */
  allowLegacy?: boolean;
  /** How long a code stays valid when nobody uses it (default 10 minutes). */
  codeLifetimeMs?: number;
  /** How long a connection may take to pair (default 30 seconds). */
  pairingMs?: number;
}

const clean = (v: unknown, n = 260): string | undefined => (typeof v === 'string' && v.length && !/[\0]/.test(v) ? v.slice(0, n) : undefined);

function peerFrom(hello: any): PeerInfo {
  const accounts = Array.isArray(hello.accounts)
    ? hello.accounts
        .slice(0, 20)
        .map((a: any) => ({ n: Number(a?.n), name: clean(a?.name, 128) ?? '', home: clean(a?.home) ?? '' }))
        .filter((a: { n: number; name: string; home: string }) => Number.isInteger(a.n) && a.n > 0 && a.n < 100 && a.name && a.home)
    : [];
  return { name: String(hello.name ?? '').slice(0, 64), machine: clean(hello.machine, 64), platform: ['win32', 'darwin', 'linux'].includes(hello.platform) ? hello.platform : undefined, user: clean(hello.user, 128), home: clean(hello.home), version: clean(hello.version, 32), ...(accounts.length ? { accounts } : {}) };
}

interface Session {
  /** The paired session's keys; null for an old computer on the 0.20 pairing (no extra connections then). */
  keys: SessionKeys | null;
  /** The old computer uses the 0.20 pairing: only the 0.20 items, no settings, no top-up replacing files. */
  legacy: boolean;
  peer: PeerInfo;
  peerHashes: boolean;
  roots: Record<string, string>;
  topUp: { get(item: string, rel: string): MovedBefore | undefined } | null;
  /** What earlier moves from this sender put here (an ordinary move), for skipping without reading again. */
  prior: { get(item: string, rel: string): MovedBefore | undefined } | null;
  summary: MigrateSummary;
  bytesDone: number;
  filesDone: number;
  totalBytes: number;
  totalFiles: number;
  lastEmit: number;
  /** Targets being written right now, so two files in flight never pick the same name. */
  reserved: Set<string>;
  /** Files this move put in place, so replacing a database never moves aside a journal file that came with it. */
  placed: Set<string>;
  workers: Set<Channel>;
  control: Channel;
}

/** Failures of connections that never paired, and need no word on the screen. */
const QUIET = new Set(['not-this-session', 'busy', 'older-refused', 'forgotten', 'Not a MendKit connection', 'Bad handshake']);

/**
 * Program shortcuts: one whose name is taken here is the same program's (installed here too), so it is not added
 * beside it. Web links (.url, .webloc) are the customer's own and arrive as usual.
 */
export const SHORTCUT_NAME = /\.(lnk|appref-ms|desktop)$/i;
const SHORTCUT = SHORTCUT_NAME;

/** "name (migrated).ext" or "name (migrated 2).ext": a copy MendKit 0.21.0 saved beside its own earlier one. */
const AGAIN = /^(.*) \(migrated(?: \d+)?\)(\.[^.\\/]*)?$/;

/**
 * The files of one folder of MendKit's own staging (the programs and settings that came with a move), each under
 * its own name. MendKit 0.21.0 saved a file that changed between two moves beside the first copy, as
 * "name (migrated).ext": such a copy is folded into the file of the same name, and the newest of them is used.
 * A "(migrated)" file with no file of the plain name beside it keeps its name.
 */
export function stagedFiles(dir: string, names: string[]): { name: string; file: string }[] {
  const groups = new Map<string, string[]>();
  for (const n of names) {
    const m = AGAIN.exec(n);
    const base = m ? `${m[1]}${m[2] ?? ''}` : n;
    groups.set(base, [...(groups.get(base) ?? []), n]);
  }
  const out: { name: string; file: string }[] = [];
  for (const [base, list] of groups) {
    if (list.length === 1 || !list.includes(base)) {
      for (const n of list) out.push({ name: n, file: path.join(dir, n) });
      continue;
    }
    let best = base;
    let bestT = -1;
    for (const n of list) {
      let t = -1;
      try {
        t = fs.statSync(path.join(dir, n)).mtimeMs;
      } catch {
        continue;
      }
      if (t > bestT) [best, bestT] = [n, t];
    }
    out.push({ name: base, file: path.join(dir, best) });
  }
  return out;
}

/** Is `p` inside folder `dir` (or the folder itself)? */
function inside(dir: string, p: string): boolean {
  const win = process.platform === 'win32';
  const a = path.resolve(dir);
  const b = path.resolve(p);
  const r = win ? path.relative(a.toLowerCase(), b.toLowerCase()) : path.relative(a, b);
  return !r.startsWith('..') && !path.isAbsolute(r);
}

/** An item id as a folder name ("u1:documents" becomes "u1-documents"). */
const safeRelPath = (id: string) => id.replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 64) || 'item';

/** Moves a file, across drives too (copied, then removed). */
async function moveAny(from: string, to: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(to), { recursive: true });
  try {
    await fs.promises.rename(from, to);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
    await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL);
    await fs.promises.unlink(from);
  }
}

/** Moves the file at `target` into the folder for replaced files, under a free name there. Returns where it went. */
async function keepReplaced(target: string, want: string): Promise<string> {
  const ext = path.extname(want);
  const stem = want.slice(0, want.length - ext.length);
  for (let n = 1; n < 1000; n++) {
    const to = n === 1 ? want : `${stem} (${n})${ext}`;
    try {
      await fs.promises.lstat(to);
      continue; // taken (an earlier move): the next name
    } catch {
      /* free */
    }
    await moveAny(target, to);
    return to;
  }
  throw new Error('Too many earlier copies are kept for this file');
}

/** The same folder, by name (Windows ignores capitals). */
function sameFolder(a: string, b: string): boolean {
  const x = path.dirname(path.resolve(a));
  const y = path.dirname(path.resolve(b));
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

export async function startDestination(opts: DestinationOptions): Promise<DestinationHandle> {
  const newCode = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
  let code = newCode();
  const waitId = crypto.randomBytes(6).toString('hex');
  const maxWorkers = Math.max(1, Math.min(MAX_WORKERS, opts.maxWorkers ?? MAX_WORKERS));
  const lifetime = Math.max(100, opts.codeLifetimeMs ?? CODE_LIFETIME_MS);
  const pairingMs = Math.max(100, opts.pairingMs ?? PAIRING_MS);
  let failures = 0;
  let control: Channel | null = null;
  let session: Session | null = null;
  let stopped = false;
  let expiry: NodeJS.Timeout | null = null;
  let toldOlder = 0;
  const open = new Set<Channel>();

  /** A new one-time code. The one before is never accepted again. */
  const rotate = (why: 'used' | 'expired') => {
    let next = newCode();
    while (next === code) next = newCode();
    code = next;
    if (expiry) clearTimeout(expiry);
    expiry = null;
    if (stopped) return;
    expiry = setTimeout(() => rotate('expired'), lifetime);
    expiry.unref();
    opts.onEvent({ phase: 'code', code, why });
  };
  /** The code for one pairing attempt: used up by it, whatever the outcome, before anything is sent back. */
  const takeCode = () => {
    const c = code;
    rotate('used');
    return c;
  };

  const progress = (s: Session, current: string, force = false) => {
    const now = Date.now();
    if (!force && now - s.lastEmit < 200) return;
    s.lastEmit = now;
    opts.onEvent({ phase: 'progress', bytesDone: s.bytesDone, totalBytes: s.totalBytes, filesDone: s.filesDone, totalFiles: s.totalFiles, current });
  };

  const server = net.createServer((sock) => {
    // Locked after five failed pairings. A few connections may be pairing at once besides a transfer's own.
    if (failures >= 5 || open.size >= maxWorkers + 4) {
      sock.on('error', () => undefined);
      sock.end(plainFrame({ magic: MAGIC2, refused: failures >= 5 ? 'locked' : 'busy' }));
      setTimeout(() => sock.destroy(), 1000).unref();
      return;
    }
    const ch = new Channel(sock);
    open.add(ch);
    sock.setTimeout(120000, () => sock.destroy());
    const state = { usedCode: false, paired: false, resuming: false };
    handle(ch, state)
      .catch((err: Error) => {
        const kind = err instanceof PairingError ? err.kind : err.message === 'wrong-code' ? 'wrong-code' : null;
        if (state.resuming && (kind === 'not-proven' || kind === 'bad-message')) {
          // A computer named an earlier pairing but could not prove it holds its key. The code is not involved.
          failures++;
          opts.onEvent(failures >= 5 ? { phase: 'locked' } : { phase: 'error', message: 'A computer tried to continue an earlier pairing and could not prove it was the one paired, so it was refused.' });
        } else if (kind === 'wrong-code' || kind === 'bad-message') {
          failures++;
          opts.onEvent(
            failures >= 5
              ? { phase: 'locked' }
              : { phase: 'error', message: kind === 'wrong-code' ? 'Someone entered the wrong code. The code has changed: type the new one on the old computer.' : 'A connection that was not a valid MendKit pairing was refused. The code has changed.' },
          );
        } else if (stopped) {
          /* stopped on purpose */
        } else if (!state.paired) {
          // Pairing began with the code and then stopped (the old computer gave up, or the time ran out).
          if (state.usedCode) opts.onEvent({ phase: 'error', message: 'A pairing attempt stopped before it finished. The code has changed: type the new one on the old computer.' });
          else if (!QUIET.has(err.message)) opts.onEvent({ phase: 'error', message: err.message });
        } else {
          opts.onEvent({ phase: 'error', message: err.message });
          // One connection of a transfer failed: end the others too, so the old computer sees it and can start again.
          const s = session;
          if (s && (s.control === ch || s.workers.has(ch))) for (const c of [s.control, ...s.workers]) if (c !== ch) c.close();
        }
      })
      .finally(() => {
        ch.close();
        open.delete(ch);
        if (control === ch) {
          control = null;
          session = null;
        }
      });
  });

  /**
   * One connection: the first message says what it is. A 0.21 pairing (one at a time, with the current code),
   * an extra connection of the paired transfer (with keys from that pairing), or the 0.20 pairing, which is
   * refused unless the technician allowed an older MendKit. Pairing must finish within `pairingMs`.
   */
  async function handle(ch: Channel, state: { usedCode: boolean; paired: boolean; resuming: boolean }): Promise<void> {
    const deadline = setTimeout(() => ch.close(), pairingMs);
    try {
      const first = await ch.readPlain();
      if (first.magic === MAGIC2 && first.join !== undefined) {
        const s = session;
        if (!s || !s.keys || s.workers.size + 1 >= maxWorkers) throw new Error('not-this-session');
        await joinAsDestination(ch, first, s.keys);
        clearTimeout(deadline);
        if (session !== s) throw new Error('not-this-session');
        state.paired = true;
        return await worker(ch, s);
      }
      if (first.magic === MAGIC2 && first.resume !== undefined) {
        // A computer that paired here before, starting another move without a new code. The code stays as it is.
        if (session || control) {
          await ch.writePlain({ magic: MAGIC2, refused: 'busy' }).catch(() => undefined);
          throw new Error('busy');
        }
        control = ch;
        state.resuming = true;
        const keys = await resumeAsDestination(ch, first, (id) => opts.pairings?.find(id) ?? null);
        const hello = await ch.recvJson('hello');
        clearTimeout(deadline);
        state.paired = true;
        return await receive(ch, hello, keys);
      }
      if (first.magic === MAGIC2) {
        if (session || control) {
          await ch.writePlain({ magic: MAGIC2, refused: 'busy' }).catch(() => undefined);
          throw new Error('busy');
        }
        control = ch;
        state.usedCode = true;
        const keys = await pairAsDestination(ch, first, takeCode());
        const hello = await ch.recvJson('hello');
        clearTimeout(deadline);
        state.paired = true;
        return await receive(ch, hello, keys);
      }
      if (first.magic === MAGIC) {
        if (!opts.allowLegacy) {
          if (Date.now() - toldOlder > 5000) {
            toldOlder = Date.now();
            opts.onEvent({ phase: 'older-refused', message: 'A computer with an older MendKit (0.20 or earlier) tried to connect. Its pairing is weaker, so it was refused. Update MendKit on the old computer and send again. If you cannot, choose "Accept an older MendKit": then only files move, and settings, Wi-Fi passwords and certificates stay behind.' });
          }
          throw new Error('older-refused');
        }
        if (session || control) throw new Error('busy');
        control = ch;
        state.usedCode = true;
        await ch.legacyHandshake('destination', takeCode(), first);
        // The 0.20 pairing checks the code here: the first encrypted message does not open with the wrong one.
        const hello = await ch.recvJson('hello');
        clearTimeout(deadline);
        state.paired = true;
        return await receive(ch, hello, null);
      }
      throw new Error('Not a MendKit connection');
    } finally {
      clearTimeout(deadline);
    }
  }

  async function worker(ch: Channel, s: Session): Promise<void> {
    s.workers.add(ch);
    try {
      await ch.sendJson({ t: 'welcome', name: opts.name, roots: Object.keys(s.roots), features: FEATURES });
      for (;;) {
        const msg = await ch.recvJson();
        if (msg.t === 'done') {
          await ch.sendJson({ t: 'done-ack' });
          return;
        }
        if (msg.t !== 'file') throw new Error('Unexpected message');
        await receiveFile(ch, msg, s);
      }
    } finally {
      s.workers.delete(ch);
    }
  }

  /** The first connection's transfer. `keys` is null for an old computer on the 0.20 pairing. */
  async function receive(ch: Channel, hello: any, keys: SessionKeys | null): Promise<void> {
    const legacy = keys === null;
    const said: string[] = Array.isArray(hello.features) ? hello.features.map(String) : [];
    // On the 0.20 pairing only what 0.20 knew is used: whatever else that computer claims is ignored.
    const features = legacy ? said.filter((f) => f === 'hash') : said;
    const peer: PeerInfo = legacy ? { name: String(hello.name ?? '').slice(0, 64) } : peerFrom(hello);
    // An older MendKit on the other computer cannot send a file's hash on request: then a file of the same size
    // is received anyway and compared once it has arrived.
    const peerHashes = features.includes('hash');
    const parallel = !legacy && features.includes('parallel');
    const allRoots = opts.rootsFor ? opts.rootsFor(peer) : opts.roots;
    const roots = legacy ? Object.fromEntries(Object.entries(allRoots).filter(([id]) => LEGACY_ITEMS.has(id))) : allRoots;
    const summary: MigrateSummary = { role: 'destination', peer: peer.name, copied: 0, copiedBytes: 0, skipped: 0, failed: [], seconds: 0, appsListed: 0, cancelled: false, ...(features.includes('info') ? { from: peer } : {}) };
    // A top-up may replace MendKit's own earlier copies; never on the weaker pairing.
    const topUp = !legacy && opts.topUpFor ? opts.topUpFor(peer) : null;
    if (topUp) summary.topUp = { added: [], updated: [], keptBoth: [], unchanged: 0, deletedHere: [] };
    // An ordinary move uses what earlier moves from this computer put here; never on the weaker pairing.
    const prior = !legacy && !topUp && opts.movedBeforeFor ? opts.movedBeforeFor(peer) : null;
    const s: Session = { keys, legacy, peer, peerHashes, roots, topUp, prior, summary, bytesDone: 0, filesDone: 0, totalBytes: 0, totalFiles: 0, lastEmit: 0, reserved: new Set(), placed: new Set(), workers: new Set(), control: ch };
    session = s;
    // Kept in memory so the next move from this computer needs no new code (only on the 0.21 pairing).
    if (keys && opts.pairings && features.includes('resume')) opts.pairings.remember({ id: keys.pairId, key: keys.pairKey }, peer.name);
    await ch.sendJson(
      legacy
        ? { t: 'welcome', name: opts.name, roots: Object.keys(roots), features: ['hash'] }
        : { t: 'welcome', name: opts.name, roots: Object.keys(roots), features: FEATURES, ...(parallel ? { workers: maxWorkers } : {}), ...(features.includes('info') ? opts.info ?? {} : {}) },
    );
    opts.onEvent({ phase: 'paired', peer: peer.name });

    const manifest = await ch.recvJson('manifest');
    s.totalBytes = Number(manifest.totalBytes) || 0;
    s.totalFiles = Number(manifest.totalFiles) || 0;
    if (opts.appsFile) {
      // The app list stays until a list (or a move) from another computer arrives: a second move from the same
      // computer (the files first, the programs later) keeps the list that came with the first.
      const fromFile = `${opts.appsFile}.from`;
      const from = peer.machine ?? `name-${peer.name}`;
      if (manifest.apps) {
        fs.writeFileSync(opts.appsFile, JSON.stringify(manifest.apps));
        fs.writeFileSync(fromFile, from);
        summary.appsListed = countApps(manifest.apps);
      } else {
        let was: string | null = null;
        try {
          was = fs.readFileSync(fromFile, 'utf8');
        } catch {
          /* none kept */
        }
        if (was !== from) {
          fs.rmSync(opts.appsFile, { force: true });
          fs.rmSync(fromFile, { force: true });
        }
      }
    }
    // Settings (Wi-Fi passwords, certificates) only ever arrive over the 0.21 pairing.
    if (!legacy && manifest.settings === true && features.includes('settings')) {
      const m = await ch.recvJson('settings');
      // Kept in memory by the caller only: it can hold Wi-Fi passwords, which never go to a file or the log.
      opts.onSettings?.(peer, m.bundle);
    }
    opts.onEvent({ phase: 'manifest', peer: peer.name, items: manifest.items ?? [], totalBytes: s.totalBytes, totalFiles: s.totalFiles });
    await ch.sendJson({ t: 'ready' });

    const t0 = Date.now();
    for (;;) {
      const msg = await ch.recvJson();
      if (msg.t === 'done') break;
      if (msg.t === 'probe' && !s.legacy) {
        // A short speed test: the data is read and dropped.
        for (;;) {
          const f = await ch.recv();
          if (f.type === T_CHUNK) continue;
          const end = JSON.parse(f.payload.toString('utf8'));
          if (end.t !== 'probe-end') throw new Error('Unexpected message');
          break;
        }
        await ch.sendJson({ t: 'probe-ack' });
        continue;
      }
      if (msg.t !== 'file') throw new Error('Unexpected message');
      await receiveFile(ch, msg, s);
    }
    // The sender ends the extra connections first; give their last replies a moment to settle.
    for (let i = 0; i < 100 && s.workers.size; i++) await new Promise((r) => setTimeout(r, 50));
    summary.seconds = Math.round((Date.now() - t0) / 1000);
    progress(s, '', true);
    await ch.sendJson({ t: 'done-ack' });
    opts.onEvent({ phase: 'done', summary });
  }

  async function receiveFile(ch: Channel, msg: any, s: Session): Promise<void> {
    const { summary } = s;
    const label = `${msg.item}/${msg.rel}`;
    const item = String(msg.item);
    const size = Number(msg.size) || 0;
    const mtime = Number(msg.mtime) || Date.now();
    const rel = String(msg.rel);
    // Only the folders named for this sender: never a name every object has ("__proto__", "constructor").
    const root = Object.prototype.hasOwnProperty.call(s.roots, item) && typeof s.roots[item] === 'string' ? s.roots[item] : undefined;
    const skip = async (why: string) => {
      summary.failed.push({ file: label, reason: why });
      await ch.sendJson({ t: 'file-reply', action: 'skip' });
    };
    if (!root) return skip('This computer has no matching folder');
    // Over the older, weaker pairing a browser item brings its bookmarks only, never its history.
    if (s.legacy && LEGACY_BOOKMARKS_ONLY.has(item) && rel !== 'Bookmarks') return skip('Only bookmarks move over the older pairing');
    let target: string;
    try {
      target = safeTarget(root, rel);
    } catch (err) {
      return skip(reason(err));
    }
    // On Windows a name such as "Invoice 1:2.pdf" from a Mac is saved with a look-alike character.
    let renamed = localRel(rel) !== rel;
    // The sender's hash, asked for only when it is needed and remembered for the move record.
    let theirs: string | null = null;
    const askHash = s.peerHashes
      ? async (): Promise<string | null> => {
          if (theirs) return theirs;
          await ch.sendJson({ t: 'file-reply', action: 'hash' });
          const h = await ch.recvJson('file-hash');
          theirs = typeof h.sha256 === 'string' && /^[0-9a-f]{64}$/.test(h.sha256) ? h.sha256 : null;
          return theirs;
        }
      : undefined;
    const done = (how: 'skip' | 'copied', bytes: number) => {
      s.filesDone++;
      if (how === 'skip') s.bytesDone += bytes;
      progress(s, label);
    };

    // Top up: compare with what the main move brought.
    let replace: MovedBefore | null = null;
    const before = s.topUp?.get(item, rel);
    if (before) {
      if (before.size === size && before.mtime === Math.floor(mtime)) {
        // Not changed on the old computer since the main move. Also when it was removed here since: a top-up
        // does not bring back what the customer deleted.
        summary.skipped++;
        summary.topUp!.unchanged++;
        done('skip', size);
        return void (await ch.sendJson({ t: 'file-reply', action: 'skip' }));
      }
      // Changed on the old computer. If MendKit's copy here is exactly as it left it, that copy is brought up to date;
      // if the customer changed it here, the new version goes beside it; if the customer deleted it here, it is not
      // brought back (not even in its newer version).
      let mine = false;
      let deleted = false;
      try {
        mine = (await fs.promises.stat(before.target)).isFile() && (await ch.busyWhile(hashFile(before.target), s.peerHashes)) === before.sha256;
      } catch (err) {
        mine = false;
        deleted = (err as NodeJS.ErrnoException).code === 'ENOENT';
      }
      if (deleted) {
        summary.skipped++;
        (summary.topUp!.deletedHere ??= []).push(label);
        done('skip', size);
        return void (await ch.sendJson({ t: 'file-reply', action: 'skip' }));
      }
      if (mine && !s.reserved.has(reserveKey(before.target))) replace = before;
    }

    // A move run again: the record says this file, unchanged on the old computer, was put here before, and the
    // copy here is still as MendKit left it (same size and date). Skipped without reading either copy again.
    if (!replace && s.prior) {
      const p = s.prior.get(item, rel);
      if (p && p.size === size && Math.abs(p.mtime - mtime) < 2 && sameFolder(p.target, target)) {
        const st = await fs.promises.lstat(p.target).catch(() => null);
        // The date set here is read back to the microsecond on some systems: within 2 ms is the same date.
        if (st && st.isFile() && st.size === size && Math.abs(st.mtimeMs - p.mtime) < 2) {
          summary.skipped++;
          done('skip', size);
          return void (await ch.sendJson({ t: 'file-reply', action: 'skip' }));
        }
      }
    }

    // MendKit's own copies (the programs and settings that come with a move) are replaced when they changed.
    // Decided by where the item lands, never by the file's own path: a user folder that happens to hold MendKit's
    // data folder (MendKit run from Downloads) is still the customer's.
    const own = !replace && !!opts.ownFolder && inside(opts.ownFolder, root);
    // A move to a new computer replaces what is at the file's place (the one replaced is kept first, see below).
    const replacing = !replace && !own && !!opts.replaceKeepIn && !s.topUp && !s.legacy;
    let overwrite = false;
    if (!replace && !own && SHORTCUT.test(target)) {
      const st = await fs.promises.lstat(target).catch(() => null);
      if (st && st.isFile()) {
        summary.skipped++;
        (summary.shortcutsHere ??= []).push(label);
        done('skip', size);
        return void (await ch.sendJson({ t: 'file-reply', action: 'skip' }));
      }
    }

    let place: { target: string; exists: boolean; same: string[] };
    if (replace) place = { target: replace.target, exists: false, same: [] };
    else if ((own || replacing) && !s.reserved.has(reserveKey(target))) {
      const st = await fs.promises.lstat(target).catch((err: NodeJS.ErrnoException) => (err.code === 'ENOENT' ? null : undefined));
      if (st === null) place = { target, exists: false, same: [] };
      else if (st && st.isFile()) {
        let same = false;
        if (st.size === size && askHash) {
          const w = await askHash();
          same = !!w && (await ch.busyWhile(hashFile(target), s.peerHashes).catch(() => null)) === w;
        }
        place = { target, exists: same, same: [] };
        overwrite = !same;
      } else {
        try {
          place = await ch.busyWhile(freeTarget(target, size, 'migrated', askHash, s.reserved), s.peerHashes);
        } catch (err) {
          return skip(reason(err));
        }
      }
    } else {
      try {
        // Never overwrite, and never take a file of the same size for the same file: the content decides. A copy
        // that can send its file's hash is asked for it only when a file of the same size is already here.
        place = await ch.busyWhile(freeTarget(target, size, 'migrated', askHash, s.reserved), s.peerHashes);
      } catch (err) {
        return skip(reason(err));
      }
    }
    if (place.exists) {
      summary.skipped++;
      done('skip', size);
      if (theirs) opts.onArrived?.(s.peer, { item, rel, target: place.target, size, mtime, sha256: theirs, how: 'same' });
      return void (await ch.sendJson({ t: 'file-reply', action: 'skip' }));
    }
    target = place.target;
    const reservedName = reserveKey(target);
    s.reserved.add(reservedName);
    try {
      await ch.sendJson({ t: 'file-reply', action: 'send' });
      const hash = crypto.createHash('sha256');
      let fh: fs.promises.FileHandle | null = null;
      let error: string | null = null;
      // The temporary file this transfer made, and only that one: '' until it exists, so a name that was taken
      // (a file of the customer's, or another file in flight) is never written over or removed.
      let part = '';
      const openPart = async (t: string) => {
        await fs.promises.mkdir(path.dirname(t), { recursive: true });
        for (let n = 1; ; n++) {
          const p = n === 1 ? `${t}.mendkit-part` : `${t}.${n}.mendkit-part`;
          try {
            const h = await fs.promises.open(p, 'wx');
            part = p;
            return h;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST' || n >= 50) throw err;
          }
        }
      };
      try {
        try {
          fh = await openPart(target);
        } catch (err) {
          // A drive that cannot hold the name (a FAT, exFAT or NTFS drive given ":" on a Mac or Linux computer):
          // save it under a name Windows can hold instead, and say so.
          if (process.platform === 'win32' || replace || !nameRefused(err) || windowsRel(rel) === rel) throw err;
          const alt = await freeTarget(safeTarget(root, windowsRel(rel)), size, 'migrated', undefined, s.reserved);
          s.reserved.delete(reservedName);
          target = alt.target;
          s.reserved.add(reserveKey(target));
          renamed = true;
          place.same = alt.same;
          fh = await openPart(target);
        }
      } catch (err) {
        error = reason(err);
      }
      // The length announced for the file: a file that arrives longer or shorter changed while it was read (or the
      // sender is not behaving), so it is not kept; nothing past the announced length is ever written.
      let received = 0;
      for (;;) {
        let f: { type: number; payload: Buffer };
        try {
          f = await ch.recv();
        } catch (err) {
          // The connection dropped part-way through this file: do not leave the unfinished piece behind.
          await fh?.close().catch(() => undefined);
          if (part) await fs.promises.unlink(part).catch(() => undefined);
          throw err;
        }
        if (f.type === T_CHUNK) {
          s.bytesDone += f.payload.length;
          received += f.payload.length;
          progress(s, label);
          if (received > size && !error) error = LENGTH_CHANGED;
          // A sender that never stops: end the transfer rather than read without end.
          if (received > size * 2 + 64 * 1024 * 1024) {
            await fh?.close().catch(() => undefined);
            if (part) await fs.promises.unlink(part).catch(() => undefined);
            throw new Error('The old computer sent far more than it said it would. The transfer was stopped.');
          }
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
        let how: ArrivedFile['how'] = 'new';
        if (!error && end.aborted) error = end.changed ? 'The old computer could not finish reading this file (it changed while it was being copied)' : 'The old computer could not finish reading this file';
        if (!error && received !== size) error = LENGTH_CHANGED;
        if (!error && got !== end.sha256) error = 'The copy did not match the original';
        if (!error) {
          try {
            if (replace) {
              // The one case where a file here is replaced: MendKit's own earlier copy, checked again now that the new
              // version is ready. If the customer changed it in the meantime, the new version goes beside it instead.
              let still = false;
              try {
                still = (await hashFile(replace.target)) === replace.sha256;
              } catch {
                still = false;
              }
              if (still) {
                await fs.promises.rename(part, replace.target);
                how = 'updated';
              } else target = await settle(part, (await freeTarget(replace.target, size, 'migrated', undefined, s.reserved)).target, 'migrated', size, s.reserved);
              const m = new Date(mtime);
              await fs.promises.utimes(target, m, m);
            } else if (overwrite) {
              // MendKit's own earlier copy (a move run before), or, on a move to a new computer, the file that was
              // there: kept first in the folder for replaced files, then the new one takes its place.
              let kept: string | null = null;
              const sides: { at: string; keptAt: string }[] = [];
              const isFile = (p: string) => fs.promises.lstat(p).then((st) => st.isFile(), () => false);
              if (replacing && (await isFile(target))) {
                const keepAt = path.join(opts.replaceKeepIn!, safeRelPath(item), ...rel.split('/').filter((x) => x && x !== '.' && x !== '..'));
                kept = await keepReplaced(target, keepAt);
                // A database's journal files beside it belong to the one replaced (SQLite would apply them to the new
                // one): they go aside with it, unless this move brought them.
                for (const ext of ['-journal', '-wal', '-shm']) {
                  const side = `${target}${ext}`;
                  if (s.placed.has(reserveKey(side)) || !(await isFile(side))) continue;
                  sides.push({ at: side, keptAt: await keepReplaced(side, `${keepAt}${ext}`) });
                }
              }
              try {
                await fs.promises.rename(part, target);
              } catch (err) {
                // Put what was there back where it was, so nothing is lost.
                if (kept) await moveAny(kept, target).catch(() => undefined);
                for (const x of sides) await moveAny(x.keptAt, x.at).catch(() => undefined);
                throw err;
              }
              if (kept) (summary.replaced ??= []).push({ file: label, keptAt: kept }, ...sides.map((x) => ({ file: `${label}${x.at.slice(target.length)}`, keptAt: x.keptAt })));
              const m = new Date(mtime);
              await fs.promises.utimes(target, m, m);
            } else if (await ch.busyWhile(sameContent(place.same, got), s.peerHashes)) {
              // An older MendKit could not be asked for the hash: compare with the files of the same size now.
              await fs.promises.unlink(part).catch(() => undefined);
              how = 'same';
            } else {
              target = await settle(part, target, 'migrated', size, s.reserved);
              const m = new Date(mtime);
              await fs.promises.utimes(target, m, m);
            }
          } catch (err) {
            error = reason(err);
          }
        }
        s.filesDone++;
        if (error) {
          if (part) await fs.promises.unlink(part).catch(() => undefined);
          summary.failed.push({ file: label, reason: error });
        } else if (how === 'same') {
          summary.skipped++;
          opts.onArrived?.(s.peer, { item, rel, target: place.same[0] ?? target, size, mtime, sha256: got, how });
        } else {
          summary.copied++;
          summary.copiedBytes += size;
          s.placed.add(reserveKey(target));
          if (renamed) (summary.renamed ??= []).push({ file: label, savedAs: `${item}/${path.relative(root, target).split(path.sep).join('/')}` });
          if (summary.topUp) {
            if (how === 'updated') summary.topUp.updated.push(label);
            else if (before) summary.topUp.keptBoth.push(label);
            else summary.topUp.added.push(label);
          }
          opts.onArrived?.(s.peer, { item, rel, target, size, mtime, sha256: got, how });
        }
        await ch.sendJson({ t: 'file-ack', ok: !error, error, already: !error && how === 'same' });
        return;
      }
    } finally {
      s.reserved.delete(reservedName);
      s.reserved.delete(reserveKey(target));
    }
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
  let beacon6: dgram.Socket | null = null;
  let timer: NodeJS.Timeout | null = null;
  if (opts.beacon !== false) {
    const msg = Buffer.from(JSON.stringify({ magic: MAGIC, name: opts.name, port, id: waitId }));
    beacon = dgram.createSocket('udp4');
    beacon.on('error', () => undefined);
    const v6 = ipv6LinkIfaces();
    if (v6.length) {
      try {
        beacon6 = dgram.createSocket('udp6');
        beacon6.on('error', () => undefined);
        beacon6.bind();
      } catch {
        beacon6 = null;
      }
    }
    beacon.bind(() => {
      beacon!.setBroadcast(true);
      const tick = () => {
        broadcastAddresses().forEach((a) => beacon!.send(msg, BEACON_PORT, a, () => undefined));
        // A Linux direct cable with only fe80:: addresses: the same announcement to every computer on that link.
        for (const i of v6) beacon6?.send(msg, BEACON_PORT, `ff02::1%${i}`, () => undefined);
      };
      tick();
      timer = setInterval(tick, 2000);
    });
  }
  opts.onEvent({ phase: 'waiting' });
  // The first code also expires when nobody uses it.
  expiry = setTimeout(() => rotate('expired'), lifetime);
  expiry.unref();

  return {
    get code() {
      return code;
    },
    get busy() {
      return session !== null;
    },
    port,
    stop() {
      stopped = true;
      if (timer) clearInterval(timer);
      if (expiry) clearTimeout(expiry);
      expiry = null;
      for (const b of [beacon, beacon6]) {
        try {
          b?.close();
        } catch {
          /* already closed */
        }
      }
      for (const c of open) c.close();
      server.close();
    },
  };
}

// ---------- source ----------

export interface SourceHandle {
  done: Promise<MigrateSummary>;
  cancel(): void;
}

export interface SourceOptions {
  host: string;
  port: number;
  code: string;
  name: string;
  items: ItemSpec[];
  /** The winget export of installed apps, or null. */
  apps: unknown | null;
  onEvent: (e: MigrateEvent) => void;
  /** This computer and account, told to a MendKit that understands it. */
  info?: Omit<PeerInfo, 'name'>;
  /** The settings bundle (Wi-Fi, printers and the rest), sent only to a MendKit that understands it. */
  settings?: unknown | null;
  /** Files in flight at once when the other side can (default 4; 1 keeps the 0.20 way). */
  workers?: number;
  /** Size of the speed test after pairing (default 16 MB; 0 for none). */
  probeBytes?: number;
  /** How often an idle first connection says the transfer is still going (default 20 seconds). */
  keepAliveMs?: number;
  /** How long pairing and the new computer's first answer may take (default 30 seconds). */
  welcomeMs?: number;
  /**
   * The technician confirmed that the new computer has MendKit 0.20 or earlier. Only then is the older, weaker
   * pairing used, and then only the 0.20 items are sent: never settings, Wi-Fi passwords, certificates, other
   * accounts or this computer's account details. Without it, a computer that does not answer the 0.21 pairing
   * is never sent anything.
   */
  legacyPeer?: boolean;
  /** A pairing kept from an earlier move to this computer: used instead of a code. */
  resume?: KeptPairing;
  /**
   * Told the pairing to keep (when the new computer can resume), or null when a kept pairing no longer works.
   * The key stays in the main process: it is never sent to the screen, a log or a file.
   */
  onPairing?: (p: (KeptPairing & { peer: string }) | null) => void;
}

function connect(host: string, port: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const s = net.connect({ host, port, timeout: 10000 });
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
}

/** Bytes per second over the last few seconds, for the time left. */
class Rate {
  private points: [number, number][] = [];
  add(bytes: number): void {
    const now = Date.now();
    this.points.push([now, bytes]);
    while (this.points.length > 2 && now - this.points[0][0] > 8000) this.points.shift();
  }
  get(): number {
    if (this.points.length < 2) return 0;
    const [t0, b0] = this.points[0];
    const [t1, b1] = this.points[this.points.length - 1];
    return t1 > t0 ? ((b1 - b0) * 1000) / (t1 - t0) : 0;
  }
}

export function runSource(opts: SourceOptions): SourceHandle {
  let cancelled = false;
  const channels = new Set<Channel>();

  const done = (async (): Promise<MigrateSummary> => {
    // Count everything first so the connection is not left idle during a long scan.
    const scanned = await scanItems(opts.items);
    const ch = new Channel(await connect(opts.host, opts.port));
    channels.add(ch);
    const legacy = opts.legacyPeer === true;
    try {
      let keys: SessionKeys | null = null;
      let welcome: any;
      // The real new computer answers at once. One that keeps the connection open without answering may be
      // something else on the network: give up after a short wait.
      let late = false;
      const deadline = setTimeout(() => {
        late = true;
        ch.close();
      }, opts.welcomeMs ?? PAIRING_MS);
      try {
        if (legacy) {
          await ch.legacyHandshake('source', opts.code).catch(() => {
            throw new PairingError('unanswered', 'The new computer refused the older pairing. If it has MendKit 0.21 or later, untick "The new computer has an older MendKit" and send again.');
          });
          // Exactly what MendKit 0.20 said: no account, home folder or other accounts.
          await ch.sendJson({ t: 'hello', name: opts.name, features: ['hash'] });
        } else {
          keys = opts.resume ? await resumeAsSource(ch, opts.resume) : await pairAsSource(ch, opts.code);
          await ch.sendJson({ t: 'hello', name: opts.name, features: FEATURES, ...(opts.info ?? {}) });
        }
        welcome = await ch.recvJson('welcome');
      } catch (err) {
        if (late) throw new Error(opts.resume ? 'The new computer did not answer. Check that it still shows the Receive screen, or type the code it shows.' : 'The other computer did not answer. Check that it is the one showing this code, on the Receive screen, and try again.');
        if (opts.resume && err instanceof PairingError && (err.kind === 'forgotten' || err.kind === 'not-proven')) opts.onPairing?.(null);
        if (err instanceof PairingError) {
          if (err.kind === 'unanswered' && !legacy) {
            const message = 'The new computer did not answer MendKit\'s pairing. Check that it shows the Receive screen. If it has MendKit 0.20 or earlier, update MendKit there (best). If you cannot, tick "The new computer has an older MendKit": its pairing is weaker, so only files move, and settings, Wi-Fi passwords and certificates stay behind.';
            opts.onEvent({ phase: 'pairing-unanswered', message });
            throw new Error(message);
          }
          throw new Error(err.message);
        }
        throw new Error(legacy ? 'The code did not match. Check the six digits shown on the new computer (it shows a new code after every try).' : `The connection ended while pairing: ${(err as Error).message}`);
      } finally {
        clearTimeout(deadline);
      }
      const peer = String(welcome.name).slice(0, 64);
      const said: string[] = Array.isArray(welcome.features) ? welcome.features.map(String) : [];
      // On the older pairing only what 0.20 knew is used, whatever the other side claims.
      const theirs = legacy ? said.filter((f) => f === 'hash') : said;
      const peerKnowsBusy = theirs.includes('hash');
      if (keys && theirs.includes('resume')) opts.onPairing?.({ id: keys.pairId, key: keys.pairKey, peer });
      opts.onEvent({ phase: 'paired', peer });
      if (legacy || !theirs.includes('parallel')) opts.onEvent({ phase: 'older-peer', message: 'The new computer has an older MendKit (0.20 or earlier), paired the older, weaker way. Only files move, one at a time; settings, Wi-Fi passwords, certificates and other accounts stay behind. Update MendKit on the new computer to move those too.' });

      // Only items the other computer has a place for. An older MendKit there would refuse each file of a newer item.
      // On the older pairing only the 0.20 items go, whatever places the other side lists.
      const accepts = Array.isArray(welcome.roots) ? new Set(welcome.roots.map(String)) : null;
      const allowed = (i: ItemSpec) => (!legacy || LEGACY_ITEMS.has(i.id)) && (!accepts || accepts.has(i.id));
      // Over the older pairing a browser item sends its bookmarks only, as 0.20 did, never its history.
      const items = opts.items.filter(allowed).map((i) => (legacy && LEGACY_BOOKMARKS_ONLY.has(i.id) ? { ...i, only: ['Bookmarks'] } : i));
      const skippedItems = opts.items
        .filter((i) => !allowed(i))
        .map((i) => ({ id: i.id, label: i.label, reason: legacy ? 'Not sent: the new computer\'s MendKit is older and its pairing is weaker. Update it and run Migrate again.' : theirs.includes('parallel') ? 'The new computer has no place for this.' : 'The new computer\'s MendKit is older and cannot take this. Update it and run Migrate again.' }));
      const sent = scanned.filter((s) => items.some((i) => i.id === s.id));
      const totalBytes = sent.reduce((n, i) => n + i.bytes, 0);
      const totalFiles = sent.reduce((n, i) => n + i.files, 0);
      // Settings (with Wi-Fi passwords and certificates) never go over the older pairing.
      const withSettings = !legacy && !!opts.settings && theirs.includes('settings');
      await ch.sendJson({ t: 'manifest', items: sent, totalBytes, totalFiles, apps: opts.apps, ...(withSettings ? { settings: true } : {}) });
      if (withSettings) await ch.sendJson({ t: 'settings', bundle: opts.settings });
      await ch.recvJson('ready');
      opts.onEvent({ phase: 'manifest', peer, items: sent, totalBytes, totalFiles });

      const t0 = Date.now();
      const summary: MigrateSummary = { role: 'source', peer, copied: 0, copiedBytes: 0, skipped: 0, failed: [], seconds: 0, appsListed: countApps(opts.apps), cancelled: false, ...(skippedItems.length ? { skippedItems } : {}) };
      // A short speed test, so the time left is right from the start.
      const probe = opts.probeBytes ?? 16 * 1024 * 1024;
      if (!legacy && theirs.includes('probe') && probe > 0 && totalBytes > probe * 4) {
        const p0 = Date.now();
        await ch.sendJson({ t: 'probe' });
        const block = crypto.randomBytes(CHUNK);
        for (let n = 0; n < probe; n += CHUNK) await ch.send(T_CHUNK, block);
        await ch.sendJson({ t: 'probe-end' });
        await ch.recvJson('probe-ack');
        summary.speed = Math.round(probe / Math.max(0.001, (Date.now() - p0) / 1000));
      }

      // Extra connections, each with its own keys from this pairing (never the code again), joined to this transfer.
      const want = keys && theirs.includes('parallel') ? Math.max(1, Math.min(opts.workers ?? DEFAULT_WORKERS, Number(welcome.workers) || 1, MAX_WORKERS)) : 1;
      const lanes: Channel[] = [ch];
      for (let i = 1; i < want; i++) {
        let w: Channel | null = null;
        const limit = setTimeout(() => w?.close(), opts.welcomeMs ?? PAIRING_MS);
        try {
          w = new Channel(await connect(opts.host, opts.port));
          channels.add(w);
          await joinAsSource(w, keys!);
          await w.recvJson('welcome');
          lanes.push(w);
        } catch {
          w?.close();
          break; // fewer lanes is fine
        } finally {
          clearTimeout(limit);
        }
      }
      summary.parallel = lanes.length;
      if (summary.speed) opts.onEvent({ phase: 'speed', bytesPerSecond: summary.speed, parallel: lanes.length });

      let bytesDone = 0;
      let filesDone = 0;
      let lastEmit = 0;
      const rate = new Rate();
      const progress = (current: string, force = false) => {
        const now = Date.now();
        if (!force && now - lastEmit < 200) return;
        lastEmit = now;
        rate.add(bytesDone);
        const bps = rate.get() || summary.speed || 0;
        opts.onEvent({ phase: 'progress', bytesDone, totalBytes, filesDone, totalFiles, current, ...(bps ? { bytesPerSecond: Math.round(bps), etaSeconds: Math.round(Math.max(0, totalBytes - bytesDone) / bps) } : {}) });
      };

      // One shared list of files; each lane takes the next one when it is free.
      async function* everything(): AsyncGenerator<{ spec: ItemSpec; f: { abs: string; rel: string } }> {
        for (const spec of items) for await (const f of walk(spec)) yield { spec, f };
      }
      const queue = everything();
      let failure: Error | null = null;

      const sendFile = async (lane: Channel, spec: ItemSpec, f: { abs: string; rel: string }) => {
        const label = `${spec.label}/${f.rel}`;
        let fh: fs.promises.FileHandle;
        let st: fs.Stats;
        try {
          fh = await fs.promises.open(f.abs, 'r');
          st = await fh.stat();
        } catch (err) {
          summary.failed.push({ file: label, reason: (err as NodeJS.ErrnoException).code === 'EBUSY' ? 'The file is open in another program' : 'The file could not be read' });
          filesDone++;
          return;
        }
        try {
          await lane.sendJson({ t: 'file', item: spec.id, rel: f.rel, size: st.size, mtime: st.mtimeMs });
          let reply = await lane.recvJson('file-reply');
          if (reply.action === 'hash') {
            // A file of the same size is already there: the other computer compares content, not size.
            let sha256: string | null = null;
            try {
              sha256 = await lane.busyWhile(hashFile(f.abs), peerKnowsBusy);
            } catch {
              /* unreadable now: the other side then keeps both */
            }
            await lane.sendJson({ t: 'file-hash', sha256 });
            reply = await lane.recvJson('file-reply');
          }
          if (reply.action === 'skip') {
            summary.skipped++;
            bytesDone += st.size;
            filesDone++;
            progress(label);
            return;
          }
          const hash = crypto.createHash('sha256');
          const buf = Buffer.allocUnsafe(CHUNK);
          let aborted = false;
          let sent = 0;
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
            await lane.send(T_CHUNK, chunk);
            sent += n;
            bytesDone += n;
            progress(label);
            if (cancelled || failure) {
              aborted = true;
              break;
            }
          }
          // A file written to while it was read (a program saving it, a growing log) may be half old and half new:
          // it is not sent as finished, and a later run picks it up.
          let changed = false;
          if (!aborted) {
            const after = await fh.stat().catch(() => null);
            changed = !after || after.size !== st.size || after.mtimeMs !== st.mtimeMs || sent !== st.size;
            aborted = changed;
          }
          await lane.sendJson({ t: 'file-end', sha256: hash.digest('hex'), aborted, ...(changed ? { changed: true } : {}) });
          const ack = await lane.recvJson('file-ack');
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
      };

      // The first connection may finish its share long before a lane still sending a large file: it then tells the
      // other side every 20 seconds that the transfer is still going, so neither side gives up on a quiet link.
      let keepAlive: NodeJS.Timeout | null = null;
      const runLane = async (lane: Channel, extra: boolean) => {
        try {
          for (;;) {
            if (cancelled || failure) break;
            const next = await queue.next();
            if (next.done) break;
            await sendFile(lane, next.value.spec, next.value.f);
          }
          if (!extra && lanes.length > 1) keepAlive = setInterval(() => lane.sendJson({ t: 'busy' }).catch(() => undefined), opts.keepAliveMs ?? 20000);
          if (extra && !failure) {
            await lane.sendJson({ t: 'done' });
            await lane.recvJson('done-ack');
          }
        } catch (err) {
          // One lane failed (the connection dropped): stop the others, so the run ends and can be started again.
          failure ??= err as Error;
          for (const c of lanes) if (c !== lane) c.close();
        } finally {
          if (extra) lane.close();
        }
      };
      try {
        await Promise.all(lanes.map((lane, i) => runLane(lane, i > 0)));
      } finally {
        if (keepAlive) clearInterval(keepAlive);
      }
      if (failure) throw failure;

      summary.cancelled = cancelled;
      summary.seconds = Math.round((Date.now() - t0) / 1000);
      if (!summary.speed && summary.seconds > 0) summary.speed = Math.round(summary.copiedBytes / summary.seconds);
      progress('', true);
      await ch.sendJson({ t: 'done' });
      await ch.recvJson('done-ack');
      opts.onEvent({ phase: 'done', summary });
      return summary;
    } finally {
      for (const c of channels) c.close();
    }
  })();

  return {
    done,
    cancel() {
      cancelled = true;
    },
  };
}
