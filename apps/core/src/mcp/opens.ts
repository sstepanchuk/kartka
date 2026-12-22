// Opens log reader for link_log (decision 21): Analytics SQL binding over the opens dataset, laid out per
// OPENS_LAYOUT (index1 = artifact id, blob1..blob5 = via, subject, id, person, country).

import type { ArtifactId } from "@kartka/proto/ids";
import type { OpenEvent, OpenVia, OpensQuery, OpensReader } from "../contracts.ts";
import { OPENS_DATASET } from "../generated/deploy.gen.ts";

// The dataset name is deployment-specific (kartka.config.json); wrangler.jsonc binds OPENS to the same one.
export { OPENS_DATASET };
export const OPENS_LIMIT_DEFAULT = 100;
export const OPENS_LIMIT_MAX = 1000;

type Row = {
  timestamp: unknown;
  via: unknown;
  subject: unknown;
  id: unknown;
  person: unknown;
  country: unknown;
};

/** How far back the log reaches: Analytics Engine keeps points about three months (decision 21). */
export const OPENS_RETENTION_MS = 92 * 24 * 60 * 60 * 1000;

// Analytics SQL takes timestamp bounds only as ISO strings with a zone; the log has whole-second resolution.
function isoSeconds(ms: number): string {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString().replace(/\.000Z$/, "Z");
}

/**
 * The SQL text and params for one `list` call; exported so tests can check them without the remote binding.
 * Analytics SQL refuses a query with no lower time bound, and the binding passes only `query` and `params`
 * (checked live 2026-12-21), so the bound is always a `timestamp >= $since` predicate in the SQL.
 */
export function opensQuery(
  artifactId: ArtifactId,
  opts: OpensQuery = {},
  now: number = Date.now(),
): { query: string; params: Record<string, string | number> } {
  // One past the max: link_log asks for a page plus one row to learn whether more follow.
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? OPENS_LIMIT_DEFAULT), 1), OPENS_LIMIT_MAX + 1);
  const offset = Math.max(Math.trunc(opts.offset ?? 0), 0);
  const params: Record<string, string | number> = { artifact: artifactId };
  const where = ["index1 = $artifact"];
  if (opts.id !== undefined) {
    where.push("blob3 = $subject_id");
    params["subject_id"] = opts.id;
  }
  where.push("timestamp >= $since");
  params["since"] = isoSeconds(opts.since ?? now - OPENS_RETENTION_MS);
  if (opts.before !== undefined) {
    where.push("timestamp < $before");
    params["before"] = isoSeconds(opts.before);
  }
  // Each row is one written point: link_log lists events, not counts. AE samples (rows then stand for
  // `_sample_interval` points) only at volumes far above a personal artifact's opens.
  const query =
    `SELECT timestamp, blob1 AS via, blob2 AS subject, blob3 AS id, blob4 AS person, blob5 AS country ` +
    `FROM events.analyticsEngine."${OPENS_DATASET}" ` +
    // Ties broken over every column: `before` + `offset` then skip exactly the rows a previous page returned.
    `WHERE ${where.join(" AND ")} ORDER BY timestamp DESC, blob1, blob2, blob3, blob4, blob5 LIMIT ${limit}` +
    (offset > 0 ? ` OFFSET ${offset}` : "");
  return { query, params };
}

// AE returns "YYYY-MM-DD HH:MM:SS" (UTC) or ISO; both become epoch ms.
function toMillis(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v !== "string") return null;
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(v) ? `${v.replace(" ", "T")}Z` : v;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Every via the DO writes: a socket by link or owner token, a chat card's socket (4.7), data.json. A record, so a
 * new OpenVia fails the typecheck here instead of being dropped from link_log.
 */
const OPEN_VIAS: Readonly<Record<OpenVia, true>> = { ws: true, chat: true, "data.json": true };

function isOpenVia(v: unknown): v is OpenVia {
  return typeof v === "string" && Object.hasOwn(OPEN_VIAS, v);
}

/** Maps one result row to an OpenEvent; rows that do not fit the layout are dropped. */
export function rowToEvent(row: Row): OpenEvent | null {
  const at = toMillis(row.timestamp);
  const via = row.via;
  const subject = row.subject;
  if (at === null || !isOpenVia(via) || (subject !== "link" && subject !== "member")) return null;
  if (typeof row.id !== "string" || typeof row.person !== "string") return null;
  const country = typeof row.country === "string" && row.country !== "" ? row.country : null;
  return { at, via, subject, id: row.id, person: row.person, country };
}

export function analyticsOpensReader(binding: AnalyticsSQLBinding): OpensReader {
  return {
    async list(artifactId, opts) {
      const { query, params } = opensQuery(artifactId, opts);
      const res = await binding.query<Row>({ query, params });
      const out: OpenEvent[] = [];
      for (const row of res.data) {
        const e = rowToEvent(row);
        if (e) out.push(e);
      }
      return out;
    },
  };
}
