// The surface policies (U1; ARCHITECTURE 4.1, 4.7, 4.11; decisions 119 and 120): which proofs each kind of surface
// takes and lets act, whether its members pass the trash, and whether a refusal tells the caller why; decision 119's
// one rule of what a caller who may not hear why hears (disclose, quietly, quietRows); and the access decision
// itself, admit(), from the rows the Artifact DO reads for it. The DO decides through them in access() and bye(),
// the edge for its stale-token answer (routes/people/serve.ts) and its tables' access rows, MCP for a link `ref`.

import { isNonNegativeInt } from "@kartka/proto/guards";
import type { Level } from "@kartka/proto/ws";
import type { Access, LinkRow, MemberRow, Subject } from "../contracts/artifact-rpc.ts";
import type { AccessError } from "../contracts/fault.ts";
import type { Grant, Presented, Proof } from "./caller.ts";
import { levelAllows } from "./levels.ts";

export type Policy = {
  /** The proofs a caller may come with; any other is `not_found` before a row is read (a follow, 4.11, elsewhere). */
  readonly proofs: readonly Proof[];
  /**
   * The proofs that may act once access and the level hold; any other is `not_found` then, after a weaker grant heard
   * `forbidden` (require). The share links take Access alone (decision 120): an owner token or a member's view session
   * passes the owner level as its member's row, but reaches no link, with nothing read or written.
   */
  readonly acts: readonly Proof[];
  /** A member passes the trash (to see it, trash it, restore it); everyone else gets `trashed`. */
  readonly trashedMembers: boolean;
  /** Decision 119 holds: a person's link, a follow and a link's view session learn no reason (disclose). */
  readonly quiet: boolean;
};

const EVERY: readonly Proof[] = ["link", "owner", "view", "access", "follow"];
/** Every proof but a follow, which only a person's route takes. */
const DIRECT: readonly Proof[] = ["link", "owner", "view", "access"];

/** The routes people reach: the socket, data.json, the text view, the preview title, uploads. */
export const PERSON_ROUTE: Policy = { proofs: EVERY, acts: EVERY, trashedMembers: false, quiet: true };
/** MCP's tools: a member by Access, or a person's link as `ref`. Every reason is told. */
export const AGENT_TOOL: Policy = { proofs: DIRECT, acts: DIRECT, trashedMembers: false, quiet: false };
/** A member's own card, also in the trash: getMeta (the owner page, the members' own reads). */
export const MEMBER_ADMIN: Policy = { proofs: DIRECT, acts: DIRECT, trashedMembers: true, quiet: false };
/**
 * The calls that take the Access caller alone, at the owner level, on a live card: the share links (decision 120: MCP's
 * link tools and the share panel's request) and adding a member (item B11). An owner token or a member's view session
 * passes the owner level as its member's row, then reaches none of them: `not_found`, nothing read or written.
 */
export const MEMBER_ONLY: Policy = { proofs: DIRECT, acts: ["access"], trashedMembers: false, quiet: false };
/** MEMBER_ONLY, and a member passes the trash: the trash, its restore and removing a member (item B11). */
export const MEMBER_ONLY_TRASHED: Policy = { ...MEMBER_ONLY, trashedMembers: true };

/** What disclose reads of a caller: its proof and the kind of its grant. A Caller and a Presented both fit. */
type Shown = { readonly proof: Proof; readonly grant: { readonly kind: Grant["kind"] } | null };

/**
 * Whether a refusal on a surface tells the caller its reason (decision 119). On a person's route, a person's link, a
 * follow and every view session of a person's link (whoever asked for it in chat) hear one answer for every reason:
 * `not_found`, and `bye: revoked` on a socket. A member (an owner token, a member's view session, MCP) hears why.
 */
export function disclose(c: Shown, policy: Policy): boolean {
  return !(policy.quiet && (c.proof === "follow" || c.grant?.kind === "link"));
}

/**
 * Decision 119's rows: one answer for every access refusal (not_found, revoked, expired, trashed), so a caller who may
 * not hear why (disclose) cannot tell them apart. `answer` is the surface's own form of `not_found`: the code itself
 * (admit, MCP's link refusals), the people routes' 404 or a dead link's bye (routes/people/answers.ts).
 */
export function quietRows<A>(answer: A): { readonly [E in AccessError]: A } {
  return { not_found: answer, revoked: answer, expired: answer, trashed: answer };
}

const QUIET = quietRows("not_found" as const);

/** Whether `error` is an access refusal: one of decision 119's rows. */
export function isAccessRefusal(error: string): error is AccessError {
  return Object.hasOwn(QUIET, error);
}

/** What a caller who may not hear why (disclose) hears of `error`: an access refusal is `not_found`; any other is itself. */
export function quietly<E extends string>(error: E): E | "not_found" {
  return isAccessRefusal(error) ? QUIET[error] : error;
}

/** The card's rows that a grant names, as the Artifact DO reads them; null: no such row. */
export type Rows = {
  link(id: string): LinkRow | null;
  member(mid: string): MemberRow | null;
  /** A member by email, lowercase and trimmed. */
  email(email: string): MemberRow | null;
};

/** Who holds a member row: `person` is the local part of the email, so pages never see the full address. */
function memberSubject(m: MemberRow): Subject {
  return {
    kind: "member",
    mid: m.mid,
    email: m.email,
    role: m.role,
    person: m.email.slice(0, m.email.indexOf("@")),
    level: "owner",
  };
}

/** Who holds a link row, or why it no longer grants. */
function linkSubject(l: LinkRow | null, now: number): Subject | AccessError {
  if (!l) return "not_found";
  if (l.revokedAt !== null) return "revoked";
  if (l.expiresAt !== null && l.expiresAt <= now) return "expired";
  return { kind: "link", linkId: l.id, person: l.person, level: l.level };
}

/** Whose grant a caller presents, from the rows, or why there is none. */
function grantee(c: Exclude<Presented, { proof: "follow" }>, rows: Rows, now: number): Subject | AccessError {
  if (c.proof === "access") {
    // A non-member learns nothing, not even that the artifact exists.
    const m = typeof c.email === "string" ? rows.email(c.email.trim().toLowerCase()) : null;
    return m ? memberSubject(m) : "not_found";
  }
  const g = c.grant;
  if (g === null) return "not_found";
  if (g.kind === "link") return typeof g.id === "string" ? linkSubject(rows.link(g.id), now) : "not_found";
  // A member's row by mid: an owner token, a member's view session. Its member removed: `revoked`.
  const m = typeof g.id === "string" ? rows.member(g.id) : null;
  return m ? memberSubject(m) : "revoked";
}

/**
 * Who a caller of any direct proof is on the surface of `policy`, on a card with these rows (ARCHITECTURE 4.1, 4.7;
 * decision 119). A token's `exp` (unix seconds: an owner token, a view session) comes first; then exactly the link's or
 * the member's row, so revocation, removal, link expiry and the trash end a chat card like a tab (4.7). A quiet caller
 * (disclose) hears `not_found` for every reason, the trash too. Only a member passes the trash, on MEMBER_ADMIN.
 * Whether the proof is one the surface takes is the caller's check (Policy.proofs), and a follow its own (4.11).
 */
export function admit(
  c: Exclude<Presented, { proof: "follow" }>,
  policy: Policy,
  rows: Rows,
  trashed: boolean,
  now: number,
): Access {
  const live = !("exp" in c) || (isNonNegativeInt(c.exp) && c.exp * 1000 > now);
  const subject = live ? grantee(c, rows, now) : "expired";
  const quiet = !disclose(c, policy);
  if (typeof subject === "string") return { ok: false, error: quiet ? quietly(subject) : subject };
  if (trashed && !(policy.trashedMembers && subject.kind === "member"))
    return { ok: false, error: quiet ? quietly("trashed") : "trashed" };
  return { ok: true, level: subject.level, person: subject.person, subject };
}

/**
 * Why an admitted caller may not make a call that needs `need` on the surface of `policy`: below the level,
 * `forbidden`; then a proof that the surface does not let act (Policy.acts), `not_found`. Null: it may.
 */
export function refusalOf(level: Level, proof: Proof, need: Level, policy: Policy): "forbidden" | "not_found" | null {
  if (!levelAllows(level, need)) return "forbidden";
  return policy.acts.includes(proof) ? null : "not_found";
}

/** A member of the card as an admitted caller's subject. */
type MemberSubject = Extract<Subject, { kind: "member" }>;

/**
 * The one guard of the member-only calls (a commit, the members, the trash and its restore): the member behind an
 * admitted caller, and with `role` only that role (the author's calls). Null: the caller gets `forbidden`.
 */
export function memberOf(s: Subject, role?: MemberSubject["role"]): MemberSubject | null {
  return s.kind === "member" && (role === undefined || s.role === role) ? s : null;
}
