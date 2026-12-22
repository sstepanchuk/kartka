// Pure pieces of the shell: op application and the local query engine (proto query.ts, mirrors store.ts), the cache
// overlay, server message parsing, backoff, bridge request validation, the local map changes and socket pacing.
import { applyLocalChanges, RPC_ERROR } from "@kartka/proto/bridge";
import {
  OPS_PER_SECOND_MAX,
  OPS_PER_WRITE_MAX,
  SUBS_PER_SECOND_MAX,
  WRITES_PER_SECOND_MAX,
  type JsonObject,
  type Query,
  type WriteOp,
} from "@kartka/proto/data";
import { applyOp, compareStrings, mergePatch, runQuery } from "@kartka/proto/query";
import { AnswerPacer, RATE_WINDOW_MS, SOCKET_RATE, type RateLimit } from "@kartka/proto/ws";
import { describe, expect, it } from "vitest";
import { isBridgeHello, parseCall } from "../../src/shell/bridge.ts";
import { DocCache, bridgeCurrent, type PendingWrite } from "../../src/shell/cache.ts";
import { backoffDelay, parseServerMessage } from "../../src/shell/conn.ts";
import { uploadErrorCode } from "../../src/shell/app.ts";

function pending(rid: number, ops: WriteOp[]): PendingWrite {
  return { rid, ops, holdUntil: null, sent: false, stamp: rid, waiters: [] };
}

describe("ops", () => {
  it("update merges nested objects, replaces arrays, removes with the sentinel, keeps null", () => {
    const base: JsonObject = { a: 1, n: { x: 1, y: 2 }, arr: [1, 2], gone: true };
    expect(mergePatch(base, { n: { y: 3, z: 4 }, arr: [9], gone: { __delete__: true }, nul: null, missing: { __delete__: true } })).toEqual({
      a: 1,
      n: { x: 1, y: 3, z: 4 },
      arr: [9],
      nul: null,
    });
    expect(base).toEqual({ a: 1, n: { x: 1, y: 2 }, arr: [1, 2], gone: true });
    // A patch object over a primitive becomes an object, with sentinels inside dropped.
    expect(mergePatch({ a: 1 }, { a: { b: 1, c: { __delete__: true } } })).toEqual({ a: { b: 1 } });
  });

  it("applyOp", () => {
    expect(applyOp(null, { op: "set", path: "a/b", data: { x: 1 } })).toEqual({ x: 1 });
    expect(applyOp(null, { op: "update", path: "a/b", data: { x: 1 } })).toBe("not_found");
    expect(applyOp({ x: 1 }, { op: "delete", path: "a/b" })).toBeNull();
  });
});

describe("runQuery (store.ts semantics)", () => {
  const rows = (docs: Record<string, JsonObject>): { path: string; data: JsonObject }[] =>
    Object.entries(docs).map(([id, data]) => ({ path: `c/${id}`, data }));
  const ids = (q: Partial<Query>, docs: Record<string, JsonObject>): string[] =>
    runQuery(rows(docs), { collection: "c", ...q }).map((r) => r.path.slice(2));

  const docs: Record<string, JsonObject> = {
    a: { n: 3, s: "b", t: true, tags: ["x", "y"], o: { p: 1 } },
    b: { n: 1, s: "a", t: false, tags: ["y"] },
    c: { n: "1", s: null },
    d: {},
    e: { n: 2.5, s: "\u{1F600}" },
    f: { n: null, s: "\uFFFD" },
  };

  it("no orderBy: by id; limit", () => {
    expect(ids({}, docs)).toEqual(["a", "b", "c", "d", "e", "f"]);
    expect(ids({ limit: 2 }, docs)).toEqual(["a", "b"]);
  });

  it("where: same type only, missing never matches", () => {
    expect(ids({ where: [{ field: "n", op: "==", value: 1 }] }, docs)).toEqual(["b"]);
    expect(ids({ where: [{ field: "n", op: "==", value: "1" }] }, docs)).toEqual(["c"]);
    expect(ids({ where: [{ field: "n", op: "!=", value: 1 }] }, docs)).toEqual(["a", "c", "e", "f"]);
    expect(ids({ where: [{ field: "n", op: ">", value: 1 }] }, docs)).toEqual(["a", "e"]);
    expect(ids({ where: [{ field: "n", op: "<=", value: null }] }, docs)).toEqual(["f"]);
    expect(ids({ where: [{ field: "n", op: "<", value: null }] }, docs)).toEqual([]);
    expect(ids({ where: [{ field: "t", op: ">", value: false }] }, docs)).toEqual(["a"]);
    expect(ids({ where: [{ field: "n", op: "in", value: [1, "1"] }] }, docs)).toEqual(["b", "c"]);
    expect(ids({ where: [{ field: "tags", op: "array-contains", value: "y" }] }, docs)).toEqual(["a", "b"]);
    expect(ids({ where: [{ field: "o.p", op: "==", value: 1 }] }, docs)).toEqual(["a"]);
    expect(ids({ where: [{ field: "s", op: "==", value: null }] }, docs)).toEqual(["c"]);
  });

  it("orderBy: type rank, then value, missing last in both directions, ties by path", () => {
    expect(ids({ orderBy: { field: "n", dir: "asc" } }, docs)).toEqual(["f", "b", "e", "a", "c", "d"]);
    expect(ids({ orderBy: { field: "n", dir: "desc" } }, docs)).toEqual(["c", "a", "e", "b", "f", "d"]);
    expect(ids({ orderBy: { field: "zz", dir: "desc" } }, docs)).toEqual(["a", "b", "c", "d", "e", "f"]);
  });

  it("strings compare by code point, like SQLite over UTF-8", () => {
    expect(compareStrings("\u{1F600}", "\uFFFD")).toBeGreaterThan(0);
    expect("\u{1F600}" < "\uFFFD").toBe(true); // UTF-16 order disagrees
    expect(compareStrings("a", "ab")).toBeLessThan(0);
    expect(ids({ where: [{ field: "s", op: ">", value: "z" }], orderBy: { field: "s", dir: "asc" } }, docs)).toEqual(["f", "e"]);
  });
});

describe("DocCache", () => {
  it("overlays pending ops in order and rolls back when they are taken", () => {
    const c = new DocCache();
    c.replaceAll([{ path: "t/1", id: "1", data: { a: 1 }, v: 1, seq: 1 }], 1, ["big"]);
    expect(c.isLoaded("t")).toBe(true);
    expect(c.isLoaded("big")).toBe(false);
    c.outbox.push(pending(1, [{ op: "update", path: "t/1", data: { b: 2 } }]));
    c.outbox.push(pending(2, [{ op: "set", path: "t/2", data: { z: 1 } }, { op: "delete", path: "t/1" }]));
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
    expect(bridgeCurrent({ path: "a/b", id: "b", data: { x: 1 }, v: 3, seq: 1 })).toEqual({ path: "a/b", id: "b", data: { x: 1 }, v: 3 });
  });
});

describe("conn helpers", () => {
  it("backoff doubles from 500 ms to 30 s with jitter in [50%, 100%]", () => {
    expect([0, 1, 2, 5, 6, 30].map((n) => backoffDelay(n, () => 1))).toEqual([500, 1000, 2000, 16000, 30000, 30000]);
    expect(backoffDelay(0, () => 0)).toBe(250);
  });

  it("parseServerMessage keeps known well-formed frames and drops the rest", () => {
    expect(parseServerMessage('{"t":"ct","ct":"x","exp":1,"rev":"v1-aaaaaaaa"}')).toEqual({ t: "ct", ct: "x", exp: 1, rev: "v1-aaaaaaaa" });
    // A content token without the rev it is signed for, or a reload without a token for the new rev, is useless.
    expect(parseServerMessage('{"t":"ct","ct":"x","exp":1}')).toBeNull();
    expect(parseServerMessage('{"t":"reload","version":2,"rev":"v2-aaaaaaaa","ct":"x","ctExp":1}')).toMatchObject({ t: "reload", ct: "x" });
    expect(parseServerMessage('{"t":"reload","version":2,"rev":"v2-aaaaaaaa"}')).toBeNull();
    expect(parseServerMessage('{"t":"bye","reason":"revoked"}')).toEqual({ t: "bye", reason: "revoked" });
    expect(parseServerMessage('{"t":"bye","reason":"other"}')).toBeNull();
    expect(parseServerMessage('{"t":"ack","rid":1}')).toBeNull();
    expect(parseServerMessage('{"t":"welcome","level":"root"}')).toBeNull();
    expect(parseServerMessage('{"t":"zzz"}')).toBeNull();
    expect(parseServerMessage("pong")).toBeNull();
    expect(parseServerMessage(new ArrayBuffer(1))).toBeNull();
  });

  it("uploadErrorCode", () => {
    expect(uploadErrorCode(410, { error: "expired" })).toBe("expired");
    expect(uploadErrorCode(403, null)).toBe("forbidden");
    expect(uploadErrorCode(411, null)).toBe("invalid");
    expect(uploadErrorCode(415, { error: "invalid", reason: "HEIC" })).toBe("invalid");
    expect(uploadErrorCode(415, null)).toBe("invalid");
    expect(uploadErrorCode(500, null)).toBe("offline");
  });
});

describe("bridge validation", () => {
  it("isBridgeHello is exact", () => {
    expect(isBridgeHello({ kartka: "hello", v: 1 })).toBe(true);
    expect(isBridgeHello({ kartka: "hello", v: 1, x: 1 })).toBe(false);
    expect(isBridgeHello({ kartka: "port", v: 1 })).toBe(false);
    expect(isBridgeHello(null)).toBe(false);
  });

  it("parseCall survives hostile clones", () => {
    const evil = new Proxy({}, {
      get() {
        throw new Error("boom");
      },
      ownKeys() {
        throw new Error("boom");
      },
    });
    const r = parseCall(evil);
    expect(r.ok).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const w = parseCall({ jsonrpc: "2.0", id: 1, method: "db.write", params: { ops: [{ op: "set", path: "a/b", data: cyclic }] } });
    expect(!w.ok && w.failure.error.code).toBe(RPC_ERROR.invalidParams);
    const d = parseCall({ jsonrpc: "2.0", id: "x", method: "db.get", params: { path: "a/b" } });
    expect(d).toEqual({ ok: true, call: { id: "x", method: "db.get", params: { path: "a/b" } } });
  });
});

describe("local map changes", () => {
  it("set and remove keys, or fields of an object key, in order; other keys stay", () => {
    const stored = { theme: "dark", "art:localStorage": { a: "1", b: "2" }, n: 5 };
    const next = applyLocalChanges(stored, [
      { key: "draft", value: { t: "x" } },
      { key: "n" },
      { key: "art:localStorage", field: "b" },
      { key: "art:localStorage", field: "c", value: "3" },
      { key: "fresh", field: "f", value: 1 },
      { key: "theme", field: "x", value: 1 }, // not an object: becomes one
    ]);
    expect(next).toEqual({ theme: { x: 1 }, "art:localStorage": { a: "1", c: "3" }, draft: { t: "x" }, fresh: { f: 1 } });
    expect(stored).toEqual({ theme: "dark", "art:localStorage": { a: "1", b: "2" }, n: 5 });
  });

  it("any string is a key, __proto__ included", () => {
    const next = applyLocalChanges({}, [
      { key: "__proto__", value: { polluted: true } },
      { key: "ls", field: "__proto__", value: "x" },
    ]);
    expect(Object.hasOwn(next, "__proto__")).toBe(true);
    expect(JSON.parse(JSON.stringify(next))).toEqual(JSON.parse('{"__proto__":{"polluted":true},"ls":{"__proto__":"x"}}'));
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("AnswerPacer against the DO's window (artifact.ts rateOf)", () => {
  /** Mulberry32, so a failure reproduces. */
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

  /** The most messages and units the DO counts in one window: fixed, opened by the first arrival RATE_WINDOW_MS or more after the last opened. */
  function doWindowMax(arrivals: { at: number; units: number }[]): { messages: number; units: number } {
    let start = Number.NEGATIVE_INFINITY;
    let n = 0;
    let u = 0;
    const max = { messages: 0, units: 0 };
    for (const a of arrivals) {
      if (a.at - start >= RATE_WINDOW_MS) {
        start = a.at;
        n = 0;
        u = 0;
      }
      n++;
      u += a.units;
      max.messages = Math.max(max.messages, n);
      max.units = Math.max(max.units, u);
    }
    return max;
  }

  /**
   * Sends `units.length` messages as fast as the pacer allows over one socket: in order both ways, each way with its
   * own delay (stalls included); the DO answers each message as it arrives. Returns the arrivals at the DO.
   */
  function run(limit: RateLimit, units: number[], there: () => number, back: () => number): { at: number; units: number }[] {
    const pacer = new AnswerPacer(limit);
    const arrivals: { at: number; units: number }[] = [];
    const answers: number[] = [];
    let now = 0;
    let sent = 0;
    let answered = 0;
    let lastArrival = 0;
    let lastAnswer = 0;
    while (sent < units.length) {
      for (; answered < sent && answers[answered]! <= now; answered++) pacer.answered(answered, answers[answered]!);
      const wait = pacer.wait(now, units[sent]);
      if (wait === 0) {
        pacer.sent(sent, units[sent]);
        lastArrival = Math.max(lastArrival, now + there());
        lastAnswer = Math.max(lastAnswer, lastArrival + back());
        arrivals.push({ at: lastArrival, units: units[sent]! });
        answers.push(lastAnswer);
        sent++;
        continue;
      }
      expect(wait).toBeGreaterThan(0);
      now = Math.min(now + wait, answered < sent ? answers[answered]! : Number.POSITIVE_INFINITY);
    }
    return arrivals;
  }

  /** Mostly 10-200 ms, sometimes a stall of up to 5 s (a phone between cells), which bunches everything behind it. */
  const delays = (r: () => number) => (): number => (r() < 0.04 ? 1000 + r() * 4000 : 10 + r() * 190);

  it("never lets one DO window count more than the DO's limits, whatever the delays", () => {
    expect(OPS_PER_WRITE_MAX).toBeLessThanOrEqual(OPS_PER_SECOND_MAX); // one full write always fits an empty window
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed);
      const writes = Array.from({ length: 300 }, () => 1 + Math.floor(r() * OPS_PER_WRITE_MAX * (r() < 0.5 ? 0.1 : 1)));
      const w = doWindowMax(run(SOCKET_RATE.write, writes, delays(r), delays(r)));
      expect(w.messages, `seed ${seed}`).toBeLessThanOrEqual(WRITES_PER_SECOND_MAX);
      expect(w.units, `seed ${seed}`).toBeLessThanOrEqual(OPS_PER_SECOND_MAX);
      const subs = doWindowMax(run(SOCKET_RATE.sub, Array.from({ length: 300 }, () => 0), delays(r), delays(r)));
      expect(subs.messages, `seed ${seed}`).toBeLessThanOrEqual(SUBS_PER_SECOND_MAX);
    }
  });

  it("uses the whole limit when the network is fast", () => {
    const fast = (): number => 1;
    expect(doWindowMax(run(SOCKET_RATE.write, Array.from({ length: 100 }, () => 1), fast, fast)).messages).toBe(WRITES_PER_SECOND_MAX);
    expect(doWindowMax(run(SOCKET_RATE.write, Array.from({ length: 10 }, () => OPS_PER_WRITE_MAX), fast, fast)).units).toBe(OPS_PER_SECOND_MAX);
  });

  it("waits for an answer, then RATE_WINDOW_MS after it; reset forgets the old socket", () => {
    const p = new AnswerPacer({ messages: 2, units: 10 });
    expect(p.wait(0, 6)).toBe(0);
    p.sent(1, 6);
    expect(p.wait(0, 5)).toBe(Number.POSITIVE_INFINITY); // units
    expect(p.wait(0, 4)).toBe(0);
    p.sent(2, 4);
    expect(p.wait(10, 0)).toBe(Number.POSITIVE_INFINITY); // messages
    p.answered(2, 300);
    p.answered(2, 900); // only the first answer counts
    expect(p.wait(400, 0)).toBe(RATE_WINDOW_MS - 100);
    expect(p.wait(300 + RATE_WINDOW_MS, 4)).toBe(0);
    p.reset();
    expect(p.wait(301, 10)).toBe(0);
  });
});
