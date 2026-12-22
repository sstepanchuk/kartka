// The MCP Apps host bridge (ext-apps spec 2026-01-26, ARCHITECTURE 9.7): JSON-RPC 2.0 over postMessage to
// window.parent, written by hand as in the P6 probe card (ARCHITECTURE 16 item 30); there is no SDK.
// The caller checks that a message came from window.parent before it gets here.

import { isPlainObject } from "@kartka/proto/guards";

/** What the bridge needs of window.parent. */
export type HostTarget = { postMessage(message: unknown, targetOrigin: string): void };

/** The host answered a request with a JSON-RPC error. */
export class HostError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "HostError";
    this.code = code;
  }
}

/** The host gave no answer in time. */
export class HostTimeout extends Error {
  constructor(method: string) {
    super(`no answer to ${method}`);
    this.name = "HostTimeout";
  }
}

export type HostHandlers = {
  /** A request from the host: the result to answer with, or undefined for a method the viewer does not serve. */
  request(method: string, params: unknown): unknown;
  notification(method: string, params: unknown): void;
};

type Pending = { resolve(v: unknown): void; reject(e: Error): void; timer: ReturnType<typeof setTimeout> | undefined };

/**
 * A request id nobody can guess: if a host ever took a message from the page's frame as the card's own, a reply
 * to it with a counter id could settle one of the viewer's requests with the page's answer (15). Numeric and
 * below 2^31, like the small counter ids the P6 card had verified, for a host that keeps ids as 32-bit integers.
 */
export function randomRequestId(): number {
  const [n = 0] = crypto.getRandomValues(new Uint32Array(1));
  return (n >>> 1) + 1;
}

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

export class HostRpc {
  private readonly pending = new Map<number, Pending>();
  private readonly host: HostTarget;
  private readonly on: HostHandlers;

  constructor(host: HostTarget, on: HostHandlers) {
    this.host = host;
    this.on = on;
  }

  /**
   * Sends a request and waits for its answer. The message goes out synchronously, inside the caller's turn: a
   * display-mode request must leave within the click that asked for it (9.7). With `late`, an answer after the
   * timeout goes there instead of being dropped (an error answer then is dropped).
   */
  request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    late?: (result: unknown) => void,
  ): Promise<unknown> {
    let id = randomRequestId();
    while (this.pending.has(id)) id = randomRequestId();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // `late`: a slow host's answer still counts after the timeout (a cold WebView answering ui/initialize).
        if (late === undefined) this.pending.delete(id);
        else this.pending.set(id, { resolve: late, reject: () => {}, timer: undefined });
        reject(new HostTimeout(method));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.post({ jsonrpc: "2.0", id, method, params });
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.post(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
  }

  /** One message from window.parent. Anything that is not JSON-RPC 2.0 is dropped unread. */
  receive(data: unknown): void {
    if (!isPlainObject(data) || data["jsonrpc"] !== "2.0") return;
    const id = data["id"];
    const hasId = typeof id === "number" || typeof id === "string";
    const method = data["method"];
    if (typeof method === "string") {
      if (hasId) this.answer(id, method, data["params"]);
      else this.on.notification(method, data["params"]);
      return;
    }
    if (typeof id !== "number") return;
    const p = this.pending.get(id);
    if (p === undefined) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    const error = data["error"];
    if (error !== undefined) {
      const e = isPlainObject(error) ? error : {};
      p.reject(new HostError(typeof e["code"] === "number" ? e["code"] : 0, typeof e["message"] === "string" ? e["message"] : ""));
    } else p.resolve(data["result"]);
  }

  private answer(id: number | string, method: string, params: unknown): void {
    let result: unknown;
    try {
      result = this.on.request(method, params);
    } catch {
      this.post({ jsonrpc: "2.0", id, error: { code: INTERNAL_ERROR, message: "Internal error" } });
      return;
    }
    if (result === undefined) this.post({ jsonrpc: "2.0", id, error: { code: METHOD_NOT_FOUND, message: "Method not found" } });
    else this.post({ jsonrpc: "2.0", id, result });
  }

  private post(message: Record<string, unknown>): void {
    // "*": the host's origin is not known to the viewer; nothing it sends here is secret from the host.
    this.host.postMessage(message, "*");
  }
}

/** The text blocks of an MCP CallToolResult, joined; "" for anything else. */
export function resultText(result: unknown): string {
  if (!isPlainObject(result) || !Array.isArray(result["content"])) return "";
  let out = "";
  for (const c of result["content"] as unknown[]) {
    if (isPlainObject(c) && c["type"] === "text" && typeof c["text"] === "string") out += c["text"];
  }
  return out;
}
