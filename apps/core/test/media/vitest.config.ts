import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// A fast gate for the media cleaner alone: pure code, so it runs in Node without workerd. The main config
// (apps/core/vitest.config.ts) runs the same files in workerd.
// From apps/core: pnpm exec vitest run -c test/media/vitest.config.ts
export default defineConfig({
  test: {
    root: fileURLToPath(new URL("../..", import.meta.url).href),
    include: ["test/media/**/*.test.ts"],
  },
});
