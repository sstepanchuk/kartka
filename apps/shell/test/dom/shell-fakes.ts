// Fakes for the shell's injected dependencies: socket, frame, message channel. Not a test file itself.
import type {
  BridgeNotificationName,
  BridgeNotifications,
  BridgeResponse,
  PageToShell,
  ShellToPage,
} from "@kartka/proto/bridge";
import type { ArtifactId } from "@kartka/proto/ids";
import type { ClientMessage, ServerMessage, WelcomeMessage } from "@kartka/proto/ws";
import { vi } from "vitest";
import { linkAccess } from "../../src/client/access.ts";
import type { CardState } from "../../src/client/card-state.ts";
import type { ShellDeps } from "../../src/client/hooks.ts";
import type { Clock } from "../../src/client/clock.ts";
import { Shell } from "../../src/client/shell.ts";
import { type FrameHandle, type FrameWindow } from "../../src/client/frames.ts";
import type { SocketHandlers, SocketLike } from "../../src/client/conn.ts";
import { MemoryHistory, Navigator } from "../../src/shell/nav.ts";

export const ID = "abc123def456" as ArtifactId;
export const TOKEN = "Ab3_x-Z9.SECRETSECRETSECRETSECR";
export const CONTENT = "https://u.test";
export const HOUR = 60 * 60 * 1000;

export class FakeSocket implements SocketLike {
  readonly url: string;
  readonly protocols: string[];
  readonly on: SocketHandlers;
  readonly sent: string[] = [];
  closedWith: number | undefined;

  constructor(url: string, protocols: string[], on: SocketHandlers) {
    this.url = url;
    this.protocols = protocols;
    this.on = on;
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number): void {
    this.closedWith = code ?? 1005;
  }

  /** Client messages, without keepalive pings. */
  messages(): ClientMessage[] {
    return this.sent.filter((s) => s !== "ping").map((s) => JSON.parse(s) as ClientMessage);
  }

  recv(msg: ServerMessage): void {
    this.on.message(JSON.stringify(msg));
  }

  drop(code = 1006): void {
    this.on.close(code);
  }
}

class FakeWindow implements FrameWindow {
  readonly posted: { message: unknown; transfer: Transferable[] }[] = [];

  postMessage(message: unknown, _targetOrigin: string, transfer: Transferable[]): void {
    this.posted.push({ message, transfer });
  }
}

export class FakeFrame implements FrameHandle {
  readonly src: string;
  readonly name: string;
  readonly window = new FakeWindow();
  removed = false;
  /** Mounted with `wait` (9.12) and not yet revealed. */
  waiting: boolean;

  constructor(src: string, name = "", wait = false) {
    this.src = src;
    this.name = name;
    this.waiting = wait;
  }

  remove(): void {
    this.removed = true;
  }

  reveal(): void {
    this.waiting = false;
  }
}

/**
 * In-memory MessageChannel: delivers by reference on a microtask. happy-dom's Blob does not survive Node's
 * structured clone, and upload tests need a Blob on the shell's side.
 */
class FakePort {
  other: FakePort | null = null;
  closed = false;
  onmessage: ((e: { data: unknown }) => void) | null = null;

  postMessage(data: unknown): void {
    const target = this.other;
    if (this.closed || target === null) return;
    queueMicrotask(() => {
      if (!target.closed) target.onmessage?.({ data });
    });
  }

  close(): void {
    this.closed = true;
  }
}

export class FakeMessageChannel {
  readonly port1 = new FakePort();
  readonly port2 = new FakePort();

  constructor() {
    this.port1.other = this.port2;
    this.port2.other = this.port1;
  }
}

/** Lets queued microtasks (port delivery, promise chains) run. */
export async function tick(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

export function welcome(over: Partial<WelcomeMessage> = {}): WelcomeMessage {
  return {
    t: "welcome",
    level: "data",
    person: "Alice",
    version: 1,
    rev: "v1-aaaaaaaa" as WelcomeMessage["rev"],
    ct: "ct1",
    ctExp: Date.now() + 24 * HOUR,
    seq: 5,
    docs: [{ path: "tasks/t1", id: "t1", data: { title: "Bread", done: false, at: 1 }, v: 2, seq: 5 }],
    ...over,
  };
}

/** The page's end of the bridge. */
export class Page {
  readonly port: FakePort;
  readonly received: ShellToPage[] = [];
  private nextId = 1;

  constructor(port: FakePort) {
    this.port = port;
    port.onmessage = (e) => this.received.push(e.data as ShellToPage);
  }

  /** Sends a raw message and waits for the response with its id (or any failure with id null). */
  async raw(message: unknown, id: unknown = (message as { id?: unknown }).id): Promise<BridgeResponse> {
    const before = this.received.length;
    this.port.postMessage(message);
    for (let i = 0; i < 50; i++) {
      await tick(2);
      const hit = this.received
        .slice(before)
        .find((m): m is BridgeResponse => "id" in m && (m.id === id || m.id === null));
      if (hit) return hit;
    }
    throw new Error("no response");
  }

  call(method: string, params?: unknown): Promise<BridgeResponse> {
    const id = this.nextId++;
    const msg = params === undefined ? { jsonrpc: "2.0", id, method } : { jsonrpc: "2.0", id, method, params };
    return this.raw(msg as PageToShell, id);
  }

  /** Starts a call without waiting (for writes that resolve on a later ack). */
  send(method: string, params?: unknown): number {
    const id = this.nextId++;
    this.port.postMessage({ jsonrpc: "2.0", id, method, params });
    return id;
  }

  response(id: number): BridgeResponse | undefined {
    return this.received.find((m): m is BridgeResponse => "id" in m && m.id === id);
  }

  notifications<N extends BridgeNotificationName>(method: N): BridgeNotifications[N][] {
    return this.received
      .filter((m) => "method" in m && m.method === method)
      .map((m) => (m as unknown as { params: BridgeNotifications[N] }).params);
  }
}

/**
 * What a card said, once per state (client/card-state.ts): its kind (`connecting`, `live`, `offline`, `failing`,
 * `unloadable`), or an end with the screen it shows, `<end>:<screen>` (`gone` "This link doesn't work", the owner's
 * `session` with Sign in again, `member` with Open as member; decisions 118, 119).
 */
export type Said = string;

/** A card's state as a Said (the deck's report too: it passes its cards' states on). */
export function said(s: CardState): Said {
  return s.kind === "ended" ? `${s.end}:${s.screen}` : s.kind;
}

export type Harness = {
  shell: Shell;
  sockets: FakeSocket[];
  frames: FakeFrame[];
  /** What the card said, in order (Said). */
  states: Said[];
  /** The device's localStorage (shared by the harnesses of one browser) and this tab's sessionStorage memory. */
  storage: Map<string, string>;
  session: Map<string, string>;
  opened: string[];
  fetch: ReturnType<typeof vi.fn<ShellDeps["fetch"]>>;
  setVisible(v: boolean): void;
  socket(): FakeSocket;
  frame(): FakeFrame;
  /** Opens the current socket and answers its hello with `welcome`. */
  connect(w?: Partial<WelcomeMessage>): FakeSocket;
  /** Handshake from the current frame; returns the page end. */
  handshake(): Page;
};

/**
 * A memory stack that also says where it is, for the tests: `index` and `length`, as a browser's would be (the
 * navigator reads neither). A step past either end changes nothing, as in MemoryHistory.
 */
export class IndexedHistory extends MemoryHistory {
  index = 0;
  length = 1;
  override pushState(state: unknown): void {
    super.pushState(state);
    this.length = ++this.index + 1;
  }
  override go(delta: number): void {
    const to = this.index + delta;
    if (to >= 0 && to < this.length) this.index = to;
    super.go(delta);
  }
}

/** A card's navigator over a memory stack, as the hosts give one (9.12): no deck, no activation. */
function memoryNav(card: ArtifactId = ID, history = new MemoryHistory()): Navigator {
  return new Navigator({
    card,
    history,
    clock: () => Date.now(),
    activation: () => false,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  });
}

/**
 * A clock on the fake timers: they move Date, so pacing and coalescing windows follow them. `random` is 1, so a retry
 * waits its whole backoff.
 */
export function fakeClock(): Clock {
  return {
    now: () => Date.now(),
    mono: () => Date.now(),
    random: () => 1,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  };
}

/**
 * The tabs of one browser, by its localStorage: a write by one tab reaches the `watchStorage` of the others, in a
 * later microtask, as the browser's `storage` event reaches other documents and never the writer.
 */
const TABS = new WeakMap<Map<string, string>, Set<Set<(key: string | null) => void>>>();

/**
 * `storage`: the device's localStorage; pass one Map to two harnesses for two tabs of one browser. `token`: the link
 * or owner token of the card's address (linkAccess). The card gets a navigator over a memory stack (`memoryNav`) and
 * inert hooks unless `over` gives its own.
 */
export function harness(
  { token = TOKEN, ...over }: Partial<ShellDeps> & { token?: string } = {},
  storage = new Map<string, string>(),
): Harness {
  const sockets: FakeSocket[] = [];
  const frames: FakeFrame[] = [];
  const states: Said[] = [];
  const opened: string[] = [];
  let visible = true;
  const fetch = vi.fn<ShellDeps["fetch"]>();
  const session = new Map<string, string>();
  const watchers = new Set<(key: string | null) => void>();
  const tabs = TABS.get(storage) ?? new Set();
  TABS.set(storage, tabs.add(watchers));
  const shell = new Shell({
    id: ID,
    access: linkAccess(token),
    wsUrl: `wss://kartka.test/ws/${ID}`,
    contentBase: CONTENT,
    uploadUrl: `/api/${ID}/files`,
    socket: (url, protocols, on) => {
      const s = new FakeSocket(url, protocols, on);
      sockets.push(s);
      return s;
    },
    mountFrame: (src, name, opts) => {
      const f = new FakeFrame(src, name, opts?.wait === true);
      frames.push(f);
      return f;
    },
    onState: (s) => void states.push(said(s)),
    storage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => {
        storage.set(k, v);
        for (const other of tabs) if (other !== watchers) for (const w of other) queueMicrotask(() => w(k));
      },
    },
    session: { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => void session.set(k, v) },
    watchStorage: (changed) => {
      watchers.add(changed);
      return () => watchers.delete(changed);
    },
    fetch,
    openWindow: (u) => void opened.push(u),
    visible: () => visible,
    clock: fakeClock(),
    nav: memoryNav(),
    go: () => {},
    welcome: () => {},
    shown: () => {},
    top: () => 0,
    ...over,
  });
  const h: Harness = {
    shell,
    sockets,
    frames,
    states,
    storage,
    session,
    opened,
    fetch,
    setVisible: (v) => {
      visible = v;
    },
    socket: () => {
      const s = sockets.at(-1);
      if (!s) throw new Error("no socket");
      return s;
    },
    frame: () => {
      const f = frames.at(-1);
      if (!f) throw new Error("no frame");
      return f;
    },
    connect: (w = {}) => {
      const s = h.socket();
      s.on.open();
      s.recv(welcome(w));
      return s;
    },
    handshake: () => {
      const f = h.frame();
      shell.onWindowMessage({ source: f.window, data: { kartka: "hello", v: 1 } });
      const port = f.window.posted.at(-1)?.transfer[0] as unknown as FakePort | undefined;
      if (!port) throw new Error("no port");
      return new Page(port);
    },
  };
  return h;
}
