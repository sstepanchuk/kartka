// Card height rules (ARCHITECTURE 9.7 "Height", Q67), as pure functions. Nothing scrolls inside an inline card: on
// mobile, vertical gestures there go to the conversation, and hosts cap and clip inline height.

import { isPlainObject } from "@kartka/proto/guards";
import { CARD_INLINE_MAX_PX } from "@kartka/proto/viewer";

/** The back bar above the frame while a view inside the card is open (9.12). It takes this much of c. */
export const BACK_BAR_PX = 28;

/** c: the smallest of 500, the host's `containerDimensions.maxHeight` and a fixed `containerDimensions.height`. */
export function inlineCap(dims: unknown): number {
  let c = CARD_INLINE_MAX_PX;
  if (!isPlainObject(dims)) return c;
  for (const key of ["maxHeight", "height"]) {
    const v = dims[key];
    if (typeof v === "number" && Number.isFinite(v) && v > 0) c = Math.min(c, Math.floor(v));
  }
  return c;
}

/**
 * An inline frame for a page of content height `h`: the whole page below c, else its top c px with the fade and the
 * "Open fully" button. Never taller than c, so a page sized to the viewport (100vh) cannot grow it in a loop. A page
 * that measures exactly c may be one that scrolls inside a 100vh box, with content the card cannot reach; it cannot
 * be told apart from a page that is c tall, so both get the button.
 */
export function inlineFrame(h: number, c: number): { frame: number; clipped: boolean } {
  return { frame: Math.min(h, c), clipped: h >= c };
}
