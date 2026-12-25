// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/members.ts: add, remove and leave.
// Fixtures: ./support.ts.
import { WS_CLOSE } from "@kartka/proto/ws";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MEMBERS_MAX } from "../../../src/contracts/artifact-rpc.ts";
import { spaceStub } from "../../../src/contracts/stubs.ts";
import { AUTHOR, EDITOR, addEditor, connect, member, ownerClaims, seed, spaceRow } from "./support.ts";

describe("members", () => {
  it("the author adds an editor by email: a fresh mid, a Space row, idempotent, listed with the links", async () => {
    const s = await seed("Shared");
    const r = await s.stub.addMember(member(AUTHOR), "new@example.com");
    if (!r.ok) throw new Error(r.error);
    expect(r.added).toBe(true);
    expect(r.member).toMatchObject({ email: "new@example.com", role: "editor" });
    expect(r.member.mid).not.toBe(s.author.mid);
    expect(r.members.map((m) => [m.email, m.role])).toEqual([
      [AUTHOR, "author"],
      ["new@example.com", "editor"],
    ]);
    expect(await spaceRow(s, "new@example.com")).toMatchObject({ role: "editor", title: "Shared" });
    // Again: unchanged, the same mid.
    expect(await s.stub.addMember(member(AUTHOR), "new@example.com")).toMatchObject({
      ok: true,
      added: false,
      member: r.member,
    });
    expect(await s.stub.addMember(member(AUTHOR), AUTHOR)).toMatchObject({ ok: true, added: false, member: s.author });
    expect(await s.stub.getMemberByEmail("NEW@example.com")).toEqual(r.member);
    expect(await s.stub.getMemberByEmail("none@example.com")).toBeNull();
    const links = await s.stub.listLinks(member(AUTHOR));
    expect(links.ok && links.members.map((m) => m.email)).toEqual([AUTHOR, "new@example.com"]);
    // The editor acts as an owner.
    expect(await s.stub.resolveAccess(member("new@example.com"))).toMatchObject({ ok: true, level: "owner" });
  });

  it("addMember: emails reach the DO normalized; only the author adds; not while trashed; at most MEMBERS_MAX", async () => {
    const s = await seed();
    await addEditor(s);
    for (const bad of [" New@Example.com", "New@example.com", "no-at-sign", "", 5]) {
      expect(await s.stub.addMember(member(AUTHOR), bad as never), String(bad)).toEqual({
        ok: false,
        error: "invalid",
      });
    }
    expect(await s.stub.addMember(member(EDITOR), "third@example.com")).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.addMember(member("stranger@example.com"), "third@example.com")).toEqual({
      ok: false,
      error: "not_found",
    });
    for (let i = 2; i < MEMBERS_MAX; i++) await addEditor(s, `e${i}@example.com`);
    expect(await s.stub.addMember(member(AUTHOR), "one-more@example.com")).toEqual({ ok: false, error: "too_large" });
    // An existing member still answers, so a retry can repair its Space row.
    expect(await s.stub.addMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, added: false });
    await s.stub.trash(member(AUTHOR));
    expect(await s.stub.addMember(member(AUTHOR), EDITOR)).toEqual({ ok: false, error: "trashed" });
  });

  it("the author removes an editor: row, owner token, sockets and Space row; again is removed: false; also in the trash", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    const ed = await connect(s, ownerClaims(editor));
    const au = await connect(s, ownerClaims(s.author));
    await Promise.all([ed.hello(), au.hello()]);
    const r = await s.stub.removeMember(member(AUTHOR), EDITOR);
    expect(r).toEqual({ ok: true, removed: true, left: false, members: [s.author] });
    expect(await ed.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await ed.closed).code).toBe(WS_CLOSE.bye);
    expect(await au.idle()).toEqual([]);
    expect(await s.stub.getMemberByEmail(EDITOR)).toBeNull();
    expect(await s.stub.resolveAccess(ownerClaims(editor))).toEqual({ ok: false, error: "revoked" });
    expect(await s.stub.resolveAccess(member(EDITOR))).toEqual({ ok: false, error: "not_found" });
    expect(await spaceRow(s, EDITOR)).toBeUndefined();
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toEqual({
      ok: true,
      removed: false,
      left: false,
      members: [s.author],
    });
    // Re-adding gives a new mid: the old owner token stays dead, a new one works.
    const again = await addEditor(s);
    expect(again.mid).not.toBe(editor.mid);
    expect(await s.stub.resolveAccess(ownerClaims(editor))).toEqual({ ok: false, error: "revoked" });
    expect((await s.stub.resolveAccess(ownerClaims(again))).ok).toBe(true);
    // In the trash, and the author never.
    await s.stub.trash(member(AUTHOR));
    expect(await s.stub.removeMember(member(AUTHOR), EDITOR)).toMatchObject({ ok: true, removed: true });
    expect(await s.stub.removeMember(member(AUTHOR), AUTHOR)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.removeMember(member(AUTHOR), "Bad Email")).toEqual({ ok: false, error: "invalid" });
    au.close();
  });

  it("an editor leaves: the same effects as a removal; never removes others; also in the trash", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    const other = await addEditor(s, "other@example.com");
    expect(await s.stub.removeMember(member(EDITOR), "other@example.com")).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.removeMember(member(EDITOR), AUTHOR)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.removeMember(member("stranger@example.com"), EDITOR)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await s.stub.getMemberByEmail("other@example.com")).toEqual(other);

    const ed = await connect(s, ownerClaims(editor));
    await ed.hello();
    expect(await s.stub.removeMember(member(EDITOR), EDITOR)).toEqual({ ok: true, removed: true, left: true });
    expect(await ed.next()).toEqual({ t: "bye", reason: "revoked" });
    expect((await ed.closed).code).toBe(WS_CLOSE.bye);
    expect(await s.stub.getMemberByEmail(EDITOR)).toBeNull();
    expect(await s.stub.resolveAccess(ownerClaims(editor))).toEqual({ ok: false, error: "revoked" });
    expect(await spaceRow(s, EDITOR)).toBeUndefined();

    // A stale Space row (a leave whose Space call failed) is repaired by leaving again: not_found, row gone.
    await spaceStub(env.SPACE, EDITOR).upsert({
      id: s.id,
      title: "Plan",
      role: "editor",
      updatedAt: 1,
      trashedAt: null,
    });
    expect(await s.stub.removeMember(member(EDITOR), EDITOR)).toEqual({ ok: false, error: "not_found" });
    expect(await spaceRow(s, EDITOR)).toBeUndefined();

    await s.stub.trash(member(AUTHOR));
    expect(await s.stub.removeMember(member("other@example.com"), "other@example.com")).toEqual({
      ok: true,
      removed: true,
      left: true,
    });
    expect(await spaceRow(s, "other@example.com")).toBeUndefined();
  });
});
