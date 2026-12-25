// The chrome's timings (ARCHITECTURE 9.13 items 5 and 7, 9.15 item 10), ms. One home, so that the views, the deck and
// the probe (apps/shell/test/browser/harness/imports.ts loads this file by path, so it imports nothing) read the same
// numbers.

export const NOTE_MS = 4000;
export const NOTE_ACTION_MS = 8000;
/** The note's button works only this long after it shows (DECISIONS 116), ms. */
export const NOTE_ARM_MS = 500;
export const OPENING_MS = 300;
/** The loader shows only after this, ms: a card ready sooner shows none (9.15 item 10; OPENING_MS). */
export const LOADER_MS = OPENING_MS;
/** From this, ms, the loader also says "Still connecting…". */
export const LATE_MS = 5000;
/**
 * The loader's off: `data-cold` goes this long after the card's box starts to fade in (shell.css
 * `.stage[data-cold] > .card`, --t-fx) and 50 ms more, so the fade ends on the box's --bg...
 */
export const COLD_OFF_MS = 250;
/** ...or, if later, this long after the glyph starts to fade out (shell.css `.loader > i`, --t-fast) and 50 ms more. */
export const GLYPH_OFF_MS = 200;
/** The expanded pill folds into its 36 px circle after this, ms, unless the pointer or the keyboard focus is on it. */
export const FOLD_MS = 3000;
/** "Back online" stays this long, ms. */
export const ONLINE_MS = 2000;
/**
 * "Offline" waits this long, ms: a socket that comes back within it (a phone tab that wakes up) shows no toast and no
 * "Back online", so the page stays calm.
 */
export const OFFLINE_MS = 2000;
/** The line stays at least this long once shown (9.13 item 7), so a reveal just after 300 ms does not flash it, ms. */
export const LINE_MIN_MS = 400;
