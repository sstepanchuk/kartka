// Navigation inside a card, the page's half (ARCHITECTURE 9.12). Only the top document makes history entries: rt
// maps the page's standard calls onto the shell's history. history.pushState, replaceState, back, forward and go,
// clicks on "#x" links and on links to other .html files of the card, and dialog.showModal() become nav.* calls.
// The frame changes its own address only with the native replaceState or a fragment location.replace, which add
// no entry. The shell answers with nav.state, and rt gives the page the standard popstate and hashchange.
//
// rt installs the wrappers before any page script runs. Until a port with `nav` arrives (`enable`), each wrapper
// calls the native function and does nothing else, and each listener returns at once: an old shell, an old viewer
// or no shell keeps every native behaviour (version skew). The one exception is a click on a `kartka:` link: its
// native action is never useful (9.13 item 1), so rt always cancels it.
//
// `location.hash = …` and the like still add a native frame entry: nobody can wrap Location. When rt sees such an
// entry made (the history grew, and the entry has no state), it marks it: the entry's state becomes
// {"kartka.nav": prefix, s}, and the page reads `s` through the wrapped `state` getters. On a marked entry the page's
// back() is the native one: it pops that entry and stays in the card. Each such change also goes to the shell as
// nav.replace, so at the card's first entry a back() on an entry that rt could not mark shows the base view.
//
// Between cards (9.13): with `go` in the port message, a person's click on <a href="kartka:ID"> (or kartka:ID#ROW)
// sends one nav.go with the id, the row and the page's title, never a URL. The shell decides the rest. A frame that a
// switch opened gets `hit` once in its start entry: rt scrolls to that row and marks it (hit.ts).

import {
  NAV_FILE_MAX,
  NAV_FILE_RE,
  NAV_HASH_RE,
  NAV_LINK_RE,
  NAV_POS_IDLE_MS,
  NAV_RESTORE_MAX_MS,
  NAV_STATE_MAX_BYTES,
  NAV_STEP_MAX,
  NAV_TITLE_MAX,
  NAV_ZOOM_RE,
  type NavPortInfo,
  type NavPos,
  type NavPushParams,
  type NavStart,
  type NavStateParams,
  type NavView,
} from "@kartka/proto/bridge";
import type { JsonValue } from "@kartka/proto/data";
import { isPlainObject, jsonByteLength } from "@kartka/proto/guards";
import type { ArtifactId } from "@kartka/proto/ids";
import { frameBase } from "./base.ts";
import type { Bridge } from "./bridge.ts";
import { showHit } from "./hit.ts";
import { currentPos, restorePos } from "./restore.ts";
import type { ZoomControl } from "./zoom.ts";

export type NavLink = { kind: "hash"; h: string } | { kind: "file"; p: string; h: string };

export type NavControl = {
  /** From Bridge.onPort when the port message has `nav`. `chat`: the frame is about:srcdoc (the viewer sent a base). */
  enable(bridge: Bridge, nav: NavPortInfo, chat: boolean): void;
  /** nav.state from the shell. */
  apply(state: NavStateParams): void;
  /** The chat viewer locked (true) or freed (false) the page's scroll: no position goes out or comes back. */
  lock(locked: boolean): void;
  /** The zoom's hooks (rt/zoom.ts). */
  zoomOpened(z: string): void;
  zoomMoved(z: string): void;
  zoomClosed(): void;
  stop(): void;
};

/** The URL without its fragment. */
const bare = (u: string): string => u.split("#")[0]!;
const LINKS = "a[href],area[href]";

/** The page's title for nav.go: white space collapsed, trimmed, cut to NAV_TITLE_MAX; undefined when empty. */
export function navTitle(doc: Document): string | undefined {
  return doc.title.replace(/\s+/g, " ").trim().slice(0, NAV_TITLE_MAX) || undefined;
}

/** The page's view as the shell keeps it: the fragment if it fits NAV_HASH_RE, the state if it is small JSON. */
function pageView(e: string): NavView {
  const v: NavView = { e, h: NAV_HASH_RE.test(location.hash) ? location.hash : "" };
  const s: unknown = history.state;
  const n = jsonByteLength(s, NAV_STATE_MAX_BYTES);
  if (s !== null && n >= 0 && n <= NAV_STATE_MAX_BYTES) v.s = s as JsonValue;
  return v;
}

/**
 * Installs the wrappers and listeners. `zoom` is rt's photo viewer: its dialog is not a page dialog, and nav.state
 * opens and closes it.
 */
export function installNav(zoom: ZoomControl): NavControl {
  const H = History.prototype;
  const D = typeof HTMLDialogElement === "function" ? HTMLDialogElement.prototype : null;
  const native = { pushState: H.pushState, replaceState: H.replaceState, back: H.back, forward: H.forward, go: H.go };
  const showModal = D?.showModal;
  const replace = (state: unknown, url: string): void => native.replaceState.call(history, state, "", url);
  // Before any page script: the frame's own address (by link) or about:srcdoc (chat), and the base from <base>.
  const docUrl = bare(location.href);
  const baseUri = document.baseURI;

  let bridge: Bridge | null = null;
  let chat = false;
  /** The card's root, "…/<id>/<ct>/<rev>/", and the frame's file under it. */
  let root: string | null = null;
  let file = "index.html";
  /** This card's id (from the root), and whether the shell takes nav.go (9.13). */
  let self = "";
  let canGo = false;
  /** The key of the view the page has now, and the current entry's place in the card's run. */
  let cur = "";
  let i = 0;
  /** History calls and dialog changes so far, for the Esc rule. */
  let calls = 0;
  let locked = false;
  let restoring = false;
  let stopRestore = (): void => {};
  let zoomAt = -1; // the entry of the open zoom; -1: it has none
  let zoomWait: ReturnType<typeof setTimeout> | undefined;
  let posTimer: ReturnType<typeof setTimeout> | undefined;
  let lastPos = "";
  /** The last nav.push; the Esc rule waits for its answer, which may raise `i`. */
  let pending: Promise<unknown> = Promise.resolve();
  /** nav.push calls with no answer yet, by kind. */
  const waits = { view: 0, dialog: 0, zoom: 0 };
  /** 1 while rt's own "#k-" navigation runs; 2 when `onPop` held the browser's popstate of it back. */
  let hold = 0;
  /** The start entry is applied (`begin`); until then the latest nav.state waits in `early`. */
  let begun = false;
  let early: NavStateParams | null = null;
  const views = new Map<string, { url: string; state: unknown }>();
  const dialogs = new Map<HTMLDialogElement, number>(); // page dialogs with their entry
  const shut = new Map<HTMLDialogElement, number>(); // page dialogs that a traversal closed, with their entry
  const modals = new WeakSet<Element>(); // dialogs open after showModal, for engines without :modal
  const prefix = Math.random().toString(36).slice(2, 10);
  let n = 0;
  /** The last position with an anchor: an overlay that hides the page keeps it (restore.ts currentPos). */
  let anchored: NavPos | null = null;

  // Native frame entries (the header). `len`: history.length as rt last saw it. `mine`: rt changes the frame's
  // address now. `backing`: a native back() that rt passed on has not brought its popstate yet.
  let len = 0;
  let mine = false;
  let backing = false;
  let backTimer: ReturnType<typeof setTimeout> | undefined;
  const MARK = "kartka.nav";
  const marked = (v: unknown): v is { s: unknown } => isPlainObject(v) && v[MARK] === prefix;
  const stateGet = Object.getOwnPropertyDescriptor(H, "state")?.get;
  const P = typeof PopStateEvent === "function" ? PopStateEvent.prototype : null;
  const popGet = P && Object.getOwnPropertyDescriptor(P, "state")?.get;
  const raw = (): unknown => (stateGet ? stateGet.call(history) : null);
  const unmark = (get: () => unknown) =>
    function (this: unknown): unknown {
      const v = get.call(this);
      return marked(v) ? v.s : v;
    };
  /** Sets both `state` getters: `f` of each native one (`stop` puts the native ones back). */
  const getters = (f: (get: () => unknown) => () => unknown): void => {
    if (stateGet) Object.defineProperty(H, "state", { get: f(stateGet), configurable: true, enumerable: true });
    if (P && popGet) Object.defineProperty(P, "state", { get: f(popGet), configurable: true, enumerable: true });
  };
  getters(unmark);

  const send: Bridge["send"] = (method, params) => bridge?.send(method, params);
  const step = (k: number): void => send("nav.step", { n: k });
  const replaceView = (e: string): void => send("nav.replace", { kind: "view", ...pageView(e) });
  /** Runs `f`, which changes the frame's address as rt's own change (`mine`). */
  const asOwn = (f: () => void): void => {
    mine = true;
    try {
      f();
    } finally {
      mine = false;
      len = history.length;
    }
  };
  /** A fragment navigation of rt's own: no mark, and its events are not the page's. */
  const frag = (url: string): void => asOwn(() => location.replace(url));
  const nextKey = (): string => `${prefix}.${++n}`;
  /** nav.push calls with no answer yet, of any kind. */
  const busy = (): number => waits.view + waits.dialog + waits.zoom;
  const newView = (): string => {
    cur = nextKey();
    remember();
    return cur;
  };
  /** Keeps the page's exact view in memory, so Back gives it back whole (also a query or a state outside JSON). */
  const remember = (): void => {
    views.set(cur, { url: location.href, state: history.state });
    if (views.size > 100) views.delete(views.keys().next().value!);
  };
  /**
   * A new entry. The position goes first, so the shell writes it into the entry the person leaves; it goes again once
   * the entry is made, so the new entry has one too (a view of this frame opens where the person is). `reported`:
   * the caller sent the position already, before it moved the page (a "#x" link scrolls).
   */
  const push = (p: NavPushParams, reported = false): Promise<{ pushed: boolean; i: number } | null> => {
    if (bridge === null) return Promise.resolve(null);
    if (!reported) report();
    waits[p.kind]++;
    return (pending = bridge.call("nav.push", p).then(
      (r) => {
        waits[p.kind]--;
        i = r.i;
        len = history.length;
        if (r.pushed) for (const [d, k] of shut) if (k >= r.i) shut.delete(d); // their entries are gone
        if (!("p" in p)) {
          if (r.pushed) lastPos = "";
          report();
        }
        return r;
      },
      () => (waits[p.kind]--, report(), null),
    ));
  };

  const fileOf = (u: URL): string | null => {
    const path = u.origin + u.pathname;
    return root !== null && path.startsWith(root) ? path.slice(root.length) || "index.html" : null;
  };
  /** This document: the frame's address without the fragment, or the root plus the frame's file. */
  const same = (u: URL): boolean => bare(u.href) === bare(location.href) || (u.search === "" && fileOf(u) === file);
  /** Whether a URL stays in the card: this document plus a fragment, or another .html file of the card. */
  const classify = (u: URL): NavLink | null => {
    const h = NAV_HASH_RE.test(u.hash) ? u.hash : "";
    if (u.href.includes("#") && same(u)) return { kind: "hash", h };
    const p = u.search === "" ? fileOf(u) : null;
    return p !== null && p.length <= NAV_FILE_MAX && NAV_FILE_RE.test(p) ? { kind: "file", p, h } : null;
  };
  /** In chat a page URL resolves against <base> (u.kartka): this document maps to about:srcdoc plus the fragment. */
  const own = (args: unknown[]): unknown[] => {
    if (chat && args.length > 2 && args[2] != null) {
      try {
        const u = new URL(String(args[2]), document.baseURI);
        if (same(u)) args[2] = docUrl + u.href.slice(bare(u.href).length);
      } catch {
        // the native call throws as it would
      }
    }
    return args;
  };

  // --- the wrappers ---------------------------------------------------------------------------------------

  type Args = Parameters<History["pushState"]>;
  /**
   * Wraps one History method: the native one until `enable`, then `take`, which returns false to leave the call to
   * the native one after all (go(0), a back() on a marked entry). Each call after `enable` counts for the Esc rule.
   */
  const wrap = (name: keyof typeof native, take: (a: unknown[]) => boolean | void): void => {
    H[name] = function (this: History, ...a: unknown[]): void {
      if (bridge !== null) {
        calls++;
        if (take(a) !== false) return;
      }
      (native[name] as (...a: unknown[]) => void).apply(this, a);
    };
  };
  wrap("pushState", (a) => {
    // The native replaceState: location and history.state change at once, and a bad state or URL throws natively.
    native.replaceState.apply(history, own(a) as Args);
    void push({ kind: "view", ...pageView(newView()) });
  });
  wrap("replaceState", (a) => {
    // A marked entry stays marked: the page's state goes inside the mark.
    if (marked(raw())) a[0] = { [MARK]: prefix, s: a[0] };
    native.replaceState.apply(history, own(a) as Args);
    remember();
    replaceView(cur);
  });
  /**
   * One step back. On a marked entry the native back() pops it: it is a frame entry that the page made on top of
   * the card, so the card stays. One at a time: a second back() before the popstate goes to the shell, which clamps.
   */
  const back1 = (): false | void => {
    if (!backing && marked(raw())) {
      backing = true;
      clearTimeout(backTimer);
      backTimer = setTimeout(() => (backing = false), 1000);
      return false;
    }
    step(-1);
  };
  wrap("back", back1);
  wrap("forward", () => step(1));
  wrap("go", (a) => {
    const k = Math.trunc(Number(a[0]));
    // go(0) and go() reload the frame: they stay native.
    if (!k || !Number.isFinite(k)) return false;
    if (k === -1) return back1();
    step(Math.max(-NAV_STEP_MAX, Math.min(NAV_STEP_MAX, k)));
  });
  if (D && showModal) {
    D.showModal = function (this: HTMLDialogElement): void {
      // Natively a no-op on a dialog that is already modal: no second entry.
      const was = this.open && isModal(this);
      // The position before the overlay covers the page, so the entry under it keeps its anchor.
      if (!was) report();
      showModal.call(this); // its errors reach the page
      modals.add(this);
      if (bridge === null || was || zoom.owns(this)) return;
      calls++;
      shut.delete(this);
      const d = this;
      void push({ kind: "dialog" }).then((r) => {
        if (!r?.pushed) return;
        if (d.open) dialogs.set(d, r.i);
        else step(-1); // closed before the answer came: its entry goes too
      });
    };
  }

  // --- applying an entry ----------------------------------------------------------------------------------

  /**
   * Moves the frame to `url` and `state` with no entry, and tells the page as a native traversal would. `live`: a
   * traversal in a live frame (fires popstate even when nothing changed); else the start of a new frame.
   */
  const change = (url: string, state: unknown, live: boolean, pos: NavPos | undefined): void =>
    asOwn(() => move(url, state, live, pos));
  const move = (url: string, state: unknown, live: boolean, pos: NavPos | undefined): void => {
    const old = location.href;
    if (state === null && url !== old && bare(url) === bare(old)) {
      // The fragment path: the browser scrolls, sets :target, and fires popstate and hashchange itself (M12). "#k-"
      // first, so no element stays :target when the fragment goes. A fragment navigation changes the address at
      // once; an engine that refuses it leaves the address as it was, and the state path below does the work. With
      // "#k-" the browser's own popstate comes during the call and would show the page `location.hash` "#k-": rt
      // holds that event back (`onPop`) and fires one when the fragment is gone. An engine that fires it later fires
      // it then.
      const k = !url.includes("#");
      hold = k ? 1 : 0;
      try {
        location.replace(k ? `${url}#k-` : url);
      } catch {
        // the state path below
      }
      const held = hold === 2;
      hold = 0;
      if (location.href !== old) {
        if (k) replace(null, url);
        if (held) dispatchEvent(new PopStateEvent("popstate", { state: null }));
        return;
      }
    }
    if (!live && state === null && url === old) return;
    replace(state, url);
    dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
    if (location.hash !== new URL(old).hash) dispatchEvent(new HashChangeEvent("hashchange", { oldURL: old, newURL: location.href }));
    if (pos === undefined && location.hash !== "") {
      try {
        document.getElementById(decodeURIComponent(location.hash.slice(1)))?.scrollIntoView();
      } catch {
        // a malformed escape: no scroll
      }
    }
  };

  /**
   * Shows the zoom of `z` at entry `k`; a new frame may get the image later, so it tries until NAV_RESTORE_MAX_MS.
   * `then` runs once, when the zoom is open or rt gives up (also when a later apply stops the wait).
   */
  let zoomThen: (() => void) | undefined;
  const stopZoom = (): void => {
    clearTimeout(zoomWait);
    const f = zoomThen;
    zoomThen = undefined;
    f?.();
  };
  const openZoom = (z: string, k: number, then?: () => void): void => {
    stopZoom();
    zoomThen = then;
    let tries = NAV_RESTORE_MAX_MS / 100;
    const show = (): void => {
      if (zoom.show(z)) zoomAt = k;
      else if (tries-- > 0) return void (zoomWait = setTimeout(show, 100));
      stopZoom();
    };
    if (NAV_ZOOM_RE.test(z)) show();
    else stopZoom();
  };

  /** Restores `pos` (if any, and if the scroll is free), then runs `then`. */
  const settle = (pos: NavPos | undefined, then?: () => void): void => {
    stopRestore();
    restoring = true;
    let live = true;
    const end = (): void => {
      if (!live) return;
      live = false;
      restoring = false;
      then?.();
    };
    stopRestore = pos === undefined || locked ? (end(), () => {}) : restorePos(pos, end);
  };

  /**
   * A new frame: restores `pos` and opens the zoom of `z` (if any), then sends nav.ready. The shell shows the frame
   * at nav.ready, so the person sees it with the photo already open.
   */
  const ready = (pos: NavPos | undefined, z: string | undefined, k: number, hit?: string): void => {
    let left = 2;
    const one = (): void => void (--left === 0 && send("nav.ready", undefined));
    if (z === undefined) one();
    else openZoom(z, k, one);
    if (hit === undefined) return settle(pos, one);
    // A switch's row (9.13 item 6): no position comes with it. A later nav.state stops the wait.
    stopRestore();
    stopRestore = showHit(document, hit, one);
  };

  /** The first apply in a new frame, once the page's scripts have run. `c0`: the call count at `enable`. */
  const begin = (at: NavStart, c0: number): void => {
    if (bridge === null) return; // stopped meanwhile
    begun = true;
    // A page that already moved on keeps its own view. A traversal that came meanwhile wins over `at`.
    if (at.e !== undefined && calls === c0 && (early === null || early.e === at.e)) {
      change(docUrl + at.h, at.s ?? null, false, at.pos);
      remember();
    }
    len = history.length;
    if (early !== null) return apply(early, true);
    ready(at.pos, at.z, at.i, at.hit);
  };

  /** nav.state. `start`: the first apply in a new frame (from `begin`): it restores `pos` and sends nav.ready. */
  const apply = (st: NavStateParams, start = false): void => {
    if (bridge === null || typeof st.e !== "string" || !Number.isSafeInteger(st.i)) return;
    i = st.i;
    lastPos = "";
    if (!begun) {
      early = st;
      return;
    }
    early = null;
    // The shell answers in order, so a state that comes while a push has no answer is from before that push (a
    // traversal the shell had started, a Back meanwhile). What that push carries stays: the page's new view (a view
    // push), or the open zoom (a zoom push; a page dialog is not in `dialogs` before its answer). The answer brings
    // `i`.
    const kept = waits.view > 0 || st.e === cur;
    if (!kept) {
      const v = views.get(st.e);
      const h = NAV_HASH_RE.test(st.h) ? st.h : "";
      cur = st.e;
      change(v?.url ?? docUrl + h, v === undefined ? (st.s ?? null) : v.state, true, st.pos);
      remember();
    }
    len = history.length;
    // Page dialogs above this entry close; rt forgets them first, so their close events step nowhere. A dialog that
    // a traversal closed opens again when Forward comes back to its entry.
    for (const [d, k] of dialogs) {
      if (k > i || (k === i && st.d !== true) || !d.open) {
        dialogs.delete(d);
        if (d.open) shut.set(d, k);
        d.close();
      }
    }
    if (st.d === true && waits.dialog === 0 && ![...dialogs.values()].includes(i)) {
      for (const [d, k] of shut) {
        if (k !== i || !d.isConnected || d.open) continue;
        try {
          showModal?.call(d);
          modals.add(d);
          dialogs.set(d, k);
          shut.delete(d);
          break;
        } catch {
          // it cannot open now (the page showed it without a modal)
        }
      }
      // The page removed its dialog: the entry would be a dead Back, so rt steps past it.
      if (![...dialogs.values()].includes(i) && st.z === undefined && waits.view === 0 && i > 0) step(-1);
    }
    let z: string | undefined;
    stopZoom();
    if (waits.zoom > 0) {
      // the zoom's push decides
    } else if (st.z !== undefined) {
      if (zoom.open !== st.z) z = st.z;
    } else if (zoom.open !== null) {
      zoomAt = -1;
      zoom.close();
    }
    // In a live frame an overlay that closed keeps the scroll; a page with manual restoration restores its own.
    if (start) return ready(st.pos, z, i);
    if (z !== undefined) openZoom(z, i);
    if (!kept && history.scrollRestoration !== "manual") settle(st.pos);
  };

  // --- listeners ------------------------------------------------------------------------------------------

  /**
   * A `kartka:` click, caught in the capture phase (9.13 item 1). Its native action is never useful, so rt cancels it
   * at once: a page handler may stop the event's propagation, and then onClick never sees it. From then on the
   * event's `preventDefault` and `defaultPrevented` show only the page's own cancel. The link may be in an open shadow
   * root (at window the event's target is then the host).
   */
  /** The kartka: clicks that onCatch took, with their link, until onClick ran. */
  const held = new WeakMap<Event, Element>();
  const onCatch = (e: MouseEvent): void => {
    const a = e.composedPath().find((t): t is Element => t instanceof Element && t.matches(LINKS));
    if (!a || e.button > 1 || !NAV_LINK_RE.test(a.getAttribute("href")!.trim())) return;
    e.preventDefault();
    let own = false;
    Object.defineProperties(e, { preventDefault: { value: () => void (own = true) }, defaultPrevented: { get: () => own } });
    held.set(e, a);
    // The page stopped the propagation: onClick did not run, so it runs after the dispatch.
    setTimeout(() => held.has(e) && onClick(e));
  };
  /** `click`, and `auxclick` for the middle button. */
  const onClick = (e: MouseEvent): void => {
    const a = held.get(e) ?? (e.target instanceof Element ? e.target.closest(LINKS) : null);
    held.delete(e);
    if (a === null || e.defaultPrevented || e.button > 1) return;
    const href = a.getAttribute("href")!;
    // A link to another card (9.13 item 1): the raw attribute, trimmed, in the server's grammar; `target` ignored.
    const card = NAV_LINK_RE.exec(href.trim());
    if (
      e.button ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.altKey ||
      a.hasAttribute("download") ||
      bridge === null ||
      (card ? !canGo : !/^(_self)?$/i.test(a.getAttribute("target") ?? ""))
    ) {
      // Natively a kartka: address never works: in the frame the shell's frame-src blocks it and the card becomes an
      // error page in a new entry; Cmd, Shift and the middle button open a new tab at the dead address (probe case
      // 24). So a kartka: click that does not open the card does nothing.
      if (card) e.preventDefault();
      return;
    }
    let u: URL;
    try {
      // This card's own id with a row: the same as a "#row" link.
      u = new URL(card === null ? href : `#${card[2]}`, document.baseURI);
    } catch {
      return;
    }
    if (card !== null) {
      // Only a person's click: a script's a.click() opens nothing.
      if (!e.isTrusted || (card[1] === self && card[2] === undefined)) return e.preventDefault();
      if (card[1] !== self) {
        report();
        e.preventDefault();
        const title = navTitle(document);
        send("nav.go", { id: card[1] as ArtifactId, ...(card[2] === undefined ? {} : { row: card[2] }), ...(title === undefined ? {} : { title }) });
        return;
      }
    }
    const link = classify(u);
    if (link === null) return;
    e.preventDefault();
    if (link.kind === "file") {
      void push({ kind: "view", e: nextKey(), h: link.h, p: link.p });
      return;
    }
    const to = bare(location.href) + u.href.slice(bare(u.href).length);
    // A link to the fragment the page has now only scrolls; natively it adds no entry either.
    if (to === location.href) return frag(to);
    // The position before the jump goes into the entry the person leaves, so Back returns there.
    report();
    // A fragment navigation: the browser scrolls and sets :target with no entry (M12).
    change(to, null, true, undefined);
    void push({ kind: "view", ...pageView(newView()) }, true);
  };

  const openDialogs = (): Element[] => [...document.querySelectorAll("dialog[open]")];
  const isModal = (d: Element): boolean => {
    if (modals.has(d)) return true;
    try {
      return d.matches(":modal");
    } catch {
      return false; // no :modal in this engine: the set above is all rt knows
    }
  };
  /** Esc belongs to something else: a modal dialog, a popover, full screen, or a text field. */
  const escTaken = (): boolean => {
    let popover = false;
    try {
      popover = document.querySelector(":popover-open") !== null;
    } catch {
      // no popovers in this engine
    }
    const f = document.activeElement;
    return (
      popover ||
      openDialogs().some(isModal) ||
      document.fullscreenElement != null ||
      (f instanceof HTMLElement && (f.isContentEditable || f.matches("input,textarea,select")))
    );
  };
  const onKey = (e: KeyboardEvent): void => {
    if (bridge === null || e.key !== "Escape" || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.repeat || e.isComposing) return;
    if (escTaken()) return;
    const c0 = calls;
    const d0 = openDialogs();
    // Decide after the page's own handlers ran: it may have prevented the key, or closed its view itself. A push
    // that has no answer yet may be the view the key closes: the step waits for it. Only a view with a state (made
    // by pushState) closes: a "#x" link's entry, or a frame entry of `location.hash =`, has none, and the page may
    // use Esc there for an overlay of its own.
    setTimeout(() => {
      const d1 = openDialogs();
      const changed = d1.length !== d0.length || d1.some((d, k) => d !== d0[k]);
      if (!e.defaultPrevented && calls === c0 && !changed) void pending.then(() => i > 0 && history.state !== null && step(-1));
    });
  };

  const onClose = (e: Event): void => {
    const d = e.target as HTMLDialogElement;
    modals.delete(d);
    const k = dialogs.get(d);
    if (k === undefined) return;
    dialogs.delete(d);
    if (k === i) step(-1);
  };

  const report = (): void => {
    clearTimeout(posTimer);
    // While a push waits, the shell may not have made its entry yet (it may wait for a traversal's popstate): the
    // position would land on the entry the person left. The answer reports again.
    if (bridge === null || locked || restoring || busy() > 0) return;
    const pos = currentPos(document, window, anchored);
    if (pos.a !== undefined) anchored = pos;
    const key = JSON.stringify(pos);
    if (key === lastPos) return;
    lastPos = key;
    send("ui.pos", pos);
  };
  const onScroll = (): void => {
    if (bridge === null) return;
    clearTimeout(posTimer);
    posTimer = setTimeout(report, NAV_POS_IDLE_MS);
  };
  const onHidden = (): void => {
    if (document.visibilityState === "hidden") report();
  };

  const onPop = (e: Event): void => {
    if (hold === 0) return onNative(e);
    hold = 2;
    e.stopImmediatePropagation();
  };
  /**
   * popstate or hashchange that rt did not cause: the page's `location.hash =` (or the like), its location.replace,
   * or a traversal of such a frame entry. A new entry (the history grew or shrank, no push of rt's waits, no state)
   * gets the mark. Not in chat: the host page changes the tab's history too, so a change of length proves nothing
   * there, and a native back() could leave the host's page. The shell gets the page's view as nav.replace.
   */
  const onNative = (e: Event): void => {
    if (bridge === null || mine || !begun) return;
    if (e.type === "popstate") backing = false;
    const made = !chat && history.length !== len && busy() === 0 && raw() === null;
    len = history.length;
    if (made) native.replaceState.call(history, { [MARK]: prefix, s: null }, "", location.href);
    const v = views.get(cur);
    if (v?.url === location.href && v.state === history.state) return;
    remember();
    replaceView(cur);
  };

  const off = new AbortController();
  const signal = off.signal;
  // rt runs before the page's scripts, so this listener is the first one added. Chromium runs the window's listeners
  // in that order (measured); capture also puts it first in an engine that runs capture listeners first.
  /** A window listener until `stop`; capture phase unless `capture` is false. */
  const on = (type: string, f: (e: never) => void, capture = true): void =>
    addEventListener(type, f as EventListener, { capture, signal });
  on("popstate", onPop);
  on("hashchange", onNative);
  // Bubble phase on window: the page's own handlers on the link and on document run first and may preventDefault.
  // Capture phase on window first, for kartka: links only (onCatch).
  for (const t of ["click", "auxclick"]) {
    on(t, onCatch);
    on(t, onClick, false);
  }
  // Capture phase on window: rt sees the key first and notes the page's calls during its dispatch.
  on("keydown", onKey);
  // `close` does not bubble; a capture listener still sees it.
  on("close", onClose);
  addEventListener("scroll", onScroll, { passive: true, signal });
  on("pagehide", report, false);
  document.addEventListener("visibilitychange", onHidden, { signal });

  return {
    enable(b, nav, isChat) {
      if (bridge !== null) return;
      bridge = b;
      chat = isChat;
      canGo = nav.go === true;
      const base = frameBase(b.base);
      root = base === null ? null : `${base}/`;
      self = base?.split("/")[3] ?? "";
      try {
        const f = fileOf(new URL(chat ? baseUri : docUrl));
        if (f !== null && NAV_FILE_RE.test(f)) file = f;
      } catch {
        // index.html
      }
      const at = nav.at;
      i = at.i;
      if (at.e === undefined) {
        // A first open: the page's own view becomes the entry's.
        replaceView(newView());
      } else cur = at.e;
      // Wait for the page's scripts (and their DOMContentLoaded handlers), so its popstate handler is in place.
      const c0 = calls;
      const go = (): void => void setTimeout(() => begin(at, c0));
      if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", go, { once: true, signal });
      else go();
    },
    apply: (st) => apply(st),
    lock(v) {
      locked = v;
      if (v) stopRestore();
    },
    zoomOpened(z) {
      if (!NAV_ZOOM_RE.test(z)) return;
      void push({ kind: "zoom", z }).then((r) => {
        if (!r?.pushed) return;
        const now = zoom.open;
        if (now === null) return step(-1); // closed before the answer came
        zoomAt = r.i;
        if (now !== z) send("nav.replace", { kind: "zoom", z: now }); // moved before it came
      });
    },
    zoomMoved(z) {
      if (zoomAt >= 0 && zoomAt === i && NAV_ZOOM_RE.test(z)) send("nav.replace", { kind: "zoom", z });
    },
    zoomClosed() {
      // Closed by the person while its entry is current: the entry goes. Closed by nav.state: zoomAt is already -1.
      if (zoomAt >= 0 && zoomAt === i) step(-1);
      zoomAt = -1;
    },
    stop() {
      bridge = null;
      Object.assign(H, native);
      getters((get) => get);
      if (D && showModal) D.showModal = showModal;
      off.abort();
      clearTimeout(posTimer);
      clearTimeout(backTimer);
      stopZoom();
      stopRestore();
    },
  };
}
