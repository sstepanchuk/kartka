// The cards of one tab (ARCHITECTURE 9.13). A tap on a `kartka:` link in the card on screen asks, through `nav.go`,
// for another card by id. The deck builds that card's token and address from the root token it holds (paths.ts
// cardToken, addressOf), opens it in a new box on top of the card on screen, and pushes one top history entry when its
// socket says `welcome`. An owner root never stands in an address (decision 118): the deck holds it in memory and
// gives a rebuilt card its token from it. The card that the person left stays alive and hidden, so Back shows it at once and exactly as it was.
// At most two cards stay: the one on screen and the one left last; an older one stops and comes back from its entry.
//
// The deck holds the only popstate listener and hands each traversal to the run (one visit of a card) that owns it.
// Every side effect is injected: shell.ts wires the browser in, and tests drive the deck with fakes. Private members
// have # names: esbuild shortens those, not `private` ones (shell.js size).

import { NAV_GO_MAX_MS, type NavGoParams, type NavRect } from "@kartka/proto/nav";
import type { ArtifactId } from "@kartka/proto/ids";
import { holderOf } from "../client/access.ts";
import { isEnd, netToast, START, type CardState, type Holder } from "../client/card-state.ts";
import type { CardHooks, StatusView } from "../client/hooks.ts";
import { addressOf, cardAt, cardToken, isOwnerRoot, openPath, ownerRoot, type Root } from "../paths.ts";
import type { Shell } from "../client/shell.ts";
import { isNavEntry, newRun, SwitchGate, type HistoryLike, type NavEntry, type Navigator } from "./nav.ts";
import { NOTE_ACTION_MS, NOTE_MS, OPENING_MS } from "./timing.ts";

/** A live card: `state` is its Shell's last one, `holder` whose card it is (client/card-state.ts). */
export type DeckCard = {
  readonly id: ArtifactId;
  readonly token: string;
  readonly run: string;
  readonly shell: Shell;
  readonly nav: Navigator;
  readonly box: HTMLElement;
  readonly state: CardState;
  readonly holder: Holder;
};

/**
 * A note of the deck by key (the view translates it, strings.ts NOTE_TEXT and COPY_TEXT), the place's name that
 * `copiedAt` words, and its one button: a top navigation to `path`, or Copy's "From the start" (`run`). `opening` is
 * the 2 px line at the top of the stage; the others are toasts (ARCHITECTURE 9.13 item 7, decision 129).
 */
export type DeckNote = {
  key: "opening" | "notOpen" | "notShared" | "cannotOpen" | "copied" | "copiedAt" | "copiedStart" | "copyFailed";
  place?: string;
  action?: { key: "openAsMember"; path: string } | { key: "fromStart"; run(): void };
};

/** The connection's part of the toast: "Offline" until the state changes, "Back online" once, or nothing. */
export type NetToast = "offline" | "online" | null;

/** Asks the card on screen about the open pill's rectangle (Shell.probe). */
export type PillAsk = (r: NavRect, done: (busy: boolean | null) => void) => void;

/**
 * The card switch's direction, as `html[data-nav]` (ARCHITECTURE 9.13 item 5): the stylesheet moves the boxes by it.
 * `none`: no motion (the browser drew its own, or the direction is not known).
 */
type NavDir = "forward" | "back" | "none";

type DeckDeps = {
  doc: Document;
  /** windowHistory(window). */
  history: HistoryLike;
  /** The top address: a traversal to a run that is not kept rebuilds its card from it (paths.ts cardAt). */
  location: Pick<Location, "pathname" | "search">;
  /**
   * location.reload(): a traversal to an owner address of another root (decision 118). The Worker maps the address,
   * and the reloaded page starts at the same entry with its state.
   */
  reload(): void;
  /** Builds a Shell and its Navigator for one card, in a new box; the deck gives the hooks. */
  makeCard(
    at: { id: ArtifactId; token: string; run?: string; label?: string; from?: string; hit?: string; hidden: boolean },
    hooks: CardHooks,
  ): { shell: Shell; nav: Navigator; box: HTMLElement };
  /**
   * #status and `html[data-state]` for the card on screen, at each of its states and when it takes the screen (the
   * view reads the selectors of card-state.ts; "Offline" of a card that had `welcome` is the toast's, not the line's).
   */
  status: StatusView;
  /** The deck's notes: the line (`opening`) and the toasts. */
  note(n: DeckNote | null): void;
  /** The toast of the connection of the card on screen. */
  net(n: NetToast): void;
  /**
   * #back; null hides it. Each other call is one show of a card with a back pill (9.13 item 5): `ask` asks the card
   * (Shell.probe) whether it has something under the open pill, and `done` gets busy, free, or null for no answer.
   */
  pill(label: string | null, ask?: PillAsk): void;
  /**
   * The cold-open loader (ARCHITECTURE 9.15 item 10): on while the card on screen has not shown its first frame (the
   * first card, or one rebuilt from its entry), off once it has, or once an end screen takes the page.
   */
  cold?(on: boolean): void;
  /** Monotonic ms. */
  clock: () => number;
  activation: () => boolean;
  random: (n: number) => Uint8Array;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
};

/**
 * What a back label never holds: the characters that a person's name may not hold (proto share.ts PERSON_BAD_RE, a test
 * keeps the two the same): controls, line breaks and format characters, but the two joiners. Card A's title floats
 * over card B, so no bidi control or invisible character of A's page reaches B's screen.
 */
const LABEL_BAD_RE = /[\p{Cc}\p{Zl}\p{Zp}]|(?![\u200c\u200d])\p{Cf}/gu;

/**
 * A back label from a page or an entry: without LABEL_BAD_RE's characters (a line break among them becomes a space),
 * each run of white space one space.
 */
export function cleanLabel(label: string): string {
  return label
    .replace(LABEL_BAD_RE, (c) => (/\s/.test(c) ? " " : ""))
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * A card's life in the deck (U6, CODEMAP 1): `opening` on top of the card on screen, invisible and inert, until its
 * first frame; on `screen`; `kept` hidden and alive, so Back shows it at once; `stopped` for good, its socket closed
 * and its box gone. A switch opens a card, its reveal puts it on screen and keeps the one that was there, and of the
 * kept cards only the one left last stays. A card rebuilt from its entry is kept until it takes the screen, in the same
 * task. `welcome` is no stage: a rebuilt card is on screen before it, an opening card has it before its reveal.
 */
type Life = "opening" | "screen" | "kept" | "stopped";

/** A live card and what the deck keeps about it. */
type Card = DeckCard & {
  life: Life;
  /** Its Shell's last state; #status shows it while the card is on screen. An end before `welcome` is a refusal. */
  state: CardState;
  /** When it was last on screen (a count): the oldest stops first. */
  seen: number;
  /** A switch: its path, and its row. */
  path?: string;
  row?: string;
  welcomed: boolean;
};

/** Card `c` moves to a living stage, and its box shows it: on screen, opening on top (`wait`) or kept (`away`). */
function place(c: Card, life: Exclude<Life, "stopped">): void {
  const box = c.box;
  const hidden = life !== "screen";
  c.life = life;
  box.className = hidden ? `card ${life === "opening" ? "wait" : "away"}` : "card";
  box.toggleAttribute("inert", hidden);
  if (hidden) box.setAttribute("aria-hidden", "true");
  else box.removeAttribute("aria-hidden");
}

export class Deck {
  readonly #deps: DeckDeps;
  /** One gate for all switches of the tab, apart from each card's own gate for its pushes. */
  readonly #gate: SwitchGate;
  /** The cards that are not stopped. */
  #live: Card[] = [];
  #seen = 0;
  #noteTimer: unknown = null;
  #goTimer: unknown = null;
  #openTimer: unknown = null;
  /** The owner root of this tab, in memory only (decision 118); null for a link root. */
  #root: Root | null = null;
  /** The card on screen while the loader waits for its first frame. */
  #cold: Card | null = null;

  constructor(deps: DeckDeps) {
    this.#deps = deps;
    this.#gate = new SwitchGate(deps.clock, deps.activation, (cb, ms) => deps.setTimeout(cb, ms));
  }

  /** The card on screen. */
  get current(): DeckCard | null {
    return this.#screen ?? null;
  }

  get #screen(): Card | undefined {
    return this.#live.find((c) => c.life === "screen");
  }

  get #opening(): Card | undefined {
    return this.#live.find((c) => c.life === "opening");
  }

  /** The first card: from the address (a link), or from the shell's token request (an owner address). */
  start(id: ArtifactId, token: string): void {
    this.#root = ownerRoot(id, token);
    this.#deps.history.onPop((s, ua) => this.#onPop(s, ua === true));
    const c = this.#make(id, token, { hidden: false }, "screen");
    this.#warm(c);
    c.seen = ++this.#seen;
    c.shell.start();
    this.#pill(c);
  }

  /** The pill of `c`, which takes the screen: its label and its ask. */
  #pill(c: Card): void {
    this.#deps.pill(c.nav.label, (r, done) => c.shell.probe(r, done));
  }

  /**
   * The pill's button: write the current entry, then history.go(-(i + 1)): the previous card's entry. A card that
   * opens and has its entry already (after `welcome`, before the reveal) is one entry more above.
   */
  back(): void {
    const c = this.#screen;
    if (c === undefined) return;
    c.nav.save();
    try {
      this.#deps.history.go(-(c.nav.entry.i + (this.#opening?.welcomed ? 2 : 1)));
    } catch {
      // The browser refused: nothing changes.
    }
  }

  /**
   * "Try again" on the end screen "No connection" (9.15 item 11): the card on screen connects again at once, behind the
   * loader, with no reload. Only a card that never connected says "No connection".
   */
  retry(): void {
    const c = this.#screen;
    if (c === undefined || c.state.kind !== "failing") return;
    this.#warm(c);
    c.shell.retry();
  }

  /**
   * A toast of the shell's own (Copy, decision 129) in the deck's one channel: it takes the place of the note on
   * screen and goes after `ms`.
   */
  notify(n: DeckNote, ms: number): void {
    this.#showNote(n, ms);
  }

  /** The loader waits for `c`'s first frame (null: it waits for none). */
  #warm(c: Card | null): void {
    if (c === this.#cold) return;
    this.#cold = c;
    this.#deps.cold?.(c !== null);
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

  #make(
    id: ArtifactId,
    token: string,
    at: { run?: string; label?: string; from?: string; hit?: string; hidden: boolean },
    life: Life,
  ): Card {
    let card: Card | null = null;
    const hooks: CardHooks = {
      onState: (s) => card && this.#onState(card, s),
      welcome: () => card && this.#onWelcome(card),
      shown: () => {
        if (card !== null && card === this.#cold) this.#warm(null);
        else if (card?.life === "opening" && card.welcomed) this.#reveal(card);
      },
      go: (p) => card && this.#onGo(card, p),
      visible: () => card?.life === "screen" && this.#deps.doc.visibilityState === "visible",
    };
    const { shell, nav, box } = this.#deps.makeCard({ id, token, ...at }, hooks);
    const c: Card = {
      id,
      token,
      shell,
      nav,
      box,
      life,
      get run() {
        return nav.run;
      },
      state: START,
      holder: holderOf(token),
      seen: 0,
      welcomed: false,
    };
    card = c;
    nav.onPush = () => this.#onPush(c);
    this.#live.push(c);
    return c;
  }

  #onState(c: Card, s: CardState): void {
    const was = c.state;
    c.state = s;
    // An end screen takes the page: the loader goes.
    const screen = isEnd(s) || s.kind === "failing";
    if (c === this.#cold && screen) this.#warm(null);
    if (c.life === "screen") this.#tell(c, was);
    if (c.life !== "opening") return;
    // After `welcome` its entry is pushed: an end then shows on that card, as on any card.
    if (c.welcomed) {
      if (isEnd(s)) this.#reveal(c);
    } else if (screen) this.#fail(c, isEnd(s));
  }

  /**
   * nav.go from a card on screen, with no card opening: the gate decides at the tap (9.13 item 8, SwitchGate); the
   * push comes at the new card's `welcome`.
   */
  #onGo(from: Card, p: NavGoParams): void {
    const token = cardToken(from, p.id);
    const path = token === null ? null : addressOf(p.id, token);
    if (token === null || path === null) return;
    const ready = (): boolean =>
      from.life === "screen" && this.#opening === undefined && this.#deps.doc.visibilityState === "visible";
    this.#gate.go(ready, () => {
      const b = this.#make(
        p.id,
        token,
        { run: newRun(this.#deps.random), label: cleanLabel(p.title ?? ""), from: from.run, hit: p.row, hidden: true },
        "opening",
      );
      b.path = path;
      b.row = p.row;
      place(b, "opening");
      this.#openTimer = this.#deps.setTimeout(() => this.#showNote({ key: "opening" }, NAV_GO_MAX_MS), OPENING_MS);
      this.#goTimer = this.#deps.setTimeout(() => this.#fail(b, false), NAV_GO_MAX_MS);
      b.shell.start();
    });
  }

  /** The new card's socket said `welcome`: the card on screen parks, and the new card's entry is pushed. */
  #onWelcome(c: Card): void {
    c.welcomed = true;
    const from = this.#screen;
    if (c.life !== "opening" || from === undefined) return;
    this.#deps.clearTimeout(this.#goTimer);
    from.nav.park();
    if (c.nav.enter(c.path!)) return;
    // The browser refused the push: the card on screen takes its own entry back.
    from.nav.pop(this.#deps.history.state);
    this.#fail(c, false);
  }

  /** The opening card's first frame is ready: it takes the screen. */
  #reveal(c: Card): void {
    this.#endOpening();
    this.#swap(c, "forward");
  }

  /** The opening card leaves `opening`: its timers stop and its note goes. */
  #endOpening(): void {
    this.#deps.clearTimeout(this.#openTimer);
    this.#deps.clearTimeout(this.#goTimer);
    this.#showNote(null, 0);
  }

  /** The opening card did not open: it goes, and the note says why. Nothing was pushed. */
  #fail(c: Card, refused: boolean): void {
    if (c.life !== "opening") return;
    this.#stop(c);
    const owner = refused && isOwnerRoot(c.token);
    const key = !refused ? "cannotOpen" : owner ? "notShared" : "notOpen";
    const note: DeckNote = owner ? { key, action: { key: "openAsMember", path: openPath(c.id, c.row) } } : { key };
    this.#showNote(note, owner ? NOTE_ACTION_MS : NOTE_MS);
  }

  #showNote(n: DeckNote | null, ms: number): void {
    this.#deps.clearTimeout(this.#noteTimer);
    this.#deps.note(n);
    if (n !== null) this.#noteTimer = this.#deps.setTimeout(() => this.#deps.note(null), ms);
  }

  /** `stopped`: the card's socket closes and its box goes, for good. */
  #stop(c: Card): void {
    if (c.life === "opening") this.#endOpening();
    c.life = "stopped";
    this.#live = this.#live.filter((x) => x !== c);
    c.shell.stop();
    c.box.remove();
  }

  /**
   * #status and the toast for the card on screen. A card that once had `welcome` says "Offline" in the toast, not in
   * the line, and "Back online" when the same card's socket comes back (`was`); a swap never says it.
   */
  #tell(c: Card, was: CardState | null = null): void {
    this.#deps.status(c.state, c);
    this.#deps.net(netToast(was, c.state));
  }

  /**
   * `to` takes the screen; the card on screen becomes the kept one, and a third live card stops. `nav` goes on `<html>`
   * in the same task, just before the boxes change: the stylesheet moves them by it (ARCHITECTURE 9.13 item 5).
   */
  #swap(to: Card, nav: NavDir): void {
    const from = this.#screen;
    if (from === to) return;
    const f = this.#deps.doc.activeElement;
    const focus = from === undefined || f === null || f === this.#deps.doc.body || from.box.contains(f);
    this.#deps.doc.documentElement.setAttribute("data-nav", nav);
    // A card rebuilt from its entry has not connected yet: the loader waits for it too.
    this.#warm(to.welcomed || isEnd(to.state) || to.state.kind === "failing" ? null : to);
    if (from !== undefined) place(from, "kept");
    place(to, "screen");
    to.seen = ++this.#seen;
    this.#tell(to);
    this.#pill(to);
    if (focus) to.box.querySelector("iframe")?.focus();
    for (const c of this.#live) c.shell.onVisibilityChange();
    const kept = this.#live.filter((c) => c.life === "kept").sort((a, b) => a.seen - b.seen);
    while (kept.length > 1) this.#stop(kept.shift()!);
  }

  /**
   * The card on screen made an entry: a kept card switched to from its run is above it, and its entries are gone. The
   * entries carry that run (`f`), so this holds also for a card that a reload or a traversal rebuilt.
   */
  #onPush(c: Card): void {
    if (c.life !== "screen") return;
    for (const k of this.#live) if (k.life === "kept" && k.nav.from === c.run) this.#stop(k);
  }

  /**
   * The top window's `hashchange` (decision 128, PLAN 4.7): a fragment that the person pasted in the same tab, which
   * the browser made a new entry with no state for. The same as its `popstate` (#onPop); whichever comes first adopts
   * the entry, and the other finds it adopted.
   */
  onHashChange(): void {
    if (this.#deps.history.state === null) this.#adopt();
  }

  /**
   * A top entry with no state at the address of the card on screen (decision 128, the second-link fix): never a
   * silent no-op, but the next entry of that card's run (Navigator.adopt). A card that is opening stops first; an
   * entry at another address changes nothing.
   */
  #adopt(): void {
    const o = this.#opening;
    if (o !== undefined) this.#stop(o);
    const s = this.#screen;
    const at = cardAt(this.#deps.location, this.#root);
    if (s === undefined || at === null || at.id !== s.id) return;
    s.nav.adopt();
  }

  /**
   * A traversal of the top history. It stops a card that is opening. Then the live run that owns the entry takes the
   * screen; with none, a card is rebuilt from the address and the entry (as after a top reload); an entry of no card at
   * this address changes nothing more. An owner address takes its token from the held root (decision 118); one of
   * another root reloads the page, and the Worker maps it.
   * The motion's direction comes from the runs: a kept card opened from the card on screen is Forward, the card that
   * the card on screen was opened from is Back. `ua` (the browser animated the traversal), any other kept card and a
   * rebuilt card (it has no start pose) get no motion.
   */
  #onPop(state: unknown, ua: boolean): void {
    const o = this.#opening;
    if (o !== undefined) this.#stop(o);
    const at = cardAt(this.#deps.location, this.#root);
    const owner = this.#live.find((c) => c.nav.owns(state));
    if (owner === undefined && state === null) return this.#adopt();
    if (owner === undefined && (at === null || !isNavEntry(state, at.id))) return;
    for (const c of this.#live) if (c !== owner) c.nav.leave();
    if (owner !== undefined) {
      owner.nav.pop(state);
      const s = this.#screen;
      return this.#swap(
        owner,
        ua || s === undefined
          ? "none"
          : owner.nav.from === s.run
            ? "forward"
            : s.nav.from === owner.run
              ? "back"
              : "none",
      );
    }
    const { id, token } = at!;
    if (token === null) return this.#deps.reload();
    const c = this.#make(id, token, { run: (state as NavEntry).r, hidden: false }, "kept");
    c.shell.start();
    this.#swap(c, "none");
  }
}
