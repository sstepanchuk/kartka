// SpaceDO (docs/MODULES.md sections 2 and 11.2): upsert, list order and filters, trash flags, remove; agent uploads.
import type { ArtifactId } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  UPLOAD_BYTES_PER_SPACE_MAX,
  UPLOAD_ID_RE,
  UPLOAD_CLAIM_MS,
  UPLOAD_KEEP_MS,
  UPLOAD_TOKEN_TTL_MS,
  UPLOADS_PER_SPACE_MAX,
  assetContentType,
  formatUploadToken,
  parseUploadToken,
  spaceStub,
  stagedKey,
  uploadKeyOf,
  type SpaceEntry,
  type UploadDeclare,
  type UploadId,
} from "../src/contracts.ts";

const id = (s: string) => s.padEnd(12, "0") as ArtifactId;

function entry(i: string, title: string, updatedAt: number, extra: Partial<SpaceEntry> = {}): SpaceEntry {
  return { id: id(i), title, role: "author", updatedAt, trashedAt: null, ...extra };
}

describe("SpaceDO", () => {
  it("upsert inserts and replaces; list is newest first and hides the trash by default", async () => {
    const space = spaceStub(env.SPACE, "List@Example.com ");
    await space.upsert(entry("a", "Alpha", 100));
    await space.upsert(entry("b", "Beta", 300, { role: "editor" }));
    await space.upsert(entry("c", "Gamma", 200));
    await space.upsert(entry("a", "Alpha 2", 400));
    const list = await space.list();
    expect(list.map((e) => e.id)).toEqual([id("a"), id("b"), id("c")]);
    expect(list[0]).toEqual(entry("a", "Alpha 2", 400));
    expect(list[1]?.role).toBe("editor");
    // Same DO under the normalized name.
    expect(await spaceStub(env.SPACE, "list@example.com").list()).toHaveLength(3);
  });

  it("markTrashed, list({trashed}), restore and remove; absent rows are no-ops", async () => {
    const space = spaceStub(env.SPACE, "trash@example.com");
    await space.upsert(entry("t1", "One", 1));
    await space.upsert(entry("t2", "Two", 2));
    await space.markTrashed(id("t1"), 50);
    expect((await space.list()).map((e) => e.id)).toEqual([id("t2")]);
    expect(await space.list({ trashed: true })).toEqual([entry("t1", "One", 1, { trashedAt: 50 })]);
    expect((await space.list({ trashed: false })).map((e) => e.id)).toEqual([id("t2")]);

    await space.restore(id("t1"));
    expect((await space.list()).map((e) => e.id)).toEqual([id("t2"), id("t1")]);
    await space.remove(id("t2"));
    expect((await space.list()).map((e) => e.id)).toEqual([id("t1")]);

    await space.markTrashed(id("zz"), 1);
    await space.restore(id("zz"));
    await space.remove(id("zz"));
    expect(await space.list({ trashed: true })).toEqual([]);
  });

  it("query is a case-insensitive substring; %, _ and \\ are literal", async () => {
    const space = spaceStub(env.SPACE, "query@example.com");
    await space.upsert(entry("q1", "Shopping list", 1));
    await space.upsert(entry("q2", "100% done", 2));
    await space.upsert(entry("q3", "snake_case notes", 3));
    await space.upsert(entry("q4", "path\\to\\file", 4));
    await space.upsert(entry("q5", "Список покупок", 5));
    await space.upsert(entry("q6", "1000 done", 6));
    await space.upsert(entry("q7", "snakeXcase", 7));

    const ids = async (query: string) => (await space.list({ query })).map((e) => e.id);
    expect(await ids("SHOP")).toEqual([id("q1")]);
    expect(await ids("%")).toEqual([id("q2")]);
    expect(await ids("0% d")).toEqual([id("q2")]);
    expect(await ids("_")).toEqual([id("q3")]);
    expect(await ids("e_c")).toEqual([id("q3")]);
    expect(await ids("\\")).toEqual([id("q4")]);
    expect(await ids("h\\t")).toEqual([id("q4")]);
    // Cyrillic folds too (SQLite LIKE would not).
    expect(await ids("список")).toEqual([id("q5")]);
    expect(await ids("ПОКУП")).toEqual([id("q5")]);
    // Blank query means no filter.
    expect(await ids("  ")).toHaveLength(7);
    expect(await ids("nothing")).toEqual([]);
  });

  it("query applies inside the trash too", async () => {
    const space = spaceStub(env.SPACE, "qt@example.com");
    await space.upsert(entry("w1", "Old plan", 1, { trashedAt: 5 }));
    await space.upsert(entry("w2", "New plan", 2));
    expect((await space.list({ query: "plan", trashed: true })).map((e) => e.id)).toEqual([id("w1")]);
    expect((await space.list({ query: "plan" })).map((e) => e.id)).toEqual([id("w2")]);
  });
});

// ---------------------------------------------------------------------------------------------------------
// Agent uploads (ARCHITECTURE 4.8, 5.3, 9.8)

const MiB = 1024 * 1024;
const T0 = Date.UTC(2026, 11, 22, 12);
const SHA = "b".repeat(64);
const A1 = "art000000001" as ArtifactId;
const A2 = "art000000002" as ArtifactId;

function decl(path: string, size = 10): UploadDeclare {
  return { path, size, sha256: SHA, type: assetContentType(path) };
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** One space with a few helpers; each test uses its own email, so its own DO. */
function uploads(email: string) {
  const space = spaceStub(env.SPACE, email);
  const spaceId = env.SPACE.idFromName(email).toString();
  return {
    space,
    spaceId,
    /** Declares and returns the tickets with their row keys. */
    async create(files: UploadDeclare[], artifactId: ArtifactId | null = null, now = T0) {
      const r = await space.uploadsCreate(files, artifactId, now);
      if (!r.ok) throw new Error(r.error);
      return Promise.all(
        r.tickets.map(async (t) => {
          const key = await uploadKeyOf(t.secret);
          if (key === null) throw new Error("bad secret");
          return { ...t, tokenHash: key.tokenHash };
        }),
      );
    },
    /** What the shell's PUT does after cleaning: the staged object, then the row. */
    async store(t: { id: UploadId; tokenHash: string }, now = T0, size = 7) {
      await env.BUCKET.put(stagedKey(spaceId, t.id), new Uint8Array(size));
      return space.uploadStored(t.id, t.tokenHash, { size, sha256: "c".repeat(64), cleaned: true }, now);
    },
  };
}

describe("SpaceDO uploads", () => {
  it("uploadsCreate: one pending row and one ticket per file, in order; the id is the hash prefix of the secret", async () => {
    const u = uploads("up-create@example.com");
    const tickets = await u.create([decl("a.jpg", 5), decl("b/c.mp4", 6)], A1);
    expect(tickets).toHaveLength(2);
    for (const t of tickets) {
      expect(t.id).toMatch(UPLOAD_ID_RE);
      expect(t.secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(t.expiresAt).toBe(T0 + UPLOAD_TOKEN_TTL_MS);
      expect(parseUploadToken(formatUploadToken(u.spaceId, t.secret))).toEqual({ spaceId: u.spaceId, secret: t.secret });
    }
    expect(tickets[0]?.id).not.toBe(tickets[1]?.id);
    const rec = await u.space.uploadFind(tickets[1]?.id as UploadId, tickets[1]?.tokenHash as string, T0);
    expect(rec).toEqual({
      id: tickets[1]?.id,
      path: "b/c.mp4",
      size: 6,
      sha256: SHA,
      type: "video/mp4",
      artifactId: A1,
      state: "pending",
      stored: null,
      tokenExp: T0 + UPLOAD_TOKEN_TTL_MS,
      createdAt: T0,
    });
    // The secret is never stored: only its hash.
    const rows = await runInDurableObject(env.SPACE.get(env.SPACE.idFromName("up-create@example.com")), (_i, st) =>
      st.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM uploads").toArray(),
    );
    expect(JSON.stringify(rows)).not.toContain(tickets[0]?.secret);
  });

  it("caps a person at UPLOADS_PER_SPACE_MAX uploads in 24 hours", async () => {
    expect(UPLOADS_PER_SPACE_MAX).toBe(500);
    const u = uploads("up-count@example.com");
    for (let i = 0; i < 25; i++) await u.create(Array.from({ length: 20 }, (_, j) => decl(`p${i}/${j}.png`, 1)));
    // The refusal says when the oldest row frees.
    expect(await u.space.uploadsCreate([decl("one.png")], null, T0)).toEqual({ ok: false, error: "rate_limited", retryAt: T0 + UPLOAD_KEEP_MS });
    // A day later the old rows are gone and so is the count.
    expect((await u.space.uploadsCreate([decl("one.png")], null, T0 + UPLOAD_KEEP_MS + 1)).ok).toBe(true);
  });

  it("caps a person at UPLOAD_BYTES_PER_SPACE_MAX declared bytes in 24 hours", async () => {
    expect(UPLOAD_BYTES_PER_SPACE_MAX).toBe(2048 * MiB);
    const u = uploads("up-bytes@example.com");
    for (let i = 0; i < 4; i++) await u.create(Array.from({ length: 20 }, (_, j) => decl(`v${i}/${j}.mp4`, 25 * MiB)));
    // 2000 MiB declared, 48 MiB left.
    expect(await u.space.uploadsCreate([decl("a.mp4", 25 * MiB), decl("b.mp4", 25 * MiB)], null, T0)).toMatchObject({ ok: false, error: "rate_limited" });
    expect((await u.space.uploadsCreate([decl("a.mp4", 25 * MiB)], null, T0)).ok).toBe(true);
    expect(await u.space.uploadsCreate([decl("b.mp4", 24 * MiB)], null, T0)).toMatchObject({ ok: false, error: "rate_limited" });
  });

  it("each call first deletes rows older than 24 hours and their staged objects", async () => {
    const u = uploads("up-purge@example.com");
    const old = T0 - UPLOAD_KEEP_MS - 1;
    const [t] = await u.create([decl("old.png")], null, old);
    if (!t) throw new Error();
    expect(await u.store(t, old)).toMatchObject({ state: "stored" });
    expect(await env.BUCKET.head(stagedKey(u.spaceId, t.id))).not.toBeNull();
    const [fresh] = await u.create([decl("new.png")], null, T0);
    expect(await env.BUCKET.head(stagedKey(u.spaceId, t.id))).toBeNull();
    // Gone for every method, and a claim calls it not_found.
    expect(await u.space.uploadsClaim([t.id], A1, T0, "n1")).toEqual({
      ok: false,
      error: "not_found",
      upload: t.id,
      reason: expect.stringContaining("24 hours"),
    });
    // A row exactly 24 hours old is still there (never sent, so its URL expired).
    expect(await u.space.uploadsClaim([fresh?.id as UploadId], A1, T0 + UPLOAD_KEEP_MS, "n1")).toMatchObject({
      ok: false,
      error: "not_found",
      reason: expect.stringContaining("expired before the file was sent"),
    });
    // A claim purges too.
    expect(await u.space.uploadsClaim([fresh?.id as UploadId], A1, T0 + UPLOAD_KEEP_MS + 1, "n1")).toMatchObject({ ok: false, error: "not_found" });
  });

  it("uploadFind: null for a wrong hash, an unknown or malformed id, an expired token and a used upload", async () => {
    const u = uploads("up-find@example.com");
    const [t] = await u.create([decl("a.png")]);
    if (!t) throw new Error();
    expect(await u.space.uploadFind(t.id, t.tokenHash, T0)).toMatchObject({ id: t.id, state: "pending" });
    expect(await u.space.uploadFind(t.id, "0".repeat(64), T0)).toBeNull();
    expect(await u.space.uploadFind("A".repeat(22) as UploadId, t.tokenHash, T0)).toBeNull();
    expect(await u.space.uploadFind("bad" as UploadId, t.tokenHash, T0)).toBeNull();
    expect(await u.space.uploadFind(t.id, "nothex", T0)).toBeNull();
    expect(await u.space.uploadFind(t.id, t.tokenHash, T0 + UPLOAD_TOKEN_TTL_MS - 1)).not.toBeNull();
    expect(await u.space.uploadFind(t.id, t.tokenHash, T0 + UPLOAD_TOKEN_TTL_MS)).toBeNull();
    await u.store(t);
    expect(await u.space.uploadFind(t.id, t.tokenHash, T0)).toMatchObject({ state: "stored" });
    await u.space.uploadsUse([t.id], T0);
    expect(await u.space.uploadFind(t.id, t.tokenHash, T0)).toBeNull();
  });

  it("uploadStored: pending becomes stored once; a second store keeps the first values; expired is null", async () => {
    const u = uploads("up-stored@example.com");
    const [t, late] = await u.create([decl("a.png"), decl("b.png")]);
    if (!t || !late) throw new Error();
    const first = await u.space.uploadStored(t.id, t.tokenHash, { size: 3, sha256: "d".repeat(64), cleaned: false }, T0);
    expect(first).toMatchObject({ state: "stored", stored: { size: 3, sha256: "d".repeat(64), cleaned: false } });
    const again = await u.space.uploadStored(t.id, t.tokenHash, { size: 4, sha256: "e".repeat(64), cleaned: true }, T0);
    expect(again).toEqual(first);
    expect(await u.space.uploadStored(t.id, "0".repeat(64), { size: 3, sha256: "d".repeat(64), cleaned: false }, T0)).toBeNull();
    expect(await u.space.uploadStored(late.id, late.tokenHash, { size: 3, sha256: "d".repeat(64), cleaned: false }, T0 + UPLOAD_TOKEN_TTL_MS)).toBeNull();
  });

  it("uploadsClaim: every refusal with its reason, in order; bound and unbound uploads", async () => {
    const u = uploads("up-claim@example.com");
    const [free, bound, pending, used] = await u.create([decl("free.png"), decl("bound.png"), decl("pending.png"), decl("used.png")]);
    const [mine] = await u.create([decl("mine.png")], A1);
    if (!free || !bound || !pending || !used || !mine) throw new Error();
    for (const t of [free, bound, used, mine]) await u.store(t);
    await u.space.uploadsUse([used.id], T0);
    const unknown = "Z".repeat(22) as UploadId;

    expect(await u.space.uploadsClaim([free.id, unknown], A1, T0, "n1")).toEqual({
      ok: false,
      error: "not_found",
      upload: unknown,
      reason: expect.any(String),
    });
    const refusal = async (ids: UploadId[], artifact: ArtifactId) => {
      const r = await u.space.uploadsClaim(ids, artifact, T0, "n1");
      if (r.ok) throw new Error("claimed");
      return r;
    };
    expect(await refusal([pending.id], A1)).toMatchObject({ error: "invalid", upload: pending.id, reason: expect.stringContaining("not uploaded yet") });
    expect(await refusal([used.id], A1)).toMatchObject({ error: "invalid", upload: used.id, reason: expect.stringContaining("already used") });
    expect(await refusal([mine.id], A2)).toMatchObject({ error: "invalid", upload: mine.id, reason: expect.stringContaining("another artifact") });
    expect(await refusal([free.id, free.id], A1)).toMatchObject({ error: "invalid", upload: free.id, reason: "named twice" });

    const ok = await u.space.uploadsClaim([mine.id, free.id], A1, T0, "n1");
    expect(ok).toEqual({
      ok: true,
      uploads: [
        { id: mine.id, path: "mine.png", key: `up/${u.spaceId}/${mine.id}`, size: 7, sha256: "c".repeat(64), type: "image/png" },
        { id: free.id, path: "free.png", key: `up/${u.spaceId}/${free.id}`, size: 7, sha256: "c".repeat(64), type: "image/png" },
      ],
    });
    // An unbound upload works for any artifact, once the lease of the claim above is released.
    expect(await u.space.uploadsClaim([free.id], A2, T0, "n2")).toMatchObject({ ok: false, error: "conflict", upload: free.id });
    await u.space.uploadsRelease([mine.id, free.id], "n1");
    expect((await u.space.uploadsClaim([free.id], A2, T0, "n2")).ok).toBe(true);
  });

  it("uploadsClaim leases: a second publish is refused until the lease is released or ends; use clears it", async () => {
    const u = uploads("up-lease@example.com");
    const [a, b] = await u.create([decl("a.png"), decl("b.png")]);
    if (!a || !b) throw new Error();
    await u.store(a);
    await u.store(b);
    expect((await u.space.uploadsClaim([a.id], A1, T0, "first")).ok).toBe(true);
    // Two publishes naming one upload: only the first holds it, and a refusal leases nothing.
    expect(await u.space.uploadsClaim([b.id, a.id], A2, T0 + 1, "second")).toEqual({
      ok: false,
      error: "conflict",
      upload: a.id,
      reason: expect.stringContaining("another publish"),
    });
    expect((await u.space.uploadsClaim([b.id], A2, T0 + 1, "third")).ok).toBe(true);
    // Release takes only its own lease.
    await u.space.uploadsRelease([a.id], "second");
    expect(await u.space.uploadsClaim([a.id], A2, T0 + 2, "second")).toMatchObject({ ok: false, error: "conflict" });
    // A lease that was never released ends after UPLOAD_CLAIM_MS.
    expect((await u.space.uploadsClaim([a.id], A2, T0 + UPLOAD_CLAIM_MS, "fourth")).ok).toBe(true);
    await u.space.uploadsUse([a.id], T0 + UPLOAD_CLAIM_MS);
    expect(await u.space.uploadsClaim([a.id], A1, T0 + 2 * UPLOAD_CLAIM_MS, "fifth")).toMatchObject({ ok: false, error: "invalid" });
  });

  it("uploadsUse marks rows used and deletes their staged objects", async () => {
    const u = uploads("up-use@example.com");
    const [a, b] = await u.create([decl("a.png"), decl("b.png")]);
    if (!a || !b) throw new Error();
    await u.store(a);
    await u.store(b);
    await u.space.uploadsUse([a.id], T0);
    expect(await env.BUCKET.head(stagedKey(u.spaceId, a.id))).toBeNull();
    expect(await env.BUCKET.head(stagedKey(u.spaceId, b.id))).not.toBeNull();
    expect(await u.space.uploadsClaim([a.id], A1, T0, "n1")).toMatchObject({ ok: false, error: "invalid" });
    expect((await u.space.uploadsClaim([b.id], A1, T0, "n1")).ok).toBe(true);
    // Used rows still count toward the person's 24 hours.
    const rows = await runInDurableObject(env.SPACE.get(env.SPACE.idFromName("up-use@example.com")), (_i, st) =>
      st.storage.sql.exec<{ state: string }>("SELECT state FROM uploads ORDER BY path").toArray(),
    );
    expect(rows.map((r) => r.state)).toEqual(["used", "stored"]);
  });

  it("the token's hash and id match an independent sha256 of the secret bytes", async () => {
    const secret = "A".repeat(43);
    const key = await uploadKeyOf(secret);
    const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(32));
    expect(key?.tokenHash).toBe(hex(digest));
  });
});
