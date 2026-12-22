import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Fixed test-only secrets. The Worker gets them from miniflare.bindings; process.env only stops the plugin's
// "missing required secrets" warning for wrangler.jsonc `secrets.required`.
const TEST_KEYS = {
  K_LINK: "test-link-key-0123456789abcdefghijklmnop",
  K_CONTENT: "test-content-key-0123456789abcdefghijklm",
  K_VIEW: "test-view-key-0123456789abcdefghijklmnop",
  K_IMAGE: "test-image-key-0123456789abcdefghijklm",
};
Object.assign(process.env, TEST_KEYS);

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The `analytics` binding is remote-only; with remote bindings on, tests would open a session against
      // the Cloudflare account. Off: ANALYTICS_SQL exists but throws, so code reads through OpensReader.
      remoteBindings: false,
      miniflare: { bindings: TEST_KEYS },
    }),
  ],
  test: { include: ["test/**/*.test.ts"] },
});
