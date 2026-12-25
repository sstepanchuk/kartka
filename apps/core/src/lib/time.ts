// Time as the Worker's modules spell it (edge/share-links.ts, tokens/mac.ts, do/artifact/,
// analytics/opens.ts, mcp/ and routes/owner/). Every
// timestamp in a DO row or an RPC argument is epoch milliseconds; token `exp` values are unix seconds.

export const MINUTE_MS = 60_000;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

/** Unix seconds of an epoch-ms time (`now`: the caller's clock, Date.now() by default), as token `exp` counts them. */
export function nowSec(now: number = Date.now()): number {
  return Math.floor(now / 1000);
}

/**
 * ISO 8601 in UTC with whole seconds (7.1): the milliseconds cost tokens and tell the reader nothing. The opens log's
 * Analytics SQL takes its time bounds in this spelling too.
 */
export function iso(ms: number): string;
export function iso(ms: number | null): string | null;
export function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(".000Z", "Z");
}
