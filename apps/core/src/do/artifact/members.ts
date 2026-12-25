// The card's members (ARCHITECTURE 4.6): the author adds and removes editors by email; an editor may leave.

import { isPlainObject } from "@kartka/proto/json";
import { newMemberId } from "@kartka/proto/ids";
import { isEmail, MEMBERS_MAX, type MemberCaller, type MemberRow } from "../../contracts/artifact-rpc.ts";
import type { Denied, Err, Invalid, Ok } from "../../contracts/fault.ts";
import { grantTag } from "../../domain/caller.ts";
import { memberOnly } from "./access.ts";
import type { Card } from "./card.ts";
import { err } from "./input.ts";
import { spaceEntry } from "./space-sync.ts";

export async function getMemberByEmail(card: Card, email: string): Promise<MemberRow | null> {
  return typeof email === "string" ? card.rows.email(email.trim().toLowerCase()) : null;
}

export async function addMember(
  card: Card,
  caller: MemberCaller,
  email: string,
): Promise<Ok<{ member: MemberRow; added: boolean; members: MemberRow[] }> | Denied | Invalid | Err<"too_large">> {
  const meta = card.meta.card();
  // Author only, through Access only (item B11); not on a card in the trash.
  const a = memberOnly(card, caller, meta, "refuse", "author");
  if (!a.ok) return a;
  if (!meta) return err("not_found");
  if (!isEmail(email)) return err("invalid");
  let member = card.rows.email(email);
  const added = member === null;
  if (member === null) {
    if (card.rows.members().length >= MEMBERS_MAX) return err("too_large");
    member = { email, mid: newMemberId(), role: "editor", addedAt: card.now() };
    card.rows.addMember(member);
  }
  const members = card.rows.members();
  // Also for an existing member, so calling again repairs a Space row the background sync missed.
  const entry = spaceEntry(meta, member.role);
  card.space.sync(meta.id, () => [card.space.of(email).upsert(entry)]);
  return { ok: true, member, added, members };
}

export async function removeMember(
  card: Card,
  caller: MemberCaller,
  email: string,
): Promise<Ok<{ removed: boolean; left: boolean; members?: MemberRow[] }> | Denied | Invalid> {
  if (!isEmail(email)) return err("invalid");
  const meta = card.meta.card();
  // Through Access only (item B11); a member passes the trash, so an editor can still leave it.
  const a = memberOnly(card, caller, meta, "pass");
  if (!a.ok || !meta) {
    // Someone removing their own email who is no longer a member: a leave whose Space call failed left a stale row,
    // so remove it again. The answer is the same as for any non-member.
    const self =
      isPlainObject(caller) && typeof caller.email === "string" && caller.email.trim().toLowerCase() === email;
    if (meta && self) card.space.sync(meta.id, () => [card.space.of(email).remove(meta.id)]);
    return a.ok ? err("not_found") : a;
  }
  const m = a.subject;
  const self = m.email === email;
  // The author removes others; an editor removes only themselves; nobody removes the author.
  if (self === (m.role === "author")) return err("forbidden");
  const target = card.rows.email(email);
  if (target?.role === "author") return err("forbidden");
  const edges = card.meta.edges();
  if (target !== null) {
    // Row and sockets in one synchronous run: no request of this member is served after the delete.
    card.sql.exec("DELETE FROM members WHERE email = ?", email);
    const tag = grantTag({ kind: "member", mid: target.mid });
    card.sockets.byeAll("revoked", tag);
    // The member's own follows end on the other targets. A repeat cannot send this cut again, because the mid is
    // gone; the recheck at 12 hours bounds a lost call (4.11 item 9).
    const rest = edges.filter((e) => e.voucher !== email).map((e) => e.id);
    card.follows.fanOut(rest, { from: meta.id, root: tag, mode: "cut" });
  }
  // Every follow ends on the edges that the member vouched for: they no longer have a voucher who is a member.
  // Also on a repeat by the author, so calling again repairs a fan-out that failed (4.11 item 9).
  const theirs = edges.filter((e) => e.voucher === email).map((e) => e.id);
  card.follows.fanOut(theirs, { from: meta.id, mode: "cut" });
  const members = self ? undefined : card.rows.members();
  // Also when it was no member, so calling again repairs a Space row the background sync left.
  card.space.sync(meta.id, () => [card.space.of(email).remove(meta.id)]);
  return { ok: true, removed: target !== null, left: self, ...(members !== undefined ? { members } : {}) };
}
