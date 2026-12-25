// FROZEN: packages/proto/src/query.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Document semantics of the Artifact DO's store (apps/core/src/do/store.ts) for clients that hold documents: query
// evaluation and write ops. The shell runs both over its cache (reads, subscriptions, the optimistic outbox overlay,
// the confirmed state after an `ack`, which carries only versions) and uses `coalesce` to merge a page's writes
// before they leave. The store merges `update` with this same mergePatch, so the merge rules exist once; it runs queries
// in SQL, which apps/core/test/query-parity.test.ts checks against runQuery, and apps/shell/test/worker/e2e.test.ts
// checks applyOp and coalesce against the real store.
//
// Queries:
// - `==`, `!=`, `in`: type-strict (integers and reals are one number type); a missing field never matches, and
//   `!=` means present and different. `array-contains` compares array elements the same way.
// - `<`, `<=`, `>`, `>=`: only within one JSON type (false < true); null matches `<=`/`>=` null, never `<`/`>`.
// - Strings compare by Unicode code point (SQLite BINARY over UTF-8), not by UTF-16 unit.
// - orderBy: missing fields last in both directions, then type rank null < boolean < number < string < array <
//   object, then value (arrays and objects by JSON text); ties by path.
//
// Ops (on validated ops only: validateWriteOps rejects `undefined` and `__proto__`, and the store checks both again):
// - `set` replaces; `update` needs the document and merges: nested plain objects merge key by key (onto an absent or
//   non-object value they merge into `{}`), arrays and other values replace, the sentinel removes; `delete` removes.

import {
  DOC_MAX_BYTES,
  type JsonObject,
  type JsonPrimitive,
  type JsonValue,
  type PatchObject,
  type PatchValue,
  type Query,
  type WhereClause,
  type WriteOp,
} from "./data.ts";
import { isDeleteSentinel, isPlainObject, jsonByteLength } from "./guards.ts";

/** The value at a dot path through object keys (never array indexes); `undefined` when missing. */
export function fieldValue(data: JsonObject, field: string): JsonValue | undefined {
  let cur: JsonValue | undefined = data;
  for (const key of field.split(".")) {
    if (!isPlainObject(cur) || !Object.hasOwn(cur, key)) return undefined;
    cur = (cur as JsonObject)[key];
  }
  return cur;
}

function typeRank(v: JsonValue): number {
  if (v === null) return 0;
  switch (typeof v) {
    case "boolean":
      return 1;
    case "number":
      return 2;
    case "string":
      return 3;
    default:
      return Array.isArray(v) ? 4 : 5;
  }
}

/** Code point order: UTF-16 units are remapped at the first difference when both are in the surrogate range or above. */
export function compareStrings(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i);
    let y = b.charCodeAt(i);
    if (x === y) continue;
    if (x >= 0xd800 && y >= 0xd800) {
      x = x >= 0xe000 ? x - 0x800 : x + 0x2000;
      y = y >= 0xe000 ? y - 0x800 : y + 0x2000;
    }
    return x - y;
  }
  return a.length - b.length;
}

/** Total order used by orderBy: type rank, then value. */
export function compareValues(a: JsonValue, b: JsonValue): number {
  const r = typeRank(a) - typeRank(b);
  if (r !== 0) return r;
  if (typeof a === "number" || typeof a === "boolean") return Number(a) - Number(b);
  if (a === null) return 0;
  const sa = typeof a === "string" ? a : JSON.stringify(a);
  const sb = typeof b === "string" ? b : JSON.stringify(b);
  return compareStrings(sa, sb);
}

function same(v: JsonValue | undefined, x: JsonPrimitive): boolean {
  return v !== undefined && typeRank(v) === typeRank(x) && v === x;
}

/** One where clause against a document's data. */
export function matchesClause(data: JsonObject, clause: WhereClause): boolean {
  const v = fieldValue(data, clause.field);
  if (v === undefined) return false;
  switch (clause.op) {
    case "==":
      return same(v, clause.value);
    case "!=":
      return !same(v, clause.value);
    case "in":
      return clause.value.some((x) => same(v, x));
    case "array-contains":
      return Array.isArray(v) && v.some((x) => same(x, clause.value));
    default: {
      if (typeRank(v) !== typeRank(clause.value)) return false;
      const c = compareValues(v, clause.value);
      if (clause.op === "<") return c < 0;
      if (clause.op === "<=") return c <= 0;
      if (clause.op === ">") return c > 0;
      return c >= 0;
    }
  }
}

export type QueryRow = { path: string; data: JsonObject };

/** Filters, orders and limits rows that are already the collection's live direct children. */
export function runQuery<R extends QueryRow>(rows: Iterable<R>, query: Query): R[] {
  const where = query.where ?? [];
  const out: R[] = [];
  for (const row of rows) if (where.every((c) => matchesClause(row.data, c))) out.push(row);
  const ob = query.orderBy;
  const sign = ob?.dir === "desc" ? -1 : 1;
  out.sort((a, b) => {
    if (ob !== undefined) {
      const x = fieldValue(a.data, ob.field);
      const y = fieldValue(b.data, ob.field);
      if (x === undefined || y === undefined) {
        if (x !== y) return x === undefined ? 1 : -1;
      } else {
        const d = compareValues(x, y);
        if (d !== 0) return sign * d;
      }
    }
    return compareStrings(a.path, b.path);
  });
  return query.limit === undefined ? out : out.slice(0, query.limit);
}

// ---------------------------------------------------------------------------------------------------------
// Write ops

/** `update` merge, for the store and the shell alike. Never mutates `base`. */
export function mergePatch(base: JsonObject, patch: PatchObject): JsonObject {
  const out: JsonObject = { ...base };
  for (const key of Object.keys(patch)) {
    const value: PatchValue | undefined = patch[key];
    if (value === undefined) continue;
    if (isDeleteSentinel(value)) {
      delete out[key];
    } else if (isPlainObject(value)) {
      const current = out[key];
      out[key] = mergePatch(isPlainObject(current) ? (current as JsonObject) : {}, value as PatchObject);
    } else {
      out[key] = value as JsonValue;
    }
  }
  return out;
}

/**
 * One op on a document's data (`null`: absent or deleted). Returns the new data, `null` after a delete, or
 * `not_found` for an `update` of an absent document (the store refuses that write).
 */
export function applyOp(current: JsonObject | null, op: WriteOp): JsonObject | null | "not_found" {
  switch (op.op) {
    case "set":
      return op.data;
    case "update":
      return current === null ? "not_found" : mergePatch(current, op.data);
    case "delete":
      return null;
  }
}

/**
 * One patch equal to applying `a` then `b`, or null when no single `update` means the same. That happens when `b`
 * merges an object into a field that `a` deleted or replaced with a non-object: in sequence it merges into `{}`, in
 * one patch it would merge into the stored value.
 */
export function mergePatches(a: PatchObject, b: PatchObject): PatchObject | null {
  const out: PatchObject = { ...a };
  for (const key of Object.keys(b)) {
    const bv = b[key];
    const av = out[key];
    if (bv === undefined) continue;
    if (isPlainObject(bv) && !isDeleteSentinel(bv) && av !== undefined) {
      if (!isPlainObject(av) || isDeleteSentinel(av)) return null;
      const merged = mergePatches(av as PatchObject, bv as PatchObject);
      if (merged === null) return null;
      out[key] = merged;
    } else {
      out[key] = bv;
    }
  }
  return out;
}

/**
 * The single op equal to `prev` then `next` on one document, with the same outcome and the same failure, or null.
 * Only set+set, set+update and update+update qualify, never with `ifVersion`, and never when the joined op would be
 * over DOC_MAX_BYTES while its parts are not. Two updates whose merged document passes DOC_MAX_BYTES fail together
 * as one, where apart the first would have applied; the base is not known here.
 */
export function coalesce(prev: WriteOp, next: WriteOp): WriteOp | null {
  if (prev.ifVersion !== undefined || next.ifVersion !== undefined || prev.path !== next.path) return null;
  if (prev.op === "delete" || next.op === "delete") return null;
  let joined: WriteOp;
  if (next.op === "set") {
    if (prev.op !== "set") return null;
    joined = next;
  } else if (prev.op === "set") {
    joined = { op: "set", path: next.path, data: mergePatch(prev.data, next.data) };
  } else {
    const data = mergePatches(prev.data, next.data);
    if (data === null) return null;
    joined = { op: "update", path: next.path, data };
  }
  return jsonByteLength(joined.data, DOC_MAX_BYTES) > DOC_MAX_BYTES ? null : joined;
}
