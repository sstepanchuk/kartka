// A small Chrome DevTools Protocol client for the navigation browser probe (nav-probe.ts, docs/DEV.md 2). It starts
// one headless Chromium with a fresh profile, opens tabs, follows the sandboxed card frames (a frame in another
// process is its own target), sends real input, and keeps every exception and console error. No dependencies: Node's
// own WebSocket speaks to the browser.

import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

// CDP payloads are large, loose JSON. The probe reads only a few fields of each.
type Msg = Record<string, any>;

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Polls `check` until it returns a value other than undefined, false or null, or throws after `ms`. */
export async function until<T>(
  what: string,
  check: () => Promise<T | undefined | false | null>,
  ms = 5000,
): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown = null;
  for (;;) {
    try {
      const v = await check();
      if (v !== undefined && v !== false && v !== null) return v;
    } catch (e) {
      last = e;
    }
    if (Date.now() > end) throw new Error(`timed out: ${what}${last === null ? "" : ` (${String(last)})`}`);
    await sleep(50);
  }
}

/** One problem a page reported: an uncaught exception or a console.error. `where`: "top" or the frame's URL path. */
type PageError = { where: string; kind: "exception" | "console"; text: string };

/**
 * The frame on screen (ARCHITECTURE 9.13 item 4): in the card box that is neither kept (`away`) nor opening (`wait`),
 * and not a frame that waits for its place (9.12). A shell from before 9.13 has no boxes: its frames sit in #stage.
 */
export const SCREEN = "#stage > iframe:not(.wait), #stage > .card:not(.away):not(.wait) > iframe:not(.wait)";

export class Browser {
  private readonly proc: ChildProcess;
  private readonly profile: string;
  private readonly ws: WebSocket;
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (v: Msg) => void; reject: (e: Error) => void }>();
  private readonly listeners = new Set<(m: Msg) => void>();

  private constructor(proc: ChildProcess, profile: string, ws: WebSocket) {
    this.proc = proc;
    this.profile = profile;
    this.ws = ws;
    ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as Msg;
      if (typeof m["id"] === "number") {
        const p = this.pending.get(m["id"]);
        this.pending.delete(m["id"]);
        if (m["error"] !== undefined) p?.reject(new Error(`${m["error"].message} (${m["error"].code})`));
        else p?.resolve(m["result"] as Msg);
        return;
      }
      for (const l of this.listeners) l(m);
    };
    // A browser that is gone answers nothing: every request still waiting fails, so no case waits for ever.
    ws.onclose = () => {
      for (const p of this.pending.values()) p.reject(new Error("the browser's debugging socket closed"));
      this.pending.clear();
    };
  }

  /**
   * Starts `binary` headless with a fresh profile in a new directory under `dir`, the mock keychain and basic password
   * store (so it never touches a real profile or the system keychain), a debugging port that the browser picks, and
   * every host name but localhost resolving to nothing (the fixtures name fonts and other sites). `trust`: the base64
   * sha256 of one certificate key (servers/tls.ts) that the browser accepts for any host; no other certificate
   * error is ignored.
   */
  static async launch(binary: string, dir: string, trust?: string): Promise<Browser> {
    const profile = await mkdtemp(join(dir, "profile-"));
    const proc = spawn(
      binary,
      [
        "--headless=new",
        "--use-mock-keychain",
        "--password-store=basic",
        `--user-data-dir=${profile}`,
        "--remote-debugging-port=0",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1",
        "--window-size=420,800",
        ...(trust === undefined ? [] : [`--ignore-certificate-errors-spki-list=${trust}`]),
        "about:blank",
      ],
      { stdio: "ignore" },
    );
    let port = "";
    let path = "";
    const end = Date.now() + 15_000;
    while (path === "") {
      if (proc.exitCode !== null) throw new Error(`the browser exited with ${proc.exitCode}`);
      if (Date.now() > end) {
        proc.kill();
        throw new Error("the browser did not open its debugging port");
      }
      try {
        const [p, wsPath] = (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n");
        if (p && wsPath) [port, path] = [p, wsPath];
      } catch {
        // not yet
      }
      if (path === "") await sleep(100);
    }
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("cannot reach the browser's debugging socket"));
    });
    return new Browser(proc, profile, ws);
  }

  send(method: string, params: Msg = {}, sessionId?: string): Promise<Msg> {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`the browser is gone (${method})`));
    const id = ++this.nextId;
    const msg: Msg = { id, method, params };
    if (sessionId !== undefined) msg["sessionId"] = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(msg));
    });
  }

  on(l: (m: Msg) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /**
   * A browser context of its own (cookies, cache, storage, connections), whose every request goes through the proxy
   * at `proxy` (`http://127.0.0.1:<port>`): the probe's server pairs all answer at the same host names.
   */
  async context(proxy: string): Promise<string> {
    const { browserContextId } = await this.send("Target.createBrowserContext", { proxyServer: proxy });
    return browserContextId as string;
  }

  /**
   * A new tab, attached, with Page, Runtime and DOM on and the frames of other processes followed; in the browser
   * context `context` (Browser.context) when given.
   */
  async tab(context?: string): Promise<Tab> {
    const { targetId } = await this.send("Target.createTarget", {
      url: "about:blank",
      ...(context === undefined ? {} : { browserContextId: context }),
    });
    const { sessionId } = await this.send("Target.attachToTarget", { targetId, flatten: true });
    const tab = new Tab(this, targetId as string, sessionId as string);
    await tab.init();
    return tab;
  }

  /** Stops only the browser this object started, then removes its profile. */
  async close(): Promise<void> {
    try {
      await Promise.race([this.send("Browser.close"), sleep(3000)]);
    } catch {
      // it may be gone already
    }
    this.ws.close();
    if (this.proc.exitCode === null) {
      this.proc.kill("SIGTERM");
      await Promise.race([new Promise((r) => this.proc.once("exit", r)), sleep(3000)]);
      if (this.proc.exitCode === null) this.proc.kill("SIGKILL");
    }
    await rm(this.profile, { recursive: true, force: true }).catch(() => {});
  }
}

/** A frame target in another process, or an execution context of a frame in the tab's own process. */
type FrameRef = { sessionId: string } | { contextId: number };

export class Tab {
  readonly browser: Browser;
  readonly targetId: string;
  readonly sessionId: string;
  readonly errors: PageError[] = [];
  /** The browser's own messages of level error or warning (the Log domain: a blocked navigation, for example). */
  readonly logs: { where: string; text: string }[] = [];
  /** Whether close() ran: a closed tab has nothing to read. */
  closed = false;
  /** Frame targets in other processes, by target id (which is the frame id). */
  private readonly children = new Map<string, string>();
  private readonly childUrl = new Map<string, string>();
  /** Default execution contexts of in-process frames, by frame id. */
  private readonly contexts = new Map<string, number>();
  private readonly off: () => void;

  constructor(browser: Browser, targetId: string, sessionId: string) {
    this.browser = browser;
    this.targetId = targetId;
    this.sessionId = sessionId;
    this.off = browser.on((m) => this.onEvent(m));
  }

  async init(): Promise<void> {
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("DOM.enable");
    await this.send("Log.enable");
    await this.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
    // The tab in front and its page focused, as a person's tab would be: a headless tab in the background may not
    // paint, and then input waits.
    await this.send("Page.bringToFront");
    await this.send("Emulation.setFocusEmulationEnabled", { enabled: true });
  }

  send(method: string, params: Msg = {}): Promise<Msg> {
    return this.browser.send(method, params, this.sessionId);
  }

  private onEvent(m: Msg): void {
    const sid = m["sessionId"] as string | undefined;
    const p = (m["params"] ?? {}) as Msg;
    const mine = sid === this.sessionId;
    const child = sid !== undefined && [...this.children.values()].includes(sid);
    if (!mine && !child) return;
    const where = mine ? "top" : (this.childUrl.get(sid!) ?? "frame");
    switch (m["method"]) {
      case "Target.attachedToTarget": {
        const info = p["targetInfo"] as Msg;
        if (info["type"] !== "iframe") return;
        const s = p["sessionId"] as string;
        this.children.set(info["targetId"] as string, s);
        this.childUrl.set(s, pathOf(info["url"] as string));
        void this.browser.send("Runtime.enable", {}, s).catch(() => {});
        void this.browser.send("Log.enable", {}, s).catch(() => {});
        if (this.media !== null) void this.browser.send("Emulation.setEmulatedMedia", this.media, s).catch(() => {});
        return;
      }
      case "Target.detachedFromTarget":
        for (const [k, v] of this.children) if (v === p["sessionId"]) this.children.delete(k);
        return;
      case "Target.targetInfoChanged": {
        const info = p["targetInfo"] as Msg;
        const s = this.children.get(info["targetId"] as string);
        if (s !== undefined) this.childUrl.set(s, pathOf(info["url"] as string));
        return;
      }
      case "Runtime.executionContextCreated": {
        const ctx = p["context"] as Msg;
        const aux = (ctx["auxData"] ?? {}) as Msg;
        if (mine && aux["isDefault"] === true && typeof aux["frameId"] === "string")
          this.contexts.set(aux["frameId"], ctx["id"] as number);
        return;
      }
      case "Runtime.exceptionThrown": {
        const d = p["exceptionDetails"] as Msg;
        this.errors.push({
          where,
          kind: "exception",
          text: String(d["exception"]?.description ?? d["text"]).split("\n")[0]!,
        });
        return;
      }
      case "Log.entryAdded": {
        const e = p["entry"] as Msg;
        if (e["level"] !== "error" && e["level"] !== "warning") return;
        this.logs.push({ where, text: `${String(e["source"])} ${String(e["level"])}: ${String(e["text"])}` });
        return;
      }
      case "Runtime.consoleAPICalled":
        if (p["type"] !== "error") return;
        this.errors.push({
          where,
          kind: "console",
          text: ((p["args"] ?? []) as Msg[]).map((a) => String(a["value"] ?? a["description"] ?? "")).join(" "),
        });
        return;
    }
  }

  /** Evaluates `expr` in the top document; promises are awaited and the value comes back as JSON. */
  async eval<T = unknown>(expr: string, gesture = false): Promise<T> {
    return value<T>(
      await this.send("Runtime.evaluate", {
        expression: expr,
        awaitPromise: true,
        returnByValue: true,
        userGesture: gesture,
      }),
    );
  }

  /** The frame id of the iframe that `selector` finds in the top document, or null. */
  async frameId(selector: string): Promise<string | null> {
    const r = await this.send("Runtime.evaluate", {
      expression: `document.querySelector(${JSON.stringify(selector)})`,
    });
    const objectId = r["result"]?.["objectId"] as string | undefined;
    if (objectId === undefined) return null;
    const d = await this.send("DOM.describeNode", { objectId });
    return (d["node"]?.["frameId"] as string | undefined) ?? null;
  }

  private async frameRef(selector: string): Promise<FrameRef | null> {
    const id = await this.frameId(selector);
    if (id === null) return null;
    const s = this.children.get(id);
    if (s !== undefined) return { sessionId: s };
    const c = this.contexts.get(id);
    return c === undefined ? null : { contextId: c };
  }

  /**
   * Evaluates `expr` in the card frame that `selector` finds (default: the frame on screen, not one that waits).
   * Waits for the frame's target or context to appear.
   */
  async frame<T = unknown>(expr: string, selector = SCREEN): Promise<T> {
    const ref = await until(`frame ${selector}`, () => this.frameRef(selector), 8000);
    const params: Msg = { expression: expr, awaitPromise: true, returnByValue: true };
    if ("contextId" in ref) {
      params["contextId"] = ref.contextId;
      return value<T>(await this.send("Runtime.evaluate", params));
    }
    return value<T>(await this.browser.send("Runtime.evaluate", params, ref.sessionId));
  }

  async navigate(url: string): Promise<void> {
    await this.send("Page.navigate", { url });
  }

  /** The tab's history: the index of the current entry and the URLs. */
  async history(): Promise<{ index: number; urls: string[]; ids: number[] }> {
    const h = await this.send("Page.getNavigationHistory");
    const entries = h["entries"] as Msg[];
    return {
      index: h["currentIndex"] as number,
      urls: entries.map((e) => e["url"] as string),
      ids: entries.map((e) => e["id"] as number),
    };
  }

  /** The browser's own Back or Forward: a traversal started from outside the page, as the toolbar button does. */
  async traverse(delta: number): Promise<void> {
    const h = await this.history();
    const id = h.ids[h.index + delta];
    if (id === undefined) throw new Error(`no history entry at ${h.index + delta}`);
    await this.send("Page.navigateToHistoryEntry", { entryId: id });
  }

  /**
   * A real click at top-level coordinates: it gives the frame and the top document a user activation. `button`: the
   * mouse button ("left", "middle", or "back" and "forward", the side buttons); `modifiers`: the CDP bit mask (Alt 1,
   * Ctrl 2, Meta 4, Shift 8).
   */
  async click(
    x: number,
    y: number,
    opts: { button?: "left" | "middle" | "back" | "forward"; modifiers?: number } = {},
  ): Promise<void> {
    const button = opts.button ?? "left";
    const buttons = { left: 1, middle: 4, back: 8, forward: 16 }[button];
    const modifiers = opts.modifiers ?? 0;
    await this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, modifiers });
    await this.send("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      buttons,
      clickCount: 1,
      modifiers,
    });
    await this.send("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      buttons: 0,
      clickCount: 1,
      modifiers,
    });
  }

  /** Types `text` into the focused element, as an input method would. */
  async type(text: string): Promise<void> {
    await this.send("Input.insertText", { text });
  }

  /**
   * Emulated CSS media features for the tab and each of its frames, also the ones that attach later (a frame in another
   * process is its own target). Null turns it off.
   */
  async emulateMedia(features: { name: string; value: string }[] | null): Promise<void> {
    this.media = { features: features ?? [] };
    await this.send("Emulation.setEmulatedMedia", this.media);
    for (const s of this.children.values())
      await this.browser.send("Emulation.setEmulatedMedia", this.media, s).catch(() => {});
  }
  private media: Msg | null = null;

  /** A tap with one finger, as a phone sends it: the browser makes the click from the touch. */
  async tap(x: number, y: number): Promise<void> {
    if (!this.touch) {
      await this.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      this.touch = true;
    }
    await this.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    await this.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }
  private touch = false;

  /**
   * Clicks (or with `tap`, taps) the middle of the element that `selector` finds in the frame on screen. An element
   * that is not well inside the viewport is first scrolled to its middle (a fixed bar may cover the edges), unless
   * `still`: then the element must already be there, and the page does not scroll.
   */
  async clickIn(
    selector: string,
    tap = false,
    opts: { still?: boolean; button?: "left" | "middle" | "back" | "forward"; modifiers?: number } = {},
  ): Promise<void> {
    const box = await this.eval<{ x: number; y: number } | null>(
      `(() => { const r = document.querySelector(${JSON.stringify(SCREEN)})?.getBoundingClientRect(); return r ? { x: r.left, y: r.top } : null; })()`,
    );
    if (box === null) throw new Error("no frame on screen");
    const at = await this.frame<{ x: number; y: number } | null>(
      `(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        let r = el.getBoundingClientRect();
        if (${opts.still === true ? "false" : "true"} && (r.top < 60 || r.bottom > innerHeight - 60)) { el.scrollIntoView({ block: "center", inline: "nearest" }); r = el.getBoundingClientRect(); }
        return r.bottom <= 0 || r.top >= innerHeight ? null : { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`,
    );
    if (at === null) throw new Error(`no ${selector} in view in the frame`);
    await (tap ? this.tap(box.x + at.x, box.y + at.y) : this.click(box.x + at.x, box.y + at.y, opts));
  }

  async key(key: string, code = key, keyCode = 0): Promise<void> {
    const k = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await this.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...k });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...k });
  }

  async escape(): Promise<void> {
    await this.key("Escape", "Escape", 27);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.off();
    await this.browser.send("Target.closeTarget", { targetId: this.targetId }).catch(() => {});
  }
}

function value<T>(r: Msg): T {
  if (r["exceptionDetails"] !== undefined) {
    const d = r["exceptionDetails"] as Msg;
    throw new Error(`evaluate: ${String(d["exception"]?.description ?? d["text"]).split("\n")[0]}`);
  }
  return r["result"]?.["value"] as T;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return url;
  }
}
