// The data tools (ARCHITECTURE 7.1, 5): a card's documents and the files people uploaded. A person's link as `ref`
// reads and writes at that link's level (access.ts readAs); a refusal through it follows decision 119.

import { WHERE_OPS, type DocSnapshot, type Query, type WriteOp } from "@kartka/proto/data";
import { validateQuery, validateWriteOps } from "@kartka/proto/guards";
import { docIdOf, isDocPath } from "@kartka/proto/paths";
import { contentUrl } from "@kartka/site/address";
import * as z from "zod";
import {
  LIST_FILES_LIMIT_MAX,
  parseMcpWriteId,
  readCursorError,
  type DocStub,
  type ReadCursor,
} from "../../contracts/artifact-rpc.ts";
import { MCP_ERROR_MAX_BYTES, MCP_RESULT_MAX_BYTES } from "../../contracts/quotas.ts";
import { iso, nowSec } from "../../lib/time.ts";
import { mintContentToken } from "../../tokens/mac.ts";
import { readAs, refused } from "../access.ts";
import { denied, ERROR_HINTS } from "../errors.ts";
import {
  badCursor,
  chunkArgs,
  chunkBudget,
  CURSOR_KIND,
  CURSOR_MAX,
  decodeCursor,
  encodeCursor,
  isSeq,
  keyCursor,
  keysetPage,
  listBudget,
  pack,
  queryTag,
  sliceText,
} from "../page.ts";
import { jsonBytes, ok, okChunk, type Structured } from "../result.ts";
import { cursor, docPath, limit, offset, ref } from "../schema.ts";
import { DESTRUCTIVE, MODEL_ONLY, READ, tool, type Tool } from "../tool.ts";

/**
 * A document as data_query and data_get show it (7.1): `id` is its last path segment (the path is the collection
 * plus the id); `seq` is internal. A tombstone has no data; a stub has the bytes of its JSON.
 */
function docOut(d: DocSnapshot | DocStub): Structured {
  if ("truncated" in d) return { id: docIdOf(d.path), v: d.v, size: d.size, truncated: true };
  if (d.deleted === true) return { id: docIdOf(d.path), v: d.v, deleted: true };
  return { id: docIdOf(d.path), v: d.v, data: d.data };
}

/**
 * A conflict's `current` document as `{v, data}` (a tombstone `{v, deleted: true}`), or `{v, size, truncated: true}`
 * when the error would be too long for the model to see whole; null when it never existed. The error names the path.
 */
function conflictCurrent(details: Structured, current: DocSnapshot | null): Structured | null {
  if (current === null) return null;
  const doc = current.deleted === true ? { v: current.v, deleted: true } : { v: current.v, data: current.data };
  if (jsonBytes({ error: "conflict", ...details, current: doc, hint: ERROR_HINTS["conflict"] }) <= MCP_ERROR_MAX_BYTES)
    return doc;
  return { v: current.v, size: jsonBytes(current.data), truncated: true };
}

/**
 * data_query's cursor `{k, t, s?, c}`: `t` the tag of the query it pages (queryTag), `c` the DO's read cursor, `s`
 * the seq of a full read's first page (a feed's cursor has none).
 */
function queryCursor(s: string, tag: string, query: Query): { from: ReadCursor; first: number | undefined } {
  const c = decodeCursor(s, CURSOR_KIND.query);
  if (c["t"] !== tag)
    denied("invalid", {
      field: "cursor",
      reason: "the cursor is from another query: keep collection, where and orderBy",
    });
  const rc = c["c"];
  if (readCursorError(rc, query) !== null) badCursor();
  const from = rc as ReadCursor;
  const first = c["s"];
  if (from.by === "seq" ? first !== undefined : !isSeq(first)) badCursor();
  return { from, first: isSeq(first) ? first : undefined };
}

const dataGet = tool({
  name: "data_get",
  title: "Get document",
  description:
    "One document by path (collection/id), with its version v. A large one comes as JSON text in pieces: next_offset.",
  input: z.object({
    ref,
    path: docPath.describe('Document path, e.g. "tasks/t1".'),
    offset: offset.describe("Read the document's JSON text from here (large documents)."),
    limit,
  }),
  annotations: READ,
  meta: MODEL_ONLY,
  async call(args, ctx) {
    const { deps, me } = ctx;
    if (!isDocPath(args.path))
      denied("invalid", { field: "path", reason: "a document path has an even number of segments" });
    const t = await readAs(args.ref, me, deps.keys.link);
    const { id, caller } = t;
    const res = await deps.artifact(id).dataGet(caller, args.path);
    if (!res.ok) return refused(ctx, t, res.error);
    // No path or id in the answer: the agent sent the path (7.1).
    const whole = { id, doc: res.doc === null ? null : { v: res.doc.v, data: res.doc.data }, seq: res.seq };
    const piecewise = args.offset !== undefined || args.limit !== undefined;
    if (res.doc === null || (!piecewise && jsonBytes(whole) <= MCP_RESULT_MAX_BYTES)) return ok(whole);
    // The body's JSON text in pieces; v on every piece tells the agent whether it changed in between.
    const text = JSON.stringify(res.doc.data);
    const { offset, limit } = chunkArgs(args.offset, args.limit, text.length);
    const head: Structured = { id, v: res.doc.v, seq: res.seq, size: jsonBytes(res.doc.data) };
    const { chunk, next } = sliceText(text, offset, limit, chunkBudget(head, MCP_RESULT_MAX_BYTES));
    if (next !== null) head["next_offset"] = next;
    return okChunk(head, chunk);
  },
});

const dataQuery = tool({
  name: "data_query",
  title: "Query collection",
  description:
    "Documents of one collection (where, orderBy, limit), or with since only the changes after that seq. " +
    "Without collection: the collection names with counts. Details: guide topic data.",
  input: z.object({
    ref,
    collection: z.string().optional().describe('e.g. "tasks"'),
    where: z
      .array(
        z.object({
          field: z.string(),
          op: z.enum(WHERE_OPS as [string, ...string[]]),
          // validateQuery checks it (a primitive, or 1 to IN_VALUES_MAX of them for in): a plain {} in tools/list.
          value: z.unknown().describe("A value, or a list for in."),
        }),
      )
      .optional(),
    orderBy: z.object({ field: z.string(), dir: z.enum(["asc", "desc"]) }).optional(),
    limit: z.number().int().optional().describe("Documents per page."),
    since: z.number().int().optional().describe("A seq from an earlier result: only changes after it."),
    cursor,
  }),
  annotations: READ,
  meta: MODEL_ONLY,
  async call(args, ctx) {
    const { deps, me } = ctx;
    if (args.collection === undefined) {
      for (const field of ["where", "orderBy", "limit", "since", "cursor"] as const) {
        if (args[field] !== undefined)
          denied("invalid", { field, reason: "needs collection; data_query {ref} alone lists the collections" });
      }
      const t = await readAs(args.ref, me, deps.keys.link);
      const { id, caller } = t;
      const res = await deps.artifact(id).dataCollections(caller);
      if (!res.ok) return refused(ctx, t, res.error);
      // Up to 100 collection paths of up to 902 characters (7 segments): packed under the cap like a list.
      const all = Object.entries(res.collections);
      const { out } = await pack(
        all,
        listBudget({ id, collections: {}, seq: Number.MAX_SAFE_INTEGER, cut: true }, 0),
        (e) => e,
      );
      const body: Structured = { id, collections: Object.fromEntries(out), seq: res.seq };
      if (res.cut || out.length < all.length) body["cut"] = true;
      return ok(body);
    }
    const raw: Record<string, unknown> = { collection: args.collection };
    if (args.where !== undefined) raw["where"] = args.where;
    if (args.orderBy !== undefined) raw["orderBy"] = args.orderBy;
    if (args.limit !== undefined) raw["limit"] = args.limit;
    if (validateQuery(raw) !== null)
      denied("invalid", {
        field: "query",
        reason: 'check collection, where, orderBy and limit: guide {topic: "data"}',
      });
    const query = raw as Query;
    if (args.since !== undefined && !isSeq(args.since))
      denied("invalid", { field: "since", reason: "the seq of an earlier result" });
    if (args.since !== undefined && args.orderBy !== undefined) {
      denied("invalid", { field: "orderBy", reason: "since returns changes in seq order; drop orderBy" });
    }
    const tag = queryTag(query);
    const { from, first } =
      args.cursor === undefined ? { from: undefined, first: undefined } : queryCursor(args.cursor, tag, query);
    const t = await readAs(args.ref, me, deps.keys.link);
    const { id, caller } = t;
    const envelope = { id, collection: args.collection, docs: [], left: [], reset: true, seq: Number.MAX_SAFE_INTEGER };
    const res = await deps.artifact(id).dataQuery(caller, query, {
      maxBytes: listBudget(envelope, CURSOR_MAX),
      ...(args.since !== undefined ? { since: args.since } : {}),
      ...(from !== undefined ? { cursor: from } : {}),
    });
    if (!res.ok) return refused(ctx, t, res.error);
    const feed = !res.reset && (from !== undefined ? from.by === "seq" : args.since !== undefined);
    // A full read is polled from the seq of its first page, so what changed while it paged is not lost.
    const start = feed ? undefined : (first ?? res.seq);
    const out: Structured = { id, collection: args.collection, docs: res.docs.map(docOut) };
    if (res.left !== undefined) out["left"] = res.left.map(docIdOf);
    if (res.reset) out["reset"] = true;
    // seq only on the last page: polling from a cut feed's seq would skip the rest of its last write.
    if (res.next !== undefined)
      out["cursor"] = encodeCursor({
        k: CURSOR_KIND.query,
        t: tag,
        ...(start !== undefined ? { s: start } : {}),
        c: res.next,
      });
    else out["seq"] = start ?? res.seq;
    return ok(out);
  },
});

const dataWrite = tool({
  name: "data_write",
  title: "Write documents",
  description: "Set, update or delete documents, all or nothing. ifVersion is required for documents that exist.",
  input: z.object({
    ref,
    ops: z.array(
      z.looseObject({
        op: z.enum(["set", "update", "delete"]),
        path: docPath.describe("collection/id"),
        data: z.record(z.string(), z.unknown()).optional(),
        ifVersion: z.number().optional().describe("Required for existing documents; 0 = must not exist."),
      }),
    ),
    writeId: z.string().optional().describe("<client>.<n> to retry safely: guide data."),
  }),
  annotations: DESTRUCTIVE,
  meta: MODEL_ONLY,
  async call(args, ctx) {
    const { deps, me } = ctx;
    const invalid = validateWriteOps(args.ops);
    // too_large is a document over its cap or too many ops: its hint points to the limits.
    if (invalid === "invalid") {
      // The common slip names the document by its id alone: point at that op.
      const i = args.ops.findIndex((o) => !isDocPath(o.path));
      if (i >= 0) denied(invalid, { field: `ops[${i}].path`, reason: 'collection/id, e.g. "tasks/t1"' });
      denied(invalid, { field: "ops", reason: 'ops are {op, path, data?, ifVersion?}: guide {topic: "data"}' });
    }
    // Else validateWriteOps answers too_large or null (the DO checks the ops again).
    if (invalid === "too_large") denied(invalid, { field: "ops" });
    const writeId = args.writeId;
    if (writeId !== undefined && parseMcpWriteId(writeId) === null) {
      denied("invalid", { field: "writeId", reason: "<client>.<n>: client 8+ of A-Z a-z 0-9 _ -, n a whole number" });
    }
    const ops = args.ops as WriteOp[];
    const opts = writeId === undefined ? {} : { writeId };
    const t = await readAs(args.ref, me, deps.keys.link);
    let res = await deps.artifact(t.id).dataWrite(t.caller, ops, opts);
    // A member who passed a view link still has full rights as themselves (rare: costs a second request).
    // A non-member keeps the link's answer. The refused first try recorded no mark under the link's prefix.
    if (!res.ok && res.error === "forbidden" && t.viaLink) {
      const retry = await deps.artifact(t.id).dataWrite(me, ops, opts);
      if (retry.ok || retry.error !== "not_found") res = retry;
    }
    if (!res.ok) {
      if ("index" in res) {
        const details: Structured = { index: res.index, path: res.path };
        if (res.error === "conflict") details["current"] = conflictCurrent(details, res.current);
        if (res.error === "not_found") details["reason"] = "update needs an existing document; set creates one";
        denied(res.error, details);
      }
      return refused(ctx, t, res.error);
    }
    // Versions in op order, not the paths again: 50 long paths alone would pass the result cap.
    return ok({
      id: t.id,
      versions: res.results.map((r) => r.v),
      seq: res.seq,
      ...(res.replayed ? { replayed: true } : {}),
    });
  },
});

const filesList = tool({
  name: "files_list",
  title: "List uploaded files",
  description:
    "Files people uploaded, oldest first (no by: you uploaded it); a file's URL is url_base + id, valid for 24 hours.",
  input: z.object({ ref, cursor }),
  annotations: READ,
  meta: MODEL_ONLY,
  async call(args, ctx) {
    const { deps, me } = ctx;
    const from = keyCursor(args.cursor, CURSOR_KIND.files);
    const t = await readAs(args.ref, me, deps.keys.link);
    const { id, caller } = t;
    // A page of the DO (more rows than one answer holds); a DO of an older release answers every row (rule 11).
    const page = { ...(from === null ? {} : { after: { at: from.t, id: from.i } }), limit: LIST_FILES_LIMIT_MAX };
    const res = await deps.artifact(id).listFiles(caller, page);
    if (!res.ok) return refused(ctx, t, res.error);
    // Signed for the current rev, the one the URLs name (contentFileUrl): uploads are readable under any rev.
    // One base for every file (7.1): a file's URL is url_base + its id.
    const ct = await mintContentToken(deps.keys.content, id, res.rev, nowSec(deps.now()));
    const head: Structured = {
      id,
      url_base: contentUrl(id, ct.token, res.rev, "_f/"),
      url_expires_at: iso(ct.exp * 1000),
    };
    const mine = me.email.toLowerCase();
    // DO order: at, then id. keysetPage cuts again after the cursor, for an old DO's whole list.
    const order = { kind: CURSOR_KIND.files, key: (f: (typeof res.files)[number]) => ({ t: f.at, i: f.id }) };
    return ok(
      await keysetPage(head, "files", res.files, from, order, (f) => ({
        id: f.id,
        name: f.name,
        type: f.type,
        size: f.size,
        at: iso(f.at),
        // Left out when the caller uploaded it.
        ...(f.by.toLowerCase() === mine ? {} : { by: f.by }),
      })),
    );
  },
});

/** In tools/list order. */
export const DATA_TOOLS: readonly Tool[] = [dataGet, dataQuery, dataWrite, filesList];
