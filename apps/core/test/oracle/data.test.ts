// Oracles of the data model (CODEMAP 8, the oracles): the proto guards, parseClientMessage, the query semantics and the
// write ops with `coalesce`, frozen (./frozen, vendor.ts) against live, on seeded hostile input. Hostile values are
// built twice from one seed, so each side gets its own instance (a getter or a proxy can hold state). A throw is an
// outcome like any other; every guard here promises never to throw, and both sides must agree on that too.

import * as liveGuards from "@kartka/proto/guards";
import * as liveJson from "@kartka/proto/json";
import * as livePaths from "@kartka/proto/paths";
import * as liveWs from "@kartka/proto/ws";
import * as liveQuery from "@kartka/proto/query";
import { describe, expect, it } from "vitest";
import { guardConsole } from "../support/console-guard.ts";
import * as oldGuards from "./frozen/packages/proto/src/guards.ts";
import * as oldQuery from "./frozen/packages/proto/src/query.ts";
import {
  anyValue,
  BASE_SEED,
  cases,
  clientFrame,
  collectionPath,
  docData,
  docPath,
  fieldPath,
  Floor,
  json,
  outcome,
  patchData,
  path,
  pathSegment,
  query,
  Rng,
  show,
  validOp,
  writeOp,
  writeOps,
} from "./gen.ts";

guardConsole();

const at = (name: string, i: number): string => `${name} case ${i} (seed ${BASE_SEED})`;

/** `f` on two fresh instances of one generated value: the old side, then the live side. */
function twice<T>(r: Rng, gen: (r: Rng) => T): [T, T] {
  const s = r.fork();
  return [gen(new Rng(s)), gen(new Rng(s))];
}

describe("the proto guards", () => {
  it("paths: pathSegments, isDocPath, isCollectionPath, isPathSegment, isFieldPath, isChildOf answer alike", () => {
    const r = Rng.for("paths");
    const floor = new Floor();
    for (let i = 0; i < cases(20_000); i++) {
      const p: unknown = r.bool(0.95) ? path(r) : anyValue(r, 1);
      expect(show(livePaths.pathSegments(p)), at("pathSegments", i)).toBe(show(oldGuards.pathSegments(p)));
      const doc = oldGuards.isDocPath(p);
      expect(livePaths.isDocPath(p), at("isDocPath", i)).toBe(doc);
      expect(livePaths.isCollectionPath(p), at("isCollectionPath", i)).toBe(oldGuards.isCollectionPath(p));
      floor.add(doc ? "doc" : oldGuards.isCollectionPath(p) ? "collection" : "neither");
      const seg = pathSegment(r);
      expect(livePaths.isPathSegment(seg), at("isPathSegment", i)).toBe(oldGuards.isPathSegment(seg));
      const f = fieldPath(r);
      expect(livePaths.isFieldPath(f), at("isFieldPath", i)).toBe(oldGuards.isFieldPath(f));
      floor.add(oldGuards.isFieldPath(f) ? "field" : "not field");
      const c = collectionPath(r);
      const d = r.bool() ? `${c}/${pathSegment(r)}` : docPath(r);
      expect(livePaths.isChildOf(d, c), at("isChildOf", i)).toBe(oldGuards.isChildOf(d, c));
      if (typeof p === "string" && (doc || oldGuards.isCollectionPath(p))) {
        expect(livePaths.docIdOf(p), at("docIdOf", i)).toBe(oldGuards.docIdOf(p));
        expect(livePaths.parentOf(p), at("parentOf", i)).toBe(oldGuards.parentOf(p));
      }
    }
    expect(floor.missing(["doc", "collection", "neither", "field", "not field"], cases(500))).toEqual([]);
  });

  it("values: isPlainObject, isDeleteSentinel, isJsonPrimitive, jsonByteLength answer alike, also on hostile clones", () => {
    const r = Rng.for("values");
    const floor = new Floor();
    for (let i = 0; i < cases(20_000); i++) {
      const [a, b] = twice(r, (g) => anyValue(g, 4));
      const max = r.pick([Infinity, 0, 1, 2, 10, 100, 1000]);
      const o = show([
        outcome(() => oldGuards.isPlainObject(a)),
        outcome(() => oldGuards.isDeleteSentinel(a)),
        outcome(() => oldGuards.isJsonPrimitive(a)),
        outcome(() => oldGuards.jsonByteLength(a, max)),
      ]);
      const l = show([
        outcome(() => liveJson.isPlainObject(b)),
        outcome(() => liveJson.isDeleteSentinel(b)),
        outcome(() => liveJson.isJsonPrimitive(b)),
        outcome(() => liveJson.jsonByteLength(b, max)),
      ]);
      expect(l, at("values", i)).toBe(o);
      const n = oldGuards.jsonByteLength(a, max);
      floor.add(n < 0 ? "outside" : n > max ? "over" : "measured");
    }
    expect(floor.missing(["outside", "over", "measured"], cases(500))).toEqual([]);
  });

  it("validateWriteOps answers alike", () => {
    const r = Rng.for("ops");
    const floor = new Floor();
    for (let i = 0; i < cases(5000); i++) {
      const [a, b] = twice(r, writeOps);
      const o = outcome(() => oldGuards.validateWriteOps(a));
      expect(show(outcome(() => liveGuards.validateWriteOps(b))), at("validateWriteOps", i)).toBe(show(o));
      floor.add(show(o));
    }
    expect(floor.missing(['{"ok":null}', '{"ok":"invalid"}', '{"ok":"too_large"}'], cases(200))).toEqual([]);
  });

  it("validateQuery answers alike", () => {
    const r = Rng.for("query-guard");
    const floor = new Floor();
    for (let i = 0; i < cases(10_000); i++) {
      const [a, b] = twice(r, (g) => query(g, g.bool(0.3)));
      const o = outcome(() => oldGuards.validateQuery(a));
      expect(show(outcome(() => liveGuards.validateQuery(b))), at("validateQuery", i)).toBe(show(o));
      floor.add(show(o));
    }
    expect(floor.missing(['{"ok":null}', '{"ok":"invalid"}'], cases(1000))).toEqual([]);
  });

  it("parseWriteId, isWriteId and isHttpUrl answer alike", () => {
    const r = Rng.for("ids");
    for (let i = 0; i < cases(10_000); i++) {
      const w: unknown = r.weighted<() => unknown>([
        [6, () => `${r.chars("abcAB-_", r.range(0, 8))}.${r.pick(["0", "1", "01", "99", "9007199254740993", ""])}`],
        [1, () => r.chars("ab.", r.range(0, 70))],
        [1, () => anyValue(r, 1)],
      ])();
      expect(show(liveWs.parseWriteId(w)), at("parseWriteId", i)).toBe(show(oldGuards.parseWriteId(w)));
      expect(liveWs.isWriteId(w), at("isWriteId", i)).toBe(oldGuards.isWriteId(w));
      const u: unknown = r.weighted<() => unknown>([
        [
          6,
          () =>
            `${r.pick(["https:", "http:", "javascript:", "data:", "HTTPS:", "ftp:", "", "blob:"])}//${r.pick(["a.test", "", "x", "[::1]"])}${r.pick(["/", "/p?q#h", ""])}`,
        ],
        [1, () => `https://a.test/${"x".repeat(r.pick([8100, 8200]))}`],
        [1, () => anyValue(r, 1)],
      ])();
      expect(liveGuards.isHttpUrl(u), at("isHttpUrl", i)).toBe(oldGuards.isHttpUrl(u));
    }
  });

  it("parseClientMessage answers alike on socket frames", () => {
    const r = Rng.for("frames");
    const floor = new Floor();
    for (let i = 0; i < cases(10_000); i++) {
      const [a, b] = twice(r, clientFrame);
      const o = outcome(() => oldGuards.parseClientMessage(a));
      expect(show(outcome(() => liveWs.parseClientMessage(b))), at("parseClientMessage", i)).toBe(show(o));
      const v = "ok" in o ? o.ok : null;
      floor.add(
        v === null
          ? "threw"
          : v.ok
            ? `ok:${v.msg.t}${"wid" in v.msg ? "+wid" : ""}`
            : `err:${v.error}${v.rid === undefined ? "" : "+rid"}`,
      );
    }
    expect(
      floor.missing(
        [
          "ok:hello",
          "ok:ct_req",
          "ok:write",
          "ok:write+wid",
          "ok:sub",
          "err:invalid",
          "err:invalid+rid",
          "err:too_large+rid",
        ],
        cases(100),
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Query semantics and write ops (valid input only: these functions assume validated queries and ops)

describe("query semantics", () => {
  it("fieldValue, compareStrings, compareValues and matchesClause answer alike", () => {
    const r = Rng.for("compare");
    for (let i = 0; i < cases(20_000); i++) {
      const d = docData(r);
      const f = r.pick(["title", "done", "n", "at", "tags", "meta", "meta.k", "meta.n", "x", "title.x"]);
      expect(show(liveQuery.fieldValue(d as never, f)), at("fieldValue", i)).toBe(
        show(oldQuery.fieldValue(d as never, f)),
      );
      const s1 = r.chars("aäB\u{1F600}\uFFFF\uD7FF\uE000", r.range(0, 4));
      const s2 = r.chars("aäB\u{1F600}\uFFFF\uD7FF\uE000", r.range(0, 4));
      expect(Math.sign(liveQuery.compareStrings(s1, s2)), at("compareStrings", i)).toBe(
        Math.sign(oldQuery.compareStrings(s1, s2)),
      );
      const v1 = json(r, 2);
      const v2 = json(r, 2);
      expect(Math.sign(liveQuery.compareValues(v1 as never, v2 as never)), at("compareValues", i)).toBe(
        Math.sign(oldQuery.compareValues(v1 as never, v2 as never)),
      );
    }
  });

  it("runQuery answers alike: the same rows in the same order", () => {
    const r = Rng.for("runQuery");
    const floor = new Floor();
    for (let i = 0; i < cases(5000); i++) {
      const rows = Array.from({ length: r.range(0, 8) }, (_, k) => ({
        path: `tasks/${r.pick(["a", "b", "c", "A", "é", "\u{1F600}"])}${k}`,
        data: docData(r),
      }));
      const q = query(r, true);
      if (oldGuards.validateQuery(q) !== null) continue;
      const o = oldQuery.runQuery(rows as never, q as never).map((x) => x.path);
      expect(show(liveQuery.runQuery(rows as never, q as never).map((x) => x.path)), at("runQuery", i)).toBe(show(o));
      floor.add(o.length === 0 ? "empty" : o.length === rows.length ? "all" : "some");
    }
    expect(floor.missing(["empty", "all", "some"], cases(200))).toEqual([]);
  });

  it("mergePatch, applyOp, mergePatches and coalesce answer alike", () => {
    const r = Rng.for("ops-apply");
    const floor = new Floor();
    for (let i = 0; i < cases(10_000); i++) {
      const base = r.bool(0.85) ? docData(r) : null;
      const p1 = r.bool(0.9) ? validOp(r) : (writeOp(r) as Record<string, unknown>);
      const p2 = r.bool(0.9) ? validOp(r) : (writeOp(r) as Record<string, unknown>);
      if (oldGuards.validateWriteOps([p1, p2]) !== null) continue;
      const a = patchData(r);
      const b = patchData(r);
      expect(show(liveQuery.mergePatch((base ?? {}) as never, a as never)), at("mergePatch", i)).toBe(
        show(oldQuery.mergePatch((base ?? {}) as never, a as never)),
      );
      expect(show(liveQuery.mergePatches(a as never, b as never)), at("mergePatches", i)).toBe(
        show(oldQuery.mergePatches(a as never, b as never)),
      );
      expect(show(liveQuery.applyOp(base as never, p1 as never)), at("applyOp", i)).toBe(
        show(oldQuery.applyOp(base as never, p1 as never)),
      );
      const c = oldQuery.coalesce(p1 as never, p2 as never);
      expect(show(liveQuery.coalesce(p1 as never, p2 as never)), at("coalesce", i)).toBe(show(c));
      floor.add(c === null ? "apart" : `joined:${c.op}`);
    }
    expect(floor.missing(["apart", "joined:set", "joined:update"], cases(500))).toEqual([]);
  });

  it("coalesce refuses a join over DOC_MAX_BYTES on both sides", () => {
    const r = Rng.for("coalesce-size");
    for (let i = 0; i < cases(50); i++) {
      const big = (n: number) => "z".repeat(n);
      const n1 = r.range(100_000, 200_000);
      const n2 = r.range(60_000, 200_000);
      const p1 = { op: r.pick(["set", "update"]), path: "tasks/t1", data: { a: big(n1) } };
      const p2 = { op: "update", path: "tasks/t1", data: { b: big(n2) } };
      expect(show(liveQuery.coalesce(p1 as never, p2 as never)), at("coalesce size", i)).toBe(
        show(oldQuery.coalesce(p1 as never, p2 as never)),
      );
    }
  });
});
