// The image list of a version (ARCHITECTURE 9.9 step 1): at publish, every outside https URL that appears in the
// version's text files and that the proxy would fetch. Stored beside the files as `_img.json`; u.kartka signs only
// these URLs, so page code can never get a new URL signed. Stored files are never changed.

import { IMAGE_URL_MAX } from "@kartka/proto/images";
import type { VersionExtra, VersionExtras, VersionText } from "./types.ts";
import { decodeHtmlEntities, decodeJsEscapes } from "./decode.ts";
import { proxyableUrl } from "./rules.ts";

export const IMAGE_LIST_NAME = "_img.json";
/** Most URLs one version may list; the rest stay blocked by CSP. */
export const IMAGE_LIST_MAX = 500;
/** Most bytes of `_img.json`. */
export const IMAGE_LIST_MAX_BYTES = 256 * 1024;

// A URL's characters as a file may spell them: anything up to a quote, whitespace, bracket or backslash, plus the
// escapes and references that stand for "/" or other characters. A balanced "(...)" belongs to the URL (file names
// such as `Cat_(cropped).jpg`); a lone ")" ends it, as in an unquoted `url(...)`.
const URL_CHAR = String.raw`[^\s"'\x60<>(){}|^\\]`;
const TAIL = String.raw`(?:${URL_CHAR}|\\(?:\/|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2})|\(${URL_CHAR}*\))+`;
const SLASH = String.raw`(?:\/|\\\/|\\u002[fF]|&#0*47;?|&#[xX]0*2[fF];?|&sol;)`;
const ABSOLUTE_RE = new RegExp(String.raw`https:${SLASH}{2}${TAIL}`, "gi");
// `//host/...` is taken only where it can only be a resource URL; elsewhere it is too often a comment.
const RELATIVE_RE = new RegExp(String.raw`(?:url\(\s*["']?|\b(?:src|poster)\s*=\s*["']?)(\/\/${TAIL})`, "gi");
const SRCSET_RE = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
// After decoding, the URL ends at the first character that cannot be part of it (a decoded quote, say).
const PLAIN_RE = /^(?:https:)?\/\/(?:[^\s"'`<>(){}|^\\]|\([^\s"'`<>(){}|^\\]*\))+/i;

const FONT_HOSTS = new Set(["fonts.googleapis.com", "fonts.gstatic.com"]);
// Never a raster image: scripts, styles, documents, fonts, media, archives and SVG.
const NOT_IMAGE_RE =
  /\.(?:js|mjs|css|html?|json|xml|txt|md|svg|pdf|zip|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|ogg|wasm)$/i;
const RASTER_RE = /\.(?:jpe?g|png|gif|webp|avif|bmp|ico)$/i;
// What may stand right before an image URL: an image attribute or property, url(, or setAttribute("src", ...),
// then a quote (JSON-escaped or not). Only an ordering hint: other URLs are still listed while there is room.
const IMAGE_CONTEXT_RE =
  /(?:\b(?:src|srcset|poster|background|backgroundImage|background-image)\s*[=:]\s*|url\(\s*|setAttribute\(\s*["'](?:src|srcset|poster)["']\s*,\s*|new\s+Image\([^)]*\)\.src\s*=\s*)\\?["'`]?$/i;

/** The decoded spellings of one raw candidate, each cut where the URL ends. */
function spellings(raw: string): string[] {
  const out: string[] = [];
  const add = (s: string): void => {
    const m = PLAIN_RE.exec(s);
    if (m && !out.includes(m[0])) out.push(m[0]);
  };
  // One decoder per spelling, run once: markup decodes references, scripts and JSON decode escapes. Keeping the
  // text as written beside a decoded one would list junk such as `a.png&quot;` from a style attribute.
  if (raw.includes("\\")) add(decodeJsEscapes(raw));
  if (raw.includes("&")) add(decodeHtmlEntities(raw));
  if (!raw.includes("\\") && !raw.includes("&")) add(raw);
  return out;
}

/** The canonical URL if it belongs in a list, else null. */
function listable(candidate: string): URL | null {
  // Commas end a srcset candidate. A "$" at the end is a template literal's `${...}` cut short, never an image.
  const trimmed = candidate.replace(/,+$/, "");
  if (trimmed.endsWith("$")) return null;
  const u = proxyableUrl(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
  if (u === null || u.href.length > IMAGE_URL_MAX || FONT_HOSTS.has(u.hostname)) return null;
  if (NOT_IMAGE_RE.test(u.pathname)) return null;
  return u;
}

/** `src` of an element that never shows an image (a script, a frame, media): not an image context. */
const OTHER_SRC_RE = /<(?:script|iframe|audio|video|source|embed|track)\b[^<>]*\bsrc\s*=\s*\\?["']?$/i;

function imageContext(text: string, at: number): boolean {
  const before = text.slice(Math.max(0, at - 64), at);
  return IMAGE_CONTEXT_RE.test(before) && !OTHER_SRC_RE.test(before);
}

/** A raw URL as the file spells it; `image` when its context says it is an image (src, url(), srcset ...). */
type Candidate = { raw: string; image: boolean };

function candidates(text: string): Candidate[] {
  const out: Candidate[] = [];
  for (const m of text.matchAll(ABSOLUTE_RE)) {
    out.push({ raw: m[0], image: imageContext(text, m.index) });
  }
  for (const m of text.matchAll(RELATIVE_RE)) out.push({ raw: m[1]!, image: true });
  for (const m of text.matchAll(SRCSET_RE)) {
    for (const part of (m[1] ?? m[2]!).split(/[\s,]+/)) if (part.startsWith("//")) out.push({ raw: part, image: true });
  }
  return out;
}

/** index.html first, then the other files by path; SVG files are left out (an SVG image loads nothing outside). */
function ordered(texts: readonly VersionText[]): VersionText[] {
  const rank = (t: VersionText): number => (t.path === "index.html" ? 0 : 1);
  return texts
    .filter((t) => !t.type.toLowerCase().startsWith("image/svg"))
    .sort((a, b) => rank(a) - rank(b) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// `{"v":1,"urls":[` and `]}`.
const LIST_OVERHEAD = 17;

/**
 * The listed URLs without duplicates, within both caps. URLs that look like images (an image context, or a raster
 * extension) come first, then the rest (links, extensionless script URLs), each group in file order: a page with
 * hundreds of outbound links keeps its images in the list.
 */
export function extractImageUrls(texts: readonly VersionText[]): string[] {
  const first: string[] = [];
  const rest: string[] = [];
  const found = new Set<string>();
  // Neither group ever needs more than a full list.
  scan: for (const t of ordered(texts)) {
    for (const c of candidates(t.text)) {
      for (const s of spellings(c.raw)) {
        const u = listable(s);
        if (u === null || found.has(u.href)) continue;
        found.add(u.href);
        const group = c.image || RASTER_RE.test(u.pathname) ? first : rest;
        if (group.length < IMAGE_LIST_MAX) group.push(u.href);
        if (first.length >= IMAGE_LIST_MAX) break scan;
      }
    }
  }
  const urls: string[] = [];
  let bytes = LIST_OVERHEAD;
  for (const url of [...first, ...rest]) {
    const size = JSON.stringify(url).length + (urls.length > 0 ? 1 : 0);
    if (urls.length >= IMAGE_LIST_MAX || bytes + size > IMAGE_LIST_MAX_BYTES) break;
    urls.push(url);
    bytes += size;
  }
  return urls;
}

/**
 * The `VersionExtras` publish/pipeline.ts calls: one `_img.json` when the version names outside images, else nothing.
 */
export const imageListExtras: VersionExtras = (texts) => {
  const urls = extractImageUrls(texts);
  if (urls.length === 0) return [];
  const extra: VersionExtra = {
    name: IMAGE_LIST_NAME,
    body: JSON.stringify({ v: 1, urls }),
    contentType: "application/json",
  };
  return [extra];
};

/**
 * The URLs of a stored list, or null when it is not a list. Each entry is checked again, so only what the rules
 * allow today is ever signed, whatever an older list holds.
 */
export function parseImageList(body: string): string[] | null {
  let v: unknown;
  try {
    v = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const { v: version, urls } = v as { v?: unknown; urls?: unknown };
  if (version !== 1 || !Array.isArray(urls)) return null;
  const out: string[] = [];
  for (const u of urls.slice(0, IMAGE_LIST_MAX)) {
    if (typeof u === "string" && u.length <= IMAGE_URL_MAX && proxyableUrl(u)?.href === u) out.push(u);
  }
  return out;
}
