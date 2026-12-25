// FROZEN: apps/core/src/media/still.ts at a4a613657310b349c87f5e092f15426ef61f4d39, copied by git show (imports rewritten only). Do not edit.
// BMP and ICO carry no location or camera fields of their own, so the cleaner only checks that the structure is
// what the magic says. An icon's embedded PNG images go through the PNG cleaner, and the icon is rebuilt when one
// of them changed.

import { type Cleaned, Reader, assemble } from "./bytes.ts";
import { PNG_SIGNATURE, cleanPng } from "./png.ts";

/** DIB header sizes of the BMP versions in use (core, OS/2, info, v2-v5). */
export const BMP_DIB_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);

export function checkBmp(b: Uint8Array): Cleaned | null {
  const r = new Reader(b);
  if (b.length < 26 || !r.startsWith(0, "BM")) return null;
  const fileSize = r.u32(2, true);
  const pixels = r.u32(10, true);
  const dib = r.u32(14, true);
  if (!BMP_DIB_SIZES.has(dib) || 14 + dib > b.length) return null;
  if (fileSize > b.length || pixels < 14 + dib || pixels > b.length) return null;
  return { bytes: b, removed: [] };
}

type IconImage = { offset: number; size: number; bytes: Uint8Array };

export function cleanIco(b: Uint8Array): Cleaned | null {
  const r = new Reader(b);
  if (b.length < 6 || r.u16(0, true) !== 0) return null;
  const kind = r.u16(2, true);
  const count = r.u16(4, true);
  const dirEnd = 6 + 16 * count;
  if ((kind !== 1 && kind !== 2) || count === 0 || dirEnd > b.length) return null;
  const images: IconImage[] = [];
  const removed: string[] = [];
  // Each distinct image is cleaned once: entries that share bytes share the result, so 20 entries that point at
  // one 25 MB PNG cost one copy, not 20.
  const byRange = new Map<string, IconImage>();
  for (let i = 0; i < count; i++) {
    const e = 6 + 16 * i;
    const size = r.u32(e + 8, true);
    const offset = r.u32(e + 12, true);
    if (size === 0 || offset < dirEnd || offset + size > b.length) return null;
    const key = `${offset}:${size}`;
    let img = byRange.get(key);
    if (img === undefined) {
      img = { offset, size, bytes: b.subarray(offset, offset + size) };
      byRange.set(key, img);
    }
    images.push(img);
  }
  // Distinct images must not overlap: then their sizes add up to at most the file, which bounds the cleaning.
  const distinct = [...byRange.values()].sort((x, y) => x.offset - y.offset);
  for (let i = 1; i < distinct.length; i++) {
    const prev = distinct[i - 1] as IconImage;
    if ((distinct[i] as IconImage).offset < prev.offset + prev.size) return null;
  }
  for (const img of distinct) {
    if (!PNG_SIGNATURE.every((v, j) => img.bytes[j] === v)) continue;
    const png = cleanPng(img.bytes);
    if (png === null) return null;
    for (const name of png.removed) if (!removed.includes(name)) removed.push(name);
    img.bytes = png.bytes;
  }
  if (removed.length === 0) return { bytes: b, removed };
  // Rebuild: the directory as it was, each image once in directory order, with new sizes and offsets.
  const dir = b.slice(0, dirEnd);
  const view = new DataView(dir.buffer);
  const placed = new Map<string, number>();
  const pieces: Uint8Array[] = [dir];
  let at = dirEnd;
  images.forEach((img, i) => {
    const key = `${img.offset}:${img.size}`;
    let offset = placed.get(key);
    if (offset === undefined) {
      offset = at;
      placed.set(key, at);
      pieces.push(img.bytes);
      at += img.bytes.length;
    }
    view.setUint32(6 + 16 * i + 8, img.bytes.length, true);
    view.setUint32(6 + 16 * i + 12, offset, true);
  });
  return { bytes: assemble(pieces), removed };
}
