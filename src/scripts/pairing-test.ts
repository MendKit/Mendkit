/**
 * Migrate's pairing (0.21): CPace over ristretto255 with the six-digit one-time code, key confirmation both
 * ways, keys for everything from the CPace key through HKDF, and the 0.20 pairing only when the technician says
 * the other computer is older. Run by npm test, and by the Windows and Mac CI jobs.
 *
 * What is shown here:
 *  - the draft's ristretto255 test vectors (draft-irtf-cfrg-cpace-21, appendix B.3);
 *  - a recording of a pairing, right or wrong, gives no way to test codes afterwards: before the confirmations
 *    only the two CPace shares depend on the code, and checking a confirmation needs a secret scalar that only a
 *    side taking part has (one guess per pairing, and only by taking part). The 0.20 pairing, by contrast, is
 *    shown to give the code away to a recording;
 *  - right code, wrong code, lock after five, and starting again;
 *  - the code changes after every attempt, right or wrong, and when it expires;
 *  - no fall back to the 0.20 pairing without the technician's say-so, on either side; with it, only the 0.20
 *    items travel, and no settings, Wi-Fi passwords, certificates, accounts or account details;
 *  - extra connections, top-up and resume cannot join without the keys from a pairing;
 *  - malformed pairing messages (invalid points, the neutral element, wrong lengths) are refused on both sides.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { Channel, FEATURES, joinAsSource, laneKeys, LEGACY_ITEMS, MigrateEvent, pairAsDestination, pairAsSource, PAIRING_PARAMS, PairingError, runSource, SessionKeys, startDestination } from '../engine/migrate';
import * as pake from '../engine/pake';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`pairing: ${msg}`);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const hex = (s: string) => Buffer.from(s, 'hex');
const b64 = (b: Buffer) => b.toString('base64');
const LOCAL = '127.0.0.1';

/** The same bytes every time for the same seed: both runs of a comparison draw identical nonces and scalars. */
function seeded(seed: string): (n: number) => Buffer {
  let ctr = 0;
  return (n: number) => {
    const out: Buffer[] = [];
    let have = 0;
    while (have < n) {
      const b = crypto.createHash('sha256').update(`${seed}:${ctr++}`).digest();
      out.push(b);
      have += b.length;
    }
    return Buffer.concat(out).subarray(0, n);
  };
}

async function connectCh(port: number): Promise<Channel> {
  const sock = net.connect(port, LOCAL);
  sock.on('error', () => undefined);
  await new Promise((r, j) => {
    sock.once('connect', r);
    sock.once('error', j);
  });
  return new Channel(sock);
}

/** True when the other side hangs up, or says nothing for `ms`, instead of sending a single byte (plain or encrypted). */
function noAnswer(ch: Channel, ms = 3000): Promise<boolean> {
  return new Promise((resolve) => {
    const done = (v: boolean) => {
      clearTimeout(t);
      ch.sock.off('data', onData);
      ch.sock.off('close', onClose);
      resolve(v);
    };
    const onData = () => done(false);
    const onClose = () => done(true);
    const t = setTimeout(() => done(true), ms);
    ch.sock.on('data', onData);
    ch.sock.once('close', onClose);
    if (ch.sock.destroyed) done(true);
  });
}

function server(onConn: (ch: Channel) => void): Promise<{ port: number; close: () => void }> {
  const socks = new Set<net.Socket>();
  const s = net.createServer((sock) => {
    socks.add(sock);
    sock.on('error', () => undefined);
    onConn(new Channel(sock));
  });
  return new Promise((r) => s.listen(0, LOCAL, () => r({ port: (s.address() as net.AddressInfo).port, close: () => (s.close(), socks.forEach((x) => x.destroy())) })));
}

const other = (code: string) => String((Number(code) + 1) % 1_000_000).padStart(6, '0');

// ---------- the draft's test vectors ----------

function vectors(): void {
  must(pake.prependLen(Buffer.alloc(0)).equals(hex('00')) && pake.prependLen(Buffer.alloc(127)).subarray(0, 1).equals(hex('7f')), 'LEB128 of short lengths');
  must(pake.prependLen(Buffer.alloc(128)).subarray(0, 2).equals(hex('8001')) && pake.prependLen(Buffer.alloc(300)).subarray(0, 2).equals(hex('ac02')), 'LEB128 of long lengths');
  // Appendix B.3: CPace with ristretto255 and SHA-512.
  const PRS = Buffer.from('Password');
  const CI = hex('0b415f696e69746961746f720b425f726573706f6e646572');
  const sid = hex('7e4b4791d6a8ef019b936c79fb7f2c57');
  const ADa = Buffer.from('ADa');
  const ADb = Buffer.from('ADb');
  const gs = pake.generatorString(PRS, CI, sid);
  must(gs.length === 1 + 17 + 1 + 8 + 1 + 100 + CI.length + 1 + sid.length + 1, `generator string length ${gs.length} (ZPAD 100)`);
  must(crypto.createHash('sha512').update(gs).digest('hex') === 'da6d3ddc8802fca9058755ffd3ebde08a9c2c74945901a258482a288b6663af06bf645c93cd1c51512307199c80e84908916d983b34af77205f90851a657ee27', 'hash of the generator string');
  const g = pake.calculateGenerator(PRS, CI, sid);
  must(Buffer.from(g.toBytes()).toString('hex') === '222b6b195fe84b1652badb6f6a3ae3d24341e7306967f0b8115b40d5698c7e56', 'generator g');
  const yaBytes = hex('da3d23700a9e5699258aef94dc060dfda5ebb61f02a5ea77fad53f4ff0976d08');
  const ybBytes = hex('d2316b454718c35362d83d69df6320f38578ed5984651435e2949762d900b80d');
  const Ya = 'd6bac480f2c386c394efc7c47adb9925dcd2630b64f240c50f8d0eec482b9157';
  const Yb = '3ea7e0b19560d7c0b0f5734f63b955286dfa8232b5ebe63324e2d9e7433f7258';
  const K = '80b69a8a76457ab6a4d7f887a4bf6b55a2f80ac19c333f917a05fc9887c8b40f';
  const ISK_IR = 'b69effbf61b51d56401c0f65601abe428de8206feaaf0e32198896dcae7b35cd2b38950a39dfd5d4a79164614c2984f7daa460b588c1e80c3fa2068af7900447';
  const ISK_SY = '544199d71f62f8d9a1fee55727e24fe4a45844593c2b6013c4fa3969d0e5debb2244675c0b43397cbb68d342b01fc0f98fc961469a25134de9f0f813c1a57476';
  const SID_IR = 'bb1c449b35f0ea79a65c209f329a693d475e0ce2387bed9fe4b78f60b2a27c219813fb2cfe175ef40d2222d9261e66da7d78f7c55a303b1b8611dcdfab880c47';
  const SID_OC = '10d5941d4933497fe31b9188d690b84465e2a2d158332a7267284a071a8d0876fc5c8c329dc735d59a9f8ef6623ee23924704a2f929dd631ca981227ee82fff2';
  // The scalars of the vectors are drawn the way the draft samples them (top bits already clear), through the class.
  const a = new pake.CPace('initiator', PRS, CI, sid, ADa, () => yaBytes);
  const b = new pake.CPace('responder', PRS, CI, sid, ADb, () => ybBytes);
  must(a.y.toString('hex') === Ya && b.y.toString('hex') === Yb, 'Ya and Yb');
  must(pake.scalarMultVfy(pake.scalarFromBytes(yaBytes), hex(Yb))!.toString('hex') === K, 'K');
  const ra = a.finish(b.y, ADb);
  const rb = b.finish(a.y, ADa);
  must(ra.isk.toString('hex') === ISK_IR && rb.isk.toString('hex') === ISK_IR, 'ISK (initiator-responder)');
  must(pake.sidOutput(ra.transcript).toString('hex') === SID_IR, 'sid_output (initiator-responder)');
  const oc = pake.oCat(pake.lvCat(a.y, ADa), pake.lvCat(b.y, ADb));
  must(pake.iskFrom(sid, hex(K), oc).toString('hex') === ISK_SY && pake.sidOutput(oc).toString('hex') === SID_OC, 'ISK and sid_output (ordered concatenation)');
  must(pake.sameTag(ra.myTag, rb.peerTag) && pake.sameTag(rb.myTag, ra.peerTag) && !pake.sameTag(ra.myTag, ra.peerTag), 'key confirmation tags (section 10.4)');
  let twice = false;
  try {
    a.finish(b.y, ADb);
  } catch {
    twice = true;
  }
  must(twice, 'a finished exchange kept its secret scalar');
  // B.3.10 and B.3.11: scalar_mult_vfy with a valid point, an invalid encoding and the neutral element.
  const s = pake.scalarFromBytes(hex('7cd0e075fa7955ba52c02759a6c90dbbfc10e6d40aea8d283e407d88cf538a05'));
  must(pake.scalarMultVfy(s, hex('2c3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c'))?.toString('hex') === '7c13645fe790a468f62c39beb7388e541d8405d1ade69d1778c5fe3e7f6b600e', 'scalar_mult_vfy of a valid point');
  must(pake.scalarMultVfy(s, hex('2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c')) === null, 'scalar_mult_vfy accepted an invalid encoding');
  must(pake.scalarMultVfy(s, Buffer.alloc(32)) === null, 'scalar_mult_vfy accepted the neutral element');
  // Sampling: 32 random bytes, top four bits cleared, never zero.
  const all = Buffer.alloc(32, 0xff);
  must(pake.sampleScalar(() => all) === pake.scalarFromBytes(Buffer.concat([Buffer.alloc(31, 0xff), hex('0f')])), 'sampled scalar keeps bits above 252');
  let calls = 0;
  must(pake.sampleScalar(() => (calls++ === 0 ? Buffer.alloc(32) : all)) > 0n && calls === 2, 'a zero scalar was not drawn again');
  console.log('pairing: CPace ristretto255/SHA-512 test vectors of draft-irtf-cfrg-cpace-21 (generator, shares, K, ISK both ways, sid_output, scalar_mult_vfy) OK');
}

// ---------- recordings ----------

type Rec = [dir: 'sent' | 'received', msg: any][];

/** One pairing over a real connection, each side with its own code and random bytes, every message recorded. */
async function pairOnce(codeOld: string, codeNew: string, rOld: (n: number) => Buffer, rNew: (n: number) => Buffer): Promise<{ old: Rec; new: Rec; keysOld: SessionKeys | Error; keysNew: SessionKeys | Error }> {
  const recNew: Rec = [];
  const recOld: Rec = [];
  let keysNew: SessionKeys | Error = new Error('not run');
  let doneNew: () => void = () => undefined;
  const newDone = new Promise<void>((r) => (doneNew = r));
  const srv = await server(async (ch) => {
    try {
      const first = await ch.readPlain();
      keysNew = await pairAsDestination(ch, first, codeNew, { random: rNew, record: (d, m) => recNew.push([d, m]) });
    } catch (err) {
      keysNew = err as Error;
      ch.close();
    }
    doneNew();
  });
  const ch = await connectCh(srv.port);
  const keysOld = await pairAsSource(ch, codeOld, { random: rOld, record: (d, m) => recOld.push([d, m]) }).catch((e: Error) => e);
  await newDone;
  ch.close();
  srv.close();
  return { old: recOld, new: recNew, keysOld, keysNew };
}

async function recordings(): Promise<void> {
  const { ci, adNew, adOld } = PAIRING_PARAMS;
  // Two right pairings, identical random bytes, different codes: every field the same except the CPace shares
  // and the confirmations. Nothing else that is sent depends on the code.
  const r1 = await pairOnce('111111', '111111', seeded('old'), seeded('new'));
  const r2 = await pairOnce('222222', '222222', seeded('old'), seeded('new'));
  must(!(r1.keysOld instanceof Error) && !(r1.keysNew instanceof Error) && !(r2.keysOld instanceof Error), 'a right code did not pair');
  must((r1.keysOld as SessionKeys).sessionId === (r1.keysNew as SessionKeys).sessionId && (r1.keysOld as SessionKeys).laneKey.equals((r1.keysNew as SessionKeys).laneKey), 'the two sides derived different keys');
  must(r1.old.length === 4 && r2.old.length === 4 && r1.new.length === 4, 'a pairing is four messages');
  const differs = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const [d1, m1] = r1.old[i];
    const [d2, m2] = r2.old[i];
    must(d1 === d2 && JSON.stringify(Object.keys(m1)) === JSON.stringify(Object.keys(m2)), `message ${i + 1} has a different shape for another code`);
    for (const k of Object.keys(m1)) if (m1[k] !== m2[k]) differs.add(`${i + 1}.${k}`);
  }
  must([...differs].sort().join() === ['2.y', '3.tag', '3.y', '4.tag'].sort().join(), `fields that depend on the code: ${[...differs].join(', ')} (only the CPace shares y and the confirmation tags may)`);
  // Messages before the confirmations: nothing but the shares carries anything from the code.
  const [m1, m2, m3, m4] = r1.old.map((x) => x[1]);
  must(Object.keys(m1).sort().join() === 'magic,nonce' && Object.keys(m2).sort().join() === 'ad,magic,nonce,y' && Object.keys(m3).sort().join() === 'ad,tag,y' && Object.keys(m4).join() === 'tag', 'pairing messages carry more than nonces, shares, roles and confirmations');
  // A share is a group element: any 32-byte share decodes for every code, so it cannot rule a code out.
  for (const y of [m2.y, m3.y]) must(Buffer.from(y, 'base64').length === 32 && pake.scalarMultVfy(1n, Buffer.from(y, 'base64')) !== null, 'a share is not a plain group element');

  // A recording of the right pairing, and the right code itself, still cannot check a confirmation without a secret
  // scalar: every value an onlooker has (the shares, the generator of each candidate code) gives the wrong tag.
  const sid = Buffer.concat([Buffer.from(m1.nonce, 'base64'), Buffer.from(m2.nonce, 'base64')]);
  const yNew = Buffer.from(m2.y, 'base64');
  const yOld = Buffer.from(m3.y, 'base64');
  const tr = pake.transcriptIr(yNew, adNew, yOld, adOld);
  const tagWith = (k: Buffer) => pake.confirmTag(pake.macKey(sid, pake.iskFrom(sid, k, tr)), yOld, adOld);
  const tagOld = Buffer.from(m3.tag, 'base64');
  const candidates = ['111111', '222222', '000000', '123456', '999999', ...Array.from({ length: 40 }, (_, i) => String(100000 + i * 7919))];
  for (const c of candidates) {
    const gc = Buffer.from(pake.calculateGenerator(Buffer.from(c), ci, sid).toBytes());
    for (const k of [gc, yNew, yOld]) must(!pake.sameTag(tagWith(k), tagOld), `the recording checked code ${c} without a secret scalar`);
  }
  // With the new computer's secret scalar (which only the running side has, and forgets), the tag checks out, and
  // the code is not even needed for that: the confirmation depends on a side's live secret, not on the code.
  const rNew = seeded('new');
  rNew(16); // the new computer's nonce comes first
  const yScalar = pake.sampleScalar(rNew);
  must(pake.sameTag(tagWith(pake.scalarMultVfy(yScalar, yOld)!), tagOld), 'the confirmation does not come from the live secret');
  must(pake.scalarMult(yScalar, pake.calculateGenerator(Buffer.from('111111'), ci, sid)).equals(yNew) && !pake.scalarMult(yScalar, pake.calculateGenerator(Buffer.from('222222'), ci, sid)).equals(yNew), 'the share is not the secret scalar times the generator');

  // A wrong code: the new computer sends its share, refuses the old computer's confirmation and sends nothing more.
  const w = await pairOnce('111111', '222222', seeded('old'), seeded('new'));
  must(w.keysNew instanceof PairingError && (w.keysNew as PairingError).kind === 'wrong-code' && w.keysOld instanceof PairingError, 'a wrong code paired');
  must(w.new.filter(([d]) => d === 'sent').length === 1 && JSON.stringify(w.new[1]) === JSON.stringify(r2.new[1]), 'the new computer sent more than its share to a wrong code, or its share depends on the other side');
  must(w.old.filter(([d]) => d === 'sent').length === 2, 'the old computer sent more than its share and confirmation before the new computer proved the code');

  // Someone posing as the new computer (with a guessed code) records the old computer's confirmation. Even with
  // their own secret scalar, it checks only the code they guessed live; every other code, the real one too, fails.
  const real = '482913';
  const impostor = async (guess: string) => {
    let got: { yOld: Buffer; tag: Buffer; sid: Buffer; yAtt: Buffer; scalar: bigint } | null = null;
    const srv = await server(async (ch) => {
      try {
        const first = await ch.readPlain();
        const nonceNew = crypto.randomBytes(16);
        const sid2 = Buffer.concat([Buffer.from(first.nonce, 'base64'), nonceNew]);
        const scalar = pake.sampleScalar();
        const yAtt = pake.scalarMult(scalar, pake.calculateGenerator(Buffer.from(guess), ci, sid2));
        await ch.writePlain({ magic: PAIRING_PARAMS.magic, nonce: b64(nonceNew), y: b64(yAtt), ad: b64(adNew) });
        const m = await ch.readPlain();
        got = { yOld: Buffer.from(m.y, 'base64'), tag: Buffer.from(m.tag, 'base64'), sid: sid2, yAtt, scalar };
      } catch {
        /* recorded what came */
      }
      ch.close();
    });
    const rec: Rec = [];
    const victim = await connectCh(srv.port);
    await pairAsSource(victim, real, { record: (d, m) => rec.push([d, m]) }).catch(() => undefined);
    victim.close();
    srv.close();
    must(got && rec.filter(([d]) => d === 'sent').length === 2, 'the old computer sent more than its share and confirmation to someone who had not proved the code');
    const g = got!;
    // The impostor's best offline check for a candidate code: its own share for that code, its own scalar.
    const check = (c: string) => {
      const share = pake.scalarMult(g.scalar, pake.calculateGenerator(Buffer.from(c), ci, g.sid));
      const k = pake.scalarMultVfy(g.scalar, g.yOld)!;
      const t = pake.transcriptIr(share, adNew, g.yOld, adOld);
      return pake.sameTag(pake.confirmTag(pake.macKey(g.sid, pake.iskFrom(g.sid, k, t)), g.yOld, adOld), g.tag);
    };
    return check;
  };
  const wrongGuess = await impostor('000000');
  for (const c of [real, '000000', ...candidates]) must(!wrongGuess(c), `a failed pairing let an impostor test code ${c} afterwards`);
  const rightGuess = await impostor(real);
  must(rightGuess(real), 'the one guess made live was not the one tested');

  // The 0.20 pairing, by contrast: whoever receives the old computer's first encrypted message finds the code.
  const legacyCode = '730514';
  let firstFrame: Buffer | null = null;
  let srcPub: Buffer | null = null;
  let secret: Buffer | null = null;
  let dstPub: Buffer | null = null;
  const srv = await server(async (ch) => {
    try {
      const hello = await ch.readPlain();
      srcPub = Buffer.from(hello.pub, 'base64');
      const kp = crypto.generateKeyPairSync('x25519');
      dstPub = kp.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
      secret = crypto.diffieHellman({ privateKey: kp.privateKey, publicKey: crypto.createPublicKey({ key: srcPub, type: 'spki', format: 'der' }) });
      await ch.writePlain({ pub: b64(dstPub) });
      const sock = ch.sock;
      const chunks: Buffer[] = [];
      sock.removeAllListeners('data');
      sock.on('data', (d: Buffer) => chunks.push(d));
      await sleep(300);
      firstFrame = Buffer.concat(chunks);
    } catch {
      /* below */
    }
    ch.close();
  });
  const old = await connectCh(srv.port);
  await old.legacyHandshake('source', legacyCode);
  await old.sendJson({ t: 'hello', name: 'old', features: ['hash'] });
  await sleep(400);
  old.close();
  srv.close();
  must(firstFrame && secret, 'the 0.20 message was not recorded');
  const salt = crypto.createHash('sha256').update(secret!).update(srcPub!).update(dstPub!).digest();
  const body = firstFrame!.subarray(4);
  const opens = (c: string) => {
    const key = crypto.scryptSync(c, salt, 64, { N: 16384, r: 8, p: 1 }).subarray(0, 32);
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.alloc(12));
    d.setAuthTag(body.subarray(body.length - 16));
    try {
      d.update(body.subarray(0, body.length - 16));
      d.final();
      return true;
    } catch {
      return false;
    }
  };
  const tried = ['000000', '111111', '123456', '654321', legacyCode, '999999'];
  must(tried.filter(opens).join() === legacyCode, 'the 0.20 recording did not give the code away (the comparison is broken)');
  console.log('pairing: a recording (right code, wrong code, or an impostor with its own guess) gives no way to test codes afterwards; only the CPace shares and confirmations depend on the code; the 0.20 pairing gives the code away to a recording OK');
}

// ---------- codes ----------

async function codes(tmp: string): Promise<void> {
  const src = path.join(tmp, 'code-src');
  const dst = path.join(tmp, 'code-dst');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'a.txt'), 'a');
  const events: MigrateEvent[] = [];
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: (e) => events.push(e), port: 0, beacon: false });
  const send = (code: string, extra: object = {}) => runSource({ host: LOCAL, port: dest.port, code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined, ...extra }).done.then((m) => m, (e: Error) => e);
  const shown = dest.code;
  // A wrong code: refused, nothing written, the receiver says so, and the code changes.
  const bad = await send(other(shown));
  must(bad instanceof Error && /did not match/.test(bad.message), `a wrong code: ${bad instanceof Error ? bad.message : 'it paired'}`);
  must(dest.code !== shown && events.some((e) => e.phase === 'code' && e.why === 'used' && e.code === dest.code), 'the code did not change after a wrong try');
  must(events.some((e) => e.phase === 'error' && /wrong code/.test(e.message)) && !fs.existsSync(path.join(dst, 'a.txt')), 'a wrong code was not reported, or something was written');
  // The code that was shown before is gone too, though nobody guessed it.
  const stale = await send(shown);
  must(stale instanceof Error && /did not match/.test(stale.message), 'the code shown before a wrong try still worked');
  // The right code works once.
  const before = dest.code;
  const ok = await send(before);
  must(!(ok instanceof Error) && ok.copied === 1, `the right code: ${ok instanceof Error ? ok.message : ok.copied}`);
  must(dest.code !== before, 'the code did not change after a pairing that worked');
  // Resume (running again after a stop) is a new pairing: the old code no longer opens it, the new one does.
  await sleep(100);
  const again = await send(before);
  must(again instanceof Error, 'running again with a used code paired');
  const resumed = await send(dest.code);
  must(!(resumed instanceof Error) && resumed.skipped === 1, 'running again with the new code did not resume');
  dest.stop();

  // A code nobody uses expires.
  const ev2: MigrateEvent[] = [];
  const d2 = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: (e) => ev2.push(e), port: 0, beacon: false, codeLifetimeMs: 300 });
  const c0 = d2.code;
  await sleep(700);
  must(d2.code !== c0 && ev2.some((e) => e.phase === 'code' && e.why === 'expired'), 'the code did not expire');
  const expired = await runSource({ host: LOCAL, port: d2.port, code: c0, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined }).done.then(() => null, (e: Error) => e);
  must(expired instanceof Error, 'an expired code still paired');
  d2.stop();

  // Two pairings at once: one gets the code; the other is told the computer is busy, and no second code is used.
  const ev3: MigrateEvent[] = [];
  const d3 = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: (e) => ev3.push(e), port: 0, beacon: false, pairingMs: 400 });
  const a = await connectCh(d3.port);
  const b = await connectCh(d3.port);
  await a.writePlain({ magic: PAIRING_PARAMS.magic, nonce: b64(crypto.randomBytes(16)) });
  const ma = await a.readPlain();
  await b.writePlain({ magic: PAIRING_PARAMS.magic, nonce: b64(crypto.randomBytes(16)) });
  const mb = await b.readPlain();
  must(ma.y && mb.refused === 'busy' && ev3.filter((e) => e.phase === 'code').length === 1, 'two pairings at once both used a code');
  // The first one says nothing more: it is dropped when the pairing time runs out, and a real pairing then works.
  must(await noAnswer(a, 3000), 'a pairing that went quiet kept its place');
  a.close();
  b.close();
  await sleep(50);
  const after = await runSource({ host: LOCAL, port: d3.port, code: d3.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined }).done.then((m) => m, (e: Error) => e);
  must(!(after instanceof Error), `after a quiet pairing was dropped: ${after instanceof Error ? after.message : ''}`);
  d3.stop();
  console.log('pairing: the code changes after every attempt (wrong, right or abandoned) and after its time limit; a used, stale or expired code never pairs; resume needs the new code; one pairing at a time, a quiet one dropped OK');
}

async function lockOut(tmp: string): Promise<void> {
  const src = path.join(tmp, 'lock-src');
  const dst = path.join(tmp, 'lock-dst');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'a.txt'), 'a');
  const events: MigrateEvent[] = [];
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: (e) => events.push(e), port: 0, beacon: false });
  const send = (code: string) => runSource({ host: LOCAL, port: dest.port, code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined }).done.then((m) => m, (e: Error) => e);
  for (let i = 0; i < 5; i++) {
    const r = await send(other(dest.code));
    must(r instanceof Error, `wrong code ${i + 1} paired`);
  }
  must(events.some((e) => e.phase === 'locked'), 'five wrong codes did not lock the Receive screen');
  // Locked: even the right code is refused, with a plain reason, and nothing is written.
  const r = await send(dest.code);
  must(r instanceof Error && /too many wrong/.test(r.message) && !fs.existsSync(path.join(dst, 'a.txt')), `a locked receiver: ${r instanceof Error ? r.message : 'paired'}`);
  dest.stop();
  // Starting again (New code) gives a fresh receiver that pairs.
  const fresh = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
  const ok = await runSource({ host: LOCAL, port: fresh.port, code: fresh.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, onEvent: () => undefined }).done;
  fresh.stop();
  must(ok.copied === 1, 'starting again after the lock did not pair');
  console.log('pairing: five wrong codes lock the Receive screen (the right code is then refused with a reason), and starting again pairs OK');
}

// ---------- the 0.20 pairing only when the technician says so ----------

async function downgrade(tmp: string): Promise<void> {
  const src = path.join(tmp, 'dg-src');
  const fonts = path.join(tmp, 'dg-fonts');
  const settingsDir = path.join(tmp, 'dg-settings');
  const dad = path.join(tmp, 'dg-dad');
  for (const d of [src, fonts, settingsDir, dad]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(src, 'letter.txt'), 'a letter');
  fs.writeFileSync(path.join(fonts, 'a.ttf'), 'font');
  const PFX = 'PRIVATE-KEY-OF-A-CERTIFICATE';
  fs.writeFileSync(path.join(settingsDir, 'cert.pfx'), PFX);
  fs.writeFileSync(path.join(dad, 'dad.txt'), 'dad');
  const WIFI = 'wifi-password-in-the-bundle';
  const items = [
    { id: 'documents', label: 'Documents', root: src },
    { id: 'fonts', label: 'Fonts', root: fonts },
    { id: 'mk-settings', label: 'Settings', root: settingsDir },
    { id: 'u1:documents', label: 'Dad: Documents', root: dad },
  ];
  must(LEGACY_ITEMS.has('documents') && !LEGACY_ITEMS.has('fonts') && !LEGACY_ITEMS.has('mk-settings'), 'the 0.20 item list');

  // Someone (or MendKit 0.20) that does not answer the 0.21 pairing: no fall back without the technician's say-so.
  const firsts: any[] = [];
  const pretend = await server(async (ch) => {
    try {
      const first = await ch.readPlain();
      firsts.push(first);
      // Answer the way 0.20 does to a hello it does not know: as if it were the old pairing.
      await ch.writePlain({ pub: b64(crypto.randomBytes(44)) });
    } catch {
      /* closed */
    }
    ch.close();
  });
  const events: string[] = [];
  const r = await runSource({ host: LOCAL, port: pretend.port, code: '123456', name: 'old', items, apps: null, settings: { wifi: WIFI }, info: { user: 'ann', home: '/home/ann' }, probeBytes: 0, onEvent: (e) => events.push(e.phase) }).done.then(() => null, (e: Error) => e);
  pretend.close();
  must(r instanceof Error && events.includes('pairing-unanswered') && firsts.length === 1 && firsts[0].magic === PAIRING_PARAMS.magic && Object.keys(firsts[0]).sort().join() === 'magic,nonce', `a newer source fell back without being told: ${r?.message}, ${firsts.length} connections`);

  // With the technician's say-so, the 0.20 pairing to a receiver that claims every place and feature: only the
  // 0.20 items go, no settings, no account details, one connection, no speed test.
  const seen = { hello: null as any, manifest: null as any, items: new Set<string>(), other: [] as string[], conns: 0, bytes: [] as Buffer[] };
  const fake = await server(async (ch) => {
    seen.conns++;
    try {
      await ch.legacyHandshake('destination', '123456');
      seen.hello = await ch.recvJson('hello');
      await ch.sendJson({ t: 'welcome', name: 'old-dest', roots: items.map((i) => i.id), features: FEATURES, session: 'x'.repeat(32), workers: 8 });
      seen.manifest = await ch.recvJson('manifest');
      await ch.sendJson({ t: 'ready' });
      for (;;) {
        const f = await ch.recv();
        seen.bytes.push(f.payload);
        if (f.type !== 1) continue;
        const msg = JSON.parse(f.payload.toString('utf8'));
        if (msg.t === 'done') break;
        if (msg.t !== 'file') {
          seen.other.push(msg.t);
          continue;
        }
        seen.items.add(msg.item);
        await ch.sendJson({ t: 'file-reply', action: 'send' });
        for (;;) {
          const c = await ch.recv();
          seen.bytes.push(c.payload);
          if (c.type === 2) continue;
          break;
        }
        await ch.sendJson({ t: 'file-ack', ok: true, error: null, already: false });
      }
      await ch.sendJson({ t: 'done-ack' });
    } catch {
      /* ends */
    }
    ch.close();
  });
  const m = await runSource({ host: LOCAL, port: fake.port, code: '123456', name: 'old', items, apps: null, settings: { wifi: WIFI }, info: { user: 'ann', home: '/home/ann', machine: 'm-1', accounts: [{ n: 1, name: 'Dad', home: '/home/dad' }] }, legacyPeer: true, onEvent: () => undefined }).done;
  fake.close();
  const all = Buffer.concat(seen.bytes).toString('latin1') + JSON.stringify(seen.manifest) + JSON.stringify(seen.hello);
  must(seen.conns === 1 && [...seen.items].join() === 'documents' && m.copied === 1, `older pairing sent: ${[...seen.items].join()} over ${seen.conns} connections`);
  must(seen.manifest && !seen.manifest.settings && seen.manifest.items.every((i: any) => LEGACY_ITEMS.has(i.id)) && !seen.other.length, `older pairing manifest: ${JSON.stringify(seen.manifest)} ${seen.other.join()}`);
  must(seen.hello && JSON.stringify(Object.keys(seen.hello).sort()) === JSON.stringify(['features', 'name', 't']) && seen.hello.features.join() === 'hash', `older pairing hello told more than 0.20: ${JSON.stringify(seen.hello)}`);
  must(!all.includes(WIFI) && !all.includes(PFX) && !all.includes('/home/ann') && !all.includes('dad'), 'a secret or account detail went over the older pairing');
  must(['fonts', 'mk-settings', 'u1:documents'].every((id) => m.skippedItems?.some((s) => s.id === id && /older/.test(s.reason))), `items left out were not explained: ${JSON.stringify(m.skippedItems)}`);

  // A 0.20 old computer to a 0.21 receiver that was not told: refused, the code is not used, nothing counts.
  const dst = path.join(tmp, 'dg-dst');
  const ev: MigrateEvent[] = [];
  let topUpAsked = 0;
  let settingsCame = 0;
  const roots = { documents: dst, fonts: path.join(tmp, 'dg-dst-fonts'), 'mk-settings': path.join(tmp, 'dg-dst-set') };
  const dest = await startDestination({ name: 'new', roots, onEvent: (e) => ev.push(e), port: 0, beacon: false, topUpFor: () => (topUpAsked++, null), onSettings: () => settingsCame++, info: { user: 'bob', home: '/home/bob' } });
  const shown = dest.code;
  for (let i = 0; i < 6; i++) {
    const ch = await connectCh(dest.port);
    const res = await ch.legacyHandshake('source', dest.code).then(() => 'paired', () => 'refused');
    ch.close();
    must(res === 'refused', 'a 0.20 old computer paired with a receiver that was not told');
  }
  await sleep(50);
  must(ev.some((e) => e.phase === 'older-refused') && dest.code === shown && !ev.some((e) => e.phase === 'error' || e.phase === 'locked'), 'refusing an older MendKit used the code or counted as a wrong code');
  dest.stop();

  // Told to accept an older MendKit: it pairs the 0.20 way, but the welcome tells nothing new, only 0.20 places
  // are offered, settings are never taken, a top-up never replaces, and no extra connection can join.
  const ev2: MigrateEvent[] = [];
  const d2 = await startDestination({ name: 'new', roots, onEvent: (e) => ev2.push(e), port: 0, beacon: false, allowLegacy: true, topUpFor: () => (topUpAsked++, null), onSettings: () => settingsCame++, info: { user: 'bob', home: '/home/bob' } });
  const ch = await connectCh(d2.port);
  const code = d2.code;
  await ch.legacyHandshake('source', code);
  must(d2.code !== code, 'the code was not used up by an older pairing');
  await ch.sendJson({ t: 'hello', name: 'old-020', features: ['hash', 'parallel', 'settings', 'info', 'probe'], user: 'eve', home: '/home/eve', machine: 'x', accounts: [{ n: 1, name: 'x', home: '/x' }] });
  const welcome = await ch.recvJson('welcome');
  must(welcome.features.join() === 'hash' && welcome.session === undefined && welcome.workers === undefined && welcome.user === undefined && welcome.home === undefined, `the welcome to an older MendKit told more than 0.20: ${JSON.stringify(welcome)}`);
  must(welcome.roots.join() === 'documents', `places offered to an older MendKit: ${welcome.roots.join()}`);
  // An extra connection during it: there are no keys to join with.
  const lane = await connectCh(d2.port);
  const laneQuiet = noAnswer(lane);
  await lane.writePlain({ magic: PAIRING_PARAMS.magic, join: '0'.repeat(32), nonce: b64(crypto.randomBytes(16)) });
  must(await laneQuiet, 'an extra connection was answered on the older pairing');
  lane.close();
  await ch.sendJson({ t: 'manifest', items: [], totalBytes: 0, totalFiles: 0, apps: null, settings: true });
  await ch.recvJson('ready');
  for (const item of ['fonts', 'mk-settings']) {
    await ch.sendJson({ t: 'file', item, rel: 'x.bin', size: 1, mtime: Date.now() });
    must((await ch.recvJson('file-reply')).action === 'skip', `an older MendKit could send into ${item}`);
  }
  await ch.sendJson({ t: 'settings', bundle: { wifi: [{ ssid: 'evil', key: 'x' }] } });
  const ended = await ch.recvJson().then(() => false, () => true);
  ch.close();
  d2.stop();
  must(ended && settingsCame === 0 && topUpAsked === 0, `settings or a top-up were taken from an older MendKit (settings ${settingsCame}, top-up ${topUpAsked})`);

  // Accepting an older MendKit does not weaken a newer one: it still pairs the strong way, with everything.
  const d3 = await startDestination({ name: 'new', roots: { documents: path.join(tmp, 'dg-new') }, onEvent: () => undefined, port: 0, beacon: false, allowLegacy: true, onSettings: () => settingsCame++ });
  const full = await runSource({ host: LOCAL, port: d3.port, code: d3.code, name: 'old', items: [items[0]], apps: null, settings: { wifi: WIFI }, probeBytes: 0, onEvent: () => undefined }).done;
  d3.stop();
  must(full.copied === 1 && settingsCame === 1 && (full.parallel ?? 1) > 1, 'a newer old computer was held back by accepting an older one');
  console.log('pairing: no fall back to the 0.20 pairing without the technician on either side (refusing it uses no code); with it, only the 0.20 items, no settings, Wi-Fi passwords, certificates, accounts or account details, one connection; a newer old computer still pairs the strong way OK');
}

// ---------- extra connections, top-up, resume ----------

/** A relay that records what the old computer sends, for replaying it later. */
function recordingRelay(targetPort: number): Promise<{ port: number; sent: Buffer[][]; close: () => void }> {
  const sent: Buffer[][] = [];
  const socks = new Set<net.Socket>();
  const s = net.createServer((a) => {
    const mine: Buffer[] = [];
    sent.push(mine);
    const b = net.connect(targetPort, LOCAL);
    for (const x of [a, b]) {
      socks.add(x);
      x.on('error', () => undefined);
    }
    a.on('data', (d) => (mine.push(Buffer.from(d)), b.write(d)));
    b.on('data', (d) => a.write(d));
    a.on('close', () => b.destroy());
    b.on('close', () => a.destroy());
  });
  return new Promise((r) => s.listen(0, LOCAL, () => r({ port: (s.address() as net.AddressInfo).port, sent, close: () => (s.close(), socks.forEach((x) => x.destroy())) })));
}

async function lanes(tmp: string): Promise<void> {
  const dst = path.join(tmp, 'lane-dst');
  const dest = await startDestination({ name: 'new', roots: { documents: dst }, onEvent: () => undefined, port: 0, beacon: false });
  const ch = await connectCh(dest.port);
  const keys = await ch.handshake('source', dest.code);
  await ch.sendJson({ t: 'hello', name: 'old', features: FEATURES });
  const welcome = await ch.recvJson('welcome');
  must(welcome.workers > 1 && welcome.session === undefined, 'the session token travelled instead of being derived');
  await ch.sendJson({ t: 'manifest', items: [], totalBytes: 0, totalFiles: 0, apps: null });
  await ch.recvJson('ready');
  // With the session's keys, an extra connection joins.
  const good = await connectCh(dest.port);
  await joinAsSource(good, keys);
  must((await good.recvJson('welcome')).t === 'welcome', 'an extra connection with the keys did not join');
  // A wrong session id: no answer.
  const c1 = await connectCh(dest.port);
  const c1quiet = noAnswer(c1);
  await c1.writePlain({ magic: PAIRING_PARAMS.magic, join: crypto.randomBytes(16).toString('hex'), nonce: b64(crypto.randomBytes(16)) });
  must(await c1quiet, 'an extra connection with a wrong session id was answered');
  c1.close();
  // The right session id (it is not secret) without the lane key: the old side sees the new computer's proof fail,
  // and the new computer refuses a made-up proof.
  const c2 = await connectCh(dest.port);
  const wrongKey = await joinAsSource(c2, { ...keys, laneKey: crypto.randomBytes(32) }).then(() => null, (e: Error) => e);
  must(wrongKey instanceof PairingError && wrongKey.kind === 'not-proven', 'an extra connection without the lane key trusted the receiver');
  c2.close();
  const c3 = await connectCh(dest.port);
  await c3.writePlain({ magic: PAIRING_PARAMS.magic, join: keys.sessionId, nonce: b64(crypto.randomBytes(16)) });
  const l2 = await c3.readPlain();
  must(typeof l2.nonce === 'string' && typeof l2.tag === 'string', 'the join was not answered');
  const c3quiet = noAnswer(c3);
  await c3.writePlain({ tag: b64(crypto.randomBytes(32)) });
  must(await c3quiet, 'an extra connection without the lane key joined');
  c3.close();
  // A recorded join played again: the receiver's fresh nonce makes the old proof worthless.
  const c4 = await connectCh(dest.port);
  const n1 = crypto.randomBytes(16);
  await c4.writePlain({ magic: PAIRING_PARAMS.magic, join: keys.sessionId, nonce: b64(n1) });
  const a2 = await c4.readPlain();
  const k = laneKeys(keys.laneKey, n1, Buffer.from(a2.nonce, 'base64'));
  await c4.writePlain({ tag: b64(k.tagOld) });
  c4.setKeys(k.oldToNew, k.newToOld, true);
  must((await c4.recvJson('welcome')).t === 'welcome', 'a join made by hand with the keys failed');
  const c5 = await connectCh(dest.port);
  await c5.writePlain({ magic: PAIRING_PARAMS.magic, join: keys.sessionId, nonce: b64(n1) });
  const b2 = await c5.readPlain();
  must(b2.nonce !== a2.nonce, 'the receiver reused its nonce');
  const c5quiet = noAnswer(c5);
  await c5.writePlain({ tag: b64(k.tagOld) });
  must(await c5quiet, 'a replayed join was let in');
  c5.close();
  // A second pairing with a code while the transfer runs is told the receiver is busy.
  const c6 = await connectCh(dest.port);
  await c6.writePlain({ magic: PAIRING_PARAMS.magic, nonce: b64(crypto.randomBytes(16)) });
  must((await c6.readPlain()).refused === 'busy', 'a second pairing during a transfer was not refused');
  c6.close();
  // Two connections with the same session never share a key.
  must(!k.oldToNew.equals(keys.oldToNew) && !k.oldToNew.equals(k.newToOld), 'a lane shares a key with another connection or direction');
  for (const c of [good, c4]) {
    await c.sendJson({ t: 'done' });
    await c.recvJson('done-ack');
    c.close();
  }
  await ch.sendJson({ t: 'done' });
  await ch.recvJson('done-ack');
  ch.close();
  await sleep(100);
  // After the transfer, its keys open nothing.
  const late = await connectCh(dest.port);
  const lateJoin = await joinAsSource(late, keys).then(() => null, (e: Error) => e);
  must(lateJoin instanceof Error, 'an extra connection joined after the transfer ended');
  late.close();
  dest.stop();

  // Top-up and resume: a new pairing every time. A recording of an earlier, successful run, played to a top-up
  // receiver, is refused before anything is compared or replaced.
  const src = path.join(tmp, 'lane-src');
  fs.mkdirSync(src, { recursive: true });
  fs.writeFileSync(path.join(src, 'report.txt'), 'version 1');
  const tdst = path.join(tmp, 'lane-topup');
  let asked = 0;
  const ev: MigrateEvent[] = [];
  const d2 = await startDestination({ name: 'new', roots: { documents: tdst }, onEvent: (e) => ev.push(e), port: 0, beacon: false, topUpFor: () => (asked++, null) });
  const relay = await recordingRelay(d2.port);
  const first = await runSource({ host: LOCAL, port: relay.port, code: d2.code, name: 'old', items: [{ id: 'documents', label: 'Documents', root: src }], apps: null, probeBytes: 0, workers: 1, onEvent: () => undefined }).done;
  relay.close();
  must(first.copied === 1 && asked === 1, 'the recorded run did not happen');
  fs.writeFileSync(path.join(tdst, 'report.txt'), 'changed on the new computer');
  const replay = net.connect(d2.port, LOCAL);
  replay.on('error', () => undefined);
  await new Promise((r) => replay.once('connect', r));
  const answers: Buffer[] = [];
  replay.on('data', (d) => answers.push(d));
  for (const piece of relay.sent[0]) {
    replay.write(piece);
    await sleep(20);
  }
  await sleep(300);
  replay.destroy();
  must(asked === 1 && fs.readFileSync(path.join(tdst, 'report.txt'), 'utf8') === 'changed on the new computer', 'a replayed run reached the top-up');
  must(ev.some((e) => e.phase === 'error' && /wrong code/.test(e.message)), 'a replayed run was not refused as a failed pairing');
  d2.stop();
  console.log('pairing: extra connections join only with the lane key from the pairing (wrong id, no key, replayed join and joins after the end refused; every connection its own keys); top-up and resume pair again, and a replayed run is refused before anything is compared OK');
}

// ---------- malformed pairing messages ----------

async function malformed(): Promise<void> {
  const { adOld, adNew, magic } = PAIRING_PARAMS;
  const p = (2n ** 255n - 19n).toString(16).padStart(64, '0');
  const nonCanonical = Buffer.from(p, 'hex').reverse(); // the field prime itself: s >= p
  const odd = Buffer.alloc(32);
  odd[0] = 1; // s = 1 is "negative" in ristretto255
  const badYs: [string, unknown][] = [
    ['the neutral element', b64(Buffer.alloc(32))],
    ['an invalid encoding (draft B.3.11)', b64(hex('2b3c6b8c4f3800e7aef6864025b4ed79bd599117e427c41bd47d93d654b4a51c'))],
    ['a non-canonical field element', b64(nonCanonical)],
    ['a negative field element', b64(odd)],
    ['31 bytes', b64(crypto.randomBytes(31))],
    ['33 bytes', b64(crypto.randomBytes(33))],
    ['no bytes', ''],
    ['not base64', '!!!!'],
    ['base64 written another way', `${b64(Buffer.alloc(32, 1)).slice(0, 10)} ${b64(Buffer.alloc(32, 1)).slice(10)}`],
    ['a number', 12345],
    ['missing', undefined],
  ];
  // To the new computer: refused before it sends its confirmation, counted, and the code changes.
  for (const [what, y] of [...badYs, ['its own share sent back', 'reflect'], ['the wrong role', 'role'], ['a short tag', 'tag']] as [string, unknown][]) {
    const ev: MigrateEvent[] = [];
    const dest = await startDestination({ name: 'new', roots: {}, onEvent: (e) => ev.push(e), port: 0, beacon: false });
    const code = dest.code;
    const ch = await connectCh(dest.port);
    await ch.writePlain({ magic, nonce: b64(crypto.randomBytes(16)) });
    const m2 = await ch.readPlain();
    const good = b64(pake.scalarMult(5n, pake.calculateGenerator(Buffer.from('000000'), PAIRING_PARAMS.ci, crypto.randomBytes(32))));
    const msg = y === 'reflect' ? { y: m2.y, ad: m2.ad, tag: b64(crypto.randomBytes(64)) } : y === 'role' ? { y: good, ad: b64(adNew), tag: b64(crypto.randomBytes(64)) } : y === 'tag' ? { y: good, ad: b64(adOld), tag: b64(crypto.randomBytes(10)) } : { y, ad: b64(adOld), tag: b64(crypto.randomBytes(64)) };
    const quiet = noAnswer(ch);
    await ch.writePlain(msg);
    must(await quiet, `the new computer answered ${what}`);
    ch.close();
    await sleep(30);
    must(dest.code !== code && ev.some((e) => e.phase === 'error'), `${what}: not counted, or the code did not change`);
    dest.stop();
  }
  // The neutral element with the confirmation an attacker could compute if K were the neutral element (no code
  // needed): refused, because K is checked before any key is made from it.
  {
    const ev: MigrateEvent[] = [];
    const dest = await startDestination({ name: 'new', roots: {}, onEvent: (e) => ev.push(e), port: 0, beacon: false });
    const ch = await connectCh(dest.port);
    const nonceOld = crypto.randomBytes(16);
    await ch.writePlain({ magic, nonce: b64(nonceOld) });
    const m2 = await ch.readPlain();
    const sid = Buffer.concat([nonceOld, Buffer.from(m2.nonce, 'base64')]);
    const zero = Buffer.alloc(32);
    const tr = pake.transcriptIr(Buffer.from(m2.y, 'base64'), adNew, zero, adOld);
    const forged = pake.confirmTag(pake.macKey(sid, pake.iskFrom(sid, zero, tr)), zero, adOld);
    const quiet = noAnswer(ch);
    await ch.writePlain({ y: b64(zero), ad: b64(adOld), tag: b64(forged) });
    must(await quiet, 'the neutral element with a forged confirmation was answered');
    ch.close();
    dest.stop();
  }
  // Garbage before pairing: dropped, no code used.
  for (const raw of [Buffer.from([0, 0, 0x20, 0]), Buffer.concat([Buffer.from([0, 0, 0, 2]), Buffer.from('[]')]), Buffer.concat([Buffer.from([0, 0, 0, 3]), Buffer.from('{x}')]), Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(JSON.stringify({ magic, nonce: 'AAAA' }))])]) {
    const dest = await startDestination({ name: 'new', roots: {}, onEvent: () => undefined, port: 0, beacon: false });
    const ch = await connectCh(dest.port);
    const quiet = noAnswer(ch);
    ch.sock.write(raw);
    must(await quiet, 'a garbled first message was answered');
    ch.close();
    dest.stop();
  }
  // To the old computer: a bad share from the "new computer" stops it before it sends its own share or anything else.
  for (const [what, y] of [...badYs, ['its own role', 'role']] as [string, unknown][]) {
    let more = 0;
    const srv = await server(async (ch) => {
      try {
        await ch.readPlain();
        const ad = y === 'role' ? b64(adOld) : b64(adNew);
        const yy = y === 'role' ? b64(pake.scalarMult(3n, pake.calculateGenerator(Buffer.from('1'), PAIRING_PARAMS.ci, crypto.randomBytes(32)))) : y;
        await ch.writePlain({ magic, nonce: b64(crypto.randomBytes(16)), y: yy, ad });
        ch.sock.on('data', () => more++);
        await ch.readPlain();
        more++;
      } catch {
        /* closed */
      }
    });
    const ch = await connectCh(srv.port);
    const err = await pairAsSource(ch, '123456').then(() => null, (e: Error) => e);
    await sleep(50);
    ch.close();
    srv.close();
    must(err instanceof PairingError && err.kind === 'bad-message' && more === 0, `the old computer went on after ${what}: ${err?.message}`);
  }
  // A "new computer" whose confirmation is wrong: the old computer sends nothing more.
  let after = 0;
  const srv = await server(async (ch) => {
    try {
      const first = await ch.readPlain();
      const nonceNew = crypto.randomBytes(16);
      const me = new pake.CPace('initiator', Buffer.from('999999'), PAIRING_PARAMS.ci, Buffer.concat([Buffer.from(first.nonce, 'base64'), nonceNew]), adNew);
      await ch.writePlain({ magic, nonce: b64(nonceNew), y: b64(me.y), ad: b64(adNew) });
      await ch.readPlain();
      await ch.writePlain({ tag: b64(crypto.randomBytes(64)) });
      ch.sock.on('data', () => after++);
    } catch {
      /* closed */
    }
  });
  const och = await connectCh(srv.port);
  const notProven = await pairAsSource(och, '123456').then(() => null, (e: Error) => e);
  await sleep(50);
  och.close();
  srv.close();
  must(notProven instanceof PairingError && notProven.kind === 'not-proven' && after === 0, 'the old computer trusted a wrong confirmation');
  console.log('pairing: invalid points, the neutral element, non-canonical and negative encodings, wrong lengths, bad base64, reflected shares, wrong roles and short tags are refused on both sides before any confirmation or data OK');
}

export async function pairingTests(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mendkit-pairing-'));
  try {
    vectors();
    await recordings();
    await codes(tmp);
    await lockOut(tmp);
    await downgrade(tmp);
    await lanes(tmp);
    await malformed();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (require.main === module) {
  pairingTests().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
