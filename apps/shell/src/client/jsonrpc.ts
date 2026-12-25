// One JSON-RPC 2.0 envelope kit for the browser's two peers (U7, CODEMAP 1): the Shell serves rt's requests over the
// port (checks.ts parseCall, shell.ts), and the chat viewer talks to its MCP Apps host over postMessage
// (viewer/host.ts HostRpc). Both read a message into one Envelope and build their answers here, so the two never
// disagree on what an id or an error is. Each peer keeps its own strictness: the bridge refuses any extra key and a
// call without an id; the viewer drops whatever is not 2.0 unread. rt keeps its own small kit (rt/bridge.ts), for
// bytes.

import type { RpcFailure, RpcId, RpcSuccess } from "@kartka/proto/bridge";
import type { ErrorCode } from "@kartka/proto/data";
import { isPlainObject } from "@kartka/proto/json";

/** The longest string id the bridge takes. */
const RPC_ID_MAX = 128;

/**
 * A message as JSON-RPC 2.0 reads it: a request (a method and an id), a notification (a method with no id of the
 * request kind), or an answer (no method). Each peer then applies its own strictness to the id: the bridge refuses
 * any request whose id is not an RpcId (isRpcId); the viewer matches an answer only to a pending numeric id.
 */
export type Envelope =
  | { readonly kind: "request"; readonly id: number | string; readonly method: string; readonly params: unknown }
  | { readonly kind: "notification"; readonly method: string; readonly params: unknown }
  /** `error` null: a success, whose `result` may be absent (undefined). */
  | {
      readonly kind: "answer";
      readonly id: unknown;
      readonly error: { readonly code: number; readonly message: string } | null;
      readonly result: unknown;
    };

/** A request id the bridge takes: a safe integer, or a string of at most RPC_ID_MAX characters. */
export function isRpcId(v: unknown): v is RpcId {
  return (typeof v === "number" && Number.isSafeInteger(v)) || (typeof v === "string" && v.length <= RPC_ID_MAX);
}

/**
 * The envelope of a JSON-RPC 2.0 message, else null (not a plain object, or not 2.0). A `method` that is a string
 * makes a request when the id is a number or a string, else a notification; any other message is an answer, whose
 * error has code 0 and message "" where the peer sent other types. Reads each field once: a hostile clone can throw,
 * and the caller catches.
 */
export function envelopeOf(data: unknown): Envelope | null {
  if (!isPlainObject(data) || data["jsonrpc"] !== "2.0") return null;
  const id = data["id"];
  const method = data["method"];
  if (typeof method === "string") {
    const params = data["params"];
    return typeof id === "number" || typeof id === "string"
      ? { kind: "request", id, method, params }
      : { kind: "notification", method, params };
  }
  const error = data["error"];
  if (error === undefined) return { kind: "answer", id, error: null, result: data["result"] };
  const e = isPlainObject(error) ? error : {};
  const code = typeof e["code"] === "number" ? e["code"] : 0;
  return {
    kind: "answer",
    id,
    error: { code, message: typeof e["message"] === "string" ? e["message"] : "" },
    result: undefined,
  };
}

export function success<R>(id: RpcId, result: R): RpcSuccess<R> {
  return { jsonrpc: "2.0", id, result };
}

/** A failure; `data` is the ErrorCode a page acts on (RPC_ERROR.app), absent for the standard codes. */
export function failure(id: RpcId | null, code: number, message: string, data?: ErrorCode): RpcFailure {
  return {
    jsonrpc: "2.0",
    id,
    error: data === undefined ? { code, message } : { code, message, data: { code: data } },
  };
}
