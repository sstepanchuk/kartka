// mcp tools/sharing.ts: the share links and the members end to end over the real ArtifactDO, SpaceDO and R2, with a
// fake opens log.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ArtifactId } from "@kartka/proto/ids";
import type { ArtifactStub } from "../../../src/contracts/stubs.ts";
import { SHARE_LINKS_WORKING_MAX } from "@kartka/proto/share";
import { OPENS_GROUPS_MAX } from "../../../src/analytics/opens.ts";
import { verifyLinkToken } from "../../../src/tokens/mac.ts";
import { parseRef } from "@kartka/site/address";
import { McpClient, viaHandler } from "../../support/mcp.ts";
import { PAGE, PNG_B64, revOf } from "../../support/seed.ts";
import { whenSpaceSynced } from "../../support/sync.ts";
import { signAccess } from "../../support/access.ts";
import { realDeps } from "../../support/deps.ts";
import { ORIGIN } from "@kartka/site/hosts";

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

// A DO stub that fails the test if touched: proves a check happened before any DO request.
const throwingArtifact = (): ArtifactStub => {
  throw new Error("a DO was touched");
};

describe("links", () => {
  it("create, list (re-minted URL), use as a non-member at the link's level, revoke", async () => {
    const owner = await client("linker@example.com");
    const other = await client("friend@example.com");
    const { id } = await publish(owner, "Links");

    const data = await owner.ok("link_create", { ref: id, person: "Alice", level: "data" });
    const view = await owner.ok("link_create", { ref: id, person: "Bob", level: "view", expires_in: 3600 });
    // About the new link only (7.1): no id, no nulls; expires_at only when it expires.
    expect(data).toEqual({ link_id: expect.any(String), person: "Alice", level: "data", url: expect.any(String) });
    expect(Object.keys(view)).toEqual(["link_id", "person", "level", "url", "expires_at"]);
    const dataUrl = data["url"] as string;
    const ref = parseRef(dataUrl);
    expect(ref?.kind).toBe("link");
    if (ref?.kind !== "link") throw new Error("unreachable");
    expect(await verifyLinkToken(env.K_LINK, id, ref.token)).toEqual({ kind: "link", linkId: data["link_id"] });

    const listed = await owner.ok("link_list", { ref: id });
    const links = listed["links"] as Record<string, unknown>[];
    expect(links.map((l) => l["link_id"]).sort()).toEqual([data["link_id"], view["link_id"]].sort());
    expect(links.find((l) => l["link_id"] === data["link_id"])?.["url"]).toBe(dataUrl);

    // A non-member acts through the link: data level can write, view level cannot.
    expect((await other.err("data_get", { ref: id, path: "tasks/t1" }))["error"]).toBe("not_found");
    const w = await other.ok("data_write", {
      ref: dataUrl,
      ops: [{ op: "set", path: "tasks/t1", data: { title: "Bread" } }],
    });
    expect(w["versions"]).toEqual([1]);
    const viewWrite = await other.err("data_write", {
      ref: view["url"],
      ops: [{ op: "set", path: "tasks/t2", data: { title: "Milk" } }],
    });
    expect(viewWrite["error"]).toBe("forbidden");
    expect((await other.ok("data_get", { ref: view["url"], path: "tasks/t1" }))["doc"]).toMatchObject({
      data: { title: "Bread" },
      v: 1,
    });
    // Links never grant owner tools.
    expect((await other.err("link_list", { ref: dataUrl }))["error"]).toBe("not_found");
    expect(
      (await other.err("kartka_edit", { ref: dataUrl, base_version: 1, edits: [{ old: "a", new: "b" }] }))["error"],
    ).toBe("not_found");

    // A member who passes a view link still writes as themselves.
    const own = await owner.ok("data_write", {
      ref: view["url"],
      ops: [{ op: "set", path: "tasks/t3", data: { x: 1 } }],
    });
    expect(own["versions"]).toEqual([1]);

    const revoked = await owner.ok("link_revoke", { ref: id, link_id: data["link_id"] });
    expect(typeof revoked["revoked_at"]).toBe("string");
    expect(await owner.err("link_revoke", { ref: id, link_id: "AAAAAAAA" })).toEqual({
      error: "not_found",
      reason: "no such link or artifact; link_list shows the link ids",
    });
    const after = (await owner.ok("link_list", { ref: id }))["links"] as Record<string, unknown>[];
    // A dead link: revoked_at and no url; a live one: url and no revoked_at, never an active field or a null.
    const dead = after.find((l) => l["link_id"] === data["link_id"]);
    expect(Object.keys(dead ?? {})).toEqual(["link_id", "person", "level", "created_at", "revoked_at"]);
    expect(Object.keys(after.find((l) => l["link_id"] === view["link_id"]) ?? {})).toEqual([
      "link_id",
      "person",
      "level",
      "created_at",
      "expires_at",
      "url",
    ]);
    // Through the dead link a non-member learns no reason, a member of the card hears it (decision 119).
    expect((await other.err("data_get", { ref: dataUrl, path: "tasks/t1" }))["error"]).toBe("not_found");
    expect((await owner.err("data_get", { ref: dataUrl, path: "tasks/t1" }))["error"]).toBe("revoked");
  });

  it("link_create past SHARE_LINKS_WORKING_MAX working links is too_large with the next step (decision 120)", async () => {
    const deps = realDeps();
    const owner = await client("capper@example.com", deps);
    const { id } = await publish(owner, "Cap");
    const me = { kind: "member", email: "capper@example.com" } as const;
    let first = "";
    for (let i = 0; i < SHARE_LINKS_WORKING_MAX; i++) {
      const r = await deps.artifact(id).createLink(me, { person: `P${i}`, level: "view", expiresAt: null });
      if (!r.ok) throw new Error(r.error);
      if (i === 0) first = r.link.id;
    }
    expect(await owner.err("link_create", { ref: id, person: "One more", level: "view" })).toEqual({
      error: "too_large",
      reason: "at most 100 working links; revoke one with link_revoke",
    });
    await owner.ok("link_revoke", { ref: id, link_id: first });
    expect(await owner.ok("link_create", { ref: id, person: "One more", level: "view" })).toMatchObject({
      person: "One more",
    });
  });

  it("checks a link's MAC and the arguments before any DO", async () => {
    const c = await client("linker@example.com", realDeps({ artifact: throwingArtifact }));
    const forged = `${ORIGIN.shell}/abc123def456/AAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA/`;
    expect((await c.err("data_get", { ref: forged, path: "tasks/t1" }))["error"]).toBe("invalid");
    expect((await c.err("data_get", { ref: "abc123def456", path: "tasks" }))["error"]).toBe("invalid");
    expect((await c.err("data_query", { ref: "abc123def456", collection: "tasks/t1" }))["error"]).toBe("invalid");
    expect((await c.err("data_query", { ref: "abc123def456", collection: "t", limit: 0 }))["error"]).toBe("invalid");
    expect((await c.err("data_write", { ref: "abc123def456", ops: [] }))["error"]).toBe("invalid");
    expect((await c.err("data_write", { ref: forged, ops: [{ op: "set", path: "a/b", data: {} }] }))["error"]).toBe(
      "invalid",
    );
    for (const writeId of ["bad key.1", "run-0001", "run-0001.01", "short.1", `${"a".repeat(63)}.1`]) {
      const e = await c.err("data_write", {
        ref: "abc123def456",
        ops: [{ op: "set", path: "a/b", data: {} }],
        writeId,
      });
      expect(e, writeId).toMatchObject({ error: "invalid", field: "writeId" });
    }
    // A path that is not collection/id names the op and the form (documents in answers carry only their id).
    const bare = await c.err("data_write", {
      ref: "abc123def456",
      ops: [
        { op: "set", path: "a/b", data: {} },
        { op: "delete", path: "t1" },
      ],
    });
    expect(bare).toEqual({ error: "invalid", field: "ops[1].path", reason: 'collection/id, e.g. "tasks/t1"' });
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ op: "delete", path: `a/${i}` }));
    expect((await c.err("data_write", { ref: "abc123def456", ops: tooMany }))["error"]).toBe("too_large");
    expect((await c.err("link_revoke", { ref: "abc123def456", link_id: "no" }))["error"]).toBe("invalid");
    expect((await c.err("link_create", { ref: "abc123def456", person: " ", level: "view" }))["error"]).toBe("invalid");
    expect(
      (await c.err("link_create", { ref: "abc123def456", person: "A", level: "view", expires_in: 5 }))["error"],
    ).toBe("invalid");
    // The DO's rule for a person, now with a field (decision 120): before the DO, like the other checks.
    expect(await c.err("link_create", { ref: "abc123def456", person: "A\nB", level: "view" })).toEqual({
      error: "invalid",
      field: "person",
      reason: "no control, bidi, line break or invisible format characters (joiners pass)",
    });
    // Wider than C0 (decision 120): a bidi override is refused the same way.
    expect(await c.err("link_create", { ref: "abc123def456", person: "Ann\u202egnp", level: "view" })).toMatchObject({
      field: "person",
    });
    expect(
      (await c.err("kartka_read", { ref: `${ORIGIN.shell}/invite/abc123def456/AAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA` }))[
        "error"
      ],
    ).toBe("invalid");
  });

  it("link_log: a summary row per link or member by default; events: true lists each open (7.1)", async () => {
    const deps = realDeps();
    const owner = await client("logger@example.com", deps);
    const { id } = await publish(owner, "Log");
    const link = await owner.ok("link_create", { ref: id, person: "Alice", level: "view" });
    const lid = link["link_id"] as string;
    const at = Date.UTC(2026, 11, 20, 10, 0, 0);
    deps.opensFake.events = [
      { at, via: "ws", subject: "link", id: lid, person: "Alice", country: "DE" },
      { at: at - 1000, via: "data.json", subject: "link", id: lid, person: "Alice", country: null },
      // The owner looked at Alice's link as a card in Claude (4.7): told apart from Alice opening it.
      { at: at - 2000, via: "chat", subject: "link", id: lid, person: "Alice", country: "DE" },
      { at: at + 500, via: "ws", subject: "member", id: "m-internal", person: "logger", country: null },
    ];
    // The summary: newest last open first; a member row has no id (a member id is internal).
    expect(await owner.ok("link_log", { ref: id })).toEqual({
      id,
      people: [
        {
          person: "logger",
          member: true,
          opens: 1,
          first: "2026-12-20T10:00:00Z",
          last: "2026-12-20T10:00:00Z",
          via: ["ws"],
        },
        {
          person: "Alice",
          link_id: lid,
          opens: 3,
          first: "2026-12-20T09:59:58Z",
          last: "2026-12-20T10:00:00Z",
          via: ["chat", "data.json", "ws"],
          countries: ["DE"],
        },
      ],
    });
    expect(deps.opensFake.calls.at(-1)).toEqual({ artifactId: id, opts: { summary: true } });
    await owner.ok("link_log", { ref: id, link_id: lid, since: "2026-12-01T00:00:00Z" });
    expect(deps.opensFake.calls.at(-1)).toEqual({
      artifactId: id,
      opts: { summary: true, id: lid, since: Date.UTC(2026, 11, 1) },
    });

    const log = await owner.ok("link_log", {
      ref: id,
      link_id: lid,
      since: "2026-12-01T00:00:00Z",
      events: true,
      limit: 10,
    });
    expect(log).toEqual({
      id,
      events: [
        { at: "2026-12-20T10:00:00Z", person: "Alice", via: "ws", link_id: lid, country: "DE" },
        { at: "2026-12-20T09:59:59Z", person: "Alice", via: "data.json", link_id: lid },
        { at: "2026-12-20T09:59:58Z", person: "Alice", via: "chat", link_id: lid, country: "DE" },
      ],
    });
    expect(deps.opensFake.calls.at(-1)).toEqual({
      artifactId: id,
      opts: { limit: 11, id: lid, since: Date.UTC(2026, 11, 1) },
    });
    const all = (await owner.ok("link_log", { ref: id, events: true }))["events"] as Record<string, unknown>[];
    expect(all[0]).toEqual({ at: "2026-12-20T10:00:00Z", person: "logger", via: "ws", member: true });

    // limit and cursor page the raw events only.
    for (const extra of [{ limit: 10 }, { cursor: "eyJrIjoibyJ9" }]) {
      const e = await owner.err("link_log", { ref: id, ...extra });
      expect(e).toMatchObject({
        error: "invalid",
        field: Object.keys(extra)[0],
        reason: "limit and cursor page the raw events: add events: true",
      });
    }
    expect((await owner.err("link_log", { ref: id, since: "yesterday" }))["error"]).toBe("invalid");
  });

  it("link_log checks access and queries the log together; a refusal wins over the query's answer or error", async () => {
    const deps = realDeps();
    const owner = await client("log-race@example.com", deps);
    const { id } = await publish(owner, "Race");
    deps.opensFake.events = [
      { at: Date.UTC(2026, 11, 20), via: "ws", subject: "link", id: "AbCdEfGh", person: "Alice", country: null },
    ];
    const stranger = await client("nosy@example.com", deps);
    for (const events of [false, true]) {
      const e = await stranger.err("link_log", { ref: id, events });
      expect(e).toMatchObject({ error: "not_found" });
      expect(JSON.stringify(e)).not.toContain("Alice");
    }
    // The query fails while the access check refuses: the refusal is the answer, not internal.
    const broken = {
      list: () => Promise.reject(new Error("AE down")),
      summary: () => Promise.reject(new Error("AE down")),
    };
    const nosy = await client("nosy@example.com", realDeps({ opens: broken }));
    expect(await nosy.err("link_log", { ref: id })).toMatchObject({ error: "not_found" });
    expect(await nosy.err("link_log", { ref: id, events: true })).toMatchObject({ error: "not_found" });
    // For the owner the query's failure stays a failure.
    const mine = await client("log-race@example.com", realDeps({ opens: broken }));
    expect((await mine.err("link_log", { ref: id }))["error"]).toBe("internal");
  });

  it("link_log sets cut when the query hit its group cap", async () => {
    const at = Date.UTC(2026, 11, 20);
    const groups = Array.from({ length: OPENS_GROUPS_MAX }, (_, i) => ({
      subject: "link" as const,
      id: "AbCdEfGh",
      person: "Alice",
      via: "ws" as const,
      country: `C${i}`,
      opens: 1,
      first: at - i * 1000,
      last: at - i * 1000,
    }));
    const deps = realDeps();
    deps.opens = { list: async () => [], summary: async () => groups };
    const c = await client("log-cut@example.com", deps);
    const { id } = await publish(c, "Cut");
    const r = await c.ok("link_log", { ref: id });
    expect(r["cut"]).toBe(true);
    expect((r["people"] as Record<string, unknown>[])[0]).toMatchObject({ person: "Alice", opens: OPENS_GROUPS_MAX });
  });
});

describe("members", () => {
  it("member by email: the author adds and removes, editors work like owners except the trash and members", async () => {
    const alice = await client("alice@example.com");
    const me = await client("Me@Example.com");
    const third = await client("third@example.com");
    const { id } = await publish(alice, "Shared plan");

    expect((await me.err("kartka_read", { ref: id }))["error"]).toBe("not_found");
    const added = await alice.ok("member", { ref: id, email: " Me@Example.com " });
    expect(added).toEqual({
      id,
      email: "me@example.com",
      added: true,
      members: [
        { email: "alice@example.com", role: "author" },
        { email: "me@example.com", role: "editor" },
      ],
    });
    expect((await alice.ok("member", { ref: id, email: "me@example.com" }))["added"]).toBe(false);
    expect(await alice.err("member", { ref: id, email: "not an email" })).toMatchObject({
      error: "invalid",
      field: "email",
    });
    expect(await alice.err("member", { ref: id, email: "not an email", remove: true })).toMatchObject({
      error: "invalid",
      field: "email",
    });

    await whenSpaceSynced(id);
    const listed = (await me.ok("kartka_list", {}))["artifacts"] as Record<string, unknown>[];
    expect(listed.find((a) => a["id"] === id)).toMatchObject({ role: "editor", title: "Shared plan" });

    // An editor works like an owner, except for the trash and the members.
    const edited = await me.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: "Hello", new: "Hi" }] });
    expect(edited["version"]).toBe(2);
    expect((await me.err("kartka_trash", { ref: id }))["error"]).toBe("forbidden");
    expect((await me.err("kartka_trash", { ref: id, restore: true }))["error"]).toBe("forbidden");
    expect((await me.err("member", { ref: id, email: "third@example.com" }))["error"]).toBe("forbidden");
    await alice.ok("member", { ref: id, email: "third@example.com" });
    expect((await me.err("member", { ref: id, email: "third@example.com", remove: true }))["error"]).toBe("forbidden");
    expect((await me.err("member", { ref: id, email: "alice@example.com", remove: true }))["error"]).toBe("forbidden");
    expect((await alice.err("member", { ref: id, email: "alice@example.com", remove: true }))["error"]).toBe(
      "forbidden",
    );
    // The author's Space sees the new version's title row too.
    await whenSpaceSynced(id);
    const authorList = (await alice.ok("kartka_list", { query: "shared" }))["artifacts"] as Record<string, unknown>[];
    expect(authorList.map((a) => a["id"])).toContain(id);
    // role only for an artifact shared with you.
    expect(authorList.find((a) => a["id"] === id)?.["role"]).toBeUndefined();
    const editorList = (await me.ok("kartka_list", { query: "shared" }))["artifacts"] as Record<string, unknown>[];
    expect(editorList.find((a) => a["id"] === id)?.["role"]).toBe("editor");

    const links = await alice.ok("link_list", { ref: id });
    expect(links["members"]).toEqual([
      { email: "alice@example.com", role: "author" },
      { email: "me@example.com", role: "editor" },
      { email: "third@example.com", role: "editor" },
    ]);

    const removed = await alice.ok("member", { ref: id, email: "THIRD@example.com", remove: true });
    expect(removed).toEqual({
      id,
      email: "third@example.com",
      removed: true,
      members: [
        { email: "alice@example.com", role: "author" },
        { email: "me@example.com", role: "editor" },
      ],
    });
    expect((await third.err("kartka_read", { ref: id }))["error"]).toBe("not_found");
    await whenSpaceSynced(id);
    expect(((await third.ok("kartka_list", {}))["artifacts"] as { id: string }[]).map((a) => a.id)).not.toContain(id);
    expect((await alice.ok("member", { ref: id, email: "third@example.com", remove: true }))["removed"]).toBe(false);
  });

  it("an editor leaves with their own email", async () => {
    const author = await client("lead@example.com");
    const ed = await client("helper@example.com");
    const { id } = await publish(author, "Team");
    await author.ok("member", { ref: id, email: "helper@example.com" });
    expect((await ed.chunk("kartka_read", { ref: id })).head["version"]).toBe(1);
    expect(await ed.ok("member", { ref: id, email: "helper@example.com", remove: true })).toEqual({
      id,
      email: "helper@example.com",
      removed: true,
      left: true,
    });
    await whenSpaceSynced(id);
    expect(((await ed.ok("kartka_list", {}))["artifacts"] as { id: string }[]).map((a) => a.id)).not.toContain(id);
    expect((await ed.err("kartka_read", { ref: id }))["error"]).toBe("not_found");
    expect((await author.ok("link_list", { ref: id }))["members"]).toEqual([
      { email: "lead@example.com", role: "author" },
    ]);
  });
});
