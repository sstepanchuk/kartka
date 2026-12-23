// Moving between cards in the link shell (ARCHITECTURE 9.13, MODULES 17.3 "Address builder and switch"): the real
// Deck and the real Shell per card, with a fake socket per card, fake frames, a fake top history that keeps the path
// of each entry, and the real bar and note in the DOM. The pages are the bridge's far end (shell-fakes Page): they
// post what rt would post.
import { NAV_GATE, NAV_GO_MAX_MS, NAV_REVEAL_MAX_MS, type NavStateParams } from "@kartka/proto/bridge";
import type { ArtifactId } from "@kartka/proto/ids";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseLocation } from "../../src/paths.ts";
import { Shell, TEXT } from "../../src/shell/app.ts";
import { BAR_LABEL_MAX, Deck, DECK_TEXT, NOTE_ACTION_MS, NOTE_MS, OPENING_MS, type DeckNote } from "../../src/shell/deck.ts";
import { backBar, cardBox, noteView } from "../../src/shell/dom.ts";
import { Navigator, type HistoryLike, type NavEntry } from "../../src/shell/nav.ts";
import { CONTENT, FakeFrame, FakeMessageChannel, FakeSocket, HOUR, Page, tick, welcome } from "./shell-fakes.ts";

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
  readonly hash = "";
  entries: { state: unknown; path: string; h: string }[];
  at = 0;
  readonly pushes: { path: string; h: string; state: unknown }[] = [];
  readonly gos: number[] = [];
  private readonly listeners = new Set<(s: unknown) => void>();

  constructor(path: string) {
    this.entries = [{ state: null, path, h: "" }];
  }
  get state(): unknown {
    return structuredClone(this.entries[this.at]!.state);
  }
  get length(): number {
    return this.entries.length;
  }
  get pathname(): string {
    return this.entries[this.at]!.path;
  }
  /** The address of the current entry. */
  get url(): string {
    return this.pathname + this.entries[this.at]!.h;
  }
  pushState(state: unknown, h: string, path?: string): void {
    if (path !== undefined && parseLocation(path) === null) throw new TypeError("path");
    const e = { state: structuredClone(state), path: path ?? this.pathname, h };
    this.entries.splice(this.at + 1, this.entries.length, e);
    this.at++;
    this.pushes.push(structuredClone(e));
  }
  replaceState(state: unknown, h: string): void {
    this.entries[this.at] = { state: structuredClone(state), path: this.pathname, h };
  }
  go(delta: number): void {
    this.gos.push(delta);
    const to = this.at + delta;
    if (delta === 0 || to < 0 || to >= this.entries.length) return;
    this.at = to;
    const s = this.state;
    queueMicrotask(() => {
      for (const cb of this.listeners) cb(s);
    });
  }
  onPop(cb: (s: unknown) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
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
  const stage = document.getElementById("stage")!;
  reload?.unload();
  const top = reload ?? new Top(`/${A}/${token}/`);
  const opened: { id: ArtifactId; url: string }[] = [];
  const sockets: FakeSocket[] = [];
  const made: Made[] = [];
  const statuses: (string | null)[] = [];
  const notes: (DeckNote | null)[] = [];
  const assigned: string[] = [];
  let active = true;
  const note = noteView(document, stage, (p) => void assigned.push(p));
  const deck: Deck = new Deck({
    doc: document,
    stage,
    history: top,
    location: top,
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
        id: at.id,
        token: at.token,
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
        status: hooks.status,
        storage: null,
        fetch: vi.fn(),
        openWindow: (url) => void opened.push({ id: at.id, url }),
        visible: hooks.visible,
        clock: () => Date.now(),
        random: () => 1,
        nav,
        go: hooks.go,
        welcome: hooks.welcome,
        shown: hooks.shown,
      });
      made.push({ id: at.id, token: at.token, shell, nav, box, frames });
      return { shell, nav, box };
    },
    status: (t) => void statuses.push(t),
    note: (n) => {
      notes.push(n);
      note(n);
    },
    bar: backBar(document, stage, () => deck.back()),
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
    const r = await page.call("nav.go", { id: to, ...(row === undefined ? {} : { row }), ...(title === undefined ? {} : { title }) });
    expect(r).toEqual({ jsonrpc: "2.0", id: expect.anything(), result: null });
    connect(to);
    const p = hello(to);
    await p.call("nav.ready");
    return p;
  };
  const boxClass = (id: ArtifactId): string => card(id).box.className;
  const barEl = (): HTMLElement => document.getElementById("back")!;
  const noteEl = (): HTMLElement => document.getElementById("note")!;
  return {
    deck,
    top,
    opened,
    sockets,
    made,
    statuses,
    notes,
    assigned,
    sock,
    card,
    hello,
    connect,
    startA,
    go,
    boxClass,
    barEl,
    noteEl,
    act: (v: boolean) => {
      active = v;
    },
  };
}

const states = (p: Page): NavStateParams[] => p.notifications("nav.state");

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
    expect(push!.state).toEqual({ kartka: 1, c: B, i: 0, h: "#borscht", r: expect.stringMatching(/^[a-z0-9]{8}$/), b: "List", f: aRun });
    expect((push!.state as NavEntry).r).not.toBe(aRun);
    // A's entry got its last write before the push.
    expect(r.top.entries[0]!.state).toMatchObject({ c: A, i: 0, e: "pagea.1" });
    // B's frame opens at the row, and its first port message carries the row once and `go`.
    expect(r.card(B).frames[0]!.src).toMatch(/\/index\.html#borscht$/);
    const b = r.hello(B);
    const port = r.card(B).frames[0]!.window.posted.at(-1)!.message;
    expect(port).toEqual({ kartka: "port", v: 1, nav: { v: 1, at: { i: 0, h: "#borscht", hit: "borscht" }, go: true } });
    void b;
    r.hello(B); // the page reloads itself: no hit
    expect(r.card(B).frames[0]!.window.posted.at(-1)!.message).toEqual({ kartka: "port", v: 1, nav: { v: 1, at: { i: 0, h: "#borscht" }, go: true } });
  });

  it("from an owner root; from the follow card B to C (A vouches again) and back to A (A's own address)", async () => {
    const r = rig(OWNER);
    const a = await r.startA();
    const b = await r.go(a, B);
    expect(r.sock(B).protocols[1]).toBe(`${A}~${OWNER}`);
    expect(r.top.pathname).toBe(`/${B}/${A}~${OWNER}/`);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    const c = await r.go(b, C);
    expect(r.sock(C).protocols[1]).toBe(`${A}~${OWNER}`);
    expect(r.top.pathname).toBe(`/${C}/${A}~${OWNER}/`);
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    const before = r.sockets.length;
    await r.go(c, A, "beets");
    expect(r.sockets).toHaveLength(before + 1);
    expect(r.sock(A).protocols[1]).toBe(OWNER);
    expect(r.top.url).toBe(`/${A}/${OWNER}/#beets`);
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
    expect(r.deck.cards.map((c) => c.id)).toEqual([B, C]);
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
    expect(r.deck.cards.map((c) => c.id)).toEqual([B, A]);
    expect(r.made.filter((m) => m.id === C)[0]!.box.isConnected).toBe(false);
    expect(r.statuses.at(-1)).toBe(TEXT.loading);
    r.connect(A);
    const f = r.card(A).frames[0]!;
    expect(f.waiting).toBe(true);
    r.hello(A);
    expect(f.window.posted.at(-1)!.message).toMatchObject({ nav: { at: { i: 0, e: "pagea.1", pos: { y: 2000 } }, go: true } });
    // The rebuilt run is the same run: B is still its kept card.
    expect(r.card(A).nav.run).toBe((r.top.entries[0]!.state as NavEntry).r);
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
    expect(r.deck.cards.map((c) => c.id)).toEqual([B, A]);
    r.connect(A);
    const a2 = r.hello(A);
    vi.advanceTimersByTime(100);
    expect(await a2.call("nav.push", { kind: "view", e: "pagea.2", h: "#x" })).toMatchObject({ result: { pushed: true, i: 1 } });
    expect(r.deck.cards.map((c) => c.id)).toEqual([A]);
    expect(r.sock(B).closedWith).toBeDefined();
  });

  it("a push on A while B is above it stops B", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B);
    r.top.go(-1);
    await tick();
    expect(r.deck.cards).toHaveLength(2);
    vi.advanceTimersByTime(100);
    expect(await a.call("nav.push", { kind: "view", e: "pagea.2", h: "#x" })).toMatchObject({ result: { pushed: true, i: 1 } });
    expect(r.deck.cards.map((c) => c.id)).toEqual([A]);
    expect(r.sock(B).closedWith).toBeDefined();
  });
});

describe("the bar", () => {
  it("is hidden on the first card and shows the title on the next one, as text and cut", async () => {
    const r = rig();
    const a = await r.startA();
    expect(r.barEl().hidden).toBe(true);
    await r.go(a, B, undefined, "<b>Shopping</b> list");
    const button = r.barEl().querySelector("button")!;
    expect(r.barEl().hidden).toBe(false);
    expect(button.textContent).toBe("‹ <b>Shopping</b> list");
    expect(button.children).toHaveLength(0);
    expect(button.getAttribute("aria-label")).toBe("Back to <b>Shopping</b> list");
    r.top.go(-1);
    await tick();
    expect(r.barEl().hidden).toBe(true);
  });

  it("drops control and bidi characters and collapses spaces in the title, keeps joiners; a blank title says Back", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B, undefined, "  Shop\u202Eping \n\t list\u200B \u{1F468}\u200D\u{1F373} ");
    expect(r.barEl().querySelector("button")!.textContent).toBe("‹ Shopping list \u{1F468}\u200D\u{1F373}");
    r.top.go(-1);
    await tick();
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await r.go(a, C, undefined, " \u2066 \n ");
    expect(r.barEl().querySelector("button")!.textContent).toBe("‹ Back");
  });

  it("cuts a long title and says Back with none", async () => {
    const r = rig();
    const a = await r.startA();
    await r.go(a, B, undefined, "Й".repeat(50));
    const button = r.barEl().querySelector("button")!;
    expect(button.textContent).toBe(`‹ ${"Й".repeat(BAR_LABEL_MAX - 1)}…`);
    r.top.go(-1);
    await tick();
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await r.go(a, C);
    expect(r.barEl().querySelector("button")!.textContent).toBe("‹ Back");
  });

  it("writes the entry, then goes back past B's own views to A's entry", async () => {
    const r = rig();
    const a = await r.startA();
    const b = await r.go(a, B, undefined, "List");
    r.barEl().querySelector("button")!.click();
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
    r.barEl().querySelector("button")!.click();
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
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await b.call("nav.go", { id: C });
    r.connect(C); // C's entry is pushed; C does not show before its nav.ready
    expect([r.top.length, r.top.at]).toEqual([3, 2]);
    expect(r.deck.current?.id).toBe(B);
    expect(r.barEl().querySelector("button")!.textContent).toBe("‹ List");
    r.barEl().querySelector("button")!.click();
    expect(r.top.gos.at(-1)).toBe(-2);
    await tick();
    expect(r.top.at).toBe(0);
    expect(r.deck.current?.id).toBe(A);
    expect(r.sock(C).closedWith).toBeDefined();
    expect(r.deck.cards.map((c) => c.id)).toEqual([A, B]);
  });
});

describe("errors", () => {
  it("bye revoked before welcome: a note, no push, B's box gone, A on screen and its status unchanged", async () => {
    const r = rig();
    const a = await r.startA();
    const said = r.statuses.length;
    await a.call("nav.go", { id: B, row: "x" });
    const box = r.card(B).box;
    r.sock(B).on.open();
    r.sock(B).recv({ t: "bye", reason: "revoked" });
    expect(r.top.pushes).toEqual([]);
    expect(box.isConnected).toBe(false);
    expect(r.deck.current?.id).toBe(A);
    expect(r.deck.cards).toHaveLength(1);
    expect(r.statuses).toHaveLength(said);
    expect(r.noteEl().textContent).toBe(DECK_TEXT.notOpen);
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
    expect(r.notes.at(-1)).toEqual({ text: DECK_TEXT.opening });
    vi.advanceTimersByTime(NAV_GO_MAX_MS - OPENING_MS);
    expect(r.notes.at(-1)).toEqual({ text: DECK_TEXT.cannotOpen });
    expect(r.deck.cards).toHaveLength(1);
    expect(r.top.pushes).toEqual([]);
    // Failing: the socket drops before welcome, again and again.
    vi.advanceTimersByTime(NAV_GATE.gapMs + 1);
    await a.call("nav.go", { id: C });
    for (let k = 0; k < 6 && r.deck.cards.length > 1; k++) {
      r.sock(C).drop();
      vi.advanceTimersByTime(1500 * 2 ** k);
    }
    expect(r.notes.at(-1)).toEqual({ text: DECK_TEXT.cannotOpen });
    expect(r.deck.cards).toHaveLength(1);
  });

  it("an owner root offers Open as member, and goes there only on its click", async () => {
    const r = rig(OWNER);
    const a = await r.startA();
    await a.call("nav.go", { id: B, row: "borscht" });
    r.sock(B).on.open();
    r.sock(B).recv({ t: "bye", reason: "revoked" });
    expect(r.notes.at(-1)).toEqual({ text: DECK_TEXT.notShared, action: { label: DECK_TEXT.openAsMember, path: `/open/${B}#borscht` } });
    expect(r.assigned).toEqual([]);
    const button = r.noteEl().querySelector("button")!;
    expect(button.textContent).toBe(DECK_TEXT.openAsMember);
    button.click();
    expect(r.assigned).toEqual([`/open/${B}#borscht`]);
    vi.advanceTimersByTime(NOTE_ACTION_MS - 1);
    expect(r.noteEl().hidden).toBe(false);
    vi.advanceTimersByTime(1);
    expect(r.noteEl().hidden).toBe(true);
  });

  it("Opening… after 300 ms, gone at the reveal; the waiting card's Loading… never reaches the status line", async () => {
    const r = rig();
    const a = await r.startA();
    const said = [...r.statuses];
    await a.call("nav.go", { id: B });
    vi.advanceTimersByTime(OPENING_MS - 1);
    expect(r.noteEl().hidden).toBe(true);
    vi.advanceTimersByTime(1);
    expect(r.noteEl().textContent).toBe(DECK_TEXT.opening);
    r.connect(B);
    expect(r.statuses).toEqual(said);
    const b = r.hello(B);
    await b.call("nav.ready");
    expect(r.noteEl().hidden).toBe(true);
    expect(r.statuses).toEqual([...said, null]);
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
    expect(r.made.map((m) => m.id)).toEqual([A, B]);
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
    expect(r.noteEl().hidden).toBe(false);
    r.top.go(-1);
    await tick();
    expect(r.deck.cards).toHaveLength(1);
    expect(r.sock(B).closedWith).toBeDefined();
    expect(r.noteEl().hidden).toBe(true);
    expect(r.notes.at(-1)).toBeNull();
    expect(r.deck.current?.id).toBe(A);
  });
});

describe("sockets and visibility", () => {
  it("the kept card keeps its socket, and its content token refresh waits until it is on screen again", async () => {
    const r = rig();
    deckStartWithExp(r, Date.now() + 2 * HOUR);
    const a = r.hello(A);
    await r.go(a, B);
    const ctReqs = () => r.sock(A).messages().filter((m) => m.t === "ct_req").length;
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

describe("version skew", () => {
  it("an rt from before 9.12 in B never sends nav.ready: B shows at NAV_REVEAL_MAX_MS (the 9.12 rt sends it)", async () => {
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
    // The follow token is only in the top path and the socket's subprotocol list.
    expect(r.top.pushes.map((p) => p.path)).toEqual([`/${B}/${A}~${OWNER}/`, `/${C}/${A}~${OWNER}/`]);
    for (const e of r.top.entries) expect(JSON.stringify(e.state)).not.toMatch(/OWNERSECRET|~/);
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
