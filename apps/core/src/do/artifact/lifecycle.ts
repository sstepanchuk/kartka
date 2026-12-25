// The card's life (ARCHITECTURE 5.2, decision 14): create, commit a version, trash, restore, and the trash alarm
// that purges it. The edge keys of a version are written by meta.ts (4.11 item 3).

import { isNonNegativeInt } from "@kartka/proto/guards";
import { isPlainObject } from "@kartka/proto/json";
import {
  isArtifactId,
  isRevision,
  newMemberId,
  revisionVersion,
  TITLE_MAX,
  type ArtifactId,
  type Revision,
} from "@kartka/proto/ids";
import {
  EDGES_MAX,
  isEmail,
  PURGE_RETRY_MS,
  TRASH_TTL_MS,
  type ArtifactMeta,
  type Caller,
  type CommitInput,
  type CreateInput,
  type MemberCaller,
  type MemberRow,
  type Reach,
  type UploadedCount,
  type VersionConflict,
} from "../../contracts/artifact-rpc.ts";
import type { Denied, Err, Invalid, Ok } from "../../contracts/fault.ts";
import { ASSET_PATH_MAX, ASSET_PATH_RE } from "@kartka/proto/files";
import {
  artifactPrefixes,
  ASSET_ENTRY,
  ASSET_MAX_BYTES,
  assetContentType,
  MANIFEST_MAX_FILES,
  VERSION_MAX_BYTES,
  type Manifest,
} from "../../contracts/r2-keys.ts";
import { FOLLOW_TAG } from "../../domain/follow.ts";
import { memberOf } from "../../domain/policy.ts";
import { SHA256_RE } from "../../lib/bytes.ts";
import { deletePrefix } from "../../lib/r2.ts";
import { mintContentToken } from "../../tokens/mac.ts";
import { ARTIFACT_META } from "../schema.ts";
import { memberOnly, need } from "./access.ts";
import type { Card } from "./card.ts";
import { err, isText } from "./input.ts";
import type { Edge } from "./meta.ts";

const MANIFEST_KEYS = ["path", "sha256", "size", "type"];

export function isManifest(v: unknown): v is Manifest {
  if (!Array.isArray(v) || v.length === 0 || v.length > MANIFEST_MAX_FILES) return false;
  let prev = "";
  let entry = 0;
  let total = 0;
  for (let i = 0; i < v.length; i++) {
    const e: unknown = v[i];
    if (!isPlainObject(e)) return false;
    const keys = Object.keys(e).sort();
    if (keys.length !== MANIFEST_KEYS.length || keys.some((k, j) => k !== MANIFEST_KEYS[j])) return false;
    const { path, size, type, sha256 } = e;
    if (typeof path !== "string" || path.length > ASSET_PATH_MAX || !ASSET_PATH_RE.test(path)) return false;
    // Sorted and unique by plain string order, the order every side sorts in.
    if (i > 0 && !(prev < path)) return false;
    prev = path;
    if (path === ASSET_ENTRY) entry++;
    if (!isNonNegativeInt(size) || size > ASSET_MAX_BYTES) return false;
    total += size;
    if (total > VERSION_MAX_BYTES) return false;
    if (type !== assetContentType(path)) return false;
    if (typeof sha256 !== "string" || !SHA256_RE.test(sha256)) return false;
  }
  return entry === 1;
}

/** `uploaded` of CreateInput or CommitInput: absent, or whole non-negative counts. */
function isUploadedCount(v: unknown): v is UploadedCount | undefined {
  if (v === undefined) return true;
  if (!isPlainObject(v)) return false;
  return (
    isNonNegativeInt(v["files"]) &&
    v["files"] <= MANIFEST_MAX_FILES &&
    isNonNegativeInt(v["bytes"]) &&
    v["bytes"] <= VERSION_MAX_BYTES
  );
}

/** `links` of CreateInput or CommitInput (ARCHITECTURE 4.11 item 1): absent, or distinct ids other than `self`. */
function isLinksInput(v: unknown, self: ArtifactId): v is ArtifactId[] | undefined {
  if (v === undefined) return true;
  if (!Array.isArray(v) || v.length > EDGES_MAX) return false;
  const seen = new Set<string>();
  for (const id of v) {
    if (!isArtifactId(id) || id === self || seen.has(id)) return false;
    seen.add(id);
  }
  return true;
}

/** `reach` of CreateInput or CommitInput (4.11 item 2): absent (keep), null (not reachable), "view" or "data". */
function isReachInput(v: unknown): v is Reach | null | undefined {
  return v === undefined || v === null || v === "view" || v === "data";
}

/** CreateInput, from unparsed RPC input, for the DO named `name`. */
function isCreateInput(input: unknown, name: string | undefined): input is CreateInput {
  if (!isPlainObject(input)) return false;
  const { id, title, author, rev, manifest, uploaded } = input;
  if (!isArtifactId(id) || !isText(title, TITLE_MAX) || !isEmail(author)) return false;
  if (!isRevision(rev) || revisionVersion(rev) !== 1 || !isManifest(manifest)) return false;
  if (!isUploadedCount(uploaded)) return false;
  if (!isLinksInput(input["links"], id) || !isReachInput(input["reach"])) return false;
  // The DO name is the artifact id; a mismatch would file the artifact under the wrong R2 prefixes.
  return name === undefined || name === id;
}

/** CommitInput on top of version `before`, from unparsed RPC input. */
function isCommitInput(input: unknown, before: ArtifactMeta): input is CommitInput {
  if (!isPlainObject(input)) return false;
  const { baseVersion, rev, manifest, title } = input;
  if (!isNonNegativeInt(baseVersion) || baseVersion < 1) return false;
  if (!isRevision(rev) || revisionVersion(rev) !== baseVersion + 1 || !isManifest(manifest)) return false;
  if (title !== undefined && !isText(title, TITLE_MAX)) return false;
  if (!isUploadedCount(input["uploaded"])) return false;
  return isLinksInput(input["links"], before.id) && isReachInput(input["reach"]);
}

export async function create(
  card: Card,
  input: CreateInput,
): Promise<Ok<{ meta: ArtifactMeta; member: MemberRow }> | Err<"exists"> | Invalid | Err<"rate_limited">> {
  if (!isCreateInput(input, card.ctx.id.name)) return err("invalid");
  const { id, title, author, rev, manifest, uploaded } = input;
  if (card.gone || card.meta.card()) return err("exists");
  // The only place that makes a card's tables (item B10).
  if (card.blank) card.open();

  const now = card.now();
  const count = card.budget.countUploaded(uploaded, now);
  if ("ok" in count) return count;
  const member: MemberRow = { email: author, mid: newMemberId(), role: "author", addedAt: now };
  card.transaction(() => {
    card.meta.set({
      ...count.set,
      [ARTIFACT_META.id]: id,
      [ARTIFACT_META.title]: title,
      [ARTIFACT_META.author]: author,
      [ARTIFACT_META.version]: "1",
      [ARTIFACT_META.rev]: rev,
      [ARTIFACT_META.manifest]: JSON.stringify(manifest),
      [ARTIFACT_META.createdAt]: String(now),
      [ARTIFACT_META.updatedAt]: String(now),
    });
    card.meta.writeEdges(input.links, author, input.reach);
    card.rows.addMember(member);
  });
  count.apply();
  const meta = card.meta.card() as ArtifactMeta;
  card.space.upsert(meta, [member]);
  return { ok: true, meta, member };
}

export async function commitVersion(
  card: Card,
  caller: Caller,
  input: CommitInput,
): Promise<
  | Ok<{ meta: ArtifactMeta; previousRev: Revision; vouched: ArtifactId[] }>
  | VersionConflict
  | Denied
  | Invalid
  | Err<"rate_limited">
> {
  // `reload` carries a token for the new rev, and minting awaits: check, mint, then check again and commit, hand
  // the token over and broadcast in one synchronous run, so reloads leave in commit order.
  const pre = checkCommit(card, caller, input);
  if (!pre.ok) return pre;
  const ct = await mintContentToken(card.env.K_CONTENT, pre.before.id, pre.input.rev);
  const c = checkCommit(card, caller, input);
  if (!c.ok) return c;
  const { before, committer } = c;
  const { baseVersion, rev, manifest, title } = c.input;

  const now = card.now();
  // After the await, in the same synchronous run as the write, so two commits never both fit the last room.
  const count = card.budget.countUploaded(input.uploaded, now);
  if ("ok" in count) return count;
  // The version's edges before this commit, for the fan-out below (4.11 item 9).
  const oldEdgeIds = card.meta.edgeIds();
  let edges: Edge[] = [];
  card.transaction(() => {
    card.meta.set({
      ...count.set,
      [ARTIFACT_META.version]: String(baseVersion + 1),
      [ARTIFACT_META.rev]: rev,
      [ARTIFACT_META.manifest]: JSON.stringify(manifest),
      [ARTIFACT_META.updatedAt]: String(now),
      ...(title !== undefined && title !== before.title ? { [ARTIFACT_META.title]: title } : {}),
    });
    // Absent `links` is an empty list, never "keep": edges must not outlive their version (4.11 item 3).
    edges = card.meta.writeEdges(input.links, committer, input.reach);
  });
  count.apply();
  const meta = card.meta.card() as ArtifactMeta;
  card.revToken = { rev, ct };
  // This card's own opt-in changed: every follow into it checks again at once (4.11 item 9). Before the reload:
  // close() clears the attachment, so the reload and its content token for the new rev never reach those sockets.
  if (input.reach !== undefined && input.reach !== before.reach) card.sockets.recheck(FOLLOW_TAG);
  card.sockets.broadcast({ t: "reload", version: meta.version, rev: meta.rev, ct: ct.token, ctExp: ct.exp * 1000 });
  // A cut to each edge that the new version dropped. A kept edge keeps its voucher, so it needs no recheck.
  const kept = new Set(edges.map((e) => e.id));
  card.follows.fanOut(
    oldEdgeIds.filter((b) => !kept.has(b)),
    { from: meta.id, mode: "cut" },
  );
  card.space.upsert(meta, card.rows.members());
  // The edges that the committer vouches for: the publish checks only these (ARCHITECTURE 7, the link checks).
  const vouched = edges.filter((e) => e.voucher === committer).map((e) => e.id);
  return { ok: true, meta, previousRev: before.rev, vouched };
}

/** commitVersion's checks, run before and after its one await. */
function checkCommit(
  card: Card,
  caller: Caller,
  input: unknown,
): Ok<{ before: ArtifactMeta; input: CommitInput; committer: string }> | VersionConflict | Denied | Invalid {
  const before = card.meta.card();
  const a = need(card, caller, "owner", before);
  if (!a.ok) return a;
  if (!before) return err("not_found");
  // Only a member publishes: an edge's voucher (4.11 item 3) is a member's email from this DO's own rows.
  const m = memberOf(a.subject);
  if (m === null) return err("forbidden");
  if (!isCommitInput(input, before)) return err("invalid");
  if (input.baseVersion !== before.version)
    return { ok: false, error: "conflict", version: before.version, rev: before.rev };
  return { ok: true, before, input, committer: m.email };
}

export async function trash(card: Card, caller: MemberCaller): Promise<Ok<{ trashedAt: number }> | Denied> {
  const before = card.meta.card();
  // Author only, through Access only (item B11); a member passes the trash.
  const a = memberOnly(card, caller, before, "pass", "author");
  if (!a.ok) return a;
  if (!before) return err("not_found");
  // Idempotent: keep the first trashedAt (the alarm is set for it); the Space calls and the fan-out run again, so
  // calling again also repairs rows the background sync missed and a fan-out that failed. They queue before the
  // await, in the run of the write.
  const at = before.trashedAt ?? card.now();
  const fresh = before.trashedAt === null;
  if (fresh) {
    card.meta.set({ [ARTIFACT_META.trashedAt]: String(at) });
    card.sockets.byeAll("deleted");
  }
  // Every follow through this card ends on its targets too (4.11 item 9).
  card.follows.fanOut(card.meta.edgeIds(), { from: before.id, mode: "cut" });
  const members = card.rows.members();
  card.space.sync(before.id, () => members.map((m) => card.space.of(m.email).markTrashed(before.id, at)));
  if (fresh) await card.ctx.storage.setAlarm(at + TRASH_TTL_MS);
  return { ok: true, trashedAt: at };
}

export async function restore(card: Card, caller: MemberCaller): Promise<Ok | Denied> {
  const before = card.meta.card();
  const a = memberOnly(card, caller, before, "pass", "author");
  if (!a.ok) return a;
  if (!before) return err("not_found");
  const wasTrashed = before.trashedAt !== null;
  if (before.trashedAt !== null) {
    // Once due, the alarm may have deleted R2 objects already (and failed before finishing): it must finish.
    if (card.purging || card.meta.purgeStarted() || card.now() >= before.trashedAt + TRASH_TTL_MS)
      return err("trashed");
    card.meta.delete(ARTIFACT_META.trashedAt);
  }
  // Also on the idempotent path, so calling again repairs Space rows; queued before the await, in the run of the write.
  const members = card.rows.members();
  card.space.sync(before.id, () => members.map((m) => card.space.of(m.email).restore(before.id)));
  if (wasTrashed) await card.ctx.storage.deleteAlarm();
  return { ok: true };
}

/**
 * The trash timer (decision 14): the only alarm this DO ever sets. Safe to run twice. A purge that fails is not
 * thrown back to the runtime, whose retries give out after a few tries: the alarm it re-armed before the first
 * delete runs it again, until it finishes.
 */
export async function alarm(card: Card): Promise<void> {
  const meta = card.meta.card();
  if (!meta || meta.trashedAt === null || card.purging) return;
  const due = meta.trashedAt + TRASH_TTL_MS;
  if (card.now() < due) {
    // Fired early (clock skew): keep the single timer armed.
    await card.ctx.storage.setAlarm(due);
    return;
  }
  // Members first: after deleteAll() nobody knows whose Space to clean.
  const members = card.rows.members();
  card.purging = true;
  try {
    // Written once per purge: the R2 deletes below cannot be undone, so neither can the trash.
    card.meta.markPurging(String(card.now()));
    // Armed before the first delete, so a run that throws or is cut off (wall-time limit) comes back on its own.
    // deleteAll() also deletes it. A failure up to here deleted nothing and is left to the runtime.
    await card.ctx.storage.setAlarm(card.now() + PURGE_RETRY_MS);
    try {
      for (const prefix of artifactPrefixes(meta.id)) await deletePrefix(card.env.BUCKET, prefix);
      // Awaited, after any queued Space call, so no late upsert brings a purged row back.
      await card.space.chain;
      await Promise.all(members.map((m) => card.space.of(m.email).remove(meta.id)));
      await card.ctx.storage.deleteAll();
      card.purged(card.now());
    } catch (e) {
      console.error("purge failed; the armed alarm retries it", meta.id, String(e));
    }
  } finally {
    card.purging = false;
  }
}
