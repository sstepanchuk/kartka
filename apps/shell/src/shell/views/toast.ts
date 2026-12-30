// The toast and the line (ARCHITECTURE 9.13 item 7, decision 121): the one channel for short messages.
// Text goes in with textContent only; nothing from the network, the URL or the bridge is ever parsed as markup (10.2
// rule 1). It words its keys through `Strings` (locale.ts, 9.15): English by default, and again in the phone's language
// when its table comes in. The chrome carries `translate="no"`: it is in the phone's language already, and the card
// stays translatable (Q5 a).

import type { DeckNote, NetToast } from "../deck.ts";
import { ENGLISH, type Strings } from "../locale.ts";
import { LINE_MIN_MS, NOTE_ARM_MS, OFFLINE_MS, ONLINE_MS } from "../timing.ts";

/** The icon of each message (`data-icon`; the stylesheet draws it): wifi-off, check, link-off, rotate-cw. */
const ICON: Record<string, string> = {
  offline: "off",
  online: "on",
  cannotOpen: "again",
  copied: "on",
  copiedAt: "on",
  copiedStart: "on",
};

/**
 * The one channel for short messages (9.13 item 7): the toast `<div id="note" class="toast" role="status"
 * aria-live="polite">`, at the bottom centre over the card (the bottom left on a PC window: shell.css 8), so it never
 * moves or resizes a frame; and the line `<p id="line" class="line" role="status">`, 2 px at the top of the stage,
 * which the deck's `opening` turns on (for LINE_MIN_MS at least); its text "Opening…" is for screen readers only. Both
 * are the first children of the stage.
 *
 * One toast at a time: a note of the deck, else "Back online" (ONLINE_MS), else "Offline" (until the state changes, or
 * the person hides it with its close button). "Offline" shows only once the state has held OFFLINE_MS, and "Back online"
 * only after that: a socket that comes back at once says nothing. A new message takes the place of the one on screen; one under a note
 * waits and shows when the note goes, if it still holds. `hidden` is its state; the stylesheet animates the entry and
 * the exit. A note's button makes a top navigation to its path (only "Open as member", to `/open/<id>`), and works only
 * NOTE_ARM_MS after it shows (DECISIONS 116): a tap that the person aimed at the page under the toast does nothing. A
 * message takes the words of its time (it lives at most NOTE_ACTION_MS, or as long as the tab is offline).
 */
export function toastView(
  doc: Document,
  stage: Element,
  assign: (path: string) => void,
  timer: (f: () => void, ms: number) => unknown = (f, ms) => setTimeout(f, ms),
  s: Strings = ENGLISH,
): { note(n: DeckNote | null): void; net(n: NetToast): void } {
  const line = doc.createElement("p");
  line.id = "line";
  line.className = "line";
  line.setAttribute("role", "status");
  line.setAttribute("translate", "no");
  const t = doc.createElement("div");
  t.id = "note";
  t.className = "toast";
  t.setAttribute("role", "status");
  t.setAttribute("aria-live", "polite");
  t.setAttribute("aria-atomic", "true");
  t.setAttribute("translate", "no");
  t.hidden = true;
  stage.prepend(line, t);
  let note: DeckNote | null = null;
  let online = false;
  let offline = false;
  // The offline state has held OFFLINE_MS: the toast may say it, and "Back online" after it.
  let late = false;
  let hid = false;
  let shown: DeckNote | NetToast = null;
  let lineAt = 0;
  let lineRun = 0;
  let onlineRun = 0;
  let offRun = 0;
  const button = (cls: string, text: string): HTMLButtonElement => {
    const b = doc.createElement("button");
    b.type = "button";
    b.className = cls;
    b.textContent = text;
    t.append(b);
    return b;
  };
  const show = (): void => {
    const m = note ?? (online ? "online" : offline && late && !hid ? "offline" : null);
    if (m === shown) return;
    shown = m;
    t.hidden = m === null;
    // Hidden, it keeps its words while it fades out.
    if (m === null) return;
    const key = typeof m === "string" ? m : m.key;
    t.setAttribute("data-icon", ICON[key] ?? "no");
    const p = doc.createElement("p");
    const place = typeof m === "string" ? undefined : m.place;
    p.textContent = s.t(key, place === undefined ? undefined : { place });
    t.replaceChildren(p);
    const a = typeof m === "string" ? undefined : m.action;
    if (a !== undefined) {
      const b = button("act", s.t(a.key));
      b.disabled = true;
      timer(() => (b.disabled = false), NOTE_ARM_MS);
      b.addEventListener("click", () => {
        if (b.disabled) return;
        if ("path" in a) assign(a.path);
        else a.run();
      });
    }
    if (m === "offline") {
      const x = button("x", "");
      x.setAttribute("aria-label", s.t("hide"));
      x.addEventListener("click", () => {
        hid = true;
        show();
      });
    }
  };
  const lineOn = (on: boolean): void => {
    const run = ++lineRun;
    if (on) {
      if (lineAt === 0) lineAt = Date.now();
      line.className = "line on";
      line.textContent = s.t("opening");
      return;
    }
    if (lineAt === 0) return;
    const off = (): void => {
      if (run !== lineRun) return;
      lineAt = 0;
      line.className = "line";
      line.textContent = "";
    };
    const left = lineAt + LINE_MIN_MS - Date.now();
    if (left > 0) timer(off, left);
    else off();
  };
  return {
    note(n) {
      lineOn(n?.key === "opening");
      note = n?.key === "opening" ? null : n;
      show();
    },
    net(n) {
      const was = offline;
      offline = n === "offline";
      if (offline) {
        online = false;
        const run = was ? 0 : ++offRun;
        if (run > 0)
          timer(() => {
            if (run !== offRun) return;
            late = true;
            show();
          }, OFFLINE_MS);
      } else {
        offRun++;
        hid = false;
        if (n === "online" && late) {
          online = true;
          const run = ++onlineRun;
          timer(() => {
            if (run !== onlineRun) return;
            online = false;
            show();
          }, ONLINE_MS);
        }
        late = false;
      }
      show();
    },
  };
}
