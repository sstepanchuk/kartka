// Records MG2's seed (world.ts) as the release before MG2 writes it: run only in a worktree of that release, through
// this directory's vitest.config.ts (scripts/test/migrate-rehearse.ts --offline does it). It is not a test of the
// main suite: its file name does not end in .test.ts. Compare mode (the default) proves that seed.json is what the
// release writes, byte for byte; VITE_KARTKA_GOLDEN_WRITE=1 writes it.
//
// seed.json holds, for each DO of the world, its storage after the build (`seed`), after the reads (`afterReads`)
// and after the writes (`afterActs`), the answers of both (`reads`, `acts`), and how the release reads each odd value
// of the counters (`odd`).
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ArtifactDO } from "../../../src/do/artifact/index.ts";
import { goldenJson, goldens } from "../../do/compat-golden.ts";
import { installRandom } from "../../do/compat-support.ts";
import { AUTHOR, EDITOR, ID, actAll, build, dumpAll, oddAll, readAll } from "./world.ts";

const FILES = import.meta.glob("./seed.json", { query: "?raw", import: "default", eager: true });
const golden = goldens(FILES, ".");

beforeAll(() => installRandom());
afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

/** The Space DO's hex id depends on the namespace: named, as compat-write.test.ts names it. */
function render(v: unknown): string {
  let text = goldenJson(v);
  for (const email of [AUTHOR, EDITOR])
    text = text.replaceAll(env.SPACE.idFromName(email).toString(), `<space:${email}>`);
  return text;
}

describe("MG2's seed, as the release before MG2 writes it", () => {
  it("builds the world, reads it, runs the writes, reads the odd values, and dumps every DO after each", async () => {
    const h = await build();
    const seed = await dumpAll();
    const reads = await readAll(h);
    const afterReads = await dumpAll();
    // The reads write nothing.
    expect(afterReads).toEqual(seed);
    const acts = await actAll(h);
    const afterActs = await dumpAll();
    const odd = await oddAll(seed[`artifact ${ID.E}`]!);
    await golden("seed.json", render({ seed, reads, afterReads, acts, afterActs, odd }));
  });
});
