// FROZEN: packages/proto/src/data.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Document model (ARCHITECTURE 5.1, research C section 6). Validators live in guards.ts.

// ---------------------------------------------------------------------------------------------------------
// JSON

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | JsonObject;
export type JsonObject = { [key: string]: JsonValue };

/**
 * Field-deletion sentinel for `update`. Valid only as the value of an object field in an `update` patch,
 * never at the top level, inside an array, or in `set`. `null` is an ordinary stored value.
 */
export type DeleteSentinel = { readonly __delete__: true };

export const DELETE_FIELD: DeleteSentinel = /* @__PURE__ */ Object.freeze({ __delete__: true });

/** A value inside an `update` patch: nested objects merge, everything else (arrays included) replaces. */
export type PatchValue = JsonPrimitive | JsonValue[] | PatchObject | DeleteSentinel;
export type PatchObject = { [key: string]: PatchValue };

// ---------------------------------------------------------------------------------------------------------
// Paths

/**
 * A document path: an even number of segments, 2 to `PATH_MAX_SEGMENTS`, e.g. `tasks/t1`,
 * `boards/b1/columns/c2`. Each segment matches `PATH_SEGMENT_RE`. Plain string on the wire; check with
 * `isDocPath`.
 */
export type DocPath = string;

/** A collection path: an odd number of segments, 1 to `PATH_MAX_SEGMENTS - 1`, e.g. `tasks`. */
export type CollectionPath = string;

/**
 * A field path for `where` / `orderBy`: object keys joined by `.`, e.g. `at` or `meta.priority`. Each key
 * matches `PATH_SEGMENT_RE` (so it is safe to embed in a SQLite JSON path) and is not `__proto__`; at most
 * `JSON_MAX_DEPTH` keys. Keys outside that charset can be stored but not queried.
 */
export type FieldPath = string;

export const SEGMENT_MAX_LENGTH = 128;
export const PATH_MAX_SEGMENTS = 8;
/**
 * Longest string that can still be a valid path: 8 segments of 128 chars and 7 slashes, PATH_MAX_SEGMENTS *
 * (SEGMENT_MAX_LENGTH + 1) - 1. Written as a literal so that a bundle that does not use it drops it; a test checks it.
 */
export const PATH_MAX_LENGTH = 1031;
export const PATH_SEGMENT_RE = /^[A-Za-z0-9_-]{1,128}$/;

// ---------------------------------------------------------------------------------------------------------
// Limits

/** A document's JSON text, UTF-8 bytes (Anthropic's `db` uses the same cap). */
export const DOC_MAX_BYTES = 262_144;
/** Docs sent in `welcome`; collections beyond it are listed in `welcome.omitted` and loaded with `sub`. */
export const SNAPSHOT_MAX_BYTES = 524_288;
/** Ops in one `write`; one write is one DO transaction. */
export const OPS_PER_WRITE_MAX = 50;
/** Container nesting in a document: the top-level object is level 1. Also bounds recursion in guards. */
export const JSON_MAX_DEPTH = 32;
export const WHERE_MAX = 10;
/** Values in one `in` filter. */
export const IN_VALUES_MAX = 30;
export const QUERY_LIMIT_MAX = 1000;
/**
 * The DO closes a socket that sends more `write` messages than this in one counting window (proto ws.ts
 * RATE_WINDOW_MS, SOCKET_RATE; ARCHITECTURE 10.2.8).
 */
export const WRITES_PER_SECOND_MAX = 20;
/**
 * The DO also closes a socket whose writes in one window carry more ops than this: rows, not frames, are what
 * costs. Twice OPS_PER_WRITE_MAX, so two full writes fit one window.
 */
export const OPS_PER_SECOND_MAX = 2 * 50;
/**
 * Rows pages may write per artifact per UTC day: changed documents (WebSocket writes) plus uploaded files, one
 * row each; past it a write or upload gets `rate_limited`. A ceiling against a broken or hostile page, not a
 * spend: a page that is not used writes nothing. Agent writes over MCP (`data_write`) are not counted.
 */
export const ROWS_PER_DAY_MAX = 1_000_000;
/**
 * Bytes people may upload per artifact per UTC day; past it, past UPLOAD_FILES_PER_DAY_MAX, or past ROWS_PER_DAY_MAX
 * (a file is one row), an upload gets `rate_limited` before any R2 write.
 */
export const UPLOAD_BYTES_PER_DAY_MAX = 1_073_741_824; // 1024 * 1024 * 1024 (literals: see PATH_MAX_LENGTH)
/**
 * Files people may upload per artifact per UTC day. Each file costs an R2 Class A write, 4.5 times a row, so the
 * row ceiling alone would let a broken page upload a million tiny files a day.
 */
export const UPLOAD_FILES_PER_DAY_MAX = 10_000;
/** `sub` messages per socket per window; extra ones get a `docs` error `rate_limited`. */
export const SUBS_PER_SECOND_MAX = 20;
/**
 * The shell's outbox holds a one-op write without `ifVersion` this long from when it is queued, so later writes to
 * the same document join it before it is sent while it is the outbox's last write, which keeps the page's write order
 * (proto query.ts `coalesce`; ARCHITECTURE 5.4).
 */
export const WRITE_COALESCE_MS = 300;
/** Tombstones of deleted documents are kept this long (ARCHITECTURE 5.1). */
export const TOMBSTONE_TTL_MS = 2_592_000_000; // 30 * 24 * 60 * 60 * 1000
/** Uploaded file size (decision 28). */
export const FILE_MAX_BYTES = 26_214_400; // 25 * 1024 * 1024
/** Longest side of an image after browser-side compression (decision 29). */
export const IMAGE_MAX_PX = 2048;

// ---------------------------------------------------------------------------------------------------------
// Writes

// `ifVersion` on every op is optimistic concurrency: the op applies only if the document's current `v`
// equals it, and `ifVersion: 0` means "the document must not exist" (never written, or a tombstone).
// Required on agent (MCP) writes that touch an existing document; optional for pages. A mismatch fails the
// whole write with `conflict`. Versions start at 1.

/** Replace the whole document, creating it if absent. */
export type SetOp = { op: "set"; path: DocPath; data: JsonObject; ifVersion?: number };

/** Merge into an existing document (fails with `not_found` if it does not exist). */
export type UpdateOp = { op: "update"; path: DocPath; data: PatchObject; ifVersion?: number };

/** Delete the document, leaving a tombstone. Idempotent. Nested documents are not touched. */
export type DeleteOp = { op: "delete"; path: DocPath; ifVersion?: number };

export type WriteOp = SetOp | UpdateOp | DeleteOp;

/** Outcome of one op, in the same order as the ops. `v` is the document's new version (tombstones too). */
export type WriteResult = { path: DocPath; v: number; seq: number };

// ---------------------------------------------------------------------------------------------------------
// Queries

export type WhereOp = "==" | "!=" | "<" | "<=" | ">" | ">=" | "in" | "array-contains";
export const WHERE_OPS: readonly WhereOp[] = ["==", "!=", "<", "<=", ">", ">=", "in", "array-contains"];

/**
 * One filter on a top-level or nested field. Values are JSON primitives; `in` takes 1 to `IN_VALUES_MAX` of
 * them. A document that lacks the field never matches. Range operators compare only values of the same
 * JSON type as `value`.
 */
export type WhereClause =
  | { field: FieldPath; op: Exclude<WhereOp, "in">; value: JsonPrimitive }
  | { field: FieldPath; op: "in"; value: JsonPrimitive[] };

/** Documents missing the field sort last. */
export type OrderBy = { field: FieldPath; dir: "asc" | "desc" };

/**
 * Direct children of one collection (not documents of nested subcollections). Without `orderBy` the order is
 * by document id, ascending. `limit` is 1 to `QUERY_LIMIT_MAX`.
 */
export type Query = {
  collection: CollectionPath;
  where?: WhereClause[];
  orderBy?: OrderBy;
  limit?: number;
};

// ---------------------------------------------------------------------------------------------------------
// Snapshots

/** A stored document as the server sends it. `seq` is the artifact-wide change counter at its last write. */
export type LiveDoc = {
  path: DocPath;
  /** Last path segment. */
  id: string;
  data: JsonObject;
  v: number;
  seq: number;
  deleted?: false;
};

/** A deleted document, kept for `TOMBSTONE_TTL_MS` so that reconnecting clients learn about the delete. */
export type Tombstone = {
  path: DocPath;
  id: string;
  data: null;
  v: number;
  seq: number;
  deleted: true;
};

export type DocSnapshot = LiveDoc | Tombstone;

// ---------------------------------------------------------------------------------------------------------
// Errors

/**
 * - `conflict`: `ifVersion` did not match; the reply carries the current document.
 * - `forbidden`: the level does not allow this (a write at `view`, an upload at `view`).
 * - `too_large`: a document over `DOC_MAX_BYTES`, more than `OPS_PER_WRITE_MAX` ops, a file over
 *   `FILE_MAX_BYTES`.
 * - `offline`: no connection; the call was not sent.
 * - `not_found`: `update` on a missing document; an unknown artifact or file.
 * - `invalid`: malformed path, op, query, message or value. Retrying cannot succeed.
 * - `rate_limited`: too many writes or calls; slow down. Also past a daily ceiling of the artifact (ROWS_PER_DAY_MAX,
 *   UPLOAD_BYTES_PER_DAY_MAX, UPLOAD_FILES_PER_DAY_MAX) until 00:00 UTC.
 * - `expired` / `revoked`: the link or token no longer works.
 */
export type ErrorCode =
  | "conflict"
  | "forbidden"
  | "too_large"
  | "offline"
  | "not_found"
  | "invalid"
  | "rate_limited"
  | "expired"
  | "revoked";

export const ERROR_CODES: readonly ErrorCode[] = [
  "conflict",
  "forbidden",
  "too_large",
  "offline",
  "not_found",
  "invalid",
  "rate_limited",
  "expired",
  "revoked",
];
