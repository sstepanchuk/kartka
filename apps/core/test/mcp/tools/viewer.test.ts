// The chat card (ARCHITECTURE 9.7, decision 46): its tools (kartka_show, viewer_open), the card `_meta`, and the viewer
// resource, over the real ArtifactDO, SpaceDO and R2. The shell module's viewer parses these texts with the proto
// parsers, so the tests run every result through them too.
import {
  CARD_TOOLS,
  VIEWER_MIME,
  VIEWER_OPEN_TOOL,
  VIEWER_URI,
  parseCardToolResult,
  parseViewerOpenResult,
} from "@kartka/proto/viewer";
import type { ArtifactId, LinkId } from "@kartka/proto/ids";
import { env } from "cloudflare:workers";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { describe, expect, it } from "vitest";
import type { Caller } from "../../../src/contracts/artifact-rpc.ts";
import VIEWER_HTML from "../../../src/generated/viewer.gen.ts";
import { HOST, ORIGIN } from "@kartka/site/hosts";
import { cardUrl, openUrl, shellUrl } from "@kartka/site/address";
import { mintOwnerToken, verifyViewToken, type ViewClaims } from "../../../src/tokens/mac.ts";
import { VIEW_TTL_S } from "@kartka/proto/address";
import { McpClient, textOf, type ToolResult, viaHandler } from "../../support/mcp.ts";
import { PAGE } from "../../support/seed.ts";
import { signAccess } from "../../support/access.ts";
import { realDeps } from "../../support/deps.ts";

type Rec = Record<string, unknown>;

const OWNER = "card-owner@example.com";
const STRANGER = "card-stranger@example.com";
const EDITOR = "card-editor@example.com";

async function client(email: string, deps = realDeps()): Promise<McpClient> {
  return new McpClient(await signAccess(email), { transport: viaHandler(deps) });
}

async function publish(c: McpClient, title = "Card"): Promise<ArtifactId> {
  const r = await c.ok("kartka_publish", { title, files: [{ path: "index.html", text: PAGE }] });
  return r["id"] as ArtifactId;
}

/** A tool result as the card reads it: exactly one text block, no structuredContent (ARCHITECTURE 7). */
function oneText(r: ToolResult): string {
  expect(r.structuredContent).toBeUndefined();
  expect(r.content).toHaveLength(1);
  expect(r.content?.[0]?.type).toBe("text");
  return textOf(r);
}

/** A viewer_open session, verified with K_VIEW the way the shell host's routes do (4.7). */
async function sessionClaims(id: ArtifactId, text: string): Promise<ViewClaims | null> {
  const r = parseViewerOpenResult(text);
  expect(r, text).not.toBeNull();
  return verifyViewToken(env.K_VIEW, id, r?.session ?? "");
}

function stub(id: ArtifactId) {
  return realDeps().artifact(id);
}

describe("kartka_show", () => {
  it("by id, open_url or an owner link: the member's card; open_url is the owner sign-in", async () => {
    const c = await client(OWNER);
    const id = await publish(c, "Groceries");
    const mid = (await stub(id).getMemberByEmail(OWNER))?.mid;
    if (mid === undefined) throw new Error("no member");
    const owner = await mintOwnerToken(env.K_LINK, id, mid);
    // open_url is the readable signed-in address (decision 128); the sign-in entry and an old slug still name the card.
    const want = { id, title: "Groceries", version: 1, open_url: cardUrl(id, "Groceries") };
    expect(want.open_url).toBe(`${ORIGIN.shell}/groceries-${id}`);
    for (const ref of [
      id,
      openUrl(id),
      cardUrl(id, "Groceries"),
      `${ORIGIN.shell}/old-name-${id}`,
      shellUrl(id, owner.token),
    ]) {
      const text = oneText(await c.call("kartka_show", { ref }));
      expect(JSON.parse(text), ref).toEqual(want);
      expect(parseCardToolResult(text)).toEqual({ id, title: "Groceries", open_url: cardUrl(id, "Groceries") });
    }
    await c.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Hello", new: "Hi" }] });
    expect((await c.ok("kartka_show", { ref: id }))["version"]).toBe(2);
  });

  it("by a person's link: that link's level, and open_url is that same link; a stranger without it gets not_found", async () => {
    const owner = await client(OWNER);
    const stranger = await client(STRANGER);
    const id = await publish(owner, "Shared");
    const link = await owner.ok("link_create", { ref: id, person: "Alice", level: "data" });
    const url = link["url"] as string;
    // A stranger acts through the link; the owner who passes the link sees the link's card too (4.5).
    for (const c of [stranger, owner]) {
      expect(await c.ok("kartka_show", { ref: url })).toEqual({ id, title: "Shared", version: 1, open_url: url });
      const claims = await sessionClaims(id, oneText(await c.call(VIEWER_OPEN_TOOL, { ref: url })));
      // The same link session for both: a member of the card gets no mark (decision 119), so the card answers as the link.
      expect(claims).toEqual({ kind: "view", subject: "link", linkId: link["link_id"], exp: expect.any(Number) });
      expect(await stub(id).resolveAccess(claims as Caller)).toMatchObject({
        ok: true,
        level: "data",
        person: "Alice",
      });
    }
    expect(await stranger.err("kartka_show", { ref: id })).toMatchObject({ error: "not_found" });
    expect(await stranger.err(VIEWER_OPEN_TOOL, { ref: id })).toMatchObject({ error: "not_found" });
    expect(await stranger.err("kartka_show", { ref: openUrl(id) })).toMatchObject({ error: "not_found" });
    // A revoked link ends both. A stranger learns no reason, a member of the card hears it (decision 119).
    await owner.ok("link_revoke", { ref: id, link_id: link["link_id"] });
    expect(await stranger.err("kartka_show", { ref: url })).toMatchObject({ error: "not_found" });
    expect(await stranger.err(VIEWER_OPEN_TOOL, { ref: url })).toMatchObject({ error: "not_found" });
    expect(await owner.err("kartka_show", { ref: url })).toMatchObject({ error: "revoked" });
    expect(await owner.err(VIEWER_OPEN_TOOL, { ref: url })).toMatchObject({ error: "revoked" });
  });

  it("a dead link as ref (decision 119): a member hears why on every tool, anyone else not_found; one more DO request on a failure only", async () => {
    const owner = await client(OWNER);
    const id = await publish(owner, "Dead");
    await owner.ok("member", { ref: id, email: EDITOR });
    const link = await owner.ok("link_create", { ref: id, person: "Eve", level: "data" });
    const url = link["url"] as string;
    let asks = 0;
    const deps = realDeps({
      artifact: (a) => {
        const s = artifactStub(env.ARTIFACT, a);
        return new Proxy(s, { get: (t, k) => (k === "getMemberByEmail" && asks++, Reflect.get(t, k)) });
      },
    });
    const editor = await client(EDITOR, deps);
    const stranger = await client(STRANGER, deps);
    const calls: [string, Record<string, unknown>][] = [
      ["kartka_show", { ref: url }],
      [VIEWER_OPEN_TOOL, { ref: url }],
      ["kartka_read", { ref: url }],
      ["data_get", { ref: url, path: "t/1" }],
      ["data_query", { ref: url }],
      ["data_query", { ref: url, collection: "t" }],
      ["data_write", { ref: url, ops: [{ op: "set", path: "t/1", data: { a: 1 } }] }],
      ["files_list", { ref: url }],
    ];
    // A live link: no membership request, viewer_open included.
    for (const [tool, args] of calls) expect((await stranger.call(tool, args)).isError, tool).not.toBe(true);
    // The editor through the same link (its own doc, as a second `set` of t/1 is a conflict).
    for (const [tool, args] of calls) {
      const own = tool === "data_write" ? { ...args, ops: [{ op: "set", path: "t/2", data: { a: 2 } }] } : args;
      expect((await editor.call(tool, own)).isError, tool).not.toBe(true);
    }
    expect(asks).toBe(0);
    await owner.ok("link_revoke", { ref: id, link_id: link["link_id"] });
    for (const [tool, args] of calls) {
      expect(await stranger.err(tool, args), tool).toMatchObject({ error: "not_found" });
      expect(await editor.err(tool, args), tool).toMatchObject({ error: "revoked" });
    }
    expect(asks).toBe(2 * calls.length);
    // The trash: the member hears trashed with its hint, the stranger not_found.
    const live = await owner.ok("link_create", { ref: id, person: "Fay", level: "view" });
    await owner.ok("kartka_trash", { ref: id });
    expect(await editor.err("data_get", { ref: live["url"], path: "t/1" })).toMatchObject({
      error: "trashed",
      hint: expect.any(String),
    });
    expect(await stranger.err("data_get", { ref: live["url"], path: "t/1" })).toMatchObject({ error: "not_found" });
  });

  it("a trashed artifact answers trashed, for the member (whom getMeta lets through) and for a link", async () => {
    const c = await client(OWNER);
    const id = await publish(c, "Bin");
    const link = await c.ok("link_create", { ref: id, person: "Bob", level: "view" });
    await c.ok("kartka_trash", { ref: id });
    for (const ref of [id, openUrl(id), link["url"] as string]) {
      for (const tool of ["kartka_show", VIEWER_OPEN_TOOL]) {
        const r = await c.call(tool, { ref });
        expect(r.isError, `${tool} ${ref}`).toBe(true);
        expect(JSON.parse(oneText(r)), `${tool} ${ref}`).toMatchObject({ error: "trashed", hint: expect.any(String) });
      }
    }
    await c.ok("kartka_trash", { ref: id, restore: true });
    expect((await c.ok("kartka_show", { ref: id }))["id"]).toBe(id);
  });

  it("checks the ref and a link's MAC before any DO", async () => {
    const throwing = realDeps({
      artifact: () => {
        throw new Error("must not touch a DO");
      },
    });
    const c = await client(OWNER, throwing);
    const forged = `${ORIGIN.shell}/abc123def456/AAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA/`;
    for (const tool of ["kartka_show", VIEWER_OPEN_TOOL]) {
      for (const ref of [forged, "nope", "https://evil.example/abc123def456/"]) {
        expect(await c.err(tool, { ref }), `${tool} ${ref}`).toMatchObject({ error: "invalid", field: "ref" });
      }
    }
  });
});

describe("viewer_open", () => {
  it("mints a 10-minute session for the member, readable only with K_VIEW, that the DO accepts", async () => {
    const at = Date.now();
    const c = await client(OWNER, realDeps({ now: () => at }));
    const id = await publish(c, "Live");
    const text = oneText(await c.call(VIEWER_OPEN_TOOL, { ref: id }));
    const body = JSON.parse(text) as Rec;
    expect(Object.keys(body).sort()).toEqual(["exp", "id", "open_url", "session", "title"]);
    const exp = Math.floor(at / 1000) + VIEW_TTL_S;
    expect(body).toMatchObject({ id, title: "Live", exp: exp * 1000, open_url: cardUrl(id, "Live") });
    expect(parseViewerOpenResult(text)).toEqual(body);
    const mid = (await stub(id).getMemberByEmail(OWNER))?.mid;
    const claims = await verifyViewToken(env.K_VIEW, id, body["session"] as string, Math.floor(at / 1000));
    expect(claims).toEqual({ kind: "view", subject: "member", mid, exp });
    // Ten minutes ahead, and no further.
    expect(await verifyViewToken(env.K_VIEW, id, body["session"] as string, exp)).toBeNull();
    expect(await verifyViewToken(env.K_LINK, id, body["session"] as string, Math.floor(at / 1000))).toBeNull();
    expect(await stub(id).resolveAccess(claims as Caller)).toMatchObject({
      ok: true,
      level: "owner",
      person: "card-owner",
    });
  });

  it("an owner link resolves to its member", async () => {
    const c = await client(OWNER);
    const id = await publish(c);
    const mid = (await stub(id).getMemberByEmail(OWNER))?.mid;
    if (mid === undefined) throw new Error("no member");
    const owner = await mintOwnerToken(env.K_LINK, id, mid);
    const body = await c.ok(VIEWER_OPEN_TOOL, { ref: shellUrl(id, owner.token) });
    expect(body["open_url"]).toBe(cardUrl(id, "Card"));
    expect(await verifyViewToken(env.K_VIEW, id, body["session"] as string)).toMatchObject({ subject: "member", mid });
  });

  it("the viewer's ref rule: each card tool's open_url, given back to viewer_open, names that card's subject", async () => {
    const c = await client(OWNER);
    const stranger = await client(STRANGER);
    const pub = oneText(await c.call("kartka_publish", { title: "Rule", files: [{ path: "index.html", text: PAGE }] }));
    const published = parseCardToolResult(pub);
    if (published === null) throw new Error(pub);
    const id = published.id;
    // kartka_edit mounts no card now (decision 117), but a card that an older server mounted for one gets its result
    // again when the host reloads it, so the rule holds for its result too.
    const edited = parseCardToolResult(
      oneText(await c.call("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Hello", new: "Hi" }] })),
    );
    // kartka_publish and kartka_edit always give the owner sign-in: the member's card (9.7 step 2).
    for (const r of [published, edited]) {
      expect(r?.open_url).toBe(cardUrl(id, "Rule"));
      const claims = await sessionClaims(id, oneText(await c.call(VIEWER_OPEN_TOOL, { ref: r?.open_url ?? "" })));
      expect(claims).toMatchObject({ subject: "member" });
    }
    // kartka_show with a person's link gives that link, and the card opens as that person.
    const link = await c.ok("link_create", { ref: id, person: "Carol", level: "view" });
    const shown = parseCardToolResult(oneText(await stranger.call("kartka_show", { ref: link["url"] as string })));
    expect(shown?.open_url).toBe(link["url"]);
    const claims = await sessionClaims(
      id,
      oneText(await stranger.call(VIEWER_OPEN_TOOL, { ref: shown?.open_url ?? "" })),
    );
    expect(claims).toMatchObject({ subject: "link", linkId: link["link_id"] as LinkId });
    // A signed-in address with an old slug (the card renamed since) still names the member's card.
    const stale = await sessionClaims(
      id,
      oneText(await c.call(VIEWER_OPEN_TOOL, { ref: `${ORIGIN.shell}/old-${id}` })),
    );
    expect(stale).toMatchObject({ subject: "member" });
  });
});

describe("tools/list and the viewer resource", () => {
  it("the card tools carry the viewer `_meta`, viewer_open is app-only, with exact titles and descriptions", async () => {
    const c = await client(OWNER);
    const tools = ((await c.rpc("tools/list", {}))["result"] as { tools: Rec[] }).tools;
    const byName = new Map(tools.map((t) => [t["name"], t]));
    const card = { ui: { visibility: ["model"], resourceUri: VIEWER_URI }, "ui/resourceUri": VIEWER_URI };
    // A card shows on a create and on request, never after an edit (decision 117).
    expect(CARD_TOOLS).toEqual(["kartka_publish", "kartka_show"]);
    for (const name of CARD_TOOLS) expect(byName.get(name)?.["_meta"], name).toEqual(card);
    expect(byName.get("kartka_edit")?.["_meta"]).toEqual({ ui: { visibility: ["model"] } });
    for (const t of tools)
      if (!(CARD_TOOLS as readonly unknown[]).includes(t["name"]))
        expect(JSON.stringify(t["_meta"]), String(t["name"])).not.toContain(VIEWER_URI);
    expect(byName.get(VIEWER_OPEN_TOOL)?.["_meta"]).toEqual({ ui: { visibility: ["app"] } });
    expect(byName.get("kartka_show")).toMatchObject({
      title: "Show artifact",
      description:
        "Show an artifact as a live card in this chat, only when the person asks; a shown card updates itself.",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
    });
    expect(byName.get(VIEWER_OPEN_TOOL)).toMatchObject({
      title: "View session",
      description: "Used by the kartka card only.",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: { ref: { type: "string" } }, required: ["ref"] },
    });
    for (const t of tools) expect(t["outputSchema"], String(t["name"])).toBeUndefined();
  });

  it("initialize offers resources; resources/list and resources/read give the viewer, from memory", async () => {
    // The card's own requests touch no DO (ARCHITECTURE 11).
    const throwing = realDeps({
      artifact: () => {
        throw new Error("must not touch a DO");
      },
      space: () => {
        throw new Error("must not touch a DO");
      },
    });
    const c = await client(OWNER, throwing);
    const init = await c.rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "card", version: "1" },
    });
    expect((init["result"] as { capabilities: Rec }).capabilities["resources"]).toBeDefined();

    const list = ((await c.rpc("resources/list", {}))["result"] as { resources: Rec[] }).resources;
    expect(list).toEqual([
      {
        uri: "ui://kartka/viewer-v1",
        name: "kartka_viewer",
        title: "kartka viewer",
        description: "Live kartka page card.",
        mimeType: "text/html;profile=mcp-app",
      },
    ]);

    const read = (await c.rpc("resources/read", { uri: VIEWER_URI }))["result"] as { contents: Rec[] };
    // Written out here so a drift in viewer.ts fails (9.7): no domain, frameDomains or permissions.
    expect(read.contents).toEqual([
      {
        uri: "ui://kartka/viewer-v1",
        mimeType: "text/html;profile=mcp-app",
        text: VIEWER_HTML,
        _meta: {
          ui: {
            csp: {
              connectDomains: [ORIGIN.shell, `wss://${HOST.shell}`, ORIGIN.content],
              resourceDomains: [
                "https://cdnjs.cloudflare.com",
                "https://cdn.jsdelivr.net",
                "https://unpkg.com",
                "https://fonts.googleapis.com",
                "https://fonts.gstatic.com",
                // The page's own files and outside images, only through the signed proxy under /img/ (9.9,
                // Q92); never a wildcard and no other origin.
                ORIGIN.content,
              ],
            },
            prefersBorder: true,
          },
        },
      },
    ]);
    expect(VIEWER_MIME).toBe("text/html;profile=mcp-app");
    expect(String(read.contents[0]?.["text"]).toLowerCase().startsWith("<!doctype html>")).toBe(true);

    // Any other URI is not a resource of this server.
    const other = await c.rpc("resources/read", { uri: "ui://kartka/viewer-v0" });
    expect(other["error"]).toBeDefined();
  });
});
