// The page's position (ARCHITECTURE 9.12): rt sends where the person is (restore.ts currentPos) as ui.pos once the
// scroll rests, when the page hides and around each new entry, and restores a position, or a switch's row (hit.ts),
// when an entry comes back.

import { NAV_POS_IDLE_MS, type NavPos } from "@kartka/proto/nav";
import type { Bridge } from "../bridge.ts";
import { showHit } from "../hit.ts";
import { currentPos, restorePos } from "../restore.ts";

/**
 * Installs the position's listeners until `signal` aborts. Nothing goes out unless `on` (a port with nav is in),
 * nor while a push waits (`busy`: their count), the scroll is locked or a restore runs.
 */
export function installPos(send: Bridge["send"], on: () => boolean, busy: () => number, signal: AbortSignal) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The last position sent, as JSON. */
  let last = "";
  /** The last position with an anchor: an overlay that hides the page keeps it (restore.ts currentPos). */
  let anchored: NavPos | null = null;
  let locked = false;
  let restoring = false;
  let stopRestore = (): void => {};
  const report = (): void => {
    clearTimeout(timer);
    if (!on() || locked || restoring || busy() > 0) return;
    const p = currentPos(document, window, anchored);
    if (p.a !== undefined) anchored = p;
    const key = JSON.stringify(p);
    if (key === last) return;
    last = key;
    send("ui.pos", p);
  };
  const onScroll = (): void => {
    if (!on()) return;
    clearTimeout(timer);
    timer = setTimeout(report, NAV_POS_IDLE_MS);
  };
  addEventListener("scroll", onScroll, { passive: true, signal });
  addEventListener("pagehide", report, { signal });
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && report(), { signal });
  return {
    report,
    /** A new entry or a traversal: the next position goes out even when it is the same as the last. */
    fresh: (): void => void (last = ""),
    /** Restores `p` (if any, and if the scroll is free), then runs `then`. */
    settle(p: NavPos | undefined, then?: () => void): void {
      stopRestore();
      restoring = true;
      let live = true;
      const end = (): void => {
        if (!live) return;
        live = false;
        restoring = false;
        then?.();
      };
      stopRestore = p === undefined || locked ? (end(), () => {}) : restorePos(p, end);
    },
    /** Scrolls to a switch's row and marks it (hit.ts), then runs `then`. */
    hit(row: string, then: () => void): void {
      stopRestore();
      stopRestore = showHit(document, row, then);
    },
    /** The chat viewer locked (true) or freed (false) the page's scroll. */
    lock(v: boolean): void {
      locked = v;
      if (v) stopRestore();
    },
    stop(): void {
      clearTimeout(timer);
      stopRestore();
    },
  };
}
