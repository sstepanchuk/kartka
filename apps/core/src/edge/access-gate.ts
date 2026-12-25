// The Access gate on the shell host (ARCHITECTURE 3.1, 4.4-4.6, 8; decision Q97): `/mcp` and `/open/<id>` are behind
// Cloudflare Access, an application scoped to exactly these paths. The assertion is verified here before anything
// else, and without it the answer is 401; then the Host; then the route, for the member Access verified: the MCP
// transport (mcp/http.ts) or the owner address (routes/owner/page.ts).

import { shellRoute } from "@kartka/proto/address";
import { HOST } from "@kartka/site/hosts";
import type { CoreDeps } from "../deps.ts";
import { serveMcp } from "../mcp/http.ts";
import { notFound, serveOpen } from "../routes/owner/page.ts";
import { verifyAccess } from "./access.ts";
import { GATE_UNAUTHORIZED } from "./headers.ts";

function isMcp(segs: readonly string[]): boolean {
  return segs.length === 1 && segs[0] === "mcp";
}

/** `/mcp` or `/open/<x>` (any x: the owner route answers 404 for a malformed one, after the Access check). */
export function isAccessGatePath(segs: readonly string[]): boolean {
  return isMcp(segs) || shellRoute(segs) === "open";
}

/** The gate's paths, with the request's CoreDeps (the shell router's; tests pass fakes). Any other path is 404. */
export async function handleAccessGate(
  request: Request,
  env: { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string },
  deps: CoreDeps,
): Promise<Response> {
  const identity = await verifyAccess(request, env);
  if (!identity) return unauthorized();
  if (!hostAllowed(request)) return notFound();
  const segs = new URL(request.url).pathname.split("/").slice(1);
  if (isMcp(segs)) return serveMcp(request, identity, deps);
  return shellRoute(segs) === "open" ? serveOpen(request, identity.caller, deps) : notFound();
}

// Workers derive request.url from Host, so the URL's hostname is the Host header's; index.ts routed on it. Both must
// be the domain (decision 58: there are no aliases), for /mcp and /open alike.
function hostAllowed(request: Request): boolean {
  const header = request.headers.get("host");
  const url = new URL(request.url).hostname;
  const sent = header === null ? url : header.replace(/:\d+$/, "").toLowerCase();
  return url === HOST.shell && sent === HOST.shell;
}

function unauthorized(): Response {
  // No WWW-Authenticate (F report 7): edge/headers.ts GATE_UNAUTHORIZED.
  return new Response("Unauthorized", { status: 401, headers: GATE_UNAUTHORIZED });
}
