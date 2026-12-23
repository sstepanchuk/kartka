// The cards of one tab (ARCHITECTURE 9.13). A tap on a `kartka:` link in the card on screen asks, through `nav.go`,
// for another card by id. The deck builds that card's address from the root token it holds (paths.ts cardPath),
// opens it in a new box on top of the card on screen, and pushes one top history entry when its socket says
// `welcome`. The card that the person left stays alive and hidden, so Back shows it at once and exactly as it was.
// At most two cards stay: the one on screen and the one left last; an older one stops and comes back from its entry.
//
// The deck holds the only popstate listener and hands each traversal to the run (one visit of a card) that owns it.
// Every side effect is injected: shell.ts wires the browser in, and tests drive the deck with fakes. Private members
// have # names: esbuild shortens those, not `private` ones (shell.js size).

import { NAV_GATE, NAV_GO_MAX_MS, type NavGoParams } from "@kartka/proto/bridge";
import type { ArtifactId } from "@kartka/proto/ids";
import { cardPath, isOwnerRoot, openPath, parseLocation } from "../paths.ts";
import type { Shell, StatusKey } from "./app.ts";
import { isNavEntry, newRun, PushGate, type HistoryLike, type Navigator } from "./nav.ts";

export type DeckCard = {
  readonly id: ArtifactId;
  readonly token: string;
  readonly run: string;
  readonly shell: Shell;
  readonly nav: Navigator;
  readonly box: HTMLElement;
};

export type CardHooks = {
  status(text: string | null, key: StatusKey | null): void;
  /** The first welcome of this card's socket. */
  welcome(): void;
  /** The first frame is ready: nav.ready, or NAV_REVEAL_MAX_MS after mount. */
  shown(): void;
  /** nav.go from this card's current port. */
  go(params: NavGoParams): void;
  /** The document is visible and this card is on screen. */
  visible(): boolean;
};

export type DeckNote = { text: string; action?: { label: string; path: string } };

export type DeckDeps = {
  doc: Document;
  /** #stage. */
  stage: HTMLElement;
  /** windowHistory(window). */
  history: HistoryLike;
  /** The top address: a traversal to a run that is not kept rebuilds its card from the path. */
  location: Pick<Location, "pathname">;
  /** Builds a Shell and its Navigator for one card, in a new box; the deck gives the hooks. */
  makeCard(
    at: { id: ArtifactId; token: string; run?: string; label?: string; from?: string; hit?: string; hidden: boolean },
    hooks: CardHooks,
  ): { shell: Shell; nav: Navigator; box: HTMLElement };
  /** #status. */
  status(text: string | null): void;
  /** #note. */
  note(n: DeckNote | null): void;
  /** #back; null hides it. */
  bar(label: string | null): void;
  /** Monotonic ms. */
  clock: () => number;
  activation: () => boolean;
  random: (n: number) => Uint8Array;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
};

/** The note's words (ARCHITECTURE 9.13 item 7). English, as all of the shell's TEXT. */
export const DECK_TEXT = {
  opening: "Opening…",
  notOpen: "This card is not open to you.",
  notShared: "This card is not open through links.",
  openAsMember: "Open as member",
  cannotOpen: "Cannot open the card. Try again.",
  back: "Back",
} as const;
export const NOTE_MS = 4000;
export const NOTE_ACTION_MS = 8000;
export const OPENING_MS = 300;
/** The bar's label is cut to this many characters, with "…". */
export const BAR_LABEL_MAX = 40;

/** A status that ends a Shell for good: before `welcome` it is a refusal (4.11 item 7). */
const TERMINAL: ReadonlySet<StatusKey | null> = new Set(["revoked", "expired", "deleted", "closed", "invalid"]);

/** A live card and what the deck keeps about it. */
type Card = DeckCard & {
  /** The last status of its Shell; #status shows it while the card is on screen. */
  text: string | null;
  /** When it was last on screen (a count): the oldest stops first. */
  seen: number;
  /** A switch: its path, and its row. */
  path?: string;
  row?: string;
  welcomed: boolean;
};

/** A box's place: on screen (null), opening on top (`wait`), or kept hidden (`away`). */
function place(box: HTMLElement, cls: "wait" | "away" | null): void {
  box.className = cls === null ? "card" : `card ${cls}`;
  box.toggleAttribute("inert", cls !== null);
  if (cls === null) box.removeAttribute("aria-hidden");
  else box.setAttribute("aria-hidden", "true");
}

export class Deck {
  readonly #deps: DeckDeps;
  /** One gate for all switches of the tab, apart from each card's own gate for its pushes. */
  readonly #gate: PushGate;
  #live: Card[] = [];
  #screen: Card | null = null;
  #opening: Card | null = null;
  #lastGo = -Infinity;
  #seen = 0;
  #noteTimer: unknown = null;
  #goTimer: unknown = null;
  #openTimer: unknown = null;

  constructor(deps: DeckDeps) {
    this.#deps = deps;
    this.#gate = new PushGate(deps.clock, deps.activation);
  }

  /** The card on screen. */
  get current(): DeckCard | null {
    return this.#screen;
  }

  /** The live cards: on screen, kept, opening. At most 3, and 2 once the opening card shows. */
  get cards(): readonly DeckCard[] {
    return this.#live;
  }

  /** The first card, from the address (parseLocation). */
  start(id: ArtifactId, token: string): void {
    this.#deps.history.onPop((s) => this.#onPop(s));
    const c = this.#make(id, token, { hidden: false });
    this.#screen = c;
    c.seen = ++this.#seen;
    c.shell.start();
    this.#deps.bar(c.nav.label);
  }

  /**
   * The bar's button: write the current entry, then history.go(-(i + 1)): the previous card's entry. A card that
   * opens and has its entry already (after `welcome`, before the reveal) is one entry more above.
   */
  back(): void {
    const c = this.#screen;
    if (c === null) return;
    c.nav.save();
    try {
      this.#deps.history.go(-(c.nav.entry.i + (this.#opening?.welcomed ? 2 : 1)));
    } catch {
      // The browser refused: nothing changes.
    }
  }

  onWindowMessage(e: MessageEvent | { source: unknown; data: unknown }): void {
    // Each Shell takes the hello only from its own frame.
    for (const c of [...this.#live]) c.shell.onWindowMessage(e);
  }

  onOnline(): void {
    for (const c of [...this.#live]) c.shell.onOnline();
  }

  onVisibilityChange(): void {
    // A hidden tab may be frozen or discarded next: the entry on screen gets its last position now.
    if (this.#deps.doc.visibilityState === "hidden") this.#screen?.nav.save();
    for (const c of [...this.#live]) c.shell.onVisibilityChange();
  }

  onPageHide(): void {
    this.#screen?.nav.save();
  }

  /** Esc in the shell page: one step back inside the card on screen, never to another card. */
  onEscape(): void {
    this.#screen?.nav.back();
  }

  // -------------------------------------------------------------------------------------------------------

  #make(id: ArtifactId, token: string, at: { run?: string; label?: string; from?: string; hit?: string; hidden: boolean }): Card {
    let card: Card | null = null;
    const hooks: CardHooks = {
      status: (text, key) => card && this.#onStatus(card, text, key),
      welcome: () => card && this.#onWelcome(card),
      shown: () => card !== null && card === this.#opening && card.welcomed && this.#reveal(card),
      go: (p) => card && this.#onGo(card, p),
      visible: () => card === this.#screen && this.#deps.doc.visibilityState === "visible",
    };
    const { shell, nav, box } = this.#deps.makeCard({ id, token, ...at }, hooks);
    const c: Card = {
      id,
      token,
      shell,
      nav,
      box,
      get run() {
        return nav.run;
      },
      text: null,
      seen: 0,
      welcomed: false,
    };
    card = c;
    nav.onPush = () => this.#onPush(c);
    this.#live.push(c);
    return c;
  }

  #onStatus(c: Card, text: string | null, key: StatusKey | null): void {
    c.text = text;
    if (c === this.#screen) this.#deps.status(text);
    if (c !== this.#opening) return;
    // After `welcome` its entry is pushed: an end then shows on that card, as on any card.
    if (c.welcomed) {
      if (TERMINAL.has(key)) this.#reveal(c);
    } else if (TERMINAL.has(key)) this.#fail(c, true);
    else if (key === "failing") this.#fail(c, false);
  }

  /** nav.go from a card: the gate decides now (9.13 item 8), the push comes at the new card's `welcome`. */
  #onGo(from: Card, p: NavGoParams): void {
    if (from !== this.#screen || this.#opening !== null || this.#deps.doc.visibilityState !== "visible") return;
    const now = this.#deps.clock();
    if (now - this.#lastGo <= NAV_GATE.gapMs) return;
    const path = cardPath(from, p.id);
    const to = path === null ? null : parseLocation(path);
    if (to === null || !this.#gate.allow()) return;
    this.#lastGo = now;
    const b = this.#make(to.id, to.token, { run: newRun(this.#deps.random), label: (p.title ?? "").replace(/[\p{Cc}\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu, "").replace(/\s+/g, " ").trim(), from: from.run, hit: p.row, hidden: true });
    b.path = path!;
    b.row = p.row;
    this.#opening = b;
    place(b.box, "wait");
    this.#openTimer = this.#deps.setTimeout(() => this.#showNote({ text: DECK_TEXT.opening }, NAV_GO_MAX_MS), OPENING_MS);
    this.#goTimer = this.#deps.setTimeout(() => this.#fail(b, false), NAV_GO_MAX_MS);
    b.shell.start();
  }

  /** The new card's socket said `welcome`: the card on screen parks, and the new card's entry is pushed. */
  #onWelcome(c: Card): void {
    c.welcomed = true;
    if (c !== this.#opening || this.#screen === null) return;
    this.#deps.clearTimeout(this.#goTimer);
    const from = this.#screen;
    from.nav.park();
    if (c.nav.enter(c.path!)) return;
    // The browser refused the push: the card on screen takes its own entry back.
    from.nav.pop(this.#deps.history.state);
    this.#fail(c, false);
  }

  /** The opening card's first frame is ready: it takes the screen. */
  #reveal(c: Card): void {
    this.#endOpening();
    this.#swap(c);
  }

  /** No card is opening any more: its timers stop and its note goes. */
  #endOpening(): void {
    this.#opening = null;
    this.#deps.clearTimeout(this.#openTimer);
    this.#deps.clearTimeout(this.#goTimer);
    this.#showNote(null, 0);
  }

  /** The opening card did not open: it goes, and the note says why. Nothing was pushed. */
  #fail(c: Card, refused: boolean): void {
    if (c !== this.#opening) return;
    this.#drop(c);
    const owner = refused && isOwnerRoot(c.token);
    const text = !refused ? DECK_TEXT.cannotOpen : owner ? DECK_TEXT.notShared : DECK_TEXT.notOpen;
    const note: DeckNote = owner ? { text, action: { label: DECK_TEXT.openAsMember, path: openPath(c.id, c.row) } } : { text };
    this.#showNote(note, owner ? NOTE_ACTION_MS : NOTE_MS);
  }

  #showNote(n: DeckNote | null, ms: number): void {
    this.#deps.clearTimeout(this.#noteTimer);
    this.#deps.note(n);
    if (n !== null) this.#noteTimer = this.#deps.setTimeout(() => this.#deps.note(null), ms);
  }

  /** Stops a card for good: its socket closes and its box goes. */
  #drop(c: Card): void {
    if (c === this.#opening) this.#endOpening();
    this.#live = this.#live.filter((x) => x !== c);
    c.shell.stop();
    c.box.remove();
  }

  /** `to` takes the screen; the card on screen becomes the kept one, and a third live card stops. */
  #swap(to: Card): void {
    const from = this.#screen;
    if (from === to) return;
    const f = this.#deps.doc.activeElement;
    const focus = from === null || f === null || f === this.#deps.doc.body || from.box.contains(f);
    if (from !== null) place(from.box, "away");
    place(to.box, null);
    this.#screen = to;
    to.seen = ++this.#seen;
    this.#deps.status(to.text);
    this.#deps.bar(to.nav.label);
    if (focus) to.box.querySelector("iframe")?.focus();
    for (const c of this.#live) c.shell.onVisibilityChange();
    const kept = this.#live.filter((c) => c !== to && c !== this.#opening).sort((a, b) => a.seen - b.seen);
    while (kept.length > 1) this.#drop(kept.shift()!);
  }

  /**
   * The card on screen made an entry: a kept card switched to from its run is above it, and its entries are gone. The
   * entries carry that run (`f`), so this holds also for a card that a reload or a traversal rebuilt.
   */
  #onPush(c: Card): void {
    if (c !== this.#screen) return;
    for (const k of this.#live) if (k !== c && k !== this.#opening && k.nav.from === c.run) this.#drop(k);
  }

  /**
   * A traversal of the top history. It stops a card that is opening. The live run that owns the entry takes the
   * screen; with none, a card is rebuilt from the address and the entry (as after a top reload); an entry of no card
   * at this address changes nothing.
   */
  #onPop(state: unknown): void {
    if (this.#opening !== null) this.#drop(this.#opening);
    const owner = this.#live.find((c) => c.nav.owns(state));
    const loc = owner === undefined ? parseLocation(this.#deps.location.pathname) : null;
    if (owner === undefined && (loc === null || !isNavEntry(state, loc.id))) return;
    for (const c of this.#live) if (c !== owner) c.nav.leave();
    if (owner !== undefined) {
      owner.nav.pop(state);
      return this.#swap(owner);
    }
    const c = this.#make(loc!.id, loc!.token, { run: (state as { r?: string }).r ?? "", hidden: false });
    c.shell.start();
    this.#swap(c);
  }
}
