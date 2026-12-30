// Navigation inside a card, the page's half (ARCHITECTURE 9.12): rt's history and dialog wrappers, links, Esc,
// nav.state and the start entry, the position report, and the version skew (no `nav` in the port: all native).
import { NAV_HASH_RE, NAV_KEY_RE, NAV_POS_IDLE_MS, NAV_STATE_MAX_BYTES, NAV_VERSION } from "@kartka/proto/nav";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { click, connect, esc, events, keys, link, stopAll, stopEvents, task, tick } from "./rt-fakes.ts";

const PAGE = "/abcdefghijkl/CT/v1-abcdefgh/index.html";

// The native back, forward and go of happy-dom traverse its own session history; spies stand in for them, and rt
// captures the spies as "native".
let nativeBack: ReturnType<typeof vi.fn>;
let nativeForward: ReturnType<typeof vi.fn>;
let nativeGo: ReturnType<typeof vi.fn>;
const saved = { back: History.prototype.back, forward: History.prototype.forward, go: History.prototype.go };

beforeEach(async () => {
  history.replaceState(null, "", PAGE);
  history.scrollRestoration = "auto";
  // happy-dom fires hashchange late for a replaceState that changed the fragment; let it pass before the test.
  await task();
  nativeBack = vi.fn();
  nativeForward = vi.fn();
  nativeGo = vi.fn();
  Object.assign(History.prototype, { back: nativeBack, forward: nativeForward, go: nativeGo });
});

afterEach(() => {
  stopAll();
  stopEvents();
  Object.assign(History.prototype, saved);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.documentElement.scrollTop = 0;
  history.replaceState(null, "", "/");
  window.name = "";
});

// ---------------------------------------------------------------------------------------------------------

describe("version skew: no nav, no takeover", () => {
  it("a port without nav leaves every wrapper and listener native", async () => {
    const s = connect({ nav: null });
    await task();
    const len = history.length;
    history.pushState({ a: 1 }, "", "#x");
    expect(history.length).toBe(len + 1);
    expect(location.hash).toBe("#x");
    history.back();
    history.forward();
    history.go(-2);
    expect([nativeBack.mock.calls.length, nativeForward.mock.calls.length, nativeGo.mock.calls]).toEqual([
      1,
      1,
      [[-2]],
    ]);
    expect(click(link("#y"))).toBe(false);
    const d = document.createElement("dialog");
    document.body.append(d);
    d.showModal();
    d.close();
    esc();
    window.dispatchEvent(new Event("pagehide"));
    await task();
    expect(s.nav()).toEqual([]);
  });

  it("another nav version or a malformed start entry is the same as no nav", async () => {
    for (const nav of [
      { v: 2, at: { i: 0, h: "" } },
      { v: NAV_VERSION, at: { i: -1, h: "" } },
      { v: NAV_VERSION, at: { i: 0, h: "#a b" } },
      { v: NAV_VERSION },
    ]) {
      const s = connect({ nav });
      await tick();
      history.pushState(null, "", "#z");
      history.back();
      await task();
      expect(s.nav()).toEqual([]);
      stopAll();
    }
  });

  it("calls before the port arrives stay native, also in a new pair", async () => {
    const s = connect({}, true);
    const len = history.length;
    history.pushState(null, "", "#early");
    expect(history.length).toBe(len + 1);
    s.deliver();
    await tick();
    expect(s.all("nav.push")).toEqual([]);
    // The first open: the page's own view becomes the entry's.
    expect(s.all("nav.replace").map((r) => r.params)).toStrictEqual([
      { kind: "view", e: expect.stringMatching(NAV_KEY_RE), h: "#early" },
    ]);
    history.pushState(null, "", "#late");
    await tick();
    expect(history.length).toBe(len + 1);
    expect(s.all("nav.push")).toHaveLength(1);
  });
});

describe("history calls", () => {
  it("pushState replaces the frame's own entry and sends nav.push with the fragment and the state", async () => {
    const s = connect();
    await task();
    const len = history.length;
    history.pushState({ photo: 3 }, "", "#photo-3");
    expect(history.length).toBe(len);
    expect([location.hash, history.state]).toEqual(["#photo-3", { photo: 3 }]);
    await tick();
    const [first] = s.all("nav.replace");
    const [push] = s.all("nav.push");
    expect(keys(push)).toEqual(["e", "h", "kind", "s"]);
    expect(push!.params).toStrictEqual({
      kind: "view",
      e: expect.stringMatching(NAV_KEY_RE),
      h: "#photo-3",
      s: { photo: 3 },
    });
    expect(push!.params.e).not.toBe(first!.params.e);
  });

  it("a bad URL or state throws natively and sends nothing", async () => {
    const s = connect();
    await task();
    expect(() => history.pushState(null, "", "https://example.org/x")).toThrow();
    expect(() => history.replaceState(null, "", "https://example.org/x")).toThrow();
    expect(() => (history.pushState as (s: unknown) => void)(null)).toThrow(TypeError);
    await tick();
    expect(s.all("nav.push")).toEqual([]);
    expect(s.all("nav.replace")).toHaveLength(1); // the first open only
  });

  it("sends the state only as JSON within NAV_STATE_MAX_BYTES, and a fragment only within NAV_HASH_RE", async () => {
    const s = connect();
    await task();
    const fits = { b: "x".repeat(NAV_STATE_MAX_BYTES - 8) };
    expect(JSON.stringify(fits).length).toBe(NAV_STATE_MAX_BYTES);
    history.pushState(fits, "", "#a");
    history.pushState({ b: "x".repeat(NAV_STATE_MAX_BYTES - 7) }, "", "#b");
    history.pushState({ when: new Date(0) }, "", "#c");
    history.pushState({ f: undefined }, "", "#d");
    history.pushState(null, "", `#${"x".repeat(300)}`);
    history.pushState(null, "", "#:~:text=x");
    await tick();
    const ps = s.all("nav.push").map((r) => r.params);
    expect(ps.map((p) => [p.h, "s" in p])).toEqual([
      ["#a", true],
      ["#b", false],
      ["#c", false],
      ["#d", false],
      ["", false],
      ["", false],
    ]);
    expect(ps[0].s).toEqual(fits);
    // The live frame keeps what did not go: its own state and address stay as the page set them.
    expect(location.hash).toBe("#:~:text=x");
    expect(NAV_HASH_RE.test(location.hash)).toBe(false);
  });

  it("replaceState sends nav.replace under the current view's key", async () => {
    const s = connect();
    await task();
    history.pushState({ v: 1 }, "", "#one");
    history.replaceState({ v: 2 }, "", "#two");
    history.replaceState({ v: 3 }, "");
    await tick();
    const [, ...rs] = s.all("nav.replace");
    const e = s.all("nav.push")[0]!.params.e;
    expect(rs.map((r) => r.params)).toStrictEqual([
      { kind: "view", e, h: "#two", s: { v: 2 } },
      { kind: "view", e, h: "#two", s: { v: 3 } },
    ]);
  });

  it("back, forward and go become nav.step; go(0) and go() stay native", async () => {
    const s = connect();
    await task();
    history.back();
    history.forward();
    history.go(-3);
    history.go(2.7);
    history.go(-99);
    history.go(1e9);
    history.go(0);
    history.go();
    (history.go as (n: unknown) => void)("x");
    await tick();
    expect(s.all("nav.step").map((r) => r.params.n)).toEqual([-1, 1, -3, 2, -50, 50]);
    expect(nativeBack).not.toHaveBeenCalled();
    expect(nativeForward).not.toHaveBeenCalled();
    expect(nativeGo.mock.calls).toEqual([[0], [], ["x"]]);
  });
});

describe("the page's own fragment (decision 128)", () => {
  it("rt never changes the fragment that the page pushed or replaced: the page reads back its own bytes", async () => {
    const s = connect();
    await task();
    const len = history.length;
    const wrote = ["#week/2/", "#tag=R%26D", "#q=C%2B%2B", "#!/items?id=3", "#%d1%84", "#%41", "#a%3Fb"];
    for (const [i, h] of wrote.entries()) {
      if (i % 2 === 0) history.pushState({ v: i }, "", h);
      else history.replaceState({ v: i }, "", h);
      expect([location.hash, history.state, history.length], h).toEqual([h, { v: i }, len]);
      expect(new URLSearchParams(location.hash.slice(1)).toString(), h).toBe(
        new URLSearchParams(h.slice(1)).toString(),
      );
    }
    history.pushState(null, "", "#фото");
    expect(location.hash).toBe("#%D1%84%D0%BE%D1%82%D0%BE");
    await tick();
    const sent = [...s.all("nav.push"), ...s.all("nav.replace")].map((r) => r.params.h);
    for (const h of wrote) expect(sent, h).toContain(h);
    expect(s.all("nav.push").at(-1)!.params.h).toBe("#%D1%84%D0%BE%D1%82%D0%BE");
  });

  it("a '#x' link goes to the fragment as the page wrote it", async () => {
    const s = connect();
    await task();
    expect(click(link("#week/2/"))).toBe(true);
    await task();
    expect(location.hash).toBe("#week/2/");
    expect(click(link("#tag=R%26D"))).toBe(true);
    await task();
    expect(location.hash).toBe("#tag=R%26D");
    expect(s.all("nav.push").map((r) => r.params.h)).toEqual(["#week/2/", "#tag=R%26D"]);
  });
});

describe("the page's title for the copy toast (decision 129)", () => {
  it("goes out once the page ran and at each change of the head, only when the shell asks for it", async () => {
    document.title = "Week 2";
    const s = connect({ nav: { v: NAV_VERSION, at: { i: 0, h: "" }, title: true } });
    await task();
    await task();
    expect(s.all("ui.title").map((r) => r.params)).toEqual([{ t: "Week 2" }]);
    document.title = "Week 3";
    await task();
    document.title = "Week 3";
    await task();
    expect(s.all("ui.title").map((r) => r.params)).toEqual([{ t: "Week 2" }, { t: "Week 3" }]);
    stopAll();
    document.title = "Gone";
    await task();
    expect(s.all("ui.title")).toHaveLength(2);
  });

  it("an older shell or the chat viewer (no title flag) gets no title", async () => {
    document.title = "Week 2";
    const s = connect();
    await task();
    document.title = "Week 3";
    await task();
    expect(s.all("ui.title")).toEqual([]);
  });
});

describe("kartka.share and kartka.canShare (decision 130)", () => {
  it("sends only the place, or nothing; a place that is not a string goes nowhere and is unavailable", async () => {
    const s = connect();
    await task();
    expect(await s.rt.kartka.share()).toBe("opened");
    expect(await s.rt.kartka.share({ place: "answers/week-2" })).toBe("opened");
    expect(await s.rt.kartka.share({ place: 5 as never })).toBe("unavailable");
    expect(await s.rt.kartka.share({ place: "x", title: "<b>" } as never)).toBe("opened");
    expect(s.all("ui.share").map((r) => r.params)).toEqual([undefined, { place: "answers/week-2" }, { place: "x" }]);
    expect(await s.rt.kartka.canShare()).toBe(true);
  });

  it("an older shell's error is unavailable and false; with no shell at all, too", async () => {
    const s = connect({ manual: ["ui.share", "ui.canShare"] });
    await task();
    const shared = s.rt.kartka.share();
    const can = s.rt.kartka.canShare();
    await tick();
    for (const r of [...s.all("ui.share"), ...s.all("ui.canShare")]) s.fail(r.id, -32601);
    expect([await shared, await can]).toEqual(["unavailable", false]);
  });
});

describe("links", () => {
  it("a '#x' link becomes a fragment replace of the frame and one nav.push", async () => {
    const s = connect();
    await task();
    const replace = vi.spyOn(location, "replace");
    const len = history.length;
    expect(click(link("#sec"))).toBe(true);
    expect(replace).toHaveBeenCalledWith(`${location.origin}${PAGE}#sec`);
    expect(location.hash).toBe("#sec");
    await tick();
    expect(s.all("nav.push").map((r) => r.params)).toStrictEqual([
      { kind: "view", e: expect.stringMatching(NAV_KEY_RE), h: "#sec" },
    ]);
    // happy-dom's fragment navigation adds an entry of its own; a browser's location.replace adds none (M12).
    expect(history.length - len).toBeLessThanOrEqual(1);
  });

  it("a '#x' link reports the position before the jump, so Back returns there", async () => {
    const s = connect();
    await task();
    document.documentElement.scrollTop = 300;
    const go = location.replace.bind(location);
    // A browser scrolls to the target inside location.replace (measured: 300 -> 3028 in Chromium 156).
    vi.spyOn(location, "replace").mockImplementation((u) => {
      go(u);
      document.documentElement.scrollTop = 3028;
    });
    click(link("#sec"));
    await tick();
    expect(
      s
        .nav()
        .map((r) => [r.method, (r.params as { y?: number } | undefined)?.y])
        .slice(-3),
    ).toEqual([
      ["ui.pos", 300],
      ["nav.push", undefined],
      ["ui.pos", 3028],
    ]);
  });

  it("while the push has no answer, the scroll after a '#x' link waits, so it never lands on the entry left", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const s = connect({ manual: ["nav.push"] });
    await vi.advanceTimersByTimeAsync(0);
    document.documentElement.scrollTop = 300;
    click(link("#sec"));
    document.documentElement.scrollTop = 3028;
    dispatchEvent(new Event("scroll"));
    await vi.advanceTimersByTimeAsync(NAV_POS_IDLE_MS * 2);
    const ys = (): unknown[] => s.nav().map((r) => [r.method, (r.params as { y?: number } | undefined)?.y]);
    expect(ys().slice(-2)).toEqual([
      ["ui.pos", 300],
      ["nav.push", undefined],
    ]);
    s.reply(s.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(ys().slice(-1)).toEqual([["ui.pos", 3028]]);
  });

  it("'index.html#x' is this document too; a link to the current fragment only scrolls", async () => {
    const s = connect();
    await task();
    click(link("index.html#a"));
    expect(location.hash).toBe("#a");
    const replace = vi.spyOn(location, "replace").mockImplementation(() => {});
    expect(click(link("#a"))).toBe(true);
    expect(replace).toHaveBeenCalledWith(location.href);
    await tick();
    expect(s.all("nav.push").map((r) => r.params.h)).toEqual(["#a"]);
  });

  it("a link to another .html file of the card sends nav.push with p and leaves the frame as it is", async () => {
    const s = connect();
    await task();
    const before = location.href;
    expect(click(link("other.html#row-4"))).toBe(true);
    expect(click(link("sub/page.htm"))).toBe(true);
    expect(click(link("./"))).toBe(true);
    expect(location.href).toBe(before);
    await tick();
    expect(s.all("nav.push").map((r) => r.params)).toStrictEqual([
      { kind: "view", e: expect.stringMatching(NAV_KEY_RE), h: "#row-4", p: "other.html" },
      { kind: "view", e: expect.stringMatching(NAV_KEY_RE), h: "", p: "sub/page.htm" },
      { kind: "view", e: expect.stringMatching(NAV_KEY_RE), h: "", p: "index.html" },
    ]);
  });

  it("leaves other links alone: not the card's, modified clicks, targets, downloads, prevented clicks", async () => {
    const s = connect();
    await task();
    const prevented = link("#p");
    prevented.addEventListener("click", (e) => e.preventDefault());
    const cases: [HTMLAnchorElement, MouseEventInit][] = [
      [link("_hidden.html"), {}],
      [link("other.html?x=1"), {}],
      [link("../other/index.html"), {}],
      [link("data.json"), {}],
      [link("#c", { target: "_blank" }), {}],
      [link("#d", { target: "other" }), {}],
      [link("#e", { download: "" }), {}],
      [link("#f"), { ctrlKey: true }],
      [link("#g"), { metaKey: true }],
      [link("#h"), { shiftKey: true }],
      [link("#i"), { button: 1 }],
    ];
    for (const [a, init] of cases) expect(click(a, init)).toBe(false);
    click(prevented);
    // A link to another card (ARCHITECTURE 4.11, 9.13 item 1) without `go` in the port: prevented, nothing sent.
    expect(click(link("kartka:abc123def456"))).toBe(true);
    expect(click(link("kartka:abc123def456#row-1"))).toBe(true);
    // An outside link still goes to link.open, as today.
    expect(click(link("https://example.com/x"))).toBe(true);
    await tick();
    expect(s.all("nav.push")).toEqual([]);
    expect(s.all("link.open").map((r) => r.params.url)).toEqual(["https://example.com/x"]);
  });

  it("_self counts as no target", async () => {
    const s = connect();
    await task();
    expect(click(link("#s", { target: "_SELF" }))).toBe(true);
    await tick();
    expect(s.all("nav.push")).toHaveLength(1);
  });
});

describe("dialogs", () => {
  function dialog(): HTMLDialogElement {
    const d = document.createElement("dialog");
    document.body.append(d);
    return d;
  }

  it("showModal pushes a dialog entry; closing it while current steps back once", async () => {
    const s = connect();
    await task();
    const d = dialog();
    d.showModal();
    expect(d.open).toBe(true);
    await tick();
    expect(s.all("nav.push").map((r) => r.params)).toStrictEqual([{ kind: "dialog" }]);
    d.close();
    await tick();
    expect(s.all("nav.step").map((r) => r.params)).toStrictEqual([{ n: -1 }]);
  });

  it("a refused push makes no step; a dialog closed before the answer steps back when the answer comes", async () => {
    const s = connect({ pushes: [{ pushed: false, i: 0 }], manual: [] });
    await task();
    const d = dialog();
    d.showModal();
    await tick();
    d.close();
    await tick();
    expect(s.all("nav.step")).toEqual([]);

    const t = connect({ manual: ["nav.push"] });
    await task();
    const e = dialog();
    e.showModal();
    e.close();
    await tick();
    expect(t.all("nav.step")).toEqual([]);
    t.reply(t.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await tick();
    expect(t.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
  });

  it("nav.state below the dialog's entry closes it with no step; at its entry with d it stays", async () => {
    const s = connect();
    await task();
    const d = dialog();
    d.showModal();
    await tick();
    const e = s.all("nav.replace")[0]!.params.e;
    s.notify("nav.state", { i: 1, e, h: "", d: true });
    await tick();
    expect(d.open).toBe(true);
    s.notify("nav.state", { i: 0, e, h: "" });
    await tick();
    expect(d.open).toBe(false);
    expect(s.all("nav.step")).toEqual([]);
  });

  it("Forward to a dialog's entry opens the dialog again; a dialog that is gone is stepped past", async () => {
    const s = connect();
    await task();
    const d = dialog();
    d.showModal();
    await tick();
    const e = s.all("nav.replace")[0]!.params.e;
    s.notify("nav.state", { i: 0, e, h: "" }); // Back
    await tick();
    expect(d.open).toBe(false);
    s.notify("nav.state", { i: 1, e, h: "", d: true }); // Forward
    await tick();
    expect(d.open).toBe(true);
    expect(s.all("nav.step")).toEqual([]);
    // Back again closes it with no step; then the page removes it, and Forward finds no dialog: one step back.
    s.notify("nav.state", { i: 0, e, h: "" });
    await tick();
    d.remove();
    s.notify("nav.state", { i: 1, e, h: "", d: true });
    await tick();
    expect(s.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
  });

  it("showModal on a dialog that is already modal adds no entry", async () => {
    const s = connect();
    await task();
    const d = dialog();
    d.showModal();
    d.showModal();
    await tick();
    expect(s.all("nav.push").map((r) => r.params)).toEqual([{ kind: "dialog" }]);
  });

  it("the entry under a dialog keeps its anchor: the position goes out before the dialog covers the page", async () => {
    const s = connect();
    await task();
    const row = document.createElement("li");
    row.id = "r050";
    row.getBoundingClientRect = () => ({ top: -12 }) as DOMRect;
    const d = dialog();
    document.body.append(row);
    document.elementFromPoint = () => (d.open ? d : row);
    document.documentElement.scrollTop = 2500;
    d.showModal();
    await tick();
    // Before: the anchor of the entry the person leaves. After: the dialog covers the page, and the dialog's entry
    // keeps the same anchor, not a bare y.
    expect(
      s
        .nav()
        .map((r) => [r.method, r.params])
        .slice(-3),
    ).toEqual([
      ["ui.pos", { y: 2500, a: "r050", ay: -12 }],
      ["nav.push", { kind: "dialog" }],
      ["ui.pos", { y: 2500, a: "r050", ay: -12 }],
    ]);
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  });

  it("show() and closing a dialog whose entry is no longer current make no step", async () => {
    const s = connect();
    await task();
    const a = dialog();
    a.show();
    a.close();
    const b = dialog();
    b.showModal();
    await tick();
    history.pushState(null, "", "#over"); // entry 2 is current now
    await tick();
    b.close();
    await tick();
    expect(s.all("nav.push").map((r) => r.params.kind)).toEqual(["dialog", "view"]);
    expect(s.all("nav.step")).toEqual([]);
  });
});

describe("Escape", () => {
  /** At entry `i` with a view that has a state (a pushState view): Esc closes only such a view. */
  async function atEntry(i: number) {
    const s = connect();
    await task();
    history.replaceState({ view: i }, "");
    const e = s.all("nav.replace")[0]!.params.e;
    s.notify("nav.state", { i, e, h: "", s: { view: i } });
    await tick();
    return s;
  }

  it("steps back once when the page leaves the key alone and the entry was pushed", async () => {
    const s = await atEntry(1);
    esc();
    await task();
    expect(s.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
  });

  it("Esc while a push has no answer yet steps back once the answer comes", async () => {
    const s = connect({ manual: ["nav.push"] });
    await task();
    history.pushState({ view: 1 }, "");
    await tick();
    esc();
    await task();
    expect(s.all("nav.step")).toHaveLength(0);
    s.reply(s.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await task();
    expect(s.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
  });

  it("a page handler that calls history.back() gets one step, not two", async () => {
    const s = await atEntry(1);
    addEventListener("keydown", function h(e) {
      if (e.key === "Escape") history.back();
      removeEventListener("keydown", h);
    });
    esc();
    await task();
    expect(s.all("nav.step")).toHaveLength(1);
  });

  it("does nothing when prevented, at the first entry, in a text field, with a modal open, with modifiers, or repeated", async () => {
    const s = await atEntry(1);
    const stop = (e: KeyboardEvent): void => e.preventDefault();
    addEventListener("keydown", stop);
    esc();
    await task();
    removeEventListener("keydown", stop);

    const input = document.createElement("input");
    document.body.append(input);
    input.focus();
    esc(input);
    await task();
    input.blur();

    const d = document.createElement("dialog");
    document.body.append(d);
    d.showModal();
    await tick();
    esc(d);
    await task();
    // happy-dom has no Esc → cancel → close; the page's dialog stays open here.
    d.remove();

    esc(document.body, { ctrlKey: true });
    esc(document.body, { repeat: true });
    await task();
    // The dialog's push made entry 2; showModal counted as a dialog change only inside its own dispatch.
    expect(s.all("nav.step")).toEqual([]);

    const t = await atEntry(0);
    esc();
    await task();
    expect(t.all("nav.step")).toEqual([]);
  });

  it("makes no step at a '#x' link's entry or a view with no state: the page may use Esc for its own overlay", async () => {
    const s = connect();
    await task();
    click(link("#sec"));
    await tick();
    expect(s.all("nav.push")).toHaveLength(1);
    // The page's own overlay closes on Esc and calls nothing (the review's table-of-contents case).
    const overlay = document.createElement("div");
    document.body.append(overlay);
    addEventListener("keydown", (e) => {
      if (e.key === "Escape") overlay.remove();
    });
    esc();
    await task();
    expect(overlay.isConnected).toBe(false);
    history.pushState(null, "", "#nostate");
    await tick();
    esc();
    await task();
    expect(s.all("nav.step")).toEqual([]);
  });

  it("a page handler that closes its own non-modal dialog on Esc makes rt step nowhere", async () => {
    const s = await atEntry(1);
    const d = document.createElement("dialog");
    document.body.append(d);
    d.show();
    addEventListener("keydown", (e) => {
      if (e.key === "Escape") d.close();
    });
    esc();
    await task();
    expect(s.all("nav.step")).toEqual([]);
  });
});

describe("native frame entries (location.hash =)", () => {
  it("rt marks the entry; the page's back() pops it natively and still sees no state; the shell gets each view", async () => {
    const s = connect();
    await task();
    location.hash = "#tab2";
    await task();
    expect(history.state).toBeNull();
    expect(s.all("nav.replace").at(-1)!.params).toMatchObject({ kind: "view", h: "#tab2" });
    // The page stores a state on that entry: it stays marked, and the page reads its own state.
    history.replaceState({ tab: 2 }, "");
    expect(history.state).toEqual({ tab: 2 });
    history.back();
    // A second back() before the traversal's popstate goes to the shell, which clamps.
    history.back();
    await tick();
    expect(nativeBack).toHaveBeenCalledTimes(1);
    expect(s.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);

    // The traversal itself: the browser's back (happy-dom's) fires popstate and hashchange.
    saved.back.call(history);
    await task();
    await task();
    expect(location.hash).toBe("");
    expect(s.all("nav.replace").at(-1)!.params).toMatchObject({ kind: "view", h: "" });

    // Again: happy-dom drops the entry above and adds one, so the history does not grow. rt cannot tell that from a
    // location.replace, so it makes no mark (never an exit), and back() goes to the shell (the base view, 9.12).
    location.hash = "#tab2";
    await task();
    history.back();
    await tick();
    expect(nativeBack).toHaveBeenCalledTimes(1);
    expect(s.all("nav.step")).toHaveLength(2);
    // A page's Esc at such an entry steps nowhere: it has no state.
    esc();
    await task();
    expect(s.all("nav.step")).toHaveLength(2);
  });

  it("go(-1) is back(); a fragment change that does not grow the history, or one while a push waits, gets no mark", async () => {
    const s = connect({ manual: ["nav.push"] });
    await task();
    history.pushState({ v: 1 }, "", "#v1");
    location.hash = "#during"; // a push of rt's waits: the growth may be the shell's
    await task();
    s.reply(s.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await tick();
    history.go(-1);
    await tick();
    expect(nativeBack).not.toHaveBeenCalled();
    expect(s.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
    const len = vi.spyOn(History.prototype, "length", "get").mockReturnValue(history.length);
    location.hash = "#replaced";
    await task();
    len.mockRestore();
    history.go(-1);
    await tick();
    expect(nativeBack).not.toHaveBeenCalled();
    expect(s.all("nav.step")).toHaveLength(2);
  });

  it("stop puts the state getters back; without nav nothing is marked", async () => {
    const get = Object.getOwnPropertyDescriptor(History.prototype, "state")!.get;
    const s = connect({ nav: null });
    await task();
    expect(Object.getOwnPropertyDescriptor(History.prototype, "state")!.get).not.toBe(get);
    location.hash = "#x";
    await task();
    history.back();
    expect(nativeBack).toHaveBeenCalledTimes(1);
    expect(s.nav()).toEqual([]);
    stopAll();
    expect(Object.getOwnPropertyDescriptor(History.prototype, "state")!.get).toBe(get);
  });
});

describe("nav.state", () => {
  it("the same view fires nothing; another view gets its exact state back with popstate and hashchange", async () => {
    const s = connect();
    await task();
    history.replaceState({ tab: "a" }, "");
    history.pushState({ photo: 1 }, "", "#p1");
    await tick();
    const base = s.all("nav.replace")[0]!.params.e;
    const photo = s.all("nav.push")[0]!.params.e;
    const seen = events();
    s.notify("nav.state", { i: 1, e: photo, h: "#p1", s: { photo: 1 } });
    await tick();
    expect(seen).toEqual([]);
    s.notify("nav.state", { i: 0, e: base, h: "" });
    await tick();
    expect(seen).toEqual([{ type: "popstate", state: { tab: "a" } }, { type: "hashchange" }]);
    expect([location.hash, history.state]).toEqual(["", { tab: "a" }]);
    expect(location.pathname).toBe(PAGE);
  });

  it("a view rt does not hold comes from h and s", async () => {
    const s = connect();
    await task();
    const seen = events();
    s.notify("nav.state", { i: 0, e: "k.9", h: "#row-2", s: { open: "row-2" } });
    await tick();
    expect(seen[0]).toEqual({ type: "popstate", state: { open: "row-2" } });
    expect([location.hash, history.state]).toEqual(["#row-2", { open: "row-2" }]);
    // The next history call goes under the shell's key.
    history.replaceState({ open: "row-3" }, "");
    await tick();
    expect(s.all("nav.replace").at(-1)!.params.e).toBe("k.9");
  });

  it("a null state that differs only in the fragment takes the fragment path, through '#k-' to no fragment", async () => {
    const s = connect();
    await task();
    history.pushState(null, "", "#photo");
    await tick();
    const base = s.all("nav.replace")[0]!.params.e;
    const replace = vi.spyOn(location, "replace");
    s.notify("nav.state", { i: 0, e: base, h: "" });
    await tick();
    expect(replace.mock.calls).toEqual([[`${location.origin}${PAGE}#k-`]]);
    expect(location.href).toBe(`${location.origin}${PAGE}`);
  });

  it("the page's popstate never sees '#k-': rt holds back the browser's own event and fires one with no fragment", async () => {
    const s = connect();
    await task();
    history.pushState({ tab: 2 }, "", "#tab2");
    await tick();
    const base = s.all("nav.replace")[0]!.params.e;
    const seen: string[] = [];
    const log = (): void => void seen.push(location.hash);
    addEventListener("popstate", log);
    // A browser that fires popstate during the fragment navigation, as Chromium does.
    const native = location.replace.bind(location);
    vi.spyOn(location, "replace").mockImplementation((u: string | URL) => {
      native(u);
      dispatchEvent(new PopStateEvent("popstate", { state: null }));
    });
    s.notify("nav.state", { i: 0, e: base, h: "" });
    await tick();
    removeEventListener("popstate", log);
    expect(seen).toEqual([""]);
    expect(location.href).toBe(`${location.origin}${PAGE}`);
  });

  it("a nav.state that comes while a push has no answer keeps the page's new view", async () => {
    const s = connect({ manual: ["nav.push"] });
    await task();
    const base = s.all("nav.replace")[0]!.params.e;
    history.pushState({ tab: 2 }, "", "#tab2");
    await tick();
    const seen = events();
    s.notify("nav.state", { i: 0, e: base, h: "" });
    await tick();
    expect(seen).toEqual([]);
    expect([location.hash, history.state]).toEqual(["#tab2", { tab: 2 }]);
    s.reply(s.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await tick();
    // The answer brings i = 1, so Esc (which needs i > 0) steps back.
    esc();
    await task();
    expect(s.all("nav.step").map((r) => r.params)).toEqual([{ n: -1 }]);
  });

  it("a nav.state from before a view push still closes a page dialog that Back left", async () => {
    const s = connect({ manual: ["nav.push"] });
    await task();
    const base = s.all("nav.replace")[0]!.params.e;
    const d = document.body.appendChild(document.createElement("dialog"));
    d.showModal();
    await tick();
    s.reply(s.all("nav.push")[0]!.id, { pushed: true, i: 1 });
    await tick();
    history.pushState({ tab: 2 }, "", "#tab2"); // a link in the dialog, while a Back is on its way
    await tick();
    s.notify("nav.state", { i: 0, e: base, h: "" });
    await tick();
    expect([d.open, location.hash]).toEqual([false, "#tab2"]);
    expect(s.all("nav.step")).toEqual([]);
  });

  it("falls back to the state path when the fragment navigation does not happen", async () => {
    const s = connect();
    await task();
    vi.spyOn(location, "replace").mockImplementation(() => {});
    const seen = events();
    s.notify("nav.state", { i: 0, e: "k.2", h: "#gone" });
    await tick();
    expect(location.hash).toBe("#gone");
    expect(seen).toEqual([{ type: "popstate", state: null }, { type: "hashchange" }]);
  });

  it("restores pos when the view changes; not when only an overlay closed", async () => {
    const s = connect();
    await task();
    // A state on the base view: the state path (happy-dom's fragment navigation would set scrollRestoration).
    history.replaceState({ base: 1 }, "");
    history.pushState({ v: 1 }, "", "#v");
    await tick();
    const base = s.all("nav.replace")[0]!.params.e;
    const to = vi.spyOn(window, "scrollTo");
    s.notify("nav.state", { i: 1, e: s.all("nav.push")[0]!.params.e, h: "#v", s: { v: 1 }, pos: { y: 500 } });
    await tick();
    expect(to).not.toHaveBeenCalled();
    s.notify("nav.state", { i: 0, e: base, h: "", pos: { y: 500 } });
    await tick();
    expect(to).toHaveBeenCalledWith({ top: 500, left: 0, behavior: "instant" });
    // A live frame sends nav.ready only at its start.
    await task();
    expect(s.all("nav.ready")).toHaveLength(1);
  });

  it("a page that restores its own scroll (scrollRestoration manual) keeps it", async () => {
    const s = connect();
    await task();
    history.scrollRestoration = "manual";
    const to = vi.spyOn(window, "scrollTo");
    s.notify("nav.state", { i: 0, e: "k.3", h: "", s: 1, pos: { y: 500 } });
    await tick();
    expect(to).not.toHaveBeenCalled();
    history.scrollRestoration = "auto";
  });
});

describe("start entry (a new frame)", () => {
  it("applies the state of `at` once the page's scripts ran, with one popstate, then nav.ready", async () => {
    const seen = events();
    const s = connect({ at: { i: 2, e: "abc.4", h: "", s: { photo: 3 } } });
    await tick();
    expect(seen).toEqual([]);
    expect(s.all("nav.replace")).toEqual([]);
    await task();
    expect(seen).toEqual([{ type: "popstate", state: { photo: 3 } }]);
    expect(history.state).toEqual({ photo: 3 });
    expect(s.all("nav.ready")).toHaveLength(1);
    // i came with `at`: Esc steps back.
    esc();
    await task();
    expect(s.all("nav.step")).toHaveLength(1);
  });

  it("fires nothing when the frame's address already has the entry's fragment and there is no state", async () => {
    history.replaceState(null, "", `${PAGE}#row-9`);
    await task();
    const seen = events();
    const s = connect({ at: { i: 1, e: "abc.5", h: "#row-9" } });
    await task();
    expect(seen).toEqual([]);
    expect(s.all("nav.ready")).toHaveLength(1);
  });

  it("a page that moved on before the start keeps its own view", async () => {
    connect({ at: { i: 1, e: "abc.6", h: "", s: { old: true } } });
    await task();
    history.replaceState({ mine: true }, "");
    await task();
    expect(history.state).toEqual({ mine: true });
  });

  it("a nav.state that comes before the start wins over the start entry's overlay and position", async () => {
    // The frame's address has the entry's fragment, as the shell puts it in the frame's src.
    history.replaceState(null, "", `${PAGE}#p`);
    await task();
    const to = vi.spyOn(window, "scrollTo");
    const seen = events();
    // The start entry is the zoom over view abc.2; a Back to view abc.1 comes before the page is ready.
    const s = connect({ at: { i: 2, e: "abc.2", h: "#p", s: { photo: 2 }, z: "0:", pos: { y: 50 } } });
    await tick();
    s.notify("nav.state", { i: 1, e: "abc.1", h: "", s: { list: true }, pos: { y: 700 } });
    await tick();
    expect(seen).toEqual([]);
    await task();
    expect(seen).toEqual([{ type: "popstate", state: { list: true } }, { type: "hashchange" }]);
    expect(history.state).toStrictEqual({ list: true });
    expect(to.mock.calls.map(([o]) => (o as ScrollToOptions).top)).toEqual([700]);
    expect(s.all("nav.ready")).toHaveLength(1);
    // i came with the nav.state.
    esc();
    await task();
    expect(s.all("nav.step")).toHaveLength(1);
  });

  it("an early nav.state for the start view itself only closes the overlay, once the start state is in", async () => {
    const seen = events();
    const s = connect({ at: { i: 2, e: "abc.2", h: "", s: { photo: 2 }, z: "0:" } });
    await task();
    s.notify("nav.state", { i: 1, e: "abc.2", h: "", s: { photo: 2 } });
    await task();
    expect(seen).toEqual([{ type: "popstate", state: { photo: 2 } }]);
    expect(s.all("nav.ready")).toHaveLength(1);
  });

  it("a lock from the chat viewer stops a restore that runs", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe(): void {}
        disconnect(): void {}
      },
    );
    const s = connect({ at: { i: 0, e: "abc.9", h: "", pos: { y: 900, a: "later" } } });
    await task();
    expect(s.all("nav.ready")).toEqual([]);
    s.notify("ui.scroll", { enabled: false });
    await tick();
    expect(s.all("nav.ready")).toHaveLength(1);
  });

  it("restores the position before nav.ready, retrying as the page grows", async () => {
    const observers: (() => void)[] = [];
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(cb: () => void) {
          observers.push(cb);
        }
        observe(): void {}
        disconnect(): void {}
      },
    );
    const row = document.createElement("div");
    row.id = "row-40";
    let top = 9999;
    row.getBoundingClientRect = () => ({ top: top - window.scrollY }) as DOMRect;
    const s = connect({ at: { i: 0, e: "abc.7", h: "", pos: { y: 1200, a: "row-40", ay: 30 } } });
    await task();
    expect(s.all("nav.ready")).toEqual([]);
    document.body.append(row);
    top = 1500;
    for (const cb of observers) cb();
    await tick();
    expect(window.scrollY).toBe(1470);
    expect(s.all("nav.ready")).toHaveLength(1);
  });
});

describe("position report", () => {
  it("sends ui.pos once scrolling stops, on pagehide and when hidden; never without nav or while locked", async () => {
    const s = connect();
    await task();
    vi.useFakeTimers();
    document.documentElement.scrollTop = 640;
    window.dispatchEvent(new Event("scroll"));
    vi.advanceTimersByTime(NAV_POS_IDLE_MS - 1);
    await tick();
    expect(s.all("ui.pos")).toEqual([]);
    vi.advanceTimersByTime(1);
    await tick();
    expect(s.all("ui.pos").map((r) => r.params)).toStrictEqual([{ y: 640 }]);
    // The same place again: nothing new.
    window.dispatchEvent(new Event("pagehide"));
    document.documentElement.scrollTop = 700;
    window.dispatchEvent(new Event("pagehide"));
    await tick();
    expect(s.all("ui.pos").map((r) => r.params.y)).toEqual([640, 700]);
    s.notify("ui.scroll", { enabled: false });
    await tick();
    document.documentElement.scrollTop = 0;
    window.dispatchEvent(new Event("pagehide"));
    await tick();
    expect(s.all("ui.pos")).toHaveLength(2);
    document.documentElement.scrollTop = 0;
  });

  it("goes out before a push and again once the entry is made, so both entries have a position", async () => {
    const s = connect();
    await task();
    document.documentElement.scrollTop = 300;
    history.pushState(null, "", "#next");
    await tick();
    expect(
      s
        .nav()
        .map((r) => [r.method, (r.params as { y?: number } | undefined)?.y])
        .slice(-3),
    ).toEqual([
      ["ui.pos", 300],
      ["nav.push", undefined],
      ["ui.pos", 300],
    ]);
    // Not after a push of another file: that entry belongs to the next frame.
    click(link("other.html"));
    await tick();
    expect(
      s
        .nav()
        .map((r) => r.method)
        .slice(-1),
    ).toEqual(["nav.push"]);
  });
});
