// Pure helpers of the browser shell and its tests (no DOM, no Workers APIs; `ownerToken` takes its fetch). The share
// panel's link client is share/links.ts. The top addresses (decision 128): a person's link `/<id>/<token>/<place>`
// (and a follow through one), and a signed-in address `/<slug>-<id>/<place>[?via=<A>]`, whose token comes from the
// sign-in entry `/open/<id>` (the Access cookie reaches only `/open/*`).

import { ownerAddress } from "@kartka/site/address";
import { KARTKA_REQUEST_HEADER, OWNER_TOKEN_VALUE } from "@kartka/proto/share";
import {
  cardPath as cardRoute,
  cardPathOf,
  EXP_RE,
  openPath as openRoute,
  FOLLOW_SEP,
  pagePath,
  pagePathOf,
  placePathOf,
  splitFollowToken,
  tokenShape,
  viaOf,
} from "@kartka/proto/address";
import { isNavHash } from "@kartka/proto/guards";
import { isArtifactId, type ArtifactId } from "@kartka/proto/ids";
import { hashOfPlace, placeOfHash } from "@kartka/proto/place";
import { WS_SUBPROTOCOL } from "@kartka/proto/ws";

export { ownerAddress };

const segsOf = (pathname: string): string[] => pathname.split("/").slice(1);

/**
 * `/<id>/<token>/` from the address bar (the last slash optional), or with a place after it: the shell page of the
 * Address model's grammar (U5, proto pagePath with no file), a person's link or a follow token through one; null for
 * any other path. An owner token, bare or as the root of a follow token, never stands in a path (decision 118, item
 * B3): such a path is no card, so the page never runs a token from it (the link holder's end screen, as for any dead
 * link).
 */
export function parseLocation(pathname: string): { id: ArtifactId; token: string } | null {
  const p = pagePath(segsOf(pathname));
  return p !== null && p.file === "" && !isOwnerRoot(p.token) ? { id: p.id, token: p.token } : null;
}

/**
 * A signed-in address from the address bar (decision 128): `/<slug>-<id>/<place>`, with at most one `via` (proto
 * viaOf; a bad one is no card). Null for any other path.
 */
export function parseCardLocation(pathname: string, search: string): { id: ArtifactId; via?: ArtifactId } | null {
  const c = pathname.startsWith("/") ? cardRoute(segsOf(pathname)) : null;
  const via = c === null ? null : viaOf(c.id, search);
  return c === null || via === null ? null : via === undefined ? { id: c.id } : { id: c.id, via };
}

/**
 * A top address without its place (decision 128): a person's link `/<id>/<token>/` with the window's query, or a
 * signed-in address `/<seg>` (its slug as it stands) with only its canonical `via`. Null for any other path.
 */
export type Base = { readonly path: string; readonly query: string };

export function baseOf(pathname: string, search: string): Base | null {
  const segs = segsOf(pathname);
  const page = pagePath(segs);
  // An owner token never stands in a path (decision 118, item B3): no base, as parseLocation gives no card.
  if (page !== null)
    return page.file === "" && !isOwnerRoot(page.token)
      ? { path: pagePathOf(page.id, page.token), query: search }
      : null;
  const card = cardRoute(segs);
  const via = card === null ? null : viaOf(card.id, search);
  if (card === null || via === null) return null;
  return { path: `/${segs[0]}`, query: via === undefined ? "" : `?via=${via}` };
}

/**
 * The place of fragment `h` for the top address: its path form (proto place.ts placeOfHash, with no loss), when the
 * fragment fits NAV_HASH_RE; else "" (no place: the address shows the card's start, and the fragment stays in the
 * history entry only).
 */
export function hashPlace(h: string): string {
  const p = placeOfHash(h);
  return p !== null && p !== "" && isNavHash(hashOfPlace(p)) ? p : "";
}

/**
 * Fragment `h` when it is a place (hashPlace), else "". The bytes stay as the page wrote them: proto hashOfPlace
 * gives back the fragment of the path form.
 */
export function placeHash(h: string): string {
  return hashOfPlace(hashPlace(h));
}

/** The top URL (path and query, no fragment) of `base` at the place of fragment `h` (decision 128). */
export function placeUrl(base: Base, h: string): string {
  const place = hashPlace(h);
  const sep = base.path.endsWith("/") ? "" : "/";
  return `${base.path}${place === "" ? "" : `${sep}${placePathOf(place)}`}${base.query}`;
}

/**
 * The place an address names, as a fragment (decision 128): a fragment that is a valid place (a link from before,
 * `#<h>`, or one that the person pasted), else the fragment of the place in the path (proto hashOfPlace), else "".
 */
export function placeHashAt(loc: { pathname: string; hash: string }): string {
  const own = placeHash(loc.hash);
  if (own !== "") return own;
  const segs = segsOf(loc.pathname);
  const place = hashOfPlace(pagePath(segs)?.place ?? cardRoute(segs)?.place ?? "");
  return isNavHash(place) ? place : "";
}

/**
 * The sign-in entry for a signed-in address (decision 128): `/open/<id>`, its `via`, and `at` with the place in its
 * path form (placeHashAt, hashPlace), since a fragment may not live through the sign-in pages. Null at any other
 * address.
 */
export function signInPath(loc: { pathname: string; search: string; hash: string }): string | null {
  const card = parseCardLocation(loc.pathname, loc.search);
  if (card === null) return null;
  const at = hashPlace(placeHashAt(loc));
  const q = new URLSearchParams();
  if (card.via !== undefined) q.set("via", card.via);
  if (at !== "") q.set("at", at);
  const query = q.toString();
  return `/open/${card.id}${query === "" ? "" : `?${query}`}`;
}

/**
 * The signed-in address of card `id` with the card's current slug (decision 128, shown only after access): the same
 * place (in its canonical path form), query and fragment; null when the address already has it, is no signed-in address, names another card, or
 * has a `via` (a traversal may have moved the address since the token request).
 */
export function withSlug(
  loc: { pathname: string; search: string; hash: string },
  id: ArtifactId,
  slug: string,
): string | null {
  const card = cardRoute(segsOf(loc.pathname));
  if (card?.id !== id || card.slug === slug || viaOf(id, loc.search) !== undefined) return null;
  // Built from the parsed place (its escape included), never from the segments as they stand: with no slug, a first
  // segment that looks like a token would turn the address into a link's.
  return `${cardPathOf(id, slug, card.place)}${loc.search}${loc.hash}`;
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
 * The top address of card `id` for the holder of `token` (9.13 item 2, decisions 118, 128), with no place. A link
 * root keeps its token in the path, the person's own link: `/<id>/<token>/` (and `/<id>/<A>~<link>/` through A). An
 * owner root never stands in an address: the signed-in address `/<id>`, or `/<id>?via=<A>` for `<A>~<owner token>`
 * (no slug: the shell does not know that card's title). Null for any other token.
 */
export function addressOf(id: ArtifactId, token: string): string | null {
  if (!isArtifactId(id)) return null;
  const shape = tokenShape(token);
  if (shape === "link") return `/${id}/${token}/`;
  if (shape === "owner") return cardPathOf(id);
  const f = shape === "follow" ? splitFollowToken(token) : null;
  if (f === null || f.from === id) return null;
  return f.rootKind === "owner" ? cardPathOf(id, "", "", f.from) : `/${id}/${token}/`;
}

/** The address of card `to` for the holder of `cur`: `addressOf(to, cardToken(cur, to))`. */
export function cardPath(cur: { id: ArtifactId; token: string }, to: ArtifactId): string | null {
  const token = cardToken(cur, to);
  return token === null ? null : addressOf(to, token);
}

/**
 * The card at a top address, on a traversal (decisions 118, 128).
 * - A link path `/<id>/<token>/` (parseLocation): its id and the token in the path.
 * - A signed-in address: the token comes from the owner `root` that the document holds, when the address names
 *   root's card A (`/<slug>-<A>`, or `/<X>?via=<A>`). Another root gives `token` null: the caller reloads, and the
 *   shell asks `/open/<id>` again.
 * Null: no card at this address (an owner token in a path among them, item B3).
 */
export function cardAt(
  loc: { pathname: string; search: string },
  root: Root | null,
): { id: ArtifactId; token: string | null } | null {
  // An entry from before decision 128 may hold the sign-in entry `/open/<id>` itself: the same card.
  const open = loc.pathname.startsWith("/") ? openRoute(segsOf(loc.pathname)) : null;
  const via = open === null ? null : viaOf(open.id, loc.search);
  const own =
    parseCardLocation(loc.pathname, loc.search) ??
    (open === null || via === null ? null : via === undefined ? { id: open.id } : { id: open.id, via });
  if (own !== null)
    return { id: own.id, token: root !== null && (own.via ?? own.id) === root.a ? tokenThrough(root, own.id) : null };
  return parseLocation(loc.pathname);
}

/** Whether the root token of `token` (itself, or the root of a follow token) is an owner token. */
export function isOwnerRoot(token: string): boolean {
  const shape = tokenShape(token);
  return shape === "owner" || (shape === "follow" && splitFollowToken(token)?.rootKind === "owner");
}

/** `/open/<id>` and `#<row>`: the member's own way in (4.10); the redirect keeps the fragment (decision 128). */
export function openPath(id: ArtifactId, row?: string): string {
  return `${ownerAddress(id)}${row === undefined ? "" : `#${row}`}`;
}

/**
 * What the shell's token request gave (decisions 118, 128): the token, with the card's title and slug when the
 * address has no `via`; or the end it shows.
 */
export type OwnerBoot =
  { token: string; title?: string; slug?: string } | { end: "signin" | "session" | "offline" | "gone" | "denied" };

/**
 * The shell's own token request for a signed-in address (decisions 118, 128): the sign-in entry `/open/<id>` with
 * KARTKA_REQUEST_HEADER, where the Access cookie goes. The token lives in memory only: never in the address, the
 * page's bytes, `history.state` or storage. `redirect: "manual"`, so Access's sign-in redirect is an answer (an opaque
 * redirect), not a page this request follows.
 * - 200 with a token of the address's shape (an owner token; with `via`, `<via>~<owner token>`): the token, and the
 *   title and slug when the answer has them as text.
 * - A network error: `offline` ("No connection"). A token of another shape: `gone`.
 * - Access wants a sign-in (an opaque redirect, 401 or 403): `signin` (the shell goes to the sign-in entry).
 * - 404 (no such card, or no access): `denied`, the screen of a card that does not exist (no slug, no title).
 * - Any other answer: `session` ("Session ended"; Sign in again goes to the sign-in entry).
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
  if (res.type === "opaqueredirect" || res.status === 401 || res.status === 403) return { end: "signin" };
  if (res.status === 404) return { end: "denied" };
  if (res.status !== 200) return { end: "session" };
  let body: { token?: unknown; title?: unknown; slug?: unknown } | null;
  try {
    body = (await res.json()) as typeof body;
  } catch {
    return { end: "session" };
  }
  const token = body?.token;
  if (typeof token !== "string") return { end: "session" };
  const f = splitFollowToken(token);
  const fits =
    addr.via === undefined
      ? tokenShape(token) === "owner"
      : f !== null && f.from === addr.via && f.rootKind === "owner";
  if (!fits) return { end: "gone" };
  const got: { token: string; title?: string; slug?: string } = { token };
  if (addr.via === undefined && typeof body?.title === "string") got.title = body.title;
  if (addr.via === undefined && typeof body?.slug === "string" && /^[a-z0-9-]{0,100}$/.test(body.slug))
    got.slug = body.slug;
  return got;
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
