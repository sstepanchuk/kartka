// Where a version's files come from (ARCHITECTURE 9.3 step 1): inline bytes, a staged agent upload (9.8), leased
// to this publish by the claim and given back by the release, or the file of base_version that `keep` names (its
// live meta, and the failure for one that is gone from R2).

import type { ArtifactId, Revision } from "@kartka/proto/ids";
import type { ArtifactMeta, MemberCaller } from "../contracts/artifact-rpc.ts";
import type { Ok } from "../contracts/fault.ts";
import { assetKey } from "../contracts/r2-keys.ts";
import type { StagedUpload } from "../contracts/space-rpc.ts";
import type { PublishDeps } from "../deps.ts";
import { logFailure } from "../lib/log.ts";
import type { UploadId } from "../lib/upload-token.ts";
import type { PreparedFile } from "./inputs.ts";
import { refused, type Refused } from "./refusal.ts";
import type { VersionFile } from "./write.ts";

/** The live meta for an owner-level change of `baseVersion`: `conflict` when it is stale. 1 DO request. */
export async function baseMeta(
  deps: PublishDeps,
  caller: MemberCaller,
  id: ArtifactId,
  baseVersion: number,
): Promise<Ok<{ meta: ArtifactMeta }> | Refused> {
  const got = await deps.artifact(id).getMeta(caller);
  if (!got.ok) return refused(got.error);
  const meta = got.meta;
  if (got.access.level !== "owner") return refused("forbidden");
  if (meta.trashedAt !== null) return refused("trashed");
  if (meta.version !== baseVersion) return refused("conflict", { version: meta.version, base_version: baseVersion });
  return { ok: true, meta };
}

/**
 * The failure for a file of base_version that is gone from R2. A commit that landed meanwhile deletes the old
 * revision's objects, so a stale base_version is told as `conflict` (what the agent knows how to handle), and only a
 * file missing from the live version as `not_found`.
 */
export async function missingFromBase(
  deps: PublishDeps,
  caller: MemberCaller,
  id: ArtifactId,
  baseVersion: number,
  path: string,
): Promise<Refused> {
  try {
    const got = await deps.artifact(id).getMeta(caller);
    if (got.ok && got.meta.version !== baseVersion) {
      return refused("conflict", { version: got.meta.version, base_version: baseVersion });
    }
  } catch {
    // Unknown: report what was seen.
  }
  return refused("not_found", { path, reason: "file missing from storage; read the artifact again" });
}

/** The uploads a version names, leased to its publish. */
export type Leased = { ids: UploadId[]; staged: ReadonlyMap<string, StagedUpload> };

/**
 * Leases the uploads that `files` name to this publish (the rev is its nonce), so no other publish can use them too.
 * 1 DO request when there are any.
 */
export async function claimUploads(
  deps: PublishDeps,
  caller: MemberCaller,
  files: readonly PreparedFile[],
  id: ArtifactId,
  rev: Revision,
): Promise<Ok<Leased> | Refused> {
  const ids = files.flatMap((f) => (f.source === "upload" ? [f.upload] : []));
  const staged = new Map<string, StagedUpload>();
  if (ids.length > 0) {
    const claim = await deps.space(caller.email).uploadsClaim(ids, id, deps.now(), rev);
    if (!claim.ok) {
      const path = files.find((f) => f.source === "upload" && f.upload === claim.upload)?.path;
      return refused(claim.error, { path, upload: claim.upload, reason: claim.reason });
    }
    for (const u of claim.uploads) staged.set(u.id, u);
  }
  return { ok: true, ids, staged };
}

/** Gives the leased uploads back after a failure before the commit. A failed release is logged: the lease ends anyway. */
export async function releaseUploads(
  deps: PublishDeps,
  caller: MemberCaller,
  ids: readonly UploadId[],
  rev: Revision,
): Promise<void> {
  if (ids.length === 0) return;
  try {
    await deps.space(caller.email).uploadsRelease(ids, rev);
  } catch (r) {
    logFailure("publish: releasing uploads failed", r);
  }
}

/**
 * Every file of the new version, in `files` order, with its manifest entry and where its bytes come from; the bytes
 * of its uploads. `base` is the live meta at base_version (baseMeta), when a file is kept.
 */
export function resolveSources(
  deps: PublishDeps,
  caller: MemberCaller,
  id: ArtifactId,
  files: readonly PreparedFile[],
  leased: Leased,
  base: ArtifactMeta | undefined,
): Ok<{ version: VersionFile[]; uploadedBytes: number }> | Refused {
  const version: VersionFile[] = [];
  let uploadedBytes = 0;
  for (const f of files) {
    if (f.source === "inline") {
      version.push({
        path: f.path,
        type: f.type,
        size: f.bytes.byteLength,
        sha256: f.sha256,
        text: f.text,
        source: { kind: "bytes", bytes: f.bytes },
      });
    } else if (f.source === "upload") {
      const u = leased.staged.get(f.upload);
      if (!u)
        return refused("not_found", {
          path: f.path,
          upload: f.upload,
          reason: "no such upload: call kartka_upload again",
        });
      if (u.path !== f.path)
        return refused("invalid", { path: f.path, upload: f.upload, reason: `this upload was declared for ${u.path}` });
      const missing = async () =>
        refused("not_found", {
          path: f.path,
          upload: f.upload,
          reason: "the uploaded bytes are gone: call kartka_upload again",
        });
      version.push({
        path: f.path,
        type: f.type,
        size: u.size,
        sha256: u.sha256,
        text: null,
        source: { kind: "copy", key: u.key, missing, kept: false },
      });
      uploadedBytes += u.size;
    } else {
      const m = base?.manifest.find((e) => e.path === f.path);
      if (!base || !m)
        return refused("not_found", {
          path: f.path,
          reason: "keep: no such file in base_version; kartka_read {ref} lists the files",
        });
      const missing = () => missingFromBase(deps, caller, id, base.version, f.path);
      // The path's type today: an extension that gained a type (decision 57) gets it on its next version.
      version.push({
        path: f.path,
        type: f.type,
        size: m.size,
        sha256: m.sha256,
        text: null,
        source: { kind: "copy", key: assetKey(base.id, base.rev, m.path), missing, kept: true },
      });
    }
  }
  return { ok: true, version, uploadedBytes };
}
