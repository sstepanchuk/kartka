// Pure helpers of the browser shell and its tests (no DOM, no Workers APIs).

import { FOLLOW_SEP, splitFollowToken, tokenShape } from "@kartka/core/tokens";
import { isArtifactId, WS_SUBPROTOCOL, type ArtifactId } from "@kartka/proto";

/** `/<id>/<token>/` from the address bar; null for any other path. */
export function parseLocation(pathname: string): { id: ArtifactId; token: string } | null {
  const segs = pathname.split("/").slice(1);
  if (segs.at(-1) === "") segs.pop();
  if (segs.length !== 2) return null;
  const [id, token] = segs as [string, string];
  return isArtifactId(id) && token !== "" ? { id, token } : null;
}

/** The root card and its link or owner token behind `token` (itself, or the root of a follow token); null for others. */
function rootOf(id: ArtifactId, token: string): { a: ArtifactId; r: string } | null {
  const shape = tokenShape(token);
  if (shape === "link" || shape === "owner") return { a: id, r: token };
  const f = shape === "follow" ? splitFollowToken(token) : null;
  return f === null ? null : { a: f.from, r: f.root };
}

/**
 * The path of card `to` for the person who holds the card on screen `cur` (ARCHITECTURE 9.13 item 2):
 * root card A with token R (link or owner): `/<to>/<A>~<R>/`; a follow card `/<X>/<A>~<R>/`: `/<to>/<A>~<R>/`,
 * or `/<A>/<R>/` when `to` is A. Null when `to` is `cur.id` or `cur.token` is not a path token.
 */
export function cardPath(cur: { id: ArtifactId; token: string }, to: ArtifactId): string | null {
  const root = rootOf(cur.id, cur.token);
  if (root === null || !isArtifactId(to) || to === cur.id) return null;
  return to === root.a ? `/${to}/${root.r}/` : `/${to}/${root.a}${FOLLOW_SEP}${root.r}/`;
}

/** Whether the root token of `token` (itself, or the root of a follow token) is an owner token. */
export function isOwnerRoot(token: string): boolean {
  const shape = tokenShape(token);
  return shape === "owner" || (shape === "follow" && splitFollowToken(token)?.rootKind === "owner");
}

/** `/open/<id>` and `#<row>`: the member's own way in (4.10). */
export function openPath(id: ArtifactId, row?: string): string {
  return `/open/${id}${row === undefined ? "" : `#${row}`}`;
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

// The upload's file name header lives in proto (files.ts), shared with the Worker that cleans it again.
export { decodeFileName, encodeFileName, FILE_NAME_HEADER, FILE_NAME_MAX } from "@kartka/proto/files";
