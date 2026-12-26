// MG2 (decision 124 Q6, decision 126): the day counters `page_rows` and `agent_uploads` move out of `meta`, where they
// were JSON text, into the typed `counters` table. From the release before it (Artifact schema 2, MG1's release) it
// adds one Artifact entry, the text that src/do/schema.ts ships as v3; the Space DO does not change. `release` is the
// exact undo: each counter row back as the JSON text the old writer made (`{"d":day,"n":n}` for page_rows,
// `{"d":day,"n":n,"b":bytes}` for agent_uploads, JSON.stringify's order), the `counters` table and its DDL gone,
// schema_version 2.
import type { StorageDump } from "../../do/compat-support.ts";
import { kindOf, versionOf, type Item } from "../item.ts";

/**
 * The entry as src/do/schema.ts ships it (listsFor refuses any other text). It moves every value that the release
 * read as a count, as JSON.parse and the release's checks read it: a JSON object; of two equal keys the last; `d`, `n`
 * and `b` numbers with an integer value (`2.0` and `1e3` too), `n` and `b` from 0 to 2^53 - 1; agent_uploads needs
 * `b`. Any other value read as zero, so it moves nothing. No stored value can make the transaction fail.
 */
export const MG2_ENTRY = `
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
`;

const from = { artifact: 2, space: 3 };
const entries = { artifact: [MG2_ENTRY], space: [] };

type Row = StorageDump["tables"][string][number];

/** Text order of SQLite's BINARY collation (the keys are ASCII): the order of a dump's rows. */
const byKey = (a: Row, b: Row): number =>
  String(a["k"]) < String(b["k"]) ? -1 : String(a["k"]) > String(b["k"]) ? 1 : 0;

/** A counter row as the old writer stored it in `meta` (meta.ts setPageRows, agentUploadsRow: JSON.stringify). */
function metaRow(r: Row): Row {
  const k = String(r["k"]);
  const v = k === "agent_uploads" ? { d: r["day"], n: r["n"], b: r["bytes"] } : { d: r["day"], n: r["n"] };
  return { k, v: JSON.stringify(v) };
}

function release(dump: StorageDump): StorageDump {
  if (kindOf(dump) !== "artifact" || versionOf(dump) !== from.artifact + 1) return dump;
  const { counters = [], meta = [], ...rest } = dump.tables;
  const back: Row[] = meta.map((r) => (r["k"] === "schema_version" ? { ...r, v: String(from.artifact) } : r));
  back.push(...counters.map(metaRow));
  return {
    ...dump,
    schema: dump.schema.filter((s) => s.tbl_name !== "counters"),
    tables: { ...rest, meta: back.sort(byKey) },
  };
}

const mg2: Item = {
  about: "MG2: the day counters page_rows and agent_uploads out of meta into the counters table (Artifact v3)",
  from,
  entries,
  release,
};

export default mg2;
