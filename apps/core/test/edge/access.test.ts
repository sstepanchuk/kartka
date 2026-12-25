// edge/access.ts (ARCHITECTURE 3.1, 4.5, 10.2.5): the Access assertion, verified fail closed: RS256 from the team's
// JWKS, the issuer, the audience, the expiry and a string email (normalized).
import { describe, expect, it } from "vitest";
import { verifyAccess } from "../../src/edge/access.ts";
import { handleAccessGate } from "../../src/edge/access-gate.ts";
import { MCP_URL, McpClient } from "../support/mcp.ts";
import { ACCESS_ENV, signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";

function get(url: string, jwt: string | null): Request {
  return new Request(url, { headers: jwt === null ? {} : { "Cf-Access-Jwt-Assertion": jwt } });
}

describe("Access JWT", () => {
  it("rejects expired, wrong audience, wrong issuer, foreign key, missing email and garbage", async () => {
    const email = "owner@example.com";
    const bad = [
      await signAccess(email, { ttl: -60 }),
      await signAccess(email, { aud: "b".repeat(64) }),
      await signAccess(email, { iss: "https://other-team.cloudflareaccess.com" }),
      await signAccess(email, { iss: ACCESS_ENV.ACCESS_TEAM_DOMAIN }),
      await signAccess(email, { foreignKey: true }),
      await signAccess(null, { sub: "service-token" }),
      await signAccess(null, { claims: { email: 42 } }),
      "not.a.jwt",
    ];
    for (const jwt of bad) {
      expect(await verifyAccess(get(MCP_URL, jwt), ACCESS_ENV)).toBeNull();
      const res = await handleAccessGate(new McpClient(jwt).request("tools/list", {}), ACCESS_ENV, realDeps());
      expect(res.status).toBe(401);
    }
  });

  it("fails closed without a configured audience or team domain", async () => {
    const jwt = await signAccess("owner@example.com", { aud: "" });
    expect(await verifyAccess(get(MCP_URL, jwt), { ...ACCESS_ENV, ACCESS_AUD: "" })).toBeNull();
    const ok = await signAccess("owner@example.com");
    expect(await verifyAccess(get(MCP_URL, ok), { ...ACCESS_ENV, ACCESS_TEAM_DOMAIN: "evil.example" })).toBeNull();
  });

  it("accepts a valid assertion and normalizes the email", async () => {
    const jwt = await signAccess("  Owner@Example.COM ");
    const id = await verifyAccess(get(MCP_URL, jwt), ACCESS_ENV);
    expect(id?.caller).toEqual({ kind: "member", email: "owner@example.com" });
    expect(id?.authInfo.extra?.["email"]).toBe("owner@example.com");
    expect(typeof id?.authInfo.expiresAt).toBe("number");
  });
});
