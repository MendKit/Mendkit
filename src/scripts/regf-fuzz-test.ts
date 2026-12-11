/**
 * The old-drive registry reader (src/engine/regf.ts) against hostile and damaged hives: truncated files, random
 * byte changes, and hives built to loop (a key listing itself, an "ri" list pointing at itself, thousands of
 * entries pointing at one key) or to make it allocate without end (a value claiming 2 GB). Every case must end
 * quickly with a result or a HiveError, never hang, never use more than a bounded amount of memory, and never
 * throw anything else. Run by npm test.
 */
import { buildHive, HNode } from './migrate-core-test';
import { dumpHive, Hive, HiveError, REG_BINARY, REG_SZ } from '../engine/regf';

const must = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`hive reader: ${msg}`);
};

/** Runs one read; it must finish in time and end in a dump or a HiveError. */
function bounded(name: string, buf: Buffer, paths: string[], depth: number, seconds = 10): 'ok' | 'refused' {
  const t0 = Date.now();
  let out: 'ok' | 'refused';
  try {
    dumpHive(Hive.fromBuffer(buf), paths, depth);
    out = 'ok';
  } catch (err) {
    if (!(err instanceof HiveError)) throw new Error(`hive reader: ${name} threw ${(err as Error).name}: ${(err as Error).message}`);
    out = 'refused';
  }
  const s = (Date.now() - t0) / 1000;
  must(s < seconds, `${name} took ${s.toFixed(1)} s`);
  return out;
}

/** A small random generator, so a failing case can be repeated. */
function rng(seed: number): () => number {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

/** A raw hive writer for hand-made damage: cells appended one after another, offsets from the first hive bin. */
class RawHive {
  buf = Buffer.alloc(8 * 1024 * 1024);
  at = 4096 + 32;
  cell(size: number): number {
    const len = (size + 4 + 7) & ~7;
    const off = this.at - 4096;
    this.buf.writeInt32LE(-len, this.at);
    this.at += len;
    return off;
  }
  data(off: number): number {
    return 4096 + off + 4;
  }
  /** A key with no values; its subkey list is set later. */
  key(name: string): number {
    const nb = Buffer.from(name, 'latin1');
    const nk = this.cell(76 + nb.length);
    const p = this.data(nk);
    this.buf.write('nk', p, 'ascii');
    this.buf.writeUInt16LE(0x20, p + 2);
    this.buf.writeUInt32LE(0xffffffff, p + 28);
    this.buf.writeUInt32LE(0xffffffff, p + 40);
    this.buf.writeUInt16LE(nb.length, p + 72);
    nb.copy(this.buf, p + 76);
    return nk;
  }
  setSubkeys(nk: number, list: number, count: number): void {
    const p = this.data(nk);
    this.buf.writeUInt32LE(count, p + 20);
    this.buf.writeUInt32LE(list, p + 28);
  }
  setValues(nk: number, list: number, count: number): void {
    const p = this.data(nk);
    this.buf.writeUInt32LE(count, p + 36);
    this.buf.writeUInt32LE(list, p + 40);
  }
  lh(targets: number[]): number {
    const c = this.cell(4 + targets.length * 8);
    this.buf.write('lh', this.data(c), 'ascii');
    this.buf.writeUInt16LE(targets.length, this.data(c) + 2);
    targets.forEach((t, i) => this.buf.writeUInt32LE(t, this.data(c) + 4 + i * 8));
    return c;
  }
  done(root: number): Buffer {
    const binSize = Math.ceil((this.at - 4096) / 4096) * 4096;
    this.buf.write('regf', 0, 'ascii');
    this.buf.writeUInt32LE(root, 0x24);
    this.buf.write('hbin', 4096, 'ascii');
    this.buf.writeUInt32LE(binSize, 4096 + 8);
    return Buffer.from(this.buf.subarray(0, 4096 + binSize));
  }
}

export function regfFuzzTests(): void {
  // A realistic small hive to damage.
  const sample: HNode = {
    name: 'ROOT',
    children: [
      { name: 'Software', children: [{ name: 'Maker', children: [{ name: 'App', values: [{ name: 'Path', type: REG_SZ, data: Buffer.from('C:\\Users\\Ann\\x\0', 'utf16le') }, { name: 'Blob', type: REG_BINARY, data: Buffer.alloc(20000, 7) }] }] }] },
      { name: 'Network', listKind: 'ri', children: [{ name: 'Z', values: [{ name: 'RemotePath', type: REG_SZ, data: Buffer.from('\\\\nas\\share\0', 'utf16le') }] }, { name: 'Y' }, { name: 'X' }] },
    ],
  };
  const good = buildHive(sample);
  must(bounded('the sample hive', good, ['Software', 'Network'], 6) === 'ok', 'the undamaged sample was refused');
  const d = dumpHive(Hive.fromBuffer(good), ['Software\\Maker\\App', 'Network'], 3);
  must(d.keys['Software\\Maker\\App'] && d.keys['Network\\Z'], 'the undamaged sample was read wrongly');

  // Truncated at many places: refused or read in part, never a crash.
  let refused = 0;
  for (let cut = 0; cut <= good.length; cut += 97) {
    try {
      Hive.fromBuffer(good.subarray(0, cut));
    } catch (err) {
      must(err instanceof HiveError, `a hive cut at ${cut} bytes threw ${(err as Error).name}`);
      refused++;
      continue;
    }
    bounded(`a hive cut at ${cut} bytes`, good.subarray(0, cut), ['Software', 'Network'], 6);
  }
  must(refused > 0, 'no truncated hive was refused');

  // Random damage: bytes changed anywhere after the base block, many times over.
  const rand = rng(20261210);
  for (let i = 0; i < 1500; i++) {
    const b = Buffer.from(good);
    const n = 1 + Math.floor(rand() * 12);
    for (let j = 0; j < n; j++) {
      const at = 4096 + Math.floor(rand() * (b.length - 4096));
      // Mostly whole 32-bit fields (offsets, counts, sizes), sometimes single bytes.
      if (rand() < 0.7 && at + 4 <= b.length) b.writeUInt32LE(rand() < 0.3 ? 0xffffffff : rand() < 0.5 ? Math.floor(rand() * 0x10000) : Math.floor(rand() * 0x100000000), at);
      else b[at] = Math.floor(rand() * 256);
    }
    bounded(`random damage #${i}`, b, ['Software', 'Network'], 12, 5);
  }

  // A key that lists itself thousands of times: must not walk 1000^depth keys.
  {
    const r = new RawHive();
    const root = r.key('ROOT');
    const sw = r.key('Software');
    r.setSubkeys(root, r.lh([sw]), 1);
    r.setSubkeys(sw, r.lh(new Array(1000).fill(sw)), 1000);
    bounded('a key listing itself 1000 times', r.done(root), ['Software'], 12);
  }
  // Many entries pointing at one key with many values (no loop, just a diamond): bounded too.
  {
    const r = new RawHive();
    const root = r.key('ROOT');
    const sw = r.key('Software');
    const leaf = r.key('Leaf');
    const vk: number[] = [];
    for (let i = 0; i < 2000; i++) {
      const c = r.cell(24);
      const p = r.data(c);
      r.buf.write('vk', p, 'ascii');
      r.buf.writeUInt16LE(4, p + 2);
      r.buf.writeUInt32LE((4 | 0x80000000) >>> 0, p + 4);
      r.buf.writeUInt32LE(4, p + 12);
      r.buf.writeUInt16LE(1, p + 16);
      r.buf.write(`v${String(i % 1000).padStart(3, '0')}`, p + 20, 'latin1');
      vk.push(c);
    }
    const vl = r.cell(vk.length * 4);
    vk.forEach((o, i) => r.buf.writeUInt32LE(o, r.data(vl) + i * 4));
    r.setValues(leaf, vl, vk.length);
    r.setSubkeys(root, r.lh([sw]), 1);
    r.setSubkeys(sw, r.lh(new Array(5000).fill(leaf)), 5000);
    bounded('5000 entries pointing at one key with 2000 values', r.done(root), ['Software'], 3);
  }
  // An "ri" list whose entries all point at itself.
  {
    const r = new RawHive();
    const root = r.key('ROOT');
    const sw = r.key('Software');
    const ri = r.cell(4 + 4000 * 4);
    r.buf.write('ri', r.data(ri), 'ascii');
    r.buf.writeUInt16LE(4000, r.data(ri) + 2);
    for (let i = 0; i < 4000; i++) r.buf.writeUInt32LE(ri, r.data(ri) + 4 + i * 4);
    r.setSubkeys(root, r.lh([sw]), 1);
    r.setSubkeys(sw, ri, 4000);
    bounded('an ri list pointing at itself', r.done(root), ['Software'], 3);
  }
  // Values that claim 2 GB through a "db" record of 65535 pieces that are all the same 16 KB cell.
  {
    const r = new RawHive();
    const root = r.key('ROOT');
    const sw = r.key('Software');
    const piece = r.cell(16344);
    const segs = r.cell(65535 * 4);
    for (let i = 0; i < 65535; i++) r.buf.writeUInt32LE(piece, r.data(segs) + i * 4);
    const db = r.cell(8);
    r.buf.write('db', r.data(db), 'ascii');
    r.buf.writeUInt16LE(65535, r.data(db) + 2);
    r.buf.writeUInt32LE(segs, r.data(db) + 4);
    const vk: number[] = [];
    for (let i = 0; i < 64; i++) {
      const c = r.cell(24);
      const p = r.data(c);
      r.buf.write('vk', p, 'ascii');
      r.buf.writeUInt16LE(4, p + 2);
      r.buf.writeUInt32LE(0x7fffffff, p + 4);
      r.buf.writeUInt32LE(db, p + 8);
      r.buf.writeUInt32LE(REG_BINARY, p + 12);
      r.buf.writeUInt16LE(1, p + 16);
      r.buf.write(`b${String(i).padStart(3, '0')}`, p + 20, 'latin1');
      vk.push(c);
    }
    const vl = r.cell(vk.length * 4);
    vk.forEach((o, i) => r.buf.writeUInt32LE(o, r.data(vl) + i * 4));
    r.setValues(sw, vl, vk.length);
    r.setSubkeys(root, r.lh([sw]), 1);
    const before = process.memoryUsage().rss;
    bounded('64 values claiming 2 GB each', r.done(root), ['Software'], 1);
    const grew = (process.memoryUsage().rss - before) / 1024 / 1024;
    must(grew < 1500, `reading values that claim 2 GB used ${Math.round(grew)} MB`);
  }
  console.log('hive reader: truncated, randomly damaged (1500), self-listing, diamond, looping ri and 2 GB value hives end quickly with a result or a refusal OK');
}

if (require.main === module) regfFuzzTests();
