// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/lifecycle.ts: create, commitVersion, trash and
// restore, the trash alarm, and an id that was never created (item B10). Fixtures: ./support.ts.
import { newArtifactId, newFileId, newRevision, type ArtifactId, type LinkId } from "@kartka/proto/ids";
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ASSET_MAX_BYTES, assetContentType, VERSION_MAX_BYTES } from "../../../src/contracts/r2-keys.ts";
import { PURGE_RETRY_MS, TRASH_TTL_MS } from "../../../src/contracts/artifact-rpc.ts";
import { artifactStub, spaceStub } from "../../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { isManifest } from "../../../src/do/artifact/lifecycle.ts";
import { verifyContentToken } from "../../../src/tokens/mac.ts";
import { whenSpaceSynced } from "../../support/sync.ts";
import {
  AUTHOR,
  EDITOR,
  addEditor,
  Client,
  connect,
  entry,
  linkClaims,
  manifest,
  member,
  newLink,
  ownerClaims,
  restoreClockAfterEach,
  seed,
  setOp,
  upgrade,
} from "./support.ts";

restoreClockAfterEach();

describe("create", () => {
  it("writes meta, the author member and the author's Space entry", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const rev = newRevision(1);
    const r = await stub.create({ id, title: "Shopping", author: AUTHOR, rev, manifest: manifest("app.js") });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.meta).toMatchObject({ id, title: "Shopping", author: AUTHOR, version: 1, rev, trashedAt: null });
    expect(r.meta.manifest.map((e) => e.path)).toEqual(["app.js", "index.html"]);
    expect(r.member).toMatchObject({ email: AUTHOR, role: "author" });
    expect(await stub.getMemberByEmail(AUTHOR)).toEqual(r.member);
    await whenSpaceSynced(id);
    const space = await spaceStub(env.SPACE, AUTHOR).list();
    expect(space.find((e) => e.id === id)).toEqual({
      id,
      title: "Shopping",
      role: "author",
      updatedAt: r.meta.updatedAt,
      trashedAt: null,
    });
    expect(
      await stub.create({ id, title: "Again", author: AUTHOR, rev: newRevision(1), manifest: manifest() }),
    ).toEqual({
      ok: false,
      error: "exists",
    });
  });

  it("rejects bad input as invalid", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const ok = { id, title: "T", author: AUTHOR, rev: newRevision(1), manifest: manifest() };
    const bad = [
      { ...ok, rev: newRevision(2) },
      { ...ok, rev: "v1-short" },
      { ...ok, title: "" },
      { ...ok, title: "   " },
      { ...ok, title: "x".repeat(201) },
      { ...ok, title: "a\nb" },
      { ...ok, author: "Author@example.com" },
      { ...ok, author: "nobody" },
      { ...ok, id: "BAD" },
      // The DO name is the artifact id.
      { ...ok, id: newArtifactId() },
      { ...ok, manifest: [] },
      { ...ok, manifest: [entry("app.js")] },
    ];
    for (const input of bad) {
      expect(await stub.create(input as never), JSON.stringify(input)).toEqual({ ok: false, error: "invalid" });
    }
    expect((await stub.create(ok)).ok).toBe(true);
  });

  it("validates manifests strictly", () => {
    expect(isManifest(manifest("a.css", "img/x.png"))).toBe(true);
    const bad: unknown[] = [
      null,
      [],
      [entry("index.html"), entry("index.html")],
      [entry("z.js"), entry("index.html")],
      [entry("index.html", -1)],
      [entry("index.html", ASSET_MAX_BYTES + 1)],
      // Eleven full-size videos pass VERSION_MAX_BYTES (250 MB); ten fit (below).
      [entry("index.html"), ...Array.from({ length: 11 }, (_, i) => entry(`v${i}.mp4`, ASSET_MAX_BYTES))],
      [{ ...entry("index.html"), sha256: "A".repeat(64) }],
      [{ ...entry("index.html"), sha256: "a".repeat(63) }],
      [{ ...entry("index.html"), type: "text/plain" }],
      [{ ...entry("index.html"), extra: 1 }],
      [entry("../index.html")],
      [entry("_f/x"), entry("index.html")],
      Array.from({ length: 101 }, (_, i) => entry(`f${String(i).padStart(3, "0")}.js`)),
    ];
    for (const m of bad) expect(isManifest(m), JSON.stringify(m)?.slice(0, 80)).toBe(false);
    expect(
      isManifest(
        Array.from({ length: 100 }, (_, i) => entry(i === 99 ? "index.html" : `f${String(i).padStart(3, "0")}.js`)),
      ),
    ).toBe(true);
    expect(ASSET_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(VERSION_MAX_BYTES).toBe(250 * 1024 * 1024);
    expect(
      isManifest([
        entry("index.html", 0),
        ...Array.from({ length: 10 }, (_, i) => entry(`v${i}.mp4`, ASSET_MAX_BYTES)),
      ]),
    ).toBe(true);
    // Phone formats have their own types now (decision 57).
    expect(isManifest([entry("clip.mov"), entry("index.html"), entry("voice.m4a")])).toBe(true);
    expect(assetContentType("clip.MOV")).toBe("video/quicktime");
    expect(assetContentType("a.3gp")).toBe("video/3gpp");
  });
});

describe("an id that was never created (item B10)", () => {
  /** Every table and meta row of the DO, read as stored. */
  const stored = (st: DurableObjectState) => ({
    tables: st.storage.sql
      .exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
      )
      .toArray()
      .map((t) => t.name),
  });

  it("every call answers as for no card, and the DO writes nothing: no table, no row", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const raw = env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
    const NOT_FOUND = { ok: false, error: "not_found" };
    const mid = "abcdefgh" as never;
    const linkId = "abcdefgh" as LinkId;
    const callers = [
      member(AUTHOR),
      { kind: "link", linkId },
      { kind: "owner", mid, exp: Math.floor(Date.now() / 1000) + 600 },
      { kind: "view", subject: "member", mid, exp: Math.floor(Date.now() / 1000) + 600 },
      { kind: "view", subject: "link", linkId, exp: Math.floor(Date.now() / 1000) + 600 },
    ] as never[];
    for (const c of callers) {
      const who = JSON.stringify(c);
      expect(await stub.resolveAccess(c), who).toEqual(NOT_FOUND);
      expect(await stub.getMeta(c), who).toEqual(NOT_FOUND);
      expect(await stub.commitVersion(c, { baseVersion: 1, rev: newRevision(2), manifest: manifest() }), who).toEqual(
        NOT_FOUND,
      );
      expect(await stub.trash(c), who).toEqual(NOT_FOUND);
      expect(await stub.restore(c), who).toEqual(NOT_FOUND);
      expect(await stub.createLink(c, { person: "Alice", level: "view", expiresAt: null }), who).toEqual(NOT_FOUND);
      expect(await stub.listLinks(c), who).toEqual(NOT_FOUND);
      expect(await stub.revokeLink(c, linkId), who).toEqual(NOT_FOUND);
      expect(await stub.extendLink(c, linkId, { by: null, fromNow: false }), who).toEqual(NOT_FOUND);
      expect(await stub.addMember(c, EDITOR), who).toEqual(NOT_FOUND);
      expect(await stub.removeMember(c, EDITOR), who).toEqual(NOT_FOUND);
      expect(await stub.removeMember(c, AUTHOR), who).toEqual(NOT_FOUND);
      expect(await stub.dataGet(c, "a/b"), who).toEqual(NOT_FOUND);
      expect(await stub.dataQuery(c, { collection: "a" }), who).toEqual(NOT_FOUND);
      expect(await stub.dataCollections(c), who).toEqual(NOT_FOUND);
      expect(await stub.dataWrite(c, [setOp("a/b", { x: 1 })]), who).toEqual(NOT_FOUND);
      expect((await stub.dataJson(c)).ok, who).toBe(false);
      expect((await stub.agentView(c)).ok, who).toBe(false);
      expect(await stub.recordFile(c, { id: newFileId(), name: "a.txt", type: "text/plain", size: 1 }), who).toEqual(
        NOT_FOUND,
      );
      expect(await stub.canUpload(c, 1), who).toEqual(NOT_FOUND);
      expect(await stub.forgetFile(c, newFileId()), who).toEqual(NOT_FOUND);
      expect(await stub.listFiles(c), who).toEqual(NOT_FOUND);
      expect(await stub.listFiles(c, { limit: 1 }), who).toEqual(NOT_FOUND);
      expect(await stub.getFile(c, newFileId()), who).toEqual(NOT_FOUND);
    }
    expect(await stub.getMemberByEmail(AUTHOR)).toBeNull();
    expect(await stub.vouch({ kind: "link", linkId } as never, newArtifactId())).toEqual(NOT_FOUND);
    expect(await stub.vouch({ kind: "owner", mid, exp: 1 } as never, newArtifactId(), { count: true })).toEqual(
      NOT_FOUND,
    );
    await stub.followCut({ from: newArtifactId(), mode: "cut" });
    await stub.followCut({ from: newArtifactId(), mode: "recheck" });
    // A socket: the refusal of a card that does not exist, as before.
    const owner = new Client(
      await stub.fetch(upgrade({ kind: "owner", mid, exp: Math.floor(Date.now() / 1000) + 600 })),
    );
    expect(await owner.next()).toEqual({ t: "bye", reason: "deleted" });
    const link = new Client(await stub.fetch(upgrade({ kind: "link", linkId })));
    expect(await link.next()).toEqual({ t: "bye", reason: "revoked" });
    expect(await runDurableObjectAlarm(raw)).toBe(false);
    await runInDurableObject(raw, (_i, st) => expect(stored(st)).toEqual({ tables: [] }));
    // A new instance on the same storage writes nothing either.
    await evictDurableObject(raw);
    expect(await stub.resolveAccess(member(AUTHOR))).toEqual(NOT_FOUND);
    await runInDurableObject(raw, (_i, st) => expect(stored(st)).toEqual({ tables: [] }));
    // create() makes the tables and the card.
    expect(
      (await stub.create({ id, title: "Late", author: AUTHOR, rev: newRevision(1), manifest: manifest() })).ok,
    ).toBe(true);
    await runInDurableObject(raw, (_i, st) =>
      expect(stored(st).tables).toEqual(expect.arrayContaining(["meta", "docs", "links", "members", "files"])),
    );
    expect((await stub.getMeta(member(AUTHOR))).ok).toBe(true);
  });
});

describe("commitVersion", () => {
  it("bumps the version, returns previousRev, reloads sockets and updates every member's Space", async () => {
    const s = await seed("Old title");
    const editor = await addEditor(s);
    const link = await newLink(s, "view");
    const c = await connect(s, linkClaims(link));
    const welcome = await c.hello();
    const before = await s.stub.getMeta(member(AUTHOR));
    if (!before.ok) throw new Error();

    const rev = newRevision(2);
    const r = await s.stub.commitVersion(ownerClaims(editor), {
      baseVersion: 1,
      rev,
      manifest: manifest("b.js"),
      title: "New title",
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.previousRev).toBe(before.meta.rev);
    expect(r.meta).toMatchObject({ version: 2, rev, title: "New title" });
    // reload carries a token for the new rev: the old one cannot open it, and ct_req may be throttled.
    const reload = await c.next();
    expect(reload).toEqual({ t: "reload", version: 2, rev, ct: expect.any(String), ctExp: expect.any(Number) });
    if (reload.t !== "reload") throw new Error();
    expect(await verifyContentToken(env.K_CONTENT, s.id, rev, reload.ct)).toMatchObject({
      rev,
      exp: reload.ctExp / 1000,
    });
    expect(await verifyContentToken(env.K_CONTENT, s.id, rev, welcome.ct)).toBeNull();
    expect(await verifyContentToken(env.K_CONTENT, s.id, before.meta.rev, reload.ct)).toBeNull();
    await whenSpaceSynced(s.id);
    for (const [email, role] of [
      [AUTHOR, "author"],
      [EDITOR, "editor"],
    ] as const) {
      const e = (await spaceStub(env.SPACE, email).list()).find((x) => x.id === s.id);
      expect(e).toMatchObject({ title: "New title", role, updatedAt: r.meta.updatedAt });
    }
    c.close();
  });

  it("answers a stale base with conflict and the current version and rev", async () => {
    const s = await seed();
    const rev2 = newRevision(2);
    expect((await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev: rev2, manifest: manifest() })).ok).toBe(
      true,
    );
    // A racing publish from the same base loses.
    expect(
      await s.stub.commitVersion(member(AUTHOR), { baseVersion: 1, rev: newRevision(2), manifest: manifest() }),
    ).toEqual({
      ok: false,
      error: "conflict",
      version: 2,
      rev: rev2,
    });
  });

  it("rejects a rev that is not baseVersion + 1, bad manifests and non-owners", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    for (const input of [
      { baseVersion: 1, rev: newRevision(3), manifest: manifest() },
      { baseVersion: 0, rev: newRevision(1), manifest: manifest() },
      { baseVersion: 1, rev: newRevision(2), manifest: [] },
      { baseVersion: 1, rev: newRevision(2), manifest: manifest(), title: "" },
    ]) {
      expect(await s.stub.commitVersion(caller, input as never)).toEqual({ ok: false, error: "invalid" });
    }
    const data = await newLink(s, "data");
    const input = { baseVersion: 1, rev: newRevision(2), manifest: manifest() };
    expect(await s.stub.commitVersion(linkClaims(data), input)).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.commitVersion(member("stranger@example.com"), input)).toEqual({
      ok: false,
      error: "not_found",
    });
    const none = artifactStub(env.ARTIFACT, newArtifactId());
    expect(await none.commitVersion(caller, input)).toEqual({ ok: false, error: "not_found" });
  });
});

describe("trash and restore", () => {
  it("author only; sets and clears the single alarm; marks every Space", async () => {
    const s = await seed();
    await addEditor(s);
    expect(await s.stub.trash(member(EDITOR))).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.trash(member("stranger@example.com"))).toEqual({ ok: false, error: "not_found" });

    const t = await s.stub.trash(member(AUTHOR));
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    expect(await s.stub.trash(member(AUTHOR))).toEqual({ ok: true, trashedAt: t.trashedAt });
    await runInDurableObject(s.raw, async (_i, state) => {
      expect(await state.storage.getAlarm()).toBe(t.trashedAt + TRASH_TTL_MS);
    });
    await whenSpaceSynced(s.id);
    for (const email of [AUTHOR, EDITOR]) {
      expect((await spaceStub(env.SPACE, email).list({ trashed: true })).find((e) => e.id === s.id)?.trashedAt).toBe(
        t.trashedAt,
      );
    }

    expect(await s.stub.restore(member(EDITOR))).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: true });
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: true });
    await runInDurableObject(s.raw, async (_i, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
    });
    await whenSpaceSynced(s.id);
    for (const email of [AUTHOR, EDITOR]) {
      expect((await spaceStub(env.SPACE, email).list()).find((e) => e.id === s.id)?.trashedAt).toBeNull();
    }
  });
});

describe("trash alarm", () => {
  async function putObjects(id: ArtifactId, n: number): Promise<string[]> {
    const keys: string[] = [];
    for (let i = 0; i < n; i++) keys.push(`a/${id}/v1-abcdefgh/f${i}.js`);
    keys.push(`f/${id}/${newFileId()}`, `f/${id}/${newFileId()}`);
    await Promise.all(keys.map((k) => env.BUCKET.put(k, "x")));
    return keys;
  }

  it("deletes both R2 prefixes, every member's Space row and all storage; then the artifact is gone", async () => {
    const s = await seed();
    await addEditor(s);
    const keys = await putObjects(s.id, 5);
    const other = await seed();
    const otherKeys = await putObjects(other.id, 1);
    await s.stub.dataWrite(member(AUTHOR), [setOp("d/1", { x: 1 })]);

    const t = await s.stub.trash(member(AUTHOR));
    if (!t.ok) throw new Error();
    // Before it is due, the alarm only re-arms.
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    expect((await env.BUCKET.list({ prefix: `a/${s.id}/` })).objects).toHaveLength(5);
    await runInDurableObject(s.raw, async (_i, st) =>
      expect(await st.storage.getAlarm()).toBe(t.trashedAt + TRASH_TTL_MS),
    );

    ArtifactDO.clock = () => t.trashedAt + TRASH_TTL_MS + 1;
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    for (const prefix of [`a/${s.id}/`, `f/${s.id}/`]) expect((await env.BUCKET.list({ prefix })).objects).toEqual([]);
    for (const k of keys) expect(await env.BUCKET.head(k)).toBeNull();
    for (const k of otherKeys) expect(await env.BUCKET.head(k)).not.toBeNull();
    for (const email of [AUTHOR, EDITOR]) {
      const all = [
        ...(await spaceStub(env.SPACE, email).list()),
        ...(await spaceStub(env.SPACE, email).list({ trashed: true })),
      ];
      expect(all.find((e) => e.id === s.id)).toBeUndefined();
    }
    await whenSpaceSynced(other.id);
    expect((await spaceStub(env.SPACE, AUTHOR).list()).some((e) => e.id === other.id)).toBe(true);
    const tablesAndRows = (st: DurableObjectState) => ({
      tables: st.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
        )
        .toArray()
        .map((t) => t.name),
      meta: st.storage.sql
        .exec<{ k: string }>("SELECT k FROM meta")
        .toArray()
        .map((r) => r.k),
    });
    // Only the `gone` marker is left.
    await runInDurableObject(s.raw, async (_i, st) => {
      expect(tablesAndRows(st)).toEqual({ tables: ["meta"], meta: ["gone"] });
      expect(await st.storage.getAlarm()).toBeNull();
    });
    // Running again is a no-op.
    expect(await runDurableObjectAlarm(s.raw)).toBe(false);
    // The live instance and a fresh one (after eviction) report the artifact as gone and never re-create tables.
    expect(await s.stub.resolveAccess(member(AUTHOR))).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.getMemberByEmail(AUTHOR)).toBeNull();
    // The live instance holds no card of before the purge: an owner token hears `deleted`, as on a fresh one.
    const live = new Client(await s.stub.fetch(upgrade(ownerClaims(s.author))));
    expect(await live.next()).toEqual({ t: "bye", reason: "deleted" });
    await evictDurableObject(s.raw);
    // A person's link hears `revoked` here as for every other end (decision 119); an owner token hears `deleted`.
    const link = new Client(await s.stub.fetch(upgrade({ kind: "link", linkId: "abcdefgh" as LinkId })));
    expect(await link.next()).toEqual({ t: "bye", reason: "revoked" });
    const owner = new Client(await s.stub.fetch(upgrade(ownerClaims(s.author))));
    expect(await owner.next()).toEqual({ t: "bye", reason: "deleted" });
    expect(await s.stub.dataJson({ kind: "link", linkId: "abcdefgh" as LinkId })).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(
      await s.stub.create({ id: s.id, title: "again", author: AUTHOR, rev: newRevision(1), manifest: manifest() }),
    ).toEqual({
      ok: false,
      error: "exists",
    });
    await runInDurableObject(s.raw, async (_i, st) => {
      expect(tablesAndRows(st)).toEqual({ tables: ["meta"], meta: ["gone"] });
    });
  });

  it("a failed purge re-arms its own alarm and keeps the purging marker; restore stays refused; a later run finishes", async () => {
    const s = await seed();
    const keys = await putObjects(s.id, 2);
    const t = await s.stub.trash(member(AUTHOR));
    if (!t.ok) throw new Error();
    // R2 fails on the people's files prefix, after the agent's files are already gone.
    await runInDurableObject(s.raw, async (i: ArtifactDO) => {
      const holder = i as unknown as { env: Env };
      const real = holder.env.BUCKET;
      holder.env = {
        ...holder.env,
        BUCKET: {
          list: (o: R2ListOptions) => real.list(o),
          delete: async (k: string[]) => {
            if (k.some((x) => x.startsWith("f/"))) throw new Error("R2 503");
            return real.delete(k);
          },
        } as unknown as R2Bucket,
      };
    });
    const due = t.trashedAt + TRASH_TTL_MS + 1;
    const state = () =>
      runInDurableObject(s.raw, async (_i, st) => ({
        alarm: await st.storage.getAlarm(),
        purging: st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'purging'").toArray()[0]?.v ?? null,
      }));
    ArtifactDO.clock = () => due;
    // Not thrown to the runtime (whose retries give out): the run re-armed itself before the first delete.
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    expect(await state()).toEqual({ alarm: due + PURGE_RETRY_MS, purging: String(due) });
    expect(await env.BUCKET.head(keys[0]!)).toBeNull();
    expect(await env.BUCKET.head(keys.at(-1)!)).not.toBeNull();
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: false, error: "trashed" });
    // Even with a clock that says "not due yet" (skew), the persisted purge marker refuses it.
    ArtifactDO.clock = () => t.trashedAt + 1;
    expect(await s.stub.restore(member(AUTHOR))).toEqual({ ok: false, error: "trashed" });

    // Still failing an hour later: armed again, and the marker keeps the first start.
    ArtifactDO.clock = () => due + PURGE_RETRY_MS;
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    expect(await state()).toEqual({ alarm: due + 2 * PURGE_RETRY_MS, purging: String(due) });

    // R2 recovers: the armed alarm finishes the purge, and nothing stays armed.
    await runInDurableObject(s.raw, async (i: ArtifactDO) => {
      (i as unknown as { env: Env }).env = env;
    });
    ArtifactDO.clock = () => due + 2 * PURGE_RETRY_MS;
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    for (const k of keys) expect(await env.BUCKET.head(k)).toBeNull();
    expect(await s.stub.getMeta(member(AUTHOR))).toEqual({ ok: false, error: "not_found" });
    expect((await state()).alarm).toBeNull();
    expect(await runDurableObjectAlarm(s.raw)).toBe(false);
  });

  it("deletes more objects than one R2 batch", async () => {
    const s = await seed();
    await putObjects(s.id, 1005);
    const t = await s.stub.trash(member(AUTHOR));
    if (!t.ok) throw new Error();
    ArtifactDO.clock = () => t.trashedAt + TRASH_TTL_MS;
    expect(await runDurableObjectAlarm(s.raw)).toBe(true);
    expect((await env.BUCKET.list({ prefix: `a/${s.id}/` })).objects).toEqual([]);
  });

  it("a restore before the alarm cancels it", async () => {
    const s = await seed();
    const keys = await putObjects(s.id, 2);
    await s.stub.trash(member(AUTHOR));
    await s.stub.restore(member(AUTHOR));
    ArtifactDO.clock = () => Date.now() + TRASH_TTL_MS * 2;
    expect(await runDurableObjectAlarm(s.raw)).toBe(false);
    for (const k of keys) expect(await env.BUCKET.head(k)).not.toBeNull();
    expect((await s.stub.getMeta(member(AUTHOR))).ok).toBe(true);
  });
});
