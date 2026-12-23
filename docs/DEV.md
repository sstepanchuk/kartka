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
| `@kartka/core` | vitest in workerd (`@cloudflare/vitest-plugin`), loads `apps/core/wrangler.jsonc` | tokens and the compatibility fixtures, store, Artifact/Space DOs, sockets, alarm, the content host, the image proxy, MCP and Access, the discovery documents, the host gate, the hold budget, the shell's code routes (`test/shell/`), the agent view (`test/agent-*.test.ts`), query parity, and the end-to-end test |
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

A second test covers members: the author adds an editor by email (`member`); the editor's `/open` and socket
work; the editor leaves (`member` with their own email and `remove: true`) and gets `bye revoked`/4000, then 404
on `/open` and no row in `kartka_list`; added again and removed by the author, the new socket gets `bye revoked`.

The same file checks the shell's rules against the real DO: writes and subs at full `AnswerPacer` speed get no
4429; random pairs of writes and their `coalesce` give the store the document `applyOp` predicts; a reconnecting
tab's resend with the same `wid` answers `replayed` and sends no `changes`; and anything before `hello`, or a
second `hello`, closes the socket with 4400.

A fourth group covers the chat card (M4, ARCHITECTURE 9.7) with the card's steps done by hand: the card `_meta`
in tools/list; `resources/read` gives the built viewer with its MIME type and CSP; `viewer_open` as the member and
by a person's link (from `kartka_show`) gives sessions that open `/ws` from a card origin; data flows both ways; an
upload with the session gets CORS headers; a forged, another artifact's or an expired session is 401; a republish
sends `reload` to every card and the tab; `link_revoke` closes the link's card while the member's cards stay.

A fifth group covers links between cards (ARCHITECTURE 4.11, 9.11). Two recipes are published, only the first with
the reach meta `view`, then a shopping list that links both. The list's `agent_view` warns `not_reachable` for the
second recipe. A `data` link to the list is made, and the list's `index.md` gives the follow URL of each recipe.
Through the list, the first recipe opens on the shell page, `index.md`, `data.json`, `/ws` (welcome at `view`) and
u.kartka. A socket write gets `forbidden` and an upload 403. The second recipe gives 404 on `index.md` and
`data.json`, and `bye revoked`/4000 on `/ws`. `link_revoke` on the list sends `bye revoked`/4000 to the open
recipe socket (the list's fan-out), and every route through the list then gives the same refusal. The route
matrix (each refusal, the rate limit, the DOs that a request reaches) is in `apps/core/test/follow-routes.test.ts`,
with the strict count that a follow shares with the reads of the list's link (9.10 step 10) and the cuts of
`kartka_trash` and `member {remove: true}` through MCP.

Other integration tests: `apps/shell/test/dom/bridge-integration.test.ts` (real rt and real shell),
`apps/shell/test/dom/viewer-bridge.test.ts` (real rt in the real chat viewer, only the host, socket and fetch faked),
`apps/shell/test/dom/viewer-built.test.ts` (the same with the built viewer document's own script, so it sees what the
build does to the code) and `apps/core/test/query-parity.test.ts` (proto `query.ts` against the real `DocStore`).

**The build's own checks** (`apps/shell/scripts/build.ts`, MODULES 18.1). `shell.js` and the viewer shorten the
property names in `MANGLED_PROPS` (`scripts/build-lib.ts`). If a name of that list becomes a word of
`packages/proto/src`, `apps/core/src` or rt (`apps/shell/src/rt/` and `rt.ts`, which keep their names), or is quoted
in `apps/shell/src`, the build stops with "MANGLED_PROPS (scripts/build-lib.ts) names that must not be shortened:"
and each name with the reason. Take the name off the list (or rename the member); never quote a listed name to work
around it. `build-lib.test.ts` also fails if a listed name is a word of the TS lib files (a DOM or JS name), and
`rt.test.ts` fails if the built rt has a `#` class member (rt keeps its syntax floor, MODULES 18.1).

The fuzz test "never lets a page script come before the runtime" in `apps/core/test/content.test.ts` takes about
3.3 s alone and has a 5 s limit. On a loaded machine the full `pnpm test` can pass that limit (seen on master
1ae5e72 too). Run the file alone to tell a slow machine from a fault: `cd apps/core && npx vitest run
test/content.test.ts`.

Test keys are fixed in `apps/core/vitest.config.ts`; they are not secrets.

**Navigation browser probe** (`apps/shell/test/browser/nav-probe.ts`, ARCHITECTURE 9.12, MODULES 16.3). happy-dom
has no real history, no real `<dialog>` top layer, no scroll and no cross-origin frames, so this probe drives a real
Chromium through the DevTools protocol. It is not part of `pnpm test`: it needs a local Chromium.

```sh
pnpm build
KARTKA_CHROME="<path to a Chrome for Testing or Chromium binary>" KARTKA_PROBE_DIR="<an empty scratch directory>" \
  node apps/shell/test/browser/nav-probe.ts
```

- It starts two local HTTP servers: one for the shell page (the built `shell.js` and a fake socket that the probe
  injects before the page runs) and one for content (fixture pages with rt inlined as the Worker inlines it).
- It starts the browser with a fresh profile in a new subdirectory of `KARTKA_PROBE_DIR` and with
  `--use-mock-keychain --password-store=basic`, so it never touches a real profile or the system keychain. Without
  `KARTKA_PROBE_DIR` it does not start. It stops only the browser that it started, and removes the profile.
- The skew cases need the old `shell.js` and `rt.js`: the build that open tabs and cached frames keep. Build them
  from the deployed commit before navigation in a scratch directory, and pass the root of that tree in
  `KARTKA_OLD_BUILD`. That commit is `7578a64` (links between cards, with follow tokens); the branch ran against
  `e1e7e88`, which knows no follow token. The probe reads `apps/core/src/generated/rt.gen.ts` and
  `apps/shell/static/` there. Without it the probe skips those cases and says so.

  ```sh
  OLD="<scratch directory>/old/tree"; mkdir -p "$OLD"
  git archive 7578a64 | tar -x -C "$OLD"
  ln -s "$PWD/node_modules" "$OLD/node_modules"
  for d in apps/core apps/shell packages/proto; do cp -a "$d/node_modules" "$OLD/$d/"; done
  (cd "$OLD" && KARTKA_CONFIG=kartka.config.example.json node apps/shell/scripts/build.ts)
  ```

- The regression cases use real card pages with a fake db. `KARTKA_FIXTURES` is a directory with `kauf-v3.html`,
  `car-v11.html` and `car-ph/<id>.webp`; they are not committed. Without it the probe skips those cases and says so.
- `NAV_CASES="1,5"` runs only those cases.
- `KARTKA_PROBE_TOKEN` replaces the link-shaped token in the shell address. With a follow token, for example
  `zzz000000001~Lk0Probe.AAAAAAAAAAAAAAAAAAAAAA` (ARCHITECTURE 4.11), every case runs at a follow address
  `/<B>/<A>~<root>/`: the shell and its navigator must treat it as any card (ARCHITECTURE 9.12). The old build must
  know follow tokens (`7578a64` does, `e1e7e88` does not).
- It prints one line for each case and exits with 1 if any case failed. On a failure it also prints what each open
  tab recorded (top history calls, frames, the tab's history, the page's `popstate` and `hashchange` log).
- Each tab is in front with focus emulation, as a person's tab would be: a headless tab in the background may not
  paint, and then input waits. So the focus checks ran under focus emulation.
- Result on 2026-12-23, Chromium 156 (Chrome for Testing 156.0.8078.4), headless: 17 of 17 cases pass, 0 skipped
  (with the review fixes; cases 15 to 17 are new). Again on the tree merged with links between cards (ARCHITECTURE
  16 item 50): 17 of 17 with the old build of `e1e7e88`; cases 9 to 12 also pass with the old build of `7578a64`;
  with a follow token and the old build of `7578a64`, 17 of 17.
  The run prints the facts that ARCHITECTURE 9.12 had open for Chromium: Back after a top reload fires `popstate` in
  the reloaded document; a waiting frame lays out and fires `ResizeObserver`; a tap in the frame activates the top
  document; a top write in `pagehide` does not reach a reloaded document.
- **Moving between cards** (ARCHITECTURE 9.13, MODULES 17.3): cases 18 to 26. The fake socket answers per card: it
  reads the card id from `/ws/<id>` and the token from the subprotocol list, gives `welcome` for the fixture cards
  (A, B, C), and `bye revoked` for a refusing card R and for a token that does not match the card's address. A
  silent card S never answers. The content server serves each card's page by its id. The probe checks that every
  socket opened with the path that ARCHITECTURE 9.13 item 2 gives, and that no frame address or message to a page
  holds a token. Case 22 waits `NAV_GO_MAX_MS` (10 s) for the silent card. The skew case 24 needs a second old
  tree, `KARTKA_OLD_NAV_BUILD`, built from `e5bf50c` (navigation inside a card, no `nav.go`) in the same way as
  `KARTKA_OLD_BUILD`; cases 9 to 12 keep `KARTKA_OLD_BUILD` at `7578a64`. Without it the probe skips case 24 and
  says so.
- A tap goes only to a card that shows: the probe waits two animation frames of the top page after each swap of
  boxes. Chromium sends input to a frame that was hidden only after its next frame is drawn: a tap within about
  30 ms of the swap was lost (measured in case 19; before this wait, case 18's press of the mouse's back button was
  lost the same way and the history index did not move). A person cannot tap that fast.
- The tab also records the browser's own messages (`Log.entryAdded`, errors and warnings) apart from the console,
  so the fixture comparisons of cases 11 and 12 do not change. Case 24 prints them.
- Result on 2026-12-23, Chromium 156 (Chrome for Testing 156.0.8078.4), headless, after the integration of stage 3:
  25 of 25 cases pass with both old trees (`7578a64` and `e5bf50c`); with a follow token 20 of 20 (cases 9 to 12
  and 24 skip, as they have no old tree there). The run printed these Chromium facts for ARCHITECTURE 9.13: at B's push (at `welcome`) the top document's
  activation is still active; Back across paths after a top reload comes as `popstate` in the reloaded document; a
  kept hidden frame keeps its scroll and its typed text; the row of a hit is marked about 2 ms after it comes, for
  2 s, with one animation, and with none under reduced motion; the activation is still active 1.2 s after B shows,
  so B's own `nav.go` then switches (the limit of ARCHITECTURE 15); a native `kartka:` tap (the old rt) makes the
  frame an error page in a new entry, the same with the old and the new shell; Cmd, Shift and the middle button
  open a new tab at the `kartka:` address unless rt prevents them; the mouse's back button on B (a CDP mouse
  event) lands on A's entry, not past it. Headless Chromium has no toolbar, so its Back button stays to be checked
  by hand.
- Result after the fix stage of stage 3 (same Chromium, with both old trees): 26 of 26 cases pass.
  New facts: the note over the stage leaves the frame on screen at the same place and size (case 22); 5 `nav.go`
  posts with no tap in the tab give 1 switch, and the mouse's back button on that B stops at A (its press is itself
  an activation, case 25); a `kartka:` tap whose propagation the page stops (on the link, or `cancelBubble` on its
  parent), and one in an open shadow root, open B in place with one entry, and the page's handlers see
  `defaultPrevented` false; a link whose `onclick` returns false opens B too (case 26).
- Result after decision 113 (switches need a tap, 2026-12-23; same Chromium): 26 of 26 cases pass. Case 25 now
  checks that 5 posts with no tap give no switch and no entry, that a post in a new tab with no tap opens nothing,
  and that after a tapped switch the mouse's back button on B stops at A. A post 1.2 s after a tapped switch still
  switches (the tap's activation lasts, ARCHITECTURE 15).
- Case 23 found a race in rt (fixed, ARCHITECTURE 9.12 "Scroll and view restore"): in about 1 run in 3 the rebuilt
  frame of A ran its scripts before the shell page gave it a size, so rt's restore saw no layout, scrolled to 0 and
  stopped. After the fix it passed in 11 runs of 11.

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

   It publishes a test artifact (an HTML page, a binary file and an uploaded JPEG with fake GPS) and makes its share
   link in the same call. It checks the answer shapes of ARCHITECTURE 7.1 (no `rev`; the minimal `agent_view`: a
   preview and the `no_description` warning on the create, the warning alone on a small edit; the outline of
   `kartka_read {ref}`), MCP and its discovery document, the shell page, two sockets, the content host, the image
   proxy, a republish, `data.json`, the agent view (the bare link from Node, `Accept: text/markdown`, `index.md` and its parts, a
   preview bot), an upload and link revocation. A short check of links between cards (ARCHITECTURE 4.11) publishes
   three more pages: a target with the reach meta, a page with the reach meta that nothing links to, and a source
   that links to the target and makes its share link in the same call. The target's `index.md` through the follow
   URL `/<target>/<source>~<token>/` must answer 200 with the target's text, and the unlinked page 404 "Not found.".
   Node's fetch sends `Sec-Fetch-Mode: cors` and the user agent `node`, so the bare link gives it the text view;
   the shell checks use `?view=app`. One run takes about 13 of the main link's 60 requests per minute, and 2 of the
   source link's (a follow counts against the link of the source, 9.10 step 10). It also checks that the content
   host serves no shell file. Then it moves the four artifacts to the trash. The proxy's fetch of an outside image is a SOFT check: if that site fails, the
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
- **Renaming or removing an MCP tool** (Q109: `kartka_trash` and `member` replace four tools). The server keeps no
  aliases. After the release, reconnect the connector in claude.ai and start new Claude Code sessions, so each client
  loads the new tool list. A client with the old list gets an unknown-tool error.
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

### Lessons from the releases of 2026-12-22/23

The deployment's own record (versions, commits, smoke counts, checks of the owner's pages) is kept locally, not in
the repository.

- **A first smoke run right after a release can fail on content type.** After one release a case got `text/html`
  where the agent view gives `text/plain`. Manual requests with the same agents got `text/plain`, and a rerun
  passed. The probable cause: for some seconds, a request can reach a server with the old version. Wait about
  45 s after a release before the smoke test, and rerun once before you look for a bug.
- **The Rate Limiting binding is not strict.** It counts on each server apart: 600 requests to one link got no 429
  live, and a probe Worker refused after 61 only on one isolate. So the strict limit is the in-memory rolling
  window of the ArtifactDO (`RollingLimit`, 60 a minute for each link or member). The binding stays as a cheap
  first filter. Live: 60 requests got 200, the next 20 got 429 with `Retry-After: 60`.
- **CPU, measured live** (GraphQL analytics, 1,491 requests, 0 errors, before the links stage): P50 0.7 ms, P90 2.6 ms,
  P99 31 ms, P999 58 ms. Publishes are the heaviest.
- **Live checks between cards in Chromium.** With three test cards (A links to B with a row and to C; B has reach
  `view`; C has none), checked by link and as the owner through `/open/<A>` (the Access token in the
  `cf-access-token` header): a tap opens B in place with one entry and the bar; the row is marked (`data-k-hit`) and
  in view within about 1 s; the bar and the browser's Back return to the same document of A at the same scroll;
  Forward shows B; a target without reach keeps A and shows a note; the owner's refusal says "This card is not open
  through links." and its "Open as member" lands on `/open/<C>`. After decision 113 a real tap still switches. Put
  the test cards in the trash and revoke the test links after each run. Not checked live: the chat path
  (`ui/open-link` in claude.ai) and any engine but Chromium; the iPhone checklist (section 6) is not done yet.

## 6. Still to check on the live prototype **[to verify]**

From ARCHITECTURE 13 (P1–P7) and from integration:

- **P1, Access Managed OAuth.**
  - claude.ai, the Claude apps, Claude Code and Gemini CLI connect through DCR and see the owner's email.
  - The browser `Origin` allow-list on `/mcp` (`claude.ai`, `claude.com`) does not refuse real clients.
  - Modern clients send `Mcp-Method` and `Mcp-Name`, which SDK 2.6.0 requires.
- **P2, browser sign-in.** `/open/<id>` works on a path-scoped Access application with Managed OAuth, for the
  author and for an editor added with `member`. The probe of 2026-12-22 saw a signed-in request reach the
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
- **The outline, the minimal `agent_view` and the strict count per link** (ARCHITECTURE 16 item 48). Built
  2026-12-23, not deployed yet. Still to check: that a burst of more than 60 views or `data.json` reads of one link
  in a minute now gets 429 on the live Worker (the binding alone let 600 through), and the outline on real pages.
- **Navigation inside a card (ARCHITECTURE 9.12, 15).** The browser probe covers Chromium on a desktop (section 2:
  17 of 17 cases pass in Chromium 156, headless). Each item below is **[to verify]** on an iPhone (Safari, and the
  kartka link as a Home Screen app) and on Android Chrome, and the desktop items also in Firefox:
  - **Activation first.** Open a card by link, tap a photo with `data-k-zoom`, press Back. The photo closes and the
    card stays. Then check in the console of the top page that the tap made a pushed entry, not a replace. If iOS
    does not pass the tap up from the frame, the fallback gate applies: tap two photos within 1 s; the second one
    then replaces the first. Also open a photo, close it and open the next one within 1 s: the second photo must
    get an entry too, so one Back closes it and the card stays (the reuse rule, ARCHITECTURE 9.12 "The gate").
  - **A card with `location.hash =`.** On a card that opens a tab with `location.hash = "#x"` and closes it with a
    button that calls `history.back()`: open and close the tab three times, then press the browser's Back. The card
    stays each time, and the tab closes (ARCHITECTURE 9.12 "What rt cannot take over"). Note how many presses of
    Back then leave the card.
  - **Swipe-back on iOS.** With a photo or a page dialog open, swipe back from the left edge. One swipe closes one
    view. With no view open, the swipe leaves the card as before.
  - **Android back with a dialog.** With a page's modal dialog open in the frame, the system back gesture closes the
    dialog once, and a second one leaves the card. One press must never close two things.
  - **A new version mid-scroll.** Scroll a long card halfway, publish a new version from the agent. The card comes
    back at the same row with no visible jump, and with an open photo still open.
  - **A reload of the top page.** Same as above with the browser's reload, and after the token refresh (wait for the
    daily `ct`, or shorten it in a local build). Wait more than 1 s after the last scroll before the reload: in
    Chromium a reload within 1 s loses that scroll (ARCHITECTURE 9.12 "Save"). Note whether Safari and Firefox keep
    a write made in `pagehide`.
  - **Back after a reload.** Open two views, reload, press Back twice. Each press closes one view. Note whether the
    shell page loads again on Back or gets `popstate` (engines may differ; ARCHITECTURE 9.12 "Entries").
  - **The waiting frame.** A frame with `opacity: 0` lays out, paints and fires `ResizeObserver`, so the restore
    finishes before the reveal. Check in Safari and Firefox.
  - **The chat card.** In Claude (web, Desktop, iOS, Android): open a photo or a pushed view; the back control shows
    above the frame and closes it; the host's own Back is not touched; a link to another `.html` file of the card
    opens inside the card. A `#x` link inside an `about:srcdoc` frame scrolls and leaves the frame in place.
  - **Esc.** On a desktop in Firefox and Safari: Esc closes an open photo and a pushed view, and does nothing on a
    page that calls `preventDefault()`.
  - **Safari's history limit.** A page that calls `replaceState` on every scroll does not make Safari log the
    "too many calls to Location or History APIs" warning from the shell page.
- **Moving between cards (ARCHITECTURE 9.13, 15).** The browser probe covers Chromium on a desktop (section 2, cases
  18 to 26). Each item below is **[to verify]** on an iPhone (Safari, and the link as a Home Screen app), on Android
  Chrome and in desktop Firefox and Safari:
  - **The tap.** Open the shopping list by a `data` link, scroll to the middle, type a word in a field and do not
    leave it, tap a `kartka:` link to a recipe. The recipe opens in place at its row, with the mark for 2 s, and the
    bar "‹ <list title>" shows. Back (the button, the swipe, the bar) returns to the list at the same place, with
    the word still in the field, at once. Forward shows the recipe again at its place.
  - **The tap's activation (the risk of DECISIONS 113).** A switch has no fallback: it needs
    `navigator.userActivation.isActive` of the top page. A tap on a `kartka:` link must open the recipe. If it does
    nothing on iOS, iOS does not pass the tap up from the frame: record it, and tell the owner (ARCHITECTURE 15
    names a way out: an "Open" button in the shell's note).
  - **Back stops at the list.** After the switch, the first Back lands on the list (Chromium skips an entry with no
    activation on Back; check that no engine skips the list's entry). Also in desktop Chrome with the toolbar's Back
    button: the probe presses only the mouse's back button. Then, in a new tab with no tap, let a test page that
    keeps its port (as the probe's fixture does) post `nav.go` itself: nothing must switch.
  - **A link in a clickable row.** A `kartka:` link inside a row whose own click handler stops the click (a list row
    that toggles): the tap opens the recipe, the row does not toggle, and the list is not an error page after Back.
  - **A new tab.** Cmd-click (Ctrl-click on Windows and Linux), Shift-click and a middle click on a `kartka:` link open
    nothing: no new tab, no error page.
  - **A hidden card.** After Back, wait one minute with the recipe kept, then go Forward: the recipe is at its scroll
    place, and data changed meanwhile by someone else shows.
  - **Back after a reload, across cards.** On the recipe, reload the top page; the bar still shows. Press Back: the
    list comes back at its place. Note whether the engine fires `popstate` or loads the shell page again.
  - **A refused card.** Tap a link to a card without the reach meta: a short note, the list stays, Back still leaves
    the list as before. With the owner's own sign-in (`/open`), the note offers "Open as member".
  - **Reduced motion.** With reduced motion on, the row's mark shows with no fade.
  - **The chat card.** In Claude: a tap on a `kartka:` link asks to open the browser; after the confirmation the
    linked card opens through the member's sign-in.
- **Accepted limits to watch.** None is a bug today:
  - A Space sync failure leaves that member's `kartka_list` row stale until the next publish, trash or restore of the
    artifact, or a `member` call for that email. Since Q109 every Space sync runs in the background, `member` included:
    a failed batch runs once more, and a second failure is only logged. A repeat of the same call repairs the row, and
    an editor can also repair a stale row by removing their own email. Right after an answer, `kartka_list` can lag by
    a moment.
  - The file list in a `kartka_read` header (the outline, a binary answer, a stale `known_version`) takes at most
    8 KiB (about 100 files with paths of up to about 40 characters). Past that, `files_more` counts the files it
    leaves out, and no call lists them; `kartka_edit` and reads by path still work, and the header's `hint` warns
    that a full replace deletes the files it does not name (ARCHITECTURE 7.1).
  - A removed member's open page keeps its content token for the current `rev`: up to 24 hours of HTML and
    agent files, no data, socket or new versions (ARCHITECTURE 4.6, 15).
  - A copied content token keeps reading HTML and files for up to 24 hours after its link is revoked
    (ARCHITECTURE 4.3).
  - The strict count per link lives in the Artifact DO's memory. It starts over when the DO leaves memory, so a
    slow trickle that lets the DO sleep between calls is not counted across the gap (ARCHITECTURE 9.10 step 10).
