// A fake shell for rt's navigation tests (rt-nav, rt-nav-chat, rt-zoom): a port pair that answers rt's calls, the
// port message with or without `nav`, and DOM helpers. A .test.ts import would run its suites twice, so they live here.
import { BRIDGE_VERSION } from "@kartka/proto/bridge";
import { NAV_VERSION, type NavStart } from "@kartka/proto/nav";
import { vi } from "vitest";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";

// Test boundary: requests are structured clones from rt, read field by field in assertions.
export type Req = { jsonrpc: "2.0"; id: number; method: string; params?: any };

class FakePort {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  peer: FakePort | null = null;
  postMessage(data: unknown): void {
    const peer = this.peer;
    if (peer === null) return;
    const copy = structuredClone(data);
    void Promise.resolve().then(() => peer.onmessage?.({ data: copy }));
  }
  start(): void {}
  close(): void {}
}

export const tick = async (n = 10): Promise<void> => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

/** One macrotask (rt decides Esc and starts a new frame in one), then the port's microtasks. */
export const task = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 0));
  await tick();
};

type Opts = {
  /** The port's `nav`; null: none (an old shell or viewer). Default: version 1 at `at`. */
  nav?: unknown;
  at?: Partial<NavStart>;
  /** The chat viewer's base. */
  base?: string;
  /** Answers to nav.push, in order; default: pushed, one entry up each time. */
  pushes?: { pushed: boolean; i: number }[];
  /** Methods the test answers itself. */
  manual?: string[];
};

function shellPair(o: Opts) {
  const page = new FakePort();
  const shell = new FakePort();
  page.peer = shell;
  shell.peer = page;
  const reqs: Req[] = [];
  let i = o.at?.i ?? 0;
  const reply = (id: number, result: unknown): void => shell.postMessage({ jsonrpc: "2.0", id, result });
  const auto: Record<string, () => unknown> = {
    me: () => ({ level: "data", person: "Alice" }),
    "storage.set": () => null,
    "ui.resize": () => null,
    "link.open": () => null,
    "nav.push": () => o.pushes?.shift() ?? { pushed: true, i: ++i },
    "nav.replace": () => null,
    "nav.step": () => null,
    "nav.ready": () => null,
    "ui.pos": () => null,
    "ui.title": () => null,
    "ui.share": () => "opened",
    "ui.canShare": () => true,
  };
  shell.onmessage = ({ data }) => {
    const r = data as Req;
    reqs.push(r);
    const a = o.manual?.includes(r.method) ? undefined : auto[r.method];
    if (a !== undefined) reply(r.id, a());
  };
  const notify = (method: string, params: unknown): void => shell.postMessage({ jsonrpc: "2.0", method, params });
  /** A JSON-RPC error answer, as an older shell gives to a method it does not know (-32601). */
  const fail = (id: number, code: number): void =>
    shell.postMessage({ jsonrpc: "2.0", id, error: { code, message: "no" } });
  const all = (m: string): Req[] => reqs.filter((r) => r.method === m);
  const nav = (): Req[] => reqs.filter((r) => r.method.startsWith("nav.") || r.method === "ui.pos");
  return { page, reqs, reply, notify, fail, all, nav };
}

let runtimes: Runtime[] = [];

/** rt in a frame. The port goes out at once unless `later`; then call `deliver`. */
export function connect(o: Opts = {}, later = false) {
  const parent = { postMessage: vi.fn() };
  const rt = startRuntime(parent as unknown as Window, 60_000);
  runtimes.push(rt);
  const s = shellPair(o);
  const port: Record<string, unknown> = { kartka: "port", v: BRIDGE_VERSION };
  if (o.base !== undefined) port["base"] = o.base;
  if (o.nav !== null) port["nav"] = o.nav ?? { v: NAV_VERSION, at: { i: 0, h: "", ...o.at } };
  const deliver = (): void => {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: port,
        source: parent as unknown as Window,
        ports: [s.page as unknown as MessagePort],
      }),
    );
  };
  if (!later) deliver();
  return { ...s, rt, deliver, parent };
}

/** Stops every runtime `connect` started: the prototypes and listeners go back to native. */
export function stopAll(): void {
  for (const rt of runtimes) rt.stop();
  runtimes = [];
}

export function link(href: string, attrs: Record<string, string> = {}): HTMLAnchorElement {
  const a = document.createElement("a");
  a.setAttribute("href", href);
  for (const [k, v] of Object.entries(attrs)) a.setAttribute(k, v);
  a.textContent = "go";
  document.body.append(a);
  return a;
}

/**
 * Clicks and tells whether anything before the end of the dispatch prevented the default. A last listener then
 * prevents it, so happy-dom never navigates the test window away. It goes on window during the dispatch, from the
 * capture phase, so that it comes after the one that rt adds there for an outside link (links.ts).
 */
export function click(el: Element, init: MouseEventInit = {}): boolean {
  let prevented = false;
  const last = (e: Event): void => {
    prevented = e.defaultPrevented;
    e.preventDefault();
  };
  const add = (): void => addEventListener("click", last);
  addEventListener("click", add, { capture: true });
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, button: 0, ...init }));
  removeEventListener("click", add, { capture: true });
  removeEventListener("click", last);
  return prevented;
}

export function esc(target: EventTarget = document.body, init: KeyboardEventInit = {}): KeyboardEvent {
  const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(e);
  return e;
}

/** popstate and hashchange from now on. */
export function events(): { type: string; state?: unknown }[] {
  const seen: { type: string; state?: unknown }[] = [];
  const off = new AbortController();
  addEventListener("popstate", (e) => seen.push({ type: "popstate", state: e.state }), { signal: off.signal });
  addEventListener("hashchange", () => seen.push({ type: "hashchange" }), { signal: off.signal });
  stops.push(() => off.abort());
  return seen;
}
const stops: (() => void)[] = [];
export function stopEvents(): void {
  for (const s of stops.splice(0)) s();
}

/** The exact keys of a message's params. */
export const keys = (r: Req | undefined): string[] => Object.keys(r?.params ?? {}).sort();
