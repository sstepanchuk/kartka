// Cards back in the rows of the release before MG1 (items/mg1.ts `release`, the exact undo), planted raw, so their
// next wake runs MG1 on them (decision 125). The follow transcripts of test/sockets/golden run on such cards too: the
// plan's extra rehearsal of MG1 (a link root and an owner root on migrated cards).
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { dumpOf, seedStorage } from "../do/compat-support.ts";
import { whenSpaceSynced } from "../support/sync.ts";
import { versionOf } from "./item.ts";
import mg1 from "./items/mg1.ts";

export async function inReleaseLayout(...ids: string[]): Promise<void> {
  await whenSpaceSynced(...ids);
  for (const id of ids) {
    const stub = env.ARTIFACT.get(env.ARTIFACT.idFromName(id));
    const old = mg1.release(await dumpOf(stub));
    if (versionOf(old) !== mg1.from.artifact) throw new Error(`${id}: not at the release's version after the view`);
    await runInDurableObject(stub, async (_i, st: DurableObjectState) => {
      await st.storage.deleteAll();
    });
    // seedStorage evicts the instance: the next call wakes the current code on the old rows.
    await seedStorage(stub, old);
  }
}
