// proto files.ts ASSET_PATH_RE and ASSET_PATH_MAX: the path of an agent file (ARCHITECTURE 3.3), which the Worker
// checks at publish and on the content host. The cases were core's contracts/r2-keys.test.ts.
import { ASSET_PATH_MAX, ASSET_PATH_RE } from "@kartka/proto/files";
import { describe, expect, it } from "vitest";

describe("ASSET_PATH_RE (proto files)", () => {
  it("accepts ordinary relative paths", () => {
    for (const p of ["index.html", "img/a-b_c.png", "a/b/c.d.js", ".well-known/x", "x..y", "a/.hidden"]) {
      expect(ASSET_PATH_RE.test(p), p).toBe(true);
    }
  });

  it("rejects traversal, absolute, empty segments, reserved and odd characters", () => {
    for (const p of [
      "",
      "/index.html",
      "a//b",
      "a/",
      "../x",
      "a/../b",
      "./x",
      "a/./b",
      ".",
      "..",
      "_f/x",
      "_rt.js",
      "a b.html",
      "a\\b",
      "a?b",
      "%2e%2e/x",
      "\u00e9.html",
    ]) {
      expect(ASSET_PATH_RE.test(p), p).toBe(false);
    }
    expect(ASSET_PATH_MAX).toBe(256);
  });

  it("keeps its pattern and flags as written", () => {
    expect(String(ASSET_PATH_RE)).toBe(
      String.raw`/^(?!_)(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+)*$/`,
    );
  });
});
