// A storage migration under rehearsal (DEV 5; decision 124 Q6: MG1, MG2 and MG3, each its own
// release after the refactor release). An item says which release it migrates from, which migration entries it adds
// and how its rows look to that release. Two rehearsals read it:
// - offline: test/migrate/vitest.config.ts runs every storage compat file of test/do/ under the item's lists, and
//   reads each storage dump through `release`, so every answer and every dump must equal the frozen goldens;
// - local workerd: scripts/test/migrate-rehearse.ts compares the old build's rows with the new build's rows seen
//   through `release`.
// This module stays pure (no workerd import), because the script loads it in Node.

import type { StorageDump } from "../do/compat-support.ts";

/** The migration lists of both Durable Object classes (src/do/schema.ts). */
export type Lists = { readonly artifact: readonly string[]; readonly space: readonly string[] };

export type Kind = keyof Lists;

export type Item = {
  /** One line: what the item changes in storage. */
  readonly about: string;
  /** The list lengths of the release the item migrates from: the schema_version its DOs hold. */
  readonly from: { readonly [K in Kind]: number };
  /** The entries the item appends to each list, as src/do/schema.ts holds them (or will). */
  readonly entries: Lists;
  /**
   * A dump of a migrated DO as the release holds the same rows: the exact undo of what the entries do (a new table
   * goes, a moved value goes back to its old place, schema_version goes back). A dump the item does not touch comes
   * back equal. Pure: it never changes its argument.
   */
  release(dump: StorageDump): StorageDump;
};

/**
 * The lists the code runs with the item. While src does not hold the entries yet, they are appended to the code's
 * lists; once it does (the item's own branch), the code's lists are used as they are. Either way the shipped prefix
 * must stay exactly as it is (migrations only append, src/do/schema.ts).
 */
export function listsFor(item: Item, code: Lists): Lists {
  const one = (kind: Kind): readonly string[] => {
    const have = code[kind];
    const from = item.from[kind];
    const add = item.entries[kind];
    if (have.length === from) return [...have, ...add];
    const tail = have.slice(from);
    if (have.length === from + add.length && tail.every((e, i) => e === add[i])) return have;
    throw new Error(
      `the ${kind} list of this code has ${have.length} entries; the item migrates from ${from} and adds ${add.length} that src does not hold as they are`,
    );
  };
  return { artifact: one("artifact"), space: one("space") };
}

/** Which class a dump is from: an Artifact DO has `docs` (a purged one keeps only the `gone` mark), a Space DO `artifacts`. */
export function kindOf(dump: StorageDump): Kind | null {
  if ("docs" in dump.tables) return "artifact";
  if ("artifacts" in dump.tables) return "space";
  if ((dump.tables["meta"] ?? []).some((r) => r["k"] === "gone")) return "artifact";
  return null;
}

/** The stored schema_version, or null before the first migration. */
export function versionOf(dump: StorageDump): number | null {
  const v = (dump.tables["meta"] ?? []).find((r) => r["k"] === "schema_version")?.["v"];
  return typeof v === "string" ? Number(v) : null;
}

/** The same dump with schema_version set to `v` (a copy). */
function withVersion(dump: StorageDump, v: number): StorageDump {
  const meta = (dump.tables["meta"] ?? []).map((r) => (r["k"] === "schema_version" ? { ...r, v: String(v) } : r));
  return { ...dump, tables: { ...dump.tables, meta } };
}

/**
 * The release view of an item that adds entries without touching a row: a DO the item migrated holds
 * `from + entries` as its version, and only that number goes back. Every other dump comes back as it is.
 */
export function versionOnly(from: Item["from"], entries: Lists): Item["release"] {
  return (dump) => {
    const kind = kindOf(dump);
    if (kind === null || entries[kind].length === 0) return dump;
    return versionOf(dump) === from[kind] + entries[kind].length ? withVersion(dump, from[kind]) : dump;
  };
}
