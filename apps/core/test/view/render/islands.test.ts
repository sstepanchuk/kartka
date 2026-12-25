// Merge by id and the island tables (view/render/islands.ts; ARCHITECTURE 9.10 step 5).
import type { LiveDoc } from "@kartka/proto/data";
import { describe, expect, it } from "vitest";
import { isLoaded, mergeIslands } from "../../../src/view/render/islands.ts";
import type { AgentViewData, DocStub } from "../../../src/contracts/artifact-rpc.ts";
import { URLS, agentView, doc, emptyExtract, fenced, isl, render, stub, viewData } from "../fixtures.ts";

describe("mergeIslands and isLoaded", () => {
  const data = (docs: (LiveDoc | DocStub)[], over: Partial<AgentViewData> = {}) => viewData(docs, over);

  it("a keyed island takes a collection when at least one and at least half of its loaded documents match", () => {
    const items = isl("items", ["name"], ["a", "b", "c"]);
    const half = mergeIslands([items], data([doc("t/a", {}), doc("t/b", {}), doc("t/x", {}), doc("t/y", {})]));
    expect(half.merged.get("items")).toEqual([{ collection: "t", fields: [] }]);
    expect(half.orphans.get("t")?.map((d) => d.path)).toEqual(["t/x", "t/y"]);
    const less = mergeIslands([items], data([doc("t/a", {}), doc("t/x", {}), doc("t/y", {})]));
    expect(less.merged.size).toBe(0);
    expect(less.plain).toEqual(["t"]);
  });

  it("keyed is decided over all rows; exactly one island may qualify", () => {
    const notKeyed = isl("items", ["name"], ["a"], { keyed: false });
    expect(mergeIslands([notKeyed], data([doc("t/a", {})])).plain).toEqual(["t"]);
    const two = mergeIslands([isl("one", [], ["a"]), isl("two", [], ["a", "b"])], data([doc("t/a", {})]));
    expect(two.plain).toEqual(["t"]);
  });

  it("documents of rows not shown are counted, not orphans; a partly known island has no orphans", () => {
    const items = isl("items", [], ["a", "b"], { allIds: ["a", "b", "c", "d"], total: 4 });
    const m = mergeIslands([items], data([doc("t/a", {}), doc("t/c", {}), doc("t/d", {}), doc("t/z", {})]));
    expect(m.hidden.get("t")).toBe(2);
    expect(m.orphans.get("t")?.map((d) => d.path)).toEqual(["t/z"]);
    const partly = isl("items", [], ["a"], { allIds: ["a", "b"], partlyKnown: true, total: 5000 });
    const p = mergeIslands([partly], data([doc("t/a", {}), doc("t/b", {}), doc("t/zz", {})]));
    expect(p.orphans.size).toBe(0);
    expect(p.hidden.get("t")).toBe(2);
  });

  it("several collections into one island, fields in first-seen order", () => {
    const m = mergeIslands(
      [isl("items", [], ["a", "b"])],
      data([doc("notes/a", { text: "x" }), doc("ticks/a", { done: true }), doc("ticks/b", { by: "Sam", done: false })]),
    );
    expect(m.merged.get("items")).toEqual([
      { collection: "notes", fields: ["text"] },
      { collection: "ticks", fields: ["done", "by"] },
    ]);
  });

  it("isLoaded: after the request's after, up to the DO's cut", () => {
    const d = data([doc("t/b", {}), doc("t/m", {})], { more: true, after: "t/m" });
    expect(isLoaded("t/a", d)).toBe(true);
    expect(isLoaded("t/m", d)).toBe(true);
    expect(isLoaded("t/z", d)).toBe(false);
    expect(isLoaded("t/a", d, "t/a")).toBe(false);
    expect(isLoaded("t/c", d, "t/a")).toBe(true);
    expect(isLoaded("t/z", data([doc("t/b", {})]))).toBe(true);
  });

  it("in the table: stubs, (no document) inside the loaded range, (not loaded) past the DO's cut", () => {
    const x = emptyExtract({ islands: [isl("items", ["name"], ["a", "b", "c", "z"])] });
    const docs = [doc("ticks/a", { done: true }), stub("ticks/c", 70_000)];
    const body = fenced(
      render({ extract: x, view: agentView({}, data(docs, { counts: { ticks: 5 }, more: true, after: "ticks/m" })) }),
    );
    expect(body).toContain(
      [
        "| id | name | ticks.done |",
        "|---|---|---|",
        "| a | name of a | true |",
        "| b | name of b | (no document) |",
        "| c | name of c | (document of 70000 bytes) |",
        "| z | name of z | (not loaded) |",
        `(2 of 5 documents of ticks loaded; rows marked "not loaded" may have state: ${URLS.dataJson}?collection=ticks)`,
      ].join("\n"),
    );
    // The DO cut the page: the data part says where to go on.
    expect(body).toContain(`(cut here; more data: ${URLS.view}?after=ticks%2Fm; all of ticks as JSON:`);
    expect(render({ extract: x, view: agentView({}, data(docs, { more: true, after: "ticks/m" })) })).toContain(
      `- Next data page: ${URLS.view}?after=ticks%2Fm\n`,
    );
  });

  it("in the table: the line for documents of rows not shown, merged fields past 4, island fields past 12", () => {
    const x = emptyExtract({
      islands: [isl("items", ["name"], ["a"], { allIds: ["a", "b"], total: 2, moreFields: ["extra\\|1"] })],
    });
    const docs = [doc("t/a", { f1: 1, f2: 2, f3: 3, f4: 4, f5: 5 }), doc("t/b", { f1: 1 })];
    const body = fenced(render({ extract: x, view: agentView({}, viewData(docs)) }));
    expect(body).toContain("| id | name | t.f1 | t.f2 | t.f3 | t.f4 |\n");
    expect(body).toContain("(1 more row of items is not available as text)");
    expect(body).toContain("(more fields, not shown here: extra\\|1, t.f5)");
    expect(body).toContain(`(1 document of t belongs to rows not shown here: ${URLS.dataJson}?collection=t)`);
  });
});
