// Who a tool acts as (ARCHITECTURE 4.5, 7): the read and owner resolution of a `ref`, an artifact id or any of its
// URLs (parseRef, U5). Token checks happen here, before any DO is touched, so a forged link costs nothing. The DO
// then judges the caller by U1's AGENT_TOOL policy (domain/policy.ts: a member by Access or a person's link, every
// reason told), and refused() below words a link's refusal for one who is not a member of the card (decision 119,
// domain/policy.ts quietly).

import type { ArtifactId } from "@kartka/proto/ids";
import type { Caller, MemberCaller } from "../contracts/artifact-rpc.ts";
import { isAccessRefusal, quietly } from "../domain/policy.ts";
import { verifyLinkToken } from "../tokens/mac.ts";
import { parseRef } from "@kartka/site/address";
import { denied, type McpErrorCode } from "./errors.ts";
import type { ToolContext } from "./tool.ts";

type Target = { id: ArtifactId; caller: Caller; viaLink: boolean };

function parse(ref: string): NonNullable<ReturnType<typeof parseRef>> {
  const parsed = parseRef(ref);
  if (!parsed) {
    denied("invalid", {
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
export function ownerAs(ref: string, me: MemberCaller): { id: ArtifactId; caller: MemberCaller } {
  return { id: parse(ref).id, caller: me };
}

/**
 * Read and data tools: an id or open_url acts as the member; a person's link acts at that link's level (so an
 * agent can read an artifact it was only given a link to). The MAC is checked here. An owner-token URL of before
 * decision 118 is the bare page id (`parseRef`, item B2): it acts as the member, its token never read. A follow URL
 * with a link root (`/<B>/<A>~<token>/`, ARCHITECTURE 4.5, 4.11) is refused: MCP never acts through another card's
 * token, and acting as the member on B would ignore what the URL grants.
 */
export async function readAs(ref: string, me: MemberCaller, kLink: string): Promise<Target> {
  const parsed = parse(ref);
  if (parsed.kind === "follow") {
    denied("invalid", {
      field: "ref",
      reason: "a link through another page (with ~) opens only in a browser or by fetch; pass the page id",
    });
  }
  if (parsed.kind !== "link") return { id: parsed.id, caller: me, viaLink: false };
  const claims = await verifyLinkToken(kLink, parsed.id, parsed.token);
  if (!claims) {
    denied("invalid", { field: "ref", reason: "the link's token does not verify or has expired" });
  }
  return { id: parsed.id, caller: claims, viaLink: true };
}

/**
 * A call through a person's link that the card refused (decision 119): the real reason of an access refusal only for
 * a member of the card, as the owner's rule says; anyone else that Access admits hears it quietly (`not_found`), as a
 * bare id gives them. One more DO request (getMemberByEmail, which answers for a trashed card too), and only then.
 */
export async function refused(
  ctx: ToolContext,
  t: { id: ArtifactId; viaLink: boolean },
  error: McpErrorCode,
): Promise<never> {
  if (t.viaLink && isAccessRefusal(error) && (await ctx.deps.artifact(t.id).getMemberByEmail(ctx.me.email)) === null)
    denied(quietly(error));
  denied(error);
}
