// OAuth discovery on the hosts that serve /mcp (src/wellknown.ts; decision Q91, probe 2026-12-22): Access answers
// its own challenge and document on a path-scoped application, and these generic paths reach the Worker.
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it } from "vitest";
import { ACCESS } from "../src/generated/deploy.gen.ts";
import { HOST, ORIGIN, setAliasesForTests } from "../src/hosts.ts";
import { serveWellKnown, WELL_KNOWN_TTL_S, type WellKnownDeps } from "../src/wellknown.ts";

afterEach(() => setAliasesForTests(null));

const TEAM = ACCESS.teamDomain;
/** What vitest.config.ts's outbound service answers for the team's metadata, written out here. */
const TEAM_METADATA = {
  issuer: `https://${TEAM}`,
  authorization_endpoint: `https://${TEAM}/cdn-cgi/access/oauth/authorization`,
  token_endpoint: `https://${TEAM}/cdn-cgi/access/oauth/token`,
  registration_endpoint: `https://${TEAM}/cdn-cgi/access/oauth/registration`,
  code_challenge_methods_supported: ["S256"],
};

async function at(url: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(url, init));
}

function expectDocHeaders(res: Response, cached: boolean): void {
  expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
  expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("Cache-Control")).toBe(cached ? `public, max-age=${WELL_KNOWN_TTL_S}` : "no-store");
}

describe("protected resource metadata (RFC 9728)", () => {
  it("names /mcp on the domain and the team domain as its authorization server, on both paths", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await at(`${ORIGIN.shell}${path}`);
      expect(res.status, path).toBe(200);
      expectDocHeaders(res, true);
      expect(await res.json()).toEqual({
        resource: `${ORIGIN.shell}/mcp`,
        authorization_servers: [`https://${TEAM}`],
        bearer_methods_supported: ["header"],
      });
    }
    expect(env.ACCESS_TEAM_DOMAIN).toBe(TEAM);
  });

  it("names the alias's own /mcp on an mcp alias, so an old connector URL still discovers", async () => {
    setAliasesForTests({ "mcp.kartka-old.example.net": "mcp" });
    const res = await at("https://mcp.kartka-old.example.net/.well-known/oauth-protected-resource/mcp");
    expect(res.status).toBe(200);
    expect(((await res.json()) as { resource: string }).resource).toBe("https://mcp.kartka-old.example.net/mcp");
  });

  it("answers HEAD without a body and other methods with 405", async () => {
    const head = await at(`${ORIGIN.shell}/.well-known/oauth-protected-resource`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const post = await at(`${ORIGIN.shell}/.well-known/oauth-protected-resource`, { method: "POST" });
    expect(post.status).toBe(405);
    expect(post.headers.get("Allow")).toBe("GET, HEAD");
    expectDocHeaders(post, false);
  });

  it("is not on the content host", async () => {
    const res = await at(`${ORIGIN.content}/.well-known/oauth-protected-resource`);
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Security-Policy")).toContain("sandbox");
  });
});

describe("authorization server metadata (RFC 8414)", () => {
  it("passes the team's own document through", async () => {
    const res = await at(`${ORIGIN.shell}/.well-known/oauth-authorization-server`);
    expect(res.status).toBe(200);
    expectDocHeaders(res, true);
    expect(await res.json()).toEqual(TEAM_METADATA);
  });

  function deps(answer: () => Promise<Response>): WellKnownDeps & { urls: string[]; inits: RequestInit[] } {
    const urls: string[] = [];
    const inits: RequestInit[] = [];
    return {
      urls,
      inits,
      fetch: (url, init) => {
        urls.push(url);
        inits.push(init);
        return answer();
      },
    };
  }
  const req = (method = "GET"): Request => new Request(`${ORIGIN.shell}/.well-known/oauth-authorization-server`, { method });
  const ENV = { ACCESS_TEAM_DOMAIN: TEAM };

  it("asks only the team domain, never follows a redirect, and passes nothing from the request", async () => {
    const d = deps(async () => Response.json(TEAM_METADATA));
    const res = await serveWellKnown(req(), ENV, HOST.shell, d);
    expect(res.status).toBe(200);
    expect(d.urls).toEqual([`https://${TEAM}/.well-known/oauth-authorization-server`]);
    expect(d.inits[0]?.redirect).toBe("manual");
    expect(d.inits[0]?.method).toBe("GET");
  });

  it("answers 502 for a failed, redirected or malformed upstream, and 503 for a bad team domain, never cached", async () => {
    for (const answer of [
      async () => new Response("down", { status: 500 }),
      async () => new Response(null, { status: 302, headers: { Location: "https://evil.example/" } }),
      async () => new Response("not json"),
      async () => Response.json({ issuer: TEAM }),
      async () => Response.json([TEAM_METADATA]),
      async () => {
        throw new Error("network");
      },
    ]) {
      const res = await serveWellKnown(req(), ENV, HOST.shell, deps(answer));
      expect(res.status).toBe(502);
      expectDocHeaders(res, false);
    }
    const d = deps(async () => Response.json(TEAM_METADATA));
    for (const team of ["", "evil.example", `${TEAM}.evil.example`, "x.cloudflareaccess.com/"]) {
      const res = await serveWellKnown(req(), { ACCESS_TEAM_DOMAIN: team }, HOST.shell, d);
      expect(res.status, team).toBe(503);
    }
    expect(d.urls).toEqual([]);
  });

  it("is a public document: no Access check, and HEAD has no body", async () => {
    const d = deps(async () => Response.json(TEAM_METADATA));
    const head = await serveWellKnown(req("HEAD"), ENV, HOST.shell, d);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });
});
