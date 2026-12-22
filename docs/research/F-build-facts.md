# F. Build facts: versions, APIs and configs for scaffolding

Date checked: 2026-12-20. Every fact names its source.
Marks: **INFERRED** means derived from sources but not stated in them. **NOT FOUND** means no primary source answered it.
Raw captures were kept locally and are not published.
The code and config snippets are assembled from the cited docs. None of them was compiled or run.

## 0. Headline changes against ARCHITECTURE.md

1. `@cloudflare/vitest-pool-workers` is deprecated. It was renamed to `@cloudflare/vitest-plugin`. The API changed: `cloudflareTest()` Vite plugin, `env`/`exports` from `cloudflare:workers`, no `SELF`, no `defineWorkersConfig`. ([npm](https://www.npmjs.com/package/@cloudflare/vitest-pool-workers))
2. DO classes are now declared with the `exports` field. It replaces the legacy `migrations` array. A Worker uses one or the other, never both. ([DO class exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/))
3. A new Analytics SQL Workers binding (`"analytics": { "binding": ... }`) queries Analytics Engine without an API token. P7 (`link_log`) may need no token secret. ([Workers binding](https://developers.cloudflare.com/analytics/sql-api/workers-binding/))
4. TypeScript 7 makes the 6.0 deprecations hard errors. `types` defaults to `[]`, so `wrangler types` output and `node` must be listed. ([TS 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/))
5. Use the MCP SDK's own `createMcpHandler`. Cloudflare `agents` pins an older SDK. (Section 2.)

## 1. Versions (npm, 2026-12-20)

| Package | Latest | Notes | Source |
| --- | --- | --- | --- |
| `typescript` | 7.1.2 | Native `tsc`. | [npm](https://www.npmjs.com/package/typescript) |
| `wrangler` | 4.176.0 | engines `node >=22.19.0`. Bundles esbuild 0.28.2, workerd 1.20261216.1, miniflare 5.20261216.0. | [registry](https://registry.npmjs.org/wrangler/latest) |
| `@cloudflare/vitest-plugin` | 1.13.0 | peer `vitest: ^4.1.0 \|\| ^5.0.0`. Exports `.` and `./types`. | [registry](https://registry.npmjs.org/@cloudflare/vitest-plugin/latest) |
| `@cloudflare/vitest-pool-workers` | 0.23.0 | **Deprecated**: "renamed to @cloudflare/vitest-plugin". Codemod: `npx @cloudflare/codemods vitest:pool-workers-to-vitest-plugin`. | [npm](https://www.npmjs.com/package/@cloudflare/vitest-pool-workers) |
| `vitest` | 5.1.2 | peer `vite ^6.4 \|\| ^7 \|\| ^8` (not optional). engines `node ^22.12 \|\| ^24 \|\| >=26`. | [registry](https://registry.npmjs.org/vitest/latest) |
| `vite` | 8.4.4 | Needed as vitest peer. | [registry](https://registry.npmjs.org/vite/latest) |
| `@cloudflare/workers-types` | 5.20261217.1 | v5 removed dated entrypoints. Still published. Recommended for libraries and shared packages; Workers should use `wrangler types`. | [npm](https://www.npmjs.com/package/@cloudflare/workers-types), [CF TS docs](https://developers.cloudflare.com/workers/languages/typescript/) |
| `@modelcontextprotocol/server` | 2.6.0 | dependency `zod ^4.2.0`. engines `node >=20`. Has a `workerd` export condition for `./_shims`. Exports `./validators/cf-worker`. | [npm](https://www.npmjs.com/package/@modelcontextprotocol/server) |
| `@modelcontextprotocol/ext-apps` | 2.2.0 | peers `zod ^4.2.0`, `@modelcontextprotocol/core` and `client` `^2.0.0` (required), `server` (optional). | [npm](https://www.npmjs.com/package/@modelcontextprotocol/ext-apps) |
| `zod` | 4.6.7 | SDK v2 wants zod 4 (`^4.2.0`). Docs import `import * as z from 'zod/v4'`. | [npm](https://www.npmjs.com/package/zod), [SDK docs](https://ts.sdk.modelcontextprotocol.io/v2/serving/web-standard.md) |
| `esbuild` | 0.28.2 | Same version wrangler bundles. | [npm](https://www.npmjs.com/package/esbuild) |
| `jose` | 6.3.1 | | [npm](https://www.npmjs.com/package/jose) |
| `@types/node` | 26.6.12 | See section 6 for why it is needed. | [registry](https://registry.npmjs.org/@types/node/latest) |
| `agents` | 0.37.1 | peer pins `@modelcontextprotocol/server` exactly `2.4.0` (optional peer). | [npm](https://www.npmjs.com/package/agents) |
| `pnpm` | 12.30.1 | Local is 12.25.1. Local Node is 24.14.1 (meets wrangler and vitest). | [npm](https://www.npmjs.com/package/pnpm) |

`wrangler types` replaces `@cloudflare/workers-types` for Workers. It generates `worker-configuration.d.ts` with `Env` and runtime types for the compatibility date and flags. ([CF TS docs](https://developers.cloudflare.com/workers/languages/typescript/))

Compatibility date: use one the bundled runtime supports. workerd 1.20261216.1 implies `"compatibility_date": "2026-12-16"` or earlier. **INFERRED** from the version scheme.

Dates that matter for this project:
- `>= 2025-04-01`: SPA navigation requests skip the Worker ([SPA](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/)).
- `>= 2026-02-24`: `deleteAll()` also deletes the alarm ([Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)).
- `>= 2026-04-07`: runtime auto-replies to WebSocket close (`web_socket_auto_reply_to_close`) ([DO WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)).
- `>= 2026-11-17`: new module registry by default ([Bundling](https://developers.cloudflare.com/workers/wrangler/bundling/)).

pnpm: `strictDepBuilds` defaults to `true`. Install fails on unreviewed build scripts. Allow them in `pnpm-workspace.yaml`. ([pnpm build settings](https://pnpm.io/settings/build))
`workerd` has `postinstall: node install.js` ([registry](https://registry.npmjs.org/workerd/latest)). The pnpm docs use `esbuild: true` as their example. Others may appear: pnpm lists them in `ERR_PNPM_IGNORED_BUILDS`.

```yaml
# pnpm-workspace.yaml
packages:
  - apps/*
  - packages/*
allowBuilds:
  esbuild: true
  workerd: true
```

## 2. MCP TypeScript SDK v2 on Workers

### Mounting

`createMcpHandler(factory, options?)` returns `{ fetch, close, notify, bus }`. `fetch` is a bound arrow function. ([web-standard](https://ts.sdk.modelcontextprotocol.io/v2/serving/web-standard.md), [API](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/createMcpHandler.html))
- The factory runs once per request. It receives `{ era: "legacy" | "modern", authInfo?, requestInfo? }`.
- "The deployed worker answers MCP requests on every path." The Worker must route `/mcp` and the hostname itself. ([web-standard](https://ts.sdk.modelcontextprotocol.io/v2/serving/web-standard.md))
- "The handler performs no `Host` or `Origin` validation." Use `hostHeaderValidationResponse` and `originValidationResponse`. A request without `Origin` passes. (same page)
- Options: `legacy: "stateless" | "reject"` (default `stateless`; legacy GET/DELETE get 405), `responseMode: "auto" | "sse" | "json"`, `maxRequestBodySize` (default 4194304), `keepAliveMs` (15000), `maxSubscriptions` (1024), `bus`, `logger`, `onerror`. ([API](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/createMcpHandler.html), [legacy clients](https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients.html))
- `responseMode: "json"` drops mid-call notifications. (same API page)
- The default `legacy: "stateless"` already serves pre-2026-07-28 clients. The documented alternative is to route `isLegacyRequest(request)` to `legacyStatelessFallback(factory)` and use `legacy: "reject"` for the main handler. ([legacy clients](https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients.html))

### Eras and `server/discover`

- Protocol 2026-07-28 ("modern") uses `server/discover` instead of `initialize`. `createMcpHandler` handles both eras. ([protocol versions](https://ts.sdk.modelcontextprotocol.io/v2/protocol-versions.html))
- The HTTP entry installs the modern-only `server/discover` handler itself. A hand-built server answers `-32601`. ([Server API](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/server.html))
- What `server/discover` advertises comes from `ServerOptions`: `capabilities`, `instructions`, `cacheHints` (keyed by operation, `server/discover` included), `jsonSchemaValidator`. (same page)
- Extensions: `McpServerOptions.extensions: [{ id, setup(ctx) }]`, advertised under `capabilities.extensions`. Experimental. ([extensions](https://ts.sdk.modelcontextprotocol.io/v2/advanced/extensions.html))

### Tools

`server.registerTool(name, config, callback)`. ([tools](https://ts.sdk.modelcontextprotocol.io/v2/servers/tools.md), [McpServer API](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/mcp.html))
- `config`: `title`, `description`, `inputSchema`, `outputSchema`, `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`, `title`), `_meta: Record<string, unknown>`, `icons`, `scopeChallenge`.
- Schemas are Standard Schema with JSON Schema output (zod 4, ArkType, or `fromJsonSchema<T>(doc)`). The raw shape `{ name: z.string() }` is deprecated. ([schema libraries](https://ts.sdk.modelcontextprotocol.io/v2/advanced/schema-libraries.md))
- Callback is `(args, ctx)` with `inputSchema`, else `(ctx)`. Invalid input returns an `isError` result.
- With `outputSchema`, return `structuredContent`. It is validated at runtime. With a typed `outputSchema`, `content` may be omitted and JSON text is added.
- Default JSON Schema validator on workerd: `@cfworker/json-schema` (`./validators/cf-worker`).
- `_meta` is a plain record. `_meta: { ui: { visibility: ["model"] } }` needs no ext-apps.

### Auth pass-through

- `handler.fetch(request, { authInfo })`. Tools read `ctx.http?.authInfo`. `ctx.http` is undefined on stdio. ([authorization](https://ts.sdk.modelcontextprotocol.io/v2/serving/authorization.md))
- `AuthInfo`: `token`, `clientId`, `scopes`, `expiresAt?` (seconds), `resource?` (URL), `resourceMetadataUrl?`, `extra?: Record<string, unknown>`. ([API index](https://ts.sdk.modelcontextprotocol.io/v2/api/index/@modelcontextprotocol/server/))
- `requireBearerAuth({ verifier, requiredScopes, expectedResource })` exists. It returns `401` for a token with unset `expiresAt`. Access Managed OAuth tokens are opaque (section 7), so this gate does not fit. Build `AuthInfo` from the Access JWT instead.

### ext-apps (needed only at M4)

- `registerAppTool(server, name, { description, inputSchema, _meta: { ui: { resourceUri: "ui://..." } } }, cb)` and `registerAppResource(server, name, uri, {}, readCb)`. `registerAppTool` also writes the legacy `_meta["ui/resourceUri"]`. ([server helpers](https://apps.extensions.modelcontextprotocol.io/api/modules/server-helpers.html))
- `McpUiToolMeta`: `resourceUri`, `visibility: ("model" | "app")[]` (default both), `entrypoints`. CSP and permissions go on the resource, not the tool. ([McpUiToolMeta](https://apps.extensions.modelcontextprotocol.io/api/interfaces/app.McpUiToolMeta.html))

### Cloudflare `agents/mcp/server`

Its `createMcpHandler(request, env, ctx)` adds `route` (default `/mcp`), `corsOptions` (wildcard default), `allowedHostnames`, `allowedOriginHostnames`, `authContext`/`getMcpAuthContext`. It rejects opaque or malformed Origins. ([handler API](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/), see also `A-mcp.md`)
`agents@0.37.1` pins `@modelcontextprotocol/server` at `2.4.0`. Cloudflare docs pin 2.3.1. Latest is 2.6.0.

**Recommendation:** use the SDK's own `createMcpHandler`. Add host/origin checks and Access JWT verification in our own `fetch`. This gives one fewer dependency and the latest SDK. Routing, host checks and auth are about 30 lines of our code.

```ts
// apps/core/src/mcp.ts
import {
  createMcpHandler,
  McpServer,
  hostHeaderValidationResponse,
  originValidationResponse,
  type AuthInfo,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";

const mcp = createMcpHandler(({ authInfo }) => {
  const server = new McpServer({ name: "kartka", version: "0.1.0" });
  server.registerTool(
    "kartka_publish",
    {
      description: "Publish an HTML artifact",
      inputSchema: z.object({ html: z.string(), id: z.string().optional() }),
      outputSchema: z.object({ id: z.string(), url: z.string(), version: z.number() }),
      _meta: { ui: { visibility: ["model"] } },
    },
    async ({ html, id }, ctx) => {
      const email = ctx.http?.authInfo?.extra?.["email"]; // set by verifyAccess
      // ...
      return { structuredContent: { id: "x", url: "https://kartka.example.com/x", version: 1 } };
    },
  );
  return server;
}, { legacy: "stateless" });

export async function handleMcp(request: Request, authInfo: AuthInfo): Promise<Response> {
  if (new URL(request.url).pathname !== "/mcp") return new Response("Not found", { status: 404 });
  const rejected =
    hostHeaderValidationResponse(request, ["mcp.kartka.example.com"]) ??
    originValidationResponse(request, ["claude.ai"]); // hostnames, not origins
  return rejected ?? mcp.fetch(request, { authInfo });
}
```

`originValidationResponse(req, allowedOriginHostnames)` takes hostnames and returns a `403` or `undefined`. ([originValidation](https://ts.sdk.modelcontextprotocol.io/v2/api/@modelcontextprotocol/server/server/middleware/originValidation.html))
The allow-list content (`claude.ai`) is **INFERRED**. Clients that call server-to-server send no `Origin` and pass.

## 3. wrangler.jsonc

### Facts

- **Custom domain**: `"routes": [{ "pattern": "shop.example.com", "custom_domain": true }]`. Multi-level hostnames such as `realms.app.example.com` get an Advanced Certificate with no ACM subscription. You cannot attach one to a hostname that already has a CNAME. No wildcards. ([Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/))
- **`workers_dev`** defaults to `true` with no routes and `false` otherwise. **`preview_urls`**: if omitted, Wrangler leaves the existing setting unchanged. Set both to `false` explicitly. ([config](https://developers.cloudflare.com/workers/wrangler/configuration/))
- **DO `exports`** (new, recommended): `"exports": { "Artifact": { "type": "durable-object", "storage": "sqlite" } }` ([DO exports](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/), [changelog 2026-06-30](https://developers.cloudflare.com/changelog/post/2026-06-30-declarative-do-class-exports/))
  - A class in code but not in `exports` gets no namespace.
  - With `exports`, `wrangler versions upload` fails, gradual deployments are unsupported, and rollbacks cannot cross a lifecycle change.
  - Deleting a class is blocked while another Worker binds it (`tombstone_delete_blocked_by_external_bindings`).
- **DO legacy `migrations`**: `"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Space", "Artifact"] }]` still works. It is mutually exclusive with `exports`. ([legacy migrations](https://developers.cloudflare.com/durable-objects/reference/durable-object-class-migrations-legacy/))
- **DO binding to another Worker's class**: `{ "name", "class_name", "script_name" }`. "In local development, you must run the external Worker in a separate process." ([DO bindings](https://developers.cloudflare.com/workers/wrangler/configuration/#durable-objects))
- **Service bindings**: `"services": [{ "binding": "CORE", "service": "kartka-core" }]`. Billing: one request (Worker A) plus CPU of both; "do not incur additional request fees". ([pricing](https://developers.cloudflare.com/workers/platform/pricing/))
  - WebSocket pass-through over a service binding: **NOT FOUND**. The design does not need it: kartka-shell reaches the Artifact DO through a `script_name` DO binding, and `stub.fetch(upgradeRequest)` is the documented WebSocket path ([DO WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)).
  - A WebSocket connection is 1 request. Incoming DO WebSocket messages bill at 20:1. ([pricing](https://developers.cloudflare.com/workers/platform/pricing/))
- **R2**: `"r2_buckets": [{ "binding", "bucket_name", "jurisdiction"?, "remote"?, "preview_bucket_name"? }]`. ([config](https://developers.cloudflare.com/workers/wrangler/configuration/))
- **Analytics Engine**: `"analytics_engine_datasets": [{ "binding", "dataset"?, "remote"? }]`. "Data points are discarded locally by default." (same page)
- **Analytics SQL**: `"analytics": { "binding": "ANALYTICS_SQL" }`. Needs Wrangler ≥ 4.145.0. "Analytics SQL has no local implementation and always uses the remote service." (same page)
- **Static assets**: `"assets": { "directory", "binding"?, "run_worker_first": boolean | string[], "html_handling"?, "not_found_handling": "single-page-application" | "404-page" | "none" }`. ([config](https://developers.cloudflare.com/workers/wrangler/configuration/#assets), [routing](https://developers.cloudflare.com/workers/static-assets/routing/worker-script/))
  - `run_worker_first` array entries start with `/` or `!/`. Max 100. Negative `!` rules win.
  - An array disables the automatic `Sec-Fetch-Mode: navigate` shortcut. ([SPA](https://developers.cloudflare.com/workers/static-assets/routing/single-page-application/))
  - Glob semantics from source: each `*` becomes `.*` (crosses `/`). Other characters are regex-escaped. The result is anchored `^…$` and tested against the pathname only. ([rules-engine.ts](https://github.com/cloudflare/workers-sdk/blob/main/packages/workers-shared/asset-worker/src/utils/rules-engine.ts), [router-worker](https://github.com/cloudflare/workers-sdk/blob/main/packages/workers-shared/router-worker/src/worker.ts))
  - **`"/*/*/data.json"` works.** It matches `/<id>/<token>/data.json`. It also matches deeper paths like `/a/b/c/data.json`, so the Worker must check the exact shape.
  - Static assets put the Worker behind an internal router. That router does not pass `ctx.access` to the Worker. kartka-core has no assets, so this does not affect it. ([Workers + Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/))
- **`_headers`**: "Custom headers defined in the `_headers` file are not applied to responses generated by your Worker code." Max 100 rules, 2000 chars per line. ([headers](https://developers.cloudflare.com/workers/static-assets/headers/)) This matches ARCHITECTURE.md: `/ws`, `/api` and `data.json` set headers in code.
- **Text modules**: default rules import `.txt`, `.html`, `.sql` as `string` and `.bin` as `ArrayBuffer`. Custom: `"rules": [{ "type": "Text", "globs": ["**/*.md"], "fallthrough": true }]`. Rules do not apply with the Vite plugin. ([Bundling](https://developers.cloudflare.com/workers/wrangler/bundling/), [config](https://developers.cloudflare.com/workers/wrangler/configuration/#bundling))
  - A `Text` rule on `**/*.js` could also catch real code. In Vitest the main Worker goes through Vite, not wrangler `rules`.
  - **Recommendation (INFERRED):** build `rt` with esbuild, then generate `rt.gen.ts` with `export default "<escaped source>"`. This behaves the same under tsc, wrangler and Vitest. Fallback: emit `rt.txt` (default Text rule).
- **Local Access simulation**: `"access": { "dev": { "aud": "…", "identity": { "email": "…" } } }` fills `ctx.access` under `wrangler dev`. ([Workers + Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/))
- **Worker-level Access** (Access tab on a Worker) rejects WebSocket upgrades with 403. Use a hostname-based Access app. (same page) kartka-core uses a hostname app, and kartka-shell has no Access.

### kartka-core (binding names are illustrative)

```jsonc
// apps/core/wrangler.jsonc
{
  "name": "kartka-core",
  "main": "src/index.ts",
  "compatibility_date": "2026-12-16",
  "workers_dev": false,
  "preview_urls": false,
  "routes": [
    { "pattern": "mcp.kartka.example.com", "custom_domain": true },
    { "pattern": "u.kartka.example.com", "custom_domain": true }
  ],
  "durable_objects": {
    "bindings": [
      { "name": "SPACE", "class_name": "Space" },
      { "name": "ARTIFACT", "class_name": "Artifact" }
    ]
  },
  "exports": {
    "Space": { "type": "durable-object", "storage": "sqlite" },
    "Artifact": { "type": "durable-object", "storage": "sqlite" }
  },
  "r2_buckets": [{ "binding": "FILES", "bucket_name": "kartka-files" }],
  "analytics_engine_datasets": [{ "binding": "OPENS", "dataset": "kartka_opens" }],
  "analytics": { "binding": "ANALYTICS_SQL" },
  "vars": {
    "ACCESS_TEAM_DOMAIN": "https://<team>.cloudflareaccess.com",
    "ACCESS_AUD": "<aud from POST /access/apps>"
  },
  "access": { "dev": { "aud": "dev", "identity": { "email": "owner@example.com" } } }
}
```

If the test harness does not honor `exports` (see section 4), replace the `exports` block with:

```jsonc
"migrations": [{ "tag": "v1", "new_sqlite_classes": ["Space", "Artifact"] }]
```

### kartka-shell

```jsonc
// apps/shell/wrangler.jsonc
{
  "name": "kartka-shell",
  "main": "src/worker/index.ts",
  "compatibility_date": "2026-12-16",
  "workers_dev": false,
  "preview_urls": false,
  "routes": [{ "pattern": "kartka.example.com", "custom_domain": true }],
  "assets": {
    "directory": "./dist/client",
    "binding": "ASSETS",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/ws/*", "/api/*", "/*/*/data.json"]
  },
  "durable_objects": {
    "bindings": [
      { "name": "ARTIFACT", "class_name": "Artifact", "script_name": "kartka-core" },
      { "name": "SPACE", "class_name": "Space", "script_name": "kartka-core" }
    ]
  },
  "r2_buckets": [{ "binding": "FILES", "bucket_name": "kartka-files" }],
  "analytics_engine_datasets": [{ "binding": "OPENS", "dataset": "kartka_opens" }]
}
```

kartka-core must be deployed before kartka-shell, because the class must exist. **INFERRED.**

## 4. Tests: `@cloudflare/vitest-plugin`

### Config

([configuration](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/))

```ts
// apps/core/vitest.config.ts
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      // Fallback if `exports` is not turned into SQLite storage (unverified):
      // miniflare: { durableObjects: { ARTIFACT: { className: "Artifact", useSQLite: true }, SPACE: { className: "Space", useSQLite: true } } },
    }),
  ],
});
```

- Options: `config` (`true` loads `cloudflare.config.ts`), `main`, `wrangler: { configPath, environment }`, `miniflare` (Miniflare `WorkerOptions`, including `workers: [...]`), `remoteBindings`, `additionalExports`. Custom environments and runners are unsupported.
- Miniflare DO option: `durableObjects: Record<string, string | { className, scriptName?, useSQLite? }>`. "To use the Durable Object SQLite API you must pass `useSQLite: true`." ([miniflare README](https://github.com/cloudflare/workers-sdk/tree/main/packages/miniflare))
- The DO fixture declares SQLite through `cloudflare.config.ts` `exports.durableObject({ storage: "sqlite" })`. ([fixture](https://github.com/cloudflare/workers-sdk/blob/main/fixtures/vitest-plugin-examples/durable-objects/cloudflare.config.ts)) Whether `wrangler.jsonc` `exports` gets the same treatment: **NOT FOUND**. Check it in the first DO test.

### Types

([get started](https://developers.cloudflare.com/workers/testing/vitest-integration/write-your-first-test/))

```jsonc
// apps/core/test/tsconfig.json
{
  "extends": "../tsconfig.json",
  // `types` replaces the parent's array, so repeat "node" for the SDK's .d.mts.
  "compilerOptions": { "types": ["@cloudflare/vitest-plugin/types", "node"] },
  "include": ["./**/*.ts", "../worker-configuration.d.ts"]
}
```

```ts
// apps/core/test/env.d.ts
declare module "cloudflare:workers" {
  interface ProvidedEnv extends Env {}
}
```

### Test APIs

([test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/))
- `import { env, exports } from "cloudflare:workers"`. `exports.default.fetch()` replaces `SELF`. It does not serve Assets; use `env.ASSETS.fetch()` for those.
- `cloudflare:test` provides:
  - `createExecutionContext`, `waitOnExecutionContext`.
  - `runInDurableObject(stub, (instance, state) => …)`, `runDurableObjectAlarm(stub)`.
  - `evictDurableObject(stub, { webSockets: "hibernate" | "close" })` (default `hibernate`), `evictAllDurableObjects`.
  - `listDurableObjectIds`, `abortAllDurableObjects`, `reset()`.
- These DO helpers work only on DOs of the main Worker. DO tests belong in `apps/core`.
- WebSocket hibernation is testable. The official fixture opens a socket through `stub.fetch(…, { headers: { Upgrade: "websocket" } })`, calls `evictDurableObject(stub)`, and the message still round-trips. ([eviction.test.ts](https://github.com/cloudflare/workers-sdk/blob/main/fixtures/vitest-plugin-examples/durable-objects/test/eviction.test.ts))

### Bindings offline

([index](https://developers.cloudflare.com/workers/testing/vitest-integration/))
- KV, D1, R2, DO, Queues and Workflows are simulated locally.
- Service bindings use auxiliary `miniflare.workers` or `miniflare.serviceBindings`.
- Analytics Engine is not in the table, and local writes are discarded. The Analytics SQL binding has no local implementation. **Stub both** behind a small interface.
- The `analytics` binding "always uses the remote service". `cloudflareTest` loads `wrangler.jsonc`, so that binding may need a Cloudflare login even in local tests. Unknown. The likely lever is the plugin's `remoteBindings` option, or a test-only config without `analytics`. **INFERRED.**
- `exports.default.fetch()` skips asset routing. Testing `run_worker_first` patterns needs `createTestHarness()` ([test server](https://developers.cloudflare.com/workers/testing/test-server/)) or `startDevWorker()` ([test APIs](https://developers.cloudflare.com/workers/testing/vitest-integration/test-apis/)).

### Multiple Workers

([configuration](https://developers.cloudflare.com/workers/testing/vitest-integration/configuration/))
Auxiliary workers "Cannot have TypeScript entrypoints. You must compile auxiliary Workers to JavaScript first." The doc's command is `wrangler deploy --dry-run --outdir dist`. That conflicts with the no-`wrangler deploy` rule, so bundle kartka-core with esbuild instead. Shape (**INFERRED**):

```ts
miniflare: {
  durableObjects: { ARTIFACT: { className: "Artifact", scriptName: "kartka-core" } },
  workers: [{
    name: "kartka-core",
    modules: true,
    scriptPath: "../core/dist/index.js",
    compatibilityDate: "2026-12-16",
    durableObjects: { ARTIFACT: { className: "Artifact", useSQLite: true } },
  }],
}
```

### Known issues

([known issues](https://developers.cloudflare.com/workers/testing/vitest-integration/known-issues/))
- No V8 coverage; use Istanbul.
- Fake timers do not fire alarms or change SQLite `CURRENT_TIMESTAMP`.
- Dynamic `import()` fails in handlers.
- Storage is isolated per test file and shared within a file.
- Consume response bodies. Use `using` for RPC results.

## 5. Durable Object SQLite and WebSocket API

### SQL

([SQLite storage API](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/))
- `ctx.storage.sql.exec(query, ...bindings)` returns a `SqlStorageCursor` with `next()`, `toArray()`, `one()`, `raw()`, `columnNames`, `rowsRead`, `rowsWritten`.
  - The final `rowsRead`/`rowsWritten` are what is billed. Index updates count as extra rows written.
  - Several statements are allowed. Bindings apply to the last one.
  - `BEGIN` and `SAVEPOINT` are not allowed. Consume cursors before any `await`.
- `ctx.storage.transactionSync(() => …)` is synchronous and rolls back on throw. `ctx.storage.sql.databaseSize` gives the size.
- JSON functions are allowlisted in workerd: `json`, `jsonb`, `json_extract`, `->`, `->>`, `json_set`, `json_patch`, `json_each`, `json_tree`, `json_group_array`, and more. FTS5 and math functions too. ([workerd sqlite.c++](https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite.c++))
- `WITHOUT ROWID`: not documented. workerd creates its own `_cf_KV` table `WITHOUT ROWID`. ([sqlite-kv.c++](https://github.com/cloudflare/workerd/blob/main/src/workerd/util/sqlite-kv.c++)) **INFERRED** supported. Verify in the first test.

### Alarms

([alarms](https://developers.cloudflare.com/durable-objects/api/alarms/))
- `getAlarm()`, `setAlarm(Date | number)`, `deleteAlarm()`.
- `alarm()` runs at least once. Retries back off exponentially from 2 s, up to 6 times.

### WebSockets

([DO state](https://developers.cloudflare.com/durable-objects/api/state/), [base class](https://developers.cloudflare.com/durable-objects/api/base/), [best practices](https://developers.cloudflare.com/durable-objects/best-practices/websockets/))
- `ctx.acceptWebSocket(ws, tags?)`: up to 10 tags, each up to 256 chars. Up to 32,768 WebSockets per DO. `ctx.getWebSockets(tag?)` lists them.
- `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(req, res))`: up to 2048 chars. It does not wake the DO. **Billing unverified (review, 2026-12-20):** the pricing page (footnote 3) says auto-responses add no wall-clock time; it does not say the incoming message is free. Only protocol pings (RFC 6455 5.5.2) are listed as not billed, and a browser cannot send those. Assume each app-level `ping` counts as an incoming message (1/20 request) until prototype P5 measures it. `getWebSocketAutoResponseTimestamp(ws)` reads the last reply time.
- `ws.serializeAttachment(v)` uses structured clone, max 16,384 bytes. Read it back with `ws.deserializeAttachment()`.
- Handlers: `webSocketMessage(ws, msg)`, `webSocketClose(ws, code, reason, wasClean)`, `webSocketError(ws, err)`. Protocol pings are answered without waking the DO.

### Subprotocol

The response header names "a single sub-protocol that the server selected". It "must be the first sub-protocol that the server supports". ([MDN](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-WebSocket-Protocol))
Workers sets it as a header on the 101 response. Local dev once dropped it (issue #1767, fixed in PR #1930, 2022). ([issue](https://github.com/cloudflare/workers-sdk/issues/1767))
Cloudflare docs do not state the echo rule: **INFERRED**. Echo only `kartka.v1`, never the token.

```ts
// apps/core/src/artifact.ts
import { DurableObject } from "cloudflare:workers";

export class Artifact extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec(
        "CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID",
      );
    });
    // Keepalive without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const offered = (request.headers.get("Sec-WebSocket-Protocol") ?? "").split(",").map((s) => s.trim());
    if (offered[0] !== "kartka.v1" || !offered[1]) return new Response("Bad protocol", { status: 400 });
    // offered[1] is the link token; it was checked by the caller before forwarding.
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, ["viewer"]);
    server.serializeAttachment({ level: "view" });
    return new Response(null, {
      status: 101,
      webSocket: client,
      headers: { "Sec-WebSocket-Protocol": "kartka.v1" },
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const cur = this.ctx.storage.sql.exec("SELECT v FROM kv WHERE k = ?", "x");
    const rows = cur.toArray(); // consume before any await
    void rows; void cur.rowsRead;
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string, wasClean: boolean): Promise<void> {}

  async alarm(): Promise<void> {}
}
```

## 6. TypeScript 7.1

### Removed vs 5.x

TS 7.0 "provides hard errors in the face of any flags and constructs deprecated in TypeScript 6.0". ([TS 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/), [TS 6.0](https://devblogs.microsoft.com/typescript/announcing-typescript-6-0/))

| Option | Status in 7.x |
| --- | --- |
| `target: es5` | Not supported. Lowest is ES2015. |
| `downlevelIteration` | Not supported (setting it at all errors). |
| `moduleResolution: node` / `node10` | Not supported. Use `bundler` or `nodenext`. |
| `moduleResolution: classic` | Not supported. |
| `module: amd`, `umd`, `systemjs`, `none` | Not supported. Use `esnext` or `preserve`. |
| `baseUrl` | Not supported. Write `paths` relative to the tsconfig. |
| `outFile` | Removed. |
| `esModuleInterop: false`, `allowSyntheticDefaultImports: false` | Cannot be set to `false`. |
| `alwaysStrict: false` | Cannot be set. |
| `module` keyword for namespaces | Error. Use `namespace`. |
| `import … asserts {}` | Error. Use `with {}`. |
| `/// <reference no-default-lib />` | Not respected. |
| `tsc file.ts` next to a `tsconfig.json` | Error unless `--ignoreConfig`. |

### New defaults

(same sources)
- `strict: true`, `module: esnext`, `target` = latest stable ES.
- `noUncheckedSideEffectImports: true`, `libReplacement: false`.
- `stableTypeOrdering: true`, and it cannot be turned off.
- `rootDir` = the tsconfig directory.
- **`types: []`**. `["*"]` restores the old behavior.
- `lib: ["dom"]` now includes `dom.iterable` and `dom.asynciterable`. (TS 6.0)

### TS 7.1 additions

([TS 7.1](https://devblogs.microsoft.com/typescript/announcing-typescript-7-1/))
- `--target es2026` and `--lib es2026` are stable. They add `Uint8Array.toBase64/fromBase64/toHex/fromHex`, `Map.getOrInsert`, `Error.isError`, `Array.fromAsync`, and `JSON.rawJSON`.
- New programmatic API. Import attributes in ambient modules. `--disableDynamicImportExtensionRewriting`.
- Regenerated DOM `lib.d.ts`. Stronger checks on distributive type parameters.

### Tooling

- TS 7.0 shipped no JS API. 7.1 ships a new, different one. Tools needing the old API can use `@typescript/typescript6` (binary `tsc6`) through an npm alias. ([TS 7.0](https://devblogs.microsoft.com/typescript/announcing-typescript-7-0/))
- Wrangler bundles with esbuild, and Vitest transforms through Vite, so neither needs the TS API. **INFERRED.**
- TS 7 with `wrangler types` output or `@cloudflare/workers-types`: no known incompatibility found. **NOT FOUND.** Run `wrangler types && tsc --noEmit` at stage 0 as a smoke test.

### Generated types

- `wrangler types` writes `worker-configuration.d.ts`. Add it to `compilerOptions.types`. With `nodejs_compat`, add `@types/node` and `"node"`. ([CF TS docs](https://developers.cloudflare.com/workers/languages/typescript/))
- The MCP SDK README says: "TypeScript ≥6.0 no longer auto-includes @types/* — add "types": ["node"] … (the published .d.mts references Buffer)". ([npm](https://www.npmjs.com/package/@modelcontextprotocol/server))
- The SDK root entry "never reaches `node:child_process` or any other Node builtin". ([packages](https://ts.sdk.modelcontextprotocol.io/v2/get-started/packages.html))
- Whether `nodejs_compat` is needed at runtime: **NOT FOUND**. Assume no, and add `@types/node` for types only.

### Recommended tsconfig

(**INFERRED** from the sources above)

```jsonc
// tsconfig.base.json
{
  "compilerOptions": {
    "target": "es2025",
    "module": "preserve",
    "moduleResolution": "bundler",
    "verbatimModuleSyntax": true,
    "isolatedModules": true,
    "noEmit": true,
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "skipLibCheck": true,
    "types": []
  }
}
```

```jsonc
// apps/core/tsconfig.json (Worker: no DOM lib, runtime types come from wrangler types)
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": { "lib": ["es2025"], "types": ["./worker-configuration.d.ts", "node"] },
  "include": ["src"]
}
```

```jsonc
// apps/shell/src/client/tsconfig.json (browser)
{
  "extends": "../../../../tsconfig.base.json",
  "compilerOptions": { "lib": ["es2025", "dom"] },
  "include": ["."]
}
```

`packages/proto` should use `lib: ["es2025"]` with no runtime types, so both sides can import it. Raise `es2025` to `es2026` only after workerd and the target browsers ship those methods. **INFERRED.**

## 7. Cloudflare Access by API

### Create the self-hosted app with Managed OAuth

`POST https://api.cloudflare.com/client/v4/accounts/{account_id}/access/apps`. ([API: create app](https://developers.cloudflare.com/api/zero-trust/access/applications/methods/create/))
- The self-hosted variant requires `domain` and `type: "self_hosted"`.
- Optional fields include `name`, `destinations` (supersedes `self_hosted_domains`), `session_duration` (default `"24h"`), `allowed_idps`, `auto_redirect_to_identity`, `app_launcher_visible`, `assertion_alg` (`RS256` or `ML-DSA-44`), `cors_headers`, `options_preflight_bypass`, and `policies`.
- `policies` takes reusable policy IDs or inline objects, not both.
- `oauth_configuration` (Beta):
  - `enabled`
  - `dynamic_client_registration { enabled, allow_any_on_localhost, allow_any_on_loopback, allowed_uris[] }`
  - `grant { access_token_lifetime, session_duration }`
  - `device_authorization { enabled }`
  - "Only compatible with OAuth clients that support RFC 8707."
- Durations "Must be in the format `300ms` or `2h45m`. Valid time units are ns, us (or µs), ms, s, m, h." Two weeks is `"336h"`, not `"14d"`.
- The response `result` includes `aud`, the AUD tag.

Token permissions: one of `Access: Apps Write`, `Zero Trust Write`, `Access: Apps and Policies Write`. The Managed OAuth page lists these for app updates. ([Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/))
The permissions reference says `Access: Apps Edit` (dashboard name; `Access: Apps Write` in the API list) "Grants write access to Cloudflare Access applications". `Access: Apps and Policies Edit` covers apps and policies. ([permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/))
No capture listed permissions for the create endpoint itself. That "write access" includes create is **INFERRED**. Use `Access: Apps and Policies Edit` so one token covers both the app and its policy.

Managed OAuth guidance (same page):
- Allowed redirect URIs may end with `/*`.
- Recommended access token lifetime is 5–15 min; recommended grant is 1–2 weeks.
- Do not enable it if your own server sends `WWW-Authenticate`.
- Non-browser clients get a `401` with `WWW-Authenticate` pointing at `https://<app-domain>/.well-known/oauth-authorization-server`.

```sh
curl "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/access/apps" \
  --request POST \
  --header "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  --json '{
    "type": "self_hosted",
    "name": "kartka-mcp",
    "domain": "mcp.kartka.example.com",
    "session_duration": "24h",
    "policies": [
      { "name": "owner", "decision": "allow", "include": [{ "email": { "email": "<OWNER_EMAIL>" } }] }
    ],
    "oauth_configuration": {
      "enabled": true,
      "dynamic_client_registration": {
        "enabled": true,
        "allow_any_on_localhost": true,
        "allow_any_on_loopback": true,
        "allowed_uris": ["<client redirect URIs, see A-mcp.md / B-cloudflare.md>"]
      },
      "grant": { "access_token_lifetime": "15m", "session_duration": "336h" }
    }
  }'
# Read .result.aud from the response and put it in ACCESS_AUD.
```

### Reusable policy

Alternative to an inline policy: `POST /accounts/{account_id}/access/policies` with `{"name":"owner","decision":"allow","include":[{"email":{"email":"<OWNER_EMAIL>"}}]}`. Permissions: `Access: Policies Write`, `Zero Trust Write` or `Access: Apps and Policies Write`. ([API: create policy](https://developers.cloudflare.com/api/zero-trust/access/policies/methods/create/))

### What reaches the Worker

- "When a client presents an opaque token to your application, Cloudflare resolves the token into the user's identity on the backend and forwards a signed assertion to your origin. From your origin's perspective, the request looks the same as a browser-authenticated request." ([Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/))
- `ctx.access` is set when Access authenticated the direct invocation: `await ctx.access.getIdentity()` gives `identity.email`, and `ctx.access.aud` is set. ([Workers + Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/))
  - It is `undefined` otherwise.
  - It does not pass through service bindings or RPC.
  - Over WARP only `aud` is filled.
- Whether `ctx.access` is filled for Managed OAuth bearer requests: **INFERRED** yes, from "looks the same". Verify in P1.
- **Primary check:** verify `Cf-Access-Jwt-Assertion` with jose. ([validate JWT](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/))
  - JWKS is at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`.
  - Keys rotate every 6 weeks. Old keys stay valid for 7 days.

```ts
// apps/core/src/access.ts
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { AuthInfo } from "@modelcontextprotocol/server";

let jwks: JWTVerifyGetKey | undefined; // per-isolate cache of the key set

export async function verifyAccess(request: Request, env: Env): Promise<AuthInfo | null> {
  const token = request.headers.get("cf-access-jwt-assertion");
  if (!token) return null;
  jwks ??= createRemoteJWKSet(new URL(`${env.ACCESS_TEAM_DOMAIN}/cdn-cgi/access/certs`));
  try {
    const { payload } = await jwtVerify(token, jwks, {
      issuer: env.ACCESS_TEAM_DOMAIN,
      audience: env.ACCESS_AUD,
    });
    const email = typeof payload["email"] === "string" ? payload["email"] : null;
    if (!email) return null;
    const info: AuthInfo = { token, clientId: String(payload.sub ?? email), scopes: [], extra: { email } };
    if (payload.exp !== undefined) info.expiresAt = payload.exp;
    return info;
  } catch {
    return null;
  }
}
```

## 8. Workers Analytics Engine

### Write

([get started](https://developers.cloudflare.com/analytics/analytics-engine/get-started/), [limits](https://developers.cloudflare.com/analytics/analytics-engine/limits/))
- `env.OPENS.writeDataPoint({ blobs: [...], doubles: [...], indexes: [...] })`. Do not await it.
- Limits: 20 blobs, 20 doubles, 1 index (≤ 96 bytes). Blobs total ≤ 16 KB per point. 250 points per invocation.
- Retention: "Data written to Workers Analytics Engine is stored for three months."
- Sampling is by index. Use `SUM(_sample_interval)` instead of `COUNT()`. ([SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/))

```ts
env.OPENS.writeDataPoint({ indexes: [artifactId], blobs: [linkId, kind, country], doubles: [1] });
```

### Read, option A (recommended): Analytics SQL binding, no token

([Workers binding](https://developers.cloudflare.com/analytics/sql-api/workers-binding/))
- `env.ANALYTICS_SQL.query({ query, params })` returns `{ data, rows, statistics }`.
- Analytics Engine datasets are addressed as `events.analyticsEngine."<dataset>"`.
- No `FORMAT` clause. No `accountTag`/`zoneTag` predicate. Errors carry a boolean `retryable`.
- No local implementation: mock it in tests.
- The column names `index1`, `blob1`… under this dialect are **INFERRED** to match the REST API.

```ts
const res = await env.ANALYTICS_SQL.query({
  query: `SELECT timestamp, blob1 AS link, blob2 AS kind
          FROM events.analyticsEngine."kartka_opens"
          WHERE index1 = $id AND timestamp >= $since
          ORDER BY timestamp DESC LIMIT 100`,
  params: { id: artifactId, since: new Date(Date.now() - 30 * 864e5).toISOString() },
});
```

### Read, option B: REST SQL API

([SQL API](https://developers.cloudflare.com/analytics/analytics-engine/sql-api/))
- `POST https://api.cloudflare.com/client/v4/accounts/<account_id>/analytics_engine/sql`. The body is the SQL text. Send `Authorization: Bearer <token>`.
- Token permission: `Account | Account Analytics | Read`.
- Columns: `dataset`, `timestamp`, `_sample_interval`, `index1`, `blob1..20`, `double1..20`. Example filter: `WHERE timestamp > NOW() - INTERVAL '1' DAY`.

```sh
curl "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID/analytics_engine/sql" \
  --header "Authorization: Bearer $AE_READ_TOKEN" \
  --data "SELECT blob1, SUM(_sample_interval) AS opens FROM kartka_opens WHERE index1 = 'abc' AND timestamp > NOW() - INTERVAL '30' DAY GROUP BY blob1"
```

## 9. Open items

1. Does `cloudflareTest({ wrangler: { configPath } })` turn `exports.<Class>.storage: "sqlite"` into SQLite storage? If not, use `migrations.new_sqlite_classes` or the Miniflare `useSQLite: true` override.
2. `WITHOUT ROWID` in DO SQLite: **INFERRED** supported. Verify in the first test.
3. `ctx.access` under Managed OAuth bearer tokens: **INFERRED**. Verify in P1. jose verification of `Cf-Access-Jwt-Assertion` stays the primary check.
4. WebSocket through service bindings: **NOT FOUND**. Not needed, because the design uses a `script_name` DO binding.
5. TS 7.1 with `wrangler types` output: **NOT FOUND**. Smoke-test at stage 0.
6. Building kartka-core as JS for kartka-shell tests: the documented path is `wrangler deploy --dry-run`. Use esbuild unless the coordinator allows dry-run.
7. Analytics SQL binding: AE column naming is **INFERRED**, and it cannot run locally.
8. Whether the MCP SDK needs `nodejs_compat` at runtime: **NOT FOUND**.
9. Local dev of two Workers with a cross-Worker DO binding: the docs say run the external Worker "in a separate process". Running multiple `-c` configs in one `wrangler dev` is **INFERRED**.
10. The remote-only `analytics` binding in `wrangler.jsonc` may force a Cloudflare login during `vitest`. Possible fixes are `remoteBindings` or a test config without it. **INFERRED.**
11. `Sec-WebSocket-Protocol: kartka.v1` echo in the 101 from a DO: MDN requires it, Cloudflare docs are silent. Verify in a test.
