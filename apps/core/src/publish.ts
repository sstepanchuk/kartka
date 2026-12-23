// Publishing agent files (ARCHITECTURE 9.3): kartka_publish and kartka_edit share one pipeline. Validate, clean and
// scan everything first, write one revision under a fresh prefix, then one DO call commits it. A failed or lost
// commit deletes the written prefix, and a successful one deletes the previous revision in the background, so R2
// keeps only the live version.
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
import { extractView, type Extract, type PublishExtract } from "./agent/extract.ts";
import {
  feedback,
  hasRoom,
  linkWarnings,
  needsOrphanCheck,
  notesTemplateError,
  orphanWarning,
  viewAnswer,
  withWarning,
  type AgentViewField,
  type LinkCheck,
} from "./agent/feedback.ts";
import {
  ASSET_ENTRY,
  ASSET_MAX_BYTES,
  ASSET_PATH_MAX,
  ASSET_PATH_RE,
  LINK_CHECKS_MAX,
  MANIFEST_MAX_FILES,
  TITLE_MAX,
  VERSION_MAX_BYTES,
  assetContentType,
  assetKey,
  assetPrefix,
  isUploadId,
  type ArtifactMeta,
  type Caller,
  type Manifest,
  type MemberCaller,
  type Reach,
  type StagedUpload,
  type UploadId,
} from "./contracts.ts";
import type { VersionExtras, VersionText } from "./images/types.ts";
import { scanLinks } from "./links.ts";
import type { McpDeps } from "./mcp/deps.ts";
import { ELISION_MARKER_RE, primeRead } from "./mcp/read.ts";
import { ToolFailure } from "./mcp/result.ts";
import { FINDINGS_MAX, scanName, scanText, type SecretFinding } from "./mcp/secrets.ts";
import type { MediaCleaner } from "./media/index.ts";

const MB = 1024 * 1024;
/** Inline files, and every file that is not media however it came: a page and its assets, not a file store. */
export const PUBLISH_FILE_MAX_BYTES = Math.min(2 * MB, ASSET_MAX_BYTES);
/** Inline bytes in one call (`text` and decoded `base64`). */
export const PUBLISH_TOTAL_MAX_BYTES = 10 * MB;
/** Files that are not media in one version, so the secret scan, the image list and kartka_read stay small. */
export const NON_MEDIA_VERSION_MAX_BYTES = 10 * MB;
/** MCP body cap: 10 MB of files as base64 plus JSON framing. */
export const MCP_MAX_BODY_BYTES = 16 * MB;
/**
 * R2 copies in flight at once. A `put` holds one of the Worker's six connections that wait for headers until R2
 * answers, so 4 leaves room for the next copy's `get` and for the DO calls (9.3 step 4).
 */
export const COPY_CONCURRENCY = 4;
/** customMetadata key on every object the pipeline writes: its media went through the cleaner. */
export const CLEANED_META = "cleaned";
/** Shortest base64 run of a data:image URI that is checked: a real photo is far longer, a template fragment not. */
const DATA_IMAGE_MIN_CHARS = 100;
// A data:image URI with base64 data, as HTML, CSS, JS or JSON may spell it ("\/" in JSON). Line breaks may wrap
// the data; a space ends it.
const DATA_IMAGE_RE = /data:image\\?\/([a-z.+-]{2,24});base64,((?:[A-Za-z0-9+=\r\n]|\\?\/)+)/gi;

/** One entry of kartka_publish `files` (and of kartka_edit `files`, without `keep`): `path` and exactly one source. */
export type FileInput = {
  path: string;
  text?: string | undefined;
  base64?: string | undefined;
  upload?: string | undefined;
  keep?: boolean | undefined;
};

/** A file whose bytes came inline, decoded, cleaned when it is media, hashed. */
export type InlineFile = {
  source: "inline";
  path: string;
  bytes: Uint8Array;
  type: string;
  sha256: string;
  /** Decoded text for text types (scanned for secrets, editable by kartka_edit); null for other files. */
  text: string | null;
};

/** A file of the new version as prepareFiles leaves it: inline bytes, or a reference resolved by the pipeline. */
export type PreparedFile =
  | InlineFile
  | { source: "upload"; path: string; type: string; upload: UploadId }
  | { source: "keep"; path: string; type: string };

export type EditInput = { old: string; new: string };

/** kartka_edit: replacements in one text file, files to add or replace, paths to delete; one new version. */
export type EditRequest = {
  path?: string | undefined;
  edits?: readonly EditInput[] | undefined;
  files?: readonly FileInput[] | undefined;
  delete?: readonly string[] | undefined;
};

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

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

export function isTextType(type: string): boolean {
  return (
    type.startsWith("text/") ||
    type.startsWith("application/json") ||
    type.startsWith("application/xml") ||
    type === "image/svg+xml"
  );
}

/** Types whose bytes are media or code containers, not text a secret could be pasted into. */
export function isBinaryType(type: string): boolean {
  if (type === "image/svg+xml") return false;
  return /^(?:image|font|audio|video)\//.test(type) || type === "application/wasm" || type === "application/pdf";
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

function decodeBase64(path: string, b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, "");
  if (clean.length % 4 === 1 || !BASE64_RE.test(clean)) {
    throw new ToolFailure("invalid", { path, reason: "base64 is not valid standard base64" });
  }
  let bin: string;
  try {
    bin = atob(clean);
  } catch {
    throw new ToolFailure("invalid", { path, reason: "base64 is not valid standard base64" });
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export function checkTitle(title: string): string {
  const t = title.trim();
  if (t.length === 0 || t.length > TITLE_MAX) {
    throw new ToolFailure("invalid", { field: "title", reason: `title must be 1 to ${TITLE_MAX} characters` });
  }
  return t;
}

function checkBaseVersion(baseVersion: number): void {
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 1 || baseVersion >= 999_999_999) {
    throw new ToolFailure("invalid", { field: "base_version", reason: "base_version is the version you edited (>= 1)" });
  }
}

function byPath<T extends { path: string }>(a: T, b: T): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function throwFindings(findings: readonly SecretFinding[]): void {
  if (findings.length === 0) return;
  throw new ToolFailure("secret_detected", {
    reason:
      "These files look like they contain credentials or access links. Everyone with a link can read a " +
      "published page, so remove them (keep secrets out of pages entirely) and publish again.",
    findings: findings.slice(0, FINDINGS_MAX),
  });
}

/** Scans one file that is not media as text (a .yaml or .sh must not pass as bytes); media only by name. */
function scanFile(path: string, type: string, text: string | null, bytes: Uint8Array, findings: SecretFinding[]): void {
  if (findings.length >= FINDINGS_MAX) return;
  const scanned = text ?? (isBinaryType(type) ? null : decoder.decode(bytes));
  if (scanned === null) scanName(path, findings);
  else scanText(path, scanned, findings);
}

/**
 * What the cleaner may remove from a data:image without a refusal: text and comments that charts and screenshots
 * carry (matplotlib writes `tEXt Software`), a time stamp, stale flags. Anything else (Exif, XMP, IPTC, MPF, C2PA,
 * unknown chunks, a second image) may hold a location.
 */
const DATA_IMAGE_HARMLESS = new Set(["text", "time", "comment", "flags", "extension"]);
/** PNG text chunks under these keywords hold a whole Exif, IPTC or XMP block (ImageMagick, Adobe). */
const PROFILE_KEYWORDS = ["Raw profile type", "XML:com.adobe.xmp"];

function hasLatin1(bytes: Uint8Array, text: string): boolean {
  const first = text.charCodeAt(0);
  for (let i = bytes.indexOf(first); i >= 0 && i + text.length <= bytes.length; i = bytes.indexOf(first, i + 1)) {
    let j = 1;
    while (j < text.length && bytes[i + j] === text.charCodeAt(j)) j++;
    if (j === text.length) return true;
  }
  return false;
}

/**
 * Photos inlined into a text file as data:image URIs (decision 56): each one of at least DATA_IMAGE_MIN_CHARS is
 * decoded and given to the cleaner. When the cleaner cannot check it, or would remove more than harmless text
 * (DATA_IMAGE_HARMLESS), the file is refused: text files are stored as written, so the agent uploads the image
 * and uses its path instead.
 */
export function checkDataImages(path: string, text: string, clean: MediaCleaner): void {
  if (!text.includes("data:image")) return;
  for (const m of text.matchAll(DATA_IMAGE_RE)) {
    const data = (m[2] ?? "").replace(/[\\\r\n]/g, "");
    if (data.length < DATA_IMAGE_MIN_CHARS) continue;
    let bin: string;
    try {
      bin = atob(data);
    } catch {
      // Not base64 a browser would decode either: it shows nothing.
      continue;
    }
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const out = clean(bytes, `image/${(m[1] ?? "").toLowerCase()}`);
    if (out.ok && out.removed.every((r) => DATA_IMAGE_HARMLESS.has(r))) {
      if (!out.removed.includes("text") || !PROFILE_KEYWORDS.some((k) => hasLatin1(bytes, k))) continue;
    }
    const why = out.ok ? `carries ${out.removed.join(", ")} metadata` : `cannot be checked (${out.reason})`;
    throw new ToolFailure("unsupported_media", {
      path,
      reason:
        `a data:image URI in this file ${why}. Text files are stored as written, so upload the image as a file ` +
        "(kartka_upload, or base64 under 2 MB) and use its path.",
    });
  }
}

/** Why new text that holds kartka_read's elision marker is refused (ARCHITECTURE 7.1). */
const ELIDED_NEW =
  "This text holds a marker that kartka_read put in place of a data: URI. Publishing it would lose that data. Change " +
  "the file with kartka_edit and keep the data: URI out of old and new, or read it with raw: true.";

/**
 * Validates every entry's path and source, decodes inline files, runs the media cleaner over every `base64` file
 * (it detects photos and videos by their bytes and passes anything else unchanged, so no inline file keeps its
 * location), scans inline files for secrets and hashes them. Uploads and keeps stay references for the pipeline.
 * Throws ToolFailure before anything is written. The result is sorted by path in code-unit order (the manifest
 * order the DO checks).
 */
export async function prepareFiles(
  files: readonly FileInput[],
  clean: MediaCleaner,
  /** Text files whose data:image URIs were checked already (kartka_edit checks only the text its edits add). */
  checked: ReadonlySet<string> = new Set(),
): Promise<PreparedFile[]> {
  if (files.length === 0) throw new ToolFailure("invalid", { reason: `files must include ${ASSET_ENTRY}` });
  if (files.length > MANIFEST_MAX_FILES) {
    throw new ToolFailure("too_large", { reason: `at most ${MANIFEST_MAX_FILES} files`, count: files.length });
  }
  const seen = new Set<string>();
  const out: PreparedFile[] = [];
  const inline: Omit<InlineFile, "sha256">[] = [];
  let total = 0;
  for (const f of files) {
    const path = f.path;
    if (typeof path !== "string" || path.length > ASSET_PATH_MAX || !ASSET_PATH_RE.test(path)) {
      throw new ToolFailure("invalid", {
        path,
        reason: "paths are [A-Za-z0-9._-] segments joined by '/', no '.' or '..' segment, not starting with '_'",
      });
    }
    if (seen.has(path)) throw new ToolFailure("invalid", { path, reason: "duplicate path" });
    seen.add(path);
    const hasText = typeof f.text === "string";
    const hasB64 = typeof f.base64 === "string";
    const hasUpload = f.upload !== undefined;
    const hasKeep = f.keep === true;
    if ([hasText, hasB64, hasUpload, hasKeep].filter(Boolean).length !== 1) {
      throw new ToolFailure("invalid", { path, reason: "give exactly one of text, base64, upload or keep: true" });
    }
    const type = assetContentType(path);
    if (hasUpload) {
      if (!isUploadId(f.upload)) throw new ToolFailure("invalid", { path, reason: "upload is an id from kartka_upload" });
      out.push({ source: "upload", path, type, upload: f.upload });
      continue;
    }
    if (hasKeep) {
      out.push({ source: "keep", path, type });
      continue;
    }
    // Refuse oversized input before encoding or decoding it: UTF-8 never has fewer bytes than UTF-16 code units,
    // and base64 decodes to 3/4 of its length.
    const lowerBound = hasText ? (f.text as string).length : Math.floor(((f.base64 as string).length * 3) / 4) - 3;
    if (lowerBound > PUBLISH_FILE_MAX_BYTES * (hasText ? 1 : 1.05)) {
      throw new ToolFailure("too_large", { path, max: PUBLISH_FILE_MAX_BYTES });
    }
    let bytes = hasText ? encoder.encode(f.text as string) : decodeBase64(path, f.base64 as string);
    if (bytes.byteLength > PUBLISH_FILE_MAX_BYTES) {
      throw new ToolFailure("too_large", { path, size: bytes.byteLength, max: PUBLISH_FILE_MAX_BYTES });
    }
    total += bytes.byteLength;
    if (total > PUBLISH_TOTAL_MAX_BYTES) {
      throw new ToolFailure("too_large", { reason: `at most ${PUBLISH_TOTAL_MAX_BYTES} bytes of text and base64 per call` });
    }
    if (hasB64) {
      const cleaned = clean(bytes, type);
      if (!cleaned.ok) throw new ToolFailure("unsupported_media", { path, reason: cleaned.reason });
      bytes = cleaned.bytes;
    }
    const text = hasText ? (f.text as string) : isTextType(type) ? decoder.decode(bytes) : null;
    // Text sent as base64 is checked too. A file kartka_edit changed also holds stored text: only its edits are checked (editArtifact).
    if (text !== null && !checked.has(path) && ELISION_MARKER_RE.test(text)) {
      throw new ToolFailure("invalid", { path, reason: ELIDED_NEW });
    }
    if (text !== null && !checked.has(path)) checkDataImages(path, text, clean);
    inline.push({ source: "inline", path, bytes, type, text });
  }
  if (!seen.has(ASSET_ENTRY)) throw new ToolFailure("invalid", { reason: `files must include ${ASSET_ENTRY}` });

  const findings: SecretFinding[] = [];
  for (const d of inline) scanFile(d.path, d.type, d.text, d.bytes, findings);
  throwFindings(findings);

  out.push(...(await Promise.all(inline.map(async (d): Promise<InlineFile> => ({ ...d, sha256: await sha256Hex(d.bytes) })))));
  return out.sort(byPath);
}

/** Lists and deletes every key under a prefix, in R2's 1000-key batches. */
export async function deletePrefix(bucket: R2Bucket, prefix: string): Promise<void> {
  let cursor: string | undefined;
  do {
    const page = await bucket.list(cursor === undefined ? { prefix } : { prefix, cursor });
    const keys = page.objects.map((o) => o.key);
    if (keys.length > 0) await bucket.delete(keys);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
}

// Whether `rev` is the artifact's live revision after a commit call threw: true, false, or null when unknown.
async function revIsLive(deps: McpDeps, id: ArtifactId, rev: Revision, caller: Caller): Promise<boolean | null> {
  try {
    const got = await deps.artifact(id).getMeta(caller);
    if (got.ok) return got.meta.rev === rev;
    return got.error === "not_found" ? false : null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------
// The pipeline

/** Where a file's bytes come from when the version is written. */
type Source =
  | { kind: "bytes"; bytes: Uint8Array }
  /**
   * An R2 object copied by streaming; `missing` is the failure when it is gone. `kept`: a file of base_version,
   * which may predate the media cleaner (CLEANED_META).
   */
  | { kind: "copy"; key: string; missing: () => Promise<ToolFailure>; kept: boolean };

/** One file of the new version, resolved: its manifest entry and where its bytes come from. */
type VersionFile = { path: string; type: string; size: number; sha256: string; text: string | null; source: Source };

type Target =
  | { kind: "new"; title: string }
  | {
      kind: "replace";
      id: ArtifactId;
      baseVersion: number;
      title?: string | undefined;
      base?: ArtifactMeta | undefined;
      /** The base text of index.html on a kartka_edit with edits to it: the previous extract on a cache miss. */
      baseEntry?: string | undefined;
    };

/** The live meta for an owner-level change of `baseVersion`: `conflict` when it is stale. 1 DO request. */
async function baseMeta(deps: McpDeps, caller: MemberCaller, id: ArtifactId, baseVersion: number): Promise<ArtifactMeta> {
  const got = await deps.artifact(id).getMeta(caller);
  if (!got.ok) throw new ToolFailure(got.error);
  const meta = got.meta;
  if (got.access.level !== "owner") throw new ToolFailure("forbidden");
  if (meta.trashedAt !== null) throw new ToolFailure("trashed");
  if (meta.version !== baseVersion) throw new ToolFailure("conflict", { version: meta.version, base_version: baseVersion });
  return meta;
}

/**
 * The failure for a file of base_version that is gone from R2. A commit that landed meanwhile deletes the old
 * revision's objects, so a stale base_version is told as `conflict` (what the agent knows how to handle), and only a
 * file missing from the live version as `not_found`.
 */
async function missingFromBase(deps: McpDeps, caller: MemberCaller, id: ArtifactId, baseVersion: number, path: string): Promise<ToolFailure> {
  try {
    const got = await deps.artifact(id).getMeta(caller);
    if (got.ok && got.meta.version !== baseVersion) {
      return new ToolFailure("conflict", { version: got.meta.version, base_version: baseVersion });
    }
  } catch {
    // Unknown: report what was seen.
  }
  return new ToolFailure("not_found", { path, reason: "file missing from storage; read the artifact again" });
}

/** One object's bytes, for a file that is not media (at most PUBLISH_FILE_MAX_BYTES). */
async function readSmall(bucket: R2Bucket, key: string, missing: () => Promise<ToolFailure>): Promise<Uint8Array> {
  const obj = await bucket.get(key);
  if (!obj) throw await missing();
  return new Uint8Array(await obj.arrayBuffer());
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
async function copyObject(bucket: R2Bucket, from: string, to: string, f: VersionFile, src: Source & { kind: "copy" }, reclean: Reclean): Promise<void> {
  const obj = await bucket.get(from);
  if (!obj) throw await src.missing();
  if (obj.size !== f.size) {
    await obj.body.cancel().catch(() => {});
    throw await src.missing();
  }
  const meta = (sha256: string) => ({ httpMetadata: { contentType: f.type }, customMetadata: { sha256, [CLEANED_META]: "1" } });
  if (src.kept && obj.customMetadata?.[CLEANED_META] !== "1") {
    await obj.body.cancel().catch(() => {});
    await reclean.one(async () => {
      const again = await bucket.get(from);
      if (!again) throw await src.missing();
      const bytes = new Uint8Array(await again.arrayBuffer());
      const out = reclean.clean(bytes, f.type);
      if (!out.ok) {
        throw new ToolFailure("unsupported_media", {
          path: f.path,
          reason: `this file was published before photos were cleaned and cannot be checked now: ${out.reason} Replace or delete it.`,
        });
      }
      if (out.bytes !== bytes) {
        f.size = out.bytes.byteLength;
        f.sha256 = await sha256Hex(out.bytes);
      }
      await bucket.put(to, out.bytes, meta(f.sha256));
    });
    return;
  }
  const { readable, writable } = new FixedLengthStream(f.size);
  try {
    await Promise.all([obj.body.pipeTo(writable), bucket.put(to, readable, meta(f.sha256))]);
  } catch (e) {
    await obj.body.cancel().catch(() => {});
    throw e;
  }
}

/** Runs `work` over `items`, at most `limit` at a time; waits for every started item, then throws the first error. */
async function inPool<T>(items: readonly T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  let failure: { e: unknown } | null = null;
  const runner = async (): Promise<void> => {
    while (failure === null && next < items.length) {
      const item = items[next++] as T;
      try {
        await work(item);
      } catch (e) {
        failure ??= { e };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runner));
  if (failure !== null) throw (failure as { e: unknown }).e;
}

/** Every file and extra under the new prefix; on any failure the prefix is deleted and the error passes on. */
async function writeVersion(
  bucket: R2Bucket,
  id: ArtifactId,
  rev: Revision,
  files: readonly VersionFile[],
  extras: readonly { name: string; body: string; contentType: string }[],
  clean: MediaCleaner,
): Promise<void> {
  type Job = (() => Promise<void>);
  const reclean: Reclean = { clean, one: serial() };
  const jobs: Job[] = [
    ...files.map((f): Job => {
      const to = assetKey(id, rev, f.path);
      const src = f.source;
      if (src.kind === "copy") return () => copyObject(bucket, src.key, to, f, src, reclean);
      return async () => {
        await bucket.put(to, src.bytes, { httpMetadata: { contentType: f.type }, customMetadata: { sha256: f.sha256, [CLEANED_META]: "1" } });
      };
    }),
    ...extras.map((x): Job => async () => {
      await bucket.put(`${assetPrefix(id, rev)}${x.name}`, x.body, { httpMetadata: { contentType: x.contentType } });
    }),
  ];
  try {
    await inPool(jobs, COPY_CONCURRENCY, (job) => job());
  } catch (e) {
    await deletePrefix(bucket, assetPrefix(id, rev));
    throw e;
  }
}

/**
 * Commits after the version is written. A refused commit (`ok: false`) deletes the prefix. A thrown commit may still
 * have committed (the DO commits before it syncs Spaces), so the prefix is deleted only once it is known not to be
 * live; when that cannot be told, the files stay (an orphan prefix is cheaper than a live page without files).
 */
async function commitOrDelete<T extends { ok: boolean }>(
  deps: McpDeps,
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

/** A commit refused for the day's upload ceiling (10.2 item 8): which ceiling, and when it resets. */
function artifactCeiling(): ToolFailure {
  return new ToolFailure("rate_limited", {
    scope: "artifact",
    reason:
      `this artifact takes at most ${UPLOAD_BYTES_PER_DAY_MAX / (1024 * MB)} GB or ${UPLOAD_FILES_PER_DAY_MAX} uploaded ` +
      "files per UTC day, people's uploads included; it resets at 00:00 UTC",
  });
}

/** The publish extract of index.html, or null when it throws: then the field is absent and the publish goes on. */
async function extractEntry(deps: McpDeps, html: string): Promise<PublishExtract | null> {
  try {
    return await deps.agentFeedback.extract(html);
  } catch (e) {
    console.error("publish: agent view extract failed:", e instanceof Error ? e.message : String(e));
    return null;
  }
}

/**
 * The `agent_view` field, after the commit (ARCHITECTURE 7). The new extract goes into the cache under the new rev.
 * The previous extract comes from the cache of the previous rev, which the publish before put there. On a miss, a
 * kartka_edit with edits extracts the base text it holds; any other publish goes without it. It is never read from
 * R2. The cache comes first because a cached extract equals a new pass over the same rev, and a pass over a large
 * page costs much CPU. Under the orphan_state trigger it costs one agentView request as the member, which logs no
 * open and makes no counts pass. Nothing here fails the publish: an error drops the warning, or the field. The
 * field keeps only what has something to say (viewAnswer), so it is often absent. Without a previous extract it
 * has the preview, as on a create: the server cannot tell how much the page changed.
 */
async function agentViewField(
  deps: McpDeps,
  caller: MemberCaller,
  next: PublishExtract,
  at: { id: ArtifactId; rev: Revision; created: boolean; previousRev: Revision | null; baseEntry: string | undefined },
  checks: Promise<LinkCheck[]> | null,
): Promise<AgentViewField | undefined> {
  try {
    deps.agentFeedback.writeCached(at.id, at.rev, next.view);
    let prev: Extract | null = null;
    if (at.previousRev !== null) prev = await deps.agentFeedback.readCached(at.id, at.previousRev);
    if (prev === null && at.baseEntry !== undefined) prev = await extractView(at.baseEntry).catch(() => null);
    let fb = feedback(next, prev);
    if (needsOrphanCheck(at.created, next.view, prev) && hasRoom(fb, "orphan_state")) {
      try {
        const got = await deps.artifact(at.id).agentView(caller);
        const w = got.ok && got.body.data ? orphanWarning(next.view, prev, got.body.data) : null;
        if (w) fb = withWarning(fb, w);
      } catch (e) {
        console.error("publish: orphan check failed:", e instanceof Error ? e.message : String(e));
      }
    }
    // Before viewAnswer, so a link warning alone still gives the field.
    if (checks !== null) for (const w of linkWarnings(await checks)) fb = withWarning(fb, w);
    return viewAnswer(fb);
  } catch (e) {
    console.error("publish: agent view feedback failed:", e instanceof Error ? e.message : String(e));
    return undefined;
  }
}

/**
 * The link checks (ARCHITECTURE 7): getMeta as the publisher on the first LINK_CHECKS_MAX edges that it vouches for,
 * all at once.
 * getMeta answers not_found both for a card that does not exist and for one where the publisher is not a member, so
 * the warnings never tell them apart. A trashed card counts as unknown too. A throw skips that edge; nothing here
 * fails the publish.
 */
async function linkChecks(deps: McpDeps, caller: MemberCaller, links: readonly ArtifactId[]): Promise<LinkCheck[]> {
  const email = caller.email.trim().toLowerCase();
  const one = async (id: ArtifactId): Promise<LinkCheck[]> => {
    try {
      const got = await deps.artifact(id).getMeta(caller);
      if (!got.ok || got.meta.trashedAt !== null) return [{ id, state: "unknown" }];
      const out: LinkCheck[] = [];
      if (got.meta.author !== email) out.push({ id, state: "not_yours" });
      if (got.meta.reach === null) out.push({ id, state: "not_reachable" });
      return out.length > 0 ? out : [{ id, state: "ok" }];
    } catch (e) {
      console.error("publish: link check failed:", e instanceof Error ? e.message : String(e));
      return [];
    }
  };
  return (await Promise.all(links.slice(0, LINK_CHECKS_MAX).map(one))).flat();
}

/** The pipeline of ARCHITECTURE 9.3 for a prepared file list (prepareFiles), shared by publish and edit. */
async function publishVersion(deps: McpDeps, caller: MemberCaller, target: Target, files: readonly PreparedFile[]): Promise<PublishResult> {
  const title = target.kind === "new" ? checkTitle(target.title) : target.title === undefined ? undefined : checkTitle(target.title);
  if (target.kind === "replace") checkBaseVersion(target.baseVersion);
  const id = target.kind === "new" ? newArtifactId() : target.id;
  const rev = newRevision(target.kind === "new" ? 1 : target.baseVersion + 1);

  // 1. Sources: the base manifest for kept files, the staged uploads for upload ids.
  const keeps = files.filter((f) => f.source === "keep");
  let base: ArtifactMeta | undefined;
  if (keeps.length > 0) {
    if (target.kind === "new") throw new ToolFailure("invalid", { path: keeps[0]?.path, reason: "keep needs ref and base_version" });
    base = target.base ?? (await baseMeta(deps, caller, id, target.baseVersion));
  }
  const uploadIds = files.flatMap((f) => (f.source === "upload" ? [f.upload] : []));
  const staged = new Map<string, StagedUpload>();
  if (uploadIds.length > 0) {
    // The claim leases the uploads to this publish (the rev is its nonce), so no other publish can use them too.
    const claim = await deps.space(caller.email).uploadsClaim(uploadIds, id, deps.now(), rev);
    if (!claim.ok) {
      const path = files.find((f) => f.source === "upload" && f.upload === claim.upload)?.path;
      throw new ToolFailure(claim.error, { path, upload: claim.upload, reason: claim.reason });
    }
    for (const u of claim.uploads) staged.set(u.id, u);
  }

  // A failure before the commit gives the leased uploads back at once; when the commit's outcome is unknown (it
  // threw), the lease is left to expire, so an upload is never both live and free.
  let outcomeUnknown = false;
  // The agent view (ARCHITECTURE 7): the extract of a new or changed index.html, and the rev it replaced.
  let next: PublishExtract | null = null;
  let previousRev: Revision | null = null;
  // The new version's edges that the publisher vouches for (4.11 item 3), for the link checks after the commit: every
  // edge of a new card; on a commit, the DO's `vouched`. An edge that another member added keeps that member as its
  // voucher, so a check as this publisher would tell nothing true about it.
  let vouched: ArtifactId[] = [];
  let result: PublishResult;
  try {
    result = await writeAndCommit();
  } catch (e) {
    if (uploadIds.length > 0 && !outcomeUnknown) {
      try {
        await deps.space(caller.email).uploadsRelease(uploadIds, rev);
      } catch (r) {
        console.error("publish: releasing uploads failed:", r instanceof Error ? r.message : String(r));
      }
    }
    throw e;
  }

  // The files this call wrote are what the agent reads or searches next: their kartka_read text goes in the cache.
  for (const f of files) if (f.source === "inline" && isTextType(f.type)) primeRead(deps.cache, deps.defer, result.id, result.rev, f.path, f.bytes);

  // 6. Single use, after the answer (7.1). A failure leaves them `stored` (leased until the lease ends); a second
  // use would only copy them again.
  if (uploadIds.length > 0) {
    deps.defer(
      deps
        .space(caller.email)
        .uploadsUse(uploadIds, deps.now())
        .catch((e: unknown) => console.error("publish: marking uploads used failed:", e instanceof Error ? e.message : String(e))),
    );
  }
  if (next !== null) {
    const baseEntry = target.kind === "replace" ? target.baseEntry : undefined;
    // The link checks start first: their DO requests run while the feedback is built.
    const checks = vouched.length > 0 ? linkChecks(deps, caller, vouched) : null;
    const fb = await agentViewField(deps, caller, next, { id, rev, created: target.kind === "new", previousRev, baseEntry }, checks);
    if (fb !== undefined) result.agentView = fb;
  }
  return result;

  async function writeAndCommit(): Promise<PublishResult> {
    const version: VersionFile[] = [];
    let uploadedBytes = 0;
    for (const f of files) {
      if (f.source === "inline") {
        version.push({ path: f.path, type: f.type, size: f.bytes.byteLength, sha256: f.sha256, text: f.text, source: { kind: "bytes", bytes: f.bytes } });
      } else if (f.source === "upload") {
        const u = staged.get(f.upload);
        if (!u) throw new ToolFailure("not_found", { path: f.path, upload: f.upload, reason: "no such upload: call kartka_upload again" });
        if (u.path !== f.path) {
          throw new ToolFailure("invalid", { path: f.path, upload: f.upload, reason: `this upload was declared for ${u.path}` });
        }
        const missing = async () =>
          new ToolFailure("not_found", { path: f.path, upload: f.upload, reason: "the uploaded bytes are gone: call kartka_upload again" });
        version.push({ path: f.path, type: f.type, size: u.size, sha256: u.sha256, text: null, source: { kind: "copy", key: u.key, missing, kept: false } });
        uploadedBytes += u.size;
      } else {
        const m = base?.manifest.find((e) => e.path === f.path);
        if (!base || !m || target.kind !== "replace") throw new ToolFailure("not_found", { path: f.path, reason: "keep: no such file in base_version; kartka_read {ref} lists the files" });
        const missing = () => missingFromBase(deps, caller, id, target.baseVersion, f.path);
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
      if (f.size > max) throw new ToolFailure("too_large", { path: f.path, size: f.size, max });
      total += f.size;
      if (!media) nonMedia += f.size;
    }
    if (nonMedia > NON_MEDIA_VERSION_MAX_BYTES) {
      throw new ToolFailure("too_large", { reason: `at most ${NON_MEDIA_VERSION_MAX_BYTES} bytes of files that are not media per version` });
    }
    if (total > VERSION_MAX_BYTES) throw new ToolFailure("too_large", { reason: `at most ${VERSION_MAX_BYTES} bytes per version` });

    // Files that are not media are read once (at most 2 MB each): uploaded ones for the secret scan and the
    // data:image check, kept text files for the image list. Their bytes are then put, not copied.
    const findings: SecretFinding[] = [];
    await inPool(version, COPY_CONCURRENCY, async (f) => {
      const src = f.source;
      if (src.kind !== "copy" || isBinaryType(f.type)) return;
      const fromUpload = !src.kept;
      if (!fromUpload && !isTextType(f.type)) return;
      const bytes = await readSmall(deps.bucket, src.key, src.missing);
      f.source = { kind: "bytes", bytes };
      f.text = isTextType(f.type) ? decoder.decode(bytes) : null;
      if (fromUpload) {
        scanFile(f.path, f.type, f.text, bytes, findings);
        if (f.text !== null && ELISION_MARKER_RE.test(f.text)) throw new ToolFailure("invalid", { path: f.path, reason: ELIDED_NEW });
        if (f.text !== null) checkDataImages(f.path, f.text, deps.clean);
      }
    });
    throwFindings(findings);

    // The agent view extract of a new or changed index.html (ARCHITECTURE 7). `{{` in its notes refuses here,
    // before any R2 write; everything else only warns, after the commit.
    if (entry !== undefined && entryChanged && entry.text !== null) {
      next = await extractEntry(deps, entry.text);
      const why = next === null ? null : notesTemplateError(next);
      if (why !== null) throw new ToolFailure("invalid", { path: ASSET_ENTRY, reason: why });
    }

    // 3. The version's extra objects (the image list, 9.9) from every text file, in manifest order.
    const texts: VersionText[] = version.flatMap((f) => (f.text === null || !isTextType(f.type) ? [] : [{ path: f.path, type: f.type, text: f.text }]));
    const extras = deps.versionExtras(texts);
    // The edges (4.11 item 1) from the same texts: every text file of the version, kept ones included. The reach
    // (4.11 item 2) only with a new or changed index.html: null when its extract threw (fail closed); else not sent,
    // and the DO keeps the stored value.
    const links = scanLinks(texts, id);
    const linkInput: { links: ArtifactId[]; reach?: Reach | null } = { links };
    if (entry !== undefined && entryChanged) linkInput.reach = next?.reach ?? null;

    // 4. Write, 5. commit. The manifest is built after the write: a kept file cleaned on the way has a new size.
    await writeVersion(deps.bucket, id, rev, version, extras, deps.clean);
    const manifest: Manifest = version.map((f) => ({ path: f.path, size: f.size, type: f.type, sha256: f.sha256 }));
    const uploaded = uploadIds.length > 0 ? { uploaded: { files: uploadIds.length, bytes: uploadedBytes } } : {};
    const commit = async <T extends { ok: boolean }>(fn: () => Promise<T>): Promise<T> => {
      try {
        return await commitOrDelete(deps, id, rev, caller, fn);
      } catch (e) {
        outcomeUnknown = true;
        throw e;
      }
    };
    if (target.kind === "new") {
      const res = await commit(() =>
        deps.artifact(id).create({ id, title: title as string, author: caller.email, rev, manifest, ...uploaded, ...linkInput }),
      );
      if (!res.ok) throw res.error === "rate_limited" ? artifactCeiling() : new ToolFailure(res.error);
      vouched = links;
      return { id, title: res.meta.title, version: res.meta.version, rev, manifest: res.meta.manifest };
    }
    const input = { baseVersion: target.baseVersion, rev, manifest, ...(title === undefined ? {} : { title }), ...uploaded, ...linkInput };
    const res = await commit(() => deps.artifact(id).commitVersion(caller, input));
    if (!res.ok) {
      if (res.error === "conflict") throw new ToolFailure("conflict", { version: res.version, base_version: target.baseVersion });
      if (res.error === "rate_limited") throw artifactCeiling();
      throw new ToolFailure(res.error);
    }
    deps.defer(deletePrefix(deps.bucket, assetPrefix(id, res.previousRev)));
    previousRev = res.previousRev;
    vouched = res.vouched;
    return { id, title: res.meta.title, version: res.meta.version, rev, manifest: res.meta.manifest };
  }
}

/** First publish: a new id, version 1, the caller as author. 1 DO request (the Space row is written by the DO). */
export async function publishNew(deps: McpDeps, author: MemberCaller, title: string, files: readonly PreparedFile[]): Promise<PublishResult> {
  return publishVersion(deps, author, { kind: "new", title }, files);
}

/** Replaces every file of an existing artifact. `conflict` carries the current version. */
export async function publishReplace(
  deps: McpDeps,
  caller: MemberCaller,
  id: ArtifactId,
  baseVersion: number,
  files: readonly PreparedFile[],
  title?: string,
): Promise<PublishResult> {
  return publishVersion(deps, caller, { kind: "replace", id, baseVersion, title }, files);
}

/** Reads one published file's bytes from R2. */
export async function readAsset(bucket: R2Bucket, meta: ArtifactMeta, path: string): Promise<Uint8Array> {
  const obj = await bucket.get(assetKey(meta.id, meta.rev, path));
  if (!obj) throw new ToolFailure("not_found", { path, reason: "file missing from storage; read it again" });
  return new Uint8Array(await obj.arrayBuffer());
}

/** Applies exact replacements in order; each `old` must occur exactly once in the text as it is at that point. */
export function applyEdits(text: string, edits: readonly EditInput[], path: string): string {
  let out = text;
  edits.forEach((e, index) => {
    if (e.old.length === 0) throw new ToolFailure("invalid", { path, index, reason: "old must not be empty" });
    const first = out.indexOf(e.old);
    if (first < 0) {
      throw new ToolFailure("edit_not_found", { path, index, reason: "old text does not occur; kartka_read {ref, find} shows the current text" });
    }
    if (out.indexOf(e.old, first + 1) >= 0) {
      let count = 0;
      for (let at = out.indexOf(e.old); at >= 0; at = out.indexOf(e.old, at + 1)) count++;
      throw new ToolFailure("edit_ambiguous", {
        path,
        index,
        occurrences: count,
        reason: "old text occurs more than once; include more surrounding text",
      });
    }
    out = out.slice(0, first) + e.new + out.slice(first + e.old.length);
  });
  return out;
}

/**
 * kartka_edit: replacements in one text file (`path`, default index.html), files added or replaced, paths deleted,
 * every other file kept; one new version through the same pipeline. Reads only the edited file and the files the
 * pipeline needs as text. Fails with `conflict` before touching R2 when base_version is already stale.
 */
export async function editArtifact(
  deps: McpDeps,
  caller: MemberCaller,
  id: ArtifactId,
  baseVersion: number,
  req: EditRequest,
): Promise<PublishResult> {
  checkBaseVersion(baseVersion);
  const edits = req.edits ?? [];
  const files = req.files ?? [];
  const deletes = req.delete ?? [];
  if (edits.length === 0 && files.length === 0 && deletes.length === 0) {
    throw new ToolFailure("invalid", { reason: "give edits, files or delete" });
  }
  if (req.path !== undefined && edits.length === 0) {
    throw new ToolFailure("invalid", { field: "path", reason: "path names the file that edits change; give edits too" });
  }
  const editPath = edits.length > 0 ? (req.path ?? ASSET_ENTRY) : null;
  const named = new Set<string>();
  for (const p of [...(editPath === null ? [] : [editPath]), ...files.map((f) => f.path), ...deletes]) {
    if (named.has(p)) throw new ToolFailure("invalid", { path: p, reason: "each path at most once in path, files and delete" });
    named.add(p);
  }
  for (const f of files) {
    if (f.keep !== undefined) throw new ToolFailure("invalid", { path: f.path, reason: "kartka_edit keeps every file it does not change; drop keep" });
  }
  if (deletes.includes(ASSET_ENTRY)) throw new ToolFailure("invalid", { path: ASSET_ENTRY, reason: `${ASSET_ENTRY} cannot be deleted` });
  edits.forEach((e, index) => {
    if (ELISION_MARKER_RE.test(e.old)) {
      throw new ToolFailure("invalid", {
        path: editPath,
        index,
        reason:
          "old holds the elided-data marker from kartka_read, which is not in the stored file. Pick old text without it, " +
          "or read the file with raw: true.",
      });
    }
    if (ELISION_MARKER_RE.test(e.new)) throw new ToolFailure("invalid", { path: editPath, index, reason: ELIDED_NEW });
  });

  const meta = await baseMeta(deps, caller, id, baseVersion);
  for (const p of deletes) {
    if (!meta.manifest.some((m) => m.path === p)) throw new ToolFailure("not_found", { path: p, reason: "no such file in this artifact; kartka_read {ref} lists the files" });
  }
  const inputs: FileInput[] = [...files];
  let baseEntry: string | undefined;
  if (editPath !== null) {
    const target = meta.manifest.find((m) => m.path === editPath);
    if (!target) throw new ToolFailure("not_found", { path: editPath, reason: "no such file in this artifact; kartka_read {ref} lists the files" });
    if (!isTextType(target.type)) throw new ToolFailure("invalid", { path: editPath, reason: "only text files can be edited" });
    let raw: Uint8Array;
    try {
      raw = await readAsset(deps.bucket, meta, editPath);
    } catch (e) {
      // A commit that landed meanwhile deletes base_version's objects: that is a conflict, not a missing file.
      if (e instanceof ToolFailure && e.error === "not_found") throw await missingFromBase(deps, caller, id, baseVersion, editPath);
      throw e;
    }
    const text = decoder.decode(raw);
    if (editPath === ASSET_ENTRY) baseEntry = text;
    // Only the text the edits add is new: a photo already in the file does not block a fix elsewhere in it (15).
    for (const e of edits) checkDataImages(editPath, e.new, deps.clean);
    inputs.push({ path: editPath, text: applyEdits(text, edits, editPath) });
  }
  for (const m of meta.manifest) if (!named.has(m.path)) inputs.push({ path: m.path, keep: true });
  const checked = new Set(editPath === null ? [] : [editPath]);
  const target: Target = { kind: "replace", id, baseVersion, base: meta, baseEntry };
  return publishVersion(deps, caller, target, await prepareFiles(inputs, deps.clean, checked));
}
