// contracts/fault.ts (U3): every server table answers every member of its part of the Fault union. Each table is a
// mapped type over the union, so a new member, or a row of no member, fails the typecheck; each `@ts-expect-error`
// below proves that for one table (if a table stopped being exhaustive, the directive itself would fail). The rows are
// pinned too: they keep today's answers.
import { describe, expect, it } from "vitest";
import type { AccessError, Fault, PublishFault, Why } from "../../src/contracts/fault.ts";
import { BYE_OF } from "../../src/do/artifact/sockets/protocol.ts";
import { ERROR_HINTS, hintOf, type McpFault } from "../../src/mcp/errors.ts";
import { READ_ANSWERS } from "../../src/routes/people/answers.ts";
import { SHARING_REASON } from "../../src/edge/share-links.ts";

describe("the fault tables", () => {
  it("each table fails the typecheck without a row, or with a row of no fault", () => {
    const { unavailable: _u, ...readShort } = READ_ANSWERS;
    // @ts-expect-error the people table without `unavailable`
    const read: { readonly [F in Exclude<Fault, PublishFault>]: unknown } = readShort;
    const { conflict: _c, ...hintsShort } = ERROR_HINTS;
    // @ts-expect-error the MCP table without `conflict`
    const hints: { readonly [F in Exclude<McpFault, PublishFault>]: string } = hintsShort;
    // @ts-expect-error the bye table with a fault it does not take
    const bye: { readonly [E in AccessError]: string } = { ...BYE_OF, dummy_fault: "revoked" };
    // @ts-expect-error the sharing words with a why that does not exist
    const why: { readonly [W in Why]: string } = { ...SHARING_REASON, dummy_why: "x" };
    expect([read, hints, bye, why]).toHaveLength(4);
  });

  it("the people read table: one 404 for every refusal, 400, 429 and 502 as today (decision 119)", () => {
    const told = Object.entries(READ_ANSWERS).filter(([, a]) => a.status !== 404);
    expect(Object.fromEntries(told)).toEqual({
      invalid: { as: "json", status: 400, error: "invalid" },
      rate_limited: { as: "json", status: 429, error: "rate_limited" },
      slot: { as: "json", status: 429, error: "rate_limited" },
      unavailable: { as: "json", status: 502, error: "unavailable" },
      method: { as: "text", status: 405, text: "Method not allowed" },
      query: { as: "json", status: 400, error: "invalid" },
    });
    for (const [f, a] of Object.entries(READ_ANSWERS))
      if (a.status === 404) expect(a, f).toEqual({ as: "json", status: 404, error: "not_found" });
  });

  it("the bye table and the MCP hints", () => {
    expect(BYE_OF).toEqual({ not_found: "revoked", revoked: "revoked", expired: "expired", trashed: "deleted" });
    expect(Object.keys(ERROR_HINTS)).toEqual([
      ...["not_found", "revoked", "expired", "trashed", "forbidden", "invalid", "too_large", "conflict", "exists"],
      ...["rate_limited", "unsupported_media"],
    ]);
    expect(hintOf("conflict")).toBe(ERROR_HINTS.conflict);
    // The edge's own never reach a tool; the publish pipeline's own carry their reason instead.
    for (const code of [
      "unavailable",
      "busy",
      "secret_detected",
      "edit_not_found",
      "edit_ambiguous",
      "toString",
      "constructor",
      "",
    ]) {
      expect(hintOf(code), code).toBeUndefined();
    }
  });
});
