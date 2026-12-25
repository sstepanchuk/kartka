// The real page runtime (rt) inside the real chat viewer (src/viewer/app.ts, with the real Shell in chat mode), over
// one bridge (ARCHITECTURE 9.7). Only the MCP Apps host, the socket, the fetch and the layout numbers are faked. Each
// side's own tests (rt-chat.test.ts, viewer.test.ts) use a fake of the other; this checks that they agree: the port's
// base, rt's content height sizing the card (Q67), ui.scroll in and out of fullscreen, data both ways, a reload
// handing a fresh rt a new port, and the fallback card when viewer_open is refused.
import { BRIDGE_VERSION } from "@kartka/proto/bridge";
import { CARD_INLINE_MAX_PX, CARD_LINE_PX } from "@kartka/proto/viewer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";
import { Viewer, type ViewerDeps } from "../../src/viewer/app.ts";
import { FakeHost, type Msg } from "./host-fakes.ts";
import { fakeClock, FakeMessageChannel, FakeSocket, tick, welcome } from "./shell-fakes.ts";
import { HOST, ORIGIN } from "@kartka/site/hosts";

const NOW = Date.UTC(2026, 11, 21, 12);
const ID = "abc123def456";
const OPEN = `${ORIGIN.shell}/open/${ID}`;
const SESSION = "vm0wner_1.1798000000.BBBBBBBBBBBBBBBBBBBBBB";
const CONTENT = (ct: string, rev: string): string => `${ORIGIN.content}/${ID}/${ct}/${rev}/`;
// What u.kartka serves, rt already inlined (3.4). Here rt is started by the test in this window, so the HTML has no
// script for happy-dom to run in the frame.
const PAGE = (title: string): string =>
  `<!doctype html><html><head><title>${title}</title></head><body>hi</body></html>`;
const CTX = {
  displayMode: "inline",
  availableDisplayModes: ["inline", "fullscreen"],
  containerDimensions: { width: 400, maxHeight: 2000 },
};

function toolText(body: unknown, isError = false) {
  return { content: [{ type: "text", text: JSON.stringify(body) }], ...(isError ? { isError: true } : {}) };
}

/** The page's layout, as rt measures it, and the animation frames rt and the viewer queue. */
function stubLayout() {
  let height = 0;
  const observers: { cb: () => void; on: boolean }[] = [];
  const rtFrames: (() => void)[] = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      readonly entry: { cb: () => void; on: boolean };
      constructor(cb: () => void) {
        this.entry = { cb, on: false };
        observers.push(this.entry);
      }
      observe(): void {
        this.entry.on = true;
      }
      disconnect(): void {
        this.entry.on = false;
      }
    },
  );
  vi.stubGlobal("requestAnimationFrame", (cb: () => void) => rtFrames.push(cb));
  // Only the root: rt measures it at max-content; the viewer's fallback card measures itself.
  vi.spyOn(document.documentElement, "getBoundingClientRect").mockImplementation(() => ({ height }) as DOMRect);
  return {
    /** The page's content becomes `h` px tall: observers fire and rt's frame runs. */
    grow: async (h: number) => {
      height = h;
      for (const o of observers) if (o.on) o.cb();
      for (const f of rtFrames.splice(0)) f();
      await tick();
    },
  };
}

let runtimes: Runtime[] = [];

function mount(fetchHtml: () => string = () => PAGE("v1")) {
  const host = new FakeHost();
  const sockets: FakeSocket[] = [];
  const viewerFrames: (() => void)[] = [];
  const fetch = vi.fn<ViewerDeps["fetch"]>(
    async () => ({ status: 200, text: async () => fetchHtml() }) as unknown as Response,
  );
  const viewer = new Viewer({
    doc: document,
    host,
    socket: (url, protocols, on) => {
      const s = new FakeSocket(url, protocols, on);
      sockets.push(s);
      return s;
    },
    fetch,
    width: () => 400,
    visible: () => true,
    frame: (cb) => void viewerFrames.push(cb),
    clock: fakeClock(),
  });
  viewer.start();
  const send = (data: unknown): void => viewer.onMessage({ source: host, data });
  const answer = (req: Msg | undefined, result: unknown): void => {
    if (req === undefined) throw new Error("no request");
    send({ jsonrpc: "2.0", id: req.id, result });
  };
  const v = {
    viewer,
    host,
    sockets,
    fetch,
    answer,
    notify: (method: string, params?: unknown) => send({ jsonrpc: "2.0", method, params }),
    socket: () => {
      const s = sockets.at(-1);
      if (!s) throw new Error("no socket");
      return s;
    },
    iframes: () => [...document.querySelectorAll<HTMLIFrameElement>("iframe.frame")],
    /** Runs the viewer's queued animation frames, then returns every size-changed so far. */
    sizes: () => {
      for (const f of viewerFrames.splice(0)) f();
      return host.notes("ui/notifications/size-changed") as { width: number; height: number }[];
    },
    cardHeight: () => document.querySelector<HTMLElement>(".card")!.style.height,
    shown: (cls: string) => !document.querySelector<HTMLElement>(`.${cls}`)!.hidden,
    text: (cls: string) => document.querySelector<HTMLElement>(`.${cls}`)!.textContent,
    /** The handshake, the card tool's result and a viewer_open answer: the socket is next. */
    begin: async (ctx: Record<string, unknown> = CTX) => {
      answer(host.requests("ui/initialize")[0], {
        protocolVersion: "2026-01-26",
        hostInfo: { name: "h" },
        hostCapabilities: {},
        hostContext: ctx,
      });
      await tick();
      v.notify("ui/notifications/tool-result", toolText({ id: ID, title: "Groceries", version: 1, open_url: OPEN }));
      await tick();
    },
    session: async () => {
      answer(
        host.requests("tools/call").at(-1),
        toolText({ id: ID, title: "Groceries", session: SESSION, exp: Date.now() + 600_000, open_url: OPEN }),
      );
      await tick();
    },
  };
  return v;
}

type Mounted = ReturnType<typeof mount>;

/**
 * Starts rt in this window as the page in the viewer's newest frame: rt's hello reaches the viewer as if from the
 * frame's window, and the port the viewer hands that window is delivered to rt as if from its parent.
 */
async function attachPage(v: Mounted): Promise<{ rt: Runtime; port: Record<string, unknown> }> {
  const frameWindow = v.iframes().at(-1)?.contentWindow;
  if (!frameWindow) throw new Error("no frame window");
  const post = vi.spyOn(frameWindow, "postMessage").mockImplementation(() => {});
  const parent = { postMessage: (data: unknown) => v.viewer.onMessage({ source: frameWindow, data }) };
  const rt = startRuntime(parent as unknown as Window, 60_000);
  runtimes.push(rt);
  const call = post.mock.calls.at(-1) as unknown as [Record<string, unknown>, string, MessagePort[]] | undefined;
  if (!call) throw new Error("the viewer answered rt's hello with no port");
  window.dispatchEvent(
    new MessageEvent("message", { data: call[0], source: parent as unknown as Window, ports: call[2] }),
  );
  await tick();
  return { rt, port: call[0] };
}

/** Handshake, result, session, socket, welcome and fetch: the page frame is mounted with rt attached. */
async function live(v: Mounted, ctx: Record<string, unknown> = CTX) {
  await v.begin(ctx);
  await v.session();
  const s = v.socket();
  s.on.open();
  s.recv(welcome());
  await tick();
  return { s, ...(await attachPage(v)) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("style");
  document.documentElement.className = "";
});

afterEach(() => {
  for (const r of runtimes) r.stop();
  runtimes = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const overflow = (): string => document.documentElement.style.getPropertyValue("overflow");

describe("rt inside the chat viewer, over the real bridge", () => {
  it("handshake to page: the port carries the frame's base, rt reports its content height and the card is that tall", async () => {
    const layout = stubLayout();
    const v = mount();
    const [init] = v.host.requests("ui/initialize");
    expect(init?.params).toMatchObject({ protocolVersion: "2026-01-26" });
    const { s, rt, port } = await live(v);
    expect(v.host.notes("ui/notifications/initialized")).toHaveLength(1);
    expect(s.url).toBe(`wss://${HOST.shell}/ws/${ID}`);
    expect(s.protocols).toEqual(["kartka.v1", SESSION]);
    // The viewer declares navigation (9.12): the card's first entry, which rt fills with its view; and `go` (9.13).
    expect(port).toEqual({
      kartka: "port",
      v: BRIDGE_VERSION,
      base: CONTENT("ct1", "v1-aaaaaaaa"),
      nav: { v: 1, at: { i: 0, h: "" }, go: true },
    });
    expect(await rt.kartka.me()).toEqual({ level: "data", person: "Alice" });
    // Inline: rt locked the page's scrolling on the viewer's word.
    expect(overflow()).toBe("hidden");

    // Until rt reports, the frame is c tall in a card at the loading height.
    expect(v.cardHeight()).toBe(`${CARD_LINE_PX}px`);
    await layout.grow(300);
    expect(v.cardHeight()).toBe("300px");
    expect(v.iframes()[0]?.style.height).toBe("300px");
    expect(v.shown("fade")).toBe(false);
    expect(v.sizes().at(-1)).toEqual({ width: 400, height: 300 });
  });

  it("a tall page: the card stops at about 500 px with the fade and Open fully; fullscreen unlocks it; inline locks it again", async () => {
    const layout = stubLayout();
    const v = mount();
    await live(v);
    await layout.grow(1200);
    expect(v.cardHeight()).toBe(`${CARD_INLINE_MAX_PX}px`);
    expect(v.shown("fade")).toBe(true);
    expect(v.text("more")).toBe("Open fully");
    expect(v.sizes().at(-1)).toEqual({ width: 400, height: CARD_INLINE_MAX_PX });
    expect(overflow()).toBe("hidden");

    // The click asks the host at once; once granted, the page fills the view and scrolls on its own.
    document.querySelector<HTMLButtonElement>(".more")!.click();
    const req = v.host.requests("ui/request-display-mode").at(-1);
    expect(req?.params).toEqual({ mode: "fullscreen" });
    const sent = v.sizes().length;
    v.answer(req, { mode: "fullscreen" });
    await tick();
    expect(document.documentElement.classList.contains("full")).toBe(true);
    expect(v.cardHeight()).toBe("");
    expect(v.shown("fade")).toBe(false);
    expect(overflow()).toBe("");
    // A taller page in fullscreen says nothing to the host.
    await layout.grow(1500);
    expect(v.sizes()).toHaveLength(sent);

    // Back inline: clipped and locked again, and the host hears the size again.
    v.notify("ui/notifications/host-context-changed", { displayMode: "inline" });
    await tick();
    expect(document.documentElement.classList.contains("full")).toBe(false);
    expect(v.cardHeight()).toBe(`${CARD_INLINE_MAX_PX}px`);
    expect(v.shown("fade")).toBe(true);
    expect(overflow()).toBe("hidden");
    expect(v.sizes().at(-1)).toEqual({ width: 400, height: CARD_INLINE_MAX_PX });
  });

  it("data both ways: the page's write reaches the socket, and a change from elsewhere reaches the page", async () => {
    stubLayout();
    const v = mount();
    const { s, rt } = await live(v);
    const db = await rt.kartka.use("db");
    if (db === null) throw new Error("no db");
    const seen: unknown[] = [];
    db.doc("tasks/t1").onSnapshot((d) => seen.push(d.data()));
    await tick();
    expect(seen.at(-1)).toEqual({ title: "Bread", done: false, at: 1 });

    const done = db.doc("tasks/t1").update({ done: true });
    await vi.advanceTimersByTimeAsync(1000);
    const w = s.messages().find((m) => m.t === "write");
    if (w === undefined || w.t !== "write") throw new Error("no write sent");
    expect(w.ops).toEqual([{ op: "update", path: "tasks/t1", data: { done: true } }]);
    s.recv({ t: "ack", rid: w.rid, results: [{ path: "tasks/t1", v: 3, seq: 6 }] });
    await tick();
    await expect(done).resolves.toBeUndefined();

    s.recv({
      t: "changes",
      seq: 7,
      docs: [{ path: "tasks/t1", id: "t1", data: { title: "Milk", done: true, at: 1 }, v: 4, seq: 7 }],
    });
    await tick();
    expect(seen.at(-1)).toEqual({ title: "Milk", done: true, at: 1 });
  });

  it("reload: the new rev's HTML replaces the frame, and a fresh rt gets a port with the new base", async () => {
    const layout = stubLayout();
    let html = PAGE("v1");
    const v = mount(() => html);
    const first = await live(v);
    await layout.grow(320);
    expect(v.fetch).toHaveBeenCalledTimes(1);
    expect(v.fetch.mock.calls[0]?.[0]).toBe(`${CONTENT("ct1", "v1-aaaaaaaa")}index.html`);

    html = PAGE("v2");
    first.s.recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 24 * 3600_000 });
    await tick();
    expect(v.fetch).toHaveBeenCalledTimes(2);
    expect(v.fetch.mock.calls[1]?.[0]).toBe(`${CONTENT("ct2", "v2-bbbbbbbb")}index.html`);
    // The new frame waits on top of the old one until its rt is ready (9.12).
    const frames = v.iframes();
    expect(frames).toHaveLength(2);
    expect(frames[1]?.srcdoc).toContain("<title>v2</title>");
    expect(frames[1]?.srcdoc).toContain(`<base href="${CONTENT("ct2", "v2-bbbbbbbb")}">`);
    expect(frames[1]?.classList.contains("wait")).toBe(true);
    // The card keeps its last height while the new page has not reported yet.
    expect(v.cardHeight()).toBe("320px");

    first.rt.stop();
    const second = await attachPage(v);
    expect(second.port).toMatchObject({
      kartka: "port",
      v: BRIDGE_VERSION,
      base: CONTENT("ct2", "v2-bbbbbbbb"),
      nav: { v: 1, at: { i: 0, h: "" }, go: true },
    });
    expect(await second.rt.kartka.me()).toEqual({ level: "data", person: "Alice" });
    // rt applies its start entry after the page's scripts, then says nav.ready: the old frame goes.
    await vi.advanceTimersByTimeAsync(0);
    expect(v.iframes()).toEqual([frames[1]]);
    expect(frames[1]?.classList.contains("wait")).toBe(false);
    await layout.grow(200);
    expect(v.cardHeight()).toBe("200px");
  });

  it("viewer_open refused: the fallback card with the title and an Open button to the browser address; no socket", async () => {
    stubLayout();
    const v = mount();
    await v.begin();
    v.answer(v.host.requests("tools/call").at(-1), toolText({ error: "not_found" }, true));
    await tick();
    expect(v.sockets).toHaveLength(0);
    expect(v.iframes()).toHaveLength(0);
    expect(v.shown("fallback")).toBe(true);
    expect(v.text("title")).toBe("Groceries");
    expect(v.text("reason")).toBe("Artifact not found.");
    document.querySelector<HTMLButtonElement>(".open")!.click();
    expect(v.host.requests("ui/open-link").at(-1)?.params).toEqual({ url: OPEN });
    expect(v.sizes().at(-1)?.height).toBeGreaterThanOrEqual(CARD_LINE_PX);
  });
});
