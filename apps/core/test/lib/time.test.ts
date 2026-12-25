// Time in answers and tokens (lib/time.ts): ISO 8601 in UTC with whole seconds (ARCHITECTURE 7.1), unix
// seconds, and the units of the durations.
import { describe, expect, it } from "vitest";
import { DAY_MS, HOUR_MS, iso, MINUTE_MS, nowSec } from "../../src/lib/time.ts";

const NOW = Date.parse("2026-12-23T12:00:00.250Z");

describe("iso", () => {
  it("UTC with whole seconds", () => {
    expect(iso(NOW)).toBe("2026-12-23T12:00:00Z");
    expect(iso(NOW + 999)).toBe("2026-12-23T12:00:01Z");
    expect(iso(null)).toBeNull();
  });
});

describe("nowSec", () => {
  it("floors the caller's clock to seconds; Date.now() by default", () => {
    expect(nowSec(NOW)).toBe(Math.floor(NOW / 1000));
    expect(nowSec(NOW + 749)).toBe(nowSec(NOW));
    const before = Math.floor(Date.now() / 1000);
    const got = nowSec();
    expect(got).toBeGreaterThanOrEqual(before);
    expect(got).toBeLessThanOrEqual(Math.floor(Date.now() / 1000));
  });
});

it("the units", () => {
  expect([MINUTE_MS, HOUR_MS, DAY_MS]).toEqual([60_000, 3_600_000, 86_400_000]);
});
