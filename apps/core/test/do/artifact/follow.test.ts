// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/follow.ts: links between cards: vouch,
// follow access, follow sockets, cuts and the fan-out (ARCHITECTURE 4.11 items 5 to 10). Fixtures:
// ./support.ts.
import { newArtifactId, newFileId, newRevision, type ArtifactId } from "@kartka/proto/ids";
import { WS_CLOSE } from "@kartka/proto/ws";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { asciiJson, FOLLOW_CLAIMS_MAX, parseSocketClaims } from "../../../src/contracts/forward.ts";
import {
  FOLLOW_CUT_MS,
  FOLLOW_RECHECK_MS,
  LIST_FILES_LIMIT_MAX,
  type Caller,
  type FollowClaims,
  type FollowCut,
  type Reach,
} from "../../../src/contracts/artifact-rpc.ts";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { nowSec } from "../../../src/lib/time.ts";
import { type SocketClaims } from "../../../src/tokens/mac.ts";
import {
  AUTHOR,
  EDITOR,
  addEditor,
  captureOpens,
  Client,
  connect,
  linkClaims,
  manifest,
  member,
  newLink,
  ownerClaims,
  restoreClockAfterEach,
  setOp,
  upgrade,
  viewLink,
  viewMember,
  type Seeded,
} from "./support.ts";

restoreClockAfterEach();

describe("links between cards: vouch, follow access, follow sockets, cuts and the fan-out (4.11)", () => {
  const OWNER2 = "owner2@example.com";

  /** A card with the edges and the opt-in that a publish sends. */
  async function card(opts: { author?: string; links?: ArtifactId[]; reach?: Reach | null } = {}): Promise<Seeded> {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const r = await stub.create({
      id,
      title: "Card",
      author: opts.author ?? AUTHOR,
      rev: newRevision(1),
      manifest: manifest(),
      ...(opts.links !== undefined ? { links: opts.links } : {}),
      ...(opts.reach !== undefined ? { reach: opts.reach } : {}),
    });
    if (!r.ok) throw new Error(`card: ${r.error}`);
    return { id, stub, raw: env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), author: r.member };
  }

  /** The next commit input of `s` (as `caller`, whose access reads the meta). */
  async function nextOf(s: Seeded, extra: Record<string, unknown> = {}, by: Caller = member(AUTHOR)): Promise<never> {
    const m = await s.stub.getMeta(by);
    if (!m.ok) throw new Error(m.error);
    return {
      baseVersion: m.meta.version,
      rev: newRevision(m.meta.version + 1),
      manifest: manifest(),
      ...extra,
    } as never;
  }

  /** What the Worker sends B after A vouched (routes/people/serve.ts vouch). Throws when A refuses. */
  async function vouched(a: Seeded, root: SocketClaims, b: ArtifactId): Promise<FollowClaims> {
    const r = await a.stub.vouch(root as never, b);
    if (!r.ok) throw new Error(`vouch: ${r.error}`);
    return { kind: "follow", from: a.id, ...r.vouch };
  }

  /** B with `reach`; A, by the same author, links to B; a link of A at `level`. */
  async function pair(reach: Reach | null = "view", level: "view" | "data" = "data") {
    const b = await card({ reach });
    const a = await card({ links: [b.id] });
    const link = await newLink(a, level, "Alice");
    return { a, b, link };
  }

  async function follow(b: Seeded, claims: unknown): Promise<Client> {
    return new Client(await b.stub.fetch(upgrade(claims)));
  }

  /** The tags and attachment of every socket of `s` that has `tag`. */
  async function sockets(s: Seeded, tag?: string): Promise<{ tags: string[]; att: unknown }[]> {
    return runInDurableObject(s.raw, (_i, st) =>
      st.getWebSockets(tag).map((ws) => ({ tags: st.getTags(ws), att: ws.deserializeAttachment() as unknown })),
    );
  }

  /** Replaces the ARTIFACT namespace that `s`'s instance fans out through; `fail` calls throw first. */
  async function spyFanOut(s: Seeded, fail = 0): Promise<{ calls: [string, FollowCut][]; done: () => Promise<void> }> {
    const calls: [string, FollowCut][] = [];
    let failures = fail;
    let restore = (): void => {};
    await runInDurableObject(s.raw, (i: ArtifactDO) => {
      const e = (i as unknown as { env: { ARTIFACT: unknown } }).env;
      const real = e.ARTIFACT;
      e.ARTIFACT = {
        idFromName: (name: string) => ({ name }),
        get: (id: { name: string }) => ({
          followCut: async (cut: FollowCut) => {
            calls.push([id.name, cut]);
            if (failures-- > 0) throw new Error("down");
          },
        }),
      };
      restore = () => {
        e.ARTIFACT = real;
      };
    });
    // Waits for the fan-out that waitUntil runs, then puts the real namespace back.
    const done = async (): Promise<void> => {
      await runInDurableObject(s.raw, async (i: ArtifactDO) => {
        await Promise.all([...(i as unknown as { fanning: Set<Promise<void>> }).fanning]);
      });
      restore();
    };
    return { calls, done };
  }

  /** Waits for the real fan-out of `s` to land. */
  async function settled(s: Seeded): Promise<void> {
    await runInDurableObject(s.raw, async (i: ArtifactDO) => {
      await Promise.all([...(i as unknown as { fanning: Set<Promise<void>> }).fanning]);
    });
  }

  describe("vouch (step 4)", () => {
    it("answers for a link root and an owner root: who the root is, and who vouches for the edge", async () => {
      const { a, b, link } = await pair();
      const until = Date.now() + 3_600_000;
      const timed = await newLink(a, "view", "Bob", until);
      expect(await a.stub.vouch(linkClaims(link) as never, b.id)).toEqual({
        ok: true,
        vouch: {
          root: "link",
          rootId: link.id,
          level: "data",
          person: "Alice",
          publisher: AUTHOR,
          member: null,
          until: null,
        },
      });
      expect(await a.stub.vouch(linkClaims(timed) as never, b.id)).toMatchObject({
        ok: true,
        vouch: { level: "view", until },
      });
      expect(await a.stub.vouch(ownerClaims(a.author) as never, b.id)).toEqual({
        ok: true,
        vouch: {
          root: "member",
          rootId: a.author.mid,
          level: "owner",
          person: "author",
          publisher: AUTHOR,
          member: AUTHOR,
          until: null,
        },
      });
    });

    it("refuses with not_found for every reason", async () => {
      const { a, b, link } = await pair();
      const no = { ok: false, error: "not_found" };
      const c = await card({ reach: "view" });
      const revoked = await newLink(a, "data", "Rev");
      await a.stub.revokeLink(member(AUTHOR), revoked.id);
      const expiring = await newLink(a, "data", "Exp", Date.now() + 60_000);
      const editor = await addEditor(a);
      const editorRoot = ownerClaims(editor);
      await a.stub.removeMember(member(AUTHOR), EDITOR);
      const cases: [string, unknown, unknown][] = [
        ["a revoked link", linkClaims(revoked), b.id],
        ["an owner token past its exp", ownerClaims(a.author, nowSec() - 1), b.id],
        ["a removed member's owner token", editorRoot, b.id],
        ["a card that is not an edge", linkClaims(link), c.id],
        ["A itself", linkClaims(link), a.id],
        ["a bad id", linkClaims(link), "NOTANID"],
        ["a view session as root", viewLink(link), b.id],
        ["a follow as root", { kind: "follow" }, b.id],
        ["junk", null, b.id],
      ];
      for (const [why, root, to] of cases) expect(await a.stub.vouch(root as never, to as never), why).toEqual(no);
      ArtifactDO.clock = () => Date.now() + 120_000;
      expect(await a.stub.vouch(linkClaims(expiring) as never, b.id), "an expired link").toEqual(no);
      ArtifactDO.clock = () => Date.now();
      // A in the trash.
      await a.stub.trash(member(AUTHOR));
      expect(await a.stub.vouch(linkClaims(link) as never, b.id), "a trashed A").toEqual(no);
    });

    it("refuses when the edge's voucher left A, and for a card from before the deploy (no links key)", async () => {
      const b = await card({ reach: "view" });
      const a = await card();
      const link = await newLink(a, "data");
      // Before the deploy: no edges, so nothing is vouched for, whatever A's page says.
      expect(await a.stub.vouch(linkClaims(link) as never, b.id)).toEqual({ ok: false, error: "not_found" });
      // An editor publishes the edge, then leaves: the edge has no voucher who is a member.
      await addEditor(a);
      expect((await a.stub.commitVersion(member(EDITOR), await nextOf(a, { links: [b.id] }, member(EDITOR)))).ok).toBe(
        true,
      );
      expect((await a.stub.vouch(linkClaims(link) as never, b.id)).ok).toBe(true);
      await a.stub.removeMember(member(EDITOR), EDITOR);
      expect(await a.stub.vouch(linkClaims(link) as never, b.id)).toEqual({ ok: false, error: "not_found" });
    });

    it("the voucher is the member who added the edge, never a later committer (4.11 item 13)", async () => {
      // The author's card P opted in; an editor of A who is no member of P adds an edge to it.
      const p = await card({ reach: "view" });
      const q = await card({ reach: "view" });
      const a = await card();
      await addEditor(a);
      const link = await newLink(a, "data");
      expect((await a.stub.commitVersion(member(EDITOR), await nextOf(a, { links: [p.id] }, member(EDITOR)))).ok).toBe(
        true,
      );
      // The author's later commit keeps P and adds Q: P stays the editor's, Q is the author's.
      const r = await a.stub.commitVersion(member(AUTHOR), await nextOf(a, { links: [p.id, q.id] }));
      expect(r.ok && r.vouched).toEqual([q.id]);
      const toP = await vouched(a, linkClaims(link), p.id);
      expect(toP.publisher).toBe(EDITOR);
      expect(await p.stub.dataJson(toP)).toEqual({ ok: false, error: "not_found" });
      const toQ = await vouched(a, linkClaims(link), q.id);
      expect(toQ.publisher).toBe(AUTHOR);
      expect((await q.stub.dataJson(toQ)).ok).toBe(true);
      // The author removes the editor: the edge P has no voucher who is a member, and no later commit takes it over.
      await a.stub.removeMember(member(AUTHOR), EDITOR);
      expect(await a.stub.vouch(linkClaims(link) as never, p.id)).toEqual({ ok: false, error: "not_found" });
      expect((await a.stub.commitVersion(member(AUTHOR), await nextOf(a, { links: [p.id, q.id] }))).ok).toBe(true);
      expect(await a.stub.vouch(linkClaims(link) as never, p.id)).toEqual({ ok: false, error: "not_found" });
    });
  });

  describe("follow access on B (step 5)", () => {
    it("needs B's reach; the level is the lower of the root's level and the reach", async () => {
      const levels: [Reach | null, "view" | "data", string | null][] = [
        [null, "data", null],
        ["view", "data", "view"],
        ["view", "view", "view"],
        ["data", "data", "data"],
        ["data", "view", "view"],
      ];
      for (const [reach, level, want] of levels) {
        const { a, b, link } = await pair(reach, level);
        const claims = await vouched(a, linkClaims(link), b.id);
        const r = await b.stub.dataJson(claims);
        if (want === null) expect(r, `${reach}/${level}`).toEqual({ ok: false, error: "not_found" });
        else expect(r.ok && r.body.level, `${reach}/${level}`).toBe(want);
      }
    });

    it("an owner root: owner on a card of the same member; the reach level through the voucher otherwise", async () => {
      // Same author: the member opens their own card, as at /open/<B>.
      const { a, b } = await pair("view");
      const own = await vouched(a, ownerClaims(a.author), b.id);
      const r = await b.stub.agentView(own, { head: true });
      expect(r.ok && [r.body.level, r.body.person]).toEqual(["owner", null]);
      // An editor of A who is no member of B: the reach level, through the edge's voucher (a member of B).
      const editor = await addEditor(a);
      const viaPublisher = await vouched(a, ownerClaims(editor), b.id);
      const v = await b.stub.agentView(viaPublisher, { head: true });
      expect(v.ok && v.body.level).toBe("view");
      // Deviation 1 (DECISIONS 88): an owner root needs B's reach too.
      const closed = await card({ reach: null });
      const a2 = await card({ links: [closed.id] });
      expect(await closed.stub.agentView(await vouched(a2, ownerClaims(a2.author), closed.id), { head: true })).toEqual(
        {
          ok: false,
          error: "not_found",
        },
      );
    });

    it("the delegation rule: the edge's voucher must be a member of B", async () => {
      // B belongs to another owner and opted in; A's author is no member of B.
      const b = await card({ author: OWNER2, reach: "data" });
      const a = await card({ links: [b.id] });
      const link = await newLink(a, "data");
      const claims = await vouched(a, linkClaims(link), b.id);
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      expect(await b.stub.agentView(await vouched(a, ownerClaims(a.author), b.id))).toEqual({
        ok: false,
        error: "not_found",
      });
      // Once B's author adds the voucher, the same claims open B.
      expect((await b.stub.addMember(member(OWNER2), AUTHOR)).ok).toBe(true);
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
    });

    it("a trashed or unknown B, a fresh cut, an expired root link, A = B and bad claims: not_found, never trashed", async () => {
      const { a, b, link } = await pair("data");
      const claims = await vouched(a, linkClaims(link), b.id);
      const no = { ok: false, error: "not_found" };
      expect(await b.stub.dataJson({ ...claims, from: b.id })).toEqual(no);
      expect(await b.stub.dataJson({ ...claims, until: Date.now() - 1 })).toEqual(no);
      for (const bad of [
        { ...claims, extra: 1 },
        { ...claims, level: "owner" },
        { ...claims, member: AUTHOR },
        { ...claims, publisher: "Author@example.com" },
        { ...claims, rootId: "x" },
        { ...claims, person: "" },
        { ...claims, root: "view" },
      ]) {
        expect(await b.stub.dataJson(bad as never), JSON.stringify(bad)).toEqual(no);
      }
      const unknown = artifactStub(env.ARTIFACT, newArtifactId());
      expect(await unknown.dataJson(claims)).toEqual(no);
      await b.stub.trash(member(AUTHOR));
      expect(await b.stub.dataJson(claims)).toEqual(no);
      expect(await b.stub.agentView(claims)).toEqual(no);
    });

    it("only the follow routes' methods take a follow; every other method answers not_found", async () => {
      const { a, b } = await pair("data");
      // Owner level on B: the strongest follow there is.
      const claims = await vouched(a, ownerClaims(a.author), b.id);
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
      const no = { ok: false, error: "not_found" };
      expect(await b.stub.getMeta(claims)).toEqual(no);
      expect(await b.stub.resolveAccess(claims)).toEqual(no);
      expect(await b.stub.createLink(claims as never, { person: "X", level: "data", expiresAt: null })).toEqual(no);
      expect(await b.stub.listLinks(claims as never)).toEqual(no);
      expect(await b.stub.dataGet(claims, "a/b" as never)).toEqual(no);
      expect(await b.stub.dataWrite(claims, [setOp("a/b", { x: 1 })])).toEqual(no);
      expect(await b.stub.listFiles(claims, { limit: 1 })).toEqual(no);
      expect(await b.stub.commitVersion(claims, await nextOf(b))).toEqual(no);
      // The collections overview (decision 75) is refused to a follow too.
      expect(await b.stub.dataCollections(claims)).toEqual(no);
    });

    it("uploads: canUpload and recordFile at data, forbidden at view; files.by is the person; forgetFile", async () => {
      const { a, b, link } = await pair("data");
      const claims = await vouched(a, linkClaims(link), b.id);
      expect(await b.stub.canUpload(claims, 10)).toEqual({ ok: true });
      const fileId = newFileId();
      const r = await b.stub.recordFile(claims, { id: fileId, name: "a.png", type: "image/png", size: 10 });
      expect(r.ok && r.file.by).toBe("Alice");
      expect(await b.stub.forgetFile(claims, fileId)).toEqual({ ok: true });
      const files = await b.stub.listFiles(member(AUTHOR), { limit: LIST_FILES_LIMIT_MAX });
      expect(files.ok && files.files).toEqual([]);
      const { a: a2, b: b2, link: viewLinkOfA } = await pair("view", "data");
      const viewClaims = await vouched(a2, linkClaims(viewLinkOfA), b2.id);
      expect(await b2.stub.canUpload(viewClaims, 10)).toEqual({ ok: false, error: "forbidden" });
      expect(
        await b2.stub.recordFile(viewClaims, { id: newFileId(), name: "a.png", type: "image/png", size: 10 }),
      ).toEqual({
        ok: false,
        error: "forbidden",
      });
    });

    it("dataJson and agentView log the root and `from` in the sixth blob; agentView gives B's own links", async () => {
      const c = await card({ reach: "view" });
      const b = await card({ reach: "view", links: [c.id] });
      const a = await card({ links: [b.id] });
      const link = await newLink(a, "data", "Bob");
      const claims = await vouched(a, linkClaims(link), b.id);
      const points = await captureOpens(b);
      const v = await b.stub.agentView(claims, { country: "FR" });
      expect(v.ok && [v.body.level, v.body.person, v.body.links]).toEqual(["view", "Bob", [c.id]]);
      await b.stub.agentView(claims, { noOpen: true });
      await b.stub.dataJson(claims, { country: "DE" });
      expect(points).toEqual([
        { indexes: [b.id], blobs: ["agent", "link", link.id, "Bob", "FR", a.id], doubles: [1] },
        { indexes: [b.id], blobs: ["data.json", "link", link.id, "Bob", "DE", a.id], doubles: [1] },
      ]);
      // A refusal logs nothing.
      await b.stub.dataJson({ ...claims, from: b.id });
      expect(points).toHaveLength(2);
    });
  });

  describe("follow sockets on B (item 8)", () => {
    it("the attachment and exactly four tags; welcome at the follow's level; the open logged with from", async () => {
      const { a, b, link } = await pair("view", "data");
      const claims = await vouched(a, linkClaims(link), b.id);
      const points = await captureOpens(b);
      const direct = await connect(b, linkClaims(await newLink(b, "data", "Direct")));
      const c = await follow(b, claims);
      expect(c.res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
      const w = await c.hello();
      expect([w.level, w.person]).toEqual(["view", "Alice"]);
      const [s] = await sockets(b, "f");
      expect(s?.tags).toEqual(["f", `f:${a.id}`, `f:${a.id}:l:${link.id}`, `m:${b.author.mid}`]);
      expect(s?.att).toMatchObject({
        kind: "follow",
        id: link.id,
        from: a.id,
        root: "link",
        level: "view",
        person: "Alice",
        by: "Alice",
        until: null,
      });
      const att = s?.att as { recheckAt: number };
      expect(att.recheckAt).toBeGreaterThan(Date.now() + FOLLOW_RECHECK_MS - 60_000);
      // Never an l: tag: B's own link revocations do not touch it, and B's direct sockets are not follows.
      expect((await sockets(b)).filter((x) => x.tags.some((t) => t.startsWith("l:")))).toHaveLength(1);
      expect(points.at(-1)).toEqual({
        indexes: [b.id],
        blobs: ["ws", "link", link.id, "Alice", "FR", a.id],
        doubles: [1],
      });
      // At view, writes are refused.
      c.send({ t: "write", rid: 1, ops: [setOp("a/b", { x: 1 })] });
      expect(await c.next()).toMatchObject({ t: "ack", rid: 1, error: "forbidden" });
      c.close();
      direct.close();
    });

    it("an owner-root follow at owner level carries B's own member mid and its email as `by`", async () => {
      const { a, b } = await pair("data");
      const c = await follow(b, await vouched(a, ownerClaims(a.author), b.id));
      expect((await c.hello()).level).toBe("owner");
      const [s] = await sockets(b, "f");
      expect(s?.tags).toEqual(["f", `f:${a.id}`, `f:${a.id}:m:${a.author.mid}`, `m:${b.author.mid}`]);
      expect(s?.att).toMatchObject({ kind: "follow", id: a.author.mid, root: "member", by: AUTHOR, until: null });
      c.close();
    });

    it("a refusal is `bye revoked` for every reason, also for a trashed or unknown B", async () => {
      const { a, b, link } = await pair("view");
      const claims = await vouched(a, linkClaims(link), b.id);
      const unknown = { stub: artifactStub(env.ARTIFACT, newArtifactId()) } as Seeded;
      const closed = await card({ reach: null });
      for (const [why, target, c] of [
        ["no reach", closed, claims],
        ["A = B", b, { ...claims, from: b.id }],
        ["unknown B", unknown, claims],
      ] as [string, Seeded, unknown][]) {
        const ws = await follow(target, c);
        expect(await ws.next(), why).toEqual({ t: "bye", reason: "revoked" });
        expect(await ws.closed, why).toEqual({ code: WS_CLOSE.bye, reason: "bye" });
      }
      // An open follow socket gets `bye revoked` when B goes to the trash, as a person's link does (decision 119).
      const open = await follow(b, claims);
      await open.hello();
      await b.stub.trash(member(AUTHOR));
      expect(await open.next()).toEqual({ t: "bye", reason: "revoked" });
      const ws = await follow(b, claims);
      expect(await ws.next()).toEqual({ t: "bye", reason: "revoked" });
    });

    it("until passed: bye revoked (decision 119); recheckAt passed: close 4001 without bye, on a message and on a push", async () => {
      const { a, b } = await pair("data");
      const timed = await newLink(a, "data", "Tim", Date.now() + 60_000);
      const c = await follow(b, await vouched(a, linkClaims(timed), b.id));
      await c.hello();
      ArtifactDO.clock = () => Date.now() + 120_000;
      c.send({ t: "ct_req" });
      expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
      ArtifactDO.clock = () => Date.now();

      const link = await newLink(a, "data", "Rec");
      const claims = await vouched(a, linkClaims(link), b.id);
      const onMessage = await follow(b, claims);
      const onPush = await follow(b, claims);
      await onMessage.hello();
      await onPush.hello();
      ArtifactDO.clock = () => Date.now() + FOLLOW_RECHECK_MS + 1;
      onMessage.send({ t: "ct_req" });
      expect(await onMessage.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await onMessage.idle()).toEqual([]);
      // A write by B's owner pushes `changes`: the follow socket past its time is closed instead.
      await b.stub.dataWrite(member(AUTHOR), [setOp("a/b", { x: 1 })]);
      expect(await onPush.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await onPush.idle()).toEqual([]);
    });

    it("B's own removeMember cuts the follow sockets that the removed member carried (tag m:<mid>)", async () => {
      // A belongs to OWNER2, who is an editor of B: A's links reach B through that membership.
      const b = await card({ reach: "data" });
      const a = await card({ author: OWNER2, links: [b.id] });
      const added = await b.stub.addMember(member(AUTHOR), OWNER2);
      if (!added.ok) throw new Error(added.error);
      const r = await a.stub.createLink(member(OWNER2), { person: "Ann", level: "data", expiresAt: null });
      if (!r.ok) throw new Error(r.error);
      const c = await follow(b, await vouched(a, linkClaims(r.link), b.id));
      expect((await c.hello()).level).toBe("data");
      const [s] = await sockets(b, "f");
      expect(s?.tags.at(-1)).toBe(`m:${added.member.mid}`);
      await b.stub.removeMember(member(AUTHOR), OWNER2);
      expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
    });

    it("a commit of B that changes its reach closes the follow sockets with 4001 before the reload; direct sockets only reload", async () => {
      const { a, b, link } = await pair("view");
      const claims = await vouched(a, linkClaims(link), b.id);
      const f = await follow(b, claims);
      const d = await connect(b, linkClaims(await newLink(b, "data", "Direct")));
      await f.hello();
      await d.hello();
      // The same reach: nothing closes.
      expect((await b.stub.commitVersion(member(AUTHOR), await nextOf(b, { reach: "view" }))).ok).toBe(true);
      expect((await f.next()).t).toBe("reload");
      expect((await d.next()).t).toBe("reload");
      // Another reach: the follow socket closes first, so the reload and its content token never reach it.
      expect((await b.stub.commitVersion(member(AUTHOR), await nextOf(b, { reach: "data" }))).ok).toBe(true);
      expect((await d.next()).t).toBe("reload");
      expect(await f.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await f.idle()).toEqual([]);
      // No reach: the new version is closed to links, and a follow socket gets no reload and no ct for it.
      const g = await follow(b, claims);
      await g.hello();
      expect((await b.stub.commitVersion(member(AUTHOR), await nextOf(b, { reach: null }))).ok).toBe(true);
      expect((await d.next()).t).toBe("reload");
      expect(await g.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await g.idle()).toEqual([]);
      expect(await d.idle()).toEqual([]);
      d.close();
    });

    it("parses the claims header strictly: ASCII-escaped non-ASCII text, at most FOLLOW_CLAIMS_MAX characters", async () => {
      const b = await card({ reach: "view" });
      const a = await card({ links: [b.id] });
      const r = await a.stub.createLink(member(AUTHOR), { person: "Оля", level: "data", expiresAt: null });
      if (!r.ok) throw new Error(r.error);
      const claims = await vouched(a, linkClaims(r.link), b.id);
      expect(parseSocketClaims(asciiJson(claims))).toEqual(claims);
      expect(asciiJson(claims)).toMatch(/^[\x20-\x7e]+$/);
      const c = new Client(await b.stub.fetch(upgrade(asciiJson(claims))));
      expect((await c.hello()).person).toBe("Оля");
      c.close();
      expect(parseSocketClaims(JSON.stringify({ ...claims, person: "x".repeat(FOLLOW_CLAIMS_MAX) }))).toBeNull();
      expect(parseSocketClaims(JSON.stringify({ ...claims, extra: true }))).toBeNull();
      // The other kinds keep their 512-character cap.
      expect(parseSocketClaims(JSON.stringify({ kind: "link", linkId: r.link.id }) + " ".repeat(600))).toBeNull();
    });
  });

  describe("followCut (item 9)", () => {
    it("cut by root: bye revoked to that root's follow sockets and a 60 s refusal of it; others stay", async () => {
      const { a, b, link } = await pair("data");
      const other = await newLink(a, "data", "Other");
      const claims = await vouched(a, linkClaims(link), b.id);
      const otherClaims = await vouched(a, linkClaims(other), b.id);
      const hit = await follow(b, claims);
      const kept = await follow(b, otherClaims);
      await hit.hello();
      await kept.hello();
      await b.stub.followCut({ from: a.id, root: `l:${link.id}`, mode: "cut" });
      expect(await hit.next()).toEqual({ t: "bye", reason: "revoked" });
      expect(await kept.idle()).toEqual([]);
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      expect((await b.stub.dataJson(otherClaims)).ok).toBe(true);
      ArtifactDO.clock = () => Date.now() + FOLLOW_CUT_MS - 1_000;
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      ArtifactDO.clock = () => Date.now() + FOLLOW_CUT_MS + 1_000;
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
      ArtifactDO.clock = () => Date.now();
      kept.close();
    });

    it("cut by card: every follow from A; recheck: close 4001 and no refusal after", async () => {
      const { a, b, link } = await pair("data");
      const claims = await vouched(a, linkClaims(link), b.id);
      const owner = await vouched(a, ownerClaims(a.author), b.id);
      const one = await follow(b, claims);
      const two = await follow(b, owner);
      await one.hello();
      await two.hello();
      await b.stub.followCut({ from: a.id, mode: "recheck" });
      expect(await one.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect(await two.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
      const three = await follow(b, owner);
      await three.hello();
      await b.stub.followCut({ from: a.id, mode: "cut" });
      expect(await three.next()).toEqual({ t: "bye", reason: "revoked" });
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      expect(await b.stub.dataJson(owner)).toEqual({ ok: false, error: "not_found" });
    });

    it("ignores bad input, and changes nothing on a card that does not exist", async () => {
      const { a, b, link } = await pair("data");
      const claims = await vouched(a, linkClaims(link), b.id);
      for (const bad of [
        null,
        { from: "x", mode: "cut" },
        { from: a.id, root: "x:1", mode: "cut" },
        { from: a.id, mode: "other" },
      ]) {
        await b.stub.followCut(bad as never);
      }
      expect((await b.stub.dataJson(claims)).ok).toBe(true);
      await artifactStub(env.ARTIFACT, newArtifactId()).followCut({ from: a.id, mode: "cut" });
    });
  });

  describe("the fan-out from A (item 9)", () => {
    it("revokeLink, trash, removeMember: a cut to every edge, in waitUntil, with one retry", async () => {
      const t1 = newArtifactId();
      const t2 = newArtifactId();
      const a = await card({ links: [t1, t2] });
      const link = await newLink(a, "data");
      const editor = await addEditor(a);

      let spy = await spyFanOut(a, 1);
      await a.stub.revokeLink(member(AUTHOR), link.id);
      await spy.done();
      const revoke = { from: a.id, root: `l:${link.id}`, mode: "cut" };
      // The first call failed once and was sent again.
      expect(spy.calls).toEqual([
        [t1, revoke],
        [t2, revoke],
        [t1, revoke],
      ]);

      spy = await spyFanOut(a);
      await a.stub.removeMember(member(AUTHOR), EDITOR);
      await spy.done();
      expect(spy.calls).toEqual([
        [t1, { from: a.id, root: `m:${editor.mid}`, mode: "cut" }],
        [t2, { from: a.id, root: `m:${editor.mid}`, mode: "cut" }],
      ]);

      spy = await spyFanOut(a);
      await a.stub.trash(member(AUTHOR));
      await spy.done();
      expect(spy.calls).toEqual([
        [t1, { from: a.id, mode: "cut" }],
        [t2, { from: a.id, mode: "cut" }],
      ]);
    });

    it("a repeat revoke sends the cut again, so it repairs a lost one; an owner token's revoke sends none (decision 120)", async () => {
      const t1 = newArtifactId();
      const t2 = newArtifactId();
      const a = await card({ links: [t1, t2] });
      const link = await newLink(a, "view", "Ed's");
      const cut = { from: a.id, root: `l:${link.id}`, mode: "cut" };
      for (const caller of [member(AUTHOR), member(AUTHOR)]) {
        const spy = await spyFanOut(a);
        expect((await a.stub.revokeLink(caller, link.id)).ok).toBe(true);
        await spy.done();
        expect(spy.calls).toEqual([
          [t1, cut],
          [t2, cut],
        ]);
      }
      for (const caller of [ownerClaims(a.author), viewMember(a.author)]) {
        const spy = await spyFanOut(a);
        expect(await a.stub.revokeLink(caller as never, link.id)).toEqual({ ok: false, error: "not_found" });
        await spy.done();
        expect(spy.calls).toEqual([]);
      }
    });

    it("extendLink: a recheck to every edge when the end changes, none when it does not (decision 122)", async () => {
      const t1 = newArtifactId();
      const t2 = newArtifactId();
      const a = await card({ links: [t1, t2] });
      const link = await newLink(a, "view", "Ann", Date.now() + 3_600_000);
      const recheck = { from: a.id, root: `l:${link.id}`, mode: "recheck" };
      for (const input of [
        { by: 86_400, fromNow: false },
        { by: null, fromNow: false },
      ]) {
        const spy = await spyFanOut(a);
        expect((await a.stub.extendLink(member(AUTHOR), link.id, input)).ok).toBe(true);
        await spy.done();
        expect(spy.calls, JSON.stringify(input)).toEqual([
          [t1, recheck],
          [t2, recheck],
        ]);
      }
      // No end again, a refusal and an owner token: no change, so no fan-out.
      for (const [caller, input, ok] of [
        [member(AUTHOR), { by: null, fromNow: false }, true],
        [member(AUTHOR), { by: 86_400, fromNow: false }, false],
        [ownerClaims(a.author), { by: 86_400, fromNow: true }, false],
      ] as const) {
        const spy = await spyFanOut(a);
        expect((await a.stub.extendLink(caller as never, link.id, input)).ok).toBe(ok);
        await spy.done();
        expect(spy.calls).toEqual([]);
      }
    });

    it("extendLink: a follow socket opened through the link opens again and gets the new end from A (decision 122)", async () => {
      const { a, b } = await pair();
      const timed = await newLink(a, "data", "Bob", Date.now() + 3_600_000);
      const f = await follow(b, await vouched(a, linkClaims(timed), b.id));
      await f.hello();
      expect((await a.stub.extendLink(member(AUTHOR), timed.id, { by: 86_400, fromNow: false })).ok).toBe(true);
      await settled(a);
      expect(await f.closed).toEqual({ code: WS_CLOSE.recheck, reason: "recheck" });
      expect((await vouched(a, linkClaims(timed), b.id)).until).toBe((timed.expiresAt as number) + 86_400_000);
    });

    it("a repeat of trash or of a member removal sends the cut again, so it repairs a fan-out that failed", async () => {
      const [t1, t2, t3] = [newArtifactId(), newArtifactId(), newArtifactId()];
      const a = await card({ links: [t1, t2] });
      const editor = await addEditor(a);
      expect(
        (await a.stub.commitVersion(member(EDITOR), await nextOf(a, { links: [t1, t2, t3] }, member(EDITOR)))).ok,
      ).toBe(true);
      const cut = { from: a.id, mode: "cut" };
      const ofMid = { from: a.id, root: `m:${editor.mid}`, mode: "cut" };

      // Both attempts to every target fail: 3 targets, 2 attempts each.
      let spy = await spyFanOut(a, 6);
      expect(await a.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
      await spy.done();
      expect(spy.calls).toHaveLength(6);
      expect(spy.calls).toEqual(
        expect.arrayContaining([
          [t1, ofMid],
          [t2, ofMid],
          [t3, cut],
        ]),
      );
      // The author calls again: the cut goes again to the edge that the editor vouched for. The cut of the editor's
      // own root cannot go again, because its mid is gone.
      spy = await spyFanOut(a);
      expect(await a.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: false });
      await spy.done();
      expect(spy.calls).toEqual([[t3, cut]]);
      // An email that vouched for nothing: the removal sends nothing.
      spy = await spyFanOut(a);
      expect(await a.stub.removeMember(member(AUTHOR), "nobody@example.com")).toMatchObject({
        ok: true,
        removed: false,
      });
      await spy.done();
      expect(spy.calls).toEqual([]);

      spy = await spyFanOut(a, 6);
      await a.stub.trash(member(AUTHOR));
      await spy.done();
      expect(spy.calls).toHaveLength(6);
      // The idempotent second call keeps the first trashedAt and sends the cut to every edge again.
      spy = await spyFanOut(a);
      const again = await a.stub.trash(member(AUTHOR));
      await spy.done();
      expect(again.ok).toBe(true);
      expect(spy.calls).toEqual([
        [t1, cut],
        [t2, cut],
        [t3, cut],
      ]);
    });

    it("a commit cuts dropped edges only; removing a member cuts every follow on the edges it vouched for", async () => {
      const [t1, t2, t3, t4] = [newArtifactId(), newArtifactId(), newArtifactId(), newArtifactId()];
      const a = await card({ links: [t1, t2] });
      const editor = await addEditor(a);
      // The same publisher, one edge dropped and one added: a cut to the dropped one only.
      let spy = await spyFanOut(a);
      expect((await a.stub.commitVersion(member(AUTHOR), await nextOf(a, { links: [t2, t3] }))).ok).toBe(true);
      await spy.done();
      expect(spy.calls).toEqual([[t1, { from: a.id, mode: "cut" }]]);
      // Another member publishes the same edges and adds one: kept edges keep their voucher, so nothing is sent.
      spy = await spyFanOut(a);
      expect(
        (await a.stub.commitVersion(member(EDITOR), await nextOf(a, { links: [t2, t3, t4] }, member(EDITOR)))).ok,
      ).toBe(true);
      await spy.done();
      expect(spy.calls).toEqual([]);
      // The editor leaves: every follow ends on the edge it vouched for; on the others only its own root's follows.
      spy = await spyFanOut(a);
      await a.stub.removeMember(member(EDITOR), EDITOR);
      await spy.done();
      expect(spy.calls).toHaveLength(3);
      expect(spy.calls).toEqual(
        expect.arrayContaining([
          [t4, { from: a.id, mode: "cut" }],
          [t2, { from: a.id, root: `m:${editor.mid}`, mode: "cut" }],
          [t3, { from: a.id, root: `m:${editor.mid}`, mode: "cut" }],
        ]),
      );
      // A commit without a links key stores no edges: a cut to each old one.
      spy = await spyFanOut(a);
      expect((await a.stub.commitVersion(member(AUTHOR), await nextOf(a))).ok).toBe(true);
      await spy.done();
      expect(spy.calls).toEqual([
        [t2, { from: a.id, mode: "cut" }],
        [t3, { from: a.id, mode: "cut" }],
        [t4, { from: a.id, mode: "cut" }],
      ]);
      expect(await a.stub.vouch(ownerClaims(a.author) as never, t2)).toEqual({ ok: false, error: "not_found" });
    });

    it("end to end: a revoked link of A ends its follow socket on B and refuses a new follow (9.11 step 7)", async () => {
      const { a, b, link } = await pair("view");
      const claims = await vouched(a, linkClaims(link), b.id);
      const c = await follow(b, claims);
      await c.hello();
      await a.stub.revokeLink(member(AUTHOR), link.id);
      await settled(a);
      expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
      // Claims that A vouched for just before the revoke: B's cut entry refuses them.
      expect(await b.stub.dataJson(claims)).toEqual({ ok: false, error: "not_found" });
      expect(await a.stub.vouch(linkClaims(link) as never, b.id)).toEqual({ ok: false, error: "not_found" });
    });
  });
});
