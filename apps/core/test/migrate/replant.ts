// Cards back in the rows of the release before the landed migrations (landed.ts `goldenView`: each landed item's exact
// undo, MG1, MG2 and MG3), planted raw, so their next wake runs every landed migration on them (decisions 125-127). The
// follow transcripts of test/sockets/golden run on such cards too: the plan's extra rehearsal of MG1 (a link root and
// an owner root on migrated cards).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { dumpOf, seedStorage } from "../do/compat-support.ts";
import { whenSpaceSynced } from "../support/sync.ts";
import { versionOf } from "./item.ts";
import { GOLDEN_FROM, goldenView } from "./landed.ts";

export async function inReleaseLayout(...ids: string[]): Promise<void> {
  await whenSpaceSynced(...ids);
  for (const id of ids) {
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
    const old = goldenView(await dumpOf(stub));
    if (versionOf(old) !== GOLDEN_FROM.artifact) throw new Error(`${id}: not at the release's version after the view`);
    await runInDurableObject(stub, async (_i, st: DurableObjectState) => {
      await st.storage.deleteAll();
    });
    // seedStorage evicts the instance: the next call wakes the current code on the old rows.
    await seedStorage(stub, old);
  }
}
