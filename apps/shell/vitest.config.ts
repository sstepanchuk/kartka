import { defineConfig } from "vitest/config";

// Two projects. The Worker and its tests live in apps/core (decision Q93); this package is browser code only.
// - dom: browser code (src/shell.ts, src/rt.ts, src/viewer.ts) under happy-dom.
// - node: build scripts and scripts/configure.ts.
export default defineConfig({
  test: {
    projects: [
      { test: { name: "dom", environment: "happy-dom", include: ["test/dom/**/*.test.ts"] } },
      { test: { name: "node", environment: "node", include: ["test/scripts/**/*.test.ts"] } },
    ],
  },
});
