// The files people upload to a card (9.5): the `files` rows (the bytes are in R2, routes/people/upload.ts), each
// counted in the day's upload ceiling (budget.ts).

import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { isNonNegativeInt } from "@kartka/proto/guards";
import { isPlainObject } from "@kartka/proto/json";
import { isFileId, type FileId, type Revision } from "@kartka/proto/ids";
import { LIST_FILES_LIMIT_MAX, type Caller, type FileRow, type FilesPage } from "../../contracts/artifact-rpc.ts";
import type { Denied, Err, Invalid, Ok } from "../../contracts/fault.ts";
import { PERSON_ROUTE } from "../../domain/policy.ts";
import { byOf, need } from "./access.ts";
import type { Card } from "./card.ts";
import { err, isText } from "./input.ts";

const FILE_NAME_MAX = 255;
const FILE_TYPE_MAX = 255;
const FILE_COLS = "SELECT id, name, type, size, by, at FROM files";

type FileSql = { id: string; name: string; type: string; size: number; by: string; at: number };
type FileInput = { id: FileId; name: string; type: string; size: number };

function toFile(r: FileSql): FileRow {
  return { id: r.id as FileId, name: r.name, type: r.type, size: r.size, by: r.by, at: r.at };
}

/** A file's size: whole bytes, at most FILE_MAX_BYTES. */
function isFileSize(v: unknown): v is number {
  return isNonNegativeInt(v) && v <= FILE_MAX_BYTES;
}

function isFileInput(v: unknown): v is FileInput {
  if (!isPlainObject(v)) return false;
  const { id, name, type, size } = v;
  return isFileId(id) && isText(name, FILE_NAME_MAX) && isText(type, FILE_TYPE_MAX) && isFileSize(size);
}

/** listFiles' page, from unparsed RPC input: only `after` ({at, id}) and `limit` (1 to LIST_FILES_LIMIT_MAX). */
function isFilesPage(v: unknown): v is FilesPage {
  if (!isPlainObject(v) || Object.keys(v).some((k) => k !== "after" && k !== "limit")) return false;
  const { after, limit } = v;
  if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > LIST_FILES_LIMIT_MAX) return false;
  if (after === undefined) return true;
  const id = isPlainObject(after) ? after["id"] : undefined;
  return (
    isPlainObject(after) &&
    Object.keys(after).length === 2 &&
    isNonNegativeInt(after["at"]) &&
    typeof id === "string" &&
    id.length <= 64
  );
}

export async function recordFile(
  card: Card,
  caller: Caller,
  file: FileInput,
): Promise<Ok<{ file: FileRow; rev: Revision }> | Denied | Invalid | Err<"rate_limited">> {
  const meta = card.meta.card();
  const a = need(card, caller, "data", meta, PERSON_ROUTE);
  if (!a.ok) return a;
  if (!meta) return err("not_found");
  if (!isFileInput(file)) return err("invalid");
  const { id, name, type, size } = file;
  const row: FileRow = { id, name, type, size, by: byOf(a.subject), at: card.now() };
  // Checked before the row and the R2 put, so a refused upload costs neither.
  if (!card.budget.uploadFits(row.at, size)) return err("rate_limited");
  const inserted = card.sql.exec(
    "INSERT INTO files (id, name, type, size, by, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
    row.id,
    row.name,
    row.type,
    row.size,
    row.by,
    row.at,
  );
  // rowsWritten settles only once the cursor is consumed.
  inserted.toArray();
  // An id clash means a caller bug; never overwrite another person's file row.
  if (inserted.rowsWritten === 0) return err("invalid");
  card.budget.fileCounted(row.at, size, 1);
  return { ok: true, file: row, rev: meta.rev };
}

export async function canUpload(
  card: Card,
  caller: Caller,
  size: number,
): Promise<Ok | Denied | Invalid | Err<"rate_limited">> {
  const meta = card.meta.card();
  const a = need(card, caller, "data", meta, PERSON_ROUTE);
  if (!a.ok) return a;
  if (!meta) return err("not_found");
  if (!isFileSize(size)) return err("invalid");
  return card.budget.uploadFits(card.now(), size) ? { ok: true } : err("rate_limited");
}

export async function forgetFile(card: Card, caller: Caller, fileId: FileId): Promise<Ok | Denied> {
  const a = need(card, caller, "data", undefined, PERSON_ROUTE);
  if (!a.ok) return a;
  if (!isFileId(fileId)) return err("not_found");
  // Only the row the same person just recorded: an upload whose R2 put failed.
  const gone = card.sql
    .exec<{ size: number; at: number }>(
      "DELETE FROM files WHERE id = ? AND by = ? RETURNING size, at",
      fileId,
      byOf(a.subject),
    )
    .toArray()[0];
  if (gone !== undefined) card.budget.fileCounted(gone.at, gone.size, -1);
  return { ok: true };
}

/** One page of the files in upload order (at, then id). No page: every row, for a Worker of an older release. */
export async function listFiles(
  card: Card,
  caller: Caller,
  page?: FilesPage,
): Promise<Ok<{ files: FileRow[]; rev: Revision }> | Denied | Invalid> {
  const meta = card.meta.card();
  const a = need(card, caller, "view", meta);
  if (!a.ok) return a;
  if (!meta) return err("not_found");
  if (page === undefined)
    return {
      ok: true,
      files: card.sql.exec<FileSql>(`${FILE_COLS} ORDER BY at, id`).toArray().map(toFile),
      rev: meta.rev,
    };
  if (!isFilesPage(page)) return err("invalid");
  const sql = card.sql;
  const rows =
    page.after === undefined
      ? sql.exec<FileSql>(`${FILE_COLS} ORDER BY at, id LIMIT ?`, page.limit)
      : sql.exec<FileSql>(
          `${FILE_COLS} WHERE at > ? OR (at = ? AND id > ?) ORDER BY at, id LIMIT ?`,
          page.after.at,
          page.after.at,
          page.after.id,
          page.limit,
        );
  return { ok: true, files: rows.toArray().map(toFile), rev: meta.rev };
}

export async function getFile(card: Card, caller: Caller, fileId: FileId): Promise<Ok<{ file: FileRow }> | Denied> {
  const a = need(card, caller, "view");
  if (!a.ok) return a;
  const r = isFileId(fileId) ? card.sql.exec<FileSql>(`${FILE_COLS} WHERE id = ?`, fileId).toArray()[0] : undefined;
  return r ? { ok: true, file: toFile(r) } : err("not_found");
}
