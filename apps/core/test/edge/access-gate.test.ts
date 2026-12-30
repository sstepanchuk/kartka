// edge/access-gate.ts (ARCHITECTURE 3.1, 4.4, 8): `/mcp` and `/open/<id>` behind Cloudflare Access. The assertion
// comes first, on every path, before any routing; then the Host; then `/mcp` goes to the MCP transport and `/open/<id>`
// to the owner route; any other path is 404 without a DO.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ArtifactId } from "@kartka/proto/ids";
import { HOST, ORIGIN } from "@kartka/site/hosts";
import { handleAccessGate } from "../../src/edge/access-gate.ts";
import { mintLinkToken } from "../../src/tokens/mac.ts";
import { MCP_URL, McpClient, viaHandler } from "../support/mcp.ts";
import { PAGE } from "../support/seed.ts";
import { ACCESS_ENV, signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";

function get(url: string, jwt: string | null): Request {
  return new Request(url, { headers: jwt === null ? {} : { "Cf-Access-Jwt-Assertion": jwt } });
}

describe("Access JWT", () => {
  const paths = [
    MCP_URL,
    `${ORIGIN.shell}/open/abc123def456`,
    `${ORIGIN.shell}/invite/abc123def456/AAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA`,
    `${ORIGIN.shell}/nowhere`,
  ];

  it("is required on every path, before routing", async () => {
    for (const url of paths) {
      const res = await handleAccessGate(get(url, null), ACCESS_ENV, realDeps());
      expect(res.status, url).toBe(401);
      // Access sends the OAuth challenge itself; the origin must not add a second one.
      expect(res.headers.get("WWW-Authenticate")).toBeNull();
    }
    const post = await handleAccessGate(new McpClient(null).request("tools/list", {}), ACCESS_ENV, realDeps());
    expect(post.status).toBe(401);
  });

  it("the deployed Worker answers 401 without an assertion on /mcp", async () => {
    const res = await exports.default.fetch(new McpClient(null).request("tools/list", {}));
    expect(res.status).toBe(401);
    await res.body?.cancel();
    expect(new URL(MCP_URL).hostname).toBe(HOST.shell);
  });
});

describe("the Host", () => {
  let jwt: string;
  beforeAll(async () => {
    jwt = await signAccess("transport@example.com");
  });

  it("serves /mcp on the domain only, under its own Host (item B1: there are no aliases)", async () => {
    const at = (url: string, host?: string): Request => {
      const r = new McpClient(jwt).request("tools/list", {});
      const headers = new Headers(r.headers);
      if (host !== undefined) headers.set("Host", host);
      return new Request(url, { method: "POST", headers, body: r.body });
    };
    for (const [url, want] of [
      [`${ORIGIN.shell}/mcp`, 200],
      ["https://mcp.old.example.net/mcp", 404],
      ["https://img.old.example.net/mcp", 404],
      [`${ORIGIN.content}/mcp`, 404],
      ["https://evil.example/mcp", 404],
    ] as const) {
      const res = await handleAccessGate(at(url), ACCESS_ENV, realDeps());
      expect(res.status, url).toBe(want);
      await res.body?.cancel();
    }
    // A Host header that disagrees with the routed host is refused; the same host with a port or in capitals is not.
    for (const [host, want] of [
      ["mcp.old.example.net", 404],
      [`${HOST.shell}:443`, 200],
      [HOST.shell.toUpperCase(), 200],
    ] as const) {
      const res = await handleAccessGate(at(`${ORIGIN.shell}/mcp`, host), ACCESS_ENV, realDeps());
      expect(res.status, host).toBe(want);
      await res.body?.cancel();
    }
  });
});

describe("other paths", () => {
  let owner: McpClient;
  let ownerJwt: string;
  let strangerJwt: string;
  let id: ArtifactId;

  beforeAll(async () => {
    ownerJwt = await signAccess("open-owner@example.com");
    strangerJwt = await signAccess("stranger@example.com");
    owner = new McpClient(ownerJwt, { transport: viaHandler(realDeps()) });
    const pub = await owner.ok("kartka_publish", { title: "Open me", files: [{ path: "index.html", text: PAGE }] });
    id = pub["id"] as ArtifactId;
    expect(pub["open_url"]).toBe(`${ORIGIN.shell}/open-me-${id}`);
  });

  it("/invite/... is 404 without touching a DO: members are added by email (member)", async () => {
    const token = await mintLinkToken(env.K_LINK, id, "Inv1te00" as never);
    const throwing = realDeps({
      artifact: () => {
        throw new Error("an /invite path must not touch a DO");
      },
    });
    for (const t of [token, "Inv1te00.AAAAAAAAAAAAAAAAAAAAAA"]) {
      const res = await handleAccessGate(get(`${ORIGIN.shell}/invite/${id}/${t}`, strangerJwt), ACCESS_ENV, throwing);
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      await res.body?.cancel();
    }
  });

  it("the deployed Worker checks the team's JWKS and its own audience (no test hook)", async () => {
    // The Worker fetches https://<team>/cdn-cgi/access/certs as in production (vitest.config.ts answers it), and
    // reads ACCESS_AUD from its own vars: an assertion for another audience, or signed with a key outside the set,
    // is refused.
    const ok = await exports.default.fetch(new McpClient(await signAccess("x@example.com")).request("tools/list", {}));
    expect(ok.status).toBe(200);
    await ok.body?.cancel();
    for (const jwt of [
      await signAccess("x@example.com", { aud: "b".repeat(64) }),
      await signAccess("x@example.com", { foreignKey: true }),
    ]) {
      const res = await exports.default.fetch(new McpClient(jwt).request("tools/list", {}));
      expect(res.status).toBe(401);
      await res.body?.cancel();
    }
    expect(ACCESS_ENV.ACCESS_AUD).toBe(env.ACCESS_AUD);
  });
});
