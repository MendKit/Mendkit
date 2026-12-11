import * as crypto from 'crypto';
import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js';

/**
 * CPace over ristretto255 with SHA-512 (CPACE-RISTR255-SHA512), as in the CFRG draft draft-irtf-cfrg-cpace-21.
 * The group arithmetic is @noble/curves (ristretto255 decoding, encoding, element derivation of RFC 9496 and
 * scalar multiplication); SHA-512, HMAC and HKDF are Node's own (OpenSSL).
 *
 * The six-digit code is the password (PRS). It only goes into the generator, so each run of the exchange lets
 * someone who does not know the code test exactly one guess, and only by taking part: the messages on the
 * wire are random group elements whatever the code is, and the keys need a secret scalar that never leaves
 * the computer.
 *
 * Names follow the draft: the initiator sends Ya first, the responder answers with Yb.
 */

const Point = ristretto255.Point;
type RPoint = InstanceType<typeof Point>;

/** The draft's domain separation identifier for this suite. */
export const DSI = Buffer.from('CPaceRistretto255');
/** SHA-512 reads its input in 128-byte blocks (H.s_in_bytes). */
const S_IN_BYTES = 128;
/** The size of an encoded ristretto255 element. */
export const POINT_BYTES = 32;

const sha512 = (...parts: Uint8Array[]): Buffer => {
  const h = crypto.createHash('sha512');
  for (const p of parts) h.update(p);
  return h.digest();
};

/** The length of `data` as LEB128 (7 bits per byte, least significant first), then `data`. */
export function prependLen(data: Uint8Array): Buffer {
  const head: number[] = [];
  let n = data.length;
  for (;;) {
    if (n < 128) {
      head.push(n);
      break;
    }
    head.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  return Buffer.concat([Buffer.from(head), data]);
}

/** prepend_len of each part, one after the other. */
export function lvCat(...parts: Uint8Array[]): Buffer {
  return Buffer.concat(parts.map(prependLen));
}

/** The draft's lexiographically_larger: byte by byte, and the longer string when one is the start of the other. */
function larger(a: Uint8Array, b: Uint8Array): boolean {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] > b[i];
  return a.length > b.length;
}

/** Ordered concatenation, for the symmetric setting (only used here to check the draft's test vectors). */
export function oCat(a: Uint8Array, b: Uint8Array): Buffer {
  return larger(a, b) ? Buffer.concat([Buffer.from('oc'), a, b]) : Buffer.concat([Buffer.from('oc'), b, a]);
}

/** generator_string(DSI, PRS, CI, sid, s_in_bytes): the zero padding fills the first block of the hash. */
export function generatorString(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): Buffer {
  const zpad = Math.max(0, S_IN_BYTES - 1 - prependLen(prs).length - prependLen(DSI).length);
  return lvCat(DSI, prs, Buffer.alloc(zpad), ci, sid);
}

/** The generator for this code, channel and session: RFC 9496 element derivation of the 64-byte hash. */
export function calculateGenerator(prs: Uint8Array, ci: Uint8Array, sid: Uint8Array): RPoint {
  if (!ristretto255_hasher.deriveToCurve) throw new Error('ristretto255 element derivation is missing from the curve library');
  return ristretto255_hasher.deriveToCurve(sha512(generatorString(prs, ci, sid))) as RPoint;
}

const ORDER = Point.Fn.ORDER;

/** A little-endian scalar from bytes. */
export function scalarFromBytes(b: Uint8Array): bigint {
  let n = 0n;
  for (let i = b.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(b[i]);
  return n;
}

/**
 * sample_scalar as the draft recommends for ristretto255: 32 random bytes with the bits above bit 252 cleared,
 * read little-endian. Every such value is below the group order; zero (one chance in 2^252) is drawn again.
 */
export function sampleScalar(random: (n: number) => Buffer = crypto.randomBytes): bigint {
  for (;;) {
    const b = Buffer.from(random(32));
    b[31] &= 0x0f;
    const y = scalarFromBytes(b);
    if (y > 0n && y < ORDER) return y;
  }
}

/** scalar_mult: y times g, encoded. */
export function scalarMult(y: bigint, g: RPoint): Buffer {
  return Buffer.from(g.multiply(y).toBytes());
}

/**
 * scalar_mult_vfy: y times the element encoded in `x`, encoded; null (the draft's G.I) when `x` is not exactly
 * 32 bytes, is not a canonical ristretto255 encoding, or when the result is the neutral element.
 */
export function scalarMultVfy(y: bigint, x: Uint8Array): Buffer | null {
  if (!(x instanceof Uint8Array) || x.length !== POINT_BYTES) return null;
  let p: RPoint;
  try {
    p = Point.fromBytes(x) as RPoint;
  } catch {
    return null;
  }
  const k = p.multiply(y);
  if (k.is0()) return null;
  return Buffer.from(k.toBytes());
}

/** transcript_ir: the initiator's message, then the responder's. */
export function transcriptIr(ya: Uint8Array, ada: Uint8Array, yb: Uint8Array, adb: Uint8Array): Buffer {
  return Buffer.concat([lvCat(ya, ada), lvCat(yb, adb)]);
}

/** ISK = H(lv_cat(DSI || "_ISK", sid, K) || transcript). */
export function iskFrom(sid: Uint8Array, k: Uint8Array, transcript: Uint8Array): Buffer {
  return sha512(lvCat(Buffer.concat([DSI, Buffer.from('_ISK')]), sid, k), transcript);
}

/** sid_output = H("CPaceSidOutput" || transcript). */
export function sidOutput(transcript: Uint8Array): Buffer {
  return sha512(Buffer.from('CPaceSidOutput'), transcript);
}

/** Section 10.4 key confirmation: mac_key = H("CPaceMac" || sid || ISK); each side MACs its own message. */
export function macKey(sid: Uint8Array, isk: Uint8Array): Buffer {
  return sha512(Buffer.from('CPaceMac'), sid, isk);
}
export function confirmTag(key: Uint8Array, y: Uint8Array, ad: Uint8Array): Buffer {
  return crypto.createHmac('sha512', key).update(lvCat(y, ad)).digest();
}

/** Compares two tags without leaking where they first differ. */
export function sameTag(a: Uint8Array, b: unknown): boolean {
  return b instanceof Uint8Array && a.length === b.length && crypto.timingSafeEqual(a, b);
}

export interface CPaceResult {
  /** The intermediate session key. */
  isk: Buffer;
  /** This side's key confirmation tag, to send. */
  myTag: Buffer;
  /** The tag the other side must send. */
  peerTag: Buffer;
  /** The whole initiator/responder transcript. */
  transcript: Buffer;
}

/** Why one side of the exchange stopped: the other's message was not a usable group element. */
export class PakeError extends Error {}

/**
 * One side of one CPace run. Make it, send `y` and `ad`, then call `finish` with the other side's message.
 * The secret scalar is forgotten once `finish` has run, so a run can never be finished twice.
 */
export class CPace {
  readonly y: Buffer;
  private scalar: bigint | null;

  constructor(
    readonly role: 'initiator' | 'responder',
    prs: Uint8Array,
    readonly ci: Uint8Array,
    readonly sid: Uint8Array,
    readonly ad: Uint8Array,
    random: (n: number) => Buffer = crypto.randomBytes,
  ) {
    const g = calculateGenerator(prs, ci, sid);
    this.scalar = sampleScalar(random);
    this.y = scalarMult(this.scalar, g);
  }

  finish(peerY: unknown, peerAd: unknown): CPaceResult {
    const y = this.scalar;
    this.scalar = null;
    if (y === null) throw new PakeError('This pairing was already used');
    if (!(peerY instanceof Uint8Array) || peerY.length !== POINT_BYTES) throw new PakeError('The pairing message has the wrong length');
    if (!(peerAd instanceof Uint8Array) || peerAd.length > 256) throw new PakeError('The pairing message is malformed');
    const k = scalarMultVfy(y, peerY);
    if (!k) throw new PakeError('The pairing message is not a valid group element');
    const [ya, ada, yb, adb] = this.role === 'initiator' ? [this.y, this.ad, peerY, peerAd] : [peerY, peerAd, this.y, this.ad];
    const transcript = transcriptIr(ya, ada, yb, adb);
    const isk = iskFrom(this.sid, k, transcript);
    const mk = macKey(this.sid, isk);
    const ta = confirmTag(mk, ya, ada);
    const tb = confirmTag(mk, yb, adb);
    return { isk, transcript, myTag: this.role === 'initiator' ? ta : tb, peerTag: this.role === 'initiator' ? tb : ta };
  }
}

/** HKDF-SHA-512 (RFC 5869) from the ISK, with the session id as salt and a label per key. */
export function hkdf(ikm: Uint8Array, salt: Uint8Array, label: string, length: number): Buffer {
  return Buffer.from(crypto.hkdfSync('sha512', ikm, salt, Buffer.from(label, 'utf8'), length));
}
