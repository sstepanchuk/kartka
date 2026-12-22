// `GET|HEAD /<id>/<token>/data.json` (ARCHITECTURE 8, 9.4): read-only JSON for agents and scripts without MCP.
// Link and owner tokens only. GET changes nothing; the DO only logs the open.

import { artifactStub, HTTP_STATUS, type DataJsonOptions } from "@kartka/core/contracts";
import { verifyPathToken } from "@kartka/core/tokens";
import { isCollectionPath, isDocPath } from "@kartka/proto/guards";
import { isArtifactId } from "@kartka/proto/ids";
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
  const claims = await verifyPathToken(env.K_LINK, id, token);
  // Same answer as a wrong path: a guessed token learns nothing.
  if (!claims) return text(404, "Not found");
  const query = parseDataJsonQuery(new URL(request.url).searchParams);
  if (query === null) return json(400, { error: "invalid" }, head);

  let res: Awaited<ReturnType<ReturnType<typeof artifactStub>["dataJson"]>>;
  try {
    res = await artifactStub(env.ARTIFACT, id).dataJson(claims, { ...query, country: countryOf(request) });
  } catch {
    return json(502, { error: "unavailable" }, head);
  }
  if (!res.ok) return json(HTTP_STATUS[res.error], { error: res.error }, head);
  return json(200, res.body, head);
}
