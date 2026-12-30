// The size pins of SIZE_PINS (scripts/build/sizes.ts, with their history and reasons) on the files the build wrote:
// the build checks them too, on its texts in memory. `pnpm test` builds first, so static/ holds this build.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import RT_SOURCE from "../../apps/core/src/generated/rt.gen.ts";
import VIEWER_HTML from "../../apps/core/src/generated/viewer.gen.ts";
import { CHAT_ONLY, LOCALE_FILE_RE, SHARE_FILE_RE, SHARE_LOCALE_RE } from "../build/build-lib.ts";
import { measure, pinProblems, readBuilt, SIZE_PINS } from "../build/sizes.ts";
import { SHARE_EN } from "../../apps/shell/src/share/words.ts";

const at = (p: string): URL => new URL(`../../apps/shell/${p}`, import.meta.url);
const read = (p: string): string => readFileSync(at(p), "utf8");
const size = (s: string): number => Buffer.byteLength(s);

describe("sizes", () => {
  it("shell.js, shell.css, the viewer and each locale file stay in their sizes", () => {
    const shellJs = read("static/shell.js");
    expect(size(shellJs)).toBeLessThan(SIZE_PINS["shell.js"].limit);
    expect(gzipSync(shellJs, { level: 9 }).length).toBeLessThan(SIZE_PINS["shell.js gzip"].limit);
    expect(size(read("static/shell.css"))).toBeLessThan(SIZE_PINS["shell.css"].limit);
    expect(size(VIEWER_HTML)).toBeLessThan(SIZE_PINS.viewer.limit);
    const served = readdirSync(at("static")).filter((f) => LOCALE_FILE_RE.test(f));
    expect(served).toHaveLength(15);
    for (const f of served) expect(size(read(`static/${f}`)), f).toBeLessThan(SIZE_PINS["l-*.json"].limit);
  });

  it("the files on disk measure as the build measured them, under every pin of SIZE_PINS", () => {
    const measured = measure(readBuilt(fileURLToPath(new URL("../../", import.meta.url))));
    expect(measured.map((m) => m.pin)).toEqual(Object.keys(SIZE_PINS));
    expect(pinProblems(measured)).toEqual([]);
    const rt = measured.find((m) => m.pin === "rt")!;
    expect(rt.size).toBe(RT_SOURCE.length);
    for (const m of measured) expect(m.free, m.pin).toBe(m.limit - 1 - m.size);
    // Each pin over many files names its largest one.
    expect(measured.find((m) => m.pin === "l-*.json")!.file).toMatch(LOCALE_FILE_RE);
  });

  it("a size at its pin is over it: the pins are strict, as the tests before them were", () => {
    const chars = (n: number): string => "x".repeat(n);
    const built = readBuilt(fileURLToPath(new URL("../../", import.meta.url)));
    const over = pinProblems(measure({ ...built, rt: chars(SIZE_PINS.rt.limit) }));
    expect(over).toEqual([
      `rt: ${SIZE_PINS.rt.limit} chars, the pin is ${SIZE_PINS.rt.limit} (scripts/build/sizes.ts)`,
    ]);
    expect(pinProblems(measure({ ...built, rt: chars(SIZE_PINS.rt.limit - 1) }))).toEqual([]);
  });

  it("shell.js holds no chat-only code: the page's HTML load and the chat CSP document are the viewer's (CHAT_ONLY)", () => {
    // The labels in the browser sources are exactly CHAT_ONLY, so a renamed one cannot quietly stay in shell.js.
    const src = fileURLToPath(at("src"));
    const labels = new Set<string>();
    for (const f of readdirSync(src, { recursive: true, encoding: "utf8" }).filter(
      (f) => f.endsWith(".ts") && !f.startsWith("generated"),
    )) {
      for (const m of readFileSync(`${src}/${f}`, "utf8").matchAll(/^\s*([A-Z][A-Z_]*):\s*(?:\{|if \()/gm))
        labels.add(m[1]!);
    }
    expect([...labels]).toEqual([...CHAT_ONLY]);
    // The chat CSP document (proto html.ts chatSrcdoc) and the page's fetch (frames.ts fetchPage): in the viewer only.
    const shellJs = read("static/shell.js");
    for (const word of ["default-src 'none'", "frame-ancestors", '"ui.scroll"']) {
      expect(VIEWER_HTML, word).toContain(word);
      expect(shellJs, word).not.toContain(word);
    }
  });

  it("the share panel is one module and one stylesheet, lazy, in their sizes (9.16 items 2 and 8)", () => {
    // The stylesheet first, then the module (by their kind, not by their hashes).
    const files = readdirSync(at("static"))
      .filter((f) => SHARE_FILE_RE.test(f))
      .sort((a, b) => Number(a.endsWith(".js")) - Number(b.endsWith(".js")));
    expect(files.map((f) => f.replace(/\.[0-9a-f]{8}\./, ".*."))).toEqual(["share.*.css", "share.*.js"]);
    expect(size(read(`static/${files[0]}`))).toBeLessThan(SIZE_PINS["share.css"].limit);
    const shareJs = read(`static/${files[1]}`);
    expect(size(shareJs)).toBeLessThan(SIZE_PINS["share.js"].limit);
    expect(gzipSync(shareJs, { level: 9 }).length).toBeLessThan(SIZE_PINS["share.js gzip"].limit);
    // shell.js names them, and never holds the panel's own code. (Copy, decision 129, writes the clipboard from
    // shell.js, so the panel's copy is known by its class.)
    const shellJs = read("static/shell.js");
    for (const f of files) expect(shellJs).toContain(`"/${f}"`);
    for (const word of ["showModal", "strict-origin", "su-copy", "sheet-in"]) expect(shellJs).not.toContain(word);
    expect(shellJs).toContain('"share"');
  });

  it("the panel's words are 15 files of their own, lazy: shell.js and the chrome's locale files hold none (9.16 item 3)", () => {
    const words = readdirSync(at("static")).filter((f) => SHARE_LOCALE_RE.test(f));
    expect(words).toHaveLength(15);
    for (const f of words) expect(size(read(`static/${f}`)), f).toBeLessThan(SIZE_PINS["s-*.json"].limit);
    const uk = JSON.parse(read(`static/${words.find((f) => f.startsWith("s-uk."))!}`)) as { s: string[] };
    const keys = Object.keys(SHARE_EN);
    expect(uk.s).toHaveLength(keys.length);
    // Words only the panel has: none in shell.js, none in any l- file, none in the viewer.
    const shellJs = read("static/shell.js");
    const chrome = readdirSync(at("static"))
      .filter((f) => LOCALE_FILE_RE.test(f))
      .map((f) => read(`static/${f}`));
    for (const k of ["shareSheet", "shareRecent", "shareExtend", "shareYearMax", "shareQrHint"] as const) {
      expect(shellJs, k).not.toContain(SHARE_EN[k]);
      expect(VIEWER_HTML, k).not.toContain(SHARE_EN[k]);
      const i = keys.indexOf(k);
      for (const c of chrome) expect(c, k).not.toContain(uk.s[i]!);
    }
    expect(shellJs).not.toContain("Share this card");
  });

  it("the chat viewer has no share trigger and no share panel (9.16 item 2)", () => {
    expect(VIEWER_HTML).not.toMatch(/share\.[0-9a-f]{8}\.(?:js|css)/);
    expect(VIEWER_HTML).not.toMatch(/s-[a-z]{2}\.[0-9a-f]{8}\.json/);
    for (const word of ['"share"', "aria-haspopup", "showModal", "Kartka-Request", "modulepreload"])
      expect(VIEWER_HTML).not.toContain(word);
  });
});

describe("the built stylesheet", () => {
  const css = read("static/shell.css");

  it("pads the safe areas once, on body, at the top and the sides; at the bottom only the toast and an end screen keep clear (Q13 a)", () => {
    expect(css.match(/env\(safe-area-inset-[a-z]+/g)?.sort()).toEqual([
      "env(safe-area-inset-bottom",
      "env(safe-area-inset-bottom",
      "env(safe-area-inset-left",
      "env(safe-area-inset-right",
      "env(safe-area-inset-top",
    ]);
    expect(css).toMatch(
      /body\{[^}]*padding:env\(safe-area-inset-top,0px\) env\(safe-area-inset-right,0px\) 0 env\(safe-area-inset-left/,
    );
    expect(css).toMatch(/\.toast\{[^}]*bottom:calc\(env\(safe-area-inset-bottom,0px\) \+ 12px\)/);
    expect(css).toMatch(
      /\.status:has\(>span\)\{[^}]*padding:24px 32px calc\(env\(safe-area-inset-bottom,0px\) \+ 64px\)/,
    );
  });

  it("moves only opacity and transform, but the back pill's fold; under reduced motion no distance is left (9.13 items 5 and 7)", () => {
    // The one exception, on purpose (9.13 item 5): the pill's label track closes from 1fr to 0fr, its width morph.
    for (const [, sel, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      for (const t of body!.match(/transition(?:-property)?:[^;}]+/g) ?? []) {
        for (const part of t.replace(/^transition(?:-property)?:/, "").split(/,(?![^(]*\))/)) {
          const p = part.trim().split(" ")[0]!;
          expect(p, `${sel}: ${t}`).toMatch(/^(opacity|transform|visibility|display|none|grid-template-columns)$/);
          if (p === "grid-template-columns") expect(sel, t).toMatch(/^\.back(\.fold)? button$/);
        }
      }
    }
    const reduced = css.match(/@media\(prefers-reduced-motion:reduce\)\{:root\{[^}]*\}/)![0];
    for (const k of ["--shift: 0px", "--rise: 0px", "--from: 0px", "--t-wait: 0s"]) expect(reduced).toContain(k);
    for (const k of ["@starting-style", "transition-behavior:allow-discrete", "[data-nav=none] .card{transition:none}"])
      expect(css).toContain(k);
    expect(css).toMatch(/\.card\.away\{[^}]*visibility 0s linear var\(--t-move\)/);
  });

  it("the chrome reads over a card of its own tone: the line's --bg edge, the pill's two rings, the blurred circle", () => {
    // The final review of 2026-12-24 (ARCHITECTURE 9.13 items 5 and 7): graphite on a black card, its twin on white.
    expect(css).toMatch(/\.line\{[^}]*height:3px/);
    expect(css).toMatch(/\.line:after\{[^}]*inset:0 0 1px;[^}]*box-shadow:0 1px 0 var\(--bg\)/);
    expect(css).toMatch(
      /\.back button:focus-visible\{outline-color:transparent;box-shadow:0 0 0 2px var\(--bg\),0 0 0 4px var\(--accent\),var\(--shadow-1\)\}/,
    );
    const from = css.indexOf("@media(prefers-reduced-motion:reduce){.back");
    const reduced = css.slice(from, css.indexOf("@media", from + 1));
    expect(reduced).toMatch(/\.back:before\{[^}]*-webkit-backdrop-filter:var\(--blur\);backdrop-filter:var\(--blur\)/);
  });

  it("pins the frame's scheme to light, under a page of light and dark (ARCHITECTURE 9.15 item 2)", () => {
    expect(css).toMatch(/:root\{color-scheme:light dark;/);
    expect(css).toMatch(/\.frame\{[^}]*color-scheme:light[;}]/);
  });
});
