// routes/owner/page.ts (ARCHITECTURE 4.4, 8, 9.14; decisions 118, 120): `/open/<id>[?via=<A>]` behind the Access
// gate: the shell page for a member, the shell's token request, the via rules, and the plain 404 for everyone else.
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ArtifactId } from "@kartka/proto/ids";
import { SHELL_HEADERS } from "../../../src/generated/deploy.gen.ts";
import { ORIGIN } from "@kartka/site/hosts";
import { handleAccessGate } from "../../../src/edge/access-gate.ts";
import { verifyOwnerToken } from "../../../src/tokens/mac.ts";
import { McpClient, viaHandler } from "../../support/mcp.ts";
import { PAGE } from "../../support/seed.ts";
import { ACCESS_ENV, signAccess } from "../../support/access.ts";
import { realDeps } from "../../support/deps.ts";

function get(url: string, jwt: string | null): Request {
  return new Request(url, { headers: jwt === null ? {} : { "Cf-Access-Jwt-Assertion": jwt } });
}

describe("owner routes", () => {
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
    expect(pub["open_url"]).toBe(`${ORIGIN.shell}/open/${id}`);
  });

  /** The shell's own token request (decision 118): the same URL, the custom header, from the shell's origin. */
  const TOKEN_ASK = { "Kartka-Request": "owner-token", "Sec-Fetch-Site": "same-origin" };
  const ask = (url: string, jwt: string, headers: Record<string, string> = TOKEN_ASK, method = "GET"): Request =>
    new Request(url, { method, headers: { "Cf-Access-Jwt-Assertion": jwt, ...headers } });
  /** Deps that record the id of every Artifact DO asked. */
  const counted = (): ReturnType<typeof realDeps> & { asked: string[] } => {
    const asked: string[] = [];
    const base = realDeps();
    return Object.assign(base, { asked, artifact: (x: ArtifactId) => (asked.push(x), realDeps().artifact(x)) });
  };
  const isOwnerTokenLike = /o[A-Za-z0-9_-]{8}\.[0-9]+\.[A-Za-z0-9_-]{22}/;

  it("/open serves a member the shell page itself: 200, the shell profile, no-store, no agents line, no token in its bytes", async () => {
    const shell = await (await env.ASSETS.fetch(new Request(`${ORIGIN.shell}/`))).text();
    for (const method of ["GET", "HEAD"]) {
      const deps = counted();
      const res = await handleAccessGate(
        new Request(`${ORIGIN.shell}/open/${id}`, { method, headers: { "Cf-Access-Jwt-Assertion": ownerJwt } }),
        ACCESS_ENV,
        deps,
      );
      expect(res.status, method).toBe(200);
      expect(res.headers.get("Location")).toBeNull();
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("ETag")).toBeNull();
      expect(res.headers.get("Last-Modified")).toBeNull();
      expect(res.headers.get("Vary")).toBe("Kartka-Request");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      for (const [k, v] of Object.entries(SHELL_HEADERS)) expect(res.headers.get(k), k).toBe(v);
      expect(deps.asked).toEqual([id]);
      const body = await res.text();
      if (method === "HEAD") {
        expect(body).toBe("");
        continue;
      }
      expect(res.headers.get("Content-Type")).toMatch(/^text\/html/);
      expect(body).toContain('<script type="module" src="/shell.js"></script>');
      expect(shell).toContain("For agents");
      expect(body).not.toContain("For agents");
      expect(body).not.toMatch(isOwnerTokenLike);
      for (const [k, v] of res.headers) expect(v, k).not.toMatch(isOwnerTokenLike);
    }
  });

  it("the shell's token request gets a 12 h owner token of this member: JSON, no-store, no CORS, one DO request", async () => {
    const deps = counted();
    const res = await handleAccessGate(ask(`${ORIGIN.shell}/open/${id}`, ownerJwt), ACCESS_ENV, deps);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/json; charset=utf-8");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Vary")).toBe("Kartka-Request");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(deps.asked).toEqual([id]);
    const body = (await res.json()) as Record<string, unknown>;
    expect(Object.keys(body)).toEqual(["token"]);
    const claims = await verifyOwnerToken(env.K_LINK, id, String(body["token"]));
    expect(claims?.kind).toBe("owner");
    const member = await realDeps().artifact(id).getMemberByEmail("open-owner@example.com");
    expect(claims?.mid).toBe(member?.mid);
    const ttl = (claims?.exp ?? 0) - Math.floor(Date.now() / 1000);
    expect(ttl).toBeGreaterThan(12 * 3600 - 60);
    expect(ttl).toBeLessThanOrEqual(12 * 3600);
    const head = await handleAccessGate(
      ask(`${ORIGIN.shell}/open/${id}`, ownerJwt, TOKEN_ASK, "HEAD"),
      ACCESS_ENV,
      realDeps(),
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
  });

  it("the token request with no Sec-Fetch-Site (Safari before 16.4) passes; another Origin does not", async () => {
    const ok = await handleAccessGate(
      ask(`${ORIGIN.shell}/open/${id}`, ownerJwt, { "Kartka-Request": "owner-token" }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(ok.status).toBe(200);
    const same = await handleAccessGate(
      ask(`${ORIGIN.shell}/open/${id}`, ownerJwt, { "Kartka-Request": "owner-token", Origin: ORIGIN.shell }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(same.status).toBe(200);
    for (const origin of [ORIGIN.content, "https://evil.example", "null"]) {
      const deps = counted();
      const res = await handleAccessGate(
        ask(`${ORIGIN.shell}/open/${id}`, ownerJwt, { "Kartka-Request": "owner-token", Origin: origin }),
        ACCESS_ENV,
        deps,
      );
      expect(res.status, origin).toBe(404);
      expect(await res.text()).not.toMatch(isOwnerTokenLike);
      expect(deps.asked).toEqual([]);
    }
  });

  it("the token request from another site, a frame of u.<domain>, or another Sec-Fetch-Site value is 404, with no DO", async () => {
    const asks: Record<string, string>[] = [
      { "Kartka-Request": "owner-token", "Sec-Fetch-Site": "same-origin", Origin: "https://evil.example" },
      { "Kartka-Request": "owner-token", "Sec-Fetch-Site": "same-site" },
      { "Kartka-Request": "owner-token", "Sec-Fetch-Site": "cross-site" },
      { "Kartka-Request": "owner-token", "Sec-Fetch-Site": "none" },
      { "Kartka-Request": "1", "Sec-Fetch-Site": "same-origin" },
      { "Kartka-Request": "", "Sec-Fetch-Site": "same-origin" },
    ];
    for (const headers of asks) {
      const deps = counted();
      const res = await handleAccessGate(ask(`${ORIGIN.shell}/open/${id}`, ownerJwt, headers), ACCESS_ENV, deps);
      expect(res.status, JSON.stringify(headers)).toBe(404);
      expect(await res.text()).not.toMatch(isOwnerTokenLike);
      expect(deps.asked).toEqual([]);
    }
  });

  describe("?via=<A>: card B opened through card A", () => {
    let b: ArtifactId;
    let editorJwt: string;

    beforeAll(async () => {
      // B belongs to another author: open-owner@ is a member of A only, b-author@ of B only.
      editorJwt = await signAccess("b-author@example.com");
      const pub = await new McpClient(editorJwt, { transport: viaHandler(realDeps()) }).ok("kartka_publish", {
        title: "B",
        files: [{ path: "index.html", text: PAGE }],
      });
      b = pub["id"] as ArtifactId;
    });

    it("a member of A gets the page and the follow token <A>~<owner token of A>, with no DO request to B", async () => {
      const page = counted();
      const res = await handleAccessGate(get(`${ORIGIN.shell}/open/${b}?via=${id}`, ownerJwt), ACCESS_ENV, page);
      expect(res.status).toBe(200);
      expect(await res.text()).not.toMatch(isOwnerTokenLike);
      expect(page.asked).toEqual([id]);
      const deps = counted();
      // Other parameters are ignored, as a messenger may add its own.
      const tok = await handleAccessGate(
        ask(`${ORIGIN.shell}/open/${b}?fbclid=x&via=${id}`, ownerJwt),
        ACCESS_ENV,
        deps,
      );
      expect(tok.status).toBe(200);
      expect(deps.asked).toEqual([id]);
      const token = String(((await tok.json()) as Record<string, unknown>)["token"]);
      expect(token.startsWith(`${id}~`)).toBe(true);
      expect((await verifyOwnerToken(env.K_LINK, id, token.slice(13)))?.kind).toBe("owner");
    });

    it("a member of B who is not a member of A is sent to /open/<B> (Q5 a); a member of neither gets 404", async () => {
      const deps = counted();
      const res = await handleAccessGate(get(`${ORIGIN.shell}/open/${b}?via=${id}`, editorJwt), ACCESS_ENV, deps);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(`${ORIGIN.shell}/open/${b}`);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      // Every answer of /open severs a cross-origin opener, the 302 and the 404 too.
      expect(res.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
      expect(deps.asked).toEqual([id, b]);
      // The token request never redirects: the page that asks was served for this root.
      const tok = await handleAccessGate(ask(`${ORIGIN.shell}/open/${b}?via=${id}`, editorJwt), ACCESS_ENV, realDeps());
      expect(tok.status).toBe(404);
      for (const req of [
        get(`${ORIGIN.shell}/open/${b}?via=${id}`, strangerJwt),
        ask(`${ORIGIN.shell}/open/${b}?via=${id}`, strangerJwt),
      ]) {
        const r = await handleAccessGate(req, ACCESS_ENV, realDeps());
        expect(r.status).toBe(404);
        expect(r.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
        await r.body?.cancel();
      }
    });

    it("a bad via is 404 with no DO: two of them, via = id, not an id", async () => {
      for (const q of [`?via=${id}&via=${id}`, `?via=${b}`, "?via=NOT-AN-ID", "?via=", `?via=${id.toUpperCase()}`]) {
        for (const req of [
          get(`${ORIGIN.shell}/open/${b}${q}`, ownerJwt),
          ask(`${ORIGIN.shell}/open/${b}${q}`, ownerJwt),
        ]) {
          const deps = counted();
          const res = await handleAccessGate(req, ACCESS_ENV, deps);
          expect(res.status, q).toBe(404);
          expect(deps.asked, q).toEqual([]);
          await res.body?.cancel();
        }
      }
    });
  });

  it("/open on another host is 404 and mints nothing (item B1: there are no aliases)", async () => {
    const jwt = await signAccess("open-owner@example.com");
    for (const headers of [{ "Cf-Access-Jwt-Assertion": jwt }, { "Cf-Access-Jwt-Assertion": jwt, ...TOKEN_ASK }]) {
      const res = await exports.default.fetch(
        new Request(`https://mcp.kartka-old.example.net/open/${id}`, { headers, redirect: "manual" }),
      );
      expect(res.status).toBe(404);
      expect(res.headers.get("Location")).toBeNull();
      await res.body?.cancel();
    }
  });

  it("/open answers 404 to a non-member, an unknown artifact and a bad id", async () => {
    for (const url of [
      `${ORIGIN.shell}/open/${id}`,
      `${ORIGIN.shell}/open/zzzzzzzzzzzz`,
      `${ORIGIN.shell}/open/NOT-AN-ID`,
    ]) {
      for (const req of [get(url, strangerJwt), ask(url, strangerJwt)]) {
        const res = await handleAccessGate(req, ACCESS_ENV, realDeps());
        expect(res.status, url).toBe(404);
        await res.body?.cancel();
      }
    }
  });
});
