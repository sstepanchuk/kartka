// Which artifact and whose card (ARCHITECTURE 9.7 step 2). The viewer never reads tool-input: `kartka_publish`
// without `ref` has no id there, and the server's result already says whom the card acts for.

import { isOpenUrl, openUrl, ORIGIN } from "@kartka/core/hosts";
import { parseRef } from "@kartka/core/tokens";
import type { CardToolResult } from "@kartka/proto/viewer";

/**
 * Whether the result's `open_url` is this artifact's own browser address: the owner's `/open/<id>` exactly (on the
 * domain, or on an mcp alias host for a card from before the move to one host, Q97), or a person's link
 * `https://<domain>/<id>/<token>/` exactly. An address for another artifact never counts.
 */
export function namesCard(card: CardToolResult): boolean {
  const url = card.open_url;
  if (url === undefined) return false;
  if (isOpenUrl(url, card.id)) return true;
  const ref = parseRef(url);
  if (ref === null || ref.kind !== "link" || ref.id !== card.id) return false;
  return url === `${ORIGIN.shell}/${card.id}/${ref.token}/`;
}

/**
 * The `ref` for `viewer_open`: the result's `open_url` when it names the result's id, else the id. `kartka_publish`
 * and `kartka_edit` return `/open/<id>` (the member); `kartka_show` returns the person's link only when given one.
 */
export function cardRef(card: CardToolResult): string {
  return namesCard(card) && card.open_url !== undefined ? card.open_url : card.id;
}

/** The fallback card's address until `viewer_open` gives one (9.7 step 10). An old open_url opens the current one. */
export function cardOpenUrl(card: CardToolResult): string {
  if (card.open_url === undefined || !namesCard(card) || isOpenUrl(card.open_url, card.id)) return openUrl(card.id);
  return card.open_url;
}
