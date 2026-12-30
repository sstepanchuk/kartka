/// <reference types="vite/client" />
// The shell's oracles, the pure part (CODEMAP 8, the oracles): the frozen copies (./frozen,
// apps/core/test/oracle/vendor.ts) against the live code. The bridge's `parseCall` with every CHECKS entry on hostile
// structured clones (U7 moves the checks into client/checks.ts with modes and levels: every verdict must stay), the
// push gate on seeded clock and activation sequences, the NavEntry check, and the address helpers of paths.ts (U5 makes
// them views of one Address). Hostile values are built twice from one seed: each side gets its own instance.

import {
  cardPath as protoCardPath,
  openPath as protoOpenPath,
  pagePath as protoPagePath,
  PATH_TOKEN_RE,
} from "@kartka/proto/address";
import { NAV_ENTRIES_MAX, NAV_STATE_MAX_BYTES, NAV_VERSION } from "@kartka/proto/nav";
import { NAV_GATE } from "@kartka/proto/pacing";
import { RPC_ERROR } from "@kartka/proto/bridge";
import { describe, expect, it } from "vitest";
import * as liveNavGuards from "@kartka/proto/guards";
import * as liveBridge from "../../src/client/checks.ts";
import * as liveJsonrpc from "../../src/client/jsonrpc.ts";
import * as liveNav from "../../src/shell/nav.ts";
import * as livePaths from "../../src/paths.ts";
import * as oldBridge from "./frozen/apps/shell/src/shell/bridge.ts";
import * as oldNav from "./frozen/apps/shell/src/shell/nav.ts";
import * as oldPaths from "./frozen/apps/shell/src/paths.ts";
import {
  anyValue,
  artifactId,
  BASE_SEED,
  BASE64URL,
  cardPath,
  cases,
  docPath,
  Floor,
  hostile,
  json,
  mutate,
  outcome,
  query,
  Rng,
  search,
  show,
  tokenish,
  writeOps,
} from "../../../core/test/oracle/gen.ts";
import { importAllowed, specifiers } from "../../../core/test/oracle/imports.ts";

const FROZEN = import.meta.glob("./frozen/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;
const SOURCE = JSON.parse(
  (
    import.meta.glob("./frozen/SOURCE.json", { query: "?raw", import: "default", eager: true }) as Record<
      string,
      string
    >
  )["./frozen/SOURCE.json"]!,
) as { sha: string; files: Record<string, string> };

async function sha256(text: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const at = (name: string, i: number): string => `${name} case ${i} (seed ${BASE_SEED})`;

function twice<T>(r: Rng, gen: (r: Rng) => T): [T, T] {
  const s = r.fork();
  return [gen(new Rng(s)), gen(new Rng(s))];
}

describe("the frozen copies", () => {
  it("are the files vendor.ts wrote, unedited, from one commit, and import nothing live but the generated config", async () => {
    const paths = Object.keys(FROZEN)
      .map((k) => k.slice("./frozen/".length))
      .sort();
    expect(paths).toEqual(Object.keys(SOURCE.files));
    for (const p of paths) {
      const text = FROZEN[`./frozen/${p}`]!;
      expect(await sha256(text), p).toBe(SOURCE.files[p]);
      expect(text.startsWith(`// FROZEN: ${p} at ${SOURCE.sha},`), p).toBe(true);
      for (const spec of specifiers(text))
        expect(importAllowed("apps/shell/test/oracle/frozen", p, spec, SOURCE.files), `${p} imports ${spec}`).toBe(
          true,
        );
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// The bridge

/**
 * Every method both tables know. B24 replaced `local.load` and `local.update` with `storage.set`: the frozen table
 * knows only the old two and the live one only the new one, so neither is generated here (see the B24 case below).
 */
const METHODS = [
  "me",
  "db.get",
  "db.query",
  "db.write",
  "db.subscribe",
  "db.unsubscribe",
  "files.upload",
  "link.open",
  "ui.resize",
  "nav.push",
  "nav.replace",
  "nav.step",
  "nav.ready",
  "ui.pos",
  "nav.go",
  "nav.busy",
] as const;

function navKey(r: Rng): string {
  return r.weighted<() => string>([
    [6, () => r.chars(`${BASE64URL}.`, r.range(1, 32))],
    [1, () => r.pick(["", "a".repeat(33), "a b", "é", "a/b"])],
  ])();
}

function navHash(r: Rng): string {
  return r.weighted<() => string>([
    [3, () => ""],
    [6, () => `#${r.chars(`${BASE64URL}!$&'()*+,;=?@/.~`, r.range(1, 40))}`],
    [
      1,
      () =>
        r.pick(["#", "#a:~:text=x", "x", `#${"a".repeat(255)}`, `#${"a".repeat(256)}`, "#a b", "#é", "#<", "#\u0000"]),
    ],
  ])();
}

function navFile(r: Rng): string {
  return r.pick([
    "a.html",
    "dir/b.htm",
    "x/y/z.html",
    "_x.html",
    "../a.html",
    "./a.html",
    "a/../b.html",
    "a.txt",
    "A-b_c.HTML",
    `${"d".repeat(252)}.html`,
    `${"d".repeat(253)}.html`,
    "a//b.html",
    "/a.html",
    ".html",
    "a.html/",
    "é.html",
  ]);
}

function navZoom(r: Rng): string {
  return r.pick([
    "0:",
    "0:abc",
    "12:x",
    "9999:y",
    "10000:y",
    "01:x",
    "1:\n",
    "1:" + "z".repeat(64),
    "1:" + "z".repeat(65),
    ":x",
    "1",
    "-1:x",
  ]);
}

function px(r: Rng, signed: boolean): unknown {
  return r.weighted<() => unknown>([
    [6, () => r.range(0, 5000)],
    [1, () => r.pick([10_000_000, 10_000_001, -1, -10_000_000, -10_000_001, 1.5, NaN, Infinity, "1", null])],
    [signed ? 2 : 0, () => -r.range(1, 5000)],
  ])();
}

function navView(r: Rng, push: boolean): unknown {
  return r.weighted<() => unknown>([
    [
      6,
      () => {
        const v: Record<string, unknown> = { kind: "view", e: navKey(r), h: navHash(r) };
        if (r.bool(0.4))
          v["s"] = r.bool(0.9)
            ? json(r, 3)
            : r.pick([
                { big: "z".repeat(NAV_STATE_MAX_BYTES - 12) },
                { big: "z".repeat(NAV_STATE_MAX_BYTES) },
                hostile(r),
              ]);
        if (push && r.bool(0.3)) v["p"] = navFile(r);
        if (!push && r.bool(0.05)) v["p"] = navFile(r);
        return v;
      },
    ],
    [2, () => ({ kind: "zoom", z: navZoom(r) })],
    [1, () => ({ kind: "dialog" })],
    [1, () => ({ kind: r.pick(["View", "", "pos"]) })],
  ])();
}

/** Params for `method`: its own shape most of the time, then often one hostile edit. */
function params(r: Rng, method: string): unknown {
  const blob = (): unknown => (r.bool(0.85) ? new Blob(["x"]) : r.pick([{}, "blob", new Uint8Array(1), null]));
  let p: unknown;
  switch (method) {
    case "me":
    case "nav.ready":
      p = r.bool(0.8) ? undefined : anyValue(r, 1);
      break;
    case "db.get":
      p = { path: docPath(r) };
      break;
    case "db.query":
      p = query(r, r.bool(0.4));
      break;
    case "db.write":
      p = { ops: writeOps(r) };
      break;
    case "db.subscribe":
      p = {
        sid: r.pick([0, 1, 7, -1, 1.5, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1]),
        target: r.bool()
          ? { kind: "doc", path: docPath(r) }
          : r.bool(0.9)
            ? { kind: "query", query: query(r, r.bool(0.5)) }
            : { kind: "coll", path: "tasks" },
      };
      break;
    case "db.unsubscribe":
      p = { sid: r.pick([0, 3, -1, 2.5, "1"]) };
      break;
    case "files.upload":
      p = {
        blob: blob(),
        name: r.pick(["a.txt", "", "n".repeat(1024), "n".repeat(1025), 1]),
        type: r.pick(["text/plain", "", "t".repeat(255), "t".repeat(256), null]),
      };
      break;
    case "link.open":
      p = {
        url: r.pick([
          "https://a.test/",
          "http://a.test",
          "javascript:alert(1)",
          "data:,x",
          "",
          "https://" + "x".repeat(8200),
          "/rel",
        ]),
      };
      break;
    case "ui.resize":
      p = { height: r.pick([0, 10, 1_000_000, 1_000_001, -1, NaN, Infinity, "10"]) };
      break;
    case "nav.push":
      p = navView(r, true);
      break;
    case "nav.replace":
      p = navView(r, false);
      break;
    case "nav.step":
      p = { n: r.pick([1, -1, 0, 50, -50, 51, -51, 1.5, "1", NaN]) };
      break;
    case "ui.pos": {
      const pos: Record<string, unknown> = { y: px(r, false) };
      if (r.bool(0.5)) pos["a"] = r.pick(["id", "", "a".repeat(128), "a".repeat(129), 3]);
      if (r.bool(0.5)) pos["ay"] = px(r, true);
      p = pos;
      break;
    }
    case "nav.go": {
      const g: Record<string, unknown> = { id: r.bool(0.85) ? artifactId(r) : mutate(r, artifactId(r)) };
      if (r.bool(0.5)) g["row"] = r.pick(["r1", "a".repeat(64), "a".repeat(65), "", "a b", "é", 1]);
      if (r.bool(0.5)) g["title"] = r.pick(["T", "t".repeat(200), "t".repeat(201), "", 1]);
      p = g;
      break;
    }
    case "nav.busy":
      p = { n: r.pick([0, 1, -1, 1.5]), busy: r.pick([true, false, 1, "true"]) };
      break;
    default:
      p = anyValue(r, 2);
  }
  let plain = false;
  try {
    plain =
      p !== null &&
      typeof p === "object" &&
      !Array.isArray(p) &&
      Object.getPrototypeOf(p) === Object.prototype &&
      !Object.isFrozen(p);
  } catch {
    // a revoked proxy: leave it as it is
  }
  if (r.bool(0.25) && plain) {
    const o = p as Record<string, unknown>;
    const edit = r.int(4);
    const keys = ((): string[] => {
      try {
        return Object.keys(o);
      } catch {
        return []; // a proxy whose ownKeys throws
      }
    })();
    switch (edit) {
      case 0:
        Reflect.set(o, r.pick(["extra", "__proto__", "kind", "id"]), 1);
        break;
      case 1:
        if (keys.length > 0) Reflect.deleteProperty(o, r.pick(keys));
        break;
      case 2:
        if (keys.length > 0) Reflect.set(o, r.pick(keys), anyValue(r, 2));
        break;
      default:
        return hostile(r);
    }
  }
  return p;
}

/** One message on the port: a JSON-RPC request, sometimes broken in its envelope. */
function message(r: Rng): unknown {
  if (r.bool(0.03)) return anyValue(r, 2);
  const method = r.weighted<() => unknown>([
    [20, () => r.pick(METHODS)],
    [1, () => r.pick(["db.Get", "nav", "", "constructor", "__proto__", "toString", 1])],
  ])();
  const m: Record<string, unknown> = {
    jsonrpc: r.bool(0.97) ? "2.0" : r.pick(["1.0", 2, undefined]),
    id: r.weighted<() => unknown>([
      [8, () => r.range(0, 1000)],
      [2, () => r.chars("abc", r.range(0, 10))],
      [1, () => r.pick(["i".repeat(128), "i".repeat(129), 1.5, -1, null, undefined, Number.MAX_SAFE_INTEGER + 1, {}])],
    ])(),
    method,
  };
  const p = params(r, typeof method === "string" ? method : "");
  if (p !== undefined || r.bool(0.2)) m["params"] = p;
  if (r.bool(0.03)) m[r.pick(["extra", "result", "error"])] = 1;
  if (r.bool(0.02)) delete m["id"];
  return m;
}

describe("parseCall with CHECKS", () => {
  it("gives the same verdict for every method on hostile clones", () => {
    const r = Rng.for("parseCall");
    const floor = new Floor();
    for (let i = 0; i < cases(20_000); i++) {
      const [a, b] = twice(r, message);
      const o = outcome(() => oldBridge.parseCall(a));
      const l = outcome(() => liveBridge.parseCall(b));
      expect(show(l), at("parseCall", i)).toBe(show(o));
      const v = "ok" in o ? o.ok : null;
      floor.add(v === null ? "threw" : v.ok ? `ok:${v.call.method}` : `fail:${v.failure.error.code}`);
    }
    const want = [...METHODS.map((m) => `ok:${m}`), "fail:-32600", "fail:-32601", "fail:-32602", "fail:-32000"];
    expect(floor.missing(want, cases(20))).toEqual([]);
  });

  it("B24: local.load and local.update are gone and storage.set takes their place; nothing else differs", () => {
    const call = (method: string, params?: unknown): unknown => ({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params === undefined ? {} : { params }),
    });
    const code = (v: { ok: true } | { ok: false; failure: { error: { code: number } } }): number | "ok" =>
      v.ok ? "ok" : v.failure.error.code;
    for (const [method, params] of [
      ["local.load", undefined],
      ["local.update", { changes: [{ key: "k", value: 1 }] }],
    ] as const) {
      expect(code(oldBridge.parseCall(call(method, params))), method).toBe("ok");
      expect(code(liveBridge.parseCall(call(method, params))), method).toBe(RPC_ERROR.methodNotFound);
    }
    const set = call("storage.set", { area: "local", changes: { k: "v" } });
    expect(code(oldBridge.parseCall(set))).toBe(RPC_ERROR.methodNotFound);
    expect(code(liveBridge.parseCall(set))).toBe("ok");
  });

  it("isBridgeHello, isNavHash, isNavKey, isNavFile, isNavZoom and isNavPos answer alike", () => {
    const r = Rng.for("bridge-guards");
    for (let i = 0; i < cases(10_000); i++) {
      const hello = r.weighted<() => unknown>([
        [3, () => ({ kartka: "hello", v: 1 })],
        [2, () => ({ kartka: r.pick(["hello", "Hello"]), v: r.pick([1, 2, "1"]), ...(r.bool(0.3) ? { x: 1 } : {}) })],
        [1, () => anyValue(r, 1)],
      ])();
      expect(liveBridge.isBridgeHello(hello), at("isBridgeHello", i)).toBe(oldBridge.isBridgeHello(hello));
      const h: unknown = r.bool(0.9) ? navHash(r) : anyValue(r, 0);
      expect(liveNavGuards.isNavHash(h), at("isNavHash", i)).toBe(oldBridge.isNavHash(h));
      const k: unknown = r.bool(0.9) ? navKey(r) : anyValue(r, 0);
      expect(liveNavGuards.isNavKey(k), at("isNavKey", i)).toBe(oldBridge.isNavKey(k));
      const f: unknown = r.bool(0.9) ? navFile(r) : anyValue(r, 0);
      expect(liveNavGuards.isNavFile(f), at("isNavFile", i)).toBe(oldBridge.isNavFile(f));
      const z: unknown = r.bool(0.9) ? navZoom(r) : anyValue(r, 0);
      expect(liveNavGuards.isNavZoom(z), at("isNavZoom", i)).toBe(oldBridge.isNavZoom(z));
      const [pa, pb] = twice(r, (g) => params(g, "ui.pos"));
      expect(show(outcome(() => liveBridge.isNavPos(pb))), at("isNavPos", i)).toBe(
        show(outcome(() => oldBridge.isNavPos(pa))),
      );
      const code = r.pick([-32600, -32601, -32602, -32000]);
      const data = r.pick([undefined, "invalid", "too_large"] as const);
      const rid = r.pick([1, "a", null]);
      expect(show(liveJsonrpc.failure(rid, code, "m", data)), at("rpcFailure", i)).toBe(
        show(oldBridge.rpcFailure(rid, code, "m", data)),
      );
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// The push gate (9.12 "The gate") and the entry check

// A push and a switch never share a gate (each navigator has its own for its pushes, the deck and the viewer one for
// their switches), so the push half is checked here alone; the switch half is the frozen go rules' (rules.test.ts).
describe("PushGate", () => {
  it("decides alike on seeded sequences of time steps, taps and pushes", () => {
    const r = Rng.for("gate");
    const floor = new Floor();
    const steps = [
      0,
      1,
      NAV_GATE.mergeMs - 1,
      NAV_GATE.mergeMs,
      NAV_GATE.mergeMs + 1,
      NAV_GATE.burstMs - 1,
      NAV_GATE.burstMs,
      NAV_GATE.burstMs + 1,
      NAV_GATE.gapMs + 1,
      NAV_GATE.windowMs - 1,
      NAV_GATE.windowMs,
      NAV_GATE.windowMs + 1,
    ];
    for (let run = 0; run < cases(400); run++) {
      let now = r.pick([0, 0.5, 1_000_000, Number.MIN_VALUE]);
      let act: boolean | "throw" = true;
      const activation = (): boolean => {
        if (act === "throw") throw new Error("no userActivation");
        return act;
      };
      const a = new oldNav.PushGate(() => now, activation);
      const b = new liveNav.PushGate(() => now, activation);
      for (let s = 0; s < 60; s++) {
        now += r.weighted<() => number>([
          [6, () => r.pick(steps)],
          [2, () => r.range(0, 400)],
          [1, () => r.range(0, 40_000)],
        ])();
        act = r.weighted<boolean | "throw">([
          [5, true],
          [4, false],
          [1, "throw"],
        ]);
        const i = r.weighted<() => number>([
          [5, () => r.range(0, 5)],
          [2, () => r.range(NAV_ENTRIES_MAX - 3, NAV_ENTRIES_MAX + 1)],
        ])();
        const atLast = r.bool(0.4);
        const reuse = r.bool(0.3);
        const x = a.decide(i, atLast, reuse);
        expect(b.decide(i, atLast, reuse), at(`decide run ${run} step`, s)).toBe(x);
        floor.add(`decide:${x}`);
      }
    }
    expect(floor.missing(["decide:push", "decide:merge", "decide:refuse"], cases(200))).toEqual([]);
  });

  it("isNavEntry, isLinkHash, clampStep and newRun answer alike", () => {
    const r = Rng.for("entry");
    const floor = new Floor();
    const card = artifactId(r);
    /**
     * Item B4 (owner answer 8): an entry from before 9.13 (no `r`) is no entry; the run is always a key. The frozen
     * code took one as the run "", and so went on to its other fields (a bad position threw there). Every other
     * answer is the same.
     */
    const b4Entry = (e: unknown, o: { ok: unknown } | { threw: string }): { ok: unknown } | { threw: string } => {
      if ("ok" in o && o.ok === false) return o;
      try {
        const v = e as { kartka?: unknown; c?: unknown; r?: unknown };
        return typeof e === "object" && e !== null && v.kartka === NAV_VERSION && v.c === card && v.r === undefined
          ? { ok: false }
          : o;
      } catch {
        return o;
      }
    };
    for (let i = 0; i < cases(10_000); i++) {
      const [ea, eb] = twice(r, (g) => {
        const e: Record<string, unknown> = {
          kartka: g.bool(0.95) ? NAV_VERSION : 2,
          c: g.bool(0.9) ? card : artifactId(g),
          i: g.pick([0, 1, 49, 50, -1, 1.5, "0"]),
          h: navHash(g),
        };
        if (g.bool(0.3)) e["p"] = navFile(g);
        if (g.bool(0.5)) e["e"] = navKey(g);
        if (g.bool(0.3)) e["s"] = json(g, 2);
        if (g.bool(0.2)) e["d"] = g.pick([true, false]);
        if (g.bool(0.2)) e["z"] = navZoom(g);
        if (g.bool(0.3)) e["pos"] = params(g, "ui.pos");
        if (g.bool(0.4)) e["r"] = g.pick(["abcd1234", "ABCD1234", "abc", undefined]);
        if (g.bool(0.2)) e["f"] = g.pick(["abcd1234", "x"]);
        if (g.bool(0.2)) e["b"] = g.pick(["Title", "t".repeat(201), 3]);
        if (g.bool(0.05)) e["extra"] = 1;
        return g.bool(0.97) ? e : hostile(g);
      });
      const run = r.pick([undefined, "abcd1234", ""]);
      const o = outcome(() => oldNav.isNavEntry(ea, card as never, run));
      expect(show(outcome(() => liveNav.isNavEntry(eb, card as never, run))), at("isNavEntry", i)).toBe(
        show(b4Entry(ea, o)),
      );
      floor.add(show(o));
      if (show(o) !== show(b4Entry(ea, o))) floor.add("before 9.13");
      const h = r.bool() ? navHash(r) : `#${r.pick(["photo-3", "%D0%B6", "%E0%A4%A", "a.b_c", "a~b", "%2F"])}`;
      // Decision 128: the place rule (paths.ts placeHash) takes every fragment the old first-open rule took, as it
      // was spelt, and more (`~`, `=`, `/`, up to 255 characters): the second-link and `~` fixes.
      if (oldNav.isLinkHash(h)) expect(livePaths.placeHash(h), at("placeHash", i)).toBe(h);
      else if (livePaths.placeHash(h) !== "") floor.add("d128 more");
      const [cur, last, n] = [r.range(0, 60), r.range(0, 60), r.range(-60, 60)];
      expect(liveNav.clampStep(cur, last, n), at("clampStep", i)).toBe(oldNav.clampStep(cur, last, n));
      const bytes = Uint8Array.from({ length: 8 }, () => r.int(256));
      expect(
        liveNav.newRun(() => bytes),
        at("newRun", i),
      ).toBe(oldNav.newRun(() => bytes));
    }
    expect(floor.missing(['{"ok":true}', '{"ok":false}'], cases(500))).toEqual([]);
    expect(floor.missing(["before 9.13", "d128 more"], cases(50))).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// The address helpers (paths.ts)

/**
 * Item B3 (decision 124 Q4 b): an owner token in a path, bare or as a follow's root, is no card. The frozen code took
 * an old owner path as a card (`old: true`, with the held root's token or the path's); the live code gives null. Every
 * other answer is the same.
 */
const b3CardAt = <T extends { old?: true } | null>(o: T): T | null => (o?.old === true ? null : o);
const b3Location = <T extends { id: string; token: string } | null>(o: T): T | null =>
  o !== null && oldPaths.isOwnerRoot(o.token) ? null : o;
/**
 * U5: parseLocation reads the Address model's grammar, whose token alphabet (proto PATH_TOKEN_RE) is the
 * router's (core router.ts isShellPage). A link path with a token outside it (a 201st character, a percent sign) is
 * no card; the frozen code read one there, but no route serves the shell page at such a path, so no page ran it. An
 * owner address's token comes from the held root, not the path: it stays.
 */
const u5Link = <T extends { token: string | null } | null>(o: T): T | null =>
  o !== null && o.token !== null && !PATH_TOKEN_RE.test(o.token) ? null : o;
/**
 * Decision 128: the addresses grow forms that the frozen code has no answer for. A signed-in address `/<slug>-<id>`,
 * `/<id>`, with `/<place>` after either, is the card itself (proto cardPath); so a second segment that is not near a
 * token (proto tokenLike) is a place, and such a path is no link any more. A link path may have a place after its
 * token. On those paths the unit tests pin the live answer (paths.test.ts, deck-units.test.ts); on every other path
 * it is the frozen one, the sign-in entry `/open/<id>` of an old entry included.
 */
const d128New = (pathname: string): boolean => {
  const segs = pathname.split("/").slice(1);
  if (protoCardPath(segs) !== null) return true;
  const n = segs.length;
  return protoPagePath(segs) !== null && !(n === 2 || (n === 3 && ["", "data.json", "index.md"].includes(segs[2]!)));
};

describe("paths.ts", () => {
  it("parseLocation, cardAt, cardToken, addressOf, cardPath, ownerRoot, isOwnerRoot, tokenExpiry answer alike", () => {
    const r = Rng.for("paths");
    const floor = new Floor();
    for (let i = 0; i < cases(20_000); i++) {
      const id = artifactId(r);
      const pathname = cardPath(r, r.bool(0.9) ? id : mutate(r, id));
      const q = search(r, id);
      const root = r.weighted<() => { a: string; r: string } | null>([
        [2, () => null],
        [3, () => ({ a: r.bool() ? id : artifactId(r), r: tokenish(r) })],
      ])();
      const o = oldPaths.cardAt({ pathname, search: q }, root as never);
      const link = !pathname.startsWith("/") || protoOpenPath(pathname.split("/").slice(1)) === null;
      const fresh = d128New(pathname);
      if (fresh) floor.add("d128 new form");
      else {
        expect(show(livePaths.cardAt({ pathname, search: q }, root as never)), at(`cardAt ${pathname} ${q}`, i)).toBe(
          show(link ? u5Link(b3CardAt(o)) : b3CardAt(o)),
        );
        floor.add(o === null ? "null" : o.old === true ? "old" : o.token === null ? "reload" : "card");
        const loc = b3Location(oldPaths.parseLocation(pathname));
        expect(show(livePaths.parseLocation(pathname)), at("parseLocation", i)).toBe(show(u5Link(loc)));
        if (loc !== null && u5Link(loc) === null) floor.add("outside the alphabet");
      }
      const t = tokenish(r);
      const to = r.bool(0.8) ? artifactId(r) : r.pick([id, mutate(r, id)]);
      const cur = { id: id as never, token: t };
      const tok = oldPaths.cardToken(cur, to as never);
      expect(livePaths.cardToken(cur, to as never), at("cardToken", i)).toBe(tok);
      floor.add(tok === null ? "no token" : "token");
      // Decision 128: an owner root's address is the signed-in one, `/<id>` (`?via=<A>`), not the sign-in entry.
      const d128Open = (a: string | null): string | null => (a?.startsWith("/open/") === true ? a.slice(5) : a);
      const addr = oldPaths.addressOf(id as never, t);
      expect(livePaths.addressOf(id as never, t), at("addressOf", i)).toBe(d128Open(addr));
      floor.add(addr === null ? "no address" : addr.startsWith("/open/") ? "open address" : "link address");
      expect(livePaths.cardPath(cur, to as never), at("cardPath", i)).toBe(
        d128Open(oldPaths.cardPath(cur, to as never)),
      );
      expect(show(livePaths.ownerRoot(id as never, t)), at("ownerRoot", i)).toBe(
        show(oldPaths.ownerRoot(id as never, t)),
      );
      expect(livePaths.isOwnerRoot(t), at("isOwnerRoot", i)).toBe(oldPaths.isOwnerRoot(t));
      expect(livePaths.tokenExpiry(t), at("tokenExpiry", i)).toBe(oldPaths.tokenExpiry(t));
      const row = r.pick([undefined, "r1", "a-b_c"]);
      expect(livePaths.openPath(id as never, row), at("openPath", i)).toBe(oldPaths.openPath(id as never, row));
      expect(show(livePaths.socketProtocols(t)), at("socketProtocols", i)).toBe(show(oldPaths.socketProtocols(t)));
    }
    expect(
      floor.missing(
        [
          "null",
          "old",
          "reload",
          "card",
          "no token",
          "token",
          "no address",
          "open address",
          "link address",
          "d128 new form",
        ],
        cases(100),
      ),
    ).toEqual([]);
    expect(floor.missing(["outside the alphabet"], cases(20))).toEqual([]);
  });

  it("ownerToken reads the token request's answer alike", async () => {
    const r = Rng.for("ownerToken");
    const floor = new Floor();
    for (let i = 0; i < cases(2000); i++) {
      const id = artifactId(r);
      const via = r.bool(0.4) ? artifactId(r) : undefined;
      const tk = r.weighted<() => unknown>([
        [3, () => tokenish(r)],
        [2, () => `o${r.chars(BASE64URL, 8)}.1900000000.${r.chars(BASE64URL, 22)}`],
        [2, () => `${via ?? id}~o${r.chars(BASE64URL, 8)}.1900000000.${r.chars(BASE64URL, 22)}`],
        [1, () => anyValue(r, 1)],
      ])();
      const kind = r.weighted([
        [6, "ok"],
        [1, "throw"],
        [1, "401"],
        [1, "opaque"],
        [1, "badjson"],
      ] as const);
      const withToken = r.bool(0.9);
      const seenUrls: string[][] = [[], []];
      const fetchOf =
        (k: number) =>
        async (url: string, init: RequestInit): Promise<Response> => {
          seenUrls[k]!.push(`${url} ${show(init)}`);
          if (kind === "throw") throw new TypeError("network");
          const status = kind === "401" ? 401 : kind === "opaque" ? 0 : 200;
          return {
            status,
            type: kind === "opaque" ? "opaqueredirect" : "basic",
            json: async () => {
              if (kind === "badjson") throw new SyntaxError("json");
              return withToken ? { token: tk } : null;
            },
          } as unknown as Response;
        };
      const run = async (side: typeof livePaths, k: number) =>
        show(
          await side.ownerToken(
            fetchOf(k),
            via === undefined ? { id: id as never } : { id: id as never, via: via as never },
          ),
        );
      const o = await run(oldPaths as never, 0);
      const l = await run(livePaths, 1);
      // Decision 128: no session (Access's redirect, 401) is its own end, as the page then goes to sign in.
      const d128 = (kind === "401" || kind === "opaque") && o === '{"end":"session"}' ? '{"end":"signin"}' : o;
      expect(l, at("ownerToken", i)).toBe(d128);
      expect(seenUrls[1], at("ownerToken request", i)).toEqual(seenUrls[0]);
      floor.add(o.includes('"token"') ? "token" : o.includes('"end"') ? o : "other");
    }
    expect(floor.counts.get("token") ?? 0).toBeGreaterThan(cases(50));
  });
});
