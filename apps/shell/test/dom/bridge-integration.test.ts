// The real page runtime (rt) against the real shell (src/client/shell.ts) over one bridge, with only the socket and
// the frame faked. Each side's own tests use a fake of the other; this checks that they agree: query results
// evaluated by the shell, writes joined and paced by the shell under the DO's limits, conflict rollback, frame swaps
// that lose nothing, and the page's Web Storage surviving a new version and a second tab (B24). Last, the
// guide's own rows examples run here as a page, and the README shows the same listener (decision 115).
import type * as PageApi from "@kartka/proto/page-api";
import { type ClientMessage, type WriteMessage } from "@kartka/proto/ws";
import { RATE_WINDOW_MS } from "@kartka/proto/pacing";
import { WRITE_COALESCE_MS, WRITES_PER_SECOND_MAX, type DocSnapshot } from "@kartka/proto/data";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";
import { type DbSnapshotParams, type ShellToPage } from "@kartka/proto/bridge";
import { STORAGE_NAME_PREFIX } from "@kartka/proto/storage";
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
  window.name = "";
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
  return (received.get(rt) ?? []).flatMap((m) =>
    "method" in m && m.method === "db.snapshot" ? [m.params as DbSnapshotParams] : [],
  );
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
    const ack = (w: WriteMessage): void =>
      s.recv({ t: "ack", rid: w.rid, results: w.ops.map((op) => ({ path: op.path, v: 1, seq: ++seq })) });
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

  it("localStorage and sessionStorage are kept by the shell and name the frame of the next version, which reads them at parse time", async () => {
    const h = harness();
    h.storage.set("art:local:" + ID, "{}"); // an older shell's: nobody reads it
    h.shell.start();
    const s = h.connect();
    expect(h.frame().name).toBe(`${STORAGE_NAME_PREFIX}${ID}:{"local":{},"session":{}}`);
    window.name = h.frame().name;
    await attachPage(h);
    localStorage.setItem("theme", "dark");
    localStorage.setItem("__proto__", "p");
    sessionStorage.setItem("tab", "2");
    await settle();
    expect(JSON.parse(h.storage.get(`kartka:${ID}`) ?? "null")).toEqual(JSON.parse('{"theme":"dark","__proto__":"p"}'));
    expect(JSON.parse(h.session.get(`kartka:${ID}`) ?? "null")).toEqual({ tab: "2" });

    // A new version: a new frame, named with both, as rt reads it before any port exists.
    s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * 3600_000 });
    await settle();
    expect(h.frames).toHaveLength(2);
    expect(h.frame().name).toBe(
      `${STORAGE_NAME_PREFIX}${ID}:{"local":{"theme":"dark","__proto__":"p"},"session":{"tab":"2"}}`,
    );
    window.name = h.frame().name;
    const rt = startRuntime({ postMessage: () => {} } as unknown as Window, 60_000);
    runtimes.push(rt);
    expect([localStorage.getItem("theme"), localStorage.getItem("__proto__"), sessionStorage.getItem("tab")]).toEqual([
      "dark",
      "p",
      "2",
    ]);
  });

  it("a view link gets no files and its writes are refused locally by the shell", async () => {
    const h = harness();
    h.shell.start();
    const s = h.connect(welcome({ level: "view", person: "Bob" }));
    const rt = await attachPage(h);
    expect(await rt.kartka.use("files")).toBeNull();
    const db = await dbOf(rt);
    const p = db
      .doc("tasks/t1")
      .update({ done: true })
      .catch((e: unknown) => e);
    await settle();
    expect(((await p) as { code: string }).code).toBe("forbidden");
    expect(writes(s)).toHaveLength(0);
  });

  it("two tabs of one page keep each other's items, and each page gets the other's changes as the storage event", async () => {
    const storage = new Map<string, string>();
    const tab = async (): Promise<{ ls: Storage; events: string[] }> => {
      const h = harness({}, storage);
      h.shell.start();
      h.connect();
      window.name = h.frame().name;
      await attachPage(h);
      const ls = window.localStorage;
      const events: string[] = [];
      // One window holds both pages here: each takes the events of its own Storage.
      const on = (e: StorageEvent): void =>
        void (e.storageArea === ls && events.push(`${e.key}:${e.oldValue}>${e.newValue}`));
      window.addEventListener("storage", on);
      onTestFinished(() => window.removeEventListener("storage", on));
      return { ls, events };
    };
    const a = await tab();
    const b = await tab(); // loaded before A wrote anything
    a.ls.setItem("draft", "hello");
    b.ls.setItem("sort", "asc");
    await settle();
    expect(JSON.parse(storage.get(`kartka:${ID}`) ?? "null")).toEqual({ draft: "hello", sort: "asc" });
    expect([a.ls.getItem("sort"), b.ls.getItem("draft")]).toEqual(["asc", "hello"]);
    expect([a.events, b.events]).toEqual([["sort:null>asc"], ["draft:null>hello"]]);
    // B removes only what B removed; sessionStorage stays each tab's own.
    b.ls.removeItem("sort");
    await settle();
    expect(JSON.parse(storage.get(`kartka:${ID}`) ?? "null")).toEqual({ draft: "hello" });
    expect(a.ls.getItem("sort")).toBeNull();
    expect(a.events).toEqual(["sort:null>asc", "sort:asc>null"]);
    expect(b.events).toEqual(["draft:null>hello"]);
  });
});

describe("frame swap loses no write: the shell holds them all", () => {
  for (const trigger of ["reload", "ct"] as const) {
    it(`an update typed under WRITE_COALESCE_MS before a ${trigger} reaches the socket; the new frame waits on top`, async () => {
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
      if (trigger === "reload")
        s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * 3600_000 });
      else {
        // A `ct` answer swaps the frame when its token is near expiry, which is when the shell asks for one.
        vi.setSystemTime(NOW + 23.5 * 3600_000);
        s.recv({ t: "ct", ct: "ct2", exp: NOW + 47 * 3600_000, rev: "v1-aaaaaaaa" as never });
      }
      await settle();
      expect(h.frames).toHaveLength(2);
      expect([h.frames[0]?.removed, h.frame().waiting]).toEqual([false, true]);
      // The write left rt when it was made; the shell sends it when its window ends.
      expect(writes(s)).toEqual([]);
      await vi.advanceTimersByTimeAsync(WRITE_COALESCE_MS);
      expect(writes(s).map((w) => w.ops)).toEqual([
        [{ op: "update", path: "tasks/t1", data: { title: "typed by the user" } }],
      ]);
      const w = writes(s)[0];
      s.recv({ t: "ack", rid: w?.rid ?? -1, results: [{ path: "tasks/t1", v: 2, seq: 2 }] });
      await settle();
      expect(h.shell.cache.outbox).toEqual([]);
      // The old page's promise has nobody left to answer it; what matters is the server got the write.
      expect(settled).toBe("pending");
    });
  }
});

/**
 * A guide text as the `guide` tool sends it (decision 115), so the tests run what agents copy, not a copy of it. The
 * path is computed, so tsc does not follow it: guide.ts is Worker code, and this project has no Workers types
 * (CODEMAP 2, "Typed stubs"). vitest.config.ts stubs its `cloudflare:workers` import.
 */
async function guideText(topic?: "nav"): Promise<string> {
  const path = decodeURIComponent(new URL("../../../core/src/mcp/guide.ts", import.meta.url).pathname);
  const guide = (await import(/* @vite-ignore */ path)) as { guideText: (topic?: string) => string };
  return guide.guideText(topic);
}

/** The listener statement of the base's "Page runtime" example: from the line that starts "db.collection(" to "});". */
async function baseListener(): Promise<string> {
  const base = await guideText();
  const runtime = base.slice(base.indexOf("## Page runtime"));
  const open = runtime.indexOf("```js\n") + "```js\n".length;
  const fence = runtime.slice(open, runtime.indexOf("\n```", open));
  return /^db\.collection\(.*\.onSnapshot\([\s\S]*?^\}\);$/m.exec(fence)?.[0] ?? "";
}

/** The rows example at the end of the topic `nav` (after "when data changes:"), as the body of the base's listener. */
async function navListener(): Promise<string> {
  const nav = await guideText("nav");
  const at = nav.indexOf("when data changes:\n");
  const body = at < 0 ? "" : nav.slice(at + "when data changes:\n".length);
  return `db.collection("tasks").where("done", "==", false).orderBy("at").onSnapshot((snap) => {\n${body}\n});`;
}

describe("the guide's examples as a page (decision 115)", () => {
  // The README's runtime example is the public entry point: it shows the same listener as the base, line for line.
  it("README.md shows the listener of the base's example", async () => {
    const path = decodeURIComponent(new URL("../../../../README.md", import.meta.url).pathname);
    const readme = ((await import(/* @vite-ignore */ `${path}?raw`)) as { default: string }).default;
    const listener = await baseListener();
    expect(listener).toContain(".onSnapshot((snap) => {");
    expect(readme).toContain(listener);
    expect(readme).not.toContain("replaceChildren");
  });

  for (const [name, cut] of [
    ["the base's Page runtime example", baseListener],
    ["the rows example of the topic nav", navListener],
  ] as const) {
    it(`${name} updates rows in place by id: a row keeps its element and its focus, gone rows go, the order follows the query`, async () => {
      const listener = await cut();
      expect(listener).toContain("list.insertBefore(li, list.children[k])");
      expect(listener).not.toMatch(/replaceChildren|innerHTML|querySelector/);
      const h = harness();
      h.shell.start();
      const s = h.connect({
        seq: 3,
        docs: [
          snap("tasks/a", { title: "A", done: false, at: 1 }, 1, 1),
          snap("tasks/b", { title: "B", done: false, at: 2 }, 1, 2),
          snap("tasks/c", { title: "C", done: false, at: 3 }, 1, 3),
          snap("tasks/x", { title: "X", done: true, at: 4 }, 1, 3),
        ],
      });
      const rt = await attachPage(h);
      const db = await dbOf(rt);
      const list = document.body.appendChild(document.createElement("ul"));
      onTestFinished(() => list.remove());
      // The page's own script: `db` and `list` are the names that the example uses.
      new Function("db", "list", listener)(db, list);
      await settle();
      const rows = (): string[] => [...list.children].map((li) => `${li.id} ${li.textContent}`);
      expect(rows()).toEqual(["t-a A", "t-b B", "t-c C"]);
      // A person is on row c. A rebuild, or a move of c, takes the focus away (happy-dom blurs as browsers do).
      const c = list.children[2] as HTMLElement;
      c.tabIndex = 0;
      c.focus();
      const kept = (): void => {
        expect(list.querySelector("#t-c")).toBe(c);
        expect(document.activeElement).toBe(c);
      };

      // An earlier row leaves the query (another person ticks it): the rows after it stay where they are.
      s.recv({ t: "changes", seq: 4, docs: [snap("tasks/a", { title: "A", done: true, at: 1 }, 2, 4)] });
      await settle();
      expect(rows()).toEqual(["t-b B", "t-c C"]);
      kept();

      // A new document sorts first, a deleted one goes, and row c gets its new text in the same element.
      s.recv({
        t: "changes",
        seq: 5,
        docs: [
          snap("tasks/d", { title: "D", done: false, at: 0 }, 1, 5),
          { ...snap("tasks/b", {}, 2, 5), deleted: true } as DocSnapshot,
          snap("tasks/c", { title: "C, edited", done: false, at: 3 }, 2, 5),
        ],
      });
      await settle();
      expect(rows()).toEqual(["t-d D", "t-c C, edited"]);
      kept();

      // This page's own write (pending in the shell) brings x in first, and d moves last: the rows follow the query.
      // A reorder may move a row, so only the elements are checked here.
      void db.doc("tasks/x").update({ done: false, at: -1 });
      s.recv({ t: "changes", seq: 6, docs: [snap("tasks/d", { title: "D", done: false, at: 9 }, 2, 6)] });
      await settle();
      expect(rows()).toEqual(["t-x X", "t-c C, edited", "t-d D"]);
      expect(list.querySelector("#t-c")).toBe(c);
      expect(list.children).toHaveLength(3);
    });
  }
});
