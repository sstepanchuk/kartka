// kartka_read's text tools (mcp/read.ts; ARCHITECTURE 7.1): the literal find with its snippets, and the outline.
import { describe, expect, it } from "vitest";
import type { Extract, ExtractIsland } from "../../src/view/extract/model.ts";
import {
  FIND_SNIPPETS_MAX,
  OUTLINE_HINT,
  OUTLINE_MAX_CHARS,
  OUTLINE_MISSING,
  OUTLINE_TEXT_CHARS,
  findSnippets,
  outlineText,
} from "../../src/mcp/read.ts";

describe("kartka_read text (ARCHITECTURE 7.1)", () => {
  it("find counts overlapping matches as kartka_edit does and joins overlapping snippets", () => {
    expect(findSnippets("aaaa", "aa", 0, 1000)).toEqual({ matches: 3, body: "@0\naaaa\n" });
    expect(findSnippets("abc", "zz", 5, 1000)).toEqual({ matches: 0, body: "" });
    const text = "0123456789".repeat(10);
    // Matches at 5, 15, ... 95 with 3 characters around: ten snippets of 8 characters that do not touch.
    expect(findSnippets(text, "56", 3, 1000)).toEqual({
      matches: 10,
      body: Array.from({ length: 10 }, (_, i) => `@${i * 10 + 2}\n23456789\n`).join(""),
    });
    // With 5 around they touch and join into one.
    expect(findSnippets(text, "56", 5, 1000).body).toBe(`@0\n${text}\n`);
  });

  it("never splits a surrogate pair, stops at 20 snippets and at the byte budget", () => {
    // The match starts right after an emoji: around 1 would start inside the pair, so the snippet takes it whole.
    expect(findSnippets("a😀b", "b", 1, 1000).body).toBe("@1\n😀b\n");
    expect(findSnippets("b😀a", "b", 1, 1000).body).toBe("@0\nb😀\n");
    const many = "x.".repeat(50);
    const all = findSnippets(many, "x", 0, 10_000);
    expect(all.matches).toBe(50);
    expect(all.body.match(/^@/gm)).toHaveLength(FIND_SNIPPETS_MAX);
    // A budget that a joined snippet passes: it is cut, and the answer stays within the budget.
    const long = "я".repeat(5000);
    const cut = findSnippets(long, "я", 2000, 300);
    expect(cut.matches).toBe(5000);
    expect(new TextEncoder().encode(cut.body).byteLength).toBeLessThanOrEqual(300);
    expect(cut.body.startsWith("@0\nяя")).toBe(true);
  });
});

describe("kartka_read outline (ARCHITECTURE 7.1)", () => {
  const isl = (over: Partial<ExtractIsland> = {}): ExtractIsland => ({
    id: "items",
    fields: ["name", "price"],
    moreFields: [],
    keyed: true,
    ids: ["bread", "milk", "eggs", "tea"],
    allIds: ["bread", "milk", "eggs", "tea"],
    partlyKnown: false,
    rows: [],
    total: 4,
    ...over,
  });
  const x = (over: Partial<Extract> = {}): Extract => ({
    v: 1,
    title: "T",
    description: "",
    lines: [],
    lineTotal: 0,
    notes: "",
    islands: [],
    skipped: [],
    ...over,
  });

  it("the hint, the description and the lines, the notes, one line per island, the skip lines", () => {
    const text = outlineText(
      x({
        description: "One shop trip.",
        lines: ["### Shop", "Button: Hide bought"],
        lineTotal: 2,
        notes: "ticks/\\<id\\> means bought.",
        islands: [isl(), isl({ id: "one", fields: [], total: 1, ids: [""], keyed: false })],
        skipped: [{ id: "bad", reason: "invalid_json" }],
      }),
    );
    expect(text).toBe(
      [
        OUTLINE_HINT,
        "Description: One shop trip.",
        "### Shop",
        "Button: Hide bought",
        "Notes: ticks/\\<id\\> means bought.",
        "Island items: 4 rows; fields name, price; ids bread, milk, eggs",
        "Island one: 1 row; fields ",
        "(island bad is not shown: its JSON does not parse)",
      ].join("\n"),
    );
    expect(outlineText(x())).toBe(`${OUTLINE_HINT}\n(no static text)`);
    expect(outlineText(null)).toBe(`${OUTLINE_HINT}\n${OUTLINE_MISSING}`);
  });

  it("cuts the page text at 1,500 characters, keeps the headings after it, counts the lines left out", () => {
    const line = "x".repeat(99);
    const lines = [
      ...Array.from({ length: 20 }, () => line),
      "### Later",
      ...Array.from({ length: 5 }, () => line),
      "#### End",
    ];
    const body = outlineText(x({ lines, lineTotal: lines.length + 10 }))
      .split("\n")
      .slice(1);
    // 15 lines of 100 characters with their line ends fill the budget; the 16th is cut.
    expect(body.slice(0, 15)).toEqual(Array.from({ length: 15 }, () => line));
    expect(body.slice(15)).toEqual(["### Later", "#### End", `(${lines.length + 10 - 17} more page lines)`]);
    expect(body.join("\n").length).toBeLessThanOrEqual(OUTLINE_TEXT_CHARS + 600);
  });

  it("cuts a line only with at least 40 characters left; else the text part stops before it", () => {
    const fill = Array.from({ length: 14 }, () => "x".repeat(99));
    const long = "z".repeat(99);
    // 49 characters left: the long line is cut there.
    const cut = outlineText(x({ lines: [...fill, "w".repeat(50), long], lineTotal: 16 }))
      .split("\n")
      .slice(1);
    expect(cut.slice(14)).toEqual(["w".repeat(50), `${"z".repeat(48)}…`]);
    // 24 characters left: no stub; a heading after it still comes, and the line counts as left out.
    const stop = outlineText(x({ lines: [...fill, "y".repeat(75), long, "### Later"], lineTotal: 17 }))
      .split("\n")
      .slice(1);
    expect(stop.slice(14)).toEqual(["y".repeat(75), "### Later", "(1 more page line)"]);
  });

  it("escapes and cuts row ids, cuts long fields, and stays under OUTLINE_MAX_CHARS", () => {
    const fields = Array.from({ length: 12 }, (_, i) => `field_${i}_${"f".repeat(40)}`);
    const one =
      outlineText(x({ islands: [isl({ fields, ids: ["a|b", "c\nd", "e".repeat(100)] })] })).split("\n")[2] ?? "";
    expect(one.startsWith("Island items: 4 rows; fields field_0_")).toBe(true);
    expect(one).toContain("…; ids a\\|b, c ⏎ d, ");
    expect(one.length).toBeLessThan(330);
    const big = x({
      description: "d".repeat(300),
      lines: Array.from({ length: 70 }, (_, i) => `${i % 5 === 0 ? "### " : ""}${"я".repeat(99)}`),
      lineTotal: 70,
      notes: "n".repeat(2_000),
      islands: Array.from({ length: 8 }, (_, i) =>
        isl({ id: `i${"x".repeat(60)}${i}`, fields, ids: ["z".repeat(200)] }),
      ),
      skipped: Array.from({ length: 16 }, (_, i) => ({ id: `s${"y".repeat(60)}${i}`, reason: "too_large" as const })),
    });
    const text = outlineText(big);
    expect(text.length).toBeLessThanOrEqual(OUTLINE_HINT.length + 1 + OUTLINE_MAX_CHARS);
    expect(text.endsWith("…")).toBe(true);
  });
});
