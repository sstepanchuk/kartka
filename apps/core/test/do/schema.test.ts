import { newArtifactId, newRevision } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { artifactStub } from "../../src/contracts/stubs.ts";
import { ArtifactDO } from "../../src/do/artifact/index.ts";
import {
  ARTIFACT_META,
  ARTIFACT_MIGRATIONS,
  ARTIFACT_TABLES,
  SPACE_MIGRATIONS,
  SPACE_TABLES,
  migrate,
  type MigratableStorage,
} from "../../src/do/schema.ts";
import { SpaceDO } from "../../src/do/space/index.ts";
import { AUTHOR, manifest } from "./artifact/support.ts";

type Table = { name: string; sql: string };

// workerd keeps its own _cf_* tables in the same database.
function userTables(storage: DurableObjectStorage): Table[] {
  return storage.sql
    .exec<Table>(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name",
    )
    .toArray();
}

/** A created card's DO: only create() makes an Artifact DO's tables (item B10). */
async function createdCard(): Promise<DurableObjectStub> {
  const id = newArtifactId();
  const r = await artifactStub(env.ARTIFACT, id).create({
    id,
    title: "Schema",
    author: AUTHOR,
    rev: newRevision(1),
    manifest: manifest(),
  });
  if (!r.ok) throw new Error(r.error);
  return env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
}

describe("schema", () => {
  it("ArtifactDO's tables, once created, are the 5.2 schema, every table WITHOUT ROWID, no indexes", async () => {
    const stub = await createdCard();
    await runInDurableObject(stub, (instance, state) => {
      expect(instance).toBeInstanceOf(ArtifactDO);
      const tables = userTables(state.storage);
      expect(tables.map((t) => t.name)).toEqual([...ARTIFACT_TABLES]);
      for (const t of tables) expect(t.sql).toMatch(/WITHOUT ROWID$/);
      // No secondary indexes (one change = one row written).
      const indexes = state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
        .toArray();
      expect(indexes).toEqual([]);
    });
  });

  it("SpaceDO starts with the 5.3 schema plus meta, every table WITHOUT ROWID", async () => {
    const stub = env.SPACE.get(env.SPACE.idFromName("owner@example.com"));
    await runInDurableObject(stub, (instance, state) => {
      expect(instance).toBeInstanceOf(SpaceDO);
      const tables = userTables(state.storage);
      expect(tables.map((t) => t.name)).toEqual([...SPACE_TABLES]);
      for (const t of tables) expect(t.sql).toMatch(/WITHOUT ROWID$/);
    });
  });
});

// Counts rows written by every statement the runner executes (cursors must be consumed to settle the count).
function counting(storage: DurableObjectStorage): { s: MigratableStorage; written: () => number } {
  const cursors: SqlStorageCursor<Record<string, SqlStorageValue>>[] = [];
  const sql = new Proxy(storage.sql, {
    get(target, prop) {
      if (prop !== "exec") return Reflect.get(target, prop, target);
      return (query: string, ...bindings: unknown[]) => {
        const c = target.exec(query, ...bindings);
        cursors.push(c);
        return c;
      };
    },
  });
  const s: MigratableStorage = { sql, transactionSync: (fn) => storage.transactionSync(fn) };
  return {
    s,
    written: () => cursors.reduce((n, c) => (c.toArray(), n + c.rowsWritten), 0),
  };
}

function version(storage: DurableObjectStorage): string | undefined {
  return storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = ?", ARTIFACT_META.schemaVersion).toArray()[0]?.v;
}

function hasTable(storage: DurableObjectStorage, name: string): boolean {
  return storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray().length > 0;
}

describe("migrate", () => {
  it("create() brings a never-created Artifact DO to the latest version (its wake made no table, item B10)", async () => {
    const stub = await createdCard();
    await runInDurableObject(stub, (_i, state) => {
      expect(version(state.storage)).toBe(String(ARTIFACT_MIGRATIONS.length));
      expect(hasTable(state.storage, "docs")).toBe(true);
      // Gone from v1: MCP retries use write marks in docs.w, members are added by email.
      for (const t of ["idem", "invites"]) expect(hasTable(state.storage, t), t).toBe(false);
    });
  });

  it("the DO constructor brings a fresh Space DO to the latest version", async () => {
    const stub = env.SPACE.get(env.SPACE.idFromName("someone@example.com"));
    await runInDurableObject(stub, (_i, state) => {
      expect(version(state.storage)).toBe(String(SPACE_MIGRATIONS.length));
    });
  });

  it("writes nothing when up to date", async () => {
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName("uptodate0001"));
    await runInDurableObject(stub, (_i, state) => {
      migrate(state.storage, ARTIFACT_MIGRATIONS);
      const { s, written } = counting(state.storage);
      expect(migrate(s, ARTIFACT_MIGRATIONS)).toBe(ARTIFACT_MIGRATIONS.length);
      expect(written()).toBe(0);
    });
  });

  it("applies only pending migrations, in order", async () => {
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName("pending00001"));
    await runInDurableObject(stub, (_i, state) => {
      const next = [...ARTIFACT_MIGRATIONS, "CREATE TABLE extra (k TEXT PRIMARY KEY) WITHOUT ROWID;"];
      expect(migrate(state.storage, next)).toBe(next.length);
      expect(hasTable(state.storage, "extra")).toBe(true);
      expect(version(state.storage)).toBe(String(next.length));
      // Running the same list again is a no-op (the v2 DDL has no IF NOT EXISTS and would fail if rerun).
      expect(migrate(state.storage, next)).toBe(next.length);
    });
  });

  it("rolls a failing migration back whole and keeps the old version", async () => {
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName("failing00001"));
    await runInDurableObject(stub, (_i, state) => {
      migrate(state.storage, ARTIFACT_MIGRATIONS);
      const bad = [
        ...ARTIFACT_MIGRATIONS,
        "CREATE TABLE half (k TEXT PRIMARY KEY) WITHOUT ROWID; INSERT INTO no_such_table VALUES (1);",
      ];
      expect(() => migrate(state.storage, bad)).toThrow();
      expect(hasTable(state.storage, "half")).toBe(false);
      expect(version(state.storage)).toBe(String(ARTIFACT_MIGRATIONS.length));
    });
  });

  it("refuses a stored version newer than the code", async () => {
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName("newer0000001"));
    await runInDurableObject(stub, (_i, state) => {
      migrate(state.storage, ARTIFACT_MIGRATIONS);
      state.storage.sql.exec("UPDATE meta SET v = '99' WHERE k = 'schema_version'");
      expect(() => migrate(state.storage, ARTIFACT_MIGRATIONS)).toThrow(/newer/);
    });
  });
});
