// The sheet gesture of the share panel (owner's choice 2026-12-24, swipe А «Як в iOS»). A sheet hangs from one edge
// of the screen (the share panel from the top; one from the bottom is its mirror). It follows the finger 1:1 from any
// point of it and rests at one of two detents: fitted (its content's height, capped by ui.css) and full (the whole
// screen but a gap, only when the content does not fit). It closes toward its edge and grows away from it. Past its
// last detent it stretches a little (the rubber band) and comes back.
//
// - A press in the scrolling content drags only when the content cannot scroll the way the finger goes (it is at its
//   edge that way); else the content scrolls, for the whole press. The decision is made once, at the first move past
//   SLOP, while the browser still lets the page cancel the move: after that the browser owns the pan, and taking it
//   over in the middle of a press would move the content and the sheet together.
// - A release rests by position and speed: a flick toward the edge closes from any detent (it may skip one); a flick
//   away grows by one detent; else the nearest by position, and released past a third of the fitted height toward the
//   edge it closes.
// - Fingers only, and only where the main pointer is coarse (a phone or a tablet). A mouse, a trackpad and the keyboard
//   use Esc, the scrim and × (the owner's). A press near the left or right side of the screen is the back swipe's (the
//   browser's or the system's) and is never taken; a sideways move is never taken either.
// - Reduced motion: the sheet still follows the finger (the person holds it); the release fades instead of sliding.
//
// No style is written (CSP style-src 'self' and the project's rule): a drag scrubs a paused Web Animation whose time is
// the sheet's reach in px, a release is a new animation, and each rest is a class (ui-full) set before the animation
// lets go, while ui-snap holds every transition off. The classes are in ui.css. Touch events, not pointer events: the
// move that decides is the very event whose default a drag cancels, so the browser never starts its pan under a drag
// (pointer events would need a touchmove listener beside them, and end with a pointercancel once the browser pans).

/** The edge a sheet hangs from: it closes toward it and grows away from it. */
export type Edge = "top" | "bottom";

export type SheetDragOptions = {
  readonly edge: Edge;
  /** The sheet, a flex column. It gets the classes ui-sheet and ui-<edge> (ui.css: the touch rules and the detents). */
  readonly sheet: HTMLElement;
  /** Its scrolling content (it gets ui-scroll): a press there drags only when the content cannot scroll that way. */
  readonly scroller?: HTMLElement | null;
  /** The scrim under the sheet, faded with its reach: an element (a pseudo-element cannot be animated everywhere). */
  readonly scrim?: HTMLElement | null;
  /** Whether a press may drag the sheet now: it is open, and nothing lies above it. */
  readonly active: () => boolean;
  /**
   * A release closed the sheet: it is out of sight already (an animation holds it there until this returns), so close
   * it at once, with no exit transition (ui-snap is on).
   */
  readonly close: () => void;
};

export type SheetDrag = {
  /** Ends a drag or a release where it is and rests the sheet at the fitted detent, with no transition. On each close. */
  reset(): void;
  /** Ends it and takes the listeners away (the sheet is to be thrown away). */
  destroy(): void;
};

/** The shell.css tokens that a Web Animation cannot read (it takes no var()); ui-sheet-drag.test.ts checks them. */
export const EASE_OUT = "cubic-bezier(.23, 1, .32, 1)"; // --ease-out
export const MOVE_MS = 280; // --t-move
export const FAST_MS = 150; // --t-fast

/** The closed pose: the sheet's height and this past its edge, so its shadow is gone too, px. */
export const GAP = 24;
/** The most a sheet stretches past its last detent (the rubber band), px. */
const ROOM = 90;
/** The move before a press becomes a drag or a scroll, px. */
const SLOP = 6;
/** A press this close to the left or right side of the screen is the back swipe's, px. */
const EDGE = 24;
/** A flick, px/ms toward the edge (negative: away). */
const FLICK = 0.5;
/** The speed is taken over this window, ms; a finger that rested this long before it lifted has none. */
const WINDOW = 100;
const STILL = 80;
/** A closing release runs at least as fast as this, px/ms, and lasts 140 ms to MOVE_MS. */
const CLOSE_SPEED = 1.6;

/** The rubber band: how far past its last detent the sheet goes for `n` px of finger (never ROOM). */
export const band = (n: number): number => ROOM * (1 - 1 / ((n * 0.55) / ROOM + 1));

/**
 * Where a release rests, as a reach (-GAP: closed): `speed` is toward the edge, px/ms; `full` equals `fit` when the
 * sheet has no full detent. A flick toward the edge closes from any reach; a flick away goes up one detent from where
 * the sheet is; else the nearest detent, with closed nearer than fit below two thirds of it.
 */
export function rest(fit: number, full: number, reach: number, speed: number): number {
  if (speed > FLICK) return -GAP;
  if (speed < -FLICK) return reach < fit ? fit : full;
  if (reach < (fit * 2) / 3) return -GAP;
  return reach > (fit + full) / 2 ? full : fit;
}

/**
 * The sheet's keyframe at a reach (px from its edge): below the fitted detent it slides, above it it grows. It holds
 * the max-height too, so ui.css keeps its cap whenever no animation holds the sheet: the landing's layout is then the
 * resting one, and the content keeps its scroll offset.
 */
export function pose(reach: number, fit: number, edge: Edge): Keyframe {
  const h = `${Math.max(reach, fit)}px`;
  const off = Math.max(fit - reach, 0) * (edge === "top" ? -1 : 1);
  return { height: h, maxHeight: h, transform: off ? `translateY(${off}px)` : "none" };
}

export function sheetDrag(o: SheetDragOptions): SheetDrag {
  const { edge, sheet, scroller: sc = null, scrim = null, active, close } = o;
  const cl = sheet.classList;
  /** The direction of the edge on screen: -1 up, 1 down. */
  const sign = edge === "top" ? -1 : 1;
  const ac = new AbortController();
  const signal = ac.signal;
  cl.add("ui-sheet", `ui-${edge}`);
  sc?.classList.add("ui-scroll");

  // The press: its finger (-1: none), where it began, its mode (0 undecided, 1 drag, 2 the browser's), its samples.
  let id = -1;
  let x0 = 0;
  let y0 = 0;
  let mode = 0;
  let inScroller = false;
  let samples: [t: number, y: number][] = [];
  // The drag: the detents, the reach it began at and has now, the finger at its start, its two paused animations.
  let fit = 0;
  let full = 0;
  let from = 0;
  let reach = 0;
  let yd = 0;
  let drag: (Animation | undefined)[] = [];
  // The release's animations, while they run.
  let held: (Animation | undefined)[] = [];

  const snap = (on: boolean): void => {
    cl.toggle("ui-snap", on);
    scrim?.classList.toggle("ui-snap", on);
  };
  /** Lets every animation go and the transitions back, the resting pose committed first (no flash, no slide). */
  const land = (): void => {
    for (const a of [...drag, ...held]) a?.cancel();
    drag = [];
    held = [];
    void sheet.offsetHeight;
    snap(false);
  };
  const touch = (e: TouchEvent): Touch | undefined => Array.from(e.changedTouches).find((t) => t.identifier === id);
  /** Whether the content can scroll the way the finger goes (dy < 0: up, the content toward its end). */
  const canScroll = (dy: number): boolean =>
    sc !== null && (dy < 0 ? sc.scrollTop + sc.clientHeight < sc.scrollHeight - 1 : sc.scrollTop > 0);

  const put = (to: number): void => {
    reach = to > full ? full + band(to - full) : Math.max(-GAP, to);
    for (const a of drag) if (a) a.currentTime = reach + GAP;
  };

  const begin = (y: number): void => {
    mode = 1;
    yd = y;
    snap(true);
    // The two detents, by class (no style is read or written; ui-snap keeps a transition from delaying the value); the
    // content's scroll is kept across the measure.
    const was = cl.contains("ui-full");
    const top = sc?.scrollTop ?? 0;
    cl.remove("ui-full");
    fit = sheet.offsetHeight;
    const over = sc !== null && sc.scrollHeight > sc.clientHeight + 1;
    cl.add("ui-full");
    full = sheet.offsetHeight;
    cl.toggle("ui-full", was);
    if (sc) sc.scrollTop = top;
    if (!over || full < fit + 8) full = fit;
    from = was ? full : fit;
    // One paused linear animation over the whole reach, closed -> fitted -> full and the band; its time is the reach.
    const span = full + ROOM + GAP;
    const k = (fit + GAP) / span;
    const timing = { duration: span, fill: "both" } as const;
    drag = [
      sheet.animate(
        [pose(-GAP, fit, edge), { ...pose(fit, fit, edge), offset: k }, pose(full + ROOM, fit, edge)],
        timing,
      ),
      scrim?.animate([{ opacity: 0 }, { opacity: 1, offset: k }, { opacity: 1 }], timing),
    ];
    for (const a of drag) a?.pause();
    put(from);
  };

  const settle = (to: number, speed: number): void => {
    const shut = to < 0;
    const a = pose(reach, fit, edge);
    const b = pose(to, fit, edge);
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timing = {
      duration: calm
        ? (shut ? 1 : 2) * FAST_MS
        : shut
          ? Math.min(Math.max(Math.abs(reach - to) / Math.max(speed, CLOSE_SPEED), 140), MOVE_MS)
          : MOVE_MS,
      easing: EASE_OUT,
      fill: "forwards",
    } as const;
    // Reduced motion: it fades out where it is, moves unseen and fades in where it rests (a close only fades out).
    const frames: Keyframe[] = calm
      ? [
          { ...a, opacity: 1 },
          { ...a, opacity: 0 },
          ...(shut
            ? []
            : [
                { ...b, opacity: 0 },
                { ...b, opacity: 1 },
              ]),
        ]
      : [a, b];
    const fade = Math.min(Math.max((reach + GAP) / (fit + GAP), 0), 1);
    const run = sheet.animate(frames, timing);
    held = [run, scrim?.animate([{ opacity: fade }, { opacity: shut ? 0 : 1 }], timing)];
    for (const d of drag) d?.cancel();
    drag = [];
    run.finished.then(
      () => {
        if (held[0] !== run) return;
        // The resting class first (a closed sheet opens fitted next time), then the owner's close, then let go.
        cl.toggle("ui-full", to > fit);
        if (shut) close();
        land();
      },
      () => {},
    );
  };

  sheet.addEventListener(
    "touchstart",
    (e) => {
      const t = e.changedTouches[0];
      if (id >= 0 || held[0] || t === undefined || !active() || !matchMedia("(pointer: coarse)").matches) return;
      if (t.clientX < EDGE || t.clientX > innerWidth - EDGE) return;
      id = t.identifier;
      x0 = t.clientX;
      y0 = t.clientY;
      mode = 0;
      inScroller = !!sc?.contains(t.target as Node);
      samples = [[e.timeStamp, y0]];
    },
    { signal, passive: true },
  );

  sheet.addEventListener(
    "touchmove",
    (e) => {
      const t = touch(e);
      if (t === undefined) return;
      const y = t.clientY;
      samples.push([e.timeStamp, y]);
      while (samples.length > 2 && e.timeStamp - samples[0]![0] > WINDOW) samples.shift();
      if (mode === 0) {
        const dx = t.clientX - x0;
        const dy = y - y0;
        if (Math.abs(dx) < SLOP && Math.abs(dy) < SLOP) return;
        // Sideways, the content's own scroll, or a move the browser has already taken: the browser's, for this press.
        if (Math.abs(dx) > Math.abs(dy) || (inScroller && canScroll(dy)) || !e.cancelable) {
          mode = 2;
          return;
        }
        begin(y);
      }
      if (mode !== 1) return;
      e.preventDefault();
      put(from - sign * (y - yd));
    },
    { signal, passive: false },
  );

  const end = (e: TouchEvent): void => {
    if (touch(e) === undefined) return;
    id = -1;
    if (mode !== 1) return;
    mode = 2;
    // No click from a drag that ended on a button.
    if (e.cancelable) e.preventDefault();
    const [ta, ya] = samples[0]!;
    const [tb, yb] = samples[samples.length - 1]!;
    const lifted = e.type === "touchend";
    const speed = lifted && e.timeStamp - tb <= STILL && tb - ta >= 8 ? (sign * (yb - ya)) / (tb - ta) : 0;
    // A cancelled touch goes back where it began.
    settle(lifted ? rest(fit, full, reach, speed) : from, speed);
  };
  sheet.addEventListener("touchend", end, { signal, passive: false });
  sheet.addEventListener("touchcancel", end, { signal });

  const reset = (): void => {
    id = -1;
    mode = 2;
    snap(true);
    cl.remove("ui-full");
    land();
  };
  return { reset, destroy: () => (reset(), ac.abort()) };
}
