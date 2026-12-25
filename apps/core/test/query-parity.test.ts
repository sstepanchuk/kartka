// proto query.ts (run by the shell's cache and rt's optimistic overlay) must give the same answer as the real
// DocStore for every query. Seeded random documents of mixed JSON types and random valid queries; both sides
// see the same live documents.
import type {
  DocPath,
  JsonObject,
  LiveDoc,
  JsonPrimitive,
  JsonValue,
  Query,
  WhereClause,
  WhereOp,
  WriteOp,
} from "@kartka/proto/data";
import { WHERE_OPS } from "@kartka/proto/data";
import { validateQuery } from "@kartka/proto/guards";
import { runQuery } from "@kartka/proto/query";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ARTIFACT_MIGRATIONS, migrate } from "../src/do/schema.ts";
import { DocStore } from "../src/do/store.ts";

// Small deterministic PRNG (mulberry32), so a failure reproduces.
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Strings that differ between UTF-16 unit order and code point order (U+FF5E vs U+1F600), plus Cyrillic.
const STRINGS = ["", "a", "B", "b", "ab", "яблуко", "Ялта", "\uff5e", "\u{1f600}", "a\u{1f600}", "a\uff5e", "10", "9"];
const NUMBERS = [-3, -0.5, 0, 1, 1.5, 2, 10, 1e6];
const PRIMS: JsonPrimitive[] = [null, true, false, ...NUMBERS, ...STRINGS];
const FIELDS = ["a", "b", "n.x", "tags"];

function pick<T>(r: () => number, xs: readonly T[]): T {
  return xs[Math.floor(r() * xs.length)]!;
}

function value(r: () => number, depth = 0): JsonValue {
  const k = r();
  if (k < 0.7 || depth > 1) return pick(r, PRIMS);
  if (k < 0.85) return Array.from({ length: Math.floor(r() * 3) }, () => pick(r, PRIMS));
  return { x: pick(r, PRIMS) };
}

function doc(r: () => number): JsonObject {
  const d: JsonObject = {};
  if (r() < 0.85) d["a"] = value(r);
  if (r() < 0.85) d["b"] = pick(r, PRIMS);
  if (r() < 0.6) d["n"] = r() < 0.8 ? { x: pick(r, PRIMS) } : pick(r, PRIMS);
  if (r() < 0.6) d["tags"] = Array.from({ length: Math.floor(r() * 4) }, () => pick(r, PRIMS));
  return d;
}

function clause(r: () => number): WhereClause {
  const op: WhereOp = pick(r, WHERE_OPS);
  const field = pick(r, FIELDS);
  if (op === "in") return { field, op, value: Array.from({ length: 1 + Math.floor(r() * 4) }, () => pick(r, PRIMS)) };
  return { field, op, value: pick(r, PRIMS) };
}

function query(r: () => number): Query {
  const q: Query = { collection: "items" as Query["collection"] };
  const n = Math.floor(r() * 3);
  if (n > 0) q.where = Array.from({ length: n }, () => clause(r));
  if (r() < 0.7) q.orderBy = { field: pick(r, FIELDS), dir: r() < 0.5 ? "asc" : "desc" };
  if (r() < 0.4) q.limit = 1 + Math.floor(r() * 12);
  return q;
}

describe("proto runQuery matches DocStore.page", () => {
  it("on 1,500 random queries over 60 mixed documents (with nested and sibling collections present)", async () => {
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName("query-parity"));
    await runInDurableObject(stub, (_instance, state) => {
      // A DO of an id never created has no table (item B10): the store's tables first.
      migrate(state.storage, ARTIFACT_MIGRATIONS);
      const store = new DocStore(state.storage, () => Date.UTC(2026, 11, 20));
      const r = rng(20261220);
      const ops: WriteOp[] = [];
      for (let i = 0; i < 60; i++)
        ops.push({ op: "set", path: `items/d${String(i).padStart(2, "0")}` as DocPath, data: doc(r) });
      // Noise the collection query must not see.
      ops.push({ op: "set", path: "items/d00/sub/s1" as DocPath, data: { a: 1 } });
      ops.push({ op: "set", path: "itemsx/z" as DocPath, data: { a: 1 } });
      for (let i = 0; i < ops.length; i += 20) {
        const res = store.applyWrite(ops.slice(i, i + 20), "test");
        expect(res.ok).toBe(true);
      }
      // A tombstone: never part of a live query.
      expect(store.applyWrite([{ op: "delete", path: "items/d01" as DocPath }], "test").ok).toBe(true);

      // One page holds every result: the store's query semantics without its paging.
      const read = (q: Query) => store.page(q, { maxBytes: Number.MAX_SAFE_INTEGER, whole: true }).docs;
      const live = read({ collection: "items" as Query["collection"] }).filter((d): d is LiveDoc => d.data !== null);
      expect(live).toHaveLength(59);

      let checked = 0;
      for (let i = 0; i < 1500; i++) {
        const q = query(r);
        if (validateQuery(q) !== null) continue;
        const server = read(q).map((d) => d.path);
        const client = runQuery(live, q).map((d) => d.path);
        expect(client, JSON.stringify(q)).toEqual(server);
        checked++;
      }
      expect(checked).toBeGreaterThan(1000);
    });
  });
});
