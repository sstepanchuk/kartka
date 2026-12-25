// rt in the chat viewer's frame (ARCHITECTURE 9.7, Q67): the port's `base`, the content-height measure and
// `ui.scroll`. By link rt measures no height (rt.test.ts "frame height").
import { BRIDGE_VERSION } from "@kartka/proto/bridge";
import { afterEach, describe, expect, it, vi } from "vitest";
import { portBase } from "../../src/rt/boot.ts";
import { observeContentHeight, scrollControl } from "../../src/rt/dom.ts";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";
import { ORIGIN } from "@kartka/site/hosts";

// Test boundary: requests are structured clones from rt, read field by field in assertions.
type Req = { jsonrpc: "2.0"; id: number; method: string; params?: any };

class FakePort {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  peer: FakePort | null = null;
  postMessage(data: unknown): void {
    const peer = this.peer;
    if (peer === null) return;
    const copy = structuredClone(data);
    void Promise.resolve().then(() => peer.onmessage?.({ data: copy }));
  }
  start(): void {}
  close(): void {}
}

const tick = async (n = 10): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const ID = "abcdefghij012345";
const BASE = `${ORIGIN.content}/abcdefghijkl/1767225600.AAAAAAAAAAAAAAAAAAAAAA/v3-abcdefgh/`;

function shellPair() {
  const page = new FakePort();
  const shell = new FakePort();
  page.peer = shell;
  shell.peer = page;
  const reqs: Req[] = [];
  const auto: Record<string, () => unknown> = {
    me: () => ({ level: "data", person: "Alice" }),
    "storage.set": () => null,
    "ui.resize": () => null,
  };
  shell.onmessage = ({ data }) => {
    const r = data as Req;
    reqs.push(r);
    const a = auto[r.method];
    if (a !== undefined) shell.postMessage({ jsonrpc: "2.0", id: r.id, result: a() });
  };
  const notify = (method: string, params: unknown): void => shell.postMessage({ jsonrpc: "2.0", method, params });
  return { page, reqs, notify, all: (m: string) => reqs.filter((r) => r.method === m) };
}

let runtimes: Runtime[] = [];

/** rt with a parent that hands over a port; `port` is the port message (a `base` makes it the chat viewer). */
function connect(
  port: Record<string, unknown> = { kartka: "port", v: BRIDGE_VERSION, base: BASE },
  before?: () => void,
) {
  const parent = { postMessage: vi.fn() };
  const rt = startRuntime(parent as unknown as Window, 60_000);
  runtimes.push(rt);
  const s = shellPair();
  before?.();
  window.dispatchEvent(
    new MessageEvent("message", {
      data: port,
      source: parent as unknown as Window,
      ports: [s.page as unknown as MessagePort],
    }),
  );
  return { ...s, rt };
}

/** ResizeObserver and rAF under test control. */
function stubLayout(height: () => number) {
  const observers: { cb: () => void; targets: Element[] }[] = [];
  const frames: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly entry: { cb: () => void; targets: Element[] };
      constructor(cb: () => void) {
        this.entry = { cb, targets: [] };
        observers.push(this.entry);
      }
      observe(t: Element): void {
        this.entry.targets.push(t);
      }
      disconnect(): void {
        this.entry.targets = [];
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => frames.push(cb));
  const seen: string[] = [];
  vi.spyOn(document.documentElement, "getBoundingClientRect").mockImplementation(() => {
    const st = document.documentElement.style;
    seen.push(`${st.getPropertyValue("height")}!${st.getPropertyPriority("height")}`);
    return { height: height() } as DOMRect;
  });
  return {
    observers,
    seen,
    /** Fires every live observer, as a layout change would. */
    fire: () => {
      for (const o of observers) if (o.targets.length > 0) o.cb();
    },
    /** Runs the frames queued so far. */
    frame: () => {
      for (const f of frames.splice(0)) f();
    },
    pending: () => frames.length,
  };
}

afterEach(() => {
  for (const rt of runtimes) rt.stop();
  runtimes = [];
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("style");
  history.replaceState(null, "", "/");
});

describe("port base", () => {
  it("keeps an https /<id>/<token>/<rev>/ base and refuses any other shape", () => {
    expect(portBase(BASE)).toBe(BASE);
    for (const bad of [
      undefined,
      42,
      "",
      BASE.replace("https:", "http:"),
      BASE.slice(0, -1),
      `${BASE}index.html`,
      `${BASE}?x=1`,
      `${BASE}#x`,
      BASE.replace("https://", "https://user:pw@"),
      BASE.replace("abcdefghijkl", "NOT-AN-ID"),
      BASE.replace("v3-abcdefgh", "rev"),
      BASE.replace("/1767225600.AAAAAAAAAAAAAAAAAAAAAA/", "//"),
      "javascript:alert(1)//abcdefghijkl/x/v3-abcdefgh/",
    ]) {
      expect(portBase(bad), String(bad)).toBeNull();
    }
  });

  it("files.url uses the port's base first, then the frame's address, then document.baseURI", async () => {
    // A <base> and an address that both look like content bases, for other artifacts.
    const b = document.createElement("base");
    b.href = `${ORIGIN.content}/zzzzzzzzzzzz/BASE/v1-zzzzzzzz/`;
    document.head.append(b);
    history.replaceState(null, "", "/yyyyyyyyyyyy/ADDR/v2-yyyyyyyy/index.html");
    const chat = (await connect().rt.kartka.use("files"))!;
    expect(chat.url(ID)).toBe(`${BASE}_f/${ID}`);
    /** files.url of a frame that boots now, with a port that has no base. */
    const url = async (): Promise<string> => {
      for (const rt of runtimes.splice(0)) rt.stop();
      return (await connect({ kartka: "port", v: BRIDGE_VERSION }).rt.kartka.use("files"))!.url(ID);
    };
    expect(await url()).toBe(`${location.origin}/yyyyyyyyyyyy/ADDR/v2-yyyyyyyy/_f/${ID}`);
    history.replaceState(null, "", "/");
    expect(await url()).toBe(`${ORIGIN.content}/zzzzzzzzzzzz/BASE/v1-zzzzzzzz/_f/${ID}`);
  });

  it("a malformed base is ignored: the frame falls back as by link, with no height measure", async () => {
    const b = document.createElement("base");
    b.href = `${ORIGIN.content}/zzzzzzzzzzzz/BASE/v1-zzzzzzzz/`;
    document.head.append(b);
    const s = connect({ kartka: "port", v: BRIDGE_VERSION, base: `${BASE}?evil=1` });
    expect(s.rt.bridge.base).toBeNull();
    const files = (await s.rt.kartka.use("files"))!;
    expect(files.url(ID)).toBe(`${ORIGIN.content}/zzzzzzzzzzzz/BASE/v1-zzzzzzzz/_f/${ID}`);
    expect(s.all("ui.resize")).toEqual([]);
  });

  it("an upload's url carries the port's base", async () => {
    const s = connect();
    const files = (await s.rt.kartka.use("files"))!;
    const p = files.upload(new Blob(["x"], { type: "text/plain" }), { name: "a.txt" });
    await vi.waitFor(() => expect(s.all("files.upload")).toHaveLength(1));
    const r = s.all("files.upload")[0]!;
    // The fake shell does not answer uploads: answer it here.
    (s.page.peer as FakePort).postMessage({ jsonrpc: "2.0", id: r.id, result: { id: ID } });
    expect(await p).toEqual({ id: ID, url: `${BASE}_f/${ID}` });
  });
});

describe("content height (chat)", () => {
  it("measures the root at height: max-content !important, restores the inline value, and rounds up", () => {
    let h = 120.2;
    const layout = stubLayout(() => h);
    document.documentElement.style.setProperty("height", "100%", "important");
    const got: number[] = [];
    const stop = observeContentHeight(
      (x) => got.push(x),
      (cb) => requestAnimationFrame(cb),
    );
    layout.frame();
    expect(got).toEqual([121]);
    expect(layout.seen).toEqual(["max-content!important"]);
    expect(document.documentElement.style.getPropertyValue("height")).toBe("100%");
    expect(document.documentElement.style.getPropertyPriority("height")).toBe("important");
    // Without an inline value before, none after.
    document.documentElement.removeAttribute("style");
    h = 300;
    layout.fire();
    layout.frame();
    expect(got).toEqual([121, 300]);
    expect(document.documentElement.getAttribute("style") ?? "").toBe("");
    stop();
  });

  it("reports only changes, at most once per animation frame, and watches <body> once it exists", () => {
    let h = 100;
    const layout = stubLayout(() => h);
    const got: number[] = [];
    const stop = observeContentHeight(
      (x) => got.push(x),
      (cb) => requestAnimationFrame(cb),
    );
    expect(layout.observers[0]?.targets).toEqual([document.documentElement, document.body]);
    layout.fire();
    layout.fire();
    layout.fire();
    expect(layout.pending()).toBe(1);
    layout.frame();
    h = 100;
    layout.fire();
    layout.frame();
    h = 250;
    layout.fire();
    layout.fire();
    layout.frame();
    expect(got).toEqual([100, 250]);
    stop();
    layout.fire();
    expect(layout.pending()).toBe(0);
  });

  it("rt starts it when the port brings a base, and measures nothing before the port (item B6)", async () => {
    const h = 640;
    const layout = stubLayout(() => h);
    // Before the port: no observer, no measure, nothing queued.
    const s = connect(undefined, () => {
      layout.fire();
      expect(layout.observers).toEqual([]);
      expect(layout.seen).toEqual([]);
    });
    await tick();
    expect(s.all("ui.resize")).toEqual([]);
    layout.frame();
    await tick();
    expect(s.all("ui.resize").map((r) => r.params)).toEqual([{ height: 640 }]);
    expect(layout.seen).toEqual(["max-content!important"]);
  });

  it("without a base (link) rt measures nothing: no observer, no ui.resize (item B6)", async () => {
    const layout = stubLayout(() => 77);
    const s = connect({ kartka: "port", v: BRIDGE_VERSION });
    layout.fire();
    layout.frame();
    await tick();
    expect(s.all("ui.resize")).toEqual([]);
    expect(layout.observers).toEqual([]);
    expect(layout.seen).toEqual([]);
  });
});

describe("ui.scroll", () => {
  it("false locks the root's overflow and scrolls to the top; true restores the page's own value and priority", () => {
    const scrollTo = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const root = document.documentElement.style;
    root.setProperty("overflow", "auto", "important");
    const scroll = scrollControl();
    scroll(false);
    expect([root.getPropertyValue("overflow"), root.getPropertyPriority("overflow")]).toEqual(["hidden", "important"]);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
    scroll(false);
    scroll(true);
    expect([root.getPropertyValue("overflow"), root.getPropertyPriority("overflow")]).toEqual(["auto", "important"]);
    // Nothing was inline: nothing stays inline.
    document.documentElement.removeAttribute("style");
    scroll(false);
    scroll(true);
    expect(document.documentElement.getAttribute("style") ?? "").toBe("");
    // A true with nothing saved changes nothing.
    root.setProperty("overflow", "clip");
    scroll(true);
    expect(root.getPropertyValue("overflow")).toBe("clip");
  });

  it("arrives over the port; until it does, nothing changes", async () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    const s = connect();
    await tick();
    expect(document.documentElement.style.getPropertyValue("overflow")).toBe("");
    s.notify("ui.scroll", { enabled: false });
    await tick();
    expect(document.documentElement.style.getPropertyValue("overflow")).toBe("hidden");
    s.notify("ui.scroll", { enabled: "yes" });
    await tick();
    expect(document.documentElement.style.getPropertyValue("overflow")).toBe("hidden");
    s.notify("ui.scroll", { enabled: true });
    await tick();
    expect(document.documentElement.style.getPropertyValue("overflow")).toBe("");
  });
});
