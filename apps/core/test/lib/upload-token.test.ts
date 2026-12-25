// The agent-upload token (lib/upload-token.ts; ARCHITECTURE 4.8): `<space id>.<secret>`, the id and
// hash of a secret, and fresh secrets.
import { describe, expect, it } from "vitest";
import {
  formatUploadToken,
  isUploadId,
  newUploadSecret,
  parseUploadToken,
  uploadKeyOf,
} from "../../src/lib/upload-token.ts";

describe("upload tokens (4.8)", () => {
  const SPACE = "0123456789abcdef".repeat(4);
  const ZERO = "A".repeat(43); // 32 zero bytes

  it("format and parse <space id>.<secret>; anything else is null", () => {
    expect(formatUploadToken(SPACE, ZERO)).toBe(`${SPACE}.${ZERO}`);
    expect(parseUploadToken(`${SPACE}.${ZERO}`)).toEqual({ spaceId: SPACE, secret: ZERO });
    for (const bad of [
      "",
      SPACE,
      `${SPACE}.`,
      `.${ZERO}`,
      `${SPACE}.${ZERO}.x`,
      `${SPACE.toUpperCase()}.${ZERO}`,
      `${SPACE.slice(1)}.${ZERO}`,
      `${SPACE}0.${ZERO}`,
      `${SPACE}.${ZERO.slice(1)}`,
      `${SPACE}.${ZERO}A`,
      `${SPACE}.${"A".repeat(42)}+`,
      `${SPACE}.${"A".repeat(42)}=`,
    ]) {
      expect(parseUploadToken(bad), bad).toBeNull();
    }
  });

  it("uploadKeyOf: a known secret gives a known id and hash; only canonical 32-byte secrets", async () => {
    // sha256 of 32 zero bytes.
    const hash = "66687aadf862bd776c8fc18b8e9f8e20089714856ee233b3902a591d0d5f2925";
    expect(await uploadKeyOf(ZERO)).toEqual({ id: "Zmh6rfhivXdsj8GLjp-OIA", tokenHash: hash });
    // The id is base64url of the hash's first 16 bytes.
    const first16 = Uint8Array.from(hash.slice(0, 32).match(/../g) ?? [], (h) => parseInt(h, 16));
    expect(
      btoa(String.fromCharCode(...first16))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, ""),
    ).toBe("Zmh6rfhivXdsj8GLjp-OIA");
    // The last character carries 2 unused bits: "B" spells the same bytes as "A" and is refused.
    expect(await uploadKeyOf(`${"A".repeat(42)}B`)).toBeNull();
    for (const bad of ["A".repeat(42), "A".repeat(44), `${"A".repeat(42)}=`, `${"A".repeat(42)}/`, ""])
      expect(await uploadKeyOf(bad), bad).toBeNull();
    const fresh = newUploadSecret();
    expect(fresh).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const key = await uploadKeyOf(fresh);
    expect(key?.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(isUploadId(key?.id)).toBe(true);
    expect(newUploadSecret()).not.toBe(fresh);
  });

  it("upload ids", () => {
    expect(isUploadId("Zmh6rfhivXdsj8GLjp-OIA")).toBe(true);
    for (const bad of ["Zmh6rfhivXdsj8GLjp-OI", "Zmh6rfhivXdsj8GLjp-OIAA", "Zmh6rfhivXdsj8GLjp+OIA", 7, null])
      expect(isUploadId(bad)).toBe(false);
  });
});
