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
} from "@kartka/proto/ids";
import {
  CONTENT_TTL_S,
  EXP_MAX,
  EXP_RE,
  MAC_RE,
  OWNER_TTL_S,
  splitFollowToken,
  tokenShape,
  VIEW_TTL_S,
} from "@kartka/proto/address";
import { base64url, hmacSha256, timingSafeEqual } from "../lib/bytes.ts";
import { nowSec } from "../lib/time.ts";

export const MAC_BYTES = 16;
/** base64url length of `MAC_BYTES` without padding. */
export const MAC_LENGTH = 22;

export type LinkClaims = { kind: "link"; linkId: LinkId };
export type OwnerClaims = { kind: "owner"; mid: MemberId; exp: number };
export type ContentClaims = { kind: "content"; rev: Revision; exp: number };
/** A chat viewer's view session (4.7): who it was minted for. The DO checks that row like any link or member. */
export type ViewClaims =
  | { kind: "view"; subject: "link"; linkId: LinkId; exp: number }
  | { kind: "view"; subject: "member"; mid: MemberId; exp: number };
/** Who a view session is minted for (`viewer_open` takes it from the caller's access). */
export type ViewSubject = { kind: "link"; linkId: LinkId } | { kind: "member"; mid: MemberId };

/**
 * The roots of a socket (5.4, 9.5) and of a follow on one (4.11): a person's link token, or an owner token (which
 * /open mints for the socket only, decision 118). An address (data.json, the text view, index.md, the preview title,
 * an MCP `ref`) takes a link token only: an owner token never stands in one (item B2).
 */
export type RootClaims = LinkClaims | OwnerClaims;
/** Tokens a WebSocket or a file upload may present (5.4, 9.5): roots and view sessions. */
export type SocketClaims = RootClaims | ViewClaims;
/** The keys `verifySocketToken` needs (both Workers hold them as secrets K_LINK and K_VIEW). */
export type SocketKeys = { link: string; view: string };

/** `exp` is unix seconds. The wire uses epoch ms (`WelcomeMessage.ctExp`, `CtMessage.exp`): send `exp * 1000`. */
export type Minted = { token: string; exp: number };

// ---------------------------------------------------------------------------------------------------------
// Primitives

async function mac(secret: string, message: string): Promise<string> {
  return base64url((await hmacSha256(secret, "token", message)).subarray(0, MAC_BYTES));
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
  now: number = nowSec(),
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
  now: number = nowSec(),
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
  now: number = nowSec(),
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
  now: number = nowSec(),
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
  now: number = nowSec(),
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
  now: number = nowSec(),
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
// The checks each surface uses (which token is which by its shape: proto address.ts tokenShape).

/**
 * Checks a root token (RootClaims): a link or owner token, on `/ws/<id>` and `/api/<id>/files` and as a follow's root
 * there. Content tokens, view sessions and follow tokens are never accepted here: a follow token goes through
 * `verifyFollowToken`. An address checks `verifyLinkToken` alone (item B2).
 */
export async function verifyRootToken(
  kLink: string,
  artifactId: string,
  token: string,
  now: number = nowSec(),
): Promise<RootClaims | null> {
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
  now: number = nowSec(),
): Promise<SocketClaims | null> {
  if (tokenShape(token) === "view") return verifyViewToken(keys.view, artifactId, token, now);
  return verifyRootToken(keys.link, artifactId, token, now);
}

// ---------------------------------------------------------------------------------------------------------
// Follow token (4.11 item 4): `<A>~<root>`, in the path of another card B (its grammar: proto address.ts). It is no
// new kind of MAC: `root` is a link or owner token of card A, unchanged, and only A's own check (`verifyRootToken`
// for A) proves it. Then A's DO vouches that B is one of its edges, and only after that B's DO is asked.

/**
 * A follow token presented for card `b`: the grammar, A ≠ B, then the root's MAC for A and an owner root's `exp`
 * (`verifyRootToken` with A's id). Null for any failure. It proves only that the root is A's token: A's DO still
 * decides (`vouch`), then B's. An address takes a link root only (item B2): routes/people/serve.ts prove refuses an
 * owner root there by its shape, before this check.
 */
export async function verifyFollowToken(
  kLink: string,
  b: string,
  token: string,
  now: number = nowSec(),
): Promise<{ from: ArtifactId; root: RootClaims } | null> {
  const parts = splitFollowToken(token);
  if (parts === null || !isArtifactId(b) || parts.from === b) return null;
  const root = await verifyRootToken(kLink, parts.from, parts.root, now);
  return root === null ? null : { from: parts.from, root };
}
