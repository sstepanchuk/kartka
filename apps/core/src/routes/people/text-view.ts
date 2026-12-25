// The text view and the preview title (ARCHITECTURE 8, 9.10 steps 2 to 5, 9 and 11, 10.1): the DO calls of the rows
// index_md, share_view and title (table.ts), which servePeople runs. `/<id>/<token>/index.md` always gives the view;
// the share URL `/<id>/<token>/` negotiates between the shell, the title and the view (index.ts).
//
// One text view costs one rate-limit slot, one DO request, and on a cold cache one R2 read; a follow `<A>~<root>`
// (4.11) costs one DO request more, A's vouch, before this card's DO is touched. Every refusal is the table's
// (answers.ts), so a follow tells nothing about this card and a person's link learns no reason (decision 119). Never
// log a token or a URL.

import type { DocPath } from "@kartka/proto/data";
import { FOLLOW_SEP } from "@kartka/proto/address";
import type { ArtifactId } from "@kartka/proto/ids";
import { isDocPath } from "@kartka/proto/paths";
import { followUrl, shellUrl } from "@kartka/site/address";
import { EDGES_SHOWN_MAX, type AgentViewOptions } from "../../contracts/artifact-rpc.ts";
import type { Ok } from "../../contracts/fault.ts";
import { countryOf } from "../../contracts/forward.ts";
import type { EdgeDeps } from "../../deps.ts";
import { prefersMarkdown } from "../../view/detect.ts";
import { loadExtract } from "../../view/extract/cache.ts";
import type { Extract } from "../../view/extract/model.ts";
import type { ViewLinks, ViewPart, ViewUrls } from "../../view/render/context.ts";
import { newNonce, renderView } from "../../view/render/view.ts";
import type { Refused } from "./answers.ts";
import { titleShell } from "./page-rewrite.ts";
import { reach } from "./serve.ts";
import type { CallContext, Success } from "./table.ts";

const MARKDOWN = "text/markdown; charset=utf-8";
const PLAIN = "text/plain; charset=utf-8";

/** `text/markdown; charset=utf-8` when prefersMarkdown(Accept), else `text/plain; charset=utf-8`. */
export function textViewType(headers: Headers): string {
  return prefersMarkdown(headers.get("Accept")) ? MARKDOWN : PLAIN;
}

/** Absolute URLs from the configured shell origin and the validated segments only (10.2 rule 13). */
function viewUrls(id: ArtifactId, token: string): ViewUrls {
  const share = shellUrl(id, token);
  return { share, view: `${share}index.md`, dataJson: `${share}data.json` };
}

/**
 * The links section of a view (9.10 step 11): each edge's URL goes through the root that the viewer holds, a link
 * token `token` of card `id` (`/<B>/<id>~<token>/`, or `id`'s own URL when the edge is `id`). A direct view
 * passes its own card and token; a view through card A passes A and A's token (the star of 4.11 item 13), so a link
 * to A reaches at most A and A's edges.
 */
function viewLinks(edges: readonly ArtifactId[] | undefined, id: ArtifactId, token: string): ViewLinks | null {
  if (edges === undefined || edges.length === 0) return null;
  const shown = edges.slice(0, EDGES_SHOWN_MAX);
  return { lines: shown.map((b) => ({ id: b, url: followUrl(b, id, token) })), more: edges.length - shown.length };
}

export type IndexMdQuery = { part: ViewPart; after?: DocPath };

/** `part` (page|data) and `after` at most once each; `after` a document path and not with part=page. Null: 400. */
export function parseIndexMdQuery(params: URLSearchParams): IndexMdQuery | null {
  const parts = params.getAll("part");
  const afters = params.getAll("after");
  if (parts.length > 1 || afters.length > 1) return null;
  const part = parts[0];
  const after = afters[0];
  if (part !== undefined && part !== "page" && part !== "data") return null;
  if (after === undefined) return { part: part ?? "first" };
  if (part === "page" || !isDocPath(after)) return null;
  return { part: "data", after };
}

/**
 * Steps 3 to 5 of one text view, after the MAC, the slot and a follow's vouch: one DO request, the extract for the
 * first view and `part=page`, then render. HEAD needs only the status, which the DO's access checks decide. So it asks
 * with `head`: the DO reads no documents and logs no open, and the Worker reads no R2 and renders nothing. A data page
 * asks with `noOpen`: only the first view logs an open. A follow's strict count was A's (the vouch), so this card
 * never limits it.
 */
export async function textView(
  c: CallContext<"link" | "follow", IndexMdQuery>,
): Promise<Ok<Success["text"]> | Refused> {
  const { deps, request, id, token, caller, query: q } = c;
  const head = request.method === "HEAD";
  const opts: AgentViewOptions =
    head || q.part === "page"
      ? { head: true }
      : q.part === "first"
        ? { country: countryOf(request) }
        : q.after !== undefined
          ? { after: q.after, noOpen: true }
          : { noOpen: true };
  const res = await reach(() => deps.artifact(id).agentView(caller, opts));
  if (!res.ok) return res;
  const type = textViewType(request.headers);
  if (head) return { ok: true, type, text: "" };
  let extract: Extract | null = null;
  if (q.part !== "data") {
    // The rev comes from the DO. A commit between the two steps deletes it: then R2 has no index.html, the extract
    // is null, and the view says that the page changed.
    try {
      extract = await loadExtract({ cache: deps.cache, bucket: deps.bucket, waitUntil: deps.defer }, id, res.body.rev);
    } catch {
      return { ok: false, error: "unavailable" };
    }
  }
  // The root that the view's links go through: this card's own token, or A's for a follow (4.11 item 13).
  const root =
    caller.kind === "follow"
      ? { id: caller.from, token: token.slice(caller.from.length + FOLLOW_SEP.length) }
      : { id, token };
  const text = renderView({
    part: q.part,
    view: res.body,
    extract,
    ...(q.after !== undefined ? { after: q.after } : {}),
    urls: viewUrls(id, token),
    nonce: newNonce(),
    now: deps.now(),
    links: q.part === "data" ? null : viewLinks(res.body.links, root.id, root.token),
    follow: caller.kind === "follow",
  });
  return { ok: true, type, text };
}

/** The preview title's HEAD (step 9): no body, so the title never shows; the title headers after the MAC alone. */
export async function titleHead(deps: EdgeDeps, request: Request): Promise<Success["page"]> {
  return { page: titleShell(await deps.shellPage(request, null), "") };
}

/**
 * A preview bot's GET (step 9): the shell with the card's title. The DO reads no documents, counts nothing and logs no
 * open (`head`); a link asks with `preview`, its own budget (decision 114), the trash refused as for data.json.
 */
export async function title(c: CallContext<"link" | "follow", object>): Promise<Ok<Success["page"]> | Refused> {
  const { deps, request, id, caller } = c;
  const r = await reach(() =>
    deps.artifact(id).agentView(caller, caller.kind === "follow" ? { head: true } : { head: true, preview: true }),
  );
  if (!r.ok) return r;
  return { ok: true, page: titleShell(await deps.shellPage(request, null), r.body.title) };
}
