// Moving between cards, the pure parts (ARCHITECTURE 9.13, MODULES 17.3 "Unit"): the target's address, the owner
// root, the run key and the entry check, the switch gate, the navigator in deck mode over a memory history, and the
// bridge check of nav.go.
import { NAV_GATE, NAV_TITLE_MAX, NAV_VERSION, RPC_ERROR, type NavStateParams } from "@kartka/proto/bridge";
import type { ArtifactId } from "@kartka/proto/ids";
import { tokenShape } from "@kartka/core/tokens";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardPath, isOwnerRoot, openPath, parseLocation } from "../../src/paths.ts";
import { parseCall } from "../../src/shell/bridge.ts";
import { isNavEntry, MemoryHistory, NAV_RUN_RE, Navigator, newRun, PushGate, TOP_WRITE_MS, windowHistory, type NavDeps, type NavEntry } from "../../src/shell/nav.ts";
import { tick } from "./shell-fakes.ts";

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
    expect(["link", "owner", "follow"]).toContain(tokenShape(loc!.token));
  };

  it("from a link or owner root: /<B>/<A>~<R>/", () => {
    expect(cardPath({ id: A, token: LINK }, B)).toBe(`/${B}/${A}~${LINK}/`);
    expect(cardPath({ id: A, token: OWNER }, B)).toBe(`/${B}/${A}~${OWNER}/`);
    valid(cardPath({ id: A, token: LINK }, B));
    valid(cardPath({ id: A, token: OWNER }, B));
  });

  it("from a follow card: A stays the voucher (one hop), and A itself is A's own address", () => {
    const follow = { id: B, token: `${A}~${LINK}` };
    expect(cardPath(follow, C)).toBe(`/${C}/${A}~${LINK}/`);
    expect(cardPath(follow, A)).toBe(`/${A}/${LINK}/`);
    expect(cardPath({ id: B, token: `${A}~${OWNER}` }, C)).toBe(`/${C}/${A}~${OWNER}/`);
    valid(cardPath(follow, C));
    valid(cardPath(follow, A));
  });

  it("nothing to the card on screen, from a token that is not a path token, or to a bad id", () => {
    expect(cardPath({ id: A, token: LINK }, A)).toBeNull();
    expect(cardPath({ id: B, token: `${A}~${LINK}` }, B)).toBeNull();
    for (const token of ["", "ct.1900000000", "vmMember01.1900000000.BBBBBBBBBBBBBBBBBBBBBB", `${A}~${B}~${LINK}`, "x/y"]) {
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
    // An entry of the shell from before 9.13: no r, no b; its run is "".
    const old = { kartka: NAV_VERSION, c: A, i: 2, h: "#x" };
    expect(isNavEntry(old, A)).toBe(true);
    expect(isNavEntry(old, A, "")).toBe(true);
    expect(isNavEntry(old, A, "run00001")).toBe(false);
    expect(isNavEntry({ ...e, b: "x".repeat(NAV_TITLE_MAX + 1) }, A)).toBe(false);
    expect(isNavEntry({ ...e, b: "x".repeat(NAV_TITLE_MAX) }, A)).toBe(true);
    expect(isNavEntry({ ...e, b: 3 }, A)).toBe(false);
    expect(isNavEntry({ ...e, r: "RUN00001" }, A)).toBe(false);
    expect(isNavEntry({ ...e, r: "run0001" }, A)).toBe(false);
  });

  it("isNavEntry checks f, the run below, as a run key", () => {
    const e: NavEntry = { kartka: NAV_VERSION, c: B, i: 0, h: "", r: "runbbbbb", b: "List", f: "runaaaaa" };
    expect(isNavEntry(e, B, "runbbbbb")).toBe(true);
    for (const f of ["", "RUNAAAAA", "runaaaa", "runaaaaaa", 5, null, ["runaaaaa"]]) expect(isNavEntry({ ...e, f }, B), String(f)).toBe(false);
  });
});

describe("PushGate.allow", () => {
  it("with an activation: up to the burst in burstMs; without one: never, after any gap or window (DECISIONS 113)", () => {
    let t = 10_000;
    let active = true;
    const g = new PushGate(
      () => t,
      () => active,
    );
    for (let k = 0; k < NAV_GATE.burst; k++) expect(g.allow()).toBe(true);
    expect(g.allow()).toBe(false);
    t += NAV_GATE.burstMs;
    expect(g.allow()).toBe(true); // the burst window moved on
    active = false;
    for (let k = 0; k < 2 * NAV_GATE.windowMax; k++) {
      t += NAV_GATE.gapMs + 1;
      expect(g.allow(), `no tap, try ${k}`).toBe(false);
    }
    t += NAV_GATE.windowMs;
    expect(g.allow()).toBe(false);
    active = true;
    expect(g.allow()).toBe(true);
  });

  it("a missing userActivation counts as none: nothing switches", () => {
    let t = 5000;
    const g = new PushGate(
      () => t,
      () => {
        throw new Error("no API");
      },
    );
    for (let k = 0; k < 3; k++) {
      expect(g.allow()).toBe(false);
      t += NAV_GATE.windowMs;
    }
  });
});

/** A memory history that keeps the path of each entry, as the top window does. */
class PathHistory extends MemoryHistory {
  readonly paths: (string | undefined)[] = [];
  override pushState(state: unknown, _h?: string, path?: string): void {
    super.pushState(state);
    this.paths.push(path);
  }
}

function deckNav(top: MemoryHistory, over: Partial<NavDeps> = {}) {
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
    expect(nav.onScreen).toBe(false);
    expect([top.length, top.state]).toEqual([1, A_ENTRY]);
    expect(nav.entry).toEqual({ kartka: NAV_VERSION, c: B, i: 0, h: "#borscht", r: "runbbbbb", b: "List" });
    expect(nav.enter(`/${B}/${A}~${LINK}/`)).toBe(true);
    expect(nav.onScreen).toBe(true);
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
    // A switch from a run of before 9.13 (the run ""): no f.
    expect(deckNav(new PathHistory(), { run: "runccccc", label: "", from: "", hidden: true }).nav.entry).not.toHaveProperty("f");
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

  it("enter is false and changes nothing when the top pushState throws", () => {
    const top = new PathHistory();
    top.pushState = () => {
      throw new Error("SecurityError");
    };
    const { nav } = deckNav(top, { run: "runbbbbb", label: "", hidden: true });
    expect(nav.enter(`/${B}/${A}~${LINK}/`)).toBe(false);
    expect(nav.onScreen).toBe(false);
  });

  it("park writes the position, sets last, and stops touching the top history", async () => {
    const top = new PathHistory();
    const { nav } = deckNav(top);
    expect(nav.onScreen).toBe(true);
    const run = nav.run;
    expect(run).toMatch(NAV_RUN_RE);
    expect(top.state).toEqual({ kartka: NAV_VERSION, c: B, i: 0, h: "", r: run });
    await nav.call("nav.push", { kind: "view", e: "k.abc.1", h: "#a" });
    await nav.call("ui.pos", { y: 300 });
    nav.park();
    expect(nav.onScreen).toBe(false);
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
    expect(nav.onScreen).toBe(true);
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

  it("owns only entries of its run; an entry from before 9.13 is the run \"\"", () => {
    const top = new PathHistory();
    top.replaceState({ kartka: NAV_VERSION, c: B, i: 3, h: "" });
    const { nav } = deckNav(top);
    expect(nav.run).toBe("");
    expect(nav.owns({ kartka: NAV_VERSION, c: B, i: 1, h: "" })).toBe(true);
    expect(nav.owns({ kartka: NAV_VERSION, c: B, i: 1, h: "", r: "runbbbbb" })).toBe(false);
    expect(nav.owns({ kartka: NAV_VERSION, c: A, i: 1, h: "" })).toBe(false);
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
    for (const p of [{ id: B }, { id: B, row: "borscht" }, { id: B, row: "a-b_C9", title: "List" }, { id: B, title: "x".repeat(NAV_TITLE_MAX) }]) {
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
      { id: B, title: "x".repeat(NAV_TITLE_MAX + 1) },
      { id: B, title: 5 },
    ]) {
      const r = call(p);
      expect(r.ok, JSON.stringify(p)).toBe(false);
      if (!r.ok) expect(r.failure.error.code).toBe(RPC_ERROR.invalidParams);
    }
  });
});

describe("windowHistory with a path (the follow address)", () => {
  afterEach(() => history.replaceState(null, "", "/"));

  it("a path from cardPath becomes the address, with the window's own search and the fragment", () => {
    history.replaceState(null, "", `/${A}/${LINK}/?x=1#old`);
    const top = windowHistory(window);
    const path = cardPath({ id: A, token: LINK }, B)!;
    top.pushState({ kartka: NAV_VERSION, c: B, i: 0, h: "#borscht" }, "#borscht", path);
    expect([location.pathname, location.search, location.hash]).toEqual([path, "?x=1", "#borscht"]);
    expect(history.state).toMatchObject({ c: B });
    // Without a path the address keeps its path (16.2).
    top.pushState({ kartka: NAV_VERSION, c: B, i: 1, h: "#p" }, "#p");
    expect([location.pathname, location.hash]).toEqual([path, "#p"]);
    // A fragment that is not a nav hash is left out.
    top.pushState({ kartka: NAV_VERSION, c: B, i: 2, h: "" }, "#a b", path);
    expect(location.hash).toBe("");
  });

  // The guard is the path form and parseLocation (an id and a token segment); the token itself is the server's to
  // check, and the deck passes only cardPath's result.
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
      "",
    ]) {
      expect(() => top.pushState({}, "", bad), JSON.stringify(bad)).toThrow(TypeError);
    }
    expect(history.length).toBe(len);
    expect([location.pathname, history.state]).toEqual([`/${A}/${LINK}/`, { keep: 1 }]);
  });
});
