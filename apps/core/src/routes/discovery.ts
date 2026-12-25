// OAuth discovery documents on the domain, which serves /mcp (decision Q91; probe 2026-12-22). The Access application
// is scoped to the paths /mcp and /open/*, so Access answers the 401 on /mcp itself, with
// resource_metadata = https://<domain>/.well-known/cloudflare-access-protected-resource/mcp, a document Access serves
// too. The generic paths below are not in the application, so they reach the Worker; clients that guess them instead
// of reading the challenge (RFC 9728 section 3.1 and the 2025-03-26 MCP revision, which looks for the authorization
// server's metadata on the MCP server's own origin) get the same answers here.
//
// - /.well-known/oauth-protected-resource[/mcp]: the protected resource metadata (RFC 9728) of
//   https://<domain>/mcp (hosts.ts MCP_URL), whose authorization server is the Access team domain.
// - /.well-known/oauth-authorization-server: the team domain's own metadata (RFC 8414), passed through with a short
//   edge cache. A redirect would be shorter, but RFC 8414 clients are not required to follow one for metadata.
// Not served: /.well-known/openid-configuration. MCP clients look for OpenID metadata only at the authorization
// server's issuer (the team domain, which Access answers), never on the resource's host.
//
// No Access check: these are public documents. GET and HEAD only, fixed headers, nothing from the request echoed.

import { TEAM_DOMAIN_RE } from "../edge/access.ts";
import { MCP_URL } from "@kartka/site/hosts";
import { WELL_KNOWN } from "../edge/headers.ts";

const PRM_PATHS = new Set(["oauth-protected-resource", "oauth-protected-resource/mcp"]);
const AS_PATH = "oauth-authorization-server";
/** Edge and browser lifetime of the documents; the team's metadata changes only when Access changes. */
export const WELL_KNOWN_TTL_S = 5 * 60;

/** What the pass-through uses from outside; tests swap the fetch. */
export type WellKnownDeps = { fetch: (url: string, init: RequestInit) => Promise<Response> };

/**
 * The documents above, by path segments. Any other /.well-known/ path is not ours to answer: it gets the host's own
 * 404 (the shell profile on the domain).
 */
export function isWellKnownPath(segs: readonly string[]): boolean {
  if (segs[0] !== ".well-known") return false;
  const rest = segs.slice(1).join("/");
  return PRM_PATHS.has(rest) || rest === AS_PATH;
}

export function handleWellKnown(request: Request, env: { ACCESS_TEAM_DOMAIN: string }): Promise<Response> {
  return serveWellKnown(request, env, {
    // The edge keeps the team's answer for the TTL, so most requests never leave the data center.
    fetch: (url, init) => fetch(url, { ...init, cf: { cacheTtl: WELL_KNOWN_TTL_S, cacheEverything: true } }),
  });
}

export async function serveWellKnown(
  request: Request,
  env: { ACCESS_TEAM_DOMAIN: string },
  deps: WellKnownDeps,
): Promise<Response> {
  const head = request.method === "HEAD";
  const rest = new URL(request.url).pathname.slice("/.well-known/".length);
  const known = PRM_PATHS.has(rest) || rest === AS_PATH;
  if (!known) return reply(404, { error: "not_found" }, head, "no-store");
  if (request.method !== "GET" && !head) {
    const res = reply(405, { error: "method_not_allowed" }, head, "no-store");
    res.headers.set("Allow", "GET, HEAD");
    return res;
  }
  // Fail closed like edge/access.ts: a team domain of any other form would make the documents point anywhere.
  const team = env.ACCESS_TEAM_DOMAIN;
  if (!TEAM_DOMAIN_RE.test(team)) return reply(503, { error: "unavailable" }, head, "no-store");

  if (PRM_PATHS.has(rest)) {
    const doc = {
      resource: MCP_URL,
      authorization_servers: [`https://${team}`],
      bearer_methods_supported: ["header"],
    };
    return reply(200, doc, head, `public, max-age=${WELL_KNOWN_TTL_S}`);
  }

  let upstream: Response;
  try {
    upstream = await deps.fetch(`https://${team}/.well-known/${AS_PATH}`, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
    });
  } catch {
    return reply(502, { error: "unavailable" }, head, "no-store");
  }
  const doc: unknown = upstream.ok ? await upstream.json().catch(() => null) : (await upstream.body?.cancel(), null);
  // Only something shaped like authorization server metadata passes. The issuer's exact spelling is Access's (its
  // docs show it without a scheme), so it is not compared; the document comes from the team domain itself.
  if (!isMetadata(doc)) return reply(502, { error: "unavailable" }, head, "no-store");
  return reply(200, doc, head, `public, max-age=${WELL_KNOWN_TTL_S}`);
}

function isMetadata(doc: unknown): boolean {
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) return false;
  const d = doc as Record<string, unknown>;
  return typeof d["issuer"] === "string" && typeof d["token_endpoint"] === "string";
}

function reply(status: number, body: unknown, head: boolean, cache: string): Response {
  return new Response(head ? null : JSON.stringify(body), {
    status,
    headers: { ...WELL_KNOWN, "Cache-Control": cache },
  });
}
