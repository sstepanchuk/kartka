// The isolate's hold budget (src/edge/hold.ts) taken whole for one case, so that a large body waits and is refused
// (503). The Worker and this test share the isolate, so they share the budget. A wait polls with setTimeout(…, 250) and
// reads Date, which the routes tests freeze (harness.ts freezeClock). So that no pinned byte depends on how fast the
// machine is, Date stays frozen through the case, and the first poll of a wait makes one jump past the 20 s deadline
// (and fires at once): everything before the hold reads the start, everything after it one fixed later time. After
// the case the clock is set to the start + 30 s.

import { vi } from "vitest";
import { HOLD_WAIT_MS, holdBytes } from "../../src/edge/hold.ts";
import { HOLD_MAX_BYTES } from "../../src/contracts/quotas.ts";

/** edge/hold.ts POLL_MS: how often a waiting request looks again. */
const POLL_MS = 250;

/** Runs `run` with the hold budget full; the clock ends 30 s after where it started. */
export async function whileFull<T>(run: () => Promise<T>): Promise<T> {
  const release = await holdBytes(HOLD_MAX_BYTES, 0);
  if (release === null) throw new Error("the hold budget is not free");
  const at = Date.now();
  const real = globalThis.setTimeout;
  let jumped = false;
  globalThis.setTimeout = ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    if (!jumped && ms === POLL_MS) {
      jumped = true;
      vi.setSystemTime(at + HOLD_WAIT_MS + 1);
      return real(fn, 0, ...args);
    }
    return real(fn, ms, ...args);
  }) as typeof setTimeout;
  try {
    return await run();
  } finally {
    globalThis.setTimeout = real;
    release();
    vi.setSystemTime(at + 30_000);
  }
}
