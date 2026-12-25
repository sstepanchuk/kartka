// Card height rules (ARCHITECTURE 9.7 "Height", Q67), as pure functions. Nothing scrolls inside an inline card: on
// mobile, vertical gestures there go to the conversation, and hosts cap and clip inline height.

import { isPlainObject } from "@kartka/proto/json";
import { CARD_INLINE_MAX_PX, CARD_LINE_PX } from "@kartka/proto/viewer";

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

/** How tall the card and its frame are, whether the one line shows and the page is clipped, and the new `shown`. */
export type Layout = { height: number; frame: number; line: boolean; clipped: boolean; shown: number | null };

/**
 * The card's inline layout (9.7 "Height"), from what viewer/app.ts #layout knows: the card folded away (a newer card
 * of the same artifact took over), the fallback over it (`problem`: its height is the fallback's, which the caller
 * measures), a frame, the page's content height (null until it says one), the frame's height when last shown (null
 * before), the back bar's height (0: hidden) and the frame's cap (c less the bar). Folded: nothing. A problem or no
 * frame: the line's height, the line without a problem. A frame whose page has not said: the line until it was shown
 * once, then as tall as then. A page that said: inlineFrame, and the bar above it; that frame is the new `shown` (the
 * bar may come and go while the page stays).
 */
export function layoutOf(
  collapsed: boolean,
  problem: boolean,
  frame: boolean,
  page: number | null,
  shown: number | null,
  bar: number,
  cap: number,
): Layout {
  if (collapsed || problem || !frame || page === null) {
    const kept = !collapsed && !problem && frame && shown !== null;
    return {
      height: collapsed ? 0 : kept ? shown + bar : CARD_LINE_PX,
      frame: cap,
      line: !collapsed && !problem && !kept,
      clipped: false,
      shown,
    };
  }
  const f = inlineFrame(page, cap);
  return { height: f.frame + bar, frame: f.frame, line: false, clipped: f.clipped, shown: f.frame };
}
