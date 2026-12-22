// The real page runtime (rt) against the real shell (src/shell/app.ts) over one bridge, with only the socket and
// the frame faked. Each side's own tests use a fake of the other; this checks that they agree: query results
// evaluated by the shell, writes joined and paced by the shell under the DO's limits, conflict rollback, frame swaps
// that lose nothing, and the local map (with rt's localStorage items) surviving a reload and a second tab.
import type { Page as PageApi } from "@kartka/proto";
import { RATE_WINDOW_MS, type ClientMessage, type WriteMessage } from "@kartka/proto/ws";
import { WRITE_COALESCE_MS, WRITES_PER_SECOND_MAX, type DocSnapshot } from "@kartka/proto/data";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";
import { LOCAL_NAME_PREFIX, type DbSnapshotParams, type ShellToPage } from "@kartka/proto/bridge";
import { LS_KEY } from "../../src/rt/local.ts";
import { FakeMessageChannel, harness, ID, tick, welcome, type FakeSocket, type Harness } from "./shell-fakes.ts";

const NOW = Date.UTC(2026, 11, 20, 12);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
});

let runtimes: Runtime[] = [];
afterEach(() => {
  for (const r of runtimes) r.stop();
  runtimes = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const snap = (path: string, data: Record<string, unknown>, v = 1, seq = 1): DocSnapshot =>
  ({ path, id: path.slice(path.lastIndexOf("/") + 1), data, v, seq }) as DocSnapshot;

/** What the shell posted to each attached page, by its runtime. */
const received = new Map<Runtime, ShellToPage[]>();

/**
 * Starts rt in this window as the page inside the shell's current frame: rt's hello goes to the shell as if from
 * the frame's window, and the port the shell hands back is delivered to rt as if from its parent.
 */
async function attachPage(h: Harness): Promise<Runtime> {
  const frame = h.frame();
  const parent = {
    postMessage: (data: unknown) => h.shell.onWindowMessage({ source: frame.window, data }),
  };
  const before = frame.window.posted.length;
  const rt = startRuntime(parent as unknown as Window, 60_000);
  runtimes.push(rt);
  const handed = frame.window.posted[before];
  if (!handed) throw new Error("the shell answered rt's hello with no port");
  window.dispatchEvent(
    new MessageEvent("message", {
      data: handed.message,
      source: parent as unknown as Window,
      ports: handed.transfer as unknown as MessagePort[],
    }),
  );
  // Record what reaches rt over the port it now holds.
  const port = handed.transfer[0] as unknown as { onmessage: ((e: { data: unknown }) => void) | null };
  const log: ShellToPage[] = [];
  const deliver = port.onmessage;
  port.onmessage = (e) => {
    log.push(e.data as ShellToPage);
    deliver?.(e);
  };
  received.set(rt, log);
  await settle();
  return rt;
}

function snapshotsTo(rt: Runtime): DbSnapshotParams[] {
  return (received.get(rt) ?? []).flatMap((m) => ("method" in m && m.method === "db.snapshot" ? [m.params as DbSnapshotParams] : []));
}

async function settle(): Promise<void> {
  await tick(60);
}

function writes(s: FakeSocket): WriteMessage[] {
  return s.messages().filter((m: ClientMessage): m is WriteMessage => m.t === "write");
}

async function dbOf(rt: Runtime): Promise<PageApi.Db> {
  const db = await rt.kartka.use("db");
  if (db === null) throw new Error("no db");
  return db;
}

describe("rt + shell over the real bridge", () => {
  it("a query listener gets only its result: the shell filters, orders and limits, rt shows what comes", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect({
      seq: 3,
      docs: [
        snap("tasks/a", { title: "A", done: false, at: 3 }, 1, 1),
        snap("tasks/b", { title: "B", done: true, at: 1 }, 1, 2),
        snap("tasks/c", { title: "C", done: false, at: 2 }, 1, 3),
        snap("tasks/c/notes/n1", { text: "nested" }, 1, 3),
      ],
    });
    const rt = await attachPage(h);
    expect(await rt.kartka.me()).toEqual({ level: "data", person: "Alice" });
    const db = await dbOf(rt);

    const seen: string[][] = [];
    db.collection("tasks")
      .where("done", "==", false)
      .orderBy("at", "asc")
      .limit(2)
      .onSnapshot((q) => seen.push(q.docs.map((d) => d.id)));
    await settle();
    expect(seen.at(-1)).toEqual(["c", "a"]);
    const posted = (): string[] => {
      const last = snapshotsTo(rt).at(-1);
      return last === undefined || last.error !== undefined ? [] : last.docs.map((d) => d.path);
    };
    expect(posted()).toEqual(["tasks/c", "tasks/a"]);

    // A change from another client arrives as `changes`; the shell runs the query again.
    s.recv({ t: "changes", seq: 4, docs: [snap("tasks/d", { title: "D", done: false, at: 0 }, 1, 4)] });
    await settle();
    expect(seen.at(-1)).toEqual(["d", "c"]);
    s.recv({ t: "changes", seq: 5, docs: [{ ...snap("tasks/d", {}, 2, 5), deleted: true } as DocSnapshot] });
    await settle();
    expect(seen.at(-1)).toEqual(["c", "a"]);
    expect(posted()).toEqual(["tasks/c", "tasks/a"]);

    // A pending write moves a document into the result before any answer.
    void db.doc("tasks/b").update({ done: false });
    await settle();
    expect(seen.at(-1)).toEqual(["b", "c"]);

    // get() matches the listener.
    const got = await db.collection("tasks").where("done", "==", false).orderBy("at", "asc").limit(2).get();
    expect(got.docs.map((d) => d.id)).toEqual(["b", "c"]);
  });

  it("25 writes in one tick reach the socket within the DO's write limit, and all resolve on ack", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect({ docs: [], seq: 0 });
    const rt = await attachPage(h);
    const db = await dbOf(rt);

    const done = Array.from({ length: 25 }, (_, i) => db.doc(`tasks/t${i}`).set({ n: i }));
    await settle();
    // The shell holds each for the coalescing window, then sends one write per document.
    expect(writes(s)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    await settle();
    // No more unanswered writes than the DO allows in one window, however long the answers take.
    expect(writes(s)).toHaveLength(WRITES_PER_SECOND_MAX);
    await vi.advanceTimersByTimeAsync(5 * RATE_WINDOW_MS);
    expect(writes(s)).toHaveLength(WRITES_PER_SECOND_MAX);
    let seq = 0;
    const ack = (w: WriteMessage): void => s.recv({ t: "ack", rid: w.rid, results: w.ops.map((op) => ({ path: op.path, v: 1, seq: ++seq })) });
    for (const w of writes(s).slice(0, 5)) ack(w);
    await vi.advanceTimersByTimeAsync(RATE_WINDOW_MS);
    await settle();
    expect(writes(s)).toHaveLength(25);
    // Each write goes once, in order, one document each.
    expect(writes(s).map((w) => w.ops[0]?.path)).toEqual(Array.from({ length: 25 }, (_, i) => `tasks/t${i}`));

    for (const w of writes(s).slice(5)) ack(w);
    await settle();
    await expect(Promise.all(done)).resolves.toHaveLength(25);
  });

  it("quick edits to one document leave rt at once and reach the socket as one write", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect({ seq: 1, docs: [snap("notes/n1", { text: "" }, 1, 1)] });
    const rt = await attachPage(h);
    const db = await dbOf(rt);
    const shown: unknown[] = [];
    db.doc("notes/n1").onSnapshot((d) => shown.push(d.data()?.["text"]));
    await settle();
    const done = ["h", "he", "hel"].map((text) => db.doc("notes/n1").update({ text }));
    await settle();
    expect(shown.at(-1)).toBe("hel");
    expect(h.shell.cache.outbox).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
    expect(writes(s).map((w) => w.ops)).toEqual([[{ op: "update", path: "notes/n1", data: { text: "hel" } }]]);
    s.recv({ t: "ack", rid: writes(s)[0]!.rid, results: [{ path: "notes/n1", v: 2, seq: 2 }] });
    await settle();
    await expect(Promise.all(done)).resolves.toHaveLength(3);
  });

  it("a conflicting write rejects with KartkaError and the page sees the server's document again", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect({ seq: 5, docs: [snap("tasks/t1", { title: "Bread", done: false }, 2, 5)] });
    const rt = await attachPage(h);
    const db = await dbOf(rt);

    const views: unknown[] = [];
    db.doc("tasks/t1").onSnapshot((d) => views.push(d.data()));
    await settle();
    expect(views.at(-1)).toEqual({ title: "Bread", done: false });

    const p = db.doc("tasks/t1").update({ done: true }, { ifVersion: 2 });
    const caught = p.catch((e: unknown) => e);
    await settle();
    expect(views.at(-1)).toEqual({ title: "Bread", done: true });
    const w = writes(s).at(-1);
    if (!w) throw new Error("no write sent");
    expect(w.ops).toEqual([{ op: "update", path: "tasks/t1", data: { done: true }, ifVersion: 2 }]);

    const current = snap("tasks/t1", { title: "Milk", done: false }, 3, 6);
    s.recv({ t: "ack", rid: w.rid, error: "conflict", path: "tasks/t1", current });
    await settle();
    const err = (await caught) as { name: string; code: string; current?: { data(): unknown; version: number } };
    expect(err.name).toBe("KartkaError");
    expect(err.code).toBe("conflict");
    expect(err.current?.data()).toEqual({ title: "Milk", done: false });
    expect(err.current?.version).toBe(3);
    expect(views.at(-1)).toEqual({ title: "Milk", done: false });
  });

  it("the local map, with rt's localStorage items, is saved by the shell and loaded on the next page load", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    const rt = await attachPage(h);
    const local = await rt.kartka.use("local");
    if (local === null) throw new Error("no local");
    const saved = local.set("filter", "done");
    window.localStorage.setItem("theme", "dark");
    await settle();
    await saved;
    const stored = JSON.parse(h.storage.get(`art:local:${ID}`) ?? "null") as Record<string, unknown>;
    expect(stored).toEqual({ filter: "done", [LS_KEY]: { theme: "dark" } });
    rt.stop();
    runtimes = [];

    // The page reloads in the same frame: a new rt, a new hello, the same shell.
    window.localStorage.clear();
    const again = await attachPage(h);
    const local2 = await again.kartka.use("local");
    expect(local2?.get("filter")).toBe("done");
    expect(local2?.keys()).toEqual(["filter"]);
    expect(window.localStorage.getItem("theme")).toBe("dark");
  });

  it("a fresh frame is named with the stored map, in the form rt reads at parse time", async () => {
    const h = harness();
    h.storage.set(`art:local:${ID}`, JSON.stringify({ filter: "done", [LS_KEY]: { theme: "dark" } }));
    h.shell.start();
    h.connect();
    expect(h.frame().name).toBe(`${LOCAL_NAME_PREFIX}${ID}:${JSON.stringify({ filter: "done", [LS_KEY]: { theme: "dark" } })}`);

    // rt in a frame at the u.kartka address of this artifact reads it before any port exists.
    history.replaceState(null, "", `/${ID}/ct1/v1-aaaaaaaa/index.html`);
    window.name = h.frame().name;
    const rt = startRuntime({ postMessage: () => {} } as unknown as Window, 60_000);
    runtimes.push(rt);
    expect(window.localStorage.getItem("theme")).toBe("dark");
    window.name = "";
    history.replaceState(null, "", "/");
  });

  it("a view link gets no files and its writes are refused locally by the shell", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect(welcome({ level: "view", person: "Bob" }));
    const rt = await attachPage(h);
    expect(await rt.kartka.use("files")).toBeNull();
    const db = await dbOf(rt);
    const p = db.doc("tasks/t1").update({ done: true }).catch((e: unknown) => e);
    await settle();
    expect(((await p) as { code: string }).code).toBe("forbidden");
    expect(writes(s)).toHaveLength(0);
  });

  it("two tabs of one artifact keep each other's keys and localStorage items", async () => {
    const storage = new Map<string, string>();
    const tab = async (): Promise<{ h: Harness; rt: Runtime; ls: Storage; local: PageApi.LocalStore }> => {
      const h = harness({}, storage);
      h.shell.start();
      h.connect();
      const rt = await attachPage(h);
      const local = await rt.kartka.use("local");
      if (local === null) throw new Error("no local");
      return { h, rt, ls: window.localStorage, local };
    };
    const a = await tab();
    const b = await tab(); // loaded before A wrote anything
    a.ls.setItem("draft", "hello");
    await a.local.set("filter", "done");
    b.ls.setItem("sort", "asc");
    await b.local.set("theme", "dark");
    await settle();
    expect(JSON.parse(storage.get(`art:local:${ID}`) ?? "null")).toEqual({
      filter: "done",
      theme: "dark",
      [LS_KEY]: { draft: "hello", sort: "asc" },
    });
    // B removes only what B removed.
    b.ls.removeItem("sort");
    await settle();
    expect(JSON.parse(storage.get(`art:local:${ID}`) ?? "null")[LS_KEY]).toEqual({ draft: "hello" });
  });
});

describe("frame swap loses no write: the shell holds them all", () => {
  for (const trigger of ["reload", "ct"] as const) {
    it(`an update typed under WRITE_COALESCE_MS before a ${trigger} reaches the socket; the new frame does not wait`, async () => {
      const h = harness();
      h.shell.start();
      const s = h.connect({ seq: 1, docs: [snap("tasks/t1", { title: "old" }, 1, 1)] });
      const rt = await attachPage(h);
      const db = await dbOf(rt);
      let settled = "pending";
      db.doc("tasks/t1")
        .update({ title: "typed by the user" })
        .then(() => (settled = "resolved"));
      await tick(10);
      await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS / 3);
      if (trigger === "reload") s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * 3600_000 });
      else {
        // A `ct` answer swaps the frame when its token is near expiry, which is when the shell asks for one.
        vi.setSystemTime(NOW + 23.5 * 3600_000);
        s.recv({ t: "ct", ct: "ct2", exp: NOW + 47 * 3600_000, rev: "v1-aaaaaaaa" as never });
      }
      await settle();
      expect(h.frames).toHaveLength(2);
      expect(h.frames[0]?.removed).toBe(true);
      // The write left rt when it was made; the shell sends it when its window ends.
      expect(writes(s)).toEqual([]);
      await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
      expect(writes(s).map((w) => w.ops)).toEqual([[{ op: "update", path: "tasks/t1", data: { title: "typed by the user" } }]]);
      const w = writes(s)[0];
      s.recv({ t: "ack", rid: w?.rid ?? -1, results: [{ path: "tasks/t1", v: 2, seq: 2 }] });
      await settle();
      expect(h.shell.cache.outbox).toEqual([]);
      // The old page's promise has nobody left to answer it; what matters is the server got the write.
      expect(settled).toBe("pending");
    });
  }
});
