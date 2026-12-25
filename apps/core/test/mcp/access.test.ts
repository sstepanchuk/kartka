// mcp access.ts: how a ref resolves (the owner tools act as the member, the read tools at a verified link's level), and
// follow URLs as refs end to end.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { newArtifactId, type ArtifactId, type LinkId } from "@kartka/proto/ids";
import { readAs, ownerAs, refused } from "../../src/mcp/access.ts";
import type { ToolContext } from "../../src/mcp/tool.ts";
import { answeredAs } from "../../src/mcp/errors.ts";
import { mintLinkToken, mintOwnerToken } from "../../src/tokens/mac.ts";
import { ORIGIN } from "@kartka/site/hosts";
import { McpClient, viaHandler } from "../support/mcp.ts";
import { PAGE, PNG_B64, revOf } from "../support/seed.ts";
import { signAccess } from "../support/access.ts";
import { realDeps } from "../support/deps.ts";

const ID = "abc123def456" as ArtifactId;
const ME = { kind: "member", email: "me@example.com" } as const;

/** The tool answer of an expected failure (mcp/errors.ts denied), as `{ error, ...details }`. */
async function failure(p: Promise<unknown> | (() => unknown)): Promise<{ error: string } & Record<string, unknown>> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    const r = answeredAs(e);
    if (r === null) throw e;
    const [c] = r.content;
    return JSON.parse(c?.type === "text" ? c.text : "null") as { error: string } & Record<string, unknown>;
  }
  throw new Error("expected a tool failure");
}

describe("refs", () => {
  const keys = env.K_LINK;
  const now = Math.floor(Date.now() / 1000);

  it("owner tools always act as the member", () => {
    expect(ownerAs(ID, ME)).toEqual({ id: ID, caller: ME });
    expect(ownerAs(`${ORIGIN.shell}/open/${ID}`, ME).caller).toBe(ME);
    expect(ownerAs(`${ORIGIN.shell}/${ID}/AbCdEfGh.AAAAAAAAAAAAAAAAAAAAAA/`, ME).caller).toBe(ME);
  });

  it("read tools act at a verified link's level", async () => {
    const linkToken = await mintLinkToken(env.K_LINK, ID, "AbCdEfGh" as LinkId);
    const t = await readAs(`${ORIGIN.shell}/${ID}/${linkToken}/data.json`, ME, keys);
    expect(t).toEqual({ id: ID, caller: { kind: "link", linkId: "AbCdEfGh" }, viaLink: true });
    // Forged MAC, garbage, an old invite URL.
    expect((await failure(readAs(`${ORIGIN.shell}/${ID}/AbCdEfGh.AAAAAAAAAAAAAAAAAAAAAA/`, ME, keys))).error).toBe(
      "invalid",
    );
    expect((await failure(readAs("http://example.com", ME, keys))).error).toBe("invalid");
    expect((await failure(readAs(`${ORIGIN.shell}/invite/${ID}/${linkToken}`, ME, keys))).error).toBe("invalid");
  });

  it("an owner-token URL of before decision 118 is the bare id: every tool acts as the member, the token unread (item B2)", async () => {
    const owner = await mintOwnerToken(env.K_LINK, ID, "Mid12345" as never, now);
    const a = "a1b2c3d4e5f6" as ArtifactId;
    for (const [token, card] of [
      [owner.token, ID],
      // Past its exp, or with a forged MAC: the same, as the token is never checked.
      [(await mintOwnerToken(env.K_LINK, ID, "Mid12345" as never, now - 13 * 3600)).token, ID],
      [`oMid12345.${now + 60}.AAAAAAAAAAAAAAAAAAAAAA`, ID],
      // Through another card: the path's card.
      [`${a}~${owner.token}`, ID],
    ] as const) {
      for (const tail of ["", "data.json", "index.md"]) {
        const url = `${ORIGIN.shell}/${card}/${token}/${tail}`;
        expect(await readAs(url, ME, keys), url).toEqual({ id: card, caller: ME, viaLink: false });
        expect(ownerAs(url, ME), url).toEqual({ id: card, caller: ME });
      }
    }
  });

  it("a follow URL (4.5, 4.11): the owner tools take its card id; every tool that would act with a token refuses it", async () => {
    const a = "a1b2c3d4e5f6" as ArtifactId;
    const root = await mintLinkToken(env.K_LINK, a, "AbCdEfGh" as LinkId);
    for (const tail of ["", "data.json", "index.md"]) {
      const url = `${ORIGIN.shell}/${ID}/${a}~${root}/${tail}`;
      // The member acts on the path's card B; the token, and so card A, is ignored, as a link's is.
      expect(ownerAs(url, ME), url).toEqual({ id: ID, caller: ME });
      const f = await failure(readAs(url, ME, keys));
      expect(f.error, url).toBe("invalid");
      expect(f).toMatchObject({ field: "ref", reason: expect.stringContaining("pass the page id") });
    }
  });
});

describe("refused: a link's refusal (decision 119)", () => {
  /** A context whose card has `member` (or no one) for every email, counting the lookups. */
  function ctxOf(member: boolean): { ctx: ToolContext; asked: string[] } {
    const asked: string[] = [];
    const artifact = () => ({
      getMemberByEmail: async (email: string) => {
        asked.push(email);
        return member ? { mid: "Mm1_x-Z9", email, role: "editor" } : null;
      },
    });
    return { ctx: { deps: { ...realDeps(), artifact } as unknown as ToolContext["deps"], me: ME }, asked };
  }

  it("every access refusal through a link asks whether the caller is a member: only a member hears why", async () => {
    for (const error of ["not_found", "revoked", "expired", "trashed"] as const) {
      const outsider = ctxOf(false);
      expect((await failure(refused(outsider.ctx, { id: ID, viaLink: true }, error))).error, error).toBe("not_found");
      expect(outsider.asked, error).toEqual([ME.email]);
      const member = ctxOf(true);
      expect((await failure(refused(member.ctx, { id: ID, viaLink: true }, error))).error, error).toBe(error);
    }
  });

  it("any other refusal, or one not through a link, is told as it is, with no lookup", async () => {
    for (const [error, viaLink] of [
      ["forbidden", true],
      ["rate_limited", true],
      ["revoked", false],
    ] as const) {
      const c = ctxOf(false);
      expect((await failure(refused(c.ctx, { id: ID, viaLink }, error))).error, error).toBe(error);
      expect(c.asked, error).toEqual([]);
    }
  });
});

async function client(email: string, deps = realDeps()): Promise<McpClient> {
  return new McpClient(await signAccess(email), { transport: viaHandler(deps) });
}

async function publish(c: McpClient, title = "Shopping"): Promise<{ id: ArtifactId; version: number; rev: string }> {
  const r = await c.ok("kartka_publish", {
    title,
    files: [
      { path: "index.html", text: PAGE },
      { path: "app.js", text: "console.log('hi');" },
      { path: "img/dot.png", base64: PNG_B64 },
    ],
  });
  // No rev and no file list in the answer (7.1): the tests that need the rev read it from the DO. agent_view comes
  // because index.html is new (7).
  expect(Object.keys(r)).toEqual(["id", "title", "version", "open_url", "agent_view"]);
  const id = r["id"] as ArtifactId;
  return { id, version: r["version"] as number, rev: await revOf(id) };
}

describe("follow URLs as refs (ARCHITECTURE 4.5, 4.11)", () => {
  it("the tools that act with a token refuse a follow URL; the owner tools take its card id; link_log shows from", async () => {
    const deps = realDeps();
    const me = "follow-ref@example.com";
    const c = await client(me, deps);
    const { id } = await publish(c, "Recipe");
    const from = newArtifactId();
    const root = await mintLinkToken(env.K_LINK, from, "AbCdEfGh" as LinkId);
    const url = `${ORIGIN.shell}/${id}/${from}~${root}/`;
    const refusals: [string, Record<string, unknown>][] = [
      ["kartka_read", { ref: url }], // the outline (7.1)
      ["kartka_read", { ref: url, path: "index.html" }],
      ["data_get", { ref: url, path: "tasks/t1" }],
      ["data_query", { ref: url }], // the collections overview (7.1)
      ["data_query", { ref: url, collection: "tasks" }],
      ["data_write", { ref: url, ops: [{ op: "set", path: "tasks/t1", data: {} }] }],
      ["files_list", { ref: url }],
      ["kartka_show", { ref: url }],
      ["viewer_open", { ref: url }],
    ];
    for (const [tool, args] of refusals) {
      expect(await c.err(tool, args), tool).toMatchObject({ error: "invalid", field: "ref" });
    }
    // An owner tool acts as the member on the path's card; the token is ignored.
    const link = await c.ok("link_create", { ref: url, person: "Alice", level: "view" });
    expect(link["url"]).toMatch(new RegExp(`^${ORIGIN.shell}/${id}/[^~/]+/$`));
    const at = Date.UTC(2026, 11, 20, 10, 0, 0);
    deps.opensFake.events = [
      { at, via: "ws", subject: "link", id: "AbCdEfGh", person: "Ann", country: null, from },
      { at: at - 1000, via: "ws", subject: "link", id: link["link_id"] as string, person: "Alice", country: null },
    ];
    const log = await c.ok("link_log", { ref: url, events: true });
    expect(log["events"]).toEqual([
      { at: "2026-12-20T10:00:00Z", person: "Ann", via: "ws", link_id: "AbCdEfGh", from },
      { at: "2026-12-20T09:59:59Z", person: "Alice", via: "ws", link_id: link["link_id"] },
    ]);
    // The summary keeps the follow's row apart and names the card it came through (4.11 item 10).
    deps.opensFake.events.push({
      at: at - 2000,
      via: "agent",
      subject: "link",
      id: "AbCdEfGh",
      person: "Ann",
      country: null,
    });
    const people = await c.ok("link_log", { ref: url });
    expect(people["people"]).toEqual([
      {
        person: "Ann",
        link_id: "AbCdEfGh",
        opens: 1,
        first: "2026-12-20T10:00:00Z",
        last: "2026-12-20T10:00:00Z",
        via: ["ws"],
        from,
      },
      {
        person: "Alice",
        link_id: link["link_id"],
        opens: 1,
        first: "2026-12-20T09:59:59Z",
        last: "2026-12-20T09:59:59Z",
        via: ["ws"],
      },
      {
        person: "Ann",
        link_id: "AbCdEfGh",
        opens: 1,
        first: "2026-12-20T09:59:58Z",
        last: "2026-12-20T09:59:58Z",
        via: ["agent"],
      },
    ]);
  });
});
