// A tap on a kartka: link in chat (ARCHITECTURE 9.13 item 9): the viewer asks the host to open
// the target's /open/<id> in the browser (ui/open-link), through the gate of the viewer's activation, one request at
// a time. Nothing opens in place, and the card's memory history does not change.
import { NAV_GATE } from "@kartka/proto/pacing";
import { ORIGIN } from "@kartka/site/hosts";
import { openUrl } from "@kartka/site/address";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OPEN_LINK_TIMEOUT_MS, Viewer, type ViewerDeps } from "../../src/viewer/app.ts";
import { FakeHost, type Msg } from "./host-fakes.ts";
import { fakeClock, FakeMessageChannel, FakeSocket, Page, tick, welcome } from "./shell-fakes.ts";

const NOW = Date.UTC(2026, 11, 23, 12);
const ID = "abc123def456";
const B = "bbbbbbbbbbbb";
const OPEN = `${ORIGIN.shell}/open/${ID}`;
const SESSION = "vlAb3_x-Z9.1798000000.BBBBBBBBBBBBBBBBBBBBBB";
const PAGE = "<!doctype html><html><head><title>p</title></head><body></body></html>";
const CTX = {
  displayMode: "inline",
  availableDisplayModes: ["inline", "fullscreen"],
  containerDimensions: { width: 400, maxHeight: 2000 },
};

const toolText = (body: unknown) => ({ content: [{ type: "text", text: JSON.stringify(body) }] });

async function mount(active = true, shown = { v: true }) {
  const host = new FakeHost();
  const sockets: FakeSocket[] = [];
  let on = active;
  const viewer = new Viewer({
    doc: document,
    host,
    socket: (url, protocols, cb) => {
      const s = new FakeSocket(url, protocols, cb);
      sockets.push(s);
      return s;
    },
    fetch: vi.fn<ViewerDeps["fetch"]>(async () => ({ status: 200, text: async () => PAGE }) as unknown as Response),
    width: () => 400,
    visible: () => shown.v,
    frame: () => {},
    clock: fakeClock(),
    activation: () => on,
  });
  viewer.start();
  const send = (data: unknown): void => viewer.onMessage({ source: host, data });
  const answer = (req: Msg | undefined, result: unknown): void => {
    if (req === undefined) throw new Error("no request");
    send({ jsonrpc: "2.0", id: req.id, result });
  };
  answer(host.requests("ui/initialize")[0], {
    protocolVersion: "2026-01-26",
    hostInfo: { name: "h" },
    hostCapabilities: {},
    hostContext: CTX,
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
  sockets.at(-1)!.on.open();
  sockets.at(-1)!.recv(welcome());
  await tick();
  const win = document.querySelector<HTMLIFrameElement>("iframe.frame")!.contentWindow!;
  const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
  viewer.onMessage({ source: win, data: { kartka: "hello", v: 1 } });
  const call = post.mock.calls.at(-1) as unknown as [Record<string, unknown>, string, unknown[]];
  const page = new Page(call[2][0] as never);
  await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
  return {
    viewer,
    host,
    page,
    sockets,
    port: call[0],
    opens: () => host.requests("ui/open-link"),
    answer,
    act: (v: boolean) => {
      on = v;
    },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("nav.go in chat", () => {
  it("declares go, and a tap sends one ui/open-link with the target's /open/<id> and its row", async () => {
    const v = await mount();
    expect(v.port).toMatchObject({ nav: { go: true } });
    expect(await v.page.call("nav.go", { id: B, row: "borscht", title: "List" })).toMatchObject({ result: null });
    expect(v.opens().map((r) => r.params)).toEqual([{ url: `${openUrl(B as never)}#borscht` }]);
    expect(v.opens()[0]!.params).toEqual({ url: `${ORIGIN.shell}/open/${B}#borscht` });
    // Nothing opens in place: one socket, the same frame, the same memory history.
    expect(v.sockets).toHaveLength(1);
    expect(document.querySelectorAll("iframe.frame")).toHaveLength(1);
    expect(v.page.notifications("nav.state")).toEqual([]);
    expect(await v.page.call("nav.push", { kind: "view", e: "a.2", h: "#x" })).toMatchObject({
      result: { pushed: true, i: 1 },
    });
  });

  it("a hidden card sends nothing", async () => {
    const shown = { v: true };
    const v = await mount(true, shown);
    shown.v = false;
    expect(await v.page.call("nav.go", { id: B })).toMatchObject({ result: null });
    expect(v.opens()).toEqual([]);
  });

  it("without a row the address has no fragment", async () => {
    const v = await mount();
    await v.page.call("nav.go", { id: B });
    expect(v.opens().map((r) => r.params)).toEqual([{ url: `${ORIGIN.shell}/open/${B}` }]);
  });

  it("one request at a time: a second while the first has no answer sends nothing; after the answer and the gap, one more", async () => {
    const v = await mount();
    await v.page.call("nav.go", { id: B });
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await v.page.call("nav.go", { id: B, row: "x" });
    expect(v.opens()).toHaveLength(1);
    v.answer(v.opens()[0], {});
    await tick();
    await v.page.call("nav.go", { id: B, row: "y" });
    expect(v.opens()).toHaveLength(2);
  });

  it("the wait ends at OPEN_LINK_TIMEOUT_MS when the host never answers", async () => {
    const v = await mount();
    await v.page.call("nav.go", { id: B });
    vi.advanceTimersByTime(OPEN_LINK_TIMEOUT_MS);
    await tick();
    await v.page.call("nav.go", { id: B, row: "late" });
    expect(v.opens()).toHaveLength(2);
  });

  it("within NAV_GATE.gapMs of the last request nothing goes", async () => {
    const v = await mount();
    await v.page.call("nav.go", { id: B });
    v.answer(v.opens()[0], {});
    await tick();
    vi.advanceTimersByTime(NAV_GATE.gapMs - 10);
    await v.page.call("nav.go", { id: B });
    expect(v.opens()).toHaveLength(1);
  });

  it("without activation nothing goes, also after the gap; a tap of the person opens it (DECISIONS 113)", async () => {
    const v = await mount(false);
    for (let k = 0; k < NAV_GATE.windowMax + 3; k++) {
      vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
      await v.page.call("nav.go", { id: B });
    }
    // Past the wait for a late activation (PR-F1): none came.
    vi.advanceTimersByTime(NAV_GATE.lateMs);
    expect(v.opens()).toHaveLength(0);
    v.act(true);
    await v.page.call("nav.go", { id: B, row: "tap" });
    expect(v.opens().at(-1)?.params).toEqual({ url: `${ORIGIN.shell}/open/${B}#tap` });
  });

  it("a tap whose activation reaches the viewer after its nav.go still opens (PR-F1: the frame is in another process)", async () => {
    const v = await mount(false);
    await v.page.call("nav.go", { id: B, row: "tap" });
    vi.advanceTimersByTime(14);
    v.act(true);
    vi.advanceTimersByTime(50);
    expect(v.opens().map((r) => r.params)).toEqual([{ url: `${ORIGIN.shell}/open/${B}#tap` }]);
  });

  it("a host error answer ends the wait too", async () => {
    const v = await mount();
    await v.page.call("nav.go", { id: B });
    v.viewer.onMessage({
      source: v.host,
      data: { jsonrpc: "2.0", id: v.opens()[0]!.id, error: { code: -32000, message: "no" } },
    });
    await tick();
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await v.page.call("nav.go", { id: B });
    expect(v.opens()).toHaveLength(2);
  });
});
