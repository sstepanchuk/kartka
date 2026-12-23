// The shell's agents line and the preview title (ARCHITECTURE 9.10 steps 8 and 9, 10.2 rule 14). The Worker rewrites
// the ASSETS index.html with HTMLRewriter. It calls no DO and reads no R2 for the agents line. The line holds only
// URLs made of the validated id and token. The artifact title is the only page text that enters `text/html` on the
// shell host, and only through the two escaping HTMLRewriter calls below.

import { cutText, stripControls, type ViewUrls } from "./render.ts";

/** Raise it with any change to the agents line, so that no browser keeps a stale line under an old ETag. */
export const HINT_VERSION = 1;

/** The preview title's cap, in UTF-16 units. */
const TITLE_MAX = 200;
/** What the ETag of a rewritten shell ends in, before its closing quote. */
const SUFFIX = `-h${HINT_VERSION}`;
/** One entity tag, weak or strong, that ends in the current suffix. */
const HINTED_RE = new RegExp(`^(W/)?"([^"]*)${SUFFIX}"$`);
/** One entity tag, weak or strong. */
const ETAG_RE = /^(W\/)?"([^"]*)"$/;

/** The preview title: controls out, whitespace collapsed, cut at `max`. No markdown escaping; HTML escaping: rewriteShell. */
export function plainLine(s: string, max: number): string {
  const t = stripControls(s).replace(/\s+/g, " ").trim();
  return t.length > max ? `${cutText(t, max - 1)}…` : t;
}

/** The agents line for a link: "For agents: this page as text: <view> · its data as JSON: <dataJson>". */
export function agentsLine(urls: ViewUrls): string {
  return `For agents: this page as text: ${urls.view} · its data as JSON: ${urls.dataJson}`;
}

/** `"abc"` → `"abc-h1"`, `W/"abc"` → `W/"abc-h1"`. */
export function hintEtag(etag: string): string {
  const m = ETAG_RE.exec(etag);
  return m ? `${m[1] ?? ""}"${m[2] ?? ""}${SUFFIX}"` : `${etag}${SUFFIX}`;
}

/**
 * The If-None-Match to send to ASSETS: the tag without the suffix, when the header holds exactly one tag that ends
 * in it; else null. A tag of an older HINT_VERSION, a list or `*` is not forwarded, so ASSETS answers 200 with the
 * current line.
 */
export function assetIfNoneMatch(ifNoneMatch: string | null): string | null {
  if (ifNoneMatch === null) return null;
  const m = HINTED_RE.exec(ifNoneMatch.trim());
  return m ? `${m[1] ?? ""}"${m[2] ?? ""}"` : null;
}

/**
 * HTMLRewriter over the shell: `p.agents` gets the line; with a title, `<title>` and `meta[property="og:title"]`
 * get it. Without a title, the ETag gets the hint suffix. With a title, the answer is `no-store` with no ETag and no
 * Last-Modified. A 304 or a HEAD answer has no body, so only its headers change.
 */
export function rewriteShell(res: Response, urls: ViewUrls, title?: string): Response {
  const headers = new Headers(res.headers);
  // The new body has another length.
  headers.delete("Content-Length");
  if (title === undefined) {
    const etag = headers.get("ETag");
    if (etag !== null) headers.set("ETag", hintEtag(etag));
  } else {
    headers.delete("ETag");
    headers.delete("Last-Modified");
    headers.set("Cache-Control", "no-store");
  }
  const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  if (res.body === null || res.status !== 200) return out;
  const line = agentsLine(urls);
  let rw = new HTMLRewriter().on("p.agents", {
    element(e) {
      e.setInnerContent(line, { html: false });
    },
  });
  if (title !== undefined) {
    const t = plainLine(title, TITLE_MAX) || "kartka";
    rw = rw
      .on("head > title", {
        element(e) {
          e.setInnerContent(t, { html: false });
        },
      })
      .on('meta[property="og:title"]', {
        element(e) {
          // setAttribute escapes `"` but writes `&` as it is, so `&amp;` in a title would reach the bot as `&`.
          e.setAttribute("content", t.replaceAll("&", "&amp;"));
        },
      });
  }
  return rw.transform(out);
}
