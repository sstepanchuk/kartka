// The back pill between cards (ARCHITECTURE 9.13 item 5, decision 121).
// Text goes in with textContent only; nothing from the network, the URL or the bridge is ever parsed as markup (10.2
// rule 1). It words its keys through `Strings` (locale.ts, 9.15): English by default, and again in the phone's language
// when its table comes in. The chrome carries `translate="no"`: it is in the phone's language already, and the card
// stays translatable (Q5 a).

import { cleanLabel, type PillAsk } from "../deck.ts";
import { ENGLISH, type Strings } from "../locale.ts";
import { FOLD_MS } from "../timing.ts";

/** The pill's label is cut to this many characters, with "…". */
export const PILL_LABEL_MAX = 40;
/** The pill's `aria-label` holds the label up to this many characters, with "…". */
const PILL_ARIA_MAX = 64;

/** `label` cut to `max` characters (code points), the last one "…". */
function cut(label: string, max: number): string {
  const c = [...label];
  return c.length > max ? `${c.slice(0, max - 1).join("")}…` : label;
}

/**
 * The pill's words: the label (deck.ts `cleanLabel`) cut to PILL_LABEL_MAX characters with "…", or "Back" for "". The
 * chevron is drawn.
 */
function pillText(label: string, s: Strings = ENGLISH): string {
  const l = cleanLabel(label);
  return l === "" ? s.t("back") : cut(l, PILL_LABEL_MAX);
}

/** The room the pill takes at the top of a card, CSS px: 8 above it, its 36 and 8 under it (`--kartka-top`). */
export const BACK_TOP = 52;

/**
 * The back pill between cards (9.13 item 5; decision 121: Г, folding as Б «Ховається під шеврон»):
 * `<nav id="back" class="back">`, first in the stage, floating at its top-left over the card (no layout moves), with
 * one button "‹ <previous card>". After FOLD_MS it folds (class `fold`): the label slides left under the chevron and
 * the width closes to a 36 px circle. A tap on the circle, a mouse over it or the keyboard focus unfolds it (class
 * `unfold`); a tap on the open pill goes back. Only the keyboard's focus unfolds it (`:focus-visible`), so the focus
 * that a tap gives (Chrome) never makes a tap on the circle go back. The label is the previous page's title: text,
 * never translated, without the characters of deck.ts LABEL_BAD_RE; the button's `aria-label` holds it up to
 * PILL_ARIA_MAX characters. Null hides the pill.
 *
 * Each show with `ask` (decision 121, «Розумна»): the pill lays out open but unseen (class `wait`), and `ask` gets its
 * rectangle (its offsets in the stage, whose top-left is the frame's). Free: it shows open and folds after FOLD_MS,
 * as above. Busy, or no answer: it shows already folded (`fold born`: no fold motion), and a tap opens it.
 */
export function backPill(
  doc: Document,
  stage: Element,
  onBack: () => void,
  s: Strings = ENGLISH,
  timer: (f: () => void, ms: number) => unknown = (f, ms) => setTimeout(f, ms),
): (label: string | null, ask?: PillAsk) => void {
  const pill = doc.createElement("nav");
  pill.id = "back";
  pill.className = "back";
  pill.setAttribute("translate", "no");
  pill.hidden = true;
  const button = doc.createElement("button");
  button.type = "button";
  const clip = doc.createElement("span");
  const text = doc.createElement("span");
  clip.append(text);
  button.append(clip);
  pill.append(button);
  stage.prepend(pill);
  let last: string | null = null;
  let run = 0;
  let hover = false;
  let key = false;
  const folded = (): boolean => pill.classList.contains("fold");
  const fold = (r: number): unknown =>
    !hover && !key && timer(() => r === run && last !== null && (pill.className = "back fold"), FOLD_MS);
  const open = (): void => {
    const r = ++run;
    if (folded()) pill.className = "back unfold";
    fold(r);
  };
  /** The answer for show `r`: open, or folded with no motion (styles flushed while it is unseen). */
  const land = (r: number, busy: boolean): void => {
    if (r !== run) return;
    if (!busy) {
      pill.className = "back";
      fold(r);
      return;
    }
    pill.className = "back wait fold";
    void button.offsetWidth;
    pill.className = "back fold born";
  };
  button.addEventListener("click", () => (folded() ? open() : onBack()));
  const mouse = (on: boolean) => (e: PointerEvent) => {
    if (e.pointerType !== "mouse") return;
    hover = on;
    open();
  };
  button.addEventListener("pointerenter", mouse(true));
  button.addEventListener("pointerleave", mouse(false));
  button.addEventListener("focus", () => {
    try {
      key = button.matches(":focus-visible");
    } catch {
      key = false;
    }
    if (key) open();
  });
  button.addEventListener("blur", () => {
    if (!key) return;
    key = false;
    open();
  });
  const render = (): void => {
    const label = last;
    pill.hidden = label === null;
    text.textContent = pillText(label ?? "", s);
    const l = cleanLabel(label ?? "");
    button.setAttribute("aria-label", l ? s.t("backTo", { title: cut(l, PILL_ARIA_MAX) }) : s.t("back"));
  };
  s.on(render);
  return (label, ask) => {
    last = label;
    render();
    const r = ++run;
    pill.className = label === null ? "back" : "back wait";
    if (label === null) return;
    if (ask === undefined) return land(r, false);
    ask({ x: pill.offsetLeft, y: pill.offsetTop, w: button.offsetWidth, h: button.offsetHeight }, (busy) =>
      land(r, busy !== false),
    );
  };
}
