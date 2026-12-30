// Bridge request validation (proto bridge.ts, ARCHITECTURE 10.2 rule 1). Everything that arrives on the port is
// a structured clone from an untrusted page, so every request passes one schema check per method before the
// shell acts on it. Error messages are fixed strings: nothing from the request or the shell's state (least of
// all the link token) is echoed back.
//
// One table, one row a method (U7, CODEMAP 1): its params guard, and the least level that may call it. The level is
// the server's, so the Shell decides it only after the first `welcome`: a page that writes before `welcome` waits for
// it, then learns (`forbidden`). A method's mode is no column: what differs by mode is the card's access
// (access.ts), so by link `ui.resize` reaches CardAccess.resize, which does nothing there (the frame fills the
// viewport and scrolls itself, 9.7).

import {
  BRIDGE_VERSION,
  RPC_ERROR,
  type BridgeHello,
  type BridgeMethod,
  type BridgeParams,
  type RpcFailure,
  type RpcId,
  type SubscribeTarget,
} from "@kartka/proto/bridge";
import { STORAGE_MAX_BYTES } from "@kartka/proto/storage";
import { NAV_ANCHOR_MAX, NAV_POS_MAX, NAV_ROW_RE, NAV_STATE_MAX_BYTES, NAV_STEP_MAX } from "@kartka/proto/nav";
import type { ErrorCode } from "@kartka/proto/data";
import {
  isHttpUrl,
  isNavFile,
  isNavHash,
  isNavKey,
  isNavZoom,
  validateQuery,
  validateWriteOps,
} from "@kartka/proto/guards";
import { isDocPath } from "@kartka/proto/paths";
import { isPlainObject, jsonByteLength } from "@kartka/proto/json";
import { isArtifactId, TITLE_MAX } from "@kartka/proto/ids";
import { failure, isRpcId } from "./jsonrpc.ts";

/** A validated request: params have the method's exact shape. */
export type BridgeCall = { [M in BridgeMethod]: { id: RpcId; method: M; params: BridgeParams<M> } }[BridgeMethod];

export type ParsedCall = { ok: true; call: BridgeCall } | { ok: false; failure: RpcFailure };

const NAME_MAX = 1024;
const TYPE_MAX = 255;
const HEIGHT_MAX = 1_000_000;
/** Longest raw place that `ui.share` takes: three times the canonical cap (proto place.ts PLACE_MAX), for escapes. */
const SHARE_PLACE_MAX = 1536;

export function isBridgeHello(v: unknown): v is BridgeHello {
  return isPlainObject(v) && v["kartka"] === "hello" && v["v"] === BRIDGE_VERSION && Object.keys(v).length === 2;
}

function isSafeUint(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function only(o: Record<string, unknown>, ...keys: string[]): boolean {
  return Object.keys(o).every((k) => keys.includes(k));
}

// Param checkers: `true` for valid, an ErrorCode the page should see (too_large), or `false` for invalid.
type Check = (p: unknown) => boolean | ErrorCode;

/** A method's row: its params guard, then the least level that may call it ("data"; absent: any level). */
type Row = readonly [params: Check, level?: "data"];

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

const CHECKS: { readonly [M in BridgeMethod]: Row } = {
  me: [none],
  "db.get": [obj(["path"], (o) => isDocPath(o["path"]))],
  "db.query": [(p) => validateQuery(p) === null],
  "db.write": [
    obj(["ops"], (o) => {
      const e = validateWriteOps(o["ops"]);
      return e === null ? true : e === "too_large" ? "too_large" : false;
    }),
    "data",
  ],
  "db.subscribe": [obj(["sid", "target"], (o) => isSafeUint(o["sid"]) && checkTarget(o["target"]))],
  "db.unsubscribe": [obj(["sid"], (o) => isSafeUint(o["sid"]))],
  "files.upload": [
    obj(
      ["blob", "name", "type"],
      (o) =>
        o["blob"] instanceof Blob &&
        typeof o["name"] === "string" &&
        o["name"].length <= NAME_MAX &&
        typeof o["type"] === "string" &&
        o["type"].length <= TYPE_MAX,
    ),
    "data",
  ],
  "storage.set": [
    obj(["area", "changes"], (o) => {
      const c = o["changes"];
      if ((o["area"] !== "local" && o["area"] !== "session") || !isPlainObject(c)) return false;
      if (!Object.values(c).every((v) => v === null || typeof v === "string")) return false;
      // One turn may empty a full area and fill it again; the area itself is capped where it is kept (storage.ts).
      return jsonByteLength(c, 4 * STORAGE_MAX_BYTES) > 4 * STORAGE_MAX_BYTES ? "too_large" : true;
    }),
  ],
  "link.open": [obj(["url"], (o) => isHttpUrl(o["url"]))],
  "ui.resize": [
    obj(
      ["height"],
      (o) =>
        typeof o["height"] === "number" &&
        Number.isFinite(o["height"]) &&
        o["height"] >= 0 &&
        o["height"] <= HEIGHT_MAX,
    ),
  ],
  // Navigation inside a card (9.12 "Caps and checks"). rt checks first, but a page script can talk to the shell
  // without rt, so these decide.
  "nav.push": [navView(true)],
  "nav.replace": [navView(false)],
  "nav.step": [
    obj(["n"], (o) => {
      const n = o["n"];
      return Number.isSafeInteger(n) && n !== 0 && Math.abs(n as number) <= NAV_STEP_MAX;
    }),
  ],
  "nav.ready": [none],
  "ui.pos": [isNavPos],
  // Moving between cards (9.13): an id and a row in the link grammar, and a title for the back pill. No URL.
  "nav.go": [
    obj(
      ["id", "row", "title"],
      (o) =>
        isArtifactId(o["id"]) &&
        (o["row"] === undefined || (typeof o["row"] === "string" && NAV_ROW_RE.test(o["row"]))) &&
        (o["title"] === undefined || (typeof o["title"] === "string" && o["title"].length <= TITLE_MAX)),
    ),
  ],
  // The answer to nav.probe (9.13 item 5): which ask, and busy or free. Only the pill's look depends on it.
  "nav.busy": [obj(["n", "busy"], (o) => isSafeUint(o["n"]) && typeof o["busy"] === "boolean")],
  // The page's title for the copy toast (decision 129): text, at most a card title's length.
  "ui.title": [obj(["t"], (o) => typeof o["t"] === "string" && o["t"].length <= TITLE_MAX)],
  // kartka.share (decision 130): no params, or only a place as text of a bounded length; the host checks the place
  // rule, the tap and the rate.
  "ui.share": [
    (p) =>
      p === undefined ||
      (isPlainObject(p) &&
        only(p, "place") &&
        (p["place"] === undefined || (typeof p["place"] === "string" && p["place"].length <= SHARE_PLACE_MAX))),
  ],
  "ui.canShare": [none],
};

/**
 * The least level that may call `method` ("data"), or undefined for any. Only "view" is below "data", so a call is
 * refused when this is "data" and the card's level is "view".
 */
export function leastLevel(method: BridgeMethod): "data" | undefined {
  return CHECKS[method][1];
}

/** Checks one message from the port: a JSON-RPC 2.0 request for a known method with valid params. */
export function parseCall(data: unknown): ParsedCall {
  /** A refused message: its JSON-RPC failure (jsonrpc.ts failure). */
  const refuse = (...f: Parameters<typeof failure>): ParsedCall => ({ ok: false, failure: failure(...f) });
  try {
    if (!isPlainObject(data) || data["jsonrpc"] !== "2.0" || !isRpcId(data["id"])) {
      const id = isPlainObject(data) && isRpcId(data["id"]) ? data["id"] : null;
      return refuse(id, RPC_ERROR.invalidRequest, "Invalid request");
    }
    const id = data["id"];
    if (!only(data, "jsonrpc", "id", "method", "params"))
      return refuse(id, RPC_ERROR.invalidRequest, "Invalid request");
    const method = data["method"];
    if (typeof method !== "string" || !Object.hasOwn(CHECKS, method))
      return refuse(id, RPC_ERROR.methodNotFound, "Method not found");
    const verdict = CHECKS[method as BridgeMethod][0](data["params"]);
    if (verdict === true) return { ok: true, call: { id, method, params: data["params"] } as BridgeCall };
    if (verdict === false) return refuse(id, RPC_ERROR.invalidParams, "Invalid params", "invalid");
    return refuse(id, RPC_ERROR.app, verdict, verdict);
  } catch {
    // A hostile clone (throwing getter, revoked proxy) that slipped past a guard.
    return refuse(null, RPC_ERROR.invalidRequest, "Invalid request");
  }
}
