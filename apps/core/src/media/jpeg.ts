// JPEG (decision 56): keeps APP0, APP2 ICC_PROFILE and APP14 Adobe; drops every other APPn (Exif, XMP, IPTC, MPF,
// maker blocks), COM and any bytes after the first EOI (the second image of an MPF or a motion photo carries its
// own Exif). When the first Exif had Orientation, a minimal APP1 with only that tag goes after APP0 (exif.ts).

import { type Cleaned, Pieces, Reader, assemble, latin1 } from "./bytes.ts";
import { ORIENTATION_TIFF_LENGTH, type Orientation, orientationTiff, readOrientation } from "./exif.ts";

const EXIF = "Exif\0\0";
const XMP = "http://ns.adobe.com/xap/1.0/\0";
const XMP_EXT = "http://ns.adobe.com/xmp/extension/\0";

export function cleanJpeg(b: Uint8Array): Cleaned | null {
  const r = new Reader(b);
  const len = b.length;
  if (len < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  const pieces = new Pieces(b);
  const removed: string[] = [];
  let insertAt = pieces.cut(2);
  let firstKept = true;
  let exifSeen = false;
  let orientation: Orientation | null = null;
  let sawScan = false;
  let pos = 2;
  for (;;) {
    if (pos >= len || b[pos] !== 0xff) return null;
    // Fill bytes (extra 0xFF) may precede a marker; they stay with the segment.
    let m = pos + 1;
    while (m < len && b[m] === 0xff) m++;
    if (m >= len) return null;
    const segStart = pos;
    const marker = r.u8(m);
    pos = m + 1;
    if (marker === 0xd9) {
      if (!sawScan) return null;
      pieces.cut(pos);
      if (pos < len) removed.push("trailer");
      break;
    }
    if (marker === 0xd8 || marker === 0x00) return null;
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (pos + 2 > len) return null;
    const segLen = r.u16(pos);
    const segEnd = pos + segLen;
    if (segLen < 2 || segEnd > len) return null;
    const body = pos + 2;
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      const drop = dropName(r, marker, body, segEnd);
      if (drop === null) {
        if (firstKept && marker === 0xe0) insertAt = pieces.cut(segEnd);
        firstKept = false;
      } else {
        if (drop === "exif" && !exifSeen) {
          exifSeen = true;
          orientation = readOrientation(r, body + EXIF.length, segEnd);
        }
        if (!pieces.drop(segStart, segEnd)) return null;
        if (!removed.includes(drop)) removed.push(drop);
      }
      pos = segEnd;
      continue;
    }
    firstKept = false;
    pos = segEnd;
    if (marker === 0xda) {
      // Entropy-coded data runs to the next marker that is not a stuffed 0x00, a restart marker or a fill byte.
      // Progressive files repeat this for every scan.
      sawScan = true;
      let p = segEnd;
      for (;;) {
        const ff = b.indexOf(0xff, p);
        if (ff < 0 || ff + 1 >= len) return null;
        const next = r.u8(ff + 1);
        if (next === 0x00 || (next >= 0xd0 && next <= 0xd7) || next === 0xff) {
          p = ff + 1;
          continue;
        }
        pos = ff;
        break;
      }
    }
  }
  if (removed.length === 0) return { bytes: b, removed };
  if (orientation !== null) pieces.list.splice(insertAt, 0, orientationApp1(orientation));
  return { bytes: assemble(pieces.list), removed };
}

/** Null keeps the segment; otherwise the name of what dropping it removes. */
function dropName(r: Reader, marker: number, body: number, end: number): string | null {
  const has = (text: string): boolean => body + text.length <= end && r.startsWith(body, text);
  switch (marker) {
    case 0xe0:
      return null;
    case 0xe1:
      return has(EXIF) ? "exif" : has(XMP) || has(XMP_EXT) ? "xmp" : "app1";
    case 0xe2:
      return has("ICC_PROFILE\0") ? null : has("MPF\0") ? "mpf" : "app2";
    case 0xed:
      return "iptc";
    case 0xee:
      return has("Adobe") ? null : "app14";
    case 0xfe:
      return "comment";
    default:
      return `app${marker - 0xe0}`;
  }
}

/** The canonical minimal Exif APP1: "Exif\0\0" and the minimal TIFF of exif.ts. */
export function orientationApp1(o: Orientation): Uint8Array {
  const out = new Uint8Array(4 + EXIF.length + ORIENTATION_TIFF_LENGTH);
  const v = new DataView(out.buffer);
  v.setUint16(0, 0xffe1);
  v.setUint16(2, out.length - 2);
  out.set(latin1(EXIF), 4);
  out.set(orientationTiff(o), 4 + EXIF.length);
  return out;
}
