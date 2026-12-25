// FROZEN: apps/core/src/media/exif.ts at a4a613657310b349c87f5e092f15426ef61f4d39, copied by git show (imports rewritten only). Do not edit.
// The one piece of Exif every format keeps (decision 56, Q83): the orientation. `readOrientation` is the only Exif
// parser; `orientationTiff` writes the canonical minimal TIFF that JPEG (in APP1), PNG (in eXIf) and WebP (in EXIF)
// carry in place of the original. A file cleaned before has exactly these bytes, so cleaning it again changes
// nothing.

import type { Reader } from "./bytes.ts";

export type Orientation = { le: boolean; value: number };

/** Bytes of the minimal TIFF: header, IFD0 with one entry, no next IFD. */
export const ORIENTATION_TIFF_LENGTH = 26;

/** Orientation (tag 0x0112, one SHORT, 1-8) from IFD0 of the TIFF structure in [tiff, end); null if none parses. */
export function readOrientation(r: Reader, tiff: number, end: number): Orientation | null {
  if (tiff + 8 > end) return null;
  const le = r.startsWith(tiff, "II*\0") ? true : r.startsWith(tiff, "MM\0*") ? false : null;
  if (le === null) return null;
  const ifd = r.u32(tiff + 4, le);
  const p = tiff + ifd;
  if (ifd < 8 || p + 2 > end) return null;
  const n = r.u16(p, le);
  if (p + 2 + n * 12 > end) return null;
  for (let i = 0; i < n; i++) {
    const e = p + 2 + i * 12;
    if (r.u16(e, le) !== 0x0112) continue;
    if (r.u16(e + 2, le) !== 3 || r.u32(e + 4, le) !== 1) return null;
    const value = r.u16(e + 8, le);
    return value >= 1 && value <= 8 ? { le, value } : null;
  }
  return null;
}

/** The canonical minimal TIFF: the original byte order, IFD0 at 8 with Orientation only, no next IFD. */
export function orientationTiff({ le, value }: Orientation): Uint8Array {
  const out = new Uint8Array(ORIENTATION_TIFF_LENGTH);
  const v = new DataView(out.buffer);
  out.set(le ? [0x49, 0x49, 0x2a, 0x00] : [0x4d, 0x4d, 0x00, 0x2a], 0);
  v.setUint32(4, 8, le);
  v.setUint16(8, 1, le);
  v.setUint16(10, 0x0112, le);
  v.setUint16(12, 3, le);
  v.setUint32(14, 1, le);
  v.setUint16(18, value, le);
  return out;
}
