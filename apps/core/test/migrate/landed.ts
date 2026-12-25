// The storage migrations that src holds since the frozen storage goldens (test/do/compat-golden/, compat-seed.json):
// they pin the rows of release r-2026-12-25 (Artifact schema 1, Space schema 3). The storage compat files read every
// dump through `goldenView` (compat-support.ts goldenDumpOf), so the goldens stay that release's rows byte for byte,
// and each later layout must give them back through its item's exact undo. Oldest first; append an item when its
// entry lands in src/do/schema.ts.
import type { StorageDump } from "../do/compat-support.ts";
import type { Item } from "./item.ts";
import mg1 from "./items/mg1.ts";

const LANDED: readonly [Item, ...Item[]] = [mg1];

/** The list lengths that the goldens' release ships: the schema_version its DOs hold (the oldest item's `from`). */
export const GOLDEN_FROM: Item["from"] = LANDED[0].from;

/** A dump as the goldens' release holds the same rows: each landed item's undo, newest first. */
export function goldenView(dump: StorageDump): StorageDump {
  return LANDED.reduceRight((d, item) => item.release(d), dump);
}
