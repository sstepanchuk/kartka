// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/budget.ts: the daily page budget: rows,
// upload bytes and files, and its rows in `counters`. Fixtures: ./support.ts.
import {
  FILE_MAX_BYTES,
  OPS_PER_WRITE_MAX,
  ROWS_PER_DAY_MAX,
  UPLOAD_BYTES_PER_DAY_MAX,
  UPLOAD_FILES_PER_DAY_MAX,
} from "@kartka/proto/data";
import { newArtifactId, newFileId, newRevision } from "@kartka/proto/ids";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { VERSION_MAX_BYTES } from "../../../src/contracts/r2-keys.ts";
import { artifactStub } from "../../../src/contracts/stubs.ts";
import { type MemberRow } from "../../../src/contracts/artifact-rpc.ts";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { BUDGET_FLUSH_ROWS } from "../../../src/do/artifact/budget.ts";
import {
  AUTHOR,
  Client,
  connect,
  linkClaims,
  manifest,
  member,
  newLink,
  restoreClockAfterEach,
  seed,
  setOp,
  type Seeded,
} from "./support.ts";

restoreClockAfterEach();

const today = () => Math.floor(Date.now() / (24 * 60 * 60 * 1000));

/** A day counter's row in `counters` (do/schema.ts COUNTER; decision 126), or null when it was never written. */
function counterOf(s: Seeded, k: "page_rows" | "agent_uploads") {
  return runInDurableObject(
    s.raw,
    (_i, st) =>
      st.storage.sql
        .exec<{ day: number; n: number; bytes: number | null }>("SELECT day, n, bytes FROM counters WHERE k = ?", k)
        .toArray()[0] ?? null,
  );
}

describe("daily page budget: rows, upload bytes and files", () => {
  async function fill(s: Seeded, c: Client, rows: number, prefix: string): Promise<void> {
    // Spread over many one-second windows so the per-socket limits never trip.
    let t = Date.now();
    let rid = 1000;
    for (let done = 0; done < rows; ) {
      const n = Math.min(OPS_PER_WRITE_MAX, rows - done);
      ArtifactDO.clock = () => t;
      c.send({ t: "write", rid: rid++, ops: Array.from({ length: n }, (_, i) => setOp(`${prefix}/d${done + i}`, {})) });
      // Each one accepted: an `error` ack (rate_limited) would hide a count that came out too high.
      expect(await c.next()).toMatchObject({ t: "ack", results: expect.any(Array) });
      done += n;
      t += 1000;
    }
    void s;
  }

  /** A stored count for today, as if pages had written `n` rows already (a day's worth through a socket takes minutes). */
  function storePageRows(s: Seeded, n: number): Promise<void> {
    return runInDurableObject(s.raw, (_i, st) => {
      st.storage.sql.exec(
        "INSERT INTO counters (k, day, n, bytes) VALUES ('page_rows', ?, ?, NULL) ON CONFLICT (k) DO UPDATE SET day = excluded.day, n = excluded.n",
        today(),
        n,
      );
    });
  }

  /** What a socket's close handler leaves: the stored count and the sockets the DO still holds. */
  function afterClose(s: Seeded): Promise<{ stored: unknown; sockets: number }> {
    return runInDurableObject(s.raw, (_i, st) => ({
      stored: st.storage.sql.exec("SELECT day, n, bytes FROM counters WHERE k = 'page_rows'").toArray()[0] ?? null,
      sockets: st.getWebSockets().length,
    }));
  }

  it("refuses page writes past ROWS_PER_DAY_MAX with rate_limited; the count survives eviction and reconnects", async () => {
    expect(ROWS_PER_DAY_MAX).toBe(1_000_000);
    const s = await seed();
    const link = await newLink(s, "data");
    // Before the first page write, which loads the count.
    await storePageRows(s, ROWS_PER_DAY_MAX - 90);
    const c = await connect(s, linkClaims(link));
    await c.hello();
    await fill(s, c, 30, "a");
    // Unflushed rows live in the attachment: an eviction keeps them.
    await evictDurableObject(s.raw);
    await fill(s, c, 30, "b");
    c.close();
    // The DO's close handler runs at once: the socket is gone and its share is stored. After an eviction the close
    // completes on this side only at the runtime's close timeout (about 10 s), so the test waits for that state.
    await expect
      .poll(() => afterClose(s), { timeout: 15_000, interval: 10 })
      .toMatchObject({ stored: { n: ROWS_PER_DAY_MAX - 30 }, sockets: 0 });
    // The closing socket persisted its share; a fresh instance and a new socket start from the same count.
    await evictDurableObject(s.raw).catch(() => {}); // fine if it already hibernated with no sockets left
    const d = await connect(s, linkClaims(link));
    await d.hello();
    await fill(s, d, 30, "c");
    d.send({ t: "write", rid: 1, ops: [setOp("z/over", {})] });
    expect(await d.next()).toEqual({ t: "ack", rid: 1, error: "rate_limited" });
    // MCP writes by the owner's agent are not limited by it.
    expect((await s.stub.dataWrite(member(AUTHOR), [setOp("z/agent", {})])).ok).toBe(true);
    expect((await d.next()).t).toBe("changes");
    // A new UTC day starts again.
    ArtifactDO.clock = () => Date.now() + 24 * 60 * 60 * 1000;
    d.send({ t: "write", rid: 2, ops: [setOp("z/tomorrow", {})] });
    expect(await d.next()).toMatchObject({ t: "ack", rid: 2, results: [{ path: "z/tomorrow" }] });
    d.close();
  }, 30_000);

  it("writes the count to its counters row once per BUDGET_FLUSH_ROWS page rows (0.1% of the ceiling), not once per write", async () => {
    expect(BUDGET_FLUSH_ROWS).toBe(ROWS_PER_DAY_MAX / 1000);
    const s = await seed();
    const c = await connect(s, linkClaims(await newLink(s, "data")));
    await c.hello();
    await fill(s, c, BUDGET_FLUSH_ROWS - 1, "a");
    expect(await counterOf(s, "page_rows")).toBeNull();
    await fill(s, c, 1, "b");
    expect(await counterOf(s, "page_rows")).toEqual({ day: today(), n: BUDGET_FLUSH_ROWS, bytes: null });
    c.close();
  }, 60_000);

  const MiB = 1024 * 1024;
  const file = (size: number) => ({ id: newFileId(), name: "f", type: "application/octet-stream", size });

  it("refuses uploads past UPLOAD_BYTES_PER_DAY_MAX before writing a row; the count is read back from the files rows", async () => {
    expect(UPLOAD_BYTES_PER_DAY_MAX).toBe(1024 * MiB);
    const s = await seed();
    const link = linkClaims(await newLink(s, "data"));
    for (let i = 0; i < 40; i++) expect((await s.stub.recordFile(link, file(FILE_MAX_BYTES))).ok).toBe(true);
    // An eviction forgets nothing and nothing was flushed: the next load sums today's files rows.
    await evictDurableObject(s.raw);
    const counters = await runInDurableObject(s.raw, (_i, st) =>
      st.storage.sql.exec("SELECT k FROM counters").toArray(),
    );
    expect(counters).toEqual([]);
    expect(await s.stub.recordFile(link, file(24 * MiB + 1))).toEqual({ ok: false, error: "rate_limited" });
    const last = file(24 * MiB);
    expect((await s.stub.recordFile(link, last)).ok).toBe(true); // exactly the ceiling
    const refused = file(1);
    expect(await s.stub.recordFile(link, refused)).toEqual({ ok: false, error: "rate_limited" });
    expect(await s.stub.getFile(member(AUTHOR), refused.id)).toEqual({ ok: false, error: "not_found" });
    // canUpload sees the same ceiling: one more byte today is refused before any body is read.
    expect(await s.stub.canUpload(link, 1)).toEqual({ ok: false, error: "rate_limited" });
    // An upload whose R2 put failed gives its bytes back.
    expect((await s.stub.forgetFile(link, last.id)).ok).toBe(true);
    expect((await s.stub.recordFile(link, file(1))).ok).toBe(true);
    // A new UTC day starts again.
    ArtifactDO.clock = () => Date.now() + 24 * 60 * 60 * 1000;
    expect(await s.stub.canUpload(link, FILE_MAX_BYTES)).toEqual({ ok: true });
    expect((await s.stub.recordFile(link, file(FILE_MAX_BYTES))).ok).toBe(true);
  });

  it("refuses uploads past UPLOAD_FILES_PER_DAY_MAX files, however small; forgetFile gives the slot back", async () => {
    expect(UPLOAD_FILES_PER_DAY_MAX).toBe(10_000);
    const s = await seed();
    const link = linkClaims(await newLink(s, "data"));
    // The DO counts today's files rows: seed all but one directly, then evict so the next upload loads them.
    await runInDurableObject(s.raw, (_i, st) => {
      for (let i = 0; i < UPLOAD_FILES_PER_DAY_MAX - 1; i++) {
        st.storage.sql.exec(
          "INSERT INTO files (id, name, type, size, by, at) VALUES (?, 'f', 'application/octet-stream', 1, 'seed', ?)",
          newFileId(),
          Date.now(),
        );
      }
    });
    await evictDurableObject(s.raw);
    const last = file(1);
    expect((await s.stub.recordFile(link, last)).ok).toBe(true); // exactly the ceiling
    const refused = file(1);
    expect(await s.stub.recordFile(link, refused)).toEqual({ ok: false, error: "rate_limited" });
    expect(await s.stub.getFile(member(AUTHOR), refused.id)).toEqual({ ok: false, error: "not_found" });
    // An upload whose R2 put failed gives its slot back, and only that one.
    expect((await s.stub.forgetFile(link, last.id)).ok).toBe(true);
    expect((await s.stub.recordFile(link, file(1))).ok).toBe(true);
    expect(await s.stub.recordFile(link, file(1))).toEqual({ ok: false, error: "rate_limited" });
    // A new UTC day starts again.
    ArtifactDO.clock = () => Date.now() + 24 * 60 * 60 * 1000;
    expect((await s.stub.recordFile(link, file(1))).ok).toBe(true);
  });

  /** Commits the next version with `uploaded`, as publish/pipeline.ts does after copying agent uploads (9.3 step 5). */
  async function commitUploaded(s: Seeded, uploaded: unknown) {
    const before = await s.stub.getMeta(member(AUTHOR));
    if (!before.ok) throw new Error(before.error);
    const v = before.meta.version;
    return s.stub.commitVersion(member(AUTHOR), {
      baseVersion: v,
      rev: newRevision(v + 1),
      manifest: manifest(),
      uploaded,
    } as never);
  }

  /** Today's agent uploads as the `agent_uploads` counter holds them (`d` its day, `n` files, `b` bytes), or null. */
  const agentUploads = async (s: Seeded) => {
    const r = await counterOf(s, "agent_uploads");
    return r === null ? null : { d: r.day, n: r.n, b: r.bytes };
  };

  it("agent uploads in a commit count toward the day's bytes together with people's uploads (agent_uploads)", async () => {
    const s = await seed();
    const link = linkClaims(await newLink(s, "data"));
    for (let i = 0; i < 39; i++) expect((await s.stub.recordFile(link, file(FILE_MAX_BYTES))).ok).toBe(true);
    // 975 MiB from people, 25 MiB from the agent: 1000 MiB.
    expect((await commitUploaded(s, { files: 1, bytes: FILE_MAX_BYTES })).ok).toBe(true);
    expect(await agentUploads(s)).toEqual({ d: today(), n: 1, b: FILE_MAX_BYTES });
    // 24 MiB + 1 more would pass 1 GiB: refused, nothing changes.
    expect(await commitUploaded(s, { files: 1, bytes: 24 * MiB + 1 })).toEqual({ ok: false, error: "rate_limited" });
    const meta = await s.stub.getMeta(member(AUTHOR));
    expect(meta.ok && meta.meta.version).toBe(2);
    expect(await agentUploads(s)).toEqual({ d: today(), n: 1, b: FILE_MAX_BYTES });
    // People see the agent's bytes too: 24 MiB fits exactly, one more byte does not.
    expect((await s.stub.recordFile(link, file(24 * MiB))).ok).toBe(true);
    expect(await s.stub.recordFile(link, file(1))).toEqual({ ok: false, error: "rate_limited" });
    // A fresh instance reads the same count back from the files rows plus agent_uploads.
    await evictDurableObject(s.raw);
    expect(await s.stub.recordFile(link, file(1))).toEqual({ ok: false, error: "rate_limited" });
    expect(await commitUploaded(s, { files: 1, bytes: 1 })).toEqual({ ok: false, error: "rate_limited" });
    // A commit without uploads is not limited, and writes no agent_uploads.
    expect((await commitUploaded(s, undefined)).ok).toBe(true);
    expect((await commitUploaded(s, { files: 0, bytes: 0 })).ok).toBe(true);
    // A new UTC day starts again, and its row replaces the old day's.
    ArtifactDO.clock = () => Date.now() + 24 * 60 * 60 * 1000;
    expect((await commitUploaded(s, { files: 2, bytes: 10 })).ok).toBe(true);
    expect(await agentUploads(s)).toEqual({ d: today() + 1, n: 2, b: 10 });
  });

  it("agent uploads count toward the day's files; agent_uploads of another day is ignored", async () => {
    const s = await seed();
    await runInDurableObject(s.raw, (_i, st) => {
      for (let i = 0; i < UPLOAD_FILES_PER_DAY_MAX - 3; i++) {
        st.storage.sql.exec(
          "INSERT INTO files (id, name, type, size, by, at) VALUES (?, 'f', 'application/octet-stream', 1, 'seed', ?)",
          newFileId(),
          Date.now(),
        );
      }
      // Yesterday's agent uploads would fill the day; they do not count today.
      st.storage.sql.exec(
        "INSERT INTO counters (k, day, n, bytes) VALUES ('agent_uploads', ?, 5000, ?)",
        today() - 1,
        1024 * MiB,
      );
    });
    await evictDurableObject(s.raw);
    expect(await commitUploaded(s, { files: 4, bytes: 4 })).toEqual({ ok: false, error: "rate_limited" });
    expect((await commitUploaded(s, { files: 2, bytes: 2 })).ok).toBe(true);
    expect(await agentUploads(s)).toEqual({ d: today(), n: 2, b: 2 });
    expect((await commitUploaded(s, { files: 1, bytes: 1 })).ok).toBe(true);
    expect(await commitUploaded(s, { files: 1, bytes: 1 })).toEqual({ ok: false, error: "rate_limited" });
    expect(await s.stub.recordFile(linkClaims(await newLink(s, "data")), file(1))).toEqual({
      ok: false,
      error: "rate_limited",
    });
  });

  it("create counts uploaded files too; a malformed uploaded count is invalid", async () => {
    const id = newArtifactId();
    const stub = artifactStub(env.ARTIFACT, id);
    const base = { id, title: "Up", author: AUTHOR, rev: newRevision(1), manifest: manifest() };
    for (const bad of [
      { files: -1, bytes: 0 },
      { files: 1 },
      { files: 1.5, bytes: 1 },
      { files: 101, bytes: 1 },
      { files: 1, bytes: VERSION_MAX_BYTES + 1 },
      7,
    ]) {
      expect(await stub.create({ ...base, uploaded: bad } as never), JSON.stringify(bad)).toEqual({
        ok: false,
        error: "invalid",
      });
    }
    expect((await stub.create({ ...base, uploaded: { files: 3, bytes: 3 * MiB } })).ok).toBe(true);
    const raw = env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
    const s: Seeded = { id, stub, raw, author: (await stub.getMemberByEmail(AUTHOR)) as MemberRow };
    expect(await agentUploads(s)).toEqual({ d: today(), n: 3, b: 3 * MiB });
    expect(await commitUploaded(s, { files: 1, bytes: "1" })).toEqual({ ok: false, error: "invalid" });
  });

  it("an upload is one row of ROWS_PER_DAY_MAX, so tiny files cannot dodge the ceiling", async () => {
    const s = await seed();
    const link = await newLink(s, "data");
    await storePageRows(s, ROWS_PER_DAY_MAX - 2);
    const c = await connect(s, linkClaims(link));
    await c.hello();
    expect((await s.stub.recordFile(linkClaims(link), file(1))).ok).toBe(true);
    c.send({ t: "write", rid: 1, ops: [setOp("a/1", {})] });
    expect(await c.next()).toMatchObject({ t: "ack", rid: 1, results: [{ path: "a/1" }] });
    expect(await s.stub.recordFile(linkClaims(link), file(1))).toEqual({ ok: false, error: "rate_limited" });
    c.send({ t: "write", rid: 2, ops: [setOp("a/2", {})] });
    expect(await c.next()).toEqual({ t: "ack", rid: 2, error: "rate_limited" });
    c.close();
  });
});
