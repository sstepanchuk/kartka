# kartka

> [!WARNING]
> **This project was written by an AI agent.** Claude Code (Anthropic) wrote nearly all of the code, the tests and
> the docs. The maintainer set the requirements, made the design decisions and approved each production step, but
> did not review every line. Treat it as unaudited software:
>
> - Read the code before you deploy it, above all the security parts: tokens, Access checks, the upload path, the
>   media cleaner and the image proxy.
> - Rehearse migrations and deploys on a scratch Cloudflare account first, and keep your own backups.
> - Do not trust the docs and comments just because they sound sure: check what matters against the code and the
>   Cloudflare documentation.
>
> It comes with no warranty (see LICENSE). Bug reports and fixes are welcome.

kartka is a self-hosted analog of Claude artifacts on Cloudflare. AI agents publish live, shared HTML pages over
MCP. People open a page by a link, enter data and upload photos, and every open copy of the page updates live. The
agent reads the data back over MCP or as JSON.

It runs on Cloudflare Workers, Durable Objects and R2, in your own Cloudflare account and on your own domain.

## Features

- **Publish over MCP.** An agent (Claude Code, claude.ai, the Claude apps or any MCP client) publishes `index.html`
  plus optional files. No build step. Live-checked so far: Claude Duet on Android; other clients, Gemini CLI too,
  are still to check (docs/DEV.md 6).
- **Links for people.** A personal link per person, at the level `view` or `data`, with its own expiry and
  revocation. Nobody needs an account to open a link.
- **Zero Trust for owners.** Owners sign in through Cloudflare Access (Managed OAuth). Each owner has a space, and an
  author can add other owners as editors by email.
- **Live sync.** Each artifact is one Durable Object with SQLite and hibernating WebSockets. A change shows at once
  in every open tab.
- **Page API.** A small runtime in every page gives a document database (`db`), file uploads (`files`), a key-value
  store and per-device memory. Pages written for `window.claude.use` also work.
- **Chat cards.** In Claude, a published page shows as a live card (MCP Apps), with the same data and socket as a
  link.
- **Agents read the data back.** MCP tools read and write the data, and each link also serves `data.json`.
- **Agent uploads.** For photos and videos too big for MCP, `kartka_upload` gives the agent a one-time URL on the
  shell host. The agent sends the file there with `curl` from its sandbox and then publishes it by path. Originals
  are kept as sent; nothing is compressed.
- **No location data.** The server removes location and camera metadata from every photo and video, from agents
  and from people, and keeps only the orientation. HEIC is refused with a hint to convert it to JPEG.
- **Images from other sites.** A page may show an image from another https site when its full URL is written in the
  page's code. The image loads through a signed image proxy on its own host, so the page never talks to that site.
- **Sandboxed content.** Agent HTML runs in a sandboxed iframe on a separate host. It never sees the link token.
- **Opens log.** Every open of a link goes to Workers Analytics Engine.

## Architecture at a glance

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

- **Four hosts.** The MCP host is for agents and owners, behind Access. The shell host is for people with a link,
  and takes agent uploads. The content host serves untrusted agent HTML and files. The images host is the image
  proxy.
- **Two Workers.** `kartka-core` holds the MCP server, the two Durable Object classes, the content host and the image
  proxy.
  `kartka-shell` serves the static shell, the WebSocket, uploads and `data.json`, and reaches the Durable Objects
  through a binding.
- **TypeScript 7.1 everywhere**, strict. The repository is a pnpm workspace:

  | Path | What it is |
  |---|---|
  | `apps/core` | the `kartka-core` Worker |
  | `apps/shell` | the `kartka-shell` Worker, the browser shell, the page runtime `rt.js` and the chat viewer |
  | `packages/proto` | shared types: WebSocket messages, bridge, MCP tools, the `kartka.d.ts` contract |
  | `scripts` | the deployment config writer and a post-deploy smoke test |
  | `docs` | the design and how to run it |

## Requirements

- A Cloudflare account with a zone (domain) for the four hosts. The project runs on Workers Paid, and its costs are
  kept close to the Free plan limits.
- R2 and Workers Analytics Engine in that account.
- Cloudflare Zero Trust with Access, for the owners' sign-in (a self-hosted Access application with Managed OAuth).
- Node 24 or newer and pnpm 12.25.1.

## Setup and deploy

The full steps, with the reasons behind them, are in [docs/DEV.md](docs/DEV.md), sections 4 and 5.

1. **Install and test.**

   ```sh
   pnpm install
   pnpm -r typecheck
   pnpm -r test
   ```

   Tests need no Cloudflare login. Without a local config they use `kartka.config.example.json`.

2. **Write the deployment config.** Every value of one deployment lives in `kartka.config.json`, which git ignores.

   ```sh
   cp kartka.config.example.json kartka.config.json
   ```

   Set the Worker names, your zone, the four hosts (`hosts.shell`, `hosts.mcp`, `hosts.content`, `hosts.images`),
   the R2 bucket and the opens dataset. Then run `pnpm configure`. It writes both `wrangler.jsonc` files, the
   shell's `_headers` and a generated TypeScript module. `pnpm build` runs it too. `wrangler deploy` refuses to run
   on the example values, so a missing `kartka.config.json` cannot reach your account.

3. **Create the R2 bucket** once, with a rule that deletes agent uploads that were never published after a day:

   ```sh
   pnpm --filter @kartka/core exec wrangler r2 bucket create <r2Bucket>
   pnpm --filter @kartka/core exec wrangler r2 bucket lifecycle add <r2Bucket> expire-staged-uploads up/ --expire-days 1
   ```

4. **Create the Access application.** Make a self-hosted application for `hosts.mcp` with Managed OAuth (DCR) and
   a policy that lists the owners' emails. Allow the claude.ai, localhost and loopback callbacks. Put its AUD tag
   in `access.aud` and its team domain in `access.teamDomain`, then run `pnpm configure` again.

5. **Set the secrets.** Both Workers need `K_LINK`, `K_CONTENT` and `K_VIEW`, with the **same values** in both.
   Each must be at least 32 characters.

   `kartka-core` also needs `K_IMAGE`, the key that signs image proxy URLs; only `kartka-core` has it.

   ```sh
   openssl rand -base64 32                                          # once per key
   pnpm --filter @kartka/core exec wrangler secret put K_LINK       # then K_CONTENT, K_VIEW and K_IMAGE
   pnpm --filter @kartka/shell exec wrangler secret put K_LINK      # K_LINK, K_CONTENT and K_VIEW, the same values
   ```

   If the first deploy refuses because `secrets.required` lists secrets that the Worker lacks, deploy with
   `wrangler deploy --secrets-file <file>` instead (a local JSON file; never commit it).

6. **Build and deploy, core first.** `kartka-shell` binds the Durable Object classes of `kartka-core`, so those
   must exist first.

   ```sh
   pnpm build
   pnpm --filter @kartka/core exec wrangler deploy
   pnpm --filter @kartka/shell exec wrangler deploy
   ```

   Cloudflare creates the custom domains and their certificates. Certificates for the second-level hosts can take
   a few minutes.

7. **Smoke test.** `node scripts/smoke/smoke.ts` uploads a photo as an agent would, publishes a test artifact and
   checks MCP, a link, two sockets, the content host, the image proxy, `data.json`, an upload and revocation, then
   moves the artifact to the trash. It needs an Access application token; its usage is in the file header. The
   check that loads an outside image is soft: if that site is down, it is reported but does not fail the run.

8. **Connect the MCP server.** The URL is `https://<hosts.mcp>/mcp`, for example
   `https://mcp.kartka.example.com/mcp`.
   - claude.ai and the Claude apps: add a custom connector with this URL. Sign-in goes through Access (OAuth with
     automatic client registration).
   - Claude Code: `claude mcp add --transport http kartka https://mcp.kartka.example.com/mcp`.

   Ask the agent to call the `guide` tool before it writes its first page.

   For agent uploads from a cloud sandbox (Claude Duet, for example), add the shell host (`hosts.shell`) to the
   allowed domains in the Claude or Duet settings once. Without it, the agent's `curl` fails with a proxy 403 or
   "connection refused", and the guide tells the agent to ask for this.

## The page API

The runtime is already in every published page. Values from data go in as text, never as markup.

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
```

The full contract is `kartka.d.ts`; the `guide` tool gives it to agents (topic `api`). The MCP tools are listed in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), section 7.

## Status

kartka is in use in production. The chat card is checked live on Android in Claude Duet. The regular chat,
claude.ai web, Desktop and iOS are not checked yet; [docs/DEV.md](docs/DEV.md) section 6 lists
what is still open.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md): the design, the source of truth. Section 16 is the change history.
- [docs/DECISIONS.md](docs/DECISIONS.md): the owner's decisions.
- [docs/DEV.md](docs/DEV.md): tests, local dev, configuration, secrets and deploy.
- [docs/MODULES.md](docs/MODULES.md): module ownership and contracts.
- [docs/research/](docs/research/): the research reports behind the design.

## Licence

GNU Affero General Public License v3.0. See [LICENSE](LICENSE). If you run a changed copy as a network service,
you must offer its source to its users.
