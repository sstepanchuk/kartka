// #status (client/hooks.ts StatusView): the card's state in words, and its end screens (ARCHITECTURE 9.15 item 11).
// Text goes in with textContent only; nothing from the network, the URL or the bridge is ever parsed as markup (10.2
// rule 1). It words its keys through `Strings` (locale.ts, 9.15): English by default, and again in the phone's language
// when its table comes in. The chrome carries `translate="no"`: it is in the phone's language already, and the card
// stays translatable (Q5 a).

import { dataState, endScreen, statusKeys } from "../../client/card-state.ts";
import type { StatusView } from "../../client/hooks.ts";
import { openPath } from "../../paths.ts";
import { ENGLISH, type Strings } from "../locale.ts";

/**
 * #status (client/hooks.ts StatusView). Hidden when the card's state has no words (card-state.ts `statusKeys`: a live
 * card, or "Offline" that the toast says). Else the words of its keys in the language of `s`, one span per sentence
 * (the first is the title). `root` (`<html>`) gets `data-state` at once (`dataState`); the words wait until `s`
 * settles (at most LOCALE_WAIT_MS) and come again when a table comes in. The stylesheet draws it by `data-state`: an
 * end screen (`link`, `net`, `session`, 9.15 item 11) fills the page; any other state is for screen readers only, and
 * the loader shows. An end screen has at most one button: the owner's "Sign in again" on `session` (with an `action`,
 * decision 118), "Open as member" on the owner's `member` end (the card's own `/open/<id>`, with an `open`), or "Try
 * again" on "No connection" (with a `retry`). The same words again build nothing, so a retry that fails again does not
 * replay the screen's entrance. While "Try again" is on screen, the R key does what it does (PC А): the button names
 * the key (`aria-keyshortcuts`), and a `<small>` after it says so ("or press R", the key in a `<kbd>` where the words
 * put `{key}`), which the stylesheet shows only on a PC window.
 */
export function statusView(
  el: HTMLElement,
  opts: {
    action?: () => void;
    open?: (path: string) => void;
    retry?: () => void;
    root?: Element;
    strings?: Strings;
  } = {},
): StatusView {
  const s = opts.strings ?? ENGLISH;
  const doc = el.ownerDocument;
  let last: Parameters<StatusView> | null = null;
  let drawn = "";
  let key: (() => void) | null = null;
  // R as typed, or the R key of a layout with no Latin letters; never with Ctrl, Alt or Meta (Ctrl+R and Cmd+R reload),
  // held, composing, taken by another handler, typed into a field, or in a dialog (the share sheet over the screen).
  doc.addEventListener("keydown", (e) => {
    if (key === null || e.defaultPrevented || e.repeat || e.isComposing || e.ctrlKey || e.altKey || e.metaKey) return;
    if (!/^r$/i.test(e.key) && (e.code !== "KeyR" || /^[a-z]$/i.test(e.key))) return;
    if ((e.target as Element).closest("dialog,input,textarea,select,[contenteditable]") !== null) return;
    e.preventDefault();
    key();
  });
  const render = (): void => {
    if (last === null || !s.settled) return;
    const [state, card] = last;
    const line = statusKeys(state, card.holder);
    const screen = endScreen(state);
    const { open } = opts;
    const act =
      screen === "session"
        ? opts.action && (["signIn", opts.action] as const)
        : screen === "member"
          ? open && card.id !== null && (["openAsMember", () => open(openPath(card.id!))] as const)
          : state.kind === "failing"
            ? opts.retry && (["retry", opts.retry] as const)
            : null;
    key = act && act[0] === "retry" ? act[1] : null;
    const words = line === null ? [] : line.map((k) => s.t(k));
    if (act) words.push(s.t(act[0]));
    if (key !== null) words.push(s.t("orPress"));
    const now = words.join("\n");
    if (now === drawn) return;
    drawn = now;
    if (line === null) {
      el.textContent = "";
      return;
    }
    // Japanese and Chinese put no space after a sentence: its full stop "。" holds the space.
    const gap = /^(?:ja|zh)/.test(s.tag) ? "" : " ";
    el.replaceChildren();
    for (const [i, w] of line.entries()) {
      const span = doc.createElement("span");
      span.textContent = s.t(w);
      el.append(...(i > 0 ? [gap] : []), span);
    }
    if (!act) return;
    const b = doc.createElement("button");
    b.type = "button";
    b.textContent = s.t(act[0]);
    b.addEventListener("click", () => act[1]());
    el.append(" ", b);
    if (key === null) return;
    b.setAttribute("aria-keyshortcuts", "R");
    const hint = doc.createElement("small");
    const k = doc.createElement("kbd");
    k.textContent = "R";
    // The build holds every language to English's one {key} (build-lib.ts), so the words split in two.
    const [before, after] = s.t("orPress").split("{key}") as [string, string];
    hint.append(before, k, after);
    el.append(" ", hint);
  };
  s.on(render);
  return (state, card) => {
    last = [state, card];
    opts.root?.setAttribute("data-state", dataState(state));
    el.hidden = statusKeys(state, card.holder) === null;
    render();
  };
}
