// Sockets through the domain's /ws, every message queued from the start so none is missed between awaits.

import { isObj, type Json } from "./expect.ts";

export class Sock {
  readonly messages: Json[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly ws: WebSocket;
  private waiters: (() => void)[] = [];
  /** The deadline of one wait, in ms. */
  private readonly timeout: number;

  private constructor(ws: WebSocket, timeout: number) {
    this.ws = ws;
    this.timeout = timeout;
    ws.addEventListener("message", (e) => {
      try {
        const msg: unknown = JSON.parse(String(e.data));
        if (isObj(msg)) this.messages.push(msg);
      } catch {
        this.messages.push({ t: "unparsable" });
      }
      this.wake();
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.wake();
    });
  }

  /** The token rides in Sec-WebSocket-Protocol as ["kartka.v1", token], as the shell sends it (5.4). */
  static open(url: string, token: string, timeout: number): Promise<Sock> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, ["kartka.v1", token]);
      const sock = new Sock(ws, timeout);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`no open within ${timeout} ms`));
      }, timeout);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(sock);
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        // The upgrade was refused (a token of no path shape gives 401, a bad id 404; a bad link token gets a 101 and
        // `bye`, decision 119) or the network failed; browsers say 1006.
        reject(new Error("socket failed before open (refused upgrade or network error)"));
      });
    });
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  private async waitFor<T>(what: string, poll: () => T | undefined, allowClosed = false): Promise<T> {
    const deadline = Date.now() + this.timeout;
    for (;;) {
      const hit = poll();
      if (hit !== undefined) return hit;
      if (this.closed && !allowClosed) throw new Error(`socket closed (${this.closed.code}) while waiting for ${what}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }

  send(msg: Json): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** The first queued message of type `t`, removed from the queue. */
  next(t: string): Promise<Json> {
    return this.waitFor(
      `"${t}"`,
      () => {
        const i = this.messages.findIndex((m) => m["t"] === t);
        return i < 0 ? undefined : this.messages.splice(i, 1)[0];
      },
      t === "bye",
    );
  }

  waitClosed(): Promise<{ code: number; reason: string }> {
    return this.waitFor("close", () => this.closed ?? undefined, true);
  }

  close(): void {
    if (this.closed === null && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000);
  }
}
