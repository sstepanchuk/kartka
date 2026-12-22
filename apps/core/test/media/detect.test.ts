import { describe, expect, it } from "vitest";
import { cleanMedia, needsCleaning } from "../../src/media/index.ts";
import {
  APP0,
  EOI,
  MDAT_PAYLOAD,
  SOI,
  box,
  bytes,
  cleanPngFile,
  ftyp,
  hasSecret,
  jpegFrame,
  movie,
  riff,
  VP8,
} from "./fixtures.ts";

const JPEG = (): Uint8Array => bytes(SOI, APP0, jpegFrame(), EOI);
const MP4 = (): Uint8Array => bytes(ftyp("isom"), movie().d, box("mdat", MDAT_PAYLOAD).d);

function refusal(input: Uint8Array, type: string): { code: string; reason: string } {
  const r = cleanMedia(input, type);
  if (r.ok) throw new Error("expected a refusal");
  return { code: r.code, reason: r.reason };
}

describe("refusals", () => {
  it.each([
    ["heic major brand", ftyp("heic", "mif1", "heic")],
    ["heix", ftyp("heix", "mif1")],
    ["hevc sequence", ftyp("hevc", "msf1")],
    ["mif1 without avif", ftyp("mif1", "mif1", "miaf")],
    ["msf1 without avif", ftyp("msf1", "msf1")],
  ])("refuses HEIF (%s) with the convert-to-JPEG hint, whatever the type", (_name, head) => {
    for (const type of ["image/heic", "image/jpeg", "application/octet-stream", "video/mp4"]) {
      const r = refusal(bytes(head, box("meta").d), type);
      expect(r.code).toBe("heif");
      expect(r.reason).toContain("JPEG at full size");
    }
  });

  it.each([
    ["TIFF II", bytes("II*\0", [8, 0, 0, 0, 0, 0])],
    ["TIFF MM", bytes("MM\0*", [0, 0, 0, 8, 0, 0])],
    ["BigTIFF", bytes("II+\0", [8, 0, 0, 0])],
    ["JPEG XL codestream", bytes([0xff, 0x0a, 0xfa, 0x7f])],
    ["JPEG XL container", bytes([0, 0, 0, 0x0c], "JXL ", [0x0d, 0x0a, 0x87, 0x0a])],
  ])("refuses %s as unsupported", (_name, input) => {
    expect(refusal(input, "application/octet-stream").code).toBe("unsupported");
    expect(refusal(input, "image/png").code).toBe("unsupported");
  });

  it("refuses image bytes under a video path and video bytes under an image path", () => {
    const a = refusal(JPEG(), "video/mp4");
    expect(a.code).toBe("mismatch");
    expect(a.reason).toContain("JPEG");
    expect(refusal(MP4(), "image/jpeg").code).toBe("mismatch");
    expect(refusal(cleanPngFile(), "video/webm").code).toBe("mismatch");
  });

  it("refuses an image or video type whose bytes are no known format", () => {
    const text = bytes("hello, world\n");
    const img = refusal(text, "image/png");
    expect(img.code).toBe("unparseable");
    expect(img.reason).toContain("JPEG or PNG");
    expect(refusal(text, "video/mp4").reason).toContain("MP4");
    // An unknown brand with no movie header cannot be checked.
    expect(refusal(bytes(ftyp("abcd", "efgh"), box("mdat").d), "video/mp4").code).toBe("unparseable");
    // JPEG 2000 is an image the cleaner does not know.
    expect(refusal(bytes([0, 0, 0, 0x0c], "jP  ", [0x0d, 0x0a, 0x87, 0x0a]), "image/jp2").code).toBe("unparseable");
  });

  it("cleans known bytes whatever the type says, and treats parameters and case in the type alike", () => {
    expect(cleanMedia(JPEG(), "application/octet-stream")).toMatchObject({ ok: true, format: "jpeg" });
    expect(cleanMedia(cleanPngFile(), "image/jpeg")).toMatchObject({ ok: true, format: "png" });
    expect(cleanMedia(JPEG(), "IMAGE/JPEG; q=1")).toMatchObject({ ok: true, format: "jpeg" });
    expect(refusal(bytes("x"), " Image/PNG ").code).toBe("unparseable");
  });
});

describe("files that are not images or videos", () => {
  it.each([
    ["text", bytes("plain text\n"), "text/plain; charset=utf-8"],
    ["PDF", bytes("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n"), "application/pdf"],
    ["MP3", bytes("ID3", [4, 0, 0, 0, 0, 0, 0], [0xff, 0xfb, 0x90, 0x64]), "audio/mpeg"],
    ["WOFF2", bytes("wOF2", [0, 1, 0, 0]), "font/woff2"],
    ["SVG", bytes('<svg xmlns="http://www.w3.org/2000/svg"/>'), "image/svg+xml"],
    ["M4A audio", bytes(ftyp("M4A ", "M4A ", "mp42", "isom"), box("moov").d), "audio/mp4"],
    ["empty", new Uint8Array(0), "application/octet-stream"],
  ])("passes %s unchanged with format null", (_name, input, type) => {
    const r = cleanMedia(input, type);
    expect(r).toEqual({ ok: true, bytes: input, format: null, removed: [] });
    expect(r.ok && r.bytes).toBe(input);
  });

  // Finding: the shell's `/up` and inline base64 passed an unknown-brand `ftyp` file under `.m4a` or `.bin` raw.
  it.each(["audio/mp4", "application/octet-stream", "video/mp4"])(
    "walks an unknown-brand ISOBMFF file under %s like an MP4, and refuses one without a movie header",
    (type) => {
      const file = bytes(ftyp("crx ", "crx "), movie().d);
      const r = cleanMedia(file, type);
      expect(r).toMatchObject({ ok: true, format: "mp4" });
      expect(r.ok && hasSecret(r.bytes)).toBe(false);
      expect(r.ok && r.bytes.length).toBe(file.length);
      expect(refusal(bytes(ftyp("crx ", "crx "), box("mdat").d), type).code).toBe("unparseable");
      // Under an image path an unknown brand stays refused.
      expect(refusal(file, "image/jpeg").code).toBe("unparseable");
    },
  );

  it("cleans an audio-brand MP4 under a video path as MP4", () => {
    const file = bytes(ftyp("M4A ", "M4A ", "mp42"), movie().d);
    expect(cleanMedia(file, "video/mp4")).toMatchObject({ ok: true, format: "mp4" });
  });
});

describe("needsCleaning", () => {
  it.each([
    ["JPEG", JPEG(), "application/octet-stream", true],
    ["PNG", cleanPngFile(), "text/plain", true],
    ["WebP", riff(VP8), "application/octet-stream", true],
    ["GIF", bytes("GIF89a"), "application/octet-stream", true],
    ["MP4", MP4(), "application/octet-stream", true],
    ["unknown ftyp", bytes(ftyp("zzzz")), "application/octet-stream", true],
    ["HEIC (to refuse it)", bytes(ftyp("heic")), "application/octet-stream", true],
    ["TIFF (to refuse it)", bytes("II*\0"), "application/octet-stream", true],
    ["WebM", bytes([0x1a, 0x45, 0xdf, 0xa3]), "application/octet-stream", true],
    ["MOV without ftyp, a first mdat over 16 MB", bytes([1, 0, 0, 0], "mdat"), "application/octet-stream", true],
    ["any image type", bytes("x"), "image/png", true],
    ["any video type", bytes("x"), "video/mp4", true],
    ["M4A under a video type", bytes(ftyp("M4A ")), "video/mp4", true],
    ["text", bytes("hello"), "text/plain", false],
    ["SVG", bytes("<svg/>"), "image/svg+xml", false],
    ["M4A audio", bytes(ftyp("M4A ", "M4A ")), "audio/mp4", false],
    ["PDF", bytes("%PDF-1.7"), "application/pdf", false],
    ["text that starts with BM", bytes("BMW club"), "text/plain", false],
    ["text that starts with moov", bytes("abcdmoov"), "text/plain", false],
    ["empty", new Uint8Array(0), "application/octet-stream", false],
  ])("%s -> %s", (_name, head, type, want) => {
    expect(needsCleaning(head.subarray(0, 64), type)).toBe(want);
  });
});
