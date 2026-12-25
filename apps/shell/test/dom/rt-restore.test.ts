// Scroll and view restore, the page's half (ARCHITECTURE 9.12 "Scroll and view restore"): the anchor pick, the
// position report, the target, and the retry loop. happy-dom has no layout, so the tests give each element its place.
import { NAV_ANCHOR_MAX, NAV_POS_MAX, NAV_RESTORE_MAX_MS } from "@kartka/proto/nav";
import { afterEach, describe, expect, it, vi } from "vitest";
import { currentPos, pickAnchor, restorePos, targetY } from "../../src/rt/restore.ts";

/** An element with a fixed viewport top, and `elementFromPoint` answers from a list of [y from, y to, element]. */
function at(el: HTMLElement, top: number): HTMLElement {
  el.getBoundingClientRect = () => ({ top }) as DOMRect;
  return el;
}
function points(rows: [number, number, Element][]): void {
  document.elementFromPoint = (_x: number, y: number) => rows.find(([a, b]) => y >= a && y < b)?.[2] ?? null;
}
function el(tag: string, id = "", style = ""): HTMLElement {
  const e = document.createElement(tag);
  if (id !== "") e.id = id;
  if (style !== "") e.setAttribute("style", style);
  return e;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.body.innerHTML = "";
  document.documentElement.scrollTop = 0;
});

describe("pickAnchor", () => {
  it("walks up from the element at the top to the nearest one with an id", () => {
    const row = at(el("li", "row-7"), -12);
    const span = el("span");
    row.append(span);
    document.body.append(row);
    points([[0, 9999, span]]);
    expect(pickAnchor(document, window)).toEqual({ a: "row-7", ay: -12 });
  });

  it("looks lower when the top line is a fixed or sticky header, or an open dialog", () => {
    for (const cover of [
      el("header", "bar", "position: fixed"),
      el("div", "s", "position: sticky"),
      el("dialog", "d"),
    ]) {
      if (cover.localName === "dialog") cover.setAttribute("open", "");
      const inner = el("b");
      cover.append(inner);
      const row = at(el("section", "intro"), 40);
      document.body.append(cover, row);
      points([
        [0, 40, inner],
        [40, 9999, row],
      ]);
      expect(pickAnchor(document, window)).toEqual({ a: "intro", ay: 40 });
      document.body.innerHTML = "";
    }
  });

  it("skips an id inside a fixed element, and gives null with no id, no element, or an id that is too long", () => {
    const fixed = el("nav", "", "position: fixed");
    const menu = el("ul", "menu");
    fixed.append(menu);
    document.body.append(fixed);
    points([[0, 9999, menu]]);
    expect(pickAnchor(document, window)).toBeNull();

    const plain = el("p");
    document.body.append(plain);
    points([[0, 9999, plain]]);
    expect(pickAnchor(document, window)).toBeNull();

    points([]);
    expect(pickAnchor(document, window)).toBeNull();

    const long = at(el("div", "x".repeat(NAV_ANCHOR_MAX + 1)), 0);
    const ok = at(el("div", "outer"), -5);
    ok.append(long);
    document.body.append(ok);
    points([[0, 9999, long]]);
    expect(pickAnchor(document, window)).toEqual({ a: "outer", ay: -5 });
  });

  it("rounds and caps the offset", () => {
    const row = at(el("div", "r"), -NAV_POS_MAX * 2 + 0.4);
    document.body.append(row);
    points([[0, 9999, row]]);
    expect(pickAnchor(document, window)).toEqual({ a: "r", ay: -NAV_POS_MAX });
  });
});

describe("currentPos", () => {
  it("is scrollY with the anchor, and no anchor at the very top", () => {
    const row = at(el("div", "row-3"), 20.6);
    document.body.append(row);
    points([[0, 9999, row]]);
    expect(currentPos(document, window)).toEqual({ y: 0 });
    document.documentElement.scrollTop = 812.4;
    expect(currentPos(document, window)).toEqual({ y: 812, a: "row-3", ay: 21 });
  });

  it("keeps the last anchor under an overlay while the page has not scrolled, with the element's top as it is now", () => {
    const row = at(el("li", "r050"), -12);
    const cover = el("dialog", "full");
    cover.setAttribute("open", "");
    document.body.append(row, cover);
    points([[0, 9999, cover]]);
    document.documentElement.scrollTop = 2500;
    const last = { y: 2500, a: "r050", ay: -12 };
    expect(currentPos(document, window)).toEqual({ y: 2500 });
    expect(currentPos(document, window, last)).toEqual({ y: 2500, a: "r050", ay: -12 });
    // Content above the row grew while the overlay was open: the anchor follows the row.
    at(row, 188);
    expect(currentPos(document, window, last)).toEqual({ y: 2500, a: "r050", ay: 188 });
    // The page scrolled, or the row is gone: no anchor.
    document.documentElement.scrollTop = 2600;
    expect(currentPos(document, window, last)).toEqual({ y: 2600 });
    document.documentElement.scrollTop = 2500;
    row.remove();
    expect(currentPos(document, window, last)).toEqual({ y: 2500 });
  });
});

describe("targetY", () => {
  it("puts the anchor back at ay when it is in the page, else gives y and waits for the anchor", () => {
    document.documentElement.scrollTop = 100;
    const row = at(el("div", "row-9"), 700);
    expect(targetY({ y: 400, a: "row-9", ay: 50 }, document, window)).toEqual([400, false]);
    document.body.append(row);
    // The row moved down by 300 since the report: the target follows the row, not y.
    expect(targetY({ y: 400, a: "row-9", ay: 50 }, document, window)).toEqual([750, true]);
    expect(targetY({ y: 400 }, document, window)).toEqual([400, true]);
    expect(targetY({ y: -3 }, document, window)).toEqual([0, true]);
  });
});

describe("restorePos", () => {
  function observe() {
    const cbs: (() => void)[] = [];
    const targets: Element[] = [];
    let live = 0;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          cbs.push(cb);
          live++;
        }
        observe(t: Element): void {
          targets.push(t);
        }
        disconnect(): void {
          live--;
        }
      },
    );
    return { fire: () => cbs.forEach((cb) => cb()), targets, live: () => live };
  }

  it("lands at once when it can, and calls done once", () => {
    const ro = observe();
    const done = vi.fn();
    const stop = restorePos({ y: 250 }, done);
    expect(window.scrollY).toBe(250);
    expect(done).toHaveBeenCalledTimes(1);
    stop();
    expect(done).toHaveBeenCalledTimes(1);
    expect(ro.live()).toBe(0);
  });

  it("tries again on each size change of the root and of <body> until the anchor is there", () => {
    const ro = observe();
    const done = vi.fn();
    restorePos({ y: 900, a: "row-20", ay: 10 }, done);
    expect(ro.targets).toEqual([document.documentElement, document.body]);
    expect(window.scrollY).toBe(900);
    ro.fire();
    expect(done).not.toHaveBeenCalled();
    const row = el("div", "row-20");
    row.getBoundingClientRect = () => ({ top: 1210 - window.scrollY }) as DOMRect;
    document.body.append(row);
    ro.fire();
    expect(window.scrollY).toBe(1200);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("a frame with no size yet has no layout: it waits for the first size change, not for a target at 0", () => {
    const ro = observe();
    const done = vi.fn();
    const row = el("div", "row-20");
    // No layout: every box at 0, so the anchor would put the target at 0 and look final.
    row.getBoundingClientRect = () => ({ top: window.innerHeight === 0 ? 0 : 1210 - window.scrollY }) as DOMRect;
    document.body.append(row);
    const height = Object.getOwnPropertyDescriptor(window, "innerHeight");
    Object.defineProperty(window, "innerHeight", { value: 0, configurable: true });
    try {
      restorePos({ y: 900, a: "row-20", ay: 10 }, done);
      expect(done).not.toHaveBeenCalled();
      Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
      ro.fire();
      expect(window.scrollY).toBe(1200);
      expect(done).toHaveBeenCalledTimes(1);
    } finally {
      if (height) Object.defineProperty(window, "innerHeight", height);
      else delete (window as { innerHeight?: number }).innerHeight;
    }
  });

  it("stops at the person's first input or after NAV_RESTORE_MAX_MS", () => {
    vi.useFakeTimers();
    for (const type of ["wheel", "touchstart", "pointerdown", "keydown"]) {
      const ro = observe();
      const done = vi.fn();
      restorePos({ y: 10, a: "never" }, done);
      window.dispatchEvent(new Event(type));
      expect(done).toHaveBeenCalledTimes(1);
      ro.fire();
      expect(ro.live()).toBe(0);
    }
    const done = vi.fn();
    restorePos({ y: 10, a: "never" }, done);
    vi.advanceTimersByTime(NAV_RESTORE_MAX_MS - 1);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(done).toHaveBeenCalledTimes(1);
    // A later input no longer counts.
    window.dispatchEvent(new Event("wheel"));
    expect(done).toHaveBeenCalledTimes(1);
  });
});
