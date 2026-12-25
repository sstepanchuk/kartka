// The typed test fakes of the Worker's seam (src/deps.ts, U8): CoreDeps on the real DOs and R2 (realDeps), the
// doubles of its parts (the opens log, the media cleaner, the extras, the extract cache), and the fakes of one DO
// (fakeArtifact, fakeSpace) and of the deps themselves (fakeDeps). A fake names the methods a test expects, typed by
// their real arguments; any other one throws when called, so a test cannot pass by a call it did not mean. Their
// answers are the test's own, often partial: the one cast is here.

import { env } from "cloudflare:workers";
import {
  artifactStub,
  spaceStub,
  spaceStubById,
  type ArtifactStub,
  type SpaceStub,
} from "../../src/contracts/stubs.ts";
import { type OpenEvent, type OpenGroup, type OpensQuery, type OpensReader } from "../../src/contracts/opens.ts";
import type { CoreDeps } from "../../src/deps.ts";
import { tokenKeys } from "../../src/env.ts";
import type { VersionExtras } from "../../src/images/types.ts";
import { OPENS_GROUPS_MAX } from "../../src/analytics/opens.ts";
import type { MediaCleaner } from "../../src/media/index.ts";
import { servePage } from "../../src/routes/people/page.ts";
import { extractForPublish } from "../../src/view/extract/index.ts";
import { type Extract } from "../../src/view/extract/model.ts";
import type { AgentFeedbackDeps } from "../../src/view/feedback.ts";

/** The opens log in memory, with the reader's filters and order (newest first, ties over every column). */
export class FakeOpens implements OpensReader {
  events: OpenEvent[] = [];
  calls: { artifactId: string; opts: unknown }[] = [];
  async list(artifactId: string, opts: OpensQuery = {}): Promise<OpenEvent[]> {
    this.calls.push({ artifactId, opts });
    return this.select(opts);
  }
  private select(opts: OpensQuery): OpenEvent[] {
    const cols = (e: OpenEvent): string[] => [e.via, e.subject, e.id, e.person, e.country ?? "", e.from ?? ""];
    const sorted = this.events
      .filter((e) => opts.id === undefined || e.id === opts.id)
      .filter((e) => opts.since === undefined || Math.floor(e.at / 1000) >= Math.floor(opts.since / 1000))
      .filter((e) => opts.before === undefined || Math.floor(e.at / 1000) < Math.floor(opts.before / 1000))
      .sort((a, b) => {
        if (a.at !== b.at) return b.at - a.at;
        const [x, y] = [cols(a).join("\u0000"), cols(b).join("\u0000")];
        return x < y ? -1 : x > y ? 1 : 0;
      });
    const from = opts.offset ?? 0;
    return sorted.slice(from, from + (opts.limit ?? 100));
  }
  /** The summary query in memory: one group per (subject, id, person, via, country, from), each event one open. */
  async summary(artifactId: string, opts: Pick<OpensQuery, "id" | "since"> = {}): Promise<OpenGroup[]> {
    this.calls.push({ artifactId, opts: { summary: true, ...opts } });
    const groups = new Map<string, OpenGroup>();
    for (const e of this.select({ ...opts, limit: Number.MAX_SAFE_INTEGER })) {
      const key = [e.subject, e.id, e.person, e.via, e.country ?? "", e.from ?? ""].join("\u0000");
      const g = groups.get(key);
      if (g === undefined) {
        const { at, ...rest } = e;
        groups.set(key, { ...rest, opens: 1, first: at, last: at });
      } else {
        g.opens += 1;
        g.first = Math.min(g.first, e.at);
        g.last = Math.max(g.last, e.at);
      }
    }
    return [...groups.values()].sort((a, b) => b.last - a.last).slice(0, OPENS_GROUPS_MAX);
  }
}

/** A cleaner double that changes nothing (the real one is builder B's; tests here own their own fakes). */
export const keepAllCleaner: MediaCleaner = (bytes) => ({ ok: true, bytes, format: null, removed: [] });

/** An extras double that makes none. */
const noExtras: VersionExtras = () => [];

/** The extract cache in memory (`<id>/<rev>` keys), with the real publish extractor: tests see hits and misses. */
export function memoryFeedback(): AgentFeedbackDeps & { cache: Map<string, Extract> } {
  const cache = new Map<string, Extract>();
  return {
    cache,
    extract: extractForPublish,
    readCached: async (id, rev) => cache.get(`${id}/${rev}`) ?? null,
    writeCached: (id, rev, x) => {
      cache.set(`${id}/${rev}`, x);
    },
  };
}

/** Deps on the real DOs and R2; `deferred` collects background work so tests can await it. */
export function realDeps(
  overrides: Partial<CoreDeps> = {},
): CoreDeps & { deferred: Promise<unknown>[]; opensFake: FakeOpens } {
  const deferred: Promise<unknown>[] = [];
  const opensFake = new FakeOpens();
  return {
    agentFeedback: memoryFeedback(),
    artifact: (id) => artifactStub(env.ARTIFACT, id),
    space: (email) => spaceStub(env.SPACE, email),
    spaceId: (email) => env.SPACE.idFromName(email.trim().toLowerCase()).toString(),
    spaceById: (spaceId) => spaceStubById(env.SPACE, spaceId),
    clean: keepAllCleaner,
    versionExtras: noExtras,
    bucket: env.BUCKET,
    cache: caches.default,
    opens: opensFake,
    now: () => Date.now(),
    keys: tokenKeys(env),
    defer: (p) => {
      deferred.push(p);
    },
    shellPage: (r) => servePage(r, env, null),
    // Every slot passes: the tests of the panel's slot record it with their own (routes/owner/links-api.test.ts).
    slot: async () => true,
    ...overrides,
    deferred,
    opensFake,
  };
}

/** A fake of `T`: any of its methods, each taking the real arguments and answering what the test needs. */
type Fake<T> = { [M in keyof T]?: T[M] extends (...args: infer A) => unknown ? (...args: A) => unknown : T[M] };

/** `parts` as a `T`: a part that is not there throws when it is called or read (not `then`: a fake is no promise). */
function fakeOf<T extends object>(what: string, parts: Fake<T>): T {
  return new Proxy(parts, {
    get(target, name) {
      if (typeof name === "symbol" || name === "then") return undefined;
      if (Object.hasOwn(target, name)) return target[name as keyof Fake<T>];
      throw new Error(`${what}: the test did not expect ${name}`);
    },
  }) as unknown as T;
}

/** An Artifact DO stub with only these methods. */
export function fakeArtifact(methods: Fake<ArtifactStub>): ArtifactStub {
  return fakeOf("fakeArtifact", methods);
}

/** A Space DO stub with only these methods. */
export function fakeSpace(methods: Fake<SpaceStub>): SpaceStub {
  return fakeOf("fakeSpace", methods);
}

/** CoreDeps (so any view of it) with only these parts. */
export function fakeDeps(parts: Fake<CoreDeps>): CoreDeps {
  return fakeOf("fakeDeps", parts);
}
