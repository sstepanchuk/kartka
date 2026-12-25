// The frozen rules of private methods (CODEMAP 8, the oracles). The outbox's join rule (`Shell.#enqueue` in
// client/shell.ts), the deck's switch gate (`Deck.#onGo` in shell/deck.ts) and the chat viewer's go gate (`Viewer.#go`
// in viewer/app.ts) live inside classes, so vendor.ts cannot copy them as functions. Each is written here once, as a
// pure model of the code at 7b6c3a4 (frozen/SOURCE.json), over the frozen copies of what it calls (coalesce, PushGate,
// cardToken, addressOf). rules.test.ts drives the real classes through seeded event sequences and checks them against
// these models, so a model that stops matching the code it froze fails there. A rewrite (S2's outbox, U6's deck
// lifecycle, U7) keeps the same answers. Never edit a model to follow new code: a change of rule is an approved item.

import { addressOf, cardToken } from "./frozen/apps/shell/src/paths.ts";
import { PushGate } from "./frozen/apps/shell/src/shell/nav.ts";
import { NAV_GATE } from "./frozen/packages/proto/src/bridge.ts";
import { WRITE_COALESCE_MS, type WriteOp } from "./frozen/packages/proto/src/data.ts";
import { coalesce } from "./frozen/packages/proto/src/query.ts";

// ---------------------------------------------------------------------------------------------------------
// The outbox (5.4): which page writes leave as one `write` frame

type Held = { ops: WriteOp[]; holdUntil: number | null };

/**
 * `#enqueue`: a one-op set or update without ifVersion, on a visible tab, waits WRITE_COALESCE_MS; a later such write
 * joins the outbox's last entry while that entry still waits, if `coalesce` gives one op for the two. Any other write
 * goes at once and ends every wait before it. `hidden()` is `onVisibilityChange` on a hidden tab: every wait ends.
 * A sent entry's wait has ended too (it leaves only once `now` reaches its holdUntil), so sending needs no model.
 */
export class OutboxRule {
  readonly entries: Held[] = [];
  /** What the last enqueue did (for the test's floors). */
  did: "joined" | "held" | "queued" | "cut" = "queued";

  enqueue(ops: WriteOp[], now: number, visible: boolean): void {
    const op = ops.length === 1 ? ops[0] : undefined;
    const holds = op !== undefined && op.ifVersion === undefined && op.op !== "delete" && visible;
    if (op !== undefined && holds) {
      const last = this.entries.at(-1);
      if (last !== undefined && last.holdUntil !== null && now < last.holdUntil) {
        const joined = coalesce(last.ops[0]!, op);
        if (joined !== null) {
          last.ops = [joined];
          this.did = "joined";
          return;
        }
      }
    } else {
      this.did = this.entries.some((w) => w.holdUntil !== null && now < w.holdUntil) ? "cut" : "queued";
      for (const w of this.entries) w.holdUntil = null;
    }
    if (holds) this.did = "held";
    this.entries.push({ ops, holdUntil: holds ? now + WRITE_COALESCE_MS : null });
  }

  hidden(): void {
    for (const w of this.entries) w.holdUntil = null;
  }

  /** The `write` frames, in order: each entry's ops. */
  frames(): WriteOp[][] {
    return this.entries.map((e) => e.ops);
  }
}

// ---------------------------------------------------------------------------------------------------------
// The deck's switch gate (9.13 item 8)

type Card = { id: string; token: string };
/** nav.go's params as the bridge checked them (plain strings here: the frozen and the live id brands differ). */
type Go = { id: string; row?: string; title?: string };

/**
 * `#onGo(from, p)`: nothing unless `from` is the card on screen, no card is opening, and the document is visible; at
 * most one request per NAV_GATE.gapMs (a refused one does not count); the target needs a token through the root
 * (`cardToken`) and an address (`addressOf`); then the deck's own PushGate (a tap, and the burst) decides. A switch
 * that passes opens the card (its `makeCard`) and counts in the gap.
 */
export class DeckGoRule {
  /** Why the last call opened nothing (for the test's floors), or null. */
  refused: "screen" | "opening" | "hidden" | "gap" | "token" | "gate" | null = null;
  #lastGo = -Infinity;
  readonly #gate: PushGate;
  readonly #clock: () => number;

  constructor(clock: () => number, activation: () => boolean) {
    this.#clock = clock;
    this.#gate = new PushGate(clock, activation);
  }

  /** Whether this nav.go opens a card: the token and the address it opens with, or null. */
  go(
    from: Card,
    onScreen: boolean,
    opening: boolean,
    visible: boolean,
    p: Go,
  ): { id: string; token: string; path: string } | null {
    this.refused = !onScreen ? "screen" : opening ? "opening" : !visible ? "hidden" : null;
    if (this.refused !== null) return null;
    const now = this.#clock();
    if (now - this.#lastGo <= NAV_GATE.gapMs) return ((this.refused = "gap"), null);
    const token = cardToken(from as never, p.id as never);
    const path = token === null ? null : addressOf(p.id as never, token);
    if (token === null || path === null) return ((this.refused = "token"), null);
    if (!this.#gate.allow()) return ((this.refused = "gate"), null);
    this.#lastGo = now;
    return { id: p.id, token, path };
  }
}

// ---------------------------------------------------------------------------------------------------------
// The chat viewer's go gate (9.13 item 9)

/**
 * `#go(p)`: nothing while a request waits for its answer, while the card is not visible, within NAV_GATE.gapMs of the
 * last request that went, or when the viewer's PushGate (made at the first call, with the viewer's activation)
 * refuses. Otherwise one `ui/open-link` with `/open/<id>` and `#<row>`, and the request waits until it settles.
 */
export class ViewerGoRule {
  /** Why the last call asked nothing (for the test's floors), or null. */
  refused: "wait" | "hidden" | "gap" | "gate" | null = null;
  #lastGo = -Infinity;
  #wait = false;
  #gate: PushGate | null = null;
  readonly #clock: () => number;
  readonly #activation: () => boolean;

  constructor(clock: () => number, activation: () => boolean) {
    this.#clock = clock;
    this.#activation = activation;
  }

  /** The URL path and fragment that this nav.go asks the host to open, or null. */
  go(visible: boolean, p: Go, openUrl: (id: string) => string): string | null {
    this.#gate ??= new PushGate(this.#clock, this.#activation);
    const t = this.#clock();
    // In the order of the code's ||: the gate's allow() runs (and counts) only when all before it passed.
    this.refused = this.#wait
      ? "wait"
      : !visible
        ? "hidden"
        : t - this.#lastGo <= NAV_GATE.gapMs
          ? "gap"
          : !this.#gate.allow()
            ? "gate"
            : null;
    if (this.refused !== null) return null;
    this.#lastGo = t;
    this.#wait = true;
    return openUrl(p.id) + (p.row === undefined ? "" : `#${p.row}`);
  }

  /** The host answered (or the request failed or timed out). */
  settled(): void {
    this.#wait = false;
  }
}
