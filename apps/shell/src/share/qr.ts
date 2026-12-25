// A small QR encoder for the share panel's "QR code" (share.js only): byte mode, error correction level M, versions 1
// to 10 (up to 213 bytes; a link URL is about 70), the mask with the lowest penalty (ISO/IEC 18004 7.8.3). No
// dependency. The method follows the standard and Project Nayuki's reference (MIT). The drawing is one SVG built with
// createElementNS: a white square with its 4-module quiet zone and one dark path, so it scans in both schemes. No
// style attribute: fill is a presentation attribute.

/** Error correction codewords per block and the number of blocks, level M, versions 1 to 10. */
const ECC_PER_BLOCK = [10, 16, 26, 18, 24, 16, 18, 22, 22, 26] as const;
const BLOCKS = [1, 1, 1, 2, 2, 4, 4, 4, 5, 5] as const;
/** The centres of the alignment patterns, versions 2 to 10 (version 1 has none). */
const ALIGN: readonly (readonly number[])[] = [
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];
const QR_MAX_VERSION = 10;

/** The modules of the symbol: `dark[y][x]`; `version` and `mask` as chosen. */
type QrCode = {
  readonly size: number;
  readonly version: number;
  readonly mask: number;
  readonly dark: readonly (readonly boolean[])[];
};

/** Data modules of a version, before the codewords are cut (Nayuki's getNumRawDataModules). */
function rawModules(v: number): number {
  let n = (16 * v + 128) * v + 64;
  if (v >= 2) {
    const a = Math.floor(v / 7) + 2;
    n -= (25 * a - 10) * a - 55;
    if (v >= 7) n -= 36;
  }
  return n;
}
/** All codewords of a version (data and correction). */
export const codewords = (v: number): number => Math.floor(rawModules(v) / 8);
/** The data codewords of a version at level M. */
export const dataCodewords = (v: number): number => codewords(v) - (ECC_PER_BLOCK[v - 1] ?? 0) * (BLOCKS[v - 1] ?? 0);

// GF(256) with the polynomial 0x11D.
function mul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z & 0xff;
}
function rsDivisor(degree: number): number[] {
  const out = new Array<number>(degree).fill(0);
  out[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      out[j] = mul(out[j]!, root);
      if (j + 1 < degree) out[j] = out[j]! ^ out[j + 1]!;
    }
    root = mul(root, 2);
  }
  return out;
}
function rsRemainder(data: readonly number[], div: readonly number[]): number[] {
  const out = new Array<number>(div.length).fill(0);
  for (const b of data) {
    const f = b ^ out.shift()!;
    out.push(0);
    for (let i = 0; i < out.length; i++) out[i] = out[i]! ^ mul(div[i]!, f);
  }
  return out;
}

/** The smallest version (1 to 10) whose level M holds `n` bytes in byte mode; 0 if none does. */
export function versionFor(n: number): number {
  for (let v = 1; v <= QR_MAX_VERSION; v++) if (4 + (v < 10 ? 8 : 16) + 8 * n <= dataCodewords(v) * 8) return v;
  return 0;
}

/** The codewords of `bytes` at version `v`: data, padded, split into blocks, each with its correction, interleaved. */
function allCodewords(bytes: Uint8Array, v: number): number[] {
  const bits: number[] = [];
  const put = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  put(4, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  for (const b of bytes) put(b, 8);
  const cap = dataCodewords(v) * 8;
  put(0, Math.min(4, cap - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < cap; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0));

  const nBlocks = BLOCKS[v - 1]!;
  const eccLen = ECC_PER_BLOCK[v - 1]!;
  const raw = codewords(v);
  const nShort = nBlocks - (raw % nBlocks);
  const shortLen = Math.floor(raw / nBlocks);
  const div = rsDivisor(eccLen);
  const blocks: number[][] = [];
  for (let i = 0, k = 0; i < nBlocks; i++) {
    const dat = data.slice(k, k + shortLen - eccLen + (i < nShort ? 0 : 1));
    k += dat.length;
    const ecc = rsRemainder(dat, div);
    // A short block gets a stand-in byte where the long ones have their last data byte; it is skipped below.
    if (i < nShort) dat.push(0);
    blocks.push([...dat, ...ecc]);
  }
  const out: number[] = [];
  for (let i = 0; i < blocks[0]!.length; i++) {
    for (const [j, b] of blocks.entries()) if (i !== shortLen - eccLen || j >= nShort) out.push(b[i]!);
  }
  return out;
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** The 15 format bits of level M (indicator 00) and a mask. */
export function formatBits(mask: number): number {
  const data = mask; // (0b00 << 3) | mask
  let rem = data;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  return ((data << 10) | rem) ^ 0x5412;
}

/** The 18 version bits (versions 7 and up). */
export function versionBits(v: number): number {
  let rem = v;
  for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
  return (v << 12) | rem;
}

/**
 * The penalty of a masked symbol (7.8.3): runs of five or more (N1 = 3, and 1 a module more), 2 x 2 blocks of one
 * colour (N2 = 3), the finder-like 1:1:3:1:1 with four light modules on a side (N3 = 40), and the dark share away from
 * half (N4 = 10 per 5 %).
 */
export function penalty(m: readonly (readonly boolean[])[]): number {
  const n = m.length;
  let score = 0;
  let dark = 0;
  const at = (x: number, y: number, col: boolean): boolean => (col ? m[x]![y]! : m[y]![x]!);
  const finder = [true, false, true, true, true, false, true];
  for (const col of [false, true]) {
    for (let y = 0; y < n; y++) {
      let run = 1;
      for (let x = 1; x <= n; x++) {
        if (x < n && at(x, y, col) === at(x - 1, y, col)) run++;
        else {
          if (run >= 5) score += 3 + run - 5;
          run = 1;
        }
      }
      for (let x = 0; x + 7 <= n; x++) {
        if (!finder.every((d, i) => at(x + i, y, col) === d)) continue;
        // Four light modules before or after (outside the symbol counts as light: the quiet zone).
        const light = (from: number): boolean =>
          [0, 1, 2, 3].every((i) => from + i < 0 || from + i >= n || !at(from + i, y, col));
        if (light(x - 4)) score += 40;
        if (light(x + 7)) score += 40;
      }
    }
  }
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (m[y]![x]) dark++;
      if (x + 1 < n && y + 1 < n) {
        const c = m[y]![x];
        if (m[y]![x + 1] === c && m[y + 1]![x] === c && m[y + 1]![x + 1] === c) score += 3;
      }
    }
  }
  const total = n * n;
  score += Math.floor(Math.abs(dark * 20 - total * 10) / total) * 10;
  return score;
}

/** The QR code of `text` (UTF-8, byte mode, level M), or null when it needs more than version 10. */
export function qrEncode(text: string, forceMask?: number): QrCode | null {
  const bytes = new TextEncoder().encode(text);
  const v = versionFor(bytes.length);
  if (v === 0) return null;
  const size = v * 4 + 17;
  const dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, on: boolean): void => {
    dark[y]![x] = on;
    fixed[y]![x] = true;
  };
  // Timing, finders with their separators, alignment patterns.
  for (let i = 0; i < size; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) set(x, y, d !== 2 && d !== 4);
      }
    }
  }
  const pos = ALIGN[v - 1]!;
  for (const [i, ax] of pos.entries()) {
    for (const [j, ay] of pos.entries()) {
      const last = pos.length - 1;
      if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) continue;
      for (let dy = -2; dy <= 2; dy++)
        for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  const drawFormat = (mask: number): void => {
    const b = formatBits(mask);
    const bit = (i: number): boolean => ((b >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) set(8, i, bit(i));
    set(8, 7, bit(6));
    set(8, 8, bit(7));
    set(7, 8, bit(8));
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  drawFormat(0);
  if (v >= 7) {
    const b = versionBits(v);
    for (let i = 0; i < 18; i++) {
      const on = ((b >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const c = Math.floor(i / 3);
      set(a, c, on);
      set(c, a, on);
    }
  }
  // The codewords, in the zigzag from the bottom right, two columns at a time, skipping the timing column.
  const cw = allCodewords(bytes, v);
  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
        if (fixed[y]![x] || k >= cw.length * 8) continue;
        dark[y]![x] = ((cw[k >>> 3]! >>> (7 - (k & 7))) & 1) === 1;
        k++;
      }
    }
  }
  const masked = (mask: number): boolean[][] => {
    const f = MASKS[mask]!;
    drawFormat(mask);
    return dark.map((row, y) => row.map((on, x) => (fixed[y]![x] ? on : on !== f(x, y))));
  };
  let best = forceMask ?? 0;
  if (forceMask === undefined) {
    let low = Infinity;
    for (let mask = 0; mask < 8; mask++) {
      const p = penalty(masked(mask));
      if (p < low) {
        low = p;
        best = mask;
      }
    }
  }
  return { size, version: v, mask: best, dark: masked(best) };
}

const SVG = "http://www.w3.org/2000/svg";
/** The modules around the symbol, light (the standard's quiet zone). */
export const QUIET = 4;

/**
 * The code as an SVG: viewBox in modules, a white square (the quiet zone included) and one dark path of 1 x 1
 * squares, crisp at any size. Role img with `label`. Null when the text is too long for version 10.
 */
export function qrSvg(doc: Document, text: string, label: string): SVGSVGElement | null {
  const q = qrEncode(text);
  if (q === null) return null;
  const side = q.size + QUIET * 2;
  const svg = doc.createElementNS(SVG, "svg");
  const attrs: Record<string, string> = {
    viewBox: `0 0 ${side} ${side}`,
    role: "img",
    "aria-label": label,
    "shape-rendering": "crispEdges",
  };
  for (const [k, val] of Object.entries(attrs)) svg.setAttribute(k, val);
  const bg = doc.createElementNS(SVG, "rect");
  bg.setAttribute("width", String(side));
  bg.setAttribute("height", String(side));
  bg.setAttribute("fill", "#fff");
  let d = "";
  for (let y = 0; y < q.size; y++) {
    for (let x = 0; x < q.size; x++) {
      if (!q.dark[y]![x]) continue;
      // A run of dark modules in a row is one rectangle.
      let w = 1;
      while (x + w < q.size && q.dark[y]![x + w]) w++;
      d += `M${x + QUIET} ${y + QUIET}h${w}v1h-${w}z`;
      x += w - 1;
    }
  }
  const path = doc.createElementNS(SVG, "path");
  path.setAttribute("d", d);
  path.setAttribute("fill", "#000");
  svg.append(bg, path);
  return svg;
}
