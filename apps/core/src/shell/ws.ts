// `GET /ws/<id>` (ARCHITECTURE 5.4). The token rides in Sec-WebSocket-Protocol as ["kartka.v1", token] so it never
// appears in a URL. The HMAC is checked here, before any DO exists; the upgrade then goes to the Artifact DO as a
// fresh request built from verified claims only (contracts.ts FORWARD). A link token, an owner token or the chat
// viewer's view session (4.7). No Origin check (Q68): the explicit token decides, and no cookie rides along.
// A follow token `<A>~<root>` (4.11) takes its own branch: the MAC for A, a slot of A's link (a follow socket costs
// two DO requests), A's vouch, then the upgrade to this card with the follow claims.

import {
  artifactStub,
  CLAIMS_HEADER,
  DO_WS_URL,
  UPGRADE_META_HEADER,
  type UpgradeMeta,
} from "../contracts.ts";
import { verifySocketToken, type SocketClaims } from "../tokens.ts";
import { isArtifactId, type ArtifactId } from "@kartka/proto/ids";
import { WS_SUBPROTOCOL } from "@kartka/proto/ws";
import { RETRY_AFTER_S } from "../agent/limit.ts";
import type { FollowClaims } from "../contracts.ts";
import { followAccess, isFollowToken, refusedFollowSocket } from "./follow.ts";
import { countryOf, text, withHeaders } from "./http.ts";

/**
 * JSON with every character past ASCII written as `\uXXXX`. A header value must be ASCII, and a follow's claims hold
 * a person and two emails (4.11 item 6); the other kinds hold only ids, so their header is unchanged.
 */
export function asciiJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The only request that ever enters ArtifactDO.fetch. Nothing comes from the client request: a forged
 * X-Kartka-Claims, cookies, Authorization or the token-bearing Sec-WebSocket-Protocol never reach the DO.
 */
export function buildUpgradeRequest(claims: SocketClaims | FollowClaims, meta: UpgradeMeta): Request {
  return new Request(DO_WS_URL, {
    headers: {
      Upgrade: "websocket",
      [CLAIMS_HEADER]: asciiJson(claims),
      [UPGRADE_META_HEADER]: JSON.stringify(meta),
    },
  });
}

/** `["kartka.v1", token]` exactly, else null. Tokens use only `[A-Za-z0-9_.~-]`, so a comma split is exact. */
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
  if (isFollowToken(token)) return followWs(request, env, id, token);
  const claims = await verifySocketToken({ link: env.K_LINK, view: env.K_VIEW }, id, token);
  if (!claims) return withHeaders(text(401, "Unauthorized"));
  return upgradeTo(request, env, id, claims);
}

/** A follow socket (4.11 item 7): a bad token 401 and over A's limit 429, as for a link; any refusal `bye revoked`. */
async function followWs(request: Request, env: Env, id: ArtifactId, token: string): Promise<Response> {
  const f = await followAccess(env, id, token, { slot: true });
  if (f.ok) return upgradeTo(request, env, id, f.claims);
  switch (f.why) {
    case "bad":
      return withHeaders(text(401, "Unauthorized"));
    case "rate_limited": {
      const res = withHeaders(text(429, "Too many requests"));
      res.headers.set("Retry-After", String(RETRY_AFTER_S));
      return res;
    }
    case "refused":
      return refusedFollowSocket();
    case "unavailable":
      return withHeaders(text(502, "Unavailable"));
  }
}

/** The upgrade to the card's DO with verified claims only. */
async function upgradeTo(request: Request, env: Env, id: ArtifactId, claims: SocketClaims | FollowClaims): Promise<Response> {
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
