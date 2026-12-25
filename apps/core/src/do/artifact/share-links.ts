// The card's share links (decisions 120 and 122): create, list, revoke and extend, at the owner level and by Access
// only (domain/policy.ts MEMBER_ONLY). The rows' reads are rows.ts; their writes are here.

import { isNonNegativeInt } from "@kartka/proto/guards";
import { isPlainObject } from "@kartka/proto/json";
import { isLinkId, newLinkId, type LinkId } from "@kartka/proto/ids";
import {
  PERSON_BAD_RE,
  PERSON_MAX,
  SHARE_LINKS_ENDED_KEPT,
  SHARE_LINKS_WORKING_MAX,
  type LinkLevel,
} from "@kartka/proto/share";
import {
  LINK_EXPIRES_SLACK_MS,
  type LinkRow,
  type MemberCaller,
  type MemberRow,
} from "../../contracts/artifact-rpc.ts";
import { EXTEND_REASON_OF } from "../../contracts/compat.ts";
import type { Denied, Err, ExtendRefused, ExtendWhy, Invalid, Ok } from "../../contracts/fault.ts";
import { grantTag } from "../../domain/caller.ts";
import { MEMBER_ONLY } from "../../domain/policy.ts";
import { EXPIRES_IN_MAX_S, isExtendStep, type ExtendInput } from "../../domain/sharing.ts";
import { need } from "./access.ts";
import type { Card } from "./card.ts";
import { err, isText } from "./input.ts";
import { attachmentOf } from "./sockets/state.ts";

type LinkInput = { person: string; level: LinkLevel; expiresAt: number | null };

/**
 * Who may call a link method (decision 120, domain/policy.ts MEMBER_ONLY): the owner level, and only as the Access
 * caller (MCP, the share panel's request); an owner token and a member's view session reach no link, `not_found`,
 * with nothing read or written. Null: the caller passes.
 */
function linkCaller(card: Card, caller: MemberCaller): Denied | null {
  const a = need(card, caller, "owner", undefined, MEMBER_ONLY);
  return a.ok ? null : a;
}

/** An extend that does not fit the link's row: its `why`, and for one release the same words as `reason` (compat.ts). */
function extendRefused(field: ExtendRefused["field"], why: ExtendWhy): ExtendRefused {
  return { ok: false, error: "invalid", field, why, reason: EXTEND_REASON_OF[why] };
}

/**
 * createLink's input, at `now`. The person check of domain/sharing.ts again, for MCP and the panel alike (decision
 * 120): no control, line break, bidi or zero-width format character, and no lone surrogate. So is the 366-day bound.
 */
function isLinkInput(input: unknown, now: number): input is LinkInput {
  if (!isPlainObject(input)) return false;
  const { person, level, expiresAt } = input;
  if (!isText(person, PERSON_MAX) || PERSON_BAD_RE.test(person) || !person.isWellFormed()) return false;
  if (level !== "view" && level !== "data") return false;
  const latest = now + EXPIRES_IN_MAX_S * 1000 + LINK_EXPIRES_SLACK_MS;
  return expiresAt === null || (isNonNegativeInt(expiresAt) && expiresAt > now && expiresAt <= latest);
}

/** extendLink's input: `by` a step or null (null only with `fromNow` false). */
function isExtendInput(input: unknown): input is ExtendInput {
  if (!isPlainObject(input) || typeof input["fromNow"] !== "boolean") return false;
  const { by, fromNow } = input;
  if (by !== null && !isExtendStep(by)) return false;
  return !(fromNow && by === null);
}

export async function createLink(
  card: Card,
  caller: MemberCaller,
  input: LinkInput,
): Promise<Ok<{ link: LinkRow }> | Denied | Invalid | Err<"too_large">> {
  const no = linkCaller(card, caller);
  if (no) return no;
  const now = card.now();
  if (!isLinkInput(input, now)) return err("invalid");
  const { person, level, expiresAt } = input;
  const sql = card.sql;
  // From here to the insert there is no await: the count, the prune and the insert are one synchronous run.
  const working = sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM links WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
      now,
    )
    .one().n;
  if (working >= SHARE_LINKS_WORKING_MAX) return err("too_large");
  // Ended rows past the newest SHARE_LINKS_ENDED_KEPT go, newest by the end (the earlier of revoked_at and
  // expires_at), then id, as domain/sharing.ts endedFirst sorts them. So a loop of creates and revokes cannot grow
  // the table without bound, and ended rows never stop a new link. A link revoked a moment ago is the newest ended
  // row, so a repeat revoke still finds it (4.11 item 9). A pruned link's token answers not_found.
  sql.exec(
    "DELETE FROM links WHERE id IN (SELECT id FROM links WHERE revoked_at IS NOT NULL OR (expires_at IS NOT NULL AND expires_at <= ?) " +
      "ORDER BY MIN(COALESCE(revoked_at, expires_at), COALESCE(expires_at, revoked_at)) DESC, id DESC LIMIT -1 OFFSET ?)",
    now,
    SHARE_LINKS_ENDED_KEPT,
  );
  const link: LinkRow = { id: newLinkId(), person: person.trim(), level, expiresAt, revokedAt: null, createdAt: now };
  sql.exec(
    "INSERT INTO links (id, person, level, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
    link.id,
    link.person,
    link.level,
    link.expiresAt,
    link.createdAt,
  );
  return { ok: true, link };
}

export async function listLinks(
  card: Card,
  caller: MemberCaller,
): Promise<Ok<{ links: LinkRow[]; members: MemberRow[] }> | Denied> {
  const no = linkCaller(card, caller);
  if (no) return no;
  return { ok: true, links: card.rows.links(), members: card.rows.members() };
}

export async function revokeLink(
  card: Card,
  caller: MemberCaller,
  linkId: LinkId,
): Promise<Ok<{ link: LinkRow }> | Denied> {
  const no = linkCaller(card, caller);
  if (no) return no;
  const before = isLinkId(linkId) ? card.rows.link(linkId) : null;
  if (!before) return err("not_found");
  if (before.revokedAt === null) {
    card.sql.exec("UPDATE links SET revoked_at = ? WHERE id = ?", card.now(), linkId);
  }
  const tag = grantTag({ kind: "link", linkId });
  card.sockets.byeAll("revoked", tag);
  // Also on a repeat, so calling again repairs a fan-out that failed (4.11 item 9).
  const meta = card.meta.card();
  if (meta) card.follows.fanOut(card.meta.edgeIds(), { from: meta.id, root: tag, mode: "cut" });
  return { ok: true, link: card.rows.link(linkId) as LinkRow };
}

/**
 * The share panel's extend (decision 122). From the read to the write there is no await, so a revoke runs wholly
 * before or after it: after a revoke the link is not working, and the extend is `not_found`. The link token holds
 * no end (4.2), so the row is the only authority; the sockets' `until` is a copy, set here again.
 */
export async function extendLink(
  card: Card,
  caller: MemberCaller,
  linkId: LinkId,
  input: ExtendInput,
): Promise<Ok<{ link: LinkRow }> | Denied | Invalid | ExtendRefused> {
  const no = linkCaller(card, caller);
  if (no) return no;
  if (!isExtendInput(input)) return err("invalid");
  const { by, fromNow } = input;
  const now = card.now();
  const l = isLinkId(linkId) ? card.rows.link(linkId) : null;
  // Unknown, revoked or expired: one answer, as a revoke of an unknown id. An extend never revives a link.
  if (!l || l.revokedAt !== null || (l.expiresAt !== null && l.expiresAt <= now)) return err("not_found");
  let end: number | null = null;
  if (by !== null) {
    // "Add an end" counts from now and only for a link with no end; "+N days" counts from the link's end.
    if (fromNow !== (l.expiresAt === null)) return extendRefused("from", "from_now_only");
    end = (l.expiresAt ?? now) + by * 1000;
    if (end > now + EXPIRES_IN_MAX_S * 1000) return extendRefused("expires_in", "extend_far");
  }
  if (end === l.expiresAt) return { ok: true, link: l };
  card.sql.exec("UPDATE links SET expires_at = ? WHERE id = ? AND revoked_at IS NULL", end, l.id);
  // The link's own sockets (its tabs and chat cards) check `until` on each message and push: give them the new end.
  const tag = grantTag({ kind: "link", linkId: l.id });
  for (const ws of card.ctx.getWebSockets(tag)) {
    const a = attachmentOf(ws);
    if (a === null || a.kind !== "link" || a.id !== l.id) continue;
    a.until = end;
    try {
      ws.serializeAttachment(a);
    } catch {
      // Already closed.
    }
  }
  // A follow socket on another card holds the end that A vouched for when it opened: it opens again and asks anew.
  const meta = card.meta.card();
  if (meta) card.follows.fanOut(card.meta.edgeIds(), { from: meta.id, root: tag, mode: "recheck" });
  return { ok: true, link: { ...l, expiresAt: end } };
}
