// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/meta.ts: the `edges` rows of links between cards, the
// edges and the reach (ARCHITECTURE 4.11 items 2 and 3; decision 125, MG1), and MetaRepo's cache. Fixtures: ./support.ts.
import { newArtifactId, newRevision, type ArtifactId, type Revision } from "@kartka/proto/ids";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { type Caller } from "../../../src/contracts/artifact-rpc.ts";
import { type Manifest } from "../../../src/contracts/r2-keys.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import {
  AUTHOR,
  EDITOR,
  addEditor,
  linkClaims,
  manifest,
  member,
  newLink,
  ownerClaims,
  seed,
  type Seeded,
} from "./support.ts";

describe("links between cards: the edges rows (ARCHITECTURE 4.11 items 2 and 3, decision 125)", () => {
  const B = "r7m2k9q4x1ba" as ArtifactId;
  const C = "c0c0c0c0c0c0" as ArtifactId;
  /** A write's id as a test reads it: the card's letter, or `reach` for the reach row. */
  const NAME: Record<string, string> = { [B]: "B", [C]: "C", "*": "reach" };

  /** The rows as stored: the edges in link order with their vouchers, and the reach row's value. */
  async function edgeRows(s: Seeded): Promise<{ edges: [string, string | null][]; reach?: string }> {
    return runInDurableObject(s.raw, (_i, st) => {
      const rows = st.storage.sql
        .exec<{ id: string; n: number | null; voucher: string | null; reach: string | null }>(
          "SELECT id, n, voucher, reach FROM edges ORDER BY n",
        )
        .toArray();
      const reach = rows.find((r) => r.id === "*");
      const edges = rows.filter((r) => r.id !== "*").map((r): [string, string | null] => [r.id, r.voucher]);
      expect(edges.map((_e, n) => n)).toEqual(rows.filter((r) => r.id !== "*").map((r) => r.n));
      if (reach !== undefined) expect([reach.n, reach.voucher]).toEqual([null, null]);
      return reach === undefined ? { edges } : { edges, reach: reach.reach as string };
    });
  }

  /**
   * One commit inside the DO, the row writes of `edges` that it made (`INSERT <B|C|reach>` or `DELETE <...>`), and
   * the edges that it answers the caller vouches for.
   */
  async function commitWrites(
    s: Seeded,
    caller: Caller,
    input: Record<string, unknown>,
  ): Promise<{ ok: boolean; writes: string[]; vouched?: ArtifactId[] }> {
    return runInDurableObject(s.raw, async (i: ArtifactDO, st) => {
      const spy = vi.spyOn(st.storage.sql, "exec");
      try {
        const r = await i.commitVersion(caller, input as never);
        const writes: string[] = [];
        for (const [query, ...args] of spy.mock.calls) {
          const m = /^(INSERT INTO|DELETE FROM) (edges|meta)\b/.exec(query);
          if (m?.[2] === "meta" && ["links", "reach"].includes(String(args[0]))) writes.push(`meta ${String(args[0])}`);
          if (m?.[2] === "edges")
            writes.push(`${m[1] === "DELETE FROM" ? "DELETE" : "INSERT"} ${NAME[String(args[0])] ?? String(args[0])}`);
        }
        return r.ok ? { ok: true, writes, vouched: r.vouched } : { ok: false, writes };
      } finally {
        spy.mockRestore();
      }
    });
  }

  const next = async (s: Seeded): Promise<{ baseVersion: number; rev: Revision; manifest: Manifest }> => {
    const m = await s.stub.getMeta(member(AUTHOR));
    if (!m.ok) throw new Error(m.error);
    return { baseVersion: m.meta.version, rev: newRevision(m.meta.version + 1), manifest: manifest() };
  };

  it("create writes the edges with the author as voucher, and the reach; getMeta and agentView read them", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const r = await stub.create({
      id,
      title: "List",
      author: AUTHOR,
      rev: newRevision(1),
      manifest: manifest(),
      links: [B, C],
      reach: "view",
    });
    if (!r.ok) throw new Error(r.error);
    expect(r.meta.reach).toBe("view");
    const s: Seeded = { id, stub, raw: env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), author: r.member };
    expect(await edgeRows(s)).toEqual({
      edges: [
        [B, AUTHOR],
        [C, AUTHOR],
      ],
      reach: "view",
    });
    const link = await newLink(s, "view");
    for (const opts of [undefined, { head: true as const }]) {
      const v = await stub.agentView(linkClaims(link) as never, opts);
      if (!v.ok) throw new Error(v.error);
      // The ids only: a voucher never reaches a view.
      expect(v.body.links).toEqual([B, C]);
    }
  });

  it("no edges and no reach: no row; agentView has no links; getMeta's reach is null", async () => {
    const s = await seed();
    expect(await edgeRows(s)).toEqual({ edges: [] });
    const m = await s.stub.getMeta(member(AUTHOR));
    expect(m.ok && m.meta.reach).toBe(null);
    const v = await s.stub.agentView(member(AUTHOR));
    expect(v.ok && v.body).not.toHaveProperty("links");
  });

  it("a commit writes each row only when it changes; an absent reach keeps it, null deletes it, absent links clears them", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: [B], reach: "data" })).toEqual({
      ok: true,
      writes: ["INSERT B", "INSERT reach"],
      vouched: [B],
    });
    // The same edges, no reach: nothing to write, and the reach stays.
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: [B] })).toEqual({
      ok: true,
      writes: [],
      vouched: [B],
    });
    expect(await edgeRows(s)).toEqual({ edges: [[B, AUTHOR]], reach: "data" });
    // Another member publishes through an owner token: the edge it adds is its own; the kept edge stays the author's
    // and moves to its new place. The same reach writes nothing.
    expect(await commitWrites(s, ownerClaims(editor), { ...(await next(s)), links: [C, B], reach: "data" })).toEqual({
      ok: true,
      writes: ["INSERT C", "INSERT B"],
      vouched: [C],
    });
    expect(await edgeRows(s)).toEqual({
      edges: [
        [C, EDITOR],
        [B, AUTHOR],
      ],
      reach: "data",
    });
    // A new reach rewrites the reach row only.
    expect(await commitWrites(s, ownerClaims(editor), { ...(await next(s)), links: [C, B], reach: "view" })).toEqual({
      ok: true,
      writes: ["INSERT reach"],
      vouched: [C],
    });
    // reach null: not reachable; absent links: no edges. Edges never outlive their version.
    expect(await commitWrites(s, member(EDITOR), { ...(await next(s)), reach: null })).toEqual({
      ok: true,
      writes: ["DELETE C", "DELETE B", "DELETE reach"],
      vouched: [],
    });
    expect(await edgeRows(s)).toEqual({ edges: [] });
    const m = await s.stub.getMeta(member(AUTHOR));
    expect(m.ok && m.meta.reach).toBe(null);
    expect(await commitWrites(s, member(EDITOR), { ...(await next(s)), links: [], reach: null })).toEqual({
      ok: true,
      writes: [],
      vouched: [],
    });
    // An edge that was dropped and comes back is new again: the member who adds it vouches for it.
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: [B] })).toMatchObject({
      ok: true,
      vouched: [B],
    });
    expect(await edgeRows(s)).toEqual({ edges: [[B, AUTHOR]] });
    // A refused commit writes nothing.
    expect(
      await commitWrites(s, member(AUTHOR), { ...(await next(s)), baseVersion: 1, links: [B], reach: "view" }),
    ).toMatchObject({
      ok: false,
      writes: [],
    });
  });

  it("refuses bad edges and a bad reach as invalid, on create and on commit", async () => {
    const s = await seed();
    const bad: Record<string, unknown>[] = [
      { links: [s.id] },
      { links: [B, B] },
      { links: ["R7M2K9Q4X1BA"] },
      { links: [B, 12] },
      { links: "r7m2k9q4x1ba" },
      { links: Array.from({ length: 101 }, (_, i) => `t${String(i).padStart(11, "0")}`) },
      { reach: "owner" },
      { reach: "" },
      { reach: 1 },
    ];
    for (const extra of bad) {
      expect(
        await s.stub.commitVersion(member(AUTHOR), { ...(await next(s)), ...extra } as never),
        JSON.stringify(extra),
      ).toEqual({
        ok: false,
        error: "invalid",
      });
      const id = newArtifactId();
      const self = extra["links"] !== undefined && (extra["links"] as unknown[])[0] === s.id ? { links: [id] } : extra;
      const created = await artifactStub(env.ARTIFACT, id).create({
        id,
        title: "T",
        author: AUTHOR,
        rev: newRevision(1),
        manifest: manifest(),
        ...self,
      } as never);
      expect(created, JSON.stringify(self)).toEqual({ ok: false, error: "invalid" });
    }
    // At most 100 distinct ids pass.
    const hundred = Array.from({ length: 100 }, (_, i) => `t${String(i).padStart(11, "0")}`);
    expect((await s.stub.commitVersion(member(AUTHOR), { ...(await next(s)), links: hundred } as never)).ok).toBe(true);
  });

  it("an edge added when the old list was full gets no voucher: the old version may have held it past the limit", async () => {
    const s = await seed();
    const editor = await addEditor(s);
    const junk = Array.from({ length: 100 }, (_, i) => `j${String(i).padStart(11, "0")}` as ArtifactId);
    // The editor's version holds 100 ids and then B: the scan keeps the first 100 only.
    expect(await commitWrites(s, ownerClaims(editor), { ...(await next(s)), links: junk })).toMatchObject({
      ok: true,
      vouched: junk,
    });
    // The author drops one of them: B moves into the list, but nobody vouches for it.
    const shifted = [...junk.slice(1), B];
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: shifted })).toMatchObject({
      ok: true,
      vouched: [],
    });
    const stored = (await edgeRows(s)).edges;
    expect(stored.at(-1)).toEqual([B, null]);
    expect(stored.slice(0, 99).every(([, by]) => by === EDITOR)).toBe(true);
    expect(await s.stub.vouch(ownerClaims(s.author) as never, B)).toEqual({ ok: false, error: "not_found" });
    // A version under the limit, then B again: now it is new for certain, and the author vouches for it.
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: junk.slice(1) })).toMatchObject({
      ok: true,
      vouched: [],
    });
    expect(await commitWrites(s, member(AUTHOR), { ...(await next(s)), links: shifted })).toMatchObject({
      ok: true,
      vouched: [B],
    });
    expect(await s.stub.vouch(ownerClaims(s.author) as never, B)).toMatchObject({
      ok: true,
      vouch: { publisher: AUTHOR },
    });
  });

  it("rows edited behind the DO's back: none is no edge and no reach; an edge without a voucher is listed, unvouched", async () => {
    const s = await seed();
    await runInDurableObject(s.raw, (_i, st) => {
      st.storage.sql.exec("INSERT INTO edges (id, n, voucher) VALUES (?, 0, ?)", B, AUTHOR);
      st.storage.sql.exec("INSERT INTO edges (id, reach) VALUES ('*', 'data')");
    });
    // The next call wakes a new instance on the rows.
    await evictDurableObject(s.raw);
    const m = await s.stub.getMeta(member(AUTHOR));
    expect(m.ok && m.meta.reach).toBe("data");
    expect(await s.stub.vouch(ownerClaims(s.author) as never, B)).toMatchObject({ ok: true });
    await runInDurableObject(s.raw, (_i, st) => {
      st.storage.sql.exec("DELETE FROM edges");
    });
    await evictDurableObject(s.raw);
    const n = await s.stub.getMeta(member(AUTHOR));
    expect(n.ok && n.meta.reach).toBe(null);
    const v = await s.stub.agentView(member(AUTHOR), { head: true });
    expect(v.ok && v.body).not.toHaveProperty("links");
    // The reach row is never an edge, and an edge row without a voucher is listed but nobody vouches for it.
    await runInDurableObject(s.raw, (_i, st) => {
      st.storage.sql.exec("INSERT INTO edges (id, n, voucher) VALUES (?, 0, NULL)", B);
      st.storage.sql.exec("INSERT INTO edges (id, reach) VALUES ('*', 'view')");
    });
    await evictDurableObject(s.raw);
    const x = await s.stub.agentView(member(AUTHOR), { head: true });
    expect(x.ok && x.body.links).toEqual([B]);
    expect(await s.stub.vouch(ownerClaims(s.author) as never, B)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.vouch(ownerClaims(s.author) as never, "*" as ArtifactId)).toEqual({
      ok: false,
      error: "not_found",
    });
  });
});

describe("MetaRepo's cache", () => {
  /** The `SELECT … FROM meta` and `SELECT … FROM edges` statements that `fn` ran inside the DO. */
  async function metaReads(s: Seeded, fn: (i: ArtifactDO) => Promise<unknown>): Promise<number> {
    return runInDurableObject(s.raw, async (i: ArtifactDO, st) => {
      const spy = vi.spyOn(st.storage.sql, "exec");
      try {
        await fn(i);
        return spy.mock.calls.filter(([q]) => /^SELECT .* FROM (meta|edges)\b/.test(q)).length;
      } finally {
        spy.mockRestore();
      }
    });
  }

  it("reads the card and its edges once; a write through it is seen at once", async () => {
    const s = await seed("Cached");
    // A new instance: one read of the card and one of the edges, for any number of calls.
    await evictDurableObject(s.raw);
    const calls = async (i: ArtifactDO) => {
      for (let n = 0; n < 3; n++)
        await Promise.all([i.getMeta(member(AUTHOR)), i.agentView(member(AUTHOR), { head: true })]);
    };
    expect(await metaReads(s, calls)).toBe(2);
    expect(await metaReads(s, calls)).toBe(0);
    const m = await s.stub.getMeta(member(AUTHOR));
    if (!m.ok) throw new Error(m.error);
    const c = await s.stub.commitVersion(member(AUTHOR), {
      baseVersion: 1,
      rev: newRevision(2),
      manifest: manifest(),
      title: "Renamed",
    });
    expect(c.ok).toBe(true);
    const after = await s.stub.getMeta(member(AUTHOR));
    expect(after.ok && [after.meta.title, after.meta.version]).toEqual(["Renamed", 2]);
    expect((await s.stub.trash(member(AUTHOR))).ok).toBe(true);
    const trashed = await s.stub.getMeta(member(AUTHOR));
    expect(trashed.ok && trashed.meta.trashedAt).toEqual(expect.any(Number));
  });

  it("a rolled-back transaction leaves no cached value of its own", async () => {
    const s = await seed("Before");
    await runInDurableObject(s.raw, (i: ArtifactDO) => {
      const card = i["card"];
      expect(() =>
        card.transaction(() => {
          card.meta.set({ title: "Inside" });
          expect(card.meta.card()?.title).toBe("Inside");
          throw new Error("rolled back");
        }),
      ).toThrow("rolled back");
      expect(card.meta.card()?.title).toBe("Before");
    });
  });
});
