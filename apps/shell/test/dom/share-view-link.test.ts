// The link screen (src/share/view/link-screen.ts; mockups «Ще раз» А, «Термін» А, «ПК» А): one screen for one link,
// after Create and from a row. A pure render: these tests draw it from data and check what it shows and which intent
// each control sends; nothing in it keeps state, so every state is one render.
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  linkScreen,
  type Enter,
  type LinkScreenData,
  type LinkScreenIntents,
  type Ok,
  type RevokePhase,
  type Step,
  type StepDays,
} from "../../src/share/view/link-screen.ts";
import { intents, NO_END, screen, SOON, stepsOf, term, ui, URL_ } from "./share-view-support.ts";

function draw(data: LinkScreenData, on: LinkScreenIntents = intents()) {
  const el = linkScreen(ui(), data, on);
  document.body.replaceChildren(el);
  const q = <E extends Element = HTMLButtonElement>(s: string): E | null => el.querySelector<E>(s);
  const k = <E extends Element = HTMLButtonElement>(key: string): E => el.querySelector<E>(`[data-k="${key}"]`)!;
  return { el, q, k, text: (s: string) => el.querySelector(s)?.textContent ?? null };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

describe("the link screen: who, share, term, Revoke, Created", () => {
  it("draws the parts from the top in the mockup's order, named for the person", () => {
    const { el, text } = draw(screen());
    expect([...el.children].map((c) => c.className)).toEqual(["su-id", "su-share", "su-term", "su-foot", "su-created"]);
    expect(el.tagName).toBe("SECTION");
    expect(el.getAttribute("aria-label")).toBe("Link for Maria");
    expect(text(".su-name")).toBe("Maria");
    expect(text(".su-line")).toBe("View · 6 days left");
    expect(text(".su-created")).toBe("Created 23 Dec, 14:00");
    expect(el.hasAttribute("data-pc")).toBe(false);
  });

  it("the avatar: the initial on the person's hue, hidden from screen readers; the dot of the line too", () => {
    const { q } = draw(screen({ name: "maria" }));
    const av = q<HTMLElement>(".su-av")!;
    expect(av.classList.contains("su-av--lg")).toBe(true);
    expect(av.textContent).toBe("M");
    expect(av.getAttribute("aria-hidden")).toBe("true");
    expect(av.dataset["hue"]).toMatch(/^[0-7]$/);
    expect(q(".su-line > [aria-hidden]")?.textContent).toBe(" · ");
  });

  it("Edit data, and under a day the time left in the warm colour", () => {
    const { text, q } = draw(screen({ level: "data", term: SOON }));
    expect(text(".su-line")).toBe("Edit data · 18 hours left");
    expect(q(".su-line .su-warm")?.textContent).toBe("18 hours left");
    expect(q(".su-term")?.classList.contains("is-soon")).toBe(true);
  });

  it("right after Create: Link ready, the check on the avatar, and Make another link beside Revoke", () => {
    const on = intents();
    const { el, q, k, text } = draw(screen({ fresh: true, enter: "fresh" }), on);
    expect(text(".su-ready")).toBe("Link ready");
    expect(q(".su-av .su-av__ok svg")).not.toBeNull();
    expect(q(".su-av__ok")?.classList.contains("is-in")).toBe(true);
    expect(el.classList.contains("is-fresh")).toBe(true);
    expect(q(".su-foot")?.classList.contains("has-two")).toBe(true);
    expect(k("another").textContent).toBe("Make another link");
    k("another").click();
    expect(on.another).toHaveBeenCalledOnce();
  });

  it("an existing link has none of the three", () => {
    const { q } = draw(screen());
    expect([q(".su-ready"), q(".su-av__ok"), q('[data-k="another"]')]).toEqual([null, null, null]);
    expect(q(".su-foot")?.classList.contains("has-two")).toBe(false);
  });
});

describe("the footer and the notice", () => {
  it("Opened N times beside Created, once the server counts the opens", () => {
    expect(draw(screen({ opens: "Opened 3 times" })).text(".su-created")).toBe(
      "Created 23 Dec, 14:00 · Opened 3 times",
    );
  });

  it("a refusal shows as one notice between the term and Revoke; the session one signs in again", () => {
    const on = intents();
    const { el, q } = draw(screen({ notice: "session" }), on);
    expect([...el.children].map((c) => c.className)).toEqual([
      "su-id",
      "su-share",
      "su-term",
      "sp-note",
      "su-foot",
      "su-created",
    ]);
    q<HTMLButtonElement>(".sp-note__btn")!.click();
    expect(on.signIn).toHaveBeenCalledOnce();
    expect(draw(screen({ notice: "offline" })).q(".sp-note__btn")).toBeNull();
  });
});

describe("the share block: the link, Copy, Send…, QR", () => {
  it("holds the link in a read-only field labelled Link, with Copy first, then Send… and the QR button", () => {
    const { q, k } = draw(screen());
    const url = k<HTMLInputElement>("url");
    // Shown without its scheme (pc А); the attribute never holds it.
    expect([url.readOnly, url.value, url.spellcheck, url.getAttribute("aria-label")]).toEqual([
      true,
      URL_.slice("https://".length),
      false,
      "Link",
    ]);
    expect(url.hasAttribute("value")).toBe(false);
    expect([...q(".su-acts")!.children].map((b) => (b as HTMLElement).dataset["k"])).toEqual(["copy", "send", "qr"]);
    expect(k("copy").classList.contains("su-btn--primary")).toBe(true);
    expect(k("send").textContent).toBe("Send…");
    expect(k("qr").getAttribute("aria-label")).toBe("QR code");
    expect(k("qr").getAttribute("aria-expanded")).toBe("false");
    expect(q(".su-qr")).toBeNull();
  });

  it("each button sends its intent: Copy, Send…, and the QR open", () => {
    const on = intents();
    const { k } = draw(screen(), on);
    k("copy").click();
    k("send").click();
    k("qr").click();
    expect([on.copy.mock.calls.length, on.send.mock.calls.length, on.qr.mock.calls]).toEqual([1, 1, [[true]]]);
  });

  it("Copy reads Copied (its other face hidden from screen readers), and animates only when it just changed", () => {
    const { k } = draw(screen({ copied: true, enter: "copied" }));
    const copy = k("copy");
    expect(copy.classList.contains("is-done")).toBe(true);
    expect(copy.classList.contains("is-in")).toBe(true);
    expect(copy.querySelector(".su-swap__a")?.getAttribute("aria-hidden")).toBe("true");
    expect(copy.querySelector(".su-swap__b")?.hasAttribute("aria-hidden")).toBe(false);
    expect(copy.querySelector(".su-swap__b")?.textContent).toBe("Copied");
    const back = draw(screen({ copied: false })).k("copy");
    expect([back.classList.contains("is-done"), back.classList.contains("is-in")]).toEqual([false, false]);
    expect(back.querySelector(".su-swap__b")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("no Send… without a share sheet: Copy and the QR button share the row", () => {
    const { send: _send, ...rest } = intents();
    const el = linkScreen(ui(), screen(), rest);
    expect(el.querySelector('[data-k="send"]')).toBeNull();
    expect(el.querySelector(".su-acts")?.classList.contains("is-one")).toBe(true);
  });

  it("the QR code opens in place under the buttons, with its hint; the button, its name the same, now hides it", () => {
    const on = intents();
    const { q, k } = draw(screen({ qr: true, enter: "qr" }), on);
    const box = q(".su-share")!;
    expect([...box.children].map((c) => c.className)).toEqual(["su-url", "su-acts", "su-qr is-in"]);
    expect(box.classList.contains("is-qr")).toBe(true);
    expect(q(".su-qr__code svg")?.getAttribute("aria-label")).toBe("QR code");
    expect(q(".su-qr__code svg path")?.getAttribute("d")?.length).toBeGreaterThan(100);
    expect(q(".su-qr__hint")?.textContent).toBe("Point a phone’s camera at the code.");
    expect([k("qr").getAttribute("aria-expanded"), k("qr").getAttribute("aria-label")]).toEqual(["true", "QR code"]);
    k("qr").click();
    expect(on.qr).toHaveBeenCalledWith(false);
  });

  it("a copy of the field gives the whole link, and says Copied; Enter on it copies as Copy does", () => {
    const on = intents();
    const { k } = draw(screen(), on);
    const set = vi.fn();
    const e = Object.assign(new Event("copy", { bubbles: true, cancelable: true }), {
      clipboardData: { setData: set },
    });
    k("url").dispatchEvent(e);
    expect([set.mock.calls, e.defaultPrevented, on.copied.mock.calls.length]).toEqual([
      [["text/plain", URL_]],
      true,
      1,
    ]);
    k("url").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    k("url").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
    expect(on.copy).toHaveBeenCalledOnce();
  });

  it("on PC Copy and Revoke read Copy link and Revoke link (pc А)", () => {
    const { k } = draw(screen({ pc: true }));
    expect([k("copy").querySelector(".su-swap__a")?.textContent, k("revoke").textContent]).toEqual([
      "Copy link",
      "Revoke link",
    ]);
  });

  it("without a link URL there is nothing to share: no share block", () => {
    const { el } = draw(screen({ url: "" }));
    expect(el.querySelector(".su-share")).toBeNull();
    expect([...el.children].map((c) => c.className)).toEqual(["su-id", "su-term", "su-foot", "su-created"]);
  });
});

describe("the term row (А «Рядок і кнопка»)", () => {
  it("the ring, the time left, the end, and one quiet Extend pill", () => {
    const { q, k, text } = draw(screen());
    expect(text(".su-term__big")).toBe("6 days left");
    expect(text(".su-term__sub")).toBe("until 30 Dec, 14:00");
    expect([k("ext").textContent, k("ext").getAttribute("aria-expanded"), k("ext").hasAttribute("aria-busy")]).toEqual([
      "Extend",
      "false",
      false,
    ]);
    expect(q(".su-term")?.classList.contains("is-soon")).toBe(false);
    const arc = q(".su-term__g .su-g circle[stroke-dasharray]");
    expect(arc?.getAttribute("stroke-dasharray")).toBe("85.7 100");
    expect(arc?.getAttribute("pathLength")).toBe("100");
    expect(q(".su-term__g svg")?.getAttribute("aria-hidden")).toBe("true");
    expect([q(".su-chips"), q(".su-menu"), q(".su-ok"), q(".su-note")]).toEqual([null, null, null, null]);
  });

  it("a link about to end still shows a sliver of arc; a full one at most the whole ring", () => {
    expect(
      draw(screen({ term: term({ frac: 0 }) }))
        .q(".su-g circle[stroke-dasharray]")
        ?.getAttribute("stroke-dasharray"),
    ).toBe("4.0 100");
    expect(
      draw(screen({ term: term({ frac: 3 }) }))
        .q(".su-g circle[stroke-dasharray]")
        ?.getAttribute("stroke-dasharray"),
    ).toBe("100.0 100");
  });

  it("no end: ∞, No end, open until revoked, and Add an end", () => {
    const { q, k, text } = draw(screen({ term: NO_END }));
    expect(q(".su-term__g .su-g--inf")).not.toBeNull();
    expect(q(".su-g circle[stroke-dasharray]")).toBeNull();
    expect(text(".su-term__big")).toBe("No end");
    expect(text(".su-term__sub")).toBe("until revoked");
    expect(text(".su-line")).toBe("View · No end");
    expect(k("ext").textContent).toBe("Add an end");
  });

  it("the pill opens and closes the steps", () => {
    const on = intents();
    draw(screen(), on).k("ext").click();
    draw(screen({ extend: { open: true } }), on)
      .k("ext")
      .click();
    expect(on.extend.mock.calls).toEqual([[true], [false]]);
  });
});

describe("the steps on the phone: inline under the row, after the tap", () => {
  it("+1 / +7 / +30 days and No end for a link with an end, in a group named Extend", () => {
    const { q, k } = draw(screen({ extend: { open: true }, enter: "steps" }));
    const chips = q(".su-chips")!;
    expect([...chips.children].map((c) => c.textContent)).toEqual(["+1 day", "+7 days", "+30 days", "No end"]);
    expect([...chips.children].map((c) => (c as HTMLElement).dataset["k"])).toEqual([
      "step:1",
      "step:7",
      "step:30",
      "step:0",
    ]);
    expect([chips.getAttribute("role"), chips.getAttribute("aria-label")]).toEqual(["group", "Extend"]);
    expect(chips.classList.contains("is-in")).toBe(true);
    expect(k("ext").getAttribute("aria-expanded")).toBe("true");
    expect(q(".su-menu")).toBeNull();
  });

  it("1 / 7 / 30 days for a link with no end, in a group named Add an end", () => {
    const { q } = draw(screen({ term: NO_END, extend: { open: true } }));
    expect([...q(".su-chips")!.children].map((c) => c.textContent)).toEqual(["1 day", "7 days", "30 days"]);
    expect(q(".su-chips")?.getAttribute("aria-label")).toBe("Add an end");
  });

  it("a chip sends its step", () => {
    const on = intents();
    const { k } = draw(screen({ extend: { open: true } }), on);
    k("step:7").click();
    k("step:0").click();
    expect(on.step.mock.calls).toEqual([[7], [0]]);
  });

  it("while a step is on its way: its chip and the pill are busy, and no chip takes a tap", () => {
    const on = intents();
    const { q, k } = draw(screen({ extend: { open: true, busy: 7 } }), on);
    expect(q(".su-chips")?.getAttribute("aria-disabled")).toBe("true");
    expect(k("step:7").getAttribute("aria-busy")).toBe("true");
    expect(k("step:1").hasAttribute("aria-busy")).toBe(false);
    expect(k("ext").getAttribute("aria-busy")).toBe("true");
    k("step:1").click();
    expect(on.step).not.toHaveBeenCalled();
  });

  it("Esc closes the steps, and the panel does not hear it", () => {
    const on = intents();
    const { k } = draw(screen({ extend: { open: true } }), on);
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    k("step:7").dispatchEvent(e);
    expect(on.extend).toHaveBeenCalledWith(false);
    expect([e.defaultPrevented, outer.mock.calls.length]).toEqual([true, 0]);
    // Closed, an Esc goes on to the panel.
    draw(screen(), on)
      .k("ext")
      .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(outer).toHaveBeenCalledOnce();
    document.body.removeEventListener("keydown", outer);
  });

  it("after a step: ✓ Extended by 7 days (or End added, End removed), and the ring pops", () => {
    const words = (ok: Ok) => draw(screen({ extend: { ok } })).text(".su-ok");
    expect([words(7), words(1), words(30), words("set"), words("removed")]).toEqual([
      "Extended by 7 days",
      "Extended by 1 day",
      "Extended by 30 days",
      "End added",
      "End removed",
    ]);
    const { q } = draw(screen({ extend: { ok: 7 }, enter: "ok" }));
    expect(q(".su-ok svg")).not.toBeNull();
    expect([q(".su-ok")?.classList.contains("is-in"), q(".su-term__g")?.classList.contains("is-in")]).toEqual([
      true,
      true,
    ]);
  });

  it("a calm note under the row (the year's bound, an error), worded by the host", () => {
    const { text } = draw(screen({ extend: { note: "A link can last at most a year from today." } }));
    expect(text(".su-note")).toBe("A link can last at most a year from today.");
  });
});

describe("the steps on PC: a small menu, in the top layer", () => {
  const popover = () => {
    const shown: HTMLElement[] = [];
    const proto = HTMLElement.prototype as unknown as { showPopover?: () => void };
    const had = Object.hasOwn(proto, "showPopover");
    proto.showPopover = function (this: HTMLElement) {
      shown.push(this);
    };
    return {
      shown,
      restore: () => {
        if (!had) delete proto.showPopover;
      },
    };
  };

  it("a menu with the new end of each step; no chips", () => {
    const { q, el } = draw(screen({ pc: true, extend: { open: true } }));
    const m = q<HTMLElement>(".su-menu")!;
    expect(el.hasAttribute("data-pc")).toBe(true);
    expect(q(".su-chips")).toBeNull();
    expect([m.getAttribute("popover"), m.getAttribute("role"), m.getAttribute("aria-label")]).toEqual([
      "auto",
      "menu",
      "Extend",
    ]);
    expect(m.querySelector(".su-menu__t")?.textContent).toBe("From 30 Dec");
    const items = [...m.querySelectorAll<HTMLElement>("[role=menuitem]")];
    expect(items.map((i) => [...i.children].map((c) => c.textContent))).toEqual([
      ["+1 day", "31 Dec, 14:00"],
      ["+7 days", "6 Jan 2027, 14:00"],
      ["+30 days", "Over a year"],
      ["No end", "until revoked"],
    ]);
    expect(items.map((i) => i.classList.contains("su-mi--sep"))).toEqual([false, false, false, true]);
    expect(items.map((i) => i.dataset["k"])).toEqual(["step:1", "step:7", "step:30", "step:0"]);
  });

  it("for a link with no end: From now, and three steps", () => {
    const m = draw(screen({ pc: true, term: NO_END, extend: { open: true } })).q(".su-menu")!;
    expect(m.getAttribute("aria-label")).toBe("Add an end");
    expect(m.querySelector(".su-menu__t")?.textContent).toBe("From now");
    expect([...m.querySelectorAll(".su-mi__d")].map((d) => d.textContent)).toEqual([
      "25 Dec, 09:41",
      "31 Dec, 09:41",
      "23 Jan 2027, 09:41",
    ]);
  });

  it("opens in the top layer once the screen is in the document, and focuses its first step when it just opened", async () => {
    const p = popover();
    try {
      const { q } = draw(screen({ pc: true, extend: { open: true }, enter: "steps" }));
      const m = q<HTMLElement>(".su-menu")!;
      expect(p.shown).toEqual([]);
      await Promise.resolve();
      expect(p.shown).toEqual([m]);
      expect(document.activeElement).toBe(m.querySelector('[data-k="step:1"]'));
      // Not in the document: it never opens.
      linkScreen(ui(), screen({ pc: true, extend: { open: true } }), intents());
      await Promise.resolve();
      expect(p.shown).toEqual([m]);
    } finally {
      p.restore();
    }
  });

  it("drawn again while open, it opens again but leaves the focus where the host put it", async () => {
    const p = popover();
    try {
      const { k } = draw(screen({ pc: true, extend: { open: true } }));
      k("url").focus();
      await Promise.resolve();
      expect(p.shown).toHaveLength(1);
      expect(document.activeElement).toBe(k("url"));
    } finally {
      p.restore();
    }
  });

  it("a step sends its intent; up and down move between the steps, round", () => {
    const on = intents();
    const { k, q } = draw(screen({ pc: true, extend: { open: true } }), on);
    k("step:30").click();
    expect(on.step).toHaveBeenCalledWith(30);
    const m = q(".su-menu")!;
    k("step:0").focus();
    m.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(k("step:1"));
    m.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe(k("step:0"));
    m.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.activeElement).toBe(k("step:1"));
    m.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(document.activeElement).toBe(k("step:0"));
  });

  it("closed by Esc or a click outside: the extend intent with false; its Esc stays out of the panel", () => {
    const on = intents();
    const { q } = draw(screen({ pc: true, extend: { open: true } }), on);
    const m = q(".su-menu")!;
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    const esc = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    m.dispatchEvent(esc);
    // The popover closes itself on Esc (light dismiss): the view must not cancel that.
    expect([esc.defaultPrevented, outer.mock.calls.length]).toEqual([false, 0]);
    document.body.removeEventListener("keydown", outer);
    const toggle = Object.assign(new Event("toggle"), { newState: "closed", oldState: "open" });
    m.dispatchEvent(toggle);
    expect(on.extend).toHaveBeenCalledWith(false);
    const opened = Object.assign(new Event("toggle"), { newState: "open", oldState: "closed" });
    m.dispatchEvent(opened);
    expect(on.extend).toHaveBeenCalledOnce();
  });

  it("busy: the pill says so and no step takes a tap", () => {
    const on = intents();
    const { k } = draw(screen({ pc: true, extend: { open: true, busy: 1 } }), on);
    k("step:7").click();
    expect(on.step).not.toHaveBeenCalled();
    expect(k("ext").getAttribute("aria-busy")).toBe("true");
  });
});

describe("Revoke, last: it asks in place and works only once armed", () => {
  const phase = (revoke: RevokePhase, enter: Enter | null = null) => {
    const on = intents();
    return { on, ...draw(screen({ revoke, enter }), on) };
  };

  it("idle: one quiet red Revoke, named for the person", () => {
    const { k, q, on } = phase("idle");
    expect(k("revoke").textContent).toBe("Revoke");
    expect(k("revoke").getAttribute("aria-label")).toBe("Revoke link for Maria");
    expect(k("revoke").classList.contains("su-btn--quiet")).toBe(true);
    expect(q(".su-ask")).toBeNull();
    k("revoke").click();
    expect(on.revoke).toHaveBeenCalledOnce();
  });

  it("asking: the question with Keep and a red Revoke in the row's place; the red one takes no tap yet", () => {
    const { k, q, on, text } = phase("ask", "ask");
    const foot = q(".su-foot")!;
    expect([foot.classList.contains("is-conf"), foot.classList.contains("is-in")]).toEqual([true, true]);
    expect(q(".su-foot__row")?.hasAttribute("inert")).toBe(true);
    expect(text(".su-ask__q")).toBe("Revoke this link?");
    expect([k("keep").textContent, k("yes").textContent, k("yes").getAttribute("aria-label")]).toEqual([
      "Keep",
      "Revoke",
      "Revoke link for Maria",
    ]);
    expect([k<HTMLButtonElement>("yes").disabled, k("yes").classList.contains("is-armed")]).toEqual([true, false]);
    k("yes").click();
    expect(on.confirm).not.toHaveBeenCalled();
    k("keep").click();
    expect(on.keep).toHaveBeenCalledOnce();
  });

  it("armed: the red Revoke confirms", () => {
    const { k, on } = phase("armed");
    expect([k<HTMLButtonElement>("yes").disabled, k("yes").classList.contains("is-armed")]).toEqual([false, true]);
    k("yes").click();
    expect(on.confirm).toHaveBeenCalledOnce();
  });

  it("busy: both buttons wait", () => {
    const { k, on } = phase("busy");
    expect([
      k<HTMLButtonElement>("yes").disabled,
      k("yes").getAttribute("aria-busy"),
      k<HTMLButtonElement>("keep").disabled,
    ]).toEqual([true, "true", true]);
    k("yes").click();
    expect(on.confirm).not.toHaveBeenCalled();
  });

  it("Esc in the ask is Keep, and the panel does not hear it; not while busy", () => {
    const outer = vi.fn();
    document.body.addEventListener("keydown", outer);
    const a = phase("armed");
    a.k("keep").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    expect([a.on.keep.mock.calls.length, outer.mock.calls.length]).toEqual([1, 0]);
    const b = phase("busy");
    b.k("keep").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect([b.on.keep.mock.calls.length, outer.mock.calls.length]).toEqual([0, 1]);
    document.body.removeEventListener("keydown", outer);
  });

  it("after Create, the ask has Make another link under it, unreachable", () => {
    const { q } = draw(screen({ fresh: true, revoke: "ask" }));
    expect(q(".su-foot__row [data-k=another]")?.closest("[inert]")).not.toBeNull();
  });
});

describe("enter: only the part that just changed animates", () => {
  it("each part has is-in on its own render, and none without enter", () => {
    const all: LinkScreenData = screen({
      fresh: true,
      copied: true,
      qr: true,
      revoke: "ask",
      pc: false,
      extend: { open: true, ok: 7 },
    });
    const parts: Record<Enter, string> = {
      fresh: ".su-av__ok",
      copied: ".su-copy",
      qr: ".su-qr",
      steps: ".su-chips",
      ok: ".su-ok",
      ask: ".su-foot",
    };
    for (const [part, sel] of Object.entries(parts) as [Enter, string][]) {
      const { el } = draw({ ...all, enter: part });
      expect(
        [...el.querySelectorAll(".is-in")].map((e) => e.matches(sel) || (part === "ok" && e.matches(".su-term__g"))),
        part,
      ).not.toContain(false);
      expect(el.querySelector(`${sel}.is-in`), part).not.toBeNull();
    }
    expect(draw({ ...all, enter: null }).el.querySelectorAll(".is-in")).toHaveLength(0);
  });
});

describe("the focus keys", () => {
  it("every control has its data-k, unique on the screen", () => {
    const { el } = draw(screen({ fresh: true, qr: true, revoke: "armed", extend: { open: true } }));
    const keys = [...el.querySelectorAll<HTMLElement>("button, input")].map((b) => b.dataset["k"]);
    expect(keys).toEqual([
      "url",
      "copy",
      "send",
      "qr",
      "ext",
      "step:1",
      "step:7",
      "step:30",
      "step:0",
      "another",
      "revoke",
      "keep",
      "yes",
    ]);
  });

  it("the types the host builds its data with", () => {
    const s: Step = { days: 30 as StepDays, end: null, far: true };
    expect(stepsOf(true).map((x) => x.days)).toEqual([1, 7, 30, 0]);
    expect(s.far).toBe(true);
  });
});
