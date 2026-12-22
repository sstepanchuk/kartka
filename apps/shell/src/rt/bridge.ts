// Page side of the bridge (proto bridge.ts): hello to the parent, take one port from the parent only, then
// JSON-RPC over that port. The port message tells the mode: only the chat viewer sends a `base` (9.7 step 7).

import {
  BRIDGE_VERSION,
  type BridgeHello,
  type BridgeMethod,
  type BridgeParams,
  type BridgeResult,
  type DbSnapshotParams,
  type PageToShell,
} from "@kartka/proto/bridge";
import { isPlainObject } from "@kartka/proto/guards";
import { portBase } from "./base.ts";
import { KartkaError, fromRpcError } from "./errors.ts";

/** How long a framed page waits for the shell's port before it runs without data. */
export const HANDSHAKE_TIMEOUT_MS = 10_000;

type Call = { resolve: (v: unknown) => void; reject: (e: KartkaError) => void };

export class Bridge {
  /** True once the port is in, false when there is no shell (top level, or no answer in time). */
  readonly ready: Promise<boolean>;
  onSnapshot: (p: DbSnapshotParams) => void = () => {};
  /** Runs when the port arrives, before calls queued until then go out: the runtime picks its chat behaviour here. */
  onPort: (base: string | null) => void = () => {};
  /** `ui.scroll` from the chat viewer (Q67). */
  onScroll: (enabled: boolean) => void = () => {};

  private port: MessagePort | null = null;
  private portBase: string | null = null;
  private none = false;
  private queue: PageToShell[] = [];
  private calls = new Map<number, Call>();
  private nextId = 1;
  private settle!: (ok: boolean) => void;
  private timer = 0;
  private onWindowMessage = (e: MessageEvent): void => this.accept(e);

  private readonly parent: Window | null;

  constructor(parent: Window | null, timeoutMs = HANDSHAKE_TIMEOUT_MS) {
    this.parent = parent;
    this.ready = new Promise((r) => (this.settle = r));
    if (parent === null) {
      this.giveUp();
      return;
    }
    window.addEventListener("message", this.onWindowMessage);
    this.timer = setTimeout(() => this.giveUp(), timeoutMs);
    const hello: BridgeHello = { kartka: "hello", v: BRIDGE_VERSION };
    // "*": the page cannot know the shell's origin, and the hello carries nothing secret (bridge.ts).
    parent.postMessage(hello, "*");
  }

  call<M extends BridgeMethod>(method: M, params?: BridgeParams<M>): Promise<BridgeResult<M>> {
    if (this.none) return Promise.reject(new KartkaError("offline"));
    const id = this.nextId++;
    // No `params` key at all when there are none: the shell's validator rejects unknown shapes.
    const msg = (params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params }) as PageToShell;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve: resolve as (v: unknown) => void, reject });
      if (this.port !== null) this.port.postMessage(msg);
      else this.queue.push(msg);
    });
  }

  /** The content base from the chat viewer's port message (valid shape only); null by link. */
  get base(): string | null {
    return this.portBase;
  }

  /** Drops calls of `method` still waiting for the port; fire-and-forget only, so they settle with null. */
  unqueue(method: BridgeMethod): void {
    const keep: PageToShell[] = [];
    for (const msg of this.queue) {
      if (msg.method !== method) {
        keep.push(msg);
        continue;
      }
      // rt numbers its own calls.
      const id = msg.id as number;
      this.calls.get(id)?.resolve(null);
      this.calls.delete(id);
    }
    this.queue = keep;
  }

  /** Fire and forget: link.open, ui.resize. */
  send<M extends BridgeMethod>(method: M, params: BridgeParams<M>): void {
    this.call(method, params).catch(() => {});
  }

  stop(): void {
    window.removeEventListener("message", this.onWindowMessage);
    clearTimeout(this.timer);
    this.port?.close();
  }

  private accept(e: MessageEvent): void {
    // Only the parent may hand over the port, and only once; the page's own hello can echo back at top level.
    if (this.port !== null || this.none || e.source !== this.parent) return;
    const d: unknown = e.data;
    const port = e.ports[0];
    if (!isPlainObject(d) || d["kartka"] !== "port" || d["v"] !== BRIDGE_VERSION || port === undefined) return;
    window.removeEventListener("message", this.onWindowMessage);
    clearTimeout(this.timer);
    this.port = port;
    this.portBase = portBase(d["base"]);
    this.onPort(this.portBase);
    port.onmessage = (m) => this.receive(m.data);
    for (const msg of this.queue) port.postMessage(msg);
    this.queue = [];
    this.settle(true);
  }

  private giveUp(): void {
    if (this.port !== null) return;
    window.removeEventListener("message", this.onWindowMessage);
    this.none = true;
    for (const c of this.calls.values()) c.reject(new KartkaError("offline"));
    this.calls.clear();
    this.queue = [];
    this.settle(false);
  }

  private receive(m: unknown): void {
    if (!isPlainObject(m)) return;
    const id = m["id"];
    if (typeof id === "number") {
      const c = this.calls.get(id);
      if (c === undefined) return;
      this.calls.delete(id);
      if ("error" in m) c.reject(fromRpcError(m["error"]));
      else c.resolve(m["result"]);
    } else if (m["method"] === "db.snapshot" && isPlainObject(m["params"])) {
      this.onSnapshot(m["params"] as DbSnapshotParams);
    } else if (m["method"] === "ui.scroll" && isPlainObject(m["params"]) && typeof m["params"]["enabled"] === "boolean") {
      this.onScroll(m["params"]["enabled"]);
    }
  }
}
