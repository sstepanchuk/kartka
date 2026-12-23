// The rate limit per link (ARCHITECTURE 9.10 step 10). Q104 sets 60 a minute per link for data.json and the text
// view together. The preview title's GET shares the limit, and owner tokens count per member: design choices, open
// for the owner (16 item 46). Two parts:
// - The binding, in the Worker, after the HMAC check and before the DO: a cheap pre-filter. It counts per machine,
//   so it alone lets far more than 60 a minute through. A binding error lets the request through.
// - The strict count, in ArtifactDO memory (RollingLimit): the DO answers rate_limited past 60 calls in any 60 s.
// The limit is a cost guard, not access control.

import type { ArtifactId } from "@kartka/proto/ids";
import type { PathClaims } from "../tokens.ts";

/** Requests per period for one link. It must equal `simple.limit` of LINK_RATE in wrangler.template.jsonc. */
export const LINK_RATE_LIMIT = 60;
/** Seconds. It must equal `simple.period` of LINK_RATE in wrangler.template.jsonc. */
export const LINK_RATE_PERIOD_S = 60;
/** The `Retry-After` of a 429. */
export const RETRY_AFTER_S = 60;

/** `<id>:l:<linkId>` or `<id>:m:<mid>`. An owner token counts per member, not per token. */
export function rateKey(id: ArtifactId, claims: PathClaims): string {
  return claims.kind === "link" ? `${id}:l:${claims.linkId}` : `${id}:m:${claims.mid}`;
}

/** One slot of env.LINK_RATE. True: allowed. A binding error allows. */
export async function takeSlot(env: Env, id: ArtifactId, claims: PathClaims): Promise<boolean> {
  try {
    const { success } = await env.LINK_RATE.limit({ key: rateKey(id, claims) });
    return success !== false;
  } catch {
    return true;
  }
}

/** Keys in a RollingLimit before it drops the idle ones. */
const KEYS_SWEEP = 1024;

/**
 * The strict count of ArtifactDO (9.10 step 10): at most LINK_RATE_LIMIT calls per key in any LINK_RATE_PERIOD_S
 * seconds, a rolling window. A refused call is not counted. Memory only: it starts over when the DO leaves memory.
 * At most LINK_RATE_LIMIT times per key; keys idle for a whole period go when the map holds KEYS_SWEEP keys.
 */
export class RollingLimit {
  private readonly hits = new Map<string, number[]>();

  /** True: allowed, and counted at `now` (ms). */
  take(key: string, now: number): boolean {
    const from = now - LINK_RATE_PERIOD_S * 1000;
    let times = this.hits.get(key);
    if (times === undefined) {
      if (this.hits.size >= KEYS_SWEEP) for (const [k, t] of this.hits) if ((t.at(-1) ?? from) <= from) this.hits.delete(k);
      times = [];
      this.hits.set(key, times);
    }
    let gone = 0;
    while (gone < times.length && (times[gone] as number) <= from) gone++;
    if (gone > 0) times.splice(0, gone);
    if (times.length >= LINK_RATE_LIMIT) return false;
    times.push(now);
    return true;
  }
}
