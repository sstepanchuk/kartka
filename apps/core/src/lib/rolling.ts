// A rolling-window counter in memory. The caller gives the numbers: ArtifactDO
// counts LINK_RATE_LIMIT calls per LINK_RATE_PERIOD_S for each budget key with it (9.10 step 10).

/** Keys in a RollingLimit before it drops the idle ones. */
const KEYS_SWEEP = 1024;

/**
 * At most `max` calls per key in any `windowMs`, a rolling window. A refused call is not counted. Memory only: it
 * starts over when its owner leaves memory. At most `max` times per key; keys idle for a whole window go when the map
 * holds KEYS_SWEEP keys.
 */
export class RollingLimit {
  private readonly hits = new Map<string, number[]>();
  private readonly max: number;
  private readonly windowMs: number;

  constructor(max: number, windowMs: number) {
    this.max = max;
    this.windowMs = windowMs;
  }

  /** True: allowed, and counted at `now` (ms). */
  take(key: string, now: number): boolean {
    const from = now - this.windowMs;
    let times = this.hits.get(key);
    if (times === undefined) {
      if (this.hits.size >= KEYS_SWEEP)
        for (const [k, t] of this.hits) if ((t.at(-1) ?? from) <= from) this.hits.delete(k);
      times = [];
      this.hits.set(key, times);
    }
    let gone = 0;
    while (gone < times.length && (times[gone] as number) <= from) gone++;
    if (gone > 0) times.splice(0, gone);
    if (times.length >= this.max) return false;
    times.push(now);
    return true;
  }
}
