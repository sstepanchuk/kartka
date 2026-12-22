# kartka — architecture

Version 1.9, 2026-12-22. Basis: `docs/DECISIONS.md` (65 decisions) and the reports in `docs/research/`.
Language: plain English, simple sentences. The marker **[to verify]** means that this is not yet verified in
practice; the prototype verifies it (section 13).
Sections 0–15 describe the current design. What changed after version 1 and why: section 16, items 9–45. We write
new changes directly into the text and add an item to 16; we put no markers in the text. How to run and deploy:
`docs/DEV.md`.

---

## 0. Overview on one screen

kartka is a self-hosted analog of Claude artifacts on your own Cloudflare zone (`example.com` in these docs). An agent
publishes an HTML page through MCP. A person opens the link on a phone or a computer, enters data, adds photos. The
data syncs live between everyone who has the page open. The agent reads this data back through MCP or through
`…/data.json`.

```
  Agents (Claude Code, claude.ai, Gemini CLI)          People (phone, browser)
            │  MCP + OAuth (Access on /mcp, /open/*)         │  link with a token
            ▼                                                ▼
                 kartka.example.com   (shell, /ws, /api, /up, data.json, /mcp, /open)
                                     │
                 ┌──────────────── Worker kartka ───────────────┐
                 │  Host gate (exact host match)                │
                 │  shell files (assets), MCP (TS SDK v2)       │
                 │  Space DO (one per owner)                    │
                 │  Artifact DO (one per artifact, SQLite)      │──► R2 (HTML, files)
                 └──────────────────────────────────────────────┘──► Analytics Engine (log)
                                     │
                 u.kartka.example.com   agent HTML and files (sandbox, read-only),
                                        /img/ image proxy for images from other sites (9.9)
                 (lives only inside the shell iframe)
```

- **One Worker, two hosts.** `kartka` serves people with a link, agents (`/mcp`) and the owner's sign-in
  (`/open/<id>`). Access guards only `/mcp` and `/open/*`. `u.kartka` serves untrusted content and the image proxy
  under `/img/` (9.9). Agent HTML never shares an origin with link tokens, local data or the Access cookie (2, 3).
- **Agent uploads.** Big media goes out of band: `kartka_upload` gives a PUT URL on `kartka`, then `kartka_publish`
  or `kartka_edit` takes the file by its upload id (9.8). The server removes location and camera metadata from every
  photo and video it stores (9.5, 9.8).
- **Two Durable Object classes.** `Space` stores the owner's list of artifacts. `Artifact` stores everything about one
  artifact: version, links, data, sockets.
- **The agent's HTML never sees the link token.** The shell holds it. The page talks to the shell through the bridge
  (postMessage).
- **Opening a page** costs 5 Worker requests (the shell page and its two files, the socket, the frame HTML) and
  1 DO request (11). A field change costs 1/20 of a DO request and 1 written row. An open tab without actions costs
  nothing.
- **TypeScript 7.1 everywhere.** The server, the shell, the page runtime and the shared types are written in TS. The
  browser and Workers get JS that the compiler generated; nobody writes JS by hand.
- **In Claude chat** the same page shows as a live card (MCP Apps): our shell in chat mode, with the same socket and
  bridge (9.7).

---

## 1. Glossary

| Word | What it means here |
|---|---|
| Artifact | An HTML page (`index.html` plus files) that an agent published, together with its data and people's files. |
| Owner | A person whose email is in the Zero Trust rule. Has their own space and their own agents. |
| Space | The list of artifacts of one owner: their own and those where the author added them as an editor. |
| Shell | Our small trusted page on `kartka.example.com`. Holds the token, opens the WebSocket, shows the agent's HTML in an iframe and passes data through the bridge. The agent does not write it. |
| Runtime (`rt.js`) | A small JS file inside the agent's page. Gives the API `kartka.use("db")`, `kartka.use("files")` and so on, and turns calls into bridge messages. |
| Bridge | The `postMessage` / `MessageChannel` channel between the agent's page and the shell (by link) or the viewer (in chat). Format: JSON-RPC 2.0. |
| Viewer | Our shell in chat mode: one MCP Apps resource (`ui://kartka/viewer-v1`) for all artifacts; each card is one copy of it (section 9.7). |
| Owner token | A short-lived token (12 hours) for an owner or editor who opened the artifact in the browser through Zero Trust (4.4). |
| View session | A short-lived token (10 minutes) that the viewer in chat gets from `viewer_open` to open the WebSocket and to upload (4.7, 9.7). |
| Link token | The secret part of the link. Identifies the person and the access level. Only the shell knows it. |
| Content token | A short-lived token (24 hours) only for reading HTML and files from `u.kartka`, signed for one publication (`rev`): opens the agent's HTML and files of this publication only, and also people's files. The shell gets it through the WebSocket. |
| Level | `view` (viewing), `data` (data: read and change all data, upload files), `owner` (everything). |
| Durable Object (DO) | A Cloudflare object with its own SQLite database and WebSocket. Lives in one place, so all changes go through it one at a time. |
| Hibernation | A mode in which the DO "sleeps" and the WebSocket stays open. A sleeping DO costs no run time. |
| PITR | Point-in-time recovery: restore of the DO database to any moment in the last 30 days. Emergency backup. |
| MCP Apps | An MCP extension: the server gives an HTML "viewer" (`ui://…`), and the chat (Claude, ChatGPT, VS Code) shows it interactively. |
| Official SDK | The library from the MCP authors that implements the protocol. Here: `@modelcontextprotocol/server` v2 (TypeScript). |
| DCR / CIMD | Two ways in which an OAuth client registers on the server. DCR is old (deprecated in the specification), CIMD is new. Access now supports only DCR. |
| Upload id, upload token | `kartka_upload` gives both for each declared file: the token is in the PUT URL and works for 15 minutes; the id names the staged file in `kartka_publish` and `kartka_edit` for 24 hours (4.8, 9.8). |
| Image proxy | The Worker on `u.kartka` under `/img/`: fetches an image from another site for a page, only for a URL that the page's published code contains and that the server signed (4.9, 9.9). |
| Host gate | The first step of every request: the Worker picks a handler by the exact `Host`. A host it does not know gets 404 (2). |
| Alias host | A temporary extra host of a moving deployment, with the role `mcp` or `images`. It serves only what the old host of that role served (2, DEV 5). |
| Media cleaner | The pure module that removes location and camera metadata from photos and videos before they are stored (`apps/core/src/media/`, 9.8). |

---

## 2. Hosts and the Worker

One Worker serves two hosts. The config names one `domain` (DEV 4). The shell host is the domain itself; the
content host is `u.<domain>`. The host gate (`apps/core/src/index.ts`) compares `Host` exactly, then the path picks
the handler. Section 8 gives methods and statuses.

| Host | Path | Protection | Handler |
|---|---|---|---|
| `kartka.example.com` | `/mcp` | Access (Managed OAuth), then the JWT and AUD check in the Worker | MCP (`mcp.ts`) |
| `kartka.example.com` | `/open/<id>` | Access, then the same check | owner sign-in, redirect to the shell page (`owner.ts`, 4.4) |
| `kartka.example.com` | `/.well-known/oauth-protected-resource`, `…/oauth-protected-resource/mcp`, `/.well-known/oauth-authorization-server` | none (public documents) | OAuth discovery (`wellknown.ts`, 4.10) |
| `kartka.example.com` | `/<id>/<token>/` | token in the path | the shell page (`index.html` from assets, `shell/page.ts`) |
| `kartka.example.com` | `/` and the shell's own files (`/shell.js`, `/shell.css`) | none | static files from assets |
| `kartka.example.com` | `/ws/<id>`, `/api/<id>/files`, `/up/<token>`, `/<id>/<token>/data.json` | token (HMAC, or the upload token) | socket, uploads, data (`shell/*.ts`) |
| `kartka.example.com` | anything else | — | 404 with the shell profile (10.1) |
| `u.kartka.example.com` | `/img/<mac>/<base64url(url)>` | a MAC per image URL | image proxy (`images/proxy.ts`, 9.9) |
| `u.kartka.example.com` | anything else | content token in the path | agent's HTML, its files, people's files (`content.ts`); 404 when the path is not one |
| alias, role `mcp` | `/mcp`, `/open/<id>`, the three discovery paths | as on the shell host | as on the shell host; `/open` redirects to the shell host |
| alias, role `images` | `/<mac>/<base64url(url)>` | a MAC per image URL | image proxy, old path shape |
| any other host, or another path on an alias | — | — | 404 |

- **The content host never serves a shell file.** The Worker runs first on every request (`run_worker_first`), and
  only the shell host's handler asks the assets binding. Every content-host reply carries a sandbox CSP and
  `nosniff`, errors included (10.1).
- **Alias hosts** keep old URLs working while a live deployment moves (Q97). An `mcp` alias keeps an old connector URL
  and old `open_url` links. An `images` alias keeps the proxy URLs in cached HTML. Aliases only add custom domains:
  URLs the server builds always name the two hosts. How to add and remove one: DEV 5.
- **Domains.** Workers Custom Domains for each host. Cloudflare itself creates the DNS record and a free certificate,
  also for the second level (`u.kartka…`). A wildcard is not needed. `workers.dev` and preview URLs are off. A deploy
  detaches every custom domain of the Worker that is missing from `routes` (16 item 45).

---

## 3. Components

### 3.1 The Worker `kartka` (TypeScript)

One Worker (`apps/core`) holds every handler and both Durable Object classes (Q93). Its script name comes from the
config: `kartka` by default. A deployment that started with two Workers keeps the old core name (`kartka-core`), so
its Durable Object namespaces stay (DEV 4).

- **Host gate.** `index.ts` picks the handler by the exact `Host` (2). `/mcp` through `u.kartka` → 404, and a shell
  path through `u.kartka` never reaches the static files.
- **MCP server.** `@modelcontextprotocol/server` v2, `createMcpHandler`, stateless. Main version 2026-07-28, old
  clients work too. On each request jose checks `Cf-Access-Jwt-Assertion` (RS256, team JWKS):
  `iss = https://<team>.cloudflareaccess.com`, `aud` = the application AUD tag. No valid JWT → 401. `Host` must be
  the host the request was routed on, and that host must serve `/mcp` (the domain or an `mcp` alias). A browser
  `Origin` on `/mcp` is allowed only for `claude.ai` and `claude.com`; requests without `Origin` pass. The shell
  origin and the opaque origin `null` are refused like any other site. Request body up to 16 MiB, so that a 10 MB
  publication in base64 fits.
- **Hold budget.** Large bodies take memory from one budget per isolate (`hold.ts`: 58 MB), because uploads and MCP
  share the isolate's 128 MB. An upload takes twice its size (9.5). An MCP body up to 1 MiB takes nothing; a larger
  one takes 3 times its size, so a 16 MiB body takes 48 MiB. A body without `Content-Length` is read up to 1 MiB
  first; if it is longer, it takes the largest cost. A request that finds no room waits up to 20 s. Then an upload
  gets 503 with `Retry-After`. MCP gets a JSON-RPC error with 503 and `Retry-After: 5`. The MCP hold ends when the
  response body ends.
- **Shell routes.** `shell/router.ts`: the shell page and static files (`shell/page.ts`), `/ws`, `/api`, `/up` and
  `data.json` (3.2). Each checks its token before any DO.
- **Content handler for `u.kartka`.** Checks the content token HMAC without a call to the DO. Serves the file from the
  cache or R2. For HTML and CSS it also points image URLs of the version's image list at the proxy (9.9).
- **Image proxy under `u.kartka/img/`.** Checks the URL's MAC without a call to the DO. Then it fetches the image
  from its site, or serves it from the edge cache (9.9).
- **Discovery documents.** `wellknown.ts` answers the OAuth paths that Access does not answer on a path-scoped
  application (4.10).
- **Viewer resource.** The MCP server serves `ui://kartka/viewer-v1` (the chat viewer, 9.7) from the generated module
  `src/generated/viewer.gen.ts`, and mints view sessions in `viewer_open` (4.7).
- **`Space` DO** (name = owner's email). The table of the space's artifacts, and the owner's staged uploads (9.8).
- **`Artifact` DO** (name = artifact id). Metadata, links, members, documents, files, sockets.

**Why one Worker now (research 2026-12-22, 16 item 45).** Versions up to 1.8 had two Workers, `kartka-core` and
`kartka-shell`. The reason was this: Workers static assets answer by path for every host of the Worker, so
`u.kartka` could have served the shell. The split had costs: a second Worker with its own secrets, Durable Object
bindings through `script_name`, and two deploys in a fixed order. A probe on the
live account showed that `assets.run_worker_first: true` with a host gate in code keeps shell files off the content
host. So the split ended (Q93). The separate origin of agent HTML stays: that is the host, not the Worker (Q94).

### 3.2 The shell: static files and browser code

- `apps/shell` holds the browser code and the static files. It has no Worker of its own.
- `index.html`, `shell.css` and `shell.ts` → `shell.js`: the shell. The Worker serves these files from its assets
  binding (`ASSETS`, directory `apps/shell/static`) on the shell host only. `/<id>/<token>/` gets `index.html`: the
  Worker asks the binding for `/`, and the binding answers 200 (it answers `/index.html` with 307 to `/`). Asset
  requests run the Worker, so they are billed (11).
- `rt.ts` → `rt.js`: the runtime for the agent's page. The Worker embeds its text into the HTML (see 3.4).
- Compilation: `tsc` (TypeScript 7.1) checks types; esbuild bundles `shell.ts` and `rt.ts` into two ES modules.
  `wrangler` bundles the Worker code. The viewer for chat (9.7) is `src/viewer.ts` with the same shell logic
  (`src/shell/app.ts`). The build bundles it and inlines it, with its CSS, into one self-contained HTML document, and
  writes `apps/core/src/generated/viewer.gen.ts` (`VIEWER_VERSION` and the HTML as the default export), next to
  `rt.gen.ts`. The Worker imports it.
- The Worker code for the people's routes lives in `apps/core/src/shell/`: `/ws/*`, `/api/*`, `/up/*` and
  `/*/*/data.json`. It does a fast check of the token HMAC, then a handoff to the `Artifact` DO. An invalid token
  does not reach the DO. `/ws` and `/api` also take the chat viewer's view session (4.7); `/api` answers CORS for it
  (8). `/up/<token>` takes agent uploads and goes to the uploader's `Space` DO (9.8).
- **Headers.** The shell page, the static files and the shell host's 404 carry the shell profile (10.1). The Worker
  sets it itself. The generated `static/_headers` holds the same profile, and production applies it to asset replies
  too (probe 2026-12-22). `/ws`, `/api`, `/up` and `data.json` set `Referrer-Policy: no-referrer`,
  `X-Robots-Tag: none` and `nosniff` in code, and all but `/ws` also `Cache-Control: no-store`.

### 3.3 Storage

| What | Where | Why |
|---|---|---|
| Owner's list of artifacts | `Space` DO, SQLite | no KV and no D1; one point per owner |
| Data, links, members | `Artifact` DO, SQLite | all changes of an artifact in one place, the WebSocket is there too |
| Agent's HTML and files | R2 `a/<id>/<rev>/<path>`, `rev` = `v<version>-<8 random characters>` | large files; a key with a revision is cached forever; a new revision for each publication, so a retry after a failure does not overwrite live files |
| People's files | R2 `f/<id>/<fileId>` | up to 25 MB; photos and videos without location and camera metadata (9.5) |
| A version's image list | R2 `a/<id>/<rev>/_img.json` | written with the version, gone with it; `_` cannot start an asset path, so u.kartka never serves it (9.9) |
| Staged agent uploads | R2 `up/<space id>/<upload id>`, rows in the `Space` DO | up to 25 MB each, 24 hours; a publish copies them into its `rev`; an R2 lifecycle rule deletes the prefix after 1 day (9.8) |
| Images from other sites | edge cache only (Cache API, keyed by the proxy URL on `u.kartka`) | never R2: if the original goes, the image breaks (9.9) |
| Opens log | Workers Analytics Engine | does not use DO rows; ≈3 months of retention |

### 3.4 The runtime in the page and the `rt.js` insertion

When the Worker serves HTML from `u.kartka`, it inserts the text of `rt.js` at the start of `<head>` in a
`<script>` tag (inline). If there is no `<head>` tag, the insertion goes where the browser itself opens `<head>`:
after a leading BOM, whitespace, comments, `<!doctype>` and `<html>` (a BOM anywhere later is text, which opens
`<body>`, so the insertion goes before it). So the doctype stays first (the page does not fall into quirks mode), and
a `<head>` in a comment is not taken for the real one. `headStart` (`packages/proto/src/html.ts`) ends the `<html>`
and `<head>` start tags where the HTML tokenizer does: a quote opens a value only right after `=`, so a page cannot
hide a `<script>` before the insertion point inside a fake quoted value. This way the HTML is self-contained: the same
file works by link and in chat (9.7), and no mode needs a permission for scripts from `kartka.example.com`. The agent
does not include anything itself. The `<script>` tag of rt carries the version's image map in a `data-kartka-img`
attribute (9.9). The finished HTML is cached by key (artifact, `rev`, path, `rt` version, image key):
`https://u.kartka.example.com/__cache/<id>/<rev>/<path>?rt=<rt version>&img=<image key id>-u1`. The key has no
tokens. Agent CSS files carry `?img=<image key id>-u1`, because their image URLs are rewritten too (9.9). `u1`
(`IMAGE_URL_FORM`) names the form of the proxy URLs inside. It changed when the proxy moved to `u.kartka/img/`. So
no entry or ETag from before the move is served again. Other agent files and people's files are cached too (Cache
API), without a query. The edge cache lifetime is 1 hour: Cache API lives in each
data center separately, and it is impossible to delete a copy everywhere, so the cache must forget deleted and
replaced files quickly (15). The content token is signed for a `rev` (4.3), so after a new publication only those who
already had a token for the old `rev` see it from the cache, and only for up to an hour; a new token does not open it.
The cache lifetime limits exactly this window.

---

## 4. Access and tokens

### 4.1 Who can do what

| Action | `view` | `data` | `owner` (the author or an editor whom the author added) |
|---|---|---|---|
| See the page and data | yes | yes | yes |
| Change any data | no | yes | yes |
| Upload files | no | yes | yes |
| Change the HTML | no | no | yes (only through MCP) |
| Links | no | no | yes (only through MCP) |
| Members, deleting the artifact | no | no | only the author (through MCP); an editor can leave on their own (4.6) |

"Contribution" (change only your own rows) does not exist now. It can be added later: the `by` column is already in
the documents table.

### 4.2 Link token

- **MAC of all tokens (4.2–4.4).** `mac` = HMAC-SHA256(key, message), truncated to 128 bits, base64url without `=` (22
  characters). The message starts with the letter of the kind, so a MAC of one kind never fits as another under the
  same key. `exp` is unix seconds, decimal notation without leading zeros. The keys are the Worker secrets `K_LINK`
  (`K_link`), `K_CONTENT` (`K_content`), `K_VIEW` (`K_view`) and `K_IMAGE` (`K_image`). Code:
  `apps/core/src/tokens.ts`; the image MAC is in `apps/core/src/images/sign.ts`. The upload token (4.8) has no MAC:
  it is a random secret that the `Space` DO stores hashed.

  | Kind | Key | Message | Token |
  |---|---|---|---|
  | link (4.2) | `K_link` | `l\|artifactId\|linkId` | `<linkId>.<mac>` |
  | owner (4.4) | `K_link` | `o\|artifactId\|mid\|exp` | `o<mid>.<exp>.<mac>` |
  | content (4.3) | `K_content` | `c\|artifactId\|rev\|exp` | `<exp>.<mac>` |
  | view (4.7) | `K_view` | `v\|artifactId\|k\|id\|exp` | `v<k><id>.<exp>.<mac>` (`k` = `m`, `id` = `mid`; `k` = `l`, `id` = `linkId`) |
  | image URL (4.9) | `K_image` | `i\|url` | in the proxy path: `/<mac>/<base64url(url)>` |

- **Format.** `<linkId>.<mac>`. `linkId` is 8 random characters. `mac` is HMAC-SHA256(`K_link`,
  `l|artifactId|linkId`), truncated to 128 bits, base64url.
- **Link.** `https://kartka.example.com/<artifactId>/<linkId>.<mac>/`
- **Check.** The Worker recomputes the HMAC (without the DO, it cuts off garbage at once). Then the `Artifact` DO
  checks the `links` row: not revoked, not expired; it takes the level and the person's name.
- **Why HMAC and not a stored hash.** The server stores no link secret. A database leak gives no tokens. But the agent
  can show the link again (`link_list`), because the server can recompute it. Revocation is a flag in the row.
  Replacing `K_link` cancels all links at once.

### 4.3 Content token

- `<exp>.<mac>`, where `mac` = HMAC(`K_content`, `c|artifactId|rev|exp`). Lifetime: 24 hours.
- The shell gets it in the `welcome` message, and also in `ct` and `reload`.
- Gives only GET of the artifact's HTML and files on `u.kartka`. Does not give data.
- **Renewal.** The DO has no timers, so the shell starts the renewal. When the tab becomes visible and the token has
  less than 1 hour left, the shell sends `ct_req`, gets a new token and reloads the frame. The frame must be reloaded
  because its relative addresses (`<img src="x.png">`, `import()`) contain the old token. The data stays in the
  database; only the in-memory page state is lost. If the tab is visible without a break for 24 hours, the shell does
  the same at the moment of expiry.
- **Revocation.** The DO at once closes the sockets of the revoked link, and the shell removes the frame. A copy of
  the content token, if someone saved it, still reads HTML and files (not data) for up to 24 hours. This is a
  deliberate trade-off so that `u.kartka` never wakes the DO.
- **A token for one publication.** `mac` = HMAC(`K_content`, `c|artifactId|rev|exp`). `rev` is signed but is not part
  of the token: it is already in the address (`/<id>/<ct>/<rev>/…`). So the token keeps two fields, and the shell and
  `tokenShape` still tell tokens apart by the number of fields. A token for one `rev` does not open another.
- **People's files** have `rev` in the address: `/<id>/<ct>/<rev>/_f/<fileId>`. An agent path does not start with `_`,
  so the two forms do not get mixed up. People's files have no versions: `rev` here only says for which `rev` the
  token is signed. People's files are read with a token for any `rev` of this artifact; the cache key is only
  `fileId`.
- **The token and `rev` are always together.** `welcome` has `rev` and `ct`; the `ct` reply has `rev`; `reload` has
  the new `rev`, `ct` and `ctExp`. The shell holds the token and `rev` as one value and builds the frame and file
  addresses from it.
- **A new publication** sends `reload` with a token for the new `rev`. A separate `ct_req` is not needed: the DO
  answers it at most once a minute, and the frame does not stay on a 404.
- **What this gives.** After a new publication, a new token does not open the old `rev`, even if a copy is still in
  the cache. Only those who already had a token for the old `rev` read it, for up to an hour (3.4). If the background
  delete of the old `rev` from R2 failed, the holder of such a token reads it until the end of their token's lifetime
  (24 hours; 15).

### 4.4 The owner in the browser

The owner opens `https://kartka.example.com/open/<id>` (`open_url`). Access asks to sign in (email + code or IdP).
The Worker sees the email, checks that this is an owner or an editor, creates a short-lived owner token and
redirects to `https://kartka.example.com/<id>/<owner token>/`. On an `mcp` alias host, `/open/<id>` works the same
and redirects to the shell host too.

- Format: `o<mid>.<exp>.<mac>`, where `mid` is a random member id from the `members` table (not the email: the email
  does not get into the URL), `mac` = HMAC(`K_link`, `o|artifactId|mid|exp`). Lifetime 12 hours.
- The `o` prefix tells it apart from a link token. The Worker checks the MAC from the fields of the token itself. The
  DO finds the member by `mid` and checks that they are still in `members`.
- The probe of 2026-12-22 ran Access with Managed OAuth on the paths `/mcp` and `/open/*`. A signed-in request to
  `/open/*` reaches the Worker with the assertion (P2, 16 item 45).

### 4.5 Agents

- The MCP URL is `https://kartka.example.com/mcp`.
- Sign-in: Access Managed OAuth (DCR). In claude.ai: "OAuth" → "Automatic registration (DCR)". The claude.ai,
  localhost and loopback callbacks are allowed in the settings of the Access application (4.10).
- The server sees the owner's email from the JWT. Each tool acts on behalf of this owner.
- If a tool gets a person's link (`…/<id>/<token>/`), the read and data tools act at the level of this link (`view` or
  `data`), even when the owner is a member of the artifact: the agent sees the same as the person, and a revoked link
  gives `revoked`. An `open_url` on an `mcp` alias host counts as the current `open_url`, so refs in old chats still
  work. `kartka_show` and `viewer_open` resolve `ref` the same way (4.7). This way your agent reads another
  person's artifact by their link. If the link answered `forbidden` (level `view`), `data_write` repeats the write on
  behalf of the member (a second DO request only in this case). The owner tools (`kartka_publish` with `ref`,
  `kartka_edit`, `kartka_delete`, `kartka_restore`, `link_*`, `member_*`) always act as the email from Access and
  ignore the token in the link.
- We do not turn on Access service tokens (for scripts without a browser) in v1. The JWT of a service token has no
  email. When needed: a map `client_id → email` in the Worker variables.

### 4.6 Shared editing between owners

1. A second owner (the author) asks their agent to add you as an editor. The agent calls `member_add(ref, email)`. The
   DO writes a row in `members` with the role `editor` and a new `mid`, and your `Space` DO gets a row with the role
   `editor`.
2. Now the artifact is in your `kartka_list`, and your agent works with it as with its own (HTML, data, links). In the
   browser: through `/open/<id>` (4.4). Only the author can delete and restore the artifact and change the members.
3. `member_remove(ref, email)`: the author removes an editor; an editor passes their own email to leave. The author
   cannot be removed. The DO deletes the row and, in the same synchronous step, closes the sockets of this member
   (`bye revoked`). Their owner tokens no longer work, MCP answers them with `not_found`, and the row in their `Space`
   is removed. If they are added again, they get a new `mid`, so old owner tokens do not come back to life.

- A member is only an email. Only a person whom the Zero Trust rule lets through can sign in; a row for another email
  gives nothing. The Worker does not see the Access rule, so it cannot check the email in advance. Emails are compared
  after `trim` and lowercasing; an alias (another domain of the same IdP) is a different email.
- Up to 20 members (`MEMBERS_MAX`): each publication, delete and restore writes a `Space` row for each of them.
- `Space` is updated after the write in the DO. If the `Space` call failed, a repeat of `member_add` or
  `member_remove` (and an editor's `member_remove` with their own email, even when they are already removed) fixes the
  row.
- Links that an editor created stay after they leave: links have no author. The author sees them in `link_list` (the
  member list is there too) and can revoke them.
- An open page of a removed member still reads the HTML and files of the current `rev` with its content token for up
  to 24 hours (not data, not the socket and not new versions; 4.3, 15).

### 4.7 View session (chat)

The chat viewer (9.7) has no link in an address bar and no cookie. It gets a view session from the app-only MCP tool
`viewer_open(ref)`.

- **Format.** `v<k><id>.<exp>.<mac>`, `mac` = HMAC(`K_view`, `v|artifactId|k|id|exp`). `k` = `m` for a member (`id`
  = `mid`), `k` = `l` for a person's link (`id` = `linkId`). Lifetime 10 minutes (`VIEW_TTL_S`). Its own key, so a
  leaked `K_view` gives no links and no owner tokens.
- **Who it is for.** `viewer_open` resolves `ref` like the read tools (4.5): an id or `open_url` acts as the member
  from Access, a person's link acts at the link's level. It reads the subject from `getMeta` (one DO request) and
  mints the session for that subject. A trashed artifact gives `trashed`; a stranger gets `not_found`.
- **Where it works.** Only on `/ws/<id>` (in `Sec-WebSocket-Protocol`, 5.4) and `/api/<id>/files` (in
  `Authorization: Bearer`, 9.5). Never in a URL path: not as a `ref`, not in `data.json` (`verifyPathToken`
  refuses it), and the link shell ends at once with "Link not valid." on any address token that is not a link or
  owner token (`isPathTokenShape`). So it never turns into a shareable address.
- **Check.** The Worker checks the MAC and `exp` with `K_view` (`verifySocketToken`) before any DO, and forwards
  the view claims. The DO checks `exp` again, then the `links` or `members` row, exactly as for a link or owner
  token: revocation, member removal, link expiry and the trash work at once. The socket gets the link's or the
  member's attachment and tag, and its open event has via `chat` (5.4).
- **Lifetime.** The session is needed only to open a socket or to upload. An open socket lives on after `exp`, like a
  socket opened with an owner token. Before a new connect or an upload with less than 60 s left, the viewer calls
  `viewer_open` again (9.7). It counts the time left from its own clock: the earlier of `exp` and the moment it
  asked plus `VIEW_TTL_S`, so a device clock behind the server's does not keep a dead session. The viewer keeps the
  session in memory only: not in `localStorage`, not in the bridge, not in a URL.
- **Rights.** One artifact, the subject's level, 10 minutes. The model may see a `viewer_open` result (visibility is
  not a guarantee, 9.7), and gains nothing from it that the agent lacks. But a session is a bearer token: whoever
  reads it in those 10 minutes (in a transcript, say) can open a socket outside a browser, and that socket lives on
  until the member is removed, the link is revoked or the artifact is trashed.

### 4.8 Upload token (agent uploads)

`kartka_upload` (9.8) gives one token per declared file. It goes only into a PUT URL on the shell host:
`https://kartka.example.com/up/<space id>.<secret>`.

- **Format.** `space id` is the hex id of the uploader's `Space` DO (64 characters, `DurableObjectId.toString()`), so
  the Worker reaches that DO with `idFromString` and never sees the email. `secret` is 32 random bytes,
  base64url (43 characters). Neither part contains `.`.
- **Stored hashed.** The `Space` DO keeps `sha256(secret bytes)` in hex. The upload id is the first 16 bytes of that
  hash, base64url (22 characters), and is the row's key. So the shell finds the row from the token alone, and the
  model can name the upload by its id in a later call without the id opening anything.
- **Check.** The Worker checks the shape and `idFromString` (which throws for an id that is not from the `SPACE`
  namespace) before any DO, then asks the DO. Unknown, used and expired tokens all answer the same 404. The token
  has no MAC, so a well-formed token with a real space id and a wrong secret costs one `Space` request: the one
  route where a guess reaches a DO. A space id appears only in upload URLs, which only the agent sees.
- **Rights.** One file: the declared path, size and sha256. 15 minutes for the PUT (`UPLOAD_TOKEN_TTL_MS`); the staged
  file then lives 24 hours for a publish by the same person (`UPLOAD_KEEP_MS`). Single use: a publish that names the
  upload takes a 5-minute lease on it (`UPLOAD_CLAIM_MS`) in the same step that checks it, so a second publish
  that names it meanwhile gets `conflict`. The lease ends when that publish fails (released at once) or after
  5 minutes; the commit marks the upload used. A token in a transcript lets whoever reads it put those exact bytes,
  which the agent declared anyway.

### 4.9 Image URL signature

- **Format.** `https://u.kartka.example.com/img/<mac>/<base64url(url)>`, `mac` = HMAC(`K_image`, `i|<url>`),
  truncated to 128 bits, base64url (22 characters), as in 4.2. `url` is the exact URL after `new URL(...).href` (so
  the server and rt agree on one spelling), https only, at most 2,048 characters. No query string and no file
  extension.
- **Who signs.** Only the Worker, while it serves a version's HTML or CSS from `u.kartka`, and only for URLs in that
  version's image list (9.9). The list is made at publish from the version's text files. Page code cannot ask for a
  new signature: no route signs, and rt gets only the map of the version's own URLs.
- **Lifetime.** Not bound to an artifact and no expiry: the same image in two pages is one cache entry. Rotating
  `K_IMAGE` revokes every signed URL; pages sign again on their next serve, because the image key id is in the
  u.kartka cache key (3.4).
- **Not bound to a host.** The MAC covers only `i|<url>`. Until version 1.8 the proxy had its own host and the path
  `/<mac>/<base64url(url)>`. Such a URL still verifies on an `images` alias host, in that old path shape (2). The
  old shape and the new one share one edge cache entry (9.9 step 5). `apps/core/test/compat.test.ts` holds a MAC made
  by the old code.

### 4.10 The Access application

One self-hosted Access application guards MCP and the owner's sign-in (Q91). `pnpm provision` creates it and keeps
it in step with the config (DEV 5).

- **Destinations: paths, not a host.** `<domain>/mcp` and `<domain>/open/*`, and the same two paths of each `mcp`
  alias. The rest of the shell host has no Access: people with a link never meet a sign-in page. Provision removes
  any other destination of the application only after a yes on a terminal: a removed host loses Access at once.
- **One AUD.** The Worker checks one AUD (`ACCESS_AUD`). So an `mcp` alias works only when the same application
  covers its paths. Provision finds the application by its id in `kartka.state.json` and never adopts one by its
  domain: a new application would get a new AUD. Without an id (a lost state file) it lists the account's
  applications only to refuse when one already names the domain or an `mcp` alias, and prints that application's
  id for `--app-id`. `--app-id` refuses an application that names none of these hosts.
- **Managed OAuth.** Dynamic client registration on, with the callbacks
  `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`, and any localhost or
  loopback callback. Grant session 336 h, access token 15 min. A new application also gets an application session of
  730 h and stays out of the App Launcher. On an existing application, provision keeps these and the identity
  providers as they are; it turns Managed OAuth on only if it is off.
- **Policy.** One allow policy, `owners`, with the emails from `owners` in the config. Provision changes it only
  after the owner says yes on a terminal (Q96). It changes only the email rules; other include rules stay. The MCP
  tools have no allow-list of their own: anyone Access admits can publish. So every plan prints a WARNING line for
  each rule that admits more than the listed emails: a non-email rule in `owners` (a group, an email domain,
  `everyone`) and every other policy that is not a deny. Provision keeps them, because they may be on purpose.
  A reusable (account-level) `owners` policy is changed with its own update after the same yes; the plan names how
  many applications share it, since all of them change. Reusable and inline policies cannot be mixed on one
  application, so the application keeps only a reference to it.
- **The cookie.** `CF_Authorization` is `HttpOnly`, `SameSite=Lax`, and has a path attribute. The probe of 2026-12-22
  saw it reach only `/mcp` and `/open/*`: never another shell path, and never `u.kartka`.
- **Discovery.** On `/mcp` without a token, Access itself answers 401 with
  `resource_metadata="https://<host>/.well-known/cloudflare-access-protected-resource/mcp"`, a document it also
  serves. Some clients guess the generic paths instead. Access does not answer those on a path-scoped application,
  so the Worker does (`wellknown.ts`; GET and HEAD only, `Cache-Control: public, max-age=300`):
  - `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`: `{resource:
    "https://<host>/mcp", authorization_servers: ["https://<team>.cloudflareaccess.com"], bearer_methods_supported:
    ["header"]}`. `<host>` is the host of the request, so an `mcp` alias names its own `/mcp`.
  - `/.well-known/oauth-authorization-server`: the team domain's own document, fetched and passed through with a
    5-minute edge cache. Not a redirect: clients do not have to follow one for metadata. A failed or malformed
    upstream answer gives 502; a malformed team domain gives 503.
  - `/.well-known/openid-configuration` is not served: MCP clients look for it only on the authorization server.

---

## 5. Data

### 5.1 Model

- Like `db` in Claude. A path with an even number of segments is a document (`tasks/t1`); with an odd number, a
  collection (`tasks`).
- A document is a JSON object of up to 256 KB.
- `set` replaces the document. `update` merges fields: nested objects merge, arrays are replaced whole. A field is
  deleted with the value `{"__delete__": true}`. `null` is a normal value.
- Conflicts: the last write wins at the field level. The agent passes `ifVersion` (required for existing
  documents). The page can pass `ifVersion` if it wants to.
- There is no history. A deleted document stays as a "tombstone" for 30 days, so that other devices learn about the
  deletion.
- Tombstone cleanup without a timer: during a write, if a day has passed since the last cleanup (`meta.purged_at`),
  the same transaction deletes tombstones older than 30 days and raises `meta.seq_floor` to the largest `seq` among
  the deleted ones. `since` is valid only when `seq_floor <= since <= seq`; otherwise the client gets a full snapshot
  with the `reset` flag. So the decision does not depend on the clock.

### 5.2 `Artifact` DO schema

```sql
CREATE TABLE meta    (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
  -- id, title, author, version, rev, manifest (JSON: path, size, type, hash), created_at, updated_at, trashed_at,
  -- purged_at, seq_floor (5.1), page_rows and agent_uploads (10.2 item 8), purging and gone (9.6), schema_version
CREATE TABLE links   (id TEXT PRIMARY KEY, person TEXT NOT NULL, level TEXT NOT NULL,
                      expires_at INT, revoked_at INT, created_at INT NOT NULL) WITHOUT ROWID;
CREATE TABLE members (email TEXT PRIMARY KEY, mid TEXT NOT NULL, role TEXT NOT NULL,   -- author | editor
                      added_at INT NOT NULL) WITHOUT ROWID;
  -- mid: random id for owner tokens, new on each add; up to 20 members, lookup by mid is a full scan
CREATE TABLE docs    (path TEXT PRIMARY KEY, v INT NOT NULL, seq INT NOT NULL, by TEXT, at INT NOT NULL,
                      deleted INT NOT NULL DEFAULT 0, w TEXT, data TEXT NOT NULL) WITHOUT ROWID;
  -- w: replay marks (5.4), `<client>:<n>` of the 8 clients that changed the document last, space-separated
CREATE TABLE files   (id TEXT PRIMARY KEY, name TEXT, type TEXT, size INT, by TEXT, at INT) WITHOUT ROWID;
```

- A write writes 1 row per changed document, with or without a replay mark; the first write of the day writes 1 more
  (`purged_at`).
- `data` is the last column: SQLite reads long text only when the query takes it, so `MAX(seq)` and the change feed
  do not read document bodies.
- `w` holds the write replay marks (5.4) in the same row, so detecting a replay costs no extra row; up to
  ~600 bytes. A client is a tab (the socket's `wid`) or an agent (the MCP `writeId` with the prefix `@m<mid>:` or
  `@l<linkId>:`, 7). A tab's mark matches any `n` ≤ its own; an agent's mark matches only the same `n`.
- The DO counts uploads per day (count and bytes, 10.2 item 8) from the `files` rows (`at`, `size`), without new rows.
  Agent uploads have no `files` row, so a commit that brings uploaded files adds them to `meta.agent_uploads`
  (JSON `{"d": UTC day, "n": files, "b": bytes}`), 1 row in the same write.
- Schema v1 was changed in place, because nothing is deployed yet: the local `.wrangler/state` must be erased.
- `WITHOUT ROWID` and no secondary indexes: one change = 1 written row **[to verify by measurement]**.
- A collection is read as a primary key range: `path >= 'tasks/' AND path < 'tasks0'`.
- `seq` is the artifact's change counter. It lives in DO memory; after a wake-up, one query restores it as
  `max(MAX(docs.seq), seq_floor)`, so that `seq` does not go back when the newest tombstone was cleaned up. It is read
  lazily, on the first access to documents.
- The `where/orderBy/limit` filters run in the DO through SQLite JSON functions. Collections hold hundreds or a few
  thousand documents.

### 5.3 `Space` DO schema

```sql
CREATE TABLE artifacts (id TEXT PRIMARY KEY, title TEXT NOT NULL, role TEXT NOT NULL,  -- author | editor
                        updated_at INT NOT NULL, trashed_at INT) WITHOUT ROWID;
-- migration v2 (9.8): the owner's staged agent uploads
CREATE TABLE uploads (id TEXT PRIMARY KEY,          -- upload id: base64url of the first 16 bytes of token_hash
                      token_hash TEXT NOT NULL,     -- hex sha256 of the 32 secret bytes (4.8)
                      artifact_id TEXT,             -- the ref given to kartka_upload, or NULL for any artifact
                      path TEXT NOT NULL, size INT NOT NULL, sha256 TEXT NOT NULL,  -- declared: original bytes
                      type TEXT NOT NULL,           -- assetContentType(path)
                      state TEXT NOT NULL,          -- pending | stored | used
                      stored_size INT, stored_sha256 TEXT, cleaned INT,  -- the staged object: cleaned bytes
                      token_exp INT NOT NULL, created_at INT NOT NULL) WITHOUT ROWID;
-- migration v3 (4.8): the lease of the publish that claimed the upload
ALTER TABLE uploads ADD COLUMN claim_nonce TEXT;  -- the claiming publish's new rev, or NULL
ALTER TABLE uploads ADD COLUMN claim_exp INT;     -- lease end, epoch ms (UPLOAD_CLAIM_MS after the claim)
```

- `kartka_upload` writes 1 row per file; a successful PUT updates it once; a claim writes the lease (1 row each), a
  failed publish clears it, and a commit marks the used ones (1 row each).
- No timer (11). Every `kartka_upload` and every claim first deletes rows older than 24 hours (`UPLOAD_KEEP_MS`) and
  their staged objects. A person who never comes back leaves a few small rows; the R2 lifecycle rule removes the
  objects (DEV 5).
- The 24-hour caps per person (500 uploads, 2 GB declared) are one scan of this table, which never holds more than
  500 live rows.

### 5.4 WebSocket protocol (`wss://kartka.example.com/ws/<id>`)

A browser WebSocket cannot send arbitrary headers, but it can send subprotocols. So the token goes in
`Sec-WebSocket-Protocol`: `new WebSocket(url, ["kartka.v1", token])`. The Worker checks the HMAC before the DO and
answers with the subprotocol `kartka.v1`. Junk connections do not create a DO and do not cost a DO request. The token
does not get into the URL. The socket accepts three kinds of tokens: link tokens (4.2), owner tokens (4.4) and view
sessions from the chat viewer (4.7). Each token carries all the fields it signs, so the Worker checks the MAC without
the DO, and the DO checks the `links` or `members` row. Message types and limits: `packages/proto/src/ws.ts`.

| Direction | Message | Content |
|---|---|---|
| → | `hello` | `since?` (the last `seq`, if this is a reconnect) |
| ← | `welcome` | `level`, `person`, `version`, `rev` (frame path segment), `ct` (content token for `rev`), `ctExp` (ms), `seq`, `docs` (snapshot, or changes after `since`), `reset?`, `omitted?` (collections that did not fit into the snapshot) |
| → | `ct_req` | request for a new content token (4.3) |
| ← | `ct` | new content token, `exp` (ms) and the `rev` it is signed for |
| → | `write` | `rid`, `ops[]` (set/update/delete, optional `ifVersion`), `wid?` (write replay, below) |
| ← | `ack` | `rid` and results (new `v`, `seq`), `replayed?`; or an error; `conflict` comes with `path` and the current document |
| ← | `changes` | `seq`, changed documents (to other clients) |
| → | `sub` | `rid`, `collection`: load a collection from `omitted` |
| ← | `docs` | `rid`, `collection`, `seq`, live documents of the collection, `more?` (or an error) |
| ← | `reload` | `version`, `rev`, `ct`, `ctExp`: a new HTML version and a token for it; the shell reloads the frame, the data stays |
| ← | `bye` | `revoked` / `expired` / `deleted` |

Close codes: 4000 after `bye` (do not reconnect); 4400 for a message that fails validation and has no `rid` to answer
to, for any message before `hello`, or for a second `hello`; 4429 for going over the write limit (below). The shell
sends `ping` once every 50 s; the DO answers `pong` through `setWebSocketAutoResponse` without waking up **[to verify:
that this is not counted as a DO request]**. Whether the auto-response is billed as an incoming message (1/20 of a
request) is not documented (F-build-facts 5); we assume that it is until P5 measures it, so `ping` is rare.

- **Hibernation API:** `ctx.acceptWebSocket`, no timers in the DO. Socket attachment (`serializeAttachment`): `kind`
  (link or member), `id`, `level`, `person`, `by` (who is written to `docs.by`), `until` (the link's expiry),
  `sid`, `hello` and the unsaved rest of the budget (`pend`, `pd`). Socket tags: `l:<linkId>` and `m:<mid>`. A
  socket opened with a view session gets the attachment and the tag of its link or member (4.7).
- **`hello` first.** There is exactly one `hello`, and it comes first: any other message before it, and a second
  `hello` too, closes the socket with 4400. Before `hello` the DO sends nothing, and `changes` and `reload` do not
  reach such a socket. The DO writes the open event when it accepts the socket (`acceptWebSocket`): one event for each
  accepted socket, with or without `hello`, so `link_log` counts open sockets, each reconnect too (decision 21). Its
  via is `ws`, or `chat` for a view session. A socket that the DO refused (revoked link) writes no events.
- **Link expiry** is checked on each message and when the DO broadcasts `changes`/`reload`: the socket of an expired
  link gets `bye expired` without a timer, even if it sends nothing itself.
- **Snapshot.** The DO sends all documents that the level allows, up to 512 KB. Above that, collections load on
  request.
- **`docs` frames.** The answer to `sub` comes as several frames of up to 512 KB in a row, with no other messages
  between them; all except the last one have `more: true`. The same paging as in MCP and `data.json` (`Store.page`,
  7) cuts the frames; documents are always whole.
- **Batching.** `rt.js` gives each write to the shell at once and holds nothing. The shell collects the changes of one
  document: a write of one `set` or `update` without `ifVersion` waits in the queue for up to 300 ms
  (`WRITE_COALESCE_MS`) from the first one, and a later such write to the same document is coalesced with it by the
  `coalesce` rules (`packages/proto/src/query.ts`), only if that write is the last one in the queue. So the DO applies
  writes in the order in which the page made them: `t1`, `t2`, `t1` are three writes, and `t1`, `t1`, `t1` are one.
  `delete`, `ifVersion` or several ops are not coalesced, and they send everything that waits before them. A sent
  write never changes. Each call gets the answer of the shared write. A hidden tab holds nothing: both what was
  waiting and what the page writes on `visibilitychange` or `pagehide` go at once (the timer of such a tab may never
  fire). One `write` is one transaction.
- **A query listener** subscribes with the whole query. The shell applies `where/orderBy/limit` to its cache with the
  unsent changes (the same rules as in the DO, `packages/proto/src/query.ts`) and sends the page only the result, when
  it changed.
- **Online first.** Unsent changes live in the shell's memory and are sent after a reconnect. A reload without a
  connection loses them.
- **Write replay.** `write` carries `wid` = `<client>.<n>`: `client` is a random tab id (`newWriteClient`, 12
  characters `[A-Za-z0-9_-]`), `n` is the `rid`, which grows in the order of first sending. The grammar is
  `WRITE_ID_RE` in `packages/proto/src/ws.ts`: `n` is decimal without leading zeros (one spelling per number) and a
  safe integer; the whole `wid` is up to `WRITE_ID_MAX` (64) characters; to any other `wid` the DO answers `ack` with
  `invalid`. If the socket fell before `ack`, the shell sends the unconfirmed writes on the new socket in the same
  order with the same `wid`, and it never sends again a write for which it got `ack`; the DO handles the `write`
  messages of one socket synchronously, one by one.
  - Each changed document writes `n` as the mark of its client in `w` (the same row) and keeps the marks of the 8
    clients that wrote it last. A write is a replay if at least one of its documents has a mark of its client
    ≥ `n`: the DO changes nothing and broadcasts nothing, and answers `ack` with `replayed: true` and the current
    `v`/`seq`. On such an `ack` the shell does not apply the ops to its cache: the new data already came in `welcome`
    with `since` or in `changes`.
  - A replay is missed only if 8 other clients changed the document between the write and the replay (each page open
    is a new client). This needs no DO memory and no extra rows, and DO eviction loses nothing. Limitations: 15.
- **Agent write replay.** MCP `data_write` with `writeId` uses the same marks in `docs.w`, but the match is exact:
  only the same `n` is a replay (7).
- **A write after a conditional write.** A write that touches a document which an unconfirmed conditional write
  (`ifVersion`) of this tab touches waits for that write's `ack`, and all following writes wait too. Otherwise, if the
  conditional write was rejected and its `ack` was lost, the mark of the later write would make the conditional
  write's replay "already applied" (`replayed`) instead of a repeated refusal.
- **Socket limits.** Per `RATE_WINDOW_MS` window (1 s; `SOCKET_RATE` in `packages/proto/src/ws.ts`, the DO checks the
  same numbers): up to 20 `write` and up to 100 ops (otherwise 4429), up to 20 `sub` (above that, `docs` with the
  error `rate_limited`, the socket stays alive). The window is fixed: it starts with the first message that came 1 s
  or more after the start of the previous one. `ct_req` no more often than once a minute; the rest are ignored.
- **Shell pacing.** `write` and `sub` go through `AnswerPacer` (`packages/proto/src/ws.ts`, the `SOCKET_RATE` limits,
  the same ones that the DO checks): a message takes a place in the limit from its sending until `RATE_WINDOW_MS`
  (1 s) after the answer to it. The DO answers `write` and `sub` synchronously and counts in fixed windows from the
  first message. Let `m` be the last sent message of a DO window. The shell sent each other message `k` of this window
  earlier. If the answer to `k` had come at least a second before `m` was sent, the DO would have got `m` at least a
  second after `k`, and they would be in different windows. So when the shell sent `m`, all messages of the window
  still took a place, and there are no more of them than the limit, for any network delays. So the pacing uses the
  full DO limit (20 `write`, 100 ops, 20 `sub`). A new socket starts a new count. `rate_limited` on `sub` is not a
  refusal: the shell asks for the collection again through the same pacing (16 item 23).
- **Reconnect.** A link that never gave `welcome` shows "Cannot connect" after 5 failures, and after 8 (~90 s) it
  stops trying. A hidden tab stops trying after 5 failures, even if the link worked. A new attempt comes when the tab
  becomes visible or the browser comes back online. A visible tab with a link that worked once keeps trying once every
  30 s. A token that does not have the form of a token ends the work at once, without a socket.
- **Frame reload** (`reload`, new `ct`): the frame changes at once. The page holds no changes: writes and changes of
  the local map go to the shell at the moment of the call. The old port still accepts the `db.write` and
  `local.update` that the page managed to send, and answers nothing. The shell does not close it (closing would lose
  what is still in the port's queue): it goes away together with the old document. The same happens when the page
  reloads itself: its new `hello` goes through `window.postMessage` and can overtake the last messages of the old
  port.
- **Publication during an answer.** If a publication happened while the DO prepares `welcome` or `ct` (it waits for
  the HMAC signature), the answer goes after `reload` and carries the new `rev` with the token that `commitVersion`
  already signed for it. A publication signs the token before the write and sends `reload` in the same synchronous
  step as the write, so `reload` messages go in the order of the publications. A `ct` answer that came after `reload`
  does not reload the frame a second time: the frame changes only when its token has less than an hour left.

---

## 6. Page API (for the agent that writes HTML)

The page does not include anything by itself. `rt.js` is already there. Values from data are always text
(`textContent`), never markup.

**The language of page scripts is JS.** The browser runs `<script>` without a build. The TS 7 compiler is a native
program in Go (there is only a WASI build, `tsc.wasm`), so checking types in the Worker on each publication is hard,
and stripping types without a check gives nothing (Q44, option A). The agent writes JS and takes the types from
`kartka.d.ts` (from `packages/proto`; the `guide` tool gives it on request, topic `api`).
An agent that has a terminal (Claude Code) can check the page with `// @ts-check` and JSDoc. Our own code
(server, shell, `rt`) is 100% TypeScript.

```js
const db = await kartka.use("db");              // null if there is no data (for example, a static view)
const me = await kartka.me();                   // { level: "view" | "data" | "owner", person: "Alice" }

db.collection("tasks").orderBy("at").onSnapshot(snap => {
  render(snap.docs.map(d => ({ id: d.id, ...d.data() })));
});
await db.collection("tasks").add({ title: "Bread", done: false, at: Date.now() });
await db.doc("tasks/t1").update({ done: true });
await db.doc("tasks/t1").delete();

const files = await kartka.use("files");        // null for the view level
const { id, url } = await files.upload(blob);   // photos are compressed to 2048 px WebP automatically
await db.doc("tasks/t1").update({ photo: id }); // only the id goes into the data
img.src = files.url(id);

const local = await kartka.use("local");        // memory of one device (instead of localStorage)
await local.set("filter", "done");
```

- `kartka.use("storage")` is a simple key-value store on top of the `kv` collection (`get/set/delete/list(prefix)`),
  live.
- `window.claude = { use: kartka.use }` is for compatibility: pages written for `claude.use("db")` work without
  changes.
- `localStorage` does not work in a sandbox iframe (empty origin). `rt.js` gives a synchronous in-memory replacement,
  which the shell fills at start and saves in its own `localStorage` under the artifact's key (`art:local:<id>`). This
  key and the `art:localStorage` field keep the project's old name on purpose, so the local maps already in people's
  browsers stay readable. In the chat this memory lives in the card while it is mounted, across frame reloads, and is
  not kept between opens (9.7). The page does not send the whole map but key changes (`local.update`; the changes of
  one code step go in one message; a `localStorage` item is a field of the `art:localStorage` key), and the shell
  applies them to the saved map: two tabs of one artifact do not erase each other's keys. The 64 KB limit is on the
  saved result, together with the `localStorage` items. So that a page that reads `localStorage` while its HTML is
  parsed sees the saved data before the bridge answers, the shell gives the frame
  `name = "kartka-local:<id>:<map JSON>"`, and `rt.js` reads `window.name`. This is the page's own data.
  `sessionStorage` is in memory only.
- Errors: `conflict` (the document changed), `forbidden` (the level does not allow it), `too_large`, `offline`,
  `rate_limited` (too often, or the daily ceiling, 10.2 item 8), `not_found`, `invalid`, `expired`/`revoked`; the
  description is in `kartka.d.ts`.
- The MCP tool `guide` gives the full contract (section 7). Agents read it before they write a page. Without
  `topic` it gives the base, which is enough for a correct page; `kartka.d.ts` and the details are topics.
- **In Claude chat** the same page shows as a card (9.7). A page up to 500 px tall shows whole; a taller one shows
  its top 500 px with an "Open fully" button, and nothing scrolls inside the card. So the first screen should hold
  what matters. The page code does not change; `guide` says this in one line.

---

## 7. MCP tools

`ref` takes an artifact id or any link to it. Each tool answers with one text block, without `structuredContent`.
A reply is up to 40 KiB of text, an error up to 10,000 bytes. Longer reads go in pages (below).

| Tool | What it does | Main parameters |
|---|---|---|
| `guide` | The page contract: without `topic`, the basics (runtime, CSP, rules, limits); `api` (kartka.d.ts), `data`, `tools`, `upload` | `topic?` |
| `kartka_upload` | Declare files to upload out of band; one PUT URL each (9.8) | `ref?`, `files[{path, size, sha256, type?}]` (1–20) |
| `kartka_publish` | Create an artifact or replace it fully | `ref?`, `title`, `files[{path} + text, base64, upload or keep: true]`, `base_version?` |
| `kartka_edit` | Replace text fragments, add, replace or delete files; one new version | `ref`, `base_version`, `path?`, `edits[{old,new}]?`, `files[]?`, `delete[]?` |
| `kartka_read` | Read a file: a JSON header line (version, manifest on the first chunk), then the text; a binary file gives only the header | `ref`, `path?`, `offset?`, `limit?` |
| `kartka_list` | My artifacts and those where I am an editor | `query?`, `trashed?`, `cursor?` |
| `kartka_delete` / `kartka_restore` | To the trash (30 days) / from the trash | `ref` |
| `link_create` | A personal link | `ref`, `person`, `level`, `expires_in?` |
| `link_list` / `link_revoke` | Show the links (and members) / revoke a link | `ref`, `cursor?` / `ref`, `link_id` |
| `link_log` | Who opened it and when | `ref`, `link_id?`, `since?`, `limit?`, `cursor?` |
| `member_add` / `member_remove` | Author only: add an editor by email / remove one; an editor removes themself (4.6) | `ref`, `email` |
| `data_get` / `data_query` | Read a document / a collection with a filter and `since` | `ref`, `path`, `offset?`, `limit?` / `collection`, `where`, `orderBy`, `limit`, `since`, `cursor?` |
| `data_write` | Several operations atomically; returns `versions` and `seq` | `ref`, `ops[]` with `ifVersion`, `writeId?` |
| `files_list` | The artifact's files with URLs | `ref`, `cursor?` |
| `kartka_show` | Show an artifact as a live card in the chat; returns `id`, `title`, `version`, `open_url` | `ref` |
| `viewer_open` | For the chat viewer only: a view session for 10 minutes (4.7) | `ref` |

- 20 tools. All except `viewer_open` have `visibility: ["model"]`; `viewer_open` has `visibility: ["app"]`.
- `kartka_publish`, `kartka_edit` and `kartka_show` also name the viewer in `_meta` (`ui.resourceUri` and the legacy
  `"ui/resourceUri"`, both `ui://kartka/viewer-v1`), so the chat shows a card after each of them (9.7, Q66).
- The server also lists one resource, `ui://kartka/viewer-v1` (`text/html;profile=mcp-app`), for MCP Apps hosts.
- `kartka_publish` and `kartka_edit` reject a stale `base_version` with a `conflict` error that carries the current
  version.
- Before it publishes, the server searches the files (all except media, even those sent as base64 or uploaded) for
  strings that look like secrets (API keys, `.env`), kartka links and URLs with a content token, and refuses with an
  explanation. Kept files were searched when they were first published.
- **Publication limits.** Up to 100 files and 250 MB per version (`VERSION_MAX_BYTES`). Inline files (`text`,
  `base64`): 2 MB each and 10 MB per call. Media (`isBinaryType`: images except SVG, fonts, audio, video, wasm, PDF):
  up to 25 MB when uploaded. Every other file (text and unknown types): 2 MB, however it came, and 10 MB per
  version in total, so the secret search, the image list and `kartka_read` stay small.
- **File entries.** Each entry of `files` has `path` and exactly one of `text`, `base64`, `upload` (an upload id from
  `kartka_upload`, 9.8) or `keep: true` (the file at this path in `base_version`; needs `ref` and `base_version`).
  An `upload` must name a stored upload of the same person, made for the same path, for this artifact or with no
  `ref`, less than 24 hours old and not used. Inline photos and videos go through the media cleaner too (9.8).
- **`kartka_edit`** takes `edits` (for the file at `path`, default `index.html`), `files` (entries as above without
  `keep`: they add or replace files) and `delete` (paths; never `index.html`), at least one of the three, each path
  at most once. Every other file is kept. It costs 2 DO requests (`getMeta` + `commitVersion`), plus 2 `Space`
  requests when it takes uploads. Unchanged files are copied in R2 by streaming, never held whole in memory.
- There are no subscriptions. The agent asks `data_query(since = last seq)` to learn what changed.
- **Replay of `data_write`.** `writeId` = `<client>.<n>`: the client is at least 8 characters of `[A-Za-z0-9_-]`, `n`
  is an integer, together up to 64 characters. The agent takes one client per conversation, `n` grows by 1 with each
  write, and a replay is sent unchanged before the next write. The DO puts a mark in `docs.w` (5.4) as
  `@m<mid>:<client>` (member) or `@l<linkId>:<client>` (link): a tab's `wid` has no `@`, so an agent matches neither
  a tab nor another member. There are no extra rows. A replay answers `replayed: true` with the current `versions`
  (not the ones that the first write gave), changes nothing and broadcasts nothing. The match is exact: the mark is
  the client's last `n` on the document, and a replay is only a write with the same `n`, so the agent can send writes
  in parallel and in any order. A replay must be sent before the same agent changes the same documents again. Without
  `writeId`, a replay usually gives `conflict` (`ifVersion`), but a repeated create after a delete does not.
  Limitations: 15.
- **Members.** `member_add` and `member_remove` return the member list (`email`, `role`); an editor who left gets
  `left: true` without the list. `link_list` gives the members on the first page.

**Paged reads.**

- A read splits into pages of up to ~36 KB of documents, so that the whole reply stays within 40 KiB; one opaque
  `cursor` string leads on (below). `data.json` and `sub` page with the same `Store.page`, each with its own bound
  (~2 MB and 512 KB, whole documents), and on the wire they carry `more` and `after` (8, 5.4). The store has one
  paging implementation.
- With `since`, this is a change feed by `seq`: live documents that match `where`, and tombstones; documents that
  changed and no longer match are in `left` (they must be removed). `since` together with `orderBy` is `invalid`. The
  feed cuts anywhere, even inside one write: the cursor is (`seq`, path) of the last row; `data.json` cuts the same
  way (8).
- **Cursor.** Keyset: (sort value, path) for `orderBy`, path without `orderBy`, (`seq`, path) for the feed. A new
  document between pages does not shift the rest. The cursor is base64url JSON; it is bound to the collection, `where`
  and `orderBy` (a short hash), so a foreign cursor is `invalid`. The cursor is client input: MCP and the DO check it
  with one function, `readCursorError` (`contracts.ts`). `limit` is the page size.
- **`seq` only on the last page.** For the feed, the current one. For a full read, the `seq` of the first page (the
  cursor carries it), so a poll after paging sees everything that changed during paging. If `seq` were given in the
  middle of the feed, the next poll would skip the rest of the write.
- **Feed cursor and tombstone purge.** A cursor (`seq`, path) is valid only if `seq_floor < seq`: the rest of this
  write is not read yet, and all its tombstones must be in place. Otherwise the reply is a full read with
  `reset: true`.
- **Large document.** A document larger than a page comes as a stub `{path, v, seq, size, truncated: true}` (`size`
  is the bytes of its JSON). The DO makes the stub from the string length, without parsing the body, so a large
  document goes neither into the RPC nor into the reply. It is read with `data_get(path, offset, limit)`: a JSON
  header line (`v`, `seq`, `size`, `offset`, `next_offset`), then the JSON text of the document from `offset`.
  `offset`/`limit` are in characters (UTF-16); a surrogate pair is not split. `data_get` serves in the same way any
  document that does not fit into a reply.
- **Long sort value.** The cursor carries up to 128 characters of the value (`ORDER_KEY_MAX`) and the `seq` of the
  document at the boundary. If this document did not change, the DO takes the full value from it. If it changed, the
  read continues from the prefix: documents with the same prefix can come a second time, none is skipped, and the
  next poll brings the changed document itself.
- **A sorted read and the feed** first read only the row keys (the sorter holds keys, not bodies of up to 256 KB),
  and then the bodies only for the documents of the page, in one query. A full read in path order is streamed.
- **`kartka_read`**: `offset`/`limit` are in characters, so minified HTML on one line is also read in chunks;
  `next_offset` if cut. The manifest is only on the first chunk. The text follows the header line as is, without JSON
  escaping. A binary file gives only the header (`type`, `size`, `binary: true`, manifest), without the body: base64
  of a picture gives the model nothing, and 40 KiB gave only a chunk; the DO and R2 are not read for it. The page
  shows the file by its path.
- **Lists** `kartka_list`, `link_list`, `files_list`: a keyset cursor in their order; members (up to 20) only on the
  first page of `link_list`, within its size. `link_log`: `limit` is the page size (1–1000); the cursor is the end of
  the second of the last event and how many events of that second were already given (the AE query sorts by all
  columns and skips them with `OFFSET`). Lists are not snapshots. `kartka_list` is ordered by `updated_at` (newest
  first), so an artifact published again while the agent pages moves to the start and is skipped in this pass; it is
  visible in the next `kartka_list`.
- **`data_write`** returns `versions` (the new `v` in the order of operations) and `seq` instead of `results` with
  paths: the 50 longest paths alone would exceed the limit. `conflict` carries `current` whole if the error fits into
  10,000 bytes, otherwise a stub.
- **Tool list** (with each chat): short descriptions, details in `guide`. Input schemas without `$schema`, without
  safe-integer bounds and without string-length bounds (zod checks them anyway). `title`, annotations and `_meta`
  stay.
- **Safeguard.** Each reply is built to fit. Paths in the input are bounded by the schema (256 characters for a file,
  `PATH_MAX_LENGTH` for a document), so an error that names a path also fits; 20 secret findings on the longest
  paths are up to ~8.7 KB. If, because of a bug in the code, a reply is larger than the limit, the tool returns
  `internal` and writes to the log, and does not flood the model's context.
- **The viewer reads text too.** No tool has an `outputSchema` or gives `structuredContent`, `kartka_show` and
  `viewer_open` included: Claude Code shows the model only `structuredContent` when it is there, and a second copy
  would double the reply. The viewer parses the JSON text of tool results (`packages/proto/src/viewer.ts`).

---

## 8. HTTP routes

The shell host is `kartka`, the content host `u.kartka` (2). `routes` in the generated `wrangler.jsonc` lists both
as custom domains, then each alias host.

| Host | Method and path | Who | What |
|---|---|---|---|
| `kartka` | `POST /mcp` | agent (Access); the chat viewer's `viewer_open` and `resources/read` come the same way | MCP |
| `kartka` | `GET /open/<id>` | owner (Access) | redirect with an owner token |
| `kartka` | `GET /.well-known/oauth-protected-resource[/mcp]`, `GET /.well-known/oauth-authorization-server` | MCP client | discovery documents (4.10) |
| `kartka` | `GET /<id>/<token>/` | person | the shell page (`index.html` from assets) |
| `kartka` | `GET /`, `GET /shell.js`, `GET /shell.css` | browser | static files from assets |
| `kartka` | `GET /<id>/<token>/data.json` | agent without MCP, script | data as JSON, read only; `?collection=&since=&after=` (pages of ~2 MB: `more`, `after`) |
| `kartka` | `GET /ws/<id>` (upgrade) | shell | WebSocket to the `Artifact` DO |
| `kartka` | `POST /api/<id>/files` | shell, chat viewer (token in a header) | file upload to R2 |
| `kartka` | `OPTIONS /api/<id>/files` | chat viewer's browser | CORS preflight, no token, no DO |
| `kartka` | `PUT /up/<upload token>` | agent (`curl` from its sandbox) | one staged upload (9.8) |
| `u.kartka` | `GET /<id>/<content token>/<rev>/<path>` | iframe | the agent's HTML and files |
| `u.kartka` | `GET /<id>/<content token>/<rev>/_f/<fileId>` | iframe | people's files |
| `u.kartka` | `GET /img/<mac>/<base64url(url)>` | the page's `<img>`, CSS and rt | an image from another site (9.9) |
| `mcp` alias | `POST /mcp`, `GET /open/<id>`, the discovery documents | old connectors and old `open_url` links | as on `kartka` |
| `images` alias | `GET /<mac>/<base64url(url)>` | old cached HTML | an image from another site, old path shape |

- On `kartka`, any other path gets 404 with the shell profile and `Cache-Control: no-store`. Static files answer 405
  to methods other than GET and HEAD. `/index.html` answers 307 to `/` (the assets binding does it).
- `/mcp` answers 404 on `u.kartka` and on an `images` alias. `/img/…` answers 404 on `kartka` and on an `images`
  alias; the old proxy shape answers 404 on `u.kartka`. A host that is neither of the two nor an alias gets 404.
- `u.kartka` answers only GET and HEAD (anything else: 405). Any other error (path shape, token, including an expired
  one, a missing object) is the same 404, so as not to reveal which ids exist. There is no 410 on `u.kartka`.
- `POST /api/<id>/files`: the body is the file itself, the name is in the `X-File-Name` header (percent-encoded), the
  token (link, owner or view session) is in `Authorization: Bearer`. Without `Content-Length`: 411; over 25 MB: 413;
  over the artifact's daily upload ceiling: 429 `rate_limited`, before the write to R2 (10.2 item 8); a photo or
  video the media cleaner refuses: 415 `{error: "invalid", reason}` (9.5); a photo or video that found no room in
  the hold budget (3.1) for 20 s: 503 with `Retry-After: 5`. The reply is `{id, url}`.
- `PUT /up/<token>` (9.8): the body is the file. Any other method: 405. Bad shape, unknown, used or expired token:
  404. Without `Content-Length`: 411; over 25 MB: 413. Wrong length or sha256 while the upload waits: 400
  `size_mismatch` or `sha256_mismatch`, and the token stays usable. A photo or video the cleaner refuses: 422
  `unsupported_media` with a reason. No room in the hold budget for 20 s: 503 with `Retry-After` (9.5). After
  success, the same bytes again: 200 with the same reply; other bytes: 409 `conflict`. The reply is `{upload,
  path, size, sha256, type, cleaned}`: size and sha256 of the stored bytes. No CORS: agents call it from a shell,
  not a browser. Answers carry `Cache-Control: no-store`, `Referrer-Policy:
  no-referrer` and `X-Robots-Tag: none`.
- The image proxy (9.9) answers only GET and HEAD (anything else: 405). A bad path or MAC: 404. A URL the rules refuse:
  400. The site failed, sent no raster image or more than 25 MB: 502; it timed out: 504. Errors other than 404 are
  cached for 10 minutes, images for 30 days.
- `data.json`, `/api` and `/ws` answer by access level: `not_found` 404, `revoked`/`expired`/`trashed`
  410, `forbidden` 403, `rate_limited` 429 (`HTTP_STATUS` in `apps/core/src/contracts.ts`).
- `data.json` pages through up to ~2 MB of documents: a body with `more: true` carries `after` (the last path). A full
  read, including a body with `reset: true`, asks on with `?after=<after>` without `since` (the poll after that uses
  the `seq` of the first body). The feed asks on with `?since=<seq of this body>&after=<after>`: a body cut in the
  middle of a write gives the `seq` of that write, so the rest of the write is not lost. `after` outside the
  collection, or with a `since` that does not name a write, is 400 `invalid`.

- **CORS for the chat viewer.** The viewer runs at `https://<hash>.claudemcpcontent.com` (9.7), so two of its
  requests are cross-origin.
  - u.kartka: a plain `GET` of the page HTML with no custom headers and no credentials, so no preflight. Every u.kartka
    response already has `Access-Control-Allow-Origin: *` (10.1). That is safe: the content token is in the path,
    u.kartka sets no cookies, and it never sends `Access-Control-Allow-Credentials`. `OPTIONS` stays 405 there.
  - `/api/<id>/files`: `Authorization` and `X-File-Name` make the browser send a preflight. The Worker answers
    `OPTIONS /api/<id>/files` at once, with no token check and no DO: 204 with `Access-Control-Allow-Origin: *`,
    `Access-Control-Allow-Methods: POST`, `Access-Control-Allow-Headers: authorization, content-type, x-file-name`
    and `Access-Control-Max-Age: 600`. Every answer to `POST` (errors too) adds `Access-Control-Allow-Origin: *`, so
    the viewer can read the status. That is safe for the same reasons: an explicit bearer token, no cookie on
    `/api` (10.2 rule 4), and no `Access-Control-Allow-Credentials`.
  - `/ws` needs no CORS, and the Worker checks no `Origin` (Q68). `data.json` gets no CORS: the viewer never reads it.

GET changes nothing anywhere. Preview bots (Telegram, WhatsApp, Slack) can open links as many times as they like.

Agents that got a normal link and do a web fetch see a static line in the shell:
"For agents: add `data.json` to this address to get the data as JSON".

---

## 9. Flows

### 9.1 A person opens a link

1. The Worker serves the shell page and its two files from assets (up to 3 Worker requests, 11).
2. The shell reads the token from the path and opens `wss://kartka.example.com/ws/<id>` with the token in the
   subprotocol. The Worker checks the HMAC and passes the connection to the DO. The DO checks the link, accepts the
   socket and writes an event to Analytics Engine.
3. The first message is `hello`; the DO answers `welcome` with a snapshot and a content token.
4. The shell creates `<iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer"
   src="https://u.kartka.example.com/<id>/<ct>/<rev>/index.html">` (`rev` from `welcome`; for `name` see section 6).
5. `rt.js` in the page does a handshake with the shell (`postMessage` → transfer of a `MessagePort`). After that, all
   calls go through the port. The shell checks `event.source === iframe.contentWindow`.

### 9.2 A data change

Page → `db.update` → bridge → shell → `write` into the socket → DO: transaction, 1 row → `ack` to the author and
`changes` to the other sockets → their `onSnapshot` fire.

### 9.3 The agent publishes or changes HTML

`kartka_publish` → files to R2 under `a/<id>/<new rev>/…` → DO `commit(base_version)`: if the version is stale →
`conflict`, the new files are deleted. Otherwise the version goes +1, the manifest is updated, the sockets get
`reload`. Old files are deleted in the background (`waitUntil`). Only the last version is kept.

`kartka_publish` and `kartka_edit` share one pipeline (`publish.ts`):

1. **Sources.** Inline files are decoded; photos and videos among them go through the media cleaner (9.8), and a
   refusal is `unsupported_media` with the cleaner's reason. With `keep` or with `kartka_edit`, `getMeta` gives the
   base manifest and `rev` (a stale `base_version` is `conflict` at once). Upload ids go to `SpaceRPC.uploadsClaim`,
   which checks each one (9.8), leases it to this publish (4.8) and gives its staged key, size, sha256 and type. A
   refusal names the upload and its path.
2. **Checks.** Count and size limits (7). The secret search runs over every new file that is not media: inline ones
   and uploaded ones (their staged bytes are read; they are at most 2 MB each). The same new text files are searched
   for `data:image/...;base64,` URIs (also spelled `data:image\/` in JSON) of at least 100 characters: each is
   decoded and given to the cleaner. If the cleaner cannot check it, or would remove more than plain text, a time
   stamp or a comment (a PNG `tEXt Software` from a chart passes; a text chunk holding an Exif or XMP profile does
   not), the file is refused with `unsupported_media`, its path and the advice to upload the image and use its
   path. Text files are stored as written, so this is the only way such a photo can be kept clean. A photo whose
   Exif is already the minimal orientation (9.8) passes: the cleaner removes nothing from it. `kartka_edit`
   checks only the `new` text of its edits, so a photo already in the file does not block a fix elsewhere in it.
3. **Image list.** Every text file of the new version (new, uploaded and kept; kept ones are read back from R2) goes
   to `deps.versionExtras` as UTF-8 text. It returns the extra objects of the version: the image list `_img.json`
   (9.9).
4. **Write.** Inline files and extras are put under the new `rev`. Kept and uploaded files are copied from R2 to R2
   by streaming, at most 4 at a time: `get`, then `put` through a `FixedLengthStream` of the known size. Nothing is
   held whole in memory. A `put` counts toward the Worker's six connections waiting for headers until R2 answers,
   so 4 leaves room for the `get` of the next copy and for the DO calls. Every object the pipeline writes carries
   `customMetadata.cleaned = "1"`. A kept object without it was published before the media cleaner existed: it is
   read whole, cleaned and put instead of copied, one such file at a time (25 MB and its cleaned copy at most), and
   its manifest entry gets the new size and sha256. A kept file the cleaner refuses (an old HEIC, say) fails the
   publish with `unsupported_media`: replace or delete it. A kept file that is gone because another commit landed
   meanwhile (that commit deletes the old `rev`) is `conflict` with the current version, not `not_found`; the same
   holds for the file `kartka_edit` edits.
5. **Commit.** `create` or `commitVersion` with the manifest and `uploaded: {files, bytes}` (the uploaded entries,
   by stored size). The DO adds them to the daily upload ceiling (10.2 item 8); over it, `rate_limited` with
   `scope: "artifact"` and a reason that names the ceiling and its reset at 00:00 UTC. A refusal or a stale version
   deletes the new prefix, as before.
6. **After.** `SpaceRPC.uploadsUse` marks the uploads used and deletes their staged objects. If that call fails, they
   stay `stored` until 24 hours pass; a second use only copies them again. A publish that fails before its commit
   gives its leases back (`uploadsRelease`), so the agent can use the same uploads in the next try. When the commit
   threw and its outcome is unknown, the lease is left to end by itself. The old `rev` is deleted in the background,
   as before.

The manifest entry of an uploaded file has the size and sha256 of the stored (cleaned) bytes and the type of its
path; a kept file keeps its entry, unless it was cleaned on the way (step 4).

### 9.4 The agent reads data

- With MCP: `data_query(ref = link or id)`. 1 Worker request + 1 DO request per page of up to 40 KiB; each next page
  (`cursor`) costs the same again.
- Without MCP: `GET …/<token>/data.json`. The same result, with the level of the link applied.

### 9.5 Photo upload

Page: `files.upload(blob)` → `rt.js` compresses (2048 px, WebP; if the browser cannot encode WebP, as Safari cannot:
JPEG for photos and PNG for PNG/WebP) → the bridge passes the Blob → the shell does `POST /api/<id>/files` with the
link token (in the chat: the view session, as a cross-origin request, 8) → the Worker checks the HMAC and reads the
first 64 bytes (type) → the DO writes a row in `files` (the level, revocation, trash and daily ceiling are known only
there) → only after the DO agrees does the body stream into R2 (`FixedLengthStream`, no buffer in memory) → the reply
`{id, url}`. Non-images up to 25 MB are not compressed.

- **Photos and videos are cleaned.** When `needsCleaning(head, type)` says the first 64 bytes or the sniffed type are
  an image (not SVG) or a video, the Worker first asks the DO `canUpload(claims, length)`: the checks of
  `recordFile` (level, revocation, trash, the daily ceiling), with no write. A refusal answers as `recordFile`
  would, and the body is never read past its first 64 bytes, so a view link or a revoked one cannot make the shell
  hold or clean anything. Then the upload takes twice its size from the isolate's hold budget (3.1; 58 MB, so
  one 25 MB file and its cleaned copy at a time, plus small ones; a later one waits up to 20 s for room, then
  gets 503 with `Retry-After`; a hold ends by itself after 2 minutes, since a request whose client went away may
  never run its release). The Worker reads the whole body (at most 25 MB), runs the media cleaner (9.8), and
  `recordFile` records the size of the cleaned bytes, which are then put. A refusal by the cleaner (HEIC that the
  browser could not convert, a broken file) answers 415 `{error: "invalid", reason}` and costs no R2 write. The page
  gets `KartkaError` with code `invalid` only; the reason stays in the HTTP answer, so a page that takes photos
  should say that the file could not be used. A photo or video costs two DO requests; everything else streams as
  before, with one. The browser's re-encoding already drops most metadata; the server makes it sure for GIF, video
  and files the browser could not re-encode.
- An `ftyp` file of a brand the cleaner does not know is walked like an MP4 under any type but an image (9.8), so
  under `.m4a` it is cleaned, or refused when it has no movie header. An audio major brand (`M4A `, `M4B `,
  `M4P `) is audio and streams as it is. The served type stays `audio/mp4`.

- A DO refusal does not cost an R2 write. If the body did not match `Content-Length`, the object and the row are
  deleted (`forgetFile`).
- The Worker detects the file type only by the first bytes (image, audio, video); everything else, including SVG and
  HTML, is stored as `application/octet-stream` and served as a download.
- The `url` in the reply has the `rev` that was current when the DO wrote the row (`recordFile` returns it), and a
  content token for this `rev`; `files_list` likewise takes `rev` from `listFiles`. The shell gives the page only the
  `id`, and `rt` builds the address from the address of its frame (`files.url`), so the file address rule lives in
  one place.

### 9.6 Deletion

`kartka_delete` → `trashed_at` in the DO and in `Space`. Links return 410 at once, sockets close. The DO sets one alarm
for +30 days; `kartka_restore` before that time cancels the alarm. The alarm deletes the R2 prefixes, clears the DO
database and the row in `Space`.

- Before the first delete, the alarm writes `meta.purging` and sets itself again for +1 hour (`PURGE_RETRY_MS`).
  After this, and also when the deadline has already passed, `kartka_restore` answers `trashed`, because part of R2 may
  already be deleted.
- Deletion heals itself. If it fails, the alarm writes the error to the log and does not throw it to the environment.
  If the time limit (15 minutes) cuts it off, the alarm is also already set. After an hour, deletion runs again, and
  so on until it finishes; `deleteAll()` removes this alarm. There is no new timer: this is the same single trash
  alarm. A manual restart is not needed.
- After `deleteAll()` the DO keeps one `meta` table with a `gone` row: old links still get `not_found`, but do not
  create tables again.
- The image list of a version (`a/<id>/<rev>/_img.json`) goes with its prefix. Staged uploads belong to a person, not
  to an artifact: they go after 24 hours (9.8). Images from other sites live only in the edge cache (9.9).

### 9.7 Chat mode (MCP Apps), option A (Q47, Q66–Q69)

Sources: `research/E-mcp-apps.md` and P6 (16 item 31). Stage M4 (Q69). The facts below come from Android; web,
Desktop and iOS are not checked (15).

**What the host gives.** One resource serves all artifacts: a tool names a fixed `ui://` resource, and a resource
cannot be made per artifact (E 3.1). Claude runs each card in its own iframe at
`https://<32 hex>.claudemcpcontent.com`, with `allow-same-origin`. Without `ui.domain` the hash differs on each mount
(P6), and we set no `ui.domain` (Q68). The design does not depend on how hosts assign these origins: the viewer
keeps nothing in browser storage, and foreign code never runs in the viewer's document.

**Parts.**

- **Tools** (7). `kartka_publish`, `kartka_edit` and the new `kartka_show(ref)` are visible to the model and name the
  viewer in their `_meta`:
  `{ ui: { visibility: ["model"], resourceUri: "ui://kartka/viewer-v1" }, "ui/resourceUri": "ui://kartka/viewer-v1" }`.
  The second key is the legacy form; the P6 card had both. So a card appears right after each publish and edit, and on
  request for an existing artifact (Q66). `viewer_open(ref)` is for the viewer only (`visibility: ["app"]`) and
  returns a view session (4.7).
- **Resource** `ui://kartka/viewer-v1`, MIME `text/html;profile=mcp-app`, served by the Worker from memory (no DO).
  Its content item carries `_meta.ui`:
  - `csp.connectDomains`: `https://kartka.example.com`, `wss://kartka.example.com` (CSP3 does not let an `https:`
    source match a `wss:` URL), `https://u.kartka.example.com`.
  - `csp.resourceDomains`: cdnjs, jsDelivr, unpkg, `https://fonts.googleapis.com`, `https://fonts.gstatic.com`,
    `https://u.kartka.example.com` (the page's CDN scripts, fonts, its own files and proxied images).
  - `prefersBorder: true`.
  - No `domain` (Q68), no `frameDomains` (it narrows all windows and is available only to some organizations), no
    `permissions`.
- **The viewer** is our trusted code: `apps/shell/src/viewer.ts` with the same `Shell` class as the link shell
  (`src/shell/app.ts`) in chat mode. The build puts it, with its CSS, into one self-contained HTML document and
  writes it to `apps/core/src/generated/viewer.gen.ts` (3.2). The bridge to the host is a hand-written
  `postMessage` JSON-RPC 2.0 client of the MCP Apps spec 2026-01-26, as in the P6 card; there is no SDK.

**Tool results.** One text block each, no `structuredContent` (7): the viewer parses the same JSON text that the
model reads (`packages/proto/src/viewer.ts`).

- `kartka_publish` and `kartka_edit`: as before, `{id, title, version, rev, open_url, files}`.
- `kartka_show`: `{id, title, version, open_url}`. Access as for the read tools (4.5): an id or `open_url` acts as the
  member, a person's link at that link's level. `open_url` is that person's link when the ref was one (rebuilt
  with `mintLinkToken` from the verified `linkId`, so it is the same link), else
  `https://kartka.example.com/open/<id>` (an id, `open_url` or an owner link). 1 DO request (`getMeta`); a trashed
  artifact gives `trashed`.
- `viewer_open`: `{id, title, session, exp, open_url}`, `exp` in epoch ms. The same access rules and the same one
  `getMeta`, then it mints the session for the subject that `getMeta` returned: the link (`linkId`) or the member
  (`mid`). A trashed artifact gives `trashed`.

**Flow.**

1. **Handshake.** The viewer sends `ui/initialize` `{appInfo: {name: "kartka", version: "1"}, appCapabilities:
   {availableDisplayModes: ["inline", "fullscreen"]}, protocolVersion: "2026-01-26"}` (the spec has a view declare
   the modes it supports, and a host may refuse others) and gets `{protocolVersion, hostInfo, hostCapabilities,
   hostContext}` (with no answer in 10 s it goes on with an empty host context, and a later answer still brings its
   host context, under any `host-context-changed` that came first). It applies the theme, sends
   `ui/notifications/initialized`, shows a loading line and reports its height (below). One `message` listener
   takes JSON-RPC only from `window.parent` and the bridge hello only from its frame's `contentWindow`; everything
   else is dropped. It answers `ping` with `{}`. On `ui/resource-teardown` it closes the socket (1000), removes the
   frame and answers `{}`. Its JSON-RPC request ids are random safe integers, not a counter, so an answer to someone
   else's request cannot settle one of its own (15).
2. **Which artifact.** The viewer waits for `ui/notifications/tool-result` (`kartka_publish` without `ref` has no id
   in its input) and does not use tool-input. If the result has `isError`, or its text is not a card result
   (`parseCardToolResult`), the card collapses to height 0 and does nothing more; so does `tool-cancelled`.
   Otherwise the ref for `viewer_open` is the result's `open_url` when it names the result's `id`
   (`https://kartka.example.com/open/<id>` or `https://kartka.example.com/<id>/<token>/`), else the `id`. So the
   server decides whose card it is: `kartka_publish` and `kartka_edit` always return `/open/<id>` (the member, as these
   tools act, 4.5), and `kartka_show` returns the person's link only when it was given one. The viewer never takes
   `rev` or `version` from the result: the socket gives the live rev, so an old card shows the newest page too.
3. **Session.** The viewer calls `tools/call viewer_open {ref}` and keeps the result in memory only.
4. **Socket.** `wss://kartka.example.com/ws/<id>` with `["kartka.v1", session]`. The Worker checks the session (4.7)
   and forwards view claims; it checks no `Origin` (Q68). The DO checks the session's `exp`, then the link or member
   row, exactly as for a link or owner token. The socket gets the same attachment and tag (`l:<linkId>` or `m:<mid>`)
   as that link or member, so revocation, member removal, link expiry and the trash close it. The open event has via
   `chat`. Then `hello` and `welcome` as in 5.4.
5. **Page HTML.** For the rev and content token of `welcome` (or `reload`), the viewer fetches
   `https://u.kartka.example.com/<id>/<ct>/<rev>/index.html` with `credentials: "omit"`, `referrerPolicy:
   "no-referrer"` and no custom headers. This is a simple CORS request, so there is no preflight, and u.kartka already
   answers `Access-Control-Allow-Origin: *` (10.1). rt.js is already inlined (3.4). An error or a non-200 answer
   is retried once after 1 s, then the fallback card shows, and the frame goes, on a `reload` the old one too.
6. **Frame.** `chatSrcdoc(html, base, ORIGIN)` (`packages/proto/src/html.ts`) puts two tags at the start of
   `<head>`, before rt.js, where u.kartka put rt.js: a `<meta http-equiv="Content-Security-Policy">` with the agent
   policy of 10.1 in its chat form, and `<base href="https://u.kartka.example.com/<id>/<ct>/<rev>/">` for the page's
   relative addresses. The result goes into `<iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer"
   srcdoc=…>`. The frame has an opaque origin and sees neither the viewer nor the host. Our `<meta>` only narrows the
   host's CSP, which the frame inherits. A new rev builds a new frame, which replaces the old one once its HTML has
   arrived.
7. **Bridge.** rt does not know where it runs: the same hello, port and dispatcher as with a link (9.1 step 5). The
   port message carries `base` (the content base above), so `files.url` works even where a host's CSP drops
   `<base>`. Chat differs from the link shell only here:
   - `local.load` and `local.update` use the card's memory: kept across frame reloads, lost when the card unmounts.
   - `link.open` sends `ui/open-link {url}` (Claude asks the person to confirm).
   - `ui.resize` sizes the card (below), and the viewer sends `ui.scroll`.
   - `files.upload` posts to `https://kartka.example.com/api/<id>/files` with `Authorization: Bearer <session>`. This
     is a cross-origin request with a preflight (8). With less than 60 s left on the session, the viewer first gets
     a new one.
8. **Live.** `changes` and `ack` as in 5.4, both ways: page writes reach links and other cards, agent writes reach
   every card at once. `reload` brings the new rev and token, and the viewer repeats steps 5 and 6. Each card has
   its own socket, so every card of the artifact in the conversation, older ones too, moves to the new rev.
9. **Drops.** The viewer reconnects with the backoff of 5.4. Before each attempt it gets a new session if the one it
   holds has less than 60 s left (`VIEW_REFRESH_MARGIN_MS`, by its own clock, 4.7). The Worker's 401 looks like any
   drop, so from the third failure in a row (`SESSION_DROP_AFTER`; the drop of a live socket is the first) a connect
   that closes before `welcome` drops the held session, and so does an upload answered 401: the next attempt calls
   `viewer_open` first. A short outage costs no `viewer_open`. An open socket does not need a valid session. An
   expired session is never terminal (unlike an expired owner token in the link shell): the viewer gets a new one. A
   definite refusal from `viewer_open` (`FINAL_CODES`: `not_found`, `revoked`, `expired`, `trashed`, `forbidden`,
   `invalid`) or a non-error text that `parseViewerOpenResult` refuses ends the card on the fallback card, with no
   more tries. Any other answer counts as one failed attempt: a transport error (a JSON-RPC error from the host), no
   answer within 20 s, `internal` (a deploy resets the DOs and every card reconnects at once), any other code, and an
   error result whose text is not our `{error}` JSON (the host's own). A card that the host unloaded starts again from
   step 1 when it comes back, and the host sends tool-result again.
10. **Fallback card.** The artifact title (from `viewer_open` or the tool result, else "kartka"), one line of reason,
    and an "Open" button that sends `ui/open-link` with `open_url` (from `viewer_open`, else from the tool result,
    else `https://kartka.example.com/open/<id>`). It is the one card for every state that is not the page and not
    collapsed:
    - **Final, no more tries:** a final `viewer_open` refusal or an unreadable result (step 9), and `bye` (the line
      says why, as the link shell does: "Link revoked.", "Link expired.", "Artifact deleted."). A `viewer_open` error
      `not_found` says "Artifact not found.", `forbidden` "No access to this artifact.", `revoked`, `expired` and
      `trashed` the three `bye` lines, `invalid` (and an unreadable result) "Cannot open this artifact.". A close
      4000 without `bye` says the link shell's closed line.
    - **Still trying behind it** (a later `welcome` or a newly mounted page takes it away): `viewer_open` failed 5
      times in a row (step 9), or the socket failed 5 times without a `welcome` (`FAILING_AFTER`):
      "Cannot connect."; the HTML fetch failed twice: "Cannot load the page." (coming back to the tab fetches
      again); the viewer saw an enforced `securitypolicyviolation` for `kartka` or `u.kartka` (a report-only one
      blocked nothing and is ignored): "Blocked by this app's security policy.". It covers a live page too, until that
      `welcome` or page.
    There are no workarounds (polling through MCP, a server-side CDN copy).

**Height (Q67).** On mobile, vertical gestures inside an inline card go to the conversation, and hosts cap and clip
inline height (Anthropic's MCP Apps design guidelines). So nothing scrolls inside an inline card. Constants in
`packages/proto/src/viewer.ts`:

- `CARD_INLINE_MAX_PX` = 500, `CARD_FADE_PX` = 64, `CARD_LINE_PX` = 48.
- **Measure.** rt reports the content height through the existing bridge: `ui.resize {height}`, the root element's
  height at `height: max-content`, rounded up. It watches the root and `<body>` and sends only changes, at most once
  per animation frame. It measures this way only when the port message carried `base` (chat); by link rt keeps its
  old measure, which the link shell ignores, so link mode does not change.
- **Cap.** `c` = the smallest of 500, `hostContext.containerDimensions.maxHeight` and a fixed
  `containerDimensions.height`, where the host gives them.
- **Inline.** A new frame is laid out `c` px tall, inside a card that stays at the loading height until the first
  `ui.resize` (a frame that replaces another on `reload` keeps the card at its last height instead); from then on the
  frame is `min(h, c)` px tall. Right after the port handshake the viewer sends
  `ui.scroll {enabled: false}`: rt sets `overflow: hidden` on the root and scrolls to the top, so the page's
  viewport never scrolls. If `h < c`, the whole page shows and is fully interactive. If `h >= c`, the frame is `c`
  tall, and over its bottom 64 px lies a fade to the host background (no pointer events) with a visible "Open
  fully" button. The frame is never taller than `c` inline and starts at `c`, so a page that sizes itself to the
  viewport (`100vh`) cannot grow it in a loop: it measures `c`. It gets the button too, because such a page often
  scrolls inside its `100vh` box, which an inline card cannot reach; a page exactly `c` tall cannot be told apart
  from it.
- **Card size.** The card is as tall as the frame (48 px while loading, for the fallback card and for a terminal
  line). On each change the viewer sends `ui/notifications/size-changed {width, height}` (`width` is
  `window.innerWidth`, as in the P6 card), at most once per animation frame.
- **Open fully.** The click handler sends `ui/request-display-mode {mode: "fullscreen"}` synchronously, before any
  `await` (the host wants a fresh gesture). Claude opens the side panel on web and Desktop and the full screen on
  mobile. If `hostContext.availableDisplayModes` lacks `fullscreen`, the button reads "Open in browser" and sends
  `ui/open-link` with `open_url` instead. A refused request leaves the card as it is.
- **Fullscreen.** When the answer or `ui/notifications/host-context-changed` says `displayMode: "fullscreen"`, the
  frame fills the viewer, the viewer sends `ui.scroll {enabled: true}`, and the page scrolls normally. There is no
  fade, no button and no `size-changed`. When `displayMode` comes back as `inline`, the inline layout returns, with
  `ui.scroll {enabled: false}` and a `size-changed`.
- The link shell ignores `ui.resize` and never sends `ui.scroll`; by link nothing changes.

**Theme.** Only the viewer's own chrome (loading line, fallback card, fade, button) follows the host: the CSS
variables in `hostContext.styles.variables` (names that start with `--`) go on its `:root`, `hostContext.theme`
sets `color-scheme`, and `styles.css.fonts` is added once; `host-context-changed` updates them. The chrome has
fallback values for each variable. The page in the frame is not themed: it looks as it does by link.

**Opens log.** A socket opened with a view session writes one event with via `chat`, and the link or member as the
subject (5.4). So `link_log` tells an owner's look at a person's link in Claude apart from that person opening it.
Nothing else is logged.

**What the viewer does not use.** `ui/message` (Duet refuses it, P6), `ui/update-model-context`,
`structuredContent`, `ui.domain`, `frameDomains`, `permissions` and entry points.

**Protection of the owner's rights.**

- Foreign code lives only in the child frame with an opaque origin; it has no access to the viewer or the host.
  It can still `postMessage` to `parent` and `top`. The viewer takes from it only the bridge hello. Whether the
  host ignores a message from the child is not checked; it blocks rollout beyond Android (15).
- All tools except `viewer_open` have `visibility: ["model"]`. Claude advises not to rely on this, so the main
  protection is the frame, not the visibility.
- A view session opens one artifact for 10 minutes, with no more rights than its subject has (4.7). So even if the
  model saw one, it would gain nothing that the agent lacks.

### 9.8 Agent upload (Q78–Q80)

Big media (a photo from the person, a video) does not fit inline: MCP carries base64, at most 2 MB a file. So the
agent sends the bytes out of band, from its own sandbox, and then names them in a publish. The flow works from
Claude Duet's cloud sandbox, where the agent has a shell and `curl`.

1. **Declare.** `kartka_upload {ref?, files: [{path, size, sha256, type?}]}`, 1–20 files (`UPLOAD_DECLARE_MAX`).
   - `path` is a valid asset path, once per call. `size` is 1 to 25 MB (`FILE_MAX_BYTES`); a file that is not
     media (`isBinaryType`) is at most 2 MB. `sha256` is 64 lowercase hex characters, of the original bytes.
     `type`, when given, must equal the type of the path (`assetContentType`, compared without parameters): the
     extension decides the served type. A `.heic` or `.heif` path is `unsupported_media` with the hint to convert
     to JPEG at full size.
   - With `ref`, the caller must be the author or an editor (`getMeta`, 1 DO request) and the artifact not trashed;
     the uploads are then bound to it. Without `ref`, any later publish by the same person may use them, a new
     artifact included.
   - `SpaceRPC.uploadsCreate` (1 DO request) first deletes rows older than 24 hours, then checks the person's
     24-hour caps: at most 500 uploads (`UPLOADS_PER_SPACE_MAX`) and 2 GB declared (`UPLOAD_BYTES_PER_SPACE_MAX`);
     over them, `rate_limited` with `scope: "person"` and a reason that says when the oldest row frees (used rows
     count until they are 24 hours old). It makes the secrets, stores their hashes and returns them once.
   - The answer, per file: `path`, `upload` (the id) and `target`, shaped like the MCP files extension's
     `UploadTarget`: `{fileId: <upload id>, url: "https://kartka.example.com/up/<token>", method: "PUT", headers:
     {"Content-Type": <type of the path>}, credentials: "omit", expiresAt: <RFC 3339, 15 minutes ahead>}`, plus
     `curl`: `curl --fail-with-body -sS -X PUT -H 'Content-Type: <type>' --data-binary @FILE '<url>'`. With
     `--fail-with-body` (curl 7.76 or later) a refusal still prints its JSON reason and curl exits non-zero. 20
     files make about 10 KB with short paths, and up to about 17 KB with 256-character paths.
2. **PUT.** `PUT https://kartka.example.com/up/<token>` (8). The Worker:
   1. Parses the token (4.8) and gets the `Space` DO by `idFromString`; garbage is 404 before any DO.
   2. `Content-Length` must exist (411) and be at most 25 MB (413).
   3. `SpaceRPC.uploadFind(id, tokenHash, now)` gives the row, or null for an unknown, used or expired token (404).
   4. The length must equal the declared size: 400 `size_mismatch` while the upload waits, 409 once it is stored.
   5. It takes twice the size from the isolate's hold budget (9.5; past 20 s of waiting, 503 with `Retry-After`),
      reads the whole body (counting; a body longer or shorter than `Content-Length` is `size_mismatch`) and
      hashes it. A wrong sha256 is 400 `sha256_mismatch` while the upload waits (the token stays usable) and 409
      once it is stored. The same bytes after success answer 200 with the stored result, and nothing is written.
   6. The media cleaner runs on the original bytes with the path's type (below). A refusal is 422
      `unsupported_media` with its reason; the upload keeps waiting.
   7. It puts the cleaned bytes to `up/<space id>/<upload id>`, then `SpaceRPC.uploadStored(...)` records size,
      sha256 and `cleaned`. Null there (the token expired meanwhile) is 404; the object goes with the lifecycle rule.
   8. The reply: `{upload, path, size, sha256, type, cleaned}`, of the stored bytes.
   The cleaner is deterministic, so two PUTs racing with the same bytes store the same object. Costs: 2 `Space`
   requests, 1 row and 1 Class A per successful PUT.
3. **Publish.** `kartka_publish` or `kartka_edit` with `{path, upload: "<id>"}` (9.3). `uploadsClaim` refuses, with
   the upload id, its path and a reason: an id it does not know, older than 24 hours, or never sent before its URL
   expired (`not_found`: call `kartka_upload` again); not yet stored, used, or bound to another artifact
   (`invalid`); leased by another publish that is still running (`conflict`). All pass or none: then it leases them
   all in the same synchronous step (4.8). `publish.ts` then checks that the entry's path is the declared path
   (`invalid` otherwise).
4. **When the sandbox cannot reach the shell host.** `curl` then fails with a proxy 403 or "connection refused".
   The guide tells the agent to say so plainly: the person adds the shell host to the allowed domains in their
   Claude or Duet settings, and the agent tries again (the token lives 15 minutes; after that, a new
   `kartka_upload`).
5. **Guide.** `guide {topic: "upload"}` teaches it in a few lines: `sha256sum` and `stat -c %s` (or `wc -c`) for the
   declaration, the `curl` line from the answer, then `{path, upload}` in a publish or edit; HEIC is converted to
   JPEG at full size first; keep the original, do not compress (Q80). The base guide has one line that points
   there. The `kartka_upload` and `kartka_publish` descriptions stay one short sentence each.

**The media cleaner** (`apps/core/src/media/`, `@kartka/core/media`, decision 56). One pure module over
`Uint8Array`, synchronous and deterministic: `cleanMedia(bytes, type)` returns the bytes to store or a refusal, and
`needsCleaning(head, type)` tells from the first bytes whether a body must be buffered for it.

- It finds the format by magic bytes, never by the name. `type` is the path's type for agent files and the sniffed
  type for people's files. Bytes of a known image or video format are cleaned whatever `type` says, unless `type`
  names the other kind (an image path with video bytes is `mismatch`). A `type` of an image (not SVG) or a video
  with bytes of no known format is `unparseable`. An `ftyp` file whose brands it does not know (a camera's own) is
  walked like an MP4 under any type but an image, and refused when it has no movie header, so `/up`, `/api` and
  inline base64 treat it the same. Everything else passes unchanged.
- What it removes, per format, is decision 56. JPEG keeps APP0, APP2 `ICC_PROFILE` and APP14 and drops the rest of
  APPn, COM, MPF and any bytes after the end of the first image (secondary images carry their own Exif); when the
  original Exif had Orientation, a minimal APP1 with only that tag goes after APP0. PNG, WebP and GIF are cleaned by
  allowlist and get fixed lengths and flags: PNG keeps its critical chunks and only the ancillary chunks that
  describe pixels, colour or animation (`tRNS cHRM gAMA iCCP sBIT sRGB cICP mDCV cLLI bKGD hIST pHYs sPLT acTL
  fcTL fdAT`), and refuses an unknown critical chunk; WebP keeps `VP8 VP8L VP8X ALPH ANIM ANMF ICCP`; GIF keeps
  graphic control, plain text and the `NETSCAPE2.0`, `ANIMEXTS1.0` and `ICCRGBG1012` application extensions. So
  legacy chunks that hold Exif text (ImageMagick's PNG `exIf` and `zxIf`, its GIF `MGK8BIM0000` and `MGKIPTC0000`)
  are dropped too. ISOBMFF (AVIF, MP4, MOV, 3GP, M4V) and WebM change nothing but metadata bytes in place, so every
  offset in the file stays valid; a QuickTime compressed movie header (`cmov`) cannot be checked and is refused.
- Bounded work: more than 10,000 removed or blanked units (segments, chunks, boxes, extents; `MAX_UNITS`) refuse
  the file as `unparseable`, adjacent drops merge into one cut, an `ftyp` box counts at most 64 brands, an ICO
  image that several entries share is cleaned once (overlapping images are refused), and `iloc` skips the extents
  of other items in one step. So a crafted 25 MB file of tiny units costs about as much memory as the file, and its
  time is linear.
- Also removed, beyond the list of decision 56: PNG `caBX` and WebP `C2PA` (provenance manifests); the values of
  `com.apple.quicktime.camera.*`, `com.android.manufacturer` and `com.android.model`; `xml ` and `bxml` boxes inside
  `meta`; the PNG images inside an ICO. A stale VP8X EXIF or XMP flag with no chunk is cleared. BMP and ICO
  headers are checked; a BMP is stored as it is.
- Orientation (Q83): JPEG, PNG and WebP keep it, and nothing else of the Exif. When IFD0 of the first Exif has a
  valid Orientation (1–8), the cleaner writes the same minimal TIFF in its place: the original byte order, IFD0
  with only that tag, no next IFD. JPEG gets it in an APP1 after APP0. PNG gets it in an `eXIf` with a new CRC, in
  the same place, but only when that `eXIf` comes before `IDAT`, as PNG 3rd edition wants; one after `IDAT` goes
  whole. WebP gets it in an `EXIF` chunk in the same place, without the `Exif\0\0` prefix that some writers add,
  and the VP8X EXIF flag stays set. A simple WebP (no VP8X) has no flag for it, so its `EXIF` goes whole. An Exif
  that does not parse goes whole, as before. A minimal Exif that is there already is kept byte for byte, so a
  cleaned file comes out the same and nothing is reported.
- Refusals: HEIC and HEIF (`heif`), TIFF and JPEG XL (`unsupported`), any structure it cannot walk to the end with
  every length in bounds (`unparseable`). It never returns raw media it could not check. A top-level `catch` turns
  a parser bug into `unparseable`; fuzz tests show the parsers' own bounds checks never reach it.
- Where it runs: `/up` (agent uploads) and `/api/<id>/files` (people's uploads, 9.5) on the shell host, and the
  publish pipeline for inline `base64` media, `data:image` URIs in new text files and kept files from before the
  cleaner (9.3). It holds the input and at most one output copy: 50 MB for a 25 MB file, inside a Worker's 128 MB;
  the hold budget (3.1) keeps parallel uploads and large MCP calls in one isolate within it.
- Its tests build small files byte by byte with GPS, camera and orientation data in each format and check what stays.

### 9.9 Images from other sites (Q77)

A page may show an image from another site only through the proxy on `u.kartka/img/`, and only if the image's URL is
in the code that was published. The proxy works like GitHub Camo: the server signs each URL; the browser never talks
to the other site.

1. **The list, at publish.** `imageListExtras(texts)` (`apps/core/src/images/extract.ts`) gets every text file of the
   new version (9.3 step 3) and returns `_img.json`: `{"v": 1, "urls": [...]}`.
   - It looks for absolute `https://` URLs, in each spelling a file may use: plain, with HTML entities (`&amp;`,
     `&#47;`, `&#x2F;`, `&sol;`) and with JS or JSON escapes (`\/`, `\u002F`). Each candidate is decoded once,
     then normalised with `new URL(...).href`. `//host/...` counts only inside `url(...)`, `src`, `srcset` and
     `poster` values, as https.
   - It keeps a URL only if the proxy would fetch it (the host rules of step 5), it is at most 2,048 characters, it is
     not on the deployment's own hosts, not on the font origins (`fonts.googleapis.com`, `fonts.gstatic.com`), and
     its path does not end in an extension that is never a raster image (`.js .mjs .css .html .htm .json .xml .txt
     .md .svg .pdf .zip .woff .woff2 .ttf .otf .eot .mp4 .webm .mp3 .wav .ogg .wasm`). CDN hosts are not
     excluded: `img-src` does not list them, so an image on a CDN loads through the proxy like any other.
   - Each candidate gets exactly one decoder: JS escapes if it holds `\`, HTML references if it holds `&`, else it is
     taken as written, so junk such as `a.png&quot;` stays out. A balanced `(...)` is part of a URL
     (`Cat_(cropped).jpg`). SVG files of the version are not read.
   - Order: URLs that look like images first, then the rest (links, extensionless script URLs), each group with
     `index.html` first, then the other files by path; duplicates once. A URL looks like an image when its path
     ends in a raster extension or when it stands in an image context: `src`, `srcset`, `poster`, `background`,
     `url(`, `setAttribute("src", ...)` (but not the `src` of a script, frame or media element). At most 500 URLs
     (`IMAGE_LIST_MAX`) and 256 KiB of JSON; the rest are left out, and their images stay blocked by CSP. So a page
     with hundreds of outbound links keeps its images in the list. A URL cut at a template literal's `${` (it ends
     in `$`) is never listed.
   - No URLs, no object. Stored files never change: `kartka_read` shows the original URLs.
2. **Signing, at serve.** When `u.kartka` serves an HTML or CSS file of a version from R2 (a cache miss), it reads
   that version's `_img.json` (1 Class B) and computes the MAC of each URL with `K_IMAGE` (4.9). A version without
   a list (any version published before this change) is served as before, with an empty map.
3. **HTML.** HTMLRewriter, before the rt insertion, replaces exact list URLs with their proxy URLs in these places
   only: `img[src]`, `img[srcset]`, `picture source[srcset]`, `video[poster]`, `input[type=image][src]`, SVG
   `image[href]` and `image[xlink:href]`, `[background]`, every `style` attribute and the text of `<style>`
   elements, and `<image src>` (the parser makes `<img>` of it outside SVG). In `srcset` each candidate URL is
   replaced and its descriptor kept. In CSS text only `url(...)` outside `@import`, `@font-face` and `@namespace`
   is touched. Attribute values are compared after entity decoding, and the new
   value is written escaped. `<a href>`, `<script>` (its `src` and its text), `<link>`, `<iframe>`, `<form>` and
   everything else stay as they are, so links work unchanged and CDN scripts, styles and fonts stay direct.
4. **CSS files** of the version get the same `url(...)` rewrite. Their cache key gains `?img=<image key id>` (3.4).
5. **The proxy.** `GET https://u.kartka.example.com/img/<mac>/<base64url(url)>` (`images/proxy.ts`):
   - Only GET and HEAD. The path must be exactly `/img/<mac>/<b64>` (on an `images` alias: `/<mac>/<b64>`, 2); the
     URL must decode, be its own canonical form and carry a valid MAC; else 404. Then the edge cache
     (`caches.default`) answers if it can. Its key is always the `u.kartka/img/` URL, so both path shapes share one
     entry.
   - Host rules, for the URL and every redirect: `https:` only, no port other than 443, no user or password, no IP
     literal (IPv4 in any form `new URL` accepts, IPv6), no `localhost`, no name ending in `.localhost`, `.local`,
     `.internal` or `.arpa`, no single-label name, nothing in the deployment's zone. A refusal is 400.
   - The fetch: `redirect: "manual"`, at most 3 redirects (301, 302, 303, 307, 308; each `Location` resolved and
     checked again), `AbortSignal.timeout(10_000)` over all hops, headers only `User-Agent: Mozilla/5.0 (compatible;
     image-proxy)` and `Accept: image/*`. A Worker's fetch sends no cookies and no `Referer`.
   - Statuses: a 4th redirect, or a redirect with no usable `Location`, is 502; a redirect to a refused host is 400;
     a request with a query string is 404, so the cache cannot be busted. The host rules also refuse a trailing-dot
     name and a last label that is all digits or `0x…`. The 10 s deadline covers the body too: a slow, large image
     is cut off after the 200 has gone out.
   - The answer must be 200. A `Content-Length` over 25 MB is refused at once. The first bytes must be JPEG, PNG,
     WebP, GIF, AVIF, BMP or ICO (`images/sniff.ts`, its own sniffer: never SVG, never what the site's
     `Content-Type` claims). The body streams through a counter that errors the stream past 25 MB.
   - The reply: `Content-Type` of the sniffed format, `X-Content-Type-Options: nosniff`, `Content-Security-Policy:
     default-src 'none'; sandbox`, `Cross-Origin-Resource-Policy: cross-origin`, `Access-Control-Allow-Origin: *`,
     `Referrer-Policy: no-referrer`, `X-Robots-Tag: none`, `Cache-Control: public, max-age=2592000, immutable`. No
     header of the site passes through. A copy goes to `caches.default` (`waitUntil`). Failures (400, 502, 504)
     carry `Cache-Control: public, max-age=600` and are cached the same way; a bad MAC (404) is not. The cache
     keeps only some statuses (Miniflare keeps 200 and 404), so a failure is stored as a 200 with
     `X-Kartka-Status: <code>` and turned back into its status on the way out; the marker never reaches a browser.
6. **rt.** Code that builds an image in JS (`img.src = "https://…"`, `new Image()`, `setAttribute`,
   `element.style.backgroundImage`) needs the map too, because the server never rewrites scripts. The rt
   `<script>` tag carries `data-kartka-img` = attribute-escaped JSON `{"o": <content origin>, "u": [[url, mac], …]}`
   (`ImageMap`, `packages/proto/src/images.ts`); rt builds each proxy URL as `<o>/img/<mac>/<b64>`. rt reads it
   from `document.currentScript` before any page script runs, removes the attribute and installs hooks
   (`apps/shell/src/rt/images.ts`):
   - setters of `HTMLImageElement.src` and `srcset`, `HTMLSourceElement.srcset`, `HTMLVideoElement.poster`,
     `HTMLInputElement.src`;
   - `Element.setAttribute` and `setAttributeNS` for the attributes of step 3 (`style` too);
   - `CSSStyleDeclaration.setProperty`, `cssText` and the image properties (`background`, `backgroundImage`,
     `borderImage`, `borderImageSource`, `listStyle`, `listStyleImage`, `content`, `cursor`, `mask`, `maskImage`,
     `webkitMaskImage`);
   - a `MutationObserver` on the document for markup added another way (`innerHTML`, `insertAdjacentHTML`): it
     rewrites the same attributes and `<style>` text. It skips a `style` change whose value has no `url(`: the
     setters already rewrote any URL, and a page that animates `element.style` would else rewrite on every frame.
   Only exact map URLs change: a value that starts with `https:` or `//` (leading whitespace dropped) is normalised
   with `new URL(...).href` and looked up (`imageUrlKey`); a relative value is never resolved against
   `document.baseURI`, since every map URL is absolute. Anything else passes untouched. Reading the property
   back gives the proxy URL. An image that the observer catches first tries the original URL: the CSP blocks it, the
   console logs a violation and the element may fire `error` before the proxy URL loads, so a page with an
   `onerror` fallback may show it. The guide says to set image URLs by property or `setAttribute`, not in HTML
   strings. rt rewrites `srcset` on any `<source>`, where the server touches only those
   in `<picture>`. Not covered: `insertRule`, `replaceSync`, `adoptedStyleSheets`, shadow roots and `image-set()`
   with bare strings.
7. **Chat.** The viewer fetches the page HTML from `u.kartka`, so it gets the rewritten markup and the map, and
   builds the `srcdoc` from it (9.7). The proxy is on the content origin, which the chat CSP `<meta>` and the
   viewer's `resourceDomains` already list (10.1). The two frames behave the same.

What stays blocked, by design: an image URL that the code builds from pieces at run time, `fetch()` or XHR of an
image (`connect-src`), images inside CDN stylesheets, URLs in SVG files of the version, and anything past the 500th
URL. The guide says: write the full image URL as a literal in HTML, CSS or JS.

---

## 10. Security

### 10.1 Headers: four profiles

Each host has its own profiles. The shell profile is only on the shell host. Every reply on the content host carries
a sandbox CSP and `nosniff`. Agent HTML gets its own policy, and the image proxy its own. Everything else gets the
files policy, errors included (404, 405, 500). `apps/core/test/routing.test.ts` checks every route shape on every host.

**Shell on `kartka`: the shell page, static files and 404 (the Worker sets it; the generated `_headers` holds the
same for assets). The code routes `/ws`, `/api`, `/up` and `data.json` set only `Referrer-Policy`, `X-Robots-Tag`
and `nosniff` (3.2):**

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:;
  connect-src 'self' wss://kartka.example.com; frame-src https://u.kartka.example.com; frame-ancestors 'none'; base-uri 'none';
  form-action 'none'
Referrer-Policy: no-referrer
X-Robots-Tag: none
X-Content-Type-Options: nosniff
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

**Agent HTML on `u.kartka`:**

```
Content-Security-Policy: sandbox allow-scripts allow-forms;
  default-src 'none';
  script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://u.kartka.example.com;
  style-src 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://u.kartka.example.com;
  font-src https://fonts.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com https://u.kartka.example.com data:;
  img-src https://u.kartka.example.com data: blob:;
  media-src https://u.kartka.example.com data: blob:;
  connect-src https://u.kartka.example.com;  frame-src 'none';  base-uri 'none';  form-action 'none';
  frame-ancestors https://kartka.example.com
X-Content-Type-Options: nosniff
Referrer-Policy: no-referrer
X-Robots-Tag: none
Access-Control-Allow-Origin: *        (the iframe has an empty origin; files are protected by the token in the path)
Permissions-Policy: camera=(), microphone=(), geolocation=()
```

No `allow-popups`: the frame does not open windows by itself. `rt.js` intercepts a click on an external link (`http`/
`https`) and asks the shell to open it with `noopener,noreferrer`. `allow-forms` is necessary for the `submit` event
to work; `form-action 'none'` blocks the real form submission.

**Agent HTML in the chat frame (9.7).** A `srcdoc` frame gets no response headers. Its policy is the host's CSP, which
it inherits, plus our `<meta>` with the same agent policy in its chat form (`agentCsp(…, "chat")` in
`packages/proto/src/html.ts`): the directives above without `sandbox` and `frame-ancestors` (a `<meta>` cannot carry
them; the iframe's `sandbox="allow-scripts allow-forms"` attribute does the sandboxing), and with
`base-uri https://u.kartka.example.com` so that the viewer's own `<base>` applies. So a page can load and reach by chat
no more than by link. Whether every host's CSP lets `<base>` and our `resourceDomains` through is not checked (15).

`agentCsp` takes `{content, shell}`. The proxy is on the content origin (9.9), so `img-src` names no other host. No
wildcard anywhere: an image from another site comes only through the proxy. The content origin is also in
`script-src`, `style-src` and `font-src`, for the page's own files. MCP Apps hosts put `resourceDomains` into the
same directives of the host frame. So a proxy reply must never act as a script, style or font. This stays safe only
while the proxy answers nothing but a sniffed raster type or `text/plain`, always with `nosniff`, so a browser
refuses it in those roles. `images-proxy.test.ts` holds that invariant.

**People's files and non-HTML agent files on `u.kartka`:**

```
Content-Security-Policy: sandbox; default-src 'none'
X-Content-Type-Options: nosniff
Content-Disposition: attachment       (for everything except images, video and audio)
Cross-Origin-Resource-Policy: cross-origin
Access-Control-Allow-Origin: *
```

SVG only as `<img>` or with `attachment`. The server sets the file type, not the client.

**Images from the proxy on `u.kartka/img/` (9.9):**

```
Content-Type: <sniffed: image/jpeg, png, webp, gif, avif, bmp or x-icon>
Content-Security-Policy: default-src 'none'; sandbox
X-Content-Type-Options: nosniff
Cross-Origin-Resource-Policy: cross-origin
Access-Control-Allow-Origin: *
Referrer-Policy: no-referrer
X-Robots-Tag: none
Cache-Control: public, max-age=2592000, immutable      (errors: public, max-age=600)
```

- An agent SVG always gets `attachment` together with `sandbox` (in `<img>` this does not interfere). An SVG that a
  person uploads becomes `application/octet-stream`.
- `attachment` carries the file name (`filename=` for agent files, `filename*=UTF-8''…` for people's files).
- All `u.kartka` responses, errors too, have `nosniff`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: none`,
  `Access-Control-Allow-Origin: *`. Successful ones have `ETag` and `Cache-Control: private, max-age=<time left on
  the token>, immutable`, so that the browser does not keep a copy longer than the token lives.

### 10.2 Rules

1. The shell is small, with no third-party scripts and no `innerHTML` for bridge data. One dispatcher with a schema.
2. Agent HTML never gets the link token. Via a link, the frame loads through `src` from `u.kartka`, not
   through `srcdoc`, because a `srcdoc` frame sees the parent address through `document.baseURI`. In chat, `srcdoc` is
   safe: the viewer's address holds no token, and the view session never enters the frame, the bridge or a URL
   (4.7, 9.7). The frame has `referrerpolicy="no-referrer"`.
   **[to verify, P3]**: `document.referrer`, `document.baseURI`, `location.ancestorOrigins` in the frame do not
   contain the token.
3. The server sets the CSP list of allowed sources, not the agent HTML.
4. The Worker sets no cookies. The Access cookie `CF_Authorization` has the paths of the Access application: it
   reaches only `/mcp` and `/open/*` on `kartka`, never another shell path and never `u.kartka` (4.10). Agent HTML
   never shares an origin with link tokens, the shell's local data or this cookie (Q94).
5. The Worker answers on `/mcp` and `/open/<id>` only with a valid Access JWT for the AUD of the one Access
   application (4.10).
6. GET never changes state.
7. Publication checks the HTML for secrets.
8. Rate limits (5.4). Per socket, per 1 s window: up to 20 `write` and up to 100 ops (else the DO closes the socket
   with 4429), up to 20 `sub`; `hello` is one and comes first (before it, the socket gets nothing and can do
   nothing); `ct_req` once per minute. The shell sends `write` and `sub` with a pacing that stays within the DO limit
   at any delays. The Worker does not let tokens with an invalid HMAC through to the DO (not WebSocket, not files,
   not `data.json`). The upload token of `/up` has no HMAC; a guess with a real space id costs one `Space` request
   (4.8).
   The daily page ceiling per artifact per UTC day is a guard against a broken page, not a cost: a page without
   actions writes nothing. Agent writes through MCP (`data_write`) do not count toward it (Q54); `guide` and
   `kartka.d.ts` say this.
   - Rows: 1,000,000 (`ROWS_PER_DAY_MAX`, Q53): documents that page writes changed, and uploaded files, one row
     each. Over the ceiling, `write` gets an `ack` with `rate_limited`. The counter lives in memory, in socket
     attachments and in `meta.page_rows`, which is written once per 1,000 rows (`BUDGET_FLUSH_ROWS`, 0.1% of the
     ceiling) and when a socket closes.
   - Uploads: up to 1 GB (`UPLOAD_BYTES_PER_DAY_MAX`, Q60) and up to 10,000 files (`UPLOAD_FILES_PER_DAY_MAX`, Q61).
     The DO counts files and bytes from the `files` rows of this day with one `SELECT` when it first takes the budget
     after a wake-up, and after that in memory; `forgetFile` gives back its share. There is no separate counter, no
     `meta` row and no remainder in the attachment, so eviction loses nothing. Over any of the ceilings,
     `recordFile` answers `rate_limited` (HTTP 429) before the write to R2. A file costs 1 Class A, 4.5 times more
     than a row, so the row ceiling is not enough for files.
   - Agent uploads (9.8) count toward the same two upload ceilings, not toward rows: a commit adds its uploaded
     files and their stored bytes to `meta.agent_uploads`, and the DO adds that row to the day's counts when it
     loads the budget. Over a ceiling, the commit answers `rate_limited` and the new prefix is deleted. Kept files
     and inline files do not count. Before any commit, a person can stage at most 500 uploads and 2 GB in 24 hours
     (5.3), so staged bytes are bounded too.
9. In chat mode, foreign code lives only in a child frame with an opaque origin; it has no access to the viewer or
   the host (9.7). The viewer takes JSON-RPC only from `window.parent` and the bridge hello only from its own frame.
10. A view session (4.7) works only on `/ws` and `/api`, for one artifact, for 10 minutes, with its subject's level.
    It is checked like a link or owner token (MAC in the Worker, row in the DO). Cross-origin access is allowed only
    where an explicit token guards it and no cookie exists: u.kartka reads and `/api` uploads (8).
11. Images from other sites load only through the proxy on `u.kartka/img/`, only for URLs in the version's published
    code, each signed with `K_IMAGE` (4.9, 9.9). Page code cannot get a URL signed. The proxy fetches only public
    https hosts, only raster images, at most 25 MB, and its replies are sandboxed and never sniffed. No per-artifact
    switch.
12. Every photo and video is cleaned of location and camera metadata before it is stored, or refused (9.8). An agent
    upload is checked against its declared size and sha256 before the cleaner sees it.

What remains: a page that got data can take it out if it navigates its frame to a foreign address.
This protects the token, not the data. The shell's `frame-src` may block such navigation **[to verify, P3]**. If not,
the risk remains, and for this reason only owners' agents publish HTML. In chat the host's `frame-src` governs it
(field reports saw `'self' blob: data:`, E 5.1), which would block it; not checked.

---

## 11. Costs

| Action | Worker requests | DO requests | Rows written | R2 | Other |
|---|---|---|---|---|---|
| Open a link | 5 (shell page, `shell.js` and `shell.css`: 3, a repeat visit gets 304 for the files; WS; frame HTML), +1 per file | 1 + 1/20 | 0 | 0–1 Class B (cache) | 1 AE event |
| Change a field | 0 | 1/20 | 1 | 0 | broadcast to others is free |
| Tab open without actions | 0 | 0 | 0 | 0 | hibernation; once per day of a visible tab 1/20 DO + frame reload |
| Upload a photo | 1 | 1 | 1 | 1 Class A | |
| Agent reads data (MCP or `data.json`) | 1 | 1 | 0 | 0 | +1 AE event for `data.json` |
| Agent publishes | 1 | 2 (`Artifact` + `Space`) | 3–4 | N Class A (N files) | |
| Card in chat (9.7) | 4 (`resources/read`, `viewer_open`, WS, HTML) | 2 + 1/20 (`getMeta`, socket) | 0 | 0–1 Class B | as opening a link + 1 MCP call |
| `kartka_show` | 1 | 1 (`getMeta`) | 0 | 0 | then a card |
| `kartka_upload` of N files | 1 | 1 `Space` (+1 `getMeta` with `ref`) | N | 0–1 delete of expired staged files | |
| One agent PUT to `/up` | 1 | 2 `Space` (find, stored) | 1 | 1 Class A | sha256 and cleaning in the Worker |
| Publish with K uploads and M kept files | 1 | as publish + 2 `Space` (claim, use) | as publish + K | K + M Class B and K + M Class A (copies), 1 delete | text files read back for the image list |
| An image through the proxy | 1 | 0 | 0 | 0 | 1 outbound fetch on a cache miss; edge cache otherwise |

- **The shell page is billed.** Assets run the Worker first (3.2). So the shell page and its two files are billed
  Worker requests: +3 per link open (Q93). Before version 1.9 they were free static assets. ASSETS sends
  `shell.js` and `shell.css` with its default `Cache-Control: public, max-age=0, must-revalidate` and an ETag
  (Cloudflare docs, "Static Assets: Headers"); neither `shell/page.ts` nor `_headers` sets another. So the browser
  asks again on every open, and the Worker runs for each question even when ASSETS answers 304. Workers Paid
  includes 10 million requests a month; each extra million costs $0.30. So 1 million link opens cost about $0.90
  more. A `max-age` would save two of the three, but the file names carry no hash, so after a release browsers
  would run an old shell against a new Worker for that long.
- The DO counts a message from the client as 1/20 of a request; replies are free.
- No KV, no D1, no cron. A timer exists only in the trash: one alarm per deleted artifact. Staged uploads need none:
  the `Space` DO deletes old rows when it is next called, and an R2 lifecycle rule deletes old objects.
- Serving a version's HTML or CSS from R2 (a cache miss) reads `_img.json` too: +1 Class B, and up to 500 HMACs.
- The browser compresses photos, so Cloudflare Images is not needed.
- On Paid, it is worth setting spend limits and notifications for Workers and DO.
- **Cards in chat.** A card is a socket like an open tab: free while idle (hibernation, `ping` as in 5.4). Each
  `kartka_publish`, `kartka_edit` and `kartka_show` in Claude adds a card, so a long conversation can hold many; the
  host unloads cards that are far out of view, and a card that comes back costs a new open. A reconnect calls
  `viewer_open` again only when the session has less than a minute left. A new publication reloads every mounted card
  of the artifact: 1 HTML request each (cached), no DO request. `resources/read` of the viewer touches no DO.
- `kartka_edit`: 1 Worker request, 2 DO requests. An agent write with `writeId`: also 1 row per document
  (the mark is in the same row). `link_log`: 1 DO request (member check) + 1 Analytics SQL request.
- `member_add` / `member_remove`: 1 Worker request, 2 DO requests (`Artifact` and the member's `Space`), 1 `members`
  row and 1 `Space` row (a new `Space` adds a few more migration rows).
- Measured in review (rows are the DO's own SQL):
  - Agent publishes a new artifact: ~10 rows (`meta`, author, `Space` row), +5 migration rows at the first
    wake-up; N Class A.
  - Agent replaces an artifact: 4 rows + 1 `Space` row per member; N + 1 Class A (+1 list, +1 delete
    of the old revision).
  - `kartka_edit` of one file in an artifact with N files: 2 DO requests + 1 per member (`Space`), N Class B (reads)
    and N + 1 Class A.
  - Opening a page reads rows: about the number of documents (snapshot), and after a wake-up the same number again
    (`MAX(seq)`). `data` as the last column makes these passes faster (they do not read bodies), but does not reduce
    the number of rows read: there is no index on `seq` (decision 3).
  - Daily page budget: +1 `meta` row per 1,000 rows from pages, and when a socket that wrote closes.
    This is 0.1% of the page rows: for the full ceiling, up to 1,000 rows.
    Agent writes through MCP do not count.
  - Deletion from the trash: +1 row for the repeat alarm, which is set before the first
    deletion. If the deletion fails: +1 row and 1 DO request for each attempt, once per hour, until it
    finishes.
  - Tab open without actions: `ping` once per 50 s ≈ 1,728 messages per day ≈ 86 DO requests, if the auto-response
    counts (not verified, 5.4).
- The daily upload ceiling (bytes and files) writes no rows: once per wake-up, the DO reads the `files` rows (there
  is no index on `at`, so all files of the artifact), then counts in memory. For the full file ceiling: 10,000
  Class A (~$0.05) per day.
- An agent reads through MCP in pages of up to 40 KiB: a large read costs 1 Worker request and 1 DO request per
  page. A sorted read and the feed read the bodies of the page's documents only (+1 row read per document). The
  other cost is model tokens: the tool list is under 13 KB (~3.2k tokens; the measured size is the cap in
  `apps/core/test/mcp-budget.test.ts`) and the `guide` base is ~5.7 KB once
  per chat; any reply is up to 40 KiB (~10k tokens).

---

## 12. Repository layout

```
<repo>
  apps/core/       the Worker: host gate, MCP, the shell's code routes (src/shell/), u.kartka with the image proxy,
                   Space DO, Artifact DO, the hold budget; wrangler.template.jsonc; src/media/ (the media cleaner),
                   src/images/ (image list, signing, proxy)
  apps/shell/      browser code and static files: src/shell.ts, src/rt.ts → static/*.js, index.html, shell.css;
                   src/viewer.ts → core's src/generated/viewer.gen.ts (the chat viewer, 9.7); the build script
  packages/proto/  shared types: WebSocket messages, bridge, MCP tools, viewer contract, agent HTML rules,
                   kartka.d.ts for agents
  scripts/         configure.ts (writes the generated files), provision.ts (Cloudflare resources and keys),
                   release.ts (deploy and checks), cloudflare.ts and keys.ts (their helpers), dev-content.ts,
                   smoke/ (post-deploy smoke test)
  docs/            DECISIONS.md, ARCHITECTURE.md, MODULES.md, DEV.md, research/
  local/           private files that are never published, such as the raw P6 logs (git-ignored)
  kartka.config.example.json   the shape of the deployment config, with fake values (tracked)
  kartka.state.example.json    the shape of the state file, with fake values (tracked)
  kartka.config.json           one deployment's config, written by the owner (git-ignored)
  kartka.state.json            one deployment's account, zone and Access application, written by provision (git-ignored)
  README.md, LICENSE           the front page and the GNU AGPL-3.0 text
```

- **Deployment config.** `kartka.config.json` names one `domain` and the `owners`; everything else is derived or has
  a default (Q90, DEV 4). `kartka.state.json` holds what `pnpm provision` found or made: the account, the zone and
  the Access application (its id, team domain and AUD). The keys live in one file outside the repository (Q95).
  `pnpm configure` (`scripts/configure.ts`, also run by every build) reads the config and the state and writes
  `apps/core/wrangler.jsonc`, `apps/shell/static/_headers` and `apps/core/src/generated/deploy.gen.ts`. All of these
  are git-ignored. Code takes the hosts from `apps/core/src/hosts.ts`, which reads the generated module, so no
  deployment's domain is in the code. Without a local config, the example config and the example state are used,
  and the tests pass with them. wrangler's build hook refuses example values, so `wrangler deploy` cannot send fake
  hosts and AUD; the dev and types scripts opt in with `KARTKA_ALLOW_EXAMPLE=1`. The Durable Object class names, the
  migration tag and the storage layout stay in the template: stored data depends on them (DEV 4).
- Language: TypeScript 7.1 (stable; the exact version is pinned in `package.json`, the lockfile is committed).
  `strict`, `--target es2026`, `isolatedModules`, `verbatimModuleSyntax`.
- `tsc --noEmit` with TS 7.1 (native compiler) checks types in CI and before deploy. esbuild (shell, runtime,
  viewer) and `wrangler` (Workers) generate the JS. The generated JS is not committed, and neither is
  `apps/*/worker-configuration.d.ts` (`Env` types from `wrangler types`): `pnpm -r typecheck` creates them itself.
- `packages/proto` is the one source of types for WebSocket and bridge messages. The server and the browser import
  the same types, so the compiler catches a protocol mismatch.

---

## 13. Prototype (first step)

Goal: check everything marked **[to verify]** before we write the main code. The result is a table
"works / does not work" in `docs/SPIKE.md`.

| # | What we check | How | Success criterion |
|---|---|---|---|
| P1 | Access Managed OAuth | A Worker with a `whoami` tool on `kartka/mcp`; connect claude.ai (web), Claude iOS, Claude Code, Gemini CLI | All four see your email; Gemini CLI accepts `iss` from Access |
| P2 | Browser sign-in on `kartka/open/*` | Open `/open/test` | Access shows the sign-in and returns to the Worker with a JWT. **Probe 2026-12-22:** on a path-scoped application, `/open/*` reaches the Worker with the assertion (16 item 45) |
| P3 | Frame isolation | Shell on `kartka`, frame from `u.kartka` with profile 10.1 | `referrer`, `baseURI`, `ancestorOrigins` do not contain the token; modules, fonts and `fetch` from an empty origin work; whether the shell's `frame-src` blocks frame navigation to a foreign address; whether Telegram, WhatsApp and mail let the deployment's domain through; a click on an external link in the frame opens a tab in iOS Safari and in Safari on Mac (`link.open` calls `window.open` in the shell from a port task, not from a click handler; whether user activation gets through from the frame is not verified) |
| P4 | Assets on several hosts | One Worker with assets on `kartka` and `u.kartka` | Either we prove that two Workers are necessary, or we simplify to one. **Closed 2026-12-22:** with `run_worker_first: true` and a host gate, the content host never got a shell file; one Worker (Q93, 16 item 45) |
| P5 | DO and rows | Echo over WebSocket with hibernation; 100 changes | 1 row written per change; a sleeping DO does not count time |
| P6 | MCP Apps | A simple viewer in claude.ai web, desktop, iOS, Android; the new mode and the old one (incognito); log `X-Anthropic-Client` | The window shows; `getHostCapabilities()` and `securitypolicyviolation` show whether `kartka`, `u.kartka`, CDN are let through; `wss` opens and stays alive; a child `srcdoc` frame works, `<base>` is allowed; a call from the frame to `parent`/`top` is ignored; Claude rejects a call from the viewer to a tool with `visibility: ["model"]`; `Origin` = `ui.domain` (dropped by Q68). **Android, 2026-12-21 (16 item 31):** the window shows in Claude Duet and in the normal chat (Cowork route); `connectDomains` is applied, `fetch` and `wss` to `kartka` work, no CSP violation; the window runs at `https://<32 hex>.claudemcpcontent.com`, a new hash on each mount. Open: web, desktop, iOS, incognito, `u.kartka` and CDN, a socket that stays alive, the `srcdoc` frame, the `parent`/`top` and model-only checks |
| P7 | Log | An event in AE; reading it back from the Worker through the Analytics SQL binding | `link_log` returns events; the SQL from `apps/core/src/mcp/opens.ts` (column names, `$` parameters, time format) works on the real binding |

If P1 fails, we go back to decision 4 (MCP sign-in). If P3 fails, to decision 12. If P6 fails, to decision 13.

---

## 14. Stages after the prototype

1. **M1 Core.** `kartka_publish/edit/read/list`, links, `Artifact` DO with documents, WebSocket, shell,
   `rt.js` (`db`, `local`, `storage`), `data.json`, `guide`.
2. **M2 Files.** Uploads, compression, `files_list`, header profile for files.
3. **M3 People.** Owner sign-in in the browser, members by email, `Space` DO for editors, trash, opens log.
4. **M4 Chat.** Option A (9.7). P6 showed the cards on Android (16 item 31), and the owner decided to build it now
   (Q69, 2026-12-21). Design: 4.7 and 9.7. The work is split into two parallel modules (`docs/MODULES.md`, section
   10). Where a host does not show the card, the agent gives the link as before. Web, Desktop and iOS are checked on
   the live system (15).

---

## 15. Risks and open questions

- **DCR.** Access registers clients only through DCR. The MCP specification treats DCR as deprecated and plans to
  remove it no earlier than summer 2027. If Access does not add CIMD by then, we need our own OAuth server.
- **The deployment's domain.** The reputation of the domain in link filters (messengers, mail) is not verified. Verify
  at P3.
- **MCP Apps may not show on web, desktop and iOS.** On Android our window shows, both in Claude Duet and in the
  normal chat on the Cowork route (P6, 2026-12-21, 16 item 31). Developer reports
  (github.com/anthropics/claude-ai-mcp, issues 1168 and 1377, since late November 2026) say that for some users
  Claude does not show the windows of custom connectors in the new Chat/Cowork mode on web, desktop and iOS; in
  incognito (the old mode) it shows them. One developer with a stack like ours (Workers + Access + 2026-07-28) sees
  this since 2026-12-16. Anthropic has not answered. We have not checked web, desktop, iOS or incognito. Where the
  window does not show, the agent gives a link: `open_url` is in the text of every card tool's result (9.7).
- **MCP Apps, permissions.** The Claude documentation says that `connectDomains` and `resourceDomains` work.
  Developer reports for February–August 2026 say that they do not. On Android, `connectDomains` works (P6): the host
  reports both entries back in `sandbox.csp`, `fetch` and `wss` to `kartka.example.com` work, and there is no CSP
  violation. Not checked: `connectDomains` on web, desktop and iOS, and `resourceDomains` (CDN, fonts, `u.kartka`)
  anywhere. Where `connectDomains` does not work, the card is the fallback with an "Open" button (9.7 step 10).
  Where only `resourceDomains` does not work, the card shows the page, but its CDN scripts, fonts and own images
  fail; the viewer cannot tell this from a page bug, so "Open fully" and the browser link stay the way out.
- **MCP Apps, socket lifetime.** On Android a socket from the window opened, echoed once and closed cleanly (P6).
  How long it stays open is not checked: idle, with the app in the background, or with the window scrolled far away
  (Claude can unload such a window). The viewer opens a new socket after any drop, with a new view session when the
  old one is near its end (9.7 step 9).
- **MCP Apps, `Origin` (Q68).** The window runs at `https://<32 hex>.claudemcpcontent.com`. P6 set no `ui.domain`,
  and the hash was different on each of four mounts. The owner decided (Q68, 2026-12-21): the Worker checks no
  WebSocket `Origin`, and the viewer sets no `ui.domain`. This drops the `Origin` allow-list and the `ui.domain` that
  were planned for M4. Reason: a socket authenticates with an explicit token in the subprotocol and sends no
  cookies, so cross-site WebSocket hijacking does not apply; a client outside a browser can forge `Origin` anyway.
  What remains: the token alone protects the socket, from any page or program, as it does today for links and
  owner tokens (16 items 30–31).
- **Chat frame and `<base>` (9.7 step 6).** A `srcdoc` frame inherits the host's CSP. Claude's docs say that it
  keeps the base URI on the view's own origin, so a host may drop our `<base href="https://u.kartka…">`. Then the
  page's relative addresses (`<img src="x.png">`, a second script file, `import()`) resolve against the viewer and
  fail; `files.url` still works, because the port message carries the base (9.7 step 7). Single-file pages, which
  agents write most, are not affected. Not checked on any host. If a host drops it, multi-file pages break there in
  chat, and the guide would advise one file (inline scripts and styles); absolute u.kartka addresses cannot help,
  because the token in them changes.
- **Links between pages in chat.** In the chat frame a relative link (`<a href="page2.html">`) is not external, so rt
  lets the frame navigate to it on u.kartka. u.kartka answers with `frame-ancestors https://kartka.example.com`, so the
  browser refuses to show it inside the card (the host's `frame-src` may block it first). Pages that move between
  their own HTML files work only by link and after "Open in browser"; single-page apps are not affected.
- **Card tools are model-only.** `kartka_publish`, `kartka_edit` and `kartka_show` have `visibility: ["model"]` and
  name the viewer. The P6 card's tool had the default visibility. Whether every host mounts a card for a model-only
  tool is not checked. If one does not, drop `visibility` from these three tools (the default, model and app); the
  viewer never calls them.
- **Messages from the child frame to the host.** The page's frame can `postMessage` to `top`, the host. If a host took
  such a message as the card's own, the page could send any MCP Apps request. Tool visibility would gate only
  `tools/call`: `viewer_open` would be reachable with a `ref` of the page's choice, so as the Access member it could
  get a session for another artifact of that member, at the owner level. The host requests are not tools and no
  visibility gates them: `ui/message` (a user turn in the chat, where the model has the member's kartka tools; Duet
  refused it, the regular chat was not tried), `ui/update-model-context`, `ui/open-link` and
  `ui/request-display-mode`. The viewer's own requests are safe from a stray answer: their ids are random (9.7 step
  1). Neither host check (message source and visibility) is verified (P6 open items). The source check is a blocking
  probe item before the card is used on web, Desktop or iOS (`docs/DEV.md` 6).
- **Display modes and size on other hosts.** On Android the `fullscreen` request from a click was granted (P6). Web
  and Desktop open a side panel, which "isn't available in every organization or conversation"; there the button
  falls back to the browser (9.7). How other hosts treat `size-changed` above their own cap is not checked; the card
  never asks for more than 500 px.
- **Many cards.** Every card tool call in Claude adds a live card with its own socket (11). Hosts unload cards far
  out of view; how many stay mounted at once is not known.
- **Reading the log.** Analytics Engine is read through the `analytics` binding (`ANALYTICS_SQL`) without an API
  token. The binding has no local implementation, so the tests put in a fake. Verified live (P7, 2026-12-21): the
  service rejects a query without a lower time bound, and accepts bounds only as ISO strings with a time zone.
- **Data size.** A document up to 256 KB, a snapshot up to 512 KB, collections up to a few thousand documents. For
  more, the page needs pages in the API. MCP already reads in pages of up to 40 KiB with a cursor, so the agent can
  read any collection to the end, but in many calls.
- **Paging with `orderBy` over long values.** If a page keeps changing documents with
  the same sort-value prefix longer than 128 characters, and the agent pages one document at a time, the boundary
  can fall on the just-changed document each time, and the read does not advance. To get stuck, the boundary must
  change between every two calls. Then a larger `limit` or a read without `orderBy` helps.
- **Long responses in claude.ai.** The 40 KiB limit comes from the
  Claude Code documentation. How claude.ai shows a response of this size to the model is not verified; verify at
  P1 together with the connection.
- **Data leak through frame navigation.** The shell's `frame-src` may close it; otherwise it remains
  (section 10.2, P3).
- **One key `K_link`.** If it leaks, anyone can forge any link and any owner token (4.2, 4.4). The key
  lives only in the Worker secrets; replacing the key revokes them all at once.
- **Edge cache after deletion.** The Cache API is separate in each data center; `cache.delete` clears only its own.
  A deleted or replaced file is still served for up to an hour, where it already was in the cache, to those who
  have a content token for its `rev` (4.3): only those who already had a token for a replaced `rev` see it. What
  remains: (1) after an artifact is deleted, the tokens of the current `rev` are still valid (up to 24 hours), so
  the cache serves files for up to an hour to those who already had them; (2) if the background deletion of the old
  `rev` from R2 failed, the holder of the old token reads it until the token expires (24 hours), and the object
  itself stays in R2 until the artifact is deleted.
- **Write replay window (5.4, 7).** A document keeps the marks of the last 8 clients that changed it; tabs and
  agents (MCP `writeId`) share this window. What remains:
  1. A write that only deletes a missing document leaves no mark. If its `ack` got lost, and someone meanwhile
     created this document (for example, `kv/<key>` from `kartka.use("storage")`), the replay deletes the new document.
     The fix would cost a row for each such delete; the owner did not take it (Q61).
  2. A rejected write whose `ack` got lost, after which the same client successfully changed the same document,
     gets `replayed` on replay: the state is correct, but the page sees success. For conditional writes, the shell
     does not allow this (5.4); for `update` after another client's delete or after `rate_limited`, it allows it.
  3. If 8 other clients changed the document between the write and the replay (on a busy document, in seconds), the
     replay is not recognized. Then `ifVersion` remains: operations with it give `conflict`, and a repeated create
     after a delete applies again.
  4. An agent that lost count of `n` and started again gets `replayed` instead of a write, if its `n` is equal to
     the mark on the document; `guide` then tells it to take a new client.
  5. Agent matching is exact, so parallel writes do not get mixed up, but a replay after the same agent changed the
     same document again is not recognized: `ifVersion` remains, and a repeated create after the agent's own
     delete applies again. `guide` tells the agent to retry before the next write to the same documents.
     The owner accepted this cost (Q63).
- **Members by email (4.6).** (1) A removed member can still read the HTML and files of the current `rev` for up to
  24 hours with the content token of an open page (as after a link is revoked, 4.3). (2) Publication reads the
  member list before it updates their `Space`; a `member_remove` between these steps can put the row back into the
  `Space` of the removed member. This gives no access (`not_found`), and a repeated `member_remove` removes the row.
  (3) An email with a typo, or outside the Access rule, opens nothing, but it creates a `Space` DO for this email (a
  few rows); `member_remove` clears it. An email alias (another IdP domain) does not match the row: such a person
  gets 404 on `/open`.
- **Uploads.** The daily ceiling is 1 GB and 10,000 files, and each file is 1 row of the row ceiling (10.2 item 8).
  What remains: (1) files live until the artifact is deleted, so a broken page leaves up to 30 GB in 30 days (~$0.45
  per month of R2 storage); (2) a file costs 1 Class A ($4.50 per million): for the full file ceiling, ~$0.05 per
  day (~$1.35 per 30 days).
- **Row budget after eviction.** If the DO is evicted without socket close events, unsaved rows may not be
  counted: up to 999 in total (a write once per 1,000), that is, up to 0.1% of the ceiling.
- **Signed images: choosing which to load (CamoLeak).** A page that someone tricked its author's agent into
  publishing can carry many signed image URLs, one per letter say, and load a chosen sequence of them to leak data
  to the owner of those URLs one choice at a time. The CamoLeak report (2025) did this through GitHub's Camo. The
  edge cache blunts it only partly: the first load of each URL in each data centre still reaches the site, and the
  order of loads is not hidden. Accepted (Q77); the 500-URL cap and the fixed list at publish are the only limits.
  Neither this nor the next risk is a reason for a per-artifact switch.
- **WebRTC.** Browsers today do not let CSP block `RTCPeerConnection`, so a page can reach a STUN or TURN server of
  its choice and carry data out that way, proxy or not. Accepted; the same holds for every frame with scripts.
- **The proxy as a fetcher.** Signed URLs are public: anyone who reads a page's source can call the proxy for those
  exact URLs, from anywhere, as often as the cache lets them. They gain nothing the page does not show. The host
  rules stop names that point inside a network by spelling; a public name that resolves to a private address still
  goes out through Cloudflare, which does not reach private networks. Signed URLs never expire; rotating `K_IMAGE`
  is the revocation (DEV 4).
- **Images that do not load.** A URL built at run time, an image in a CDN stylesheet, a `fetch()` of an image, a URL
  past the 500th, and every version published before the proxy stay blocked by CSP, as before. A site that blocks
  Cloudflare's addresses or needs cookies shows no image. The original going away breaks the image once the edge
  copy expires (Q77).
- **Agent uploads from a sandbox.** The upload needs the sandbox to reach the shell host; Duet and Claude settings
  have an allowed-domains list, so the person must add it once (9.8 step 4). Whether every sandbox lets a 25 MB PUT
  through is not checked (DEV 6).
- **Cleaner coverage.** The media cleaner knows the common still and video formats. A rare one is refused, not
  stored raw, so the risk is a refusal the person does not expect, not a leak. PNG, WebP and GIF are cleaned by
  allowlist, so a metadata chunk with a name nobody listed is dropped, not kept. Audio, PDF and documents keep
  their metadata (author fields, for example), as decision 56 says; an M4A with an audio major brand keeps any
  `©xyz`. An `ftyp` file of an unknown brand is walked like an MP4 on every path, or refused (9.8).
- **Media published before the cleaner.** Files published before this change were stored as sent. A kept one is
  cleaned on the artifact's next `kartka_publish` with `keep` or `kartka_edit` (9.3 step 4); an artifact that is
  never changed again keeps them, and so do people's uploads from before the change (they are not versioned). A
  one-off re-clean would read each object; none is planned. A `data:image` photo inside a kept or edited text file
  is not checked either: only new text files and the `new` text of edits are (9.3 step 2). A file sent again whole
  with `kartka_publish` is checked, and then refused until the photo is uploaded as a file.
- **Hold budget.** One isolate holds at most 58 MB of upload bodies, cleaned copies and large MCP bodies (3.1).
  Parallel large requests to one isolate wait, and after 20 s get 503 with `Retry-After`. The page's upload then
  fails with `offline`, as for a 502. `curl` prints the reason. An MCP client gets a JSON-RPC error. Cloudflare
  spreads requests over isolates, so this is rare. A 16 MiB MCP body takes 48 MiB, and one 25 MB upload takes
  50 MB. So the two never run at the same time in one isolate.
- **The shell and MCP on one host.** The shell page now shares an origin with `/mcp` and `/open/*`. The Access cookie
  is `HttpOnly` and has the paths of the application, so shell scripts cannot read it and other shell paths never
  get it (4.10). `/mcp` refuses a browser request from the shell origin itself and from `null` (3.1). Agent HTML
  stays on `u.kartka`, so it gets neither the cookie nor link tokens (Q94).
- **Custom domains on deploy.** A deploy detaches every custom domain of the Worker that is missing from `routes`.
  A non-interactive `wrangler deploy` takes a custom domain from another Worker at once (probe 2026-12-22).
  `pnpm release` checks the owner of each host first. It refuses a host of another Worker without `--take-over`, and
  a host it would detach without `--detach` (DEV 5).
- **What the cleaner does not reach.** GPS telemetry tracks inside the media data (GoPro GPMF, CAMM, Apple timed
  metadata) and vendor blocks (Canon `uuid` CMT, Nikon `NCDT`) stay. Dropping JPEG data after the first image and
  the MPF segment also removes Ultra HDR gain maps and the video of motion photos: the photo stays, the extra goes.
- **Orientation of PNG and WebP.** Since Q83, PNG and WebP keep the orientation like JPEG (9.8). Some files still
  lose it: a PNG whose `eXIf` comes after `IDAT`, a simple WebP without VP8X, and a file whose orientation is only
  in a second Exif or in XMP. Viewers differ too. As tested on 2026-12-22 (16 item 43), Apple ImageIO reads it in
  both formats; Chrome 158 applies it to a PNG but ignores it in a WebP, before cleaning and after.
- **The proxy's fetches name the zone.** Cloudflare may add `CF-Worker: <zone>` to a Worker's outgoing requests, so
  image sites may learn the deployment's zone. Not checked (DEV 6).

---

## 16. Clarifications to DECISIONS.md and change history

Confirmed by the owner and moved to DECISIONS.md:

1. **Decision 15 (Q46).** Link tokens are an HMAC of the link id instead of a stored SHA-256. The server does not
   store link secrets and can show a link again. Risk: one key `K_link`.
2. **Decision 4 (Q45).** Access service tokens are not part of v1: they have no email, and there are several owners.
   Add them later with a `client_id → email` map.
3. **Decision 7 (Q44).** TypeScript 7.1 everywhere in our code, including the shell and `rt`. The browser gets JS from
   the compiler. Agent pages are JS with `kartka.d.ts` types.
4. **Decisions 5–6.** Two Workers (`kartka-shell` with the shell, `kartka-core` with the rest), because assets cannot
   be limited to a host. P4 checks this. Replaced by one Worker in version 1.9: P4 showed that a host gate with
   `run_worker_first` limits them (item 45).
5. **Decision 26.** `data.json` is read-only. Writing is possible through MCP or from the page.

New, with no change to decisions:

6. The owner opens an artifact in the browser through `mcp.kartka.example.com/open/<id>` (Zero Trust sign-in) and gets
   a short-lived owner token (4.4). Since version 1.9 the address is `kartka.example.com/open/<id>` (item 45).

Confirmed after research E:

7. **Decision 13 (Q47).** Chat mode is option A (9.7): one viewer window, the HTML in a sandboxed child frame, live
   changes directly through WebSocket. If Claude blocks our domain: a card with an "Open" button. We build it in M4
   after P6.

Technical clarification with no change to the substance of decision 15:

8. **Decision 15, kind tags in the MAC.** The MAC message of each token starts with the kind letter (`l`, `o`, `i`,
   `c`, `v`; table in 4.2), and the same `K_link` signs invites. Without the tag, a MAC of one kind could pass as
   another kind under the shared key (links and invites have the same shape). No links were issued yet, so there are
   no old tokens that this change breaks. Later, kind `i` was removed together with invites (item 17), and `v` was
   postponed to M4 (item 15).

During module integration (2026-12-20). Decisions do not change; the sections above already describe the result
(item 25):

9. **What the code does differently from version 1, and why.**
   - `rev` in the R2 key and in the `u.kartka` address (3.3, 8, 9.1, 9.3). A new revision for each publication: the
     cache by `rev` never goes stale, `u.kartka` builds the R2 key directly from the address (no DO and no
     `current.json`), and a publication retried after a failure cannot overwrite live files.
   - `reset` by `seq_floor`, not by `purged_at` (5.1, 5.2): it does not depend on the clock; `seq` does not go back.
   - The `idem` table (5.2): idempotent agent writes. Later removed: agent replay is `writeId` (item 16).
   - The `sub`/`docs` messages, the `rev`, `ctExp`, `omitted` fields, close codes, `ping`/`pong` (5.4).
   - The query listener in `rt.js` takes the whole collection and filters it itself with the shared code
     `packages/proto/src/query.ts` (5.4); the test `apps/core/test/query-parity.test.ts` compares it with the DO.
     Later the shell runs the query and sends only the result (item 23).
   - The page's `localStorage` in the `local` map and a mirror in `window.name` (6).
   - The same 404 on `u.kartka` for any error, 405 for other methods (8): `u.kartka` does not reveal what exists.
   - SVG is always `attachment`; uploaded SVG and HTML are `application/octet-stream` (9.5, 10.1).
   - Extra `u.kartka` headers: `ETag`, `Cache-Control` by the token lifetime, the file name in `attachment` (10.1).
   - Publication limits 2 MB / 10 MB / 100 files, MCP body up to 16 MiB, `Origin` on `/mcp` only Claude (3.1, 7).
   - A link in `ref` acts at the link level for a member too; owner tools ignore the link token (4.5).
   - Fallback JPEG/PNG photo encoding where there is no WebP encoder (9.5).
   - The log is read through the Analytics SQL binding, with no API token (13 P7, 15).

After the review of protocol, security and costs (2026-12-20). Decisions do not change; the sections above already
describe the result:

10. **What changed and why.**
    - `wid` in `write`, `replayed` in `ack`, the `docs.w` column (5.2, 5.4): a replay after a lost `ack` does not
      revive what was deleted and does not erase the fields of others. No separate row per write (decision 3).
    - `flush`/`flushed` in the bridge and draining of the old port (5.4): a frame reload does not lose changes from
      the 300 ms window. Later `flush`/`flushed` were removed: the page does not hold changes (item 23).
    - Read pages and the change feed by `seq` with `left` (5.4, 7, 8): answers fit within the 32 MiB RPC limit, and
      `since` with `limit`/`where` no longer loses changes.
    - Link expiry on broadcast, limits on `hello`/`sub`/`ct_req`/ops, the daily row budget (5.4, 10.2 item 8).
    - `requireIfVersion` acts only on the first operation on each path (7): `set` and `update` of a new document in
      one write work.
    - Uploads: first the DO, then R2 as a stream (9.5). The edge cache is 1 hour (3.4). The secret check covers all
      files except media, even those passed as base64 (7).
    - `purging` and `gone` in `meta` (9.6): a restore does not revive a half-erased artifact, and an erased DO does
      not create tables again.
    - `data` is the last column of `docs` (5.2). There is no secondary index by `seq` (decision 3).

After owner decisions Q53–Q55 (2026-12-21). The decisions are recorded in DECISIONS.md (32–34); the sections above
already describe the result:

11. **What changed and why.**
    - **The content token is bound to `rev` (Q55; 1, 3.4, 4.2, 4.3, 5.4, 8, 9.5, 15).** Before, any valid token read
      any `rev` that was still in R2 or in the cache. So a new publication did not hide from people with a fresh
      token what the agent showed by mistake. Now the MAC signs `c|id|rev|exp`, and `rev` comes from the address.
      - The token still has two fields: the shell and `tokenShape` tell tokens apart by the number of fields.
      - People's files got `rev` in the address (`/<id>/<ct>/<rev>/_f/<fileId>`). So one token kind and one check
        apply to all of `u.kartka`. People's files have no versions: the cache key is `fileId`, and a token of any
        `rev` reads them.
      - `reload` carries a token for the new `rev`, because `ct_req` is limited to once per minute. `ct` carries
        `rev`.
      - `commitVersion` signs the token before the write, checks everything again after signing, and then writes,
        keeps the token in memory and sends `reload` in one synchronous step. `welcome` and `ct` that were being
        signed while the publication ran take this token (`tokenFor`). So a `rev` never goes with a token of another
        `rev`, and `reload` messages go in publication order. There are no retries.
      - The shell keeps the token and `rev` as one value. A `ct` answer changes the frame only if its token has less
        than an hour left, so a `ct` after `reload` does not reload the frame a second time.
      - The edge cache lifetime stayed at 1 hour: it limits how long those who already had a token see an old `rev`.
    - **The page write ceiling is 1,000,000 rows per artifact per UTC day (Q53; 10.2 item 8, 11, 15).** The counting
      is the same. The counter is written once per 1,000 rows instead of 100: the precision needed is relative to the
      ceiling, so 0.1% of the ceiling. So the counter costs 0.1% of page rows, and an eviction without close events
      loses up to 999 rows (0.1% of the ceiling).
    - **Agent writes through MCP do not count toward the ceiling (Q54; 10.2 item 8).** It was so before too. Now
      `guide` (section "Data model") and the description of the `rate_limited` error in `kartka.d.ts` say this.
    - **Deletion from the trash heals itself (9.6, 11, 15).** Before, if the alarm failed 6 times, the artifact stayed
      in the trash with R2 partly deleted and needed a manual restart. Now, before the first delete, the alarm sets
      itself again for +1 hour and does not throw an error. The hour is longer than the alarm time limit (15
      minutes), so attempts do not overlap. There is no new timer: it is the same single alarm per deleted artifact.

After owner decision Q52 (2026-12-21). The decision is recorded in DECISIONS.md (35); the sections above already
describe the result:

12. **MCP is cheap in model tokens (Q52; 6, 7, 9.4, 9.7, 11, 15).** Measured by the test
    `apps/core/test/mcp-budget.test.ts` (bytes of text that the model reads):

    | What | Before | Now |
    |---|---|---|
    | List of 17 tools | 14,060 B | 10,614 B |
    | `guide()` | 19,762 B of text, 40,329 B together with `structuredContent` | 5,233 B |
    | `data_query`, first page | up to 2 MB (test: 420,676 B) | up to 40 KiB (test: 36,531 B) |
    | Feed of one write of 50 large documents | 3,003,575 B | 3,259 B (stubs) |
    | `data_get` of a 256 KB document | 260,124 B | 40,949 B (chunk) |
    | `kartka_read` of 2 MB HTML / 1.4 MB binary | 2,254,321 / 1,866,969 B | 40,949 / 40,949 B (chunks) |
    | `kartka_list` 301 / `link_list` 150 / `files_list` 300 / `link_log` 1000 | 169,987 / 51,291 / 218,365 / 240,032 B | up to 36,808 B (pages) |
    | `conflict` error with a 256 KB document | 260,210 B | 204 B (stub) |

    - **One copy of the answer.** No tool has an `outputSchema`, so `structuredContent` gave the model nothing; it
      only duplicated the text. Now only `content`, one text block. M4 planned to bring them back for the viewer;
      later it did not (item 32).
    - **`guide` is plain text.** The JSON wrapper escaped every quote and line break. Without `topic` it gives the
      base: what kartka is, how to publish and share, the page runtime with an example, CSP rules with the exact
      policy, limits. The full `kartka.d.ts` (~13 KB) and details for the agent are the topics `api`, `data`, `tools`.
      The `all` topic was removed.
    - **One limit per answer: `MCP_RESULT_MAX_BYTES` = 40 KiB of text.** Claude Code warns after 10k tokens,
      and it moves an answer over 25k tokens or 50,000 characters out of the conversation into a file
      (code.claude.com, MCP output limits). 40 KiB of JSON is about 10k tokens. Errors are up to 10,000
      bytes: from an error over ~11,000 characters, Claude Code keeps only the start and the end. The 2 MB page
      stayed for `data.json` and RPC.
    - **No byte is lost.** Every read pages to the end (section 7): a keyset cursor for `data_query` in all modes
      (before, there was no cursor with `orderBy`), stubs and `data_get` in chunks for large documents, the feed
      cuts also inside a write, `kartka_read` and `data_get` take `offset`/`limit` in characters, cursors for all
      lists. The test goes through all pages and compares them with the source.
    - **What changed in the API.** `data_query`: `cursor` replaced `after` and `more`; `seq` only on the last page;
      `reset` only when `true`. `kartka_read`: a JSON header line and text instead of the `text`/`base64` fields.
      `data_write`: `versions` instead of `results`. `link_log`: `limit` is now the page size. Lists: `cursor`.
    - **Short descriptions** (the longest is `data_query`, 163 characters instead of 504) and schemas without
      `$schema`, safe-integer bounds and string length bounds. `title`, annotations and `_meta` stayed.
    - **Store.** A new `page` method for MCP (contract in `contracts.ts`): cursors, stubs, cuts inside a write, keys
      apart from bodies. `query`/`readAll` for `data.json` and `sub` did not change.
    - **Log.** The AE query sorts by time and by all columns and takes `before` and `OFFSET`
      (developers.cloudflare.com, Analytics Engine SQL reference: `ORDER BY` of several expressions and `OFFSET`).

After the architecture review (2026-12-21, two reviewers: server and client). Decisions do not change; the sections
above already describe the result:

13. **What changed and why.**
    - **Write replay: a client mark in the row (5.2, 5.4, 15).** Before, a document remembered the last 8 `wid` of
      all clients. A co-author who types filled them in ~2.5 s, and a replay after a reconnect (seconds or minutes:
      backoff up to 30 s, a hidden tab) was applied again and silently erased the changes of others: `set` erased all
      of them, `update` of the same field erased the newer value, `delete` erased a re-created document. Now `wid` =
      `<client>.<n>`, `n` grows in send order, and the document keeps the largest `n` of each of the 8 clients that
      wrote it last. A write is a replay if at least one of its documents has the mark of its client ≥ `n`. This
      relies on the order that the shell and the DO already keep (replays in `rid` order, `ack` removes the write
      from the queue, `write` is processed synchronously). No DO memory and no new rows; it survives eviction. The
      option "mark in DO memory, and after eviction an id in the row" was rejected: after eviction it again has a
      window of 8 writes, and that is exactly when replays are most likely.
    - **A write after a conditional write waits for its `ack` (5.4).** The mark makes a replay of a rejected write
      "applied" if the same client changed the same document after it. For `ifVersion` this would mean success
      instead of `conflict`, so the shell sends nothing that touches such a document while a conditional write has
      no answer. This costs one round trip, only after conditional writes.
    - **`hello` first (5.4, 10.2 item 8).** The DO promised that `hello` is the first message but did not require
      it: a raw socket with a leaked link read collections through `sub`, wrote and received `changes`, and the
      opens log (decision 21) did not see it. Now any other message before `hello` closes the socket with 4400, and
      broadcasts skip such sockets. The open event stayed on `hello`: with this rule every served socket is in the
      log.
    - **Shell pacing (5.4).** A budget of 16 writes per sliding second against the fixed DO window of 20 closed the
      socket already at a latency difference of a few milliseconds. `sub` had no pacing, and the shell treats
      `rate_limited` on `sub` as final. Now `write` and `sub` go through one `Pacer` with half of each DO limit,
      derived from the same proto constants; a test models DO windows with latencies up to a second. Later: pacing
      by answers with the full limit (item 23).
    - **Bridge.** `files.url` was removed (dead: `rt` builds the address itself); `files.upload` returns only `id`,
      and `rt` builds the address, so there is one file address rule (9.5). The `window.name` prefix
      (`LOCAL_NAME_PREFIX`) is in `packages/proto/src/bridge.ts`, not in two copies that "must match".
    - **Log.** The AE query no longer takes `_sample_interval`: `link_log` shows events, not counters. An open event
      is a connection: each reconnect writes one more (it was so before too). Recording only the first open of a tab
      (`hello` without `since`) is not possible: a raw client would bypass the log by sending `since`. The `logOpen`
      parameter was renamed to `subjectId`.
    - **`kartka_list` is not a snapshot (7)**, and **P3 checks `link.open` in Safari (13)**.
    - **Open** (15, report): deleting a missing document leaves no mark; the daily upload ceiling (closed in
      item 20); two paging implementations in store (`query`/`readAll` against `page`; closed in item 21); batching
      of writes in `rt`, not in the shell, and query listeners on the whole collection; the local map is saved whole
      (two tabs of one page on one device overwrite each other's keys, and `localStorage` too; these three are
      closed in item 23); `update` rules in three copies (closed in items 23–24); `idem` next to the marks (closed
      in item 16).

After owner decisions Q56–Q59 (2026-12-21). The decisions are recorded in DECISIONS.md (36–39). The section text was
changed directly, without marks; here is what and why:

14. **`worker-configuration.d.ts` is not committed (Q57.3; 12).** 2026-12-21. `wrangler types` generates the file
    (~650 KB for each Worker) from `wrangler.jsonc`, so each wrangler update or config change gave a large diff.
    Now it is in `.gitignore`, and the `typecheck` of each Worker first runs `pnpm types`: a fresh clone checks
    types without a manual step. Tests do not read the file (esbuild strips types), and neither do `wrangler dev`
    and `deploy`.
15. **No view sessions until M4 (Q57.1; 1, 4.2, 5.4, 9.5, 9.7).** 2026-12-21. Kind `v`, `mintViewToken`,
    `verifyViewToken` and the secret `K_VIEW` were removed: nobody issued them, and each key is one more secret in
    two Workers and one more branch in the check of each socket. The socket, `data.json` and uploads accept link and
    owner tokens. M4 will bring back kind `v`, the key and the `Origin` check together with `viewer_open` (plan in
    9.7). Later, Q68 dropped the `Origin` check (item 31), and M4 brought back kind `v` and the key (item 32).
16. **A `data_write` replay is `writeId` in `docs.w` (Q59, Q57.2; 5.2, 5.4, 7, 11, 15).** 2026-12-21. Before,
    `idempotencyKey` kept the answer in the `idem` table for 24 hours: +1 row for each such write and a second
    replay scheme next to the socket marks. Now the MCP `writeId` = `<client>.<n>` goes into the same store option
    `writeId` as the socket `wid`. The DO adds the writer's prefix to the client (`@m<mid>:` or `@l<linkId>:`), so
    agents, members and tabs do not mix up marks. Extra rows: 0; the `idem` table was removed from the v1 schema in
    place (nothing is deployed). A replay answers `replayed: true` with the current `versions` and does not broadcast
    changes.
    - The agent rule is different: not a new random key for each write, but one client per conversation and an `n`
      that grows by 1. The mark is the largest `n` of the client on the document, so the agent sends writes with
      `writeId` one at a time.
    - The client is at least 8 characters (`MCP_WRITE_CLIENT_MIN`): agents tend to take `1` or `w1` and repeat them,
      and a replay of the same client with a smaller `n` is silently skipped.
    - The tool list is 10,739 B (was 10,614): the `writeId` description and two member tools instead of two invite
      tools.
17. **Members by email, no invites (Q56, Q58; 1, 3.1, 4.1, 4.2, 4.5, 4.6, 5.2, 7, 8, 11, 14, 15).** 2026-12-21.
    Decision 36 replaced decision 19 (invite links). The author adds an editor with `member_add(ref, email)` and
    removes one with `member_remove`; an editor leaves by passing their own email; the author cannot be removed;
    `link_list` shows members. Removed: the `invites` table, the invite token (kind `i`), the `/invite/...` page on
    `mcp.kartka`, `invite_create`/`invite_accept` and `getMemberByMid`. Why: an invite is one more token, page, table
    and secret pattern, and Access already decides who can sign in; the author knows the co-author's email.
    - Removal deletes the row and closes the member's sockets in one synchronous step, so after it the DO serves no
      request from this member. Then it removes the row in their `Space`; if the call failed, a retry fixes it (and
      an editor who already left can retry with their own email).
    - Up to 20 members (`MEMBERS_MAX`, `too_large`): each publication writes a `Space` row for each of them, and
      `link_list` carries them on the first page.
    - Known limits: 15 ("Members by email").

After the server review and decision Q60 (2026-12-21). Decision Q60 is recorded in DECISIONS.md (40). The section
text was changed directly, without marks; here is what and why:

18. **The open event: when the DO accepts the socket (5.4, 9.1, 10.2 item 8).** 2026-12-21. Before, `hello` wrote
    it: a socket that opened and stayed silent was not in the log, although the DO had already checked the link and
    held the connection. Now the event is written next to `acceptWebSocket`, one per accepted socket; `link_log`
    counts opened sockets, each reconnect too. A DO refusal (revoked link) writes no events. The "`hello` first" rule
    stayed: before it the DO gives nothing, and broadcasts skip such a socket. `country` no longer lives in the socket
    attachment.
19. **Write replay: the `wid` grammar and exact match for agents (5.2, 5.4, 7, 15).** 2026-12-21.
    - The `wid` grammar is one, in `packages/proto/src/ws.ts` (`WRITE_ID_RE`, `WRITE_ID_MAX`), not in `guards.ts`
      and `data.ts`. `n` has no leading zeros: `a.01` and `a.1` would be two spellings of one mark.
    - An agent mark matches only the same `n` (`exact` in `StoreWriteMark`). Before, "≥" applied, as for a tab, so a
      parallel agent write with a smaller `n` (agents send calls in parallel and out of order) silently became a
      "replay" and was lost. The tab stayed on "≥": the shell sends writes strictly in order, and an old replay after
      a newer write must be recognized. The cost of exact match: a replay after the same agent changed the same
      document again is not recognized (`ifVersion` stays; 15). The Q59 rule in `guide` ("writes one at a time") was
      removed: now it is "retry before the next write to the same documents".
    - Tests: 100 writes of another client between a write and its replay, frames of the old and the new socket
      mixed, an MCP replay (and a create after a delete by someone else), replays without new rows.
20. **Daily upload ceiling (Q60; 5.2, 8, 10.2 item 8, 11, 15).** 2026-12-21. 1 GB per artifact per UTC day
    (`UPLOAD_BYTES_PER_DAY_MAX`), and each file is 1 row of `ROWS_PER_DAY_MAX`. The same budget as for page rows
    (`loadBudget`), but bytes and files have no counter of their own: the DO counts them from the `files` rows of
    this day with one `SELECT` per wake-up. The option "bytes in `meta`, like `page_rows`" was rejected: an upload
    goes by RPC without a socket, so the remainder before the write to `meta` would be lost at each DO sleep, and
    `files` is exact anyway and already written. `forgetFile` gives back its share. The refusal is `rate_limited`
    (HTTP 429) before the write to R2. MCP does not upload people's files. The `rate_limited` text and `FileStore` in
    `kartka.d.ts` (`page-api.ts`) mention the ceiling since item 24.
21. **One paging in store (5.4, 7, 8).** 2026-12-21. Before, `query`/`readAll` (for `data.json` and `sub`) and
    `page` (for MCP) were two implementations with different cut rules. Now there is one:
    `Store.page(query | null, …)`, where `null` is the whole artifact by path. The surfaces differ only in the bound
    (`data.json` ~2 MB, `sub` 512 KB, MCP 40 KiB) and in how they carry `next`; `whole: true` (for `data.json` and
    `sub`) makes no stubs. The page bodies come with one query, and rows are read as a stream up to the cut, so
    memory holds only the page. The wire of `sub` and of the full `data.json` read did not change. The `data.json`
    feed changed: it cuts anywhere, like MCP, and then asks for `since` (the `seq` of the body) together with
    `after`; before, `since` and `after` together were `invalid`, and a write larger than a page came whole, over the
    bound. A body with `reset: true` is a full read, and it continues only with `after`: with `since` it would be a
    feed cursor from the current `seq`, and the rest of the full read would be lost.
22. **`kartka_read` of a binary file: only the header (7).** 2026-12-21. Before, it gave base64 in chunks of ~30 KB:
    the model does nothing with them, and an image of a few MB takes hundreds of calls. Now the header has `type`,
    `size`, `binary: true` and the manifest on the first chunk, and R2 is not read.
23. **The shell holds all writes; pacing by answers; the query and the local map in the shell
    (5.4, 6, 10.2 item 8).** 2026-12-21.
    - **Batching is in the shell.** Before, `rt` held writes for 300 ms, and to not lose them on a frame change, the
      shell asked for `flush`/`flushed` with a 500 ms fallback time, the old port lived 2 s more, and `rt` sent
      everything on `pagehide`. A page closed within those 300 ms lost writes, and the fallback times were guesses.
      Now `rt` hands over each write at once, and the shell queue coalesces them. The coalescing rules (`coalesce`,
      `mergePatch`, `applyOp`) are one set, in `packages/proto/src/query.ts`. Removed: `flush`/`flushed`,
      `FLUSH_TIMEOUT_MS`, `DRAIN_MS`, the timers and `pagehide` in `rt`, and the write overlay in `rt`. The old port
      accepts writes with no time limit and does not close.
    - **`wid` = `<tab id>.<rid>`**, `rid` is given when the write is queued, and the queue is strictly in order, so
      the `rid` order is the order of the first send. Coalescing happens only with a write that was not sent yet.
    - **Pacing by answers (`AnswerPacer`).** Half of the limit per sliding second tolerated a latency spread of up to
      a second; a longer delay (a phone between towers) brought three or more seconds of the shell into one DO
      window, and the socket closed with 4429. Holding a slot until a second after the answer proves the bound under
      any latency (5.4) and uses the full limit. `rate_limited` on `sub` is no longer final: the shell asks for the
      collection again.
    - **The query listener gets only the result.** Before, each change brought the whole collection to the page,
      and `limit(n)` on a large collection cost the whole collection on each snapshot.
    - **Local map by keys.** `local.update {changes}` replaced `local.save {map}`: changes of keys (and of the fields
      of the `art:localStorage` key) that the shell applies over what is saved. Before, two tabs overwrote each
      other's keys. No 300 ms wait: the changes of one code step go in one message.
    - **Tests.** A model of DO windows with latencies up to 5 s; against a real DO: 30 writes of 5 ops and 25 `sub`
      at full pacing give no 4429 and no `rate_limited`, and 21 writes at once give 4429; 50 random pairs of writes
      and their coalesced result give the same document in store as `applyOp`; two tabs keep each other's keys.
    - **Open.** `RATE_WINDOW_MS` and `SOCKET_RATE` were in `bridge.ts`, and `rateOf` in the DO had its own 1000
      (closed in item 24). User activation for `link.open` is P3 (13).

Integration of the two reviews and cleanup of the document (2026-12-21). The section text was changed directly,
without marks; here is what and why:

24. **One definition for both sides of the socket (5.4, 10.2 item 8).** 2026-12-21. Server and client changed the
    code in parallel, so a few rules stayed in two places.
    - `RATE_WINDOW_MS`, `SOCKET_RATE` and `AnswerPacer` were moved from `bridge.ts` to `packages/proto/src/ws.ts`.
      `rateOf` and the limit checks in the DO take the same `RATE_WINDOW_MS` and `SOCKET_RATE` as the shell pacing,
      not their own `1000`: a change of the window or the limit is now one change for both. `bridge.ts` is again
      only about the bridge.
    - The tab id for `wid` is `newWriteClient` in `ws.ts`, next to `WRITE_ID_RE`. The shell and the tests take it
      from there, not from a copy.
    - Store merges `update` with the same `mergePatch` (`packages/proto/src/query.ts`) as the shell; its own copy of
      the rules was removed. Before the merge, store still refuses a `__proto__` key or `undefined` with `invalid`.
      The `update` rules are now in one copy.
    - `kartka.d.ts`: `rate_limited` and `FileStore` mention the daily upload ceiling (1 GB). The comments in `data.ts`
      about pacing and coalescing describe the shell, not `rt`.
    - e2e against real DOs. After a drop, a tab sends an unconfirmed write with the same `wid`
      (`<newWriteClient>.<rid>`) on a new socket and gets `replayed` with the current versions; a late frame of the
      old socket with a smaller `n` gets the same. No replay broadcasts anything. `sub`, `ct_req` or `write` before
      `hello`, and a second `hello`, close the socket with 4400; a write before `hello` is not applied, and a socket
      before `hello` gets nothing.
    - Open (report): a rejected `local.update` (over 64 KB together with the keys of another tab) leaves in `rt` and
      in `window.name` a value that the shell did not save; the keys of another tab are visible only after a reload.
25. **The "[changed …]" marks are written into the text (Q57.4; 0–15).** 2026-12-21. Version 1.4. Sections 0–15
    describe the current design, and items 9–13 stayed as history; the "to verify" marks stayed. Reason: the text
    with marks described the old and the new at the same time, and the reader had to combine them. The sentences
    that described the old state were rewritten like this:
    - 3.1: the JWT was checked by "jose or `ctx.access`" — only jose.
    - 3.4: file cache "30 days" — 1 hour; "HTML version" in the cache key — `rev`.
    - 4.3: content token "without `rev`" — with `rev`. 4.3 and 5.4: the `ct?` message — `ct_req`, as on the wire.
    - 4.5: a link acted at its own level only for someone who is not a member — now for everyone.
    - 5.1: `reset` by `purged_at` — by `seq_floor`.
    - 5.2: `w` as "8 ids of the last writes" — marks of 8 clients; `seq` after wake-up "`SELECT MAX(seq)`" —
      `max(MAX(docs.seq), seq_floor)`; the `meta` keys are listed in the schema.
    - 5.4: the message table has all wire fields; `ping` "every 30 s" — 50 s; 4400 is not only "garbage without
      `rid`", but also everything before `hello` and a second `hello`; replay "up to 8 changes" — 8 clients.
    - 6: the list of page errors is complete, with `rate_limited`.
    - 7: `kartka_show` and `viewer_open` stood in the table as existing — now separate, as the M4 plan; read pages "up
      to ~2 MB" — up to 40 KiB.
    - 9.5: the order "HMAC → R2 → DO" — the DO, then R2; `rt` gives the page the file address, the shell gives only
      `id`.
    - 10.2 item 8: "20 `write` per second" — the full list of limits; ceiling "20,000" — 1,000,000; counter "once per
      100" — once per 1,000 (the same in 11).
    - 15: "DO remembers the last 8 `wid`" — marks of 8 clients. Closed items: "Alarm retries" was removed
      (item 11), "Uploads outside the daily ceiling" describes only what remains (item 20).

After owner decisions Q61–Q63 (2026-12-21). The decisions are recorded in DECISIONS.md (37, 41, 42). The section
text was changed directly, without marks; here is what and why:

26. **Daily file ceiling (Q61; 10.2 item 8, 11, 15).** 2026-12-21. 10,000 uploaded files per artifact per UTC day
    (`UPLOAD_FILES_PER_DAY_MAX`), next to the 1 GB ceiling. Before, only the row ceiling limited the number of
    files, and a file costs 1 Class A, 4.5 times more than a row: a million small files per day cost ~$5. Now it is
    up to ~$0.05. The mechanism is the same as for bytes (item 20): `recordFile` takes the file count of the day from
    the budget, which reads the `files` rows, and answers `rate_limited` (HTTP 429) before the row and before the
    write to R2; `forgetFile` gives the slot back. There are no new rows or counters. The `rate_limited` text and
    `FileStore` in `kartka.d.ts` and the limits in `guide` mention the ceiling. The owner did not take the second
    option of Q61 (a 1-row mark for deleting a missing document): this limit stays in 15 ("Replay window", item 1).
    - Test: 9,999 `files` rows of this day and a DO eviction; the 10,000th file passes, the next one gets
      `rate_limited` with no row; `forgetFile` gives back one slot; a new day starts over.
27. **Strict order of page writes (Q62; 5.4).** 2026-12-21. Before, a write was coalesced with the last write of the
    same document in the queue, even if writes of other documents stood in the queue after that write. A page writes
    `t1`, `t2`, `t1`: the DO applied the coalesced `t1`, then `t2`, so the order between documents changed. Now a
    write is coalesced only with the last write of the queue (the same document, still waiting, `coalesce` allows
    it); otherwise it goes to the end of the queue. The DO applies writes in page order. Cost: writes that alternate
    between two documents (for example, a note and its `updatedAt` in another document on each key press) are no
    longer coalesced: a row and a `write` for each write, not a row per document per 300 ms. Consecutive writes to
    one document are coalesced, as before. `lastWriteTo` in `cache.ts` was removed: nothing needs it any more.
    - Tests: `t1`, `t2`, `t1` give three sends in `rid` order; `t1`, `t1`, `t1` give one, with an answer to each
      call; after a drop, the unconfirmed writes `t1`, `t2`, `t1`, `t2` go on the new socket in the same order with
      the same `wid`.
28. **Exact match of the agent `writeId` is confirmed (Q63; 7, 15).** 2026-12-21. The owner accepted the rule from
    item 19: an agent can send writes in parallel, and only `ifVersion` protects a replay after the same agent
    changed the same document again. The `guide` rule ("retry the write before you write to the same documents
    again") stays. The code did not change.

29. **Opens log: the lower time bound is always in SQL (P7; 7, 15).** 2026-12-21. After the first deploy, `link_log`
    always returned `internal`: the Analytics SQL service refuses a query without a lower time bound ("query must
    include a time range"). The binding does not pass the `time_range` field of the query (it sends only `query` and
    `params`), and the service does not accept `toDateTime()` in time bounds. Now the SQL always has
    `timestamp >= $since` (without `since`: 92 days ago, as long as AE keeps points) and `timestamp < $before` for
    paging; both parameters are ISO strings to the second with `Z`. Verified live.
30. **Temporary P6 probe, now removed (P6; 7, 13).** 2026-12-21. Developer reports said that Claude Duet shows MCP
    App cards but refuses `ui/message` on iOS (claude-ai-mcp #1408), and that since 2026-12-16 the normal claude.ai
    chat does not mount the views of custom connectors: calls arrive with `X-Anthropic-Client: Cowork` and no
    `resources/read` follows (#1168, #1377). To see this on our own connector before M4, a temporary probe was in
    the code in two versions (card v1, then card v2 with the WebSocket check) until Android answered P6:
    - A probe tool, visible to the model, with `_meta.ui.resourceUri` (and the legacy `ui/resourceUri`) set to
      the probe card resource (`probe-v2`).
    - The card resource (`text/html;profile=mcp-app`, CSP `connectDomains` = the shell host as `https://` and
      `wss://`: CSP3 does not let an `https:` source match a `wss:` URL; `prefersBorder`; no `ui.domain`). A
      self-contained card of about 17 KB that spoke the MCP Apps bridge (spec 2026-01-26) by hand. It showed the
      host info, context and capability keys, and had seven buttons: `ui/request-display-mode`, `ui/message`,
      `ui/open-link`, a `no-cors` fetch to the shell, a call to our own server, "WebSocket" (the echo below) and
      "WS (real route)": `wss://<shell host>/ws/<fake id>`, which must refuse.
    - `GET /ws-probe` on the shell Worker: a WebSocket echo with no auth, no DO and no secrets (its own probe
      subprotocol, one hello frame with the request `Origin`, one echo, closed within 10 s).
    - A report tool, app-only: the card stored one record per event in R2 under `probe/`. A request log in the
      MCP route stored whitelisted fields of `initialize`, `server/discover`, `resources/*` and probe calls
      (`X-Anthropic-Client`, User-Agent, Origin, protocol, `clientInfo`, capability and extension keys; no tokens,
      cookies or email) under the same prefix. A log tool, model-only, read them back.
    The results are in item 31. After P6 the probe was removed in one change: `probe.ts`, `ws-probe.ts`, their
    tests, the hook lines in `mcp.ts`, `tools.ts` and the shell `worker.ts`, and `/ws-probe` in `run_worker_first`.
    The tools/list cap is 11,000 bytes again.
    - Fact for M4, kept as two tests in `apps/shell/test/worker/worker.test.ts`: the real `/ws/<id>` route checks
      no `Origin`, neither in the Worker nor in the DO (the DO gets a fresh request without it). A request from
      `https://<hash>.claudemcpcontent.com` gets what any page gets: 401 with a bad token before any DO, and a
      forward to the DO with a valid one. Q68 keeps it so: M4 adds no `Origin` check (item 31).
    - Production served the probe until both Workers were deployed again: the core Worker the three probe tools,
      the shell Worker the unauthenticated echo at `/ws-probe`. The next deploy removed both, and an R2 lifecycle
      rule now deletes the `probe/` records in the deployment's bucket (item 35). The records held no tokens,
      cookies or emails.
31. **P6 results (Android) and decision Q68 (P6, Q68; 9.7, 13, 14, 15).** 2026-12-21. One Android phone, two apps,
    both with the card of item 30. The raw records (card v1, and card v2 with the WebSocket run) are kept
    privately and are not published.
    - Two separate apps show the card. Claude Duet: host `ClaudeAndroid` 1.261218.17. Its tool calls come with
      `X-Anthropic-Client: PersonalAgent` from `claude-code` 2.1.355-ccs, which does not declare
      `io.modelcontextprotocol/ui` there. The normal Claude chat: host `ClaudeAndroid` 1.261218.19. Its tool calls
      come with `X-Anthropic-Client: Cowork` from the same `claude-code` build, which declares the `ui` extension
      on this route.
    - In both apps, another client reads the card resource: `claude-ai`, with `X-Anthropic-Client: ClaudeAI`.
      The card's own `tools/call` come from it too. So the server must not send `_meta.ui` only to callers that
      declare the extension: the Duet caller does not declare it, and the card still shows.
    - Issue #1168 (the Cowork route does not mount the views of custom connectors) did not reproduce on Android.
      Web, desktop, iOS and incognito are not checked.
    - Host context: `platform` mobile, `displayMode` inline, `availableDisplayModes` inline and fullscreen, theme
      dark, the device locale, 76 style variables, fonts. Host capabilities: `openLinks`, `updateModelContext`,
      `message`, `serverTools`, `serverResources`, `logging`, `sandbox`, `downloadFile`. `sandbox.csp` lists both
      declared `connectDomains`.
    - Expand to fullscreen: granted in both apps. `ui/open-link`: works in both. A `tools/call` from the card to an
      app-only tool: works in both. `ui/message`: Duet refuses it each time (`isError`, no prompt; #1408 reports
      the same on iOS); the normal chat accepted it once, then refused repeats. The viewer does not need it (9.7).
    - A `no-cors` fetch to `https://kartka.example.com` works (133–852 ms). A WebSocket to `wss://kartka.example.com`,
      with both `https://` and `wss://` in `connectDomains`, opened in 468–745 ms; the echo round trip took
      72–193 ms; the close was clean (1000). There was no CSP violation in either app. The real `/ws/<id>` route
      is reachable and refused as expected: close 1006 after 0.3–0.8 s, no CSP violation.
    - The card ran at `https://<32 hex>.claudemcpcontent.com`, and the WebSocket echo saw the same value as the
      request `Origin`. With no `ui.domain`, the hash was different on each of the four mounts, two per app.
    - Owner decision Q68: the Worker checks no WebSocket `Origin`, and the viewer sets no `ui.domain`. A socket
      authenticates with an explicit token in the subprotocol and sends no cookies, so cross-site WebSocket
      hijacking does not apply; a client outside a browser can forge `Origin` anyway. This drops the exact `Origin`
      check and `ui.domain` that 9.7, 13, 15 and item 15 planned. The two tests in item 30 now pin the decision.
    - So the condition for M4 (14) holds on Android. Still open (15): web, desktop, iOS and incognito; how long a
      socket stays open; `resourceDomains` (CDN, fonts, `u.kartka`); the `srcdoc` child frame with `<base>`; calls
      from the child frame to `parent`/`top`; whether Claude rejects a call from the card to a model-only tool.

After owner decisions Q66, Q67 and Q69 (2026-12-21). The decisions are recorded in DECISIONS.md (43–46). The
section text was changed directly; here is what and why:

32. **M4 design: the kartka page as a live card in Claude (Q66, Q67, Q69; 0, 1, 3, 4.2, 4.5, 4.7, 5.4, 6, 7, 8, 9.5,
    9.7, 10, 11, 12, 14, 15).** 2026-12-21. P6 showed cards on Android (item 31), and the owner decided to build M4
    now (Q69). The split into two parallel modules is in `docs/MODULES.md`, section 10.
    - **When a card shows (Q66).** After every `kartka_publish` and `kartka_edit`, and on request through the new
      model-visible tool `kartka_show(ref)`. Their `_meta` names `ui://kartka/viewer-v1` (and the legacy
      `"ui/resourceUri"`). Before, 9.7 planned only `kartka_show`.
    - **View session (4.7).** Kind `v` and key `K_VIEW` came back (item 15 removed them until M4), as `vm<mid>` or
      `vl<linkId>`, 10 minutes, from the app-only tool `viewer_open`. The socket and uploads take it; data.json and
      `ref` never do (`verifyPathToken` and `verifySocketToken` in `tokens.ts`). The DO treats it as its link or
      member, so revocation and expiry close a card's socket like a tab's. Its open event has via `chat`.
    - **No `structuredContent`.** 7 and 9.7 planned to bring back `outputSchema` and `structuredContent` for the two
      new tools. Claude Code shows the model only `structuredContent` when it is there, so each tool still answers
      with one text block, and the viewer parses the JSON text (`packages/proto/src/viewer.ts`).
    - **Height (Q67).** Up to 500 px a page shows whole; a taller one shows its top 500 px with a fade and an "Open
      fully" button that asks for fullscreen. Nothing scrolls inline: rt reports the height (`ui.resize`, already in
      the bridge) and obeys the new `ui.scroll` notification. Reason: on mobile, vertical gestures in an inline card
      go to the conversation, and hosts cap and clip inline height.
    - **One origin was a false claim.** 9.7 said that all windows of a connector share one origin. P6 saw a new
      `claudemcpcontent.com` hash on each mount, with no `ui.domain`. The design does not depend on either: the
      viewer keeps nothing in browser storage and runs no foreign code in its own document.
    - **CORS (8).** u.kartka already answered `Access-Control-Allow-Origin: *`, so the viewer's plain `GET` of the page
      HTML needs nothing new. `/api/<id>/files` gets a preflight answer and `Access-Control-Allow-Origin: *` for the
      viewer's uploads. Both are guarded by an explicit token, and neither host sets cookies.
    - **Shared agent HTML rules.** The head-start insertion point and the agent CSP moved from `content.ts` to
      `packages/proto/src/html.ts` (`headStart`, `agentCsp`, `chatSrcdoc`), so u.kartka and the viewer use one copy;
      the u.kartka policy string did not change. The bridge port message got `base` and the bridge got `ui.scroll`.
    - **Contracts first.** The tokens, the K_VIEW plumbing (both Workers, tests, `.dev.vars.example`), the proto
      contracts and a placeholder `viewer.gen.ts` from the build went in before the modules started, so both
      compile against them.
33. **M4 built and joined (Q66, Q67; 7, 9.7, 10.1, 11).** 2026-12-21. Both modules of `docs/MODULES.md` 10 are in,
    and the build writes the real viewer into `viewer.gen.ts` (about 47 KB, under the 120 KB cap).
    - **Sizes.** tools/list is 11,729 B for 19 tools (was 10,739 B for 17); its cap in `mcp-budget.test.ts` went from
      11,000 B to 11,800 B, and a test keeps the cap at most 12,000 B. The `guide` base is 5,565 B (was 5,313 B):
      a card paragraph of at most 300 B, and two `kartka_show` lines in the `tools` topic. `viewer_open` is never named
      in the guide.
    - **Display modes.** The viewer declares `availableDisplayModes: ["inline", "fullscreen"]` in `ui/initialize`,
      not `{}` (9.7 step 1). The spec has a view declare its modes, and the P6 card that got fullscreen declared them.
    - **Reason lines.** 9.7 step 10 now lists the fallback card's lines that are not `bye` lines.
    - **Tests across both Workers.** The workerd end-to-end test runs the card's server side by hand: the card
      `_meta` in tools/list, `resources/read` with the built HTML and its CSP, `viewer_open` as the member and by a
      link, view sockets from a card origin, data both ways, an upload with the session, refused sessions (forged,
      another artifact's, expired), `reload` to every card and the tab, and `link_revoke` closing the link's card
      while the member's cards stay. A happy-dom test runs the real rt inside the real viewer: the port's `base`,
      the content height sizing the card, the 500 px clip with "Open fully", fullscreen and back, a reload, and the
      fallback card.
    - **Not checked yet.** The live checks of `docs/DEV.md` 6 (M4), first whether hosts mount a card for a
      model-only tool, and the host CSP for `<base>` and `resourceDomains` on web, Desktop and iOS.
34. **M4 review fixes (3.4, 4.7, 9.7, 15).** 2026-12-21. Reviewers read the uncommitted M4 change; these findings
    held and are fixed, each with a test.
    - **`headStart` follows the tokenizer (3.4).** It ended `<html>` and `<head>` with a regex that took any quote
      for a quoted value. The tokenizer opens a value only right after `=`, so `<html a=b"c><script>…` ran the page
      script before rt.js, and in chat before the CSP `<meta>` and `<base>`. A small scanner now ends both tags as
      the tokenizer does. A sweep over short attribute texts checks it against lol-html (`HTMLRewriter`). A BOM is
      skipped only at the start: a later one is text and opened `<body>` before the inserted tags.
    - **A view session is no address (4.7).** The link shell refused only a token of no known shape, so a view
      session pasted as `/<id>/<session>/` opened a tab. It now takes only link and owner tokens
      (`isPathTokenShape`, shared with `parseRef`). 4.7 now says that a leaked session works outside a browser
      for 10 minutes.
    - **Only definite refusals end a card (9.7 step 9).** Every `viewer_open` error was final, `internal` too, so a
      deploy that reset the DOs ended every card that reconnected then. Now only `not_found`, `revoked`, `expired`,
      `trashed`, `forbidden` and `invalid` are final; `internal`, other codes and the host's own error results are
      retried.
    - **Session time by the device clock (4.7, 9.7 step 9).** The viewer compared the server's `exp` with the
      device clock, so a slow clock kept a dead session and every reconnect got 401. The deadline is now the
      earlier of `exp` and the time of asking plus `VIEW_TTL_S`. From the third failure in a row a connect that
      closes before `welcome` drops the held session, and so does an upload answered 401.
    - **`h >= c` shows "Open fully" (9.7 Height).** A page that scrolls inside a `100vh` box measures exactly `c`
      and showed with no button, its lower content out of reach inline.
    - **Smaller ones (9.7 steps 1 and 10).** A report-only `securitypolicyviolation` no longer raises the fallback
      card. A `ui/initialize` answer after the 10 s timeout still brings its host context. JSON-RPC request ids are
      random (below 2^31), not 1, 2, 3.
    - **Child frame to host (15).** The risk note said that only `viewer_open` for the same artifact would be
      reachable. Wrong: the page chooses `ref`, and `ui/message`, `ui/update-model-context`, `ui/open-link` and
      `ui/request-display-mode` are not tools, so visibility does not gate them. The host's source check is now a
      blocking probe item before web, Desktop and iOS (`docs/DEV.md` 6).

35. **M4 live check on Android, Claude Duet (9.7, 15; DEV 6).** 2026-12-21. M4 was deployed and the P6
    probe cleanup is done: both Workers no longer serve it, and an R2 lifecycle rule (`expire-probe`)
    deletes the `probe/` records after one day. The owner asked Duet to publish a 5-item list, edit it, publish a
    40-item list, `kartka_show` two artifacts and give a browser link. Results:
    - A card mounted for every call, although `kartka_publish`, `kartka_edit` and `kartka_show` are model-only (the
      open question of 15 is answered for Duet on Android). `link_log` shows each card's socket with via `chat`.
    - Ticks set in the card were stored at once and showed in the browser (`/open/<id>`), and back.
    - Each new version reloaded every card of the artifact, the older one too, and the ticks stayed.
    - The 40-item page showed its top 500 px, the fade and "Open fully" inline; Claude also shows its own expand
      icon above the card.
    - A test page posted `ui/initialize`, `tools/call viewer_open` and `ui/open-link` to `top` and
      `parent.parent`: the host ignored all of them (no answer in 6 s, no prompt).
    Not checked yet: the normal chat with M4, web, Desktop, iOS, `resourceDomains`, a two-file page, uploads from a
    card, revocation, and the socket after the app was in the background (DEV 6).

36. **Deployment config out of the code (12; DEV 4).** 2026-12-21. Before the public release, every value of one
    deployment moved out of the tracked files: Worker names, the three hosts and the zone, the Access team domain
    and AUD, the R2 bucket and the opens dataset. They live in the git-ignored `kartka.config.json`;
    `kartka.config.example.json` is tracked with fake values. `pnpm configure` writes both `wrangler.jsonc` files
    from templates, `static/_headers`, and `deploy.gen.ts`, which code and tests import instead of host constants.
    The secret scan's link rules, the guide's `data.json` example and the smoke script take the hosts from it too.
    The Durable Object classes, migrations, binding names and token formats did not change. Checked with
    `wrangler deploy --dry-run` and wrangler's own config reader: the generated configs give the same name,
    routes, bindings, vars and migrations as the hand-written ones; only the build hook gained `--from-wrangler`.

After owner decisions Q70–Q75 (2026-12-21). The decisions are recorded in DECISIONS.md (47–52).

37. **Rename to kartka and public release (Q70–Q75; all sections).** 2026-12-21. Version 1.7. The project is
    published on GitHub as kartka under AGPL-3.0, from a clean repository with a fresh history.
    - **Name (Q70, Q73).** Every identifier with the old working name became kartka, with no synonyms: the packages
      (`@kartka/core`, `@kartka/shell`, `@kartka/proto`), the Workers in the example config (`kartka-core`,
      `kartka-shell`), the MCP tools (`kartka_publish`, `kartka_edit`, `kartka_read`, `kartka_list`, `kartka_delete`,
      `kartka_restore`, `kartka_show`), the page global (`kartka.use("db")`), the contract `kartka.d.ts`, the
      subprotocol `kartka.v1`, the viewer `ui://kartka/viewer-v1`, the bridge and message names, the MCP server info
      and the guide text. Tools without the old name keep theirs. The longer names made tools/list 54 B longer
      (11,783 B), so its cap in `mcp-budget.test.ts` rose by the same 54 B to 11,854 B, still under 12 KB (11).
    - **Kept.** The `window.claude.use` compatibility, because pages written for Claude artifacts use it. The
      Durable Object class names, the token formats and the storage layout, because a rename would lose the data
      of a running deployment. The storage layout includes two browser keys that keep the old name: the shell's
      `localStorage` key `art:local:<id>` and the `art:localStorage` field in it (6). People's browsers already
      hold their local maps under them.
    - **One public repository (Q71, Q72).** Deployment values stay in the git-ignored `kartka.config.json`
      (item 36). The three files that held them before (`apps/*/wrangler.jsonc`, `apps/shell/static/_headers`) are
      generated and are not in the new history.
    - **Docs (Q75).** All docs are published. Hosts, Worker names, the bucket and the dataset use the example
      config values. Personal data, the deployment's domain and Access values, deploy version ids, commit hashes of
      the old history, the per-mount origin hashes of the P6 cards, the test artifact id and people's names were
      removed. The raw P6 probe logs are kept privately and are not published (items 30–31, DEV 6).
    - **Licence (Q74).** `LICENSE` holds the unmodified GNU AGPL-3.0 text. `README.md` is the front page.
    - **Checked together.** The README and DEV commands, tool names, file paths and config keys were checked
      against the code. Typecheck, tests and build pass with the example config and with a local one. The generated
      Worker configs match the old tracked ones except for the build hook's `--from-wrangler` flag (item 36). The
      code lost people's names too: test fixtures, the `guide` example and `kartka.d.ts` use Alice, Bob and Carol,
      and the fixture countries are neutral. What the rename breaks for a running deployment, and how to move it,
      is in item 38.

38. **Rename review: moving a running deployment, and the example guard (Q73; 6, 9.7, 12; DEV 4, 5).** 2026-12-22.
    A review of item 37 found what the rename breaks for a deployment that ran under the old working name.
    - **Stored pages.** The old guide told agents to call the page global by the old name (`use` and `me`), so the
      HTML already stored calls it. The new rt sets only `kartka` and `claude`. Q73 stands: no alias. So the pages
      are moved instead: after both Workers are deployed, each artifact whose HTML calls the old global gets
      `kartka_edit` (or `kartka_publish`) with `kartka.use(` and `kartka.me(` in its place. Until then such a page
      shows no data. A page that tests the error's `name` for the old class name must test `KartkaError`; a page
      that branches on `code`, as the guide says, needs no change. Pages that use only `claude.use` keep working.
      The move must come after the deploy: the old rt has no `kartka` global. The steps are in DEV 5.
    - **Names on the wire.** The claims and meta headers between the Workers (`X-Kartka-Claims`, `X-Kartka-Meta`),
      the subprotocol `kartka.v1`, the bridge messages and the viewer URI `ui://kartka/viewer-v1` all changed. So
      sockets fail between the core and the shell deploys, open tabs and cards must reload, and cards in older
      Claude conversations point at a resource the server no longer serves. Clients see new tool names, so tool
      permissions are granted again. Cached uploads keep the old name header for up to the edge TTL (1 h), so a
      download may lose its file name in that hour. HTML is safe: `RT_VERSION` is in its cache key.
    - **Example guard.** `pnpm build` falls back to the example config when `kartka.config.json` is missing, and the
      next `wrangler deploy` would have sent fake hosts and an all-zero AUD to the account. wrangler's build hook
      now refuses the example file, an all-zero `access.aud` and a zone under `example.com`, unless
      `KARTKA_ALLOW_EXAMPLE=1`. The dev and `types` scripts set it: `wrangler dev` and `wrangler types` run the
      same hook, deploy nothing, and may run on the example. Config errors
      now print one line with a plain hint per key and no stack trace.
    - **History items.** Item 30 now names the removed probe's tools and resource in neutral words, because the
      deployed ones had the old names; its last step points to item 35, which closed it.
    - **Smaller.** The workspace packages carry the AGPL licence field. The README marks clients other than Duet on
      Android as not yet checked, and says photos become WebP only where the browser can encode it. New tests pin
      the server name, the example guard, and that tools/list, the guide, `kartka.d.ts`, rt and the viewer hold no
      old name, that rt sets no old global and that the shell refuses the old subprotocol.

39. **Images from other sites, agent uploads and the media cleaner (Q76–Q80; decisions 53–57; 0–3, 4.2, 4.8, 4.9, 5.2,
    5.3, 7, 8, 9.3, 9.5, 9.6, 9.8, 9.9, 10, 11, 12, 15).** 2026-12-22. The owner decided Q77–Q80 on 2026-12-21
    and 2026-12-22; Q77 replaced Q76. This item is the design; the build follows `docs/MODULES.md` section 11.
    - **Signed image proxy (Q77).** A fourth host, `hosts.images`, on kartka-core, and a fourth secret, `K_IMAGE`,
      in kartka-core only. Publish stores the version's image URLs in `a/<id>/<rev>/_img.json` (at most 500); serving
      HTML and CSS from `u.kartka` signs them and points image sinks at the proxy; rt gets the same map for images
      that JS sets. `img-src` and the viewer's `resourceDomains` gain the images origin, nothing else. The proxy
      keeps images in the edge cache only. Chosen over rewriting at publish (stored files stay as the agent wrote
      them, and a key rotation needs no republish) and over a per-artifact switch (the owner chose one strict mode).
    - **Agent uploads (Q78, Q80).** A new tool `kartka_upload` and a new route `PUT /up/<token>` on the shell host;
      upload rows in the `Space` DO (migration v2); staged files under `up/`. `kartka_publish` takes `upload` and
      `keep`; `kartka_edit` takes `files` and `delete`. The publish pipeline copies files in R2 by streaming instead
      of reading every file into memory (the old `kartka_edit` did), because a version may now hold 250 MB.
      `ASSET_MAX_BYTES` (the DO's manifest check) rises from 5 MB to 25 MB; inline limits stay 2 MB and 10 MB.
      `ASSET_TYPES` gains `mov`, `m4v`, `3gp`, `m4a`, `bmp`, `flac` and `aac`, so phone videos play by path.
    - **Media cleaner (Q79).** One pure module in kartka-core, `@kartka/core/media`, used by the shell's `/up` and
      `/api` and by publish. People's photos and videos are now read whole (at most 25 MB) before the DO is asked;
      other files still stream.
    - **Tool list.** 20 tools. The cap in `mcp-budget.test.ts` keeps following the measured size; the ceiling that
      test enforces rises from 12,000 B to 13,000 B for the new tool and fields. New descriptions are one sentence;
      the flow is in `guide {topic: "upload"}`.
    - **Left open** (DEV 6): HTMLRewriter's attribute decoding, R2 copies through `FixedLengthStream`, negative
      caching with `cache.put`, a 25 MB PUT from the Duet sandbox, cleaner output on real phone photos and videos.

40. **Integration of item 39 (Q77–Q80; MODULES 11.5; 9.5, 9.8, 9.9, 15).** 2026-12-22. The three builders' parts are
    wired together; nothing is deployed.
    - **Seams.** `defaultDeps` uses `cleanMedia` and `imageListExtras`; the shell's `/up` route uses `cleanMedia`.
      The three placeholders are gone. People's uploads (`/api/<id>/files`) read a photo or video whole (at most
      25 MB), clean it, then ask the DO with the cleaned size; a refusal is 415 `{error: "invalid", reason}` with no
      DO request and no R2 write, and the shell maps 415 to `invalid`. Other files still stream. An `.m4a` name
      does not let an MP4 past the cleaner (9.5).
    - **Moved from the design.** The builders' reports added details now in 9.8 (more metadata removed, orientation
      kept only in JPEG), 9.9 (one decoder per URL candidate, `<image src>`, `@namespace`, proxy statuses, the
      cached-failure marker, the deadline over the body, more host rules, what rt does not cover) and 15 (motion
      photos and gain maps, telemetry tracks, `CF-Worker`, PNG and WebP orientation as an open owner question).
      The agent's own deviations: `prepareFiles` runs the cleaner on every base64 file (it passes non-media
      unchanged); `kartka_edit` with `path` but no `edits` is `invalid`; kept text files are read again (the image
      list needs their text) and kept media is copied by streaming; a kept file takes its path's current type.
    - **Docs and contract.** `kartka.d.ts` says that the server removes location and camera data from people's
      photos and videos, that HEIC or a broken file fails with `invalid`, and that the agent's uploaded files count
      toward the daily upload ceiling. The guide says the same of the ceiling. README covers the four hosts,
      `K_IMAGE`, the lifecycle rule, `kartka_upload` and the Duet allowed-domains step.
    - **Tests.** End to end through both Workers: a JPEG with GPS, camera Exif, XMP and Orientation 6, and an MP4
      with `©xyz`, `loci` and the Apple location keys, go through `/up`, through `/api/<id>/files` and inline in
      `kartka_publish`; the stored bytes are exactly the expected clean files, with no location or camera value and
      with the orientation. A HEIC is refused on all three paths. The image test now asserts that publish wrote
      `_img.json`, that `kartka_read` shows the original URLs, that rt's map holds a JS-escaped URL that appears only
      in a script, and that the chat `srcdoc` built from the served HTML keeps the proxy URLs and allows the images
      origin. The buffered path of `/api` has its own cases: a body that ends short or grows past `Content-Length`
      (400), a refusal (415) and an `.m4a` of an unknown brand (415), all with no DO request. Counts: kartka-core
      564 tests, kartka-shell 327, with the example config and with a real one.
    - **Measured.** tools/list 12,737 B (20 tools) with both configs; `TOOLS_LIST_MAX` stays 12,808. `guide()` 6,132 B
      with the example hosts (under 8 KiB); `guide {topic: "api"}` 13,192 B; `guide {topic: "upload"}` 1,246 B. rt
      26,432 B. kartka-core's bundle is 1,123 KiB (260 KiB gzip), kartka-shell's Worker 66 KiB with the cleaner.
    - **Smoke.** `scripts/smoke/smoke.ts` declares an upload, PUTs a 445-byte JPEG with fake GPS as `curl` would
      (and again, for the replay), publishes it as `{path, upload}`, checks that u.kartka serves it with no location
      or camera value and with Orientation 6, and republishes everything with `{keep}` as version 3. Its fetch of
      the outside image through the proxy is a SOFT check: a 502, 504 or time-out there is reported and does not
      fail the run; every other proxy check stays hard. Upload URLs are redacted from its output.
    - **Local dev.** `pnpm dev:images` serves the images host on port 8790 (DEV 3).
41. **Review fixes for items 39 and 40 (Q77–Q80; MODULES 11.6; 4.8, 5.3, 8, 9.3, 9.5, 9.8, 9.9, 10.1, 15).**
    2026-12-22.
    Nothing is deployed.
    - **People's uploads ask first.** `/api/<id>/files` read and cleaned a photo before any DO check, so any link
      holder, even of a view or revoked link, could make the shell hold 25 MB and run the cleaner. Now
      `ArtifactRPC.canUpload` answers first and writes nothing; a hold budget per isolate (58 MB) covers `/up` and
      `/api` (9.5). kartka-core must deploy before kartka-shell.
    - **Cleaner bounds.** Crafted files of tiny units (5 MB of empty JPEG comments, GIF comments or `©xyz` boxes; one
      25 MB `ftyp` box; an ICO with 20 entries on one 25 MB PNG) ran a 128 MB heap out of memory, and an `iloc` of
      zero-width items took 1.6 s for 200 KB. Now drops merge, at most 10,000 units are removed, 64 brands read, an
      ICO image cleaned once, and `iloc` skips other items in one step; the same files are refused or cleaned in
      milliseconds (9.8).
    - **Allowlists.** PNG `exIf` and `zxIf`, GIF `MGK8BIM0000` and unknown WebP chunks kept GPS text. PNG, WebP and
      GIF now keep only listed chunks; a QuickTime `cmov` is refused. An unknown `ftyp` brand is walked like an MP4
      on all three paths (the shell's `.m4a` rule moved into the cleaner).
    - **Photos the cleaner did not see.** `data:image` URIs in new text and edits are checked (9.3 step 2). Kept files
      from before the cleaner are cleaned on the next publish or edit, marked by `customMetadata.cleaned` (9.3 step
      4). Not covered: artifacts never changed again, and people's uploads from before (15).
    - **Uploads.** A claim leases the uploads for 5 minutes (`SPACE_MIGRATIONS` v3), so two publishes cannot both use
      one; a failed publish releases them. A claim of an upload whose URL expired unsent is `not_found` with "call
      kartka_upload again", and every claim refusal names the path. `rate_limited` names its scope and when it
      frees. A kept or edited file that a racing commit deleted is `conflict`. `kartka_edit` with `{keep: true}`
      now gets "drop keep" (its schema names `keep`). The `curl` line uses `--fail-with-body`, so a 400, 409, 422
      or 404 shows its reason.
    - **Images.** The 500-URL list puts image-like URLs first (9.9 step 1). rt's observer skips `style` changes
      without `url(`. A proxy test holds that every answer is a raster type or `text/plain` with `nosniff`, which
      `resourceDomains` depends on (10.1). The 25 MB cut of a proxied stream still logs unhandled rejections in
      tests (four lines); behaviour is right, and an attempt through a native stream only changed the message.
    - **Measured.** tools/list 12,763 B with both configs (+26 B for `keep` in `kartka_edit`); `TOOLS_LIST_MAX`
      rose by those 26 B to 12,834 B. `guide()` 6,244 B with the example hosts; `guide {topic: "upload"}` 1,413 B;
      `kartka_upload` of 20 files with 256-character paths 17,051 B of text. kartka-core's bundle 1,135 KiB (263 KiB
      gzip), kartka-shell's Worker 71 KiB (dry runs with the real config).
    - **Tests.** kartka-core 595, kartka-shell 330, with the example config and with the real one.
      New: the hostile shapes and allowlists (`test/media/bounds.test.ts`), unknown brands on every type,
      `canUpload` against the real DO, a view, revoked, trashed or rate-limited link refused by the shell with at
      most the head of the body read, the hold budget and its time limit, leases and releases in the Space DO and
      through MCP, two racing publishes, a racing commit during a keep, `data:image` refusals (inline, JSON-escaped,
      uploaded, in an edit; a chart's PNG passes), a kept pre-cleaner photo cleaned on edit, image-list priority,
      and the proxy's types.

42. **Deploy and live check of items 39–41 (9.8, 9.9, 15; DEV 5, 6).** 2026-12-22. Deployed kartka-core, then
    kartka-shell. The shell now gets its own secrets file without `K_IMAGE`, since only kartka-core signs image URLs.
    The live smoke passed 35 of 35. The first run had one failure, and it was in the smoke check, not the server:
    a version with outside images puts their map on rt's tag in every HTML file of that version, so the tag is
    `<script data-kartka-img="…">`, and the check expected a bare `<script>`.

    The pages published before the deploy (no `_img.json`, no `cleaned` mark) open through the new content host.
    A `kartka_edit` of one of them made a new version.

    **Rollback.** The `Space` DO schema is at v3 after its first wake. The migration runner refuses a schema newer
    than the code (5.2), so `wrangler rollback` to a version before item 39 breaks every `Space` DO that woke
    after this deploy. Fix forward only.

    Two defects were found live and fixed:
    - **Cleaner (9.8).** A check with `exiftool` on encoder-made files (a JPEG with GPS, an Exif thumbnail, IPTC
      and XMP; a PNG with alpha and ICC; an animated GIF; an animated WebP with alpha; AVIF; MP4 and MOV from
      ffmpeg) found that the plain `location` key in QuickTime `keys` kept its coordinates. ffmpeg writes that key
      with `-movflags use_metadata_tags`. Keys now match, without regard to case:
      - `location`, `gps` or a trailing `xyz` as a location;
      - `make`, `model` or `serial` as a camera.

      After the fix, no location or camera data is left in any of those files. Pixels, frames, alpha, ICC and the
      JPEG orientation are the same, and both videos decode.
    - **Proxy (9.9 step 5).** On a cache hit, the zone's Browser Cache TTL raised a cached failure's `max-age=600`
      to 14400, so a broken image would stay broken in the browser for 4 hours. `fromCache` now always sets the
      proxy's own `Cache-Control`. The real status came back, and `X-Kartka-Status` never reached the browser.

    Also checked live:
    - **rt's image hooks (headless Chrome).** A static `<img>`, CSS `url()`, `.src` set from JS, `innerHTML` and
      `setAttribute` all load through the images host. A URL built at runtime is blocked by the CSP.
    - **Proxy sources.** GitHub avatars and a Wikimedia thumbnail come through the proxy.
    - **u.kartka.** It answers 404 for `_img.json`.
    - **`/up`.** A bogus token gets the JSON 404 and a GET gets 405. The smoke test's `/up` PUT reached the right
      `Space` DO through the shell's binding.
    - **The real `curl` line.** The `curl` string that `kartka_upload` returns was run as given, with `@FILE`
      filled in, on three files:
      - the exiftool JPEG, 44 KB;
      - the ffmpeg MP4;
      - a 24.4 MB H.264 MP4 with Apple and ffmpeg location keys. It took 10.6 s and the shell read it whole and
        cleaned it.

      A `kartka_publish` with `{path, upload}` then served all three from u.kartka. `exiftool` found no location,
      camera or GPS on the served bytes, and the large video decodes.
    - **Android shapes, cleaned locally.** Each one keeps no coordinates:
      - A JPEG with an MP4 after EOI (the Motion Photo shape) is accepted. The trailer is dropped, so the still
        stays and the motion part is lost.
      - A Pillow MPO is accepted. MPF and the second image are dropped.
      - A VP9 WebM with `location` and `make` tags is accepted, and its tags are zeroed.

43. **Q83: PNG and WebP keep orientation (decision 56; 9.3, 9.8, 15; MODULES 11.3; DEV 6).** 2026-12-22. The
    owner decided Q83: PNG and WebP keep the orientation the same way as JPEG, and nothing else of the Exif may
    stay. Nothing is deployed.
    - **Cleaner (9.8).** A new `exif.ts` holds the one Exif parser, `readOrientation`, and writes the minimal TIFF
      (26 bytes: the original byte order, IFD0 with only Orientation, no next IFD). JPEG's APP1 wraps the same
      bytes as before.
      - PNG: the first `eXIf`, when it comes before `IDAT` and has a valid Orientation, becomes an `eXIf` with that
        TIFF and a new CRC-32, in the same place.
      - WebP: the first `EXIF` chunk with a valid Orientation, with or without the `Exif\0\0` prefix, becomes an
        `EXIF` chunk with that TIFF, in the same place. The VP8X EXIF flag stays set, or is set if it was missing.
      - These still go whole, as before: any later `eXIf` or `EXIF`, one without a valid Orientation or that does
        not parse, an `eXIf` after `IDAT`, the legacy `exIf` and `zxIf`, and the `EXIF` of a WebP without VP8X.

      A rewritten chunk counts toward the 10,000-unit cap like a dropped one. No file that was accepted before is
      refused now.
    - **Idempotent, and `data:image`.** A chunk that is the minimal one already is kept byte for byte and is not
      reported. So:
      - a cleaned PNG or WebP comes out the same with nothing removed, and so does the PNG inside an ICO;
      - a `data:image` PNG or WebP whose Exif is only the orientation passes the publish check (9.3 step 2).

      JPEG still rebuilds its APP1 every time. A JPEG with a minimal Exif and also, say, a comment reports both
      `exif` and `comment`, so as a `data:image` it is refused.
    - **Tests.** kartka-core 632, kartka-shell 330, with the example config and with the real one.
      - New: `test/media/orientation.test.ts`. It covers both byte orders, the `Exif\0\0` prefix and CRCs. It also
        covers an Orientation that is missing or invalid, an `eXIf` after `IDAT`, the first Exif only, legacy
        `exIf` and `zxIf`, a WebP without VP8X, a last chunk without its pad byte, an ICO, and cleaning twice.
      - Also new: two fuzz fixtures, a unit-cap test, and a `data:image` publish test.
      - The tests that expected PNG and WebP to lose the orientation now expect the minimal chunk.
    - **Real files.** Eight files were cleaned with Node:
      - a PNG, a lossless WebP and a lossy WebP (Pillow, `cwebp`), given GPS, Make and Orientation 6 by
        `exiftool`, big-endian;
      - the same PNG and lossless WebP in little-endian (`-ExifByteOrder=II`);
      - a PNG and a WebP saved by Pillow with GPS, Make, Model and Orientation 6;
      - a WebP whose `EXIF` chunk has the `Exif\0\0` prefix.

      After cleaning, `exiftool -a -G1 -s` shows Orientation "Rotate 90 CW" and no GPS, Make or Model in all
      eight, and `exiftool -validate` says OK. Pillow sees the same size and pixels, and every PNG CRC matches.
      Apple ImageIO reads orientation 6, no GPS and no Make. A second clean gives the same bytes and reports
      nothing. Headless Chrome 158.0.8127.108 shows each cleaned PNG turned (40×64), like the original. It ignores
      the orientation of a WebP, before cleaning and after (64×40). `sips -g orientation` prints nothing even for
      the originals, so ImageIO was read with a small Swift program (`CGImageSourceCopyPropertiesAtIndex`).

44. **The owner's deployment moved to new names and a new subdomain (Q84, Q85; DEV 5).** 2026-12-22. Only
    `kartka.config.json` changed; the code and the tracked templates did not. The hosts moved from one subdomain
    to another at once, with no redirect. The Workers, the bucket and the opens dataset took the example names.

    **Order of the move.**
    1. A backup of all 21 artifacts over MCP.
    2. The new MCP host added to the same Access app, so the AUD stayed the same.
    3. The new bucket, and a copy of 198 objects (25.8 MB) by a throwaway Worker. Size, etag, content type and
       custom metadata matched on every object.
    4. The new core deployed with a one-off `transferred_classes` migration from the old core.
    5. The new shell deployed, then the smoke test (35/35).
    6. A second backup through the new hosts, identical to the first.
    7. The old Workers deleted. A delta copy found nothing new.
    8. The old host removed from Access, then the smoke test again (35/35).

    **Results.**
    - The namespace ids of `ArtifactDO` and `SpaceDO` did not change; only their owner did.
    - A rehearsal on two scratch Workers came first. It showed that SQLite rows, an alarm and the object id survive
      the transfer, the old Worker's deletion, and a later deploy with the normal `new_sqlite_classes` config.
    - Link tokens do not depend on the host, so a link that was given out works after its host is changed.
    - The old bucket was deleted the same day, on the owner's decision (Q87). All 198 objects were removed first.
    - Not moved: the opens history in Analytics Engine. It stays in the old dataset, which nothing reads now.

45. **One Worker, two hosts, `pnpm provision` and `pnpm release` (Q90–Q98; 2, 3.1, 3.2, 4.9, 4.10, 8, 10.1, 11, 12;
    DEV 3–5).** 2026-12-22. One full rework, not in stages (Q98).

    **What changed.**
    - One Worker (`apps/core`) holds every handler and both Durable Object classes (Q93). The people's routes of
      the old `kartka-shell` Worker moved to `apps/core/src/shell/`, and its hold budget to `apps/core/src/hold.ts`.
      `apps/shell` keeps the browser code and the static files, and lost its Worker and its wrangler template. The
      Worker serves the static files through an `ASSETS` binding with `run_worker_first: true` and
      `not_found_handling: "none"`. The Durable Object bindings lost `script_name`. The class names, the migration
      tag `v1`, the storage layout, the binding names, the token formats and the keys did not change.
    - Two hosts (Q94, Q97): the domain and `u.<domain>`. MCP and owner sign-in moved to `<domain>/mcp` and
      `<domain>/open/<id>`. The image proxy moved to `u.<domain>/img/` (Q92). `img-src` of agent HTML and the
      viewer's `resourceDomains` no longer name a separate images origin. Content cache keys and ETags of HTML and
      CSS gained `-u1`, so nothing cached before names the old images host.
    - The Access application covers paths, not a host (Q91; 4.10). The Worker answers the generic OAuth discovery
      paths itself.
    - Alias hosts, with the roles `mcp` and `images`, keep old URLs working while a live deployment moves (2).
    - MCP requests over 1 MiB take from the same hold budget as uploads, since both now share one isolate (3.1).
    - The config names one `domain` and the `owners` (Q90). `kartka.state.json` holds the account, the zone and the
      Access application. The keys live in one 0600 file outside the repository (Q95). `pnpm provision` makes or
      checks the Cloudflare resources; `pnpm release` deploys and checks (DEV 5).

    **Why one Worker, and why not one host.** The split into two Workers had one reason: assets answer for every
    host of the Worker (item 4). The probe below showed that a host gate keeps them off the content host. One host
    was also considered and rejected (Q94). Agent HTML must stay off the origin that holds link tokens, the shell's
    local data and the owner's Access cookie. This is the same wall as claude.ai and claudeusercontent.com.

    **Probe on the live account, 2026-12-22.**
    - An Access application with the destinations `<host>/mcp` and `<host>/open/*`, Managed OAuth and DCR works end
      to end. The 401 on `/mcp` carries `resource_metadata="https://<host>/.well-known/cloudflare-access-protected-resource/mcp"`,
      and Access serves that document itself. DCR, PKCE and the token exchange with `resource=https://<host>/mcp`
      work. A bearer token on `/mcp` and on `/open/*` reaches the Worker with `Cf-Access-Jwt-Assertion`.
    - Access does not answer `/.well-known/oauth-protected-resource[/mcp]` and
      `/.well-known/oauth-authorization-server` on a path-scoped application: they reach the Worker.
    - With `http_only_cookie_attribute`, `path_cookie_attribute` and `same_site` `lax`, the `CF_Authorization`
      cookie reached only `/mcp` and `/open/*`, never other shell paths and never `u.<host>`.
    - One Worker with assets, `run_worker_first: true` and a host gate works in production. The content host never
      got a shell file. `env.ASSETS.fetch` of `/index.html` answered 307, so the Worker asks for `/`. The `_headers`
      rules apply to `env.ASSETS.fetch` replies in production.
    - A deploy detaches every custom domain missing from `routes`. A non-interactive `wrangler deploy` takes a custom
      domain from another Worker at once and without a question. The certificates of removed custom domains are
      deleted by themselves.
    - The live Access application's settings, which provision keeps: Managed OAuth with DCR and the claude.ai,
      claude.com, localhost and loopback callbacks; grant session 336 h; access token 15 min; application session
      730 h; HttpOnly cookie; not in the App Launcher; one policy `owners` with an email list; the configured
      identity providers.

    **Compatibility, held by tests.** `apps/core/test/compat.test.ts` holds link, owner, content and view tokens and
    an image MAC. The code before the rework made them with the fixed test keys. They all still verify, and the new
    code mints the same strings. The image MAC covers only the URL, so an old proxy URL is served on an `images`
    alias. Other new tests:
    - the host gate for every route shape on every host (`routing.test.ts`);
    - the discovery documents (`wellknown.test.ts`);
    - the shared hold budget (`mcp-hold.test.ts`);
    - the configure output for a live-shaped config (`apps/shell/test/scripts/configure.test.ts`).

    **Live cutover plan** (DEV 5 has the steps; the maintainer fills in the results).
    1. Back up every artifact over MCP, as in item 44.
    2. Rewrite `kartka.config.json` in the new shape. The old Worker name stays (`worker: "kartka-core"`), and the
       old MCP and image hosts become aliases.
    3. `pnpm provision --dry-run --app-id <the existing application's id>`, with the old keys already in the secrets
       file. Check the plan: the old whole-host destination goes, the paths come, the owners show no difference
       (or a reusable policy with its application count), and no WARNING line is unexpected. Then the same without
       `--dry-run`, in a terminal: removing the old destination asks `y/N`.
    4. `pnpm release --take-over kartka-shell`, then the smoke test.
    5. Change the connector URL in every client. Delete the old shell Worker.
    6. After at least 25 h, remove the aliases, then `pnpm provision` in a terminal (removing the alias's
       destinations asks `y/N`) and `pnpm release --detach <alias>` for each.

    **Results, 2026-12-22.**
    - The backup over MCP held 23 artifacts, 9 of them live.
    - The real `apps/core/wrangler.jsonc` was checked against the live Worker before the deploy:
      - the name `kartka-core`;
      - both DO bindings and migration `v1`;
      - the bucket and the dataset;
      - the same AUD and team domain;
      - the four custom domains.
    - The deploy ran **before** the Access change:
      - `kartka.state.json` was written from the known live values (account, zone, app id, AUD, team domain);
      - then `pnpm release --take-over kartka-shell` ran.
    - This order is safe:
      - `krt/mcp` and `krt/open/*` answer 401 from the Worker's own JWT check until Access guards them;
      - the old connector keeps working on the `mcp` alias under the whole-host Access application.
    - Release: version `25046fd4`, 4 hosts, 4 of 5 quick checks passed. The fifth is the expected one: the 401 on
      `krt/mcp` names no `resource_metadata` until Access guards the path.
    - Live checks:
      - a link given out before the move and its `data.json` answer 200, with the shell CSP;
      - `mcp.krt/`, a random path and `/open/<id>` answer 401 without a token;
      - the smoke test through the `mcp` alias passed 36 of 37 (the one failure is the alias's own `resource` name,
        as designed);
      - a page with 141 outside images loads them on `u.krt/img/` and on the old `img.krt` shape;
      - the owner's agent published 16 new photos to a page on the new Worker during the cutover.
    - A second backup matched the first: no unexpected difference. The only differences were the `open_url` host,
      upload URL expiry times, the smoke artifact and the owner's own edit.
    - The owner then ran `pnpm provision` in a terminal and confirmed the plan.
      - The application kept its AUD, its `owners` policy and Managed OAuth with DCR.
      - Its destinations are now `krt/mcp`, `krt/open/*`, `mcp.krt/mcp` and `mcp.krt/open/*`.
      - Its cookie now has the path attribute and SameSite `lax`.
    - For about a minute after that change, some MCP calls with a valid token got 401. The change was still reaching
      Cloudflare's servers. After that, 12 of 12 calls passed, and two smoke runs on `krt/mcp` passed 39 of 39,
      alias checks included.
    - The same day, on the owner's request, the retirement did not wait a day or 25 h:
      - `kartka-shell` was deleted (it had no custom domain any more);
      - the aliases left `kartka.config.json`;
      - `pnpm release --detach mcp.krt… --detach img.krt…` (version `751dbcf9`) detached both hosts. Their DNS
        records and certificates went with them.
      - The smoke test on the two hosts then passed 37 of 37.
    - The cost of retiring at once:
      - the old connector URL and old `open_url` links stop working, so clients must reconnect;
      - a page that a browser cached before the move (24 h at most) can miss its outside images until it reloads.
    - The owner then ran `pnpm provision` in a terminal. It removed the two `mcp.krt` destinations and kept the AUD.
      The application now guards only `krt/mcp` and `krt/open/*`. A smoke test a minute later passed 37 of 37.
