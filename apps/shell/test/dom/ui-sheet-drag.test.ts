// The sheet gesture (src/ui/sheet-drag.ts): a drag scrubs a paused Web Animation 1:1 (no style is written), the
// release rests by position and speed on the fitted or the full detent or closes, the scroll handoff, the sides of
// the screen, the coarse-pointer gate, reduced motion, reset and destroy. happy-dom has no layout and applies no
// animation: the sizes are stubs (the full detent by its class, the scroll offset clamped as a layout would), and the
// tests read the animations' keyframes and times.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  band,
  EASE_OUT,
  FAST_MS,
  GAP,
  MOVE_MS,
  pose,
  rest,
  sheetDrag,
  type Edge,
  type SheetDrag,
  type SheetDragOptions,
} from "../../src/ui/sheet-drag.ts";

/** The fitted and the full height of the stub sheet, and the list's view at each, px (an 800 px screen). */
const FIT = 400;
const FULL = 772;
const LIST_FIT = 300;
const LIST_FULL = 672;
const LIST_CONTENT = 1000;

let media: Set<string>;
const realMatchMedia = window.matchMedia;

type World = {
  sheet: HTMLElement;
  head: HTMLElement;
  list: HTMLElement;
  scrim: HTMLElement;
  drag: SheetDrag;
  closed: number;
  setActive(on: boolean): void;
  scroll(top: number): void;
  scrollTop(): number;
};

function world(edge: Edge = "top", content = LIST_CONTENT): World {
  document.body.replaceChildren();
  const scrim = document.createElement("div");
  const sheet = document.createElement("section");
  const head = document.createElement("header");
  const list = document.createElement("div");
  const button = document.createElement("button");
  list.append(button);
  sheet.append(head, list);
  document.body.append(scrim, sheet);
  const isFull = (): boolean => sheet.classList.contains("ui-full");
  let top = 0;
  const max = (): number => Math.max(content - (isFull() ? LIST_FULL : LIST_FIT), 0);
  Object.defineProperty(sheet, "offsetHeight", {
    get: () => {
      top = Math.min(top, max()); // a layout clamps the scroll offset to the new view
      return content <= LIST_FIT ? FIT - LIST_FIT + content : isFull() ? FULL : FIT;
    },
  });
  Object.defineProperty(list, "clientHeight", {
    get: () => (content <= LIST_FIT ? content : isFull() ? LIST_FULL : LIST_FIT),
  });
  Object.defineProperty(list, "scrollHeight", { get: () => content });
  Object.defineProperty(list, "scrollTop", {
    get: () => top,
    set: (v: number) => {
      top = Math.max(0, Math.min(v, max()));
    },
  });
  let active = true;
  const options: SheetDragOptions = {
    edge,
    sheet,
    scroller: list,
    scrim,
    active: () => active,
    close: () => void w.closed++,
  };
  const w: World = {
    sheet,
    head,
    list,
    scrim,
    closed: 0,
    drag: sheetDrag(options),
    setActive: (on) => void (active = on),
    scroll: (v) => void (list.scrollTop = v),
    scrollTop: () => top,
  };
  return w;
}

/** One touch event of finger `id` at (x, y), at time t (ms). */
function fire(
  el: Element,
  type: string,
  x: number,
  y: number,
  t: number,
  o: { id?: number; cancelable?: boolean } = {},
): TouchEvent {
  const touch = new Touch({ identifier: o.id ?? 0, target: el, clientX: x, clientY: y });
  const e = new TouchEvent(type, {
    bubbles: true,
    cancelable: o.cancelable ?? true,
    changedTouches: [touch],
    touches: type === "touchend" ? [] : [touch],
  });
  Object.defineProperty(e, "timeStamp", { value: t });
  el.dispatchEvent(e);
  return e;
}

/** A press at y0 on `el`, moved through `ys` 16 ms apart (an x of 200: away from the sides). */
function press(el: Element, y0: number, ys: number[], t0 = 1000): { t: number; moves: TouchEvent[] } {
  fire(el, "touchstart", 200, y0, t0);
  const moves = ys.map((y, i) => fire(el, "touchmove", 200, y, t0 + 16 * (i + 1)));
  return { t: t0 + 16 * ys.length, moves };
}

const anims = (el: Element): Animation[] => el.getAnimations();
const only = (el: Element): Animation => {
  const a = anims(el);
  expect(a).toHaveLength(1);
  return a[0]!;
};
/** The keyframes as given (happy-dom gives values as strings and leaves the offsets it did not get null). */
const frames = (a: Animation): ComputedKeyframe[] => (a.effect as KeyframeEffect).getKeyframes();
const opacities = (a: Animation): number[] => frames(a).map((f) => Number(f["opacity"]));
const timing = (a: Animation): ComputedEffectTiming => a.effect!.getComputedTiming();
/** Lets the release run to its end. */
async function land(w: World): Promise<void> {
  for (const a of anims(w.sheet)) a.finish();
  for (const a of anims(w.scrim)) a.finish();
  await new Promise((r) => setTimeout(r, 0));
}
const classes = (el: Element): string[] => [...el.classList].sort();

// A browser marks the finished promise of a cancelled animation as handled (Web Animations, cancel()); happy-dom
// rejects it unhandled, so each animation here gets a handler.
const realAnimate = Element.prototype.animate;
beforeEach(() => {
  media = new Set(["(pointer: coarse)"]);
  window.matchMedia = ((q: string) => ({ matches: media.has(q), media: q })) as unknown as typeof window.matchMedia;
  Element.prototype.animate = function (this: Element, ...args: Parameters<Element["animate"]>): Animation {
    const a = realAnimate.apply(this, args);
    a.finished.catch(() => {});
    return a;
  };
});
afterEach(() => {
  window.matchMedia = realMatchMedia;
  Element.prototype.animate = realAnimate;
  document.body.replaceChildren();
});

describe("the pure parts", () => {
  it("the rubber band starts at 0, grows ever slower and never reaches its room", () => {
    expect(band(0)).toBe(0);
    const steps = [10, 50, 100, 300, 1000, 1e6].map(band);
    for (let i = 1; i < steps.length; i++) expect(steps[i]!).toBeGreaterThan(steps[i - 1]!);
    expect(steps.at(-1)!).toBeLessThan(90);
    expect(band(100) - band(50)).toBeLessThan(band(50) - band(0));
  });

  it("a pose slides below the fitted detent and grows above it, toward the sheet's own edge", () => {
    expect(pose(FIT, FIT, "top")).toEqual({ height: "400px", maxHeight: "400px", transform: "none" });
    expect(pose(300, FIT, "top")).toEqual({ height: "400px", maxHeight: "400px", transform: "translateY(-100px)" });
    expect(pose(300, FIT, "bottom")).toEqual({ height: "400px", maxHeight: "400px", transform: "translateY(100px)" });
    expect(pose(-GAP, FIT, "top")).toEqual({ height: "400px", maxHeight: "400px", transform: "translateY(-424px)" });
    expect(pose(600, FIT, "bottom")).toEqual({ height: "600px", maxHeight: "600px", transform: "none" });
  });

  it("a release rests by speed first, then by position", () => {
    // [fit, full, reach, speed] -> rest
    const cases: [number, number, number, number, number][] = [
      // a flick toward the edge closes from anywhere, skipping a detent
      [FIT, FULL, FULL, 0.6, -GAP],
      [FIT, FULL, FULL + 40, 2, -GAP],
      [FIT, FIT, 390, 0.51, -GAP],
      // a flick away goes up one detent from where the sheet is: never past one
      [FIT, FULL, 200, -0.8, FIT],
      [FIT, FULL, FIT, -0.8, FULL],
      [FIT, FULL, 500, -3, FULL],
      [FIT, FIT, FIT + 30, -1, FIT],
      // slow: the nearest, closed below two thirds of the fitted height
      [FIT, FULL, 267, 0, FIT],
      [FIT, FULL, 266, 0, -GAP],
      [FIT, FULL, 0, 0.5, -GAP],
      [FIT, FULL, 586, 0, FIT],
      [FIT, FULL, 587, 0, FULL],
      [FIT, FIT, FIT + 60, 0, FIT],
      [FIT, FULL, FULL + 50, -0.5, FULL],
    ];
    for (const [fit, full, reach, speed, want] of cases)
      expect([fit, full, reach, speed, rest(fit, full, reach, speed)]).toEqual([fit, full, reach, speed, want]);
  });

  it("the release timing copies shell.css's tokens (a Web Animation takes no var())", async () => {
    const fsName = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsName)) as {
      readFileSync(p: string, enc: "utf8"): string;
      existsSync(p: string): boolean;
    };
    const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
    const file = [`${cwd}/src/shell.css`, `${cwd}/apps/shell/src/shell.css`].find((f) => fs.existsSync(f))!;
    const root = /:root\s*\{([^}]*)\}/.exec(fs.readFileSync(file, "utf8"))![1]!;
    const token = (name: string): string => new RegExp(`${name}:\\s*([^;]+);`).exec(root)![1]!.trim();
    expect(token("--ease-out")).toBe(EASE_OUT);
    expect(token("--t-move")).toBe(`${MOVE_MS}ms`);
    expect(token("--t-fast")).toBe(`${FAST_MS}ms`);
  });
});

describe("a drag", () => {
  it("gives the sheet and its content their classes", () => {
    const w = world();
    expect(classes(w.sheet)).toEqual(["ui-sheet", "ui-top"]);
    expect(classes(w.list)).toEqual(["ui-scroll"]);
    expect(classes(world("bottom").sheet)).toEqual(["ui-bottom", "ui-sheet"]);
  });

  it("follows the finger 1:1 by scrubbing one paused animation, the scrim with it, and writes no style", () => {
    const w = world();
    const { moves } = press(w.head, 380, [377, 370, 330]);
    // The first two moves are within the slop: nothing yet, and the browser is not stopped.
    expect(moves[0]!.defaultPrevented).toBe(false);
    expect(moves[2]!.defaultPrevented).toBe(true);
    const a = only(w.sheet);
    const s = only(w.scrim);
    expect(a.playState).toBe("paused");
    expect(s.playState).toBe("paused");
    // Up 50 px from where it became a drag (370 -> 330 is 40 px; the drag starts at the move that crossed the slop).
    expect(a.currentTime).toBe(FIT - 40 + GAP);
    expect(s.currentTime).toBe(FIT - 40 + GAP);
    // One linear timeline over the whole reach: closed, fitted, full plus the band's room.
    const span = FULL + 90 + GAP;
    expect(timing(a).duration).toBe(span);
    const k = frames(a);
    expect(k).toHaveLength(3);
    expect(k[0]).toMatchObject({ height: "400px", maxHeight: "400px", transform: "translateY(-424px)" });
    expect(k[1]).toMatchObject({ height: "400px", maxHeight: "400px", transform: "none", offset: (FIT + GAP) / span });
    expect(k[2]).toMatchObject({ height: `${FULL + 90}px`, maxHeight: `${FULL + 90}px`, transform: "none" });
    expect(opacities(s)).toEqual([0, 1, 1]);
    expect(frames(s)[1]!.offset).toBe((FIT + GAP) / span);
    // Down past the fitted height: it grows.
    fire(w.head, "touchmove", 200, 420, 1100);
    expect(a.currentTime).toBe(FIT + 50 + GAP);
    // Transitions are off while it drags, and no style attribute appears anywhere.
    expect(w.sheet.classList.contains("ui-snap")).toBe(true);
    expect(w.scrim.classList.contains("ui-snap")).toBe(true);
    expect(document.querySelectorAll("[style]")).toHaveLength(0);
  });

  it("stretches past its last detent as a rubber band, and never past the closed pose", () => {
    const w = world("top", 200); // the content fits: no full detent
    press(w.head, 300, [320, 500]);
    const a = only(w.sheet);
    expect(a.currentTime).toBeCloseTo(300 + band(180) + GAP, 6);
    fire(w.head, "touchmove", 200, -2000, 1200);
    expect(a.currentTime).toBe(0);
  });

  it("a bottom sheet is the mirror: down closes, up grows", () => {
    const w = world("bottom");
    press(w.head, 500, [510, 560]);
    const a = only(w.sheet);
    expect(a.currentTime).toBe(FIT - 50 + GAP);
    expect(frames(a)[0]).toMatchObject({ transform: "translateY(424px)" });
    fire(w.head, "touchmove", 200, 400, 1100);
    expect(a.currentTime).toBe(FIT + 110 + GAP);
  });

  it("ignores a second finger", () => {
    const w = world();
    press(w.head, 380, [370, 350]);
    const a = only(w.sheet);
    fire(w.head, "touchstart", 300, 100, 1100, { id: 1 });
    fire(w.head, "touchmove", 300, 600, 1110, { id: 1 });
    expect(a.currentTime).toBe(FIT - 20 + GAP);
    fire(w.head, "touchend", 300, 600, 1120, { id: 1 });
    expect(only(w.sheet)).toBe(a);
    expect(a.playState).toBe("paused");
  });
});

describe("the browser keeps its own gestures", () => {
  it("a sideways move is never a drag", () => {
    const w = world();
    const { moves } = press(w.head, 380, [378, 375], 1000);
    fire(w.head, "touchmove", 260, 370, 1100);
    expect(anims(w.sheet)).toHaveLength(0);
    // Decided for the whole press: a later vertical move does not take it.
    const late = fire(w.head, "touchmove", 260, 200, 1200);
    expect(late.defaultPrevented).toBe(false);
    expect(moves.some((m) => m.defaultPrevented)).toBe(false);
    expect(anims(w.sheet)).toHaveLength(0);
  });

  it("a press at the left or right side of the screen is the back swipe's", () => {
    const w = world();
    for (const x of [10, innerWidth - 10]) {
      fire(w.head, "touchstart", x, 380, 1000);
      const m = fire(w.head, "touchmove", x, 300, 1016);
      fire(w.head, "touchend", x, 300, 1032);
      expect(m.defaultPrevented).toBe(false);
      expect(anims(w.sheet)).toHaveLength(0);
    }
  });

  it("a move that the browser has already taken (not cancelable) stays the browser's", () => {
    const w = world();
    fire(w.head, "touchstart", 200, 380, 1000);
    fire(w.head, "touchmove", 200, 330, 1016, { cancelable: false });
    expect(anims(w.sheet)).toHaveLength(0);
  });

  it("only where the main pointer is coarse, and only while the owner says it may", () => {
    const w = world();
    media.clear();
    press(w.head, 380, [330]);
    fire(w.head, "touchend", 200, 330, 1100);
    expect(anims(w.sheet)).toHaveLength(0);
    media.add("(pointer: coarse)");
    w.setActive(false);
    press(w.head, 380, [330]);
    fire(w.head, "touchend", 200, 330, 1100);
    expect(anims(w.sheet)).toHaveLength(0);
    w.setActive(true);
    press(w.head, 380, [330]);
    expect(anims(w.sheet)).toHaveLength(1);
  });
});

describe("the scroll handoff", () => {
  // The top sheet: up is toward its edge (close), down away from it (grow).
  it("content that can scroll the way the finger goes scrolls, for the whole press", () => {
    const w = world();
    w.scroll(200);
    for (const ys of [[370], [430]]) {
      const { moves, t } = press(w.list.firstElementChild!, 400, ys);
      expect(moves[0]!.defaultPrevented).toBe(false);
      fire(w.list, "touchmove", 200, 100, t + 16);
      fire(w.list, "touchend", 200, 100, t + 32);
      expect(anims(w.sheet)).toHaveLength(0);
    }
  });

  it("at its edge the way the finger goes, the sheet takes over, and the content keeps its scroll", () => {
    const w = world();
    // At the top, the finger goes down: the sheet grows.
    let { moves, t } = press(w.list, 400, [450]);
    expect(moves[0]!.defaultPrevented).toBe(true);
    expect(only(w.sheet).currentTime).toBe(FIT + GAP);
    fire(w.list, "touchend", 200, 450, t + 200);
    for (const a of anims(w.sheet)) a.cancel();
    w.drag.reset();
    // At the end, the finger goes up: the sheet closes. Measuring the full detent clamps the offset (a taller view);
    // the drag puts it back.
    w.scroll(LIST_CONTENT - LIST_FIT);
    ({ moves, t } = press(w.list, 400, [350]));
    expect(moves[0]!.defaultPrevented).toBe(true);
    expect(only(w.sheet).currentTime).toBe(FIT + GAP);
    expect(w.scrollTop()).toBe(LIST_CONTENT - LIST_FIT);
  });

  it("content that does not overflow never scrolls and gives no full detent", () => {
    const w = world("top", 200);
    const { t } = press(w.list, 400, [460]);
    expect(timing(only(w.sheet)).duration).toBe(300 + 90 + GAP);
    fire(w.list, "touchend", 200, 460, t + 200);
    expect(rest(300, 300, 360, 0)).toBe(300);
  });
});

describe("the release", () => {
  it("rests on the nearest detent: back to fitted, then on to full, with the classes as the last pose", async () => {
    const w = world();
    let { t } = press(w.head, 380, [370, 340]);
    fire(w.head, "touchend", 200, 340, t + 200); // rested: no speed
    let a = only(w.sheet);
    expect(a.playState).toBe("running");
    expect(timing(a).duration).toBe(MOVE_MS);
    expect((a.effect as KeyframeEffect).getTiming().easing).toBe(EASE_OUT);
    expect(frames(a).map((f) => f["transform"])).toEqual(["translateY(-30px)", "none"]);
    await land(w);
    expect(w.closed).toBe(0);
    expect(anims(w.sheet)).toHaveLength(0);
    expect(anims(w.scrim)).toHaveLength(0);
    expect(classes(w.sheet)).toEqual(["ui-sheet", "ui-top"]);
    expect(classes(w.scrim)).toEqual([]);
    // Pulled down past the middle of fitted and full: full.
    ({ t } = press(w.head, 380, [390, 700]));
    fire(w.head, "touchend", 200, 700, t + 200);
    a = only(w.sheet);
    expect(frames(a).at(-1)).toMatchObject({ height: `${FULL}px` });
    await land(w);
    expect(classes(w.sheet)).toEqual(["ui-full", "ui-sheet", "ui-top"]);
    // From full, a drag starts at full; a slow release past the middle goes to fitted.
    ({ t } = press(w.head, 760, [750, 500]));
    expect(only(w.sheet).currentTime).toBe(FULL - 250 + GAP);
    fire(w.head, "touchend", 200, 500, t + 200);
    await land(w);
    expect(classes(w.sheet)).toEqual(["ui-sheet", "ui-top"]);
    expect(document.querySelectorAll("[style]")).toHaveLength(0);
  });

  it("released past a third toward its edge, it closes: close() once, after the sheet is out of sight", async () => {
    const w = world();
    const { t } = press(w.head, 380, [370, 220]);
    fire(w.head, "touchend", 200, 220, t + 200);
    const a = only(w.sheet);
    expect(frames(a).at(-1)).toMatchObject({ transform: "translateY(-424px)" });
    expect(opacities(only(w.scrim))).toEqual([(FIT - 150 + GAP) / (FIT + GAP), 0]);
    expect(w.closed).toBe(0);
    expect(w.sheet.classList.contains("ui-snap")).toBe(true);
    await land(w);
    expect(w.closed).toBe(1);
    expect(anims(w.sheet)).toHaveLength(0);
    expect(classes(w.sheet)).toEqual(["ui-sheet", "ui-top"]);
  });

  it("a flick toward the edge closes from full, as fast as the finger went", async () => {
    const w = world();
    let { t } = press(w.head, 380, [390, 700]);
    fire(w.head, "touchend", 200, 700, t + 200);
    await land(w);
    expect(w.sheet.classList.contains("ui-full")).toBe(true);
    // 20 px every 10 ms up: 2 px/ms toward the edge, released at once.
    fire(w.head, "touchstart", 200, 760, 5000);
    for (let i = 1; i <= 6; i++) fire(w.head, "touchmove", 200, 760 - 20 * i, 5000 + 10 * i);
    fire(w.head, "touchend", 200, 640, 5065);
    const a = only(w.sheet);
    expect(frames(a).at(-1)).toMatchObject({ transform: "translateY(-424px)" });
    // From the reach at release (FULL - 114 after the slop) to closed at 2 px/ms, within 140 and MOVE_MS.
    expect(timing(a).duration).toBe(Math.min(Math.max((FULL - 114 + GAP) / 2, 140), MOVE_MS));
    await land(w);
    expect(w.closed).toBe(1);
    expect(w.sheet.classList.contains("ui-full")).toBe(false);
    // A flick away from fitted grows to full.
    ({ t } = press(w.head, 380, [390]));
    for (let i = 1; i <= 5; i++) fire(w.head, "touchmove", 200, 390 + 15 * i, t + 10 * i);
    fire(w.head, "touchend", 200, 465, t + 55);
    await land(w);
    expect(w.sheet.classList.contains("ui-full")).toBe(true);
  });

  it("ends with the touch's default stopped, so a drag that ends on a button is no tap", () => {
    const w = world();
    const { t } = press(w.list, 400, [450]);
    expect(fire(w.list, "touchend", 200, 450, t + 200).defaultPrevented).toBe(true);
    // A tap (no drag) keeps its click.
    const w2 = world();
    fire(w2.head, "touchstart", 200, 380, 1000);
    expect(fire(w2.head, "touchend", 200, 380, 1050).defaultPrevented).toBe(false);
  });

  it("a cancelled touch goes back to the detent it began at, never closed", async () => {
    const w = world();
    press(w.head, 380, [370, 100]);
    fire(w.head, "touchcancel", 200, 100, 1300);
    expect(frames(only(w.sheet)).at(-1)).toMatchObject({ transform: "none", height: "400px" });
    await land(w);
    expect(w.closed).toBe(0);
  });

  it("a press while the release runs is ignored", () => {
    const w = world();
    const { t } = press(w.head, 380, [370, 340]);
    fire(w.head, "touchend", 200, 340, t + 200);
    const a = only(w.sheet);
    press(w.head, 380, [300, 200], 3000);
    expect(only(w.sheet)).toBe(a);
  });

  it("under reduced motion it still follows the finger, and the release fades instead of sliding", async () => {
    const w = world();
    media.add("(prefers-reduced-motion: reduce)");
    let { t } = press(w.head, 380, [370, 340]);
    expect(only(w.sheet).currentTime).toBe(FIT - 30 + GAP);
    fire(w.head, "touchend", 200, 340, t + 200);
    let a = only(w.sheet);
    expect(timing(a).duration).toBe(2 * FAST_MS);
    expect(frames(a).map((f) => [Number(f["opacity"]), f["transform"]])).toEqual([
      [1, "translateY(-30px)"],
      [0, "translateY(-30px)"],
      [0, "none"],
      [1, "none"],
    ]);
    await land(w);
    ({ t } = press(w.head, 380, [370, 200]));
    fire(w.head, "touchend", 200, 200, t + 200);
    a = only(w.sheet);
    expect(timing(a).duration).toBe(FAST_MS);
    expect(frames(a).map((f) => [Number(f["opacity"]), f["transform"]])).toEqual([
      [1, "translateY(-170px)"],
      [0, "translateY(-170px)"],
    ]);
    await land(w);
    expect(w.closed).toBe(1);
  });
});

describe("reset and destroy", () => {
  it("reset() ends a drag or a release where it is, at the fitted detent, with no close", async () => {
    const w = world();
    press(w.head, 380, [370, 600]);
    w.drag.reset();
    expect(anims(w.sheet)).toHaveLength(0);
    expect(anims(w.scrim)).toHaveLength(0);
    // The finger that is still down moves nothing now.
    fire(w.head, "touchmove", 200, 500, 1200);
    fire(w.head, "touchend", 200, 500, 1300);
    expect(anims(w.sheet)).toHaveLength(0);
    // A release that reset() stops never closes, and the full detent goes.
    const { t } = press(w.head, 380, [390, 700]);
    fire(w.head, "touchend", 200, 700, t + 200);
    await land(w);
    expect(w.sheet.classList.contains("ui-full")).toBe(true);
    const r = press(w.head, 760, [750, 300]);
    fire(w.head, "touchend", 200, 300, r.t + 200);
    w.drag.reset();
    await new Promise((res) => setTimeout(res, 0));
    expect(w.closed).toBe(0);
    expect(classes(w.sheet)).toEqual(["ui-sheet", "ui-top"]);
    expect(classes(w.scrim)).toEqual([]);
  });

  it("the owner's close() may reset() in the middle of the landing", async () => {
    document.body.replaceChildren();
    const sheet = document.createElement("div");
    document.body.append(sheet);
    Object.defineProperty(sheet, "offsetHeight", { get: () => FIT });
    let closes = 0;
    const drag: SheetDrag = sheetDrag({
      edge: "bottom",
      sheet,
      active: () => true,
      close: () => (closes++, drag.reset()),
    });
    fire(sheet, "touchstart", 200, 500, 1000);
    fire(sheet, "touchmove", 200, 510, 1016);
    fire(sheet, "touchmove", 200, 800, 1032);
    fire(sheet, "touchend", 200, 800, 1200);
    for (const a of sheet.getAnimations()) a.finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(closes).toBe(1);
    expect(sheet.getAnimations()).toHaveLength(0);
    expect(classes(sheet)).toEqual(["ui-bottom", "ui-sheet"]);
  });

  it("destroy() ends a drag and takes the listeners away", () => {
    const w = world();
    press(w.head, 380, [370, 330]);
    w.drag.destroy();
    expect(anims(w.sheet)).toHaveLength(0);
    expect(classes(w.sheet)).toEqual(["ui-sheet", "ui-top"]);
    press(w.head, 380, [370, 330]);
    expect(anims(w.sheet)).toHaveLength(0);
  });
});
