// A follow on the shell host's routes (ARCHITECTURE 4.11 items 5 and 7): card B opened through card A with the follow
// token `<A>~<root>` in B's path. The order is fixed, and each step is cheaper than the next:
//   1. the grammar and A ≠ B, and 2. the root's MAC for A (and an owner root's exp): CPU only;
//   3. one slot of A's link (`<A>:l:<linkId>` or `<A>:m:<mid>`), on the routes that take slots: no DO;
//   4. A's DO vouches (`vouch(root, B)`): one DO request, and B's DO is never touched before it. On the routes that
//      take a slot, a vouch that passes also takes one call of A's strict count of that link (9.10 step 10).
// Only then a route asks B, with the FollowClaims built here from A's answer and never from the request. Every
// refusal by A or B is the same answer on its route, so a follow tells nothing about B. Never log a token or a URL.

import type { ArtifactId } from "@kartka/proto/ids";
import { WS_CLOSE, WS_SUBPROTOCOL, type ServerMessage } from "@kartka/proto/ws";
import { takeSlot } from "../agent/limit.ts";
import { artifactStub, type FollowClaims } from "../contracts.ts";
import { BYE_CLOSE_REASON } from "../do/artifact.ts";
import { FOLLOW_SEP, verifyFollowToken, type PathClaims } from "../tokens.ts";

/** Why a follow did not pass: "bad" answers as a bad token; "refused" is one answer for every reason after it. */
export type FollowFailure = "bad" | "rate_limited" | "refused" | "unavailable";

export type FollowRoot = { ok: true; from: ArtifactId; root: PathClaims } | { ok: false; why: "bad" | "rate_limited" };

export type FollowResult =
  | { ok: true; from: ArtifactId; root: PathClaims; claims: FollowClaims }
  | { ok: false; why: FollowFailure };

/**
 * Whether a token takes the follow branch of a route: it holds `~`, which no other token does. A token with `~` that
 * fails the grammar then fails as "bad" there, never as an old kind.
 */
export function isFollowToken(token: string): boolean {
  return token.includes(FOLLOW_SEP);
}

/** Steps 1 to 3: the grammar, A ≠ B, the root's MAC for A, and one slot of A's link when `slot`. No DO request. */
export async function followRoot(env: Env, b: ArtifactId, token: string, opts: { slot: boolean }): Promise<FollowRoot> {
  const v = await verifyFollowToken(env.K_LINK, b, token);
  if (v === null) return { ok: false, why: "bad" };
  // The slot is A's: every follow through one link shares that link's limit with its own reads (9.10 step 10).
  if (opts.slot && !(await takeSlot(env, v.from, v.root))) return { ok: false, why: "rate_limited" };
  return { ok: true, from: v.from, root: v.root };
}

/**
 * Step 4: A vouches for B. "refused" for every reason; "unavailable" when A's DO threw. `count` (the routes that took
 * a slot in step 3): A's strict count of the link takes one call too, and past it the answer is "rate_limited".
 */
export async function vouchFollow(
  env: Env,
  b: ArtifactId,
  r: { from: ArtifactId; root: PathClaims },
  count: boolean,
): Promise<FollowResult> {
  let res: Awaited<ReturnType<ReturnType<typeof artifactStub>["vouch"]>>;
  try {
    res = await artifactStub(env.ARTIFACT, r.from).vouch(r.root, b, count ? { count: true } : undefined);
  } catch {
    return { ok: false, why: "unavailable" };
  }
  if (!res.ok) return { ok: false, why: res.error === "rate_limited" ? "rate_limited" : "refused" };
  const v = res.vouch;
  // Field by field, so the claims hold exactly the keys B checks (do/artifact.ts parseFollowClaims).
  const claims: FollowClaims = {
    kind: "follow",
    from: r.from,
    root: v.root,
    rootId: v.rootId,
    level: v.level,
    person: v.person,
    publisher: v.publisher,
    member: v.member,
    until: v.until,
  };
  return { ok: true, from: r.from, root: r.root, claims };
}

/** Steps 1 to 4 (4.11 item 5): the follow's claims for B, or why not. */
export async function followAccess(env: Env, b: ArtifactId, token: string, opts: { slot: boolean }): Promise<FollowResult> {
  const r = await followRoot(env, b, token, opts);
  return r.ok ? vouchFollow(env, b, r, opts.slot) : r;
}

/**
 * `/ws` refused by A (4.11 item 7): the Worker accepts a socket pair itself and answers exactly as B's DO answers a
 * refused follow, `bye revoked` and close 4000 with the same reason, so the shell shows "revoked" and does not
 * reconnect, and the two refusals cannot be told apart.
 */
export function refusedFollowSocket(): Response {
  const pair = new WebSocketPair();
  const client = pair[0];
  const server = pair[1];
  server.accept();
  const bye: ServerMessage = { t: "bye", reason: "revoked" };
  server.send(JSON.stringify(bye));
  server.close(WS_CLOSE.bye, BYE_CLOSE_REASON);
  return new Response(null, { status: 101, webSocket: client, headers: { "Sec-WebSocket-Protocol": WS_SUBPROTOCOL } });
}
