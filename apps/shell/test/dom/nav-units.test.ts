// Navigation inside a card, the top document's half (ARCHITECTURE 9.12): the push gate, the clamp, the
// entry check, the navigator over a memory history, and the bridge checks of the nav.* methods and ui.pos.
import { RPC_ERROR } from "@kartka/proto/bridge";
import { NAV_ENTRIES_MAX, NAV_STATE_MAX_BYTES, NAV_VERSION, type NavPos, type NavStateParams } from "@kartka/proto/nav";
import { NAV_GATE } from "@kartka/proto/pacing";
import type { ArtifactId } from "@kartka/proto/ids";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCall } from "../../src/client/checks.ts";
import {
  clampStep,
  isNavEntry,
  NAV_RUN_RE,
  Navigator,
  POP_WAIT_MS,
  PushGate,
  TOP_WRITE_MS,
  type HistoryLike,
  type NavDeps,
  type NavEntry,
} from "../../src/shell/nav.ts";
import { IndexedHistory, tick } from "./shell-fakes.ts";

const C = "abc123def456" as ArtifactId;
/** The run of setup's navigator, so that its entries are known (a navigator with no `run` makes its own). */
const RUN = "run0test";
const NOW = Date.UTC(2026, 11, 23, 12);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------------------------------------

describe("PushGate", () => {
  function gate(start = 0) {
    let t = start;
    let active = false;
    const g = new PushGate(
      () => t,
      () => active,
    );
    return {
      g,
      at: (ms: number) => {
        t = ms;
      },
      act: (v: boolean) => {
        active = v;
      },
    };
  }

  it("a clock that starts at 0 still allows the first push without an activation", () => {
    const { g } = gate(0);
    expect(g.decide(0, false)).toBe("push");
  });

  it("with an activation: at most `burst` pushes in `burstMs`", () => {
    const { g, at, act } = gate(10_000);
    act(true);
    for (let k = 0; k < NAV_GATE.burst; k++) {
      at(10_000 + k * 100);
      expect(g.decide(k, false), `push ${k}`).toBe("push");
    }
    at(10_000 + NAV_GATE.burst * 100);
    expect(g.decide(NAV_GATE.burst, false)).toBe("refuse");
    at(10_000 + NAV_GATE.burstMs + 100);
    expect(g.decide(NAV_GATE.burst, false)).toBe("push");
  });

  it("without an activation: one push per gap, at most windowMax in windowMs", () => {
    const { g, at } = gate(50_000);
    expect(g.decide(0, false)).toBe("push");
    at(50_000 + NAV_GATE.gapMs);
    expect(g.decide(1, false)).toBe("refuse");
    let t = 50_000;
    for (let k = 1; k < NAV_GATE.windowMax; k++) {
      t += NAV_GATE.gapMs + 1;
      at(t);
      expect(g.decide(k, false), `push ${k}`).toBe("push");
    }
    // Ten in the window: the eleventh waits until the first leaves it.
    t += NAV_GATE.gapMs + 1;
    at(t);
    expect(g.decide(10, false)).toBe("refuse");
    at(50_000 + NAV_GATE.windowMs + 1);
    expect(g.decide(10, false)).toBe("push");
  });

  it("without an activation, a push that replaces an entry above (open, close, open) needs no gap, up to windowMax", () => {
    const { g, at } = gate(50_000);
    expect(g.decide(0, false)).toBe("push"); // photo 1
    // Closed (the shell stepped back to 0); photo 2 within the gap: it only replaces entry 1.
    at(50_400);
    expect(g.decide(0, false)).toBe("refuse");
    expect(g.decide(0, false, true)).toBe("push");
    // These do not count against a push that grows the history, which still needs its gap.
    let t = 50_400;
    for (let k = 1; k < NAV_GATE.windowMax; k++) {
      t += 50;
      at(t);
      expect(g.decide(0, false, true), `reuse ${k}`).toBe("push");
    }
    t += 50;
    at(t);
    expect(g.decide(0, false, true)).toBe("refuse");
    at(50_000 + NAV_GATE.gapMs + 1);
    expect(g.decide(1, false)).toBe("push");
  });

  it("merges a push within mergeMs only while the last push's entry is current", () => {
    const { g, at, act } = gate(1000);
    act(true);
    expect(g.decide(0, false)).toBe("push");
    at(1000 + NAV_GATE.mergeMs - 1);
    expect(g.decide(1, true)).toBe("merge");
    expect(g.decide(1, false)).toBe("push");
    at(1000 + 500);
    expect(g.decide(2, true)).toBe("push");
  });

  it("refuses a push past NAV_ENTRIES_MAX", () => {
    const { g, act } = gate(1000);
    act(true);
    expect(g.decide(NAV_ENTRIES_MAX - 1, false)).toBe("refuse");
    expect(g.decide(NAV_ENTRIES_MAX - 2, false)).toBe("push");
  });

  it("a missing or throwing userActivation counts as none", () => {
    const g = new PushGate(
      () => 5000,
      () => {
        throw new TypeError("no userActivation");
      },
    );
    expect(g.decide(0, false)).toBe("push");
    expect(g.decide(1, false)).toBe("refuse");
  });
});

describe("clampStep", () => {
  it("stays inside [0, last]", () => {
    expect(clampStep(0, 3, -1)).toBe(0);
    expect(clampStep(2, 3, -1)).toBe(1);
    expect(clampStep(2, 3, -5)).toBe(0);
    expect(clampStep(2, 3, 5)).toBe(3);
    expect(clampStep(1, 1, 1)).toBe(1);
  });
});

describe("isNavEntry", () => {
  const good: NavEntry = {
    kartka: NAV_VERSION,
    c: C,
    i: 2,
    p: "sub/b.html",
    e: "abc.1",
    h: "#x",
    s: { a: 1 },
    d: true,
    z: "0:",
    pos: { y: 10, a: "r1", ay: -4 },
    r: RUN,
  };

  it("takes a well-formed entry of this card only", () => {
    expect(isNavEntry(good, C)).toBe(true);
    expect(isNavEntry({ kartka: 1, c: C, i: 0, h: "", r: RUN }, C)).toBe(true);
    expect(isNavEntry(good, "zzz999zzz999" as ArtifactId)).toBe(false);
    expect(isNavEntry({ ...good, kartka: 2 }, C)).toBe(false);
    expect(isNavEntry(null, C)).toBe(false);
  });

  it("refuses bad fields", () => {
    for (const bad of [
      { i: -1 },
      { i: NAV_ENTRIES_MAX },
      { i: 1.5 },
      { h: "#a:~:text=b" },
      { h: "x" },
      { h: "#" },
      { p: "../a.html" },
      { p: "_a.html" },
      { p: "a.txt" },
      { e: "bad key!" },
      { z: "x" },
      { d: false },
      { s: "x".repeat(NAV_STATE_MAX_BYTES) },
      { pos: { y: 1, a: "r" } },
      { pos: { y: -1 } },
      { extra: 1 },
    ]) {
      expect(isNavEntry({ ...good, ...bad }, C), JSON.stringify(bad).slice(0, 60)).toBe(false);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------

/** A memory history with a fragment at start, a write that can fail, and a count of writes. */
class TestHistory extends IndexedHistory {
  override readonly hash: string;
  fail = 0;
  writes = 0;
  pushes = 0;
  /** Added to the next go(n) once: the browser lands on another entry than the one asked for. */
  skew = 0;
  constructor(hash = "") {
    super();
    this.hash = hash;
  }
  override replaceState(state: unknown): void {
    this.writes++;
    if (this.fail > 0) {
      this.fail--;
      throw new DOMException("too many calls", "SecurityError");
    }
    super.replaceState(state);
  }
  override pushState(state: unknown): void {
    this.pushes++;
    super.pushState(state);
  }
  override go(n: number): void {
    const skew = this.skew;
    this.skew = 0;
    super.go(n + skew);
  }
}

function setup(history: HistoryLike = new TestHistory(), over: Partial<NavDeps> = {}) {
  let active = true;
  const states: NavStateParams[] = [];
  let remounts = 0;
  const nav = new Navigator({
    card: C,
    history,
    clock: () => Date.now(),
    activation: () => active,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
    run: RUN,
    ...over,
  });
  nav.attach({ state: (p) => void states.push(p), remount: () => void remounts++ });
  const top = (): NavEntry => history.state as NavEntry;
  return {
    nav,
    history,
    states,
    remounts: () => remounts,
    top,
    act: (v: boolean) => {
      active = v;
    },
    push: (p: Parameters<Navigator["call"]>[1]) => nav.call("nav.push", p as never),
    view: (e: string, h = "", s?: unknown) =>
      nav.call("nav.push", { kind: "view", e, h, ...(s === undefined ? {} : { s }) } as never),
    pos: (p: NavPos) => nav.call("ui.pos", p),
    step: async (n: number) => {
      const p = nav.call("nav.step", { n });
      await tick();
      return p;
    },
    /** Time passes past the merge window and the write throttle. */
    later: async (ms = TOP_WRITE_MS + 1) => {
      vi.advanceTimersByTime(ms);
      await tick();
    },
  };
}

describe("Navigator over a memory history", () => {
  it("a first open writes the card's first entry, with a fragment only when it is in form", () => {
    const a = setup(new TestHistory("#photo-3"));
    expect(a.top()).toEqual({ kartka: NAV_VERSION, c: C, i: 0, h: "#photo-3", r: RUN });
    expect(a.nav.start()).toEqual({ i: 0, h: "#photo-3" });
    expect(a.nav.canBack).toBe(false);
    const b = setup(new TestHistory("#:~:text=x"));
    expect(b.top()).toEqual({ kartka: NAV_VERSION, c: C, i: 0, h: "", r: RUN });
    // Whoever writes the link chooses the fragment, and the page reads it: a plain key only (9.12 "A first open").
    for (const bad of [
      "#%3Cimg%20src=x%20onerror=alert(1)%3E",
      "#');fetch(1)//",
      "#a b",
      "#x%",
      "#%",
      "#%E0%A4",
      `#${"a".repeat(256)}`,
    ]) {
      expect(setup(new TestHistory(bad)).top().h, bad).toBe("");
    }
    expect(setup(new TestHistory("#%D1%84%D0%BE%D1%82%D0%BE-2")).top().h).toBe("#%D1%84%D0%BE%D1%82%D0%BE-2");
    expect(setup(new TestHistory("#r050.b_1")).top().h).toBe("#r050.b_1");
    // The place rule (decision 128): the fragment stays byte for byte, `=`, `~`, a last slash and small hex letters too.
    expect(setup(new TestHistory("#a=b")).top().h).toBe("#a=b");
    expect(setup(new TestHistory("#a~b")).top().h).toBe("#a~b");
    expect(setup(new TestHistory("#week/2/")).top().h).toBe("#week/2/");
    expect(setup(new TestHistory("#tag=R%26D")).top().h).toBe("#tag=R%26D");
    expect(setup(new TestHistory("#%d1%84")).top().h).toBe("#%d1%84");
  });

  it("every entry carries a run key; a reload on an entry from before 9.13 (no r) is a first open of a new run (item B4)", () => {
    const h = new TestHistory("#photo-3");
    h.replaceState({ kartka: NAV_VERSION, c: C, i: 2, e: "abc.1", h: "#q=1&t=2" });
    const a = setup(h, { run: undefined });
    expect(a.nav.run).toMatch(NAV_RUN_RE);
    expect(a.nav.start()).toEqual({ i: 0, h: "#photo-3" });
    expect(a.top()).toEqual({ kartka: NAV_VERSION, c: C, i: 0, h: "#photo-3", r: a.nav.run });
  });

  it("a page-made fragment that is not a plain key comes back from the entry after a reload", () => {
    const h = new TestHistory();
    h.replaceState({ kartka: NAV_VERSION, c: C, i: 0, e: "abc.1", h: "#q=1&t=2", r: RUN });
    expect(setup(h).nav.start()).toEqual({ i: 0, e: "abc.1", h: "#q=1&t=2" });
  });

  it("a push writes the left entry's position first, then makes entry i + 1", async () => {
    const a = setup();
    await a.nav.call("nav.replace", { kind: "view", e: "r.1", h: "" });
    await a.later();
    await a.pos({ y: 300, a: "row-7", ay: 12 });
    await a.later(5);
    expect(await a.view("r.2", "#photo", { photo: 3 })).toEqual({ pushed: true, i: 1 });
    const h = a.history as TestHistory;
    expect(h.index).toBe(1);
    expect(a.top()).toEqual({ kartka: NAV_VERSION, c: C, i: 1, e: "r.2", h: "#photo", s: { photo: 3 }, r: RUN });
    expect(a.nav.canBack).toBe(true);
    // Back: the entry left has its position.
    await a.step(-1);
    expect(a.states.at(-1)).toEqual({ i: 0, e: "r.1", h: "", pos: { y: 300, a: "row-7", ay: 12 } });
    expect(h.index).toBe(0);
  });

  it("a second push from the same tap merges: a dialog over a view is one entry", async () => {
    const a = setup();
    await a.view("r.2", "#v");
    expect(await a.push({ kind: "dialog" })).toEqual({ pushed: true, i: 1 });
    expect((a.history as TestHistory).length).toBe(2);
    expect(a.top()).toMatchObject({ i: 1, e: "r.2", h: "#v", d: true });
  });

  it("refused: a view push becomes a replace, an overlay push changes nothing", async () => {
    const a = setup();
    a.act(false);
    // The fallback allows the first push; the next one within NAV_GATE.gapMs (past the merge window) is refused.
    expect(await a.view("r.2", "#a")).toEqual({ pushed: true, i: 1 });
    await a.later(NAV_GATE.mergeMs + 50);
    expect(await a.view("r.3", "#b", { b: 1 })).toEqual({ pushed: false, i: 1 });
    expect(await a.push({ kind: "zoom", z: "0:" })).toEqual({ pushed: false, i: 1 });
    expect((a.history as TestHistory).length).toBe(2);
    await a.later();
    expect(a.top()).toEqual({ kartka: NAV_VERSION, c: C, i: 1, e: "r.3", h: "#b", s: { b: 1 }, r: RUN });
  });

  it("without an activation, open, close and open again within the gap makes an entry again", async () => {
    const a = setup();
    a.act(false);
    expect(await a.push({ kind: "zoom", z: "0:" })).toEqual({ pushed: true, i: 1 });
    await a.step(-1);
    expect(a.nav.entry.i).toBe(0);
    await a.later(NAV_GATE.mergeMs + 50); // well within gapMs
    // Entry 1 is above: the push replaces it, and the history does not grow.
    expect(await a.push({ kind: "zoom", z: "1:" })).toEqual({ pushed: true, i: 1 });
    expect((a.history as TestHistory).length).toBe(2);
    // At the top of the run the gap still holds.
    await a.later(NAV_GATE.mergeMs + 50);
    expect(await a.push({ kind: "zoom", z: "2:" })).toEqual({ pushed: false, i: 1 });
  });

  it("the cap: no entry past NAV_ENTRIES_MAX", async () => {
    const a = setup();
    for (let k = 1; k < NAV_ENTRIES_MAX; k++) {
      await a.later(NAV_GATE.burstMs / NAV_GATE.burst + 1);
      expect((await a.view(`r.${k}`, "#x")).i).toBe(k);
    }
    await a.later(NAV_GATE.burstMs);
    expect(await a.view("r.x", "#y")).toEqual({ pushed: false, i: NAV_ENTRIES_MAX - 1 });
  });

  it("a page's step stays inside the card; at the first entry with a view open it shows the base view", async () => {
    const a = setup(new TestHistory("#photo-3"));
    await a.step(-1);
    expect(a.states).toHaveLength(1);
    const st = a.states[0]!;
    expect(st).toMatchObject({ i: 0, h: "" });
    expect(st.e).toMatch(/^k\./);
    expect(a.top()).toMatchObject({ i: 0, h: "", e: st.e });
    // Nothing open: a step back does nothing at all.
    await a.step(-1);
    await a.step(5);
    expect(a.states).toHaveLength(1);
  });

  it("clamps a long step to the card's run, and waits for the traversal before the next call", async () => {
    const a = setup();
    await a.view("r.1", "#a");
    await a.later(NAV_GATE.mergeMs);
    await a.view("r.2", "#b");
    const h = a.history as TestHistory;
    const back = a.nav.call("nav.step", { n: -50 });
    const push = a.view("r.3", "#c");
    await tick();
    // The push waited for the traversal's pop: it starts from entry 0.
    expect(await push).toEqual({ pushed: true, i: 1 });
    await back;
    expect(h.index).toBe(1);
    expect(a.states[0]).toMatchObject({ i: 0 });
  });

  it("a step the browser ignores frees the queue after POP_WAIT_MS", async () => {
    const h = new TestHistory();
    const a = setup(h);
    await a.view("r.1", "#a");
    vi.spyOn(h, "go").mockImplementation(() => {});
    const back = a.nav.call("nav.step", { n: -1 });
    let done = false;
    void back.then(() => (done = true));
    await tick();
    expect(done).toBe(false);
    vi.advanceTimersByTime(POP_WAIT_MS);
    await tick();
    expect(done).toBe(true);
  });

  it("after a reload `last` is the current entry; a traversal raises it", async () => {
    const h = new TestHistory();
    const a = setup(h);
    await a.view("r.1", "#a");
    await a.later(NAV_GATE.mergeMs);
    await a.view("r.2", "#b");
    await a.step(-1);
    a.nav.detach();
    // A new shell document over the same history: it starts at entry 1 and does not know entry 2 yet.
    const b = setup(h);
    expect(b.top()).toMatchObject({ i: 1, e: "r.1" });
    await b.step(1);
    expect(h.index).toBe(1);
    expect(b.states).toEqual([]);
    // The browser's own Forward still works, and the navigator follows it.
    h.go(1);
    await tick();
    expect(b.states.at(-1)).toMatchObject({ i: 2, e: "r.2" });
    await b.step(-1);
    await b.step(1);
    expect(h.index).toBe(2);
  });

  it("follows the entry that arrives, not the step it asked for", async () => {
    const h = new TestHistory();
    const a = setup(h);
    for (let k = 1; k <= 3; k++) {
      await a.later(NAV_GATE.mergeMs);
      await a.view(`r.${k}`, `#v${k}`);
    }
    // The browser skips an entry (Chromium's intervention): a step of -1 lands two down.
    vi.spyOn(h, "go").mockImplementationOnce(() => IndexedHistory.prototype.go.call(h, -2));
    await a.step(-1);
    expect(a.states.at(-1)).toMatchObject({ i: 1, e: "r.1" });
    expect(a.nav.entry.i).toBe(1);
  });

  it("Forward gets the position from memory when the top entry did not have it yet", async () => {
    const h = new TestHistory();
    const a = setup(h);
    await a.view("r.1", "#a");
    // Within TOP_WRITE_MS of the push's write: kept in memory, written later.
    await a.pos({ y: 900 });
    expect(a.top().pos).toBeUndefined();
    // The browser's Back, then its Forward.
    h.go(-1);
    await tick();
    h.go(1);
    await tick();
    expect(a.states.at(-1)).toEqual({ i: 1, e: "r.1", h: "#a", pos: { y: 900 } });
  });

  it("nav.replace and ui.pos write the top at most once per TOP_WRITE_MS, and at once before a push", async () => {
    const h = new TestHistory();
    const a = setup(h);
    // The first entry was written at attach; a second later the next change goes at once.
    await a.later();
    const w0 = h.writes;
    await a.nav.call("nav.replace", { kind: "view", e: "r.1", h: "#a" });
    expect(h.writes).toBe(w0 + 1);
    await a.nav.call("nav.replace", { kind: "view", e: "r.1", h: "#b" });
    await a.pos({ y: 40 });
    expect(h.writes).toBe(w0 + 1);
    expect(a.top().h).toBe("#a");
    await a.later(TOP_WRITE_MS);
    expect(h.writes).toBe(w0 + 2);
    expect(a.top()).toMatchObject({ h: "#b", pos: { y: 40 } });
    await a.pos({ y: 80 });
    expect(a.top().pos).toEqual({ y: 40 });
    await a.view("r.2", "#c");
    expect(h.writes).toBe(w0 + 3);
    expect(h.index).toBe(1);
    h.go(-1);
    await tick();
    expect(h.state).toMatchObject({ i: 0, pos: { y: 80 } });
  });

  it("a top write that throws is kept and written again", async () => {
    const h = new TestHistory();
    const a = setup(h);
    await a.later();
    h.fail = 1;
    await a.nav.call("nav.replace", { kind: "view", e: "r.1", h: "#a" });
    expect(a.top().e).toBeUndefined();
    await a.later();
    await a.pos({ y: 5 });
    expect(a.top()).toMatchObject({ e: "r.1", h: "#a", pos: { y: 5 } });
  });

  it("save writes the last position at once (pagehide, hidden)", async () => {
    const a = setup();
    await a.later();
    await a.pos({ y: 10 });
    await a.pos({ y: 20 });
    expect(a.top().pos).toEqual({ y: 10 });
    a.nav.save();
    expect(a.top().pos).toEqual({ y: 20 });
  });

  it("a push of another file asks for a new frame; a traversal to another file too", async () => {
    const h = new TestHistory();
    const a = setup(h);
    expect(a.nav.frame()).toEqual({ p: null, h: "", at: { i: 0, h: "" } });
    expect(await a.nav.call("nav.push", { kind: "view", e: "r.1", h: "#top", p: "b/c.html" })).toEqual({
      pushed: true,
      i: 1,
    });
    expect(a.remounts()).toBe(1);
    expect(a.nav.frame()).toMatchObject({ p: "b/c.html", h: "#top", at: { i: 1, e: "r.1", h: "#top" } });
    // Back to index.html: another file than the frame's.
    await a.step(-1);
    expect(a.remounts()).toBe(2);
    expect(a.states).toEqual([]);
    expect(a.nav.frame().p).toBeNull();
    // A refused file push still opens the file (rt prevented the click).
    a.act(false);
    await a.later(10);
    await a.nav.call("nav.push", { kind: "view", e: "r.2", h: "", p: "index.html" });
    expect(a.remounts()).toBe(3);
  });

  it("a rebuild at a page-dialog entry steps back quietly; a zoom entry stays", async () => {
    const h = new TestHistory();
    const a = setup(h);
    await a.nav.call("nav.replace", { kind: "view", e: "r.1", h: "" });
    await a.pos({ y: 50 });
    await a.push({ kind: "dialog" });
    expect(h.index).toBe(1);
    const f = a.nav.frame();
    expect(f.at).toEqual({ i: 0, e: "r.1", h: "", pos: { y: 50 } });
    await tick();
    expect(h.index).toBe(0);
    expect(a.states).toEqual([]);
    expect(a.nav.canBack).toBe(false);

    await a.later();
    await a.push({ kind: "zoom", z: "2:garden" });
    expect(a.nav.frame().at).toMatchObject({ i: 1, z: "2:garden" });
    expect(h.index).toBe(1);
  });

  it("a quiet step is good for one pop only: a pop elsewhere and the pops after it reach the frame", async () => {
    const h = new TestHistory();
    const a = setup(h);
    await a.nav.call("nav.replace", { kind: "view", e: "r.0", h: "" });
    await a.view("r.1", "#v1");
    await a.later();
    await a.push({ kind: "dialog" });
    expect(h.index).toBe(2);
    // The browser skips an entry: the quiet step back lands at i = 0, not at i = 1.
    h.skew = -1;
    expect(a.nav.frame().at).toMatchObject({ i: 1, e: "r.1", h: "#v1" });
    await tick();
    expect(h.index).toBe(0);
    expect(a.states.map((s) => s.i)).toEqual([0]);
    // A later pop at i = 1 is the person's Forward, not the quiet step.
    h.go(1);
    await tick();
    expect(a.states.map((s) => s.i)).toEqual([0, 1]);
    expect(a.states[1]).toMatchObject({ e: "r.1", h: "#v1" });
  });

  it("a reload at a page-dialog entry only drops d", () => {
    const h = new TestHistory();
    h.replaceState({ kartka: 1, c: C, i: 0, h: "", r: RUN });
    h.pushState({ kartka: 1, c: C, i: 1, e: "r.1", h: "#v", d: true, r: RUN });
    const a = setup(h);
    expect(a.top()).toEqual({ kartka: 1, c: C, i: 1, e: "r.1", h: "#v", r: RUN });
    expect(h.index).toBe(1);
  });

  it("ignores a popstate that is not this card's entry", async () => {
    const h = new TestHistory();
    const a = setup(h);
    await a.view("r.1", "#a");
    // Entries the navigator never made: one the person typed (no state) and another card's.
    h.pushState(null);
    h.pushState({ kartka: 1, c: "zzz999zzz999", i: 0, h: "" });
    h.go(-1);
    await tick();
    h.go(1);
    await tick();
    expect(a.states).toEqual([]);
    expect(a.nav.entry.i).toBe(1);
  });

  it("back() steps once only above the first entry, and onChange follows canBack", async () => {
    const h = new TestHistory();
    const a = setup(h);
    const seen: boolean[] = [];
    a.nav.onChange = () => seen.push(a.nav.canBack);
    a.nav.back();
    await tick();
    expect(h.index).toBe(0);
    await a.view("r.1", "#a");
    a.nav.back();
    await tick(40);
    expect(h.index).toBe(0);
    expect(seen).toEqual([true, false]);
  });
});

// ---------------------------------------------------------------------------------------------------------

describe("bridge checks of nav.* and ui.pos", () => {
  const verdict = (method: string, params?: unknown): string => {
    const r = parseCall(
      params === undefined ? { jsonrpc: "2.0", id: 1, method } : { jsonrpc: "2.0", id: 1, method, params },
    );
    if (r.ok) return "ok";
    return r.failure.error.data?.code ?? String(r.failure.error.code);
  };

  it("takes every method with good params", () => {
    expect(verdict("nav.push", { kind: "view", e: "ab.1", h: "#x", s: { a: [1, "b"] }, p: "sub/b.html" })).toBe("ok");
    expect(verdict("nav.push", { kind: "view", e: "ab.1", h: "" })).toBe("ok");
    expect(verdict("nav.push", { kind: "dialog" })).toBe("ok");
    expect(verdict("nav.push", { kind: "zoom", z: "12:garden" })).toBe("ok");
    expect(verdict("nav.replace", { kind: "view", e: "ab.1", h: "#x", s: null })).toBe("ok");
    expect(verdict("nav.replace", { kind: "zoom", z: "0:" })).toBe("ok");
    expect(verdict("nav.step", { n: -1 })).toBe("ok");
    expect(verdict("nav.step", { n: 50 })).toBe("ok");
    expect(verdict("nav.ready")).toBe("ok");
    expect(verdict("ui.pos", { y: 0 })).toBe("ok");
    expect(verdict("ui.pos", { y: 1200, a: "row-1", ay: -30 })).toBe("ok");
  });

  it("refuses extra keys, bad kinds and the wrong method's shape", () => {
    expect(verdict("nav.push", { kind: "view", e: "a", h: "", x: 1 })).toBe("invalid");
    expect(verdict("nav.push", { kind: "dialog", e: "a" })).toBe("invalid");
    expect(verdict("nav.push", { kind: "page" })).toBe("invalid");
    expect(verdict("nav.replace", { kind: "dialog" })).toBe("invalid");
    expect(verdict("nav.replace", { kind: "view", e: "a", h: "", p: "b.html" })).toBe("invalid");
    expect(verdict("nav.ready", {})).toBe("invalid");
    expect(verdict("nav.step", { n: 1, x: 1 })).toBe("invalid");
    expect(verdict("ui.pos", { y: 1, z: 2 })).toBe("invalid");
  });

  it("a state of 16,384 bytes passes; 16,385 is too_large; a non-JSON state is invalid", () => {
    // A JSON string is its characters plus two quotes.
    const fits = "a".repeat(NAV_STATE_MAX_BYTES - 2);
    expect(verdict("nav.push", { kind: "view", e: "a", h: "", s: fits })).toBe("ok");
    expect(verdict("nav.push", { kind: "view", e: "a", h: "", s: `${fits}a` })).toBe("too_large");
    expect(verdict("nav.replace", { kind: "view", e: "a", h: "", s: `${fits}a` })).toBe("too_large");
    expect(verdict("nav.push", { kind: "view", e: "a", h: "", s: new Date(0) })).toBe("invalid");
    expect(verdict("nav.push", { kind: "view", e: "a", h: "", s: { n: Number.NaN } })).toBe("invalid");
  });

  it("checks the fragment, the key, the file and the zoom key", () => {
    const view = (o: Record<string, unknown>) => verdict("nav.push", { kind: "view", e: "a", h: "", ...o });
    expect(view({ h: "#a:~:text=b" })).toBe("invalid");
    expect(view({ h: `#${"a".repeat(256)}` })).toBe("invalid");
    expect(view({ h: `#${"a".repeat(255)}` })).toBe("ok");
    expect(view({ h: "#" })).toBe("invalid");
    expect(view({ h: "#a b" })).toBe("invalid");
    expect(view({ e: "" })).toBe("invalid");
    expect(view({ e: "a".repeat(33) })).toBe("invalid");
    expect(view({ p: "../a.html" })).toBe("invalid");
    expect(view({ p: "a/../b.html" })).toBe("invalid");
    expect(view({ p: "_hidden.html" })).toBe("invalid");
    expect(view({ p: "a.js" })).toBe("invalid");
    expect(view({ p: `${"a".repeat(252)}.html` })).toBe("invalid");
    expect(view({ p: "index.htm" })).toBe("ok");
    expect(verdict("nav.push", { kind: "zoom", z: "x:" })).toBe("invalid");
    expect(verdict("nav.push", { kind: "zoom", z: `1:${"g".repeat(65)}` })).toBe("invalid");
    expect(verdict("nav.push", { kind: "zoom", z: "01:" })).toBe("invalid");
  });

  it("nav.step takes an integer with 1 <= |n| <= NAV_STEP_MAX", () => {
    for (const n of [0, 1.5, 51, -51, "1", null]) expect(verdict("nav.step", { n }), String(n)).toBe("invalid");
  });

  it("ui.pos: y within range, a and ay together", () => {
    expect(verdict("ui.pos", { y: 1, a: "r" })).toBe("invalid");
    expect(verdict("ui.pos", { y: 1, ay: 3 })).toBe("invalid");
    expect(verdict("ui.pos", { y: -1 })).toBe("invalid");
    expect(verdict("ui.pos", { y: 10_000_001 })).toBe("invalid");
    expect(verdict("ui.pos", { y: Number.POSITIVE_INFINITY })).toBe("invalid");
    expect(verdict("ui.pos", { y: 1, a: "", ay: 0 })).toBe("invalid");
    expect(verdict("ui.pos", { y: 1, a: "r".repeat(129), ay: 0 })).toBe("invalid");
  });

  it("a failure names its code and echoes nothing", () => {
    const r = parseCall({
      jsonrpc: "2.0",
      id: 7,
      method: "nav.push",
      params: { kind: "view", e: "a", h: "#secret token" },
    });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.failure).toEqual({
      jsonrpc: "2.0",
      id: 7,
      error: { code: RPC_ERROR.invalidParams, message: "Invalid params", data: { code: "invalid" } },
    });
  });
});
