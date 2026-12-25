// `pnpm measure` (DEV 2): the size of each pinned browser file against its pin (scripts/build/sizes.ts)
// and against the byte ledger (scripts/build/ledger.json), which records the free bytes under each pin at its last
// record and, once the coordinator splits them, each lane's budget of them.
//
//   pnpm measure               build (an over-pin build still writes its files), then print every pin
//   pnpm measure --no-build    print the build in place
//   pnpm measure --ledger      also write the ledger from this build (the coordinator's step; example config only,
//                              the budgets kept)
//
// It exits 1 when a size is at or over its pin, else 0. A lane over its budget is not an error here: the coordinator
// reads the "used" column (the bytes added since the record) against the budgets.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { builtConfig, measure, readBuilt, SIZE_PINS, type Measured, type PinName } from "./build/sizes.ts";
import { runMain } from "./lib/cli.ts";

const REPO = fileURLToPath(new URL("../", import.meta.url));
export const LEDGER = join(REPO, "scripts/build/ledger.json");
const EXAMPLE_CONFIG = "kartka.config.example.json";

type LedgerPin = {
  readonly limit: number;
  readonly size: number;
  readonly free: number;
  /** Lane id -> the bytes of `free` given to it (the coordinator's split, R5). */
  readonly budgets: Readonly<Record<string, number>>;
};
export type Ledger = {
  readonly config: string;
  readonly at: string;
  readonly pins: Readonly<Record<string, LedgerPin>>;
};

/** The ledger of a measured build; the budgets of `old` stay, a pin it did not have starts with none. */
export function ledgerOf(measured: readonly Measured[], at: string, old: Ledger | null): Ledger {
  const pins: Record<string, LedgerPin> = {};
  for (const m of measured)
    pins[m.pin] = { limit: m.limit, size: m.size, free: m.free, budgets: old?.pins[m.pin]?.budgets ?? {} };
  return { config: EXAMPLE_CONFIG, at, pins };
}

/** One pin a line, so that two branches that change different pins merge cleanly. */
export function formatLedger(l: Ledger): string {
  const names = Object.keys(l.pins);
  const lines = names.map(
    (n, i) => `    ${JSON.stringify(n)}: ${JSON.stringify(l.pins[n])}${i < names.length - 1 ? "," : ""}`,
  );
  return `{\n  "config": ${JSON.stringify(l.config)},\n  "at": ${JSON.stringify(l.at)},\n  "pins": {\n${lines.join("\n")}\n  }\n}\n`;
}

/** The table `pnpm measure` prints: size, pin, free now, free at the record, bytes used since, the budgets. */
export function report(measured: readonly Measured[], ledger: Ledger | null): string[] {
  const rows = [["pin", "size", "limit", "free", "ledger free", "used", "budgets"]];
  for (const m of measured) {
    const l = ledger?.pins[m.pin];
    const budgets = l
      ? Object.entries(l.budgets)
          .map(([lane, b]) => `${lane} ${b}`)
          .join(", ")
      : "";
    rows.push([
      `${m.pin}${m.file ? ` (${m.file})` : ""}`,
      `${m.size} ${SIZE_PINS[m.pin as PinName].metric}`,
      String(m.limit),
      m.free < 0 ? `${m.free} OVER` : String(m.free),
      l ? String(l.free) : "-",
      l ? String(l.free - m.free) : "-",
      budgets,
    ]);
  }
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) =>
    r
      .map((c, i) => (i === 0 || i === r.length - 1 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!)))
      .join("  ")
      .trimEnd(),
  );
}

function main(argv: readonly string[]): number {
  for (const a of argv) if (!["--no-build", "--ledger"].includes(a)) throw new Error(`unknown argument ${a}`);
  if (!argv.includes("--no-build")) {
    const r = spawnSync(process.execPath, [join(REPO, "scripts/build/build.ts")], {
      cwd: REPO,
      stdio: ["ignore", "ignore", "inherit"],
    });
    // 3: over a pin, every file written; the table below says which.
    if (r.status !== 0 && r.status !== 3) throw new Error(`the build failed (exit ${r.status})`);
  }
  const config = builtConfig(REPO);
  const measured = measure(readBuilt(REPO));
  const ledger = existsSync(LEDGER) ? (JSON.parse(readFileSync(LEDGER, "utf8")) as Ledger) : null;
  console.log(
    `measure: the build of ${config ?? "an unknown config"}; the ledger ${ledger ? `of ${ledger.at}` : "is missing"}`,
  );
  if (ledger && ledger.config !== config)
    console.log(`  (the ledger is for ${ledger.config}: its numbers differ by the hosts in the bundles)`);
  for (const line of report(measured, ledger)) console.log(`  ${line}`);
  if (argv.includes("--ledger")) {
    if (config !== EXAMPLE_CONFIG)
      throw new Error(`the ledger is recorded with ${EXAMPLE_CONFIG}; this build is from ${config}`);
    const at = execFileSync("git", ["describe", "--always", "--dirty", "--exclude=*"], {
      cwd: REPO,
      encoding: "utf8",
    }).trim();
    writeFileSync(LEDGER, formatLedger(ledgerOf(measured, at, ledger)));
    console.log(`measure: ${relative(REPO, LEDGER)} written`);
  }
  return measured.some((m) => m.free < 0) ? 1 : 0;
}

runMain(import.meta, "measure", main, 2);
