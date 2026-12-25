// Documents of one artifact inside ArtifactDO (ARCHITECTURE 5.1, 5.2; the Store contract below).
//
// Storage: the `docs` table (WITHOUT ROWID, no secondary indexes), so one changed document is one written row.
// A collection is a primary-key range scan `path >= 'c/' AND path < 'c0'` ('0' is the byte after '/') plus a
// direct-child filter in the same statement, so LIMIT never counts documents of nested subcollections.
//
// Queries run in SQLite (json_type / json_extract / json_each), not in JS. Without secondary indexes both
// approaches read the same rows, but SQL streams them: LIMIT and ORDER BY keep a top-N heap, and only the
// returned rows are parsed in JS. In JS, a collection of a few thousand documents of up to 256 KiB each would
// have to be held and parsed whole, which can exceed the DO's 128 MB. Every predicate starts from
// `json_type`, because json_extract alone conflates JSON null with a missing field and booleans with 0/1.
//
// Query semantics (mirror these exactly in any client-side re-filter):
// - A field is missing when the path does not resolve; field paths walk object keys only, never array indexes.
// - JSON types: null, boolean, number (integer and real are one type), string, array, object.
// - `==` / `in`: same type and equal value. `!=`: present and (other type or other value).
// - `<` `<=` `>` `>=`: present, same type as the value, then compared: numbers numerically, strings by Unicode
//   code point (SQLite BINARY over UTF-8), false < true; null equals only null (`<=`/`>=` match it, `<`/`>` never).
// - `array-contains`: the field is an array with an element that is `==` the value.
// - `orderBy`: missing last in both directions; otherwise by type rank null < boolean < number < string <
//   array < object (reversed for desc), then value (arrays and objects by their JSON text), then path ascending.
// - No `orderBy`: by path (= document id) ascending.

import {
  DOC_MAX_BYTES,
  TOMBSTONE_TTL_MS,
  type CollectionPath,
  type DocPath,
  type DocSnapshot,
  type JsonObject,
  type JsonPrimitive,
  type LiveDoc,
  type PatchObject,
  type Query,
  type Tombstone,
  type WhereClause,
  type WriteOp,
  type WriteResult,
} from "@kartka/proto/data";
import { docIdOf, parentOf } from "@kartka/proto/paths";
import { isPlainObject, jsonByteLength } from "@kartka/proto/json";
import { mergePatch } from "@kartka/proto/query";
import type { WriteMark } from "@kartka/proto/ws";
import {
  ORDER_KEY_MAX,
  type DocStub,
  type ReadCursor,
  type StorePage,
  type StoreWriteErr,
  type StoreWriteResult,
} from "../contracts/artifact-rpc.ts";
import { DAY_MS } from "../lib/time.ts";
import { ARTIFACT_META } from "./schema.ts";

// =========================================================================================================
// The Store contract: the documents inside ArtifactDO.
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
export const PURGE_INTERVAL_MS = DAY_MS;

type StoreWriteOptions = {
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
/** Clients whose write marks each document row keeps (the least recent writer's mark is dropped first). */
export const WRITE_CLIENTS_KEPT = 8;

type StorePageOptions = {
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

type StoreSnapshot = {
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
   * `omitted`. Every level reads all data.
   */
  snapshot(maxBytes: number): StoreSnapshot;

  /**
   * Live documents per collection (the parent path of each document) for `agentView` (ARCHITECTURE 9.10 step 7). One
   * key-only pass in path order. It reads at most `maxRows` keys, tombstones included, and keeps the first
   * `maxCollections` collections that it meets. `cut`: a cap stopped the pass, so each count is a lower bound.
   */
  counts(maxRows: number, maxCollections: number): { counts: Record<CollectionPath, number>; cut: boolean };

  /** Run the purge now if due (or always with `force`). Returns how many tombstones went and the floor. */
  purgeTombstones(now: number, force?: boolean): { purged: number; seqFloor: number };
}

// =========================================================================================================
// DocStore

type StoreStorage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

type Row = { path: string; data: string; v: number; seq: number; deleted: number };
type SlotRow = Row & { w: string | null };
/** A row of a page's first pass, with its body's UTF-8 length: no body unless the read streams in path order. */
type KeyRow = { path: string; v: number; seq: number; deleted: number; n: number; data?: string };

/** One path touched by a write: what is stored, and the state left by the ops applied so far. */
type Slot = {
  path: DocPath;
  orig: SlotRow | null;
  live: boolean;
  v: number;
  /** Current body when live; undefined until an update needs the stored body parsed. */
  body: JsonObject | undefined;
  changed: boolean;
};

const ROW_COLS = "docs.path, docs.data, docs.v, docs.seq, docs.deleted";
const SIZE_COL = "length(CAST(docs.data AS BLOB)) AS n";
const KEY_COLS = `docs.path, docs.v, docs.seq, docs.deleted, ${SIZE_COL}`;
/** The fewest JSON bytes one page item costs (`"a/b",`), so a page never needs more rows than maxBytes / this. */
const MIN_ITEM_BYTES = 6;

export class DocStore implements Store {
  private readonly sql: SqlStorage;
  private readonly storage: StoreStorage;
  private readonly clock: () => number;
  private loaded = false;
  private seq = 0;
  private floor = 0;
  private purgedAt: number | null = null;

  constructor(storage: StoreStorage, clock: () => number = Date.now) {
    this.storage = storage;
    this.clock = clock;
    this.sql = storage.sql;
  }

  // Lazy so a wake-up that never touches documents (access checks, meta) does not scan `docs`.
  private ensure(): void {
    if (this.loaded) return;
    // meta values are TEXT, and TEXT sorts above any integer in SQLite: cast before comparing.
    const r = this.sql
      .exec<{ s: number; f: number; p: number | null }>(
        `SELECT coalesce((SELECT MAX(seq) FROM docs), 0) AS s,
                coalesce((SELECT CAST(v AS INTEGER) FROM meta WHERE k = ?1), 0) AS f,
                (SELECT CAST(v AS INTEGER) FROM meta WHERE k = ?2) AS p`,
        ARTIFACT_META.seqFloor,
        ARTIFACT_META.purgedAt,
      )
      .one();
    this.floor = r.f;
    this.seq = Math.max(r.s, r.f);
    this.purgedAt = r.p;
    this.loaded = true;
  }

  currentSeq(): number {
    this.ensure();
    return this.seq;
  }

  seqFloor(): number {
    this.ensure();
    return this.floor;
  }

  private usable(since: number | undefined): since is number {
    return since !== undefined && Number.isSafeInteger(since) && since >= this.floor && since <= this.seq;
  }

  // ---------------------------------------------------------------------------------------------------
  // Writes

  applyWrite(ops: WriteOp[], by: string, opts: StoreWriteOptions = {}): StoreWriteResult {
    this.ensure();
    const now = this.clock();
    const mark = opts.writeId;
    const outcome = this.storage.transactionSync(() => {
      // Every touched row is read once up front: the replay check needs them all before anything is applied.
      const slots = new Map<DocPath, Slot>();
      for (const op of ops) if (op !== undefined && !slots.has(op.path)) slots.set(op.path, this.loadSlot(op.path));
      if (
        mark !== undefined &&
        [...slots.values()].some((s) => matches(markOf(s.orig?.w ?? null, mark.client), mark))
      ) {
        const results = ops.map((op) => {
          const o = slots.get(op.path)?.orig ?? null;
          return { path: op.path, v: o?.v ?? 0, seq: o?.seq ?? this.seq };
        });
        return { ok: true as const, results, changed: [], seq: this.seq, purge: null, replayed: true };
      }
      const results: WriteResult[] = [];
      for (let i = 0; i < ops.length; i++) {
        const op = ops[i];
        const slot = op === undefined ? undefined : slots.get(op.path);
        if (op === undefined || slot === undefined) return invalidAt(i, "");
        const err = applyOp(slot, op, i, opts.requireIfVersion === true);
        if (err !== null) return err;
        results.push({ path: op.path, v: slot.v, seq: 0 });
      }

      const changedSlots = [...slots.values()].filter((s) => s.changed);
      let seq: number;
      if (changedSlots.length > 0) {
        seq = this.seq + 1;
        for (const r of results) r.seq = seq;
        for (const s of changedSlots) this.writeSlot(s, seq, by, now, mark);
      } else {
        seq = this.seq;
        // Only no-op deletes: each result reports the row as it stands.
        for (const r of results) r.seq = slots.get(r.path)?.orig?.seq ?? seq;
      }

      // A write that changes nothing writes no documents, so it does not purge either.
      const purge = changedSlots.length > 0 && this.due(now) ? this.purge(now) : null;

      const changed = changedSlots.map((s) => slotSnapshot(s, seq));
      return { ok: true as const, results, changed, seq, purge, replayed: false };
    });

    if (!outcome.ok) return outcome;
    if (outcome.replayed) return { ok: true, results: outcome.results, changed: [], seq: outcome.seq, replayed: true };
    // Caches move only after the transaction committed.
    this.seq = outcome.seq;
    if (outcome.purge !== null) {
      this.floor = outcome.purge.seqFloor;
      this.purgedAt = now;
    }
    return { ok: true, results: outcome.results, changed: outcome.changed, seq: outcome.seq, replayed: false };
  }

  private loadSlot(path: DocPath): Slot {
    const orig =
      this.sql.exec<SlotRow>(`SELECT ${ROW_COLS}, docs.w FROM docs WHERE docs.path = ?1`, path).toArray()[0] ?? null;
    return {
      path,
      orig,
      live: orig !== null && orig.deleted === 0,
      v: orig?.v ?? 0,
      body: undefined,
      changed: false,
    };
  }

  private writeSlot(s: Slot, seq: number, by: string, now: number, mark: StoreWriteMark | undefined): void {
    const data = s.live ? JSON.stringify(s.body) : "null";
    const deleted = s.live ? 0 : 1;
    // A write without an id keeps the marks already recorded.
    const w = mark === undefined ? (s.orig?.w ?? null) : withMark(s.orig?.w ?? null, mark);
    // Plain UPDATE or INSERT (we know which from the read): one row either way.
    if (s.orig !== null) {
      this.sql
        .exec(
          "UPDATE docs SET data = ?1, v = ?2, seq = ?3, by = ?4, at = ?5, deleted = ?6, w = ?7 WHERE path = ?8",
          data,
          s.v,
          seq,
          by,
          now,
          deleted,
          w,
          s.path,
        )
        .toArray();
    } else {
      this.sql
        .exec(
          "INSERT INTO docs (path, data, v, seq, by, at, deleted, w) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
          s.path,
          data,
          s.v,
          seq,
          by,
          now,
          deleted,
          w,
        )
        .toArray();
    }
  }

  // ---------------------------------------------------------------------------------------------------
  // Purge

  private due(now: number): boolean {
    return this.purgedAt === null || now - this.purgedAt >= PURGE_INTERVAL_MS;
  }

  /** Runs inside the caller's transaction; the caller updates the caches after commit. */
  private purge(now: number): { purged: number; seqFloor: number } {
    // Rows written by the current write have at = now, so they are never purged here.
    const gone = this.sql
      .exec<{ seq: number }>("DELETE FROM docs WHERE deleted = 1 AND at <= ?1 RETURNING seq", now - TOMBSTONE_TTL_MS)
      .toArray();
    let floor = this.floor;
    for (const g of gone) if (g.seq > floor) floor = g.seq;
    setMeta(this.sql, ARTIFACT_META.purgedAt, now);
    if (floor > this.floor) setMeta(this.sql, ARTIFACT_META.seqFloor, floor);
    return { purged: gone.length, seqFloor: floor };
  }

  purgeTombstones(now: number, force = false): { purged: number; seqFloor: number } {
    this.ensure();
    if (!force && !this.due(now)) return { purged: 0, seqFloor: this.floor };
    // Nested transactionSync becomes a savepoint, so this is safe inside a caller's transaction too.
    const r = this.storage.transactionSync(() => this.purge(now));
    this.floor = r.seqFloor;
    this.purgedAt = now;
    return r;
  }

  // ---------------------------------------------------------------------------------------------------
  // Reads

  get(path: DocPath): DocSnapshot | null {
    const row = this.sql.exec<Row>(`SELECT ${ROW_COLS} FROM docs WHERE docs.path = ?1`, path).toArray()[0];
    return row === undefined ? null : rowSnapshot(row);
  }

  page(query: Query | null, opts: StorePageOptions & { whole: true }): StorePage<DocSnapshot>;
  page(query: Query | null, opts: StorePageOptions): StorePage;
  page(query: Query | null, opts: StorePageOptions): StorePage {
    this.ensure();
    const cut = { maxBytes: opts.maxBytes, whole: opts.whole === true };
    const c = opts.cursor;
    if (c?.by === "seq") {
      // The group of c.seq was read only up to c.path, so its tombstones must all still be there: floor < c.seq.
      if (c.seq <= this.seq && this.usable(c.seq - 1)) return this.feedPage(query, c.seq, c.path, cut);
      return { ...this.fullPage(query, undefined, cut), reset: true };
    }
    if (c !== undefined) return { ...this.fullPage(query, c, cut), reset: false };
    if (this.usable(opts.since)) return this.feedPage(query, opts.since, null, cut);
    return { ...this.fullPage(query, undefined, cut), reset: opts.since !== undefined };
  }

  /** Live documents in query order after `cursor`. Path order streams; orderBy sorts keys only, bodies come after. */
  private fullPage(query: Query | null, cursor: ReadCursor | undefined, cut: Cut): Omit<StorePage, "reset"> {
    const p = new Params();
    const conds = [...scopeConds(query, p), "docs.deleted = 0"];
    for (const c of query?.where ?? []) conds.push(whereSql(c, p));
    const orderBy = query?.orderBy;
    let order = "docs.path";
    let cols = `${KEY_COLS}, docs.data`;
    if (orderBy !== undefined) {
      const k = sortKey(orderBy.field, p);
      const dir = orderBy.dir === "desc" ? "DESC" : "ASC";
      order = `${k.missing}, ${k.rank} ${dir}, ${k.value} ${dir}, docs.path`;
      // The sorter then holds keys, not bodies of up to 256 KiB each.
      cols = KEY_COLS;
      if (cursor?.by === "order") conds.push(this.afterKey(cursor, orderBy.field, orderBy.dir === "desc", k, p));
    } else if (cursor?.by === "path") {
      conds.push(`docs.path > ${p.add(cursor.path)}`);
    }
    const rows = rowCap(query, cut);
    const read = this.sql.exec<KeyRow>(
      `SELECT ${cols} FROM docs WHERE ${conds.join(" AND ")} ORDER BY ${order} LIMIT ${p.add(rows + 1)}`,
      ...p.values,
    );
    const picked: KeyRow[] = [];
    let bytes = 0;
    let more = false;
    for (const row of read) {
      const n = itemBytes(row, cut);
      if (picked.length >= rows || (picked.length > 0 && bytes + n > cut.maxBytes)) {
        more = true;
        break;
      }
      bytes += n;
      picked.push(row);
    }
    const out: Omit<StorePage, "reset"> = { docs: this.build(picked, cut), seq: this.seq };
    const last = picked[picked.length - 1];
    if (more && last !== undefined) {
      out.next = orderBy === undefined ? { by: "path", path: last.path } : this.orderCursor(orderBy.field, last);
    }
    return out;
  }

  /** Changes after (since, afterPath) in (seq, path) order, cut anywhere. */
  private feedPage(query: Query | null, since: number, afterPath: DocPath | null, cut: Cut): StorePage {
    const p = new Params();
    const conds = scopeConds(query, p);
    const s = p.add(since);
    conds.push(
      afterPath === null
        ? `docs.seq > ${s}`
        : `(docs.seq > ${s} OR (docs.seq = ${s} AND docs.path > ${p.add(afterPath)}))`,
    );
    const where = query?.where ?? [];
    // A NULL predicate (missing field) does not match, so it lands in ELSE.
    const match = where.length === 0 ? "1" : where.map((c) => whereSql(c, p)).join(" AND ");
    const rows = rowCap(query, cut);
    const read = this.sql.exec<KeyRow & { m: number }>(
      `SELECT ${KEY_COLS}, CASE WHEN docs.deleted <> 0 THEN 1 WHEN ${match} THEN 1 ELSE 0 END AS m
         FROM docs WHERE ${conds.join(" AND ")} ORDER BY docs.seq, docs.path LIMIT ${p.add(rows + 1)}`,
      ...p.values,
    );
    const picked: KeyRow[] = [];
    const left: DocPath[] = [];
    let bytes = 0;
    let last: KeyRow | undefined;
    let more = false;
    for (const row of read) {
      const count = picked.length + left.length;
      const n = row.m === 0 ? jsonByteLength(row.path) + 1 : itemBytes(row, cut);
      if (count >= rows || (count > 0 && bytes + n > cut.maxBytes)) {
        more = true;
        break;
      }
      bytes += n;
      if (row.m === 0) left.push(row.path);
      else picked.push(row);
      last = row;
    }
    const out: StorePage = { docs: this.build(picked, cut), seq: this.seq, reset: false };
    if (where.length > 0) out.left = left;
    if (more && last !== undefined) out.next = { by: "seq", seq: last.seq, path: last.path };
    return out;
  }

  /**
   * The page's items in read order: snapshots, or stubs for documents too big for the page (unless `whole`).
   * Bodies the first pass did not read come in one query: the rows are unchanged, as nothing awaited since.
   */
  private build(rows: KeyRow[], cut: Cut): (DocSnapshot | DocStub)[] {
    const need = rows.filter((r) => r.deleted === 0 && r.data === undefined && !isStub(r, cut)).map((r) => r.path);
    const bodies = new Map<string, string>();
    if (need.length > 0) {
      const read = this.sql.exec<{ path: string; data: string }>(
        "SELECT path, data FROM docs WHERE path IN (SELECT value FROM json_each(?1))",
        JSON.stringify(need),
      );
      for (const b of read) bodies.set(b.path, b.data);
    }
    return rows.map((r): DocSnapshot | DocStub => {
      if (r.deleted !== 0) return rowSnapshot({ ...r, data: "null" });
      if (isStub(r, cut)) return { path: r.path, v: r.v, seq: r.seq, size: r.n, truncated: true };
      return rowSnapshot({ ...r, data: r.data ?? bodies.get(r.path) ?? "null" });
    });
  }

  /** The cursor after `row` in orderBy order: its sort key, read back from the row (still unchanged: no await). */
  private orderCursor(field: string, row: KeyRow): ReadCursor {
    const k = this.sql
      .exec<{ t: string | null; x: SqlStorageValue }>(
        "SELECT json_type(data, ?1) AS t, json_extract(data, ?1) AS x FROM docs WHERE path = ?2",
        jsonPath(field),
        row.path,
      )
      .one();
    const rank = rankOf(k.t);
    let value: string | number | null = typeof k.x === "string" || typeof k.x === "number" ? k.x : null;
    if (rank === 0) value = null;
    let cut = false;
    if (typeof value === "string") {
      const chars = [...value];
      if (chars.length > ORDER_KEY_MAX) {
        value = chars.slice(0, ORDER_KEY_MAX).join("");
        cut = true;
      }
    }
    return { by: "order", missing: k.t === null, rank, value, cut, path: row.path, seq: row.seq };
  }

  /**
   * Rows after cursor `c` in orderBy order. Missing fields sort last and path always ascends; rank and value
   * follow `desc`. Within one rank the values share a SQL type (booleans are 0/1), so plain comparisons hold.
   */
  private afterKey(
    c: Extract<ReadCursor, { by: "order" }>,
    field: string,
    desc: boolean,
    k: SortKey,
    p: Params,
  ): string {
    const path = p.add(c.path);
    if (c.missing) return `(${k.missing} AND docs.path > ${path})`;
    const cmp = desc ? "<" : ">";
    const rank = p.add(c.rank);
    let value = c.value;
    let exact = !c.cut;
    if (c.cut) {
      // The full value is in the cursor's document as long as that document has not changed since.
      const row = this.sql
        .exec<{ seq: number; x: SqlStorageValue }>(
          "SELECT seq, json_extract(data, ?1) AS x FROM docs WHERE path = ?2",
          jsonPath(field),
          c.path,
        )
        .toArray()[0];
      if (row !== undefined && row.seq === c.seq && typeof row.x === "string") {
        value = row.x;
        exact = true;
      }
    }
    let same: string;
    if (c.rank === 0) {
      same = `docs.path > ${path}`; // JSON null has one value
    } else if (exact) {
      const v = p.add(value);
      same = `(${k.value} ${cmp} ${v} OR (${k.value} = ${v} AND docs.path > ${path}))`;
    } else {
      // Only the cut prefix is known: every value after the full one either sorts after the prefix (asc) or
      // starts with it or sorts before it (desc). This repeats the few documents sharing the prefix, skips none.
      // The boundary document itself was returned and has changed since, so the next poll brings it anyway.
      const v = p.add(value);
      const rest = desc
        ? `(${k.value} < ${v} OR substr(${k.value}, 1, ${p.add([...String(value)].length)}) = ${v})`
        : `${k.value} >= ${v}`;
      same = `(${rest} AND docs.path <> ${path})`;
    }
    return `(${k.missing} OR ${k.rank} ${cmp} ${rank} OR (${k.rank} = ${rank} AND ${same}))`;
  }

  changesSince(since: number, maxBytes: number): { docs: DocSnapshot[]; reset: boolean; seq: number } {
    this.ensure();
    const seq = this.seq;
    if (!this.usable(since)) return { docs: [], reset: true, seq };
    const docs: DocSnapshot[] = [];
    let bytes = 0;
    const cursor = this.sql.exec<Row & { n: number }>(
      `SELECT ${ROW_COLS}, length(CAST(docs.data AS BLOB)) AS n FROM docs WHERE docs.seq > ?1 ORDER BY docs.seq, docs.path`,
      since,
    );
    for (const row of cursor) {
      bytes += snapshotBytes(row.path, row.v, row.seq, row.deleted !== 0, row.n);
      // Stop before parsing anything more; the caller sends a full snapshot instead.
      if (bytes > maxBytes) return { docs: [], reset: true, seq };
      docs.push(rowSnapshot(row));
    }
    return { docs, reset: false, seq };
  }

  snapshot(maxBytes: number): StoreSnapshot {
    this.ensure();
    // Pass 1 sizes every collection without parsing bodies; pass 2 loads only the ones that fit.
    const sizes = new Map<CollectionPath, number>();
    const sizing = this.sql.exec<{ path: string; v: number; seq: number; n: number }>(
      "SELECT path, v, seq, length(CAST(data AS BLOB)) AS n FROM docs WHERE deleted = 0",
    );
    for (const r of sizing) {
      const c = parentOf(r.path);
      sizes.set(c, (sizes.get(c) ?? 0) + snapshotBytes(r.path, r.v, r.seq, false, r.n));
    }
    // Paths are ASCII, so JS sort order equals SQLite's.
    const collections = [...sizes.keys()].sort();
    const included: CollectionPath[] = [];
    const omitted: CollectionPath[] = [];
    let left = maxBytes;
    for (const c of collections) {
      const n = sizes.get(c) ?? 0;
      if (n <= left) {
        included.push(c);
        left -= n;
      } else omitted.push(c);
    }
    const docs: LiveDoc[] = [];
    for (const c of included) {
      const p = new Params();
      const conds = [...childConds(c, p), "docs.deleted = 0"];
      for (const row of this.sql.exec<Row>(
        `SELECT ${ROW_COLS} FROM docs WHERE ${conds.join(" AND ")} ORDER BY docs.path`,
        ...p.values,
      )) {
        const s = rowSnapshot(row);
        if (s.deleted !== true) docs.push(s);
      }
    }
    return { docs, omitted, seq: this.seq };
  }

  counts(maxRows: number, maxCollections: number): { counts: Record<CollectionPath, number>; cut: boolean } {
    // A primary-key scan. `path` and `deleted` come before `data` in the row, so no body page is read. The LIMIT
    // counts tombstones too, so the pass never reads more than maxRows + 1 rows.
    const read = this.sql.exec<{ path: string; deleted: number }>(
      "SELECT path, deleted FROM docs ORDER BY path LIMIT ?1",
      maxRows + 1,
    );
    // A Map, then fromEntries: `__proto__` and `constructor` are valid collection names.
    const counts = new Map<CollectionPath, number>();
    let rows = 0;
    let cut = false;
    for (const r of read) {
      if (rows === maxRows) {
        cut = true;
        break;
      }
      rows += 1;
      if (r.deleted !== 0) continue;
      const c = parentOf(r.path);
      const n = counts.get(c);
      if (n === undefined && counts.size === maxCollections) {
        cut = true;
        break;
      }
      counts.set(c, (n ?? 0) + 1);
    }
    return { counts: Object.fromEntries(counts), cut };
  }
}

// =========================================================================================================
// Op application (pure, on a Slot)

function invalidAt(index: number, path: DocPath): StoreWriteErr {
  return { ok: false, error: "invalid", index, path };
}

function conflictAt(index: number, s: Slot): StoreWriteErr {
  // Nothing was applied, so `current` is the stored document, not the state left by earlier ops.
  return { ok: false, error: "conflict", index, path: s.path, current: s.orig === null ? null : rowSnapshot(s.orig) };
}

function applyOp(s: Slot, op: WriteOp, i: number, requireIfVersion: boolean): StoreWriteErr | null {
  if (op.ifVersion !== undefined) {
    // 0 = must not exist; a tombstone also matches its own v, so a client can act on `current.v` after a conflict.
    const ok = op.ifVersion === s.v || (op.ifVersion === 0 && !s.live);
    if (!ok) return conflictAt(i, s);
  } else if (requireIfVersion && s.live && !s.changed) {
    // Only the first op on a path: later ones build on it within this same atomic write.
    return conflictAt(i, s);
  }

  if (op.op === "delete") {
    if (!s.live) return null; // already gone: no-op, v unchanged
    s.live = false;
    s.body = undefined;
    s.v += 1;
    s.changed = true;
    return null;
  }

  let body: JsonObject;
  if (op.op === "set") {
    if (!isPlainObject(op.data)) return invalidAt(i, op.path);
    body = op.data;
  } else {
    if (!s.live) return { ok: false, error: "not_found", index: i, path: op.path };
    if (!isPlainObject(op.data) || !mergeable(op.data)) return invalidAt(i, op.path);
    body = mergePatch(currentBody(s), op.data);
  }
  const n = jsonByteLength(body, DOC_MAX_BYTES);
  if (n < 0) return invalidAt(i, op.path);
  if (n > DOC_MAX_BYTES) return { ok: false, error: "too_large", index: i, path: op.path };
  s.live = true;
  s.body = body;
  s.v += 1;
  s.changed = true;
  return null;
}

// Column `w`: `<client>:<n>` marks separated by spaces, least recent writer first. A tab's client is
// `[A-Za-z0-9_-]` (parseWriteId); an agent's carries its caller prefix (`@m<mid>:<client>`), so the mark splits at
// its last `:`, and no client has a space. Parsing is total: anything else is not a mark.

function parseMarks(w: string | null): WriteMark[] {
  const out: WriteMark[] = [];
  if (w === null) return out;
  for (const entry of w.split(" ")) {
    const i = entry.lastIndexOf(":");
    const n = Number(entry.slice(i + 1));
    if (i > 0 && /^[0-9]+$/.test(entry.slice(i + 1)) && Number.isSafeInteger(n))
      out.push({ client: entry.slice(0, i), n });
  }
  return out;
}

function markOf(w: string | null, client: string): number | null {
  return parseMarks(w).find((m) => m.client === client)?.n ?? null;
}

/** Whether a client's stored mark shows `mark`'s write as applied ("Store" above: high-water or exact). */
function matches(stored: number | null, mark: StoreWriteMark): boolean {
  return stored !== null && (mark.exact === true ? stored === mark.n : stored >= mark.n);
}

/** `w` with `mark` as its client's newest entry; the least recent of more than WRITE_CLIENTS_KEPT clients drops out. */
function withMark(w: string | null, mark: StoreWriteMark): string {
  const marks = parseMarks(w).filter((m) => m.client !== mark.client);
  marks.push({ client: mark.client, n: mark.n });
  return marks
    .slice(-WRITE_CLIENTS_KEPT)
    .map((m) => `${m.client}:${m.n}`)
    .join(" ");
}

function currentBody(s: Slot): JsonObject {
  if (s.body === undefined) s.body = JSON.parse(s.orig?.data ?? "{}") as JsonObject;
  return s.body;
}

/**
 * Whether proto `mergePatch` (the one copy of the `update` rules) applies `patch` as written: it assigns keys, so a
 * `__proto__` key would set a prototype instead of a field, and it skips `undefined` instead of refusing it.
 */
function mergeable(patch: PatchObject): boolean {
  for (const k of Object.keys(patch)) {
    const v = patch[k];
    if (k === "__proto__" || v === undefined) return false;
    if (isPlainObject(v) && !mergeable(v as PatchObject)) return false;
  }
  return true;
}

// =========================================================================================================
// Snapshots and sizes

function rowSnapshot(row: Row): DocSnapshot {
  if (row.deleted !== 0) {
    const t: Tombstone = { path: row.path, id: docIdOf(row.path), data: null, v: row.v, seq: row.seq, deleted: true };
    return t;
  }
  return { path: row.path, id: docIdOf(row.path), data: JSON.parse(row.data) as JsonObject, v: row.v, seq: row.seq };
}

function slotSnapshot(s: Slot, seq: number): DocSnapshot {
  if (!s.live || s.body === undefined) {
    return { path: s.path, id: docIdOf(s.path), data: null, v: s.v, seq, deleted: true };
  }
  return { path: s.path, id: docIdOf(s.path), data: s.body, v: s.v, seq };
}

/**
 * UTF-8 bytes of a snapshot's JSON, from the stored body's byte length (`dataBytes`) without parsing it. The
 * stored text is JSON.stringify output, so this equals jsonByteLength(snapshot).
 */
function snapshotBytes(path: string, v: number, seq: number, deleted: boolean, dataBytes: number): number {
  const envelope = deleted
    ? { path, id: docIdOf(path), data: null, v, seq, deleted: true }
    : { path, id: docIdOf(path), data: null, v, seq };
  return jsonByteLength(envelope) - 4 + dataBytes; // 4 = "null"
}

function setMeta(sql: SqlStorage, k: string, v: number): void {
  sql
    .exec("INSERT INTO meta (k, v) VALUES (?1, ?2) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, String(v))
    .toArray();
}

/** How a page is cut: its byte budget, and whether documents always come whole (StorePageOptions). */
type Cut = { maxBytes: number; whole: boolean };

/** Rows one page may take: `limit`, and never more than the smallest items could fill. */
function rowCap(query: Query | null, cut: Cut): number {
  return Math.min(query?.limit ?? Number.POSITIVE_INFINITY, Math.max(1, Math.floor(cut.maxBytes / MIN_ITEM_BYTES)));
}

/** A live document whose snapshot alone exceeds the page, on a page that allows stubs. */
function isStub(row: KeyRow, cut: Cut): boolean {
  return !cut.whole && row.deleted === 0 && snapshotBytes(row.path, row.v, row.seq, false, row.n) > cut.maxBytes;
}

/** Bytes one row costs on a page: its snapshot's or stub's JSON, plus a comma. */
function itemBytes(row: KeyRow, cut: Cut): number {
  if (isStub(row, cut))
    return jsonByteLength({ path: row.path, v: row.v, seq: row.seq, size: row.n, truncated: true }) + 1;
  return snapshotBytes(row.path, row.v, row.seq, row.deleted !== 0, row.n) + 1;
}

// =========================================================================================================
// SQL builders

/** Numbered parameters (`?N`), so one binding can appear several times. */
class Params {
  readonly values: SqlStorageValue[] = [];
  add(v: SqlStorageValue): string {
    this.values.push(v);
    return `?${this.values.length}`;
  }
}

/** The three parts of an orderBy sort key as SQL: missing flag (0/1), JSON type rank, value. */
type SortKey = { missing: string; rank: string; value: string };

function sortKey(field: string, p: Params): SortKey {
  const f = p.add(jsonPath(field));
  const t = `json_type(docs.data, ${f})`;
  return {
    missing: `(${t} IS NULL)`,
    rank: `CASE ${t} WHEN 'null' THEN 0 WHEN 'false' THEN 1 WHEN 'true' THEN 1 WHEN 'integer' THEN 2 WHEN 'real' THEN 2 WHEN 'text' THEN 3 WHEN 'array' THEN 4 ELSE 5 END`,
    value: `json_extract(docs.data, ${f})`,
  };
}

/** `sortKey`'s rank for a json_type result, in JS. */
function rankOf(t: string | null): number {
  switch (t) {
    case "null":
      return 0;
    case "false":
    case "true":
      return 1;
    case "integer":
    case "real":
      return 2;
    case "text":
      return 3;
    case "array":
      return 4;
    default:
      return 5;
  }
}

/** A page's rows: one collection's direct children, or every document (`null`). */
function scopeConds(query: Query | null, p: Params): string[] {
  return query === null ? [] : childConds(query.collection, p);
}

/** Direct children of `collection`: the primary-key range, then "no further '/' after the prefix". */
function childConds(collection: CollectionPath, p: Params): string[] {
  return [
    `docs.path >= ${p.add(`${collection}/`)}`,
    `docs.path < ${p.add(`${collection}0`)}`,
    `instr(substr(docs.path, ${p.add(collection.length + 2)}), '/') = 0`,
  ];
}

/** `a.b` -> `$."a"."b"`. Field keys match PATH_SEGMENT_RE (validateQuery), so quoting is safe. */
function jsonPath(field: string): string {
  return `$${field
    .split(".")
    .map((k) => `."${k}"`)
    .join("")}`;
}

const NUMERIC = "('integer','real')";

/** `(t, x)` (a json_type and its json_extract) equals the primitive `value`, same JSON type. */
function eqLit(t: string, x: string, value: JsonPrimitive, p: Params): string {
  if (value === null) return `(${t} = 'null')`;
  if (typeof value === "boolean") return `(${t} = '${value ? "true" : "false"}')`;
  if (typeof value === "number") return `(${t} IN ${NUMERIC} AND ${x} = ${p.add(value)})`;
  return `(${t} = 'text' AND ${x} = ${p.add(value)})`;
}

function rangeLit(t: string, x: string, op: "<" | "<=" | ">" | ">=", value: JsonPrimitive, p: Params): string {
  // `<`/`>` null never match; still reference `t` so every numbered parameter stays bound.
  if (value === null) return op === "<=" || op === ">=" ? `(${t} = 'null')` : `(${t} = 'null' AND 0)`;
  // Booleans: json_extract gives 1/0; bind 1/0 too (a bound JS boolean arrives as the text "true").
  if (typeof value === "boolean") return `(${t} IN ('true','false') AND ${x} ${op} ${p.add(value ? 1 : 0)})`;
  if (typeof value === "number") return `(${t} IN ${NUMERIC} AND ${x} ${op} ${p.add(value)})`;
  return `(${t} = 'text' AND ${x} ${op} ${p.add(value)})`;
}

function whereSql(c: WhereClause, p: Params): string {
  const f = p.add(jsonPath(c.field));
  const t = `json_type(docs.data, ${f})`;
  const x = `json_extract(docs.data, ${f})`;
  switch (c.op) {
    case "==":
      return eqLit(t, x, c.value, p);
    case "!=":
      return `(${t} IS NOT NULL AND NOT ${eqLit(t, x, c.value, p)})`;
    case "<":
    case "<=":
    case ">":
    case ">=":
      return rangeLit(t, x, c.op, c.value, p);
    case "in": {
      // One JSON-array binding instead of one per value keeps the bound-parameter count small and fixed.
      const kind = (ty: string): string => `(CASE WHEN ${ty} IN ${NUMERIC} THEN 'number' ELSE ${ty} END)`;
      return `EXISTS (SELECT 1 FROM json_each(${p.add(JSON.stringify(c.value))}) AS iv WHERE ${kind(t)} = ${kind("iv.type")} AND ${x} IS iv.value)`;
    }
    case "array-contains":
      return `(${t} = 'array' AND EXISTS (SELECT 1 FROM json_each(docs.data, ${f}) AS je WHERE ${eqLit("je.type", "je.value", c.value, p)}))`;
  }
}
