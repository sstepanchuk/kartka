// FROZEN: packages/proto/src/bridge.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Page <-> shell bridge (ARCHITECTURE 3.4, 9.1 step 5, 9.7 step 6). JSON-RPC 2.0 messages over a
// MessagePort. The port uses structured clone, so `files.upload` can pass a Blob inside its params.
//
// Handshake:
// 1. `rt` in the page posts `BridgeHello` to `window.parent` with targetOrigin "*" (the page cannot know the
//    shell's origin, and the hello carries nothing secret).
// 2. The shell accepts it only if `event.source === iframe.contentWindow`, creates a MessageChannel and
//    posts `BridgePortMessage` back to that window with targetOrigin "*" (the frame's origin is opaque),
//    transferring one port. `rt` accepts it only if `event.source === window.parent`, takes
//    `event.ports[0]`, and ignores any later port message.
// 3. All calls then go over the port. The page sends requests; the shell sends responses and notifications.
//
// Invariant: no param, result or notification carries a link token, owner token or view session. Only the
// content token can appear (in file URLs), and the page already has it in its own address.
//
// The page holds nothing the shell does not: every write and local change crosses at once (postMessage costs
// nothing; only DO writes cost), so a frame the shell replaces or removes never takes data with it.

import type { DocPath, ErrorCode, JsonObject, JsonValue, Query, WriteOp, WriteResult } from "./data.ts";
import type { ArtifactId } from "./ids.ts";
import type { Level } from "./ws.ts";

export const BRIDGE_VERSION = 1;

export type BridgeHello = { kartka: "hello"; v: typeof BRIDGE_VERSION };
/**
 * `base`: only from the chat viewer (9.7), whose frame is a srcdoc document with no address of its own. It is the
 * frame's content base `https://<content host>/<id>/<ct>/<rev>/` (it carries only the content token, which the
 * page's `<base>` already has), so `files.url` never depends on whether the host's CSP honoured `<base>`. The link
 * shell sends no `base`: there the frame's own address is the base.
 *
 * `nav`: the shell or the viewer supports navigation inside a card (9.12). rt takes over history, Escape and same-card
 * links only when it is present. Without it rt leaves every native behaviour as it is, except a click on a `kartka:`
 * link, which it cancels (9.13 item 1). The hello does not change: an old shell accepts only a hello with exactly two
 * keys, and an old rt ignores keys of the port message it does not know.
 */
export type BridgePortMessage = { kartka: "port"; v: typeof BRIDGE_VERSION; base?: string; nav?: NavPortInfo };

// ---------------------------------------------------------------------------------------------------------
// JSON-RPC 2.0 envelopes

export type RpcId = number | string;

// `[P] extends [undefined]` keeps union params from distributing into a union of requests.
export type RpcRequest<M extends string, P> = [P] extends [undefined]
  ? { jsonrpc: "2.0"; id: RpcId; method: M; params?: undefined }
  : { jsonrpc: "2.0"; id: RpcId; method: M; params: P };

export type RpcNotification<M extends string, P> = { jsonrpc: "2.0"; method: M; params: P };

export type RpcSuccess<R> = { jsonrpc: "2.0"; id: RpcId; result: R };

export type RpcFailure = { jsonrpc: "2.0"; id: RpcId | null; error: RpcError };

/**
 * `code` is a JSON-RPC code. Every failure the page should act on uses `RPC_ERROR.app` with an `ErrorCode`
 * in `data.code`; the standard codes mean a bug in `rt` or the shell.
 */
export type RpcError = { code: number; message: string; data?: BridgeErrorData };

export const RPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  app: -32000,
} as const;

/** On `conflict`, `path` names the failed op and `current` is that document now (`null`: it does not exist). */
export type BridgeErrorData = { code: ErrorCode; path?: DocPath; current?: BridgeDoc | null };

// ---------------------------------------------------------------------------------------------------------
// Shared shapes

/** `kartka.me()`. */
export type Me = { level: Level; person: string };

/**
 * A live document as the page sees it. Tombstones never cross the bridge: a deleted document is simply
 * absent. `pending` marks a document that includes this page's unacknowledged writes.
 */
export type BridgeDoc = { path: DocPath; id: string; data: JsonObject; v: number; pending?: true };

/**
 * `fromCache`: not yet confirmed by the server for this target (offline, reconnecting, or the collection is
 * still loading). `hasPendingWrites`: includes writes the server has not acknowledged.
 */
export type SnapshotMetadata = { fromCache: boolean; hasPendingWrites: boolean };

export type SubscribeTarget = { kind: "doc"; path: DocPath } | { kind: "query"; query: Query };

/** The page's per-device key-value map, loaded whole and changed key by key. */
export type LocalMap = Record<string, JsonValue>;

/**
 * One change to the stored local map: `key` set to `value`, or removed when `value` is absent. With `field`, the
 * change is to that field of the object stored under `key` (made `{}` first if it is not an object): rt keeps
 * window.localStorage items as fields of one key. Changes name keys, not whole maps, so two tabs of one artifact
 * on one device never erase each other's keys or items.
 */
export type LocalChange = { key: string; field?: string; value?: JsonValue };

/**
 * `map` with `changes` applied in order, as a new object. Entries are built as own properties (Object.fromEntries),
 * so any string is a key, `__proto__` included, and nothing is shared with `map` but values.
 */
export function applyLocalChanges(map: LocalMap, changes: readonly LocalChange[]): LocalMap {
  const out = new Map(Object.entries(map));
  for (const c of changes) {
    if (c.field === undefined) {
      if (c.value === undefined) out.delete(c.key);
      else out.set(c.key, c.value);
      continue;
    }
    const cur = out.get(c.key);
    const fields = new Map(isObject(cur) ? Object.entries(cur) : []);
    if (c.value === undefined) fields.delete(c.field);
    else fields.set(c.field, c.value);
    out.set(c.key, Object.fromEntries(fields));
  }
  return Object.fromEntries(out);
}

function isObject(v: JsonValue | undefined): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Cap on the JSON size of a `LocalMap`, UTF-8 bytes. */
export const LOCAL_MAX_BYTES = 65_536;

/**
 * A frame's `window.name` mirror of its local map: this prefix, `<artifactId>:`, then the map's JSON. rt keeps it
 * current so a page reads stored values while it parses; the shell seeds it through the iframe's `name`.
 */
export const LOCAL_NAME_PREFIX = "kartka-local:";

// ---------------------------------------------------------------------------------------------------------
// Methods (page -> shell)

/** Page -> shell. The navigation methods (9.12) come from NavMethods below, `nav.go` (9.13) from NavGoMethods. */
export interface BridgeMethods extends NavMethods, NavGoMethods {
  /** Who is looking and at what level. */
  me: { params: undefined; result: Me };

  /** Read one document from the shell's cache, or from the server when its collection is not loaded. */
  "db.get": { params: { path: DocPath }; result: { doc: BridgeDoc | null; metadata: SnapshotMetadata } };

  /** Run a query; results in query order. */
  "db.query": { params: Query; result: { docs: BridgeDoc[]; metadata: SnapshotMetadata } };

  /**
   * Apply ops atomically. The shell applies them to its cache at once (snapshots get `hasPendingWrites`) and
   * resolves when the server acknowledges. A one-op write without `ifVersion` may first wait in the shell up to
   * WRITE_COALESCE_MS for later writes to the same document to join it (proto query.ts `coalesce`); the joined
   * write resolves every caller. While offline the ops wait in the shell's memory.
   */
  "db.write": { params: { ops: WriteOp[] }; result: { results: WriteResult[] } };

  /**
   * Start a subscription. `sid` is chosen by the page (unique among its live subscriptions) so it can
   * register a handler before the first `db.snapshot` arrives. The shell evaluates the target over its cache,
   * pending writes included, and posts only the result.
   */
  "db.subscribe": { params: { sid: number; target: SubscribeTarget }; result: null };

  /** Stop a subscription. Idempotent. */
  "db.unsubscribe": { params: { sid: number }; result: null };

  /**
   * Upload a file (images already compressed by `rt`). `type` is the page's claim; the server decides the
   * served type. `rt` builds the file's URL itself from the frame's address (`files.url`), the one place that rule lives.
   */
  "files.upload": { params: { blob: Blob; name: string; type: string }; result: { id: string } };

  /** The page's whole local map (empty on first visit; in chat mode, only what this card stored since it mounted). */
  "local.load": { params: undefined; result: { map: LocalMap } };

  /**
   * Apply changes, in order, to the stored local map; keys they do not name stay. Fails with `too_large`, storing
   * nothing, when the result would be above `LOCAL_MAX_BYTES`.
   */
  "local.update": { params: { changes: LocalChange[] }; result: null };

  /** Open an external http(s) URL in a new browsing context (noopener, noreferrer). */
  "link.open": { params: { url: string }; result: null };

  /**
   * The page's content height in CSS px, so the chat viewer can size its card (9.7, Q67); the link shell ignores it.
   * rt measures the root at `height: max-content` (not the viewport), rounds up, and sends only changes, at most once
   * per animation frame.
   */
  "ui.resize": { params: { height: number }; result: null };
}

export type BridgeMethod = keyof BridgeMethods;
export type BridgeParams<M extends BridgeMethod> = BridgeMethods[M]["params"];
export type BridgeResult<M extends BridgeMethod> = BridgeMethods[M]["result"];

export type BridgeRequest = { [M in BridgeMethod]: RpcRequest<M, BridgeParams<M>> }[BridgeMethod];
export type BridgeResponse<M extends BridgeMethod = BridgeMethod> = RpcSuccess<BridgeResult<M>> | RpcFailure;

// ---------------------------------------------------------------------------------------------------------
// Notifications (shell -> page)

/**
 * A subscription's current result: for a `query` target the matching documents in query order, after `limit`; for a
 * `doc` target `[]` (absent) or `[doc]`. The `error` form is terminal: the subscription is gone and no further
 * snapshots follow.
 */
export type DbSnapshotParams =
  | { sid: number; docs: BridgeDoc[]; metadata: SnapshotMetadata; error?: never }
  | { sid: number; error: ErrorCode };

/** Connection state. `pending` counts writes not yet acknowledged by the server. */
export type StateParams = { online: boolean; pending: number };

/**
 * Chat viewer only (9.7, Q67): whether the page's own viewport may scroll. `false` inline, where the card shows the
 * top of the page and nothing may scroll inside it; rt then sets `overflow: hidden` on the root element and scrolls
 * to the top. `true` in fullscreen, where rt restores the root's own overflow. The link shell never sends it, and
 * until it comes the page scrolls as usual.
 */
export type ScrollParams = { enabled: boolean };

export interface BridgeNotifications extends NavNotifications, NavPillNotifications {
  "db.snapshot": DbSnapshotParams;
  state: StateParams;
  "ui.scroll": ScrollParams;
}

export type BridgeNotificationName = keyof BridgeNotifications;

export type BridgeNotification = {
  [N in BridgeNotificationName]: RpcNotification<N, BridgeNotifications[N]>;
}[BridgeNotificationName];

// ---------------------------------------------------------------------------------------------------------
// Navigation inside a card (ARCHITECTURE 9.12, DECISIONS 89-102)
//
// One history owner: only the top document (the link shell) or the viewer (chat, a memory stack) makes history
// entries. rt maps the page's standard calls onto it: history.pushState / replaceState / back / forward / go, clicks
// on "#x" links and on links to other .html files of the card, and dialog.showModal(). The frame changes its own
// address only with the native replaceState or a fragment location.replace, which add no entry.
//
// The methods and the notification have their own interfaces here; `BridgeMethods extends NavMethods` and
// `BridgeNotifications extends NavNotifications` (MODULES 16.1).

/**
 * The navigation contract's version. The port message carries it (`BridgePortMessage.nav.v`). Bump it only for a
 * change that an older rt or shell cannot read; a side that sees another number keeps native history.
 */
export const NAV_VERSION = 1;

/** Cap on the page state of one entry (`NavView.s`): UTF-8 bytes of its JSON. */
export const NAV_STATE_MAX_BYTES = 16_384;

/** Cap on a fragment (`NavView.h`), "#" included. */
export const NAV_HASH_MAX = 256;

/**
 * A non-empty fragment as `location.hash` gives it: "#", then 1 to 255 printable ASCII characters other than space,
 * `"`, `<`, `>` and backtick (the URL standard percent-encodes those and every non-ASCII character), and never a
 * text directive (`:~:`). The empty fragment is `""`, never `"#"`.
 */
export const NAV_HASH_RE = /^#(?![\s\S]*:~:)[!#-;=?-_a-~]{1,255}$/;

/** rt's key of a page view (`NavView.e`). rt makes `<8 random>.<n>`; the shell makes `k.<n>` for views it creates. */
export const NAV_KEY_RE = /^[A-Za-z0-9._-]{1,32}$/;

/**
 * Another HTML file of the card (`NavPushParams.p`): an agent asset path (contracts.ts `ASSET_PATH_RE`: segments of
 * `[A-Za-z0-9._-]`, no `.` or `..` segment, not `_` first) that ends in `.html` or `.htm`, at most NAV_FILE_MAX
 * characters: the asset rule with a lookahead for the extension, so a segment such as ".html" passes as it does there.
 * Browser code may not import contracts.ts, so the rule is repeated here; a core test keeps them equal.
 */
export const NAV_FILE_RE = /^(?=.*\.html?$)(?!_)(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/(?!\.\.?(?:\/|$))[A-Za-z0-9._-]+)*$/;
export const NAV_FILE_MAX = 256;

/**
 * The key of a zoomed image (`NavStateParams.z`): its index in its group (document order), ":", then the group (the
 * `data-k-zoom` value, at most 64 characters, "" for the default group). Never a URL: an image URL holds the content
 * token and the rev, which change on the very reload the key must survive.
 */
export const NAV_ZOOM_RE = /^(?:0|[1-9][0-9]{0,3}):[^\n]{0,64}$/;

/** Cap on an anchor id (`NavPos.a`); an element with a longer id is not used as an anchor. */
export const NAV_ANCHOR_MAX = 128;

/** Largest scroll offset and anchor offset in a `NavPos`, CSS px. */
export const NAV_POS_MAX = 10_000_000;

/** Entries of one card's run (by link: in one tab; in chat: in one card). The shell refuses a push past it. */
export const NAV_ENTRIES_MAX = 50;

/** Largest |n| of `nav.step`. The shell then clamps it to the card's own entries. */
export const NAV_STEP_MAX = 50;

/**
 * The push gate (9.12 "The gate"). A push is allowed right after a user activation of the top document, at most
 * `burst` per `burstMs`; or, without one, when the last push was more than `gapMs` ago and fewer than `windowMax`
 * pushes were made in `windowMs` (the fallback for engines that may not pass a tap in the frame up to the parent). A
 * push within `mergeMs` of the last allowed push of the same card changes that entry instead of making a new one.
 */
export const NAV_GATE = { mergeMs: 50, burst: 4, burstMs: 1000, gapMs: 1000, windowMs: 30_000, windowMax: 10 } as const;

/** rt reports the scroll position (`ui.pos`) once scrolling has stopped this long, ms. */
export const NAV_POS_IDLE_MS = 150;

/** rt stops trying to restore a position after this, ms, or at the person's first wheel, touch, pointer or key. */
export const NAV_RESTORE_MAX_MS = 3000;

/** A frame that waits for its restore shows at `nav.ready`, or after this at the latest, ms (an old rt never sends it). */
export const NAV_REVEAL_MAX_MS = 1000;

/** The page-visible part of one entry: what the page saw in `location` and `history.state`. */
export type NavView = {
  /** rt's key of this view. Each push makes a new one; a dialog or zoom entry repeats the key of the view under it. */
  e: string;
  /** The frame's fragment: `""`, or a fragment that matches NAV_HASH_RE. */
  h: string;
  /**
   * The page's `history.state` as a JSON value of at most NAV_STATE_MAX_BYTES; absent for null. A state outside the
   * JSON model or over the cap is not sent: the live frame keeps it, and a new frame gets null.
   */
  s?: JsonValue;
};

/**
 * Where the person was in the page. `y`: `scrollY`, 0 to NAV_POS_MAX. `a`: the id of the first element with an id that
 * shows at the top of the viewport (not fixed, not sticky, not in an open dialog), at most NAV_ANCHOR_MAX characters;
 * `ay`: that element's top relative to the viewport, -NAV_POS_MAX to NAV_POS_MAX. `a` and `ay` come together or not at
 * all.
 */
export type NavPos = { y: number; a?: string; ay?: number };

/**
 * page -> shell: a new entry.
 * - `view`: `history.pushState`, a click on a "#x" link, or (with `p`) a click on a link to another HTML file of the
 *   card. rt has already changed the frame's own address and state; the entry records them. `p` is the file's path
 *   under the card's root ("index.html" included); without `p` the entry keeps the file of the current entry.
 * - `dialog`: `dialog.showModal()` of a page dialog. The entry repeats the current view.
 * - `zoom`: rt's photo viewer (`data-k-zoom`) opened. The entry repeats the current view.
 */
export type NavPushParams =
  | (NavView & { kind: "view"; p?: string })
  | { kind: "dialog" }
  | { kind: "zoom"; z: string };

/**
 * `pushed`: a new entry was made, or the push merged into the entry the previous push made (NAV_GATE.mergeMs). False:
 * the gate or the cap refused it; a `view` push then replaced the current entry's view, and a `dialog` or `zoom` push
 * changed nothing. `i`: the current entry's place in the card's run after the call.
 */
export type NavPushResult = { pushed: boolean; i: number };

/** page -> shell: change the current entry. `view`: `history.replaceState`. `zoom`: the viewer showed another photo. */
export type NavReplaceParams = (NavView & { kind: "view" }) | { kind: "zoom"; z: string };

/** `nav.step`: `history.back()` (-1), `forward()` (1), `go(n)` (n ≠ 0). An integer, 1 ≤ |n| ≤ NAV_STEP_MAX. */
export type NavStepParams = { n: number };

/**
 * shell -> page: the entry that is current now (Back, Forward, a clamped step, the base view at the first entry). rt
 * fires `popstate` (and `hashchange` when the fragment changes) only when `e` differs from the view the page has now,
 * closes the page dialogs it pushed above `i`, shows or hides the zoom, then restores `pos` (not in a live frame
 * when `e` is the view the page has now: an overlay closed, and the scroll stays).
 */
export type NavStateParams = NavView & {
  /** The entry's place in this card's run: 0 is the card's first entry. */
  i: number;
  /** A dialog entry: a page dialog that rt pushed at `i` stays open. */
  d?: true;
  /** A zoom entry: the image (NAV_ZOOM_RE) that rt shows zoomed. */
  z?: string;
  /** Where to scroll after the page has handled the change. Absent: the scroll stays as the page and the fragment put it. */
  pos?: NavPos;
};

/**
 * The entry a new frame starts at, in the port message. Without `e` the shell made this entry itself (a first open):
 * rt keeps the page's own address and state, makes a key, and sends them with `nav.replace`. With `e` the entry came
 * from an earlier frame (a reload, a new version, a token refresh, another file): rt applies its state and fires one
 * `popstate` if the state is not null. Never `d`: before it rebuilds a frame at a page-dialog entry, the shell steps
 * back to the view under it.
 *
 * `hit` (9.13 "Anchors"): only in the first frame of a card that a `kartka:ID#ROW` link opened in place, and only
 * once. It is the row (NAV_ROW_RE); `h` is then "#" + the row. rt waits up to NAV_HIT_WAIT_MS for the element with
 * that id, scrolls it to the middle of the viewport, and marks it for NAV_HIT_MS. Never with `e` or `pos`.
 */
export type NavStart = Omit<NavStateParams, "e" | "d"> & { e?: string; hit?: string };

/**
 * `BridgePortMessage.nav`. `go`: the shell or the viewer takes `nav.go` (9.13). rt opens a card for a tap on a
 * `kartka:` link only then; without it rt cancels the tap, because the native address never works (9.13 item 1). An
 * older rt ignores the key. `top` (9.13 item 5): the card shows the back pill, which takes this many CSS px at the
 * top of the frame (an integer, 1 to NAV_TOP_MAX). rt sets it on the page's root as `--kartka-top` before it sends
 * `nav.ready`, and `0px` without it. An older rt ignores the key.
 */
export type NavPortInfo = { v: typeof NAV_VERSION; at: NavStart; go?: true; top?: number };

/** Methods page -> shell, part of BridgeMethods. Fire and forget except `nav.push`. */
export interface NavMethods {
  "nav.push": { params: NavPushParams; result: NavPushResult };
  "nav.replace": { params: NavReplaceParams; result: null };
  "nav.step": { params: NavStepParams; result: null };
  /** The new frame applied its start entry and position, or gave up (NAV_RESTORE_MAX_MS): the shell may show it. */
  "nav.ready": { params: undefined; result: null };
  /** The scroll position: once scrolling stops (NAV_POS_IDLE_MS), on `pagehide`, and when the page becomes hidden. */
  "ui.pos": { params: NavPos; result: null };
}

/** Notifications shell -> page, part of BridgeNotifications. */
export interface NavNotifications {
  "nav.state": NavStateParams;
}

// ---------------------------------------------------------------------------------------------------------
// Moving between cards (ARCHITECTURE 9.13, DECISIONS 103-111)
//
// A tap on <a href="kartka:ID"> or "kartka:ID#ROW" asks the shell to open card ID in place. rt sends the id, the row
// and the page's own title, never a URL. The shell builds the new card's address from the root token that it holds,
// pushes one entry when the new card's socket says `welcome`, keeps the card that the person left alive and hidden,
// and shows a back bar. The page never learns the address or a token, and every refusal looks the same; it can tell
// that a switch succeeded (the top's frame count grows), as the person sees too (9.13 item 8).
//
// `BridgeMethods extends NavGoMethods` (MODULES 17.1).

/**
 * A whole `kartka:` link, as its href attribute is written and trimmed: the server's grammar (core `links.ts`
 * KARTKA_LINK_RE, ARCHITECTURE 4.11 item 1). Group 1: the card id; group 2: the row. It decodes no character
 * references. Browser code takes it from here (rt must not import core's links.ts); a core test keeps the two equal.
 */
export const NAV_LINK_RE = /^kartka:([a-z0-9]{12})(?:#([A-Za-z0-9_-]{1,64}))?$/;

/** The row of a `kartka:` link (`NavGoParams.row`, `NavStart.hit`): an element id in the target card. */
export const NAV_ROW_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Cap on `NavGoParams.title`, UTF-16 code units: the server's TITLE_MAX. */
export const NAV_TITLE_MAX = 200;

/** rt waits this long for the element of `NavStart.hit` (a row that a script renders later), ms. */
export const NAV_HIT_WAIT_MS = 5000;

/** How long rt marks the row that it scrolled to (`data-k-hit` and an outline), ms. */
export const NAV_HIT_MS = 2000;

/** The shell gives up a card switch when the new card's socket has brought no `welcome` in this time, ms. */
export const NAV_GO_MAX_MS = 10_000;

/**
 * page -> shell: open card `id` in place (a tap on a `kartka:` link). `id` is never the page's own card: rt takes such
 * a link as a "#row" link. `row`: the link's row (NAV_ROW_RE); the card opens at the element with that id. `title`:
 * the page's own `document.title` at the tap, whitespace collapsed and trimmed, at most NAV_TITLE_MAX; the back bar
 * on the new card shows it. The answer is always null, at once, whatever happens next.
 */
export type NavGoParams = { id: ArtifactId; row?: string; title?: string };

/** Largest `NavPortInfo.top`, CSS px. */
export const NAV_TOP_MAX = 200;

/** Largest coordinate or size of a `nav.probe` rectangle, CSS px. */
export const NAV_PROBE_PX_MAX = 2000;

/** A rectangle in the frame's viewport, CSS px: its left, top, width and height, each 0 to NAV_PROBE_PX_MAX. */
export type NavRect = { x: number; y: number; w: number; h: number };

/**
 * shell -> page (9.13 item 5, decision 121): the back pill will show over this rectangle, the open pill's. `n` numbers
 * the ask (a safe integer, 0 or more). The shell sends it once per show of a card with a back pill, once its frame is
 * ready. rt answers `nav.busy` with the same `n`: busy when the page has visible text, a control or a picture there.
 * An older rt never answers; the shell waits NAV_REVEAL_MAX_MS and takes that as busy.
 */
export type NavProbeParams = NavRect & { n: number };

/** page -> shell: the answer to `nav.probe` `n`. */
export type NavBusyParams = { n: number; busy: boolean };

/** Methods page -> shell for moving between cards (9.13). Fire and forget. */
export interface NavGoMethods {
  "nav.go": { params: NavGoParams; result: null };
  "nav.busy": { params: NavBusyParams; result: null };
}

/** Notifications shell -> page for the back pill (9.13 item 5), part of BridgeNotifications. */
export interface NavPillNotifications {
  "nav.probe": NavProbeParams;
}

/** Everything the shell posts on the port. */
export type ShellToPage = BridgeResponse | BridgeNotification;

/** Everything the page posts on the port. */
export type PageToShell = BridgeRequest;
