// Moving between cards, the pure parts (ARCHITECTURE 9.13): the target's address, the owner
// root, the run key and the entry check, the switch gate, the navigator in deck mode over a memory history, and the
// bridge check of nav.go.
import { RPC_ERROR } from "@kartka/proto/bridge";
import { NAV_VERSION, type NavStateParams } from "@kartka/proto/nav";
import { NAV_GATE } from "@kartka/proto/pacing";
import { TITLE_MAX, type ArtifactId } from "@kartka/proto/ids";
import { tokenShape } from "@kartka/proto/address";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  addressOf,
  cardAt,
  cardPath,
  cardToken,
  isOwnerRoot,
  openPath,
  ownerRoot,
  parseLocation,
} from "../../src/paths.ts";
import { parseCall } from "../../src/client/checks.ts";
import {
  isNavEntry,
  NAV_RUN_RE,
  Navigator,
  newRun,
  SwitchGate,
  TOP_WRITE_MS,
  windowHistory,
  type NavDeps,
  type NavEntry,
} from "../../src/shell/nav.ts";
import { IndexedHistory, tick } from "./shell-fakes.ts";

const A = "aaaaaaaaaaaa" as ArtifactId;
const B = "bbbbbbbbbbbb" as ArtifactId;
const C = "cccccccccccc" as ArtifactId;
const LINK = "Ab3_x-Z9.AAAAAAAAAAAAAAAAAAAAAA";
const OWNER = "oMember01.1900000000.BBBBBBBBBBBBBBBBBBBBBB";
const NOW = Date.UTC(2026, 11, 23, 12);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("cardPath", () => {
  /** The path passes the shell's own address check, and its token is a path token. */
  const valid = (path: string | null): void => {
    const loc = parseLocation(path ?? "");
    expect(loc, String(path)).not.toBeNull();
    expect(["link", "follow"]).toContain(tokenShape(loc!.token));
  };

  it("from a link root: /<B>/<A>~<R>/; from an owner root: /<B>?via=<A>, with no token (decisions 118, 128)", () => {
    expect(cardPath({ id: A, token: LINK }, B)).toBe(`/${B}/${A}~${LINK}/`);
    expect(cardPath({ id: A, token: OWNER }, B)).toBe(`/${B}?via=${A}`);
    valid(cardPath({ id: A, token: LINK }, B));
    // The token goes to the socket only.
    expect(cardToken({ id: A, token: OWNER }, B)).toBe(`${A}~${OWNER}`);
    expect(cardToken({ id: A, token: LINK }, B)).toBe(`${A}~${LINK}`);
  });

  it("from a follow card: A stays the voucher (one hop), and A itself is A's own address", () => {
    const follow = { id: B, token: `${A}~${LINK}` };
    expect(cardPath(follow, C)).toBe(`/${C}/${A}~${LINK}/`);
    expect(cardPath(follow, A)).toBe(`/${A}/${LINK}/`);
    expect(cardPath({ id: B, token: `${A}~${OWNER}` }, C)).toBe(`/${C}?via=${A}`);
    expect(cardPath({ id: B, token: `${A}~${OWNER}` }, A)).toBe(`/${A}`);
    expect(cardToken({ id: B, token: `${A}~${OWNER}` }, A)).toBe(OWNER);
    valid(cardPath(follow, C));
    valid(cardPath(follow, A));
  });

  it("nothing to the card on screen, from a token that is not a path token, or to a bad id", () => {
    expect(cardPath({ id: A, token: LINK }, A)).toBeNull();
    expect(cardPath({ id: B, token: `${A}~${LINK}` }, B)).toBeNull();
    for (const token of [
      "",
      "ct.1900000000",
      "vmMember01.1900000000.BBBBBBBBBBBBBBBBBBBBBB",
      `${A}~${B}~${LINK}`,
      "x/y",
    ]) {
      expect(cardPath({ id: A, token }, B), token).toBeNull();
    }
    expect(cardPath({ id: A, token: LINK }, "BBBBBBBBBBBB" as ArtifactId)).toBeNull();
    expect(cardPath({ id: A, token: LINK }, "../x" as ArtifactId)).toBeNull();
  });
});

describe("isOwnerRoot and openPath", () => {
  it("tells an owner root from a link root, also inside a follow token", () => {
    expect(isOwnerRoot(LINK)).toBe(false);
    expect(isOwnerRoot(OWNER)).toBe(true);
    expect(isOwnerRoot(`${A}~${LINK}`)).toBe(false);
    expect(isOwnerRoot(`${A}~${OWNER}`)).toBe(true);
    expect(isOwnerRoot("junk")).toBe(false);
  });

  it("/open/<id> with and without the row", () => {
    expect(openPath(B)).toBe(`/open/${B}`);
    expect(openPath(B, "borscht")).toBe(`/open/${B}#borscht`);
  });
});

describe("runs and entries", () => {
  it("newRun makes 8 of [a-z0-9]", () => {
    expect(newRun((n) => crypto.getRandomValues(new Uint8Array(n)))).toMatch(NAV_RUN_RE);
    expect(newRun((n) => new Uint8Array(n).fill(255))).toMatch(NAV_RUN_RE);
  });

  it("isNavEntry checks the run and the label", () => {
    const e: NavEntry = { kartka: NAV_VERSION, c: A, i: 0, h: "", r: "run00001", b: "List" };
    expect(isNavEntry(e, A)).toBe(true);
    expect(isNavEntry(e, A, "run00001")).toBe(true);
    expect(isNavEntry(e, A, "run00002")).toBe(false);
    expect(isNavEntry(e, A, "")).toBe(false);
    // An entry of the shell from before 9.13 (no r) is no entry: the run is always a key (item B4).
    const old = { kartka: NAV_VERSION, c: A, i: 2, h: "#x" };
    expect(isNavEntry(old, A)).toBe(false);
    expect(isNavEntry(old, A, "")).toBe(false);
    expect(isNavEntry(old, A, "run00001")).toBe(false);
    expect(isNavEntry({ ...e, r: "" }, A, "")).toBe(false);
    expect(isNavEntry({ ...e, b: "x".repeat(TITLE_MAX + 1) }, A)).toBe(false);
    expect(isNavEntry({ ...e, b: "x".repeat(TITLE_MAX) }, A)).toBe(true);
    expect(isNavEntry({ ...e, b: 3 }, A)).toBe(false);
    expect(isNavEntry({ ...e, r: "RUN00001" }, A)).toBe(false);
    expect(isNavEntry({ ...e, r: "run0001" }, A)).toBe(false);
  });

  it("isNavEntry checks f, the run below, as a run key", () => {
    const e: NavEntry = { kartka: NAV_VERSION, c: B, i: 0, h: "", r: "runbbbbb", b: "List", f: "runaaaaa" };
    expect(isNavEntry(e, B, "runbbbbb")).toBe(true);
    for (const f of ["", "RUNAAAAA", "runaaaa", "runaaaaaa", 5, null, ["runaaaaa"]])
      expect(isNavEntry({ ...e, f }, B), String(f)).toBe(false);
  });
});

describe("SwitchGate", () => {
  /** A gate on the fake clock and timers; `runs` counts the switches that went. */
  const gateOf = (active: () => boolean) => {
    const g = new SwitchGate(
      () => Date.now(),
      active,
      (cb, ms) => setTimeout(cb, ms),
    );
    const r = {
      runs: [] as string[],
      go: (name: string, ready: () => boolean = () => true) => g.go(ready, () => void r.runs.push(name)),
    };
    return r;
  };

  it("with an activation: at once, then one per NAV_GATE.gapMs (a refused one does not count); the gap bounds the burst", () => {
    expect(NAV_GATE.gapMs).toBeGreaterThanOrEqual(NAV_GATE.burstMs);
    const r = gateOf(() => true);
    r.go("a");
    r.go("b");
    expect(r.runs).toEqual(["a"]);
    vi.advanceTimersByTime(NAV_GATE.gapMs);
    r.go("c");
    expect(r.runs).toEqual(["a"]);
    vi.advanceTimersByTime(1);
    r.go("d");
    expect(r.runs).toEqual(["a", "d"]);
    // Not ready: nothing, and the gap does not move.
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    r.go("e", () => false);
    r.go("f");
    expect(r.runs).toEqual(["a", "d", "f"]);
  });

  it("without an activation: never, after any gap or window (DECISIONS 113); a missing userActivation counts as none", () => {
    const r = gateOf(() => false);
    for (let k = 0; k < 2 * NAV_GATE.windowMax; k++) {
      r.go(`s${k}`);
      vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    }
    vi.advanceTimersByTime(NAV_GATE.windowMs);
    expect(r.runs).toEqual([]);
    const none = gateOf(() => {
      throw new Error("no API");
    });
    none.go("x");
    vi.advanceTimersByTime(NAV_GATE.windowMs);
    expect(none.runs).toEqual([]);
  });

  it("an activation that comes within NAV_GATE.lateMs: the switch goes then (PR-F1); one after it: nothing", () => {
    let active = false;
    const r = gateOf(() => active);
    r.go("a");
    vi.advanceTimersByTime(NAV_GATE.lateMs - NAV_GATE.tickMs);
    expect(r.runs).toEqual([]);
    active = true;
    vi.advanceTimersByTime(NAV_GATE.tickMs);
    expect(r.runs).toEqual(["a"]);
    active = false;
    vi.advanceTimersByTime(NAV_GATE.gapMs);
    r.go("b");
    vi.advanceTimersByTime(NAV_GATE.lateMs);
    active = true;
    vi.advanceTimersByTime(NAV_GATE.windowMs);
    expect(r.runs).toEqual(["a"]);
  });

  it("a newer switch ends the wait of the one before; so does a ready() that fails", () => {
    let active = false;
    let ready = true;
    const r = gateOf(() => active);
    r.go("a");
    r.go("b");
    active = true;
    vi.advanceTimersByTime(NAV_GATE.tickMs);
    expect(r.runs).toEqual(["b"]);
    active = false;
    vi.advanceTimersByTime(NAV_GATE.gapMs);
    r.go("c", () => ready);
    ready = false;
    active = true;
    vi.advanceTimersByTime(NAV_GATE.lateMs);
    expect(r.runs).toEqual(["b"]);
  });
});

/** A memory history that keeps the path of each entry, as the top window does. */
class PathHistory extends IndexedHistory {
  readonly paths: (string | undefined)[] = [];
  override pushState(state: unknown, _h?: string, path?: string): void {
    super.pushState(state);
    this.paths.push(path);
  }
}

function deckNav(top: PathHistory, over: Partial<NavDeps> = {}) {
  const states: NavStateParams[] = [];
  const nav = new Navigator({
    card: B,
    history: top,
    clock: () => Date.now(),
    activation: () => true,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    deck: true,
    ...over,
  });
  nav.attach({ state: (p) => void states.push(p), remount: () => {} });
  return { nav, states };
}

describe("Navigator in deck mode", () => {
  const A_ENTRY = { kartka: NAV_VERSION, c: A, i: 0, h: "", r: "runaaaaa" };

  function switched(row = "borscht") {
    const top = new PathHistory();
    top.replaceState(A_ENTRY);
    const s = deckNav(top, { run: "runbbbbb", label: "List", hit: row, hidden: true });
    return { top, ...s };
  }

  it("a switch target touches nothing until enter, then pushes one entry with r, b and the row", () => {
    const { top, nav } = switched();
    expect([top.length, top.state]).toEqual([1, A_ENTRY]);
    expect(nav.entry).toEqual({ kartka: NAV_VERSION, c: B, i: 0, h: "#borscht", r: "runbbbbb", b: "List" });
    expect(nav.enter(`/${B}/${A}~${LINK}/`)).toBe(true);
    expect(top.length).toBe(2);
    expect(top.paths).toEqual([`/${B}/${A}~${LINK}/`]);
    expect(top.state).toEqual({ kartka: NAV_VERSION, c: B, i: 0, h: "#borscht", r: "runbbbbb", b: "List" });
    expect(nav.label).toBe("List");
    expect(nav.run).toBe("runbbbbb");
  });

  it("from: f on the first entry and on each push; a rebuild reads it back from the entry", async () => {
    const top = new PathHistory();
    top.replaceState(A_ENTRY);
    const { nav } = deckNav(top, { run: "runbbbbb", label: "List", from: "runaaaaa", hidden: true });
    expect(nav.from).toBe("runaaaaa");
    nav.enter(`/${B}/${A}~${LINK}/`);
    expect(top.state).toMatchObject({ r: "runbbbbb", b: "List", f: "runaaaaa" });
    await nav.call("nav.push", { kind: "view", e: "k.abc.1", h: "#a" });
    expect(top.state).toMatchObject({ i: 1, f: "runaaaaa" });
    const top2 = new PathHistory();
    top2.replaceState(top.state);
    const { nav: rebuilt } = deckNav(top2, { run: "runbbbbb" });
    expect(rebuilt.from).toBe("runaaaaa");
    expect(deckNav(new PathHistory()).nav.from).toBeUndefined();
  });

  it("the row goes to the first frame's port message once, never with a view key or a position", async () => {
    const { nav } = switched();
    nav.enter(`/${B}/${A}~${LINK}/`);
    expect(nav.frame().at).toEqual({ i: 0, h: "#borscht", hit: "borscht" });
    expect(nav.start()).toEqual({ i: 0, h: "#borscht", hit: "borscht" });
    // The page reloads itself, or a new version comes: no hit.
    expect(nav.start()).toEqual({ i: 0, h: "#borscht" });
    expect(nav.frame().at).toEqual({ i: 0, h: "#borscht" });
    // Before the first port message, a view key or a position drops it too.
    const { nav: n2 } = switched();
    n2.enter(`/${B}/${A}~${LINK}/`);
    await n2.call("nav.replace", { kind: "view", e: "k.abc.1", h: "#borscht" });
    expect(n2.frame().at.hit).toBeUndefined();
  });

  it("enter is false and changes nothing when the top pushState throws: the card stays off screen", async () => {
    const top = new PathHistory();
    top.pushState = () => {
      throw new Error("SecurityError");
    };
    const { nav } = deckNav(top, { run: "runbbbbb", label: "", hidden: true });
    expect(nav.enter(`/${B}/${A}~${LINK}/`)).toBe(false);
    // Off screen, a push is refused and the top history is not touched, the browser's pushState back or not.
    delete (top as { pushState?: unknown }).pushState;
    expect(await nav.call("nav.push", { kind: "dialog" })).toEqual({ pushed: false, i: 0 });
    expect([top.length, top.state]).toEqual([1, null]);
  });

  it("park writes the position, sets last, and stops touching the top history", async () => {
    const top = new PathHistory();
    const { nav } = deckNav(top);
    const run = nav.run;
    expect(run).toMatch(NAV_RUN_RE);
    expect(top.state).toEqual({ kartka: NAV_VERSION, c: B, i: 0, h: "", r: run });
    await nav.call("nav.push", { kind: "view", e: "k.abc.1", h: "#a" });
    await nav.call("ui.pos", { y: 300 });
    nav.park();
    expect(top.state).toMatchObject({ i: 1, h: "#a", pos: { y: 300 } });
    const at = top.state;
    // Off screen: a push is refused (a view replaces in memory), a step ignored, ui.pos kept in memory.
    expect(await nav.call("nav.push", { kind: "view", e: "k.abc.2", h: "#b" })).toEqual({ pushed: false, i: 1 });
    expect(await nav.call("nav.push", { kind: "dialog" })).toEqual({ pushed: false, i: 1 });
    await nav.call("nav.step", { n: -1 });
    await nav.call("ui.pos", { y: 500 });
    vi.advanceTimersByTime(TOP_WRITE_MS * 3);
    nav.save();
    nav.back();
    await tick();
    expect(top.state).toBe(at);
    expect(top.index).toBe(1);
    expect(nav.entry).toMatchObject({ i: 1, e: "k.abc.2", h: "#b", pos: { y: 500 } });
    // Back on screen at its own entry: what memory had goes to the top, with the same view key.
    nav.pop(structuredClone(at));
    expect(top.state).toMatchObject({ i: 1, e: "k.abc.2", h: "#b", pos: { y: 500 }, r: run });
  });

  it("pop with the same view fires no nav.state with another e; the same view comes back", async () => {
    const top = new PathHistory();
    const { nav, states } = deckNav(top);
    await nav.call("nav.replace", { kind: "view", e: "k.abc.1", h: "" });
    nav.park();
    nav.pop(structuredClone(top.state));
    expect(states.map((s) => s.e)).toEqual(["k.abc.1"]);
  });

  it("leave stops a pending write timer and settles a waiting step", async () => {
    const top = new PathHistory();
    const { nav } = deckNav(top);
    await nav.call("nav.push", { kind: "view", e: "k.abc.1", h: "#a" });
    await nav.call("ui.pos", { y: 10 }); // within TOP_WRITE_MS: a timer
    const step = nav.call("nav.step", { n: -1 });
    await tick();
    const before = top.state;
    nav.leave();
    await expect(step).resolves.toBeNull();
    vi.advanceTimersByTime(TOP_WRITE_MS * 2);
    expect(top.state).toEqual(before);
  });

  it("a push copies r and b; the base view at i = 0 keeps them", async () => {
    const top = new PathHistory();
    top.replaceState(A_ENTRY);
    const { nav } = deckNav(top, { run: "runbbbbb", label: "List", hidden: true });
    nav.enter(`/${B}/${A}~${LINK}/`);
    await nav.call("nav.push", { kind: "view", e: "k.abc.1", h: "#a" });
    expect(top.state).toMatchObject({ i: 1, r: "runbbbbb", b: "List" });
    expect(top.paths).toEqual([`/${B}/${A}~${LINK}/`, undefined]);
    const top2 = new PathHistory();
    top2.replaceState({ kartka: NAV_VERSION, c: B, i: 0, h: "#x", r: "runccccc", b: "" });
    const { nav: n2 } = deckNav(top2);
    expect(n2.run).toBe("runccccc");
    await n2.call("nav.step", { n: -1 });
    expect(top2.state).toMatchObject({ i: 0, h: "", r: "runccccc", b: "" });
  });

  it("owns only entries of its run; on an entry from before 9.13 (no r) a reload is a first open of a new run (item B4)", () => {
    const top = new PathHistory();
    top.replaceState({ kartka: NAV_VERSION, c: B, i: 3, e: "k.abc.9", h: "#x" });
    const { nav } = deckNav(top);
    expect(nav.run).toMatch(NAV_RUN_RE);
    expect(top.state).toEqual({ kartka: NAV_VERSION, c: B, i: 0, h: "", r: nav.run });
    expect(nav.owns({ kartka: NAV_VERSION, c: B, i: 1, h: "" })).toBe(false);
    expect(nav.owns({ kartka: NAV_VERSION, c: B, i: 1, h: "", r: nav.run })).toBe(true);
    expect(nav.owns({ kartka: NAV_VERSION, c: B, i: 1, h: "", r: "runbbbbb" })).toBe(false);
    expect(nav.owns({ kartka: NAV_VERSION, c: A, i: 1, h: "", r: nav.run })).toBe(false);
  });

  it("a rebuild adopts the entry of its run; another run there is a first open of this run", () => {
    const top = new PathHistory();
    top.replaceState({ kartka: NAV_VERSION, c: B, i: 2, h: "#x", r: "runbbbbb", b: "List", pos: { y: 40 } });
    const { nav } = deckNav(top, { run: "runbbbbb" });
    expect(nav.entry).toMatchObject({ i: 2, h: "#x", b: "List", pos: { y: 40 } });
    expect(nav.label).toBe("List");
    const top2 = new PathHistory();
    top2.replaceState({ kartka: NAV_VERSION, c: B, i: 2, h: "#x", r: "runccccc" });
    const { nav: n2 } = deckNav(top2, { run: "runbbbbb" });
    expect(n2.entry).toEqual({ kartka: NAV_VERSION, c: B, i: 0, h: "", r: "runbbbbb" });
  });

  it("a frame at a dialog entry while off screen drops d in memory and calls no go", async () => {
    const top = new PathHistory();
    const { nav } = deckNav(top);
    await nav.call("nav.push", { kind: "dialog" });
    expect(top.state).toMatchObject({ i: 1, d: true });
    nav.park();
    const go = vi.spyOn(top, "go");
    const f = nav.frame();
    expect(go).not.toHaveBeenCalled();
    expect(f.at.i).toBe(1);
    expect(nav.entry.d).toBeUndefined();
    expect(top.state).toMatchObject({ i: 1, d: true });
  });

  it("detach while off screen writes nothing", async () => {
    const top = new PathHistory();
    top.replaceState(A_ENTRY);
    const { nav } = deckNav(top, { run: "runbbbbb", label: "", hidden: true });
    await nav.call("ui.pos", { y: 10 });
    nav.detach();
    expect(top.state).toEqual(A_ENTRY);
  });

  it("onPush fires for a new entry only", async () => {
    const top = new PathHistory();
    const { nav } = deckNav(top);
    let pushes = 0;
    nav.onPush = () => void pushes++;
    await nav.call("nav.push", { kind: "view", e: "k.abc.1", h: "#a" });
    await nav.call("nav.push", { kind: "view", e: "k.abc.2", h: "#b" }); // a merge: no new entry
    expect(pushes).toBe(1);
  });
});

describe("nav.go check", () => {
  const call = (params: unknown) => parseCall({ jsonrpc: "2.0", id: 1, method: "nav.go", params });
  it("takes an id with an optional row and title", () => {
    for (const p of [
      { id: B },
      { id: B, row: "borscht" },
      { id: B, row: "a-b_C9", title: "List" },
      { id: B, title: "x".repeat(TITLE_MAX) },
    ]) {
      expect(call(p).ok, JSON.stringify(p)).toBe(true);
    }
  });
  it("refuses anything else as invalid", () => {
    for (const p of [
      undefined,
      {},
      { id: B, url: "https://example.com" },
      { id: "BBBBBBBBBBBB" },
      { id: `${B}x` },
      { id: B, row: "x".repeat(65) },
      { id: B, row: "a.b" },
      { id: B, row: "" },
      { id: B, title: "x".repeat(TITLE_MAX + 1) },
      { id: B, title: 5 },
    ]) {
      const r = call(p);
      expect(r.ok, JSON.stringify(p)).toBe(false);
      if (!r.ok) expect(r.failure.error.code).toBe(RPC_ERROR.invalidParams);
    }
  });
});

describe("nav.busy check (9.13 item 5)", () => {
  const call = (params: unknown) => parseCall({ jsonrpc: "2.0", id: 1, method: "nav.busy", params });
  it("takes exactly a safe whole n and a boolean busy", () => {
    for (const p of [
      { n: 0, busy: true },
      { n: 9007199254740991, busy: false },
    ])
      expect(call(p).ok, JSON.stringify(p)).toBe(true);
  });
  it("refuses anything else as invalid", () => {
    for (const p of [
      undefined,
      {},
      { n: 1 },
      { busy: true },
      { n: -1, busy: true },
      { n: 1.5, busy: true },
      { n: "1", busy: true },
      { n: 1, busy: 1 },
      { n: 1, busy: true, x: 0 },
    ]) {
      const r = call(p);
      expect(r.ok, JSON.stringify(p)).toBe(false);
      if (!r.ok) expect(r.failure.error.code).toBe(RPC_ERROR.invalidParams);
    }
  });
});

describe("cardAt: the card of an address, from the held root (decision 118)", () => {
  const at = (path: string) => {
    const u = new URL(path, "https://x.test");
    return { pathname: u.pathname, search: u.search };
  };
  const root = ownerRoot(A, OWNER);

  it("an owner address of the held root takes its token from it; one of another root, or with no root, has none", () => {
    expect(root).toEqual({ a: A, r: OWNER });
    expect(cardAt(at(`/open/${A}`), root)).toEqual({ id: A, token: OWNER });
    expect(cardAt(at(`/open/${B}?via=${A}`), root)).toEqual({ id: B, token: `${A}~${OWNER}` });
    expect(cardAt(at(`/open/${B}`), root)).toEqual({ id: B, token: null });
    expect(cardAt(at(`/open/${B}?via=${C}`), root)).toEqual({ id: B, token: null });
    expect(cardAt(at(`/open/${A}`), null)).toEqual({ id: A, token: null });
    // The root of a follow token is its voucher's.
    expect(ownerRoot(B, `${A}~${OWNER}`)).toEqual({ a: A, r: OWNER });
    expect(ownerRoot(A, LINK)).toBeNull();
    expect(ownerRoot(B, `${A}~${LINK}`)).toBeNull();
  });

  it("a link path takes its own token; an owner token in a path is no card, whatever root the page holds (item B3)", () => {
    expect(cardAt(at(`/${B}/${A}~${LINK}/`), root)).toEqual({ id: B, token: `${A}~${LINK}` });
    expect(cardAt(at(`/${A}/${LINK}/`), null)).toEqual({ id: A, token: LINK });
    const stale = "oMember01.1800000000.CCCCCCCCCCCCCCCCCCCCCC";
    for (const path of [`/${A}/${stale}/`, `/${B}/${A}~${stale}/`, `/${B}/${C}~${stale}/`, `/${A}/${OWNER}/`]) {
      expect(cardAt(at(path), root), path).toBeNull();
      expect(cardAt(at(path), null), path).toBeNull();
    }
    for (const bad of ["/", "/open/", `/open/${A}/x`, `/open/${A}?via=${A}`, "/x/y/z/"])
      expect(cardAt(at(bad), root), bad).toBeNull();
  });

  it("addressOf: a link keeps its path; an owner token never stands in an address", () => {
    expect(addressOf(A, LINK)).toBe(`/${A}/${LINK}/`);
    expect(addressOf(B, `${A}~${LINK}`)).toBe(`/${B}/${A}~${LINK}/`);
    expect(addressOf(A, OWNER)).toBe(`/${A}`);
    expect(addressOf(B, `${A}~${OWNER}`)).toBe(`/${B}?via=${A}`);
    expect(addressOf(A, "garbage")).toBeNull();
  });
});

describe("windowHistory with a path (the follow address)", () => {
  afterEach(() => history.replaceState(null, "", "/"));

  it("a path from cardPath becomes the address, with the window's own search and the place of the fragment", () => {
    history.replaceState(null, "", `/${A}/${LINK}/?x=1#old`);
    const top = windowHistory(window);
    const path = cardPath({ id: A, token: LINK }, B)!;
    top.pushState({ kartka: NAV_VERSION, c: B, i: 0, h: "#borscht" }, "#borscht", path);
    // The place is in the path, so a copied address opens it (decision 128).
    expect([location.pathname, location.search, location.hash]).toEqual([`${path}borscht`, "?x=1", ""]);
    expect(history.state).toMatchObject({ c: B });
    expect(top.hash).toBe("#borscht");
    // Without a path the address keeps its base (16.2).
    top.pushState({ kartka: NAV_VERSION, c: B, i: 1, h: "#p" }, "#p");
    expect([location.pathname, location.hash]).toEqual([`${path}p`, ""]);
    // A fragment that is not a place is left out.
    top.pushState({ kartka: NAV_VERSION, c: B, i: 2, h: "" }, "#a b", path);
    expect([location.pathname, location.hash]).toEqual([path, ""]);
  });

  // The guard is the path form (a leading and a last slash) and parseLocation (the model's id and token grammar); the
  // token itself is the server's to check, and the deck passes only cardPath's result.
  it("any other path throws a TypeError and changes nothing", () => {
    history.replaceState({ keep: 1 }, "", `/${A}/${LINK}/`);
    const top = windowHistory(window);
    const len = history.length;
    for (const bad of [
      "/x/",
      `/${B}/${A}~${LINK}`,
      `//evil.example/${B}/${LINK}/`,
      `/${B}/${A}~${LINK}/../`,
      "https://evil.example/",
      `/${B}/${A}~${LINK}/?q=1`,
      `/${B}/${A}~${LINK}/#x`,
      `/${B}/${A}~${LINK}/place`,
      // An owner token never goes into an address (decision 118, item B3).
      `/${A}/${OWNER}/`,
      `/${B}/${A}~${OWNER}/`,
      // A token outside the path alphabet (proto PATH_TOKEN_RE): no route serves a shell page there.
      `/${B}/${"A".repeat(201)}/`,
      `/${B}/%41b/`,
      "",
    ]) {
      expect(() => top.pushState({}, "", bad), JSON.stringify(bad)).toThrow(TypeError);
    }
    expect(history.length).toBe(len);
    expect([location.pathname, history.state]).toEqual([`/${A}/${LINK}/`, { keep: 1 }]);
  });

  it("without a path, an entry keeps the address's base: a push and a replace change only the place", () => {
    for (const [here, at, none] of [
      [`/${A}/${LINK}/?x=1`, `/${A}/${LINK}/q?x=1`, `/${A}/${LINK}/?x=1`],
      [`/${A}/${LINK}/old/place?x=1`, `/${A}/${LINK}/q?x=1`, `/${A}/${LINK}/?x=1`],
      [`/${A}`, `/${A}/q`, `/${A}`],
      [`/vidpustky-${A}/old`, `/vidpustky-${A}/q`, `/vidpustky-${A}`],
      [`/${B}?via=${A}`, `/${B}/q?via=${A}`, `/${B}?via=${A}`],
      // An old entry's sign-in entry keeps its path, with the fragment.
      [`/open/${A}`, `/open/${A}#q`, `/open/${A}`],
    ] as const) {
      history.replaceState(null, "", here);
      const top = windowHistory(window);
      top.pushState({ kartka: NAV_VERSION, c: A, i: 1, h: "#q" }, "#q");
      expect(location.pathname + location.search + location.hash, here).toBe(at);
      top.replaceState({ kartka: NAV_VERSION, c: A, i: 1, h: "" }, "");
      expect(location.pathname + location.search + location.hash, here).toBe(none);
    }
  });

  it("a signed-in address carries its own query, not the window's, and only in its canonical form (decision 128)", () => {
    history.replaceState(null, "", `/${A}?via=${C}&x=1#old`);
    const top = windowHistory(window);
    top.pushState({ kartka: NAV_VERSION, c: B, i: 0, h: "#r" }, "#r", `/${B}?via=${A}`);
    expect([location.pathname, location.search, location.hash]).toEqual([`/${B}/r`, `?via=${A}`, ""]);
    top.pushState({ kartka: NAV_VERSION, c: A, i: 0, h: "" }, "", `/${A}`);
    expect([location.pathname, location.search]).toEqual([`/${A}`, ""]);
    top.replaceState({ kartka: NAV_VERSION, c: A, i: 0, h: "#z" }, "#z");
    expect([location.pathname, location.search, location.hash]).toEqual([`/${A}/z`, "", ""]);
    const len = history.length;
    for (const bad of [
      `/${B}?via=${A}&x=1`,
      `/${B}?x=1&via=${A}`,
      `/${B}?via=`,
      `/${B}?via=${B}`,
      `/${B}/`,
      `/${B}/x`,
      `/${B}#x`,
      `/${B.toUpperCase()}`,
      `/open/${B}`,
    ]) {
      expect(() => top.pushState({}, "", bad), bad).toThrow(TypeError);
    }
    expect(history.length).toBe(len);
  });
});
