// The card's `meta` rows (ARCHITECTURE 5.2; do/schema.ts ARTIFACT_META), one key per row, TEXT values, and its `edges`
// rows (do/schema.ts REACH_ROW; decision 125): MetaRepo reads and writes them, the one place that knows each value's
// encoding. In `meta`: the card itself (id, title, version, rev, manifest, the times, the trash), the day's counters of
// budget.ts (`page_rows`, `agent_uploads`) and the purge's marker. In `edges`: its edges and its reach (4.11 items 2
// and 3). DocStore keeps its own two keys (`purged_at`, `seq_floor`, store.ts), and migrate() and the purge their
// markers (`schema_version`, `gone`, schema.ts).
//
// The card and its edges are cached in memory: almost every call reads them, and only this repo writes their rows.
// A write through it drops the cache, and so do a rolled-back transaction and the purge (card.ts).

import { isNonNegativeInt } from "@kartka/proto/guards";
import { isArtifactId, type ArtifactId, type Revision } from "@kartka/proto/ids";
import { isPlainObject } from "@kartka/proto/json";
import { EDGES_MAX, isEmail, type ArtifactMeta, type Reach } from "../../contracts/artifact-rpc.ts";
import type { Manifest } from "../../contracts/r2-keys.ts";
import { ARTIFACT_META, REACH_ROW, type ArtifactMetaKey } from "../schema.ts";
import type { Tables } from "./card.ts";

/**
 * One edge of the current version and its voucher (4.11 item 3): the email of the member who published the version
 * that added it, or null when nobody vouches for it. Stored as one `edges` row, with its place in link order.
 */
export type Edge = { id: ArtifactId; voucher: string | null };

/** Today's agent uploads (`meta.agent_uploads`): files and bytes that came in commits, which have no `files` row. */
type AgentUploads = { d: number; n: number; b: number };

/** Values to write, by key (MetaRepo.set). */
export type MetaValues = Partial<Record<ArtifactMetaKey, string>>;

type MetaRow = { k: string; v: string };
type EdgeRow = { id: string; n: number | null; voucher: string | null; reach: string | null };

/** A stored voucher as the edge carries it: an email or null; anything else means the row is no edge. */
const voucherOf = (v: unknown): string | null | undefined => (v === null || isEmail(v) ? v : undefined);

/** The day's counter rows as JSON: `{"d": UTC day, ...}`; another day's row, or a bad one, counts as none. */
function dayRow(v: string | undefined, day: number): Record<string, unknown> | null {
  if (v === undefined) return null;
  try {
    const o: unknown = JSON.parse(v);
    return isPlainObject(o) && o["d"] === day ? o : null;
  } catch {
    // A bad row counts as zero; the next write of it rewrites it.
    return null;
  }
}

/** The `agent_uploads` row of a commit (budget.ts countUploaded), to write with the commit's other keys. */
export function agentUploadsRow(a: AgentUploads): MetaValues {
  return { [ARTIFACT_META.agentUploads]: JSON.stringify(a) };
}

export class MetaRepo {
  readonly #tables: Tables;
  // undefined: not read since the last write.
  #card: ArtifactMeta | null | undefined;
  #edges: Edge[] | undefined;

  constructor(tables: Tables) {
    this.#tables = tables;
  }

  get #sql(): SqlStorage {
    return this.#tables.sql;
  }

  /** The card, or null: never created (no table is read), or purged (only `gone` is left). */
  card(): ArtifactMeta | null {
    if (this.#card === undefined) this.#card = this.#readCard();
    return this.#card;
  }

  #readCard(): ArtifactMeta | null {
    if (this.#tables.blank || this.#tables.gone) return null;
    // One statement: the meta rows and the reach row (it has no meta key, so the keys never meet).
    const rows = this.#sql
      .exec<MetaRow>("SELECT k, v FROM meta UNION ALL SELECT 'reach', reach FROM edges WHERE id = ?", REACH_ROW)
      .toArray();
    const m = new Map(rows.map((r) => [r.k, r.v]));
    const id = m.get(ARTIFACT_META.id);
    if (id === undefined) return null;
    const trashed = m.get(ARTIFACT_META.trashedAt);
    const reach = m.get("reach");
    return {
      id: id as ArtifactId,
      title: m.get(ARTIFACT_META.title) ?? "",
      author: m.get(ARTIFACT_META.author) ?? "",
      version: Number(m.get(ARTIFACT_META.version)),
      rev: (m.get(ARTIFACT_META.rev) ?? "") as Revision,
      manifest: JSON.parse(m.get(ARTIFACT_META.manifest) ?? "[]") as Manifest,
      createdAt: Number(m.get(ARTIFACT_META.createdAt)),
      updatedAt: Number(m.get(ARTIFACT_META.updatedAt)),
      trashedAt: trashed === undefined ? null : Number(trashed),
      reach: reach === "view" || reach === "data" ? reach : null,
    };
  }

  /**
   * The current version's edges and their vouchers (ARCHITECTURE 4.11 item 3), in link order, from their own rows:
   * `card()` does not carry them. Only valid rows count (an id, an email or null), at most EDGES_MAX; the reach row is
   * never an edge. A voucher is an email of this card's members: only `vouch` and the fan-out of `removeMember` read
   * it. Never put one in an answer.
   */
  edges(): Edge[] {
    if (this.#edges === undefined) this.#edges = this.#readEdges();
    return this.#edges;
  }

  #readEdges(): Edge[] {
    if (this.#tables.blank || this.#tables.gone) return [];
    const rows = this.#sql
      .exec<EdgeRow>("SELECT id, n, voucher, reach FROM edges WHERE id <> ? ORDER BY n", REACH_ROW)
      .toArray();
    const out: Edge[] = [];
    for (const r of rows) {
      const voucher = voucherOf(r.voucher);
      if (!isArtifactId(r.id) || voucher === undefined) continue;
      out.push({ id: r.id, voucher });
      if (out.length >= EDGES_MAX) break;
    }
    return out;
  }

  /** The ids of the current version's edges, in their order, without their vouchers. */
  edgeIds(): ArtifactId[] {
    return this.edges().map((e) => e.id);
  }

  /**
   * The voucher of the edge to `to` (vouch, 4.11 item 5 step 4), from its one row: null when nobody vouches for it
   * or it is no edge. The row's place stands for the cap: every writer (writeEdges, and MG1 from the old list) stores
   * valid rows at the places 0 to k - 1, k at most EDGES_MAX, so this read and `edges()` agree. Only rows that no
   * writer makes could tell them apart (test/migrate/mg1.test.ts).
   */
  voucher(to: ArtifactId): string | null {
    if (this.#tables.blank || this.#tables.gone || !isArtifactId(to)) return null;
    const r = this.#sql.exec<EdgeRow>("SELECT id, n, voucher, reach FROM edges WHERE id = ?", to).toArray()[0];
    if (r === undefined || r.n === null || r.n >= EDGES_MAX) return null;
    return voucherOf(r.voucher) ?? null;
  }

  /**
   * Writes the edge rows of a new version (4.11 item 3) inside the caller's transaction, each only when it changes:
   * the edges (`edgeIds`, the commit's `links`; absent or empty: none), each at its place in link order, and the reach
   * row when `reach` is sent (null: no row; absent: keep the stored value). An edge that the old version had keeps its
   * voucher, also null. An edge that this version adds gets `committer`, the member who publishes it. When the old
   * list was full (EDGES_MAX), an added edge gets no voucher (null): the old version may have held it past the limit,
   * where nobody vouched for it. Returns the new edges.
   */
  writeEdges(edgeIds: readonly ArtifactId[] | undefined, committer: string, reach: Reach | null | undefined): Edge[] {
    const old = this.edges();
    const was = new Map(old.map((e) => [e.id, e.voucher]));
    const full = old.length >= EDGES_MAX;
    const edges: Edge[] = (edgeIds ?? []).map((id) => {
      const kept = was.get(id);
      return { id, voucher: kept !== undefined ? kept : full ? null : committer };
    });
    const stored = this.#sql.exec<EdgeRow>("SELECT id, n, voucher, reach FROM edges").toArray();
    const want = new Map(edges.map((e, n) => [e.id, { n, voucher: e.voucher }]));
    for (const r of stored) {
      if (r.id !== REACH_ROW && !want.has(r.id as ArtifactId)) this.#sql.exec("DELETE FROM edges WHERE id = ?", r.id);
    }
    const now = new Map(stored.map((r) => [r.id, r]));
    for (const [id, w] of want) {
      const r = now.get(id);
      if (r !== undefined && r.n === w.n && r.voucher === w.voucher && r.reach === null) continue;
      this.#sql.exec(
        "INSERT INTO edges (id, n, voucher, reach) VALUES (?, ?, ?, NULL) ON CONFLICT (id) DO UPDATE SET n = excluded.n, voucher = excluded.voucher, reach = NULL",
        id,
        w.n,
        w.voucher,
      );
    }
    const storedReach = now.get(REACH_ROW)?.reach ?? null;
    if (reach !== undefined && reach !== storedReach) {
      if (reach === null) this.#sql.exec("DELETE FROM edges WHERE id = ?", REACH_ROW);
      else
        this.#sql.exec(
          "INSERT INTO edges (id, reach) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET n = NULL, voucher = NULL, reach = excluded.reach",
          REACH_ROW,
          reach,
        );
    }
    this.forget();
    return edges;
  }

  set(values: MetaValues): void {
    this.forget();
    for (const [k, v] of Object.entries(values)) {
      if (v === undefined) continue;
      this.#upsert(k, v);
    }
  }

  delete(k: ArtifactMetaKey): void {
    this.forget();
    this.#sql.exec("DELETE FROM meta WHERE k = ?", k);
  }

  /** Drops the cache: the rows changed under it. */
  forget(): void {
    this.#card = undefined;
    this.#edges = undefined;
  }

  /** Document rows that page writes stored for `day` (`page_rows`: `{"d": UTC day, "n": rows}`). */
  pageRows(day: number): number {
    const v = dayRow(this.#value(ARTIFACT_META.pageRows), day);
    return v !== null && isNonNegativeInt(v["n"]) ? v["n"] : 0;
  }

  /** A counter row: no cached value reads it. */
  setPageRows(day: number, n: number): void {
    this.#upsert(ARTIFACT_META.pageRows, JSON.stringify({ d: day, n }));
  }

  /** `agent_uploads` for `day`; another day's row counts as zero. */
  agentUploads(day: number): AgentUploads {
    const v = dayRow(this.#value(ARTIFACT_META.agentUploads), day);
    if (v !== null && isNonNegativeInt(v["n"]) && isNonNegativeInt(v["b"])) return { d: day, n: v["n"], b: v["b"] };
    return { d: day, n: 0, b: 0 };
  }

  /** The purge has started (`purging`): from then on the trash cannot be undone. */
  purgeStarted(): boolean {
    return this.#sql.exec("SELECT 1 FROM meta WHERE k = ?", ARTIFACT_META.purging).toArray().length > 0;
  }

  /** Written once per purge, before its first R2 delete; a later run keeps the first start. */
  markPurging(since: string): void {
    this.#sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO NOTHING", ARTIFACT_META.purging, since);
  }

  #upsert(k: string, v: string): void {
    this.#sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v", k, v);
  }

  #value(k: ArtifactMetaKey): string | undefined {
    return this.#sql.exec<MetaRow>("SELECT k, v FROM meta WHERE k = ?", k).toArray()[0]?.v;
  }
}
