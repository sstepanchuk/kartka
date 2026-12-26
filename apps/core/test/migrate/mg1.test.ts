// MG1 (decision 125) on the storage of the release before it. mg1/seed.json is what that release wrote, read and did
// in mg1/world.ts (made by mg1/seed.make.ts on it; scripts/test/migrate-rehearse.ts --offline checks it again on a
// fresh worktree of the release). Here the current code wakes on those rows: each DO runs the migration once, the
// reads and the follow writes answer exactly as the release answered, every dump seen through the item's release
// view equals the release's own (through the undo of every later item too, landed.ts releaseBefore), and the
// release's lists refuse each migrated DO. Then the stored states that only a hand can make: a broken `links` row, odd pairs, a duplicate id, more pairs than the cap, a card's tables without a
// card, a purged card and an id never created.
import type { ArtifactId, LinkId, MemberId } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EDGES_MAX, type LinkRow, type MemberRow } from "../../src/contracts/artifact-rpc.ts";
import { artifactStub } from "../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { ARTIFACT_MIGRATIONS, migrate } from "../../src/do/schema.ts";
import { dumpOf, installRandom, seedStorage, type StorageDump } from "../do/compat-support.ts";
import { versionOf } from "./item.ts";
import { releaseBefore } from "./landed.ts";
import mg1, { MG1_ENTRY } from "./items/mg1.ts";
import SEED_TEXT from "./mg1/seed.json?raw";
import { AUTHOR, ID, KEYS, T0, actAll, at, dumpAll, readAll, type Handles } from "./mg1/world.ts";

type Seed = {
  seed: Record<string, StorageDump>;
  reads: Record<string, unknown>;
  afterReads: Record<string, StorageDump>;
  acts: Record<string, unknown>;
  afterActs: Record<string, StorageDump>;
};

/** The seed with the Space DOs' hex ids of this namespace where seed.make.ts named them. */
const SEED = JSON.parse(
  SEED_TEXT.replace(/<space:([^>]+)>/g, (_m, email: string) => env.SPACE.idFromName(email).toString()),
) as Seed;

const rawOf = (key: string): DurableObjectStub => {
  const [kind, name = ""] = key.split(" ");
  return kind === "artifact"
    ? env.ARTIFACT.get(env.ARTIFACT.idFromName(name))
    : env.SPACE.get(env.SPACE.idFromName(name));
};
/** The schema version every DO with tables wakes at: the code's, MG1 and every item after it. */
const NOW = ARTIFACT_MIGRATIONS.length;
const view = (d: StorageDump): StorageDump => releaseBefore(mg1, d);
const release = (all: Record<string, StorageDump>): Record<string, StorageDump> =>
  Object.fromEntries(Object.entries(all).map(([k, d]) => [k, view(d)]));
const metaOf = (d: StorageDump, k: string): string | undefined =>
  d.tables["meta"]?.find((r) => r["k"] === k)?.["v"] as string | undefined;

/** The rows MG1 must make of a dump of the release: the pairs of `links` in their order, then the reach row. */
function edgeRowsOf(d: StorageDump): Record<string, unknown>[] {
  const pairs = JSON.parse(metaOf(d, "links") ?? "[]") as [string, string | null][];
  const reach = metaOf(d, "reach");
  const rows: Record<string, unknown>[] = pairs.map(([id, voucher], n) => ({ id, n, voucher, reach: null }));
  if (reach !== undefined) rows.push({ id: "*", n: null, voucher: null, reach });
  return rows.sort((a, b) => (String(a["id"]) < String(b["id"]) ? -1 : 1));
}

/** What the reads and writes of world.ts need, from the seed's own rows. */
function handles(): Handles {
  const dump = (k: keyof typeof ID): StorageDump => SEED.seed[`artifact ${ID[k]}`]!;
  const author = (k: keyof typeof ID) => {
    const r = dump(k).tables["members"]!.find((m) => m["role"] === "author")!;
    return { email: r["email"], mid: r["mid"] as MemberId, role: "author", addedAt: r["added_at"] } as MemberRow;
  };
  const link = (k: "F" | "H", person: string) => {
    const r = dump(k).tables["links"]!.find((l) => l["person"] === person)!;
    return { id: r["id"] as LinkId, person } as LinkRow;
  };
  return {
    authorOf: { E: author("E"), B: author("B"), R: author("R"), T: author("T"), F: author("F"), H: author("H") },
    links: {
      alice: link("F", "Alice"),
      bob: link("F", "Bob"),
      carol: link("F", "Carol"),
      dan: link("F", "Dan"),
      hal: link("H", "Hal"),
    },
  };
}

beforeAll(() => installRandom());
afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

describe("MG1 on the storage of the release before it", () => {
  it("the item's entry is src's v2, and the release's lists are src's first entry", () => {
    expect(NOW).toBeGreaterThanOrEqual(2);
    expect(ARTIFACT_MIGRATIONS[1]).toBe(MG1_ENTRY);
    expect(mg1.from.artifact).toBe(1);
    for (const key of KEYS) expect(versionOf(SEED.seed[key]!), key).toBe(key.startsWith("artifact") ? 1 : 3);
  });

  it("each DO migrates once at its wake; reads, follow writes and every dump equal the release's", async () => {
    for (const key of KEYS) await seedStorage(rawOf(key), SEED.seed[key]!);
    // The wake: each Artifact DO is at the code's schema, its edges and reach are rows of `edges`, `meta` holds neither key.
    const woke = await dumpAll();
    for (const key of KEYS) {
      const before = SEED.seed[key]!;
      const now = woke[key]!;
      if (key.startsWith("space")) {
        expect(now, key).toEqual(before);
        continue;
      }
      expect(versionOf(now), key).toBe(NOW);
      expect(now.tables["edges"], key).toEqual(edgeRowsOf(before));
      expect(metaOf(now, "links"), key).toBeUndefined();
      expect(metaOf(now, "reach"), key).toBeUndefined();
      expect(view(now), key).toEqual(before);
    }
    // The 100 edges of H, and an edge to the trashed T, survived as rows.
    expect(woke[`artifact ${ID.H}`]!.tables["edges"]!.filter((r) => r["id"] !== "*")).toHaveLength(EDGES_MAX);
    expect(woke[`artifact ${ID.F}`]!.tables["edges"]!.map((r) => r["id"])).toContain(ID.T);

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

  it("the release's list refuses every migrated DO and changes nothing: no rollback past MG1", async () => {
    for (const key of KEYS.filter((k) => k.startsWith("artifact"))) {
      const before = await dumpOf(rawOf(key));
      const run = runInDurableObject(rawOf(key), (_i, st) => migrate(st.storage, ARTIFACT_MIGRATIONS.slice(0, 1)));
      await expect(run, key).rejects.toThrow(`schema_version ${NOW} is newer than this code (1)`);
      expect(await dumpOf(rawOf(key)), key).toEqual(before);
    }
  });
});

describe("MG1 on stored states that only a hand makes", () => {
  const E = SEED.seed[`artifact ${ID.E}`]!;
  const B = ID.B as ArtifactId;
  const mid = E.tables["members"]![0]!["mid"] as MemberId;
  let n = 0;

  /** E's release rows under a new id, with `links` (a raw text, or none) and `reach` as given. */
  async function plant(links: string | null, reach: string | null = null): Promise<DurableObjectStub> {
    const id = `m1z${String(++n).padStart(9, "0")}`;
    const meta = E.tables["meta"]!.filter((r) => r["k"] !== "links" && r["k"] !== "reach").map((r) =>
      r["k"] === "id" ? { ...r, v: id } : r,
    );
    if (links !== null) meta.push({ k: "links", v: links });
    if (reach !== null) meta.push({ k: "reach", v: reach });
    meta.sort((a, b) => (String(a["k"]) < String(b["k"]) ? -1 : 1));
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
    await seedStorage(stub, { ...E, tables: { ...E.tables, meta } });
    return stub;
  }
  const edgesOf = async (stub: DurableObjectStub) => (await dumpOf(stub)).tables["edges"];
  const idOf = async (stub: DurableObjectStub) => metaOf(await dumpOf(stub), "id") as ArtifactId;
  // The DO clock of these cards: an hour after the world's.
  beforeAll(() => at(T0 + 60 * 60_000, "odd states"));
  const owner = { kind: "owner", mid, exp: Math.floor(T0 / 1000) + 2 * 3600 } as never;
  /** The edges a member's view lists, as the release lists them (absent: none). */
  const listed = async (stub: DurableObjectStub) => {
    const v = await artifactStub(env.ARTIFACT, await idOf(stub)).agentView(
      { kind: "member", email: AUTHOR },
      { head: true },
    );
    return v.ok ? (v.body.links ?? null) : v;
  };

  it("a broken or odd links row moves nothing, the card opens, and it lists no edge (the release read no edge)", async () => {
    for (const bad of ["{", "", "null", "{}", '"x"', "7", "[1, 2]", '["m1b000000002"]', "[[1, null]]"]) {
      const stub = await plant(bad);
      expect(versionOf(await dumpOf(stub)), bad).toBe(NOW);
      expect(await edgesOf(stub), bad).toEqual([]);
      expect(await listed(stub), bad).toBe(null);
    }
  });

  it("pairs that are not edges stay out of the list, as the release skipped them; the good ones keep their order", async () => {
    const C = "m1c000000009";
    const stub = await plant(
      JSON.stringify([[B, 5], [C, AUTHOR], ["NOT AN ID", AUTHOR], [B, "Not An Email"], [B, null, 1], "m1d000000010"]),
    );
    // Moved: every well-formed pair; the release's checks (ids, emails) stay in the read.
    expect(await edgesOf(stub)).toEqual([
      { id: "NOT AN ID", n: 2, voucher: AUTHOR, reach: null },
      { id: B, n: 3, voucher: "Not An Email", reach: null },
      { id: C, n: 1, voucher: AUTHOR, reach: null },
    ]);
    expect(await listed(stub)).toEqual([C]);
    const a = artifactStub(env.ARTIFACT, await idOf(stub));
    expect(await a.vouch(owner, C as ArtifactId)).toMatchObject({ ok: true, vouch: { publisher: AUTHOR } });
    expect(await a.vouch(owner, B)).toEqual({ ok: false, error: "not_found" });
  });

  it("a duplicate id keeps its first place and voucher", async () => {
    const stub = await plant(
      JSON.stringify([
        [B, AUTHOR],
        [B, null],
      ]),
    );
    expect(await edgesOf(stub)).toEqual([{ id: B, n: 0, voucher: AUTHOR, reach: null }]);
    expect(await listed(stub)).toEqual([B]);
  });

  it("more pairs than the cap: all move, the read keeps the first EDGES_MAX, as the release did", async () => {
    const ids = Array.from({ length: EDGES_MAX + 5 }, (_, i) => `m1y${String(i).padStart(9, "0")}`);
    const stub = await plant(JSON.stringify(ids.map((id) => [id, AUTHOR])), "data");
    expect((await edgesOf(stub))?.filter((r) => r["id"] !== "*")).toHaveLength(EDGES_MAX + 5);
    expect(await listed(stub)).toEqual(ids.slice(0, EDGES_MAX));
    const a = artifactStub(env.ARTIFACT, await idOf(stub));
    expect(await a.vouch(owner, ids[EDGES_MAX - 1] as ArtifactId)).toMatchObject({ ok: true });
    expect(await a.vouch(owner, ids[EDGES_MAX] as ArtifactId)).toEqual({ ok: false, error: "not_found" });
  });

  it("reach without edges, an odd reach and no reach", async () => {
    const reach = async (stub: DurableObjectStub) => {
      const m = await artifactStub(env.ARTIFACT, await idOf(stub)).getMeta({ kind: "member", email: AUTHOR });
      return m.ok ? m.meta.reach : m;
    };
    const view = await plant(null, "view");
    expect(await edgesOf(view)).toEqual([{ id: "*", n: null, voucher: null, reach: "view" }]);
    expect(await reach(view)).toBe("view");
    expect(await listed(view)).toBe(null);
    // The release read an odd value as not reachable; it moves as it is and still reads so.
    const odd = await plant(null, "everyone");
    expect(await edgesOf(odd)).toEqual([{ id: "*", n: null, voucher: null, reach: "everyone" }]);
    expect(await reach(odd)).toBe(null);
    const none = await plant(null);
    expect(await edgesOf(none)).toEqual([]);
    expect(await reach(none)).toBe(null);
  });

  it("a card's tables without a card migrate; a purged card and an id never created stay as they are", async () => {
    // Before B10 a wake made the tables of any id: such a DO holds only schema_version 1 and empty tables.
    const empty = env.ARTIFACT.get(env.ARTIFACT.idFromName("m1z900000001"));
    const tablesOnly = {
      ...E,
      tables: {
        ...Object.fromEntries(Object.keys(E.tables).map((t) => [t, []])),
        meta: [{ k: "schema_version", v: "1" }],
      },
    };
    await seedStorage(empty, tablesOnly);
    const woke = await dumpOf(empty);
    expect(versionOf(woke)).toBe(NOW);
    expect(woke.tables["edges"]).toEqual([]);
    expect(view(woke)).toEqual(tablesOnly);
    // Purged: only the `gone` mark; it never migrates.
    const gone = env.ARTIFACT.get(env.ARTIFACT.idFromName("m1z900000002"));
    const purged: StorageDump = {
      schema: E.schema.filter((s) => s.name === "meta"),
      tables: { meta: [{ k: "gone", v: "1" }] },
      alarm: null,
      kv: [],
    };
    await seedStorage(gone, purged);
    expect(
      await artifactStub(env.ARTIFACT, "m1z900000002" as ArtifactId).getMeta({ kind: "member", email: AUTHOR }),
    ).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await dumpOf(gone)).toEqual(purged);
    // Never created: no table at all (B10), before and after a read.
    const blank = artifactStub(env.ARTIFACT, "m1z900000003" as ArtifactId);
    expect(await blank.vouch(owner, B)).toEqual({ ok: false, error: "not_found" });
    expect((await dumpOf(env.ARTIFACT.get(env.ARTIFACT.idFromName("m1z900000003")))).schema).toEqual([]);
  });
});
