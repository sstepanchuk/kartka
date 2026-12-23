// Everything the MCP tools touch, behind one object so tests swap in fakes (MODULES 4, "Design for parallel work").

import type { ArtifactId } from "@kartka/proto/ids";
import type { AgentFeedbackDeps } from "../agent/feedback.ts";
import { extractForPublish, readExtract, writeExtract, type ExtractStore } from "../agent/extract.ts";
import { artifactStub, spaceStub, type ArtifactStub, type OpensReader, type SpaceStub } from "../contracts.ts";
import { tokenKeys } from "../env.ts";
import { imageListExtras } from "../images/extract.ts";
import type { VersionExtras } from "../images/types.ts";
import { cleanMedia, type MediaCleaner } from "../media/index.ts";
import { analyticsOpensReader } from "./opens.ts";

export type McpDeps = {
  artifact(id: ArtifactId): ArtifactStub;
  space(email: string): SpaceStub;
  /** The hex id of a person's Space DO, which upload URLs carry (4.8). */
  spaceId(email: string): string;
  bucket: R2Bucket;
  /** The Cache API (`caches.default`): kartka_read keeps a file's elided text there per (id, rev, path) (7.1). */
  cache: Cache;
  opens: OpensReader;
  /** Epoch ms. */
  now(): number;
  /** K_LINK, K_CONTENT and K_VIEW (`viewer_open` mints view sessions with `view`). */
  keys: { link: string; content: string; view: string };
  /** Background work after the response (old revision cleanup); tool callbacks never see the ExecutionContext. */
  defer(work: Promise<unknown>): void;
  /** The media cleaner for inline photos and videos in kartka_publish and kartka_edit (9.3, 9.8). */
  clean: MediaCleaner;
  /** The extra objects of a version, made from its text files: the image list (9.9). */
  versionExtras: VersionExtras;
  /**
   * The agent view feedback of kartka_publish and kartka_edit (ARCHITECTURE 7): the publish extract and the extract
   * cache. It never reads R2: a cache miss is a miss.
   */
  agentFeedback: AgentFeedbackDeps;
  /** How long a large request waits for room in the hold budget (mcp.ts); HOLD_WAIT_MS when absent. */
  holdWaitMs?: number;
};

export function defaultDeps(env: Env, ctx: ExecutionContext): McpDeps {
  const store: ExtractStore = { cache: caches.default, bucket: env.BUCKET, waitUntil: (p) => ctx.waitUntil(p) };
  return {
    artifact: (id) => artifactStub(env.ARTIFACT, id),
    space: (email) => spaceStub(env.SPACE, email),
    spaceId: (email) => env.SPACE.idFromName(email.trim().toLowerCase()).toString(),
    bucket: env.BUCKET,
    cache: caches.default,
    opens: analyticsOpensReader(env.ANALYTICS_SQL),
    now: () => Date.now(),
    keys: tokenKeys(env),
    defer: (work) => ctx.waitUntil(work),
    clean: cleanMedia,
    versionExtras: imageListExtras,
    agentFeedback: {
      extract: extractForPublish,
      readCached: (id, rev) => readExtract(store, id, rev),
      writeCached: (id, rev, x) => writeExtract(store, id, rev, x),
    },
  };
}
