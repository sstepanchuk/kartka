// The opens log reader (decision 21), for link_log and the share panel's open count (item B26): Analytics SQL over
// the opens dataset, laid out per OPENS_LAYOUT (index1 = artifact id, blob1..blob6 = via, subject, id, person,
// country, from). The subject and id are U1's frozen adapter of the grant that opened (domain/caller.ts grantParts,
// which the DO writes); a summary joins one grant's opens under its grantTag.

import { isArtifactId, isLinkId, type ArtifactId } from "@kartka/proto/ids";
import { isPlainObject } from "@kartka/proto/json";
import type { OpensWire } from "@kartka/proto/share";
import { ORIGIN } from "@kartka/site/hosts";
import type { OpenEvent, OpenGroup, OpensQuery, OpensReader, OpenVia } from "../contracts/opens.ts";
import type { CoreDeps } from "../deps.ts";
import { grantFrom, grantTag } from "../domain/caller.ts";
import { OPENS_DATASET } from "../generated/deploy.gen.ts";
import { DAY_MS, iso } from "../lib/time.ts";

// The dataset name is deployment-specific (kartka.config.json); wrangler.jsonc binds OPENS to the same one.
export { OPENS_DATASET };
export const OPENS_LIMIT_DEFAULT = 100;
export const OPENS_LIMIT_MAX = 1000;
/** The most groups the link_log summary query returns; more sets `cut` (7.1). */
export const OPENS_GROUPS_MAX = 2000;

type Row = {
  timestamp: unknown;
  via: unknown;
  subject: unknown;
  id: unknown;
  person: unknown;
  country: unknown;
  /** blob6, `from` (4.11 item 10). Named `src` in the SQL: FROM is a keyword. */
  src?: unknown;
};

type GroupRow = Omit<Row, "timestamp"> & { opens: unknown; first_at: unknown; last_at: unknown };

/** How far back the log reaches: Analytics Engine keeps points about three months (decision 21). */
export const OPENS_RETENTION_MS = 92 * DAY_MS;

/** The WHERE terms both queries share: one artifact, maybe one link or member, and the lower time bound. */
function scope(artifactId: ArtifactId, opts: Pick<OpensQuery, "id" | "since">, now: number) {
  const params: Record<string, string | number> = { artifact: artifactId };
  const where = ["index1 = $artifact"];
  if (opts.id !== undefined) {
    where.push("blob3 = $subject_id");
    params["subject_id"] = opts.id;
  }
  where.push("timestamp >= $since");
  params["since"] = iso(opts.since ?? now - OPENS_RETENTION_MS);
  return { where, params };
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
  const { where, params } = scope(artifactId, opts, now);
  if (opts.before !== undefined) {
    where.push("timestamp < $before");
    params["before"] = iso(opts.before);
  }
  // Each row is one written point: link_log lists events, not counts. AE samples (rows then stand for
  // `_sample_interval` points) only at volumes far above a personal artifact's opens.
  const query =
    `SELECT timestamp, blob1 AS via, blob2 AS subject, blob3 AS id, blob4 AS person, blob5 AS country, blob6 AS src ` +
    `FROM events.analyticsEngine."${OPENS_DATASET}" ` +
    // Ties broken over every column: `before` + `offset` then skip exactly the rows a previous page returned.
    `WHERE ${where.join(" AND ")} ORDER BY timestamp DESC, blob1, blob2, blob3, blob4, blob5, blob6 LIMIT ${limit}` +
    (offset > 0 ? ` OFFSET ${offset}` : "");
  return { query, params };
}

/**
 * The link_log summary (7.1): one row per (via, subject, id, person, country, from). `SUM(_sample_interval)` counts a
 * sampled row as the opens it stands for. Newest last open first; at most OPENS_GROUPS_MAX groups.
 */
export function opensSummaryQuery(
  artifactId: ArtifactId,
  opts: Pick<OpensQuery, "id" | "since"> = {},
  now: number = Date.now(),
): { query: string; params: Record<string, string | number> } {
  const { where, params } = scope(artifactId, opts, now);
  const query =
    `SELECT blob1 AS via, blob2 AS subject, blob3 AS id, blob4 AS person, blob5 AS country, blob6 AS src, ` +
    `SUM(_sample_interval) AS opens, MIN(timestamp) AS first_at, MAX(timestamp) AS last_at ` +
    `FROM events.analyticsEngine."${OPENS_DATASET}" WHERE ${where.join(" AND ")} ` +
    `GROUP BY blob1, blob2, blob3, blob4, blob5, blob6 ORDER BY last_at DESC LIMIT ${OPENS_GROUPS_MAX}`;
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
 * Every via the DO writes: a socket by link or owner token, a chat card's socket (4.7), data.json, a text view
 * (`agent`, 9.10 step 7). A record, so a new OpenVia fails the typecheck here instead of being dropped from link_log.
 */
const OPEN_VIAS: Readonly<Record<OpenVia, true>> = { ws: true, chat: true, "data.json": true, agent: true };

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
  const event: OpenEvent = { at, via, subject, id: row.id, person: row.person, country };
  // A follow (4.11 item 10): the card the person came through. An old row, or anything else, reads as a direct open.
  if (isArtifactId(row.src)) event.from = row.src;
  return event;
}

// The SQL API can send a 64-bit sum as a JSON string; both forms become a number.
function toCount(v: unknown): number | null {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : null;
}

/** Maps one summary row to an OpenGroup; rows that do not fit the layout are dropped. */
export function rowToGroup(row: GroupRow): OpenGroup | null {
  const e = rowToEvent({ ...row, timestamp: row.last_at });
  const opens = toCount(row.opens);
  const first = toMillis(row.first_at);
  if (e === null || opens === null || first === null) return null;
  const { at, ...rest } = e;
  return { ...rest, opens, first, last: at };
}

/** One row of the link_log summary: the groups of one link or member joined (7.1). */
type OpenSummary = Omit<OpenGroup, "via" | "country"> & { via: OpenVia[]; countries: string[] };

/**
 * Joins the groups of one grant and `from` (a follow through card A stays apart from a direct open, 4.11 item 10):
 * `opens` is the sum, `first` the minimum, `last` the maximum, `via` and `countries` the sorted distinct values,
 * `person` the one of the newest group. Newest `last` first.
 */
export function summarize(groups: readonly OpenGroup[]): OpenSummary[] {
  const by = new Map<string, OpenSummary>();
  for (const g of groups) {
    // No id alphabet holds `:`, so the tag and the card id never run together.
    const key = `${grantTag(grantFrom(g.subject, g.id))}:${g.from ?? ""}`;
    const s = by.get(key);
    if (s === undefined) {
      const { via, country, ...rest } = g;
      by.set(key, { ...rest, via: [via], countries: country === null ? [] : [country] });
      continue;
    }
    s.opens += g.opens;
    s.first = Math.min(s.first, g.first);
    if (g.last > s.last) {
      s.last = g.last;
      s.person = g.person;
    }
    if (!s.via.includes(g.via)) s.via.push(g.via);
    if (g.country !== null && !s.countries.includes(g.country)) s.countries.push(g.country);
  }
  const out = [...by.values()];
  for (const s of out) {
    s.via.sort();
    s.countries.sort();
  }
  return out.sort((a, b) => b.last - a.last || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** A card's share links and how often each opened it (OpensWire `opens`). */
type LinkOpens = NonNullable<OpensWire["opens"]>;

/**
 * How often each share link opened this card (item B26, the panel's "Opened N times"): the `opens` of the link's own
 * row of the link_log summary (summarize: every via, with no `from`), by link id. A follow's row is left out (its id
 * is a link of the card it came through), and so is a member's (MID_RE is LINK_ID_RE: only the grant tells them
 * apart). Null when the summary was cut (OPENS_GROUPS_MAX groups, link_log's `cut`): its sums could be short.
 */
export function linkOpens(groups: readonly OpenGroup[]): LinkOpens | null {
  if (groups.length >= OPENS_GROUPS_MAX) return null;
  const out: Record<string, number> = {};
  for (const s of summarize(groups))
    if (s.subject === "link" && s.from === undefined && isLinkId(s.id)) out[s.id] = s.opens;
  return out;
}

/** How long one card's open counts are kept (item B26: "cached briefly"), ms. The panel asks once per open. */
export const LINK_OPENS_CACHE_MS = 60_000;

/** Cache API key of a card's open counts: the card id alone, as readCacheKey (publish/read-cache.ts). */
function linkOpensKey(id: ArtifactId): string {
  return `${ORIGIN.shell}/__opens/v1/${id}`;
}

/** The kept copy: when its query started (deps.now, epoch ms) and its counts. Link ids and numbers only. */
type LinkOpensCopy = { at: number; opens: LinkOpens | null };

function isCopy(v: unknown): v is LinkOpensCopy {
  return isPlainObject(v) && typeof v["at"] === "number" && (v["opens"] === null || isPlainObject(v["opens"]));
}

/**
 * The open counts of card `id` (OpensWire `opens`; the route checked the member and took the slot): the card's copy
 * while it is under LINK_OPENS_CACHE_MS old, else one summary query of the log, kept in the background. A query that
 * fails throws, and nothing is kept; a cache that fails is a miss.
 */
export async function cardLinkOpens(
  deps: Pick<CoreDeps, "opens" | "cache" | "defer" | "now">,
  id: ArtifactId,
): Promise<LinkOpens | null> {
  const key = linkOpensKey(id);
  const at = deps.now();
  const kept: unknown = await deps.cache
    .match(key)
    .then((r) => r?.json())
    .catch(() => undefined);
  if (isCopy(kept) && kept.at <= at && at - kept.at < LINK_OPENS_CACHE_MS) return kept.opens;
  const opens = linkOpens(await deps.opens.summary(id));
  const copy: LinkOpensCopy = { at, opens };
  const entry = new Response(JSON.stringify(copy), {
    headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${LINK_OPENS_CACHE_MS / 1000}` },
  });
  deps.defer(deps.cache.put(key, entry).catch(() => {}));
  return opens;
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
    async summary(artifactId, opts) {
      const { query, params } = opensSummaryQuery(artifactId, opts);
      const res = await binding.query<GroupRow>({ query, params });
      const out: OpenGroup[] = [];
      for (const row of res.data) {
        const g = rowToGroup(row);
        if (g) out.push(g);
      }
      return out;
    },
  };
}
