// ArtifactDO tests (ARCHITECTURE 3.1, 5.2) for src/do/artifact/data.ts: dataWrite, dataGet, dataQuery,
// dataJson, their pages, and the replay of a write by its id (MCP writeId, socket wid). Fixtures: ./support.ts.
import { OPS_PER_WRITE_MAX, type WriteOp } from "@kartka/proto/data";
import { describe, expect, it } from "vitest";
import {
  READ_PAGE_MAX_BYTES,
  READ_PAGE_MIN_BYTES,
  type Caller,
  type DataJson,
  type DataJsonOptions,
  type ReadCursor,
} from "../../../src/contracts/artifact-rpc.ts";
import { nowSec } from "../../../src/lib/time.ts";
import {
  AUTHOR,
  EDITOR,
  addEditor,
  connect,
  linkClaims,
  member,
  newLink,
  ownerClaims,
  seed,
  setOp,
} from "./support.ts";

describe("data (MCP)", () => {
  it("dataWrite needs data level, ifVersion on live docs, valid ops and writeIds; replays do not broadcast", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    const view = await newLink(s, "view");
    const data = await newLink(s, "data", "Carol");
    const watcher = await connect(s, linkClaims(view));
    await watcher.hello();

    const w1 = await s.stub.dataWrite(linkClaims(data), [setOp("tasks/t1", { title: "Bread" })]);
    expect(w1).toMatchObject({ ok: true, replayed: false, results: [{ path: "tasks/t1", v: 1 }] });
    const ch = await watcher.next();
    expect(ch).toMatchObject({ t: "changes", docs: [{ path: "tasks/t1", data: { title: "Bread" }, v: 1 }] });

    // MCP rule: a live document needs ifVersion.
    expect(await s.stub.dataWrite(caller, [setOp("tasks/t1", { title: "Milk" })])).toMatchObject({
      ok: false,
      error: "conflict",
      index: 0,
      path: "tasks/t1",
      current: { v: 1 },
    });
    const w2 = await s.stub.dataWrite(caller, [setOp("tasks/t1", { title: "Milk" }, 1)], { writeId: "run-0001.1" });
    expect(w2).toMatchObject({ ok: true, replayed: false });
    expect(await watcher.next()).toMatchObject({ t: "changes", docs: [{ data: { title: "Milk" }, v: 2 }] });
    const replay = await s.stub.dataWrite(caller, [setOp("tasks/t1", { title: "Milk" }, 1)], { writeId: "run-0001.1" });
    expect(replay).toMatchObject({ ok: true, replayed: true, changed: [], results: [{ path: "tasks/t1", v: 2 }] });
    expect(await watcher.idle()).toEqual([]);

    expect(await s.stub.dataWrite(linkClaims(view), [setOp("x/y", {})])).toEqual({ ok: false, error: "forbidden" });
    expect(await s.stub.dataWrite(caller, [])).toEqual({ ok: false, error: "invalid" });
    expect(await s.stub.dataWrite(caller, [{ op: "set", path: "bad", data: {} }] as never)).toEqual({
      ok: false,
      error: "invalid",
    });
    const many = Array.from({ length: OPS_PER_WRITE_MAX + 1 }, (_, i) => setOp(`c/d${i}`, {}));
    expect(await s.stub.dataWrite(caller, many)).toEqual({ ok: false, error: "too_large" });
    // The wid grammar with a client of 8+ characters: no `.n`, a leading zero, a short client, over 64, not a string.
    for (const writeId of ["run-0001", "run-0001.01", "short.1", `${"a".repeat(63)}.1`, "bad key.1", 42]) {
      expect(await s.stub.dataWrite(caller, [setOp("c/d", {})], { writeId } as never), String(writeId)).toEqual({
        ok: false,
        error: "invalid",
      });
    }
    watcher.close();
  });

  it("dataGet hides tombstones; dataQuery validates and supports since", async () => {
    const s = await seed();
    const caller = member(AUTHOR);
    await s.stub.dataWrite(caller, [setOp("n/a", { k: 1 }), setOp("n/b", { k: 2 })]);
    const g = await s.stub.dataGet(caller, "n/a");
    expect(g).toMatchObject({ ok: true, doc: { path: "n/a", id: "a", data: { k: 1 }, v: 1 } });
    const seq = g.ok ? g.seq : -1;
    await s.stub.dataWrite(caller, [{ op: "delete", path: "n/a", ifVersion: 1 }]);
    expect(await s.stub.dataGet(caller, "n/a")).toMatchObject({ ok: true, doc: null });
    expect(await s.stub.dataGet(caller, "n")).toEqual({ ok: false, error: "invalid" });

    const all = await s.stub.dataQuery(caller, { collection: "n" });
    expect(all.ok && all.docs.map((d) => d.path)).toEqual(["n/b"]);
    const since = await s.stub.dataQuery(caller, { collection: "n" }, { since: seq });
    expect(since.ok && since.docs.map((d) => [d.path, "deleted" in d && d.deleted])).toEqual([["n/a", true]]);
    expect(await s.stub.dataQuery(caller, { collection: "n/b" })).toEqual({ ok: false, error: "invalid" });
    expect(await s.stub.dataQuery(caller, { collection: "n" }, { since: -1 })).toEqual({ ok: false, error: "invalid" });
  });

  it("dataJson: all live docs, one collection, changes since, reset; link and owner claims only", async () => {
    const s = await seed("Board");
    const caller = member(AUTHOR);
    const view = await newLink(s, "view");
    await s.stub.dataWrite(caller, [setOp("a/1", { x: 1 }), setOp("b/1", { y: 1 })]);
    const full = await s.stub.dataJson(linkClaims(view) as never);
    expect(full.ok).toBe(true);
    if (!full.ok) return;
    expect(full.body).toMatchObject({ id: s.id, title: "Board", version: 1, level: "view" });
    expect(full.body.docs.map((d) => d.path)).toEqual(["a/1", "b/1"]);
    expect(full.body.reset).toBeUndefined();

    const one = await s.stub.dataJson(linkClaims(view) as never, { collection: "b" });
    expect(one.ok && one.body.docs.map((d) => d.path)).toEqual(["b/1"]);
    await s.stub.dataWrite(caller, [{ op: "delete", path: "a/1", ifVersion: 1 }]);
    const since = await s.stub.dataJson(ownerClaims(s.author) as never, { since: full.body.seq, country: "DE" });
    expect(since.ok && since.body.docs.map((d) => [d.path, d.deleted ?? false])).toEqual([["a/1", true]]);
    expect(since.ok && since.body.level).toBe("owner");
    // A since from another history resets to the full live set.
    const reset = await s.stub.dataJson(linkClaims(view) as never, { since: 10_000 });
    expect(reset.ok && reset.body.reset).toBe(true);
    expect(reset.ok && reset.body.docs.map((d) => d.path)).toEqual(["b/1"]);

    expect(await s.stub.dataJson(linkClaims(view) as never, { collection: "a/1" })).toEqual({
      ok: false,
      error: "invalid",
    });
    // A view session never opens data.json (4.7), even a valid one for a live link; any other caller is invalid.
    expect(
      await s.stub.dataJson({ kind: "view", subject: "link", linkId: view.id, exp: nowSec() + 60 } as never),
    ).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await s.stub.dataJson({ kind: "view", k: "l", id: view.id, exp: nowSec() + 60 } as never)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await s.stub.dataJson(caller as never)).toEqual({ ok: false, error: "invalid" });
    await s.stub.revokeLink(caller, view.id);
    // A person's link learns no reason (decision 119); an owner token keeps it.
    expect(await s.stub.dataJson(linkClaims(view) as never)).toEqual({ ok: false, error: "not_found" });
    expect(await s.stub.dataJson(ownerClaims(s.author, nowSec() - 5) as never)).toEqual({
      ok: false,
      error: "expired",
    });
  });
});

describe("paged reads", () => {
  it("dataQuery: pages stay under maxBytes and continue with a cursor; bad cursors and since + orderBy are invalid", async () => {
    const s = await seed();
    const big = "x".repeat(250_000);
    for (let i = 0; i < 12; i++)
      await s.stub.dataWrite(member(AUTHOR), [setOp(`big/d${String(i).padStart(2, "0")}`, { big })]);
    const read = async (opts: { since?: number; maxBytes?: number }) => {
      const pages = [];
      let cursor: ReadCursor | undefined;
      do {
        const p = await s.stub.dataQuery(
          member(AUTHOR),
          { collection: "big" },
          { ...opts, ...(cursor !== undefined ? { cursor } : {}) },
        );
        if (!p.ok) throw new Error(p.error);
        const max = Math.max(opts.maxBytes ?? READ_PAGE_MAX_BYTES, READ_PAGE_MIN_BYTES);
        expect(JSON.stringify(p.docs).length).toBeLessThanOrEqual(max);
        pages.push(p);
        cursor = p.next;
      } while (cursor !== undefined);
      return pages;
    };
    const full = await read({});
    expect(full.length).toBeGreaterThan(1);
    const ids = Array.from({ length: 12 }, (_, i) => `big/d${String(i).padStart(2, "0")}`);
    expect(full.flatMap((p) => p.docs.map((d) => d.path))).toEqual(ids);
    // The change feed pages the same way; a small page turns every document into a stub.
    const feed = await read({ since: 0, maxBytes: 8192 });
    expect(feed.flatMap((p) => p.docs.map((d) => d.path))).toEqual(ids);
    expect(feed.flatMap((p) => p.docs).every((d) => "truncated" in d && d.size > 250_000)).toBe(true);
    // maxBytes is clamped to READ_PAGE_MIN_BYTES.
    expect((await read({ maxBytes: 1 })).length).toBeGreaterThan(0);

    const bad: [unknown, Record<string, unknown>][] = [
      [{ by: "path", path: "other/d01" }, { collection: "big" }],
      [
        { by: "path", path: "big/d01" },
        { collection: "big", orderBy: { field: "big", dir: "asc" } },
      ],
      [{ by: "seq", seq: 0, path: "big/d01" }, { collection: "big" }],
      [
        { by: "order", missing: false, rank: 9, value: 1, cut: false, path: "big/d01", seq: 1 },
        { collection: "big", orderBy: { field: "big", dir: "asc" } },
      ],
      [{ by: "path", path: "big/d01", extra: 1 }, { collection: "big" }],
    ];
    for (const [cursor, query] of bad) {
      expect(await s.stub.dataQuery(member(AUTHOR), query as never, { cursor: cursor as ReadCursor })).toEqual({
        ok: false,
        error: "invalid",
      });
    }
    expect(
      await s.stub.dataQuery(
        member(AUTHOR),
        { collection: "big", orderBy: { field: "big", dir: "asc" } },
        { since: 0 },
      ),
    ).toEqual({
      ok: false,
      error: "invalid",
    });
  });

  it("dataJson pages a full read and a feed with after, cut by bytes anywhere, inside one write too", async () => {
    const s = await seed();
    const big = "x".repeat(250_000);
    const p = Array.from({ length: 10 }, (_, i) => `p/d${i}`);
    const q = Array.from({ length: 10 }, (_, i) => `q/e${i}`);
    for (const path of p) await s.stub.dataWrite(member(AUTHOR), [setOp(path, { big })]); // seq 1..10
    // One write of 2.5 MB: more than one body holds.
    await s.stub.dataWrite(
      member(AUTHOR),
      q.map((path) => setOp(path, { big })),
    ); // seq 11
    const view = linkClaims(await newLink(s, "view")) as never;
    const walk = async (opts: DataJsonOptions): Promise<DataJson[]> => {
      const bodies: DataJson[] = [];
      let next = opts;
      for (;;) {
        const r = await s.stub.dataJson(view, next);
        if (!r.ok) throw new Error(r.error);
        expect(r.body.docs.reduce((n, d) => n + JSON.stringify(d).length + 1, 0)).toBeLessThanOrEqual(
          READ_PAGE_MAX_BYTES,
        );
        bodies.push(r.body);
        if (r.body.more !== true) return bodies;
        // The documented continuation: `after`, and in a feed (not a reset, which is a full read) this body's seq.
        const feed = next.since !== undefined && r.body.reset !== true;
        next = {
          ...(opts.collection !== undefined ? { collection: opts.collection } : {}),
          after: r.body.after,
          ...(feed ? { since: r.body.seq } : {}),
        };
      }
    };
    const paths = (bodies: DataJson[]) => bodies.flatMap((b) => b.docs.map((d) => d.path));
    const full = await walk({});
    expect(full.length).toBeGreaterThan(2);
    expect(paths(full)).toEqual([...p, ...q]);
    expect(full.every((b) => b.seq === 11 && b.reset === undefined)).toBe(true);
    const one = await walk({ collection: "q" });
    expect(paths(one)).toEqual(q);
    const feed = await walk({ since: 9 });
    expect(paths(feed)).toEqual(["p/d9", ...q]);
    // The first body ends inside write 11: its seq names that write, the last body has the current seq.
    expect(feed[0]).toMatchObject({ seq: 11, more: true });
    expect(feed.at(-1)).toMatchObject({ seq: 11 });
    expect(feed.at(-1)?.more).toBeUndefined();
    // A since the store cannot serve resets to a full read, which goes on by path like any other.
    const reset = await walk({ since: 99 });
    expect(reset[0]).toMatchObject({ reset: true, more: true });
    expect(paths(reset)).toEqual([...p, ...q]);
    // A since unusable for the cursor's write, or a cursor outside the collection, is refused.
    expect(await s.stub.dataJson(view, { since: 0, after: "p/d1" })).toEqual({ ok: false, error: "invalid" });
    expect(await s.stub.dataJson(view, { collection: "p", after: "q/e1" })).toEqual({ ok: false, error: "invalid" });
  });
});

describe("write replay after a lost ack (wid)", () => {
  it("a replayed write does not resurrect a document another client deleted, nor undo its update", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "A");
    const a1 = await connect(s, linkClaims(link));
    const b = await connect(s, linkClaims(await newLink(s, "data", "B")));
    await Promise.all([a1.hello(), b.hello()]);
    a1.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("t/x", { v: "A" })] });
    a1.send({ t: "write", rid: 2, wid: "tabA.2", ops: [setOp("t/z", { title: "Bread" })] });
    await a1.next();
    await a1.next();
    a1.close(); // both acks "lost"
    await b.next();
    await b.next();
    b.send({ t: "write", rid: 1, wid: "tabB.1", ops: [{ op: "delete", path: "t/x" }] });
    b.send({ t: "write", rid: 2, wid: "tabB.2", ops: [{ op: "update", path: "t/z", data: { done: true } }] });
    expect((await b.next()).t).toBe("ack");
    expect((await b.next()).t).toBe("ack");

    const a2 = await connect(s, linkClaims(link));
    await a2.hello(0);
    a2.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("t/x", { v: "A" })] });
    expect(await a2.next()).toEqual({ t: "ack", rid: 1, results: [{ path: "t/x", v: 2, seq: 3 }], replayed: true });
    a2.send({ t: "write", rid: 2, wid: "tabA.2", ops: [setOp("t/z", { title: "Bread" })] });
    expect(await a2.next()).toMatchObject({ t: "ack", rid: 2, replayed: true });
    expect(
      (await s.stub.dataGet(member(AUTHOR), "t/x")).ok && (await s.stub.dataGet(member(AUTHOR), "t/x")),
    ).toMatchObject({ doc: null });
    const z = await s.stub.dataGet(member(AUTHOR), "t/z");
    expect(z.ok && z.doc?.data).toEqual({ title: "Bread", done: true });
    // A replay changes nothing, so nobody gets `changes`.
    expect(await b.idle()).toEqual([]);
    a2.close();
    b.close();
  });

  it("a replay is recognised after many writes to the same document by another tab", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "A");
    const a1 = await connect(s, linkClaims(link));
    const b = await connect(s, linkClaims(await newLink(s, "data", "B")));
    await Promise.all([a1.hello(), b.hello()]);
    a1.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("notes/n1", { title: "A", body: "A" })] });
    a1.send({ t: "write", rid: 2, wid: "tabA.2", ops: [{ op: "update", path: "notes/n1", data: { title: "A2" } }] });
    await a1.next();
    await a1.next();
    a1.close(); // both acks "lost"
    await b.next();
    await b.next();
    // Twelve edits by B: more than any fixed number of remembered write ids would cover.
    for (let i = 1; i <= 12; i++) {
      b.send({
        t: "write",
        rid: i,
        wid: `tabB.${i}`,
        ops: [{ op: "update", path: "notes/n1", data: { title: `B${i}`, body: `B${i}` } }],
      });
      expect(await b.next()).toMatchObject({ t: "ack", rid: i });
    }
    const a2 = await connect(s, linkClaims(link));
    await a2.hello(2);
    a2.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("notes/n1", { title: "A", body: "A" })] });
    a2.send({ t: "write", rid: 2, wid: "tabA.2", ops: [{ op: "update", path: "notes/n1", data: { title: "A2" } }] });
    expect(await a2.next()).toMatchObject({ t: "ack", rid: 1, replayed: true });
    expect(await a2.next()).toMatchObject({ t: "ack", rid: 2, replayed: true });
    const n1 = await s.stub.dataGet(member(AUTHOR), "notes/n1");
    expect(n1.ok && n1.doc?.data).toEqual({ title: "B12", body: "B12" });
    expect(await b.idle()).toEqual([]);
    a2.close();
    b.close();
  });

  it("an applied conditional write replays as success, not conflict; a bad wid is invalid", async () => {
    const s = await seed();
    const link = await newLink(s, "data");
    const a1 = await connect(s, linkClaims(link));
    await a1.hello();
    a1.send({ t: "write", rid: 7, wid: "t.7", ops: [setOp("t/y", { n: 1 }, 0)] });
    await a1.next();
    a1.close();
    const a2 = await connect(s, linkClaims(link));
    await a2.hello(0);
    a2.send({ t: "write", rid: 7, wid: "t.7", ops: [setOp("t/y", { n: 1 }, 0)] });
    expect(await a2.next()).toEqual({ t: "ack", rid: 7, results: [{ path: "t/y", v: 1, seq: 1 }], replayed: true });
    // Not `<client>.<n>` with a canonical safe integer n.
    for (const wid of ["has space", "t.07", "t:x.1", "t.x", ".1", "t.9007199254740992", `${"a".repeat(64)}.1`]) {
      a2.send({ t: "write", rid: 8, wid, ops: [setOp("t/q", {})] });
      expect(await a2.next()).toEqual({ t: "ack", rid: 8, error: "invalid" });
    }
    a2.close();
  });
});

// Behaviour only: the `docs.w` format belongs to store.test.ts.
describe("MCP write ids (writeId)", () => {
  it("a retry replays with the current versions: not a conflict, and a delete in between stays deleted", async () => {
    const s = await seed();
    const me = member(AUTHOR);
    const b = await connect(s, linkClaims(await newLink(s, "data", "B")));
    await b.hello();
    const create = [setOp("t/p", { n: 1 }, 0)];
    expect(await s.stub.dataWrite(me, create, { writeId: "run-0001.1" })).toMatchObject({ ok: true, replayed: false });
    expect(await b.next()).toMatchObject({ t: "changes" });
    b.send({ t: "write", rid: 1, wid: "tabB.1", ops: [{ op: "delete", path: "t/p" }] });
    expect(await b.next()).toMatchObject({ t: "ack", rid: 1 });
    expect(await s.stub.dataWrite(me, create, { writeId: "run-0001.1" })).toEqual({
      ok: true,
      results: [{ path: "t/p", v: 2, seq: 2 }],
      changed: [],
      seq: 2,
      replayed: true,
    });
    expect(await s.stub.dataGet(me, "t/p")).toMatchObject({ ok: true, doc: null });
    // A conditional update that was applied replays instead of conflicting on its old ifVersion.
    await s.stub.dataWrite(me, [setOp("t/q", { n: 1 }, 0)], { writeId: "run-0001.2" });
    const upd = [setOp("t/q", { n: 2 }, 1)];
    expect(await s.stub.dataWrite(me, upd, { writeId: "run-0001.3" })).toMatchObject({ ok: true, replayed: false });
    expect(await s.stub.dataWrite(me, upd, { writeId: "run-0001.3" })).toMatchObject({ ok: true, replayed: true });
    // Exact match: a lower n on a row this client wrote at a higher n is a new write (parallel calls land in any
    // order), checked like any other; a higher one too.
    expect(await s.stub.dataWrite(me, [setOp("t/q", { n: 9 }, 2)], { writeId: "run-0001.2" })).toMatchObject({
      ok: true,
      replayed: false,
    });
    expect(await s.stub.dataWrite(me, [setOp("t/q", { n: 3 }, 3)], { writeId: "run-0001.4" })).toMatchObject({
      ok: true,
      replayed: false,
    });
    expect(await s.stub.dataWrite(me, [setOp("t/q", { n: 9 }, 2)], { writeId: "run-0001.2" })).toMatchObject({
      ok: false,
      error: "conflict",
    });
    expect(await b.idle()).toMatchObject([{ t: "changes" }, { t: "changes" }, { t: "changes" }, { t: "changes" }]);
    b.close();
  });

  it("namespaced by caller: one client string never replays across socket and MCP, two members, or member and link", async () => {
    const s = await seed();
    await addEditor(s);
    const link = await newLink(s, "data", "Carol");
    const tab = await connect(s, linkClaims(link));
    await tab.hello();
    // Socket first, then MCP with the same string.
    tab.send({ t: "write", rid: 1, wid: "same-0001.5", ops: [setOp("t/a", { by: "tab" })] });
    expect(await tab.next()).toMatchObject({ t: "ack", rid: 1 });
    expect(
      await s.stub.dataWrite(member(AUTHOR), [setOp("t/a", { by: "mcp" }, 1)], { writeId: "same-0001.5" }),
    ).toMatchObject({
      ok: true,
      replayed: false,
    });
    expect(await tab.next()).toMatchObject({ t: "changes" });
    // MCP first, then the socket.
    await s.stub.dataWrite(member(AUTHOR), [setOp("t/b", { by: "mcp" }, 0)], { writeId: "same-0002.1" });
    expect(await tab.next()).toMatchObject({ t: "changes" });
    tab.send({ t: "write", rid: 2, wid: "same-0002.1", ops: [setOp("t/b", { by: "tab" })] });
    expect(await tab.next()).toEqual({ t: "ack", rid: 2, results: [{ path: "t/b", v: 2, seq: 4 }] });
    // Author and editor.
    await s.stub.dataWrite(member(AUTHOR), [setOp("t/c", { by: "author" }, 0)], { writeId: "same-0003.1" });
    expect(
      await s.stub.dataWrite(member(EDITOR), [setOp("t/c", { by: "editor" }, 1)], { writeId: "same-0003.1" }),
    ).toMatchObject({
      ok: true,
      replayed: false,
    });
    // A link caller and a member.
    await s.stub.dataWrite(linkClaims(link), [setOp("t/d", { by: "link" }, 0)], { writeId: "same-0004.1" });
    expect(
      await s.stub.dataWrite(member(AUTHOR), [setOp("t/d", { by: "author" }, 1)], { writeId: "same-0004.1" }),
    ).toMatchObject({
      ok: true,
      replayed: false,
    });
    // Each caller kept its own mark: every one of these resends is still a replay.
    const resends: [Caller, string, WriteOp, string][] = [
      [member(AUTHOR), "t/a", setOp("t/a", { by: "mcp" }, 1), "same-0001.5"],
      [member(AUTHOR), "t/c", setOp("t/c", { by: "author" }, 0), "same-0003.1"],
      [member(EDITOR), "t/c", setOp("t/c", { by: "editor" }, 1), "same-0003.1"],
      [linkClaims(link), "t/d", setOp("t/d", { by: "link" }, 0), "same-0004.1"],
      [member(AUTHOR), "t/d", setOp("t/d", { by: "author" }, 1), "same-0004.1"],
    ];
    for (const [caller, path, op, writeId] of resends) {
      expect(await s.stub.dataWrite(caller, [op], { writeId }), `${path} ${writeId}`).toMatchObject({
        ok: true,
        replayed: true,
      });
    }
    await tab.idle();
    tab.send({ t: "write", rid: 3, wid: "same-0001.5", ops: [setOp("t/a", { by: "tab" })] });
    expect(await tab.next()).toMatchObject({ t: "ack", rid: 3, replayed: true });
    tab.close();
  });

  it("an agent takes one mark slot: a tab's resend is still recognised after ten agent writes to the same document", async () => {
    const s = await seed();
    const link = await newLink(s, "data", "A");
    const a1 = await connect(s, linkClaims(link));
    await a1.hello();
    a1.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("notes/n1", { by: "A" })] });
    await a1.next();
    a1.close(); // ack "lost"
    for (let n = 1; n <= 10; n++) {
      const r = await s.stub.dataWrite(member(AUTHOR), [setOp("notes/n1", { by: `agent ${n}` }, n)], {
        writeId: `agent-01.${n}`,
      });
      expect(r).toMatchObject({ ok: true, replayed: false });
    }
    const a2 = await connect(s, linkClaims(link));
    await a2.hello(0);
    a2.send({ t: "write", rid: 1, wid: "tabA.1", ops: [setOp("notes/n1", { by: "A" })] });
    expect(await a2.next()).toMatchObject({ t: "ack", rid: 1, replayed: true });
    const n1 = await s.stub.dataGet(member(AUTHOR), "notes/n1");
    expect(n1.ok && n1.doc).toMatchObject({ v: 11, data: { by: "agent 10" } });
    a2.close();
  });
});
