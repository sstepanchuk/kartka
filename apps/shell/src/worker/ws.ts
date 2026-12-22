// `GET /ws/<id>` (ARCHITECTURE 5.4). The token rides in Sec-WebSocket-Protocol as ["kartka.v1", token] so it never
// appears in a URL. The HMAC is checked here, before any DO exists; the upgrade then goes to the Artifact DO as a
// fresh request built from verified claims only (contracts.ts FORWARD). A link token, an owner token or the chat
// viewer's view session (4.7). No Origin check (Q68): the explicit token decides, and no cookie rides along.

import {
  artifactStub,
  CLAIMS_HEADER,
  DO_WS_URL,
  UPGRADE_META_HEADER,
  type UpgradeMeta,
} from "@kartka/core/contracts";
import { verifySocketToken, type SocketClaims } from "@kartka/core/tokens";
import { isArtifactId } from "@kartka/proto/ids";
import { WS_SUBPROTOCOL } from "@kartka/proto/ws";
import { countryOf, text, withHeaders } from "./http.ts";

/**
 * The only request that ever enters ArtifactDO.fetch. Nothing comes from the client request: a forged
 * X-Kartka-Claims, cookies, Authorization or the token-bearing Sec-WebSocket-Protocol never reach the DO.
 */
export function buildUpgradeRequest(claims: SocketClaims, meta: UpgradeMeta): Request {
  return new Request(DO_WS_URL, {
    headers: {
      Upgrade: "websocket",
      [CLAIMS_HEADER]: JSON.stringify(claims),
      [UPGRADE_META_HEADER]: JSON.stringify(meta),
    },
  });
}

/** `["kartka.v1", token]` exactly, else null. Tokens use only `[A-Za-z0-9_.-]`, so a comma split is exact. */
export function offeredToken(header: string | null): string | null {
  const offered = (header ?? "").split(",").map((s) => s.trim());
  if (offered.length !== 2 || offered[0] !== WS_SUBPROTOCOL || offered[1] === "") return null;
  return offered[1] ?? null;
}

export async function handleWs(request: Request, env: Env, id: string): Promise<Response> {
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
    return withHeaders(text(426, "WebSocket upgrade required"));
  }
  if (request.method !== "GET") return withHeaders(text(405, "Method not allowed"));
  if (!isArtifactId(id)) return withHeaders(text(404, "Not found"));
  const token = offeredToken(request.headers.get("Sec-WebSocket-Protocol"));
  if (token === null) return withHeaders(text(400, "Bad subprotocol"));
  const claims = await verifySocketToken({ link: env.K_LINK, view: env.K_VIEW }, id, token);
  if (!claims) return withHeaders(text(401, "Unauthorized"));
  const upgrade = buildUpgradeRequest(claims, { country: countryOf(request) });
  let res: Response;
  try {
    res = await artifactStub(env.ARTIFACT, id).fetch(upgrade);
  } catch {
    return withHeaders(text(502, "Unavailable"));
  }
  // The DO's 101 carries `Sec-WebSocket-Protocol: kartka.v1` and the socket; withHeaders leaves it untouched.
  return withHeaders(res);
}
