// The shell's static files on the shell host (ARCHITECTURE 3.2, 10.1): the page on `/<id>/<token>/`, `/` and the
// files of apps/shell/static (shell.js, shell.css ...). The Worker runs first on every request (wrangler template),
// so only this module asks ASSETS, and only for the shell host (index.ts): the content host never gets a shell file.
//
// Every answer carries the shell profile. Production also applies static/_headers to ASSETS responses (probe
// 2026-12-22); both come from SHELL_HEADERS, so setting them here changes nothing there and makes the profile hold
// where _headers does not apply (tests, wrangler dev).

import { SHELL_HEADERS } from "../generated/deploy.gen.ts";

/** The request headers an asset answer may depend on: conditional requests and ranges. Nothing else goes through. */
const FORWARDED = ["If-None-Match", "If-Modified-Since", "Range"] as const;

function withShellHeaders(res: Response, extra: Readonly<Record<string, string>> = {}): Response {
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries({ ...SHELL_HEADERS, ...extra })) out.headers.set(k, v);
  return out;
}

/** 404 (or 405) with the shell profile, never cached. */
export function shellNotFound(request: Request, status: 404 | 405 = 404): Response {
  const head = request.method === "HEAD";
  const res = new Response(head ? null : status === 404 ? "Not found" : "Method not allowed", {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });
  if (status === 405) res.headers.set("Allow", "GET, HEAD");
  return withShellHeaders(res);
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

async function fromAssets(request: Request, env: Env, pathname: string, headers = forwarded(request)): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD") return shellNotFound(request, 405);
  const res = await env.ASSETS.fetch(assetRequest(request, pathname, headers));
  if (res.status === 404) {
    await res.body?.cancel();
    return shellNotFound(request);
  }
  return withShellHeaders(res);
}

/**
 * The shell page for `/<id>/<token>/`. ASSETS is asked for `/`, which html_handling answers with index.html and 200
 * (`/index.html` itself answers 307 to `/`). The page reads the id and token from the address bar.
 */
export function serveShellPage(request: Request, env: Env): Promise<Response> {
  return fromAssets(request, env, "/");
}

/**
 * The shell for the share URL with the agents line (ARCHITECTURE 9.10 step 8). ASSETS gets only `ifNoneMatch`: the
 * caller rewrites the body and its ETag, so the visitor's `If-None-Match`, `If-Modified-Since` and `Range` name
 * another body. Null asks without a condition, so the answer is 200.
 */
export function serveShellIndex(request: Request, env: Env, ifNoneMatch: string | null): Promise<Response> {
  const headers = new Headers();
  if (ifNoneMatch !== null) headers.set("If-None-Match", ifNoneMatch);
  return fromAssets(request, env, "/", headers);
}

/** `/` or one of the shell's own files, as ASSETS has it; 404 for anything it does not hold. */
export function serveAsset(request: Request, env: Env): Promise<Response> {
  return fromAssets(request, env, new URL(request.url).pathname);
}
