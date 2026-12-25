// One Durable Object per owner (ARCHITECTURE 3.1, 5.3). Name = owner email, lowercase.
// Contract: SpaceRPC in ../../contracts/space-rpc.ts. The thin class: the owner's index (index-rows.ts) and the staged
// agent uploads (uploads.ts).

import type { ArtifactId } from "@kartka/proto/ids";
import { DurableObject } from "cloudflare:workers";
import type { SpaceEntry, SpaceRPC, StoredUpload, UploadDeclare } from "../../contracts/space-rpc.ts";
import type { UploadId } from "../../lib/upload-token.ts";
import { SPACE_MIGRATIONS, migrate } from "../schema.ts";
import { list, markTrashed, remove, restore, upsert } from "./index-rows.ts";
import { Uploads } from "./uploads.ts";

export class SpaceDO extends DurableObject<Env> implements SpaceRPC {
  private readonly uploads: Uploads;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.uploads = new Uploads(ctx, () => this.env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, SPACE_MIGRATIONS);
    });
  }

  upsert(entry: SpaceEntry) {
    return upsert(this.ctx.storage.sql, entry);
  }

  list(opts?: { query?: string; trashed?: boolean }) {
    return list(this.ctx.storage.sql, opts);
  }

  markTrashed(id: ArtifactId, at: number) {
    return markTrashed(this.ctx.storage.sql, id, at);
  }

  restore(id: ArtifactId) {
    return restore(this.ctx.storage.sql, id);
  }

  remove(id: ArtifactId) {
    return remove(this.ctx.storage.sql, id);
  }

  uploadsCreate(files: readonly UploadDeclare[], artifactId: ArtifactId | null, now: number) {
    return this.uploads.create(files, artifactId, now);
  }

  uploadFind(id: UploadId, tokenHash: string, now: number) {
    return this.uploads.find(id, tokenHash, now);
  }

  uploadStored(id: UploadId, tokenHash: string, stored: StoredUpload, now: number) {
    return this.uploads.stored(id, tokenHash, stored, now);
  }

  uploadsClaim(ids: readonly UploadId[], artifactId: ArtifactId, now: number, nonce: string) {
    return this.uploads.claim(ids, artifactId, now, nonce);
  }

  uploadsUse(ids: readonly UploadId[]) {
    return this.uploads.use(ids);
  }

  uploadsRelease(ids: readonly UploadId[], nonce: string) {
    return this.uploads.release(ids, nonce);
  }
}
