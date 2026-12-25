// proto ids.ts: the revision format.
import { isRevision, newRevision, revisionVersion } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";

describe("revisions (proto ids)", () => {
  it("newRevision makes v<version>-<nonce> and revisionVersion reads it back", () => {
    const r = newRevision(4);
    expect(r).toMatch(/^v4-[a-z0-9]{8}$/);
    expect(isRevision(r)).toBe(true);
    expect(revisionVersion(r)).toBe(4);
    expect(newRevision(4)).not.toBe(r);
    expect(revisionVersion(newRevision(999_999_999))).toBe(999_999_999);
  });

  it("rejects bad versions and shapes", () => {
    for (const v of [0, -1, 1.5, 1_000_000_000, Number.NaN]) expect(() => newRevision(v)).toThrow();
    for (const s of ["v0-abcdefgh", "v01-abcdefgh", "4-abcdefgh", "v4-ABCDEFGH", "v4-abcdefg", "v4", "", 4]) {
      expect(isRevision(s), String(s)).toBe(false);
    }
  });
});
