// The envelope kit (U7, client/jsonrpc.ts) against the envelope code it replaced: shell/bridge.ts rpcFailure,
// and viewer/host.ts HostRpc.receive, each frozen here as it was before (refactor 39a2dad); HostRpc now reads the kit,
// so the live HostRpc runs against the frozen receive on seeded messages (what it calls, resolves or rejects, posts).
import type { RpcFailure, RpcId } from "@kartka/proto/bridge";
import type { ErrorCode } from "@kartka/proto/data";
import { isPlainObject } from "@kartka/proto/json";
import { describe, expect, it } from "vitest";
import { envelopeOf, failure, isRpcId, success } from "../../src/client/jsonrpc.ts";
import { parseCall } from "../../src/client/checks.ts";
import { HostRpc } from "../../src/viewer/host.ts";
import { cases, Floor, hostile, outcome, Rng, show } from "../../../core/test/oracle/gen.ts";

const ABSENT = Symbol("absent");

/** viewer/host.ts HostRpc.receive and #answer before the kit, as the events and posts they cause. */
function oldReceive(data: unknown, pending: number, seen: string[], posted: unknown[]): void {
  if (!isPlainObject(data) || data["jsonrpc"] !== "2.0") return;
  const id = data["id"];
  const hasId = typeof id === "number" || typeof id === "string";
  const method = data["method"];
  if (typeof method === "string") {
    if (!hasId) return void seen.push(`notification ${method} ${show(data["params"])}`);
    seen.push(`request ${method} ${show(data["params"])}`);
    // The test's handler serves no method: the answer is "Method not found".
    return void posted.push({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } });
  }
  if (typeof id !== "number" || id !== pending) return;
  const error = data["error"];
  if (error !== undefined) {
    const e = isPlainObject(error) ? error : {};
    seen.push(
      `rejected ${typeof e["code"] === "number" ? e["code"] : 0} ${typeof e["message"] === "string" ? e["message"] : ""}`,
    );
  } else seen.push(`resolved ${show(data["result"])}`);
}

/** shell/bridge.ts rpcFailure as it was before the kit replaced it (refactor 39a2dad), frozen here. */
function rpcFailure(id: RpcId | null, code: number, message: string, data?: ErrorCode): RpcFailure {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data: { code: data } },
  };
}

describe("client/jsonrpc.ts", () => {
  it("failure is the bridge's rpcFailure", () => {
    for (const [id, code, message, data] of [
      [1, -32600, "Invalid request", undefined],
      ["x", -32000, "forbidden", "forbidden"],
      [null, -32603, "Internal error", undefined],
    ] as const) {
      expect(failure(id, code, message, data)).toEqual(rpcFailure(id, code, message, data));
    }
    expect(success(7, { a: 1 })).toEqual({ jsonrpc: "2.0", id: 7, result: { a: 1 } });
  });

  it("HostRpc reads a message as its frozen receive did, on seeded messages", async () => {
    const r = Rng.for("jsonrpc-host");
    const floor = new Floor();
    for (let i = 0; i < cases(3000); i++) {
      const posted: Record<string, unknown>[] = [];
      const seen: string[] = [];
      const rpc = new HostRpc(
        { postMessage: (m) => void posted.push(m as Record<string, unknown>) },
        {
          request: (method, params) => void seen.push(`request ${method} ${show(params)}`),
          notification: (method, params) => void seen.push(`notification ${method} ${show(params)}`),
        },
      );
      // One request waits, so an answer to its id settles it.
      const waiting = rpc.request("x", {}, 60_000).then(
        (v) => void seen.push(`resolved ${show(v)}`),
        (e: { code?: number; message: string }) => void seen.push(`rejected ${e.code} ${e.message}`),
      );
      const pending = posted[0]!["id"] as number;
      const m: Record<string, unknown> = {};
      const put = (k: string, v: unknown): void => {
        if (v !== ABSENT) m[k] = v;
      };
      put(
        "jsonrpc",
        r.weighted<unknown>([
          [9, "2.0"],
          [1, "1.0"],
          [1, ABSENT],
        ]),
      );
      put(
        "id",
        r.weighted<unknown>([
          [4, pending],
          [2, r.range(1, 9)],
          [1, "a"],
          [1, 1.5],
          [1, null],
          [1, {}],
          [1, "x".repeat(129)],
          [3, ABSENT],
        ]),
      );
      put(
        "method",
        r.weighted<unknown>([
          [4, "ui/x"],
          [1, 3],
          [4, ABSENT],
        ]),
      );
      put(
        "params",
        r.weighted<unknown>([
          [1, { a: 1 }],
          [1, ABSENT],
        ]),
      );
      put(
        "error",
        r.weighted<unknown>([
          [1, { code: -32601, message: "no" }],
          [1, { code: "x" }],
          [1, "e"],
          [4, ABSENT],
        ]),
      );
      put(
        "result",
        r.weighted<unknown>([
          [2, { ok: 1 }],
          [1, null],
          [2, ABSENT],
        ]),
      );
      rpc.receive(m);
      await Promise.resolve();
      await Promise.resolve();
      const want: string[] = [];
      const wantPosted: unknown[] = [posted[0]];
      oldReceive(m, pending, want, wantPosted);
      expect(seen, `case ${i}: ${show(m)}`).toEqual(want);
      expect(show(posted), `case ${i}: ${show(m)}`).toBe(show(wantPosted));
      const e = envelopeOf(m);
      floor.add(
        e === null
          ? "null"
          : e.kind === "answer"
            ? e.id === pending
              ? `answer ${e.error === null ? "ok" : "error"}`
              : "answer dropped"
            : e.kind,
      );
      void waiting;
    }
    expect(
      floor.missing(["null", "request", "notification", "answer ok", "answer error", "answer dropped"], cases(30)),
    ).toEqual([]);
  });

  it("isRpcId is the bridge's id rule", () => {
    expect(isRpcId("x".repeat(128))).toBe(true);
    for (const bad of ["x".repeat(129), 1.5, null, {}, Number.MAX_SAFE_INTEGER + 2])
      expect(isRpcId(bad), show(bad)).toBe(false);
    const p = parseCall({ jsonrpc: "2.0", id: 1.5, method: "me" });
    expect(p.ok).toBe(false);
  });

  it("on hostile clones it answers or throws, and a request stays a request", () => {
    const r = Rng.for("jsonrpc-hostile");
    for (let i = 0; i < cases(2000); i++) {
      const v = hostile(r);
      const o = outcome(() => envelopeOf({ jsonrpc: "2.0", id: 1, method: "me", params: v }));
      if ("ok" in o) expect(o.ok?.kind, `case ${i}`).toBe("request");
    }
  });
});
