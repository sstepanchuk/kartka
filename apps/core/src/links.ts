// Links between cards (ARCHITECTURE 4.11, MODULES 15.3): the `kartka:` link grammar, the edge scan of a version's
// text files, the reach meta of a card's index.html, and the address of a linked card for one viewer. Pure code
// with no Worker API, so the browser shell can import it later as it imports tokens.ts.

import type { ArtifactId } from "@kartka/proto/ids";
import { ASSET_ENTRY, LINKS_MAX, type Reach } from "./contracts.ts";
import { shellUrl } from "./hosts.ts";
import type { VersionText } from "./images/types.ts";
import { FOLLOW_SEP } from "./tokens.ts";

/** A whole `kartka:` link: the href as written, trimmed (4.11 item 1). Group 1: the card id; group 2: the row. */
export const KARTKA_LINK_RE = /^kartka:([a-z0-9]{12})(?:#([A-Za-z0-9_-]{1,64}))?$/;

/**
 * The edge scan over text files; global. The look-behind keeps `xkartka:` and `my.kartka:` out, and the
 * look-ahead keeps a 13th id character out. A `#row` after the id does not take part in the match.
 */
export const KARTKA_LINK_SCAN_RE = /(?<![A-Za-z0-9_.+-])kartka:([a-z0-9]{12})(?![A-Za-z0-9_-])/g;

/** The card id and the row of a whole `kartka:` link, or null. It decodes no character references. */
export function parseKartkaLink(href: string): { id: ArtifactId; row: string | null } | null {
  const m = KARTKA_LINK_RE.exec(href.trim());
  if (m === null) return null;
  return { id: m[1] as ArtifactId, row: m[2] ?? null };
}

/**
 * The edges of one version: every `kartka:<id>` in its text files, read as written. `index.html` comes first, then
 * the other files in the given order. Each id once, in the order of first appearance, without `self`, at most
 * LINKS_MAX. The scan stops when the list is full.
 */
export function scanLinks(texts: readonly VersionText[], self: ArtifactId): ArtifactId[] {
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
      if (out.length >= LINKS_MAX) return out;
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

/**
 * The URL of card `to` for a viewer who holds `rootToken`, a link or owner token of card `from` (9.10 step 11):
 * B's follow URL `/<to>/<from>~<rootToken>/`, or `from`'s own URL when `to` is `from`. Only validated ids and a
 * validated token may come in: the URL is printed outside the untrusted fence.
 */
export function followUrl(to: ArtifactId, from: ArtifactId, rootToken: string): string {
  return to === from ? shellUrl(from, rootToken) : shellUrl(to, `${from}${FOLLOW_SEP}${rootToken}`);
}
