// Writing a version (ARCHITECTURE 9.3 steps 4 and 5): every file under a fresh R2 prefix, a few copies at a time,
// media copied by streaming; then the commit, which deletes the prefix when it is refused or known not to be live.
// A source that is gone, or a kept photo the cleaner cannot check, is a refusal; a throw is R2's or the DO's.

import type { ArtifactId, Revision } from "@kartka/proto/ids";
import type { Caller } from "../contracts/artifact-rpc.ts";
import { assetKey, assetPrefix } from "../contracts/r2-keys.ts";
import type { PublishDeps } from "../deps.ts";
import { sha256Hex } from "../lib/bytes.ts";
import { deletePrefix } from "../lib/r2.ts";
import type { Ok } from "../contracts/fault.ts";
import type { MediaCleaner } from "../media/index.ts";
import { refused, type Refused } from "./refusal.ts";

/**
 * R2 copies in flight at once. A `put` holds one of the Worker's six connections that wait for headers until R2
 * answers, so 4 leaves room for the next copy's `get` and for the DO calls (9.3 step 4).
 */
export const COPY_CONCURRENCY = 4;
/** customMetadata key on every object the pipeline writes: its media went through the cleaner. */
export const CLEANED_META = "cleaned";

// Whether `rev` is the artifact's live revision after a commit call threw: true, false, or null when unknown.
async function revIsLive(deps: PublishDeps, id: ArtifactId, rev: Revision, caller: Caller): Promise<boolean | null> {
  try {
    const got = await deps.artifact(id).getMeta(caller);
    if (got.ok) return got.meta.rev === rev;
    return got.error === "not_found" ? false : null;
  } catch {
    return null;
  }
}

/** Where a file's bytes come from when the version is written. */
type Source =
  | { kind: "bytes"; bytes: Uint8Array }
  /**
   * An R2 object copied by streaming; `missing` is the failure when it is gone. `kept`: a file of base_version,
   * which may predate the media cleaner (CLEANED_META).
   */
  | { kind: "copy"; key: string; missing: () => Promise<Refused>; kept: boolean };

/** One file of the new version, resolved: its manifest entry and where its bytes come from. */
export type VersionFile = {
  path: string;
  type: string;
  size: number;
  sha256: string;
  text: string | null;
  source: Source;
};

/** One object's bytes, for a file that is not media (at most PUBLISH_FILE_MAX_BYTES). */
export async function readSmall(
  bucket: R2Bucket,
  key: string,
  missing: () => Promise<Refused>,
): Promise<Ok<{ bytes: Uint8Array }> | Refused> {
  const obj = await bucket.get(key);
  if (!obj) return missing();
  return { ok: true, bytes: new Uint8Array(await obj.arrayBuffer()) };
}

/** Runs one job at a time, in call order; a failed job does not stop the next. */
function serial(): <T>(work: () => Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(work: () => Promise<T>): Promise<T> => {
    const run = tail.then(work, work);
    tail = run.catch(() => {});
    return run;
  };
}

/** What copyObject needs to clean a kept object that predates the cleaner. */
type Reclean = { clean: MediaCleaner; one: ReturnType<typeof serial> };

/**
 * Copies one object by streaming, never holding it whole: R2 needs a known length, and FixedLengthStream carries
 * it. The put and the pipe are awaited together; the source body is cancelled on every failure. A kept object
 * without CLEANED_META is read whole instead, cleaned and put (one at a time: it may be 25 MB, and its cleaned copy
 * as much again), and `f` gets the cleaned size and sha256 for the manifest.
 */
async function copyObject(
  bucket: R2Bucket,
  from: string,
  to: string,
  f: VersionFile,
  src: Source & { kind: "copy" },
  reclean: Reclean,
): Promise<Refused | null> {
  const obj = await bucket.get(from);
  if (!obj) return src.missing();
  if (obj.size !== f.size) {
    await obj.body.cancel().catch(() => {});
    return src.missing();
  }
  const meta = (sha256: string) => ({
    httpMetadata: { contentType: f.type },
    customMetadata: { sha256, [CLEANED_META]: "1" },
  });
  if (src.kept && obj.customMetadata?.[CLEANED_META] !== "1") {
    await obj.body.cancel().catch(() => {});
    return reclean.one(async () => {
      const again = await bucket.get(from);
      if (!again) return src.missing();
      const bytes = new Uint8Array(await again.arrayBuffer());
      const out = reclean.clean(bytes, f.type);
      if (!out.ok) {
        return refused("unsupported_media", {
          path: f.path,
          reason: `this file was published before photos were cleaned and cannot be checked now: ${out.reason} Replace or delete it.`,
        });
      }
      if (out.bytes !== bytes) {
        f.size = out.bytes.byteLength;
        f.sha256 = await sha256Hex(out.bytes);
      }
      await bucket.put(to, out.bytes, meta(f.sha256));
      return null;
    });
  }
  const { readable, writable } = new FixedLengthStream(f.size);
  try {
    await Promise.all([obj.body.pipeTo(writable), bucket.put(to, readable, meta(f.sha256))]);
  } catch (e) {
    await obj.body.cancel().catch(() => {});
    throw e;
  }
  return null;
}

/**
 * Runs `work` over `items`, at most `limit` at a time. The first refusal or throw starts no more items; every
 * started one is awaited, then that refusal is returned or that error thrown.
 */
export async function inPool<T>(
  items: readonly T[],
  limit: number,
  work: (item: T) => Promise<Refused | null>,
): Promise<Refused | null> {
  let next = 0;
  let failure: { refused: Refused } | { e: unknown } | null = null;
  const runner = async (): Promise<void> => {
    while (failure === null && next < items.length) {
      const item = items[next++] as T;
      try {
        const refusal = await work(item);
        if (refusal !== null) failure ??= { refused: refusal };
      } catch (e) {
        failure ??= { e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  const first = failure as { refused: Refused } | { e: unknown } | null;
  if (first === null) return null;
  if ("refused" in first) return first.refused;
  throw first.e;
}

/** Every file and extra under the new prefix; on any failure the prefix is deleted and the refusal or error passes on. */
export async function writeVersion(
  bucket: R2Bucket,
  id: ArtifactId,
  rev: Revision,
  files: readonly VersionFile[],
  extras: readonly { name: string; body: string; contentType: string }[],
  clean: MediaCleaner,
): Promise<Refused | null> {
  type Job = () => Promise<Refused | null>;
  const reclean: Reclean = { clean, one: serial() };
  const jobs: Job[] = [
    ...files.map((f): Job => {
      const to = assetKey(id, rev, f.path);
      const src = f.source;
      if (src.kind === "copy") return () => copyObject(bucket, src.key, to, f, src, reclean);
      return async () => {
        await bucket.put(to, src.bytes, {
          httpMetadata: { contentType: f.type },
          customMetadata: { sha256: f.sha256, [CLEANED_META]: "1" },
        });
        return null;
      };
    }),
    ...extras.map(
      (x): Job =>
        async () => {
          await bucket.put(`${assetPrefix(id, rev)}${x.name}`, x.body, {
            httpMetadata: { contentType: x.contentType },
          });
          return null;
        },
    ),
  ];
  let refusal: Refused | null;
  try {
    refusal = await inPool(jobs, COPY_CONCURRENCY, (job) => job());
  } catch (e) {
    await deletePrefix(bucket, assetPrefix(id, rev));
    throw e;
  }
  if (refusal !== null) await deletePrefix(bucket, assetPrefix(id, rev));
  return refusal;
}

/**
 * Commits after the version is written. A refused commit (`ok: false`) deletes the prefix. A thrown commit may still
 * have committed (the DO commits before it syncs Spaces), so the prefix is deleted only once it is known not to be
 * live; when that cannot be told, the files stay (an orphan prefix is cheaper than a live page without files).
 */
export async function commitOrDelete<T extends { ok: boolean }>(
  deps: PublishDeps,
  id: ArtifactId,
  rev: Revision,
  caller: Caller,
  commit: () => Promise<T>,
): Promise<T> {
  const prefix = assetPrefix(id, rev);
  let res: T;
  try {
    res = await commit();
  } catch (e) {
    if ((await revIsLive(deps, id, rev, caller)) === false) await deletePrefix(deps.bucket, prefix);
    throw e;
  }
  if (!res.ok) await deletePrefix(deps.bucket, prefix);
  return res;
}
