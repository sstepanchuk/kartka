// The content host's URLs (core contracts/r2-keys.ts), host-free: the base of one publish,
// `<origin>/<id>/<content token>/<rev>/`, and an upload under it, `_f/<file id>`. site address.ts names this
// deployment's content origin; rt builds the same URLs from the frame's own address.

import { isArtifactId, isFileId, isRevision, type ArtifactId, type FileId, type Revision } from "./ids.ts";

/**
 * An agent file of one publish on the content host at `origin` (core contracts/r2-keys.ts); `path` is relative,
 * without a leading slash. With the default empty path this is the frame's base URL, so relative URLs in the page
 * keep the rev.
 */
export function contentUrlAt(origin: string, id: ArtifactId, contentToken: string, rev: Revision, path = ""): string {
  return `${origin}/${id}/${contentToken}/${rev}/${path}`;
}

/**
 * A person's uploaded file on the content host. Uploads are not versioned, but the content token is bound to a rev,
 * so the URL names the rev the token was minted for: the current one when the URL is made.
 */
export function contentFileUrlAt(
  origin: string,
  id: ArtifactId,
  contentToken: string,
  rev: Revision,
  fileId: FileId,
): string {
  return contentUrlAt(origin, id, contentToken, rev, `_f/${fileId}`);
}

/**
 * A path of the content host (U5; core contracts/r2-keys.ts): an agent file of one publish, or a person's upload
 * under `_f/`. `path` is the rest of the path as the URL parser left it (relative, maybe empty): the content route
 * checks it against the asset path grammar (files.ts ASSET_PATH_RE), as the shell host's routes
 * check their tokens.
 */
export type ContentPath =
  | {
      readonly kind: "content";
      readonly id: ArtifactId;
      readonly ct: string;
      readonly rev: Revision;
      readonly path: string;
    }
  | {
      readonly kind: "file";
      readonly id: ArtifactId;
      readonly ct: string;
      readonly rev: Revision;
      readonly fileId: FileId;
    };

/**
 * `<id>/<ct>/<rev>/<path>` or `<id>/<ct>/<rev>/_f/<file id>` from a path's segments (without the leading empty one):
 * an artifact id, a content token that is not empty, a revision, then at least one segment. An asset path never
 * starts with `_`, so the two kinds cannot be confused. Null for anything else.
 */
export function contentPath(segs: readonly string[]): ContentPath | null {
  const [id, ct = "", rev, fourth, fileId] = segs;
  if (segs.length < 4 || !isArtifactId(id) || ct === "" || !isRevision(rev)) return null;
  if (fourth !== "_f") return { kind: "content", id, ct, rev, path: segs.slice(3).join("/") };
  return segs.length === 5 && isFileId(fileId) ? { kind: "file", id, ct, rev, fileId } : null;
}

/** The URL of a content path on the content host at `origin`. */
export function contentPathUrl(origin: string, p: ContentPath): string {
  return p.kind === "file"
    ? contentFileUrlAt(origin, p.id, p.ct, p.rev, p.fileId)
    : contentUrlAt(origin, p.id, p.ct, p.rev, p.path);
}
