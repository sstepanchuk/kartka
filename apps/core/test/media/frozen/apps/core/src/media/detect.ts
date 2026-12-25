// FROZEN: apps/core/src/media/detect.ts at a4a613657310b349c87f5e092f15426ef61f4d39, copied by git show (imports rewritten only). Do not edit.
// Format detection by magic bytes (MODULES 11.3). It reads the first 64 bytes, so `needsCleaning` on a stream's
// head and `cleanMedia` on the whole body agree. The one exception is an `ftyp` box's list of compatible brands,
// which may run past byte 64 (an `avif` brand there must not turn an AVIF into a refused HEIF); `needsCleaning`
// therefore buffers every `ftyp` file except one whose major brand, at bytes 8-11, is audio. Weak magics (BMP's
// "BM", ICO's four bytes) also need sane header fields, so a text file that starts with "BM" is not an image.

import type { MediaFormat } from "../../../../../../../src/media/index.ts";
import { Reader } from "./bytes.ts";
import { BMP_DIB_SIZES } from "./still.ts";

/**
 * A media format; "audio" for an ISOBMFF file whose major brand is audio (M4A, M4B, M4P); "isobmff" for an `ftyp`
 * with no brand we know; null for anything else.
 */
export type Sniffed = MediaFormat | "audio" | "isobmff" | null;

export const HEAD_BYTES = 64;
/** Brands of an `ftyp` box that count; real files list fewer than ten. */
const BRANDS_MAX = 64;

const AVIF = new Set(["avif", "avis"]);
const HEIF = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs"]);
const MIF = new Set(["mif1", "msf1"]);
const M4V = new Set(["M4V ", "M4VH", "M4VP"]);
const MP4 = new Set([
  ...["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9"],
  ...["mp41", "mp42", "avc1", "dash"],
]);
const AUDIO = new Set(["M4A ", "M4B ", "M4P "]);
/** First boxes of an old QuickTime file that has no `ftyp`. */
const QT_FIRST = new Set(["moov", "mdat", "wide", "pnot"]);

const JXL_BOX = [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a];
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function sniff(bytes: Uint8Array): Sniffed {
  const b = bytes.subarray(0, HEAD_BYTES);
  const r = new Reader(b);
  const at = (i: number): number => b[i] ?? -1;
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "jpeg";
  if (PNG.every((v, i) => at(i) === v)) return "png";
  if (r.startsWith(0, "GIF87a") || r.startsWith(0, "GIF89a")) return "gif";
  if (r.startsWith(0, "RIFF") && r.startsWith(8, "WEBP")) return "webp";
  if (["II*\0", "MM\0*", "II+\0", "MM\0+"].some((m) => r.startsWith(0, m))) return "tiff";
  if ((at(0) === 0xff && at(1) === 0x0a) || JXL_BOX.every((v, i) => at(i) === v)) return "jxl";
  if (at(0) === 0x1a && at(1) === 0x45 && at(2) === 0xdf && at(3) === 0xa3) return "webm";
  // A first box of at most 25 MB (or with a 64-bit size) starts with byte 0 or 1; text never does.
  if (at(0) <= 1 && at(0) >= 0 && b.length >= 8) {
    const type = r.fourcc(4);
    if (type === "ftyp") return ftypFormat(new Reader(bytes));
    if (QT_FIRST.has(type)) return "mov";
  }
  if (b.length >= 22 && r.u16(0, true) === 0 && (r.u16(2, true) === 1 || r.u16(2, true) === 2)) {
    if (r.u16(4, true) > 0 && at(9) === 0) return "ico";
  }
  if (b.length >= 18 && r.startsWith(0, "BM") && r.u32(6, true) === 0 && BMP_DIB_SIZES.has(r.u32(14, true))) {
    return "bmp";
  }
  return null;
}

/** Brands decide (MODULES 11.3): the major brand when it is decisive, else the compatible brands. */
function ftypFormat(r: Reader): Sniffed {
  if (r.length < 12) return "isobmff";
  const major = r.fourcc(8);
  const decided = brandFormat(major);
  if (decided !== null) return decided;
  // Scanned in place, at most BRANDS_MAX: an `ftyp` box may be as large as the file, and a list of its brands
  // would cost far more memory than the file.
  const end = Math.min(r.u32(0), r.length, 16 + 4 * BRANDS_MAX);
  let avif = false;
  let heif = false;
  let other: Sniffed = null;
  const check = (x: string): void => {
    if (AVIF.has(x)) avif = true;
    else if (HEIF.has(x) || MIF.has(x)) heif = true;
    else if (other === null) {
      // Audio counts only as the major brand: a compatible M4A brand in the first 64 bytes must not let
      // `needsCleaning` stream a file whose later brands make it an image or a video.
      const f = brandFormat(x);
      if (f !== null && f !== "audio") other = f;
    }
  };
  check(major);
  for (let o = 16; o + 4 <= end; o += 4) check(r.fourcc(o));
  return avif ? "avif" : heif ? "heif" : (other ?? "isobmff");
}

function brandFormat(brand: string): Sniffed {
  if (AVIF.has(brand)) return "avif";
  if (HEIF.has(brand)) return "heif";
  if (brand === "qt  ") return "mov";
  if (brand.startsWith("3gp") || brand.startsWith("3g2")) return "3gp";
  if (M4V.has(brand)) return "m4v";
  if (MP4.has(brand)) return "mp4";
  if (AUDIO.has(brand)) return "audio";
  return null;
}
