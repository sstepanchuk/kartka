// The R2 key layout (ARCHITECTURE 3.3): content in R2, the agent files' paths and
// types, the manifest, and the staged uploads.
//
// Keys:
//   a/<artifactId>/<rev>/<path>   agent HTML and files of one publish, rev = `v<version>-<nonce>` (proto ids)
//   f/<artifactId>/<fileId>       people's uploads
// u.kartka URLs (routes/content/serve.ts):
//   https://<content host>/<artifactId>/<contentToken>/<rev>/<path>       -> a/<artifactId>/<rev>/<path>
//   https://<content host>/<artifactId>/<contentToken>/<rev>/_f/<fileId>  -> f/<artifactId>/<fileId>
// The rev is in the URL so u.kartka never wakes the DO to learn the current version, and the edge cache key
// (no token in it) changes with every publish. The content token is signed for that rev (tokens/mac.ts), so it opens
// only that publish; on an upload URL the rev only names the token's rev (uploads are not versioned).
//
// Object metadata, written by whoever puts the object:
//   a/...: httpMetadata.contentType = assetContentType(path); customMetadata.sha256 = hex digest.
//   f/...: httpMetadata.contentType = the server-decided type; customMetadata.name = the file name.

import { FILE_MAX_BYTES } from "@kartka/proto/data";
import type { ArtifactId, FileId, Revision } from "@kartka/proto/ids";
import type { UploadId } from "../lib/upload-token.ts";

/** Relative path of an agent file: proto files.ts ASSET_PATH_RE, at most ASSET_PATH_MAX characters. */
export type AssetPath = string;
/** Every publish has this file; it is what the frame loads. */
export const ASSET_ENTRY = "index.html";
/** Files in one publish (index.html included). */
export const MANIFEST_MAX_FILES = 100;
/** One agent file: a photo or video uploaded out of band may be as large as a person's upload (9.8). */
export const ASSET_MAX_BYTES = FILE_MAX_BYTES;
/** All files of one publish together (ARCHITECTURE 7): ten full-size videos. */
export const VERSION_MAX_BYTES = 250 * 1024 * 1024;

/** One agent file of a publish. `sha256` is lowercase hex of the bytes; `type` is `assetContentType(path)`. */
type ManifestEntry = { path: AssetPath; size: number; type: string; sha256: string };

/** All files of one publish, sorted by `path`, exactly one `ASSET_ENTRY`. */
export type Manifest = ManifestEntry[];

/**
 * Served type by extension (lowercase, after the last `.`). The server decides types; anything not listed is
 * `application/octet-stream`. Text types carry `charset=utf-8`.
 */
const ASSET_TYPES: Readonly<Record<string, string>> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  xml: "application/xml; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  ico: "image/x-icon",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  // Phone formats, so a video or a voice note plays by its path (decision 57).
  mov: "video/quicktime",
  m4v: "video/x-m4v",
  "3gp": "video/3gpp",
  m4a: "audio/mp4",
  bmp: "image/bmp",
  flac: "audio/flac",
  aac: "audio/aac",
  wasm: "application/wasm",
  pdf: "application/pdf",
};
export const DEFAULT_ASSET_TYPE = "application/octet-stream";

export function assetContentType(path: AssetPath): string {
  const dot = path.lastIndexOf(".");
  const ext = dot < 0 || dot < path.lastIndexOf("/") ? "" : path.slice(dot + 1).toLowerCase();
  return ASSET_TYPES[ext] ?? DEFAULT_ASSET_TYPE;
}

/** Prefix of one publish: `a/<id>/<rev>/`. */
export function assetPrefix(id: ArtifactId, rev: Revision): string {
  return `a/${id}/${rev}/`;
}

/** Key of one agent file. `path` must be a valid `AssetPath`. */
export function assetKey(id: ArtifactId, rev: Revision, path: AssetPath): string {
  return `${assetPrefix(id, rev)}${path}`;
}

/** Key of one uploaded file. */
export function fileKey(id: ArtifactId, fileId: FileId): string {
  return `f/${id}/${fileId}`;
}

/** Every R2 prefix an artifact owns; the trash alarm lists and deletes each. */
export function artifactPrefixes(id: ArtifactId): [string, string] {
  return [`a/${id}/`, `f/${id}/`];
}

/** R2 prefix of staged uploads, outside every artifact's prefixes. */
export const STAGED_PREFIX = "up/";

/** Key of one staged upload: `up/<space id>/<upload id>`. */
export function stagedKey(spaceId: string, id: UploadId): string {
  return `${STAGED_PREFIX}${spaceId}/${id}`;
}
