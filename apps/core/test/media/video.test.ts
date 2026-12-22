import { describe, expect, it } from "vitest";
import { cleanMedia, needsCleaning } from "../../src/media/index.ts";
import {
  CLUSTER_ID,
  EBML_HEADER,
  INFO,
  MDAT_PAYLOAD,
  SECRET,
  SEGMENT_ID,
  TRACKS,
  UNKNOWN_SIZE_8,
  ascii,
  avif,
  box,
  box64,
  bytes,
  clusterBody,
  ebml,
  ftyp,
  fullBox,
  hasSecret,
  indexOf,
  itunesMeta,
  join,
  liveWebm,
  movie,
  same,
  scrubbed,
  tags,
  vint,
  webm,
  xmpUuid,
  type Dual,
} from "./fixtures.ts";
import { topBoxes } from "./walk.ts";

function ok(input: Uint8Array, type: string) {
  const r = cleanMedia(input, type);
  if (!r.ok) throw new Error(`refused: ${r.code} ${r.reason}`);
  return r;
}

function refused(input: Uint8Array, type: string): string {
  const r = cleanMedia(input, type);
  if (r.ok) throw new Error("expected a refusal");
  return r.code;
}

/** Cleans `file.d` and checks it is exactly `file.c`: same size, only the metadata bytes changed. */
function expectClean(file: Dual, type: string, removed: string[]): Uint8Array {
  expect(hasSecret(file.d)).toBe(true);
  const r = ok(file.d, type);
  expect(r.bytes.length).toBe(file.d.length);
  expect(r.bytes).toEqual(file.c);
  expect(hasSecret(r.bytes)).toBe(false);
  expect([...r.removed].sort()).toEqual([...removed].sort());
  // Idempotent: a second pass finds nothing and returns its input.
  const again = ok(r.bytes, type);
  expect(again.bytes).toBe(r.bytes);
  expect(again.removed).toEqual([]);
  return r.bytes;
}

describe("MP4, MOV, 3GP and M4V", () => {
  it("MP4: neutralises udta ©xyz, ©mak, ©mod, loci, XMP_, the track's ©xyz and the Apple location keys", () => {
    const file = join(same(ftyp("isom", "isom", "iso2", "mp41")), box("mdat", MDAT_PAYLOAD), movie());
    const out = expectClean(file, "video/mp4", ["location", "camera", "xmp"]);
    expect(topBoxes(out)).toEqual(["ftyp", "mdat", "moov"]);
    expect(ok(file.d, "video/mp4").format).toBe("mp4");
  });

  it("MOV: moov at the end after a 64-bit mdat, a top-level XMP uuid, and iTunes-style ilst", () => {
    const file = join(
      same(ftyp("qt  ", "qt  ")),
      box("wide"),
      box64("mdat", MDAT_PAYLOAD),
      xmpUuid(),
      box("moov", fullBox("mvhd", 0, new Uint8Array(96)), itunesMeta()),
    );
    expectClean(file, "video/quicktime", ["location", "xmp"]);
    expect(ok(file.d, "video/quicktime").format).toBe("mov");
  });

  it("keeps the 64-bit size of a neutralised box", () => {
    const big = { d: box64("\u00a9xyz", bytes(GPS())).d, c: box64("free", new Uint8Array(GPS().length)).d };
    const file = join(same(ftyp("mp42")), box("moov", box("udta", big)), box("mdat", MDAT_PAYLOAD));
    expectClean(file, "video/mp4", ["location"]);
  });

  it("3GP: neutralises loci and accepts a last mdat of size 0 (to the end of the file)", () => {
    const loci = scrubbed("loci", bytes([0, 0, 0, 0], `home-${SECRET}`));
    const head = join(same(ftyp("3gp4", "3gp4", "isom")), box("moov", box("udta", loci)));
    const tail = bytes([0, 0, 0, 0], "mdat", MDAT_PAYLOAD);
    const file = { d: bytes(head.d, tail), c: bytes(head.c, tail) };
    expectClean(file, "video/3gpp", ["location"]);
    expect(ok(file.d, "video/3gpp").format).toBe("3gp");
  });

  it("M4V: detected by brand, cleaned like MP4", () => {
    const file = join(same(ftyp("M4V ", "M4V ", "mp42")), movie(), box("mdat", MDAT_PAYLOAD));
    expect(ok(file.d, "video/x-m4v").format).toBe("m4v");
    expectClean(file, "video/x-m4v", ["location", "camera", "xmp"]);
  });

  it("returns the same array for a movie without metadata", () => {
    const moov = box("moov", fullBox("mvhd", 0, new Uint8Array(96))).d;
    const clean = bytes(ftyp("isom"), moov, box("mdat", MDAT_PAYLOAD).d);
    expect(ok(clean, "video/mp4").bytes).toBe(clean);
  });

  it("accepts zero padding after the last box", () => {
    const file = join(same(ftyp("isom")), movie(), box("mdat", MDAT_PAYLOAD), same(new Uint8Array(5)));
    expectClean(file, "video/mp4", ["location", "camera", "xmp"]);
  });

  it.each([
    ["no moov", bytes(ftyp("isom"), box("mdat", MDAT_PAYLOAD).d)],
    ["a box past the end", bytes(ftyp("isom"), box("moov").d, [0, 0, 1, 0], "mdat", MDAT_PAYLOAD)],
    ["a child box past its parent", bytes(ftyp("isom"), [0, 0, 0, 16], "moov", [0, 0, 0, 64], "udta")],
    ["a size below the header", bytes(ftyp("isom"), box("moov").d, [0, 0, 0, 4], "free")],
    ["size 0 inside a container", bytes(ftyp("isom"), [0, 0, 0, 16], "moov", [0, 0, 0, 0], "udta")],
    ["garbage after the last box", bytes(ftyp("isom"), box("moov").d, [1, 2, 3])],
    [
      "two keys boxes in one meta",
      bytes(ftyp("isom"), box("moov", box("meta", box("hdlr", new Uint8Array(17)), box("keys"), box("keys"))).d),
    ],
  ])("refuses %s", (_name, input) => {
    expect(refused(input, "video/mp4")).toBe("unparseable");
  });

  it("refuses boxes nested deeper than the bound", () => {
    let inner = box("udta", box("\u00a9xyz", "x"));
    for (let i = 0; i < 20; i++) inner = box("udta", inner);
    expect(refused(bytes(ftyp("isom"), box("moov", inner).d), "video/mp4")).toBe("unparseable");
  });
});

describe("AVIF", () => {
  it("blanks the Exif item to an empty TIFF and zeroes the XMP item in place (iloc v0, mdat)", () => {
    const file = avif();
    const out = expectClean(file, "image/avif", ["exif", "xmp"]);
    expect(topBoxes(out)).toEqual(["ftyp", "meta", "mdat"]);
    expect(ok(file.d, "image/avif").format).toBe("avif");
  });

  it("finds the Exif item in idat (iloc v1, construction method 1)", () => {
    expectClean(avif({ ilocVersion: 1, exifInIdat: true }), "image/avif", ["exif", "xmp"]);
  });

  it("reads iloc v2 with 32-bit item ids and infe v3", () => {
    expectClean(avif({ ilocVersion: 2 }), "image/avif", ["exif", "xmp"]);
  });

  it("blanks an Exif item split over two extents", () => {
    expectClean(avif({ splitExif: 7 }), "image/avif", ["exif", "xmp"]);
  });

  it("takes mif1 with an avif compatible brand for AVIF, even past byte 64", () => {
    const brands = ["mif1", "miaf", ...Array.from({ length: 12 }, (_, i) => `xx${10 + i}`), "avif"];
    const file = avif({ major: "mif1", brands });
    expect(indexOf(file.d, ascii("avif"))).toBeGreaterThan(64);
    expect(ok(file.d, "image/avif").format).toBe("avif");
    expect(needsCleaning(file.d.subarray(0, 64), "application/octet-stream")).toBe(true);
    // Without the avif brand the same file is HEIF, which is refused.
    expect(refused(avif({ major: "mif1", brands: ["mif1", "miaf"] }).d, "image/avif")).toBe("heif");
  });

  it.each([
    ["construction method 2 (item)", { ilocVersion: 1 as const, constructionMethod: 2 }],
    ["an external data reference", { dataReference: 1 }],
    ["an Exif extent past the end", { exifOffsetDelta: 100_000 }],
    ["an Exif extent of length 0 (to the end)", { exifLengthZero: true }],
    ["the Exif extent repeated past the file size", { exifRepeat: 40 }],
  ])("refuses %s", (_name, o) => {
    expect(refused(avif(o).d, "image/avif")).toBe("unparseable");
  });

  it("lets only the major brand say audio, so needsCleaning never streams a later-branded AVIF", () => {
    const brands = ["M4A ", ...Array.from({ length: 12 }, (_, i) => `xx${10 + i}`), "avif"];
    const file = avif({ major: "zzzz", brands });
    expect(needsCleaning(file.d.subarray(0, 64), "audio/mp4")).toBe(true);
    expect(ok(file.d, "audio/mp4").format).toBe("avif");
  });

  it("refuses an AVIF without meta", () => {
    expect(refused(bytes(ftyp("avif", "avif"), box("mdat", MDAT_PAYLOAD).d), "image/avif")).toBe("unparseable");
  });
});

describe("WebM", () => {
  it("turns Tags into a Void of the same size (known-size Segment)", () => {
    expectClean(webm(), "video/webm", ["tags"]);
    expect(ok(webm().d, "video/webm").format).toBe("webm");
  });

  it("uses an 8-byte Void size when the Tags size field is long", () => {
    expectClean(webm(6), "video/webm", ["tags"]);
  });

  it("walks a MediaRecorder file: unknown-size Segment and Clusters, Tags at the end", () => {
    expectClean(liveWebm(), "video/webm", ["tags"]);
  });

  it("cleans an audio WebM too (the bytes decide, not the type)", () => {
    expectClean(webm(), "audio/webm", ["tags"]);
  });

  it("returns the same array without Tags", () => {
    const body = bytes(INFO, TRACKS, ebml(CLUSTER_ID, clusterBody()));
    const clean = bytes(EBML_HEADER, SEGMENT_ID, vint(body.length, 8), body);
    expect(ok(clean, "video/webm").bytes).toBe(clean);
  });

  it.each([
    ["Tags of unknown size", bytes(EBML_HEADER, SEGMENT_ID, UNKNOWN_SIZE_8, INFO, [0x12, 0x54, 0xc3, 0x67], [0xff])],
    ["no Segment", EBML_HEADER],
    ["a Segment past the end", bytes(EBML_HEADER, SEGMENT_ID, vint(500, 8), INFO)],
    ["a child past the Segment", bytes(EBML_HEADER, SEGMENT_ID, vint(4, 8), INFO)],
    ["something other than a Segment on top", bytes(EBML_HEADER, INFO)],
    [
      "an unknown-size element that is not a Cluster",
      bytes(EBML_HEADER, SEGMENT_ID, UNKNOWN_SIZE_8, [0x15, 0x49, 0xa9, 0x66, 0xff]),
    ],
    ["a size vint of 9 bytes", bytes(EBML_HEADER, SEGMENT_ID, [0x00, 1, 2, 3, 4, 5, 6, 7, 8])],
  ])("refuses %s", (_name, input) => {
    expect(refused(input, "video/webm")).toBe("unparseable");
  });

  it("Tags fixture really holds the location", () => {
    expect(hasSecret(tags().d)).toBe(true);
  });
});

function GPS(): Uint8Array {
  return bytes("+48.6833+021.9000/", SECRET);
}
