import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";

// A fast gate for the media cleaner alone: pure code, so it runs in Node without workerd. The main config
// (apps/core/vitest.config.ts) runs the same files in workerd.
// From apps/core: pnpm exec vitest run -c test/media/vitest.config.ts. The golden (test/media/golden) reads its
// files through workerd (test/do/compat-golden.ts), so it runs with the main config only.
export default defineConfig({
  test: {
    root: fileURLToPath(new URL("../..", import.meta.url).href),
    include: ["test/media/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "test/media/golden/**"],
  },
});
