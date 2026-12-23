// The Host gate of the one Worker (src/index.ts; decisions Q92-Q97): every route shape on every host. The domain
// serves the shell, its code routes, /mcp, /open and the OAuth documents; u.<domain> serves agent content and the
// image proxy under /img/, and every reply there carries a sandbox CSP and nosniff; alias hosts serve only what the
// host they replace served; any other host is 404. Per-route behaviour is tested by each module.
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { newLinkId } from "@kartka/proto/ids";
import { afterEach, describe, expect, it } from "vitest";
import { AGENT_VARY } from "../src/agent/detect.ts";
import { agentsLine } from "../src/agent/hint.ts";
import { TEXT_VIEW_HEADERS } from "../src/agent/route.ts";
import { handleContentHost } from "../src/content.ts";
import { SHELL_HEADERS, ZONE } from "../src/generated/deploy.gen.ts";
import { HOST, imageUrl, ORIGIN, setAliasesForTests, shellUrl } from "../src/hosts.ts";
import { imageMac } from "../src/images/sign.ts";
import { mintContentToken, mintLinkToken } from "../src/tokens.ts";

const ID = "abc123def456";
const MCP_ALIAS = "mcp.kartka-old.example.net";
const IMG_ALIAS = "img.kartka-old.example.net";
const LINK = await mintLinkToken(env.K_LINK, ID as never, "Ab3_x-Z9" as never);
const CT = (await mintContentToken(env.K_CONTENT, ID as never, "v1-aaaaaaaa" as never)).token;
/** A validly signed proxy path of this file's own (the proxy caches by image, so no other test file shares it). */
const SIGNED_URL = "https://pics.routing.test/r.png";
const SIGNED = new URL(imageUrl(await imageMac(env.K_IMAGE, SIGNED_URL), SIGNED_URL)).pathname;
/** The same image in the old image host's shape: `/<mac>/<b64url>`. */
const SIGNED_LEGACY = SIGNED.slice("/img".length);

afterEach(() => setAliasesForTests(null));

function withAliases(): void {
  setAliasesForTests({ [MCP_ALIAS]: "mcp", [IMG_ALIAS]: "images" });
}

type Got = { status: number; headers: Headers; body: string };

/** What a browser sends on a navigation: the one signal that keeps the shell on a share URL (9.10 step 1). */
const NAVIGATE = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
/** The static agents line of `/`; a link page carries its own line instead (9.10 step 8). */
const STATIC_LINE = "For agents: add index.md to this address for a text view, or data.json for the data as JSON";

async function fetchAt(host: string, path: string, init: RequestInit = {}): Promise<Got> {
  // `manual`: a redirect is an answer to see, not one to follow.
  const res = await exports.default.fetch(new Request(`https://${host}${path}`, { redirect: "manual", ...init }));
  if (res.webSocket) {
    res.webSocket.accept();
    res.webSocket.close(1000);
  }
  const body = init.method === "HEAD" ? "" : await res.text();
  return { status: res.status, headers: res.headers, body };
}

/** Every path shape any host answers, plus a few that none does. */
const SHAPES = [
  "/",
  "/index.html",
  "/shell.js",
  "/shell.css",
  "/_headers",
  `/${ID}/${LINK}/`,
  `/${ID}/${LINK}`,
  `/${ID}/${LINK}/data.json`,
  `/${ID}/${LINK}/index.md`,
  `/ws/${ID}`,
  `/api/${ID}/files`,
  `/up/${"A".repeat(40)}`,
  "/mcp",
  "/mcp/",
  `/open/${ID}`,
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/.well-known/openid-configuration",
  "/img",
  "/img/",
  "/img/bad",
  SIGNED,
  SIGNED_LEGACY,
  `/${ID}/${CT}/v1-aaaaaaaa/index.html`,
  "/a/b/c/d/e",
] as const;

const METHODS = ["GET", "HEAD", "POST", "OPTIONS"] as const;

describe("the shell host (the domain)", () => {
  it("serves the shell page with 200 and the whole shell profile on /<id>/<token>/, with or without the slash", async () => {
    const index = await fetchAt(HOST.shell, "/");
    expect(index.status).toBe(200);
    expect(index.body).toContain('<script type="module" src="/shell.js"></script>');
    expect(index.body).toContain(STATIC_LINE);
    const owner = `o${"M".repeat(8)}.1.${"A".repeat(22)}`;
    for (const [path, token] of [[`/${ID}/${LINK}/`, LINK], [`/${ID}/${LINK}`, LINK], [`/${ID}/${owner}/`, owner]] as const) {
      const page = await fetchAt(HOST.shell, path, { headers: NAVIGATE });
      expect(page.status, path).toBe(200);
      // The same file; only the agents line names this link's absolute URLs.
      const share = shellUrl(ID as never, token);
      expect(page.body, path).toBe(index.body.replace(STATIC_LINE, agentsLine({ share, view: `${share}index.md`, dataJson: `${share}data.json` })));
      expect(page.headers.get("Content-Type"), path).toMatch(/^text\/html/);
      expect(page.headers.get("Vary"), path).toBe(AGENT_VARY);
      for (const [k, v] of Object.entries(SHELL_HEADERS)) expect(page.headers.get(k), `${path} ${k}`).toBe(v);
    }
    const head = await fetchAt(HOST.shell, `/${ID}/${LINK}/`, { method: "HEAD", headers: NAVIGATE });
    expect(head.status).toBe(200);
  });

  it("negotiates /<id>/<token>/: a client without a user agent gets the text view; index.md always does", async () => {
    // A fresh link, so that no other test's rate-limit key is used. No artifact has this id: the DO says not_found.
    const token = await mintLinkToken(env.K_LINK, ID as never, newLinkId());
    for (const [path, init, vary] of [
      [`/${ID}/${token}/`, {}, AGENT_VARY],
      [`/${ID}/${token}/`, { headers: { Accept: "text/markdown" } }, AGENT_VARY],
      [`/${ID}/${token}/index.md`, { headers: NAVIGATE }, "Accept"],
    ] as const) {
      const got = await fetchAt(HOST.shell, path, init);
      expect(got.status, path).toBe(404);
      expect(got.headers.get("Content-Type"), path).toBe("text/plain; charset=utf-8");
      expect(got.headers.get("Vary"), path).toBe(vary);
      for (const [k, v] of Object.entries(TEXT_VIEW_HEADERS)) expect(got.headers.get(k), `${path} ${k}`).toBe(v);
    }
    // A bad HMAC: the shell for the share URL, as everyone gets; 404 for index.md, as for data.json. No DO.
    const forged = `${LINK.slice(0, -2)}${LINK.endsWith("AA") ? "BB" : "AA"}`;
    const shell = await fetchAt(HOST.shell, `/${ID}/${forged}/`, { headers: { Accept: "text/markdown" } });
    expect(shell.status).toBe(200);
    expect(shell.body).toContain(`${shellUrl(ID as never, forged)}index.md`);
    const md = await fetchAt(HOST.shell, `/${ID}/${forged}/index.md`);
    expect(md.status).toBe(404);
    expect(md.headers.get("Content-Security-Policy")).toBe(TEXT_VIEW_HEADERS["Content-Security-Policy"]);
  });

  it("serves every file the page links to, with the shell profile, and nothing ASSETS does not hold", async () => {
    const index = await fetchAt(HOST.shell, "/");
    const refs = [...index.body.matchAll(/(?:src|href)="(\/[^"]*)"/g)].map((m) => m[1]!);
    expect(refs.sort()).toEqual(["/shell.css", "/shell.js"]);
    for (const ref of refs) {
      const got = await fetchAt(HOST.shell, ref);
      expect(got.status, ref).toBe(200);
      expect(got.body.length, ref).toBeGreaterThan(0);
      for (const [k, v] of Object.entries(SHELL_HEADERS)) expect(got.headers.get(k), `${ref} ${k}`).toBe(v);
    }
    for (const path of ["/nope.js", "/_headers", "/a/b/c/d/e", SIGNED, SIGNED_LEGACY, `/${ID}/${CT}/v1-aaaaaaaa/index.html`]) {
      const got = await fetchAt(HOST.shell, path);
      expect(got.status, path).toBe(404);
      expect(got.headers.get("Cache-Control"), path).toBe("no-store");
      for (const [k, v] of Object.entries(SHELL_HEADERS)) expect(got.headers.get(k), `${path} ${k}`).toBe(v);
    }
    // Static files are read-only.
    expect((await fetchAt(HOST.shell, "/shell.js", { method: "POST" })).status).toBe(405);
  });

  it("reaches each code route's own handler", async () => {
    expect((await fetchAt(HOST.shell, `/ws/${ID}`)).status).toBe(426);
    const pre = await fetchAt(HOST.shell, `/api/${ID}/files`, { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await fetchAt(HOST.shell, `/api/${ID}/files`, { method: "POST" })).status).toBe(401);
    expect((await fetchAt(HOST.shell, `/up/${"A".repeat(40)}`, { method: "PUT" })).status).toBe(404);
    const dj = await fetchAt(HOST.shell, `/${ID}/${LINK.slice(0, -2)}AA/data.json`);
    expect(dj.status).toBe(404);
    expect(dj.headers.get("Cache-Control")).toBe("no-store");
  });

  it("puts /mcp and /open/<id> behind the Access check, and nothing else", async () => {
    expect((await fetchAt(HOST.shell, "/mcp", { method: "POST" })).status).toBe(401);
    expect((await fetchAt(HOST.shell, `/open/${ID}`)).status).toBe(401);
    expect((await fetchAt(HOST.shell, "/open/not-an-id")).status).toBe(401);
    // Near misses are ordinary shell paths: 404 with the profile, never the MCP handler.
    for (const path of ["/mcp/", "/MCP", "//mcp", "/mcp/x", "/open", `/open/${ID}/x`, "/invite/x/y"]) {
      const got = await fetchAt(HOST.shell, path, { method: "POST" });
      expect([404, 405], path).toContain(got.status);
      expect(got.headers.get("Content-Security-Policy"), path).toBe(SHELL_HEADERS["Content-Security-Policy"]);
    }
  });

  it("answers the OAuth documents Access does not, and 404s other /.well-known/ paths with the shell profile", async () => {
    const prm = await fetchAt(HOST.shell, "/.well-known/oauth-protected-resource/mcp");
    expect(prm.status).toBe(200);
    expect(JSON.parse(prm.body)["resource"]).toBe(`${ORIGIN.shell}/mcp`);
    for (const path of ["/.well-known/openid-configuration", "/.well-known/security.txt", "/.well-known/"]) {
      const got = await fetchAt(HOST.shell, path);
      expect(got.status, path).toBe(404);
      expect(got.headers.get("Content-Security-Policy"), path).toBe(SHELL_HEADERS["Content-Security-Policy"]);
    }
  });
});

describe("the content host (u.<domain>)", () => {
  it("never serves a shell file or reaches a shell, MCP or OAuth route, whatever the method", async () => {
    const shellFiles = await Promise.all(["/", "/shell.js", "/shell.css"].map(async (p) => (await fetchAt(HOST.shell, p)).body));
    for (const path of SHAPES) {
      for (const method of METHODS) {
        const got = await fetchAt(HOST.content, path, { method });
        const what = `${method} ${path}`;
        // The one validly signed proxy path reaches out (the test outbound service refuses it: 502); nothing is 200.
        const proxied = path === SIGNED && (method === "GET" || method === "HEAD");
        expect(proxied ? [502] : [404, 405], what).toContain(got.status);
        expect(got.headers.get("Content-Security-Policy") ?? "", what).toMatch(/(^|; )sandbox(;|$| )/);
        expect(got.headers.get("X-Content-Type-Options"), what).toBe("nosniff");
        expect(got.headers.get("Set-Cookie"), what).toBeNull();
        for (const file of shellFiles) expect(got.body === file, what).toBe(false);
        expect(got.body, what).not.toContain("shell.js");
      }
    }
  });

  it("sends /img/ to the proxy and everything else to content, each with its own sandbox policy", async () => {
    const img = await fetchAt(HOST.content, `/img/${"A".repeat(22)}/aHR0cHM6Ly9hYg`);
    expect(img.status).toBe(404);
    expect(img.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    const page = await fetchAt(HOST.content, `/${ID}/${CT}/v1-aaaaaaaa/index.html`);
    expect(page.status).toBe(404);
    expect(page.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
  });

  it("a thrown bug still answers with the files policy", async () => {
    const broken = {
      ...env,
      BUCKET: {
        get: () => {
          throw new Error("R2 is down");
        },
      },
    } as unknown as Env;
    const res = await handleContentHost(new Request(`${ORIGIN.content}/${ID}/${CT}/v1-aaaaaaaa/index.html`), broken, createExecutionContext());
    expect(res.status).toBe(500);
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("Cache-Control")).toBe("no-store");
  });
});

describe("alias hosts", () => {
  it("are unknown hosts until the config lists them", async () => {
    for (const host of [MCP_ALIAS, IMG_ALIAS]) {
      expect((await fetchAt(host, "/mcp", { method: "POST" })).status).toBe(404);
      expect((await fetchAt(host, SIGNED_LEGACY)).status).toBe(404);
    }
  });

  it("an mcp alias answers /mcp, /open/<id> and the OAuth documents for itself, and nothing else", async () => {
    withAliases();
    expect((await fetchAt(MCP_ALIAS, "/mcp", { method: "POST" })).status).toBe(401);
    expect((await fetchAt(MCP_ALIAS, `/open/${ID}`)).status).toBe(401);
    const prm = await fetchAt(MCP_ALIAS, "/.well-known/oauth-protected-resource");
    expect(prm.status).toBe(200);
    expect(JSON.parse(prm.body)["resource"]).toBe(`https://${MCP_ALIAS}/mcp`);
    const answered = new Set(["/mcp", `/open/${ID}`, "/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-authorization-server"]);
    for (const path of SHAPES.filter((p) => !answered.has(p))) {
      const got = await fetchAt(MCP_ALIAS, path);
      expect(got.status, path).toBe(404);
      expect(got.body, path).not.toContain("shell.js");
    }
  });

  it("an images alias answers the old image host's path shape only, under the proxy's policy", async () => {
    withAliases();
    // A wrong MAC in the old shape reaches the proxy (its own 404), the /img/ shape does not exist there.
    const wrong = await fetchAt(IMG_ALIAS, `/${"A".repeat(22)}${SIGNED_LEGACY.slice(23)}`);
    expect(wrong.status).toBe(404);
    expect(wrong.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    for (const path of SHAPES.filter((p) => p !== SIGNED_LEGACY)) {
      for (const method of METHODS) {
        const got = await fetchAt(IMG_ALIAS, path, { method });
        const what = `${method} ${path}`;
        expect([404, 405], what).toContain(got.status);
        expect(got.headers.get("Content-Security-Policy"), what).toBe("default-src 'none'; sandbox");
        expect(got.headers.get("X-Content-Type-Options"), what).toBe("nosniff");
      }
    }
    // A validly signed old-shape path reaches out to the site (the test outbound service refuses it: 502).
    const signed = await fetchAt(IMG_ALIAS, SIGNED_LEGACY);
    expect(signed.status).toBe(502);
    expect(signed.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
  });

  it("never become the two hosts' routes: content, shell and code routes stay 404 on both", async () => {
    withAliases();
    for (const host of [MCP_ALIAS, IMG_ALIAS]) {
      for (const path of ["/", `/${ID}/${LINK}/`, `/ws/${ID}`, `/${ID}/${CT}/v1-aaaaaaaa/index.html`]) {
        expect((await fetchAt(host, path)).status, `${host}${path}`).toBe(404);
      }
    }
  });
});

describe("any other host", () => {
  it("is 404 on every path, the zone apex and look-alikes included", async () => {
    for (const host of ["evil.example", ZONE, `x.${HOST.shell}`, `${HOST.shell}.evil.example`, `img.${HOST.shell}`, `mcp.${HOST.shell}`]) {
      for (const path of ["/", "/mcp", `/open/${ID}`, `/${ID}/${LINK}/`, SIGNED, SIGNED_LEGACY]) {
        const got = await fetchAt(host, path);
        expect(got.status, `${host}${path}`).toBe(404);
        expect(got.headers.get("X-Content-Type-Options")).toBe("nosniff");
      }
    }
  });
});
