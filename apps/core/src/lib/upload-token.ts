// The agent-upload token (ARCHITECTURE 4.8): the path segment `<space id>.<secret>` of
// an upload URL, and the row key and stored hash of a secret. The Space DO keeps only sha256(secret); the upload id
// is the first 16 bytes of that hash, so the shell finds the row from the token alone and the id opens nothing.

import type { Brand } from "@kartka/proto/ids";
import { base64url, hex } from "./bytes.ts";

/** An upload id: base64url of the first 16 bytes of sha256(secret), 22 characters. */
export type UploadId = Brand<"UploadId">;
export const UPLOAD_ID_RE = /^[A-Za-z0-9_-]{22}$/;

export function isUploadId(v: unknown): v is UploadId {
  return typeof v === "string" && UPLOAD_ID_RE.test(v);
}

const SPACE_ID_RE = /^[0-9a-f]{64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{43}$/;
const SECRET_BYTES = 32;

/** The path segment of an upload URL: `<space id>.<secret>`. Neither part contains ".". */
export function formatUploadToken(spaceId: string, secret: string): string {
  return `${spaceId}.${secret}`;
}

export function parseUploadToken(token: string): { spaceId: string; secret: string } | null {
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [spaceId = "", secret = ""] = parts;
  return SPACE_ID_RE.test(spaceId) && SECRET_RE.test(secret) ? { spaceId, secret } : null;
}

/** A fresh secret: 32 random bytes, base64url (43 characters). */
export function newUploadSecret(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

/**
 * The row key and stored hash of a secret, or null when it is not exactly 32 bytes in canonical base64url (the last
 * character carries 2 unused bits; only the spelling with them zero is accepted, so one secret has one URL).
 */
export async function uploadKeyOf(secret: string): Promise<{ id: UploadId; tokenHash: string } | null> {
  if (!SECRET_RE.test(secret)) return null;
  let bin: string;
  try {
    bin = atob(secret.replaceAll("-", "+").replaceAll("_", "/") + "=");
  } catch {
    return null;
  }
  if (bin.length !== SECRET_BYTES) return null;
  const bytes = new Uint8Array(SECRET_BYTES);
  for (let i = 0; i < SECRET_BYTES; i++) bytes[i] = bin.charCodeAt(i);
  if (base64url(bytes) !== secret) return null;
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return { id: base64url(hash.subarray(0, 16)) as UploadId, tokenHash: hex(hash) };
}
