// The row of a `kartka:ID#ROW` link (ARCHITECTURE 9.13 item 6). The card that a tap opened in place starts at the
// element with id ROW: rt waits for it (a script may render it after the data comes), scrolls it to the middle of
// the viewport and marks it for a moment. One-shot: the first frame of a switch only. Styles go through CSSOM only.

import { NAV_HIT_MS, NAV_HIT_WAIT_MS } from "@kartka/proto/nav";
import { waitFor } from "./restore.ts";
import { motion } from "./motion.ts";

export const HIT_OUTLINE = "3px solid #f5a623";
export const HIT_OFFSET = "2px";
export const HIT_FADE_MS = 400;

/** Marks `el` for NAV_HIT_MS: data-k-hit and an outline; the old inline values and priorities come back after. */
function mark(el: HTMLElement): void {
  const s = el.style;
  const old = ["outline", "outline-offset"].map((p) => [p, s.getPropertyValue(p), s.getPropertyPriority(p)] as const);
  el.setAttribute("data-k-hit", "");
  s.setProperty("outline", HIT_OUTLINE);
  s.setProperty("outline-offset", HIT_OFFSET);
  // The fade in the last HIT_FADE_MS, only with motion allowed.
  const fade = motion()
    ? el.animate?.(
        { outlineColor: ["#f5a623", "transparent"] },
        {
          duration: HIT_FADE_MS,
          delay: NAV_HIT_MS - HIT_FADE_MS,
          fill: "forwards",
        },
      )
    : undefined;
  setTimeout(() => {
    fade?.cancel();
    el.removeAttribute("data-k-hit");
    for (const [p, v, prio] of old) {
      if (v === "") s.removeProperty(p);
      else s.setProperty(p, v, prio);
    }
  }, NAV_HIT_MS);
}

/**
 * Finds the element with id `row` now or within NAV_HIT_WAIT_MS (a MutationObserver on childList, subtree and the
 * id attribute), scrolls it to the middle of the viewport with no smooth scroll, marks it for NAV_HIT_MS
 * (data-k-hit and a CSSOM outline, old values and priorities restored; a WAAPI fade only without
 * prefers-reduced-motion), then calls `done`. A frame with no size yet waits for its first size change. The person's
 * first wheel, touch, pointer or key event ends the wait (restore.ts waitFor); `done` also runs when the wait ends
 * with no element. Returns a stop function.
 */
export function showHit(doc: Document, row: string, done: () => void): () => void {
  const mo = new MutationObserver(find);
  const [stop, live] = waitFor(
    NAV_HIT_WAIT_MS,
    () => {
      mo.disconnect();
      done();
    },
    find,
  );
  function find(): void {
    // A frame with no size yet has no layout, so its middle is not known: its first size change looks again.
    const el = live() && innerHeight ? doc.getElementById(row) : null;
    if (el === null) return;
    el.scrollIntoView({ block: "center", behavior: "instant" });
    mark(el);
    stop();
  }
  // An attributeFilter implies attributes: true.
  mo.observe(doc.documentElement, { childList: true, subtree: true, attributeFilter: ["id"] });
  find();
  return stop;
}
