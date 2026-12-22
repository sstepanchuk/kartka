# kartka: development, tests and deploy

Version 1, 2026-12-20. Every command below was run on this repo unless it is marked **[not run]** (deploy
steps) or **[to verify]** (needs the live prototype). Architecture: `docs/ARCHITECTURE.md`; module ownership
and contracts: `docs/MODULES.md`.

## 1. Requirements

- Node 24 or newer (tested with 24.14.1) and pnpm 12.25.1 (`packageManager` in `package.json`).
- TypeScript 7.1.2 (`tsc`, the native compiler) is a dev dependency; nothing else needs installing.
- No Cloudflare login is needed for tests or local dev: tests run with `remoteBindings: false`, and the dev
  scripts pass `--local`.

## 2. Tests

From the repo root:

```sh
pnpm install
pnpm -r typecheck   # proto, core (src + test), shell (worker, client, scripts, test projects)
pnpm -r test        # core, then shell
pnpm build          # pnpm configure (section 4), then static/shell.js and core's src/generated/*.gen.ts
node_modules/.bin/tsc --noEmit -p scripts/smoke/tsconfig.json   # the smoke script (section 5)
```

`typecheck` and `test` build the generated files first, and the build runs `pnpm configure` first. So tests use
`kartka.config.json` when it exists, and `kartka.config.example.json` when it does not. Tests take every host and
name from the generated `deploy.gen.ts`, so they pass with either; a fresh clone tests with the example.
To test with the example while a local config exists: `KARTKA_CONFIG=kartka.config.example.json pnpm -r test`
(the path is relative to the repo root), then `pnpm configure` to go back to the local config. `typecheck` also runs
`wrangler types` (`pnpm types` in each Worker), which writes `apps/*/worker-configuration.d.ts`; that file is
generated and not committed. Tests do not need it. Run `pnpm types` after `pnpm install` and after any change to a
template or the config so the editor has the `Env` types; it needs no login or network (it runs `pnpm configure`
first). One package: `pnpm --filter @kartka/core test`, `pnpm --filter @kartka/shell test`. One file:
`cd apps/core && npx vitest run test/store.test.ts`.

| Package | Runner | What it covers |
|---|---|---|
| `@kartka/core` | vitest in workerd (`@cloudflare/vitest-plugin`), loads `apps/core/wrangler.jsonc` | tokens, store, Artifact/Space DOs, sockets, alarm, u.kartka, MCP and Access, host routing, query parity |
| `@kartka/shell`, project `workerd` | kartka-shell Worker in workerd with **kartka-core as an auxiliary Worker** (bundled from `apps/core/src` by `vitest.config.ts`) | `/ws`, `data.json`, uploads against the real DOs, and the end-to-end test |
| `@kartka/shell`, project `dom` | happy-dom | browser shell, rt, and rt with the real shell over one bridge |
| `@kartka/shell`, project `node` | node | the build script and `scripts/configure.ts` |

**End-to-end test** (`apps/shell/test/worker/e2e.test.ts`). One flow across both Workers, with every token and
URL taken from server responses:

1. MCP `kartka_publish` with a signed Access assertion. The key pair is made per run in
   `apps/shell/vitest.config.ts`, and kartka-core fetches the JWKS through a test `outboundService`, so
   production code has no test hook.
2. `link_create` (level `data`), then two sockets through kartka-shell's `/ws` get `welcome`.
3. A write gives `ack` to the writer and `changes` to the other socket.
4. MCP `data_query` and `data.json` see the write, and an MCP `data_write` reaches both sockets.
5. u.kartka serves `index.html` with rt inlined first in `<head>` and the ARCHITECTURE 10.1 headers.
6. An upload through `/api` is served from u.kartka and listed by `files_list`.
7. `/open` returns an owner token that opens a socket.
8. `link_revoke` sends `bye revoked` and close 4000 to both sockets and to a new one. After it, `data.json`,
   uploads and the MCP link ref answer `revoked` (410).

A second test covers members: the author adds an editor by email (`member_add`); the editor's `/open` and socket
work; the editor leaves (`member_remove` with their own email) and gets `bye revoked`/4000, then 404 on `/open`
and no row in `kartka_list`; added again and removed by the author, the new socket gets `bye revoked`.

The same file checks the shell's rules against the real DO: writes and subs at full `AnswerPacer` speed get no
4429; random pairs of writes and their `coalesce` give the store the document `applyOp` predicts; a reconnecting
tab's resend with the same `wid` answers `replayed` and sends no `changes`; and anything before `hello`, or a
second `hello`, closes the socket with 4400.

A fourth group covers the chat card (M4, ARCHITECTURE 9.7) with the card's steps done by hand: the card `_meta`
in tools/list; `resources/read` gives the built viewer with its MIME type and CSP; `viewer_open` as the member and
by a person's link (from `kartka_show`) gives sessions that open `/ws` from a card origin; data flows both ways; an
upload with the session gets CORS headers; a forged, another artifact's or an expired session is 401; a republish
sends `reload` to every card and the tab; `link_revoke` closes the link's card while the member's cards stay.

Other integration tests: `apps/shell/test/dom/bridge-integration.test.ts` (real rt and real shell),
`apps/shell/test/dom/viewer-bridge.test.ts` (real rt in the real chat viewer, only the host, socket and fetch faked)
and `apps/core/test/query-parity.test.ts` (proto `query.ts` against the real `DocStore`).

Test keys are fixed in the two `vitest.config.ts` files; they are not secrets.

## 3. Local dev (both Workers)

### Secrets for local dev

Copy `apps/core/.dev.vars.example` to `apps/core/.dev.vars` and `apps/shell/.dev.vars.example` to
`apps/shell/.dev.vars`. Use the **same three values in both**: kartka-shell checks the MACs that kartka-core mints.
kartka-core also needs `K_IMAGE` (the image proxy's key); kartka-shell does not.

```sh
openssl rand -base64 32   # once per key: K_LINK, K_CONTENT, K_VIEW, K_IMAGE (at least 32 characters)
```

`.dev.vars` is git-ignored. Never commit it.

### Start the Workers

Use three terminals, or four for the image proxy. Start kartka-core first, because kartka-shell finds its Durable
Objects through the local dev registry. Each script runs `pnpm configure` before wrangler, so the hosts are the
configured ones (section 4).

```sh
pnpm dev:core      # kartka-core as mcp.kartka on http://localhost:8787 (Durable Objects live here)
pnpm dev:content   # kartka-core as u.kartka on http://localhost:8789 (Worker name <workers.core>-content)
pnpm dev:images    # kartka-core as img.kartka on http://localhost:8790 (Worker name <workers.core>-images)
pnpm dev:shell     # kartka-shell on http://localhost:8788 (static shell, /ws, /api, data.json)
```

How the setup works:

- **Shared state.** All three use `--persist-to <repo>/.wrangler/state`. kartka-shell's uploads and MCP's
  published files land in the same local R2 that u.kartka reads.
- **One host per process.** Locally, `wrangler dev` presents every request to the Worker under its first route
  (`--infer-origin-from-routes`), so one kartka-core process answers only as mcp.kartka. `dev:content`
  (`scripts/dev-content.ts`) runs a second copy with `--local-upstream <hosts.content>` from the config, and
  `dev:images` the same script with `--local-upstream <hosts.images>`. Each uses its own Worker name so it does not
  take kartka-core's place in the dev registry, and only the first process's Durable Objects are used. Pages served
  locally still name the configured images host in their proxy URLs; the smoke test's `--images` flag moves them.
- **Rebuilds.** Each process runs the generated-file build through the `build` hook in `wrangler.jsonc`. The hook
  passes `--from-wrangler`: if `kartka.config.json` changed after wrangler read `wrangler.jsonc`, the build stops
  and asks for a restart.

What was checked locally with these three scripts and throwaway `.dev.vars` files, using Node's global
`fetch` and `WebSocket`:

- **Shell (8788).** `GET /<id>/<token>/` gives 200 with the shell CSP.
- **Socket.** `/ws/<id>` with a valid link MAC upgrades with `kartka.v1`. kartka-core's DO answers across processes:
  `bye deleted` and close 4000 for an artifact that does not exist. A forged token never upgrades (close 1006).
- **`data.json`.** A valid MAC gives the DO's `{"error":"not_found"}` 404; a forged token gets 404 without
  touching the DO.
- **u.kartka (8789).** Anything without a valid content token gets the uniform 404 with the files CSP. POST gets
  405 with `Allow: GET, HEAD`.
- **mcp.kartka (8787).** Every path answers 401 without an Access assertion.
- **Shared R2.** An object put into local R2 while the processes ran was served by u.kartka. A valid content token
  (minted by hand with the dev `K_CONTENT`) gave 200, `text/html; charset=utf-8`, rt inlined first in `<head>`
  and the 10.1 CSP. To put a page into local R2 by hand:

  ```sh
  cd apps/core
  npx wrangler r2 object put <r2Bucket>/a/<id>/<rev>/index.html --local --persist-to ../../.wrangler/state \
    --file index.html --content-type text/html
  ```

What does not work locally, on purpose:

- **MCP needs a real Access assertion.** There is no bypass, so nothing can publish locally, and the full flow
  runs in the end-to-end test instead.
  - With the Access app live, `cloudflared access token -app=https://<mcp host>` should print an
    assertion. Send it as `Cf-Access-Jwt-Assertion` to `http://localhost:8787/mcp`. jose fetches the team's
    real JWKS, and `access.aud` in `kartka.config.json` must hold the app's AUD. **[to verify]**
- **The agent page cannot be shown in a local browser.** The CSPs name the configured origins:
  `frame-ancestors https://<shell host>` on u.kartka, and `frame-src https://<content host>` in `_headers`.
  URLs minted by MCP also use those hosts. Browser checks happen on the deployed hosts (P3).

Stop the processes with Ctrl-C. To wipe local state, delete `.wrangler/state` at the repo root.

## 4. Configuration and secrets for production

### The deployment config

Every value that belongs to one deployment lives in `kartka.config.json` at the repo root. The file is
git-ignored. `kartka.config.example.json` is tracked and has the same shape with fake values. Start a new
deployment from a copy of it:

```sh
cp kartka.config.example.json kartka.config.json   # then put in your own values
pnpm configure                                     # writes the files below; pnpm build runs it too
```

| Key | What it is | Used for |
|---|---|---|
| `workers.core`, `workers.shell` | Worker script names | `name` in each `wrangler.jsonc`; kartka-shell's `script_name` for the two DO bindings |
| `zone` | Cloudflare zone of the four hosts | checks that each host is in it; the image proxy refuses it; tests |
| `hosts.shell` | the shell for people with a link | kartka-shell's custom domain, CSPs, links, the WebSocket |
| `hosts.mcp` | MCP and owner sign-in, behind Access | kartka-core's first custom domain, `/open/<id>` |
| `hosts.content` | untrusted agent HTML and files | kartka-core's second custom domain, CSPs, `dev:content` |
| `hosts.images` | the image proxy for images from other sites (ARCHITECTURE 9.9) | kartka-core's third custom domain, `img-src` in the agent CSPs, the viewer's `resourceDomains` |
| `access.teamDomain` | `<team>.cloudflareaccess.com` | var `ACCESS_TEAM_DOMAIN` |
| `access.aud` | AUD tag of the Access app on `hosts.mcp` (64 hex) | var `ACCESS_AUD`; a wrong value makes every MCP request answer 401 |
| `r2Bucket` | R2 bucket, shared by both Workers | `bucket_name` in both configs |
| `opensDataset` | Analytics Engine dataset of the opens log | the OPENS binding and `link_log`'s SQL |

`scripts/configure.ts` checks the file and refuses unknown keys and malformed values. Then it writes these
git-ignored files:

- `apps/core/wrangler.jsonc` and `apps/shell/wrangler.jsonc`, from `wrangler.template.jsonc` in each app.
- `apps/shell/static/_headers`, from `apps/shell/_headers.template`.
- `apps/core/src/generated/deploy.gen.ts`, the values that code and tests import. Code reads the hosts through
  `apps/core/src/hosts.ts`.

It writes only the files that changed. `$KARTKA_CONFIG` names another config file, relative to the repo root.
Without `kartka.config.json` the example is used, so a fresh clone builds and tests. Do not deploy the example:
wrangler's build hook (`--from-wrangler`) refuses it, and also any config with an all-zero `access.aud` or a zone
under `example.com`. `pnpm dev:core`, `dev:content`, `dev:shell` and `types` (run by `typecheck`) set
`KARTKA_ALLOW_EXAMPLE=1`, because `wrangler dev` and `wrangler types` run the same hook and deploy nothing. Set it
yourself only for a local `wrangler dev` or a `wrangler deploy --dry-run`.

What stays in the templates on purpose: the Durable Object class names, the migration tag `v1`, the binding
names and the compatibility date. Stored data depends on them, so no deployment changes them.

### Secrets

| Worker | Secret | Notes |
|---|---|---|
| kartka-core | `K_LINK`, `K_CONTENT`, `K_VIEW`, `K_IMAGE` | at least 32 characters each (`MIN_SECRET_LENGTH`); `openssl rand -base64 32` |
| kartka-shell | `K_LINK`, `K_CONTENT`, `K_VIEW` | the **same values** as kartka-core; kartka-shell has no `K_IMAGE` |

`K_VIEW` signs the chat viewer's view sessions (ARCHITECTURE 4.7): kartka-core mints them in `viewer_open`,
kartka-shell checks them on `/ws` and `/api`. It is in `secrets.required` of both Workers. Before a deploy, check with
`wrangler secret list` in `apps/core` and in `apps/shell` that both Workers have it, with the same value.

- **The Access app** on `hosts.mcp`: self-hosted, with Managed OAuth (DCR) and a policy that lists the owners'
  emails. Its AUD tag goes into `access.aud`.
- **Rotating a key revokes everything signed with it.**
  - `K_LINK` revokes every link and owner token.
  - `K_CONTENT` revokes every open frame's content token; shells fetch a new one on reconnect.
  - `K_VIEW` stops new chat sockets for at most 10 minutes: cards get a new session from `viewer_open`.
  - `K_IMAGE` breaks every proxied image until its page is served again: the u.kartka cache key holds the key's
    id, so the next serve signs with the new key. Open pages show broken images until they reload. Images already
    in the edge cache under old URLs are not reachable from new pages.
- **Resources:**
  - The R2 bucket `r2Bucket`, shared by both Workers.
  - The Analytics Engine dataset `opensDataset`. It is made on the first write.
  - The `analytics` (Analytics SQL) binding.
  - Custom domains from `routes`: `hosts.mcp`, `hosts.content` and `hosts.images` on kartka-core, `hosts.shell` on
    kartka-shell.
  - An R2 lifecycle rule that deletes staged agent uploads (prefix `up/`) after 1 day (section 5).

## 5. Deploy order

**First deploy: 2026-12-21.** Secrets went in with `wrangler deploy --secrets-file` (a local JSON file with
`K_LINK` and `K_CONTENT`, never committed); `secrets.required` did not block it. The certificates for the two
second-level hostnames (mcp.kartka, u.kartka) were issued about 3 minutes after the deploy; until then TLS failed.
`cloudflared access login https://<mcp host>` works with the Managed OAuth app, and
`scripts/smoke/smoke.ts` passed 28 of 28 checks against production in 7.8 s.

kartka-core goes first, because kartka-shell binds its Durable Object classes by
`script_name` and the classes must exist.

0. **Configure.** Fill in `kartka.config.json` (section 4) and run `pnpm configure`, or `pnpm build`, which runs it.
   Check that `apps/*/wrangler.jsonc` name your Workers and hosts. Every `wrangler` command below reads them.
1. **Create the bucket** once: `pnpm --filter @kartka/core exec wrangler r2 bucket create <r2Bucket>`.
2. **Create the Access app.** Make a self-hosted application for `hosts.mcp` with Managed OAuth
   (DCR) and a policy listing the owners' emails. Allow the claude.ai, localhost and loopback callbacks.
   Put its AUD tag in `access.aud` in `kartka.config.json`, and its team domain in `access.teamDomain`. Then run
   `pnpm configure` again.
3. **Set kartka-core's secrets**: `cd apps/core && wrangler secret put K_LINK`, then the same for `K_CONTENT` and
   `K_VIEW`.
   If the first deploy refuses because `secrets.required` lists secrets the Worker lacks, deploy
   with `wrangler deploy --secrets-file <file>` instead; this flag exists in the installed wrangler 4.176.0.
   Whether the refusal happens is **[to verify]**.
4. **Deploy kartka-core**: `pnpm --filter @kartka/core exec wrangler deploy`. This creates the `ArtifactDO` and
   `SpaceDO` classes (migration `v1`, SQLite) and the two custom domains.
5. **Set kartka-shell's secrets**: `cd apps/shell && wrangler secret put …`, with the same three values.
6. **Deploy kartka-shell**: `pnpm --filter @kartka/shell exec wrangler deploy`.
7. **Smoke test**:
   - `https://<mcp host>/mcp` without sign-in gives Access's 401 and OAuth challenge.
   - `https://<content host>/x` gives 404.
   - `https://<shell host>/x/y/` gives the shell page.
   - Then connect an MCP client (P1).
   - Then run `node scripts/smoke/smoke.ts` (usage in its header; it needs an Access app token and takes the hosts
     from the generated `deploy.gen.ts`, so run `pnpm configure` first). It publishes a test artifact (an HTML page
     and a binary file) and checks MCP (`data_write` and its `writeId` retry, `kartka_read` of text and of a binary
     file), the link page, two sockets, u.kartka, a republish, `data.json`, an upload and link revocation, then moves
     the artifact to the trash. Before the rename it passed 28 of 28 checks against production; the renamed script
     is only typechecked so far.

**M4 deploy (the chat card), what the owner does.** First deployed 2026-12-21, with `--secrets-file` holding `K_LINK`,
`K_CONTENT` and `K_VIEW`; smoke 28/28. The steps below stay as the procedure for the next deploys.

1. **`K_VIEW` in both Workers.** It is in production since 2026-12-21 and in the local secrets file. Check with
   `wrangler secret list` in `apps/core` and in `apps/shell` that both list it, with the same value. If one lacks
   it, put the same value there (`wrangler secret put K_VIEW`, or deploy with `--secrets-file`). Without it the
   deploy refuses (`secrets.required`), or the shell answers 401 to every card socket.
2. **Build and check:** `pnpm build`, `pnpm -r typecheck`, `pnpm -r test`. The build writes the viewer into
   `apps/core/src/generated/viewer.gen.ts`; kartka-core serves it, so build before deploying kartka-core.
3. **Deploy kartka-core first**, then kartka-shell, as always. Link mode works at every moment between the two: the DO
   takes link and owner claims as before, and the new rt measures the chat way only when the port message carries
   `base`, which the old shell never sends. Cards need both Workers: until kartka-shell is new, its Worker refuses
   view sessions, and a card shows "Cannot connect." and keeps trying.
4. **Smoke:** `node scripts/smoke/smoke.ts` (section 5 step 7) for link mode, then the phone check below.
5. **Phone check, on Android, in Duet and in the regular chat** (section 6 has the full M4 list):
   - Ask Claude to publish a small page with a checkbox list. A card shows under the `kartka_publish` call, with the
     page live in it.
   - Tick a box in the card. Open the same artifact by link in a browser: the tick is there at once. Tick another
     one in the browser: it shows in the card at once.
   - Ask Claude to change the page and publish again. Every card of the artifact in the chat, the older one too,
     reloads with the new page, and the ticks stay.
   - Ask for a long page (taller than the screen). The card shows its top 500 px, a fade and "Open fully". Tap it:
     the page opens full screen and scrolls; going back shows the clipped card again.
   - Ask Claude to `kartka_show` an existing artifact: a card shows for it.
   - Before any use on web, Desktop or iOS: the blocking probe of section 6 (a message from the page frame to `top`
     must do nothing).

**Moving a deployment from the old working name to kartka** (ARCHITECTURE 16 item 38). Do this once, for the
first deploy after the rename.

1. **Before.** With the old tools (`art_list`, then `art_read` of each HTML and `.js` file), check every
   artifact of every owner. Note each one whose code calls the old page global (`art.use(`, `art.me(`,
   `window.art`) or tests the error name `ArtError`. Each owner sees only their own and shared artifacts, so
   each owner runs this, or an R2 listing of `a/` gives every artifact. Trashed artifacts cannot be read or
   edited and show nothing; move one only if it is restored (`kartka_restore`).
2. **Deploy kartka-core, then kartka-shell at once.** Between the two, every socket upgrade fails, because the
   claims header between the Workers changed name.
3. **Move the pages.** For each noted file: `kartka_read`, then `kartka_edit` (one file per call, `path` for a
   file other than `index.html`) with `kartka.use(`, `kartka.me(`, `window.kartka` and `KartkaError` in place of
   the old ones. Each `old` text must occur exactly once in the file, so take enough of the line around each
   call. Pages that use only `claude.use` need nothing. Until this step a noted page shows no data.
4. **Tell the people.** Open tabs and chat cards must reload. Cards in Claude conversations from before the
   deploy stop working, because the viewer URI changed; `kartka_show` makes a new card. MCP clients ask again
   for tool permissions, because the tool names changed. For up to 1 h a cached upload may download without its
   file name.

**Images from other sites and agent uploads (ARCHITECTURE 9.8, 9.9; decisions 53–57), what the owner does.**
**Deployed on 2026-12-22**, and the live smoke passed 35 of 35 (ARCHITECTURE 16 item 42). After it, **never roll back** to a
version from before this deploy: the `Space` DO schema is at v3, and older code refuses it. Fix forward. The steps
stay as the procedure for a new deployment.

1. **Config.** Add `hosts.images` to `kartka.config.json`: a fourth host in the zone, different from the other
   three (the example uses `img.kartka.example.com`). Run `pnpm configure`. The build refuses a config without it.
2. **`K_IMAGE` in kartka-core only.** Use 48 random bytes in base64url (64 characters), the same shape as the other
   keys. Then `cd apps/core && wrangler secret put K_IMAGE`, or add it to the `--secrets-file`. It is in
   kartka-core's `secrets.required`, so the deploy refuses without it. kartka-shell does not get it: deploy the
   shell with a second secrets file that holds only `K_LINK`, `K_CONTENT` and `K_VIEW`.
3. **R2 lifecycle rule** for staged uploads, once:
   `pnpm --filter @kartka/core exec wrangler r2 bucket lifecycle add <r2Bucket> expire-staged-uploads up/
   --expire-days 1`. The `Space` DO refuses uploads older than 24 hours on its own; the rule removes the bytes
   of uploads nobody used. Check it with `wrangler r2 bucket lifecycle list <r2Bucket>`. Add it before or with
   the core deploy: a person who never calls `kartka_upload` again leaves staged bytes that only the rule removes.
4. **Build and check:** `pnpm build`, `pnpm -r typecheck`, `pnpm -r test`, with the real config and with
   `KARTKA_CONFIG=kartka.config.example.json`.
5. **Deploy kartka-core first** (the `Space` DO schema migrations v2 and v3 run in SQL on each DO's first wake;
   no wrangler `migrations` entry is needed, since no class is added or renamed; the new custom domain for
   `hosts.images` gets its certificate a few minutes after the deploy), **then kartka-shell** (`/up/*` in
   `run_worker_first`; its `/api` route calls the new `ArtifactDO.canUpload`, which only the new core has).
   Between the two, `kartka_upload` answers URLs that the old shell serves as its SPA page, so do the two deploys
   together.
6. **Smoke.** `https://<images host>/x` gives 404. `node scripts/smoke/smoke.ts` now also declares an upload, PUTs a
   small JPEG with fake GPS as `curl` would, publishes it as `{path, upload}`, checks that the stored file has no
   GPS and keeps Orientation 6, republishes with `{keep}` and checks the proxy. The proxy's fetch of the outside
   image (a GitHub avatar) is a SOFT check: if that site fails, the line says SOFT and the run still passes. Then by
   hand: publish a page with an `<img>` from another https site and one set from JS; both show by link and in a
   card, and the page source (`kartka_read`) still has the original URLs. Upload a real phone photo with location
   through `kartka_upload` and `curl`; publish it; the served file has no GPS (`exiftool` or any Exif viewer) and
   keeps its orientation.
7. **Duet.** The agent's sandbox in Claude Duet reaches the internet only through its allowed-domains list. Add the
   shell host (`hosts.shell`) there once, in the Claude or Duet settings. Without it `curl` fails with a proxy 403
   or "connection refused", and the guide tells the agent to ask the person for exactly this.


**Moving a deployment to new Worker names, a new bucket or new hosts** (ARCHITECTURE 16 item 44). The owner's
deployment did this on 2026-12-22. It moved to the example names and to a new subdomain. Change
`kartka.config.json` first, then:

1. **Back up first.** Read every artifact over MCP, the trashed ones too: the text files, the link list, the
   uploads list, and the docs from a socket `welcome`. Grep the backup for the old hosts: pages and data must not
   hold absolute URLs to them.
2. **Access.** Add the new MCP host to the same Access app as a second destination, so the AUD stays the same.
   Read the AUD back. Remove the old host after the cutover. A `cloudflared` app token from the old host still
   works on the new one, because the AUD is the same.
3. **Make the new bucket in the same location, with the `up/` lifecycle rule.** Copy every object with a
   throwaway Worker that binds both buckets. It must keep `httpMetadata` and `customMetadata`: `sha256` and
   `cleaned` steer republishing. Compare the key count, the sizes, the etags, the content types and the custom
   metadata. After the cutover, copy the objects that are still missing.
4. **Move the Durable Objects with a transfer migration** in a one-off config that is never committed. It is a
   copy of the generated `apps/core/wrangler.jsonc` whose `migrations` entry is
   `{ "tag": "v1", "transferred_classes": [{ "from": "ArtifactDO", "from_script": "<old core>", "to":
   "ArtifactDO" }, { "from": "SpaceDO", "from_script": "<old core>", "to": "SpaceDO" }] }`. Deploy it with
   `wrangler deploy -c <file> --secrets-file <file>`.

   Check through the API (`/workers/durable_objects/namespaces`) that the same namespace ids now belong to the
   new core. Later deploys use the normal generated config: its tag `v1` is already applied, so nothing runs
   again. A rehearsal on two scratch Workers showed that the SQL rows, the alarm and the object id survive the
   transfer, and also the deletion of the old Worker.
5. **Deploy the new shell.** Run the smoke test, open the old pages, and back up again. Compare the new backup
   with the first one.
6. **Delete the old Workers**, but only after the namespace check in step 4. Keep the old bucket until the owner
   says to delete it: deleting it cannot be undone.
7. **Tell the people.**
   - In Claude and Duet, add the MCP connector again with the new URL and grant the tools again.
   - In Duet, replace the shell host in the allowed domains.
   - In links that were given out, change only the host.
   - Chat cards in older conversations stop working.
   - The opens log in Analytics Engine cannot be moved, so `link_log` shows only opens after the move.
8. **Note:** a Mac that looked up a new host before it existed keeps "no such host" in its DNS cache for a while.
   `curl --resolve` or a resolver such as 1.1.1.1 gets around it.

Later changes:

- **Changing a DO class or adding a migration.** Deploy kartka-core first.
- **Deleting a class.** It is blocked while kartka-shell still binds it (F-build-facts 3).
- **Changing the rt runtime.** This changes `RT_VERSION` and therefore the u.kartka cache key, so no purge is
  needed.

## 6. Still to check on the live prototype **[to verify]**

From ARCHITECTURE 13 (P1–P7) and from integration:

- **P1, Access Managed OAuth.**
  - claude.ai, the Claude apps, Claude Code and Gemini CLI connect through DCR and see the owner's email.
  - The browser `Origin` allow-list on `/mcp` (`claude.ai`, `claude.com`) does not refuse real clients.
  - Modern clients send `Mcp-Method` and `Mcp-Name`, which SDK 2.6.0 requires.
- **P2, browser sign-in.** `/open/<id>` works on a host with Managed OAuth, for the author and for an editor
  added with `member_add`.
- **P3, frame isolation in real browsers.**
  - `document.referrer`, `document.baseURI` and `location.ancestorOrigins` in the frame hold no link token.
  - Fonts, modules and `fetch` work from the opaque origin.
  - Whether the shell's `frame-src` blocks the frame from navigating to a foreign site.
  - `link.open` from a port message keeps user activation (User Activation v2), so the popup opens.
  - Links on the deployment's domain get through Telegram, WhatsApp and mail filters.
- **P4.** Whether static assets can be limited to one host, which would allow one Worker instead of two.
- **P5, Durable Object costs, measured in production.**
  - One row written per document change. Tests count 1 locally.
  - A hibernated DO bills no duration.
  - The 50-second `ping` answered by `setWebSocketAutoResponse` is not billed as a DO request.
- **P6, MCP Apps: done on Android 2026-12-21** (ARCHITECTURE 16 items 30–31; the raw records are
  kept privately and are not published). The card shows
  in Claude Duet and in the normal chat. Fullscreen, open-link, the card's `tools/call` to an app-only tool, `fetch`
  and `wss` to the shell host work, with no CSP violation. `ui/message` is refused in Duet. The temporary probe
  is removed from the code.
  - Still open: claude.ai web, Desktop (macOS, Windows), iOS and incognito; how long a socket stays open (idle, app
    in the background, card scrolled far away); `resourceDomains` (CDN, fonts, `u.kartka`); the `srcdoc` child frame
    with `<base>`; calls from the child frame to `parent`/`top`; whether Claude rejects a call from the card to a
    model-only tool. These need a new card, best the M4 viewer itself.
  - Not to check: `ui.domain` and an `Origin` check on the socket. The owner dropped both (Q68, ARCHITECTURE 15).
- **M4, the chat card (ARCHITECTURE 9.7).** Done on Android in Claude Duet, 2026-12-21 (ARCHITECTURE 16
  item 35): cards mount for the model-only tools; `kartka_publish`, `kartka_edit` and `kartka_show` each show one; a
  long page shows 500 px, the fade and "Open fully"; writes in a card show at once in a browser and back; a new
  version reloads every card of the artifact and the ticks stay; `link_log` shows via `chat`; the host ignored
  messages from the page frame. Still to check: the normal chat, claude.ai web, Desktop and iOS; `resourceDomains`
  (CDN, fonts, images) and a two-file page; an upload from the card; revocation ending a card; the socket after the
  app was in the background. The full list, for each of those clients:
  - First: a card mounts at all for these model-only tools (15, "Card tools are model-only"); if not, drop their
    `visibility` and deploy again before the other checks.
  - `kartka_publish`, `kartka_edit` and `kartka_show` each show a card; a failed `kartka_publish` shows none.
    `kartka_edit` by a person's link and `kartka_show` by the same link: the first card acts as the owner, the second
    at the link's level.
  - A short page shows whole; a long one shows 500 px, the fade and "Open fully"; fullscreen scrolls; back to inline
    clips again. Nothing scrolls inside the inline card.
  - A second publication reloads every card of the artifact, older ones too; a write in one card or by link shows
    at once in the others; `data_write` from the agent shows at once.
  - CDN scripts, Google Fonts and the page's own images load in the card (`resourceDomains`); a two-file page
    (relative `<script src>`) works, which tells whether the host honours `<base>` (15).
  - A photo upload from the card works (CORS preflight on `/api`).
  - `link_log` shows the card's socket with via `chat`.
  - Revoking the link that `kartka_show` was given ends its card with "Link revoked."
  - The socket survives the app in the background and the card scrolled far away, or comes back on return.
  - **Blocking, before the card is used on web, Desktop or iOS: the host ignores messages from the page frame**
    (ARCHITECTURE 15, "Messages from the child frame to the host"). From a test page, `top.postMessage` of a
    `tools/call viewer_open` with another artifact's id, a `ui/message`, a `ui/open-link` and a
    `ui/request-display-mode` must each do nothing. If any works on a host, do not use the card there until the
    viewer or the host closes it.
- **P7, the opens log: done 2026-12-21.** The opens dataset was created on the first write. The service
  refuses a query with no lower time bound; the binding sends only `query` and `params` (no `time_range`), and
  bounds must be ISO strings with a zone (`toDateTime()` is refused). `opens.ts` now always has
  `timestamp >= $since`. The fixed query returned the live events (ARCHITECTURE 16 item 29).
- **Local MCP against real Access** with `cloudflared access token` (section 3): works against production
  (`cloudflared access login https://<mcp host>`, then the `cf-access-token` header).
- **Deploy: done 2026-12-21.** `--secrets-file` set the secrets with the first deploy, and `compatibility_date`
  2026-12-16 was accepted (section 5).
- **Memory under load.**
  - A 10 MB MCP publish arrives as about 14 MB of base64 and is decoded and hashed in memory; it should stay
    under 128 MB, measure it. A 25 MB upload that is not a photo or video streams to R2 (`FixedLengthStream`) and
    is not held whole; a photo or video is read whole for the media cleaner (next item).
- **u.kartka cache.**
  - A Range request that misses the cache gets 200 with the whole file. Check that Safari video still plays.
  - The Cache API is per data centre, so the first open in each one reads R2 once.
- **Images from other sites and agent uploads (ARCHITECTURE 9.8, 9.9).** Tests cover the logic; these need the
  platform or real clients:
  - HTMLRewriter's `getAttribute` gives the value with HTML entities decoded, and `setAttribute` escapes what it
    writes (the rewrite compares decoded values and must decode exactly once). The builder pins it with a test in
    workerd; production must agree.
  - An R2 `get` body piped through a `FixedLengthStream` of `size` into `put` copies a 25 MB file without holding
    it, and 100 such copies in one request stay within the Worker's limits.
  - **Done 2026-12-22:** `cache.put` stores a 502, and the second request is a cache hit with the real status. The
    zone's Browser Cache TTL raised the hit's `max-age` to 14400; the proxy now sets its own (ARCHITECTURE 16 item
    42).
  - **Done 2026-12-22:** u.kartka answers 404 for `_img.json`. The proxy's refusal of the deployment's own zone is
    tested only.
  - Redirects with `redirect: "manual"` expose `Location` to the Worker for all five codes.
  - A 25 MB PUT from the Duet sandbox reaches `/up` once the shell host is allowed, and what it shows when it is
    not (proxy 403 or connection refused, as the guide says).
  - **Done 2026-12-22:** a 24.4 MB MP4 sent by the `curl` line that `kartka_upload` returns was read whole, hashed
    and cleaned by the shell in 10.6 s. A run with many such uploads at once is not measured.
  - The cleaner on real files. **Done 2026-12-22 with encoder-made files**, using `exiftool` (ARCHITECTURE 16 item
    42): a JPEG, PNG, GIF, WebP, AVIF, and ffmpeg MP4 and MOV. HEIC made by `sips` is refused with the hint.
    The Android shapes made locally also pass: a Motion Photo shape (its motion part is dropped), MPO and WebM.
    Still to check: files from real phones, such as an iPhone JPEG and MOV, a Pixel Motion Photo, an Android MP4,
    and a WebM from `MediaRecorder`.
  - The proxy fetches from sites that block bots or unknown user agents (a common CDN, a news site, Wikimedia).
  - **Done 2026-12-22:** a `Space` DO id made by kartka-core passes `idFromString` on kartka-shell's binding. The
    smoke test's `/up` PUT reached the DO.
  - Each chat host applies the new `resourceDomains` entry, so proxied images show in cards (the M4 list above).
  - rt's image hooks. **Chrome: done 2026-12-22 (headless).** `<img>`, CSS `url()`, `.src`, `innerHTML` and
    `setAttribute` all load through the proxy, and a URL built at runtime is blocked. Still to check: Safari, the
    camelCase style properties, and the `video.poster` setter.
  - A failure stored in the edge cache as a 200 with `X-Kartka-Status` comes back with its real status, and the
    marker never reaches the browser (ARCHITECTURE 9.9 step 5).
  - Whether Cloudflare adds `CF-Worker: <zone>` to the proxy's fetches (ARCHITECTURE 15).
  - A body that grows past 25 MB on the proxy makes workerd log two "uncaught exception" lines from the tee
    branches; the reply still fails as it should. Check that production logs stay quiet enough.
  - **Done 2026-12-22:** the first live smoke run with the upload, `{keep}` and proxy checks passed 35 of 35.
- **Done 2026-12-22: PNG and WebP orientation (Q83).** The owner chose to keep it, and the cleaner now keeps it the
  same way as JPEG. Checked locally on real files with `exiftool`, Pillow, Apple ImageIO and headless Chrome
  (ARCHITECTURE 9.8, 16 item 43). Not deployed yet.
- **Accepted limits to watch.** None is a bug today:
  - A Space sync failure after a committed publish leaves that member's `kartka_list` row stale until the next
    publish, trash or restore. After `member_add` or `member_remove` the failure is an error, and a retry of
    the same call repairs the row; an editor can also repair a stale row by removing their own email.
  - A removed member's open page keeps its content token for the current `rev`: up to 24 hours of HTML and
    agent files, no data, socket or new versions (ARCHITECTURE 4.6, 15).
  - A copied content token keeps reading HTML and files for up to 24 hours after its link is revoked
    (ARCHITECTURE 4.3).
