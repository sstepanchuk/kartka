// Navigation inside a card, the top document's half (ARCHITECTURE 9.12). One history owner: only the top document
// makes history entries. By link that is the tab's session history; in chat it is a memory stack (the viewer). rt in
// the frame maps the page's history calls, "#x" links, links to other files and dialog.showModal() onto nav.* calls,
// and this navigator turns them into entries: one entry per tap (the gate), never out of the card (the clamp).
//
// Each entry is the top document's `history.state`. It holds the card, the place in the card's run, the file, the
// page's view (fragment and small JSON state), an overlay (a page dialog, rt's photo viewer) and the scroll position.
// Nothing goes to localStorage or to the server. Every side effect is injected, so tests drive it with fakes.
//
// Between cards (9.13) the deck (deck.ts) runs one navigator per live card, each for one run (one visit of a card,
// `r` in its entries). Only the navigator of the card on screen touches the top history; the others keep their
// changes in memory. The deck holds the only popstate listener and hands each traversal to the run that owns it.

import {
  NAV_ENTRIES_MAX,
  NAV_STATE_MAX_BYTES,
  NAV_VERSION,
  type NavMethods,
  type NavPos,
  type NavPushParams,
  type NavPushResult,
  type NavReplaceParams,
  type NavStart,
  type NavStateParams,
} from "@kartka/proto/nav";
import { NAV_GATE } from "@kartka/proto/pacing";
import type { JsonValue } from "@kartka/proto/data";
import { isPlainObject, jsonByteLength } from "@kartka/proto/json";
import { TITLE_MAX, type ArtifactId } from "@kartka/proto/ids";
import { baseOf, placeHash, placeHashAt, placeUrl, type Base } from "../paths.ts";
import { isNavPos } from "../client/checks.ts";
import { isNavFile, isNavHash, isNavKey, isNavZoom } from "@kartka/proto/guards";

/** The part of window.history and its popstate that the navigator uses. Link: the top window. Chat: MemoryHistory. */
export interface HistoryLike {
  readonly state: unknown;
  /**
   * The place that the address names now, as a fragment (paths.ts placeHashAt: a fragment that is a valid place, else
   * the place in the path), or "" ("" for MemoryHistory). The navigator reads it at a first open and when it adopts
   * an entry with no state (decision 128).
   */
  readonly hash: string;
  /**
   * `h`: "" or a fragment that matches NAV_HASH_RE. windowHistory makes the URL of its own window's address with the
   * place of `h` in the path, and no fragment (decision 128, paths.ts placeUrl); MemoryHistory ignores it. The
   * navigator never passes a URL.
   * `path` (a switch, 9.13): only from cardPath, checked by windowHistory, which throws on any other. A link path
   * (`/<id>/<token>/`, parseLocation) keeps the window's own query; a signed-in address (`/<id>` or `/<id>?via=<A>`
   * in the canonical form only) carries its own query. MemoryHistory ignores it.
   */
  pushState(state: unknown, h: string, path?: string): void;
  /** `h`: as for pushState; the entry keeps its address (path and query), with the place of `h`. */
  replaceState(state: unknown, h: string): void;
  go(delta: number): void;
  /**
   * Runs `cb` with the new state after each traversal, asynchronously, as popstate does. `ua`: the browser drew its
   * own animation of the traversal (`PopStateEvent.hasUAVisualTransition`, a swipe back), so the page adds none.
   */
  onPop(cb: (state: unknown, ua?: boolean) => void): () => void;
}

/** An array of entries and an index. A push drops the entries after the index. States are copied, as by a browser. */
export class MemoryHistory implements HistoryLike {
  readonly hash: string = "";
  #entries: unknown[] = [null];
  #at = 0;
  readonly #listeners = new Set<(state: unknown) => void>();

  get state(): unknown {
    return this.#entries[this.#at];
  }

  pushState(state: unknown): void {
    this.#entries.splice(this.#at + 1, this.#entries.length, structuredClone(state));
    this.#at++;
  }

  replaceState(state: unknown): void {
    this.#entries[this.#at] = structuredClone(state);
  }

  /** As a browser: past either end nothing happens. A step reports its new state in a microtask. */
  go(delta: number): void {
    const to = this.#at + delta;
    if (delta === 0 || to < 0 || to >= this.#entries.length) return;
    this.#at = to;
    const state = structuredClone(this.#entries[to]);
    queueMicrotask(() => {
      for (const cb of this.#listeners) cb(state);
    });
  }

  onPop(cb: (state: unknown) => void): () => void {
    this.#listeners.add(cb);
    return () => this.#listeners.delete(cb);
  }
}

/**
 * The base of a switch's path (9.13): a link path `/<id>/<token>/` with the window's own query, or a signed-in address
 * with its own canonical query; null for anything else.
 */
function switchBase(path: string, search: string): Base | null {
  const q = path.indexOf("?");
  const base = baseOf(q < 0 ? path : path.slice(0, q), q < 0 ? "" : path.slice(q));
  if (base === null || `${base.path}${base.query}` !== path) return null;
  // A link path comes with no query of its own: it takes the window's.
  if (base.path.endsWith("/")) return q < 0 ? { path: base.path, query: search } : null;
  return base;
}

/**
 * `history` and `popstate` of a window. The URL is the window's own address (its base: paths.ts baseOf) with the
 * place of the entry's fragment in the path and no fragment (decision 128); a switch gives another card's address:
 * a link path `/<id>/<token>/` (with the window's own query) or a signed-in address with its own query. The shell
 * writes no owner token into an entry: it runs a card only at a link path or a signed-in address (paths.ts
 * parseLocation, parseCardLocation), and a switch's path is a link path only for a link root.
 */
export function windowHistory(win: Window): HistoryLike {
  const url = (h: string, path?: string): string => {
    const loc = win.location;
    const base = path === undefined ? baseOf(loc.pathname, loc.search) : switchBase(path, loc.search);
    if (path !== undefined && base === null) throw new TypeError("path");
    // No base: an old address (`/open/<id>` in an entry from before decision 128) keeps its path, with the fragment.
    return base === null ? loc.pathname + loc.search + h : placeUrl(base, h);
  };
  return {
    get state() {
      return win.history.state;
    },
    get hash() {
      return placeHashAt(win.location);
    },
    pushState: (state, h, path) => win.history.pushState(state, "", url(h, path)),
    replaceState: (state, h) => win.history.replaceState(state, "", url(h)),
    go: (delta) => win.history.go(delta),
    onPop(cb) {
      const on = (e: PopStateEvent): void => cb(e.state, e.hasUAVisualTransition === true);
      win.addEventListener("popstate", on);
      return () => win.removeEventListener("popstate", on);
    },
  };
}

/** One top-level history entry of a card (ARCHITECTURE 9.12 "Entries"). Shell-internal: rt never sees it. */
export type NavEntry = {
  /** Marks an entry that this shell made. */
  kartka: typeof NAV_VERSION;
  c: ArtifactId;
  /** Place in the card's run: 0 is the card's first entry in this tab. */
  i: number;
  /** The card's file when it is not index.html. */
  p?: string;
  /** The view's key. Absent: the shell made the entry, and no rt filled it yet. */
  e?: string;
  h: string;
  s?: JsonValue;
  /** A page dialog over the view. */
  d?: true;
  /** rt's photo viewer over the view. */
  z?: string;
  /** Where the person was when the shell last wrote the entry. */
  pos?: NavPos;
  /** The run (9.13 item 4): one visit of the card. An entry without one (from before 9.13) is no entry (item B4). */
  r: string;
  /** The back label of a run that a switch opened: the previous card's title, "" for none. */
  b?: string;
  /** With `b`: the run of the previous card, so a rebuilt or reloaded run still knows which run is below it. */
  f?: string;
};

const ENTRY_KEYS: ReadonlySet<string> = new Set([
  "kartka",
  "c",
  "i",
  "p",
  "e",
  "h",
  "s",
  "d",
  "z",
  "pos",
  "r",
  "b",
  "f",
]);

/** The run key: 8 of [a-z0-9]. */
export const NAV_RUN_RE = /^[a-z0-9]{8}$/;

export function newRun(random: (n: number) => Uint8Array): string {
  return Array.from(random(8), (n) => "abcdefghijklmnopqrstuvwxyz0123456789"[n % 36]).join("");
}

const isRun = (k: unknown): k is string => typeof k === "string" && NAV_RUN_RE.test(k);

/**
 * A NavEntry of this card with every field in form. `history.state` is checked as if it came from a page. `run`
 * absent: any run of `card` passes (a first open and a reload adopt the entry's run).
 */
export function isNavEntry(v: unknown, card: ArtifactId, run?: string): v is NavEntry {
  if (!isPlainObject(v) || v["kartka"] !== NAV_VERSION || v["c"] !== card) return false;
  if (!Object.keys(v).every((k) => ENTRY_KEYS.has(k))) return false;
  const { i, p, e, h, s, d, z, pos, r, b, f } = v;
  if (!isRun(r) || (f !== undefined && !isRun(f))) return false;
  if (b !== undefined && !(typeof b === "string" && b.length <= TITLE_MAX)) return false;
  if (run !== undefined && r !== run) return false;
  if (typeof i !== "number" || !Number.isSafeInteger(i) || i < 0 || i >= NAV_ENTRIES_MAX) return false;
  if (s !== undefined) {
    const n = jsonByteLength(s, NAV_STATE_MAX_BYTES);
    if (n < 0 || n > NAV_STATE_MAX_BYTES) return false;
  }
  return (
    isNavHash(h) &&
    (p === undefined || isNavFile(p)) &&
    (e === undefined || isNavKey(e)) &&
    (d === undefined || d === true) &&
    (z === undefined || isNavZoom(z)) &&
    (pos === undefined || isNavPos(pos))
  );
}

export type GateVerdict = "push" | "merge" | "refuse";

/** The top's user activation now; a missing or throwing userActivation counts as none. */
function active(activation: () => boolean): boolean {
  try {
    return activation();
  } catch {
    return false;
  }
}

/**
 * The push gate (9.12 "The gate", NAV_GATE). Chromium's Back skips an entry that a document added without a user
 * activation, so a push needs a tap; WebKit may not pass a tap in the frame up to the parent, so for a push inside a
 * card a slow rate is the fallback. A switch between cards has no fallback (SwitchGate).
 */
export class PushGate {
  readonly #clock: () => number;
  readonly #activation: () => boolean;
  /** Times of the pushes allowed in the last NAV_GATE.windowMs, oldest first. */
  #times: number[] = [];
  /** Times of the pushes allowed only because they replace an entry above (`reuse`). */
  #reused: number[] = [];
  /** The time of the last allowed push, for the merge. */
  #lastAt = -Infinity;

  constructor(clock: () => number, activation: () => boolean) {
    this.#clock = clock;
    this.#activation = activation;
  }

  /**
   * `i`: the current entry; `atLastPush`: the current entry is the one the last allowed push made; `reuse`: an entry
   * of this card is above the current one, so the push replaces it and the history does not grow (open, close, open).
   * Without an activation such a push needs no gap and does not count in the window, but at most NAV_GATE.windowMax
   * of them in NAV_GATE.windowMs (Safari refuses more than 100 history calls in 30 s).
   */
  decide(i: number, atLastPush: boolean, reuse = false): GateVerdict {
    const now = this.#clock();
    if (atLastPush && now - this.#lastAt < NAV_GATE.mergeMs) return "merge";
    if (i + 1 >= NAV_ENTRIES_MAX) return "refuse";
    const recent = (t: number): boolean => now - t < NAV_GATE.windowMs;
    this.#times = this.#times.filter(recent);
    this.#reused = this.#reused.filter(recent);
    // -Infinity before the first push: a clock that starts near 0 (performance.now) must not refuse it.
    const last = this.#times.at(-1) ?? -Infinity;
    const burst = this.#times.filter((t) => now - t < NAV_GATE.burstMs).length;
    const tap = active(this.#activation);
    const slow = now - last > NAV_GATE.gapMs && this.#times.length < NAV_GATE.windowMax;
    const again = reuse && this.#reused.length < NAV_GATE.windowMax;
    if (!(tap && burst < NAV_GATE.burst) && !slow && !again) return "refuse";
    this.#lastAt = now;
    if (!tap && !slow) this.#reused.push(now);
    else this.#times.push(now);
    return "push";
  }
}

/**
 * The one go gate (9.13 items 8, 9): a switch to another card, by the deck or the chat viewer. It needs the top's
 * activation, with no fallback without a tap (DECISIONS 113), and goes at most once per NAV_GATE.gapMs (a refused one
 * does not count; the gap is at least burstMs, so it bounds the burst too). The tap's activation may reach the top
 * after its nav.go (PR-F1): the frame is in another process, its message comes straight over the port, and the
 * activation goes through the browser. So while the top has none, the switch waits, checking every tickMs, for at
 * most lateMs; a newer switch, or `ready` failing, ends the wait. `ready` is the host's own condition (its card on
 * screen and visible, no switch under way), read at the call and again at each check.
 */
export class SwitchGate {
  readonly #clock: () => number;
  readonly #activation: () => boolean;
  readonly #later: (cb: () => void, ms: number) => unknown;
  /** When the last switch went. */
  #last = -Infinity;
  /** The number of the switch that waits for its activation; a newer one ends the wait. */
  #wait = 0;

  constructor(clock: () => number, activation: () => boolean, later: (cb: () => void, ms: number) => unknown) {
    this.#clock = clock;
    this.#activation = activation;
    this.#later = later;
  }

  /**
   * `go` runs once, now or within lateMs, if the switch passes; else nothing happens. False: refused at once (not
   * ready, or within the gap), so `go` never runs.
   */
  go(ready: () => boolean, go: () => void): boolean {
    const free = (): boolean => ready() && this.#clock() - this.#last > NAV_GATE.gapMs;
    if (!free()) return false;
    const n = ++this.#wait;
    const end = this.#clock() + NAV_GATE.lateMs;
    const check = (): void => {
      if (n !== this.#wait || !free()) return;
      if (active(this.#activation)) {
        this.#last = this.#clock();
        go();
      } else if (this.#clock() < end) this.#later(check, NAV_GATE.tickMs);
    };
    check();
    return true;
  }
}

/** The target index of a step: cur + n clamped to [0, last]; `last` is the highest i this document has seen. */
export function clampStep(cur: number, last: number, n: number): number {
  return Math.min(Math.max(cur + n, 0), Math.max(last, cur));
}

/** What the navigator asks of the card it serves (the Shell). */
export type NavCard = {
  /** Send `nav.state` to the current frame. */
  state(params: NavStateParams): void;
  /** Build a new frame for the current entry (another file). */
  remount(): void;
};

export type NavDeps = {
  card: ArtifactId;
  history: HistoryLike;
  /** Monotonic ms. */
  clock: () => number;
  /** navigator.userActivation.isActive of the top document (the viewer's document in chat); false when missing. */
  activation: () => boolean;
  /** Timers, so tests can drive TOP_WRITE_MS and the wait for a traversal. */
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
  /** The run of a card that a switch or a rebuild opens; a first open with no entry of this card makes one. */
  run?: string;
  /** `b` for every entry of this run (a switch): the label, "" for none. */
  label?: string;
  /** `f` for every entry of this run (a switch): the run of the card that it was switched to from. */
  from?: string;
  /**
   * The row of a switch: the first entry's `h` is "#" + row, and the first port message's `at` gets `hit` once
   * (ARCHITECTURE 9.13 item 6).
   */
  hit?: string;
  /** A switch target: `attach` reads and writes no top history until `enter`. */
  hidden?: true;
  /** The deck drives traversals with `pop`; the navigator adds no `onPop` listener. */
  deck?: true;
};

/** At most one top history write per this many ms for `nav.replace` and `ui.pos` (Safari: 100 calls per 30 s). */
export const TOP_WRITE_MS = 1000;
/** A traversal that brings no popstate in this time is over (a step the browser ignored), ms. */
export const POP_WAIT_MS = 1000;

/** The file as an entry keeps it: index.html is no file. */
function fileOf(p: string | undefined): string | undefined {
  return p === "index.html" ? undefined : p;
}

/** The view part of `from` (file, key, fragment, state) on `to`. */
function setView(to: NavEntry, from: { e?: string; h: string; s?: JsonValue; p?: string }): void {
  if (from.e === undefined) delete to.e;
  else to.e = from.e;
  to.h = isNavHash(from.h) ? from.h : "";
  if (from.s === undefined || from.s === null) delete to.s;
  else to.s = from.s;
  // A push without `p` keeps the file of the entry (a structured clone may keep a `p: undefined` key).
  if (from.p !== undefined) {
    const p = fileOf(from.p);
    if (p === undefined) delete to.p;
    else to.p = p;
  }
}

function copy(e: NavEntry): NavEntry {
  return structuredClone(e);
}

/**
 * The navigator of one card (9.12 "The navigator"). It does one history operation at a time: a nav.* call that comes
 * while a traversal waits for its popstate waits too, at most POP_WAIT_MS. Positions (`ui.pos`) apply at once to the
 * entry on screen.
 *
 * With `deck` (9.13 item 4) it serves one run, and touches the top history only while its card is on screen
 * (`#screen`). Off screen, `ui.pos` and `nav.replace` stay in memory until `pop`, a push becomes a replace in memory,
 * a step is ignored, and nothing is written. Without `deck` it is always on screen, as in 9.12.
 */
export class Navigator {
  readonly #deps: NavDeps;
  readonly #gate: PushGate;
  #card: NavCard | null = null;
  #cur: NavEntry;
  /** The highest entry index the clamp allows. Memory only: a stored one could go stale (9.12 "The run"). */
  #last = 0;
  /** The entry the last allowed push made, while it is current: a push within NAV_GATE.mergeMs changes it. */
  #made: NavEntry | null = null;
  /** Entries left by a traversal, by index, with what was not yet written: Forward gets them back. */
  readonly #left = new Map<number, NavEntry>();
  /** The file of the frame that was built last. */
  #framed: string | undefined;
  /** The current entry has changes that the top history does not have yet. */
  #dirty = false;
  #wrote = -Infinity;
  #writeTimer: unknown = null;
  #queue: Promise<unknown> = Promise.resolve();
  #popWait: (() => void) | null = null;
  /** The index a quiet step back lands on (a rebuild at a page dialog): its popstate sends no nav.state. */
  #quiet = -1;
  readonly #keyPrefix = Math.random().toString(36).slice(2, 8);
  #keys = 0;
  #off: () => void = () => {};
  /** This card touches the top history (9.13 item 4). */
  #screen: boolean;
  /** The run key: `run`, the entry's on a reload, or a new one. */
  #runKey: string;
  /** The row for the first frame's `at.hit`, until the first port message took it. */
  #hit: string | undefined;
  /** canBack may have changed (the viewer's back control). */
  onChange: () => void = () => {};
  /** The card on screen made a new entry: the browser dropped the entries above it (the deck's kept card, 9.13). */
  onPush: () => void = () => {};

  constructor(deps: NavDeps) {
    this.#deps = deps;
    this.#gate = new PushGate(deps.clock, deps.activation);
    this.#screen = deps.hidden !== true;
    this.#runKey = deps.run ?? newRun((n) => crypto.getRandomValues(new Uint8Array(n)));
    this.#hit = deps.hit;
    this.#cur = this.#first("");
  }

  /** The run's first entry, with fragment `h`. */
  #first(h: string): NavEntry {
    const e: NavEntry = { kartka: NAV_VERSION, c: this.#deps.card, i: 0, h, r: this.#runKey };
    if (this.#deps.label !== undefined) e.b = this.#deps.label;
    if (this.#deps.from !== undefined) e.f = this.#deps.from;
    return e;
  }

  /** The run key. */
  get run(): string {
    return this.#runKey;
  }

  /** `b` of the current entry, or null: the pill's label. */
  get label(): string | null {
    return this.#cur.b ?? null;
  }

  /** `f` of the current entry: the run below this one, when a switch opened it. */
  get from(): string | undefined {
    return this.#cur.f;
  }

  /** Whether `state` is an entry of this run. */
  owns(state: unknown): state is NavEntry {
    return isNavEntry(state, this.#deps.card, this.#runKey);
  }

  get canBack(): boolean {
    return this.#cur.i > 0;
  }

  /** The current entry (tests). */
  get entry(): NavEntry {
    return copy(this.#cur);
  }

  /**
   * Reads `history.state`. Not this card's entry: a first open, so the current top entry becomes the card's first
   * one, at the place that the address names (`history.hash`: a valid fragment, an old `#h`, else the place in the
   * path; decision 128), and its first write moves the place into the path. This card's entry: a reload of the top
   * page, so the frame is rebuilt from it. A page dialog cannot come back in a new document, and a step back would
   * load the page again, so the entry only loses `d`.
   */
  attach(card: NavCard): void {
    this.#card = card;
    const h = this.#deps.history;
    // A switch target reads nothing: the top entry is the previous card's.
    const state = this.#screen ? h.state : null;
    if (!this.#screen) {
      this.#cur = this.#first(this.#hit === undefined ? "" : `#${this.#hit}`);
    } else if (isNavEntry(state, this.#deps.card, this.#deps.run)) {
      this.#runKey = state.r;
      this.#cur = copy(state);
      if (this.#cur.d === true && this.#cur.z === undefined) {
        delete this.#cur.d;
        this.#dirty = true;
      }
    } else {
      let hash = "";
      try {
        hash = h.hash;
      } catch {
        // No address: no fragment.
      }
      this.#cur = this.#first(placeHash(hash));
      this.#dirty = true;
    }
    this.#last = this.#cur.i;
    this.#write();
    if (!this.#deps.deck) this.#off = h.onPop((s) => this.#onPop(s));
    this.onChange();
  }

  /**
   * The entry a frame starts at (the port message's `at`), field by field from the checked entry. The row of a
   * switch goes in the first one only, while the entry has no view key and no position (9.13 item 6).
   */
  start(): NavStart {
    const at = this.#at();
    this.#hit = undefined;
    return at;
  }

  #at(): NavStart {
    const c = this.#cur;
    const at: NavStart = { i: c.i, h: isNavHash(c.h) ? c.h : "" };
    if (c.e !== undefined) at.e = c.e;
    if (c.s !== undefined) at.s = c.s;
    if (c.z !== undefined) at.z = c.z;
    if (c.pos !== undefined) at.pos = c.pos;
    if (this.#hit !== undefined && c.e === undefined && c.pos === undefined) at.hit = this.#hit;
    return at;
  }

  /**
   * For the next frame: its file (null: index.html), its fragment and its `at`. At a page-dialog entry the shell
   * first steps back, quietly, to the view under it: the dialog cannot come back in a new frame, and its entry would
   * be a dead Back (9.12 "A frame rebuild").
   */
  frame(): { p: string | null; h: string; at: NavStart } {
    if (this.#cur.d === true && this.#cur.z === undefined && this.#cur.i > 0 && !this.#screen) {
      // Off screen no step: the entry only loses `d` in memory (9.13 item 4).
      delete this.#cur.d;
      this.#dirty = true;
    } else if (this.#cur.d === true && this.#cur.z === undefined && this.#cur.i > 0) {
      this.#write();
      const under = copy(this.#cur);
      delete under.d;
      under.i--;
      this.#cur = under;
      this.#made = null;
      this.#quiet = under.i;
      try {
        this.#deps.history.go(-1);
      } catch {
        this.#quiet = -1;
      }
      this.onChange();
    }
    this.#framed = this.#cur.p;
    return { p: this.#cur.p ?? null, h: isNavHash(this.#cur.h) ? this.#cur.h : "", at: this.#at() };
  }

  /** The frame's nav.* and ui.pos calls, already checked by CHECKS. Never rejects for params that passed CHECKS. */
  call<M extends keyof NavMethods>(method: M, params: NavMethods[M]["params"]): Promise<NavMethods[M]["result"]> {
    type R = Promise<NavMethods[M]["result"]>;
    switch (method) {
      case "ui.pos":
        // At once, to the entry on screen: a traversal that waits for its popstate has not changed the page yet.
        this.#cur.pos = { ...(params as NavPos) };
        this.#mark();
        return Promise.resolve(null) as R;
      case "nav.push":
        return this.#seq(() => this.#push(params as NavPushParams)) as R;
      case "nav.replace":
        return this.#seq(() => this.#replace(params as NavReplaceParams)) as R;
      case "nav.step":
        return this.#seq(() => this.#step((params as { n: number }).n)) as R;
      default:
        // nav.ready: the Shell shows the frame; nothing changes here.
        return Promise.resolve(null) as R;
    }
  }

  /** Steps back once if cur.i > 0: Esc in the shell page, the viewer's back control. */
  back(): void {
    void this.#seq(() => (this.#cur.i > 0 ? this.#step(-1) : null));
  }

  /** Writes the current entry with its last position now (pagehide, hidden). */
  save(): void {
    this.#write();
  }

  detach(): void {
    this.#off();
    this.#off = () => {};
    this.#write();
    if (this.#writeTimer !== null) this.#deps.clearTimeout(this.#writeTimer);
    this.#writeTimer = null;
    this.#popWait?.();
    this.#card = null;
  }

  /**
   * The deck's switch push: push the current entry with `path` and become the card on screen. False when the top
   * pushState threw (then nothing changed).
   */
  enter(path: string): boolean {
    try {
      this.#deps.history.pushState(this.#cur, this.#cur.h, path);
    } catch {
      return false;
    }
    this.#screen = true;
    this.#dirty = false;
    this.#wrote = this.#deps.clock();
    this.onChange();
    return true;
  }

  /** Before a switch push: write the current entry now, set last = cur.i, stop touching the top history. */
  park(): void {
    this.#write();
    this.#last = this.#cur.i;
    for (const k of [...this.#left.keys()]) if (k > this.#cur.i) this.#left.delete(k);
    this.leave();
  }

  /** A traversal left this run: stop touching the top history; write nothing. */
  leave(): void {
    this.#screen = false;
    if (this.#writeTimer !== null) this.#deps.clearTimeout(this.#writeTimer);
    this.#writeTimer = null;
    this.#made = null;
    this.#quiet = -1;
    const wait = this.#popWait;
    this.#popWait = null;
    wait?.();
  }

  /**
   * A top entry with no state at this card's address (decision 128, the second-link fix): the browser made it for a
   * fragment that the person pasted in the same tab. It becomes the next entry of the run, at the place that the
   * address names (`history.hash`), with the place in the path; the frame gets it as a traversal, so the page gets
   * `hashchange`. The entry left keeps what was not written yet, for Back. Only the card on screen adopts.
   */
  adopt(): void {
    if (!this.#screen) return;
    const cur = this.#cur;
    if (this.#dirty) this.#left.set(cur.i, cur);
    let hash = "";
    try {
      hash = this.#deps.history.hash;
    } catch {
      // No address: the card's start.
    }
    const next = copy(cur);
    next.i = Math.min(cur.i + 1, NAV_ENTRIES_MAX - 1);
    next.e = this.#key();
    next.h = placeHash(hash);
    delete next.s;
    delete next.d;
    delete next.z;
    delete next.pos;
    this.#cur = next;
    this.#made = null;
    this.#last = next.i;
    for (const k of [...this.#left.keys()]) if (k >= next.i) this.#left.delete(k);
    this.#dirty = true;
    this.#write();
    this.#card?.state(this.#stateOf(next, false));
    this.onChange();
    this.onPush();
  }

  /** A traversal came to this run (`owns(state)`): become the card on screen and apply it as a popstate. */
  pop(state: unknown): void {
    this.#screen = true;
    this.#onPop(state);
  }

  // -------------------------------------------------------------------------------------------------------

  #seq<T>(op: () => T | Promise<T>): Promise<T> {
    const p = this.#queue.then(op);
    this.#queue = p.catch(() => {});
    return p;
  }

  #key(): string {
    return `k.${this.#keyPrefix}.${++this.#keys}`;
  }

  #push(p: NavPushParams): NavPushResult {
    const cur = this.#cur;
    // Off screen a push is no entry: a view replaces the current one in memory.
    if (!this.#screen) return this.#refuse(p);
    const verdict = this.#gate.decide(cur.i, this.#made === cur, cur.i < this.#last);
    if (verdict === "merge") {
      // The same tap made two entries: Chromium's Back would skip the first, so the second changes it.
      this.#overlay(cur, p);
      this.#dirty = true;
      this.#write();
      if (p.kind === "view" && p.p !== undefined) this.#card?.remount();
      return { pushed: true, i: cur.i };
    }
    if (verdict === "push") {
      // The position of the entry the person leaves goes into it first.
      this.#write();
      const next = copy(cur);
      next.i = cur.i + 1;
      if (p.kind === "view") {
        delete next.d;
        delete next.z;
        delete next.pos;
      }
      this.#overlay(next, p);
      try {
        this.#deps.history.pushState(next, next.h);
      } catch {
        // The browser refused (its rate limit): no new entry. A view then replaces the current one, as when refused.
        return this.#refuse(p);
      }
      this.#cur = next;
      this.#made = next;
      this.#last = next.i;
      for (const k of [...this.#left.keys()]) if (k >= next.i) this.#left.delete(k);
      if (p.kind === "view" && p.p !== undefined) this.#card?.remount();
      this.onChange();
      this.onPush();
      return { pushed: true, i: next.i };
    }
    return this.#refuse(p);
  }

  /** A view push becomes a replace of the current entry's view; an overlay push changes nothing. */
  #refuse(p: NavPushParams): NavPushResult {
    if (p.kind === "view") {
      this.#overlay(this.#cur, p);
      this.#mark();
      // rt already prevented the click: a link to another file must still open it.
      if (p.p !== undefined) this.#card?.remount();
    }
    return { pushed: false, i: this.#cur.i };
  }

  /** What a push puts on an entry: the view, or a dialog or zoom over it. */
  #overlay(to: NavEntry, p: NavPushParams): void {
    if (p.kind === "view") setView(to, p);
    else if (p.kind === "dialog") to.d = true;
    else to.z = p.z;
  }

  #replace(p: NavReplaceParams): null {
    if (p.kind === "view") setView(this.#cur, p);
    else this.#cur.z = p.z;
    this.#mark();
    return null;
  }

  /**
   * `nav.step {n}`: a traversal inside the card's own entries. At the card's first entry with a view open, a step
   * back shows the card's base view instead, so a close button works on a page opened at "#photo-3".
   */
  #step(n: number): Promise<null> | null {
    const cur = this.#cur;
    if (!this.#screen) return null;
    const target = clampStep(cur.i, this.#last, n);
    if (target !== cur.i) {
      this.#write();
      return new Promise((resolve) => {
        const done = (): void => {
          this.#deps.clearTimeout(timer);
          if (this.#popWait === done) this.#popWait = null;
          resolve(null);
        };
        const timer = this.#deps.setTimeout(done, POP_WAIT_MS);
        this.#popWait = done;
        try {
          this.#deps.history.go(target - cur.i);
        } catch {
          done();
        }
      });
    }
    if (n < 0 && cur.i === 0 && (cur.h !== "" || cur.s !== undefined || cur.d === true || cur.z !== undefined)) {
      // The file, the position, the run and the label stay.
      const base = copy(cur);
      base.e = this.#key();
      base.h = "";
      delete base.s;
      delete base.d;
      delete base.z;
      this.#cur = base;
      this.#made = null;
      this.#dirty = true;
      this.#write();
      this.#card?.state(this.#stateOf(base, false));
    }
    return null;
  }

  /**
   * popstate (link) or a memory step (chat). The entry that arrived is current, whatever step was asked for: the
   * browser's own Back can land meanwhile, and Chromium may skip entries.
   */
  #onPop(state: unknown): void {
    const wait = this.#popWait;
    this.#popWait = null;
    if (this.owns(state)) {
      // The entry left keeps what was not written yet, for Forward.
      this.#left.set(this.#cur.i, this.#cur);
      const kept = this.#left.get(state.i);
      this.#left.delete(state.i);
      const next = kept ?? copy(state);
      this.#cur = next;
      this.#made = null;
      this.#dirty = false;
      this.#last = Math.max(this.#last, next.i);
      if (next.e === undefined) next.e = this.#key();
      // What memory had beyond the stored entry goes to the top too.
      if (kept !== undefined || state.e === undefined) this.#mark();
      // A quiet step is good for one pop only: the browser may land elsewhere.
      const quiet = this.#quiet === next.i;
      this.#quiet = -1;
      if (quiet) {
        // The new frame got this entry as its `at`.
      } else if (next.p !== this.#framed) this.#card?.remount();
      else this.#card?.state(this.#stateOf(next, true));
      this.onChange();
    }
    wait?.();
  }

  #stateOf(e: NavEntry, withPos: boolean): NavStateParams {
    const st: NavStateParams = { i: e.i, e: e.e ?? this.#key(), h: isNavHash(e.h) ? e.h : "" };
    if (e.s !== undefined) st.s = e.s;
    if (e.d === true) st.d = true;
    if (e.z !== undefined) st.z = e.z;
    if (withPos && e.pos !== undefined) st.pos = e.pos;
    return st;
  }

  /** The current entry changed: the top gets it at most once per TOP_WRITE_MS. */
  #mark(): void {
    this.#dirty = true;
    if (this.#writeTimer !== null || !this.#screen) return;
    const wait = this.#wrote + TOP_WRITE_MS - this.#deps.clock();
    if (wait <= 0) return this.#write();
    this.#writeTimer = this.#deps.setTimeout(() => {
      this.#writeTimer = null;
      this.#write();
    }, wait);
  }

  /** Writes the current entry now if it changed. A refusal keeps it changed: the next write tries again. */
  #write(): void {
    if (this.#writeTimer !== null) {
      this.#deps.clearTimeout(this.#writeTimer);
      this.#writeTimer = null;
    }
    if (!this.#dirty || !this.#screen) return;
    this.#wrote = this.#deps.clock();
    try {
      this.#deps.history.replaceState(this.#cur, this.#cur.h);
      this.#dirty = false;
    } catch {
      // Safari's limit or a SecurityError: the entry lives on in memory.
    }
  }
}
