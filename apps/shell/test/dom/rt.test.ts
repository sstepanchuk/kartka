// rt under happy-dom: handshake, globals, Web Storage, links, frame height, files, bundle.
import type * as Page from "@kartka/proto/page-api";
import { BRIDGE_VERSION } from "@kartka/proto/bridge";
import { STORAGE_MAX_BYTES, STORAGE_NAME_PREFIX as NAME_PREFIX } from "@kartka/proto/storage";
import { FILE_MAX_BYTES, IMAGE_MAX_PX } from "@kartka/proto/data";
import { afterEach, describe, expect, inject, it, vi } from "vitest";
import rtSource from "../../../core/src/generated/rt.gen.ts";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";
import { ORIGIN } from "@kartka/site/hosts";

declare module "vitest" {
  /** From vitest.config.ts: the rt pin of the one pin table (scripts/build/sizes.ts SIZE_PINS.rt.limit). */
  export interface ProvidedContext {
    rtPin: number;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Fake shell (same shape as in rt-db.test.ts)

// Test boundary: requests are structured clones from rt, read field by field in assertions.
type Req = { jsonrpc: "2.0"; id: number; method: string; params?: any };

class FakePort {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  peer: FakePort | null = null;
  postMessage(data: unknown): void {
    const peer = this.peer;
    if (peer === null) return;
    // What a real port does, except for uploads: happy-dom Blobs clone into plain objects.
    const upload = (data as { method?: unknown }).method === "files.upload";
    const copy = upload ? data : structuredClone(data);
    void Promise.resolve().then(() => peer.onmessage?.({ data: copy }));
  }
  start(): void {}
  close(): void {}
}

const tick = async (n = 10): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

type Opts = { level?: Page.Level; manual?: string[]; deliver?: boolean };

function shellPair(o: Opts = {}) {
  const page = new FakePort();
  const shell = new FakePort();
  page.peer = shell;
  shell.peer = page;
  const reqs: Req[] = [];
  const reply = (id: number, result: unknown): void => shell.postMessage({ jsonrpc: "2.0", id, result });
  const auto: Record<string, () => unknown> = {
    me: () => ({ level: o.level ?? "data", person: "Alice" }),
    "storage.set": () => null,
    "link.open": () => null,
    "ui.resize": () => null,
  };
  shell.onmessage = ({ data }) => {
    const r = data as Req;
    reqs.push(r);
    const a = o.manual?.includes(r.method) ? undefined : auto[r.method];
    if (a !== undefined) reply(r.id, a());
  };
  const fail = (id: number, code: string): void =>
    shell.postMessage({ jsonrpc: "2.0", id, error: { code: -32000, message: code, data: { code } } });
  const notify = (method: string, params: unknown): void => shell.postMessage({ jsonrpc: "2.0", method, params });
  return { page, reqs, reply, fail, notify, all: (m: string) => reqs.filter((r) => r.method === m) };
}

function portEvent(
  source: unknown,
  port: FakePort | null,
  data: unknown = { kartka: "port", v: BRIDGE_VERSION },
): MessageEvent {
  return new MessageEvent("message", {
    data,
    source: source as Window,
    ports: port === null ? [] : [port as unknown as MessagePort],
  });
}

let runtimes: Runtime[] = [];
function start(parent: unknown, timeoutMs = 60_000): Runtime {
  const rt = startRuntime(parent as Window | null, timeoutMs);
  runtimes.push(rt);
  return rt;
}

function connect(o: Opts = {}) {
  const parent = { postMessage: vi.fn() };
  const rt = start(parent);
  const s = shellPair(o);
  window.dispatchEvent(portEvent(parent, s.page));
  return { ...s, rt, parent };
}

afterEach(() => {
  for (const rt of runtimes) rt.stop();
  runtimes = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  history.replaceState(null, "", "/");
  window.name = "";
});

// ---------------------------------------------------------------------------------------------------------

describe("entry and globals", () => {
  it("rt.ts greets the parent with targetOrigin '*' and sets kartka and claude", async () => {
    const parent = { postMessage: vi.fn() };
    Object.defineProperty(window, "parent", { value: parent, configurable: true });
    // The entry's runtime has no stop: its window listeners go after the test, so that later tests see one rt.
    const added: Parameters<typeof window.addEventListener>[] = [];
    const real = window.addEventListener.bind(window);
    const add = vi.spyOn(window, "addEventListener").mockImplementation((...a) => {
      added.push(a);
      real(...a);
    });
    try {
      vi.resetModules();
      await import("../../src/rt.ts");
      expect(parent.postMessage).toHaveBeenCalledWith({ kartka: "hello", v: BRIDGE_VERSION }, "*");
      expect(window.claude.use).toBe(window.kartka.use);
      // No alias under the old working name: only `kartka` and the Claude compatibility (decision 50).
      expect(Object.hasOwn(window, "ar" + "t")).toBe(false);
    } finally {
      add.mockRestore();
      for (const a of added) window.removeEventListener(...a);
      delete (window as unknown as Record<string, unknown>)["parent"];
    }
  });

  it("use is this-free, cached, and null for unknown names", async () => {
    const s = connect();
    const use = window.claude.use;
    expect(use).toBe(s.rt.kartka.use);
    const db = await use("db");
    expect(db).not.toBeNull();
    expect(await use("db")).toBe(db);
    expect(await use("nope" as "db")).toBeNull();
    // B24: Web Storage took its place.
    expect(await use("local" as "db")).toBeNull();
  });
});

describe("handshake", () => {
  it("ignores ports from other sources, malformed port messages and a second port", async () => {
    const parent = { postMessage: vi.fn() };
    const rt = start(parent);
    const foreign = shellPair();
    const first = shellPair();
    const second = shellPair();
    window.dispatchEvent(portEvent({ postMessage() {} }, foreign.page));
    window.dispatchEvent(portEvent(parent, foreign.page, { kartka: "port", v: 99 }));
    window.dispatchEvent(portEvent(parent, foreign.page, { kartka: "hello", v: BRIDGE_VERSION }));
    window.dispatchEvent(portEvent(parent, null));
    window.dispatchEvent(portEvent(parent, first.page));
    window.dispatchEvent(portEvent(parent, second.page));
    expect(await rt.kartka.me()).toEqual({ level: "data", person: "Alice" });
    await tick();
    expect(foreign.reqs).toEqual([]);
    expect(second.reqs).toEqual([]);
    expect(first.all("me")).toHaveLength(1);
    // Storage asks nothing: the frame's name brought it.
    expect(first.reqs.map((r) => r.method)).toEqual(["me"]);
  });

  it("queues calls made before the port and sends them once it arrives", async () => {
    const parent = { postMessage: vi.fn() };
    const rt = start(parent);
    const me = rt.kartka.me();
    await tick();
    const s = shellPair({ level: "owner" });
    window.dispatchEvent(portEvent(parent, s.page));
    expect(await me).toEqual({ level: "owner", person: "Alice" });
    expect(await rt.kartka.me()).toBe(await me); // asked once
    expect(s.all("me")).toHaveLength(1);
  });

  it("runs without data when there is no shell", async () => {
    const rt = start(null);
    expect(await rt.kartka.use("db")).toBeNull();
    expect(await rt.kartka.use("storage")).toBeNull();
    expect(await rt.kartka.use("files")).toBeNull();
    expect(await rt.kartka.me()).toEqual({ level: "view", person: "" });
    localStorage.setItem("k", "1");
    expect(localStorage.getItem("k")).toBe("1");
  });

  it("gives up on a silent parent after the timeout", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const parent = { postMessage: vi.fn() };
    const rt = start(parent, 1000);
    const db = rt.kartka.use("db");
    vi.advanceTimersByTime(1000);
    expect(await db).toBeNull();
    // A port that arrives late is ignored.
    const s = shellPair();
    window.dispatchEvent(portEvent(parent, s.page));
    await tick();
    expect(s.reqs).toEqual([]);
  });
});

describe("me and files level", () => {
  it("files is null at view and present at data", async () => {
    expect(await connect({ level: "view" }).rt.kartka.use("files")).toBeNull();
    expect(await connect({ level: "data" }).rt.kartka.use("files")).not.toBeNull();
  });
});

describe("Web Storage", () => {
  const mirror = (): unknown => JSON.parse(window.name.slice(window.name.indexOf(":", NAME_PREFIX.length) + 1));
  /** A page id; this file's frame is at no content address, so rt takes the id its name holds. */
  const PAGE = "abcdefghijkl";

  it("is on window before any port, filled from the frame's name; one turn's changes go in one storage.set per area", async () => {
    window.name = `${NAME_PREFIX}${PAGE}:${JSON.stringify({ local: { todos: "[1]", bad: 5 }, session: { tab: "2" } })}`;
    const parent = { postMessage: vi.fn() };
    start(parent);
    // What a page script sees while the page parses.
    expect(localStorage.getItem("todos")).toBe("[1]");
    expect(localStorage.getItem("bad")).toBeNull(); // only strings are items
    expect(sessionStorage.getItem("tab")).toBe("2");
    localStorage.setItem("todos", "[1,2]");
    localStorage["count"] = "1";
    localStorage.setItem("todos", "[1,2,3]"); // the same key again in this turn: only the last goes
    sessionStorage.removeItem("tab");
    expect(mirror()).toEqual({ local: { todos: "[1,2,3]", count: "1" }, session: {} });

    const s = shellPair();
    window.dispatchEvent(portEvent(parent, s.page));
    await tick();
    expect(s.reqs.map((r) => [r.method, r.params])).toEqual([
      ["storage.set", { area: "local", changes: { todos: "[1,2,3]", count: "1" } }],
      ["storage.set", { area: "session", changes: { tab: null } }],
    ]);
    // A value it already has sends nothing; the next turn is the next set, with no timer.
    localStorage.setItem("count", "1");
    localStorage.removeItem("missing");
    await tick();
    expect(s.all("storage.set")).toHaveLength(2);
    localStorage.setItem("x", "1");
    await tick();
    expect(s.all("storage.set").at(-1)!.params).toEqual({ area: "local", changes: { x: "1" } });
  });

  it("is a Storage: methods, properties, keys in order, any string a key, String() values, the 64 KiB quota", async () => {
    const s = connect();
    localStorage.setItem("theme", "dark");
    localStorage["count"] = "1";
    localStorage.setItem("n", 5 as unknown as string);
    localStorage.setItem("__proto__", "p");
    expect(localStorage.length).toBe(4);
    expect(localStorage.key(0)).toBe("theme");
    expect(localStorage.key(9)).toBeNull();
    expect(localStorage.key(3)).toBe("__proto__");
    // As in Chromium: an item named like a property of Object.prototype is no own property.
    expect(Object.keys(localStorage)).toEqual(["theme", "count", "n"]);
    expect(localStorage.getItem("n")).toBe("5");
    expect(localStorage.getItem("__proto__")).toBe("p");
    expect("theme" in localStorage).toBe(true);
    expect(localStorage["missing"]).toBeUndefined();
    delete localStorage["theme"];
    await tick();
    expect(s.all("storage.set").map((r) => r.params.changes)).toEqual([
      JSON.parse('{"theme":null,"count":"1","n":"5","__proto__":"p"}'),
    ]);
    expect(() => localStorage.setItem("big", "z".repeat(STORAGE_MAX_BYTES))).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" }),
    );
    expect(() => sessionStorage.setItem("big", "z".repeat(STORAGE_MAX_BYTES))).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" }),
    );
    expect(localStorage.getItem("big")).toBeNull();
    localStorage.clear();
    expect(localStorage.length).toBe(0);
    await tick();
    expect(s.all("storage.set").at(-1)!.params.changes).toEqual(JSON.parse('{"count":null,"n":null,"__proto__":null}'));
    expect(mirror()).toEqual({ local: {}, session: {} });
  });

  it("storage.changed applies what differs; a localStorage change fires the storage event; a key with a set in flight keeps the page's value", async () => {
    const s = connect({ manual: ["storage.set"] });
    const events: unknown[] = [];
    window.addEventListener("storage", (e) =>
      events.push([e.key, e.oldValue, e.newValue, e.storageArea === localStorage, e.url]),
    );
    localStorage.setItem("mine", "1");
    await tick();
    const [set] = s.all("storage.set");
    // Another tab's change that the shell had before ours: ours overwrites it there, so the page keeps its own.
    s.notify("storage.changed", { area: "local", changes: { mine: "other", theirs: "x" } });
    await tick();
    expect(localStorage.getItem("mine")).toBe("1");
    expect(localStorage.getItem("theirs")).toBe("x");
    expect(events).toEqual([["theirs", null, "x", true, location.href]]);
    s.reply(set!.id, null);
    // A port message is a task of its own: the answer's microtasks run before the next one.
    await tick();
    s.notify("storage.changed", { area: "local", changes: { mine: "2", theirs: null, same: null } });
    s.notify("storage.changed", { area: "session", changes: { t: "y" } });
    await tick();
    expect(localStorage.getItem("mine")).toBe("2");
    expect(localStorage.getItem("theirs")).toBeNull();
    expect(sessionStorage.getItem("t")).toBe("y");
    // No event for sessionStorage, nor for a change the page already has.
    expect(events.slice(1)).toEqual([
      ["mine", "1", "2", true, location.href],
      ["theirs", "x", null, true, location.href],
    ]);
    expect(mirror()).toEqual({ local: { mine: "2" }, session: { t: "y" } });
    // What is no change is ignored.
    for (const p of [
      { area: "local", changes: { k: 5 } },
      { area: "nope", changes: { k: "v" } },
      { area: "local", changes: ["k"] },
      { area: "local" },
    ]) {
      s.notify("storage.changed", p);
    }
    await tick();
    expect(localStorage.getItem("k")).toBeNull();
    expect(events).toHaveLength(3);
    // The page sends nothing back for what came from the shell.
    expect(s.all("storage.set")).toHaveLength(1);
  });

  it("a refused storage.set leaves the page as it is, and its key takes the next change", async () => {
    const s = connect({ manual: ["storage.set"] });
    localStorage.setItem("k", "v");
    await tick();
    s.fail(s.all("storage.set")[0]!.id, "too_large");
    await tick();
    expect(localStorage.getItem("k")).toBe("v");
    s.notify("storage.changed", { area: "local", changes: { k: "w" } });
    await tick();
    expect(localStorage.getItem("k")).toBe("w");
  });

  it("the name names its page: at a page's address rt reads only that page's name, and its mirror names that page", async () => {
    const areas = JSON.stringify({ local: { f: "1" }, session: { t: "2" } });
    history.replaceState(null, "", `/${PAGE}/CT/v1-abcdefgh/index.html`);
    window.name = `${NAME_PREFIX}${PAGE}:${areas}`;
    start({ postMessage: vi.fn() }).stop();
    expect([localStorage.getItem("f"), sessionStorage.getItem("t")]).toEqual(["1", "2"]);
    // Another page's name, in a frame that came to this page's address: both areas start empty, and the mirror is
    // this page's from the first change on.
    window.name = `${NAME_PREFIX}zzzzzzzzzzzz:${areas}`;
    start({ postMessage: vi.fn() });
    expect([localStorage.length, sessionStorage.length]).toEqual([0, 0]);
    localStorage.setItem("k", "v");
    expect(window.name).toBe(`${NAME_PREFIX}${PAGE}:{"local":{"k":"v"},"session":{}}`);
  });

  it("reads and writes no name without a shell; a name that is no mirror (the old kartka-local: one, bad JSON) starts empty", async () => {
    const name = NAME_PREFIX + JSON.stringify({ local: { f: "1" }, session: {} });
    window.name = name;
    start(null);
    expect(localStorage.getItem("f")).toBeNull();
    localStorage.setItem("k", "v");
    expect(window.name).toBe(name);

    for (const bad of [
      `kartka-local:abcdefghijkl:${JSON.stringify({ "art:localStorage": { f: "1" } })}`,
      `${NAME_PREFIX}{"local":{"f":"1"},"session":{}}`,
      `${NAME_PREFIX}${PAGE}:{"local":`,
      `${NAME_PREFIX}${PAGE}:[1]`,
    ]) {
      window.name = bad;
      start({ postMessage: vi.fn() });
      expect(localStorage.getItem("f")).toBeNull();
      expect(localStorage.length).toBe(0);
    }
  });
});

describe("links", () => {
  function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
    const a = document.createElement("a");
    a.setAttribute("href", href);
    for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
    const span = document.createElement("span");
    a.append(span);
    // happy-dom runs a link's native action inside its own dispatch (navigation, or window.open, which rt patches),
    // before the listeners on document and window: as a plain EventTarget the link has none (rt-links.test.ts).
    Object.defineProperty(a, "dispatchEvent", { value: EventTarget.prototype.dispatchEvent });
    document.body.append(a);
    return a;
  }
  /** Whether the click's native action was cancelled once every listener ran (rt decides last, links.ts). */
  const click = (el: Element): boolean =>
    !el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));

  it("sends external http(s) clicks to link.open and leaves the rest", async () => {
    const s = connect();
    const ext = link("https://example.com/x?y=1");
    expect(click(ext.firstElementChild!)).toBe(true);

    const same = link("/other.html");
    expect(click(same)).toBe(false);
    const mail = link("mailto:a@b.c");
    expect(click(mail)).toBe(false);
    // A download link to another site too: the browser ignores `download` there, and the frame would follow it (B7).
    const dl = link("https://example.com/f.zip", { download: "" });
    expect(click(dl)).toBe(true);
    const handled = link("https://example.com/handled");
    handled.addEventListener("click", (ev) => ev.preventDefault());
    click(handled);

    expect(window.open("https://example.org/popup")).toBeNull();
    await tick();
    expect(s.all("link.open").map((r) => r.params)).toEqual([
      { url: "https://example.com/x?y=1" },
      { url: "https://example.com/f.zip" },
      { url: "https://example.org/popup" },
    ]);
  });
});

describe("frame height", () => {
  // Item B6: the link frame fills the viewport and scrolls itself, so rt measures nothing there; only the chat
  // viewer's port (with a base) starts the content-height measure (rt-chat.test.ts).
  it("by link rt watches no size and sends no ui.resize", async () => {
    const made = vi.fn();
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor() {
          made();
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    const rect = vi.spyOn(document.documentElement, "getBoundingClientRect");
    const s = connect();
    // A call after the port: everything rt sent before it has reached the shell.
    await s.rt.kartka.me();
    await tick();
    expect(made).not.toHaveBeenCalled();
    expect(rect).not.toHaveBeenCalled();
    expect(s.all("ui.resize")).toEqual([]);
  });
});

describe("files", () => {
  const ID = "abcdefghij012345";

  it("url() builds <origin>/<id>/<ct>/<rev>/_f/<fileId> from the frame address (the token is signed for that rev)", async () => {
    history.replaceState(null, "", "/abcdefghijkl/CT.token/v3-abcdefgh/sub/page.html");
    const files = (await connect().rt.kartka.use("files"))!;
    expect(files.url(ID)).toBe(`${location.origin}/abcdefghijkl/CT.token/v3-abcdefgh/_f/${ID}`);
    expect(() => files.url("../../x")).toThrow(TypeError);
  });

  it("url() falls back to <base> (chat mode, srcdoc)", async () => {
    const base = document.createElement("base");
    base.href = `${ORIGIN.content}/abcdefghijkl/CT/v3-abcdefgh/`;
    document.head.append(base);
    const files = (await connect().rt.kartka.use("files"))!;
    expect(files.url(ID)).toBe(`${ORIGIN.content}/abcdefghijkl/CT/v3-abcdefgh/_f/${ID}`);
  });

  it("uploads other files unchanged", async () => {
    const s = connect({ manual: ["files.upload"] });
    const files = (await s.rt.kartka.use("files"))!;
    const blob = new Blob(["hello"], { type: "text/plain" });
    const p = files.upload(blob, { name: "notes.txt" });
    await vi.waitFor(() => expect(s.all("files.upload")).toHaveLength(1));
    const r = s.all("files.upload")[0]!;
    expect(r.params.blob).toBe(blob);
    expect([r.params.name, r.params.type]).toEqual(["notes.txt", "text/plain"]);
    // The shell answers only the id; the URL is files.url's, from the frame's own address.
    s.reply(r.id, { id: ID });
    expect(await p).toEqual({ id: ID, url: files.url(ID) });
  });

  it("shrinks images to IMAGE_MAX_PX WebP via createImageBitmap and OffscreenCanvas", async () => {
    const close = vi.fn();
    const draws: number[][] = [];
    const sizes: number[][] = [];
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({ width: 4032, height: 3024, close })),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        constructor(w: number, h: number) {
          sizes.push([w, h]);
        }
        getContext() {
          return { drawImage: (_i: unknown, x: number, y: number, w: number, h: number) => draws.push([x, y, w, h]) };
        }
        async convertToBlob(o: { type: string; quality: number }) {
          return new Blob(["webp-bytes"], { type: o.type });
        }
      },
    );
    const s = connect({ manual: ["files.upload"] });
    const files = (await s.rt.kartka.use("files"))!;
    const photo = new File([new Uint8Array(5000)], "IMG_1.JPG", { type: "image/jpeg" });
    const p = files.upload(photo);
    await vi.waitFor(() => expect(s.all("files.upload")).toHaveLength(1));
    const r = s.all("files.upload")[0]!;
    expect(createImageBitmap).toHaveBeenCalledWith(photo, { imageOrientation: "from-image" });
    expect(sizes).toEqual([[IMAGE_MAX_PX, 1536]]);
    expect(draws).toEqual([[0, 0, IMAGE_MAX_PX, 1536]]);
    expect([r.params.name, r.params.type, r.params.blob.type]).toEqual(["IMG_1.webp", "image/webp", "image/webp"]);
    expect(close).toHaveBeenCalled();
    s.reply(r.id, { id: ID });
    await p;
  });

  it("falls back to JPEG when the encoder has no WebP, and sends undecodable images as they are", async () => {
    let decodable = true;
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => {
        if (!decodable) throw new DOMException("cannot decode", "InvalidStateError");
        return { width: 3000, height: 1000, close() {} };
      }),
    );
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext() {
          return { drawImage() {} };
        }
        // Like Safari: asked for WebP, it gives PNG.
        async convertToBlob(o: { type: string }) {
          return new Blob(["x"], { type: o.type === "image/webp" ? "image/png" : o.type });
        }
      },
    );
    const s = connect({ manual: ["files.upload"] });
    const files = (await s.rt.kartka.use("files"))!;
    void files.upload(new File([new Uint8Array(10)], "a.jpeg", { type: "image/jpeg" }));
    await vi.waitFor(() => expect(s.all("files.upload")).toHaveLength(1));
    expect([s.all("files.upload")[0]!.params.name, s.all("files.upload")[0]!.params.type]).toEqual([
      "a.jpg",
      "image/jpeg",
    ]);

    decodable = false;
    const heic = new File([new Uint8Array(10)], "b.heic", { type: "image/heic" });
    void files.upload(heic);
    await vi.waitFor(() => expect(s.all("files.upload")).toHaveLength(2));
    expect(s.all("files.upload")[1]!.params.blob).toBe(heic);

    const gif = new File([new Uint8Array(10)], "c.gif", { type: "image/gif" });
    void files.upload(gif);
    await vi.waitFor(() => expect(s.all("files.upload")).toHaveLength(3));
    expect(s.all("files.upload")[2]!.params.blob).toBe(gif);
  });

  it("rejects files over 25 MB before the bridge", async () => {
    const s = connect();
    const files = (await s.rt.kartka.use("files"))!;
    await expect(files.upload(new Blob([new Uint8Array(FILE_MAX_BYTES + 1)]))).rejects.toMatchObject({
      code: "too_large",
    });
    await expect(files.upload("nope" as unknown as Blob)).rejects.toMatchObject({ code: "invalid" });
    expect(s.all("files.upload")).toEqual([]);
  });
});

describe("bundle", () => {
  it("is inline-safe and small", () => {
    expect(rtSource).not.toMatch(/<\/script/i);
    expect(rtSource).not.toContain("<!--");
    // 26,538 bytes before navigation inside a card; 40,365 with it, 42,503 with the review fixes (native frame
    // entries, the overlay anchor, the dialog on Forward, the zoom before nav.ready; ARCHITECTURE 9.12);
    // 44,118 with moving between cards (the kartka: link tap, the row mark; ARCHITECTURE 9.13);
    // 44,556 with the capture of a kartka: click that a page handler stops (9.13 item 1); 43,634 after the trim stage
    // (shared helpers, literal constants, a second minify pass; decision 112); 45,056 with the back pill's
    // corner check and --kartka-top (decision 121, «Розумна»: nav.probe, nav.busy, nav.top; about 1.4 KB). The pin
    // itself is the build's, SIZE_PINS.rt.
    expect(rtSource.length).toBeLessThan(inject("rtPin"));
  });

  it("has no private class member, as before the trim stage", () => {
    // A `#` member needs Safari 15 or Firefox 90 to parse. rt also runs at top level, with no shell before it (the
    // page renders without data), so a newer syntax would stop the whole runtime there (decision 112).
    expect(rtSource).not.toMatch(/\.#[A-Za-z_$]/);
  });
});
