// Shared test support (CODEMAP 8): waits for an artifact's background Space calls (decision 81). The ArtifactDO
// chains every Space update on `spaceChain` and hands it to waitUntil, so kartka_list can lag a publish, trash,
// restore or member change. This is the one place that reads the private field: a rename in the DO changes only here.

import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ArtifactDO } from "../../src/do/artifact/index.ts";

/** Resolves when the DO of `id` has no Space work left, including work chained while it waited. */
export async function whenSpaceSynced(...ids: string[]): Promise<void> {
  for (const id of ids) {
    await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), async (instance: ArtifactDO) => {
      let chain: Promise<void>;
      do {
        chain = instance["spaceChain"];
        await chain;
      } while (chain !== instance["spaceChain"]);
    });
  }
}
