// FROZEN: apps/core/src/media/bytes.ts at a4a613657310b349c87f5e092f15426ef61f4d39, copied by git show (imports rewritten only). Do not edit.
// Byte helpers for the media cleaner. Reads go through DataView, which throws on any read out of bounds; the
// parsers check every length against its bounds first, and `cleanMedia` turns a throw that slips through into a
// refusal, so a parser bug can never store raw bytes.

/** What a format cleaner returns; null from a cleaner means the structure did not parse. */
export type Cleaned = { bytes: Uint8Array; removed: string[] };

/**
 * Most metadata units (segments, chunks, boxes, extents) one file may have removed or blanked; real files have
 * tens. Each unit costs the cleaner a small object, so without a cap a crafted file of tiny units would need more
 * memory than a Worker has. Past it the file is refused as unparseable.
 */
export const MAX_UNITS = 10_000;

/**
 * The kept parts of a file whose cleaner drops whole units. Adjacent drops merge, so no empty piece is kept, and
 * `drop` reports false once more than MAX_UNITS were dropped.
 */
export class Pieces {
  readonly list: Uint8Array[] = [];
  private readonly src: Uint8Array;
  private runStart: number;
  private drops = 0;

  constructor(src: Uint8Array, start = 0) {
    this.src = src;
    this.runStart = start;
  }
  /** Ends the kept run at `start` and skips [start, end). */
  drop(start: number, end: number): boolean {
    if (start > this.runStart) this.list.push(this.src.subarray(this.runStart, start));
    this.runStart = end;
    return ++this.drops <= MAX_UNITS;
  }
  /** Ends the kept run at `end` (a point to insert at, or the end of the file) and returns the pieces so far. */
  cut(end: number): number {
    if (end > this.runStart) this.list.push(this.src.subarray(this.runStart, end));
    this.runStart = end;
    return this.list.length;
  }
}

export class Reader {
  readonly bytes: Uint8Array;
  readonly length: number;
  private readonly view: DataView;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.length = bytes.length;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  u8(o: number): number {
    return this.view.getUint8(o);
  }
  u16(o: number, le = false): number {
    return this.view.getUint16(o, le);
  }
  u32(o: number, le = false): number {
    return this.view.getUint32(o, le);
  }
  /** A 64-bit big-endian size; null above 2^53, which no file of ours can reach. */
  u64(o: number): number | null {
    const hi = this.view.getUint32(o);
    const lo = this.view.getUint32(o + 4);
    if (hi >= 0x200000) return null;
    return hi * 0x1_0000_0000 + lo;
  }
  /** An unsigned big-endian field of 0, 4 or 8 bytes (ISOBMFF `iloc`); null for other widths or too big. */
  uN(o: number, n: number): number | null {
    if (n === 0) return 0;
    if (n === 4) return this.u32(o);
    if (n === 8) return this.u64(o);
    return null;
  }
  /** Four bytes as a Latin-1 string, so `©xyz` is "\u00a9xyz" and never goes through a UTF-8 decode. */
  fourcc(o: number): string {
    return String.fromCharCode(this.u8(o), this.u8(o + 1), this.u8(o + 2), this.u8(o + 3));
  }
  /** True when `text` (Latin-1) is at `o`; false, not a throw, when it would run past the end. */
  startsWith(o: number, text: string): boolean {
    if (o < 0 || o + text.length > this.length) return false;
    for (let i = 0; i < text.length; i++) if (this.bytes[o + i] !== text.charCodeAt(i)) return false;
    return true;
  }
  /** The bytes [start, end) are all zero. */
  isZero(start: number, end: number): boolean {
    for (let i = start; i < end; i++) if (this.bytes[i] !== 0) return false;
    return true;
  }
}

/** Joins views into one new array: the cleaner's one output copy for formats that drop parts. */
export function assemble(pieces: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of pieces) total += p.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of pieces) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** One in-place change: write `bytes` at `at`, or zero `zero` bytes from `at`. */
export type Patch = { at: number; bytes: Uint8Array } | { at: number; zero: number };

/** Copies `src` once and applies the patches; formats whose offsets must stay valid change bytes only in place. */
export function applyPatches(src: Uint8Array, patches: readonly Patch[]): Uint8Array {
  const out = src.slice();
  for (const p of patches) {
    if ("zero" in p) out.fill(0, p.at, p.at + p.zero);
    else out.set(p.bytes, p.at);
  }
  return out;
}

/** The type `free`, shared by every box the ISOBMFF cleaner neutralizes (patches only read it). */
export const FREE: Uint8Array = Uint8Array.of(0x66, 0x72, 0x65, 0x65);

export function latin1(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
