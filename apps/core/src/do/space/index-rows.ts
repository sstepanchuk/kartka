// The owner's index (ARCHITECTURE 5.3): one `artifacts` row per card the owner is a member of. Only ArtifactDO writes
// it (its Space chain, do/artifact/space-sync.ts); MCP only reads `list`.

import type { ArtifactId } from "@kartka/proto/ids";
import type { MemberRole } from "../../contracts/artifact-rpc.ts";
import type { SpaceEntry } from "../../contracts/space-rpc.ts";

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

export async function upsert(sql: SqlStorage, entry: SpaceEntry): Promise<void> {
  sql.exec(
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

export async function list(sql: SqlStorage, opts?: { query?: string; trashed?: boolean }): Promise<SpaceEntry[]> {
  const trashed = opts?.trashed === true;
  const rows = sql
    .exec<Row>(
      `SELECT id, title, role, updated_at, trashed_at FROM artifacts
       WHERE trashed_at IS ${trashed ? "NOT NULL" : "NULL"} ORDER BY updated_at DESC, id`,
    )
    .toArray();
  const query = opts?.query?.trim();
  if (!query) return rows.map(toEntry);
  // Filtered here, not with LIKE: SQLite folds case only for ASCII, and titles are often Cyrillic. A space holds tens
  // to hundreds of rows, so the scan is the same either way; %, _ and \ need no escaping.
  const needle = query.toLowerCase();
  return rows.filter((r) => r.title.toLowerCase().includes(needle)).map(toEntry);
}

export async function markTrashed(sql: SqlStorage, id: ArtifactId, at: number): Promise<void> {
  sql.exec("UPDATE artifacts SET trashed_at = ? WHERE id = ?", at, id);
}

export async function restore(sql: SqlStorage, id: ArtifactId): Promise<void> {
  sql.exec("UPDATE artifacts SET trashed_at = NULL WHERE id = ?", id);
}

export async function remove(sql: SqlStorage, id: ArtifactId): Promise<void> {
  sql.exec("DELETE FROM artifacts WHERE id = ?", id);
}
