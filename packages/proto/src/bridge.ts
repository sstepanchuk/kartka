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
import type { Level } from "./ws.ts";

export const BRIDGE_VERSION = 1;

export type BridgeHello = { kartka: "hello"; v: typeof BRIDGE_VERSION };
/**
 * `base`: only from the chat viewer (9.7), whose frame is a srcdoc document with no address of its own. It is the
 * frame's content base `https://<content host>/<id>/<ct>/<rev>/` (it carries only the content token, which the
 * page's `<base>` already has), so `files.url` never depends on whether the host's CSP honoured `<base>`. The link
 * shell sends no `base`: there the frame's own address is the base.
 */
export type BridgePortMessage = { kartka: "port"; v: typeof BRIDGE_VERSION; base?: string };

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

export interface BridgeMethods {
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

export interface BridgeNotifications {
  "db.snapshot": DbSnapshotParams;
  state: StateParams;
  "ui.scroll": ScrollParams;
}

export type BridgeNotificationName = keyof BridgeNotifications;

export type BridgeNotification = {
  [N in BridgeNotificationName]: RpcNotification<N, BridgeNotifications[N]>;
}[BridgeNotificationName];

/** Everything the shell posts on the port. */
export type ShellToPage = BridgeResponse | BridgeNotification;

/** Everything the page posts on the port. */
export type PageToShell = BridgeRequest;
