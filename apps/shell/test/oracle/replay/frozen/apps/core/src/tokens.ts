// FROZEN: apps/core/src/tokens.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Capability tokens (ARCHITECTURE 4.2, 4.3, 4.4). Every token carries all the fields it signs, so a Worker checks
// it without the DO; the DO then checks the `links` / `members` row.
//
// MAC = HMAC-SHA256(key, message) truncated to 16 bytes, base64url without padding (22 chars). Each message
// starts with a one-letter kind tag, so a MAC minted for one kind never verifies as another under the same key:
//
//   kind     key        message                        token
//   link     K_LINK     l|<artifactId>|<linkId>        <linkId>.<mac>
//   owner    K_LINK     o|<artifactId>|<mid>|<exp>     o<mid>.<exp>.<mac>
//   content  K_CONTENT  c|<artifactId>|<rev>|<exp>     <exp>.<mac>            (rev: the publish it reads, from the URL)
//   view     K_VIEW     v|<artifactId>|<k>|<id>|<exp>  v<k><id>.<exp>.<mac>   (k: m = member, id = mid; l = link, id = linkId)
//
// A view session (4.7, 9.7) is what the chat viewer gets from the MCP tool `viewer_open`: 10 minutes, only to open
// the socket and to upload. It never appears in a URL, so it is never a `ref` and never opens data.json.
//
// `exp` is unix seconds, canonical decimal. Tokens are told apart by field count and exact field shape, never by
// a first letter alone: a linkId may itself start with "o". Each id is checked by its own guard (proto
// ids.ts), so the id formats can change independently.

import {
  isArtifactId,
  isLinkId,
  isMemberId,
  isRevision,
  type ArtifactId,
  type LinkId,
  type MemberId,
  type Revision,
} from "../../../packages/proto/src/ids.ts";
import { aliasRole, HOST } from "./hosts.ts";

export { newArtifactId, newFileId, newLinkId, newMemberId } from "../../../packages/proto/src/ids.ts";

/** Owner token lifetime (4.4). */
export const OWNER_TTL_S = 43_200; // 12 * 60 * 60, a literal so that the browser bundles drop it (a test checks it)
/** Content token lifetime (4.3). */
export const CONTENT_TTL_S = 86_400; // 24 * 60 * 60
/** View session lifetime (4.7): enough to open a socket; an open socket lives on without it. */
export const VIEW_TTL_S = 10 * 60;

export const MAC_BYTES = 16;
/** base64url length of `MAC_BYTES` without padding. */
export const MAC_LENGTH = 22;
/** Rejects an empty or placeholder secret loudly instead of signing with it. */
export const MIN_SECRET_LENGTH = 32;

/** Largest `exp` accepted (unix seconds, year 5138). Any epoch-ms value of this century is larger. */
export const EXP_MAX = 99_999_999_999;

const MAC_RE = /^[A-Za-z0-9_-]{22}$/;
// No leading zeros: the MAC covers the decimal text, so one exp must have exactly one spelling. At most 11
// digits, matching EXP_MAX.
const EXP_RE = /^[1-9][0-9]{0,10}$/;

export type LinkClaims = { kind: "link"; linkId: LinkId };
export type OwnerClaims = { kind: "owner"; mid: MemberId; exp: number };
export type ContentClaims = { kind: "content"; rev: Revision; exp: number };
/** A chat viewer's view session (4.7): who it was minted for. The DO checks that row like any link or member. */
export type ViewClaims =
  | { kind: "view"; subject: "link"; linkId: LinkId; exp: number }
  | { kind: "view"; subject: "member"; mid: MemberId; exp: number };
/** Who a view session is minted for (`viewer_open` takes it from the caller's access). */
export type ViewSubject = { kind: "link"; linkId: LinkId } | { kind: "member"; mid: MemberId };

/** Tokens that appear in URL paths: a person's link, an owner link, data.json, an MCP `ref` (4.2, 4.4). */
export type PathClaims = LinkClaims | OwnerClaims;
/** Tokens a WebSocket or a file upload may present (5.4, 9.5): path tokens and view sessions. */
export type SocketClaims = PathClaims | ViewClaims;
/** The keys `verifySocketToken` needs (both Workers hold them as secrets K_LINK and K_VIEW). */
export type SocketKeys = { link: string; view: string };

/** `exp` is unix seconds. The wire uses epoch ms (`WelcomeMessage.ctExp`, `CtMessage.exp`): send `exp * 1000`. */
export type Minted = { token: string; exp: number };

export function unixNow(): number {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------------------------------------
// Primitives

const encoder = /* @__PURE__ */ new TextEncoder();
// Keyed by the secret itself, so a rotated or wrong key never hits a stale entry. Lives for the isolate.
const keyCache = new Map<string, Promise<CryptoKey>>();

function importKey(secret: string): Promise<CryptoKey> {
  let key = keyCache.get(secret);
  if (!key) {
    if (secret.length < MIN_SECRET_LENGTH) throw new Error("token secret is missing or too short");
    key = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
    ]);
    // Do not cache a failed import.
    key.catch(() => keyCache.delete(secret));
    keyCache.set(secret, key);
  }
  return key;
}

export function base64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function mac(secret: string, message: string): Promise<string> {
  const key = await importKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return base64url(new Uint8Array(sig, 0, MAC_BYTES));
}

/** Equal-length strings compared without an early exit. Length is public (always `MAC_LENGTH` here). */
export function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// Recomputes the MAC text and compares strings: decoding the presented MAC instead would accept several
// spellings, because the last base64url char carries 4 unused bits.
async function macMatches(secret: string, message: string, presented: string): Promise<boolean> {
  if (!MAC_RE.test(presented)) return false;
  return timingSafeEqual(await mac(secret, message), presented);
}

function parseExp(text: string): number | null {
  return EXP_RE.test(text) ? Number(text) : null;
}

// Mint-time guard: a caller passing Date.now() (ms) as `now` would mint a token no verifier accepts.
function checkExp(exp: number): void {
  if (!Number.isSafeInteger(exp) || exp <= 0) throw new Error("exp must be a positive integer (unix seconds)");
  if (exp > EXP_MAX) throw new Error("exp is too large: pass unix seconds, not milliseconds");
}

// ---------------------------------------------------------------------------------------------------------
// Link token (4.2): `<linkId>.<mac>`, no expiry in the token (the `links` row has it).

export async function mintLinkToken(kLink: string, artifactId: ArtifactId, linkId: LinkId): Promise<string> {
  return `${linkId}.${await mac(kLink, `l|${artifactId}|${linkId}`)}`;
}

export async function verifyLinkToken(kLink: string, artifactId: string, token: string): Promise<LinkClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 2 || !isArtifactId(artifactId)) return null;
  const [linkId, presented] = parts as [string, string];
  if (!isLinkId(linkId)) return null;
  if (!(await macMatches(kLink, `l|${artifactId}|${linkId}`, presented))) return null;
  return { kind: "link", linkId };
}

// ---------------------------------------------------------------------------------------------------------
// Owner token (4.4): `o<mid>.<exp>.<mac>`, 12 hours.

export async function mintOwnerToken(
  kLink: string,
  artifactId: ArtifactId,
  mid: MemberId,
  now: number = unixNow(),
  ttl: number = OWNER_TTL_S,
): Promise<Minted> {
  const exp = now + ttl;
  checkExp(exp);
  return { token: `o${mid}.${exp}.${await mac(kLink, `o|${artifactId}|${mid}|${exp}`)}`, exp };
}

export async function verifyOwnerToken(
  kLink: string,
  artifactId: string,
  token: string,
  now: number = unixNow(),
): Promise<OwnerClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || !isArtifactId(artifactId)) return null;
  const [head, expText, presented] = parts as [string, string, string];
  if (head[0] !== "o") return null;
  const mid = head.slice(1);
  const exp = parseExp(expText);
  if (!isMemberId(mid) || exp === null || exp <= now) return null;
  if (!(await macMatches(kLink, `o|${artifactId}|${mid}|${expText}`, presented))) return null;
  return { kind: "owner", mid, exp };
}

// ---------------------------------------------------------------------------------------------------------
// Content token (4.3): `<exp>.<mac>`, 24 hours, read-only access to one publish (rev) and to uploads on u.kartka.
// The rev is signed but not carried: it is in the URL next to the token, so the token keeps two fields (shape
// checks tell tokens apart by field count) and a token minted for one rev never opens another.

export async function mintContentToken(
  kContent: string,
  artifactId: ArtifactId,
  rev: Revision,
  now: number = unixNow(),
  ttl: number = CONTENT_TTL_S,
): Promise<Minted> {
  if (!isRevision(rev)) throw new Error("rev is not a revision");
  const exp = now + ttl;
  checkExp(exp);
  return { token: `${exp}.${await mac(kContent, `c|${artifactId}|${rev}|${exp}`)}`, exp };
}

export async function verifyContentToken(
  kContent: string,
  artifactId: string,
  rev: string,
  token: string,
  now: number = unixNow(),
): Promise<ContentClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 2 || !isArtifactId(artifactId) || !isRevision(rev)) return null;
  const [expText, presented] = parts as [string, string];
  const exp = parseExp(expText);
  if (exp === null || exp <= now) return null;
  if (!(await macMatches(kContent, `c|${artifactId}|${rev}|${expText}`, presented))) return null;
  return { kind: "content", rev, exp };
}

// ---------------------------------------------------------------------------------------------------------
// View session (4.7, 9.7): `vm<mid>.<exp>.<mac>` or `vl<linkId>.<exp>.<mac>`, 10 minutes, its own key K_VIEW.

export async function mintViewToken(
  kView: string,
  artifactId: ArtifactId,
  subject: ViewSubject,
  now: number = unixNow(),
  ttl: number = VIEW_TTL_S,
): Promise<Minted> {
  const [k, id] = subject.kind === "member" ? ["m", subject.mid] : ["l", subject.linkId];
  const ok = subject.kind === "member" ? isMemberId(id) : isLinkId(id);
  if (!ok) throw new Error("view subject id is malformed");
  const exp = now + ttl;
  checkExp(exp);
  return { token: `v${k}${id}.${exp}.${await mac(kView, `v|${artifactId}|${k}|${id}|${exp}`)}`, exp };
}

export async function verifyViewToken(
  kView: string,
  artifactId: string,
  token: string,
  now: number = unixNow(),
): Promise<ViewClaims | null> {
  const parts = token.split(".");
  if (parts.length !== 3 || !isArtifactId(artifactId)) return null;
  const [head, expText, presented] = parts as [string, string, string];
  const exp = parseExp(expText);
  if (exp === null || exp <= now || head[0] !== "v") return null;
  const k = head[1];
  const id = head.slice(2);
  let claims: ViewClaims;
  if (k === "m" && isMemberId(id)) claims = { kind: "view", subject: "member", mid: id, exp };
  else if (k === "l" && isLinkId(id)) claims = { kind: "view", subject: "link", linkId: id, exp };
  else return null;
  if (!(await macMatches(kView, `v|${artifactId}|${k}|${id}|${expText}`, presented))) return null;
  return claims;
}

// ---------------------------------------------------------------------------------------------------------
// Which token is which, and the checks each surface uses.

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
 * Whether a token shape may stand in an address: a link or owner token, the same two that `verifyPathToken` takes,
 * or a follow token (4.11 item 4), which each route checks on its own branch with `verifyFollowToken`. The link
 * shell and `parseRef` use it, so a content token or a view session never turns into an address (4.7).
 */
export function isPathTokenShape(shape: TokenShape | null): shape is "link" | "owner" | "follow" {
  return shape === "link" || shape === "owner" || shape === "follow";
}

/**
 * Checks a token from a URL path: data.json and an MCP `ref` (link or owner). Content tokens, view sessions and
 * follow tokens are never accepted here: a follow token goes through `verifyFollowToken`.
 */
export async function verifyPathToken(
  kLink: string,
  artifactId: string,
  token: string,
  now: number = unixNow(),
): Promise<PathClaims | null> {
  switch (tokenShape(token)) {
    case "link":
      return verifyLinkToken(kLink, artifactId, token);
    case "owner":
      return verifyOwnerToken(kLink, artifactId, token, now);
    default:
      return null;
  }
}

/** Checks a token offered on `/ws/<id>` or `/api/<id>/files`: link, owner or view session. Never a content token. */
export async function verifySocketToken(
  keys: SocketKeys,
  artifactId: string,
  token: string,
  now: number = unixNow(),
): Promise<SocketClaims | null> {
  if (tokenShape(token) === "view") return verifyViewToken(keys.view, artifactId, token, now);
  return verifyPathToken(keys.link, artifactId, token, now);
}

// ---------------------------------------------------------------------------------------------------------
// Follow token (4.11 item 4): `<A>~<root>`, in the path of another card B. It is no new kind of MAC: `root` is a link
// or owner token of card A, unchanged, and only A's own check (`verifyPathToken` for A) proves it. Then A's DO
// vouches that B is one of its edges, and only after that B's DO is asked. The root holds no `~`, so a follow token
// inside a follow token fails the grammar (one hop). The grammar bounds the length: 44 characters with a link root,
// 47 to 57 with an owner root (contracts.ts FOLLOW_TOKEN_MAX). `~` is unreserved in URLs (RFC 3986) and a token
// character in `Sec-WebSocket-Protocol`; `%7E` is not decoded, so such a segment is no token.

/** Between A's id and A's token in a follow token. No other token holds it. */
export const FOLLOW_SEP = "~";

const FOLLOW_RE = /^([a-z0-9]{12})~([A-Za-z0-9_.-]+)$/;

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

/**
 * A follow token presented in the path of card `b`: the grammar, A ≠ B, then the root's MAC for A and an owner
 * root's `exp` (`verifyPathToken` with A's id). Null for any failure. It proves only that the root is A's token:
 * A's DO still decides (`vouch`), then B's.
 */
export async function verifyFollowToken(
  kLink: string,
  b: string,
  token: string,
  now: number = unixNow(),
): Promise<{ from: ArtifactId; root: PathClaims } | null> {
  const parts = splitFollowToken(token);
  if (parts === null || !isArtifactId(b) || parts.from === b) return null;
  const root = await verifyPathToken(kLink, parts.from, parts.root, now);
  return root === null ? null : { from: parts.from, root };
}

// ---------------------------------------------------------------------------------------------------------
// References (7: `ref` takes an artifact id or any of its URLs). Syntax only: tokens are not verified here.

export type Ref =
  /** A bare artifact id. */
  | { kind: "id"; id: ArtifactId }
  /** `https://<shell host>/<id>/<token>/`, `…/data.json` or `…/index.md`, with a link- or owner-shaped token. */
  | { kind: "link"; id: ArtifactId; token: string; tokenKind: "link" | "owner" }
  /**
   * The same URLs with a follow token `<from>~<root>` (4.11 item 4): card `id` through card `from`. `token` is the
   * whole segment. MCP takes only the id from it, for the owner tools, and refuses it everywhere else (4.5).
   */
  | { kind: "follow"; id: ArtifactId; from: ArtifactId; token: string; root: string; tokenKind: "link" | "owner" }
  /** `https://<domain>/open/<id>`, or the same path on an mcp alias host (old open_url values in chat history). */
  | { kind: "open"; id: ArtifactId };

export function parseRef(input: string): Ref | null {
  const text = input.trim();
  if (isArtifactId(text)) return { kind: "id", id: text };

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;

  const segs = url.pathname.split("/").slice(1);
  // One trailing slash is allowed; empty segments elsewhere are not.
  if (segs.length > 1 && segs.at(-1) === "") segs.pop();
  if (segs.some((s) => s === "")) return null;

  // `/open/<id>`: an artifact id is 12 characters, so "open" never names one.
  const open = segs.length === 2 && segs[0] === "open" && isArtifactId(segs[1]) ? segs[1] : null;
  if (url.hostname === HOST.shell) {
    if (open !== null) return { kind: "open", id: open };
    // `/<id>/<token>`, `/<id>/<token>/data.json` or `/<id>/<token>/index.md` (the text view, 9.10)
    if (segs.length === 3 && segs[2] !== "data.json" && segs[2] !== "index.md") return null;
    if (segs.length !== 2 && segs.length !== 3) return null;
    const [id, token] = segs as [string, string];
    const shape = tokenShape(token);
    if (!isArtifactId(id) || !isPathTokenShape(shape)) return null;
    if (shape !== "follow") return { kind: "link", id, token, tokenKind: shape };
    const f = splitFollowToken(token);
    // A follow token never names its own path's card (4.11 item 4).
    if (f === null || f.from === id) return null;
    return { kind: "follow", id, from: f.from, token, root: f.root, tokenKind: f.rootKind };
  }

  if (aliasRole(url.hostname) === "mcp") return open === null ? null : { kind: "open", id: open };

  return null;
}
