import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { buildSync } from "esbuild";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
// Written by scripts/configure.ts (the test script runs the build, which runs it first).
import { OPENS_DATASET, R2_BUCKET, WORKER } from "../core/src/generated/deploy.gen.ts";

// Three projects:
// - workerd: the kartka-shell Worker in workerd, with kartka-core as an auxiliary Worker so requests that pass the
//   HMAC check reach real Durable Objects (DO fetch for the upgrade, DO RPC for the rest).
// - dom: browser code (src/shell.ts, src/rt.ts) under happy-dom.
// - node: build scripts.

// Same fixed test-only keys as apps/core. Workers get them from bindings; process.env only stops the plugin's
// "missing required secrets" warning for wrangler.jsonc `secrets.required`.
const TEST_KEYS = {
  K_LINK: "test-link-key-0123456789abcdefghijklmnop",
  K_CONTENT: "test-content-key-0123456789abcdefghijklm",
  K_VIEW: "test-view-key-0123456789abcdefghijklmnop",
  K_IMAGE: "test-image-key-0123456789abcdefghijklm",
};
Object.assign(process.env, TEST_KEYS);

const here = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url));

// Auxiliary Workers cannot have TypeScript entrypoints (F-build-facts 4). Bundle kartka-core like wrangler would,
// without `wrangler deploy --dry-run`. Needs core's src/generated/*.gen.ts, the viewer's included (the test script
// builds them first).
const CORE_BUNDLE = here("./test/.generated/kartka-core.js");
buildSync({
  entryPoints: [here("../core/src/index.ts")],
  outfile: CORE_BUNDLE,
  bundle: true,
  format: "esm",
  platform: "neutral",
  target: "es2022",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  // Provided by workerd (node:* through nodejs_compat, as in core's wrangler.jsonc).
  external: ["cloudflare:*", "node:*"],
  tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true, strict: true } },
  logLevel: "warning",
});

// End-to-end tests (test/worker/e2e.test.ts) sign Cloudflare Access assertions with a key made per run. kartka-core
// fetches the team's JWKS like production; its outbound fetches are answered here, so production code needs no
// test hook. The private key reaches only the test Worker, as a binding.
const ACCESS_TEAM = "test.cloudflareaccess.com";
const ACCESS_AUD = "test-aud";
const accessKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ACCESS_JWKS = JSON.stringify({
  keys: [{ ...accessKeys.publicKey.export({ format: "jwk" }), kid: "e2e", alg: "RS256", use: "sig" }],
});
const ACCESS_PRIVATE_JWK = JSON.stringify(accessKeys.privateKey.export({ format: "jwk" }));

// The outside sites the image proxy fetches from in e2e.test.ts (ARCHITECTURE 9.9 step 5), on a host outside every
// zone a config may name. The 1x1 PNG is the one in scripts/smoke/smoke.ts.
const IMAGE_SITE = "https://pics.e2e.test";
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const PNG = Buffer.from(PNG_B64, "base64");
const BIG = 25 * 1024 * 1024 + 1;

async function imageSite(path: string): Promise<Response | null> {
  const redirect = (to: string): Response => new Response(null, { status: 302, headers: { Location: to } });
  const hop = /^\/(hop|far)\/(\d)$/.exec(path);
  if (hop) {
    // hop: three redirects, then the image; far: one redirect too many.
    const n = Number(hop[2]);
    const last = hop[1] === "hop" ? 3 : 4;
    if (n < last) return redirect(`/${hop[1]}/${n + 1}`);
    return new Response(PNG, { headers: { "Content-Type": "image/png" } });
  }
  switch (path) {
    case "/cat.png":
      // The site's own type and cookie never reach the page.
      return new Response(PNG, { headers: { "Content-Type": "text/plain", "Set-Cookie": "seen=1" } });
    case "/vector":
      return new Response('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', {
        headers: { "Content-Type": "image/png" },
      });
    case "/away":
      return redirect("https://127.0.0.1/cat.png");
    case "/big.png": {
      // Declared over 25 MB; the proxy refuses it before reading, so only the first chunks are ever made.
      let sent = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          const n = Math.min(1024 * 1024, BIG - sent);
          c.enqueue(sent === 0 ? new Uint8Array([...PNG, ...new Uint8Array(n - PNG.length)]) : new Uint8Array(n));
          sent += n;
          if (sent >= BIG) c.close();
        },
      });
      return new Response(body, { headers: { "Content-Length": String(BIG) } });
    }
    case "/slow.png":
      await new Promise((r) => setTimeout(r, 300));
      return new Response(PNG);
    default:
      return null;
  }
}

async function coreOutbound(request: Request): Promise<Response> {
  if (request.url === `https://${ACCESS_TEAM}/cdn-cgi/access/certs`) {
    return new Response(ACCESS_JWKS, { headers: { "Content-Type": "application/json" } });
  }
  if (request.url.startsWith(`${IMAGE_SITE}/`)) {
    const res = await imageSite(new URL(request.url).pathname);
    if (res) return res;
  }
  // kartka-core makes no other outbound requests; anything else is a bug worth seeing.
  return new Response("blocked by test outboundService", { status: 599 });
}

export default defineConfig({
  test: {
    projects: [
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            // Never open a remote session from tests.
            remoteBindings: false,
            miniflare: {
              bindings: {
                ...TEST_KEYS,
                E2E_ACCESS_KEY: ACCESS_PRIVATE_JWK,
                E2E_ACCESS_TEAM: ACCESS_TEAM,
                E2E_ACCESS_AUD: ACCESS_AUD,
              },
              // mcp.kartka and u.kartka for the end-to-end test: kartka-core's own fetch handler, routed by Host.
              serviceBindings: { CORE: WORKER.core },
              workers: [
                {
                  // Mirrors apps/core/wrangler.jsonc. ARTIFACT/SPACE in kartka-shell resolve here by script_name (the
                  // configured core Worker name); BUCKET is the same storage in both Workers.
                  name: WORKER.core,
                  modules: true,
                  scriptPath: CORE_BUNDLE,
                  compatibilityDate: "2026-12-16",
                  compatibilityFlags: ["nodejs_compat"],
                  bindings: {
                    ...TEST_KEYS,
                    ACCESS_TEAM_DOMAIN: ACCESS_TEAM,
                    ACCESS_AUD,
                  },
                  outboundService: coreOutbound,
                  durableObjects: {
                    ARTIFACT: { className: "ArtifactDO", useSQLite: true },
                    SPACE: { className: "SpaceDO", useSQLite: true },
                  },
                  r2Buckets: { BUCKET: R2_BUCKET },
                  analyticsEngineDatasets: { OPENS: { dataset: OPENS_DATASET } },
                },
              ],
            },
          }),
        ],
        test: { name: "workerd", include: ["test/worker/**/*.test.ts"] },
      },
      {
        test: { name: "dom", environment: "happy-dom", include: ["test/dom/**/*.test.ts"] },
      },
      {
        test: { name: "node", environment: "node", include: ["test/scripts/**/*.test.ts"] },
      },
    ],
  },
});
