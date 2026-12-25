// proto guards.ts isNavFile: another HTML file of the card (ARCHITECTURE 9.12), an agent file's path (files.ts
// ASSET_PATH_RE) that ends in .html or .htm. The shell checks `nav.push`'s `p` with it and rt the frame's own file and
// its links.
import { ASSET_PATH_MAX } from "@kartka/proto/files";
import { isNavFile } from "@kartka/proto/guards";
import { describe, expect, it } from "vitest";

/**
 * Each path and whether it is another HTML file of the card (`NavPushParams.p`): an agent asset path that ends in
 * .html or .htm, at most ASSET_PATH_MAX characters. The cases were core's nav-file.test.ts, which kept proto's copy of
 * the rule (NAV_FILE_RE) equal to the asset path grammar.
 */
const FILES: readonly (readonly [string, boolean])[] = [
  ["index.html", true],
  ["index.htm", true],
  ["a.html", true],
  ["sub/b.html", true],
  ["deep/er/c.htm", true],
  ["a-b_c.d.html", true],
  ["..html", true],
  ["...html", true],
  [".hidden.html", true],
  ["sub/.x.html", true],
  ["sub/_x.html", true],
  ["a/.html", true],
  ["_private.html", false],
  ["../a.html", false],
  ["./a.html", false],
  ["a/../b.html", false],
  ["a/./b.html", false],
  ["a//b.html", false],
  ["/a.html", false],
  ["a b.html", false],
  ["a%20b.html", false],
  ["\u00e4.html", false],
  ["a.html/", false],
  ["a\\b.html", false],
  ["a?.html", false],
  ["a#.html", false],
  ["a.js", false],
  ["a.css", false],
  ["a.png", false],
  ["a.html.txt", false],
  ["html", false],
  ["a.HTML", false],
];

describe("isNavFile (proto guards)", () => {
  it("takes an agent asset path that ends in .html or .htm, and nothing else", () => {
    for (const [p, want] of FILES) expect(isNavFile(p), p).toBe(want);
  });

  it("takes at most ASSET_PATH_MAX characters, and only a string", () => {
    const at = (n: number): string => `${"a".repeat(n - 5)}.html`;
    expect(isNavFile(at(ASSET_PATH_MAX))).toBe(true);
    expect(isNavFile(at(ASSET_PATH_MAX + 1))).toBe(false);
    for (const v of [undefined, null, 1, ["a.html"], { p: "a.html" }]) expect(isNavFile(v), String(v)).toBe(false);
  });
});
