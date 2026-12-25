// The shell's static files on the shell host (ARCHITECTURE 3.2, 10.1): the page on `/<id>/<token>/`, `/` and the
// files of apps/shell/static (shell.js, shell.css, the locale files /l-<code>.<hash>.json ...). The Worker runs first
// on every request (wrangler template), so only this module asks ASSETS, and only for the shell host (index.ts): the
// content host never gets a shell file.
//
// Every answer carries the shell profile. Production also applies static/_headers to ASSETS responses (probe
// 2026-12-22); both come from SHELL_HEADERS, so setting them here changes nothing there and makes the profile hold
// where _headers does not apply (tests, wrangler dev).

import { withProfile } from "../../edge/headers.ts";
import { SHELL_HEADERS } from "../../generated/deploy.gen.ts";

/** The request headers an asset answer may depend on: conditional requests and ranges. Nothing else goes through. */
const FORWARDED = ["If-None-Match", "If-Modified-Since", "Range"] as const;

/** 404 (or 405) with the shell profile, never cached. */
export function shellNotFound(request: Request, status: 404 | 405 = 404): Response {
  const head = request.method === "HEAD";
  const res = new Response(head ? null : status === 404 ? "Not found" : "Method not allowed", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
  if (status === 405) res.headers.set("Allow", "GET, HEAD");
  return withProfile(res, SHELL_HEADERS);
}

/** The FORWARDED headers of the visitor's request. */
function forwarded(request: Request): Headers {
  const headers = new Headers();
  for (const h of FORWARDED) {
    const v = request.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  return headers;
}

/**
 * A fresh request for one asset path: the visitor's URL may carry a token, and only the given headers matter to
 * ASSETS, so neither goes in.
 */
function assetRequest(request: Request, pathname: string, headers: Headers): Request {
  return new Request(new URL(pathname, request.url), { method: request.method, headers });
}

/**
 * A served locale file of the chrome (`/l-<code>.<hash>.json`, ARCHITECTURE 9.15), or a file of the owner's share
 * panel (`/share.<hash>.js`, `/share.<hash>.css`, its words `/s-<code>.<hash>.json`): the build's hash is in its
 * name, so its bytes never change.
 * shell.js, which revalidates on each open, holds the current names.
 */
export const HASHED_ASSET_RE = /^\/(?:[ls]-[a-z]{2}\.[0-9a-f]{8}\.json|share\.[0-9a-f]{8}\.(?:js|css))$/;

/** For a year, never revalidated (a release renames the files; an old name is 404, `no-store`). */
export const IMMUTABLE = "public, max-age=31536000, immutable";

async function fromAssets(
  request: Request,
  env: Env,
  pathname: string,
  headers = forwarded(request),
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return shellNotFound(request, 405);
  const res = await env.ASSETS.fetch(assetRequest(request, pathname, headers));
  if (res.status === 404) {
    await res.body?.cancel();
    return shellNotFound(request);
  }
  const hashed = (res.status === 200 || res.status === 304) && HASHED_ASSET_RE.test(pathname);
  return withProfile(res, hashed ? { ...SHELL_HEADERS, "Cache-Control": IMMUTABLE } : SHELL_HEADERS);
}

/**
 * The shell page (index.html), the one way every route gets it (deps.shellPage): the share URL for a browser (9.10
 * step 8), the preview title and the owner page, which rewrite its body. ASSETS is asked for `/`, which html_handling
 * answers with index.html and 200 (`/index.html` itself answers 307 to `/`), with `ifNoneMatch` only: a caller that
 * rewrites the body changes its ETag, so the visitor's `If-None-Match`, `If-Modified-Since` and `Range` may name
 * another body. Null asks without a condition, so the answer is 200. The page reads the id and token from the
 * address bar.
 */
export function servePage(request: Request, env: Env, ifNoneMatch: string | null): Promise<Response> {
  const headers = new Headers();
  if (ifNoneMatch !== null) headers.set("If-None-Match", ifNoneMatch);
  return fromAssets(request, env, "/", headers);
}

/** `/` or one of the shell's own files, as ASSETS has it; 404 for anything it does not hold. */
export function serveAsset(request: Request, env: Env): Promise<Response> {
  return fromAssets(request, env, new URL(request.url).pathname);
}
