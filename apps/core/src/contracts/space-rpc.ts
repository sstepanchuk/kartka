// SpaceRPC (do/space/index.ts). One SpaceDO per owner, name = lowercase
// email (spaceStub). Only ArtifactDO writes Space rows (create, commit, members, trash, restore, alarm); MCP only reads `list`.

import type { ArtifactId } from "@kartka/proto/ids";
import type { MemberRole } from "./artifact-rpc.ts";
import type { Err, Ok } from "./fault.ts";
import { DAY_MS, MINUTE_MS } from "../lib/time.ts";
import type { UploadId } from "../lib/upload-token.ts";
import type { AssetPath } from "./r2-keys.ts";

export type SpaceEntry = {
  id: ArtifactId;
  title: string;
  role: MemberRole;
  updatedAt: number;
  trashedAt: number | null;
};

// =========================================================================================================
// Agent uploads (ARCHITECTURE 4.8, 9.8; Space DO table `uploads`, 5.3)
//
// kartka_upload declares files; each gets a PUT URL on the shell host, `/up/<space id>.<secret>`. The Space DO keeps
// only sha256(secret), and the upload id (the row key, also what the model names in a publish) is the first 16
// bytes of that hash, so the shell finds the row from the token alone and the id opens nothing. The shell stores
// the cleaned bytes at `stagedKey`; a publish claims them, copies them into its rev and then marks them used.

/** Files one kartka_upload declares. */
export const UPLOAD_DECLARE_MAX = 20;
/** How long the PUT URL works. */
export const UPLOAD_TOKEN_TTL_MS = 15 * MINUTE_MS;
/** How long a staged upload waits for a publish; the R2 lifecycle rule on STAGED_PREFIX matches it (1 day). */
export const UPLOAD_KEEP_MS = DAY_MS;
/**
 * How long a publish holds the uploads it claimed (uploadsClaim) before another may claim them: longer than a
 * publish copies and commits, short enough that a publish that died without releasing frees them soon.
 */
export const UPLOAD_CLAIM_MS = 5 * MINUTE_MS;
/**
 * Why uploadsClaim refused, for the first upload that failed (in order: `not_found`, `invalid`, `conflict`), with
 * the words the publish answer shows.
 */
export type ClaimRefused = { ok: false; error: "not_found" | "invalid" | "conflict"; upload: UploadId; reason: string };

/** One declared file. `sha256` (lowercase hex) and `size` are of the original bytes; `type` is the path's type. */
export type UploadDeclare = { path: AssetPath; size: number; sha256: string; type: string };

/** What uploadsCreate hands back once per file; the secret is never stored. `expiresAt`: epoch ms. */
export type UploadTicket = { id: UploadId; secret: string; expiresAt: number };

export type UploadState = "pending" | "stored" | "used";

/** The staged object: size and sha256 of the stored (cleaned) bytes; `cleaned`: the cleaner removed something. */
export type StoredUpload = { size: number; sha256: string; cleaned: boolean };

export type UploadRecord = {
  id: UploadId;
  path: AssetPath;
  /** Declared: of the original bytes. */
  size: number;
  sha256: string;
  type: string;
  /** The `ref` given to kartka_upload, or null for any artifact of the same person. */
  artifactId: ArtifactId | null;
  state: UploadState;
  stored: StoredUpload | null;
  tokenExp: number;
  createdAt: number;
};

/** A claimed upload, ready to copy: `key` is its staged object, `size` and `sha256` of the stored bytes. */
export type StagedUpload = { id: UploadId; path: AssetPath; key: string; size: number; sha256: string; type: string };

export interface SpaceRPC {
  /** Insert or replace the row for `entry.id`. */
  upsert(entry: SpaceEntry): Promise<void>;

  /**
   * Newest `updatedAt` first. `trashed` false or absent: only entries not in the trash; true: only trashed.
   * `query`: case-insensitive substring of the title (LIKE with `%`, `_` and `\` escaped).
   */
  list(opts?: { query?: string; trashed?: boolean }): Promise<SpaceEntry[]>;

  /** No-op if the row is absent. */
  markTrashed(id: ArtifactId, at: number): Promise<void>;
  restore(id: ArtifactId): Promise<void>;
  remove(id: ArtifactId): Promise<void>;

  // --- agent uploads (9.8). All times epoch ms. uploadsCreate and uploadsClaim first delete rows older than
  // UPLOAD_KEEP_MS; the others need not (a token lives 15 minutes, a lease 5).

  /**
   * kartka_upload: `rate_limited` when the rows left plus `files` would pass UPLOADS_PER_SPACE_MAX, or their
   * declared bytes UPLOAD_BYTES_PER_SPACE_MAX; `retryAt` is when the oldest row expires. Else one `pending` row per
   * file (token for UPLOAD_TOKEN_TTL_MS) and the tickets in input order. `artifactId` binds every upload to that
   * artifact; null leaves them free.
   */
  uploadsCreate(
    files: readonly UploadDeclare[],
    artifactId: ArtifactId | null,
    now: number,
  ): Promise<Ok<{ tickets: UploadTicket[] }> | (Err<"rate_limited"> & { retryAt: number })>;

  /** The row when `tokenHash` matches, it is not `used` and `now < tokenExp`; else null (the PUT's 404). */
  uploadFind(id: UploadId, tokenHash: string, now: number): Promise<UploadRecord | null>;

  /**
   * After the staged put. Same check as uploadFind; a `pending` row becomes `stored` with these values, a `stored`
   * one stays as it is (a racing or repeated PUT). Returns the row after, or null.
   */
  uploadStored(id: UploadId, tokenHash: string, stored: StoredUpload, now: number): Promise<UploadRecord | null>;

  /**
   * A publish names these uploads for `artifactId`. Checked in order: unknown, older than UPLOAD_KEEP_MS, or never
   * sent before its URL expired is `not_found`; not stored yet, used, named twice, or bound to another artifact is
   * `invalid`; held by another publish's live lease is `conflict`; each with a reason. All pass or none: then every
   * row gets the lease `nonce` until `now + UPLOAD_CLAIM_MS`, in one synchronous write, so two publishes never
   * both hold one upload.
   */
  uploadsClaim(
    ids: readonly UploadId[],
    artifactId: ArtifactId,
    now: number,
    nonce: string,
  ): Promise<Ok<{ uploads: StagedUpload[] }> | ClaimRefused>;

  /**
   * After a commit: marks the rows `used` and deletes their staged objects. R1 drops the `now` that no DO read
   * (CODEMAP rule 11: an old Worker still sends it, and an old DO never read it).
   */
  uploadsUse(ids: readonly UploadId[]): Promise<void>;

  /** A publish that claimed these uploads failed before its commit: drops its lease, so they may be used again. */
  uploadsRelease(ids: readonly UploadId[], nonce: string): Promise<void>;
}
