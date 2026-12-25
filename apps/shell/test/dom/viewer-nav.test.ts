// Navigation inside a card in the chat viewer (ARCHITECTURE 9.7, 9.12): a memory stack, never the host's history;
// the back bar above the frame and its 28 px in the card's height; another file of the card fetched and mounted with
// its own <base>; the new frame waiting on top of the old one.
import { NAV_REVEAL_MAX_MS, NAV_VERSION } from "@kartka/proto/nav";
import { CARD_INLINE_MAX_PX } from "@kartka/proto/viewer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Viewer, type ViewerDeps } from "../../src/viewer/app.ts";
import { BACK_BAR_PX } from "../../src/viewer/layout.ts";
import { FakeHost, type Msg } from "./host-fakes.ts";
import { fakeClock, FakeMessageChannel, FakeSocket, Page, tick, welcome } from "./shell-fakes.ts";
import { ORIGIN } from "@kartka/site/hosts";

const NOW = Date.UTC(2026, 11, 23, 12);
const ID = "abc123def456";
const OPEN = `${ORIGIN.shell}/open/${ID}`;
const SESSION = "vlAb3_x-Z9.1798000000.BBBBBBBBBBBBBBBBBBBBBB";
const ROOT = `${ORIGIN.content}/${ID}/ct1/v1-aaaaaaaa/`;
const PAGE = (body: string): string => `<!doctype html><html><head><title>p</title></head><body>${body}</body></html>`;
const CTX = {
  displayMode: "inline",
  availableDisplayModes: ["inline", "fullscreen"],
  containerDimensions: { width: 400, maxHeight: 2000 },
};

function toolText(body: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

function mount() {
  const host = new FakeHost();
  const sockets: FakeSocket[] = [];
  const frames: (() => void)[] = [];
  const fetch = vi.fn<ViewerDeps["fetch"]>(
    async (url) => ({ status: 200, text: async () => PAGE(String(url)) }) as unknown as Response,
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
    frame: (cb) => void frames.push(cb),
    clock: fakeClock(),
    activation: () => true,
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
    fetch,
    socket: () => sockets.at(-1)!,
    iframes: () => [...document.querySelectorAll<HTMLIFrameElement>("iframe.frame")],
    bar: () => document.querySelector<HTMLElement>(".bar")!,
    back: () => document.querySelector<HTMLButtonElement>(".bar .back")!,
    cardHeight: () => document.querySelector<HTMLElement>(".card")!.style.height,
    sizes: () => {
      for (const f of frames.splice(0)) f();
      return host.notes("ui/notifications/size-changed") as { width: number; height: number }[];
    },
    live: async (ctx: Record<string, unknown> = CTX) => {
      answer(host.requests("ui/initialize")[0], {
        protocolVersion: "2026-01-26",
        hostInfo: { name: "h" },
        hostCapabilities: {},
        hostContext: ctx,
      });
      await tick();
      send({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: toolText({ id: ID, title: "Groceries", version: 1, open_url: OPEN }),
      });
      await tick();
      answer(
        host.requests("tools/call").at(-1),
        toolText({ id: ID, title: "Groceries", session: SESSION, exp: Date.now() + 600_000, open_url: OPEN }),
      );
      await tick();
      const s = sockets.at(-1)!;
      s.on.open();
      s.recv(welcome());
      await tick();
    },
    /** The bridge hello from the newest frame; returns the port message and the page's end. */
    hello: () => {
      const win = v.iframes().at(-1)?.contentWindow;
      if (!win) throw new Error("no frame window");
      const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
      viewer.onMessage({ source: win, data: { kartka: "hello", v: 1 } });
      const call = post.mock.calls.at(-1) as unknown as [Record<string, unknown>, string, unknown[]] | undefined;
      if (!call) throw new Error("no port");
      return { message: call[0], page: new Page(call[2][0] as never) };
    },
  };
  return v;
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the chat viewer's memory history", () => {
  it("the back bar shows after a push, counts its 28 px, steps back on a click and hides at the first entry", async () => {
    const v = mount();
    await v.live();
    const { message, page } = v.hello();
    expect(message["nav"]).toEqual({ v: NAV_VERSION, at: { i: 0, h: "" }, go: true });
    await page.call("ui.resize", { height: 300 });
    expect(v.cardHeight()).toBe("300px");
    expect(v.bar().hidden).toBe(true);
    const len = history.length;

    await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
    expect(await page.call("nav.push", { kind: "view", e: "a.2", h: "#photo", s: { photo: 1 } })).toMatchObject({
      result: { pushed: true, i: 1 },
    });
    // The host's tab history is never touched.
    expect(history.length).toBe(len);
    expect(v.bar().hidden).toBe(false);
    expect(v.back().getAttribute("aria-label")).toBe("Back");
    expect(v.cardHeight()).toBe(`${300 + BACK_BAR_PX}px`);
    expect(v.sizes().at(-1)).toEqual({ width: 400, height: 300 + BACK_BAR_PX });

    v.back().click();
    await tick(40);
    expect(page.notifications("nav.state")).toEqual([{ i: 0, e: "a.1", h: "" }]);
    expect(v.bar().hidden).toBe(true);
    expect(v.cardHeight()).toBe("300px");
  });

  it("a page's history.back() goes to the stack, never further than the card's first entry", async () => {
    const v = mount();
    await v.live();
    const { page } = v.hello();
    await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
    await page.call("nav.step", { n: -1 });
    expect(page.notifications("nav.state")).toEqual([]);
    await page.call("nav.push", { kind: "dialog" });
    await page.call("nav.step", { n: -5 });
    await tick(40);
    expect(page.notifications("nav.state")).toEqual([{ i: 0, e: "a.1", h: "" }]);
  });

  it("with the bar a tall page's frame is c - 28 px, so the card stays within c", async () => {
    const v = mount();
    await v.live();
    const { page } = v.hello();
    await page.call("ui.resize", { height: 2000 });
    expect(v.cardHeight()).toBe(`${CARD_INLINE_MAX_PX}px`);
    await page.call("nav.push", { kind: "view", e: "a.2", h: "#x" });
    expect(v.cardHeight()).toBe(`${CARD_INLINE_MAX_PX}px`);
    expect(v.iframes().at(-1)?.style.height).toBe(`${CARD_INLINE_MAX_PX - BACK_BAR_PX}px`);
  });

  it("a problem over the card hides the bar, and the card loses its 28 px", async () => {
    const v = mount();
    await v.live();
    const { page } = v.hello();
    await page.call("ui.resize", { height: 300 });
    await page.call("nav.push", { kind: "view", e: "a.2", h: "#x" });
    expect(v.cardHeight()).toBe(`${300 + BACK_BAR_PX}px`);
    v.socket().recv({ t: "bye", reason: "deleted" });
    await tick();
    expect(v.bar().hidden).toBe(true);
    expect(v.cardHeight()).not.toBe(`${300 + BACK_BAR_PX}px`);
    expect(v.sizes().at(-1)?.height).not.toBe(300 + BACK_BAR_PX);
  });

  it("the bar shows in fullscreen too", async () => {
    const v = mount();
    await v.live({ ...CTX, displayMode: "fullscreen" });
    const { page } = v.hello();
    // rt reports its height in chat; until then the loading line covers the card and the bar waits.
    await page.call("ui.resize", { height: 300 });
    await page.call("nav.push", { kind: "zoom", z: "0:" });
    expect(v.bar().hidden).toBe(false);
    expect(v.cardHeight()).toBe("");
  });

  it("another file: the viewer fetches it and mounts it with its own <base>; the port's base stays the root", async () => {
    const v = mount();
    await v.live();
    const first = v.hello();
    await first.page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
    first.page.send("nav.push", { kind: "view", e: "a.2", h: "#top", p: "recipes/borsch.html" });
    await tick(40);
    expect(v.fetch.mock.calls.at(-1)?.[0]).toBe(`${ROOT}recipes/borsch.html`);
    const frames = v.iframes();
    expect(frames).toHaveLength(2);
    expect(frames[1]?.getAttribute("srcdoc")).toContain(`<base href="${ROOT}recipes/borsch.html">`);
    expect(frames[1]?.classList.contains("wait")).toBe(true);
    const second = v.hello();
    expect(second.message).toEqual({
      kartka: "port",
      v: 1,
      base: ROOT,
      nav: { v: NAV_VERSION, at: { i: 1, e: "a.2", h: "#top" }, go: true },
    });
    await second.page.call("nav.ready");
    expect(v.iframes()).toEqual([frames[1]]);
    expect(frames[1]?.classList.contains("wait")).toBe(false);
    expect(v.bar().hidden).toBe(true);
    // Back: index.html again, in a new frame.
    await second.page.call("ui.resize", { height: 200 });
    expect(v.bar().hidden).toBe(false);
    v.back().click();
    await tick(40);
    expect(v.fetch.mock.calls.at(-1)?.[0]).toBe(`${ROOT}index.html`);
    expect(v.iframes().at(-1)?.getAttribute("srcdoc")).toContain(`<base href="${ROOT}">`);
  });

  it("a new version whose frame sends no nav.ready in NAV_REVEAL_MAX_MS (a slow restore, no rt) shows then", async () => {
    const v = mount();
    await v.live();
    v.hello();
    v.socket().recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 86_400_000 });
    await tick(40);
    const [old, next] = v.iframes();
    expect(next?.classList.contains("wait")).toBe(true);
    expect(next?.hasAttribute("inert")).toBe(true);
    expect(next?.getAttribute("aria-hidden")).toBe("true");
    expect(old?.hasAttribute("inert")).toBe(true);
    v.hello();
    vi.advanceTimersByTime(NAV_REVEAL_MAX_MS - 1);
    expect(old?.isConnected).toBe(true);
    vi.advanceTimersByTime(1);
    expect(old?.isConnected).toBe(false);
    expect([next?.classList.contains("wait"), next?.hasAttribute("inert"), next?.hasAttribute("aria-hidden")]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("the card's stack goes with the card: a torn-down viewer answers nothing more", async () => {
    const v = mount();
    await v.live();
    const { page } = v.hello();
    await page.call("ui.resize", { height: 300 });
    await page.call("nav.push", { kind: "view", e: "a.2", h: "#x" });
    expect(v.bar().hidden).toBe(false);
    v.viewer.onMessage({ source: v.host, data: { jsonrpc: "2.0", id: 5, method: "ui/resource-teardown" } });
    await tick();
    expect(v.iframes()).toEqual([]);
    // The stack went with the card: Back now does nothing.
    const fetched = v.fetch.mock.calls.length;
    v.back().click();
    await tick(40);
    expect(page.notifications("nav.state")).toEqual([]);
    expect(v.fetch.mock.calls.length).toBe(fetched);
    expect(v.iframes()).toEqual([]);
  });
});
