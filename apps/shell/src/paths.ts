// Pure helpers of the browser shell and its tests (no DOM, no Workers APIs; `ownerToken` takes its fetch). The share
// panel's link client is share/links.ts.

import { ownerAddress, parseOwnerAddress } from "@kartka/site/address";
import { KARTKA_REQUEST_HEADER, OWNER_TOKEN_VALUE } from "@kartka/proto/share";
import { EXP_RE, FOLLOW_SEP, pagePath, splitFollowToken, tokenShape } from "@kartka/proto/address";
import { isArtifactId, type ArtifactId } from "@kartka/proto/ids";
import { WS_SUBPROTOCOL } from "@kartka/proto/ws";

export { ownerAddress, parseOwnerAddress };

/**
 * `/<id>/<token>/` from the address bar (the last slash optional): the shell page of the Address model's grammar
 * (U5, proto pagePath with no file), a person's link or a follow token through one; null for any other path. An
 * owner token, bare or as the root of a follow token, never stands in a path (decision 118, item B3): such a path is
 * no card, so the page never runs a token from it (the link holder's end screen, as for any dead link).
 */
export function parseLocation(pathname: string): { id: ArtifactId; token: string } | null {
  const p = pagePath(pathname.split("/").slice(1));
  return p !== null && p.file === "" && !isOwnerRoot(p.token) ? { id: p.id, token: p.token } : null;
}

/** A root card A and its link or owner token R: what every card of one tab is opened through (9.13 item 2). */
export type Root = { a: ArtifactId; r: string };

/** The root card and its link or owner token behind `token` (itself, or the root of a follow token); null for others. */
function rootOf(id: ArtifactId, token: string): Root | null {
  const shape = tokenShape(token);
  if (shape === "link" || shape === "owner") return { a: id, r: token };
  const f = shape === "follow" ? splitFollowToken(token) : null;
  return f === null ? null : { a: f.from, r: f.root };
}

/** The owner root behind `token` (an owner token, or a follow token with an owner root); null for a link root. */
export function ownerRoot(id: ArtifactId, token: string): Root | null {
  const root = rootOf(id, token);
  return root !== null && tokenShape(root.r) === "owner" ? root : null;
}

/** The token of card `id` through `root`: R itself on card A, else the follow token `<A>~<R>`. */
function tokenThrough(root: Root, id: ArtifactId): string {
  return id === root.a ? root.r : `${root.a}${FOLLOW_SEP}${root.r}`;
}

/**
 * The token of card `to` for the person who holds the card on screen `cur` (ARCHITECTURE 9.13 item 2): R on the
 * root card A, else `<A>~<R>` (A stays the voucher: one hop). Null when `to` is `cur.id` or a bad id, or `cur.token`
 * is not a path token.
 */
export function cardToken(cur: { id: ArtifactId; token: string }, to: ArtifactId): string | null {
  const root = rootOf(cur.id, cur.token);
  if (root === null || !isArtifactId(to) || to === cur.id) return null;
  return tokenThrough(root, to);
}

/**
 * The top address of card `id` for the holder of `token` (9.13 item 2, decision 118). A link root keeps its token in
 * the path, the person's own link: `/<id>/<token>/` (and `/<id>/<A>~<link>/` through A). An owner root never stands in
 * an address: `/open/<id>`, or `/open/<id>?via=<A>` for `<A>~<owner token>`. Null for any other token.
 */
export function addressOf(id: ArtifactId, token: string): string | null {
  if (!isArtifactId(id)) return null;
  const shape = tokenShape(token);
  if (shape === "link") return `/${id}/${token}/`;
  if (shape === "owner") return ownerAddress(id);
  const f = shape === "follow" ? splitFollowToken(token) : null;
  if (f === null || f.from === id) return null;
  return f.rootKind === "owner" ? ownerAddress(id, f.from) : `/${id}/${token}/`;
}

/** The address of card `to` for the holder of `cur`: `addressOf(to, cardToken(cur, to))`. */
export function cardPath(cur: { id: ArtifactId; token: string }, to: ArtifactId): string | null {
  const token = cardToken(cur, to);
  return token === null ? null : addressOf(to, token);
}

/**
 * The card at a top address, on a traversal (decision 118).
 * - A link path `/<id>/<token>/` (parseLocation): its id and the token in the path.
 * - An owner address: the token comes from the owner `root` that the document holds, when the address names root's
 *   card A (`/open/<A>`, or `/open/<X>?via=<A>`). Another root gives `token` null: the caller reloads, and the Worker
 *   maps the address.
 * Null: no card at this address (an owner token in a path among them, item B3).
 */
export function cardAt(
  loc: { pathname: string; search: string },
  root: Root | null,
): { id: ArtifactId; token: string | null } | null {
  const own = parseOwnerAddress(loc.pathname, loc.search);
  if (own !== null)
    return { id: own.id, token: root !== null && (own.via ?? own.id) === root.a ? tokenThrough(root, own.id) : null };
  return parseLocation(loc.pathname);
}

/** Whether the root token of `token` (itself, or the root of a follow token) is an owner token. */
export function isOwnerRoot(token: string): boolean {
  const shape = tokenShape(token);
  return shape === "owner" || (shape === "follow" && splitFollowToken(token)?.rootKind === "owner");
}

/** `/open/<id>` and `#<row>`: the member's own way in (4.10). */
export function openPath(id: ArtifactId, row?: string): string {
  return `${ownerAddress(id)}${row === undefined ? "" : `#${row}`}`;
}

/** What the shell's token request gave: the token, or the end it shows (decision 118). */
export type OwnerBoot = { token: string } | { end: "session" | "offline" | "gone" };

/**
 * The shell's own token request on an owner address (decision 118): the same URL with KARTKA_REQUEST_HEADER. The token
 * lives in memory only: never in the address, the page's bytes, `history.state` or storage. `redirect: "manual"`, so
 * Access's sign-in redirect is an answer (an opaque redirect), not a page this request follows.
 * - 200 with a token of the address's shape (an owner token; with `via`, `<via>~<owner token>`): the token.
 * - A network error: `offline` ("No connection"). A token of another shape: `gone`.
 * - Any other answer (Access wants a sign-in, 401, 404): `session` ("Session ended"; Sign in again reloads the page,
 *   and the Worker and Access map the address once more).
 */
export async function ownerToken(
  fetch: (url: string, init: RequestInit) => Promise<Response>,
  addr: { id: ArtifactId; via?: ArtifactId },
): Promise<OwnerBoot> {
  let res: Response;
  try {
    res = await fetch(ownerAddress(addr.id, addr.via), {
      headers: { [KARTKA_REQUEST_HEADER]: OWNER_TOKEN_VALUE },
      redirect: "manual",
      cache: "no-store",
      credentials: "same-origin",
    });
  } catch {
    return { end: "offline" };
  }
  if (res.status !== 200 || res.type === "opaqueredirect") return { end: "session" };
  let token: unknown;
  try {
    token = ((await res.json()) as { token?: unknown } | null)?.token;
  } catch {
    return { end: "session" };
  }
  if (typeof token !== "string") return { end: "session" };
  const f = splitFollowToken(token);
  const fits =
    addr.via === undefined
      ? tokenShape(token) === "owner"
      : f !== null && f.from === addr.via && f.rootKind === "owner";
  return fits ? { token } : { end: "gone" };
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
  if (parts.length !== 3 || !EXP_RE.test(parts[1] ?? "")) return null;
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
