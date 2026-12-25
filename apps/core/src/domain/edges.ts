// Links between cards (ARCHITECTURE 4.11 items 1 and 2): "edges" in code and in storage (the `edges` table), "links"
// on the wire. The `kartka:` link grammar, the edge scan of a version's text files and the reach meta of a card's
// index.html. Pure: no Worker API and no host (the follow URL of a linked card is site address.ts followUrl).

import type { ArtifactId } from "@kartka/proto/ids";
import { NAV_LINK_RE } from "@kartka/proto/nav";
import { EDGES_MAX, type Reach } from "../contracts/artifact-rpc.ts";
import { ASSET_ENTRY } from "../contracts/r2-keys.ts";

/**
 * The edge scan over text files; global. The look-behind keeps `xkartka:` and `my.kartka:` out, and the
 * look-ahead keeps a 13th id character out. A `#row` after the id does not take part in the match.
 */
export const KARTKA_LINK_SCAN_RE = /(?<![A-Za-z0-9_.+-])kartka:([a-z0-9]{12})(?![A-Za-z0-9_-])/g;

/**
 * The card id and the row of a whole `kartka:` link (the href as written, trimmed; 4.11 item 1), or null: proto
 * NAV_LINK_RE, the grammar rt's link router reads too. It decodes no character references.
 */
export function parseKartkaLink(href: string): { id: ArtifactId; row: string | null } | null {
  const m = NAV_LINK_RE.exec(href.trim());
  if (m === null) return null;
  return { id: m[1] as ArtifactId, row: m[2] ?? null };
}

/**
 * The edges of one version: every `kartka:<id>` in its text files, read as written. `index.html` comes first, then
 * the other files in the given order. Each id once, in the order of first appearance, without `self`, at most
 * EDGES_MAX. The scan stops when the list is full.
 */
export function scanEdges(
  texts: readonly { readonly path: string; readonly text: string }[],
  self: ArtifactId,
): ArtifactId[] {
  const out: ArtifactId[] = [];
  const seen = new Set<string>([self]);
  const entry = texts.filter((t) => t.path === ASSET_ENTRY);
  const rest = texts.filter((t) => t.path !== ASSET_ENTRY);
  for (const t of [...entry, ...rest]) {
    if (!t.text.includes("kartka:")) continue;
    for (const m of t.text.matchAll(KARTKA_LINK_SCAN_RE)) {
      const id = m[1] as string;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id as ArtifactId);
      if (out.length >= EDGES_MAX) return out;
    }
  }
  return out;
}

/** The content of a `kartka-reach` meta: "view" or "data" after trim and lower case, else null (not reachable). */
export function reachOf(content: string | null): Reach | null {
  if (content === null) return null;
  const v = content.trim().toLowerCase();
  return v === "view" || v === "data" ? v : null;
}
