// The MCP transport on `/mcp` (ARCHITECTURE 3.1, 7, 8): the browser Origin allow-list, the methods, the hold budget
// and the SDK's stateless handler, for the member the gate verified (edge/access-gate.ts).

import { createMcpHandler, originValidationResponse } from "@modelcontextprotocol/server";
import { type AccessIdentity } from "../edge/access.ts";
import { MCP_BUSY } from "../edge/headers.ts";
import { type BodyHold, HOLD_WAIT_MS, holdWhile } from "../edge/hold.ts";
import { logFailure } from "../lib/log.ts";
import type { CoreDeps } from "../deps.ts";
import { buildServer } from "./server.ts";

/**
 * Browser origins allowed to call /mcp. Agents calling server to server send no Origin and pass; a browser page on
 * any other site is refused, so a signed-in owner's Access cookie cannot be ridden cross-site (CSRF). The shell's own
 * origin is not listed: no shell code calls /mcp, so a request from it is refused like any other site's, and so is
 * the opaque origin `null` (the SDK cannot parse it as an origin).
 */
const ALLOWED_ORIGIN_HOSTS = ["claude.ai", "claude.com"];

/** The body cap of /mcp: a publish's inline bytes (publish/inputs.ts PUBLISH_TOTAL_MAX_BYTES, 10 MB) as base64, plus the JSON framing. */
export const MCP_MAX_BODY_BYTES = 16 * 1024 * 1024;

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
 * base64). Three times the body covers it; a 16 MB body takes 48 MB of the budget (edge/hold.ts).
 */
export const MCP_HOLD_FACTOR = 3;

/** The hold policy of /mcp (edge/hold.ts holdWhile): the SDK reads the body while the call runs. */
const MCP_HOLD: BodyHold = { free: MCP_HOLD_FREE_BYTES, factor: MCP_HOLD_FACTOR, max: MCP_MAX_BODY_BYTES };

export async function serveMcp(request: Request, identity: AccessIdentity, deps: CoreDeps): Promise<Response> {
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
    onerror: (e) => logFailure("mcp handler", e),
  });
  const run = (req: Request) => handler.fetch(req, { authInfo: identity.authInfo });
  return (await holdWhile(request, MCP_HOLD, deps.holdWaitMs ?? HOLD_WAIT_MS, run)) ?? busy();
}

function busy(): Response {
  // JSON-RPC shape, as the SDK answers its own transport errors, so a client shows the reason.
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message: "Too many large requests at once; try again in a few seconds." },
      id: null,
    },
    { status: 503, headers: MCP_BUSY },
  );
}
