// One slot of the LINK_RATE binding (src/edge/slots.ts; ARCHITECTURE 9.10 step 10; decisions 114 and 120): the key of
// each budget, the binding's answer, and the real binding from the template. Its use on data.json and the DO's strict
// count: test/routes/people/limits.test.ts.
// The local binding counts in wall-clock windows, so the integration test starts well inside one window.
import { newLinkId, type ArtifactId, type LinkId } from "@kartka/proto/ids";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";
import { takeSlot } from "../../src/edge/slots.ts";
import { LINK_RATE_LIMIT, LINK_RATE_PERIOD_S } from "../../src/contracts/quotas.ts";

const ID = "lim000000001" as ArtifactId;
const LINK = "Lm1_x-Z9" as LinkId;

type Limit = (o: RateLimitOptions) => Promise<RateLimitOutcome>;

/** A fake LINK_RATE binding. */
function fakeRate(limit: Limit): RateLimit {
  return { limit };
}

/** Waits when the current 60-second window ends within 5 s, so a run of requests stays in one window. */
async function freshWindow(): Promise<void> {
  const left = LINK_RATE_PERIOD_S * 1000 - (Date.now() % (LINK_RATE_PERIOD_S * 1000));
  if (left < 5000) await new Promise((r) => setTimeout(r, left + 200));
}

describe("takeSlot", () => {
  it("takeSlot takes the slot of the budget that it is given", async () => {
    const claims = { kind: "link", linkId: LINK } as const;
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    const e = fakeRate(limit);
    await takeSlot(e, ID, claims, "follow");
    await takeSlot(e, ID, claims, "preview");
    await takeSlot(e, ID, claims, "read");
    expect(limit.mock.calls.map((c) => c[0])).toEqual([
      { key: `${ID}:f:l:${LINK}` },
      { key: `${ID}:p:l:${LINK}` },
      { key: `${ID}:l:${LINK}` },
    ]);
  });

  it("passes only the key; true when allowed, false when refused, true when the binding fails", async () => {
    const claims = { kind: "link", linkId: LINK } as const;
    const limit = vi.fn<Limit>(async () => ({ success: true }));
    expect(await takeSlot(fakeRate(limit), ID, claims, "read")).toBe(true);
    expect(limit).toHaveBeenCalledWith({ key: `${ID}:l:${LINK}` });
    expect(
      await takeSlot(
        fakeRate(async () => ({ success: false })),
        ID,
        claims,
        "read",
      ),
    ).toBe(false);
    expect(
      await takeSlot(
        fakeRate(() => Promise.reject(new Error("down"))),
        ID,
        claims,
        "read",
      ),
    ).toBe(true);
    const sync = fakeRate(() => {
      throw new Error("sync");
    });
    expect(await takeSlot(sync, ID, claims, "read")).toBe(true);
  });

  // freshWindow may wait 5 s, more than the default test timeout.
  it("the binding from the template allows LINK_RATE_LIMIT requests per key and refuses the next", {
    timeout: 20_000,
  }, async () => {
    await freshWindow();
    const claims = { kind: "link", linkId: newLinkId() } as const;
    const got: boolean[] = [];
    for (let i = 0; i <= LINK_RATE_LIMIT; i++) got.push(await takeSlot(env.LINK_RATE, ID, claims, "read"));
    expect(got.slice(0, LINK_RATE_LIMIT).every((x) => x)).toBe(true);
    expect(got[LINK_RATE_LIMIT]).toBe(false);
    // Another link of the same artifact has its own slots.
    expect(await takeSlot(env.LINK_RATE, ID, { kind: "link", linkId: newLinkId() }, "read")).toBe(true);
  });
});
