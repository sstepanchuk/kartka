// The links section of the text view (ARCHITECTURE 9.10 step 11): the other kartka pages that this page links to.

import { EDGES_SHOWN_MAX } from "../../contracts/artifact-rpc.ts";
import { autolink } from "../markdown.ts";
import type { RenderInput } from "./context.ts";

export const LINKS_HEADING = "## Other kartka pages this page links to";
const LINKS_NOTE = "Fetch a URL to read that page. A page opens only if it allows links.";
/**
 * The note in a view through a follow token: one hop only (4.11 item 13), so a page also opens only when the page that
 * the viewer came from links to it too.
 */
const LINKS_NOTE_FOLLOW =
  "Fetch a URL to read that page. A page opens only if it allows links and the page you came from links to it too.";

/**
 * The links section (9.10 step 11), outside the fence: at most EDGES_SHOWN_MAX ids with their URLs, then one line
 * with the number of the rest. Empty when there is none, and on a data part. The ids passed the id grammar and the
 * URLs come from the shell origin and validated segments, so nothing here is untrusted text.
 */
export function linksSection(input: RenderInput): string {
  const l = input.part === "data" ? null : (input.links ?? null);
  if (l === null || l.lines.length + l.more === 0) return "";
  const shown = l.lines.slice(0, EDGES_SHOWN_MAX);
  const more = l.more + l.lines.length - shown.length;
  const note = input.follow === true ? LINKS_NOTE_FOLLOW : LINKS_NOTE;
  const lines = [LINKS_HEADING, note, ...shown.map((x) => `- ${x.id}: ${autolink(x.url)}`)];
  if (more > 0) lines.push(`- (${more} more not shown)`);
  return lines.join("\n");
}
