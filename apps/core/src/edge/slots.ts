// The rate limit per link (ARCHITECTURE 9.10 step 10). Q104 sets 60 a minute per link for data.json and the text
// view together. Decision 114 gives each link or member three budgets of that size: its own reads, the follows
// through it (4.11), and the GET of its preview title. Decision 120 adds a fourth for members only: the share panel's
// link request (9.14), counted in the binding only. Owner tokens count per member (decision 114). Two parts:
// - The binding, in the Worker, after the HMAC check and before the DO: a cheap pre-filter. It counts per machine,
//   so it alone lets far more than 60 a minute through. A binding error lets the request through.
// - The strict count, in ArtifactDO memory (lib/rolling.ts RollingLimit): the DO answers rate_limited past 60 calls
//   in any 60 s.
// The limit is a cost guard, not access control. The numbers: contracts/quotas.ts (U4); the keys: domain/caller.ts.

import type { ArtifactId } from "@kartka/proto/ids";
import type { RateBudget } from "../contracts/quotas.ts";
import { type Grant, rateKey } from "../domain/caller.ts";

/**
 * One slot of `grant`'s `budget` on card `id` in the LINK_RATE binding `limit` (CoreDeps.slot). True: allowed. A
 * binding error allows.
 */
export async function takeSlot(limit: RateLimit, id: ArtifactId, grant: Grant, budget: RateBudget): Promise<boolean> {
  try {
    const { success } = await limit.limit({ key: rateKey(id, grant, budget) });
    return success !== false;
  } catch {
    return true;
  }
}
