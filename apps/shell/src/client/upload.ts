// A page's file upload (ARCHITECTURE 9.5): one POST of the blob to the card's files route, with the card's
// credential (the link token, or in chat a view session) in the Authorization header, the frame never sees it.

import { ERROR_CODES, FILE_MAX_BYTES, type ErrorCode } from "@kartka/proto/data";
import { isFileId } from "@kartka/proto/ids";
import { isPlainObject } from "@kartka/proto/json";
import { encodeFileName, FILE_NAME_HEADER } from "../paths.ts";
import { appError } from "./cache.ts";
import type { ShellDeps } from "./hooks.ts";

/**
 * Upload HTTP failure to a page error code: the Worker's JSON `error` when it is one, else by status. A 404 on
 * `/api/<id>/files` is the card that what the person holds no longer reaches (the path is fixed, so never a bad id):
 * a dead link or a follow, `revoked` ("this link no longer works", decision 119), not a missing document.
 */
export function uploadErrorCode(status: number, body: unknown): ErrorCode {
  const named = isPlainObject(body) ? body["error"] : undefined;
  if (named === "trashed" || named === "not_found") return "revoked";
  if (typeof named === "string" && (ERROR_CODES as readonly string[]).includes(named)) return named as ErrorCode;
  if (status === 401 || status === 410 || status === 404) return "revoked";
  if (status === 403) return "forbidden";
  if (status === 413) return "too_large";
  if (status === 429) return "rate_limited";
  // 415: a photo or video the server could not clean (HEIC, a broken file; ARCHITECTURE 9.5).
  if (status === 400 || status === 411 || status === 415) return "invalid";
  return "offline";
}

/**
 * Uploads `blob` for the page (after the dispatch's level gate): the file's id, or an AppError. Over FILE_MAX_BYTES
 * is `too_large` and an empty file `invalid`, before any request. A 401 tells the access (in chat the session is
 * dead: the next one is new).
 */
export async function upload(deps: ShellDeps, blob: Blob, name: string, type: string): Promise<{ id: string }> {
  if (blob.size > FILE_MAX_BYTES) throw appError("too_large");
  if (blob.size === 0) throw appError("invalid");
  let res: Response;
  try {
    // The link token, or in chat a session with at least a minute left (9.7 step 7).
    const token = await deps.access.uploadToken();
    res = await deps.fetch(deps.uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        [FILE_NAME_HEADER]: encodeFileName(name),
        "Content-Type": type === "" ? "application/octet-stream" : type,
      },
      body: blob,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
  } catch {
    throw appError("offline");
  }
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    if (res.status === 401) deps.access.refused();
    throw appError(uploadErrorCode(res.status, body));
  }
  const id = isPlainObject(body) ? body["id"] : undefined;
  if (!isFileId(id)) throw appError("invalid");
  // Only the id: rt builds the URL from its own address (the Worker's `url` is for other HTTP clients).
  return { id };
}
