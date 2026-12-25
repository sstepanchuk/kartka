// Where the person is in the page, and how to get back there (ARCHITECTURE 9.12 "Scroll and view restore"). A
// position is `scrollY` plus an anchor: the first element with an id at the top of the viewport, and its offset. The
// anchor lands on the same content when the layout above it changed (a new version, other data).

import { NAV_ANCHOR_MAX, NAV_POS_MAX, NAV_RESTORE_MAX_MS, type NavPos } from "@kartka/proto/nav";

const px = (v: number): number => Math.max(-NAV_POS_MAX, Math.min(NAV_POS_MAX, Math.round(v)));

/**
 * The first element with an id at the top of the viewport, and its top relative to the viewport. rt looks at the
 * middle of a line 8 px from the top, and lower when that line is in a fixed or sticky element (a header). The
 * element must not be fixed or sticky, nor be inside such an element or an open dialog. Null when there is none.
 */
export function pickAnchor(doc: Document, win: Window): { a: string; ay: number } | null {
  for (let y = 8; y < win.innerHeight / 2; y += 40) {
    let found: Element | null = null;
    let pinned = false;
    for (
      let el = doc.elementFromPoint(win.innerWidth / 2, y);
      el && el !== doc.body && el !== doc.documentElement;
      el = el.parentElement
    ) {
      const pos = win.getComputedStyle(el).position;
      if (pos === "fixed" || pos === "sticky" || (el.localName === "dialog" && el.hasAttribute("open"))) {
        pinned = true;
        break;
      }
      if (found === null && el.id !== "" && el.id.length <= NAV_ANCHOR_MAX) found = el;
    }
    if (!pinned) return found === null ? null : { a: found.id, ay: px(found.getBoundingClientRect().top) };
  }
  return null;
}

/**
 * The position to report (`ui.pos`). At the very top there is no anchor: the page stays at the top. `last`: the last
 * position that had an anchor. When an overlay covers the top of the viewport (a dialog, a fixed view) no anchor is
 * found; if the page has not scrolled since `last`, its anchor still holds, with the element's top as it is now.
 */
export function currentPos(doc: Document, win: Window, last?: NavPos | null): NavPos {
  const pos: NavPos = { y: Math.max(0, px(win.scrollY)) };
  let anchor = pos.y > 0 ? pickAnchor(doc, win) : null;
  if (anchor === null && pos.y > 0 && last?.a !== undefined && last.y === pos.y) {
    const el = doc.getElementById(last.a);
    if (el !== null) anchor = { a: last.a, ay: px(el.getBoundingClientRect().top) };
  }
  if (anchor !== null) {
    pos.a = anchor.a;
    pos.ay = anchor.ay;
  }
  return pos;
}

/**
 * The scroll target now: the anchor's top back at `ay` when the anchor is in the page, else `y`. The second value
 * tells whether this is the final target (the anchor is there, or the position has none).
 */
export function targetY(pos: NavPos, doc: Document, win: Window): [number, boolean] {
  const el = pos.a === undefined ? null : doc.getElementById(pos.a);
  const y = el === null ? pos.y : win.scrollY + el.getBoundingClientRect().top - (pos.ay ?? 0);
  return [Math.max(0, Math.round(y)), el !== null || pos.a === undefined];
}

/**
 * A wait that ends once: at `stop()`, at the person's first wheel, touch, pointer or key event, or after `ms`. Then it
 * calls `done`. Meanwhile `step` runs again on each size change of the root and of <body>. Returns the stop and
 * whether the wait still runs.
 */
export function waitFor(ms: number, done: () => void, step: () => void): [stop: () => void, live: () => boolean] {
  const off = new AbortController();
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(step) : null;
  const stop = (): void => {
    if (off.signal.aborted) return;
    off.abort();
    clearTimeout(timer);
    ro?.disconnect();
    done();
  };
  for (const e of ["wheel", "touchstart", "pointerdown", "keydown"])
    addEventListener(e, stop, { capture: true, passive: true, signal: off.signal });
  const timer = setTimeout(stop, ms);
  ro?.observe(document.documentElement);
  if (document.body !== null) ro?.observe(document.body);
  return [stop, () => !off.signal.aborted];
}

/**
 * Scrolls to `pos` now and again on each size change of the root and of <body>, until it lands on the final target,
 * the person acts (wheel, touch, pointer, key), or NAV_RESTORE_MAX_MS passes. Then it calls `done`, once. The page
 * renders its rows after the data comes, so the target often exists only later. Returns a stop that also calls `done`.
 */
export function restorePos(pos: NavPos, done: () => void): () => void {
  const [stop, live] = waitFor(NAV_RESTORE_MAX_MS, done, step);
  function step(): void {
    // A frame that its parent has not sized yet has no layout: every element is at 0, so any target would look final
    // (a frame that loads in a few ms, probe case 23). Its first size change tries again.
    if (!live() || !window.innerHeight) return;
    const [y, final] = targetY(pos, document, window);
    // "instant": a page's `scroll-behavior: smooth` would show the scroll, and scrollY would lag.
    window.scrollTo({ top: y, left: window.scrollX, behavior: "instant" });
    if (final && Math.abs(window.scrollY - y) <= 1) stop();
  }
  step();
  return stop;
}
