// Bytes and their text forms, and HMAC under the Worker's secrets: one copy of each for every module
// (tokens/mac.ts, publish/, images/sign.ts, routes/people/up.ts, lib/upload-token.ts and the DOs).

/** Rejects an empty or placeholder secret loudly instead of signing with it. */
export const MIN_SECRET_LENGTH = 32;
/** A SHA-256 digest as `sha256Hex` spells it: 64 lowercase hex characters. */
export const SHA256_RE = /^[0-9a-f]{64}$/;

const encoder = /* @__PURE__ */ new TextEncoder();
// Keyed by the secret itself, so a rotated or wrong key never hits a stale entry. Lives for the isolate.
const keyCache = new Map<string, Promise<CryptoKey>>();

export function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Base64url without padding. */
export function base64url(bytes: Uint8Array): string {
  return encodeBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Lowercase hex, two characters a byte. */
export function hex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

/** The bytes `crypto.subtle.digest` takes, as the types of the program that compiles this file name them. */
type Digestible = Parameters<typeof crypto.subtle.digest>[1];

export async function sha256Hex(bytes: Digestible): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

/** Equal-length strings compared without an early exit. Length is public (always `MAC_LENGTH` here). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * HMAC-SHA256 of `message` under `secret`, all 32 bytes. A secret shorter than MIN_SECRET_LENGTH rejects with
 * "<name> secret is missing or too short" (`name`: which secret, "token" or "image").
 */
export async function hmacSha256(secret: string, name: string, message: string): Promise<Uint8Array> {
  let key = keyCache.get(secret);
  if (!key) {
    if (secret.length < MIN_SECRET_LENGTH) throw new Error(`${name} secret is missing or too short`);
    key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    // Do not cache a failed import.
    key.catch(() => keyCache.delete(secret));
    keyCache.set(secret, key);
  }
  return new Uint8Array(await crypto.subtle.sign("HMAC", await key, encoder.encode(message)));
}
