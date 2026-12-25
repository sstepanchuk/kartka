// Bytes the large-body routes hold at once in one isolate (ARCHITECTURE 9.3, 9.5, 9.8). A photo or video is read
// whole and cleaned into a second copy, so one 25 MB upload holds up to 50 MB, and an isolate has 128 MB for every
// request it serves. Since the shell and MCP share one Worker (decision Q93), a large MCP request (a 16 MB publish
// with inline media, mcp/http.ts) takes from the same budget. Each request first takes its cost; when the budget is
// spent, the next one waits (its body stays unread, so the client is slowed down, not refused) and gives up with 503
// after HOLD_WAIT_MS (the Fault `busy`, with QUOTAS.hold's Retry-After).
//
// A request whose client goes away may be cancelled without running its `finally`, so every hold also ends by
// itself after HOLD_TTL_MS: a lost release can only shrink the budget for that long. Waiters poll on their own
// timer; one request never resolves a promise of another.

import { HOLD_MAX_BYTES } from "../contracts/quotas.ts";
import { contentLength, peek, releaseAtEnd } from "./body.ts";

export const HOLD_WAIT_MS = 20_000;
/** Longer than reading, cleaning and storing 25 MB takes; past it a hold counts no more. */
export const HOLD_TTL_MS = 120_000;
/** How often a waiting upload looks again. */
const POLL_MS = 250;

type Entry = { cost: number; exp: number };
const entries = new Set<Entry>();

/** What an upload of `size` bytes takes: the body and the cleaner's copy. */
export function holdCost(size: number): number {
  return Math.min(2 * size, HOLD_MAX_BYTES);
}

/** Bytes held now; drops holds past their TTL first. */
export function heldBytes(now = Date.now()): number {
  let held = 0;
  for (const e of entries) {
    if (e.exp <= now) entries.delete(e);
    else held += e.cost;
  }
  return held;
}

/**
 * Takes `holdCost(size)` from the budget, waiting up to `waitMs` for room; returns the release function, or null
 * when the wait ran out. The release is safe to call twice.
 */
export function hold(size: number, waitMs = HOLD_WAIT_MS): Promise<(() => void) | null> {
  return holdBytes(holdCost(size), waitMs);
}

/** `hold` for a cost the caller worked out itself (at most HOLD_MAX_BYTES, so it can always get through alone). */
export async function holdBytes(bytes: number, waitMs = HOLD_WAIT_MS): Promise<(() => void) | null> {
  const cost = Math.min(Math.max(0, bytes), HOLD_MAX_BYTES);
  const deadline = Date.now() + waitMs;
  while (heldBytes() + cost > HOLD_MAX_BYTES) {
    const left = deadline - Date.now();
    if (left <= 0) return null;
    await new Promise<void>((resolve) => setTimeout(resolve, Math.min(left, POLL_MS)));
  }
  const entry: Entry = { cost, exp: Date.now() + HOLD_TTL_MS };
  entries.add(entry);
  return () => {
    entries.delete(entry);
  };
}

/**
 * What a request pays whose body its handler reads while it runs (/mcp: the SDK reads the JSON-RPC body): a body up
 * to `free` bytes takes nothing, so small calls stay fast while large uploads wait for room; a longer one takes
 * `factor` times its size, counted to at most `max` bytes, the largest body the handler takes.
 */
export type BodyHold = { readonly free: number; readonly factor: number; readonly max: number };

/**
 * Runs `run` inside the hold budget, by `policy`. The cost comes from Content-Length. A POST body without one
 * (chunked, or HTTP/2 without the header) is read up to `policy.free` first: a small call ends there and costs
 * nothing, a longer one is charged as the largest allowed, since its size is unknown until the handler has read it
 * all. The hold ends when the response body ends: the handler may answer as an event stream and finish after
 * `run` returns. A response the client abandons ends it by cancel, and a lost release still ends by HOLD_TTL_MS.
 * Null: no room came within `waitMs`; the body is cancelled, and the caller answers that it is busy.
 */
export async function holdWhile(
  request: Request,
  policy: BodyHold,
  waitMs: number,
  run: (request: Request) => Promise<Response>,
): Promise<Response | null> {
  if (request.method !== "POST" || request.body === null) return run(request);
  const declared = contentLength(request.headers);
  let size = typeof declared === "number" ? declared : null;
  let req = request;
  if (size === null) {
    const peeked = await peek(request, policy.free);
    req = peeked.request;
    size = peeked.size ?? policy.max;
  }
  if (size <= policy.free) return run(req);
  const release = await holdBytes(Math.min(size, policy.max) * policy.factor, waitMs);
  if (release === null) {
    await req.body?.cancel().catch(() => {});
    return null;
  }
  let res: Response;
  try {
    res = await run(req);
  } catch (e) {
    release();
    throw e;
  }
  return releaseAtEnd(res, release);
}
