// DailyBudget: what pages used of one UTC day's ceilings (QUOTAS page_rows, upload_bytes, upload_files).
//
// Persisting a counter on every write would double the rows a change costs, so the document-row count lives in
// memory, in a `counters` row written every BUDGET_FLUSH_ROWS rows, and in each socket's attachment (`pend`) for the rows
// since then: hibernation keeps attachments, and a closing socket persists its share. Only an eviction without close
// events can lose up to a flush interval. Uploads come over RPC, with no socket to carry a share, but each one is a
// `files` row with its size and time: today's file count and bytes are read back from those rows when the budget
// loads. Files that came in commits have no row: their count is the `agent_uploads` row of `counters` (do/schema.ts
// COUNTER).

import type { UploadedCount } from "../../contracts/artifact-rpc.ts";
import type { Err } from "../../contracts/fault.ts";
import { QUOTAS } from "../../contracts/quotas.ts";
import { DAY_MS } from "../../lib/time.ts";
import type { Tables } from "./card.ts";
import { err } from "./input.ts";
import type { MetaRepo } from "./meta.ts";
import { attachmentOf, type SocketAttachment } from "./sockets/state.ts";

/**
 * Page-write rows between two writes of the `page_rows` counter row: the counter costs one row per this many, and an
 * eviction without close events forgets at most this many. Tied to the ceiling: 0.1% of it either way.
 */
export const BUDGET_FLUSH_ROWS = Math.ceil(QUOTAS.page_rows.max / 1000);

/**
 * One day's use. `used`: document rows of page writes, `flushed` of them in the `page_rows` counter row. `files` /
 * `bytes`: today's uploads, read from the `files` rows themselves, which recordFile writes anyway, so they never
 * need a flush.
 */
type Budget = { day: number; used: number; flushed: number; files: number; bytes: number };

export class DailyBudget {
  readonly #ctx: DurableObjectState;
  readonly #tables: Tables;
  readonly #meta: MetaRepo;
  // Today's budget, loaded lazily (load).
  #b: Budget | null = null;

  constructor(ctx: DurableObjectState, tables: Tables, meta: MetaRepo) {
    this.#ctx = ctx;
    this.#tables = tables;
    this.#meta = meta;
  }

  /** The budget of `day`; `exclude`: a closing socket whose share the caller adds itself. */
  load(day: number, exclude?: WebSocket): Budget {
    if (this.#b !== null && this.#b.day === day) return this.#b;
    const stored = this.#meta.pageRows(day);
    let pend = 0;
    for (const ws of this.#ctx.getWebSockets()) {
      if (ws === exclude) continue;
      const a = attachmentOf(ws);
      if (a && a.pd === day) pend += a.pend ?? 0;
    }
    // `files` has no index on `at`: a scan, once per load, reading rows and writing none.
    const up = this.#tables.sql
      .exec<{ n: number; b: number }>(
        "SELECT count(*) AS n, coalesce(sum(size), 0) AS b FROM files WHERE at >= ?1 AND at < ?2",
        day * DAY_MS,
        (day + 1) * DAY_MS,
      )
      .one();
    const agent = this.#meta.agentUploads(day);
    this.#b = { day, used: stored + pend, flushed: stored, files: up.n + agent.n, bytes: up.b + agent.b };
    return this.#b;
  }

  /**
   * The day's upload ceiling for agent-uploaded files of a commit (10.2 item 8), together with people's uploads.
   * Synchronous: the caller checks and then writes in the same run. Returns the counter's write, to run inside the
   * caller's transaction (it writes nothing when nothing is counted), and the in-memory update to apply after the
   * transaction; `rate_limited` past the ceiling.
   */
  countUploaded(
    uploaded: UploadedCount | undefined,
    now: number,
  ): { write: () => void; apply: () => void } | Err<"rate_limited"> {
    if (uploaded === undefined || (uploaded.files === 0 && uploaded.bytes === 0))
      return { write: () => {}, apply: () => {} };
    const day = Math.floor(now / DAY_MS);
    const b = this.load(day);
    if (b.files + uploaded.files > QUOTAS.upload_files.max || b.bytes + uploaded.bytes > QUOTAS.upload_bytes.max)
      return err("rate_limited");
    // Only the agent part goes into the row: load() adds people's `files` rows to it.
    const agent = this.#meta.agentUploads(day);
    return {
      write: () => this.#meta.setAgentUploads({ d: day, n: agent.n + uploaded.files, b: agent.b + uploaded.bytes }),
      apply: () => {
        b.files += uploaded.files;
        b.bytes += uploaded.bytes;
      },
    };
  }

  /** One more file of `size` bytes fits today's upload ceiling and page rows (recordFile, canUpload). */
  uploadFits(at: number, size: number): boolean {
    const b = this.load(Math.floor(at / DAY_MS));
    const { page_rows, upload_bytes, upload_files } = QUOTAS;
    return !(
      b.files + 1 > upload_files.max ||
      b.bytes + size > upload_bytes.max ||
      b.used + b.files + 1 > page_rows.max
    );
  }

  /** A `files` row of `size` bytes was written (+1) or deleted (-1) at `at`: one loaded later reads the rows. */
  fileCounted(at: number, size: number, sign: 1 | -1): void {
    const b = this.#b;
    if (b !== null && b.day === Math.floor(at / DAY_MS)) {
      b.files += sign;
      b.bytes += sign * size;
    }
  }

  /** `rows` document rows that a page write of socket `ws` changed. */
  countRows(ws: WebSocket, att: SocketAttachment, b: Budget, rows: number): void {
    b.used += rows;
    att.pend = (att.pd === b.day ? (att.pend ?? 0) : 0) + rows;
    att.pd = b.day;
    ws.serializeAttachment(att);
    if (b.used - b.flushed >= BUDGET_FLUSH_ROWS) this.#flush(b);
  }

  /** A socket closed: rows only its attachment remembered would be lost with it, so they are stored now. */
  socketClosed(ws: WebSocket, att: SocketAttachment, day: number): void {
    if ((att.pend ?? 0) <= 0 || att.pd !== day || this.#tables.gone) return;
    const wasLoaded = this.#b !== null && this.#b.day === day;
    const b = this.load(day, ws);
    if (!wasLoaded) b.used += att.pend ?? 0;
    att.pend = 0;
    try {
      ws.serializeAttachment(att);
    } catch {
      // Already closed; nothing reads it again.
    }
    this.#flush(b);
  }

  /** After the purge: nothing is counted any more. */
  reset(): void {
    this.#b = null;
  }

  #flush(b: Budget): void {
    this.#meta.setPageRows(b.day, b.used);
    b.flushed = b.used;
    for (const ws of this.#ctx.getWebSockets()) {
      const a = attachmentOf(ws);
      if (!a || (a.pend ?? 0) === 0) continue;
      a.pend = 0;
      ws.serializeAttachment(a);
    }
  }
}
