// @vitest-environment-options {"url": "https://localhost/srcdoc"}
// rt's navigation in the chat viewer's frame (ARCHITECTURE 9.7, 9.12): an about:srcdoc document whose <base> points
// at the card on u.kartka. happy-dom cannot be about:srcdoc, so the test window stands in for it at a path that is
// not the card's; its origin is the base's, as a srcdoc page's links share the base's origin.
import { NAV_KEY_RE } from "@kartka/proto/nav";
import { afterEach, describe, expect, it, vi } from "vitest";
import { click, connect, events, link, stopAll, stopEvents, task, tick } from "./rt-fakes.ts";

const DOC = "https://localhost/srcdoc";
const BASE = "https://localhost/abcdefghijkl/1767225600.AAAAAAAAAAAAAAAAAAAAAA/v3-abcdefgh/";

function base(href: string): void {
  const b = document.createElement("base");
  b.href = href;
  document.head.append(b);
}

afterEach(async () => {
  stopAll();
  stopEvents();
  vi.restoreAllMocks();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.documentElement.scrollTop = 0;
  history.replaceState(null, "", DOC);
  await task();
});

describe("chat", () => {
  it("without nav (an old viewer) rt passes the page's URL to the native call unchanged", async () => {
    base(BASE);
    const native = vi.spyOn(History.prototype, "pushState").mockImplementation(() => {});
    const s = connect({ base: BASE, nav: null });
    await tick();
    history.pushState(null, "", "#x");
    expect(native).toHaveBeenCalledWith(null, "", "#x");
    expect(click(link("#y"))).toBe(false);
    await tick();
    expect(s.nav()).toEqual([]);
  });

  it("with nav a same-document URL becomes the frame's own address plus the fragment", async () => {
    base(BASE);
    const s = connect({ base: BASE });
    await tick();
    history.pushState({ p: 1 }, "", "#photo");
    expect(location.href).toBe(`${DOC}#photo`);
    history.replaceState({ p: 2 }, "", `${BASE}index.html#photo-2`);
    expect(location.href).toBe(`${DOC}#photo-2`);
    history.replaceState({ p: 3 }, "", `${BASE}#photo-3`);
    expect(location.href).toBe(`${DOC}#photo-3`);
    // Another file is not this document: the native call gets it unchanged.
    const len = history.length;
    history.replaceState(null, "", `${BASE}other.html`);
    expect([location.href, history.length]).toEqual([`${BASE}other.html`, len]);
    history.replaceState(null, "", `${DOC}#back`);
    expect(click(link(`${BASE}#sec`))).toBe(true);
    expect(location.href).toBe(`${DOC}#sec`);
    expect(click(link("more.html"))).toBe(true);
    await tick();
    expect(s.all("nav.push").map((r) => [r.params.h, r.params.p])).toEqual([
      ["#photo", undefined],
      ["#sec", undefined],
      ["", "more.html"],
    ]);
  });

  it("another file's <base> makes that file the document, and links resolve from its folder", async () => {
    base(`${BASE}sub/a.html`);
    const s = connect({ base: BASE });
    await tick();
    expect(click(link("#x"))).toBe(true);
    expect(location.href).toBe(`${DOC}#x`);
    expect(click(link("a.html#y"))).toBe(true);
    expect(click(link("b.html"))).toBe(true);
    expect(click(link("../index.html"))).toBe(true);
    expect(click(link("../_x/a.html"))).toBe(false);
    await tick();
    expect(s.all("nav.push").map((r) => [r.params.h, r.params.p])).toEqual([
      ["#x", undefined],
      ["#y", undefined],
      ["", "sub/b.html"],
      ["", "index.html"],
    ]);
  });

  it("a new frame takes the entry's fragment through a fragment replace of about:srcdoc", async () => {
    base(BASE);
    const replace = vi.spyOn(location, "replace");
    const s = connect({ base: BASE, at: { i: 1, e: "abc.1", h: "#photo-2" } });
    await task();
    expect(replace).toHaveBeenCalledWith(`${DOC}#photo-2`);
    expect(location.hash).toBe("#photo-2");
    expect(s.all("nav.ready")).toHaveLength(1);
    expect(s.all("nav.replace")).toEqual([]);
  });

  it("a first open keeps the page's view and sends it with a new key", async () => {
    base(BASE);
    history.replaceState({ tab: 2 }, "", `${DOC}#t2`);
    await task();
    const seen = events();
    const s = connect({ base: BASE });
    await task();
    expect(s.all("nav.replace").map((r) => r.params)).toEqual([
      { kind: "view", e: expect.stringMatching(NAV_KEY_RE), h: "#t2", s: { tab: 2 } },
    ]);
    expect(seen).toEqual([]);
  });

  it("location.hash = gets no mark: the host changes the tab's history too, so back() goes to the viewer", async () => {
    base(BASE);
    // rt takes this spy as the native back(); afterEach gives the real one back after rt's stop.
    const back = vi.spyOn(History.prototype, "back").mockImplementation(() => {});
    const s = connect({ base: BASE });
    await task();
    location.hash = "#tab2";
    await task();
    expect(s.all("nav.replace").at(-1)!.params).toMatchObject({ kind: "view", h: "#tab2" });
    history.back();
    await tick();
    expect(back).not.toHaveBeenCalled();
    expect(s.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
  });

  it("a locked scroll (inline) restores nothing and is ready at once", async () => {
    base(BASE);
    const s = connect({ base: BASE, at: { i: 0, e: "abc.8", h: "", pos: { y: 900 } } });
    await tick();
    s.notify("ui.scroll", { enabled: false });
    await task();
    expect(window.scrollY).toBe(0);
    expect(s.all("nav.ready")).toHaveLength(1);
  });
});
