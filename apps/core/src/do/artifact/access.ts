// Who a caller is on this card, through U1's policies (domain/policy.ts): the access every RPC group asks first, the
// level check, and B's side of a follow (4.11). getMeta and resolveAccess, which only answer this, are here too.

import type { Level } from "@kartka/proto/ws";
import type { Access, ArtifactMeta, Caller, Subject } from "../../contracts/artifact-rpc.ts";
import type { Denied, Ok } from "../../contracts/fault.ts";
import { parseFollowClaims } from "../../contracts/forward.ts";
import { grantFrom, grantTag, presented, type Presented } from "../../domain/caller.ts";
import { delegation } from "../../domain/follow.ts";
import {
  admit,
  AGENT_TOOL,
  MEMBER_ADMIN,
  MEMBER_ONLY,
  MEMBER_ONLY_TRASHED,
  memberOf,
  refusalOf,
  type Policy,
} from "../../domain/policy.ts";
import type { Card } from "./card.ts";
import { err } from "./input.ts";

/** An access that passed. */
export type Granted = Access & { ok: true };

type MemberSubject = Extract<Subject, { kind: "member" }>;

/**
 * Who `caller` is, on the surface of `policy`: a proof the surface does not take is `not_found` before any row is
 * read (a follow, everywhere but PERSON_ROUTE); a follow is checked on its own (4.11); every other proof goes to
 * admit(), with this card's rows. MEMBER_ADMIN: members still pass when the artifact is in the trash (getMeta;
 * memberOnly's MEMBER_ONLY_TRASHED for the trash and its restore). PERSON_ROUTE: a route that people reach (the socket, data.json, the text view, uploads), where a
 * person's link and a link's view session learn no reason (decision 119, disclose).
 */
export function access(card: Card, caller: Caller, meta: ArtifactMeta | null, policy: Policy = AGENT_TOOL): Access {
  return admitted(card, presented(caller), caller, meta, policy);
}

function admitted(card: Card, c: Presented | null, caller: Caller, meta: ArtifactMeta | null, policy: Policy): Access {
  if (!meta || c === null || !policy.proofs.includes(c.proof)) return err("not_found");
  const now = card.now();
  // A follow has its own checks and its own answer: `not_found` for every reason, the trash too (4.11 item 5).
  return c.proof === "follow"
    ? followAccess(card, caller, meta, now)
    : admit(c, policy, card.rows, meta.trashedAt !== null, now);
}

/**
 * The caller's access if it reaches `need` and its proof may act on the surface of `policy` (domain/policy.ts
 * refusalOf: `forbidden` below the level, then `not_found`), else the error to return. `policy`: as in `access`.
 */
export function need(
  card: Card,
  caller: Caller,
  level: Level,
  meta: ArtifactMeta | null = card.meta.card(),
  policy: Policy = AGENT_TOOL,
): Granted | Denied {
  const c = presented(caller);
  const a = admitted(card, c, caller, meta, policy);
  if (!a.ok || c === null) return a.ok ? err("not_found") : a;
  const no = refusalOf(a.level, c.proof, level, policy);
  return no === null ? a : err(no);
}

/**
 * The one guard of trash, restore, addMember and removeMember (item B11): the owner level (`forbidden` below it), the
 * Access caller (`not_found` for any other proof), then the member behind it, with `role` only that role
 * (`forbidden`). `trashed`: a member passes the trash (MEMBER_ONLY_TRASHED) or not (MEMBER_ONLY).
 */
export function memberOnly(
  card: Card,
  caller: Caller,
  meta: ArtifactMeta | null,
  trashed: "pass" | "refuse",
  role?: MemberSubject["role"],
): (Granted & { subject: MemberSubject }) | Denied {
  const a = need(card, caller, "owner", meta, trashed === "pass" ? MEMBER_ONLY_TRASHED : MEMBER_ONLY);
  if (!a.ok) return a;
  const m = memberOf(a.subject, role);
  return m === null ? err("forbidden") : { ...a, subject: m };
}

/** `docs.by` and `files.by`: the link's person, or the member's email; a follow carries its own. */
export function byOf(subject: Subject): string {
  if (subject.kind === "follow") return subject.by;
  return subject.kind === "link" ? subject.person : subject.email;
}

/**
 * B's side of a follow (4.11 item 5 step 5), after A vouched: the claims parse; this card exists, is not card A and
 * is not in the trash; the root link has not expired; no cut entry of the last FOLLOW_CUT_MS matches; `reach` is
 * set. Then the root's own member, when a member of this card, opens it at `owner` (as at `/open/<id>`); else the
 * edge's voucher (`publisher`: the member of A who added the edge) must be a member of this card (the delegation
 * rule), and the level is the lower of the root's level and the reach (an owner root counts as above `data`). Every
 * refusal is `not_found`, so the person learns nothing.
 */
function followAccess(card: Card, caller: unknown, meta: ArtifactMeta, now: number): Access {
  const no = err("not_found");
  const c = parseFollowClaims(caller);
  if (c === null || c.from === meta.id || meta.trashedAt !== null || meta.reach === null) return no;
  if (c.until !== null && c.until <= now) return no;
  if (card.follows.isCut(c.from, grantTag(grantFrom(c.root, c.rootId)), now)) return no;
  const base = { kind: "follow", from: c.from, root: c.root, rootId: c.rootId, person: c.person } as const;
  const own = c.member === null ? null : card.rows.email(c.member);
  const d = delegation(c.level, meta.reach, own, own === null ? card.rows.email(c.publisher) : null);
  if (d === null) return no;
  // `docs.by` and `files.by`: the root's own member's email, else the person (the voucher only carries the access).
  const by = own === null ? c.person : own.email;
  return { ok: true, level: d.level, person: c.person, subject: { ...base, level: d.level, mid: d.by.mid, by } };
}

export async function getMeta(
  card: Card,
  caller: Caller,
): Promise<Ok<{ meta: ArtifactMeta; access: Granted }> | Denied> {
  const meta = card.meta.card();
  const a = access(card, caller, meta, MEMBER_ADMIN);
  if (!a.ok || !meta) return a.ok ? err("not_found") : a;
  return { ok: true, meta, access: a };
}

export async function resolveAccess(card: Card, caller: Caller): Promise<Access> {
  return access(card, caller, card.meta.card());
}
