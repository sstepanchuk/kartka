// Every fixture, cut at every length up to 512 bytes and at seeded random points after, and with seeded random byte
// flips: the cleaner answers, never through its catch-all (so the parsers' own bounds checks hold), and never says
// ok with a SECRET still in the bytes after a cut. Plus the streaming invariant and the speed bound.

import { describe, expect, it } from "vitest";
import { cleanMedia, needsCleaning } from "../../src/media/index.ts";
import {
  ADOBE,
  APP0,
  COM,
  EOI,
  GCE,
  GIF_HEAD,
  GIF_IMAGE,
  ICC,
  IDAT,
  IEND,
  IHDR,
  IPTC,
  MDAT_PAYLOAD,
  MPF,
  NETSCAPE,
  PNG_SIG,
  SOI,
  VP8L,
  XMP_APP1,
  avif,
  box,
  box64,
  bytes,
  cameraExif,
  chunk,
  dirtyPng,
  exifApp1,
  ftyp,
  gifComment,
  gifXmp,
  hasSecret,
  itunesMeta,
  jpegFrame,
  join,
  liveWebm,
  movie,
  prng,
  riff,
  riffChunk,
  same,
  vp8x,
  webm,
  xmpUuid,
} from "./fixtures.ts";

const CATCH_ALL = "could not be checked";

const FIXTURES: [string, Uint8Array, string][] = [
  [
    "jpeg",
    bytes(SOI, APP0, exifApp1(cameraExif(true, 6)), XMP_APP1, ICC, MPF, IPTC, ADOBE, COM, jpegFrame(true), EOI),
    "image/jpeg",
  ],
  [
    "jpeg-be",
    bytes(SOI, exifApp1(cameraExif(false, 3)), jpegFrame(), EOI, SOI, exifApp1(cameraExif(true, 1))),
    "image/jpeg",
  ],
  ["png", dirtyPng().d, "image/png"],
  ["png-le", bytes(PNG_SIG, IHDR, chunk("eXIf", cameraExif(true, 8)), IDAT, IEND), "image/png"],
  [
    "webp",
    riff(vp8x(0x2c), riffChunk("ICCP", "icc"), VP8L, riffChunk("EXIF", cameraExif(true, 6)), riffChunk("XMP ", "S")),
    "image/webp",
  ],
  ["webp-be", riff(vp8x(0), riffChunk("EXIF", bytes("Exif\0\0", cameraExif(false, 3))), VP8L), "image/webp"],
  [
    "gif",
    bytes(GIF_HEAD, NETSCAPE, gifComment("SECRET"), gifXmp("<x>SECRET</x>"), GCE, GIF_IMAGE, [0x3b]),
    "image/gif",
  ],
  ["avif", avif().d, "image/avif"],
  ["avif-idat", avif({ ilocVersion: 1, exifInIdat: true }).d, "image/avif"],
  ["mp4", join(same(ftyp("isom", "isom")), box("mdat", MDAT_PAYLOAD), movie()).d, "video/mp4"],
  [
    "mov",
    join(same(ftyp("qt  ", "qt  ")), box64("mdat", MDAT_PAYLOAD), xmpUuid(), box("moov", itunesMeta())).d,
    "video/quicktime",
  ],
  ["webm", webm().d, "video/webm"],
  ["webm-live", liveWebm().d, "video/webm"],
];

describe("fuzz", () => {
  it.each(FIXTURES)("%s: every truncation refuses or comes out without the secret", (_name, file, type) => {
    expect(hasSecret(file)).toBe(true);
    const rand = prng(file.length);
    const cuts = new Set<number>();
    for (let n = 0; n < Math.min(file.length, 513); n++) cuts.add(n);
    for (let i = 0; i < 200; i++) cuts.add(Math.floor(rand() * file.length));
    for (const n of cuts) {
      const cut = file.slice(0, n);
      const r = cleanMedia(cut, type);
      if (r.ok) {
        expect(hasSecret(r.bytes), `cut at ${n}`).toBe(false);
      } else {
        expect(r.reason, `cut at ${n}`).not.toContain(CATCH_ALL);
      }
      // The same answer for any type that does not name the other kind.
      const any = cleanMedia(cut, "application/octet-stream");
      if (any.ok) expect(hasSecret(any.bytes), `cut at ${n}, octet-stream`).toBe(false);
    }
  });

  it.each(FIXTURES)("%s: random byte flips never reach the catch-all", (_name, file, type) => {
    const rand = prng(file.length * 7 + 1);
    for (let i = 0; i < 400; i++) {
      const bad = file.slice();
      const flips = 1 + Math.floor(rand() * 4);
      for (let k = 0; k < flips; k++) bad[Math.floor(rand() * bad.length)] = Math.floor(rand() * 256);
      const r = cleanMedia(bad, type);
      if (!r.ok) expect(r.reason).not.toContain(CATCH_ALL);
      else expect(cleanMedia(r.bytes, type)).toMatchObject({ ok: true });
    }
  });

  it.each(FIXTURES)("%s: cleans, is idempotent, and needsCleaning agrees with it", (_name, file, type) => {
    const r = cleanMedia(file, type);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(hasSecret(r.bytes)).toBe(false);
    const again = cleanMedia(r.bytes, type);
    expect(again).toEqual({ ok: true, bytes: r.bytes, format: r.format, removed: [] });
    if (again.ok) expect(again.bytes).toBe(r.bytes);
    // Streaming invariant: a body that needsCleaning lets through raw must be one cleanMedia leaves alone.
    for (const t of [type, "application/octet-stream", "text/plain"]) {
      expect(needsCleaning(file.subarray(0, 64), t)).toBe(true);
    }
  });

  it("needsCleaning false means cleanMedia returns the input untouched, over many random heads", () => {
    const rand = prng(42);
    const prefixes = FIXTURES.map(([, f]) => f.subarray(0, 12));
    for (let i = 0; i < 3000; i++) {
      const len = Math.floor(rand() * 80);
      const b = new Uint8Array(len);
      for (let j = 0; j < len; j++) b[j] = Math.floor(rand() * 256);
      // Some start with a real magic, to hit the detectors.
      if (i % 3 === 0) b.set((prefixes[i % prefixes.length] ?? new Uint8Array(0)).subarray(0, len));
      for (const type of ["application/octet-stream", "text/plain", "audio/mp4"]) {
        if (needsCleaning(b.subarray(0, 64), type)) continue;
        const r = cleanMedia(b, type);
        expect(r.ok && r.bytes === b && r.format === null).toBe(true);
      }
    }
  });
});

describe("speed", () => {
  it("cleans a 25 MB JPEG in under a second, with one output copy", () => {
    const rand = prng(25);
    const data = new Uint8Array(25 * 1024 * 1024);
    for (let i = 0; i < data.length; i += 4) {
      const v = (rand() * 0xffffffff) >>> 0;
      data[i] = v & 0xfe;
      data[i + 1] = (v >>> 8) & 0xfe;
      data[i + 2] = (v >>> 16) & 0xfe;
      data[i + 3] = (v >>> 24) & 0xfe;
    }
    // Stuffed 0xFF00 pairs and restart markers through the scan, as a real encoder writes them.
    for (let i = 1000; i + 1 < data.length; i += 4096) {
      data[i] = 0xff;
      data[i + 1] = i % 3 === 0 ? 0xd3 : 0x00;
    }
    const file = bytes(SOI, APP0, exifApp1(cameraExif(true, 6)), jpegFrame(), data, EOI);
    const t0 = performance.now();
    const r = cleanMedia(file, "image/jpeg");
    const ms = performance.now() - t0;
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.bytes.length).toBe(file.length - exifApp1(cameraExif(true, 6)).length + 36);
    // workerd does not advance the clock during pure computation, so there this bound only holds trivially;
    // the Node gate (test/media/vitest.config.ts) measures it for real.
    expect(ms).toBeLessThan(1000);
  });
});
