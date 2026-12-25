// The extract cache (ARCHITECTURE 9.10 step 6): the Cache API entry of each id, rev and EXTRACT_VERSION, filled from
// R2 on a miss.

import type { ArtifactId, Revision } from "@kartka/proto/ids";
import { ORIGIN } from "@kartka/site/hosts";
import { ASSET_ENTRY, assetKey } from "../../contracts/r2-keys.ts";
import { extractView } from "./index.ts";
import { EXTRACT_VERSION, type Extract } from "./model.ts";

export type ExtractStore = {
  cache: Cache; // caches.default in the Worker
  bucket: R2Bucket; // env.BUCKET
  waitUntil(p: Promise<unknown>): void;
};

/** `https://<shell host>/__extract/<id>/<rev>/<EXTRACT_VERSION>`; never a served path. */
export function extractCacheKey(id: ArtifactId, rev: Revision): string {
  return `${ORIGIN.shell}/__extract/${id}/${rev}/${EXTRACT_VERSION}`;
}

function isExtract(x: unknown): x is Extract {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Partial<Extract>;
  return (
    e.v === EXTRACT_VERSION &&
    typeof e.title === "string" &&
    typeof e.description === "string" &&
    Array.isArray(e.lines) &&
    typeof e.lineTotal === "number" &&
    typeof e.notes === "string" &&
    Array.isArray(e.islands) &&
    Array.isArray(e.skipped)
  );
}

/** The cache entry; null on a miss or when its JSON is not an Extract of this version. */
export async function readExtract(store: ExtractStore, id: ArtifactId, rev: Revision): Promise<Extract | null> {
  try {
    const res = await store.cache.match(extractCacheKey(id, rev));
    if (!res) return null;
    const x: unknown = await res.json();
    return isExtract(x) ? x : null;
  } catch {
    return null;
  }
}

/**
 * Seconds an entry may live: 30 days, as the image proxy. The key never goes stale (rev is immutable), so only
 * eviction or a new rev or EXTRACT_VERSION ends an entry. An entry of a replaced version is never read again.
 */
const EXTRACT_TTL_S = 30 * 24 * 60 * 60;

/** Puts the entry with max-age=EXTRACT_TTL_S, through waitUntil. Never throws. */
export function writeExtract(store: ExtractStore, id: ArtifactId, rev: Revision, x: Extract): void {
  try {
    const res = new Response(JSON.stringify(x), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${EXTRACT_TTL_S}` },
    });
    store.waitUntil(store.cache.put(extractCacheKey(id, rev), res).catch(() => undefined));
  } catch {
    // The cache is an optimisation: a failed put only costs a later R2 read.
  }
}

/**
 * Cache, else one R2 read of a/<id>/<rev>/index.html, extract and write. Null when R2 has no such object. A
 * cache error counts as a miss; an R2 or extract error throws.
 */
export async function loadExtract(store: ExtractStore, id: ArtifactId, rev: Revision): Promise<Extract | null> {
  const hit = await readExtract(store, id, rev);
  if (hit) return hit;
  const obj = await store.bucket.get(assetKey(id, rev, ASSET_ENTRY));
  if (!obj) return null;
  const x = await extractView(obj.body);
  writeExtract(store, id, rev, x);
  return x;
}
