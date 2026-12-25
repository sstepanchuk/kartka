// What a file is, by its first bytes, for the three places that ask:
// - the media cleaner (`sniff`, media/index.ts; ARCHITECTURE 9.8, decision 56): the format to clean; null for a file
//   it leaves alone;
// - people's uploads (`sniffType`, routes/people/upload.ts; decision 28, ARCHITECTURE 10.1): the served type. Only
//   image, audio and video formats proven by their bytes keep one; anything else, SVG and HTML included, is
//   application/octet-stream (u.kartka adds `Content-Disposition: attachment`). The name's extension may only pick
//   between members of one container family; it never makes a type on its own;
// - the image proxy (`sniffRaster`, images/proxy.ts; ARCHITECTURE 9.9 step 5): a raster image Chrome shows, or null
//   (refused). Never SVG, and never what the site's Content-Type claims: a site could label HTML or script as an image.
//
// One table of signatures, in order: a test of the first 64 bytes, and the answer of each surface that asks it (a
// value, or a rule that reads the bytes as given). A surface takes the first row that has its answer and passes the
// test. The surfaces know different formats, ask different header fields of the weak ones (icons, bitmaps), and read
// an ftyp box's brands each its own way: each difference is a row of its own. A brand means the same to all three.
//
// The cleaner reads the first 64 bytes, so `needsCleaning` on a stream's head and `cleanMedia` on the whole body
// agree, but for an ftyp box's compatible brands, which may run past byte 64 (an `avif` brand there must not turn an
// AVIF into a refused HEIF); `needsCleaning` therefore buffers every ftyp file but one whose major brand is audio.

import type { MediaFormat } from "./index.ts";
import { PNG_SIGNATURE } from "./png.ts";
import { BMP_DIB_SIZES } from "./still.ts";

/**
 * A media format; "audio" for an ISOBMFF file whose major brand is audio (M4A, M4B, M4P); "isobmff" for an `ftyp`
 * with no brand we know; null for anything else.
 */
export type Sniffed = MediaFormat | "audio" | "isobmff" | null;

export const OCTET_STREAM = "application/octet-stream";

/** The first bytes the tests read; a caller may pass just these (a longer file's ftyp brands are read too). */
export const SNIFF_BYTES = 64;

/** The cleaner's format, or null. */
export function sniff(bytes: Uint8Array): Sniffed {
  return ask(MEDIA, bytes, "", null);
}

/** The served type of an upload, from its first bytes (at least SNIFF_BYTES when it is that long) and its name. */
export function sniffType(head: Uint8Array, name: string): string {
  const dot = name.lastIndexOf(".");
  return ask(PEOPLE, head, dot < 0 ? "" : name.slice(dot + 1).toLowerCase(), OCTET_STREAM);
}

/** The MIME type of the raster image these bytes start, or null. */
export function sniffRaster(head: Uint8Array): string | null {
  return ask(PROXY, head, "", null);
}

/** A test of the first bytes (it reads none past SNIFF_BYTES, so the whole file or its head answer the same). */
type Test = (b: Uint8Array) => boolean;
/** An answer: a value, or a rule over the bytes as given and the file name's extension. */
type Answer<T> = T | ((bytes: Uint8Array, ext: string) => T);
type Row = {
  readonly is: Test;
  readonly media?: Answer<Sniffed>;
  readonly people?: Answer<string>;
  readonly proxy?: Answer<string | null>;
};
type Column<T> = readonly (readonly [Test, Answer<T>])[];

function ask<T extends string | null>(column: Column<T>, bytes: Uint8Array, ext: string, otherwise: T): T {
  for (const [is, answer] of column) if (is(bytes)) return typeof answer === "function" ? answer(bytes, ext) : answer;
  return otherwise;
}

const fourcc = (b: Uint8Array, o: number): string => String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);
const u16le = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
const u32le = (b: Uint8Array, o: number): number => (u16le(b, o) | (u16le(b, o + 2) << 16)) >>> 0;
const u32be = (b: Uint8Array, o: number): number =>
  ((b[o]! << 24) | (b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!) >>> 0;

function lead(b: Uint8Array, magic: readonly number[]): boolean {
  if (b.length < magic.length) return false;
  for (let i = 0; i < magic.length; i++) if (b[i] !== magic[i]) return false;
  return true;
}
/** `text` (Latin-1) at `o`. */
function has(b: Uint8Array, o: number, text: string): boolean {
  if (b.length < o + text.length) return false;
  for (let i = 0; i < text.length; i++) if (b[o + i] !== text.charCodeAt(i)) return false;
  return true;
}
/** A first box of at most 25 MB (or with a 64-bit size) starts with byte 0 or 1; text never does. */
const firstBox = (b: Uint8Array): boolean => b[0] === 0 || b[0] === 1;
/** An icon directory: reserved 0, type 1 (or 2, a cursor), at least one image, the first one's reserved byte 0. */
const iconDir = (b: Uint8Array, min: number, cursor: boolean): boolean =>
  b.length >= min &&
  u16le(b, 0) === 0 &&
  (u16le(b, 2) === 1 || (cursor && u16le(b, 2) === 2)) &&
  u16le(b, 4) > 0 &&
  b[9] === 0;
/** "BM" alone is two letters of text; the DIB header size of a variant browsers show makes it a bitmap. */
const bitmap = (b: Uint8Array): boolean => b.length >= 18 && has(b, 0, "BM") && BMP_DIB_SIZES.has(u32le(b, 14));
/** An MPEG audio frame sync; layer bits 00 are AAC (ADTS). */
const frameSync = (b: Uint8Array): boolean => b.length >= 4 && b[0] === 0xff && (b[1]! & 0xe0) === 0xe0;
/** The extension picks one member of a container family. */
const byExt =
  (want: string, yes: string, no: string) =>
  (_: Uint8Array, ext: string): string =>
    ext === want ? yes : no;
const JPEG = [0xff, 0xd8, 0xff];
const TIFF = new Set(["II*\0", "MM\0*", "II+\0", "MM\0+"]);
const JXL_CODESTREAM = [0xff, 0x0a];
const JXL_BOX = [0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a];
const EBML = [0x1a, 0x45, 0xdf, 0xa3];
const ICONDIR = [0x00, 0x00, 0x01, 0x00];
/** First boxes of an old QuickTime file, which has no ftyp. */
const QT_FIRST = new Set(["moov", "mdat", "wide", "pnot"]);

const ROWS: readonly Row[] = [
  { is: (b) => lead(b, JPEG), media: "jpeg", people: "image/jpeg", proxy: "image/jpeg" },
  { is: (b) => lead(b, PNG_SIGNATURE), media: "png", people: "image/png", proxy: "image/png" },
  { is: (b) => has(b, 0, "GIF87a") || has(b, 0, "GIF89a"), media: "gif", people: "image/gif", proxy: "image/gif" },
  { is: (b) => has(b, 0, "RIFF") && has(b, 8, "WEBP"), media: "webp", people: "image/webp", proxy: "image/webp" },
  { is: (b) => has(b, 0, "RIFF") && has(b, 8, "WAVE"), people: "audio/wav" },
  { is: (b) => b.length >= 4 && TIFF.has(fourcc(b, 0)), media: "tiff" },
  { is: (b) => lead(b, JXL_CODESTREAM) || lead(b, JXL_BOX), media: "jxl" },
  // ISOBMFF, `<size>ftyp<major brand><minor version><compatible brands>`: the cleaner asks a first box, the others
  // a major brand.
  { is: (b) => firstBox(b) && has(b, 4, "ftyp"), media: ftypCleaner },
  { is: (b) => b.length >= 12 && has(b, 4, "ftyp"), people: ftypServed, proxy: ftypRaster },
  { is: (b) => b.length >= 8 && firstBox(b) && QT_FIRST.has(fourcc(b, 4)), media: "mov" },
  { is: (b) => lead(b, EBML), media: "webm", people: byExt("weba", "audio/webm", "video/webm") },
  { is: (b) => iconDir(b, 22, true), media: "ico" },
  { is: (b) => iconDir(b, 14, false), proxy: "image/x-icon" },
  { is: (b) => b.length >= 6 && lead(b, ICONDIR), people: "image/x-icon" },
  { is: (b) => bitmap(b) && u32le(b, 6) === 0, media: "bmp" },
  { is: bitmap, proxy: "image/bmp" },
  { is: (b) => has(b, 0, "OggS"), people: byExt("ogv", "video/ogg", "audio/ogg") },
  { is: (b) => has(b, 0, "fLaC"), people: "audio/flac" },
  { is: (b) => has(b, 0, "ID3"), people: "audio/mpeg" },
  { is: (b) => frameSync(b) && (b[1]! & 0x06) === 0, people: "audio/aac" },
  { is: frameSync, people: "audio/mpeg" },
];

/** One surface's rows, in order: those that have its answer. */
function column<T>(of: (row: Row) => Answer<T> | undefined): Column<T> {
  return ROWS.flatMap((row) => {
    const answer = of(row);
    return answer === undefined ? [] : [[row.is, answer] as const];
  });
}
const MEDIA = column((row) => row.media);
const PEOPLE = column((row) => row.people);
const PROXY = column((row) => row.proxy);

// ---------------------------------------------------------------------------------------------------------
// ftyp brands

/**
 * What a brand is to the cleaner, and the type people's uploads serve for it as the major brand. "mif" (a HEIF still,
 * no codec named) is HEIF, or AVIF when an AVIF brand is listed too. A null type is a generic MP4's: the name's
 * extension picks audio or video.
 */
type Brand = readonly [format: MediaFormat | "audio" | "mif", served: string | null];

const AVIF: Brand = ["avif", "image/avif"];
const HEIC: Brand = ["heif", "image/heic"];
const HEVC: Brand = ["heif", null];
const MIF: Brand = ["mif", "image/heic"];
const M4V: Brand = ["m4v", null];
const MP4: Brand = ["mp4", null];
const M4A: Brand = ["audio", "audio/mp4"];
const BRANDS = new Map<string, Brand>([
  ...["avif", "avis"].map((b) => [b, AVIF] as const),
  ...["heic", "heix", "heim", "heis", "hevc"].map((b) => [b, HEIC] as const),
  ...["hevx", "hevm", "hevs"].map((b) => [b, HEVC] as const),
  ...["mif1", "msf1"].map((b) => [b, MIF] as const),
  ["qt  ", ["mov", "video/quicktime"]],
  ...["M4V ", "M4VH", "M4VP"].map((b) => [b, M4V] as const),
  ...["isom", "iso2", "iso3", "iso4", "iso5", "iso6", "iso7", "iso8", "iso9"].map((b) => [b, MP4] as const),
  ...["mp41", "mp42", "avc1", "dash"].map((b) => [b, MP4] as const),
  ...["M4A ", "M4B "].map((b) => [b, M4A] as const),
  ["M4P ", ["audio", null]],
]);
const GP3: Brand = ["3gp", "video/3gpp"];
const G32: Brand = ["3gp", null];

function brand(b: Uint8Array, o: number): Brand | undefined {
  const x = fourcc(b, o);
  return BRANDS.get(x) ?? (x.startsWith("3gp") ? GP3 : x.startsWith("3g2") ? G32 : undefined);
}

/** Whether a compatible brand (at 16, 20, ...) that ends by `end` passes `test`. */
function anyBrand(end: number, test: (o: number) => boolean): boolean {
  for (let o = 16; o + 4 <= end; o += 4) if (test(o)) return true;
  return false;
}

/** Most compatible brands the cleaner reads; real files list fewer than ten. */
const BRANDS_MAX = 64;

/**
 * The cleaner: a decisive major brand; else, over the compatible brands, AVIF before HEIF before the first video
 * brand. Audio counts only as the major brand: a compatible M4A brand in the first 64 bytes must not let
 * `needsCleaning` stream a file whose later brands make it an image or a video.
 */
function ftypCleaner(b: Uint8Array): Sniffed {
  if (b.length < 12) return "isobmff";
  const major = brand(b, 8)?.[0];
  if (major !== undefined && major !== "mif") return major;
  // Read in place: an ftyp box may be as large as the file.
  const end = Math.min(u32be(b, 0), b.length, 16 + 4 * BRANDS_MAX);
  let found: Sniffed = major === "mif" ? "heif" : "isobmff";
  for (let o = 16; o + 4 <= end; o += 4) {
    const f = brand(b, o)?.[0];
    if (f === "avif") return "avif";
    if (f === "heif" || f === "mif") found = "heif";
    else if (found === "isobmff" && f !== undefined && f !== "audio") found = f;
  }
  return found;
}

/** People's uploads: the major brand's type; a HEIF still is AVIF when "avif" is listed by the end of the box. */
function ftypServed(b: Uint8Array, ext: string): string {
  const [format, served] = brand(b, 8) ?? [null, null];
  if (format === "mif") {
    // The box size is read as a signed number: one of 2 GB or more lists no brands.
    const avif = anyBrand(Math.min(u32be(b, 0) | 0, b.length), (o) => has(b, o, "avif"));
    return avif ? "image/avif" : "image/heic";
  }
  return served ?? (ext === "m4a" ? "audio/mp4" : "video/mp4");
}

/**
 * The proxy: AVIF when the major or a compatible brand is, in a box of 16 bytes or more; HEIC and the rest are refused
 * (Chrome cannot show them).
 */
function ftypRaster(b: Uint8Array): string | null {
  const size = u32be(b, 0);
  const avif = (o: number): boolean => brand(b, o)?.[0] === "avif";
  return size >= 16 && (avif(8) || anyBrand(Math.min(size, b.length), avif)) ? "image/avif" : null;
}
