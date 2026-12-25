// ArtifactDO tests (ARCHITECTURE 3.1, 5.2): who a caller is and what a refusal tells it: links, owner tokens,
// Access emails, view sessions (4.7), and a person's link that learns no reason (decision 119). Fixtures: ./support.ts.
import { newArtifactId, newFileId, newRevision, type LinkId, type MemberId } from "@kartka/proto/ids";
import { WS_CLOSE } from "@kartka/proto/ws";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { verifyContentToken, type SocketClaims } from "../../../src/tokens/mac.ts";
import { nowSec } from "../../../src/lib/time.ts";
import {
  AUTHOR,
  EDITOR,
  addEditor,
  captureOpens,
  connect,
  linkClaims,
  manifest,
  member,
  newLink,
  ownerClaims,
  restoreClockAfterEach,
  seed,
  setOp,
  viewLink,
  viewMember,
  type Seeded,
} from "./support.ts";

restoreClockAfterEach();

describe("access", () => {
  it("links: person and level from the row; missing, revoked and expired", async () => {
    const s = await seed();
    const view = await newLink(s, "view", "Bob");
    const r = await s.stub.resolveAccess(linkClaims(view));
    expect(r).toMatchObject({ ok: true, level: "view", person: "Bob", subject: { kind: "link", linkId: view.id } });
    expect(await s.stub.resolveAccess({ kind: "link", linkId: "zzzzzzzz" as LinkId })).toEqual({
      ok: false,
      error: "not_found",
    });

    const soon = await newLink(s, "data", "Carol", Date.now() + 60_000);
    expect((await s.stub.resolveAccess(linkClaims(soon))).ok).toBe(true);
    ArtifactDO.clock = () => Date.now() + 120_000;
    expect(await s.stub.resolveAccess(linkClaims(soon))).toEqual({ ok: false, error: "expired" });
    ArtifactDO.clock = () => Date.now();

    expect((await s.stub.revokeLink(member(AUTHOR), view.id)).ok).toBe(true);
    expect(await s.stub.resolveAccess(linkClaims(view))).toEqual({ ok: false, error: "revoked" });
  });

  it("owner tokens and Access emails; a malformed view caller is nobody", async () => {
    const s = await seed();
    const r = await s.stub.resolveAccess(ownerClaims(s.author));
    expect(r).toMatchObject({
      ok: true,
      level: "owner",
      person: "author",
      subject: { kind: "member", mid: s.author.mid, email: AUTHOR, role: "author" },
    });
    expect(await s.stub.resolveAccess(ownerClaims(s.author, nowSec() - 1))).toEqual({ ok: false, error: "expired" });
    expect(await s.stub.resolveAccess({ kind: "owner", mid: "nomember" as MemberId, exp: nowSec() + 60 })).toEqual({
      ok: false,
      error: "revoked",
    });
    // The pre-M4 view shape names no subject, so it reaches no row (view sessions: "view sessions (4.7)" below).
    expect(await s.stub.resolveAccess({ kind: "view", k: "m", id: s.author.mid, exp: nowSec() + 60 } as never)).toEqual(
      {
        ok: false,
        error: "not_found",
      },
    );
    expect((await s.stub.resolveAccess(member(AUTHOR))).ok).toBe(true);
    // A non-member does not learn that the artifact exists.
    expect(await s.stub.resolveAccess(member("stranger@example.com"))).toEqual({ ok: false, error: "not_found" });
    expect(await artifactStub(env.ARTIFACT, newArtifactId()).resolveAccess(member(AUTHOR))).toEqual({
      ok: false,
      error: "not_found",
    });
  });

  it("a removed member's owner token is revoked", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    expect((await s.stub.resolveAccess(ownerClaims(editor))).ok).toBe(true);
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
    expect(await s.stub.resolveAccess(ownerClaims(editor))).toEqual({ ok: false, error: "revoked" });
  });

  it("trashed: everything answers trashed except getMeta and restore by members", async () => {
    const s = await seed();
    const link = await newLink(s, "data");
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await s.stub.resolveAccess(linkClaims(link))).toEqual({ ok: false, error: "trashed" });
    expect(await s.stub.resolveAccess(member(AUTHOR))).toEqual({ ok: false, error: "trashed" });
    expect(await s.stub.dataGet(member(AUTHOR), "a/b")).toEqual({ ok: false, error: "trashed" });
    expect(await s.stub.getMeta(linkClaims(link))).toEqual({ ok: false, error: "trashed" });
    const meta = await s.stub.getMeta(member(AUTHOR));
    expect(meta.ok && meta.meta.trashedAt).toBeTypeOf("number");
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: true });
    expect((await s.stub.resolveAccess(linkClaims(link))).ok).toBe(true);
  });
});

describe("the member-only calls take the Access caller alone (item B11)", () => {
  const NOT_FOUND = { ok: false, error: "not_found" };
  const FORBIDDEN = { ok: false, error: "forbidden" };

  it("trash, restore, addMember and removeMember: an owner token or a member's view session is not_found and changes nothing", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    const link = await newLink(s, "data");
    for (const c of [ownerClaims(s.author), viewMember(s.author), ownerClaims(editor), viewMember(editor)]) {
      const as = c as never;
      const who = JSON.stringify(c);
      expect(await s.stub.trash(as), who).toEqual(NOT_FOUND);
      expect(await s.stub.restore(as), who).toEqual(NOT_FOUND);
      expect(await s.stub.addMember(as, "new@example.com"), who).toEqual(NOT_FOUND);
      expect(await s.stub.removeMember(as, EDITOR), who).toEqual(NOT_FOUND);
    }
    // A link and its view session stay below the owner level: forbidden, as before.
    for (const c of [linkClaims(link), viewLink(link)]) {
      const as = c as never;
      expect(await s.stub.trash(as)).toEqual(FORBIDDEN);
      expect(await s.stub.restore(as)).toEqual(FORBIDDEN);
      expect(await s.stub.addMember(as, "new@example.com")).toEqual(FORBIDDEN);
      expect(await s.stub.removeMember(as, EDITOR)).toEqual(FORBIDDEN);
    }
    const m = await s.stub.getMeta(member(AUTHOR));
    expect(m.ok && m.meta.trashedAt).toBe(null);
    expect(await s.stub.getMemberByEmail(EDITOR)).not.toBeNull();
    expect(await s.stub.getMemberByEmail("new@example.com")).toBeNull();
    // The Access caller acts as before, and the trash does not let a token in.
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await s.stub.restore(ownerClaims(s.author) as never)).toEqual(NOT_FOUND);
    expect(await s.stub.restore(viewMember(s.author) as never)).toEqual(NOT_FOUND);
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: true });
  });
});

describe("view sessions (4.7)", () => {
  const file = (size = 10) => ({ id: newFileId(), name: "photo.webp", type: "image/webp", size });

  it("resolve exactly as their link or member, after their own exp", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    expect(await s.stub.resolveAccess(viewLink(data))).toMatchObject({
      ok: true,
      level: "data",
      person: "Carol",
      subject: { kind: "link", linkId: data.id },
    });
    expect(await s.stub.resolveAccess(viewMember(s.author))).toMatchObject({
      ok: true,
      level: "owner",
      person: "author",
      subject: { kind: "member", mid: s.author.mid, email: AUTHOR, role: "author" },
    });
    // The session's own exp comes first, whatever the row says.
    expect(await s.stub.resolveAccess(viewLink(data, nowSec() - 1))).toEqual({ ok: false, error: "expired" });
    expect(await s.stub.resolveAccess(viewMember(s.author, nowSec() - 1))).toEqual({ ok: false, error: "expired" });
    // Then the row: an unknown link, a member who is not there (as for an owner token).
    const later = nowSec() + 60;
    expect(
      await s.stub.resolveAccess({ kind: "view", subject: "link", linkId: "zzzzzzzz" as LinkId, exp: later }),
    ).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(
      await s.stub.resolveAccess({ kind: "view", subject: "member", mid: "nomember" as MemberId, exp: later }),
    ).toEqual({
      ok: false,
      error: "revoked",
    });
    // A link that expired while its session is still valid.
    const soon = await newLink(s, "view", "Bob", Date.now() + 60_000);
    ArtifactDO.clock = () => Date.now() + 120_000;
    expect(await s.stub.resolveAccess(viewLink(soon, nowSec() + 600))).toEqual({ ok: false, error: "expired" });
    ArtifactDO.clock = () => Date.now();
    await s.stub.revokeLink(member(AUTHOR), data.id);
    expect(await s.stub.resolveAccess(viewLink(data))).toEqual({ ok: false, error: "revoked" });
    // A removed member's session: revoked, like their owner token.
    const editor = await addEditor(s);
    expect((await s.stub.resolveAccess(viewMember(editor))).ok).toBe(true);
    await s.stub.removeMember(member(AUTHOR), EDITOR);
    expect(await s.stub.resolveAccess(viewMember(editor))).toEqual({ ok: false, error: "revoked" });
  });

  it("a view socket gets welcome at its link's or member's level and person, and logs its open with via chat", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    const view = await newLink(s, "view", "Bob");
    const points = await captureOpens(s);
    const d = await connect(s, viewLink(data));
    expect(d.res.status).toBe(101);
    expect(d.res.headers.get("Sec-WebSocket-Protocol")).toBe("kartka.v1");
    expect(await d.hello()).toMatchObject({ level: "data", person: "Carol" });
    const v = await connect(s, viewLink(view));
    expect(await v.hello()).toMatchObject({ level: "view", person: "Bob" });
    const o = await connect(s, viewMember(s.author));
    const welcome = await o.hello();
    expect(welcome).toMatchObject({ level: "owner", person: "author" });
    // The content token works like any socket's.
    expect(await verifyContentToken(env.K_CONTENT, s.id, welcome.rev, welcome.ct)).not.toBeNull();

    // Live both ways at the subject's level.
    d.send({ t: "write", rid: 1, ops: [setOp("t/1", { a: 1 })] });
    expect(await d.next()).toMatchObject({ t: "ack", rid: 1, results: [{ path: "t/1", v: 1 }] });
    expect(await o.next()).toMatchObject({ t: "changes", docs: [{ path: "t/1", data: { a: 1 } }] });
    expect(await v.next()).toMatchObject({ t: "changes", docs: [{ path: "t/1" }] });
    v.send({ t: "write", rid: 1, ops: [setOp("t/2", {})] });
    expect(await v.next()).toEqual({ t: "ack", rid: 1, error: "forbidden" });

    const chat = (subject: string, id: string, person: string) => ({
      indexes: [s.id],
      blobs: ["chat", subject, id, person, "FR", ""],
      doubles: [1],
    });
    expect(points).toEqual([
      chat("link", data.id, "Carol"),
      chat("link", view.id, "Bob"),
      chat("member", s.author.mid, "author"),
    ]);
    for (const c of [d, v, o]) c.close();
  });

  it("a new publication reloads every view socket of the artifact with the new rev and a token for it", async () => {
    const s = await seed();
    const link = await newLink(s, "view", "Bob");
    // Two cards of one conversation (an older one too) and a tab by link: all move to the new rev.
    const cards = [
      await connect(s, viewLink(link)),
      await connect(s, viewMember(s.author)),
      await connect(s, viewMember(s.author)),
    ];
    const tab = await connect(s, linkClaims(link));
    for (const c of [...cards, tab]) await c.hello();
    const rev = newRevision(2);
    const r = await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev, manifest: manifest() });
    expect(r.ok).toBe(true);
    for (const c of [...cards, tab]) {
      const reload = await c.next();
      expect(reload).toEqual({ t: "reload", version: 2, rev, ct: expect.any(String), ctExp: expect.any(Number) });
      if (reload.t === "reload") expect(await verifyContentToken(env.K_CONTENT, s.id, rev, reload.ct)).not.toBeNull();
      c.close();
    }
  });

  it("an open view socket outlives its session's exp, like an owner token's socket", async () => {
    const s = await seed();
    const c = await connect(s, viewMember(s.author, nowSec() + 60));
    await c.hello();
    ArtifactDO.clock = () => Date.now() + 120_000;
    c.send({ t: "write", rid: 1, ops: [setOp("x/1", {})] });
    expect(await c.next()).toMatchObject({ t: "ack", rid: 1, results: [{ path: "x/1", v: 1 }] });
    c.close();
  });

  it("bye expired for a member's past exp; a link's session hears revoked for its exp and its link's; refused sockets log nothing", async () => {
    // A link's chat session answers as the link (decision 119), whoever opened it; a member's session hears why.
    const s = await seed();
    const link = await newLink(s, "data", "Carol", Date.now() + 60_000);
    const points = await captureOpens(s);
    for (const [claims, reason] of [
      [viewLink(link, nowSec() - 1), "revoked"],
      [viewMember(s.author, nowSec() - 1), "expired"],
    ] as const) {
      const c = await connect(s, claims);
      expect(c.res.status).toBe(101);
      expect(await c.next()).toEqual({ t: "bye", reason });
      expect((await c.closed).code).toBe(WS_CLOSE.bye);
    }
    expect(points).toEqual([]);
    // The link's expiry rides in the attachment, as for a link token's socket.
    const open = await connect(s, viewLink(link));
    await open.hello();
    ArtifactDO.clock = () => Date.now() + 120_000;
    open.send({ t: "write", rid: 1, ops: [setOp("x/1", {})] });
    expect(await open.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await open.closed).code).toBe(WS_CLOSE.bye);
  });

  it("bye revoked when the link is revoked or the member removed, open sockets too (by their tag)", async () => {
    const s = await seed();
    const link = await newLink(s, "view", "Bob");
    const editor = await addEditor(s);
    const l = await connect(s, viewLink(link));
    const e = await connect(s, viewMember(editor));
    const a = await connect(s, viewMember(s.author));
    await Promise.all([l.hello(), e.hello(), a.hello()]);

    await s.stub.revokeLink(member(AUTHOR), link.id);
    expect(await l.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await l.closed).code).toBe(WS_CLOSE.bye);
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
    expect(await e.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await e.closed).code).toBe(WS_CLOSE.bye);
    expect(await a.idle()).toEqual([]);

    // A new session for either is refused at once.
    for (const claims of [viewLink(link), viewMember(editor)]) {
      const c = await connect(s, claims);
      expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
      expect((await c.closed).code).toBe(WS_CLOSE.bye);
    }
    a.close();
  });

  it("on trash a member's view sockets hear bye deleted and a link's bye revoked, open and new; resolve answers trashed", async () => {
    const s = await seed();
    const link = await newLink(s, "data");
    const l = await connect(s, viewLink(link));
    const m = await connect(s, viewMember(s.author));
    await Promise.all([l.hello(), m.hello()]);
    await s.stub.trash(member(AUTHOR));
    for (const [c, reason] of [
      [l, "revoked"],
      [m, "deleted"],
    ] as const) {
      expect(await c.next()).toEqual({ t: "bye", reason });
      expect((await c.closed).code).toBe(WS_CLOSE.bye);
    }
    for (const [claims, reason] of [
      [viewLink(link), "revoked"],
      [viewMember(s.author), "deleted"],
    ] as const) {
      const c = await connect(s, claims);
      expect(await c.next()).toEqual({ t: "bye", reason });
      // resolveAccess is no person's route: it keeps the reason.
      expect(await s.stub.resolveAccess(claims)).toEqual({ ok: false, error: "trashed" });
    }
  });

  it("uploads: recordFile and forgetFile take view sessions at their subject's level", async () => {
    const s = await seed();
    const data = await newLink(s, "data", "Carol");
    const view = await newLink(s, "view", "Bob");
    const meta = await s.stub.getMeta(member(AUTHOR));
    if (!meta.ok) throw new Error("getMeta");
    const f = file();
    expect(await s.stub.recordFile(viewLink(data), f)).toEqual({
      ok: true,
      file: { ...f, by: "Carol", at: expect.any(Number) },
      rev: meta.meta.rev,
    });
    const g = file();
    expect(await s.stub.recordFile(viewMember(s.author), g)).toMatchObject({
      ok: true,
      file: { id: g.id, by: AUTHOR },
    });
    expect(await s.stub.recordFile(viewLink(view), file())).toEqual({ ok: false, error: "forbidden" });
    // A session past its exp: a link's learns no reason (decision 119), a member's hears it.
    expect(await s.stub.recordFile(viewLink(data, nowSec() - 1), file())).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.recordFile(viewMember(s.author, nowSec() - 1), file())).toEqual({
      ok: false,
      error: "expired",
    });
    // forgetFile: only the same person's row, at data level.
    expect(await s.stub.forgetFile(viewLink(view), f.id)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.forgetFile(viewLink(data), f.id)).toEqual({ ok: true });
    expect(await s.stub.getFile(member(AUTHOR), f.id)).toEqual({ ok: false, error: "not_found" });
    expect((await s.stub.getFile(member(AUTHOR), g.id)).ok).toBe(true);
  });
});

describe("a person's link learns no reason (decision 119)", () => {
  const file = () => ({ id: newFileId(), name: "f.png", type: "image/png", size: 1 });
  const no = (error: string) => ({ ok: false, error });

  /** Every route that people reach, for `claims`: what each one answers. */
  async function routes(s: Seeded, claims: unknown): Promise<unknown[]> {
    const ws = await connect(s, claims as SocketClaims);
    const bye = await ws.next();
    const code = (await ws.closed).code;
    return [
      bye,
      code,
      await s.stub.dataJson(claims as never),
      await s.stub.agentView(claims as never),
      await s.stub.agentView(claims as never, { head: true }),
      await s.stub.canUpload(claims as never, 1),
      await s.stub.recordFile(claims as never, file()),
      await s.stub.forgetFile(claims as never, newFileId()),
    ];
  }
  const silent = [{ t: "bye", reason: "revoked" }, WS_CLOSE.bye, ...Array.from({ length: 6 }, () => no("not_found"))];

  it("revoked, expired, trashed and purged give one answer on every route: bye revoked and 4000, not_found", async () => {
    const s = await seed();
    const revoked = await newLink(s, "data", "R");
    const expires = await newLink(s, "data", "E", Date.now() + 60_000);
    const trashed = await newLink(s, "data", "T");
    expect((await s.stub.revokeLink(member(AUTHOR), revoked.id)).ok).toBe(true);
    expect(await routes(s, linkClaims(revoked))).toEqual(silent);
    // A link that never was answers the same.
    expect(await routes(s, { kind: "link", linkId: "zzzzzzzz" })).toEqual(silent);
    ArtifactDO.clock = () => Date.now() + 120_000;
    expect(await routes(s, linkClaims(expires))).toEqual(silent);
    ArtifactDO.clock = () => Date.now();
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await routes(s, linkClaims(trashed))).toEqual(silent);
    // A card that is not there (never was, or purged: no meta row).
    const none = { ...s, stub: artifactStub(env.ARTIFACT, newArtifactId()) } as Seeded;
    expect(await routes(none, linkClaims(trashed))).toEqual(silent);
  });

  it("a chat session of a person's link answers as the link on every route, whoever opened it (decision 119)", async () => {
    // viewer_open mints the same `vl` session for a member of the card and for anyone else that Access admits.
    const s = await seed();
    const revoked = await newLink(s, "data", "R");
    const expires = await newLink(s, "data", "E", Date.now() + 60_000);
    const trashed = await newLink(s, "data", "T");
    expect((await s.stub.revokeLink(member(AUTHOR), revoked.id)).ok).toBe(true);
    expect(await routes(s, viewLink(revoked))).toEqual(silent);
    // The session's own exp, and a link that never was.
    expect(await routes(s, viewLink(trashed, nowSec() - 1))).toEqual(silent);
    expect(await routes(s, { kind: "view", subject: "link", linkId: "zzzzzzzz", exp: nowSec() + 60 })).toEqual(silent);
    ArtifactDO.clock = () => Date.now() + 120_000;
    expect(await routes(s, viewLink(expires))).toEqual(silent);
    ArtifactDO.clock = () => Date.now();
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await routes(s, viewLink(trashed))).toEqual(silent);
  });

  it("open chat sockets of a person's link hear revoked for each end: its expiry and the trash", async () => {
    const s = await seed();
    const soon = await newLink(s, "data", "Soon", Date.now() + 60_000);
    const kept = await newLink(s, "data", "Kept");
    const chat = await connect(s, viewLink(soon));
    await chat.hello();
    ArtifactDO.clock = () => Date.now() + 120_000;
    chat.send({ t: "ct_req" });
    expect(await chat.next()).toEqual({ t: "bye", reason: "revoked" });
    ArtifactDO.clock = () => Date.now();
    // The trash reaches it through its link's tag.
    const chat2 = await connect(s, viewLink(kept));
    await chat2.hello();
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await chat2.next()).toEqual({ t: "bye", reason: "revoked" });
    for (const c of [chat, chat2]) expect((await c.closed).code).toBe(WS_CLOSE.bye);
  });

  it("an owner token and a member's chat session by id hear why on the same routes; no link socket is marked", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    const link = await newLink(s, "data", "Chat", Date.now() + 60_000);
    const owner = await connect(s, ownerClaims(s.author, nowSec() - 5));
    expect(await owner.next()).toEqual({ t: "bye", reason: "expired" });
    expect(await s.stub.dataJson(ownerClaims(s.author, nowSec() - 5) as never)).toEqual(no("expired"));
    await s.stub.removeMember(member(AUTHOR), EDITOR);
    expect(await s.stub.canUpload(ownerClaims(editor), 1)).toEqual(no("revoked"));
    const removed = await connect(s, ownerClaims(editor));
    expect(await removed.next()).toEqual({ t: "bye", reason: "revoked" });

    // A chat card of a person's link and the person's tab: link sockets with no mark, and `revoked` at the end. A
    // member's chat card by id hears the real reason.
    const chat = await connect(s, viewLink(link));
    const tab = await connect(s, linkClaims(link));
    const own = await connect(s, viewMember(s.author));
    await Promise.all([chat.hello(), tab.hello(), own.hello()]);
    // The attachments as stored (the frozen form that hibernation keeps).
    const atts = await runInDurableObject(s.raw, (_i, st) =>
      st.getWebSockets().map((w) => w.deserializeAttachment() as Record<string, unknown> | null),
    );
    const links = atts.filter((a) => a?.["kind"] === "link");
    expect(links).toHaveLength(2);
    for (const a of links) expect(Object.keys(a ?? {})).not.toContain("member");
    ArtifactDO.clock = () => Date.now() + 120_000;
    for (const c of [chat, tab]) c.send({ t: "ct_req" });
    expect(await chat.next()).toEqual({ t: "bye", reason: "revoked" });
    expect(await tab.next()).toEqual({ t: "bye", reason: "revoked" });
    ArtifactDO.clock = () => Date.now();
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    expect(await own.next()).toEqual({ t: "bye", reason: "deleted" });
  });
});
