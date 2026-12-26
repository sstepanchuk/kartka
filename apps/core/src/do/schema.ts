// SQLite schema of both Durable Objects (ARCHITECTURE 5.2, 5.3) and a tiny migration runner.
// Rules: WITHOUT ROWID and no secondary indexes, so one document change writes one row (5.2). All times are
// epoch milliseconds. Migrations only append: never edit a shipped entry, add a new one.

/** Bootstrap table of both DOs. Holds `schema_version` before any migration runs. */
const META_DDL = "CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID";

/**
 * Keys of the Artifact DO `meta` table. Values are TEXT; numbers are stored as decimal text, `manifest` as
 * JSON (`Manifest` in ../contracts/r2-keys.ts). Absent keys mean "not set" (e.g. no `trashed_at` = not in the trash).
 * The edges and the reach have their own table since v2 (`edges`, REACH_ROW; MG1, decision 125), the day counters
 * since v3 (`counters`, COUNTER; MG2, decision 126).
 */
export const ARTIFACT_META = {
  schemaVersion: "schema_version",
  id: "id",
  title: "title",
  /** Author's email (lowercase). */
  author: "author",
  version: "version",
  rev: "rev",
  manifest: "manifest",
  createdAt: "created_at",
  updatedAt: "updated_at",
  trashedAt: "trashed_at",
  /** Last tombstone purge (5.1). Written only by the purge, inside a write transaction. */
  purgedAt: "purged_at",
  /**
   * Highest `seq` the purge has removed. The in-memory seq restarts at max(MAX(docs.seq), seq_floor), so it
   * never goes backwards when the newest change was a purged tombstone. A client whose `since` is below it
   * may have missed a delete and gets `reset`.
   */
  seqFloor: "seq_floor",
  /** Set when the trash alarm starts deleting: from then on restore is refused even if the alarm fails midway. */
  purging: "purging",
  /**
   * Set by the trash alarm after it wiped everything; the only row such a DO keeps. Its presence stops the
   * migration from re-creating tables, so a dead link costs reads, never writes.
   */
  gone: "gone",
} as const;

export type ArtifactMetaKey = (typeof ARTIFACT_META)[keyof typeof ARTIFACT_META];

/**
 * The Artifact DO `edges` table (v2; ARCHITECTURE 4.11 items 2 and 3, decision 125): one row per edge of the current
 * version, `id` the target card, `n` its place in link order (0 first), `voucher` the email of the member who
 * published the version that added the edge, or NULL; and the reach row, `id` REACH_ROW (no card id has it), whose
 * `reach` is `view` or `data`, `n` and `voucher` NULL. No reach row: not reachable. At most EDGES_MAX edge rows.
 */
export const REACH_ROW = "*";

/**
 * The Artifact DO `counters` table (v3; MG2, decision 126; ARCHITECTURE 5.2, 10.2 item 8): one row per day counter of
 * budget.ts, `k` its name, `day` the UTC day number it counts, `n` its count, `bytes` the bytes of agent uploads (NULL
 * for page rows). A row of another day counts as zero; the counter's next write replaces it. No row: never counted.
 */
export const COUNTER = {
  /** Page-write rows counted on `day` (ROWS_PER_DAY_MAX): `n` rows. */
  pageRows: "page_rows",
  /**
   * Agent-uploaded files committed on `day` (9.3): `n` files, `bytes` bytes. They have no `files` row, so this row
   * carries them into the day's upload ceiling (10.2 item 8).
   */
  agentUploads: "agent_uploads",
} as const;

export type Counter = (typeof COUNTER)[keyof typeof COUNTER];

/** Artifact DO migrations; index i moves the schema from version i to i + 1. */
export const ARTIFACT_MIGRATIONS: readonly string[] = [
  // v1: ARCHITECTURE 5.2. In `docs`, `data` is last so scans of seq/deleted (MAX(seq), change feeds) do not walk
  // large bodies' overflow pages, and `w` holds the write marks (`<client>:<n>`; pages and agents) of the row's last
  // WRITE_CLIENTS_KEPT writing clients for replay detection (store.ts "Store").
  `
CREATE TABLE IF NOT EXISTS links   (id TEXT PRIMARY KEY, person TEXT NOT NULL, level TEXT NOT NULL,
                                    expires_at INT, revoked_at INT, created_at INT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS members (email TEXT PRIMARY KEY, mid TEXT NOT NULL, role TEXT NOT NULL,
                                    added_at INT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS docs    (path TEXT PRIMARY KEY, v INT NOT NULL, seq INT NOT NULL, by TEXT, at INT NOT NULL,
                                    deleted INT NOT NULL DEFAULT 0, w TEXT, data TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS files   (id TEXT PRIMARY KEY, name TEXT, type TEXT, size INT, by TEXT, at INT) WITHOUT ROWID;
`,
  // v2 (MG1, decision 125): the edges and the reach move out of `meta` (its keys `links` and `reach`) into `edges`
  // (REACH_ROW). `links` held `[[id, voucher], ...]` in link order. Each pair of that shape moves, in its order, with
  // its place as `n`; the read keeps the checks of the old read (an id, an email or null, EDGES_MAX), so it reads what
  // the old read read. A value that is no JSON array moves nothing (the old read saw no edge), and a repeated id keeps
  // its first place, so no stored value can make the transaction fail. The reach moves as it is.
  `
CREATE TABLE IF NOT EXISTS edges (id TEXT PRIMARY KEY, n INT, voucher TEXT, reach TEXT) WITHOUT ROWID;
INSERT OR IGNORE INTO edges (id, n, voucher)
  SELECT json_extract(e.value, '$[0]'), e.key, json_extract(e.value, '$[1]')
  FROM meta, json_each(CASE WHEN json_valid(meta.v) THEN CASE WHEN json_type(meta.v) = 'array' THEN meta.v END END) AS e
  WHERE meta.k = 'links'
    AND CASE WHEN e.type = 'array' THEN json_array_length(e.value) = 2 AND json_type(e.value, '$[0]') = 'text'
      AND json_type(e.value, '$[1]') IN ('text', 'null') ELSE 0 END
  ORDER BY e.key;
INSERT INTO edges (id, reach) SELECT '*', v FROM meta WHERE k = 'reach';
DELETE FROM meta WHERE k IN ('links', 'reach');
`,
  // v3 (MG2, decision 126): the day counters move out of `meta` (its keys `page_rows` and `agent_uploads`, JSON text)
  // into `counters` (COUNTER). A value moves when the old read took a count from it, as JSON.parse and the old checks
  // took it: a JSON object; of two equal keys the last; `d`, `n` and `b` numbers with an integer value (`2.0`, `1e3`),
  // `n` and `b` from 0 to 2^53 - 1; `agent_uploads` needs `b`. Any other value read as zero, so it moves nothing; the
  // nested CASE keeps json_type from a value that is no JSON. So no stored value can make the transaction fail. A row of
  // another day moves as it is (it still reads as zero).
  `
CREATE TABLE IF NOT EXISTS counters (k TEXT PRIMARY KEY, day INT NOT NULL, n INT NOT NULL, bytes INT) WITHOUT ROWID;
INSERT INTO counters (k, day, n, bytes)
  SELECT k, d, n, CASE WHEN k = 'agent_uploads' THEN b END FROM (
    SELECT k,
      (SELECT CASE WHEN type IN ('integer', 'real') AND atom = CAST(atom AS INT) THEN CAST(atom AS INT) END
        FROM json_each(o) WHERE key = 'd' ORDER BY id DESC LIMIT 1) AS d,
      (SELECT CASE WHEN type IN ('integer', 'real') AND atom BETWEEN 0 AND 9007199254740991 AND atom = CAST(atom AS INT)
        THEN CAST(atom AS INT) END FROM json_each(o) WHERE key = 'n' ORDER BY id DESC LIMIT 1) AS n,
      (SELECT CASE WHEN type IN ('integer', 'real') AND atom BETWEEN 0 AND 9007199254740991 AND atom = CAST(atom AS INT)
        THEN CAST(atom AS INT) END FROM json_each(o) WHERE key = 'b' ORDER BY id DESC LIMIT 1) AS b
    FROM (SELECT k, CASE WHEN json_valid(v) THEN CASE WHEN json_type(v) = 'object' THEN v END END AS o
      FROM meta WHERE k IN ('page_rows', 'agent_uploads'))
  )
  WHERE d IS NOT NULL AND n IS NOT NULL AND (k = 'page_rows' OR b IS NOT NULL);
DELETE FROM meta WHERE k IN ('page_rows', 'agent_uploads');
`,
  // v4 (MG3, decision 127): every column of `files` is NOT NULL. SQLite cannot add NOT NULL to a column, so the table
  // is rebuilt: a new table, the copy, the old one dropped, the new one renamed (`files` has no index but its key). No
  // writer ever stored a NULL there (recordFile binds the strings and numbers it checked; `id` is the key). Yet a NULL
  // takes the value its readers gave it, so no stored value can make the copy fail: `size` 0 (the day scan summed no
  // bytes), `at` 0 (in no day a card loads; first in the list), `by` '' (forgetFile matched no person), `name` and
  // `type` ''.
  `
CREATE TABLE files_new (id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT NOT NULL, size INT NOT NULL,
                        by TEXT NOT NULL, at INT NOT NULL) WITHOUT ROWID;
INSERT INTO files_new (id, name, type, size, by, at)
  SELECT id, coalesce(name, ''), coalesce(type, ''), coalesce(size, 0), coalesce(by, ''), coalesce(at, 0) FROM files;
DROP TABLE files;
ALTER TABLE files_new RENAME TO files;
`,
];

/** Space DO migrations. `meta` is not in ARCHITECTURE 5.3; it exists only to hold `schema_version`. */
export const SPACE_MIGRATIONS: readonly string[] = [
  `
CREATE TABLE IF NOT EXISTS artifacts (id TEXT PRIMARY KEY, title TEXT NOT NULL, role TEXT NOT NULL,
                                      updated_at INT NOT NULL, trashed_at INT) WITHOUT ROWID;
`,
  // v2 (9.8): the owner's staged agent uploads. id = base64url of the first 16 bytes of token_hash; size and sha256
  // are declared (original bytes), stored_* describe the cleaned object in R2.
  `
CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL, artifact_id TEXT,
                                    path TEXT NOT NULL, size INT NOT NULL, sha256 TEXT NOT NULL, type TEXT NOT NULL,
                                    state TEXT NOT NULL, stored_size INT, stored_sha256 TEXT, cleaned INT,
                                    token_exp INT NOT NULL, created_at INT NOT NULL) WITHOUT ROWID;
`,
  // v3 (9.8): the lease a publish takes on the uploads it claimed, so two publishes never both use one.
  `
ALTER TABLE uploads ADD COLUMN claim_nonce TEXT;
ALTER TABLE uploads ADD COLUMN claim_exp INT;
`,
];

/** Every user table of each DO after all migrations, sorted (tests compare against sqlite_master). */
export const ARTIFACT_TABLES = ["counters", "docs", "edges", "files", "links", "members", "meta"] as const;
export const SPACE_TABLES = ["artifacts", "meta", "uploads"] as const;

/** Leaves only `meta` with the `gone` marker (call after deleteAll()). */
export function markGone(storage: MigratableStorage, now: number): void {
  storage.sql.exec(META_DDL);
  storage.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO NOTHING", ARTIFACT_META.gone, String(now));
}

/**
 * What an Artifact DO's storage holds when it wakes. Reads only. `blank`: no `meta` table, an id that was never
 * created (item B10: it stays without any table until create()); `gone`: the trash alarm purged it; `tables`: a card's
 * tables (or the empty ones that a wake made before B10), which migrate() brings up to date.
 */
export function storedState(storage: MigratableStorage): "blank" | "gone" | "tables" {
  const sql = storage.sql;
  const t = sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").toArray();
  if (t.length === 0) return "blank";
  return sql.exec("SELECT 1 FROM meta WHERE k = ?", ARTIFACT_META.gone).toArray().length > 0 ? "gone" : "tables";
}

/** The storage surface the runner needs; a DurableObjectStorage satisfies it. */
export type MigratableStorage = Pick<DurableObjectStorage, "sql" | "transactionSync">;

/**
 * Brings the schema up to `migrations.length` and returns that version. The Space DO calls it on every wake, inside
 * `blockConcurrencyWhile`; the Artifact DO on a wake that finds a card's tables, and in create() for an id never
 * created (item B10: a wake alone makes no table). Up to date costs one indexed read and no writes; pending migrations and the new
 * version are written in one transaction, so a crash leaves the old version intact. Throws if the stored
 * version is newer than this code (a rollback across a migration), rather than running on an unknown schema.
 */
export function migrate(storage: MigratableStorage, migrations: readonly string[]): number {
  const sql = storage.sql;
  sql.exec(META_DDL);
  const row = sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'schema_version'").toArray()[0];
  const from = row === undefined ? 0 : Number(row.v);
  if (!Number.isSafeInteger(from) || from < 0) throw new Error(`bad schema_version ${row?.v ?? ""}`);
  if (from > migrations.length) {
    throw new Error(`schema_version ${from} is newer than this code (${migrations.length})`);
  }
  if (from === migrations.length) return from;
  storage.transactionSync(() => {
    for (let i = from; i < migrations.length; i++) sql.exec(migrations[i] ?? "");
    sql.exec(
      "INSERT INTO meta (k, v) VALUES ('schema_version', ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v",
      String(migrations.length),
    );
  });
  return migrations.length;
}
