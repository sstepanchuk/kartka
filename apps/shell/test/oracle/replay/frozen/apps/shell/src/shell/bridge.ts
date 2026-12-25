// FROZEN: apps/shell/src/shell/bridge.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Bridge request validation (proto bridge.ts, ARCHITECTURE 10.2 rule 1). Everything that arrives on the port is
// a structured clone from an untrusted page, so every request passes one schema check per method before the
// shell acts on it. Error messages are fixed strings: nothing from the request or the shell's state (least of
// all the link token) is echoed back.

import { matches } from "../../../../packages/proto/src/ids.ts";
import {
  BRIDGE_VERSION,
  LOCAL_MAX_BYTES,
  NAV_ANCHOR_MAX,
  NAV_FILE_MAX,
  NAV_FILE_RE,
  NAV_HASH_RE,
  NAV_KEY_RE,
  NAV_POS_MAX,
  NAV_ROW_RE,
  NAV_STATE_MAX_BYTES,
  NAV_STEP_MAX,
  NAV_TITLE_MAX,
  NAV_ZOOM_RE,
  RPC_ERROR,
  type BridgeHello,
  type BridgeMethod,
  type BridgeParams,
  type RpcFailure,
  type RpcId,
  type SubscribeTarget,
} from "../../../../packages/proto/src/bridge.ts";
import type { ErrorCode } from "../../../../packages/proto/src/data.ts";
import {
  isDocPath,
  isHttpUrl,
  isPlainObject,
  jsonByteLength,
  validateQuery,
  validateWriteOps,
} from "../../../../packages/proto/src/guards.ts";
import { isArtifactId } from "../../../../packages/proto/src/ids.ts";

/** A validated request: params have the method's exact shape. */
export type BridgeCall = { [M in BridgeMethod]: { id: RpcId; method: M; params: BridgeParams<M> } }[BridgeMethod];

export type ParsedCall = { ok: true; call: BridgeCall } | { ok: false; failure: RpcFailure };

const ID_MAX = 128;
const NAME_MAX = 1024;
const TYPE_MAX = 255;
const HEIGHT_MAX = 1_000_000;

export function isBridgeHello(v: unknown): v is BridgeHello {
  return isPlainObject(v) && v["kartka"] === "hello" && v["v"] === BRIDGE_VERSION && Object.keys(v).length === 2;
}

function isRpcId(v: unknown): v is RpcId {
  return (typeof v === "number" && Number.isSafeInteger(v)) || (typeof v === "string" && v.length <= ID_MAX);
}

function isSafeUint(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function only(o: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(o).every((k) => keys.includes(k));
}

export function rpcFailure(id: RpcId | null, code: number, message: string, data?: ErrorCode): RpcFailure {
  return { jsonrpc: "2.0", id, error: data === undefined ? { code, message } : { code, message, data: { code: data } } };
}

// Param checkers: `true` for valid, an ErrorCode the page should see (too_large), or `false` for invalid.
type Check = (p: unknown) => boolean | ErrorCode;

const none: Check = (p) => p === undefined;

function obj(keys: string[], test: (o: Record<string, unknown>) => boolean | ErrorCode): Check {
  return (p) => isPlainObject(p) && only(p, ...keys) && test(p);
}

function checkTarget(t: unknown): t is SubscribeTarget {
  if (!isPlainObject(t)) return false;
  if (t["kind"] === "doc") return only(t, "kind", "path") && isDocPath(t["path"]);
  if (t["kind"] === "query") return only(t, "kind", "query") && validateQuery(t["query"]) === null;
  return false;
}

/** Shape only; `jsonByteLength` over the whole list checks the values. */
function isLocalChange(c: unknown): boolean {
  return (
    isPlainObject(c) &&
    only(c, "key", "field", "value") &&
    typeof c["key"] === "string" &&
    (c["field"] === undefined || typeof c["field"] === "string")
  );
}

/** A fragment as the shell keeps it (9.12): "" or NAV_HASH_RE. */
export function isNavHash(v: unknown): v is string {
  return v === "" || (typeof v === "string" && NAV_HASH_RE.test(v));
}

export const isNavKey = /* @__PURE__ */ matches(NAV_KEY_RE);

export function isNavFile(v: unknown): v is string {
  return typeof v === "string" && v.length <= NAV_FILE_MAX && NAV_FILE_RE.test(v);
}

export const isNavZoom = /* @__PURE__ */ matches(NAV_ZOOM_RE);

/** `|v| <= NAV_POS_MAX`, and `v >= 0` unless `signed`. */
function isPx(v: unknown, signed: boolean): boolean {
  return typeof v === "number" && Number.isFinite(v) && v <= NAV_POS_MAX && v >= (signed ? -NAV_POS_MAX : 0);
}

/** `ui.pos` and a stored position: `y`, and `a` with `ay` both or neither. */
export function isNavPos(p: unknown): boolean {
  if (!isPlainObject(p) || !only(p, "y", "a", "ay") || !isPx(p["y"], false)) return false;
  const { a, ay } = p;
  if (a === undefined && ay === undefined) return true;
  return typeof a === "string" && a.length >= 1 && a.length <= NAV_ANCHOR_MAX && isPx(ay, true);
}

/** A view's page state (NavView.s): absent, or JSON within NAV_STATE_MAX_BYTES; over it is `too_large`. */
function navState(s: unknown): boolean | ErrorCode {
  if (s === undefined) return true;
  const n = jsonByteLength(s, NAV_STATE_MAX_BYTES);
  return n < 0 ? false : n > NAV_STATE_MAX_BYTES ? "too_large" : true;
}

/** `{kind: "view", e, h, s?}` plus `p` for a push; `{kind: "zoom", z}`; and for a push `{kind: "dialog"}`. */
function navView(push: boolean): Check {
  return (p) => {
    if (!isPlainObject(p)) return false;
    switch (p["kind"]) {
      case "view":
        if (!(push ? only(p, "kind", "e", "h", "s", "p") : only(p, "kind", "e", "h", "s"))) return false;
        if (!isNavKey(p["e"]) || !isNavHash(p["h"]) || (p["p"] !== undefined && !isNavFile(p["p"]))) return false;
        return navState(p["s"]);
      case "zoom":
        return only(p, "kind", "z") && isNavZoom(p["z"]);
      case "dialog":
        return push && only(p, "kind");
      default:
        return false;
    }
  };
}

const CHECKS: Record<BridgeMethod, Check> = {
  me: none,
  "db.get": obj(["path"], (o) => isDocPath(o["path"])),
  "db.query": (p) => validateQuery(p) === null,
  "db.write": obj(["ops"], (o) => {
    const e = validateWriteOps(o["ops"]);
    return e === null ? true : e === "too_large" ? "too_large" : false;
  }),
  "db.subscribe": obj(["sid", "target"], (o) => isSafeUint(o["sid"]) && checkTarget(o["target"])),
  "db.unsubscribe": obj(["sid"], (o) => isSafeUint(o["sid"])),
  "files.upload": obj(
    ["blob", "name", "type"],
    (o) =>
      o["blob"] instanceof Blob &&
      typeof o["name"] === "string" &&
      o["name"].length <= NAME_MAX &&
      typeof o["type"] === "string" &&
      o["type"].length <= TYPE_MAX,
  ),
  "local.load": none,
  "local.update": obj(["changes"], (o) => {
    const changes = o["changes"];
    if (!Array.isArray(changes) || !changes.every(isLocalChange)) return false;
    const n = jsonByteLength(changes, LOCAL_MAX_BYTES);
    return n < 0 ? false : n > LOCAL_MAX_BYTES ? "too_large" : true;
  }),
  "link.open": obj(["url"], (o) => isHttpUrl(o["url"])),
  "ui.resize": obj(
    ["height"],
    (o) => typeof o["height"] === "number" && Number.isFinite(o["height"]) && o["height"] >= 0 && o["height"] <= HEIGHT_MAX,
  ),
  // Navigation inside a card (9.12 "Caps and checks"). rt checks first, but a page script can talk to the shell
  // without rt, so these decide.
  "nav.push": navView(true),
  "nav.replace": navView(false),
  "nav.step": obj(["n"], (o) => {
    const n = o["n"];
    return Number.isSafeInteger(n) && n !== 0 && Math.abs(n as number) <= NAV_STEP_MAX;
  }),
  "nav.ready": none,
  "ui.pos": isNavPos,
  // Moving between cards (9.13): an id and a row in the link grammar, and a title for the back bar. No URL.
  "nav.go": obj(
    ["id", "row", "title"],
    (o) =>
      isArtifactId(o["id"]) &&
      (o["row"] === undefined || (typeof o["row"] === "string" && NAV_ROW_RE.test(o["row"]))) &&
      (o["title"] === undefined || (typeof o["title"] === "string" && o["title"].length <= NAV_TITLE_MAX)),
  ),
  // The answer to nav.probe (9.13 item 5): which ask, and busy or free. Only the pill's look depends on it.
  "nav.busy": obj(["n", "busy"], (o) => isSafeUint(o["n"]) && typeof o["busy"] === "boolean"),
};

/** Checks one message from the port: a JSON-RPC 2.0 request for a known method with valid params. */
export function parseCall(data: unknown): ParsedCall {
  try {
    if (!isPlainObject(data) || data["jsonrpc"] !== "2.0" || !isRpcId(data["id"])) {
      const id = isPlainObject(data) && isRpcId(data["id"]) ? data["id"] : null;
      return { ok: false, failure: rpcFailure(id, RPC_ERROR.invalidRequest, "Invalid request") };
    }
    const id = data["id"];
    if (!only(data, "jsonrpc", "id", "method", "params")) {
      return { ok: false, failure: rpcFailure(id, RPC_ERROR.invalidRequest, "Invalid request") };
    }
    const method = data["method"];
    if (typeof method !== "string" || !Object.hasOwn(CHECKS, method)) {
      return { ok: false, failure: rpcFailure(id, RPC_ERROR.methodNotFound, "Method not found") };
    }
    const verdict = CHECKS[method as BridgeMethod](data["params"]);
    if (verdict === true) {
      return { ok: true, call: { id, method, params: data["params"] } as BridgeCall };
    }
    if (verdict === false) {
      return { ok: false, failure: rpcFailure(id, RPC_ERROR.invalidParams, "Invalid params", "invalid") };
    }
    return { ok: false, failure: rpcFailure(id, RPC_ERROR.app, verdict, verdict) };
  } catch {
    // A hostile clone (throwing getter, revoked proxy) that slipped past a guard.
    return { ok: false, failure: rpcFailure(null, RPC_ERROR.invalidRequest, "Invalid request") };
  }
}
