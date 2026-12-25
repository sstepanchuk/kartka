import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { generateKeyPairSync } from "node:crypto";
import { defineConfig } from "vitest/config";
// Written by scripts/configure.ts (the test script runs the build, which runs it first).
import { ACCESS } from "./src/generated/deploy.gen.ts";

// The one Worker (decision Q93) in workerd, with its static assets (../shell/static) as ASSETS, exactly as
// wrangler.jsonc deploys it. Every host is reached through `exports.default.fetch` with the host in the URL.

// Fixed test-only secrets. The Worker gets them from miniflare.bindings; process.env only stops the plugin's
// "missing required secrets" warning for wrangler.jsonc `secrets.required`. test/compat.test.ts holds tokens minted
// with these keys before the rework: changing a key fails it.
const TEST_KEYS = {
  K_LINK: "test-link-key-0123456789abcdefghijklmnop",
  K_CONTENT: "test-content-key-0123456789abcdefghijklm",
  K_VIEW: "test-view-key-0123456789abcdefghijklmnop",
  K_IMAGE: "test-image-key-0123456789abcdefghijklm",
};
Object.assign(process.env, TEST_KEYS);

// End-to-end tests (test/shell/e2e*.test.ts) sign Cloudflare Access assertions with a key made per run, for the
// configured team domain and AUD (wrangler.jsonc vars). The Worker fetches the team's JWKS like production; its
// outbound fetches are answered here, so production code needs no test hook. The private key reaches only the
// tests, as a binding.
const accessKeys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const ACCESS_JWKS = JSON.stringify({
  keys: [{ ...accessKeys.publicKey.export({ format: "jwk" }), kid: "e2e", alg: "RS256", use: "sig" }],
});
const ACCESS_PRIVATE_JWK = JSON.stringify(accessKeys.privateKey.export({ format: "jwk" }));

/** The team's authorization server metadata; test/routes/discovery.test.ts writes the same values out. */
const TEAM_METADATA = {
  issuer: `https://${ACCESS.teamDomain}`,
  authorization_endpoint: `https://${ACCESS.teamDomain}/cdn-cgi/access/oauth/authorization`,
  token_endpoint: `https://${ACCESS.teamDomain}/cdn-cgi/access/oauth/token`,
  registration_endpoint: `https://${ACCESS.teamDomain}/cdn-cgi/access/oauth/registration`,
  code_challenge_methods_supported: ["S256"],
};

// The outside sites the image proxy fetches from in e2e/flows.test.ts (ARCHITECTURE 9.9 step 5), on a host outside
// every zone a config may name. The 1x1 PNG is the one in scripts/smoke/smoke.ts.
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

async function outbound(request: Request): Promise<Response> {
  if (request.url === `https://${ACCESS.teamDomain}/cdn-cgi/access/certs`) {
    return new Response(ACCESS_JWKS, { headers: { "Content-Type": "application/json" } });
  }
  if (request.url === `https://${ACCESS.teamDomain}/.well-known/oauth-authorization-server`) {
    return Response.json(TEAM_METADATA);
  }
  if (request.url.startsWith(`${IMAGE_SITE}/`)) {
    const res = await imageSite(new URL(request.url).pathname);
    if (res) return res;
  }
  // The Worker makes no other outbound requests in tests; anything else is a bug worth seeing, never the network.
  return new Response("blocked by test outboundService", { status: 599 });
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // The `analytics` binding is remote-only; with remote bindings on, tests would open a session against
      // the Cloudflare account. Off: ANALYTICS_SQL exists but throws, so code reads through OpensReader.
      remoteBindings: false,
      miniflare: {
        bindings: { ...TEST_KEYS, E2E_ACCESS_KEY: ACCESS_PRIVATE_JWK },
        outboundService: outbound,
      },
    }),
  ],
  // test/media/vitest.config.ts runs the media tests alone in Node; here they run in workerd with the rest.
  // 20 s, not the default 5 s: in workerd the first test of a file and the lol-html fuzz test take 3 to 5 s alone,
  // and on a machine busy with other programs they passed the 5 s mark with no fault of their own (docs/DEV.md 2).
  test: { include: ["test/**/*.test.ts"], testTimeout: 20_000 },
});
