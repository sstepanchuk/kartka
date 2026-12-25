// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/share-links.ts: the share links: create,
// list, revoke, extend, the caps and the prune (decisions 120 and 122). Fixtures: ./support.ts.
import type { LinkId } from "@kartka/proto/ids";
import { WS_CLOSE } from "@kartka/proto/ws";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { LINK_EXPIRES_SLACK_MS, type LinkRow } from "../../../src/contracts/artifact-rpc.ts";
import { SHARE_LINKS_ENDED_KEPT, SHARE_LINKS_WORKING_MAX } from "@kartka/proto/share";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { EXPIRES_IN_MAX_S } from "../../../src/domain/sharing.ts";
import { EXTEND_FAR_REASON, FROM_REASON } from "../../../src/contracts/compat.ts";
import {
  AUTHOR,
  addEditor,
  connect,
  linkClaims,
  member,
  newLink,
  ownerClaims,
  restoreClockAfterEach,
  seed,
  setOp,
  viewLink,
  viewMember,
} from "./support.ts";

restoreClockAfterEach();

describe("links", () => {
  it("create, list and revoke (idempotent); owners only; input validated", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    const a = await newLink(s, "view", " Bob ");
    expect(a).toMatchObject({ person: "Bob", level: "view", expiresAt: null, revokedAt: null });
    const b = await newLink(s, "data", "Carol", Date.now() + 1000);
    const list = await s.stub.listLinks(caller);
    expect(list.ok && list.links.map((l) => l.id).sort()).toEqual([a.id, b.id].sort());

    for (const input of [
      { person: "", level: "view", expiresAt: null },
      { person: "x".repeat(65), level: "view", expiresAt: null },
      { person: "P", level: "owner", expiresAt: null },
      { person: "P", level: "view", expiresAt: Date.now() - 1 },
      { person: "P", level: "view", expiresAt: 1.5 },
    ]) {
      expect(await s.stub.createLink(caller, input as never)).toEqual({ ok: false, error: "invalid" });
    }
    // A link fails the owner level first: forbidden.
    expect(await s.stub.createLink(linkClaims(b) as never, { person: "x", level: "view", expiresAt: null })).toEqual({
      ok: false,
      error: "forbidden",
    });
    expect(await s.stub.listLinks(linkClaims(b) as never)).toEqual({ ok: false, error: "forbidden" });

    const r1 = await s.stub.revokeLink(caller, a.id);
    expect(r1.ok && r1.link.revokedAt).toBeTypeOf("number");
    const r2 = await s.stub.revokeLink(caller, a.id);
    expect(r2.ok && r2.link.revokedAt).toBe(r1.ok && r1.link.revokedAt);
    expect(await s.stub.revokeLink(caller, "nonexist" as LinkId)).toEqual({ ok: false, error: "not_found" });
  });

  it("only an Access member reaches the link methods: an owner token and a member's view session get not_found and change nothing (decision 120)", async () => {
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    const link = await newLink(s, "data", "Bob");
    const sock = await connect(s, linkClaims(link));
    await sock.hello();
    const before = await s.stub.listLinks(member(AUTHOR));
    const no = { ok: false, error: "not_found" };
    // Both pass the DO's access check as the author's member row, at the owner level; neither is the Access caller.
    for (const caller of [
      ownerClaims(s.author, Math.floor(t0 / 1000) + 3600),
      viewMember(s.author, Math.floor(t0 / 1000) + 600),
    ]) {
      expect((await s.stub.resolveAccess(caller)).ok, caller.kind).toBe(true);
      expect(await s.stub.listLinks(caller as never), caller.kind).toEqual(no);
      expect(
        await s.stub.createLink(caller as never, { person: "Eve", level: "data", expiresAt: null }),
        caller.kind,
      ).toEqual(no);
      expect(await s.stub.revokeLink(caller as never, link.id), caller.kind).toEqual(no);
      expect(await s.stub.extendLink(caller as never, link.id, { by: 86_400, fromNow: true }), caller.kind).toEqual(no);
      expect(await s.stub.extendLink(caller as never, link.id, { by: null, fromNow: false }), caller.kind).toEqual(no);
    }
    expect(await s.stub.listLinks(member(AUTHOR))).toEqual(before);
    expect(await s.stub.resolveAccess(linkClaims(link))).toMatchObject({ ok: true, level: "data" });
    // No bye: the link's socket stays open.
    expect(await sock.idle()).toEqual([]);
    sock.close();
  });

  it("extendLink (decision 122): +7 days adds to the end, null removes it, from now adds one; the row decides the rest", async () => {
    const DAY = 86_400_000;
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    const caller = member(AUTHOR);
    const link = await newLink(s, "view", "Ann", t0 + DAY);
    const stored = async (): Promise<number | null | undefined> => {
      const l = await s.stub.listLinks(caller);
      return l.ok ? l.links.find((x) => x.id === link.id)?.expiresAt : undefined;
    };
    expect(await s.stub.extendLink(caller, link.id, { by: 7 * 86_400, fromNow: false })).toEqual({
      ok: true,
      link: { ...link, expiresAt: t0 + 8 * DAY },
    });
    expect(await stored()).toBe(t0 + 8 * DAY);
    // from "now" is for a link with no end only; "+N days" needs an end. Nothing changes.
    const from = { ok: false, error: "invalid", field: "from", why: "from_now_only", reason: FROM_REASON };
    expect(await s.stub.extendLink(caller, link.id, { by: 86_400, fromNow: true })).toEqual(from);
    expect(await s.stub.extendLink(caller, link.id, { by: null, fromNow: false })).toEqual({
      ok: true,
      link: { ...link, expiresAt: null },
    });
    expect(await stored()).toBeNull();
    // No end again: the same row, no change.
    expect(await s.stub.extendLink(caller, link.id, { by: null, fromNow: false })).toEqual({
      ok: true,
      link: { ...link, expiresAt: null },
    });
    expect(await s.stub.extendLink(caller, link.id, { by: 86_400, fromNow: false })).toEqual(from);
    ArtifactDO.clock = () => t0 + 5_000;
    const t1 = t0 + 5_000;
    expect(await s.stub.extendLink(caller, link.id, { by: 30 * 86_400, fromNow: true })).toEqual({
      ok: true,
      link: { ...link, expiresAt: t1 + 30 * DAY },
    });
    // Up to 366 days after the DO's clock, not after the link's end: 12 x 30 days pass, 7 more do not, 6 do.
    for (let i = 0; i < 11; i++)
      expect((await s.stub.extendLink(caller, link.id, { by: 30 * 86_400, fromNow: false })).ok).toBe(true);
    expect(await stored()).toBe(t1 + 360 * DAY);
    const far = { ok: false, error: "invalid", field: "expires_in", why: "extend_far", reason: EXTEND_FAR_REASON };
    expect(await s.stub.extendLink(caller, link.id, { by: 7 * 86_400, fromNow: false })).toEqual(far);
    expect(await stored()).toBe(t1 + 360 * DAY);
    expect((await s.stub.extendLink(caller, link.id, { by: 86_400, fromNow: false })).ok).toBe(true);
    // The steps only (1, 7, 30 days), and a boolean fromNow: anything else is a bare invalid, as RPC input is unparsed.
    for (const input of [
      { by: 3600, fromNow: false },
      { by: 86_400.5, fromNow: false },
      { by: Number.NaN, fromNow: false },
      { by: Number.POSITIVE_INFINITY, fromNow: false },
      { by: -86_400, fromNow: false },
      { by: Number.MAX_SAFE_INTEGER, fromNow: false },
      { by: "86400", fromNow: false },
      { by: 86_400, fromNow: "yes" },
      { by: 86_400 },
      { by: null, fromNow: true },
      null,
    ]) {
      expect(await s.stub.extendLink(caller, link.id, input as never), JSON.stringify(input)).toEqual({
        ok: false,
        error: "invalid",
      });
    }
    expect(await stored()).toBe(t1 + 361 * DAY);
  });

  it("extendLink never revives: unknown, revoked and expired are one not_found; the trash and a stranger as every link method", async () => {
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    const caller = member(AUTHOR);
    const revoked = await newLink(s, "view", "Rev");
    await s.stub.revokeLink(caller, revoked.id);
    const expired = await newLink(s, "view", "Exp", t0 + 60_000);
    const working = await newLink(s, "view", "Work");
    ArtifactDO.clock = () => t0 + 120_000;
    const no = { ok: false, error: "not_found" };
    for (const [id, input] of [
      [revoked.id, { by: 86_400, fromNow: true }],
      [revoked.id, { by: null, fromNow: false }],
      [expired.id, { by: 86_400, fromNow: false }],
      [expired.id, { by: null, fromNow: false }],
      ["Zz9_zz-Z", { by: null, fromNow: false }],
      ["bad", { by: null, fromNow: false }],
    ] as const) {
      expect(await s.stub.extendLink(caller, id as LinkId, input), `${id} ${JSON.stringify(input)}`).toEqual(no);
    }
    expect(await s.stub.resolveAccess(linkClaims(revoked))).toEqual({ ok: false, error: "revoked" });
    expect(await s.stub.resolveAccess(linkClaims(expired))).toEqual({ ok: false, error: "expired" });
    // A stranger is not_found, a link holder forbidden, before any row is read.
    expect(await s.stub.extendLink(member("stranger@example.com"), working.id, { by: null, fromNow: false })).toEqual(
      no,
    );
    expect(await s.stub.extendLink(linkClaims(working) as never, working.id, { by: null, fromNow: false })).toEqual({
      ok: false,
      error: "forbidden",
    });
    // The trash: `trashed` for a working link and an unknown id alike (linkCaller, as create, list and revoke).
    await s.stub.trash(caller);
    for (const id of [working.id, "Zz9_zz-Z" as LinkId]) {
      expect(await s.stub.extendLink(caller, id, { by: 86_400, fromNow: true })).toEqual({
        ok: false,
        error: "trashed",
      });
    }
  });

  it("extendLink moves the end of the link's open sockets: open past the old end, bye at the new one; no end cancels it", async () => {
    const DAY = 86_400_000;
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    const caller = member(AUTHOR);
    const timed = await newLink(s, "data", "Carol", t0 + 60_000);
    const forever = await newLink(s, "data", "Dan", t0 + 60_000);
    const later = await newLink(s, "data", "Eve");
    const c = await connect(s, linkClaims(timed));
    const chat = await connect(s, viewLink(timed, Math.floor(t0 / 1000) + 600));
    const f = await connect(s, linkClaims(forever));
    const l = await connect(s, linkClaims(later));
    await Promise.all([c.hello(), chat.hello(), f.hello(), l.hello()]);
    expect((await s.stub.extendLink(caller, timed.id, { by: 86_400, fromNow: false })).ok).toBe(true);
    expect((await s.stub.extendLink(caller, forever.id, { by: null, fromNow: false })).ok).toBe(true);
    expect((await s.stub.extendLink(caller, later.id, { by: 86_400, fromNow: true })).ok).toBe(true);
    // The new end is in the stored attachment, so it outlives hibernation.
    await evictDurableObject(s.raw);
    ArtifactDO.clock = () => t0 + 120_000;
    c.send({ t: "write", rid: 1, ops: [setOp("x/1", { n: 1 })] });
    expect(await c.next()).toMatchObject({ t: "ack", rid: 1 });
    // The chat card of the link gets the push, not a bye; so do the other links' sockets.
    for (const x of [chat, f, l]) expect(await x.next()).toMatchObject({ t: "changes" });
    // data.json of the link works after its old end.
    expect((await s.stub.dataJson(linkClaims(timed) as never)).ok).toBe(true);
    // Past the new end: bye revoked on the next message (decision 119). The link with no end stays open a year on.
    ArtifactDO.clock = () => t0 + 60_000 + DAY + 1;
    c.send({ t: "write", rid: 2, ops: [setOp("x/2", { n: 2 })] });
    expect(await c.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await c.closed).code).toBe(WS_CLOSE.bye);
    expect(await s.stub.dataJson(linkClaims(timed) as never)).toEqual({ ok: false, error: "not_found" });
    l.send({ t: "write", rid: 3, ops: [setOp("x/3", { n: 3 })] });
    expect(await l.next()).toEqual({ t: "bye", reason: "revoked" });
    ArtifactDO.clock = () => t0 + 365 * DAY;
    f.send({ t: "write", rid: 4, ops: [setOp("x/4", { n: 4 })] });
    expect(await f.next()).toMatchObject({ t: "ack", rid: 4 });
    for (const x of [chat, f]) x.close();
  });

  it("at most SHARE_LINKS_WORKING_MAX working links, for MCP and the panel alike; a revoked or expired link frees a place (decision 120)", async () => {
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    const caller = member(AUTHOR);
    const editor = member((await addEditor(s)).email);
    const soon = await newLink(s, "view", "Soon", t0 + 60_000);
    const made: LinkRow[] = [soon];
    for (let i = 1; i < SHARE_LINKS_WORKING_MAX; i++) made.push(await newLink(s, "data", `P${i}`));
    const full = { ok: false, error: "too_large" };
    const input = { person: "One more", level: "view", expiresAt: null } as const;
    expect(await s.stub.createLink(caller, input)).toEqual(full);
    expect(await s.stub.createLink(editor, input)).toEqual(full);
    // A refused create writes nothing.
    const listed = await s.stub.listLinks(caller);
    expect(listed.ok && listed.links.length).toBe(SHARE_LINKS_WORKING_MAX);
    // A revoked link frees a place, and only one.
    expect((await s.stub.revokeLink(caller, made[1]!.id)).ok).toBe(true);
    expect((await s.stub.createLink(editor, input)).ok).toBe(true);
    expect(await s.stub.createLink(caller, input)).toEqual(full);
    // So does an expired one.
    ArtifactDO.clock = () => t0 + 60_000;
    expect((await s.stub.createLink(caller, input)).ok).toBe(true);
    expect(await s.stub.createLink(caller, input)).toEqual(full);
    // The access checks come first: a view link is still forbidden, not too_large.
    expect(await s.stub.createLink(linkClaims(made[2]!) as never, input)).toEqual({ ok: false, error: "forbidden" });
  });

  it("each create keeps the SHARE_LINKS_ENDED_KEPT newest ended rows and deletes older ones; a pruned link is not_found (decision 120)", async () => {
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    const old = await newLink(s, "view", "Old");
    // Ended rows written straight into the table, each with its own created_at: SHARE_LINKS_ENDED_KEPT revoked ones,
    // and one expired one older than all of them.
    const id = (i: number) => `e${String(i).padStart(7, "0")}` as LinkId;
    await runInDurableObject(s.raw, (_i, state) => {
      const ins =
        "INSERT INTO links (id, person, level, expires_at, revoked_at, created_at) VALUES (?, ?, 'view', ?, ?, ?)";
      state.storage.sql.exec(ins, id(0), "Expired", t0 - 1, null, t0 - 10_000);
      for (let i = 1; i <= SHARE_LINKS_ENDED_KEPT; i++)
        state.storage.sql.exec(ins, id(i), `R${i}`, null, t0 - 1, t0 - 10_000 + i);
    });
    const ended = (l: LinkRow) => l.revokedAt !== null || (l.expiresAt !== null && l.expiresAt <= t0);
    const before = await s.stub.listLinks(member(AUTHOR));
    expect(before.ok && before.links.filter(ended).length).toBe(SHARE_LINKS_ENDED_KEPT + 1);
    expect(await s.stub.resolveAccess(linkClaims({ id: id(0) } as LinkRow))).toEqual({ ok: false, error: "expired" });

    const fresh = await newLink(s, "data", "Fresh");
    const after = await s.stub.listLinks(member(AUTHOR));
    if (!after.ok) throw new Error(after.error);
    expect(after.links.filter(ended).length).toBe(SHARE_LINKS_ENDED_KEPT);
    expect(after.links.map((l) => l.id)).not.toContain(id(0));
    // Working rows never go, however old.
    expect(after.links.map((l) => l.id)).toEqual(
      expect.arrayContaining([old.id, fresh.id, id(1), id(SHARE_LINKS_ENDED_KEPT)]),
    );
    expect(after.links.length).toBe(SHARE_LINKS_ENDED_KEPT + 2);
    // The pruned link's token now answers not_found; the oldest kept one still answers revoked.
    expect(await s.stub.resolveAccess(linkClaims({ id: id(0) } as LinkRow))).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.resolveAccess(linkClaims({ id: id(1) } as LinkRow))).toEqual({ ok: false, error: "revoked" });

    // At the bound a create deletes the oldest ended row: the revoked one with the lowest created_at.
    expect((await s.stub.revokeLink(member(AUTHOR), fresh.id)).ok).toBe(true);
    await newLink(s, "view", "Next");
    const next = await s.stub.listLinks(member(AUTHOR));
    if (!next.ok) throw new Error(next.error);
    expect(next.links.filter(ended).length).toBe(SHARE_LINKS_ENDED_KEPT);
    expect(next.links.map((l) => l.id)).not.toContain(id(1));
    expect(next.links.map((l) => l.id)).toContain(fresh.id);
  });

  it("the link methods take no strict count: the author and an editor make 70 calls in a minute (decision 120)", async () => {
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    // The share panel's slot is the Worker's (routes/owner/links-api.test.ts); the DO counts nothing for links.
    const editor = member((await addEditor(s)).email);
    for (let i = 0; i < 70; i++) {
      const caller = i % 2 === 0 ? editor : member(AUTHOR);
      expect((await s.stub.listLinks(caller)).ok, `call ${i}`).toBe(true);
    }
    const made = await s.stub.createLink(editor, { person: "Ann", level: "view", expiresAt: null });
    if (!made.ok) throw new Error(made.error);
    expect(made.link.expiresAt).toBeNull();
    expect((await s.stub.revokeLink(editor, made.link.id)).ok).toBe(true);
  });

  it("the person check holds in the DO for the author and an editor: PERSON_BAD_RE and no lone surrogate (decision 120)", async () => {
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    const editor = member((await addEditor(s)).email);
    // A bidi override, a line separator, a C1 control, a zero-width space, a lone high and a lone low surrogate.
    for (const person of ["Ann\u202egnp", "Ann\u2028Bob", "Ann\u0085", "Ann\u200b", "Ann\ud800", "\udc00Bob"]) {
      for (const caller of [member(AUTHOR), editor]) {
        expect(
          await s.stub.createLink(caller, { person, level: "view", expiresAt: null }),
          JSON.stringify(person),
        ).toEqual({
          ok: false,
          error: "invalid",
        });
      }
    }
    // The joiners and a whole surrogate pair (an emoji) pass.
    expect(
      (await s.stub.createLink(member(AUTHOR), { person: "👩\u200d💻 Dasha", level: "view", expiresAt: null })).ok,
    ).toBe(true);
  });
  it("the prune goes by the end: an old link revoked a moment ago stays, and a repeat revoke still finds it (decision 120)", async () => {
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    // The oldest link of the card, made long before the ended rows below.
    ArtifactDO.clock = () => t0 - 1_000_000;
    const old = await newLink(s, "view", "Old");
    ArtifactDO.clock = () => t0;
    const id = (i: number) => `e${String(i).padStart(7, "0")}` as LinkId;
    await runInDurableObject(s.raw, (_i, state) => {
      const ins =
        "INSERT INTO links (id, person, level, expires_at, revoked_at, created_at) VALUES (?, ?, 'view', NULL, ?, ?)";
      for (let i = 0; i < SHARE_LINKS_ENDED_KEPT; i++)
        state.storage.sql.exec(ins, id(i), `R${i}`, t0 - 10_000 + i, t0 - 500_000 + i);
    });
    // Now the old link is revoked: SHARE_LINKS_ENDED_KEPT + 1 ended rows, and it ended last.
    ArtifactDO.clock = () => t0 + 1;
    expect((await s.stub.revokeLink(member(AUTHOR), old.id)).ok).toBe(true);
    await newLink(s, "data", "Fresh");
    const rows = await s.stub.listLinks(member(AUTHOR));
    if (!rows.ok) throw new Error(rows.error);
    const ids = rows.links.map((l) => l.id);
    expect(ids).toContain(old.id);
    // The row that ended first went, though it was made after the old one.
    expect(ids).not.toContain(id(0));
    expect(ids).toContain(id(1));
    expect(await s.stub.resolveAccess(linkClaims(old))).toEqual({ ok: false, error: "revoked" });
    const again = await s.stub.revokeLink(member(AUTHOR), old.id);
    expect(again.ok && again.link.revokedAt).toBe(t0 + 1);
  });

  it("the 366-day bound holds in the DO for the author and an editor (decision 120)", async () => {
    const t0 = Date.now();
    ArtifactDO.clock = () => t0;
    const s = await seed();
    const latest = t0 + EXPIRES_IN_MAX_S * 1000 + LINK_EXPIRES_SLACK_MS;
    for (const caller of [member(AUTHOR), member((await addEditor(s)).email)]) {
      expect((await s.stub.createLink(caller, { person: "Year", level: "view", expiresAt: latest })).ok).toBe(true);
      expect(await s.stub.createLink(caller, { person: "Later", level: "view", expiresAt: latest + 1 })).toEqual({
        ok: false,
        error: "invalid",
      });
    }
  });
});
