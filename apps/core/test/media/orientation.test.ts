// Q83: PNG and WebP keep the orientation the same way as JPEG. The first eXIf (before IDAT) or EXIF chunk with a
// valid Orientation becomes a chunk with only the minimal TIFF; nothing else of the Exif stays, and a file cleaned
// before comes out unchanged with nothing reported.

import { describe, expect, it } from "vitest";
import { cleanMedia } from "../../src/media/index.ts";
import { cleanPng } from "../../src/media/png.ts";
import {
  ICCP,
  IDAT,
  IEND,
  IHDR,
  PNG_SIG,
  SECRET,
  VP8,
  VP8L,
  bytes,
  cameraExif,
  chunk,
  cleanPngFile,
  contains,
  hasSecret,
  le16,
  le32,
  minimalTiff,
  riff,
  riffChunk,
  tiff,
  tiffShort,
  vp8x,
} from "./fixtures.ts";
import { pngChunks, webpChunks } from "./walk.ts";

function ok(input: Uint8Array, type: string) {
  const r = cleanMedia(input, type);
  if (!r.ok) throw new Error(`refused: ${r.code} ${r.reason}`);
  return r;
}

/** Cleaning the output again gives the same array and reports nothing. */
function expectStable(out: Uint8Array, type: string): void {
  const again = ok(out, type);
  expect(again.bytes).toBe(out);
  expect(again.removed).toEqual([]);
}

const TEXT = chunk("tEXt", "Software\0chart-tool");

describe("PNG eXIf orientation", () => {
  it.each([
    ["little-endian", true],
    ["big-endian", false],
  ])("keeps Orientation 6 from a %s eXIf, with a valid CRC, and nothing else", (_name, le) => {
    const input = bytes(PNG_SIG, IHDR, ICCP, chunk("eXIf", cameraExif(le, 6)), IDAT, IEND);
    expect(hasSecret(input)).toBe(true);
    const r = ok(input, "image/png");
    expect(r.bytes).toEqual(bytes(PNG_SIG, IHDR, ICCP, chunk("eXIf", minimalTiff(le, 6)), IDAT, IEND));
    expect(hasSecret(r.bytes)).toBe(false);
    expect(contains(r.bytes, "MAKE")).toBe(false);
    expect(r.removed).toEqual(["exif"]);
    // The walker checks every CRC on its own.
    expect(pngChunks(r.bytes)).toEqual(["IHDR", "iCCP", "eXIf", "IDAT", "IEND"]);
    expectStable(r.bytes, "image/png");
  });

  it("keeps an eXIf that is canonical already, and reports only what else went", () => {
    const canonical = chunk("eXIf", minimalTiff(false, 6));
    const clean = bytes(PNG_SIG, IHDR, canonical, IDAT, IEND);
    expect(ok(clean, "image/png").bytes).toBe(clean);
    expect(cleanPng(clean)).toEqual({ bytes: clean, removed: [] });
    const r = ok(bytes(PNG_SIG, IHDR, canonical, TEXT, IDAT, IEND), "image/png");
    expect(r.bytes).toEqual(clean);
    expect(r.removed).toEqual(["text"]);
  });

  it("rewrites a canonical eXIf whose CRC is wrong", () => {
    const bad = chunk("eXIf", minimalTiff(true, 3));
    bad[bad.length - 1] = (bad[bad.length - 1] ?? 0) ^ 0xff;
    const r = ok(bytes(PNG_SIG, IHDR, bad, IDAT, IEND), "image/png");
    expect(r.bytes).toEqual(bytes(PNG_SIG, IHDR, chunk("eXIf", minimalTiff(true, 3)), IDAT, IEND));
    expect(r.removed).toEqual(["exif"]);
  });

  it.each([
    ["no Orientation", cameraExif(true, null)],
    ["Orientation 0", tiff(true, [tiffShort(0x0112, 0)], null)],
    ["Orientation 9", tiff(false, [tiffShort(0x0112, 9)], null)],
    ["Orientation as a LONG", tiff(true, [{ tag: 0x0112, type: 4, count: 1, data: [6] }], null)],
    ["a cut TIFF", tiff(true, [tiffShort(0x0112, 6)], null).slice(0, 14)],
    ["an IFD offset past the end", bytes("II*\0", le32(0xfffffff0), le16(1))],
    ["a JPEG-style Exif prefix", bytes("Exif\0\0", cameraExif(false, 6))],
    ["no TIFF", `x\0${SECRET}`],
  ])("drops an eXIf with %s, as before", (_name, data) => {
    const r = ok(bytes(PNG_SIG, IHDR, chunk("eXIf", data), IDAT, IEND), "image/png");
    expect(r.bytes).toEqual(cleanPngFile());
    expect(r.removed).toEqual(["exif"]);
  });

  it("drops an eXIf after IDAT, even with an Orientation", () => {
    const r = ok(bytes(PNG_SIG, IHDR, IDAT, chunk("eXIf", cameraExif(false, 6)), IEND), "image/png");
    expect(r.bytes).toEqual(cleanPngFile());
    expect(r.removed).toEqual(["exif"]);
  });

  it("uses only the first eXIf, and never a legacy exIf or zxIf", () => {
    const exif = (o: number | null): Uint8Array => chunk("eXIf", cameraExif(true, o));
    const two = bytes(PNG_SIG, IHDR, exif(3), exif(6), IDAT, IEND);
    expect(ok(two, "image/png").bytes).toEqual(bytes(PNG_SIG, IHDR, chunk("eXIf", minimalTiff(true, 3)), IDAT, IEND));
    const firstEmpty = bytes(PNG_SIG, IHDR, exif(null), exif(6), IDAT, IEND);
    expect(ok(firstEmpty, "image/png").bytes).toEqual(cleanPngFile());
    for (const legacy of ["exIf", "zxIf"]) {
      const r = ok(bytes(PNG_SIG, IHDR, chunk(legacy, cameraExif(false, 6)), IDAT, IEND), "image/png");
      expect(r.bytes).toEqual(cleanPngFile());
    }
  });

  it("keeps the orientation of a PNG inside an ICO, and leaves a cleaned icon alone", () => {
    const icon = (png: Uint8Array): Uint8Array =>
      bytes(le16(0), le16(1), le16(1), [1, 1, 0, 0], le16(1), le16(32), le32(png.length), le32(22), png);
    const dirty = icon(bytes(PNG_SIG, IHDR, chunk("eXIf", cameraExif(true, 8)), IDAT, IEND));
    const r = ok(dirty, "image/x-icon");
    const clean = icon(bytes(PNG_SIG, IHDR, chunk("eXIf", minimalTiff(true, 8)), IDAT, IEND));
    expect(r.bytes).toEqual(clean);
    expect(r.removed).toEqual(["exif"]);
    expectStable(r.bytes, "image/x-icon");
  });
});

describe("WebP EXIF orientation", () => {
  const ALPHA = 0x10;
  const EXIF_FLAG = 0x08;
  const XMP_FLAG = 0x04;
  const XMP = riffChunk("XMP ", `<x:xmpmeta>${SECRET}</x:xmpmeta>`);

  it.each([
    ["little-endian", true, ""],
    ["big-endian", false, ""],
    ["little-endian with an Exif prefix", true, "Exif\0\0"],
    ["big-endian with an Exif prefix", false, "Exif\0\0"],
  ])("keeps Orientation 6 from a %s EXIF chunk, and nothing else", (_name, le, prefix) => {
    const exif = riffChunk("EXIF", bytes(prefix, cameraExif(le, 6)));
    const input = riff(vp8x(ALPHA | EXIF_FLAG | XMP_FLAG), VP8L, exif, XMP);
    expect(hasSecret(input)).toBe(true);
    const r = ok(input, "image/webp");
    expect(r.bytes).toEqual(riff(vp8x(ALPHA | EXIF_FLAG), VP8L, riffChunk("EXIF", minimalTiff(le, 6))));
    expect(hasSecret(r.bytes)).toBe(false);
    expect(contains(r.bytes, "MAKE")).toBe(false);
    expect(r.removed).toEqual(["exif", "xmp"]);
    expect(webpChunks(r.bytes)).toEqual({ types: ["VP8X", "VP8L", "EXIF"], flags: ALPHA | EXIF_FLAG });
    expectStable(r.bytes, "image/webp");
  });

  it("keeps the EXIF chunk where it was and sets a missing EXIF flag", () => {
    const r = ok(riff(vp8x(0), riffChunk("EXIF", cameraExif(false, 5)), VP8), "image/webp");
    expect(r.bytes).toEqual(riff(vp8x(EXIF_FLAG), riffChunk("EXIF", minimalTiff(false, 5)), VP8));
    expect(r.removed).toEqual(["exif"]);
    // A canonical chunk without its flag: only the flag changes.
    const flagless = riff(vp8x(0), VP8, riffChunk("EXIF", minimalTiff(true, 2)));
    const f = ok(flagless, "image/webp");
    expect(f.bytes).toEqual(riff(vp8x(EXIF_FLAG), VP8, riffChunk("EXIF", minimalTiff(true, 2))));
    expect(f.removed).toEqual(["flags"]);
  });

  it("keeps an EXIF chunk that is canonical already, and reports only what else went", () => {
    const clean = riff(vp8x(EXIF_FLAG), VP8L, riffChunk("EXIF", minimalTiff(false, 6)));
    expect(ok(clean, "image/webp").bytes).toBe(clean);
    const extra = riff(vp8x(EXIF_FLAG), VP8L, riffChunk("EXIF", minimalTiff(false, 6)), riffChunk("ABCD", SECRET));
    const r = ok(extra, "image/webp");
    expect(r.bytes).toEqual(clean);
    expect(r.removed).toEqual(["metadata"]);
  });

  it.each([
    ["no Orientation", cameraExif(true, null)],
    ["Orientation 9", tiff(true, [tiffShort(0x0112, 9)], null)],
    ["a cut TIFF", tiff(false, [tiffShort(0x0112, 6)], null).slice(0, 14)],
    ["only the Exif prefix", bytes("Exif\0\0")],
    ["no TIFF", `SECRET-EXIF`],
  ])("drops an EXIF chunk with %s and clears the flag, as before", (_name, data) => {
    const r = ok(riff(vp8x(ALPHA | EXIF_FLAG), VP8L, riffChunk("EXIF", data)), "image/webp");
    expect(r.bytes).toEqual(riff(vp8x(ALPHA), VP8L));
    expect(r.removed).toEqual(["exif"]);
  });

  it("uses only the first EXIF chunk", () => {
    const exif = (o: number): Uint8Array => riffChunk("EXIF", cameraExif(true, o));
    const two = riff(vp8x(EXIF_FLAG), VP8L, exif(3), exif(6));
    expect(ok(two, "image/webp").bytes).toEqual(riff(vp8x(EXIF_FLAG), VP8L, riffChunk("EXIF", minimalTiff(true, 3))));
    const firstEmpty = riff(vp8x(EXIF_FLAG), VP8L, riffChunk("EXIF", "x"), exif(6));
    expect(ok(firstEmpty, "image/webp").bytes).toEqual(riff(vp8x(0), VP8L));
  });

  it("drops the EXIF of a simple WebP (no VP8X), which has no flag to keep", () => {
    const r = ok(riff(VP8L, riffChunk("EXIF", cameraExif(false, 6))), "image/webp");
    expect(r.bytes).toEqual(riff(VP8L));
    expect(r.removed).toEqual(["exif"]);
  });

  it("keeps the orientation from a last EXIF chunk that lost its pad byte", () => {
    // cameraExif plus one byte is odd-sized; without its pad byte the RIFF still ends inside the file.
    const full = riff(vp8x(EXIF_FLAG), VP8, riffChunk("EXIF", bytes(cameraExif(true, 7), [0])));
    const unpadded = full.slice(0, full.length - 1);
    unpadded.set(le32(unpadded.length - 8), 4);
    const r = ok(unpadded, "image/webp");
    expect(r.bytes).toEqual(riff(vp8x(EXIF_FLAG), VP8, riffChunk("EXIF", minimalTiff(true, 7))));
    expect(webpChunks(r.bytes).types).toEqual(["VP8X", "VP8 ", "EXIF"]);
  });
});
