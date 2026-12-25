// One card's state (U6; ARCHITECTURE 5.4, 9.2, 9.15; decisions 118, 119, 121): what a Shell knows of its
// card, as one union, the one pure step from event to state, and the selectors that every reader uses: the deck,
// the chat viewer, #status, `html[data-state]` and the share trigger. It replaces the positional
// `status(text, key, signIn, owner, member)` and the end-set copies (state.ts ENDS, deck.ts TERMINAL, trigger.ts
// ENDED). Pure: no clock, no DOM, no words (a view words the keys).
//
// The one-time events of a card's life, its first `welcome` and its first frame shown, stay hooks of their own
// (client/hooks.ts CardHooks): the deck orders a switch by them, and no state is the "shown" one, since a frame can
// become ready while its socket is down.

import type { Level } from "@kartka/proto/ws";
import type { CardEnd } from "./faults.ts";

/** After this many failed connects in a row, a card that never had `welcome` says "No connection" (app.ts). */
export const FAILING_AFTER = 5;

/**
 * Who holds the card's token, as its end screen needs it: `link` a link holder (a link token, or a follow token
 * through a link: someone else's card, so the end says whom to ask), `owner` the owner with its own owner token, `via`
 * the owner through another card (`<A>~<owner token>`, 4.11 item 4). The chat viewer is `link`: it words every end
 * itself.
 */
export type Holder = "link" | "owner" | "via";

/**
 * The end screen (decisions 118, 119): `gone` "This link doesn't work" (a link holder also reads whom to ask),
 * `session` the owner's "Session ended" with Sign in again, `member` the owner's card through another card whose path
 * is cut, "This card is not open through links." with "Open as member" (its path is the card's own `/open/<id>`).
 */
export type EndScreen = "gone" | "session" | "member";

/**
 * A card's state. `level` is the level of its last `welcome`: null before the first one, and it survives a drop, so
 * `offline` with a level is a card that once had `welcome` (it says "Offline" in the toast, not in #status), and
 * `canShare` stays the same across live and offline.
 */
export type CardState =
  /** Before the first `welcome`, or again after Try again: "Loading…". */
  | { readonly kind: "connecting"; readonly level: Level | null }
  | { readonly kind: "live"; readonly level: Level }
  /** The socket is down and retries. */
  | { readonly kind: "offline"; readonly level: Level | null }
  /** A card that never had `welcome` failed FAILING_AFTER connects in a row: "No connection" with Try again. */
  | { readonly kind: "failing" }
  /** Chat: the page's HTML did not load, twice (9.7 step 5). The socket stays. */
  | { readonly kind: "unloadable"; readonly level: Level | null }
  /** For good: nothing reconnects (5.4). */
  | { readonly kind: "ended"; readonly end: CardEnd; readonly screen: EndScreen };

/**
 * What happens to a card. `connect`: start or Try again. `down`: a failed connect or a drop, with the failures in a
 * row. `end`: a `bye`, close 4000 ("closed") or a token that cannot be one ("invalid"); `expired` when the owner
 * token's own exp has passed (then the owner sees Session ended whatever the server said).
 */
export type CardEvent =
  | { readonly kind: "connect" }
  | { readonly kind: "welcome"; readonly level: Level }
  | { readonly kind: "down"; readonly failures: number }
  | { readonly kind: "unloadable" }
  | { readonly kind: "end"; readonly end: CardEnd; readonly expired: boolean };

export const START: CardState = { kind: "connecting", level: null };

/** The level of the card's last `welcome`, null before it (and after "No connection" or an end). */
export function levelOf(s: CardState): Level | null {
  return s.kind === "failing" || s.kind === "ended" ? null : s.level;
}

/**
 * The end screen of an end for `holder`. A link holder sees `gone` for every end. The owner sees `session`, whose
 * Sign in again reloads the owner address and mints a new token, for every end but two. The trash is `gone`: /open
 * mints a token for a trashed card too, so Sign in again would loop there. Through another card, `revoked` or
 * `closed` is `member`: the path from A to this card is cut, and /open mints the same token again, since it checks
 * only the membership of A. An owner token past its own exp is `session` whatever the server said.
 */
export function endScreenOf(end: CardEnd, holder: Holder, expired: boolean): EndScreen {
  if (holder === "link") return "gone";
  if (expired) return "session";
  if (end === "deleted") return "gone";
  return holder === "via" && (end === "revoked" || end === "closed") ? "member" : "session";
}

/** The one step: the state after `e`. An end is for good; every other state follows the event. */
export function step(s: CardState, e: CardEvent, holder: Holder): CardState {
  if (s.kind === "ended") return s;
  switch (e.kind) {
    case "connect":
      return { kind: "connecting", level: levelOf(s) };
    case "welcome":
      return { kind: "live", level: e.level };
    case "down": {
      const level = levelOf(s);
      return level === null && e.failures >= FAILING_AFTER ? { kind: "failing" } : { kind: "offline", level };
    }
    case "unloadable":
      return { kind: "unloadable", level: levelOf(s) };
    case "end":
      return { kind: "ended", end: e.end, screen: endScreenOf(e.end, holder, e.expired) };
  }
}

// ---------------------------------------------------------------------------------------------------------
// Selectors

/** The look of the page, `html[data-state]`: the stylesheet draws the end screens by it (9.15). */
type DataState = "loading" | "live" | "offline" | "link" | "net" | "session";

export function dataState(s: CardState): DataState {
  switch (s.kind) {
    case "connecting":
      return "loading";
    case "live":
    case "offline":
      return s.kind;
    case "failing":
    case "unloadable":
      return "net";
    case "ended":
      return s.screen === "session" ? "session" : "link";
  }
}

/** A card that has ended for good. */
export function isEnd(s: CardState): s is Extract<CardState, { kind: "ended" }> {
  return s.kind === "ended";
}

/** The end screen of an ended card, else null. */
export function endScreen(s: CardState): EndScreen | null {
  return s.kind === "ended" ? s.screen : null;
}

/** The keys of #status's sentences (shell/strings.ts), the first an end screen's title. */
type StatusLineKey =
  | "loading"
  | "offline"
  | "failing"
  | "netLine"
  | "unloadable"
  | "gone"
  | "goneAsk"
  | "session"
  | "sessionLine"
  | "notShared";

/**
 * The sentences of #status, as keys; null hides it: a live card, and a card that once had `welcome` and is offline
 * (the toast says it, netToast). "Session ended" and "No connection" add the line under the title (9.15 item 11). A
 * link holder's "This link doesn't work" also says whom to ask; the owner has no one to ask.
 */
export function statusKeys(s: CardState, holder: Holder): readonly StatusLineKey[] | null {
  switch (s.kind) {
    case "live":
      return null;
    case "offline":
      return s.level === null ? ["offline"] : null;
    case "connecting":
      return ["loading"];
    case "failing":
      return ["failing", "netLine"];
    case "unloadable":
      return ["unloadable"];
    case "ended":
      if (s.screen === "session") return ["session", "sessionLine"];
      if (s.screen === "member") return ["notShared"];
      return holder === "link" ? ["gone", "goneAsk"] : ["gone"];
  }
}

/**
 * The connection's toast for the card on screen: "Offline" while a card that once had `welcome` is down, "Back
 * online" once when the same card's socket comes back (`was`, the state before; null after a swap, which never
 * says it), else nothing.
 */
export function netToast(was: CardState | null, s: CardState): "offline" | "online" | null {
  if (s.kind === "offline" && s.level !== null) return "offline";
  return s.kind === "live" && was?.kind === "offline" && was.level !== null ? "online" : null;
}

/**
 * The owner may share the card: its last `welcome` said `owner`, it holds its own owner token (through another card
 * the server refuses the link operations), and it has not ended. Stable across live and offline.
 */
export function canShare(s: CardState, holder: Holder): boolean {
  return holder === "owner" && levelOf(s) === "owner";
}
