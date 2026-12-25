// FROZEN: packages/proto/src/images.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// Images from other sites (ARCHITECTURE 4.9, 9.9): the proxy URL format and the URL rewriting that the Worker
// (on the HTML and CSS it serves) and rt (on what page scripts set) must do the same way. Pure string code: no DOM,
// no Workers APIs, so both import it.

/** The attribute on rt's own `<script>` tag that carries the version's `ImageMap` as JSON. */
export const IMAGE_MAP_ATTR = "data-kartka-img";
/** Longest outside image URL (its `new URL().href`) that is listed, signed and proxied. */
export const IMAGE_URL_MAX = 2048;
/** HMAC-SHA256 truncated to 16 bytes, base64url without padding: the same MAC shape as the tokens (4.2). */
export const IMAGE_MAC_RE = /^[A-Za-z0-9_-]{22}$/;

/**
 * What rt gets: `o` is the proxy's origin (the content host, decision Q92), `u` the version's listed URLs with their
 * MACs. rt builds each proxy URL with `imageProxyUrl`, so the attribute does not carry every URL twice.
 */
export type ImageMap = { o: string; u: readonly (readonly [url: string, mac: string])[] };

// Base64url of a URL's text. A canonical href is ASCII (the parser percent-encodes the rest and the host is
// punycode), but the encoding goes through UTF-8 so any string round-trips.
function encode(text: string): string {
  let bin = "";
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function decode(segment: string): string | null {
  try {
    const bin = atob(segment.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

/**
 * The path prefix of the proxy on the content host (Q92). Artifact ids are 12 characters, so no content path starts
 * with it.
 */
export const IMAGE_PROXY_PREFIX = "/img";

/**
 * `${origin}/img/${mac}/${base64url(utf8(url))}`: no query and no extension, so the path alone is the cache key.
 * `origin` is the content host's; the MAC covers only the URL (4.9), never the host.
 */
export function imageProxyUrl(origin: string, mac: string, url: string): string {
  return `${origin}${IMAGE_PROXY_PREFIX}/${mac}/${encode(url)}`;
}

// base64url of IMAGE_URL_MAX bytes is at most 2731 characters.
const PROXY_PATH_RE = /^\/img\/([A-Za-z0-9_-]{22})\/([A-Za-z0-9_-]{1,2731})$/;
// The shape of the separate image host before Q92 (`/<mac>/<b64>`), still served on an `images` alias host so old
// cached pages keep their images.
const LEGACY_PROXY_PATH_RE = /^\/([A-Za-z0-9_-]{22})\/([A-Za-z0-9_-]{1,2731})$/;

/**
 * The MAC and URL of a proxy path, or null. The encoding must be the canonical one `imageProxyUrl` writes (no
 * padding, no stray bits), so one URL has exactly one proxy path and one cache entry. `legacy` takes the old
 * image host's shape, without the /img prefix.
 */
export function parseImageProxyPath(pathname: string, legacy = false): { mac: string; url: string } | null {
  const m = (legacy ? LEGACY_PROXY_PATH_RE : PROXY_PATH_RE).exec(pathname);
  if (!m) return null;
  const url = decode(m[2]!);
  if (url === null || url.length > IMAGE_URL_MAX || encode(url) !== m[2]) return null;
  return { mac: m[1]!, url };
}

const ORIGIN_RE = /^https:\/\/[a-z0-9.-]+$/;

/** The map from rt's tag, or null when it is missing or not the shape the server writes. */
export function parseImageMap(json: string | null): ImageMap | null {
  if (json === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const { o, u } = v as { o?: unknown; u?: unknown };
  if (typeof o !== "string" || !ORIGIN_RE.test(o) || !Array.isArray(u)) return null;
  for (const e of u) {
    if (!Array.isArray(e) || e.length !== 2) return null;
    const [url, mac] = e as unknown[];
    if (typeof url !== "string" || url.length > IMAGE_URL_MAX || typeof mac !== "string" || !IMAGE_MAC_RE.test(mac)) {
      return null;
    }
  }
  return { o, u: u as [string, string][] };
}

// ---------------------------------------------------------------------------------------------------------
// Matching and rewriting (9.9 steps 3 and 6)

const WS = "\t\n\f\r ";
const isWs = (c: string | undefined): boolean => c !== undefined && WS.includes(c);

/**
 * The key a URL value is looked up by: the `new URL().href` of an absolute `https:` or a scheme-relative `//`
 * value, else null. Relative values are never resolved, so the server needs no page URL: they point at u.kartka,
 * which is never in a list anyway. The parser strips the surrounding whitespace an attribute may carry.
 */
export function imageUrlKey(value: string): string | null {
  const v = value.replace(/^[\t\n\f\r ]+/, "");
  const abs = /^https:/i.test(v) ? v : v.startsWith("//") ? `https:${v}` : null;
  if (abs === null) return null;
  try {
    const u = new URL(abs);
    return u.protocol === "https:" ? u.href : null;
  } catch {
    return null;
  }
}

/** Maps one raw URL text to its replacement, or null to leave it as it is. */
export type UrlLookup = (raw: string) => string | null;

/**
 * Replaces each candidate URL of a `srcset` value, keeping its descriptors and every other character as written
 * (the candidate grammar of the HTML standard: a URL is a run of non-whitespace, trailing commas end it).
 */
export function rewriteSrcset(value: string, lookup: UrlLookup): string {
  let out = "";
  let last = 0;
  let i = 0;
  const n = value.length;
  while (i < n) {
    while (i < n && (isWs(value[i]) || value[i] === ",")) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && !isWs(value[i])) i++;
    let end = i;
    while (end > start && value[end - 1] === ",") end--;
    const rep = lookup(value.slice(start, end));
    if (rep !== null) {
      out += value.slice(last, start) + rep;
      last = end;
    }
    // A URL that ended in commas has no descriptors.
    if (end < i) continue;
    let paren = false;
    while (i < n) {
      const c = value[i++];
      if (c === "(") paren = true;
      else if (c === ")") paren = false;
      else if (c === "," && !paren) break;
    }
  }
  return last === 0 ? value : out + value.slice(last);
}

function stringEnd(css: string, at: number): number {
  const q = css[at];
  let i = at + 1;
  while (i < css.length) {
    const c = css[i];
    if (c === "\\") i += 2;
    else if (c === q) return i + 1;
    // An unescaped newline ends a bad string.
    else if (c === "\n") return i;
    else i++;
  }
  return css.length;
}

const IDENT_RE = /[A-Za-z0-9_-]/;

/**
 * Replaces the URL inside each `url(...)` of CSS text, except in `@import` and `@namespace` statements and in
 * `@font-face` blocks: stylesheets and fonts are not images, and they stay direct (CSP lists their origins).
 * `lookup` gets the text between the quotes, or the whole unquoted value; a replacement takes its place and the
 * quotes stay. Comments and strings are skipped, so a `url(` inside them is never touched.
 */
export function rewriteCssUrls(css: string, lookup: UrlLookup): string {
  let out = "";
  let last = 0;
  let i = 0;
  let depth = 0;
  // While > -1: inside a @font-face block opened at this depth.
  let fontDepth = -1;
  let fontPending = false;
  let statement = false;
  const n = css.length;
  while (i < n) {
    const c = css[i]!;
    if (c === "/" && css[i + 1] === "*") {
      const e = css.indexOf("*/", i + 2);
      i = e < 0 ? n : e + 2;
    } else if (c === '"' || c === "'") {
      i = stringEnd(css, i);
    } else if (c === "\\") {
      i += 2;
    } else if (c === "{") {
      if (fontPending && fontDepth < 0) fontDepth = depth;
      fontPending = statement = false;
      depth++;
      i++;
    } else if (c === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === fontDepth) fontDepth = -1;
      i++;
    } else if (c === ";") {
      statement = fontPending = false;
      i++;
    } else if (c === "@") {
      let j = i + 1;
      while (j < n && IDENT_RE.test(css[j]!)) j++;
      const name = css.slice(i + 1, j).toLowerCase();
      if (name === "import" || name === "namespace") statement = true;
      else if (name === "font-face") fontPending = true;
      i = j;
    } else if ((c === "u" || c === "U") && /^url\(/i.test(css.slice(i, i + 4)) && !IDENT_RE.test(css[i - 1] ?? " ")) {
      let j = i + 4;
      while (isWs(css[j])) j++;
      let from: number;
      let to: number;
      const q = css[j];
      if (q === '"' || q === "'") {
        const close = stringEnd(css, j);
        if (css[close - 1] !== q) {
          i = close;
          continue;
        }
        from = j + 1;
        to = close - 1;
        j = close;
      } else {
        from = j;
        while (j < n && css[j] !== ")") j++;
        to = j;
        while (to > from && isWs(css[to - 1])) to--;
      }
      if (!statement && fontDepth < 0 && !fontPending && to > from) {
        const rep = lookup(css.slice(from, to));
        if (rep !== null) {
          out += css.slice(last, from) + rep;
          last = to;
        }
      }
      i = j;
    } else {
      i++;
    }
  }
  return last === 0 ? css : out + css.slice(last);
}
