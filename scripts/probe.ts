// `pnpm probe` (docs/DEV.md 2): the navigation browser probe, apps/shell/test/browser/nav-probe.ts, with its
// environment filled in. It builds first, then runs the probe; it exits with the probe's code. The probe starts its
// browser only through cdp.ts (Browser.launch: headless, a fresh profile under the probe directory, the mock keychain
// and the basic password store, so it never touches a real profile or the system keychain).
//
//   pnpm probe --chrome <binary> [--builds <dir>] [--tags <tag>[,<tag>]] [--fixtures <dir>] [--cases 1,5]
//              [--dir <dir>] [--no-build]
//
// Each flag has its variable, which the flag overrides: --chrome KARTKA_CHROME (a Chromium, such as Chrome for
// Testing; required), --builds KARTKA_PROBE_BUILDS (where the release tags of the version-skew cases are built once
// and kept; without it <dir>/builds, so a temporary --dir builds them again on each run), --tags KARTKA_PROBE_TAGS (the
// release tags to run against, instead of the newest ones; the variable set empty runs no skew pair), --fixtures
// KARTKA_FIXTURES (the real card pages), --cases NAV_CASES, --dir KARTKA_PROBE_DIR (the scratch directory for the
// browser profile; without one, a new temporary directory, removed afterwards). The old trees of --old and --old-nav
// are gone: the skew builds come from the release tags (apps/shell/test/browser/servers/builds.ts).
// KARTKA_CONFIG defaults to the example config, as the probe's fake servers expect.

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../", import.meta.url));

const FLAGS: Readonly<Record<string, string>> = {
  "--chrome": "KARTKA_CHROME",
  "--builds": "KARTKA_PROBE_BUILDS",
  "--tags": "KARTKA_PROBE_TAGS",
  "--fixtures": "KARTKA_FIXTURES",
  "--cases": "NAV_CASES",
  "--dir": "KARTKA_PROBE_DIR",
};

/** The probe's environment: `env` with the flags of `argv` over it, and the example config by default. */
export function probeEnv(argv: readonly string[], env: NodeJS.ProcessEnv): { env: NodeJS.ProcessEnv; build: boolean } {
  const out: NodeJS.ProcessEnv = { ...env, KARTKA_CONFIG: env["KARTKA_CONFIG"] ?? "kartka.config.example.json" };
  let build = true;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--no-build") {
      build = false;
      continue;
    }
    const [flag, inline] = a.split("=", 2) as [string, string | undefined];
    const name = FLAGS[flag];
    if (name === undefined) throw new Error(`unknown argument ${a}`);
    const value = inline ?? argv[++i];
    if (value === undefined || value === "") throw new Error(`${flag} needs a value`);
    out[name] = value;
  }
  return { env: out, build };
}

function main(argv: readonly string[]): number {
  const { env, build } = probeEnv(argv, process.env);
  if (!env["KARTKA_CHROME"])
    throw new Error("set --chrome (or KARTKA_CHROME) to a Chromium binary, such as Chrome for Testing");
  let made: string | null = null;
  if (!env["KARTKA_PROBE_DIR"]) env["KARTKA_PROBE_DIR"] = made = mkdtempSync(join(tmpdir(), "kartka-probe-"));
  try {
    if (build) {
      const b = spawnSync(process.execPath, ["scripts/build/build.ts"], { cwd: REPO, env, stdio: "inherit" });
      if (b.status !== 0) throw new Error(`the build failed (exit ${b.status})`);
    }
    const r = spawnSync(process.execPath, ["apps/shell/test/browser/nav-probe.ts"], {
      cwd: REPO,
      env,
      stdio: "inherit",
    });
    return r.status ?? 1;
  } finally {
    if (made !== null) rmSync(made, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`probe: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 2;
  }
}
