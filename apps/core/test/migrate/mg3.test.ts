// MG3 (decision 127) on the storage of the release before it. mg3/seed.json is what that release (MG2's, Artifact
// schema 3) wrote, read and did in mg3/world.ts (made by mg3/seed.make.ts on it; scripts/test/migrate-rehearse.ts
// --offline checks it again on a fresh worktree of the release). Here the current code wakes on those rows: each DO runs
// the migration once, its `files` table is rebuilt with NOT NULL on every column and holds the same rows, value for
// value, the files read, page, count and forget as the release did them, every dump seen through the release view
// equals the release's own, and the release's lists refuse each migrated DO. Then the rows that no writer made, a NULL
// in each column, and the DOs without a card's rows.
import type { ArtifactId, FileId } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { LinkRow, MemberRow } from "../../src/contracts/artifact-rpc.ts";
import { artifactStub } from "../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import { ARTIFACT_MIGRATIONS, migrate } from "../../src/do/schema.ts";
import { dumpOf, installRandom, seedStorage, type StorageDump } from "../do/compat-support.ts";
import { versionOf } from "./item.ts";
import mg3, { FILES_V4_DDL, MG3_ENTRY } from "./items/mg3.ts";
import { releaseBefore } from "./landed.ts";
import SEED_TEXT from "./mg3/seed.json?raw";
import {
  AUTHOR,
  ID,
  KEYS,
  MANY,
  NULL_ID,
  T0,
  actAll,
  at,
  dumpAll,
  nullAll,
  nullRows,
  readAll,
  type Handles,
} from "./mg3/world.ts";

type Seed = {
  seed: Record<string, StorageDump>;
  reads: Record<string, unknown>;
  acts: Record<string, unknown>;
  afterActs: Record<string, StorageDump>;
  nulls: Record<string, unknown>;
};

/** The seed with the Space DOs' hex ids of this namespace where seed.make.ts named them. */
const SEED = JSON.parse(
  SEED_TEXT.replace(/<space:([^>]+)>/g, (_m, email: string) => env.SPACE.idFromName(email).toString()),
) as Seed;

/** The schema version every DO with tables wakes at: the code's, MG3 and every item after it. */
const NOW = ARTIFACT_MIGRATIONS.length;

const rawOf = (key: string): DurableObjectStub => {
  const [kind, name = ""] = key.split(" ");
  return kind === "artifact"
    ? env.ARTIFACT.get(env.ARTIFACT.idFromName(name))
    : env.SPACE.get(env.SPACE.idFromName(name));
};
const view = (d: StorageDump): StorageDump => releaseBefore(mg3, d);
const release = (all: Record<string, StorageDump>): Record<string, StorageDump> =>
  Object.fromEntries(Object.entries(all).map(([k, d]) => [k, view(d)]));
const ddlOf = (d: StorageDump, table: string): string | null | undefined =>
  d.schema.find((s) => s.type === "table" && s.name === table)?.sql;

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
      mia: link("M", "Mia"),
    },
  };
}

/** The value MG3 gives a NULL of each column (items/mg3.ts): the reader's own meaning of it. */
const FILL = { name: "", type: "", size: 0, by: "", at: 0 } as const;
const FILE_KEYS = "at,by,id,name,size,type";

/** `v` with every file row's NULLs filled as MG3 fills them (a file row: exactly the six columns). */
function filled(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(filled);
  if (v === null || typeof v !== "object") return v;
  const o = v as Record<string, unknown>;
  if (Object.keys(o).sort().join(",") === FILE_KEYS) {
    const out = { ...o };
    for (const [k, f] of Object.entries(FILL)) if (out[k] === null) out[k] = f;
    return out;
  }
  return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, filled(x)]));
}

beforeAll(() => installRandom());
afterAll(() => {
  vi.restoreAllMocks();
  ArtifactDO.clock = () => Date.now();
});

describe("MG3 on the storage of the release before it", () => {
  it("the item's entry is src's v4, and it migrates from MG2's release", () => {
    expect(NOW).toBeGreaterThanOrEqual(4);
    expect(ARTIFACT_MIGRATIONS[3]).toBe(MG3_ENTRY);
    expect(mg3.from).toEqual({ artifact: 3, space: 3 });
    for (const key of KEYS) expect(versionOf(SEED.seed[key]!), key).toBe(3);
    expect(SEED.seed[`artifact ${ID.M}`]!.tables["files"]).toHaveLength(MANY);
    expect(SEED.seed[`artifact ${ID.E}`]!.tables["files"]).toEqual([]);
  });

  it("each DO migrates once at its wake; the rows, the reads, the writes and every dump equal the release's", async () => {
    for (const key of KEYS) await seedStorage(rawOf(key), SEED.seed[key]!);
    // The wake: each Artifact DO is at the code's schema; `files` is the NOT NULL table and holds the same rows.
    const woke = await dumpAll();
    for (const key of KEYS) {
      const before = SEED.seed[key]!;
      const now = woke[key]!;
      if (key.startsWith("space")) {
        expect(now, key).toEqual(before);
        continue;
      }
      expect(versionOf(now), key).toBe(NOW);
      expect(ddlOf(now, "files"), key).toBe(FILES_V4_DDL);
      expect(now.tables["files"], key).toEqual(before.tables["files"]);
      // No other table and no other schema entry changed (no index of `files` to make again).
      expect(
        now.schema.filter((s) => s.name !== "files"),
        key,
      ).toEqual(before.schema.filter((s) => s.name !== "files"));
      expect(
        now.schema.filter((s) => s.tbl_name === "files"),
        key,
      ).toHaveLength(1);
      expect(view(now), key).toEqual(before);
    }

    const h = handles();
    expect(await readAll(h)).toEqual(SEED.reads);
    // The release's reads wrote nothing (seed.make.ts checked it); the current code's write nothing either.
    expect(release(await dumpAll())).toEqual(SEED.seed);
    expect(await actAll(h)).toEqual(SEED.acts);
    expect(release(await dumpAll())).toEqual(SEED.afterActs);
    // A second wake runs nothing: the version stays, the rows stay.
    for (const key of KEYS.filter((k) => k.startsWith("artifact"))) {
      const before = await dumpOf(rawOf(key));
      expect(await runInDurableObject(rawOf(key), (_i, st) => migrate(st.storage, ARTIFACT_MIGRATIONS)), key).toBe(NOW);
      expect(await dumpOf(rawOf(key)), key).toEqual(before);
    }
  });

  it("the release's list refuses every migrated DO and changes nothing: no rollback past MG3", async () => {
    for (const key of KEYS.filter((k) => k.startsWith("artifact"))) {
      const before = await dumpOf(rawOf(key));
      const run = runInDurableObject(rawOf(key), (_i, st) => migrate(st.storage, ARTIFACT_MIGRATIONS.slice(0, 3)));
      await expect(run, key).rejects.toThrow(`schema_version ${NOW} is newer than this code (3)`);
      expect(await dumpOf(rawOf(key)), key).toEqual(before);
    }
  });
});

describe("MG3 on rows that no writer made", () => {
  const F = SEED.seed[`artifact ${ID.F}`]!;

  it("a NULL in any column moves as the value the readers gave it; the reads and writes answer as the release's, filled", async () => {
    const now = await nullAll(F);
    const was = SEED.nulls;
    expect(Object.keys(now)).toEqual(Object.keys(was));
    // Every read and write but two answers as the release did, with each NULL as its filled value.
    const same = Object.keys(was).filter((k) => k !== "files by 2" && k !== "day 0");
    for (const k of same) expect(now[k], k).toEqual(filled(was[k]));
    // The release could not page past a row whose `at` was NULL (a page's `after.at` is a number): it refused the
    // next page. Its `at` is 0 now, so the walk goes on to the end, through the same rows in the same order.
    const all = (filled(was["files"]) as { files: unknown[]; rev: string }[])[0]!;
    const pages: unknown[] = [];
    for (let i = 0; i <= all.files.length; i += 2)
      pages.push({ ok: true, files: all.files.slice(i, i + 2), rev: all.rev });
    expect(filled(was["files by 2"])).toEqual([pages[0], { ok: false, error: "invalid" }]);
    expect(now["files by 2"]).toEqual(pages);
    // Day 0 (1970-01-01, a day no budget of a card loads: its clock is now) now holds the two rows whose `at` was NULL.
    expect(was["day 0"]).toEqual({ files: 0, bytes: 0 });
    expect(now["day 0"]).toEqual({ files: 2, bytes: 100 });
    // SQLite itself refuses a NULL id, in both layouts.
    expect(now["insert with a NULL id"]).toMatch(/^NOT NULL constraint failed: files\.id/);
  });

  it("the migrated rows hold each filled value, and the table refuses a NULL in every column", async () => {
    const d = await dumpOf(env.ARTIFACT.get(env.ARTIFACT.idFromName(NULL_ID)));
    expect(versionOf(d)).toBe(NOW);
    expect(ddlOf(d, "files")).toBe(FILES_V4_DDL);
    const rows = Object.fromEntries((d.tables["files"] ?? []).map((r) => [r["id"], r]));
    expect(rows[nullRows()[5]!["id"] as string]).toEqual({ id: nullRows()[5]!["id"], ...FILL });
    for (const col of ["id", "name", "type", "size", "by", "at"]) {
      const err = await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(NULL_ID)), (_i, st) => {
        const row: Record<string, unknown> = {
          id: `fnull${col}`.padEnd(16, "0"),
          name: "n",
          type: "t",
          size: 1,
          by: "b",
          at: 1,
        };
        row[col] = null;
        try {
          st.storage.sql.exec(
            "INSERT INTO files (id, name, type, size, by, at) VALUES (?, ?, ?, ?, ?, ?)",
            ...(["id", "name", "type", "size", "by", "at"].map((c) => row[c]) as SqlStorageValue[]),
          );
          return "stored";
        } catch (e) {
          return String(e instanceof Error ? e.message : e);
        }
      });
      expect(err, col).toMatch(new RegExp(`^NOT NULL constraint failed: files\\.${col}`));
    }
  });

  it("a card's tables without a card migrate; a purged card and an id never created stay as they are", async () => {
    // Before B10 a wake made the tables of any id: such a DO holds only schema_version and empty tables.
    const empty = env.ARTIFACT.get(env.ARTIFACT.idFromName("m3z900000001"));
    const tablesOnly = {
      ...F,
      tables: {
        ...Object.fromEntries(Object.keys(F.tables).map((t) => [t, []])),
        meta: [{ k: "schema_version", v: "3" }],
      },
    };
    await seedStorage(empty, tablesOnly);
    const woke = await dumpOf(empty);
    expect(versionOf(woke)).toBe(NOW);
    expect(ddlOf(woke, "files")).toBe(FILES_V4_DDL);
    expect(woke.tables["files"]).toEqual([]);
    expect(view(woke)).toEqual(tablesOnly);
    // Purged: only the `gone` mark; it never migrates.
    const gone = env.ARTIFACT.get(env.ARTIFACT.idFromName("m3z900000002"));
    const purged: StorageDump = {
      schema: F.schema.filter((s) => s.name === "meta"),
      tables: { meta: [{ k: "gone", v: "1" }] },
      alarm: null,
      kv: [],
    };
    await seedStorage(gone, purged);
    at(T0, "purged");
    const member = { kind: "member", email: AUTHOR } as const;
    const page = { limit: 1 };
    expect(await artifactStub(env.ARTIFACT, "m3z900000002" as ArtifactId).listFiles(member, page)).toEqual({
      ok: false,
      error: "not_found",
    });
    expect(await dumpOf(gone)).toEqual(purged);
    // Never created: no table at all (B10), before and after a read.
    const never = artifactStub(env.ARTIFACT, "m3z900000003" as ArtifactId);
    expect(await never.getFile(member, "f000000000000001" as FileId)).toEqual({ ok: false, error: "not_found" });
    expect((await dumpOf(env.ARTIFACT.get(env.ARTIFACT.idFromName("m3z900000003")))).schema).toEqual([]);
  });
});
