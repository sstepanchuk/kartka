// One Durable Object per owner (ARCHITECTURE 3.1, 5.3). Name = owner email, lowercase.
// Contract: SpaceRPC in ../contracts.ts. Only ArtifactDO writes `artifacts`; MCP only reads `list`. The `uploads`
// table holds the owner's staged agent uploads (4.8, 9.8): MCP declares and claims them, kartka-shell's `/up` finds
// and stores them by the token's hash.
//
// Concurrency: other events get in at every await, so each check-then-write runs synchronously; R2 deletes of the
// staged objects of purged or used rows come after it, and their failures are only logged (the R2 lifecycle rule on
// `up/` removes anything left).

import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { isPlainObject } from "@kartka/proto/guards";
import { isArtifactId, type ArtifactId } from "@kartka/proto/ids";
import { DurableObject } from "cloudflare:workers";
import {
  ASSET_PATH_MAX,
  ASSET_PATH_RE,
  MANIFEST_MAX_FILES,
  UPLOAD_BYTES_PER_SPACE_MAX,
  UPLOAD_CLAIM_MS,
  UPLOAD_DECLARE_MAX,
  UPLOAD_KEEP_MS,
  UPLOAD_TOKEN_TTL_MS,
  UPLOADS_PER_SPACE_MAX,
  isUploadId,
  newUploadSecret,
  stagedKey,
  uploadKeyOf,
  type Err,
  type MemberRole,
  type Ok,
  type SpaceEntry,
  type SpaceRPC,
  type StagedUpload,
  type StoredUpload,
  type UploadDeclare,
  type UploadId,
  type UploadRecord,
  type UploadState,
  type UploadTicket,
} from "../contracts.ts";
import { SPACE_MIGRATIONS, migrate } from "./schema.ts";

type UploadSql = {
  id: string;
  token_hash: string;
  artifact_id: string | null;
  path: string;
  size: number;
  sha256: string;
  type: string;
  state: string;
  stored_size: number | null;
  stored_sha256: string | null;
  cleaned: number | null;
  token_exp: number;
  created_at: number;
  claim_nonce: string | null;
  claim_exp: number | null;
};

const UPLOAD_COLS =
  "id, token_hash, artifact_id, path, size, sha256, type, state, stored_size, stored_sha256, cleaned, token_exp, " +
  "created_at, claim_nonce, claim_exp";
/** Leases are opaque strings from kartka-core (the publish's new rev); bounded so a bug cannot bloat a row. */
const NONCE_MAX = 64;
const SHA256_RE = /^[0-9a-f]{64}$/;
const TYPE_MAX = 255;
/** R2 delete takes at most 1000 keys. */
const R2_BATCH = 1000;

function toRecord(r: UploadSql): UploadRecord {
  const stored: StoredUpload | null =
    r.stored_size === null || r.stored_sha256 === null
      ? null
      : { size: r.stored_size, sha256: r.stored_sha256, cleaned: r.cleaned === 1 };
  return {
    id: r.id as UploadId,
    path: r.path,
    size: r.size,
    sha256: r.sha256,
    type: r.type,
    artifactId: r.artifact_id as ArtifactId | null,
    state: r.state as UploadState,
    stored,
    tokenExp: r.token_exp,
    createdAt: r.created_at,
  };
}

function isSize(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= FILE_MAX_BYTES;
}

// Arguments come from kartka-core and kartka-shell after their own checks; a bad one is a caller bug, so it throws.
function checkDeclare(f: unknown): asserts f is UploadDeclare {
  if (!isPlainObject(f)) throw new Error("uploads: bad declaration");
  const { path, size, sha256, type } = f;
  if (typeof path !== "string" || path.length > ASSET_PATH_MAX || !ASSET_PATH_RE.test(path)) throw new Error("uploads: bad path");
  if (!isSize(size) || size === 0) throw new Error("uploads: bad size");
  if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) throw new Error("uploads: bad sha256");
  if (typeof type !== "string" || type.length === 0 || type.length > TYPE_MAX) throw new Error("uploads: bad type");
}

function checkIds(ids: unknown): asserts ids is UploadId[] {
  if (!Array.isArray(ids) || ids.length > MANIFEST_MAX_FILES || !ids.every(isUploadId)) throw new Error("uploads: bad ids");
}

type Row = { id: string; title: string; role: string; updated_at: number; trashed_at: number | null };

function toEntry(r: Row): SpaceEntry {
  return {
    id: r.id as ArtifactId,
    title: r.title,
    role: r.role as MemberRole,
    updatedAt: r.updated_at,
    trashedAt: r.trashed_at,
  };
}

export class SpaceDO extends DurableObject<Env> implements SpaceRPC {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, SPACE_MIGRATIONS);
    });
  }

  async upsert(entry: SpaceEntry): Promise<void> {
    this.ctx.storage.sql.exec(
      `INSERT INTO artifacts (id, title, role, updated_at, trashed_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET title = excluded.title, role = excluded.role,
         updated_at = excluded.updated_at, trashed_at = excluded.trashed_at`,
      entry.id,
      entry.title,
      entry.role,
      entry.updatedAt,
      entry.trashedAt,
    );
  }

  async list(opts?: { query?: string; trashed?: boolean }): Promise<SpaceEntry[]> {
    const trashed = opts?.trashed === true;
    const rows = this.ctx.storage.sql
      .exec<Row>(
        `SELECT id, title, role, updated_at, trashed_at FROM artifacts
         WHERE trashed_at IS ${trashed ? "NOT NULL" : "NULL"} ORDER BY updated_at DESC, id`,
      )
      .toArray();
    const query = opts?.query?.trim();
    if (!query) return rows.map(toEntry);
    // Filtered here, not with LIKE: SQLite folds case only for ASCII, and titles are often Cyrillic. A space
    // holds tens to hundreds of rows, so the scan is the same either way; %, _ and \ need no escaping.
    const needle = query.toLowerCase();
    return rows.filter((r) => r.title.toLowerCase().includes(needle)).map(toEntry);
  }

  async markTrashed(id: ArtifactId, at: number): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE artifacts SET trashed_at = ? WHERE id = ?", at, id);
  }

  async restore(id: ArtifactId): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE artifacts SET trashed_at = NULL WHERE id = ?", id);
  }

  async remove(id: ArtifactId): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM artifacts WHERE id = ?", id);
  }

  // ---------------------------------------------------------------------------------------------------
  // Agent uploads (9.8)

  async uploadsCreate(
    files: readonly UploadDeclare[],
    artifactId: ArtifactId | null,
    now: number,
  ): Promise<Ok<{ tickets: UploadTicket[] }> | (Err<"rate_limited"> & { retryAt: number })> {
    if (!Array.isArray(files) || files.length === 0 || files.length > UPLOAD_DECLARE_MAX) throw new Error("uploads: bad files");
    for (const f of files) checkDeclare(f);
    if (artifactId !== null && !isArtifactId(artifactId)) throw new Error("uploads: bad artifact id");
    // Hashing awaits, so it comes before the synchronous check-and-insert.
    const made = await Promise.all(
      files.map(async () => {
        const secret = newUploadSecret();
        const key = await uploadKeyOf(secret);
        if (key === null) throw new Error("uploads: secret does not decode");
        return { secret, ...key };
      }),
    );
    const sql = this.ctx.storage.sql;
    const purged = this.purge(now);
    const left = sql
      .exec<{ n: number; b: number; oldest: number | null }>(
        "SELECT count(*) AS n, coalesce(sum(size), 0) AS b, min(created_at) AS oldest FROM uploads",
      )
      .one();
    const declared = files.reduce((n, f) => n + f.size, 0);
    let res: Ok<{ tickets: UploadTicket[] }> | (Err<"rate_limited"> & { retryAt: number });
    if (left.n + files.length > UPLOADS_PER_SPACE_MAX || left.b + declared > UPLOAD_BYTES_PER_SPACE_MAX) {
      // With no rows left, this one call alone is over the byte cap; waiting does not help, but a time is needed.
      res = { ok: false, error: "rate_limited", retryAt: (left.oldest ?? now) + UPLOAD_KEEP_MS };
    } else {
      const exp = now + UPLOAD_TOKEN_TTL_MS;
      this.ctx.storage.transactionSync(() => {
        files.forEach((f, i) => {
          const m = made[i];
          if (m === undefined) return;
          sql.exec(
            `INSERT INTO uploads (${UPLOAD_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, NULL, ?, ?, NULL, NULL)`,
            m.id,
            m.tokenHash,
            artifactId,
            f.path,
            f.size,
            f.sha256,
            f.type,
            exp,
            now,
          );
        });
      });
      res = { ok: true, tickets: made.map((m) => ({ id: m.id, secret: m.secret, expiresAt: exp })) };
    }
    await this.dropObjects(purged);
    return res;
  }

  async uploadFind(id: UploadId, tokenHash: string, now: number): Promise<UploadRecord | null> {
    const r = this.liveRow(id, tokenHash, now);
    return r === null ? null : toRecord(r);
  }

  async uploadStored(id: UploadId, tokenHash: string, stored: StoredUpload, now: number): Promise<UploadRecord | null> {
    if (!isPlainObject(stored) || !isSize(stored.size) || typeof stored.sha256 !== "string" || !SHA256_RE.test(stored.sha256)) {
      throw new Error("uploads: bad stored values");
    }
    if (typeof stored.cleaned !== "boolean") throw new Error("uploads: bad stored values");
    const r = this.liveRow(id, tokenHash, now);
    if (r === null) return null;
    // A stored row keeps its first values: the cleaner is deterministic, so a racing PUT stored the same object.
    if (r.state !== "pending") return toRecord(r);
    this.ctx.storage.sql.exec(
      "UPDATE uploads SET state = 'stored', stored_size = ?, stored_sha256 = ?, cleaned = ? WHERE id = ?",
      stored.size,
      stored.sha256,
      stored.cleaned ? 1 : 0,
      id,
    );
    return toRecord({ ...r, state: "stored", stored_size: stored.size, stored_sha256: stored.sha256, cleaned: stored.cleaned ? 1 : 0 });
  }

  async uploadsClaim(
    ids: readonly UploadId[],
    artifactId: ArtifactId,
    now: number,
    nonce: string,
  ): Promise<Ok<{ uploads: StagedUpload[] }> | { ok: false; error: "not_found" | "invalid" | "conflict"; upload: UploadId; reason: string }> {
    checkIds(ids);
    if (!isArtifactId(artifactId)) throw new Error("uploads: bad artifact id");
    if (typeof nonce !== "string" || nonce.length === 0 || nonce.length > NONCE_MAX) throw new Error("uploads: bad nonce");
    const purged = this.purge(now);
    // Check and lease in one synchronous step: another claim cannot get in between.
    const res = this.claim(ids, artifactId, now);
    if (res.ok) {
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        for (const id of ids) sql.exec("UPDATE uploads SET claim_nonce = ?, claim_exp = ? WHERE id = ?", nonce, now + UPLOAD_CLAIM_MS, id);
      });
    }
    await this.dropObjects(purged);
    return res;
  }

  async uploadsUse(ids: readonly UploadId[], _now: number): Promise<void> {
    checkIds(ids);
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) {
        sql.exec("UPDATE uploads SET state = 'used', claim_nonce = NULL, claim_exp = NULL WHERE id = ? AND state != 'used'", id);
      }
    });
    await this.dropObjects(ids.map((id) => stagedKey(this.spaceId(), id)));
  }

  async uploadsRelease(ids: readonly UploadId[], nonce: string): Promise<void> {
    checkIds(ids);
    if (typeof nonce !== "string" || nonce.length === 0 || nonce.length > NONCE_MAX) throw new Error("uploads: bad nonce");
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      for (const id of ids) {
        sql.exec("UPDATE uploads SET claim_nonce = NULL, claim_exp = NULL WHERE id = ? AND claim_nonce = ? AND state = 'stored'", id, nonce);
      }
    });
  }

  private claim(
    ids: readonly UploadId[],
    artifactId: ArtifactId,
    now: number,
  ): Ok<{ uploads: StagedUpload[] }> | { ok: false; error: "not_found" | "invalid" | "conflict"; upload: UploadId; reason: string } {
    const seen = new Set<string>();
    const uploads: StagedUpload[] = [];
    for (const id of ids) {
      const invalid = (reason: string) => ({ ok: false, error: "invalid", upload: id, reason }) as const;
      if (seen.has(id)) return invalid("named twice");
      seen.add(id);
      const r = this.ctx.storage.sql.exec<UploadSql>(`SELECT ${UPLOAD_COLS} FROM uploads WHERE id = ?`, id).toArray()[0];
      if (r === undefined) {
        return { ok: false, error: "not_found", upload: id, reason: "no such upload, or older than 24 hours: call kartka_upload again" };
      }
      if (r.state === "pending" && now >= r.token_exp) {
        return { ok: false, error: "not_found", upload: id, reason: "the upload URL expired before the file was sent: call kartka_upload again" };
      }
      if (r.state === "pending") return invalid("not uploaded yet: PUT the file to its url first");
      if (r.state === "used") return invalid("already used by a publish: call kartka_upload again");
      if (r.artifact_id !== null && r.artifact_id !== artifactId) return invalid("declared for another artifact (ref)");
      if (r.stored_size === null || r.stored_sha256 === null) return invalid("not uploaded yet: PUT the file to its url first");
      if (r.claim_exp !== null && now < r.claim_exp) {
        return { ok: false, error: "conflict", upload: id, reason: "another publish is using this upload now; try again in a few minutes" };
      }
      uploads.push({
        id,
        path: r.path,
        key: stagedKey(this.spaceId(), id),
        size: r.stored_size,
        sha256: r.stored_sha256,
        type: r.type,
      });
    }
    return { ok: true, uploads };
  }

  /** The row a PUT may act on: the token's hash matches, it is not used, and the token has not expired. */
  private liveRow(id: UploadId, tokenHash: string, now: number): UploadSql | null {
    if (!isUploadId(id) || typeof tokenHash !== "string" || !SHA256_RE.test(tokenHash)) return null;
    const r = this.ctx.storage.sql.exec<UploadSql>(`SELECT ${UPLOAD_COLS} FROM uploads WHERE id = ?`, id).toArray()[0];
    // The id is a prefix of the hash; the whole hash proves the secret.
    if (r === undefined || r.token_hash !== tokenHash || r.state === "used" || now >= r.token_exp) return null;
    return r;
  }

  /** Deletes rows older than UPLOAD_KEEP_MS (no timer, 11); returns their staged keys for dropObjects. */
  private purge(now: number): string[] {
    const gone = this.ctx.storage.sql
      .exec<{ id: string }>("DELETE FROM uploads WHERE created_at < ? RETURNING id", now - UPLOAD_KEEP_MS)
      .toArray();
    return gone.map((r) => stagedKey(this.spaceId(), r.id as UploadId));
  }

  private async dropObjects(keys: readonly string[]): Promise<void> {
    try {
      for (let i = 0; i < keys.length; i += R2_BATCH) await this.env.BUCKET.delete(keys.slice(i, i + R2_BATCH));
    } catch (e) {
      console.error("space: staged upload delete failed:", e instanceof Error ? e.message : String(e));
    }
  }

  /** The hex id kartka_upload puts in upload URLs (4.8). */
  private spaceId(): string {
    return this.ctx.id.toString();
  }
}
