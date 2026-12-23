// The share URL and `index.md` (ARCHITECTURE 8, 9.10 steps 2, 3, 8 and 9, 10.1). The share URL `/<id>/<token>/`
// negotiates (detect.ts): the shell with the agents line, the shell with the title for a preview bot, or the text
// view. `/<id>/<token>/index.md` always gives the text view.
//
// One text view costs one rate-limit slot, one DO request, and on a cold cache one R2 read. The order is fixed: id,
// HMAC, slot, DO. So a bad token takes no slot, and a request the binding refuses reaches no DO. The DO's strict
// count answers rate_limited, which maps to the same 429 (9.10 step 10). Never log a token or a URL.
//
// A follow token `<A>~<root>` (4.11) takes its own branch on each route: the MAC for A, a slot of A's link, A's
// vouch, then this card's DO with the follow claims: two DO requests. A bad follow token answers as a bad token;
// every refusal by A or by this card is 404 "Not found.", never 410, so a follow tells nothing about this card.

import type { DocPath } from "@kartka/proto/data";
import { isDocPath } from "@kartka/proto/guards";
import { isArtifactId, type ArtifactId } from "@kartka/proto/ids";
import { artifactStub, HTTP_STATUS, LINKS_SHOWN_MAX, type AgentViewOptions, type FollowClaims } from "../contracts.ts";
import { shellUrl } from "../hosts.ts";
import { followUrl } from "../links.ts";
import { countryOf } from "../shell/http.ts";
import { followAccess, followRoot, isFollowToken, vouchFollow } from "../shell/follow.ts";
import { serveShellIndex, serveShellPage } from "../shell/page.ts";
import { FOLLOW_SEP, isPathTokenShape, tokenShape, verifyFollowToken, verifyPathToken, type PathClaims } from "../tokens.ts";
import { AGENT_VARY, negotiate, prefersMarkdown } from "./detect.ts";
import { loadExtract, type Extract } from "./extract.ts";
import { assetIfNoneMatch, rewriteShell } from "./hint.ts";
import { RETRY_AFTER_S, takeSlot } from "./limit.ts";
import { newNonce, renderView, type ViewLinks, type ViewPart, type ViewUrls } from "./render.ts";

/** The text-view profile of ARCHITECTURE 10.1, without Content-Type and Vary. */
export const TEXT_VIEW_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "X-Content-Type-Options": "nosniff",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "none",
};

const MARKDOWN = "text/markdown; charset=utf-8";
const PLAIN = "text/plain; charset=utf-8";
/** `index.md` always gives the view; only its content type follows `Accept`. */
export const INDEX_MD_VARY = "Accept";

/** The short body of each error. An error is always `text/plain`. */
const ERROR_TEXT: Readonly<Record<string, string>> = {
  query: "Bad query. index.md takes part=page, part=data or after=<document path>.",
  invalid: "Bad request.",
  not_found: "Not found.",
  revoked: "This link was revoked.",
  expired: "This link has expired.",
  trashed: "This page was deleted.",
  forbidden: "This link may not read this page.",
  rate_limited: "Too many requests for this link. Try again in a minute.",
  unavailable: "The server did not answer. Try again.",
  method: "Method not allowed.",
  internal: "Internal error.",
};

/** `text/markdown; charset=utf-8` when prefersMarkdown(Accept), else `text/plain; charset=utf-8`. */
export function textViewType(headers: Headers): string {
  return prefersMarkdown(headers.get("Accept")) ? MARKDOWN : PLAIN;
}

/** A text answer with the whole profile. HEAD gets the same headers and no body. */
function textAnswer(request: Request, status: number, body: string, type: string, vary: string): Response {
  const headers = new Headers(TEXT_VIEW_HEADERS);
  headers.set("Content-Type", type);
  headers.set("Vary", vary);
  return new Response(request.method === "HEAD" ? null : body, { status, headers });
}

/** An error of a text route: a short `text/plain` sentence with the profile. */
function textError(request: Request, status: number, key: keyof typeof ERROR_TEXT, vary: string): Response {
  const res = textAnswer(request, status, ERROR_TEXT[key] ?? "Error.", PLAIN, vary);
  if (status === HTTP_STATUS.rate_limited) res.headers.set("Retry-After", String(RETRY_AFTER_S));
  if (status === 405) res.headers.set("Allow", "GET, HEAD");
  return res;
}

/** Absolute URLs from the configured shell origin and the validated segments only (10.2 rule 13). */
function viewUrls(id: ArtifactId, token: string): ViewUrls {
  const share = shellUrl(id, token);
  return { share, view: `${share}index.md`, dataJson: `${share}data.json` };
}

/**
 * The links section of a view (9.10 step 11): each edge's URL goes through the root that the viewer holds, a link or
 * owner token `token` of card `id` (`/<B>/<id>~<token>/`, or `id`'s own URL when the edge is `id`). A direct view
 * passes its own card and token; a view through card A passes A and A's token (the star of 4.11 item 13), so a link
 * to A reaches at most A and A's edges.
 */
function viewLinks(edges: readonly ArtifactId[] | undefined, id: ArtifactId, token: string): ViewLinks | null {
  if (edges === undefined || edges.length === 0) return null;
  const shown = edges.slice(0, LINKS_SHOWN_MAX);
  return { lines: shown.map((b) => ({ id: b, url: followUrl(b, id, token) })), more: edges.length - shown.length };
}

/** The root that a view's link URLs go through: this card's own token, or card A's for a follow. */
type ViewRoot = { id: ArtifactId; token: string; follow: boolean };

export type IndexMdQuery = { part: ViewPart; after?: DocPath };

/** `part` (page|data) and `after` at most once each; `after` a document path and not with part=page. Null: 400. */
export function parseIndexMdQuery(params: URLSearchParams): IndexMdQuery | null {
  const parts = params.getAll("part");
  const afters = params.getAll("after");
  if (parts.length > 1 || afters.length > 1) return null;
  const part = parts[0];
  const after = afters[0];
  if (part !== undefined && part !== "page" && part !== "data") return null;
  if (after === undefined) return { part: part ?? "first" };
  if (part === "page" || !isDocPath(after)) return null;
  return { part: "data", after };
}

/**
 * Steps 3 to 5 of one text view, after the HMAC and the slot: one DO request, the extract for the first view and
 * `part=page`, then render. HEAD needs only the status, which the DO's access checks decide. So it asks with `head`:
 * the DO reads no documents and logs no open, and the Worker reads no R2 and renders nothing. A data page asks with
 * `noOpen`: only the first view logs an open.
 */
async function textView(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  id: ArtifactId,
  token: string,
  claims: PathClaims | FollowClaims,
  q: IndexMdQuery,
  type: string,
  vary: string,
  root: ViewRoot = { id, token, follow: false },
): Promise<Response> {
  const head = request.method === "HEAD";
  const opts: AgentViewOptions =
    head || q.part === "page"
      ? { head: true }
      : q.part === "first"
        ? { country: countryOf(request) }
        : q.after !== undefined
          ? { after: q.after, noOpen: true }
          : { noOpen: true };
  let res: Awaited<ReturnType<ReturnType<typeof artifactStub>["agentView"]>>;
  try {
    res = await artifactStub(env.ARTIFACT, id).agentView(claims, opts);
  } catch {
    return textError(request, 502, "unavailable", vary);
  }
  if (!res.ok) {
    // A follow: one answer for every refusal (4.11 item 7). Its strict count was A's (vouch), so B never limits it.
    if (root.follow && res.error !== "invalid" && res.error !== "rate_limited") return textError(request, 404, "not_found", vary);
    return textError(request, HTTP_STATUS[res.error], res.error, vary);
  }
  if (head) return textAnswer(request, 200, "", type, vary);
  let extract: Extract | null = null;
  if (q.part !== "data") {
    // The rev comes from the DO. A commit between the two steps deletes it: then R2 has no index.html, the extract
    // is null, and the view says that the page changed.
    try {
      extract = await loadExtract({ cache: caches.default, bucket: env.BUCKET, waitUntil: (p) => ctx.waitUntil(p) }, id, res.body.rev);
    } catch {
      return textError(request, 502, "unavailable", vary);
    }
  }
  const body = renderView({
    part: q.part,
    view: res.body,
    extract,
    ...(q.after !== undefined ? { after: q.after } : {}),
    urls: viewUrls(id, token),
    nonce: newNonce(),
    now: Date.now(),
    links: q.part === "data" ? null : viewLinks(res.body.links, root.id, root.token),
    follow: root.follow,
  });
  return textAnswer(request, 200, body, type, vary);
}

/** The answer with `Vary`, on a copy whose headers can change. */
function withVary(res: Response): Response {
  const out = new Response(res.body, res);
  out.headers.set("Vary", AGENT_VARY);
  return out;
}

/**
 * The shell with the agents line (step 8). It calls no DO and checks no HMAC, so every token of a valid shape gets
 * the same answer. A token of another shape gets the static file as it is, with the generic line. `conditional`
 * false asks ASSETS without a condition, so the answer is 200.
 */
async function shellAnswer(request: Request, env: Env, id: ArtifactId, token: string, conditional: boolean): Promise<Response> {
  if (!isPathTokenShape(tokenShape(token))) {
    return withVary(conditional ? await serveShellPage(request, env) : await serveShellIndex(request, env, null));
  }
  const ifNoneMatch = conditional ? assetIfNoneMatch(request.headers.get("If-None-Match")) : null;
  return withVary(rewriteShell(await serveShellIndex(request, env, ifNoneMatch), viewUrls(id, token)));
}

/**
 * A preview bot (step 9): the shell with the artifact title. A bad token, a full rate limit or a DO error gives the
 * plain shell with status 200: a bot needs `text/html`, and a messenger may keep an error preview. HEAD has no body,
 * so the title never shows: after the HMAC it gets the title headers with no slot and no DO request.
 */
async function titleAnswer(request: Request, env: Env, id: ArtifactId, token: string): Promise<Response> {
  if (isFollowToken(token)) return followTitleAnswer(request, env, id, token);
  const claims = await verifyPathToken(env.K_LINK, id, token);
  if (claims && request.method === "HEAD") {
    return withVary(rewriteShell(await serveShellIndex(request, env, null), viewUrls(id, token), ""));
  }
  if (!claims || !(await takeSlot(env, id, claims))) return shellAnswer(request, env, id, token, false);
  let title: string;
  try {
    // `head`: no documents, no counts, no open in the log. The trash is refused as for data.json.
    const r = await artifactStub(env.ARTIFACT, id).agentView(claims, { head: true });
    if (!r.ok) return shellAnswer(request, env, id, token, false);
    title = r.body.title;
  } catch {
    return shellAnswer(request, env, id, token, false);
  }
  return withVary(rewriteShell(await serveShellIndex(request, env, null), viewUrls(id, token), title));
}

/**
 * A preview bot through card A (4.11 item 7): as `titleAnswer`, with the follow's checks in place of the link's. HEAD
 * checks only A's MAC (no slot, no DO); GET takes a slot of A's link, asks A to vouch, then this card's head. Any
 * failure gives the plain shell.
 */
async function followTitleAnswer(request: Request, env: Env, id: ArtifactId, token: string): Promise<Response> {
  if (request.method === "HEAD") {
    if ((await verifyFollowToken(env.K_LINK, id, token)) === null) return shellAnswer(request, env, id, token, false);
    return withVary(rewriteShell(await serveShellIndex(request, env, null), viewUrls(id, token), ""));
  }
  const f = await followAccess(env, id, token, { slot: true });
  if (!f.ok) return shellAnswer(request, env, id, token, false);
  let title: string;
  try {
    const r = await artifactStub(env.ARTIFACT, id).agentView(f.claims, { head: true });
    if (!r.ok) return shellAnswer(request, env, id, token, false);
    title = r.body.title;
  } catch {
    return shellAnswer(request, env, id, token, false);
  }
  return withVary(rewriteShell(await serveShellIndex(request, env, null), viewUrls(id, token), title));
}

/**
 * A text view through card A (4.11 item 7): the MAC for A and a slot of A's link, the query, A's vouch (with A's
 * strict count), then this card's DO. `bad` answers a bad token as the route answers one; every refusal is 404 "Not
 * found."; over A's limit, 429.
 */
async function followTextView(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  id: ArtifactId,
  token: string,
  type: string,
  vary: string,
  bad: () => Promise<Response>,
  query: () => IndexMdQuery | null,
): Promise<Response> {
  const r = await followRoot(env, id, token, { slot: true });
  if (!r.ok) return r.why === "bad" ? bad() : textError(request, HTTP_STATUS.rate_limited, "rate_limited", vary);
  const q = query();
  if (q === null) return textError(request, 400, "query", vary);
  const f = await vouchFollow(env, id, r, true);
  if (!f.ok) {
    if (f.why === "rate_limited") return textError(request, HTTP_STATUS.rate_limited, "rate_limited", vary);
    return f.why === "unavailable" ? textError(request, 502, "unavailable", vary) : textError(request, 404, "not_found", vary);
  }
  const root: ViewRoot = { id: r.from, token: token.slice(r.from.length + FOLLOW_SEP.length), follow: true };
  return textView(request, env, ctx, id, token, f.claims, q, type, vary, root);
}

/** GET or HEAD of `/<id>/<token>/`: negotiate, then the shell with the agents line, the title, or the view. */
export async function handleShareUrl(request: Request, env: Env, ctx: ExecutionContext, id: string, token: string): Promise<Response> {
  try {
    if (!isArtifactId(id)) return withVary(await serveShellPage(request, env));
    const choice = negotiate(new URL(request.url), request.headers);
    if (choice === "shell") return await shellAnswer(request, env, id, token, true);
    if (choice === "title") return await titleAnswer(request, env, id, token);
    const type = choice === "markdown" ? MARKDOWN : PLAIN;
    if (isFollowToken(token)) {
      // As for a link, a bad token gets the shell with the agents line.
      const bad = () => shellAnswer(request, env, id, token, true);
      return await followTextView(request, env, ctx, id, token, type, AGENT_VARY, bad, () => ({ part: "first" }));
    }
    const claims = await verifyPathToken(env.K_LINK, id, token);
    // The browser path never checks the HMAC, so a bad token gets what everyone else gets.
    if (!claims) return await shellAnswer(request, env, id, token, true);
    if (!(await takeSlot(env, id, claims))) return textError(request, HTTP_STATUS.rate_limited, "rate_limited", AGENT_VARY);
    return await textView(request, env, ctx, id, token, claims, { part: "first" }, type, AGENT_VARY);
  } catch {
    return textError(request, 500, "internal", AGENT_VARY);
  }
}

/** GET or HEAD of `/<id>/<token>/index.md`. A bad id or token is 404, as for data.json. */
export async function handleIndexMd(request: Request, env: Env, ctx: ExecutionContext, id: string, token: string): Promise<Response> {
  try {
    if (request.method !== "GET" && request.method !== "HEAD") return textError(request, 405, "method", INDEX_MD_VARY);
    if (!isArtifactId(id)) return textError(request, 404, "not_found", INDEX_MD_VARY);
    if (isFollowToken(token)) {
      const bad = async () => textError(request, 404, "not_found", INDEX_MD_VARY);
      const query = () => parseIndexMdQuery(new URL(request.url).searchParams);
      return await followTextView(request, env, ctx, id, token, textViewType(request.headers), INDEX_MD_VARY, bad, query);
    }
    const claims = await verifyPathToken(env.K_LINK, id, token);
    // Same answer as a wrong path: a guessed token learns nothing.
    if (!claims) return textError(request, 404, "not_found", INDEX_MD_VARY);
    // As data.json: a bad query takes a slot too.
    if (!(await takeSlot(env, id, claims))) return textError(request, HTTP_STATUS.rate_limited, "rate_limited", INDEX_MD_VARY);
    const q = parseIndexMdQuery(new URL(request.url).searchParams);
    if (q === null) return textError(request, 400, "query", INDEX_MD_VARY);
    return await textView(request, env, ctx, id, token, claims, q, textViewType(request.headers), INDEX_MD_VARY);
  } catch {
    return textError(request, 500, "internal", INDEX_MD_VARY);
  }
}
