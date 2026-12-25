// ArtifactDO tests (ARCHITECTURE 3.1, 5.2): agentView, the data part of the agent view (ARCHITECTURE 9.10 step 7).
// Fixtures: ./support.ts.
import { newArtifactId, type LinkId } from "@kartka/proto/ids";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import {
  AGENT_VIEW_COUNT_ROWS_MAX,
  AGENT_VIEW_COUNTS_MAX,
  AGENT_VIEW_MAX_BYTES,
  type AgentView,
} from "../../../src/contracts/artifact-rpc.ts";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { DocStore } from "../../../src/do/store.ts";
import { nowSec } from "../../../src/lib/time.ts";
import {
  AUTHOR,
  EDITOR,
  addEditor,
  captureOpens,
  linkClaims,
  member,
  newLink,
  ownerClaims,
  restoreClockAfterEach,
  seed,
  setOp,
  viewMember,
  type Seeded,
} from "./support.ts";

restoreClockAfterEach();

describe("agentView (ARCHITECTURE 9.10 step 7)", () => {
  /** The head fields of `s` as the DO answers them. */
  async function headOf(s: Seeded): Promise<Omit<AgentView, "level" | "person">> {
    const m = await s.stub.getMeta(member(AUTHOR));
    if (!m.ok) throw new Error(m.error);
    return { id: s.id, title: m.meta.title, version: m.meta.version, rev: m.meta.rev, updatedAt: m.meta.updatedAt };
  }

  it("levels and person: a link's person, null for an owner token and a member; head has no data", async () => {
    const s = await seed("Shopping");
    const head = await headOf(s);
    const view = await newLink(s, "view", "Alice");
    const data = await newLink(s, "data", "Carol");
    const cases: [unknown, AgentView["level"], string | null][] = [
      [linkClaims(view), "view", "Alice"],
      [linkClaims(data), "data", "Carol"],
      [ownerClaims(s.author), "owner", null],
      [member(AUTHOR), "owner", null],
    ];
    for (const [caller, level, person] of cases) {
      const r = await s.stub.agentView(caller as never, { head: true });
      expect(r, level).toEqual({ ok: true, body: { ...head, level, person } });
      const full = await s.stub.agentView(caller as never);
      expect(full.ok && full.body).toMatchObject({ ...head, level, person, data: { docs: [], counts: {} } });
    }
  });

  it("refuses as dataJson does: a person's link hears not_found for every reason, an owner token why; view sessions and others", async () => {
    const s = await seed();
    const view = await newLink(s, "view");
    const soon = await newLink(s, "data", "Carol", Date.now() + 60_000);
    const editor = await addEditor(s);
    const no = (error: string) => ({ ok: false, error });

    // A person's link learns no reason (decision 119): revoked, expired and trashed are all not_found.
    await s.stub.revokeLink(member(AUTHOR), view.id);
    expect(await s.stub.agentView(linkClaims(view) as never)).toEqual(no("not_found"));
    expect(await s.stub.agentView(linkClaims(view) as never, { head: true })).toEqual(no("not_found"));
    ArtifactDO.clock = () => Date.now() + 120_000;
    expect(await s.stub.agentView(linkClaims(soon) as never)).toEqual(no("not_found"));
    ArtifactDO.clock = () => Date.now();
    expect(await s.stub.agentView(ownerClaims(s.author, nowSec() - 1) as never)).toEqual(no("expired"));
    await s.stub.removeMember(member(AUTHOR), EDITOR);
    expect(await s.stub.agentView(ownerClaims(editor) as never)).toEqual(no("revoked"));
    expect(await s.stub.agentView(member(EDITOR))).toEqual(no("not_found"));
    expect(await s.stub.agentView({ kind: "link", linkId: "zzzzzzzz" as LinkId })).toEqual(no("not_found"));

    // A view session never gets a text view (4.7); any other kind of caller is invalid.
    expect(await s.stub.agentView(viewMember(s.author) as never)).toEqual(no("not_found"));
    for (const caller of [{ kind: "content", rev: "r" }, { kind: "nobody" }, null, "link"]) {
      expect(await s.stub.agentView(caller as never), JSON.stringify(caller)).toEqual(no("invalid"));
    }
    // No artifact at all.
    expect(await artifactStub(env.ARTIFACT, newArtifactId()).agentView(member(AUTHOR))).toEqual(no("not_found"));

    // The trash is refused for owner tokens and members too, unlike getMeta; a person's link hears not_found.
    const data = await newLink(s, "data", "Dan");
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    for (const [caller, error] of [
      [linkClaims(data), "not_found"],
      [ownerClaims(s.author), "trashed"],
      [member(AUTHOR), "trashed"],
    ] as const) {
      expect(await s.stub.agentView(caller as never)).toEqual(no(error));
      expect(await s.stub.agentView(caller as never, { head: true })).toEqual(no(error));
    }
  });

  it("refuses bad options: head with after, an after that is not a document path, a head or noOpen that is not true", async () => {
    const s = await seed();
    const caller = ownerClaims(s.author) as never;
    const bad: unknown[] = [
      { head: true, after: "a/1" },
      { after: "a" },
      { after: "a/1/b" },
      { after: 5 },
      { head: false },
      { head: "yes" },
      { noOpen: false },
      { noOpen: 1 },
      "head",
      [],
    ];
    for (const opts of bad)
      expect(await s.stub.agentView(caller, opts as never), JSON.stringify(opts)).toEqual({
        ok: false,
        error: "invalid",
      });
  });

  it("pages every live document in path order under AGENT_VIEW_MAX_BYTES; a large one is a stub; counts on every page", async () => {
    const s = await seed();
    const text = "n".repeat(5000);
    const notes = Array.from({ length: 30 }, (_, i) => `notes/n${String(i).padStart(2, "0")}`);
    await s.stub.dataWrite(
      member(AUTHOR),
      notes.map((p) => setOp(p, { text })),
    );
    await s.stub.dataWrite(member(AUTHOR), [
      setOp("big/b1", { blob: "b".repeat(100_000) }),
      setOp("a/1", { x: 1 }),
      setOp("a/2", { x: 2 }),
    ]);
    await s.stub.dataWrite(member(AUTHOR), [setOp("a/3", { x: 3 })]);
    await s.stub.dataWrite(member(AUTHOR), [{ op: "delete", path: "a/3", ifVersion: 1 }]);
    const view = linkClaims(await newLink(s, "view")) as never;

    const pages: NonNullable<AgentView["data"]>[] = [];
    let after: string | undefined;
    do {
      const r = await s.stub.agentView(view, after === undefined ? { country: "DE" } : { after, country: "DE" });
      if (!r.ok) throw new Error(r.error);
      const d = r.body.data;
      if (d === undefined) throw new Error("no data");
      expect(d.docs.reduce((n, x) => n + JSON.stringify(x).length + 1, 0)).toBeLessThanOrEqual(AGENT_VIEW_MAX_BYTES);
      expect(d.counts).toEqual({ a: 2, big: 1, notes: 30 });
      expect(d.countsCut).toBeUndefined();
      expect(d.seq).toBe(4);
      if (d.more === true) expect(d.after).toBe(d.docs.at(-1)?.path);
      else expect(d.after).toBeUndefined();
      pages.push(d);
      after = d.more === true ? d.after : undefined;
    } while (after !== undefined);

    expect(pages.length).toBeGreaterThan(2);
    expect(pages.flatMap((p) => p.docs.map((d) => d.path))).toEqual(["a/1", "a/2", "big/b1", ...notes]);
    const stub = pages.flatMap((p) => p.docs).find((d) => d.path === "big/b1");
    expect(stub).toMatchObject({ path: "big/b1", v: 1, truncated: true });
    expect(stub !== undefined && "size" in stub && stub.size).toBeGreaterThan(100_000);
    expect(pages[0]?.docs[0]).toMatchObject({ path: "a/1", id: "1", data: { x: 1 }, v: 1 });
  });

  it("a member (the publish orphan check) gets the same documents and no counts pass", async () => {
    const s = await seed();
    await s.stub.dataWrite(member(AUTHOR), [setOp("a/1", { x: 1 }), setOp("a/2", { x: 2 }), setOp("b/1", { y: 1 })]);
    const link = await s.stub.agentView(linkClaims(await newLink(s, "view")) as never);
    const own = await s.stub.agentView(member(AUTHOR));
    if (!link.ok || !own.ok) throw new Error("agentView");
    expect(link.body.data?.counts).toEqual({ a: 2, b: 1 });
    expect(own.body.data).toEqual({ ...link.body.data, counts: {} });
  });

  it("logs one open via agent for a link or owner token without head, after and noOpen; data pages, head and members log none", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "Bob");
    await s.stub.dataWrite(member(AUTHOR), [setOp("a/1", {}), setOp("a/2", {})]);
    const points = await captureOpens(s);
    expect((await s.stub.agentView(linkClaims(link) as never, { country: "FR" })).ok).toBe(true);
    expect((await s.stub.agentView(ownerClaims(s.author) as never, { country: "DE" })).ok).toBe(true);
    const quiet = [
      { head: true as const },
      { after: "a/1" },
      { after: "a/1", country: "FR" },
      { noOpen: true as const },
      { noOpen: true as const, country: "FR" },
      { after: "a/1", noOpen: true as const },
    ];
    for (const opts of quiet) {
      expect((await s.stub.agentView(linkClaims(link) as never, opts)).ok).toBe(true);
    }
    expect((await s.stub.agentView(member(AUTHOR), { country: "DE" })).ok).toBe(true);
    expect((await s.stub.agentView(member(AUTHOR), { head: true })).ok).toBe(true);
    // A refused caller logs nothing either.
    await s.stub.revokeLink(member(AUTHOR), link.id);
    expect((await s.stub.agentView(linkClaims(link) as never)).ok).toBe(false);
    expect(points).toEqual([
      { indexes: [s.id], blobs: ["agent", "link", link.id, "Bob", "FR", ""], doubles: [1] },
      { indexes: [s.id], blobs: ["agent", "member", s.author.mid, "author", "DE", ""], doubles: [1] },
    ]);
  });

  it("head reads no documents; a full view makes one page and one counts pass with the caps; a cut is countsCut", async () => {
    // A Store fake over the real DocStore, on its prototype (the DO has no store seam): it records each page and
    // counts call, and its counts pass reads 2 keys, so three documents are a cut.
    const calls: string[] = [];
    const page = DocStore.prototype.page;
    const counts = DocStore.prototype.counts;
    const pages = vi.spyOn(DocStore.prototype, "page").mockImplementation(function (this: DocStore, query, opts) {
      calls.push(`page ${JSON.stringify(query)} ${JSON.stringify(opts)}`);
      return page.call(this, query, opts);
    });
    const passes = vi.spyOn(DocStore.prototype, "counts").mockImplementation(function (
      this: DocStore,
      rows,
      collections,
    ) {
      calls.push(`counts ${rows} ${collections}`);
      return counts.call(this, 2, collections);
    });
    try {
      const s = await seed();
      await s.stub.dataWrite(member(AUTHOR), [setOp("a/1", {}), setOp("a/2", {}), setOp("b/1", {})]);
      calls.length = 0;
      expect((await s.stub.agentView(ownerClaims(s.author) as never, { head: true })).ok).toBe(true);
      expect(calls).toEqual([]);
      const r = await s.stub.agentView(ownerClaims(s.author) as never);
      expect(r.ok && r.body.data).toMatchObject({ counts: { a: 2 }, countsCut: true });
      expect(r.ok && r.body.data?.docs.map((d) => d.path)).toEqual(["a/1", "a/2", "b/1"]);
      expect(calls).toEqual([
        `page null {"maxBytes":${AGENT_VIEW_MAX_BYTES}}`,
        `counts ${AGENT_VIEW_COUNT_ROWS_MAX} ${AGENT_VIEW_COUNTS_MAX}`,
      ]);
      calls.length = 0;
      await s.stub.agentView(ownerClaims(s.author) as never, { after: "a/1" });
      expect(calls[0]).toBe(`page null {"maxBytes":${AGENT_VIEW_MAX_BYTES},"cursor":{"by":"path","path":"a/1"}}`);
    } finally {
      pages.mockRestore();
      passes.mockRestore();
    }
  });
});
