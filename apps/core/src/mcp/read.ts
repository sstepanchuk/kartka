// kartka_read text (ARCHITECTURE 7.1): the outline, inline base64 elided, a literal search with snippets, and the
// Cache API copy of the text per (id, rev, path). publish.ts imports the marker from here, so this module imports
// neither publish.ts nor page.ts (page.ts imports publish.ts).

import type { ArtifactId, Revision } from "@kartka/proto/ids";
import type { Extract } from "../agent/extract.ts";
import { cutText, mdValue, skipLine } from "../agent/render.ts";
import { ORIGIN } from "../hosts.ts";
import { utf8Bytes } from "./result.ts";

// ---------------------------------------------------------------------------------------------------------
// The outline: kartka_read with only ref (7.1). It is the agent view's extract of index.html in a short form.

/** The first line of every outline: what it is, and how to get the file's own text. */
export const OUTLINE_HINT =
  'Outline of index.html as AI chats read it (escaped text, not the HTML). The HTML: path: "index.html"; find: "<text>" gives snippets.';
/** The line when the extract is missing (a commit between the two reads) or failed. */
export const OUTLINE_MISSING = 'No outline now. Read the text with path: "index.html".';
/** Characters of the description and the page lines, in page order. */
export const OUTLINE_TEXT_CHARS = 1_500;
/** The fewest characters left for a cut line: a shorter stub ("It…") says nothing, so the text part stops. */
const OUTLINE_CUT_MIN = 40;
/** Characters of the headings that follow the cut. */
const OUTLINE_HEADINGS_CHARS = 500;
/** Characters of the notes. */
const OUTLINE_NOTES_CHARS = 1_000;
/** Characters of an island's field list, and of each row id shown. */
const OUTLINE_FIELDS_CHARS = 200;
const OUTLINE_ID_CHARS = 32;
/** Row ids shown per island. */
const OUTLINE_IDS = 3;
/** Characters of the whole body after the hint: the answer stays far under the cap with an 8 KiB file list. */
export const OUTLINE_MAX_CHARS = 4_000;

/** `s` cut at `n` characters with "…", never inside a surrogate pair. */
function upTo(s: string, n: number): string {
  return s.length <= n ? s : `${cutText(s, n - 1)}…`;
}

/**
 * The outline body: the hint line, then the description and the page lines up to OUTLINE_TEXT_CHARS, the headings
 * after that cut, a count of the lines left out, the notes, one line per island (rows, fields, first ids) and the
 * skip lines. Every string of the extract is escaped for markdown already; row ids are raw, so mdValue escapes them.
 */
export function outlineText(x: Extract | null): string {
  if (x === null) return `${OUTLINE_HINT}\n${OUTLINE_MISSING}`;
  const out: string[] = [];
  const page = x.description === "" ? x.lines : [`Description: ${x.description}`, ...x.lines];
  let left = OUTLINE_TEXT_CHARS;
  let shown = 0;
  let headings = OUTLINE_HEADINGS_CHARS;
  for (const line of page) {
    if (line.length > left && left < OUTLINE_CUT_MIN) left = 0;
    if (left > 0) {
      out.push(upTo(line, left));
      left -= line.length + 1;
      shown++;
    } else if (line.startsWith("#") && line.length < headings) {
      out.push(line);
      headings -= line.length + 1;
      shown++;
    }
  }
  if (page.length === 0) out.push("(no static text)");
  const hidden = x.lineTotal + page.length - x.lines.length - shown;
  if (hidden > 0) out.push(`(${hidden} more page ${hidden === 1 ? "line" : "lines"})`);
  if (x.notes !== "") out.push(`Notes: ${upTo(x.notes, OUTLINE_NOTES_CHARS)}`);
  for (const i of x.islands) {
    const fields = upTo([...i.fields, ...i.moreFields].join(", "), OUTLINE_FIELDS_CHARS);
    const ids = i.ids.filter((id) => id !== "").slice(0, OUTLINE_IDS).map((id) => mdValue(id, OUTLINE_ID_CHARS));
    out.push(`Island ${i.id}: ${i.total} ${i.total === 1 ? "row" : "rows"}; fields ${fields}${ids.length > 0 ? `; ids ${ids.join(", ")}` : ""}`);
  }
  for (const sk of x.skipped) out.push(skipLine(sk));
  return `${OUTLINE_HINT}\n${upTo(out.join("\n"), OUTLINE_MAX_CHARS)}`;
}

/**
 * `data:`, at most 100 characters of type and parameters, `;base64,`, then a run of more than 1,024 base64
 * characters (a smaller icon costs little). Only the run is replaced.
 */
const DATA_URI_RE = /data:[^,"'`\s]{0,100};base64,([A-Za-z0-9+/=]{1025,})/g;

/**
 * The bracket part of what kartka_read puts in place of an elided run. Text that holds it is refused by
 * kartka_publish and kartka_edit. The ellipsis is left out on purpose: an agent may retype it as "..." or drop it.
 */
export const ELISION_MARKER_RE = /\[\d+ KB elided\]/;

/** Characters of context on each side of a `find` match, by default and at most. */
export const FIND_AROUND_DEFAULT = 150;
export const FIND_AROUND_MAX = 2000;
/** Longest `find` text (the schema checks it). */
export const FIND_MAX = 1000;
/** Most snippets in one `find` answer. */
export const FIND_SNIPPETS_MAX = 20;
/**
 * The body of a `find` answer with no match. Text copied from the outline often matches nothing: the outline joins
 * and decodes the page text, and the file holds tags and character references.
 */
export const FIND_NONE = "No exact match. find takes the file's own text (tags, entities such as &amp;), not the outline's: search one or two words.";

/** The text with every long inline base64 run replaced by `…[<n> KB elided]` (n: decoded size, at least 1). */
export function elide(text: string): string {
  return text.replace(DATA_URI_RE, (m: string, run: string) => {
    const kb = Math.max(1, Math.round((run.length * 3) / 4096));
    return `${m.slice(0, m.length - run.length)}…[${kb} KB elided]`;
  });
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/**
 * Every start of `find` in `text`, counted as kartka_edit counts `old` (overlaps too), and the snippets: each match
 * with `around` characters on each side, cut at the text's ends and never inside a surrogate pair. Snippets that
 * overlap join. At most FIND_SNIPPETS_MAX snippets, while they fit `maxBytes`; each is `@<offset>\n<text>\n`. A
 * snippet that does not fit whole is cut, and no other follows.
 */
export function findSnippets(text: string, find: string, around: number, maxBytes: number): { matches: number; body: string } {
  const spans: [number, number][] = [];
  let matches = 0;
  let full = false;
  for (let at = text.indexOf(find); at >= 0; at = text.indexOf(find, at + 1)) {
    matches++;
    if (full) continue;
    const start = Math.max(0, at - around);
    const end = Math.min(text.length, at + find.length + around);
    const last = spans.at(-1);
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end);
    else if (spans.length < FIND_SNIPPETS_MAX) spans.push([start, end]);
    else full = true;
  }
  let body = "";
  let used = 0;
  for (const span of spans) {
    let [s, e] = span;
    if (s > 0 && isLow(text.charCodeAt(s)) && isHigh(text.charCodeAt(s - 1))) s--;
    if (e < text.length && isLow(text.charCodeAt(e)) && isHigh(text.charCodeAt(e - 1))) e++;
    const line = `@${s}\n`;
    const room = maxBytes - used - utf8Bytes(line) - 1;
    if (room <= 0) break;
    // A character is 1 to 3 bytes (a pair is 4 for 2 units): shrink until the cut fits.
    let cut = Math.min(e, s + room);
    let bytes = utf8Bytes(text.slice(s, cut));
    while (bytes > room) {
      cut = s + Math.floor(((cut - s) * room) / bytes);
      bytes = utf8Bytes(text.slice(s, cut));
    }
    if (cut > s && cut < e && isHigh(text.charCodeAt(cut - 1)) && isLow(text.charCodeAt(cut))) cut--;
    if (cut <= s) break;
    body += `${line}${text.slice(s, cut)}\n`;
    used += utf8Bytes(line) + bytes + 1;
    if (cut < e) break;
  }
  return { matches, body };
}

/**
 * Cache API key of a file's elided text: an id, rev and path name immutable bytes. The text also depends on elide(),
 * so the key carries its format version: bump READ_CACHE_FORMAT whenever elide() or the marker changes.
 */
const READ_CACHE_FORMAT = "v1";
export function readCacheKey(id: ArtifactId, rev: Revision, path: string): string {
  return `${ORIGIN.shell}/__read/${READ_CACHE_FORMAT}/${id}/${rev}/${encodeURIComponent(path)}`;
}

/** A stored text file as kartka_read shows it: UTF-8, a leading BOM dropped, bad bytes as U+FFFD. */
export function decodeText(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

/**
 * After a publish or edit: the elided text of a text file it wrote, put in the cache in the background, so the
 * agent's next kartka_read or find of the new version is a hit (7.1). Decoded from the stored bytes, as on a miss.
 */
export function primeRead(cache: Cache, defer: (work: Promise<unknown>) => void, id: ArtifactId, rev: Revision, path: string, bytes: Uint8Array): void {
  cacheText(cache, readCacheKey(id, rev, path), elide(decodeText(bytes)), defer);
}

/** Puts a file's text in the cache for one day, in the background; a failing cache is ignored. */
export function cacheText(cache: Cache, key: string, text: string, defer: (work: Promise<unknown>) => void): void {
  const entry = new Response(text, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "max-age=86400" } });
  defer(cache.put(key, entry).catch(() => {}));
}

/**
 * A file's text from the Cache API or from `load` (R2, decode, then elide unless raw); a miss is put back in the
 * background for one day. A failing cache is a miss. Call it only after the access check.
 */
export async function readCached(cache: Cache, key: string, load: () => Promise<string>, defer: (work: Promise<unknown>) => void): Promise<string> {
  const hit = await cache.match(key).catch(() => undefined);
  if (hit !== undefined) return hit.text();
  const text = await load();
  cacheText(cache, key, text, defer);
  return text;
}
