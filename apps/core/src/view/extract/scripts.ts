// The inline scripts of a page, for the publish checks only (ARCHITECTURE 7): their prose literals (content_in_script,
// content_duplicated) and inline media (inline_media), from one scan of the raw HTML without HTMLRewriter calls.

import { cutText } from "../markdown.ts";
import { EXTRACT_LIMITS as L } from "./model.ts";
import { collapse } from "./text.ts";

// Internal caps. They bound memory and CPU; they do not change what a normal page shows.
/** Prose literals: the content checks need a total over 1,000 and equal strings, never more than this. */
const LITERALS_MAX = 2_000;
const LITERAL_CHARS_MAX = 64 * 1024;
/** A longer literal is cut before the prose test. */
const LITERAL_TEST_MAX = 4_000;
const LITERAL_MIN = 20;
const BASE64_RUN_MIN = 32 * 1024;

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
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x24;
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

/** What the publish checks read in the inline scripts: their prose literals, and whether one holds inline media. */
export function scriptFacts(html: string): { literals: string[]; inlineMedia: boolean } {
  const sink: Literals = { list: [], chars: 0, full: false };
  let inlineMedia = false;
  for (const js of inlineScripts(cutText(html, L.inputBytes))) {
    if (!inlineMedia && (DATA_URL_RE.test(js) || hasBase64Run(js, BASE64_RUN_MIN))) inlineMedia = true;
    if (!sink.full) scanLiterals(js, sink);
  }
  return { literals: sink.list, inlineMedia };
}
