// FROZEN: apps/shell/src/shell/app.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// The shell's core (ARCHITECTURE 4.3, 5.4, 9.1, 9.2, 9.5, 10.2): socket protocol, document cache with optimistic
// writes, the sandboxed frame and the bridge server. Every side effect (socket, frame, fetch, storage, window.open,
// visibility, status text) is injected, so shell.ts only wires the browser in and tests drive it with fakes.
//
// The link token lives here and goes only to the socket subprotocol and the upload's Authorization header. The
// frame sees the content token (in its own address) and nothing else.
//
// The chat viewer (9.7) runs this same class with `chat` in its deps. It differs only where 9.7 steps 5-9 say: a
// view session per connect and upload instead of a fixed token, a srcdoc frame from fetched HTML, the content base
// in the port message, the page height to the card, and `ui.scroll`. The session never reaches the frame either.
//
// With a navigator in its deps (9.12) the Shell builds each frame for the current history entry (file, fragment,
// state, position), declares `nav` in the port message, and lets a new frame wait on top of the old one until it has
// restored the position. Without one it behaves as before navigation existed.
//
// With `go` (9.13) the port message also declares `nav.go`, and a tap on a `kartka:` link reaches the deck (the link
// shell) or the viewer through it. `welcome` and `shown` tell the deck when a card that it opens can take the screen.

import {
  applyLocalChanges,
  BRIDGE_VERSION,
  RPC_ERROR,
  type BridgeNotification,
  type BridgeNotificationName,
  type BridgeNotifications,
  type BridgeResponse,
  LOCAL_MAX_BYTES,
  LOCAL_NAME_PREFIX,
  NAV_REVEAL_MAX_MS,
  NAV_VERSION,
  type BridgePortMessage,
  type LocalChange,
  type LocalMap,
  type Me,
  type NavGoParams,
  type NavRect,
  type NavStart,
  type RpcId,
  type SnapshotMetadata,
  type StateParams,
  type SubscribeTarget,
} from "../../../../packages/proto/src/bridge.ts";
import { ORIGIN } from "../../../core/src/hosts.ts";
import { isPathTokenShape, tokenShape } from "../../../core/src/tokens.ts";
import {
  ERROR_CODES,
  FILE_MAX_BYTES,
  WRITE_COALESCE_MS,
  type CollectionPath,
  type DocPath,
  type DocSnapshot,
  type ErrorCode,
  type Query,
  type WriteOp,
  type WriteResult,
} from "../../../../packages/proto/src/data.ts";
import { isPlainObject, jsonByteLength, parentOf } from "../../../../packages/proto/src/guards.ts";
import { chatSrcdoc } from "../../../../packages/proto/src/html.ts";
import { isFileId, type ArtifactId } from "../../../../packages/proto/src/ids.ts";
import { coalesce, runQuery } from "../../../../packages/proto/src/query.ts";
import {
  AnswerPacer,
  newWriteClient,
  SOCKET_RATE,
  type AckMessage,
  type ByeReason,
  type ServerMessage,
  type WelcomeMessage,
} from "../../../../packages/proto/src/ws.ts";
import { encodeFileName, FILE_NAME_HEADER, isOwnerRoot, openPath, socketProtocols, tokenExpiry } from "../paths.ts";
import { parseCall, rpcFailure, isBridgeHello, type BridgeCall } from "./bridge.ts";
import { bridgeCurrent, DocCache, toBridgeDoc, type AppError, type PendingWrite, type ViewDoc, type WriteWaiter } from "./cache.ts";
import { Connection, type SocketFactory } from "./conn.ts";
import type { Navigator } from "./nav.ts";
import { endLine } from "./state.ts";
import { TEXT } from "./strings.ts";

/** Refresh the content token when less than this is left and the tab is visible (4.3). */
export const CT_REFRESH_MS = 60 * 60 * 1000;
/** A continuously visible tab refreshes this long before the frame's token expires (4.3). */
export const CT_EXPIRY_MARGIN_MS = 60 * 1000;
/**
 * Consecutive failed connects before the status says "No connection". A link or owner token that the Worker refuses
 * now ends at once with `bye` (decision 119), so this means the network or the server (a 429, a 502). A link that
 * never connected also stops retrying then, until the tab becomes visible again or the browser comes online.
 */
export const FAILING_AFTER = 5;
/** Consecutive failures (about 90 s of backoff) after which a visible tab that never connected stops retrying. */
export const PARK_AFTER = 8;
/**
 * Chat: from this many failures in a row (Connection's count, which the drop of a live socket starts at 1), a
 * connect that closes before `welcome` also drops the held view session (9.7 step 9).
 */
export const SESSION_DROP_AFTER = 3;
/** Chat: a failed fetch of the page's HTML is tried once more after this (9.7 step 5). */
export const PAGE_RETRY_MS = 1000;

/**
 * The link shell's words (strings.ts, the English of the string table). Every end is one of three screens (decisions
 * 118, 119): "This link doesn't work" (a link holder also learns whom to ask), "No connection", and for the owner
 * "Session ended" with "Sign in again". The owner's card opened through another card can also end with the words of a
 * refused switch, "This card is not open through links." with "Open as member" (`member`). The server tells a link
 * holder no reason, and the screen tells none either. The chat viewer words every key itself.
 */
export { TEXT };

/** An end for good: a `bye` reason, close 4000 without one, or a token that cannot be one. */
export type Terminal = ByeReason | "closed" | "invalid";

/** Which status it is, for a host that words it itself (the chat viewer's card) and for the deck. */
export type StatusKey = "loading" | "offline" | "failing" | Terminal | "unloadable";

/**
 * The end screen of a link shell (decisions 118, 119): `gone` "This link doesn't work", the owner's `session`, or
 * `member` "This card is not open through links." with "Open as member".
 */
export type EndScreen = "gone" | "session" | "member";

/**
 * The end screen of a terminal status for the holder of `token`. A link holder sees `gone` for every end. The owner
 * (an owner root) sees `session`, whose Sign in again reloads the owner address and mints a new token, for every end
 * but two. The trash is `gone`: /open mints a token for a trashed card too, so Sign in again would loop there. A
 * follow token `<A>~<owner token>` that ends `revoked` or `closed` is `member`: the path from A to this card is cut
 * (A lost the link, A is in the trash, the owner left A), and /open mints the same token again, because it checks
 * only the membership of A, so Sign in again would loop too. "Open as member" goes to the card's own `/open/<id>`.
 * `expired`: the owner token's own exp has passed (then it is `session` whatever the server said).
 */
export function endScreen(key: Terminal, token: string, expired: boolean): EndScreen {
  if (!isOwnerRoot(token)) return "gone";
  if (expired) return "session";
  if (key === "deleted") return "gone";
  return tokenShape(token) === "follow" && (key === "revoked" || key === "closed") ? "member" : "session";
}

/**
 * The English words of an end screen: a link holder's "This link doesn't work" also says whom to ask (state.ts
 * `endLine`, whose keys the link shell's view translates). `member` has the owner's "This link doesn't work." here:
 * the words of a refused switch are the deck's (strings.ts DECK_TEXT), which the chat viewer does not carry, and the
 * deck puts them in.
 */
export function endText(screen: EndScreen, token: string): string {
  return endLine(screen === "session", isOwnerRoot(token))
    .map((k) => TEXT[k])
    .join(" ");
}

/** What the bridge needs of the frame's window. */
export type FrameWindow = { postMessage(message: unknown, targetOrigin: string, transfer: Transferable[]): void };

/**
 * A mounted frame. `window` is read at message time: it is the identity the handshake checks. `reveal` shows a frame
 * that was mounted with `wait` (9.12); it does nothing for one that was not.
 */
export type FrameHandle = { readonly window: FrameWindow | null; remove(): void; reveal(): void };

/**
 * `wait`: mount the frame invisible and inert on top of the frame on screen, which goes inert, until `reveal` (9.12
 * "Scroll and view restore", step 4).
 */
export type MountOptions = { wait: boolean };

/** What the chat viewer adds (9.7). */
export type ShellChat = {
  /** A view session for the next connect or upload (4.7). A rejection is one failed attempt. */
  session(): Promise<string>;
  /** The current page's content height (`ui.resize`, Q67): the card sizes itself to it. */
  resize(height: number): void;
  /**
   * The held session may be dead: `SESSION_DROP_AFTER` connects in a row closed before `welcome`, or an upload got
   * 401. Ask anew next time.
   */
  refused(): void;
};

export type ShellDeps = {
  id: ArtifactId;
  /** The link or owner token from the address. Unused in chat mode, where sessions come from `chat.session`. */
  token: string;
  /** `wss://<shell host>/ws/<id>`. */
  wsUrl: string;
  /** Origin of u.kartka, without a trailing slash. */
  contentBase: string;
  /** `/api/<id>/files` (chat: the absolute URL on kartka). */
  uploadUrl: string;
  socket: SocketFactory;
  /**
   * Link: `source` is the frame's u.kartka address. Chat: it is the whole srcdoc document (9.7 step 6). `name` seeds
   * the frame's window.name, which rt reads synchronously at parse time (rt/local.ts; empty in chat, where rt keeps
   * the local map in memory only).
   */
  mountFrame(source: string, name: string, opts?: MountOptions): FrameHandle;
  /**
   * `null` hides the status bar. `key` names the status for the chat viewer, which shows its own words. `signIn`: the
   * owner's "Session ended" with its button. `member`: the end screen `member`, and the path of its "Open as member".
   */
  status(text: string | null, key: StatusKey | null, signIn?: boolean, member?: string): void;
  /** The device's local map store (link: localStorage), or the card's memory (chat). */
  storage: Pick<Storage, "getItem" | "setItem"> | null;
  fetch(url: string, init: RequestInit): Promise<Response>;
  /** `link.open`, only while `visible()`. */
  openWindow(url: string): void;
  /** The tab is visible and, between cards (9.13), this card is the one on screen. */
  visible(): boolean;
  /** Wall clock (epoch ms): token expiry. */
  now?: () => number;
  /** Monotonic ms (default performance.now): socket pacing and coalescing windows, which a clock change must not move. */
  clock?: () => number;
  random?: () => number;
  /** Present only in the chat viewer. */
  chat?: ShellChat;
  /** Navigation inside the card (9.12): by link over the tab's history, in chat over the viewer's memory stack. */
  nav?: Navigator;
  /** `nav.go` from the current port (9.13), already checked; the page gets `null` at once. Also declares `go`. */
  go?: (p: NavGoParams) => void;
  /** Once, at the first `welcome`, before the first frame mounts. */
  welcome?: () => void;
  /** Once, when the first frame is ready: its `nav.ready`, or NAV_REVEAL_MAX_MS after it mounted. */
  shown?: () => void;
  /**
   * Between cards (9.13 item 5): the CSS px at the top of the frame that the back pill takes, 0 for no pill. Read at
   * each hello; a number above 0 goes in the port message (`nav.top`), and rt sets it as `--kartka-top`.
   */
  top?: () => number;
};

/** A `nav.probe` that waits for its answer (`probe`). */
type Probe = NavRect & { n: number; done: (busy: boolean | null) => void; timer?: ReturnType<typeof setTimeout> };

type Waiter = { resolve: () => void; reject: (e: AppError) => void };

type Sub = { target: SubscribeTarget; key: string | null };

type View = { docs: ViewDoc[]; metadata: SnapshotMetadata };

/**
 * A content token and the rev it is signed for, kept as one value: the token opens only that rev (4.3), so a frame
 * or file URL is always built from one of these, never from a token and a rev that arrived apart. `exp` is epoch ms.
 */
type Content = { rev: string; ct: string; exp: number };

const TERMINAL_CODE: Record<Terminal, ErrorCode> = {
  revoked: "revoked",
  expired: "expired",
  deleted: "revoked",
  closed: "revoked",
  invalid: "revoked",
};

/** Random per-tab client part of write ids (`[A-Za-z0-9_-]`), so the DO can tell a resent write from a new one (proto ws.ts). */
function appError(code: ErrorCode): AppError {
  return { code };
}

function isAppError(e: unknown): e is AppError {
  return isPlainObject(e) && typeof e["code"] === "string" && (ERROR_CODES as readonly string[]).includes(e["code"]);
}

function targetCollection(t: SubscribeTarget): CollectionPath {
  return t.kind === "doc" ? parentOf(t.path) : t.query.collection;
}

/**
 * Upload HTTP failure to a page error code: the Worker's JSON `error` when it is one, else by status. A 404 on
 * `/api/<id>/files` is the card that what the person holds no longer reaches (the path is fixed, so never a bad id):
 * a dead link or a follow, `revoked` ("this link no longer works", decision 119), not a missing document.
 */
export function uploadErrorCode(status: number, body: unknown): ErrorCode {
  const named = isPlainObject(body) ? body["error"] : undefined;
  if (named === "trashed" || named === "not_found") return "revoked";
  if (typeof named === "string" && (ERROR_CODES as readonly string[]).includes(named)) return named as ErrorCode;
  if (status === 401 || status === 410 || status === 404) return "revoked";
  if (status === 403) return "forbidden";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limited";
  // 415: a photo or video the server could not clean (HEIC, a broken file; ARCHITECTURE 9.5).
  if (status === 400 || status === 411 || status === 415) return "invalid";
  return "offline";
}

export class Shell {
  readonly cache = new DocCache();
  readonly #conn: Connection;
  readonly #now: () => number;
  readonly #clock: () => number;

  #me: Me | null = null;
  /** `welcome` arrived on the current socket. */
  #live = false;
  #sentSince = false;
  #everWelcomed = false;
  #terminal: Terminal | null = null;

  /** Newest token and rev from `welcome`, `reload` or `ct`. */
  #latest: Content | null = null;
  #frame: FrameHandle | null = null;
  /** The frame on screen while `frame` waits for its restore (9.12); it goes at `nav.ready` or NAV_REVEAL_MAX_MS. */
  #leaving: FrameHandle | null = null;
  #revealTimer: ReturnType<typeof setTimeout> | undefined;
  /** `deps.shown`: armed at the first mount, null once it ran. */
  #shownTimer: ReturnType<typeof setTimeout> | null | undefined;
  /** What the mounted frame was loaded with. */
  #frameContent: Content | null = null;
  #ctRequested = false;
  #ctTimer: ReturnType<typeof setTimeout> | undefined;
  /** Chat: the content base the mounted frame was built for; it rides in the port message. */
  #frameBase: string | null = null;
  /** Chat: the page HTML being fetched, until it is mounted or given up, and its file (null: index.html). */
  #pageLoad: Content | null = null;
  #pageFile: string | null = null;
  /** Chat: bumped by every load, drop and end, so an older fetch in flight mounts nothing. */
  #pageGen = 0;
  #pageTimer: ReturnType<typeof setTimeout> | undefined;
  /** Chat: whether the page may scroll (Q67); null until the viewer says, and by link always. */
  #scroll: boolean | null = null;

  #port: MessagePort | null = null;
  #portGen = 0;
  /** The back pill's ask (9.13 item 5), until its answer, its timeout or the end; and the last ask's number. */
  #probe: Probe | null = null;
  #probes = 0;
  readonly #subs = new Map<number, Sub>();
  #lastState = "";

  #nextRid = 1;
  /** This tab's `wid` client (proto ws.ts). */
  readonly #cid = newWriteClient();
  readonly #loading = new Map<CollectionPath, { rid: number | null; waiters: Waiter[] }>();
  /** `docs` frames of a `sub` reply that said `more`, by rid, until the last one. */
  readonly #partial = new Map<number, DocSnapshot[]>();
  #readyWaiters: Waiter[] = [];
  /** `write` and `sub` stay within the DO's per-socket limits for any network delay (proto ws.ts). */
  readonly #writePace = new AnswerPacer(SOCKET_RATE.write);
  readonly #subPace = new AnswerPacer(SOCKET_RATE.sub);
  #flushTimer: ReturnType<typeof setTimeout> | undefined;
  #subTimer: ReturnType<typeof setTimeout> | undefined;
  /** Source of outbox stamps (cache.ts PendingWrite). */
  #stamps = 0;

  readonly #deps: ShellDeps;

  constructor(deps: ShellDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
    this.#clock = deps.clock ?? (() => performance.now());
    const chat = deps.chat;
    this.#conn = new Connection(
      deps.wsUrl,
      // Chat: a session read before every attempt, so a reconnect never offers an expired one (9.7 step 9).
      chat === undefined ? socketProtocols(deps.token) : async () => socketProtocols(await chat.session()),
      deps.socket,
      {
        open: () => this.#onOpen(),
        message: (m) => this.#onMessage(m),
        down: (n) => this.#onDown(n),
        closed: () => this.#end("closed"),
      },
      deps.random,
    );
  }

  start(): void {
    if (this.#deps.chat === undefined) {
      // A token that cannot be one ends here, with no socket. Only a link, owner or follow token belongs in an
      // address; a view session pasted there must not open a tab (4.7).
      if (!isPathTokenShape(tokenShape(this.#deps.token))) return this.#end("invalid");
      if (this.#tokenExpired()) return this.#end("expired");
    }
    this.#deps.nav?.attach({
      state: (params) => this.#notify("nav.state", params),
      remount: () => this.#swapFrame(),
    });
    this.#say("loading");
    this.#conn.start();
  }

  /**
   * "Try again" on "No connection" (BRIEF 3.5): "Loading…" again, and a connect now, also from a parked retry. One
   * that fails again says "No connection" again.
   */
  retry(): void {
    if (this.#terminal !== null) return;
    this.#say("loading");
    this.#conn.nudge();
  }

  /** For good and quietly: the chat viewer's teardown, or a final answer that it shows itself (9.7). */
  stop(): void {
    this.#end("closed", false);
  }

  /**
   * Chat (Q67): whether the page may scroll its own viewport. Sent now and again after every port handover: a new
   * frame's rt starts unlocked.
   */
  setScroll(enabled: boolean): void {
    this.#scroll = enabled;
    this.#notify("ui.scroll", { enabled });
  }

  /**
   * Asks the page whether it has something under `r`, the open back pill's rectangle in the frame (9.13 item 5).
   * `done` gets its `nav.busy` answer, or null: NAV_REVEAL_MAX_MS after the ask with none (an old rt, a busy page),
   * at the card's end, or when it fails to connect. The ask goes now if the first frame is ready, else once it is
   * (`#showFirst`). A new ask replaces the one that waits.
   */
  probe(r: NavRect, done: (busy: boolean | null) => void): void {
    clearTimeout(this.#probe?.timer);
    this.#probe = { ...r, n: ++this.#probes, done };
    if (this.#terminal !== null) this.#answer(null);
    else if (this.#shownTimer === null) this.#ask();
  }

  #ask(): void {
    const p = this.#probe;
    if (p === null || p.timer !== undefined) return;
    this.#notify("nav.probe", { n: p.n, x: p.x, y: p.y, w: p.w, h: p.h });
    p.timer = setTimeout(() => this.#answer(null, p.n), NAV_REVEAL_MAX_MS);
  }

  /** The answer of ask `n` (by default the one that waits). */
  #answer(busy: boolean | null, n = this.#probe?.n): void {
    const p = this.#probe;
    if (p === null || p.n !== n) return;
    clearTimeout(p.timer);
    this.#probe = null;
    p.done(busy);
  }

  /**
   * An owner token (12 h) past its `exp`: the Worker answers 401, which a browser reports as a plain drop. Link only:
   * an expired view session is never terminal, the next attempt gets a new one (9.7 step 9).
   */
  #tokenExpired(): boolean {
    if (this.#deps.chat !== undefined) return false;
    const exp = tokenExpiry(this.#deps.token);
    return exp !== null && exp <= this.#now();
  }

  /** Current level and person once `welcome` arrived (tests, status). */
  get who(): Me | null {
    return this.#me;
  }

  get ended(): Terminal | null {
    return this.#terminal;
  }

  // -------------------------------------------------------------------------------------------------------
  // Browser events

  /** `message` on window: only the frame's own window may start the bridge (9.1 step 5). */
  onWindowMessage(event: { source: unknown; data: unknown }): void {
    const win = this.#frame?.window ?? null;
    if (win === null || event.source !== win || this.#terminal !== null) return;
    if (!isBridgeHello(event.data)) return;
    // A new hello from the same window is the page reloading itself: the old port and its subscriptions go.
    this.#closePort();
    const channel = new MessageChannel();
    const gen = ++this.#portGen;
    this.#port = channel.port1;
    this.#port.onmessage = (e: MessageEvent) => this.#onPortMessage(gen, e.data);
    const message: BridgePortMessage = { kartka: "port", v: BRIDGE_VERSION };
    // Chat: the srcdoc frame has no address of its own, so it learns its content base here (9.7 step 7).
    if (this.#frameBase !== null) message.base = this.#frameBase;
    // Navigation (9.12): the entry this document starts at, as it is now (a page that reloads itself starts anew).
    if (this.#deps.nav !== undefined) {
      message.nav = { v: NAV_VERSION, at: this.#deps.nav.start() };
      if (this.#deps.go !== undefined) message.nav.go = true;
      const top = this.#deps.top?.() ?? 0;
      if (top > 0) message.nav.top = top;
    }
    win.postMessage(message, "*", [channel.port2]);
    if (this.#scroll !== null) this.#notify("ui.scroll", { enabled: this.#scroll });
    this.#lastState = "";
    this.#pushState();
  }

  onVisibilityChange(): void {
    if (!this.#deps.visible()) {
      // A hidden tab may be frozen or discarded next: writes waiting for later ones to join them go now.
      for (const w of this.cache.outbox) w.holdUntil = null;
      return this.#flushOutbox();
    }
    this.#conn.nudge();
    this.#checkCt();
    // Chat: a page whose HTML did not load tries again when the person is back (9.7 step 10, still trying).
    if (this.#deps.chat !== undefined && this.#live && this.#frame === null && this.#pageLoad === null) this.#swapFrame();
  }

  onOnline(): void {
    this.#conn.nudge();
  }

  // -------------------------------------------------------------------------------------------------------
  // Socket

  #onOpen(): void {
    this.#ctRequested = false;
    this.#sentSince = this.cache.ready;
    this.#conn.send(this.#sentSince ? { t: "hello", since: this.cache.seq } : { t: "hello" });
  }

  #onMessage(msg: ServerMessage): void {
    if (this.#terminal !== null) return;
    switch (msg.t) {
      case "welcome":
        return this.#onWelcome(msg);
      case "ack": {
        this.#writePace.answered(msg.rid, this.#clock());
        const w = this.cache.take(msg.rid);
        if (w !== undefined) this.#settle(w, msg);
        // The answer frees pacing, and a write held behind this one (a conditional write to the same document) may go.
        this.#flushOutbox();
        return this.#changed();
      }
      case "changes":
        this.cache.applyChanges(msg.docs, msg.seq);
        return this.#changed();
      case "docs": {
        this.#subPace.answered(msg.rid, this.#clock());
        this.#onDocs(msg);
        // The answer frees pacing for collections still waiting.
        return this.#flushSubs();
      }
      case "ct":
        this.#latest = { rev: msg.rev, ct: msg.ct, exp: msg.exp };
        this.#ctRequested = false;
        // Swaps only if the frame still needs it: a `reload` since the request may have brought a token already.
        return this.#checkCt();
      case "reload":
        // The old token cannot open the new rev; the message carries one that can.
        this.#latest = { rev: msg.rev, ct: msg.ct, exp: msg.ctExp };
        return this.#swapFrame();
      case "bye":
        return this.#end(msg.reason);
    }
  }

  /** Resolves or rejects every page call a write answers. */
  #settle(w: PendingWrite, msg: AckMessage): void {
    if (msg.error !== undefined) {
      const failure: AppError = { code: msg.error };
      if (msg.path !== undefined) failure.path = msg.path;
      if (msg.current !== undefined && msg.path !== undefined) {
        this.cache.putCurrent(msg.path, msg.current);
        failure.current = bridgeCurrent(msg.current);
      }
      for (const x of w.waiters) x.reject(failure);
      return;
    }
    // A replayed write was applied before; re-applying its ops would put them over newer state.
    if (msg.replayed !== true) this.cache.confirm(w.ops, msg.results);
    for (const x of w.waiters) x.resolve(msg.results);
  }

  #onDocs(msg: Extract<ServerMessage, { t: "docs" }>): void {
    if (msg.error === undefined && msg.more === true) {
      const held = this.#partial.get(msg.rid) ?? [];
      for (const d of msg.docs) held.push(d);
      this.#partial.set(msg.rid, held);
      return;
    }
    const entry = this.#loading.get(msg.collection);
    const earlier = this.#partial.get(msg.rid) ?? [];
    this.#partial.delete(msg.rid);
    if (msg.error !== undefined) {
      if (entry === undefined || entry.rid !== msg.rid) return;
      // A limit, not a refusal: the DO counted the request, and the pacer sends it again when the window allows.
      if (msg.error === "rate_limited") {
        entry.rid = null;
        return;
      }
      this.#loading.delete(msg.collection);
      for (const w of entry.waiters) w.reject(appError(msg.error));
      for (const [sid, sub] of this.#subs) {
        if (targetCollection(sub.target) !== msg.collection) continue;
        this.#subs.delete(sid);
        this.#notify("db.snapshot", { sid, error: msg.error });
      }
      return;
    }
    this.cache.loadCollection(msg.collection, earlier.length > 0 ? [...earlier, ...msg.docs] : msg.docs, msg.seq);
    if (entry !== undefined) {
      this.#loading.delete(msg.collection);
      for (const w of entry.waiters) w.resolve();
    }
    this.#changed();
  }

  #onWelcome(msg: WelcomeMessage): void {
    const first = !this.#everWelcomed;
    this.#me = { level: msg.level, person: msg.person };
    if (msg.reset === true || !this.#sentSince) this.cache.replaceAll(msg.docs, msg.seq, msg.omitted ?? []);
    else this.cache.applyChanges(msg.docs, msg.seq);
    this.#latest = { rev: msg.rev, ct: msg.ct, exp: msg.ctExp };
    this.#live = true;
    this.#everWelcomed = true;
    this.#conn.healthy();
    this.#say(null);
    // The deck pushes the card's entry here (9.13 item 3, step 5), before its frame mounts; it may also stop it.
    if (first) this.#deps.welcome?.();
    if (this.#terminal !== null) return;

    if (this.#frame === null || msg.rev !== this.#frameContent?.rev) {
      // First open, or a publish happened while offline.
      this.#swapFrame();
    } else {
      this.#checkCt();
    }

    // Collections asked for on the old socket, and omitted ones that subscriptions still need.
    for (const sub of this.#subs.values()) {
      const c = targetCollection(sub.target);
      if (!this.cache.isLoaded(c) && !this.#loading.has(c)) this.#loading.set(c, { rid: null, waiters: [] });
    }
    this.#flushSubs();

    for (const w of this.cache.outbox) w.sent = false;
    this.#flushOutbox();

    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const w of waiters) w.resolve();
    this.#changed();
  }

  #onDown(failures: number): void {
    if (this.#tokenExpired()) return this.#end("expired");
    // Chat: the Worker's 401 for a dead session looks like any drop, so offering the same one again could fail for
    // good (9.7 step 9). Not at the first failures: a short outage should not cost a `viewer_open` per attempt.
    if (!this.#live && failures >= SESSION_DROP_AFTER) this.#deps.chat?.refused();
    this.#live = false;
    for (const w of this.cache.outbox) w.sent = false;
    for (const entry of this.#loading.values()) entry.rid = null;
    this.#partial.clear();
    // The DO counts per socket; the next one starts afresh.
    this.#writePace.reset();
    this.#subPace.reset();
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    clearTimeout(this.#subTimer);
    this.#subTimer = undefined;
    const failing = !this.#everWelcomed && failures >= FAILING_AFTER;
    // A link that the Worker refuses ends with `bye` (decision 119), so these are the network or the server. A tab
    // that never connected, or a hidden tab left open for days, must not retry around the clock: stop retrying, try
    // again when the person comes back to the tab or the browser comes online. A visible tab first rides out a short
    // outage; one whose link once worked keeps retrying (capped backoff).
    const hidden = failures >= FAILING_AFTER && !this.#deps.visible();
    if (hidden || (!this.#everWelcomed && failures >= PARK_AFTER)) this.#conn.park();
    this.#say(failing ? "failing" : "offline");
    if (failing) this.#answer(null);
    this.#changed();
  }

  /** For good: `bye`, or close code 4000. The frame goes, nothing reconnects (5.4). */
  #end(reason: Terminal, report = true): void {
    if (this.#terminal !== null) return;
    this.#terminal = reason;
    this.#live = false;
    this.#conn.stop();
    clearTimeout(this.#ctTimer);
    clearTimeout(this.#flushTimer);
    clearTimeout(this.#subTimer);
    clearTimeout(this.#pageTimer);
    clearTimeout(this.#shownTimer ?? undefined);
    this.#dropFrame();
    this.#deps.nav?.detach();
    this.#answer(null);
    const error = appError(TERMINAL_CODE[reason]);
    for (const w of this.cache.outbox.splice(0)) for (const x of w.waiters) x.reject(error);
    for (const entry of this.#loading.values()) for (const w of entry.waiters) w.reject(error);
    this.#loading.clear();
    for (const w of this.#readyWaiters.splice(0)) w.reject(error);
    if (!report) return;
    const screen = endScreen(reason, this.#deps.token, this.#tokenExpired());
    const member = screen === "member" ? openPath(this.#deps.id) : undefined;
    this.#deps.status(endText(screen, this.#deps.token), reason, screen === "session", member);
  }

  #say(key: Exclude<StatusKey, Terminal> | null): void {
    this.#deps.status(key === null ? null : TEXT[key], key);
  }

  // -------------------------------------------------------------------------------------------------------
  // Frame and content token

  /**
   * Mounts a frame with the latest rev and token, for the current history entry: its file and fragment (9.12). The
   * page holds no writes, so the old frame just goes, at once or once the new one has restored its position.
   */
  #swapFrame(): void {
    if (this.#terminal !== null || this.#latest === null) return;
    if (this.#deps.chat !== undefined) return this.#loadPage(this.#latest);
    this.#closePort();
    const { id, contentBase } = this.#deps;
    const f = this.#deps.nav?.frame() ?? null;
    const c = (this.#frameContent = this.#latest);
    const src = `${contentBase}/${id}/${c.ct}/${c.rev}/${f?.p ?? "index.html"}${f?.h ?? ""}`;
    const name = this.#frameName();
    this.#replaceFrame((opts) => this.#deps.mountFrame(src, name, opts), f?.at ?? null);
    this.#armCt(c);
  }

  /**
   * Puts the next frame in place of the one on screen. With a navigator, a frame that replaces one on screen, or a
   * first frame with a position to restore, waits for `nav.ready` (at most NAV_REVEAL_MAX_MS) on top of the old one,
   * which stays visible and inert. A frame that never showed goes at once when another one comes. Without a
   * navigator (or `at`) the old frame goes at once, as before.
   */
  #replaceFrame(mount: (opts?: MountOptions) => FrameHandle, at: NavStart | null): void {
    if (this.#shownTimer === undefined && this.#deps.shown !== undefined) {
      this.#shownTimer = setTimeout(() => this.#showFirst(), NAV_REVEAL_MAX_MS);
    }
    const wait = at !== null && (this.#frame !== null || this.#leaving !== null || at.pos !== undefined);
    if (!wait) {
      this.#dropLeaving();
      this.#frame?.remove();
      this.#frame = mount();
      return;
    }
    if (this.#leaving === null) this.#leaving = this.#frame;
    else this.#frame?.remove();
    this.#frame = mount({ wait: true });
    clearTimeout(this.#revealTimer);
    this.#revealTimer = setTimeout(() => this.#reveal(), NAV_REVEAL_MAX_MS);
  }

  /** `nav.ready` from the current frame, or NAV_REVEAL_MAX_MS passed (an old rt never sends it): the new frame shows. */
  #reveal(): void {
    clearTimeout(this.#revealTimer);
    this.#revealTimer = undefined;
    // Shown first, so the host can see whether the old frame had the focus.
    this.#frame?.reveal();
    this.#dropLeaving();
  }

  /** `deps.shown`, once. */
  #showFirst(): void {
    if (this.#shownTimer === null) return;
    clearTimeout(this.#shownTimer);
    this.#shownTimer = null;
    this.#deps.shown?.();
    this.#ask();
  }

  #dropLeaving(): void {
    clearTimeout(this.#revealTimer);
    this.#revealTimer = undefined;
    this.#leaving?.remove();
    this.#leaving = null;
  }

  /** The frame's token gets refreshed a minute before it expires, should the tab stay visible that long (4.3). */
  #armCt(c: Content): void {
    clearTimeout(this.#ctTimer);
    const wait = Math.max(0, c.exp - this.#now() - CT_EXPIRY_MARGIN_MS);
    this.#ctTimer = setTimeout(() => this.#checkCt(), wait);
  }

  /** The frame and its port go; nothing else changes. */
  #dropFrame(): void {
    this.#pageGen++;
    this.#pageLoad = null;
    this.#pageFile = null;
    this.#closePort();
    this.#dropLeaving();
    this.#frame?.remove();
    this.#frame = null;
    this.#frameContent = null;
    this.#frameBase = null;
  }

  /**
   * Chat (9.7 steps 5-6): the page's HTML from u.kartka, then a srcdoc frame with the chat CSP and `<base>` before
   * rt. The old frame stays until the new HTML is in. A failure is tried once more after PAGE_RETRY_MS; then the
   * frame goes and the card says so, until a later `welcome` or `reload` loads it again.
   */
  #loadPage(c: Content): void {
    // The current history entry's file (9.12); the root's index.html without a navigator.
    const file = this.#deps.nav?.frame().p ?? null;
    // A reconnect's `welcome` for the rev already on its way (with a newer token) does not start it again.
    if (this.#pageLoad !== null && this.#pageLoad.rev === c.rev && this.#pageFile === file) return;
    clearTimeout(this.#pageTimer);
    this.#pageLoad = c;
    this.#pageFile = file;
    const gen = ++this.#pageGen;
    const base = `${this.#deps.contentBase}/${this.#deps.id}/${c.ct}/${c.rev}/`;
    const attempt = async (last: boolean): Promise<void> => {
      const html = await this.#fetchPage(`${base}${file ?? "index.html"}`);
      if (gen !== this.#pageGen || this.#terminal !== null) return;
      if (html !== null) {
        this.#pageLoad = null;
        this.#pageFile = null;
        return this.#mountPage(c, base, file, html);
      }
      if (!last) {
        this.#pageTimer = setTimeout(() => void attempt(true), PAGE_RETRY_MS);
        return;
      }
      this.#dropFrame();
      this.#say("unloadable");
    };
    void attempt(false);
  }

  /** A simple CORS GET (no preflight): no credentials, no referrer, no custom headers; u.kartka sends ACAO * (8). */
  async #fetchPage(url: string): Promise<string | null> {
    try {
      const res = await this.#deps.fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
      return res.status === 200 ? await res.text() : null;
    } catch {
      return null;
    }
  }

  /**
   * The port's base stays the card's root; another file's `<base href>` is its own address, so its relative URLs
   * resolve from its own folder and rt knows which file it is (9.12 "The chat viewer").
   */
  #mountPage(c: Content, base: string, file: string | null, html: string): void {
    this.#closePort();
    this.#frameContent = c;
    this.#frameBase = base;
    const doc = chatSrcdoc(html, `${base}${file ?? ""}`, { content: this.#deps.contentBase, shell: ORIGIN.shell });
    this.#replaceFrame((opts) => this.#deps.mountFrame(doc, "", opts), this.#deps.nav?.start() ?? null);
    this.#armCt(c);
  }

  /** 4.3: a visible tab whose frame token has under an hour left gets a fresh token and a reloaded frame. */
  #checkCt(): void {
    if (this.#terminal !== null || this.#frameContent === null || !this.#deps.visible()) return;
    const now = this.#now();
    if (this.#frameContent.exp - now >= CT_REFRESH_MS) return;
    if (this.#latest !== null && this.#latest.ct !== this.#frameContent.ct && this.#latest.exp - now >= CT_REFRESH_MS) {
      // A reconnect or the answer to `ct_req` already brought a fresh token.
      return this.#swapFrame();
    }
    if (!this.#ctRequested && this.#live && this.#conn.send({ t: "ct_req" })) this.#ctRequested = true;
  }

  // -------------------------------------------------------------------------------------------------------
  // Bridge

  /**
   * The old port keeps taking writes and local changes, and answers nothing. What the old document posted before it
   * went is already queued on it, and when a page navigates itself that arrives after the new document's hello
   * (which comes over window.postMessage, not ordered with the port). Not closed: closing would drop that queue, and
   * the port goes away by itself with the old document.
   */
  #closePort(): void {
    const old = this.#port;
    this.#port = null;
    this.#portGen++;
    this.#subs.clear();
    if (old !== null) old.onmessage = (e: MessageEvent) => this.#onDrainMessage(e.data);
  }

  #onDrainMessage(data: unknown): void {
    if (this.#terminal !== null) return;
    const parsed = parseCall(data);
    if (!parsed.ok) return;
    const call = parsed.call;
    if (call.method === "db.write") this.#write(call.params.ops).catch(() => {});
    else if (call.method === "local.update") {
      try {
        this.#updateLocal(call.params.changes);
      } catch {
        // Nobody is left to tell.
      }
    }
  }

  #post(gen: number, message: BridgeResponse | BridgeNotification): void {
    if (gen !== this.#portGen || this.#port === null) return;
    this.#port.postMessage(message);
  }

  #notify<N extends BridgeNotificationName>(method: N, params: BridgeNotifications[N]): void {
    this.#post(this.#portGen, { jsonrpc: "2.0", method, params } as BridgeNotification);
  }

  #onPortMessage(gen: number, data: unknown): void {
    if (gen !== this.#portGen) return;
    const parsed = parseCall(data);
    if (!parsed.ok) {
      this.#post(gen, parsed.failure);
      return;
    }
    const { id } = parsed.call;
    this.#dispatch(parsed.call).then(
      (result) => this.#post(gen, { jsonrpc: "2.0", id, result } as BridgeResponse),
      (e: unknown) => this.#post(gen, this.#failureFor(id, e)),
    );
  }

  #failureFor(id: RpcId, e: unknown): BridgeResponse {
    if (!isAppError(e)) return rpcFailure(id, RPC_ERROR.internalError, "Internal error");
    const failure = rpcFailure(id, RPC_ERROR.app, e.code, e.code);
    if (failure.error.data !== undefined) {
      if (e.path !== undefined) failure.error.data.path = e.path;
      if (e.current !== undefined) failure.error.data.current = e.current;
    }
    return failure;
  }

  /** One handler per method; params are already schema-checked by parseCall. */
  async #dispatch(call: BridgeCall): Promise<unknown> {
    switch (call.method) {
      case "me":
        await this.#ready();
        return this.#me;
      case "db.get": {
        const { path } = call.params;
        await this.#ensureLoaded(parentOf(path));
        const doc = this.cache.view(path);
        return { doc: doc === null ? null : toBridgeDoc(doc), metadata: this.#docMetadata(path) };
      }
      case "db.query": {
        await this.#ensureLoaded(call.params.collection);
        const view = this.#queryView(call.params);
        return { docs: view.docs.map(toBridgeDoc), metadata: view.metadata };
      }
      case "db.write":
        return this.#write(call.params.ops);
      case "db.subscribe": {
        const { sid, target } = call.params;
        if (this.#subs.has(sid)) throw appError("invalid");
        this.#subs.set(sid, { target, key: null });
        const c = targetCollection(target);
        if (this.cache.ready && !this.cache.isLoaded(c)) this.#requestCollection(c);
        this.#refreshSubs();
        return null;
      }
      case "db.unsubscribe":
        this.#subs.delete(call.params.sid);
        return null;
      case "files.upload":
        return this.#upload(call.params.blob, call.params.name, call.params.type);
      case "local.load":
        return { map: this.#loadLocal() };
      case "local.update":
        this.#updateLocal(call.params.changes);
        return null;
      case "link.open":
        // Only http(s) passed the schema; noopener/noreferrer are the caller's job (shell.ts). Only the card on screen
        // in a visible tab: a kept or opening card's page must not spend the person's tap on another card (9.13 item 8).
        if (this.#deps.visible()) this.#deps.openWindow(call.params.url);
        return null;
      case "ui.resize":
        // By link the frame fills the viewport and scrolls itself; only the chat card sizes itself to it (9.7).
        this.#deps.chat?.resize(call.params.height);
        return null;
      // Navigation inside the card (9.12). Without a navigator nothing changes and a push makes no entry.
      case "nav.push":
        return this.#deps.nav === undefined ? { pushed: false, i: 0 } : this.#deps.nav.call("nav.push", call.params);
      case "nav.replace":
        return this.#deps.nav?.call("nav.replace", call.params) ?? null;
      case "nav.step":
        return this.#deps.nav?.call("nav.step", call.params) ?? null;
      case "ui.pos":
        return this.#deps.nav?.call("ui.pos", call.params) ?? null;
      case "nav.ready":
        // Only the current port gets here: the frame that waits has restored its position.
        if (this.#leaving !== null || this.#revealTimer !== undefined) this.#reveal();
        this.#showFirst();
        return null;
      case "nav.go":
        // Only the current port gets here (a draining port drops it). The answer never depends on the target.
        this.#deps.go?.(call.params);
        return null;
      case "nav.busy":
        this.#answer(call.params.busy, call.params.n);
        return null;
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // Data

  #ready(): Promise<void> {
    if (this.#terminal !== null) return Promise.reject(appError(TERMINAL_CODE[this.#terminal]));
    if (this.cache.ready && this.#me !== null) return Promise.resolve();
    return new Promise((resolve, reject) => this.#readyWaiters.push({ resolve, reject }));
  }

  /** Waits for the first `welcome`, then for the collection's `docs` if `welcome` left it out. */
  async #ensureLoaded(collection: CollectionPath): Promise<void> {
    await this.#ready();
    if (this.cache.isLoaded(collection)) return;
    await new Promise<void>((resolve, reject) => {
      const entry = this.#loading.get(collection) ?? { rid: null, waiters: [] };
      entry.waiters.push({ resolve, reject });
      this.#loading.set(collection, entry);
      this.#requestCollection(collection);
    });
  }

  /** Asks for a collection once per socket; `flushSubs` sends it. */
  #requestCollection(collection: CollectionPath): void {
    if (!this.#loading.has(collection)) this.#loading.set(collection, { rid: null, waiters: [] });
    this.#flushSubs();
  }

  /** Sends `sub` for every collection still waiting for one, as the pacer allows. */
  #flushSubs(): void {
    if (!this.#live) return;
    clearTimeout(this.#subTimer);
    this.#subTimer = undefined;
    const now = this.#clock();
    for (const [collection, entry] of this.#loading) {
      if (entry.rid !== null) continue;
      const wait = this.#subPace.wait(now);
      // Infinity: every sub in the window is still unanswered; its answer calls this again.
      if (wait > 0) {
        if (wait !== Infinity) this.#subTimer = setTimeout(() => this.#flushSubs(), wait);
        return;
      }
      const rid = this.#nextRid++;
      if (!this.#conn.send({ t: "sub", rid, collection })) return;
      entry.rid = rid;
      this.#subPace.sent(rid);
    }
  }

  async #write(ops: WriteOp[]): Promise<{ results: WriteResult[] }> {
    await this.#ready();
    if (this.#me?.level === "view") throw appError("forbidden");
    const results = await new Promise<WriteResult[]>((resolve, reject) => {
      this.#enqueue(ops, { resolve, reject });
      this.#flushOutbox();
      this.#changed();
    });
    return { results };
  }

  /**
   * Puts a page write in the outbox (5.4). A one-op set or update without `ifVersion` waits WRITE_COALESCE_MS, and a
   * later write to its document joins it (proto query.ts `coalesce`) if it comes meanwhile and nothing else was
   * queued in between: a typing person costs one row per window, not per key. Joining only the outbox's last write
   * keeps the DO applying writes in the order the page made them (t1, t2, t1 stays three writes). Any other write is
   * never joined and goes at once: it ends every wait before it, so the outbox still leaves strictly in order. A
   * hidden tab holds nothing: pages save on visibilitychange or pagehide, and a hidden tab may be frozen or closed
   * before a timer fires.
   */
  #enqueue(ops: WriteOp[], waiter: WriteWaiter): void {
    const now = this.#clock();
    const op = ops.length === 1 ? ops[0] : undefined;
    const holds = op !== undefined && op.ifVersion === undefined && op.op !== "delete" && this.#deps.visible();
    if (op !== undefined && holds) {
      // A held write has one op; coalesce refuses another document's.
      const last = this.cache.outbox.at(-1);
      if (last !== undefined && last.holdUntil !== null && now < last.holdUntil) {
        const joined = coalesce(last.ops[0]!, op);
        if (joined !== null) {
          last.ops = [joined];
          last.stamp = ++this.#stamps;
          last.waiters.push(waiter);
          return;
        }
      }
    } else {
      for (const w of this.cache.outbox) w.holdUntil = null;
    }
    this.cache.outbox.push({
      rid: this.#nextRid++,
      ops,
      holdUntil: holds ? now + WRITE_COALESCE_MS : null,
      sent: false,
      stamp: ++this.#stamps,
      waiters: [waiter],
    });
  }

  /**
   * Sends unsent writes in outbox (= rid) order once their wait is over, as the pacer allows. The wid is
   * `<tab id>.<rid>`, the same on every resend, and rids grow in first-send order, as the DO's replay check needs
   * (proto ws.ts).
   *
   * A write that touches a document an earlier unacknowledged conditional write touches waits for that ack, and so
   * does everything after it. Otherwise, if the conditional write was refused and its ack lost, the later write's
   * mark on the document would make the resend look applied (`replayed`) instead of being refused again.
   */
  #flushOutbox(): void {
    if (!this.#live) return;
    clearTimeout(this.#flushTimer);
    this.#flushTimer = undefined;
    const now = this.#clock();
    const guarded = new Set<DocPath>();
    for (const w of this.cache.outbox) {
      const held = w.ops.some((op) => guarded.has(op.path));
      for (const op of w.ops) if (op.ifVersion !== undefined) guarded.add(op.path);
      if (w.sent) continue;
      if (held) return;
      let wait = w.holdUntil === null ? 0 : w.holdUntil - now;
      if (wait <= 0) wait = this.#writePace.wait(now, w.ops.length);
      // Infinity: every write in the window is still unacknowledged; the next ack calls this again.
      if (wait > 0) {
        if (wait !== Infinity) this.#flushTimer = setTimeout(() => this.#flushOutbox(), wait);
        return;
      }
      // From here on nothing joins it: its wid may reach the DO.
      w.holdUntil = null;
      if (!this.#conn.send({ t: "write", rid: w.rid, ops: w.ops, wid: `${this.#cid}.${w.rid}` })) return;
      w.sent = true;
      this.#writePace.sent(w.rid, w.ops.length);
    }
  }

  #docMetadata(path: DocPath): SnapshotMetadata {
    return {
      fromCache: !this.#live || !this.cache.isLoaded(parentOf(path)),
      hasPendingWrites: this.cache.hasPending((p) => p === path),
    };
  }

  #queryView(query: Query): View {
    const c = query.collection;
    return {
      docs: runQuery(this.cache.children(c), query),
      metadata: {
        fromCache: !this.#live || !this.cache.isLoaded(c),
        hasPendingWrites: this.cache.hasPending((p) => parentOf(p) === c),
      },
    };
  }

  #viewFor(target: SubscribeTarget): View | null {
    if (!this.cache.ready) return null;
    // While online, an unloaded collection waits for its `docs`; offline, the cache is all there is.
    if (this.#live && !this.cache.isLoaded(targetCollection(target))) return null;
    if (target.kind === "query") return this.#queryView(target.query);
    const doc = this.cache.view(target.path);
    return { docs: doc === null ? [] : [doc], metadata: this.#docMetadata(target.path) };
  }

  /**
   * Server-side snapshot semantics: every subscription gets a snapshot whenever its result or metadata changes. Only
   * the result crosses the bridge, and the comparison uses each document's key, not its body.
   */
  #refreshSubs(): void {
    for (const [sid, sub] of this.#subs) {
      const view = this.#viewFor(sub.target);
      if (view === null) continue;
      const m = view.metadata;
      const key = `${Number(m.fromCache)}${Number(m.hasPendingWrites)} ${view.docs.map((d) => `${d.path}@${d.key}`).join(" ")}`;
      if (key === sub.key) continue;
      sub.key = key;
      this.#notify("db.snapshot", { sid, docs: view.docs.map(toBridgeDoc), metadata: m });
    }
  }

  #pushState(): void {
    const state: StateParams = { online: this.#live, pending: this.cache.outbox.length };
    const key = JSON.stringify(state);
    if (key === this.#lastState) return;
    this.#lastState = key;
    this.#notify("state", state);
  }

  #changed(): void {
    this.#refreshSubs();
    this.#pushState();
  }

  // -------------------------------------------------------------------------------------------------------
  // Files, local map

  async #upload(blob: Blob, name: string, type: string): Promise<{ id: string }> {
    await this.#ready();
    if (this.#me?.level === "view") throw appError("forbidden");
    if (blob.size > FILE_MAX_BYTES) throw appError("too_large");
    if (blob.size === 0) throw appError("invalid");
    const token = await this.#uploadToken();
    let res: Response;
    try {
      res = await this.#deps.fetch(this.#deps.uploadUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          [FILE_NAME_HEADER]: encodeFileName(name),
          "Content-Type": type === "" ? "application/octet-stream" : type,
        },
        body: blob,
        credentials: "omit",
        referrerPolicy: "no-referrer",
      });
    } catch {
      throw appError("offline");
    }
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (!res.ok) {
      if (res.status === 401) this.#deps.chat?.refused();
      throw appError(uploadErrorCode(res.status, body));
    }
    const id = isPlainObject(body) ? body["id"] : undefined;
    if (!isFileId(id)) throw appError("invalid");
    // Only the id: rt builds the URL from its own address (the Worker's `url` is for other HTTP clients).
    return { id };
  }

  /** The link token, or in chat a session with at least a minute left (9.7 step 7). */
  async #uploadToken(): Promise<string> {
    const chat = this.#deps.chat;
    if (chat === undefined) return this.#deps.token;
    try {
      return await chat.session();
    } catch {
      throw appError("offline");
    }
  }

  /**
   * The stored local map as rt's window.name mirror (`kartka-local:<id>:<json>`), so a page that reads localStorage
   * while it parses sees stored values on a fresh frame, before `local.load` can answer. It is the page's own data.
   */
  #frameName(): string {
    return `${LOCAL_NAME_PREFIX}${this.#deps.id}:${JSON.stringify(this.#loadLocal())}`;
  }

  /** The pre-kartka name on purpose: people's browsers already hold their local maps under it. */
  #localKey(): string {
    return `art:local:${this.#deps.id}`;
  }

  #loadLocal(): LocalMap {
    try {
      const text = this.#deps.storage?.getItem(this.#localKey()) ?? null;
      if (text === null) return {};
      const map: unknown = JSON.parse(text);
      return isPlainObject(map) ? (map as LocalMap) : {};
    } catch {
      return {};
    }
  }

  /** Read, change, write: keys the changes do not name stay as another tab of this artifact left them. */
  #updateLocal(changes: LocalChange[]): void {
    if (this.#deps.storage === null) return;
    const map = applyLocalChanges(this.#loadLocal(), changes);
    if (jsonByteLength(map, LOCAL_MAX_BYTES) > LOCAL_MAX_BYTES) throw appError("too_large");
    try {
      this.#deps.storage.setItem(this.#localKey(), JSON.stringify(map));
    } catch {
      // Quota exceeded or storage disabled.
      throw appError("too_large");
    }
  }
}
