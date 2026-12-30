# kartka: development, tests and deploy

How to build, check, run and deploy kartka. Commands marked **[not run]** need a Cloudflare account. The design is in
`docs/ARCHITECTURE.md`. Where each module lives, and the rules of the test infrastructure: `docs/CODEMAP.md`. The checks
that only the live system and real devices can do: `docs/VERIFY.md`.

## 1. Requirements

- Node 24 or newer and pnpm 12.25.1 (`packageManager` in `package.json`).
- TypeScript 7.1.2 (`tsc`, the native compiler) is a dev dependency. Nothing else needs a global install.
- Tests and local dev need no Cloudflare login: core's tests run with `remoteBindings: false`, and the dev scripts
  pass `--local`.
- The browser probe (section 2) needs a Chromium binary, such as Chrome for Testing.
- A deployment needs:
  - a Cloudflare account with Workers Paid, R2, Workers Analytics Engine and Zero Trust (Access);
  - a zone that holds the domain;
  - an API token (section 4);
  - `cloudflared`, for the smoke test.

### Install

```sh
pnpm install                                                # a normal install
pnpm install --frozen-lockfile                              # CI: fail if the lockfile would change
pnpm install --offline --frozen-lockfile --trust-lockfile   # no network: only the packages in the local store
```

The offline form is for a second worktree of the same repository and for the build trees that the probe and the
migration rehearsal make from release tags. It fails on a package that is not in the store, and it never writes the
lockfile. A change to `pnpm-lock.yaml` outside `importers:` means a new or changed package: it is not part of an
ordinary change.

## 2. Checks and tests

### The gate: `pnpm check`

```sh
KARTKA_CONFIG=kartka.config.example.json pnpm check
```

`scripts/check.ts` runs, in order, and stops at the first step that fails: Biome (`biome ci --error-on-warnings`),
`pnpm configure` (section 4), one build (`scripts/build/build.ts`, with the size pins), `pnpm -r run typecheck`,
`pnpm -r --parallel --no-bail run test`, and the ratchets (`pnpm ratchet`). It prints the time of each step. Every
change ends with it green.

- **Format and lint.** Biome 2.6.12 (`biome.jsonc`, decision 124 item B29) checks the format, the lint rules and the
  assist rules, and changes nothing. A warning fails it too.
  - `pnpm format` writes the format (`biome format --write`). Run it before a commit.
  - `pnpm lint` prints the lint findings (`biome lint`) and changes nothing.
  - Biome skips the docs, the style sheets' format, `page-api.ts` (it is served as kartka.d.ts), every `frozen/`,
    `golden/` and probe recording, and the files a script writes.
  - A rule that is off has its reason in `biome.jsonc`. Do not run a lint fix (`--write` on a rule, `--unsafe`): it is
    a code change. Make it in its own commit with its test.

- **The config.** The build runs `pnpm configure` first, so every check uses `kartka.config.json` when it exists and
  the example config when it does not. The goldens and the sameness baseline are recorded with the example config.
  So set `KARTKA_CONFIG=kartka.config.example.json` on every check command (the path is relative to the repo root).
  Run `pnpm configure` afterwards to go back to the local config.
- **CI.** `.github/workflows/check.yml` runs `pnpm install --frozen-lockfile` and `pnpm check` on every push, with
  the example config, read-only and with no secrets.
- **Release.** `pnpm release` runs the same check first (section 5).
- **Not in the gate:** `pnpm sameness`, `pnpm measure` and the browser probe. Run them before a merge or a release.

`typecheck` also runs `wrangler types` (`pnpm types` in apps/core), which writes `apps/core/worker-configuration.d.ts`.
That file is generated and not committed. Run `pnpm types` after `pnpm install` and after a change to the template or
the config, so the editor has the `Env` types. It needs no login or network.

### The packages

| Package | Runner | What it covers |
|---|---|---|
| `@kartka/proto` | vitest in Node | the shared wire and its grammars, guards, query semantics, the page API literals |
| `@kartka/site` | vitest in Node | the hosts and the Address model of this deployment |
| `@kartka/core` | vitest in workerd (`@cloudflare/vitest-plugin`), loads `apps/core/wrangler.jsonc` | the Worker, both Durable Objects, every route, MCP, the media cleaner, the agent view, the goldens, the oracles, the end-to-end flows, the migration rehearsal's offline part |
| `@kartka/shell` | vitest, project `dom` (happy-dom) | the link shell, the card client, rt, the chat viewer, the share panel, the shell's oracles and the replay |
| `@kartka/scripts` | vitest in Node | the build and its checks, configure, provision and release (Cloudflare and wrangler faked), smoke (against fakes), sameness, measure, the ratchets, the probe's flags |

One package: `pnpm --filter @kartka/core test`. One file: `cd apps/core && npx vitest run test/do/store.test.ts`.
The media cleaner alone, in Node: `cd apps/core && pnpm exec vitest run -c test/media/vitest.config.ts`.

Core tests have 20 s each (`testTimeout` in `apps/core/vitest.config.ts`). In workerd the first test of a file and
the lol-html fuzz test take 3 to 5 s alone, and more on a busy machine. If a test times out, run its file alone to
tell a slow machine from a fault.

The test keys (`K_LINK`, `K_CONTENT`, `K_VIEW`, `K_IMAGE`) are fixed in `apps/core/vitest.config.ts`. They are not
secrets. The Access key pair is made per run there, and the Worker fetches its JWKS through the test
`outboundService`, so production code has no test hook.

### The switches

| Variable | Read by | What it does |
|---|---|---|
| `KARTKA_CONFIG`, `KARTKA_STATE` | `scripts/configure.ts` | other config and state files, relative to the repo root (section 4) |
| `KARTKA_ALLOW_EXAMPLE=1` | configure in wrangler's build hook | lets `wrangler dev`, `wrangler types` or a `--dry-run` use example values; `pnpm dev`, `dev:content` and `types` set it |
| `VITE_KARTKA_GOLDEN_WRITE=1` | core's golden suites | rewrites every golden file that the run reaches; only a `VITE_` variable reaches workerd |
| `VITE_KARTKA_ORACLE_SEED=<text>` | `apps/core/test/oracle/gen.ts` (also the shell's oracles and replay) | another base seed for the generated cases (default `kartka-oracle-1`) |
| `VITE_KARTKA_ORACLE_SCALE=<n>` | the same | multiplies every generated case count (default 1) |
| `VITE_KARTKA_REHEARSE=<item>` | `apps/core/test/migrate/vitest.config.ts` | the migration item of an offline rehearsal (section 5) |
| `KARTKA_PROBE_RECORD` | the probe's recorder | `compare` (the default), `write`, `raw` (with `KARTKA_PROBE_RECORD_RAW=<dir>`) or `off` |

The probe's and smoke's own variables are with them below. A golden changes only with an approved change: write it,
read the diff, and commit it with the change. The rt bridge goldens of the shell (`apps/shell/test/dom/rt-golden/`)
are vitest file snapshots: `npx vitest run -u <file>` in apps/shell rewrites them. The rules of each golden family
are in CODEMAP ("Test infrastructure").

### Sameness, measure, ratchet

```sh
pnpm sameness            # build with the example config, then compare every output with scripts/sameness.baseline.json
pnpm sameness --record   # write the baseline (after a merge, with every difference explained)
pnpm measure             # build, then each pinned file against its pin and the byte ledger
pnpm ratchet             # no new import cycle, no new unused export
```

- `pnpm sameness` compares the sha256 and the size of every built browser file, every export of the generated
  modules, the Worker bundle (esbuild with wrangler's settings, without the `// <path>` lines) and every golden data
  file. `--save <dir>` writes readable copies of the bundles, and `--against <dir>` diffs them with another tree's.
  A difference exits 1.
- `pnpm measure` prints, for each pin of `scripts/build/sizes.ts`, the size, the pin, the free bytes, and the bytes
  used since the ledger (`scripts/build/ledger.json`) was recorded. It exits 1 when a size is at or over its pin.
  `--ledger` writes the ledger from this build.
- The pins: `shell.js` 69,120 B and 25,024 B gzip, `shell.css` 17,856 B, rt 44,480 characters, the viewer 61,760 B,
  `share.js` 44,160 B and 17,600 B gzip, `share.css` 26,560 B, each `l-*.json` 1,472 B and each `s-*.json` 2,752 B.
  A pin rises only with a written reason in the same change, in `sizes.ts` and in the ledger.
- `pnpm ratchet` reads `scripts/ratchet/cycles.allow` and `exports.allow`, which may only shrink (both are empty
  now). `--strict` also fails on a gone entry; `--update` rewrites the lists and refuses growth.

### The build's own checks

- **Mangled names.** `shell.js`, `share.js` and the viewer shorten the property names of `MANGLED_PROPS`
  (`scripts/build/build-lib.ts`; one list per area in `scripts/build/mangle/`). If a listed name is a word of proto,
  core, rt or the share contract, or is quoted in `apps/shell/src`, the build stops and names it with the reason.
  Take the name off the list or rename the member; never quote a listed name to work around it.
  `build-lib.test.ts` also fails on a listed name that is a DOM or JS name. A name that the code sets as a DOM
  attribute from an object's keys (`focusable` in `svgEl`) may not be listed either.
- **Chat-only code.** A statement of the card client that only the chat viewer runs is labelled `CHAT:`
  (`CHAT_ONLY`, `scripts/build/build-lib.ts`), and `shell.js` drops it. It must be dead by link on its own: behind a
  chat-only condition, or in a method that only the viewer calls. The tests run the source, so only the probe runs
  the dropped build: run it after such a change. `sizes.test.ts` fails on another label and checks that the chat
  CSP words are in the viewer only. `rt.test.ts` fails if the built rt has a
  `#` class member: rt keeps its syntax floor.
- **The words.** The build checks `apps/shell/i18n/*.json` and `apps/shell/src/share/i18n/*.json` against the English
  tables before it writes anything: no file for `ru`, `be` or `en`, no missing language, the same keys, the same
  `{slots}`, no empty or far too long text. Add a word to the English table and to all 15 files in one change.
- **The sizes.** The build checks every pin after it wrote its files, so `pnpm measure` can still show an over-pin
  build. `scripts/test/sizes.test.ts` checks them again and also pins parts of the CSS: the safe-area padding, the
  motion that moves only opacity and transform, and the frame's colour scheme. Edit `src/shell.css`, never
  `static/shell.css`.

### The browser probe

happy-dom has no real history, no top layer, no layout and no cross-origin frames. The probe
(`apps/shell/test/browser/nav-probe.ts`) drives a real Chromium through the DevTools protocol. It is not part of
`pnpm test`.

```sh
pnpm probe --chrome <Chrome for Testing binary> --dir <scratch dir> \
  [--builds <dir>] [--fixtures <dir>] [--tags <tag>[,<tag>]] [--cases 1,5] [--no-build]
```

| Flag | Variable | What it is |
|---|---|---|
| `--chrome` | `KARTKA_CHROME` | the Chromium binary (required) |
| `--dir` | `KARTKA_PROBE_DIR` | a scratch directory for the browser profile; without it a temporary one, removed afterwards |
| `--builds` | `KARTKA_PROBE_BUILDS` | where the release tags of the skew cases are built once and kept (default `<dir>/builds`) |
| `--tags` | `KARTKA_PROBE_TAGS` | the release tags to run against, instead of the newest ones; an empty value runs no skew pair |
| `--fixtures` | `KARTKA_FIXTURES` | the real card pages: `kauf-v3.html`, `car-v11.html` and `car-ph/<id>.webp` (not committed) |
| `--cases` | `NAV_CASES` | only these case numbers |

Other variables: `NAV_REPEAT=<n>` runs each case n times; `NAV_DUMP=<n>` caps each dumped value in a failure's notes;
`KARTKA_SHOTS=<dir>` saves screenshots of the chrome and the share panel; `KARTKA_PROBE_TOKEN=<token>` puts another
token in a person's address (a follow token opens every card at `/<B>/<A>~<root>/`, and then nothing is recorded).

Rules:
- **The browser.** The probe starts its browser only through `cdp.ts` `Browser.launch`: headless, a fresh profile
  under the probe directory, `--use-mock-keychain --password-store=basic`, and every host name but localhost
  resolving to nothing. It stops only that browser and removes the profile. Never start a test browser without the
  mock keychain: on macOS a real keychain prompt appears.
- **One probe at a time on a machine.** Cases 21 and 35 time out when another probe or a heavy test run competes for
  the CPU. Serialise probe runs (a lock around `pnpm probe`) and rerun a timed-out case alone before you look for a
  bug.
- **What it runs against.** The shell comes from the real Worker in local workerd (Miniflare, the example config, a
  run's own keys, no account, no network), on the deployed origins over TLS with the probe's own certificate. An
  edge stand-in plays Access and logs the requests that the cases read. The cards' socket and the content host are
  stand-ins: a fake socket put into the shell page, and the probe's card pages with a build's rt inlined.
- **Version skew.** The skew cases run the new build against the release tags that open tabs may still hold: the
  newest tag, and the one before it while the newest is less than 24 hours old (`servers/builds.ts`). Each tag is
  built once into `--builds`, with the offline install. Without a tag, those cases are skipped, and the probe says
  so; without `--fixtures`, so are cases 11 to 13.
  A skew pair checks the top address in the place form of its own shell (`Pair.placePath`): a shell from a tree with
  `packages/proto/src/place.ts` writes the place in the path with no fragment (decision 128); a release before it
  keeps the place in the top fragment, and that old form keeps working for its open tabs.
- **The recordings.** Each case's shell-rt messages are compared with `record/<case>.txt`, and a skew pair's with
  `record/<case>@<tag>….txt`, so a new release does not change the cases' own files. A difference fails the case.
  `KARTKA_PROBE_RECORD=write` writes the files of the cases that passed; review the diff before you commit it.
- It prints one line per case and exits 1 if any case failed. A failure also prints what each tab recorded: the top
  history calls, the frames, the tab's history, and the page's `popstate` and `hashchange` log.

The 48 cases, by file of `apps/shell/test/browser/cases/`:

| Cases | File | What they check |
|---|---|---|
| 1–8, 13–17 | `frame.ts` | navigation inside a card (ARCHITECTURE 9.12): the photo viewer, `pushState`, the clamp, the push gate, the restore, another file, a page dialog, a top reload, the car page's overlay, a slow shell page, native entries, Esc, the anchor under an overlay |
| 9–12, 24 | `skew.ts` | a release's `shell.js` with the new rt and the other way round; the two real pages against a release's rt; the switch between cards across versions |
| 18–23, 25, 26, 38; 18o, 21o, 23o | `deck.ts` | moving between cards (9.13): a tap in place, Forward, the row mark, a reload on B, refusing and silent cards, A-B-C, the gate, a tap that the page stops, the first tap of a new tab; the `o` cases run with the owner root |
| 27, 33 | `owner.ts` | the owner's addresses (decision 118: an old owner path is a dead link, a signed-in address of another root reloads, a token request without access, another site); the share panel's link request headers (decision 120) |
| 28–32, 34, 35 | `chrome.ts` | the chrome (9.13, 9.15): a dead link, the canvas in dark mode, the language, the toast, the card switch's motion, the cold open, the back pill |
| 36, 37 | `share.ts` | the share trigger and the panel (9.16): the lazy load, the phone's sheet and the PC popover, create, the link screen, copy, QR, the rows, revoke, extend, a notice, Ukrainian at 320 px |
| 39–42 | `page.ts` | outside links (B7) and Web Storage (B24): a top reload keeps both areas, another tab's `storage` event, a full store's eviction, which never takes the area of a page open in another tab or kept in a deck |
| 43–45 | `address.ts` | addresses and the place (decisions 128 to 130, ARCHITECTURE 9.17): a fragment pasted in the same tab is the card's next entry, Back returns, a path at a place after the link's token, a reload at the place; Copy at the start and at a place, its toast, From the start, the copied address opens there; `kartka.share` with no tap, the owner's panel with the focus in it, a member's copy at a named place, a link holder's `unavailable` |

Case 33 prints, on each run, what the browser sends with a same-origin `fetch()` from the shell page, which has
`Referrer-Policy: no-referrer`. The Worker takes a POST only with the shell's `Origin`. Chromium sends:

| Request | `Origin` | `Sec-Fetch-Site` | `Referer` |
|---|---|---|---|
| GET, the panel's init | none | `same-origin` | the origin and `/` |
| POST, the panel's init (`referrerPolicy: "strict-origin"`) | the shell's | `same-origin` | the origin and `/` |
| POST, no `referrerPolicy` | the shell's | `same-origin` | none |
| POST, mode `same-origin`, no `referrerPolicy` | the shell's | `same-origin` | none |
| POST, mode `same-origin`, `strict-origin` | the shell's | `same-origin` | the origin and `/` |

The Fetch standard asks for `Origin: null` in mode `same-origin` under `no-referrer`; Chromium sends the real Origin.
The panel's `strict-origin` keeps its POST working in an engine that follows the standard to the letter. Safari and
Firefox are in VERIFY.md.

## 3. Local dev

### Keys for local dev

Copy `apps/core/.dev.vars.example` to `apps/core/.dev.vars` and put in four keys: `K_LINK`, `K_CONTENT`, `K_VIEW`
and `K_IMAGE`, each at least 32 characters.

```sh
openssl rand -base64 32   # once per key
```

`.dev.vars` is git-ignored. Never commit it. Never use production keys here.

### Start the Worker

`wrangler dev` answers as one host per process: it presents every request to the Worker under one route. So the two
hosts need two processes, in two terminals. Each script runs `pnpm configure` first, so the hosts are the configured
ones (section 4).

```sh
pnpm dev           # the shell host on http://localhost:8787: shell, /ws, /api, /up, data.json, /mcp, /open
pnpm dev:content   # the content host on http://localhost:8789: agent content and /img/ (Worker name <worker>-content)
```

- **Shared state.** Both use `--persist-to <repo>/.wrangler/state`. Uploads and published files land in the same
  local R2 that the content host reads.
- **The second process.** `dev:content` (`scripts/dev-content.ts`) runs a second copy of the Worker with
  `--local-upstream <content host>`. It has its own Worker name, so it does not take the first process's place in the
  dev registry. The two processes do not share Durable Objects; the content host needs none.
- **Rebuilds.** Each process runs the build through the `build` hook in `wrangler.jsonc`, with `--from-wrangler`: if
  the config changed after wrangler read `wrangler.jsonc`, the build stops and asks for a restart.
- **A page in local R2 by hand:**

  ```sh
  cd apps/core
  npx wrangler r2 object put <r2Bucket>/a/<id>/<rev>/index.html --local --persist-to ../../.wrangler/state \
    --file index.html --content-type text/html
  ```

  A content token minted with the dev `K_CONTENT` opens it on the content host.

What does not work locally, on purpose:

- **MCP needs a real Access assertion.** There is no bypass, so nothing publishes locally without one; the
  end-to-end tests run the full flow instead. With a live Access application, send the output of
  `cloudflared access token -app=https://<domain>/mcp` as `Cf-Access-Jwt-Assertion` to `http://localhost:8787/mcp`.
  The Worker fetches the team's real JWKS, and the AUD in the state file must be the application's.
- **The agent page does not show in a local browser.** The CSPs name the configured origins: `frame-ancestors
  https://<domain>` on the content host and `frame-src https://u.<domain>` on the shell. URLs minted by MCP use those
  hosts too. The browser probe runs the shell on those origins instead (section 2).

The smoke test runs against the two local processes too (section 5). Stop the processes with Ctrl-C. To wipe the
local state, delete `.wrangler/state` at the repo root.

## 4. Configuration, state and keys

A deployment has three files. None of them is in git.

| File | Who writes it | What it holds |
|---|---|---|
| `kartka.config.json` (repo root) | the owner | the domain, the owners and optional overrides |
| `kartka.state.json` (repo root) | `pnpm provision` only | the account id, the zone and the Access application |
| the keys file (outside the repo) | `pnpm provision`, once | the four keys |

### The config: `kartka.config.json`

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

`scripts/configure.ts` refuses unknown keys and malformed values, with a hint for each. There are no aliases
(decision 58). A config of an older shape (`workers`, `zone`, `hosts`, `access`) is refused with the same config
rewritten in the current shape.

### The state: `kartka.state.json`

`pnpm provision` writes it. Do not edit it.

```json
{ "accountId": "<32 hex>", "zone": "example.com",
  "access": { "appId": "<uuid>", "teamDomain": "<team>.cloudflareaccess.com", "aud": "<64 hex>" } }
```

`access.appId` names the Access application. Provision finds the application by this id only, so a change of the
domain never makes a second application with a new AUD.

### What configure writes

`pnpm configure` reads the config and the state and writes these git-ignored files, only the ones that changed:

- `apps/core/wrangler.jsonc`, from `apps/core/wrangler.template.jsonc`: `routes` lists the domain and `u.<domain>`,
  both as custom domains, and the `LINK_RATE` rate limit comes from `LINK_RATE_LIMIT` and `LINK_RATE_PERIOD_S` of
  `apps/core/src/contracts/quotas.ts`;
- `apps/shell/static/_headers`: the shell profile (ARCHITECTURE 10.1);
- `apps/core/src/generated/deploy.gen.ts`: the Worker's values that code and tests import;
- `packages/site/src/generated/hosts.gen.ts`: the two hosts, which code reads through `packages/site/src/hosts.ts`.

`$KARTKA_CONFIG` and `$KARTKA_STATE` name other files. Without `kartka.config.json`, configure uses the example
config with `kartka.state.example.json`, so a fresh clone builds and tests. Do not deploy example values: wrangler's
build hook refuses them, an all-zero AUD, and a zone or domain under `example.com`. `pnpm dev`, `dev:content` and
`types` set `KARTKA_ALLOW_EXAMPLE=1`, because `wrangler dev` and `wrangler types` run the same hook and deploy
nothing. Set it yourself only for a local `wrangler dev` or a `wrangler deploy --dry-run`.

The template keeps, on purpose, the Durable Object class names, the migration tag `v1`, the binding names and the
compatibility date. Stored data depends on them, so no deployment changes them.

### The keys

The keys file is JSON with four keys, each at least 32 characters (`MIN_SECRET_LENGTH`). Provision makes it with mode
0600, in a directory with mode 0700. It may be a link (for example into a mounted vault); a link whose target is
missing counts as an existing file, so provision refuses it before any change rather than make new keys.

| Key | Signs | Rotating it |
|---|---|---|
| `K_LINK` | link tokens and owner tokens (ARCHITECTURE 4.2, 4.4) | revokes every link and owner token |
| `K_CONTENT` | content tokens (4.3) | revokes every open frame's token; shells fetch a new one on reconnect |
| `K_VIEW` | the chat viewer's view sessions (4.7) | stops new card sockets for at most 10 minutes; cards ask `viewer_open` again |
| `K_IMAGE` | image proxy URLs (4.9) | breaks every proxied image until its page is served again (the content cache key holds the key's id); open pages show broken images until they reload |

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

`pnpm provision` makes or checks every Cloudflare resource and the keys. `pnpm release` checks, deploys, tags and
checks again. Both are idempotent: run them again after any change to the config.

### `pnpm provision [--dry-run] [--app-id <uuid>]`

Provision reads everything first (`readWorld`), then prints a plan. A refusal comes before the first change, so a
refused run changes nothing. `--dry-run` stops after the plan.

1. **Zone.** It finds the zone whose name is the longest suffix of `domain`, and writes the zone and the account id to
   the state file.
2. **Access.** With an `appId` in the state file, it reads that application by its id. `--app-id` adopts an existing
   application once; its AUD stays. It refuses an application whose destinations do not name the domain: a wrong id
   must not strip another application's hosts. Without either id, it lists the account's applications only to refuse
   when one of them already names the domain (a lost state file); the refusal prints that application's id for
   `--app-id`. An application is never adopted by its domain. When none names the domain, it creates a self-hosted
   application named `<worker>-mcp` (ARCHITECTURE 4.10):
   - destinations `<domain>/mcp` and `<domain>/open/*`;
   - Managed OAuth with dynamic client registration, the callbacks of the popular MCP clients
     (`OAUTH_CONFIGURATION`, ARCHITECTURE 4.10), and any localhost or loopback callback;
   - the cookie: HttpOnly, with a path attribute, `SameSite=Lax`;
   - not in the App Launcher;
   - one allow policy `owners` with the emails from `owners`.

   On an existing application it sets the destinations to exactly that list and sets the cookie attributes. It turns
   Managed OAuth on if it is off. If Managed OAuth is on, it adds the redirect URIs of `OAUTH_CONFIGURATION` that the
   application does not have, after the application's own ones. It never removes one, and it needs no yes for this
   (the owner's decision of 2026-12-28). The plan prints `~ OAuth redirect URIs: +N` and each URI it adds. It keeps
   everything else: identity providers, session lengths, the OAuth grant and switches, other policies. The plan
   shows each change. A destination that would be removed loses Access at once, so it needs the same `y/N` as
   the owners below. Then it writes the application id, the team domain and the AUD to the state file.

   If the application in the state file was deleted, provision refuses. To make a new one (a new AUD), move
   `kartka.state.json` away, run provision again, then `pnpm release` at once: until then MCP refuses every request.
3. **Owners.** It compares `owners` with the email rules of the `owners` policy. On a difference it prints the diff,
   with the non-email rules it keeps, and asks `y/N` on a terminal. One question covers the owners and any
   destination to remove. Without a terminal it changes nothing, prints the diff and exits with an error. No flag
   skips the question; `--dry-run` prints the diff and never asks. A reusable `owners` policy is changed with its own
   update (`PUT /access/policies/<id>`) after the same yes; the plan says how many applications share it.
   - Each plan prints a WARNING line for every rule that admits more than the listed emails (a group, an email
     domain, `everyone`, another allow, bypass or non-identity policy). Provision does not remove them.
   - It prints a `WARNING   Access …` line for each CORS setting of the application (`options_preflight_bypass`, or a
     `cors_headers` field that is true or a non-empty list). With them, Access answers or passes CORS preflights on
     `/mcp` and `/open/*`, and only the Worker's own Origin and `Sec-Fetch-Site` check stays in front of the owner's
     token and link requests (ARCHITECTURE 9.14 item 6). kartka needs none of them; provision keeps them as they are.
4. **Keys.** If the keys file exists, it checks that it holds the four keys, each at least 32 characters. It never
   makes new keys over a file and never overwrites one. If the file does not exist and the Worker already has `K_*`
   secrets, it stops: new keys would revoke every link. Put the Worker's current keys into the file first (mode 600).
   Otherwise it makes four keys (32 random bytes each, base64url), writes the file and reminds you to copy it into a
   password manager.
5. **R2.** It creates the bucket if it is missing, in `r2Location` when set. It adds the lifecycle rule
   `expire-staged-uploads` (prefix `up/`, 1 day) if it is missing. A rule of that name with other settings is left as
   it is, with a warning. It never replaces the rule list, because that would drop the default rule for unfinished
   multipart uploads.
6. **Configure.** It runs `pnpm configure` with the new state.

### `pnpm release [--label <word>] [--take-over <worker>]... [--detach <host>]...`

1. It refuses example values, a missing state file, and a keys file that is missing, malformed or readable by other
   users.
2. It refuses a working tree with changes, untracked files included: the tag must name what is deployed. The tag is
   `r-<UTC date>`, or `r-<UTC date>-<label>` with `--label` (lowercase letters, digits and `-`, at most 32). A tag
   that exists already is refused: use another label.
3. It runs `pnpm check` on the example config, with no Cloudflare token, state file or `K_*` key in its
   environment. If it fails, nothing is deployed. Then it runs `pnpm build` with the real config.
4. For each host in `routes`, it asks the API which Worker owns that custom domain. A host that is free or already
   this Worker's is fine. A host of another Worker stops the release, unless `--take-over` names exactly that Worker:
   a non-interactive `wrangler deploy` would take it at once and without a question.
5. A custom domain of this Worker that `routes` no longer lists would be detached by the deploy, and its certificate
   deleted. Release stops, unless `--detach` names that host.
6. It deploys with `wrangler deploy --secrets-file <temporary file>`. The temporary file is a 0600 copy of the keys
   file in a 0700 directory, removed afterwards, also on Ctrl-C, a closed terminal or a kill (SIGTERM). Only
   `kill -9` can leave it in `$TMPDIR` (`kartka-release-*`); delete it then.
7. Right after the deploy it writes the annotated tag on the checked commit. The tag is local: release never pushes
   it (`git push origin <tag>` does). A failed tag prints FAIL and makes the exit code 1; the deploy stays.
8. It waits up to 15 minutes until each host answers over TLS. The certificate of a new host takes a few minutes.
9. It runs the post-deploy checks of `scripts/smoke/checks/deploy.ts`, which smoke runs first too: the shell page has
   every shell header (the CSP and COOP included); a 404 on the content host has the sandbox CSP; `/mcp` answers 401
   with a challenge that names `resource_metadata`. Each check prints PASS or FAIL, and any failure makes the exit
   code 1. Release never prints a key.

### First deploy

1. Write `kartka.config.json` (section 4).
2. Run provision **[not run]**. Copy the new keys file into a password manager.

   ```sh
   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account id> pnpm provision
   ```

3. Run release **[not run]**.

   ```sh
   CLOUDFLARE_API_TOKEN=<token> pnpm release
   ```

4. Connect an MCP client to `https://<domain>/mcp`.
5. For an agent in a cloud sandbox (Claude Duet, for example), add the domain to the sandbox's allowed domains once.
   Without it, `curl` uploads fail with a proxy 403 or "connection refused".
6. Wait about 45 s, then run the smoke test.

### The smoke test

```sh
cloudflared access login https://<domain>/mcp
KARTKA_ACCESS_TOKEN="$(cloudflared access token -app=https://<domain>/mcp)" pnpm smoke
```

Smoke (`scripts/smoke/smoke.ts`, one module per area in `scripts/smoke/checks/`) takes the hosts from the generated
config, so run `pnpm configure` first. On the production hosts it runs the deploy checks first. Then:

- **MCP:** the refusal without a token, the discovery document, `initialize`, `tools/list` (the viewer `_meta` on
  `kartka_publish` and `kartka_show` only), the guide, an agent upload declared and PUT as `curl` sends it (a JPEG
  with fake GPS), the run's card published with its share link in the same call, `data_write`, `data_query`, the reads
  (the outline, a binary file), `files_list`, a republish by `kartka_edit`, one with `replace: true` and `{keep}`, and
  the refusals of `kartka_publish {ref}` and of `kartka_edit` with `links`.
- **The link:** the shell page and its headers, two sockets with a write seen on the other, the content host's frame,
  the stored photo (no GPS, the orientation kept), a forged content token, no shell file on the content host, the
  image proxy, the reload with a new content token after a republish, `data.json`, the text view, `index.md`, a
  preview bot, a person's upload through `/api`.
- **The end of a link:** `member`, `link_revoke`, `bye revoked` with 4000 on the sockets, then the same 404 for the
  revoked link as for a forged one on `data.json` and the text view (decision 119), and a forged link on `/ws`.
- **Links between cards:** a target with the reach meta opens through the follow URL `/<target>/<source>~<token>/`,
  and a page that nothing links to answers 404.
- **The owner routes** (decisions 118, 120): the owner page `/open/<id>` with the owner headers, the token request and
  one through `?via=`, its refusals (another site, the content host, a typed address, another `Origin`,
  `Origin: null`, another `Kartka-Request` value: each the plain 404 with COOP and no CORS header), the links list, a
  links POST from another `Origin` and one with none (404, the list unchanged), and on the run's card a link made for
  an hour, extended by a day and revoked.
- Then it moves every card it published to the trash, also after a failure and on Ctrl-C.

It prints one PASS or FAIL line per check, with its time. A SOFT line depends on another site (the outside image) and
does not fail the run. Exit 0 if nothing failed, 1 on a FAIL, 2 on a usage error. Every token and token-bearing URL is
redacted. A run takes about 13 of the link's 60 requests a minute.

| Flag | Variable | Default |
|---|---|---|
| `--token=<jwt>` | `KARTKA_ACCESS_TOKEN` | runs `cloudflared access token` itself; prefer the variable (argv shows in `ps`) |
| `--shell=<origin>` | `KARTKA_SHELL_ORIGIN` | `https://<domain>` |
| `--content=<origin>` | `KARTKA_CONTENT_ORIGIN` | `https://u.<domain>` |
| `--mcp=<origin>` | `KARTKA_MCP_ORIGIN` | the shell origin |
| `--timeout=<ms>` | `KARTKA_SMOKE_TIMEOUT` | 15000, per request or socket wait |

Against local dev: `pnpm smoke --shell=http://localhost:8787 --content=http://localhost:8789`. With the shell origin
overridden no Access edge is in front, so the token also goes as `Cf-Access-Jwt-Assertion`.

### A storage migration

A change of the Durable Objects' stored rows (an entry appended to `ARTIFACT_MIGRATIONS` or `SPACE_MIGRATIONS` in
`apps/core/src/do/schema.ts`) ships in its own release, only after its two rehearsals pass and the owner approves it.
The item, the offline run and the local workerd run (old release, new build, old again, new again on one state) are
in `apps/core/test/migrate/README.md`:

```sh
cd apps/core && KARTKA_CONFIG=../../kartka.config.example.json VITE_KARTKA_REHEARSE=<item> \
  pnpm exec vitest run --config test/migrate/vitest.config.ts
node scripts/test/migrate-rehearse.ts --old <release tag> --new <ref> --item <item>
```

The item's own seed, written by the release before it, lives beside it when the frozen seed does not hold its cases
(MG1: `apps/core/test/migrate/mg1/`; MG2: `apps/core/test/migrate/mg2/`; MG3: `apps/core/test/migrate/mg3/`).
`--offline` makes the script check that seed again on a fresh worktree of the old release, then run the offline
rehearsal under the item:

```sh
node scripts/test/migrate-rehearse.ts --offline --old <release tag> --new <ref> --item <item>
```

`--old` is always the release that the item migrates from (its `from`): the script refuses any other. The migrations
ship one by one and in order: MG1 (Artifact schema 2), then MG2 (schema 3, `--old` MG1's release), then MG3 (schema
4, `--old` MG2's release; its rebuild of `files` writes each file row once). Each one is a release of its own; never
deploy two at once, and never skip one.

**The release of a migration.** It is a release of its own, with nothing else in it but a one-release field whose
release has come (MG1 drops the shell's sweep of the stores from before B24, MG3 the `listFiles` call without a page):

1. `pnpm release --label <item>` (it runs `pnpm check` first), then smoke as after every deploy.
2. Open the smoke card first, then the two regress pages (the car page and the Kaufland page: open, data, in-card
   navigation, Back). Each first open wakes the card on the new code and runs the migration once.
3. Watch the Worker's logs for 24 hours (the dashboard's Logs, or `pnpm exec wrangler tail` in `apps/core` after `pnpm configure`). A line with
   `schema_version` (`bad schema_version`, `schema_version N is newer than this code`) or a failed migration (for
   MG3, an SQLite error that names `files` or `files_new`) is an error: the card does not open until a fix is
   deployed.
4. Fix forward only. Older code refuses every card that woke on the new code (`schema_version N is newer than this
   code`), so there is no rollback past this release: never deploy the release before it again.

### Moving to a new domain

There are no aliases (decision 58): the Worker answers the domain and `u.<domain>` only, and any other host is 404.
Change `domain` in the config. Run provision in a terminal: it moves the Access destinations to the new domain and
asks `y/N` first, because a removed destination loses Access at once. Then run
`pnpm release --detach <old domain> --detach u.<old domain>`; the deploy detaches the old custom domains and
Cloudflare deletes their certificates. Links, `open_url` values and image URLs on the old domain stop working at once,
so change the MCP URL in every client to `https://<new domain>/mcp`.

### Moving to a new Worker name or a new bucket

Keep the old names when you can: set `worker`, `r2Bucket` and `opensDataset` to them. To move anyway:

1. **Back up first.** Read every artifact over MCP, the trashed ones too: the text files, the link list, the uploads
   list, and the docs from a socket `welcome`.
2. **Copy the bucket** with a throwaway Worker that binds both buckets. It must keep `httpMetadata` and
   `customMetadata`: `sha256` and `cleaned` steer republishing. Compare the key count, the sizes, the etags, the
   content types and the custom metadata.
3. **Move the Durable Objects with a transfer migration** in a one-off copy of `apps/core/wrangler.jsonc` that is never
   committed. Its `migrations` entry is `{ "tag": "v1", "transferred_classes": [{ "from": "ArtifactDO",
   "from_script": "<old worker>", "to": "ArtifactDO" }, { "from": "SpaceDO", "from_script": "<old worker>", "to":
   "SpaceDO" }] }`. Check through the API (`/workers/durable_objects/namespaces`) that the same namespace ids now
   belong to the new Worker. Later deploys use the normal generated config: its tag `v1` is already applied.
4. **Delete the old Worker** only after that check. Keep the old bucket until the owner says to delete it.
5. The opens log in Analytics Engine cannot be moved, so `link_log` and the panel's counts start over.

### Rules

- **Fix forward.** A deploy of older code can meet stored rows that it refuses, and an old Worker build needs the
  hosts and Workers of its own time. Roll back only to the release before, and only when no migration came between.
- **Wait before smoke.** For some seconds after a release a request can reach a server with the old version. Wait
  about 45 s before the smoke test, and rerun a failed run once before you look for a bug.
- **Changing a DO class or adding a migration.** Change the template or `do/schema.ts` and release; a migration also
  follows "A storage migration" above. Nothing else binds the classes.
- **Changing rt.** A new rt changes `RT_VERSION` and so the content cache key: no purge is needed.
- **Renaming or removing an MCP tool, or changing its `_meta` or input.** The server keeps no aliases. After the
  release, reconnect the connector in claude.ai and start new Claude Code sessions, so each client loads the new tool
  list. A client with the old list gets an unknown-tool error, or offers a call that the server refuses.
- **The rate limit per link** (ARCHITECTURE 9.10 step 10). Each link or member has four budgets of 60 a minute: its
  reads (`data.json` and the text view), the follows through it, its preview title, and the share panel's requests
  (`links` and `opens`). The `LINK_RATE` binding holds all four under the keys `<id>:l:…`, `<id>:f:l:…`, `<id>:p:l:…`
  and `<id>:k:m:…` (`m:` for members). The binding counts on each server apart, so it is only a cheap first filter;
  the strict count is the Artifact DO's rolling window in memory (`RollingLimit`), which a deploy starts over. To
  change the limit, change `LINK_RATE_LIMIT` and `LINK_RATE_PERIOD_S` in `apps/core/src/contracts/quotas.ts`:
  configure writes the binding from them, and every budget reads them.
- **Without the scripts.** Each step above is a plain API call or `wrangler` command. Never run
  `wrangler r2 bucket lifecycle set --file`: it drops the default multipart rule.

## 6. Open live checks

The checks that only the live system and real devices can do are listed once, in `docs/VERIFY.md`.
