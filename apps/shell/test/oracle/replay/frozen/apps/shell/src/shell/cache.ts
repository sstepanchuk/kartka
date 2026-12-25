// FROZEN: apps/shell/src/shell/cache.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// The shell's document cache (ARCHITECTURE 5.4): confirmed documents from the server, plus an outbox of the
// page's writes that the server has not acknowledged yet. Reads see confirmed state with pending ops applied on
// top, in order; an `ack` moves an op into the confirmed state, a failed `ack` simply drops it (rollback).

import type {
  CollectionPath,
  DocPath,
  DocSnapshot,
  ErrorCode,
  JsonObject,
  LiveDoc,
  WriteOp,
  WriteResult,
} from "../../../../packages/proto/src/data.ts";
import type { BridgeDoc } from "../../../../packages/proto/src/bridge.ts";
import { docIdOf, isChildOf, parentOf } from "../../../../packages/proto/src/guards.ts";
import { applyOp } from "../../../../packages/proto/src/query.ts";

/** A failure the page acts on (bridge `RPC_ERROR.app`). */
export type AppError = { code: ErrorCode; path?: DocPath; current?: BridgeDoc | null };

export type WriteWaiter = { resolve: (results: WriteResult[]) => void; reject: (error: AppError) => void };

export type PendingWrite = {
  /** Also the `n` of its `wid`: outbox order is send order, so rids grow in the order writes first go out. */
  rid: number;
  ops: WriteOp[];
  /**
   * Until this time (shell clock) a later write to the same document may join this one while it is the outbox's last
   * write, and it is not sent; null once it may go. Only a write that was never sent is ever held, so a joined write
   * never reuses a sent `wid`.
   */
  holdUntil: number | null;
  /** Sent on the current socket; cleared when the socket drops so the write is replayed. */
  sent: boolean;
  /** Changes whenever `ops` change (a write joined it), so subscriptions see a new result. */
  stamp: number;
  /** Every page call this write answers: one, or several joined. */
  waiters: WriteWaiter[];
};

/**
 * A document as reads see it. `pending`: unacknowledged ops of this page touch it. `key` changes whenever what
 * reads see may change: the confirmed `seq` (unique per change of a path) and the stamps of the pending writes.
 */
export type ViewDoc = { path: DocPath; data: JsonObject; v: number; pending: boolean; key: string };

export class DocCache {
  readonly #confirmed = new Map<DocPath, LiveDoc>();
  #omitted = new Set<CollectionPath>();
  /** Highest seq seen; sent as `hello.since` on reconnect. */
  seq = 0;
  /** A full snapshot has arrived at least once. */
  ready = false;
  readonly outbox: PendingWrite[] = [];

  /** Full `welcome` (first, or `reset`): replaces every confirmed document; the outbox stays. */
  replaceAll(docs: DocSnapshot[], seq: number, omitted: CollectionPath[]): void {
    this.#confirmed.clear();
    for (const d of docs) this.#put(d);
    this.#omitted = new Set(omitted);
    this.seq = seq;
    this.ready = true;
  }

  /** `changes`, or a `welcome` with a usable `since`. */
  applyChanges(docs: DocSnapshot[], seq: number): void {
    for (const d of docs) this.#put(d);
    this.seq = Math.max(this.seq, seq);
  }

  /** `docs` reply to `sub`: the whole collection, now complete. */
  loadCollection(collection: CollectionPath, docs: DocSnapshot[], seq: number): void {
    for (const path of [...this.#confirmed.keys()]) if (isChildOf(path, collection)) this.#confirmed.delete(path);
    for (const d of docs) this.#put(d);
    this.#omitted.delete(collection);
    this.seq = Math.max(this.seq, seq);
  }

  /** Every document of the collection is in the cache. */
  isLoaded(collection: CollectionPath): boolean {
    return this.ready && !this.#omitted.has(collection);
  }

  /** The server's copy after a conflict (`null`: it does not exist). */
  putCurrent(path: DocPath, current: DocSnapshot | null): void {
    if (current === null) this.#confirmed.delete(path);
    else this.#put(current);
  }

  #put(d: DocSnapshot): void {
    if (d.deleted === true) this.#confirmed.delete(d.path);
    else this.#confirmed.set(d.path, d);
  }

  /** Move an acknowledged write into the confirmed state; the `ack` carries only versions, not bodies. */
  confirm(ops: WriteOp[], results: WriteResult[]): void {
    ops.forEach((op, i) => {
      const r = results[i];
      if (r === undefined) return;
      const next = applyOp(this.#confirmed.get(op.path)?.data ?? null, op);
      // `not_found`: the base lives in a collection this cache has not loaded; nothing to keep.
      if (next === "not_found" || next === null) this.#confirmed.delete(op.path);
      else this.#confirmed.set(op.path, { path: op.path, id: docIdOf(op.path), data: next, v: r.v, seq: r.seq });
      this.seq = Math.max(this.seq, r.seq);
    });
  }

  /** Remove a write from the outbox (acknowledged or failed). */
  take(rid: number): PendingWrite | undefined {
    const i = this.outbox.findIndex((w) => w.rid === rid);
    return i < 0 ? undefined : this.outbox.splice(i, 1)[0];
  }

  /** Whether pending ops touch `path` (doc target) or a direct child of `collection` (query target). */
  hasPending(match: (path: DocPath) => boolean): boolean {
    return this.outbox.some((w) => w.ops.some((op) => match(op.path)));
  }

  /** One document as reads see it, or null. */
  view(path: DocPath): ViewDoc | null {
    const base = this.#confirmed.get(path);
    let data: JsonObject | null = base?.data ?? null;
    let key = String(base?.seq ?? 0);
    let pending = false;
    for (const w of this.outbox) {
      let touched = false;
      for (const op of w.ops) {
        if (op.path !== path) continue;
        touched = true;
        const next = applyOp(data, op);
        // The server will reject an update of an absent document; the overlay leaves it absent.
        if (next !== "not_found") data = next;
      }
      if (touched) {
        pending = true;
        key += `.${w.stamp}`;
      }
    }
    return data === null ? null : { path, data, v: base?.v ?? 0, pending, key };
  }

  /** Direct children of a collection as reads see them, unordered. */
  children(collection: CollectionPath): ViewDoc[] {
    const paths = new Set<DocPath>();
    for (const path of this.#confirmed.keys()) if (isChildOf(path, collection)) paths.add(path);
    for (const w of this.outbox) for (const op of w.ops) if (parentOf(op.path) === collection) paths.add(op.path);
    const out: ViewDoc[] = [];
    for (const path of paths) {
      const doc = this.view(path);
      if (doc !== null) out.push(doc);
    }
    return out;
  }
}

/** The bridge shape of a cached document. Data is shared, not copied: structured clone copies it on post. */
export function toBridgeDoc(d: ViewDoc): BridgeDoc {
  const doc: BridgeDoc = { path: d.path, id: docIdOf(d.path), data: d.data, v: d.v };
  if (d.pending) doc.pending = true;
  return doc;
}

/** A conflict's `current` for the page: tombstones never cross the bridge. */
export function bridgeCurrent(current: DocSnapshot | null | undefined): BridgeDoc | null {
  if (current === null || current === undefined || current.deleted === true) return null;
  return { path: current.path, id: current.id, data: current.data, v: current.v };
}
