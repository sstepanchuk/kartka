// `pnpm check` (DEV 2): the whole gate, in order, one build: Biome (`biome ci`: the format, the lint and the assist
// rules of biome.jsonc, read-only, a warning fails; item B29), configure, build (the size pins included), typecheck,
// test, the ratchets. Every package lane ends with it green, and CI runs it on every push. It stops at the first step
// that fails and prints the time of each. `pnpm format` writes what the Biome step asks for.
//
// Not in it, on purpose: `pnpm sameness` (a rewrite may change hashes; the coordinator reads that report) and the nav
// probe (`pnpm probe`, a real browser).

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runMain, UserError } from "./lib/cli.ts";

const REPO = fileURLToPath(new URL("../", import.meta.url));

/** The steps: a name and a command line from the repository root. Biome first: it takes a second and needs no build. */
export const STEPS: readonly (readonly [string, readonly string[]])[] = [
  ["biome", ["pnpm", "exec", "biome", "ci", "--error-on-warnings"]],
  ["configure", [process.execPath, "scripts/configure.ts"]],
  ["build", [process.execPath, "scripts/build/build.ts"]],
  ["typecheck", ["pnpm", "-r", "run", "typecheck"]],
  ["test", ["pnpm", "-r", "--parallel", "--no-bail", "run", "test"]],
  ["ratchet", [process.execPath, "scripts/ratchet/ratchet.ts"]],
];

function main(argv: readonly string[]): number {
  if (argv.length > 0) throw new UserError(`takes no arguments (got ${argv.length})`);
  const times: string[] = [];
  const started = Date.now();
  for (const [name, [cmd, ...args]] of STEPS) {
    const t = Date.now();
    console.log(`\ncheck: ${name}`);
    const r = spawnSync(cmd!, args, { cwd: REPO, stdio: "inherit" });
    times.push(`${name} ${((Date.now() - t) / 1000).toFixed(1)} s`);
    if (r.status !== 0) {
      console.error(`\ncheck: ${name} failed (exit ${r.status ?? r.signal}); ${times.join(", ")}`);
      return 1;
    }
  }
  console.log(`\ncheck: all green in ${((Date.now() - started) / 1000).toFixed(1)} s (${times.join(", ")})`);
  return 0;
}

runMain(import.meta, "check", main);
