// domain/caller.ts (U1; ARCHITECTURE 5.4, 9.10 step 10; decisions 69, 114 and 120): every string built from a grant,
// pinned literally. The budget keys of the strict count and the binding, the socket tags, the write marks (stored
// in `docs.w`) and the attachment and opens-log fields are stored or cross the Worker-DO line, so none may change.
import type { ArtifactId, LinkId, MemberId } from "@kartka/proto/ids";
import { newMemberId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";
import {
  budgetKey,
  presented,
  DENIED_TAG,
  grantFrom,
  grantOf,
  grantParts,
  grantTag,
  isGrantTag,
  markClient,
  rateKey,
  socketTags,
  type Grant,
} from "../../src/domain/caller.ts";
import { LINK_RATE_LIMIT, LINK_RATE_PERIOD_S, RETRY_AFTER_S, type RateBudget } from "../../src/contracts/quotas.ts";
import type { OwnerClaims } from "../../src/tokens/mac.ts";

const ID = "lim000000001" as ArtifactId;
const LINK = "Lm1_x-Z9" as LinkId;

describe("budgetKey and rateKey", () => {
  it("keys a link by its id and an owner token by its member, under the artifact id", () => {
    const mid = newMemberId();
    expect(rateKey(ID, { kind: "link", linkId: LINK })).toBe(`${ID}:l:${LINK}`);
    const owner: OwnerClaims = { kind: "owner", mid, exp: 1 };
    expect(rateKey(ID, grantOf(owner))).toBe(`${ID}:m:${mid}`);
    expect([LINK_RATE_LIMIT, LINK_RATE_PERIOD_S, RETRY_AFTER_S]).toEqual([60, 60, 60]);
  });

  it("keys the three budgets apart (decision 114): reads, follows and the preview title, for a link and a member", () => {
    const budgets: RateBudget[] = ["read", "follow", "preview"];
    // A linkId and a mid share one alphabet, so the same string can be both: the l/m tag keeps them apart.
    const mid = LINK as string as MemberId;
    const link = { kind: "link", linkId: LINK } as const;
    const owner = grantOf({ kind: "owner", mid });
    expect(budgets.map((b) => rateKey(ID, link, b))).toEqual([
      `${ID}:l:${LINK}`,
      `${ID}:f:l:${LINK}`,
      `${ID}:p:l:${LINK}`,
    ]);
    expect(budgets.map((b) => rateKey(ID, owner, b))).toEqual([
      `${ID}:m:${mid}`,
      `${ID}:f:m:${mid}`,
      `${ID}:p:m:${mid}`,
    ]);
    expect(rateKey(ID, link)).toBe(rateKey(ID, link, "read"));
    const all = budgets.flatMap((b) => [rateKey(ID, link, b), rateKey(ID, owner, b)]);
    expect(new Set(all).size).toBe(6);
    // The DO's keys are the binding's keys without `<id>:`, for a token and for the DO's own subjects alike.
    expect(budgets.map((b) => budgetKey(link, b))).toEqual([`l:${LINK}`, `f:l:${LINK}`, `p:l:${LINK}`]);
    expect(budgets.map((b) => budgetKey({ kind: "member", mid }, b))).toEqual([`m:${mid}`, `f:m:${mid}`, `p:m:${mid}`]);
    for (const b of budgets) expect(rateKey(ID, owner, b)).toBe(`${ID}:${budgetKey({ kind: "member", mid }, b)}`);
  });

  it("keys the links budget of a member (the share panel, decision 120) apart from the three others", () => {
    const mid = LINK as string as MemberId;
    const owner = grantOf({ kind: "owner", mid });
    expect(budgetKey(owner, "links")).toBe(`k:m:${mid}`);
    expect(budgetKey({ kind: "member", mid }, "links")).toBe(`k:m:${mid}`);
    expect(rateKey(ID, owner, "links")).toBe(`${ID}:k:m:${mid}`);
    const budgets: RateBudget[] = ["read", "follow", "preview", "links"];
    expect(new Set(budgets.map((b) => budgetKey(owner, b))).size).toBe(4);
    // Not under `p:`, the preview title's key, as the old ternary would have put any new budget.
    expect(budgetKey(owner, "links")).not.toBe(budgetKey(owner, "preview"));
  });
});

describe("the strings of a grant (the tag and mark table)", () => {
  const link: Grant = { kind: "link", linkId: "Ab3_x-Z9" as LinkId };
  const member: Grant = { kind: "member", mid: "Mm1_x-Z9" as MemberId };

  it("pins every string, literally", () => {
    const table = (g: Grant) => ({
      tag: grantTag(g),
      budgets: (["read", "follow", "preview", "links"] as const).map((b) => budgetKey(g, b)),
      binding: rateKey("abcdefghijkl" as ArtifactId, g, "follow"),
      socket: socketTags(g),
      mark: markClient(g, "c1"),
      parts: grantParts(g),
    });
    expect(table(link)).toEqual({
      tag: "l:Ab3_x-Z9",
      budgets: ["l:Ab3_x-Z9", "f:l:Ab3_x-Z9", "p:l:Ab3_x-Z9", "k:l:Ab3_x-Z9"],
      binding: "abcdefghijkl:f:l:Ab3_x-Z9",
      socket: ["l:Ab3_x-Z9"],
      mark: "@lAb3_x-Z9:c1",
      parts: { kind: "link", id: "Ab3_x-Z9" },
    });
    expect(table(member)).toEqual({
      tag: "m:Mm1_x-Z9",
      budgets: ["m:Mm1_x-Z9", "f:m:Mm1_x-Z9", "p:m:Mm1_x-Z9", "k:m:Mm1_x-Z9"],
      binding: "abcdefghijkl:f:m:Mm1_x-Z9",
      socket: ["m:Mm1_x-Z9"],
      mark: "@mMm1_x-Z9:c1",
      parts: { kind: "member", id: "Mm1_x-Z9" },
    });
    expect(DENIED_TAG).toBe("denied");
  });

  it("reads the stored pair back as the same grant; an owner token is its member", () => {
    for (const g of [link, member]) {
      const p = grantParts(g);
      expect(grantFrom(p.kind, p.id)).toEqual(g);
    }
    expect(grantOf({ kind: "owner", mid: member.kind === "member" ? member.mid : ("" as MemberId) })).toEqual(member);
    expect(grantOf({ kind: "link", linkId: "Ab3_x-Z9" as LinkId })).toEqual(link);
  });

  it("isGrantTag takes the letter and a well-formed id only", () => {
    for (const v of ["l:Ab3_x-Z9", "m:Mm1_x-Z9"]) expect(isGrantTag(v), v).toBe(true);
    for (const v of ["l:", "m:short", "f:Ab3_x-Z9", "x:Ab3_x-Z9", "l:Ab3_x-Z9:x", "Ab3_x-Z9", 5, null, undefined]) {
      expect(isGrantTag(v), String(v)).toBe(false);
    }
  });

  it("presented: the proof, the row kind and id as sent, and the exp of each wire caller; unchecked", () => {
    const A = "aaaaaaaaaaaa" as ArtifactId;
    const vouch = { level: "view", person: "P", publisher: "p@example.com", member: null, until: null } as const;
    const L = "Ab3_x-Z9";
    const M = "Mm1_x-Z9";
    expect(presented({ kind: "link", linkId: L })).toEqual({ proof: "link", grant: { kind: "link", id: L } });
    expect(presented({ kind: "owner", mid: M, exp: 1 })).toEqual({
      proof: "owner",
      grant: { kind: "member", id: M },
      exp: 1,
    });
    expect(presented({ kind: "view", subject: "link", linkId: L, exp: 1 })).toEqual({
      proof: "view",
      grant: { kind: "link", id: L },
      exp: 1,
    });
    expect(presented({ kind: "view", subject: "member", mid: M, exp: 1 })).toEqual({
      proof: "view",
      grant: { kind: "member", id: M },
      exp: 1,
    });
    expect(presented({ kind: "member", email: "a@example.com" })).toEqual({
      proof: "access",
      grant: null,
      email: "a@example.com",
    });
    expect(presented({ kind: "follow", from: A, root: "link", rootId: L, ...vouch })).toEqual({
      proof: "follow",
      grant: null,
    });
    // RPC input is unparsed: a field of the wrong type is carried as it came (admit finds no row for it).
    expect(presented({ kind: "owner", mid: 5, exp: "x" })).toEqual({
      proof: "owner",
      grant: { kind: "member", id: 5 },
      exp: "x",
    });
    expect(presented({ kind: "view", subject: "other", exp: 1 })).toEqual({ proof: "view", grant: null, exp: 1 });
    for (const v of [null, "link", 5, [], { kind: "invite" }, {}]) expect(presented(v), JSON.stringify(v)).toBeNull();
  });
});
