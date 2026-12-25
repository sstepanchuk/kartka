// FROZEN: packages/proto/src/guards.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Pure validators. Inputs may be hostile: JSON from a socket, or structured clones from an untrusted page
// (cycles, shared references, Map/Date, BigInt, NaN, undefined, sparse arrays, throwing getters). Every
// exported function is total: it never throws and never recurses deeper than JSON_MAX_DEPTH.

import { matches } from "./ids.ts";
import {
  DOC_MAX_BYTES,
  IN_VALUES_MAX,
  JSON_MAX_DEPTH,
  OPS_PER_WRITE_MAX,
  PATH_MAX_LENGTH,
  PATH_MAX_SEGMENTS,
  PATH_SEGMENT_RE,
  QUERY_LIMIT_MAX,
  WHERE_MAX,
  WHERE_OPS,
  type CollectionPath,
  type DeleteSentinel,
  type DocPath,
  type ErrorCode,
  type FieldPath,
  type JsonPrimitive,
  type WriteOp,
} from "./data.ts";
import { WRITE_ID_MAX, WRITE_ID_RE, type ClientMessage, type WriteMark } from "./ws.ts";

// ---------------------------------------------------------------------------------------------------------
// Paths

export const isPathSegment = /* @__PURE__ */ matches(PATH_SEGMENT_RE);

/** Segments of a valid document or collection path, or `null`. */
export function pathSegments(path: unknown): string[] | null {
  if (typeof path !== "string" || path.length === 0 || path.length > PATH_MAX_LENGTH) return null;
  const parts = path.split("/");
  if (parts.length > PATH_MAX_SEGMENTS) return null;
  for (const p of parts) if (!PATH_SEGMENT_RE.test(p)) return null;
  return parts;
}

/** Even number of valid segments, 2 to PATH_MAX_SEGMENTS. */
export function isDocPath(v: unknown): v is DocPath {
  const s = pathSegments(v);
  return s !== null && s.length % 2 === 0;
}

/** Odd number of valid segments, 1 to PATH_MAX_SEGMENTS - 1. */
export function isCollectionPath(v: unknown): v is CollectionPath {
  const s = pathSegments(v);
  return s !== null && s.length % 2 === 1;
}

/** Last segment of a path. Assumes a valid path. */
export function docIdOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The collection a document belongs to (or the document a subcollection belongs to). Assumes validity. */
export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/**
 * Whether `docPath` is a direct child of `collectionPath`. A primary-key range scan on `collection/`
 * also returns documents of nested subcollections; this filters them out.
 */
export function isChildOf(docPath: string, collectionPath: string): boolean {
  const start = collectionPath.length + 1;
  return (
    docPath.length > start &&
    docPath.startsWith(collectionPath) &&
    docPath.charCodeAt(collectionPath.length) === 0x2f &&
    docPath.indexOf("/", start) === -1
  );
}

/** Dot-separated keys, each matching PATH_SEGMENT_RE and not `__proto__`, at most JSON_MAX_DEPTH keys. */
export function isFieldPath(v: unknown): v is FieldPath {
  if (typeof v !== "string" || v.length === 0 || v.length > JSON_MAX_DEPTH * 129) return false;
  const keys = v.split(".");
  if (keys.length > JSON_MAX_DEPTH) return false;
  for (const k of keys) if (k === "__proto__" || !PATH_SEGMENT_RE.test(k)) return false;
  return true;
}

// ---------------------------------------------------------------------------------------------------------
// JSON

/** An object created by `{}`, `JSON.parse` or structured clone of one: not an array, Map, Date, class, etc. */
export function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  try {
    if (Array.isArray(v)) return false; // throws on a revoked proxy
    const proto: unknown = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Exactly `{ "__delete__": true }`. */
export function isDeleteSentinel(v: unknown): v is DeleteSentinel {
  try {
    if (!isPlainObject(v)) return false;
    const keys = Object.keys(v);
    return keys.length === 1 && keys[0] === "__delete__" && v["__delete__"] === true;
  } catch {
    return false;
  }
}

export function isJsonPrimitive(v: unknown): v is JsonPrimitive {
  return (
    v === null ||
    typeof v === "string" ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

/** UTF-8 bytes of `s` as JSON.stringify writes it, quotes included (ES2019 well-formed escaping). */
function jsonStringBytes(s: string): number {
  let n = 2;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x22 || c === 0x5c) n += 2;
    else if (c < 0x20) n += c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d ? 2 : 6;
    else if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xdc00 && d <= 0xdfff) {
        n += 4;
        i++;
      } else n += 6; // lone high surrogate: \udXXX
    } else if (c >= 0xdc00 && c <= 0xdfff) n += 6; // lone low surrogate
    else n += 3;
  }
  return n;
}

// What a walk enforces beyond the JSON model: nothing (measuring), `set` bodies, or `update` patches.
const RULES_ANY = 0;
const RULES_SET = 1;
const RULES_UPDATE = 2;
type Rules = typeof RULES_ANY | typeof RULES_SET | typeof RULES_UPDATE;

type Walk = {
  bytes: number;
  max: number;
  rules: Rules;
  bad: boolean;
};

function fail(w: Walk): false {
  w.bad = true;
  return false;
}

// Adds v's JSON size to w.bytes. Returns false to stop: either w.bad is set, or w.bytes passed w.max (the
// budget also bounds work on structured clones whose shared references expand exponentially).
// `field`: v is the value of an object property, the only place where an update may hold the sentinel.
function visit(w: Walk, v: unknown, depth: number, field: boolean): boolean {
  switch (typeof v) {
    case "string":
      w.bytes += jsonStringBytes(v);
      return w.bytes <= w.max;
    case "number":
      if (!Number.isFinite(v)) return fail(w);
      w.bytes += String(v).length;
      return w.bytes <= w.max;
    case "boolean":
      w.bytes += v ? 4 : 5;
      return w.bytes <= w.max;
    case "object":
      break;
    default:
      return fail(w); // undefined, bigint, function, symbol
  }
  if (v === null) {
    w.bytes += 4;
    return w.bytes <= w.max;
  }
  if (depth >= JSON_MAX_DEPTH) return fail(w);

  if (Array.isArray(v)) {
    // Arrays are replaced whole, so a sentinel anywhere below one is meaningless.
    const saved = w.rules;
    if (saved === RULES_UPDATE) w.rules = RULES_SET;
    w.bytes += v.length === 0 ? 2 : v.length + 1; // brackets and commas
    let ok = w.bytes <= w.max;
    for (let i = 0; ok && i < v.length; i++) ok = visit(w, v[i], depth + 1, false); // holes are undefined
    w.rules = saved;
    return ok;
  }

  if (!isPlainObject(v)) return fail(w);
  const keys = Object.keys(v);
  if (w.rules !== RULES_ANY) {
    for (const k of keys) {
      if (k === "__proto__") return fail(w);
      if (k === "__delete__") {
        const sentinel = w.rules === RULES_UPDATE && field && keys.length === 1 && v[k] === true;
        if (!sentinel) return fail(w);
      }
    }
  }
  w.bytes += keys.length === 0 ? 2 : keys.length + 1; // braces and commas
  if (w.bytes > w.max) return false;
  for (const k of keys) {
    w.bytes += jsonStringBytes(k) + 1; // key and colon
    if (w.bytes > w.max) return false;
    if (!visit(w, v[k], depth + 1, true)) return false;
  }
  return true;
}

function walk(value: unknown, max: number, rules: Rules, field: boolean): Walk {
  const w: Walk = { bytes: 0, max, rules, bad: false };
  try {
    visit(w, value, 0, field);
  } catch {
    w.bad = true; // a throwing getter or a revoked proxy
  }
  return w;
}

/**
 * UTF-8 byte length of `JSON.stringify(value)`, for a value inside the JSON model: plain objects, arrays,
 * strings, finite numbers, booleans, null, at most JSON_MAX_DEPTH containers deep. Returns -1 for anything
 * else (undefined, NaN, BigInt, Map, Date, cycles, holes). Once the count passes `max` it stops and returns
 * a number greater than `max`; pass a `max` for untrusted structured clones.
 */
export function jsonByteLength(value: unknown, max: number = Infinity): number {
  const w = walk(value, max, RULES_ANY, false);
  return w.bad ? -1 : w.bytes;
}

// ---------------------------------------------------------------------------------------------------------
// Writes

const SET_KEYS: ReadonlySet<string> = new Set(["op", "path", "data", "ifVersion"]);
const DELETE_KEYS: ReadonlySet<string> = new Set(["op", "path", "ifVersion"]);

function isNonNegativeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function checkOp(op: unknown): ErrorCode | null {
  if (!isPlainObject(op)) return "invalid";
  const kind = op["op"];
  if (kind !== "set" && kind !== "update" && kind !== "delete") return "invalid";
  const allowed = kind === "delete" ? DELETE_KEYS : SET_KEYS;
  for (const k of Object.keys(op)) if (!allowed.has(k)) return "invalid";
  if (!isDocPath(op["path"])) return "invalid";
  const ifVersion = op["ifVersion"];
  if (ifVersion !== undefined && !isNonNegativeInt(ifVersion)) return "invalid";
  if (kind === "delete") return null;

  const data = op["data"];
  if (!isPlainObject(data)) return "invalid";
  const w = walk(data, DOC_MAX_BYTES, kind === "set" ? RULES_SET : RULES_UPDATE, false);
  if (w.bad) return "invalid";
  if (w.bytes > DOC_MAX_BYTES) return "too_large";
  return null;
}

/**
 * Checks a `write` payload: 1 to OPS_PER_WRITE_MAX ops; each a set/update/delete with a valid document path,
 * an optional non-negative integer `ifVersion`, no unknown keys; `data` a plain JSON object of at most
 * DOC_MAX_BYTES and JSON_MAX_DEPTH levels, without `__proto__` keys. The `{ "__delete__": true }` sentinel
 * is allowed only as an object field value in `update`, outside arrays.
 * Returns `null` when valid, `too_large` for too many ops or a body over the cap, else `invalid`.
 * For `update` this checks the patch only; the DO checks the merged document's size.
 */
export function validateWriteOps(ops: unknown): ErrorCode | null {
  try {
    if (!Array.isArray(ops) || ops.length === 0) return "invalid";
    if (ops.length > OPS_PER_WRITE_MAX) return "too_large";
    for (let i = 0; i < ops.length; i++) {
      const e = checkOp(ops[i]);
      if (e !== null) return e;
    }
    return null;
  } catch {
    return "invalid";
  }
}

// ---------------------------------------------------------------------------------------------------------
// Queries

const QUERY_KEYS: ReadonlySet<string> = new Set(["collection", "where", "orderBy", "limit"]);
const CLAUSE_KEYS: ReadonlySet<string> = new Set(["field", "op", "value"]);
const ORDER_KEYS: ReadonlySet<string> = new Set(["field", "dir"]);
const WHERE_OP_SET: ReadonlySet<unknown> = new Set(WHERE_OPS);

function hasOnlyKeys(o: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  for (const k of Object.keys(o)) if (!allowed.has(k)) return false;
  return true;
}

function checkClause(c: unknown): boolean {
  if (!isPlainObject(c) || !hasOnlyKeys(c, CLAUSE_KEYS)) return false;
  if (!isFieldPath(c["field"]) || !WHERE_OP_SET.has(c["op"])) return false;
  const value = c["value"];
  if (c["op"] !== "in") return isJsonPrimitive(value);
  if (!Array.isArray(value) || value.length === 0 || value.length > IN_VALUES_MAX) return false;
  for (let i = 0; i < value.length; i++) if (!isJsonPrimitive(value[i])) return false;
  return true;
}

/**
 * Checks a `Query`: a collection path; at most WHERE_MAX clauses with a field path, a known operator and a
 * JSON primitive value (`in`: 1 to IN_VALUES_MAX primitives); `orderBy` with `dir` "asc" or "desc"; integer
 * `limit` 1 to QUERY_LIMIT_MAX; no unknown keys. Returns `null` when valid, else `invalid`.
 */
export function validateQuery(q: unknown): ErrorCode | null {
  try {
    if (!isPlainObject(q) || !hasOnlyKeys(q, QUERY_KEYS)) return "invalid";
    if (!isCollectionPath(q["collection"])) return "invalid";
    const where = q["where"];
    if (where !== undefined) {
      if (!Array.isArray(where) || where.length > WHERE_MAX) return "invalid";
      for (let i = 0; i < where.length; i++) if (!checkClause(where[i])) return "invalid";
    }
    const orderBy = q["orderBy"];
    if (orderBy !== undefined) {
      if (!isPlainObject(orderBy) || !hasOnlyKeys(orderBy, ORDER_KEYS)) return "invalid";
      if (!isFieldPath(orderBy["field"])) return "invalid";
      if (orderBy["dir"] !== "asc" && orderBy["dir"] !== "desc") return "invalid";
    }
    const limit = q["limit"];
    if (limit !== undefined && !(isNonNegativeInt(limit) && limit >= 1 && limit <= QUERY_LIMIT_MAX)) return "invalid";
    return null;
  } catch {
    return "invalid";
  }
}

// ---------------------------------------------------------------------------------------------------------
// WebSocket client messages

/**
 * `ok: false` with `rid`: answer with `ack` (for `write`) or `docs` (for `sub`) carrying `error`.
 * `ok: false` without `rid`: close the socket with `WS_CLOSE.invalid`.
 */
export type ParsedClientMessage =
  | { ok: true; msg: ClientMessage }
  | { ok: false; error: ErrorCode; rid?: number };

const HELLO_KEYS: ReadonlySet<string> = new Set(["t", "since"]);
const CT_REQ_KEYS: ReadonlySet<string> = new Set(["t"]);
const WRITE_KEYS: ReadonlySet<string> = new Set(["t", "rid", "ops", "wid"]);

/** A client write id (`write.wid`, proto ws.ts) as its two parts, or `null` when it is not one. */
export function parseWriteId(v: unknown): WriteMark | null {
  if (typeof v !== "string" || v.length > WRITE_ID_MAX) return null;
  const m = WRITE_ID_RE.exec(v);
  if (m === null) return null;
  const n = Number(m[2]);
  return Number.isSafeInteger(n) ? { client: m[1]!, n } : null;
}

export function isWriteId(v: unknown): v is string {
  return parseWriteId(v) !== null;
}
const SUB_KEYS: ReadonlySet<string> = new Set(["t", "rid", "collection"]);

/** Parses and validates one text frame from a client. Binary frames (non-strings) are invalid. */
export function parseClientMessage(raw: unknown): ParsedClientMessage {
  const invalid = { ok: false, error: "invalid" } as const;
  if (typeof raw !== "string") return invalid;
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return invalid;
  }
  if (!isPlainObject(m)) return invalid;

  switch (m["t"]) {
    case "hello": {
      if (!hasOnlyKeys(m, HELLO_KEYS)) return invalid;
      const since = m["since"];
      if (since === undefined) return { ok: true, msg: { t: "hello" } };
      if (!isNonNegativeInt(since)) return invalid;
      return { ok: true, msg: { t: "hello", since } };
    }
    case "ct_req":
      return hasOnlyKeys(m, CT_REQ_KEYS) ? { ok: true, msg: { t: "ct_req" } } : invalid;
    case "write": {
      const rid = m["rid"];
      if (!isNonNegativeInt(rid)) return invalid;
      if (!hasOnlyKeys(m, WRITE_KEYS)) return { ok: false, error: "invalid", rid };
      const wid = m["wid"];
      if (wid !== undefined && !isWriteId(wid)) return { ok: false, error: "invalid", rid };
      const ops = m["ops"];
      const error = validateWriteOps(ops);
      if (error !== null) return { ok: false, error, rid };
      return { ok: true, msg: wid === undefined ? { t: "write", rid, ops: ops as WriteOp[] } : { t: "write", rid, ops: ops as WriteOp[], wid } };
    }
    case "sub": {
      const rid = m["rid"];
      if (!isNonNegativeInt(rid)) return invalid;
      const collection = m["collection"];
      if (!hasOnlyKeys(m, SUB_KEYS) || !isCollectionPath(collection)) return { ok: false, error: "invalid", rid };
      return { ok: true, msg: { t: "sub", rid, collection } };
    }
    default:
      return invalid;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Links

/** An absolute http(s) URL, the only kind `link.open` may open. */
export function isHttpUrl(v: unknown): v is string {
  if (typeof v !== "string" || v.length > 8192) return false;
  try {
    const protocol = new URL(v).protocol;
    return protocol === "https:" || protocol === "http:";
  } catch {
    return false;
  }
}
