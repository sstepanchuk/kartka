// store module tests (ARCHITECTURE 5.2): DocStore over a real ArtifactDO's SQLite, with a fake clock.
import type {
  DocSnapshot,
  JsonObject,
  JsonPrimitive,
  JsonValue,
  PatchObject,
  Query,
  WhereClause,
  WhereOp,
  WriteOp,
} from "@kartka/proto/data";
import { DOC_MAX_BYTES, IN_VALUES_MAX, QUERY_LIMIT_MAX, TOMBSTONE_TTL_MS, WHERE_MAX } from "@kartka/proto/data";
import { jsonByteLength } from "@kartka/proto/json";
import type { WriteMark } from "@kartka/proto/ws";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  ORDER_KEY_MAX,
  readCursorError,
  type ReadCursor,
  type StorePage,
  type StoreWriteOk,
  type StoreWriteResult,
} from "../../src/contracts/artifact-rpc.ts";
import { DocStore, PURGE_INTERVAL_MS, WRITE_CLIENTS_KEPT, type StoreWriteMark } from "../../src/do/store.ts";
import { ARTIFACT_META, ARTIFACT_MIGRATIONS, migrate } from "../../src/do/schema.ts";

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;

type Clock = { now: number };
type Counted = {
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">;
  written: () => number;
  reset: () => void;
};

type Ctx = {
  store: DocStore;
  clock: Clock;
  storage: DurableObjectStorage;
  /** Rows written by every statement since the last `reset()` (cursors are drained to settle the count). */
  written: () => number;
  resetCount: () => void;
  /** A new DocStore on the same storage, as after an eviction. */
  reopen: () => DocStore;
};

let seqName = 0;

// Each test gets its own DO (storage is shared within a file).
async function withStore(fn: (ctx: Ctx) => void): Promise<void> {
  const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName(`store-test-${seqName++}`));
  await runInDurableObject(stub, (_instance, state) => {
    migrate(state.storage, ARTIFACT_MIGRATIONS); // the store's tables: an id never created has none (item B10)
    const clock: Clock = { now: T0 };
    const counted = counting(state.storage);
    const store = new DocStore(counted.storage, () => clock.now);
    fn({
      store,
      clock,
      storage: state.storage,
      written: counted.written,
      resetCount: counted.reset,
      reopen: () => new DocStore(state.storage, () => clock.now),
    });
  });
}

// Same idea as test/do/schema.test.ts: a proxy on sql.exec that keeps every cursor.
function counting(storage: DurableObjectStorage): Counted {
  let cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const sql = new Proxy(storage.sql, {
    get(target, prop) {
      if (prop !== "exec") return Reflect.get(target, prop, target);
      return (query: string, ...bindings: unknown[]) => {
        const c = target.exec(query, ...bindings);
        cursors.push(c);
        return c;
      };
    },
  });
  return {
    storage: { sql, transactionSync: (f) => storage.transactionSync(f) },
    written: () => cursors.reduce((n, c) => (c.toArray(), n + c.rowsWritten), 0),
    reset: () => {
      cursors = [];
    },
  };
}

/** A parsed `wid` (proto parseWriteId). */
function mk(client: string, n: number): WriteMark {
  return { client, n };
}

/** An agent's mark as the DO passes it: caller prefix, exact match. */
function agent(client: string, n: number): StoreWriteMark {
  return { client, n, exact: true };
}

function ok(r: StoreWriteResult): StoreWriteOk {
  if (!r.ok) throw new Error(`write failed: ${JSON.stringify(r)}`);
  return r;
}

function set(path: string, data: JsonObject, ifVersion?: number): WriteOp {
  return ifVersion === undefined ? { op: "set", path, data } : { op: "set", path, data, ifVersion };
}
function update(path: string, data: PatchObject, ifVersion?: number): WriteOp {
  return ifVersion === undefined ? { op: "update", path, data } : { op: "update", path, data, ifVersion };
}
function del(path: string, ifVersion?: number): WriteOp {
  return ifVersion === undefined ? { op: "delete", path } : { op: "delete", path, ifVersion };
}

function meta(storage: DurableObjectStorage, k: string): string | undefined {
  return storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v;
}

function ids(docs: DocSnapshot[]): string[] {
  return docs.map((d) => d.id);
}

/** One page with room for everything and every document whole: the read's semantics without its paging. */
function read(
  store: DocStore,
  query: Query | null,
  opts: { since?: number; cursor?: ReadCursor } = {},
): StorePage<DocSnapshot> {
  return store.page(query, { maxBytes: Number.MAX_SAFE_INTEGER, whole: true, ...opts });
}

// =========================================================================================================

describe("writes", () => {
  it("set, update and delete produce their documented v and seq", async () => {
    await withStore(({ store }) => {
      expect(store.currentSeq()).toBe(0);
      const a = ok(store.applyWrite([set("t/a", { x: 1 })], "ann"));
      expect(a.results).toEqual([{ path: "t/a", v: 1, seq: 1 }]);
      expect(a.seq).toBe(1);
      expect(a.replayed).toBe(false);
      expect(a.changed).toEqual([{ path: "t/a", id: "a", data: { x: 1 }, v: 1, seq: 1 }]);

      const b = ok(store.applyWrite([update("t/a", { y: 2 })], "bob"));
      expect(b.results).toEqual([{ path: "t/a", v: 2, seq: 2 }]);
      expect(store.get("t/a")).toEqual({ path: "t/a", id: "a", data: { x: 1, y: 2 }, v: 2, seq: 2 });

      const c = ok(store.applyWrite([del("t/a")], "ann"));
      expect(c.results).toEqual([{ path: "t/a", v: 3, seq: 3 }]);
      expect(c.changed).toEqual([{ path: "t/a", id: "a", data: null, v: 3, seq: 3, deleted: true }]);
      expect(store.get("t/a")).toEqual({ path: "t/a", id: "a", data: null, v: 3, seq: 3, deleted: true });

      // A set over a tombstone continues from its v.
      const d = ok(store.applyWrite([set("t/a", { z: true })], "ann"));
      expect(d.results).toEqual([{ path: "t/a", v: 4, seq: 4 }]);
      expect(store.currentSeq()).toBe(4);
    });
  });

  it("stores who wrote and when", async () => {
    await withStore(({ store, storage, clock }) => {
      clock.now = T0 + 5;
      ok(store.applyWrite([set("t/a", { x: 1 })], "ann"));
      const row = storage.sql.exec<{ by: string; at: number }>("SELECT by, at FROM docs WHERE path = 't/a'").one();
      expect(row).toEqual({ by: "ann", at: T0 + 5 });
    });
  });

  it("a write that changes nothing keeps the seq and writes nothing", async () => {
    await withStore(({ store, written, resetCount }) => {
      ok(store.applyWrite([set("t/a", { x: 1 })], "ann"));
      ok(store.applyWrite([del("t/b")], "ann"));
      expect(store.currentSeq()).toBe(1); // the no-op delete took no seq
      ok(store.applyWrite([set("t/b", { x: 1 }), del("t/b")], "ann")); // t/b: tombstone v2 at seq 2
      ok(store.applyWrite([set("t/c", {})], "ann")); // seq 3
      expect(store.currentSeq()).toBe(3);

      resetCount();
      const absent = ok(store.applyWrite([del("t/none")], "ann"));
      expect(absent).toEqual({
        ok: true,
        results: [{ path: "t/none", v: 0, seq: 3 }],
        changed: [],
        seq: 3,
        replayed: false,
      });
      // A tombstone reports its own seq; an absent path reports currentSeq.
      const tomb = ok(store.applyWrite([del("t/b"), del("t/none")], "ann"));
      expect(tomb.results).toEqual([
        { path: "t/b", v: 2, seq: 2 },
        { path: "t/none", v: 0, seq: 3 },
      ]);
      expect(tomb.changed).toEqual([]);
      expect(written()).toBe(0);
      expect(store.currentSeq()).toBe(3);
    });
  });

  it("every result of a changing write carries its one new seq", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("t/a", { x: 1 })], "ann"));
      const r = ok(store.applyWrite([set("t/b", {}), del("t/none"), update("t/a", { x: 2 })], "ann"));
      expect(r.seq).toBe(2);
      expect(r.results.map((x) => x.seq)).toEqual([2, 2, 2]);
      expect(r.results.map((x) => x.v)).toEqual([1, 0, 2]);
      expect(r.changed.map((c) => c.path)).toEqual(["t/b", "t/a"]);
    });
  });

  it("merges: nested objects merge, arrays replace, __delete__ removes, null is kept, deleting a missing field is a no-op", async () => {
    await withStore(({ store }) => {
      ok(
        store.applyWrite(
          [set("t/a", { keep: 1, nested: { a: 1, b: { c: 1, d: 2 } }, arr: [1, 2, 3], gone: "x", n: 5, prim: 1 })],
          "ann",
        ),
      );
      ok(
        store.applyWrite(
          [
            update("t/a", {
              nested: { b: { d: { __delete__: true }, e: 3 }, f: [9] },
              arr: [4],
              gone: { __delete__: true },
              missing: { __delete__: true },
              n: null,
              prim: { into: { x: 1, y: { __delete__: true } } },
              fresh: { deep: { __delete__: true }, k: "v" },
            }),
          ],
          "ann",
        ),
      );
      expect(store.get("t/a")?.data).toEqual({
        keep: 1,
        nested: { a: 1, b: { c: 1, e: 3 }, f: [9] },
        arr: [4],
        n: null,
        prim: { into: { x: 1 } },
        fresh: { k: "v" },
      });
    });
  });

  it("update on an absent or tombstoned document is not_found", async () => {
    await withStore(({ store }) => {
      expect(store.applyWrite([update("t/a", { x: 1 })], "ann")).toEqual({
        ok: false,
        error: "not_found",
        index: 0,
        path: "t/a",
      });
      ok(store.applyWrite([set("t/b", { x: 1 })], "ann"));
      ok(store.applyWrite([del("t/b")], "ann"));
      expect(store.applyWrite([update("t/b", { x: 1 })], "ann")).toEqual({
        ok: false,
        error: "not_found",
        index: 0,
        path: "t/b",
      });
      expect(store.currentSeq()).toBe(2);
    });
  });

  it("ifVersion: match applies, mismatch is a conflict with the current document", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("t/a", { x: 1 }, 0)], "ann")); // 0 on absent
      ok(store.applyWrite([update("t/a", { x: 2 }, 1)], "ann")); // match
      const live = store.applyWrite([update("t/a", { x: 3 }, 1)], "ann");
      expect(live).toEqual({
        ok: false,
        error: "conflict",
        index: 0,
        path: "t/a",
        current: { path: "t/a", id: "a", data: { x: 2 }, v: 2, seq: 2 },
      });
      // 0 on a live document is a conflict too.
      expect(store.applyWrite([set("t/a", {}, 0)], "ann")).toMatchObject({
        ok: false,
        error: "conflict",
        current: { v: 2 },
      });

      // Absent: current is null.
      expect(store.applyWrite([set("t/none", {}, 3)], "ann")).toEqual({
        ok: false,
        error: "conflict",
        index: 0,
        path: "t/none",
        current: null,
      });

      // Tombstone: current is the tombstone; 0 matches it, and so does its own v.
      ok(store.applyWrite([del("t/a", 2)], "ann"));
      expect(store.applyWrite([set("t/a", {}, 2)], "ann")).toEqual({
        ok: false,
        error: "conflict",
        index: 0,
        path: "t/a",
        current: { path: "t/a", id: "a", data: null, v: 3, seq: 3, deleted: true },
      });
      expect(ok(store.applyWrite([set("t/a", { back: 1 }, 0)], "ann")).results).toEqual([
        { path: "t/a", v: 4, seq: 4 },
      ]);
      ok(store.applyWrite([del("t/a", 4)], "ann"));
      expect(ok(store.applyWrite([set("t/a", { again: 1 }, 5)], "ann")).results).toEqual([
        { path: "t/a", v: 6, seq: 6 },
      ]);
    });
  });

  it("requireIfVersion turns an op on a live document without ifVersion into a conflict", async () => {
    await withStore(({ store }) => {
      const req = { requireIfVersion: true };
      ok(store.applyWrite([set("t/a", { x: 1 })], "agent", req)); // absent: fine without ifVersion
      for (const op of [set("t/a", {}), update("t/a", { y: 1 }), del("t/a")]) {
        expect(store.applyWrite([op], "agent", req)).toMatchObject({
          ok: false,
          error: "conflict",
          index: 0,
          current: { v: 1 },
        });
      }
      ok(store.applyWrite([update("t/a", { y: 1 }, 1)], "agent", req));
      ok(store.applyWrite([del("t/a", 2)], "agent", req));
      // A tombstone is not live: set and delete need no ifVersion.
      ok(store.applyWrite([del("t/a")], "agent", req));
      ok(store.applyWrite([set("t/a", { z: 1 })], "agent", req));
      expect(store.get("t/a")).toMatchObject({ v: 4, data: { z: 1 } });
    });
  });

  it("requireIfVersion checks only the first op on a path: a document created or checked earlier in the write needs none", async () => {
    await withStore(({ store }) => {
      const req = { requireIfVersion: true };
      // New document, then an update of it in the same write.
      const created = ok(store.applyWrite([set("t/n", { a: 1 }), update("t/n", { b: 2 })], "agent", req));
      expect(created.results.map((r) => r.v)).toEqual([1, 2]);
      expect(store.get("t/n")).toMatchObject({ data: { a: 1, b: 2 }, v: 2 });
      // An existing document: the checked first op lets the second through; an unchecked first op still fails.
      ok(store.applyWrite([update("t/n", { c: 3 }, 2), update("t/n", { d: 4 })], "agent", req));
      expect(store.applyWrite([update("t/n", { e: 5 }), update("t/n", { f: 6 }, 3)], "agent", req)).toMatchObject({
        ok: false,
        error: "conflict",
        index: 0,
      });
    });
  });

  it("a write id makes a replay a no-op: same results shape, replayed, nothing written, even after another client's change", async () => {
    await withStore(({ store, written, resetCount }) => {
      const first = ok(store.applyWrite([set("t/x", { v: "A" })], "A", { writeId: mk("tab1", 1) }));
      expect(first.replayed).toBe(false);
      // Another client deletes it; the lost-ack replay must not bring it back.
      ok(store.applyWrite([del("t/x")], "B", { writeId: mk("tab2", 1) }));
      resetCount();
      const replay = ok(store.applyWrite([set("t/x", { v: "A" })], "A", { writeId: mk("tab1", 1) }));
      expect(replay).toEqual({
        ok: true,
        results: [{ path: "t/x", v: 2, seq: 2 }],
        changed: [],
        seq: 2,
        replayed: true,
      });
      expect(written()).toBe(0);
      expect(store.get("t/x")).toMatchObject({ deleted: true, v: 2 });
      // A conditional create that was applied is a replay too, not a conflict.
      ok(store.applyWrite([set("t/y", { n: 1 }, 0)], "A", { writeId: mk("tab1", 2) }));
      expect(store.applyWrite([set("t/y", { n: 1 }, 0)], "A", { writeId: mk("tab1", 2) })).toMatchObject({
        ok: true,
        replayed: true,
      });
      // A write id costs no extra row.
      resetCount();
      ok(store.applyWrite([set("t/z", {})], "A", { writeId: mk("tab1", 3) }));
      expect(written()).toBe(1);
    });
  });

  it("a replay is recognised after any number of writes by other clients, for every op kind and every write in flight", async () => {
    await withStore(({ store }) => {
      ok(
        store.applyWrite([set("t/s", { x: "A" }), set("t/u", { x: "A" }), set("t/d", { x: "A" })], "A", {
          writeId: mk("a", 1),
        }),
      );
      // Three writes of A in flight; their acks are lost.
      ok(store.applyWrite([set("t/s", { x: "A2" })], "A", { writeId: mk("a", 5) }));
      ok(store.applyWrite([update("t/u", { x: "A2" })], "A", { writeId: mk("a", 6) }));
      ok(store.applyWrite([del("t/d")], "A", { writeId: mk("a", 7) }));
      // Meanwhile B edits all three 100 times (B re-creates the deleted one).
      for (let i = 1; i <= 100; i++) {
        const n =
          i === 1
            ? [set("t/s", { x: `B${i}` }), update("t/u", { x: `B${i}` }), set("t/d", { x: `B${i}` })]
            : [update("t/s", { x: `B${i}` }), update("t/u", { x: `B${i}` }), update("t/d", { x: `B${i}` })];
        ok(store.applyWrite(n, "B", { writeId: mk("b", i) }));
      }
      // A reconnects and resends in order: every one is recognised, nothing of B's is undone.
      expect(ok(store.applyWrite([set("t/s", { x: "A2" })], "A", { writeId: mk("a", 5) })).replayed).toBe(true);
      expect(ok(store.applyWrite([update("t/u", { x: "A2" })], "A", { writeId: mk("a", 6) })).replayed).toBe(true);
      expect(ok(store.applyWrite([del("t/d")], "A", { writeId: mk("a", 7) })).replayed).toBe(true);
      for (const p of ["t/s", "t/u", "t/d"]) expect(store.get(p)).toMatchObject({ data: { x: "B100" } });
    });
  });

  it("an old socket's late frames and the resend on the new socket never apply a write twice, in any interleaving", async () => {
    // Frames of one socket arrive in order; the two sockets' frames interleave arbitrarily.
    const old = [1, 2, 3];
    const resend = [1, 2, 3];
    const orders: number[][] = [];
    const weave = (i: number, j: number, acc: number[]): void => {
      if (i === old.length && j === resend.length) return void orders.push(acc);
      if (i < old.length) weave(i + 1, j, [...acc, old[i]!]);
      if (j < resend.length) weave(i, j + 1, [...acc, resend[j]!]);
    };
    weave(0, 0, []);
    expect(orders).toHaveLength(20);
    for (const order of orders) {
      await withStore(({ store }) => {
        ok(store.applyWrite([set("t/c", { n: 0 })], "B"));
        let applied = 0;
        for (const n of order) {
          // Each write adds 1, so a double application shows in the count.
          const r = ok(store.applyWrite([update("t/c", { [`w${n}`]: true })], "A", { writeId: mk("a", n) }));
          if (!r.replayed) applied++;
        }
        expect(applied).toBe(3);
        expect(store.get("t/c")?.v).toBe(4);
      });
    }
  });

  it("each row keeps the marks of its last WRITE_CLIENTS_KEPT writing clients; writes without a mark keep them", async () => {
    await withStore(({ store, storage }) => {
      const w = (): string => storage.sql.exec<{ w: string }>("SELECT w FROM docs WHERE path = 't/a'").one().w;
      ok(store.applyWrite([set("t/a", { by: "A" }), set("t/b", { by: "A" })], "A", { writeId: mk("a", 1) }));
      // A client's later write replaces its mark; it does not take another slot.
      ok(store.applyWrite([update("t/a", { again: true })], "A", { writeId: mk("a", 2) }));
      expect(w()).toBe("a:2");
      for (let c = 0; c < WRITE_CLIENTS_KEPT - 1; c++)
        ok(store.applyWrite([update("t/a", { c })], `C${c}`, { writeId: mk(`c${c}`, 9) }));
      ok(store.applyWrite([update("t/a", { mcp: true }, store.get("t/a")?.v)], "agent", { requireIfVersion: true }));
      expect(w().split(" ")).toHaveLength(WRITE_CLIENTS_KEPT);
      expect(w().split(" ")[0]).toBe("a:2");
      expect(store.applyWrite([update("t/a", { late: 1 })], "A", { writeId: mk("a", 2) })).toMatchObject({
        ok: true,
        replayed: true,
      });
      // One more client: A's mark on t/a drops out, so a write touching only t/a is new again...
      ok(store.applyWrite([update("t/a", { c: "x" })], "X", { writeId: mk("x", 1) }));
      expect(w().split(" ")).not.toContain("a:2");
      expect(store.applyWrite([update("t/a", { late: 2 })], "A", { writeId: mk("a", 2) })).toMatchObject({
        ok: true,
        replayed: false,
      });
      // ...but a write that also changed t/b is still recognised there.
      expect(
        ok(store.applyWrite([set("t/a", { by: "A" }), set("t/b", { by: "A" })], "A", { writeId: mk("a", 1) })).replayed,
      ).toBe(true);
    });
  });

  it("a refused write leaves no mark; its resend after a later applied write of the same client is answered replayed", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("t/q", { n: 1 })], "B"));
      // Refused (conflict): no mark.
      expect(store.applyWrite([set("t/q", { n: 2 }, 0)], "A", { writeId: mk("a", 1) })).toMatchObject({
        ok: false,
        error: "conflict",
      });
      expect(store.applyWrite([set("t/q", { n: 2 }, 0)], "A", { writeId: mk("a", 1) })).toMatchObject({
        ok: false,
        error: "conflict",
      });
      // A later write of A to the same row applied; a resend of the refused one is now answered replayed, not
      // re-evaluated (the shell never sends a write past an unacknowledged conditional write to the same document).
      ok(store.applyWrite([update("t/q", { a: true })], "A", { writeId: mk("a", 2) }));
      expect(store.applyWrite([set("t/q", { n: 2 }, 0)], "A", { writeId: mk("a", 1) })).toMatchObject({
        ok: true,
        replayed: true,
      });
      expect(store.get("t/q")).toMatchObject({ data: { n: 1, a: true } });
    });
  });

  it("an agent's prefixed client (with ':') round-trips; a delete without a mark keeps it, so a re-create retry replays", async () => {
    await withStore(({ store, storage }) => {
      const a1 = agent("@mAbCd1234:run-0001", 1);
      ok(store.applyWrite([set("t/r", { n: 1 }, 0)], "agent", { writeId: a1, requireIfVersion: true }));
      expect(storage.sql.exec<{ w: string }>("SELECT w FROM docs WHERE path = 't/r'").one().w).toBe(
        "@mAbCd1234:run-0001:1",
      );
      // Another client deletes it, with or without a mark of its own: the agent's mark stays.
      ok(store.applyWrite([del("t/r", 1)], "other", { requireIfVersion: true }));
      expect(storage.sql.exec<{ w: string }>("SELECT w FROM docs WHERE path = 't/r'").one().w).toBe(
        "@mAbCd1234:run-0001:1",
      );
      ok(store.applyWrite([del("t/r")], "tab", { writeId: mk("tabA", 4) }));
      expect(
        store.applyWrite([set("t/r", { n: 1 }, 0)], "agent", { writeId: a1, requireIfVersion: true }),
      ).toMatchObject({
        ok: true,
        replayed: true,
        results: [{ path: "t/r", v: 2 }],
      });
      expect(store.get("t/r")?.deleted).toBe(true);
      // The same client string without the prefix is another client.
      expect(ok(store.applyWrite([set("t/r", { n: 2 }, 0)], "tab", { writeId: mk("run-0001", 1) })).replayed).toBe(
        false,
      );
    });
  });

  it("an agent's mark matches exactly: a lower or higher n is a new write, the same n a retry, after any order", async () => {
    await withStore(({ store, written, resetCount }) => {
      const req = { requireIfVersion: true };
      const c = "@mAbCd1234:run-0001";
      // Parallel calls may land out of order: n = 7 first, then n = 5 on the same and on another document.
      ok(store.applyWrite([set("t/a", { by: 7 }, 0)], "agent", { ...req, writeId: agent(c, 7) }));
      const five = ok(
        store.applyWrite([update("t/a", { by: 5 }, 1), set("t/b", { by: 5 })], "agent", {
          ...req,
          writeId: agent(c, 5),
        }),
      );
      expect(five.replayed).toBe(false);
      expect(store.get("t/a")).toMatchObject({ v: 2, data: { by: 5 } });
      // A retry of 5 replays; one of 7, whose mark on t/a was replaced, is checked like any write: a conflict.
      resetCount();
      expect(
        ok(
          store.applyWrite([update("t/a", { by: 5 }, 1), set("t/b", { by: 5 })], "agent", {
            ...req,
            writeId: agent(c, 5),
          }),
        ).replayed,
      ).toBe(true);
      expect(written()).toBe(0);
      expect(store.applyWrite([set("t/a", { by: 7 }, 0)], "agent", { ...req, writeId: agent(c, 7) })).toMatchObject({
        ok: false,
        error: "conflict",
      });
      // A higher n is new too.
      expect(
        ok(store.applyWrite([update("t/a", { by: 9 }, 2)], "agent", { ...req, writeId: agent(c, 9) })).replayed,
      ).toBe(false);
      // The same tab mark would have counted 5 as a replay of 7.
      ok(store.applyWrite([set("t/h", {})], "tab", { writeId: mk("tabB", 7) }));
      expect(ok(store.applyWrite([set("t/h", { x: 1 })], "tab", { writeId: mk("tabB", 5) })).replayed).toBe(true);
    });
  });

  it("reads `w` totally: entries that are not marks are ignored and dropped on the next write", async () => {
    await withStore(({ store, storage }) => {
      ok(store.applyWrite([set("t/o", {})], "A", { writeId: mk("a", 3) }));
      storage.sql.exec("UPDATE docs SET w = 'tabA.1  :5 b:x c:-1 a:3 d:99999999999999999999' WHERE path = 't/o'");
      expect(ok(store.applyWrite([set("t/o", {})], "A", { writeId: mk("a", 3) })).replayed).toBe(true);
      expect(ok(store.applyWrite([set("t/o", {})], "D", { writeId: mk("d", 5) })).replayed).toBe(false);
      expect(storage.sql.exec<{ w: string }>("SELECT w FROM docs WHERE path = 't/o'").one().w).toBe("a:3 d:5");
    });
  });

  it("several ops on one path each see the previous op and coalesce into one row", async () => {
    await withStore(({ store, written, resetCount }) => {
      ok(store.applyWrite([set("t/warm", {})], "ann")); // the first write purges; measure the next one
      resetCount();
      const r = ok(
        store.applyWrite(
          [
            set("t/a", { n: 1 }, 0),
            update("t/a", { m: 2 }, 1),
            update("t/a", { n: 3 }, 2),
            del("t/a", 3),
            set("t/a", { last: true }, 0),
          ],
          "ann",
        ),
      );
      expect(r.results.map((x) => x.v)).toEqual([1, 2, 3, 4, 5]);
      expect(r.changed).toEqual([{ path: "t/a", id: "a", data: { last: true }, v: 5, seq: 2 }]);
      expect(written()).toBe(1);
      expect(store.get("t/a")).toMatchObject({ v: 5, seq: 2, data: { last: true } });
    });
  });

  it("a failure in op k rolls back ops 0..k-1", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("t/keep", { v: 1 })], "ann"));
      const r = store.applyWrite(
        [set("t/a", { x: 1 }), update("t/keep", { v: 2 }), del("t/keep"), update("t/missing", { x: 1 })],
        "ann",
      );
      expect(r).toEqual({ ok: false, error: "not_found", index: 3, path: "t/missing" });
      expect(store.get("t/a")).toBeNull();
      expect(store.get("t/keep")).toEqual({ path: "t/keep", id: "keep", data: { v: 1 }, v: 1, seq: 1 });
      expect(store.currentSeq()).toBe(1);

      // Same for a conflict late in the write; current is the stored doc, not the in-write state.
      const c = store.applyWrite([update("t/keep", { v: 3 }), update("t/keep", { v: 4 }, 1)], "ann");
      expect(c).toMatchObject({ ok: false, error: "conflict", index: 1, current: { v: 1, data: { v: 1 } } });
      expect(store.get("t/keep")).toMatchObject({ v: 1, data: { v: 1 } });
    });
  });

  it("the merged size over DOC_MAX_BYTES is too_large", async () => {
    await withStore(({ store }) => {
      const half = "x".repeat(DOC_MAX_BYTES / 2);
      ok(store.applyWrite([set("t/a", { a: half })], "ann"));
      // The patch alone is under the cap; the merged body is not.
      expect(store.applyWrite([update("t/a", { b: half })], "ann")).toEqual({
        ok: false,
        error: "too_large",
        index: 0,
        path: "t/a",
      });
      expect(store.applyWrite([set("t/b", {}), set("t/c", { a: half, b: half })], "ann")).toEqual({
        ok: false,
        error: "too_large",
        index: 1,
        path: "t/c",
      });
      expect(store.get("t/b")).toBeNull();
      // Exactly at the cap is fine.
      const exact = "y".repeat(DOC_MAX_BYTES - jsonByteLength({ a: "" }));
      expect(jsonByteLength({ a: exact })).toBe(DOC_MAX_BYTES);
      ok(store.applyWrite([set("t/d", { a: exact })], "ann"));
    });
  });

  it("a value it cannot store is invalid", async () => {
    await withStore(({ store }) => {
      expect(store.applyWrite([set("t/a", { n: Number.NaN })], "ann")).toEqual({
        ok: false,
        error: "invalid",
        index: 0,
        path: "t/a",
      });
      ok(store.applyWrite([set("t/b", {})], "ann"));
      const proto = JSON.parse('{"__proto__": {"x": 1}}') as JsonObject;
      expect(store.applyWrite([update("t/b", proto)], "ann")).toMatchObject({ ok: false, error: "invalid", index: 0 });
      expect(store.get("t/b")?.data).toEqual({});
    });
  });
});

// =========================================================================================================

describe("rows written", () => {
  it("one changed doc writes exactly 1 row when no purge is due, with or without a write mark", async () => {
    await withStore(({ store, written, resetCount, storage, clock }) => {
      ok(store.applyWrite([set("t/a", { n: 1, other: "keep" })], "ann"));
      expect(meta(storage, ARTIFACT_META.purgedAt)).toBe(String(T0)); // the first write purged

      clock.now += 1000;
      resetCount();
      ok(store.applyWrite([update("t/a", { n: 2 })], "ann"));
      expect(written()).toBe(1);

      resetCount();
      ok(store.applyWrite([set("t/new", { n: 1 })], "ann"));
      expect(written()).toBe(1);

      // An agent's mark (MCP writeId under its caller prefix) rides in the same row; its retry writes nothing.
      resetCount();
      ok(store.applyWrite([update("t/a", { n: 3 })], "ann", { writeId: agent("@mAbCd1234:run-0001", 1) }));
      expect(written()).toBe(1);
      resetCount();
      expect(
        ok(store.applyWrite([update("t/a", { n: 3 })], "ann", { writeId: agent("@mAbCd1234:run-0001", 1) })).replayed,
      ).toBe(true);
      expect(written()).toBe(0);

      resetCount();
      ok(store.applyWrite([del("t/new")], "ann"));
      expect(written()).toBe(1);
    });
  });

  it("the first write of an artifact writes one extra meta row (purged_at)", async () => {
    await withStore(({ store, written, resetCount, storage }) => {
      resetCount();
      ok(store.applyWrite([set("t/a", { n: 1 })], "ann"));
      expect(written()).toBe(2);
      expect(meta(storage, ARTIFACT_META.seqFloor)).toBeUndefined(); // nothing purged: no floor row
    });
  });
});

// =========================================================================================================

describe("purge", () => {
  it("runs only when due, keeps young tombstones, sets seq_floor", async () => {
    await withStore(({ store, storage, clock }) => {
      ok(store.applyWrite([set("t/old", {}), set("t/young", {}), set("t/live", {})], "ann")); // seq 1, purge at T0
      ok(store.applyWrite([del("t/old")], "ann")); // seq 2, tombstone at T0
      expect(meta(storage, ARTIFACT_META.purgedAt)).toBe(String(T0));

      clock.now = T0 + 29 * DAY;
      ok(store.applyWrite([del("t/young")], "ann")); // seq 3; purge due, nothing old enough yet
      expect(meta(storage, ARTIFACT_META.purgedAt)).toBe(String(T0 + 29 * DAY));
      expect(store.get("t/old")?.deleted).toBe(true);
      expect(store.seqFloor()).toBe(0);

      clock.now = T0 + TOMBSTONE_TTL_MS + 1; // due again (1 day + 1 ms later); t/old is now old enough
      ok(store.applyWrite([set("t/live", { n: 1 })], "ann")); // seq 4
      expect(store.get("t/old")).toBeNull();
      expect(store.get("t/young")?.deleted).toBe(true);
      expect(store.seqFloor()).toBe(2);
      expect(meta(storage, ARTIFACT_META.seqFloor)).toBe("2");

      // t/young (deleted at T0 + 29 days) becomes old at T0 + 59 days.
      const last = T0 + 59 * DAY - 60_000;
      clock.now = last;
      ok(store.applyWrite([set("t/live", { n: 2 })], "ann")); // due: runs, t/young still young
      expect(meta(storage, ARTIFACT_META.purgedAt)).toBe(String(last));
      expect(store.get("t/young")?.deleted).toBe(true);

      clock.now = last + PURGE_INTERVAL_MS - 1; // t/young is old now, but the purge is not due
      ok(store.applyWrite([set("t/live", { n: 3 })], "ann"));
      expect(meta(storage, ARTIFACT_META.purgedAt)).toBe(String(last));
      expect(store.get("t/young")?.deleted).toBe(true);

      clock.now = last + PURGE_INTERVAL_MS;
      ok(store.applyWrite([set("t/live", { n: 4 })], "ann"));
      expect(store.get("t/young")).toBeNull();
      expect(store.seqFloor()).toBe(3);
      expect(store.currentSeq()).toBe(7);
    });
  });

  it("purgeTombstones: not due returns the floor untouched, force runs it", async () => {
    await withStore(({ store, clock }) => {
      ok(store.applyWrite([set("t/a", {})], "ann"));
      ok(store.applyWrite([del("t/a")], "ann"));
      clock.now = T0 + TOMBSTONE_TTL_MS;
      expect(store.purgeTombstones(T0 + 1000)).toEqual({ purged: 0, seqFloor: 0 });
      expect(store.purgeTombstones(clock.now, true)).toEqual({ purged: 1, seqFloor: 2 });
      expect(store.purgeTombstones(clock.now)).toEqual({ purged: 0, seqFloor: 2 }); // just ran
      expect(store.purgeTombstones(clock.now + PURGE_INTERVAL_MS)).toEqual({ purged: 0, seqFloor: 2 });
    });
  });

  it("purgeTombstones works inside a caller's transaction", async () => {
    await withStore(({ store, storage, clock }) => {
      ok(store.applyWrite([set("t/a", {})], "ann"));
      ok(store.applyWrite([del("t/a")], "ann"));
      clock.now = T0 + TOMBSTONE_TTL_MS;
      const r = storage.transactionSync(() => store.purgeTombstones(clock.now, true));
      expect(r).toEqual({ purged: 1, seqFloor: 2 });
    });
  });

  it("after purging the newest tombstone, a fresh DocStore keeps currentSeq and the next write goes higher", async () => {
    await withStore(({ store, clock, reopen }) => {
      ok(store.applyWrite([set("t/a", {})], "ann")); // seq 1
      ok(store.applyWrite([set("t/b", {})], "ann")); // seq 2
      ok(store.applyWrite([del("t/b")], "ann")); // seq 3: the newest change is a tombstone
      clock.now = T0 + TOMBSTONE_TTL_MS;
      expect(store.purgeTombstones(clock.now)).toEqual({ purged: 1, seqFloor: 3 });

      const after = reopen(); // MAX(docs.seq) is now 1
      expect(after.currentSeq()).toBe(3);
      expect(after.seqFloor()).toBe(3);
      const w = ok(after.applyWrite([set("t/c", {})], "ann"));
      expect(w.seq).toBe(4);
      expect(reopen().currentSeq()).toBe(4);
    });
  });

  it("a fresh DocStore restores currentSeq from MAX(seq) with one read and no write", async () => {
    await withStore(({ store, storage }) => {
      ok(store.applyWrite([set("t/a", {}), set("u/b", {})], "ann"));
      ok(store.applyWrite([update("t/a", { x: 1 })], "ann"));
      const c = counting(storage);
      const s = new DocStore(c.storage, () => T0);
      expect(s.currentSeq()).toBe(2);
      expect(s.seqFloor()).toBe(0);
      expect(c.written()).toBe(0);
    });
  });
});

// =========================================================================================================

describe("reset and changesSince", () => {
  it("changesSince returns everything after since, tombstones included, by seq then path", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("t/b", { n: 1 }), set("t/a", { n: 1 })], "ann")); // seq 1
      ok(store.applyWrite([set("u/x", { n: 1 })], "ann")); // seq 2
      ok(store.applyWrite([del("t/b"), set("t/sub/s/1", { n: 1 })], "ann")); // seq 3
      const all = store.changesSince(0, Number.MAX_SAFE_INTEGER);
      expect(all.reset).toBe(false);
      expect(all.seq).toBe(3);
      expect(all.docs.map((d) => [d.path, d.seq])).toEqual([
        ["t/a", 1],
        ["u/x", 2],
        ["t/b", 3],
        ["t/sub/s/1", 3],
      ]);
      expect(all.docs[2]).toEqual({ path: "t/b", id: "b", data: null, v: 2, seq: 3, deleted: true });
      expect(store.changesSince(2, 1e9).docs.map((d) => d.path)).toEqual(["t/b", "t/sub/s/1"]);
      expect(store.changesSince(3, 1e9)).toEqual({ docs: [], reset: false, seq: 3 });
    });
  });

  it("resets for since > currentSeq, since < seqFloor, and changes over maxBytes", async () => {
    await withStore(({ store, clock }) => {
      ok(store.applyWrite([set("t/a", { s: "é" })], "ann")); // seq 1
      ok(store.applyWrite([set("t/b", {})], "ann")); // seq 2
      ok(store.applyWrite([del("t/b")], "ann")); // seq 3
      ok(store.applyWrite([set("t/c", { n: 1 })], "ann")); // seq 4

      expect(store.changesSince(5, 1e9)).toEqual({ docs: [], reset: true, seq: 4 });
      expect(store.changesSince(-1, 1e9).reset).toBe(true);
      expect(store.changesSince(1.5, 1e9).reset).toBe(true);

      // Byte budget: exactly the JSON of the changes fits, one byte less resets.
      const docs = store.changesSince(0, 1e9).docs;
      const size = docs.reduce((n, d) => n + jsonByteLength(d), 0);
      expect(store.changesSince(0, size).reset).toBe(false);
      expect(store.changesSince(0, size - 1)).toEqual({ docs: [], reset: true, seq: 4 });

      clock.now = T0 + TOMBSTONE_TTL_MS;
      store.purgeTombstones(clock.now, true); // floor 3
      expect(store.seqFloor()).toBe(3);
      expect(store.changesSince(2, 1e9)).toEqual({ docs: [], reset: true, seq: 4 });
      expect(store.changesSince(3, 1e9).docs.map((d) => d.path)).toEqual(["t/c"]);
    });
  });

  it("page({since}) resets the same way and then answers in full", async () => {
    await withStore(({ store, clock }) => {
      ok(store.applyWrite([set("t/a", {}), set("t/b", {})], "ann")); // seq 1
      ok(store.applyWrite([del("t/b")], "ann")); // seq 2
      ok(store.applyWrite([set("t/c", {})], "ann")); // seq 3
      expect(read(store, { collection: "t" }, { since: 4 })).toEqual({
        docs: [store.get("t/a"), store.get("t/c")],
        seq: 3,
        reset: true,
      });
      clock.now = T0 + TOMBSTONE_TTL_MS;
      store.purgeTombstones(clock.now, true);
      const r = read(store, { collection: "t" }, { since: 1 });
      expect(r.reset).toBe(true);
      expect(ids(r.docs)).toEqual(["a", "c"]);
      const usable = read(store, { collection: "t" }, { since: 2 });
      expect(usable.reset).toBe(false);
      expect(ids(usable.docs)).toEqual(["c"]);
    });
  });
});

// =========================================================================================================
// Queries. The JS reference below states the semantics (store.ts header); SQL must agree with it.

type JType = "null" | "boolean" | "number" | "string" | "array" | "object";

function jtype(v: JsonValue): JType {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "object") return "object";
  return typeof v as "boolean" | "number" | "string";
}

function field(data: JsonObject, path: string): { found: boolean; v: JsonValue } {
  let cur: JsonValue = data;
  for (const k of path.split(".")) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur) || !Object.hasOwn(cur, k))
      return { found: false, v: null };
    cur = (cur as JsonObject)[k] as JsonValue;
  }
  return { found: true, v: cur };
}

function cp(a: string, b: string): number {
  const x = [...a].map((c) => c.codePointAt(0) ?? 0);
  const y = [...b].map((c) => c.codePointAt(0) ?? 0);
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return (x[i] ?? 0) - (y[i] ?? 0);
  return x.length - y.length;
}

function eqPrim(a: JsonValue, b: JsonPrimitive): boolean {
  return jtype(a) === jtype(b) && a === b;
}

function cmpSame(a: JsonPrimitive, b: JsonPrimitive): number {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") return cp(a, b);
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return 0; // null vs null
}

function refMatch(data: JsonObject, c: WhereClause): boolean {
  const { found, v } = field(data, c.field);
  if (!found) return false;
  switch (c.op) {
    case "==":
      return eqPrim(v, c.value);
    case "!=":
      return !eqPrim(v, c.value);
    case "in":
      return c.value.some((x) => eqPrim(v, x));
    case "array-contains":
      return Array.isArray(v) && v.some((e) => eqPrim(e, c.value));
    default: {
      if (jtype(v) !== jtype(c.value)) return false;
      const d = cmpSame(v as JsonPrimitive, c.value);
      return c.op === "<" ? d < 0 : c.op === "<=" ? d <= 0 : c.op === ">" ? d > 0 : d >= 0;
    }
  }
}

const RANK: Record<JType, number> = { null: 0, boolean: 1, number: 2, string: 3, array: 4, object: 5 };

function refOrder(docs: { path: string; data: JsonObject }[], f: string, dir: "asc" | "desc"): string[] {
  const s = dir === "desc" ? -1 : 1;
  return [...docs]
    .sort((a, b) => {
      const x = field(a.data, f);
      const y = field(b.data, f);
      if (x.found !== y.found) return x.found ? -1 : 1;
      if (x.found) {
        const r = RANK[jtype(x.v)] - RANK[jtype(y.v)];
        if (r !== 0) return s * r;
        const d = cmpSame(x.v as JsonPrimitive, y.v as JsonPrimitive);
        if (d !== 0) return s * d;
      }
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    })
    .map((d) => d.path.slice(d.path.lastIndexOf("/") + 1));
}

const ITEMS: Record<string, JsonObject> = {
  i1: { n: 1, s: "a", b: true, z: null, arr: [1, "x", true, null], o: { k: 1 }, tag: "x" },
  i2: { n: 2.5, s: "b", b: false, arr: [2, 2.5], o: { k: 2 } },
  i3: { n: "3", s: 10, b: "true", z: 0, arr: "x" },
  i4: {},
  i5: { n: -1, s: "é", b: true, z: false, arr: [], nested: { deep: { v: 5 } } },
  i6: { n: 1, s: "\uff01", z: "null", arr: [[1], { k: 1 }, "1"], nested: { deep: 5 } },
  i7: { n: 0, s: "😀", b: false, z: true, arr: [false, 0, ""], nested: { deep: { v: 6 } } },
};

const OUTSIDE: Record<string, JsonObject> = {
  "items/i1/sub/s1": { n: 1, s: "a", b: true }, // nested subcollection
  "itemsx/a": { n: 1 }, // sibling collection sharing the prefix
  "items-a/b": { n: 1 }, // sorts just before "items/"
};

function seedItems(store: DocStore): void {
  ok(
    store.applyWrite(
      [
        ...Object.entries(ITEMS).map(([id, d]) => set(`items/${id}`, d)),
        ...Object.entries(OUTSIDE).map(([p, d]) => set(p, d)),
      ],
      "ann",
    ),
  );
}

const ITEM_DOCS = Object.entries(ITEMS).map(([id, data]) => ({ path: `items/${id}`, data }));

describe("query semantics (page)", () => {
  it("returns direct children only, ordered by id, without limit = all", async () => {
    await withStore(({ store }) => {
      seedItems(store);
      const r = read(store, { collection: "items" });
      expect(ids(r.docs)).toEqual(["i1", "i2", "i3", "i4", "i5", "i6", "i7"]);
      expect(r.seq).toBe(1);
      expect(r.reset).toBe(false);
      expect(r.docs[0]).toEqual({ path: "items/i1", id: "i1", data: ITEMS["i1"], v: 1, seq: 1 });
      expect(ids(read(store, { collection: "items/i1/sub" }).docs)).toEqual(["s1"]);
      expect(ids(read(store, { collection: "itemsx" }).docs)).toEqual(["a"]);
      expect(read(store, { collection: "nothing" }).docs).toEqual([]);
    });
  });

  it("each WhereOp: hand-checked cases", async () => {
    await withStore(({ store }) => {
      seedItems(store);
      const q = (where: WhereClause[]): string[] => ids(read(store, { collection: "items", where }).docs);
      expect(q([{ field: "n", op: "==", value: 1 }])).toEqual(["i1", "i6"]);
      expect(q([{ field: "n", op: "==", value: "3" }])).toEqual(["i3"]); // type-strict
      expect(q([{ field: "n", op: "!=", value: 1 }])).toEqual(["i2", "i3", "i5", "i7"]); // missing (i4) never matches
      expect(q([{ field: "z", op: "==", value: null }])).toEqual(["i1"]); // not the string "null", not missing
      expect(q([{ field: "z", op: "!=", value: null }])).toEqual(["i3", "i5", "i6", "i7"]);
      expect(q([{ field: "z", op: "==", value: false }])).toEqual(["i5"]); // not 0
      expect(q([{ field: "b", op: "==", value: true }])).toEqual(["i1", "i5"]); // not "true"
      expect(q([{ field: "n", op: "<", value: 2 }])).toEqual(["i1", "i5", "i6", "i7"]);
      expect(q([{ field: "n", op: ">=", value: 2.5 }])).toEqual(["i2"]); // "3" is a string
      expect(q([{ field: "s", op: ">", value: "a" }])).toEqual(["i2", "i5", "i6", "i7"]); // 10 is a number
      expect(q([{ field: "s", op: ">", value: "\uff01" }])).toEqual(["i7"]); // code point order: U+1F600 > U+FF01
      expect(q([{ field: "b", op: "<", value: true }])).toEqual(["i2", "i7"]);
      expect(q([{ field: "z", op: "<=", value: null }])).toEqual(["i1"]);
      expect(q([{ field: "z", op: "<", value: null }])).toEqual([]);
      expect(q([{ field: "n", op: "in", value: [1, "3", null] }])).toEqual(["i1", "i3", "i6"]);
      expect(q([{ field: "z", op: "in", value: [null, false] }])).toEqual(["i1", "i5"]);
      expect(q([{ field: "arr", op: "array-contains", value: "x" }])).toEqual(["i1"]); // i3.arr is the string "x"
      expect(q([{ field: "arr", op: "array-contains", value: null }])).toEqual(["i1"]);
      expect(q([{ field: "arr", op: "array-contains", value: 1 }])).toEqual(["i1"]); // not [1], not "1"
      expect(q([{ field: "arr", op: "array-contains", value: false }])).toEqual(["i7"]); // not 0, not ""
      expect(q([{ field: "nested.deep.v", op: ">", value: 5 }])).toEqual(["i7"]);
      expect(q([{ field: "o.k", op: "==", value: 2 }])).toEqual(["i2"]);
      expect(q([{ field: "o", op: "==", value: 1 }])).toEqual([]);
      expect(q([{ field: "o", op: "!=", value: 1 }])).toEqual(["i1", "i2"]); // objects differ from any primitive
      expect(
        q([
          { field: "n", op: ">", value: 0 },
          { field: "b", op: "==", value: true },
        ]),
      ).toEqual(["i1"]);
    });
  });

  it("every WhereOp agrees with the JS reference, including type mismatches and missing fields", async () => {
    await withStore(({ store }) => {
      seedItems(store);
      const fields = ["n", "s", "b", "z", "arr", "o", "o.k", "nested.deep", "nested.deep.v", "missing", "tag"];
      const values: JsonPrimitive[] = [
        null,
        true,
        false,
        0,
        1,
        2.5,
        -1,
        5,
        "a",
        "b",
        "x",
        "3",
        "1",
        "é",
        "\uff01",
        "😀",
        "",
        "null",
        "true",
      ];
      const ops: WhereOp[] = ["==", "!=", "<", "<=", ">", ">=", "array-contains"];
      let checked = 0;
      for (const f of fields) {
        for (const op of ops) {
          for (const value of values) {
            const c = { field: f, op, value } as WhereClause;
            const got = ids(read(store, { collection: "items", where: [c] }).docs);
            const want = ITEM_DOCS.filter((d) => refMatch(d.data, c)).map((d) => d.path.slice(6));
            expect(got, JSON.stringify(c)).toEqual(want);
            checked++;
          }
        }
        for (const value of [[null], [true, 1], ["3", 2.5, false], ["x", "a", null, -1]] as JsonPrimitive[][]) {
          const c: WhereClause = { field: f, op: "in", value };
          const got = ids(read(store, { collection: "items", where: [c] }).docs);
          expect(got, JSON.stringify(c)).toEqual(
            ITEM_DOCS.filter((d) => refMatch(d.data, c)).map((d) => d.path.slice(6)),
          );
          checked++;
        }
      }
      expect(checked).toBeGreaterThan(1000);
    });
  });

  it("orderBy asc and desc: missing last, type rank, ties by path; agrees with the reference", async () => {
    await withStore(({ store }) => {
      seedItems(store);
      const o = (f: string, dir: "asc" | "desc", limit?: number): string[] => {
        const q: Query = { collection: "items", orderBy: { field: f, dir } };
        if (limit !== undefined) q.limit = limit;
        return ids(read(store, q).docs);
      };
      // n: i5 -1, i7 0, i1 1, i6 1, i2 2.5, i3 "3", i4 missing.
      expect(o("n", "asc")).toEqual(["i5", "i7", "i1", "i6", "i2", "i3", "i4"]);
      expect(o("n", "desc")).toEqual(["i3", "i2", "i1", "i6", "i7", "i5", "i4"]);
      expect(o("n", "asc", 2)).toEqual(["i5", "i7"]);
      expect(o("n", "desc", 3)).toEqual(["i3", "i2", "i1"]);
      for (const f of ["n", "s", "b", "z", "nested.deep.v", "missing"]) {
        for (const dir of ["asc", "desc"] as const)
          expect(o(f, dir), `${f} ${dir}`).toEqual(refOrder(ITEM_DOCS, f, dir));
      }
    });
  });

  it("where, orderBy and limit together; limit never counts nested documents", async () => {
    await withStore(({ store }) => {
      seedItems(store);
      // "items/i1/sub/s1" sorts between i1 and i2 and matches; it must not take a limit slot.
      const r = read(store, { collection: "items", where: [{ field: "s", op: "==", value: "a" }], limit: 1 });
      expect(ids(r.docs)).toEqual(["i1"]);
      const r2 = read(store, {
        collection: "items",
        where: [{ field: "n", op: ">=", value: 0 }],
        orderBy: { field: "n", dir: "desc" },
        limit: 2,
      });
      expect(ids(r2.docs)).toEqual(["i2", "i1"]);
      expect(ids(read(store, { collection: "items", limit: 2 }).docs)).toEqual(["i1", "i2"]);
    });
  });

  it("the largest valid query binds fine (WHERE_MAX `in` clauses of IN_VALUES_MAX values, orderBy, limit, since)", async () => {
    await withStore(({ store }) => {
      seedItems(store);
      const values: JsonPrimitive[] = Array.from({ length: IN_VALUES_MAX }, (_, i) => (i === 0 ? 1 : `v${i}`));
      const where: WhereClause[] = Array.from({ length: WHERE_MAX }, () => ({ field: "n", op: "in", value: values }));
      const r = read(store, {
        collection: "items",
        where,
        orderBy: { field: "s", dir: "desc" },
        limit: QUERY_LIMIT_MAX,
      });
      expect(ids(r.docs)).toEqual(["i6", "i1"]);
      // A change feed is in seq order (orderBy does not apply) and binds the same clauses.
      const feed = read(store, { collection: "items", where, limit: QUERY_LIMIT_MAX }, { since: 0 });
      expect(ids(feed.docs)).toEqual(["i1", "i6"]);
      const mixed: WhereClause[] = [
        ...Array.from({ length: WHERE_MAX - 1 }, (): WhereClause => ({ field: "nested.deep.v", op: ">=", value: "a" })),
        { field: "n", op: "array-contains", value: 1 },
      ];
      expect(
        read(store, { collection: "items", where: mixed, orderBy: { field: "n", dir: "asc" }, limit: 1 }).docs,
      ).toEqual([]);
      expect(read(store, { collection: "items", where: mixed, limit: 1 }, { since: 0 }).docs).toEqual([]);
    });
  });

  it("with since: a change feed in seq order, tombstones included, non-matching changes in `left`", async () => {
    await withStore(({ store }) => {
      seedItems(store); // seq 1
      ok(
        store.applyWrite(
          [update("items/i1", { n: 10 }), update("items/i2", { n: 20 }), update("items/i3", { n: 30 })],
          "ann",
        ),
      ); // seq 2
      ok(store.applyWrite([del("items/i5"), del("items/i6"), del("items/i1/sub/s1")], "ann")); // seq 3
      const r = read(store, { collection: "items", where: [{ field: "n", op: ">", value: 15 }] }, { since: 1 });
      expect(r.reset).toBe(false);
      expect(r.next).toBeUndefined();
      expect(r.seq).toBe(3);
      expect(r.docs.map((d) => [d.id, d.deleted === true])).toEqual([
        ["i2", false],
        ["i3", false],
        ["i5", true],
        ["i6", true],
      ]);
      // i1 changed at seq 2 but no longer matches: the client must drop it.
      expect(r.left).toEqual(["items/i1"]);
      expect(r.docs[2]).toEqual({ path: "items/i5", id: "i5", data: null, v: 2, seq: 3, deleted: true });
      expect(ids(read(store, { collection: "items" }, { since: 2 }).docs)).toEqual(["i5", "i6"]);
      expect(read(store, { collection: "items" }, { since: 2 }).left).toBeUndefined();
      expect(read(store, { collection: "items" }, { since: 3 }).docs).toEqual([]);
      // Without since, tombstones never appear.
      expect(ids(read(store, { collection: "items" }).docs)).toEqual(["i1", "i2", "i3", "i4", "i7"]);
    });
  });

  it("a change feed cut by limit resumes from its cursor without losing changes", async () => {
    await withStore(({ store }) => {
      for (let i = 0; i < 5; i++) ok(store.applyWrite([set(`t/d${i}`, { n: i })], "ann")); // seq 1..5
      const first = read(store, { collection: "t", limit: 2 }, { since: 0 });
      expect(ids(first.docs)).toEqual(["d0", "d1"]);
      expect(first).toMatchObject({ seq: 5, next: { by: "seq", seq: 2, path: "t/d1" } });
      const second = read(store, { collection: "t", limit: 2 }, { cursor: first.next as ReadCursor });
      expect(ids(second.docs)).toEqual(["d2", "d3"]);
      const third = read(store, { collection: "t", limit: 2 }, { cursor: second.next as ReadCursor });
      expect(ids(third.docs)).toEqual(["d4"]);
      expect(third.next).toBeUndefined();
    });
  });

  it("a full read pages by path with a cursor, by bytes or by limit; whole documents never become stubs", async () => {
    await withStore(({ store }) => {
      const body = { s: "x".repeat(1000) };
      ok(
        store.applyWrite(
          ["a", "b", "c", "d", "e"].map((k) => set(`t/${k}`, body)),
          "ann",
        ),
      );
      const one = jsonByteLength(read(store, { collection: "t", limit: 1 }).docs[0]) + 1;
      const page = (cursor?: ReadCursor) =>
        store.page({ collection: "t" }, { maxBytes: one * 2 + 10, whole: true, ...(cursor ? { cursor } : {}) });
      const p1 = page();
      expect(ids(p1.docs)).toEqual(["a", "b"]);
      expect(p1).toMatchObject({ next: { by: "path", path: "t/b" }, seq: 1, reset: false });
      const p2 = page(p1.next);
      expect(ids(p2.docs)).toEqual(["c", "d"]);
      const p3 = page(p2.next);
      expect(ids(p3.docs)).toEqual(["e"]);
      expect(p3.next).toBeUndefined();
      // At least one document, whole, whatever maxBytes says.
      expect(store.page({ collection: "t" }, { maxBytes: 1, whole: true }).docs).toEqual([store.get("t/a")]);
      // limit: `next` says whether anything was cut.
      expect(read(store, { collection: "t", limit: 5 }).next).toBeUndefined();
      expect(read(store, { collection: "t", limit: 4 }).next).toEqual({ by: "path", path: "t/d" });
    });
  });

  it("a null query covers every collection, nested ones too, in path order and as a feed", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("b/1", {}), set("a/1", {}), set("a/1/sub/x", {})], "ann")); // seq 1
      ok(store.applyWrite([del("b/1")], "ann")); // seq 2
      expect(read(store, null).docs.map((d) => d.path)).toEqual(["a/1", "a/1/sub/x"]);
      expect(store.page(null, { maxBytes: 1, whole: true })).toMatchObject({ next: { by: "path", path: "a/1" } });
      expect(read(store, null, { cursor: { by: "path", path: "a/1" } }).docs.map((d) => d.path)).toEqual(["a/1/sub/x"]);
      const feed = read(store, null, { since: 1 });
      expect(feed.docs).toEqual([{ path: "b/1", id: "1", data: null, v: 2, seq: 2, deleted: true }]);
      expect(feed.left).toBeUndefined();
      expect(read(store, null, { since: 9 })).toMatchObject({ reset: true, seq: 2 });
      // Any document is a cursor of the whole artifact; a collection's must be one of its children.
      expect(readCursorError({ by: "path", path: "a/1/sub/x" }, null)).toBeNull();
      expect(readCursorError({ by: "path", path: "a/1/sub/x" }, { collection: "a" })).not.toBeNull();
    });
  });
});

// =========================================================================================================

describe("get", () => {
  it("returns live docs, tombstones, and null for absent", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("a/1", { x: [1, { y: null }] }), set("a/2", {})], "ann"));
      ok(store.applyWrite([del("a/2")], "ann"));
      expect(store.get("a/1")).toEqual({ path: "a/1", id: "1", data: { x: [1, { y: null }] }, v: 1, seq: 1 });
      expect(store.get("a/2")).toEqual({ path: "a/2", id: "2", data: null, v: 2, seq: 2, deleted: true });
      expect(store.get("a/3")).toBeNull();
    });
  });
});

// =========================================================================================================

describe("snapshot", () => {
  function size(docs: DocSnapshot[]): number {
    return docs.reduce((n, d) => n + jsonByteLength(d), 0);
  }

  it("omits a collection that does not fit whole; smaller later ones still fit", async () => {
    await withStore(({ store }) => {
      const big = "b".repeat(2000);
      ok(
        store.applyWrite(
          [
            set("a/1", { s: "é" }),
            set("a/2", { n: 1 }),
            set("a/1/sub/x", { n: 1 }), // collection "a/1/sub", sorts after "a"
            set("b/1", { big }),
            set("b/2", { big }),
            set("c/1", { n: 3 }),
            set("d/1", { n: 4 }),
          ],
          "ann",
        ),
      );
      ok(store.applyWrite([del("d/1")], "ann")); // tombstones are never in a snapshot
      const full = store.snapshot(Number.MAX_SAFE_INTEGER);
      expect(full.docs.map((d) => d.path)).toEqual(["a/1", "a/2", "a/1/sub/x", "b/1", "b/2", "c/1"]);
      expect(full.omitted).toEqual([]);
      expect(full.seq).toBe(2);

      const sizeOf = (paths: string[]): number => size(full.docs.filter((d) => paths.includes(d.path)));
      const small = sizeOf(["a/1", "a/2", "a/1/sub/x", "c/1"]);
      const snap = store.snapshot(small);
      expect(snap.docs.map((d) => d.path)).toEqual(["a/1", "a/2", "a/1/sub/x", "c/1"]);
      expect(snap.omitted).toEqual(["b"]);
      expect(size(snap.docs)).toBe(small); // the budget measure is the JSON of the LiveDocs

      // One byte less: "c" (last in order) no longer fits.
      const tight = store.snapshot(small - 1);
      expect(tight.docs.map((d) => d.path)).toEqual(["a/1", "a/2", "a/1/sub/x"]);
      expect(tight.omitted).toEqual(["b", "c"]);

      expect(store.snapshot(0)).toEqual({ docs: [], omitted: ["a", "a/1/sub", "b", "c"], seq: 2 });
    });
  });

  it("an empty store gives an empty snapshot", async () => {
    await withStore(({ store }) => {
      expect(store.snapshot(1000)).toEqual({ docs: [], omitted: [], seq: 0 });
    });
  });
});

describe("counts (agent view, ARCHITECTURE 9.10 step 7)", () => {
  it("counts live documents per parent path in path order; nested collections count on their own", async () => {
    await withStore(({ store }) => {
      expect(store.counts(100, 10)).toEqual({ counts: {}, cut: false });
      ok(
        store.applyWrite(
          [set("b/1", {}), set("a/2", {}), set("a/1", {}), set("a/1/sub/x", {}), set("c/1", {}), set("c/2", {})],
          "ann",
        ),
      );
      ok(store.applyWrite([del("c/1"), del("c/2")], "ann"));
      const r = store.counts(100, 10);
      expect(r).toEqual({ counts: { a: 2, "a/1/sub": 1, b: 1 }, cut: false });
      // Path order: "a/1/sub/x" sorts between "a/1" and "a/2", so its collection is met second. Keys keep that
      // order only for names that are not integers: JS puts integer-like keys ("10") first, so readers sort.
      expect(Object.keys(r.counts)).toEqual(["a", "a/1/sub", "b"]);
    });
  });

  it("stops at maxRows keys, tombstones included; exactly maxRows keys is not a cut", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("t/1", {}), set("t/2", {}), set("t/3", {}), set("u/1", {})], "ann"));
      expect(store.counts(4, 10)).toEqual({ counts: { t: 3, u: 1 }, cut: false });
      expect(store.counts(3, 10)).toEqual({ counts: { t: 3 }, cut: true });
      ok(store.applyWrite([del("t/1"), del("t/2")], "ann"));
      // Two tombstones and t/3 fill three keys: u/1 is not read.
      expect(store.counts(3, 10)).toEqual({ counts: { t: 1 }, cut: true });
      expect(store.counts(4, 10)).toEqual({ counts: { t: 1, u: 1 }, cut: false });
    });
  });

  it("keeps the first maxCollections collections and stops at the next one", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("a/1", {}), set("a/2", {}), set("b/1", {}), set("c/1", {}), set("c/2", {})], "ann"));
      expect(store.counts(100, 2)).toEqual({ counts: { a: 2, b: 1 }, cut: true });
      expect(store.counts(100, 3)).toEqual({ counts: { a: 2, b: 1, c: 2 }, cut: false });
    });
  });

  it("names like __proto__ and constructor are own keys", async () => {
    await withStore(({ store }) => {
      ok(
        store.applyWrite(
          [set("__proto__/x", {}), set("constructor/y", {}), set("toString/z", {}), set("toString/zz", {})],
          "ann",
        ),
      );
      const { counts } = store.counts(100, 10);
      expect(Object.getPrototypeOf(counts)).toBe(Object.prototype);
      expect(Object.entries(counts)).toEqual([
        ["__proto__", 1],
        ["constructor", 1],
        ["toString", 2],
      ]);
    });
  });

  it("reads keys only, at most maxRows + 1 rows, and never a body", async () => {
    await withStore(({ storage, clock }) => {
      const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
      const sql = new Proxy(storage.sql, {
        get(target, prop) {
          if (prop !== "exec") return Reflect.get(target, prop, target);
          return (query: string, ...bindings: unknown[]) => {
            const c = target.exec(query, ...bindings);
            cursors.push(c);
            return c;
          };
        },
      });
      const store = new DocStore({ sql, transactionSync: (f) => storage.transactionSync(f) }, () => clock.now);
      const big = "x".repeat(4000);
      ok(
        store.applyWrite(
          Array.from({ length: 30 }, (_, i) => set(`r/${String(i).padStart(2, "0")}`, { big })),
          "ann",
        ),
      );
      cursors.length = 0;
      expect(store.counts(10, 100)).toEqual({ counts: { r: 10 }, cut: true });
      expect(cursors).toHaveLength(1);
      expect(cursors[0]?.rowsRead).toBeLessThanOrEqual(11);
    });
  });
});

describe("page (agent reads: keyset cursors, stubs, cuts inside a write)", () => {
  type Page = ReturnType<DocStore["page"]>;
  /** Every page of a read; each one's docs plus left within maxBytes. */
  function drain(
    store: DocStore,
    query: Query,
    opts: { since?: number; maxBytes: number },
    between?: (p: Page) => void,
  ): Page[] {
    const pages: Page[] = [];
    let cursor: ReadCursor | undefined;
    do {
      const p = store.page(query, { ...opts, ...(cursor !== undefined ? { cursor } : {}) });
      const items = [...p.docs, ...(p.left ?? [])];
      expect(items.length).toBeGreaterThan(0);
      expect(items.reduce((n, d) => n + jsonByteLength(d) + 1, 0)).toBeLessThanOrEqual(opts.maxBytes);
      pages.push(p);
      cursor = p.next;
      if (cursor !== undefined) expect(readCursorError(cursor, query)).toBeNull();
      between?.(p);
    } while (cursor !== undefined);
    return pages;
  }
  const paths = (pages: Page[]): string[] => pages.flatMap((p) => p.docs.map((d) => d.path));

  const KEYS: (JsonValue | undefined)[] = [
    null,
    true,
    false,
    true,
    0,
    -1.5,
    2,
    2,
    1e9,
    "",
    "a",
    "a",
    "b",
    "é",
    "😀",
    [],
    [1],
    [1, 2],
    ["a"],
    {},
    { a: 1 },
    undefined,
    null,
    2.5,
    `${"z".repeat(140)}a`,
    `${"z".repeat(140)}b`,
    `${"z".repeat(140)}a${"q".repeat(9)}`,
    "z".repeat(140),
    false,
    7,
    "7",
  ];

  function seedKeys(store: DocStore): void {
    ok(
      store.applyWrite(
        KEYS.map((k, i) => set(`k/d${String(i).padStart(2, "0")}`, k === undefined ? { w: i % 2 } : { k, w: i % 2 })),
        "ann",
      ),
    );
  }

  it("orderBy pages one document at a time in exactly the one-page order: every type, ties, both directions, where", async () => {
    await withStore(({ store }) => {
      seedKeys(store);
      for (const dir of ["asc", "desc"] as const) {
        for (const where of [[], [{ field: "w", op: "==", value: 1 }] as WhereClause[]]) {
          const q: Query = { collection: "k", orderBy: { field: "k", dir }, where };
          const want = read(store, q).docs.map((d) => d.path);
          expect(paths(drain(store, { ...q, limit: 1 }, { maxBytes: 4096 }))).toEqual(want);
        }
      }
    });
  });

  it("a long sort value is cut in the cursor; a changed boundary document falls back to the prefix and skips nothing", async () => {
    await withStore(({ store }) => {
      seedKeys(store);
      for (const dir of ["asc", "desc"] as const) {
        const q: Query = { collection: "k", orderBy: { field: "k", dir }, limit: 1 };
        const cuts: ReadCursor[] = [];
        const seen: string[] = [];
        drain(store, q, { maxBytes: 4096 }, (p) => {
          seen.push(...p.docs.map((d) => d.path));
          const c = p.next;
          if (c?.by === "order" && c.cut) {
            cuts.push(c);
            expect([...String(c.value)].length).toBe(ORDER_KEY_MAX);
            // Touch the first cut boundary: its seq moves, so the next page cannot take its full value. (A page
            // that touches every boundary on every call could keep a one-per-page reader from progressing.)
            if (cuts.length === 1)
              ok(store.applyWrite([update(c.path, { touched: true }, store.get(c.path)?.v)], "ann"));
          }
        });
        expect(cuts.length).toBeGreaterThan(1);
        expect(new Set(seen).size).toBe(KEYS.length);
      }
    });
  });

  it("a feed is cut inside one write at (seq, path); left counts toward the page; seq is the current one", async () => {
    await withStore(({ store }) => {
      ok(store.applyWrite([set("f/a", { k: 1 }), set("f/b", { k: 1 }), set("f/c", { k: 1 })], "ann")); // seq 1
      ok(
        store.applyWrite(
          [update("f/a", { k: 2 }, 1), update("f/b", { k: 2 }, 1), del("f/c"), set("f/d", { k: 1 })],
          "ann",
        ),
      ); // seq 2
      const q: Query = { collection: "f", where: [{ field: "k", op: "==", value: 1 }], limit: 1 };
      const pages = drain(store, q, { since: 1, maxBytes: 4096 });
      expect(pages.map((p) => [p.docs.map((d) => d.path), p.left])).toEqual([
        [[], ["f/a"]],
        [[], ["f/b"]],
        [["f/c"], []],
        [["f/d"], []],
      ]);
      expect(pages[0]?.next).toEqual({ by: "seq", seq: 2, path: "f/a" });
      expect(pages.every((p) => p.seq === 2)).toBe(true);
    });
  });

  it("a feed cursor whose write group lost a tombstone to the purge resets (the floor is checked at seq - 1)", async () => {
    await withStore(({ store, clock }) => {
      ok(store.applyWrite([set("g/a", {}), set("g/b", {})], "ann")); // seq 1
      ok(store.applyWrite([del("g/a"), del("g/b")], "ann")); // seq 2
      const first = store.page({ collection: "g", limit: 1 }, { since: 1, maxBytes: 4096 });
      expect(first.next).toEqual({ by: "seq", seq: 2, path: "g/a" });
      clock.now = T0 + TOMBSTONE_TTL_MS;
      store.purgeTombstones(clock.now, true); // floor 2: g/b's tombstone is gone
      const rest = store.page({ collection: "g", limit: 1 }, { cursor: first.next as ReadCursor, maxBytes: 4096 });
      expect(rest).toMatchObject({ reset: true, docs: [] });
    });
  });

  it("a document larger than the page is a stub; one that fits the page but not what is left waits for the next", async () => {
    await withStore(({ store }) => {
      ok(
        store.applyWrite(
          [
            set("s/a", { t: "a".repeat(3000) }),
            set("s/b", { t: "b".repeat(9000) }),
            set("s/c", { t: "c".repeat(3000) }),
          ],
          "ann",
        ),
      );
      const pages = drain(store, { collection: "s" }, { maxBytes: 5000 });
      expect(pages.map((p) => p.docs.map((d) => ("truncated" in d ? `${d.path}*` : d.path)))).toEqual([
        ["s/a", "s/b*"],
        ["s/c"],
      ]);
      const stub = pages[0]?.docs[1];
      expect(stub).toEqual({
        path: "s/b",
        v: 1,
        seq: 1,
        size: jsonByteLength({ t: "b".repeat(9000) }),
        truncated: true,
      });
      // A feed stubs the same way, and a full read after a reset too.
      expect(paths(drain(store, { collection: "s" }, { since: 0, maxBytes: 5000 }))).toEqual(["s/a", "s/b", "s/c"]);
      expect(store.page({ collection: "s" }, { since: 99, maxBytes: 5000 }).reset).toBe(true);
    });
  });
});
