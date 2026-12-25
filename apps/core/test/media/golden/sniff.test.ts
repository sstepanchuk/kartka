// Golden (CODEMAP 8): every media sniffer's answer, per surface, for one table of samples. The release
// code's answers are recorded in sniff.json; a refactor keeps them byte-equal. compat-golden.ts says how to rewrite.
//
// Surfaces and what they ask (src paths at the release tag):
// - people's uploads, /api/<id>/files (shell/upload.ts): sniffType(first 64 bytes, file name) is the served type;
//   needsCleaning(head, that type) decides stream or buffer; a buffered body goes through cleanMedia(whole, type).
// - agent files, /up and inline media in kartka_publish and kartka_edit (shell/up.ts, publish.ts): cleanMedia(whole,
//   assetContentType(path)).
// - the image proxy, /img (images/proxy.ts): sniffRaster(first 64 bytes), null = refused.
// - the media cleaner's own detection (media/detect.ts): sniff(head) and sniff(whole).
import { describe, it } from "vitest";
import { assetContentType } from "../../../src/contracts/r2-keys.ts";
import { sniff, SNIFF_BYTES, sniffRaster, sniffType } from "../../../src/media/sniff.ts";
import { cleanMedia, needsCleaning } from "../../../src/media/index.ts";
import { bites, goldenJson, goldens } from "../../do/compat-golden.ts";
import {
  ADOBE,
  APP0,
  COM,
  EOI,
  GCE,
  GIF_HEAD,
  GIF_IMAGE,
  ICC,
  IPTC,
  MDAT_PAYLOAD,
  MPF,
  NETSCAPE,
  SOI,
  VP8,
  VP8L,
  XMP_APP1,
  avif,
  box,
  box64,
  bytes,
  cameraExif,
  cleanPngFile,
  dirtyPng,
  exifApp1,
  ftyp,
  gifComment,
  itunesMeta,
  join,
  jpegFrame,
  le16,
  le32,
  movie,
  riff,
  riffChunk,
  same,
  vp8x,
  webm,
  xmpUuid,
  zeros,
} from "../fixtures.ts";
import { guardConsole } from "../../support/console-guard.ts";

guardConsole();

const FILES = import.meta.glob("./*.json", { query: "?raw", import: "default", eager: true });
const golden = goldens(FILES, ".");
/** The mutation check (compat-golden.ts bites). */
const bite = bites(FILES, ".");

const bmp = (): Uint8Array =>
  bytes("BM", le32(14 + 40 + 4), [0, 0, 0, 0], le32(54), bytes(le32(40), le32(1), le32(1), le16(1), le16(32), le32(0), le32(4), new Uint8Array(16)), [0, 0, 255, 0]);

function icon(images: Uint8Array[]): Uint8Array {
  let at = 6 + 16 * images.length;
  const dir = images.map((img) => {
    const e = bytes([1, 1, 0, 0], le16(1), le16(32), le32(img.length), le32(at));
    at += img.length;
    return e;
  });
  return bytes(le16(0), le16(1), le16(images.length), ...dir, ...images);
}

const mdat = (): Uint8Array => box("mdat", MDAT_PAYLOAD).d;
/** Twelve brands that mean nothing, so the next one starts at byte 64, past what a 64-byte head holds. */
const FILLER = Array.from({ length: 12 }, (_, i) => `zz${String(i).padStart(2, "0")}`);

/** [sample name, bytes, the file name a person or an agent would give it]. */
const SAMPLES: [string, Uint8Array, string][] = [
  ["jpeg-dirty", bytes(SOI, APP0, exifApp1(cameraExif(true, 6)), XMP_APP1, ICC, MPF, IPTC, ADOBE, COM, jpegFrame(true), EOI), "photo.jpg"],
  ["jpeg-clean", bytes(SOI, APP0, jpegFrame(), EOI), "photo.jpeg"],
  ["jpeg-magic-only", bytes([0xff, 0xd8, 0xff]), "photo.jpg"],
  ["png-dirty", dirtyPng().d, "image.png"],
  ["png-clean", cleanPngFile(), "image.png"],
  ["gif", bytes(GIF_HEAD, NETSCAPE, gifComment("SECRET"), GCE, GIF_IMAGE, [0x3b]), "anim.gif"],
  ["webp-vp8l", riff(vp8x(0x2c), riffChunk("ICCP", "icc"), VP8L, riffChunk("EXIF", cameraExif(true, 6)), riffChunk("XMP ", "S")), "pic.webp"],
  ["webp-vp8", riff(VP8), "pic.webp"],
  ["bmp", bmp(), "pic.bmp"],
  ["bm-text", bytes("BM is two letters of text, long enough to look like a header"), "notes.txt"],
  ["ico", icon([cleanPngFile()]), "favicon.ico"],
  ["avif", avif().d, "pic.avif"],
  ["avif-brand-past-64", avif({ major: "mif1", brands: [...FILLER, "avif"] }).d, "pic.avif"],
  ["heic", bytes(ftyp("heic", "mif1", "heic"), box("meta").d), "IMG_0001.HEIC"],
  ["mif1-no-avif", bytes(ftyp("mif1", "mif1", "miaf"), box("meta").d), "pic.heif"],
  ["tiff-le", bytes("II*\0", [8, 0, 0, 0, 0, 0]), "scan.tif"],
  ["tiff-be", bytes("MM\0*", [0, 0, 0, 8, 0, 0]), "scan.tiff"],
  ["jxl-codestream", bytes([0xff, 0x0a, 0xfa, 0x7f]), "pic.jxl"],
  ["jxl-container", bytes([0, 0, 0, 0x0c], "JXL ", [0x0d, 0x0a, 0x87, 0x0a]), "pic.jxl"],
  ["jp2", bytes([0, 0, 0, 0x0c], "jP  ", [0x0d, 0x0a, 0x87, 0x0a]), "pic.jp2"],
  ["mp4", join(same(ftyp("isom", "isom")), box("mdat", MDAT_PAYLOAD), movie()).d, "clip.mp4"],
  ["mp4-clean", bytes(ftyp("mp42", "isom"), mdat()), "clip.mp4"],
  ["mov", join(same(ftyp("qt  ", "qt  ")), box64("mdat", MDAT_PAYLOAD), xmpUuid(), box("moov", itunesMeta())).d, "IMG_0002.MOV"],
  ["mov-no-ftyp", bytes(movie().d, mdat()), "old.mov"],
  ["3gp", bytes(ftyp("3gp4", "3gp4"), movie().d, mdat()), "call.3gp"],
  ["m4v", bytes(ftyp("M4V ", "M4V "), movie().d, mdat()), "film.m4v"],
  ["m4a", bytes(ftyp("M4A ", "M4A ", "isom"), movie().d, mdat()), "voice.m4a"],
  ["ftyp-unknown-brand", bytes(ftyp("abcd", "efgh"), mdat()), "camera.mp4"],
  ["webm", webm().d, "clip.webm"],
  ["ogg", bytes("OggS", zeros(60)), "song.ogg"],
  ["flac", bytes("fLaC", zeros(40)), "song.flac"],
  ["mp3-id3", bytes("ID3", [4, 0, 0, 0, 0, 0, 0], zeros(20)), "song.mp3"],
  ["mp3-frame", bytes([0xff, 0xfb, 0x90, 0x64], zeros(20)), "song.mp3"],
  ["aac-adts", bytes([0xff, 0xf1, 0x50, 0x80], zeros(20)), "song.aac"],
  ["wav", bytes("RIFF", le32(36), "WAVE", "fmt ", zeros(20)), "voice.wav"],
  ["svg", bytes('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), "logo.svg"],
  ["html", bytes("<!doctype html><title>x</title><p>hi"), "page.html"],
  ["text", bytes("hello, world\n"), "notes.txt"],
  ["pdf", bytes("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n1 0 obj\n"), "doc.pdf"],
  ["zip", bytes([0x50, 0x4b, 3, 4], zeros(26)), "archive.zip"],
  ["empty", new Uint8Array(0), "empty"],
];

/** Names a person may give; the extension may only pick inside one container family. */
const NAMES = ["file.bin", "noext", "file.m4a", "file.weba", "file.ogv", "file.jpg"];
/** Declared types of agent files and inline media (the path's type), beside the sample's own path. */
const TYPES = ["application/octet-stream", "image/png", "image/svg+xml", "video/mp4", "audio/mp4"];

async function sha256(b: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

async function cleaned(b: Uint8Array, type: string): Promise<unknown> {
  const r = cleanMedia(b, type);
  if (!r.ok) return { refused: r.code, reason: r.reason };
  return { format: r.format, removed: r.removed, unchanged: r.bytes === b, size: r.bytes.length, sha256: await sha256(r.bytes) };
}

describe("media sniffers (golden)", () => {
  it("answers per surface for every sample", async () => {
    const out: Record<string, unknown> = {};
    for (const [name, b, file] of SAMPLES) {
      const head = b.subarray(0, SNIFF_BYTES);
      const served = sniffType(head, file);
      const names: Record<string, string> = { [file]: served };
      for (const n of NAMES) names[n] = sniffType(head, n);
      const path = assetContentType(file);
      const declared: Record<string, unknown> = {};
      for (const t of TYPES) declared[t] = await cleaned(b, t);
      out[name] = {
        size: b.length,
        sha256: await sha256(b),
        media: { head: sniff(head), whole: sniff(b) },
        people: {
          sniffType: names,
          buffered: needsCleaning(head, served),
          ...(needsCleaning(head, served) ? { clean: await cleaned(b, served) } : {}),
        },
        agent: { type: path, buffered: needsCleaning(head, path), clean: await cleaned(b, path) },
        declared,
        proxy: sniffRaster(head),
      };
    }
    await golden("sniff.json", goldenJson(out));
    bite("sniff.json", out);
  });
});
