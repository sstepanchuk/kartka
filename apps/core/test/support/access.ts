// Shared test support (CODEMAP 8): Cloudflare Access assertions signed with the key whose JWKS the Worker fetches
// through vitest.config.ts's outboundService (`https://<team>/cdn-cgi/access/certs`, kid "e2e"). Production code
// needs no hook: a request with this header passes verifyAccess exactly as a real Access assertion does. It is the
// one Access signer of the core tests.
//
// RS256 (RSASSA-PKCS1-v1_5) is deterministic, but vitest.config.ts makes the key pair per run: a fixed `now` gives the
// same bytes within one run only. Never pin a JWT, or anything derived from it, in a golden.

import { env } from "cloudflare:workers";
import { ACCESS_JWT_HEADER } from "../../src/edge/access.ts";
import { nowSec } from "../../src/lib/time.ts";

/** The test-only binding from vitest.config.ts: the private half of the outbound JWKS, as a JWK in JSON. */
type SignerEnv = { E2E_ACCESS_KEY: string; ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string };
const signerEnv = env as unknown as SignerEnv;

/** The deployment's Access settings (wrangler.jsonc vars), for the direct handlers. */
export const ACCESS_ENV: Readonly<{ ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string }> = {
  ACCESS_TEAM_DOMAIN: signerEnv.ACCESS_TEAM_DOMAIN,
  ACCESS_AUD: signerEnv.ACCESS_AUD,
};

/** The kid of the outbound JWKS (vitest.config.ts). */
const ACCESS_KID = "e2e";

type SignOptions = {
  /** Unix seconds for `iat`; `exp` is `now + ttl`. Default: the clock now. */
  now?: number;
  /** Seconds. Default 600, as Access's own assertions are short. A negative ttl gives an expired assertion. */
  ttl?: number;
  /** Default `https://<ACCESS_TEAM_DOMAIN>`. */
  iss?: string;
  /** Default `[ACCESS_AUD]`, as Access sends it. */
  aud?: string | string[];
  /** Default "e2e". Another kid makes jose refetch the JWKS and fail. */
  kid?: string;
  /** Default "e2e-user". */
  sub?: string;
  /** Sign with a valid RSA key that is not in the JWKS: the signature check fails. */
  foreignKey?: boolean;
  /** More payload claims, after the standard ones (an `email` here overrides the argument). */
  claims?: Record<string, unknown>;
};

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" } as const;
let accessKey: Promise<CryptoKey> | null = null;
let foreignKey: Promise<CryptoKey> | null = null;

function keyOf(foreign: boolean): Promise<CryptoKey> {
  if (foreign) {
    foreignKey ??= crypto.subtle
      .generateKey({ ...RSA, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, false, [
        "sign",
        "verify",
      ])
      .then((pair) => (pair as CryptoKeyPair).privateKey);
    return foreignKey;
  }
  accessKey ??= crypto.subtle.importKey("jwk", JSON.parse(signerEnv.E2E_ACCESS_KEY) as JsonWebKey, RSA, false, [
    "sign",
  ]);
  return accessKey;
}

/**
 * An Access assertion for `email` (null: no email claim, as a service token). Header `{alg, kid, typ}`, payload
 * `{iss, aud, email, iat, exp, sub, ...claims}`, in that key order.
 */
export async function signAccess(email: string | null, opts: SignOptions = {}): Promise<string> {
  const now = opts.now ?? nowSec();
  const header = { alg: "RS256", kid: opts.kid ?? ACCESS_KID, typ: "JWT" };
  const payload: Record<string, unknown> = {
    iss: opts.iss ?? `https://${signerEnv.ACCESS_TEAM_DOMAIN}`,
    aud: opts.aud ?? [signerEnv.ACCESS_AUD],
    ...(email === null ? {} : { email }),
    iat: now,
    exp: now + (opts.ttl ?? 600),
    sub: opts.sub ?? "e2e-user",
    ...opts.claims,
  };
  const signing = `${b64url(utf8(JSON.stringify(header)))}.${b64url(utf8(JSON.stringify(payload)))}`;
  const sig = await crypto.subtle.sign(RSA, await keyOf(opts.foreignKey === true), utf8(signing));
  return `${signing}.${b64url(new Uint8Array(sig))}`;
}

/** The request header Access forwards. */
export function accessHeaders(jwt: string): Record<string, string> {
  return { [ACCESS_JWT_HEADER]: jwt };
}
