// Links between cards (ARCHITECTURE 4.11): this card as A vouches for a follow and fans its cuts out; as B it keeps
// the cuts that A sent. The rules (the cut keys, the delegation, the tags) come from domain/follow.ts.

import { isPlainObject } from "@kartka/proto/json";
import { isArtifactId, type ArtifactId } from "@kartka/proto/ids";
import { FOLLOW_CUT_MS, FOLLOW_FANOUT_CONCURRENCY, type FollowCut, type Vouch } from "../../contracts/artifact-rpc.ts";
import type { Err, Ok } from "../../contracts/fault.ts";
import { artifactStub } from "../../contracts/stubs.ts";
import { budgetKey, isGrantTag, type GrantTag } from "../../domain/caller.ts";
import { cutKey, cutMatches, followTag } from "../../domain/follow.ts";
import type { RootClaims } from "../../tokens/mac.ts";
import { access } from "./access.ts";
import type { Card, Host } from "./card.ts";
import { err } from "./input.ts";

export class Follows {
  // Follows that card A cut (4.11 item 9): `<A>` or `<A>:<root tag>` → when. In memory, FOLLOW_CUT_MS each.
  readonly #cuts = new Map<string, number>();
  // This card's fan-out calls still running in waitUntil (4.11 item 9); tests await them.
  readonly fanning = new Set<Promise<void>>();
  readonly #host: Host;

  constructor(host: Host) {
    this.#host = host;
  }

  /** A cut entry of the last FOLLOW_CUT_MS for card `from`, or for that root of it. Prunes old entries first. */
  isCut(from: ArtifactId, root: GrantTag, now: number): boolean {
    this.#prune(now);
    return cutMatches(this.#cuts, from, root);
  }

  cut(from: ArtifactId, root: GrantTag | undefined, now: number): void {
    this.#prune(now);
    this.#cuts.set(cutKey(from, root), now);
  }

  /**
   * `followCut(cut)` to each target, after the change is stored: in waitUntil, FOLLOW_FANOUT_CONCURRENCY calls at
   * once, one retry each. Best effort: B's live checks and the recheck after FOLLOW_RECHECK_MS cover a lost call.
   */
  fanOut(targets: readonly ArtifactId[], cut: FollowCut): void {
    if (targets.length === 0) return;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < targets.length) {
        const to = targets[next++] as ArtifactId;
        for (let attempt = 1; ; attempt++) {
          try {
            await artifactStub(this.#host.env.ARTIFACT, to).followCut(cut);
            break;
          } catch (e) {
            if (attempt >= 2) {
              console.error("follow cut failed", to, String(e));
              break;
            }
          }
        }
      }
    };
    const workers = Math.min(FOLLOW_FANOUT_CONCURRENCY, targets.length);
    const run = Promise.all(Array.from({ length: workers }, worker)).then(() => {});
    this.fanning.add(run);
    void run.finally(() => this.fanning.delete(run));
    this.#host.ctx.waitUntil(run);
  }

  #prune(now: number): void {
    for (const [k, at] of this.#cuts) if (now - at >= FOLLOW_CUT_MS) this.#cuts.delete(k);
  }
}

/** vouch's input: a root of kind link or owner, a card id, and `count` absent or true. */
function isVouchInput(root: unknown, to: unknown, opts: unknown): boolean {
  const kind: unknown = isPlainObject(root) ? root["kind"] : undefined;
  if ((kind !== "link" && kind !== "owner") || !isArtifactId(to)) return false;
  return opts === undefined || (isPlainObject(opts) && (opts["count"] === undefined || opts["count"] === true));
}

/**
 * This card is A; a person holds `root`, a link or owner token of A whose MAC the Worker checked, and asks for card
 * `to` (4.11 item 5 step 4). A exists and is not in the trash; the root passes A's own checks (`access`: not revoked
 * or expired, the owner token's member still a member); `to` is one of A's current edges; that edge's voucher is
 * still a member of A. The answer's `publisher` is that voucher. Every refusal is `not_found`. Reads only: no write,
 * no log. `count` (the routes that take a slot of A's link: data.json, the text view, the preview title, `/ws`): once
 * the root passes A's own checks, the vouch takes one call of A's strict count in the follow budget of the root
 * (`f:l:<linkId>` or `f:m:<mid>`, decision 114), whatever `to` is. So every follow through one link shares one 60 a
 * minute, apart from the link's own reads and its preview title; past it, `rate_limited`. The count is in memory:
 * still no storage write.
 */
export async function vouch(
  card: Card,
  root: RootClaims,
  to: ArtifactId,
  opts?: { count?: true },
): Promise<Ok<{ vouch: Vouch }> | Err<"not_found"> | Err<"rate_limited">> {
  const no = err("not_found");
  if (!isVouchInput(root, to, opts)) return no;
  const meta = card.meta.card();
  if (!meta || to === meta.id) return no;
  const a = access(card, root, meta);
  if (!a.ok) return no;
  const s = a.subject;
  if (s.kind !== "link" && s.kind !== "member") return no;
  // Right after the root's own checks, as the read routes count after the access checks: a revoked root takes no
  // call, and the answer past the limit does not depend on `to`.
  if (opts?.count === true && !card.pathRate.take(budgetKey(s, "follow"), card.now())) return err("rate_limited");
  // The edge's own voucher, never the last committer: another member's commit does not vouch for it (4.11 item 13).
  const email = card.meta.edges().find((e) => e.id === to)?.voucher ?? null;
  const voucher = email === null ? null : card.rows.email(email);
  if (voucher === null) return no;
  const publisher = voucher.email;
  if (s.kind === "link") {
    const until = card.rows.link(s.linkId)?.expiresAt ?? null;
    return {
      ok: true,
      vouch: { root: "link", rootId: s.linkId, level: s.level, person: s.person, publisher, member: null, until },
    };
  }
  return {
    ok: true,
    vouch: { root: "member", rootId: s.mid, level: "owner", person: s.person, publisher, member: s.email, until: null },
  };
}

/**
 * Card A's fan-out reached this card (4.11 item 9). `cut`: a cut entry for FOLLOW_CUT_MS, then `bye revoked` to the
 * matching follow sockets. `recheck`: close them with WS_CLOSE.recheck. Memory and sockets only: it writes no row.
 * A card that was purged or never existed has no follow socket.
 */
export async function followCut(card: Card, cut: FollowCut): Promise<void> {
  if (!isPlainObject(cut) || !isArtifactId(cut.from) || (cut.root !== undefined && !isGrantTag(cut.root))) return;
  const tag = followTag(cut.from, cut.root);
  if (cut.mode === "cut") {
    card.follows.cut(cut.from, cut.root, card.now());
    card.sockets.byeAll("revoked", tag);
  } else if (cut.mode === "recheck") {
    card.sockets.recheck(tag);
  }
}
