// rt db and storage against a fake shell on the other end of an in-memory MessagePort pair.
import type * as Page from "@kartka/proto/page-api";
import type { BridgeDoc } from "@kartka/proto/bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRuntime } from "../../src/rt/runtime.ts";

// ---------------------------------------------------------------------------------------------------------
// Fake shell

// Test boundary: requests are structured clones from rt, read field by field in assertions.
type Req = { jsonrpc: "2.0"; id: number; method: string; params?: any };

class FakePort {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  peer: FakePort | null = null;
  closed = false;
  postMessage(data: unknown): void {
    const peer = this.peer;
    if (peer === null || this.closed) return;
    let copy = data;
    try {
      copy = structuredClone(data); // what a real port does; catches aliasing bugs
    } catch {
      // happy-dom Blobs do not clone; pass them by reference
    }
    void Promise.resolve().then(() => peer.onmessage?.({ data: copy }));
  }
  start(): void {}
  close(): void {
    this.closed = true;
  }
}

const tick = async (n = 10): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const META = { fromCache: false, hasPendingWrites: false };

function connect(level: Page.Level = "data", manual: string[] = []) {
  const parent = { postMessage: vi.fn() };
  const rt = startRuntime(parent as unknown as Window, 60_000);
  const page = new FakePort();
  const shell = new FakePort();
  page.peer = shell;
  shell.peer = page;
  const reqs: Req[] = [];
  const taken = new Set<Req>();
  let wakers: (() => void)[] = [];
  const auto: Record<string, () => unknown> = {
    me: () => ({ level, person: "Alice" }),
    "storage.set": () => null,
    "db.subscribe": () => null,
    "db.unsubscribe": () => null,
    "ui.resize": () => null,
  };
  const reply = (id: number, result: unknown): void => shell.postMessage({ jsonrpc: "2.0", id, result });
  const fail = (id: number, code: string, extra: Record<string, unknown> = {}): void =>
    shell.postMessage({ jsonrpc: "2.0", id, error: { code: -32000, message: code, data: { code, ...extra } } });
  shell.onmessage = ({ data }) => {
    const r = data as Req;
    reqs.push(r);
    const a = manual.includes(r.method) ? undefined : auto[r.method];
    if (a !== undefined) reply(r.id, a());
    const w = wakers;
    wakers = [];
    w.forEach((f) => f());
  };
  async function next(method: string): Promise<Req> {
    for (;;) {
      const r = reqs.find((x) => x.method === method && !taken.has(x));
      if (r !== undefined) {
        taken.add(r);
        return r;
      }
      await new Promise<void>((res) => wakers.push(res));
    }
  }
  window.dispatchEvent(
    new MessageEvent("message", {
      data: { kartka: "port", v: 1 },
      source: parent as unknown as Window,
      ports: [page as unknown as MessagePort],
    }),
  );
  const all = (method: string): Req[] => reqs.filter((r) => r.method === method);
  const snapshot = (sid: number, docs: BridgeDoc[], metadata = META): void =>
    shell.postMessage({ jsonrpc: "2.0", method: "db.snapshot", params: { sid, docs, metadata } });
  const post = (msg: unknown): void => shell.postMessage(msg);
  return { rt, reqs, reply, fail, post, next, all, snapshot, stop: () => rt.stop() };
}

type Shell = ReturnType<typeof connect>;

const doc = (path: string, data: Record<string, unknown>, v = 1, pending?: true): BridgeDoc =>
  ({ path, id: path.slice(path.lastIndexOf("/") + 1), data, v, ...(pending ? { pending } : {}) }) as BridgeDoc;

async function getDb(s: Shell): Promise<Page.Db> {
  const db = await s.rt.kartka.use("db");
  if (db === null) throw new Error("no db");
  return db;
}

let shells: Shell[] = [];
function open(level: Page.Level = "data", manual: string[] = []): Shell {
  const s = connect(level, manual);
  shells.push(s);
  return s;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  for (const s of shells) s.stop();
  shells = [];
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------------------------------------

describe("references", () => {
  it("validates paths with TypeError and never touches the bridge", async () => {
    const s = open();
    const db = await getDb(s);
    expect(() => db.doc("tasks")).toThrow(TypeError);
    expect(() => db.doc("a/b/c")).toThrow(TypeError);
    expect(() => db.doc("tasks/bad id")).toThrow(TypeError);
    expect(() => db.collection("tasks/t1")).toThrow(TypeError);
    expect(() => db.collection("")).toThrow(TypeError);
    expect(() => db.collection("tasks").doc("x/y")).toThrow(TypeError);
    expect(() => db.doc("tasks/t1").collection("a/b")).toThrow(TypeError);

    const ref = db.doc("boards/b1").collection("columns").doc("c2");
    expect([ref.path, ref.id]).toEqual(["boards/b1/columns/c2", "c2"]);
    const fresh = db.collection("tasks").doc();
    expect(fresh.id).toMatch(/^[A-Za-z0-9]{20}$/);
    db.collection("tasks").where("done", "==", false).orderBy("at").limit(3);
    await tick();
    expect(s.reqs.filter((r) => r.method.startsWith("db."))).toEqual([]);
  });

  it("checks query builders and keeps each query immutable", async () => {
    const db = await getDb(open());
    const base = db.collection("tasks");
    expect(() => base.where("a b", "==", 1)).toThrow(TypeError);
    expect(() => base.where("a", "~" as "==", 1)).toThrow(TypeError);
    expect(() => base.where("a", "in", [])).toThrow(TypeError);
    expect(() => base.limit(0)).toThrow(TypeError);
    expect(() => base.limit(1001)).toThrow(TypeError);
    expect(() => base.orderBy("a").orderBy("b")).toThrow(TypeError);
    const q = base.where("x", "==", 1);
    expect(q).not.toBe(base);
  });
});

describe("reads", () => {
  it("doc.get maps to db.get and gives a frozen snapshot", async () => {
    const s = open();
    const db = await getDb(s);
    const p = db.doc("tasks/t1").get();
    const r = await s.next("db.get");
    expect(r.params).toEqual({ path: "tasks/t1" });
    s.reply(r.id, {
      doc: doc("tasks/t1", { title: "Bread", tags: ["a"] }, 3),
      metadata: { fromCache: true, hasPendingWrites: false },
    });
    const snap = await p;
    expect(snap.exists).toBe(true);
    expect(snap.version).toBe(3);
    expect(snap.id).toBe("t1");
    expect(snap.data()).toEqual({ title: "Bread", tags: ["a"] });
    expect(snap.metadata).toEqual({ fromCache: true, hasPendingWrites: false });
    expect(Object.isFrozen(snap)).toBe(true);
    expect(Object.isFrozen(snap.data())).toBe(true);
    expect(Object.isFrozen(snap.data()!["tags"])).toBe(true);

    const p2 = db.doc("tasks/none").get();
    const r2 = await s.next("db.get");
    s.reply(r2.id, { doc: null, metadata: META });
    const missing = await p2;
    expect([missing.exists, missing.version, missing.data()]).toEqual([false, 0, undefined]);
  });

  it("query.get maps to db.query with the whole query", async () => {
    const s = open();
    const db = await getDb(s);
    const p = db
      .collection("tasks")
      .where("done", "==", false)
      .where("tag", "in", ["a", "b"])
      .orderBy("at", "desc")
      .limit(5)
      .get();
    const r = await s.next("db.query");
    expect(r.params).toEqual({
      collection: "tasks",
      where: [
        { field: "done", op: "==", value: false },
        { field: "tag", op: "in", value: ["a", "b"] },
      ],
      orderBy: { field: "at", dir: "desc" },
      limit: 5,
    });
    s.reply(r.id, { docs: [doc("tasks/b", { at: 2 }), doc("tasks/a", { at: 1 }, 1, true)], metadata: META });
    const snap = await p;
    expect(snap.docs.map((d) => d.id)).toEqual(["b", "a"]);
    expect([snap.size, snap.empty]).toEqual([2, false]);
    expect(snap.metadata.hasPendingWrites).toBe(true);
    expect(snap.docs[1]!.metadata.hasPendingWrites).toBe(true);
  });

  it("a write then a read reach the shell in that order at once, so the shell answers with the write", async () => {
    const s = open();
    const db = await getDb(s);
    void db.doc("tasks/t1").update({ a: 1 });
    void db.doc("tasks/t1").get();
    await tick();
    expect(s.reqs.filter((r) => r.method.startsWith("db.")).map((r) => r.method)).toEqual(["db.write", "db.get"]);
  });
});

describe("writes", () => {
  it("set, update, delete and add map to db.write ops", async () => {
    const s = open();
    const db = await getDb(s);
    const pSet = db.doc("tasks/t1").set({ title: "Bread", done: false });
    const pUpd = db.doc("tasks/t2").update({ done: true, photo: { __delete__: true } });
    const pDel = db.doc("tasks/t3").delete();
    const pAdd = db.collection("tasks").add({ title: "Milk" });
    await tick();
    const writes = s.all("db.write");
    expect(writes.map((w) => w.params.ops)).toEqual([
      [{ op: "set", path: "tasks/t1", data: { title: "Bread", done: false } }],
      [{ op: "update", path: "tasks/t2", data: { done: true, photo: { __delete__: true } } }],
      [{ op: "delete", path: "tasks/t3" }],
      [{ op: "set", path: expect.stringMatching(/^tasks\/[A-Za-z0-9]{20}$/), data: { title: "Milk" } }],
    ]);
    for (const w of writes) s.reply(w.id, { results: [{ path: w.params.ops[0].path, v: 1, seq: 1 }] });
    await expect(pSet).resolves.toBeUndefined();
    await expect(pUpd).resolves.toBeUndefined();
    await expect(pDel).resolves.toBeUndefined();
    const ref = await pAdd;
    expect(ref.path).toBe(writes[3]!.params.ops[0].path);
  });

  it("copies the data at call time", async () => {
    const s = open();
    const db = await getDb(s);
    const body = { n: 1 };
    void db.doc("tasks/t1").set(body);
    body.n = 2;
    await tick();
    expect(s.all("db.write")[0]!.params.ops[0].data).toEqual({ n: 1 });
  });

  it("rejects bad values locally with invalid or too_large", async () => {
    const s = open();
    const db = await getDb(s);
    await expect(db.doc("tasks/t1").set({ n: Number.NaN })).rejects.toMatchObject({
      code: "invalid",
      name: "KartkaError",
    });
    await expect(db.doc("tasks/t1").set({ f: (() => 1) as unknown as number })).rejects.toMatchObject({
      code: "invalid",
    });
    await expect(db.doc("tasks/t1").set({ s: "x".repeat(300_000) })).rejects.toMatchObject({ code: "too_large" });
    await expect(db.doc("tasks/t1").set({ __delete__: true } as unknown as Page.JsonObject)).rejects.toMatchObject({
      code: "invalid",
    });
    await tick();
    expect(s.all("db.write")).toEqual([]);
  });
});

describe("rt holds no writes", () => {
  it("sends each write to the shell at once, one call each (the shell joins them), and settles each on its answer", async () => {
    const s = open();
    const db = await getDb(s);
    const ref = db.doc("tasks/t1");
    const p1 = ref.update({ a: 1 });
    const p2 = ref.update({ b: 2 });
    await tick();
    const [w1, w2] = s.all("db.write");
    expect([w1!.params.ops, w2!.params.ops]).toEqual([
      [{ op: "update", path: "tasks/t1", data: { a: 1 } }],
      [{ op: "update", path: "tasks/t1", data: { b: 2 } }],
    ]);
    s.reply(w2!.id, { results: [{ path: "tasks/t1", v: 2, seq: 9 }] });
    s.fail(w1!.id, "forbidden");
    await expect(p2).resolves.toBeUndefined();
    await expect(p1).rejects.toMatchObject({ code: "forbidden" });
  });

  it("has nothing to hand over when the page goes: no timers, no pagehide work", async () => {
    const s = open();
    const db = await getDb(s);
    void db.doc("tasks/t1").update({ a: 1 });
    await tick();
    const before = s.reqs.length;
    window.dispatchEvent(new Event("pagehide"));
    s.post({ jsonrpc: "2.0", method: "flush", params: { token: 7 } });
    await tick();
    expect(s.reqs).toHaveLength(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("onSnapshot", () => {
  it("doc: subscribes with a page-chosen sid, delivers what the shell posts, unsubscribes once", async () => {
    const s = open();
    const db = await getDb(s);
    const seen: Page.DocumentSnapshot[] = [];
    const stop = db.doc("tasks/t1").onSnapshot((snap) => seen.push(snap));
    const sub = await s.next("db.subscribe");
    expect(sub.params).toEqual({ sid: expect.any(Number), target: { kind: "doc", path: "tasks/t1" } });
    const sid = sub.params.sid as number;

    s.snapshot(sid, [doc("tasks/t1", { n: 1, keep: true }, 2)], { fromCache: true, hasPendingWrites: false });
    await tick();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.data()).toEqual({ n: 1, keep: true });
    expect(seen[0]!.metadata).toEqual({ fromCache: true, hasPendingWrites: false });

    // A write shows once the shell posts it as pending (it applies it to its cache at once); rt adds nothing itself.
    void db.doc("tasks/t1").update({ n: 2 });
    await tick();
    expect(s.all("db.write")).toHaveLength(1);
    expect(seen).toHaveLength(1);
    s.snapshot(sid, [doc("tasks/t1", { n: 2, keep: true }, 2, true)], { fromCache: false, hasPendingWrites: true });
    await tick();
    expect(seen.at(-1)!.data()).toEqual({ n: 2, keep: true });
    expect(seen.at(-1)!.version).toBe(2);
    expect(seen.at(-1)!.metadata.hasPendingWrites).toBe(true);
    expect(Object.isFrozen(seen.at(-1)!.data())).toBe(true);

    stop();
    stop();
    await tick();
    expect(s.all("db.unsubscribe").map((r) => r.params)).toEqual([{ sid }]);
    const count = seen.length;
    s.snapshot(sid, [doc("tasks/t1", { n: 3 }, 3)]);
    await tick();
    expect(seen).toHaveLength(count);
  });

  it("query: subscribes with the whole query and shows the shell's result as it comes, in its order", async () => {
    const s = open();
    const db = await getDb(s);
    const seen: Page.QuerySnapshot[] = [];
    const query = db.collection("tasks").where("done", "==", false).orderBy("at", "desc").limit(3);
    query.onSnapshot((snap) => seen.push(snap));
    const sub = await s.next("db.subscribe");
    expect(sub.params.target).toEqual({
      kind: "query",
      query: {
        collection: "tasks",
        where: [{ field: "done", op: "==", value: false }],
        orderBy: { field: "at", dir: "desc" },
        limit: 3,
      },
    });
    s.snapshot(
      sub.params.sid,
      [
        doc("tasks/c", { done: false, at: 3 }),
        doc("tasks/n", { done: false, at: 2 }, 0, true),
        doc("tasks/sub/x/y", { done: false, at: 7 }) as BridgeDoc, // not a direct child: never shown
      ],
      { fromCache: false, hasPendingWrites: true },
    );
    await tick();
    expect(seen.at(-1)!.docs.map((d) => d.id)).toEqual(["c", "n"]);
    expect(seen.at(-1)!.metadata).toEqual({ fromCache: false, hasPendingWrites: true });
    expect(seen.at(-1)!.docs[1]!.metadata.hasPendingWrites).toBe(true);
  });

  it("a conflict rejects with KartkaError carrying the server's document", async () => {
    const s = open();
    const db = await getDb(s);
    const p = db.doc("tasks/t1").set({ n: 99 }, { ifVersion: 1 });
    const w = await s.next("db.write");
    expect(w.params.ops).toEqual([{ op: "set", path: "tasks/t1", data: { n: 99 }, ifVersion: 1 }]);
    s.fail(w.id, "conflict", { path: "tasks/t1", current: doc("tasks/t1", { n: 5 }, 5) });
    const err = (await p.catch((e: unknown) => e)) as Page.KartkaError;
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("conflict");
    expect(err.current?.version).toBe(5);
    expect(err.current?.data()).toEqual({ n: 5 });

    const p2 = db.doc("tasks/gone").delete({ ifVersion: 2 });
    const w2 = await s.next("db.write");
    s.fail(w2.id, "conflict", { path: "tasks/gone", current: null });
    const err2 = (await p2.catch((e: unknown) => e)) as Page.KartkaError;
    expect([err2.current?.exists, err2.current?.version]).toEqual([false, 0]);
  });

  it("calls error at most once and then stops", async () => {
    const s = open();
    const db = await getDb(s);
    const next = vi.fn();
    const error = vi.fn();
    const stop = db.collection("tasks").onSnapshot(next, error);
    const sub = await s.next("db.subscribe");
    const sid = sub.params.sid as number;
    s.snapshot(sid, []);
    await tick();
    expect(next).toHaveBeenCalledTimes(1);
    s.post({ jsonrpc: "2.0", method: "db.snapshot", params: { sid, error: "revoked" } });
    s.post({ jsonrpc: "2.0", method: "db.snapshot", params: { sid, error: "revoked" } });
    s.snapshot(sid, [doc("tasks/a", {})]);
    await tick();
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]![0]).toMatchObject({ code: "revoked", name: "KartkaError" });
    expect(next).toHaveBeenCalledTimes(1);
    stop(); // dead already: no unsubscribe call
    await tick();
    expect(s.all("db.unsubscribe")).toEqual([]);
  });

  it("reports a refused subscribe through error", async () => {
    const s = open("data", ["db.subscribe"]);
    const db = await getDb(s);
    const error = vi.fn();
    db.doc("tasks/t1").onSnapshot(() => {}, error);
    const sub = await s.next("db.subscribe");
    s.fail(sub.id, "invalid");
    await tick();
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ code: "invalid" }));
  });

  it("keeps delivering to other listeners when one throws", async () => {
    const s = open();
    const db = await getDb(s);
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const good = vi.fn();
    db.doc("tasks/t1").onSnapshot(() => {
      throw new Error("page bug");
    });
    db.doc("tasks/t1").onSnapshot(good);
    const a = await s.next("db.subscribe");
    const b = await s.next("db.subscribe");
    s.snapshot(a.params.sid, []);
    s.snapshot(b.params.sid, []);
    await tick();
    expect(good).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("errors", () => {
  it("maps shell errors to KartkaError codes", async () => {
    const s = open("view");
    const db = await getDb(s);
    const p = db.doc("tasks/t1").update({ a: 1 });
    const w = await s.next("db.write");
    s.fail(w.id, "forbidden");
    await expect(p).rejects.toMatchObject({ code: "forbidden", name: "KartkaError" });

    const g = db.doc("tasks/t1").get();
    const r = await s.next("db.get");
    // A standard JSON-RPC error means a bug in rt or the shell: the page sees `invalid`.
    s.post({ jsonrpc: "2.0", id: r.id, error: { code: -32602, message: "bad params" } });
    await expect(g).rejects.toMatchObject({ code: "invalid", message: "bad params" });

    const q = db.collection("tasks").get();
    const r2 = await s.next("db.query");
    s.fail(r2.id, "rate_limited");
    await expect(q).rejects.toMatchObject({ code: "rate_limited" });
  });
});

describe("storage (kv)", () => {
  it("maps to kv/<key> documents with { value }", async () => {
    const s = open();
    const kv = (await s.rt.kartka.use("storage"))!;
    const pSet = kv.set("theme", { dark: true });
    const w = await s.next("db.write");
    expect(w.params.ops).toEqual([{ op: "set", path: "kv/theme", data: { value: { dark: true } } }]);
    s.reply(w.id, { results: [] });
    await pSet;

    const pGet = kv.get("theme");
    const g = await s.next("db.get");
    expect(g.params).toEqual({ path: "kv/theme" });
    s.reply(g.id, { doc: doc("kv/theme", { value: { dark: true } }), metadata: META });
    const v = await pGet;
    expect(v).toEqual({ dark: true });
    expect(Object.isFrozen(v)).toBe(false);

    const pMissing = kv.get("nope");
    const g2 = await s.next("db.get");
    s.reply(g2.id, { doc: null, metadata: META });
    expect(await pMissing).toBeUndefined();

    const pDel = kv.delete("theme");
    const d = await s.next("db.write");
    expect(d.params.ops).toEqual([{ op: "delete", path: "kv/theme" }]);
    s.reply(d.id, { results: [] });
    await pDel;

    const pList = kv.list("t");
    const l = await s.next("db.query");
    expect(l.params).toEqual({ collection: "kv" });
    s.reply(l.id, {
      docs: [doc("kv/zeta", { value: 1 }), doc("kv/theme", { value: 1 }), doc("kv/tab", { value: 2 })],
      metadata: META,
    });
    expect(await pList).toEqual(["tab", "theme"]);

    await expect(kv.get("bad key")).rejects.toMatchObject({ code: "invalid" });
    await expect(kv.set("a/b", 1)).rejects.toMatchObject({ code: "invalid" });
  });
});
