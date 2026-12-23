// NAV_FILE_RE (proto bridge.ts, ARCHITECTURE 9.12) repeats the agent asset path rule for the browser, which may not
// import contracts.ts. This keeps the two equal on paths that end in .html or .htm: a link to another file of the
// card opens in the card exactly when the file can exist.
import { NAV_FILE_MAX, NAV_FILE_RE } from "@kartka/proto/bridge";
import { describe, expect, it } from "vitest";
import { ASSET_PATH_MAX, ASSET_PATH_RE } from "../src/contracts.ts";

const PATHS = [
  "index.html",
  "index.htm",
  "a.html",
  "sub/b.html",
  "deep/er/c.htm",
  "a-b_c.d.html",
  "..html",
  "...html",
  ".hidden.html",
  "sub/.x.html",
  "_private.html",
  "sub/_x.html",
  "../a.html",
  "./a.html",
  "a/../b.html",
  "a/./b.html",
  "a//b.html",
  "/a.html",
  "a/.html",
  "a b.html",
  "a%20b.html",
  "ä.html",
  "a.html/",
  "a\\b.html",
  "a?.html",
  "a#.html",
];

describe("NAV_FILE_RE and ASSET_PATH_RE", () => {
  it("agree on every path that ends in .html or .htm", () => {
    for (const p of PATHS) {
      if (!/\.html?$/.test(p)) continue;
      expect(NAV_FILE_RE.test(p), p).toBe(ASSET_PATH_RE.test(p));
    }
  });

  it("takes only .html and .htm", () => {
    for (const p of ["a.js", "a.css", "a.png", "a.html.txt", "html", "a.HTML"]) expect(NAV_FILE_RE.test(p), p).toBe(false);
  });

  it("a file the card can hold is never too long for a link", () => {
    expect(NAV_FILE_MAX).toBeGreaterThanOrEqual(ASSET_PATH_MAX);
  });
});
