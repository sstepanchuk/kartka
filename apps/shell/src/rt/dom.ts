// Page chrome: external links and popups go through the shell (the sandbox has no allow-popups and must not
// navigate the top), the content height goes to the shell so it can size the frame, and in chat the viewer may lock
// the page's own scrolling (ARCHITECTURE 9.7, Q67).

import { isHttpUrl } from "@kartka/proto/guards";

/** The frame's own origin from its address. `location.origin` is "null" in an opaque-origin sandbox. */
function ownOrigin(): string {
  for (const href of [location.href, document.baseURI]) {
    try {
      const u = new URL(href);
      if (u.protocol === "https:" || u.protocol === "http:") return u.origin;
    } catch {
      // next
    }
  }
  return "null";
}

/** An absolute http(s) URL on another origin; same-origin links stay in the frame (other files of the page). */
export function externalUrl(href: string): string | null {
  let u: URL;
  try {
    u = new URL(href, document.baseURI);
  } catch {
    return null;
  }
  return isHttpUrl(u.href) && u.origin !== ownOrigin() ? u.href : null;
}

/** Routes clicks on external links, and window.open of external URLs, to `open`. Returns a teardown. */
export function interceptLinks(open: (url: string) => void): () => void {
  const onClick = (e: MouseEvent): void => {
    if (e.defaultPrevented || e.button !== 0) return;
    const t = e.target;
    const a = t instanceof Element ? t.closest("a[href],area[href]") : null;
    if (a === null || a.hasAttribute("download")) return;
    const url = externalUrl(a.getAttribute("href")!);
    if (url === null) return;
    e.preventDefault();
    open(url);
  };
  // Bubble phase on document: the page's own handlers run first and may preventDefault.
  document.addEventListener("click", onClick);
  const original = window.open;
  window.open = function (url?: string | URL, ...rest: [string?, string?]): WindowProxy | null {
    const ext = url === undefined ? null : externalUrl(String(url));
    if (ext === null) return original.call(window, url, ...rest);
    open(ext);
    return null;
  };
  return () => {
    document.removeEventListener("click", onClick);
    window.open = original;
  };
}

/** Reports the document height whenever it changes (by link; the link shell ignores it). Returns a teardown. */
export function observeHeight(report: (height: number) => void): () => void {
  if (typeof ResizeObserver !== "function") return () => {};
  let last = -1;
  // rt runs at the top of <head>, before <body> exists: observe the root element.
  const root = document.documentElement;
  const ro = new ResizeObserver(() => {
    const h = Math.ceil(root.getBoundingClientRect().height);
    if (h !== last) {
      last = h;
      report(h);
    }
  });
  ro.observe(root);
  return () => ro.disconnect();
}

/**
 * Chat mode (9.7, Q67): reports the content height, not the viewport's, so a card can size itself to the page. The
 * root is measured at `height: max-content` (set, read and restored in one go, so no layout outside this call sees
 * it), rounded up. The root and, once it exists, <body> are watched, and a change goes out at most once per
 * animation frame. A first measure is scheduled at once: the port may arrive after the page has settled. Returns a
 * teardown.
 */
export function observeContentHeight(
  report: (height: number) => void,
  raf: (cb: () => void) => unknown = (cb) => requestAnimationFrame(cb),
): () => void {
  const root = document.documentElement;
  let last = -1;
  let queued = false;
  let stopped = false;
  let body: HTMLElement | null = null;
  const measure = (): void => {
    queued = false;
    if (stopped) return;
    const style = root.style;
    const value = style.getPropertyValue("height");
    const priority = style.getPropertyPriority("height");
    // Important: a page's own `html { height: 100% !important }` would otherwise give the viewport height.
    style.setProperty("height", "max-content", "important");
    const h = Math.ceil(root.getBoundingClientRect().height);
    if (value === "") style.removeProperty("height");
    else style.setProperty("height", value, priority);
    if (h === last) return;
    last = h;
    report(h);
  };
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => schedule()) : null;
  function schedule(): void {
    // rt runs at the top of <head>: <body> shows up later, and it can grow while a fixed-height root does not.
    if (body === null && document.body !== null) {
      body = document.body;
      ro?.observe(body);
    }
    if (queued || stopped) return;
    queued = true;
    raf(measure);
  }
  ro?.observe(root);
  document.addEventListener("DOMContentLoaded", schedule);
  schedule();
  return () => {
    stopped = true;
    ro?.disconnect();
    document.removeEventListener("DOMContentLoaded", schedule);
  };
}

/**
 * `ui.scroll` from the chat viewer (9.7, Q67). `false` (inline, where nothing may scroll inside the card) saves the
 * root's own inline overflow, locks it and scrolls to the top; `true` (fullscreen) restores the saved value and
 * priority. Until the first message nothing changes.
 */
export function scrollControl(): (enabled: boolean) => void {
  let saved: { value: string; priority: string } | null = null;
  return (enabled) => {
    const style = document.documentElement.style;
    if (!enabled) {
      // A second lock keeps the page's value, not our own.
      saved ??= { value: style.getPropertyValue("overflow"), priority: style.getPropertyPriority("overflow") };
      style.setProperty("overflow", "hidden", "important");
      window.scrollTo(0, 0);
      return;
    }
    if (saved === null) return;
    if (saved.value === "") style.removeProperty("overflow");
    else style.setProperty("overflow", saved.value, saved.priority);
    saved = null;
  };
}
