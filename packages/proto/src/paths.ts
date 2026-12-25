// Document, collection and field paths (ARCHITECTURE 5.2): the guards and the helpers that split them. Total on
// any input.

import { matches } from "./ids.ts";
import {
  JSON_MAX_DEPTH,
  PATH_MAX_LENGTH,
  PATH_MAX_SEGMENTS,
  PATH_SEGMENT_RE,
  type CollectionPath,
  type DocPath,
  type FieldPath,
} from "./data.ts";

// ---------------------------------------------------------------------------------------------------------
// Paths

export const isPathSegment = /* @__PURE__ */ matches(PATH_SEGMENT_RE);

/** Segments of a valid document or collection path, or `null`. */
export function pathSegments(path: unknown): string[] | null {
  if (typeof path !== "string" || path.length === 0 || path.length > PATH_MAX_LENGTH) return null;
  const parts = path.split("/");
  if (parts.length > PATH_MAX_SEGMENTS) return null;
  for (const p of parts) if (!PATH_SEGMENT_RE.test(p)) return null;
  return parts;
}

/** Even number of valid segments, 2 to PATH_MAX_SEGMENTS. */
export function isDocPath(v: unknown): v is DocPath {
  const s = pathSegments(v);
  return s !== null && s.length % 2 === 0;
}

/** Odd number of valid segments, 1 to PATH_MAX_SEGMENTS - 1. */
export function isCollectionPath(v: unknown): v is CollectionPath {
  const s = pathSegments(v);
  return s !== null && s.length % 2 === 1;
}

/** Last segment of a path. Assumes a valid path. */
export function docIdOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** The collection a document belongs to (or the document a subcollection belongs to). Assumes validity. */
export function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
}

/**
 * Whether `docPath` is a direct child of `collectionPath`. A primary-key range scan on `collection/`
 * also returns documents of nested subcollections; this filters them out.
 */
export function isChildOf(docPath: string, collectionPath: string): boolean {
  const start = collectionPath.length + 1;
  return (
    docPath.length > start &&
    docPath.startsWith(collectionPath) &&
    docPath.charCodeAt(collectionPath.length) === 0x2f &&
    docPath.indexOf("/", start) === -1
  );
}

/** Dot-separated keys, each matching PATH_SEGMENT_RE and not `__proto__`, at most JSON_MAX_DEPTH keys. */
export function isFieldPath(v: unknown): v is FieldPath {
  if (typeof v !== "string" || v.length === 0 || v.length > JSON_MAX_DEPTH * 129) return false;
  const keys = v.split(".");
  if (keys.length > JSON_MAX_DEPTH) return false;
  for (const k of keys) if (k === "__proto__" || !PATH_SEGMENT_RE.test(k)) return false;
  return true;
}
