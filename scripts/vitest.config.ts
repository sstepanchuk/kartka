import { defineConfig } from "vitest/config";

// The build, configure, provision and release, in Node. The build output they read (static/, the generated modules)
// comes from `pnpm build`, which the root `pnpm test` runs first.
export default defineConfig({
  test: { name: "scripts", environment: "node", include: ["test/**/*.test.ts"] },
});
