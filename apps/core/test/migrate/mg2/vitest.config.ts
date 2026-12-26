// Runs MG2's seed maker (seed.make.ts) alone, in a worktree of the release before MG2:
//   cd apps/core && KARTKA_CONFIG=../../kartka.config.example.json pnpm exec vitest run --config test/migrate/mg2/vitest.config.ts
// Add VITE_KARTKA_GOLDEN_WRITE=1 to write seed.json instead of comparing it. The root `pnpm build` must have run.
import { defineConfig } from "vitest/config";
import base from "../../../vitest.config.ts";

export default defineConfig({
  ...base,
  test: { ...base.test, include: ["test/migrate/mg2/seed.make.ts"], testTimeout: 120_000 },
});
