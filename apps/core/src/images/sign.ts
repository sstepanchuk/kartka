// Signatures of outside image URLs (ARCHITECTURE 4.9). Only kartka-core signs, while it serves a version's HTML or
// CSS, and only the URLs of that version's image list; no route signs on request.
//
//   key      message    mac
//   K_IMAGE  i|<url>    HMAC-SHA256 truncated to 16 bytes, base64url (22 characters), as the tokens (tokens.ts)
//
// The URL is the exact `new URL().href` text, so the server, rt and the proxy agree on one spelling. Not bound to an
// artifact and no expiry: the same image in two pages is one edge cache entry. Rotating K_IMAGE revokes them all.

import { MAC_BYTES, MIN_SECRET_LENGTH, base64url, timingSafeEqual } from "../tokens.ts";

const encoder = new TextEncoder();
// tokens.ts keeps its key cache private; this one is keyed by the secret too, so a rotated key never hits.
const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    if (secret.length < MIN_SECRET_LENGTH) throw new Error("image secret is missing or too short");
    key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    key.catch(() => keyCache.delete(secret));
    keyCache.set(secret, key);
  }
  return key;
}

async function hmac(secret: string, message: string): Promise<Uint8Array> {
  const sig = await crypto.subtle.sign("HMAC", await importKey(secret), encoder.encode(message));
  return new Uint8Array(sig);
}

/** The MAC of one outside image URL. */
export async function imageMac(key: string, url: string): Promise<string> {
  return base64url((await hmac(key, `i|${url}`)).subarray(0, MAC_BYTES));
}

export async function verifyImageMac(key: string, url: string, mac: string): Promise<boolean> {
  return timingSafeEqual(await imageMac(key, url), mac);
}

const keyIds = new Map<string, Promise<string>>();

/**
 * 8 hex characters that change when K_IMAGE does: u.kartka puts it in the cache keys and ETags of rewritten HTML and
 * CSS (3.4), so a rotated key re-signs on the next serve. An HMAC under the key, with its own tag, reveals nothing.
 */
export function imageKeyId(key: string): Promise<string> {
  let id = keyIds.get(key);
  if (!id) {
    const hex = (b: Uint8Array): string =>
      Array.from(b.subarray(0, 4), (x) => x.toString(16).padStart(2, "0")).join("");
    id = hmac(key, "k|image-key-id").then(hex);
    id.catch(() => keyIds.delete(key));
    keyIds.set(key, id);
  }
  return id;
}
