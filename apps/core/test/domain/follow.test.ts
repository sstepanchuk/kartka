// domain/follow.ts (ARCHITECTURE 4.11): the delegation rule, the follow socket's tags and the cut entries, pinned
// literally (the tags find sockets across hibernation; the fan-out's root crosses from A's DO to B's).
import type { ArtifactId, LinkId, MemberId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import { cutKey, cutMatches, delegation, FOLLOW_TAG, followSocketTags, followTag } from "../../src/domain/follow.ts";

const A = "aaaaaaaaaaaa" as ArtifactId;
const LINK = "Ab3_x-Z9" as LinkId;
const MID = "Mm1_x-Z9" as MemberId;

describe("follow rules", () => {
  it("delegation: the root's own member at owner; else the voucher at min(level, reach); else nobody", () => {
    const own = { mid: "own" };
    const voucher = { mid: "voucher" };
    expect(delegation("view", "data", own, voucher)).toEqual({ by: own, level: "owner" });
    expect(delegation("data", "view", null, voucher)).toEqual({ by: voucher, level: "view" });
    expect(delegation("view", "data", null, voucher)).toEqual({ by: voucher, level: "view" });
    // An owner root counts as above `data`: it gets the reach.
    expect(delegation("owner", "data", null, voucher)).toEqual({ by: voucher, level: "data" });
    expect(delegation("owner", "view", null, null)).toBeNull();
  });

  it("the tags of a follow socket and of A's fan-out, literally", () => {
    expect(FOLLOW_TAG).toBe("f");
    expect(followTag(A)).toBe("f:aaaaaaaaaaaa");
    expect(followTag(A, "l:Ab3_x-Z9")).toBe("f:aaaaaaaaaaaa:l:Ab3_x-Z9");
    expect(followSocketTags(A, { kind: "link", linkId: LINK }, MID)).toEqual([
      "f",
      "f:aaaaaaaaaaaa",
      "f:aaaaaaaaaaaa:l:Ab3_x-Z9",
      "m:Mm1_x-Z9",
    ]);
    expect(followSocketTags(A, { kind: "member", mid: "Root0001" as MemberId }, MID)).toEqual([
      "f",
      "f:aaaaaaaaaaaa",
      "f:aaaaaaaaaaaa:m:Root0001",
      "m:Mm1_x-Z9",
    ]);
  });

  it("cut entries: one for all of A, or one for a root of A", () => {
    expect(cutKey(A)).toBe("aaaaaaaaaaaa");
    expect(cutKey(A, "m:Mm1_x-Z9")).toBe("aaaaaaaaaaaa:m:Mm1_x-Z9");
    const all = new Map([[cutKey(A), 1]]);
    const one = new Map([[cutKey(A, "l:Ab3_x-Z9"), 1]]);
    expect(cutMatches(all, A, "l:Ab3_x-Z9")).toBe(true);
    expect(cutMatches(one, A, "l:Ab3_x-Z9")).toBe(true);
    expect(cutMatches(one, A, "l:Other001")).toBe(false);
    expect(cutMatches(one, "bbbbbbbbbbbb" as ArtifactId, "l:Ab3_x-Z9")).toBe(false);
  });
});
