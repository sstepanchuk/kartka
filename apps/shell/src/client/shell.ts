// The card client (ARCHITECTURE 4.3, 5.4, 9.1, 9.2, 9.5, 10.2): the socket protocol and the bridge server, over the
// card's parts: the document cache with optimistic writes (cache.ts), the outbox that sends them (outbox.ts), the
// reads and subscriptions (subs.ts) and the sandboxed frames (frames.ts). Every side effect (socket, frame, fetch,
// storage, window.open, visibility) is injected (client/hooks.ts ShellDeps), so shell.ts only wires the browser in
// and tests drive it with fakes. The card's state goes to its host as one CardState (client/card-state.ts) per
// change: the host words it.
//
// The credential lives in `access` (client/access.ts) and goes only to the socket subprotocol and the upload's
// Authorization header. The frame sees the content token (in its own address) and nothing else.
//
// The chat viewer (9.7) runs this same class with chat access. It differs only where 9.7 steps 5-9 say: a view
// session per connect and upload instead of a fixed token, a srcdoc frame from fetched HTML, the content base in the
// port message, the page height to the card, and `ui.scroll`. The session never reaches the frame either.
//
// The navigator (9.12) builds each frame for the current history entry (file, fragment, state, position), the port
// message declares `nav` and `nav.go`, and a new frame waits on top of the old one until it has restored the
// position. A tap on a `kartka:` link reaches the deck (the link shell) or the viewer through `go` (9.13); `welcome`
// and `shown` tell the deck when a card that it opens can take the screen.

import {
  BRIDGE_VERSION,
  RPC_ERROR,
  type BridgeNotification,
  type BridgeNotificationName,
  type BridgeNotifications,
  type BridgeResponse,
  type BridgePortMessage,
  type Me,
  type RpcId,
} from "@kartka/proto/bridge";
import { NAV_REVEAL_MAX_MS, NAV_VERSION, type NavRect } from "@kartka/proto/nav";
import { ERROR_CODES, type WriteOp, type WriteResult } from "@kartka/proto/data";
import { isPlainObject } from "@kartka/proto/json";
import { parentOf } from "@kartka/proto/paths";
import type { ServerMessage, WelcomeMessage } from "@kartka/proto/ws";
import type { StorageArea, StorageItems } from "@kartka/proto/storage";
import { FAILING_AFTER, START, step, type CardEvent, type CardState } from "./card-state.ts";
import { END_CODE, type CardEnd } from "./faults.ts";
import type { ShellDeps } from "./hooks.ts";
import { isBridgeHello, leastLevel, parseCall, type BridgeCall } from "./checks.ts";
import { failure, success } from "./jsonrpc.ts";
import { appError, DocCache, toBridgeDoc, type AppError } from "./cache.ts";
import { Connection, type Wire } from "./conn.ts";
import { cardFrames, type Frames } from "./frames.ts";
import { cardOutbox, type Outbox } from "./outbox.ts";
import { cardSubs, type Subs } from "./subs.ts";
import { applyChanges, diffItems, frameName, readArea, storageKey, updateArea } from "./storage.ts";
import { upload } from "./upload.ts";

/** Consecutive failures (about 90 s of backoff) after which a visible tab that never connected stops retrying. */
export const PARK_AFTER = 8;
/**
 * Chat: from this many failures in a row (Connection's count, which the drop of a live socket starts at 1), a
 * connect that closes before `welcome` also drops the held view session (9.7 step 9).
 */
export const SESSION_DROP_AFTER = 3;

/** A `nav.probe` that waits for its answer (`probe`). */
type Probe = NavRect & { n: number; done: (busy: boolean | null) => void; timer?: unknown };

type Waiter = { resolve: () => void; reject: (e: AppError) => void };

function isAppError(e: unknown): e is AppError {
  return isPlainObject(e) && typeof e["code"] === "string" && (ERROR_CODES as readonly string[]).includes(e["code"]);
}

export class Shell {
  readonly cache = new DocCache();
  readonly #conn: Connection;
  readonly #outbox: Outbox;
  readonly #subs: Subs;
  readonly #frames: Frames;

  #me: Me | null = null;
  /** `welcome` arrived on the current socket. */
  #live = false;
  #sentSince = false;
  /** `ct_req` went on the current socket and has no answer yet. */
  #ctRequested = false;
  /** The card's state (card-state.ts): what the host was last told, and the one record of the card's end. */
  #state: CardState = START;

  /** Chat: whether the page may scroll (Q67); null until the viewer says, and by link always. */
  #scroll: boolean | null = null;

  #port: MessagePort | null = null;
  #portGen = 0;
  /**
   * The mounted frame's Web Storage as the shell knows it (B24): what named the frame, its own changes since, and what
   * went to it in `storage.changed`. Each sync sends the frame what the host holds that differs.
   */
  #seen: Record<StorageArea, StorageItems> = { local: {}, session: {} };
  /**
   * Whether the frame holds each area as the host held it: one the host then does not hold is lost (evicted, or
   * cleared by the person or the browser), not new, and the frame keeps it.
   */
  #stored: Record<StorageArea, boolean> = { local: false, session: false };
  #unwatch: (() => void) | null = null;
  /** The back pill's ask (9.13 item 5), until its answer, its timeout or the end; and the last ask's number. */
  #probe: Probe | null = null;
  #probes = 0;

  /** The card's request ids: writes and subs count on one (proto ws.ts). */
  #nextRid = 1;
  #readyWaiters: Waiter[] = [];

  readonly #deps: ShellDeps;
  /** The page's title as rt last sent it (`ui.title`, decision 129); "" before. */
  #title = "";

  constructor(deps: ShellDeps) {
    this.#deps = deps;
    const clock = deps.clock;
    this.#conn = new Connection(
      deps.wsUrl,
      // Chat: a session read before every attempt, so a reconnect never offers an expired one (9.7 step 9).
      deps.access.protocols,
      deps.socket,
      {
        open: () => this.#onOpen(),
        message: (m) => this.#onMessage(m),
        down: (n) => this.#onDown(n),
        closed: () => this.#end("closed"),
      },
      clock,
    );
    const wire: Wire = {
      isLive: () => this.#live,
      sendFrame: (m) => this.#conn.send(m),
      nextRid: () => this.#nextRid++,
    };
    this.#outbox = cardOutbox(this.cache, wire, clock, deps.visible);
    this.#subs = cardSubs(
      this.cache,
      wire,
      clock,
      () => this.#ready(),
      (params) => this.#notify("db.snapshot", params),
    );
    this.#frames = cardFrames(deps, {
      closePort: () => this.#closePort(),
      frameName: () => this.#frameName(),
      requestCt: () => {
        if (!this.#ctRequested && this.#live && this.#conn.send({ t: "ct_req" })) this.#ctRequested = true;
      },
      pageUnloadable: () => this.#set({ kind: "unloadable" }),
      frameShown: () => {
        deps.shown();
        this.#ask();
      },
    });
  }

  start(): void {
    // A token that cannot be one, or an owner token past its exp, ends here with no socket (access.ts refusal): a
    // view session pasted in an address must not open a tab (4.7).
    const refused = this.#deps.access.refusal(this.#deps.clock.now());
    if (refused !== null) return this.#end(refused);
    const key = storageKey(this.#deps.id);
    this.#unwatch = this.#deps.watchStorage((k) => (k === null || k === key) && this.#syncStorage());
    this.#deps.nav.attach({
      state: (params) => this.#notify("nav.state", params),
      remount: () => this.#frames.swapFrame(),
    });
    this.#set({ kind: "connect" });
    this.#conn.start();
  }

  /**
   * "Try again" on "No connection" (ARCHITECTURE 9.15 item 11): "Loading…" again, and a connect now, also from a parked
   * retry. One that fails again says "No connection" again.
   */
  retry(): void {
    if (this.#over) return;
    this.#set({ kind: "connect" });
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
    // Chat only (CHAT_ONLY): the link shell never calls it.
    CHAT: {
      this.#scroll = enabled;
      this.#notify("ui.scroll", { enabled });
    }
  }

  /**
   * Asks the page whether it has something under `r`, the open back pill's rectangle in the frame (9.13 item 5).
   * `done` gets its `nav.busy` answer, or null: NAV_REVEAL_MAX_MS after the ask with none (a page that holds its main
   * thread, a frame with no rt), at the card's end, or when it fails to connect. The ask goes now if the first frame
   * is ready, else once it is (frames.ts `shown`). A new ask replaces the one that waits.
   */
  /** The page's title, as its frame last named it (decision 129): the copy toast's name of the place. */
  get title(): string {
    return this.#title;
  }

  probe(r: NavRect, done: (busy: boolean | null) => void): void {
    this.#deps.clock.clearTimeout(this.#probe?.timer);
    this.#probe = { ...r, n: ++this.#probes, done };
    if (this.#over) this.#answer(null);
    else if (this.#frames.firstShown) this.#ask();
  }

  #ask(): void {
    const p = this.#probe;
    if (p === null || p.timer !== undefined) return;
    this.#notify("nav.probe", { n: p.n, x: p.x, y: p.y, w: p.w, h: p.h });
    p.timer = this.#deps.clock.setTimeout(() => this.#answer(null, p.n), NAV_REVEAL_MAX_MS);
  }

  /** The answer of ask `n` (by default the one that waits). */
  #answer(busy: boolean | null, n = this.#probe?.n): void {
    const p = this.#probe;
    if (p === null || p.n !== n) return;
    this.#deps.clock.clearTimeout(p.timer);
    this.#probe = null;
    p.done(busy);
  }

  /**
   * An owner token (12 h) past its `exp`: the Worker answers 401, which a browser reports as a plain drop. Link only:
   * an expired view session is never an end, the next attempt gets a new one (9.7 step 9).
   */
  #tokenExpired(): boolean {
    return this.#deps.access.refusal(this.#deps.clock.now()) === "expired";
  }

  // -------------------------------------------------------------------------------------------------------
  // Browser events

  /** `message` on window: only the frame's own window may start the bridge (9.1 step 5). */
  onWindowMessage(event: { source: unknown; data: unknown }): void {
    const win = this.#frames.frameWindow;
    if (win === null || event.source !== win || this.#over) return;
    if (!isBridgeHello(event.data)) return;
    // A new hello from the same window is the page reloading itself: the old port and its subscriptions go.
    this.#closePort();
    const channel = new MessageChannel();
    const gen = ++this.#portGen;
    this.#port = channel.port1;
    this.#port.onmessage = (e: MessageEvent) => this.#onPortMessage(gen, e.data);
    const message: BridgePortMessage = { kartka: "port", v: BRIDGE_VERSION };
    // Chat only (CHAT_ONLY): the srcdoc frame has no address of its own, so it learns its content base here (9.7
    // step 7). A link frame's frameBase is null.
    CHAT: {
      const base = this.#frames.frameBase;
      if (base !== null) message.base = base;
    }
    // Navigation (9.12): the entry this document starts at, as it is now (a page that reloads itself starts anew).
    message.nav = { v: NAV_VERSION, at: this.#deps.nav.start(), go: true };
    // The link shell, which has Copy and kartka.share, names the place by the page's title (decision 129).
    if (this.#deps.share !== undefined) message.nav.title = true;
    const top = this.#deps.top();
    if (top > 0) message.nav.top = top;
    win.postMessage(message, "*", [channel.port2]);
    // Chat only (CHAT_ONLY): by link #scroll stays null.
    CHAT: if (this.#scroll !== null) this.#notify("ui.scroll", { enabled: this.#scroll });
    // What changed since the frame was named: another tab's, or the frame's old document's, still on the old port.
    this.#syncStorage();
  }

  onVisibilityChange(): void {
    if (!this.#deps.visible()) return this.#outbox.releaseWrites();
    this.#conn.nudge();
    this.#frames.checkCt();
    if (this.#live) this.#frames.retryPage();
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
    if (this.#over) return;
    switch (msg.t) {
      case "welcome":
        return this.#onWelcome(msg);
      case "ack":
        this.#outbox.ackWrite(msg);
        return this.#subs.refreshSubs();
      case "changes":
        this.cache.applyChanges(msg.docs, msg.seq);
        return this.#subs.refreshSubs();
      case "docs":
        return this.#subs.onDocs(msg);
      case "ct":
        this.#ctRequested = false;
        return this.#frames.setContent({ rev: msg.rev, ct: msg.ct, exp: msg.exp }, "ct");
      case "reload":
        return this.#frames.setContent({ rev: msg.rev, ct: msg.ct, exp: msg.ctExp }, "reload");
      case "bye":
        return this.#end(msg.reason);
    }
  }

  #onWelcome(msg: WelcomeMessage): void {
    const first = this.#me === null;
    this.#me = { level: msg.level, person: msg.person };
    if (msg.reset === true || !this.#sentSince) this.cache.replaceAll(msg.docs, msg.seq, msg.omitted ?? []);
    else this.cache.applyChanges(msg.docs, msg.seq);
    this.#live = true;
    this.#conn.healthy();
    this.#set({ kind: "welcome", level: msg.level });
    // The deck pushes the card's entry here (9.13 item 3, step 5), before its frame mounts; it may also stop it.
    if (first) this.#deps.welcome();
    if (this.#over) return;
    this.#frames.setContent({ rev: msg.rev, ct: msg.ct, exp: msg.ctExp }, "welcome");
    this.#subs.resumeSubs();
    this.#outbox.resendWrites();
    const waiters = this.#readyWaiters;
    this.#readyWaiters = [];
    for (const w of waiters) w.resolve();
    this.#subs.refreshSubs();
  }

  #onDown(failures: number): void {
    if (this.#tokenExpired()) return this.#end("expired");
    // Chat: the Worker's 401 for a dead session looks like any drop, so offering the same one again could fail for
    // good (9.7 step 9). Not at the first failures: a short outage should not cost a `viewer_open` per attempt.
    if (!this.#live && failures >= SESSION_DROP_AFTER) this.#deps.access.refused();
    this.#live = false;
    this.#outbox.pauseWrites();
    this.#subs.pauseSubs();
    const welcomed = this.#me !== null;
    // A link that the Worker refuses ends with `bye` (decision 119), so these are the network or the server. A tab
    // that never connected, or a hidden tab left open for days, must not retry around the clock: stop retrying, try
    // again when the person comes back to the tab or the browser comes online. A visible tab first rides out a short
    // outage; one whose link once worked keeps retrying (capped backoff).
    const hidden = failures >= FAILING_AFTER && !this.#deps.visible();
    if (hidden || (!welcomed && failures >= PARK_AFTER)) this.#conn.park();
    // "No connection" for a card that never had `welcome`, else "Offline" (card-state.ts step).
    this.#set({ kind: "down", failures });
    if (this.#state.kind === "failing") this.#answer(null);
    this.#subs.refreshSubs();
  }

  /** The card has ended (`#end`): nothing more happens. */
  get #over(): boolean {
    return this.#state.kind === "ended";
  }

  /**
   * For good: `bye`, or close code 4000. The frame goes, nothing reconnects (5.4). The state ends first, so that what
   * the teardown calls sees an ended card; the host hears it last.
   */
  #end(reason: CardEnd, report = true): void {
    if (this.#over) return;
    this.#set({ kind: "end", end: reason, expired: this.#tokenExpired() }, false);
    this.#live = false;
    this.#conn.stop();
    this.#frames.endFrames();
    this.#deps.nav.detach();
    this.#unwatch?.();
    this.#answer(null);
    const error = appError(END_CODE[reason]);
    this.#outbox.failWrites(error);
    this.#subs.failSubs(error);
    for (const w of this.#readyWaiters.splice(0)) w.reject(error);
    // A quiet stop tells nobody.
    if (report) this.#deps.onState(this.#state);
  }

  /** The card's next state (card-state.ts step), and the host hears it. */
  #set(e: CardEvent, report = true): void {
    this.#state = step(this.#state, e, this.#deps.access.holder);
    if (report) this.#deps.onState(this.#state);
  }

  // -------------------------------------------------------------------------------------------------------
  // The page's Web Storage

  /** An area as the host holds it; for one the host lost (#stored), what the frame holds; null for none. */
  #area(area: StorageArea): StorageItems | null {
    return readArea(this.#deps, area) ?? (this.#stored[area] ? this.#seen[area] : null);
  }

  /**
   * The next frame's name: the page's Web Storage as the host holds it now, which is what the frame then has. An area
   * the host lost goes to the new frame as the old one held it, and the next write stores it whole.
   */
  #frameName(): string {
    const local = this.#area("local");
    const session = this.#area("session");
    this.#stored = { local: !!local, session: !!session };
    const s = (this.#seen = { local: local ?? {}, session: session ?? {} });
    return frameName(this.#deps.id, s.local, s.session);
  }

  /**
   * Sends the frame on the current port what the host holds that it has not seen. An area the host lost (evicted, or
   * cleared by the person or the browser) is no change: the frame keeps it, and its next write stores it whole.
   */
  #syncStorage(): void {
    if (this.#port === null) return;
    for (const area of ["local", "session"] as const) {
      const now = this.#area(area) ?? {};
      if (Object.keys(now).length) this.#stored[area] = true;
      const changes = diffItems(this.#seen[area], now);
      this.#seen[area] = now;
      if (changes !== null) this.#notify("storage.changed", { area, changes });
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // Bridge

  /**
   * The old port keeps taking writes and storage changes, and answers nothing. What the old document posted before it
   * went is already queued on it, and when a page navigates itself that arrives after the new document's hello
   * (which comes over window.postMessage, not ordered with the port). Not closed: closing would drop that queue, and
   * the port goes away by itself with the old document.
   */
  #closePort(): void {
    const old = this.#port;
    this.#port = null;
    this.#portGen++;
    this.#subs.clearSubs();
    if (old !== null) old.onmessage = (e: MessageEvent) => this.#onDrainMessage(e.data);
  }

  /** The port of the page's old document (9.12): its writes and storage changes still count; nobody is left to answer. */
  #onDrainMessage(data: unknown): void {
    if (this.#over) return;
    const parsed = parseCall(data);
    if (parsed.ok && (parsed.call.method === "db.write" || parsed.call.method === "storage.set"))
      this.#dispatch(parsed.call, true).catch(() => {});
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
      (result) => this.#post(gen, success(id, result) as BridgeResponse),
      (e: unknown) => this.#post(gen, this.#failureFor(id, e)),
    );
  }

  #failureFor(id: RpcId, e: unknown): BridgeResponse {
    if (!isAppError(e)) return failure(id, RPC_ERROR.internalError, "Internal error");
    const f = failure(id, RPC_ERROR.app, e.code, e.code);
    if (f.error.data !== undefined) {
      if (e.path !== undefined) f.error.data.path = e.path;
      if (e.current !== undefined) f.error.data.current = e.current;
    }
    return f;
  }

  /**
   * One handler per method; params are already schema-checked by parseCall. A method whose row asks for a level
   * (checks.ts) waits for the first `welcome` and is refused below it; every other one acts in the same turn (a tap's
   * `nav.go` reaches the deck within its activation, 9.13).
   */
  async #dispatch(call: BridgeCall, drained = false): Promise<unknown> {
    if (leastLevel(call.method) !== undefined) {
      await this.#ready();
      if (this.#me?.level === "view") throw appError("forbidden");
    }
    switch (call.method) {
      case "me":
        await this.#ready();
        return this.#me;
      case "db.get": {
        const { path } = call.params;
        await this.#subs.ensureLoaded(parentOf(path));
        const doc = this.cache.view(path);
        return { doc: doc === null ? null : toBridgeDoc(doc), metadata: this.#subs.docMetadata(path) };
      }
      case "db.query": {
        await this.#subs.ensureLoaded(call.params.collection);
        const view = this.#subs.queryView(call.params);
        return { docs: view.docs.map(toBridgeDoc), metadata: view.metadata };
      }
      case "db.write":
        return this.#write(call.params.ops);
      case "db.subscribe":
        this.#subs.addSub(call.params.sid, call.params.target);
        return null;
      case "db.unsubscribe":
        this.#subs.removeSub(call.params.sid);
        return null;
      case "files.upload":
        return upload(this.#deps, call.params.blob, call.params.name, call.params.type);
      case "storage.set": {
        const { area, changes } = call.params;
        // The frame has its own changes, stored or not; an old document's go to the frame on screen, unless its name
        // brought them.
        if (!drained) this.#seen[area] = applyChanges(this.#seen[area], changes);
        try {
          // A lost area comes back whole: the changes apply to what the frame holds.
          updateArea(this.#deps, area, changes, this.#stored[area] ? this.#seen[area] : {});
          this.#stored[area] = true;
        } catch (e) {
          // Past the cap with another tab's items: after the answer the frame gets back what the host holds.
          this.#deps.clock.setTimeout(() => this.#syncStorage(), 0);
          throw e;
        }
        if (drained) this.#syncStorage();
        return null;
      }
      case "link.open":
        // Only http(s) passed the schema; noopener/noreferrer are the caller's job (shell.ts). Only the card on screen
        // in a visible tab: a kept or opening card's page must not spend the person's tap on another card (9.13 item 8).
        if (this.#deps.visible()) this.#deps.openWindow(call.params.url);
        return null;
      case "ui.resize":
        // By link the frame fills the viewport and scrolls itself; only the chat card sizes itself to it (9.7).
        this.#deps.access.resize(call.params.height);
        return null;
      // Navigation inside the card (9.12).
      case "nav.push":
      case "nav.replace":
      case "nav.step":
      case "ui.pos":
        return this.#deps.nav.call(call.method, call.params);
      case "nav.ready":
        // Only the current port gets here: the frame that waits has restored its position.
        this.#frames.navReady();
        return null;
      case "nav.go":
        // Only the current port gets here (a draining port drops it). The answer never depends on the target.
        this.#deps.go(call.params);
        return null;
      case "nav.busy":
        this.#answer(call.params.busy, call.params.n);
        return null;
      case "ui.title":
        // Only the current port gets here: the frame on screen names its place (decision 129).
        this.#title = call.params.t;
        return null;
      case "ui.share":
        // The host decides (decision 130): only the card on screen, in a person's tap, at a valid place.
        return this.#deps.share === undefined ? "unavailable" : this.#deps.share(call.params?.place ?? null);
      case "ui.canShare":
        return this.#deps.canShare?.() ?? false;
    }
  }

  // -------------------------------------------------------------------------------------------------------
  // Data

  #ready(): Promise<void> {
    if (this.#state.kind === "ended") return Promise.reject(appError(END_CODE[this.#state.end]));
    if (this.cache.ready && this.#me !== null) return Promise.resolve();
    return new Promise((resolve, reject) => this.#readyWaiters.push({ resolve, reject }));
  }

  /** After the dispatch's level gate. */
  async #write(ops: WriteOp[]): Promise<{ results: WriteResult[] }> {
    const results = await new Promise<WriteResult[]>((resolve, reject) => {
      this.#outbox.queueWrite(ops, { resolve, reject });
      this.#subs.refreshSubs();
    });
    return { results };
  }
}
