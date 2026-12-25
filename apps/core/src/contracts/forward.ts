// FORWARD: how the shell host's routes (routes/people/) reach the Artifact DO, and the one request header the DO takes
// from them.
//
// Decision: RPC for everything except the WebSocket upgrade. data.json -> `dataJson(claims, ...)`, upload ->
// `recordFile(claims, ...)` then the R2 put (and `forgetFile` if the put fails); no HTTP request is forwarded into
// the DO for them.
//
// The upgrade is the only `fetch()` into ArtifactDO, and the forwarder MUST build a fresh request:
//   new Request(DO_WS_URL, { headers: { Upgrade: "websocket", [CLAIMS_HEADER]: JSON(claims),
//                                       [UPGRADE_META_HEADER]: JSON(meta) } })
// - Never `new Request(request, ...)` and never copy client headers: a client-supplied X-Kartka-Claims, cookies,
//   Authorization or the Sec-WebSocket-Protocol carrying the token must not reach the DO.
// - `claims` is the `SocketClaims` that verifySocketToken returned (link, owner or view), not anything parsed from
//   the client. View claims go as JSON exactly like the others: {"kind":"view","subject":"link","linkId","exp"} or
//   {"kind":"view","subject":"member","mid","exp"}.
// - The DO answers 101 with `Sec-WebSocket-Protocol: kartka.v1` (never the token) and the Worker returns that
//   response untouched.
// - ArtifactDO.fetch accepts only GET + `Upgrade: websocket` + a claims header that parses as SocketClaims
//   (else 400), then checks rows like any Caller. A bad row answers the socket with `bye` and close 4000.
// Both directions live here: buildUpgradeRequest writes the claims (asciiJson), parseSocketClaims and parseCountry
// read them back in the DO.

import { isArtifactId, isLinkId, isMemberId } from "@kartka/proto/ids";
import { isNonNegativeInt } from "@kartka/proto/guards";
import { isPlainObject } from "@kartka/proto/json";
import { CONTROL_RE, EMAIL_MAX, isEmail, type FollowClaims } from "./artifact-rpc.ts";
import type { SocketClaims } from "../tokens/mac.ts";

export const DO_WS_URL = "https://artifact.internal/ws";
export const UPGRADE_META_HEADER = "X-Kartka-Meta";

/** Request facts the DO cannot see itself (the forwarded request is fresh). */
type UpgradeMeta = { country: string | null };

/**
 * Verified token claims (`SocketClaims` from tokens/mac.ts: link, owner or view session) as JSON. Set only by the shell
 * host's routes after their HMAC check; the DO is reachable only through bindings, so the header cannot come from
 * the internet. The DO still checks the `links` / `members` row (revocation, expiry, level).
 */
export const CLAIMS_HEADER = "X-Kartka-Claims";
/**
 * Longest claims header of a follow socket: ASCII JSON, non-ASCII characters as \uXXXX (4.11 item 6). Two emails of
 * up to 254 bytes and a person of up to 64 characters fit even when every one of their characters is escaped.
 */
export const FOLLOW_CLAIMS_MAX = 4096;

/**
 * JSON with every character past ASCII written as `\uXXXX`. A header value must be ASCII, and a follow's claims hold
 * a person and two emails (4.11 item 6); the other kinds hold only ids, so their header is unchanged.
 */
export function asciiJson(v: unknown): string {
  return JSON.stringify(v).replace(/[\u007f-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

/**
 * The only request that ever enters ArtifactDO.fetch. Nothing comes from the client request: a forged
 * X-Kartka-Claims, cookies, Authorization or the token-bearing Sec-WebSocket-Protocol never reach the DO.
 */
export function buildUpgradeRequest(claims: SocketClaims | FollowClaims, meta: UpgradeMeta): Request {
  return new Request(DO_WS_URL, {
    headers: {
      Upgrade: "websocket",
      [CLAIMS_HEADER]: asciiJson(claims),
      [UPGRADE_META_HEADER]: JSON.stringify(meta),
    },
  });
}

/** The exact keys of FollowClaims, sorted. */
const FOLLOW_KEYS = "from,kind,level,member,person,publisher,root,rootId,until";
/** Longest `person` of a follow: a link's person, or the local part of a member's email. */
const FOLLOW_PERSON_MAX = EMAIL_MAX;

/**
 * Strict check of FollowClaims (4.11 item 6), for the socket's claims header and for every RPC argument alike: exact
 * keys, each type, and the pairs that belong together (a link root: level view or data and no member; an owner
 * root: level owner, its member's email and no `until`).
 */
export function parseFollowClaims(v: unknown): FollowClaims | null {
  if (!isPlainObject(v) || v["kind"] !== "follow" || Object.keys(v).sort().join(",") !== FOLLOW_KEYS) return null;
  const { from, root, rootId, level, person, publisher, member, until } = v;
  if (!isArtifactId(from) || !isEmail(publisher)) return null;
  if (typeof person !== "string" || person.length === 0 || person.length > FOLLOW_PERSON_MAX || CONTROL_RE.test(person))
    return null;
  if (root === "link") {
    if (!isLinkId(rootId) || (level !== "view" && level !== "data") || member !== null) return null;
    if (until !== null && !isNonNegativeInt(until)) return null;
    return { kind: "follow", from, root, rootId, level, person, publisher, member, until };
  }
  if (root === "member") {
    if (!isMemberId(rootId) || level !== "owner" || !isEmail(member) || until !== null) return null;
    return { kind: "follow", from, root, rootId, level, person, publisher, member, until };
  }
  return null;
}

export function parseSocketClaims(text: string | null): SocketClaims | FollowClaims | null {
  // A follow's claims hold two emails and a person, escaped to ASCII (asciiJson, here); the other kinds only ids.
  if (text === null || text.length > FOLLOW_CLAIMS_MAX) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(v)) return null;
  if (v["kind"] === "follow") return parseFollowClaims(v);
  if (text.length > 512) return null;
  const keys = Object.keys(v).sort().join(",");
  const exp = v["exp"];
  const expOk = typeof exp === "number" && Number.isSafeInteger(exp) && exp > 0;
  switch (v["kind"]) {
    case "link":
      return keys === "kind,linkId" && isLinkId(v["linkId"]) ? { kind: "link", linkId: v["linkId"] } : null;
    case "owner":
      return keys === "exp,kind,mid" && isMemberId(v["mid"]) && expOk ? { kind: "owner", mid: v["mid"], exp } : null;
    case "view":
      // A chat viewer's session (4.7): the subject it was minted for, checked below like that link or member.
      if (!expOk) return null;
      if (v["subject"] === "link") {
        return keys === "exp,kind,linkId,subject" && isLinkId(v["linkId"])
          ? { kind: "view", subject: "link", linkId: v["linkId"], exp }
          : null;
      }
      if (v["subject"] === "member") {
        return keys === "exp,kind,mid,subject" && isMemberId(v["mid"])
          ? { kind: "view", subject: "member", mid: v["mid"], exp }
          : null;
      }
      return null;
    default:
      return null;
  }
}

/** The country of X-Kartka-Meta (UpgradeMeta), or null. */
export function parseCountry(text: string | null): string | null {
  if (text === null) return null;
  try {
    const v: unknown = JSON.parse(text);
    if (!isPlainObject(v)) return null;
    const c = v["country"];
    return typeof c === "string" && /^[A-Z0-9]{2}$/.test(c) ? c : null;
  } catch {
    return null;
  }
}

/** `request.cf.country` without depending on which cf shape the types pick. */
export function countryOf(request: Request): string | null {
  const cf = request.cf as { country?: unknown } | undefined;
  return typeof cf?.country === "string" && cf.country !== "" ? cf.country : null;
}
