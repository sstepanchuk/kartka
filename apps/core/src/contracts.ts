// Contracts between the parallel modules of kartka (docs/MODULES.md). Types first; the only code here is constants
// and one-line pure helpers that every side must agree on byte for byte (R2 keys, stub accessors).
//
// This file is imported by the Worker's modules, its tests and the browser code, so it must stay free of the global
// `Env`, node types and generated files. Every timestamp in a DO row or an RPC argument is epoch milliseconds; token
// `exp` values (tokens.ts) are unix seconds.
//
// RPC rules (all of ArtifactRPC and SpaceRPC):
// - One DO request per flow (ARCHITECTURE 11): a method that acts for someone takes that someone (`Caller`)
//   and checks access itself. Never call `resolveAccess` first and then a data method.
// - Expected failures are returned, not thrown: `{ ok: false, error }`. A throw means a bug or an outage.
// - Arguments and results are plain structured-clone data (no class instances, no functions, no stubs).
// - Stubs are typed through `artifactStub` / `spaceStub` below: the generated `DurableObjectNamespace<T>`
//   cannot type methods whose results hold recursive JSON (TS5114: "Serializable ... infinitely circular").

import type {
  CollectionPath,
  DocPath,
  DocSnapshot,
  ErrorCode,
  LiveDoc,
  Query,
  WriteOp,
  WriteResult,
} from "@kartka/proto/data";
import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { isDocPath, parentOf, parseWriteId } from "@kartka/proto/guards";
import type { ArtifactId, Brand, FileId, LinkId, MemberId, Revision } from "@kartka/proto/ids";
import type { Level, WriteMark } from "@kartka/proto/ws";
import { CLAIMS_HEADER } from "./internal.ts";
import type { LinkClaims, OwnerClaims, PathClaims, SocketClaims } from "./tokens.ts";

export { CLAIMS_HEADER };

// =========================================================================================================
// Shared result shapes

export type Ok<T extends object = object> = { ok: true } & T;
export type Err<E extends string> = { ok: false; error: E };

/**
 * Why a caller has no access at all.
 * - `not_found`: no such artifact (never created, or purged), link or member.
 * - `revoked`: the link was revoked, or the member is no longer in `members`.
 * - `expired`: the link's `expires_at`, or the token's `exp`, is in the past.
 * - `trashed`: the artifact is in the trash (links answer 410, sockets get `bye: deleted`).
 */
export type AccessError = "not_found" | "revoked" | "expired" | "trashed";

/** Access exists but the level or role does not allow this call (e.g. a write at `view`, trash by an editor). */
export type Denied = Err<AccessError | "forbidden">;

/** An argument failed validation (bad path, title, person, manifest, revision...). Retrying cannot succeed. */
export type Invalid = Err<"invalid">;

// =========================================================================================================
// Callers and access

export type MemberRole = "author" | "editor";

/** Levels a person's link can carry; `owner` comes only from membership (4.1). */
export type LinkLevel = Exclude<Level, "owner">;

/**
 * An owner or editor identified by Cloudflare Access (MCP on `<domain>/mcp`). `email` is lowercase and trimmed; the
 * MCP module normalizes it from the Access JWT before calling.
 */
export type MemberCaller = { kind: "member"; email: string };

/**
 * Who is calling, already proven by the caller's Worker:
 * - `SocketClaims` (tokens.ts): an HMAC-verified link token or owner token (the shell host's routes, or MCP when an
 *   agent passes a person's link as `ref`), or a chat viewer's view session (`/ws` and `/api` only, 4.7).
 *   A view session acts exactly as the link or member it was minted for (same rows, same level), after its own
 *   `exp` check; the DO logs its socket with via `chat`.
 * - `MemberCaller`: an Access-verified email (MCP).
 * - `FollowClaims`: a person who opens this card through another card A (ARCHITECTURE 4.11), after A vouched. Only
 *   the shell host's routes build it, and only `fetch` (the socket), `dataJson`, `agentView`, `canUpload`,
 *   `recordFile` and `forgetFile` take it; every other method answers it `not_found`.
 * The DO trusts the proof but still checks its own rows: link revoked or expired, member still present,
 * token `exp` (seconds) still in the future, artifact not trashed.
 */
export type Caller = SocketClaims | MemberCaller | FollowClaims;

/** Who the caller turned out to be. `person` is what `kartka.me().person` and `welcome.person` show. */
export type Subject =
  | { kind: "link"; linkId: LinkId; person: string; level: LinkLevel }
  /** `person` is the local part of the email, so pages never see the full address. */
  | { kind: "member"; mid: MemberId; email: string; role: MemberRole; person: string; level: "owner" }
  /**
   * A follow (4.11 item 5): the person of A's root (`root`, `rootId`). `mid` is this card's member row that carried
   * the access: the root's own member (level `owner`), or the edge's voucher (the reach level). `by` is what `docs.by`
   * and `files.by` get: that member's email when the root's member carried the access, else the person.
   */
  | {
      kind: "follow";
      from: ArtifactId;
      root: "link" | "member";
      rootId: LinkId | MemberId;
      person: string;
      level: Level;
      mid: MemberId;
      by: string;
    };

export type Access = Ok<{ level: Level; person: string; subject: Subject }> | Err<AccessError>;

// =========================================================================================================
// Rows (Artifact DO tables, ARCHITECTURE 5.2)

export type LinkRow = {
  id: LinkId;
  person: string;
  level: LinkLevel;
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
};

export type MemberRow = { email: string; mid: MemberId; role: MemberRole; addedAt: number };

/** A person's uploaded file. `type` is decided by the server (shell/upload.ts), never taken from the client. */
export type FileRow = { id: FileId; name: string; type: string; size: number; by: string; at: number };

// =========================================================================================================
// Content in R2 (ARCHITECTURE 3.3)
//
// Keys:
//   a/<artifactId>/<rev>/<path>   agent HTML and files of one publish, rev = `v<version>-<nonce>` (proto ids)
//   f/<artifactId>/<fileId>       people's uploads
// u.kartka URLs (content.ts):
//   https://<content host>/<artifactId>/<contentToken>/<rev>/<path>       -> a/<artifactId>/<rev>/<path>
//   https://<content host>/<artifactId>/<contentToken>/<rev>/_f/<fileId>  -> f/<artifactId>/<fileId>
// The rev is in the URL so u.kartka never wakes the DO to learn the current version, and the edge cache key
// (no token in it) changes with every publish. The content token is signed for that rev (tokens.ts), so it opens
// only that publish; on an upload URL the rev only names the token's rev (uploads are not versioned).
//
// Object metadata, written by whoever puts the object:
//   a/...: httpMetadata.contentType = assetContentType(path); customMetadata.sha256 = hex digest.
//   f/...: httpMetadata.contentType = the server-decided type; customMetadata.name = the file name.

/** Relative path of an agent file: `[A-Za-z0-9._-]` segments joined by `/`, no `.`/`..` segment, not `_*` first. */
export type AssetPath = string;

/**
 * Valid `AssetPath`: 1 to `ASSET_PATH_MAX` chars, segments of `[A-Za-z0-9._-]+` that are not `.` or `..`, and
 * a first segment that does not start with `_` (reserved for `_f/` and future routes).
 */
export const ASSET_PATH_RE = /^(?!_)(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+)*$/;
export const ASSET_PATH_MAX = 256;
/** Every publish has this file; it is what the frame loads. */
export const ASSET_ENTRY = "index.html";
/** Files in one publish (index.html included). */
export const MANIFEST_MAX_FILES = 100;
/** One agent file: a photo or video uploaded out of band may be as large as a person's upload (9.8). */
export const ASSET_MAX_BYTES = FILE_MAX_BYTES;
/** All files of one publish together (ARCHITECTURE 7): ten full-size videos. */
export const VERSION_MAX_BYTES = 250 * 1024 * 1024;

/** One agent file of a publish. `sha256` is lowercase hex of the bytes; `type` is `assetContentType(path)`. */
export type ManifestEntry = { path: AssetPath; size: number; type: string; sha256: string };

/** All files of one publish, sorted by `path`, exactly one `ASSET_ENTRY`. */
export type Manifest = ManifestEntry[];

/**
 * Served type by extension (lowercase, after the last `.`). The server decides types; anything not listed is
 * `application/octet-stream`. Text types carry `charset=utf-8`.
 */
export const ASSET_TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  // Phone formats, so a video or a voice note plays by its path (decision 57).
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  "3gp": "video/3gpp",
  m4a: "audio/mp4",
  bmp: "image/bmp",
  flac: "audio/flac",
  aac: "audio/aac",
  wasm: "application/wasm",
  pdf: "application/pdf",
};
export const DEFAULT_ASSET_TYPE = "application/octet-stream";

export function assetContentType(path: AssetPath): string {
  const dot = path.lastIndexOf(".");
  const ext = dot < 0 || dot < path.lastIndexOf("/") ? "" : path.slice(dot + 1).toLowerCase();
  return ASSET_TYPES[ext] ?? DEFAULT_ASSET_TYPE;
}

/** Prefix of one publish: `a/<id>/<rev>/`. */
export function assetPrefix(id: ArtifactId, rev: Revision): string {
  return `a/${id}/${rev}/`;
}

/** Key of one agent file. `path` must be a valid `AssetPath`. */
export function assetKey(id: ArtifactId, rev: Revision, path: AssetPath): string {
  return `${assetPrefix(id, rev)}${path}`;
}

/** Key of one uploaded file. */
export function fileKey(id: ArtifactId, fileId: FileId): string {
  return `f/${id}/${fileId}`;
}

/** Every R2 prefix an artifact owns; the trash alarm lists and deletes each. */
export function artifactPrefixes(id: ArtifactId): [string, string] {
  return [`a/${id}/`, `f/${id}/`];
}

// =========================================================================================================
// Artifact metadata

export type ArtifactMeta = {
  id: ArtifactId;
  title: string;
  /** Author's email; only the author may trash or restore. */
  author: string;
  version: number;
  rev: Revision;
  manifest: Manifest;
  createdAt: number;
  updatedAt: number;
  trashedAt: number | null;
  /**
   * The current version's opt-in for links from other cards (ARCHITECTURE 4.11 item 2); null: not reachable. Never
   * spread ArtifactMeta into an MCP answer.
   */
  reach: Reach | null;
};

export const TITLE_MAX = 200;
export const PERSON_MAX = 64;
/** Trash lifetime before the alarm deletes everything (decision 14). */
export const TRASH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * A purge that fails or is cut off runs again this much later, from the same single alarm (9.6). Longer than an
 * alarm handler may run (15 min wall time), so a retry never fires while the previous run still deletes.
 */
export const PURGE_RETRY_MS = 60 * 60 * 1000;
/**
 * Members of one artifact, the author included (4.6). Each publish, trash and restore costs one Space request
 * per member, and member lists ride in MCP answers, so the list stays short.
 */
export const MEMBERS_MAX = 20;

// =========================================================================================================
// Store (apps/core/src/do/store.ts): documents inside ArtifactDO
//
// Semantics (ARCHITECTURE 5.1, proto data.ts):
// - `set` replaces the body; `update` merges a `PatchObject` into a live document: nested plain objects merge
//   key by key, arrays and primitives replace, `{"__delete__": true}` removes the key (absent key: no-op),
//   `null` is a stored value. `update` on an absent or deleted document fails with `not_found`.
// - `delete` turns a live document into a tombstone (`deleted = 1`, `data = 'null'`). On an absent document or
//   an existing tombstone it is a no-op that succeeds: result `v` is the current `v` (0 if absent), `seq` the
//   row's seq (or `currentSeq()` if absent), and nothing is written.
// - Versions: a new document gets v = 1. Every applied op adds 1 to the row's v, tombstones included, and a
//   `set` over a tombstone continues from the tombstone's v. A purged path starts again at 1.
// - `ifVersion`: the op applies only if the current v equals it; `0` means "must not exist" (absent or a
//   tombstone). Ops are checked in order against the state left by earlier ops of the same write.
// - `requireIfVersion` (MCP writes): the first op of a write that touches a live document must carry
//   `ifVersion`, else `conflict`, so the agent learns the current version. Later ops on the same path build on
//   that first op (or on a document the write itself created) and need none.
// - `writeId` (WebSocket `wid` and MCP `writeId`, proto ws.ts): every changed row records the write's `n` as its
//   client's mark in column `w` (no extra row), replacing that client's earlier mark and keeping the marks of the
//   WRITE_CLIENTS_KEPT most recently writing clients. A write is a replay when a touched row holds a mark of its
//   client that matches: nothing is applied, results are the rows' current v and seq, `replayed: true`. A refused
//   write leaves no mark. Two kinds of match:
//   - High-water (a tab's `wid`): the client's `n` grows in its send order, and it resends unacknowledged writes in
//     that order, so a mark >= `n` means the write was applied. A replay is missed only after WRITE_CLIENTS_KEPT
//     other clients wrote every row it changed, however many writes they made. If a refused write's error ack was
//     lost and a later write of the same client to the same row was applied, its resend is answered `replayed`
//     (the state already reflects the later write).
//   - Exact (`exact: true`, an agent's `writeId`): only the same `n` matches. Agents send in any order, often in
//     parallel, so a lower `n` is a new write, not a replay; one entry per agent client still takes one slot.
//   The DO namespaces MCP clients by caller, `@m<mid>:<client>` or `@l<linkId>:<client>`: `@` is outside the
//   socket client alphabet, so no agent shares a mark with a tab or with another caller.
// - Size: `DOC_MAX_BYTES` is checked on the final body (after merging), as UTF-8 JSON.
// - Atomic: up to `OPS_PER_WRITE_MAX` ops in one `transactionSync`; any failure rolls back everything.
// - seq: a write that changes at least one row takes exactly one new seq (currentSeq() + 1) and every changed
//   row and every result of that write carries it. A write that changes nothing keeps currentSeq().
// - Rows written: one per changed path (several ops on one path may coalesce), plus the daily purge. Never a
//   counter row (the write mark rides in the doc row).
// - Purge (lazy, no timer): inside a write, if now - purged_at >= PURGE_INTERVAL_MS (an absent purged_at counts
//   as due), the same transaction deletes tombstones older than TOMBSTONE_TTL_MS, always sets purged_at = now,
//   and raises seq_floor only if a purged tombstone's seq exceeds it.
//   So an artifact's first write, and the first after each interval, writes one extra meta row (plus any
//   deleted rows); this is the only write besides the documents themselves. Checking "due" reads meta, never
//   scans docs.
// - Reset: a `since` is usable when seq_floor <= since <= currentSeq(). Otherwise (`since` below the floor may
//   have missed a delete; above currentSeq is a different history) the answer is a full result with
//   `reset: true`.
// - Wake-up: currentSeq() = max(MAX(docs.seq), seq_floor), one read query, no write.
// - Store does not validate shapes: callers pass ops that passed `validateWriteOps` and queries that passed
//   `validateQuery` (proto guards). It still returns `invalid` for a value it cannot store.

/** Minimum time between two tombstone purges. */
export const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export type StoreWriteOptions = {
  /** MCP rule (5.1): ops on live documents must carry `ifVersion`. */
  requireIfVersion?: boolean;
  /**
   * A client write id, parsed: the WebSocket `write.wid`, or the MCP `writeId` with its caller prefix and `exact`.
   * Recognises a write sent again after a lost answer (see the rules above).
   */
  writeId?: StoreWriteMark;
};

/** A write mark as the store matches it: high-water by default, `exact` for agents ("Store" rules above). */
export type StoreWriteMark = WriteMark & { exact?: true };

/**
 * Shortest client part of an MCP `writeId`: a short one an agent might pick again would turn new writes into
 * replays.
 */
export const MCP_WRITE_CLIENT_MIN = 8;

/** An MCP `writeId`: the WebSocket `wid` grammar (`<client>.<n>`) with a client of at least MCP_WRITE_CLIENT_MIN. */
export function parseMcpWriteId(v: unknown): WriteMark | null {
  const m = parseWriteId(v);
  return m !== null && m.client.length >= MCP_WRITE_CLIENT_MIN ? m : null;
}

/** Clients whose write marks each document row keeps (the least recent writer's mark is dropped first). */
export const WRITE_CLIENTS_KEPT = 8;
/** Largest page of documents one data.json body or `dataQuery` returns (JSON bytes of the docs). */
export const READ_PAGE_MAX_BYTES = 2 * 1024 * 1024;
/** Smallest `maxBytes` a paged read accepts: room for any stub and any `left` path. */
export const READ_PAGE_MIN_BYTES = 4 * 1024;
/** Characters of a string sort value a cursor carries; a longer value is cut (`ReadCursor` "order"). */
export const ORDER_KEY_MAX = 128;
/** One `docs` frame of a `sub` reply. */
export const SUB_FRAME_MAX_BYTES = 512 * 1024;
/** Most document keys, tombstones included, that `dataCollections` reads in path order. */
export const COLLECTIONS_ROWS_MAX = 10_000;
/** Most collections `dataCollections` counts. */
export const COLLECTIONS_MAX = 100;

export type StoreWriteOk = Ok<{
  /** One per op, in op order. */
  results: WriteResult[];
  /** Final state of every changed path (tombstones included), each path once. Empty when `replayed`. */
  changed: DocSnapshot[];
  /** The write's seq, or currentSeq() if nothing changed. */
  seq: number;
  /** An idempotent replay: nothing was applied; do not broadcast. */
  replayed: boolean;
}>;

export type StoreWriteErr =
  /** `current`: the document now (a tombstone, or null if it never existed). Nothing was applied. */
  | { ok: false; error: "conflict"; index: number; path: DocPath; current: DocSnapshot | null }
  | { ok: false; error: "not_found" | "too_large" | "invalid"; index: number; path: DocPath };

export type StoreWriteResult = StoreWriteOk | StoreWriteErr;

/**
 * Where a paged read (`Store.page`) goes on: just past this position in the read's own order. Keyset, so a
 * document written between pages never shifts the others. Client input once it has round-tripped through an
 * agent or a data.json client: check it with `readCursorError` before use.
 * - `path`: full read without orderBy; the last returned path.
 * - `order`: full read with orderBy; the last returned document's sort key (missing flag, type rank 0-5 as in
 *   store.ts, value) and its path and seq. A string value over ORDER_KEY_MAX characters is cut (`cut: true`);
 *   the store then takes the full value from that document if its seq is unchanged, else reads on from the cut
 *   value, which may repeat a few documents but never skips one.
 * - `seq`: change feed; the last returned row. Rows of the same seq with a greater path follow.
 */
export type ReadCursor =
  | { by: "path"; path: DocPath }
  | {
      by: "order";
      missing: boolean;
      rank: number;
      /** Booleans as 0/1, JSON null and missing as null, arrays and objects as their JSON text. */
      value: string | number | null;
      cut: boolean;
      path: DocPath;
      seq: number;
    }
  | { by: "seq"; seq: number; path: DocPath };

/** A document too large for its page: read it with data_get (offset/limit over its JSON text). */
export type DocStub = { path: DocPath; v: number; seq: number; size: number; truncated: true };

/**
 * One page of `Store.page`. `docs` are snapshots in read order (feeds include tombstones); a live document
 * whose snapshot alone exceeds `maxBytes` comes as a `DocStub` unless the read asked for `whole` documents.
 * `seq` is currentSeq() at read time. `next` is where the following page starts; absent on the last page.
 */
export type StorePage<D extends DocSnapshot | DocStub = DocSnapshot | DocStub> = {
  docs: D[];
  /** Change feed with `where`: changed live documents that no longer match. */
  left?: DocPath[];
  seq: number;
  reset: boolean;
  next?: ReadCursor;
};

export type StorePageOptions = {
  /** Change feed from this seq when usable (`Store.page` rules), else a full read with `reset`. */
  since?: number;
  /** Continue a previous page; takes precedence over `since`. A `seq` cursor that is no longer usable resets. */
  cursor?: ReadCursor;
  /** JSON bytes of `docs` plus `left` (each plus a comma); at least one item per page. */
  maxBytes: number;
  /**
   * Every document whole, never a `DocStub`: one larger than `maxBytes` comes alone on its page. data.json pages
   * and `sub` frames are larger than any document (DOC_MAX_BYTES plus its envelope), so for them this only makes
   * the type exact.
   */
  whole?: true;
};

/**
 * `null` when `c` is a well-formed cursor for `query`, else why not. A cursor must match the read mode
 * (orderBy or not; a feed cursor only without orderBy) and point into `query.collection` (any document when
 * the read covers the whole artifact, `query` null).
 */
export function readCursorError(c: unknown, query: Query | null): string | null {
  const isNonNegativeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (typeof c !== "object" || c === null || Array.isArray(c)) return "not a cursor";
  const r = c as Record<string, unknown>;
  if (!isDocPath(r["path"]) || (query !== null && parentOf(r["path"]) !== query.collection)) return "cursor from another collection";
  const ordered = query?.orderBy !== undefined;
  const keys = Object.keys(r).sort().join(",");
  switch (r["by"]) {
    case "path":
      return !ordered && keys === "by,path" ? null : "cursor from another query";
    case "seq":
      return !ordered && keys === "by,path,seq" && isNonNegativeInt(r["seq"]) && r["seq"] > 0 ? null : "cursor from another query";
    case "order": {
      if (!ordered || keys !== "by,cut,missing,path,rank,seq,value") return "cursor from another query";
      const { missing, rank, value, cut, seq } = r;
      if (typeof missing !== "boolean" || typeof cut !== "boolean" || !isNonNegativeInt(seq)) return "bad cursor";
      if (!(typeof rank === "number" && Number.isInteger(rank) && rank >= 0 && rank <= 5)) return "bad cursor";
      const okValue =
        value === null ||
        (typeof value === "number" && Number.isFinite(value)) ||
        (typeof value === "string" && [...value].length <= ORDER_KEY_MAX);
      if (!okValue || (cut && typeof value !== "string")) return "bad cursor";
      return null;
    }
    default:
      return "not a cursor";
  }
}

export type StoreSnapshot = {
  /** Live documents only, grouped by collection, each included collection complete. */
  docs: LiveDoc[];
  /** Collections left out to stay under maxBytes (sorted); the client loads each with `sub`. */
  omitted: CollectionPath[];
  seq: number;
};

/**
 * Synchronous: every method runs SQL directly and is safe to call inside `transactionSync` or before any await.
 * One instance per ArtifactDO, created after `migrate()`.
 */
export interface Store {
  /** Highest seq ever handed out (survives tombstone purges). */
  currentSeq(): number;

  /** Highest purged tombstone seq; a `since` below it gets `reset`. */
  seqFloor(): number;

  /** Apply `ops` atomically for `by` (link person or member email, stored in `docs.by`). */
  applyWrite(ops: WriteOp[], by: string, opts?: StoreWriteOptions): StoreWriteResult;

  /** One document, tombstones included; null if absent. */
  get(path: DocPath): DocSnapshot | null;

  /**
   * One page of a read. `query`: the direct children of `query.collection` (not nested subcollections) with its
   * where/orderBy/limit, or `null` for every document of the artifact (nested collections too) in path order.
   * - No `since`, or one that is not usable (`reset: true`): live documents that match, in query order (`orderBy`
   *   puts missing fields last, ties break by path; without it, by path).
   * - Usable `since` (seq_floor <= since <= currentSeq()): a change feed. Every row with seq > since in (seq,
   *   path) order: live documents that match `where` and all tombstones in `docs`, live documents that do not
   *   match in `left` (only with `where`). Callers refuse `orderBy` with `since`.
   * - Pages of at most `maxBytes`, cut anywhere, a feed page too, even inside one write's seq group; `limit` caps
   *   documents (plus `left`) per page. `next`, a keyset cursor, names the last row returned: pass it back as
   *   `cursor` (after `readCursorError` accepts it). A feed cursor is usable only while seq_floor < its seq,
   *   else the read starts again in full with `reset`.
   * - A live document larger than the page is a `DocStub`, unless `whole`.
   * Rows stream and stop at the cut; bodies are read only for the documents on the page, so a large collection or
   * write is never held whole. (`orderBy` sorts in SQLite over keys only.) This is the one paged read: MCP data_query, data.json and
   * `sub` frames differ only in `maxBytes` and in how they carry `next`.
   */
  page(query: Query | null, opts: StorePageOptions & { whole: true }): StorePage<DocSnapshot>;
  page(query: Query | null, opts: StorePageOptions): StorePage;

  /**
   * Everything changed after `since`, tombstones included, ordered by seq then path. `reset: true` (and no
   * docs) when `since` is not usable or the changes exceed `maxBytes` of JSON; the caller then sends a full
   * `snapshot`.
   */
  changesSince(since: number, maxBytes: number): { docs: DocSnapshot[]; reset: boolean; seq: number };

  /**
   * Live documents for `welcome`, whole collections at a time: collections are taken in path order and each
   * is included only if it fits in what is left of `maxBytes` (JSON of the LiveDocs), otherwise listed in
   * `omitted`. `level` is reserved for per-level read rules (all levels read all data today).
   */
  snapshot(level: Level, maxBytes: number): StoreSnapshot;

  /**
   * Live documents per collection (the parent path of each document) for `agentView` (ARCHITECTURE 9.10 step 7). One
   * key-only pass in path order. It reads at most `maxRows` keys, tombstones included, and keeps the first
   * `maxCollections` collections that it meets. `cut`: a cap stopped the pass, so each count is a lower bound.
   */
  counts(maxRows: number, maxCollections: number): { counts: Record<CollectionPath, number>; cut: boolean };

  /** Run the purge now if due (or always with `force`). Returns how many tombstones went and the floor. */
  purgeTombstones(now: number, force?: boolean): { purged: number; seqFloor: number };
}

/**
 * store.ts exports `class DocStore implements Store` with this constructor (`DocStore satisfies
 * StoreConstructor`). `clock` defaults to Date.now; tests pass a fake.
 */
export type StoreConstructor = new (
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  clock?: () => number,
) => Store;

// =========================================================================================================
// ArtifactRPC (apps/core/src/do/artifact.ts, `class ArtifactDO extends DurableObject<Env> implements ArtifactRPC`)

/**
 * Agent-uploaded files a commit brings (9.3 step 5): how many, and their stored bytes. They have no `files` row, so
 * the DO adds them to `meta.agent_uploads` and counts them toward the day's upload ceiling (10.2 item 8).
 */
export type UploadedCount = { files: number; bytes: number };

export type CreateInput = {
  id: ArtifactId;
  title: string;
  /** Author's email, lowercase. Becomes the `author` member with a fresh mid. */
  author: string;
  /** Files already in R2 under assetPrefix(id, rev); rev's version must be 1. */
  rev: Revision;
  manifest: Manifest;
  uploaded?: UploadedCount;
  /** The version's edges (ARCHITECTURE 4.11 item 1): at most LINKS_MAX ids, in link order, without `id`. Absent: none. */
  links?: ArtifactId[];
  /** From `index.html` (4.11 item 2). Absent or null: not reachable. */
  reach?: Reach | null;
};

export type CommitInput = {
  /** The version the agent edited (`base_version`). */
  baseVersion: number;
  /** Files already in R2 under assetPrefix(id, rev); rev's version must be baseVersion + 1. */
  rev: Revision;
  manifest: Manifest;
  title?: string;
  uploaded?: UploadedCount;
  /**
   * The version's edges (4.11 item 1). The publish always sends them, and they replace the stored list. Absent means
   * an empty list, never "keep": edges must not outlive their version. Only `reach` keeps its value when absent.
   */
  links?: ArtifactId[];
  /** Sent only when `index.html` is new or changed (4.11 item 2): it replaces the stored value. Absent: keep it. */
  reach?: Reach | null;
};

export type DataJsonOptions = {
  collection?: CollectionPath;
  since?: number;
  /** The previous body's `after`: the next page of a full read, or, with that body's `seq` as `since`, of a feed. */
  after?: DocPath;
  /** `request.cf.country` for the opens log. */
  country?: string | null;
};

/** Body of `GET /<id>/<token>/data.json` (shell/data-json.ts serializes it as is). */
export type DataJson = {
  id: ArtifactId;
  title: string;
  version: number;
  level: Level;
  seq: number;
  /**
   * Without `since`: live documents in path order. With a usable `since`: changes after it in (seq, path) order,
   * tombstones included. At most READ_PAGE_MAX_BYTES of documents per body (`Store.page`).
   */
  docs: DocSnapshot[];
  reset?: true;
  /**
   * Cut: ask again with `after`. A full read, a `reset` one too, passes no `since` (poll later from its first
   * body's `seq`); a change feed passes `since` = this body's `seq`, the write the cut fell in, so the rest of it
   * is not skipped.
   */
  more?: true;
  /** With `more`: the last document of this body. */
  after?: DocPath;
};

/** Most bytes of document JSON in one agent view (ARCHITECTURE 9.10 step 7). Larger documents come as stubs. */
export const AGENT_VIEW_MAX_BYTES = 64 * 1024;
/** Most collections in `AgentViewData.counts`, in path order (ARCHITECTURE 9.10 step 7). */
export const AGENT_VIEW_COUNTS_MAX = 100;
/**
 * Most document keys that the counts pass reads, in path order: it bounds the rows one view reads. Tombstones
 * count toward it, because a scan reads them too.
 */
export const AGENT_VIEW_COUNT_ROWS_MAX = 10_000;

/** Options of `ArtifactRPC.agentView` (ARCHITECTURE 9.10 step 7). */
export type AgentViewOptions = {
  /** Only the head fields: no documents, no counts, no open in the log. With `after`: `invalid`. */
  head?: true;
  /** A data page: the documents after this path, in path order. `invalid` when it is not a document path. */
  after?: DocPath;
  /** No open in the log. The Worker sets it on every data page (`index.md?part=data`, `after`). */
  noOpen?: true;
  /** `request.cf.country` for the opens log. */
  country?: string | null;
};

/** The data part of an agent view: one `Store.page` in path order, without `whole`. */
export type AgentViewData = {
  seq: number;
  /** Live documents in path order, at most AGENT_VIEW_MAX_BYTES of JSON. A larger document is a stub. */
  docs: (LiveDoc | DocStub)[];
  /**
   * Live documents per collection (the parent path of each document), for the first AGENT_VIEW_COUNTS_MAX
   * collections, from at most AGENT_VIEW_COUNT_ROWS_MAX document keys in path order. Empty for a member caller:
   * the orphan check does not read them, so the DO skips the pass.
   */
  counts: Record<CollectionPath, number>;
  /** The counts are incomplete: a cap above was reached, so each count is a lower bound. */
  countsCut?: true;
  /** Cut: ask again with `after`. */
  more?: true;
  /** With `more`: the last document of this page. */
  after?: DocPath;
};

/**
 * Answer of `agentView`. It holds what the text view needs and nothing more: no manifest, no email, no token.
 * The token checks are the ones of `dataJson`: a revoked or expired link and the trash answer as data.json does.
 */
export type AgentView = {
  id: ArtifactId;
  title: string;
  version: number;
  /** The version's files under `a/<id>/<rev>/`: the Worker reads `index.html` here and keys the extract cache by it. */
  rev: Revision;
  level: Level;
  /** The link's person. Null for an owner token and for a member. */
  person: string | null;
  /** When the current version was published (ms). */
  updatedAt: number;
  /** The card's edges (ARCHITECTURE 4.11 item 3), also with `head`. Absent when it has none. */
  links?: ArtifactId[];
  /** Absent with `head`. */
  data?: AgentViewData;
};

// =========================================================================================================
// Links between cards: follow access (ARCHITECTURE 4.11, MODULES 15)
//
// Card A's published files link to card B (`kartka:<B>`). A person who holds a link or owner token of A opens B
// through A with the follow token `<A>~<token of A>` in B's path. The Worker checks the HMAC for A, A vouches
// (`vouch`), and only then B checks itself with `FollowClaims`. These types are frozen by the spec stage; the build
// stages add `vouch` and `followCut` to ArtifactRPC, FollowClaims to Caller and to the callers of dataJson and
// agentView, `reach` to ArtifactMeta, and a `follow` kind to Subject (MODULES 15.2).

/** Most edges one version keeps: the first distinct ids in link order (4.11 item 1). */
export const LINKS_MAX = 100;
/** Most edges that a text view lists under "Other kartka pages this page links to" (9.10 step 11). */
export const LINKS_SHOWN_MAX = 20;
/**
 * Most edges that a publish checks for the link warnings, one `getMeta` as the publisher each (7), among the edges that
 * the publisher vouches for.
 */
export const LINK_CHECKS_MAX = 10;
/** A hard cut keeps B from accepting matching follows for this long; in memory only (4.11 item 9). */
export const FOLLOW_CUT_MS = 60_000;
/** A follow socket closes with WS_CLOSE.recheck this long after it opened, so that A vouches again (4.11 item 8). */
export const FOLLOW_RECHECK_MS = 12 * 60 * 60 * 1000;
/** Longest follow token: 12 (A) + 1 (`~`) + 44 (an owner token with an 11-digit exp). The shortest is 44. */
export const FOLLOW_TOKEN_MAX = 57;
/**
 * Longest claims header of a follow socket: ASCII JSON, non-ASCII characters as \uXXXX (4.11 item 6). Two emails of
 * up to 254 bytes and a person of up to 64 characters fit even when every one of their characters is escaped.
 */
export const FOLLOW_CLAIMS_MAX = 4096;
/** Fan-out calls that A's DO makes at once (4.11 item 9). */
export const FOLLOW_FANOUT_CONCURRENCY = 10;

/** B's opt-in, from `<meta name="kartka-reach" content="view|data">` in its `index.html` (4.11 item 2). */
export type Reach = "view" | "data";

/** A root token of card A, as B's socket tags and cut entries name it: `l:<linkId>` or `m:<mid>`. */
export type FollowRootTag = `l:${string}` | `m:${string}`;

/**
 * A's answer to `vouch(root, to)` (4.11 item 5 step 4): the root passed A's checks, `to` is in A's edges, and that
 * edge's voucher is still a member of A. Its emails come from A's own rows, never from `person`.
 */
export type Vouch = {
  /** The kind of A's token: a link, or an owner token (a member of A). */
  root: "link" | "member";
  /** A's linkId or mid. */
  rootId: LinkId | MemberId;
  /** The root's level on A. */
  level: Level;
  /** The link's person, or the local part of the member's email (as `Subject.person`). */
  person: string;
  /**
   * The email of the edge's voucher: the member of A who published the version that added the edge to `to` (the
   * `links` meta row). B checks that it is a member of B: the delegation rule.
   */
  publisher: string;
  /** Owner root: the email of the token's member (A's `members` row of its mid). Link root: null. */
  member: string | null;
  /** Link root: the link's `expires_at` (ms) or null. Owner root: null, as for a direct owner socket. */
  until: number | null;
};

/**
 * Who calls B after A vouched. Only the Worker builds it, from `vouch`'s answer and the id A of the follow token.
 * B's checks (4.11 item 5 step 5): B not trashed; no fresh cut for `from` or `from` + root; `reach` set. Then
 * `member` a member of B: level `owner`; else `publisher` (the edge's voucher) a member of B: level
 * `min(level, reach)` (an owner root counts as above `data`, so it gets the reach); else refused. Every refusal is
 * `not_found`.
 */
export type FollowClaims = { kind: "follow"; from: ArtifactId } & Vouch;

/**
 * A's fan-out to one target B (4.11 item 9). `root` absent: every follow from `from`.
 * - `cut`: `bye revoked` to the matching follow sockets, and a cut entry that refuses matching follows for
 *   FOLLOW_CUT_MS.
 * - `recheck`: close the matching sockets with WS_CLOSE.recheck; the shell reconnects and A vouches again.
 */
export type FollowCut = { from: ArtifactId; root?: FollowRootTag; mode: "cut" | "recheck" };

export interface ArtifactRPC {
  // --- lifecycle -------------------------------------------------------------------------------------

  /**
   * First publish: writes meta (version 1), the author's `members` row, and the author's Space entry.
   * `exists` if this DO already holds an artifact. One DO request for the publish itself (plus the Space).
   * `rate_limited` when `uploaded` would pass today's upload ceiling (UPLOAD_FILES_PER_DAY_MAX,
   * UPLOAD_BYTES_PER_DAY_MAX, together with people's uploads); else it is added to `agent_uploads` in the same write.
   */
  create(
    input: CreateInput,
  ): Promise<Ok<{ meta: ArtifactMeta; member: MemberRow }> | Err<"exists"> | Invalid | Err<"rate_limited">>;

  /**
   * Later publishes. Members only. `conflict` when baseVersion is not current (the caller deletes its
   * uploaded rev prefix). On success: version + 1, sockets get `reload` with a content token for the new rev,
   * every member's Space entry is updated, and `previousRev` is returned so the caller deletes it in `waitUntil`.
   * `uploaded` counts toward the day's upload ceiling exactly as in `create` (`rate_limited` past it). `vouched`:
   * the new version's edges whose voucher is the caller (ARCHITECTURE 4.11 item 3), in link order, for the link
   * checks; it holds ids only, never a voucher.
   */
  commitVersion(
    caller: Caller,
    input: CommitInput,
  ): Promise<
    | Ok<{ meta: ArtifactMeta; previousRev: Revision; vouched: ArtifactId[] }>
    | { ok: false; error: "conflict"; version: number; rev: Revision }
    | Denied
    | Invalid
    | Err<"rate_limited">
  >;

  /** Meta plus the caller's access. Members can read a trashed artifact's meta (`kartka_read` shows `trashed_at`). */
  getMeta(caller: Caller): Promise<Ok<{ meta: ArtifactMeta; access: Access & { ok: true } }> | Denied>;

  /** Who the caller is and at what level, after checking rows, expiry and the trash. */
  resolveAccess(caller: Caller): Promise<Access>;

  /**
   * Author only. Sets trashed_at, sets the single alarm at +TRASH_TTL_MS, closes every socket with
   * `bye: deleted`, and marks the artifact trashed in every member's Space.
   */
  trash(caller: MemberCaller): Promise<Ok<{ trashedAt: number }> | Denied>;

  /** Author only. Clears trashed_at, deletes the alarm, restores every member's Space entry. */
  restore(caller: MemberCaller): Promise<Ok | Denied>;

  // `alarm()` (DurableObject handler, not RPC): if still trashed, delete every key under artifactPrefixes(id),
  // remove the artifact from every member's Space, then `ctx.storage.deleteAll()`. Before the first delete it
  // persists `purging` and re-arms itself at +PURGE_RETRY_MS, so a run that fails or is cut off retries until done.

  // --- links (owner only) ----------------------------------------------------------------------------

  /** `expiresAt` is epoch ms or null. The caller mints the token from the returned id (tokens.ts). */
  createLink(
    caller: Caller,
    input: { person: string; level: LinkLevel; expiresAt: number | null },
  ): Promise<Ok<{ link: LinkRow }> | Denied | Invalid>;

  /** With the members, oldest first: the author sees who can edit in the same request. */
  listLinks(caller: Caller): Promise<Ok<{ links: LinkRow[]; members: MemberRow[] }> | Denied>;

  /** Sets revoked_at (idempotent) and closes that link's sockets with `bye: revoked`. */
  revokeLink(caller: Caller, linkId: LinkId): Promise<Ok<{ link: LinkRow }> | Denied>;

  // --- members (4.6) ---------------------------------------------------------------------------------

  /** No caller: the /open/<id> sign-in looks up the Access email. */
  getMemberByEmail(email: string): Promise<MemberRow | null>;

  /**
   * Author only (an editor gets `forbidden`); refused while trashed. `email` lowercase and trimmed, else
   * `invalid`. A new email becomes an editor with a fresh mid (`too_large` past MEMBERS_MAX); an existing member
   * stays as it is (`added: false`). Either way the member's Space row is upserted, awaited, and a failure
   * throws: the member row stays, and calling again repairs the Space row.
   */
  addMember(
    caller: MemberCaller,
    email: string,
  ): Promise<Ok<{ member: MemberRow; added: boolean; members: MemberRow[] }> | Denied | Invalid | Err<"too_large">>;

  /**
   * The author removes an editor; an editor removes only their own email (`left: true`). Allowed while trashed.
   * The author's own email is `forbidden`. Deletes the row and closes that member's sockets (`bye: revoked`) in one
   * synchronous run, then removes the Space row (awaited, throws). The author removing a non-member gets
   * `removed: false`; a caller removing their own email after a removal whose Space call failed gets `not_found`
   * like any non-member. Both still remove that email's Space row, so a retry repairs it. `members` only for the
   * author.
   */
  removeMember(
    caller: MemberCaller,
    email: string,
  ): Promise<Ok<{ removed: boolean; left: boolean; members?: MemberRow[] }> | Denied | Invalid>;

  // --- data (MCP tools; 5.1 rules) -------------------------------------------------------------------

  /** Live document or null (tombstones read as null). */
  dataGet(caller: Caller, path: DocPath): Promise<Ok<{ doc: LiveDoc | null; seq: number }> | Denied | Invalid>;

  /**
   * One `Store.page` of at most `maxBytes` (clamped to READ_PAGE_MIN_BYTES..READ_PAGE_MAX_BYTES, default the
   * max). `orderBy` with `since` is `invalid` (a feed is in seq order); so is a cursor `readCursorError` refuses.
   */
  dataQuery(
    caller: Caller,
    query: Query,
    opts?: { since?: number; cursor?: ReadCursor; maxBytes?: number },
  ): Promise<Ok<StorePage> | Denied | Invalid>;

  /**
   * `data_query {ref}` without a collection (ARCHITECTURE 7.1): live documents per collection path, nested ones too,
   * from `Store.counts(COLLECTIONS_ROWS_MAX, COLLECTIONS_MAX)`, with the access of `dataQuery`. `cut`: the counts are
   * lower bounds. `seq` is currentSeq().
   */
  dataCollections(caller: Caller): Promise<Ok<{ collections: Record<CollectionPath, number>; cut: boolean; seq: number }> | Denied>;

  /**
   * Level `data` or `owner`. Applies with `requireIfVersion: true`, then sends `changes` to every socket
   * (unless `replayed`). Validates the payload itself: a bad ops array or `writeId` (parseMcpWriteId) is
   * `Invalid`, more than OPS_PER_WRITE_MAX ops is `too_large` (both without index/path); per-op failures are
   * StoreWriteErr. `writeId` becomes the store's exact write mark under the caller's prefix ("Store" above), so
   * the same call sent again answers `replayed: true` with the documents' current v and seq.
   */
  dataWrite(
    caller: Caller,
    ops: WriteOp[],
    opts?: { writeId?: string },
  ): Promise<StoreWriteResult | Denied | Invalid | Err<"too_large">>;

  /**
   * data.json for a link or owner token (8, 9.4), or a follow (4.11). Read-only; writes one opens-log event (via
   * `data.json`). `rate_limited` past the strict count per link or member, which it shares with `agentView` (9.10
   * step 10); a follow takes none here (card A's `vouch` counts it). A follow is refused with `not_found` for every
   * reason.
   */
  dataJson(
    caller: LinkClaims | OwnerClaims | FollowClaims,
    opts?: DataJsonOptions,
  ): Promise<Ok<{ body: DataJson }> | Denied | Invalid | Err<"rate_limited">>;

  /**
   * The text view's one DO call (9.10 step 7). Read-only. The checks are those of `dataJson`, so the trash is refused
   * for every caller. A member caller is for the publish orphan check only. `head`: the head fields only, with no
   * document read, no counts and no open. Else `data` holds one `Store.page` in path order of at most
   * AGENT_VIEW_MAX_BYTES, from the start or after `after`, and the counts (none for a member). One opens-log event
   * (via `agent`) only for a link or owner token, or a follow, without `head`, `after` and `noOpen`. A link or owner
   * token takes one call of the strict count, `head` too (`rate_limited` past it); a member and a follow take none
   * (card A's `vouch` counts a follow). A follow (4.11) is refused with `not_found` for every reason.
   */
  agentView(
    caller: LinkClaims | OwnerClaims | MemberCaller | FollowClaims,
    opts?: AgentViewOptions,
  ): Promise<Ok<{ body: AgentView }> | Denied | Invalid | Err<"rate_limited">>;

  // --- files (9.5) -----------------------------------------------------------------------------------

  /**
   * Level `data` or `owner`. Called by shell/upload.ts before it streams the object to fileKey(id, file.id), so a
   * refused upload costs no R2 write; `size` is the declared Content-Length. `by` is the caller's person. `rev`:
   * the current publish, for the content token of the reply's URL. `rate_limited` once today's uploads would pass
   * UPLOAD_FILES_PER_DAY_MAX files or UPLOAD_BYTES_PER_DAY_MAX bytes, or today's page rows ROWS_PER_DAY_MAX (a file
   * is one row).
   */
  recordFile(
    caller: Caller,
    file: { id: FileId; name: string; type: string; size: number },
  ): Promise<Ok<{ file: FileRow; rev: Revision }> | Denied | Invalid | Err<"rate_limited">>;

  /**
   * recordFile's checks for a file of `size` bytes (level, revocation, trash, today's ceiling), writing nothing.
   * shell/upload.ts asks it before it buffers a photo or video to clean it, so a link that may not upload never makes
   * the shell hold or clean a body. recordFile checks again after cleaning.
   */
  canUpload(caller: Caller, size: number): Promise<Ok | Denied | Invalid | Err<"rate_limited">>;

  /** Drops the row recordFile just wrote for the same person, when the R2 put then failed; it no longer counts. */
  forgetFile(caller: Caller, fileId: FileId): Promise<Ok | Denied>;

  /** `rev`: the current publish, which the caller mints the URLs' content token for (contentFileUrl). */
  listFiles(caller: Caller): Promise<Ok<{ files: FileRow[]; rev: Revision }> | Denied>;

  /** `not_found` for an unknown file id. */
  getFile(caller: Caller, fileId: FileId): Promise<Ok<{ file: FileRow }> | Denied>;

  // --- links between cards (ARCHITECTURE 4.11) --------------------------------------------------------

  /**
   * Card A's answer to a follow to card `to` (4.11 item 5 step 4), after the Worker checked the root's MAC for A:
   * A exists and is not in the trash; the root (a link or owner token of A) passes A's own checks; `to` is in A's
   * `links`; that edge's voucher is still a member of A. Every refusal is `not_found`. No storage write and no log.
   * `count` (the routes that take a slot of A's link): once the root passes A's own checks, one call of A's strict
   * count of that link or member (9.10 step 10), shared with A's own data.json and text views; past it,
   * `rate_limited`, for any `to`.
   */
  vouch(
    root: PathClaims,
    to: ArtifactId,
    opts?: { count?: true },
  ): Promise<Ok<{ vouch: Vouch }> | Err<"not_found"> | Err<"rate_limited">>;

  /**
   * A's fan-out to this card (4.11 item 9). `cut`: `bye revoked` to the follow sockets from `from` (and `root`), and
   * a cut entry that refuses such follows for FOLLOW_CUT_MS. `recheck`: close them with WS_CLOSE.recheck. In memory
   * only; a card with no such sockets, or no artifact at all, only keeps the cut entry.
   */
  followCut(cut: FollowCut): Promise<void>;

  // --- WebSocket --------------------------------------------------------------------------------------

  /** Only the upgrade, built per FORWARD below. Anything else: 400. */
  fetch(request: Request): Promise<Response>;
}

// =========================================================================================================
// SpaceRPC (apps/core/src/do/space.ts). One SpaceDO per owner, name = lowercase email (spaceStub).
// Only ArtifactDO writes Space rows (create, commit, members, trash, restore, alarm); MCP only reads `list`.

export type SpaceEntry = {
  id: ArtifactId;
  title: string;
  role: MemberRole;
  updatedAt: number;
  trashedAt: number | null;
};

// =========================================================================================================
// Agent uploads (ARCHITECTURE 4.8, 9.8; Space DO table `uploads`, 5.3)
//
// kartka_upload declares files; each gets a PUT URL on the shell host, `/up/<space id>.<secret>`. The Space DO keeps
// only sha256(secret), and the upload id (the row key, also what the model names in a publish) is the first 16
// bytes of that hash, so the shell finds the row from the token alone and the id opens nothing. The shell stores
// the cleaned bytes at `stagedKey`; a publish claims them, copies them into its rev and then marks them used.

/** An upload id: base64url of the first 16 bytes of sha256(secret), 22 characters. */
export type UploadId = Brand<"UploadId">;
export const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{22}$/;

export function isUploadId(v: unknown): v is UploadId {
  return typeof v === "string" && UPLOAD_ID_RE.test(v);
}

/** Files one kartka_upload declares. */
export const UPLOAD_DECLARE_MAX = 20;
/** How long the PUT URL works. */
export const UPLOAD_TOKEN_TTL_MS = 15 * 60_000;
/** How long a staged upload waits for a publish; the R2 lifecycle rule on STAGED_PREFIX matches it (1 day). */
export const UPLOAD_KEEP_MS = 24 * 3_600_000;
/**
 * How long a publish holds the uploads it claimed (uploadsClaim) before another may claim them: longer than a
 * publish copies and commits, short enough that a publish that died without releasing frees them soon.
 */
export const UPLOAD_CLAIM_MS = 5 * 60_000;
/** Uploads one person may declare in UPLOAD_KEEP_MS (rows of the `uploads` table). */
export const UPLOADS_PER_SPACE_MAX = 500;
/** Declared bytes one person may have in UPLOAD_KEEP_MS. */
export const UPLOAD_BYTES_PER_SPACE_MAX = 2 * 1024 ** 3;
/** R2 prefix of staged uploads, outside every artifact's prefixes. */
export const STAGED_PREFIX = "up/";

/** Key of one staged upload: `up/<space id>/<upload id>`. */
export function stagedKey(spaceId: string, id: UploadId): string {
  return `${STAGED_PREFIX}${spaceId}/${id}`;
}

const SPACE_ID_RE = /^[0-9a-f]{64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const SECRET_BYTES = 32;

/** The path segment of an upload URL: `<space id>.<secret>`. Neither part contains ".". */
export function formatUploadToken(spaceId: string, secret: string): string {
  return `${spaceId}.${secret}`;
}

export function parseUploadToken(token: string): { spaceId: string; secret: string } | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [spaceId = "", secret = ""] = parts;
  return SPACE_ID_RE.test(spaceId) && SECRET_RE.test(secret) ? { spaceId, secret } : null;
}

function toBase64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function toHex(bytes: Uint8Array): string {
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** A fresh secret: 32 random bytes, base64url (43 characters). */
export function newUploadSecret(): string {
  return toBase64url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

/**
 * The row key and stored hash of a secret, or null when it is not exactly 32 bytes in canonical base64url (the last
 * character carries 2 unused bits; only the spelling with them zero is accepted, so one secret has one URL).
 */
export async function uploadKeyOf(secret: string): Promise<{ id: UploadId; tokenHash: string } | null> {
  if (!SECRET_RE.test(secret)) return null;
  let bin: string;
  try {
    bin = atob(secret.replaceAll("-", "+").replaceAll("_", "/") + "=");
  } catch {
    return null;
  }
  if (bin.length !== SECRET_BYTES) return null;
  const bytes = new Uint8Array(SECRET_BYTES);
  for (let i = 0; i < SECRET_BYTES; i++) bytes[i] = bin.charCodeAt(i);
  if (toBase64url(bytes) !== secret) return null;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return { id: toBase64url(hash.subarray(0, 16)) as UploadId, tokenHash: toHex(hash) };
}

/** One declared file. `sha256` (lowercase hex) and `size` are of the original bytes; `type` is the path's type. */
export type UploadDeclare = { path: AssetPath; size: number; sha256: string; type: string };

/** What uploadsCreate hands back once per file; the secret is never stored. `expiresAt`: epoch ms. */
export type UploadTicket = { id: UploadId; secret: string; expiresAt: number };

export type UploadState = "pending" | "stored" | "used";

/** The staged object: size and sha256 of the stored (cleaned) bytes; `cleaned`: the cleaner removed something. */
export type StoredUpload = { size: number; sha256: string; cleaned: boolean };

export type UploadRecord = {
  id: UploadId;
  path: AssetPath;
  /** Declared: of the original bytes. */
  size: number;
  sha256: string;
  type: string;
  /** The `ref` given to kartka_upload, or null for any artifact of the same person. */
  artifactId: ArtifactId | null;
  state: UploadState;
  stored: StoredUpload | null;
  tokenExp: number;
  createdAt: number;
};

/** A claimed upload, ready to copy: `key` is its staged object, `size` and `sha256` of the stored bytes. */
export type StagedUpload = { id: UploadId; path: AssetPath; key: string; size: number; sha256: string; type: string };

export interface SpaceRPC {
  /** Insert or replace the row for `entry.id`. */
  upsert(entry: SpaceEntry): Promise<void>;

  /**
   * Newest `updatedAt` first. `trashed` false or absent: only entries not in the trash; true: only trashed.
   * `query`: case-insensitive substring of the title (LIKE with `%`, `_` and `\` escaped).
   */
  list(opts?: { query?: string; trashed?: boolean }): Promise<SpaceEntry[]>;

  /** No-op if the row is absent. */
  markTrashed(id: ArtifactId, at: number): Promise<void>;
  restore(id: ArtifactId): Promise<void>;
  remove(id: ArtifactId): Promise<void>;

  // --- agent uploads (9.8). All times epoch ms. uploadsCreate and uploadsClaim first delete rows older than
  // UPLOAD_KEEP_MS; the others need not (a token lives 15 minutes, a lease 5).

  /**
   * kartka_upload: `rate_limited` when the rows left plus `files` would pass UPLOADS_PER_SPACE_MAX, or their
   * declared bytes UPLOAD_BYTES_PER_SPACE_MAX; `retryAt` is when the oldest row expires. Else one `pending` row per
   * file (token for UPLOAD_TOKEN_TTL_MS) and the tickets in input order. `artifactId` binds every upload to that
   * artifact; null leaves them free.
   */
  uploadsCreate(
    files: readonly UploadDeclare[],
    artifactId: ArtifactId | null,
    now: number,
  ): Promise<Ok<{ tickets: UploadTicket[] }> | (Err<"rate_limited"> & { retryAt: number })>;

  /** The row when `tokenHash` matches, it is not `used` and `now < tokenExp`; else null (the PUT's 404). */
  uploadFind(id: UploadId, tokenHash: string, now: number): Promise<UploadRecord | null>;

  /**
   * After the staged put. Same check as uploadFind; a `pending` row becomes `stored` with these values, a `stored`
   * one stays as it is (a racing or repeated PUT). Returns the row after, or null.
   */
  uploadStored(id: UploadId, tokenHash: string, stored: StoredUpload, now: number): Promise<UploadRecord | null>;

  /**
   * A publish names these uploads for `artifactId`. Checked in order: unknown, older than UPLOAD_KEEP_MS, or never
   * sent before its URL expired is `not_found`; not stored yet, used, named twice, or bound to another artifact is
   * `invalid`; held by another publish's live lease is `conflict`; each with a reason. All pass or none: then every
   * row gets the lease `nonce` until `now + UPLOAD_CLAIM_MS`, in one synchronous write, so two publishes never
   * both hold one upload.
   */
  uploadsClaim(
    ids: readonly UploadId[],
    artifactId: ArtifactId,
    now: number,
    nonce: string,
  ): Promise<Ok<{ uploads: StagedUpload[] }> | { ok: false; error: "not_found" | "invalid" | "conflict"; upload: UploadId; reason: string }>;

  /** After a commit: marks the rows `used` and deletes their staged objects. */
  uploadsUse(ids: readonly UploadId[], now: number): Promise<void>;

  /** A publish that claimed these uploads failed before its commit: drops its lease, so they may be used again. */
  uploadsRelease(ids: readonly UploadId[], nonce: string): Promise<void>;
}

// =========================================================================================================
// Typed stubs. Pass `env.ARTIFACT` / `env.SPACE` from either Worker.

/** What both Workers' DO namespaces have in common; keeps this file free of `Env`. */
export type NamespaceLike = { idFromName(name: string): DurableObjectId; get(id: DurableObjectId): unknown };

export type ArtifactStub = ArtifactRPC;
export type SpaceStub = SpaceRPC;

/** The Artifact DO of `id` (DO name = artifact id). Only call with an id that passed `isArtifactId`. */
export function artifactStub(ns: NamespaceLike, id: ArtifactId): ArtifactStub {
  return ns.get(ns.idFromName(id)) as ArtifactStub;
}

/** The Space DO of an owner (DO name = lowercase, trimmed email). */
export function spaceStub(ns: NamespaceLike, email: string): SpaceStub {
  return ns.get(ns.idFromName(email.trim().toLowerCase())) as SpaceStub;
}

/** A namespace that also takes hex ids (the shell's `/up` reaches the Space DO without the email, 4.8). */
export type SpaceNamespaceLike = NamespaceLike & { idFromString(id: string): DurableObjectId };

/** The Space DO of a hex id from an upload token, or null when the id is not of this namespace. */
export function spaceStubById(ns: SpaceNamespaceLike, spaceId: string): SpaceStub | null {
  let id: DurableObjectId;
  try {
    id = ns.idFromString(spaceId);
  } catch {
    return null;
  }
  return ns.get(id) as SpaceStub;
}

// =========================================================================================================
// FORWARD: how the shell host's routes (src/shell/) reach the Artifact DO
//
// Decision: RPC for everything except the WebSocket upgrade. data.json -> `dataJson(claims, ...)`, upload ->
// `recordFile(claims, ...)` then the R2 put (and `forgetFile` if the put fails); no HTTP request is forwarded into
// the DO for them.
//
// The upgrade is the only `fetch()` into ArtifactDO, and the forwarder MUST build a fresh request:
//   new Request(DO_WS_URL, { headers: { Upgrade: "websocket", [CLAIMS_HEADER]: JSON(claims),
//                                       [UPGRADE_META_HEADER]: JSON(meta) } })
// - Never `new Request(request, ...)` and never copy client headers: a client-supplied X-Kartka-Claims, cookies,
//   Authorization or the Sec-WebSocket-Protocol carrying the token must not reach the DO.
// - `claims` is the `SocketClaims` that verifySocketToken returned (link, owner or view), not anything parsed from
//   the client. View claims go as JSON exactly like the others: {"kind":"view","subject":"link","linkId","exp"} or
//   {"kind":"view","subject":"member","mid","exp"}.
// - The DO answers 101 with `Sec-WebSocket-Protocol: kartka.v1` (never the token) and the Worker returns that
//   response untouched.
// - ArtifactDO.fetch accepts only GET + `Upgrade: websocket` + a claims header that parses as SocketClaims
//   (else 400), then checks rows like any Caller. A bad row answers the socket with `bye` and close 4000.

export const DO_WS_URL = "https://artifact.internal/ws";
export const UPGRADE_META_HEADER = "X-Kartka-Meta";

/** Request facts the DO cannot see itself (the forwarded request is fresh). */
export type UpgradeMeta = { country: string | null };

// =========================================================================================================
// Opens log (decision 21): Workers Analytics Engine dataset `opensDataset` (kartka.config.json), binding OPENS
// of the Worker.
// Only ArtifactDO writes it: once per accepted socket (via `ws`, or `chat` when the socket came with a view session,
// so every reconnect is another event), once per `dataJson` (via `data.json`), and once per text view (via `agent`:
// `agentView` for a link or owner token without `head`, `after` and `noOpen`, 9.10 step 7). `chat` keeps an owner's
// look at a person's link in Claude apart from that person opening it (4.7).
// Never write tokens, emails or URLs into it.

export type OpenVia = "ws" | "chat" | "data.json" | "agent";

export type OpenEvent = {
  /** Epoch ms (the AE `timestamp`). */
  at: number;
  via: OpenVia;
  subject: "link" | "member";
  /** linkId or mid. For an open through another card (`from`), the id of that card's link or member. */
  id: string;
  person: string;
  country: string | null;
  /**
   * The card that the person came through (ARCHITECTURE 4.11 item 10); absent for a direct open. The build stage
   * adds it as a sixth blob to OPENS_LAYOUT ("" for a direct open), so old rows read as direct opens.
   */
  from?: ArtifactId;
};

/**
 * writeDataPoint layout: `indexes: [artifactId]`, `blobs` in this order (country "" when unknown; from "" for a direct
 * open, else the id of the card the person came through, 4.11 item 10), `doubles: [1]`. Readers select blob1..blob6
 * accordingly and use SUM(_sample_interval) for counts. Rows from before blob6 read it as "": direct opens.
 */
export const OPENS_LAYOUT = { index: "artifactId", blobs: ["via", "subject", "id", "person", "country", "from"] } as const;

/**
 * Reads the opens log for `link_log` (MCP module). Production implementation queries ANALYTICS_SQL
 * (`events.analyticsEngine."<dataset>"`); tests inject a fake (the binding has no local implementation).
 */
export type OpensQuery = {
  /** One link or member. */
  id?: string;
  /** Epoch ms, inclusive. */
  since?: number;
  /** Epoch ms, exclusive; whole seconds (the log's resolution). */
  before?: number;
  /** Rows to skip at the top of the order (a page boundary inside one second). */
  offset?: number;
  /** Default 100. */
  limit?: number;
};

/** The opens of one subject through one via from one country: one row of the link_log summary query (7.1). */
export type OpenGroup = Omit<OpenEvent, "at"> & {
  /** SUM(_sample_interval): a sampled row counts as the opens it stands for. */
  opens: number;
  /** Epoch ms of the first and the last open. */
  first: number;
  last: number;
};

export interface OpensReader {
  /** Newest first, ties in a fixed order over every column, so `before` + `offset` pages deterministically. */
  list(artifactId: ArtifactId, opts?: OpensQuery): Promise<OpenEvent[]>;
  /** One group per (subject, id, person, via, country), newest `last` first, at most OPENS_GROUPS_MAX of them. */
  summary(artifactId: ArtifactId, opts?: Pick<OpensQuery, "id" | "since">): Promise<OpenGroup[]>;
}

// =========================================================================================================
// Error mapping at the edges (shared so every surface answers alike)

/** HTTP status for an RPC error, used by the shell host's routes (data.json, uploads) and u.kartka. */
export const HTTP_STATUS: Readonly<Record<AccessError | "forbidden" | "invalid" | "too_large" | "rate_limited", number>> = {
  not_found: 404,
  revoked: 410,
  expired: 410,
  trashed: 410,
  forbidden: 403,
  invalid: 400,
  too_large: 413,
  rate_limited: 429,
};

/** Bridge/page error code for an access error (proto `ErrorCode`). */
export const ACCESS_TO_ERROR_CODE: Readonly<Record<AccessError, ErrorCode>> = {
  not_found: "not_found",
  revoked: "revoked",
  expired: "expired",
  trashed: "revoked",
};
