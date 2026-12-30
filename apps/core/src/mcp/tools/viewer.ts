// The chat card's tools (ARCHITECTURE 9.7): kartka_show names the viewer resource (viewer.ts CARD_META), so the host
// mounts a card; viewer_open is for that card only (APP_ONLY) and mints its view session.

import { cardUrl, shellUrl } from "@kartka/site/address";
import * as z from "zod";
import { nowSec } from "../../lib/time.ts";
import { mintLinkToken, mintViewToken, type ViewSubject } from "../../tokens/mac.ts";
import { readAs, refused } from "../access.ts";
import { denied } from "../errors.ts";
import { ok } from "../result.ts";
import { ref } from "../schema.ts";
import { READ, tool, type Tool, type ToolContext } from "../tool.ts";
import { APP_ONLY, CARD_META } from "../viewer.ts";

/**
 * What the card tools show (9.7): access as for the read tools (4.5), one DO request (`getMeta`). getMeta lets a
 * member through to a trashed artifact (to see it in the trash), so the trash is refused here. `open_url` is the
 * person's link when the ref was one (re-minted from the verified linkId: the same link), else the member's address
 * (decision 128).
 */
async function shown(ctx: ToolContext, r: string) {
  const { deps, me } = ctx;
  const t = await readAs(r, me, deps.keys.link);
  const { id, caller } = t;
  const got = await deps.artifact(id).getMeta(caller);
  if (!got.ok) return refused(ctx, t, got.error);
  if (got.meta.trashedAt !== null) denied("trashed");
  const open =
    caller.kind === "link"
      ? shellUrl(id, await mintLinkToken(deps.keys.link, id, caller.linkId))
      : cardUrl(id, got.meta.title);
  return { id, meta: got.meta, subject: got.access.subject, open_url: open };
}

const kartkaShow = tool({
  name: "kartka_show",
  title: "Show artifact",
  description: "Show an artifact as a live card in this chat, only when the person asks; a shown card updates itself.",
  input: z.object({ ref }),
  annotations: READ,
  meta: CARD_META,
  async call(args, ctx) {
    const s = await shown(ctx, args.ref);
    return ok({ id: s.id, title: s.meta.title, version: s.meta.version, open_url: s.open_url });
  },
});

const viewerOpen = tool({
  name: "viewer_open",
  title: "View session",
  description: "Used by the kartka card only.",
  input: z.object({ ref }),
  annotations: READ,
  meta: APP_ONLY,
  async call(args, ctx) {
    const s = await shown(ctx, args.ref);
    // Minted for whom getMeta found: the link, or the member (an id, open_url or owner link) (4.7). A link's
    // session hears what the link hears, also for a member of the card (decision 119): no extra DO request.
    const subject: ViewSubject =
      s.subject.kind === "link" ? { kind: "link", linkId: s.subject.linkId } : { kind: "member", mid: s.subject.mid };
    const session = await mintViewToken(ctx.deps.keys.view, s.id, subject, nowSec(ctx.deps.now()));
    // exp on the wire is epoch ms, like ctExp (ViewerOpenResult).
    return ok({ id: s.id, title: s.meta.title, session: session.token, exp: session.exp * 1000, open_url: s.open_url });
  },
});

/** In tools/list order. */
export const VIEWER_TOOLS: readonly Tool[] = [kartkaShow, viewerOpen];
