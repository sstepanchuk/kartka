// Self-tests of the shared test support (CODEMAP 8): one small check per helper, through the real Worker. One
// file, since each workerd file pays its start-up once.

import { ARTIFACT_ID_RE, FILE_ID_RE, LINK_ID_RE, MID_RE, REVISION_RE, type LinkId } from "@kartka/proto/ids";
import { WS_CLOSE } from "@kartka/proto/ws";
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ASSET_ENTRY, assetKey } from "../../src/contracts/r2-keys.ts";
import type { ArtifactDO } from "../../src/do/artifact/index.ts";
import { ORIGIN } from "@kartka/site/hosts";
import worker from "../../src/index.ts";
import { verifyLinkToken } from "../../src/tokens/mac.ts";
import { nowSec } from "../../src/lib/time.ts";
import { signAccess } from "./access.ts";
import { seededIds } from "./ids.ts";
import { fakeArtifact, fakeDeps, realDeps } from "./deps.ts";
import { McpClient, viaHandler } from "./mcp.ts";
import { seedCard, seedLink, followToken, ownerTokenFor, SEED_AUTHOR } from "./seed.ts";
import { mustOpen, openSocket } from "./socket.ts";
import { spyEnv } from "./spies.ts";
import { whenSpaceSynced } from "./sync.ts";

describe("support/access: signAccess", () => {
  it("signs what the Worker accepts through its outbound JWKS, the same bytes for a fixed clock within a run; a foreign key is 401", async () => {
    const now = nowSec();
    const a = await signAccess("Support@Example.com", { now });
    expect(await signAccess("Support@Example.com", { now })).toBe(a);
    expect(a.split(".")).toHaveLength(3);
    expect((await new McpClient(a).send("tools/list", {})).status).toBe(200);
    for (const bad of [
      await signAccess("support@example.com", { foreignKey: true }),
      await signAccess(null),
      await signAccess("support@example.com", { ttl: -60 }),
    ]) {
      expect((await new McpClient(bad).send("tools/list", {})).status).toBe(401);
    }
    expect((await new McpClient(null).send("tools/list", {})).status).toBe(401);
  });
});

describe("support/deps: the typed fakes", () => {
  it("answer with the parts they were given and throw on any other, and are no promise", async () => {
    const card = fakeArtifact({ getMeta: async () => ({ ok: false, error: "not_found" }) });
    expect(await card.getMeta({ kind: "link", linkId: "Lm1_x-Z9" as LinkId })).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(() => card.dataJson).toThrow("fakeArtifact: the test did not expect dataJson");
    expect(await Promise.resolve(card)).toBe(card);
    const deps = fakeDeps({ now: () => 7 });
    expect(deps.now()).toBe(7);
    expect(() => deps.bucket).toThrow("fakeDeps: the test did not expect bucket");
  });
});

describe("support/mcp: McpClient", () => {
  it("counts ids from 1, keeps the raw reply, and answers the same through the Worker and through handleMcpRequest", async () => {
    const jwt = await signAccess("mcp-support@example.com");
    const c = new McpClient(jwt);
    const req = c.request("tools/list", {});
    expect(JSON.parse(await req.text())).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const r = await c.send("tools/list", {});
    expect(r.message?.["id"]).toBe(2);
    expect(r.headers.map(([k]) => k)).toEqual([...r.headers.map(([k]) => k)].sort());
    const tools = (r.message?.["result"] as { tools: { name: string }[] }).tools.map((t) => t.name);
    expect(tools).toContain("kartka_publish");

    const ctx = createExecutionContext();
    const direct = new McpClient(jwt, { transport: viaHandler(realDeps({ defer: (p) => ctx.waitUntil(p) })) });
    const viaDirect = (await direct.listTools())["tools"];
    expect(viaDirect).toEqual((await new McpClient(jwt).listTools())["tools"]);
    await waitOnExecutionContext(ctx);
    expect((await c.initialize())["protocolVersion"]).toBe("2025-06-18");
  });
});

describe("support/seed: seedCard, seedLink and the tokens", () => {
  it("writes R2 and the DO as a first publish does, from seeded ids", async () => {
    const ids = seededIds("support-seed");
    expect(seededIds("support-seed").artifact()).toBe(seededIds("support-seed").artifact());
    const card = await seedCard({ ids, title: "Bread", files: { "app.js": "1;" }, editors: ["ed@example.com"] });
    const again = seededIds("support-seed");
    expect([card.id, card.rev]).toEqual([again.artifact(), again.revision(1)]);
    expect(card.manifest.map((m) => m.path)).toEqual(["app.js", ASSET_ENTRY]);
    const obj = await env.BUCKET.head(assetKey(card.id, card.rev, ASSET_ENTRY));
    expect(obj?.customMetadata).toEqual({ sha256: card.manifest[1]!.sha256, cleaned: "1" });
    expect(obj?.httpMetadata?.contentType).toBe("text/html; charset=utf-8");
    expect([card.meta.title, card.author.email, card.author.role, card.editors.map((e) => e.role)]).toEqual([
      "Bread",
      SEED_AUTHOR,
      "author",
      ["editor"],
    ]);
    const link = await seedLink(card, { person: "Bob", level: "view" });
    expect(await verifyLinkToken(env.K_LINK, card.id, link.token)).toEqual({ kind: "link", linkId: link.linkId });
    expect(followToken(card.id, link.token)).toBe(`${card.id}~${link.token}`);
  });

  it("makes ids of the released shapes", () => {
    const ids = seededIds("shapes");
    expect([
      ARTIFACT_ID_RE.test(ids.artifact()),
      REVISION_RE.test(ids.revision(12)),
      FILE_ID_RE.test(ids.file()),
      LINK_ID_RE.test(ids.link()),
      MID_RE.test(ids.member()),
    ]).toEqual([true, true, true, true, true]);
  });
});

describe("support/socket: openSocket", () => {
  it("gets welcome for a link and an owner token, and the bye of a forged token", async () => {
    const card = await seedCard({ title: "Sock" });
    const link = await seedLink(card);
    const sock = await mustOpen(card.id, link.token);
    expect(await sock.welcome()).toMatchObject({
      t: "welcome",
      level: "data",
      person: "Alice",
      version: 1,
      rev: card.rev,
    });
    sock.close();

    const owner = await mustOpen(card.id, (await ownerTokenFor(card)).token);
    expect(await owner.welcome()).toMatchObject({ level: "owner" });
    owner.close();

    const { res, sock: forged } = await openSocket(card.id, `${link.linkId}.AAAAAAAAAAAAAAAAAAAAAA`);
    expect(res.status).toBe(101);
    expect(await forged!.next("bye")).toEqual({ t: "bye", reason: "revoked" });
    expect((await forged!.waitClosed()).code).toBe(WS_CLOSE.bye);
    expect((await openSocket(card.id, null)).sock).toBeNull();
  });
});

describe("support/spies: spyEnv", () => {
  it("records the slot, the DO request and nothing for a bad token, and refuses a full key", async () => {
    const card = await seedCard({ title: "Spy" });
    const link = await seedLink(card);
    const spied = spyEnv(env, { rate: "allow" });
    const http = async (token: string): Promise<number> => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`${ORIGIN.shell}/${card.id}/${token}/data.json`), spied.env, ctx);
      await res.arrayBuffer();
      await waitOnExecutionContext(ctx);
      return res.status;
    };
    expect(await http(link.token)).toBe(200);
    expect(spied.slots()).toEqual([`${card.id}:l:${link.linkId}`]);
    expect(spied.doRequests()).toEqual([`ARTIFACT.dataJson ${card.id}`]);
    expect(spied.lines()).toEqual([
      `LINK_RATE.limit ${card.id}:l:${link.linkId}`,
      `ARTIFACT.idFromName ${card.id}`,
      `ARTIFACT.get ${card.id}`,
      `ARTIFACT.dataJson ${card.id}`,
    ]);

    spied.clear();
    expect(await http(`${link.linkId}.AAAAAAAAAAAAAAAAAAAAAA`)).toBe(404);
    expect(spied.calls).toEqual([]);

    spied.full.add(`${card.id}:l:${link.linkId}`);
    expect(await http(link.token)).toBe(429);
    expect(spied.doRequests()).toEqual([]);

    await spied.env.BUCKET.head(assetKey(card.id, card.rev, ASSET_ENTRY));
    expect(spied.r2()).toEqual([`head ${assetKey(card.id, card.rev, ASSET_ENTRY)}`]);
  });
});

describe("support/sync: whenSpaceSynced", () => {
  it("waits for the DO's Space chain, also for work chained while it waits; then kartka_list sees the card", async () => {
    const author = "sync-support@example.com";
    const card = await seedCard({ title: "Synced", author });
    const done: string[] = [];
    const later = (name: string, then?: () => void) => () =>
      new Promise<void>((r) =>
        setTimeout(() => {
          done.push(name);
          then?.();
          r();
        }, 30),
      );
    await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(card.id)), (i: ArtifactDO) => {
      const chain = (job: () => Promise<void>): void => void (i["spaceChain"] = i["spaceChain"].then(job));
      chain(later("first", () => chain(later("second"))));
    });
    await whenSpaceSynced(card.id);
    expect(done).toEqual(["first", "second"]);
    const list = await new McpClient(await signAccess(author)).ok("kartka_list", {});
    expect(list).toMatchObject({ artifacts: [{ id: card.id, title: "Synced" }] });
  });
});
