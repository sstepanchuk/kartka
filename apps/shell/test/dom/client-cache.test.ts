// The card's document cache (client/cache.ts): the optimistic overlay of the outbox, the views' keys, collection
// loads, tombstones.
import type { WriteOp } from "@kartka/proto/data";
import { describe, expect, it } from "vitest";
import { bridgeCurrent, DocCache, type PendingWrite } from "../../src/client/cache.ts";

function pending(rid: number, ops: WriteOp[]): PendingWrite {
  return { rid, ops, holdUntil: null, sent: false, stamp: rid, waiters: [] };
}

describe("DocCache", () => {
  it("overlays pending ops in order and rolls back when they are taken", () => {
    const c = new DocCache();
    c.replaceAll([{ path: "t/1", id: "1", data: { a: 1 }, v: 1, seq: 1 }], 1, ["big"]);
    expect(c.isLoaded("t")).toBe(true);
    expect(c.isLoaded("big")).toBe(false);
    c.outbox.push(pending(1, [{ op: "update", path: "t/1", data: { b: 2 } }]));
    c.outbox.push(
      pending(2, [
        { op: "set", path: "t/2", data: { z: 1 } },
        { op: "delete", path: "t/1" },
      ]),
    );
    expect(c.view("t/1")).toBeNull();
    expect(c.children("t").map((d) => [d.path, d.pending])).toEqual([["t/2", true]]);
    c.take(2);
    expect(c.view("t/1")).toEqual({ path: "t/1", data: { a: 1, b: 2 }, v: 1, pending: true, key: "1.1" });
    c.confirm([{ op: "update", path: "t/1", data: { b: 2 } }], [{ path: "t/1", v: 2, seq: 7 }]);
    c.take(1);
    expect(c.view("t/1")).toEqual({ path: "t/1", data: { a: 1, b: 2 }, v: 2, pending: false, key: "7" });
    expect(c.seq).toBe(7);
  });

  it("a view's key changes with every change reads can see, and only then", () => {
    const c = new DocCache();
    c.replaceAll([{ path: "t/1", id: "1", data: { a: 1 }, v: 1, seq: 3 }], 3, []);
    const keys = new Set<string>();
    const key = (): string => c.view("t/1")?.key ?? "absent";
    keys.add(key());
    const a = pending(1, [{ op: "update", path: "t/1", data: { b: 1 } }]);
    const b = pending(2, [{ op: "update", path: "t/1", data: { b: 2 } }]);
    c.outbox.push(a, b);
    keys.add(key());
    // A write joining a pending one changes its ops and its stamp.
    a.ops = [{ op: "update", path: "t/1", data: { b: 1, c: 1 } }];
    a.stamp = 3;
    keys.add(key());
    // The first one fails: its effect goes, though the last pending write is the same.
    c.take(1);
    keys.add(key());
    expect(keys.size).toBe(4);
    expect(key()).toBe(key());
  });

  it("an update of an absent document stays absent in the overlay", () => {
    const c = new DocCache();
    c.replaceAll([], 0, []);
    c.outbox.push(pending(1, [{ op: "update", path: "t/9", data: { b: 2 } }]));
    expect(c.view("t/9")).toBeNull();
    expect(c.children("t")).toEqual([]);
  });

  it("loadCollection replaces only direct children; tombstones delete", () => {
    const c = new DocCache();
    c.replaceAll(
      [
        { path: "b/1", id: "1", data: {}, v: 1, seq: 1 },
        { path: "b/1/s/1", id: "1", data: {}, v: 1, seq: 1 },
      ],
      1,
      ["b"],
    );
    c.loadCollection("b", [{ path: "b/2", id: "2", data: {}, v: 1, seq: 2 }], 3);
    expect(c.children("b").map((d) => d.path)).toEqual(["b/2"]);
    expect(c.children("b/1/s").map((d) => d.path)).toEqual(["b/1/s/1"]);
    c.applyChanges([{ path: "b/2", id: "2", data: null, v: 2, seq: 4, deleted: true }], 4);
    expect(c.children("b")).toEqual([]);
    expect(c.isLoaded("b")).toBe(true);
  });

  it("bridgeCurrent drops tombstones", () => {
    expect(bridgeCurrent({ path: "a/b", id: "b", data: null, v: 3, seq: 1, deleted: true })).toBeNull();
    expect(bridgeCurrent(null)).toBeNull();
    expect(bridgeCurrent({ path: "a/b", id: "b", data: { x: 1 }, v: 3, seq: 1 })).toEqual({
      path: "a/b",
      id: "b",
      data: { x: 1 },
      v: 3,
    });
  });
});
