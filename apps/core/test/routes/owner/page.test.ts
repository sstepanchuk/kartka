// routes/owner/page.ts (ARCHITECTURE 4.4, 8, 9.14, 9.17; decisions 118, 120, 128): `/open/<id>[?via=<A>]` behind the
// Access gate: the redirect of a member to the signed-in address, the shell's token request, the via rules, and the
// plain 404 for everyone else. The signed-in address itself (core index.ts cardPage) is the shell, with no gate.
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
    expect(pub["open_url"]).toBe(`${ORIGIN.shell}/open-me-${id}`);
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

  it("/open sends a member to the signed-in address: 302, no-store, from parsed parts, one DO request, no token", async () => {
    for (const method of ["GET", "HEAD"]) {
      const deps = counted();
      const res = await handleAccessGate(
        new Request(`${ORIGIN.shell}/open/${id}`, { method, headers: { "Cf-Access-Jwt-Assertion": ownerJwt } }),
        ACCESS_ENV,
        deps,
      );
      expect(res.status, method).toBe(302);
      expect(res.headers.get("Location")).toBe(`${ORIGIN.shell}/open-me-${id}`);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Vary")).toBe("Kartka-Request");
      expect(res.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(deps.asked).toEqual([id]);
      expect(await res.text()).toBe("");
      for (const [k, v] of res.headers) expect(v, k).not.toMatch(isOwnerTokenLike);
    }
  });

  it("/open?at=<place> carries the place into the path in its canonical path form; a bad or doubled `at` is dropped", async () => {
    for (const [q, to] of [
      ["?at=answers%2Fweek-2", `/open-me-${id}/answers/week-2`],
      ["?at=answers/week-2/", `/open-me-${id}/answers/week-2/`],
      // The path form keeps the escapes that the page wrote (decision 128): R%26D is not R&D.
      ["?at=tag%3DR%2526D", `/open-me-${id}/tag=R%26D`],
      ["?at=tag%3DR%26D", `/open-me-${id}/tag=R&D`],
      ["?at=!/items%253Fid%3D3", `/open-me-${id}/!/items%3Fid=3`],
      ["?at=%D1%84%D0%BE%D1%82%D0%BE", `/open-me-${id}/%D1%84%D0%BE%D1%82%D0%BE`],
      ["?at=index.md", `/open-me-${id}/_/index.md`],
      ["?at=a~b&utm=1", `/open-me-${id}/a~b`],
      ["?at=%3Cb%3E", `/open-me-${id}`],
      ["?at=..%2Fx", `/open-me-${id}`],
      // An encoded slash is never a place segment (proto place.ts): dropped.
      ["?at=a%252Fb", `/open-me-${id}`],
      ["?at=a&at=b", `/open-me-${id}`],
      ["?at=", `/open-me-${id}`],
      [`?at=${"a".repeat(600)}`, `/open-me-${id}`],
      ["?at=https://evil.example/", `/open-me-${id}`],
    ] as const) {
      const res = await handleAccessGate(get(`${ORIGIN.shell}/open/${id}${q}`, ownerJwt), ACCESS_ENV, realDeps());
      expect(res.status, q).toBe(302);
      expect(res.headers.get("Location"), q).toBe(`${ORIGIN.shell}${to}`);
    }
  });

  it("the signed-in address is the shell itself, with no gate, no DO and no agents line; another method is 405", async () => {
    const shell = await (await env.ASSETS.fetch(new Request(`${ORIGIN.shell}/`))).text();
    for (const path of [
      `/open-me-${id}`,
      `/${id}`,
      `/old-title-${id}/answers/week-2`,
      `/${id}?via=zzzzzzzzzzzz`,
      // The place `index.md` behind the escape segment, not the text view of a token `_`.
      `/open-me-${id}/_/index.md`,
    ]) {
      const res = await exports.default.fetch(new Request(`${ORIGIN.shell}${path}`, { redirect: "manual" }));
      expect(res.status, path).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      for (const [k, v] of Object.entries(SHELL_HEADERS)) expect(res.headers.get(k), k).toBe(v);
      const body = await res.text();
      expect(body).toContain('<script type="module" src="/shell.js"></script>');
      expect(shell).toContain("For agents");
      expect(body).not.toContain("For agents");
    }
    const post = await exports.default.fetch(new Request(`${ORIGIN.shell}/${id}`, { method: "POST" }));
    expect(post.status).toBe(405);
    await post.body?.cancel();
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
    // The title and its slug come with the token (decision 128): the shell fixes the slug and words the copy toast.
    expect(Object.keys(body)).toEqual(["token", "title", "slug"]);
    expect([body["title"], body["slug"]]).toEqual(["Open me", "open-me"]);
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

    it("a member of A goes to /<B>?via=<A> with no slug and gets the follow token <A>~<owner token of A>, with no DO request to B", async () => {
      const page = counted();
      const res = await handleAccessGate(
        get(`${ORIGIN.shell}/open/${b}?via=${id}&at=step-2`, ownerJwt),
        ACCESS_ENV,
        page,
      );
      expect(res.status).toBe(302);
      // B's title would cost a request to B, and the person may not be a member of B: no slug (decision 128).
      expect(res.headers.get("Location")).toBe(`${ORIGIN.shell}/${b}/step-2?via=${id}`);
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
      // No title of B through A.
      expect(
        Object.keys(
          (await (
            await handleAccessGate(ask(`${ORIGIN.shell}/open/${b}?via=${id}`, ownerJwt), ACCESS_ENV, realDeps())
          ).json()) as object,
        ),
      ).toEqual(["token"]);
      expect((await verifyOwnerToken(env.K_LINK, id, token.slice(13)))?.kind).toBe("owner");
    });

    it("a member of B who is not a member of A is sent to B's own address (Q5 a); a member of neither gets 404", async () => {
      const deps = counted();
      const res = await handleAccessGate(get(`${ORIGIN.shell}/open/${b}?via=${id}`, editorJwt), ACCESS_ENV, deps);
      expect(res.status).toBe(302);
      expect(res.headers.get("Location")).toBe(`${ORIGIN.shell}/b-${b}`);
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
