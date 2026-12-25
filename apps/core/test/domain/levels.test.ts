// The order of the levels (domain/levels.ts): view < data < owner.

import { describe, expect, it } from "vitest";
import { levelAllows, LEVELS, minLevel } from "../../src/domain/levels.ts";

describe("levels", () => {
  it("are ordered view < data < owner", () => {
    expect(LEVELS).toEqual(["view", "data", "owner"]);
  });

  it("levelAllows: a level allows itself and every lower one, never a higher one", () => {
    const table = LEVELS.flatMap((have) => LEVELS.map((need) => `${have}>=${need}:${levelAllows(have, need)}`));
    expect(table).toEqual([
      "view>=view:true",
      "view>=data:false",
      "view>=owner:false",
      "data>=view:true",
      "data>=data:true",
      "data>=owner:false",
      "owner>=view:true",
      "owner>=data:true",
      "owner>=owner:true",
    ]);
  });

  it("minLevel: the lower of two, in either order", () => {
    for (const a of LEVELS)
      for (const b of LEVELS) expect(minLevel(a, b)).toBe(LEVELS.indexOf(a) <= LEVELS.indexOf(b) ? a : b);
    expect(minLevel("owner", "data")).toBe("data");
    expect(minLevel("view", "owner")).toBe("view");
  });
});
