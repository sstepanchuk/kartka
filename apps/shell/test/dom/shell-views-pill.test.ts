// The back pill (ARCHITECTURE 9.13 item 5; shell/views/pill.ts backPill): its states as classes and attributes, in
// time. The motion itself is the stylesheet's (the probe looks at it in a browser).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backPill } from "../../src/shell/views/pill.ts";
import { FOLD_MS } from "../../src/shell/timing.ts";

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `<main id="stage" class="stage"><div class="card"></div></main>`;
});
afterEach(() => vi.useRealTimers());

const stage = (): HTMLElement => document.getElementById("stage")!;

describe("backPill", () => {
  const rig = () => {
    const back = vi.fn();
    const pill = backPill(document, stage(), back);
    const nav = document.getElementById("back")!;
    const button = nav.querySelector("button")!;
    const tap = (): void => {
      button.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "touch" }));
      // A tap focuses the button (Chrome) before its click.
      button.dispatchEvent(new FocusEvent("focus"));
      button.click();
    };
    return { back, pill, nav, button, tap };
  };

  it("floats first in the stage, with the title as text and its words in aria-label up to 64 characters", () => {
    const { pill, nav, button } = rig();
    expect([stage().firstElementChild, nav.hidden, nav.getAttribute("translate")]).toEqual([nav, true, "no"]);
    pill(`${"Й".repeat(50)}`);
    expect(nav.hidden).toBe(false);
    expect(button.textContent).toBe(`${"Й".repeat(39)}…`);
    expect(button.getAttribute("aria-label")).toBe(`Back to ${"Й".repeat(50)}`);
    pill(`${"😀".repeat(100)}`);
    expect(button.getAttribute("aria-label")).toBe(`Back to ${"😀".repeat(63)}…`);
  });

  it("card A's title over card B holds no control, bidi or invisible character (the characters PERSON_BAD_RE refuses)", () => {
    // locales.test.ts keeps deck.ts LABEL_BAD_RE the same as proto share.ts PERSON_BAD_RE.
    const { pill, button } = rig();
    // A label from an entry (history.state `b`) reaches the pill with no deck in between.
    pill("Pay\u202E\u2066gpj.exe\u2069 \u200Bnow\u0007\u2028here \uFEFFok \u200D👩\u200D💻");
    expect(button.textContent).toBe("Paygpj.exe now here ok \u200D👩\u200D💻");
    expect(button.getAttribute("aria-label")).toBe("Back to Paygpj.exe now here ok \u200D👩\u200D💻");
    pill("\u202E\u200B");
    expect([button.textContent, button.getAttribute("aria-label")]).toEqual(["Back", "Back"]);
  });

  it("folds after FOLD_MS; a tap on the circle unfolds it and does not go back; a tap on the open pill goes back", () => {
    const { back, pill, nav, tap } = rig();
    pill("Shopping list");
    expect(nav.className).toBe("back");
    vi.advanceTimersByTime(FOLD_MS - 1);
    expect(nav.className).toBe("back");
    vi.advanceTimersByTime(1);
    expect(nav.className).toBe("back fold");
    tap();
    expect([nav.className, back.mock.calls.length]).toEqual(["back unfold", 0]);
    // It folds again FOLD_MS later.
    vi.advanceTimersByTime(FOLD_MS);
    expect(nav.className).toBe("back fold");
    tap();
    tap();
    expect(back).toHaveBeenCalledTimes(1);
  });

  it("a mouse over it unfolds it and holds it open until it leaves; a touch pointer does not", () => {
    const { pill, nav, button } = rig();
    pill("Shopping list");
    vi.advanceTimersByTime(FOLD_MS);
    button.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "touch" }));
    expect(nav.className).toBe("back fold");
    button.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
    expect(nav.className).toBe("back unfold");
    vi.advanceTimersByTime(FOLD_MS * 2);
    expect(nav.className).toBe("back unfold");
    button.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
    vi.advanceTimersByTime(FOLD_MS);
    expect(nav.className).toBe("back fold");
  });

  it("each show opens it again (with no ask: as free); null hides it and stops the fold", () => {
    const { pill, nav, button } = rig();
    pill("A");
    vi.advanceTimersByTime(FOLD_MS);
    pill("B");
    expect([nav.className, button.textContent]).toEqual(["back", "B"]);
    vi.advanceTimersByTime(FOLD_MS);
    pill("B");
    expect(nav.className).toBe("back");
    pill(null);
    expect([nav.hidden, nav.className]).toEqual([true, "back"]);
    vi.advanceTimersByTime(FOLD_MS);
    expect(nav.className).toBe("back");
    pill("");
    expect([nav.hidden, button.textContent, button.getAttribute("aria-label")]).toEqual([false, "Back", "Back"]);
  });

  describe("the corner check (decision 121, «Розумна»)", () => {
    /** A pill whose asks the test answers: each ask's rectangle and its `done`. */
    const asking = () => {
      const r = rig();
      const asks: { rect: unknown; done: (busy: boolean | null) => void; cls: string; hidden: boolean }[] = [];
      const show = (label: string | null): void =>
        r.pill(
          label,
          (rect, done) => void asks.push({ rect, done, cls: r.nav.className, hidden: r.nav.hidden === true }),
        );
      return { ...r, asks, show };
    };

    it("lays the pill out open and unseen while it asks, with the open pill's rectangle in the stage", () => {
      const { asks, nav, show } = asking();
      show("Shopping list");
      // happy-dom has no layout: the offsets are 0, but the shape is the one rt checks.
      expect(asks).toEqual([
        { rect: { x: 0, y: 0, w: 0, h: 0 }, done: expect.any(Function), cls: "back wait", hidden: false },
      ]);
      expect(nav.className).toBe("back wait");
      vi.advanceTimersByTime(FOLD_MS * 2);
      expect(nav.className).toBe("back wait");
    });

    it("free: open, then folded FOLD_MS later, as before", () => {
      const { asks, nav, show } = asking();
      show("Shopping list");
      asks[0]!.done(false);
      expect(nav.className).toBe("back");
      vi.advanceTimersByTime(FOLD_MS - 1);
      expect(nav.className).toBe("back");
      vi.advanceTimersByTime(1);
      expect(nav.className).toBe("back fold");
    });

    it("busy: born folded and never opens by itself; a tap opens it, a second tap goes back; it folds FOLD_MS after a tap", () => {
      const { asks, back, nav, show, tap } = asking();
      show("Shopping list");
      asks[0]!.done(true);
      expect(nav.className).toBe("back fold born");
      vi.advanceTimersByTime(FOLD_MS * 3);
      expect(nav.className).toBe("back fold born");
      tap();
      expect([nav.className, back.mock.calls.length]).toEqual(["back unfold", 0]);
      vi.advanceTimersByTime(FOLD_MS - 1);
      expect(nav.className).toBe("back unfold");
      tap();
      expect(back).toHaveBeenCalledTimes(1);
      tap();
      vi.advanceTimersByTime(FOLD_MS);
      expect(nav.className).toBe("back fold");
    });

    it("no answer (null) is busy", () => {
      const { asks, nav, show } = asking();
      show("Shopping list");
      asks[0]!.done(null);
      expect(nav.className).toBe("back fold born");
    });

    it("each show asks again; an answer for an earlier show, or after the pill went, changes nothing", () => {
      const { asks, nav, show } = asking();
      show("A");
      show("B");
      expect(asks).toHaveLength(2);
      asks[0]!.done(true);
      expect(nav.className).toBe("back wait");
      asks[1]!.done(false);
      expect(nav.className).toBe("back");
      show(null);
      asks[1]!.done(true);
      expect([nav.hidden, nav.className]).toEqual([true, "back"]);
      show("B");
      expect(asks).toHaveLength(3);
    });
  });
});
