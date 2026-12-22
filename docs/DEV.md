# kartka: development, tests and deploy

Version 2, 2026-12-22 (one Worker, two hosts, `pnpm provision` and `pnpm release`; ARCHITECTURE 16 item 45).
Commands marked **[not run]** need a Cloudflare account; **[to verify]** needs the live system. Architecture:
`docs/ARCHITECTURE.md`; module ownership and contracts: `docs/MODULES.md`.

## 1. Requirements

- Node 24 or newer (tested with 24.14.1) and pnpm 12.25.1 (`packageManager` in `package.json`).
- TypeScript 7.1.2 (`tsc`, the native compiler) is a dev dependency; nothing else needs installing.
- No Cloudflare login is needed for tests or local dev: tests run with `remoteBindings: false`, and the dev
  scripts pass `--local`.
- For a deployment:
  - a Cloudflare account with Workers Paid, R2, Workers Analytics Engine and Zero Trust (Access);
  - a zone that holds the domain;
  - an API token (section 4);
  - `cloudflared`, for the smoke test.

## 2. Tests

From the repo root:

```sh
pnpm install
pnpm -r typecheck   # proto, core (src + test), shell (browser code, scripts, test projects)
pnpm -r test        # core, then shell
pnpm build          # pnpm configure (section 4), then static/shell.js and core's src/generated/*.gen.ts
node_modules/.bin/tsc --noEmit -p scripts/smoke/tsconfig.json   # the smoke script (section 5)
```

`typecheck` and `test` build the generated files first, and the build runs `pnpm configure` first. So tests use
`kartka.config.json` when it exists, and `kartka.config.example.json` when it does not. Tests take every host and
name from the generated `deploy.gen.ts`, so they pass with either; a fresh clone tests with the example.
To test with the example while a local config exists, set `KARTKA_CONFIG=kartka.config.example.json` on every
command (the path is relative to the repo root), then run `pnpm configure` to go back to the local config.
`typecheck` also runs `wrangler types` (`pnpm types` in apps/core), which writes
`apps/core/worker-configuration.d.ts`; that file is generated and not committed. Tests do not need it. Run
`pnpm types` after `pnpm install` and after any change to the template or the config, so the editor has the `Env`
types; it needs no login or network (it runs `pnpm configure` first). One package: `pnpm --filter @kartka/core
test`, `pnpm --filter @kartka/shell test`. One file: `cd apps/core && npx vitest run test/store.test.ts`.

| Package | Runner | What it covers |
|---|---|---|
| `@kartka/core` | vitest in workerd (`@cloudflare/vitest-plugin`), loads `apps/core/wrangler.jsonc` | tokens and the compatibility fixtures, store, Artifact/Space DOs, sockets, alarm, the content host, the image proxy, MCP and Access, the discovery documents, the host gate, the hold budget, the shell's code routes (`test/shell/`), query parity, and the end-to-end test |
| `@kartka/shell`, project `dom` | happy-dom | browser shell, rt, and rt with the real shell over one bridge |
| `@kartka/shell`, project `node` | node | the build script, `scripts/configure.ts`, and `scripts/provision.ts` and `scripts/release.ts` with the Cloudflare API and wrangler faked (`test/scripts/cf-fake.ts`) |

**End-to-end test** (`apps/core/test/shell/e2e.test.ts`). One flow through the Worker's fetch handler, routed by
`Host` as the edge does, with every token and URL taken from server responses:

1. MCP `kartka_publish` with a signed Access assertion. The key pair is made per run in
   `apps/core/vitest.config.ts`, and the Worker fetches the JWKS through a test `outboundService`, so production
   code has no test hook.
2. `link_create` (level `data`), then two sockets through `/ws` get `welcome`.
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

Test keys are fixed in `apps/core/vitest.config.ts`; they are not secrets.

## 3. Local dev

### Keys for local dev

Copy `apps/core/.dev.vars.example` to `apps/core/.dev.vars` and put in four keys: `K_LINK`, `K_CONTENT`, `K_VIEW`
and `K_IMAGE`, each at least 32 characters.

```sh
openssl rand -base64 32   # once per key
```

`.dev.vars` is git-ignored. Never commit it. Never use production keys here.

### Start the Worker

`wrangler dev` answers as one host per process: it presents every request to the Worker under one route
(`--infer-origin-from-routes`). So the two hosts need two processes. Use two terminals. Each script runs
`pnpm configure` before wrangler, so the hosts are the configured ones (section 4).

```sh
pnpm dev           # the shell host on http://localhost:8787: shell, /ws, /api, /up, data.json, /mcp, /open
pnpm dev:content   # the content host on http://localhost:8789: agent content and /img/ (Worker name <worker>-content)
```

How the setup works:

- **Shared state.** Both use `--persist-to <repo>/.wrangler/state`. Uploads and published files land in the same
  local R2 that the content host reads.
- **The second process.** `dev:content` (`scripts/dev-content.ts`) runs a second copy of the Worker with
  `--local-upstream <content host>` from the config. It has its own Worker name, so it does not take the first
  process's place in the dev registry. The two processes do not share Durable Objects, but the content host needs
  none.
- **Rebuilds.** Each process runs the generated-file build through the `build` hook in `wrangler.jsonc`. The hook
  passes `--from-wrangler`: if the config changed after wrangler read `wrangler.jsonc`, the build stops and asks for
  a restart.
- **A page in local R2 by hand:**

  ```sh
  cd apps/core
  npx wrangler r2 object put <r2Bucket>/a/<id>/<rev>/index.html --local --persist-to ../../.wrangler/state \
    --file index.html --content-type text/html
  ```

  A content token minted by hand with the dev `K_CONTENT` opens it on the content host.

What does not work locally, on purpose:

- **MCP needs a real Access assertion.** There is no bypass, so nothing can publish locally without one; the full
  flow runs in the end-to-end test instead. With a live Access application, send the output of
  `cloudflared access token -app=https://<domain>/mcp` as `Cf-Access-Jwt-Assertion` to
  `http://localhost:8787/mcp`. jose fetches the team's real JWKS, and the AUD in the state file must be the
  application's.
- **The agent page cannot be shown in a local browser.** The CSPs name the configured origins:
  `frame-ancestors https://<domain>` on the content host, and `frame-src https://u.<domain>` on the shell. URLs
  minted by MCP also use those hosts. Browser checks happen on the deployed hosts (P3).

The smoke test runs against the two local processes too (section 5, "First deploy", step 6).

Stop the processes with Ctrl-C. To wipe local state, delete `.wrangler/state` at the repo root.

## 4. Configuration, state and keys

A deployment has three files. None of them is in git.

| File | Who writes it | What it holds |
|---|---|---|
| `kartka.config.json` (repo root) | the owner | the domain, the owners and optional overrides |
| `kartka.state.json` (repo root) | `pnpm provision` only | the account id, the zone and the Access application |
| the secrets file (outside the repo) | `pnpm provision`, once | the four keys |

### The config: `kartka.config.json`

Start from the tracked example:

```sh
cp kartka.config.example.json kartka.config.json   # then put in your domain and the owners' emails
```

```json
{ "domain": "kartka.example.com", "owners": ["owner@example.com"] }
```

| Key | Default | What it is |
|---|---|---|
| `domain` | required | the shell host; the content host is `u.<domain>` |
| `owners` | required | lower-case emails that the Access policy lets in (section 5) |
| `worker` | `kartka` | the Worker's script name |
| `r2Bucket` | `kartka` | the R2 bucket |
| `opensDataset` | `kartka_opens` | the Analytics Engine dataset of the opens log; it is made on the first write |
| `r2Location` | none | a location hint for a new bucket: `wnam`, `enam`, `weur`, `eeur`, `apac` or `oc` |
| `secretsFile` | `~/.config/kartka/<domain>.secrets.json` | the keys file; an absolute path or one that starts with `~/`, never inside the repo |
| `aliases` | `{}` | temporary extra hosts while a live deployment moves: `{"<hostname>": "mcp" or "images"}` (section 5) |

`scripts/configure.ts` refuses unknown keys and malformed values, with a hint for each. A config of the old shape
(`workers`, `zone`, `hosts`, `access`) is refused with the same config rewritten in the new shape.

### The state: `kartka.state.json`

`pnpm provision` writes it. Do not edit it.

```json
{ "accountId": "<32 hex>", "zone": "example.com",
  "access": { "appId": "<uuid>", "teamDomain": "<team>.cloudflareaccess.com", "aud": "<64 hex>" } }
```

`access.appId` names the Access application. Provision finds the application by this id only, so a change of the
domain never makes a second application with a new AUD.

### What configure writes

`pnpm configure` reads the config and the state and writes these git-ignored files. It writes only the files that
changed.

- `apps/core/wrangler.jsonc`, from `apps/core/wrangler.template.jsonc`. `routes` lists the domain, `u.<domain>` and
  each alias, all as custom domains.
- `apps/shell/static/_headers`: the shell profile (ARCHITECTURE 10.1).
- `apps/core/src/generated/deploy.gen.ts`: the values that code and tests import. Code reads the hosts through
  `apps/core/src/hosts.ts`.

`$KARTKA_CONFIG` and `$KARTKA_STATE` name other files, relative to the repo root. Without `kartka.config.json`,
configure uses the example config and `kartka.state.example.json`, so a fresh clone builds and tests. The example
config always goes with the example state. Do not deploy example values: wrangler's build hook (`--from-wrangler`)
refuses them, and also an all-zero AUD and a zone or domain under `example.com`. `pnpm dev`, `dev:content` and
`types` (run by `typecheck`) set `KARTKA_ALLOW_EXAMPLE=1`, because `wrangler dev` and `wrangler types` run the same
hook and deploy nothing. Set it yourself only for a local `wrangler dev` or a `wrangler deploy --dry-run`.

What stays in the template on purpose: the Durable Object class names, the migration tag `v1`, the binding names
and the compatibility date. Stored data depends on them, so no deployment changes them.

### The keys

The secrets file is JSON with four keys, each at least 32 characters (`MIN_SECRET_LENGTH`). Provision makes it with
mode 0600, in a directory with mode 0700 (Q95). It may be a link (for example into a mounted vault); a link whose
target is missing counts as an existing file, so provision refuses it before any change rather than making new
keys.

| Key | Signs | Rotating it |
|---|---|---|
| `K_LINK` | link tokens and owner tokens (ARCHITECTURE 4.2, 4.4) | revokes every link and owner token |
| `K_CONTENT` | content tokens (4.3) | revokes every open frame's token; shells fetch a new one on reconnect |
| `K_VIEW` | the chat viewer's view sessions (4.7) | stops new card sockets for at most 10 minutes; cards ask `viewer_open` again |
| `K_IMAGE` | image proxy URLs (4.9) | breaks every proxied image until its page is served again: the content cache key holds the key's id, so the next serve signs with the new key; open pages show broken images until they reload |

- **Copy the file into a password manager.** Provision reminds you. Without the file, a new deploy would need new
  keys, and new keys revoke every link.
- Provision never overwrites the file. `pnpm release` gives it to `wrangler deploy` and never prints a value.

### The API token

Both scripts read `CLOUDFLARE_API_TOKEN`. Provision takes the account from `CLOUDFLARE_ACCOUNT_ID`, else from the
state file, else from the zone that the token sees. Release takes it from the state file. The token needs these
permissions (`TOKEN_PERMISSIONS` in `scripts/cloudflare.ts`):

| Scope | Permission | Used for |
|---|---|---|
| Account | Access: Apps and Policies: Edit | provision: the Access application and its `owners` policy |
| Account | Access: Organizations, Identity Providers, and Groups: Read | provision: the team domain |
| Account | Workers Scripts: Edit | provision: the names of the Worker's secrets; release: custom domains and the deploy |
| Account | Workers R2 Storage: Edit | provision: the bucket and its lifecycle rule |
| Account | Account Settings: Read | wrangler |
| Zone | Zone: Read | provision: find the zone; release: custom domains |
| Zone | Workers Routes: Edit | release: custom domains |
| Zone | DNS: Edit | release: the DNS records that custom domains create |

Do not put the token in a file in the repo. Pass it in the environment of one command.

## 5. Provision and release

`pnpm provision` makes or checks every Cloudflare resource and the keys. `pnpm release` deploys and checks. Both
are idempotent: run them again after any change to the config.

### `pnpm provision [--dry-run] [--app-id <uuid>]`

Provision reads everything first and prints a plan. A refusal comes before the first change, so a refused run
changes nothing. `--dry-run` stops after the plan.

1. **Zone.** It finds the zone whose name is the longest suffix of `domain`, and writes the zone and the account
   id to the state file.
2. **Access.** With an `appId` in the state file, it reads that application by its id. `--app-id` adopts an existing
   application once, for a deployment made before provision existed; its AUD stays. It refuses an application
   whose destinations name neither the domain nor an `mcp` alias: a wrong id must not strip another application's
   hosts. Without either id, it lists the account's applications, only to refuse when one of them already names
   the domain or an `mcp` alias (a lost state file); the refusal prints that application's id for `--app-id`. An
   application is never adopted by its domain. When no application names those hosts, it creates a
   self-hosted application named `<worker>-mcp` (ARCHITECTURE 4.10):
   - destinations `<domain>/mcp` and `<domain>/open/*`, and the same two paths of each `mcp` alias;
   - Managed OAuth with dynamic client registration, the claude.ai and claude.com callbacks, and any localhost or
     loopback callback;
   - the cookie: HttpOnly, with a path attribute, `SameSite=Lax`;
   - not in the App Launcher;
   - one allow policy `owners` with the emails from `owners`.

   On an existing application it sets the destinations to exactly that list and sets the cookie attributes. It
   turns Managed OAuth on if it is off. It keeps everything else: identity providers, session lengths, other
   policies. The plan shows each change. A destination that would be removed loses Access at once, so it needs
   the same `y/N` as the owners below. The AUD stays. Then it writes the application id, the team domain and the
   AUD to the state file.

   If the application in the state file was deleted, provision refuses. To make a new one (new AUD), move
   `kartka.state.json` away and run provision again, then `pnpm release` at once: until then MCP refuses every
   request.
3. **Owners.** It compares `owners` with the email rules of the `owners` policy. On a difference it prints the
   diff, with the non-email rules it keeps, and asks `y/N` on a terminal (Q96). One question covers the owners and
   any destination to remove. Without a terminal it changes nothing, prints the diff and exits with an error.
   There is no flag that skips the question. `--dry-run` prints the diff and never asks. A reusable `owners`
   policy is changed with its own update (`PUT /access/policies/<id>`) after the same yes; the plan says how many
   applications share it. Each plan also prints a WARNING line for every rule that admits more than the listed
   emails (a group, an email domain, `everyone`, another allow, bypass or non-identity policy). Provision does not
   remove them: take them out in the dashboard if they are not meant.
4. **Keys.** If the secrets file exists, it checks that the file holds the four keys, each at least 32
   characters. It never makes new keys and never overwrites the file. If the file does not exist and the Worker
   already has `K_*` secrets, it stops: new keys would revoke every link. Put the Worker's current keys into the
   file first (mode 600). Otherwise it makes four keys (32 random bytes each, base64url), writes the file and
   reminds you to copy it into a password manager.
5. **R2.** It creates the bucket if it is missing, in `r2Location` when set. It lists the lifecycle rules and adds
   `expire-staged-uploads` (prefix `up/`, 1 day) if it is missing. A rule of that name with other settings is left
   as it is, with a warning. It never replaces the rule list, because that would drop the default rule for
   unfinished multipart uploads.
6. **Configure.** It runs `pnpm configure` with the new state.

### `pnpm release [--take-over <worker>]... [--detach <host>]...`

1. It refuses example values, a missing state file, and a secrets file that is missing, malformed or readable by
   other users. Then it runs `pnpm build`.
2. For each host in `routes`, it asks the API which Worker owns that custom domain. A host that is free or already
   this Worker's is fine. A host of another Worker stops the release, unless `--take-over` names exactly that
   Worker. Without this check, a deploy would take the host at once and without a question (ARCHITECTURE 15).
3. A custom domain of this Worker that `routes` no longer lists would be detached by the deploy. Release stops,
   unless `--detach` names that host.
4. It deploys with `wrangler deploy --secrets-file <temporary file>`. The temporary file is a 0600 copy of the
   secrets file in a 0700 directory, removed afterwards, also on Ctrl-C, a closed terminal (SIGHUP) or a kill
   (SIGTERM). Only `kill -9` can leave it in `$TMPDIR` (`kartka-release-*`); delete it then.
5. It waits up to 15 minutes until each host answers over TLS. The certificate of a new host can take a few
   minutes.
6. It runs these checks:
   - the shell page has the shell CSP;
   - a 404 on the content host has the sandbox CSP;
   - `/mcp` answers 401, and the challenge names `resource_metadata`;
   - each alias answers as its role says.

   Each check prints PASS or FAIL. The
   summary counts the checks that passed. Any failure makes the exit code 1. Release never prints a key.

### First deploy

1. Write `kartka.config.json` (section 4).
2. Run provision **[not run]**. Copy the new secrets file into a password manager.

   ```sh
   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account id> pnpm provision
   ```

3. Run release **[not run]**.

   ```sh
   CLOUDFLARE_API_TOKEN=<token> pnpm release
   ```

4. Connect an MCP client to `https://<domain>/mcp` (P1).
5. For an agent in Claude Duet, add the domain to the sandbox's allowed domains once. Without it, `curl` uploads
   fail with a proxy 403 or "connection refused".
6. Run the smoke test. It takes the hosts from the generated `deploy.gen.ts`, so run `pnpm configure` first.

   ```sh
   cloudflared access login https://<domain>/mcp
   KARTKA_ACCESS_TOKEN="$(cloudflared access token -app=https://<domain>/mcp)" node scripts/smoke/smoke.ts
   ```

   It publishes a test artifact (an HTML page, a binary file and an uploaded JPEG with fake GPS). It checks MCP
   and its discovery document, the shell page, two sockets, the content host, the image proxy, a republish,
   `data.json`, an upload and link revocation. It also checks that the content host serves no shell file. Then it
   moves the artifact to the trash. The proxy's fetch of an outside image is a SOFT check: if that site fails, the
   line says SOFT and the run still passes. With aliases in the config, it also checks that an `mcp` alias answers
   `/mcp` through Access, and that an `images` alias serves the old proxy URL shape. Against local dev:
   `--shell=http://localhost:8787 --content=http://localhost:8789`. Local runs skip the alias checks.

### Aliases: moving a live deployment

An alias keeps the old URLs of one host working while people and clients move (ARCHITECTURE 2). It only adds a
custom domain; URLs the server builds name the two hosts.

1. Add the old host to `aliases` with its role: `mcp` for an old MCP and sign-in host, `images` for an old image
   host.
2. Run provision: it adds `<alias>/mcp` and `<alias>/open/*` to the Access application. Then run release.
3. Change the MCP URL in every client to `https://<domain>/mcp`.
4. **Remove an alias after at least 25 hours.** A page served before the move can name the old image host for the
   24 hours of its content token, plus 1 hour of edge cache.
5. Remove the alias from the config. Run provision in a terminal: it removes the alias's Access destinations, and
   it asks `y/N` first, because a removed destination loses Access at once. Without a terminal it refuses.
6. Run `pnpm release --detach <alias>`. The deploy detaches the custom domain, and Cloudflare deletes its
   certificate.

### Moving to a new Worker name or a new bucket

Keep the old names when you can: set `worker`, `r2Bucket` and `opensDataset` to them. To move anyway (ARCHITECTURE
16 item 44):

1. **Back up first.** Read every artifact over MCP, the trashed ones too: the text files, the link list, the
   uploads list, and the docs from a socket `welcome`.
2. **Copy the bucket** with a throwaway Worker that binds both buckets. It must keep `httpMetadata` and
   `customMetadata`: `sha256` and `cleaned` steer republishing. Compare the key count, the sizes, the etags, the
   content types and the custom metadata.
3. **Move the Durable Objects with a transfer migration** in a one-off copy of `apps/core/wrangler.jsonc` that is
   never committed. Its `migrations` entry is `{ "tag": "v1", "transferred_classes": [{ "from": "ArtifactDO",
   "from_script": "<old worker>", "to": "ArtifactDO" }, { "from": "SpaceDO", "from_script": "<old worker>", "to":
   "SpaceDO" }] }`. Check through the API (`/workers/durable_objects/namespaces`) that the same namespace ids now
   belong to the new Worker. Later deploys use the normal generated config: its tag `v1` is already applied.
4. **Delete the old Worker** only after that check. Keep the old bucket until the owner says to delete it.
5. The opens log in Analytics Engine cannot be moved, so `link_log` shows only opens after the move.

### Rules

- **No rollback past the one-Worker deploy. Fix forward.** The old code needs the second Worker and its custom
  domain back, and a deploy of the old core detaches the shell host. The same holds for the deploy of 2026-12-22
  with agent uploads: the `Space` DO schema is at v3, and older code refuses it.
- **Changing a DO class or adding a migration.** Change the template and release. Nothing else binds the classes.
- **Changing the rt runtime.** This changes `RT_VERSION` and therefore the content cache key, so no purge is
  needed.
- **Without the scripts.** Each step above is a plain API call or `wrangler` command. Never run
  `wrangler r2 bucket lifecycle set --file`: it drops the default multipart rule.

### Record: the cutover of 2026-12-22

The owner's deployment moves from two Workers and four hosts to one Worker and two hosts (ARCHITECTURE 16 item 45).
The plan: the config keeps `worker: "kartka-core"`, so the Durable Object namespaces stay. The old MCP and image
hosts become aliases. The old keys go into the secrets file before provision. Provision runs once with
`--app-id <the existing application's id>`, so the AUD stays: first with `--dry-run`, to check the plan (the old
whole-host destination goes, no owners difference or a reusable policy, no unexpected WARNING), then in a terminal,
because removing the old destination asks `y/N`. Release runs with `--take-over kartka-shell`, because
the old shell Worker owns the domain. Then the old shell Worker is deleted.

Results: ARCHITECTURE 16 item 45. The actual order differed in one step, on purpose:
1. Release ran first, with `kartka.state.json` written from the known live values.
2. The owner runs `pnpm provision` in a terminal after it, because its confirmation must come from the owner.

In between, the new paths answer 401 from the Worker itself, and the alias keeps the old connector working.
After provision, wait about a minute before the smoke test: an Access change takes that long to reach every
server, and until then a valid token can still get 401.

On the owner's request, `kartka-shell` and the aliases were retired the same day (ARCHITECTURE 16 item 45). The
waiting periods above stay the default for a move.

Earlier deploys:
- **First deploy, 2026-12-21.** The secrets went in with `wrangler deploy --secrets-file`. The certificates of the
  new second-level hosts came about 3 minutes after the deploy. The smoke test passed 28 of 28 (ARCHITECTURE 16
  item 29).
- **M4, the chat card, 2026-12-21** (item 35). **The rename to kartka** (items 37–38). **Images from other sites and
  agent uploads, 2026-12-22**: smoke 35 of 35 (item 42). **The move to new names, 2026-12-22** (item 44).

## 6. Still to check on the live prototype **[to verify]**

From ARCHITECTURE 13 (P1–P7) and from integration:

- **P1, Access Managed OAuth.**
  - claude.ai, the Claude apps, Claude Code and Gemini CLI connect through DCR and see the owner's email.
  - The browser `Origin` allow-list on `/mcp` (`claude.ai`, `claude.com`) does not refuse real clients.
  - Modern clients send `Mcp-Method` and `Mcp-Name`, which SDK 2.6.0 requires.
- **P2, browser sign-in.** `/open/<id>` works on a path-scoped Access application with Managed OAuth, for the
  author and for an editor added with `member_add`. The probe of 2026-12-22 saw a signed-in request reach the
  Worker on `/open/*` (ARCHITECTURE 16 item 45). Still to check: a full browser sign-in by an editor.
- **P3, frame isolation in real browsers.**
  - `document.referrer`, `document.baseURI` and `location.ancestorOrigins` in the frame hold no link token.
  - Fonts, modules and `fetch` work from the opaque origin.
  - Whether the shell's `frame-src` blocks the frame from navigating to a foreign site.
  - `link.open` from a port message keeps user activation (User Activation v2), so the popup opens.
  - Links on the deployment's domain get through Telegram, WhatsApp and mail filters.
- **P4: closed 2026-12-22.** A host gate with `run_worker_first: true` keeps the static files off the content host,
  so one Worker serves both hosts (ARCHITECTURE 16 item 45).
- **After the one-Worker cutover** (section 5, record):
  - The shell page loads on `/<id>/<token>/` with the shell CSP from `_headers` and from the Worker, with no
    duplicate header values.
  - An MCP client that guesses `/.well-known/oauth-authorization-server` connects through the Worker's copy.
  - A large `kartka_publish` while uploads run gets the 503 busy error at worst, never an out-of-memory error.
  - The billed Worker requests per link open (ARCHITECTURE 11): 3 for the shell page and its files, the two files
    answered 304 on a repeat visit.
  - The first real `pnpm provision` PUT of the application: afterwards it still has one `owners` policy with the
    same id (the inline policy is sent back with its id; the API reference does not say this updates in place).
  - Whether the live `owners` policy is reusable, and whether the application's reply marks it (`reusable`).
    Provision asks the reusable-policy endpoint when the reply does not say; its update of a reusable policy has
    not run against the real API.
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
- **Local MCP against real Access** with `cloudflared access token` (section 3): worked against production
  before the cutover (`cloudflared access login`, then the `cf-access-token` header). Check it again with
  `https://<domain>/mcp` as the application URL.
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
  - **Done 2026-12-22:** a `Space` DO id made by kartka-core passed `idFromString` on kartka-shell's binding. The
    smoke test's `/up` PUT reached the DO. One Worker now holds both, so this no longer applies.
  - Each chat host shows proxied images in cards: they come from the content origin, which `resourceDomains`
    lists (the M4 list above).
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
