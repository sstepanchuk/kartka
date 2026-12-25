// The caller model (U1; ARCHITECTURE 4.1, 4.7, 4.11, 9.10 step 10). A caller proved a grant: a person's link, or a
// member of the card. Every string that names a grant (a budget key, a socket tag, a fan-out root, a write mark) is
// built here from that grant, through grantTag(). The wire forms (the RPC Caller and Subject, the forwarded claims,
// the socket attachment, the opens log) keep their shapes across a deploy (CODEMAP rule 11): the adapters below
// read and write them, and test/domain/caller.test.ts pins every string.

import type { ArtifactId, LinkId, MemberId } from "@kartka/proto/ids";
import { isLinkId, isMemberId } from "@kartka/proto/ids";
import { isPlainObject } from "@kartka/proto/json";
import type { FollowRootTag } from "../contracts/artifact-rpc.ts";
import type { RateBudget } from "../contracts/quotas.ts";

/** The row that grants access: a person's link, or a member of this card. */
export type Grant =
  { readonly kind: "link"; readonly linkId: LinkId } | { readonly kind: "member"; readonly mid: MemberId };

/**
 * How a caller proved its grant: a link token, an owner token (decision 118), a view session (4.7), Cloudflare
 * Access (MCP), or a vouch of another card (a follow, 4.11).
 */
export type Proof = "link" | "owner" | "view" | "access" | "follow";

/**
 * A caller as the policies see it (domain/policy.ts). `grant` is null for an Access caller (an email: the DO finds
 * the member) and, for a follow, the root on the other card. The per-proof fields (`exp`, `from`, the vouch) stay
 * on the wire forms, where the DO checks them.
 */
export type Caller = { readonly proof: Proof; readonly grant: Grant | null };

/**
 * `l:<linkId>` or `m:<mid>`: a grant in every tag and key. No id alphabet holds `:`, so the parts never run together.
 * On the wire (a fan-out's root) it is FollowRootTag.
 */
export type GrantTag = FollowRootTag;

export function grantTag(g: Grant): GrantTag {
  return g.kind === "link" ? `l:${g.linkId}` : `m:${g.mid}`;
}

/** A grant tag from unparsed input (a fan-out's root): the letter and a well-formed id. */
export function isGrantTag(v: unknown): v is GrantTag {
  if (typeof v !== "string") return false;
  if (v.startsWith("l:")) return isLinkId(v.slice(2));
  return v.startsWith("m:") && isMemberId(v.slice(2));
}

/**
 * A grant from the pair the stored and wire forms hold: the attachment's `kind` and `id`, the opens log's subject and
 * id, a vouch's `root` and `rootId`.
 */
export function grantFrom(kind: "link" | "member", id: string): Grant {
  return kind === "link" ? { kind, linkId: id as LinkId } : { kind, mid: id as MemberId };
}

/** That pair from a grant: the attachment's `kind` and `id`, the opens log's subject and id. */
export function grantParts(g: Grant): { kind: "link" | "member"; id: string } {
  return g.kind === "link" ? { kind: "link", id: g.linkId } : { kind: "member", id: g.mid };
}

/** The grant of a root token: a link token's link, or an owner token's member (decision 118). */
export function grantOf(c: { kind: "link"; linkId: LinkId } | { kind: "owner" | "member"; mid: MemberId }): Grant {
  return c.kind === "link" ? { kind: "link", linkId: c.linkId } : { kind: "member", mid: c.mid };
}

/**
 * What a wire caller (contracts/artifact-rpc.ts Caller) presents to the access check (domain/policy.ts admit): its
 * proof, the kind and the id of the row that grants it as sent, and the token's `exp` (an owner token, a view
 * session). None for Access, which names an email (the DO finds the member), or for a follow, which the DO checks on
 * its own (4.11 item 5): its grant is a root on card A. RPC input is unparsed, so nothing is checked here: a field of
 * the wrong type finds no row (admit), and a view session of no known subject has no grant. Null: no caller kind.
 */
export type Presented =
  | { readonly proof: "link"; readonly grant: Sent<"link"> }
  | { readonly proof: "owner"; readonly grant: Sent<"member">; readonly exp: unknown }
  | { readonly proof: "view"; readonly grant: Sent<"link" | "member"> | null; readonly exp: unknown }
  | { readonly proof: "access"; readonly grant: null; readonly email: unknown }
  | { readonly proof: "follow"; readonly grant: null };

/** A grant as a caller sent it: the row's kind, and its id unchecked. */
type Sent<K extends Grant["kind"]> = { readonly kind: K; readonly id: unknown };

/** The proof and the grant that a wire caller presents, read field by field (Presented). */
export function presented(c: unknown): Presented | null {
  if (!isPlainObject(c)) return null;
  switch (c["kind"]) {
    case "link":
      return { proof: "link", grant: { kind: "link", id: c["linkId"] } };
    case "owner":
      return { proof: "owner", grant: { kind: "member", id: c["mid"] }, exp: c["exp"] };
    case "view": {
      const s = c["subject"];
      const grant: Sent<"link" | "member"> | null =
        s === "link" ? { kind: s, id: c["linkId"] } : s === "member" ? { kind: s, id: c["mid"] } : null;
      return { proof: "view", grant, exp: c["exp"] };
    }
    case "member":
      return { proof: "access", grant: null, email: c["email"] };
    case "follow":
      return { proof: "follow", grant: null };
    default:
      return null;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Budget keys (decisions 69, 114 and 120)

/** The letter before a budget's key; `read` has none, so the keys of decision 69 did not change. */
const BUDGET_TAG: { readonly [B in Exclude<RateBudget, "read">]: string } = { follow: "f", preview: "p", links: "k" };

/**
 * The key of one budget in the DO's strict count: `l:<linkId>` or `m:<mid>` for reads, `f:l:<linkId>` or `f:m:<mid>`
 * for follows, `p:l:<linkId>` or `p:m:<mid>` for the preview title, `k:m:<mid>` for the panel's links. A linkId and a
 * mid can be the same string, so every key keeps the `l` or `m`. An owner token counts as its member.
 */
export function budgetKey(g: Grant, budget: RateBudget = "read"): string {
  return budget === "read" ? grantTag(g) : `${BUDGET_TAG[budget]}:${grantTag(g)}`;
}

/** The LINK_RATE binding's key: `<id>:` and the budget's key (`<id>:l:<linkId>`, `<id>:k:m:<mid>`, ...). */
export function rateKey(id: ArtifactId, g: Grant, budget: RateBudget = "read"): string {
  return `${id}:${budgetKey(g, budget)}`;
}

// ---------------------------------------------------------------------------------------------------------
// Socket tags and write marks (5.4; the follow tags: domain/follow.ts)

/** The one tag of a socket that was refused: it gets `bye` and closes, and no fan-out or revoke finds it. */
export const DENIED_TAG = "denied";

/** The tags of a direct socket: its grant's, so a revoke (`l:`) or a member's removal (`m:`) finds it. */
export function socketTags(g: Grant): string[] {
  return [grantTag(g)];
}

/**
 * An MCP write's client in `docs.w` (store.ts), under its grant's prefix: `@m<mid>:<client>` or
 * `@l<linkId>:<client>`, with no colon after the letter (a stored form). Never equal to a tab's or another grant's.
 */
export function markClient(g: Grant, client: string): string {
  return g.kind === "member" ? `@m${g.mid}:${client}` : `@l${g.linkId}:${client}`;
}
