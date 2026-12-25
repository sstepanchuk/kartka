// A card's one clock (U8; ARCHITECTURE 9.1): every time, timer and chance that a card and its host read, so
// a test drives them all with one fake. The link shell (shell.ts) and the chat viewer (viewer/app.ts) build theirs
// with browserClock.

/** A card's one clock: every time and chance it reads, so a test drives them all. */
export type Clock = {
  /** Wall clock, epoch ms: token expiry. */
  now(): number;
  /** Monotonic ms (performance.now): pacing and coalescing windows, which a clock change must not move. */
  mono(): number;
  random(): number;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
};

/** The browser's clock: Date.now, performance.now, Math.random and the window's timers. */
export function browserClock(): Clock {
  return {
    now: Date.now,
    mono: () => performance.now(),
    random: Math.random,
    setTimeout: (cb, ms) => setTimeout(cb, ms),
    clearTimeout: (t) => clearTimeout(t as ReturnType<typeof setTimeout>),
  };
}
