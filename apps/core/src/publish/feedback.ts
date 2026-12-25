// What a publish tells the agent after its commit (ARCHITECTURE 7): the agent view of a new or changed index.html,
// and the link checks of the edges the publisher vouches for. Nothing here fails the publish.

import type { ArtifactId, Revision } from "@kartka/proto/ids";
import { EDGE_CHECKS_MAX, type MemberCaller } from "../contracts/artifact-rpc.ts";
import type { PublishDeps } from "../deps.ts";
import { logFailure } from "../lib/log.ts";
import { extractView } from "../view/extract/index.ts";
import { type Extract, type PublishExtract } from "../view/extract/model.ts";
import {
  feedback,
  hasRoom,
  linkWarnings,
  needsOrphanCheck,
  orphanWarning,
  viewAnswer,
  withWarning,
  type AgentViewField,
  type LinkCheck,
} from "../view/feedback.ts";

/** The publish extract of index.html, or null when it throws: then the field is absent and the publish goes on. */
export async function extractEntry(deps: PublishDeps, html: string): Promise<PublishExtract | null> {
  try {
    return await deps.agentFeedback.extract(html);
  } catch (e) {
    logFailure("publish: agent view extract failed", e);
    return null;
  }
}

/**
 * The `agent_view` field, after the commit (ARCHITECTURE 7). The new extract goes into the cache under the new rev.
 * The previous extract comes from the cache of the previous rev, which the publish before put there. On a miss, a
 * kartka_edit with edits extracts the base text it holds; any other publish goes without it. It is never read from
 * R2. The cache comes first because a cached extract equals a new pass over the same rev, and a pass over a large
 * page costs much CPU. Under the orphan_state trigger it costs one agentView request as the member, which logs no
 * open and makes no counts pass. Nothing here fails the publish: an error drops the warning, or the field. The
 * field keeps only what has something to say (viewAnswer), so it is often absent. Without a previous extract it
 * has the preview, as on a create: the server cannot tell how much the page changed.
 */
export async function agentViewField(
  deps: PublishDeps,
  caller: MemberCaller,
  next: PublishExtract,
  at: { id: ArtifactId; rev: Revision; created: boolean; previousRev: Revision | null; baseEntry: string | undefined },
  checks: Promise<LinkCheck[]> | null,
): Promise<AgentViewField | undefined> {
  try {
    deps.agentFeedback.writeCached(at.id, at.rev, next.view);
    let prev: Extract | null = null;
    if (at.previousRev !== null) prev = await deps.agentFeedback.readCached(at.id, at.previousRev);
    if (prev === null && at.baseEntry !== undefined) prev = await extractView(at.baseEntry).catch(() => null);
    let fb = feedback(next, prev);
    if (needsOrphanCheck(at.created, next.view, prev) && hasRoom(fb, "orphan_state")) {
      try {
        const got = await deps.artifact(at.id).agentView(caller);
        const w = got.ok && got.body.data ? orphanWarning(next.view, prev, got.body.data) : null;
        if (w) fb = withWarning(fb, w);
      } catch (e) {
        logFailure("publish: orphan check failed", e);
      }
    }
    // Before viewAnswer, so a link warning alone still gives the field.
    if (checks !== null) for (const w of linkWarnings(await checks)) fb = withWarning(fb, w);
    return viewAnswer(fb);
  } catch (e) {
    logFailure("publish: agent view feedback failed", e);
    return undefined;
  }
}

/**
 * The link checks (ARCHITECTURE 7): getMeta as the publisher on the first EDGE_CHECKS_MAX edges that it vouches for,
 * all at once.
 * getMeta answers not_found both for a card that does not exist and for one where the publisher is not a member, so
 * the warnings never tell them apart. A trashed card counts as unknown too. A throw skips that edge; nothing here
 * fails the publish.
 */
export async function linkChecks(
  deps: PublishDeps,
  caller: MemberCaller,
  links: readonly ArtifactId[],
): Promise<LinkCheck[]> {
  const email = caller.email.trim().toLowerCase();
  const one = async (id: ArtifactId): Promise<LinkCheck[]> => {
    try {
      const got = await deps.artifact(id).getMeta(caller);
      if (!got.ok || got.meta.trashedAt !== null) return [{ id, state: "unknown" }];
      const out: LinkCheck[] = [];
      if (got.meta.author !== email) out.push({ id, state: "not_yours" });
      if (got.meta.reach === null) out.push({ id, state: "not_reachable" });
      return out.length > 0 ? out : [{ id, state: "ok" }];
    } catch (e) {
      logFailure("publish: link check failed", e);
      return [];
    }
  };
  return (await Promise.all(links.slice(0, EDGE_CHECKS_MAX).map(one))).flat();
}
