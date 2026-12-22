// GIF (decision 56): an allowlist. Keeps graphic control and plain text extensions and three application
// extensions: NETSCAPE2.0 and ANIMEXTS1.0 (looping) and ICCRGBG1012 (the colour profile). Drops comments, every
// other application extension (XMP, ImageMagick's 8BIM and IPTC profiles) and unknown extensions. Bytes after
// the trailer are dropped.

import { type Cleaned, Pieces, Reader, assemble } from "./bytes.ts";

/** Application identifier (8 bytes) and authentication code (3 bytes) of the kept application extensions. */
const KEEP_APPS = ["NETSCAPE2.0", "ANIMEXTS1.0", "ICCRGBG1012"];
const XMP_APP = "XMP DataXMP";
/** Graphic control and plain text. */
const KEEP_LABELS = new Set([0xf9, 0x01]);

export function cleanGif(b: Uint8Array): Cleaned | null {
  const r = new Reader(b);
  const len = b.length;
  if (len < 13 || !(r.startsWith(0, "GIF87a") || r.startsWith(0, "GIF89a"))) return null;
  const screenFlags = r.u8(10);
  let pos = 13 + (screenFlags & 0x80 ? 3 << ((screenFlags & 7) + 1) : 0);
  const pieces = new Pieces(b);
  const removed: string[] = [];
  let image = false;
  for (;;) {
    if (pos >= len) return null;
    const start = pos;
    const intro = r.u8(pos);
    if (intro === 0x3b) {
      pos += 1;
      break;
    }
    let drop: string | null = null;
    if (intro === 0x21) {
      if (pos + 2 > len) return null;
      const label = r.u8(pos + 1);
      if (label === 0xfe) drop = "comment";
      else if (label === 0xff) drop = appName(r, pos);
      else if (!KEEP_LABELS.has(label)) drop = "extension";
      pos = skipSubBlocks(r, pos + 2);
    } else if (intro === 0x2c) {
      if (pos + 10 > len) return null;
      const flags = r.u8(pos + 9);
      pos += 10 + (flags & 0x80 ? 3 << ((flags & 7) + 1) : 0);
      // LZW minimum code size, then the image data sub-blocks.
      pos = skipSubBlocks(r, pos + 1);
      image = true;
    } else {
      return null;
    }
    if (pos < 0) return null;
    if (drop !== null) {
      if (!pieces.drop(start, pos)) return null;
      if (!removed.includes(drop)) removed.push(drop);
    }
  }
  if (!image) return null;
  if (pos < len) removed.push("trailer");
  if (removed.length === 0) return { bytes: b, removed };
  pieces.cut(pos);
  return { bytes: assemble(pieces.list), removed };
}

/** Null keeps the application extension at `pos`; otherwise the name of what dropping it removes. */
function appName(r: Reader, pos: number): string | null {
  if ((r.bytes[pos + 2] ?? -1) !== 11) return "app";
  if (KEEP_APPS.some((id) => r.startsWith(pos + 3, id))) return null;
  return r.startsWith(pos + 3, XMP_APP) ? "xmp" : "app";
}

/** The offset after a sub-block chain that starts at `pos`, or -1 when it runs past the end. */
function skipSubBlocks(r: Reader, pos: number): number {
  for (;;) {
    if (pos >= r.length) return -1;
    const n = r.u8(pos);
    pos += 1 + n;
    if (n === 0) return pos;
  }
}
