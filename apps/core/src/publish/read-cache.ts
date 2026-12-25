// A stored file's bytes and text (ARCHITECTURE 7.1): kartka_read's text has inline base64 elided, and its Cache API
// copy is kept per (id, rev, path). kartka_publish and kartka_edit refuse new text that holds the elision marker, and
// prime the copy for the text files they wrote.

import type { ArtifactId, Revision } from "@kartka/proto/ids";
import { ORIGIN } from "@kartka/site/hosts";
import type { ArtifactMeta } from "../contracts/artifact-rpc.ts";
import type { Ok } from "../contracts/fault.ts";
import { assetKey } from "../contracts/r2-keys.ts";
import { refused, type Refused } from "./refusal.ts";

/**
 * `data:`, at most 100 characters of type and parameters, `;base64,`, then a run of more than 1,024 base64
 * characters (a smaller icon costs little). Only the run is replaced.
 */
const DATA_URI_RE = /data:[^,"'`\s]{0,100};base64,([A-Za-z0-9+/=]{1025,})/g;

/**
 * The bracket part of what kartka_read puts in place of an elided run. Text that holds it is refused by
 * kartka_publish and kartka_edit. The ellipsis is left out on purpose: an agent may retype it as "..." or drop it.
 */
export const ELISION_MARKER_RE = /\[\d+ KB elided\]/;

/** The text with every long inline base64 run replaced by `…[<n> KB elided]` (n: decoded size, at least 1). */
export function elide(text: string): string {
  return text.replace(DATA_URI_RE, (m: string, run: string) => {
    const kb = Math.max(1, Math.round((run.length * 3) / 4096));
    return `${m.slice(0, m.length - run.length)}…[${kb} KB elided]`;
  });
}

/**
 * Cache API key of a file's elided text: an id, rev and path name immutable bytes. The text also depends on elide(),
 * so the key carries its format version: bump READ_CACHE_FORMAT whenever elide() or the marker changes.
 */
const READ_CACHE_FORMAT = "v1";
export function readCacheKey(id: ArtifactId, rev: Revision, path: string): string {
  return `${ORIGIN.shell}/__read/${READ_CACHE_FORMAT}/${id}/${rev}/${encodeURIComponent(path)}`;
}

const decoder = new TextDecoder();

/** A stored text file as kartka_read shows it: UTF-8, a leading BOM dropped, bad bytes as U+FFFD. */
export function decodeText(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

/**
 * After a publish or edit: the elided text of a text file it wrote, put in the cache in the background, so the
 * agent's next kartka_read or find of the new version is a hit (7.1). Decoded from the stored bytes, as on a miss.
 */
export function primeRead(
  cache: Cache,
  defer: (work: Promise<unknown>) => void,
  id: ArtifactId,
  rev: Revision,
  path: string,
  bytes: Uint8Array,
): void {
  cacheText(cache, readCacheKey(id, rev, path), elide(decodeText(bytes)), defer);
}

/** Puts a file's text in the cache for one day, in the background; a failing cache is ignored. */
function cacheText(cache: Cache, key: string, text: string, defer: (work: Promise<unknown>) => void): void {
  const entry = new Response(text, {
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "max-age=86400" },
  });
  defer(cache.put(key, entry).catch(() => {}));
}

/**
 * A file's text from the Cache API or from `load` (R2, decode, then elide unless raw); a miss is put back in the
 * background for one day. A failing cache is a miss. Call it only after the access check.
 */
export async function readCached(
  cache: Cache,
  key: string,
  load: () => Promise<string>,
  defer: (work: Promise<unknown>) => void,
): Promise<string> {
  const hit = await cache.match(key).catch(() => undefined);
  if (hit !== undefined) return hit.text();
  const text = await load();
  cacheText(cache, key, text, defer);
  return text;
}

/** Reads one published file's bytes from R2: `not_found` when they are gone (a commit replaced the version). */
export async function readAsset(
  bucket: R2Bucket,
  meta: ArtifactMeta,
  path: string,
): Promise<Ok<{ bytes: Uint8Array }> | Refused> {
  const obj = await bucket.get(assetKey(meta.id, meta.rev, path));
  if (!obj) return refused("not_found", { path, reason: "file missing from storage; read it again" });
  return { ok: true, bytes: new Uint8Array(await obj.arrayBuffer()) };
}
