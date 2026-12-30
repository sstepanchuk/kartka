// Navigation inside a card and between cards (ARCHITECTURE 9.12, 9.13): the constants and grammars both sides check,
// and the bridge methods and notifications, which bridge.ts BridgeMethods and BridgeNotifications extend.

import type { JsonValue } from "./data.ts";
import type { ArtifactId } from "./ids.ts";

// ---------------------------------------------------------------------------------------------------------
// Navigation inside a card (ARCHITECTURE 9.12, DECISIONS 89-102)
//
// One history owner: only the top document (the link shell) or the viewer (chat, a memory stack) makes history
// entries. rt maps the page's standard calls onto it: history.pushState / replaceState / back / forward / go, clicks
// on "#x" links and on links to other .html files of the card, and dialog.showModal(). The frame changes its own
// address only with the native replaceState or a fragment location.replace, which add no entry.
//
// The methods and the notification have their own interfaces here; `BridgeMethods extends NavMethods` and
// `BridgeNotifications extends NavNotifications` (ARCHITECTURE 9.12).

/**
 * The navigation contract's version. The port message carries it (`BridgePortMessage.nav.v`). Bump it only for a
 * change that an older rt or shell cannot read; a side that sees another number keeps native history.
 */
export const NAV_VERSION = 1;

/** Cap on the page state of one entry (`NavView.s`): UTF-8 bytes of its JSON. */
export const NAV_STATE_MAX_BYTES = 16_384;

/**
 * A non-empty fragment as `location.hash` gives it: "#", then 1 to 255 printable ASCII characters other than space,
 * `"`, `<`, `>` and backtick (the URL standard percent-encodes those and every non-ASCII character), and never a
 * text directive (`:~:`). The empty fragment is `""`, never `"#"`.
 */
export const NAV_HASH_RE = /^#(?![\s\S]*:~:)[!#-;=?-_a-~]{1,255}$/;

/** rt's key of a page view (`NavView.e`). rt makes `<8 random>.<n>`; the shell makes `k.<n>` for views it creates. */
export const NAV_KEY_RE = /^[A-Za-z0-9._-]{1,32}$/;

/**
 * The key of a zoomed image (`NavStateParams.z`): its index in its group (document order), ":", then the group (the
 * `data-k-zoom` value, at most 64 characters, "" for the default group). Never a URL: an image URL holds the content
 * token and the rev, which change on the very reload the key must survive.
 */
export const NAV_ZOOM_RE = /^(?:0|[1-9][0-9]{0,3}):[^\n]{0,64}$/;

/** Cap on an anchor id (`NavPos.a`); an element with a longer id is not used as an anchor. */
export const NAV_ANCHOR_MAX = 128;

/** Largest scroll offset and anchor offset in a `NavPos`, CSS px. */
export const NAV_POS_MAX = 10_000_000;

/** Entries of one card's run (by link: in one tab; in chat: in one card). The shell refuses a push past it. */
export const NAV_ENTRIES_MAX = 50;

/** Largest |n| of `nav.step`. The shell then clamps it to the card's own entries. */
export const NAV_STEP_MAX = 50;

/** rt reports the scroll position (`ui.pos`) once scrolling has stopped this long, ms. */
export const NAV_POS_IDLE_MS = 150;

/** rt stops trying to restore a position after this, ms, or at the person's first wheel, touch, pointer or key. */
export const NAV_RESTORE_MAX_MS = 3000;

/**
 * A frame that waits for its restore shows at `nav.ready`, or after this at the latest, ms: rt's restore and a
 * switch's row may take longer (NAV_RESTORE_MAX_MS, NAV_HIT_WAIT_MS), and a frame with no rt never sends it.
 */
export const NAV_REVEAL_MAX_MS = 1000;

/** The page-visible part of one entry: what the page saw in `location` and `history.state`. */
export type NavView = {
  /** rt's key of this view. Each push makes a new one; a dialog or zoom entry repeats the key of the view under it. */
  e: string;
  /** The frame's fragment: `""`, or a fragment that matches NAV_HASH_RE. */
  h: string;
  /**
   * The page's `history.state` as a JSON value of at most NAV_STATE_MAX_BYTES; absent for null. A state outside the
   * JSON model or over the cap is not sent: the live frame keeps it, and a new frame gets null.
   */
  s?: JsonValue;
};

/**
 * Where the person was in the page. `y`: `scrollY`, 0 to NAV_POS_MAX. `a`: the id of the first element with an id that
 * shows at the top of the viewport (not fixed, not sticky, not in an open dialog), at most NAV_ANCHOR_MAX characters;
 * `ay`: that element's top relative to the viewport, -NAV_POS_MAX to NAV_POS_MAX. `a` and `ay` come together or not at
 * all.
 */
export type NavPos = { y: number; a?: string; ay?: number };

/**
 * page -> shell: a new entry.
 * - `view`: `history.pushState`, a click on a "#x" link, or (with `p`) a click on a link to another HTML file of the
 *   card. rt has already changed the frame's own address and state; the entry records them. `p` is the file's path
 *   under the card's root ("index.html" included); without `p` the entry keeps the file of the current entry.
 * - `dialog`: `dialog.showModal()` of a page dialog. The entry repeats the current view.
 * - `zoom`: rt's photo viewer (`data-k-zoom`) opened. The entry repeats the current view.
 */
export type NavPushParams = (NavView & { kind: "view"; p?: string }) | { kind: "dialog" } | { kind: "zoom"; z: string };

/**
 * `pushed`: a new entry was made, or the push merged into the entry the previous push made (NAV_GATE.mergeMs). False:
 * the gate or the cap refused it; a `view` push then replaced the current entry's view, and a `dialog` or `zoom` push
 * changed nothing. `i`: the current entry's place in the card's run after the call.
 */
export type NavPushResult = { pushed: boolean; i: number };

/** page -> shell: change the current entry. `view`: `history.replaceState`. `zoom`: the viewer showed another photo. */
export type NavReplaceParams = (NavView & { kind: "view" }) | { kind: "zoom"; z: string };

/** `nav.step`: `history.back()` (-1), `forward()` (1), `go(n)` (n ≠ 0). An integer, 1 ≤ |n| ≤ NAV_STEP_MAX. */
type NavStepParams = { n: number };

/**
 * shell -> page: the entry that is current now (Back, Forward, a clamped step, the base view at the first entry). rt
 * fires `popstate` (and `hashchange` when the fragment changes) only when `e` differs from the view the page has now,
 * closes the page dialogs it pushed above `i`, shows or hides the zoom, then restores `pos` (not in a live frame
 * when `e` is the view the page has now: an overlay closed, and the scroll stays).
 */
export type NavStateParams = NavView & {
  /** The entry's place in this card's run: 0 is the card's first entry. */
  i: number;
  /** A dialog entry: a page dialog that rt pushed at `i` stays open. */
  d?: true;
  /** A zoom entry: the image (NAV_ZOOM_RE) that rt shows zoomed. */
  z?: string;
  /** Where to scroll after the page has handled the change. Absent: the scroll stays as the page and the fragment put it. */
  pos?: NavPos;
};

/**
 * The entry a new frame starts at, in the port message. Without `e` the shell made this entry itself (a first open):
 * rt keeps the page's own address and state, makes a key, and sends them with `nav.replace`. With `e` the entry came
 * from an earlier frame (a reload, a new version, a token refresh, another file): rt applies its state and fires one
 * `popstate` if the state is not null. Never `d`: before it rebuilds a frame at a page-dialog entry, the shell steps
 * back to the view under it.
 *
 * `hit` (9.13 "Anchors"): only in the first frame of a card that a `kartka:ID#ROW` link opened in place, and only
 * once. It is the row (NAV_ROW_RE); `h` is then "#" + the row. rt waits up to NAV_HIT_WAIT_MS for the element with
 * that id, scrolls it to the middle of the viewport, and marks it for NAV_HIT_MS. Never with `e` or `pos`.
 */
export type NavStart = Omit<NavStateParams, "e" | "d"> & { e?: string; hit?: string };

/**
 * `BridgePortMessage.nav`. `go`: the shell or the viewer takes `nav.go` (9.13). rt opens a card for a tap on a
 * `kartka:` link only then; without it rt cancels the tap, because the native address never works (9.13 item 1). An
 * older rt ignores the key. `top` (9.13 item 5): the card shows the back pill, which takes this many CSS px at the
 * top of the frame (an integer, 1 to NAV_TOP_MAX). rt sets it on the page's root as `--kartka-top` before it sends
 * `nav.ready`, and `0px` without it. An older rt ignores the key. `title` (decision 129): the shell takes `ui.title`, so
 * rt sends the page's title when it changes; an older rt ignores the key, and an older shell never sets it.
 */
export type NavPortInfo = { v: typeof NAV_VERSION; at: NavStart; go?: true; top?: number; title?: true };

/** Methods page -> shell, part of BridgeMethods. Fire and forget except `nav.push`. */
export interface NavMethods {
  "nav.push": { params: NavPushParams; result: NavPushResult };
  "nav.replace": { params: NavReplaceParams; result: null };
  "nav.step": { params: NavStepParams; result: null };
  /** The new frame applied its start entry and position, or gave up (NAV_RESTORE_MAX_MS): the shell may show it. */
  "nav.ready": { params: undefined; result: null };
  /** The scroll position: once scrolling stops (NAV_POS_IDLE_MS), on `pagehide`, and when the page becomes hidden. */
  "ui.pos": { params: NavPos; result: null };
}

/** Notifications shell -> page, part of BridgeNotifications. */
export interface NavNotifications {
  "nav.state": NavStateParams;
}

// ---------------------------------------------------------------------------------------------------------
// Moving between cards (ARCHITECTURE 9.13, DECISIONS 103-111)
//
// A tap on <a href="kartka:ID"> or "kartka:ID#ROW" asks the shell to open card ID in place. rt sends the id, the row
// and the page's own title, never a URL. The shell builds the new card's address from the root token that it holds,
// pushes one entry when the new card's socket says `welcome`, keeps the card that the person left alive and hidden,
// and shows a back bar. The page never learns the address or a token, and every refusal looks the same; it can tell
// that a switch succeeded (the top's frame count grows), as the person sees too (9.13 item 8).
//
// `BridgeMethods extends NavGoMethods` (ARCHITECTURE 9.13 item 11).

/**
 * The row of a `kartka:` link (`NavGoParams.row`, `NavStart.hit`): an element id in the target card. NAV_LINK_RE, the
 * whole link, is built from it at the end of this file.
 */
export const NAV_ROW_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** rt waits this long for the element of `NavStart.hit` (a row that a script renders later), ms. */
export const NAV_HIT_WAIT_MS = 5000;

/** How long rt marks the row that it scrolled to (`data-k-hit` and an outline), ms. */
export const NAV_HIT_MS = 2000;

/** The shell gives up a card switch when the new card's socket has brought no `welcome` in this time, ms. */
export const NAV_GO_MAX_MS = 10_000;

/**
 * page -> shell: open card `id` in place (a tap on a `kartka:` link). `id` is never the page's own card: rt takes such
 * a link as a "#row" link. `row`: the link's row (NAV_ROW_RE); the card opens at the element with that id. `title`:
 * the page's own `document.title` at the tap, whitespace collapsed and trimmed, at most TITLE_MAX (ids.ts); the back bar
 * on the new card shows it. The answer is always null, at once, whatever happens next.
 */
export type NavGoParams = { id: ArtifactId; row?: string; title?: string };

/** Largest `NavPortInfo.top`, CSS px. */
export const NAV_TOP_MAX = 200;

/** Largest coordinate or size of a `nav.probe` rectangle, CSS px. */
export const NAV_PROBE_PX_MAX = 2000;

/** A rectangle in the frame's viewport, CSS px: its left, top, width and height, each 0 to NAV_PROBE_PX_MAX. */
export type NavRect = { x: number; y: number; w: number; h: number };

/**
 * shell -> page (9.13 item 5, decision 121): the back pill will show over this rectangle, the open pill's. `n` numbers
 * the ask (a safe integer, 0 or more). The shell sends it once per show of a card with a back pill, once its frame is
 * ready. rt answers `nav.busy` with the same `n`: busy when the page has visible text, a control or a picture there.
 * With no answer in NAV_REVEAL_MAX_MS (a page that holds its main thread, a frame with no rt) the shell takes it as busy.
 */
export type NavProbeParams = NavRect & { n: number };

/** page -> shell: the answer to `nav.probe` `n`. */
type NavBusyParams = { n: number; busy: boolean };

/** Methods page -> shell for moving between cards (9.13). Fire and forget. */
export interface NavGoMethods {
  "nav.go": { params: NavGoParams; result: null };
  "nav.busy": { params: NavBusyParams; result: null };
}

/** Notifications shell -> page for the back pill (9.13 item 5), part of BridgeNotifications. */
export interface NavPillNotifications {
  "nav.probe": NavProbeParams;
}

// ---------------------------------------------------------------------------------------------------------
// Built from the grammars above, last in the file: esbuild inlines this file's numbers into the bundles only above
// the first statement that runs code (measured: NAV_LINK_RE built where it was cost rt 58 B and shell.js 10 B).

/** The whole link around a row grammar: `kartka:`, the card id, then `#` and the row, or nothing. */
const linkOf = (row: RegExp): RegExp => new RegExp(`^kartka:([a-z0-9]{12})(?:#(${row.source.slice(1, -1)}))?$`);

/**
 * A whole `kartka:` link, as its href attribute is written and trimmed (ARCHITECTURE 4.11 item 1): the one grammar,
 * read by rt's link router and by the server's edges (core domain/edges.ts parseKartkaLink). Group 1: the card id;
 * group 2: the row (NAV_ROW_RE). It decodes no character references.
 */
export const NAV_LINK_RE = /* @__PURE__ */ linkOf(NAV_ROW_RE);
