// Moving between cards, the page's half (ARCHITECTURE 9.13 item 1): a person's click
// on a kartka: link sends one nav.go with the id, the row and the title, only after a port message with `go`. Any
// other click on a kartka: link is prevented and sends nothing: natively the address does not work.
import { TITLE_MAX } from "@kartka/proto/ids";
import { NAV_KEY_RE, NAV_VERSION } from "@kartka/proto/nav";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navTitle } from "../../src/rt/nav/url.ts";
import { click, connect, keys, link, stopAll, stopEvents, task, tick } from "./rt-fakes.ts";

const PAGE = "/abcdefghijkl/CT/v1-abcdefgh/index.html";
const SELF = "abcdefghijkl";
const B = "bbbbbbbbbbbb";
const GO = { v: NAV_VERSION, at: { i: 0, h: "" }, go: true };

beforeEach(async () => {
  history.replaceState(null, "", PAGE);
  await task();
  document.title = "Shopping   list\n";
});

afterEach(() => {
  stopAll();
  stopEvents();
  vi.restoreAllMocks();
  document.head.innerHTML = "";
  document.body.innerHTML = "";
  document.title = "";
  history.replaceState(null, "", "/");
});

/** A click that the person made (isTrusted); happy-dom's own clicks are not trusted. */
function tap(el: Element, init: MouseEventInit = {}, type = "click"): boolean {
  let prevented = false;
  addEventListener(
    type,
    (e) => {
      prevented = e.defaultPrevented;
      e.preventDefault();
    },
    { once: true },
  );
  const e = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init });
  Object.defineProperty(e, "isTrusted", { value: true });
  el.dispatchEvent(e);
  return prevented;
}

describe("a tap on a kartka: link", () => {
  it("sends ui.pos, then one nav.go with the id, the row and the title, and is prevented", async () => {
    const s = connect({ nav: GO });
    await task();
    expect(tap(link(`kartka:${B}`))).toBe(true);
    expect(tap(link(`kartka:${B}#borscht`))).toBe(true);
    expect(tap(link(`  kartka:${B}#a-b_9 \n`))).toBe(true);
    await tick();
    const go = s.all("nav.go");
    expect(go.map((r) => r.params)).toEqual([
      { id: B, title: "Shopping list" },
      { id: B, row: "borscht", title: "Shopping list" },
      { id: B, row: "a-b_9", title: "Shopping list" },
    ]);
    expect(keys(go[0])).toEqual(["id", "title"]);
    // The position goes first, so the shell writes it into the entry the person leaves.
    const order = s.reqs.filter((r) => r.method === "ui.pos" || r.method === "nav.go").map((r) => r.method);
    expect(order[0]).toBe("ui.pos");
    expect(s.all("nav.push")).toEqual([]);
  });

  it("sends no title when the page has none", async () => {
    document.title = " ";
    const s = connect({ nav: GO });
    await task();
    tap(link(`kartka:${B}`));
    await tick();
    expect(s.all("nav.go").map((r) => r.params)).toEqual([{ id: B }]);
  });

  it("an href out of the grammar sends nothing and stays native", async () => {
    const s = connect({ nav: GO });
    await task();
    for (const href of [
      `KARTKA:${B}`,
      `kartka:${B.toUpperCase()}`,
      `kartka://${B}`,
      `kartka:${B}?x`,
      `kartka:${B}#a.b`,
      `kartka:${B}x`,
      `kartka:${B.slice(1)}`,
      `kartka:${B}#${"r".repeat(65)}`,
      `kartka:${B}/x`,
    ]) {
      expect(tap(link(href)), href).toBe(false);
    }
    await tick();
    expect(s.all("nav.go")).toEqual([]);
  });

  it("a click that a script made is prevented and sends nothing", async () => {
    const s = connect({ nav: GO });
    await task();
    expect(click(link(`kartka:${B}`))).toBe(true);
    link(`kartka:${B}#x`).click();
    await tick();
    expect(s.all("nav.go")).toEqual([]);
    expect(s.all("ui.pos")).toEqual([]);
  });

  it("modified clicks, the middle button and download are prevented and send nothing", async () => {
    const s = connect({ nav: GO });
    await task();
    for (const init of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }]) {
      expect(tap(link(`kartka:${B}`), init), JSON.stringify(init)).toBe(true);
    }
    // Browsers send the middle button as auxclick, not click.
    expect(tap(link(`kartka:${B}#x`), { button: 1 }, "auxclick")).toBe(true);
    expect(tap(link(`kartka:${B}`, { download: "" }))).toBe(true);
    await tick();
    expect(s.all("nav.go")).toEqual([]);
    expect(s.all("ui.pos")).toEqual([]);
  });

  it("a click the page prevented, the other buttons, and auxclick on other links stay as they are", async () => {
    const s = connect({ nav: GO });
    await task();
    const prevented = link(`kartka:${B}`);
    prevented.addEventListener("click", (e) => e.preventDefault());
    tap(prevented);
    // The right, back and forward buttons: rt does not touch them.
    for (const button of [2, 3, 4])
      expect(tap(link(`kartka:${B}`), { button }, "auxclick"), String(button)).toBe(false);
    expect(tap(link("#row-1"), { button: 1 }, "auxclick")).toBe(false);
    expect(tap(link("other.html"), { button: 1 }, "auxclick")).toBe(false);
    await tick();
    expect(s.all("nav.go")).toEqual([]);
    expect(s.all("nav.push")).toEqual([]);
  });

  it("a page handler that stops the propagation: the click is still cancelled, and nav.go comes after the dispatch", async () => {
    const s = connect({ nav: GO });
    await task();
    /** A person's click; true when its native action was cancelled (dispatchEvent's answer). */
    const hit = (el: Element, init: MouseEventInit = {}): boolean => {
      const e = new MouseEvent("click", { bubbles: true, cancelable: true, composed: true, button: 0, ...init });
      Object.defineProperty(e, "isTrusted", { value: true });
      return !el.dispatchEvent(e);
    };
    const row = (href: string, stop: (e: Event) => void, on: "a" | "li" = "a"): HTMLAnchorElement => {
      const li = document.createElement("li");
      const a = document.createElement("a");
      a.setAttribute("href", href);
      li.append(a);
      document.body.append(li);
      (on === "a" ? a : li).addEventListener("click", stop);
      return a;
    };
    const seen: boolean[] = [];
    // On the link, on its row, and at once (stopImmediatePropagation). happy-dom has no cancelBubble setter: the
    // probe (case 26) covers it in Chromium.
    expect(hit(row(`kartka:${B}#borscht`, (e) => (seen.push(e.defaultPrevented), e.stopPropagation())))).toBe(true);
    expect(hit(row(`kartka:${B}#beets`, (e) => e.stopPropagation(), "li"))).toBe(true);
    expect(hit(row(`kartka:${B}#c`, (e) => e.stopImmediatePropagation(), "li"))).toBe(true);
    // The page sees only its own cancel: before it, defaultPrevented is false.
    expect(seen).toEqual([false]);
    expect(s.all("nav.go")).toEqual([]);
    await task();
    expect(s.all("nav.go").map((r) => r.params)).toEqual([
      { id: B, row: "borscht", title: "Shopping list" },
      { id: B, row: "beets", title: "Shopping list" },
      { id: B, row: "c", title: "Shopping list" },
    ]);
    // The page stops and cancels it (Vue's @click.stop.prevent): cancelled, and no nav.go.
    const after: boolean[] = [];
    const both = row(
      `kartka:${B}#d`,
      (e) => {
        e.stopPropagation();
        e.preventDefault();
        after.push(e.defaultPrevented);
      },
      "li",
    );
    expect(hit(both)).toBe(true);
    // A modified click with a stop: cancelled, nothing sent.
    expect(
      hit(
        row(`kartka:${B}#e`, (e) => e.stopPropagation()),
        { metaKey: true },
      ),
    ).toBe(true);
    await task();
    expect(after).toEqual([true]);
    expect(s.all("nav.go")).toHaveLength(3);
    // Other links under a stop keep their native action: rt catches only kartka: links.
    expect(hit(row("#row-1", (e) => e.stopPropagation(), "li"))).toBe(false);
    expect(hit(row("other.html", (e) => e.stopPropagation(), "li"))).toBe(false);
    await task();
    expect(s.all("nav.push")).toEqual([]);
  });

  // happy-dom keeps the inner target at window (no retargeting), so this passes without composedPath too; probe case
  // 26 checks the shadow root in Chromium, where the target at window is the host.
  it("a kartka: link in an open shadow root opens the card; the page's handler stays first and may cancel", async () => {
    const s = connect({ nav: GO });
    await task();
    const host = document.createElement("div");
    document.body.append(host);
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `<p><a href="kartka:${B}#borscht"><b>Borscht</b></a></p><a id="no" href="kartka:${B}#x">x</a>`;
    expect(tap(root.querySelector("b")!, { composed: true })).toBe(true);
    root.getElementById("no")!.addEventListener("click", (e) => e.preventDefault());
    expect(tap(root.getElementById("no")!, { composed: true })).toBe(true);
    await task();
    expect(s.all("nav.go").map((r) => r.params)).toEqual([{ id: B, row: "borscht", title: "Shopping list" }]);
  });

  it("ignores target, takes <area href> and an href set by a script", async () => {
    const s = connect({ nav: GO });
    await task();
    expect(tap(link(`kartka:${B}#t`, { target: "_blank" }))).toBe(true);
    const area = document.createElement("area");
    area.setAttribute("href", `kartka:${B}#area`);
    document.body.append(area);
    expect(tap(area)).toBe(true);
    // happy-dom runs a link's default action while a click from a child bubbles through it, before the window's
    // listeners, so this clicks the link itself.
    const a = link("#later");
    a.setAttribute("href", `kartka:${B}#script`);
    expect(tap(a)).toBe(true);
    await tick();
    expect(s.all("nav.go").map((r) => r.params.row)).toEqual(["t", "area", "script"]);
  });

  it("this card's own id: with a row a #row link, without one nothing", async () => {
    const s = connect({ nav: GO });
    await task();
    expect(tap(link(`kartka:${SELF}#row-2`))).toBe(true);
    await tick();
    expect(location.hash).toBe("#row-2");
    expect(tap(link(`kartka:${SELF}`))).toBe(true);
    await tick();
    expect(s.all("nav.go")).toEqual([]);
    expect(s.all("nav.push").map((r) => r.params)).toStrictEqual([
      { kind: "view", e: expect.stringMatching(NAV_KEY_RE), h: "#row-2" },
    ]);
  });

  it("in chat (a srcdoc frame with a <base>): this card's own id with a row is the same as a #row link", async () => {
    // The test window stands in for about:srcdoc at a path that is not the card's, as in rt-nav-chat.test.ts.
    history.replaceState(null, "", "/srcdoc");
    const root = `${location.origin}/${SELF}/CT/v1-abcdefgh/`;
    const b = document.createElement("base");
    b.href = root;
    document.head.append(b);
    const s = connect({ base: root, nav: GO });
    await task();
    expect(tap(link(`kartka:${SELF}#row-3`))).toBe(true);
    expect(tap(link("#row-4"))).toBe(true);
    await tick();
    expect(s.all("nav.push").map((r) => r.params.h)).toEqual(["#row-3", "#row-4"]);
    expect(s.all("nav.go")).toEqual([]);
  });

  it("location.assign and window.open with a kartka: address send nothing", async () => {
    // The native window.open under rt's wrapper; the sandbox blocks it in a browser.
    const open = vi.fn(() => null);
    const native = window.open;
    window.open = open;
    const s = connect({ nav: GO });
    await task();
    const assign = vi.spyOn(location, "assign").mockImplementation(() => {});
    location.assign(`kartka:${B}`);
    window.open(`kartka:${B}`);
    window.open = native;
    await tick();
    expect(assign).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledTimes(1);
    expect(s.all("nav.go")).toEqual([]);
    expect(s.all("link.open")).toEqual([]);
  });

  it("without go (a shell of 9.12) a kartka: link is prevented and sends nothing", async () => {
    const s = connect();
    await task();
    expect(tap(link(`kartka:${B}`))).toBe(true);
    expect(tap(link(`kartka:${B}#x`))).toBe(true);
    expect(tap(link(`kartka:${SELF}#x`))).toBe(true);
    await tick();
    expect(s.all("nav.go")).toEqual([]);
    expect(s.all("nav.push")).toEqual([]);
    expect(location.hash).toBe("");
  });

  it("a go other than true is no go", async () => {
    const s = connect({ nav: { ...GO, go: "yes" } });
    await task();
    expect(tap(link(`kartka:${B}`))).toBe(true);
    await tick();
    expect(s.all("nav.go")).toEqual([]);
  });

  it("without nav at all a kartka: link is prevented, and rt sends nothing", async () => {
    const s = connect({ nav: null });
    await task();
    expect(tap(link(`kartka:${B}`))).toBe(true);
    await tick();
    expect(s.reqs.filter((r) => r.method.startsWith("nav."))).toEqual([]);
  });

  it("before the port came a kartka: link is prevented; other links stay native", async () => {
    const s = connect({ nav: GO }, true);
    expect(tap(link(`kartka:${B}`))).toBe(true);
    expect(tap(link("#row-1"))).toBe(false);
    await tick();
    expect(s.all("nav.go")).toEqual([]);
    // After the port: the same tap opens the card.
    s.deliver();
    await task();
    expect(tap(link(`kartka:${B}`))).toBe(true);
    await tick();
    expect(s.all("nav.go").map((r) => r.params.id)).toEqual([B]);
  });
});

describe("navTitle", () => {
  it("collapses white space, trims, cuts, and is undefined when empty", () => {
    document.title = "  a \t b\n\nc  ";
    expect(navTitle(document)).toBe("a b c");
    document.title = "x".repeat(300);
    expect(navTitle(document)).toBe("x".repeat(TITLE_MAX));
    document.title = "   ";
    expect(navTitle(document)).toBeUndefined();
  });
});
