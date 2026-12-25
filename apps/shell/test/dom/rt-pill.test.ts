// The back pill's two questions to rt (ARCHITECTURE 9.13 item 5, decision 121 «Розумна»): `nav.top` in the port
// message becomes `--kartka-top` on the page's root before nav.ready, and `nav.probe` gets `nav.busy` from the corner
// sampler (rt/dom.ts cornerBusy). happy-dom has no layout, so each test element carries its boxes: `data-box`, and
// `data-text` for its own text's line box ("x,y,w,h", CSS px).
import { NAV_PROBE_PX_MAX, NAV_TOP_MAX, NAV_VERSION } from "@kartka/proto/nav";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { probeOf } from "../../src/rt/bridge.ts";
import { cornerBusy } from "../../src/rt/dom.ts";
import { connect, stopAll, task, tick } from "./rt-fakes.ts";

const PAGE = "/abcdefghijkl/CT/v1-abcdefgh/index.html";
/** The open pill over "Shopping list": 8 px from the corner, 36 px tall. */
const PILL = { x: 8, y: 8, w: 150, h: 36 };

const rect = (v: string | null): DOMRect | null => {
  if (v === null) return null;
  const [x, y, w, h] = v.split(",").map(Number) as [number, number, number, number];
  return new DOMRect(x, y, w, h);
};
const inside = (b: DOMRect, x: number, y: number): boolean => x >= b.left && x < b.right && y >= b.top && y < b.bottom;
const depth = (el: Element): number => (el.parentElement === null ? 0 : 1 + depth(el.parentElement));

let points = 0;

beforeEach(() => {
  history.replaceState(null, "", PAGE);
  points = 0;
  // The hit test: every element whose box holds the point, the topmost first, then body and html (as a browser does).
  // happy-dom has none; it goes on the document itself.
  Object.defineProperty(document, "elementsFromPoint", {
    configurable: true,
    value(this: Document, x: number, y: number): Element[] {
      points++;
      const hit = [...this.querySelectorAll("[data-box]")].filter((el) => {
        const s = (el as HTMLElement).style;
        return (
          s.visibility !== "hidden" && s.pointerEvents !== "none" && inside(rect(el.getAttribute("data-box"))!, x, y)
        );
      });
      return [...hit.sort((a, b) => depth(b) - depth(a)), this.body, this.documentElement];
    },
  });
  // A text node's line boxes: its parent's `data-text`.
  vi.spyOn(Range.prototype, "getClientRects").mockImplementation(function (this: Range) {
    const b = rect((this.startContainer as Node).parentElement?.getAttribute("data-text") ?? null);
    return (b === null ? [] : [b]) as unknown as DOMRectList;
  });
});

afterEach(() => {
  stopAll();
  vi.restoreAllMocks();
  delete (document as { elementsFromPoint?: unknown }).elementsFromPoint;
  document.body.innerHTML = "";
  document.documentElement.removeAttribute("style");
  history.replaceState(null, "", "/");
});

/** An element in `parent` with its box, its own text's box and an inline style. */
function el(
  tag: string,
  box: string,
  opts: { text?: string; at?: string; style?: string; parent?: Element; attrs?: Record<string, string> } = {},
): HTMLElement {
  const e = document.createElement(tag);
  e.setAttribute("data-box", box);
  if (opts.text !== undefined) {
    e.textContent = opts.text;
    e.setAttribute("data-text", opts.at ?? box);
  }
  if (opts.style !== undefined) e.setAttribute("style", opts.style);
  for (const [k, v] of Object.entries(opts.attrs ?? {})) e.setAttribute(k, v);
  (opts.parent ?? document.body).append(e);
  return e;
}

describe("cornerBusy: what lies under the open pill", () => {
  it("a title there is busy; its plain header box alone is free", () => {
    const header = el("header", "0,0,390,120", { style: "background: #06c" });
    expect(cornerBusy(PILL)).toBe(false);
    el("h1", "16,12,358,40", { text: "Weekend groceries", at: "16,14,260,36", parent: header });
    expect(cornerBusy(PILL)).toBe(true);
  });

  it("only the text's own line boxes count: a wide heading whose text sits to the right is free", () => {
    const header = el("header", "0,0,390,120");
    el("h1", "0,8,390,40", { text: "Total", at: "300,10,80,36", parent: header });
    expect(cornerBusy(PILL)).toBe(false);
  });

  it("a button, a link, an image, an svg, a [role=button] and a [tabindex] are busy with no text of their own", () => {
    for (const [tag, attrs] of [
      ["button", {}],
      ["a", { href: "#x" }],
      ["img", { alt: "" }],
      ["svg", {}],
      ["div", { role: "button" }],
      ["span", { tabindex: "0" }],
      ["input", {}],
      ["canvas", {}],
    ] as const) {
      document.body.innerHTML = "";
      el(tag, "10,12,24,24", { attrs });
      expect(cornerBusy(PILL), tag).toBe(true);
    }
  });

  it("an empty corner is free, and a control away from it too", () => {
    expect(cornerBusy(PILL)).toBe(false);
    el("button", "200,12,60,24");
    el("p", "16,200,300,20", { text: "Far below" });
    expect(cornerBusy(PILL)).toBe(false);
  });

  it("a hidden or transparent element is free, also under a transparent parent", () => {
    el("h1", "16,12,300,40", { text: "Hidden", style: "visibility: hidden" });
    el("button", "10,12,24,24", { style: "opacity: 0" });
    const wrap = el("div", "0,0,390,60", { style: "opacity: 0" });
    el("span", "16,14,120,20", { text: "Inside", parent: wrap });
    expect(cornerBusy(PILL)).toBe(false);
  });

  it("decides without checkVisibility too (an older engine): the computed style", () => {
    const keep = Object.getOwnPropertyDescriptor(Element.prototype, "checkVisibility");
    Object.defineProperty(Element.prototype, "checkVisibility", { configurable: true, value: undefined });
    try {
      el("button", "10,12,24,24", { style: "opacity: 0" });
      expect(cornerBusy(PILL)).toBe(false);
      el("h1", "16,12,300,40", { text: "Seen" });
      expect(cornerBusy(PILL)).toBe(true);
    } finally {
      if (keep === undefined) delete (Element.prototype as { checkVisibility?: unknown }).checkVisibility;
      else Object.defineProperty(Element.prototype, "checkVisibility", keep);
    }
  });

  it("a header with padding-top: var(--kartka-top, 0px) leaves the corner free (its title starts at 52 px)", () => {
    document.documentElement.style.setProperty("--kartka-top", "52px");
    const header = el("header", "0,0,390,120", { style: "padding-top: var(--kartka-top, 0px)" });
    el("h1", "16,52,358,40", { text: "Weekend groceries", at: "16,54,260,36", parent: header });
    expect(cornerBusy(PILL)).toBe(false);
    // The same header with no room: busy.
    header.querySelector("h1")!.setAttribute("data-box", "16,12,358,40");
    header.querySelector("h1")!.setAttribute("data-text", "16,14,260,36");
    expect(cornerBusy(PILL)).toBe(true);
  });

  it("stays cheap: one grid of about 12 px over the rectangle", () => {
    cornerBusy(PILL);
    expect(points).toBe(Math.ceil(150 / 12) * Math.ceil(36 / 12));
  });
});

describe("probeOf: the nav.probe params", () => {
  it("takes exactly n, x, y, w and h in their ranges", () => {
    for (const p of [
      { n: 0, ...PILL },
      { n: 7, x: 0, y: 0, w: 0, h: 0 },
      { n: 1, x: NAV_PROBE_PX_MAX, y: 1.5, w: 36, h: 36 },
    ]) {
      expect(probeOf(p), JSON.stringify(p)).toEqual(p);
    }
  });
  it("refuses anything else", () => {
    for (const p of [
      undefined,
      null,
      [],
      { ...PILL },
      { n: 1, ...PILL, extra: 1 },
      { n: -1, ...PILL },
      { n: 1.5, ...PILL },
      { n: "1", ...PILL },
      { n: 1, ...PILL, x: -1 },
      { n: 1, ...PILL, w: NAV_PROBE_PX_MAX + 1 },
      { n: 1, ...PILL, h: Number.NaN },
      { n: 1, ...PILL, y: Number.POSITIVE_INFINITY },
      { n: 1, ...PILL, x: "8" },
    ]) {
      expect(probeOf(p), JSON.stringify(p)).toBeNull();
    }
  });
});

describe("the page's side: --kartka-top and nav.busy", () => {
  it("sets --kartka-top from nav.top before nav.ready, and 0px without it", async () => {
    let atReady: string | null = null;
    const s = connect({ nav: { v: NAV_VERSION, at: { i: 0, h: "" }, top: 52 }, manual: ["nav.ready"] });
    expect(document.documentElement.style.getPropertyValue("--kartka-top")).toBe("52px");
    await task();
    await task();
    const ready = s.all("nav.ready");
    expect(ready).toHaveLength(1);
    atReady = document.documentElement.style.getPropertyValue("--kartka-top");
    expect(atReady).toBe("52px");
    stopAll();
    connect();
    expect(document.documentElement.style.getPropertyValue("--kartka-top")).toBe("0px");
  });

  it("takes only an integer from 1 to NAV_TOP_MAX; an older shell's port (no nav) gives 0px", () => {
    for (const top of [0, -52, 52.5, NAV_TOP_MAX + 1, "52", null]) {
      stopAll();
      connect({ nav: { v: NAV_VERSION, at: { i: 0, h: "" }, top } });
      expect(document.documentElement.style.getPropertyValue("--kartka-top"), String(top)).toBe("0px");
    }
    stopAll();
    connect({ nav: { v: NAV_VERSION, at: { i: 0, h: "" }, top: NAV_TOP_MAX } });
    expect(document.documentElement.style.getPropertyValue("--kartka-top")).toBe(`${NAV_TOP_MAX}px`);
    stopAll();
    connect({ nav: null });
    expect(document.documentElement.style.getPropertyValue("--kartka-top")).toBe("0px");
  });

  it("answers nav.probe with nav.busy of the same n, and ignores a probe of another shape", async () => {
    const s = connect();
    await tick();
    s.notify("nav.probe", { n: 3, ...PILL });
    await tick();
    expect(s.all("nav.busy").map((r) => r.params)).toEqual([{ n: 3, busy: false }]);
    el("h1", "16,12,300,40", { text: "Recipes" });
    s.notify("nav.probe", { n: 4, ...PILL });
    s.notify("nav.probe", { n: 5, ...PILL, url: "https://example.com" });
    s.notify("nav.probe", { n: 6, x: 8, y: 8 });
    await tick();
    expect(s.all("nav.busy").map((r) => r.params)).toEqual([
      { n: 3, busy: false },
      { n: 4, busy: true },
    ]);
  });
});
