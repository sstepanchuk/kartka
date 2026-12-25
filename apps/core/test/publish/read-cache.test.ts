// kartka_read's cached text (publish/read-cache.ts; ARCHITECTURE 7.1): the elision of long inline base64 runs and the
// marker that kartka_publish and kartka_edit refuse.
import { describe, expect, it } from "vitest";
import { elide, ELISION_MARKER_RE } from "../../src/publish/read-cache.ts";

describe("kartka_read text (ARCHITECTURE 7.1)", () => {
  it("elides base64 runs over 1,024 characters after data:<type>;base64, with the decoded size in KB", () => {
    const run = (n: number): string => "A".repeat(n);
    expect(elide(`x data:image/png;base64,${run(1024)}"`)).toBe(`x data:image/png;base64,${run(1024)}"`);
    expect(elide(`<img src="data:image/png;base64,${run(1025)}">`)).toBe(
      '<img src="data:image/png;base64,…[1 KB elided]">',
    );
    // n = length × 3 / 4096, rounded: 300,000 characters are 225,000 bytes, 220 KB.
    expect(elide(`url(data:font/woff2;charset=utf-8;base64,${run(300_000)}) b`)).toBe(
      "url(data:font/woff2;charset=utf-8;base64,…[220 KB elided]) b",
    );
    // Two runs, each its own marker; text between them stays.
    expect(elide(`data:a/b;base64,${run(4096)}==|data:c/d;base64,${run(8192)}`)).toBe(
      "data:a/b;base64,…[3 KB elided]|data:c/d;base64,…[6 KB elided]",
    );
    // Not a data: URI: a quote, a comma or white space in the type part, or no ;base64,.
    for (const t of [
      `data:"x;base64,${run(2000)}`,
      `data:a,b;base64,${run(2000)}`,
      `data:a b;base64,${run(2000)}`,
      `data:a/b,${run(2000)}`,
    ]) {
      expect(elide(t)).toBe(t);
    }
    expect(ELISION_MARKER_RE.test(elide(`data:a/b;base64,${run(2000)}`))).toBe(true);
    expect(ELISION_MARKER_RE.test("…[12 KB elided")).toBe(false);
    // The bracket part is enough: an agent may retype the ellipsis or drop it.
    for (const t of ["...[215 KB elided]", "[215 KB elided]", "base64,…[1 KB elided]"])
      expect(ELISION_MARKER_RE.test(t), t).toBe(true);
  });
});
