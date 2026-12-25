// mcp/http.ts (ARCHITECTURE 7, 7.1, 8): the MCP transport behind the gate: the tool list, the server's name, both
// protocol eras, the browser Origin allow-list, the methods, one text block per answer.
import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { HOST, ORIGIN } from "@kartka/site/hosts";
import { handleAccessGate } from "../../src/edge/access-gate.ts";
import { GUIDE_TOPICS, guideText } from "../../src/mcp/guide.ts";
import { TOOL_NAMES } from "../../src/mcp/server.ts";
import KARTKA_D from "../../src/generated/kartka-d.gen.ts";
import RT_JS from "../../src/generated/rt.gen.ts";
import VIEWER_HTML from "../../src/generated/viewer.gen.ts";
import { MCP_URL, McpClient, readRpc, viaHandler } from "../support/mcp.ts";
import { ACCESS_ENV, signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";

describe("transport", () => {
  let jwt: string;
  beforeAll(async () => {
    jwt = await signAccess("transport@example.com");
  });

  it("lists exactly the module's tools: model-only, the card tools naming the viewer, viewer_open app-only", async () => {
    const res = await handleAccessGate(new McpClient(jwt).request("tools/list", {}), ACCESS_ENV, realDeps());
    expect(res.status).toBe(200);
    const msg = await readRpc(res);
    const tools = (msg["result"] as { tools: Record<string, unknown>[] }).tools;
    expect(tools.map((t) => t["name"])).toEqual([...TOOL_NAMES]);
    expect(TOOL_NAMES).toHaveLength(18);
    expect(TOOL_NAMES.slice(-2)).toEqual(["kartka_show", "viewer_open"]);
    // kartka_upload right after kartka_edit (ARCHITECTURE 7).
    expect(TOOL_NAMES.indexOf("kartka_upload")).toBe(TOOL_NAMES.indexOf("kartka_edit") + 1);
    // Written out here, not imported, so a drift in viewer.ts fails this test (ARCHITECTURE 7, 9.7).
    const card = {
      ui: { visibility: ["model"], resourceUri: "ui://kartka/viewer-v1" },
      "ui/resourceUri": "ui://kartka/viewer-v1",
    };
    // A card only on a create and on request (decision 117): kartka_edit has the plain model-only meta.
    const cards = new Set(["kartka_publish", "kartka_show"]);
    for (const t of tools) {
      const name = String(t["name"]);
      const want = cards.has(name)
        ? card
        : name === "viewer_open"
          ? { ui: { visibility: ["app"] } }
          : { ui: { visibility: ["model"] } };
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
      expect(byName.get(name), name).toEqual({
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
    expect(byName.get("data_write")?.["readOnlyHint"]).toBe(false);
    expect(byName.get("kartka_upload")).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });

  it("names itself kartka and keeps nothing under the old working name", async () => {
    const init = await readRpc(
      await handleAccessGate(
        new McpClient(jwt).request("initialize", {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        }),
        ACCESS_ENV,
        realDeps(),
      ),
    );
    const result = init["result"] as { serverInfo: { name: string }; instructions?: string };
    expect(result.serverInfo.name).toBe("kartka");
    const list = await readRpc(
      await handleAccessGate(new McpClient(jwt).request("tools/list", {}), ACCESS_ENV, realDeps()),
    );
    // Built from pieces so this file does not hold the strings it looks for. The link shell names the `art:local:`
    // keys of older shells only to remove them (B24, client/storage.ts dropOldStores).
    const old = new RegExp(`\\b${"ar"}t[._](?!local:)|ui://${"ar"}t\\b|\\b${"Ar"}tError\\b`);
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
    const res = await handleAccessGate(req, ACCESS_ENV, realDeps());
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
      const res = await handleAccessGate(req, ACCESS_ENV, realDeps());
      expect(res.status, method).toBe(200);
      return (await readRpc(res))["result"] as Record<string, unknown>;
    };
    const hint = { ttlMs: 300_000, cacheScope: "private" };
    const discover = await ask("server/discover");
    expect(discover["supportedVersions"]).toContain(modern);
    expect(discover).toMatchObject({
      ...hint,
      capabilities: { tools: { listChanged: false }, resources: { listChanged: false } },
    });
    expect(discover["instructions"]).toContain("ref: an artifact id, its open_url, or a person's share link");
    const tools = await ask("tools/list");
    expect(tools).toMatchObject(hint);
    expect((tools["tools"] as unknown[]).length).toBe(TOOL_NAMES.length);
    expect(await ask("resources/list")).toMatchObject(hint);
    expect(await ask("resources/read", { uri: "ui://kartka/viewer-v1" }, "ui://kartka/viewer-v1")).toMatchObject(hint);
    // A 2025-era client gets the same list without the 2026-07-28 cache fields.
    const legacy = (
      await readRpc(await handleAccessGate(new McpClient(jwt).request("tools/list", {}), ACCESS_ENV, realDeps()))
    )["result"];
    expect(Object.keys(legacy as object)).toEqual(["tools"]);
    expect(JSON.stringify((legacy as { tools: unknown }).tools)).toBe(JSON.stringify(tools["tools"]));
  });

  it("refuses foreign browser origins and allows claude.ai and none", async () => {
    const evil = await handleAccessGate(
      new McpClient(jwt).request("tools/list", {}, { Origin: "https://evil.example" }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(evil.status).toBe(403);
    const claude = await handleAccessGate(
      new McpClient(jwt).request("tools/list", {}, { Origin: "https://claude.ai" }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(claude.status).toBe(200);
    await claude.body?.cancel();
  });

  it("refuses the shell's own origin, the content origin and the opaque origin null, also through the Worker", async () => {
    // No shell code calls /mcp, and the shell host now serves people's pages beside it (Q97): a page there, a frame
    // on u.<domain> or a sandboxed document must never ride the owner's Access cookie into MCP.
    for (const origin of [
      ORIGIN.shell,
      ORIGIN.content,
      "null",
      `https://${HOST.shell}:443`,
      "https://claude.ai.evil.example",
    ]) {
      const direct = await handleAccessGate(
        new McpClient(jwt).request("tools/list", {}, { Origin: origin }),
        ACCESS_ENV,
        realDeps(),
      );
      expect(direct.status, origin).toBe(403);
      await direct.body?.cancel();
      const viaWorker = await exports.default.fetch(
        new McpClient(await signAccess("transport@example.com")).request(
          "tools/list",
          {},
          {
            Origin: origin,
          },
        ),
      );
      expect(viaWorker.status, origin).toBe(403);
      await viaWorker.body?.cancel();
    }
    const claude = await handleAccessGate(
      new McpClient(jwt).request("tools/list", {}, { Origin: "https://claude.com" }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(claude.status).toBe(200);
    await claude.body?.cancel();
  });

  it("answers only POST (SDK 405 for GET/DELETE, ours for the rest) and 404 elsewhere", async () => {
    const h = { "Cf-Access-Jwt-Assertion": jwt };
    const getRes = await handleAccessGate(new Request(MCP_URL, { headers: h }), ACCESS_ENV, realDeps());
    expect(getRes.status).toBe(405);
    const put = await handleAccessGate(new Request(MCP_URL, { method: "PUT", headers: h }), ACCESS_ENV, realDeps());
    expect(put.status).toBe(405);
    const other = await handleAccessGate(
      new Request(`${ORIGIN.shell}/mcp/x`, { method: "POST", headers: h }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(other.status).toBe(404);
    const postOpen = await handleAccessGate(
      new Request(`${ORIGIN.shell}/open/abc123def456`, { method: "POST", headers: h }),
      ACCESS_ENV,
      realDeps(),
    );
    expect(postOpen.status).toBe(404);
  });

  it("answers one text block and no structuredContent (no tool declares an outputSchema)", async () => {
    const c = new McpClient(jwt, { transport: viaHandler(realDeps()) });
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
