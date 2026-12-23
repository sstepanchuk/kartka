// The chat viewer (ARCHITECTURE 9.7; Q47 option A, Q66-Q69): the kartka page as a live MCP Apps card in Claude. It is
// the link shell's Shell in chat mode inside a small host bridge. Steps of 9.7:
// 1. handshake with the host; 2. the artifact from tool-result; 3. a view session from `viewer_open`; 4-8. the
// Shell's socket, srcdoc frame and bridge; 9. drops; 10. the fallback card. Height and display mode follow Q67.
// Every side effect is injected, so viewer.ts only wires the browser in and tests drive it with fakes.

import { HOST, openUrl, ORIGIN } from "@kartka/core/hosts";
import { NAV_GATE, type NavGoParams } from "@kartka/proto/bridge";
import { isPlainObject } from "@kartka/proto/guards";
import { CARD_LINE_PX, MCP_APPS_PROTOCOL, parseCardToolResult, VIEWER_OPEN_TOOL, type CardToolResult } from "@kartka/proto/viewer";
import { FAILING_AFTER, Shell, TEXT, type FrameHandle, type MountOptions, type StatusKey } from "../shell/app.ts";
import type { SocketFactory } from "../shell/conn.ts";
import { waitingFrame } from "../shell/dom.ts";
import { MemoryHistory, Navigator, PushGate } from "../shell/nav.ts";
import { buildChrome, createDocFrame, type Chrome } from "./chrome.ts";
import { HostRpc, resultText, type HostTarget } from "./host.ts";
import { BACK_BAR_PX, inlineCap, inlineFrame } from "./layout.ts";
import { cardOpenUrl, cardRef } from "./refs.ts";
import { ViewSession } from "./session.ts";
import { Theme } from "./theme.ts";

/** With no answer to `ui/initialize` in this time, the viewer goes on with an empty host context (9.7 step 1). */
export const HANDSHAKE_TIMEOUT_MS = 10_000;
/** A `viewer_open` without an answer in this time is one failed attempt (9.7 step 9). */
export const VIEWER_OPEN_TIMEOUT_MS = 20_000;
/** Only to forget the request: a late or missing answer leaves the card as it is. */
export const DISPLAY_MODE_TIMEOUT_MS = 15_000;
/** The host asks the person to confirm an external link first. */
export const OPEN_LINK_TIMEOUT_MS = 120_000;

/** The fallback card's reason lines that the link shell has no words for (9.7 step 10). */
export const LINES = {
  cannotConnect: "Cannot connect.",
  blocked: "Blocked by this app's security policy.",
  notFound: "Artifact not found.",
  forbidden: "No access to this artifact.",
  cannotOpen: "Cannot open this artifact.",
} as const;

/** A final `viewer_open` refusal, in the link shell's words where it has them. */
export function finalLine(code: string): string {
  switch (code) {
    case "not_found":
      return LINES.notFound;
    case "revoked":
      return TEXT.revoked;
    case "expired":
      return TEXT.expired;
    case "trashed":
      return TEXT.deleted;
    case "forbidden":
      return LINES.forbidden;
    default:
      return LINES.cannotOpen;
  }
}

export type ViewerDeps = {
  doc: Document;
  /** window.parent: the only source of JSON-RPC, and where it goes. */
  host: HostTarget;
  socket: SocketFactory;
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** window.innerWidth, for `size-changed` (as in the P6 card). */
  width(): number;
  visible(): boolean;
  /** requestAnimationFrame: `size-changed` goes at most once per frame. */
  frame(cb: () => void): void;
  now?: () => number;
  clock?: () => number;
  random?: () => number;
  /**
   * navigator.userActivation.isActive of the viewer's document, for the push gate (9.12); false when missing. A tap
   * in the page's frame activates the viewer's frame too [to verify].
   */
  activation?: () => boolean;
};

type Problem = { line: string; final: boolean };

export class Viewer {
  readonly #deps: ViewerDeps;
  readonly #now: () => number;
  readonly #rpc: HostRpc;
  readonly #chrome: Chrome;
  readonly #theme: Theme;

  /** The host context, merged with every `host-context-changed` (spec: partial updates). */
  #ctx: Record<string, unknown> = {};
  /** `ui/initialize` answered or timed out: notifications may go. */
  #ready = false;
  #card: CardToolResult | null = null;
  #collapsed = false;
  #tornDown = false;
  #shell: Shell | null = null;
  /** The card's history (9.12): a memory stack, never the host's. One per card, as the Shell. */
  #nav: Navigator | null = null;
  #title = "kartka";
  #browserUrl: string | null = null;
  /** What the fallback card says. A final one stays; one that is still trying goes with the next `welcome`. */
  #problem: Problem | null = null;
  #frame: HTMLIFrameElement | null = null;
  /** The current frame's content height; null until its first `ui.resize`. */
  #page: number | null = null;
  /** The last inline height a page was shown at: a reloaded frame keeps the card there until it reports. */
  #shownAt: number | null = null;
  #cardHeight = CARD_LINE_PX;
  #sent: { width: number; height: number } | null = null;
  #sizeQueued = false;
  /** nav.go (9.13 item 9): the gate of the viewer's taps, the last request's time, and whether it waits. */
  #goGate: PushGate | null = null;
  #lastGo = -Infinity;
  #goWait = false;

  constructor(deps: ViewerDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#chrome = buildChrome(deps.doc);
    this.#theme = new Theme(deps.doc);
    this.#rpc = new HostRpc(deps.host, {
      request: (method) => this.#onHostRequest(method),
      notification: (method, params) => this.#onHostNotification(method, params),
    });
    // Synchronous in the click: the host wants a fresh gesture for a display-mode request (9.7 "Open fully").
    this.#chrome.more.addEventListener("click", () => this.#onMore());
    this.#chrome.open.addEventListener("click", () => this.#openLink(this.#openTarget()));
    this.#chrome.back.addEventListener("click", () => this.#nav?.back());
  }

  /** Call after the message listener is in place: the answer may come at once. */
  start(): void {
    this.#layout();
    const params = {
      appInfo: { name: "kartka", version: "1" },
      // The spec has views declare the modes they support; a host may refuse fullscreen to one that did not.
      appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
      protocolVersion: MCP_APPS_PROTOCOL,
    };
    this.#rpc
      .request("ui/initialize", params, HANDSHAKE_TIMEOUT_MS, (r) => this.#onLateInitialize(r))
      .then(
        (r) => this.#onInitialized(r),
        () => this.#onInitialized(null),
      );
  }

  // -------------------------------------------------------------------------------------------------------
  // Browser events (viewer.ts)

  /** The one `message` listener (9.7 step 1): JSON-RPC only from window.parent, the bridge hello only from the frame. */
  onMessage(event: { source: unknown; data: unknown }): void {
    if (event.source === this.#deps.host) return this.#rpc.receive(event.data);
    // The Shell takes only a bridge hello, and only from its own frame's window.
    this.#shell?.onWindowMessage(event);
  }

  onVisibilityChange(): void {
    this.#shell?.onVisibilityChange();
  }

  onOnline(): void {
    this.#shell?.onOnline();
  }

  onWindowResize(): void {
    // The fallback's text may wrap to another height at the new width.
    this.#layout();
  }

  /**
   * The host's CSP blocked the viewer's own request to kartka or u.kartka (9.7 step 10, still trying). A report-only
   * policy blocks nothing: the request went through, so the card stays as it is.
   */
  onSecurityViolation(blockedUri: string, disposition: string): void {
    if (disposition === "report") return;
    let host: string;
    try {
      host = new URL(blockedUri).hostname;
    } catch {
      return;
    }
    if (this.#card !== null && (host === HOST.shell || host === HOST.content)) this.#fail(LINES.blocked, false);
  }

  // -------------------------------------------------------------------------------------------------------
  // Host

  #onInitialized(result: unknown): void {
    const r = isPlainObject(result) ? result : {};
    const ctx = r["hostContext"];
    if (isPlainObject(ctx)) this.#ctx = { ...ctx };
    this.#theme.apply(this.#ctx);
    this.#rpc.notify("ui/notifications/initialized");
    this.#ready = true;
    // A card may start in fullscreen; the Shell, if a tool-result already started it, must know.
    this.#shell?.setScroll(this.#fullscreen);
    this.#layout();
  }

  /**
   * The `ui/initialize` answer after the viewer went on without it: its host context still counts (fullscreen,
   * theme, the cap), under whatever `host-context-changed` brought since. `initialized` was sent already.
   */
  #onLateInitialize(result: unknown): void {
    const ctx = isPlainObject(result) ? result["hostContext"] : undefined;
    if (this.#tornDown || !isPlainObject(ctx)) return;
    const mode = ctx["displayMode"];
    this.#ctx = { ...ctx, ...this.#ctx, displayMode: this.#ctx["displayMode"] };
    this.#theme.apply(this.#ctx);
    if (this.#ctx["displayMode"] === undefined && mode !== undefined) this.#setDisplayMode(mode);
    this.#layout();
  }

  #onHostRequest(method: string): unknown {
    if (method === "ping") return {};
    if (method === "ui/resource-teardown") {
      this.#tornDown = true;
      // Closes the socket with 1000 and removes the frame.
      this.#shell?.stop();
      return {};
    }
    return undefined;
  }

  #onHostNotification(method: string, params: unknown): void {
    if (this.#tornDown || this.#collapsed) return;
    switch (method) {
      case "ui/notifications/tool-result":
        return this.#onToolResult(params);
      case "ui/notifications/tool-cancelled":
        return this.#collapse();
      case "ui/notifications/host-context-changed":
        return this.#onContextChanged(params);
      default:
        // tool-input and tool-input-partial are never used (9.7 step 2).
        return;
    }
  }

  #onContextChanged(params: unknown): void {
    if (!isPlainObject(params)) return;
    const mode = params["displayMode"];
    this.#ctx = { ...this.#ctx, ...params, displayMode: this.#ctx["displayMode"] };
    this.#theme.apply(this.#ctx);
    if (mode !== undefined) this.#setDisplayMode(mode);
    // The cap and the button's words may have changed too.
    this.#layout();
  }

  /** 9.7 step 2: the first result decides; an error or another shape collapses the card for good. */
  #onToolResult(params: unknown): void {
    if (this.#card !== null) return;
    const card = isPlainObject(params) && params["isError"] !== true ? parseCardToolResult(resultText(params)) : null;
    if (card === null) return this.#collapse();
    this.#card = card;
    this.#title = card.title ?? "kartka";
    this.#browserUrl = cardOpenUrl(card);
    this.#begin(card);
  }

  #collapse(): void {
    this.#collapsed = true;
    this.#shell?.stop();
    this.#layout();
  }

  /** Steps 3-9: the Shell in chat mode, with sessions from `viewer_open`. */
  #begin(card: CardToolResult): void {
    const id = card.id;
    const ref = cardRef(card);
    const session = new ViewSession(
      id,
      () => this.#rpc.request("tools/call", { name: VIEWER_OPEN_TOOL, arguments: { ref } }, VIEWER_OPEN_TIMEOUT_MS),
      this.#now,
      {
        opened: (r) => {
          this.#title = r.title;
          this.#browserUrl = r.open_url;
          this.#layout();
        },
        final: (code) => {
          this.#shell?.stop();
          this.#fail(finalLine(code), true);
        },
        failed: (inARow) => {
          if (inARow >= FAILING_AFTER) this.#fail(LINES.cannotConnect, false);
        },
      },
    );
    // `local.*` (9.7 step 7): the card's memory, kept across frame reloads, gone when the card unmounts.
    const local = new Map<string, string>();
    const nav = new Navigator({
      card: id,
      history: new MemoryHistory(),
      clock: this.#deps.clock ?? (() => performance.now()),
      activation: this.#deps.activation ?? (() => false),
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    });
    // The back control shows and hides with the stack.
    nav.onChange = () => this.#layout();
    this.#nav = nav;
    const shell = new Shell({
      id,
      token: "",
      wsUrl: `wss://${HOST.shell}/ws/${id}`,
      contentBase: ORIGIN.content,
      uploadUrl: `${ORIGIN.shell}/api/${id}/files`,
      socket: this.#deps.socket,
      mountFrame: (doc, _name, opts) => this.#mountFrame(doc, opts),
      status: (_text, key) => this.#onStatus(key),
      storage: { getItem: (k) => local.get(k) ?? null, setItem: (k, v) => void local.set(k, v) },
      fetch: this.#deps.fetch,
      openWindow: (url) => this.#openLink(url),
      visible: this.#deps.visible,
      now: this.#now,
      ...(this.#deps.clock === undefined ? {} : { clock: this.#deps.clock }),
      ...(this.#deps.random === undefined ? {} : { random: this.#deps.random }),
      chat: { session: () => session.get(), resize: (h) => this.#onPageHeight(h), refused: () => session.forget() },
      nav,
      go: (p) => this.#go(p),
    });
    this.#shell = shell;
    shell.setScroll(this.#fullscreen);
    shell.start();
  }

  #onStatus(key: StatusKey | null): void {
    switch (key) {
      case null:
        // A `welcome`: what was still trying is over.
        if (this.#problem !== null && !this.#problem.final) this.#problem = null;
        break;
      case "failing":
        return this.#fail(LINES.cannotConnect, false);
      case "unloadable":
        return this.#fail(TEXT.unloadable, false);
      case "revoked":
      case "expired":
      case "deleted":
      case "closed":
      case "invalid":
        return this.#fail(TEXT[key], true);
      case "loading":
      case "offline":
        // The card keeps what it shows; the page hears `state` itself.
        break;
    }
    this.#layout();
  }

  #fail(line: string, final: boolean): void {
    if (this.#problem?.final === true) return;
    this.#problem = { line, final };
    this.#layout();
  }

  // -------------------------------------------------------------------------------------------------------
  // Frame

  /** With `wait` the frame lies invisible on top of the old one until `reveal` (9.12), as by link. */
  #mountFrame(srcdoc: string, opts?: MountOptions): FrameHandle {
    const frame = createDocFrame(this.#deps.doc, srcdoc);
    // Laid out c px tall until its first ui.resize: a 100vh page then measures c, not a height of its own making.
    frame.style.height = `${this.#frameCap()}px`;
    const reveal = waitingFrame(this.#deps.doc, this.#chrome.stage, frame, opts?.wait === true);
    this.#chrome.stage.append(frame);
    this.#frame = frame;
    this.#page = null;
    // A page came after all (a re-fetch when the person came back, or a `reload`): what was still trying is over.
    if (this.#problem !== null && !this.#problem.final) this.#problem = null;
    this.#layout();
    return {
      get window() {
        return frame.contentWindow;
      },
      remove: () => {
        frame.remove();
        if (this.#frame !== frame) return;
        this.#frame = null;
        this.#page = null;
      },
      reveal,
    };
  }

  #onPageHeight(height: number): void {
    this.#page = height;
    this.#layout();
  }

  // -------------------------------------------------------------------------------------------------------
  // Layout (9.7 "Height", Q67)

  get #fullscreen(): boolean {
    return this.#ctx["displayMode"] === "fullscreen";
  }

  #canFullscreen(): boolean {
    const modes = this.#ctx["availableDisplayModes"];
    return Array.isArray(modes) && modes.includes("fullscreen");
  }

  #cap(): number {
    return inlineCap(this.#ctx["containerDimensions"]);
  }

  /** The back bar (9.12): while a view inside the card is open and the page shows, inline and in fullscreen. */
  get #barShown(): boolean {
    const page = this.#frame !== null && (this.#page !== null || this.#shownAt !== null);
    return !this.#collapsed && this.#problem === null && page && this.#nav?.canBack === true;
  }

  /** The frame's inline cap: c, less the bar when it shows. */
  #frameCap(): number {
    return Math.max(0, this.#cap() - (this.#barShown ? BACK_BAR_PX : 0));
  }

  #setDisplayMode(mode: unknown): void {
    if (mode !== "inline" && mode !== "fullscreen" && mode !== "pip") return;
    const was = this.#fullscreen;
    this.#ctx["displayMode"] = mode;
    if (this.#fullscreen === was) return;
    this.#shell?.setScroll(this.#fullscreen);
    // Back inline the host must hear the card's size again, even an unchanged one.
    if (!this.#fullscreen) this.#sent = null;
    this.#layout();
  }

  #onMore(): void {
    if (!this.#canFullscreen()) return this.#openLink(this.#openTarget());
    this.#rpc.request("ui/request-display-mode", { mode: "fullscreen" }, DISPLAY_MODE_TIMEOUT_MS).then(
      (r) => {
        if (isPlainObject(r)) this.#setDisplayMode(r["mode"]);
      },
      // Refused: the card stays as it is.
      () => {},
    );
  }

  #openTarget(): string {
    return this.#browserUrl ?? (this.#card === null ? ORIGIN.shell : openUrl(this.#card.id));
  }

  #openLink(url: string): void {
    this.#rpc.request("ui/open-link", { url }, OPEN_LINK_TIMEOUT_MS).catch(() => {});
  }

  /**
   * A tap on a `kartka:` link in chat (9.13 item 9): the host opens the target's `/open/<id>` in the browser, after the
   * person agrees. One request at a time, at most one per NAV_GATE.gapMs, and only through the gate of the viewer's
   * activation. Nothing opens in place, and the card's memory history does not change.
   */
  #go(p: NavGoParams): void {
    const clock = this.#deps.clock ?? (() => performance.now());
    this.#goGate ??= new PushGate(clock, this.#deps.activation ?? (() => false));
    const t = clock();
    if (this.#goWait || !this.#deps.visible() || t - this.#lastGo <= NAV_GATE.gapMs || !this.#goGate.allow()) return;
    this.#lastGo = t;
    this.#goWait = true;
    const url = openUrl(p.id) + (p.row === undefined ? "" : `#${p.row}`);
    this.#rpc
      .request("ui/open-link", { url }, OPEN_LINK_TIMEOUT_MS)
      .catch(() => {})
      .finally(() => (this.#goWait = false));
  }

  /** Puts the card in its state: which chrome shows, how tall the card and the frame are. */
  #layout(): void {
    const { card, bar, line, fade, more, fallback, title, reason } = this.#chrome;
    const full = this.#fullscreen;
    const barPx = this.#barShown ? BACK_BAR_PX : 0;
    const c = this.#frameCap();
    let height = CARD_LINE_PX;
    let frameHeight = c;
    let showLine = false;
    let clipped = false;
    const problem = this.#collapsed ? null : this.#problem;
    if (this.#collapsed) {
      height = 0;
    } else if (problem !== null) {
      // Over the frame, which may still be there behind it (still trying).
    } else if (this.#frame === null) {
      showLine = true;
    } else if (this.#page === null) {
      showLine = this.#shownAt === null;
      height = this.#shownAt === null ? CARD_LINE_PX : this.#shownAt + barPx;
    } else {
      const f = inlineFrame(this.#page, c);
      frameHeight = f.frame;
      height = f.frame + barPx;
      clipped = f.clipped;
      // The frame's height: the bar may come and go while the page stays.
      this.#shownAt = f.frame;
    }
    bar.hidden = barPx === 0;
    line.hidden = !showLine;
    fade.hidden = full || !clipped;
    more.textContent = this.#canFullscreen() ? "Open fully" : "Open in browser";
    fallback.hidden = problem === null;
    if (problem !== null) {
      title.textContent = this.#title;
      reason.textContent = problem.line;
      height = Math.max(CARD_LINE_PX, Math.ceil(fallback.getBoundingClientRect().height));
    }
    this.#chrome.stage.hidden = this.#collapsed;
    this.#deps.doc.documentElement.classList.toggle("full", full);
    card.style.height = full ? "" : `${height}px`;
    if (this.#frame !== null) this.#frame.style.height = full ? "" : `${frameHeight}px`;
    this.#cardHeight = height;
    this.#queueSize();
  }

  /** `size-changed {width, height}` at most once per animation frame, only on a change, and never in fullscreen. */
  #queueSize(): void {
    if (!this.#ready || this.#tornDown || this.#fullscreen || this.#sizeQueued) return;
    this.#sizeQueued = true;
    this.#deps.frame(() => {
      this.#sizeQueued = false;
      if (this.#tornDown || this.#fullscreen) return;
      const width = this.#deps.width();
      const height = this.#cardHeight;
      if (this.#sent !== null && this.#sent.width === width && this.#sent.height === height) return;
      this.#sent = { width, height };
      this.#rpc.notify("ui/notifications/size-changed", { width, height });
    });
  }
}
