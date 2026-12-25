// Shared test support (CODEMAP 8): a socket client for `/ws/<id>` on the shell host, the token in the
// subprotocol (`kartka.v1, <token>`) as the shell sends it. Every message is queued, so none is lost between awaits;
// `all` keeps every message in arrival order for goldens. Timeouts are wall-clock waits, never sleeps on the happy path.

import { WS_SUBPROTOCOL } from "@kartka/proto/ws";
import { exports } from "cloudflare:workers";
import { ORIGIN } from "@kartka/site/hosts";

type Json = Record<string, unknown>;
type Transport = (request: Request) => Promise<Response>;

const DEFAULT_WAIT_MS = 5000;

export class TestSocket {
  readonly ws: WebSocket;
  /** Every message, in arrival order (`next` does not remove from here). */
  readonly all: Json[] = [];
  /** The messages not yet taken by `next`. */
  readonly queue: Json[] = [];
  /** Text frames that were not JSON objects, as received. */
  readonly raw: string[] = [];
  closed: { code: number; reason: string } | null = null;
  #waiters: (() => void)[] = [];

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.accept();
    ws.addEventListener("message", (e) => {
      const text = typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer);
      let msg: unknown = null;
      try {
        msg = JSON.parse(text);
      } catch {
        // kept in `raw`
      }
      if (msg !== null && typeof msg === "object" && !Array.isArray(msg)) {
        this.all.push(msg as Json);
        this.queue.push(msg as Json);
      } else this.raw.push(text);
      this.#wake();
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.#wake();
    });
  }

  #wake(): void {
    for (const w of this.#waiters.splice(0)) w();
  }

  /** Resolves on the next message or close, or after `ms`. */
  wait(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.#waiters.push(resolve);
      setTimeout(resolve, ms);
    });
  }

  send(msg: Json): void {
    this.ws.send(JSON.stringify(msg));
  }

  sendRaw(text: string): void {
    this.ws.send(text);
  }

  /** `{t: "hello"}`, with `since` when given. */
  hello(since?: number): void {
    this.send(since === undefined ? { t: "hello" } : { t: "hello", since });
  }

  /** The first queued message of type `t`, taken from the queue; waits up to `ms`. */
  async next(t: string, ms = DEFAULT_WAIT_MS): Promise<Json> {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = this.queue.findIndex((m) => m["t"] === t);
      if (i >= 0) return this.queue.splice(i, 1)[0]!;
      if (this.closed)
        throw new Error(`socket closed (${this.closed.code} ${this.closed.reason}) while waiting for ${t}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${t}`);
      await this.wait(100);
    }
  }

  /** hello, then its welcome. */
  async welcome(since?: number): Promise<Json> {
    this.hello(since);
    return this.next("welcome");
  }

  /** The close the server sent; waits up to `ms`. */
  async waitClosed(ms = DEFAULT_WAIT_MS): Promise<{ code: number; reason: string }> {
    const deadline = Date.now() + ms;
    while (!this.closed) {
      if (Date.now() > deadline) throw new Error("timed out waiting for close");
      await this.wait(100);
    }
    return this.closed;
  }

  /** Closes from the client side (idempotent). */
  close(code = 1000, reason = "test"): void {
    if (this.closed) return;
    try {
      this.ws.close(code, reason);
    } catch {
      // already closing
    }
  }
}

type OpenOptions = {
  /** The whole Sec-WebSocket-Protocol value; default `kartka.v1, <token>` (no header when the token is null). */
  protocol?: string | null;
  /** More request headers (an Origin, a User-Agent, ...). */
  headers?: Record<string, string>;
  /** Default: through the Worker. A test with spies passes e.g. `(r) => worker.fetch(r, spied.env, ctx)`. */
  transport?: Transport;
  /** Default the shell origin. */
  origin?: string;
};

/** Opens `/ws/<id>`. `sock` is null when the Worker answered without a socket (`res` then has the refusal). */
export async function openSocket(
  id: string,
  token: string | null,
  opts: OpenOptions = {},
): Promise<{ res: Response; sock: TestSocket | null }> {
  const protocol = opts.protocol !== undefined ? opts.protocol : token === null ? null : `${WS_SUBPROTOCOL}, ${token}`;
  const headers: Record<string, string> = { Upgrade: "websocket", ...opts.headers };
  if (protocol !== null) headers["Sec-WebSocket-Protocol"] = protocol;
  const request = new Request(`${opts.origin ?? ORIGIN.shell}/ws/${id}`, { headers });
  const res = await (opts.transport ?? ((r: Request) => exports.default.fetch(r)))(request);
  return { res, sock: res.webSocket ? new TestSocket(res.webSocket) : null };
}

/** openSocket that must give a socket. */
export async function mustOpen(id: string, token: string, opts: OpenOptions = {}): Promise<TestSocket> {
  const { res, sock } = await openSocket(id, token, opts);
  if (sock === null) throw new Error(`no socket for ${id} (HTTP ${res.status}: ${(await res.text()).slice(0, 200)})`);
  return sock;
}
