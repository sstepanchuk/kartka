// `GET|HEAD /<id>/<token>/data.json` (ARCHITECTURE 8, 9.4): read-only JSON for agents and scripts without MCP.
// Link and owner tokens, and follow tokens `<A>~<root>` (4.11). GET changes nothing; the DO only logs the open. Each
// request takes one slot of the link's rate limit (9.10 step 10): the binding here, then the DO's strict count. A
// follow takes both of A's link: the binding here, the strict count in A's vouch.

import { RETRY_AFTER_S, takeSlot } from "../agent/limit.ts";
import { artifactStub, HTTP_STATUS, type DataJsonOptions } from "../contracts.ts";
import { verifyPathToken } from "../tokens.ts";
import { isCollectionPath, isDocPath } from "@kartka/proto/guards";
import { isArtifactId, type ArtifactId } from "@kartka/proto/ids";
import { followRoot, isFollowToken, vouchFollow } from "./follow.ts";
import { countryOf, json, text } from "./http.ts";

const SINCE_RE = /^(?:0|[1-9][0-9]{0,15})$/;

/** `?collection=`, `?since=` and `?after=` (next page, of a feed too), each at most once; null when one is malformed. */
export function parseDataJsonQuery(params: URLSearchParams): Omit<DataJsonOptions, "country"> | null {
  const collections = params.getAll("collection");
  const sinces = params.getAll("since");
  const afters = params.getAll("after");
  if (collections.length > 1 || sinces.length > 1 || afters.length > 1) return null;
  const out: Omit<DataJsonOptions, "country"> = {};
  const collection = collections[0];
  if (collection !== undefined) {
    if (!isCollectionPath(collection)) return null;
    out.collection = collection;
  }
  const since = sinces[0];
  if (since !== undefined) {
    if (!SINCE_RE.test(since) || !Number.isSafeInteger(Number(since))) return null;
    out.since = Number(since);
  }
  const after = afters[0];
  if (after !== undefined) {
    if (!isDocPath(after)) return null;
    out.after = after;
  }
  return out;
}

export async function handleDataJson(request: Request, env: Env, id: string, token: string): Promise<Response> {
  const head = request.method === "HEAD";
  if (request.method !== "GET" && !head) return text(405, "Method not allowed");
  if (!isArtifactId(id)) return text(404, "Not found");
  if (isFollowToken(token)) return followDataJson(request, env, id, token, head);
  const claims = await verifyPathToken(env.K_LINK, id, token);
  // Same answer as a wrong path: a guessed token learns nothing.
  if (!claims) return text(404, "Not found");
  // After the HMAC, so a bad token takes no slot; before the DO, so a refused request costs no DO request.
  if (!(await takeSlot(env, id, claims))) return limited(head);
  const query = parseDataJsonQuery(new URL(request.url).searchParams);
  if (query === null) return json(400, { error: "invalid" }, head);

  let res: Awaited<ReturnType<ReturnType<typeof artifactStub>["dataJson"]>>;
  try {
    res = await artifactStub(env.ARTIFACT, id).dataJson(claims, { ...query, country: countryOf(request) });
  } catch {
    return json(502, { error: "unavailable" }, head);
  }
  if (!res.ok) return res.error === "rate_limited" ? limited(head) : json(HTTP_STATUS[res.error], { error: res.error }, head);
  return json(200, res.body, head);
}

/** 429 `{"error": "rate_limited"}` with `Retry-After`: from the binding and from the DO's strict count alike. */
function limited(head: boolean): Response {
  const res = json(HTTP_STATUS.rate_limited, { error: "rate_limited" }, head);
  res.headers.set("Retry-After", String(RETRY_AFTER_S));
  return res;
}

/**
 * data.json through card A (4.11 item 7). The same order as for a link: the MAC (for A), the slot (of A's link),
 * the query, then A's vouch (with A's strict count) and B's `dataJson`. A bad token answers as one; every refusal by
 * A or B is the same 404 `{"error": "not_found"}`, never 410.
 */
async function followDataJson(request: Request, env: Env, id: ArtifactId, token: string, head: boolean): Promise<Response> {
  const r = await followRoot(env, id, token, { slot: true });
  if (!r.ok && r.why === "bad") return text(404, "Not found");
  if (!r.ok) return limited(head);
  const query = parseDataJsonQuery(new URL(request.url).searchParams);
  if (query === null) return json(400, { error: "invalid" }, head);
  const f = await vouchFollow(env, id, r, true);
  if (!f.ok) {
    if (f.why === "rate_limited") return limited(head);
    return f.why === "unavailable" ? json(502, { error: "unavailable" }, head) : json(404, { error: "not_found" }, head);
  }
  let res: Awaited<ReturnType<ReturnType<typeof artifactStub>["dataJson"]>>;
  try {
    res = await artifactStub(env.ARTIFACT, id).dataJson(f.claims, { ...query, country: countryOf(request) });
  } catch {
    return json(502, { error: "unavailable" }, head);
  }
  if (!res.ok) {
    if (res.error === "rate_limited") return limited(head);
    return res.error === "invalid" ? json(400, { error: "invalid" }, head) : json(404, { error: "not_found" }, head);
  }
  return json(200, res.body, head);
}
