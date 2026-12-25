// Everything the probe takes from outside apps/shell/test/browser, in one file: when a module of the shell, the
// proto package or the Worker moves, only this file changes. The timings are the code's own constants, so a case
// waits as long as the code says, not a number copied here.
//
// Modules written for the browser (their DOM types are not in this tsconfig) are loaded at run time, by path: tsc does
// not read them, and Node only strips their types (none of them touches the DOM when it loads).

import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import { NAV_GATE } from "../../../../../packages/proto/src/pacing.ts";

export { agentCsp, headStart } from "../../../../../packages/proto/src/html.ts";
export {
  NAV_GO_MAX_MS,
  NAV_HIT_MS,
  NAV_POS_IDLE_MS,
  NAV_REVEAL_MAX_MS,
} from "../../../../../packages/proto/src/nav.ts";
export { linksInit } from "../../../src/share/links.ts";
/** The gap after a switch between cards in which a second one waits (packages/proto pacing.ts NAV_GATE). */
export const NAV_GAP_MS = NAV_GATE.gapMs;
export { ACCESS } from "../../../../core/src/generated/deploy.gen.ts";
export { HOST } from "../../../../../packages/site/src/hosts.ts";

/** The repository's root. */
export const REPO = fileURLToPath(new URL("../../../../../", import.meta.url));

const load = async <T>(path: string): Promise<T> => (await import(pathToFileURL(join(REPO, path)).href)) as T;

/** The chrome's timings (apps/shell/src/shell/timing.ts, locale.ts). */
export const { FOLD_MS, LATE_MS, LINE_MIN_MS, LOADER_MS, OFFLINE_MS, ONLINE_MS } = await load<{
  FOLD_MS: number;
  LATE_MS: number;
  LINE_MIN_MS: number;
  LOADER_MS: number;
  OFFLINE_MS: number;
  ONLINE_MS: number;
}>("apps/shell/src/shell/timing.ts");
export const { NOTE_ARM_MS, OPENING_MS } = await load<{ NOTE_ARM_MS: number; OPENING_MS: number }>(
  "apps/shell/src/shell/timing.ts",
);
export const { LOCALE_WAIT_MS } = await load<{ LOCALE_WAIT_MS: number }>("apps/shell/src/shell/locale.ts");
/** The Worker's answer to a request over a rate limit: `Retry-After` in seconds (apps/core/src/contracts/quotas.ts). */
export const { RETRY_AFTER_S } = await load<{ RETRY_AFTER_S: number }>("apps/core/src/contracts/quotas.ts");

// A module that moved, or a constant renamed, would give undefined here and not fail tsc: fail at once instead.
for (const [name, v] of Object.entries({
  FOLD_MS,
  LATE_MS,
  LINE_MIN_MS,
  LOADER_MS,
  OFFLINE_MS,
  ONLINE_MS,
  NOTE_ARM_MS,
  OPENING_MS,
  LOCALE_WAIT_MS,
  RETRY_AFTER_S,
})) {
  if (typeof v !== "number")
    throw new Error(`harness/imports.ts: ${name} is ${String(v)}, not a number: did its module move?`);
}

/**
 * The Worker as `pnpm sameness` bundles it (scripts/sameness.ts): apps/core/src/index.ts for workerd, one ES module.
 * The probe runs that bundle, so it tests what the golden check measures.
 */
export const workerBundle = async (root: string): Promise<string> =>
  (await load<{ workerBundle(root: string): Promise<string> }>("scripts/sameness.ts")).workerBundle(root);
