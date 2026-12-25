<h1 align="center">kartka</h1>

<p align="center">Self-hosted analog of Claude Code artifacts, with a wider feature set.</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#docs">Docs</a> ·
  <a href="#security">Security</a>
</p>

<!-- Hero image: capture docs/assets/hero.png from the real shell, then remove this comment's markers.
<p align="center"><img src="docs/assets/hero.png" alt="A kartka card open on a phone" width="720"></p>
-->

> [!WARNING]
> **Claude Code wrote nearly all of this project.** The maintainer set the requirements, made the design decisions
> and approved each production step, but did not review every line. Read the code before you deploy it. There is no
> warranty (see [LICENSE](LICENSE)).

## What it is

An AI agent publishes a small web app over MCP. This web app is an **artifact**: HTML, other files and data. People
open the artifact with a **link** and use it together. Only **owners** and their agents publish. An owner is a
person who signs in through Cloudflare Access. kartka runs in your Cloudflare account, on your domain.

## Features

**Publish**
- **Any MCP client** that supports OAuth can publish and edit artifacts.
- **Cards in chat.** Through MCP Apps, an artifact shows as a live **card** in a Claude chat. After a change, the
  card that is already in the chat updates itself.
- **Uploads.** Agents upload photos and videos with `curl`, outside of MCP.
- **Editors.** An author can add other owners as editors of an artifact.

**Share**
- **The share panel.** On your own artifact, the chain button at the top right opens the panel. On a phone it is a
  sheet that follows your finger. On a computer it hangs under the button.
- **Links with names.** The owner makes one link for each person, with the person's name. The owner uses the share
  panel, or an agent uses MCP. Copy the link, send it, or show it as a QR code.
- **Two levels.** A **View** link shows the artifact. An **Edit data** link also lets the person change the data and
  add files.
- **An end that moves.** A new link ends after 1 day, 7 days or 30 days, or never. Later, **Extend** adds 1, 7 or 30
  days, or takes the end away.
- **Revoke and opens.** The owner can revoke a link at any time. The panel shows how many times each link was opened,
  and the log shows who opened it and when.

**Use**
- **Live data.** Each change shows at once on all open copies. People with an Edit data link write together.
- **Data for agents.** Agents read and write the data over MCP. Each link also gives the data as JSON, at `data.json`.
- **Storage as in a browser.** A page's `localStorage` and `sessionStorage` work as in any browser, up to 64 KiB. By
  link, `localStorage` stays on the device and `sessionStorage` lasts for the tab. In a chat card, both last while
  the card is open.
- **A calm interface** in light and dark, in English and 15 more languages. It follows the language of the phone.
- **Trash.** A deleted artifact stays in the trash for 30 days.

**Privacy**
- **No token in the owner's address.** A copied or shared owner address gives no access.
- **Dead links reveal nothing.** A revoked or expired link, or a link to a deleted artifact, shows one screen: "This
  link doesn't work." The person does not learn why.
- **Photos without location.** The server removes location and camera data from photos and videos. It keeps the
  orientation and does not recompress the files.

## How it works

```
Agents: MCP + OAuth via Access          People: a link with a token
          │                                       │
          ▼                                       ▼
 kartka.example.com/mcp                   kartka.example.com
          └───────────────────┬───────────────────┘
                              ▼
 ┌───────────────────── Worker kartka ─────────────────────┐
 │  MCP server and shell routes                            │──► R2: HTML and files
 │  Space DO: one per owner                                │──► Analytics Engine:
 │  Artifact DO: one per artifact, with SQLite             │    log of opens
 └─────────────────────────────────────────────────────────┘
                              ▲
                     u.kartka.example.com
       artifact HTML and files in a sandbox, image proxy
```

- One Worker serves both hosts. The domain serves the **shell**: the small trusted page that holds the link token
  and shows the artifact.
- An Artifact Durable Object (DO) keeps the versions, the data, the links and the editors of one artifact.

<details>
<summary>What one action costs</summary>

| Action | Worker requests | DO requests | Rows written |
|---|---|---|---|
| Open a link | 5 | 1 + 1/20 | 0 |
| Change a field | 0 | 1/20 | 1 |
| Keep a tab open with no action | 0 | 0 | 0 |
| Upload a photo | 1 | 1 | 1 |
| An agent publishes | 1 | 2 | 3–4 |

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), section 11, gives all actions.

</details>

## Quick start

You need Node 24 or newer, pnpm 12.25.1 and a Cloudflare account with Workers Paid, R2, Workers Analytics Engine
and Zero Trust (Access). [docs/DEV.md](docs/DEV.md), section 1, gives the full list.

1. Get the code.

   ```sh
   git clone https://github.com/sstepanchuk/kartka.git
   cd kartka
   ```

2. Install the packages.

   ```sh
   pnpm install
   ```

3. Copy the example config. Git ignores `kartka.config.json`.

   ```sh
   cp kartka.config.example.json kartka.config.json
   ```

4. In `kartka.config.json`, set `domain` and the owners' emails in `owners`.
5. Create the Cloudflare resources.

   ```sh
   CLOUDFLARE_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<account id> pnpm provision
   ```

6. Copy the keys file into a password manager. `provision` prints its path. New keys revoke every link.
7. Check, deploy and tag.

   ```sh
   CLOUDFLARE_API_TOKEN=<token> pnpm release
   ```

<details>
<summary>Deploy details</summary>

- To test before a deploy, run `KARTKA_CONFIG=kartka.config.example.json pnpm check`. The tests do not need a
  Cloudflare login.
- `pnpm provision` finds the zone. It creates the Access application, the R2 bucket and the keys. Then it runs
  `pnpm configure`.
- `pnpm release` runs `pnpm check`, builds, deploys the Worker, writes the tag `r-<date>` and checks each host. The
  certificates of new hosts can take a few minutes.
- The API token needs the permissions in [docs/DEV.md](docs/DEV.md), section 4.
- The smoke test needs `cloudflared`. It publishes a test artifact, checks both hosts and the owner's routes, and
  moves the artifact to the trash.

  ```sh
  cloudflared access login https://kartka.example.com/mcp
  KARTKA_ACCESS_TOKEN="$(cloudflared access token -app=https://kartka.example.com/mcp)" node scripts/smoke/smoke.ts
  ```

- To move a deployment to new Worker names, a new bucket or new hosts, use [docs/DEV.md](docs/DEV.md), section 5.

</details>

## Connect an agent

The MCP URL is `https://<domain>/mcp`. Access does the OAuth sign-in.

- **claude.ai and the Claude apps:** add a custom connector with this URL.
- **Claude Code:** `claude mcp add --transport http kartka https://kartka.example.com/mcp`
- **An agent in a cloud sandbox:** add the domain to the allowed domains of the sandbox. If you do not, uploads with
  `curl` fail.

Tell the agent to call the `guide` tool before it writes its first artifact. The `guide` tool gives the page API, the
tools and the limits.

<details>
<summary>The page runtime</summary>

kartka adds a runtime to the HTML of each artifact: the global `kartka`. The types are in `kartka.d.ts`. Put values
from data into the page as text. Update rows in place by id, so the focus and the scroll place stay when the data
changes.

```js
const db = await kartka.use("db");               // null for a static view
db.collection("tasks").where("done", "==", false).orderBy("at").onSnapshot((snap) => {
  const ids = new Set(snap.docs.map((d) => "t-" + d.id));
  for (const li of [...list.children]) if (!ids.has(li.id)) li.remove();
  snap.docs.forEach((d, k) => { // in place: scroll and focus stay
    const id = "t-" + d.id, li = document.getElementById(id) ?? document.createElement("li");
    li.id = id; li.textContent = d.data().title;
    if (list.children[k] !== li) list.insertBefore(li, list.children[k]);
  });
});
await db.collection("tasks").add({ title: "Bread", done: false, at: Date.now() });

const files = await kartka.use("files");         // null at the view level
const { id } = await files.upload(blob);
await db.doc("tasks/t1").update({ photo: id });  // only the id goes into the data

localStorage.setItem("filter", "done");          // as in a browser: this page, this device
```

| Service | What it gives |
|---|---|
| `db` | A live document database. |
| `files` | File uploads. The browser makes photos smaller before the upload: WebP, at most 2048 px. |
| `storage` | A live key-value store, shared like the data. |

Code for `window.claude.use` also works. Agents get the full contract from the `guide` tool, topic `api`.

</details>

<details>
<summary>Limits</summary>

| Item | Limit |
|---|---|
| One version | 100 files, 250 MB |
| Inline files in one MCP call | 2 MB each, 10 MB in total |
| One uploaded file | 25 MB |
| Uploads per artifact per UTC day | 1 GB, 10,000 files |
| One data document | 256 KB |
| A page's `localStorage` | 64 KiB |
| One tool answer | 24 KB; longer reads come in pages |

</details>

## Docs

| Document | Contents |
|---|---|
| [ARCHITECTURE.md](docs/ARCHITECTURE.md) | The design, the MCP tools and the page API. |
| [DECISIONS.md](docs/DECISIONS.md) | The decisions of the owner of the project, with the reasons. |
| [DEV.md](docs/DEV.md) | Checks, local dev, config, keys, provision and release. |
| [CODEMAP.md](docs/CODEMAP.md) | Where each module lives, what it gives and which test covers it. |
| [VERIFY.md](docs/VERIFY.md) | The checks that only the live system and real devices can do. |
| [history](docs/history/) | Frozen records of how kartka came to be. |

## Security

- The MCP server accepts a request only with a valid Access JWT for its AUD.
- A link token has an HMAC signature. The Worker refuses a bad signature before a DO gets the token.
- The artifact's HTML runs in a sandboxed iframe with an opaque origin. It never gets the link token or the Access
  cookie.
- The server sets the Content Security Policy. Scripts come only from the artifact's files, cdnjs, jsDelivr and
  unpkg. Requests go only to the artifact's files. Images from other sites load through a signed proxy.
- A publish fails when a file looks like it holds a secret, such as an API key.
- Each socket has rate limits. Each artifact has daily limits for writes and uploads.

Known limit: an artifact that has data can still send the data out. The design protects the token, not the data.
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md), sections 4 and 10, gives the full model.

## Status and license

The maintainer uses kartka in production. Cards work on Android, in Claude Duet and in the normal chat. Not checked
yet: claude.ai on the web, Claude Desktop, iOS, Safari and Gemini CLI; [docs/VERIFY.md](docs/VERIFY.md) lists every
open check. GitHub Actions run `pnpm check` on every push.

GNU Affero General Public License v3.0, see [LICENSE](LICENSE). If you run a changed copy as a network service, you
must offer its source to its users.
