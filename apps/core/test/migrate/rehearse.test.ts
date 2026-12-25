// The migration rehearsal harness proves itself on every check run (CODEMAP 8, the offline rehearsal): the no-op item
// on the frozen seed of P0.4. Each DO wakes on the item's lists and reaches their version, the release view gives
// the seed back, a purged DO never migrates, and the release's lists (the item's `from`) refuse each migrated DO, as
// the previous release would. It holds both while src lacks the item and once src holds it (the throwaway proof
// branch of scripts/test/migrate-rehearse.ts). The full rehearsal (every storage compat golden under an item) is
// test/migrate/vitest.config.ts; the refusal by a real old build at its wake is scripts/test/migrate-rehearse.ts.
import { newRevision, type ArtifactId } from "@kartka/proto/ids";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, it } from "vitest";
import { artifactStub } from "../../src/contracts/stubs.ts";
import { ARTIFACT_MIGRATIONS, SPACE_MIGRATIONS, migrate } from "../../src/do/schema.ts";
import { manifest } from "../do/artifact/support.ts";
import { loadSeed, plant, stubOfKey } from "../do/compat-seed.ts";
import { dumpOf, type StorageDump } from "../do/compat-support.ts";
import { chooseItem } from "./active.ts";
import { goldenDumpOf as releaseDumpOf } from "./compat-view.ts";
import { SHIPPED, install } from "./install.ts";
import { kindOf, listsFor, versionOf, type Item, type Kind } from "./item.ts";
import { GOLDEN_FROM } from "./landed.ts";
import noop from "./items/noop.ts";

const L = "h";
const SEED = loadSeed(L);
const KEYS = Object.keys(SEED.dumps).sort();
const LISTS = listsFor(noop, SHIPPED);
/** The lists of the release the item migrates from: what an old build runs. */
const RELEASE = { artifact: LISTS.artifact.slice(0, noop.from.artifact), space: LISTS.space.slice(0, noop.from.space) };

// The dumps the storage compat files take in an offline rehearsal (compat-view.ts) go through this item's view.
chooseItem(noop);
let undo: (() => void) | null = null;
afterAll(() => {
  undo?.();
  chooseItem(null);
});

/** A DO the trash alarm purged: it keeps only the `gone` mark and never migrates. */
const gone = (dump: StorageDump): boolean => (dump.tables["meta"] ?? []).some((r) => r["k"] === "gone");
const MIGRATED = KEYS.filter((k) => !gone(SEED.dumps[k]!));

function classOf(key: string): Kind {
  const kind = kindOf(SEED.dumps[key]!);
  if (kind === null) throw new Error(`no class for ${key}`);
  return kind;
}

describe("the migration rehearsal harness", () => {
  it("the frozen seed holds the goldens' release; the no-op item migrates from what src ships", () => {
    const top = (kind: Kind): number =>
      Math.max(
        ...KEYS.filter((k) => !gone(SEED.dumps[k]!) && kindOf(SEED.dumps[k]!) === kind).map(
          (k) => versionOf(SEED.dumps[k]!) ?? 0,
        ),
      );
    // The seed stays at the goldens' release; a migration that lands in src is undone by its item (landed.ts).
    expect(
      { artifact: top("artifact"), space: top("space") },
      "the frozen seed's newest schema_version per class",
    ).toEqual(GOLDEN_FROM);
    expect(noop.from).toEqual({ artifact: SHIPPED.artifact.length, space: SHIPPED.space.length });
  });

  it("an item's lists: appended while src lacks the entries, the code's once src holds them; never an edit", () => {
    const item = (from: Item["from"], add: readonly string[]): Item => ({
      about: "t",
      from,
      entries: { artifact: add, space: [] },
      release: (d) => d,
    });
    const code = { artifact: ["a"], space: ["s"] };
    expect(listsFor(item({ artifact: 1, space: 1 }, ["b"]), code)).toEqual({ artifact: ["a", "b"], space: ["s"] });
    expect(listsFor(item({ artifact: 1, space: 1 }, ["b"]), { artifact: ["a", "b"], space: ["s"] })).toEqual({
      artifact: ["a", "b"],
      space: ["s"],
    });
    expect(() => listsFor(item({ artifact: 1, space: 1 }, ["b"]), { artifact: ["a", "c"], space: ["s"] })).toThrow(
      /src does not hold/,
    );
    expect(() => listsFor(item({ artifact: 2, space: 1 }, ["b"]), code)).toThrow(/migrates from 2/);
    expect(() => install({ artifact: [], space: SHIPPED.space })).toThrow(
      `keep the ${SHIPPED.artifact.length} shipped`,
    );
    expect(() => install({ artifact: ["changed", ...SHIPPED.artifact.slice(1)], space: SHIPPED.space })).toThrow(
      /as they are/,
    );
    expect(LISTS.artifact).toHaveLength(RELEASE.artifact.length + 1);
    expect(LISTS.space).toHaveLength(RELEASE.space.length + 1);
    expect(LISTS.artifact.slice(0, SHIPPED.artifact.length)).toEqual(SHIPPED.artifact);
  });

  it("the no-op item on the frozen seed: each DO wakes at the item's version, and compat-view's dumps give the seed back", async () => {
    // A DO of the seed at the goldens' release comes back through the no-op's undo and then the landed items' undo.
    await plant(SEED);
    undo = install(LISTS);
    expect(ARTIFACT_MIGRATIONS).toEqual(LISTS.artifact);
    expect(SPACE_MIGRATIONS).toEqual(LISTS.space);
    let same = 0;
    for (const key of KEYS) {
      const kind = classOf(key);
      const before = SEED.dumps[key]!;
      const after = await dumpOf(stubOfKey(key));
      if (gone(before)) {
        expect(after, key).toEqual(before);
        continue;
      }
      expect(versionOf(after), key).toBe(LISTS[kind].length);
      // A DO the seed holds at the goldens' release changes only its version (and the layouts of landed items); older
      // Spaces also gain the release's tables (test/do/compat-read.test.ts pins those).
      if (versionOf(before) !== GOLDEN_FROM[kind]) continue;
      expect(after, key).not.toEqual(before);
      expect(await releaseDumpOf(stubOfKey(key)), key).toEqual(before);
      same++;
    }
    expect(same).toBeGreaterThan(5);
    // A DO that never held anything runs every entry at its create (item B10: a wake alone makes no table), and the
    // view gives the release's schema back.
    const fresh = `${L}f0000000011` as ArtifactId;
    const made = await artifactStub(env.ARTIFACT, fresh).create({
      id: fresh,
      title: "Fresh",
      author: `author@${L}.seed.example`,
      rev: newRevision(1),
      manifest: manifest(),
    });
    expect(made.ok).toBe(true);
    const freshDump = await dumpOf(env.ARTIFACT.get(env.ARTIFACT.idFromName(fresh)));
    expect(versionOf(freshDump)).toBe(LISTS.artifact.length);
    expect(versionOf(noop.release(freshDump))).toBe(RELEASE.artifact.length);
  });

  it("the release's lists refuse every migrated DO, and change nothing (no rollback across a migration)", async () => {
    // In the DO, while it is still open on the item's lists: a wake on the release's lists would run this same call in
    // its constructor, whose rejection nobody can await here (the script sees it at a real old build's wake).
    expect(MIGRATED.length).toBeGreaterThan(5);
    for (const key of MIGRATED) {
      const kind = classOf(key);
      const stub = stubOfKey(key);
      const before = await dumpOf(stub);
      const run = runInDurableObject(stub, (_i, st: DurableObjectState) => migrate(st.storage, RELEASE[kind]));
      await expect(run, key).rejects.toThrow(
        `schema_version ${LISTS[kind].length} is newer than this code (${RELEASE[kind].length})`,
      );
      expect(await dumpOf(stub), key).toEqual(before);
    }
  });
});
