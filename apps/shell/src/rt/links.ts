// The one link router (ARCHITECTURE 9.7, 9.12, 9.13 item 1): every click on a link of the page, and window.open,
// by the kind of link. The routes are not symmetric:
// - an outside link (an http(s) URL of another origin) goes to the shell as link.open, with any modifier and any
//   target, before the port and without nav: the sandbox has no allow-popups and must not navigate the top. The frame
//   never follows one natively (in the sandbox that is blocked or replaces the card): a click the page cancels opens
//   nothing, any other opens, even one whose propagation a page handler stopped (item B7), and a download link too
//   (the browser ignores `download` on another origin's URL, and the click would replace the card; probe case 39);
// - a `kartka:` link (another card) and a link that may stay in the card (a fragment of this document, another .html
//   file of the card) take only a plain click, and go to nav (nav.ts follow) once a port with nav is in. A kartka:
//   click that does not open the card does nothing: its native action is never useful.
// The listeners: on window in the capture phase first, for kartka: and outside links; then, on window in the bubble
// phase, every link that may stay in the card, after the page's own handlers on the link and on document (and after
// the photo viewer's click on document: an image that it opens is not followed).

import { isHttpUrl } from "@kartka/proto/guards";
import { NAV_LINK_RE } from "@kartka/proto/nav";

const LINKS = "a[href],area[href]";

/**
 * Installs the router. `open` sends link.open; `origin` is the frame's own (boot.ts; `location.origin` is "null" in
 * an opaque-origin sandbox); `follow` is nav's part of a plain click on a kartka: link or a link that may stay in the
 * card, true when nav refuses it. Returns a teardown.
 */
export function installLinks(
  open: (url: string) => void,
  origin: string,
  follow: (e: MouseEvent, a: Element, card: RegExpExecArray | null) => boolean | void,
): () => void {
  /** An absolute http(s) URL on another origin; same-origin links stay in the frame (other files of the page). */
  const outside = (href: string): string | null => {
    let u: URL;
    try {
      u = new URL(href, document.baseURI);
    } catch {
      return null;
    }
    return isHttpUrl(u.href) && u.origin !== origin ? u.href : null;
  };
  /** Cancels `e` now; from then on its `preventDefault` and `defaultPrevented` show only the page's own cancel. */
  const take = (e: Event): (() => boolean) => {
    e.preventDefault();
    let own = false;
    Object.defineProperties(e, {
      preventDefault: { value: () => void (own = true) },
      defaultPrevented: { get: () => own },
    });
    return () => own;
  };

  /**
   * An outside link's click, from the capture phase on window (B7). rt decides after the page's handlers where the
   * click stops: at window, or on the node whose handler stopped its propagation, as rt's listener on each node of the
   * path runs after the page's there and reads the click's own flags (a handler's `return false` included). A
   * stopImmediatePropagation leaves no listener after it: rt cancels then, and after the dispatch opens the link
   * unless the page called preventDefault after it. Not seen: a page's own capture listener on window that stops the
   * click (it runs before rt's listeners there), and a `return false` after a stopImmediatePropagation.
   */
  const onOutside = (e: MouseEvent, path: EventTarget[], a: Element): void => {
    const url = e.button ? null : outside(a.getAttribute("href")!);
    if (url === null) return;
    const off = new AbortController();
    const signal = off.signal;
    const end = (): void => {
      off.abort();
      if (!e.defaultPrevented) {
        e.preventDefault();
        open(url);
      }
    };
    for (const t of path)
      for (const capture of [true, false])
        t.addEventListener("click", () => e.cancelBubble && end(), { capture, signal });
    // At window, after the page's own handlers there.
    addEventListener("click", end, { signal });
    const stop = e.stopImmediatePropagation;
    e.stopImmediatePropagation = () => {
      stop.call(e);
      if (signal.aborted || e.defaultPrevented) return off.abort();
      off.abort();
      const own = take(e);
      setTimeout(() => own() || open(url));
    };
    setTimeout(() => off.abort());
  };

  /**
   * A `kartka:` click, caught in the capture phase. rt cancels it at once: a page handler may stop the event's
   * propagation, and then onClick never sees it. From then on the event's `preventDefault` and `defaultPrevented`
   * show only the page's own cancel. The link may be in an open shadow root (at window the event's target is then the
   * host).
   */
  /** The kartka: clicks that onCatch took, with their link, until onClick ran. */
  const held = new WeakMap<Event, Element>();
  const onCatch = (e: MouseEvent): void => {
    const path = e.composedPath();
    const a = path.find((t): t is Element => t instanceof Element && t.matches(LINKS));
    if (!a || e.button > 1) return;
    if (!NAV_LINK_RE.test(a.getAttribute("href")!.trim())) return onOutside(e, path, a);
    take(e);
    held.set(e, a);
    // The page stopped the propagation: onClick did not run, so it runs after the dispatch.
    setTimeout(() => held.has(e) && onClick(e));
  };
  /** `click`, and `auxclick` for the middle button; an outside link is onOutside's. */
  const onClick = (e: MouseEvent): void => {
    const a = held.get(e) ?? (e.target instanceof Element ? e.target.closest(LINKS) : null);
    held.delete(e);
    if (a === null || e.defaultPrevented || e.button > 1 || outside(a.getAttribute("href")!) !== null) return;
    // A link to another card (9.13 item 1): the raw attribute, trimmed, in the server's grammar; `target` ignored.
    const card = NAV_LINK_RE.exec(a.getAttribute("href")!.trim());
    if (
      e.button ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.altKey ||
      a.hasAttribute("download") ||
      (!card && !/^(_self)?$/i.test(a.getAttribute("target") ?? "")) ||
      follow(e, a, card)
    ) {
      // Natively a kartka: address never works: in the frame the shell's frame-src blocks it and the card becomes an
      // error page in a new entry; Cmd, Shift and the middle button open a new tab at the dead address (probe case
      // 24). So a kartka: click that does not open the card does nothing.
      if (card) e.preventDefault();
    }
  };

  const off = new AbortController();
  const signal = off.signal;
  // rt runs before the page's scripts, so these are the first listeners of their kind. Chromium runs the window's
  // listeners in that order (measured); capture also puts onCatch first in an engine that runs capture listeners
  // first.
  for (const t of ["click", "auxclick"]) {
    addEventListener(t, onCatch as EventListener, { capture: true, signal });
    addEventListener(t, onClick as EventListener, { signal });
  }
  const original = window.open;
  window.open = function (url?: string | URL, ...rest: [string?, string?]): WindowProxy | null {
    const ext = url === undefined ? null : outside(String(url));
    if (ext === null) return original.call(window, url, ...rest);
    open(ext);
    return null;
  };
  return () => {
    off.abort();
    window.open = original;
  };
}
