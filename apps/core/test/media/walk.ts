// Independent structure checks for cleaned files: each walker throws when the file is not well formed, and returns
// what it saw, so a test can assert both "still valid" and "what is left".

import { crc32 } from "./fixtures.ts";

const u16 = (b: Uint8Array, o: number): number => ((b[o] ?? 0) << 8) | (b[o + 1] ?? 0);
const u32 = (b: Uint8Array, o: number): number => (u16(b, o) * 65536 + u16(b, o + 2)) >>> 0;
const u32le = (b: Uint8Array, o: number): number =>
  ((b[o] ?? 0) | ((b[o + 1] ?? 0) << 8) | ((b[o + 2] ?? 0) << 16) | ((b[o + 3] ?? 0) << 24)) >>> 0;
const str = (b: Uint8Array, o: number, n: number): string => String.fromCharCode(...b.subarray(o, o + n));

function fail(why: string): never {
  throw new Error(`not well formed: ${why}`);
}

/** JPEG markers in order (as two hex digits), with each APPn's first bytes; EOI must be the last two bytes. */
export function jpegSegments(b: Uint8Array): string[] {
  if (b[0] !== 0xff || b[1] !== 0xd8) fail("no SOI");
  const out = ["d8"];
  let p = 2;
  for (;;) {
    if (b[p] !== 0xff) fail(`no marker at ${p}`);
    const m = b[p + 1] ?? fail("cut");
    if (m === 0xd9) {
      out.push("d9");
      if (p + 2 !== b.length) fail("bytes after EOI");
      return out;
    }
    const len = u16(b, p + 2);
    if (len < 2 || p + 2 + len > b.length) fail(`segment ${m.toString(16)} out of bounds`);
    const tag = m >= 0xe0 && m <= 0xef ? `:${str(b, p + 4, 4)}` : "";
    out.push(m.toString(16) + tag);
    p += 2 + len;
    if (m === 0xda) {
      for (;;) {
        if (p + 1 >= b.length) fail("scan runs off the end");
        const n = b[p + 1] ?? 0;
        if (b[p] === 0xff && n !== 0 && n !== 0xff && !(n >= 0xd0 && n <= 0xd7)) break;
        p++;
      }
    }
  }
}

/** PNG chunk types in order; every CRC must match and IEND must end the file. */
export function pngChunks(b: Uint8Array): string[] {
  const out: string[] = [];
  let p = 8;
  while (p < b.length) {
    const len = u32(b, p);
    const type = str(b, p + 4, 4);
    if (p + 12 + len > b.length) fail(`${type} out of bounds`);
    if (crc32(b.subarray(p + 4, p + 8 + len)) !== u32(b, p + 8 + len)) fail(`${type} CRC`);
    out.push(type);
    p += 12 + len;
    if (type === "IEND" && p !== b.length) fail("bytes after IEND");
  }
  if (out.at(-1) !== "IEND") fail("no IEND");
  return out;
}

/** WebP chunks and the VP8X flags; the RIFF size must be the file length minus 8 and chunks padded to even. */
export function webpChunks(b: Uint8Array): { types: string[]; flags: number | null } {
  if (str(b, 0, 4) !== "RIFF" || str(b, 8, 4) !== "WEBP") fail("no RIFF WEBP");
  if (u32le(b, 4) !== b.length - 8) fail(`RIFF size ${u32le(b, 4)} for ${b.length} bytes`);
  const types: string[] = [];
  let flags: number | null = null;
  let p = 12;
  while (p < b.length) {
    const type = str(b, p, 4);
    const size = u32le(b, p + 4);
    if (type === "VP8X") flags = b[p + 8] ?? null;
    types.push(type);
    p += 8 + size + (size & 1);
  }
  if (p !== b.length) fail("chunks do not end at the RIFF end");
  return { types, flags };
}

/** GIF blocks in order: "ext:<label hex>[:<app id>]", "image", "trailer" (last byte). */
export function gifBlocks(b: Uint8Array): string[] {
  const flags = b[10] ?? 0;
  let p = 13 + (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
  const out: string[] = [];
  const subBlocks = (q: number): number => {
    while ((b[q] ?? fail("cut")) !== 0) q += 1 + (b[q] ?? 0);
    return q + 1;
  };
  for (;;) {
    const intro = b[p] ?? fail("cut");
    if (intro === 0x3b) {
      out.push("trailer");
      if (p + 1 !== b.length) fail("bytes after trailer");
      return out;
    }
    if (intro === 0x21) {
      const label = b[p + 1] ?? 0;
      out.push(`ext:${label.toString(16)}${label === 0xff ? `:${str(b, p + 3, 11)}` : ""}`);
      p = subBlocks(p + 2);
    } else if (intro === 0x2c) {
      const f = b[p + 9] ?? 0;
      p = subBlocks(p + 10 + (f & 0x80 ? 3 << ((f & 7) + 1) : 0) + 1);
      out.push("image");
    } else {
      fail(`block ${intro}`);
    }
  }
}

/** Top-level ISOBMFF boxes; sizes must tile the file exactly. */
export function topBoxes(b: Uint8Array): string[] {
  const out: string[] = [];
  let p = 0;
  while (p < b.length) {
    let size = u32(b, p);
    if (size === 1) size = u32(b, p + 8) * 2 ** 32 + u32(b, p + 12);
    else if (size === 0) size = b.length - p;
    if (size < 8 || p + size > b.length) fail("box out of bounds");
    out.push(str(b, p + 4, 4));
    p += size;
  }
  return out;
}
