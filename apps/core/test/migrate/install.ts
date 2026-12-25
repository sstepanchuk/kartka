// Runs a given migration list in the Durable Objects of a test run. Both constructors call `migrate(storage,
// ARTIFACT_MIGRATIONS | SPACE_MIGRATIONS)` at each wake, and the DOs of a test run share this isolate's modules
// (as the static `ArtifactDO.clock` seam does), so the lists are changed in place: the next wake of any DO runs the
// given list. Test code only; src has no seam for it.

import { ARTIFACT_MIGRATIONS, SPACE_MIGRATIONS } from "../../src/do/schema.ts";
import type { Lists } from "./item.ts";

/** The lists this code ships, copied when this module loads (before any install). */
export const SHIPPED: Lists = { artifact: [...ARTIFACT_MIGRATIONS], space: [...SPACE_MIGRATIONS] };

const LIVE = { artifact: ARTIFACT_MIGRATIONS as string[], space: SPACE_MIGRATIONS as string[] };

/**
 * Makes every DO run `lists` from its next wake (a DO already awake keeps the schema it opened). The lists must keep
 * the shipped entries as they are and may only add after them. Returns the undo, which puts the shipped lists back:
 * a DO that woke on the longer lists then refuses to open (migrate() throws on a newer schema_version).
 */
export function install(lists: Lists): () => void {
  for (const kind of ["artifact", "space"] as const) {
    const shipped = SHIPPED[kind];
    const given = lists[kind];
    if (given.length < shipped.length || shipped.some((e, i) => given[i] !== e)) {
      throw new Error(
        `install: the ${kind} list must keep the ${shipped.length} shipped entries as they are and only add after them`,
      );
    }
  }
  LIVE.artifact.splice(0, LIVE.artifact.length, ...lists.artifact);
  LIVE.space.splice(0, LIVE.space.length, ...lists.space);
  return () => {
    LIVE.artifact.splice(0, LIVE.artifact.length, ...SHIPPED.artifact);
    LIVE.space.splice(0, LIVE.space.length, ...SHIPPED.space);
  };
}
