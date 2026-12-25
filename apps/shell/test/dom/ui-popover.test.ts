// The PC popover (src/ui/popover.ts): the placement under its button inside the viewport (and above it without the
// room), held by an animation (no style is written); Esc with the focus back to the button; a press, the focus or a
// click into a frame outside it; the owner's close(); a menu above the panel; a resize and a scroll that move it.
// happy-dom has no layout: the button's rect, the panel's size and the viewport are stubs.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { placement, popover, type Align, type Popover, type PopoverOptions } from "../../src/ui/popover.ts";

const VW = 1280;
const VH = 800;
/** The share trigger: 44 px, 4 px from the top right corner. */
const TRIGGER = { left: VW - 48, right: VW - 4, top: 4, bottom: 48 };

describe("placement", () => {
  it("hangs under the button, its right edge under the button's, 6 px below", () => {
    expect(placement(TRIGGER, 400, 500, VW, VH)).toEqual([VW - 8 - 400, 54, VH - 8 - 54, false]);
  });

  it("lines up the left edges or the middles, and keeps 8 px from the viewport's sides", () => {
    const b = { left: 300, right: 400, top: 100, bottom: 130 };
    expect(placement(b, 200, 100, VW, VH, "left")[0]).toBe(300);
    expect(placement(b, 200, 100, VW, VH, "center")[0]).toBe(250);
    expect(placement(b, 200, 100, VW, VH, "right")[0]).toBe(200);
    expect(placement({ ...b, left: 2, right: 40 }, 200, 100, VW, VH, "center")[0]).toBe(8);
    expect(placement({ ...b, left: 2, right: 40 }, 200, 100, VW, VH, "right")[0]).toBe(8);
    expect(placement({ ...b, left: VW - 30, right: VW - 2 }, 200, 100, VW, VH, "left")[0]).toBe(VW - 8 - 200);
    // A panel wider than the viewport's room starts at the margin (ui.css keeps its width within 100vw - 16px).
    expect(placement(TRIGGER, 400, 100, 380, VH)[0]).toBe(8);
  });

  it("opens above the button only when it does not fit under it and there is more room above", () => {
    const low = { left: 300, right: 400, top: 700, bottom: 730 };
    // Under it are 56 px, above it 686: above, as tall as it is.
    expect(placement(low, 200, 180, VW, VH, "left")).toEqual([300, 700 - 6 - 180, 686, true]);
    // Taller than the room above: it fills the room above.
    expect(placement(low, 200, 900, VW, VH, "left")).toEqual([300, 8, 686, true]);
    // It fits under: under, even with more room above.
    expect(placement(low, 200, 50, VW, VH, "left")).toEqual([300, 736, 56, false]);
    // It fits nowhere, but there is more room under: under, with that room.
    const high = { left: 300, right: 400, top: 200, bottom: 230 };
    expect(placement(high, 200, 900, VW, VH, "left")).toEqual([300, 236, 556, false]);
    // A button off the screen leaves no room at all, never a negative one.
    expect(placement({ left: 0, right: 10, top: 900, bottom: 910 }, 100, 100, VW, VH)[2]).toBe(900 - 6 - 8);
    expect(placement({ left: 0, right: 10, top: -100, bottom: -60 }, 100, 100, VW, VH)[2]).toBe(VH - 8 + 60 - 6);
    expect(placement({ left: 0, right: 10, top: -100, bottom: 795 }, 100, 100, VW, VH)[2]).toBe(0);
  });
});

type World = {
  anchor: HTMLButtonElement;
  panel: HTMLElement;
  inner: HTMLButtonElement;
  outside: HTMLButtonElement;
  pop: Popover;
  closes: number;
};

function stubRect(el: Element, r: { left: number; right: number; top: number; bottom: number }): void {
  el.getBoundingClientRect = () =>
    ({ ...r, x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top, toJSON: () => r }) as DOMRect;
}
function stubSize(el: HTMLElement, w: number, h: number): void {
  Object.defineProperty(el, "offsetWidth", { configurable: true, get: () => w });
  Object.defineProperty(el, "offsetHeight", { configurable: true, get: () => h });
}

function world(o: { align?: Align; keep?: Element[]; rect?: typeof TRIGGER; h?: number } = {}): World {
  const anchor = document.createElement("button");
  const panel = document.createElement("div");
  panel.className = "ui-pop";
  const inner = document.createElement("button");
  const outside = document.createElement("button");
  panel.append(inner);
  document.body.append(outside, anchor, panel);
  stubRect(anchor, o.rect ?? TRIGGER);
  stubSize(panel, 400, o.h ?? 500);
  const options: PopoverOptions = {
    panel,
    anchor,
    ...(o.align ? { align: o.align } : {}),
    ...(o.keep ? { keep: o.keep } : {}),
    onClose: () => void w.closes++,
  };
  const w: World = {
    anchor,
    panel,
    inner,
    outside,
    closes: 0,
    pop: popover(options),
  };
  return w;
}

/** The held place: the one animation's keyframe, and its timing. */
function held(el: Element): { left: string; top: string; maxHeight: string; fill: string } {
  const a = el.getAnimations();
  expect(a).toHaveLength(1);
  const [k] = (a[0]!.effect as KeyframeEffect).getKeyframes();
  return {
    left: String(k!["left"]),
    top: String(k!["top"]),
    maxHeight: String(k!["maxHeight"]),
    fill: a[0]!.effect!.getTiming().fill!,
  };
}
const press = (el: Element): void =>
  void el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
const esc = (el: Element = document.activeElement ?? document.body): KeyboardEvent => {
  const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  el.dispatchEvent(e);
  return e;
};
const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

const real = { animate: Element.prototype.animate };
beforeEach(() => {
  Object.defineProperty(document.documentElement, "clientWidth", { configurable: true, get: () => VW });
  Object.defineProperty(document.documentElement, "clientHeight", { configurable: true, get: () => VH });
  // A browser marks a cancelled animation's finished promise as handled; happy-dom does not.
  Element.prototype.animate = function (this: Element, ...args: Parameters<Element["animate"]>): Animation {
    const a = real.animate.apply(this, args);
    a.finished.catch(() => {});
    return a;
  };
});
afterEach(() => {
  Element.prototype.animate = real.animate;
  document.body.replaceChildren();
  document.head.replaceChildren();
});

describe("open", () => {
  it("places the panel by a held animation and shows it, with no style written", () => {
    const w = world();
    expect(w.pop.isOpen()).toBe(false);
    w.pop.open();
    expect(w.pop.isOpen()).toBe(true);
    expect(w.anchor.getAttribute("aria-expanded")).toBe("true");
    expect(w.panel.classList.contains("ui-on")).toBe(true);
    expect(w.panel.classList.contains("ui-up")).toBe(false);
    expect(held(w.panel)).toEqual({ left: `${VW - 408}px`, top: "54px", maxHeight: `${VH - 62}px`, fill: "forwards" });
    expect(document.querySelectorAll("[style]")).toHaveLength(0);
    // Twice is once.
    w.pop.open();
    expect(w.panel.getAnimations()).toHaveLength(1);
  });

  it("never lifts the stylesheet's cap on its height", () => {
    const style = document.createElement("style");
    style.textContent = ".ui-pop { max-height: 640px; }";
    document.head.append(style);
    const w = world();
    w.pop.open();
    expect(held(w.panel).maxHeight).toBe("640px");
  });

  it("opens above a button low on the screen, with the class that turns its rise", () => {
    const w = world({ rect: { left: 300, right: 400, top: 700, bottom: 730 }, h: 300, align: "left" });
    w.pop.open();
    expect(w.panel.classList.contains("ui-up")).toBe(true);
    expect(held(w.panel)).toMatchObject({ left: "300px", top: `${700 - 6 - 300}px` });
  });

  it("places again on a resize and on a scroll that moves its button, and only then", () => {
    const w = world();
    w.pop.open();
    const first = w.panel.getAnimations()[0]!;
    stubRect(w.anchor, { left: 800, right: 844, top: 4, bottom: 48 });
    window.dispatchEvent(new Event("resize"));
    expect(first.playState).toBe("idle");
    expect(held(w.panel).left).toBe(`${844 - 400}px`);
    // A scroll of the panel's own body does not move the button.
    const body = document.createElement("div");
    w.panel.append(body);
    stubRect(w.anchor, { left: 600, right: 644, top: 4, bottom: 48 });
    body.dispatchEvent(new Event("scroll"));
    expect(held(w.panel).left).toBe(`${844 - 400}px`);
    // A scroll of the page does.
    document.dispatchEvent(new Event("scroll"));
    expect(held(w.panel).left).toBe(`${644 - 400}px`);
    // Closed, it listens no more; the held place stays for its fade out.
    w.pop.close();
    window.dispatchEvent(new Event("resize"));
    expect(held(w.panel).left).toBe(`${644 - 400}px`);
  });
});

describe("closing", () => {
  it("Esc closes it and gives the focus back to the button", () => {
    const w = world();
    w.pop.open();
    w.inner.focus();
    const e = esc();
    expect(e.defaultPrevented).toBe(true);
    expect(w.closes).toBe(1);
    expect(w.pop.isOpen()).toBe(false);
    expect(w.panel.classList.contains("ui-on")).toBe(false);
    expect(w.anchor.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(w.anchor);
    // Closed: Esc is not its own any more.
    expect(esc().defaultPrevented).toBe(false);
    expect(w.closes).toBe(1);
  });

  it("an Esc that something in the panel already used does not close it", () => {
    const w = world();
    w.pop.open();
    w.inner.focus();
    w.inner.addEventListener("keydown", (e) => e.preventDefault());
    esc();
    expect(w.pop.isOpen()).toBe(true);
  });

  it("a press outside closes it and leaves the focus alone; a press in it, on its button or in `keep` does not", () => {
    const toast = document.createElement("div");
    document.body.append(toast);
    const w = world({ keep: [toast] });
    w.pop.open();
    w.inner.focus();
    for (const el of [w.inner, w.panel, w.anchor, toast]) press(el);
    expect(w.closes).toBe(0);
    press(w.outside);
    expect(w.closes).toBe(1);
    expect(w.pop.isOpen()).toBe(false);
    // The press moves the focus itself (to what it pressed); the popover does not pull it to the button.
    expect(document.activeElement).toBe(w.inner);
  });

  it("the focus leaving it closes it (a Tab past its end); the focus in it does not", () => {
    const w = world();
    w.pop.open();
    w.inner.focus();
    w.anchor.focus();
    expect(w.closes).toBe(0);
    w.outside.focus();
    expect(w.closes).toBe(1);
    expect(document.activeElement).toBe(w.outside);
  });

  it("a click into the card's frame (a blur of this window) closes it; leaving the window does not", async () => {
    const w = world();
    const frame = document.createElement("iframe");
    document.body.append(frame);
    w.pop.open();
    w.inner.focus();
    window.dispatchEvent(new Event("blur"));
    await tick();
    expect(w.closes).toBe(0);
    const was = Object.getOwnPropertyDescriptor(Document.prototype, "activeElement")!;
    Object.defineProperty(document, "activeElement", { configurable: true, get: () => frame });
    try {
      window.dispatchEvent(new Event("blur"));
      await tick();
      expect(w.closes).toBe(1);
    } finally {
      delete (document as unknown as Record<string, unknown>)["activeElement"];
    }
    expect(Object.getOwnPropertyDescriptor(Document.prototype, "activeElement")).toEqual(was);
  });

  it("close() closes it quietly: no onClose, the focus back to the button only from inside", () => {
    const w = world();
    w.pop.open();
    w.inner.focus();
    w.pop.close();
    expect(w.closes).toBe(0);
    expect(document.activeElement).toBe(w.anchor);
    w.pop.close();
    w.pop.open();
    w.outside.focus(); // closes it (the focus left)
    w.pop.open();
    w.outside.focus();
    w.pop.close();
    expect(document.activeElement).toBe(w.outside);
  });

  it("reset() lets go of the place once it is closed (the exit keeps it), never while it is open", () => {
    const w = world();
    w.pop.open();
    w.pop.reset();
    expect(w.panel.getAnimations()).toHaveLength(1);
    w.pop.close();
    expect(w.panel.getAnimations()).toHaveLength(1);
    w.pop.reset();
    expect(w.panel.getAnimations()).toHaveLength(0);
    w.pop.open();
    expect(held(w.panel).top).toBe("54px");
  });

  it("the owner may close it from its onClose", () => {
    const anchor = document.createElement("button");
    const panel = document.createElement("div");
    document.body.append(anchor, panel);
    stubRect(anchor, TRIGGER);
    stubSize(panel, 400, 300);
    let n = 0;
    const pop: Popover = popover({ panel, anchor, onClose: () => (n++, pop.close()) });
    pop.open();
    esc();
    expect(n).toBe(1);
    expect(pop.isOpen()).toBe(false);
  });
});

describe("a menu above the panel", () => {
  function nested(): {
    w: World;
    menu: Popover;
    item: HTMLButtonElement;
    ext: HTMLButtonElement;
    menuCloses: () => number;
  } {
    const w = world();
    const ext = document.createElement("button");
    w.panel.append(ext);
    stubRect(ext, { left: 900, right: 1000, top: 300, bottom: 330 });
    const box = document.createElement("div");
    const item = document.createElement("button");
    box.append(item);
    document.body.append(box); // outside the panel's box, as a menu that its scroll must not clip
    stubSize(box, 200, 160);
    let n = 0;
    const menu = popover({ panel: box, anchor: ext, align: "center", onClose: () => void n++ });
    w.pop.open();
    menu.open();
    item.focus();
    return { w, menu, item, ext, menuCloses: () => n };
  }

  it("Esc closes the menu first, the focus back to its button, then the panel", () => {
    const { w, menu, ext, menuCloses } = nested();
    esc();
    expect([menu.isOpen(), w.pop.isOpen(), menuCloses(), w.closes]).toEqual([false, true, 1, 0]);
    expect(document.activeElement).toBe(ext);
    esc();
    expect([w.pop.isOpen(), w.closes]).toEqual([false, 1]);
    expect(document.activeElement).toBe(w.anchor);
  });

  it("a press in the menu keeps both; in the panel it closes the menu; outside both, both", () => {
    let n = nested();
    press(n.item);
    expect([n.menu.isOpen(), n.w.pop.isOpen()]).toEqual([true, true]);
    press(n.w.inner);
    expect([n.menu.isOpen(), n.w.pop.isOpen(), n.menuCloses(), n.w.closes]).toEqual([false, true, 1, 0]);
    n.menu.close();
    n.w.pop.close();
    document.body.replaceChildren();
    n = nested();
    press(n.w.outside);
    expect([n.menu.isOpen(), n.w.pop.isOpen(), n.menuCloses(), n.w.closes]).toEqual([false, false, 1, 1]);
  });

  it("the focus in the menu, which lies outside the panel's box, keeps the panel open", () => {
    const { w, menu, item } = nested();
    w.inner.focus();
    expect(menu.isOpen()).toBe(false);
    expect(w.pop.isOpen()).toBe(true);
    menu.open();
    item.focus();
    expect(w.pop.isOpen()).toBe(true);
    expect(held(item.parentElement!)).toMatchObject({ left: `${950 - 100}px`, top: "336px" });
  });
});
