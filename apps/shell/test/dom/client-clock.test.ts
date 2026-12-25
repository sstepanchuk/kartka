// The browser's clock (client/clock.ts browserClock): the card's one Clock over Date, performance and the timers.
import { afterEach, expect, it, vi } from "vitest";
import { browserClock } from "../../src/client/clock.ts";

afterEach(() => {
  vi.useRealTimers();
});

it("reads Date.now and performance.now, and its timers are the window's", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  vi.setSystemTime(Date.UTC(2026, 11, 25, 12));
  const clock = browserClock();
  expect(clock.now()).toBe(Date.UTC(2026, 11, 25, 12));
  const mono = clock.mono();
  const fired: string[] = [];
  clock.setTimeout(() => fired.push("a"), 10);
  const t = clock.setTimeout(() => fired.push("b"), 20);
  clock.clearTimeout(t);
  vi.advanceTimersByTime(25);
  expect(fired).toEqual(["a"]);
  expect(clock.mono() - mono).toBe(25);
  expect(clock.now()).toBe(Date.UTC(2026, 11, 25, 12) + 25);
  const r = clock.random();
  expect(r >= 0 && r < 1).toBe(true);
});
