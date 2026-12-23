// rt under happy-dom: handshake, globals, local and the Storage shims, links, frame height, files, bundle.
import type { Page } from "@kartka/proto";
import { BRIDGE_VERSION, LOCAL_MAX_BYTES, LOCAL_NAME_PREFIX as NAME_PREFIX } from "@kartka/proto/bridge";
import { FILE_MAX_BYTES, IMAGE_MAX_PX } from "@kartka/proto/data";
import { afterEach, describe, expect, it, vi } from "vitest";
import rtSource from "../../../core/src/generated/rt.gen.ts";
import { LS_KEY } from "../../src/rt/local.ts";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";
import { ORIGIN } from "@kartka/core/hosts";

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

type Opts = { level?: Page.Level; local?: Record<string, unknown>; manual?: string[]; deliver?: boolean };

function shellPair(o: Opts = {}) {
  const page = new FakePort();
  const shell = new FakePort();
  page.peer = shell;
  shell.peer = page;
  const reqs: Req[] = [];
  const reply = (id: number, result: unknown): void => shell.postMessage({ jsonrpc: "2.0", id, result });
  const auto: Record<string, () => unknown> = {
    me: () => ({ level: o.level ?? "data", person: "Alice" }),
    "local.load": () => ({ map: o.local ?? {} }),
    "local.update": () => null,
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
  return { page, reqs, reply, fail, all: (m: string) => reqs.filter((r) => r.method === m) };
}

function portEvent(source: unknown, port: FakePort | null, data: unknown = { kartka: "port", v: BRIDGE_VERSION }): MessageEvent {
  return new MessageEvent("message", { data, source: source as Window, ports: port === null ? [] : [port as unknown as MessagePort] });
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
    try {
      vi.resetModules();
      await import("../../src/rt.ts");
      expect(parent.postMessage).toHaveBeenCalledWith({ kartka: "hello", v: BRIDGE_VERSION }, "*");
      expect(window.claude.use).toBe(window.kartka.use);
      // No alias under the old working name: only `kartka` and the Claude compatibility (ARCHITECTURE 16 item 37).
      expect(Object.hasOwn(window, "ar" + "t")).toBe(false);
    } finally {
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
    expect(first.all("local.load")).toHaveLength(1);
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
    const local = (await rt.kartka.use("local"))!;
    await local.set("k", 1);
    expect(local.get("k")).toBe(1);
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

describe("local", () => {
  it("is loaded before use resolves; reads are synchronous; one turn's changes go in one update, by key", async () => {
    const s = connect({ local: { filter: "done", n: { a: 1 } } });
    const local = (await s.rt.kartka.use("local"))!;
    expect(local.get("filter")).toBe("done");
    expect(local.keys().sort()).toEqual(["filter", "n"]);
    const n = local.get("n") as { a: number };
    n.a = 2; // a copy
    expect(local.get("n")).toEqual({ a: 1 });

    const p1 = local.set("filter", "all");
    const p2 = local.delete("n");
    const p3 = local.set("filter", "none"); // the same key again in this turn: only the last goes
    expect(local.get("filter")).toBe("none");
    await Promise.all([p1, p2, p3]);
    expect(s.all("local.update").map((r) => r.params)).toEqual([{ changes: [{ key: "n" }, { key: "filter", value: "none" }] }]);
    // The next turn is the next update; nothing waits on a timer.
    await local.set("x", 1);
    expect(s.all("local.update").map((r) => r.params.changes)).toHaveLength(2);
  });

  it("a refused update rejects the callers of that turn", async () => {
    const s = connect({ manual: ["local.update"] });
    const local = (await s.rt.kartka.use("local"))!;
    const p = local.set("k", 1);
    await tick();
    const [r] = s.all("local.update");
    s.fail(r!.id, "too_large");
    await expect(p).rejects.toMatchObject({ code: "too_large" });
  });

  it("rejects values it cannot store", async () => {
    const s = connect();
    const local = (await s.rt.kartka.use("local"))!;
    await expect(local.set("x", "y".repeat(LOCAL_MAX_BYTES))).rejects.toMatchObject({ code: "too_large" });
    await expect(local.set("x", Number.NaN)).rejects.toMatchObject({ code: "invalid" });
    await expect(local.set(LS_KEY, 1)).rejects.toMatchObject({ code: "invalid" });
    expect(local.keys()).toEqual([]);
  });
});

describe("Storage shims", () => {
  it("localStorage is backed by local, item by item under its own key, and keeps early writes over the load", async () => {
    const parent = { postMessage: vi.fn() };
    start(parent);
    // The page runs before the shell has answered local.load.
    localStorage.setItem("theme", "dark");
    localStorage["count"] = "1";
    expect(localStorage.getItem("theme")).toBe("dark");
    expect(localStorage.length).toBe(2);

    const s = shellPair({ local: { [LS_KEY]: { theme: "light", old: "x" }, filter: "a" } });
    window.dispatchEvent(portEvent(parent, s.page));
    const local = (await window.kartka.use("local"))!;
    expect(local.keys()).toEqual(["filter"]);
    expect(localStorage.getItem("theme")).toBe("dark"); // the page's write wins
    expect(localStorage.getItem("count")).toBe("1");
    expect(localStorage.getItem("old")).toBe("x"); // items the page did not touch survive
    expect(localStorage.getItem("missing")).toBeNull();
    expect(Object.keys(localStorage).sort()).toEqual(["count", "old", "theme"]);
    expect(localStorage.key(0)).toBe("theme");

    localStorage.removeItem("count");
    delete localStorage["theme"];
    localStorage.setItem("n", 5 as unknown as string);
    localStorage.setItem("__proto__", "p"); // any string is an item, as in a real Storage
    await tick();
    expect(s.all("local.update").at(-1)!.params.changes).toEqual([
      { key: LS_KEY, field: "count" },
      { key: LS_KEY, field: "theme" },
      { key: LS_KEY, field: "n", value: "5" },
      { key: LS_KEY, field: "__proto__", value: "p" },
    ]);
    expect(localStorage.getItem("__proto__")).toBe("p");

    expect(() => localStorage.setItem("big", "z".repeat(LOCAL_MAX_BYTES))).toThrow(
      expect.objectContaining({ name: "QuotaExceededError" }),
    );
    localStorage.clear();
    expect(localStorage.length).toBe(0);
  });

  it("reads window.name synchronously at boot and keeps it current", async () => {
    history.replaceState(null, "", "/abcdefghijkl/CT/v1-abcdefgh/index.html");
    const prefix = `${NAME_PREFIX}abcdefghijkl:`;
    window.name = prefix + JSON.stringify({ [LS_KEY]: { todos: "[1]" }, f: 1 });
    const parent = { postMessage: vi.fn() };
    start(parent);
    // Before any port: what a page script at parse time sees.
    expect(localStorage.getItem("todos")).toBe("[1]");
    localStorage.setItem("todos", "[1,2]");
    expect(JSON.parse(window.name.slice(prefix.length))).toEqual({ [LS_KEY]: { todos: "[1,2]" }, f: 1 });
    const s = shellPair({ local: { [LS_KEY]: { todos: "[1]" }, f: 2 } });
    window.dispatchEvent(portEvent(parent, s.page));
    const local = (await window.kartka.use("local"))!;
    expect(local.get("f")).toBe(2); // the shell's copy is the real one
    expect(localStorage.getItem("todos")).toBe("[1,2]");
    expect(JSON.parse(window.name.slice(prefix.length))).toEqual({ [LS_KEY]: { todos: "[1,2]" }, f: 2 });
  });

  it("ignores window.name of another artifact, without a shell, and outside an artifact address", async () => {
    history.replaceState(null, "", "/abcdefghijkl/CT/v1-abcdefgh/index.html");
    window.name = `${NAME_PREFIX}zzzzzzzzzzzz:` + JSON.stringify({ f: 1 });
    start({ postMessage: vi.fn() });
    expect(localStorage.getItem("f")).toBeNull();

    window.name = `${NAME_PREFIX}abcdefghijkl:` + JSON.stringify({ f: 1 });
    start(null);
    expect((await window.kartka.use("local"))!.get("f")).toBeUndefined();

    // Chat mode has no artifact in its address: memory only, nothing mirrored.
    history.replaceState(null, "", "/");
    window.name = "";
    const parent = { postMessage: vi.fn() };
    start(parent);
    localStorage.setItem("k", "v");
    expect(window.name).toBe("");
  });

  it("sessionStorage stays in memory", async () => {
    const s = connect();
    await window.kartka.use("local");
    sessionStorage.setItem("tab", "2");
    expect(sessionStorage.getItem("tab")).toBe("2");
    await tick();
    expect(s.all("local.update")).toEqual([]);
  });
});

describe("links", () => {
  function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
    const a = document.createElement("a");
    a.setAttribute("href", href);
    for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
    const span = document.createElement("span");
    a.append(span);
    document.body.append(a);
    return a;
  }
  // Returns whether rt (on document) prevented the click, then stops happy-dom's default action (navigation,
  // or window.open for downloads) so it cannot move this test window or reach the patched window.open.
  const click = (el: Element): boolean => {
    let prevented = false;
    const after = (e: Event): void => {
      prevented = e.defaultPrevented;
      e.preventDefault();
    };
    window.addEventListener("click", after);
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    window.removeEventListener("click", after);
    return prevented;
  };

  it("sends external http(s) clicks to link.open and leaves the rest", async () => {
    const s = connect();
    const ext = link("https://example.com/x?y=1");
    expect(click(ext.firstElementChild!)).toBe(true);

    const same = link("/other.html");
    expect(click(same)).toBe(false);
    const mail = link("mailto:a@b.c");
    expect(click(mail)).toBe(false);
    const dl = link("https://example.com/f.zip", { download: "" });
    expect(click(dl)).toBe(false);
    const handled = link("https://example.com/handled");
    handled.addEventListener("click", (ev) => ev.preventDefault());
    click(handled);

    expect(window.open("https://example.org/popup")).toBeNull();
    await tick();
    expect(s.all("link.open").map((r) => r.params)).toEqual([{ url: "https://example.com/x?y=1" }, { url: "https://example.org/popup" }]);
  });
});

describe("frame height", () => {
  it("reports the root element's height through ui.resize, once per change", async () => {
    let fire: () => void = () => {};
    let height = 100;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          fire = cb;
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    vi.spyOn(document.documentElement, "getBoundingClientRect").mockImplementation(() => ({ height }) as DOMRect);
    const s = connect();
    fire();
    fire();
    height = 240.2;
    fire();
    await tick();
    expect(s.all("ui.resize").map((r) => r.params)).toEqual([{ height: 100 }, { height: 241 }]);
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
    expect([s.all("files.upload")[0]!.params.name, s.all("files.upload")[0]!.params.type]).toEqual(["a.jpg", "image/jpeg"]);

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
    await expect(files.upload(new Blob([new Uint8Array(FILE_MAX_BYTES + 1)]))).rejects.toMatchObject({ code: "too_large" });
    await expect(files.upload("nope" as unknown as Blob)).rejects.toMatchObject({ code: "invalid" });
    expect(s.all("files.upload")).toEqual([]);
  });
});

describe("bundle", () => {
  it("is inline-safe and small", () => {
    expect(rtSource).not.toMatch(/<\/script/i);
    expect(rtSource).not.toContain("<!--");
    // 26,538 bytes before navigation inside a card; 40,365 with it, 42,503 with the review fixes (native frame
    // entries, the overlay anchor, the dialog on Forward, the zoom before nav.ready; ARCHITECTURE 9.12, MODULES 16.4);
    // 44,118 with moving between cards (the kartka: link tap, the row mark; ARCHITECTURE 9.13, MODULES 17.4);
    // 44,556 with the capture of a kartka: click that a page handler stops (9.13 item 1); 43,634 after the trim stage
    // (shared helpers, literal constants, a second minify pass; ARCHITECTURE 16 item 52).
    expect(rtSource.length).toBeLessThan(43_700);
  });

  it("has no private class member, as before the trim stage", () => {
    // A `#` member needs Safari 15 or Firefox 90 to parse. rt also runs at top level, with no shell before it (the
    // page renders without data), so a newer syntax would stop the whole runtime there (ARCHITECTURE 16 item 52).
    expect(rtSource).not.toMatch(/\.#[A-Za-z_$]/);
  });
});
