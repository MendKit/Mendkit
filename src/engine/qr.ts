/**
 * A small QR code encoder (ISO/IEC 18004, byte mode, versions 1 to 40, all four error correction levels),
 * written for MendKit's job labels so no third-party code is needed in the main process. The tables and the
 * order of the steps follow the standard; the layout of this file follows Project Nayuki's well-known
 * public description of the algorithm. `readMatrix` reads a code back from its module grid (no camera
 * image), so tests can check every label decodes to what was encoded; the camera scanner uses jsQR.
 */

export type Ecl = 'L' | 'M' | 'Q' | 'H';
const ECL_BITS: Record<Ecl, number> = { L: 1, M: 0, Q: 3, H: 2 };
const ECL_ORDER: Ecl[] = ['L', 'M', 'Q', 'H'];

// Index 0 is unused so the version number can be used directly.
const ECC_PER_BLOCK: Record<Ecl, number[]> = {
  L: [-1, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24, 28, 30, 28, 28, 28, 28, 30, 30, 26, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  M: [-1, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26, 30, 22, 22, 24, 24, 28, 28, 26, 26, 26, 26, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28],
  Q: [-1, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24, 28, 26, 24, 20, 30, 24, 28, 28, 26, 30, 28, 30, 30, 30, 30, 28, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
  H: [-1, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28, 24, 28, 22, 24, 24, 30, 28, 28, 26, 28, 30, 24, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30, 30],
};
const NUM_BLOCKS: Record<Ecl, number[]> = {
  L: [-1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6, 6, 6, 7, 8, 8, 9, 9, 10, 12, 12, 12, 13, 14, 15, 16, 17, 18, 19, 19, 20, 21, 22, 24, 25],
  M: [-1, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5, 5, 8, 9, 9, 10, 10, 11, 13, 14, 16, 17, 17, 18, 20, 21, 23, 25, 26, 28, 29, 31, 33, 35, 37, 38, 40, 43, 45, 47, 49],
  Q: [-1, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8, 8, 10, 12, 16, 12, 17, 16, 18, 21, 20, 23, 23, 25, 27, 29, 34, 34, 35, 38, 40, 43, 45, 48, 51, 53, 56, 59, 62, 65, 68],
  H: [-1, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8, 11, 11, 16, 16, 18, 16, 19, 21, 25, 25, 25, 34, 30, 32, 35, 37, 40, 42, 45, 48, 51, 54, 57, 60, 63, 66, 70, 74, 77, 81],
};

export interface QrCode {
  version: number;
  size: number;
  ecl: Ecl;
  mask: number;
  /** modules[y][x]: true is a dark module. */
  modules: boolean[][];
}

const bit = (x: number, i: number) => ((x >>> i) & 1) !== 0;

/** Data modules in a symbol of this version (everything but the function patterns and format bits). */
export function rawDataModules(ver: number): number {
  let r = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const n = Math.floor(ver / 7) + 2;
    r -= (25 * n - 10) * n - 55;
    if (ver >= 7) r -= 36;
  }
  return r;
}

/** Bytes of data (after error correction is taken out) a symbol holds. */
export function dataCodewords(ver: number, ecl: Ecl): number {
  return Math.floor(rawDataModules(ver) / 8) - ECC_PER_BLOCK[ecl][ver] * NUM_BLOCKS[ecl][ver];
}

function alignmentPositions(ver: number): number[] {
  if (ver === 1) return [];
  const size = ver * 4 + 17;
  const n = Math.floor(ver / 7) + 2;
  const step = ver === 32 ? 26 : Math.ceil((ver * 4 + 4) / (n * 2 - 2)) * 2;
  const out = [6];
  for (let pos = size - 7; out.length < n; pos -= step) out.splice(1, 0, pos);
  return out;
}

// ---------- Reed-Solomon over GF(2^8) with the polynomial 0x11D ----------

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}

function rsDivisor(degree: number): number[] {
  const r: number[] = Array(degree - 1).fill(0);
  r.push(1);
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < r.length; j++) {
      r[j] = gfMul(r[j], root);
      if (j + 1 < r.length) r[j] ^= r[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return r;
}

function rsRemainder(data: number[], divisor: number[]): number[] {
  const r = divisor.map(() => 0);
  for (const b of data) {
    const factor = b ^ (r.shift() as number);
    r.push(0);
    divisor.forEach((c, i) => (r[i] ^= gfMul(c, factor)));
  }
  return r;
}

// ---------- Function patterns and format information ----------

interface Grid {
  size: number;
  modules: boolean[][];
  fn: boolean[][];
}

function newGrid(ver: number): Grid {
  const size = ver * 4 + 17;
  return { size, modules: Array.from({ length: size }, () => Array(size).fill(false)), fn: Array.from({ length: size }, () => Array(size).fill(false)) };
}

function setFn(g: Grid, x: number, y: number, dark: boolean): void {
  g.modules[y][x] = dark;
  g.fn[y][x] = true;
}

export function formatBits(ecl: Ecl, mask: number): number {
  const data = (ECL_BITS[ecl] << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

function drawFormat(g: Grid, bits: number): void {
  const s = g.size;
  for (let i = 0; i <= 5; i++) setFn(g, 8, i, bit(bits, i));
  setFn(g, 8, 7, bit(bits, 6));
  setFn(g, 8, 8, bit(bits, 7));
  setFn(g, 7, 8, bit(bits, 8));
  for (let i = 9; i < 15; i++) setFn(g, 14 - i, 8, bit(bits, i));
  for (let i = 0; i < 8; i++) setFn(g, s - 1 - i, 8, bit(bits, i));
  for (let i = 8; i < 15; i++) setFn(g, 8, s - 15 + i, bit(bits, i));
  setFn(g, 8, s - 8, true);
}

function drawFunctionPatterns(g: Grid, ver: number): void {
  const s = g.size;
  for (let i = 0; i < s; i++) {
    setFn(g, 6, i, i % 2 === 0);
    setFn(g, i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [s - 4, 3], [3, s - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        const x = cx + dx;
        const y = cy + dy;
        if (x >= 0 && x < s && y >= 0 && y < s) setFn(g, x, y, d !== 2 && d !== 4);
      }
    }
  }
  const pos = alignmentPositions(ver);
  const n = pos.length;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) setFn(g, pos[i] + dx, pos[j] + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  drawFormat(g, 0); // reserves the format areas; the real bits are drawn once the mask is chosen
  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const b = bit(bits, i);
      const a = s - 11 + (i % 3);
      const c = Math.floor(i / 3);
      setFn(g, a, c, b);
      setFn(g, c, a, b);
    }
  }
}

/** The module positions data bits go into, in the standard's zig-zag order. */
function dataPositions(g: Grid): [number, number][] {
  const out: [number, number][] = [];
  const s = g.size;
  for (let right = s - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < s; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? s - 1 - vert : vert;
        if (!g.fn[y][x]) out.push([x, y]);
      }
    }
  }
  return out;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

function applyMask(g: Grid, mask: number): void {
  for (let y = 0; y < g.size; y++) for (let x = 0; x < g.size; x++) if (!g.fn[y][x] && MASKS[mask](x, y)) g.modules[y][x] = !g.modules[y][x];
}

/** The standard's penalty for a finished symbol; the mask with the lowest score is used. */
export function penalty(m: boolean[][]): number {
  const s = m.length;
  let score = 0;
  const line = (get: (i: number) => boolean) => {
    let run = 1;
    for (let i = 1; i <= s; i++) {
      if (i < s && get(i) === get(i - 1)) run++;
      else {
        if (run >= 5) score += 3 + (run - 5);
        run = 1;
      }
    }
    // A finder-like 1:1:3:1:1 pattern with four light modules on one side.
    const bits = Array.from({ length: s }, (_, i) => (get(i) ? '1' : '0')).join('');
    for (const p of ['10111010000', '00001011101']) for (let at = bits.indexOf(p); at >= 0; at = bits.indexOf(p, at + 1)) score += 40;
  };
  for (let y = 0; y < s; y++) line((i) => m[y][i]);
  for (let x = 0; x < s; x++) line((i) => m[i][x]);
  for (let y = 0; y < s - 1; y++) for (let x = 0; x < s - 1; x++) if (m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) score += 3;
  let dark = 0;
  for (const row of m) for (const v of row) if (v) dark++;
  const total = s * s;
  score += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
  return score;
}

/** The data bytes with error correction added, split into blocks and interleaved as the standard says. */
function addEcc(data: number[], ver: number, ecl: Ecl): number[] {
  const blocks = NUM_BLOCKS[ecl][ver];
  const eccLen = ECC_PER_BLOCK[ecl][ver];
  const raw = Math.floor(rawDataModules(ver) / 8);
  const short = blocks - (raw % blocks);
  const shortLen = Math.floor(raw / blocks);
  const div = rsDivisor(eccLen);
  const list: number[][] = [];
  for (let i = 0, k = 0; i < blocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < short ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, div);
    if (i < short) dat.push(0);
    list.push(dat.concat(ecc));
  }
  const out: number[] = [];
  for (let i = 0; i < list[0].length; i++) list.forEach((b, j) => i !== shortLen - eccLen || j >= short ? out.push(b[i]) : undefined);
  return out;
}

/**
 * Encodes text (as UTF-8 bytes) into the smallest symbol that holds it at the chosen error correction level.
 * Throws when it does not fit in version 40.
 */
export function encodeQr(text: string, ecl: Ecl = 'M', opts: { minVersion?: number; mask?: number } = {}): QrCode {
  const bytes = [...Buffer.from(text, 'utf8')];
  let ver = Math.max(1, opts.minVersion ?? 1);
  const countBits = (v: number) => (v <= 9 ? 8 : 16);
  for (; ver <= 40; ver++) if (4 + countBits(ver) + bytes.length * 8 <= dataCodewords(ver, ecl) * 8) break;
  if (ver > 40) throw new Error('That text is too long for a QR code');
  const cap = dataCodewords(ver, ecl) * 8;
  const bits: number[] = [];
  const put = (val: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, countBits(ver));
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, cap - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));
  const all = addEcc(data, ver, ecl);

  const g = newGrid(ver);
  drawFunctionPatterns(g, ver);
  const where = dataPositions(g);
  for (let i = 0; i < where.length; i++) {
    const [x, y] = where[i];
    g.modules[y][x] = i < all.length * 8 ? bit(all[i >>> 3], 7 - (i & 7)) : false;
  }
  let best = -1;
  let bestScore = Infinity;
  const masks = opts.mask !== undefined ? [opts.mask] : [0, 1, 2, 3, 4, 5, 6, 7];
  for (const m of masks) {
    applyMask(g, m);
    drawFormat(g, formatBits(ecl, m));
    const sc = penalty(g.modules);
    if (sc < bestScore) {
      bestScore = sc;
      best = m;
    }
    applyMask(g, m); // undo (XOR)
  }
  applyMask(g, best);
  drawFormat(g, formatBits(ecl, best));
  return { version: ver, size: g.size, ecl, mask: best, modules: g.modules.map((r) => r.slice()) };
}

/**
 * Reads a symbol back from its module grid: format, unmasking, de-interleaving, an error correction check
 * (the stored check bytes must match the data) and the byte-mode text. For tests and self-checks; a camera
 * picture goes through jsQR in the screen.
 */
export function readMatrix(modules: boolean[][]): { text: string; version: number; ecl: Ecl; mask: number } {
  const size = modules.length;
  const ver = (size - 17) / 4;
  if (!Number.isInteger(ver) || ver < 1 || ver > 40) throw new Error('Not a QR code size');
  const at = (x: number, y: number) => modules[y][x];
  // Format bits from the copy around the top-left finder.
  let fb = 0;
  const read: [number, number][] = [];
  for (let i = 0; i <= 5; i++) read.push([8, i]);
  read.push([8, 7], [8, 8], [7, 8]);
  for (let i = 9; i < 15; i++) read.push([14 - i, 8]);
  read.forEach(([x, y], i) => (fb |= (at(x, y) ? 1 : 0) << i));
  let found: { ecl: Ecl; mask: number } | null = null;
  let bestDist = 99;
  for (const e of ECL_ORDER) {
    for (let m = 0; m < 8; m++) {
      let d = formatBits(e, m) ^ fb;
      let n = 0;
      for (; d; d &= d - 1) n++;
      if (n < bestDist) {
        bestDist = n;
        found = { ecl: e, mask: m };
      }
    }
  }
  if (!found || bestDist > 3) throw new Error('Format information cannot be read');
  const { ecl, mask } = found;
  const g = newGrid(ver);
  drawFunctionPatterns(g, ver);
  const where = dataPositions(g);
  const total = Math.floor(rawDataModules(ver) / 8);
  const cw: number[] = Array(total).fill(0);
  for (let i = 0; i < total * 8; i++) {
    const [x, y] = where[i];
    const v = at(x, y) !== MASKS[mask](x, y);
    if (v) cw[i >>> 3] |= 1 << (7 - (i & 7));
  }
  // De-interleave.
  const blocks = NUM_BLOCKS[ecl][ver];
  const eccLen = ECC_PER_BLOCK[ecl][ver];
  const short = blocks - (total % blocks);
  const shortLen = Math.floor(total / blocks);
  // The reverse of addEcc: short blocks have no byte at the position just before their check bytes.
  const hole = shortLen - eccLen;
  const parts: number[][] = Array.from({ length: blocks }, () => Array(shortLen + 1).fill(-1));
  let k = 0;
  for (let i = 0; i <= shortLen; i++) for (let j = 0; j < blocks; j++) if (i !== hole || j >= short) parts[j][i] = cw[k++];
  for (let j = 0; j < short; j++) parts[j].splice(hole, 1);
  const data: number[] = [];
  const div = rsDivisor(eccLen);
  for (let j = 0; j < blocks; j++) {
    const dlen = parts[j].length - eccLen;
    const dat = parts[j].slice(0, dlen);
    const ecc = parts[j].slice(dlen);
    const want = rsRemainder(dat, div);
    if (want.some((b, i) => b !== ecc[i])) throw new Error('Error correction bytes do not match the data');
    data.push(...dat);
  }
  // Byte mode only (what encodeQr writes).
  let pos = 0;
  const take = (n: number) => {
    let v = 0;
    for (let i = 0; i < n; i++, pos++) v = (v << 1) | ((data[pos >>> 3] >>> (7 - (pos & 7))) & 1);
    return v;
  };
  if (take(4) !== 0b0100) throw new Error('Only byte-mode codes are read here');
  const len = take(ver <= 9 ? 8 : 16);
  const bytes: number[] = [];
  for (let i = 0; i < len; i++) bytes.push(take(8));
  return { text: Buffer.from(bytes).toString('utf8'), version: ver, ecl, mask };
}

/** The symbol as SVG (dark modules as one path), with the standard four-module quiet zone. */
export function qrSvg(q: QrCode, opts: { border?: number; title?: string } = {}): string {
  const b = opts.border ?? 4;
  const dim = q.size + b * 2;
  let d = '';
  for (let y = 0; y < q.size; y++) {
    for (let x = 0; x < q.size; x++) {
      if (!q.modules[y][x]) continue;
      let w = 1;
      while (x + w < q.size && q.modules[y][x + w]) w++;
      d += `M${x + b} ${y + b}h${w}v1h-${w}z`;
      x += w - 1;
    }
  }
  const t = opts.title ? `<title>${opts.title.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)}</title>` : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" shape-rendering="crispEdges" role="img">${t}<rect width="${dim}" height="${dim}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

/** The symbol as an RGBA picture (scale pixels per module), for checking with an image decoder. */
export function qrPixels(q: QrCode, scale = 4, border = 4): { data: Uint8ClampedArray; width: number; height: number } {
  const dim = (q.size + border * 2) * scale;
  const data = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let y = 0; y < q.size; y++) {
    for (let x = 0; x < q.size; x++) {
      if (!q.modules[y][x]) continue;
      for (let py = 0; py < scale; py++) {
        for (let px = 0; px < scale; px++) {
          const o = (((y + border) * scale + py) * dim + (x + border) * scale + px) * 4;
          data[o] = data[o + 1] = data[o + 2] = 0;
        }
      }
    }
  }
  return { data, width: dim, height: dim };
}
