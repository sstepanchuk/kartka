// share.js: the owner's share panel, loaded by shell.js on the first tap of the chain button (share/trigger.ts). One
// <dialog> and two presentations (owner's choices of 2026-12-24: swipe А «Як в iOS», pc А «Поповер від кнопки»),
// chosen at each open by the main pointer:
// - touch (pointer: coarse): a modal sheet from the top, full width, over its scrim. It slides down; it follows the
//   finger (ui/sheet-drag.ts: two detents; a swipe up closes it); a tap on the scrim, × and Esc close it, and Esc or
//   the system's Back (the dialog's `cancel`) first steps back a screen. showModal() makes the card inert and keeps
//   Tab inside. The exit is a class and the panel's own `transitionend` (Safari has no `overlay` for a pure-CSS exit),
//   with a fallback timer.
// - a mouse or a trackpad: a 400 px popover under the chain button (ui/popover.ts), not modal: the card stays visible
//   and scrolls. Esc, a press outside, the focus leaving it, × and a second tap on the chain button close it, from any
//   screen (pc А's keyboard).
// Inside: the head (Back, the title), the content (view/state.ts, built at each open), × and a polite live region.
// The focus goes in, and back to the chain button. The panel's words come as the chrome's do (shell/locale.ts
// fetchTable): in the chrome's language, when it is one of the 15, `/s-<code>.<hash>.json`, asked once more when the
// browser comes online after a network error, and asked when the chrome's own table comes late. The first open waits
// for them (and for share.css) at most CSS_WAIT_MS; a file that comes later applies from the next open. Without it the
// panel is English. The look is share.css; no style is written here.

import { SHARE_LOCALE_HASH, SHARE_LOCALE_VERSION } from "../generated/share-locale.gen.ts";
import { fetchTable } from "../shell/locale.ts";
import { popover } from "../ui/popover.ts";
import { sheetDrag } from "../ui/sheet-drag.ts";
import type { ShareCard, ShareHost, SharePanel } from "./host.ts";
import { linksApi } from "./links.ts";
import { copyLink, sendLink, type SendEnv } from "./send.ts";
import type { MountContent, ShareCtx, ShareView } from "./types.ts";
import { icon } from "./view/dom.ts";
import { panelState } from "./view/state.ts";
import { fits, SHARE_EN, SHARE_ENGLISH, shareText, type ShareTable } from "./words.ts";

/** The exit's fallback, ms: longer than any exit of share.css. */
export const CLOSE_MAX_MS = 450;
/** The first open waits this long for share.css at most, then opens anyway, ms. */
export const CSS_WAIT_MS = 1000;

/** The stylesheet is in (or failed, or CSS_WAIT_MS passed). */
export function sheetReady(link: HTMLLinkElement): Promise<void> {
  return new Promise((resolve) => {
    if (link.sheet !== null) return resolve();
    link.addEventListener("load", () => resolve());
    link.addEventListener("error", () => resolve());
    setTimeout(resolve, CSS_WAIT_MS);
  });
}

/** The served file of the panel's words in a language (scripts/build/build.ts). */
export function wordsPath(code: string): string {
  return `/s-${code}.${SHARE_LOCALE_HASH}.json`;
}

/**
 * A served words file `{"v", "s": [the words in the order of SHARE_EN]}` as a table; null for another version or
 * shape, or a word without the English slots (then the panel stays English).
 */
export function decodeWords(data: unknown): ShareTable | null {
  if (typeof data !== "object" || data === null) return null;
  const { v, s } = data as { v?: unknown; s?: unknown };
  const keys = Object.keys(SHARE_EN) as (keyof typeof SHARE_EN)[];
  if (v !== SHARE_LOCALE_VERSION || !Array.isArray(s) || s.length !== keys.length) return null;
  const out: Record<string, unknown> = {};
  for (const [i, k] of keys.entries()) {
    if (!fits(s[i], SHARE_EN[k])) return null;
    out[k] = s[i];
  }
  return out as ShareTable;
}

/** Builds the panel once (hidden) at the end of `body`; `open` shows it. */
export function mount(host: ShareHost, content: MountContent = panelState): SharePanel {
  const { doc, strings } = host;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string): HTMLElementTagNameMap[K] => {
    const e = doc.createElement(tag);
    e.className = cls;
    return e;
  };
  const dlg = make("dialog", "sheet");
  dlg.setAttribute("translate", "no");
  dlg.setAttribute("aria-labelledby", "share-title");
  const scrim = make("div", "sheet-scrim");
  const panel = make("div", "sheet-in");
  const head = make("header", "sheet-head");
  const back = make("button", "sheet-back");
  back.type = "button";
  back.hidden = true;
  back.append(icon(doc, "back", "su-i"));
  const title = make("h2", "sheet-title");
  title.id = "share-title";
  title.tabIndex = -1;
  const body = make("div", "sheet-body");
  // The close is the last stop of Tab (pc А), drawn in the head's corner, where the chain button is.
  const x = make("button", "sheet-x");
  x.type = "button";
  x.append(icon(doc, "x", "su-i"));
  const live = make("p", "sp-sr");
  live.setAttribute("role", "status");
  live.setAttribute("aria-live", "polite");
  // The grab bar, at the sheet's bottom edge: touch only (ui.css), and not read aloud (×, Esc and the scrim close).
  const grab = make("div", "ui-grab");
  grab.setAttribute("aria-hidden", "true");
  head.append(back, title);
  panel.append(head, body, x, live, grab);
  dlg.append(scrim, panel);
  doc.body.append(dlg);

  // The panel's words in the chrome's language: asked once per language, now and whenever the chrome's words change
  // (its table came late); English while they come, or if they fail. The first open waits for them (wordsIn).
  let text = SHARE_ENGLISH;
  let asked = "en";
  let wordsIn = (): void => {};
  const words = new Promise<void>((resolve) => {
    wordsIn = resolve;
    setTimeout(resolve, CSS_WAIT_MS);
  });
  const online = (f: () => void): void => doc.defaultView?.addEventListener("online", () => f(), { once: true });
  const load = (): void => {
    const { tag } = strings;
    const code = tag.split("-")[0]?.toLowerCase() ?? "en";
    if (code === asked) return void (code === "en" && strings.settled && wordsIn());
    asked = code;
    fetchTable({ fetch: host.fetch, online }, wordsPath(code), decodeWords, (t) => {
      if (t !== null && asked === code) text = shareText(tag, t);
      wordsIn();
    });
  };
  load();
  strings.on(load);

  /** closed, open (in or coming in), closing (going out; still open for the shell's Esc). */
  let state: "closed" | "open" | "closing" = "closed";
  /** This open's presentation: the popover (true) or the sheet. */
  let pc = false;
  let ready = false;
  const styled = Promise.all([sheetReady(host.sheet), words]).then(() => {
    ready = true;
  });
  let view: ShareView | null = null;
  let toBack: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  /** Closed now: the state, the content, the gesture, the popover's place. Once per close, whichever way it closed. */
  const cleanup = (): void => {
    if (state === "closed") return;
    clearTimeout(timer);
    state = "closed";
    dlg.classList.remove("in");
    drag.reset();
    // The next open may be the sheet (a touch screen beside a mouse): it must not keep the popover's left and top.
    pop.reset();
    const v = view;
    view = null;
    toBack = null;
    v?.unmount();
    body.replaceChildren();
    live.textContent = "";
  };
  // The `close` event comes a task or a frame later (Chromium), so the exit cleans up at once. The focus goes back to
  // the chain button from the sheet (WebKit before 27.3 does not give it back by itself), and from the popover only
  // when it was still inside (a press outside leaves it where the person put it).
  const finish = (): void => {
    if (!pc || dlg.contains(doc.activeElement)) host.trigger.focus();
    if (dlg.open) dlg.close();
    cleanup();
  };
  const hide = (): void => {
    if (state !== "open") return;
    state = "closing";
    dlg.classList.remove("in");
    if (pc) pop.close();
    timer = setTimeout(finish, CLOSE_MAX_MS);
  };

  // Touch: the sheet follows the finger while it is open; a swipe that closed it has it out of sight already.
  const drag = sheetDrag({
    edge: "top",
    sheet: panel,
    scroller: body,
    scrim,
    active: () => state === "open" && !pc,
    close: () => finish(),
  });
  // A mouse: the popover under the chain button; it closed by itself (Esc, a press or the focus outside).
  const pop = popover({ panel: dlg, anchor: host.trigger, onClose: () => hide() });

  // The browser's own close too (a second Esc in Chromium closes without a cancel that waits). A late event of an
  // earlier close finds the panel open again and leaves it.
  dlg.addEventListener("close", () => {
    if (!dlg.open) cleanup();
  });
  // Esc or the system's Back on the sheet: a screen back, else the sheet goes (it slides out itself).
  dlg.addEventListener("cancel", (e) => {
    e.preventDefault();
    if (view?.back() !== true) hide();
  });
  // A tap on the scrim: pressed and released there (a drag out of the panel, as a text selection, is not one).
  let down: EventTarget | null = null;
  dlg.addEventListener("pointerdown", (e) => {
    down = e.target;
  });
  scrim.addEventListener("click", () => {
    if (down === null || down === scrim) hide();
    down = null;
  });
  x.addEventListener("click", hide);
  back.addEventListener("click", () => toBack?.());
  dlg.addEventListener("transitionend", (e) => {
    if ((e.target === panel || e.target === dlg) && e.propertyName === "opacity" && state === "closing") finish();
  });

  const ctxOf = (card: ShareCard): ShareCtx => {
    const env = (field: HTMLInputElement | null): SendEnv => ({
      doc,
      nav: doc.defaultView?.navigator ?? {},
      page: doc.location?.href ?? "",
      field,
    });
    return {
      ui: { ...text, doc },
      pc,
      card,
      links: linksApi(host.fetch, card.path),
      copy: (url, field) => copyLink(url, env(field)),
      send: typeof doc.defaultView?.navigator.share === "function" ? (url, field) => sendLink(url, env(field)) : null,
      say: (words) => {
        live.textContent = words;
      },
      signIn: () => host.signIn(),
      close: hide,
      head: (words, b) => {
        title.textContent = words;
        back.hidden = b === null;
        toBack = b;
      },
    };
  };

  const panelApi: SharePanel = {
    open() {
      if (!ready) return void styled.then(() => panelApi.open());
      if (state === "open") return;
      clearTimeout(timer);
      if (state === "closing") {
        // Tapped again while it went out: it comes back from where it is.
        state = "open";
        dlg.classList.add("in");
        if (pc) pop.open();
        return;
      }
      const card = host.card();
      if (card === null) return;
      pc = doc.defaultView?.matchMedia("(pointer: coarse)").matches !== true;
      dlg.classList.toggle("ui-pop", pc);
      x.setAttribute("aria-label", strings.t("close"));
      back.setAttribute("aria-label", text.t("shareBack"));
      view = content(body, ctxOf(card));
      state = "open";
      if (pc) {
        dlg.show();
        pop.open();
      } else {
        dlg.showModal();
        // The start pose is laid out before the class comes, so the slide runs (no @starting-style on iOS 16).
        void panel.getBoundingClientRect();
        dlg.classList.add("in");
      }
      (view.focus() ?? x).focus();
    },
    close: hide,
    // Open, coming in or going out: the shell's Esc stays away. False at once after the close ends.
    isOpen: () => dlg.open,
  };
  return panelApi;
}
