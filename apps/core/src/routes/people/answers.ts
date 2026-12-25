// U3's people table (ARCHITECTURE 8, 9.4, 9.10 step 10; decision 119): the answer of each Outcome on the routes
// that people reach, per answer kind, one table per route of table.ts. The routes build no refusal by hand:
// servePeople (serve.ts) answers from their table. Also the socket refusal, which a socket's table names (`bye`).

import type { Err, Fault, PublishFault } from "../../contracts/fault.ts";
import { QUOTAS, RETRY_AFTER_S } from "../../contracts/quotas.ts";
import type { EdgeDeps } from "../../deps.ts";
import { quietRows } from "../../domain/policy.ts";
import { json, text } from "../../edge/answer.ts";
import { type HeaderSet, withProfile } from "../../edge/headers.ts";
import { BYE_CLOSE_REASON, WS_CLOSE, WS_SUBPROTOCOL, type ByeReason, type ServerMessage } from "@kartka/proto/ws";

/**
 * What the pipeline (serve.ts) and a route's call decide themselves, beside the Faults of the DOs and the edge:
 * - `upgrade`: a socket request without `Upgrade: websocket` (it comes before the method);
 * - `method`: a method the route does not take;
 * - `bad_id`: a malformed card id (it comes before the query and the token);
 * - `no_token`: no token where the route reads one (a socket's subprotocol);
 * - `query`: the route's query parser said no (a DO's own `invalid` stays the Fault);
 * - `bad_session`: a token that fails and could stand in no address (a view session, a content token, no shape);
 * - `stale_token`: an owner token, or a follow's owner root of another card, whose MAC holds and whose exp passed;
 * - `length`: a body sent without its Content-Length (/api).
 * A `bad_token` is an address-shaped token (link, owner, follow) that fails its grammar, its kind or its MAC.
 */
type PeopleOutcome = "upgrade" | "method" | "bad_id" | "no_token" | "query" | "bad_session" | "stale_token" | "length";

/** Everything a people route answers: a Fault (but the publish pipeline's own, which no route meets), or a step of the pipeline. */
export type Outcome = Exclude<Fault, PublishFault> | PeopleOutcome;

/** A refusal of a route's call: its Outcome, and the reason a JSON answer shows beside it (the media cleaner's words). */
export type Refused = Err<Outcome> & { readonly reason?: string };

/** The kind of a route's own answer: JSON, a text body, the shell page, or the DO's socket (101). */
export type AnswerKind = "json" | "text" | "page" | "upgrade";

/**
 * A JSON refusal: its status and the one code it shows. A 429 says when to try again, the link budgets' window
 * (RETRY_AFTER_S, contracts/quotas.ts), unless `retryAfter` names other seconds, or null for none (a daily ceiling,
 * which only the next UTC day ends).
 */
type JsonRefusal = {
  readonly as: "json";
  readonly status: number;
  readonly error: Fault;
  readonly retryAfter?: number | null;
};
/** A short `text/plain` refusal (a 429 as JSON's); `allow` sets the `Allow` header (a 405 of the text view). */
type TextRefusal = { readonly as: "text"; readonly status: number; readonly text: string; readonly allow?: string };
/** The shell page as it is, 200 (deps.shellPage): with the visitor's If-None-Match when `conditional`. */
type PageRefusal = { readonly as: "page"; readonly conditional: boolean };
/** A socket that ends at once with `bye` (refusedSocket), as a dead link's does (decision 119). */
type ByeRefusal = { readonly as: "bye"; readonly reason: ByeReason };

/** The refusals each answer kind may give: a JSON route's 405 is text, a text view's bad token the shell page. */
type Refusals = {
  readonly json: JsonRefusal | TextRefusal;
  readonly text: TextRefusal | PageRefusal;
  readonly page: PageRefusal;
  readonly upgrade: ByeRefusal | TextRefusal;
};

/** A route's answer for every Outcome: a new Fault or step fails the typecheck until each table has its row. */
export type Answers<K extends AnswerKind = AnswerKind> = { readonly [O in Outcome]: Refusals[K] };

const NOT_FOUND: JsonRefusal = { as: "json", status: 404, error: "not_found" };
const LIMITED: JsonRefusal = { as: "json", status: 429, error: "rate_limited" };

/**
 * The read routes (data.json). A person's link or a follow learns no reason (decision 119, its access rows
 * domain/policy.ts quietRows): a bad id or token and every refusal are the one 404 `{"error": "not_found"}`; only a bad query (400), a spent budget (429 with Retry-After, from
 * the binding or the DO's strict count alike) and a DO that threw (502) tell more. A method it does not take is the
 * plain 405. Outcomes that a read never meets answer as a refusal too.
 */
export const READ_ANSWERS: Answers<"json"> = {
  ...quietRows(NOT_FOUND),
  forbidden: NOT_FOUND,
  invalid: { as: "json", status: 400, error: "invalid" },
  too_large: NOT_FOUND,
  rate_limited: LIMITED,
  conflict: NOT_FOUND,
  exists: NOT_FOUND,
  unsupported_media: NOT_FOUND,
  bad_token: NOT_FOUND,
  slot: LIMITED,
  unavailable: { as: "json", status: 502, error: "unavailable" },
  upgrade: NOT_FOUND,
  method: { as: "text", status: 405, text: "Method not allowed" },
  bad_id: NOT_FOUND,
  no_token: NOT_FOUND,
  query: { as: "json", status: 400, error: "invalid" },
  bad_session: NOT_FOUND,
  stale_token: NOT_FOUND,
  length: NOT_FOUND,
  busy: NOT_FOUND,
};

/** The text view's words (index.md, the share URL's view): one short `text/plain` sentence for each answer. */
const TEXT_NOT_FOUND: TextRefusal = { as: "text", status: 404, text: "Not found." };
const TEXT_LIMITED: TextRefusal = {
  as: "text",
  status: 429,
  text: "Too many requests for this link. Try again in a minute.",
};

/**
 * `index.md` (9.10): as the reads, every refusal of a link or a follow is the one 404 "Not found." (decision 119
 * quietRows, 4.11 item 7); only a bad query or input (400), a spent budget (429) and a DO that threw (502) tell more. Its 405 names
 * what it takes.
 */
export const TEXT_ANSWERS: Answers<"text"> = {
  ...quietRows(TEXT_NOT_FOUND),
  forbidden: TEXT_NOT_FOUND,
  invalid: { as: "text", status: 400, text: "Bad request." },
  too_large: TEXT_NOT_FOUND,
  rate_limited: TEXT_LIMITED,
  conflict: TEXT_NOT_FOUND,
  exists: TEXT_NOT_FOUND,
  unsupported_media: TEXT_NOT_FOUND,
  bad_token: TEXT_NOT_FOUND,
  slot: TEXT_LIMITED,
  unavailable: { as: "text", status: 502, text: "The server did not answer. Try again." },
  upgrade: TEXT_NOT_FOUND,
  method: { as: "text", status: 405, text: "Method not allowed.", allow: "GET, HEAD" },
  bad_id: TEXT_NOT_FOUND,
  no_token: TEXT_NOT_FOUND,
  query: { as: "text", status: 400, text: "Bad query. index.md takes part=page, part=data or after=<document path>." },
  bad_session: TEXT_NOT_FOUND,
  stale_token: TEXT_NOT_FOUND,
  length: TEXT_NOT_FOUND,
  busy: TEXT_NOT_FOUND,
};

/** The share URL's shell for a browser: its If-None-Match goes to ASSETS. */
const SHELL: PageRefusal = { as: "page", conditional: true };

/**
 * The share URL's text view (9.10 steps 3 to 5): index.md's answers, but a bad id or token gets the shell, as a
 * browser does (step 8 checks no MAC, so a forged token learns nothing more here). Its 405 comes before the
 * negotiation (text-view.ts serveShareUrl).
 */
export const SHARE_ANSWERS: Answers<"text"> = {
  ...TEXT_ANSWERS,
  bad_id: SHELL,
  no_token: SHELL,
  bad_token: SHELL,
  bad_session: SHELL,
  stale_token: SHELL,
};

/** Every answer of the preview title but its own: the plain shell, 200 (a bot needs `text/html`, a messenger may keep an error). */
const PLAIN_SHELL: PageRefusal = { as: "page", conditional: false };

/** The preview title (9.10 step 9): a bad token, a full budget, a refusal and a DO that threw are all the plain shell. */
export const TITLE_ANSWERS: Answers<"page"> = {
  not_found: PLAIN_SHELL,
  revoked: PLAIN_SHELL,
  expired: PLAIN_SHELL,
  trashed: PLAIN_SHELL,
  forbidden: PLAIN_SHELL,
  invalid: PLAIN_SHELL,
  too_large: PLAIN_SHELL,
  rate_limited: PLAIN_SHELL,
  conflict: PLAIN_SHELL,
  exists: PLAIN_SHELL,
  unsupported_media: PLAIN_SHELL,
  bad_token: PLAIN_SHELL,
  slot: PLAIN_SHELL,
  unavailable: PLAIN_SHELL,
  upgrade: PLAIN_SHELL,
  method: PLAIN_SHELL,
  bad_id: PLAIN_SHELL,
  no_token: PLAIN_SHELL,
  query: PLAIN_SHELL,
  bad_session: PLAIN_SHELL,
  stale_token: PLAIN_SHELL,
  length: PLAIN_SHELL,
  busy: PLAIN_SHELL,
};

/** A socket that ends like a dead link's: the shell shows "This link doesn't work" and does not reconnect. */
const REVOKED: ByeRefusal = { as: "bye", reason: "revoked" };
const WS_LIMITED: TextRefusal = { as: "text", status: 429, text: "Too many requests" };

/**
 * `/ws` (5.4; decision 119): an address-shaped token that fails its check, and every refusal by A for a follow, end
 * at once as a dead link does, `bye revoked` and 4000, so they cannot be told apart (U1's disclose: a person's link and
 * a follow are quiet; quietRows). Only an owner token, or a follow's owner root, whose MAC holds and whose exp passed
 * hears `expired` ("Session ended": serve.ts asks disclose); a view session or a token of no address shape keeps 401, which the chat viewer reads
 * as "ask for a new session" (9.7 step 9). The steps before the token are plain text; the DO answers the rest itself.
 */
export const WS_ANSWERS: Answers<"upgrade"> = {
  ...quietRows(REVOKED),
  forbidden: REVOKED,
  invalid: REVOKED,
  too_large: REVOKED,
  rate_limited: WS_LIMITED,
  conflict: REVOKED,
  exists: REVOKED,
  unsupported_media: REVOKED,
  bad_token: REVOKED,
  slot: WS_LIMITED,
  unavailable: { as: "text", status: 502, text: "Unavailable" },
  upgrade: { as: "text", status: 426, text: "WebSocket upgrade required" },
  method: { as: "text", status: 405, text: "Method not allowed" },
  bad_id: { as: "text", status: 404, text: "Not found" },
  no_token: { as: "text", status: 400, text: "Bad subprotocol" },
  query: REVOKED,
  bad_session: { as: "text", status: 401, text: "Unauthorized" },
  stale_token: { as: "bye", reason: "expired" },
  length: REVOKED,
  busy: REVOKED,
};

const UNAUTHORIZED: TextRefusal = { as: "text", status: 401, text: "Unauthorized" };
const GONE = (error: "revoked" | "expired" | "trashed"): JsonRefusal => ({ as: "json", status: 410, error });

/**
 * `POST /api/<id>/files` (9.5): a person's upload tells why, as a member's tool would (the DO decides it: access,
 * level, the daily ceilings, the file's checks). Any token that fails is 401 before any DO; a follow refused by A is
 * 404. The size checks before the DO are 411, 400 and 413; the media cleaner's refusal is 415 with its reason; the
 * hold budget's 503 says when to try again.
 */
export const API_ANSWERS: Answers<"json"> = {
  not_found: NOT_FOUND,
  revoked: GONE("revoked"),
  expired: GONE("expired"),
  trashed: GONE("trashed"),
  forbidden: { as: "json", status: 403, error: "forbidden" },
  invalid: { as: "json", status: 400, error: "invalid" },
  too_large: { as: "json", status: 413, error: "too_large" },
  rate_limited: { ...LIMITED, retryAfter: null },
  conflict: NOT_FOUND,
  exists: NOT_FOUND,
  unsupported_media: { as: "json", status: 415, error: "invalid" },
  bad_token: UNAUTHORIZED,
  slot: LIMITED,
  unavailable: { as: "json", status: 502, error: "unavailable" },
  upgrade: NOT_FOUND,
  method: { as: "text", status: 405, text: "Method not allowed" },
  bad_id: { as: "text", status: 404, text: "Not found" },
  no_token: UNAUTHORIZED,
  query: NOT_FOUND,
  bad_session: UNAUTHORIZED,
  stale_token: UNAUTHORIZED,
  length: { as: "json", status: 411, error: "invalid" },
  busy: { as: "json", status: 503, error: "unavailable", retryAfter: QUOTAS.hold.retryAfterS },
};

/**
 * The answer of `o` from `answers`: a JSON or text one with `profile` (the route's), its Retry-After and its Allow, and
 * no body when `head` (a HEAD on a route that takes one); a JSON one shows `reason` beside its code. Total: a code
 * that no row names (a DO of another release, CODEMAP rule 11) answers as `not_found`, as a refusal always did.
 */
export async function refusal<K extends AnswerKind>(
  answers: Answers<K>,
  o: Outcome,
  request: Request,
  deps: Pick<EdgeDeps, "shellPage">,
  profile: HeaderSet | null,
  head: boolean,
  reason?: string,
): Promise<Response> {
  const a: Refusals[AnswerKind] = Object.hasOwn(answers, o) ? answers[o] : answers.not_found;
  switch (a.as) {
    case "page":
      return deps.shellPage(request, a.conditional ? request.headers.get("If-None-Match") : null);
    case "bye":
      return refusedSocket(a.reason);
    case "json":
    case "text": {
      const plain =
        a.as === "json"
          ? json(a.status, reason === undefined ? { error: a.error } : { error: a.error, reason }, head)
          : text(a.status, a.text, head);
      const res = profile === null ? plain : withProfile(plain, profile);
      const retry =
        a.as === "json" && a.retryAfter !== undefined ? a.retryAfter : a.status === 429 ? RETRY_AFTER_S : null;
      if (retry !== null) res.headers.set("Retry-After", String(retry));
      if (a.as === "text" && a.allow !== undefined) res.headers.set("Allow", a.allow);
      return res;
    }
  }
}

/**
 * `/ws` refused by A (4.11 item 7), or a path-shaped token that fails its check (decision 119, WS_ANSWERS): the
 * Worker accepts a socket pair itself and answers exactly as B's DO answers a refused follow or a person's dead link,
 * `bye revoked` and close 4000 with the same reason, so the shell ends at once ("This link doesn't work") and does not
 * reconnect, and the refusals cannot be told apart. `expired` only for an owner token whose MAC holds and whose exp
 * passed ("Session ended").
 */
function refusedSocket(reason: ByeReason = "revoked"): Response {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  const bye: ServerMessage = { t: "bye", reason };
  server.send(JSON.stringify(bye));
  server.close(WS_CLOSE.bye, BYE_CLOSE_REASON);
  return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": WS_SUBPROTOCOL } });
}
