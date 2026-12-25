// Shared test support (CODEMAP 8): letting queued work run. Under vi.useFakeTimers, `task` waits on faked
// timers: advance them (vi.advanceTimersByTimeAsync) instead.

/** `rounds` microtask turns: port delivery and promise chains up to that depth. */
export async function tick(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

/** One macrotask (setTimeout 0), then the microtasks it queued. */
export async function task(): Promise<void> {
  await new Promise((r) => setTimeout(r, 0));
  await tick();
}
