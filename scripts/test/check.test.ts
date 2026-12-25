// pnpm check (scripts/check.ts): its steps in order, and the CI job that runs it (DEV 2, item B29).
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STEPS } from "../check.ts";
import { REPO } from "../sameness.ts";

describe("pnpm check", () => {
  it("runs Biome first (read-only, a warning fails), then configure, build, typecheck, test and the ratchets", () => {
    expect(STEPS.map(([name]) => name)).toEqual(["biome", "configure", "build", "typecheck", "test", "ratchet"]);
    expect(STEPS[0]![1]).toEqual(["pnpm", "exec", "biome", "ci", "--error-on-warnings"]);
  });

  it("is the CI job, so every push checks the format and the lint too", () => {
    const job = readFileSync(`${REPO}.github/workflows/check.yml`, "utf8");
    expect(job).toContain("\n      - run: pnpm install --frozen-lockfile\n      - run: pnpm check\n");
  });
});
