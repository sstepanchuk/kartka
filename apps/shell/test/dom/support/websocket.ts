// Shared test support (CODEMAP 8): one FakeWebSocket for `new WebSocket(url, protocols)` (conn.ts
// browserSocketFactory), in place of the copies in shell.test.ts, shell-share.test.ts and viewer-built.test.ts.
// Nothing fires by itself: the test opens, answers and drops each socket. `close()` only records, as those copies did.

import type { ClientMessage, ServerMessage } from "@kartka/proto/ws";
import { vi } from "vitest";

type CloseEventLike = { code: number; reason: string; wasClean: boolean };

export class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  /** Every socket made since the last reset, oldest first. */
  static all: FakeWebSocket[] = [];

  static get last(): FakeWebSocket | null {
    return FakeWebSocket.all.at(-1) ?? null;
  }

  static reset(): void {
    FakeWebSocket.all = [];
  }

  readonly url: string;
  readonly protocols: string[];
  readonly sent: string[] = [];
  readyState: number = FakeWebSocket.CONNECTING;
  /** What `close` was called with, if it was. */
  closedWith: { code: number | undefined; reason: string | undefined } | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: CloseEventLike) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string | URL, protocols: string | string[] = []) {
    this.url = String(url);
    this.protocols = typeof protocols === "string" ? [protocols] : [...protocols];
    FakeWebSocket.all.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closedWith = { code, reason };
    this.readyState = FakeWebSocket.CLOSED;
  }

  /** The server accepted: `onopen`. */
  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }

  /** A frame from the server; an object is sent as its JSON. */
  recv(msg: ServerMessage | Record<string, unknown> | string): void {
    this.onmessage?.({ data: typeof msg === "string" ? msg : JSON.stringify(msg) });
  }

  /** The connection ended: `onclose` with `code`. */
  drop(code = 1006, reason = ""): void {
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.({ code, reason, wasClean: code !== 1006 });
  }

  /** The client's messages, without keepalive pings. */
  messages(): ClientMessage[] {
    return this.sent.filter((s) => s !== "ping").map((s) => JSON.parse(s) as ClientMessage);
  }
}

/** Resets the registry and puts FakeWebSocket in place of WebSocket (undo with vi.unstubAllGlobals). */
export function installFakeWebSocket(): typeof FakeWebSocket {
  FakeWebSocket.reset();
  vi.stubGlobal("WebSocket", FakeWebSocket);
  return FakeWebSocket;
}
