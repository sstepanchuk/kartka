// The isolate's hold budget (src/edge/hold.ts; ARCHITECTURE 9.3, 9.5, 9.8): what an upload takes, the wait for room,
// and the TTL that ends a hold whose release never ran. Its use by /mcp: test/mcp/http-hold.test.ts.
import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { describe, expect, it } from "vitest";
import { heldBytes, hold, HOLD_TTL_MS, holdCost } from "../../src/edge/hold.ts";

describe("the hold budget", () => {
  it("the hold budget lets one largest upload through at a time and frees on release", async () => {
    const first = await hold(FILE_MAX_BYTES);
    expect(first).not.toBeNull();
    expect(heldBytes()).toBe(holdCost(FILE_MAX_BYTES));
    // A second one waits, and gives up when no room comes.
    expect(await hold(FILE_MAX_BYTES, 50)).toBeNull();
    // A small one fits beside it.
    const small = await hold(1024 * 1024, 50);
    expect(small).not.toBeNull();
    const waiting = hold(FILE_MAX_BYTES, 5_000);
    first?.();
    first?.();
    small?.();
    const second = await waiting;
    expect(second).not.toBeNull();
    second?.();
    expect(heldBytes()).toBe(0);
  });

  it("a hold whose release never ran ends by itself after HOLD_TTL_MS", async () => {
    const lost = await hold(FILE_MAX_BYTES);
    expect(lost).not.toBeNull();
    expect(heldBytes()).toBe(holdCost(FILE_MAX_BYTES));
    // A request cancelled before its `finally` never calls the release.
    expect(heldBytes(Date.now() + HOLD_TTL_MS)).toBe(0);
    lost?.();
    expect(heldBytes()).toBe(0);
  });
});
