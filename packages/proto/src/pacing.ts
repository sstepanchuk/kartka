// The limits a client paces itself within, as its own copies of the server's numbers: the Artifact DO's per-socket
// limits (ARCHITECTURE 5.4), which AnswerPacer (ws.ts) keeps each client of a socket within, and the shell's push
// gate of in-card navigation (9.12).
//
// The DO counts each socket's messages in fixed windows of RATE_WINDOW_MS: a window starts at the first message
// that arrives RATE_WINDOW_MS or more after the previous window's start, and counts what arrives until the next
// one starts. Over WRITES_PER_SECOND_MAX writes or OPS_PER_SECOND_MAX ops in a window close the socket (4429);
// over SUBS_PER_SECOND_MAX subs get `docs` with `rate_limited`. The DO answers every write (`ack`) and every sub
// (`docs`) in the same synchronous step in which it counts it.

import { OPS_PER_SECOND_MAX, SUBS_PER_SECOND_MAX, WRITES_PER_SECOND_MAX } from "./data.ts";

/** Length of the DO's counting window, ms: the "second" of the per-second limits. */
export const RATE_WINDOW_MS = 1000;

/** A per-window cap: `messages`, and `units` (ops) summed over them. */
export type RateLimit = { readonly messages: number; readonly units: number };

/** The limits per socket per window, by client message; the DO checks these same numbers. */
export const SOCKET_RATE: { readonly write: RateLimit; readonly sub: RateLimit } = {
  write: { messages: WRITES_PER_SECOND_MAX, units: OPS_PER_SECOND_MAX },
  sub: { messages: SUBS_PER_SECOND_MAX, units: Infinity },
};

/**
 * The push gate (9.12 "The gate"). A push is allowed right after a user activation of the top document, at most
 * `burst` per `burstMs`; or, without one, when the last push was more than `gapMs` ago and fewer than `windowMax`
 * pushes were made in `windowMs` (the fallback for engines that may not pass a tap in the frame up to the parent). A
 * push within `mergeMs` of the last allowed push of the same card changes that entry instead of making a new one. A
 * switch waits up to `lateMs` for the activation, and reads it every `tickMs`: in Chromium the frame is in another
 * process, and the tap's activation reaches the top through the browser, up to 14 ms after the frame's message
 * (measured, PR-F1).
 */
export const NAV_GATE = {
  mergeMs: 50,
  burst: 4,
  burstMs: 1000,
  gapMs: 1000,
  windowMs: 30_000,
  windowMax: 10,
  lateMs: 200,
  tickMs: 10,
} as const;
