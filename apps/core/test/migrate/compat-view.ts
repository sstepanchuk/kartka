// test/do/compat-support.ts as the release sees a migrated DO: in an offline rehearsal run, the storage compat files
// of test/do/ import this module in its place (vitest.config.ts here). Every dump they take goes through the item's
// release view, so a dump holds exactly what the release would hold, and the frozen goldens apply byte for byte.
import type { StorageDump } from "../do/compat-support.ts";
import { dumpOf } from "../do/compat-support.ts";
import { activeItem } from "./active.ts";
import { goldenView } from "./landed.ts";

export * from "../do/compat-support.ts";

/** The item's undo first, then the landed items' (an item that has landed is undone once: the second finds nothing). */
export async function goldenDumpOf(stub: DurableObjectStub): Promise<StorageDump> {
  return goldenView(activeItem().release(await dumpOf(stub)));
}
