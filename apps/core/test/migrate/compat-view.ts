// test/do/compat-support.ts as the release sees a migrated DO: in an offline rehearsal run, the storage compat files
// of test/do/ import this module in its place (vitest.config.ts here). Every dump they take goes through the item's
// release view, so a dump holds exactly what the release would hold, and the frozen goldens apply byte for byte.
import type { StorageDump } from "../do/compat-support.ts";
import { dumpOf as rawDumpOf } from "../do/compat-support.ts";
import { activeItem } from "./active.ts";

export * from "../do/compat-support.ts";

export async function dumpOf(stub: DurableObjectStub): Promise<StorageDump> {
  return activeItem().release(await rawDumpOf(stub));
}
