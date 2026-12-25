// The follow rules (ARCHITECTURE 4.11): how card B lets in a person who came through card A after A vouched, which
// tags B's follow sockets carry, and which cut entries refuse a follow. Pure: B's DO holds the rows, the cut entries
// and the sockets (do/artifact/).

import type { ArtifactId, MemberId } from "@kartka/proto/ids";
import type { Level } from "@kartka/proto/ws";
import type { Reach } from "../contracts/artifact-rpc.ts";
import { type Grant, type GrantTag, grantTag } from "./caller.ts";
import { minLevel } from "./levels.ts";

/**
 * The delegation rule (4.11 item 5 step 5). The root's own member, when a member of B, opens B at `owner` (as at
 * `/open/<id>`); else the edge's voucher (the member of A who added the edge), when a member of B, carries it at the
 * lower of the root's level and B's reach (an owner root counts as above `data`, so it gets the reach); else null.
 */
export function delegation<M>(
  rootLevel: Level,
  reach: Reach,
  own: M | null,
  voucher: M | null,
): { by: M; level: Level } | null {
  if (own !== null) return { by: own, level: "owner" };
  return voucher === null ? null : { by: voucher, level: minLevel(rootLevel, reach) };
}

/** A fan-out's tag: `f:<A>` (every follow from A) or `f:<A>:<root>` (the follows through one root of A). */
export function followTag(from: ArtifactId, root?: GrantTag): string {
  return root === undefined ? `f:${from}` : `f:${from}:${root}`;
}

/**
 * The four tags of a follow socket (4.11 item 8): `f` (every follow), `f:<A>` and `f:<A>:<root>` (A's fan-out), and
 * `m:<mid>` of B's member that carried the access, so B's own removeMember cuts it. Never an `l:` tag: B's links
 * are not its root.
 */
export function followSocketTags(from: ArtifactId, root: Grant, carrier: MemberId): string[] {
  return [FOLLOW_TAG, followTag(from), followTag(from, grantTag(root)), grantTag({ kind: "member", mid: carrier })];
}

/** The tag every follow socket carries: a change of B's reach rechecks them all. */
export const FOLLOW_TAG = "f";

/** A cut entry's key (4.11 item 9): `<A>` cuts every follow from A, `<A>:<root>` those through one root. */
export function cutKey(from: ArtifactId, root?: GrantTag): string {
  return root === undefined ? from : `${from}:${root}`;
}

/** Whether a fresh cut entry refuses a follow from A through `root`: one for all of A, or one for that root. */
export function cutMatches(cuts: ReadonlyMap<string, number>, from: ArtifactId, root: GrantTag): boolean {
  return cuts.has(cutKey(from)) || cuts.has(cutKey(from, root));
}
