// Pure helpers shared by the browser shell, the kartka-shell Worker and their tests (no DOM, no Workers APIs).

import { isArtifactId, WS_SUBPROTOCOL, type ArtifactId } from "@kartka/proto";

/** `/<id>/<token>/` from the address bar; null for any other path (the SPA fallback serves the shell for all). */
export function parseLocation(pathname: string): { id: ArtifactId; token: string } | null {
  const segs = pathname.split("/").slice(1);
  if (segs.at(-1) === "") segs.pop();
  if (segs.length !== 2) return null;
  const [id, token] = segs as [string, string];
  return isArtifactId(id) && token !== "" ? { id, token } : null;
}

/** Subprotocol list for the socket: the token travels here, never in the URL (5.4). */
export function socketProtocols(token: string): string[] {
  return [WS_SUBPROTOCOL, token];
}

/**
 * When a three-field (owner) token `o<mid>.<exp>.<mac>` stops working, in epoch ms; null for link tokens, which
 * carry no expiry. Shape only: the Worker still checks the MAC.
 */
export function tokenExpiry(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !/^[1-9][0-9]{0,10}$/.test(parts[1] ?? "")) return null;
  return Number(parts[1]) * 1000;
}

/** Same-origin socket path; the shell builds the full URL from `location` so local dev works unchanged. */
export function socketPath(id: ArtifactId): string {
  return `/ws/${id}`;
}

/** Same-origin upload path (9.5). The token goes in `Authorization: Bearer`, never in the URL. */
export function uploadPath(id: ArtifactId): string {
  return `/api/${id}/files`;
}

/**
 * The upload body is the raw file; its name rides in this header, percent-encoded (headers are bytes, names are
 * Unicode). The client's Content-Type is ignored: the Worker decides the type from the bytes.
 */
export const FILE_NAME_HEADER = "X-File-Name";

/** Longest stored file name, in UTF-16 code units after cleaning. */
export const FILE_NAME_MAX = 200;

/** Header value for a file name. */
export function encodeFileName(name: string): string {
  return encodeURIComponent(cleanFileName(name));
}

/** A safe display name from an untrusted header value: no controls or slashes, bounded, never empty. */
export function decodeFileName(header: string | null): string {
  if (header === null || header.length > FILE_NAME_MAX * 12) return "file";
  let text: string;
  try {
    text = decodeURIComponent(header);
  } catch {
    return "file";
  }
  return cleanFileName(text);
}

function cleanFileName(name: string): string {
  // Control and bidi-override characters can disguise an extension in a listing; slashes look like paths.
  let out = name.normalize("NFC").replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069/\\]/g, "").trim();
  if (out.length > FILE_NAME_MAX) out = out.slice(0, FILE_NAME_MAX).replace(/[\ud800-\udbff]$/, "");
  return out === "" ? "file" : out;
}
