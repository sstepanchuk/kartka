// MCP for agents and owner sign-in: `/mcp` and `/open/<id>` on the shell host (ARCHITECTURE 3.1, 4.4-4.6, 8;
// decision Q97), and on an `mcp` alias host so an old connector URL and old open_url links keep working. Both paths
// are behind Cloudflare Access (an application scoped to exactly these paths); the Access assertion is verified here
// before anything else, and without it the answer is 401.

import { createMcpHandler, originValidationResponse } from "@modelcontextprotocol/server";
import { verifyAccess, type AccessIdentity } from "./access.ts";
import { HOLD_WAIT_MS, holdBytes } from "./hold.ts";
import { aliasRole, HOST } from "./hosts.ts";
import { defaultDeps, type McpDeps } from "./mcp/deps.ts";
import { buildServer } from "./mcp/tools.ts";
import { handleOpen, notFound } from "./owner.ts";
import { MCP_MAX_BODY_BYTES } from "./publish.ts";

/**
 * Browser origins allowed to call /mcp. Agents calling server to server send no Origin and pass; a browser page on
 * any other site is refused, so a signed-in owner's Access cookie cannot be ridden cross-site (CSRF). The shell's own
 * origin is not listed: no shell code calls /mcp, so a request from it is refused like any other site's, and so is
 * the opaque origin `null` (the SDK cannot parse it as an origin).
 */
export const ALLOWED_ORIGIN_HOSTS = ["claude.ai", "claude.com"];

/** Methods the stateless SDK handler answers itself (GET and DELETE get its 405). */
const MCP_METHODS = new Set(["POST", "GET", "DELETE"]);

/**
 * A request body up to this size takes nothing from the hold budget: tools/list, small publishes and every other
 * call stay fast even while large uploads wait for room.
 */
export const MCP_HOLD_FREE_BYTES = 1024 * 1024;
/**
 * What one byte of a large MCP body costs while the request runs: the body text the SDK reads, the parsed JSON
 * strings (base64 is most of a large publish), then the decoded bytes and the media cleaner's copy (each 3/4 of the
 * base64). Three times the body covers it; a 16 MB body takes 48 MB of the budget (hold.ts).
 */
export const MCP_HOLD_FACTOR = 3;

/** `/mcp` or `/open/<id>` (any id: the handler answers 404 for a malformed one, after the Access check). */
export function isMcpPath(segs: readonly string[]): boolean {
  return (segs.length === 1 && segs[0] === "mcp") || (segs.length === 2 && segs[0] === "open");
}

/** The router's entry (shell host or mcp alias): the request's own host is the only one its answers name. */
export function handleMcpPath(request: Request, env: Env, ctx: ExecutionContext, host: string): Promise<Response> {
  return handleMcpRequest(request, env, defaultDeps(env, ctx), host);
}

/** handleMcpPath with injectable dependencies (tests use fakes for the DOs and the opens log). */
export async function handleMcpRequest(
  request: Request,
  env: { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string },
  deps: McpDeps,
  host: string = new URL(request.url).hostname,
): Promise<Response> {
  const identity = await verifyAccess(request, env);
  if (!identity) return unauthorized();

  const segs = new URL(request.url).pathname.split("/").slice(1);
  if (segs.length === 1 && segs[0] === "mcp") return serveMcp(request, identity, deps, host);

  const read = request.method === "GET" || request.method === "HEAD";
  if (segs[0] === "open" && segs.length === 2 && read) return handleOpen(segs[1] ?? "", identity.caller, deps);
  return notFound();
}

/** The hosts that serve /mcp: the domain and the mcp aliases. */
export function servesMcp(host: string): boolean {
  return host === HOST.shell || aliasRole(host) === "mcp";
}

// Workers derive request.url from Host, so the URL's hostname is the Host header's; index.ts routed on it.
function hostAllowed(request: Request, host: string): boolean {
  const header = request.headers.get("host");
  const sent = header === null ? new URL(request.url).hostname : header.replace(/:\d+$/, "").toLowerCase();
  return sent === host && servesMcp(host);
}

async function serveMcp(request: Request, identity: AccessIdentity, deps: McpDeps, host: string): Promise<Response> {
  if (!hostAllowed(request, host)) return notFound();
  const badOrigin = originValidationResponse(request, ALLOWED_ORIGIN_HOSTS);
  if (badOrigin) return badOrigin;
  if (!MCP_METHODS.has(request.method)) {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "POST" } });
  }
  // Stateless: one server instance per request, bound to this member; 2025-era clients get the stateless
  // legacy fallback (the SDK default).
  const handler = createMcpHandler(() => buildServer(deps, identity.caller), {
    legacy: "stateless",
    maxRequestBodySize: MCP_MAX_BODY_BYTES,
    onerror: (e) => console.error("mcp handler:", e.message),
  });
  return withHold(request, deps.holdWaitMs ?? HOLD_WAIT_MS, (req) => handler.fetch(req, { authInfo: identity.authInfo }));
}

/**
 * Runs a large request inside the isolate's hold budget (hold.ts), shared with the shell's uploads since Q93. The cost
 * comes from Content-Length. A body without one (chunked, or HTTP/2 without the header) is read up to
 * MCP_HOLD_FREE_BYTES first: a small call ends there and costs nothing, a longer one is charged as the largest
 * allowed, since its size is unknown until the SDK has read it all. The hold ends when the response body ends: the
 * SDK may answer as an event stream and finish the tool after `fetch` returns. A response the client abandons ends it
 * by cancel, and a lost release still ends by HOLD_TTL_MS.
 */
async function withHold(
  request: Request,
  waitMs: number,
  run: (request: Request) => Promise<Response>,
): Promise<Response> {
  if (request.method !== "POST" || request.body === null) return run(request);
  const text = request.headers.get("Content-Length");
  let size = text !== null && /^[0-9]{1,15}$/.test(text) ? Number(text) : null;
  let req = request;
  if (size === null) {
    const peeked = await peekBody(request, MCP_HOLD_FREE_BYTES);
    req = peeked.request;
    size = peeked.size ?? MCP_MAX_BODY_BYTES;
  }
  if (size <= MCP_HOLD_FREE_BYTES) return run(req);
  const release = await holdBytes(Math.min(size, MCP_MAX_BODY_BYTES) * MCP_HOLD_FACTOR, waitMs);
  if (release === null) {
    await req.body?.cancel().catch(() => {});
    return busy();
  }
  let res: Response;
  try {
    res = await run(req);
  } catch (e) {
    release();
    throw e;
  }
  return releaseAtEnd(res, release);
}

/**
 * Reads a body of unknown length until it ends or passes `limit` bytes. Returns the same request again (the bytes
 * read go back in front of the rest) and the whole size, or null for the size when the body is longer than `limit`.
 */
async function peekBody(request: Request, limit: number): Promise<{ request: Request; size: number | null }> {
  const reader = request.body!.getReader();
  const head: Uint8Array[] = [];
  let read = 0;
  let done = false;
  while (read <= limit) {
    const r = await reader.read();
    if (r.done) {
      done = true;
      break;
    }
    head.push(r.value);
    read += r.value.byteLength;
  }
  if (done) {
    const whole = new Uint8Array(read);
    let at = 0;
    for (const c of head) {
      whole.set(c, at);
      at += c.byteLength;
    }
    return { request: new Request(request, { body: whole }), size: read };
  }
  const rest = new ReadableStream<Uint8Array>({
    async pull(c) {
      const next = head.shift();
      if (next !== undefined) return c.enqueue(next);
      const r = await reader.read();
      if (r.done) c.close();
      else c.enqueue(r.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { request: new Request(request, { body: rest }), size: null };
}

function releaseAtEnd(res: Response, release: () => void): Response {
  if (res.body === null) {
    release();
    return res;
  }
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        const r = await reader.read();
        if (r.done) {
          release();
          c.close();
          return;
        }
        c.enqueue(r.value);
      } catch (e) {
        release();
        c.error(e);
      }
    },
    cancel(reason) {
      release();
      return reader.cancel(reason);
    },
  });
  return new Response(body, res);
}

function busy(): Response {
  // JSON-RPC shape, as the SDK answers its own transport errors, so a client shows the reason.
  return Response.json(
    { jsonrpc: "2.0", error: { code: -32000, message: "Too many large requests at once; try again in a few seconds." }, id: null },
    { status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store" } },
  );
}

function unauthorized(): Response {
  // No WWW-Authenticate: Access answers unauthenticated clients itself (Managed OAuth), and a second challenge
  // from the origin would confuse them (F report 7).
  return new Response("Unauthorized", {
    status: 401,
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain", "X-Robots-Tag": "none" },
  });
}
