// The header sets of the Worker's answers, one profile per kind of answer, each with its reason (ARCHITECTURE 3.2, 8,
// 10.1): the only home of a header set. `_headers` does not apply to Worker responses (3.2), so every response the
// Worker builds gets its whole set here. The values differ on purpose where two profiles look alike (a charset or none,
// the order of a CSP's directives): the answers' bytes are frozen (the route goldens, CODEMAP 8), so a profile names
// its set as it is, and composes only what is the same.
//
// Not here: the shell page's profile, SHELL_HEADERS (generated/deploy.gen.ts), which scripts/configure.ts writes from
// shellHeaders() into the Worker and into static/_headers alike, so the static files and the Worker's page answers
// cannot drift (routes/people/page.ts puts it on).

import { agentCsp } from "@kartka/proto/html";
import { KARTKA_REQUEST_HEADER } from "@kartka/proto/share";
import { ORIGIN } from "@kartka/site/hosts";
import { QUOTAS } from "../contracts/quotas.ts";

/** A whole header set: what one kind of answer carries beside its own Content-Type, length and validators. */
export type HeaderSet = Readonly<Record<string, string>>;

/**
 * On every answer the Worker builds, on both hosts (10.1): no answer is sniffed into another type; no URL leaves in a
 * Referer, since paths carry link and content tokens; nothing of kartka is indexed.
 */
const PRIVATE_BASE: HeaderSet = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "none",
};

/** An answer about one token or one member: no cache may keep it. */
const NO_STORE: HeaderSet = { "Cache-Control": "no-store" };

/**
 * The shell host's code routes (8): data.json, `/up`, `/ws`'s refusals before the upgrade (item B9; its 101 is the
 * DO's and passes untouched), and the backstop's 500 of a path that no profile below names. Also any other host's 404
 * (index.ts).
 */
export const CODE: HeaderSet = { ...PRIVATE_BASE, ...NO_STORE };

/**
 * `/api` (8, 9.7), its errors too, so the chat viewer, which runs on another origin, can read the status. Safe with `*`:
 * the upload carries an explicit bearer token, `kartka` sets no cookies (10.2 rule 4), and no answer allows credentials.
 */
export const API: HeaderSet = { ...CODE, "Access-Control-Allow-Origin": "*" };

/** The preflight that `Authorization` and `X-File-Name` cause, answered with no token check and no DO (8). */
export const API_PREFLIGHT: HeaderSet = {
  ...API,
  "Access-Control-Allow-Methods": "POST",
  "Access-Control-Allow-Headers": "authorization, content-type, x-file-name",
  "Access-Control-Max-Age": "600",
};

/** CSP of everything that is not agent HTML: if opened as a document it runs nothing and loads nothing. */
export const FILES_CSP = "sandbox; default-src 'none'";

/**
 * The text view of the share URL and `index.md` (9.10, 10.1), without Content-Type and Vary: a document that runs
 * nothing and is never cached, whatever an agent's client does with it.
 */
export const TEXT_VIEW: HeaderSet = { "Content-Security-Policy": FILES_CSP, ...CODE };

/** `index.md` always gives the view; only its content type follows `Accept`. */
export const INDEX_MD_VARY = "Accept";

/**
 * Every answer of `/open/<id>` (4.4, 9.14; decisions 118, 120), its 404 and its 302 too, which a page of another site
 * may have opened: no cache keeps an owner's answer, and no other page shares its window (COOP).
 */
export const OWNER: HeaderSet = { ...CODE, "Cross-Origin-Opener-Policy": "same-origin" };

/**
 * The JSON answers of `/open/<id>`, the token request and the share panel's link request: never a CORS header, no
 * other origin may embed them (CORP), and the two answers of one URL differ by `Kartka-Request` (Vary).
 */
export const OWNER_JSON: HeaderSet = {
  ...OWNER,
  "Content-Type": "application/json; charset=utf-8",
  "Cross-Origin-Resource-Policy": "same-origin",
  Vary: KARTKA_REQUEST_HEADER,
};

/** The OAuth documents under `/.well-known/` (routes/discovery.ts): browser-based clients read them cross-origin. */
export const WELL_KNOWN: HeaderSet = {
  "Content-Type": "application/json; charset=utf-8",
  // Nothing here is secret.
  "Access-Control-Allow-Origin": "*",
  ...PRIVATE_BASE,
};

/**
 * The 401 of `/mcp` and `/open/<id>` without a valid Access assertion (edge/access-gate.ts). No WWW-Authenticate:
 * Access answers unauthenticated clients itself (Managed OAuth), and a second challenge from the origin would confuse
 * them.
 */
export const GATE_UNAUTHORIZED: HeaderSet = {
  "Cache-Control": "no-store",
  "Content-Type": "text/plain",
  "X-Robots-Tag": "none",
};

/** The 503 of `/mcp` when the hold budget has no room (edge/hold.ts): the client may try again in a few seconds. */
export const MCP_BUSY: HeaderSet = { "Retry-After": String(QUOTAS.hold.retryAfterS), "Cache-Control": "no-store" };

/**
 * On every u.kartka answer, errors included (D-security 0.8). The frame has an opaque origin; the token in the path is
 * the only guard, so CORS adds nothing to protect.
 */
export const CONTENT: HeaderSet = { ...PRIVATE_BASE, "Access-Control-Allow-Origin": "*" };

/**
 * Every error of the content host, a thrown bug included (routes/content/serve.ts): the files policy, so even an error
 * runs nothing, and never cached.
 */
export const CONTENT_ERROR: HeaderSet = {
  ...CONTENT,
  "Content-Security-Policy": FILES_CSP,
  "Content-Type": "text/plain; charset=utf-8",
  ...NO_STORE,
};

/** CSP of agent HTML, one line, exactly as 10.1 (proto html.ts, shared with the chat viewer's srcdoc policy). */
export const AGENT_HTML_CSP = agentCsp(ORIGIN, "link");
/** Beside AGENT_HTML_CSP on agent HTML: a page asks for no camera, microphone or place. */
export const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=()";

/**
 * On every reply of the image proxy under `/img/` (9.9), errors included: no header of the site passes through; an
 * image that is opened as a document runs nothing; any page may embed it.
 */
export const IMAGE_PROXY: HeaderSet = {
  ...CONTENT,
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "cross-origin",
};

/** `res` with every header of `profile` set (a copy). A 101 is the DO's socket and passes through untouched. */
export function withProfile(res: Response, profile: HeaderSet): Response {
  if (res.status === 101) return res;
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(profile)) out.headers.set(k, v);
  return out;
}
