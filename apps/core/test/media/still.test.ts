import { describe, expect, it } from "vitest";
import { cleanMedia } from "../../src/media/index.ts";
import {
  GCE,
  GIF_HEAD,
  GIF_IMAGE,
  ICCP,
  IDAT,
  IEND,
  IHDR,
  NETSCAPE,
  PNG_SIG,
  SECRET,
  VP8,
  VP8L,
  be16,
  bytes,
  cameraExif,
  chunk,
  cleanPngFile,
  dirtyPng,
  gifComment,
  gifXmp,
  hasSecret,
  le16,
  le32,
  minimalTiff,
  riff,
  riffChunk,
  vp8x,
} from "./fixtures.ts";
import { gifBlocks, pngChunks, webpChunks } from "./walk.ts";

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

describe("PNG", () => {
  it("drops tEXt, zTXt, iTXt, tIME, caBX, bytes after IEND and eXIf but its orientation; keeps iCCP and APNG", () => {
    const { d, c } = dirtyPng();
    expect(hasSecret(d)).toBe(true);
    const r = ok(d, "image/png");
    expect(r.format).toBe("png");
    expect(r.bytes).toEqual(c);
    expect(hasSecret(r.bytes)).toBe(false);
    expect(r.removed).toEqual(["exif", "text", "time", "c2pa", "trailer"]);
    expect(pngChunks(r.bytes)).toEqual(["IHDR", "iCCP", "eXIf", "acTL", "fcTL", "IDAT", "fdAT", "IEND"]);
  });

  it.each(["eXIf", "tEXt", "zTXt", "iTXt", "tIME"])("drops a lone %s chunk", (type) => {
    const r = ok(bytes(PNG_SIG, IHDR, chunk(type, `x\0${SECRET}`), IDAT, IEND), "image/png");
    expect(r.bytes).toEqual(cleanPngFile());
  });

  it("returns the same array for a clean file and is idempotent", () => {
    const clean = bytes(PNG_SIG, IHDR, ICCP, IDAT, IEND);
    expect(ok(clean, "image/png").bytes).toBe(clean);
    const once = ok(dirtyPng().d, "image/png");
    expect(ok(once.bytes, "image/png").bytes).toBe(once.bytes);
  });

  it.each([
    ["no IEND", bytes(PNG_SIG, IHDR, IDAT)],
    ["a first chunk other than IHDR", bytes(PNG_SIG, IDAT, IHDR, IEND)],
    ["a chunk past the end", bytes(PNG_SIG, IHDR, [0, 0, 1, 0], "tEXt", "abc")],
    ["a chunk type that is not letters", bytes(PNG_SIG, IHDR, chunk("t3Xt", "x"), IEND)],
  ])("refuses %s", (_name, input) => {
    expect(refused(input, "image/png")).toBe("unparseable");
  });
});

describe("WebP", () => {
  const ICC_CHUNK = riffChunk("ICCP", "KEEP-ICC");
  const ALPHA = 0x10;
  const ICC_FLAG = 0x20;

  it("drops XMP and EXIF but its orientation, clears the XMP flag and rewrites the RIFF size", () => {
    const exif = riffChunk("EXIF", bytes("Exif\0\0", cameraExif(true, 6), [0]));
    const xmp = riffChunk("XMP ", `<x:xmpmeta>${SECRET}</x:xmpmeta>`);
    const input = riff(vp8x(ICC_FLAG | ALPHA | 0x08 | 0x04), ICC_CHUNK, VP8L, exif, xmp);
    const r = ok(input, "image/webp");
    expect(r.format).toBe("webp");
    const kept = riffChunk("EXIF", minimalTiff(true, 6));
    expect(r.bytes).toEqual(riff(vp8x(ICC_FLAG | ALPHA | 0x08), ICC_CHUNK, VP8L, kept));
    expect(hasSecret(r.bytes)).toBe(false);
    expect(r.removed).toEqual(["exif", "xmp"]);
    expect(webpChunks(r.bytes)).toEqual({ types: ["VP8X", "ICCP", "VP8L", "EXIF"], flags: ICC_FLAG | ALPHA | 0x08 });
  });

  it("drops a C2PA chunk and bytes after the RIFF end", () => {
    const input = bytes(riff(vp8x(0), VP8, riffChunk("C2PA", SECRET)), `${SECRET}-AFTER`);
    const r = ok(input, "image/webp");
    expect(r.bytes).toEqual(riff(vp8x(0), VP8));
    expect(r.removed).toEqual(["c2pa", "trailer"]);
  });

  it("clears stale EXIF and XMP flags that point at no chunk", () => {
    const r = ok(riff(vp8x(0x08 | 0x04), VP8L), "image/webp");
    expect(r.bytes).toEqual(riff(vp8x(0), VP8L));
  });

  it("accepts a last chunk without its pad byte and writes the pad", () => {
    const exif = riffChunk("EXIF", "SECRET-EXIF");
    const full = riff(vp8x(0x08), VP8, exif);
    // Drop the pad byte of the odd-sized EXIF chunk and fix the RIFF size to match.
    const unpadded = full.slice(0, full.length - 1);
    unpadded.set(le32(unpadded.length - 8), 4);
    expect(ok(unpadded, "image/webp").bytes).toEqual(riff(vp8x(0), VP8));
  });

  it("returns the same array for a simple VP8 file", () => {
    const simple = riff(VP8);
    expect(ok(simple, "image/webp").bytes).toBe(simple);
  });

  it.each([
    ["a RIFF size past the end", bytes("RIFF", le32(400), "WEBP", VP8)],
    ["a chunk past the RIFF end", bytes("RIFF", le32(20), "WEBP", "VP8 ", le32(100), [1, 2, 3, 4, 5, 6, 7, 8])],
    ["VP8X not first", riff(VP8, vp8x(0))],
    ["no image chunk", riff(vp8x(0), riffChunk("EXIF", "x"))],
  ])("refuses %s", (_name, input) => {
    expect(refused(input, "image/webp")).toBe("unparseable");
  });
});

describe("GIF", () => {
  it("drops comments and XMP, keeps NETSCAPE2.0 and the frames, and drops bytes after the trailer", () => {
    const input = bytes(
      GIF_HEAD,
      NETSCAPE,
      gifComment(`${SECRET}-COMMENT`),
      gifXmp(`<x:xmpmeta xmlns:x="adobe:ns:meta/">${SECRET}-XMP</x:xmpmeta>`),
      GCE,
      GIF_IMAGE,
      GCE,
      GIF_IMAGE,
      [0x3b],
      `${SECRET}-AFTER`,
    );
    const r = ok(input, "image/gif");
    expect(r.format).toBe("gif");
    expect(r.bytes).toEqual(bytes(GIF_HEAD, NETSCAPE, GCE, GIF_IMAGE, GCE, GIF_IMAGE, [0x3b]));
    expect(hasSecret(r.bytes)).toBe(false);
    expect(r.removed).toEqual(["comment", "xmp", "trailer"]);
    expect(gifBlocks(r.bytes)).toEqual(["ext:ff:NETSCAPE2.0", "ext:f9", "image", "ext:f9", "image", "trailer"]);
  });

  it("walks a GIF87a without a global color table and returns it unchanged", () => {
    const gif87 = bytes("GIF87a", le16(1), le16(1), [0, 0, 0], GIF_IMAGE, [0x3b]);
    expect(ok(gif87, "image/gif").bytes).toBe(gif87);
  });

  it("keeps a local color table and an unknown application extension", () => {
    const local = bytes([0x2c], le16(0), le16(0), le16(1), le16(1), [0x80], [1, 2, 3, 4, 5, 6], [2, 1, 0, 0]);
    const app = bytes([0x21, 0xff, 11], "ICCRGBG1012", [3, 9, 9, 9, 0]);
    const input = bytes(GIF_HEAD, app, local, [0x3b]);
    expect(ok(input, "image/gif").bytes).toBe(input);
  });

  it.each([
    ["no trailer", bytes(GIF_HEAD, GIF_IMAGE)],
    ["a cut sub-block chain", bytes(GIF_HEAD, [0x21, 0xfe, 40], "abc")],
    ["an unknown block", bytes(GIF_HEAD, [0x99], GIF_IMAGE, [0x3b])],
    ["no image", bytes(GIF_HEAD, gifComment("x"), [0x3b])],
  ])("refuses %s", (_name, input) => {
    expect(refused(input, "image/gif")).toBe("unparseable");
  });
});

describe("BMP and ICO", () => {
  const bmp = (): Uint8Array => {
    const pixels = [0, 0, 255, 0];
    const dib = bytes(le32(40), le32(1), le32(1), le16(1), le16(32), le32(0), le32(4), new Uint8Array(16));
    return bytes("BM", le32(14 + 40 + 4), [0, 0, 0, 0], le32(54), dib, pixels);
  };

  it("passes a well-formed BMP unchanged and refuses one whose pixels lie past the end", () => {
    const b = bmp();
    const r = ok(b, "image/bmp");
    expect(r.bytes).toBe(b);
    expect(r.format).toBe("bmp");
    const broken = b.slice();
    broken.set(le32(4000), 10);
    expect(refused(broken, "image/bmp")).toBe("unparseable");
  });

  const icon = (images: Uint8Array[]): Uint8Array => {
    let at = 6 + 16 * images.length;
    const dir = images.map((img) => {
      const e = bytes([1, 1, 0, 0], le16(1), le16(32), le32(img.length), le32(at));
      at += img.length;
      return e;
    });
    return bytes(le16(0), le16(1), le16(images.length), ...dir, ...images);
  };

  it("cleans an icon's embedded PNG and rewrites the directory", () => {
    const dib = bmp().subarray(14);
    const dirty = bytes(PNG_SIG, IHDR, chunk("tEXt", `Comment\0${SECRET}`), IDAT, IEND);
    const r = ok(icon([dib, dirty]), "image/x-icon");
    expect(r.format).toBe("ico");
    expect(r.bytes).toEqual(icon([dib, cleanPngFile()]));
    expect(r.removed).toEqual(["text"]);
  });

  it("returns an icon without metadata unchanged and refuses an entry past the end", () => {
    const clean = icon([cleanPngFile()]);
    expect(ok(clean, "image/x-icon").bytes).toBe(clean);
    const broken = clean.slice();
    broken.set(le32(9999), 6 + 12);
    expect(refused(broken, "image/x-icon")).toBe("unparseable");
  });

  it("does not take a text file that starts with BM for a bitmap", () => {
    const text = bytes("BMW owners club, est. 1979\n", be16(0));
    expect(ok(text, "text/plain").bytes).toBe(text);
    expect(ok(text, "text/plain").format).toBeNull();
  });
});
