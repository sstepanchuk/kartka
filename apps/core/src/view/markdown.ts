// The markdown primitives of the text view (ARCHITECTURE 9.10 steps 4 to 6): one value as one escaped line, and the
// table lines and notes that the extract's island budget counts (view/extract/), so that the budget equals what
// view/render/ prints. Pure code.

import type { IslandSkipReason } from "./extract/model.ts";

const VALUE_MAX_CHARS = 300;

// ---------------------------------------------------------------------------------------------------------
// Values

/** A line break in a value. */
const BREAK = " ⏎ ";
/** Any character that `clean` changes: C0 and C1 controls, DEL, zero-width and bidi controls, line separators. */
const SPECIAL_RE = /[\u0000-\u001f\u007f-\u009f\u200b\u200c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;
/** Characters that markdown reads as syntax anywhere in a line. */
const MD_RE = /[\\`|<>[\]]/g;
/** Characters that open a block (heading, quote, list, setext line, fence) at the start of a line. */
const LEAD_RE = /^[#>+=~*-]/;
/** An ordered-list marker: 1 to 9 digits, then "." or ")", then a space or the end. */
const LIST_NUMBER_RE = /^(\d{1,9})[.)](?=\s|$)/;

/** Drops a cut at `n` back by one when it would split a surrogate pair. */
function cutIndex(s: string, n: number): number {
  if (n <= 0) return 0;
  if (n >= s.length) return s.length;
  const c = s.charCodeAt(n - 1);
  return c >= 0xd800 && c <= 0xdbff ? n - 1 : n;
}

/** The first `n` UTF-16 units of `s`, never half of a surrogate pair. */
export function cutText(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, cutIndex(s, n));
}

/** Removes controls (see SPECIAL_RE) and writes a line break as `br`. Tab becomes a space. */
function isStripped(c: number): boolean {
  return (
    c < 0x20 ||
    (c >= 0x7f && c <= 0x9f) ||
    (c >= 0x200b && c <= 0x200f && c !== 0x200d) ||
    (c >= 0x202a && c <= 0x202e) ||
    (c >= 0x2066 && c <= 0x2069) ||
    c === 0xfeff
  );
}

/**
 * The text of `s` without controls, at most `max` units, and the number of source units that did not fit. The
 * loop stops at `max`, so a long value costs only the part that shows.
 */
function clean(s: string, max: number, br: string): [string, number] {
  if (!SPECIAL_RE.test(s)) {
    if (s.length <= max) return [s, 0];
    const end = cutIndex(s, max);
    return [s.slice(0, end), s.length - end];
  }
  let out = "";
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s.charCodeAt(i);
    let piece: string;
    let step = 1;
    if (c === 0x0d) {
      piece = br;
      if (s.charCodeAt(i + 1) === 0x0a) step = 2;
    } else if (c === 0x0a || c === 0x2028 || c === 0x2029) {
      piece = br;
    } else if (c === 0x09) {
      piece = " ";
    } else if (isStripped(c)) {
      i++;
      continue;
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < n) {
      piece = s.slice(i, i + 2);
      step = 2;
    } else {
      piece = s[i] as string;
    }
    if (out.length + piece.length > max) break;
    out += piece;
    i += step;
  }
  return [out, n - i];
}

/** Backslash before each character that markdown reads as syntax anywhere in a line: no link, image, HTML or code. */
export function escapeInline(s: string): string {
  return s.replace(MD_RE, "\\$&");
}

/** Backslash before markdown syntax, and before a block marker at the start. */
function escapeMd(s: string): string {
  const out = escapeInline(s);
  if (LEAD_RE.test(out)) return `\\${out}`;
  const m = LIST_NUMBER_RE.exec(out);
  if (m) {
    const k = (m[1] as string).length;
    return `${out.slice(0, k)}\\${out.slice(k)}`;
  }
  return out;
}

/** One table cell: to text, controls out, line breaks as " ⏎ ", cut with "… (+N chars)", markdown-escaped. */
export function mdValue(v: unknown, max: number = VALUE_MAX_CHARS): string {
  let s: string;
  if (typeof v === "string") s = v;
  else if (typeof v === "number" || typeof v === "boolean") return String(v);
  else if (v === null || v === undefined) return "";
  else {
    try {
      s = JSON.stringify(v) ?? "";
    } catch {
      s = "";
    }
  }
  const [text, rest] = clean(s, max, BREAK);
  return rest > 0 ? `${escapeMd(text)}… (+${rest} chars)` : escapeMd(text);
}

/** `s` without the controls that mdValue removes; a tab or a line break becomes a space. */
export function stripControls(s: string): string {
  return clean(s, Number.MAX_SAFE_INTEGER, " ")[0];
}

/** A header value (title, person): controls out, whitespace collapsed, cut at `max`, escaped as mdValue. */
export function oneLine(s: string, max: number): string {
  const [text] = clean(s, Number.MAX_SAFE_INTEGER, " ");
  const t = text.replace(/\s+/g, " ").trim();
  return escapeMd(t.length > max ? `${cutText(t, max)}…` : t);
}

/** A field name in a header cell or a "more fields" line: mdValue with a cap of 64. */
export function fieldName(name: string): string {
  return mdValue(name, 64);
}

// ---------------------------------------------------------------------------------------------------------
// Table lines, shared with the extract (view/extract/islands.ts: its island budget counts these exact strings)

/** `| a | b |`. The cells are escaped already. */
export function tableRow(cells: readonly string[]): string {
  return `| ${cells.join(" | ")} |`;
}

/** The header row and the separator row. */
export function tableHead(columns: readonly string[]): [string, string] {
  return [tableRow(columns), `|${"---|".repeat(columns.length)}`];
}

/** The id cell of an island row: the escaped id, or the row number for a row without one. */
export function rowIdCell(id: string, index: number): string {
  return id === "" ? `(row ${index + 1})` : mdValue(id);
}

/** `## Fixed content: <id> (<n> rows[; state from <c>, … merged by id])`. */
export function islandHeading(id: string, total: number, merged: readonly string[] = []): string {
  const state = merged.length > 0 ? `; state from ${merged.join(", ")} merged by id` : "";
  return `## Fixed content: ${id} (${plural(total, "row")}${state})`;
}

/** The cut line for island rows past the extract caps. */
export function moreRowsLine(id: string, n: number): string {
  return `(${n} more ${n === 1 ? "row" : "rows"} of ${id} ${n === 1 ? "is" : "are"} not available as text)`;
}

/** Field names that have no column. The names are escaped already. */
export function moreFieldsLine(names: readonly string[]): string {
  let s = `(more fields, not shown here: ${names.join(", ")})`;
  if (s.length > MORE_FIELDS_MAX) s = `${cutText(s, MORE_FIELDS_MAX - 2)}…)`;
  return s;
}

const MORE_FIELDS_MAX = 600;
/** Field names past a table's columns that it keeps for its "more fields" line (an island's, a data table's). */
export const MORE_FIELDS_KEPT = 64;

const SKIP_REASON: Readonly<Record<IslandSkipReason, string>> = {
  bad_id: "its id is not 1 to 64 letters, digits, _ or -",
  too_large: "its JSON is over 256 KiB",
  invalid_json: "its JSON does not parse",
  not_rows: "it is not a non-empty array of objects",
  too_many: "the view shows at most 8 islands",
};

/** The line for an island that the view does not show. The id is escaped already. */
export function skipLine(s: { id: string; reason: IslandSkipReason }): string {
  return `(island ${s.id} is not shown: ${SKIP_REASON[s.reason]})`;
}

export function plural(n: number, word: string): string {
  return `${n} ${n === 1 ? word : `${word}s`}`;
}

// ---------------------------------------------------------------------------------------------------------
// URLs

/** A URL as the view prints it: `<url>` when it holds `~` (a follow token), else as it is. */
export function autolink(url: string): string {
  return url.includes("~") ? `<${url}>` : url;
}
