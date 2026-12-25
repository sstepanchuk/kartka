// FROZEN: apps/core/src/images/sniff.ts at a4a613657310b349c87f5e092f15426ef61f4d39, copied by git show (imports rewritten only). Do not edit.
// Raster image formats the proxy serves, told by their first bytes only (ARCHITECTURE 9.9 step 5). Never SVG, and
// never what the site's Content-Type claims: a site could label HTML or script as an image.

/** How many first bytes `sniffRaster` needs to decide every format (AVIF's ftyp brands come later than the rest). */
export const SNIFF_BYTES = 64;

const ascii = (b: Uint8Array, at: number, text: string): boolean => {
  if (b.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
};

// DIB header sizes of the BMP variants browsers show (core, v1-v5, and the OS/2 forms).
const BMP_DIB_SIZES = new Set([12, 16, 40, 52, 56, 64, 108, 124]);
const AVIF_BRANDS = new Set(["avif", "avis"]);

/** The MIME type of the image these bytes start, or null. */
export function sniffRaster(head: Uint8Array): string | null {
  const b = head;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (ascii(b, 0, "\x89PNG\r\n\x1a\n")) return "image/png";
  if (ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a")) return "image/gif";
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) return "image/webp";
  if (ascii(b, 4, "ftyp")) return avif(b) ? "image/avif" : null;
  if (ascii(b, 0, "BM") && b.length >= 18) {
    // "BM" alone is two letters of text; the DIB header size makes it a bitmap.
    const dib = b[14]! | (b[15]! << 8) | (b[16]! << 16) | (b[17]! << 24);
    return BMP_DIB_SIZES.has(dib) ? "image/bmp" : null;
  }
  // ICONDIR: reserved 0, type 1 (icon, not cursor), at least one entry whose reserved byte is 0.
  if (b.length >= 14 && b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 && (b[4]! | b[5]!) !== 0 && b[9] === 0) {
    return "image/x-icon";
  }
  return null;
}

// The ftyp box: size, "ftyp", major brand, minor version, compatible brands. AVIF names avif or avis; HEIC and
// other HEIF stills (heic, mif1 alone) are refused: Chrome cannot show them.
function avif(b: Uint8Array): boolean {
  const size = ((b[0]! << 24) | (b[1]! << 16) | (b[2]! << 8) | b[3]!) >>> 0;
  if (size < 16) return false;
  const end = Math.min(size, b.length);
  const brand = (at: number): string => String.fromCharCode(b[at]!, b[at + 1]!, b[at + 2]!, b[at + 3]!);
  if (end >= 12 && AVIF_BRANDS.has(brand(8))) return true;
  for (let at = 16; at + 4 <= end; at += 4) if (AVIF_BRANDS.has(brand(at))) return true;
  return false;
}
