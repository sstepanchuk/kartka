// Smoke tests for shell.ts under happy-dom. shell.ts runs main() on import, so each test sets the address, the
// DOM and a fake WebSocket first, then imports a fresh copy.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TEXT } from "../../src/shell/app.ts";
import { createFrame, openExternal, readContentBase, socketUrl, statusView } from "../../src/shell/dom.ts";
import { NAV_RUN_RE } from "../../src/shell/nav.ts";
import { HOST, ORIGIN } from "@kartka/core/hosts";

const ID = "abc123def456";
const TOKEN = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";

class FakeWebSocket {
  static last: FakeWebSocket | null = null;
  readonly url: string;
  readonly protocols: string[];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number }) => void) | null = null;
  readonly sent: string[] = [];

  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
    FakeWebSocket.last = this;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {}
}

async function loadShellAt(path: string): Promise<string> {
  // A state left by an earlier test stays, as the browser keeps history.state across a reload.
  history.replaceState(history.state, "", path);
  // A closed local port, so a mounted frame never reaches the network.
  document.head.innerHTML = '<meta name="kartka-content-origin" content="http://127.0.0.1:9">';
  document.body.innerHTML =
    '<p id="status" class="status" role="status"></p><main id="stage"></main><p class="agents">a</p>';
  vi.resetModules();
  await import("../../src/shell.ts");
  return document.getElementById("status")?.textContent ?? "";
}

describe("shell.ts", () => {
  beforeEach(() => {
    vi.resetModules();
    FakeWebSocket.last = null;
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  });

  it("says there is no artifact at a non-artifact address and opens no socket", async () => {
    expect(await loadShellAt("/")).toBe("No artifact at this address.");
    expect(FakeWebSocket.last).toBeNull();
  });

  it("puts the bar between #status and #stage, and the note first in #stage, over the card (9.13 items 5 and 7)", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/`);
    expect([...document.body.children].map((e) => e.id || e.className)).toEqual(["status", "back", "stage", "agents"]);
    expect([...document.getElementById("stage")!.children].map((e) => e.id || e.className)).toEqual(["note", "card"]);
  });

  it("starts loading at /<id>/<token>/ with the token only in the subprotocol", async () => {
    expect(await loadShellAt(`/${ID}/${TOKEN}/`)).toBe(TEXT.loading);
    const ws = FakeWebSocket.last;
    expect(ws?.url).toBe(`${location.protocol === "http:" ? "ws:" : "wss:"}//${location.host}/ws/${ID}`);
    expect(ws?.protocols).toEqual(["kartka.v1", TOKEN]);
    ws?.onopen?.();
    expect(ws?.sent).toEqual(['{"t":"hello"}']);
  });

  it("a welcome mounts the sandboxed frame in the stage and hides the status bar", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/`);
    const ws = FakeWebSocket.last;
    ws?.onopen?.();
    ws?.onmessage?.({
      data: JSON.stringify({
        t: "welcome",
        level: "data",
        person: "P",
        version: 1,
        rev: "v1-aaaaaaaa",
        ct: "1.x",
        ctExp: Date.now() + 1e8,
        seq: 0,
        docs: [],
      }),
    });
    const frame = document.querySelector("#stage iframe");
    expect(frame?.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(frame?.getAttribute("src")).toBe(`http://127.0.0.1:9/${ID}/1.x/v1-aaaaaaaa/index.html`);
    expect(document.body.classList.contains("has-frame")).toBe(true);
    expect(document.getElementById("status")?.hidden).toBe(true);
    ws?.onmessage?.({ data: JSON.stringify({ t: "bye", reason: "revoked" }) });
    expect(document.querySelector("#stage iframe")).toBeNull();
    expect(document.body.classList.contains("has-frame")).toBe(false);
    expect(document.getElementById("status")?.textContent).toBe(TEXT.revoked);
  });
});

describe("shell.ts bridge listener", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  });

  it("answers a hello only from the mounted iframe's contentWindow", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/`);
    const ws = FakeWebSocket.last;
    ws?.onopen?.();
    ws?.onmessage?.({
      data: JSON.stringify({ t: "welcome", level: "view", person: "P", version: 1, rev: "v1-aaaaaaaa", ct: "1.x", ctExp: Date.now() + 1e8, seq: 0, docs: [] }),
    });
    const frame = document.querySelector<HTMLIFrameElement>("#stage iframe");
    if (!frame) throw new Error("no frame");
    // happy-dom gives no window while iframe loading is disabled; the shell reads contentWindow at message time.
    const posted = vi.fn();
    const win = { postMessage: posted };
    Object.defineProperty(frame, "contentWindow", { value: win, configurable: true });
    const foreign = { postMessage: vi.fn() };
    window.dispatchEvent(new MessageEvent("message", { data: { kartka: "hello", v: 1 }, source: foreign as never }));
    window.dispatchEvent(new MessageEvent("message", { data: { kartka: "hello", v: 1 }, source: window as never }));
    expect(posted).not.toHaveBeenCalled();
    expect(foreign.postMessage).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent("message", { data: { kartka: "hello", v: 1 }, source: win as never }));
    expect(posted).toHaveBeenCalledTimes(1);
    // The shell declares navigation (9.12) with the entry the frame starts at: a first open, no fragment. It takes
    // nav.go too (9.13).
    expect(posted.mock.calls[0]?.[0]).toEqual({ kartka: "port", v: 1, nav: { v: 1, at: { i: 0, h: "" }, go: true } });
    ws?.onmessage?.({ data: JSON.stringify({ t: "bye", reason: "deleted" }) });
  });
});

describe("shell.ts navigation (9.12)", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });
  afterEach(() => {
    history.replaceState(null, "", "/");
    vi.unstubAllGlobals();
  });

  it("a first open makes the current top entry the card's first one, with the address's fragment", async () => {
    await loadShellAt(`/${ID}/${TOKEN}/#photo-1`);
    // A first open makes a new run (9.13 item 4).
    expect(history.state).toEqual({ kartka: 1, c: ID, i: 0, h: "#photo-1", r: expect.stringMatching(NAV_RUN_RE) });
    expect(location.pathname).toBe(`/${ID}/${TOKEN}/`);
    expect(location.hash).toBe("#photo-1");
    const ws = FakeWebSocket.last;
    ws?.onopen?.();
    ws?.onmessage?.({
      data: JSON.stringify({ t: "welcome", level: "view", person: "P", version: 1, rev: "v1-aaaaaaaa", ct: "1.x", ctExp: Date.now() + 1e8, seq: 0, docs: [] }),
    });
    // The frame opens at the entry's fragment.
    expect(document.querySelector("#stage iframe")?.getAttribute("src")).toBe(`http://127.0.0.1:9/${ID}/1.x/v1-aaaaaaaa/index.html#photo-1`);
    // Esc in the shell page at the card's first entry leaves the tab's history alone.
    const len = history.length;
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await Promise.resolve();
    expect([history.length, location.hash]).toEqual([len, "#photo-1"]);
    ws?.onmessage?.({ data: JSON.stringify({ t: "bye", reason: "deleted" }) });
  });

  it("a fragment out of form is not kept; another card's state counts as a first open", async () => {
    history.replaceState({ kartka: 1, c: "zzz999zzz999", i: 3, h: "#x" }, "", "/");
    await loadShellAt(`/${ID}/${TOKEN}/#${"a".repeat(300)}`);
    expect(history.state).toEqual({ kartka: 1, c: ID, i: 0, h: "", r: expect.stringMatching(NAV_RUN_RE) });
    expect(location.hash).toBe("");
  });
});

describe("dom helpers", () => {
  it("createFrame: sandbox without same-origin or popups, no referrer", () => {
    const f = createFrame(document, `${ORIGIN.content}/x/1.y/v1-aaaaaaaa/index.html`);
    expect(f.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(f.getAttribute("src")).toBe(`${ORIGIN.content}/x/1.y/v1-aaaaaaaa/index.html`);
    expect(f.getAttribute("style")).toBeNull();
    expect(f.getAttribute("name")).toBeNull();
    expect(createFrame(document, `${ORIGIN.content}/x`, 'kartka-local:x:{"a":1}').name).toBe('kartka-local:x:{"a":1}');
  });

  it("readContentBase: production by default, a bare http(s) origin from the meta tag", () => {
    document.head.innerHTML = "";
    expect(readContentBase(document)).toBe(ORIGIN.content);
    const meta = document.createElement("meta");
    meta.name = "kartka-content-origin";
    document.head.append(meta);
    for (const [value, want] of [
      ["http://localhost:8788", "http://localhost:8788"],
      ["http://localhost:8788/", "http://localhost:8788"],
      ["http://localhost:8788/x", ORIGIN.content],
      ["javascript:alert(1)", ORIGIN.content],
      ["nonsense", ORIGIN.content],
    ] as const) {
      meta.content = value;
      expect(readContentBase(document), value).toBe(want);
    }
    document.head.innerHTML = "";
  });

  it("openExternal opens a new context with noopener,noreferrer", () => {
    const open = vi.fn();
    openExternal({ open }, "https://example.com/x");
    expect(open).toHaveBeenCalledWith("https://example.com/x", "_blank", "noopener,noreferrer");
  });

  it("socketUrl follows the page's scheme and host", () => {
    expect(socketUrl({ protocol: "https:", host: `${HOST.shell}` }, ID as never)).toBe(`wss://${HOST.shell}/ws/${ID}`);
    expect(socketUrl({ protocol: "http:", host: "localhost:8787" }, ID as never)).toBe(`ws://localhost:8787/ws/${ID}`);
  });

  it("statusView writes text, never markup, and hides when empty", () => {
    const el = document.createElement("p");
    const show = statusView(el);
    show("<b>x</b>");
    expect(el.textContent).toBe("<b>x</b>");
    expect(el.children).toHaveLength(0);
    expect(el.hidden).toBe(false);
    show(null);
    expect(el.hidden).toBe(true);
  });
});
