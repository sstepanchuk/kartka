// Pure validators. Inputs may be hostile: JSON from a socket, or structured clones from an untrusted page
// (cycles, shared references, Map/Date, BigInt, NaN, undefined, sparse arrays, throwing getters). Every
// exported function is total: it never throws and never recurses deeper than JSON_MAX_DEPTH.

import {
  DOC_MAX_BYTES,
  IN_VALUES_MAX,
  OPS_PER_WRITE_MAX,
  QUERY_LIMIT_MAX,
  WHERE_MAX,
  WHERE_OPS,
  type ErrorCode,
} from "./data.ts";
import { ASSET_PATH_MAX, ASSET_PATH_RE } from "./files.ts";
import { matches } from "./ids.ts";
import { isJsonPrimitive, isPlainObject, RULES_SET, RULES_UPDATE, walk } from "./json.ts";
import { NAV_HASH_RE, NAV_KEY_RE, NAV_ZOOM_RE } from "./nav.ts";
import { isCollectionPath, isDocPath, isFieldPath } from "./paths.ts";

// ---------------------------------------------------------------------------------------------------------
// Writes

const SET_KEYS: ReadonlySet<string> = new Set(["op", "path", "data", "ifVersion"]);
const DELETE_KEYS: ReadonlySet<string> = new Set(["op", "path", "ifVersion"]);

export function isNonNegativeInt(v: unknown): v is number {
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

export function hasOnlyKeys(o: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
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

// ---------------------------------------------------------------------------------------------------------
// Navigation (9.12): the grammars of nav.ts as the shell and rt both check them. Here and not in nav.ts, which
// imports nothing: esbuild inlines its numbers into every bundle only while it has no imports.

/** A fragment as the shell keeps it (9.12): "" or NAV_HASH_RE. */
export function isNavHash(v: unknown): v is string {
  return v === "" || (typeof v === "string" && NAV_HASH_RE.test(v));
}

export const isNavKey = /* @__PURE__ */ matches(NAV_KEY_RE);

/**
 * Another HTML file of the card (`NavPushParams.p`): an agent file's path (files.ts ASSET_PATH_RE, at most
 * ASSET_PATH_MAX characters) that ends in `.html` or `.htm`, so a link opens in the card exactly when the file can
 * exist. A segment such as ".html" passes, as it does there.
 */
export function isNavFile(v: unknown): v is string {
  return typeof v === "string" && v.length <= ASSET_PATH_MAX && /\.html?$/.test(v) && ASSET_PATH_RE.test(v);
}

export const isNavZoom = /* @__PURE__ */ matches(NAV_ZOOM_RE);
