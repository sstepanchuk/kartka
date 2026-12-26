// The storage migrations that src holds since the frozen storage goldens (test/do/compat-golden/, compat-seed.json):
// they pin the rows of release r-2026-12-25 (Artifact schema 1, Space schema 3). The storage compat files read every
// dump through `goldenView` (compat-support.ts goldenDumpOf), so the goldens stay that release's rows byte for byte,
// and each later layout must give them back through its item's exact undo. Oldest first; append an item when its
// entry lands in src/do/schema.ts.
import type { StorageDump } from "../do/compat-support.ts";
import type { Item } from "./item.ts";
import mg1 from "./items/mg1.ts";
import mg2 from "./items/mg2.ts";
import mg3 from "./items/mg3.ts";

const LANDED: readonly [Item, ...Item[]] = [mg1, mg2, mg3];

/** The list lengths that the goldens' release ships: the schema_version its DOs hold (the oldest item's `from`). */
export const GOLDEN_FROM: Item["from"] = LANDED[0].from;

/**
 * A dump as the release before `item` holds the same rows: the undo of every item that landed after it, newest
 * first, then its own. So an item's seed (test/migrate/<item>/) still compares once later items have landed.
 */
export function releaseBefore(item: Item, dump: StorageDump): StorageDump {
  const at = LANDED.indexOf(item);
  if (at < 0) throw new Error(`landed: ${item.about} has not landed`);
  return LANDED.slice(at).reduceRight((d, i) => i.release(d), dump);
}

/** A dump as the goldens' release holds the same rows: each landed item's undo, newest first. */
export function goldenView(dump: StorageDump): StorageDump {
  return releaseBefore(LANDED[0], dump);
}
