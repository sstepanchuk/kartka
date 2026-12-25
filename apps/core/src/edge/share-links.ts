// The words of the share links and a link as the surfaces show it (ARCHITECTURE 4.2, 7.1, 9.14; decision 120): what
// the MCP link tools (mcp/tools/sharing.ts) and the share panel's request on `/open/<id>` (routes/owner/links-api.ts)
// answer, so both word the same refusal alike and show a link in the same shape (proto share.ts LinkWire). The rules
// themselves are domain/sharing.ts; they refuse with a `why`, and SHARING_REASON words it. Its home is the kit the
// surfaces share (edge/), as it holds words and mints a URL, which domain/ may not (rule 4), and two surfaces read it.
// Not edges: those are the links between cards (domain/edges.ts, 4.11).

import type { ArtifactId, LinkId } from "@kartka/proto/ids";
import { type LinkRow } from "../contracts/artifact-rpc.ts";
import { EXTEND_FAR_REASON, FROM_REASON } from "../contracts/compat.ts";
import type { Why } from "../contracts/fault.ts";
import { EXPIRES_IN_MAX_S, EXPIRES_IN_MIN_S, isWorking } from "../domain/sharing.ts";
import { EXTEND_STEPS_S, PERSON_MAX, SHARE_LINKS_WORKING_MAX, type LinkWire } from "@kartka/proto/share";
import { shellUrl } from "@kartka/site/address";
import { iso } from "../lib/time.ts";
import { mintLinkToken } from "../tokens/mac.ts";

export const PERSON_REASON = `1 to ${PERSON_MAX} characters`;
/** PERSON_BAD_RE (proto share.ts): controls, line breaks and format characters; the two joiners pass. */
export const PERSON_CONTROL_REASON = "no control, bidi, line break or invisible format characters (joiners pass)";
/** A lone surrogate (`String.prototype.isWellFormed` is false): no valid character, so no name. */
export const PERSON_UTF16_REASON = "well-formed Unicode text (no lone surrogate)";
export const LEVEL_REASON = "view or data";
export const EXPIRES_REASON = `between ${EXPIRES_IN_MIN_S} and ${EXPIRES_IN_MAX_S} seconds`;
/** Why a create past the cap is refused (`too_large`). Each surface adds its own next step. */
export const WORKING_MAX_REASON = `at most ${SHARE_LINKS_WORKING_MAX} working links`;
/** The extend steps (decision 122): the panel's sheet offers 1, 7 and 30 days, and the server takes these only. */
export const EXTEND_REASON = `${EXTEND_STEPS_S.join(", ")} seconds, or null (no end)`;

/** The words of each `why` (U3), one text per code, for MCP and the share panel alike. */
export const SHARING_REASON: { readonly [W in Why]: string } = {
  person_length: PERSON_REASON,
  person_control: PERSON_CONTROL_REASON,
  person_utf16: PERSON_UTF16_REASON,
  link_level: LEVEL_REASON,
  expires_range: EXPIRES_REASON,
  extend_step: EXTEND_REASON,
  from_now_only: FROM_REASON,
  extend_far: EXTEND_FAR_REASON,
};

/** A person's URL, minted again from the link id (an HMAC, 4.2), so a link can be shown again. */
export async function linkUrl(kLink: string, id: ArtifactId, linkId: LinkId): Promise<string> {
  return shellUrl(id, await mintLinkToken(kLink, id, linkId));
}

/**
 * A link without its `url`: an ended link, which has no working URL. One link as `link_list` and the share panel's
 * request show it, in LinkWire's key order, with no null field.
 */
export function linkInfo(l: LinkRow): LinkWire {
  return {
    link_id: l.id,
    person: l.person,
    level: l.level,
    created_at: iso(l.createdAt),
    ...(l.expiresAt === null ? {} : { expires_at: iso(l.expiresAt) }),
    ...(l.revokedAt === null ? {} : { revoked_at: iso(l.revokedAt) }),
  };
}

/** linkInfo and, while the link works, its `url` (so no `active` field): MCP link_list and the share panel's answers. */
export async function linkBody(kLink: string, id: ArtifactId, l: LinkRow, nowMs: number): Promise<LinkWire> {
  return isWorking(l, nowMs) ? { ...linkInfo(l), url: await linkUrl(kLink, id, l.id) } : linkInfo(l);
}
