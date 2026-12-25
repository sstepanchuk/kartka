// The card's data over RPC (store.ts holds the documents): MCP's reads and writes, data.json, and the agent's text
// view (9.4, 9.10). A socket's reads and writes are sockets/protocol.ts.

import type { CollectionPath, DocPath, ErrorCode, LiveDoc, Query, WriteOp } from "@kartka/proto/data";
import { isNonNegativeInt, validateQuery, validateWriteOps } from "@kartka/proto/guards";
import { isPlainObject } from "@kartka/proto/json";
import { isCollectionPath, isDocPath } from "@kartka/proto/paths";
import type { WriteMark } from "@kartka/proto/ws";
import {
  AGENT_VIEW_COUNT_ROWS_MAX,
  AGENT_VIEW_COUNTS_MAX,
  AGENT_VIEW_MAX_BYTES,
  COLLECTIONS_MAX,
  COLLECTIONS_ROWS_MAX,
  parseMcpWriteId,
  READ_PAGE_MAX_BYTES,
  READ_PAGE_MIN_BYTES,
  readCursorError,
  type AgentView,
  type AgentViewOptions,
  type ArtifactMeta,
  type Caller,
  type DataJson,
  type DataJsonOptions,
  type DocStub,
  type FollowClaims,
  type MemberCaller,
  type ReadCursor,
  type StorePage,
  type StoreWriteResult,
  type Subject,
} from "../../contracts/artifact-rpc.ts";
import type { Denied, Err, Invalid, Ok } from "../../contracts/fault.ts";
import type { OpenVia } from "../../contracts/opens.ts";
import { budgetKey, grantParts, markClient, presented, type Grant } from "../../domain/caller.ts";
import { PERSON_ROUTE } from "../../domain/policy.ts";
import type { LinkClaims, OwnerClaims } from "../../tokens/mac.ts";
import type { StoreWriteMark } from "../store.ts";
import { byOf, need, type Granted } from "./access.ts";
import type { Card } from "./card.ts";
import { err } from "./input.ts";
import { logOpen } from "./opens.ts";

type QueryOpts = { since?: number; cursor?: ReadCursor; maxBytes?: number };

/** `more` and `after` of a cut page in path order (data.json, agentView): the next page starts after `after`. */
function cutOf(next: ReadCursor | undefined): { more?: true; after?: DocPath } {
  return next === undefined ? {} : { more: true, after: next.path };
}

/**
 * An MCP write mark under its grant's prefix ("Store" in store.ts; domain/caller.ts markClient): never equal to a
 * tab's or another grant's. Exact: agents send writes in any order, so only the same id is a retry.
 */
function agentMark(grant: Grant, mark: WriteMark): StoreWriteMark {
  return { client: markClient(grant, mark.client), n: mark.n, exact: true };
}

/** dataQuery's options for `query`: `since` only in seq order, a cursor of this query, a byte budget. */
function isQueryOpts(opts: QueryOpts | undefined, query: Query): boolean {
  const since = opts?.since;
  const cursor = opts?.cursor;
  const max = opts?.maxBytes;
  if (since !== undefined && (!isNonNegativeInt(since) || query.orderBy !== undefined)) return false;
  if (cursor !== undefined && readCursorError(cursor, query) !== null) return false;
  return max === undefined || isNonNegativeInt(max);
}

export async function dataGet(
  card: Card,
  caller: Caller,
  path: DocPath,
): Promise<Ok<{ doc: LiveDoc | null; seq: number }> | Denied | Invalid> {
  const a = need(card, caller, "view");
  if (!a.ok) return a;
  if (!isDocPath(path)) return err("invalid");
  const store = card.db();
  const d = store.get(path);
  return { ok: true, doc: d && !d.deleted ? d : null, seq: store.currentSeq() };
}

export async function dataQuery(
  card: Card,
  caller: Caller,
  query: Query,
  opts?: QueryOpts,
): Promise<Ok<StorePage> | Denied | Invalid> {
  const a = need(card, caller, "view");
  if (!a.ok) return a;
  if (validateQuery(query) !== null || !isQueryOpts(opts, query)) return err("invalid");
  const since = opts?.since;
  const cursor = opts?.cursor;
  const max = opts?.maxBytes;
  const r = card.db().page(query, {
    maxBytes: Math.min(Math.max(max ?? READ_PAGE_MAX_BYTES, READ_PAGE_MIN_BYTES), READ_PAGE_MAX_BYTES),
    ...(since !== undefined ? { since } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  });
  return { ok: true, ...r };
}

export async function dataCollections(
  card: Card,
  caller: Caller,
): Promise<Ok<{ collections: Record<CollectionPath, number>; cut: boolean; seq: number }> | Denied> {
  const a = need(card, caller, "view");
  if (!a.ok) return a;
  const store = card.db();
  const { counts, cut } = store.counts(COLLECTIONS_ROWS_MAX, COLLECTIONS_MAX);
  return { ok: true, collections: counts, cut, seq: store.currentSeq() };
}

export async function dataWrite(
  card: Card,
  caller: Caller,
  ops: WriteOp[],
  opts?: { writeId?: string },
): Promise<StoreWriteResult | Denied | Invalid | Err<"too_large">> {
  const a = need(card, caller, "data");
  if (!a.ok) return a;
  // AGENT_TOOL takes no follow (access answers it not_found): the grant is this card's link or member.
  const s = a.subject;
  if (s.kind === "follow") return err("not_found");
  const bad: ErrorCode | null = validateWriteOps(ops);
  if (bad === "too_large") return err("too_large");
  if (bad !== null) return err("invalid");
  const id = opts?.writeId;
  const mark = id === undefined ? undefined : parseMcpWriteId(id);
  if (mark === null) return err("invalid");
  const r = card.db().applyWrite(ops, byOf(s), {
    requireIfVersion: true,
    ...(mark !== undefined ? { writeId: agentMark(s, mark) } : {}),
  });
  if (r.ok && !r.replayed && r.changed.length > 0)
    card.sockets.broadcast({ t: "changes", seq: r.seq, docs: r.changed });
  return r;
}

/**
 * The checks of `dataJson` and `agentView` (9.4, 9.10 step 7): a link or owner token, or a follow (4.11), at level
 * `view`, and for `agentView` also a member. The trash is refused for every caller, unlike `getMeta`. Then a link or
 * owner token takes one call of the strict count (9.10 step 10) in `budget` (its reads, or the preview title), after
 * the access checks, so a revoked link stays 410. A member (the publish orphan check) takes none, and neither does a
 * follow: card A's `vouch` counted it in the follow budget of A's link, the key of the Worker's pre-filter.
 */
function readAccess(
  card: Card,
  caller: unknown,
  member: boolean,
  budget: "read" | "preview" = "read",
): Ok<{ meta: ArtifactMeta; a: Granted }> | Denied | Invalid | Err<"rate_limited"> {
  const proof = presented(caller)?.proof;
  // A view session never opens data.json or a text view (4.7): the Worker refuses it first (verifyLinkToken), and
  // so does the DO.
  if (proof === "view") return err("not_found");
  if (proof === undefined || (proof === "access" && !member)) return err("invalid");
  const meta = card.meta.card();
  const a = need(card, caller as Caller, "view", meta, PERSON_ROUTE);
  if (!a.ok) return a;
  if (!meta) return err("not_found");
  const s = a.subject;
  if ((proof === "link" || proof === "owner") && s.kind !== "follow") {
    if (!card.pathRate.take(budgetKey(s, budget), card.now())) return err("rate_limited");
  }
  return { ok: true, meta, a };
}

/** One opens-log event for a path token (data.json, a text view). A follow logs its root and `from` (4.11 item 10). */
function logPathOpen(card: Card, meta: ArtifactMeta, via: OpenVia, s: Subject, country: unknown): void {
  const c = typeof country === "string" ? country : null;
  if (s.kind === "follow") return logOpen(card.env, meta.id, via, s.root, s.rootId, s.person, c, s.from);
  const g = grantParts(s);
  logOpen(card.env, meta.id, via, g.kind, g.id, s.person, c);
}

export async function dataJson(
  card: Card,
  caller: LinkClaims | OwnerClaims | FollowClaims,
  opts?: DataJsonOptions,
): Promise<Ok<{ body: DataJson }> | Denied | Invalid | Err<"rate_limited">> {
  const r0 = readAccess(card, caller, false);
  if (!r0.ok) return r0;
  const { meta, a } = r0;
  const collection = opts?.collection;
  const since = opts?.since;
  const after = opts?.after;
  if (collection !== undefined && !isCollectionPath(collection)) return err("invalid");
  if (since !== undefined && !isNonNegativeInt(since)) return err("invalid");
  const query = collection !== undefined ? { collection } : null;
  // `after` is the keyset cursor on the wire: a path in a full read, (seq, path) in a feed.
  let cursor: ReadCursor | undefined;
  if (after !== undefined) {
    cursor = since === undefined ? { by: "path", path: after } : { by: "seq", seq: since, path: after };
    if (readCursorError(cursor, query) !== null) return err("invalid");
  }

  // Paged like data_query: an RPC result over 32 MiB would fail every time for a big artifact.
  const r = card.db().page(query, {
    maxBytes: READ_PAGE_MAX_BYTES,
    whole: true,
    ...(cursor !== undefined ? { cursor } : since !== undefined ? { since } : {}),
  });
  // A feed cut names the write it fell in; the next body starts inside it.
  const seq = r.next?.by === "seq" ? r.next.seq : r.seq;
  const body: DataJson = { id: meta.id, title: meta.title, version: meta.version, level: a.level, seq, docs: r.docs };
  if (r.reset) body.reset = true;
  Object.assign(body, cutOf(r.next));
  logPathOpen(card, meta, "data.json", a.subject, opts?.country);
  return { ok: true, body };
}

/**
 * The preview title's GET counts in its own budget (decision 114). Only a valid `head` call: that budget never reads
 * a document. Any other shape with `preview` (no `head`, `after`, a bad `noOpen`) counts as a read and is refused.
 */
function isPreview(opts: unknown): boolean {
  return (
    isPlainObject(opts) &&
    opts["preview"] === true &&
    opts["head"] === true &&
    opts["after"] === undefined &&
    (opts["noOpen"] === undefined || opts["noOpen"] === true)
  );
}

/** agentView's options: `head` and `noOpen` absent or true, no `after` with `head`, `preview` only as isPreview. */
function isAgentViewOptions(opts: unknown, preview: boolean): opts is AgentViewOptions | undefined {
  if (opts === undefined) return true;
  if (!isPlainObject(opts)) return false;
  const { head, after, noOpen } = opts;
  if (head !== undefined && head !== true) return false;
  if (noOpen !== undefined && noOpen !== true) return false;
  if (head === true && after !== undefined) return false;
  return opts["preview"] === undefined || preview;
}

export async function agentView(
  card: Card,
  caller: LinkClaims | OwnerClaims | MemberCaller | FollowClaims,
  opts?: AgentViewOptions,
): Promise<Ok<{ body: AgentView }> | Denied | Invalid | Err<"rate_limited">> {
  const preview = isPreview(opts);
  const r0 = readAccess(card, caller, true, preview ? "preview" : "read");
  if (!r0.ok) return r0;
  const { meta, a } = r0;
  if (!isAgentViewOptions(opts, preview)) return err("invalid");
  const head = opts?.head;
  const after = opts?.after;
  const noOpen = opts?.noOpen;
  const cursor: ReadCursor | undefined = after === undefined ? undefined : { by: "path", path: after };
  if (cursor !== undefined && readCursorError(cursor, null) !== null) return err("invalid");

  const s = a.subject;
  const body: AgentView = {
    id: meta.id,
    title: meta.title,
    version: meta.version,
    rev: meta.rev,
    level: a.level,
    // Only a link's person: an owner token and a member resolve to a member, whose email never reaches a view. A
    // follow shows the person of its root link, and none for an owner root.
    person: s.kind === "link" || (s.kind === "follow" && s.root === "link") ? s.person : null,
    updatedAt: meta.updatedAt,
  };
  // The edges, for the view's links section (9.10 step 11): one more read, of the edges rows, also with `head`.
  const edgeIds = card.meta.edgeIds();
  if (edgeIds.length > 0) body.links = edgeIds;
  // `head` (part=page, a preview title) reads no document and logs nothing: bots fetch often.
  if (head === true) return { ok: true, body };

  // No await between the page and the counts, so both see the same documents.
  const store = card.db();
  const kind = (caller as { kind: unknown }).kind;
  const r = store.page(null, { maxBytes: AGENT_VIEW_MAX_BYTES, ...(cursor !== undefined ? { cursor } : {}) });
  // A member is only the publish orphan check, which reads the documents and never the counts: it skips the pass of
  // up to AGENT_VIEW_COUNT_ROWS_MAX keys.
  const c =
    kind === "member" ? { counts: {}, cut: false } : store.counts(AGENT_VIEW_COUNT_ROWS_MAX, AGENT_VIEW_COUNTS_MAX);
  // A full read holds live documents and stubs only; the filter makes the type exact.
  const docs = r.docs.filter((d): d is LiveDoc | DocStub => !("deleted" in d && d.deleted === true));
  body.data = { seq: r.seq, docs, counts: c.counts, ...(c.cut ? { countsCut: true as const } : {}), ...cutOf(r.next) };
  // One text view logs one open: data pages (`after`, `noOpen`) and the publish orphan check (a member) log none.
  const logs =
    after === undefined && noOpen === undefined && (kind === "link" || kind === "owner" || kind === "follow");
  if (logs) logPathOpen(card, meta, "agent", s, opts?.country);
  return { ok: true, body };
}
