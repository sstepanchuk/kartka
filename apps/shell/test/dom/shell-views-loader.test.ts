// The cold-open loader (ARCHITECTURE 9.15 item 10; shell/views/loader.ts loaderView): its states as classes and
// attributes, in time. The motion itself is the stylesheet's (the probe looks at it in a browser).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COLD_OFF_MS, GLYPH_OFF_MS, LATE_MS, LINE_MIN_MS, LOADER_MS } from "../../src/shell/timing.ts";
import { loaderView } from "../../src/shell/views/loader.ts";

beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = `<main id="stage" class="stage"><div class="card"></div></main>`;
});
afterEach(() => vi.useRealTimers());

const stage = (): HTMLElement => document.getElementById("stage")!;

describe("loaderView", () => {
  it("shows nothing for a card ready within LOADER_MS: the box fades in at once", () => {
    const cold = loaderView(document, stage());
    const el = stage().querySelector(".loader")!;
    // Its caption is in the phone's language already: the browser does not translate it (decision 121 Q5).
    expect([stage().firstElementChild, el.getAttribute("aria-hidden"), el.getAttribute("translate")]).toEqual([
      el,
      "true",
      "no",
    ]);
    cold(true);
    expect([stage().getAttribute("data-cold"), stage().hasAttribute("aria-busy")]).toEqual(["wait", true]);
    vi.advanceTimersByTime(LOADER_MS - 1);
    cold(false);
    expect([stage().getAttribute("data-cold"), el.className, stage().hasAttribute("aria-busy")]).toEqual([
      "in",
      "loader",
      false,
    ]);
    // The box keeps its --bg until its own fade has ended.
    vi.advanceTimersByTime(COLD_OFF_MS - 1);
    expect(stage().getAttribute("data-cold")).toBe("in");
    vi.advanceTimersByTime(1);
    expect(stage().hasAttribute("data-cold")).toBe(false);
    vi.advanceTimersByTime(LATE_MS);
    expect([stage().hasAttribute("data-cold"), el.className]).toEqual([false, "loader"]);
  });

  it("shows the glyph after LOADER_MS, the caption at LATE_MS, and keeps the glyph LINE_MIN_MS once it showed", () => {
    const cold = loaderView(document, stage());
    const el = stage().querySelector(".loader")!;
    cold(true);
    // Again while it waits: the clock does not start over.
    vi.advanceTimersByTime(LOADER_MS - 100);
    cold(true);
    vi.advanceTimersByTime(100);
    expect(el.className).toBe("loader on");
    vi.advanceTimersByTime(LATE_MS - LOADER_MS);
    expect([el.className, el.querySelector("p")!.textContent]).toEqual(["loader on late", "Still connecting…"]);
    cold(false);
    // The card does not wait for the glyph; the glyph went past its minimum long ago, so it goes now.
    expect(stage().getAttribute("data-cold")).toBe("in");
    vi.advanceTimersByTime(0);
    expect(el.className).toBe("loader");
  });

  it("a reveal just after LOADER_MS keeps the glyph until LINE_MIN_MS has passed", () => {
    const cold = loaderView(document, stage());
    const el = stage().querySelector(".loader")!;
    cold(true);
    vi.advanceTimersByTime(LOADER_MS + 50);
    cold(false);
    expect([stage().getAttribute("data-cold"), el.className]).toEqual(["in", "loader on"]);
    vi.advanceTimersByTime(LINE_MIN_MS - 51);
    expect(el.className).toBe("loader on");
    vi.advanceTimersByTime(1);
    expect(el.className).toBe("loader");
    // The box keeps its --bg until the glyph under it has faded.
    vi.advanceTimersByTime(GLYPH_OFF_MS - 1);
    expect(stage().getAttribute("data-cold")).toBe("in");
    vi.advanceTimersByTime(1);
    expect(stage().hasAttribute("data-cold")).toBe(false);
    // Try again: the wait starts over, with its own 300 ms.
    cold(true);
    vi.advanceTimersByTime(LOADER_MS - 1);
    expect([stage().getAttribute("data-cold"), el.className]).toEqual(["wait", "loader"]);
    vi.advanceTimersByTime(1);
    expect(el.className).toBe("loader on");
  });

  it("waits for the stylesheet's fades (shell.css): the box's --t-fx, the glyph's --t-fast, and a 50 ms margin", async () => {
    const fsName = "node:fs";
    const fs = (await import(/* @vite-ignore */ fsName)) as {
      readFileSync(p: string, enc: "utf8"): string;
      existsSync(p: string): boolean;
    };
    const cwd = (globalThis as unknown as { process: { cwd(): string } }).process.cwd();
    const css = fs.readFileSync(
      [`${cwd}/src/shell.css`, `${cwd}/apps/shell/src/shell.css`].find((p) => fs.existsSync(p))!,
      "utf8",
    );
    const ms = (token: string): number => Number(new RegExp(`${token}:\\s*(\\d+)ms;`).exec(css)?.[1]);
    expect(css).toMatch(/\.stage\[data-cold\] > \.card \{[^}]*transition: opacity var\(--t-fx\)/);
    expect(css).toMatch(/\.loader > i \{[^}]*transition: opacity var\(--t-fast\)/);
    expect([COLD_OFF_MS, GLYPH_OFF_MS]).toEqual([ms("--t-fx") + 50, ms("--t-fast") + 50]);
  });
});
