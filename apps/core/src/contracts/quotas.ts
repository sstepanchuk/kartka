// The quota table (U4; ARCHITECTURE 5.4, 9.3, 9.10 step 10, 16): every limit that counts calls or bytes over time or
// at once, with who enforces it and what a call past it gets. The enforcers stay where they are and read their row;
// a number that the page side also states lives in proto (data.ts, ws.ts, pacing.ts), and its row names it.
// scripts/configure.ts writes wrangler's LINK_RATE ratelimit from LINK_RATE_LIMIT and LINK_RATE_PERIOD_S, so this
// module loads under plain Node: its only value imports are proto's.

import { FILE_MAX_BYTES, OPS_PER_SECOND_MAX, ROWS_PER_DAY_MAX, SUBS_PER_SECOND_MAX } from "@kartka/proto/data";
import { UPLOAD_BYTES_PER_DAY_MAX, UPLOAD_FILES_PER_DAY_MAX, WRITES_PER_SECOND_MAX } from "@kartka/proto/data";
import { RATE_WINDOW_MS } from "@kartka/proto/pacing";
import { CT_REQ_INTERVAL_MS } from "@kartka/proto/ws";
import type { Fault } from "./fault.ts";
import { UPLOAD_KEEP_MS } from "./space-rpc.ts";

/**
 * Calls per period for one budget of one link or member (Q104, decisions 114 and 120): the LINK_RATE binding's
 * `simple.limit` (configure writes it) and the DO's strict count.
 */
export const LINK_RATE_LIMIT = 60;
/** Seconds: the binding's `simple.period` (10 or 60, wrangler's rule) and the strict count's window. */
export const LINK_RATE_PERIOD_S = 60;
/** The `Retry-After` of a 429. */
export const RETRY_AFTER_S = 60;

/** Uploads one person may declare in UPLOAD_KEEP_MS (rows of the Space DO's `uploads` table). */
export const UPLOADS_PER_SPACE_MAX = 500;
/** Declared bytes one person may have in UPLOAD_KEEP_MS. */
export const UPLOAD_BYTES_PER_SPACE_MAX = 2 * 1024 ** 3;

/**
 * The bytes the large-body routes hold at once in one isolate (edge/hold.ts): two whole uploads' worth, one largest
 * file and its cleaned copy, plus room for small ones beside it.
 */
export const HOLD_MAX_BYTES = 2 * FILE_MAX_BYTES + 8 * 1024 * 1024;

/**
 * Largest MCP result, in UTF-8 bytes of its text (Q107, ARCHITECTURE 7.1): about 10k tokens of JSON at 2.4 bytes per
 * token. Claude Code warns past 10k tokens and moves a result past 25k tokens or 50,000 characters out of the
 * conversation.
 */
export const MCP_RESULT_MAX_BYTES = 24 * 1024;
/** Largest MCP error: Claude Code keeps only both ends of error text over about 11,000 characters. */
export const MCP_ERROR_MAX_BYTES = 10_000;

/**
 * The budgets of one link or member (decisions 114 and 120), each LINK_RATE_LIMIT calls per LINK_RATE_PERIOD_S:
 * - `read`: its own data.json and text views (HEAD and `part=page` too);
 * - `follow`: every follow through it (4.11): data.json, the text view, `/ws` and the preview title of a follow URL;
 * - `preview`: the GET of its own preview title (9.10 step 9);
 * - `links`: a member's share panel calls, `/open/<id>` with `Kartka-Request: links` or `opens` (9.14, item B26). The
 *   binding alone counts it, keyed by the member's `mid`; the DO has no strict count for it. A link never takes it.
 * Their keys: domain/caller.ts budgetKey and rateKey.
 */
export type RateBudget = "read" | "follow" | "preview" | "links";

/** Who counts a quota. */
type Enforcer =
  /** The LINK_RATE binding, in the Worker, after the HMAC and before the DO: per machine, so a pre-filter only. */
  | "binding"
  /** Artifact DO memory: exact while the DO lives; a DO does not hibernate mid-burst. */
  | "do_memory"
  /** Artifact DO storage (the `counters` and `files` rows): survives eviction. */
  | "do_storage"
  /** Space DO storage (the `uploads` rows). */
  | "space_storage"
  /** One isolate's memory (edge/hold.ts). */
  | "isolate"
  /** The MCP answer, which is cut into pages, not refused. */
  | "mcp";

type Quota = {
  /** What one count is kept for: its key shape (domain/caller.ts budgetKey), or the thing counted. */
  readonly key: string;
  /** The window: ms, `utc_day` (until 00:00 UTC), or null (a bound at any one moment). */
  readonly window: number | "utc_day" | null;
  readonly max: number;
  readonly enforcers: readonly Enforcer[];
  /** What a call past it gets; null: the answer is cut (MCP), or the request is ignored (`socket_ct`). */
  readonly refusal: Fault | null;
  /** Seconds, sent as `Retry-After` with the refusal. */
  readonly retryAfterS?: number;
};

const linkBudget = (key: string, enforcers: readonly Enforcer[]): Quota & { readonly window: number } => ({
  key,
  window: LINK_RATE_PERIOD_S * 1000,
  max: LINK_RATE_LIMIT,
  enforcers,
  refusal: "rate_limited",
  retryAfterS: RETRY_AFTER_S,
});

/**
 * Every quota, the one home of its numbers (CODEMAP rule 7): each enforcer reads its row, or the named constant here
 * that the row holds. `link_*`: the four budgets (RateBudget); `socket_*`: per socket, all three counted in one window
 * of RATE_WINDOW_MS, and one content token per CT_REQ_INTERVAL_MS (the Artifact DO); `page_rows` and `upload_*`: a
 * card's daily ceilings (the Artifact DO); `space_*`: a person's declared uploads in UPLOAD_KEEP_MS (the Space DO);
 * `hold`: the bytes one isolate holds at once (edge/hold.ts); `mcp_*`: one answer's bytes (mcp/). The numbers the page
 * side also states are proto's (data.ts, pacing.ts, ws.ts): the client pacers keep their own copy there (SOCKET_RATE),
 * which test/contracts/quotas.test.ts checks against these rows.
 */
export const QUOTAS = {
  link_read: linkBudget("l:<link> m:<mid>", ["binding", "do_memory"]),
  link_follow: linkBudget("f:l:<link> f:m:<mid> of card A", ["binding", "do_memory"]),
  link_preview: linkBudget("p:l:<link> p:m:<mid>", ["binding", "do_memory"]),
  link_links: linkBudget("k:m:<mid>", ["binding"]),
  socket_writes: {
    key: "socket",
    window: RATE_WINDOW_MS,
    max: WRITES_PER_SECOND_MAX,
    enforcers: ["do_memory"],
    refusal: "rate_limited",
  },
  socket_ops: {
    key: "socket",
    window: RATE_WINDOW_MS,
    max: OPS_PER_SECOND_MAX,
    enforcers: ["do_memory"],
    refusal: "rate_limited",
  },
  socket_subs: {
    key: "socket",
    window: RATE_WINDOW_MS,
    max: SUBS_PER_SECOND_MAX,
    enforcers: ["do_memory"],
    refusal: "rate_limited",
  },
  socket_ct: { key: "socket", window: CT_REQ_INTERVAL_MS, max: 1, enforcers: ["do_memory"], refusal: null },
  page_rows: {
    key: "card",
    window: "utc_day",
    max: ROWS_PER_DAY_MAX,
    enforcers: ["do_storage"],
    refusal: "rate_limited",
  },
  upload_files: {
    key: "card",
    window: "utc_day",
    max: UPLOAD_FILES_PER_DAY_MAX,
    enforcers: ["do_storage"],
    refusal: "rate_limited",
  },
  upload_bytes: {
    key: "card",
    window: "utc_day",
    max: UPLOAD_BYTES_PER_DAY_MAX,
    enforcers: ["do_storage"],
    refusal: "rate_limited",
  },
  space_uploads: {
    key: "person",
    window: UPLOAD_KEEP_MS,
    max: UPLOADS_PER_SPACE_MAX,
    enforcers: ["space_storage"],
    refusal: "rate_limited",
  },
  space_upload_bytes: {
    key: "person",
    window: UPLOAD_KEEP_MS,
    max: UPLOAD_BYTES_PER_SPACE_MAX,
    enforcers: ["space_storage"],
    refusal: "rate_limited",
  },
  // A hold lasts seconds, not the minute of a rate limit.
  hold: { key: "isolate", window: null, max: HOLD_MAX_BYTES, enforcers: ["isolate"], refusal: "busy", retryAfterS: 5 },
  mcp_result: { key: "answer", window: null, max: MCP_RESULT_MAX_BYTES, enforcers: ["mcp"], refusal: null },
  mcp_error: { key: "answer", window: null, max: MCP_ERROR_MAX_BYTES, enforcers: ["mcp"], refusal: null },
} as const satisfies Record<string, Quota>;
