// The data part of the text view (ARCHITECTURE 9.10 step 5): the documents as tables, their counts, the data cut
// line and the next data page.

import type { CollectionPath, LiveDoc } from "@kartka/proto/data";
import { docIdOf, parentOf } from "@kartka/proto/paths";
import type { AgentViewData, DocStub } from "../../contracts/artifact-rpc.ts";
import {
  autolink,
  fieldName,
  mdValue,
  MORE_FIELDS_KEPT,
  moreFieldsLine,
  plural,
  tableHead,
  tableRow,
} from "../markdown.ts";
import type { Ctx, Section } from "./context.ts";

const TABLE_FIELDS_MAX = 12;

export function groupDocs(docs: readonly (LiveDoc | DocStub)[]): Map<CollectionPath, (LiveDoc | DocStub)[]> {
  const groups = new Map<CollectionPath, (LiveDoc | DocStub)[]>();
  for (const d of docs) {
    const c = parentOf(d.path);
    const g = groups.get(c);
    if (g) g.push(d);
    else groups.set(c, [d]);
  }
  return groups;
}

export function isStub(d: LiveDoc | DocStub): d is DocStub {
  return "truncated" in d && d.truncated === true;
}

function q(p: string): string {
  return encodeURIComponent(p);
}

/** The URL of one collection as JSON, printed. */
export function collectionUrl(ctx: Ctx, c: CollectionPath): string {
  return autolink(`${ctx.input.urls.dataJson}?collection=${q(c)}`);
}

/** The "Next data page" URL from what this answer printed, or null when nothing is left. */
export function nextUrl(ctx: Ctx): string | null {
  const { data, input } = ctx;
  if (!data) return null;
  const docs = data.docs;
  let k = 0;
  while (k < docs.length && ctx.shown[k]) k++;
  const base = input.urls.view;
  if (k < docs.length) {
    if (k > 0) return `${base}?after=${q((docs[k - 1] as LiveDoc | DocStub).path)}`;
    return input.after !== undefined ? `${base}?after=${q(input.after)}` : `${base}?part=data`;
  }
  if (!data.more) return null;
  const end = data.after ?? docs.at(-1)?.path ?? input.after;
  return end === undefined ? `${base}?part=data` : `${base}?after=${q(end)}`;
}

/** The data cut line at its longest, for reserves: the next URL, the collection and its URL hold a path each. */
export function dataCutMax(ctx: Ctx): number {
  return 80 + 2 * ctx.al + ctx.input.urls.view.length + ctx.input.urls.dataJson.length + 3 * Math.max(ctx.pathMax, 10);
}

function dataCutLine(ctx: Ctx, c: CollectionPath): string {
  const next = nextUrl(ctx) ?? `${ctx.input.urls.view}?part=data`;
  return `(cut here; more data: ${autolink(next)}; all of ${c} as JSON: ${collectionUrl(ctx, c)})`;
}

/** The collection to name in a data cut line: the first one with a document this answer did not print. */
function cutCollection(ctx: Ctx): CollectionPath {
  const docs = ctx.data?.docs ?? [];
  for (let i = 0; i < docs.length; i++) if (!ctx.shown[i]) return parentOf((docs[i] as LiveDoc | DocStub).path);
  const end = ctx.data?.after ?? docs.at(-1)?.path;
  return end === undefined ? ([...ctx.counts.keys()].sort()[0] ?? "") : parentOf(end);
}

/** The first TABLE_FIELDS_MAX top-level fields of the documents, in first-seen order, and the rest. */
function docFields(docs: readonly (LiveDoc | DocStub)[]): [string[], string[]] {
  const seen = new Set<string>();
  for (const d of docs) {
    if (isStub(d)) continue;
    for (const f of Object.keys(d.data)) {
      if (seen.size >= TABLE_FIELDS_MAX + MORE_FIELDS_KEPT) break;
      seen.add(f);
    }
  }
  const all = [...seen];
  return [all.slice(0, TABLE_FIELDS_MAX), all.slice(TABLE_FIELDS_MAX)];
}

export function cell(data: Record<string, unknown>, f: string): string {
  return Object.hasOwn(data, f) ? mdValue(data[f]) : "";
}

/**
 * Writes a blank line and `docs` of collection `c` as a data table under `heading(k)`, where k is the number of
 * rows that fit. Returns false when the answer cap cut it; the data cut line is then written.
 */
export function writeDocTable(
  ctx: Ctx,
  c: CollectionPath,
  docs: readonly (LiveDoc | DocStub)[],
  heading: (shown: number) => string,
  tail: number,
): boolean {
  const { body } = ctx;
  const reserve = dataCutMax(ctx) + 1 + tail;
  // The heading at its longest: the shown count has at most as many digits as the total.
  const headMax = heading(docs.length).length + 24;
  if (body.cut || body.used + 1 + headMax + 1 + reserve > body.limit) {
    body.stop(dataCutLine(ctx, c));
    return false;
  }
  const [fields, more] = docFields(docs);
  const [head, sep] = tableHead(["id", ...fields.map(fieldName)]);
  const moreLine = more.length > 0 ? moreFieldsLine(more.map(fieldName)) : null;
  // Rows first, so that the heading can say how many fit.
  let used = body.used + 1 + headMax + 1 + head.length + 1 + sep.length + 1 + (moreLine ? moreLine.length + 1 : 0);
  const rows: string[] = [];
  const idx: number[] = [];
  for (const d of docs) {
    const id = mdValue(docIdOf(d.path));
    const line = isStub(d)
      ? tableRow([id, `(document of ${d.size} bytes; see ${collectionUrl(ctx, c)})`])
      : tableRow([id, ...fields.map((f) => cell(d.data, f))]);
    if (used + line.length + 1 + reserve > body.limit) break;
    used += line.length + 1;
    rows.push(line);
    idx.push(ctx.index.get(d.path) ?? -1);
  }
  body.put("");
  body.put(heading(rows.length));
  if (rows.length === 0) {
    body.stop(dataCutLine(ctx, c));
    return false;
  }
  body.put(head);
  body.put(sep);
  for (let i = 0; i < rows.length; i++) {
    body.put(rows[i] as string);
    const k = idx[i] as number;
    if (k >= 0) ctx.shown[k] = true;
  }
  if (moreLine) body.put(moreLine);
  if (rows.length < docs.length) {
    body.stop(dataCutLine(ctx, c));
    return false;
  }
  return true;
}

/** `<n> collections, <m> documents: a (3, merged into items above), b (5)`, at most 1,000 characters. */
function countsLine(ctx: Ctx, data: AgentViewData): string {
  let counts = ctx.counts;
  if (counts.size === 0 && data.docs.length > 0) {
    counts = new Map();
    for (const [c, docs] of groupDocs(data.docs)) counts.set(c, docs.length);
  }
  const names = [...counts.keys()].sort();
  if (names.length === 0) return "No documents yet.";
  const pre = data.countsCut ? "at least " : "";
  let total = 0;
  for (const c of names) total += counts.get(c) ?? 0;
  const into = new Map<CollectionPath, string>();
  for (const [island, list] of ctx.merge?.merged ?? []) for (const m of list) into.set(m.collection, island);
  let line = `${pre}${plural(names.length, "collection")}, ${pre}${plural(total, "document")}: `;
  for (let i = 0; i < names.length; i++) {
    const c = names[i] as string;
    const m = into.get(c);
    const pair = `${c} (${pre}${counts.get(c) ?? 0}${m !== undefined ? `, merged into ${m} above` : ""})`;
    const sep = i === 0 ? "" : ", ";
    if (line.length + sep.length + pair.length > 1_000 - 3) {
      line += ", …";
      break;
    }
    line += sep + pair;
  }
  return line;
}

export function dataSection(ctx: Ctx, data: AgentViewData): Section {
  return {
    heading: "## Data",
    cutLine: () => dataCutLine(ctx, cutCollection(ctx)),
    cutMax: dataCutMax(ctx),
    write: (tail) => {
      const { body } = ctx;
      const reserve = dataCutMax(ctx) + 1 + tail;
      if (!body.fit(countsLine(ctx, data), reserve)) return body.stop(dataCutLine(ctx, cutCollection(ctx)));
      const groups = groupDocs(data.docs);
      const plain = ctx.merge ? ctx.merge.plain : [...groups.keys()].sort();
      for (const c of plain) {
        const docs = groups.get(c) ?? [];
        if (docs.length === 0) continue;
        const n = Math.max(ctx.counts.get(c) ?? 0, docs.length);
        const of = `${data.countsCut ? "at least " : ""}${plural(n, "document")}`;
        const ok = writeDocTable(ctx, c, docs, (k) => `### ${c} (${of}${k < n ? `, ${k} shown` : ""})`, tail);
        if (!ok) return;
      }
      if (data.more) body.stop(dataCutLine(ctx, cutCollection(ctx)));
    },
  };
}
