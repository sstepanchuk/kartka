// The card's frame (ARCHITECTURE 9.1 step 4, 9.7 step 6, 9.12): the sandboxed iframe of the agent's page, the wait of
// a new frame on top of the old one, the top's user activation and `link.open`. Used by the link shell and the chat
// viewer.

/**
 * The frame of the agent's page, the one sandbox rule of both hosts: scripts and form events only, no same-origin, no
 * popups, no referrer (9.1 step 4, 9.7 step 6). The caller then sets the source, `src` by link or `srcdoc` in chat,
 * and attaches the frame after that, so the page never exists without the sandbox. `title` is what a screen reader
 * says for the frame.
 */
export function sandboxedFrame(doc: Document, title: string): HTMLIFrameElement {
  const frame = doc.createElement("iframe");
  frame.setAttribute("sandbox", "allow-scripts allow-forms");
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.title = title;
  frame.className = "frame";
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
