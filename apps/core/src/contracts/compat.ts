// The one-release compat fields of the Worker-DO contracts (CODEMAP rule 11; decision 124 Q11: during a deploy an
// old Worker meets a new DO and a new Worker an old DO). R1 is the refactor release (decision 124 Q14). Each field
// goes in the first release after R1, once R1 is live and no Worker or DO of an older release runs:
// - ExtendRefused `reason`, with `why` optional (`contracts/fault.ts`; extendLink in `contracts/artifact-rpc.ts`).
//   The DO sends both (`do/artifact/share-links.ts`), since an old Worker reads only `reason`; the Worker shows the
//   words of `why`, or the `reason` of an old DO (`routes/owner/links-api.ts`). Then `reason` goes, `why` is
//   required, and the two texts below move to edge/share-links.ts, beside the other words of the share links.
// - listFiles with no page (`contracts/artifact-rpc.ts`, `do/artifact/files.ts`): a Worker of a release before R1
//   calls it so and gets every row. Then `page` is required. The other way, an old DO ignores `page` and answers
//   every row, so the files tool also cuts after the cursor (`mcp/tools/data.ts`); with every DO on R1 that cut
//   drops nothing, and its note of an old DO goes.
// - uploadsUse `now` (`contracts/space-rpc.ts`): R1 removed it. An old Worker still sends it, which the DO ignores
//   (an extra argument), and an old DO never read it. Nothing is left in the code; only the contract's note goes.
// do/ may not import edge/ (CODEMAP rule 5), so the words a DO sends live here, once. A module of core whose comments
// word such a field (an older release, an old Worker or DO, one release, R1) is named above
// (scripts/test/source-rules.test.ts).

import type { ExtendWhy } from "./fault.ts";

/**
 * ExtendRefused.reason, the words of each `why` (decision 122), which an old Worker shows as it is. Added in R1 with
 * `why`; removed in the first release after R1, once R1 is live (no Worker of an older release reads it).
 */
export const FROM_REASON = '"now" with a number of seconds, for a link with no end only';
export const EXTEND_FAR_REASON = "the new end must be at most 366 days from now";
export const EXTEND_REASON_OF: { readonly [W in ExtendWhy]: string } = {
  from_now_only: FROM_REASON,
  extend_far: EXTEND_FAR_REASON,
};
