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
// The page holds nothing the shell does not: every write and storage change crosses at once (postMessage costs
// nothing; only DO writes cost), so a frame the shell replaces or removes never takes data with it.

import type { DocPath, ErrorCode, JsonObject, Query, WriteOp, WriteResult } from "./data.ts";
import type { NavGoMethods, NavMethods, NavNotifications, NavPillNotifications, NavPortInfo } from "./nav.ts";
import type { StorageArea, StorageChanges } from "./storage.ts";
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
type RpcRequest<M extends string, P> = [P] extends [undefined]
  ? { jsonrpc: "2.0"; id: RpcId; method: M; params?: undefined }
  : { jsonrpc: "2.0"; id: RpcId; method: M; params: P };

type RpcNotification<M extends string, P> = { jsonrpc: "2.0"; method: M; params: P };

export type RpcSuccess<R> = { jsonrpc: "2.0"; id: RpcId; result: R };

export type RpcFailure = { jsonrpc: "2.0"; id: RpcId | null; error: RpcError };

/**
 * `code` is a JSON-RPC code. Every failure the page should act on uses `RPC_ERROR.app` with an `ErrorCode`
 * in `data.code`; the standard codes mean a bug in `rt` or the shell.
 */
type RpcError = { code: number; message: string; data?: BridgeErrorData };

export const RPC_ERROR = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  app: -32000,
} as const;

/** On `conflict`, `path` names the failed op and `current` is that document now (`null`: it does not exist). */
type BridgeErrorData = { code: ErrorCode; path?: DocPath; current?: BridgeDoc | null };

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

// ---------------------------------------------------------------------------------------------------------
// Methods (page -> shell)

/** Page -> shell. The navigation methods (9.12) come from nav.ts NavMethods, `nav.go` (9.13) from NavGoMethods. */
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

  /**
   * The changes of one turn of page code to one of its Web Storage areas (storage.ts, B24). The shell applies them to
   * the items it holds; keys they do not name stay as another tab left them. Fails with `too_large`, storing nothing,
   * when the area would pass STORAGE_MAX_BYTES. rt sends it and waits for nothing: the page's own copy already changed.
   */
  "storage.set": { params: { area: StorageArea; changes: StorageChanges }; result: null };

  /** Open an external http(s) URL in a new browsing context (noopener, noreferrer). */
  "link.open": { params: { url: string }; result: null };

  /**
   * The page's content height in CSS px, so the chat viewer can size its card (9.7, Q67). Chat only: rt measures once
   * the port brings a `base`, and by link sends none (the frame fills the viewport there). rt measures the root at
   * `height: max-content` (not the viewport), rounds up, and sends only changes, at most once per animation frame.
   */
  "ui.resize": { params: { height: number }; result: null };

  /**
   * The page's `document.title`, white space collapsed and trimmed, at most TITLE_MAX characters ("" for none), for
   * the shell's copy toast, which names the place by it (decision 129). Only when the port's `nav.title` is set: rt
   * sends it once the page's scripts ran and again at each change. Fire and forget.
   */
  "ui.title": { params: { t: string }; result: null };

  /**
   * `kartka.share` (decision 130): share this card at `place` (a place as `location.hash` gives it without `#`; absent:
   * where the person is), as the shell's own Share button does. The shell decides everything: it answers
   * `unavailable` without a person's tap (its own user activation), within its rate gap, off screen, for a person who
   * opened a link, or for a place that fails the place rule; else it opens its share panel and moves the focus into it
   * (`opened`), or copies the address with its toast for a person who has no panel (`copied`). Nothing of the page
   * goes into a message, and the page never learns the address.
   */
  "ui.share": { params: { place?: string } | undefined; result: ShareStatus };

  /** `kartka.canShare` (decision 130): whether `ui.share` would open the panel or copy for this person now. */
  "ui.canShare": { params: undefined; result: boolean };
}

/** What `ui.share` did (decision 130). */
export type ShareStatus = "opened" | "copied" | "unavailable";

export type BridgeMethod = keyof BridgeMethods;
export type BridgeParams<M extends BridgeMethod> = BridgeMethods[M]["params"];
type BridgeResult<M extends BridgeMethod> = BridgeMethods[M]["result"];

type BridgeRequest = { [M in BridgeMethod]: RpcRequest<M, BridgeParams<M>> }[BridgeMethod];
export type BridgeResponse<M extends BridgeMethod = BridgeMethod> = RpcSuccess<BridgeResult<M>> | RpcFailure;

// ---------------------------------------------------------------------------------------------------------
// Notifications (shell -> page)

/**
 * A subscription's current result: for a `query` target the matching documents in query order, after `limit`; for a
 * `doc` target `[]` (absent) or `[doc]`. The `error` form is terminal: the subscription is gone and no further
 * snapshots follow.
 */
export type DbSnapshotParams =
  { sid: number; docs: BridgeDoc[]; metadata: SnapshotMetadata; error?: never } | { sid: number; error: ErrorCode };

/**
 * Chat viewer only (9.7, Q67): whether the page's own viewport may scroll. `false` inline, where the card shows the
 * top of the page and nothing may scroll inside it; rt then sets `overflow: hidden` on the root element and scrolls
 * to the top. `true` in fullscreen, where rt restores the root's own overflow. The link shell never sends it, and
 * until it comes the page scrolls as usual.
 */
type ScrollParams = { enabled: boolean };

/**
 * What changed in one Web Storage area of the page since its frame saw it (storage.ts, B24): another tab's change to
 * localStorage (the shell's `storage` event), or a change the frame's name could not hold yet (it was named at the
 * mount, and the port came later). rt applies each change that differs from its copy; a localStorage one fires the
 * standard `storage` event on the page's window.
 */
export type StorageChangedParams = { area: StorageArea; changes: StorageChanges };

export interface BridgeNotifications extends NavNotifications, NavPillNotifications {
  "db.snapshot": DbSnapshotParams;
  "ui.scroll": ScrollParams;
  "storage.changed": StorageChangedParams;
}

export type BridgeNotificationName = keyof BridgeNotifications;

export type BridgeNotification = {
  [N in BridgeNotificationName]: RpcNotification<N, BridgeNotifications[N]>;
}[BridgeNotificationName];

/** Everything the shell posts on the port. */
export type ShellToPage = BridgeResponse | BridgeNotification;

/** Everything the page posts on the port. */
export type PageToShell = BridgeRequest;
