// The card's reads through the Shell, with fake socket, frame and channel: subscriptions and their snapshots, the
// collections a `welcome` left out and the sub pacer, and query subscriptions over the cache.
import { type BridgeDoc, type DbSnapshotParams } from "@kartka/proto/bridge";
import { SUBS_PER_SECOND_MAX, type DocSnapshot, type JsonObject } from "@kartka/proto/data";
import { RATE_WINDOW_MS } from "@kartka/proto/pacing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKOFF_BASE_MS } from "../../src/client/conn.ts";
import { FakeMessageChannel, harness, tick, type Page } from "./shell-fakes.ts";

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

describe("subscriptions", () => {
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
    h.socket().recv({
      t: "changes",
      seq: 8,
      docs: [{ path: "tasks/t0", id: "t0", data: null, v: 2, seq: 8, deleted: true }],
    });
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

  it("loads many omitted collections within the DO's sub limit, so the DO never answers rate_limited", async () => {
    const h = harness();
    h.shell.start();
    const omitted = Array.from({ length: 25 }, (_, i) => `c${i}`);
    h.connect({ omitted });
    const page = h.handshake();
    for (const [i, c] of omitted.entries())
      await page.call("db.subscribe", { sid: i + 1, target: { kind: "query", query: { collection: c } } });
    const subs = () =>
      h
        .socket()
        .messages()
        .flatMap((m) => (m.t === "sub" ? [m] : []));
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
    const subs = () =>
      h
        .socket()
        .messages()
        .flatMap((m) => (m.t === "sub" ? [m] : []));
    h.socket().recv({ t: "docs", rid: subs()[0]!.rid, collection: "big", error: "rate_limited" });
    await tick();
    expect(lastSnapshot(page, 4)).toBeUndefined();
    expect(subs()).toHaveLength(2);
    h.socket().recv({
      t: "docs",
      rid: subs()[1]!.rid,
      collection: "big",
      seq: 5,
      docs: [{ path: "big/a", id: "a", data: {}, v: 1, seq: 3 }],
    });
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
    const subs = h
      .socket()
      .messages()
      .filter((m) => m.t === "sub");
    expect(subs).toEqual([{ t: "sub", rid: expect.any(Number), collection: "big" }]);
    expect(page.response(id)).toBeUndefined();
    expect(lastSnapshot(page, 2)).toBeUndefined();
    const rid = subs[0]?.t === "sub" ? subs[0].rid : -1;
    // A big collection comes in several frames; nothing answers until the last.
    h.socket().recv({
      t: "docs",
      rid,
      collection: "big",
      seq: 5,
      docs: [{ path: "big/b", id: "b", data: {}, v: 1, seq: 4 }],
      more: true,
    });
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
    const sub = h
      .socket()
      .messages()
      .find((m) => m.t === "sub");
    h.socket().recv({ t: "docs", rid: sub?.t === "sub" ? sub.rid : -1, collection: "big", error: "too_large" });
    await tick();
    expect(lastSnapshot(page, 3)).toEqual({ sid: 3, error: "too_large" });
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
    const query = {
      collection: "tasks",
      where: [{ field: "done", op: "==", value: false }],
      orderBy: { field: "at", dir: "desc" },
      limit: 2,
    };
    await page.call("db.subscribe", { sid: 7, target: { kind: "query", query } });
    const ids = (): string[] => docsOf(lastSnapshot(page, 7)).map((d) => d.id);
    expect(ids()).toEqual(["c", "a"]);

    page.send("db.write", { ops: [{ op: "set", path: "tasks/n", data: { done: false, at: 2 } }] });
    await tick();
    expect(ids()).toEqual(["c", "n"]);
    expect(lastSnapshot(page, 7)).toMatchObject({
      metadata: { hasPendingWrites: true },
      docs: [{ id: "c" }, { id: "n", pending: true }],
    });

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
