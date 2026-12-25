import { defineConfig } from "vitest/config";

// The deployment's hosts and addresses alone, in Node: no DOM, no Workers. The hosts are the generated ones
// (src/generated/hosts.gen.ts), which pnpm build writes first. The routes that serve these addresses stay in
// apps/core/test.
export default defineConfig({
  test: { name: "site", environment: "node", include: ["test/**/*.test.ts"] },
});
