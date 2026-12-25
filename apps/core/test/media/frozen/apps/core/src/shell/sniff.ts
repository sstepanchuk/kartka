// FROZEN: apps/core/src/shell/sniff.ts at a4a613657310b349c87f5e092f15426ef61f4d39, copied by git show (imports rewritten only). Do not edit.
// Server-side type decision for people's uploads (decision 28, ARCHITECTURE 10.1). Only image, audio and video
// formats proven by their magic bytes keep a type; everything else, SVG and HTML included, is served as
// application/octet-stream (u.kartka adds `Content-Disposition: attachment` for it). The file name's extension may
// only pick between members of one container family; it never makes a type on its own.

export const OCTET_STREAM = "application/octet-stream";

/** Bytes `sniffType` looks at; the caller may pass just this prefix. */
export const SNIFF_BYTES = 64;

function ascii(b: Uint8Array, at: number, text: string): boolean {
  if (b.length < at + text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

function startsWith(b: Uint8Array, bytes: readonly number[]): boolean {
  if (b.length < bytes.length) return false;
  for (let i = 0; i < bytes.length; i++) if (b[i] !== bytes[i]) return false;
  return true;
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

// ISO BMFF (`....ftyp<major>...<compatible brands>`): AVIF, HEIF, MP4, M4A, QuickTime.
function sniffFtyp(b: Uint8Array, ext: string): string {
  const brand = String.fromCharCode(b[8] ?? 0, b[9] ?? 0, b[10] ?? 0, b[11] ?? 0);
  const boxSize = ((b[0] ?? 0) << 24) | ((b[1] ?? 0) << 16) | ((b[2] ?? 0) << 8) | (b[3] ?? 0);
  const brands: string[] = [brand];
  for (let at = 16; at + 4 <= Math.min(boxSize, b.length); at += 4) {
    brands.push(String.fromCharCode(b[at] ?? 0, b[at + 1] ?? 0, b[at + 2] ?? 0, b[at + 3] ?? 0));
  }
  if (brand === "avif" || brand === "avis") return "image/avif";
  if (brand === "mif1" || brand === "msf1") return brands.includes("avif") ? "image/avif" : "image/heic";
  if (brand === "heic" || brand === "heix" || brand === "heim" || brand === "heis" || brand === "hevc") {
    return "image/heic";
  }
  if (brand === "M4A " || brand === "M4B ") return "audio/mp4";
  if (brand === "qt  ") return "video/quicktime";
  if (brand.startsWith("3gp")) return "video/3gpp";
  // Generic MP4 brands (isom, mp41, mp42, avc1, dash, M4V ...) hold either; the name decides only here.
  return ext === "m4a" ? "audio/mp4" : "video/mp4";
}

/**
 * The served type of an upload, from its first bytes (at least `SNIFF_BYTES` when the file is that long) and
 * its cleaned name.
 */
export function sniffType(head: Uint8Array, name: string): string {
  const ext = extensionOf(name);
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(head, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (ascii(head, 0, "GIF87a") || ascii(head, 0, "GIF89a")) return "image/gif";
  if (ascii(head, 0, "RIFF") && ascii(head, 8, "WEBP")) return "image/webp";
  if (ascii(head, 0, "RIFF") && ascii(head, 8, "WAVE")) return "audio/wav";
  if (ascii(head, 4, "ftyp") && head.length >= 12) return sniffFtyp(head, ext);
  if (startsWith(head, [0x00, 0x00, 0x01, 0x00]) && head.length >= 6) return "image/x-icon";
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3])) return ext === "weba" ? "audio/webm" : "video/webm";
  if (ascii(head, 0, "OggS")) return ext === "ogv" ? "video/ogg" : "audio/ogg";
  if (ascii(head, 0, "fLaC")) return "audio/flac";
  if (ascii(head, 0, "ID3")) return "audio/mpeg";
  const b0 = head[0] ?? 0;
  const b1 = head[1] ?? 0;
  if (b0 === 0xff && (b1 & 0xe0) === 0xe0 && head.length >= 4) {
    // Frame sync: layer bits 00 is AAC (ADTS), anything else is MPEG audio.
    return (b1 & 0x06) === 0 ? "audio/aac" : "audio/mpeg";
  }
  return OCTET_STREAM;
}
