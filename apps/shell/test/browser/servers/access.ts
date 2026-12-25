// Cloudflare Access, as the probe plays it: a key pair of its own, the key set that the Worker fetches from the team's
// certs address (served by the Worker's outbound service, servers/worker.ts), and the signed assertion that Access
// adds to each request it lets through (`Cf-Access-Jwt-Assertion`, RS256, for the example config's team and aud).
// The Worker verifies it with its own code (apps/core/src/edge/access.ts); nothing here decides who passes.

import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { ACCESS } from "../harness/imports.ts";

const KID = "probe";

export class Access {
  private readonly key: KeyObject;
  /** The key set of `https://<team>/cdn-cgi/access/certs`, as JSON. */
  readonly jwks: string;
  readonly certsUrl = `https://${ACCESS.teamDomain}/cdn-cgi/access/certs`;

  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    this.key = privateKey;
    this.jwks = JSON.stringify({
      keys: [{ ...publicKey.export({ format: "jwk" }), kid: KID, alg: "RS256", use: "sig" }],
    });
  }

  /** An assertion for `email`, valid for an hour from now. */
  assertion(email: string): string {
    const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const head = b64({ alg: "RS256", kid: KID, typ: "JWT" });
    const body = b64({ iss: `https://${ACCESS.teamDomain}`, aud: [ACCESS.aud], email, iat: now, exp: now + 3600 });
    const sig = createSign("RSA-SHA256").update(`${head}.${body}`).sign(this.key).toString("base64url");
    return `${head}.${body}.${sig}`;
  }
}
