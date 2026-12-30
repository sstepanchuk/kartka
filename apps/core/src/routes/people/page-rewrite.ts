// The shell page's two rewrites (ARCHITECTURE 9.10 steps 8 and 9, 10.2 rule 14; decision 118). The Worker rewrites
// the ASSETS index.html with HTMLRewriter. It calls no DO and reads no R2 for them.
// - A preview bot gets the artifact title. The title is the only page text that enters `text/html` on the shell host,
//   and only through the two escaping HTMLRewriter calls below.
// - A signed-in address (`/<slug>-<id>/<place>`, decision 128) gets no agents line. An old owner token path is a dead
//   link (item B3): it keeps it.
// No token URL ever goes into the page: a link page keeps the static line of index.html, which names no address.

import { TITLE_MAX } from "@kartka/proto/ids";
import { cutText, stripControls } from "../../view/markdown.ts";

/** The preview title: controls out, whitespace collapsed, cut at `max`. No markdown escaping; HTML escaping: titleShell. */
export function plainLine(s: string, max: number): string {
  const t = stripControls(s).replace(/\s+/g, " ").trim();
  return t.length > max ? `${cutText(t, max - 1)}…` : t;
}

/** A rewritten shell: `no-store`, with no ETag, no Last-Modified and no length (the body changes). */
function rewritten(res: Response): { out: Response; body: boolean } {
  const headers = new Headers(res.headers);
  headers.delete("Content-Length");
  headers.delete("ETag");
  headers.delete("Last-Modified");
  headers.set("Cache-Control", "no-store");
  const out = new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  return { out, body: res.body !== null && res.status === 200 };
}

/**
 * The shell with the artifact title in `<title>` and `meta[property="og:title"]`, for a preview bot (step 9). A HEAD
 * answer has no body, so only its headers change.
 */
export function titleShell(res: Response, title: string): Response {
  const { out, body } = rewritten(res);
  if (!body) return out;
  const t = plainLine(title, TITLE_MAX) || "kartka";
  return new HTMLRewriter()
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
    })
    .transform(out);
}

/**
 * A signed-in address (decisions 118, 128): the shell without the agents line. A member's agents use MCP, and no agent
 * view answers for a card id. The page holds no token either: the shell asks `/open/<id>` for it with its own request
 * (routes/owner/page.ts).
 */
export function ownerShell(res: Response): Response {
  const { out, body } = rewritten(res);
  if (!body) return out;
  return new HTMLRewriter()
    .on("p.agents", {
      element(e) {
        e.remove();
      },
    })
    .transform(out);
}
