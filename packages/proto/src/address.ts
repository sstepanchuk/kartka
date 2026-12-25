// The token grammar (ARCHITECTURE 4.2, 4.3, 4.4, 4.7, 4.11 item 4), host-free: the kind a token looks like by its
// fields alone, the parts of a follow token, and the lifetimes. No MAC is checked here: core tokens/mac.ts mints and
// verifies. `exp` is unix seconds, canonical decimal. Tokens are told apart by field count and exact field shape,
// never by a first letter alone: a linkId may itself start with "o". Each id is checked by its own guard (ids.ts),
// so the id formats can change independently.

import { isArtifactId, isLinkId, isMemberId, type ArtifactId } from "./ids.ts";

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
// The paths of the shell host (U5, the host-free part; ARCHITECTURE 8, decision 118). Each kind's shape lives once
// here: the Worker's router, the shell's address bar and `parseRef` (site address.ts) read paths through it, and
// pathOf writes them. Paths are the URL parser's `pathname` split on "/" without the leading empty segment (the
// router's `segs`), never percent-decoded. Shape and id only: no MAC is checked, and a route still checks its token.

/**
 * A path token as the router takes it on a card address (pagePath): the link and owner token alphabet
 * and `~` of a follow token (4.11 item 4). Every token whose shape `isPathTokenShape` takes fits it.
 */
export const PATH_TOKEN_RE = /^[A-Za-z0-9_.~-]{1,200}$/;

/** What a card address under a token names: the shell page, its data (9.11) or its text view (9.10). */
export type PageFile = "" | "data.json" | "index.md";

/** A route of the shell host, with its parts. */
export type ShellPath =
  /** `/<id>/<token>/` (the last slash optional), `/<id>/<token>/data.json`, `/<id>/<token>/index.md`. */
  | { readonly kind: "page"; readonly id: ArtifactId; readonly token: string; readonly file: PageFile }
  /** `/open/<id>`, or `/open/<id>?via=<A>` for card `id` opened through card A (decision 118). */
  | { readonly kind: "open"; readonly id: ArtifactId; readonly via?: ArtifactId }
  /** `/ws/<id>`: the card's socket (5.4). */
  | { readonly kind: "ws"; readonly id: ArtifactId }
  /** `/api/<id>/files`: a person's upload (9.5). */
  | { readonly kind: "api"; readonly id: ArtifactId }
  /** `/up/<token>`: an agent's staged upload (9.8); the route checks the token's own grammar. */
  | { readonly kind: "up"; readonly token: string };

/**
 * The route a path names, by its shape alone, as the router dispatches: data.json and index.md by their file name and
 * the shell page by the page grammar (pagePath: the id and the token's alphabet), every other kind only
 * by its fixed words; each route then checks its own parts and answers with its own profile. Null: no route here (an
 * asset, /mcp and /.well-known are the router's own).
 */
export function shellRoute(segs: readonly string[]): ShellPath["kind"] | null {
  const n = segs.length;
  const [a, , c] = segs;
  if (n === 2 && (a === "open" || a === "ws" || a === "up")) return a;
  if (n === 3 && a === "api" && c === "files") return "api";
  if (n === 3 && (c === "data.json" || c === "index.md")) return "page";
  return pagePath(segs) === null ? null : "page";
}

/** A card address with its parts: an artifact id, a token in PATH_TOKEN_RE, and the file. */
export type PagePath = Extract<ShellPath, { kind: "page" }>;

/** The files under a card address: "" for the shell page itself. */
const PAGE_FILES: readonly string[] = ["", "data.json", "index.md"] satisfies PageFile[];

/** `/<id>/<token>/` (the last slash optional), `…/data.json` or `…/index.md`, with its parts checked; else null. */
export function pagePath(segs: readonly string[]): PagePath | null {
  const [id, token = "", file = ""] = segs;
  const n = segs.length;
  return (n === 2 || (n === 3 && PAGE_FILES.includes(file))) && isArtifactId(id) && PATH_TOKEN_RE.test(token)
    ? { kind: "page", id, token, file: file as PageFile }
    : null;
}

/** `/open/<id>` with an artifact id: the owner's address of card `id` (its `via`: viaOf); else null. */
export function openPath(segs: readonly string[]): { readonly kind: "open"; readonly id: ArtifactId } | null {
  const [open, id] = segs;
  return segs.length === 2 && open === "open" && isArtifactId(id) ? { kind: "open", id } : null;
}

/**
 * The `via` of an owner address of card `id` (decision 118): at most one, an artifact id other than `id`. Other query
 * parameters are ignored, since a messenger may add its own. Undefined: no via; null: refused (two `via` parameters, a
 * bad one, `id` itself), and so is the address.
 */
export function viaOf(id: ArtifactId, search: string): ArtifactId | undefined | null {
  const vias = new URLSearchParams(search).getAll("via");
  const via = vias[0];
  if (via === undefined) return undefined;
  return vias.length === 1 && isArtifactId(via) && via !== id ? via : null;
}

/**
 * The route a path names, with its parts checked: pagePath, openPath with its viaOf, `/ws/<id>` and
 * `/api/<id>/files` with an artifact id, `/up/<token>` with a token. Null for anything else.
 */
export function shellPath(segs: readonly string[], search: string): ShellPath | null {
  const page = pagePath(segs);
  if (page !== null) return page;
  const open = openPath(segs);
  if (open !== null) {
    const via = search === "" ? undefined : viaOf(open.id, search);
    return via === null ? null : via === undefined ? open : { ...open, via };
  }
  const [a, b = "", c] = segs;
  const n = segs.length;
  if (n === 2 && a === "up") return b === "" ? null : { kind: "up", token: b };
  if (!isArtifactId(b)) return null;
  if (n === 2 && a === "ws") return { kind: "ws", id: b };
  return n === 3 && a === "api" && c === "files" ? { kind: "api", id: b } : null;
}

/** The canonical path of a card address: `/<id>/<token>/` with its last slash, and its file. */
export function pagePathOf(id: ArtifactId, token: string, file: PageFile = ""): string {
  return `/${id}/${token}/${file}`;
}

/** The canonical owner address of card `id`: `/open/<id>`, or `/open/<id>?via=<A>` through card A. */
export function openPathOf(id: ArtifactId, via?: ArtifactId): string {
  return `/open/${id}${via === undefined ? "" : `?via=${via}`}`;
}

/** The canonical path of a route: the shell page with its last slash, an owner address with its one `via`. */
export function pathOf(p: ShellPath): string {
  switch (p.kind) {
    case "page":
      return pagePathOf(p.id, p.token, p.file);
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
