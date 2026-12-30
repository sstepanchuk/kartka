// The one Worker's entry (ARCHITECTURE 3.1, 3.2, 8; decisions Q93, Q97): it builds each request's CoreDeps (deps.ts,
// U8; the only production builder: tests reach it through this fetch, or build their own with the typed fakes of
// test/support/deps.ts), routes by Host, exact equality only, and dispatches the domain's paths with their backstop.
// - u.<domain>: agent content and the image proxy under /img/ (routes/content/serve.ts). Every reply there carries a
//   sandbox CSP; no path there reaches the shell's static files, which only routes/people/page.ts asks ASSETS for.
// - The domain itself, each path shape matched once (U5: proto address.ts shellRoute; U2: each ROUTES row's `match`):
//   - A signed-in address `/<slug>-<id>/<place>` (decision 128): the plain shell page, with no DO request.
//   - People (routes/people/): the socket on `/ws/<id>`, uploads on `/api/<id>/files`, `/<id>/<token>/data.json` and
//     `/<id>/<token>/index.md`, each a row of ROUTES that servePeople runs (the token's MAC before any DO, which is
//     then asked with verified claims only); the share URL `/<id>/<token>/`, which negotiates between the shell, the
//     preview title and the text view; agent uploads on `/up/<token>`; the shell's static files (people/page.ts).
//   - Agents and the owner: `/mcp` and `/open/<id>` behind Cloudflare Access (edge/access-gate.ts, which re-checks the
//     assertion). The Access application is scoped to these two paths, so its cookie never reaches any other path.
//   - Discovery: the OAuth documents under /.well-known/ that Access does not answer on a path-scoped app.
//   Anything else is 404 with the shell profile.
// Any other host is 404 (decision 58: there are no aliases). Never log a token or a full URL: paths carry tokens.

import { shellRoute } from "@kartka/proto/address";
import { HOST } from "@kartka/site/hosts";
import { analyticsOpensReader } from "./analytics/opens.ts";
import { artifactStub, spaceStub, spaceStubById } from "./contracts/stubs.ts";
import type { CoreDeps, EdgeDeps } from "./deps.ts";
import { text } from "./edge/answer.ts";
import { handleAccessGate, isAccessGatePath } from "./edge/access-gate.ts";
import { API_PREFLIGHT, CODE, withProfile } from "./edge/headers.ts";
import { takeSlot } from "./edge/slots.ts";
import { tokenKeys } from "./env.ts";
import { imageListExtras } from "./images/extract.ts";
import { cleanMedia } from "./media/index.ts";
import { handleContentHost } from "./routes/content/serve.ts";
import { handleWellKnown, isWellKnownPath } from "./routes/discovery.ts";
import { serveAsset, servePage, shellNotFound } from "./routes/people/page.ts";
import { ownerShell } from "./routes/people/page-rewrite.ts";
import { servePeople } from "./routes/people/serve.ts";
import type { AnswerKind } from "./routes/people/answers.ts";
import { type PeopleProof, type PeopleRoute, ROUTES, type RowName, rowsAt } from "./routes/people/table.ts";
import { handleUp } from "./routes/people/up.ts";
import { AGENT_VARY, negotiate } from "./view/detect.ts";
import { readExtract, writeExtract, type ExtractStore } from "./view/extract/cache.ts";
import { extractForPublish } from "./view/extract/index.ts";

export { ArtifactDO } from "./do/artifact/index.ts";
export { SpaceDO } from "./do/space/index.ts";

/**
 * The CoreDeps of one request, built once and passed down. Lazy: it only names bindings and closes over them, so a
 * broken binding fails in the route that uses it, inside that route's backstop, never here.
 */
function coreDeps(env: Env, ctx: ExecutionContext): CoreDeps {
  const store: ExtractStore = { cache: caches.default, bucket: env.BUCKET, waitUntil: (p) => ctx.waitUntil(p) };
  return {
    artifact: (id) => artifactStub(env.ARTIFACT, id),
    space: (email) => spaceStub(env.SPACE, email),
    spaceId: (email) => env.SPACE.idFromName(email.trim().toLowerCase()).toString(),
    spaceById: (spaceId) => spaceStubById(env.SPACE, spaceId),
    bucket: env.BUCKET,
    cache: caches.default,
    opens: analyticsOpensReader(env.ANALYTICS_SQL),
    now: () => Date.now(),
    keys: tokenKeys(env),
    defer: (work) => ctx.waitUntil(work),
    shellPage: (request, ifNoneMatch = null) => servePage(request, env, ifNoneMatch),
    slot: (id, grant, budget) => takeSlot(env.LINK_RATE, id, grant, budget),
    clean: cleanMedia,
    versionExtras: imageListExtras,
    agentFeedback: {
      extract: extractForPublish,
      readCached: (id, rev) => readExtract(store, id, rev),
      writeCached: (id, rev, x) => writeExtract(store, id, rev, x),
    },
  };
}

function notFound(request: Request): Response {
  const headers = { ...CODE, "Content-Type": "text/plain; charset=utf-8" };
  return new Response(request.method === "HEAD" ? null : "Not found", { status: 404, headers });
}

/** One row's answer: its card id and token as its `match` reads them, through servePeople. */
function serveRow<K extends AnswerKind, P extends PeopleProof, Q, V extends "first" | "late">(
  row: PeopleRoute<K, P, Q, V>,
  request: Request,
  deps: EdgeDeps,
  segs: readonly string[],
): Promise<Response> {
  const { id, token } = row.match.read(segs, request.headers);
  return servePeople(row, request, deps, id, token);
}

/** Each row through serveRow, its own types kept (a mapped type: a new row fails the typecheck until it is here). */
const SERVE: {
  readonly [N in RowName]: (request: Request, deps: EdgeDeps, segs: readonly string[]) => Promise<Response>;
} = {
  data_json: (request, deps, segs) => serveRow(ROUTES.data_json, request, deps, segs),
  index_md: (request, deps, segs) => serveRow(ROUTES.index_md, request, deps, segs),
  share_view: (request, deps, segs) => serveRow(ROUTES.share_view, request, deps, segs),
  title: (request, deps, segs) => serveRow(ROUTES.title, request, deps, segs),
  ws: (request, deps, segs) => serveRow(ROUTES.ws, request, deps, segs),
  api: (request, deps, segs) => serveRow(ROUTES.api, request, deps, segs),
};

/**
 * The share URL `/<id>/<token>/` (9.10 steps 2, 8 and 9): one address, three answers by negotiate (view/detect.ts),
 * each with Vary on what it read. A browser gets the shell, with no MAC and no DO, so every token gets the same page:
 * its generic agents line names no address (decision 118), and an owner-shaped path (an old owner address) gets it
 * as any dead link does (item B3). A preview bot gets the title, an agent the text view (ROUTES.title, share_view).
 */
async function shareUrl(request: Request, deps: EdgeDeps, segs: readonly string[]): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return shellNotFound(request, 405);
  const choice = negotiate(new URL(request.url), request.headers);
  // Only If-None-Match goes to ASSETS: an old tag of a rewritten line (`-h1`, before decision 118) does not match, so
  // that browser gets the new page. If-Modified-Since and Range never do (a navigation sends neither).
  const res =
    choice === "shell"
      ? await deps.shellPage(request, request.headers.get("If-None-Match"))
      : await SERVE[choice === "title" ? "title" : "share_view"](request, deps, segs);
  return withProfile(res, { Vary: AGENT_VARY });
}

/**
 * A signed-in address `/<slug>-<id>/<place>` (9.17, decision 128): the same shell page for everyone, with no DO
 * request, no card title and no redirect for the slug, so the address tells nothing to a person without access. It
 * has no agents line, as the owner page had (people/page-rewrite.ts ownerShell): no agent view answers for a card id.
 * The shell then asks `/open/<id>` for its token, behind Access.
 */
async function cardPage(request: Request, deps: EdgeDeps): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return shellNotFound(request, 405);
  return ownerShell(await deps.shellPage(request));
}

async function route(
  request: Request,
  env: Env,
  segs: readonly string[],
  rows: readonly RowName[],
  deps: CoreDeps,
): Promise<Response> {
  const path = shellRoute(segs);
  // The chat viewer's preflight: answered at once, with no token check and no DO (8).
  if (path === "api" && request.method === "OPTIONS")
    return withProfile(new Response(null, { status: 204 }), API_PREFLIGHT);
  // An agent's staged upload (9.8), cleaned of location and camera metadata before it is staged.
  if (path === "up") return withProfile(await handleUp(request, deps), CODE);
  if (path === "card") return cardPage(request, deps);
  const [row] = rows;
  if (rows.length > 1) return shareUrl(request, deps, segs);
  if (row !== undefined) return SERVE[row](request, deps, segs);
  // `/` and the shell's own files (shell.js, shell.css ...): one segment only, whatever static/ holds.
  return segs.length === 1 ? serveAsset(request, env) : shellNotFound(request);
}

/** The domain's requests, with the request's CoreDeps. */
async function handleShellHost(request: Request, env: Env, deps: CoreDeps): Promise<Response> {
  const segs = new URL(request.url).pathname.split("/").slice(1);
  // Outside the catch below, as on the MCP host before Q93: an exception there reaches the runtime's error log (the
  // MCP SDK answers its own errors), while the people's routes must always answer with their headers.
  if (isAccessGatePath(segs)) return handleAccessGate(request, env, deps);
  if (isWellKnownPath(segs)) return handleWellKnown(request, env);
  const rows = rowsAt(segs);
  try {
    return await route(request, env, segs, rows, deps);
  } catch {
    // A bug: the error itself may hold a URL, so it is not logged. The 500 has the profile of the row the path serves
    // (the share URL: its text view's), the code headers for any other; a text route says it in a sentence, as its
    // other answers (HEAD: no body).
    const row = rows[0] === undefined ? null : ROUTES[rows[0]];
    if (row?.kind === "text") return withProfile(text(500, "Internal error.", request.method === "HEAD"), row.profile);
    return withProfile(text(500, "Internal error"), row?.profile ?? CODE);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const host = new URL(request.url).hostname;
    if (host === HOST.shell) return handleShellHost(request, env, coreDeps(env, ctx));
    if (host === HOST.content) return handleContentHost(request, env, ctx, coreDeps(env, ctx));
    return notFound(request);
  },
} satisfies ExportedHandler<Env>;
