// The Artifact DO contract (ARCHITECTURE 3.1 and 5.2): its callers and rows, the
// paged reads and writes it passes on, the inputs and answers of its RPC, and follow access between cards. The
// other contracts beside it: fault.ts (results), space-rpc.ts, r2-keys.ts, forward.ts, opens.ts, stubs.ts; the
// Store itself is do/store.ts.
//
// These files are imported by the Worker's modules, its tests and the browser code, so they must stay free of the
// global `Env`, node types and generated files. Every timestamp in a DO row or an RPC argument is epoch
// milliseconds; token `exp` values (tokens/mac.ts) are unix seconds.
//
// RPC rules (all of ArtifactRPC and SpaceRPC):
// - One DO request per flow (ARCHITECTURE 11): a method that acts for someone takes that someone (`Caller`)
//   and checks access itself. Never call `resolveAccess` first and then a data method.
// - Expected failures are returned, not thrown: `{ ok: false, error }`. A throw means a bug or an outage.
// - Arguments and results are plain structured-clone data (no class instances, no functions, no stubs).
// - Stubs are typed through `artifactStub` / `spaceStub` (stubs.ts).

import type { CollectionPath, DocPath, DocSnapshot, LiveDoc, Query, WriteOp, WriteResult } from "@kartka/proto/data";
import { isDocPath, parentOf } from "@kartka/proto/paths";
import { parseWriteId } from "@kartka/proto/ws";
import type { ArtifactId, FileId, LinkId, MemberId, Revision } from "@kartka/proto/ids";
import type { LinkLevel } from "@kartka/proto/share";
import type { Level, WriteMark } from "@kartka/proto/ws";
import type { AccessError, Denied, Err, ExtendRefused, Invalid, Ok } from "./fault.ts";
import type { Manifest } from "./r2-keys.ts";
import { DAY_MS, HOUR_MS, MINUTE_MS } from "../lib/time.ts";
import type { LinkClaims, OwnerClaims, RootClaims, SocketClaims } from "../tokens/mac.ts";

// =========================================================================================================
// Callers and access

export type MemberRole = "author" | "editor";

/**
 * An owner or editor identified by Cloudflare Access (MCP on `<domain>/mcp`). `email` is lowercase and trimmed; the
 * MCP module normalizes it from the Access JWT before calling.
 */
export type MemberCaller = { kind: "member"; email: string };

/**
 * Who is calling, already proven by the caller's Worker:
 * - `SocketClaims` (tokens/mac.ts): an HMAC-verified link token (the shell host's routes, or MCP when an agent passes a
 *   person's link as `ref`), an owner token (`/ws` and `/api` only: /open mints it, decision 118, and no address
 *   takes it, item B2), or a chat viewer's view session (`/ws` and `/api` only, 4.7).
 *   A view session acts exactly as the link or member it was minted for (same rows, same level), after its own
 *   `exp` check; the DO logs its socket with via `chat`. A link's session hears no reason for a refusal, as the
 *   link itself, whoever asked for it (decision 119).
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

/** A person's uploaded file. `type` is decided by the server (routes/people/upload.ts), never taken from the client. */
export type FileRow = { id: FileId; name: string; type: string; size: number; by: string; at: number };

/** The most rows one listFiles page holds: more than one MCP answer has room for (about 80 B a row at the least). */
export const LIST_FILES_LIMIT_MAX = 1000;

/**
 * A page of listFiles: the rows after a row (its `at` and id, compared as SQLite compares TEXT; any string of at most
 * 64 characters, as a cursor carries it), at most `limit` of them.
 */
export type FilesPage = { after?: { at: number; id: string }; limit: number };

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

/** C0 controls and DEL: refused in one-line texts (a title, a file name). A person has the wider proto PERSON_BAD_RE. */
export const CONTROL_RE = /[\u0000-\u001f\u007f]/;

const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;
/** Longest email of a member (RFC 5321's path limit). */
export const EMAIL_MAX = 254;

/** Emails reach the DO lowercase and trimmed (CODEMAP 2); anything else is a caller bug. */
export function isEmail(v: unknown): v is string {
  return typeof v === "string" && v.length <= EMAIL_MAX && v === v.trim().toLowerCase() && EMAIL_RE.test(v);
}
/** The DO's 366-day bound allows this much more: the caller's clock may run ahead of the DO's. */
export const LINK_EXPIRES_SLACK_MS = MINUTE_MS;
/** Trash lifetime before the alarm deletes everything (decision 14). */
export const TRASH_TTL_MS = 30 * DAY_MS;
/**
 * A purge that fails or is cut off runs again this much later, from the same single alarm (9.6). Longer than an
 * alarm handler may run (15 min wall time), so a retry never fires while the previous run still deletes.
 */
export const PURGE_RETRY_MS = HOUR_MS;
/**
 * Members of one artifact, the author included (4.6). Each publish, trash and restore costs one Space request
 * per member, and member lists ride in MCP answers, so the list stays short.
 */
export const MEMBERS_MAX = 20;

// =========================================================================================================
// Paged reads and writes of documents: what the Store (do/store.ts) answers and the RPC passes on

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

/** commitVersion's refusal of a stale `baseVersion`: the version and rev now, so the caller can tell what changed. */
export type VersionConflict = { ok: false; error: "conflict"; version: number; rev: Revision };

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

/**
 * `null` when `c` is a well-formed cursor for `query`, else why not. A cursor must match the read mode
 * (orderBy or not; a feed cursor only without orderBy) and point into `query.collection` (any document when
 * the read covers the whole artifact, `query` null).
 */
export function readCursorError(c: unknown, query: Query | null): string | null {
  const isNonNegativeInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (typeof c !== "object" || c === null || Array.isArray(c)) return "not a cursor";
  const r = c as Record<string, unknown>;
  if (!isDocPath(r["path"]) || (query !== null && parentOf(r["path"]) !== query.collection))
    return "cursor from another collection";
  const ordered = query?.orderBy !== undefined;
  const keys = Object.keys(r).sort().join(",");
  switch (r["by"]) {
    case "path":
      return !ordered && keys === "by,path" ? null : "cursor from another query";
    case "seq":
      return !ordered && keys === "by,path,seq" && isNonNegativeInt(r["seq"]) && r["seq"] > 0
        ? null
        : "cursor from another query";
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

// =========================================================================================================
// ArtifactRPC (do/artifact/index.ts, `class ArtifactDO extends DurableObject<Env> implements ArtifactRPC`)

/**
 * Agent-uploaded files a commit brings (9.3 step 5): how many, and their stored bytes. They have no `files` row, so
 * the DO adds them to the `agent_uploads` row of `counters` and counts them toward the day's upload ceiling (10.2
 * item 8).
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
  /** The version's edges (ARCHITECTURE 4.11 item 1): at most EDGES_MAX ids, in link order, without `id`. Absent: none. */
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

/** Body of `GET /<id>/<token>/data.json` (routes/people/serve.ts answer serializes it as is). */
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
  /**
   * The GET of a preview title (9.10 step 9). Only with `head`, else `invalid`. A link or owner token then counts in
   * its preview budget, not in its reads (decision 114). A shape that is `invalid` for any reason counts as a read.
   */
  preview?: true;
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
// Links between cards: follow access (ARCHITECTURE 4.11, decisions 87 and 88)
//
// Card A's published files link to card B (`kartka:<B>`). A person who holds a link or owner token of A opens B
// through A with the follow token `<A>~<token of A>` in B's path. The Worker checks the HMAC for A, A vouches
// (`vouch`), and only then B checks itself with `FollowClaims`. These types are frozen by the spec stage; the build
// stages add `vouch` and `followCut` to ArtifactRPC, FollowClaims to Caller and to the callers of dataJson and
// agentView, `reach` to ArtifactMeta, and a `follow` kind to Subject (ARCHITECTURE 4.11).

/** Most edges one version keeps: the first distinct ids in link order (4.11 item 1). */
export const EDGES_MAX = 100;
/** Most edges that a text view lists under "Other kartka pages this page links to" (9.10 step 11). */
export const EDGES_SHOWN_MAX = 20;
/**
 * Most edges that a publish checks for the link warnings, one `getMeta` as the publisher each (7), among the edges that
 * the publisher vouches for.
 */
export const EDGE_CHECKS_MAX = 10;
/** A hard cut keeps B from accepting matching follows for this long; in memory only (4.11 item 9). */
export const FOLLOW_CUT_MS = MINUTE_MS;
/** A follow socket closes with WS_CLOSE.recheck this long after it opened, so that A vouches again (4.11 item 8). */
export const FOLLOW_RECHECK_MS = 12 * HOUR_MS;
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
   * The email of the edge's voucher: the member of A who published the version that added the edge to `to` (its
   * `edges` row). B checks that it is a member of B: the delegation rule.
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
   * UPLOAD_BYTES_PER_DAY_MAX, together with people's uploads); else it is added to the `agent_uploads` counter in the
   * same transaction.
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
    | VersionConflict
    | Denied
    | Invalid
    | Err<"rate_limited">
  >;

  /** Meta plus the caller's access. Members can read a trashed artifact's meta (`kartka_read` shows `trashed_at`). */
  getMeta(caller: Caller): Promise<Ok<{ meta: ArtifactMeta; access: Access & { ok: true } }> | Denied>;

  /** Who the caller is and at what level, after checking rows, expiry and the trash. */
  resolveAccess(caller: Caller): Promise<Access>;

  /**
   * Author only, as the Access caller (item B11: an owner token or a view session gets `not_found`). Sets trashed_at,
   * sets the single alarm at +TRASH_TTL_MS, closes every socket with `bye: deleted`, and marks the artifact trashed in
   * every member's Space.
   */
  trash(caller: MemberCaller): Promise<Ok<{ trashedAt: number }> | Denied>;

  /**
   * Author only, as the Access caller (item B11: an owner token or a view session gets `not_found`). Clears
   * trashed_at, deletes the alarm, restores every member's Space entry.
   */
  restore(caller: MemberCaller): Promise<Ok | Denied>;

  // `alarm()` (DurableObject handler, not RPC): if still trashed, delete every key under artifactPrefixes(id),
  // remove the artifact from every member's Space, then `ctx.storage.deleteAll()`. Before the first delete it
  // persists `purging` and re-arms itself at +PURGE_RETRY_MS, so a run that fails or is cut off retries until done.

  // --- links (owner only) ----------------------------------------------------------------------------
  // The callers are Access-verified members: MCP, and the share panel's request on `/open/<id>` (routes/owner/,
  // 9.14; decision 120). Each method requires the owner level, as every owner method does, and the Access caller
  // itself: an owner token or a member's view session gets `not_found` (it passes the owner level as the member's
  // row), so no later call site can give a token a link.

  /**
   * `expiresAt` is epoch ms or null (no expiry): in the future, and at most EXPIRES_IN_MAX_S (domain/sharing.ts) plus
   * LINK_EXPIRES_SLACK_MS ahead, else `invalid`. `too_large` at SHARE_LINKS_WORKING_MAX working links. Each create
   * deletes the ended rows past the newest SHARE_LINKS_ENDED_KEPT (by the end time). The person must pass
   * PERSON_BAD_RE and be well-formed. The caller mints the token from the returned id (tokens/mac.ts).
   */
  createLink(
    caller: MemberCaller,
    input: { person: string; level: LinkLevel; expiresAt: number | null },
  ): Promise<Ok<{ link: LinkRow }> | Denied | Invalid | Err<"too_large">>;

  /** With the members, oldest first: the author sees who can edit in the same request. */
  listLinks(caller: MemberCaller): Promise<Ok<{ links: LinkRow[]; members: MemberRow[] }> | Denied>;

  /**
   * Sets revoked_at (idempotent) and closes that link's sockets with `bye: revoked`. It fans the follow cut out to
   * every edge (4.11 item 9), also on a repeat, so a repeat repairs a fan-out that failed.
   */
  revokeLink(caller: MemberCaller, linkId: LinkId): Promise<Ok<{ link: LinkRow }> | Denied>;

  /**
   * Moves a working link's end (decision 122): `by` seconds after its end, or after now with `fromNow` (a link with
   * no end only), or no end (`by` null). The token stays, so the person's URL keeps working. A link that is unknown,
   * revoked or expired is `not_found`: an extend never revives one. The new end is at most EXPIRES_IN_MAX_S
   * (domain/sharing.ts) after the DO's clock. A refusal of the input that depends on the row carries `field` and
   * `why` (ExtendRefused; for one release also `reason`, contracts/compat.ts); a malformed input (the Worker checked it first) is a bare `invalid`. The link's own sockets get the
   * new `until`, and a change fans `recheck` out to the edges (4.11 item 8).
   */
  extendLink(
    caller: MemberCaller,
    linkId: LinkId,
    input: { by: number | null; fromNow: boolean },
  ): Promise<Ok<{ link: LinkRow }> | Denied | Invalid | ExtendRefused>;

  // --- members (4.6) ---------------------------------------------------------------------------------

  /** No caller: the /open/<id> sign-in looks up the Access email. */
  getMemberByEmail(email: string): Promise<MemberRow | null>;

  /**
   * Author only (an editor gets `forbidden`), as the Access caller (item B11: an owner token or a view session gets
   * `not_found`); refused while trashed. `email` lowercase and trimmed, else
   * `invalid`. A new email becomes an editor with a fresh mid (`too_large` past MEMBERS_MAX); an existing member
   * stays as it is (`added: false`). Either way the member's Space row is upserted, awaited, and a failure
   * throws: the member row stays, and calling again repairs the Space row.
   */
  addMember(
    caller: MemberCaller,
    email: string,
  ): Promise<Ok<{ member: MemberRow; added: boolean; members: MemberRow[] }> | Denied | Invalid | Err<"too_large">>;

  /**
   * The author removes an editor; an editor removes only their own email (`left: true`). Only as the Access caller
   * (item B11: an owner token or a view session gets `not_found`). Allowed while trashed.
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
  dataCollections(
    caller: Caller,
  ): Promise<Ok<{ collections: Record<CollectionPath, number>; cut: boolean; seq: number }> | Denied>;

  /**
   * Level `data` or `owner`. Applies with `requireIfVersion: true`, then sends `changes` to every socket
   * (unless `replayed`). Validates the payload itself: a bad ops array or `writeId` (parseMcpWriteId) is
   * `Invalid`, more than OPS_PER_WRITE_MAX ops is `too_large` (both without index/path); per-op failures are
   * StoreWriteErr. `writeId` becomes the store's exact write mark under the caller's prefix (do/store.ts "Store"), so
   * the same call sent again answers `replayed: true` with the documents' current v and seq.
   */
  dataWrite(
    caller: Caller,
    ops: WriteOp[],
    opts?: { writeId?: string },
  ): Promise<StoreWriteResult | Denied | Invalid | Err<"too_large">>;

  /**
   * data.json for a link or owner token (8, 9.4), or a follow (4.11). Read-only; writes one opens-log event (via
   * `data.json`). `rate_limited` past the strict count per link or member, in the reads budget that it shares with
   * `agentView` (9.10 step 10); a follow takes none here (card A's `vouch` counts it). A follow is refused with
   * `not_found` for every reason.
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
   * token takes one call of the strict count, `head` too (`rate_limited` past it): in its reads, or with `preview` in
   * its preview budget (decision 114); a member and a follow take none (card A's `vouch` counts a follow). A follow
   * (4.11) is refused with `not_found` for every reason.
   */
  agentView(
    caller: LinkClaims | OwnerClaims | MemberCaller | FollowClaims,
    opts?: AgentViewOptions,
  ): Promise<Ok<{ body: AgentView }> | Denied | Invalid | Err<"rate_limited">>;

  // --- files (9.5) -----------------------------------------------------------------------------------

  /**
   * Level `data` or `owner`. Called by routes/people/upload.ts before it streams the object to fileKey(id, file.id), so
   * a refused upload costs no R2 write; `size` is the declared Content-Length. `by` is the caller's person. `rev`:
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
   * routes/people/upload.ts asks it before it buffers a photo or video to clean it, so a link that may not upload never
   * makes the shell hold or clean a body. recordFile checks again after cleaning.
   */
  canUpload(caller: Caller, size: number): Promise<Ok | Denied | Invalid | Err<"rate_limited">>;

  /** Drops the row recordFile just wrote for the same person, when the R2 put then failed; it no longer counts. */
  forgetFile(caller: Caller, fileId: FileId): Promise<Ok | Denied>;

  /**
   * Oldest first (`at`, then id). `rev`: the current publish, which the caller mints the URLs' content token for
   * (contentFileUrl). `page` (added in R1, CODEMAP rule 11): the rows after `after` (a row's `at` and id), at most
   * `limit` of them (1 to LIST_FILES_LIMIT_MAX); a malformed page is `invalid`. A DO of an older release ignores
   * `page` and answers every row, so the caller cuts the page itself too.
   */
  listFiles(caller: Caller, page?: FilesPage): Promise<Ok<{ files: FileRow[]; rev: Revision }> | Denied | Invalid>;

  /** `not_found` for an unknown file id. */
  getFile(caller: Caller, fileId: FileId): Promise<Ok<{ file: FileRow }> | Denied>;

  // --- links between cards (ARCHITECTURE 4.11) --------------------------------------------------------

  /**
   * Card A's answer to a follow to card `to` (4.11 item 5 step 4), after the Worker checked the root's MAC for A:
   * A exists and is not in the trash; the root (a link or owner token of A) passes A's own checks; `to` is in A's
   * `links`; that edge's voucher is still a member of A. Every refusal is `not_found`. No storage write and no log.
   * `count` (the routes that take a slot of A's link): once the root passes A's own checks, one call of A's strict
   * count of that link or member (9.10 step 10) in its follow budget, apart from A's own data.json, text views and
   * preview title (decision 114); past it, `rate_limited`, for any `to`.
   */
  vouch(
    root: RootClaims,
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
