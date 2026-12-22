// proto query.ts, which the shell runs over its cache and outbox: query evaluation and write ops must agree with the
// server (apps/core/src/do/store.ts; the e2e test checks the ops against the real store).
import type { BridgeDoc } from "@kartka/proto/bridge";
import { DOC_MAX_BYTES, type JsonObject, type Query } from "@kartka/proto/data";
import { applyOp, coalesce, mergePatch, mergePatches, runQuery } from "@kartka/proto/query";
import { describe, expect, it } from "vitest";

const d = (id: string, data: JsonObject): BridgeDoc => ({ path: `c/${id}`, id, data, v: 1 });
const ids = (docs: BridgeDoc[], q: Omit<Query, "collection">): string[] => runQuery(docs, { collection: "c", ...q }).map((x) => x.id);

const DOCS = [
  d("a", { x: 1, s: "b", t: ["k", 2], n: { p: 3 } }),
  d("b", { x: "1", s: "a" }),
  d("c", { x: null, s: "\u{1F600}" }),
  d("d", { x: true, s: "\uFFFF" }),
  d("e", { x: 2.5, t: [] }),
  d("f", {}),
  d("g", { x: [1] }),
  d("h", { x: { y: 1 } }),
  d("i", { x: false }),
];

describe("where", () => {
  it("== and in need the same JSON type", () => {
    expect(ids(DOCS, { where: [{ field: "x", op: "==", value: 1 }] })).toEqual(["a"]);
    expect(ids(DOCS, { where: [{ field: "x", op: "==", value: null }] })).toEqual(["c"]);
    expect(ids(DOCS, { where: [{ field: "x", op: "in", value: ["1", true, 2.5] }] })).toEqual(["b", "d", "e"]);
  });

  it("!= needs the field present", () => {
    expect(ids(DOCS, { where: [{ field: "x", op: "!=", value: 1 }] })).toEqual(["b", "c", "d", "e", "g", "h", "i"]);
  });

  it("ranges compare only the same type; null matches only <= and >=", () => {
    expect(ids(DOCS, { where: [{ field: "x", op: ">", value: 0 }] })).toEqual(["a", "e"]);
    expect(ids(DOCS, { where: [{ field: "x", op: ">", value: false }] })).toEqual(["d"]);
    expect(ids(DOCS, { where: [{ field: "x", op: "<=", value: null }] })).toEqual(["c"]);
    expect(ids(DOCS, { where: [{ field: "x", op: "<", value: null }] })).toEqual([]);
    // Code point order: U+1F600 sorts after U+FFFF, unlike UTF-16 units.
    expect(ids(DOCS, { where: [{ field: "s", op: ">", value: "\uFFFF" }] })).toEqual(["c"]);
  });

  it("array-contains and nested fields; paths never index arrays", () => {
    expect(ids(DOCS, { where: [{ field: "t", op: "array-contains", value: 2 }] })).toEqual(["a"]);
    expect(ids(DOCS, { where: [{ field: "n.p", op: "==", value: 3 }] })).toEqual(["a"]);
    expect(ids(DOCS, { where: [{ field: "x.0", op: "==", value: 1 }] })).toEqual([]);
    expect(ids(DOCS, { where: [{ field: "x.y", op: "==", value: 1 }] })).toEqual(["h"]);
  });
});

describe("orderBy and limit", () => {
  it("orders null < boolean < number < string < array < object, missing last, ties by path", () => {
    expect(ids(DOCS, { orderBy: { field: "x", dir: "asc" } })).toEqual(["c", "i", "d", "a", "e", "b", "g", "h", "f"]);
    expect(ids(DOCS, { orderBy: { field: "x", dir: "desc" } })).toEqual(["h", "g", "b", "e", "a", "d", "i", "c", "f"]);
    expect(ids([d("z", { k: 1 }), d("y", { k: 1 }), d("x", {})], { orderBy: { field: "k", dir: "desc" } })).toEqual(["y", "z", "x"]);
  });

  it("defaults to id order and applies limit after sorting", () => {
    expect(ids([d("b", {}), d("a", {}), d("c", {})], { limit: 2 })).toEqual(["a", "b"]);
  });
});

describe("patches", () => {
  it("mergePatch follows the server's update", () => {
    expect(mergePatch({ a: 1, o: { k: 1, j: 2 }, s: "x" }, { a: { __delete__: true }, o: { j: { __delete__: true }, m: 3 }, s: { y: 1 } })).toEqual({
      o: { k: 1, m: 3 },
      s: { y: 1 },
    });
  });

  it("mergePatches refuses what one patch cannot say", () => {
    expect(mergePatches({ a: 1, o: { x: 1 } }, { o: { y: 2 }, b: [1] })).toEqual({ a: 1, o: { x: 1, y: 2 }, b: [1] });
    expect(mergePatches({ o: { __delete__: true } }, { o: { y: 2 } })).toBeNull();
    expect(mergePatches({ o: 5 }, { o: { y: 2 } })).toBeNull();
    expect(mergePatches({ o: { y: 2 } }, { o: { __delete__: true } })).toEqual({ o: { __delete__: true } });
  });

  it("coalesce joins set/update pairs only, never with ifVersion or after a delete", () => {
    const p = "c/a";
    expect(coalesce({ op: "set", path: p, data: { a: 1 } }, { op: "set", path: p, data: { b: 1 } })).toEqual({ op: "set", path: p, data: { b: 1 } });
    expect(coalesce({ op: "update", path: p, data: { a: 1 } }, { op: "set", path: p, data: { b: 1 } })).toBeNull();
    expect(coalesce({ op: "set", path: p, data: { a: 1 } }, { op: "delete", path: p })).toBeNull();
    expect(coalesce({ op: "delete", path: p }, { op: "set", path: p, data: {} })).toBeNull();
    expect(coalesce({ op: "update", path: p, data: { a: 1 } }, { op: "update", path: p, data: { b: 1 }, ifVersion: 2 })).toBeNull();
    expect(coalesce({ op: "set", path: p, data: { a: 1 } }, { op: "update", path: p, data: { o: { x: 1 } } })).toEqual({
      op: "set",
      path: p,
      data: { a: 1, o: { x: 1 } },
    });
    expect(coalesce({ op: "update", path: p, data: { a: 1 } }, { op: "update", path: "c/b", data: { b: 1 } })).toBeNull();
  });

  it("coalesce never joins into an op over DOC_MAX_BYTES that its parts are not", () => {
    const p = "c/a";
    const half = "x".repeat(DOC_MAX_BYTES / 2);
    expect(coalesce({ op: "update", path: p, data: { a: half } }, { op: "update", path: p, data: { b: half } })).toBeNull();
    expect(coalesce({ op: "set", path: p, data: { a: half } }, { op: "update", path: p, data: { b: half } })).toBeNull();
    expect(coalesce({ op: "update", path: p, data: { a: half } }, { op: "update", path: p, data: { a: "y" } })).toEqual({ op: "update", path: p, data: { a: "y" } });
  });

  it("applyOp: update on a missing document is not_found; delete leaves nothing", () => {
    expect(applyOp(null, { op: "update", path: "c/a", data: { a: 1 } })).toBe("not_found");
    expect(applyOp({ a: 1 }, { op: "set", path: "c/a", data: { b: 1 } })).toEqual({ b: 1 });
    expect(applyOp({ a: 1 }, { op: "update", path: "c/a", data: { b: 1 } })).toEqual({ a: 1, b: 1 });
    expect(applyOp({ a: 1 }, { op: "delete", path: "c/a" })).toBeNull();
  });
});
