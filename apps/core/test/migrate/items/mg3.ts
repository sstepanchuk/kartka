// MG3 (decision 124 Q6, decision 127): the `files` columns get NOT NULL. SQLite cannot add NOT NULL to a column, so the
// entry rebuilds the table: a new table, the copy, the old table dropped, the new one renamed, in the one transaction
// of migrate(). From the release before it (Artifact schema 3, MG2's release) it adds one Artifact entry, the text
// that src/do/schema.ts ships as v4; the Space DO does not change. `files` has no index but its primary key (5.2), so
// no index is made again. `release` is the exact undo for every row that a writer made: the rows stay as they are, the
// table's DDL goes back to v1's text, schema_version 3. No writer of any release stored a NULL in `files` (decision
// 127), so a filled value (below) is never undone: a row with a NULL was never written, only planted by a test.
import type { StorageDump } from "../../do/compat-support.ts";
import { kindOf, versionOf, type Item } from "../item.ts";

/**
 * The entry as src/do/schema.ts ships it (listsFor refuses any other text). A NULL takes the value that the readers
 * already gave it, so no stored value can make the copy fail: `size` 0 (the day scan sums no bytes for it), `at` 0
 * (in no day that a budget loads; first in the list, as NULL sorted), `by` '' (no person's, as forgetFile matched no
 * NULL), `name` and `type` '' (no reader gave them a meaning). `id` is the primary key: SQLite never held a NULL there.
 */
export const MG3_ENTRY = `
CREATE TABLE files_new (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INT NOT NULL,
                        by TEXT NOT NULL, at INT NOT NULL) WITHOUT ROWID;
INSERT INTO files_new (id, name, type, size, by, at)
  SELECT id, coalesce(name, ''), coalesce(type, ''), coalesce(size, 0), coalesce(by, ''), coalesce(at, 0) FROM files;
DROP TABLE files;
ALTER TABLE files_new RENAME TO files;
`;

/** The DDL text of `files` as the release stores it (v1). */
const FILES_V1_DDL =
  "CREATE TABLE files   (id TEXT PRIMARY KEY, name TEXT, type TEXT, size INT, by TEXT, at INT) WITHOUT ROWID";

/** The DDL text of `files` after v4: SQLite's rename puts the new name in quotes. */
export const FILES_V4_DDL = `CREATE TABLE "files" (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INT NOT NULL,
                        by TEXT NOT NULL, at INT NOT NULL) WITHOUT ROWID`;

const from = { artifact: 3, space: 3 };
const entries = { artifact: [MG3_ENTRY], space: [] };

function release(dump: StorageDump): StorageDump {
  if (kindOf(dump) !== "artifact" || versionOf(dump) !== from.artifact + 1) return dump;
  const meta = (dump.tables["meta"] ?? []).map((r) =>
    r["k"] === "schema_version" ? { ...r, v: String(from.artifact) } : r,
  );
  return {
    ...dump,
    schema: dump.schema.map((s) => (s.type === "table" && s.name === "files" ? { ...s, sql: FILES_V1_DDL } : s)),
    tables: { ...dump.tables, meta },
  };
}

const mg3: Item = {
  about: "MG3: NOT NULL on the files columns, by a rebuild of the table (Artifact v4)",
  from,
  entries,
  release,
};

export default mg3;
