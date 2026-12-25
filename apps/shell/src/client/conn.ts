// The shell's WebSocket (ARCHITECTURE 5.4, 9.1): one socket at a time, reconnect with capped exponential backoff,
// never after `bye` or close code 4000. Idle keepalive is the DO's auto-response ping/pong, which does not wake
// the DO; whether it bills a request is not verified yet (F-build-facts 5, prototype P5), so it is kept rare.
// The chat viewer gets its subprotocols per attempt (a fresh view session, 9.7 step 9); the link shell has fixed ones.

import type { ClientMessage, ServerMessage } from "@kartka/proto/ws";
import { WS_CLOSE } from "@kartka/proto/ws";
import { isPlainObject } from "@kartka/proto/json";
import type { Clock } from "./clock.ts";

/** What the shell needs from a WebSocket; production wraps `new WebSocket(url, protocols)`. */
export type SocketHandlers = {
  open(): void;
  message(data: unknown): void;
  close(code: number): void;
};
export type SocketLike = { send(data: string): void; close(code?: number, reason?: string): void };
export type SocketFactory = (url: string, protocols: string[], on: SocketHandlers) => SocketLike;

/** Fixed subprotocols (link), or a provider asked before each attempt (chat); a provider rejection is one failed attempt. */
type Protocols = string[] | (() => Promise<string[]>);

/** What the card's outbox and reads (outbox.ts, subs.ts) use of its socket; the Shell (shell.ts) makes it. */
export type Wire = {
  /** `welcome` came on the current socket. */
  isLive(): boolean;
  /** Sends one frame; false when no socket is open. */
  sendFrame(msg: ClientMessage): boolean;
  /** The card's next request id: writes and subs count on one counter (proto ws.ts). */
  nextRid(): number;
};

export function browserSocketFactory(url: string, protocols: string[], on: SocketHandlers): SocketLike {
  const ws = new WebSocket(url, protocols);
  ws.onopen = () => on.open();
  ws.onmessage = (e) => on.message(e.data);
  ws.onclose = (e) => on.close(e.code);
  return ws;
}

export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 30_000;
/** Keepalive at half the Cloudflare proxy idle timeout (about 100 s): rare, in case each ping is billed. */
export const PING_INTERVAL_MS = 50_000;
const PING = "ping";
const PONG = "pong";

/** Delay before reconnect attempt `attempt` (0-based): 500 ms doubling to 30 s, with jitter in [50%, 100%]. */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const full = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** Math.min(attempt, 16));
  return Math.round(full * (0.5 + random() * 0.5));
}

function isSafeUint(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/**
 * Shape check of a server frame. The server is trusted, but a frame that would crash the shell is dropped
 * instead; document bodies are checked where they are used.
 */
export function parseServerMessage(raw: unknown): ServerMessage | null {
  if (typeof raw !== "string") return null;
  let m: unknown;
  try {
    m = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(m)) return null;
  switch (m["t"]) {
    case "welcome":
      return typeof m["ct"] === "string" &&
        typeof m["rev"] === "string" &&
        isSafeUint(m["seq"]) &&
        isSafeUint(m["ctExp"]) &&
        Array.isArray(m["docs"]) &&
        (m["level"] === "view" || m["level"] === "data" || m["level"] === "owner") &&
        typeof m["person"] === "string" &&
        (m["omitted"] === undefined || Array.isArray(m["omitted"]))
        ? (m as ServerMessage)
        : null;
    case "ack":
      return isSafeUint(m["rid"]) && (Array.isArray(m["results"]) || typeof m["error"] === "string")
        ? (m as ServerMessage)
        : null;
    case "changes":
      return isSafeUint(m["seq"]) && Array.isArray(m["docs"]) ? (m as ServerMessage) : null;
    case "docs":
      return isSafeUint(m["rid"]) &&
        typeof m["collection"] === "string" &&
        (typeof m["error"] === "string" || (isSafeUint(m["seq"]) && Array.isArray(m["docs"])))
        ? (m as ServerMessage)
        : null;
    case "ct":
      return typeof m["ct"] === "string" && isSafeUint(m["exp"]) && typeof m["rev"] === "string"
        ? (m as ServerMessage)
        : null;
    case "reload":
      return typeof m["rev"] === "string" &&
        isSafeUint(m["version"]) &&
        typeof m["ct"] === "string" &&
        isSafeUint(m["ctExp"])
        ? (m as ServerMessage)
        : null;
    case "bye":
      return m["reason"] === "revoked" || m["reason"] === "expired" || m["reason"] === "deleted"
        ? (m as ServerMessage)
        : null;
    default:
      return null;
  }
}

type ConnectionEvents = {
  /** The socket opened; send `hello` now. */
  open(): void;
  message(msg: ServerMessage): void;
  /** The socket dropped and a retry is scheduled. `failures`: consecutive attempts without a `welcome`. */
  down(failures: number): void;
  /** Closed for good (close code 4000 without a `bye` seen first). */
  closed(): void;
};

export class Connection {
  #socket: SocketLike | null = null;
  #isOpen = false;
  #stopped = false;
  /** Not retrying until `nudge` (a link that never worked). */
  #parked = false;
  /** Waiting for the provider's subprotocols: an attempt is under way without a socket yet. */
  #acquiring = false;
  #attempt = 0;
  #retryTimer: unknown;
  #pingTimer: unknown;

  readonly #url: string;
  readonly #protocols: Protocols;
  readonly #factory: SocketFactory;
  readonly #on: ConnectionEvents;
  /** The card's one clock (hooks.ts): the backoff's jitter, the retry and the ping. */
  readonly #clock: Clock;

  constructor(url: string, protocols: Protocols, factory: SocketFactory, on: ConnectionEvents, clock: Clock) {
    this.#url = url;
    this.#protocols = protocols;
    this.#factory = factory;
    this.#on = on;
    this.#clock = clock;
  }

  start(): void {
    if (this.#stopped || this.#socket !== null || this.#acquiring) return;
    this.#clock.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const p = this.#protocols;
    // Link: synchronous, as the socket opened before chat mode existed.
    if (Array.isArray(p)) return this.#connect(p);
    // Chat only (build-lib.ts CHAT_ONLY: shell.js drops it): the subprotocols of a fresh view session.
    CHAT: {
      this.#acquiring = true;
      p().then(
        (protocols) => {
          this.#acquiring = false;
          if (!this.#stopped) this.#connect(protocols);
        },
        () => {
          this.#acquiring = false;
          if (!this.#stopped) this.#retry();
        },
      );
    }
  }

  #connect(protocols: string[]): void {
    let socket: SocketLike | null = null;
    const current = (): boolean => socket !== null && socket === this.#socket;
    socket = this.#factory(this.#url, protocols, {
      open: () => {
        if (!current()) return;
        this.#isOpen = true;
        this.#ping();
        this.#on.open();
      },
      message: (data) => {
        if (!current() || data === PONG) return;
        const msg = parseServerMessage(data);
        if (msg !== null) this.#on.message(msg);
      },
      close: (code) => {
        if (!current()) return;
        this.#dropSocket();
        if (this.#stopped) return;
        if (code === WS_CLOSE.bye) {
          this.#stopped = true;
          this.#on.closed();
          return;
        }
        this.#retry();
      },
    });
    this.#socket = socket;
  }

  /** The keepalive: a ping every PING_INTERVAL_MS while the socket is open, each timeout arming the next. */
  #ping(): void {
    this.#pingTimer = this.#clock.setTimeout(() => {
      this.#sendRaw(PING);
      this.#ping();
    }, PING_INTERVAL_MS);
  }

  /** One failed attempt: the next one after the backoff. */
  #retry(): void {
    const clock = this.#clock;
    this.#retryTimer = clock.setTimeout(
      () => this.start(),
      backoffDelay(this.#attempt, () => clock.random()),
    );
    this.#attempt++;
    // After scheduling, so the handler may `park` instead.
    this.#on.down(this.#attempt);
  }

  /** A `welcome` arrived: the link works, so the next drop starts the backoff from the beginning. */
  healthy(): void {
    this.#attempt = 0;
  }

  /** Retry now instead of waiting (the browser came back online, the tab became visible). */
  nudge(): void {
    if (this.#stopped || this.#socket !== null || (this.#retryTimer === undefined && !this.#parked)) return;
    this.#parked = false;
    this.start();
  }

  /** Stop retrying after a drop until the next `nudge`. */
  park(): void {
    if (this.#stopped || this.#socket !== null) return;
    this.#clock.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    this.#parked = true;
  }

  send(msg: ClientMessage): boolean {
    return this.#sendRaw(JSON.stringify(msg));
  }

  /** For good: after `bye`. */
  stop(): void {
    this.#stopped = true;
    this.#clock.clearTimeout(this.#retryTimer);
    this.#retryTimer = undefined;
    const socket = this.#socket;
    this.#dropSocket();
    socket?.close(1000);
  }

  #sendRaw(data: string): boolean {
    if (!this.#isOpen || this.#socket === null) return false;
    try {
      this.#socket.send(data);
      return true;
    } catch {
      return false;
    }
  }

  #dropSocket(): void {
    this.#clock.clearTimeout(this.#pingTimer);
    this.#pingTimer = undefined;
    this.#socket = null;
    this.#isOpen = false;
  }
}
