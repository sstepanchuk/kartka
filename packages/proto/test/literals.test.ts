// Constants that the browser bundles share with the Worker are written as plain literals (the trim stage): esbuild
// drops a literal that a bundle does not use, but keeps an unused product. These checks keep each literal equal to
// the formula it stands for.

import { CONTENT_TTL_S, OWNER_TTL_S } from "@kartka/proto/address";
import {
  FILE_MAX_BYTES,
  PATH_MAX_LENGTH,
  PATH_MAX_SEGMENTS,
  SEGMENT_MAX_LENGTH,
  TOMBSTONE_TTL_MS,
  UPLOAD_BYTES_PER_DAY_MAX,
} from "@kartka/proto/data";
import { newLinkId, newMemberId } from "@kartka/proto/ids";
import { describe, expect, it } from "vitest";

describe("literal constants", () => {
  it("equal their formulas", () => {
    expect(PATH_MAX_LENGTH).toBe(PATH_MAX_SEGMENTS * (SEGMENT_MAX_LENGTH + 1) - 1);
    expect(UPLOAD_BYTES_PER_DAY_MAX).toBe(1024 * 1024 * 1024);
    expect(TOMBSTONE_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
    expect(FILE_MAX_BYTES).toBe(25 * 1024 * 1024);
    expect(OWNER_TTL_S).toBe(12 * 60 * 60);
    expect(CONTENT_TTL_S).toBe(24 * 60 * 60);
  });

  it("the base64url alphabet of link and member ids has all 64 symbols", () => {
    const seen = new Set<string>();
    for (let k = 0; k < 400 && seen.size < 64; k++) for (const c of newLinkId() + newMemberId()) seen.add(c);
    expect([...seen].sort().join("")).toBe(
      [..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"].sort().join(""),
    );
  });
});
