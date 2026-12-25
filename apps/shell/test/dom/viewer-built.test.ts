// The chat viewer as the build makes it (viewer.gen.ts, ARCHITECTURE 9.7): its own inline script, run under
// happy-dom, with the real rt (src) as the page. The other viewer tests import src/, so only this one sees what the
// build does to the code (minify, shortened names). Faked: the MCP Apps host (window.parent), WebSocket, fetch and
// MessageChannel. One run from the handshake to data both ways.
import { BRIDGE_VERSION } from "@kartka/proto/bridge";
import type { ClientMessage, ServerMessage } from "@kartka/proto/ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import VIEWER_HTML from "../../../core/src/generated/viewer.gen.ts";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";
import { FakeHost, type Msg } from "./host-fakes.ts";
import { FakeMessageChannel, tick, welcome } from "./shell-fakes.ts";
import { HOST, ORIGIN } from "@kartka/site/hosts";

const NOW = Date.UTC(2026, 11, 21, 12);
const ID = "abc123def456";
const OPEN = `${ORIGIN.shell}/open/${ID}`;
const SESSION = "vm0wner_1.1798000000.BBBBBBBBBBBBBBBBBBBBBB";
const CONTENT = `${ORIGIN.content}/${ID}/ct1/v1-aaaaaaaa/`;
// What u.kartka serves, rt already inlined (3.4). Here rt is started by the test, so the HTML has no script.
const PAGE = "<!doctype html><html><head><title>v1</title></head><body>hi</body></html>";
const CTX = {
  displayMode: "inline",
  availableDisplayModes: ["inline", "fullscreen"],
  containerDimensions: { width: 400, maxHeight: 2000 },
};

/** What browserSocketFactory gets from `new WebSocket(url, protocols)`. */
class FakeWebSocket {
  static all: FakeWebSocket[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  readonly sent: string[] = [];
  readonly url: string;
  readonly protocols: string[];
  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.all.push(this);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(): void {}
  recv(m: ServerMessage): void {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  messages(): ClientMessage[] {
    return this.sent.filter((s) => s !== "ping").map((s) => JSON.parse(s) as ClientMessage);
  }
}

function toolText(body: unknown) {
  return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

function scriptText(html: string): string {
  const m = /<script>([\s\S]*)<\/script>/.exec(html);
  if (m === null || m[1] === undefined) throw new Error("no script");
  return m[1];
}

let rt: Runtime | null = null;

beforeEach(() => {
  // performance too: the built viewer passes no clock, so the shell times its outbox by performance.now().
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
  vi.stubGlobal("WebSocket", FakeWebSocket);
  FakeWebSocket.all = [];
  document.head.innerHTML = "";
  document.body.innerHTML = "";
});

afterEach(() => {
  rt?.stop();
  rt = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the built viewer document", () => {
  it("runs: handshake, viewer_open, socket, the page frame and its port, data both ways", async () => {
    const host = new FakeHost();
    vi.spyOn(window, "parent", "get").mockReturnValue(host as unknown as Window);
    const fetch = vi.fn(
      async (_url: string | URL | Request) => ({ status: 200, text: async () => PAGE }) as unknown as Response,
    );
    vi.stubGlobal("fetch", fetch);
    const fromHost = (data: unknown): void =>
      void window.dispatchEvent(new MessageEvent("message", { data, source: host as unknown as Window }));
    const answer = (req: Msg | undefined, result: unknown): void => {
      if (req === undefined) throw new Error("no request");
      fromHost({ jsonrpc: "2.0", id: req.id, result });
    };

    // The document's script, as the host runs it: it builds the chrome in <body> and says ui/initialize.
    (0, eval)(scriptText(VIEWER_HTML));
    const [init] = host.requests("ui/initialize");
    expect(init?.params).toEqual({
      appInfo: { name: "kartka", version: "1" },
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
      protocolVersion: "2026-01-26",
    });
    answer(init, { protocolVersion: "2026-01-26", hostInfo: { name: "h" }, hostCapabilities: {}, hostContext: CTX });
    await tick();
    expect(host.notes("ui/notifications/initialized")).toHaveLength(1);

    // The card tool's result, then viewer_open with a session, then the socket.
    fromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: toolText({ id: ID, title: "Groceries", version: 1, open_url: OPEN }),
    });
    await tick();
    const open = host.requests("tools/call").at(-1);
    expect(open?.params).toMatchObject({ name: "viewer_open", arguments: { ref: OPEN } });
    answer(open, toolText({ id: ID, title: "Groceries", session: SESSION, exp: Date.now() + 600_000, open_url: OPEN }));
    await tick();
    const s = FakeWebSocket.all.at(-1);
    if (s === undefined) throw new Error("no socket");
    expect(s.url).toBe(`wss://${HOST.shell}/ws/${ID}`);
    expect(s.protocols).toEqual(["kartka.v1", SESSION]);
    s.onopen?.();
    s.recv(welcome());
    await tick();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`${CONTENT}index.html`);

    // The page frame: rt's hello reaches the viewer from the frame's window, and the port comes back to it.
    const frameWindow = [...document.querySelectorAll<HTMLIFrameElement>("iframe.frame")].at(-1)?.contentWindow;
    if (!frameWindow) throw new Error("no frame window");
    const post = vi.spyOn(frameWindow, "postMessage").mockImplementation(() => {});
    const parent = {
      postMessage: (data: unknown) =>
        void window.dispatchEvent(new MessageEvent("message", { data, source: frameWindow })),
    };
    rt = startRuntime(parent as unknown as Window, 60_000);
    const call = post.mock.calls.at(-1) as unknown as [Record<string, unknown>, string, MessagePort[]] | undefined;
    if (!call) throw new Error("the viewer answered rt's hello with no port");
    expect(call[0]).toEqual({
      kartka: "port",
      v: BRIDGE_VERSION,
      base: CONTENT,
      nav: { v: 1, at: { i: 0, h: "" }, go: true },
    });
    window.dispatchEvent(
      new MessageEvent("message", { data: call[0], source: parent as unknown as Window, ports: call[2] }),
    );
    await tick();
    expect(await rt.kartka.me()).toEqual({ level: "data", person: "Alice" });

    // Data both ways: a write reaches the socket, and a change from elsewhere reaches the page.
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
});
