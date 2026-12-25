// Page chrome: the content height goes to the shell so it can size the frame, in chat the viewer may lock the page's
// own scrolling (ARCHITECTURE 9.7, Q67), and between cards the shell asks what lies under the back pill (9.13 item
// 5). Links and popups: links.ts.

import type { NavRect } from "@kartka/proto/nav";

/**
 * Chat mode (9.7, Q67): reports the content height, not the viewport's, so a card can size itself to the page. The
 * root is measured at `height: max-content` (set, read and restored in one go, so no layout outside this call sees
 * it), rounded up. The root and, once it exists, <body> are watched, and a change goes out at most once per
 * animation frame. A first measure is scheduled at once: the port may arrive after the page has settled. Returns a
 * teardown.
 */
export function observeContentHeight(
  report: (height: number) => void,
  raf: (cb: () => void) => unknown = (cb) => requestAnimationFrame(cb),
): () => void {
  const root = document.documentElement;
  let last = -1;
  let queued = false;
  let stopped = false;
  let body: HTMLElement | null = null;
  const measure = (): void => {
    queued = false;
    if (stopped) return;
    const style = root.style;
    const value = style.getPropertyValue("height");
    const priority = style.getPropertyPriority("height");
    // Important: a page's own `html { height: 100% !important }` would otherwise give the viewport height.
    style.setProperty("height", "max-content", "important");
    const h = Math.ceil(root.getBoundingClientRect().height);
    if (value === "") style.removeProperty("height");
    else style.setProperty("height", value, priority);
    if (h === last) return;
    last = h;
    report(h);
  };
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => schedule()) : null;
  function schedule(): void {
    // rt runs at the top of <head>: <body> shows up later, and it can grow while a fixed-height root does not.
    if (body === null && document.body !== null) {
      body = document.body;
      ro?.observe(body);
    }
    if (queued || stopped) return;
    queued = true;
    raf(measure);
  }
  ro?.observe(root);
  document.addEventListener("DOMContentLoaded", schedule);
  schedule();
  return () => {
    stopped = true;
    ro?.disconnect();
    document.removeEventListener("DOMContentLoaded", schedule);
  };
}

/**
 * `ui.scroll` from the chat viewer (9.7, Q67). `false` (inline, where nothing may scroll inside the card) saves the
 * root's own inline overflow, locks it and scrolls to the top; `true` (fullscreen) restores the saved value and
 * priority. Until the first message nothing changes.
 */
export function scrollControl(): (enabled: boolean) => void {
  let saved: { value: string; priority: string } | null = null;
  return (enabled) => {
    const style = document.documentElement.style;
    if (!enabled) {
      // A second lock keeps the page's value, not our own.
      saved ??= { value: style.getPropertyValue("overflow"), priority: style.getPropertyPriority("overflow") };
      style.setProperty("overflow", "hidden", "important");
      window.scrollTo(0, 0);
      return;
    }
    if (saved === null) return;
    if (saved.value === "") style.removeProperty("overflow");
    else style.setProperty("overflow", saved.value, saved.priority);
    saved = null;
  };
}

/** Controls and pictures: busy wherever they lie under the pill. */
const BUSY_TAG = /^(?:a|button|input|select|textarea|label|img|svg|video|canvas|iframe)$/;

/**
 * Whether the page has something under `r` that the open back pill would hide (9.13 item 5): an element that the
 * person sees there and that is a control or a picture (BUSY_TAG, `[role=button]`, `[tabindex]`), or that has its own
 * text whose line boxes cross `r`. The root, the body and plain boxes (a header's background) are free. One pass:
 * `elementsFromPoint` at the middle of each cell of a grid of about 12 px over `r` (one layout at most), each element
 * once, and the style read only for a candidate.
 */
export function cornerBusy(r: NavRect, doc: Document = document): boolean {
  const seen = new Set<Element>();
  const range = doc.createRange();
  const over = (b: DOMRect): boolean =>
    b.width > 0 && b.height > 0 && b.left < r.x + r.w && b.right > r.x && b.top < r.y + r.h && b.bottom > r.y;
  const text = (el: Element): boolean => {
    for (const n of el.childNodes) {
      if (n.nodeType !== 3 || !n.nodeValue!.trim()) continue;
      range.selectNodeContents(n);
      for (const b of range.getClientRects()) if (over(b)) return true;
    }
    return false;
  };
  const shows = (el: Element): boolean => {
    if (typeof el.checkVisibility === "function")
      return el.checkVisibility({ opacityProperty: true, visibilityProperty: true });
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.opacity !== "0";
  };
  const nx = Math.max(2, Math.ceil(r.w / 12));
  const ny = Math.max(2, Math.ceil(r.h / 12));
  for (let i = 0; i < nx; i++) {
    for (let j = 0; j < ny; j++) {
      for (const el of doc.elementsFromPoint(r.x + ((i + 0.5) * r.w) / nx, r.y + ((j + 0.5) * r.h) / ny)) {
        if (seen.has(el) || el === doc.documentElement || el === doc.body) continue;
        seen.add(el);
        if ((BUSY_TAG.test(el.localName) || el.matches("[role=button],[tabindex]") || text(el)) && shows(el))
          return true;
      }
    }
  }
  return false;
}
