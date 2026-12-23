// The photo viewer for <img data-k-zoom> (ARCHITECTURE 9.12): a tap opens the image full screen in a modal
// <dialog>. Pinch, double-tap and Ctrl+wheel zoom, a drag pans, a swipe or the arrows show the next image of the
// group, and Back, Esc, the close button, a tap outside the image or a swipe down close it. It needs no page script
// and works without navigation (then it makes no history entry). Every style goes through CSSOM, which no CSP
// governs (10.1), and the viewer loads nothing but the image the page already shows.

export type ZoomHooks = {
  /** The person opened the viewer at the image `z` ("<index>:<group>"). */
  opened(z: string): void;
  /** The person moved to another image of the group. */
  moved(z: string): void;
  /** The viewer closed, in any way. */
  closed(): void;
};

export type ZoomControl = {
  /** Opens (or moves) the viewer at `z` without telling the hooks. False when that image is not in the page. */
  show(z: string): boolean;
  /** Closes the viewer; the hooks hear `closed`. */
  close(): void;
  /** The key of the image on view, or null when the viewer is closed. */
  readonly open: string | null;
  /** Whether `d` is the viewer's own dialog (not a page dialog). */
  owns(d: Element): boolean;
  stop(): void;
};

const SEL = "img[data-k-zoom]";
const MAX_ZOOM = 4;
const TAP_ZOOM = 2.5;

/** The images of one group, in document order. */
function group(doc: Document, g: string): HTMLImageElement[] {
  return [...doc.querySelectorAll<HTMLImageElement>(SEL)].filter((im) => im.getAttribute("data-k-zoom") === g);
}

/** The key of an image: its index in its group, ":", then the group. Never its URL (it holds the token). */
export function zoomKey(img: HTMLImageElement, doc: Document): string {
  const g = img.getAttribute("data-k-zoom") ?? "";
  return `${group(doc, g).indexOf(img)}:${g}`;
}

/** Sets "prop:value;…" through CSSOM, important, so page rules for dialog, img or button do not reach the viewer. */
function css(el: HTMLElement, rules: string): void {
  for (const r of rules.split(";")) {
    const k = r.indexOf(":");
    el.style.setProperty(r.slice(0, k), r.slice(k + 1), "important");
  }
}

export const motion = (): boolean => !(typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches);

/** A 150 ms fade-in, through the Web Animations API (no style rule), unless the person asked for reduced motion. */
function fade(el: HTMLElement): void {
  if (motion()) el.animate?.([{ opacity: 0 }, { opacity: 1 }], 150);
}

export function installZoom(hooks: ZoomHooks): ZoomControl {
  let box: HTMLDialogElement | null = null;
  let big!: HTMLImageElement;
  let prev!: HTMLButtonElement;
  let next!: HTMLButtonElement;
  let shut!: HTMLButtonElement;
  let count!: HTMLElement;
  let list: HTMLImageElement[] = [];
  let g = "";
  let at = 0;
  let opener: HTMLImageElement | null = null;
  // Zoom and pan: the image's box moves by (tx, ty) and scales by s from its top left corner.
  let s = 1;
  let tx = 0;
  let ty = 0;
  const pts = new Map<number, { x: number; y: number }>();
  let start = { s: 1, tx: 0, ty: 0, x: 0, y: 0, d: 0 };
  // The gesture so far: the pointers moved, or two of them were down (a pinch is never a swipe or a tap).
  let moved = false;
  let multi = false;
  // Where the gesture began: pointer capture retargets the later events to the dialog.
  let downOn: EventTarget | null = null;
  let lastTap = { t: -Infinity, x: 0, y: 0 };

  const key = (): string => `${at}:${g}`;

  /** Keeps the scaled image over the viewport when it is larger, and centred when it is smaller. */
  const fit = (t: number, o: number, len: number, view: number): number =>
    len * s > view ? Math.min(-o, Math.max(view - len * s - o, t)) : (view - len * s) / 2 - o;
  const place = (): void => {
    tx = fit(tx, big.offsetLeft, big.offsetWidth, box!.clientWidth);
    ty = fit(ty, big.offsetTop, big.offsetHeight, box!.clientHeight);
    big.style.setProperty("transform", `translate(${tx}px,${ty}px) scale(${s})`, "important");
  };
  /** Scales to `ns` and keeps the image point under (x, y) where it is. */
  const zoomAt = (ns: number, x: number, y: number, from = { s, tx, ty }): void => {
    ns = Math.min(MAX_ZOOM, Math.max(1, ns));
    tx = x - big.offsetLeft - (ns * (x - big.offsetLeft - from.tx)) / from.s;
    ty = y - big.offsetTop - (ns * (y - big.offsetTop - from.ty)) / from.s;
    s = ns;
    place();
  };

  /** Shows image `k` of the group. */
  const view = (k: number): void => {
    at = k;
    const im = list[k]!;
    big.src = im.currentSrc || im.src;
    big.alt = im.alt;
    box!.setAttribute("aria-label", im.alt || "Photo");
    count.textContent = list.length > 1 ? `${k + 1} / ${list.length}` : "";
    css(prev, `display:${k > 0 ? "block" : "none"}`);
    css(next, `display:${k < list.length - 1 ? "block" : "none"}`);
    s = 1;
    tx = ty = 0;
    big.style.removeProperty("transform");
  };
  const go = (k: number): void => {
    if (k < 0 || k >= list.length || k === at) return;
    view(k);
    fade(big);
    hooks.moved(key());
  };
  const close = (): void => {
    if (box?.open) box.close();
  };

  const build = (): HTMLDialogElement => {
    const d = document.createElement("dialog");
    d.setAttribute("role", "dialog");
    d.setAttribute("aria-modal", "true");
    css(
      d,
      "position:fixed;inset:0;width:100%;height:100%;max-width:none;max-height:none;margin:0;padding:0;border:0;" +
        "background:#000e;color:#fff;overflow:hidden;overscroll-behavior:contain;touch-action:none;user-select:none",
    );
    big = document.createElement("img");
    big.draggable = false;
    // Page rules for img (a gallery's width:100%, aspect-ratio, object-fit:cover) must not crop the photo.
    css(
      big,
      "position:absolute;inset:0;margin:auto;width:auto;height:auto;max-width:100%;max-height:100%;aspect-ratio:auto;" +
        "object-fit:contain;transform-origin:0 0",
    );
    const button = (label: string, text: string, where: string): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.setAttribute("aria-label", label);
      b.textContent = text;
      css(
        b,
        "position:absolute;width:44px;height:44px;margin:0;padding:0;border:0;border-radius:22px;background:#0008;" +
          `color:#fff;font:28px/44px sans-serif;${where}`,
      );
      d.append(b);
      return b;
    };
    d.append(big);
    shut = button("Close", "×", "top:8px;right:8px");
    prev = button("Previous photo", "‹", "left:8px;top:calc(50% - 22px)");
    next = button("Next photo", "›", "right:8px;top:calc(50% - 22px)");
    count = document.createElement("div");
    count.setAttribute("aria-live", "polite");
    css(count, "position:absolute;left:0;right:0;bottom:12px;text-align:center;font:14px sans-serif");
    d.append(count);

    // rt's own elements: event handler properties are enough.
    shut.onclick = close;
    prev.onclick = () => go(at - 1);
    next.onclick = () => go(at + 1);
    d.onclose = () => {
      pts.clear();
      opener?.focus({ preventScroll: true });
      hooks.closed();
    };
    d.onkeydown = (e) => {
      const k = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
      if (k !== 0) go(at + k);
    };
    // Ctrl+wheel is also a trackpad pinch. Without a zoom a wheel does nothing: the page behind stays still.
    d.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        if (e.ctrlKey) zoomAt(s * Math.exp(-e.deltaY / 200), e.clientX, e.clientY);
        else if (s > 1) {
          tx -= e.deltaX;
          ty -= e.deltaY;
          place();
        }
      },
      { passive: false },
    );
    const snap = (): void => {
      const [a, b = a] = [...pts.values()];
      start = { s, tx, ty, x: (a!.x + b!.x) / 2, y: (a!.y + b!.y) / 2, d: Math.hypot(a!.x - b!.x, a!.y - b!.y) };
    };
    d.onpointerdown = (e) => {
      if (e.target instanceof HTMLButtonElement) return;
      d.setPointerCapture?.(e.pointerId);
      if (pts.size === 0) {
        moved = multi = false;
        downOn = e.target;
      }
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size > 1) multi = true;
      snap();
    };
    d.onpointermove = (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const [a, b = a] = [...pts.values()];
      const x = (a!.x + b!.x) / 2;
      const y = (a!.y + b!.y) / 2;
      if (Math.abs(x - start.x) + Math.abs(y - start.y) > 10) moved = true;
      if (pts.size > 1 && start.d > 0) zoomAt((start.s * Math.hypot(a!.x - b!.x, a!.y - b!.y)) / start.d, x, y, start);
      else if (s > 1) {
        tx = start.tx + x - start.x;
        ty = start.ty + y - start.y;
        place();
      }
    };
    d.onpointerup = d.onpointercancel = (e) => {
      const p = pts.get(e.pointerId);
      if (p === undefined) return;
      pts.delete(e.pointerId);
      if (pts.size > 0) return snap(); // one finger left: pan from here
      if (multi || e.type === "pointercancel") return;
      const dx = p.x - start.x;
      const dy = p.y - start.y;
      if (moved) {
        // A swipe at 1×: sideways moves through the group, down closes.
        if (s > 1) return;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy)) go(at + (dx < 0 ? 1 : -1));
        else if (dy > 80) close();
        return;
      }
      if (downOn !== big) return close(); // a tap on the dark area
      if (e.timeStamp - lastTap.t < 300 && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < 30) {
        lastTap.t = -Infinity;
        zoomAt(s > 1 ? 1 : TAP_ZOOM, p.x, p.y);
      } else lastTap = { t: e.timeStamp, x: p.x, y: p.y };
    };
    return d;
  };

  /** Opens the viewer at `img`; `user`: the person did it (the hooks hear `opened`). */
  const openAt = (img: HTMLImageElement, user: boolean): void => {
    g = img.getAttribute("data-k-zoom") ?? "";
    list = group(document, g);
    box ??= build();
    if (!box.isConnected) (document.body ?? document.documentElement).append(box);
    view(list.indexOf(img));
    if (!box.open) {
      opener = img;
      // Through the prototype, so a page that wraps showModal sees it; rt's own wrapper knows this dialog.
      box.showModal();
      shut.focus();
      // A rebuilt frame opens it again under a frame that is not shown yet: no fade, so nothing changes at the reveal.
      if (user) fade(box);
    }
    if (user) hooks.opened(key());
  };

  const onClick = (e: MouseEvent): void => {
    const t = e.target;
    if (e.defaultPrevented || e.button !== 0 || !(t instanceof HTMLImageElement) || !t.matches(SEL) || box?.open) return;
    e.preventDefault();
    openAt(t, true);
  };
  const onKey = (e: KeyboardEvent): void => {
    const t = e.target;
    if (e.defaultPrevented || (e.key !== "Enter" && e.key !== " ") || !(t instanceof HTMLImageElement) || !t.matches(SEL)) return;
    e.preventDefault();
    openAt(t, true);
  };
  // Keyboard users reach each zoomable image, also those that scripts add later.
  const tab = (): void => {
    for (const im of document.querySelectorAll(SEL)) if (!im.hasAttribute("tabindex")) im.setAttribute("tabindex", "0");
  };
  const mo = new MutationObserver(tab);
  mo.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-k-zoom"] });
  tab();
  const off = new AbortController();
  document.addEventListener("click", onClick, { signal: off.signal });
  document.addEventListener("keydown", onKey, { signal: off.signal });

  return {
    show(z) {
      const k = z.indexOf(":");
      const img = k < 0 ? undefined : group(document, z.slice(k + 1))[Number(z.slice(0, k))];
      if (img === undefined) return false;
      openAt(img, false);
      return true;
    },
    close,
    get open() {
      return box?.open ? key() : null;
    },
    owns: (d) => d === box,
    stop() {
      mo.disconnect();
      off.abort();
      box?.remove();
    },
  };
}
