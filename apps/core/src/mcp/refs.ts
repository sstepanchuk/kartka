// `ref` resolution (ARCHITECTURE 4.5, 7). A ref is an artifact id or any of its URLs. Token checks happen here,
// before any DO is touched, so a forged link costs nothing.

import type { ArtifactId } from "@kartka/proto/ids";
import type { Caller, MemberCaller } from "../contracts.ts";
import { parseRef, verifyPathToken } from "../tokens.ts";
import { ToolFailure } from "./result.ts";

export type Target = { id: ArtifactId; caller: Caller; viaLink: boolean };

function parse(ref: string): NonNullable<ReturnType<typeof parseRef>> {
  const parsed = parseRef(ref);
  if (!parsed) {
    throw new ToolFailure("invalid", {
      field: "ref",
      reason: "ref must be an artifact id or one of its URLs (a person's link, an owner link or open_url)",
    });
  }
  return parsed;
}

/**
 * Owner-level tools (publish, edit, links, members, trash) always act as the Access-verified member: a person's
 * link never grants them, and a member gets full rights whatever form of the ref they pass. A follow URL gives its
 * path's card id B; its token is ignored, as a link's is.
 */
export function ownerTarget(ref: string, me: MemberCaller): { id: ArtifactId; caller: MemberCaller } {
  return { id: parse(ref).id, caller: me };
}

/**
 * Read and data tools: an id or open_url acts as the member; a person's link acts at that link's level (so an
 * agent can read an artifact it was only given a link to). The MAC and token expiry are checked here. A follow URL
 * (`/<B>/<A>~<token>/`, ARCHITECTURE 4.5, 4.11) is refused: MCP never acts through another card's token, and acting
 * as the member on B would ignore what the URL grants.
 */
export async function linkOrMemberTarget(
  ref: string,
  me: MemberCaller,
  kLink: string,
  nowSec: number,
): Promise<Target> {
  const parsed = parse(ref);
  if (parsed.kind === "follow") {
    throw new ToolFailure("invalid", {
      field: "ref",
      reason: "a link through another page (with ~) opens only in a browser or by fetch; pass the page id",
    });
  }
  if (parsed.kind !== "link") return { id: parsed.id, caller: me, viaLink: false };
  const claims = await verifyPathToken(kLink, parsed.id, parsed.token, nowSec);
  if (!claims) {
    throw new ToolFailure("invalid", { field: "ref", reason: "the link's token does not verify or has expired" });
  }
  return { id: parsed.id, caller: claims, viaLink: true };
}
