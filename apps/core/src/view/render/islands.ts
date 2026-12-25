// The JSON islands in the text view (ARCHITECTURE 9.10 step 5): merge by id with the loaded documents, the island
// tables with their state, and the line for each island that the view does not show.

import type { CollectionPath, DocPath, LiveDoc } from "@kartka/proto/data";
import { docIdOf, isPathSegment } from "@kartka/proto/paths";
import type { Extract, ExtractIsland, IslandSkipReason } from "../extract/model.ts";
import type { AgentViewData, DocStub } from "../../contracts/artifact-rpc.ts";
import {
  fieldName,
  islandHeading,
  moreFieldsLine,
  moreRowsLine,
  plural,
  rowIdCell,
  skipLine,
  tableHead,
  tableRow,
} from "../markdown.ts";
import { viewQuery, type Ctx, type MergeResult, type Section } from "./context.ts";
import { cell, collectionUrl, dataCutMax, groupDocs, isStub, writeDocTable } from "./data.ts";

const MERGED_FIELDS_MAX = 4;

/** Most merged field names that a merge keeps per collection (columns plus the "more fields" line). */
const MERGED_NAMES_MAX = 64;

/** The merge-by-id rule of 9.10 step 5 over the loaded documents, with each island's allIds. */
export function mergeIslands(islands: readonly ExtractIsland[], data: AgentViewData): MergeResult {
  const result: MergeResult = { merged: new Map(), orphans: new Map(), hidden: new Map(), plain: [] };
  const groups = groupDocs(data.docs);
  const keyed = islands
    .filter((i) => i.keyed)
    .map((island) => ({ island, all: new Set(island.allIds), shown: new Set(island.ids) }));
  for (const collection of [...groups.keys()].sort()) {
    const docs = groups.get(collection) as (LiveDoc | DocStub)[];
    let match: (typeof keyed)[number] | null = null;
    let qualified = 0;
    for (const k of keyed) {
      let n = 0;
      for (const d of docs) if (k.all.has(docIdOf(d.path))) n++;
      if (n >= 1 && n * 2 >= docs.length) {
        qualified++;
        match = k;
      }
    }
    if (qualified !== 1 || match === null) {
      result.plain.push(collection);
      continue;
    }
    const fields = new Set<string>();
    const orphans: (LiveDoc | DocStub)[] = [];
    let hidden = 0;
    for (const d of docs) {
      const id = docIdOf(d.path);
      if (match.all.has(id)) {
        if (!match.shown.has(id)) hidden++;
        if (!isStub(d) && fields.size < MERGED_NAMES_MAX) for (const f of Object.keys(d.data)) fields.add(f);
      } else if (match.island.partlyKnown) hidden++;
      else orphans.push(d);
    }
    const list = result.merged.get(match.island.id);
    const entry = { collection, fields: [...fields].slice(0, MERGED_NAMES_MAX) };
    if (list) list.push(entry);
    else result.merged.set(match.island.id, [entry]);
    if (orphans.length > 0) result.orphans.set(collection, orphans);
    if (hidden > 0) result.hidden.set(collection, hidden);
  }
  return result;
}

/** True when `<collection>/<rowId>` lies inside the range this answer loaded: a missing row is "(no document)". */
export function isLoaded(path: DocPath, data: AgentViewData, after?: DocPath): boolean {
  // Documents come in path order (`ORDER BY path`, SQLite BINARY); paths are ASCII, so JS string order is the same.
  if (after !== undefined && !(path > after)) return false;
  if (data.more) {
    const end = data.after ?? data.docs.at(-1)?.path;
    if (end === undefined || path > end) return false;
  }
  return true;
}

function tableCutLine(ctx: Ctx): string {
  if (ctx.input.part === "page") return "(table cut here; the rest is not available as text)";
  return `(table cut here; all rows: ${viewQuery(ctx, "part=page")}; their state: ${viewQuery(ctx, "part=data")})`;
}

export function islandSection(ctx: Ctx, island: ExtractIsland, withState: boolean): Section {
  const merged = withState ? (ctx.merge?.merged.get(island.id) ?? []) : [];
  const heading = islandHeading(
    island.id,
    island.total,
    merged.map((m) => m.collection),
  );
  const cut = (): string => tableCutLine(ctx);
  const cutMax = 80 + 2 * ctx.al + 2 * ctx.input.urls.view.length;
  // An orphan table under the island can end with the data cut line, which is often the longer one. The stub
  // of the section never holds it, so only the island's own writing keeps room for it.
  const orphans = merged.some((m) => (ctx.merge?.orphans.get(m.collection)?.length ?? 0) > 0);
  const ownCut = orphans ? Math.max(cutMax, dataCutMax(ctx)) : cutMax;
  return {
    heading,
    cutLine: cut,
    cutMax,
    write: (tail) => writeIsland(ctx, island, merged, ownCut + 1 + tail, tail),
  };
}

function writeIsland(
  ctx: Ctx,
  island: ExtractIsland,
  merged: { collection: CollectionPath; fields: string[] }[],
  reserve: number,
  tail: number,
): void {
  const { body, data, input } = ctx;
  const cut = (): void => body.stop(tableCutLine(ctx));
  // Merged columns: up to MERGED_FIELDS_MAX fields per collection; a collection without fields gets one column.
  const cols: { c: CollectionPath; fields: string[]; docs: Map<string, LiveDoc | DocStub> }[] = [];
  const more: string[] = island.moreFields.slice();
  const groups = data ? groupDocs(data.docs) : new Map<CollectionPath, (LiveDoc | DocStub)[]>();
  for (const m of merged) {
    const docs = new Map<string, LiveDoc | DocStub>();
    for (const d of groups.get(m.collection) ?? []) docs.set(docIdOf(d.path), d);
    cols.push({ c: m.collection, fields: m.fields.slice(0, MERGED_FIELDS_MAX), docs });
    for (const f of m.fields.slice(MERGED_FIELDS_MAX)) more.push(`${m.collection}.${fieldName(f)}`);
  }
  const columns = ["id", ...island.fields];
  for (const col of cols) {
    if (col.fields.length === 0) columns.push(col.c);
    else for (const f of col.fields) columns.push(`${col.c}.${fieldName(f)}`);
  }
  const [head, sep] = tableHead(columns);
  if (!body.fit(head, reserve) || !body.fit(sep, reserve)) return cut();
  for (let r = 0; r < island.rows.length; r++) {
    const id = island.ids[r] ?? "";
    const cells = [rowIdCell(id, r), ...(island.rows[r] as string[])];
    const used: number[] = [];
    for (const col of cols) {
      const d = id === "" ? undefined : col.docs.get(id);
      const width = Math.max(1, col.fields.length);
      if (d !== undefined) {
        used.push(ctx.index.get(d.path) ?? -1);
        if (isStub(d)) cells.push(`(document of ${d.size} bytes)`, ...new Array<string>(width - 1).fill(""));
        else if (col.fields.length === 0) cells.push("(empty document)");
        else for (const f of col.fields) cells.push(cell(d.data, f));
      } else {
        const path = `${col.c}/${id}`;
        const known = !isPathSegment(id) || (data !== null && isLoaded(path, data, input.after));
        cells.push(known ? "(no document)" : "(not loaded)", ...new Array<string>(width - 1).fill(""));
      }
    }
    if (!body.fit(tableRow(cells), reserve)) return cut();
    for (const k of used) if (k >= 0) ctx.shown[k] = true;
  }
  const notes: string[] = [];
  if (island.total > island.rows.length) notes.push(moreRowsLine(island.id, island.total - island.rows.length));
  if (more.length > 0) notes.push(moreFieldsLine(more));
  for (const col of cols) {
    const loaded = groups.get(col.c)?.length ?? 0;
    const count = ctx.counts.get(col.c);
    if (count !== undefined && loaded < count) {
      const of = data?.countsCut ? `at least ${count}` : String(count);
      notes.push(
        `(${loaded} of ${of} documents of ${col.c} loaded; rows marked "not loaded" may have state: ${collectionUrl(ctx, col.c)})`,
      );
    }
    const hidden = ctx.merge?.hidden.get(col.c) ?? 0;
    if (hidden > 0) {
      notes.push(
        `(${plural(hidden, "document")} of ${col.c} ${hidden === 1 ? "belongs" : "belong"} to rows not shown here: ${collectionUrl(ctx, col.c)})`,
      );
    }
  }
  for (const l of notes) if (!body.fit(l, reserve)) return cut();
  for (const col of cols) {
    const orphans = ctx.merge?.orphans.get(col.c);
    if (!orphans) continue;
    const title = `### ${col.c}: documents that match no row of ${island.id}`;
    const ok = writeDocTable(
      ctx,
      col.c,
      orphans,
      (k) => (k < orphans.length ? `${title} (${k} of ${orphans.length} shown)` : title),
      tail,
    );
    if (!ok) return;
  }
}

/** One line for each island that the view does not show. Dropped when the answer is cut. */
export function skipSection(ctx: Ctx, x: Extract): Section {
  return {
    heading: skipLine(x.skipped[0] as { id: string; reason: IslandSkipReason }),
    cutLine: () => "",
    cutMax: 0,
    write: (tail) => {
      for (const s of x.skipped.slice(1)) if (!ctx.body.fit(skipLine(s), tail)) return;
    },
  };
}
