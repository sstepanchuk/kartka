// The shell's core with fake socket, frame and channel: handshake, dispatcher, optimistic writes and their
// coalescing, outbox replay and pacing, reload/bye, content-token refresh, uploads and the local map.
import { tokenShape } from "@kartka/core/tokens";
import { RPC_ERROR, type BridgeDoc, type DbSnapshotParams } from "@kartka/proto/bridge";
import {
  OPS_PER_SECOND_MAX,
  OPS_PER_WRITE_MAX,
  SUBS_PER_SECOND_MAX,
  WRITE_COALESCE_MS,
  WRITES_PER_SECOND_MAX,
  type DocSnapshot,
  type JsonObject,
} from "@kartka/proto/data";
import { RATE_WINDOW_MS, type WriteMessage } from "@kartka/proto/ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CT_EXPIRY_MARGIN_MS, FAILING_AFTER, PARK_AFTER, TEXT } from "../../src/shell/app.ts";
import { BACKOFF_BASE_MS, PING_INTERVAL_MS } from "../../src/shell/conn.ts";
import { CONTENT, FakeMessageChannel, harness, HOUR, ID, tick, TOKEN, welcome, type FakeSocket, type Page } from "./shell-fakes.ts";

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
  return page.notifications("db.snapshot").filter((s) => s.sid === sid).at(-1);
}

function docsOf(s: DbSnapshotParams | undefined): BridgeDoc[] {
  if (!s || s.error !== undefined) throw new Error("no docs");
  return s.docs;
}

function writesOn(s: FakeSocket): WriteMessage[] {
  return s.messages().flatMap((m) => (m.t === "write" ? [m] : []));
}

describe("socket and frame", () => {
  it("opens the socket with the token in the subprotocol and sends hello", () => {
    const h = harness();
    h.shell.start();
    expect(h.statuses).toEqual([TEXT.loading]);
    const s = h.socket();
    expect(s.url).toBe(`wss://kartka.test/ws/${ID}`);
    expect(s.protocols).toEqual(["kartka.v1", TOKEN]);
    s.on.open();
    expect(s.messages()).toEqual([{ t: "hello" }]);
  });

  it("mounts the frame from u.kartka with the content token and rev after welcome", () => {
    const h = harness();
    h.shell.start();
    expect(h.frames).toEqual([]);
    h.connect();
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct1/v1-aaaaaaaa/index.html`);
    expect(h.frame().src).not.toContain(TOKEN);
    expect(h.statuses.at(-1)).toBeNull();
    expect(h.shell.who).toEqual({ level: "data", person: "Alice" });
  });

  it("reload: a new frame at the new rev at once; the old port still takes what the old document posted", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect();
    const page = h.handshake();
    // A write the shell already holds survives the swap: the page holds nothing.
    page.send("db.write", { ops: [{ op: "set", path: "tasks/held", data: { a: 1 } }] });
    await tick();
    s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * HOUR });
    expect(h.frames).toHaveLength(2);
    expect(h.frames[0]?.removed).toBe(true);
    // With the reload's token: the old one is signed for the old rev and cannot open the new one.
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct2/v2-bbbbbbbb/index.html`);
    // Queued on the old port before the old document went, delivered after the swap.
    const before = page.received.length;
    page.send("db.write", { ops: [{ op: "set", path: "tasks/late", data: {} }] });
    page.send("local.update", { changes: [{ key: "k", value: 1 }] });
    await tick();
    expect(h.shell.cache.outbox.map((w) => w.ops[0]?.path)).toEqual(["tasks/held", "tasks/late"]);
    expect(h.storage.get(`art:local:${ID}`)).toBe('{"k":1}');
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    expect(writesOn(s).map((w) => w.ops[0]?.path)).toEqual(["tasks/held", "tasks/late"]);
    // It answers nothing, and the shell does not close it (that would drop its queue): it goes with the old document.
    expect(page.received).toHaveLength(before);
    expect(page.port.closed || page.port.other?.closed).toBe(false);
  });

  it("two reloads in a row mount the newest rev", () => {
    const h = harness();
    h.shell.start();
    const s = h.connect();
    h.handshake();
    s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * HOUR });
    s.recv({ t: "reload", version: 3, rev: "v3-cccccccc" as never, ct: "ct3", ctExp: NOW + 24 * HOUR });
    expect(h.frames).toHaveLength(3);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct3/v3-cccccccc/index.html`);
  });

  it("a draining port still applies the dispatcher's checks: a view-level page cannot write through it", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect({ level: "view" });
    const page = h.handshake();
    s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * HOUR });
    expect(h.frames).toHaveLength(2);
    page.send("db.write", { ops: [{ op: "set", path: "tasks/x", data: {} }] });
    page.send("db.write", { ops: Array.from({ length: 51 }, (_, i) => ({ op: "set", path: `tasks/x${i}`, data: {} })) });
    await tick();
    expect(h.shell.cache.outbox).toEqual([]);
    expect(h.socket().messages().filter((m) => m.t === "write")).toEqual([]);
  });

  it("bye: removes the frame, says why, rejects pending writes and never reconnects", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect();
    const page = h.handshake();
    s.drop(); // offline: the write waits in the outbox
    const id = page.send("db.write", { ops: [{ op: "set", path: "tasks/t9", data: { a: 1 } }] });
    await tick();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    const s2 = h.socket();
    expect(s2).not.toBe(s);
    s2.on.open();
    s2.recv({ t: "bye", reason: "revoked" });
    expect(h.frame().removed).toBe(true);
    expect(h.statuses.at(-1)).toBe(TEXT.revoked);
    expect(s2.closedWith).toBe(1000);
    expect(h.shell.ended).toBe("revoked");
    // The port closed with the frame, so the page hears nothing more; the outbox is gone.
    expect(page.response(id)).toBeUndefined();
    expect(h.shell.cache.outbox).toEqual([]);
    s2.drop(4000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.sockets).toHaveLength(2);
  });

  it("bye reasons map to their status text", () => {
    for (const reason of ["expired", "deleted"] as const) {
      const h = harness();
      h.shell.start();
      h.connect();
      h.socket().recv({ t: "bye", reason });
      expect(h.statuses.at(-1)).toBe(TEXT[reason]);
    }
  });

  it("an owner token past its exp stops instead of retrying (the Worker's 401 looks like a drop)", async () => {
    const exp = Math.floor(NOW / 1000) + 3600;
    const h = harness({ token: `oAbCdEfGh.${exp}.${"A".repeat(22)}` });
    h.shell.start();
    h.connect();
    vi.setSystemTime(NOW + 2 * HOUR);
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.statuses.at(-1)).toBe(TEXT.expired);
    expect(h.shell.ended).toBe("expired");

    const late = harness({ token: `oAbCdEfGh.${exp - 7200}.${"A".repeat(22)}` });
    late.shell.start();
    expect(late.sockets).toEqual([]);
    expect(late.statuses).toEqual([TEXT.expired]);
  });

  it("close code 4000 without a bye also stops for good", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    h.socket().drop(4000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.statuses.at(-1)).toBe(TEXT.closed);
  });

  it("reconnects with backoff and since; same rev keeps the frame, a new rev reloads it", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    h.socket().drop();
    expect(h.statuses.at(-1)).toBe(TEXT.offline);
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS - 1);
    expect(h.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.sockets).toHaveLength(2);
    h.socket().on.open();
    expect(h.socket().messages()).toEqual([{ t: "hello", since: 5 }]);
    h.socket().recv(welcome({ ct: "ct2", docs: [], seq: 5 }));
    expect(h.frames).toHaveLength(1);

    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ ct: "ct3", rev: "v2-bbbbbbbb" as never, docs: [] });
    expect(h.frames).toHaveLength(2);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct3/v2-bbbbbbbb/index.html`);
  });

  async function retryDelay(h: ReturnType<typeof harness>, limit = 60_000): Promise<number | null> {
    const before = h.sockets.length;
    h.socket().drop();
    for (let waited = 100; waited <= limit; waited += 100) {
      await vi.advanceTimersByTimeAsync(100);
      if (h.sockets.length !== before) return waited;
    }
    return null;
  }

  it("backoff doubles to a cap once the link has worked", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    const delays: (number | null)[] = [];
    for (let i = 0; i < 8; i++) delays.push(await retryDelay(h));
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000]);
    expect(h.statuses.at(-1)).toBe(TEXT.offline);
  });

  it("a link that never connected says so after FAILING_AFTER failures and stops retrying after PARK_AFTER", async () => {
    const h = harness();
    h.shell.start();
    const delays: (number | null)[] = [];
    for (let i = 0; i < PARK_AFTER; i++) {
      delays.push(await retryDelay(h, 10 * 60_000));
      if (i + 1 === FAILING_AFTER) expect(h.statuses.at(-1)).toBe(TEXT.failing);
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, null]);
    expect(h.statuses.at(-1)).toBe(TEXT.failing);
    expect(h.sockets).toHaveLength(PARK_AFTER);
    h.shell.onOnline();
    expect(h.sockets).toHaveLength(PARK_AFTER + 1);
    // Still failing: parked again at once.
    expect(await retryDelay(h, 10 * 60_000)).toBeNull();
    h.shell.onVisibilityChange();
    expect(h.sockets).toHaveLength(PARK_AFTER + 2);
    h.connect();
    expect(h.statuses.at(-1)).toBeNull();
  });

  it("a hidden tab stops retrying after FAILING_AFTER failures even if the link once worked; visibility resumes", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    h.setVisible(false);
    const delays: (number | null)[] = [];
    for (let i = 0; i < FAILING_AFTER; i++) delays.push(await retryDelay(h, 10 * 60_000));
    expect(delays).toEqual([500, 1000, 2000, 4000, null]);
    expect(h.statuses.at(-1)).toBe(TEXT.offline);
    h.setVisible(true);
    h.shell.onVisibilityChange();
    expect(h.sockets).toHaveLength(FAILING_AFTER + 1);
  });

  it("a token that is not even shaped like one ends at once, without a socket", () => {
    const h = harness({ token: "garbage" });
    h.shell.start();
    expect(h.sockets).toHaveLength(0);
    expect(h.shell.ended).toBe("invalid");
    expect(h.statuses.at(-1)).toBe(TEXT.invalid);
  });

  it("a view session or a content token in the address ends at once too: neither is a browser address (4.7)", () => {
    for (const token of [
      "vlAb3_x-Z9.1798000000.BBBBBBBBBBBBBBBBBBBBBB",
      "vmAbCdEfGh.1798000000.BBBBBBBBBBBBBBBBBBBBBB",
      "1798000000.BBBBBBBBBBBBBBBBBBBBBB",
    ]) {
      expect(tokenShape(token), token).not.toBeNull();
      const h = harness({ token });
      h.shell.start();
      expect(h.sockets, token).toHaveLength(0);
      expect(h.shell.ended, token).toBe("invalid");
    }
  });

  it("online and visibility events retry at once", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    h.socket().drop();
    h.shell.onOnline();
    expect(h.sockets).toHaveLength(2);
  });

  it("keeps the socket alive with ping every 50 s and ignores pong", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect();
    await vi.advanceTimersByTimeAsync(PING_INTERVAL_MS - 1);
    expect(s.sent.filter((x) => x === "ping")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(s.sent.filter((x) => x === "ping")).toHaveLength(1);
    s.on.message("pong");
    expect(h.shell.ended).toBeNull();
  });
});

describe("bridge handshake", () => {
  it("accepts the hello only from the frame's own window", () => {
    const h = harness();
    h.shell.start();
    h.connect();
    const frame = h.frame();
    h.shell.onWindowMessage({ source: {}, data: { kartka: "hello", v: 1 } });
    h.shell.onWindowMessage({ source: null, data: { kartka: "hello", v: 1 } });
    h.shell.onWindowMessage({ source: window, data: { kartka: "hello", v: 1 } });
    expect(frame.window.posted).toEqual([]);
    h.shell.onWindowMessage({ source: frame.window, data: { kartka: "hello", v: 2 } });
    h.shell.onWindowMessage({ source: frame.window, data: { kartka: "hello", v: 1, extra: 1 } });
    h.shell.onWindowMessage({ source: frame.window, data: "hello" });
    expect(frame.window.posted).toEqual([]);
    h.shell.onWindowMessage({ source: frame.window, data: { kartka: "hello", v: 1 } });
    expect(frame.window.posted).toHaveLength(1);
    expect(frame.window.posted[0]?.message).toEqual({ kartka: "port", v: 1 });
    expect(frame.window.posted[0]?.transfer).toHaveLength(1);
  });

  it("works with a real MessageChannel (structured clone)", async () => {
    vi.unstubAllGlobals();
    const h = harness();
    h.shell.start();
    h.connect();
    const frame = h.frame();
    h.shell.onWindowMessage({ source: frame.window, data: { kartka: "hello", v: 1 } });
    const port = frame.window.posted[0]?.transfer[0] as MessagePort;
    const got: unknown[] = [];
    port.onmessage = (e) => got.push(e.data);
    port.postMessage({ jsonrpc: "2.0", id: 7, method: "me" });
    await vi.waitFor(() => expect(got).toContainEqual({ jsonrpc: "2.0", id: 7, result: { level: "data", person: "Alice" } }));
    expect(got).toContainEqual({ jsonrpc: "2.0", method: "state", params: { online: true, pending: 0 } });
    port.close();
    h.socket().recv({ t: "bye", reason: "deleted" });
  });

  it("before the frame exists nothing is accepted; a second hello replaces the port", async () => {
    const h = harness();
    h.shell.start();
    h.shell.onWindowMessage({ source: {}, data: { kartka: "hello", v: 1 } });
    h.connect();
    const first = h.handshake();
    const second = h.handshake();
    expect((await second.call("me")).id).toBe(1);
    // The old port only drains (writes, local changes) and answers nothing.
    const before = first.received.length;
    first.port.postMessage({ jsonrpc: "2.0", id: 9, method: "me" });
    await tick();
    expect(first.received).toHaveLength(before);
  });

  it("never posts the link token to the page", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    const page = h.handshake();
    await page.call("me");
    await page.call("db.query", { collection: "tasks" });
    await page.call("nope");
    h.socket().recv({ t: "bye", reason: "expired" });
    expect(JSON.stringify(page.received)).not.toContain(TOKEN);
    expect(JSON.stringify(h.frames.map((f) => f.src))).not.toContain(TOKEN);
  });
});

describe("dispatcher", () => {
  async function ready(): Promise<{ h: ReturnType<typeof harness>; page: Page }> {
    const h = harness();
    h.shell.start();
    h.connect();
    return { h, page: h.handshake() };
  }

  it("rejects malformed calls with JSON-RPC errors and never throws", async () => {
    const { page } = await ready();
    const code = async (msg: unknown): Promise<number | undefined> => {
      const r = await page.raw(msg);
      return "error" in r ? r.error.code : undefined;
    };
    expect(await code("garbage")).toBe(RPC_ERROR.invalidRequest);
    expect(await code({ jsonrpc: "1.0", id: 1, method: "me" })).toBe(RPC_ERROR.invalidRequest);
    expect(await code({ jsonrpc: "2.0", id: {}, method: "me" })).toBe(RPC_ERROR.invalidRequest);
    expect(await code({ jsonrpc: "2.0", id: 2, method: "me", extra: 1 })).toBe(RPC_ERROR.invalidRequest);
    expect(await code({ jsonrpc: "2.0", id: 3, method: "eval" })).toBe(RPC_ERROR.methodNotFound);
    expect(await code({ jsonrpc: "2.0", id: 4, method: "toString" })).toBe(RPC_ERROR.methodNotFound);
    expect(await code({ jsonrpc: "2.0", id: 5, method: "me", params: { x: 1 } })).toBe(RPC_ERROR.invalidParams);
    const bad: [string, unknown][] = [
      ["db.get", { path: "tasks" }],
      ["db.get", { path: "tasks/t1", extra: true }],
      ["db.query", { collection: "tasks/t1" }],
      ["db.query", { collection: "tasks", limit: 0 }],
      ["db.write", { ops: [] }],
      ["db.write", { ops: [{ op: "set", path: "tasks/t1", data: { __proto__x: 1, a: undefined } }] }],
      ["db.subscribe", { sid: -1, target: { kind: "doc", path: "tasks/t1" } }],
      ["db.subscribe", { sid: 1, target: { kind: "doc", path: "tasks" } }],
      ["files.upload", { blob: "not a blob", name: "a", type: "b" }],
      ["local.update", { changes: {} }],
      ["local.update", { changes: [{ key: 1 }] }],
      ["local.update", { changes: [{ key: "a", value: 1, extra: 1 }] }],
      ["local.update", { changes: [{ key: "a", field: 2, value: 1 }] }],
      ["local.update", { changes: [{ key: "a", value: undefined }] }],
      ["link.open", { url: "javascript:alert(1)" }],
      ["link.open", { url: "/relative" }],
      ["ui.resize", { height: Number.NaN }],
    ];
    for (const [method, params] of bad) {
      const r = await page.call(method, params);
      expect("error" in r && r.error, method).toMatchObject({ code: RPC_ERROR.invalidParams, data: { code: "invalid" } });
    }
  });

  it("too many ops and an oversized local map are app errors the page can act on", async () => {
    const { page } = await ready();
    const ops = Array.from({ length: 51 }, (_, i) => ({ op: "delete", path: `tasks/t${i}` }));
    const r = await page.call("db.write", { ops });
    expect("error" in r && r.error).toMatchObject({ code: RPC_ERROR.app, data: { code: "too_large" } });
    const big = await page.call("local.update", { changes: [{ key: "x", value: "y".repeat(70_000) }] });
    expect("error" in big && big.error).toMatchObject({ code: RPC_ERROR.app, data: { code: "too_large" } });
  });

  it("me, db.get and db.query answer from the cache", async () => {
    const { page } = await ready();
    expect(await page.call("me")).toEqual({ jsonrpc: "2.0", id: 1, result: { level: "data", person: "Alice" } });
    expect(await page.call("db.get", { path: "tasks/t1" })).toMatchObject({
      result: {
        doc: { path: "tasks/t1", id: "t1", data: { title: "Bread", done: false, at: 1 }, v: 2 },
        metadata: { fromCache: false, hasPendingWrites: false },
      },
    });
    expect(await page.call("db.get", { path: "tasks/zz" })).toMatchObject({ result: { doc: null } });
    expect(await page.call("db.query", { collection: "tasks", where: [{ field: "done", op: "==", value: true }] })).toMatchObject({
      result: { docs: [] },
    });
  });

  it("link.open opens http(s) only; local.load/update round-trip under art:local:<id>", async () => {
    const { h, page } = await ready();
    const key = `art:local:${ID}`;
    await page.call("link.open", { url: "https://example.com/a?b=1" });
    expect(h.opened).toEqual(["https://example.com/a?b=1"]);
    expect(await page.call("local.load")).toMatchObject({ result: { map: {} } });
    const set = [
      { key: "filter", value: "done" },
      { key: "n", value: [1, 2] },
    ];
    expect(await page.call("local.update", { changes: set })).toMatchObject({ result: null });
    expect(h.storage.get(key)).toBe('{"filter":"done","n":[1,2]}');
    expect(await page.call("local.load")).toMatchObject({ result: { map: { filter: "done", n: [1, 2] } } });
    // Another tab of this artifact stored keys meanwhile: a change names keys, so theirs stay.
    h.storage.set(key, '{"filter":"done","n":[1,2],"other":true,"art:localStorage":{"a":"1"}}');
    await page.call("local.update", { changes: [{ key: "n" }, { key: "art:localStorage", field: "b", value: "2" }] });
    expect(JSON.parse(h.storage.get(key) ?? "")).toEqual({ filter: "done", other: true, "art:localStorage": { a: "1", b: "2" } });
    // The cap is on the stored result: nothing is stored when it would pass it.
    h.storage.set(key, JSON.stringify({ big: "x".repeat(40_000) }));
    const over = await page.call("local.update", { changes: [{ key: "more", value: "y".repeat(30_000) }] });
    expect("error" in over && over.error.data?.code).toBe("too_large");
    expect(Object.keys(JSON.parse(h.storage.get(key) ?? ""))).toEqual(["big"]);
    h.storage.set(key, "not json");
    expect(await page.call("local.load")).toMatchObject({ result: { map: {} } });
  });

  it("has no files.url: rt builds file URLs from its own address", async () => {
    const { page } = await ready();
    expect(await page.call("files.url", { id: "abcdefghij012345" })).toMatchObject({ error: { code: RPC_ERROR.methodNotFound } });
  });

  it("ui.resize is accepted", async () => {
    const { page } = await ready();
    expect(await page.call("ui.resize", { height: 640 })).toMatchObject({ result: null });
  });
});

describe("subscriptions and writes", () => {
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

  it("a subscription gets the current snapshot, then one per change", async () => {
    const { h, page } = await subscribed();
    expect(lastSnapshot(page, 1)).toMatchObject({
      sid: 1,
      docs: [{ path: "tasks/t1", v: 2 }],
      metadata: { fromCache: false, hasPendingWrites: false },
    });
    h.socket().recv({
      t: "changes",
      seq: 6,
      docs: [{ path: "tasks/t0", id: "t0", data: { title: "Milk", at: 0 }, v: 1, seq: 6 }],
    });
    await tick();
    expect(docsOf(lastSnapshot(page, 1)).map((d) => d.id)).toEqual(["t0", "t1"]);
    // Unrelated collection: no new snapshot.
    const count = page.notifications("db.snapshot").length;
    h.socket().recv({ t: "changes", seq: 7, docs: [{ path: "other/x", id: "x", data: {}, v: 1, seq: 7 }] });
    await tick();
    expect(page.notifications("db.snapshot")).toHaveLength(count);
    // A tombstone removes the document.
    h.socket().recv({ t: "changes", seq: 8, docs: [{ path: "tasks/t0", id: "t0", data: null, v: 2, seq: 8, deleted: true }] });
    await tick();
    expect(docsOf(lastSnapshot(page, 1)).map((d) => d.id)).toEqual(["t1"]);
    await page.call("db.unsubscribe", { sid: 1 });
    h.socket().recv({ t: "changes", seq: 9, docs: [{ path: "tasks/t5", id: "t5", data: { at: 5 }, v: 1, seq: 9 }] });
    await tick();
    expect(docsOf(lastSnapshot(page, 1)).map((d) => d.id)).toEqual(["t1"]);
  });

  it("a duplicate sid is invalid", async () => {
    const { page } = await subscribed();
    const r = await page.call("db.subscribe", { sid: 1, target: { kind: "doc", path: "tasks/t1" } });
    expect("error" in r && r.error.data?.code).toBe("invalid");
  });

  it("optimistic write: pending at once, confirmed by ack", async () => {
    const { h, page } = await subscribed();
    const id = page.send("db.write", { ops: [{ op: "update", path: "tasks/t1", data: { done: true } }] });
    await tick();
    expect(lastSnapshot(page, 1)).toMatchObject({
      docs: [{ path: "tasks/t1", data: { title: "Bread", done: true, at: 1 }, v: 2, pending: true }],
      metadata: { hasPendingWrites: true },
    });
    expect(page.notifications("state").at(-1)).toEqual({ online: true, pending: 1 });
    // It waits WRITE_COALESCE_MS for later writes to the same document.
    expect(writesOn(h.socket())).toEqual([]);
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    const write = h.socket().messages().find((m) => m.t === "write");
    expect(write).toEqual({
      t: "write",
      rid: expect.any(Number),
      wid: expect.stringMatching(/^[A-Za-z0-9_-]{12}\.[0-9]+$/),
      ops: [{ op: "update", path: "tasks/t1", data: { done: true } }],
    });
    expect(page.response(id)).toBeUndefined();

    h.socket().recv({ t: "ack", rid: write?.t === "write" ? write.rid : -1, results: [{ path: "tasks/t1", v: 3, seq: 6 }] });
    await tick();
    expect(page.response(id)).toEqual({ jsonrpc: "2.0", id, result: { results: [{ path: "tasks/t1", v: 3, seq: 6 }] } });
    const snap = docsOf(lastSnapshot(page, 1));
    expect(snap).toEqual([{ path: "tasks/t1", id: "t1", data: { title: "Bread", done: true, at: 1 }, v: 3 }]);
    expect(lastSnapshot(page, 1)).toMatchObject({ metadata: { hasPendingWrites: false } });
    expect(page.notifications("state").at(-1)).toEqual({ online: true, pending: 0 });
    // The confirmed state carries on: since is the ack's seq.
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.socket().on.open();
    expect(h.socket().messages()[0]).toEqual({ t: "hello", since: 6 });
  });

  it("conflict rolls back to the server's document and rejects with current", async () => {
    const { h, page } = await subscribed();
    const id = page.send("db.write", { ops: [{ op: "update", path: "tasks/t1", data: { title: "Rye" }, ifVersion: 2 }] });
    await tick();
    expect(docsOf(lastSnapshot(page, 1))[0]?.data["title"]).toBe("Rye");
    const write = h.socket().messages().find((m) => m.t === "write");
    const current = { path: "tasks/t1", id: "t1", data: { title: "Wheat", done: false, at: 1 }, v: 3, seq: 6 };
    h.socket().recv({ t: "ack", rid: write?.t === "write" ? write.rid : -1, error: "conflict", path: "tasks/t1", current });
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
    const write = h.socket().messages().find((m) => m.t === "write");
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
    expect(h.socket().messages().some((m) => m.t === "write")).toBe(false);
    expect(h.fetch).not.toHaveBeenCalled();
  });

  it("offline writes wait in the outbox and replay after reconnect", async () => {
    const { h, page } = await subscribed();
    h.socket().drop();
    await tick();
    expect(lastSnapshot(page, 1)).toMatchObject({ metadata: { fromCache: true } });
    const id = page.send("db.write", { ops: [{ op: "set", path: "tasks/t3", data: { at: 3 } }] });
    await tick();
    expect(page.notifications("state").at(-1)).toEqual({ online: false, pending: 1 });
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
  });

  it("a write sent but not acknowledged before a drop is sent again on the next socket", async () => {
    const { h, page } = await subscribed();
    page.send("db.write", { ops: [{ op: "set", path: "tasks/t4", data: { at: 4 } }] });
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    expect(h.socket().messages().filter((m) => m.t === "write")).toHaveLength(1);
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 5 });
    const resent = h.socket().messages().filter((m) => m.t === "write");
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
    const w = h.socket().messages().find((m) => m.t === "write");
    h.socket().recv({ t: "ack", rid: w?.t === "write" ? w.rid : -1, results: [{ path: "tasks/t1", v: 4, seq: 7 }], replayed: true });
    await tick();
    expect(page.response(id)).toEqual({ jsonrpc: "2.0", id, result: { results: [{ path: "tasks/t1", v: 4, seq: 7 }] } });
    expect(docsOf(lastSnapshot(page, 1))).toEqual([]);
    expect(lastSnapshot(page, 1)).toMatchObject({ metadata: { hasPendingWrites: false } });
  });

  it("paces ops too: full writes up to the DO's ops limit, then one more a window after an answer", async () => {
    const { h, page } = await subscribed();
    h.socket().drop();
    const full = (k: number) => Array.from({ length: OPS_PER_WRITE_MAX }, (_, i) => ({ op: "set", path: `tasks/w${k}x${i}`, data: {} }));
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
    for (let i = 0; i < WRITES_PER_SECOND_MAX + 4; i++) page.send("db.write", { ops: [{ op: "set", path: `tasks/p${i}`, data: { at: i } }] });
    await tick(60);
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ docs: [], seq: 5 });
    const writes = (): WriteMessage[] => writesOn(h.socket());
    expect(writes()).toHaveLength(WRITES_PER_SECOND_MAX);
    for (const w of writes().slice(0, 3)) h.socket().recv({ t: "ack", rid: w.rid, results: [{ path: w.ops[0]!.path, v: 1, seq: 6 }] });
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
    const writes = () => h.socket().messages().flatMap((m) => (m.t === "write" ? [m] : []));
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

  it("loads many omitted collections within the DO's sub limit, so the DO never answers rate_limited", async () => {
    const h = harness();
    h.shell.start();
    const omitted = Array.from({ length: 25 }, (_, i) => `c${i}`);
    h.connect({ omitted });
    const page = h.handshake();
    for (const [i, c] of omitted.entries()) await page.call("db.subscribe", { sid: i + 1, target: { kind: "query", query: { collection: c } } });
    const subs = () => h.socket().messages().flatMap((m) => (m.t === "sub" ? [m] : []));
    expect(subs()).toHaveLength(SUBS_PER_SECOND_MAX);
    await vi.advanceTimersByTimeAsync(10 * RATE_WINDOW_MS);
    expect(subs()).toHaveLength(SUBS_PER_SECOND_MAX);
    for (const m of subs()) h.socket().recv({ t: "docs", rid: m.rid, collection: m.collection, seq: 5, docs: [] });
    await vi.advanceTimersByTimeAsync(RATE_WINDOW_MS);
    expect(subs()).toHaveLength(25);
    // A reset welcome on the next socket asks again for all of them, paced the same way.
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    h.connect({ omitted, reset: true });
    expect(subs()).toHaveLength(SUBS_PER_SECOND_MAX);
  });

  it("a rate_limited answer to sub is a limit, not a refusal: asked again through the pacer, the subscription lives", async () => {
    const h = harness();
    h.shell.start();
    h.connect({ omitted: ["big"] });
    const page = h.handshake();
    await page.call("db.subscribe", { sid: 4, target: { kind: "query", query: { collection: "big" } } });
    const subs = () => h.socket().messages().flatMap((m) => (m.t === "sub" ? [m] : []));
    h.socket().recv({ t: "docs", rid: subs()[0]!.rid, collection: "big", error: "rate_limited" });
    await tick();
    expect(lastSnapshot(page, 4)).toBeUndefined();
    expect(subs()).toHaveLength(2);
    h.socket().recv({ t: "docs", rid: subs()[1]!.rid, collection: "big", seq: 5, docs: [{ path: "big/a", id: "a", data: {}, v: 1, seq: 3 }] });
    await tick();
    expect(docsOf(lastSnapshot(page, 4)).map((d) => d.id)).toEqual(["a"]);
  });

  it("an omitted collection is loaded with sub before reads answer", async () => {
    const h = harness();
    h.shell.start();
    h.connect({ omitted: ["big"] });
    const page = h.handshake();
    await page.call("db.subscribe", { sid: 2, target: { kind: "query", query: { collection: "big" } } });
    const id = page.send("db.query", { collection: "big", limit: 1 });
    await tick();
    const subs = h.socket().messages().filter((m) => m.t === "sub");
    expect(subs).toEqual([{ t: "sub", rid: expect.any(Number), collection: "big" }]);
    expect(page.response(id)).toBeUndefined();
    expect(lastSnapshot(page, 2)).toBeUndefined();
    const rid = subs[0]?.t === "sub" ? subs[0].rid : -1;
    // A big collection comes in several frames; nothing answers until the last.
    h.socket().recv({ t: "docs", rid, collection: "big", seq: 5, docs: [{ path: "big/b", id: "b", data: {}, v: 1, seq: 4 }], more: true });
    await tick();
    expect(page.response(id)).toBeUndefined();
    h.socket().recv({
      t: "docs",
      rid,
      collection: "big",
      seq: 5,
      docs: [{ path: "big/a", id: "a", data: {}, v: 1, seq: 3 }],
    });
    await tick();
    expect(page.response(id)).toMatchObject({ result: { docs: [{ id: "a" }], metadata: { fromCache: false } } });
    expect(docsOf(lastSnapshot(page, 2)).map((d) => d.id)).toEqual(["a", "b"]);
  });

  it("a sub error ends the subscriptions on that collection", async () => {
    const h = harness();
    h.shell.start();
    h.connect({ omitted: ["big"] });
    const page = h.handshake();
    await page.call("db.subscribe", { sid: 3, target: { kind: "doc", path: "big/x" } });
    const sub = h.socket().messages().find((m) => m.t === "sub");
    h.socket().recv({ t: "docs", rid: sub?.t === "sub" ? sub.rid : -1, collection: "big", error: "too_large" });
    await tick();
    expect(lastSnapshot(page, 3)).toEqual({ sid: 3, error: "too_large" });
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
  const updateOf = (id: string, data: Record<string, unknown>) => ({ ops: [{ op: "update", path: `tasks/${id}`, data }] });

  it("joins one document's writes within WRITE_COALESCE_MS of the first into one write; every caller gets its ack", async () => {
    const { h, page } = await ready();
    const a = page.send("db.write", update({ a: 1, nested: { x: 1 } }));
    await vi.advanceTimersByTimeAsync(100);
    const b = page.send("db.write", update({ b: 2, nested: { y: 2 } }));
    await tick();
    // Shown at once, before anything leaves.
    expect(docsOf(lastSnapshot(page, 1))[0]).toMatchObject({ data: { a: 1, b: 2, nested: { x: 1, y: 2 } }, pending: true });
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
    expect(writesOn(h.socket()).map((w) => w.ops)).toEqual([[{ op: "update", path: "tasks/t1", data: { a: 1, b: 2 } }]]);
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

describe("query subscriptions", () => {
  const task = (id: string, data: JsonObject, seq = 3): DocSnapshot => ({ path: `tasks/${id}`, id, data, v: 1, seq });

  it("get only their result, filtered, ordered and limited over the cache with pending writes", async () => {
    const h = harness();
    h.shell.start();
    h.connect({
      docs: [
        task("a", { done: false, at: 1 }),
        task("b", { done: true, at: 5 }),
        task("c", { done: false, at: 3 }),
        task("d", { done: false }),
        task("e", { done: 0, at: 9 }),
      ],
    });
    const page = h.handshake();
    const query = { collection: "tasks", where: [{ field: "done", op: "==", value: false }], orderBy: { field: "at", dir: "desc" }, limit: 2 };
    await page.call("db.subscribe", { sid: 7, target: { kind: "query", query } });
    const ids = (): string[] => docsOf(lastSnapshot(page, 7)).map((d) => d.id);
    expect(ids()).toEqual(["c", "a"]);

    page.send("db.write", { ops: [{ op: "set", path: "tasks/n", data: { done: false, at: 2 } }] });
    await tick();
    expect(ids()).toEqual(["c", "n"]);
    expect(lastSnapshot(page, 7)).toMatchObject({ metadata: { hasPendingWrites: true }, docs: [{ id: "c" }, { id: "n", pending: true }] });

    page.send("db.write", { ops: [{ op: "update", path: "tasks/c", data: { done: true } }] });
    await tick();
    expect(ids()).toEqual(["n", "a"]);

    // A change outside the result posts nothing.
    const count = page.notifications("db.snapshot").length;
    h.socket().recv({ t: "changes", seq: 7, docs: [task("b", { done: true, at: 6 }, 7)] });
    await tick();
    expect(page.notifications("db.snapshot")).toHaveLength(count);
  });
});

describe("content token refresh (4.3)", () => {
  function started(): ReturnType<typeof harness> {
    const h = harness();
    h.shell.start();
    h.connect({ ctExp: NOW + 24 * HOUR });
    return h;
  }

  const ctReqs = (h: ReturnType<typeof harness>): number => h.socket().messages().filter((m) => m.t === "ct_req").length;

  it("asks only when the tab is visible with under an hour left, then reloads the frame", async () => {
    const h = started();
    vi.setSystemTime(NOW + 22 * HOUR);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(0);

    vi.setSystemTime(NOW + 23 * HOUR + 1);
    h.setVisible(false);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(0);

    h.setVisible(true);
    h.shell.onVisibilityChange();
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(1);

    h.socket().recv({ t: "ct", ct: "ct-new", exp: NOW + 47 * HOUR, rev: "v1-aaaaaaaa" as never });
    expect(h.frames).toHaveLength(2);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct-new/v1-aaaaaaaa/index.html`);
  });

  it("a tab visible for 24 hours refreshes just before expiry", async () => {
    const h = started();
    await vi.advanceTimersByTimeAsync(24 * HOUR - CT_EXPIRY_MARGIN_MS - 1);
    expect(ctReqs(h)).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(ctReqs(h)).toBe(1);
  });

  it("a hidden tab waits for visibility", async () => {
    const h = started();
    h.setVisible(false);
    await vi.advanceTimersByTimeAsync(24 * HOUR);
    expect(ctReqs(h)).toBe(0);
    h.setVisible(true);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(1);
  });

  it("a fresher token from a reconnect is used without asking", async () => {
    const h = started();
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    vi.setSystemTime(NOW + 23.5 * HOUR);
    h.connect({ ct: "ct-re", ctExp: NOW + 47 * HOUR, docs: [] });
    expect(ctReqs(h)).toBe(0);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct-re/v1-aaaaaaaa/index.html`);
  });

  it("a publish soon after a refresh needs no ct_req: the reload's token opens the new rev", () => {
    const h = started();
    vi.setSystemTime(NOW + 23 * HOUR + 1);
    h.shell.onVisibilityChange();
    h.socket().recv({ t: "ct", ct: "ct-new", exp: NOW + 47 * HOUR, rev: "v1-aaaaaaaa" as never });
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct-new/v1-aaaaaaaa/index.html`);
    // Within CT_REQ_INTERVAL_MS the DO would ignore another ct_req; none is needed.
    h.socket().recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 47 * HOUR });
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct2/v2-bbbbbbbb/index.html`);
    expect(ctReqs(h)).toBe(1);
  });

  it("a ct answer that arrives after a reload does not reload the frame again", () => {
    const h = started();
    vi.setSystemTime(NOW + 23 * HOUR + 1);
    h.shell.onVisibilityChange();
    expect(ctReqs(h)).toBe(1);
    // A publish lands before the answer; reload brings the new rev and a token for it.
    h.socket().recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 47 * HOUR });
    expect(h.frames).toHaveLength(2);
    h.socket().recv({ t: "ct", ct: "ct3", exp: NOW + 47 * HOUR, rev: "v2-bbbbbbbb" as never });
    expect(h.frames).toHaveLength(2);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct2/v2-bbbbbbbb/index.html`);
  });

});

describe("files.upload", () => {
  async function ready(): Promise<{ h: ReturnType<typeof harness>; page: Page }> {
    const h = harness();
    h.shell.start();
    h.connect();
    return { h, page: h.handshake() };
  }

  it("POSTs the blob with the bearer token and returns only the file id", async () => {
    const { h, page } = await ready();
    h.fetch.mockResolvedValue(new Response(JSON.stringify({ id: "abcdefghij012345", url: "https://x" }), { status: 200 }));
    const blob = new Blob(["hello"], { type: "image/webp" });
    // A Cyrillic name on purpose: the header must carry it percent-encoded.
    const r = await page.call("files.upload", { blob, name: "фото.webp", type: "image/webp" });
    expect(r).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: { id: "abcdefghij012345" },
    });
    const [url, init] = h.fetch.mock.calls[0] ?? [];
    expect(url).toBe(`/api/${ID}/files`);
    expect(init?.method).toBe("POST");
    expect(init?.body).toBe(blob);
    expect(init?.credentials).toBe("omit");
    const headers = init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(`Bearer ${TOKEN}`);
    expect(headers["X-File-Name"]).toBe(encodeURIComponent("фото.webp"));
  });

  it("maps HTTP failures to page error codes", async () => {
    const { h, page } = await ready();
    const cases: [Response | Error, string][] = [
      [new Response(JSON.stringify({ error: "revoked" }), { status: 410 }), "revoked"],
      [new Response(JSON.stringify({ error: "trashed" }), { status: 410 }), "revoked"],
      [new Response("", { status: 413 }), "too_large"],
      [new Response("", { status: 401 }), "revoked"],
      [new Response(JSON.stringify({ error: "unavailable" }), { status: 502 }), "offline"],
      [new Error("network"), "offline"],
      [new Response(JSON.stringify({ id: "nope" }), { status: 200 }), "invalid"],
    ];
    for (const [answer, code] of cases) {
      if (answer instanceof Error) h.fetch.mockRejectedValueOnce(answer);
      else h.fetch.mockResolvedValueOnce(answer);
      const r = await page.call("files.upload", { blob: new Blob(["x"]), name: "a", type: "" });
      expect("error" in r && r.error.data?.code).toBe(code);
    }
  });

  it("refuses empty files before the network", async () => {
    const { h, page } = await ready();
    const r = await page.call("files.upload", { blob: new Blob([]), name: "a", type: "" });
    expect("error" in r && r.error.data?.code).toBe("invalid");
    expect(h.fetch).not.toHaveBeenCalled();
  });
});
