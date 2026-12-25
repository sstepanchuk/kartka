/// <reference types="vite/client" />
// Oracle of the magic-byte sniffer (CODEMAP 8, the oracles): the three sniffers as they were before lane
// MD (./frozen: the cleaner's detect.ts, people's uploads' shell/sniff.ts, the proxy's images/sniff.ts, copied at the
// refactor head) against the live code, on seeded byte strings. The generators aim at the places where the surfaces
// read the same bytes differently: an ftyp box after any first bytes, its size (under 16, signed, 2 GB and more) and
// its brands (a major one, compatible ones past byte 64 and past 64 brands), icon headers of every length and field,
// bitmaps with reserved bytes set, and every signature cut to every length from 0 to 80. Each surface is asked as its
// caller asks it (the cleaner with a 64-byte head and with the whole file; people's uploads with the first 64 bytes;
// the proxy with whatever the first chunks hold) and also with the other span, so no reading may cut what it is given.
// The floors check that every answer of every surface, and each odd case, came up.

import { describe, expect, it } from "vitest";
import { sniff, sniffRaster, sniffType } from "../../src/media/sniff.ts";
import { BASE_SEED, cases, Floor, outcome, Rng, show } from "../oracle/gen.ts";
import * as oldRaster from "./frozen/apps/core/src/images/sniff.ts";
import * as oldMedia from "./frozen/apps/core/src/media/detect.ts";
import * as oldPeople from "./frozen/apps/core/src/shell/sniff.ts";

const FROZEN = import.meta.glob("./frozen/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
const SOURCE = JSON.parse(
  (
    import.meta.glob("./frozen/SOURCE.json", { query: "?raw", import: "default", eager: true }) as Record<
      string,
      string
    >
  )["./frozen/SOURCE.json"]!,
) as { sha: string; files: Record<string, string> };

async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

describe("the frozen copies", () => {
  it("are the files SOURCE.json names, unedited, and import only each other (and one live type)", async () => {
    expect(
      Object.keys(FROZEN)
        .map((k) => k.slice("./frozen/".length))
        .sort(),
    ).toEqual(Object.keys(SOURCE.files));
    for (const [key, text] of Object.entries(FROZEN)) {
      const path = key.slice("./frozen/".length);
      expect(await sha256(text), path).toBe(SOURCE.files[path]);
      expect(text.startsWith(`// FROZEN: ${path} at ${SOURCE.sha},`), path).toBe(true);
      for (const m of text.matchAll(/^(import[^;]*?from\s*")([^"]+)"/gm)) {
        const spec = m[2]!;
        const inside = new URL(spec, `file:///frozen/${path}`).pathname.slice("/frozen/".length);
        const live =
          m[1]!.startsWith("import type ") &&
          new URL(spec, `file:///apps/core/test/media/frozen/${path}`).pathname === "/apps/core/src/media/index.ts";
        expect(Object.hasOwn(SOURCE.files, inside) || live, `${path} imports ${spec}`).toBe(true);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// Generators

const latin1 = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0) & 0xff);
const be32 = (v: number): number[] => [(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff];
const le16 = (v: number): number[] => [v & 0xff, (v >>> 8) & 0xff];
const le32 = (v: number): number[] => [...le16(v & 0xffff), ...le16(v >>> 16)];

/** Every brand a surface names, its neighbours, and some that no surface knows. */
const BRANDS = [
  ...["avif", "avis", "heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1", "miaf", "MA1B"],
  ...["qt  ", "3gp4", "3gp6", "3g2a", "3gxx", "M4V ", "M4VH", "M4VP", "isom", "iso2", "iso9", "mp41", "mp42", "avc1"],
  ...["dash", "M4A ", "M4B ", "M4P ", "crx ", "abcd", "AVIF", "avi ", "\0\0\0\0", "ftyp", "moov"],
];
/** Strong first bytes of every format any surface knows, and near misses. */
const LEADS: readonly (readonly number[])[] = [
  [0xff, 0xd8, 0xff],
  [0xff, 0xd8],
  [0x89, ...latin1("PNG\r\n\x1a\n")],
  [0x89, ...latin1("PNG\r\n\x1a")],
  latin1("GIF87a"),
  latin1("GIF89a"),
  latin1("GIF8"),
  latin1("RIFF\0\0\0\0WEBP"),
  latin1("RIFF\0\0\0\0WAVE"),
  latin1("RIFF\0\0\0\0AVI "),
  latin1("RIFF"),
  latin1("II*\0"),
  latin1("MM\0*"),
  latin1("II+\0"),
  latin1("MM\0+"),
  [0xff, 0x0a],
  [0, 0, 0, 0x0c, ...latin1("JXL \r\n"), 0x87, 0x0a],
  [0, 0, 0, 0x0c, ...latin1("jP  \r\n"), 0x87, 0x0a],
  [0x1a, 0x45, 0xdf, 0xa3],
  latin1("OggS"),
  latin1("fLaC"),
  latin1("ID3"),
  [0xff, 0xfb],
  [0xff, 0xf1],
  [0xff, 0xe0],
  latin1("BM"),
  [0, 0, 1, 0],
  [0, 0, 2, 0],
  [0, 0, 3, 0],
  latin1("<svg"),
  latin1("%PDF-1.7"),
  latin1("hello"),
  [],
];
const SIZES = [
  0, 1, 8, 11, 12, 15, 16, 17, 20, 24, 28, 32, 64, 68, 80, 200, 271, 272, 276, 300, 0x0100_0000, 0x0200_0000,
  0x7fff_ffff, 0x8000_0000, 0xffff_ffff,
];
const FIRST = [0, 1, 2, 0x52, 0x7f, 0x80, 0xff];
const DIBS = [12, 16, 40, 52, 56, 64, 108, 124, 0, 41, 0x0100_0028];
const NAMES = [
  "a",
  "a.bin",
  "a.mp4",
  "a.m4a",
  "a.M4A",
  "a.weba",
  "a.WEBA",
  "a.ogv",
  "a.Ogv",
  "a.webm",
  ".m4a",
  "a.m4a.png",
  "noext",
  "a.",
  "",
];

function noise(r: Rng, n: number): number[] {
  const kind = r.pick(["zero", "random", "text"]);
  return Array.from({ length: n }, () => (kind === "zero" ? 0 : kind === "random" ? r.int(256) : 0x20 + r.int(95)));
}

/** An ftyp box: a size, "ftyp", a major brand, a minor version, compatible brands (some past byte 64 or brand 64). */
function ftypBox(r: Rng): number[] {
  const n = r.weighted([
    [6, r.range(0, 4)],
    [2, r.range(10, 14)],
    [1, r.range(60, 70)],
  ]);
  const compat = Array.from({ length: n }, () =>
    r.bool(0.7) ? latin1(`zz${r.int(10)}${r.int(10)}`) : latin1(r.pick(BRANDS)),
  );
  // The last brand is often an AVIF one, so it lands before or after byte 64 and brand 64.
  if (n > 0 && r.bool(0.4)) compat[n - 1] = latin1(r.pick(["avif", "avis"]));
  const major = r.bool(0.3) ? r.pick(["mif1", "msf1"]) : r.pick(BRANDS);
  const out = [
    ...be32(r.pick(SIZES)),
    ...latin1("ftyp"),
    ...latin1(major),
    ...(r.bool() ? [0, 0, 0, 0] : noise(r, 4)),
    ...compat.flat(),
  ];
  if (r.bool(0.3)) out[0] = r.pick(FIRST);
  return out;
}

function icon(r: Rng): number[] {
  const out = [
    ...le16(r.bool(0.9) ? 0 : r.int(3)),
    ...le16(r.pick([1, 1, 2, 2, 0, 3])),
    ...le16(r.pick([0, 1, 2, 0x100, r.int(0x10000)])),
  ];
  out.push(...noise(r, 3), r.bool(0.7) ? 0 : 1 + r.int(255), ...noise(r, r.range(0, 30)));
  return out;
}

function bitmap(r: Rng): number[] {
  return [
    ...latin1("BM"),
    ...le32(r.int(0x10000)),
    ...(r.bool() ? [0, 0, 0, 0] : noise(r, 4)),
    ...le32(54),
    ...le32(r.pick(DIBS)),
    ...noise(r, r.range(0, 50)),
  ];
}

function quicktime(r: Rng): number[] {
  return [
    ...be32(r.pick(SIZES)),
    ...latin1(r.pick(["moov", "mdat", "wide", "pnot", "free", "ftyp"])),
    ...noise(r, r.range(0, 40)),
  ];
}

/** One sample: a family, often with "ftyp" or a brand written over bytes 4-11, cut or with one byte changed. */
function sample(r: Rng): Uint8Array {
  let b = r.weighted<() => number[]>([
    [6, () => ftypBox(r)],
    [3, () => icon(r)],
    [2, () => bitmap(r)],
    [2, () => quicktime(r)],
    [6, () => [...r.pick(LEADS), ...noise(r, r.range(0, 70))]],
    [1, () => noise(r, r.range(0, 80))],
  ])();
  if (r.bool(0.15)) {
    while (b.length < 12) b.push(0);
    b.splice(4, 4, ...latin1("ftyp"));
    if (r.bool()) b.splice(8, 4, ...latin1(r.pick(BRANDS)));
  }
  if (r.bool(0.1) && b.length > 0) b[r.int(Math.min(b.length, 24))] = r.int(256);
  if (r.bool(0.35)) b = b.slice(0, r.range(0, Math.min(b.length, 80)));
  else if (r.bool(0.1)) b = b.slice(0, r.range(6, 13));
  return Uint8Array.from(b);
}

// ---------------------------------------------------------------------------------------------------------
// The comparison

const OCTET = "application/octet-stream";

describe("the sniffer against its frozen copies", () => {
  it("gives every surface's answer on seeded samples, whole and cut to 64 bytes", () => {
    const r = Rng.for("media-sniff");
    const floor = new Floor();
    const n = cases(40_000);
    for (let i = 0; i < n; i++) {
      const b = sample(new Rng(r.fork()));
      const head = b.subarray(0, 64);
      const name = r.pick(NAMES);
      const pairs: [string, unknown, unknown][] = [
        ["media head", outcome(() => oldMedia.sniff(head)), outcome(() => sniff(head))],
        ["media whole", outcome(() => oldMedia.sniff(b)), outcome(() => sniff(b))],
        ["people head", outcome(() => oldPeople.sniffType(head, name)), outcome(() => sniffType(head, name))],
        ["people whole", outcome(() => oldPeople.sniffType(b, name)), outcome(() => sniffType(b, name))],
        ["proxy whole", outcome(() => oldRaster.sniffRaster(b)), outcome(() => sniffRaster(b))],
        ["proxy head", outcome(() => oldRaster.sniffRaster(head)), outcome(() => sniffRaster(head))],
      ];
      for (const [what, want, got] of pairs) {
        // The message names the seed and the case, never the bytes' meaning; the bytes are short and harmless.
        if (show(got) !== show(want))
          expect(show(got), `${what}, seed ${BASE_SEED}, case ${i}, bytes ${[...b].join(",")}, name ${name}`).toBe(
            show(want),
          );
      }
      const media = oldMedia.sniff(b);
      const people = oldPeople.sniffType(head, name);
      const proxy = oldRaster.sniffRaster(b);
      floor.add(`media:${media}`);
      floor.add(`people:${people}`);
      floor.add(`proxy:${proxy}`);
      // The odd cases: bytes that one surface types and another does not, or types as something else.
      if (media === "ico" && people === OCTET) floor.add("cursor");
      if (people === "image/x-icon" && media === null) floor.add("icon only for people");
      if (proxy === "image/x-icon" && media === null) floor.add("icon for people and the proxy");
      if (proxy === "image/bmp" && media === null) floor.add("bitmap only for the proxy");
      if (media === "isobmff" && people === "image/x-icon") floor.add("short ftyp, an icon for people");
      if (media === null && people !== OCTET && b.length >= 8 && String.fromCharCode(...b.subarray(4, 8)) === "ftyp")
        floor.add("ftyp after other first bytes");
      if (media === "avif" && people === "image/heic") floor.add("avif for the cleaner, heic for people");
      if (proxy === "image/avif" && people !== "image/avif") floor.add("avif only for the proxy");
      if (media === "heif" && people !== "image/heic") floor.add("heif for the cleaner, not for people");
      if (media === "mov" && people === OCTET) floor.add("QuickTime without ftyp");
    }
    const want = [
      ...[
        "jpeg",
        "png",
        "gif",
        "webp",
        "tiff",
        "jxl",
        "webm",
        "mov",
        "ico",
        "bmp",
        "avif",
        "heif",
        "mp4",
        "3gp",
        "m4v",
      ].map((v) => `media:${v}`),
      ...["audio", "isobmff", "null"].map((v) => `media:${v}`),
      ...[
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
        "audio/wav",
        "image/avif",
        "image/heic",
        "audio/mp4",
      ].map((v) => `people:${v}`),
      ...["video/quicktime", "video/3gpp", "video/mp4", "image/x-icon", "video/webm", "audio/webm", "audio/ogg"].map(
        (v) => `people:${v}`,
      ),
      ...["video/ogg", "audio/flac", "audio/mpeg", "audio/aac", OCTET].map((v) => `people:${v}`),
      ...["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp", "image/x-icon", "null"].map(
        (v) => `proxy:${v}`,
      ),
      ...["cursor", "icon only for people", "icon for people and the proxy", "bitmap only for the proxy"],
      ...["short ftyp, an icon for people", "ftyp after other first bytes", "avif for the cleaner, heic for people"],
      ...["avif only for the proxy", "heif for the cleaner, not for people", "QuickTime without ftyp"],
    ];
    expect(floor.missing(want, cases(20))).toEqual([]);
  });
});
