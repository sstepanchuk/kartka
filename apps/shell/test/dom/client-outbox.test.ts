// The card's outbox through the Shell, with fake socket, frame and channel: optimistic writes, conflicts, replay
// after a drop, the write pacer, the guard behind a conditional write, and the join of a typing person's writes (5.4).
import { RPC_ERROR, type BridgeDoc, type DbSnapshotParams } from "@kartka/proto/bridge";
import { OPS_PER_SECOND_MAX, OPS_PER_WRITE_MAX, WRITE_COALESCE_MS, WRITES_PER_SECOND_MAX } from "@kartka/proto/data";
import { type WriteMessage } from "@kartka/proto/ws";
import { RATE_WINDOW_MS } from "@kartka/proto/pacing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKOFF_BASE_MS } from "../../src/client/conn.ts";
import { FakeMessageChannel, harness, tick, welcome, type FakeSocket, type Page } from "./shell-fakes.ts";

const NOW = Date.UTC(2026, 11, 20, 12);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function lastSnapshot(page: Page, sid: number): DbSnapshotParams | undefined {
  return page
    .notifications("db.snapshot")
    .filter((s) => s.sid === sid)
    .at(-1);
}

function docsOf(s: DbSnapshotParams | undefined): BridgeDoc[] {
  if (!s || s.error !== undefined) throw new Error("no docs");
  return s.docs;
}

function writesOn(s: FakeSocket): WriteMessage[] {
  return s.messages().flatMap((m) => (m.t === "write" ? [m] : []));
}

describe("writes (5.4)", () => {
  async function subscribed(): Promise<{ h: ReturnType<typeof harness>; page: Page }> {
    const h = harness();
    h.shell.start();
    h.connect();
    const page = h.handshake();
    await page.call("db.subscribe", {
      sid: 1,
      target: { kind: "query", query: { collection: "tasks", orderBy: { field: "at", dir: "asc" } } },
    });
    return { h, page };
  }

  it("optimistic write: pending at once, confirmed by ack", async () => {
    const { h, page } = await subscribed();
    const id = page.send("db.write", { ops: [{ op: "update", path: "tasks/t1", data: { done: true } }] });
    await tick();
    expect(lastSnapshot(page, 1)).toMatchObject({
      docs: [{ path: "tasks/t1", data: { title: "Bread", done: true, at: 1 }, v: 2, pending: true }],
      metadata: { hasPendingWrites: true },
    });
    expect(h.shell.cache.outbox).toHaveLength(1);
    // It waits WRITE_COALESCE_MS for later writes to the same document.
    expect(writesOn(h.socket())).toEqual([]);
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    const write = h
      .socket()
      .messages()
      .find((m) => m.t === "write");
    expect(write).toEqual({
      t: "write",
      rid: expect.any(Number),
      wid: expect.stringMatching(/^[A-Za-z0-9_-]{12}\.[0-9]+$/),
      ops: [{ op: "update", path: "tasks/t1", data: { done: true } }],
    });
    expect(page.response(id)).toBeUndefined();

    h.socket().recv({
      t: "ack",
      rid: write?.t === "write" ? write.rid : -1,
      results: [{ path: "tasks/t1", v: 3, seq: 6 }],
    });
    await tick();
    expect(page.response(id)).toEqual({
      jsonrpc: "2.0",
      id,
      result: { results: [{ path: "tasks/t1", v: 3, seq: 6 }] },
    });
    const snap = docsOf(lastSnapshot(page, 1));
    expect(snap).toEqual([{ path: "tasks/t1", id: "t1", data: { title: "Bread", done: true, at: 1 }, v: 3 }]);
    expect(lastSnapshot(page, 1)).toMatchObject({ metadata: { hasPendingWrites: false } });
    expect(h.shell.cache.outbox).toEqual([]);
    // The confirmed state carries on: since is the ack's seq.
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.socket().on.open();
    expect(h.socket().messages()[0]).toEqual({ t: "hello", since: 6 });
  });

  it("conflict rolls back to the server's document and rejects with current", async () => {
    const { h, page } = await subscribed();
    const id = page.send("db.write", {
      ops: [{ op: "update", path: "tasks/t1", data: { title: "Rye" }, ifVersion: 2 }],
    });
    await tick();
    expect(docsOf(lastSnapshot(page, 1))[0]?.data["title"]).toBe("Rye");
    const write = h
      .socket()
      .messages()
      .find((m) => m.t === "write");
    const current = { path: "tasks/t1", id: "t1", data: { title: "Wheat", done: false, at: 1 }, v: 3, seq: 6 };
    h.socket().recv({
      t: "ack",
      rid: write?.t === "write" ? write.rid : -1,
      error: "conflict",
      path: "tasks/t1",
      current,
    });
    await tick();
    expect(page.response(id)).toEqual({
      jsonrpc: "2.0",
      id,
      error: {
        code: RPC_ERROR.app,
        message: "conflict",
        data: { code: "conflict", path: "tasks/t1", current: { path: "tasks/t1", id: "t1", data: current.data, v: 3 } },
      },
    });
    expect(docsOf(lastSnapshot(page, 1))).toEqual([{ path: "tasks/t1", id: "t1", data: current.data, v: 3 }]);
  });

  it("a failed write without current just rolls back", async () => {
    const { h, page } = await subscribed();
    const id = page.send("db.write", { ops: [{ op: "set", path: "tasks/t2", data: { at: 2 } }] });
    await tick();
    expect(docsOf(lastSnapshot(page, 1))).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    const write = h
      .socket()
      .messages()
      .find((m) => m.t === "write");
    h.socket().recv({ t: "ack", rid: write?.t === "write" ? write.rid : -1, error: "too_large", path: "tasks/t2" });
    await tick();
    expect(page.response(id)).toMatchObject({ error: { data: { code: "too_large", path: "tasks/t2" } } });
    expect(docsOf(lastSnapshot(page, 1))).toHaveLength(1);
  });

  it("view level: writes and uploads are forbidden without touching the socket or the network", async () => {
    const h = harness();
    h.shell.start();
    h.connect({ level: "view" });
    const page = h.handshake();
    const r = await page.call("db.write", { ops: [{ op: "delete", path: "tasks/t1" }] });
    expect(r).toMatchObject({ error: { code: RPC_ERROR.app, data: { code: "forbidden" } } });
    const u = await page.call("files.upload", { blob: new Blob(["x"]), name: "a.txt", type: "text/plain" });
    expect(u).toMatchObject({ error: { data: { code: "forbidden" } } });
    expect(
      h
        .socket()
        .messages()
        .some((m) => m.t === "write"),
    ).toBe(false);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("offline writes wait in the outbox and replay after reconnect", async () => {
    const { h, page } = await subscribed();
    h.socket().drop();
    await tick();
    expect(lastSnapshot(page, 1)).toMatchObject({ metadata: { fromCache: true } });
    const id = page.send("db.write", { ops: [{ op: "set", path: "tasks/t3", data: { at: 3 } }] });
    await tick();
    expect(h.shell.cache.outbox).toHaveLength(1);
    expect(lastSnapshot(page, 1)).toMatchObject({ metadata: { fromCache: true, hasPendingWrites: true } });
    expect(docsOf(lastSnapshot(page, 1)).map((d) => [d.id, d.pending])).toEqual([
      ["t1", undefined],
      ["t3", true],
    ]);

    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    const s2 = h.socket();
    s2.on.open();
    expect(s2.messages()).toEqual([{ t: "hello", since: 5 }]);
    s2.recv(welcome({ docs: [], seq: 5 }));
    const write = s2.messages().find((m) => m.t === "write");
    expect(write).toMatchObject({ ops: [{ op: "set", path: "tasks/t3" }] });
    s2.recv({ t: "ack", rid: write?.t === "write" ? write.rid : -1, results: [{ path: "tasks/t3", v: 1, seq: 6 }] });
    await tick();
    expect(page.response(id)).toMatchObject({ result: { results: [{ path: "tasks/t3", v: 1, seq: 6 }] } });
    expect(lastSnapshot(page, 1)).toMatchObject({ metadata: { fromCache: false, hasPendingWrites: false } });
    // Item B5: the connection state reaches the page only through the snapshots' metadata. No `state` notification
    // through a write, a drop and a reconnect: only db.snapshot crosses (no nav.* without a navigator).
    const told = page.received.flatMap((m) => ("method" in m ? [m.method] : []));
    expect(told.length).toBeGreaterThan(0);
    expect(new Set(told)).toEqual(new Set(["db.snapshot"]));
  });

  it("a write sent but not acknowledged before a drop is sent again on the next socket", async () => {
    const { h, page } = await subscribed();
    page.send("db.write", { ops: [{ op: "set", path: "tasks/t4", data: { at: 4 } }] });
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    expect(
      h
        .socket()
        .messages()
        .filter((m) => m.t === "write"),
    ).toHaveLength(1);
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 5 });
    const resent = h
      .socket()
      .messages()
      .filter((m) => m.t === "write");
    expect(resent).toHaveLength(1);
    // Same write id both times, so the DO can tell it already applied it.
    const first = h.sockets[0]?.messages().find((m) => m.t === "write");
    expect(resent[0]?.t === "write" && resent[0].wid).toBe(first?.t === "write" && first.wid);
  });

  it("a replayed ack resolves the write but keeps the server's newer state instead of re-applying the ops", async () => {
    const { h, page } = await subscribed();
    const id = page.send("db.write", { ops: [{ op: "set", path: "tasks/t1", data: { title: "Mine" } }] });
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    expect(writesOn(h.socket())).toHaveLength(1);
    h.socket().drop(); // the ack is lost; meanwhile someone else deletes t1
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ seq: 7, docs: [{ path: "tasks/t1", id: "t1", data: null, v: 4, seq: 7, deleted: true }] });
    const w = h
      .socket()
      .messages()
      .find((m) => m.t === "write");
    h.socket().recv({
      t: "ack",
      rid: w?.t === "write" ? w.rid : -1,
      results: [{ path: "tasks/t1", v: 4, seq: 7 }],
      replayed: true,
    });
    await tick();
    expect(page.response(id)).toEqual({
      jsonrpc: "2.0",
      id,
      result: { results: [{ path: "tasks/t1", v: 4, seq: 7 }] },
    });
    expect(docsOf(lastSnapshot(page, 1))).toEqual([]);
    expect(lastSnapshot(page, 1)).toMatchObject({ metadata: { hasPendingWrites: false } });
  });

  it("paces ops too: full writes up to the DO's ops limit, then one more a window after an answer", async () => {
    const { h, page } = await subscribed();
    h.socket().drop();
    const full = (k: number) =>
      Array.from({ length: OPS_PER_WRITE_MAX }, (_, i) => ({ op: "set", path: `tasks/w${k}x${i}`, data: {} }));
    for (let k = 0; k < 3; k++) page.send("db.write", { ops: full(k) });
    await tick(60);
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 5 });
    const writes = (): WriteMessage[] => writesOn(h.socket());
    expect(writes()).toHaveLength(OPS_PER_SECOND_MAX / OPS_PER_WRITE_MAX);
    // Unanswered writes may all still arrive in one DO window: nothing more goes, however long it takes.
    await vi.advanceTimersByTimeAsync(10 * RATE_WINDOW_MS);
    expect(writes()).toHaveLength(2);
    h.socket().recv({ t: "ack", rid: writes()[0]!.rid, results: [] });
    await vi.advanceTimersByTimeAsync(RATE_WINDOW_MS - 1);
    expect(writes()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(writes()).toHaveLength(3);
  });

  it("a reset welcome replaces confirmed documents but keeps pending writes", async () => {
    const { h, page } = await subscribed();
    h.socket().drop();
    page.send("db.write", { ops: [{ op: "set", path: "tasks/t7", data: { at: 7 } }] });
    await tick();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ reset: true, seq: 40, docs: [{ path: "tasks/t8", id: "t8", data: { at: 8 }, v: 1, seq: 40 }] });
    await tick();
    expect(docsOf(lastSnapshot(page, 1)).map((d) => d.id)).toEqual(["t7", "t8"]);
  });

  it("paces a replayed outbox under the DO's write limit: each answer frees a place a window later", async () => {
    const { h, page } = await subscribed();
    h.socket().drop();
    for (let i = 0; i < WRITES_PER_SECOND_MAX + 4; i++)
      page.send("db.write", { ops: [{ op: "set", path: `tasks/p${i}`, data: { at: i } }] });
    await tick(60);
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 5 });
    const writes = (): WriteMessage[] => writesOn(h.socket());
    expect(writes()).toHaveLength(WRITES_PER_SECOND_MAX);
    for (const w of writes().slice(0, 3))
      h.socket().recv({ t: "ack", rid: w.rid, results: [{ path: w.ops[0]!.path, v: 1, seq: 6 }] });
    await vi.advanceTimersByTimeAsync(RATE_WINDOW_MS);
    expect(writes()).toHaveLength(WRITES_PER_SECOND_MAX + 3);
    // A new socket is counted afresh by the DO.
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 6 });
    expect(writes()).toHaveLength(WRITES_PER_SECOND_MAX);
  });

  it("a write to a document waits for the ack of an earlier conditional write to it, and everything after it waits too", async () => {
    const { h, page } = await subscribed();
    const cas = page.send("db.write", { ops: [{ op: "set", path: "tasks/c", data: { n: 1 }, ifVersion: 0 }] });
    page.send("db.write", { ops: [{ op: "update", path: "tasks/c", data: { n: 2 } }] });
    page.send("db.write", { ops: [{ op: "set", path: "tasks/other", data: {} }] });
    await tick();
    const writes = () =>
      h
        .socket()
        .messages()
        .flatMap((m) => (m.t === "write" ? [m] : []));
    expect(writes().map((w) => w.ops[0]?.path)).toEqual(["tasks/c"]);
    // The ack is lost: on the next socket the conditional write goes out again, still alone.
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 5 });
    expect(writes().map((w) => w.ops[0]?.path)).toEqual(["tasks/c"]);
    const first = writes()[0]!;
    h.socket().recv({ t: "ack", rid: first.rid, error: "conflict", path: "tasks/c", current: null });
    await tick();
    expect(page.response(cas)).toMatchObject({ error: { data: { code: "conflict" } } });
    expect(writes().map((w) => w.ops[0]?.path)).toEqual(["tasks/c", "tasks/c", "tasks/other"]);
    // Write ids grow in send order.
    const ns = writes().map((w) => Number(w.wid?.split(".")[1]));
    expect(ns).toEqual([...ns].sort((a, b) => a - b));
  });
});

describe("coalescing in the outbox (5.4)", () => {
  async function ready(): Promise<{ h: ReturnType<typeof harness>; page: Page }> {
    const h = harness();
    h.shell.start();
    h.connect();
    const page = h.handshake();
    await page.call("db.subscribe", { sid: 1, target: { kind: "doc", path: "tasks/t1" } });
    return { h, page };
  }
  const update = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    ops: [{ op: "update", path: "tasks/t1", data, ...extra }],
  });
  const updateOf = (id: string, data: Record<string, unknown>) => ({
    ops: [{ op: "update", path: `tasks/${id}`, data }],
  });

  it("joins one document's writes within WRITE_COALESCE_MS of the first into one write; every caller gets its ack", async () => {
    const { h, page } = await ready();
    const a = page.send("db.write", update({ a: 1, nested: { x: 1 } }));
    await vi.advanceTimersByTimeAsync(100);
    const b = page.send("db.write", update({ b: 2, nested: { y: 2 } }));
    await tick();
    // Shown at once, before anything leaves.
    expect(docsOf(lastSnapshot(page, 1))[0]).toMatchObject({
      data: { a: 1, b: 2, nested: { x: 1, y: 2 } },
      pending: true,
    });
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS - 101);
    expect(writesOn(h.socket())).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    const [w] = writesOn(h.socket());
    expect(writesOn(h.socket())).toHaveLength(1);
    expect(w!.ops).toEqual([{ op: "update", path: "tasks/t1", data: { a: 1, b: 2, nested: { x: 1, y: 2 } } }]);
    const results = [{ path: "tasks/t1", v: 3, seq: 6 }];
    h.socket().recv({ t: "ack", rid: w!.rid, results });
    await tick();
    expect(page.response(a)).toMatchObject({ result: { results } });
    expect(page.response(b)).toMatchObject({ result: { results } });
    expect(docsOf(lastSnapshot(page, 1))[0]).toEqual({
      path: "tasks/t1",
      id: "t1",
      data: { title: "Bread", done: false, at: 1, a: 1, b: 2, nested: { x: 1, y: 2 } },
      v: 3,
    });

    // The window is fixed from the first write: a write after it opens a new one.
    page.send("db.write", update({ c: 3 }));
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    expect(writesOn(h.socket())).toHaveLength(2);
  });

  it("every merge shows: the snapshot changes though the document's version does not", async () => {
    const { page } = await ready();
    page.send("db.write", update({ n: 1 }));
    await tick();
    page.send("db.write", update({ n: 2 }));
    await tick();
    const shown = page.notifications("db.snapshot").map((p) => (p.error === undefined ? p.docs[0]?.data["n"] : null));
    expect(shown.slice(-2)).toEqual([1, 2]);
  });

  it("a set then an update become one set; a failure rejects every caller of the joined write", async () => {
    const { h, page } = await ready();
    const a = page.send("db.write", { ops: [{ op: "set", path: "tasks/t1", data: { a: 1, o: { k: 1 } } }] });
    const b = page.send("db.write", update({ o: { j: 2 }, a: { __delete__: true } }));
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    const [w] = writesOn(h.socket());
    expect(w!.ops).toEqual([{ op: "set", path: "tasks/t1", data: { o: { k: 1, j: 2 } } }]);
    h.socket().recv({ t: "ack", rid: w!.rid, error: "forbidden" });
    await tick();
    expect(page.response(a)).toMatchObject({ error: { data: { code: "forbidden" } } });
    expect(page.response(b)).toMatchObject({ error: { data: { code: "forbidden" } } });
  });

  it("keeps writes apart when one op cannot say the sequence", async () => {
    const { h, page } = await ready();
    page.send("db.write", { ops: [{ op: "delete", path: "tasks/t1" }] });
    page.send("db.write", update({ a: 1 })); // after a delete this must fail not_found on its own
    page.send("db.write", update({ o: { __delete__: true } }));
    page.send("db.write", update({ o: { x: 1 } })); // merges into {} after the delete above, not into the stored o
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    expect(writesOn(h.socket()).map((w) => w.ops[0])).toEqual([
      { op: "delete", path: "tasks/t1" },
      { op: "update", path: "tasks/t1", data: { a: 1, o: { __delete__: true } } },
      { op: "update", path: "tasks/t1", data: { o: { x: 1 } } },
    ]);
  });

  it("a write that cannot be joined goes at once and takes every waiting write before it, in order", async () => {
    const { h, page } = await ready();
    page.send("db.write", update({ a: 1 }));
    page.send("db.write", { ops: [{ op: "update", path: "tasks/t2", data: { a: 1 } }] });
    page.send("db.write", update({ b: 2 }, { ifVersion: 2 }));
    await tick();
    const ws = writesOn(h.socket());
    expect(ws.map((w) => w.ops[0])).toEqual([
      { op: "update", path: "tasks/t1", data: { a: 1 } },
      { op: "update", path: "tasks/t2", data: { a: 1 } },
      { op: "update", path: "tasks/t1", data: { b: 2 }, ifVersion: 2 },
    ]);
    const ns = ws.map((w) => Number(w.wid?.split(".")[1]));
    expect(ns).toEqual(ws.map((w) => w.rid));
    expect(ns).toEqual([...ns].sort((x, y) => x - y));
  });

  it("joins only the outbox's last write: t1, t2, t1 go as three writes in the page's order", async () => {
    const { h, page } = await ready();
    page.send("db.write", updateOf("t1", { a: 1 }));
    page.send("db.write", updateOf("t2", { b: 1 }));
    page.send("db.write", updateOf("t1", { a: 2 }));
    page.send("db.write", updateOf("t1", { c: 3 })); // joins the t1 write right before it
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    const ws = writesOn(h.socket());
    expect(ws.map((w) => w.ops)).toEqual([
      [{ op: "update", path: "tasks/t1", data: { a: 1 } }],
      [{ op: "update", path: "tasks/t2", data: { b: 1 } }],
      [{ op: "update", path: "tasks/t1", data: { a: 2, c: 3 } }],
    ]);
    const rids = ws.map((w) => w.rid);
    expect(rids).toEqual([...rids].sort((x, y) => x - y));
    expect(ws.map((w) => w.wid)).toEqual(rids.map((rid) => `${ws[0]!.wid?.split(".")[0]}.${rid}`));
  });

  it("t1, t1, t1 within the window still go as one write that answers every caller", async () => {
    const { h, page } = await ready();
    const calls = [1, 2, 3].map((n) => page.send("db.write", update({ [`k${n}`]: n })));
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    const ws = writesOn(h.socket());
    expect(ws.map((w) => w.ops)).toEqual([[{ op: "update", path: "tasks/t1", data: { k1: 1, k2: 2, k3: 3 } }]]);
    const results = [{ path: "tasks/t1", v: 3, seq: 6 }];
    h.socket().recv({ t: "ack", rid: ws[0]!.rid, results });
    await tick();
    for (const c of calls) expect(page.response(c)).toMatchObject({ result: { results } });
  });

  it("after a reconnect, the unacknowledged writes of t1, t2, t1 go again in the same order with the same wids", async () => {
    const { h, page } = await ready();
    page.send("db.write", updateOf("t1", { a: 1 }));
    page.send("db.write", updateOf("t2", { b: 1 }));
    page.send("db.write", updateOf("t1", { a: 2 }));
    page.send("db.write", updateOf("t2", { b: 2 }));
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    const sent = writesOn(h.socket());
    expect(sent.map((w) => w.ops[0]?.path)).toEqual(["tasks/t1", "tasks/t2", "tasks/t1", "tasks/t2"]);
    h.socket().recv({ t: "ack", rid: sent[0]!.rid, results: [{ path: "tasks/t1", v: 3, seq: 6 }] });
    await tick();
    h.socket().drop(); // the other acks are lost
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 6 });
    expect(writesOn(h.socket())).toEqual(sent.slice(1));
  });

  it("never joins a write that was sent: the resend keeps its wid and ops, the new write follows", async () => {
    const { h, page } = await ready();
    page.send("db.write", update({ a: 1 }));
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    const [first] = writesOn(h.socket());
    h.socket().drop(); // its ack is lost
    page.send("db.write", update({ b: 2 })); // offline, within what would be a fresh window
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 5 });
    const again = writesOn(h.socket());
    expect(again).toHaveLength(2);
    expect(again[0]).toEqual(first);
    expect(again[1]!.ops).toEqual([{ op: "update", path: "tasks/t1", data: { b: 2 } }]);
    expect(again[1]!.rid).toBeGreaterThan(first!.rid);
  });

  it("writes made offline join within their window and go once the socket is back", async () => {
    const { h, page } = await ready();
    h.socket().drop();
    page.send("db.write", update({ a: 1 }));
    page.send("db.write", update({ b: 2 }));
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 5 });
    expect(writesOn(h.socket()).map((w) => w.ops)).toEqual([
      [{ op: "update", path: "tasks/t1", data: { a: 1, b: 2 } }],
    ]);
  });

  it("a tab that goes hidden sends its waiting writes at once", async () => {
    const { h, page } = await ready();
    page.send("db.write", update({ a: 1 }));
    await tick();
    expect(writesOn(h.socket())).toEqual([]);
    h.setVisible(false);
    h.shell.onVisibilityChange();
    expect(writesOn(h.socket())).toHaveLength(1);
    // What a page saves on visibilitychange or pagehide comes after that, and is not held either.
    page.send("db.write", update({ b: 2 }));
    page.send("db.write", update({ c: 3 }));
    await tick();
    expect(writesOn(h.socket()).map((w) => w.ops[0])).toEqual([
      { op: "update", path: "tasks/t1", data: { a: 1 } },
      { op: "update", path: "tasks/t1", data: { b: 2 } },
      { op: "update", path: "tasks/t1", data: { c: 3 } },
    ]);
  });
});
