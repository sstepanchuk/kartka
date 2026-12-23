// DOM pieces of the shell: the status bar, the sandboxed frame and the page's configuration, and between cards
// (9.13) each card's box, the back bar and the note line. Text goes in with textContent only; nothing from the
// network, the URL or the bridge is ever parsed as markup (10.2 rule 1).

import { ORIGIN } from "@kartka/core/hosts";
import type { ArtifactId } from "@kartka/proto/ids";
import { socketPath } from "../paths.ts";
import type { FrameHandle, MountOptions } from "./app.ts";
import { BAR_LABEL_MAX, DECK_TEXT, type DeckNote } from "./deck.ts";

/** Optional `<meta name="kartka-content-origin" content="http://localhost:8788">` for local dev. */
export const CONTENT_ORIGIN_META = "kartka-content-origin";

/** u.kartka's origin: the meta tag when it holds a bare http(s) origin, else production. */
export function readContentBase(doc: Document): string {
  const value = doc.querySelector(`meta[name="${CONTENT_ORIGIN_META}"]`)?.getAttribute("content") ?? "";
  if (value === "") return ORIGIN.content;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && value.replace(/\/$/, "") === url.origin) {
      return url.origin;
    }
  } catch {
    // Fall through to production.
  }
  return ORIGIN.content;
}

/** Same host as the shell, so `wrangler dev` on localhost needs no setting. */
export function socketUrl(loc: Pick<Location, "protocol" | "host">, id: ArtifactId): string {
  return `${loc.protocol === "http:" ? "ws:" : "wss:"}//${loc.host}${socketPath(id)}`;
}

/** The agent's page: scripts and form events only, no same-origin, no popups, no referrer (9.1 step 4). */
export function createFrame(doc: Document, src: string, name = ""): HTMLIFrameElement {
  const frame = doc.createElement("iframe");
  // Set before src: the name is the new browsing context's window.name from its first script on.
  if (name !== "") frame.name = name;
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = "Artifact";
  frame.className = "frame";
  frame.src = src;
  return frame;
}

/** Whether the focus is in a frame of `container` other than `frame`. */
function focusIn(doc: Document, container: Element, frame: HTMLIFrameElement): boolean {
  const f = doc.activeElement;
  return f instanceof HTMLIFrameElement && f !== frame && container.contains(f);
}

/**
 * Call before `frame` goes into `container`. With `wait` (9.12) the frame lies on top, invisible (class `wait`:
 * opacity 0, so it still lays out and paints), `inert` and `aria-hidden`, and the frames under it go inert. The
 * returned `reveal` undoes that and gives the frame the focus if an old one had it. Used by the link shell and the
 * chat viewer.
 */
export function waitingFrame(doc: Document, container: Element, frame: HTMLIFrameElement, wait: boolean): () => void {
  if (!wait) return () => {};
  const hadFocus = focusIn(doc, container, frame);
  for (const old of container.querySelectorAll("iframe")) old.setAttribute("inert", "");
  frame.classList.add("wait");
  frame.setAttribute("inert", "");
  frame.setAttribute("aria-hidden", "true");
  let waiting = true;
  return () => {
    if (!waiting) return;
    waiting = false;
    const focus = hadFocus || focusIn(doc, container, frame);
    frame.classList.remove("wait");
    frame.removeAttribute("inert");
    frame.removeAttribute("aria-hidden");
    if (focus) frame.focus();
  };
}

/** `container`: the card's box (9.13 item 4), where its frames live for its whole life. */
export function domFrameHost(doc: Document, container: HTMLElement): (src: string, name: string, opts?: MountOptions) => FrameHandle {
  return (src, name, opts) => {
    const frame = createFrame(doc, src, name);
    const reveal = waitingFrame(doc, container, frame, opts?.wait === true);
    container.append(frame);
    doc.body.classList.add("has-frame");
    return {
      get window() {
        return frame.contentWindow;
      },
      remove() {
        frame.remove();
        // Another card's box may still hold a frame.
        if (doc.querySelector("iframe") === null) doc.body.classList.remove("has-frame");
      },
      reveal,
    };
  };
}

/** navigator.userActivation.isActive of `win` (9.12 "The gate"): false where the API is missing. */
export function browserActivation(win: Window): () => boolean {
  return () => {
    const ua = (win.navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    return ua?.isActive === true;
  };
}

/** `link.open`: a new browsing context that gets neither a handle to the shell nor a referrer (10.1). */
export function openExternal(win: Pick<Window, "open">, url: string): void {
  win.open(url, "_blank", "noopener,noreferrer");
}

/** The status bar: hidden when there is nothing to say. */
export function statusView(el: HTMLElement): (text: string | null) => void {
  return (text) => {
    el.textContent = text ?? "";
    el.hidden = text === null;
  };
}

/** A card's box in the stage (`div.card`): the deck sets its classes (9.13 item 4). */
export function cardBox(doc: Document, stage: HTMLElement): HTMLElement {
  const box = doc.createElement("div");
  box.className = "card";
  stage.append(box);
  return box;
}

/** The bar's words: "‹ " and the label cut to BAR_LABEL_MAX characters with "…", or "‹ Back" for "". */
export function barText(label: string): string {
  const c = [...label];
  return `‹ ${label === "" ? DECK_TEXT.back : c.length > BAR_LABEL_MAX ? `${c.slice(0, BAR_LABEL_MAX - 1).join("")}…` : label}`;
}

/**
 * The bar between cards (9.13 item 5): `<nav id="back" class="back">` before `before`, with one button that only goes
 * back. The label is the previous page's title, so it goes in as text. Null hides the bar.
 */
export function backBar(doc: Document, before: Element, onBack: () => void): (label: string | null) => void {
  const bar = doc.createElement("nav");
  bar.id = "back";
  bar.className = "back";
  bar.hidden = true;
  const button = doc.createElement("button");
  button.type = "button";
  button.addEventListener("click", onBack);
  bar.append(button);
  before.before(bar);
  return (label) => {
    bar.hidden = label === null;
    button.textContent = barText(label ?? "");
    button.setAttribute("aria-label", label ? `Back to ${button.textContent.slice(2)}` : DECK_TEXT.back);
  };
}

/**
 * The note line (9.13 item 7): `<p id="note" class="note" role="status" aria-live="polite">`, the first child of the
 * stage. It lies over the top of the card on screen, so it never moves or resizes a frame. An optional button makes a
 * top navigation to its path (only "Open as member", to `/open/<id>`).
 */
export function noteView(doc: Document, stage: Element, assign: (path: string) => void): (n: DeckNote | null) => void {
  const p = doc.createElement("p");
  p.id = "note";
  p.className = "note";
  p.setAttribute("role", "status");
  p.setAttribute("aria-live", "polite");
  p.hidden = true;
  stage.prepend(p);
  return (n) => {
    p.hidden = n === null;
    p.textContent = n?.text ?? "";
    const a = n?.action;
    if (a === undefined) return;
    const b = doc.createElement("button");
    b.type = "button";
    b.textContent = a.label;
    b.addEventListener("click", () => assign(a.path));
    p.append(" ", b);
  };
}
