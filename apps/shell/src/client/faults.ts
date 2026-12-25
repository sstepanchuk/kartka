// The browser's fault tables (U3, CODEMAP 1): each end or refusal that reaches the browser, keyed by its wire union,
// to what each surface does with it. A `Record` over the union, so a new wire code fails the typecheck until every
// table has a row (test/dom/client-faults.test.ts). The server's Fault model (core contracts/fault.ts) projects onto
// these unions; its `why` texts stay on the server. No words here: each surface words its keys.

import type { ErrorCode } from "@kartka/proto/data";
import type { ByeReason } from "@kartka/proto/ws";

/** An end for good of a card: a `bye` reason, close 4000 without one, or a token that cannot be one. */
export type CardEnd = ByeReason | "closed" | "invalid";

/** Every end, once: the one set that the deck, #status and the share trigger read (via card-state.ts isEnd). */
export const CARD_ENDS = ["revoked", "expired", "deleted", "closed", "invalid"] as const satisfies readonly CardEnd[];

/**
 * The bridge's error for every call that waits at an end, and every call after it (app.ts TERMINAL_CODE). A page
 * learns only revoked or expired: a link holder is told no reason (decision 119).
 */
export const END_CODE: { readonly [E in CardEnd]: ErrorCode } = {
  revoked: "revoked",
  expired: "expired",
  deleted: "revoked",
  closed: "revoked",
  invalid: "revoked",
};

/** A final refusal of `viewer_open` (mcp tool errors; viewer/session.ts FINAL_CODES): no more tries. */
export type ViewerFinal = "not_found" | "revoked" | "expired" | "trashed" | "forbidden" | "invalid";

/** The keys of the chat viewer's lines (shell/strings.ts LINES) that a fault table names. */
type ViewerLine = "revoked" | "expired" | "deleted" | "closed" | "invalid" | "notFound" | "forbidden" | "cannotOpen";

/**
 * The `viewer_open` refusals that end the chat card (the answer will not change by asking again), and the viewer's
 * line for each (viewer/app.ts). Any other code, and an answer that is not a session for the card ("unreadable"), is
 * "Cannot open this artifact.".
 */
export const FINAL_LINE: { readonly [C in ViewerFinal]: ViewerLine } = {
  not_found: "notFound",
  revoked: "revoked",
  expired: "expired",
  trashed: "deleted",
  forbidden: "forbidden",
  invalid: "cannotOpen",
};

/** The final line of a `viewer_open` code: FINAL_LINE, else "cannotOpen". */
export function finalLineKey(code: string): ViewerLine {
  return Object.hasOwn(FINAL_LINE, code) ? FINAL_LINE[code as ViewerFinal] : "cannotOpen";
}

// The chat viewer's line for a card's end (viewer/app.ts #onStatus) is LINES[end]: shell/strings.ts LINES has a key
// per CardEnd, which the test checks, so no table is needed.

/** A refusal of the links client (share/links.ts LinksError: the status and body of the owner route). */
export type LinksFault = "session" | "offline" | "rate" | "cap" | "invalid" | "unavailable";

/**
 * What the share panel shows for it (share/view/state.ts NoticeKind): a field's refusal is the form's, else
 * unavailable.
 */
export type PanelNotice = "session" | "offline" | "rate" | "cap" | "unavailable";

/**
 * The panel's notice of a refusal (share/view/state.ts: `r.error === "invalid" ? "unavailable" : r.error`): a field's
 * refusal is the form's own, else unavailable. A function, not a table: the spike measured a table at +30 B gzip in
 * share.js, this at +3. Its return type keeps it exhaustive: a new LinksFault that is no PanelNotice fails the
 * typecheck.
 */
export function linksNotice(f: LinksFault): PanelNotice {
  return f === "invalid" ? "unavailable" : f;
}
