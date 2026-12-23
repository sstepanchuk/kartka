// The extractor of the text view (ARCHITECTURE 9.10 step 6): the static text of index.html, its JSON islands and
// the author's notes, already escaped for markdown. It runs at publish (for the feedback of ARCHITECTURE 7 and to
// fill the cache) and on a cold view. The result is cached by id, rev and EXTRACT_VERSION only.
//
// Two HTMLRewriter passes run as one stream. Pass 1 empties every element whose text the view skips, and every
// script that is not an island or the notes. It has no text handler, so a 2 MB inline script costs no JS calls.
// Pass 2 reads the rest with one document text handler and an explicit selector list (never `*`). A text handler
// on any element would also get the text of every script inside it: lol-html cuts script text at each "<", and a
// measured 2 MB script made 315,000 calls. Pass 1 removes that cost.

import { PATH_SEGMENT_RE } from "@kartka/proto/data";
import { isPlainObject } from "@kartka/proto/guards";
import type { ArtifactId, Revision } from "@kartka/proto/ids";
import { ASSET_ENTRY, assetKey, type Reach } from "../contracts.ts";
import { ORIGIN } from "../hosts.ts";
import { parseKartkaLink, reachOf } from "../links.ts";
import {
  cutText,
  escapeInline,
  fieldName,
  islandHeading,
  mdValue,
  moreFieldsLine,
  moreRowsLine,
  oneLine,
  rowIdCell,
  skipLine,
  stripControls,
  tableHead,
  tableRow,
} from "./render.ts";

// Raise it with any change to the output. 2: a `kartka:` link prints its card id (links between cards, 4.11).
export const EXTRACT_VERSION = 2;

export const EXTRACT_LIMITS: {
  readonly inputBytes: number;
  readonly textChars: number;
  readonly lineChars: number;
  readonly notesChars: number;
  readonly islands: number;
  readonly islandBytes: number;
  readonly islandRows: number;
  readonly islandTableChars: number;
  readonly islandFields: number;
  readonly islandIds: number;
  readonly fieldNameChars: number;
  readonly titleChars: number;
  readonly descriptionChars: number;
} = {
  inputBytes: 2 * 1024 * 1024,
  textChars: 7_000,
  lineChars: 1_000,
  notesChars: 2_000,
  islands: 8,
  islandBytes: 256 * 1024,
  islandRows: 200,
  islandTableChars: 7_000, // island tables without state, headings and skip lines included
  islandFields: 12,
  islandIds: 2_000, // ids kept for merge, all islands together
  fieldNameChars: 64,
  titleChars: 200,
  descriptionChars: 300,
};

export type IslandSkipReason = "bad_id" | "too_large" | "invalid_json" | "not_rows" | "too_many";

export type ExtractIsland = {
  id: string; // matches [A-Za-z0-9_-]{1,64}
  fields: string[]; // escaped names, first-seen order, at most 12
  moreFields: string[]; // escaped names past the 12th
  keyed: boolean; // every row, shown or not, has a unique id that is a string or a finite number
  ids: string[]; // raw row ids as strings for the kept rows; "" for a row without one
  allIds: string[]; // raw ids of all rows that match PATH_SEGMENT_RE, within islandIds
  partlyKnown: boolean; // allIds stopped at the islandIds cap
  rows: string[][]; // escaped cells (mdValue), in `fields` order, for the kept rows
  total: number; // all rows of the island, kept or not
};

/** What the view needs. Every string except `ids` is already escaped for markdown. Cached as JSON. */
export type Extract = {
  v: number; // EXTRACT_VERSION
  title: string;
  description: string;
  lines: string[]; // prefixed page lines, at most textChars in total
  lineTotal: number; // all page lines, kept or not
  notes: string;
  islands: ExtractIsland[];
  skipped: { id: string; reason: IslandSkipReason }[];
};

/** Publish only, never cached: the view extract plus the inputs of the checks in ARCHITECTURE 7. */
export type PublishExtract = {
  view: Extract;
  rawLines: string[]; // page lines before escaping and prefixes, within textChars: content_duplicated reads them
  rawNotes: string; // notes before any processing: the `{{` check reads it
  islandStrings: string[]; // distinct island string values of 8+ characters, whitespace collapsed, at most 500
  scriptLiterals: string[]; // prose literals of the inline scripts
  invalid: string[]; // ids of islands that JSON.parse refused
  badShape: string[]; // ids of islands skipped for bad_id, too_large, not_rows or too_many
  inlineMedia: boolean; // a data: URL or a base64 run of 32 KB or more in an inline script
  reach: Reach | null; // the first meta[name="kartka-reach"]: "view", "data", or null (ARCHITECTURE 4.11 item 2)
};

export type ExtractStore = {
  cache: Cache; // caches.default in the Worker
  bucket: R2Bucket; // env.BUCKET
  waitUntil(p: Promise<unknown>): void;
};

const L = EXTRACT_LIMITS;

// Internal caps. They bound memory and CPU; they do not change what a normal page shows.
/** Raw characters kept from one text node: enough for a full line after entities and whitespace shrink. */
const NODE_RAW_MAX = 4 * L.lineChars;
/** A line buffer stops growing here; the line is cut at lineChars anyway. */
const LINE_BUF_MAX = L.lineChars + 8;
/**
 * Raw title and raw notes that the view reads, in both modes. A handler keeps one unit more and result() cuts at
 * the cap, so the cut never depends on the chunks: a publish (a string) and a cold view (an R2 stream) cache the
 * same extract under one immutable key. The publish also keeps all raw notes, for the `{{` check only.
 */
const TITLE_RAW_MAX = 4 * L.titleChars;
const NOTES_RAW_VIEW_MAX = 8 * L.notesChars;
/** Skip lines in one extract, and ids in each publish list. */
const SKIPPED_MAX = 16;
const PUBLISH_IDS_MAX = 64;
/** Field names past the 12th that an island keeps for its "more fields" line. */
const MORE_FIELDS_KEPT = 64;
const ISLAND_STRINGS_MAX = 500;
const ISLAND_STRING_MIN = 8;
/** Prose literals: the content checks need a total over 1,000 and equal strings, never more than this. */
const LITERALS_MAX = 2_000;
const LITERAL_CHARS_MAX = 64 * 1024;
/** A longer literal is cut before the prose test. */
const LITERAL_TEST_MAX = 4_000;
const LITERAL_MIN = 20;
const BASE64_RUN_MIN = 32 * 1024;

const ISLAND_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// ---------------------------------------------------------------------------------------------------------
// Text

const NAMED_REFS: ReadonlyMap<string, string> = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", "\u00a0"],
  ["ensp", "\u2002"],
  ["emsp", "\u2003"],
  ["thinsp", "\u2009"],
  ["ndash", "\u2013"],
  ["mdash", "\u2014"],
  ["hellip", "\u2026"],
  ["laquo", "\u00ab"],
  ["raquo", "\u00bb"],
  ["lsaquo", "\u2039"],
  ["rsaquo", "\u203a"],
  ["lsquo", "\u2018"],
  ["rsquo", "\u2019"],
  ["sbquo", "\u201a"],
  ["ldquo", "\u201c"],
  ["rdquo", "\u201d"],
  ["bdquo", "\u201e"],
  ["copy", "\u00a9"],
  ["reg", "\u00ae"],
  ["trade", "\u2122"],
  ["euro", "\u20ac"],
  ["pound", "\u00a3"],
  ["yen", "\u00a5"],
  ["cent", "\u00a2"],
  ["times", "\u00d7"],
  ["divide", "\u00f7"],
  ["middot", "\u00b7"],
  ["bull", "\u2022"],
  ["deg", "\u00b0"],
  ["minus", "\u2212"],
  ["plusmn", "\u00b1"],
  ["frac12", "\u00bd"],
  ["frac14", "\u00bc"],
  ["frac34", "\u00be"],
  ["para", "\u00b6"],
  ["sect", "\u00a7"],
  // A soft hyphen is a hint for line breaks, not text.
  ["shy", ""],
]);

const REF_RE = /&(?:#(\d{1,7});?|#[xX]([0-9a-fA-F]{1,6});?|([A-Za-z][A-Za-z0-9]{1,7});)/g;

function fromCode(code: number): string {
  // What the HTML parser does with a null, a surrogate or a number past Unicode.
  if (code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return "\uFFFD";
  return String.fromCodePoint(code);
}

/** Decodes numeric references and the fixed named ones. Other names stay as written. */
function decodeRefs(s: string): string {
  if (!s.includes("&")) return s;
  return s.replace(REF_RE, (m, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (dec !== undefined) return fromCode(Number(dec));
    if (hex !== undefined) return fromCode(parseInt(hex, 16));
    return NAMED_REFS.get(name as string) ?? m;
  });
}

/** One space for each run of whitespace (no-break spaces included). */
function collapse(s: string): string {
  return s.replace(/\s+/g, " ");
}

/** Appends collapsed text to a line buffer: one space at a join, and nothing past LINE_BUF_MAX. */
function join(a: string, b: string): string {
  if (a.length >= LINE_BUF_MAX) return a;
  if (a === "") return b === " " ? "" : b;
  if (a.endsWith(" ") && b.startsWith(" ")) return a + b.slice(1);
  return a + b;
}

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

/** An absolute http or https URL from an href, or null. */
function linkUrl(raw: string): string | null {
  const v = raw.trim();
  if (!/^https?:\/\//i.test(v)) return null;
  try {
    const u = new URL(v);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.href.length > 500) return null;
    return u.href;
  } catch {
    return null;
  }
}

/** An image source to print: an absolute https URL or a relative path; never data: or another scheme. */
function imageSrc(raw: string): string | null {
  const v = raw.trim();
  if (v === "") return null;
  if (/^https:\/\//i.test(v)) return linkUrl(v);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(v) || v.startsWith("//")) return null;
  return v.length <= 300 && /^[^\s<>"'`\\]+$/.test(v) ? v : null;
}

// ---------------------------------------------------------------------------------------------------------
// Notes

const LINE_SPLIT_RE = /\r\n|[\n\r\u2028\u2029]/;
/** A notes line that could make a heading, a fence line (ours, or a `~~~` code fence) or a setext underline. */
const NOTES_ESCAPE_RE = /^(?:#|-----|~~~|[=\-\s]+$)/;

/**
 * Controls out, a backslash before inline syntax (as mdValue: no link, image, HTML or code) and where a line could
 * make markdown structure, blank runs as one, cut at notesChars. Lists and emphasis stay.
 */
function processNotes(raw: string): string {
  const out: string[] = [];
  let size = 0;
  let blank = false;
  for (const line of raw.split(LINE_SPLIT_RE)) {
    // Controls go first, so that a zero-width character cannot hide a "#" at the start.
    const t = stripControls(line);
    const body = t.trimStart();
    if (body === "") {
      if (out.length > 0) blank = true;
      continue;
    }
    if (blank) {
      out.push("");
      size += 1;
      blank = false;
    }
    const lead = t.slice(0, t.length - body.length);
    const s = `${lead}${NOTES_ESCAPE_RE.test(body) ? "\\" : ""}${escapeInline(body)}`;
    out.push(s);
    size += s.length + 1;
    if (size > L.notesChars) break;
  }
  const notes = out.join("\n");
  return notes.length > L.notesChars ? `${cutText(notes, L.notesChars)}…` : notes;
}

// ---------------------------------------------------------------------------------------------------------
// Inline scripts (publish only)

const OPEN_RE = /<!--|<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\t\n\f\r />])/gi;
const CLOSE_RE = new Map<string, RegExp>();
const TYPE_ATTR_RE = /(?:^|[\s"'/])type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i;
const SRC_ATTR_RE = /(?:^|[\s"'/])src\s*=/i;
const JS_TYPES = new Set([
  "",
  "module",
  "text/javascript",
  "application/javascript",
  "text/ecmascript",
  "application/ecmascript",
  "application/x-javascript",
  "application/x-ecmascript",
  "text/x-javascript",
  "text/x-ecmascript",
  "text/jscript",
  "text/livescript",
]);
// A data: URL with a media type; the bounds keep the search linear.
const DATA_URL_RE = /data:[a-z]{1,20}\/[a-z0-9.+-]{1,100}[;,]/i;

function closeRe(name: string): RegExp {
  let re = CLOSE_RE.get(name);
  if (!re) {
    re = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi");
    CLOSE_RE.set(name, re);
  }
  return re;
}

/** Index of the ">" that ends a start tag, past quoted attribute values; -1 when there is none. */
function startTagEnd(html: string, from: number): number {
  for (let i = from; i < html.length; i++) {
    const c = html.charCodeAt(i);
    if (c === 0x3e) return i;
    if (c === 0x22 || c === 0x27) {
      const j = html.indexOf(c === 0x22 ? '"' : "'", i + 1);
      if (j < 0) return -1;
      i = j;
    }
  }
  return -1;
}

/**
 * The text of each inline script (no `src`, a JavaScript type), from a scan of the raw HTML. It skips comments
 * and the raw text of the other elements that cannot hold tags. It reads each character at most a few times and
 * makes no HTMLRewriter calls, so a script full of "<" stays cheap.
 */
function inlineScripts(html: string): string[] {
  const out: string[] = [];
  const open = new RegExp(OPEN_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = open.exec(html)) !== null) {
    if (m[1] === undefined) {
      const end = html.indexOf("-->", m.index + 4);
      if (end < 0) break;
      open.lastIndex = end + 3;
      continue;
    }
    const name = m[1].toLowerCase();
    const tagEnd = startTagEnd(html, open.lastIndex);
    if (tagEnd < 0) break;
    const close = closeRe(name);
    close.lastIndex = tagEnd + 1;
    const c = close.exec(html);
    const bodyEnd = c ? c.index : html.length;
    if (name === "script") {
      const attrs = html.slice(m.index + m[0].length, tagEnd);
      const t = TYPE_ATTR_RE.exec(attrs);
      const type = (t ? (t[1] ?? t[2] ?? t[3] ?? "") : "").trim().toLowerCase();
      if (!SRC_ATTR_RE.test(attrs) && JS_TYPES.has(type)) out.push(html.slice(tagEnd + 1, bodyEnd));
    }
    if (!c) break;
    open.lastIndex = c.index + c[0].length;
  }
  return out;
}

const JS_ESCAPE_RE = /\\(?:u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|([\s\S]))/g;

/** Decodes the escapes of a JS string or template piece. */
function decodeJs(s: string): string {
  return s.replace(JS_ESCAPE_RE, (_, cp: string | undefined, u: string | undefined, x: string | undefined, c) => {
    if (c === undefined) {
      const code = parseInt((cp ?? u ?? x) as string, 16);
      return code > 0x10ffff ? "\uFFFD" : String.fromCodePoint(code);
    }
    switch (c as string) {
      case "n":
      case "r":
      case "t":
      case "f":
      case "v":
      case "b":
        return " ";
      case "0":
      case "\n":
      case "\r":
        return "";
      default:
        return c as string;
    }
  });
}

type Literals = { list: string[]; chars: number; full: boolean };

/** A string or template piece counts when it reads as prose: 20+ characters, 2+ spaces, half letters and spaces. */
function addLiteral(sink: Literals, src: string, start: number, end: number): void {
  if (sink.full || end - start < LITERAL_MIN) return;
  let s = src.slice(start, Math.min(end, start + LITERAL_TEST_MAX));
  const escaped = s.includes("\\");
  if (!escaped && !s.includes(" ")) return;
  if (escaped) s = decodeJs(s);
  s = collapse(s).trim();
  if (s.length < LITERAL_MIN) return;
  let spaces = 0;
  for (let i = s.indexOf(" "); i >= 0 && spaces < 2; i = s.indexOf(" ", i + 1)) spaces++;
  if (spaces < 2) return;
  if (s.replace(/[^\p{L} ]/gu, "").length * 2 < s.length) return;
  sink.list.push(s);
  sink.chars += s.length;
  if (sink.list.length >= LITERALS_MAX || sink.chars >= LITERAL_CHARS_MAX) sink.full = true;
}

/** Index of the closing quote of a string that starts at `j`, or of the line end for a broken one. */
function stringEnd(src: string, j: number, quote: number): number {
  for (; j < src.length; j++) {
    const c = src.charCodeAt(j);
    if (c === 0x5c) j++;
    else if (c === quote || c === 0x0a) return j;
  }
  return src.length;
}

/** Scans a template piece from `j`. Returns the index after it, and true when a `${` opened. */
function templatePiece(src: string, j: number, sink: Literals): [number, boolean] {
  const start = j;
  for (; j < src.length; j++) {
    const c = src.charCodeAt(j);
    if (c === 0x5c) j++;
    else if (c === 0x60) {
      addLiteral(sink, src, start, j);
      return [j + 1, false];
    } else if (c === 0x24 && src.charCodeAt(j + 1) === 0x7b) {
      addLiteral(sink, src, start, j);
      return [j + 2, true];
    }
  }
  addLiteral(sink, src, start, src.length);
  return [src.length, false];
}

/** Index after a regular expression literal whose body starts at `j`. */
function regexEnd(src: string, j: number): number {
  let inClass = false;
  for (; j < src.length; j++) {
    const c = src.charCodeAt(j);
    if (c === 0x5c) j++;
    else if (c === 0x0a || c === 0x0d) return j;
    else if (inClass) {
      if (c === 0x5d) inClass = false;
    } else if (c === 0x5b) inClass = true;
    else if (c === 0x2f) return j + 1;
  }
  return src.length;
}

/** After these characters a "/" starts a regular expression, not a division. */
const BEFORE_REGEX = new Set([..."(,=:[!&|?{};+-*%<>~^"].map((c) => c.charCodeAt(0)));
const REGEX_KEYWORDS = new Set([
  "return",
  "typeof",
  "instanceof",
  "case",
  "do",
  "else",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "yield",
  "await",
]);

function isWordChar(c: number): boolean {
  return (
    (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x24
  );
}

/**
 * The string and template literals of one script, outside comments and regular expressions. One pass; a
 * template's `${…}` is code, with its own brace depth.
 */
function scanLiterals(src: string, sink: Literals): void {
  const n = src.length;
  const outer: number[] = [];
  let depth = 0;
  let prev = 0;
  let prevAt = -1;
  let i = 0;
  const afterTemplate = (r: [number, boolean]): void => {
    i = r[0];
    if (r[1]) {
      outer.push(depth);
      depth = 0;
      prev = 0x7b;
    } else prev = 0x60;
  };
  while (i < n && !sink.full) {
    const c = src.charCodeAt(i);
    if (c === 0x22 || c === 0x27) {
      const end = stringEnd(src, i + 1, c);
      addLiteral(sink, src, i + 1, end);
      i = end + 1;
      prev = c;
    } else if (c === 0x60) {
      afterTemplate(templatePiece(src, i + 1, sink));
    } else if (c === 0x7d && depth === 0 && outer.length > 0) {
      depth = outer.pop() as number;
      afterTemplate(templatePiece(src, i + 1, sink));
    } else if (c === 0x2f) {
      const d = src.charCodeAt(i + 1);
      if (d === 0x2f) {
        const e = src.indexOf("\n", i + 2);
        i = e < 0 ? n : e;
      } else if (d === 0x2a) {
        const e = src.indexOf("*/", i + 2);
        i = e < 0 ? n : e + 2;
      } else {
        let regex = prev === 0 || prev === 0x7d || BEFORE_REGEX.has(prev);
        if (!regex && isWordChar(prev)) {
          let s = prevAt;
          while (s > 0 && prevAt - s < 10 && isWordChar(src.charCodeAt(s - 1))) s--;
          regex = REGEX_KEYWORDS.has(src.slice(s, prevAt + 1));
        }
        if (regex) {
          i = regexEnd(src, i + 1);
          prev = 0x29;
        } else {
          prev = c;
          i++;
        }
      }
    } else {
      if (c === 0x7b) depth++;
      else if (c === 0x7d && depth > 0) depth--;
      if (c > 0x20) {
        prev = c;
        prevAt = i;
      }
      i++;
    }
  }
}

/** A run of base64 characters of at least `min`. */
function hasBase64Run(s: string, min: number): boolean {
  if (s.length < min) return false;
  let run = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const b64 =
      (c >= 0x41 && c <= 0x5a) ||
      (c >= 0x61 && c <= 0x7a) ||
      (c >= 0x30 && c <= 0x39) ||
      c === 0x2b ||
      c === 0x2f ||
      c === 0x2d ||
      c === 0x5f ||
      c === 0x3d;
    if (!b64) run = 0;
    else if (++run >= min) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------------------------------------
// The two passes

/** The text of these elements is not page text. Pass 1 empties them. */
const SKIP_SELECTOR = "style, template, svg, math, noscript, iframe, object, canvas, select, textarea, output";
const LINE_SELECTOR =
  "h1, h2, h3, h4, h5, h6, li, tr, th, td, button, label, p, dt, dd, caption, figcaption, blockquote, pre, summary, legend";
const MARKER_SELECTOR = "ul, ol, menu, dl, table";
/**
 * Line elements that a sibling start or the end of their container closes. Inside an open container they get no
 * end-tag handler, which saves one JS call for each item and cell.
 */
const CONTAINER: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["li", new Set(["ul", "ol", "menu"])],
  ["dt", new Set(["dl"])],
  ["dd", new Set(["dl"])],
  ["tr", new Set(["table"])],
  ["td", new Set(["table"])],
  ["th", new Set(["table"])],
]);

/** Text that follows a tag without a space: closing punctuation. */
const NO_SPACE_BEFORE_RE = /^[.,;:!?%)\]}»”’…]/;
/** Text that the next node joins without a space: a space, or an opening bracket or quote. */
const NO_SPACE_AFTER_RE = /[\s([{«“‘„/]$/;

const PREFIX: ReadonlyMap<string, string> = new Map([
  ["h1", "### "],
  ["h2", "#### "],
  ["h3", "##### "],
  ["h4", "###### "],
  ["h5", "###### "],
  ["h6", "###### "],
  ["li", "- "],
  ["button", "Button: "],
  ["label", "Field: "],
]);
const HEADINGS = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const MARKERS = new Set(["ul", "ol", "menu", "dl", "table"]);
/** Start tags that end an open `p` (the HTML parser closes it; lol-html does not). */
const CLOSES_P = new Set([
  ...HEADINGS,
  ...MARKERS,
  "p",
  "pre",
  "blockquote",
  "li",
  "dt",
  "dd",
  "figcaption",
  "summary",
  "caption",
  "legend",
  "tr",
  "td",
  "th",
]);
const ONLY = (...tags: string[]): ReadonlySet<string> => new Set(tags);
const LI = ONLY("li");
const LIST_SCOPE = ONLY("ul", "ol", "menu");
const DT_DD = ONLY("dt", "dd");
const DL_SCOPE = ONLY("dl");
const TR = ONLY("tr");
const TABLE_SCOPE = ONLY("table");
const CELLS = ONLY("td", "th");
const ROW_SCOPE = ONLY("tr", "table");
const P = ONLY("p");

type ScriptKind = "island" | "hidden" | "notes" | "other";

function scriptKind(e: Element): ScriptKind {
  const type = (e.getAttribute("type") ?? "").trim().toLowerCase();
  if (type === "application/json" && e.hasAttribute("id")) {
    return (e.getAttribute("data-agent") ?? "").trim().toLowerCase() === "hide" ? "hidden" : "island";
  }
  if (type === "text/markdown" && e.hasAttribute("data-k-notes")) return "notes";
  return "other";
}

function empty(e: Element): void {
  try {
    e.setInnerContent("");
  } catch {
    // A self-closing <svg/> has no content to empty.
  }
}

/** An open element on the line stack. Markers (lists, tables) only bound the implied closes. */
type Entry = { tag: string; line: boolean; owner: boolean; open: boolean };
/** The line being built: text, or the cells of a table row. */
type Cur = { prefix: string; text: string; cells: string[] | null };

const MODE_TEXT = 0;
const MODE_TITLE = 1;
const MODE_ISLAND = 2;
const MODE_NOTES = 3;
const MODE_SKIP = 4;

class Collector {
  // Page text
  readonly lines: string[] = [];
  readonly rawLines: string[] = [];
  private textUsed = 0;
  private textFull = false;
  lineTotal = 0;
  private lastLine = "";
  private readonly stack: Entry[] = [];
  private lineDepth = 0;
  private cur: Cur | null = null;
  private loose = "";
  private breakPending = false;
  private node = "";
  private mode = MODE_TEXT;
  // Head
  private titleRaw = "";
  private titleSeen = false;
  private descriptionRaw: string | null = null;
  private reachRaw: string | null = null;
  // Islands
  readonly islands: ExtractIsland[] = [];
  readonly skipped: { id: string; reason: IslandSkipReason }[] = [];
  readonly invalid: string[] = [];
  readonly badShape: string[] = [];
  readonly islandStrings = new Set<string>();
  private tableUsed = 0;
  private idsLeft = L.islandIds;
  private islandId = "";
  private islandBuf = "";
  private islandOver = false;
  // Notes
  private readonly notesParts: string[] = [];
  private notesBuf = "";
  private notesRawSize = 0;

  private readonly publish: boolean;

  constructor(publish: boolean) {
    this.publish = publish;
  }

  rewriter(): HTMLRewriter {
    return new HTMLRewriter()
      .onDocument({ text: (t) => this.text(t), end: () => this.end() })
      .on("title", { element: (e) => this.title(e) })
      .on("meta[name]", { element: (e) => this.meta(e) })
      .on("script", { element: (e) => this.script(e) })
      .on(LINE_SELECTOR, { element: (e) => this.lineStart(e, e.tagName.toLowerCase()) })
      .on(MARKER_SELECTOR, { element: (e) => this.marker(e, e.tagName.toLowerCase()) })
      .on("br, hr", { element: () => this.lineBreak() })
      .on("input", { element: (e) => this.input(e) })
      .on("textarea[placeholder]", { element: (e) => this.voidLine("Field: ", e.getAttribute("placeholder") ?? "") })
      // Only absolute http(s) links get their address: one JS call less for each other link.
      .on('a[href^="http" i]', { element: (e) => this.link(e) })
      .on('a[href*="kartka:" i]', { element: (e) => this.kartkaLink(e) })
      .on("img[alt]", { element: (e) => this.image(e) });
  }

  // --- text -------------------------------------------------------------------------------------------

  private text(t: Text): void {
    const chunk = t.text;
    switch (this.mode) {
      case MODE_TEXT:
        // A whole text node is decoded at once, so that a reference split across chunks still decodes.
        if (this.node.length < NODE_RAW_MAX) {
          this.node += chunk;
          if (this.node.length > NODE_RAW_MAX) this.node = this.node.slice(0, NODE_RAW_MAX);
        }
        if (t.lastInTextNode) {
          const raw = this.node;
          this.node = "";
          if (raw !== "") this.addNode(collapse(decodeRefs(raw)));
        }
        return;
      case MODE_TITLE:
        if (this.titleRaw.length <= TITLE_RAW_MAX) this.titleRaw += chunk.slice(0, TITLE_RAW_MAX + 1 - this.titleRaw.length);
        return;
      case MODE_ISLAND:
        if (this.islandOver) return;
        this.islandBuf += chunk;
        // Characters are a lower bound of bytes; the exact byte count comes at the end.
        if (this.islandBuf.length > L.islandBytes) {
          this.islandOver = true;
          this.islandBuf = "";
        }
        return;
      case MODE_NOTES:
        if (this.publish) this.notesBuf += chunk;
        else if (this.notesRawSize <= NOTES_RAW_VIEW_MAX) {
          const part = chunk.slice(0, NOTES_RAW_VIEW_MAX + 1 - this.notesRawSize);
          this.notesBuf += part;
          this.notesRawSize += part.length;
        }
        return;
      default:
        return;
    }
  }

  /**
   * Adds the text of one text node. A tag always stands between two text nodes, and the extractor does not
   * know whether it is a block (`</div><div>`) or inline (`<b>`). So a space separates the two, except before
   * closing punctuation and after an opening bracket: "Total 12 €", "docs.", "(see)".
   */
  private addNode(s: string): void {
    if (s !== "" && s !== " " && !s.startsWith(" ") && !NO_SPACE_BEFORE_RE.test(s) && this.wantsSpace()) {
      this.addText(` ${s}`);
    } else this.addText(s);
  }

  /** The text that a new node would follow ends with a word character, not a space or an opening bracket. */
  private wantsSpace(): boolean {
    let prev: string;
    if (this.lineDepth === 0) prev = this.loose;
    else if (this.breakPending || this.cur === null) return false;
    else prev = this.cur.cells === null ? this.cur.text : (this.cur.cells.at(-1) ?? "");
    return prev !== "" && !NO_SPACE_AFTER_RE.test(prev);
  }

  /** Adds decoded, collapsed text where it belongs: the open line, or the loose line. */
  private addText(s: string): void {
    if (s === "") return;
    if (this.lineDepth === 0) {
      this.loose = join(this.loose, s);
      return;
    }
    if (this.breakPending && s !== " ") {
      this.flushCur();
      this.breakPending = false;
    }
    if (this.cur === null) {
      if (s === " ") return;
      const owner = this.owner();
      this.cur = { prefix: owner ? (PREFIX.get(owner.tag) ?? "") : "", text: "", cells: owner?.tag === "tr" ? [] : null };
    }
    const cells = this.cur.cells;
    if (cells === null) this.cur.text = join(this.cur.text, s);
    else if (cells.length === 0) cells.push(join("", s));
    else cells[cells.length - 1] = join(cells[cells.length - 1] as string, s);
  }

  /** The nearest open line element that owns a line. */
  private owner(): Entry | null {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const e = this.stack[i] as Entry;
      if (e.line && e.owner) return e;
    }
    return null;
  }

  // --- lines ------------------------------------------------------------------------------------------

  private keep(line: string, raw: string): void {
    if (line === this.lastLine) return;
    this.lastLine = line;
    this.lineTotal++;
    if (this.textFull) return;
    if (this.textUsed + line.length + 1 > L.textChars) {
      this.textFull = true;
      return;
    }
    this.textUsed += line.length + 1;
    this.lines.push(line);
    if (this.publish) this.rawLines.push(raw);
  }

  private emit(prefix: string, text: string): void {
    let t = text.trim();
    if (t === "") return;
    if (t.length > L.lineChars) t = `${cutText(t, L.lineChars)}…`;
    this.keep(prefix + mdValue(t, Number.POSITIVE_INFINITY), t);
  }

  private emitRow(cells: string[]): void {
    const kept: string[] = [];
    let size = 0;
    for (const c of cells) {
      let t = c.trim();
      if (size + t.length > L.lineChars) {
        kept.push(`${cutText(t, Math.max(0, L.lineChars - size))}…`);
        break;
      }
      size += t.length;
      kept.push(t);
    }
    if (kept.every((c) => c === "")) return;
    this.keep(tableRow(kept.map((c) => mdValue(c, Number.POSITIVE_INFINITY))), kept.join(" | "));
  }

  private flushCur(): void {
    const cur = this.cur;
    if (cur === null) return;
    this.cur = null;
    if (cur.cells !== null) this.emitRow(cur.cells);
    else this.emit(cur.prefix, cur.text);
  }

  private flushLoose(): void {
    const s = this.loose;
    this.loose = "";
    this.emit("", s);
  }

  // --- structure --------------------------------------------------------------------------------------

  private push(entry: Entry, e: Element): void {
    this.stack.push(entry);
    if (entry.line) this.lineDepth++;
    const container = CONTAINER.get(entry.tag);
    if (container && this.stack.some((x) => container.has(x.tag))) return;
    try {
      e.onEndTag(() => this.close(entry));
    } catch {
      // No end tag will come (a self-closing tag): the element holds nothing.
      this.close(entry);
    }
  }

  /** Pops `entry` and every entry above it. End tags come late or never, so each start applies the implied closes. */
  private close(entry: Entry): void {
    if (!entry.open) return;
    for (;;) {
      const top = this.stack.pop();
      if (top === undefined) return;
      top.open = false;
      if (top.line) {
        this.lineDepth--;
        if (top.owner) {
          this.flushCur();
          this.breakPending = false;
        } else if (this.cur !== null && this.cur.cells === null) {
          // Text after a nested element ends goes to a new line with the parent's prefix.
          this.breakPending = true;
        }
      }
      if (top === entry) return;
    }
  }

  /** Closes the nearest open element with a tag in `targets`, unless an element in `stops` comes first. */
  private closeNearest(targets: ReadonlySet<string>, stops: ReadonlySet<string>): void {
    for (let i = this.stack.length - 1; i >= 0; i--) {
      const e = this.stack[i] as Entry;
      if (targets.has(e.tag)) return this.close(e);
      if (stops.has(e.tag)) return;
    }
  }

  private impliedCloses(tag: string): void {
    if (tag === "li") this.closeNearest(LI, LIST_SCOPE);
    else if (tag === "dt" || tag === "dd") this.closeNearest(DT_DD, DL_SCOPE);
    else if (tag === "tr") this.closeNearest(TR, TABLE_SCOPE);
    else if (tag === "td" || tag === "th") this.closeNearest(CELLS, ROW_SCOPE);
    if (CLOSES_P.has(tag)) this.closeNearest(P, MARKERS);
    if (HEADINGS.has(tag)) {
      const top = this.stack.at(-1);
      if (top && HEADINGS.has(top.tag)) this.close(top);
    }
  }

  private lineStart(e: Element, tag: string): void {
    if (this.mode !== MODE_TEXT) return;
    this.impliedCloses(tag);
    const entry: Entry = { tag, line: true, owner: false, open: true };
    if (tag === "li" || tag === "tr") {
      // A nested li or tr ends the open line and starts its own.
      this.flushCur();
      this.flushLoose();
      entry.owner = true;
      this.cur = { prefix: PREFIX.get(tag) ?? "", text: "", cells: tag === "tr" ? [] : null };
      this.breakPending = false;
    } else if ((tag === "td" || tag === "th") && this.owner()?.tag === "tr") {
      this.cur ??= { prefix: "", text: "", cells: [] };
      this.cur.cells?.push("");
    } else if (this.lineDepth > 0) {
      // Any other nested line element joins the open line.
      if (this.cur !== null) this.addText(" ");
      this.breakPending = false;
    } else {
      this.flushLoose();
      entry.owner = true;
      this.cur = { prefix: PREFIX.get(tag) ?? "", text: "", cells: null };
      this.breakPending = false;
    }
    this.push(entry, e);
  }

  private marker(e: Element, tag: string): void {
    if (this.mode !== MODE_TEXT) return;
    this.closeNearest(P, MARKERS);
    this.push({ tag, line: false, owner: false, open: true }, e);
  }

  private lineBreak(): void {
    if (this.mode !== MODE_TEXT) return;
    if (this.lineDepth === 0) this.flushLoose();
    else this.addText(" ");
  }

  /** A line element without content (a button or a field): its own line, or a part of the open line. */
  private voidLine(prefix: string, raw: string): void {
    if (this.mode !== MODE_TEXT) return;
    const s = collapse(decodeRefs(raw)).trim();
    if (s === "") return;
    if (this.lineDepth > 0) {
      this.addText(` ${s} `);
      if (this.cur !== null && this.cur.cells === null) this.breakPending = true;
      return;
    }
    this.flushLoose();
    this.emit(prefix, s);
  }

  private input(e: Element): void {
    const type = (e.getAttribute("type") ?? "text").trim().toLowerCase();
    if (type === "hidden") return;
    if (type === "submit" || type === "button") {
      const value = e.getAttribute("value");
      if (value !== null) this.voidLine("Button: ", value);
      return;
    }
    const placeholder = e.getAttribute("placeholder");
    if (placeholder !== null) this.voidLine("Field: ", placeholder);
  }

  private link(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const href = linkUrl(decodeRefs(e.getAttribute("href") ?? ""));
    if (href === null) return;
    try {
      e.onEndTag(() => {
        const target = this.lineDepth === 0 ? this.loose : (this.cur?.cells?.at(-1) ?? this.cur?.text ?? "");
        if (!target.trimEnd().endsWith(href)) this.addText(` (${href})`);
      });
    } catch {
      // A self-closing <a/> has no text to follow.
    }
  }

  /**
   * A link to another card (4.11): ` (kartka:<id>)` or ` (kartka:<id>#<row>)` after its text, when the href as
   * written, trimmed, is a whole `kartka:` link. Like the edge scan, it decodes no character references.
   */
  private kartkaLink(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const link = parseKartkaLink(e.getAttribute("href") ?? "");
    if (link === null) return;
    const ref = `kartka:${link.id}${link.row === null ? "" : `#${link.row}`}`;
    try {
      e.onEndTag(() => {
        const target = this.lineDepth === 0 ? this.loose : (this.cur?.cells?.at(-1) ?? this.cur?.text ?? "");
        if (!target.trimEnd().endsWith(ref)) this.addText(` (${ref})`);
      });
    } catch {
      // A self-closing <a/> has no text to follow.
    }
  }

  private image(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const alt = collapse(decodeRefs(e.getAttribute("alt") ?? "")).trim();
    if (alt === "") return;
    const src = imageSrc(decodeRefs(e.getAttribute("src") ?? ""));
    this.addText(` Image: ${cutText(alt, 300)}${src !== null ? ` (${src})` : ""} `);
  }

  // --- head ---------------------------------------------------------------------------------------------

  private title(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const first = !this.titleSeen;
    this.titleSeen = true;
    this.mode = first ? MODE_TITLE : MODE_SKIP;
    try {
      e.onEndTag(() => {
        this.mode = MODE_TEXT;
      });
    } catch {
      this.mode = MODE_TEXT;
    }
  }

  private meta(e: Element): void {
    const name = (e.getAttribute("name") ?? "").trim().toLowerCase();
    if (name === "description" && this.descriptionRaw === null) this.descriptionRaw = e.getAttribute("content") ?? "";
    // The first kartka-reach meta counts, as written (4.11 item 2). Only the publish extract gives it.
    else if (name === "kartka-reach" && this.reachRaw === null) this.reachRaw = e.getAttribute("content") ?? "";
  }

  /** The card's reach meta (4.11 item 2): "view", "data", or null. */
  reach(): Reach | null {
    return reachOf(this.reachRaw);
  }

  // --- scripts: islands and notes -------------------------------------------------------------------

  private script(e: Element): void {
    if (this.mode !== MODE_TEXT) return;
    const kind = scriptKind(e);
    if (kind === "island") {
      this.mode = MODE_ISLAND;
      this.islandId = e.getAttribute("id") ?? "";
      this.islandBuf = "";
      this.islandOver = false;
    } else if (kind === "notes") {
      this.mode = MODE_NOTES;
      this.notesBuf = "";
    } else this.mode = MODE_SKIP;
    try {
      e.onEndTag(() => this.endScript());
    } catch {
      this.endScript();
    }
  }

  private endScript(): void {
    if (this.mode === MODE_ISLAND) this.island(this.islandId, this.islandOver ? null : this.islandBuf);
    else if (this.mode === MODE_NOTES) this.notesParts.push(this.notesBuf);
    this.islandBuf = "";
    this.notesBuf = "";
    this.mode = MODE_TEXT;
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

  private island(rawId: string, text: string | null): void {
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
    if (this.islands.length >= L.islands) return this.skip(rawId, "too_many");
    this.islands.push(this.buildIsland(rawId, value as Record<string, unknown>[]));
  }

  private buildIsland(id: string, rows: Record<string, unknown>[]): ExtractIsland {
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
      if (this.publish) this.addIslandStrings(row);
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

  private addIslandStrings(row: Record<string, unknown>): void {
    if (this.islandStrings.size >= ISLAND_STRINGS_MAX) return;
    for (const v of Object.values(row)) {
      if (typeof v !== "string" || v.length < ISLAND_STRING_MIN) continue;
      const s = collapse(v).trim();
      if (s.length < ISLAND_STRING_MIN) continue;
      this.islandStrings.add(s);
      if (this.islandStrings.size >= ISLAND_STRINGS_MAX) return;
    }
  }

  // --- the end ------------------------------------------------------------------------------------------

  private end(): void {
    if (this.node !== "") {
      const raw = this.node;
      this.node = "";
      if (this.mode === MODE_TEXT) this.addNode(collapse(decodeRefs(raw)));
    }
    // A script without its end tag runs to the end of the document.
    if (this.mode === MODE_ISLAND || this.mode === MODE_NOTES) this.endScript();
    this.flushCur();
    this.flushLoose();
  }

  rawNotes(): string {
    return this.notesParts.join("\n\n");
  }

  result(): Extract {
    return {
      v: EXTRACT_VERSION,
      title: oneLine(decodeRefs(cutText(this.titleRaw, TITLE_RAW_MAX)), L.titleChars),
      description: oneLine(decodeRefs(this.descriptionRaw ?? ""), L.descriptionChars),
      lines: this.lines,
      lineTotal: this.lineTotal,
      // The first NOTES_RAW_VIEW_MAX units of the joined notes: the same in both modes (see NOTES_RAW_VIEW_MAX).
      notes: processNotes(cutText(this.rawNotes(), NOTES_RAW_VIEW_MAX)),
      islands: this.islands,
      skipped: this.skipped,
    };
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

/** The input as a body of at most inputBytes. A stream is cut there, and its source is cancelled. */
function limited(html: string | ReadableStream<Uint8Array>): string | Uint8Array | ReadableStream<Uint8Array> {
  const cap = L.inputBytes;
  if (typeof html === "string") {
    if (html.length * 3 <= cap) return html;
    const bytes = new TextEncoder().encode(html);
    return bytes.length <= cap ? bytes : bytes.subarray(0, cap);
  }
  let left = cap;
  return html.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        if (chunk.length >= left) {
          if (left > 0) ctl.enqueue(chunk.subarray(0, left));
          left = 0;
          ctl.terminate();
          return;
        }
        left -= chunk.length;
        ctl.enqueue(chunk);
      },
    }),
  );
}

async function run(html: string | ReadableStream<Uint8Array>, publish: boolean): Promise<Collector> {
  const c = new Collector(publish);
  const res = new Response(limited(html), { headers: { "Content-Type": "text/html; charset=utf-8" } });
  const first = new HTMLRewriter()
    .on("script", {
      element: (e) => {
        const kind = scriptKind(e);
        if (kind !== "island" && kind !== "notes") empty(e);
      },
    })
    .on(SKIP_SELECTOR, { element: empty })
    .transform(res);
  const out = c.rewriter().transform(first);
  // Only the handlers matter: read the output to its end and drop it.
  const reader = (out.body as ReadableStream<Uint8Array>).getReader();
  for (;;) {
    const { done } = await reader.read();
    if (done) break;
  }
  return c;
}

export async function extractView(html: string | ReadableStream<Uint8Array>): Promise<Extract> {
  return (await run(html, false)).result();
}

export async function extractForPublish(html: string): Promise<PublishExtract> {
  const c = await run(html, true);
  const sink: Literals = { list: [], chars: 0, full: false };
  let inlineMedia = false;
  for (const js of inlineScripts(cutText(html, L.inputBytes))) {
    if (!inlineMedia && (DATA_URL_RE.test(js) || hasBase64Run(js, BASE64_RUN_MIN))) inlineMedia = true;
    if (!sink.full) scanLiterals(js, sink);
  }
  return {
    view: c.result(),
    rawLines: c.rawLines,
    rawNotes: c.rawNotes(),
    islandStrings: [...c.islandStrings],
    scriptLiterals: sink.list,
    invalid: c.invalid,
    badShape: c.badShape,
    inlineMedia,
    reach: c.reach(),
  };
}

/** Page lines plus island rows: the input of `content_dropped`. */
export function extractUnits(x: Extract): number {
  let n = x.lineTotal;
  for (const i of x.islands) n += i.total;
  return n;
}

// ---------------------------------------------------------------------------------------------------------
// The cache

/** `https://<shell host>/__extract/<id>/<rev>/<EXTRACT_VERSION>`; never a served path. */
export function extractCacheKey(id: ArtifactId, rev: Revision): string {
  return `${ORIGIN.shell}/__extract/${id}/${rev}/${EXTRACT_VERSION}`;
}

function isExtract(x: unknown): x is Extract {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Partial<Extract>;
  return (
    e.v === EXTRACT_VERSION &&
    typeof e.title === "string" &&
    typeof e.description === "string" &&
    Array.isArray(e.lines) &&
    typeof e.lineTotal === "number" &&
    typeof e.notes === "string" &&
    Array.isArray(e.islands) &&
    Array.isArray(e.skipped)
  );
}

/** The cache entry; null on a miss or when its JSON is not an Extract of this version. */
export async function readExtract(store: ExtractStore, id: ArtifactId, rev: Revision): Promise<Extract | null> {
  try {
    const res = await store.cache.match(extractCacheKey(id, rev));
    if (!res) return null;
    const x: unknown = await res.json();
    return isExtract(x) ? x : null;
  } catch {
    return null;
  }
}

/**
 * Seconds an entry may live: 30 days, as the image proxy. The key never goes stale (rev is immutable), so only
 * eviction or a new rev or EXTRACT_VERSION ends an entry. An entry of a replaced version is never read again.
 */
export const EXTRACT_TTL_S = 30 * 24 * 60 * 60;

/** Puts the entry with max-age=EXTRACT_TTL_S, through waitUntil. Never throws. */
export function writeExtract(store: ExtractStore, id: ArtifactId, rev: Revision, x: Extract): void {
  try {
    const res = new Response(JSON.stringify(x), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${EXTRACT_TTL_S}` },
    });
    store.waitUntil(store.cache.put(extractCacheKey(id, rev), res).catch(() => undefined));
  } catch {
    // The cache is an optimisation: a failed put only costs a later R2 read.
  }
}

/**
 * Cache, else one R2 read of a/<id>/<rev>/index.html, extract and write. Null when R2 has no such object. A
 * cache error counts as a miss; an R2 or extract error throws.
 */
export async function loadExtract(store: ExtractStore, id: ArtifactId, rev: Revision): Promise<Extract | null> {
  const hit = await readExtract(store, id, rev);
  if (hit) return hit;
  const obj = await store.bucket.get(assetKey(id, rev, ASSET_ENTRY));
  if (!obj) return null;
  const x = await extractView(obj.body);
  writeExtract(store, id, rev, x);
  return x;
}
