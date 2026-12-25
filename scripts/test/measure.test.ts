// pnpm measure (scripts/measure.ts): the ledger it writes and the table it prints.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { measure, readBuilt, SIZE_PINS, type Measured } from "../build/sizes.ts";
import { formatLedger, LEDGER, ledgerOf, report, type Ledger } from "../measure.ts";
import { REPO } from "../sameness.ts";

const m = (pin: keyof typeof SIZE_PINS, size: number): Measured => ({
  pin,
  limit: SIZE_PINS[pin].limit,
  size,
  free: SIZE_PINS[pin].limit - 1 - size,
});

describe("measure", () => {
  // Sizes relative to the pins as they are, so a pin that moves leaves these cases alone.
  const RT = SIZE_PINS.rt.limit;
  const VIEWER = SIZE_PINS.viewer.limit;

  it("records each pin's free bytes and keeps the coordinator's budgets", () => {
    const old: Ledger = {
      config: "kartka.config.example.json",
      at: "abc",
      pins: { rt: { limit: RT, size: RT - 200, free: 199, budgets: { R: 120 } } },
    };
    const l = ledgerOf([m("rt", RT - 100), m("viewer", VIEWER - 10_000)], "def", old);
    expect(l.pins["rt"]).toEqual({ limit: RT, size: RT - 100, free: 99, budgets: { R: 120 } });
    expect(l.pins["viewer"]).toEqual({ limit: VIEWER, size: VIEWER - 10_000, free: 9_999, budgets: {} });
    expect(JSON.parse(formatLedger(l))).toEqual(l);
    expect(formatLedger(l).split("\n")[4]).toBe(
      `    "rt": {"limit":${RT},"size":${RT - 100},"free":99,"budgets":{"R":120}},`,
    );
  });

  it("prints the bytes used since the ledger, and OVER past a pin", () => {
    const old: Ledger = {
      config: "kartka.config.example.json",
      at: "abc",
      pins: { rt: { limit: RT, size: RT - 200, free: 199, budgets: { R: 120 } } },
    };
    const lines = report([m("rt", RT - 100), m("viewer", VIEWER)], old);
    expect(lines[1]).toMatch(new RegExp(`^rt\\s+${RT - 100} chars\\s+${RT}\\s+99\\s+199\\s+100\\s+R 120$`));
    expect(lines[2]).toMatch(new RegExp(`^viewer\\s+${VIEWER} bytes\\s+${VIEWER}\\s+-1 OVER\\s+-\\s+-$`));
  });

  it("the committed ledger has every pin of SIZE_PINS, with free = limit - 1 - size", () => {
    const ledger = JSON.parse(readFileSync(LEDGER, "utf8")) as Ledger;
    expect(Object.keys(ledger.pins)).toEqual(Object.keys(SIZE_PINS));
    for (const [pin, p] of Object.entries(ledger.pins)) {
      expect(p.limit, pin).toBe(SIZE_PINS[pin as keyof typeof SIZE_PINS].limit);
      expect(p.free, pin).toBe(p.limit - 1 - p.size);
    }
    // The build in place is measured the same way.
    expect(measure(readBuilt(REPO)).map((x) => x.pin)).toEqual(Object.keys(ledger.pins));
  });
});
