// What a socket carries across hibernation (ARCHITECTURE 5.4): the SocketAttachment, the stored form of a socket's
// grant (U1's frozen adapter, domain/caller.ts). The runtime keeps it under these field names through a deploy, so the
// names and their meanings never change (test/do/compat-sockets.test.ts pins them). It is read as it was written, not
// parsed: a shape that is not one of these is handled as before.

import type { ArtifactId } from "@kartka/proto/ids";
import type { Level } from "@kartka/proto/ws";
import { FOLLOW_RECHECK_MS, type Subject } from "../../../contracts/artifact-rpc.ts";
import { grantFrom, grantParts, type Caller } from "../../../domain/caller.ts";

/** What every accepted socket carries across hibernation (ARCHITECTURE 5.4). */
export type SocketAttachment = {
  /** `follow`: opened through another card (4.11 item 8). */
  kind: "link" | "member" | "follow";
  /** linkId or mid; for a follow, the id of the root (A's linkId or mid). */
  id: string;
  level: Level;
  person: string;
  /** Stored in `docs.by`: the link's person or the member's email. */
  by: string;
  /** The link's `expires_at` (epoch ms), checked on every message; null = never. */
  until: number | null;
  /** Random per socket: identity that survives hibernation, for "everyone but the sender". */
  sid: string;
  /** `hello` arrived: only then is the socket served and pushed to; a second one closes it (one welcome per socket). */
  hello?: boolean;
  /**
   * Page-write rows of this socket not yet in the `page_rows` row of `counters`, and their UTC day (survives
   * hibernation).
   */
  pend?: number;
  pd?: number;
  /** A follow only: the card it came through, the kind of that card's token, and when A must vouch again (ms). */
  from?: ArtifactId;
  root?: "link" | "member";
  recheckAt?: number;
};

/** The socket's attachment: null when it has none, it was cleared (closing for good), or it cannot be read. */
export function attachmentOf(ws: WebSocket): SocketAttachment | null {
  try {
    return ws.deserializeAttachment() as SocketAttachment | null;
  } catch {
    return null;
  }
}

/**
 * The attachment of a direct socket (a link, a member's owner token, a view session of either), from the grant its
 * access gave: the grant's kind and id (grantParts), the level and person of the welcome, `docs.by`, and the link's
 * end (`until`, null for a member).
 */
export function directAttachment(
  s: Extract<Subject, { kind: "link" | "member" }>,
  level: Level,
  person: string,
  by: string,
  until: number | null,
): SocketAttachment {
  return { ...grantParts(s), level, person, by, until, sid: crypto.randomUUID() };
}

/**
 * The attachment of a follow socket (4.11 item 8): the root's id and kind, card A, `until` from A's link, and
 * `recheckAt`, when A must vouch again.
 */
export function followAttachment(
  s: Extract<Subject, { kind: "follow" }>,
  level: Level,
  until: number | null,
  now: number,
): SocketAttachment {
  return {
    kind: "follow",
    id: s.rootId,
    level,
    person: s.person,
    by: s.by,
    until,
    sid: crypto.randomUUID(),
    from: s.from,
    root: s.root,
    recheckAt: now + FOLLOW_RECHECK_MS,
  };
}

/**
 * A socket's caller from its attachment. The attachment keeps no proof: a link's view session answers as its link
 * under every policy, and a member's view session as an owner token.
 */
export function socketCaller(a: SocketAttachment): Caller {
  if (a.kind === "follow") return { proof: "follow", grant: a.root === undefined ? null : grantFrom(a.root, a.id) };
  return { proof: a.kind === "link" ? "link" : "owner", grant: grantFrom(a.kind, a.id) };
}
