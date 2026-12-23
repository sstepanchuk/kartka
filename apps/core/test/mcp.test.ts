// mcp module: Access JWT, routing, the transport, the tool list, and the owner route (/open).
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import type { ArtifactId } from "@kartka/proto/ids";
import { verifyAccess } from "../src/access.ts";
import { HOST, ORIGIN, setAliasesForTests } from "../src/hosts.ts";
import { handleMcpRequest } from "../src/mcp.ts";
import { GUIDE_TOPICS, guideText } from "../src/mcp/guide.ts";
import { TOOL_NAMES } from "../src/mcp/tools.ts";
import KARTKA_D from "../src/generated/kartka-d.gen.ts";
import RT_JS from "../src/generated/rt.gen.ts";
import VIEWER_HTML from "../src/generated/viewer.gen.ts";
import { mintLinkToken, verifyOwnerToken } from "../src/tokens.ts";
import { env } from "cloudflare:workers";
import {
  ACCESS_ENV,
  AUD,
  Client,
  MCP_URL,
  PAGE,
  TEAM,
  accessJwt,
  installAccessKeys,
  readRpc,
  realDeps,
  rpcRequest,
  type Keys,
} from "./mcp-helpers.ts";

let keys: Keys;
beforeAll(async () => {
  keys = await installAccessKeys();
});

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
      const res = await handleMcpRequest(get(url, null), ACCESS_ENV, realDeps());
      expect(res.status, url).toBe(401);
      // Access sends the OAuth challenge itself; the origin must not add a second one.
      expect(res.headers.get("WWW-Authenticate")).toBeNull();
    }
    const post = await handleMcpRequest(rpcRequest(null, "tools/list", {}), ACCESS_ENV, realDeps());
    expect(post.status).toBe(401);
  });

  it("rejects expired, wrong audience, wrong issuer, foreign key, missing email and garbage", async () => {
    const email = { email: "owner@example.com" };
    const bad = [
      await accessJwt(keys.privateKey, email, { exp: Math.floor(Date.now() / 1000) - 60 }),
      await accessJwt(keys.privateKey, email, { aud: "b".repeat(64) }),
      await accessJwt(keys.privateKey, email, { iss: "https://other-team.cloudflareaccess.com" }),
      await accessJwt(keys.privateKey, email, { iss: TEAM }),
      await accessJwt(keys.otherKey, email),
      await accessJwt(keys.privateKey, { sub: "service-token" }),
      await accessJwt(keys.privateKey, { email: 42 } as never),
      "not.a.jwt",
    ];
    for (const jwt of bad) {
      expect(await verifyAccess(get(MCP_URL, jwt), ACCESS_ENV)).toBeNull();
      const res = await handleMcpRequest(rpcRequest(jwt, "tools/list", {}), ACCESS_ENV, realDeps());
      expect(res.status).toBe(401);
    }
  });

  it("fails closed without a configured audience or team domain", async () => {
    const jwt = await accessJwt(keys.privateKey, { email: "owner@example.com" }, { aud: "" });
    expect(await verifyAccess(get(MCP_URL, jwt), { ...ACCESS_ENV, ACCESS_AUD: "" })).toBeNull();
    const ok = await accessJwt(keys.privateKey, { email: "owner@example.com" });
    expect(await verifyAccess(get(MCP_URL, ok), { ...ACCESS_ENV, ACCESS_TEAM_DOMAIN: "evil.example" })).toBeNull();
  });

  it("accepts a valid assertion and normalizes the email", async () => {
    const jwt = await accessJwt(keys.privateKey, { email: "  Owner@Example.COM " });
    const id = await verifyAccess(get(MCP_URL, jwt), ACCESS_ENV);
    expect(id?.caller).toEqual({ kind: "member", email: "owner@example.com" });
    expect(id?.authInfo.extra?.["email"]).toBe("owner@example.com");
    expect(typeof id?.authInfo.expiresAt).toBe("number");
  });

  it("the deployed Worker answers 401 without an assertion on /mcp", async () => {
    const res = await exports.default.fetch(rpcRequest(null, "tools/list", {}));
    expect(res.status).toBe(401);
    await res.body?.cancel();
    expect(new URL(MCP_URL).hostname).toBe(HOST.shell);
  });
});

describe("transport", () => {
  let jwt: string;
  beforeAll(async () => {
    jwt = await accessJwt(keys.privateKey, { email: "transport@example.com" });
  });

  it("lists exactly the module's tools: model-only, the card tools naming the viewer, viewer_open app-only", async () => {
    const res = await handleMcpRequest(rpcRequest(jwt, "tools/list", {}), ACCESS_ENV, realDeps());
    expect(res.status).toBe(200);
    const msg = await readRpc(res);
    const tools = (msg["result"] as { tools: Record<string, unknown>[] }).tools;
    expect(tools.map((t) => t["name"])).toEqual([...TOOL_NAMES]);
    expect(TOOL_NAMES).toHaveLength(18);
    expect(TOOL_NAMES.slice(-2)).toEqual(["kartka_show", "viewer_open"]);
    // kartka_upload right after kartka_edit (MODULES 11.2).
    expect(TOOL_NAMES.indexOf("kartka_upload")).toBe(TOOL_NAMES.indexOf("kartka_edit") + 1);
    // Written out here, not imported, so a drift in viewer.ts fails this test (ARCHITECTURE 7, 9.7).
    const card = { ui: { visibility: ["model"], resourceUri: "ui://kartka/viewer-v1" }, "ui/resourceUri": "ui://kartka/viewer-v1" };
    const cards = new Set(["kartka_publish", "kartka_edit", "kartka_show"]);
    for (const t of tools) {
      const name = String(t["name"]);
      const want = cards.has(name) ? card : name === "viewer_open" ? { ui: { visibility: ["app"] } } : { ui: { visibility: ["model"] } };
      expect(t["_meta"], name).toEqual(want);
      // The card parses the text: no tool declares an output schema (7).
      expect(t["outputSchema"], name).toBeUndefined();
      const a = t["annotations"] as Record<string, unknown>;
      expect(typeof a["readOnlyHint"]).toBe("boolean");
      expect(typeof a["destructiveHint"]).toBe("boolean");
      expect(t["inputSchema"]).toMatchObject({ type: "object" });
    }
    const byName = new Map(tools.map((t) => [t["name"], t["annotations"] as Record<string, unknown>]));
    expect(byName.get("kartka_read")?.["readOnlyHint"]).toBe(true);
    // The merged tools (Q109): each mode ends access or undoes, and a repeat changes nothing more.
    for (const name of ["kartka_trash", "member"]) {
      expect(byName.get(name), name).toEqual({ readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
    }
    expect(byName.get("data_write")?.["readOnlyHint"]).toBe(false);
    expect(byName.get("kartka_upload")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it("names itself kartka and keeps nothing under the old working name", async () => {
    const init = await readRpc(
      await handleMcpRequest(
        rpcRequest(jwt, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }),
        ACCESS_ENV,
        realDeps(),
      ),
    );
    const result = init["result"] as { serverInfo: { name: string }; instructions?: string };
    expect(result.serverInfo.name).toBe("kartka");
    const list = await readRpc(await handleMcpRequest(rpcRequest(jwt, "tools/list", {}), ACCESS_ENV, realDeps()));
    // Built from pieces so this file does not hold the strings it looks for. The two `art:local…` browser keys
    // are kept on purpose (storage layout, ARCHITECTURE 16 item 37).
    const old = new RegExp(`\\b${"ar"}t[._](?!localStorage|local:)|ui://${"ar"}t\\b|\\b${"Ar"}tError\\b`);
    const surfaces: [string, string][] = [
      ["tools/list", JSON.stringify(list)],
      ["instructions", result.instructions ?? ""],
      ["guide", guideText()],
      ...GUIDE_TOPICS.map((t): [string, string] => [`guide ${t}`, guideText(t)]),
      ["kartka.d.ts", KARTKA_D],
      ["rt", RT_JS],
      ["viewer", VIEWER_HTML],
    ];
    // The configured hosts belong to the deployment, not to the code, and may hold any name.
    const hostless = (t: string): string => Object.values(HOST).reduce((acc, h) => acc.replaceAll(h, "<host>"), t);
    for (const [name, text] of surfaces) expect(hostless(text).match(old)?.[0], name).toBeUndefined();
  });

  it("serves a modern (2026-07-28) request too", async () => {
    const modern = "2026-07-28";
    const req = new Request(MCP_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": modern,
        "Mcp-Method": "tools/call",
        "Mcp-Name": "guide",
        "Cf-Access-Jwt-Assertion": jwt,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "guide",
          arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": modern,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          },
        },
      }),
    });
    const res = await handleMcpRequest(req, ACCESS_ENV, realDeps());
    expect(res.status).toBe(200);
    const msg = await readRpc(res);
    const result = msg["result"] as { content: { type: string; text: string }[]; structuredContent?: unknown };
    expect(result.content[0]?.text).toContain("kartka_publish");
    expect(result.structuredContent).toBeUndefined();
  });

  it("2026-07-28: server/discover and the lists carry the 5-minute cache hint; the lists never change (7.1)", async () => {
    const modern = "2026-07-28";
    const ask = async (method: string, params: Record<string, unknown> = {}, name?: string) => {
      const req = new Request(MCP_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": modern,
          "Mcp-Method": method,
          ...(name !== undefined ? { "Mcp-Name": name } : {}),
          "Cf-Access-Jwt-Assertion": jwt,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": modern,
              "io.modelcontextprotocol/clientCapabilities": {},
              "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
            },
          },
        }),
      });
      const res = await handleMcpRequest(req, ACCESS_ENV, realDeps());
      expect(res.status, method).toBe(200);
      return (await readRpc(res))["result"] as Record<string, unknown>;
    };
    const hint = { ttlMs: 300_000, cacheScope: "private" };
    const discover = await ask("server/discover");
    expect(discover["supportedVersions"]).toContain(modern);
    expect(discover).toMatchObject({ ...hint, capabilities: { tools: { listChanged: false }, resources: { listChanged: false } } });
    expect(discover["instructions"]).toContain("ref: an artifact id, its open_url, or a person's share link");
    const tools = await ask("tools/list");
    expect(tools).toMatchObject(hint);
    expect((tools["tools"] as unknown[]).length).toBe(TOOL_NAMES.length);
    expect(await ask("resources/list")).toMatchObject(hint);
    expect(await ask("resources/read", { uri: "ui://kartka/viewer-v1" }, "ui://kartka/viewer-v1")).toMatchObject(hint);
    // A 2025-era client gets the same list without the 2026-07-28 cache fields.
    const legacy = (await readRpc(await handleMcpRequest(rpcRequest(jwt, "tools/list", {}), ACCESS_ENV, realDeps())))["result"];
    expect(Object.keys(legacy as object)).toEqual(["tools"]);
    expect(JSON.stringify((legacy as { tools: unknown }).tools)).toBe(JSON.stringify(tools["tools"]));
  });

  it("refuses foreign browser origins and allows claude.ai and none", async () => {
    const evil = await handleMcpRequest(
      rpcRequest(jwt, "tools/list", {}, { Origin: "https://evil.example" }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(evil.status).toBe(403);
    const claude = await handleMcpRequest(
      rpcRequest(jwt, "tools/list", {}, { Origin: "https://claude.ai" }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(claude.status).toBe(200);
    await claude.body?.cancel();
  });

  it("refuses the shell's own origin, the content origin and the opaque origin null, also through the Worker", async () => {
    // No shell code calls /mcp, and the shell host now serves people's pages beside it (Q97): a page there, a frame
    // on u.<domain> or a sandboxed document must never ride the owner's Access cookie into MCP.
    for (const origin of [ORIGIN.shell, ORIGIN.content, "null", `https://${HOST.shell}:443`, "https://claude.ai.evil.example"]) {
      const direct = await handleMcpRequest(rpcRequest(jwt, "tools/list", {}, { Origin: origin }), ACCESS_ENV, realDeps());
      expect(direct.status, origin).toBe(403);
      await direct.body?.cancel();
      const viaWorker = await exports.default.fetch(
        rpcRequest(await accessJwt(keys.privateKey, { email: "transport@example.com" }, { aud: env.ACCESS_AUD }), "tools/list", {}, {
          Origin: origin,
        }),
      );
      expect(viaWorker.status, origin).toBe(403);
      await viaWorker.body?.cancel();
    }
    const claude = await handleMcpRequest(rpcRequest(jwt, "tools/list", {}, { Origin: "https://claude.com" }), ACCESS_ENV, realDeps());
    expect(claude.status).toBe(200);
    await claude.body?.cancel();
  });

  it("serves /mcp on the domain and an mcp alias only, each under its own Host", async () => {
    setAliasesForTests({ "mcp.old.example.net": "mcp", "img.old.example.net": "images" });
    try {
      const at = (url: string, host?: string): Request => {
        const r = rpcRequest(jwt, "tools/list", {});
        const headers = new Headers(r.headers);
        if (host !== undefined) headers.set("Host", host);
        return new Request(url, { method: "POST", headers, body: r.body });
      };
      for (const [url, want] of [
        [`${ORIGIN.shell}/mcp`, 200],
        ["https://mcp.old.example.net/mcp", 200],
        ["https://img.old.example.net/mcp", 404],
        [`${ORIGIN.content}/mcp`, 404],
        ["https://evil.example/mcp", 404],
      ] as const) {
        const res = await handleMcpRequest(at(url), ACCESS_ENV, realDeps());
        expect(res.status, url).toBe(want);
        await res.body?.cancel();
      }
      // A Host header that disagrees with the routed host is refused.
      const mixed = await handleMcpRequest(at(`${ORIGIN.shell}/mcp`, "mcp.old.example.net"), ACCESS_ENV, realDeps());
      expect(mixed.status).toBe(404);
      await mixed.body?.cancel();
    } finally {
      setAliasesForTests(null);
    }
  });

  it("answers only POST (SDK 405 for GET/DELETE, ours for the rest) and 404 elsewhere", async () => {
    const h = { "Cf-Access-Jwt-Assertion": jwt };
    const getRes = await handleMcpRequest(new Request(MCP_URL, { headers: h }), ACCESS_ENV, realDeps());
    expect(getRes.status).toBe(405);
    const put = await handleMcpRequest(new Request(MCP_URL, { method: "PUT", headers: h }), ACCESS_ENV, realDeps());
    expect(put.status).toBe(405);
    const other = await handleMcpRequest(
      new Request(`${ORIGIN.shell}/mcp/x`, { method: "POST", headers: h }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(other.status).toBe(404);
    const postOpen = await handleMcpRequest(
      new Request(`${ORIGIN.shell}/open/abc123def456`, { method: "POST", headers: h }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(postOpen.status).toBe(404);
  });

  it("answers one text block and no structuredContent (no tool declares an outputSchema)", async () => {
    const c = new Client(jwt, realDeps());
    const r = await c.call("guide", { topic: "tools" });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toBeUndefined();
    expect(r.content).toHaveLength(1);
    expect(r.content?.[0]?.text.startsWith("# Tools")).toBe(true);
    const e = await c.call("kartka_read", { ref: "nope" });
    expect(e.isError).toBe(true);
    expect(e.structuredContent).toBeUndefined();
    expect(JSON.parse(e.content?.[0]?.text ?? "")["error"]).toBe("invalid");
  });
});

describe("owner routes", () => {
  let owner: Client;
  let ownerJwt: string;
  let strangerJwt: string;
  let id: ArtifactId;

  beforeAll(async () => {
    ownerJwt = await accessJwt(keys.privateKey, { email: "open-owner@example.com" });
    strangerJwt = await accessJwt(keys.privateKey, { email: "stranger@example.com" });
    owner = new Client(ownerJwt, realDeps());
    const pub = await owner.ok("kartka_publish", { title: "Open me", files: [{ path: "index.html", text: PAGE }] });
    id = pub["id"] as ArtifactId;
    expect(pub["open_url"]).toBe(`${ORIGIN.shell}/open/${id}`);
  });

  it("/open redirects a member to the shell with a 12 h owner token", async () => {
    const res = await handleMcpRequest(get(`${ORIGIN.shell}/open/${id}`, ownerJwt), ACCESS_ENV, realDeps());
    expect(res.status).toBe(302);
    expect(res.headers.get("Cache-Control")).toBe("no-store");
    expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
    const location = new URL(res.headers.get("Location") ?? "");
    expect(location.origin).toBe(ORIGIN.shell);
    const [, pathId, token, tail] = location.pathname.split("/");
    expect(pathId).toBe(id);
    expect(tail).toBe("");
    const claims = await verifyOwnerToken(env.K_LINK, id, token ?? "");
    expect(claims?.kind).toBe("owner");
    const member = await realDeps().artifact(id).getMemberByEmail("open-owner@example.com");
    expect(claims?.mid).toBe(member?.mid);
    const ttl = (claims?.exp ?? 0) - Math.floor(Date.now() / 1000);
    expect(ttl).toBeGreaterThan(12 * 3600 - 60);
    expect(ttl).toBeLessThanOrEqual(12 * 3600);
  });

  it("/open on an mcp alias (an old open_url) signs in through the Worker and lands on the domain's shell", async () => {
    setAliasesForTests({ "mcp.kartka-old.example.net": "mcp" });
    try {
      const jwt = await accessJwt(keys.privateKey, { email: "open-owner@example.com" }, { aud: env.ACCESS_AUD });
      const res = await exports.default.fetch(
        new Request(`https://mcp.kartka-old.example.net/open/${id}`, { headers: { "Cf-Access-Jwt-Assertion": jwt }, redirect: "manual" }),
      );
      expect(res.status).toBe(302);
      const location = new URL(res.headers.get("Location") ?? "");
      expect(location.origin).toBe(ORIGIN.shell);
      expect(location.pathname.split("/")[1]).toBe(id);
      expect((await verifyOwnerToken(env.K_LINK, id, location.pathname.split("/")[2] ?? ""))?.kind).toBe("owner");
    } finally {
      setAliasesForTests(null);
    }
  });

  it("/open answers 404 to a non-member, an unknown artifact and a bad id", async () => {
    for (const url of [
      `${ORIGIN.shell}/open/${id}`,
      `${ORIGIN.shell}/open/zzzzzzzzzzzz`,
      `${ORIGIN.shell}/open/NOT-AN-ID`,
    ]) {
      const res = await handleMcpRequest(get(url, strangerJwt), ACCESS_ENV, realDeps());
      expect(res.status, url).toBe(404);
      await res.body?.cancel();
    }
  });

  it("/invite/... is 404 without touching a DO: members are added by email (member)", async () => {
    const token = await mintLinkToken(env.K_LINK, id, "Inv1te00" as never);
    const throwing = realDeps({
      artifact: () => {
        throw new Error("an /invite path must not touch a DO");
      },
    });
    for (const t of [token, "Inv1te00.AAAAAAAAAAAAAAAAAAAAAA"]) {
      const res = await handleMcpRequest(get(`${ORIGIN.shell}/invite/${id}/${t}`, strangerJwt), ACCESS_ENV, throwing);
      expect(res.status).toBe(404);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      await res.body?.cancel();
    }
  });

  it("uses one key set for every request (module hook reaches the deployed Worker)", async () => {
    // Sanity check for the test seam itself: the Worker's own module sees the injected keys.
    const jwt = await accessJwt(keys.privateKey, { email: "x@example.com" }, { aud: env.ACCESS_AUD });
    const res = await exports.default.fetch(rpcRequest(jwt, "tools/list", {}));
    expect(res.status).toBe(200);
    await res.body?.cancel();
    expect(AUD).not.toBe(env.ACCESS_AUD);
  });
});
