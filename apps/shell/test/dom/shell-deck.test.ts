// Moving between cards in the link shell (ARCHITECTURE 9.13 items 2 and 3): the real
// Deck and the real Shell per card, with a fake socket per card, fake frames, a fake top history that keeps the path
// of each entry, and the real bar, toast and line in the DOM. The pages are the bridge's far end (shell-fakes Page): they
// post what rt would post.
import { RPC_ERROR } from "@kartka/proto/bridge";
import { NAV_GO_MAX_MS, NAV_REVEAL_MAX_MS, NAV_VERSION, type NavStateParams } from "@kartka/proto/nav";
import { NAV_GATE } from "@kartka/proto/pacing";
import type { ArtifactId } from "@kartka/proto/ids";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addressOf, baseOf } from "../../src/paths.ts";
import { linkAccess } from "../../src/client/access.ts";
import { Shell } from "../../src/client/shell.ts";
import { memoryStore } from "../../src/client/storage.ts";
import { BACKOFF_BASE_MS } from "../../src/client/conn.ts";
import { NOTE_TEXT, STATUS_TEXT } from "../../src/shell/strings.ts";
import { Deck, type DeckNote, type NetToast } from "../../src/shell/deck.ts";
import {
  FOLD_MS,
  LINE_MIN_MS,
  NOTE_ACTION_MS,
  NOTE_ARM_MS,
  NOTE_MS,
  OFFLINE_MS,
  ONLINE_MS,
  OPENING_MS,
} from "../../src/shell/timing.ts";
import { BACK_TOP, backPill, PILL_LABEL_MAX } from "../../src/shell/views/pill.ts";
import { cardBox } from "../../src/shell/stage.ts";
import { toastView } from "../../src/shell/views/toast.ts";
import { NAV_RUN_RE, Navigator, type HistoryLike, type NavEntry } from "../../src/shell/nav.ts";
import {
  CONTENT,
  fakeClock,
  FakeFrame,
  FakeMessageChannel,
  FakeSocket,
  HOUR,
  Page,
  said,
  tick,
  welcome,
  type Said,
} from "./shell-fakes.ts";

const A = "aaaaaaaaaaaa" as ArtifactId;
const B = "bbbbbbbbbbbb" as ArtifactId;
const C = "cccccccccccc" as ArtifactId;
const LINK = "Ab3_x-Z9.SECRETSECRETSECRETSECR";
const OWNER = "oMember01.1900000000.OWNERSECRETOWNERSECRET";
const NOW = Date.UTC(2026, 11, 23, 12);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(NOW);
  vi.stubGlobal("MessageChannel", FakeMessageChannel);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

/** The top window's history: entries with their paths, a traversal reported in a microtask as popstate is. */
class Top implements HistoryLike {
  /** The place the current address names, as a fragment (windowHistory: paths.ts placeHashAt). */
  get hash(): string {
    return this.entries[this.at]!.h;
  }
  entries: { state: unknown; path: string; h: string }[];
  at = 0;
  readonly pushes: { path: string; h: string; state: unknown }[] = [];
  readonly gos: number[] = [];
  private readonly listeners = new Set<(s: unknown, ua?: boolean) => void>();

  constructor(path: string) {
    this.entries = [{ state: null, path, h: "" }];
  }
  get state(): unknown {
    return structuredClone(this.entries[this.at]!.state);
  }
  get length(): number {
    return this.entries.length;
  }
  /** The path of the current entry, without its query. */
  get pathname(): string {
    return this.entries[this.at]!.path.split("?")[0]!;
  }
  get search(): string {
    const p = this.entries[this.at]!.path;
    return p.includes("?") ? p.slice(p.indexOf("?")) : "";
  }
  /** The address of the current entry. */
  get url(): string {
    return this.entries[this.at]!.path + this.entries[this.at]!.h;
  }
  /** As windowHistory: a link path, or a signed-in address in its canonical form, which carries its own query. */
  private check(path: string | undefined): string {
    if (path === undefined) return this.entries[this.at]!.path;
    const q = path.indexOf("?");
    const base = baseOf(q < 0 ? path : path.slice(0, q), q < 0 ? "" : path.slice(q));
    if (base === null || base.path + base.query !== path) throw new TypeError("path");
    return path;
  }
  pushState(state: unknown, h: string, path?: string): void {
    const e = { state: structuredClone(state), path: this.check(path), h };
    this.entries.splice(this.at + 1, this.entries.length, e);
    this.at++;
    this.pushes.push(structuredClone(e));
  }
  replaceState(state: unknown, h: string): void {
    this.entries[this.at] = { state: structuredClone(state), path: this.check(undefined), h };
  }
  /** `ua`: the browser animates this traversal itself (a swipe back, PopStateEvent.hasUAVisualTransition). */
  go(delta: number, ua = false): void {
    this.gos.push(delta);
    const to = this.at + delta;
    if (delta === 0 || to < 0 || to >= this.entries.length) return;
    this.at = to;
    const s = this.state;
    queueMicrotask(() => {
      for (const cb of this.listeners) cb(s, ua);
    });
  }
  onPop(cb: (s: unknown, ua?: boolean) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  /**
   * The person opens an address of this document with another fragment in the same tab (a second link): the browser
   * adds an entry with no state and fires popstate (`pop`) and hashchange (the caller's deck.onHashChange).
   */
  paste(h: string, pop: boolean): void {
    const path = this.entries[this.at]!.path;
    this.entries.splice(this.at + 1, this.entries.length, { state: null, path, h });
    this.at++;
    if (pop) for (const cb of this.listeners) cb(null, false);
  }
  /** A top reload: the old document's listeners go; the entries stay. */
  unload(): void {
    this.listeners.clear();
  }
}

type Made = { id: ArtifactId; token: string; shell: Shell; nav: Navigator; box: HTMLElement; frames: FakeFrame[] };

/** `reload`: the Top of a rig whose document reloads; it keeps its entries and its place. */
function rig(token = LINK, reload?: Top) {
  document.body.innerHTML = '<p id="status" class="status"></p><main id="stage" class="stage"></main>';
  document.documentElement.removeAttribute("data-nav");
  const stage = document.getElementById("stage")!;
  reload?.unload();
  // An owner root's first address is /<A> (decisions 118, 128); a link's holds the link.
  const top = reload ?? new Top(addressOf(A, token)!);
  let reloads = 0;
  const opened: { id: ArtifactId; url: string }[] = [];
  const sockets: FakeSocket[] = [];
  const made: Made[] = [];
  /** What #status was told for the card on screen, in order (shell-fakes Said). */
  const states: Said[] = [];
  const notes: (DeckNote | null)[] = [];
  const nets: NetToast[] = [];
  const colds: boolean[] = [];
  const assigned: string[] = [];
  let active = true;
  const toast = toastView(document, stage, (p) => void assigned.push(p));
  const deck: Deck = new Deck({
    doc: document,
    history: top,
    location: top,
    reload: () => void reloads++,
    makeCard: (at, hooks) => {
      const box = cardBox(document, stage);
      const nav = new Navigator({
        card: at.id,
        history: top,
        clock: () => Date.now(),
        activation: () => active,
        setTimeout: (cb, ms) => setTimeout(cb, ms),
        clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
        run: at.run,
        label: at.label,
        from: at.from,
        hit: at.hit,
        deck: true,
        ...(at.hidden ? { hidden: true as const } : {}),
      });
      const frames: FakeFrame[] = [];
      const shell = new Shell({
        ...hooks,
        id: at.id,
        access: linkAccess(at.token),
        wsUrl: `wss://kartka.test/ws/${at.id}`,
        contentBase: CONTENT,
        uploadUrl: `/api/${at.id}/files`,
        socket: (url, protocols, on) => {
          const s = new FakeSocket(url, protocols, on);
          sockets.push(s);
          return s;
        },
        mountFrame: (src, name, o) => {
          const f = new FakeFrame(src, name, o?.wait === true);
          frames.push(f);
          return f;
        },
        storage: memoryStore(),
        session: memoryStore(),
        watchStorage: () => () => {},
        fetch: vi.fn(),
        openWindow: (url) => void opened.push({ id: at.id, url }),
        clock: fakeClock(),
        nav,
        top: () => (nav.label === null ? 0 : BACK_TOP),
      });
      made.push({ id: at.id, token: at.token, shell, nav, box, frames });
      return { shell, nav, box };
    },
    status: (s) => void states.push(said(s)),
    note: (n) => {
      notes.push(n);
      toast.note(n);
    },
    net: (n) => {
      nets.push(n);
      toast.net(n);
    },
    pill: backPill(document, stage, () => deck.back()),
    cold: (on) => void colds.push(on),
    clock: () => Date.now(),
    activation: () => active,
    random: (n) => crypto.getRandomValues(new Uint8Array(n)),
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  });

  /** The last socket of card `id`. */
  const sock = (id: ArtifactId): FakeSocket => {
    const s = sockets.filter((x) => x.url.endsWith(`/ws/${id}`)).at(-1);
    if (s === undefined) throw new Error(`no socket for ${id}`);
    return s;
  };
  const card = (id: ArtifactId): Made => {
    const m = made.filter((x) => x.id === id).at(-1);
    if (m === undefined) throw new Error(`no card ${id}`);
    return m;
  };
  /** The card's current frame says hello: the page's end of its port. */
  const hello = (id: ArtifactId): Page => {
    const f = card(id).frames.at(-1)!;
    deck.onWindowMessage({ source: f.window, data: { kartka: "hello", v: 1 } });
    const port = f.window.posted.at(-1)?.transfer[0];
    if (port === undefined) throw new Error("no port");
    return new Page(port as never);
  };
  const connect = (id: ArtifactId, over: Parameters<typeof welcome>[0] = {}): void => {
    const s = sock(id);
    s.on.open();
    s.recv(welcome(over));
  };
  /** Opens card A as the page's view `e` (rt's first nav.replace). */
  const startA = async (): Promise<Page> => {
    deck.start(A, token);
    connect(A);
    const page = hello(A);
    await page.call("nav.replace", { kind: "view", e: "pagea.1", h: "" });
    return page;
  };
  /** A switch from `page` to `to`, through welcome, hello and nav.ready: the new card on screen. */
  const go = async (page: Page, to: ArtifactId, row?: string, title?: string): Promise<Page> => {
    const r = await page.call("nav.go", {
      id: to,
      ...(row === undefined ? {} : { row }),
      ...(title === undefined ? {} : { title }),
    });
    expect(r).toEqual({ jsonrpc: "2.0", id: expect.anything(), result: null });
    connect(to);
    const p = hello(to);
    await p.call("nav.ready");
    return p;
  };
  const boxClass = (id: ArtifactId): string => card(id).box.className;
  const pillEl = (): HTMLElement => document.getElementById("back")!;
  const noteEl = (): HTMLElement => document.getElementById("note")!;
  const lineEl = (): HTMLElement => document.getElementById("line")!;
  /** html[data-nav]: the direction of the last swap. */
  const navDir = (): string | null => document.documentElement.getAttribute("data-nav");
  return {
    deck,
    top,
    get reloads() {
      return reloads;
    },
    opened,
    sockets,
    made,
    states,
    notes,
    nets,
    colds,
    assigned,
    sock,
    card,
    /** The live cards, oldest first: the ones whose box is in the stage (the deck's #stop takes it out). */
    live: (): ArtifactId[] => made.filter((m) => m.box.isConnected).map((m) => m.id),
    hello,
    connect,
    startA,
    go,
    boxClass,
    pillEl,
    noteEl,
    lineEl,
    navDir,
    act: (v: boolean) => {
      active = v;
    },
  };
}

const states = (p: Page): NavStateParams[] => p.notifications("nav.state");

/** The page answers the shell's last nav.probe, as rt would: busy or free. */
const pill = async (p: Page, busy: boolean): Promise<void> => {
  const n = p.notifications("nav.probe").at(-1)?.n;
  if (n === undefined) throw new Error("no nav.probe");
  await p.call("nav.busy", { n, busy });
};

describe("the address and the push", () => {
  it("from a link root: the socket gets <A>~<R>, nothing is pushed before welcome, then one entry", async () => {
    const r = rig();
    const a = await r.startA();
    expect(r.top.length).toBe(1);
    await a.call("nav.go", { id: B, row: "borscht", title: "List" });
    const s = r.sock(B);
    expect(s.url).toBe(`wss://kartka.test/ws/${B}`);
    expect(s.protocols).toEqual(["kartka.v1", `${A}~${LINK}`]);
    expect(r.top.pushes).toEqual([]);
    expect(r.boxClass(B)).toBe("card wait");
    expect(r.card(B).box.hasAttribute("inert")).toBe(true);
    r.connect(B);
    expect(r.top.pushes).toHaveLength(1);
    const [push] = r.top.pushes;
    expect(push!.path + push!.h).toBe(`/${B}/${A}~${LINK}/#borscht`);
    const aRun = (r.top.entries[0]!.state as NavEntry).r;
    expect(push!.state).toEqual({
      kartka: 1,
      c: B,
      i: 0,
      h: "#borscht",
      r: expect.stringMatching(/^[a-z0-9]{8}$/),
      b: "List",
      f: aRun,
    });
    expect((push!.state as NavEntry).r).not.toBe(aRun);
    // A's entry got its last write before the push.
    expect(r.top.entries[0]!.state).toMatchObject({ c: A, i: 0, e: "pagea.1" });
    // B's frame opens at the row, and its first port message carries the row once, `go`, and the pill's room.
    expect(r.card(B).frames[0]!.src).toMatch(/\/index\.html#borscht$/);
    const b = r.hello(B);
    const port = r.card(B).frames[0]!.window.posted.at(-1)!.message;
    expect(port).toEqual({
      kartka: "port",
      v: 1,
      nav: { v: 1, at: { i: 0, h: "#borscht", hit: "borscht" }, go: true, top: BACK_TOP },
    });
    void b;
    r.hello(B); // the page reloads itself: no hit
    expect(r.card(B).frames[0]!.window.posted.at(-1)!.message).toEqual({
      kartka: "port",
      v: 1,
      nav: { v: 1, at: { i: 0, h: "#borscht" }, go: true, top: BACK_TOP },
    });
  });

  it("from an owner root: the sockets get the tokens, the addresses none (decision 118); B to C, and back to A", async () => {
    const r = rig(OWNER);
    expect(r.top.url).toBe(`/${A}`);
    const a = await r.startA();
    const b = await r.go(a, B);
    expect(r.sock(B).protocols[1]).toBe(`${A}~${OWNER}`);
    expect(r.top.url).toBe(`/${B}?via=${A}`);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    const c = await r.go(b, C);
    expect(r.sock(C).protocols[1]).toBe(`${A}~${OWNER}`);
    expect(r.top.url).toBe(`/${C}?via=${A}`);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    const before = r.sockets.length;
    await r.go(c, A, "beets");
    expect(r.sockets).toHaveLength(before + 1);
    expect(r.sock(A).protocols[1]).toBe(OWNER);
    expect(r.top.url).toBe(`/${A}#beets`);
    for (const e of r.top.entries) expect(e.path + JSON.stringify(e.state)).not.toMatch(/OWNERSECRET|~/);
  });

  it("an owner root: B through A whose path is cut ends with Open as member to /open/<B>, not Session ended", async () => {
    const r = rig(OWNER);
    const a = await r.startA();
    await r.go(a, B);
    r.sock(B).recv({ t: "bye", reason: "revoked" });
    expect(r.states.at(-1)).toBe("revoked:member");
    expect(document.querySelector("#status button")).toBeNull();
    // A itself, on Back: its own end is Session ended, with no member path.
    r.sock(A).recv({ t: "bye", reason: "revoked" });
    r.deck.back();
    await vi.advanceTimersByTimeAsync(0);
    expect(r.states.at(-1)).toBe("revoked:session");
  });

  it("nav.go to the card on screen does nothing", async () => {
    const r = rig();
    const a = await r.startA();
    expect(await a.call("nav.go", { id: A, row: "x" })).toMatchObject({ result: null });
    expect(r.sockets).toHaveLength(1);
    expect(r.made).toHaveLength(1);
  });

  it("nav.go while the tab is hidden does nothing", async () => {
    const r = rig();
    const a = await r.startA();
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    try {
      expect(await a.call("nav.go", { id: B })).toMatchObject({ result: null });
    } finally {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    expect(r.sockets).toHaveLength(1);
    expect(r.made).toHaveLength(1);
  });
});

describe("the second link in the same tab (decision 128)", () => {
  for (const pop of [false, true]) {
    it(`an entry with no state at the card's address becomes the run's next entry at its place (${pop ? "popstate, then hashchange" : "hashchange only"}); Back returns`, async () => {
      const r = rig();
      const a = await r.startA();
      await tick();
      const before = states(a).length;
      r.top.paste("#week-2", pop);
      r.deck.onHashChange();
      await tick();
      // The entry is the next of A's run, at the place, with no state of the page.
      const entry = r.top.entries[1]!.state as NavEntry;
      expect(r.top.at).toBe(1);
      expect(entry).toMatchObject({ kartka: 1, c: A, i: 1, h: "#week-2" });
      expect(entry.r).toBe((r.top.entries[0]!.state as NavEntry).r);
      expect(entry).not.toHaveProperty("s");
      expect(entry.e).not.toBe("pagea.1");
      // The frame gets it as a traversal: one nav.state at the place.
      expect(states(a).slice(before)).toEqual([expect.objectContaining({ i: 1, h: "#week-2" })]);
      // A second hashchange for the same entry changes nothing.
      r.deck.onHashChange();
      await tick();
      expect(states(a).length).toBe(before + 1);
      expect(r.top.length).toBe(2);
      // Back: A's first entry, at its start.
      r.top.go(-1);
      await tick();
      expect(states(a).at(-1)).toMatchObject({ i: 0, h: "", e: "pagea.1" });
      // The next link in the same tab still works: a third entry.
      r.top.paste("#week-3", pop);
      r.deck.onHashChange();
      await tick();
      expect(r.top.entries.map((e) => (e.state as NavEntry | null)?.h)).toEqual(["", "#week-3"]);
      expect(states(a).at(-1)).toMatchObject({ i: 1, h: "#week-3" });
    });
  }

  it("a fragment that is no place opens the card's start; an entry at another card's address changes nothing", async () => {
    const r = rig();
    const a = await r.startA();
    await tick();
    r.top.paste("#a b", false);
    r.deck.onHashChange();
    await tick();
    expect(r.top.entries[1]!.state).toMatchObject({ c: A, i: 1, h: "" });
    expect(states(a).at(-1)).toMatchObject({ i: 1, h: "" });
    const n = states(a).length;
    r.top.entries.push({ state: null, path: `/${B}/${LINK}/`, h: "#x" });
    r.top.at = r.top.entries.length - 1;
    r.deck.onHashChange();
    await tick();
    expect(r.top.entries.at(-1)!.state).toBeNull();
    expect(states(a).length).toBe(n);
  });
});

describe("kept cards", () => {
  it("A → B keeps A's box and frame; Back shows the same frame, Forward shows B's", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    expect([r.boxClass(A), r.boxClass(B)]).toEqual(["card away", "card"]);
    expect(r.card(A).box.getAttribute("aria-hidden")).toBe("true");
    expect(r.deck.current?.id).toBe(B);
    const aFrame = r.card(A).frames[0]!;
    expect(aFrame.removed).toBe(false);
    const sockets = r.sockets.length;
    r.top.go(-1);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    expect([r.boxClass(A), r.boxClass(B)]).toEqual(["card", "card away"]);
    expect(r.card(A).frames).toEqual([aFrame]);
    expect(r.sockets).toHaveLength(sockets);
    expect(r.sock(A).closedWith).toBeUndefined();
    expect(r.sock(B).closedWith).toBeUndefined();
    // The same view comes back: no nav.state with another key.
    expect(states(a).map((s) => s.e)).toEqual(["pagea.1"]);
    r.top.go(1);
    await tick();
    expect(r.deck.current?.id).toBe(B);
    expect(r.card(B).frames).toHaveLength(1);
    expect(new Set(states(b).map((s) => s.e)).size).toBeLessThanOrEqual(1);
  });

  it("A → B → C stops A; Back to B is at once; Back again rebuilds A from the path and the entry", async () => {
    const r = rig();
    const a = await r.startA();
    await a.call("ui.pos", { y: 2000 });
    const b = await r.go(a, B);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await r.go(b, C);
    const aCard = r.made[0]!;
    expect(r.sockets[0]!.closedWith).toBeDefined();
    expect(aCard.box.isConnected).toBe(false);
    expect(r.live()).toEqual([B, C]);
    r.top.go(-1);
    await tick();
    expect(r.deck.current?.id).toBe(B);
    expect(r.boxClass(B)).toBe("card");
    const n = r.sockets.length;
    r.top.go(-1);
    await tick();
    // A rebuild: a new card A at its own address, on screen at once, with its position.
    expect(r.deck.current?.id).toBe(A);
    expect(r.sockets).toHaveLength(n + 1);
    expect(r.sock(A).protocols[1]).toBe(LINK);
    expect(r.live()).toEqual([B, A]);
    expect(r.made.filter((m) => m.id === C)[0]!.box.isConnected).toBe(false);
    expect(r.states.at(-1)).toBe("connecting");
    r.connect(A);
    const f = r.card(A).frames[0]!;
    expect(f.waiting).toBe(true);
    r.hello(A);
    expect(f.window.posted.at(-1)!.message).toMatchObject({
      nav: { at: { i: 0, e: "pagea.1", pos: { y: 2000 } }, go: true },
    });
    // The rebuilt run is the same run: B is still its kept card.
    expect(r.card(A).nav.run).toBe((r.top.entries[0]!.state as NavEntry).r);
  });

  it("a rebuilt card whose token ends it at its start is told once, as it takes the screen", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await r.go(b, C);
    r.top.go(-1);
    await tick();
    // A's entry now holds a path token of no token shape: its card refuses it in start(), before it is on screen.
    r.top.entries[0]!.path = `/${A}/notatoken.${"A".repeat(16)}/`;
    const told = r.states.length;
    r.top.go(-1);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    expect(r.states.slice(told)).toEqual([r.states.at(-1)]);
    expect(r.states.at(-1)).toBe("invalid:gone");
  });

  it("after a top reload on B, Back rebuilds A, and a push on A still stops B (the entries carry f)", async () => {
    const r1 = rig();
    const a = await r1.startA();
    await r1.go(a, B);
    const r = rig(LINK, r1.top);
    r.deck.start(B, `${A}~${LINK}`);
    r.connect(B);
    expect(r.card(B).nav.from).toBe((r.top.entries[0]!.state as NavEntry).r);
    r.top.go(-1);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    expect(r.live()).toEqual([B, A]);
    r.connect(A);
    const a2 = r.hello(A);
    vi.advanceTimersByTime(100);
    expect(await a2.call("nav.push", { kind: "view", e: "pagea.2", h: "#x" })).toMatchObject({
      result: { pushed: true, i: 1 },
    });
    expect(r.live()).toEqual([A]);
    expect(r.sock(B).closedWith).toBeDefined();
  });

  it("an owner root after a top reload on B: Back rebuilds A from the new token the document holds (decision 118)", async () => {
    const r1 = rig(OWNER);
    const a = await r1.startA();
    await r1.go(a, B);
    expect(r1.top.url).toBe(`/${B}?via=${A}`);
    // The reload: the Worker mapped /open/<B>?via=<A> and the page's token request got a new owner token of A.
    const fresh = "oMember01.1900043200.OWNERSECRETOWNERSECREU";
    const r = rig(OWNER, r1.top);
    r.deck.start(B, `${A}~${fresh}`);
    r.connect(B);
    r.top.go(-1);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    expect(r.sock(A).protocols[1]).toBe(fresh);
    expect(r.top.url).toBe(`/${A}`);
    expect(r.reloads).toBe(0);
    for (const e of r.top.entries) expect(e.path + JSON.stringify(e.state)).not.toMatch(/OWNERSECRET|~/);
  });

  it("an owner address of another root reloads the page, and makes no card", async () => {
    for (const [token, path] of [
      // An entry of root C (as a document of another root could have left in this tab): only the Worker can map it.
      [OWNER, `/open/${A}?via=${C}`],
      // A link root holds no owner root: every owner address reloads.
      [LINK, `/open/${A}`],
    ] as const) {
      const r1 = rig(token);
      const a = await r1.startA();
      await r1.go(a, B);
      // After a top reload on B, A is no live card: its entry is rebuilt from the address.
      const r = rig(token, r1.top);
      r.deck.start(B, `${A}~${token}`);
      r.connect(B);
      r.top.entries[0] = { state: r.top.entries[0]!.state, path, h: "" };
      const made = r.made.length;
      r.top.go(-1);
      await tick();
      expect(r.reloads, path).toBe(1);
      expect(r.made).toHaveLength(made);
    }
  });

  it("an owner token in an entry's path is no card (item B3): Back to it runs no token, rebuilds and reloads nothing, writes no address", async () => {
    // No entry holds an owner token since decision 118; the page does not even start at such a path (shell.ts).
    const stale = "oMember01.1800000000.STALESTALESTALESTALEST";
    for (const old of [`/${A}/${stale}/`, `/${B}/${A}~${stale}/`, `/${A}/${OWNER}/`]) {
      const top = new Top(old);
      // An entry of A's from another run (none is live), and one of no card.
      top.entries = [
        { state: { kartka: 1, c: A, i: 0, h: "", r: "zzzzzzzz" }, path: old, h: "" },
        { state: null, path: old, h: "#x" },
        { state: null, path: `/open/${A}`, h: "" },
      ];
      top.at = 2;
      const r = rig(OWNER, top);
      await r.startA();
      const written = structuredClone(r.top.entries.slice(0, 2));
      for (const back of [-1, -1]) {
        r.top.go(back);
        await tick();
        expect(r.deck.current?.id, old).toBe(A);
        expect(r.made, old).toHaveLength(1);
        expect(r.reloads, old).toBe(0);
      }
      expect(r.top.at, old).toBe(0);
      expect(r.top.entries.slice(0, 2), old).toEqual(written);
      for (const s of r.sockets) expect(s.protocols.join(" "), old).not.toContain("STALE");
      r.deck.current?.shell.stop();
    }
  });

  it("an entry from before 9.13 (no run key) is no entry (item B4): a reload on it is a first open, Back to it changes nothing", async () => {
    const path = addressOf(A, LINK)!;
    const top = new Top(path);
    const old = { kartka: NAV_VERSION, c: A, i: 2, e: "pagea.9", h: "#x" };
    top.entries = [
      { state: old, path, h: "#x" },
      { state: { ...old, i: 3 }, path, h: "" },
    ];
    top.at = 1;
    const r = rig(LINK, top);
    await r.startA();
    // A first open: A's first entry of a run of its own, in place of the old one.
    const run = r.card(A).nav.run;
    expect(run).toMatch(NAV_RUN_RE);
    expect(r.top.entries[1]!.state).toMatchObject({ i: 0, r: run });
    expect(r.card(A).nav.entry).toMatchObject({ i: 0, e: "pagea.1" });
    // Back to the other old entry: no card is made, nothing reloads, A stays at its entry.
    r.top.go(-1);
    await tick();
    expect([r.deck.current?.id, r.made.length, r.reloads, r.card(A).nav.entry.i]).toEqual([A, 1, 0, 0]);
    expect(r.top.entries[0]!.state).toEqual(old);
  });

  it("a push on A while B is above it stops B", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B);
    r.top.go(-1);
    await tick();
    expect(r.live()).toHaveLength(2);
    vi.advanceTimersByTime(100);
    expect(await a.call("nav.push", { kind: "view", e: "pagea.2", h: "#x" })).toMatchObject({
      result: { pushed: true, i: 1 },
    });
    expect(r.live()).toEqual([A]);
    expect(r.sock(B).closedWith).toBeDefined();
  });

  it("a push on A while B opens from it leaves B opening: B takes the screen above A's new entry", async () => {
    const r = rig();
    const a = await r.startA();
    expect(await a.call("nav.go", { id: B })).toMatchObject({ result: null });
    vi.advanceTimersByTime(100);
    expect(await a.call("nav.push", { kind: "view", e: "pagea.2", h: "#x" })).toMatchObject({
      result: { pushed: true, i: 1 },
    });
    expect(r.live()).toEqual([A, B]);
    r.connect(B);
    await r.hello(B).call("nav.ready");
    expect(r.boxClass(B)).toBe("card");
    expect(r.boxClass(A)).toBe("card away");
    expect(r.sock(B).closedWith).toBeUndefined();
    expect(r.top.entries.map((e) => e.path)).toEqual([
      addressOf(A, LINK),
      addressOf(A, LINK),
      addressOf(B, `${A}~${LINK}`),
    ]);
  });
});

describe("the cold open (9.15 items 10 and 11)", () => {
  it("the loader waits for the first card's first frame (nav.ready), not for its welcome", async () => {
    const r = rig();
    r.deck.start(A, LINK);
    expect(r.colds).toEqual([true]);
    r.connect(A);
    expect(r.colds).toEqual([true]);
    const page = r.hello(A);
    await page.call("nav.ready");
    expect(r.colds).toEqual([true, false]);
    // A switch is the line's, not the loader's.
    await r.go(page, B);
    expect(r.colds).toEqual([true, false]);
  });

  it("without nav.ready the frame shows NAV_REVEAL_MAX_MS after it mounted", () => {
    const r = rig();
    r.deck.start(A, LINK);
    r.connect(A);
    vi.advanceTimersByTime(NAV_REVEAL_MAX_MS - 1);
    expect(r.colds).toEqual([true]);
    vi.advanceTimersByTime(1);
    expect(r.colds).toEqual([true, false]);
  });

  it("No connection ends the wait; Try again connects at once behind the loader, with no reload, and can still fail", () => {
    const r = rig();
    r.deck.start(A, LINK);
    for (let k = 0; k < 6; k++) {
      r.sock(A).drop();
      if (r.states.at(-1) === "failing") break;
      vi.advanceTimersByTime(BACKOFF_BASE_MS * 2 ** (k + 2));
    }
    // The next attempt waits for its backoff: Try again does not.
    expect(r.states.at(-1)).toBe("failing");
    expect(r.colds).toEqual([true, false]);
    const n = r.sockets.length;
    r.deck.retry();
    expect([r.colds, r.states.at(-1), r.sockets.length, r.reloads]).toEqual([
      [true, false, true],
      "connecting",
      n + 1,
      0,
    ]);
    r.sock(A).drop();
    expect([r.colds.at(-1), r.states.at(-1)]).toEqual([false, "failing"]);
    // It works this time: the card shows.
    r.deck.retry();
    r.connect(A);
    vi.advanceTimersByTime(NAV_REVEAL_MAX_MS);
    expect([r.colds.at(-1), r.states.at(-1)]).toEqual([false, "live"]);
    // Only "No connection" has Try again.
    r.deck.retry();
    expect(r.colds.at(-1)).toBe(false);
  });

  it("a link that does not work ends the wait at once", () => {
    const r = rig();
    r.deck.start(A, LINK);
    r.sock(A).on.open();
    r.sock(A).recv({ t: "bye", reason: "revoked" });
    expect([r.colds, r.states.at(-1)]).toEqual([[true, false], "revoked:gone"]);
  });
});

describe("the bar", () => {
  it("is hidden on the first card and shows the title on the next one, as text and cut", async () => {
    const r = rig();
    const a = await r.startA();
    expect(r.pillEl().hidden).toBe(true);
    await r.go(a, B, undefined, "<b>Shopping</b> list");
    const button = r.pillEl().querySelector("button")!;
    expect(r.pillEl().hidden).toBe(false);
    expect(button.textContent).toBe("<b>Shopping</b> list");
    expect(button.querySelector("b")).toBeNull();
    expect(button.getAttribute("aria-label")).toBe("Back to <b>Shopping</b> list");
    r.top.go(-1);
    await tick();
    expect(r.pillEl().hidden).toBe(true);
  });

  it("drops control and bidi characters and collapses spaces in the title, keeps joiners; a blank title says Back", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B, undefined, "  Shop\u202Eping \n\t list\u200B \u{1F468}\u200D\u{1F373} ");
    expect(r.pillEl().querySelector("button")!.textContent).toBe("Shopping list \u{1F468}\u200D\u{1F373}");
    r.top.go(-1);
    await tick();
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await r.go(a, C, undefined, " \u2066 \n ");
    expect(r.pillEl().querySelector("button")!.textContent).toBe("Back");
  });

  it("cuts a long title and says Back with none", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B, undefined, "Й".repeat(50));
    const button = r.pillEl().querySelector("button")!;
    expect(button.textContent).toBe(`${"Й".repeat(PILL_LABEL_MAX - 1)}…`);
    r.top.go(-1);
    await tick();
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await r.go(a, C);
    expect(r.pillEl().querySelector("button")!.textContent).toBe("Back");
  });

  it("writes the entry, then goes back past B's own views to A's entry", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    r.pillEl().querySelector("button")!.click();
    expect(r.top.gos).toEqual([-1]);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    r.top.go(1);
    await tick();
    vi.advanceTimersByTime(100);
    await b.call("nav.push", { kind: "view", e: "pageb.1", h: "#p1" });
    vi.advanceTimersByTime(100);
    await b.call("nav.push", { kind: "view", e: "pageb.2", h: "#p2" });
    await b.call("ui.pos", { y: 77 });
    const at = r.top.at;
    r.pillEl().querySelector("button")!.click();
    // The current entry got its position before the step.
    expect(r.top.entries[at]!.state).toMatchObject({ c: B, i: 2, pos: { y: 77 } });
    expect(r.top.gos.at(-1)).toBe(-3);
    await tick();
    expect(r.deck.current?.id).toBe(A);
  });
  it("a tap on the bar while the next card has its entry but does not show yet goes to the entry before this card", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    await pill(b, false);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await b.call("nav.go", { id: C });
    r.connect(C); // C's entry is pushed; C does not show before its nav.ready
    expect([r.top.length, r.top.at]).toEqual([3, 2]);
    expect(r.deck.current?.id).toBe(B);
    expect(r.pillEl().querySelector("button")!.textContent).toBe("List");
    r.pillEl().querySelector("button")!.click();
    expect(r.top.gos.at(-1)).toBe(-2);
    await tick();
    expect(r.top.at).toBe(0);
    expect(r.deck.current?.id).toBe(A);
    expect(r.sock(C).closedWith).toBeDefined();
    expect(r.live()).toEqual([A, B]);
  });
});

describe("the corner check (decision 121, «Розумна»)", () => {
  /** The port message's `nav` of the card's current frame. */
  const portNav = (r: ReturnType<typeof rig>, id: ArtifactId): Record<string, unknown> =>
    (r.card(id).frames.at(-1)!.window.posted.at(-1)!.message as { nav: Record<string, unknown> }).nav;

  it("B's port message gives the pill's room (nav.top), A's none", async () => {
    const r = rig();
    const a = await r.startA();
    expect(portNav(r, A)["top"]).toBeUndefined();
    await r.go(a, B, undefined, "List");
    expect(portNav(r, B)["top"]).toBe(BACK_TOP);
    expect(a.notifications("nav.probe")).toEqual([]);
  });

  it("busy: the pill shows folded and stays so; a tap opens it, a second tap goes back", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    expect(b.notifications("nav.probe")).toEqual([{ n: expect.any(Number), x: 0, y: 0, w: 0, h: 0 }]);
    expect(r.pillEl().className).toBe("back wait");
    await pill(b, true);
    expect(r.pillEl().className).toBe("back fold born");
    vi.advanceTimersByTime(FOLD_MS * 2);
    expect(r.pillEl().className).toBe("back fold born");
    r.pillEl().querySelector("button")!.click();
    expect([r.pillEl().className, r.top.gos]).toEqual(["back unfold", []]);
    vi.advanceTimersByTime(FOLD_MS);
    expect(r.pillEl().className).toBe("back fold");
    r.pillEl().querySelector("button")!.click();
    r.pillEl().querySelector("button")!.click();
    expect(r.top.gos).toEqual([-1]);
  });

  it("free: open, then folded FOLD_MS later", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    await pill(b, false);
    expect(r.pillEl().className).toBe("back");
    vi.advanceTimersByTime(FOLD_MS);
    expect(r.pillEl().className).toBe("back fold");
  });

  it("no answer in NAV_REVEAL_MAX_MS (a page that holds its main thread, no rt): folded; a late answer changes nothing", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    vi.advanceTimersByTime(NAV_REVEAL_MAX_MS - 1);
    expect(r.pillEl().className).toBe("back wait");
    vi.advanceTimersByTime(1);
    expect(r.pillEl().className).toBe("back fold born");
    await pill(b, false);
    expect(r.pillEl().className).toBe("back fold born");
  });

  it("asks once per show: Back to A asks nothing, Forward to the kept B asks again", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    await pill(b, true);
    r.top.go(-1);
    await tick();
    expect([r.deck.current?.id, r.pillEl().hidden]).toEqual([A, true]);
    r.top.go(1);
    await tick();
    expect(r.deck.current?.id).toBe(B);
    const asks = b.notifications("nav.probe");
    expect(asks).toHaveLength(2);
    expect(asks[1]!.n).toBeGreaterThan(asks[0]!.n);
    await pill(b, false);
    expect(r.pillEl().className).toBe("back");
    expect(a.notifications("nav.probe")).toEqual([]);
  });

  it("after a top reload on B the ask waits for B's first frame (nav.ready)", async () => {
    const r1 = rig();
    const a = await r1.startA();
    await r1.go(a, B, undefined, "List");
    const r = rig(LINK, r1.top);
    r.deck.start(B, `${A}~${LINK}`);
    expect(r.pillEl().className).toBe("back wait");
    r.connect(B);
    const b = r.hello(B);
    expect(portNav(r, B)["top"]).toBe(BACK_TOP);
    await tick();
    expect(b.notifications("nav.probe")).toEqual([]);
    await b.call("nav.ready");
    expect(b.notifications("nav.probe")).toHaveLength(1);
    await pill(b, false);
    expect(r.pillEl().className).toBe("back");
  });

  it("a card that ends before its first frame still gets its (folded) pill", async () => {
    const r1 = rig();
    const a = await r1.startA();
    await r1.go(a, B, undefined, "List");
    const r = rig(LINK, r1.top);
    r.deck.start(B, `${A}~${LINK}`);
    r.sock(B).on.open();
    r.sock(B).recv({ t: "bye", reason: "revoked" });
    expect(r.pillEl().className).toBe("back fold born");
  });

  it("nav.busy of another shape is invalid", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    const n = b.notifications("nav.probe")[0]!.n;
    for (const p of [{ n }, { n, busy: "yes" }, { n: -1, busy: true }, { n, busy: true, x: 1 }]) {
      const res = await b.call("nav.busy", p);
      expect("error" in res && res.error.code, JSON.stringify(p)).toBe(RPC_ERROR.invalidParams);
    }
    expect(r.pillEl().className).toBe("back wait");
  });
});

describe("errors", () => {
  it("bye revoked before welcome: a note, no push, B's box gone, A on screen and its status unchanged", async () => {
    const r = rig();
    const a = await r.startA();
    const told = r.states.length;
    await a.call("nav.go", { id: B, row: "x" });
    const box = r.card(B).box;
    r.sock(B).on.open();
    r.sock(B).recv({ t: "bye", reason: "revoked" });
    expect(r.top.pushes).toEqual([]);
    expect(box.isConnected).toBe(false);
    expect(r.deck.current?.id).toBe(A);
    expect(r.live()).toHaveLength(1);
    expect(r.states).toHaveLength(told);
    expect(r.noteEl().textContent).toBe(NOTE_TEXT.notOpen);
    expect(r.noteEl().hidden).toBe(false);
    vi.advanceTimersByTime(NOTE_MS);
    expect(r.noteEl().hidden).toBe(true);
    expect(r.boxClass(A)).toBe("card");
  });

  it("no welcome in NAV_GO_MAX_MS, or failing: cannot open", async () => {
    const r = rig();
    const a = await r.startA();
    await a.call("nav.go", { id: B });
    vi.advanceTimersByTime(OPENING_MS);
    expect(r.notes.at(-1)).toEqual({ key: "opening" });
    vi.advanceTimersByTime(NAV_GO_MAX_MS - OPENING_MS);
    expect(r.notes.at(-1)).toEqual({ key: "cannotOpen" });
    expect(r.live()).toHaveLength(1);
    expect(r.top.pushes).toEqual([]);
    // Failing: the socket drops before welcome, again and again.
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await a.call("nav.go", { id: C });
    for (let k = 0; k < 6 && r.live().length > 1; k++) {
      r.sock(C).drop();
      vi.advanceTimersByTime(1500 * 2 ** k);
    }
    expect(r.notes.at(-1)).toEqual({ key: "cannotOpen" });
    expect(r.live()).toHaveLength(1);
  });

  it("an owner root offers Open as member, and goes there only on its click, armed NOTE_ARM_MS after it shows", async () => {
    const r = rig(OWNER);
    const a = await r.startA();
    await a.call("nav.go", { id: B, row: "borscht" });
    r.sock(B).on.open();
    r.sock(B).recv({ t: "bye", reason: "revoked" });
    expect(r.notes.at(-1)).toEqual({ key: "notShared", action: { key: "openAsMember", path: `/open/${B}#borscht` } });
    expect(r.noteEl().firstChild!.textContent).toBe(NOTE_TEXT.notShared);
    expect(r.noteEl().getAttribute("data-icon")).toBe("no");
    expect(r.assigned).toEqual([]);
    // The action is the toast's one button, a pill; this toast has no close.
    expect(r.noteEl().querySelectorAll("button")).toHaveLength(1);
    const button = r.noteEl().querySelector<HTMLButtonElement>("button.act")!;
    expect(button.textContent).toBe(NOTE_TEXT.openAsMember);
    // A tap right after the note shows (one that the person aimed at the page under it) does nothing.
    expect(button.disabled).toBe(true);
    button.click();
    vi.advanceTimersByTime(NOTE_ARM_MS - 1);
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(r.assigned).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(button.disabled).toBe(false);
    button.click();
    expect(r.assigned).toEqual([`/open/${B}#borscht`]);
    vi.advanceTimersByTime(NOTE_ACTION_MS - NOTE_ARM_MS - 1);
    expect(r.noteEl().hidden).toBe(false);
    vi.advanceTimersByTime(1);
    expect(r.noteEl().hidden).toBe(true);
  });

  it("the line after 300 ms (Opening… for screen readers), no toast, gone LINE_MIN_MS after it showed; the waiting card's Loading… never reaches the status line", async () => {
    const r = rig();
    const a = await r.startA();
    const told = [...r.states];
    await a.call("nav.go", { id: B });
    vi.advanceTimersByTime(OPENING_MS - 1);
    expect([r.lineEl().className, r.lineEl().textContent]).toEqual(["line", ""]);
    vi.advanceTimersByTime(1);
    expect([r.lineEl().className, r.lineEl().textContent]).toEqual(["line on", NOTE_TEXT.opening]);
    expect(r.lineEl().getAttribute("role")).toBe("status");
    expect(r.noteEl().hidden).toBe(true);
    r.connect(B);
    expect(r.states).toEqual(told);
    const b = r.hello(B);
    vi.advanceTimersByTime(100);
    await b.call("nav.ready");
    expect(r.deck.current?.id).toBe(B);
    expect(r.noteEl().hidden).toBe(true);
    expect(r.states).toEqual([...told, "live"]);
    // The reveal came 100 ms after the line showed: the line stays its LINE_MIN_MS, then goes.
    expect(r.lineEl().className).toBe("line on");
    vi.advanceTimersByTime(LINE_MIN_MS - 100 - 1);
    expect(r.lineEl().className).toBe("line on");
    vi.advanceTimersByTime(1);
    expect([r.lineEl().className, r.lineEl().textContent]).toEqual(["line", ""]);
  });

  it("a fast switch never shows the line; a slow one ends it at once after LINE_MIN_MS", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B);
    expect(r.lineEl().className).toBe("line");
    expect(r.notes).toEqual([null]);
    r.top.go(-1);
    await tick();
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await a.call("nav.go", { id: C });
    vi.advanceTimersByTime(OPENING_MS + LINE_MIN_MS);
    expect(r.lineEl().className).toBe("line on");
    r.connect(C);
    await r.hello(C).call("nav.ready");
    expect(r.lineEl().className).toBe("line");
  });
});

describe("motion", () => {
  it("html[data-nav]: forward on a reveal, back on Back, forward on Forward, set before the classes change", async () => {
    const r = rig();
    const a = await r.startA();
    // The first card does not move: no swap, no direction.
    expect(r.navDir()).toBeNull();
    const seen: (string | null)[] = [];
    new MutationObserver(() => seen.push(r.navDir())).observe(r.card(A).box, {
      attributes: true,
      attributeFilter: ["class"],
    });
    await r.go(a, B);
    expect(r.navDir()).toBe("forward");
    expect(seen).toEqual(["forward"]);
    r.top.go(-1);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    expect(r.navDir()).toBe("back");
    r.top.go(1);
    await tick();
    expect(r.deck.current?.id).toBe(B);
    expect(r.navDir()).toBe("forward");
  });

  it("no motion when the browser animates the traversal (a swipe back), and on a rebuilt card", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B);
    r.top.go(-1, true);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    expect(r.navDir()).toBe("none");
    r.top.go(1);
    await tick();
    expect(r.navDir()).toBe("forward");
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await r.go(b, C);
    expect(r.navDir()).toBe("forward");
    r.top.go(-1);
    await tick();
    expect(r.navDir()).toBe("back");
    // A was stopped: Back rebuilds it, on screen at once, with no motion.
    r.top.go(-1);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    expect(r.navDir()).toBe("none");
  });
});

describe("the toast", () => {
  it("a card on screen that goes offline: the toast says so with a close, the status line hides, its state stays; back online for ONLINE_MS", async () => {
    const r = rig();
    await r.startA();
    r.sock(A).drop();
    expect(r.nets.at(-1)).toBe("offline");
    expect(r.states.at(-1)).toBe("offline");
    // The toast waits OFFLINE_MS: a socket that comes back at once says nothing.
    expect(r.noteEl().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(OFFLINE_MS);
    expect(r.noteEl().hidden).toBe(false);
    expect(r.noteEl().textContent).toBe(STATUS_TEXT.offline);
    expect(r.noteEl().getAttribute("data-icon")).toBe("off");
    const x = r.noteEl().querySelector<HTMLButtonElement>("button.x")!;
    expect(x.getAttribute("aria-label")).toBe("Hide");
    expect(r.noteEl().querySelector(".act")).toBeNull();
    // Each failed reconnect says offline again: the toast stays as it is.
    const p = r.noteEl().firstChild;
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    r.sock(A).drop();
    expect(r.noteEl().firstChild).toBe(p);
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS * 2);
    r.connect(A);
    expect(r.nets.at(-1)).toBe("online");
    expect(r.noteEl().textContent).toBe("Back online");
    expect(r.noteEl().getAttribute("data-icon")).toBe("on");
    expect(r.noteEl().querySelector("button")).toBeNull();
    vi.advanceTimersByTime(ONLINE_MS - 1);
    expect(r.noteEl().hidden).toBe(false);
    vi.advanceTimersByTime(1);
    expect(r.noteEl().hidden).toBe(true);
  });

  it("the close hides Offline until the state changes; a new drop shows it again", async () => {
    const r = rig();
    await r.startA();
    r.sock(A).drop();
    await vi.advanceTimersByTimeAsync(OFFLINE_MS);
    r.noteEl().querySelector<HTMLButtonElement>("button.x")!.click();
    expect(r.noteEl().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS);
    r.sock(A).drop();
    expect(r.noteEl().hidden).toBe(true);
    await vi.advanceTimersByTimeAsync(BACKOFF_BASE_MS * 2);
    r.connect(A);
    expect(r.noteEl().textContent).toBe("Back online");
    vi.advanceTimersByTime(ONLINE_MS);
    r.sock(A).drop();
    await vi.advanceTimersByTimeAsync(OFFLINE_MS);
    expect(r.noteEl().hidden).toBe(false);
    expect(r.noteEl().textContent).toBe(STATUS_TEXT.offline);
  });

  it("a switch never says Back online: Back to a kept card that is offline shows Offline; Forward to one that is online hides it", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B);
    // A is kept and loses its socket: not on screen, so nothing shows.
    r.sock(A).drop();
    expect(r.noteEl().hidden).toBe(true);
    r.top.go(-1);
    await tick();
    expect(r.deck.current?.id).toBe(A);
    expect(r.nets.at(-1)).toBe("offline");
    await vi.advanceTimersByTimeAsync(OFFLINE_MS);
    expect(r.noteEl().hidden).toBe(false);
    expect(r.noteEl().textContent).toBe(STATUS_TEXT.offline);
    r.top.go(1);
    await tick();
    expect(r.deck.current?.id).toBe(B);
    expect(r.nets.at(-1)).toBeNull();
    expect(r.nets).not.toContain("online");
    expect(r.noteEl().hidden).toBe(true);
    expect(r.states.at(-1)).toBe("live");
  });

  it("a card that never opened keeps Offline in the status line, not in the toast", async () => {
    const r = rig();
    r.deck.start(A, LINK);
    r.sock(A).drop();
    expect(r.states.at(-1)).toBe("offline");
    expect(r.nets.at(-1)).toBeNull();
    expect(r.noteEl().hidden).toBe(true);
  });

  it("a note of the deck takes the place of Offline, and Offline comes back when the note goes", async () => {
    const r = rig();
    const a = await r.startA();
    await a.call("nav.go", { id: B });
    r.sock(A).drop();
    vi.advanceTimersByTime(OFFLINE_MS);
    expect(r.noteEl().hidden).toBe(false);
    expect(r.noteEl().textContent).toBe(STATUS_TEXT.offline);
    r.sock(B).on.open();
    r.sock(B).recv({ t: "bye", reason: "revoked" });
    expect(r.noteEl().textContent).toBe(NOTE_TEXT.notOpen);
    expect(r.noteEl().querySelector(".x")).toBeNull();
    vi.advanceTimersByTime(NOTE_MS);
    expect(r.noteEl().hidden).toBe(false);
    expect(r.noteEl().textContent).toBe(STATUS_TEXT.offline);
  });
});

describe("the gate", () => {
  it("one gate for the tab: without an activation nothing switches, also after the gap; a tap switches (DECISIONS 113)", async () => {
    const r = rig();
    const a = await r.startA();
    r.act(false);
    for (let k = 0; k < NAV_GATE.windowMax + 2; k++) {
      vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
      await a.call("nav.go", { id: B });
    }
    // Past the wait for a late activation (PR-F1): none came.
    vi.advanceTimersByTime(NAV_GATE.lateMs);
    expect(r.made.map((m) => m.id)).toEqual([A]);
    expect(r.top.length).toBe(1);
    r.act(true);
    await a.call("nav.go", { id: B });
    expect(r.made.map((m) => m.id)).toEqual([A, B]);
    // The new card on screen, with no tap: it cannot switch either.
    r.connect(B);
    const b = r.hello(B);
    await b.call("nav.ready");
    r.act(false);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await b.call("nav.go", { id: C });
    vi.advanceTimersByTime(NAV_GATE.lateMs);
    expect(r.made.map((m) => m.id)).toEqual([A, B]);
  });

  it("a tap whose activation reaches the top after its nav.go still switches (PR-F1: the frame is in another process)", async () => {
    const r = rig();
    const a = await r.startA();
    r.act(false);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await a.call("nav.go", { id: B });
    // Chromium: the port message came first, and the top's activation 0.1 to 13.4 ms after it (F1.md).
    vi.advanceTimersByTime(14);
    r.act(true);
    vi.advanceTimersByTime(50);
    expect(r.made.map((m) => m.id)).toEqual([A, B]);
    r.connect(B);
    expect(r.top.pushes.map((x) => x.path)).toEqual([`/${B}/${A}~${LINK}/`]);
  });

  it("an activation that comes after NAV_GATE.lateMs opens nothing: the go waited for it no longer", async () => {
    const r = rig();
    const a = await r.startA();
    r.act(false);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await a.call("nav.go", { id: B });
    vi.advanceTimersByTime(NAV_GATE.lateMs);
    r.act(true);
    vi.advanceTimersByTime(NAV_GATE.gapMs);
    expect(r.made.map((m) => m.id)).toEqual([A]);
    expect(r.top.length).toBe(1);
  });

  it("a second nav.go while one waits, or within the gap, is dropped; the new card may switch after the gap", async () => {
    const r = rig();
    const a = await r.startA();
    await a.call("nav.go", { id: B });
    await a.call("nav.go", { id: C });
    expect(r.made.map((m) => m.id)).toEqual([A, B]);
    r.connect(B);
    const b = r.hello(B);
    // The waiting card cannot switch.
    await b.call("nav.go", { id: C });
    expect(r.made).toHaveLength(2);
    await b.call("nav.ready");
    // On screen, but within NAV_GATE.gapMs of the last switch.
    await b.call("nav.go", { id: C });
    expect(r.made).toHaveLength(2);
    // The limit of ARCHITECTURE 15: while the tap's activation lasts, a page that posts nav.go itself after the gap
    // switches with no new tap. Once it has ended, nothing switches.
    r.act(false);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await b.call("nav.go", { id: C });
    vi.advanceTimersByTime(NAV_GATE.lateMs);
    expect(r.made).toHaveLength(2);
    r.act(true);
    await b.call("nav.go", { id: C });
    expect(r.made.map((m) => m.id)).toEqual([A, B, C]);
  });

  it("nav.go from the kept card's port or from a draining port is dropped", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await a.call("nav.go", { id: C }); // A is kept, hidden
    expect(r.made).toHaveLength(2);
    r.top.go(-1);
    await tick();
    // A's frame is replaced (a new version): its old port drains.
    r.sock(A).recv({ t: "reload", version: 2, rev: "v2-bbbbbbbb" as never, ct: "ct2", ctExp: Date.now() + 24 * HOUR });
    expect(r.card(A).frames).toHaveLength(2);
    await a.call("nav.go", { id: C }).catch(() => null);
    a.send("nav.go", { id: C });
    await tick();
    expect(r.made).toHaveLength(2);
  });

  it("a traversal while B waits stops B with no note", async () => {
    const r = rig();
    const a = await r.startA();
    vi.advanceTimersByTime(100);
    await a.call("nav.push", { kind: "view", e: "pagea.2", h: "#x" });
    await a.call("nav.go", { id: B });
    vi.advanceTimersByTime(OPENING_MS);
    expect(r.lineEl().className).toBe("line on");
    r.top.go(-1);
    await tick();
    expect(r.live()).toHaveLength(1);
    expect(r.sock(B).closedWith).toBeDefined();
    expect(r.noteEl().hidden).toBe(true);
    expect(r.notes.at(-1)).toBeNull();
    vi.advanceTimersByTime(LINE_MIN_MS);
    expect(r.lineEl().className).toBe("line");
    expect(r.deck.current?.id).toBe(A);
  });
});

describe("sockets and visibility", () => {
  it("the kept card keeps its socket, and its content token refresh waits until it is on screen again", async () => {
    const r = rig();
    deckStartWithExp(r, Date.now() + 2 * HOUR);
    const a = r.hello(A);
    await r.go(a, B);
    const ctReqs = () =>
      r
        .sock(A)
        .messages()
        .filter((m) => m.t === "ct_req").length;
    vi.advanceTimersByTime(1.5 * HOUR);
    r.deck.onVisibilityChange();
    expect(r.sock(A).closedWith).toBeUndefined();
    expect(ctReqs()).toBe(0);
    r.top.go(-1);
    await tick();
    expect(ctReqs()).toBe(1);
  });
});

function deckStartWithExp(r: ReturnType<typeof rig>, ctExp: number): void {
  r.deck.start(A, LINK);
  r.connect(A, { ctExp });
}

describe("a late nav.ready", () => {
  it("B's nav.ready does not come in NAV_REVEAL_MAX_MS (its row or restore takes longer, no rt): B shows then", async () => {
    const r = rig();
    const a = await r.startA();
    await a.call("nav.go", { id: B });
    r.connect(B);
    r.hello(B);
    vi.advanceTimersByTime(NAV_REVEAL_MAX_MS - 1);
    expect(r.deck.current?.id).toBe(A);
    vi.advanceTimersByTime(1);
    expect(r.deck.current?.id).toBe(B);
  });
});

describe("safety", () => {
  it("no frame address or message holds a token other than the frame's own content token", async () => {
    const r = rig(OWNER);
    const a = await r.startA();
    const b = await r.go(a, B, "x", "List");
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await r.go(b, C);
    for (const m of r.made) {
      for (const f of m.frames) {
        expect(f.src).not.toContain(OWNER.split(".")[2]);
        expect(f.src).not.toContain("~");
        for (const p of f.window.posted) expect(JSON.stringify(p.message)).not.toMatch(/OWNERSECRET|~/);
      }
    }
    // The owner's tokens are only in the socket's subprotocol list: no top address holds one (decision 118).
    expect(r.top.pushes.map((p) => p.path)).toEqual([`/${B}?via=${A}`, `/${C}?via=${A}`]);
    for (const e of r.top.entries) expect(e.path + e.h + JSON.stringify(e.state)).not.toMatch(/OWNERSECRET|~/);
  });

  it("link.open opens a window only for the card on screen: not for the kept card, nor for a card that opens", async () => {
    const r = rig();
    const a = await r.startA();
    await a.call("link.open", { url: "https://example.com/a" });
    const b = await r.go(a, B);
    await a.call("link.open", { url: "https://example.com/kept" });
    await b.call("link.open", { url: "https://example.com/b" });
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await b.call("nav.go", { id: C });
    r.connect(C);
    const c = r.hello(C);
    expect(await c.call("link.open", { url: "https://example.com/opening" })).toMatchObject({ result: null });
    expect(r.opened).toEqual([
      { id: A, url: "https://example.com/a" },
      { id: B, url: "https://example.com/b" },
    ]);
  });

  it("nav.go answers null at once for a refused and for a good target alike", async () => {
    const r = rig();
    const a = await r.startA();
    const one = await a.call("nav.go", { id: B });
    r.sock(B).on.open();
    r.sock(B).recv({ t: "bye", reason: "revoked" });
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    const two = await a.call("nav.go", { id: C });
    expect([one, two]).toEqual([
      { jsonrpc: "2.0", id: expect.anything(), result: null },
      { jsonrpc: "2.0", id: expect.anything(), result: null },
    ]);
  });
});
