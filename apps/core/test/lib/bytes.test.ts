// The byte helpers (lib/bytes.ts): the text forms of bytes, SHA-256, the timing-safe compare and the HMAC
// that the token and image MACs share.
import { describe, expect, it } from "vitest";
import { MAC_LENGTH } from "../../src/tokens/mac.ts";
import {
  base64url,
  encodeBase64,
  hex,
  hmacSha256,
  sha256Hex,
  SHA256_RE,
  timingSafeEqual,
} from "../../src/lib/bytes.ts";

const text = (s: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(s);

describe("primitives", () => {
  it("timingSafeEqual", () => {
    expect(timingSafeEqual("abc", "abc")).toBe(true);
    expect(timingSafeEqual("abc", "abd")).toBe(false);
    expect(timingSafeEqual("abc", "ab")).toBe(false);
  });

  it("base64url has no padding and the MAC is 22 chars", () => {
    expect(base64url(new Uint8Array(16).fill(255))).toBe("_____________________w");
    expect(base64url(new Uint8Array(16)).length).toBe(MAC_LENGTH);
  });

  it("base64url is encodeBase64 with the URL alphabet, past one 32 KiB chunk too", () => {
    const big = Uint8Array.from({ length: 0x8000 * 2 + 5 }, (_, i) => (i * 7) & 255);
    expect(base64url(big)).toBe(encodeBase64(big).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""));
    expect(encodeBase64(new Uint8Array([251, 255]))).toBe("+/8=");
    expect(base64url(new Uint8Array([251, 255]))).toBe("-_8");
  });

  it("hex is lowercase, two characters a byte", () => {
    expect(hex(new Uint8Array([0, 9, 10, 255]))).toBe("00090aff");
    expect(hex(new Uint8Array(0))).toBe("");
  });

  it("sha256Hex spells the digest as SHA256_RE accepts it", async () => {
    const abc = await sha256Hex(text("abc"));
    expect(abc).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    expect(SHA256_RE.test(abc)).toBe(true);
    expect(SHA256_RE.test(abc.toUpperCase())).toBe(false);
  });
});

describe("hmacSha256", () => {
  const secret = "s".repeat(32);

  it("is WebCrypto's HMAC-SHA256 under the secret's UTF-8 bytes, all 32 bytes", async () => {
    const key = await crypto.subtle.importKey("raw", text(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    const want = new Uint8Array(await crypto.subtle.sign("HMAC", key, text("what do ya want for nothing?")));
    const got = await hmacSha256(secret, "token", "what do ya want for nothing?");
    expect(got.length).toBe(32);
    expect(hex(got)).toBe(hex(want));
  });

  it("refuses a short secret with the name of that secret, and caches no failure", async () => {
    await expect(hmacSha256("short", "token", "m")).rejects.toThrow("token secret is missing or too short");
    await expect(hmacSha256("short", "image", "m")).rejects.toThrow("image secret is missing or too short");
    await expect(hmacSha256("", "image", "m")).rejects.toThrow("image secret is missing or too short");
  });

  it("one secret is one key for every name: the same MAC", async () => {
    expect(hex(await hmacSha256(secret, "token", "m"))).toBe(hex(await hmacSha256(secret, "image", "m")));
    expect(hex(await hmacSha256(secret, "token", "m"))).not.toBe(hex(await hmacSha256(`${secret}x`, "token", "m")));
  });
});
