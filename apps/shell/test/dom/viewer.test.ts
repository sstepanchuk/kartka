// The chat viewer (ARCHITECTURE 9.7, Q67) under happy-dom with a fake host window, fake sockets and a fake fetch:
// the MCP Apps handshake, the ref rule, viewer_open and its failures, the srcdoc frame, heights and display modes,
// the fallback card, uploads and the page's Web Storage in the card's memory. The Shell inside is the real one in chat mode.
import { RPC_ERROR } from "@kartka/proto/bridge";
import { STORAGE_NAME_PREFIX } from "@kartka/proto/storage";
import { CARD_LINE_PX, VIEW_REFRESH_MARGIN_MS } from "@kartka/proto/viewer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SESSION_DROP_AFTER } from "../../src/client/shell.ts";
import { PAGE_RETRY_MS } from "../../src/client/frames.ts";
import { LINES, STATUS_TEXT, VIEWER_TEXT } from "../../src/shell/strings.ts";
import { finalLineKey } from "../../src/client/faults.ts";
import { BACKOFF_MAX_MS } from "../../src/client/conn.ts";
import { HANDSHAKE_TIMEOUT_MS, Viewer, VIEWER_OPEN_TIMEOUT_MS, type ViewerDeps } from "../../src/viewer/app.ts";
import { FakeHost, type Msg } from "./host-fakes.ts";
import { fakeClock, FakeMessageChannel, FakeSocket, Page, tick, welcome } from "./shell-fakes.ts";
import { HOST, ORIGIN } from "@kartka/site/hosts";

const NOW = Date.UTC(2026, 11, 21, 12);
const ID = "abc123def456";
const OTHER = "zzz999zzz999";
const OPEN = `${ORIGIN.shell}/open/${ID}`;
const LINK = `${ORIGIN.shell}/${ID}/Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA/`;
const SESSION = "vlAb3_x-Z9.1798000000.BBBBBBBBBBBBBBBBBBBBBB";
const SESSION2 = "vlAb3_x-Z9.1798000600.CCCCCCCCCCCCCCCCCCCCCC";
// What u.kartka serves: rt already inlined at the start of <head> (3.4).
const PAGE = "<!doctype html><html><head><script>/*rt*/</script><title>p</title></head><body>hi</body></html>";
const CONTENT = (ct = "ct1", rev = "v1-aaaaaaaa") => `${ORIGIN.content}/${ID}/${ct}/${rev}/`;
const CTX = {
  displayMode: "inline",
  availableDisplayModes: ["inline", "fullscreen"],
  containerDimensions: { width: 400, maxHeight: 2000 },
  theme: "dark",
};

type Fetch = ViewerDeps["fetch"];
const okPage = (html = PAGE): Response => ({ status: 200, text: async () => html }) as unknown as Response;

function toolText(body: unknown, isError = false) {
  return {
    content: [{ type: "text", text: typeof body === "string" ? body : JSON.stringify(body) }],
    ...(isError ? { isError: true } : {}),
  };
}

function mount(o: { fetch?: Fetch } = {}) {
  const host = new FakeHost();
  const sockets: FakeSocket[] = [];
  const frames: (() => void)[] = [];
  let width = 400;
  const fetch = vi.fn<Fetch>(o.fetch ?? (async () => okPage()));
  const viewer = new Viewer({
    doc: document,
    host,
    socket: (url, protocols, on) => {
      const s = new FakeSocket(url, protocols, on);
      sockets.push(s);
      return s;
    },
    fetch,
    width: () => width,
    visible: () => true,
    frame: (cb) => void frames.push(cb),
    clock: fakeClock(),
  });
  viewer.start();
  const v = {
    viewer,
    host,
    sockets,
    fetch,
    setWidth: (w: number) => {
      width = w;
    },
    send: (data: unknown) => viewer.onMessage({ source: host, data }),
    notify: (method: string, params?: unknown) => v.send({ jsonrpc: "2.0", method, params }),
    answer: (req: Msg | undefined, result: unknown) => {
      if (req === undefined) throw new Error("no request");
      v.send({ jsonrpc: "2.0", id: req.id, result });
    },
    refuse: (req: Msg | undefined, code = -32000) => {
      if (req === undefined) throw new Error("no request");
      v.send({ jsonrpc: "2.0", id: req.id, error: { code, message: "denied" } });
    },
    init: (ctx: Record<string, unknown> = CTX) =>
      v.answer(host.requests("ui/initialize")[0], {
        protocolVersion: "2026-01-26",
        hostInfo: { name: "h" },
        hostCapabilities: {},
        hostContext: ctx,
      }),
    result: (body: unknown, isError = false) => v.notify("ui/notifications/tool-result", toolText(body, isError)),
    opens: () => host.requests("tools/call"),
    /** Answers the newest viewer_open with a session. */
    session: async (over: Record<string, unknown> = {}) => {
      await tick();
      v.answer(
        v.opens().at(-1),
        toolText({ id: ID, title: "Groceries", session: SESSION, exp: Date.now() + 600_000, open_url: OPEN, ...over }),
      );
      await tick();
    },
    socket: () => {
      const s = sockets.at(-1);
      if (!s) throw new Error("no socket");
      return s;
    },
    welcome: (over: Parameters<typeof welcome>[0] = {}) => {
      const s = v.socket();
      s.on.open();
      s.recv(welcome(over));
      return s;
    },
    /** tool-result, viewer_open, socket and welcome: the page frame is mounted. */
    live: async (ctx: Record<string, unknown> = CTX) => {
      v.init(ctx);
      await tick();
      v.result({ id: ID, title: "Groceries", version: 1, open_url: OPEN });
      await v.session();
      v.welcome();
      await tick();
    },
    /** The newest frame: a new one may wait on top of the old one (9.12). */
    iframe: () => [...document.querySelectorAll<HTMLIFrameElement>("iframe.frame")].at(-1) ?? null,
    /** The page's bridge hello from the current frame; returns the port message and the page's end. */
    hello: () => {
      const win = v.iframe()?.contentWindow;
      if (!win) throw new Error("no frame window");
      const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
      viewer.onMessage({ source: win, data: { kartka: "hello", v: 1 } });
      const call = post.mock.calls.at(-1) as unknown as [Record<string, unknown>, string, unknown[]] | undefined;
      if (!call) throw new Error("no port");
      return { message: call[0], origin: call[1], page: new Page(call[2][0] as never) };
    },
    flush: () => {
      for (const f of frames.splice(0)) f();
    },
    /** Steps time to the next reconnect attempt only, so a viewer_open it sends is not timed out on the way. */
    retry: async () => {
      const opens = v.opens().length;
      const count = sockets.length;
      for (let t = 0; t <= BACKOFF_MAX_MS && v.opens().length === opens && sockets.length === count; t += 250) {
        vi.advanceTimersByTime(250);
        await tick();
      }
    },
    frames: () => frames.length,
    sizes: () => host.notes("ui/notifications/size-changed") as { width: number; height: number }[],
    card: () => document.querySelector<HTMLElement>(".card")!,
    shown: (cls: string) => !document.querySelector<HTMLElement>(`.${cls}`)!.hidden,
    text: (cls: string) => document.querySelector<HTMLElement>(`.${cls}`)!.textContent,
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

// ---------------------------------------------------------------------------------------------------------

describe("handshake", () => {
  it("sends ui/initialize, then initialized; shows the loading line and reports its height", async () => {
    const v = mount();
    const [req] = v.host.requests("ui/initialize");
    expect(req?.params).toEqual({
      appInfo: { name: "kartka", version: "1" },
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
      protocolVersion: "2026-01-26",
    });
    expect(v.host.origins.every((o) => o === "*")).toBe(true);
    v.flush();
    // Nothing goes before the host answered.
    expect(v.sizes()).toEqual([]);
    expect(v.host.notes("ui/notifications/initialized")).toEqual([]);
    v.init();
    await tick();
    expect(v.host.posted.filter((m) => m.method === "ui/notifications/initialized")).toEqual([
      { jsonrpc: "2.0", method: "ui/notifications/initialized" },
    ]);
    expect(v.shown("line")).toBe(true);
    expect(v.text("line")).toBe("Loading…");
    v.flush();
    expect(v.sizes()).toEqual([{ width: 400, height: CARD_LINE_PX }]);
    // The theme went on the chrome.
    expect(document.documentElement.style.colorScheme).toBe("dark");
  });

  it("goes on with an empty host context when the host does not answer in 10 s", async () => {
    const v = mount();
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS - 1);
    await tick();
    expect(v.host.notes("ui/notifications/initialized")).toEqual([]);
    vi.advanceTimersByTime(1);
    await tick();
    expect(v.host.notes("ui/notifications/initialized")).toHaveLength(1);
    v.flush();
    expect(v.sizes()).toEqual([{ width: 400, height: CARD_LINE_PX }]);
  });

  it("a ui/initialize answer after the timeout still brings the host context, under newer changes", async () => {
    const v = mount();
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS + 2000);
    await tick();
    expect(v.host.notes("ui/notifications/initialized")).toHaveLength(1);
    expect(v.text("more")).toBe("Open in browser");
    // A change that came before the late answer wins over it.
    v.notify("ui/notifications/host-context-changed", { theme: "light" });
    v.init({ ...CTX, theme: "dark", containerDimensions: { width: 400, maxHeight: 300 } });
    await tick();
    expect(v.host.notes("ui/notifications/initialized")).toHaveLength(1);
    expect(v.text("more")).toBe("Open fully");
    expect(document.documentElement.style.colorScheme).toBe("light");
    v.result({ id: ID, open_url: OPEN });
    await v.session();
    v.welcome();
    await tick();
    expect(v.iframe()!.style.height).toBe("300px");
    // The late display mode counts too.
    const w = mount();
    vi.advanceTimersByTime(HANDSHAKE_TIMEOUT_MS);
    await tick();
    w.init({ ...CTX, displayMode: "fullscreen" });
    expect(document.documentElement.classList.contains("full")).toBe(true);
  });

  it("request ids are random, so a reply with a guessed id settles nothing", async () => {
    const v = mount();
    const id = v.host.requests("ui/initialize")[0]?.id;
    expect(typeof id).toBe("number");
    expect(Number.isInteger(id)).toBe(true);
    // Below 2^31, for a host that keeps ids as 32-bit integers.
    expect(id).toBeGreaterThan(0);
    expect(id).toBeLessThan(2 ** 31 + 1);
    // A host reply to a page's request with a counter id: not the viewer's.
    v.send({ jsonrpc: "2.0", id: 1, result: { hostContext: { displayMode: "fullscreen" } } });
    await tick();
    expect(v.host.notes("ui/notifications/initialized")).toEqual([]);
    v.init();
    await tick();
    v.result({ id: ID, open_url: OPEN });
    await tick();
    const ids = [id, v.opens()[0]?.id];
    expect(new Set(ids).size).toBe(2);
  });

  it("answers ping with {} and an unknown host request with method-not-found", async () => {
    const v = mount();
    v.send({ jsonrpc: "2.0", id: "p1", method: "ping" });
    expect(v.host.answerTo("p1")).toEqual({ jsonrpc: "2.0", id: "p1", result: {} });
    v.send({ jsonrpc: "2.0", id: 77, method: "ui/whatever", params: {} });
    expect(v.host.answerTo(77)?.error?.code).toBe(RPC_ERROR.methodNotFound);
  });

  it("applies the host's style variables and fonts to the chrome once, and follows host-context-changed", async () => {
    const v = mount();
    v.init({
      ...CTX,
      theme: "light",
      styles: {
        variables: { "--color-background-primary": "#123456", color: "red" },
        css: { fonts: "@font-face{font-family:x}" },
      },
    });
    await tick();
    const root = document.documentElement.style;
    expect(root.getPropertyValue("--color-background-primary")).toBe("#123456");
    expect(root.getPropertyValue("color")).toBe("");
    expect(root.colorScheme).toBe("light");
    v.notify("ui/notifications/host-context-changed", {
      theme: "dark",
      styles: { css: { fonts: "@font-face{font-family:y}" } },
    });
    expect(root.colorScheme).toBe("dark");
    expect([...document.head.querySelectorAll("style")].map((s) => s.textContent)).toEqual([
      "@font-face{font-family:x}",
    ]);
  });
});

describe("which artifact (9.7 step 2)", () => {
  async function refFor(result: Record<string, unknown>): Promise<unknown> {
    const v = mount();
    v.init();
    await tick();
    v.result(result);
    await tick();
    const [call] = v.opens();
    expect(call?.params?.["name"]).toBe("viewer_open");
    return call?.params?.["arguments"];
  }

  it("uses the result's open_url when it names the result's id, else the id; never tool-input", async () => {
    expect(await refFor({ id: ID, title: "T", version: 3, rev: "v3-x", open_url: OPEN })).toEqual({ ref: OPEN });
    expect(await refFor({ id: ID, title: "T", version: 1, open_url: LINK })).toEqual({ ref: LINK });
    // Another artifact's address, a data.json address and no address at all: the id.
    expect(await refFor({ id: ID, open_url: `${ORIGIN.shell}/open/${OTHER}` })).toEqual({ ref: ID });
    expect(await refFor({ id: ID, open_url: LINK.replace(ID, OTHER) })).toEqual({ ref: ID });
    expect(await refFor({ id: ID, open_url: `${LINK}data.json` })).toEqual({ ref: ID });
    expect(await refFor({ id: ID, open_url: `https://evil.example/open/${ID}` })).toEqual({ ref: ID });
    expect(await refFor({ id: ID })).toEqual({ ref: ID });
  });

  it("ignores tool-input and a second tool-result", async () => {
    const v = mount();
    v.init();
    await tick();
    v.notify("ui/notifications/tool-input", { arguments: { ref: OTHER } });
    expect(v.opens()).toEqual([]);
    v.result({ id: ID, open_url: OPEN });
    v.result({ id: OTHER });
    await tick();
    expect(v.opens().map((r) => r.params?.["arguments"])).toEqual([{ ref: OPEN }]);
  });

  for (const [what, send] of [
    ["isError", (v: ReturnType<typeof mount>) => v.result({ error: "conflict" }, true)],
    ["an error result that looks like a card", (v: ReturnType<typeof mount>) => v.result({ id: ID }, true)],
    ["text that is not a card result", (v: ReturnType<typeof mount>) => v.result("published, maybe")],
    [
      "tool-cancelled",
      (v: ReturnType<typeof mount>) => v.notify("ui/notifications/tool-cancelled", { reason: "user" }),
    ],
  ] as const) {
    it(`collapses to height 0 and does nothing more on ${what}`, async () => {
      const v = mount();
      v.init();
      await tick();
      v.flush();
      send(v);
      v.result({ id: ID, open_url: OPEN });
      await tick();
      v.flush();
      expect(v.sizes().at(-1)).toEqual({ width: 400, height: 0 });
      expect(v.card().style.height).toBe("0px");
      expect(v.shown("line")).toBe(false);
      expect(v.opens()).toEqual([]);
      expect(v.sockets).toEqual([]);
    });
  }

  it("tool-cancelled after the card started stops it", async () => {
    const v = mount();
    await v.live();
    v.notify("ui/notifications/tool-cancelled", {});
    expect(v.socket().closedWith).toBe(1000);
    expect(v.iframe()).toBeNull();
    v.flush();
    expect(v.sizes().at(-1)?.height).toBe(0);
  });
});

describe("viewer_open and the socket (9.7 steps 3, 4, 9)", () => {
  it(`opens wss://${HOST.shell}/ws/<id> with [kartka.v1, session] and says hello`, async () => {
    const v = mount();
    v.init();
    await tick();
    v.result({ id: ID, open_url: OPEN });
    await tick();
    expect(v.sockets).toEqual([]);
    expect(v.opens()).toHaveLength(1);
    await v.session();
    expect(v.socket().url).toBe(`wss://${HOST.shell}/ws/${ID}`);
    expect(v.socket().protocols).toEqual(["kartka.v1", SESSION]);
    v.socket().on.open();
    expect(v.socket().messages()).toEqual([{ t: "hello" }]);
  });

  for (const [code, line] of [
    ["not_found", LINES.notFound],
    ["revoked", LINES.revoked],
    ["expired", LINES.expired],
    ["trashed", LINES.deleted],
    ["forbidden", LINES.forbidden],
    ["invalid", LINES.cannotOpen],
  ] as const) {
    it(`a ${code} tool error is final: the fallback card, no socket, no more tries`, async () => {
      const v = mount();
      v.init();
      await tick();
      v.result({ id: ID, title: "Groceries", open_url: LINK });
      await tick();
      v.answer(v.opens()[0], toolText({ error: code }, true));
      await tick();
      expect(LINES[finalLineKey(code)]).toBe(line);
      expect(v.shown("fallback")).toBe(true);
      expect(v.text("title")).toBe("Groceries");
      expect(v.text("reason")).toBe(line);
      vi.advanceTimersByTime(10 * BACKOFF_MAX_MS);
      await tick();
      expect(v.opens()).toHaveLength(1);
      expect(v.sockets).toEqual([]);
      // Open: the address the tool result gave, since viewer_open gave none.
      document.querySelector<HTMLButtonElement>(".fallback button")!.click();
      expect(v.host.requests("ui/open-link").map((r) => r.params)).toEqual([{ url: LINK }]);
    });
  }

  it("internal, an unknown code or a host's own error result is one failed attempt; a good answer next is live", async () => {
    const v = mount();
    v.init();
    await tick();
    v.result({ id: ID, title: "Groceries", open_url: OPEN });
    await tick();
    const answers = [
      toolText({ error: "internal", reason: "unexpected server error; retrying may help" }, true),
      toolText({ error: "rate_limited" }, true),
      toolText("Tool call failed upstream", true),
      "not an object",
    ];
    for (const [i, a] of answers.entries()) {
      v.answer(v.opens().at(-1), a);
      await tick();
      expect(v.shown("fallback"), `after ${i + 1}`).toBe(false);
      await v.retry();
      expect(v.opens(), `retry ${i + 1}`).toHaveLength(i + 2);
    }
    await v.session();
    v.welcome();
    await tick();
    expect(v.iframe()).not.toBeNull();
    expect(v.shown("fallback")).toBe(false);
    expect(LINES[finalLineKey("internal")]).toBe(LINES.cannotOpen);
  });

  it("an unreadable answer, or a session for another artifact, is final too", async () => {
    for (const text of [
      "not json",
      JSON.stringify({ id: OTHER, title: "x", session: SESSION, exp: NOW + 600_000, open_url: OPEN }),
    ]) {
      const v = mount();
      v.init();
      await tick();
      v.result({ id: ID });
      await tick();
      v.answer(v.opens()[0], { content: [{ type: "text", text }] });
      await tick();
      expect(v.text("reason")).toBe(LINES.cannotOpen);
      vi.advanceTimersByTime(10 * BACKOFF_MAX_MS);
      await tick();
      expect(v.opens()).toHaveLength(1);
      document.body.innerHTML = "";
    }
  });

  it("a transport error or 20 s of silence is one failed attempt; after 5 in a row the fallback shows, still trying", async () => {
    const v = mount();
    v.init();
    await tick();
    v.result({ id: ID, title: "Groceries", open_url: OPEN });
    await tick();
    for (let i = 1; i <= 5; i++) {
      const req = v.opens().at(-1);
      if (i % 2 === 1) v.refuse(req);
      else vi.advanceTimersByTime(VIEWER_OPEN_TIMEOUT_MS);
      await tick();
      expect(v.shown("fallback"), `after ${i}`).toBe(i >= 5);
      await v.retry();
      expect(v.opens(), `retry ${i}`).toHaveLength(i + 1);
    }
    expect(v.text("reason")).toBe(LINES.cannotConnect);
    // It keeps trying behind the card; a welcome brings the page back.
    await v.session();
    v.welcome();
    await tick();
    expect(v.shown("fallback")).toBe(false);
    expect(v.iframe()).not.toBeNull();
  });

  it("a session is reused while it has a minute left, renewed after, one viewer_open at a time", async () => {
    const v = mount();
    await v.live();
    expect(v.opens()).toHaveLength(1);
    // A drop with 9 minutes left: the same session.
    v.socket().drop();
    await v.retry();
    expect(v.opens()).toHaveLength(1);
    expect(v.socket().protocols).toEqual(["kartka.v1", SESSION]);
    v.welcome();
    // Under the margin: a new session before the next connect.
    vi.setSystemTime(NOW + 600_000 - VIEW_REFRESH_MARGIN_MS + 1);
    v.socket().drop();
    await v.retry();
    expect(v.opens()).toHaveLength(2);
    const sockets = v.sockets.length;
    // An upload while the renewal is on its way waits for the same call.
    const { page } = v.hello();
    page.send("files.upload", { blob: new Blob(["x"]), name: "a.txt", type: "text/plain" });
    await tick();
    expect(v.opens()).toHaveLength(2);
    await v.session({ session: SESSION2, exp: Date.now() + 600_000 });
    expect(v.sockets).toHaveLength(sockets + 1);
    expect(v.socket().protocols).toEqual(["kartka.v1", SESSION2]);
  });

  it("a device clock behind the server's: the session is renewed by its lifetime on the device clock", async () => {
    const v = mount();
    v.init();
    await tick();
    v.result({ id: ID, open_url: OPEN });
    await tick();
    // The server is 3 minutes ahead: its exp is 13 minutes away on this device.
    await v.session({ exp: Date.now() + 780_000 });
    v.welcome();
    vi.setSystemTime(NOW + 600_000 - VIEW_REFRESH_MARGIN_MS + 1);
    v.socket().drop();
    await v.retry();
    expect(v.opens()).toHaveLength(2);
  });

  it("connects that keep closing before welcome drop the held session, so the next attempt asks again", async () => {
    const v = mount();
    await v.live();
    // The live socket's drop is failure 1; the same session then fails until SESSION_DROP_AFTER (a 401 looks like a
    // drop), and only then does an attempt ask viewer_open.
    v.socket().drop();
    for (let failures = 2; failures <= SESSION_DROP_AFTER; failures++) {
      await v.retry();
      expect(v.opens(), `failure ${failures}`).toHaveLength(1);
      expect(v.socket().protocols).toEqual(["kartka.v1", SESSION]);
      v.socket().drop();
    }
    await v.retry();
    expect(v.opens()).toHaveLength(2);
    await v.session({ session: SESSION2 });
    expect(v.socket().protocols).toEqual(["kartka.v1", SESSION2]);
  });

  it("an expired session is never terminal: the card gets a new one", async () => {
    const v = mount();
    await v.live();
    vi.setSystemTime(NOW + 60 * 60 * 1000);
    v.socket().drop();
    await v.retry();
    await v.session({ session: SESSION2 });
    expect(v.socket().protocols).toEqual(["kartka.v1", SESSION2]);
    expect(v.shown("fallback")).toBe(false);
  });
});

describe("the page frame (9.7 steps 5-7)", () => {
  it("fetches the HTML from u.kartka with no credentials, no referrer and no custom headers", async () => {
    const v = mount();
    await v.live();
    expect(v.fetch).toHaveBeenCalledTimes(1);
    const [url, init] = v.fetch.mock.calls[0]!;
    expect(url).toBe(`${CONTENT()}index.html`);
    expect(init).toEqual({ credentials: "omit", referrerPolicy: "no-referrer" });
  });

  it("mounts a sandboxed srcdoc frame: CSP meta and <base> before rt, and the port carries the base", async () => {
    const v = mount();
    await v.live();
    const f = v.iframe()!;
    expect(f.getAttribute("sandbox")).toBe("allow-scripts allow-forms");
    expect(f.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(f.hasAttribute("src")).toBe(false);
    const doc = f.getAttribute("srcdoc")!;
    const meta = doc.indexOf('<meta http-equiv="Content-Security-Policy"');
    const base = doc.indexOf(`<base href="${CONTENT()}">`);
    const rt = doc.indexOf("<script>/*rt*/");
    expect(doc.startsWith("<!doctype html><html><head><meta")).toBe(true);
    expect(meta).toBeGreaterThan(0);
    expect(base).toBeGreaterThan(meta);
    expect(rt).toBeGreaterThan(base);
    expect(doc).toContain(`connect-src ${ORIGIN.content};`);
    // Outside images only through the proxy (9.9): the same img-src as by link.
    expect(doc).toContain(`img-src ${ORIGIN.content} data: blob:;`);
    expect(doc).not.toContain(SESSION);
    const { message, origin } = v.hello();
    // The viewer declares navigation (9.12): the card's first entry; and `go` (9.13).
    expect(message).toEqual({ kartka: "port", v: 1, base: CONTENT(), nav: { v: 1, at: { i: 0, h: "" }, go: true } });
    expect(origin).toBe("*");
  });

  it("the frame has its sandbox, referrer policy and name before its document (client/frame.ts sandboxedFrame)", async () => {
    const v = mount();
    await v.live();
    const f = v.iframe()!;
    const names = f.getAttributeNames();
    expect(names.indexOf("sandbox")).toBeLessThan(names.indexOf("srcdoc"));
    expect(names.indexOf("referrerpolicy")).toBeLessThan(names.indexOf("srcdoc"));
    // The page's Web Storage, which rt reads at parse time (B24).
    expect(names.indexOf("name")).toBeLessThan(names.indexOf("srcdoc"));
    expect([f.title, f.name]).toEqual([VIEWER_TEXT.frame, `${STORAGE_NAME_PREFIX}${ID}:{"local":{},"session":{}}`]);
  });

  it("a failed fetch is tried once more after 1 s, then the fallback card; a later welcome loads it again", async () => {
    let ok = false;
    const v = mount({
      fetch: async () => (ok ? okPage() : ({ status: 404, text: async () => "" } as unknown as Response)),
    });
    await v.live();
    expect(v.fetch).toHaveBeenCalledTimes(1);
    expect(v.shown("fallback")).toBe(false);
    vi.advanceTimersByTime(PAGE_RETRY_MS);
    await tick();
    expect(v.fetch).toHaveBeenCalledTimes(2);
    expect(v.text("reason")).toBe(STATUS_TEXT.unloadable);
    expect(v.iframe()).toBeNull();
    ok = true;
    v.socket().drop();
    await v.retry();
    v.welcome({ ct: "ct2" });
    await tick();
    expect(v.fetch).toHaveBeenCalledTimes(3);
    expect(v.shown("fallback")).toBe(false);
    expect(v.iframe()).not.toBeNull();
  });

  it("after Cannot load the page, coming back to the tab fetches again and the page replaces the fallback", async () => {
    let ok = false;
    const v = mount({
      fetch: async () => (ok ? okPage() : ({ status: 500, text: async () => "" } as unknown as Response)),
    });
    await v.live();
    vi.advanceTimersByTime(PAGE_RETRY_MS);
    await tick();
    expect(v.text("reason")).toBe(STATUS_TEXT.unloadable);
    ok = true;
    v.viewer.onVisibilityChange();
    await tick();
    expect(v.fetch).toHaveBeenCalledTimes(3);
    expect(v.iframe()).not.toBeNull();
    expect(v.shown("fallback")).toBe(false);
    expect(v.sockets).toHaveLength(1);
  });

  it("a thrown fetch counts like a non-200 answer", async () => {
    const v = mount({ fetch: () => Promise.reject(new TypeError("blocked")) });
    await v.live();
    vi.advanceTimersByTime(PAGE_RETRY_MS);
    await tick();
    expect(v.text("reason")).toBe(STATUS_TEXT.unloadable);
  });

  it("reload: the old frame stays until the new rev's HTML is in, then a new frame and port replace it", async () => {
    let release: (r: Response) => void = () => {};
    let calls = 0;
    const v = mount({
      fetch: () => (++calls === 1 ? Promise.resolve(okPage()) : new Promise<Response>((r) => (release = r))),
    });
    await v.live();
    const first = v.iframe();
    const old = v.hello();
    v.socket().recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 86_400_000 });
    await tick();
    expect(v.fetch.mock.calls[1]?.[0]).toBe(`${CONTENT("ct2", "v2-bbbbbbbb")}index.html`);
    expect(v.iframe()).toBe(first);
    release(okPage(PAGE.replace("hi", "v2")));
    await tick();
    const second = v.iframe()!;
    expect(second).not.toBe(first);
    // The new frame waits, unseen, on top of the old one until its rt is ready (9.12).
    expect(first?.isConnected).toBe(true);
    expect(second.classList.contains("wait")).toBe(true);
    expect(second.getAttribute("srcdoc")).toContain(`<base href="${CONTENT("ct2", "v2-bbbbbbbb")}">`);
    const fresh = v.hello();
    expect(fresh.message).toEqual({
      kartka: "port",
      v: 1,
      base: CONTENT("ct2", "v2-bbbbbbbb"),
      nav: { v: 1, at: { i: 0, h: "" }, go: true },
    });
    expect(await fresh.page.call("nav.ready")).toMatchObject({ result: null });
    expect(first?.isConnected).toBe(false);
    expect(document.querySelectorAll("iframe")).toHaveLength(1);
    expect(second.classList.contains("wait")).toBe(false);
    // The old page's port only drains its last writes: it gets no more answers.
    await expect(old.page.call("me")).rejects.toThrow("no response");
  });

  it("keeps the page's Web Storage in the card's memory across a reload, naming each frame with it; link.open goes through ui/open-link", async () => {
    const v = mount();
    await v.live();
    expect(v.iframe()!.name).toBe(`${STORAGE_NAME_PREFIX}${ID}:{"local":{},"session":{}}`);
    const a = v.hello().page;
    expect(await a.call("storage.set", { area: "local", changes: { k: "1" } })).toMatchObject({ result: null });
    expect(await a.call("storage.set", { area: "session", changes: { t: "2" } })).toMatchObject({ result: null });
    v.socket().recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: NOW + 86_400_000 });
    await tick();
    expect(v.iframe()!.name).toBe(`${STORAGE_NAME_PREFIX}${ID}:{"local":{"k":"1"},"session":{"t":"2"}}`);
    const b = v.hello().page;
    // Nothing on the device: the card's memory only.
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(await b.call("link.open", { url: "https://example.com/x" })).toMatchObject({ result: null });
    expect(v.host.requests("ui/open-link").map((r) => r.params)).toEqual([{ url: "https://example.com/x" }]);
  });

  it("uploads to kartka's /api with the session as Bearer, cross-origin, and renews a session near its end first", async () => {
    const posts: [string, RequestInit][] = [];
    const v = mount({
      fetch: async (url, init) => {
        if (init.method !== "POST") return okPage();
        posts.push([url, init]);
        return new Response(JSON.stringify({ id: "f0000000000000ab", url: "x" }), { status: 200 });
      },
    });
    await v.live();
    const { page } = v.hello();
    const blob = new Blob(["hello"], { type: "text/plain" });
    expect(await page.call("files.upload", { blob, name: "a.txt", type: "text/plain" })).toMatchObject({
      result: { id: "f0000000000000ab" },
    });
    expect(posts[0]?.[0]).toBe(`${ORIGIN.shell}/api/${ID}/files`);
    const init = posts[0]![1];
    expect((init.headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${SESSION}`);
    expect([init.credentials, init.referrerPolicy]).toEqual(["omit", "no-referrer"]);
    vi.setSystemTime(NOW + 600_000 - VIEW_REFRESH_MARGIN_MS + 1);
    const p = page.call("files.upload", { blob, name: "a.txt", type: "text/plain" });
    await tick();
    expect(v.opens()).toHaveLength(2);
    await v.session({ session: SESSION2 });
    await p;
    expect((posts[1]![1].headers as Record<string, string>)["Authorization"]).toBe(`Bearer ${SESSION2}`);
  });

  it("an upload refused with 401 drops the session: the next upload asks viewer_open first", async () => {
    let status = 401;
    const v = mount({
      fetch: async (_url, init) => {
        if (init.method !== "POST") return okPage();
        return new Response(JSON.stringify(status === 200 ? { id: "f0000000000000ab" } : { error: "revoked" }), {
          status,
        });
      },
    });
    await v.live();
    const { page } = v.hello();
    const blob = new Blob(["hello"], { type: "text/plain" });
    expect(await page.call("files.upload", { blob, name: "a.txt", type: "text/plain" })).toMatchObject({
      error: { code: RPC_ERROR.app, data: { code: "revoked" } },
    });
    status = 200;
    const p = page.call("files.upload", { blob, name: "a.txt", type: "text/plain" });
    await tick();
    expect(v.opens()).toHaveLength(2);
    await v.session({ session: SESSION2 });
    expect(await p).toMatchObject({ result: { id: "f0000000000000ab" } });
  });
});

describe("height (Q67)", () => {
  it("a new frame is c tall in a card at the loading height until its first ui.resize", async () => {
    const v = mount();
    await v.live();
    expect(v.iframe()!.style.height).toBe("500px");
    expect(v.card().style.height).toBe(`${CARD_LINE_PX}px`);
    expect(v.shown("line")).toBe(true);
    v.flush();
    expect(v.sizes().at(-1)).toEqual({ width: 400, height: CARD_LINE_PX });
  });

  it("a page below c shows whole and the card follows it; nothing is clipped", async () => {
    const v = mount();
    await v.live();
    const { page } = v.hello();
    await page.call("ui.resize", { height: 320 });
    expect(v.iframe()!.style.height).toBe("320px");
    expect(v.card().style.height).toBe("320px");
    expect(v.shown("line")).toBe(false);
    expect(v.shown("fade")).toBe(false);
    await page.call("ui.resize", { height: 499 });
    expect(v.shown("fade")).toBe(false);
    v.flush();
    expect(v.sizes().at(-1)).toEqual({ width: 400, height: 499 });
  });

  it("a taller page shows its top c px with the fade and a visible Open fully button", async () => {
    const v = mount();
    await v.live();
    const { page } = v.hello();
    await page.call("ui.resize", { height: 1800 });
    expect(v.iframe()!.style.height).toBe("500px");
    expect(v.card().style.height).toBe("500px");
    expect(v.shown("fade")).toBe(true);
    expect(v.text("more")).toBe("Open fully");
    v.flush();
    expect(v.sizes().at(-1)).toEqual({ width: 400, height: 500 });
  });

  it("the cap comes from containerDimensions.maxHeight or a fixed height, when smaller than 500", async () => {
    const v = mount();
    await v.live({ ...CTX, containerDimensions: { width: 400, maxHeight: 300 } });
    expect(v.iframe()!.style.height).toBe("300px");
    const { page } = v.hello();
    await page.call("ui.resize", { height: 450 });
    expect(v.card().style.height).toBe("300px");
    expect(v.shown("fade")).toBe(true);
    v.notify("ui/notifications/host-context-changed", { containerDimensions: { height: 200 } });
    expect(v.card().style.height).toBe("200px");
  });

  it("a 100vh page shows at the cap with Open fully, and does not grow in a loop", async () => {
    const v = mount();
    await v.live();
    const { page } = v.hello();
    // The frame is c tall, so a viewport-sized page measures c, again and again. It may scroll inside its 100vh box,
    // which an inline card cannot reach, so it gets the button.
    for (let i = 0; i < 3; i++) await page.call("ui.resize", { height: 500 });
    expect(v.iframe()!.style.height).toBe("500px");
    expect(v.shown("fade")).toBe(true);
    await page.call("ui.resize", { height: 499 });
    expect(v.shown("fade")).toBe(false);
    await page.call("ui.resize", { height: 500 });
    v.flush();
    v.flush();
    expect(v.sizes().filter((s) => s.height === 500)).toHaveLength(1);
  });

  it("sends ui.scroll {enabled: false} inline right after each port handover", async () => {
    const v = mount();
    await v.live();
    const { page } = v.hello();
    await tick();
    expect(page.notifications("ui.scroll")).toEqual([{ enabled: false }]);
  });

  it("size-changed: at most once per animation frame, only on a change, with the window's width", async () => {
    const v = mount();
    await v.live();
    v.flush();
    const before = v.sizes().length;
    const { page } = v.hello();
    await page.call("ui.resize", { height: 100 });
    await page.call("ui.resize", { height: 200 });
    await page.call("ui.resize", { height: 300 });
    expect(v.frames()).toBe(1);
    v.flush();
    expect(v.sizes().slice(before)).toEqual([{ width: 400, height: 300 }]);
    await page.call("ui.resize", { height: 300 });
    v.flush();
    expect(v.sizes().slice(before)).toHaveLength(1);
    v.setWidth(360);
    v.viewer.onWindowResize();
    v.flush();
    expect(v.sizes().at(-1)).toEqual({ width: 360, height: 300 });
  });
});

describe("Open fully and fullscreen", () => {
  async function clipped(ctx: Record<string, unknown> = CTX) {
    const v = mount();
    await v.live(ctx);
    const h = v.hello();
    await h.page.call("ui.resize", { height: 1500 });
    v.flush();
    return { ...v, page: h.page };
  }

  it("the click sends ui/request-display-mode at once, before any await", async () => {
    const v = await clipped();
    const before = v.host.posted.length;
    document.querySelector<HTMLButtonElement>(".more")!.click();
    // Synchronously: the host wants a fresh gesture.
    expect(v.host.posted.slice(before)).toEqual([
      { jsonrpc: "2.0", id: expect.any(Number), method: "ui/request-display-mode", params: { mode: "fullscreen" } },
    ]);
  });

  it("granted: the frame fills, the page may scroll, no fade and no size-changed; back inline clips again", async () => {
    const v = await clipped();
    document.querySelector<HTMLButtonElement>(".more")!.click();
    const sizes = v.sizes().length;
    v.answer(v.host.requests("ui/request-display-mode")[0], { mode: "fullscreen" });
    await tick();
    expect(document.documentElement.classList.contains("full")).toBe(true);
    expect(v.card().style.height).toBe("");
    expect(v.iframe()!.style.height).toBe("");
    expect(v.shown("fade")).toBe(false);
    expect(v.page.notifications("ui.scroll").at(-1)).toEqual({ enabled: true });
    await v.page.call("ui.resize", { height: 2000 });
    v.flush();
    expect(v.sizes()).toHaveLength(sizes);
    // The host takes it back inline: clipped again, locked again, and the host hears the size again.
    v.notify("ui/notifications/host-context-changed", { displayMode: "inline" });
    await tick();
    expect(document.documentElement.classList.contains("full")).toBe(false);
    expect(v.card().style.height).toBe("500px");
    expect(v.shown("fade")).toBe(true);
    expect(v.page.notifications("ui.scroll").at(-1)).toEqual({ enabled: false });
    v.flush();
    expect(v.sizes().slice(sizes)).toEqual([{ width: 400, height: 500 }]);
  });

  it("refused: the card stays as it is", async () => {
    const v = await clipped();
    document.querySelector<HTMLButtonElement>(".more")!.click();
    v.refuse(v.host.requests("ui/request-display-mode")[0]);
    await tick();
    expect(v.shown("fade")).toBe(true);
    expect(v.card().style.height).toBe("500px");
    // An answer that keeps it inline changes nothing either.
    document.querySelector<HTMLButtonElement>(".more")!.click();
    v.answer(v.host.requests("ui/request-display-mode")[1], { mode: "inline" });
    await tick();
    expect(v.shown("fade")).toBe(true);
  });

  it("without fullscreen among the host's modes the button reads Open in browser and sends ui/open-link", async () => {
    const v = await clipped({ ...CTX, availableDisplayModes: ["inline"] });
    expect(v.text("more")).toBe("Open in browser");
    document.querySelector<HTMLButtonElement>(".more")!.click();
    expect(v.host.requests("ui/request-display-mode")).toEqual([]);
    expect(v.host.requests("ui/open-link").map((r) => r.params)).toEqual([{ url: OPEN }]);
  });

  it("a card mounted in fullscreen starts unlocked", async () => {
    const v = mount();
    await v.live({ ...CTX, displayMode: "fullscreen" });
    const { page } = v.hello();
    await tick();
    expect(page.notifications("ui.scroll")).toEqual([{ enabled: true }]);
    expect(v.card().style.height).toBe("");
  });
});

describe("fallback card (9.7 step 10)", () => {
  for (const [reason, line] of [
    ["revoked", LINES.revoked],
    ["expired", LINES.expired],
    ["deleted", LINES.deleted],
  ] as const) {
    it(`bye ${reason} ends the card: "${line}", the frame goes, nothing reconnects`, async () => {
      const v = mount();
      await v.live();
      v.socket().recv({ t: "bye", reason });
      v.socket().drop(4000);
      expect(v.iframe()).toBeNull();
      expect(v.shown("fallback")).toBe(true);
      expect(v.text("title")).toBe("Groceries");
      expect(v.text("reason")).toBe(line);
      vi.advanceTimersByTime(10 * BACKOFF_MAX_MS);
      await tick();
      expect(v.sockets).toHaveLength(1);
      expect(v.opens()).toHaveLength(1);
      // A later welcome on nothing: still the final line.
      document.querySelector<HTMLButtonElement>(".fallback button")!.click();
      expect(v.host.requests("ui/open-link").map((r) => r.params)).toEqual([{ url: OPEN }]);
    });
  }

  it("the socket failing 5 times without a welcome shows Cannot connect, and a welcome brings the page", async () => {
    const v = mount();
    v.init();
    await tick();
    v.result({ id: ID, title: "Groceries", open_url: OPEN });
    await v.session();
    for (let i = 1; i <= 5; i++) {
      v.socket().drop();
      expect(v.shown("fallback"), `after ${i}`).toBe(i >= 5);
      // From SESSION_DROP_AFTER on, a refused connect drops its session: the next attempt asks viewer_open first.
      const opens = v.opens().length;
      await v.retry();
      expect(v.opens(), `after ${i}`).toHaveLength(i >= SESSION_DROP_AFTER ? opens + 1 : opens);
      if (i >= SESSION_DROP_AFTER) await v.session();
    }
    expect(v.text("reason")).toBe(LINES.cannotConnect);
    v.welcome();
    await tick();
    expect(v.shown("fallback")).toBe(false);
    expect(v.iframe()).not.toBeNull();
  });

  it("a CSP violation for kartka or u.kartka shows the fallback, still trying; others are not ours", async () => {
    const v = mount();
    await v.live();
    v.viewer.onSecurityViolation("https://cdn.example.com/x.js", "enforce");
    v.viewer.onSecurityViolation("inline", "enforce");
    // A report-only policy blocked nothing.
    v.viewer.onSecurityViolation(`wss://${HOST.shell}/ws/${ID}`, "report");
    expect(v.shown("fallback")).toBe(false);
    // An event without a disposition (an older engine) is taken as enforced.
    v.viewer.onSecurityViolation(`wss://${HOST.shell}/ws/${ID}`, "");
    expect(v.text("reason")).toBe(LINES.blocked);
    v.socket().drop();
    await v.retry();
    v.welcome();
    await tick();
    expect(v.shown("fallback")).toBe(false);
    v.viewer.onSecurityViolation(`wss://${HOST.shell}/ws/${ID}`, "enforce");
    expect(v.text("reason")).toBe(LINES.blocked);
    v.socket().drop();
    await v.retry();
    v.welcome();
    await tick();
    expect(v.shown("fallback")).toBe(false);
    v.viewer.onSecurityViolation(`${CONTENT()}index.html`, "enforce");
    expect(v.text("reason")).toBe(LINES.blocked);
  });

  it("a final line is not replaced by a still-trying one", async () => {
    const v = mount();
    await v.live();
    v.socket().recv({ t: "bye", reason: "revoked" });
    v.viewer.onSecurityViolation(`${ORIGIN.shell}/api/${ID}/files`, "enforce");
    expect(v.text("reason")).toBe(LINES.revoked);
  });
});

describe("protection", () => {
  it("drops JSON-RPC from any source but the host, and a hello from any source but the frame", async () => {
    const v = mount();
    v.init();
    await tick();
    const stranger = { postMessage: vi.fn() };
    v.viewer.onMessage({
      source: stranger,
      data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: toolText({ id: ID }) },
    });
    v.viewer.onMessage({ source: null, data: { jsonrpc: "2.0", id: "x", method: "ping" } });
    await tick();
    expect(v.opens()).toEqual([]);
    expect(v.host.answerTo("x")).toBeUndefined();
    v.result({ id: ID, open_url: OPEN });
    await v.session();
    v.welcome();
    await tick();
    const win = v.iframe()!.contentWindow!;
    const post = vi.spyOn(win, "postMessage").mockImplementation(() => {});
    // The host itself, or a stranger, cannot get the page's port.
    v.send({ kartka: "hello", v: 1 });
    v.viewer.onMessage({ source: stranger, data: { kartka: "hello", v: 1 } });
    expect(post).not.toHaveBeenCalled();
    expect(stranger.postMessage).not.toHaveBeenCalled();
    // And the frame cannot speak JSON-RPC to the viewer.
    v.viewer.onMessage({ source: win, data: { jsonrpc: "2.0", id: "y", method: "ping" } });
    expect(v.host.answerTo("y")).toBeUndefined();
    expect(post).not.toHaveBeenCalled();
  });

  it("ui/resource-teardown closes the socket with 1000, removes the frame and answers {}", async () => {
    const v = mount();
    await v.live();
    v.send({ jsonrpc: "2.0", id: 9, method: "ui/resource-teardown", params: { reason: "gone" } });
    expect(v.socket().closedWith).toBe(1000);
    expect(v.iframe()).toBeNull();
    expect(v.host.answerTo(9)).toEqual({ jsonrpc: "2.0", id: 9, result: {} });
    vi.advanceTimersByTime(10 * BACKOFF_MAX_MS);
    await tick();
    expect(v.sockets).toHaveLength(1);
  });
});
