// NAV_LINK_RE and NAV_TITLE_MAX (proto bridge.ts, ARCHITECTURE 9.13) repeat the server's link grammar and title cap
// for rt, which may not import links.ts or contracts.ts. This keeps them equal: a link that rt sends as nav.go is
// exactly a link that the server counts as an edge, with the same id and row.
import { NAV_LINK_RE, NAV_TITLE_MAX } from "@kartka/proto/bridge";
import { describe, expect, it } from "vitest";
import { TITLE_MAX } from "../src/contracts.ts";
import { KARTKA_LINK_RE, parseKartkaLink } from "../src/links.ts";

const ID = "r7m2k9q4x1ba";

const HREFS = [
  `kartka:${ID}`,
  `kartka:${ID}#borscht`,
  `kartka:${ID}#A-Z_a-z_0-9`,
  `kartka:${ID}#${"r".repeat(64)}`,
  `kartka:${ID}#${"r".repeat(65)}`,
  `kartka:${ID}#`,
  `kartka:${ID}#a.b`,
  `kartka:${ID}#a b`,
  `kartka:${ID.toUpperCase()}`,
  `kartka:R7m2k9q4x1ba`,
  `kartka:${ID.slice(0, 11)}`,
  `kartka:${ID}x`,
  `kartka://${ID}`,
  `kartka:${ID}?x=1`,
  `kartka:${ID}/`,
  `KARTKA:${ID}`,
  `Kartka:${ID}`,
  ` kartka:${ID} `,
  `\n\tkartka:${ID}#row\n`,
  ` kartka:${ID}#row x`,
  `xkartka:${ID}`,
  `https://kartka.example.com/${ID}`,
  "",
];

describe("NAV_LINK_RE", () => {
  it("is the server's grammar, character for character", () => {
    expect(NAV_LINK_RE.source).toBe(KARTKA_LINK_RE.source);
    expect(NAV_LINK_RE.flags).toBe(KARTKA_LINK_RE.flags);
  });

  it("gives the same id and row as parseKartkaLink on each href, trimmed as rt trims it", () => {
    for (const href of HREFS) {
      const m = NAV_LINK_RE.exec(href.trim());
      const rt = m === null ? null : { id: m[1], row: m[2] ?? null };
      expect(rt, JSON.stringify(href)).toEqual(parseKartkaLink(href));
    }
    // The list has good links with and without a row, and refused ones.
    expect(HREFS.filter((h) => parseKartkaLink(h) !== null)).toHaveLength(6);
  });
});

describe("NAV_TITLE_MAX", () => {
  it("is the card title's cap", () => {
    expect(NAV_TITLE_MAX).toBe(TITLE_MAX);
  });
});
