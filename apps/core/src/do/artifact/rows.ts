// The card's link and member rows (ARCHITECTURE 5.2: the `links` and `members` tables): their SQL and codecs, and the
// rows the access check reads (domain/policy.ts Rows). The writes that only one RPC group makes stay in that group
// (share-links.ts for the links); a member row is written by create and by addMember, so it is written here.

import type { LinkId, MemberId } from "@kartka/proto/ids";
import type { LinkLevel } from "@kartka/proto/share";
import type { LinkRow, MemberRole, MemberRow } from "../../contracts/artifact-rpc.ts";
import type { Rows } from "../../domain/policy.ts";
import type { Tables } from "./card.ts";

type LinkSql = {
  id: string;
  person: string;
  level: string;
  expires_at: number | null;
  revoked_at: number | null;
  created_at: number;
};
type MemberSql = { email: string; mid: string; role: string; added_at: number };

const LINK_COLS = "SELECT id, person, level, expires_at, revoked_at, created_at FROM links";
const MEMBER_COLS = "SELECT email, mid, role, added_at FROM members";

function toLink(r: LinkSql): LinkRow {
  return {
    id: r.id as LinkId,
    person: r.person,
    level: r.level as LinkLevel,
    expiresAt: r.expires_at,
    revokedAt: r.revoked_at,
    createdAt: r.created_at,
  };
}

function toMember(r: MemberSql): MemberRow {
  return { email: r.email, mid: r.mid as MemberId, role: r.role as MemberRole, addedAt: r.added_at };
}

export class CardRows implements Rows {
  readonly #tables: Tables;

  constructor(tables: Tables) {
    this.#tables = tables;
  }

  link(id: string): LinkRow | null {
    const r = this.#tables.sql.exec<LinkSql>(`${LINK_COLS} WHERE id = ?`, id).toArray()[0];
    return r ? toLink(r) : null;
  }

  /** Every link row, oldest first (the share panel's list). */
  links(): LinkRow[] {
    return this.#tables.sql.exec<LinkSql>(`${LINK_COLS} ORDER BY created_at, id`).toArray().map(toLink);
  }

  members(): MemberRow[] {
    return this.#tables.sql.exec<MemberSql>(`${MEMBER_COLS} ORDER BY added_at, email`).toArray().map(toMember);
  }

  /** A member by email (lowercase, trimmed). A purged or never-created card has none (no table is read). */
  email(email: string): MemberRow | null {
    if (this.#tables.gone || this.#tables.blank) return null;
    const r = this.#tables.sql.exec<MemberSql>(`${MEMBER_COLS} WHERE email = ?`, email).toArray()[0];
    return r ? toMember(r) : null;
  }

  // Members are a handful of rows, so a scan beats a secondary index (one change = one row written).
  /** A member by mid (an owner token, a member's view session). A purged or never-created card has none. */
  member(mid: string): MemberRow | null {
    if (this.#tables.gone || this.#tables.blank) return null;
    const r = this.#tables.sql.exec<MemberSql>(`${MEMBER_COLS} WHERE mid = ?`, mid).toArray()[0];
    return r ? toMember(r) : null;
  }

  addMember(m: MemberRow): void {
    this.#tables.sql.exec(
      "INSERT INTO members (email, mid, role, added_at) VALUES (?, ?, ?, ?)",
      m.email,
      m.mid,
      m.role,
      m.addedAt,
    );
  }
}
