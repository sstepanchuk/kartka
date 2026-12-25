// The people-route pipeline (U2; ARCHITECTURE 9.4, 9.10 step 10, 4.11 items 5 and 7): for every route of table.ts,
// in this order, each step cheaper than the next: the upgrade (a socket), the method, the id, the token, the query
// (parsed, no I/O), the proof (the grammar, the kind and the MAC: CPU only), the slot (the binding: no DO), the
// query's verdict, A's vouch for a follow (one DO request, before this card's DO is touched), the DO, the answer. A
// follow is one branch of the proof; every other step is the same for every proof, and so is every answer. Only
// then a route asks the card, with claims built from verified tokens and A's answer, never from the request. Never
// log a token or a URL.

import { splitFollowToken, tokenShape } from "@kartka/proto/address";
import { isArtifactId, type ArtifactId } from "@kartka/proto/ids";
import type { FollowClaims } from "../../contracts/artifact-rpc.ts";
import type { Err, Ok } from "../../contracts/fault.ts";
import type { EdgeDeps } from "../../deps.ts";
import { grantOf, type Grant } from "../../domain/caller.ts";
import { disclose, PERSON_ROUTE } from "../../domain/policy.ts";
import {
  type LinkClaims,
  type OwnerClaims,
  type RootClaims,
  verifyFollowToken,
  verifyLinkToken,
  verifyOwnerToken,
  verifyViewToken,
  type ViewClaims,
} from "../../tokens/mac.ts";
import { type AnswerKind, type Outcome, type Refused, refusal } from "./answers.ts";
import { json } from "../../edge/answer.ts";
import { type HeaderSet, withProfile } from "../../edge/headers.ts";
import type { CallContext, LateFollow, PeopleProof, PeopleRoute, Success } from "./table.ts";

/** A follow's root, checked for card A (steps 1 and 2 of 4.11 item 5). */
type Root = { readonly from: ArtifactId; readonly root: RootClaims };

/** A token that passed the route's proof: its claims, or a follow's root still to vouch. */
type Proven =
  | { readonly proof: "link"; readonly claims: LinkClaims }
  | { readonly proof: "owner"; readonly claims: OwnerClaims }
  | { readonly proof: "view"; readonly claims: ViewClaims }
  | { readonly proof: "follow"; readonly root: Root };

type Failed = "bad_token" | "bad_session" | "stale_token";

/**
 * The proof of `token` on `route` for card `id`, by the token's shape (proto address.ts tokenShape): only a proof the
 * route takes is checked, and a follow from a path takes a link root only (item B2). A failure is `bad_token` for a
 * token that may stand in an address, `bad_session` for any other, and `stale_token` for an owner token (or a
 * follow's owner root of card A) of a route that takes one, whose MAC holds and whose exp passed, when its member may
 * hear why (decision 119, disclose): "Session ended", also when the phone's clock is behind (now = 0 checks the MAC
 * alone). The root of a follow is judged as itself, the owner token that ended.
 */
async function prove<P extends PeopleProof>(
  deps: EdgeDeps,
  route: { readonly carrier: "path" | "header"; readonly proofs: { readonly [K in P]: unknown } },
  id: ArtifactId,
  token: string,
): Promise<Proven | Failed> {
  const takes = (p: PeopleProof): boolean => Object.hasOwn(route.proofs, p);
  const stale = async (card: string, owner: string): Promise<Failed> => {
    const ended = await verifyOwnerToken(deps.keys.link, card, owner, 0);
    return ended !== null && disclose({ proof: "owner", grant: grantOf(ended) }, PERSON_ROUTE)
      ? "stale_token"
      : "bad_token";
  };
  switch (tokenShape(token)) {
    case "link": {
      const claims = takes("link") ? await verifyLinkToken(deps.keys.link, id, token) : null;
      return claims === null ? "bad_token" : { proof: "link", claims };
    }
    case "owner": {
      if (!takes("owner")) return "bad_token";
      const claims = await verifyOwnerToken(deps.keys.link, id, token);
      return claims === null ? stale(id, token) : { proof: "owner", claims };
    }
    case "view": {
      const claims = takes("view") ? await verifyViewToken(deps.keys.view, id, token) : null;
      return claims === null ? "bad_session" : { proof: "view", claims };
    }
    case "follow": {
      const parts = splitFollowToken(token);
      if (!takes("follow") || parts === null || (route.carrier === "path" && parts.rootKind === "owner"))
        return "bad_token";
      const v = await verifyFollowToken(deps.keys.link, id, token);
      if (v !== null) return { proof: "follow", root: v };
      return parts.rootKind === "owner" && parts.from !== id ? stale(parts.from, parts.root) : "bad_token";
    }
    default:
      return "bad_session";
  }
}

/**
 * A vouches for card `b` (4.11 item 5 step 4): every refusal is `not_found`, a throw `unavailable`. `count` (a route
 * whose follow took a slot): A's strict count takes one call in the follow budget of the root too, and past it the
 * answer is `rate_limited`. The claims are built field by field, so they hold exactly the keys B checks
 * (contracts/forward.ts parseFollowClaims).
 */
async function vouch(
  deps: EdgeDeps,
  b: ArtifactId,
  r: Root,
  count: boolean,
): Promise<Ok<{ claims: FollowClaims }> | Err<"not_found" | "rate_limited" | "unavailable">> {
  let res: Awaited<ReturnType<ReturnType<EdgeDeps["artifact"]>["vouch"]>>;
  try {
    res = await deps.artifact(r.from).vouch(r.root, b, count ? { count: true } : undefined);
  } catch {
    return { ok: false, error: "unavailable" };
  }
  if (!res.ok) return { ok: false, error: res.error === "rate_limited" ? "rate_limited" : "not_found" };
  const v = res.vouch;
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
  return { ok: true, claims };
}

/** Who takes the proof's slot, and in which budget: a follow's is A's (decision 114). Null: the route takes none. */
function slotOf(
  route: { readonly proofs: object },
  id: ArtifactId,
  p: Proven,
): { id: ArtifactId; grant: Grant; budget: NonNullable<PeopleSlot> } | null {
  const budget = (route.proofs as Readonly<Record<string, PeopleSlot>>)[p.proof] ?? null;
  if (budget === null) return null;
  if (p.proof === "follow") return { id: p.root.from, grant: grantOf(p.root.root), budget };
  if (p.proof === "view") return null;
  return { id, grant: grantOf(p.claims), budget };
}

type PeopleSlot = Parameters<EdgeDeps["slot"]>[2] | null;

/**
 * The success of each answer kind as a Response: JSON, text and a socket's answer with the route's profile (a 101
 * passes untouched), a page as it is.
 */
function answer(kind: AnswerKind, s: Success[AnswerKind], head: boolean, profile: HeaderSet | null): Response {
  if (kind === "json") return withProfile(json(200, (s as Success["json"]).body, head), profile ?? {});
  if (kind === "text") {
    const t = s as Success["text"];
    return new Response(head ? null : t.text, { status: 200, headers: { ...profile, "Content-Type": t.type } });
  }
  return kind === "page" ? (s as Success["page"]).page : withProfile((s as Success["upgrade"]).response, profile ?? {});
}

/**
 * A call's I/O: its answer, or `unavailable` when it threw (a DO, R2 or the cache did not answer). Only the I/O goes
 * in, so a bug elsewhere in a call still reaches the shell host's backstop (a 500), never a 502.
 */
export async function reach<T>(io: () => Promise<T>): Promise<T | Err<"unavailable">> {
  try {
    return await io();
  } catch {
    return { ok: false, error: "unavailable" };
  }
}

/**
 * One request to `route` for card `id` with `token` (null: the route's carrier held none). A bad id or token answers as
 * a dead link would with the same query (decision 119): `query` for a bad query, else the bad-token answer; it takes
 * no slot and reaches no DO. A real token takes its slot before its query is judged, and the DO is asked only after
 * both. A HEAD on a route that takes one has no body; on any other it is a method the route refuses, with its line.
 */
export async function servePeople<K extends AnswerKind, P extends PeopleProof, Q, V extends "first" | "late">(
  route: PeopleRoute<K, P, Q, V>,
  request: Request,
  deps: EdgeDeps,
  id: string,
  token: string | null,
): Promise<Response> {
  const head = request.method === "HEAD" && route.methods.includes("HEAD");
  const no = (o: Outcome, reason?: string): Promise<Response> =>
    refusal(route.answers, o, request, deps, route.profile, head, reason);
  if (route.kind === "upgrade" && request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return no("upgrade");
  if (!route.methods.includes(request.method)) return no("method");
  if (!isArtifactId(id)) return no("bad_id");
  if (token === null) return no("no_token");
  const query = route.parseQuery(new URL(request.url).searchParams);
  const p = await prove(deps, route, id, token);
  if (typeof p === "string") return no(query === null ? "query" : p);
  if (head && route.head !== undefined) return answer(route.kind, await route.head(deps, request), true, route.profile);
  // After the MAC, so a bad token takes no slot; before the DO, so a refused request costs no DO request.
  const slot = slotOf(route, id, p);
  if (slot !== null && !(await deps.slot(slot.id, slot.grant, slot.budget))) return no("slot");
  if (query === null) return no("query");
  let caller: unknown;
  if (p.proof !== "follow") caller = p.claims;
  else if (route.vouch === "late") {
    const late: LateFollow = { kind: "follow_root", from: p.root.from, vouch: () => vouch(deps, id, p.root, false) };
    caller = late;
  } else {
    const f = await vouch(deps, id, p.root, slot !== null);
    if (!f.ok) return no(f.error);
    caller = f.claims;
  }
  // The caller is of a proof the route takes (prove), in the form its vouch gives.
  const c = { deps, request, id, token, caller, query } as CallContext<P, Q, V>;
  const res: Ok<Success[K]> | Refused = await route.call(c);
  return res.ok ? answer(route.kind, res, head, route.profile) : no(res.error, res.reason);
}
