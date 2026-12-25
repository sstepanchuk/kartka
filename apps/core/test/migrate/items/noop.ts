// The no-op item: one entry per class that runs and changes no row, so only schema_version goes up. It proves the
// rehearsal itself: offline, every storage compat golden stays equal under it; in local workerd, the old build reads
// the new build's rows and then refuses them. It is never shipped: only a throwaway branch puts it into
// src/do/schema.ts. It migrates from whatever this code ships, so it stays valid when MG1-MG3 add entries.
import { ARTIFACT_MIGRATIONS, SPACE_MIGRATIONS } from "../../../src/do/schema.ts";
import { versionOnly, type Item } from "../item.ts";

/** The entry. Its exact text is how a throwaway branch's src/do/schema.ts is recognised (see `before`). */
const NOOP = "-- rehearsal no-op: schema_version goes up, no row changes\nSELECT 1;";

/** The list length before the no-op: a list ends with it only on the throwaway branch. Read when this module loads. */
const before = (list: readonly string[]): number => (list.at(-1) === NOOP ? list.length - 1 : list.length);

const from = { artifact: before(ARTIFACT_MIGRATIONS), space: before(SPACE_MIGRATIONS) };
const entries = { artifact: [NOOP], space: [NOOP] };

const noop: Item = {
  about: "no-op: schema_version + 1 in both classes, no row changes",
  from,
  entries,
  release: versionOnly(from, entries),
};

export default noop;
