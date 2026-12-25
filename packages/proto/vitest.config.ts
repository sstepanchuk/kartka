import { defineConfig } from "vitest/config";

// The shared browser-safe code alone, in Node: no DOM, no Workers. The parity checks against the Worker (DocStore, the
// asset grammar) stay in apps/core/test.
export default defineConfig({
  test: { name: "proto", environment: "node", include: ["test/**/*.test.ts"] },
});
