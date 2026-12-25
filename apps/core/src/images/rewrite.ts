// Points a version's listed image URLs at the proxy in the HTML and CSS that u.kartka serves (ARCHITECTURE 9.9 steps
// 3 and 4). Only image sinks change; links, scripts, stylesheets, fonts and frames stay exactly as written, so
// `<a href>` works and CDN code stays direct. Untouched bytes stay byte for byte: a value is decoded only to match
// it, and only the matched URL text is replaced.

import { imageUrlKey, rewriteCssUrls, rewriteSrcset, type UrlLookup } from "@kartka/proto/images";
import { decodeHtmlEntities } from "./decode.ts";

/** Original URL (its `new URL().href`) -> proxy URL, for the version being served. */
export type SignedImages = ReadonlyMap<string, string>;

function lookupIn(signed: SignedImages, decode: (raw: string) => string): UrlLookup {
  return (raw) => {
    let v = decode(raw).trim();
    // A style attribute may quote a URL with "&quot;", which the CSS scan cannot see as a quote.
    if (v.length >= 2 && (v[0] === '"' || v[0] === "'") && v.at(-1) === v[0]) v = v.slice(1, -1);
    const key = imageUrlKey(v);
    return key === null ? null : (signed.get(key) ?? null);
  };
}

/** `url(...)` in CSS text, outside `@import`, `@namespace` and `@font-face`. */
export function rewriteCss(css: string, signed: SignedImages): string {
  if (signed.size === 0) return css;
  return rewriteCssUrls(
    css,
    lookupIn(signed, (s) => s),
  );
}

/**
 * HTMLRewriter over the page, before rt goes in. HTMLRewriter gives attribute values as written and writes them
 * back escaping only `"`, so each handler matches the decoded value and writes the original text with the URL
 * replaced; a proxy URL has no character that needs escaping.
 */
export function rewriteHtml(response: Response, signed: SignedImages): Response {
  if (signed.size === 0) return response;
  const inAttr = lookupIn(signed, decodeHtmlEntities);
  const swap = (e: Element, name: string, rewrite: (raw: string) => string): void => {
    const raw = e.getAttribute(name);
    if (raw === null) return;
    const out = rewrite(raw);
    if (out !== raw) e.setAttribute(name, out);
  };
  const url = (raw: string): string => inAttr(raw) ?? raw;
  const srcset = (raw: string): string => rewriteSrcset(raw, inAttr);
  const css = (raw: string): string => rewriteCssUrls(raw, inAttr);
  let styleText = "";
  return (
    new HTMLRewriter()
      .on("img", {
        element: (e) => {
          swap(e, "src", url);
          swap(e, "srcset", srcset);
        },
      })
      .on("picture source[srcset]", { element: (e) => swap(e, "srcset", srcset) })
      .on("video[poster]", { element: (e) => swap(e, "poster", url) })
      .on("input[src]", {
        element: (e) => {
          if ((e.getAttribute("type") ?? "").trim().toLowerCase() === "image") swap(e, "src", url);
        },
      })
      // SVG <image>; outside SVG the parser turns <image> into <img>, so its src counts too.
      .on("image", {
        element: (e) => {
          for (const name of ["href", "xlink:href", "src"]) swap(e, name, url);
        },
      })
      .on("[background]", { element: (e) => swap(e, "background", url) })
      .on("[style]", { element: (e) => swap(e, "style", css) })
      // Style text comes in chunks; it is raw text (no references), written back as is.
      .on("style", {
        text(t) {
          styleText += t.text;
          if (!t.lastInTextNode) {
            t.remove();
            return;
          }
          t.replace(rewriteCss(styleText, signed), { html: true });
          styleText = "";
        },
      })
      .transform(response)
  );
}
