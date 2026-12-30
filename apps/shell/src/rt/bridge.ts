// Page side of the bridge (proto bridge.ts): hello to the parent, take one port from the parent only, then
// JSON-RPC over that port. The port message tells the mode: only the chat viewer sends a `base` (9.7 step 7), and
// only a shell or viewer that supports navigation inside a card sends `nav` (9.12).

import {
  BRIDGE_VERSION,
  type BridgeHello,
  type BridgeMethod,
  type BridgeMethods,
  type DbSnapshotParams,
  type PageToShell,
  type StorageChangedParams,
} from "@kartka/proto/bridge";
import { isNavHash, isNavKey } from "@kartka/proto/guards";
import {
  NAV_PROBE_PX_MAX,
  NAV_ROW_RE,
  NAV_TOP_MAX,
  NAV_VERSION,
  type NavPortInfo,
  type NavProbeParams,
  type NavStateParams,
} from "@kartka/proto/nav";
import { isPlainObject } from "@kartka/proto/json";
import { portBase } from "./boot.ts";
import { KartkaError, fromRpcError, rejectWith } from "./errors.ts";

/** How long a framed page waits for the shell's port before it runs without data. */
export const HANDSHAKE_TIMEOUT_MS = 10_000;

type Call = { resolve: (v: unknown) => void; reject: (e: KartkaError) => void };

/**
 * The `nav` of a port message when it has this rt's version, else null. The parent that handed over the port is the
 * shell, so rt checks only what it builds a URL or a key from: `i`, `h` and `e`. nav.ts checks `z` before use. `go`
 * (9.13) and `title` (decision 129) stay only as `true`; `hit` only as a row (NAV_ROW_RE) in an `at` with no `e` and no `pos`; `top` only as an
 * integer from 1 to NAV_TOP_MAX.
 */
function navInfo(v: unknown): NavPortInfo | null {
  const at = isPlainObject(v) && v["v"] === NAV_VERSION ? v["at"] : null;
  if (!isPlainObject(at)) return null;
  const { i, e, h } = at;
  const ok = Number.isSafeInteger(i) && (i as number) >= 0 && (e === undefined || isNavKey(e)) && isNavHash(h);
  if (!ok) return null;
  const hit = at["hit"];
  if (
    hit !== undefined &&
    !(typeof hit === "string" && NAV_ROW_RE.test(hit) && e === undefined && at["pos"] === undefined)
  )
    delete at["hit"];
  const info: NavPortInfo = { v: NAV_VERSION, at: at as NavPortInfo["at"] };
  const o = v as Record<string, unknown>;
  if (o["go"] === true) info.go = true;
  if (o["title"] === true) info.title = true;
  const top = o["top"];
  if (Number.isSafeInteger(top) && (top as number) > 0 && (top as number) <= NAV_TOP_MAX) info.top = top as number;
  return info;
}

/** The px of a `nav.probe`: a number from 0 to NAV_PROBE_PX_MAX (NaN fails both tests). */
const px = (v: unknown): boolean => typeof v === "number" && v >= 0 && v <= NAV_PROBE_PX_MAX;

/** `nav.probe` params of exactly `n`, `x`, `y`, `w` and `h`, each in its range; else null. */
export function probeOf(p: unknown): NavProbeParams | null {
  if (!isPlainObject(p) || Object.keys(p).sort().join() !== "h,n,w,x,y") return null;
  const n = p["n"];
  return Number.isSafeInteger(n) && (n as number) >= 0 && px(p["x"]) && px(p["y"]) && px(p["w"]) && px(p["h"])
    ? (p as NavProbeParams)
    : null;
}

export class Bridge {
  /** True once the port is in, false when there is no shell (top level, or no answer in time). */
  readonly ready: Promise<boolean>;
  onSnapshot: (p: DbSnapshotParams) => void = () => {};
  /**
   * Runs when the port arrives, before calls queued until then go out: the runtime picks its chat behaviour here.
   * `nav` is null unless the shell or viewer supports navigation inside a card (9.12).
   */
  onPort: (base: string | null, nav: NavPortInfo | null) => void = () => {};
  /** `nav.state` from the shell (9.12). */
  onNavState: (p: NavStateParams) => void = () => {};
  /** `ui.scroll` from the chat viewer (Q67). */
  onScroll: (enabled: boolean) => void = () => {};
  /** `nav.probe` from the shell (9.13 item 5), checked. */
  onProbe: (p: NavProbeParams) => void = () => {};
  /** `storage.changed` from the shell (B24): an area and a map of changes; storage.ts checks each value. */
  onStorage: (p: StorageChangedParams) => void = () => {};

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

  call<M extends BridgeMethod>(method: M, params?: BridgeMethods[M]["params"]): Promise<BridgeMethods[M]["result"]> {
    if (this.none) return rejectWith("offline");
    const id = this.nextId++;
    // No `params` key at all when there are none: the shell's validator rejects unknown shapes.
    const msg = (
      params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params }
    ) as PageToShell;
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

  /** Fire and forget: link.open, ui.resize, nav.*, ui.pos. */
  send<M extends BridgeMethod>(method: M, params: BridgeMethods[M]["params"]): void {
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
    this.onPort(this.portBase, navInfo(d["nav"]));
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

  /**
   * One message from the shell, parsed once: an answer to a call, or a notification whose params pass its method's
   * check here (the handlers then read the values they use: nav.ts the fragment and the zoom of a nav.state).
   */
  private receive(m: unknown): void {
    if (!isPlainObject(m)) return;
    const { id, method, params: p } = m;
    if (typeof id === "number") {
      const c = this.calls.get(id);
      if (c === undefined) return;
      this.calls.delete(id);
      if ("error" in m) c.reject(fromRpcError(m["error"]));
      else c.resolve(m["result"]);
    } else if (!isPlainObject(p)) {
      // no notification without params
    } else if (method === "db.snapshot") {
      this.onSnapshot(p as DbSnapshotParams);
    } else if (method === "ui.scroll") {
      if (typeof p["enabled"] === "boolean") this.onScroll(p["enabled"]);
    } else if (method === "nav.state") {
      if (typeof p["e"] === "string" && Number.isSafeInteger(p["i"])) this.onNavState(p as NavStateParams);
    } else if (method === "nav.probe") {
      const q = probeOf(p);
      if (q !== null) this.onProbe(q);
    } else if (method === "storage.changed") {
      if ((p["area"] === "local" || p["area"] === "session") && isPlainObject(p["changes"]))
        this.onStorage(p as StorageChangedParams);
    }
  }
}
