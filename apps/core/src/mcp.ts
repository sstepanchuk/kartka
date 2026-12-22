// The mcp host (mcp.kartka): MCP for agents and owner sign-in, all behind Cloudflare Access (ARCHITECTURE 3.1,
// 4.4-4.6, 8).
// The Access assertion is verified before anything else, on every path; without it the answer is 401.

import { createMcpHandler, originValidationResponse } from "@modelcontextprotocol/server";
import { verifyAccess, type AccessIdentity } from "./access.ts";
import { HOST } from "./hosts.ts";
import { defaultDeps, type McpDeps } from "./mcp/deps.ts";
import { buildServer } from "./mcp/tools.ts";
import { handleOpen, notFound } from "./owner.ts";
import { MCP_MAX_BODY_BYTES } from "./publish.ts";

/**
 * Browser origins allowed to call /mcp. Agents calling server to server send no Origin and pass; a browser page on
 * any other site is refused, so a signed-in owner's Access cookie cannot be ridden cross-site (CSRF).
 */
export const ALLOWED_ORIGIN_HOSTS = ["claude.ai", "claude.com"];

/** Methods the stateless SDK handler answers itself (GET and DELETE get its 405). */
const MCP_METHODS = new Set(["POST", "GET", "DELETE"]);

export async function handleMcpHost(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  return handleMcpRequest(request, env, defaultDeps(env, ctx));
}

/** handleMcpHost with injectable dependencies (tests use fakes for the DOs and the opens log). */
export async function handleMcpRequest(
  request: Request,
  env: { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string },
  deps: McpDeps,
): Promise<Response> {
  const identity = await verifyAccess(request, env);
  if (!identity) return unauthorized();

  const segs = new URL(request.url).pathname.split("/").slice(1);
  if (segs.length === 1 && segs[0] === "mcp") return serveMcp(request, identity, deps);

  const read = request.method === "GET" || request.method === "HEAD";
  if (segs[0] === "open" && segs.length === 2 && read) return handleOpen(segs[1] ?? "", identity.caller, deps);
  return notFound();
}

// Workers derive request.url from Host, so the URL's hostname is the Host header's; index.ts routed on it.
function hostAllowed(request: Request): boolean {
  const header = request.headers.get("host");
  const host = header === null ? new URL(request.url).hostname : header.replace(/:\d+$/, "").toLowerCase();
  return host === HOST.mcp;
}

async function serveMcp(request: Request, identity: AccessIdentity, deps: McpDeps): Promise<Response> {
  if (!hostAllowed(request)) return notFound();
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
  return handler.fetch(request, { authInfo: identity.authInfo });
}

function unauthorized(): Response {
  // No WWW-Authenticate: Access answers unauthenticated clients itself (Managed OAuth), and a second challenge
  // from the origin would confuse them (F report 7).
  return new Response("Unauthorized", {
    status: 401,
    headers: { "Cache-Control": "no-store", "Content-Type": "text/plain", "X-Robots-Tag": "none" },
  });
}
