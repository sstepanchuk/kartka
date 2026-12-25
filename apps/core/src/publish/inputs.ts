// The publish inputs (ARCHITECTURE 9.3 step 1): the size bounds, the type classes, and prepareFiles, which validates,
// decodes, cleans, scans and hashes the files of kartka_publish and kartka_edit before anything is written; the
// checks of a title, a base_version, the secret scan's findings and the data:image photos in text files. Each check
// returns its refusal (publish/refusal.ts).

import { TITLE_MAX } from "@kartka/proto/ids";
import { ASSET_PATH_MAX, ASSET_PATH_RE } from "@kartka/proto/files";
import { ASSET_ENTRY, ASSET_MAX_BYTES, assetContentType, MANIFEST_MAX_FILES } from "../contracts/r2-keys.ts";
import { sha256Hex } from "../lib/bytes.ts";
import { isUploadId, type UploadId } from "../lib/upload-token.ts";
import type { Ok } from "../contracts/fault.ts";
import type { MediaCleaner } from "../media/index.ts";
import { decodeText, ELISION_MARKER_RE } from "./read-cache.ts";
import { refused, type Refused } from "./refusal.ts";
import { FINDINGS_MAX, scanName, scanText, type SecretFinding } from "./secrets.ts";

const MB = 1024 * 1024;

/** Inline files, and every file that is not media however it came: a page and its assets, not a file store. */
export const PUBLISH_FILE_MAX_BYTES = Math.min(2 * MB, ASSET_MAX_BYTES);
/** Inline bytes in one call (`text` and decoded `base64`). */
export const PUBLISH_TOTAL_MAX_BYTES = 10 * MB;
/** Files that are not media in one version, so the secret scan, the image list and kartka_read stay small. */
export const NON_MEDIA_VERSION_MAX_BYTES = 10 * MB;

/** Shortest base64 run of a data:image URI that is checked: a real photo is far longer, a template fragment not. */
const DATA_IMAGE_MIN_CHARS = 100;
// A data:image URI with base64 data, as HTML, CSS, JS or JSON may spell it ("\/" in JSON). Line breaks may wrap
// the data; a space ends it.
const DATA_IMAGE_RE = /data:image\\?\/([a-z.+-]{2,24});base64,((?:[A-Za-z0-9+=\r\n]|\\?\/)+)/gi;

/**
 * One entry of `files` in kartka_publish and kartka_edit: `path` and exactly one source. `keep` only in kartka_edit
 * with `replace: true` (decision 117).
 */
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

const encoder = new TextEncoder();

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
const BASE64_BAD = "base64 is not valid standard base64";

/** Standard base64 (white space ignored) as bytes; null when it is not. */
function decodeBase64(b64: string): Uint8Array | null {
  const clean = b64.replace(/\s+/g, "");
  if (clean.length % 4 === 1 || !BASE64_RE.test(clean)) return null;
  let bin: string;
  try {
    bin = atob(clean);
  } catch {
    return null;
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** The title, trimmed: 1 to TITLE_MAX characters. */
export function checkTitle(title: string): Ok<{ title: string }> | Refused {
  const t = title.trim();
  if (t.length === 0 || t.length > TITLE_MAX) {
    return refused("invalid", { field: "title", reason: `title must be 1 to ${TITLE_MAX} characters` });
  }
  return { ok: true, title: t };
}

export function checkBaseVersion(baseVersion: number): Refused | null {
  if (!Number.isSafeInteger(baseVersion) || baseVersion < 1 || baseVersion >= 999_999_999) {
    return refused("invalid", { field: "base_version", reason: "base_version is the version you edited (>= 1)" });
  }
  return null;
}

function byPath<T extends { path: string }>(a: T, b: T): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

/** The refusal of the secret scan's findings; null when there are none. */
export function secretsRefusal(findings: readonly SecretFinding[]): Refused | null {
  if (findings.length === 0) return null;
  return refused("secret_detected", {
    reason:
      "These files look like they contain credentials or access links. Everyone with a link can read a " +
      "published page, so remove them (keep secrets out of pages entirely) and publish again.",
    findings: findings.slice(0, FINDINGS_MAX),
  });
}

/** Scans one file that is not media as text (a .yaml or .sh must not pass as bytes); media only by name. */
export function scanFile(
  path: string,
  type: string,
  text: string | null,
  bytes: Uint8Array,
  findings: SecretFinding[],
): void {
  if (findings.length >= FINDINGS_MAX) return;
  const scanned = text ?? (isBinaryType(type) ? null : decodeText(bytes));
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
 * and uses its path instead. Null: every photo passed.
 */
export function checkDataImages(path: string, text: string, clean: MediaCleaner): Refused | null {
  if (!text.includes("data:image")) return null;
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
    return refused("unsupported_media", {
      path,
      reason:
        `a data:image URI in this file ${why}. Text files are stored as written, so upload the image as a file ` +
        "(kartka_upload, or base64 under 2 MB) and use its path.",
    });
  }
  return null;
}

/** Why new text that holds kartka_read's elision marker is refused (ARCHITECTURE 7.1). */
export const ELIDED_NEW =
  "This text holds a marker that kartka_read put in place of a data: URI. Publishing it would lose that data. Change " +
  "the file with kartka_edit and keep the data: URI out of old and new, or read it with raw: true.";

/** The refusal of a text that holds kartka_read's elision marker (7.1); null when it holds none. */
export function elidedRefusal(path: string, text: string): Refused | null {
  return ELISION_MARKER_RE.test(text) ? refused("invalid", { path, reason: ELIDED_NEW }) : null;
}

/** A file set without index.html. */
const NO_ENTRY = `files must include ${ASSET_ENTRY}`;

/**
 * Validates every entry's path and source, decodes inline files, runs the media cleaner over every `base64` file
 * (it detects photos and videos by their bytes and passes anything else unchanged, so no inline file keeps its
 * location), scans inline files for secrets and hashes them. Uploads and keeps stay references for the pipeline.
 * The first refusal comes back before anything is written. The files are sorted by path in code-unit order (the
 * manifest order the DO checks).
 */
export async function prepareFiles(
  files: readonly FileInput[],
  clean: MediaCleaner,
  /** Text files whose data:image URIs were checked already (kartka_edit checks only the text its edits add). */
  checked: ReadonlySet<string> = new Set(),
): Promise<Ok<{ files: PreparedFile[] }> | Refused> {
  if (files.length === 0) return refused("invalid", { reason: NO_ENTRY });
  if (files.length > MANIFEST_MAX_FILES) {
    return refused("too_large", { reason: `at most ${MANIFEST_MAX_FILES} files`, count: files.length });
  }
  const seen = new Set<string>();
  const out: PreparedFile[] = [];
  const inline: Omit<InlineFile, "sha256">[] = [];
  let total = 0;
  for (const f of files) {
    const path = f.path;
    if (typeof path !== "string" || path.length > ASSET_PATH_MAX || !ASSET_PATH_RE.test(path)) {
      return refused("invalid", {
        path,
        reason: "paths are [A-Za-z0-9._-] segments joined by '/', no '.' or '..' segment, not starting with '_'",
      });
    }
    if (seen.has(path)) return refused("invalid", { path, reason: "duplicate path" });
    seen.add(path);
    const hasText = typeof f.text === "string";
    const hasB64 = typeof f.base64 === "string";
    const hasUpload = f.upload !== undefined;
    const hasKeep = f.keep === true;
    if ([hasText, hasB64, hasUpload, hasKeep].filter(Boolean).length !== 1) {
      return refused("invalid", { path, reason: "give exactly one of text, base64, upload or keep: true" });
    }
    const type = assetContentType(path);
    if (hasUpload) {
      if (!isUploadId(f.upload)) return refused("invalid", { path, reason: "upload is an id from kartka_upload" });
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
      return refused("too_large", { path, max: PUBLISH_FILE_MAX_BYTES });
    }
    let bytes = hasText ? encoder.encode(f.text as string) : decodeBase64(f.base64 as string);
    if (bytes === null) return refused("invalid", { path, reason: BASE64_BAD });
    if (bytes.byteLength > PUBLISH_FILE_MAX_BYTES) {
      return refused("too_large", { path, size: bytes.byteLength, max: PUBLISH_FILE_MAX_BYTES });
    }
    total += bytes.byteLength;
    if (total > PUBLISH_TOTAL_MAX_BYTES) {
      return refused("too_large", { reason: `at most ${PUBLISH_TOTAL_MAX_BYTES} bytes of text and base64 per call` });
    }
    if (hasB64) {
      const cleaned = clean(bytes, type);
      if (!cleaned.ok) return refused("unsupported_media", { path, reason: cleaned.reason });
      bytes = cleaned.bytes;
    }
    const text = hasText ? (f.text as string) : isTextType(type) ? decodeText(bytes) : null;
    // Text sent as base64 is checked too. A file kartka_edit changed also holds stored text: only its edits are checked (editArtifact).
    if (text !== null && !checked.has(path)) {
      const bad = elidedRefusal(path, text) ?? checkDataImages(path, text, clean);
      if (bad !== null) return bad;
    }
    inline.push({ source: "inline", path, bytes, type, text });
  }
  if (!seen.has(ASSET_ENTRY)) return refused("invalid", { reason: NO_ENTRY });

  const findings: SecretFinding[] = [];
  for (const d of inline) scanFile(d.path, d.type, d.text, d.bytes, findings);
  const found = secretsRefusal(findings);
  if (found !== null) return found;

  out.push(
    ...(await Promise.all(inline.map(async (d): Promise<InlineFile> => ({ ...d, sha256: await sha256Hex(d.bytes) })))),
  );
  return { ok: true, files: out.sort(byPath) };
}
