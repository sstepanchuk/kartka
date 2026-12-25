// The PC placement of a panel (owner's choice 2026-12-24, pc А «Поповер від кнопки»): a panel of about 400 px (ui.css
// .ui-pop) hangs under the button that opened it, lined up with its right edge (or its left edge, or its middle),
// kept inside the viewport and never taller than the room there. Without the room under the button, it opens above it.
// The same module serves a small menu inside such a panel (the term's Extend choices).
//
// It is not modal: the card stays visible and can scroll. It closes by Esc (the focus goes back to the button), by a
// press outside it, and when the focus leaves it (a Tab past its end, a click into the card's frame, which reaches this
// document only as a blur of its window); then the focus stays where the person put it. A press on the button itself
// is the owner's (a second click closes). A menu opened from the panel lies above it: Esc closes the top one first; a
// press in the menu keeps the panel open; a press outside both closes both.
//
// The module places, listens and gives the focus back. The owner fills the panel, moves the focus into it after
// open(), and ends its exit (ui-on goes at close; ui.css fades it and hides it after --t-fx), then lets go of the place
// (reset). No style is written (CSP style-src 'self' and the project's rule): the place is a held Web Animation (left,
// top, max-height), the side a class (ui-up).

/** Which edge of the panel lines up with the same edge of the button. */
export type Align = "left" | "center" | "right";

export type PopoverOptions = {
  /** The panel (class ui-pop): position fixed, in a layer whose ancestors make no containing block (no transform). */
  readonly panel: HTMLElement;
  /** The button it hangs from: its aria-expanded follows the popover, and the focus goes back to it. */
  readonly anchor: HTMLElement;
  /** Default "right": the panel's right edge under the button's right edge. */
  readonly align?: Align;
  /** More places where a press or the focus does not close it (the panel's own toast). */
  readonly keep?: readonly Element[];
  /** It closed by itself (Esc, a press or the focus outside); not called after close(). */
  readonly onClose: () => void;
};

export type Popover = {
  open(): void;
  /** Closes it; the focus goes back to the button if it was in the panel. */
  close(): void;
  /** Places it again (after its content changed its width or, above the button, its height). */
  place(): void;
  /** Lets go of the place once it is closed and its exit is over: the panel may show another way at its next open. */
  reset(): void;
  isOpen(): boolean;
};

/** The space between the button and the panel, px. */
const GAP = 6;
/** The panel's least distance from the edges of the viewport, px. */
const MARGIN = 8;

type Rect = Pick<DOMRectReadOnly, "left" | "right" | "top" | "bottom">;

/**
 * Where a panel of w × h goes by a button's rect in a viewport of vw × vh: its left and top, the most height it has
 * there, and whether it opens above the button (only when it does not fit under it and there is more room above).
 */
export function placement(
  a: Rect,
  w: number,
  h: number,
  vw: number,
  vh: number,
  align: Align = "right",
): [left: number, top: number, room: number, up: boolean] {
  const want = align === "left" ? a.left : align === "center" ? (a.left + a.right - w) / 2 : a.right - w;
  const below = vh - MARGIN - a.bottom - GAP;
  const above = a.top - GAP - MARGIN;
  const up = h > below && above > below;
  const room = Math.max(up ? above : below, 0);
  return [
    Math.max(Math.min(want, vw - MARGIN - w), MARGIN),
    up ? a.top - GAP - Math.min(h, room) : a.bottom + GAP,
    room,
    up,
  ];
}

/** The open popovers, the last on top: each one's test of what is inside it. */
const stack: ((t: unknown) => boolean)[] = [];

export function popover(o: PopoverOptions): Popover {
  const { panel, anchor, onClose } = o;
  const doc = panel.ownerDocument;
  const keep = [panel, anchor, ...(o.keep ?? [])];
  const has = (t: unknown): boolean => t instanceof Node && keep.some((e) => e.contains(t));
  /** In this popover, or in one opened above it (a menu of this panel). */
  const inside = (t: unknown): boolean => stack.slice(stack.indexOf(has)).some((f) => f(t));
  let ac: AbortController | null = null;
  let hold: Animation | undefined;

  const shut = (back: boolean): void => {
    if (ac === null) return;
    ac.abort();
    ac = null;
    stack.splice(stack.indexOf(has), 1);
    panel.classList.remove("ui-on");
    anchor.setAttribute("aria-expanded", "false");
    const f = doc.activeElement;
    if (back && (f === null || f === doc.body || panel.contains(f))) anchor.focus({ preventScroll: true });
  };
  const dismiss = (back: boolean): void => {
    if (ac === null) return;
    shut(back);
    onClose();
  };

  const place = (): void => {
    hold?.cancel();
    const root = doc.documentElement;
    const [x, y, room, up] = placement(
      anchor.getBoundingClientRect(),
      panel.offsetWidth,
      panel.offsetHeight,
      root.clientWidth,
      root.clientHeight,
      o.align,
    );
    // ui.css caps the height too (640 px); the held max-height must not lift that cap.
    const cap = Math.min(room, parseFloat(getComputedStyle(panel).maxHeight) || room);
    panel.classList.toggle("ui-up", up);
    const at = { left: `${x}px`, top: `${y}px`, maxHeight: `${cap}px` };
    hold = panel.animate([at, at], { fill: "forwards" });
  };

  return {
    open() {
      if (ac !== null) return;
      ac = new AbortController();
      const on = { signal: ac.signal };
      const capture = { signal: ac.signal, capture: true };
      stack.push(has);
      place();
      panel.classList.add("ui-on");
      anchor.setAttribute("aria-expanded", "true");
      doc.addEventListener(
        "keydown",
        (e) => {
          if (e.key !== "Escape" || e.defaultPrevented || stack.at(-1) !== has) return;
          e.preventDefault();
          dismiss(true);
        },
        on,
      );
      doc.addEventListener("pointerdown", (e) => inside(e.target) || dismiss(false), capture);
      doc.addEventListener("focusin", (e) => inside(e.target) || dismiss(false), on);
      // A click into the card's frame: this window loses the focus to the frame (the activeElement is set after blur
      // in some browsers, hence the task). Leaving the window for another app keeps the activeElement: it stays open.
      addEventListener(
        "blur",
        () =>
          setTimeout(() => {
            const f = doc.activeElement;
            if (f?.tagName === "IFRAME" && !inside(f)) dismiss(false);
          }),
        on,
      );
      addEventListener("resize", place, on);
      // A scroll that moves the button (the panel's own body, for a menu in it).
      doc.addEventListener("scroll", (e) => e.target instanceof Node && e.target.contains(anchor) && place(), capture);
    },
    close: () => shut(true),
    place,
    reset() {
      if (ac === null) hold?.cancel();
    },
    isOpen: () => ac !== null,
  };
}
