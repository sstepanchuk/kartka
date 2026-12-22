// WebP (decision 56): an allowlist. Keeps VP8, VP8L, VP8X, ALPH, ANIM, ANMF and ICCP; drops every other chunk (XMP,
// C2PA and anything unknown), clears the VP8X XMP flag, and writes the new RIFF size. Bytes after the RIFF end are
// dropped. EXIF keeps the orientation (Q83): when the file has VP8X and the first EXIF chunk's IFD0 has a valid
// Orientation, that chunk becomes an EXIF with only the minimal TIFF of exif.ts, in the same place, and the EXIF
// flag is set. Any other EXIF goes whole, and with none kept the EXIF flag is cleared.

import { type Cleaned, Pieces, Reader, assemble, latin1, sameBytes } from "./bytes.ts";
import { orientationTiff, readOrientation } from "./exif.ts";

const KEEP = new Set(["VP8 ", "VP8L", "VP8X", "ALPH", "ANIM", "ANMF", "ICCP"]);
/** Names for the report; any other dropped chunk is "metadata". */
const NAMES: Readonly<Record<string, string>> = { EXIF: "exif", "XMP ": "xmp", C2PA: "c2pa" };
const IMAGE_CHUNKS = new Set(["VP8 ", "VP8L", "ANIM"]);
/** VP8X flag bits: EXIF metadata and XMP metadata. */
const FLAG_EXIF = 0x08;
const FLAG_XMP = 0x04;
/** Some writers put JPEG's APP1 prefix before the TIFF in an EXIF chunk. */
const EXIF_PREFIX = "Exif\0\0";

export function cleanWebp(b: Uint8Array): Cleaned | null {
  const r = new Reader(b);
  const len = b.length;
  if (len < 20 || !r.startsWith(0, "RIFF") || !r.startsWith(8, "WEBP")) return null;
  const riffEnd = 8 + r.u32(4, true);
  if (riffEnd < 12 || riffEnd > len) return null;
  const removed: string[] = [];
  const pieces = new Pieces(b, 12);
  let flagsAt = -1;
  let image = false;
  // A last kept chunk whose writer left out the pad byte gets it back, so the output stays even.
  let pad = false;
  let exifSeen = false;
  let exifKept = false;
  let pos = 12;
  while (pos < riffEnd) {
    if (pos + 8 > riffEnd) return null;
    const type = r.fourcc(pos);
    const size = r.u32(pos + 4, true);
    const dataEnd = pos + 8 + size;
    if (dataEnd > riffEnd) return null;
    // Chunks are padded to even length; a writer that left out the last pad byte is accepted.
    const end = Math.min(dataEnd + (size & 1), riffEnd);
    if (type === "VP8X") {
      if (pos !== 12 || size < 10) return null;
      flagsAt = pos + 8;
    }
    if (IMAGE_CHUNKS.has(type)) image = true;
    if (KEEP.has(type)) {
      pad = ((end - pos) & 1) === 1;
    } else {
      const exif = type === "EXIF" && !exifSeen && flagsAt >= 0 ? orientationChunk(r, pos + 8, dataEnd) : null;
      if (type === "EXIF") exifSeen = true;
      if (exif !== null) exifKept = true;
      // An EXIF that is the canonical chunk already (a file cleaned before) stays as it is. Either way the last
      // chunk is even.
      if (exif === null || !sameBytes(b.subarray(pos, end), exif)) {
        if (!pieces.drop(pos, end)) return null;
        if (exif !== null) pieces.list.push(exif);
        const name = Object.hasOwn(NAMES, type) ? (NAMES[type] as string) : "metadata";
        if (!removed.includes(name)) removed.push(name);
      }
      pad = false;
    }
    pos = end;
  }
  if (!image) return null;
  const flags = flagsAt < 0 ? 0 : r.u8(flagsAt);
  const newFlags = (flags & ~(FLAG_EXIF | FLAG_XMP)) | (exifKept ? FLAG_EXIF : 0);
  const flagsChanged = newFlags !== flags;
  if (riffEnd < len) removed.push("trailer");
  if (removed.length === 0 && !flagsChanged) return { bytes: b, removed };
  if (flagsChanged && removed.length === 0) removed.push("flags");
  pieces.cut(riffEnd);
  if (pad) pieces.list.push(new Uint8Array(1));
  let body = 4;
  for (const p of pieces.list) body += p.length;
  const header = new Uint8Array(12);
  header.set(latin1("RIFF"), 0);
  new DataView(header.buffer).setUint32(4, body, true);
  header.set(latin1("WEBP"), 8);
  const out = assemble([header, ...pieces.list]);
  if (flagsAt >= 0) out[20] = newFlags;
  return { bytes: out, removed };
}

/** The canonical EXIF chunk for the Orientation in the TIFF at [data, end); null when there is none. */
function orientationChunk(r: Reader, data: number, end: number): Uint8Array | null {
  const tiffAt = r.startsWith(data, EXIF_PREFIX) ? data + EXIF_PREFIX.length : data;
  const o = readOrientation(r, tiffAt, end);
  if (o === null) return null;
  // The minimal TIFF is 26 bytes, so the chunk needs no pad byte.
  const tiff = orientationTiff(o);
  const out = new Uint8Array(8 + tiff.length);
  out.set(latin1("EXIF"), 0);
  new DataView(out.buffer).setUint32(4, tiff.length, true);
  out.set(tiff, 8);
  return out;
}
