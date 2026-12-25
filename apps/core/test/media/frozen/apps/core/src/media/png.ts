// FROZEN: apps/core/src/media/png.ts at a4a613657310b349c87f5e092f15426ef61f4d39, copied by git show (imports rewritten only). Do not edit.
// PNG (decision 56): an allowlist. Keeps the critical chunks (IHDR, PLTE, IDAT, IEND) and the ancillary chunks that
// only describe pixels, colour or animation (iCCP and the APNG chunks among them); drops every other ancillary
// chunk, so the text chunks, tIME, caBX (C2PA) and legacy ones such as ImageMagick's exIf and zxIf never pass. An
// unknown critical chunk (upper-case first letter) is refused: a decoder could not skip it either. Bytes after IEND
// are dropped. Chunk CRCs are not checked: a kept chunk is copied whole, so its CRC stays what it was.
// eXIf keeps the orientation (Q83): when the first eXIf comes before IDAT (PNG 3rd edition puts it there) and its
// IFD0 has a valid Orientation, it becomes an eXIf with only the minimal TIFF of exif.ts and a new CRC. Any other
// eXIf goes whole.

import { type Cleaned, Pieces, Reader, assemble, latin1, sameBytes } from "./bytes.ts";
import { orientationTiff, readOrientation } from "./exif.ts";

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const CRITICAL = new Set(["IHDR", "PLTE", "IDAT", "IEND"]);
const KEEP = new Set([
  ...["tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCV", "cLLI"],
  ...["bKGD", "hIST", "pHYs", "sPLT", "acTL", "fcTL", "fdAT"],
]);
/** Names for the report; any other dropped chunk is "metadata". */
const NAMES: Readonly<Record<string, string>> = {
  eXIf: "exif",
  exIf: "exif",
  zxIf: "exif",
  tEXt: "text",
  zTXt: "text",
  iTXt: "text",
  tIME: "time",
  caBX: "c2pa",
};

export function cleanPng(b: Uint8Array): Cleaned | null {
  const r = new Reader(b);
  const len = b.length;
  if (len < 8 || PNG_SIGNATURE.some((v, i) => b[i] !== v)) return null;
  const pieces = new Pieces(b);
  const removed: string[] = [];
  let pos = 8;
  let first = true;
  let exifSeen = false;
  let sawIdat = false;
  for (;;) {
    if (pos + 12 > len) return null;
    const dataLen = r.u32(pos);
    if (dataLen > 0x7fffffff || !isChunkType(b, pos + 4)) return null;
    const end = pos + 12 + dataLen;
    if (end > len) return null;
    const type = r.fourcc(pos + 4);
    if (first && type !== "IHDR") return null;
    first = false;
    // Bit 5 of the first byte: lower case is ancillary.
    const ancillary = ((b[pos + 4] ?? 0) & 0x20) !== 0;
    if (!ancillary && !CRITICAL.has(type)) return null;
    if (ancillary && !KEEP.has(type)) {
      const exif = type === "eXIf" && !exifSeen && !sawIdat ? orientationChunk(r, pos + 8, end - 4) : null;
      if (type === "eXIf") exifSeen = true;
      // An eXIf that is the canonical chunk already (a file cleaned before) stays as it is.
      if (exif === null || !sameBytes(b.subarray(pos, end), exif)) {
        if (!pieces.drop(pos, end)) return null;
        if (exif !== null) pieces.list.push(exif);
        const name = Object.hasOwn(NAMES, type) ? (NAMES[type] as string) : "metadata";
        if (!removed.includes(name)) removed.push(name);
      }
    }
    if (type === "IDAT") sawIdat = true;
    pos = end;
    if (type === "IEND") break;
  }
  if (pos < len) removed.push("trailer");
  if (removed.length === 0) return { bytes: b, removed };
  pieces.cut(pos);
  return { bytes: assemble(pieces.list), removed };
}

function isChunkType(b: Uint8Array, at: number): boolean {
  for (let i = at; i < at + 4; i++) {
    const c = b[i] ?? 0;
    if (!((c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a))) return false;
  }
  return true;
}

/** The canonical eXIf chunk for the Orientation in the TIFF at [data, end); null when there is none. */
function orientationChunk(r: Reader, data: number, end: number): Uint8Array | null {
  const o = readOrientation(r, data, end);
  if (o === null) return null;
  const tiff = orientationTiff(o);
  const out = new Uint8Array(12 + tiff.length);
  const v = new DataView(out.buffer);
  v.setUint32(0, tiff.length);
  out.set(latin1("eXIf"), 4);
  out.set(tiff, 8);
  v.setUint32(8 + tiff.length, crc32(out.subarray(4, 8 + tiff.length)));
  return out;
}

/** CRC-32 (ISO 3309, as in zlib) of a chunk's type and data, bit by bit: it only runs over the 30 bytes written. */
function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}
