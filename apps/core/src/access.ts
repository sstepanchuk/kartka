// Cloudflare Access on /mcp and /open/* (ARCHITECTURE 3.1, 4.5, 10.2.5): one application scoped to those paths
// (Q91). Access answers unauthenticated clients itself (401 + WWW-Authenticate for Managed OAuth, the login page for
// browsers); this module only re-checks the signed assertion Access forwards, and fails closed on anything it cannot
// verify. An mcp alias host works only when the same application (the same AUD) covers its two paths too.

import type { AuthInfo } from "@modelcontextprotocol/server";
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { MemberCaller } from "./contracts.ts";

export const ACCESS_JWT_HEADER = "Cf-Access-Jwt-Assertion";

/** Who Access let in: the normalized email as a `MemberCaller`, plus the SDK's pass-through auth record. */
export type AccessIdentity = { caller: MemberCaller; authInfo: AuthInfo };

type AccessConfig = { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string };

// Per-isolate: jose caches fetched keys inside the set and refetches on an unknown `kid` (keys rotate every
// 6 weeks), so one set per team domain lives as long as the isolate. The keys are kept 12 hours, not jose's
// 10 minutes, so a refetch rarely blocks a request; a new `kid` still fetches at once (7.1).
const JWKS_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const remoteSets = new Map<string, JWTVerifyGetKey>();
let injectedKeys: JWTVerifyGetKey | null = null;

/** Test hook: verify against a local key set instead of the team's JWKS. `null` restores the remote set. */
export function setAccessKeysForTests(keys: JWTVerifyGetKey | null): void {
  injectedKeys = keys;
}

function keySource(teamDomain: string): JWTVerifyGetKey {
  if (injectedKeys) return injectedKeys;
  let set = remoteSets.get(teamDomain);
  if (!set) {
    set = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`), { cacheMaxAge: JWKS_MAX_AGE_MS });
    remoteSets.set(teamDomain, set);
  }
  return set;
}

// The var is a bare hostname (wrangler.jsonc); anything else would make the issuer check meaningless.
export const TEAM_DOMAIN_RE = /^[a-z0-9-]+\.cloudflareaccess\.com$/;

/** Lowercase and trimmed, the only form that reaches a DO (MODULES 0). */
export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * Verifies the Access assertion on a request: RS256 signature from the team's JWKS, `iss` =
 * `https://<ACCESS_TEAM_DOMAIN>`, `aud` contains ACCESS_AUD, not expired, and a string `email` claim (service
 * tokens carry none and are not supported in v1, 4.5). Returns null on any failure.
 */
export async function verifyAccess(request: Request, env: AccessConfig): Promise<AccessIdentity | null> {
  const token = request.headers.get(ACCESS_JWT_HEADER);
  if (!token || !env.ACCESS_AUD || !TEAM_DOMAIN_RE.test(env.ACCESS_TEAM_DOMAIN)) return null;
  try {
    const { payload } = await jwtVerify(token, keySource(env.ACCESS_TEAM_DOMAIN), {
      issuer: `https://${env.ACCESS_TEAM_DOMAIN}`,
      audience: env.ACCESS_AUD,
      algorithms: ["RS256"],
      requiredClaims: ["exp"],
    });
    const raw = payload["email"];
    if (typeof raw !== "string") return null;
    const email = normalizeEmail(raw);
    if (!email.includes("@") || email.length > 254) return null;
    const authInfo: AuthInfo = { token, clientId: email, scopes: [], extra: { email } };
    if (typeof payload.exp === "number") authInfo.expiresAt = payload.exp;
    return { caller: { kind: "member", email }, authInfo };
  } catch {
    return null;
  }
}
