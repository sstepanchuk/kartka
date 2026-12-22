// Host routing in src/index.ts (frozen; docs/MODULES.md). Per-host behaviour is tested by its module.
import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ZONE } from "../src/generated/deploy.gen.ts";
import { ORIGIN } from "../src/hosts.ts";

async function status(url: string, init?: RequestInit): Promise<number> {
  const res = await exports.default.fetch(new Request(url, init));
  await res.body?.cancel();
  return res.status;
}

describe("host routing", () => {
  it("404s unknown hosts, including the shell host", async () => {
    expect(await status("https://evil.example/mcp")).toBe(404);
    expect(await status(`${ORIGIN.shell}/ws/abc123def456`)).toBe(404);
    expect(await status(`https://${ZONE}/`)).toBe(404);
  });

  it("serves /mcp only on mcp.kartka", async () => {
    expect(await status(`${ORIGIN.content}/mcp`)).toBe(404);
  });

  it("each host reaches its own handler", async () => {
    // mcp.kartka: the Access check runs first on every path.
    expect(await status(`${ORIGIN.mcp}/mcp`, { method: "POST" })).toBe(401);
    expect(await status(`${ORIGIN.mcp}/anything`)).toBe(401);
    // u.kartka: the content handler's own 404 (files CSP) and 405.
    const res = await exports.default.fetch(new Request(`${ORIGIN.content}/abc123def456/1.x/v1-aaaaaaaa/index.html`));
    await res.body?.cancel();
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(await status(`${ORIGIN.content}/abc123def456/1.x/v1-aaaaaaaa/index.html`, { method: "POST" })).toBe(405);
    // img.kartka: the proxy's own 404 (its CSP) and 405; never MCP or content.
    const img = await exports.default.fetch(new Request(`${ORIGIN.images}/x`));
    await img.body?.cancel();
    expect(img.status).toBe(404);
    expect(img.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
    expect(await status(`${ORIGIN.images}/x`, { method: "POST" })).toBe(405);
    expect(await status(`${ORIGIN.images}/mcp`, { method: "POST" })).toBe(405);
  });
});
