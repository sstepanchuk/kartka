// proto nav.ts NAV_LINK_RE: the one `kartka:` link grammar (ARCHITECTURE 4.11 item 1, 9.13), read by rt's link router
// and by the server's edges (core domain/edges.ts parseKartkaLink). The href is trimmed first, as both readers do.
// The cases were core's nav-link.test.ts, which kept a server copy of the grammar equal to this one. And NAV_ROW_RE,
// the row that the link's grammar is built from.
import { NAV_LINK_RE, NAV_ROW_RE } from "@kartka/proto/nav";
import { describe, expect, it } from "vitest";

const ID = "r7m2k9q4x1ba";

/** Each href and what the grammar reads from it: the card id and the row, or null. */
const HREFS: readonly (readonly [string, { id: string; row: string | null } | null])[] = [
  [`kartka:${ID}`, { id: ID, row: null }],
  [`kartka:${ID}#borscht`, { id: ID, row: "borscht" }],
  [`kartka:${ID}#A-Z_a-z_0-9`, { id: ID, row: "A-Z_a-z_0-9" }],
  [`kartka:${ID}#${"r".repeat(64)}`, { id: ID, row: "r".repeat(64) }],
  [`kartka:${ID}#${"r".repeat(65)}`, null],
  [`kartka:${ID}#`, null],
  [`kartka:${ID}#a.b`, null],
  [`kartka:${ID}#a b`, null],
  [`kartka:${ID.toUpperCase()}`, null],
  [`kartka:R7m2k9q4x1ba`, null],
  [`kartka:${ID.slice(0, 11)}`, null],
  [`kartka:${ID}x`, null],
  [`kartka://${ID}`, null],
  [`kartka:${ID}?x=1`, null],
  [`kartka:${ID}/`, null],
  [`KARTKA:${ID}`, null],
  [`Kartka:${ID}`, null],
  [` kartka:${ID} `, { id: ID, row: null }],
  [`\n\tkartka:${ID}#row\n`, { id: ID, row: "row" }],
  [` kartka:${ID}#row x`, null],
  [`xkartka:${ID}`, null],
  [`https://kartka.example.com/${ID}`, null],
  ["", null],
];

describe("NAV_LINK_RE (proto nav)", () => {
  it("reads the id and the row of a whole trimmed link, and nothing else", () => {
    for (const [href, want] of HREFS) {
      const m = NAV_LINK_RE.exec(href.trim());
      expect(m === null ? null : { id: m[1], row: m[2] ?? null }, JSON.stringify(href)).toEqual(want);
    }
    expect(NAV_LINK_RE.global).toBe(false);
  });
});

describe("NAV_ROW_RE and NAV_LINK_RE (proto nav): the grammars as written", () => {
  it("keep their patterns and flags", () => {
    expect(String(NAV_ROW_RE)).toBe(String.raw`/^[A-Za-z0-9_-]{1,64}$/`);
    expect(String(NAV_LINK_RE)).toBe(String.raw`/^kartka:([a-z0-9]{12})(?:#([A-Za-z0-9_-]{1,64}))?$/`);
  });
});

describe("NAV_ROW_RE (proto nav)", () => {
  it("is the row of a kartka: link", () => {
    for (const row of ["a", "A-Z_a-z_0-9", "r".repeat(64)]) expect(NAV_ROW_RE.test(row), row).toBe(true);
    for (const row of ["", "r".repeat(65), "a.b", "a b", "#a", "\u00e4"]) expect(NAV_ROW_RE.test(row), row).toBe(false);
  });
});
