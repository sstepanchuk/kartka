/// <reference types="vite/client" />
// lib/char-refs.ts, the one decoder of HTML character references (lane MD): its two readers against frozen copies
// of their decoders before it (./frozen, at the refactor head). Both are built on it: the image rewrite's
// decodeHtmlEntities, and the agent view's extractor's decodeRefs (view/extract/text.ts, refDecoder with its names and
// 7 digits). The generators aim at the bounds: digit counts at and past each limit, code points at 0, the surrogates
// and past Unicode, names of 1 to 34 characters with and without `;`, names of Object.prototype, and runs of `&` and
// `#`.

import { describe, expect, it } from "vitest";
import { decodeHtmlEntities } from "../../src/images/decode.ts";
import { refDecoder } from "../../src/lib/char-refs.ts";
import { decodeRefs } from "../../src/view/extract/text.ts";
import { BASE_SEED, cases, Floor, Rng } from "../oracle/gen.ts";
import { decodeRefs as oldDecodeRefs } from "./frozen/apps/core/src/agent/extract-refs.ts";
import { decodeHtmlEntities as oldDecodeHtmlEntities } from "./frozen/apps/core/src/images/decode.ts";

const FROZEN = import.meta.glob("./frozen/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
const SOURCE_TEXT = (
  import.meta.glob("./frozen/SOURCE.json", { query: "?raw", import: "default", eager: true }) as Record<string, string>
)["./frozen/SOURCE.json"]!;
const SOURCE = JSON.parse(SOURCE_TEXT) as { sha: string; files: Record<string, string> };

async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

describe("the frozen copies", () => {
  it("are the files SOURCE.json names, unedited, and import nothing", async () => {
    expect(
      Object.keys(FROZEN)
        .map((k) => k.slice("./frozen/".length))
        .sort(),
    ).toEqual(Object.keys(SOURCE.files));
    for (const [key, text] of Object.entries(FROZEN)) {
      const path = key.slice("./frozen/".length);
      expect(await sha256(text), path).toBe(SOURCE.files[path]);
      expect(text.startsWith(`// FROZEN: apps/core/src/`), path).toBe(true);
      expect(text.includes(SOURCE.sha), path).toBe(true);
      expect(/^import /m.test(text), path).toBe(false);
    }
  });
});

describe("refDecoder", () => {
  it("decodes numbers by the HTML rule and the names it is given; everything else stays", () => {
    const d = refDecoder((name) => (name === "amp" ? "&" : undefined), 8);
    expect(d("a&#65;b&#x42;c&#X43;&amp;&amp")).toBe("aAbBcC&&amp");
    // As JSON, which escapes a lone surrogate: the report of a failure must be valid UTF-8.
    const surrogates = d("&#0;&#xD800;&#xDFFF;&#x110000;&#1114111;&#55296");
    expect(JSON.stringify(surrogates)).toBe(JSON.stringify("\uFFFD\uFFFD\uFFFD\uFFFD\u{10FFFF}\uFFFD"));
    // At most 8 digits: the ninth is text.
    expect(d("&#123456789;")).toBe("\uFFFD9;");
    expect(d("&nope; &a; & &#; &#x; no refs")).toBe("&nope; &a; & &#; &#x; no refs");
    expect(d("plain")).toBe("plain");
  });

  it("keeps the image rewrite's lookup: a name of Object.prototype decodes into the function's text", () => {
    expect(decodeHtmlEntities("&toString;")).toBe(String(Object.prototype.toString));
    expect(oldDecodeHtmlEntities("&toString;")).toBe(String(Object.prototype.toString));
    expect(decodeRefs("&toString;&constructor;")).toBe("&toString;&constructor;");
  });
});

// ---------------------------------------------------------------------------------------------------------
// The oracle

const IMAGE_NAMES = ["amp", "lt", "quot", "sol", "colon", "Tab", "NewLine", "verbar", "commat", "nbsp", "AMP"];
const TEXT_NAMES = ["amp", "nbsp", "mdash", "hellip", "frac12", "shy", "rsaquo", "sol", "Amp", "NBSP"];
const PROTO_NAMES = ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__", "isPrototypeOf"];
const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const HEX = "0123456789abcdefABCDEF";
const CODES = [0, 9, 10, 32, 38, 65, 0xa0, 0xd7ff, 0xd800, 0xdbff, 0xdc00, 0xdfff, 0xe000, 0xfffd, 0xffff];
const CODES_HIGH = [0x10000, 0x10ffff, 0x110000, 0xffffff, 0x1000000, 99999999, 9999999];

function ref(r: Rng): string {
  const semi = r.bool(0.75) ? ";" : r.pick(["", " ", "&", "x", "9"]);
  return r.weighted<() => string>([
    [3, () => `&#${r.bool(0.2) ? "0".repeat(r.range(1, 3)) : ""}${r.pick([...CODES, ...CODES_HIGH])}${semi}`],
    [2, () => `&#${r.chars("0123456789", r.range(1, 10))}${semi}`],
    [3, () => `&#${r.pick(["x", "X"])}${r.pick([...CODES, ...CODES_HIGH]).toString(16)}${semi}`],
    [2, () => `&#${r.pick(["x", "X"])}${r.chars(HEX, r.range(1, 9))}${semi}`],
    [3, () => `&${r.pick([...IMAGE_NAMES, ...TEXT_NAMES])}${semi}`],
    [1, () => `&${r.pick(PROTO_NAMES)}${semi}`],
    [2, () => `&${r.chars(ALNUM.slice(0, 52), 1)}${r.chars(ALNUM, r.range(0, 34))}${semi}`],
    [1, () => r.pick(["&", "&&", "&#", "&#x", "&;", "&#;", "&1;", "& amp;", "&&amp;", "&#&#65;"])],
  ])();
}

function text(r: Rng): string {
  let s = "";
  const n = r.range(0, 6);
  const plain = ["", "a", " ", "https://x.test/a.png?b=1", "é", "\u{1F600}", ";", "#"];
  for (let i = 0; i < n; i++) s += r.bool(0.6) ? ref(r) : r.pick(plain);
  return s;
}

describe("the decoders against their frozen copies", () => {
  it("give the same text on seeded strings", () => {
    const r = Rng.for("char-refs");
    const floor = new Floor();
    const n = cases(30_000);
    for (let i = 0; i < n; i++) {
      const s = text(r);
      const image = decodeHtmlEntities(s);
      const prose = decodeRefs(s);
      const where = `seed ${BASE_SEED}, case ${i}, text ${JSON.stringify(s)}`;
      // Compared as JSON, which escapes a lone surrogate: the report of a failure must be valid UTF-8.
      const [image0, prose0] = [oldDecodeHtmlEntities(s), oldDecodeRefs(s)];
      if (image !== image0) expect(JSON.stringify(image), `image rewrite, ${where}`).toBe(JSON.stringify(image0));
      if (prose !== prose0) expect(JSON.stringify(prose), `extractor, ${where}`).toBe(JSON.stringify(prose0));
      floor.add(image === s ? "image: unchanged" : "image: decoded");
      floor.add(prose === s ? "prose: unchanged" : "prose: decoded");
      if (image.includes("\uFFFD") && !s.includes("\uFFFD")) floor.add("U+FFFD");
      if (image.includes("[native code]")) floor.add("a prototype name");
      if (image !== prose) floor.add("the readers differ");
    }
    const want = ["image: unchanged", "image: decoded", "prose: unchanged", "prose: decoded", "U+FFFD"];
    expect(floor.missing([...want, "a prototype name", "the readers differ"], cases(50))).toEqual([]);
  });
});
