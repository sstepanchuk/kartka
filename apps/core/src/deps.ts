// U8, the Worker's seam: CoreDeps, everything a request of any surface touches beyond its own input, behind one
// object so tests swap in fakes; and its narrow views, one per consumer, each typed against what that consumer reads.
// One object per request, built by the Worker entry (index.ts coreDeps) and passed down; tests build their own
// (the typed fakes of test/support/deps.ts). Fixed in P1-M: a lane may not change a seam type (refactor rule R6).

import type { ArtifactId } from "@kartka/proto/ids";
import type { AgentFeedbackDeps } from "./view/feedback.ts";
import type { OpensReader } from "./contracts/opens.ts";
import type { RateBudget } from "./contracts/quotas.ts";
import type { ArtifactStub, SpaceStub } from "./contracts/stubs.ts";
import type { Grant } from "./domain/caller.ts";
import type { VersionExtras } from "./images/types.ts";
import type { MediaCleaner } from "./media/index.ts";

export type CoreDeps = {
  artifact(id: ArtifactId): ArtifactStub;
  space(email: string): SpaceStub;
  /** The hex id of a person's Space DO, which upload URLs carry (4.8). */
  spaceId(email: string): string;
  /** The Space DO of such a hex id, for the shell's `/up` (4.8); null for a malformed id. */
  spaceById(spaceId: string): SpaceStub | null;
  bucket: R2Bucket;
  /** The Cache API (`caches.default`): kartka_read keeps a file's elided text there per (id, rev, path) (7.1). */
  cache: Cache;
  opens: OpensReader;
  /** Epoch ms. */
  now(): number;
  /**
   * The Worker's secrets: K_LINK, K_CONTENT and K_VIEW sign the tokens (tokens/mac.ts; `viewer_open` mints view
   * sessions with `view`), K_IMAGE the outside image URLs (4.9: the content host's rewrite and the image proxy).
   */
  keys: { link: string; content: string; view: string; image: string };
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
  /** How long a large request waits for room in the hold budget (mcp/http.ts); HOLD_WAIT_MS when absent. */
  holdWaitMs?: number;
  /**
   * The static shell page with the shell profile (routes/people/page.ts servePage): unconditional for `/open/<id>`
   * (routes/owner/page.ts); the people page passes the request's If-None-Match (routes/people/answers.ts).
   */
  shellPage(request: Request, ifNoneMatch?: string | null): Promise<Response>;
  /**
   * One slot of `grant`'s `budget` on card `id` in the LINK_RATE binding (domain/caller.ts rateKey; the numbers:
   * contracts/quotas.ts). True: allowed; a binding error allows.
   */
  slot(id: ArtifactId, grant: Grant, budget: RateBudget): Promise<boolean>;
};

/**
 * The people routes on the domain (routes/people/): the reads, the page, the socket, the uploads to a card
 * and to `/up`. What they read from Env and the platform: ARTIFACT, SPACE
 * by id, BUCKET, caches.default (the extract), K_LINK, K_VIEW and K_CONTENT, LINK_RATE, ASSETS (the shell page), the
 * clock, waitUntil and the media cleaner.
 */
export type EdgeDeps = Pick<
  CoreDeps,
  "artifact" | "spaceById" | "bucket" | "cache" | "keys" | "now" | "defer" | "clean" | "shellPage" | "slot"
>;

/**
 * `/open/<id>` behind Access (routes/owner/): the page, the token request, the links API, and its open count (item
 * B26: the opens log, its brief Cache API copy, kept in the background).
 */
export type OwnerDeps = Pick<
  CoreDeps,
  "artifact" | "keys" | "now" | "shellPage" | "slot" | "opens" | "cache" | "defer"
>;

/**
 * The content host (routes/content/): agent files, uploads, the image proxy. `now` dates the token check and the
 * browser's max-age; `defer` keeps a miss's cache put after the response.
 */
export type ContentDeps = Pick<CoreDeps, "bucket" | "cache" | "keys" | "now" | "defer">;

/** The publish pipeline (publish/): kartka_publish, kartka_edit, kartka_upload's commit. */
export type PublishDeps = Pick<
  CoreDeps,
  "agentFeedback" | "artifact" | "bucket" | "cache" | "clean" | "defer" | "now" | "space" | "versionExtras"
>;

/** The MCP tools (mcp/tools/; buildServer, mcp/server.ts): the publish pipeline and the reads. */
export type McpDeps = PublishDeps & Pick<CoreDeps, "keys" | "opens" | "spaceId">;
