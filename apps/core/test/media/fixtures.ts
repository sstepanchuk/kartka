// Fixtures for the media cleaner, built byte by byte. Every location, camera, comment or XMP value holds the word
// SECRET, so "gone" is a byte search. Builders that drop or blank parts return both the file (`d`, dirty) and the
// exact bytes the cleaner must produce (`c`, clean), so tests compare whole files, not just the absence of SECRET.

export const SECRET = "SECRET";
export const GPS_TEXT = "+48.6833+021.9000+120.000/SECRET-GPS";

export type Dual = { d: Uint8Array; c: Uint8Array };

export function bytes(...parts: (Uint8Array | readonly number[] | string)[]): Uint8Array {
  const arrays = parts.map((p) =>
    typeof p === "string" ? ascii(p) : p instanceof Uint8Array ? p : Uint8Array.from(p),
  );
  let total = 0;
  for (const a of arrays) total += a.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const a of arrays) {
    out.set(a, at);
    at += a.length;
  }
  return out;
}

/** Latin-1 (one byte per char), so "\u00a9xyz" is A9 78 79 7A. */
export function ascii(s: string): Uint8Array {
  return Uint8Array.from(s, (ch) => ch.charCodeAt(0) & 0xff);
}

export const be16 = (v: number): number[] => [(v >> 8) & 0xff, v & 0xff];
export const le16 = (v: number): number[] => [v & 0xff, (v >> 8) & 0xff];
export const be32 = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
export const le32 = (v: number): number[] => be32(v).reverse();
export const be64 = (v: number): number[] => [...be32(Math.floor(v / 2 ** 32)), ...be32(v >>> 0)];
export const zeros = (n: number): Uint8Array => new Uint8Array(n);

export function contains(hay: Uint8Array, needle: string | Uint8Array): boolean {
  const n = typeof needle === "string" ? ascii(needle) : needle;
  outer: for (let i = 0; i + n.length <= hay.length; i++) {
    for (let j = 0; j < n.length; j++) if (hay[i + j] !== n[j]) continue outer;
    return true;
  }
  return false;
}

export const hasSecret = (b: Uint8Array): boolean => contains(b, SECRET);

export const same = (b: Uint8Array): Dual => ({ d: b, c: b });
export const dropped = (b: Uint8Array): Dual => ({ d: b, c: new Uint8Array(0) });
export function join(...parts: Dual[]): Dual {
  return { d: bytes(...parts.map((p) => p.d)), c: bytes(...parts.map((p) => p.c)) };
}

/** A seeded PRNG (mulberry32), so random cuts and flips are the same on every run. */
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------------------------------------------------- TIFF

type Entry = { tag: number; type: number; count: number; data: number[] };

const TYPE_SIZE: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1 };

export const tiffAscii = (tag: number, s: string): Entry => ({
  tag,
  type: 2,
  count: s.length + 1,
  data: [...ascii(s), 0],
});
export const tiffShort = (tag: number, v: number): Entry => ({ tag, type: 3, count: 1, data: [v] });
export const tiffRational = (tag: number, values: [number, number][]): Entry => ({
  tag,
  type: 5,
  count: values.length,
  data: values.flat(),
});
export const tiffUndefined = (tag: number, s: string): Entry => ({
  tag,
  type: 7,
  count: s.length,
  data: [...ascii(s)],
});

/** A TIFF structure with IFD0 and, when given, a GPS IFD that IFD0 points to (tag 0x8825). */
export function tiff(le: boolean, ifd0: Entry[], gps: Entry[] | null): Uint8Array {
  const u16 = le ? le16 : be16;
  const u32 = le ? le32 : be32;
  const value = (e: Entry): number[] => {
    const out: number[] = [];
    if (e.type === 3) for (const v of e.data) out.push(...u16(v));
    else if (e.type === 4 || e.type === 5) for (const v of e.data) out.push(...u32(v));
    else out.push(...e.data);
    return out;
  };
  const extraSize = (entries: Entry[]): number =>
    entries.reduce((n, e) => {
      const size = (TYPE_SIZE[e.type] ?? 1) * e.count;
      return n + (size > 4 ? size + (size & 1) : 0);
    }, 0);
  const all0 = gps === null ? ifd0 : [...ifd0, { tag: 0x8825, type: 4, count: 1, data: [0] }];
  const ifd0Size = 2 + 12 * all0.length + 4;
  const gpsAt = 8 + ifd0Size + extraSize(all0);
  const ifd = (entries: Entry[], at: number): number[] => {
    const head: number[] = [...u16(entries.length)];
    const extra: number[] = [];
    let extraAt = at + 2 + 12 * entries.length + 4;
    for (const e of entries) {
      const v = e.tag === 0x8825 ? u32(gpsAt) : value(e);
      head.push(...u16(e.tag), ...u16(e.type), ...u32(e.count));
      if (v.length <= 4) {
        head.push(...v, ...new Array<number>(4 - v.length).fill(0));
      } else {
        head.push(...u32(extraAt));
        extra.push(...v);
        if (v.length & 1) extra.push(0);
        extraAt += v.length + (v.length & 1);
      }
    }
    return [...head, ...u32(0), ...extra];
  };
  const header = le ? [0x49, 0x49, 0x2a, 0x00, ...u32(8)] : [0x4d, 0x4d, 0x00, 0x2a, ...u32(8)];
  const parts = [...header, ...ifd(all0, 8)];
  if (gps !== null) parts.push(...ifd(gps, gpsAt));
  return Uint8Array.from(parts);
}

/** IFD0 with camera make and model, optionally Orientation, and a GPS IFD with a position. */
export function cameraExif(le: boolean, orientation: number | null): Uint8Array {
  const ifd0 = [tiffAscii(0x010f, "MAKE-SECRET"), tiffAscii(0x0110, "MODEL-SECRET")];
  if (orientation !== null) ifd0.push(tiffShort(0x0112, orientation));
  const gps = [
    tiffAscii(0x0001, "N"),
    tiffRational(0x0002, [
      [48, 1],
      [41, 1],
      [0, 1],
    ]),
    tiffAscii(0x0003, "E"),
    tiffRational(0x0004, [
      [21, 1],
      [54, 1],
      [0, 1],
    ]),
    tiffUndefined(0x001c, "ASCII\0\0\0SECRET-AREA"),
  ];
  return tiff(le, ifd0, gps);
}

// ---------------------------------------------------------------------------------------------------------- JPEG

export function seg(marker: number, payload: Uint8Array | string): Uint8Array {
  const p = typeof payload === "string" ? ascii(payload) : payload;
  return bytes([0xff, marker, ...be16(p.length + 2)], p);
}

export const SOI = Uint8Array.from([0xff, 0xd8]);
export const EOI = Uint8Array.from([0xff, 0xd9]);
export const APP0 = seg(0xe0, bytes("JFIF\0", [1, 2, 0, 0, 1, 0, 1, 0, 0]));
export const ICC = seg(0xe2, bytes("ICC_PROFILE\0", [1, 1], "KEEP-ICC-PROFILE-BYTES"));
export const ADOBE = seg(0xee, bytes("Adobe", [0, 100, 0, 0, 0, 0, 1]));
export const exifApp1 = (tiffBytes: Uint8Array): Uint8Array => seg(0xe1, bytes("Exif\0\0", tiffBytes));
export const XMP_APP1 = seg(0xe1, bytes("http://ns.adobe.com/xap/1.0/\0", `<x:xmpmeta>${SECRET}-XMP</x:xmpmeta>`));
export const XMP_EXT_APP1 = seg(0xe1, bytes("http://ns.adobe.com/xmp/extension/\0", `0123456789ABCDEF${SECRET}`));
export const MPF = seg(0xe2, bytes("MPF\0", "MM\0*", `${SECRET}-MPF`));
export const IPTC = seg(0xed, bytes("Photoshop 3.0\0", "8BIM", [4, 4], `${SECRET}-IPTC`));
export const COM = seg(0xfe, `${SECRET}-COMMENT`);
export const C2PA_APP11 = seg(0xeb, bytes("JP", [0, 1], `${SECRET}-C2PA`));

/** Tables, a frame header and one baseline scan whose data has a stuffed 0xFF00 and a restart marker. */
export function jpegFrame(progressive = false): Uint8Array {
  const dqt = seg(0xdb, bytes([0], new Uint8Array(64).fill(1)));
  const sof = seg(progressive ? 0xc2 : 0xc0, bytes([8], be16(1), be16(1), [1, 1, 0x11, 0]));
  const dht = seg(0xc4, bytes([0], new Uint8Array(16).fill(0), []));
  const sos = seg(0xda, bytes([1, 1, 0], [0, 63, 0]));
  const data = bytes([0x12, 0x34, 0xff, 0x00, 0x56], [0xff, 0xd0], [0x78, 0x9a, 0xff, 0xff, 0x00]);
  if (!progressive) return bytes(dqt, sof, dht, sos, data);
  // A second scan with its own Huffman table between the scans.
  return bytes(dqt, sof, dht, sos, data, dht, sos, [0xab, 0xcd, 0xff, 0x00, 0xef]);
}

/** The minimal Orientation-only TIFF the cleaner must write in JPEG, PNG and WebP, spelled out by hand. */
export function minimalTiff(le: boolean, orientation: number): Uint8Array {
  return Uint8Array.from(
    le
      ? [0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, orientation, 0, 0, 0, 0, 0, 0, 0]
      : [0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, orientation, 0, 0, 0, 0, 0, 0],
  );
}

/** The minimal Orientation-only APP1 the cleaner must write. */
export function minimalExif(le: boolean, orientation: number): Uint8Array {
  return bytes([0xff, 0xe1, 0x00, 0x22], "Exif\0\0", minimalTiff(le, orientation));
}

// ----------------------------------------------------------------------------------------------------------- PNG

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(b: Uint8Array): number {
  let c = 0xffffffff;
  for (const x of b) c = (CRC_TABLE[(c ^ x) & 0xff] ?? 0) ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

export const PNG_SIG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function chunk(type: string, data: Uint8Array | string): Uint8Array {
  const d = typeof data === "string" ? ascii(data) : data;
  const typed = bytes(type, d);
  return bytes(be32(d.length), typed, be32(crc32(typed)));
}

export const IHDR = chunk("IHDR", bytes(be32(1), be32(1), [8, 6, 0, 0, 0]));
export const IDAT = chunk("IDAT", bytes([0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0xf0, 0x1f, 0, 5, 0, 1, 0xff]));
export const IEND = chunk("IEND", new Uint8Array(0));
export const ICCP = chunk("iCCP", bytes("ICC\0\0", "KEEP-ICC-COMPRESSED"));

/**
 * A PNG with every dropped chunk, iCCP and the APNG chunks, and bytes after IEND. Its eXIf comes before IDAT and has
 * Orientation 6, so the clean file keeps an eXIf with only that (Q83).
 */
export function dirtyPng(): Dual {
  return join(
    same(PNG_SIG),
    same(IHDR),
    same(ICCP),
    { d: chunk("eXIf", cameraExif(false, 6)), c: chunk("eXIf", minimalTiff(false, 6)) },
    dropped(chunk("tEXt", `Comment\0${SECRET}-TEXT`)),
    dropped(chunk("zTXt", bytes("Author\0", [0], `x${SECRET}-ZTXT`))),
    dropped(chunk("iTXt", bytes("XML:com.adobe.xmp\0", [0, 0], "\0\0", `<x:xmpmeta>${SECRET}</x:xmpmeta>`))),
    dropped(chunk("tIME", bytes(be16(2026), [12, 22, 1, 2, 3]))),
    dropped(chunk("caBX", `${SECRET}-C2PA`)),
    same(chunk("acTL", bytes(be32(1), be32(0)))),
    same(chunk("fcTL", bytes(be32(0), be32(1), be32(1), be32(0), be32(0), be16(1), be16(1), [0, 0]))),
    same(IDAT),
    same(chunk("fdAT", bytes(be32(1), [1, 2, 3]))),
    same(IEND),
    dropped(ascii(`${SECRET}-AFTER-IEND`)),
  );
}

export const cleanPngFile = (): Uint8Array => bytes(PNG_SIG, IHDR, IDAT, IEND);

// ---------------------------------------------------------------------------------------------------------- WebP

export function riffChunk(type: string, data: Uint8Array | string): Uint8Array {
  const d = typeof data === "string" ? ascii(data) : data;
  return bytes(type, le32(d.length), d, d.length & 1 ? [0] : []);
}

export function riff(...chunks: Uint8Array[]): Uint8Array {
  const body = bytes("WEBP", ...chunks);
  return bytes("RIFF", le32(body.length), body);
}

export const vp8x = (flags: number): Uint8Array =>
  riffChunk("VP8X", bytes([flags, 0, 0, 0], [0, 0, 0], [0, 0, 0]));
/** An odd-sized VP8L chunk, so its pad byte is exercised. */
export const VP8L = riffChunk("VP8L", bytes([0x2f, 0, 0, 0, 0x10, 0x07, 0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 7]));
export const VP8 = riffChunk("VP8 ", bytes([0x30, 0x01, 0x00, 0x9d, 0x01, 0x2a, 1, 0, 1, 0]));

// ----------------------------------------------------------------------------------------------------------- GIF

export const GIF_HEAD = bytes("GIF89a", le16(1), le16(1), [0x80, 0, 0], [0, 0, 0, 255, 255, 255]);
export const NETSCAPE = bytes([0x21, 0xff, 11], "NETSCAPE2.0", [3, 1, 0, 0, 0]);
export const GCE = bytes([0x21, 0xf9, 4, 0, 0, 0, 0, 0]);
export const GIF_IMAGE = bytes([0x2c], le16(0), le16(0), le16(1), le16(1), [0], [2, 2, 0x4c, 0x01, 0]);
export const gifComment = (text: string): Uint8Array => bytes([0x21, 0xfe, text.length], text, [0]);

/** XMP in GIF: raw XMP after the app id, then the 258-byte "magic trailer" that makes it walk as sub-blocks. */
export function gifXmp(xmp: string): Uint8Array {
  const trailer = [1];
  for (let v = 0xff; v >= 0; v--) trailer.push(v);
  trailer.push(0);
  return bytes([0x21, 0xff, 11], "XMP DataXMP", xmp, trailer);
}

// ------------------------------------------------------------------------------------------------------ ISOBMFF

type Part = Uint8Array | readonly number[] | string | Dual;
const dual = (p: Part): Dual =>
  typeof p === "string" || p instanceof Uint8Array || Array.isArray(p) ? same(bytes(p as Uint8Array)) : (p as Dual);

/** A box with a 32-bit size; children may be dual, so the box is too. */
export function box(type: string, ...children: Part[]): Dual {
  const body = join(...children.map(dual));
  const head = (t: string): Uint8Array => bytes(be32(8 + body.d.length), t);
  return { d: bytes(head(type), body.d), c: bytes(head(type), body.c) };
}

/** A box with size 1 and a 64-bit size. */
export function box64(type: string, ...children: Part[]): Dual {
  const body = join(...children.map(dual));
  const head = bytes(be32(1), type, be64(16 + body.d.length));
  return { d: bytes(head, body.d), c: bytes(head, body.c) };
}

export const fullBox = (type: string, version: number, ...children: Part[]): Dual =>
  box(type, Uint8Array.from([version, 0, 0, 0]), ...children);

/** A box the cleaner must turn into `free` with a zeroed payload. */
export function scrubbed(type: string, payload: Uint8Array | string): Dual {
  const p = typeof payload === "string" ? ascii(payload) : payload;
  return { d: box(type, p).d, c: box("free", zeros(p.length)).d };
}

export const XMP_UUID = [
  ...[0xbe, 0x7a, 0xcf, 0xcb, 0x97, 0xa9, 0x42, 0xe8],
  ...[0x9c, 0x71, 0x99, 0x94, 0x91, 0xe3, 0xaf, 0xac],
];

export const ftyp = (major: string, ...compat: string[]): Uint8Array =>
  box("ftyp", ascii(major), be32(0), ...compat.map(ascii)).d;

/** A QuickTime value atom: type 1 (UTF-8), locale 0, the value; `secret` values are zeroed by the cleaner. */
export function dataAtom(value: string, secret: boolean): Dual {
  const head = bytes(be32(16 + value.length), "data", be32(1), be32(0));
  return { d: bytes(head, value), c: bytes(head, secret ? zeros(value.length) : ascii(value)) };
}

export function keysBox(keys: string[]): Uint8Array {
  return fullBox("keys", 0, be32(keys.length), ...keys.map((k) => bytes(be32(8 + k.length), "mdta", k))).d;
}

/** A movie: `mvhd`, one track with a `udta/©xyz`, the movie `udta`, and an Apple `meta` with keys. */
export function movie(): Dual {
  const keys = [
    "com.apple.quicktime.location.ISO6709",
    "com.apple.quicktime.make",
    "com.apple.quicktime.model",
    "com.apple.quicktime.software",
    "com.apple.quicktime.location.accuracy.horizontal",
    "com.apple.quicktime.camera.lens_model",
    // What ffmpeg writes with `-movflags use_metadata_tags` (found by a real-file check, 2026-12-22).
    "location",
    "make",
    "title",
  ];
  const item = (index: number, value: string, secret: boolean): Dual =>
    box(String.fromCharCode(...be32(index)), dataAtom(value, secret));
  const meta = box(
    "meta",
    box("hdlr", zeros(8), "mdta", zeros(12), [0]),
    keysBox(keys),
    box(
      "ilst",
      item(1, `${GPS_TEXT}`, true),
      item(2, "Apple-SECRET", true),
      item(3, "iPhone-SECRET", true),
      item(4, "KEEP-SOFTWARE-18.2", false),
      item(5, "14.0-SECRET", true),
      item(6, "back-camera-SECRET", true),
      item(7, `${GPS_TEXT}`, true),
      item(8, "TestCam-SECRET", true),
      item(9, "KEEP-KEYED-TITLE", false),
    ),
  );
  const userData: Part[] = [
    scrubbed("\u00a9xyz", bytes(be16(GPS_TEXT.length), be16(0x15c7), GPS_TEXT)),
    scrubbed("\u00a9mak", bytes(be16(11), be16(0), `MAKE-${SECRET}`)),
    scrubbed("\u00a9mod", bytes(be16(12), be16(0), `MODEL-${SECRET}`)),
    scrubbed("loci", bytes([0, 0, 0, 0], be16(0x15c7), `home-${SECRET}\0`, [0], be32(0), be32(0), be32(0))),
    scrubbed("XMP_", `<x:xmpmeta>${SECRET}</x:xmpmeta>`),
    box("\u00a9nam", bytes(be16(10), be16(0), "KEEP-TITLE")),
  ];
  return box(
    "moov",
    fullBox("mvhd", 0, zeros(96)),
    box(
      "trak",
      fullBox("tkhd", 0, zeros(80)),
      box("mdia", fullBox("mdhd", 0, zeros(20)), box("minf", box("stbl", fullBox("stco", 0, be32(1), be32(48))))),
      box("udta", scrubbed("\u00a9xyz", bytes(be16(GPS_TEXT.length), be16(0), GPS_TEXT))),
    ),
    box("udta", ...userData, Uint8Array.from([0, 0, 0, 0])),
    meta,
  );
}

/** An iTunes-style `udta/meta/ilst` (ISO full-box `meta`, `hdlr` `mdir`) whose `©xyz` item must go. */
export function itunesMeta(): Dual {
  return box(
    "udta",
    fullBox(
      "meta",
      0,
      box("hdlr", zeros(8), "mdir", zeros(12), [0]),
      box(
        "ilst",
        { d: box("\u00a9xyz", dataAtom(GPS_TEXT, false)).d, c: box("free", zeros(16 + GPS_TEXT.length)).d },
        box("\u00a9too", dataAtom("KEEP-ENCODER", false)),
      ),
    ),
  );
}

export const xmpUuid = (): Dual => {
  const payload = bytes(XMP_UUID, `<x:xmpmeta>${SECRET}</x:xmpmeta>`);
  return { d: box("uuid", payload).d, c: box("free", zeros(payload.length)).d };
};

export const MDAT_PAYLOAD = ascii("VIDEO-SAMPLES-KEEP-0123456789");

/** The cleaned form of an Exif item: exif_tiff_header_offset 0, "MM\0*", IFD0 at 8 with no entries. */
export function emptyExif(length: number): Uint8Array {
  const out = new Uint8Array(length);
  out.set([0, 0, 0, 0, 0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0].slice(0, length));
  return out;
}

export type AvifOptions = {
  ilocVersion?: 0 | 1 | 2;
  /** Put the Exif item in `idat` (construction method 1). */
  exifInIdat?: boolean;
  /** Split the Exif item into two extents, the first this long. */
  splitExif?: number;
  constructionMethod?: number;
  dataReference?: number;
  /** Add this to the Exif extent's offset (to push it out of the file). */
  exifOffsetDelta?: number;
  exifLengthZero?: boolean;
  /** List the Exif extent this many times (a hostile `iloc`). */
  exifRepeat?: number;
  major?: string;
  brands?: string[];
};

/** An AVIF still: `meta` with an image item, an Exif item and an XMP item, the data in `mdat` (or `idat`). */
export function avif(o: AvifOptions = {}): Dual {
  const v = o.ilocVersion ?? 0;
  const image = ascii("AV1-IMAGE-DATA-KEEP");
  const exif = bytes(be32(0), cameraExif(false, 6));
  const xmp = ascii(`<x:xmpmeta>${SECRET}-AVIF</x:xmpmeta>`);
  const infeVersion = v === 2 ? 3 : 2;
  const id = (n: number): number[] => (infeVersion === 3 ? be32(n) : be16(n));
  const infe = (n: number, type: string, extra: string): Uint8Array =>
    fullBox("infe", infeVersion, id(n), be16(0), type, extra).d;
  const iinf = fullBox(
    "iinf",
    0,
    be16(3),
    infe(1, "av01", "Color\0"),
    infe(2, "Exif", "Exif\0"),
    infe(3, "mime", "XMP\0application/rdf+xml\0"),
  ).d;
  const idatPayload = o.exifInIdat ? exif : new Uint8Array(0);
  const build = (mdatStart: number): Uint8Array => {
    const itemId = (n: number): number[] => (v === 2 ? be32(n) : be16(n));
    const method = (m: number): number[] => (v === 0 ? [] : be16(m));
    type Ext = [number, number];
    const entry = (n: number, m: number, dataRef: number, extents: Ext[]): number[] => [
      ...itemId(n),
      ...method(m),
      ...be16(dataRef),
      ...be16(extents.length),
      ...extents.flatMap(([off, len]) => [...be32(off), ...be32(len)]),
    ];
    const imageAt = mdatStart;
    const exifAt = o.exifInIdat ? 0 : imageAt + image.length;
    const xmpAt = o.exifInIdat ? imageAt + image.length : imageAt + image.length + exif.length;
    let exifExtents: Ext[] = [[exifAt + (o.exifOffsetDelta ?? 0), o.exifLengthZero ? 0 : exif.length]];
    if (o.splitExif !== undefined) {
      exifExtents = [
        [exifAt, o.splitExif],
        [exifAt + o.splitExif, exif.length - o.splitExif],
      ];
    }
    if (o.exifRepeat !== undefined) {
      exifExtents = Array.from({ length: o.exifRepeat }, () => [exifAt, exif.length] as Ext);
    }
    const exifMethod = o.constructionMethod ?? (o.exifInIdat ? 1 : 0);
    const iloc = fullBox(
      "iloc",
      v,
      [0x44, 0x00],
      v === 2 ? be32(3) : be16(3),
      entry(1, 0, 0, [[imageAt, image.length]]),
      entry(2, exifMethod, o.dataReference ?? 0, exifExtents),
      entry(3, 0, 0, [[xmpAt, xmp.length]]),
    ).d;
    const parts: Uint8Array[] = [
      box("hdlr", zeros(8), "pict", zeros(12), [0]).d,
      fullBox("pitm", 0, be16(1)).d,
      iloc,
      iinf,
      box("iprp", box("ipco", box("ispe", zeros(12)))).d,
    ];
    if (o.exifInIdat) parts.push(box("idat", idatPayload).d);
    return fullBox("meta", 0, ...parts).d;
  };
  const head = ftyp(o.major ?? "avif", ...(o.brands ?? ["avif", "mif1", "miaf"]));
  const metaSize = build(0).length;
  const mdatStart = head.length + metaSize + 8;
  const meta = build(mdatStart);
  const mdatBody = o.exifInIdat ? bytes(image, xmp) : bytes(image, exif, xmp);
  const d = bytes(head, meta, box("mdat", mdatBody).d);
  // The clean file: the same, with the Exif item as an empty TIFF and the XMP item zeroed, wherever they are.
  const c = d.slice();
  const blank = (at: number, b: Uint8Array): void => c.set(b, at);
  const exifStart = o.exifInIdat ? indexOf(d, exif) : mdatStart + image.length;
  blank(exifStart, emptyExif(exif.length));
  blank(indexOf(d, xmp), zeros(xmp.length));
  return { d, c };
}

export function indexOf(hay: Uint8Array, needle: Uint8Array): number {
  outer: for (let i = 0; i + needle.length <= hay.length; i++) {
    for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------------------------------------- WebM

/** An EBML element with a 1-byte (or, when `sizeLength` says so, longer) data size. */
export function ebml(id: number[], data: Uint8Array, sizeLength = 1): Uint8Array {
  return bytes(id, vint(data.length, sizeLength), data);
}

export function vint(value: number, length: number): number[] {
  const out: number[] = [];
  let v = value;
  for (let i = 0; i < length; i++) {
    out.unshift(v % 256);
    v = Math.floor(v / 256);
  }
  out[0] = (out[0] ?? 0) | (0x80 >> (length - 1));
  return out;
}

export const UNKNOWN_SIZE_8 = [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];

export const EBML_HEADER = ebml([0x1a, 0x45, 0xdf, 0xa3], bytes(ebml([0x42, 0x82], ascii("webm"))));
export const TAGS_ID = [0x12, 0x54, 0xc3, 0x67];

/** A Tags element holding a location, and the Void of the same total size the cleaner must leave. */
export function tags(sizeLength = 1): Dual {
  const simple = ebml(
    [0x67, 0xc8],
    bytes(ebml([0x45, 0xa3], ascii("LOCATION")), ebml([0x44, 0x87], ascii(GPS_TEXT))),
  );
  const data = ebml([0x73, 0x73], simple);
  const d = ebml(TAGS_ID, data, sizeLength);
  const voidSizeLength = Math.min(3 + sizeLength, 8);
  const voidData = d.length - 1 - voidSizeLength;
  const c = bytes([0xec], vint(voidData, voidSizeLength), zeros(voidData));
  return { d, c };
}

/** A SeekHead whose one Seek points at Tags, as muxers write it. */
export const SEEKHEAD = ebml(
  [0x11, 0x4d, 0x9b, 0x74],
  ebml([0x4d, 0xbb], ebml([0x53, 0xab], Uint8Array.from(TAGS_ID))),
);
export const INFO = ebml([0x15, 0x49, 0xa9, 0x66], ebml([0x2a, 0xd7, 0xb1], Uint8Array.from([0x0f, 0x42, 0x40])));
export const TRACKS = ebml([0x16, 0x54, 0xae, 0x6b], ebml([0xae], ebml([0xd7], Uint8Array.from([1]))));
export const clusterBody = (): Uint8Array =>
  bytes(ebml([0xe7], Uint8Array.from([0])), ebml([0xa3], bytes([0x81, 0, 0, 0x80], "FRAME-KEEP")));
export const CLUSTER_ID = [0x1f, 0x43, 0xb6, 0x75];
export const SEGMENT_ID = [0x18, 0x53, 0x80, 0x67];

/** A WebM with a known-size Segment: SeekHead, Info, Tracks, a Cluster and Tags. */
export function webm(tagsSizeLength = 1): Dual {
  const t = tags(tagsSizeLength);
  const head = bytes(SEEKHEAD, INFO, TRACKS, ebml(CLUSTER_ID, clusterBody()));
  const seg = (body: Uint8Array): Uint8Array => bytes(SEGMENT_ID, vint(body.length, 8), body);
  return { d: bytes(EBML_HEADER, seg(bytes(head, t.d))), c: bytes(EBML_HEADER, seg(bytes(head, t.c))) };
}

/** A MediaRecorder-style WebM: Segment and Clusters of unknown size, Tags after the clusters. */
export function liveWebm(): Dual {
  const t = tags();
  const cluster = bytes(CLUSTER_ID, UNKNOWN_SIZE_8, clusterBody());
  const head = bytes(EBML_HEADER, SEGMENT_ID, UNKNOWN_SIZE_8, INFO, TRACKS, cluster, cluster);
  return { d: bytes(head, t.d), c: bytes(head, t.c) };
}
