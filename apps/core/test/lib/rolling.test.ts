// The strict count's rolling window (lib/rolling.ts; ARCHITECTURE 9.10 step 10): RollingLimit, a pure
// counter in memory, with ArtifactDO's numbers.
import { describe, expect, it } from "vitest";
import { LINK_RATE_LIMIT, LINK_RATE_PERIOD_S } from "../../src/contracts/quotas.ts";
import { RollingLimit } from "../../src/lib/rolling.ts";

const strict = (): RollingLimit => new RollingLimit(LINK_RATE_LIMIT, LINK_RATE_PERIOD_S * 1000);

describe("RollingLimit", () => {
  it("allows LINK_RATE_LIMIT calls per key in any period; a refused call is not counted; each call leaves after one period", () => {
    const r = strict();
    const t0 = 1_000_000;
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect(r.take("l:a", t0 + i * 100)).toBe(true);
    expect(r.take("l:a", t0 + 6_000)).toBe(false);
    expect(r.take("m:b", t0 + 6_000)).toBe(true);
    // A rolling window: the first call counts until one whole period after it.
    expect(r.take("l:a", t0 + LINK_RATE_PERIOD_S * 1000 - 1)).toBe(false);
    expect(r.take("l:a", t0 + LINK_RATE_PERIOD_S * 1000)).toBe(true);
    expect(r.take("l:a", t0 + LINK_RATE_PERIOD_S * 1000)).toBe(false);
    expect(r.take("l:a", t0 + LINK_RATE_PERIOD_S * 1000 + 100)).toBe(true);
    // Long after, the key starts over.
    for (let i = 0; i < LINK_RATE_LIMIT; i++) expect(r.take("l:a", t0 + 10 * LINK_RATE_PERIOD_S * 1000)).toBe(true);
  });

  it("drops idle keys when the map grows, and keeps the busy ones", () => {
    const r = strict();
    const hits = (r as unknown as { hits: Map<string, number[]> }).hits;
    for (let i = 0; i < 1024; i++) r.take(`l:${i}`, 0);
    expect(hits.size).toBe(1024);
    r.take("l:0", LINK_RATE_PERIOD_S * 1000 - 1);
    r.take("l:new", LINK_RATE_PERIOD_S * 1000);
    expect([...hits.keys()].sort()).toEqual(["l:0", "l:new"]);
  });

  it("takes its numbers from the caller", () => {
    const r = new RollingLimit(2, 10);
    expect([r.take("k", 0), r.take("k", 5), r.take("k", 9), r.take("k", 10), r.take("k", 11)]).toEqual([
      true,
      true,
      false,
      true,
      false,
    ]);
    expect(r.take("k", 15)).toBe(true);
  });
});
