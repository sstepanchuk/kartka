// Navigation inside a card in the link shell (ARCHITECTURE 9.12, MODULES 16.3): the Shell with a navigator over a
// memory history that stands in for the top document's. Frames are fakes first (what the shell mounts, waits for and
// removes), then the real rt runs as the page over one bridge (a push, Back, a new version that brings the view and
// the position back), and the two version-skew cases.
import { NAV_REVEAL_MAX_MS, NAV_VERSION, type NavStateParams, type ShellToPage } from "@kartka/proto/bridge";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startRuntime, type Runtime } from "../../src/rt/runtime.ts";
import { WS_CLOSE, WS_SUBPROTOCOL } from "@kartka/proto/ws";
import { parseLocation, tokenExpiry } from "../../src/paths.ts";
import { MemoryHistory, Navigator, windowHistory, type HistoryLike, type NavEntry } from "../../src/shell/nav.ts";
import { CONTENT, FakeMessageChannel, harness, HOUR, ID, tick, TOKEN, type Harness, type Page } from "./shell-fakes.ts";

const NOW = Date.UTC(2026, 11, 23, 12);
const REV2 = "v2-bbbbbbbb";
const BASE1 = `${CONTENT}/${ID}/ct1/v1-aaaaaaaa/`;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
});

let runtimes: Runtime[] = [];
afterEach(() => {
  for (const r of runtimes) r.stop();
  runtimes = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  history.replaceState(null, "", "/");
  document.body.innerHTML = "";
});

/** A memory history with a fragment in the address at start. */
class TopHistory extends MemoryHistory {
  override readonly hash: string;
  constructor(hash = "") {
    super();
    this.hash = hash;
  }
}

function navFor(top: HistoryLike, active = () => true): Navigator {
  return new Navigator({
    card: ID,
    history: top,
    clock: () => Date.now(),
    activation: active,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  });
}

/** A started shell with a navigator over `top`, connected; the first frame is mounted. */
function linked(top: MemoryHistory = new TopHistory()) {
  const nav = navFor(top);
  const h = harness({ nav });
  h.shell.start();
  const s = h.connect();
  return { h, s, nav, top };
}

function portOf(h: Harness): Record<string, unknown> {
  const msg = h.frame().window.posted.at(-1)?.message;
  if (msg === undefined) throw new Error("no port message");
  return msg as Record<string, unknown>;
}

function reload(h: Harness, rev = REV2, ct = "ct2"): void {
  h.socket().recv({ t: "reload", version: 2, rev: rev as never, ct, ctExp: NOW + 24 * HOUR });
}

function navStates(page: Page): NavStateParams[] {
  return page.notifications("nav.state");
}

describe("the shell with a navigator, fake frames", () => {
  it("a first open: the frame at index.html plus the address's fragment, and nav in the port message", () => {
    const { h, top } = linked(new TopHistory("#photo-2"));
    expect(h.frame().src).toBe(`${BASE1}index.html#photo-2`);
    expect(h.frame().waiting).toBe(false);
    expect(top.state).toEqual({ kartka: NAV_VERSION, c: ID, i: 0, h: "#photo-2" });
    h.handshake();
    expect(portOf(h)).toEqual({ kartka: "port", v: 1, nav: { v: NAV_VERSION, at: { i: 0, h: "#photo-2" } } });
  });

  it("without a navigator the nav calls change nothing, and the port message has no nav", async () => {
    const h = harness();
    h.shell.start();
    h.connect();
    const page = h.handshake();
    expect(portOf(h)).toEqual({ kartka: "port", v: 1 });
    expect(await page.call("nav.push", { kind: "view", e: "a.1", h: "#x" })).toMatchObject({ result: { pushed: false, i: 0 } });
    for (const [m, p] of [
      ["nav.replace", { kind: "view", e: "a.1", h: "" }],
      ["nav.step", { n: -1 }],
      ["ui.pos", { y: 3 }],
      ["nav.ready", undefined],
    ] as const) {
      expect(await page.call(m, p), m).toMatchObject({ result: null });
    }
  });

  it("checks params: a state over 16 KB is too_large and changes nothing", async () => {
    const { h, top } = linked();
    const page = h.handshake();
    const r = await page.call("nav.push", { kind: "view", e: "a.1", h: "#x", s: "x".repeat(17_000) });
    expect(r).toMatchObject({ error: { data: { code: "too_large" } } });
    expect(await page.call("nav.step", { n: 0 })).toMatchObject({ error: { data: { code: "invalid" } } });
    expect(top.length).toBe(1);
  });

  it("a push makes a top entry; Back sends the entry below to the page with its position", async () => {
    const { h, top } = linked();
    const page = h.handshake();
    await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
    await page.call("ui.pos", { y: 420, a: "row-9", ay: 8 });
    expect(await page.call("nav.push", { kind: "view", e: "a.2", h: "#photo", s: { photo: 2 } })).toMatchObject({
      result: { pushed: true, i: 1 },
    });
    expect(top.index).toBe(1);
    // The browser's Back.
    top.go(-1);
    await tick();
    expect(navStates(page)).toEqual([{ i: 0, e: "a.1", h: "", pos: { y: 420, a: "row-9", ay: 8 } }]);
    // The page's own Back at the first entry with nothing open does nothing; a step from the page goes through.
    top.go(1);
    await tick();
    expect(await page.call("nav.step", { n: -1 })).toMatchObject({ result: null });
    expect(top.index).toBe(0);
  });

  it("a new version: the new frame waits on top of the old one with the entry in `at`, and shows at nav.ready", async () => {
    const { h, top } = linked();
    const page = h.handshake();
    await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
    await page.call("nav.push", { kind: "view", e: "a.2", h: "#photo", s: { photo: 2 } });
    await page.call("ui.pos", { y: 1200, a: "row-30", ay: -4 });
    reload(h);
    expect(h.frames).toHaveLength(2);
    const [old, next] = h.frames;
    expect(next?.src).toBe(`${CONTENT}/${ID}/ct2/${REV2}/index.html#photo`);
    expect([old?.removed, next?.waiting]).toEqual([false, true]);
    const fresh = h.handshake();
    expect(portOf(h)).toEqual({
      kartka: "port",
      v: 1,
      nav: { v: NAV_VERSION, at: { i: 1, e: "a.2", h: "#photo", s: { photo: 2 }, pos: { y: 1200, a: "row-30", ay: -4 } } },
    });
    // The old page's port only drains: its nav.ready changes nothing.
    page.send("nav.ready");
    await tick();
    expect(old?.removed).toBe(false);
    await fresh.call("nav.ready");
    expect([old?.removed, next?.waiting, next?.removed]).toEqual([true, false, false]);
    expect(top.index).toBe(1);
  });

  it("an old rt never says nav.ready: the new frame shows after NAV_REVEAL_MAX_MS", () => {
    const { h } = linked();
    h.handshake();
    reload(h);
    const [old, next] = h.frames;
    h.handshake();
    vi.advanceTimersByTime(NAV_REVEAL_MAX_MS - 1);
    expect(old?.removed).toBe(false);
    vi.advanceTimersByTime(1);
    expect([old?.removed, next?.waiting]).toEqual([true, false]);
  });

  it("a second new version during the wait: the frame that never showed goes at once, the one on screen stays", () => {
    const { h } = linked();
    reload(h);
    reload(h, "v3-cccccccc", "ct3");
    const [old, waited, last] = h.frames;
    expect([old?.removed, waited?.removed, last?.waiting]).toEqual([false, true, true]);
    vi.advanceTimersByTime(NAV_REVEAL_MAX_MS);
    expect([old?.removed, last?.waiting]).toEqual([true, false]);
  });

  it("a token refresh rebuilds the frame at the same place", async () => {
    const { h } = linked();
    const page = h.handshake();
    await page.call("ui.pos", { y: 77 });
    // An hour before the token's end: the shell asks for a new one and swaps the frame.
    vi.setSystemTime(NOW + 23 * HOUR + 1);
    h.shell.onVisibilityChange();
    h.socket().recv({ t: "ct", rev: "v1-aaaaaaaa" as never, ct: "ct9", exp: NOW + 48 * HOUR });
    expect(h.frames).toHaveLength(2);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct9/v1-aaaaaaaa/index.html`);
    expect(h.frame().waiting).toBe(true);
    h.handshake();
    expect((portOf(h)["nav"] as { at: unknown }).at).toMatchObject({ i: 0, pos: { y: 77 } });
  });

  it("a link to another file: a new frame for that file and fragment; Back brings index.html back", async () => {
    const { h, top } = linked();
    const page = h.handshake();
    await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
    page.send("nav.push", { kind: "view", e: "a.2", h: "#top", p: "recipes/borsch.html" });
    await tick();
    expect(h.frames).toHaveLength(2);
    expect(h.frame().src).toBe(`${BASE1}recipes/borsch.html#top`);
    expect((top.state as NavEntry).p).toBe("recipes/borsch.html");
    h.handshake();
    expect((portOf(h)["nav"] as { at: unknown }).at).toEqual({ i: 1, e: "a.2", h: "#top" });
    top.go(-1);
    await tick();
    expect(h.frames).toHaveLength(3);
    expect(h.frame().src).toBe(`${BASE1}index.html`);
  });

  it("the end of the link removes both frames during a wait", () => {
    const { h } = linked();
    reload(h);
    h.socket().recv({ t: "bye", reason: "revoked" });
    expect(h.frames.every((f) => f.removed)).toBe(true);
    vi.advanceTimersByTime(NAV_REVEAL_MAX_MS);
  });

  it("a reload of the top page rebuilds the frame from the entry: file, fragment, state, position", async () => {
    const top = new TopHistory();
    const first = linked(top);
    const page = first.h.handshake();
    await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
    // A push of another file: its frame replaces this one, so the answer goes nowhere.
    page.send("nav.push", { kind: "view", e: "a.2", h: "#photo", s: { photo: 4 }, p: "gallery.html" });
    await tick();
    await first.h.handshake().call("ui.pos", { y: 640 });
    // pagehide of the top page.
    first.nav.save();
    first.h.shell.stop();
    // The new document finds its entry in history.state.
    const again = linked(top);
    expect(again.h.frame().src).toBe(`${BASE1}gallery.html#photo`);
    // A first frame with a position to restore waits too.
    expect(again.h.frame().waiting).toBe(true);
    again.h.handshake();
    expect((portOf(again.h)["nav"] as { at: unknown }).at).toEqual({ i: 1, e: "a.2", h: "#photo", s: { photo: 4 }, pos: { y: 640 } });
    // The page's history.forward() right after the reload does nothing: `last` starts at the current entry.
    expect(top.index).toBe(1);
  });
});

describe("a card opened at a follow address (ARCHITECTURE 4.11, 9.12)", () => {
  // /<B>/<A>~<root>/ opens card B through card A. For the shell and its navigator it is card B like any other: the
  // entries carry B's id, every top address keeps the follow path, and a recheck close, a new version and a reload
  // of the top page all come back at the same entry. Synthetic ids and tokens only.
  const FOLLOW = `zzz000000001~${TOKEN}`;
  const PATH = `/${ID}/${FOLLOW}/`;

  it("takes the path, keeps it in every entry's address, and restores after a recheck, a new version and a top reload", async () => {
    expect(parseLocation(PATH)).toEqual({ id: ID, token: FOLLOW });
    history.replaceState(null, "", PATH);
    const nav = navFor(windowHistory(window));
    const h = harness({ token: FOLLOW, nav });
    h.shell.start();
    // The follow token travels in the subprotocol list as any path token (5.4); the shell does not end with "invalid".
    expect(h.socket().protocols).toEqual([WS_SUBPROTOCOL, FOLLOW]);
    h.connect();
    expect(h.frame().src).toBe(`${BASE1}index.html`);
    const page = h.handshake();
    await page.call("nav.replace", { kind: "view", e: "a.1", h: "" });
    await page.call("ui.pos", { y: 300, a: "row-4", ay: 2 });
    expect(await page.call("nav.push", { kind: "view", e: "a.2", h: "#photo", s: { photo: 2 } })).toMatchObject({
      result: { pushed: true, i: 1 },
    });
    expect(location.pathname).toBe(PATH);
    expect(location.hash).toBe("#photo");
    expect(history.state).toMatchObject({ c: ID, i: 1, e: "a.2", h: "#photo", s: { photo: 2 } });

    // The server asks for a new check of the follow (WS_CLOSE.recheck): the shell reconnects, the frame and the
    // entries stay.
    h.socket().drop(WS_CLOSE.recheck);
    vi.advanceTimersByTime(60_000);
    expect(h.sockets).toHaveLength(2);
    expect(h.socket().protocols).toEqual([WS_SUBPROTOCOL, FOLLOW]);
    h.connect();
    expect(h.frames).toHaveLength(1);
    expect(history.state).toMatchObject({ c: ID, i: 1, h: "#photo" });

    // A new version: the new frame starts at the same entry.
    reload(h);
    expect(h.frame().src).toBe(`${CONTENT}/${ID}/ct2/${REV2}/index.html#photo`);
    h.handshake();
    expect((portOf(h)["nav"] as { at: unknown }).at).toMatchObject({ i: 1, e: "a.2", h: "#photo", s: { photo: 2 } });

    // A reload of the top page at the follow address: the new document finds its entry in history.state.
    nav.save();
    h.shell.stop();
    const again = harness({ token: FOLLOW, nav: navFor(windowHistory(window)) });
    again.shell.start();
    again.connect();
    expect(again.frame().src).toBe(`${BASE1}index.html#photo`);
    again.handshake();
    expect((portOf(again)["nav"] as { at: unknown }).at).toMatchObject({ i: 1, e: "a.2", h: "#photo", s: { photo: 2 } });
    expect(location.pathname).toBe(PATH);
    again.shell.stop();
  });

  it("an owner root works the same: the shell starts at the follow path, and tokenExpiry reads the root's exp", () => {
    const exp = Math.floor(NOW / 1000) + 3600;
    const owner = `zzz000000001~oAb3_x-Z9.${exp}.SECRETSECRETSECRETSECR`;
    const path = `/${ID}/${owner}/`;
    expect(parseLocation(path)).toEqual({ id: ID, token: owner });
    expect(tokenExpiry(owner)).toBe(exp * 1000);
    history.replaceState(null, "", path);
    const h = harness({ token: owner, nav: navFor(windowHistory(window)) });
    h.shell.start();
    expect(h.socket().protocols).toEqual([WS_SUBPROTOCOL, owner]);
    h.connect();
    expect(h.frame().src).toBe(`${BASE1}index.html`);
    expect(history.state).toMatchObject({ c: ID, i: 0 });
    expect(location.pathname).toBe(path);
    h.shell.stop();
  });
});

// ---------------------------------------------------------------------------------------------------------

/**
 * Starts rt in this window as the page inside the shell's current frame (as bridge-integration.test.ts): rt's hello
 * goes to the shell as if from the frame's window, and the port it hands back reaches rt as if from its parent.
 */
async function attachPage(h: Harness): Promise<{ rt: Runtime; got: ShellToPage[] }> {
  const frame = h.frame();
  const parent = { postMessage: (data: unknown) => h.shell.onWindowMessage({ source: frame.window, data }) };
  const before = frame.window.posted.length;
  const rt = startRuntime(parent as unknown as Window, 60_000);
  runtimes.push(rt);
  const handed = frame.window.posted[before];
  if (!handed) throw new Error("the shell answered rt's hello with no port");
  window.dispatchEvent(
    new MessageEvent("message", { data: handed.message, source: parent as unknown as Window, ports: handed.transfer as unknown as MessagePort[] }),
  );
  const port = handed.transfer[0] as unknown as { onmessage: ((e: { data: unknown }) => void) | null };
  const got: ShellToPage[] = [];
  const deliver = port.onmessage;
  port.onmessage = (e) => {
    got.push(e.data as ShellToPage);
    deliver?.(e);
  };
  // rt applies its start entry in a task after the page's scripts.
  await vi.advanceTimersByTimeAsync(0);
  await tick(40);
  return { rt, got };
}

function popstates(): unknown[] {
  const seen: unknown[] = [];
  const on = (e: PopStateEvent): void => void seen.push(e.state);
  addEventListener("popstate", on);
  cleanups.push(() => removeEventListener("popstate", on));
  return seen;
}
let cleanups: (() => void)[] = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
});

describe("the real rt over one bridge", () => {
  it("a push from the page, Back from the top, then a new version brings the view back and shows at nav.ready", async () => {
    history.replaceState(null, "", "/");
    const { h, top, nav } = linked();
    const a = await attachPage(h);
    const seen = popstates();
    // rt filled the first entry with the page's own view.
    expect(nav.entry.e).toMatch(/^[a-z0-9]+\.1$/);

    history.pushState({ photo: 3 }, "", "#photo");
    await tick(40);
    expect(top.index).toBe(1);
    expect(top.state).toMatchObject({ i: 1, h: "#photo", s: { photo: 3 } });
    // The frame made no entry of its own.
    expect(location.hash).toBe("#photo");

    // The browser's Back closes the view. The entry below has no state, so rt takes the fragment path: the browser
    // fires popstate itself, which happy-dom does not (the browser probe checks it).
    top.go(-1);
    await vi.advanceTimersByTimeAsync(0);
    await tick(40);
    expect(location.hash).toBe("");
    // Forward opens it again.
    top.go(1);
    await vi.advanceTimersByTimeAsync(0);
    await tick(40);
    expect(location.hash).toBe("#photo");
    expect(seen.at(-1)).toEqual({ photo: 3 });

    // A new version: a new frame, a fresh rt in it; the old one goes once the new one is ready.
    reload(h);
    const [old] = h.frames;
    a.rt.stop();
    history.replaceState(null, "", "/");
    const before = seen.length;
    const b = await attachPage(h);
    await vi.advanceTimersByTimeAsync(0);
    await tick(40);
    // The new document gets the view with one popstate, and the old frame goes at nav.ready, before the 1 s limit.
    expect(location.hash).toBe("#photo");
    expect(seen.slice(before)).toEqual([{ photo: 3 }]);
    expect(old?.removed).toBe(true);
    expect(h.frame().waiting).toBe(false);
    expect(b.got.some((m) => "id" in m)).toBe(true);
  });

  it("version skew: a shell without a navigator leaves the new rt native", async () => {
    history.replaceState(null, "", "/");
    const h = harness();
    h.shell.start();
    h.connect();
    await attachPage(h);
    const len = history.length;
    history.pushState({ a: 1 }, "", "#native");
    expect(history.length).toBe(len + 1);
    expect(location.hash).toBe("#native");
  });

  it("version skew: an old rt (hello, never nav.*) with the new shell shows after NAV_REVEAL_MAX_MS and writes as before", async () => {
    const { h, s, top } = linked();
    const page = h.handshake();
    reload(h);
    // The old rt says hello and uses the data methods only.
    const fresh = h.handshake();
    const r = fresh.send("db.write", { ops: [{ op: "set", path: "tasks/t9", data: { a: 1 } }] });
    await vi.advanceTimersByTimeAsync(NAV_REVEAL_MAX_MS);
    expect(h.frames[0]?.removed).toBe(true);
    expect(h.frame().waiting).toBe(false);
    expect(s.messages().some((m) => m.t === "write")).toBe(true);
    expect(fresh.response(r)).toBeUndefined();
    expect(top.length).toBe(1);
    void page;
  });
});
