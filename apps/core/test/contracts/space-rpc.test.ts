// What the Worker and the Space DO agree on (contracts/space-rpc.ts): the agent upload limits.
import { describe, expect, it } from "vitest";
import { UPLOAD_DECLARE_MAX, UPLOAD_KEEP_MS, UPLOAD_TOKEN_TTL_MS } from "../../src/contracts/space-rpc.ts";

describe("agent uploads (4.8)", () => {
  it("limits", () => {
    expect(UPLOAD_DECLARE_MAX).toBe(20);
    expect(UPLOAD_TOKEN_TTL_MS).toBe(15 * 60 * 1000);
    expect(UPLOAD_KEEP_MS).toBe(24 * 60 * 60 * 1000);
  });
});
