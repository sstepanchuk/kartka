// The extract's JSON islands (view/extract/islands.ts; ARCHITECTURE 9.10 step 6).
import { describe, expect, it } from "vitest";
import { EXTRACT_LIMITS, type Extract } from "../../../src/view/extract/model.ts";
import { extractForPublish, extractView } from "../../../src/view/extract/index.ts";
import { CARS_HTML, SHOP_HTML, island } from "../fixtures.ts";

describe("extractView: islands", () => {
  it("the shopping list: fields, escaped cells, ids, keyed", async () => {
    const x = await extractView(SHOP_HTML);
    expect(x.title).toBe("Weekly shopping");
    expect(x.description).toBe("One shop trip. Tick an item when it is in the basket.");
    expect(x.lines).toEqual([
      "### Weekly shopping",
      "Prices from the shop's site, as of 20.12. Help (https://kartka.example.com/help)",
      "Button: Hide bought items",
    ]);
    expect(x.notes).toBe("ticks/\\<item id\\> with done: true means bought.");
    expect(x.islands).toEqual([
      {
        id: "items",
        fields: ["name", "price", "note"],
        moreFields: [],
        keyed: true,
        ids: ["bread", "milk", "eggs"],
        allIds: ["bread", "milk", "eggs"],
        partlyKnown: false,
        rows: [
          ["Bread", "1.20 €", ""],
          ["Milk, 1 l", "0.89 €", ""],
          ["Eggs, 10", "2.10 €", "free range \\| large"],
        ],
        total: 3,
      },
    ]);
    expect(x.skipped).toEqual([]);
  });

  it("the car comparison: numbers stay numbers", async () => {
    const x = await extractView(CARS_HTML);
    expect(x.islands[0]?.fields).toEqual(["name", "price_eur", "specs"]);
    expect(x.islands[0]?.rows[0]).toEqual(["Kia Ceed", "14500", "2022 · 83 000 km · manual"]);
    expect(x.lines).toEqual([
      "### Choosing a car",
      "Two people vote on used cars for sale. Budget: about 15 000 €.",
      "Button: All",
      "Button: Votes",
    ]);
  });

  it("skip reasons: bad id, invalid JSON, not rows, too many; a hidden island is nowhere", async () => {
    const many = Array.from({ length: 9 }, (_, i) => island(`i${i}`, [{ id: "a" }])).join("");
    const x = await extractView(
      island("bad id!", [{ id: "a" }]) +
        island("broken", '[{"id": 1,]') +
        island("obj", { id: "a" }) +
        island("emptyarr", []) +
        island("nums", [1, 2]) +
        island("nested", [[{ id: "a" }]]) +
        island("secret", [{ id: "s" }], ' data-agent="hide"') +
        many,
    );
    expect(x.islands.map((i) => i.id)).toEqual(["i0", "i1", "i2", "i3", "i4", "i5", "i6", "i7"]);
    expect(x.skipped).toEqual([
      { id: "bad id!", reason: "bad_id" },
      { id: "broken", reason: "invalid_json" },
      { id: "obj", reason: "not_rows" },
      { id: "emptyarr", reason: "not_rows" },
      { id: "nums", reason: "not_rows" },
      { id: "nested", reason: "not_rows" },
      { id: "i8", reason: "too_many" },
    ]);
    const p = await extractForPublish(island("broken", "{") + island("x y", []) + island("ok", [{ id: 1 }]));
    expect(p.invalid).toEqual(["broken"]);
    expect(p.badShape).toEqual(["x y"]);
  });

  it("an island over 256 KiB is too_large; a bad id is escaped in the skip line", async () => {
    const big = [{ id: "a", text: "é".repeat(140 * 1024) }]; // 280 KiB of UTF-8 in fewer than 256 Ki characters
    const x = await extractView(island("big", big) + island("x|[y]`", [{ id: "a" }]));
    expect(x.skipped).toEqual([
      { id: "big", reason: "too_large" },
      { id: "x\\|\\[y\\]\\`", reason: "bad_id" },
    ]);
  });

  it("keyed: every row has a unique string or finite-number id; allIds keeps only path-safe ids", async () => {
    const x = await extractView(
      island("ok", [{ id: 1 }, { id: "b" }, { id: "c d" }, { id: 2.5 }]) +
        island("dup", [{ id: "a" }, { id: "a" }]) +
        island("missing", [{ id: "a" }, { name: "no id" }]) +
        island("mixed", [{ id: 1 }, { id: "1" }]) +
        island("objid", [{ id: { x: 1 } }]),
    );
    const by = new Map(x.islands.map((i) => [i.id, i]));
    expect(by.get("ok")).toMatchObject({ keyed: true, ids: ["1", "b", "c d", "2.5"], allIds: ["1", "b"] });
    expect(by.get("dup")?.keyed).toBe(false);
    expect(by.get("missing")).toMatchObject({ keyed: false, ids: ["a", ""], rows: [[""], ["no id"]] });
    expect(by.get("mixed")?.keyed).toBe(false);
    expect(by.get("objid")).toMatchObject({ keyed: false, ids: [""] });
  });

  it("fields: first-seen order, at most 12, the rest named; names and cells escaped; __proto__ is a plain key", async () => {
    const row: Record<string, unknown> = { id: "r" };
    for (let i = 0; i < 15; i++) row[`f${i}`] = i;
    const x = await extractView(
      island("wide", [row]) +
        island("odd", '[{"id":"a","a|b":"x\\ny","__proto__":"p","constructor":{"k":[1,2]}},{"id":"b","late":true}]'),
    );
    const wide = x.islands[0] as Extract["islands"][number];
    expect(wide.fields).toEqual(Array.from({ length: 12 }, (_, i) => `f${i}`));
    expect(wide.moreFields).toEqual(["f12", "f13", "f14"]);
    expect(wide.rows[0]).toEqual(Array.from({ length: 12 }, (_, i) => String(i)));
    const odd = x.islands[1] as Extract["islands"][number];
    expect(odd.fields).toEqual(["a\\|b", "__proto__", "constructor", "late"]);
    expect(odd.rows).toEqual([
      ["x ⏎ y", "p", '{"k":\\[1,2\\]}', ""],
      ["", "", "", "true"],
    ]);
  });

  it("rows: at most 200 per island, and all island tables within 7,000 characters; ids of all rows stay", async () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ id: `r${i}`, v: "x" }));
    const x = await extractView(island("long", rows));
    const long = x.islands[0] as Extract["islands"][number];
    expect(long.rows).toHaveLength(200);
    expect(long.total).toBe(300);
    expect(long.allIds).toHaveLength(300);
    const wide = Array.from({ length: 100 }, (_, i) => ({ id: `w${i}`, text: "y".repeat(200) }));
    const y = await extractView(island("a", wide) + island("b", wide));
    const [a, b] = y.islands as [Extract["islands"][number], Extract["islands"][number]];
    expect(a.rows.length).toBeGreaterThan(20);
    expect(a.rows.length).toBeLessThan(40);
    expect(b.rows).toHaveLength(0);
    expect(b.total).toBe(100);
    const size = a.rows.reduce((n, r, i) => n + `| ${a.ids[i]} | ${r.join(" | ")} |`.length + 1, 0);
    expect(size).toBeLessThanOrEqual(EXTRACT_LIMITS.islandTableChars);
  });

  it("allIds stops at 2,000 for all islands together: the island past the cap is partly known", async () => {
    const rows = (p: string, n: number) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}` }));
    const x = await extractView(island("a", rows("a", 1_500)) + island("b", rows("b", 800)));
    const [a, b] = x.islands as [Extract["islands"][number], Extract["islands"][number]];
    expect(a).toMatchObject({ partlyKnown: false, keyed: true });
    expect(a.allIds).toHaveLength(1_500);
    expect(b).toMatchObject({ partlyKnown: true, keyed: true });
    expect(b.allIds).toHaveLength(500);
  });
});
