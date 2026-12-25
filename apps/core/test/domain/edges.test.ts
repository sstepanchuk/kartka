// domain/edges.ts: the `kartka:` link grammar, the edge scan and the reach meta value (ARCHITECTURE 4.11 items 1 and
// 2). The follow URL is site address.ts's (packages/site/test/address.test.ts). Synthetic ids only.
import type { ArtifactId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import { EDGES_MAX } from "../../src/contracts/artifact-rpc.ts";
import type { VersionText } from "../../src/images/types.ts";
import { KARTKA_LINK_SCAN_RE, parseKartkaLink, reachOf, scanEdges } from "../../src/domain/edges.ts";

const SELF = "s3h8p0v6n2cd" as ArtifactId;
const B = "r7m2k9q4x1ba" as ArtifactId;
const C = "c0c0c0c0c0c0" as ArtifactId;
const D = "d1d1d1d1d1d1" as ArtifactId;

const html = (text: string, path = "index.html"): VersionText => ({ path, type: "text/html; charset=utf-8", text });
const file = (path: string, type: string, text: string): VersionText => ({ path, type, text });

describe("parseKartkaLink", () => {
  it("a whole link: the id, and the row after #; the href is trimmed", () => {
    expect(parseKartkaLink(`kartka:${B}`)).toEqual({ id: B, row: null });
    expect(parseKartkaLink(` kartka:${B}#beets_2-x \n`)).toEqual({ id: B, row: "beets_2-x" });
    expect(parseKartkaLink(`kartka:${B}#${"r".repeat(64)}`)).toEqual({ id: B, row: "r".repeat(64) });
  });

  it("refuses anything else: case, length, a bad row, references, other schemes", () => {
    for (const bad of [
      "",
      "kartka:",
      `KARTKA:${B}`,
      `kartka:${B.toUpperCase()}`,
      `kartka:${B}x`,
      `kartka:${B.slice(1)}`,
      `kartka:${B}#`,
      `kartka:${B}#a b`,
      `kartka:${B}#${"r".repeat(65)}`,
      `kartka:${B}/x`,
      `kartka&#58;${B}`,
      `xkartka:${B}`,
      `https://kartka.example.com/${B}/`,
    ]) {
      expect(parseKartkaLink(bad), bad).toBeNull();
    }
    expect(KARTKA_LINK_SCAN_RE.global).toBe(true);
  });
});

describe("scanEdges", () => {
  it("index.html first, then the given order; each id once, in the order of first appearance; self dropped", () => {
    const texts = [
      file("app.js", "text/javascript; charset=utf-8", `const next = "kartka:${D}";`),
      html(`<a href="kartka:${C}">c</a> <a href="kartka:${SELF}">me</a> <a href="kartka:${B}#beets">b</a> kartka:${C}`),
      file(
        "data.json",
        "application/json",
        JSON.stringify([{ id: "x", page: `kartka:${B}` }, { page: `kartka:${D}#row` }]),
      ),
    ];
    expect(scanEdges(texts, SELF)).toEqual([C, B, D]);
  });

  it("reads JSON island values and script literals; a #row stays out of the id", () => {
    const page = html(
      `<script type="application/json" id="recipes">[{"id":"borscht","page":"kartka:${B}#beets"}]</script>` +
        `<script>const more = ['kartka:${C}', \`kartka:${D}\`];</script>`,
    );
    expect(scanEdges([page], SELF)).toEqual([B, C, D]);
  });

  it("refuses a prefix letter, dot, plus or dash, a 13th id character, upper case and character references", () => {
    const page = html(
      `xkartka:${B} my.kartka:${B} +kartka:${B} -kartka:${B} _kartka:${B} 1kartka:${B} kartka:${B}x kartka:${B}- ` +
        `kartka:${B}_ KARTKA:${B} kartka:${B.toUpperCase()} kartka&#58;${B} kartka&colon;${B} kartka%3A${B}`,
    );
    expect(scanEdges([page], SELF)).toEqual([]);
    // Punctuation, quotes, a slash and the end of the text do not.
    const ok = html(`"kartka:${B}" (kartka:${C}). /kartka:${D}`);
    expect(scanEdges([ok], SELF)).toEqual([B, C, D]);
    expect(scanEdges([html(`kartka:${B}`)], SELF)).toEqual([B]);
  });

  it("keeps the first EDGES_MAX ids and ignores the rest", () => {
    const ids = Array.from({ length: EDGES_MAX + 20 }, (_, i) => `t${String(i).padStart(11, "0")}`);
    const out = scanEdges([html(ids.map((id) => `<a href="kartka:${id}">x</a>`).join(""))], SELF);
    expect(EDGES_MAX).toBe(100);
    expect(out).toHaveLength(EDGES_MAX);
    expect(out).toEqual(ids.slice(0, EDGES_MAX));
  });

  it("no text, no links", () => {
    expect(scanEdges([], SELF)).toEqual([]);
    expect(scanEdges([html("<p>no links</p>")], SELF)).toEqual([]);
  });
});

describe("reachOf", () => {
  it("view or data after trim and lower case; anything else is null", () => {
    expect(reachOf("view")).toBe("view");
    expect(reachOf(" DATA ")).toBe("data");
    expect(reachOf("View\n")).toBe("view");
    for (const bad of [null, "", "owner", "none", "view data", "views", "&#118;iew"])
      expect(reachOf(bad), String(bad)).toBeNull();
  });
});
