// The JSON islands of a page in the extract (ARCHITECTURE 9.10 step 6): each island script's text as it streams in,
// then checked, parsed and kept within the table budget of the view (view/markdown.ts prints the same lines).

import { PATH_SEGMENT_RE } from "@kartka/proto/data";
import { isPlainObject } from "@kartka/proto/json";
import {
  cutText,
  fieldName,
  islandHeading,
  mdValue,
  MORE_FIELDS_KEPT,
  moreFieldsLine,
  moreRowsLine,
  rowIdCell,
  skipLine,
  tableHead,
  tableRow,
} from "../markdown.ts";
import { EXTRACT_LIMITS as L, type ExtractIsland, type IslandSkipReason } from "./model.ts";
import { collapse } from "./text.ts";

// Internal caps. They bound memory and CPU; they do not change what a normal page shows.
/** Skip lines in one extract, and ids in each publish list. */
const SKIPPED_MAX = 16;
const PUBLISH_IDS_MAX = 64;
const ISLAND_STRINGS_MAX = 500;
const ISLAND_STRING_MIN = 8;

const ISLAND_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** UTF-8 bytes of `s`, or `max + 1` as soon as it passes `max`. */
function utf8Length(s: string, max: number): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff) {
      n += 4;
      i++;
    } else n += 3;
    if (n > max) return max + 1;
  }
  return n;
}

/**
 * The JSON islands of one page (9.10 step 6): the text of each island script as it streams in, then checked, parsed
 * and cut to the table budget of the view. The publish also keeps their string values (content_duplicated).
 */
export class Islands {
  /** The islands that the view shows. */
  readonly kept: ExtractIsland[] = [];
  readonly skipped: { id: string; reason: IslandSkipReason }[] = [];
  readonly invalid: string[] = [];
  readonly badShape: string[] = [];
  readonly strings = new Set<string>();
  private tableUsed = 0;
  private idsLeft = L.islandIds;
  // The island script being read
  private id = "";
  private buf = "";
  private over = false;

  private readonly publish: boolean;

  constructor(publish: boolean) {
    this.publish = publish;
  }

  /** An island script starts. */
  start(id: string): void {
    this.id = id;
    this.buf = "";
    this.over = false;
  }

  text(chunk: string): void {
    if (this.over) return;
    this.buf += chunk;
    // Characters are a lower bound of bytes; the exact byte count comes at the end.
    if (this.buf.length > L.islandBytes) {
      this.over = true;
      this.buf = "";
    }
  }

  /** Its end tag, or the end of the document. */
  end(): void {
    this.add(this.id, this.over ? null : this.buf);
    this.buf = "";
  }

  private skip(rawId: string, reason: IslandSkipReason): void {
    const where = cutText(rawId, 64);
    const list = reason === "invalid_json" ? this.invalid : this.badShape;
    if (list.length < PUBLISH_IDS_MAX) list.push(where);
    if (this.skipped.length >= SKIPPED_MAX) return;
    const s = { id: rawId === "" ? "(empty id)" : fieldName(rawId), reason };
    this.skipped.push(s);
    this.tableUsed += skipLine(s).length + 1;
  }

  private add(rawId: string, text: string | null): void {
    if (!ISLAND_ID_RE.test(rawId)) return this.skip(rawId, "bad_id");
    if (text === null || utf8Length(text, L.islandBytes) > L.islandBytes) return this.skip(rawId, "too_large");
    let value: unknown;
    try {
      // Script text has no character references, so it goes to JSON.parse as written.
      value = JSON.parse(text);
    } catch {
      return this.skip(rawId, "invalid_json");
    }
    if (!Array.isArray(value) || value.length === 0 || !value.every(isPlainObject)) return this.skip(rawId, "not_rows");
    if (this.kept.length >= L.islands) return this.skip(rawId, "too_many");
    this.kept.push(this.build(rawId, value as Record<string, unknown>[]));
  }

  private build(id: string, rows: Record<string, unknown>[]): ExtractIsland {
    const names = new Set<string>();
    const seen = new Set<string>();
    const allIds: string[] = [];
    let keyed = true;
    let partlyKnown = false;
    for (const row of rows) {
      for (const k of Object.keys(row)) {
        if (names.size >= L.islandFields + MORE_FIELDS_KEPT) break;
        if (k !== "id") names.add(k);
      }
      const rid = rowId(row);
      if (rid === null || seen.has(rid)) keyed = false;
      else seen.add(rid);
      if (rid !== null && PATH_SEGMENT_RE.test(rid)) {
        if (this.idsLeft > 0) {
          allIds.push(rid);
          this.idsLeft--;
        } else partlyKnown = true;
      }
      if (this.publish) this.addStrings(row);
    }
    const all = [...names];
    const raw = all.slice(0, L.islandFields);
    const fields = raw.map(fieldName);
    const moreFields = all.slice(L.islandFields).map(fieldName);
    // Rows are kept while all island tables, without state, stay within islandTableChars.
    const [head, sep] = tableHead(["id", ...fields]);
    const moreLine = moreFields.length > 0 ? moreFieldsLine(moreFields).length + 1 : 0;
    const cutLine = moreRowsLine(id, rows.length).length + 1;
    let used = this.tableUsed + islandHeading(id, rows.length).length + 1 + head.length + 1 + sep.length + 1 + moreLine;
    const kept: string[][] = [];
    const ids: string[] = [];
    const last = Math.min(rows.length, L.islandRows);
    for (let r = 0; r < last; r++) {
      const row = rows[r] as Record<string, unknown>;
      const rid = rowId(row) ?? "";
      const cells = raw.map((f) => (Object.hasOwn(row, f) ? mdValue(row[f]) : ""));
      const size = tableRow([rowIdCell(rid, r), ...cells]).length + 1;
      if (used + size + (r + 1 < rows.length ? cutLine : 0) > L.islandTableChars) break;
      used += size;
      kept.push(cells);
      ids.push(rid);
    }
    if (kept.length < rows.length) used += cutLine;
    this.tableUsed = used;
    return { id, fields, moreFields, keyed, ids, allIds, partlyKnown, rows: kept, total: rows.length };
  }

  private addStrings(row: Record<string, unknown>): void {
    if (this.strings.size >= ISLAND_STRINGS_MAX) return;
    for (const v of Object.values(row)) {
      if (typeof v !== "string" || v.length < ISLAND_STRING_MIN) continue;
      const s = collapse(v).trim();
      if (s.length < ISLAND_STRING_MIN) continue;
      this.strings.add(s);
      if (this.strings.size >= ISLAND_STRINGS_MAX) return;
    }
  }
}

/** A row id as a string: a string, or a finite number in decimal form; null for anything else. */
function rowId(row: Record<string, unknown>): string | null {
  if (!Object.hasOwn(row, "id")) return null;
  const v = row["id"];
  if (typeof v === "string") return v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}
