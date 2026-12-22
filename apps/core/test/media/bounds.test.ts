// Hostile shapes (review findings): files made of many tiny metadata units must be refused before they cost more
// memory than a Worker has, a zero-width `iloc` must not spin, and metadata chunks the old denylists did not name
// (PNG exIf and zxIf, GIF 8BIM, unknown WebP chunks, a compressed QuickTime header) must not pass.

import { describe, expect, it } from "vitest";
import { MAX_UNITS } from "../../src/media/bytes.ts";
import { sniff } from "../../src/media/detect.ts";
import { cleanMedia } from "../../src/media/index.ts";
import {
  APP0,
  EOI,
  GIF_HEAD,
  GIF_IMAGE,
  GPS_TEXT,
  IDAT,
  IEND,
  IHDR,
  NETSCAPE,
  PNG_SIG,
  SECRET,
  SOI,
  VP8L,
  ascii,
  be16,
  be32,
  box,
  bytes,
  cameraExif,
  chunk,
  contains,
  fullBox,
  ftyp,
  hasSecret,
  jpegFrame,
  le16,
  le32,
  movie,
  riff,
  riffChunk,
  vp8x,
  zeros,
} from "./fixtures.ts";

const MANY = MAX_UNITS + 1;

function repeat(unit: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(unit.length * n);
  for (let i = 0; i < n; i++) out.set(unit, i * unit.length);
  return out;
}

function refused(file: Uint8Array, type: string): string {
  const r = cleanMedia(file, type);
  if (r.ok) throw new Error(`expected a refusal, got ${r.format} with ${r.removed.join(",")}`);
  return r.code;
}

describe("unit caps", () => {
  it("refuses a JPEG of more than MAX_UNITS empty comments, and cleans one with fewer", () => {
    const com = Uint8Array.from([0xff, 0xfe, 0x00, 0x02]);
    expect(refused(bytes(SOI, repeat(com, MANY), jpegFrame(), EOI), "image/jpeg")).toBe("unparseable");
    const few = cleanMedia(bytes(SOI, APP0, repeat(com, 100), jpegFrame(), EOI), "image/jpeg");
    expect(few).toMatchObject({ ok: true, removed: ["comment"] });
    expect(few.ok && few.bytes).toEqual(bytes(SOI, APP0, jpegFrame(), EOI));
  });

  it("keeps no empty piece between back-to-back drops", () => {
    // Alternating kept and dropped segments still come out as one copy of the kept bytes.
    const icc = (n: number): Uint8Array => bytes([0xff, 0xe2], be16(2 + 14), "ICC_PROFILE\0", [n, 9]);
    const com = Uint8Array.from([0xff, 0xfe, 0x00, 0x02]);
    const parts: Uint8Array[] = [];
    const kept: Uint8Array[] = [];
    for (let i = 1; i <= 9; i++) parts.push(icc(i), com, com), kept.push(icc(i));
    const r = cleanMedia(bytes(SOI, APP0, ...parts, jpegFrame(), EOI), "image/jpeg");
    expect(r.ok && r.bytes).toEqual(bytes(SOI, APP0, ...kept, jpegFrame(), EOI));
  });

  it("refuses a GIF of more than MAX_UNITS empty comments", () => {
    const comment = Uint8Array.from([0x21, 0xfe, 0x00]);
    expect(refused(bytes(GIF_HEAD, repeat(comment, MANY), GIF_IMAGE, [0x3b]), "image/gif")).toBe("unparseable");
  });

  it("refuses a PNG of more than MAX_UNITS tiny text chunks", () => {
    expect(refused(bytes(PNG_SIG, IHDR, repeat(chunk("tEXt", ""), MANY), IDAT, IEND), "image/png")).toBe("unparseable");
  });

  it("refuses a WebP of more than MAX_UNITS tiny unknown chunks", () => {
    expect(refused(riff(vp8x(0), repeat(riffChunk("ABCD", ""), MANY), VP8L), "image/webp")).toBe("unparseable");
  });

  it("counts a rewritten Exif chunk as a unit: a kept orientation does not lift the cap", () => {
    const pngExif = chunk("eXIf", cameraExif(true, 6));
    const png = bytes(PNG_SIG, IHDR, pngExif, repeat(chunk("eXIf", ""), MAX_UNITS - 1), IDAT, IEND);
    expect(cleanMedia(png, "image/png")).toMatchObject({ ok: true, removed: ["exif"] });
    expect(refused(bytes(PNG_SIG, IHDR, pngExif, repeat(chunk("eXIf", ""), MAX_UNITS), IDAT, IEND), "image/png")).toBe(
      "unparseable",
    );
    const webpExif = riffChunk("EXIF", cameraExif(false, 6));
    const webp = riff(vp8x(8), VP8L, webpExif, repeat(riffChunk("EXIF", ""), MAX_UNITS));
    expect(refused(webp, "image/webp")).toBe("unparseable");
  });

  it("refuses an MP4 whose udta holds more than MAX_UNITS empty location boxes", () => {
    const xyz = bytes(be32(8), [0xa9], "xyz");
    const file = bytes(ftyp("isom", "isom"), box("moov", box("udta", repeat(xyz, MANY))).d);
    expect(refused(file, "video/mp4")).toBe("unparseable");
  });

  it("reads at most 64 brands of an ftyp box of any size", () => {
    const brands = Array.from({ length: 70 }, () => "abcd");
    expect(sniff(ftyp("abcd", ...brands.slice(0, 10), "avif"))).toBe("avif");
    expect(sniff(ftyp("abcd", ...brands, "avif"))).toBe("isobmff");
    // One ftyp box the size of the file: answered from its first brands, without a list of millions.
    const big = new Uint8Array(8 * 1024 * 1024);
    big.set([...be32(big.length), ...ascii("ftyp"), ...ascii("xxxx")]);
    big.fill(0x61, 16);
    const started = performance.now();
    expect(refused(big, "video/mp4")).toBe("unparseable");
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("ICO", () => {
  const icon = (entries: { offset: number; size: number }[], body: Uint8Array): Uint8Array => {
    const dirEnd = 6 + 16 * entries.length;
    const dir = bytes([0, 0], le16(1), le16(entries.length));
    const rows = entries.map((e) => bytes([1, 1, 0, 0], le16(1), le16(32), le32(e.size), le32(dirEnd + e.offset)));
    return bytes(dir, ...rows, body);
  };
  const png = bytes(PNG_SIG, IHDR, chunk("tEXt", `GPS\0${GPS_TEXT}`), IDAT, IEND);

  it("cleans an image that many entries share once, and keeps one copy", () => {
    const entries = Array.from({ length: 20 }, () => ({ offset: 0, size: png.length }));
    const r = cleanMedia(icon(entries, png), "image/x-icon");
    expect(r).toMatchObject({ ok: true, format: "ico", removed: ["text"] });
    expect(r.ok && hasSecret(r.bytes)).toBe(false);
    expect(r.ok && r.bytes.length).toBeLessThan(6 + 16 * 20 + png.length);
  });

  it("refuses images that overlap without being the same", () => {
    const file = icon(
      [
        { offset: 0, size: png.length },
        { offset: 8, size: png.length - 8 },
      ],
      png,
    );
    expect(refused(file, "image/x-icon")).toBe("unparseable");
  });
});

describe("iloc", () => {
  it("skips the extents of other items in one step (zero-width fields)", () => {
    // iloc version 2, all field widths 0: each item is 10 bytes and claims 65,535 extents.
    const items = 20_000;
    const body = new Uint8Array(4 + 2 + 4 + items * 10);
    body.set([2, 0, 0, 0, 0, 0, ...be32(items)]);
    for (let i = 0; i < items; i++) body.set([...be32(1000 + i), 0, 0, 0, 0, 0xff, 0xff], 10 + i * 10);
    const infe = fullBox("infe", 2, be16(1), be16(0), "Exif", [0]);
    const meta = fullBox(
      "meta",
      0,
      box("hdlr", zeros(8), "pict", zeros(12), [0]),
      fullBox("iinf", 0, be16(1), infe),
      box("iloc", body),
    );
    const file = bytes(ftyp("avif", "avif", "mif1"), meta.d);
    const started = performance.now();
    cleanMedia(file, "image/avif");
    expect(performance.now() - started).toBeLessThan(200);
  });
});

describe("allowlists", () => {
  it.each(["exIf", "zxIf", "abCd"])("drops the PNG ancillary chunk %s", (type) => {
    const r = cleanMedia(bytes(PNG_SIG, IHDR, chunk(type, `GPS ${GPS_TEXT}`), IDAT, IEND), "image/png");
    expect(r.ok).toBe(true);
    expect(r.ok && contains(r.bytes, SECRET)).toBe(false);
    expect(r.ok && r.bytes).toEqual(bytes(PNG_SIG, IHDR, IDAT, IEND));
  });

  it("keeps the PNG chunks that describe pixels, and refuses an unknown critical chunk", () => {
    const kept = bytes(PNG_SIG, IHDR, chunk("gAMA", bytes(be32(45455))), chunk("pHYs", zeros(9)), IDAT, IEND);
    expect(cleanMedia(kept, "image/png")).toMatchObject({ ok: true, removed: [] });
    expect(refused(bytes(PNG_SIG, IHDR, chunk("ABCD", "x"), IDAT, IEND), "image/png")).toBe("unparseable");
  });

  it("drops a GIF application extension that is not looping or colour (ImageMagick 8BIM)", () => {
    const mgk = bytes([0x21, 0xff, 11], "MGK8BIM0000", [GPS_TEXT.length], GPS_TEXT, [0]);
    const r = cleanMedia(bytes(GIF_HEAD, NETSCAPE, mgk, GIF_IMAGE, [0x3b]), "image/gif");
    expect(r).toMatchObject({ ok: true, removed: ["app"] });
    expect(r.ok && r.bytes).toEqual(bytes(GIF_HEAD, NETSCAPE, GIF_IMAGE, [0x3b]));
  });

  it("drops an unknown WebP chunk and pads a kept last chunk that lost its pad byte", () => {
    const r = cleanMedia(riff(vp8x(0), riffChunk("ABCD", GPS_TEXT), VP8L), "image/webp");
    expect(r).toMatchObject({ ok: true, removed: ["metadata"] });
    expect(r.ok && r.bytes).toEqual(riff(vp8x(0), VP8L));
    // VP8L is odd-sized; without its pad byte the RIFF still ends inside the file.
    const unpadded = riff(vp8x(0), riffChunk("ABCD", "x"), VP8L).slice(0, -1);
    new DataView(unpadded.buffer).setUint32(4, unpadded.length - 8, true);
    const p = cleanMedia(unpadded, "image/webp");
    expect(p.ok && p.bytes).toEqual(riff(vp8x(0), VP8L));
  });

  it("refuses a QuickTime movie with a compressed header (cmov)", () => {
    const file = bytes(ftyp("qt  ", "qt  "), box("moov", box("cmov", box("dcom", "zlib"), box("cmvd", zeros(8)))).d);
    expect(refused(file, "video/quicktime")).toBe("unparseable");
    expect(cleanMedia(bytes(ftyp("qt  ", "qt  "), movie().d), "video/quicktime").ok).toBe(true);
  });
});
