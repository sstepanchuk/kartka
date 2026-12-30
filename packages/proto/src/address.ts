// The token grammar (ARCHITECTURE 4.2, 4.3, 4.4, 4.7, 4.11 item 4), host-free: the kind a token looks like by its
// fields alone, the parts of a follow token, and the lifetimes. No MAC is checked here: core tokens/mac.ts mints and
// verifies. `exp` is unix seconds, canonical decimal. Tokens are told apart by field count and exact field shape,
// never by a first letter alone: a linkId may itself start with "o". Each id is checked by its own guard (ids.ts),
// so the id formats can change independently.

import { isArtifactId, isLinkId, isMemberId, type ArtifactId } from "./ids.ts";
import { canonicalPlace } from "./place.ts";

/** Owner token lifetime (4.4). */
export const OWNER_TTL_S = 43_200; // 12 * 60 * 60, a literal so that the browser bundles drop it (a test checks it)
/** Content token lifetime (4.3). */
export const CONTENT_TTL_S = 86_400; // 24 * 60 * 60
/** View session lifetime (4.7): enough to open a socket; an open socket lives on without it. */
export const VIEW_TTL_S = 10 * 60;

/** Largest `exp` accepted (unix seconds, year 5138). Any epoch-ms value of this century is larger. */
export const EXP_MAX = 99_999_999_999;

/** A MAC as a token carries it: 22 base64url characters (core tokens/mac.ts MAC_LENGTH). */
export const MAC_RE = /^[A-Za-z0-9_-]{22}$/;
// No leading zeros: the MAC covers the decimal text, so one exp must have exactly one spelling. At most 11
// digits, matching EXP_MAX.
export const EXP_RE = /^[1-9][0-9]{0,10}$/;

// ---------------------------------------------------------------------------------------------------------
// Which token is which

export type TokenShape = "link" | "owner" | "content" | "view" | "follow";

/** Which kind a token looks like, from field count and field shape only (no MAC check). */
export function tokenShape(token: string): TokenShape | null {
  // Only a follow token holds `~` (4.11 item 4); every other kind keeps exactly its old shape.
  if (token.includes(FOLLOW_SEP)) return splitFollowToken(token) === null ? null : "follow";
  return baseShape(token);
}

/** The shape of a token without `~`: the four kinds from before follow tokens, unchanged. */
function baseShape(token: string): Exclude<TokenShape, "follow"> | null {
  const parts = token.split(".");
  const head = parts[0] ?? "";
  if (parts.length === 2) {
    if (isLinkId(head) && MAC_RE.test(parts[1] ?? "")) return "link";
    if (EXP_RE.test(head) && MAC_RE.test(parts[1] ?? "")) return "content";
    return null;
  }
  if (parts.length !== 3 || !EXP_RE.test(parts[1] ?? "") || !MAC_RE.test(parts[2] ?? "")) return null;
  if (head[0] === "o" && isMemberId(head.slice(1))) return "owner";
  if (head.startsWith("vm") && isMemberId(head.slice(2))) return "view";
  if (head.startsWith("vl") && isLinkId(head.slice(2))) return "view";
  return null;
}

/**
 * Whether a token has the shape of an address token: a link or owner token, or a follow token (4.11 item 4), which
 * each route checks on its own branch. The link shell, `parseRef` and the socket's refusal (core routes/people/serve.ts
 * prove) use it, so a content token or a view session never turns into an address (4.7). By shape only: an address
 * takes a link token alone (item B2), and an owner-shaped one there answers as a dead link.
 */
export function isPathTokenShape(shape: TokenShape | null): shape is "link" | "owner" | "follow" {
  return shape === "link" || shape === "owner" || shape === "follow";
}

// ---------------------------------------------------------------------------------------------------------
// Follow token (4.11 item 4): `<A>~<root>`, in the path of another card B, where `root` is a link or owner token of
// card A, unchanged. The root holds no `~`, so a follow token inside a follow token fails the grammar (one hop). The
// grammar bounds the length: 44 characters with a link root, 47 to 57 with an owner root (FOLLOW_TOKEN_MAX). `~` is
// unreserved in URLs (RFC 3986) and a token character in `Sec-WebSocket-Protocol`; `%7E` is not decoded, so such a
// segment is no token.

/** Between A's id and A's token in a follow token. No other token holds it. */
export const FOLLOW_SEP = "~";

const FOLLOW_RE = /^([a-z0-9]{12})~([A-Za-z0-9_.-]+)$/;

/** Longest follow token: 12 (A) + 1 (`~`) + 44 (an owner token with an 11-digit exp). The shortest is 44. */
export const FOLLOW_TOKEN_MAX = 57;

/** The parts of a follow token, by the grammar only (no MAC check, no check against the path's id). */
export type FollowParts = { from: ArtifactId; root: string; rootKind: "link" | "owner" };

/** `<A>~<root>` with a link- or owner-shaped root of card A, else null (nested follow tokens too). */
export function splitFollowToken(token: string): FollowParts | null {
  const m = FOLLOW_RE.exec(token);
  if (m === null) return null;
  const from = m[1] ?? "";
  const root = m[2] ?? "";
  const shape = baseShape(root);
  if (!isArtifactId(from) || (shape !== "link" && shape !== "owner")) return null;
  return { from, root, rootKind: shape };
}

// ---------------------------------------------------------------------------------------------------------
// The paths of the shell host (U5, the host-free part; ARCHITECTURE 8, 9.17; decisions 118, 128). Each kind's shape
// lives once here: the Worker's router, the shell's address bar and `parseRef` (site address.ts) read paths through
// it, and pathOf writes them. Paths are the URL parser's `pathname` split on "/" without the leading empty segment
// (the router's `segs`), never percent-decoded. Shape and id only: no MAC is checked, and a route still checks its
// token.

/**
 * A path token as the router takes it on a card address (pagePath): the link and owner token alphabet
 * and `~` of a follow token (4.11 item 4). Every token whose shape `isPathTokenShape` takes fits it.
 */
export const PATH_TOKEN_RE = /^[A-Za-z0-9_.~-]{1,200}$/;

/** The slug before a card's key (9.17): 1 to 100 of these. The server reads nothing from it. */
export const SLUG_RE = /^[A-Za-z0-9-]{1,100}$/;

/** What a card address under a token names: the shell page, its data (9.11) or its text view (9.10). */
export type PageFile = "" | "data.json" | "index.md";

/** A route of the shell host, with its parts. */
export type ShellPath =
  /**
   * `/<id>/<token>/` (the last slash optional), `/<id>/<token>/data.json`, `/<id>/<token>/index.md`, and the shell
   * page at a place, `/<id>/<token>/<place>` (decision 128): a link made before decision 128, or a follow through one.
   */
  | {
      readonly kind: "page";
      readonly id: ArtifactId;
      readonly token: string;
      readonly file: PageFile;
      /** The canonical place (place.ts), only with file "": absent for none. */
      readonly place?: string;
    }
  /**
   * `/<slug>-<id>/<place>` (decision 128): a signed-in person's address of a card, the slug and the place optional,
   * and `?via=<A>` for card `id` opened through card A. `slug` "" for none, `place` "" for none.
   */
  | {
      readonly kind: "card";
      readonly id: ArtifactId;
      readonly slug: string;
      readonly place: string;
      readonly via?: ArtifactId;
    }
  /** `/open/<id>`, or `/open/<id>?via=<A>`: the sign-in entry of card `id` (decisions 118, 128). */
  | { readonly kind: "open"; readonly id: ArtifactId; readonly via?: ArtifactId }
  /** `/ws/<id>`: the card's socket (5.4). */
  | { readonly kind: "ws"; readonly id: ArtifactId }
  /** `/api/<id>/files`: a person's upload (9.5). */
  | { readonly kind: "api"; readonly id: ArtifactId }
  /** `/up/<token>`: an agent's staged upload (9.8); the route checks the token's own grammar. */
  | { readonly kind: "up"; readonly token: string };

/**
 * The route a path names, by its shape alone, as the router dispatches: data.json and index.md by their file name and
 * the shell page by the page grammar (pagePath: the id and the token's alphabet), a card address by its key
 * (cardPath), every other kind only by its fixed words; each route then checks its own parts and answers with its
 * own profile. No fixed word has the shape of a key. Null: no route here (an asset, /mcp and /.well-known are the
 * router's own).
 */
export function shellRoute(segs: readonly string[]): ShellPath["kind"] | null {
  const n = segs.length;
  const [a, , c] = segs;
  if (n === 2 && (a === "open" || a === "ws" || a === "up")) return a;
  if (n === 3 && a === "api" && c === "files") return "api";
  // The escape segment `_` is never a token: `/<key>/_/index.md` is the place `index.md` (decision 128).
  if (n === 3 && segs[1] !== ESCAPE && (c === "data.json" || c === "index.md")) return "page";
  if (pagePath(segs) !== null) return "page";
  return cardPath(segs) === null ? null : "card";
}

// --- The key and the place (9.17) ----------------------------------------------------------------------

/**
 * The card a path segment `<slug>-<key>` or `<key>` names: it splits at its last `-`; the key is a card id, the
 * slug fits SLUG_RE. A segment that starts or ends with `-` is no card, nor is a key of another shape (the 16
 * characters of a later link key among them).
 */
export function cardKey(seg: string | undefined): { readonly id: ArtifactId; readonly slug: string } | null {
  if (seg === undefined || seg.startsWith("-") || seg.endsWith("-")) return null;
  const at = seg.lastIndexOf("-");
  const id = seg.slice(at + 1);
  const slug = at < 0 ? "" : seg.slice(0, at);
  return isArtifactId(id) && (slug === "" || SLUG_RE.test(slug)) ? { id, slug } : null;
}

/**
 * A segment near a token (9.17), so that a broken or cut token never becomes a place: a `.` and a run of 16 or more
 * base64url characters; or the start of a link token (8 base64url characters, then `.`), at the start or after a
 * `~`; or the start of a follow token (a card id, then `~`).
 */
function nearToken(seg: string): boolean {
  return /(?:^|~)[\w-]{8}\.|^[a-z0-9]{12}~/.test(seg) || (seg.includes(".") && /[\w-]{16}/.test(seg));
}

/** A segment that is a token or near one: after a bare card id it is the old page's token, never a place. */
function tokenLike(seg: string): boolean {
  return tokenShape(seg) !== null || nearToken(seg);
}

/** The escape segment before a reserved place (9.17). */
const ESCAPE = "_";

/** The agent views' file names (9.10, 9.11). */
const isViewFile = (seg: string | undefined): boolean => seg === "index.md" || seg === "data.json";

/**
 * A reserved place (9.17): its first segment is `index.md`, `data.json`, a name that starts with `_`, a token or a
 * segment near one; or it has two segments and the second is `index.md` or `data.json` (the router takes
 * `/<x>/<y>/index.md` by name). The address writes such a place behind the escape segment `_`.
 */
function reserved(place: string): boolean {
  const segs = place.split("/");
  const first = segs[0] ?? "";
  return isViewFile(first) || first.startsWith("_") || tokenLike(first) || (segs.length === 2 && isViewFile(segs[1]));
}

/**
 * The place of the path segments after a key (or a token): canonical (place.ts canonicalPlace), with one leading
 * escape segment `_` removed. "" for no place, and for a refused or reserved one: the card then opens at its start.
 */
export function placeOf(rest: readonly string[]): string {
  const place = canonicalPlace(rest.join("/"));
  if (place === null) return "";
  if (place === "_" || place.startsWith("_/")) return place.slice(2);
  return reserved(place) ? "" : place;
}

/** The path form of a canonical place: behind the escape segment when its first segment is reserved. */
export function placePathOf(place: string): string {
  return reserved(place) ? `_/${place}` : place;
}

// --- The forms ---------------------------------------------------------------------------------------

/** A card address with its parts: an artifact id, a token in PATH_TOKEN_RE, and the file or the place. */
export type PagePath = Extract<ShellPath, { kind: "page" }>;

/** A signed-in address with its parts (no `via`: viaOf reads the query). */
export type CardPath = Extract<ShellPath, { kind: "card" }>;

/**
 * `/<id>/<token>/` (the last slash optional), `…/data.json`, `…/index.md`, or `/<id>/<token>/<place>`, with its
 * parts checked; else null. The token is a token or near one (tokenLike) in PATH_TOKEN_RE, so a word after a bare id is
 * a place (cardPath), and a broken token a dead link, with or without a place after it (the place goes: it is never
 * text for the page). Only an address token (isPathTokenShape) takes a place: a content token or a view session in a
 * longer path is no page (a content path on the wrong host stays 404).
 */
export function pagePath(segs: readonly string[]): PagePath | null {
  const [id, token = "", ...rest] = segs;
  if (segs.length < 2 || !isArtifactId(id) || !PATH_TOKEN_RE.test(token) || !tokenLike(token)) return null;
  const [file = ""] = rest;
  if (rest.length <= 1 && (file === "" || file === "data.json" || file === "index.md"))
    return { kind: "page", id, token, file };
  const shape = tokenShape(token);
  if (shape !== null && !isPathTokenShape(shape)) return null;
  // A broken or cut token (near one, of no kind) with a place: its dead link, as with no place; the place goes.
  const place = shape === null ? "" : placeOf(rest);
  return place === "" ? { kind: "page", id, token, file: "" } : { kind: "page", id, token, file: "", place };
}

/**
 * `/<slug>-<id>`, `/<id>`, and either with `/<place>` (a last slash optional), with its parts checked; else null.
 * A bare id followed by a token or a segment near one is the old page (pagePath), not this. A place `index.md` or
 * `data.json`, or `<x>/index.md` or `<x>/data.json`, is written behind the escape segment.
 */
export function cardPath(segs: readonly string[]): CardPath | null {
  const key = cardKey(segs[0]);
  if (key === null) return null;
  const rest = segs.slice(1);
  const [first = ""] = rest;
  if (key.slug === "" && tokenLike(first)) return null;
  // `/<key>/index.md` is not served for a card id yet; `/<x>/<y>/index.md` is the old page's, whatever its token (the
  // router takes it by name, and the row refuses a bad token), but for the escape segment: `/<key>/_/index.md`.
  if (rest.length <= 2 && isViewFile(rest.at(-1)) && first !== ESCAPE) return null;
  return { kind: "card", id: key.id, slug: key.slug, place: placeOf(rest) };
}

/** `/open/<id>` with an artifact id: the sign-in entry of card `id` (its `via`: viaOf); else null. */
export function openPath(segs: readonly string[]): { readonly kind: "open"; readonly id: ArtifactId } | null {
  const [open, id] = segs;
  return segs.length === 2 && open === "open" && isArtifactId(id) ? { kind: "open", id } : null;
}

/**
 * The `via` of a signed-in address or a sign-in entry of card `id` (decision 118): at most one, an artifact id other
 * than `id`. Other query parameters are ignored, since a messenger may add its own. Undefined: no via; null: refused
 * (two `via` parameters, a bad one, `id` itself), and so is the address.
 */
export function viaOf(id: ArtifactId, search: string): ArtifactId | undefined | null {
  const vias = new URLSearchParams(search).getAll("via");
  const via = vias[0];
  if (via === undefined) return undefined;
  return vias.length === 1 && isArtifactId(via) && via !== id ? via : null;
}

/**
 * The route a path names, with its parts checked: pagePath, cardPath and openPath with their viaOf, `/ws/<id>` and
 * `/api/<id>/files` with an artifact id, `/up/<token>` with a token. Null for anything else.
 */
export function shellPath(segs: readonly string[], search: string): ShellPath | null {
  const page = pagePath(segs);
  if (page !== null) return page;
  const routed = cardPath(segs) ?? openPath(segs);
  if (routed !== null) {
    const via = search === "" ? undefined : viaOf(routed.id, search);
    return via === null ? null : via === undefined ? routed : { ...routed, via };
  }
  const [a, b = "", c] = segs;
  const n = segs.length;
  if (n === 2 && a === "up") return b === "" ? null : { kind: "up", token: b };
  if (!isArtifactId(b)) return null;
  if (n === 2 && a === "ws") return { kind: "ws", id: b };
  return n === 3 && a === "api" && c === "files" ? { kind: "api", id: b } : null;
}

/** The canonical path of a card address: `/<id>/<token>/` with its last slash, then its file or its place. */
export function pagePathOf(id: ArtifactId, token: string, file: PageFile = "", place = ""): string {
  return `/${id}/${token}/${file === "" && place !== "" ? placePathOf(place) : file}`;
}

/**
 * The canonical signed-in address of card `id` (decision 128): `/<slug>-<id>` (`/<id>` with no slug), then `/` and
 * the place in its path form, then `?via=<A>` through card A.
 */
export function cardPathOf(id: ArtifactId, slug = "", place = "", via?: ArtifactId): string {
  const seg = slug === "" ? id : `${slug}-${id}`;
  return `/${seg}${place === "" ? "" : `/${placePathOf(place)}`}${via === undefined ? "" : `?via=${via}`}`;
}

/** The canonical sign-in entry of card `id`: `/open/<id>`, or `/open/<id>?via=<A>` through card A. */
export function openPathOf(id: ArtifactId, via?: ArtifactId): string {
  return `/open/${id}${via === undefined ? "" : `?via=${via}`}`;
}

/** The canonical path of a route: the shell page with its last slash, an address with its one `via`. */
export function pathOf(p: ShellPath): string {
  switch (p.kind) {
    case "page":
      return pagePathOf(p.id, p.token, p.file, p.place);
    case "card":
      return cardPathOf(p.id, p.slug, p.place, p.via);
    case "open":
      return openPathOf(p.id, p.via);
    case "api":
      return `/api/${p.id}/files`;
    case "up":
      return `/up/${p.token}`;
    case "ws":
      return `/ws/${p.id}`;
  }
}
