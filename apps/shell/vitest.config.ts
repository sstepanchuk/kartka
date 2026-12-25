import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { SIZE_PINS } from "../../scripts/build/sizes.ts";

// Browser code (src/shell.ts, src/rt.ts, src/viewer.ts) under happy-dom, with the shell's oracles (test/oracle,
// CODEMAP 8). The Worker and its tests live in apps/core (decision Q93); the build and its tests in scripts/. One test
// here runs the guide's example (apps/core/src/mcp/guide.ts, decision 115); the guide reaches routes/content/serve.ts,
// whose `cloudflare:workers` import (waitUntil) gets a stub, since no browser code imports it. The tests read the rt
// pin of the one pin table (scripts/build/sizes.ts) through `inject("rtPin")`: that table reads files, which the DOM
// tests have no types for.
const WORKERS_STUB = fileURLToPath(new URL("./test/dom/workers-stub.ts", import.meta.url));

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "dom",
          environment: "happy-dom",
          include: ["test/dom/**/*.test.ts", "test/oracle/**/*.test.ts"],
          alias: { "cloudflare:workers": WORKERS_STUB },
          provide: { rtPin: SIZE_PINS.rt.limit },
        },
      },
    ],
  },
});
