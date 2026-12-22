# kartka

kartka is a self-hosted analog of Claude Code artifacts, with a wider feature set. An AI agent publishes a small
web app over MCP. People open it with a link and use it together. Each change shows at once on all open copies.

> [!WARNING]
> **Claude Code wrote nearly all of this project.** The maintainer set the requirements, made the design decisions
> and approved each production step, but did not review every line. Read the code before you deploy it. There is no
> warranty (see [LICENSE](LICENSE)).

## Terms

| Term | Meaning |
|---|---|
| Artifact | A small web app that an agent publishes. It has HTML, other files and data. |
| Owner | A person who signs in through Cloudflare Access. Only owners and their agents publish artifacts. |
| Link | A URL that gives one person access to one artifact. |
| Card | An artifact that shows live in a Claude chat. |

## Features

kartka does the same job as Claude Code artifacts. It also has these features:

- Any MCP client that supports OAuth can publish and edit artifacts.
- Each person gets a personal link with the level `view` or `data`. A link can have an expiry date.
- The owner can revoke a link at any time and see who opened it and when.
- People with a `data` link write data together, live.
- Agents read and write the data over MCP. Each link also gives the data as JSON, at `data.json`.
- Agents upload photos and videos of up to 25 MB with `curl`, outside of MCP.
- An author can add other owners as editors of an artifact.
- Artifacts show as live cards in Claude chats, through MCP Apps.
- A deleted artifact stays in the trash for 30 days.
- The server removes location and camera data from all photos and videos. It keeps the orientation and does not
  recompress the files.
- Images from other sites load through a signed image proxy.
- kartka runs in your Cloudflare account, on your domain.

## How it works

```
  Agents (MCP + OAuth via Access)                      People (link with a token)
            │                                                │
            ▼                                                ▼
  kartka.example.com/mcp ────────────┐   kartka.example.com  (shell, WebSocket, API)
   [Access on /mcp and /open/*]      │           │
                                     ▼           ▼
                 ┌──────────────── Worker kartka ───────────────┐
                 │  MCP server (stateless), shell routes        │
                 │  Space DO (one per owner)                    │
                 │  Artifact DO (one per artifact, SQLite)      │──► R2 (HTML, files)
                 └──────────────────────────────────────────────┘──► Analytics Engine (opens log)
                                     ▲
              u.kartka.example.com ──┘  agent HTML and files (sandbox, read-only),
                                        /img/: image proxy for images from other sites (signed URLs)
```

The diagram uses the example domain from `kartka.config.example.json`.

- One Worker serves two hosts. It holds the MCP server, the shell, the Durable Objects, the content and the image
  proxy.
- The domain serves the shell that people open, the WebSocket, uploads, `data.json`, MCP and the owner's sign-in.
- `u.<domain>` serves the agent's HTML and files, and the image proxy. The HTML never shares an origin with the
  link tokens.
- Each artifact is one Durable Object with SQLite. It keeps the versions, the data, the links and the editors.
- Each owner has one Space Durable Object with a list of the owner's artifacts.
- R2 keeps the files. Workers Analytics Engine keeps the log of link opens.

## Requirements

- Node 24 or newer and pnpm 12.25.1.
- For a deployment, a Cloudflare account with these items:
  - Workers Paid
  - a zone for the domain
  - R2 and Workers Analytics Engine
  - Zero Trust with Access
  - an API token with the permissions in [docs/DEV.md](docs/DEV.md), section 4
- `cloudflared`, for the smoke test.

## Install and test

```sh
git clone https://github.com/sstepanchuk/kartka.git
cd kartka
pnpm install
pnpm -r typecheck
pnpm -r test
```

The tests do not need a Cloudflare login. Without a local config, they use `kartka.config.example.json`.

## Deploy

[docs/DEV.md](docs/DEV.md), sections 4 and 5, explains each step.

1. Copy the example config. Git ignores `kartka.config.json`.

   ```sh
   cp kartka.config.example.json kartka.config.json
   ```

2. In `kartka.config.json`, set `domain` and the owners' emails in `owners`.
3. Run `pnpm provision`. It finds the zone, creates the Access application, the R2 bucket and the keys, and runs
   `pnpm configure`.

   ```sh
   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account id> pnpm provision
   ```

4. Copy the keys file into a password manager. Provision prints its path. New keys would revoke every link.
5. Run `pnpm release`. It builds, deploys the Worker and checks each host.

   ```sh
   CLOUDFLARE_API_TOKEN=<token> pnpm release
   ```

   The certificates of new hosts can take a few minutes.

6. Run the smoke test. It publishes a test artifact and checks both hosts. Then it moves the artifact to the
   trash.

   ```sh
   cloudflared access login https://kartka.example.com/mcp
   KARTKA_ACCESS_TOKEN="$(cloudflared access token -app=https://kartka.example.com/mcp)" node scripts/smoke/smoke.ts
   ```

To move a deployment to new Worker names, a new bucket or new hosts, use [docs/DEV.md](docs/DEV.md), section 5.

## Connect an agent

The MCP URL is `https://<domain>/mcp`.

- In claude.ai and the Claude apps, add a custom connector with this URL. Access does the sign-in.
- In Claude Code, run this command:

  ```sh
  claude mcp add --transport http kartka https://kartka.example.com/mcp
  ```

- For an agent in a cloud sandbox, for example Claude Duet, add the domain to the allowed domains of the
  sandbox. Without it, uploads with `curl` fail.

Tell the agent to call the `guide` tool before it writes its first artifact.

## Runtime

kartka adds a runtime to the HTML of each artifact: the global `kartka`. Write plain JavaScript. The types are in
`kartka.d.ts`. Put values from data into the page as text, not as markup.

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
const { id } = await files.upload(blob);
await db.doc("tasks/t1").update({ photo: id });  // only the id goes into the data
```

| Service | What it gives |
|---|---|
| `db` | A live document database. |
| `files` | File uploads. The browser makes photos smaller before the upload: WebP, at most 2048 px. |
| `storage` | A live key-value store. |
| `local` | Memory of one device. Use it in place of `localStorage`. |

Code for `window.claude.use` also works. Agents get the full contract from the `guide` tool, topic `api`.

## MCP tools

The server has 20 tools. The model cannot call `viewer_open`. Only the card uses it.

| Group | Tools |
|---|---|
| Contract | `guide` |
| Artifacts | `kartka_publish`, `kartka_edit`, `kartka_read`, `kartka_list`, `kartka_delete`, `kartka_restore`, `kartka_show`, `kartka_upload`, `files_list` |
| Links | `link_create`, `link_list`, `link_revoke`, `link_log` |
| Editors | `member_add`, `member_remove` |
| Data | `data_get`, `data_query`, `data_write` |
| Card | `viewer_open` |

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), section 7, gives the arguments and the errors.

## Limits

| Item | Limit |
|---|---|
| One version | 100 files, 250 MB |
| Inline files in one MCP call | 2 MB each, 10 MB in total |
| One uploaded file | 25 MB |
| Uploads per artifact per UTC day | 1 GB, 10,000 files |
| One data document | 256 KB |
| One tool answer | 40 KB; longer reads come in pages |

The `guide` tool gives all the limits.

## Security

- The MCP server accepts a request only with a valid Access JWT for its AUD.
- A link token has an HMAC signature. The Worker refuses a bad signature before the Durable Object gets the token.
- The HTML of an artifact runs in a sandboxed iframe on `u.<domain>`, with an opaque origin. It never gets the
  link token or the Access cookie.
- The server sets the Content Security Policy of the HTML. Scripts can come only from the artifact's own files and
  three CDNs: cdnjs, jsDelivr and unpkg.
- The HTML can send requests only to the artifact's own files. Forms cannot send data anywhere.
- A publish fails when a file looks like it holds a secret, such as an API key.
- Each socket has rate limits. Each artifact has daily limits for writes and uploads.

Known limit: an artifact that has data can still send it out. For example, it can move its frame to another site.
The design protects the token, not the data. For this reason, only owners and their agents publish artifacts.

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), sections 4 and 10, gives the full model.

## Status

- The maintainer uses kartka in production.
- Cards work on Android, in Claude Duet and in the normal chat.
- Not checked yet: cards on claude.ai on the web, Claude Desktop and iOS, Safari, and Gemini CLI.
- There is no CI. Run the tests locally.

[docs/DEV.md](docs/DEV.md), section 6, gives all open checks.

## Repository

| Path | Contents |
|---|---|
| `apps/core` | The Worker. |
| `apps/shell` | The shell, the runtime and the card viewer. |
| `packages/proto` | Shared types and the `kartka.d.ts` contract. |
| `scripts` | The config writer, `provision`, `release` and the smoke test. |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | The design. Section 16 is the change history. |
| [docs/DECISIONS.md](docs/DECISIONS.md) | The decisions of the owner of the project. |
| [docs/DEV.md](docs/DEV.md) | Tests, local dev, config, secrets and deploy. |
| [docs/MODULES.md](docs/MODULES.md) | Module owners and contracts. |
| [docs/research](docs/research/) | The research behind the design. |

## Licence

GNU Affero General Public License v3.0, see [LICENSE](LICENSE). If you run a changed copy as a network service, you
must offer its source to its users.
