// The viewer's own DOM (ARCHITECTURE 9.7): the card, the back bar (9.12), the stage for the page's frame, the loading
// line, the fade with the "Open fully" button, and the fallback card. Text only through textContent (10.2 rule 1).

export type Chrome = {
  card: HTMLDivElement;
  /** Above the stage while a view inside the card is open (9.12): one "‹" button that steps back. */
  bar: HTMLDivElement;
  back: HTMLButtonElement;
  stage: HTMLDivElement;
  line: HTMLDivElement;
  fade: HTMLDivElement;
  more: HTMLButtonElement;
  fallback: HTMLDivElement;
  title: HTMLParagraphElement;
  reason: HTMLParagraphElement;
  open: HTMLButtonElement;
};

export const LOADING = "Loading…";

function el<K extends keyof HTMLElementTagNameMap>(doc: Document, tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
  const e = doc.createElement(tag);
  e.className = cls;
  if (text !== "") e.textContent = text;
  return e;
}

export function buildChrome(doc: Document): Chrome {
  const card = el(doc, "div", "card");
  const bar = el(doc, "div", "bar");
  const back = el(doc, "button", "back", "‹");
  back.type = "button";
  back.setAttribute("aria-label", "Back");
  bar.append(back);
  bar.hidden = true;
  const stage = el(doc, "div", "stage");
  const line = el(doc, "div", "line", LOADING);
  line.setAttribute("role", "status");
  const fade = el(doc, "div", "fade");
  const more = el(doc, "button", "more");
  more.type = "button";
  fade.append(more);
  const fallback = el(doc, "div", "fallback");
  const text = el(doc, "div", "text");
  const title = el(doc, "p", "title");
  const reason = el(doc, "p", "reason");
  const open = el(doc, "button", "open", "Open");
  open.type = "button";
  text.append(title, reason);
  fallback.append(text, open);
  fade.hidden = true;
  fallback.hidden = true;
  card.append(bar, stage, line, fade, fallback);
  doc.body.append(card);
  return { card, bar, back, stage, line, fade, more, fallback, title, reason, open };
}

/**
 * The page's frame (9.7 step 6): an opaque origin with scripts and form events only, no referrer. The sandbox is set
 * before the document and before the frame is attached, so the page never exists without it.
 */
export function createDocFrame(doc: Document, srcdoc: string): HTMLIFrameElement {
  const frame = doc.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = "Artifact";
  frame.className = "frame";
  frame.srcdoc = srcdoc;
  return frame;
}
