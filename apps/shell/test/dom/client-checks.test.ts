// The one table of method checks (U7, client/checks.ts): a row for every bridge method, its params guard and
// the least level that may call it. Only db.write and files.upload ask for a level ("data"); the Shell's dispatch
// reads it (shell-app.test.ts, and the replay, test/oracle/replay.test.ts, against the dispatch before the fold).
import type { BridgeMethod } from "@kartka/proto/bridge";
import { RPC_ERROR } from "@kartka/proto/bridge";
import { describe, expect, it } from "vitest";
import { isBridgeHello, leastLevel, parseCall } from "../../src/client/checks.ts";

/** Every method of the bridge, as parseCall knows them. */
const METHODS = [
  "me",
  "db.get",
  "db.query",
  "db.write",
  "db.subscribe",
  "db.unsubscribe",
  "files.upload",
  "storage.set",
  "link.open",
  "ui.resize",
  "nav.push",
  "nav.replace",
  "nav.step",
  "nav.ready",
  "ui.pos",
  "nav.go",
  "nav.busy",
  "ui.title",
  "ui.share",
  "ui.canShare",
] as const satisfies readonly BridgeMethod[];
/** The list is every method: a new one fails the typecheck here until it is listed. */
const EVERY: [Exclude<BridgeMethod, (typeof METHODS)[number]>] extends [never] ? true : never = true;

describe("client/checks.ts", () => {
  it("has a row for every method, and for no other", () => {
    for (const method of METHODS) {
      const p = parseCall({ jsonrpc: "2.0", id: 1, method, params: { x: 1 } });
      expect(p.ok || p.failure.error.code !== RPC_ERROR.methodNotFound, method).toBe(true);
    }
    for (const method of ["db.drop", "toString", "__proto__", "constructor", "hasOwnProperty"]) {
      const p = parseCall({ jsonrpc: "2.0", id: 1, method });
      expect(!p.ok && p.failure.error.code === RPC_ERROR.methodNotFound, method).toBe(true);
    }
    expect(EVERY).toBe(true);
  });

  it("db.write and files.upload need level data; every other method any level", () => {
    for (const m of METHODS)
      expect(leastLevel(m), m).toBe(m === "db.write" || m === "files.upload" ? "data" : undefined);
  });
});

describe("client/checks.ts parseCall and isBridgeHello", () => {
  it("isBridgeHello is exact", () => {
    expect(isBridgeHello({ kartka: "hello", v: 1 })).toBe(true);
    expect(isBridgeHello({ kartka: "hello", v: 1, x: 1 })).toBe(false);
    expect(isBridgeHello({ kartka: "port", v: 1 })).toBe(false);
    expect(isBridgeHello(null)).toBe(false);
  });

  it("parseCall survives hostile clones", () => {
    const evil = new Proxy(
      {},
      {
        get() {
          throw new Error("boom");
        },
        ownKeys() {
          throw new Error("boom");
        },
      },
    );
    const r = parseCall(evil);
    expect(r.ok).toBe(false);
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const w = parseCall({
      jsonrpc: "2.0",
      id: 1,
      method: "db.write",
      params: { ops: [{ op: "set", path: "a/b", data: cyclic }] },
    });
    expect(!w.ok && w.failure.error.code).toBe(RPC_ERROR.invalidParams);
    const d = parseCall({ jsonrpc: "2.0", id: "x", method: "db.get", params: { path: "a/b" } });
    expect(d).toEqual({ ok: true, call: { id: "x", method: "db.get", params: { path: "a/b" } } });
  });

  it("storage.set: an area, and a map of strings or null, at most four areas' worth (B24)", () => {
    const code = (params: unknown): string | true => {
      const p = parseCall({ jsonrpc: "2.0", id: 1, method: "storage.set", params });
      return p.ok ? true : (p.failure.error.data?.code ?? String(p.failure.error.code));
    };
    expect(code({ area: "local", changes: {} })).toBe(true);
    expect(code({ area: "session", changes: JSON.parse('{"__proto__":"p","k":null}') })).toBe(true);
    // A structured clone with no prototype is still a map; one with a getter or a cycle cannot be one.
    expect(code({ area: "local", changes: Object.assign(Object.create(null), { k: "v" }) })).toBe(true);
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    for (const bad of [
      { area: "local", changes: cyclic },
      { area: "local", changes: { k: 1 } },
      { area: "local", changes: { k: ["v"] } },
      { area: "local", changes: new Map([["k", "v"]]) },
      { area: "Local", changes: {} },
      { area: "local" },
      { area: "local", changes: {}, more: 1 },
      { changes: {} },
    ]) {
      expect(code(bad)).toBe("invalid");
    }
    expect(code({ area: "local", changes: { k: "v".repeat(4 * 65_536) } })).toBe("too_large");
    expect(code({ area: "local", changes: { k: "v".repeat(3 * 65_536) } })).toBe(true);
  });
});
