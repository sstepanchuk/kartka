// The card's outbox (ARCHITECTURE 5.4; proto ws.ts): when the page's writes leave. The writes themselves wait in the
// cache (cache.ts DocCache.outbox), where reads see them over the confirmed documents, until their `ack`; this module
// holds the rules of their sending: the join of a typing person's writes, the guard behind a conditional write, the
// wid, and the write pacer that keeps them within the DO's per-socket limits.

import { WRITE_COALESCE_MS, type DocPath, type WriteOp } from "@kartka/proto/data";
import { coalesce } from "@kartka/proto/query";
import { AnswerPacer, newWriteClient, type AckMessage } from "@kartka/proto/ws";
import { SOCKET_RATE } from "@kartka/proto/pacing";
import { bridgeCurrent, type AppError, type DocCache, type WriteWaiter } from "./cache.ts";
import type { Clock } from "./clock.ts";
import type { Wire } from "./conn.ts";

/** A card's outbox, as its Shell (shell.ts) drives it. */
export type Outbox = {
  /**
   * Puts a page write in the outbox (5.4) and sends what may go. A one-op set or update without `ifVersion` waits
   * WRITE_COALESCE_MS, and a later write to its document joins it (proto query.ts `coalesce`) if it comes meanwhile
   * and nothing else was queued in between: a typing person costs one row per window, not per key. Joining only the
   * outbox's last write keeps the DO applying writes in the order the page made them (t1, t2, t1 stays three
   * writes). Any other write is never joined and goes at once: it ends every wait before it, so the outbox still
   * leaves strictly in order. A hidden tab holds nothing: pages save on visibilitychange or pagehide, and a hidden
   * tab may be frozen or closed before a timer fires.
   */
  queueWrite(ops: WriteOp[], waiter: WriteWaiter): void;
  /** The `ack` of a write: it answers every page call it holds, frees pacing, and a write held behind it may go. */
  ackWrite(msg: AckMessage): void;
  /** A hidden tab may be frozen or discarded next: writes waiting for later ones to join them go now. */
  releaseWrites(): void;
  /** `welcome`: every write not acknowledged goes again, in outbox order, with its wid. */
  resendWrites(): void;
  /** The socket went down: what it carried is unacknowledged, and the DO counts afresh on the next one. */
  pauseWrites(): void;
  /** The card's end: every waiting write fails with it. */
  failWrites(error: AppError): void;
};

/** The outbox over `cache`'s pending writes; `visible` is ShellDeps.visible (a hidden tab holds no write). */
export function cardOutbox(cache: DocCache, wire: Wire, clock: Clock, visible: () => boolean): Outbox {
  const outbox = cache.outbox;
  /** This tab's `wid` client (proto ws.ts). */
  const cid = newWriteClient();
  /** `write` stays within the DO's per-socket limits for any network delay (proto ws.ts). */
  const pace = new AnswerPacer(SOCKET_RATE.write);
  let timer: unknown;
  /** Source of outbox stamps (cache.ts PendingWrite). */
  let stamps = 0;

  /**
   * Sends unsent writes in outbox (= rid) order once their wait is over, as the pacer allows. The wid is
   * `<tab id>.<rid>`, the same on every resend, and rids grow in first-send order, as the DO's replay check needs
   * (proto ws.ts).
   *
   * A write that touches a document an earlier unacknowledged conditional write touches waits for that ack, and so
   * does everything after it. Otherwise, if the conditional write was refused and its ack lost, the later write's
   * mark on the document would make the resend look applied (`replayed`) instead of being refused again.
   */
  const flush = (): void => {
    if (!wire.isLive()) return;
    clock.clearTimeout(timer);
    timer = undefined;
    const now = clock.mono();
    const guarded = new Set<DocPath>();
    for (const w of outbox) {
      const held = w.ops.some((op) => guarded.has(op.path));
      for (const op of w.ops) if (op.ifVersion !== undefined) guarded.add(op.path);
      if (w.sent) continue;
      if (held) return;
      let wait = w.holdUntil === null ? 0 : w.holdUntil - now;
      if (wait <= 0) wait = pace.wait(now, w.ops.length);
      // Infinity: every write in the window is still unacknowledged; the next ack calls this again.
      if (wait > 0) {
        if (wait !== Infinity) timer = clock.setTimeout(flush, wait);
        return;
      }
      // From here on nothing joins it: its wid may reach the DO.
      w.holdUntil = null;
      if (!wire.sendFrame({ t: "write", rid: w.rid, ops: w.ops, wid: `${cid}.${w.rid}` })) return;
      w.sent = true;
      pace.sent(w.rid, w.ops.length);
    }
  };

  return {
    queueWrite(ops, waiter) {
      const now = clock.mono();
      const op = ops.length === 1 ? ops[0] : undefined;
      const holds = op !== undefined && op.ifVersion === undefined && op.op !== "delete" && visible();
      if (op !== undefined && holds) {
        // A held write has one op; coalesce refuses another document's.
        const last = outbox.at(-1);
        if (last !== undefined && last.holdUntil !== null && now < last.holdUntil) {
          const joined = coalesce(last.ops[0]!, op);
          if (joined !== null) {
            last.ops = [joined];
            last.stamp = ++stamps;
            last.waiters.push(waiter);
            return flush();
          }
        }
      } else {
        for (const w of outbox) w.holdUntil = null;
      }
      outbox.push({
        rid: wire.nextRid(),
        ops,
        holdUntil: holds ? now + WRITE_COALESCE_MS : null,
        sent: false,
        stamp: ++stamps,
        waiters: [waiter],
      });
      flush();
    },

    ackWrite(msg) {
      pace.answered(msg.rid, clock.mono());
      const w = cache.take(msg.rid);
      if (w !== undefined) {
        if (msg.error !== undefined) {
          const failure: AppError = { code: msg.error };
          if (msg.path !== undefined) failure.path = msg.path;
          if (msg.current !== undefined && msg.path !== undefined) {
            cache.putCurrent(msg.path, msg.current);
            failure.current = bridgeCurrent(msg.current);
          }
          for (const x of w.waiters) x.reject(failure);
        } else {
          // A replayed write was applied before; re-applying its ops would put them over newer state.
          if (msg.replayed !== true) cache.confirm(w.ops, msg.results);
          for (const x of w.waiters) x.resolve(msg.results);
        }
      }
      flush();
    },

    releaseWrites() {
      for (const w of outbox) w.holdUntil = null;
      flush();
    },

    resendWrites() {
      for (const w of outbox) w.sent = false;
      flush();
    },

    pauseWrites() {
      for (const w of outbox) w.sent = false;
      pace.reset();
      clock.clearTimeout(timer);
      timer = undefined;
    },

    failWrites(error) {
      clock.clearTimeout(timer);
      for (const w of outbox.splice(0)) for (const x of w.waiters) x.reject(error);
    },
  };
}
