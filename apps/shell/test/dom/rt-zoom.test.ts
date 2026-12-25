// The photo viewer for <img data-k-zoom> (ARCHITECTURE 9.12) under happy-dom: opening by click and key, the
// dialog's roles and labels, groups, the gestures' outcomes, CSSOM only, no other image, reduced motion, and its
// entries with and without navigation. Real gestures and the top layer are the browser probe's (DEV 2).
import { imageProxyUrl } from "@kartka/proto/images";
import { ORIGIN } from "@kartka/site/hosts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import rtSource from "../../../core/src/generated/rt.gen.ts";
import { installImageProxy } from "../../src/rt/images.ts";
import { installZoom, zoomKey, type ZoomControl } from "../../src/rt/zoom.ts";
import { click, connect, esc, stopAll, task, tick } from "./rt-fakes.ts";

const PAGE = "/abcdefghijkl/CT/v1-abcdefgh/index.html";

function img(src: string, alt: string, group = ""): HTMLImageElement {
  const im = document.createElement("img");
  im.setAttribute("src", src);
  im.alt = alt;
  im.setAttribute("data-k-zoom", group);
  document.body.append(im);
  return im;
}
function gallery(): HTMLImageElement[] {
  return [img("p1.webp", "Kitchen"), img("p2.webp", "Garden"), img("p3.webp", ""), img("g1.webp", "Gate", "yard")];
}
const box = (): HTMLDialogElement => document.querySelector("dialog")!;
const big = (): HTMLImageElement => box().querySelector("img")!;
const button = (label: string): HTMLButtonElement => box().querySelector(`button[aria-label="${label}"]`)!;
const counter = (): string => box().querySelector("[aria-live]")!.textContent ?? "";
const shown = (b: HTMLElement): string => b.style.getPropertyValue("display");

function pointer(type: string, target: Element, id: number, x: number, y: number): void {
  target.dispatchEvent(
    new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: id, clientX: x, clientY: y }),
  );
}
function tap(target: Element, x = 100, y = 100): void {
  pointer("pointerdown", target, 1, x, y);
  pointer("pointerup", target, 1, x, y);
}

let zooms: ZoomControl[] = [];
function standalone(): { z: ZoomControl; hooks: { opened: string[]; moved: string[]; closed: number } } {
  const hooks = { opened: [] as string[], moved: [] as string[], closed: 0 };
  const z = installZoom({
    opened: (k) => hooks.opened.push(k),
    moved: (k) => hooks.moved.push(k),
    closed: () => hooks.closed++,
  });
  zooms.push(z);
  return { z, hooks };
}

beforeEach(() => {
  history.replaceState(null, "", PAGE);
});
afterEach(() => {
  for (const z of zooms) z.stop();
  zooms = [];
  stopAll();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  history.replaceState(null, "", "/");
});

describe("the viewer", () => {
  it("opens on a click with roles, labels, the image and a counter, and gives the focus back at close", () => {
    const { hooks } = standalone();
    const [, two] = gallery();
    expect(click(two!)).toBe(true);
    const d = box();
    expect(d.open).toBe(true);
    expect([d.getAttribute("role"), d.getAttribute("aria-modal"), d.getAttribute("aria-label")]).toEqual([
      "dialog",
      "true",
      "Garden",
    ]);
    expect([big().getAttribute("src"), big().alt]).toEqual([two!.src, "Garden"]);
    expect(counter()).toBe("2 / 3");
    expect([shown(button("Previous photo")), shown(button("Next photo"))]).toEqual(["block", "block"]);
    expect(button("Close").textContent).toBe("×");
    expect(document.activeElement).toBe(button("Close"));
    expect(hooks.opened).toEqual(["1:"]);

    button("Close").click();
    expect(d.open).toBe(false);
    expect(document.activeElement).toBe(two);
    expect(hooks.closed).toBe(1);
  });

  it("names an image without alt text 'Photo', and opens with Enter or Space on a focusable image", async () => {
    standalone();
    const [, , three] = gallery();
    await tick();
    expect(three!.getAttribute("tabindex")).toBe("0");
    three!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    expect(box().getAttribute("aria-label")).toBe("Photo");
    box().close();
    const late = img("p4.webp", "Late", "later");
    late.setAttribute("tabindex", "-1");
    const later = img("p5.webp", "Later", "later");
    await tick();
    expect([late.getAttribute("tabindex"), later.getAttribute("tabindex")]).toEqual(["-1", "0"]);
    later.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
    expect([box().open, counter()]).toEqual([true, "2 / 2"]);
  });

  it("moves inside its group only: buttons, arrow keys, and the ends", () => {
    const { hooks } = standalone();
    const [one, , three, gate] = gallery();
    click(one!);
    expect(shown(button("Previous photo"))).toBe("none");
    button("Next photo").click();
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    expect([counter(), big().src, shown(button("Next photo"))]).toEqual(["3 / 3", three!.src, "none"]);
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    box().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
    expect(hooks.moved).toEqual(["1:", "2:", "1:"]);
    box().close();
    click(gate!);
    expect([counter(), shown(button("Previous photo")), shown(button("Next photo"))]).toEqual(["", "none", "none"]);
    expect(zoomKey(gate!, document)).toBe("0:yard");
  });

  it("does not open on a prevented click, a modified button, or a plain image", () => {
    const { hooks } = standalone();
    const [one] = gallery();
    one!.addEventListener("click", (e) => e.preventDefault(), { once: true });
    click(one!);
    click(one!, { button: 1 });
    const plain = document.createElement("img");
    plain.src = "x.webp";
    document.body.append(plain);
    click(plain);
    expect(document.querySelector("dialog")?.open ?? false).toBe(false);
    expect(hooks.opened).toEqual([]);
  });

  it("show and close from outside: no opened hook; a missing image gives false", () => {
    const { z, hooks } = standalone();
    const gate = gallery()[3]!;
    expect(z.show("0:yard")).toBe(true);
    expect([z.open, big().src]).toEqual(["0:yard", gate.src]);
    expect(z.show("2:")).toBe(true);
    expect(z.open).toBe("2:");
    expect([z.show("9:"), z.show("0:nope"), z.show("bad")]).toEqual([false, false, false]);
    z.close();
    expect([z.open, hooks.opened, hooks.closed]).toEqual([null, [], 1]);
    expect(z.owns(box())).toBe(true);
    expect(z.owns(document.createElement("dialog"))).toBe(false);
  });
});

describe("gestures", () => {
  it("double-tap zooms in at the point and out again; a tap on the dark area closes", () => {
    standalone();
    click(gallery()[0]!);
    tap(big());
    tap(big());
    expect(big().style.getPropertyValue("transform")).toContain("scale(2.5)");
    tap(big());
    tap(big());
    expect(big().style.getPropertyValue("transform")).toContain("scale(1)");
    tap(box());
    expect(box().open).toBe(false);
  });

  it("a swipe sideways moves through the group, a swipe down closes, a pinch zooms up to 4×", () => {
    const { hooks } = standalone();
    click(gallery()[0]!);
    pointer("pointerdown", big(), 1, 300, 200);
    pointer("pointermove", big(), 1, 200, 205);
    pointer("pointerup", big(), 1, 200, 205);
    expect(counter()).toBe("2 / 3");
    pointer("pointerdown", big(), 1, 100, 200);
    pointer("pointermove", big(), 1, 180, 200);
    pointer("pointerup", big(), 1, 180, 200);
    expect(hooks.moved).toEqual(["1:", "0:"]);

    pointer("pointerdown", big(), 1, 100, 100);
    pointer("pointerdown", big(), 2, 200, 100);
    pointer("pointermove", big(), 2, 300, 100);
    expect(big().style.getPropertyValue("transform")).toContain("scale(2)");
    pointer("pointermove", big(), 2, 900, 100);
    expect(big().style.getPropertyValue("transform")).toContain("scale(4)");
    pointer("pointerup", big(), 2, 900, 100);
    pointer("pointerup", big(), 1, 100, 100);
    // A pinch is never a swipe or a tap.
    expect([box().open, counter()]).toEqual([true, "1 / 3"]);

    // happy-dom's WheelEvent has no modifier keys.
    const wheel = new WheelEvent("wheel", { deltaY: 1000, bubbles: true, cancelable: true });
    Object.defineProperty(wheel, "ctrlKey", { value: true });
    big().dispatchEvent(wheel);
    expect(wheel.defaultPrevented).toBe(true);
    expect(big().style.getPropertyValue("transform")).toContain("scale(1)");
    pointer("pointerdown", big(), 1, 100, 100);
    pointer("pointermove", big(), 1, 100, 200);
    pointer("pointerup", big(), 1, 100, 200);
    expect(box().open).toBe(false);
  });
});

describe("styles, network, motion", () => {
  it("sets every style through CSSOM: no style attribute and no <style> in rt.js", () => {
    // happy-dom itself writes the attribute from CSSOM, so the check reads the bundle; a browser's CSSOM does not.
    // (rt/images.ts hooks the cssText setter to rewrite page styles, so the bundle has that word.)
    expect(rtSource).not.toMatch(
      /setAttribute\(\s*["'`]style|insertRule|adoptedStyleSheets|createElement\(\s*["'`]style/i,
    );
    standalone();
    click(gallery()[1]!);
    tap(big());
    tap(big());
    expect(document.querySelectorAll("style")).toHaveLength(0);
    expect(box().style.getPropertyValue("position")).toBe("fixed");
    expect(box().style.getPropertyPriority("position")).toBe("important");
  });

  it("loads no other image: one <img> of its own, the opener's URL, no srcset", () => {
    standalone();
    const before = document.querySelectorAll("img").length;
    const [one] = gallery();
    one!.setAttribute("srcset", "p1@2x.webp 2x");
    click(one!);
    button("Next photo").click();
    expect(document.querySelectorAll("img")).toHaveLength(before + 5);
    expect(box().querySelectorAll("img")).toHaveLength(1);
    expect(big().hasAttribute("srcset")).toBe(false);
  });

  it("an image behind the proxy opens with the same proxy URL", () => {
    const outside = "https://pics.test/a.png";
    const mac = "A".repeat(22);
    const proxied = imageProxyUrl(ORIGIN.content, mac, outside);
    const undo = installImageProxy({ o: ORIGIN.content, u: [[outside, mac]] });
    try {
      standalone();
      const im = img(outside, "Outside");
      expect(im.getAttribute("src")).toBe(proxied);
      click(im);
      expect(big().getAttribute("src")).toBe(proxied);
    } finally {
      undo();
    }
  });

  it("fades in unless the person asked for reduced motion", () => {
    const animate = vi.fn();
    Element.prototype.animate = animate as unknown as Element["animate"];
    try {
      vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("reduce") }));
      standalone();
      click(gallery()[0]!);
      button("Next photo").click();
      expect(animate).not.toHaveBeenCalled();
      box().close();
      vi.stubGlobal("matchMedia", () => ({ matches: false }));
      click(document.querySelector<HTMLImageElement>("img[data-k-zoom]")!);
      expect(animate).toHaveBeenCalledWith([{ opacity: 0 }, { opacity: 1 }], 150);
    } finally {
      delete (Element.prototype as { animate?: unknown }).animate;
    }
  });
});

describe("with navigation", () => {
  it("opening pushes a zoom entry, a move replaces it, and the close button steps back", async () => {
    const s = connect();
    await task();
    click(gallery()[0]!);
    await tick();
    button("Next photo").click();
    await tick();
    button("Close").click();
    await tick();
    expect(s.nav().map((r) => [r.method, r.params])).toStrictEqual([
      ["nav.replace", { kind: "view", e: expect.any(String), h: "" }],
      ["nav.ready", undefined],
      ["ui.pos", { y: 0 }],
      ["nav.push", { kind: "zoom", z: "0:" }],
      ["ui.pos", { y: 0 }],
      ["nav.replace", { kind: "zoom", z: "1:" }],
      ["nav.step", { n: -1 }],
    ]);
  });

  it("nav.state without z closes it with no step; with z opens it with no push; Esc is the dialog's", async () => {
    const s = connect();
    await task();
    const e = s.all("nav.replace")[0]!.params.e;
    gallery();
    s.notify("nav.state", { i: 1, e, h: "", z: "2:" });
    await tick();
    expect([box().open, counter()]).toEqual([true, "3 / 3"]);
    esc(box());
    await task();
    s.notify("nav.state", { i: 0, e, h: "" });
    await tick();
    expect(box().open).toBe(false);
    expect(s.all("nav.push")).toEqual([]);
    expect(s.all("nav.step")).toEqual([]);
  });

  it("a refused push closes with no step; a viewer closed before the answer steps back when it comes", async () => {
    const s = connect({ pushes: [{ pushed: false, i: 0 }] });
    await task();
    click(gallery()[0]!);
    await tick();
    button("Close").click();
    await tick();
    expect(s.all("nav.step")).toEqual([]);
    stopAll();
    document.body.innerHTML = "";

    const t = connect({ manual: ["nav.push"] });
    await task();
    click(gallery()[0]!);
    button("Close").click();
    await tick();
    expect(t.all("nav.step")).toEqual([]);
    t.reply(t.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await tick();
    expect(t.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
  });

  it("a nav.state from before its push (a step the shell was still doing) leaves a new viewer open", async () => {
    const s = connect({ manual: ["nav.push"] });
    await task();
    const e = s.all("nav.replace")[0]!.params.e;
    click(gallery()[0]!);
    await tick();
    s.notify("nav.state", { i: 0, e, h: "" });
    await tick();
    expect(box().open).toBe(true);
    s.reply(s.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await tick();
    expect([box().open, s.all("nav.step")]).toEqual([true, []]);
    // Its entry is current: the close button steps back.
    button("Close").click();
    await tick();
    expect(s.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
  });

  it("a nav.state from before a zoom push still changes the view under it; the viewer stays", async () => {
    const s = connect({ manual: ["nav.push"] });
    await task();
    const base = s.all("nav.replace")[0]!.params.e;
    history.pushState({ tab: 2 }, "", "#tab2");
    await tick();
    s.reply(s.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await tick();
    click(gallery()[0]!);
    await tick();
    s.notify("nav.state", { i: 0, e: base, h: "" });
    await tick();
    expect([location.hash, box().open]).toEqual(["", true]);
  });

  it("a photo the person moved to before the push answer came still reaches the entry", async () => {
    const s = connect({ manual: ["nav.push"] });
    await task();
    click(gallery()[0]!);
    button("Next photo").click();
    await tick();
    expect(s.all("nav.replace").filter((r) => r.params.kind === "zoom")).toEqual([]);
    s.reply(s.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await tick();
    expect(
      s
        .all("nav.replace")
        .filter((r) => r.params.kind === "zoom")
        .map((r) => r.params),
    ).toStrictEqual([{ kind: "zoom", z: "1:" }]);
  });

  it("a new frame at a zoom entry opens it once the image is in the page", async () => {
    vi.useFakeTimers();
    const s = connect({ at: { i: 1, e: "abc.1", h: "", z: "1:" } });
    const animate = vi.fn();
    Element.prototype.animate = animate as unknown as Element["animate"];
    try {
      vi.stubGlobal("matchMedia", () => ({ matches: false }));
      await vi.advanceTimersByTimeAsync(250);
      expect(document.querySelector("dialog")?.open ?? false).toBe(false);
      // The shell shows the frame at nav.ready: not before the photo is open again.
      expect(s.all("nav.ready")).toEqual([]);
      gallery();
      await vi.advanceTimersByTimeAsync(150);
      expect([box().open, counter()]).toEqual([true, "2 / 3"]);
      expect(s.all("nav.ready")).toHaveLength(1);
      expect(s.all("nav.push")).toEqual([]);
      // Opened again for a rebuilt frame: no fade, so nothing changes when the frame shows.
      expect(animate).not.toHaveBeenCalled();
    } finally {
      delete (Element.prototype as { animate?: unknown }).animate;
      vi.useRealTimers();
    }
  });

  it("a new frame sends nav.ready when rt gives up on a zoom whose image never comes", async () => {
    vi.useFakeTimers();
    const s = connect({ at: { i: 1, e: "abc.1", h: "", z: "4:" } });
    await vi.advanceTimersByTimeAsync(2900);
    expect(s.all("nav.ready")).toEqual([]);
    await vi.advanceTimersByTimeAsync(300);
    expect(s.all("nav.ready")).toHaveLength(1);
    expect(document.querySelector("dialog")?.open ?? false).toBe(false);
    vi.useRealTimers();
  });

  it("without nav it still opens and closes, and sends nothing", async () => {
    const s = connect({ nav: null });
    await task();
    click(gallery()[0]!);
    button("Close").click();
    await tick();
    expect(s.nav()).toEqual([]);
  });
});
