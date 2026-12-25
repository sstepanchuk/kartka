// The magic-byte sniffer as each surface asks it: the cleaner (`sniff`, media/index.ts), people's uploads
// (`sniffType`, /api/<id>/files: the served type) and the image proxy (`sniffRaster`, /img: null is refused). The
// surfaces answer differently for some bytes on purpose (one answer for all was not approved): the table below holds
// one case for every way a file can start, with each surface's answer as released. sniff-oracle.test.ts compares the
// three with their frozen copies on many more inputs; the golden (test/media/golden/sniff.json) pins the samples'
// answers.

import { describe, expect, it } from "vitest";
import { OCTET_STREAM, sniff, sniffRaster, sniffType } from "../../src/media/sniff.ts";
import { be32, bytes, le16, le32, zeros } from "./fixtures.ts";

/** 1x1 PNG, 68 bytes, valid CRCs (the one in scripts/smoke/smoke.ts). */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], zeros(60));
const GIF = bytes("GIF89a", [1, 0, 1, 0, 0, 0, 0], zeros(30));
const WEBP = bytes("RIFF", [36, 0, 0, 0], "WEBPVP8 ", zeros(40));
const AVIF = bytes(be32(28), "ftyp", "avif", zeros(4), "mif1", "miaf", "MA1B", zeros(30));
const AVIF_COMPAT = bytes(be32(24), "ftyp", "mif1", zeros(4), "miaf", "avif", zeros(30));
const HEIC = bytes(be32(24), "ftyp", "heic", zeros(4), "mif1", "heic", zeros(30));
const BMP = bytes("BM", zeros(12), [40, 0, 0, 0], zeros(40));
const ICO = bytes([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0], zeros(40));
const SVG = bytes(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
const HTML = bytes("<!doctype html><html><body>hi</body></html>");

describe("sniffRaster", () => {
  it("names each raster format by its first bytes", () => {
    expect(sniffRaster(PNG)).toBe("image/png");
    expect(sniffRaster(JPEG)).toBe("image/jpeg");
    expect(sniffRaster(GIF)).toBe("image/gif");
    expect(sniffRaster(WEBP)).toBe("image/webp");
    expect(sniffRaster(AVIF)).toBe("image/avif");
    expect(sniffRaster(AVIF_COMPAT)).toBe("image/avif");
    expect(sniffRaster(BMP)).toBe("image/bmp");
    expect(sniffRaster(ICO)).toBe("image/x-icon");
  });

  it("refuses SVG, HTML, HEIC, text that starts like a bitmap, cursors and short heads", () => {
    for (const b of [
      SVG,
      HTML,
      HEIC,
      bytes("BMW is a car brand, not a bitmap at all"),
      bytes([0, 0, 2, 0, 1, 0], zeros(20)),
      bytes([0, 0, 1, 0, 0, 0], zeros(20)),
      bytes("RIFF", zeros(4), "WAVE"),
      bytes([0xff, 0xd8]),
      bytes("GIF8"),
      new Uint8Array(0),
    ]) {
      expect(sniffRaster(b)).toBeNull();
    }
  });
});

const OCTET = "application/octet-stream";
/** An icon directory: type 1 (icon) or 2 (cursor), `count` entries, the first entry's reserved byte (byte 9). */
const icondir = (type: number, count: number, reserved = 0, length = 40): Uint8Array =>
  bytes(le16(0), le16(type), le16(count), [16, 16, 0, reserved], zeros(length - 10));
/** A bitmap file header and a 40-byte DIB header; `reserved` is bytes 6-9. */
const bitmap = (reserved: number): Uint8Array => bytes("BM", le32(70), le32(reserved), le32(54), le32(40), zeros(40));
/** An ftyp box of `size` (as written in its first 4 bytes) with a major brand and compatible brands. */
const box = (size: number, major: string, ...compat: string[]): Uint8Array =>
  bytes(be32(size), "ftyp", major, zeros(4), ...compat);
/** Twelve brands that mean nothing: the next one starts at byte 64. */
const FILLER = Array.from({ length: 12 }, (_, i) => `zz${String(i).padStart(2, "0")}`);

// [what, bytes, the file name, the cleaner on the first 64 bytes and on the whole file, people's type, the proxy's]
const CASES: [string, Uint8Array, string, string | null, string | null, string, string | null][] = [
  ["JPEG", JPEG, "a.jpg", "jpeg", "jpeg", "image/jpeg", "image/jpeg"],
  ["PNG", PNG, "a.png", "png", "png", "image/png", "image/png"],
  ["GIF", GIF, "a.gif", "gif", "gif", "image/gif", "image/gif"],
  ["WebP", WEBP, "a.webp", "webp", "webp", "image/webp", "image/webp"],
  ["WAV", bytes("RIFF", le32(36), "WAVEfmt ", zeros(20)), "a.wav", null, null, "audio/wav", null],
  ["TIFF", bytes("II*\0", [8, 0, 0, 0], zeros(20)), "a.tif", "tiff", "tiff", OCTET, null],
  ["JPEG XL", bytes([0xff, 0x0a, 0xfa, 0x7f], zeros(20)), "a.jxl", "jxl", "jxl", OCTET, null],
  ["AVIF", AVIF, "a.avif", "avif", "avif", "image/avif", "image/avif"],
  ["HEIC", HEIC, "a.heic", "heif", "heif", "image/heic", null],
  ["MP4", box(24, "isom", "isom", "mp41"), "a.mp4", "mp4", "mp4", "video/mp4", null],
  ["MP4 named .m4a", box(24, "isom", "isom", "mp41"), "a.M4A", "mp4", "mp4", "audio/mp4", null],
  ["M4A", box(24, "M4A ", "M4A ", "isom"), "a.mp4", "audio", "audio", "audio/mp4", null],
  ["MOV", box(20, "qt  ", "qt  "), "a.mov", "mov", "mov", "video/quicktime", null],
  ["3GP", box(20, "3gp4", "3gp4"), "a.3gp", "3gp", "3gp", "video/3gpp", null],
  ["an ftyp brand nobody knows", box(20, "abcd", "efgh"), "a.mp4", "isobmff", "isobmff", "video/mp4", null],
  // Brands the surfaces read differently.
  ["mif1 without avif", box(24, "mif1", "mif1", "miaf"), "a.heif", "heif", "heif", "image/heic", null],
  ["mif1 with avif", box(24, "mif1", "mif1", "avif"), "a.avif", "avif", "avif", "image/avif", "image/avif"],
  ["mif1 with avis", box(24, "mif1", "mif1", "avis"), "a.avif", "avif", "avif", "image/heic", "image/avif"],
  ["avif past byte 64", box(80, "mif1", ...FILLER, "avif"), "a.avif", "heif", "avif", "image/heic", "image/avif"],
  ["heic with avif", box(24, "heic", "mif1", "avif"), "a.heic", "heif", "heif", "image/heic", "image/avif"],
  ["isom with avif", box(24, "isom", "isom", "avif"), "a.mp4", "mp4", "mp4", "video/mp4", "image/avif"],
  ["unknown with avif", box(24, "abcd", "avif"), "a.bin", "avif", "avif", "video/mp4", "image/avif"],
  ["hevx", box(20, "hevx", "hevx"), "a.heic", "heif", "heif", "video/mp4", null],
  ["M4P", box(20, "M4P ", "M4P "), "a.m4a", "audio", "audio", "audio/mp4", null],
  ["M4P named .mp4", box(20, "M4P ", "M4P "), "a.mp4", "audio", "audio", "video/mp4", null],
  ["3g2", box(20, "3g2a", "3g2a"), "a.3g2", "3gp", "3gp", "video/mp4", null],
  ["M4V", box(20, "M4V ", "M4V "), "a.m4v", "m4v", "m4v", "video/mp4", null],
  ["avif in a box under 16 bytes", box(12, "avif", "mif1"), "a.avif", "avif", "avif", "image/avif", null],
  [
    "a box size of 2 GB or more",
    box(0x8000_0000, "mif1", "mif1", "avif"),
    "a.avif",
    null,
    null,
    "image/heic",
    "image/avif",
  ],
  // ftyp where only some surfaces look for it.
  ["ftyp of 8 to 11 bytes", bytes(be32(16), "ftyp", "av"), "a.avif", "isobmff", "isobmff", OCTET, null],
  [
    "an icon header before ftyp, 8 bytes",
    bytes([0, 0, 1, 0], "ftyp"),
    "a.ico",
    "isobmff",
    "isobmff",
    "image/x-icon",
    null,
  ],
  ["ftyp after RIFF", bytes("RIFF", "ftyp", "isom", zeros(20)), "a.mp4", null, null, "video/mp4", null],
  [
    "ftyp after RIFF, with avif",
    bytes("RIFF", "ftyp", "avif", zeros(20)),
    "a.avif",
    null,
    null,
    "image/avif",
    "image/avif",
  ],
  ["ftyp after ID3", bytes("ID3", [4], "ftyp", "isom", zeros(20)), "a.mp3", null, null, "video/mp4", null],
  [
    "ftyp after the WebM magic",
    bytes([0x1a, 0x45, 0xdf, 0xa3], "ftyp", "isom", zeros(20)),
    "a.webm",
    "webm",
    "webm",
    "video/mp4",
    null,
  ],
  ["ftyp after the TIFF magic", bytes("II*\0", "ftyp", "isom", zeros(20)), "a.tif", "tiff", "tiff", "video/mp4", null],
  ["ftyp after BM", bytes("BM", [0, 0], "ftyp", "avif", zeros(20)), "a.bmp", null, null, "image/avif", "image/avif"],
  ["QuickTime without ftyp", bytes(be32(8), "moov", zeros(20)), "a.mov", "mov", "mov", OCTET, null],
  [
    "an icon header before moov",
    bytes([0, 0, 1, 0], "moov", zeros(20)),
    "a.ico",
    "mov",
    "mov",
    "image/x-icon",
    "image/x-icon",
  ],
  ["WebM", bytes([0x1a, 0x45, 0xdf, 0xa3], zeros(20)), "a.webm", "webm", "webm", "video/webm", null],
  ["WebM named .weba", bytes([0x1a, 0x45, 0xdf, 0xa3], zeros(20)), "a.weba", "webm", "webm", "audio/webm", null],
  // Icons: the three surfaces ask for different header fields and lengths.
  ["ICO", icondir(1, 1), "a.ico", "ico", "ico", "image/x-icon", "image/x-icon"],
  ["ICO of 14 bytes", icondir(1, 1, 0, 14), "a.ico", null, null, "image/x-icon", "image/x-icon"],
  ["ICO of 6 bytes", icondir(1, 1, 0, 10).subarray(0, 6), "a.ico", null, null, "image/x-icon", null],
  ["ICO with no image", icondir(1, 0), "a.ico", null, null, "image/x-icon", null],
  ["ICO with byte 9 set", icondir(1, 1, 7), "a.ico", null, null, "image/x-icon", null],
  ["cursor", icondir(2, 1), "a.cur", "ico", "ico", OCTET, null],
  ["cursor of 14 bytes", icondir(2, 1, 0, 14), "a.cur", null, null, OCTET, null],
  // Bitmaps: people's uploads know none; only the cleaner asks for zero reserved bytes.
  ["BMP", bitmap(0), "a.bmp", "bmp", "bmp", OCTET, "image/bmp"],
  ["BMP with reserved bytes set", bitmap(0x0102_0304), "a.bmp", null, null, OCTET, "image/bmp"],
  ["BM text", bytes("BM is two letters of text, long enough to look like a header"), "a.txt", null, null, OCTET, null],
  // Audio: people's uploads only.
  ["Ogg", bytes("OggS", zeros(20)), "a.ogg", null, null, "audio/ogg", null],
  ["Ogg named .ogv", bytes("OggS", zeros(20)), "a.ogv", null, null, "video/ogg", null],
  ["FLAC", bytes("fLaC", zeros(20)), "a.flac", null, null, "audio/flac", null],
  ["MP3 with ID3", bytes("ID3", [4, 0, 0], zeros(20)), "a.mp3", null, null, "audio/mpeg", null],
  ["MP3 frame", bytes([0xff, 0xfb, 0x90, 0x64], zeros(20)), "a.mp3", null, null, "audio/mpeg", null],
  ["AAC (ADTS)", bytes([0xff, 0xf1, 0x50, 0x80], zeros(20)), "a.aac", null, null, "audio/aac", null],
  ["an MPEG frame sync of 3 bytes", bytes([0xff, 0xfb, 0x90]), "a.mp3", null, null, OCTET, null],
  // Nothing.
  ["SVG", SVG, "a.svg", null, null, OCTET, null],
  ["HTML", HTML, "a.png", null, null, OCTET, null],
  ["empty", new Uint8Array(0), "a.jpg", null, null, OCTET, null],
];

describe("each surface's answer, by how the file starts", () => {
  it.each(CASES)("%s", (_what, b, name, mediaHead, mediaWhole, people, proxy) => {
    const head = b.subarray(0, 64);
    expect(sniff(head)).toBe(mediaHead);
    expect(sniff(b)).toBe(mediaWhole);
    expect(sniffType(head, name)).toBe(people);
    expect(sniffRaster(b)).toBe(proxy);
  });

  it("the proxy and people's uploads read every byte they are given; the cleaner reads 64 but the ftyp brands", () => {
    const late = box(200, "mif1", ...FILLER, ...FILLER, "avif");
    expect(sniffRaster(late.subarray(0, 64))).toBeNull();
    expect(sniffRaster(late)).toBe("image/avif");
    expect(sniffType(late.subarray(0, 64), "a")).toBe("image/heic");
    expect(sniffType(late, "a")).toBe("image/avif");
    expect(sniff(late)).toBe("avif");
    // The cleaner reads at most 64 compatible brands.
    expect(sniff(box(400, "mif1", ...Array.from({ length: 64 }, () => "zzzz"), "avif"))).toBe("heif");
  });
});

describe("sniffType", () => {
  const bytes = (...xs: (number | string)[]): Uint8Array =>
    new Uint8Array(xs.flatMap((x) => (typeof x === "number" ? [x] : [...x].map((c) => c.charCodeAt(0)))));

  it("recognizes image, audio and video magic bytes", () => {
    expect(sniffType(PNG, "a")).toBe("image/png");
    expect(sniffType(bytes(0xff, 0xd8, 0xff, 0xe0), "a")).toBe("image/jpeg");
    expect(sniffType(bytes("GIF89a", 0, 0), "a")).toBe("image/gif");
    expect(sniffType(bytes("RIFF", 0, 0, 0, 0, "WEBPVP8 "), "a")).toBe("image/webp");
    expect(sniffType(bytes("RIFF", 0, 0, 0, 0, "WAVEfmt "), "a")).toBe("audio/wav");
    expect(sniffType(bytes(0, 0, 0, 0x1c, "ftypavif", 0, 0, 0, 0, "avifmif1"), "a")).toBe("image/avif");
    expect(sniffType(bytes(0, 0, 0, 0x18, "ftypmif1", 0, 0, 0, 0, "mif1heic"), "a")).toBe("image/heic");
    expect(sniffType(bytes(0, 0, 0, 0x18, "ftypheic", 0, 0, 0, 0), "a")).toBe("image/heic");
    expect(sniffType(bytes(0, 0, 0, 0x18, "ftypisom", 0, 0, 0, 0), "a.mp4")).toBe("video/mp4");
    expect(sniffType(bytes(0, 0, 0, 0x18, "ftypisom", 0, 0, 0, 0), "a.m4a")).toBe("audio/mp4");
    expect(sniffType(bytes(0, 0, 0, 0x18, "ftypM4A ", 0, 0, 0, 0), "a.mp4")).toBe("audio/mp4");
    expect(sniffType(bytes(0, 0, 0, 0x14, "ftypqt  ", 0, 0, 0, 0), "a")).toBe("video/quicktime");
    expect(sniffType(bytes(0x1a, 0x45, 0xdf, 0xa3, 0), "a.webm")).toBe("video/webm");
    expect(sniffType(bytes(0x1a, 0x45, 0xdf, 0xa3, 0), "a.weba")).toBe("audio/webm");
    expect(sniffType(bytes("OggS", 0), "a.ogg")).toBe("audio/ogg");
    expect(sniffType(bytes("OggS", 0), "a.ogv")).toBe("video/ogg");
    expect(sniffType(bytes("fLaC", 0), "a")).toBe("audio/flac");
    expect(sniffType(bytes("ID3", 4, 0), "a")).toBe("audio/mpeg");
    expect(sniffType(bytes(0xff, 0xfb, 0x90, 0x00), "a")).toBe("audio/mpeg");
    expect(sniffType(bytes(0xff, 0xf1, 0x50, 0x80), "a")).toBe("audio/aac");
    expect(sniffType(bytes(0, 0, 1, 0, 1, 0), "a.ico")).toBe("image/x-icon");
  });

  it("anything unproven is octet-stream, whatever the name says", () => {
    const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
    expect(sniffType(enc('<svg xmlns="http://www.w3.org/2000/svg"></svg>'), "a.svg")).toBe(OCTET_STREAM);
    expect(sniffType(enc("<!doctype html>"), "a.png")).toBe(OCTET_STREAM);
    expect(sniffType(enc("%PDF-1.7"), "a.pdf")).toBe(OCTET_STREAM);
    expect(sniffType(new Uint8Array(0), "a.jpg")).toBe(OCTET_STREAM);
    expect(sniffType(bytes(0xff, 0xd8), "a.jpg")).toBe(OCTET_STREAM);
    expect(sniffType(bytes("RIFF", 0, 0, 0, 0, "AVI "), "a.webp")).toBe(OCTET_STREAM);
  });
});
