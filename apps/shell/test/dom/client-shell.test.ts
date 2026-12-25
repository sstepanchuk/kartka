// The shell's core with fake socket, frame and channel: the socket and the card's end, the bridge handshake, the
// dispatcher, uploads and the page's Web Storage. The outbox, the reads and the frames have their own files
// (client-outbox, client-subs, client-frames), each through the same Shell.
import { tokenShape } from "@kartka/proto/address";
import { RPC_ERROR } from "@kartka/proto/bridge";
import { WRITE_COALESCE_MS } from "@kartka/proto/data";
import { NAV_VERSION } from "@kartka/proto/nav";
import { STORAGE_NAME_PREFIX } from "@kartka/proto/storage";
import { type WriteMessage } from "@kartka/proto/ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILING_AFTER } from "../../src/client/card-state.ts";
import { PARK_AFTER } from "../../src/client/shell.ts";
import { BACKOFF_BASE_MS, PING_INTERVAL_MS } from "../../src/client/conn.ts";
import {
  CONTENT,
  FakeMessageChannel,
  harness,
  HOUR,
  ID,
  tick,
  TOKEN,
  welcome,
  type FakeSocket,
  type Page,
} from "./shell-fakes.ts";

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

function writesOn(s: FakeSocket): WriteMessage[] {
  return s.messages().flatMap((m) => (m.t === "write" ? [m] : []));
}

describe("socket and frame", () => {
  it("opens the socket with the token in the subprotocol and sends hello", () => {
    const h = harness();
    h.shell.start();
    expect(h.states).toEqual(["connecting"]);
    const s = h.socket();
    expect(s.url).toBe(`wss://kartka.test/ws/${ID}`);
    expect(s.protocols).toEqual(["kartka.v1", TOKEN]);
    s.on.open();
    expect(s.messages()).toEqual([{ t: "hello" }]);
  });

  it("mounts the frame from u.kartka with the content token and rev after welcome", async () => {
    const h = harness();
    h.shell.start();
    expect(h.frames).toEqual([]);
    h.connect();
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct1/v1-aaaaaaaa/index.html`);
    expect(h.frame().src).not.toContain(TOKEN);
    expect(h.states.at(-1)).toBe("live");
    expect(await h.handshake().call("me")).toMatchObject({ result: { level: "data", person: "Alice" } });
  });

  it("reload: a new frame at the new rev, on top of the old one until it shows; the old port still takes what the old document posted", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect();
    const page = h.handshake();
    // A write the shell already holds survives the swap: the page holds nothing.
    page.send("db.write", { ops: [{ op: "set", path: "tasks/held", data: { a: 1 } }] });
    await tick();
    s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * HOUR });
    expect(h.frames).toHaveLength(2);
    expect([h.frames[0]?.removed, h.frame().waiting]).toEqual([false, true]);
    // With the reload's token: the old one is signed for the old rev and cannot open the new one.
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct2/v2-bbbbbbbb/index.html`);
    // The new frame has restored its view: the old one goes (9.12).
    const next = h.handshake();
    await next.call("nav.ready");
    expect([h.frames[0]?.removed, h.frame().waiting]).toEqual([true, false]);
    // Queued on the old port before the old document went, delivered after the swap.
    const before = page.received.length;
    page.send("db.write", { ops: [{ op: "set", path: "tasks/late", data: {} }] });
    page.send("storage.set", { area: "local", changes: { k: "1" } });
    await tick();
    expect(h.shell.cache.outbox.map((w) => w.ops[0]?.path)).toEqual(["tasks/held", "tasks/late"]);
    expect(h.storage.get(`kartka:${ID}`)).toBe('{"k":"1"}');
    // The new frame was named before it: the change follows on its port.
    expect(next.notifications("storage.changed")).toEqual([{ area: "local", changes: { k: "1" } }]);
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
    page.send("db.write", {
      ops: Array.from({ length: 51 }, (_, i) => ({ op: "set", path: `tasks/x${i}`, data: {} })),
    });
    await tick();
    expect(h.shell.cache.outbox).toEqual([]);
    expect(
      h
        .socket()
        .messages()
        .filter((m) => m.t === "write"),
    ).toEqual([]);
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
    expect(h.states.at(-1)).toBe("revoked:gone");
    expect(s2.closedWith).toBe(1000);
    // The port closed with the frame, so the page hears nothing more; the outbox is gone.
    expect(page.response(id)).toBeUndefined();
    expect(h.shell.cache.outbox).toEqual([]);
    s2.drop(4000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.sockets).toHaveLength(2);
  });

  it("every end is one screen for a link holder: This link doesn't work, and whom to ask (decision 119)", () => {
    for (const reason of ["revoked", "expired", "deleted"] as const) {
      const h = harness();
      h.shell.start();
      h.connect();
      h.socket().recv({ t: "bye", reason });
      expect(h.states.at(-1)).toBe(`${reason}:gone`);
    }
  });

  it("the owner: Session ended with Sign in again for every end but the trash, which says This link doesn't work (O3 a)", () => {
    const exp = Math.floor(NOW / 1000) + 3600;
    const owner = `oAbCdEfGh.${exp}.${"A".repeat(22)}`;
    for (const [reason, screen] of [
      ["revoked", "session"],
      ["expired", "session"],
      ["deleted", "gone"],
    ] as const) {
      const h = harness({ token: owner });
      h.shell.start();
      h.connect();
      h.socket().recv({ t: "bye", reason });
      expect(h.states.at(-1), reason).toBe(`${reason}:${screen}`);
    }
    const closed = harness({ token: owner });
    closed.shell.start();
    closed.connect();
    closed.socket().drop(4000);
    expect(closed.states.at(-1)).toBe("closed:session");
    // Past its exp, even the trash's bye is the session's end: the owner token is what ended.
    const h = harness({ token: owner });
    h.shell.start();
    h.connect();
    vi.setSystemTime(NOW + 2 * HOUR);
    h.socket().recv({ t: "bye", reason: "deleted" });
    expect(h.states.at(-1)).toBe("deleted:session");
  });

  it("the owner through card A: a cut path says the words of a refused switch with Open as member, not Session ended (decision 119)", () => {
    // /open/<id>?via=<A> mints `<A>~<owner token of A>` again while the owner is a member of A, so Sign in again would
    // loop when A no longer leads here (A republished without the link, A in the trash, the adder removed).
    const exp = Math.floor(NOW / 1000) + 3600;
    const token = `bbbbbbbbbbbb~oAbCdEfGh.${exp}.${"A".repeat(22)}`;
    for (const [reason, screen] of [
      ["revoked", "member"],
      ["expired", "session"],
      ["deleted", "gone"],
    ] as const) {
      const h = harness({ token });
      h.shell.start();
      h.connect();
      h.socket().recv({ t: "bye", reason });
      expect(h.states.at(-1), reason).toBe(`${reason}:${screen}`);
    }
    const closed = harness({ token });
    closed.shell.start();
    closed.connect();
    closed.socket().drop(4000);
    expect(closed.states.at(-1)).toBe("closed:member");
    // Past its exp the owner token is what ended: Session ended, whatever the server said.
    const late = harness({ token });
    late.shell.start();
    late.connect();
    vi.setSystemTime(NOW + 2 * HOUR);
    late.socket().recv({ t: "bye", reason: "revoked" });
    expect(late.states.at(-1)).toBe("revoked:session");
  });

  it("an owner token past its exp stops instead of retrying (its own exp, read on the device)", async () => {
    const exp = Math.floor(NOW / 1000) + 3600;
    const h = harness({ token: `oAbCdEfGh.${exp}.${"A".repeat(22)}` });
    h.shell.start();
    h.connect();
    vi.setSystemTime(NOW + 2 * HOUR);
    h.socket().drop();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.states.at(-1)).toBe("expired:session");

    const late = harness({ token: `oAbCdEfGh.${exp - 7200}.${"A".repeat(22)}` });
    late.shell.start();
    expect(late.sockets).toEqual([]);
    expect(late.states).toEqual(["expired:session"]);
  });

  it("close code 4000 without a bye also stops for good", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    h.socket().drop(4000);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.sockets).toHaveLength(1);
    expect(h.states.at(-1)).toBe("closed:gone");
  });

  it("reconnects with backoff and since; same rev keeps the frame, a new rev reloads it", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    h.socket().drop();
    expect(h.states.at(-1)).toBe("offline");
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
    expect(h.states.at(-1)).toBe("offline");
  });

  it("a link that never connected says so after FAILING_AFTER failures and stops retrying after PARK_AFTER", async () => {
    const h = harness();
    h.shell.start();
    const delays: (number | null)[] = [];
    for (let i = 0; i < PARK_AFTER; i++) {
      delays.push(await retryDelay(h, 10 * 60_000));
      if (i + 1 === FAILING_AFTER) expect(h.states.at(-1)).toBe("failing");
    }
    expect(delays).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, null]);
    expect(h.states.at(-1)).toBe("failing");
    expect(h.sockets).toHaveLength(PARK_AFTER);
    h.shell.onOnline();
    expect(h.sockets).toHaveLength(PARK_AFTER + 1);
    // Still failing: parked again at once.
    expect(await retryDelay(h, 10 * 60_000)).toBeNull();
    h.shell.onVisibilityChange();
    expect(h.sockets).toHaveLength(PARK_AFTER + 2);
    h.connect();
    expect(h.states.at(-1)).toBe("live");
  });

  it("a hidden tab stops retrying after FAILING_AFTER failures even if the link once worked; visibility resumes", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    h.setVisible(false);
    const delays: (number | null)[] = [];
    for (let i = 0; i < FAILING_AFTER; i++) delays.push(await retryDelay(h, 10 * 60_000));
    expect(delays).toEqual([500, 1000, 2000, 4000, null]);
    expect(h.states.at(-1)).toBe("offline");
    h.setVisible(true);
    h.shell.onVisibilityChange();
    expect(h.sockets).toHaveLength(FAILING_AFTER + 1);
  });

  it("a token that is not even shaped like one ends at once, without a socket", () => {
    const h = harness({ token: "garbage" });
    h.shell.start();
    expect(h.sockets).toHaveLength(0);
    expect(h.states).toEqual(["invalid:gone"]);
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
      expect(h.states, token).toEqual(["invalid:gone"]);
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
    expect(h.states.at(-1)).toBe("live");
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
    expect(frame.window.posted[0]?.message).toEqual({
      kartka: "port",
      v: 1,
      nav: { v: NAV_VERSION, at: { i: 0, h: "" }, go: true },
    });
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
    await vi.waitFor(() =>
      expect(got).toContainEqual({ jsonrpc: "2.0", id: 7, result: { level: "data", person: "Alice" } }),
    );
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
      ["storage.set", { area: "local", changes: [] }],
      ["storage.set", { area: "local", changes: { a: 1 } }],
      ["storage.set", { area: "local", changes: { a: undefined } }],
      ["storage.set", { area: "local", changes: { a: {} } }],
      ["storage.set", { area: "tab", changes: { a: "1" } }],
      ["storage.set", { changes: { a: "1" } }],
      ["storage.set", { area: "local", changes: { a: "1" }, extra: 1 }],
      ["link.open", { url: "javascript:alert(1)" }],
      ["link.open", { url: "/relative" }],
      ["ui.resize", { height: Number.NaN }],
    ];
    for (const [method, params] of bad) {
      const r = await page.call(method, params);
      expect("error" in r && r.error, method).toMatchObject({
        code: RPC_ERROR.invalidParams,
        data: { code: "invalid" },
      });
    }
  });

  it("too many ops and an oversized storage change are app errors the page can act on", async () => {
    const { page } = await ready();
    const ops = Array.from({ length: 51 }, (_, i) => ({ op: "delete", path: `tasks/t${i}` }));
    const r = await page.call("db.write", { ops });
    expect("error" in r && r.error).toMatchObject({ code: RPC_ERROR.app, data: { code: "too_large" } });
    const big = await page.call("storage.set", { area: "session", changes: { x: "y".repeat(70_000) } });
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
    expect(
      await page.call("db.query", { collection: "tasks", where: [{ field: "done", op: "==", value: true }] }),
    ).toMatchObject({
      result: { docs: [] },
    });
  });

  it("link.open opens http(s) only", async () => {
    const { h, page } = await ready();
    await page.call("link.open", { url: "https://example.com/a?b=1" });
    expect(h.opened).toEqual(["https://example.com/a?b=1"]);
  });

  it("storage.set changes its area under kartka:<id>, key by key, capped on the stored result; local.load and local.update are gone", async () => {
    const { h, page } = await ready();
    const key = `kartka:${ID}`;
    expect(await page.call("storage.set", { area: "local", changes: { filter: "done", n: "[1,2]" } })).toMatchObject({
      result: null,
    });
    expect(await page.call("storage.set", { area: "session", changes: { tab: "2" } })).toMatchObject({ result: null });
    expect(h.storage.get(key)).toBe('{"filter":"done","n":"[1,2]"}');
    expect(h.session.get(key)).toBe('{"tab":"2"}');
    // Another tab of this page stored items meanwhile: a change names keys, so theirs stay.
    h.storage.set(key, '{"filter":"done","n":"[1,2]","other":"x","bad":5}');
    await page.call("storage.set", { area: "local", changes: { n: null, __proto__x: "1" } });
    expect(JSON.parse(h.storage.get(key) ?? "")).toEqual({ filter: "done", other: "x", __proto__x: "1" });
    await page.call("storage.set", { area: "local", changes: JSON.parse('{"__proto__":"p"}') });
    expect(JSON.parse(h.storage.get(key) ?? "")["__proto__"]).toBe("p");
    // The cap is on the stored result: nothing is stored when it would pass it, here with another tab's item that this
    // frame has not had yet. After the answer the frame gets back what the host holds: its own change goes, and the
    // other tab's item comes.
    h.storage.set(key, JSON.stringify({ big: "x".repeat(40_000) }));
    const over = await page.call("storage.set", { area: "local", changes: { more: "y".repeat(30_000) } });
    expect("error" in over && over.error.data?.code).toBe("too_large");
    expect(Object.keys(JSON.parse(h.storage.get(key) ?? ""))).toEqual(["big"]);
    expect(page.notifications("storage.changed")).toEqual([]);
    await vi.advanceTimersByTimeAsync(0);
    expect(page.notifications("storage.changed")).toEqual([
      {
        area: "local",
        changes: JSON.parse(
          `{"filter":null,"__proto__x":null,"__proto__":null,"more":null,"big":"${"x".repeat(40_000)}"}`,
        ),
      },
    ]);
    for (const method of ["local.load", "local.update"]) {
      expect(await page.call(method, method === "local.load" ? undefined : { changes: [] })).toMatchObject({
        error: { code: RPC_ERROR.methodNotFound },
      });
    }
  });

  it("the frame's name holds both areas as stored; what changes before its hello, or in another tab, follows on its port", async () => {
    const storage = new Map<string, string>();
    const h = harness({}, storage);
    storage.set(`kartka:${ID}`, '{"theme":"dark","bad":1}');
    storage.set(`kartka:zzz999yyy888`, '{"other":"page"}');
    h.shell.start();
    h.connect();
    expect(h.frame().name).toBe(`${STORAGE_NAME_PREFIX}${ID}:{"local":{"theme":"dark"},"session":{}}`);
    // Another tab, before this frame's hello: the hello brings it.
    const other = harness({}, storage);
    other.shell.start();
    other.connect();
    const there = other.handshake();
    await there.call("storage.set", { area: "local", changes: { theme: "light", sort: "asc" } });
    await tick();
    const page = h.handshake();
    await tick();
    expect(page.notifications("storage.changed")).toEqual([
      { area: "local", changes: { theme: "light", sort: "asc" } },
    ]);
    // The page's own change comes back to nobody; the other tab's page hears of it.
    await page.call("storage.set", { area: "local", changes: { sort: null } });
    await tick();
    expect(page.notifications("storage.changed")).toHaveLength(1);
    expect(there.notifications("storage.changed")).toEqual([{ area: "local", changes: { sort: null } }]);
    // Another page's key, or a write that changes nothing, is no change.
    storage.set(`kartka:zzz999yyy888`, "{}");
    await there.call("storage.set", { area: "local", changes: { theme: "light" } });
    await tick();
    expect(page.notifications("storage.changed")).toHaveLength(1);
    // Ended: no more.
    h.shell.stop();
    await there.call("storage.set", { area: "local", changes: { late: "1" } });
    await tick();
    expect(page.notifications("storage.changed")).toHaveLength(1);
  });

  it("an area the host lost (evicted, or cleared by the person or the browser) stays whole in the frame, and its next write stores it whole", async () => {
    let changed: ((key: string | null) => void) | null = null;
    const h = harness({ watchStorage: (c) => ((changed = c), () => {}) });
    h.shell.start();
    h.connect();
    const page = h.handshake();
    const key = `kartka:${ID}`;
    await page.call("storage.set", { area: "local", changes: { a: "1", b: "2" } });
    await page.call("storage.set", { area: "session", changes: { s: "1", t: "2" } });
    // Both areas go; a storage event says so (another tab cleared the store), or nothing does (the same tab, the browser).
    h.storage.delete(key);
    h.session.delete(key);
    changed!(null);
    changed!(key);
    await tick();
    expect(page.notifications("storage.changed")).toEqual([]);
    await page.call("storage.set", { area: "local", changes: { c: "3" } });
    await page.call("storage.set", { area: "session", changes: { t: null } });
    expect(JSON.parse(h.storage.get(key) ?? "")).toEqual({ a: "1", b: "2", c: "3" });
    expect(JSON.parse(h.session.get(key) ?? "")).toEqual({ s: "1" });
    // The page's own clear is an area with no items, not a lost one: another tab's frame hears it.
    const other = harness({}, h.storage);
    other.shell.start();
    other.connect();
    const there = other.handshake();
    await page.call("storage.set", { area: "local", changes: { a: null, b: null, c: null } });
    expect(h.storage.get(key)).toBe("{}");
    await there.call("storage.set", { area: "local", changes: { z: "1" } });
    expect(h.storage.get(key)).toBe('{"z":"1"}');
  });

  it("a lost area goes to the next frame of the page whole, and an old document's late write stores it whole", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect();
    const page = h.handshake();
    const key = `kartka:${ID}`;
    await page.call("storage.set", { area: "local", changes: { a: "1", b: "2" } });
    h.storage.delete(key);
    s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * HOUR });
    expect(h.frame().name).toBe(`${STORAGE_NAME_PREFIX}${ID}:{"local":{"a":"1","b":"2"},"session":{}}`);
    const next = h.handshake();
    page.send("storage.set", { area: "local", changes: { c: "3" } });
    await tick();
    expect(JSON.parse(h.storage.get(key) ?? "")).toEqual({ a: "1", b: "2", c: "3" });
    expect(next.notifications("storage.changed")).toEqual([{ area: "local", changes: { c: "3" } }]);
  });

  it("has no files.url: rt builds file URLs from its own address", async () => {
    const { page } = await ready();
    expect(await page.call("files.url", { id: "abcdefghij012345" })).toMatchObject({
      error: { code: RPC_ERROR.methodNotFound },
    });
  });

  it("ui.resize is accepted", async () => {
    const { page } = await ready();
    expect(await page.call("ui.resize", { height: 640 })).toMatchObject({ result: null });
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
    h.fetch.mockResolvedValue(
      new Response(JSON.stringify({ id: "abcdefghij012345", url: "https://x" }), { status: 200 }),
    );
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
