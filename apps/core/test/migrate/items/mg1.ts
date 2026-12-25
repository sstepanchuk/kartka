// MG1 (decision 124 Q6, decision 125): the card's edges and its reach move out of `meta` into the `edges` table.
// From the release before it (Artifact schema 1, Space schema 3) it adds one Artifact entry, the text that
// src/do/schema.ts ships as v2; the Space DO does not change. `release` is the exact undo: the `links` meta row back
// as the JSON text the old writer made (`[[id, voucher], ...]` in link order, no row for no edges), the `reach` row
// back, the `edges` table and its DDL gone, schema_version 1.
import type { StorageDump } from "../../do/compat-support.ts";
import { kindOf, versionOf, type Item } from "../item.ts";

/** The entry as src/do/schema.ts ships it (listsFor refuses any other text). */
export const MG1_ENTRY = `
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
`;

const from = { artifact: 1, space: 3 };
const entries = { artifact: [MG1_ENTRY], space: [] };

type Row = StorageDump["tables"][string][number];

/** Text order of SQLite's BINARY collation (the keys are ASCII): the order of a dump's rows. */
const byKey = (a: Row, b: Row): number =>
  String(a["k"]) < String(b["k"]) ? -1 : String(a["k"]) > String(b["k"]) ? 1 : 0;

function release(dump: StorageDump): StorageDump {
  if (kindOf(dump) !== "artifact" || versionOf(dump) !== from.artifact + 1) return dump;
  const { edges = [], meta = [], ...rest } = dump.tables;
  const reach = edges.find((r) => r["id"] === "*");
  const list = edges
    .filter((r) => r["id"] !== "*")
    .sort((a, b) => Number(a["n"]) - Number(b["n"]))
    .map((r) => [r["id"], r["voucher"]]);
  const back: Row[] = meta.map((r) => (r["k"] === "schema_version" ? { ...r, v: String(from.artifact) } : r));
  if (list.length > 0) back.push({ k: "links", v: JSON.stringify(list) });
  if (reach !== undefined) back.push({ k: "reach", v: reach["reach"] ?? null });
  return {
    ...dump,
    schema: dump.schema.filter((s) => s.tbl_name !== "edges"),
    tables: { ...rest, meta: back.sort(byKey) },
  };
}

const mg1: Item = {
  about: "MG1: the card's edges and reach out of meta into the edges table (Artifact v2)",
  from,
  entries,
  release,
};

export default mg1;
