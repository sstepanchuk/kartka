// The row of a kartka:ID#ROW link (ARCHITECTURE 9.13 item 6): rt waits for the element, scrolls
// it to the middle, marks it for NAV_HIT_MS with CSSOM only, and sends nav.ready after that.
import { NAV_HIT_MS, NAV_HIT_WAIT_MS, NAV_VERSION } from "@kartka/proto/nav";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HIT_FADE_MS, HIT_OFFSET, HIT_OUTLINE, showHit } from "../../src/rt/hit.ts";
import { connect, stopAll, stopEvents, tick } from "./rt-fakes.ts";

const PAGE = "/abcdefghijkl/CT/v1-abcdefgh/index.html";

let scrolled: (ScrollIntoViewOptions | boolean | undefined)[];
let animations: { keyframes: unknown; opts: unknown; cancel: ReturnType<typeof vi.fn> }[];

beforeEach(() => {
  history.replaceState(null, "", PAGE);
  scrolled = [];
  animations = [];
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(function (o) {
    scrolled.push(o);
  });
  vi.spyOn(Element.prototype, "animate").mockImplementation(function (keyframes, opts) {
    const a = { keyframes, opts, cancel: vi.fn() };
    animations.push(a);
    return a as unknown as Animation;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
});

afterEach(() => {
  stopAll();
  stopEvents();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  history.replaceState(null, "", "/");
});

function row(id: string, style = ""): HTMLElement {
  const el = document.createElement("li");
  el.id = id;
  if (style !== "") el.style.cssText = style;
  return el;
}

/** An outline value as this DOM serializes it. */
function outline(v: string): string {
  const el = document.createElement("i");
  el.style.setProperty("outline", v);
  return el.style.getPropertyValue("outline");
}

function reducedMotion(reduce: boolean): void {
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: reduce && q.includes("reduce"), media: q }));
}

describe("showHit", () => {
  it("a row that is there: scrolled to the middle at once, marked, done", () => {
    const el = row("borscht");
    document.body.append(el);
    const done = vi.fn();
    showHit(document, "borscht", done);
    expect(scrolled).toEqual([{ block: "center", behavior: "instant" }]);
    expect(el.hasAttribute("data-k-hit")).toBe(true);
    expect([el.style.getPropertyValue("outline"), el.style.getPropertyValue("outline-offset")]).toEqual([
      outline(HIT_OUTLINE),
      HIT_OFFSET,
    ]);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("a row that a script adds after 1 s is found", async () => {
    const done = vi.fn();
    showHit(document, "late", done);
    vi.advanceTimersByTime(1000);
    expect(done).not.toHaveBeenCalled();
    const el = row("late");
    document.body.append(el);
    await tick();
    vi.advanceTimersByTime(0);
    await tick();
    expect(done).toHaveBeenCalledTimes(1);
    expect(el.hasAttribute("data-k-hit")).toBe(true);
    expect(scrolled).toHaveLength(1);
  });

  it("a row that gets its id later is found too", async () => {
    const el = row("x");
    document.body.append(el);
    const done = vi.fn();
    showHit(document, "renamed", done);
    el.id = "renamed";
    await tick();
    vi.advanceTimersByTime(0);
    await tick();
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("a row that never comes: done at NAV_HIT_WAIT_MS, no mark, no scroll", async () => {
    const done = vi.fn();
    showHit(document, "never", done);
    vi.advanceTimersByTime(NAV_HIT_WAIT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(done).toHaveBeenCalledTimes(1);
    const el = row("never");
    document.body.append(el);
    await tick();
    vi.advanceTimersByTime(0);
    expect(el.hasAttribute("data-k-hit")).toBe(false);
    expect(scrolled).toEqual([]);
  });

  it("the person's first wheel or key ends the wait", async () => {
    for (const ev of [new WheelEvent("wheel"), new KeyboardEvent("keydown", { key: "a" })]) {
      const done = vi.fn();
      showHit(document, `r-${ev.type}`, done);
      window.dispatchEvent(ev);
      expect(done).toHaveBeenCalledTimes(1);
      const el = row(`r-${ev.type}`);
      document.body.append(el);
      await tick();
      vi.advanceTimersByTime(0);
      expect(el.hasAttribute("data-k-hit")).toBe(false);
    }
  });

  it("the mark lasts NAV_HIT_MS, then the old inline outline and its priority come back", () => {
    reducedMotion(false);
    const el = row("r", "outline: 1px dotted red !important; color: blue");
    document.body.append(el);
    showHit(document, "r", () => {});
    expect(el.style.getPropertyValue("outline")).toBe(outline(HIT_OUTLINE));
    expect(animations).toHaveLength(1);
    expect(animations[0]!.opts).toMatchObject({ duration: HIT_FADE_MS, delay: NAV_HIT_MS - HIT_FADE_MS });
    vi.advanceTimersByTime(NAV_HIT_MS - 1);
    expect(el.hasAttribute("data-k-hit")).toBe(true);
    vi.advanceTimersByTime(1);
    expect(el.hasAttribute("data-k-hit")).toBe(false);
    expect([el.style.getPropertyValue("outline"), el.style.getPropertyPriority("outline")]).toEqual([
      outline("1px dotted red"),
      "important",
    ]);
    expect(el.style.getPropertyValue("outline-offset")).toBe("");
    expect(el.style.getPropertyValue("color")).toBe("blue");
    expect(animations[0]!.cancel).toHaveBeenCalled();
  });

  it("with prefers-reduced-motion: reduce there is no animation", () => {
    reducedMotion(true);
    document.body.append(row("r"));
    showHit(document, "r", () => {});
    expect(animations).toEqual([]);
  });

  it("writes styles through CSSOM only: no style attribute of its own (a page's CSP may forbid one)", () => {
    // happy-dom's CSSOM writes the attribute itself: a write from inside setProperty or removeProperty is CSSOM.
    let cssom = 0;
    const proto = CSSStyleDeclaration.prototype;
    for (const m of ["setProperty", "removeProperty"] as const) {
      const native = proto[m] as (...a: unknown[]) => unknown;
      vi.spyOn(proto, m).mockImplementation(function (this: CSSStyleDeclaration, ...a: unknown[]) {
        cssom++;
        try {
          return native.apply(this, a);
        } finally {
          cssom--;
        }
      } as never);
    }
    const own: string[] = [];
    const set = Element.prototype.setAttribute;
    vi.spyOn(Element.prototype, "setAttribute").mockImplementation(function (this: Element, n: string, v: string) {
      if (cssom === 0) own.push(n);
      set.call(this, n, v);
    });
    const el = row("r", "outline: 1px dotted red");
    document.body.append(el);
    own.length = 0;
    showHit(document, "r", () => {});
    vi.advanceTimersByTime(NAV_HIT_MS);
    expect(own).toEqual(["data-k-hit"]);
    expect(el.style.getPropertyValue("outline")).toBe(outline("1px dotted red"));
  });

  it("a frame with no size yet (no layout) waits for its first size change, then marks the row", () => {
    const fire: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          fire.push(cb);
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    const height = Object.getOwnPropertyDescriptor(window, "innerHeight");
    Object.defineProperty(window, "innerHeight", { value: 0, configurable: true });
    try {
      const el = row("borscht");
      document.body.append(el);
      const done = vi.fn();
      showHit(document, "borscht", done);
      expect([scrolled.length, el.hasAttribute("data-k-hit"), done.mock.calls.length]).toEqual([0, false, 0]);
      Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
      for (const f of fire) f();
      expect([scrolled.length, el.hasAttribute("data-k-hit"), done.mock.calls.length]).toEqual([1, true, 1]);
    } finally {
      if (height) Object.defineProperty(window, "innerHeight", height);
      else delete (window as { innerHeight?: number }).innerHeight;
    }
  });

  it("the stop function ends the wait and calls done once", () => {
    const done = vi.fn();
    const stop = showHit(document, "none", done);
    stop();
    stop();
    vi.advanceTimersByTime(NAV_HIT_WAIT_MS);
    expect(done).toHaveBeenCalledTimes(1);
  });
});

describe("nav.ready with a hit", () => {
  const GO = (at: Record<string, unknown>) => ({ v: NAV_VERSION, at: { i: 0, h: "#borscht", ...at }, go: true });

  it("comes only after the row is found", async () => {
    const s = connect({ nav: GO({ hit: "borscht" }) });
    vi.advanceTimersByTime(0);
    await tick();
    vi.advanceTimersByTime(0);
    await tick();
    expect(s.all("nav.ready")).toEqual([]);
    const el = row("borscht");
    document.body.append(el);
    await tick();
    vi.advanceTimersByTime(0);
    await tick();
    expect(s.all("nav.ready")).toHaveLength(1);
    expect(el.hasAttribute("data-k-hit")).toBe(true);
  });

  it("comes at NAV_HIT_WAIT_MS when the row never comes", async () => {
    const s = connect({ nav: GO({ hit: "borscht" }) });
    vi.advanceTimersByTime(0);
    await tick();
    vi.advanceTimersByTime(NAV_HIT_WAIT_MS - 10);
    await tick();
    expect(s.all("nav.ready")).toEqual([]);
    vi.advanceTimersByTime(10);
    await tick();
    expect(s.all("nav.ready")).toHaveLength(1);
  });

  it("a hit with a view key, a position or out of form is dropped: nav.ready at once, nothing marked", async () => {
    for (const at of [
      { hit: "borscht", e: "k.abc.1" },
      { hit: "borscht", pos: { y: 10 } },
      { hit: "a.b" },
      { hit: 3 },
    ]) {
      document.body.append(row("borscht"));
      const s = connect({ nav: GO(at) });
      vi.advanceTimersByTime(0);
      await tick();
      vi.advanceTimersByTime(0);
      await tick();
      expect(s.all("nav.ready"), JSON.stringify(at)).toHaveLength(1);
      expect(document.querySelector("[data-k-hit]"), JSON.stringify(at)).toBeNull();
      stopAll();
      document.body.innerHTML = "";
    }
  });
});
