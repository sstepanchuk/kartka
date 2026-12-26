// MG2 (decision 126) on the storage of the release before it. mg2/seed.json is what that release (MG1's, Artifact
// schema 2) wrote, read and did in mg2/world.ts (made by mg2/seed.make.ts on it; scripts/test/migrate-rehearse.ts
// --offline checks it again on a fresh worktree of the release). Here the current code wakes on those rows: each DO runs
// the migration once, its counters become typed rows of `counters`, the day counters and the ceilings read as the
// release read them, the writes that count answer and count as the release did, every dump seen through the release
// view equals the release's own, and the release's lists refuse each migrated DO. Then the values that no writer
// made, each read as the release read it, and the DOs without a card's rows.
import type { ArtifactId } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { LinkRow, MemberRow } from "../../src/contracts/artifact-rpc.ts";
import { artifactStub } from "../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { ARTIFACT_MIGRATIONS, migrate } from "../../src/do/schema.ts";
import { dumpOf, installRandom, seedStorage, type StorageDump } from "../do/compat-support.ts";
import { versionOf } from "./item.ts";
import mg2, { MG2_ENTRY } from "./items/mg2.ts";
import { releaseBefore } from "./landed.ts";
import SEED_TEXT from "./mg2/seed.json?raw";
import {
  AUTHOR,
  D,
  ID,
  KEYS,
  T0,
  actAll,
  at,
  dumpAll,
  oddAll,
  oddId,
  oddValues,
  readAll,
  type Handles,
} from "./mg2/world.ts";

type Seed = {
  seed: Record<string, StorageDump>;
  reads: Record<string, unknown>;
  afterReads: Record<string, StorageDump>;
  acts: Record<string, unknown>;
  afterActs: Record<string, StorageDump>;
  odd: Record<string, unknown>;
};

/** The seed with the Space DOs' hex ids of this namespace where seed.make.ts named them. */
const SEED = JSON.parse(
  SEED_TEXT.replace(/<space:([^>]+)>/g, (_m, email: string) => env.SPACE.idFromName(email).toString()),
) as Seed;

/** The schema version every DO with tables wakes at: the code's, MG2 and every item after it. */
const NOW = ARTIFACT_MIGRATIONS.length;

const rawOf = (key: string): DurableObjectStub => {
  const [kind, name = ""] = key.split(" ");
  return kind === "artifact"
    ? env.ARTIFACT.get(env.ARTIFACT.idFromName(name))
    : env.SPACE.get(env.SPACE.idFromName(name));
};
const view = (d: StorageDump): StorageDump => releaseBefore(mg2, d);
const release = (all: Record<string, StorageDump>): Record<string, StorageDump> =>
  Object.fromEntries(Object.entries(all).map(([k, d]) => [k, view(d)]));
const metaOf = (d: StorageDump, k: string): string | undefined =>
  d.tables["meta"]?.find((r) => r["k"] === k)?.["v"] as string | undefined;

/** The rows MG2 must make of a dump of the release whose counters its own writer wrote: each JSON value, typed. */
function counterRowsOf(d: StorageDump): Record<string, unknown>[] {
  const rows: Record<string, unknown>[] = [];
  for (const k of ["agent_uploads", "page_rows"]) {
    const v = metaOf(d, k);
    if (v === undefined) continue;
    const o = JSON.parse(v) as { d: number; n: number; b?: number };
    rows.push({ k, day: o.d, n: o.n, bytes: k === "agent_uploads" ? o.b : null });
  }
  return rows;
}

/** What the reads and writes of world.ts need, from the seed's own rows. */
function handles(): Handles {
  const dump = (k: keyof typeof ID): StorageDump => SEED.seed[`artifact ${ID[k]}`]!;
  const author = (k: keyof typeof ID) => {
    const r = dump(k).tables["members"]!.find((m) => m["role"] === "author")!;
    return { email: r["email"], mid: r["mid"], role: "author", addedAt: r["added_at"] } as MemberRow;
  };
  const link = (k: keyof typeof ID, person: string) => {
    const r = dump(k).tables["links"]!.find((l) => l["person"] === person)!;
    return { id: r["id"], person } as LinkRow;
  };
  const authorOf = Object.fromEntries((Object.keys(ID) as (keyof typeof ID)[]).map((k) => [k, author(k)]));
  return {
    authorOf: authorOf as Handles["authorOf"],
    links: {
      alice: link("F", "Alice"),
      bob: link("F", "Bob"),
      carol: link("F", "Carol"),
      dan: link("F", "Dan"),
      yul: link("Y", "Yul"),
      lou: link("L", "Lou"),
      nan: link("N", "Nan"),
      pat: link("P", "Pat"),
    },
  };
}

beforeAll(() => installRandom());
afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

describe("MG2 on the storage of the release before it", () => {
  it("the item's entry is src's v3, and it migrates from MG1's release", () => {
    expect(NOW).toBeGreaterThanOrEqual(3);
    expect(ARTIFACT_MIGRATIONS[2]).toBe(MG2_ENTRY);
    expect(mg2.from).toEqual({ artifact: 2, space: 3 });
    for (const key of KEYS) expect(versionOf(SEED.seed[key]!), key).toBe(key.startsWith("artifact") ? 2 : 3);
  });

  it("each DO migrates once at its wake; the counters, the ceilings, the writes that count and every dump equal the release's", async () => {
    for (const key of KEYS) await seedStorage(rawOf(key), SEED.seed[key]!);
    // The wake: each Artifact DO is at the code's schema, its counters are typed rows, `meta` holds neither key.
    const woke = await dumpAll();
    for (const key of KEYS) {
      const before = SEED.seed[key]!;
      const now = woke[key]!;
      if (key.startsWith("space")) {
        expect(now, key).toEqual(before);
        continue;
      }
      expect(versionOf(now), key).toBe(NOW);
      expect(now.tables["counters"], key).toEqual(counterRowsOf(before));
      expect(metaOf(now, "page_rows"), key).toBeUndefined();
      expect(metaOf(now, "agent_uploads"), key).toBeUndefined();
      expect(view(now), key).toEqual(before);
    }
    // The edge cases of the seed, as rows: no counter, yesterday's, both at the ceilings, page rows at the ceiling.
    const rows = (k: keyof typeof ID) => woke[`artifact ${ID[k]}`]!.tables["counters"];
    expect(rows("E")).toEqual([]);
    expect(rows("Y")).toEqual([
      { k: "agent_uploads", day: D - 1, n: 3, bytes: 300 },
      { k: "page_rows", day: D - 1, n: 2, bytes: null },
    ]);
    expect(rows("L")).toEqual([{ k: "agent_uploads", day: D, n: 10_000, bytes: 1024 * 1024 * 1024 }]);
    expect(rows("P")).toEqual([{ k: "page_rows", day: D, n: 1_000_000, bytes: null }]);

    const h = handles();
    expect(await readAll(h)).toEqual(SEED.reads);
    expect(release(await dumpAll())).toEqual(SEED.afterReads);
    expect(await actAll(h)).toEqual(SEED.acts);
    expect(release(await dumpAll())).toEqual(SEED.afterActs);
    // A second wake runs nothing: the version stays, the rows stay.
    for (const key of KEYS.filter((k) => k.startsWith("artifact"))) {
      const before = await dumpOf(rawOf(key));
      expect(await runInDurableObject(rawOf(key), (_i, st) => migrate(st.storage, ARTIFACT_MIGRATIONS)), key).toBe(NOW);
      expect(await dumpOf(rawOf(key)), key).toEqual(before);
    }
  });

  it("the release's list refuses every migrated DO and changes nothing: no rollback past MG2", async () => {
    for (const key of KEYS.filter((k) => k.startsWith("artifact"))) {
      const before = await dumpOf(rawOf(key));
      const run = runInDurableObject(rawOf(key), (_i, st) => migrate(st.storage, ARTIFACT_MIGRATIONS.slice(0, 2)));
      await expect(run, key).rejects.toThrow(`schema_version ${NOW} is newer than this code (2)`);
      expect(await dumpOf(rawOf(key)), key).toEqual(before);
    }
  });
});

describe("MG2 on stored values that no writer made", () => {
  const E = SEED.seed[`artifact ${ID.E}`]!;

  it("every odd value reads as the release read it; the migration never fails and leaves neither meta key", async () => {
    expect(Object.keys(SEED.odd).sort()).toEqual([...oddValues()].sort());
    expect(await oddAll(E)).toEqual(SEED.odd);
    for (const [i, text] of oddValues().entries()) {
      const d = await dumpOf(env.ARTIFACT.get(env.ARTIFACT.idFromName(oddId(i))));
      expect(versionOf(d), text).toBe(NOW);
      expect(metaOf(d, "page_rows"), text).toBeUndefined();
      expect(metaOf(d, "agent_uploads"), text).toBeUndefined();
      // A row moved only when the release read a count from it: it holds that count, typed.
      for (const r of d.tables["counters"] ?? []) {
        expect(Number.isSafeInteger(r["day"]) && Number.isSafeInteger(r["n"]), text).toBe(true);
        expect(r["bytes"] === null ? r["k"] === "page_rows" : Number.isSafeInteger(r["bytes"]), text).toBe(true);
      }
    }
  });

  it("the last of two equal keys moves, as JSON.parse keeps it; a value of another day moves as it is", async () => {
    const rowsOf = async (text: string) =>
      (await dumpOf(env.ARTIFACT.get(env.ARTIFACT.idFromName(oddId(oddValues().indexOf(text)))))).tables["counters"];
    expect(await rowsOf(`{"d":${D},"n":3,"n":4,"b":1,"b":7}`)).toEqual([
      { k: "agent_uploads", day: D, n: 4, bytes: 7 },
      { k: "page_rows", day: D, n: 4, bytes: null },
    ]);
    expect(await rowsOf(`{"d":${D - 1},"n":5,"b":5}`)).toEqual([
      { k: "agent_uploads", day: D - 1, n: 5, bytes: 5 },
      { k: "page_rows", day: D - 1, n: 5, bytes: null },
    ]);
    expect(await rowsOf(`{"d":${D},"n":2}`)).toEqual([{ k: "page_rows", day: D, n: 2, bytes: null }]);
    expect(await rowsOf("{")).toEqual([]);
  });

  it("a card's tables without a card migrate; a purged card and an id never created stay as they are", async () => {
    // Before B10 a wake made the tables of any id: such a DO holds only schema_version and empty tables.
    const empty = env.ARTIFACT.get(env.ARTIFACT.idFromName("m2z900000001"));
    const tablesOnly = {
      ...E,
      tables: {
        ...Object.fromEntries(Object.keys(E.tables).map((t) => [t, []])),
        meta: [{ k: "schema_version", v: "2" }],
      },
    };
    await seedStorage(empty, tablesOnly);
    const woke = await dumpOf(empty);
    expect(versionOf(woke)).toBe(NOW);
    expect(woke.tables["counters"]).toEqual([]);
    expect(view(woke)).toEqual(tablesOnly);
    // Purged: only the `gone` mark; it never migrates.
    const gone = env.ARTIFACT.get(env.ARTIFACT.idFromName("m2z900000002"));
    const purged: StorageDump = {
      schema: E.schema.filter((s) => s.name === "meta"),
      tables: { meta: [{ k: "gone", v: "1" }] },
      alarm: null,
      kv: [],
    };
    await seedStorage(gone, purged);
    at(T0, "purged");
    const member = { kind: "member", email: AUTHOR } as const;
    expect(await artifactStub(env.ARTIFACT, "m2z900000002" as ArtifactId).canUpload(member, 1)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await dumpOf(gone)).toEqual(purged);
    // Never created: no table at all (B10), before and after a read.
    expect(await artifactStub(env.ARTIFACT, "m2z900000003" as ArtifactId).canUpload(member, 1)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect((await dumpOf(env.ARTIFACT.get(env.ARTIFACT.idFromName("m2z900000003")))).schema).toEqual([]);
  });
});
