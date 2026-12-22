# kartka

**Live, shared web pages that AI agents publish over MCP, on your own Cloudflare account.**

An agent writes a small HTML app: a checklist, a form, a shopping list, a dashboard. It publishes the app with one
MCP call and gets a link. People open the link in any browser, with no account, and work in the page together:
every change shows at once on every open copy. Later the agent reads the data back over MCP.

*Kartka* (картка) is Ukrainian for "card".

> [!WARNING]
> **Written by an AI agent, and not audited.** Claude Code (Anthropic) wrote nearly all of the code, the tests and
> the docs. The maintainer set the requirements, made the design decisions and approved each production step, but
> did not review every line.
>
> - Read the code before you deploy it. Start with the security parts: tokens, Access checks, uploads, the media
>   cleaner and the image proxy.
> - Rehearse deploys and migrations on a scratch Cloudflare account first, and keep your own backups.
> - Do not trust a doc or a comment because it sounds sure. Check what matters against the code and the Cloudflare
>   documentation.
>
> There is no warranty (see [LICENSE](LICENSE)).

## Contents

- [Why kartka](#why-kartka)
- [How it works](#how-it-works)
- [Features](#features)
- [Quick start](#quick-start)
- [Deploy to Cloudflare](#deploy-to-cloudflare)
- [Connect an agent](#connect-an-agent)
- [Writing pages](#writing-pages)
- [MCP tools](#mcp-tools)
- [Limits](#limits)
- [Security model](#security-model)
- [Costs](#costs)
- [Status](#status)
- [Development](#development)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Licence](#licence)

## Why kartka

Chat assistants can already draw an interactive page next to the conversation. kartka takes that idea out of the
chat:

- **Any MCP client can publish.** Claude, Claude Code or another MCP client publishes the page.
- **People open it by a link.** They need no account and no app.
- **The data is shared and live.** Several people fill in one page at the same time.
- **Agents read the data back.** The agent can act on what people entered.
- **Everything runs in your Cloudflare account,** on your domain, under your Zero Trust policy.

## How it works

```
  Agents (MCP + OAuth via Access)                      People (link with a token)
            │                                                │
            ▼                                                ▼
  mcp.kartka.example.com ──┐                     kartka.example.com  (shell, static)
   [Zero Trust Access]     │                             │   WebSocket / API
                           ▼                             ▼
                 ┌──────────── Worker kartka-core ──────────────┐
                 │  MCP server (stateless)                      │
                 │  Space DO (one per owner)                    │
                 │  Artifact DO (one per artifact, SQLite)      │──► R2 (HTML, files)
                 └──────────────────────────────────────────────┘──► Analytics Engine (opens log)
                                     ▲
              u.kartka.example.com ──┤  agent HTML and files (sandbox, read-only)
            img.kartka.example.com ──┘  image proxy for images from other sites (signed URLs)
```

**Hosts.** kartka uses four hosts, each for one purpose:

| Host | Who uses it | What it serves |
|---|---|---|
| `mcp.` | agents and owners | the MCP server, behind Cloudflare Access |
| shell | people with a link | the page shell, the WebSocket, uploads and `data.json` |
| `u.` | the browser only | untrusted agent HTML and files, in a sandboxed frame |
| `img.` | the browser only | images from other sites, through a signed proxy |

**Workers.** There are two:
- **`kartka-core`** holds the MCP server, the two Durable Object classes, the content host and the image proxy.
- **`kartka-shell`** serves the static shell, the WebSocket, uploads and `data.json`. It reaches the Durable
  Objects through a binding.

**Storage.**
- Each artifact is one Durable Object with SQLite: its versions, data, links and members. It syncs every open tab
  over hibernating WebSockets.
- Each owner has one Space Durable Object that lists their artifacts.
- Files live in R2.
- Link opens go to Workers Analytics Engine.

## Features

**For agents**
- **Publish over MCP.** Publish `index.html` plus up to 99 other files. There is no build step.
- **Edit in place.** `kartka_edit` replaces text fragments or files and makes one new version. A stale
  `base_version` fails with a conflict, so two agents cannot overwrite each other by accident.
- **Read the data back.** Read data over MCP, or as JSON from any link's `data.json`.
- **Big files out of band.** `kartka_upload` gives a one-time URL. The agent sends a photo or video there with `curl`
  from its sandbox, then publishes it by path.
- **Chat cards.** In Claude, a published page shows as a live card in the conversation (MCP Apps), with the same
  data as the link.

**For people**
- **Personal links.** Each person gets their own link at the level `view` or `data`, with an optional expiry. The
  owner can revoke a link at any time and see who opened it and when.
- **Live sync.** A change shows at once in every open tab, on every device.
- **Photo uploads from the page.** The browser makes photos smaller (WebP, at most 2048 px) before it sends them.

**For owners**
- **Zero Trust sign-in.** Owners sign in through Cloudflare Access (Managed OAuth with dynamic client registration).
  No passwords are stored in kartka.
- **Spaces and shared editing.** Each owner has a space. An author can add other owners as editors by email.
- **Trash.** A deleted artifact stays in the trash for 30 days and can be restored.

**Privacy**
- **No location in media.** The server removes GPS and camera metadata from every photo and video before it is stored.
  It keeps the orientation and does not recompress the file. It refuses HEIC, with a hint to convert the file to JPEG.
- **No third-party requests from pages.** An image from another site loads through kartka's own signed proxy. The
  page never talks to that site.
- **A secret scan.** Publishing refuses files that look like they hold API keys or other secrets.

## Quick start

To try the code locally, you need Node 24 or newer and pnpm 12.25.1. You do not need a Cloudflare login:

```sh
git clone https://github.com/sstepanchuk/kartka.git
cd kartka
pnpm install
pnpm -r typecheck
pnpm -r test
```

Without a local config, the tests use `kartka.config.example.json`. To run it for real, deploy it (below).

## Deploy to Cloudflare

**You need:**
- A Cloudflare account with a zone (domain) for the four hosts.
- Workers Paid. The design keeps usage close to the Free plan limits, see [Costs](#costs).
- R2 and Workers Analytics Engine in that account.
- Cloudflare Zero Trust with Access, for the owners' sign-in.

The steps below are short. [docs/DEV.md](docs/DEV.md), sections 4 and 5, explains each one and why.

1. **Write the deployment config.** Every value of one deployment lives in `kartka.config.json`, which git ignores:

   ```sh
   cp kartka.config.example.json kartka.config.json
   ```

   - Set these values:
     - the Worker names;
     - your zone;
     - the four hosts (`hosts.shell`, `hosts.mcp`, `hosts.content`, `hosts.images`);
     - the R2 bucket;
     - the opens dataset.
   - Then run `pnpm configure`. It writes both `wrangler.jsonc` files, the shell's `_headers` and a generated
     TypeScript module.
   - `pnpm build` runs `pnpm configure` too. `wrangler deploy` refuses the example values, so a missing
     `kartka.config.json` cannot reach your account.

2. **Create the R2 bucket** once. Add a rule that deletes agent uploads that were never published after one day:

   ```sh
   pnpm --filter @kartka/core exec wrangler r2 bucket create <r2Bucket>
   pnpm --filter @kartka/core exec wrangler r2 bucket lifecycle add <r2Bucket> expire-staged-uploads up/ --expire-days 1
   ```

3. **Create the Access application.**
   - Make a self-hosted application for `hosts.mcp`, with Managed OAuth (DCR) and a policy that lists the owners'
     emails.
   - Allow the claude.ai, localhost and loopback callbacks.
   - Put its AUD tag in `access.aud` and its team domain in `access.teamDomain`.
   - Run `pnpm configure` again.

4. **Set the secrets.**
   - Both Workers need `K_LINK`, `K_CONTENT` and `K_VIEW`, with the **same values** in both. Each must be at least
     32 characters long.
   - Only `kartka-core` needs `K_IMAGE`, the key that signs image proxy URLs.

   ```sh
   openssl rand -base64 32                                          # once per key
   pnpm --filter @kartka/core exec wrangler secret put K_LINK       # then K_CONTENT, K_VIEW and K_IMAGE
   pnpm --filter @kartka/shell exec wrangler secret put K_LINK      # K_LINK, K_CONTENT and K_VIEW, the same values
   ```

   The first deploy can refuse because `secrets.required` lists secrets that the Worker does not have yet. If it
   does, deploy with `wrangler deploy --secrets-file <file>`. The file is a local JSON file: never commit it.

5. **Build and deploy, core first.** `kartka-shell` binds the Durable Object classes of `kartka-core`, so those
   classes must exist first.

   ```sh
   pnpm build
   pnpm --filter @kartka/core exec wrangler deploy
   pnpm --filter @kartka/shell exec wrangler deploy
   ```

   Cloudflare creates the custom domains and their certificates. The certificates for the second-level hosts can
   take a few minutes.

6. **Run the smoke test.**
   - `node scripts/smoke/smoke.ts` checks a live deployment from end to end:
     - it uploads a photo as an agent would;
     - it publishes a test artifact;
     - it checks MCP, a link, two sockets, the content host, the image proxy, `data.json`, an upload and
       revocation;
     - it moves the test artifact to the trash.
   - It needs an Access application token. The file header tells how to get one.

To move a running deployment to new Worker names, a new bucket or new hosts without data loss, follow
[docs/DEV.md](docs/DEV.md), section 5. Rollback across that move is not possible.

## Connect an agent

The MCP URL is `https://<hosts.mcp>/mcp`, for example `https://mcp.kartka.example.com/mcp`.

- **claude.ai and the Claude apps.** Add a custom connector with this URL. Sign-in goes through Access, with OAuth
  and automatic client registration.
- **Claude Code:**

  ```sh
  claude mcp add --transport http kartka https://mcp.kartka.example.com/mcp
  ```

- **Agents in a cloud sandbox,** for example Claude Duet, upload big files with `curl` to the shell host. Add the
  shell host (`hosts.shell`) to the sandbox's allowed domains once, in the Claude or Duet settings. Without it,
  `curl` fails with a proxy 403 or "connection refused", and the guide tells the agent to ask for this.

Ask the agent to call the `guide` tool before it writes its first page. The guide holds the page contract, the
rules and the limits.

## Writing pages

Every published page already has the runtime: the global `kartka`. Pages are plain JavaScript, with types from
`kartka.d.ts`. Values from data always go in as text, never as markup.

```js
const db = await kartka.use("db");               // null for a static view
db.collection("tasks").orderBy("at").onSnapshot(snap => {
  list.replaceChildren(...snap.docs.map(d => {
    const li = document.createElement("li");
    li.textContent = String(d.data().title);
    return li;
  }));
});
await db.collection("tasks").add({ title: "Bread", done: false, at: Date.now() });

const files = await kartka.use("files");         // null at the view level
const { id } = await files.upload(blob);         // photos are compressed (WebP where the browser can)
await db.doc("tasks/t1").update({ photo: id });  // only the id goes into the data

const local = await kartka.use("local");         // memory of one device, instead of localStorage
await local.set("filter", "done");
```

The page runtime gives four things:

| Service | What it is |
|---|---|
| `db` | a live document database |
| `files` | uploads |
| `storage` | a live key-value store |
| `local` | memory of one device |

Pages written for Claude artifacts' `window.claude.use` work too. The full contract is `kartka.d.ts`. Agents get it
from the `guide` tool, topic `api`.

## MCP tools

The server has 20 tools. The model can call 19 of them. `viewer_open` is for the chat card only.

| Group | Tools |
|---|---|
| Contract | `guide` |
| Pages | `kartka_publish`, `kartka_edit`, `kartka_read`, `kartka_list`, `kartka_delete`, `kartka_restore`, `kartka_show`, `kartka_upload`, `files_list` |
| Links | `link_create`, `link_list`, `link_revoke`, `link_log` |
| Editors | `member_add`, `member_remove` |
| Data | `data_get`, `data_query`, `data_write` |
| Chat card | `viewer_open` |

Arguments, errors and paging: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), section 7, or the `guide` tool, topic
`tools`.

## Limits

These are the main ones. The `guide` tool lists them all.

| What | Limit |
|---|---|
| One version | 100 files, 250 MB |
| Files sent inline in an MCP call | 2 MB each, 10 MB per call |
| Photos, videos and other big files | 25 MB each |
| Uploads per artifact per UTC day | 1 GB and 10,000 files |
| One data document | 256 KB |
| One tool answer | 40 KB; longer reads come in pages |
| Trash | 30 days |

## Security model

**Who can do what.**
- **Owners and their agents** reach the MCP server only through Cloudflare Access. `kartka-core` checks the Access
  JWT and its AUD on every MCP request.
- **People** hold a link token. A link token is signed with HMAC and has the level `view` or `data`. The Worker drops
  a token with an invalid signature before it reaches a Durable Object.

**Isolation of agent code.**
- Agent HTML runs in a sandboxed iframe on its own host, with an opaque origin. It never sees the link token.
- The server sets the Content Security Policy, not the agent HTML.
- The shell and the content host set no cookies.

**Abuse limits.**
- Each socket has rate limits.
- Each artifact has daily ceilings on writes and uploads. They guard against a broken page.

**Media and outside content.**
- An agent upload is checked against its declared size and SHA-256.
- Every photo and video is cleaned of location and camera metadata before it is stored.
- The image proxy loads only images whose URLs are in the published code, each URL signed with `K_IMAGE`. It
  fetches only public https hosts and only raster images.

**Known limits.**
- A page that has data can still send it away, for example by moving its frame to another site. The design protects
  the token, not the data. For this reason, only owners' agents can publish HTML.
- Some isolation details are not yet checked in real browsers. [docs/DEV.md](docs/DEV.md), section 6, lists them.

The full model: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), sections 4 and 10.

**Reporting.** Do not post a security problem in a public issue. Open an issue that asks for a private contact, and
give no details in it.

## Costs

kartka uses no KV, no D1 and no cron.
- **Open tabs without actions cost nothing.** Their sockets hibernate.
- **A change to a field** costs one SQLite row and a twentieth of a Durable Object request.
- **The shell** is a static asset, so its requests are free.

On Workers Paid, set spend limits and notifications for Workers and Durable Objects. The cost of each action:
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), section 11.

## Status

- **In daily use** on one personal deployment.
- **The chat card is checked live** on Android, in Claude Duet and in the normal chat.
- **Not yet checked:**
  - claude.ai on the web, Claude Desktop and iOS;
  - Safari;
  - Gemini CLI and other MCP clients.
- **No CI yet.** The tests run locally: about 960 Vitest tests on the Workers runtime, plus a smoke test against a
  live deployment.

[docs/DEV.md](docs/DEV.md), section 6, lists every open check.

## Development

The code is TypeScript 7.1, strict, in a pnpm workspace:

| Path | What it is |
|---|---|
| `apps/core` | the `kartka-core` Worker: MCP, Durable Objects, content host, image proxy, media cleaner |
| `apps/shell` | the `kartka-shell` Worker, the browser shell, the page runtime `rt.js` and the chat viewer |
| `packages/proto` | shared types: WebSocket messages, bridge, MCP tools, the `kartka.d.ts` contract |
| `scripts` | the deployment config writer and the smoke test |
| `docs` | the design and how to run it |

Useful commands:

```sh
pnpm -r typecheck
pnpm -r test
pnpm build
```

To run both Workers locally, see [docs/DEV.md](docs/DEV.md), section 3.

## Documentation

| Document | What it holds |
|---|---|
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | the design and the source of truth; section 16 is the change history |
| [docs/DECISIONS.md](docs/DECISIONS.md) | the owner's decisions and their reasons |
| [docs/DEV.md](docs/DEV.md) | tests, local dev, configuration, secrets, deploy and moves |
| [docs/MODULES.md](docs/MODULES.md) | module ownership and contracts |
| [docs/research/](docs/research/) | the research reports behind the design |

## Contributing

Bug reports and pull requests are welcome.
- Run `pnpm -r typecheck` and `pnpm -r test` before you send a change.
- When a change alters the design, update `docs/ARCHITECTURE.md` in the same change. The docs are the source of
  truth.
- Changes made with an AI agent are fine. Say so in the pull request, and review them as carefully as any other
  code.

## Licence

GNU Affero General Public License v3.0. See [LICENSE](LICENSE). If you run a changed copy as a network service, you
must offer its source to its users.
