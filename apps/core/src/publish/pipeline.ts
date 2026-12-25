// Publishing agent files (ARCHITECTURE 9.3): kartka_publish (it only creates) and kartka_edit (edits, or replace:
// true for a whole new file set) share one pipeline. Validate, clean and
// scan everything first, write one revision under a fresh prefix, then one DO call commits it. A failed or lost
// commit deletes the written prefix, and a successful one deletes the previous revision in the background, so R2
// keeps only the live version. Each step returns its refusal (refusal.ts): the uploads a refused publish leased are
// given back, unless the commit's outcome is unknown.
//
// A version's files come from four sources: inline `text` or `base64` (in memory, at most 2 MB each), `upload` (a
// staged agent upload, 9.8) and `keep` (the file at the same path in base_version). Uploaded and kept media are
// copied R2 to R2 by streaming and never held whole; only files that are not media (at most 2 MB each) are read,
// because the secret scan and the image list need their text. Every object this pipeline writes carries
// CLEANED_META; a kept object without it predates the media cleaner, so it is read and cleaned once, one at a time,
// before it is written again (ARCHITECTURE 15).
//
// A new or changed index.html also gets the agent view feedback (ARCHITECTURE 7): one extract pass during the
// checks, where `{{` in the notes refuses, and the warnings after the commit. They never fail the publish.
//
// Links between cards (ARCHITECTURE 4.11, 9.11): every commit sends the version's edges, one regex pass over its
// text files, and the reach meta of a new or changed index.html. With agent_view, the first edges that the publisher
// vouches for are checked after the commit (unknown_card, not_yours, not_reachable).

import { UPLOAD_BYTES_PER_DAY_MAX, UPLOAD_FILES_PER_DAY_MAX } from "@kartka/proto/data";
import { newArtifactId, newRevision, type ArtifactId, type Revision } from "@kartka/proto/ids";
import { type ArtifactMeta, type MemberCaller, type Reach } from "../contracts/artifact-rpc.ts";
import type { Ok } from "../contracts/fault.ts";
import { ASSET_ENTRY, ASSET_MAX_BYTES, assetPrefix, VERSION_MAX_BYTES, type Manifest } from "../contracts/r2-keys.ts";
import type { PublishDeps } from "../deps.ts";
import { scanEdges } from "../domain/edges.ts";
import type { VersionText } from "../images/types.ts";
import { logFailure } from "../lib/log.ts";
import { deletePrefix } from "../lib/r2.ts";
import { type PublishExtract } from "../view/extract/model.ts";
import { notesTemplateError, type AgentViewField } from "../view/feedback.ts";
import { agentViewField, extractEntry, linkChecks } from "./feedback.ts";
import {
  checkBaseVersion,
  checkDataImages,
  checkTitle,
  elidedRefusal,
  isBinaryType,
  isTextType,
  NON_MEDIA_VERSION_MAX_BYTES,
  PUBLISH_FILE_MAX_BYTES,
  scanFile,
  secretsRefusal,
  type PreparedFile,
} from "./inputs.ts";
import { decodeText, primeRead } from "./read-cache.ts";
import { refused, type Refused } from "./refusal.ts";
import type { SecretFinding } from "./secrets.ts";
import { baseMeta, claimUploads, releaseUploads, resolveSources, type Leased } from "./sources.ts";
import { COPY_CONCURRENCY, commitOrDelete, inPool, readSmall, writeVersion } from "./write.ts";

export type PublishResult = {
  id: ArtifactId;
  title: string;
  version: number;
  rev: Revision;
  manifest: Manifest;
  /**
   * Only when index.html is new or changed, its extract did not throw, and it has something to say: warnings, or
   * the preview of a create or of a much changed page part (ARCHITECTURE 7).
   */
  agentView?: AgentViewField;
};

/** `{path, keep: true}` in kartka_publish, which only creates: there is no base_version to keep a file from. */
const KEEP_ON_CREATE = "keep: true works only in kartka_edit with replace: true (it keeps the file of base_version)";

export type Target =
  | { kind: "new"; title: string }
  | {
      kind: "replace";
      id: ArtifactId;
      baseVersion: number;
      title?: string | undefined;
      /** The live meta at baseVersion (baseMeta), when the caller read it already. */
      base?: ArtifactMeta | undefined;
      /** The base text of index.html on a kartka_edit with edits to it: the previous extract on a cache miss. */
      baseEntry?: string | undefined;
    };

const GB = 1024 ** 3;

/** A commit refused for the day's upload ceiling (10.2 item 8): which ceiling, and when it resets. */
function artifactCeiling(): Refused {
  return refused("rate_limited", {
    scope: "artifact",
    reason:
      `this artifact takes at most ${UPLOAD_BYTES_PER_DAY_MAX / GB} GB or ${UPLOAD_FILES_PER_DAY_MAX} uploaded ` +
      "files per UTC day, people's uploads included; it resets at 00:00 UTC",
  });
}

/** The pipeline of ARCHITECTURE 9.3 for a prepared file list (prepareFiles), shared by publish and edit. */
export async function publishVersion(
  deps: PublishDeps,
  caller: MemberCaller,
  target: Target,
  files: readonly PreparedFile[],
): Promise<Ok<PublishResult> | Refused> {
  const named =
    target.kind === "new" ? checkTitle(target.title) : target.title === undefined ? null : checkTitle(target.title);
  if (named !== null && !named.ok) return named;
  const title = named?.title;
  if (target.kind === "replace") {
    const bad = checkBaseVersion(target.baseVersion);
    if (bad !== null) return bad;
  }
  const id = target.kind === "new" ? newArtifactId() : target.id;
  const rev = newRevision(target.kind === "new" ? 1 : target.baseVersion + 1);

  // 1. Sources: the base manifest for kept files, the staged uploads for upload ids.
  const keeps = files.filter((f) => f.source === "keep");
  let base: ArtifactMeta | undefined;
  if (keeps.length > 0) {
    if (target.kind === "new") return refused("invalid", { path: keeps[0]?.path, reason: KEEP_ON_CREATE });
    const got =
      target.base === undefined
        ? await baseMeta(deps, caller, id, target.baseVersion)
        : { ok: true as const, meta: target.base };
    if (!got.ok) return got;
    base = got.meta;
  }
  const leased = await claimUploads(deps, caller, files, id, rev);
  if (!leased.ok) return leased;

  // A failure before the commit gives the leased uploads back at once. When the commit's outcome is unknown (it, or
  // the cleanup after it, threw), the lease is left to expire, so an upload is never both live and free.
  let written: Ok<Written> | Refused;
  try {
    written = await writeFiles(deps, caller, target, id, rev, files, leased, base);
  } catch (e) {
    await releaseUploads(deps, caller, leased.ids, rev);
    throw e;
  }
  if (!written.ok) {
    await releaseUploads(deps, caller, leased.ids, rev);
    return written;
  }
  const committed = await commitWritten(deps, caller, target, id, rev, title, written, leased);
  if (!committed.ok) {
    await releaseUploads(deps, caller, leased.ids, rev);
    return committed;
  }
  const result: Ok<PublishResult> = { ok: true, ...committed.result };

  // The files this call wrote are what the agent reads or searches next: their kartka_read text goes in the cache.
  for (const f of files)
    if (f.source === "inline" && isTextType(f.type))
      primeRead(deps.cache, deps.defer, result.id, result.rev, f.path, f.bytes);

  // 6. Single use, after the answer (7.1). A failure leaves them `stored` (leased until the lease ends); a second
  // use would only copy them again.
  if (leased.ids.length > 0) {
    deps.defer(
      deps
        .space(caller.email)
        .uploadsUse(leased.ids)
        .catch((e: unknown) => logFailure("publish: marking uploads used failed", e)),
    );
  }
  const { next } = written;
  if (next !== null) {
    const baseEntry = target.kind === "replace" ? target.baseEntry : undefined;
    // The link checks start first: their DO requests run while the feedback is built.
    const checks = committed.vouched.length > 0 ? linkChecks(deps, caller, committed.vouched) : null;
    const fb = await agentViewField(
      deps,
      caller,
      next,
      { id, rev, created: target.kind === "new", previousRev: committed.previousRev, baseEntry },
      checks,
    );
    if (fb !== undefined) result.agentView = fb;
  }
  return result;
}

/** A version written under its prefix and not yet committed. */
type Written = {
  manifest: Manifest;
  /** The version's edges (4.11 item 1), and the reach of a new or changed index.html (item 2). */
  linkInput: { links: ArtifactId[]; reach?: Reach | null };
  /** The agent view (ARCHITECTURE 7): the extract of a new or changed index.html; null when there is none. */
  next: PublishExtract | null;
  uploadedBytes: number;
};

/** Steps 1 to 4 after the claim: the version's files resolved and checked, read back where their text is needed, written. */
async function writeFiles(
  deps: PublishDeps,
  caller: MemberCaller,
  target: Target,
  id: ArtifactId,
  rev: Revision,
  files: readonly PreparedFile[],
  leased: Leased,
  base: ArtifactMeta | undefined,
): Promise<Ok<Written> | Refused> {
  const resolved = resolveSources(deps, caller, id, files, leased, base);
  if (!resolved.ok) return resolved;
  const { version, uploadedBytes } = resolved;

  // Whether index.html is new or changed, told before the read-back below gives kept text files their text. A kept
  // index.html is unchanged; a sent one is unchanged only when the base manifest is known and has its sha256.
  const known = base ?? (target.kind === "replace" ? target.base : undefined);
  const entry = version.find((f) => f.path === ASSET_ENTRY);
  const entryChanged =
    entry !== undefined &&
    files.find((f) => f.path === ASSET_ENTRY)?.source !== "keep" &&
    (known === undefined || known.manifest.find((m) => m.path === ASSET_ENTRY)?.sha256 !== entry.sha256);

  // 2. Checks (7): per file and per version, before any R2 read.
  let total = 0;
  let nonMedia = 0;
  for (const f of version) {
    const media = isBinaryType(f.type);
    const max = media ? ASSET_MAX_BYTES : PUBLISH_FILE_MAX_BYTES;
    if (f.size > max) return refused("too_large", { path: f.path, size: f.size, max });
    total += f.size;
    if (!media) nonMedia += f.size;
  }
  if (nonMedia > NON_MEDIA_VERSION_MAX_BYTES) {
    return refused("too_large", {
      reason: `at most ${NON_MEDIA_VERSION_MAX_BYTES} bytes of files that are not media per version`,
    });
  }
  if (total > VERSION_MAX_BYTES)
    return refused("too_large", { reason: `at most ${VERSION_MAX_BYTES} bytes per version` });

  // Files that are not media are read once (at most 2 MB each): uploaded ones for the secret scan and the
  // data:image check, kept text files for the image list. Their bytes are then put, not copied.
  const findings: SecretFinding[] = [];
  const unread = await inPool(version, COPY_CONCURRENCY, async (f) => {
    const src = f.source;
    if (src.kind !== "copy" || isBinaryType(f.type)) return null;
    const fromUpload = !src.kept;
    if (!fromUpload && !isTextType(f.type)) return null;
    const got = await readSmall(deps.bucket, src.key, src.missing);
    if (!got.ok) return got;
    f.source = { kind: "bytes", bytes: got.bytes };
    f.text = isTextType(f.type) ? decodeText(got.bytes) : null;
    if (!fromUpload) return null;
    scanFile(f.path, f.type, f.text, got.bytes, findings);
    return f.text === null ? null : (elidedRefusal(f.path, f.text) ?? checkDataImages(f.path, f.text, deps.clean));
  });
  const found = unread ?? secretsRefusal(findings);
  if (found !== null) return found;

  // The agent view extract of a new or changed index.html (ARCHITECTURE 7). `{{` in its notes refuses here,
  // before any R2 write; everything else only warns, after the commit.
  let next: PublishExtract | null = null;
  if (entry !== undefined && entryChanged && entry.text !== null) {
    next = await extractEntry(deps, entry.text);
    const why = next === null ? null : notesTemplateError(next);
    if (why !== null) return refused("invalid", { path: ASSET_ENTRY, reason: why });
  }

  // 3. The version's extra objects (the image list, 9.9) from every text file, in manifest order.
  const texts: VersionText[] = version.flatMap((f) =>
    f.text === null || !isTextType(f.type) ? [] : [{ path: f.path, type: f.type, text: f.text }],
  );
  const extras = deps.versionExtras(texts);
  // The edges (4.11 item 1) from the same texts: every text file of the version, kept ones included. The reach
  // (4.11 item 2) only with a new or changed index.html: null when its extract threw (fail closed); else not sent,
  // and the DO keeps the stored value.
  const linkInput: Written["linkInput"] = { links: scanEdges(texts, id) };
  if (entry !== undefined && entryChanged) linkInput.reach = next?.reach ?? null;

  // 4. Write. The manifest is built after it: a kept file cleaned on the way has a new size.
  const unwritten = await writeVersion(deps.bucket, id, rev, version, extras, deps.clean);
  if (unwritten !== null) return unwritten;
  const manifest: Manifest = version.map((f) => ({ path: f.path, size: f.size, type: f.type, sha256: f.sha256 }));
  return { ok: true, manifest, linkInput, next, uploadedBytes };
}

/**
 * 5. The commit: 1 DO request. A refusal deletes the written prefix (commitOrDelete); a throw is an unknown outcome
 * and passes on. A replace deletes the previous revision in the background. `vouched`: the new version's edges that
 * the publisher vouches for (4.11 item 3), for the link checks after the commit: every edge of a new card; on a
 * commit, the DO's. An edge that another member added keeps that member as its voucher, so a check as this
 * publisher would tell nothing true about it.
 */
async function commitWritten(
  deps: PublishDeps,
  caller: MemberCaller,
  target: Target,
  id: ArtifactId,
  rev: Revision,
  title: string | undefined,
  written: Written,
  leased: Leased,
): Promise<Ok<{ result: PublishResult; previousRev: Revision | null; vouched: ArtifactId[] }> | Refused> {
  const { manifest, linkInput } = written;
  const uploaded =
    leased.ids.length > 0 ? { uploaded: { files: leased.ids.length, bytes: written.uploadedBytes } } : {};
  if (target.kind === "new") {
    const res = await commitOrDelete(deps, id, rev, caller, () =>
      deps
        .artifact(id)
        .create({ id, title: title as string, author: caller.email, rev, manifest, ...uploaded, ...linkInput }),
    );
    if (!res.ok) return res.error === "rate_limited" ? artifactCeiling() : refused(res.error);
    const result = { id, title: res.meta.title, version: res.meta.version, rev, manifest: res.meta.manifest };
    return { ok: true, result, previousRev: null, vouched: linkInput.links };
  }
  const input = {
    baseVersion: target.baseVersion,
    rev,
    manifest,
    ...(title === undefined ? {} : { title }),
    ...uploaded,
    ...linkInput,
  };
  const res = await commitOrDelete(deps, id, rev, caller, () => deps.artifact(id).commitVersion(caller, input));
  if (!res.ok) {
    if (res.error === "conflict")
      return refused("conflict", { version: res.version, base_version: target.baseVersion });
    if (res.error === "rate_limited") return artifactCeiling();
    return refused(res.error);
  }
  deps.defer(deletePrefix(deps.bucket, assetPrefix(id, res.previousRev)));
  const result = { id, title: res.meta.title, version: res.meta.version, rev, manifest: res.meta.manifest };
  return { ok: true, result, previousRev: res.previousRev, vouched: res.vouched };
}

/** First publish: a new id, version 1, the caller as author. 1 DO request (the Space row is written by the DO). */
export async function publishNew(
  deps: PublishDeps,
  author: MemberCaller,
  title: string,
  files: readonly PreparedFile[],
): Promise<Ok<PublishResult> | Refused> {
  return publishVersion(deps, author, { kind: "new", title }, files);
}

/**
 * Replaces every file of an existing artifact: kartka_edit with `replace: true` (decision 117; kartka_publish with a
 * ref before it). `conflict` carries the current version.
 */
export async function publishReplace(
  deps: PublishDeps,
  caller: MemberCaller,
  id: ArtifactId,
  baseVersion: number,
  files: readonly PreparedFile[],
  title?: string,
): Promise<Ok<PublishResult> | Refused> {
  return publishVersion(deps, caller, { kind: "replace", id, baseVersion, title }, files);
}
