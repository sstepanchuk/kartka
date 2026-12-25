import { describe, expect, it } from "vitest";
import { cleanMedia } from "../../src/media/index.ts";
import {
  ADOBE,
  APP0,
  C2PA_APP11,
  COM,
  EOI,
  ICC,
  IPTC,
  MPF,
  SOI,
  XMP_APP1,
  XMP_EXT_APP1,
  bytes,
  cameraExif,
  exifApp1,
  hasSecret,
  jpegFrame,
  minimalExif,
  seg,
  tiff,
  tiffShort,
} from "./fixtures.ts";
import { jpegSegments } from "./walk.ts";

function ok(input: Uint8Array, type = "image/jpeg") {
  const r = cleanMedia(input, type);
  if (!r.ok) throw new Error(`refused: ${r.code} ${r.reason}`);
  return r;
}

describe("JPEG", () => {
  it("drops Exif, XMP, IPTC, MPF, COM and the second image; keeps APP0, ICC, Adobe and Orientation (II)", () => {
    const second = bytes(SOI, exifApp1(cameraExif(true, 3)), jpegFrame(), EOI);
    const frame = jpegFrame();
    const input = bytes(
      SOI,
      APP0,
      exifApp1(cameraExif(true, 6)),
      XMP_APP1,
      XMP_EXT_APP1,
      ICC,
      MPF,
      IPTC,
      ADOBE,
      COM,
      frame,
      EOI,
      second,
    );
    expect(hasSecret(input)).toBe(true);
    const r = ok(input);
    expect(r.format).toBe("jpeg");
    expect(r.bytes).toEqual(bytes(SOI, APP0, minimalExif(true, 6), ICC, ADOBE, frame, EOI));
    expect(hasSecret(r.bytes)).toBe(false);
    expect(r.removed).toEqual(["exif", "xmp", "mpf", "iptc", "comment", "trailer"]);
    expect(jpegSegments(r.bytes)).toEqual([
      "d8",
      "e0:JFIF",
      "e1:Exif",
      "e2:ICC_",
      "ee:Adob",
      "db",
      "c0",
      "c4",
      "da",
      "d9",
    ]);
  });

  it("keeps Orientation in big-endian Exif and writes it after SOI when there is no APP0", () => {
    const input = bytes(SOI, exifApp1(cameraExif(false, 8)), jpegFrame(), EOI);
    const r = ok(input);
    expect(r.bytes).toEqual(bytes(SOI, minimalExif(false, 8), jpegFrame(), EOI));
    expect(r.removed).toEqual(["exif"]);
  });

  it("puts the Orientation after APP0 even when the Exif came first", () => {
    const r = ok(bytes(SOI, exifApp1(cameraExif(true, 6)), APP0, jpegFrame(), EOI));
    expect(r.bytes).toEqual(bytes(SOI, APP0, minimalExif(true, 6), jpegFrame(), EOI));
  });

  it("writes no Exif when the original had no Orientation", () => {
    const r = ok(bytes(SOI, APP0, exifApp1(cameraExif(true, null)), jpegFrame(), EOI));
    expect(r.bytes).toEqual(bytes(SOI, APP0, jpegFrame(), EOI));
  });

  it("drops an Exif that does not parse whole, and writes no Orientation from it", () => {
    const broken = exifApp1(bytes("II*\0", [0xff, 0xff, 0, 0], "SECRET"));
    expect(ok(bytes(SOI, APP0, broken, jpegFrame(), EOI)).bytes).toEqual(bytes(SOI, APP0, jpegFrame(), EOI));
    // IFD0 claims more entries than fit.
    const short = exifApp1(tiff(true, [tiffShort(0x0112, 6)], null).slice(0, 14));
    expect(ok(bytes(SOI, APP0, short, jpegFrame(), EOI)).bytes).toEqual(bytes(SOI, APP0, jpegFrame(), EOI));
  });

  it("ignores an Orientation outside 1-8 and uses only the first Exif", () => {
    const bad = exifApp1(tiff(true, [tiffShort(0x0112, 9)], null));
    expect(ok(bytes(SOI, APP0, bad, jpegFrame(), EOI)).bytes).toEqual(bytes(SOI, APP0, jpegFrame(), EOI));
    const two = bytes(SOI, APP0, exifApp1(cameraExif(true, 3)), exifApp1(cameraExif(true, 6)), jpegFrame(), EOI);
    expect(ok(two).bytes).toEqual(bytes(SOI, APP0, minimalExif(true, 3), jpegFrame(), EOI));
  });

  it("drops every other APPn (C2PA in APP11, APP3) and keeps a progressive file's scans", () => {
    const app3 = seg(0xe3, "META-SECRET");
    const frame = jpegFrame(true);
    const r = ok(bytes(SOI, APP0, app3, C2PA_APP11, frame, EOI));
    expect(r.bytes).toEqual(bytes(SOI, APP0, frame, EOI));
    expect(r.removed).toEqual(["app3", "app11"]);
    expect(jpegSegments(r.bytes)).toEqual(["d8", "e0:JFIF", "db", "c2", "c4", "da", "c4", "da", "d9"]);
  });

  it("returns the same array when there is nothing to remove, and is idempotent", () => {
    const clean = bytes(SOI, APP0, ICC, jpegFrame(), EOI);
    const r = ok(clean);
    expect(r.bytes).toBe(clean);
    expect(r.removed).toEqual([]);
    const once = ok(bytes(SOI, APP0, exifApp1(cameraExif(false, 6)), COM, jpegFrame(), EOI));
    const twice = ok(once.bytes);
    expect(twice.bytes).toBe(once.bytes);
    expect(twice.removed).toEqual([]);
  });

  it("accepts fill bytes before a marker", () => {
    const input = bytes(SOI, [0xff, 0xff], APP0, COM, jpegFrame(), EOI);
    expect(ok(input).bytes).toEqual(bytes(SOI, [0xff, 0xff], APP0, jpegFrame(), EOI));
  });

  it.each([
    ["no EOI", bytes(SOI, APP0, COM, jpegFrame())],
    ["no scan", bytes(SOI, APP0, COM, EOI)],
    ["a segment past the end", bytes(SOI, APP0, [0xff, 0xe1, 0x40, 0x00], "Exif\0\0")],
    ["a segment length below 2", bytes(SOI, [0xff, 0xe1, 0x00, 0x01], jpegFrame(), EOI)],
    ["a second SOI", bytes(SOI, APP0, SOI, jpegFrame(), EOI)],
    ["garbage instead of a marker", bytes(SOI, APP0, [0x12, 0x34], jpegFrame(), EOI)],
    ["only the magic", bytes([0xff, 0xd8, 0xff])],
  ])("refuses %s", (_name, input) => {
    const r = cleanMedia(input, "image/jpeg");
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).toBe("unparseable");
      expect(r.reason).toContain("JPEG");
    }
  });
});
