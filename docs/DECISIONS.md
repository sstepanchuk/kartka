# kartka — decision tree

Date: 2026-12-20; decisions 32–52: 2026-12-21; decisions 53–86: 2026-12-22 (86 built and the note of 69 on 2026-12-23);
decisions 87–117: 2026-12-23; decisions 118–124: 2026-12-24 (124's last answers on 2026-12-25); decision 125:
2026-12-25; decisions 126 and 127: 2026-12-26; decisions 128–130: 2026-12-29. Source: the interview
with the owner (Q1–Q47, Q52–Q87, Q90–Q115), six reports in `docs/research/` (A-mcp, B-cloudflare, C-sync,
D-security-analogs, E-mcp-apps, F-build-facts), the P6 probe logs (kept privately, not published), the probe of
2026-12-22 (`docs/history/architecture-16.md` item 45), the links research note L3 with its Chromium probes (2026-12-23,
`ARCHITECTURE.md` 9.12) and the owner's answers on the refactor (2026-12-24 and 2026-12-25, decision 124).
Status: confirmed by the owner. Clarifications that came up during design are frozen in
`docs/history/architecture-16.md`.

## How to read this file

Each entry keeps its number, what was decided and why, and the owner's answers in the owner's words. The design
details that an entry settled (keys, statuses, sizes, timings) live in `docs/ARCHITECTURE.md`, in the sections that
the entry names. An entry's first line gives its status:
- live: no later decision changes it;
- superseded by N: decision N replaces it whole;
- superseded in part by N: decision N changes a part of it. The entry's own notes ("Changed by decision N", struck-out
  text) or decision N ("This changes decision …") say which part.

A decision that changes an older one says so, and the older entry gets the new status and a note; what it decided
is not rewritten. The
Q-ids are the owner's questions, and they stay inside the entries. The interview numbered them Q1–Q115; later rounds
number their questions from Q1 again (decisions 116, 118, 120, 121 and 124), so such a Q-id is read with its entry.
The index lists every entry with its status.

## Index

| # | Decision | Status |
|---|---|---|
| 1 | Owners and spaces | live |
| 2 | MCP clients | live |
| 3 | Cloudflare Workers Paid, costs as on Free | live |
| 4 | MCP behind Access Managed OAuth | superseded in part by 59, 61 and 62 |
| 5 | The shell host | superseded in part by 61 |
| 6 | The content host | live |
| 7 | TypeScript and the MCP SDK | live |
| 8 | One pnpm workspace | live |
| 9 | An artifact: `index.html` and files | live |
| 10 | Only the latest version | live |
| 11 | Allowed libraries; no outbound fetch | live |
| 12 | The link token in the shell, the content token in the frame | superseded in part by 61 |
| 13 | Chat mode (MCP Apps) | live |
| 14 | The trash for 30 days | live |
| 15 | The link token | live |
| 16 | Link levels: view and data | live |
| 17 | Personal links | superseded in part by 120 |
| 18 | The owner's full access | live |
| 19 | Shared editing by an invite link | superseded by 36 |
| 20 | Management through the agent | superseded in part by 120 |
| 21 | The opens log in Analytics Engine | live |
| 22 | One SQLite DO per artifact | live |
| 23 | Live updates over WebSocket | live |
| 24 | Current state only | live |
| 25 | Online first | live |
| 26 | Agents read and write through MCP | live |
| 27 | Files in R2 | live |
| 28 | Any file type, up to 25 MB | superseded in part by 56 |
| 29 | Photos compressed in the browser | live |
| 30 | First step: a prototype | live |
| 31 | Risks | live |
| 32 | The content token bound to a publication | live |
| 33 | The daily ceiling on page writes | live |
| 34 | Agent writes outside the ceiling | live |
| 35 | MCP cheap in model tokens | superseded in part by 78 |
| 36 | Co-authors by email | superseded in part by 83 |
| 37 | Agent write replay (`writeId`) | live |
| 38 | No view sessions until M4 | superseded by 43 |
| 39 | `worker-configuration.d.ts` not committed | live |
| 40 | The daily upload ceiling: 1 GB | live |
| 41 | The daily file ceiling: 10,000 files | live |
| 42 | Page writes in order | live |
| 43 | The chat card and `kartka_show` | superseded in part by 117 |
| 44 | Card height in chat | live |
| 45 | No WebSocket `Origin` check | live |
| 46 | M4 is built | live |
| 47 | The name kartka | live |
| 48 | A fresh public history | live |
| 49 | One public repository | superseded in part by 58 |
| 50 | Everything renamed to kartka | superseded in part by 83 and 124 |
| 51 | The licence: AGPL-3.0 | live |
| 52 | All docs published, cleaned | live |
| 53 | The image proxy | superseded in part by 60 |
| 54 | Agent uploads out of band | superseded in part by 80 and 117 |
| 55 | `kartka_edit` changes files | superseded in part by 117 |
| 56 | Location and camera metadata removed | live |
| 57 | Agent uploads keep the original | live |
| 58 | One `domain` key; provision and release | live |
| 59 | Provision manages the Access application | live |
| 60 | The image proxy on the content host | live |
| 61 | One Worker | live |
| 62 | Two hosts | superseded in part by 124 |
| 63 | The four keys in one file | live |
| 64 | A change of owners needs a yes | live |
| 65 | The rework as one change | live |
| 66 | No rendering | live |
| 67 | The share URL serves agents | live |
| 68 | The preview title for bots | live |
| 69 | The rate limit of a link | superseded in part by 124 |
| 70 | Pages written for agents | live |
| 71 | MCP: fewest tokens, then least time | live |
| 72 | No inline base64 in `kartka_read` | live |
| 73 | `kartka_read` with `find` and `around` | live |
| 74 | `kartka_read` with `known_version` | live |
| 75 | `data_query` lists the collections | live |
| 76 | The `link_log` summary | live |
| 77 | Share links in `kartka_publish` | live |
| 78 | Answers of at most 24 KiB | live |
| 79 | A shorter guide base | live |
| 80 | Compact answers | live |
| 81 | `Space` sync in the background | live |
| 82 | `ref` and `cursor` in the server instructions | live |
| 83 | `kartka_trash` and `member` | live |
| 84 | Server-side copy in R2: deferred | live |
| 85 | Speed changes with no choice | live |
| 86 | A minimal `agent_view`; the outline of `kartka_read` | live |
| 87 | Links between cards: the delegated design | live |
| 88 | Follow access | superseded in part by 114, 118, 124 and 125 |
| 89 | One history owner | live |
| 90 | Standard web APIs, no new page method | live |
| 91 | Version skew of navigation | live |
| 92 | The page state comes with the port | live |
| 93 | The push gate | superseded in part by 113 |
| 94 | Navigation caps | live |
| 95 | The clamp | live |
| 96 | Dialog and zoom entries | live |
| 97 | Escape closes the top view | live |
| 98 | Scroll and view restore | live |
| 99 | The photo viewer (`data-k-zoom`) | live |
| 100 | Navigation in the chat viewer | live |
| 101 | Native frame entries | live |
| 102 | The fragment of a shared address | superseded in part by 128 |
| 103 | The message `nav.go` | live |
| 104 | Which clicks open a card | live |
| 105 | The shell builds the target's address | superseded in part by 118 |
| 106 | A switch pushes at `welcome` | superseded in part by 113 and 124 |
| 107 | Runs; two live cards | live |
| 108 | A hidden card keeps its socket | live |
| 109 | The bar on a switched card | superseded in part by 121 |
| 110 | The refusal note | superseded in part by 118 |
| 111 | `kartka:` links in the chat viewer | live |
| 112 | The trim stage | superseded in part by 121 |
| 113 | A switch needs a tap | superseded in part by 124 |
| 114 | Separate rate budgets | superseded in part by 120 and 124 |
| 115 | The guide example updates in place | live |
| 116 | The note's button waits 500 ms | live |
| 117 | Cards in chat only on create and on request | live |
| 118 | No owner token in an address | superseded in part by 124 and 128 |
| 119 | The server stays silent to link holders | superseded in part by 124 |
| 120 | The share panel's links, through Access | live |
| 121 | The chrome: look and language | superseded in part by 123 and 124 |
| 122 | A link's end moves | superseded in part by 124 |
| 123 | The share panel | superseded in part by 124 |
| 124 | The refactor | live |
| 125 | MG1: the edges table | live |
| 126 | MG2: the counters table | live |
| 127 | MG3: NOT NULL on the files columns | live |
| 128 | Readable addresses with the place | live |
| 129 | Copy with a toast | live |
| 130 | `kartka.share` works as the Share button | live |

## People and clients
1. *Status: live.*
   Owners: an email in the Zero Trust rule. A space is created at the first sign-in. Spaces are independent.
2. *Status: live.*
   Clients: any MCP client (Claude Code, claude.ai web/desktop/mobile, Gemini CLI). Claude Duet and the Gemini
   app are region-gated (A-mcp), so they may not be available to every owner.

## Platform and hosts
3. *Status: live.*
   Cloudflare Workers (Paid). We optimize costs as if the plan were Free.
4. *Status: superseded in part by 59, 61 and 62.*
   MCP behind Access Managed OAuth (DCR). OAuth only, no secret URLs. Since decisions 61 and 62 the address is
   `kartka.example.com/mcp` (was the host `mcp.kartka.example.com`). Since decision 59 Access guards only the paths
   `/mcp` and `/open/*`.
   v1 has no Access service tokens (their JWT has no email). Scripts without a browser read
   `…/data.json` through a link. Later: a `client_id → email` map (Q45).
5. *Status: superseded in part by 61.*
   `kartka.example.com`: the public shell (static assets), WebSocket, files, `data.json`. ~~A separate Worker
   `kartka-shell`.~~ Changed by decision 61: one Worker serves the shell too.
6. *Status: live.*
   `u.kartka.example.com`: the agent's HTML and files. Every response has `Content-Security-Policy: sandbox …` and
   `nosniff` (profiles in `ARCHITECTURE.md`, 10.1).
7. *Status: live.*
   Language: TypeScript 7.1 in all our code (server, shell, page runtime, shared types). `tsc` from TS 7.1
   checks the types; the browser gets the generated JS. MCP SDK v2 (`@modelcontextprotocol/server`,
   `createMcpHandler`, stateless), version 2026-07-28 plus older ones. Agent pages are JS with `kartka.d.ts` types
   (Q44).
8. *Status: live.*
   One repository (a pnpm workspace). Research in `docs/research`.

## Artifact
9. *Status: live.*
   `index.html` plus optional files, no build step.
10. *Status: live.*
    Only the latest version of the HTML. A publication sends `base_version`; the server rejects a stale one.
11. *Status: live.*
    Libraries: only cdnjs, jsDelivr, unpkg, Google Fonts and own files. Outbound fetch is blocked.
12. *Status: superseded in part by 61.*
    The shell holds the link token. The agent's HTML runs in a sandbox iframe, which loads from `u.kartka` with a
    short-lived content token (it can only read HTML and files). The page API (`db`, `files`) goes through a
    postMessage bridge. Opening a page: shell (1–3 Worker requests since decision 61) + 1 HTML request (cache) + 1
    WebSocket to the DO.
13. *Status: live.*
    Chat mode (MCP Apps), option A (Q47, report `research/E-mcp-apps.md`): one viewer window for all
    artifacts; the HTML in a closed child frame with the same bridge as through a link; live changes go directly
    over WebSocket. If Claude blocks our domain: a card with an "Open" button. No workarounds.
    Stage M4, only if prototype P6 shows that Claude shows our connector's windows (some reports say it often
    does not). P6 showed them on Android, and M4 is being built (46).
14. *Status: live.*
    Deletion: trash for 30 days, then automatic deletion by one timer (alarm).

## Access
15. *Status: live.*
    Link `https://kartka.example.com/<id>/<token>`. Token = `<linkId>.<HMAC(K_link, l|id|linkId)>`, 128 bits. The server
    stores no tokens and can show a link again. A leaked `K_link` allows forging any link; replacing the key voids all
    links (Q46). `Referrer-Policy: no-referrer`, `X-Robots-Tag: none`. GET changes nothing. The kind tag (`l|`, `o|`,
    `c|`, `v|`) in the MAC of each token: `docs/history/architecture-16.md` item 8; `v|` came back with M4 (38, 43),
    `i|` was removed together with invites (36).
16. *Status: live.*
    Link levels: "view" and "data" (read and change all data, upload files).
    A link cannot change the HTML. "Contribution" (only one's own rows) can be added later.
17. *Status: superseded in part by 120.*
    Personal links: person + level, separate revocation, optional expiry. Decision 120 bounds them: at most 100
    working links per card, and the ended ones past the 200 that ended last are deleted.
18. *Status: live.*
    Owner (Zero Trust / MCP): full access (HTML, data, links, deletion).
19. *Status: superseded by 36.*
    ~~Shared editing between owners: an invite link that the agent accepts after a Zero Trust sign-in.~~
    Replaced by decision 36 (members by email).
20. *Status: superseded in part by 120.*
    Management only through the agent; there is no admin panel. Changed by decision 120: the owner's shell also
    lists, makes and revokes the card's share links (the share panel), on the Access session. Everything else stays
    with the agent.
21. *Status: live.*
    The full opens log of links is in Workers Analytics Engine (≈3 months), not in Durable Objects.

## Data
22. *Status: live.*
    Document database: 1 Durable Object (SQLite) per artifact. The API is like `db` in Claude (collections,
    documents, get/set/update/delete, where/orderBy/limit, onSnapshot). Field merge, last write wins.
    Agent writes with `ifVersion`.
23. *Status: live.*
    Live updates over WebSocket with hibernation. No presence.
24. *Status: live.*
    Current state only. Emergency backup: Durable Objects PITR, 30 days.
25. *Status: live.*
    Online first: changes wait in memory while the connection is down.
26. *Status: live.*
    The agent reads and writes through MCP tools. `…/<token>/data.json` is read-only. No subscriptions. Since
    decision 67 an agent without MCP can also read the link as text (`…/<token>/index.md`), read-only too.

## Files
27. *Status: live.*
    R2; the data holds only the id. The "data" level and the owner upload files.
28. *Status: superseded in part by 56.*
    Any types up to 25 MB. Files that are not images are served only as downloads.
29. *Status: live.*
    The browser compresses photos (2048 px, WebP); the original is not kept.

## First step and risks
30. *Status: live.*
    First step: a prototype. Check Access Managed OAuth in claude.ai, Claude Code and Gemini CLI, and also
    MCP Apps with WebSocket and a nested iframe in the chat. If something does not work, we go back to items 4
    and 13.
31. *Status: live.*
    Risks: developers report (since late November 2026) that for some users Claude does not show the windows
    of custom connectors in the new mode;
    Access OAuth only with DCR (deprecated, works at least until summer 2027); the reputation of the deployment's
    domain in link filters is not checked; the cost of DO wake-ups must be measured.

## After design (Q53–Q55)
32. *Status: live.*
    The content token is bound to a publication (`rev`, Q55). A new token does not open a replaced publication,
    even from the cache. For up to an hour more, only those who already had a token for it can see it. A new
    publication sends pages a new token together with `reload`. `ARCHITECTURE.md`, 4.3.
33. *Status: live.*
    Ceiling on page writes: 1,000,000 rows per artifact per UTC day (Q53). This guards against a broken page; it
    is not a cost: a page that does nothing writes nothing. Past the ceiling, page writes get `rate_limited`
    until 00:00 UTC.
34. *Status: live.*
    Agent writes through MCP (`data_write`) do not count toward this ceiling (Q54).

## Model tokens (Q52)
35. *Status: superseded in part by 78.*
    MCP is cheap in model tokens, and this was done before the deploy (Q52). A tool result is one text block
    without `structuredContent`, up to ~~40 KiB~~ 24 KiB since decision 78 (`MCP_RESULT_MAX_BYTES`, ~10k tokens); a
    longer read pages with a cursor or `offset`/`limit`, and no byte is lost. `guide` without `topic` is a short
    core in plain text; `kartka.d.ts` and the details are topics. Tool descriptions are short. `ARCHITECTURE.md`, 7;
    `docs/history/architecture-16.md` item 12.

## After design (Q56–Q60)
36. *Status: superseded in part by 83.*
    Co-authors by email (Q56, Q58; replaces 19). The author adds an editor (~~`member_add`~~ `member`) and removes
    them (~~`member_remove`~~ `member` with `remove: true`; changed by decision 83); an editor can leave on their own
    by passing their own email; the author cannot be removed.
    A removal at once closes the member's pages and removes the artifact from their space. Only an email that
    Access lets through can sign in. Up to 20 members. There are no invites (no token, no `/invite` page, no
    table). `ARCHITECTURE.md`, 4.6.
37. *Status: live.*
    An agent write replay uses an optional MCP `writeId` in the `docs.w` column, by the same mechanism as the
    page's `wid` (Q59), but the match is exact: a replay is only the same `n`, so the agent can send writes in
    parallel. The price is confirmed (Q63): a replay after the same agent changed the same document again is not
    recognized, and then only `ifVersion` protects; `guide` tells the agent to retry a write before it writes to
    the same documents again. There are no extra rows. `idempotencyKey` and the `idem` table were removed
    (Q57.2). `ARCHITECTURE.md`, 7 and 15.
38. *Status: superseded by 43.*
    There are no view sessions and no `K_VIEW` key until M4 (Q57.1): M4 will add them together with the viewer
    in the chat (9.7). M4 added them (43; `ARCHITECTURE.md`, 4.7).
39. *Status: live.*
    `apps/*/worker-configuration.d.ts` is not committed (Q57.3): `wrangler types` generates it during
    `typecheck`.
40. *Status: live.*
    The daily upload ceiling is 1 GB per artifact per UTC day (Q60), and each file counts as 1 row of the daily
    page ceiling (decision 33). Past it, an upload gets `rate_limited` before the write to R2. A guard against a
    broken page, like the row ceiling. `ARCHITECTURE.md`, 10.2 item 8.

## After design (Q61–Q63)
41. *Status: live.*
    The daily file ceiling is 10,000 uploaded files per artifact per UTC day (Q61), next to the 1 GB ceiling
    (decision 40). Past it, an upload gets `rate_limited` before the write to R2. A file costs 1 Class A: a
    million small files per day would cost ~$5, and with the ceiling at most ~$0.05. A delete of a missing
    document leaves no mark (1 row): the owner kept this replay limit. `ARCHITECTURE.md`, 10.2 item 8 and 15.
42. *Status: live.*
    Page writes reach the DO in the order in which the page made them (Q62). The shell coalesces a write only
    with the last write in its queue (same document, still waiting up to 300 ms): `t1`, `t2`, `t1` are three
    writes; `t1`, `t1`, `t1` are one. Writes that alternate between documents are not coalesced.
    `ARCHITECTURE.md`, 5.4.

## Chat mode M4 (Q64–Q69)
Q64 and Q65 concerned prototype P6: a temporary probe card in the code, then a second version with a WebSocket test. It
was built, run on Android and removed; the results are in `docs/history/architecture-16.md` items 30–31. They left no
lasting decision.

43. *Status: superseded in part by 117.*
    A card appears right after `kartka_publish` and `kartka_edit`, and on request through a new model-visible tool
    `kartka_show(ref)` for an existing artifact (Q66). The three tools name the viewer `ui://kartka/viewer-v1` in their
    `_meta`. The viewer gets a 10-minute view session from the app-only tool `viewer_open(ref)`; it opens the
    socket and uploads, at the level of the member or link it was minted for. Every tool still answers with one
    text block. `ARCHITECTURE.md`, 4.7 and 9.7. Changed by decision 117: a card appears only after a create
    (`kartka_publish`) and on request (`kartka_show`); `kartka_edit` no longer names the viewer.
44. *Status: live.*
    Card height is a hybrid (Q67). A page up to about 500 px tall shows whole inline and is fully interactive. A
    taller page shows its top 500 px with a soft fade and a visible "Open fully" button, which asks the host for
    fullscreen (the side panel on web and Desktop, full screen on mobile); there the page fills the space and
    scrolls normally. Nothing scrolls inside an inline card: on mobile, vertical gestures inside it go to the
    conversation, and the host caps and clips inline height. A page that fills the whole 500 px (often one that
    scrolls inside a `100vh` box) gets the button too. `ARCHITECTURE.md`, 9.7.
45. *Status: live.*
    The Worker checks no WebSocket `Origin`, and the viewer sets no `ui.domain` (Q68). A socket authenticates with an
    explicit token in the subprotocol and sends no cookies, so cross-site WebSocket hijacking does not apply; a client
    outside a browser can forge `Origin` anyway. `ARCHITECTURE.md`, 15; `docs/history/architecture-16.md` item 31.
46. *Status: live.*
    M4 is built now (Q69): P6 showed the card on Android, in Claude Duet and in the normal chat. A card keeps the
    same WebSocket protocol as the link shell: a new publication reloads every card of the artifact in the
    conversation, older ones too, and data changes show at once, both ways. Web, Desktop and iOS are checked on the
    live system. `ARCHITECTURE.md`, 9.7 and 14.

## Public release (Q70–Q75, Q81, Q82, Q84–Q87)
Q81 and Q82 (2026-12-22) approved two release steps and left no decision. Q81: push the public repository to
GitHub. Q82: remove a citation of an unofficial copy of the claude.ai system prompt from `docs/research/C-sync.md`
before publication.

Q84 and Q85 (2026-12-22) changed only the owner's deployment, so they live in `kartka.config.json`, not in the
code:
- **Q84.** The hosts moved to a new subdomain at once, with no redirect from the old ones. Links that were given
  out keep their path, so only the host in them changes.
- **Q85.** The Workers, the R2 bucket and the opens dataset took the example names (`kartka-core`,
  `kartka-shell`, `kartka`, `kartka_opens`). The Durable Objects moved with a transfer migration, and the bucket
  was copied. How, and what stayed behind: `docs/history/architecture-16.md` item 44 and `docs/DEV.md` 5.
- **Q86.** Public repository updates wait and go out together with later changes.
- **Q87.** The old bucket was deleted after the copy was verified.

47. *Status: live.*
    The project is called kartka (Q70). It is published on GitHub under this name.
48. *Status: live.*
    The public repository starts with a clean, fresh history (Q71). The earlier history is not published.
49. *Status: superseded in part by 58.*
    One public repository (Q72). Every value of one deployment lives in git-ignored files, never in the code.
    `kartka.example.com` and the other fake values are tracked in the example files. Since decision 58 the owner
    writes `kartka.config.json` (the domain, the owners, optional overrides), and `pnpm provision` writes
    `kartka.state.json` (the account, the zone, the Access application). `ARCHITECTURE.md`, 12; `docs/DEV.md`, 4.
50. *Status: superseded in part by 83 and 124.*
    Everything is renamed to kartka, with no synonyms (Q73). Packages are `@kartka/*`. The MCP tools are
    `kartka_publish`, `kartka_edit`, `kartka_read`, `kartka_list`, ~~`kartka_delete`, `kartka_restore`~~
    `kartka_trash` (decision 83) and `kartka_show`; tools without the old name in them (`guide`, `link_*`,
    ~~`member_*`~~ `member`, `data_*`, `files_list`, `viewer_open`) keep their names. The page global is `kartka`
    (`kartka.use("db")`), the contract for agents is `kartka.d.ts`, the WebSocket subprotocol is `kartka.v1` and
    the viewer is `ui://kartka/viewer-v1`. The bridge and message names, the MCP server info and the guide text
    changed too.
    - Kept on purpose: the `window.claude.use` compatibility. It is a feature for pages written for Claude
      artifacts, not an old name.
    - Kept because a rename would lose production data: the Durable Object class names (`ArtifactDO`,
      `SpaceDO`), the token formats and the storage layout. That includes the browser keys `art:local:<id>` and
      `art:localStorage`, under which people's browsers already hold their local maps.
51. *Status: live.*
    The licence is the GNU Affero General Public License, version 3 (AGPL-3.0) (Q74). A changed copy that people
    use over a network must offer its source to them.
52. *Status: live.*
    All docs are published, cleaned of personal and deployment data (Q75). The docs use the example config values
    (`kartka.example.com`, the Worker `kartka`, the bucket `kartka`, the dataset `kartka_opens`; before decision 61
    the Workers `kartka-core` and `kartka-shell`). The raw
    P6 probe logs are not published; they are kept privately.

## Outside images and agent uploads (Q76–Q80, Q83)
Q76 was an earlier answer on images from other sites. Q77 replaced it before anything was built, so it left no
decision.

53. *Status: superseded in part by 60.*
    Images from other sites load through a signed image proxy, like GitHub Camo (Q77). It had its own host until
    decision 60 moved it to `u.kartka.example.com/img/`.
    - Only URLs that appear in the published code of a version work: its text files, at publish time. Page code
      cannot get a new URL signed. No per-artifact switch: the proxy is always on and always this strict.
    - The proxy keeps images only in the Cloudflare edge cache, never in R2. If the original goes away, the image
      breaks; that is accepted.
    - ~~A new host `hosts.images` (`img.kartka.example.com`) on kartka-core.~~ A new secret `K_IMAGE`. A proxy URL
      is `https://u.kartka.example.com/img/<mac>/<base64url(url)>` since decision 60 (was
      `https://<images host>/<mac>/<base64url(url)>`), `mac` = HMAC(`K_IMAGE`, `i|<url>`) over the exact URL. It is
      not bound to an artifact or a host and does not expire; rotating `K_IMAGE` revokes all of them.
    - The proxy fetches https on the default port only. It refuses IP literals, `localhost`, `.local`, `.internal`,
      single-label hosts and the deployment's own zone. Redirects are manual, at most 3, each one checked again. 10 s
      timeout, no cookies, no `Referer`, a generic `User-Agent`, `Accept: image/*`. Only raster images (JPEG, PNG,
      WebP, GIF, AVIF, BMP, ICO; never SVG), told by their first bytes. At most 25 MB, checked against
      `Content-Length` and again while streaming. Replies carry `nosniff`, `default-src 'none'; sandbox`, CORP
      `cross-origin` and `ACAO *`, and are cached long.
    - ~~The agent HTML CSP gets the images origin in `img-src`, by link and in chat, and the viewer resource gets it
      in `resourceDomains`.~~ Since decision 60 the proxy is on the content origin, which both already list. No
      wildcard anywhere. Links (`<a href>`) and CDN scripts, styles and fonts stay direct.
    - Why at publish and per version: the list is fixed with the code that the owner's agent wrote, so a page cannot
      widen it at run time. Why one MAC per URL and not per artifact: the same image in two pages shares one cache
      entry, and a key rotation is the one revocation needed. ~~Why a separate host: the proxied bytes never share
      an origin with agent HTML, people's files or the shell.~~ Decision 60 put them on the content origin: the
      replies are sniffed raster images with `nosniff` and a sandbox CSP, so they cannot act as a script there.
    - Known residual risks, documented and accepted (`ARCHITECTURE.md`, 15): a page can carry many signed URLs and
      choose which to load to leak data one choice at a time (the CamoLeak trick); the edge cache blunts it only
      partly. WebRTC is not blocked by CSP in browsers today. Neither is a reason for a switch.
    `ARCHITECTURE.md`, 4.9, 9.9, 10.1, 15.
54. *Status: superseded in part by 80 and 117.*
    Agents upload files out of band, then publish them by path (Q78). The flow follows the owner's Ledger project
    and works from Claude Duet's cloud sandbox.
    - `kartka_upload` declares 1–20 files `{path, size, sha256, type?}`, with or without `ref`. It answers each file
      with an upload id ~~and a target shaped like the MCP files extension's `UploadTarget` (`fileId`, `url`, `method:
      "PUT"`, `headers`, `credentials: "omit"`, `expiresAt`),~~ plus a one-line `curl`. Changed by decision 80: the
      target only repeated the URL.
    - The URL is `PUT https://<shell host>/up/<token>`: the shell host is the one domain the owner allows in Duet.
      The token holds 32 random bytes, stored only as a hash. It is single-use, lives 15 minutes and is bound to the
      declared path, size and sha256. Unknown, used and expired tokens all answer 404.
    - The PUT needs `Content-Length` equal to the declared size, at most 25 MB. The server checks sha256 over the
      received bytes; a mismatch is 400 and the token stays usable. A repeat of the same bytes after success
      answers 200 with the same result; other bytes get 409.
    - `kartka_publish` takes `{path, upload: "<id>"}` next to `{path, text}` and `{path, base64}`, and `{path, keep:
      true}` keeps that file from `base_version`. One version per call. Changed by decision 117: `kartka_publish`
      only creates, and `keep` works only in `kartka_edit` with `replace: true`.
    - Staged uploads that are never used expire after 24 hours: the Space DO refuses them, and an R2 lifecycle rule
      on the prefix `up/` deletes them. Uploaded bytes count toward the artifact's daily upload ceiling (1 GB and
      10,000 files per UTC day), at commit. A person may hold at most 500 uploads and 2 GB declared in 24 hours.
    - Technical choices and why: upload records live in the uploader's Space DO, because `ref` may be absent and
      the Space DO is the one place that knows the person; the URL carries the Space DO's hex id, so the shell
      reaches it without the email. Staged files sit under `up/<space id>/<upload id>`, apart from any artifact,
      and a publish copies them into the new `rev`; a content-addressed store would need reference counting across
      versions. Text files may be uploaded too, but only up to 2 MB, and they get the same secret scan as inline
      ones; media may be up to 25 MB.
    - Review fixes, 2026-12-22, within this decision: single use holds under concurrency, because a publish leases
      the uploads it names for 5 minutes in the same step that checks them, and gives them back if it fails before
      its commit. The `curl` line uses `--fail-with-body`, so a refusal still prints its reason. `rate_limited`
      says which ceiling (`scope: "person"` or `"artifact"`) and when it frees.
    `ARCHITECTURE.md`, 4.8, 5.3, 7, 8, 9.8.
55. *Status: superseded in part by 117.*
    `kartka_edit` can add, replace and delete files in the same call as text edits (Q78). Its input gains `files`
    (the same entries as `kartka_publish`, except `keep`) and `delete` (paths). One call is one new version; every
    file not named is kept. `index.html` cannot be deleted. Why one tool and not a new one: the agent already knows
    `kartka_edit` and `base_version`, and two calls would make two versions. `ARCHITECTURE.md`, 7 and 9.3. Changed by
    decision 117: with `replace: true`, `files` is the whole file set and also takes `keep`.
56. *Status: live.*
    The server always removes location and camera metadata from photos and videos before it stores them (Q79): on
    agent uploads, on inline media in `kartka_publish` and `kartka_edit`, and on people's uploads (`/api/<id>/files`).
    It keeps only the orientation.
    - JPEG: drop APP1 (Exif, XMP), APP13 and COM, and every other APPn except APP0 (JFIF), APP2 ICC profiles and
      APP14 (Adobe); keep a minimal Exif with only Orientation when the original had one; drop data after the end
      of the image. PNG: drop eXIf, tEXt, zTXt, iTXt and tIME; keep iCCP. WebP: drop EXIF and XMP chunks and fix the
      VP8X flags. GIF: drop comments and XMP application extensions. AVIF and other ISOBMFF stills: blank the Exif
      and XMP items in place, keeping sizes so offsets stay valid. MP4, MOV, 3GP and M4V: neutralise location and
      camera atoms in place (`©xyz`, `loci`, `©mak`, `©mod` and the XMP box renamed to `free`; the values of
      `com.apple.quicktime.location.*`, `.make` and `.model` blanked), keeping sizes. WebM: the `Tags` element
      becomes a `Void` element of the same size.
    - HEIC and HEIF are refused with a hint to convert to JPEG at full size: Chrome cannot show them. TIFF, JPEG XL
      and any image or video whose structure the cleaner cannot parse safely are refused with a reason, never stored
      raw. Other files (PDF, text, audio, fonts, archives) are stored as they are.
    - The cleaner is one pure module over `Uint8Array` (`apps/core/src/media/`), used on every path that stores
      media. It buffers up to 25 MB, which fits in a Worker's 128 MB. The sha256 an agent declares is of the original
      bytes; the server checks it before cleaning. The manifest's size and sha256 are of the stored, cleaned bytes.
    - Built 2026-12-22, within this decision: provenance manifests (PNG `caBX`, WebP `C2PA`, JPEG APP11) and the
      camera values `com.apple.quicktime.camera.*`, `com.android.manufacturer` and `com.android.model` go too. At
      first only JPEG kept the orientation, because the PNG and WebP rules above drop `eXIf` and `EXIF` whole. Q83
      changed that (below).
    - Review fixes, 2026-12-22, within this decision: PNG, WebP and GIF are cleaned by allowlist, so metadata chunks
      nobody named (ImageMagick's PNG `exIf`, GIF 8BIM) go too, and an unknown PNG critical chunk or a QuickTime
      `cmov` is refused. An `ftyp` file of an unknown brand is walked like an MP4 on every path. A photo inlined as a
      `data:image` URI in a new text file is checked, and one with location or camera data refuses the publish. A
      kept file published before the cleaner is cleaned on the artifact's next publish or edit. The cleaner's work
      is bounded (at most 10,000 removed units), and people's photo uploads ask the DO before the shell reads them.
    - PNG and WebP keep the orientation too (Q83, 2026-12-22), the same way as JPEG. The first PNG `eXIf` before
      `IDAT`, or the first WebP `EXIF` chunk, with a valid Orientation is replaced in place by one with a minimal
      TIFF: the same byte order, IFD0 with only Orientation. WebP keeps its VP8X EXIF flag. Nothing else of the
      Exif stays, and an Exif that does not parse goes whole, as before. Why: Q79 said "keep only the orientation",
      and a turned photo should show turned in every format.
    `ARCHITECTURE.md`, 9.3, 9.5, 9.8, 10.2, 15.
57. *Status: live.*
    Agent uploads keep the original (Q80): no compression by the server or by the agent. Only the metadata goes
    (decision 56). People's uploads from a page keep the browser's compression (decision 29). An uploaded file may
    be up to 25 MB, a version up to 250 MB in total. `ARCHITECTURE.md`, 7 and 9.8.

## One Worker, two hosts, two setup scripts (Q90–Q98)
The owner decided Q90–Q98 on 2026-12-22.
Later that day the owner also chose to retire the old shell Worker and both alias hosts at once, with no waiting
period. `docs/history/architecture-16.md` item 45 records the cost.

58. *Status: live.*
    One `domain` key in the config (Q90). Everything else is derived or has a default. The content host is
    `u.<domain>`. The Worker is `kartka`, the bucket `kartka`, the dataset `kartka_opens`. The secrets file is
    `~/.config/kartka/<domain>.secrets.json`. There are no aliases. The config also lists the `owners`. Two root
    scripts set a deployment up: `pnpm provision` makes or checks the Cloudflare resources and the keys, and
    `pnpm release` deploys and checks. The names are not `setup` and `deploy`, because pnpm has built-in commands
    with those names. `docs/DEV.md`, 4 and 5.
59. *Status: live.*
    `pnpm provision` creates and updates the Cloudflare Access application through the API (Q91). The application
    covers the paths `<domain>/mcp` and `<domain>/open/*`, not a host. Provision finds it by the id in
    `kartka.state.json` and never adopts one by its domain, so the AUD stays. Without an id it lists the account's
    applications only to refuse a second one for the same hosts. `ARCHITECTURE.md`, 4.10.
60. *Status: live.*
    The image proxy moves onto the content host, under `/img/` (Q92). Artifact ids are 12 characters, so `/img`
    never names an artifact. The MAC does not cover the host, so URLs signed before the move stay valid.
    `ARCHITECTURE.md`, 4.9 and 9.9.
61. *Status: live.*
    One Worker (Q93). It serves both hosts and holds both Durable Object classes. Its static files run the Worker
    first, and a host gate keeps them off the content host. A deployment from before keeps its old core Worker
    name, so its Durable Object namespaces stay. Replaces the separate `kartka-shell` Worker of decision 5.
    `ARCHITECTURE.md`, 3.
62. *Status: superseded in part by 124.*
    Two hosts: the domain and `u.<domain>` (Q94, Q97). The owner wanted the fewest hosts. One host was rejected.
    Agent HTML must stay off the origin that holds link tokens, the shell's local data and the owner's Access
    cookie. It is the same wall as between claude.ai and claudeusercontent.com. Temporary alias hosts with the role `mcp` or
    `images` keep old URLs working while a live deployment moves; URLs the server builds always name the two hosts.
    `ARCHITECTURE.md`, 2.
63. *Status: live.*
    The four keys live in one file outside the repository, mode 0600 (Q95). Provision writes it once and never
    overwrites it, and reminds the owner to copy it into a password manager. `docs/DEV.md`, 4.
64. *Status: live.*
    When `owners` in the config differs from the Access policy, provision shows the difference and changes the
    policy only after an explicit yes on a terminal (Q96). Without a terminal it refuses and prints the difference.
    There is no flag that skips the question. The same yes is needed before a destination is removed from the
    application, and a reusable `owners` policy is changed the same way. Rules that admit more than the listed
    emails are kept and shown as warnings on every run. `docs/DEV.md`, 5.
65. *Status: live.*
    The rework above is done as one full change, not in stages (Q98). `docs/history/architecture-16.md` item 45.

## Agent view (Q99–Q105)
The owner decided Q99, Q100, Q102, Q104 and Q105 on 2026-12-22. Q99 was overridden by the owner's free text: "write
artifacts for agents from the start, without render". This file records no decision for Q101 or Q103.

66. *Status: live.*
    No rendering (Q99). The server never runs a page to read it: no headless browser and no template language. The
    author writes the page so that the server can read its markup and data. `ARCHITECTURE.md`, 6 and 9.10.
67. *Status: live.*
    The share URL also serves agents (Q100). `/<id>/<token>/` gives a text view to `Accept: text/markdown`, to named
    user fetchers (such as `Claude-User` and `ChatGPT-User`) and to user agents that do not start with `Mozilla/`.
    Link-preview bots and browser agents are excluded. Browsers and anything uncertain get the shell, and
    `?view=app` always does. `/<id>/<token>/index.md` always gives the text view. The view only reads.
    `ARCHITECTURE.md`, 8 and 9.10.
68. *Status: live.*
    Preview bots get the shell with the artifact title as `og:title` and `<title>` (Q102). Nothing else from the
    page goes to them. The title costs one DO request and logs no open. `ARCHITECTURE.md`, 9.10 step 9.
69. *Status: superseded in part by 124.*
    One rate limit of 60 requests per minute per link guards the text view and `data.json` together (Q104).
    `ARCHITECTURE.md`, 9.10 step 10. The design choices around it (the preview title shares the limit; the owner tokens
    of one member count as one link) are not part of this decision: `docs/history/architecture-16.md` item 46. Since
    decision 114 the preview title and the follows through a link each have a budget of their own. Note (2026-12-23):
    the Workers Rate Limiting binding counts per machine (measured live: 600 requests to one link in one minute got no
    429), so it stays only as a cheap pre-filter. The limit itself is a count per link or member in the Artifact DO's
    memory, which `dataJson` and `agentView` share: at most 60 calls in any 60 seconds, then the same 429 with
    `Retry-After: 60`. It needs no extra request, and it starts over when the DO leaves memory. `ARCHITECTURE.md`, 9.10
    step 10; `docs/history/architecture-16.md` item 48.
70. *Status: live.*
    Pages are written for agents (Q105). The guide gives the rules: prose in HTML; lists in JSON islands
    (`<script type="application/json" id>`) that the script reads with `JSON.parse`; state in documents keyed by
    the island row ids, which the view merges by id; an optional notes block
    (`<script type="text/markdown" data-k-notes>`); a meta description; photos as files. There are no templates.
    `kartka_publish` and `kartka_edit` answer with `agent_view`: warnings, a preview and the size, each only when it
    applies (decision 86). It warns and never refuses; only `{{` in the notes refuses. `ARCHITECTURE.md`, 6, 7 and
    9.10.

## MCP protocol optimisation (Q106–Q109)
The owner decided Q106–Q109 on 2026-12-22 and approved every recommended option, plus "all the quality changes and
simplifications, no complications". `ARCHITECTURE.md` 7.1 and `docs/history/architecture-16.md` item 47 have the exact
inputs and answers.

71. *Status: live.*
    The MCP protocol spends as few model tokens as it can, then as little time (Q106–Q109). A change that adds
    complexity for a small gain is not made. Agent accuracy stays: clear names, a first sentence per tool with the
    words an agent searches for, and errors that name the next step. Sizes are measured on the real tokenizer
    (about 2.4 bytes per token for JSON and HTML, 1.1 for base64), not guessed at 4.
72. *Status: live.*
    `kartka_read` never returns inline base64 (Q106). Each `data:…;base64,` run of more than 1,024 characters becomes
    a marker such as `…[220 KB elided]`. `raw: true` opts out. Offsets count the elided text. `kartka_publish` and
    `kartka_edit` refuse text that holds the marker (its bracket part, in inline, base64 or uploaded text), with a
    reason that names the next step, so the elided text can never replace the real data. The elided text is cached
    per (`rev`, `path`) in the Cache API; a publish puts the text files it wrote there.
73. *Status: live.*
    `kartka_read {find, around}` returns the snippets around each exact match, with their offsets and the number of
    matches (Q106). The agent finds the `old` text of an edit without reading the whole file.
74. *Status: live.*
    `kartka_read {known_version}` answers one line, `unchanged: true`, when the version is still current and the
    call is a plain read, without `find`, `offset` or `limit` (Q106, an extra the owner asked for). The server keeps only the latest manifest (decision 10), so it cannot list the
    files that changed since an older version; each file in the list carries a short `sha` instead. The input is a
    version, not a `rev`: every answer gives the version, and no answer gives the `rev` any more.
75. *Status: live.*
    `data_query {ref}` without `collection` lists the collections with their document counts and the current
    `seq`, in one DO request that reads keys only (Q106). It uses the same `Store.counts` as the agent view.
76. *Status: live.*
    `link_log` gives a summary by default: one row per link or member, with the number of opens, the first and the
    last time, the ways in (`via`) and the countries (Q106). `events: true` gives the old event list, paged. The
    summary is one Analytics SQL query with `GROUP BY` and `SUM(_sample_interval)`.
77. *Status: live.*
    `kartka_publish {links: [{person, level, expires_in?}]}` makes up to 20 share links in the same call (Q107).
    Every entry is checked before the write. A link that fails after the commit is reported in its entry, next to
    the successful publish, with `link_create` as the next step.
78. *Status: live.*
    One answer is at most 24 KiB, not 40 KiB (Q107; changes decision 35). Every answer leaves out `null` fields
    and fields the agent can derive, and gives times with whole seconds. `kartka_publish` and `kartka_edit` answer
    `{id, title, version, open_url}` without `rev` and without the file list, plus `agent_view` when `index.html`
    is new or changed and it has something to say (decisions 70 and 86); the chat card reads only `id`, `title`
    and `open_url`.
79. *Status: live.*
    The `guide` base is shorter (Q107). The exact CSP line, the daily ceilings and the per-call caps move to a new topic
    `limits`, and "Make and share" loses what the server instructions and the tool list already say. The base drops from
    about 6.2 KB to about 5.1 KB, which leaves room for the agent view rules (decision 70): with them it is 6,073 B,
    under 6 KiB (6,075 B after decision 86 was built). Links between cards (decision 88) add 362 B: 6,437 B, over 6 KiB
    (`docs/history/architecture-16.md` item 49). The trim stage (decision 112) brings it under 6 KiB again: 6,143 B (cap
    6,214 B, the measured size plus 71 B). Since decision 115 a test keeps it at most 6 KiB, apart from the cap: 6,139 B
    (cap 6,210 B).
80. *Status: live.*
    Compact answers (Q108; changes decision 54). Documents in `data_query` and `data_get` are `{id, v, data}`: no
    `path` and no `seq` per document; the collection is named once. Tombstones keep `deleted: true`.
    `kartka_upload` drops `target` and keeps `path`, `upload` and `curl`. `kartka_list` gives the `open_url`
    pattern once, `trashed_at` only in the trash and `role` only for `editor`. `files_list` gives one `url_base` and
    the file ids, and `by` only for files the caller did not upload. A `kartka_read` header gives `title` and `path`
    only on the first piece.
81. *Status: live.*
    `Space` sync runs in the background (Q109). Each Artifact DO runs its `Space` calls one after another in one
    chain that it hands to `ctx.waitUntil`, so they keep their order. Answers no longer wait for them. A batch with
    a failed call runs once more; a second failure is only logged; `kartka_list` can lag a moment. The alarm purge
    still waits.
82. *Status: live.*
    The full meaning of `ref` and `cursor` is in the server instructions (Q109). Each property keeps a short hint
    ("id, open_url or share link", "From the previous result."), because claude.ai can drop the instructions.
83. *Status: live.*
    Rare tools merge (Q109; changes decisions 36 and 50). `kartka_trash {ref, restore?}` replaces `kartka_delete`
    and `kartka_restore`; `member {ref, email, remove?}` replaces `member_add` and `member_remove`. Both are
    annotated destructive and idempotent. There are 18 tools. The old names get no aliases: after the release the
    owner reconnects the connector (`docs/DEV.md`, 5).
84. *Status: live.*
    Server-side copy of kept files in R2 (Q109): deferred. The Workers R2 binding has no copy method (Workers API
    reference, updated 2026-12-08); `CopyObject` exists only in the S3-compatible API, which needs an R2 API token
    as a new secret. That is more complexity than the gain. Edits keep copying kept files by streaming.
85. *Status: live.*
    Speed changes that need no choice: `link_log` checks access and queries in parallel; marking uploads used after
    a publish is deferred; the Access keys are kept 12 hours; each isolate builds the tool schemas once;
    `cacheHints` of 5 minutes for the lists and `server/discover`; `listChanged: false`, because the lists never
    change while the server runs; the tool schemas lose `propertyNames` and empty
    `additionalProperties`, and the descriptions lose their "Returns …" echoes. The server already serves MCP
    2026-07-28 (decision 7). Not done, with the reasons in `ARCHITECTURE.md`, 7.1: `getMeta` in parallel with
    `uploadsCreate`, and the Access keys shared across isolates.
86. *Status: live.*
    A minimal `agent_view` and `kartka_read` with only `ref` as a short outline (Q107). Deferred at first, built on
    2026-12-23 after the agent view work (decisions 66–70) was merged. `agent_view` keeps only what applies: the
    warnings, a short preview on a create or a large change (or when the previous extract is unknown, so the server
    cannot compare), and the size only where a warning needs it. With none of these the field is absent. `kartka_read
    {ref}` gives the file list and `index.html` as AI chats read it, from the agent view's extract and its cache, with
    no second parser; any other input reads the file's text as before. `ARCHITECTURE.md`, 7 and 7.1;
    `docs/history/architecture-16.md` item 48. The exact rules (a preview of 300 characters, "a large change" as a move
    of at least 20 % in the page part's length, the size only with `content_in_script` or `content_dropped`) and the
    outline's file list are design choices, not part of this decision: `docs/history/architecture-16.md` item 48.

## Links between cards (Q113–Q114)
The owner delegated Q113 on 2026-12-23. Q114 is the choice made under that delegation; `docs/history/architecture-16.md`
item 49 records it with the one change that the spec made.

87. *Status: live.*
    The owner delegated the design of links between cards (Q113): "the clearest, most optimal and most flexible
    variant, not over-complicated". Three designs were studied: sets of cards, access derived from a link, and
    navigation. `docs/history/architecture-16.md` item 49.
88. *Status: superseded in part by 114, 118, 124 and 125.*
    Follow access (Q114). A page links to another card with `kartka:<id>` (or `kartka:<id>#<row>`) in its published
    files; such an edge lives in the linking card's own `meta`, at most 100 per version. A person who holds a link or an
    owner token for card A opens card B through A with the token `<A>~<token of A>` in B's path: the shell page, the
    socket, uploads, `data.json` and the text view take it. At every open the Worker checks the HMAC for A, A vouches
    (the token is valid, A is not in the trash, A's current version links to B, and the member who added that link, its
    voucher, is still a member), and only then B checks itself (not in the trash, it opted in with `<meta
    name="kartka-reach" content="view|data">`, and the voucher is a member of B). An edge keeps its voucher while it
    stays: another member's later publish never vouches for it. The level is the lower of the link's level and the
    reach. An owner token opens B as `owner` when its member is a member of B (the decision said "whatever B's reach
    flag"; the spec also asks for the reach meta there, `docs/history/architecture-16.md` item 49). One hop only. A
    refusal looks the same for every reason. Revocation reaches open sockets by a fan-out, a 60 s cut list and a recheck
    every 12 hours. A follow takes one request of the rate limit of A's link (decision 69), in the follow budget of that
    link since decision 114. Sets of cards and more than one hop are not part of it. `ARCHITECTURE.md`, 4.11, 6, 7 and
    9.10.

## Navigation (Q110–Q112)
The owner decided Q110–Q112 on 2026-12-23. Decisions 89–102 are the design that follows from them; the owner did not
choose each one. Stage 1 covers navigation inside one card. Links between cards have their server side (decisions
87–88); a tap on a link in the browser, live cards in hidden frames and the bar between cards are stage 3 (decisions
103–111); backlinks stay out of both stages. A card opened at a follow address is one card for navigation, as any other (`ARCHITECTURE.md`, 9.12).

- **Q110.** The links brainstorm (research note L3) is approved: one history owner, and the standard History API in
  the page.
- **Q111.** When a person opens a photo, a dialog, a tab or another view in a card and presses Back, Back closes it
  and never throws the person out of the card. This is a solid default that every card gets and that agents build
  on. Going back returns to exactly where the person was.
- **Q112.** When a card updates (a new version, a reload, a token refresh, a reconnect), the scroll stays where it
  was.

89. *Status: live.*
    One history owner (Q110, Q111). Only the top document makes history entries: the link shell, or the chat viewer
    with a memory stack. rt keeps the frame from making any: it changes the frame's own address only with the native
    `replaceState` or a fragment `location.replace`. The top address keeps the shell's path and query, and only its
    fragment follows the page; another file of the card lives only in the entry. Why: an entry that the frame makes
    becomes a dead Back press after each frame swap, and the shell swaps the frame on each new version and token
    refresh. `ARCHITECTURE.md`, 9.12.
90. *Status: live.*
    Standard web APIs, no new page method (Q111). rt maps `history.pushState`, `replaceState`, `back`, `forward`,
    `go`, clicks on `#` links and on links to other `.html` files of the card, and `dialog.showModal()`. The only new
    thing for authors is the attribute `data-k-zoom`. `<details>`, popovers and `dialog.show()` make no entries. The
    guide base gains one block of 248 bytes and one topic line (decision 71: tokens first), and a new topic `nav`
    holds the details and the rows example. Why: code that agents already write then works, and every card behaves
    well by default. `ARCHITECTURE.md`, 6 and 9.12.
91. *Status: live.*
    Version skew. The shell and the viewer declare navigation in the port message (`nav: {v: 1, at}`). rt takes over
    history, Escape and links only then; before that, its wrappers call the native functions. The hello,
    `BRIDGE_VERSION` and the frame's `name` do not change. Why: open tabs and home-screen apps keep an old `shell.js`
    across a deploy, a cached frame can bring an old `rt.js`, and the chat viewer may be older. An old shell refuses
    a hello with a third key, and an old rt reads the whole frame name as its local map. `ARCHITECTURE.md`, 9.12.
92. *Status: live.*
    The page state of an entry comes with the port, not with the frame's `name`. rt sets it and fires one `popstate`
    when it is not null; the fragment is in the frame's address from the start. Why: decision 91. Pages therefore open
    their views in a `popstate` handler, and the guide says so. `ARCHITECTURE.md`, 9.12.
93. *Status: superseded in part by 113.*
    The push gate. A push is allowed right after a user activation of the top document, at most 4 per second. Without
    one, a push is allowed when the last one was more than 1 s ago and there were fewer than 10 in 30 s. Otherwise a
    view push becomes a replace, and a dialog or zoom push makes no entry. Two pushes within 50 ms make one entry. A
    push that only replaces an entry of the card above the current one (open, close, open) needs no gap, at most 10
    in 30 s: the history does not grow. Why: Chromium's Back skips entries made without an activation, and whether
    WebKit passes a tap in the frame up to the parent is not known. `ARCHITECTURE.md`, 9.12.
94. *Status: live.*
    Caps. The page state of an entry is a JSON value of at most 16 KB, the fragment at most 256 characters, a card's
    run at most 50 entries, a step at most 50. A state that does not fit stays in the live frame only. The shell's
    check decides, because a page script can talk to the shell without rt. `ARCHITECTURE.md`, 9.12.
95. *Status: live.*
    The clamp. A page's `history.back()`, `forward()` and `go(n)` stay inside the card's own entries; the browser's
    own Back is not limited. At the card's first entry, Back from a view shows the card's base view. Why: Q111; the
    page can never move the tab to another card or out of kartka. `ARCHITECTURE.md`, 9.12.
96. *Status: live.*
    Dialog and zoom entries repeat the view under them. Back from one closes the overlay, and the page gets no
    `popstate`. A rebuilt frame cannot reopen a page dialog, so the shell steps back past it first; rt reopens its own
    zoom. In the same frame, Forward to a dialog's entry opens the dialog again; if the page removed it, rt steps
    back. Why: a common "close the viewer on popstate" handler must not close the layer under a dialog.
    `ARCHITECTURE.md`, 9.12.
97. *Status: live.*
    Escape closes the top view inside the card only when the page leaves the key alone: no `preventDefault`, no
    history call and no dialog change during the key's dispatch, no native modal, popover or fullscreen, no focus in
    a text field, an entry that the card pushed, and a page view with a state (`history.state` not null). Why: Q111,
    without a double step on pages that handle Esc themselves. A `#x` link's entry has no state, so a page that
    closes its own overlay there on Esc does not also lose the link. `ARCHITECTURE.md`, 9.12.
98. *Status: live.*
    Scroll and view restore (Q112). Each entry keeps the scroll position and a content anchor (the first visible
    element with an id, and its offset). After a new version, a token refresh, a reconnect with a new rev, a top
    reload or Back, the card comes back at the same place, with its view open. The new frame waits, invisible, until it
    has restored the position, at most 1 s; rt stops trying after 3 s or at the person's first input. The store is the
    shell's memory and the top document's `history.state` only: never `localStorage`, nothing to the server. Data
    re-renders rely on the browser's scroll anchoring and the guide rule "update rows in place". `ARCHITECTURE.md`,
    9.12.
99. *Status: live.*
    `<img data-k-zoom>` is a built-in photo viewer in rt: full screen, pinch and double-tap zoom, swipe within a
    group, Back, Esc or a button to close, focus back to the image, `prefers-reduced-motion`, no network beyond the
    image. It sets styles through CSSOM only. Its entry names the image by group and index, never by URL. It works
    without navigation too, with no entry. `ARCHITECTURE.md`, 9.12.
100. *Status: live.*
    The chat viewer keeps the card's entries in memory and shows a back button above the frame while a view is open.
    It never touches the host's history, and a page's `history.back()` never reaches claude.ai. Links to other files
    of the card work in chat: the viewer fetches the file and mounts it as the next frame. `ARCHITECTURE.md`, 9.7 and
    9.12.
101. *Status: live.*
    Native frame entries (`location.hash =`) are marked and closed natively. rt cannot wrap `Location`. When the page
    makes a new frame entry with no state, rt marks it with the native `replaceState` and hides the mark from the
    page's `history.state` and `PopStateEvent.state`. The page's `back()` on a marked entry is the native one; rt
    also sends the view to the shell as `nav.replace`. A case that rt cannot tell (a push from the middle that drops
    one entry, the same `history.length` as a `location.replace`) gets no mark and goes to the shell's clamp; so does
    every such entry in the chat viewer, where the host page changes the tab's history too. Why:
    cards that exist today close hash tabs with `history.back()`, and a wrong mark could let the tab leave the card.
    `ARCHITECTURE.md`, 9.12.
102. *Status: superseded in part by 128.*
    The fragment of a shared address reaches the page at a first open only if it is a plain key (1 to 128 letters,
    digits, `_`, `-` or `.`, after percent-decoding). Why: whoever writes the link chooses the fragment, and a page
    that put `location.hash` into HTML would run that text as the person who opens the link; before navigation the
    frame never got it. A fragment that the page made itself comes back from the entry as before.
    `ARCHITECTURE.md`, 9.12.

## Moving between cards (stage 3)
The owner asked for this on 2026-12-23 (Q115). Decisions 103–111 are the design that follows from it; the owner did
not choose each one. Stage 3 adds the tap on a `kartka:` link in the browser, the kept card in a hidden frame and
the bar between cards. The server side of links (decisions 87–88) and navigation inside a card (decisions 89–102) do
not change. Backlinks, new tabs for `kartka:` links and more than one hop stay out.

- **Q115.** "Tap a product, and you are carried to its dish (or dishes). Going back is important: open a card, look,
  go back to exactly where you were. Convenient, like a good app."

103. *Status: live.*
    One new bridge message, `nav.go {id, row?, title?}`, page to shell, with the answer `null` at once. The shell
    and the viewer declare it with `go: true` in the port message's `nav`; rt takes `kartka:` links only then.
    `NAV_VERSION`, `BRIDGE_VERSION`, the hello and the frame name do not change. Why: an old rt ignores the key and
    an old shell never sets it, so nothing breaks in a mixed case. With an old shell the new rt cancels the tap, and
    it does nothing. With an old rt the tap stays native, as before 9.13: the frame becomes an error page in a new
    entry, and Back brings the card back (probe case 24). An answer that does not depend on the target makes every
    refusal look the same. `ARCHITECTURE.md`, 9.13.
104. *Status: live.*
    The surface is a plain click of the person (`isTrusted`) on `<a href>` or `<area href>` whose `href` attribute,
    trimmed, is a whole `kartka:` link in the server's grammar. A click that a script made opens nothing. A modified
    or middle click, `download`, a click before the port message or without `go` is prevented and opens nothing; a
    click that the page prevented is left alone; `target` is ignored, because stage 3 opens cards only in place.
    `window.open` with a `kartka:` address does nothing; `location` with one stays native, and there is no page
    method. A link to the page's own card with a row is a `#row` link. Why: the smallest surface that covers every
    card that links today, with no new API for agents; rt cannot wrap `Location`, and the sandbox blocks
    `window.open`. The integration changed "keeps the native behaviour" to "is prevented": the probe measured that
    natively the frame becomes an error page in a new entry, and Cmd, Shift and the middle button open a dead new
    tab (probe case 24). The fix stage moved the cancel into a capture listener on `window`: a page handler that
    stops the click's propagation (common in a clickable row) kept it from rt's bubble listener, and the card
    became an error page. rt now cancels every `kartka:` click there, finds the link in `composedPath()` (an open
    shadow root counts), shows the page only its own cancel, and decides after the dispatch when the bubble listener
    did not run. The page's `preventDefault()` counts; `return false` does not, and the card opens (probe case 26).
    `ARCHITECTURE.md`, 9.13 item 1.
105. *Status: superseded in part by 118.*
    The shell builds the target's address itself, from the checked id and the root token that it holds, with no
    request: `/<B>/<A>~<R>/` from the root card A or from any card opened through A, and `/<A>/<R>/` back to A.
    The page sends no URL and never sees one. Why: the follow grammar has one hop, so A stays the voucher for every
    card of the star; the server makes every access check at the target's socket (decision 87), so the shell adds
    no rule. `ARCHITECTURE.md`, 9.13 item 2 and 4.11.
106. *Status: superseded in part by 113 and 124.*
    A switch pushes one entry, with the target's path, when the target's socket says `welcome`, not at the tap.
    The tap's gate (the push gate of decision 93, one for all switches of the tab) decides at the tap; one switch at
    a time and at most one per second. A page that posts `nav.go` itself within a tap's activation can still switch
    once more with no new tap. A switch has no fallback (decision 113). A refusal or 10 s with no `welcome` pushes
    nothing. Why: a refused card must leave the history as it was, and the person stays on the card that they see
    until the next one can show. `ARCHITECTURE.md`, 9.13 items 3 and 8. Changed by decision 124 (B25): the gate also
    passes when the tap's activation reaches the top within `NAV_GATE.lateMs` (200 ms) after `nav.go`.
107. *Status: live.*
    Each visit of a card is a run with its own key `r` in the entries; a navigator serves one run and touches the top
    history only while its card is on screen. A run that a switch opened also has `f`, the run below it, so a
    rebuilt run still knows it. The shell keeps at most two cards alive: the card on screen and the
    card that the person left last, each in its own box, the hidden one with `visibility: hidden` and `inert`. An
    older card stops and comes back from its entry and the path, as after a reload. Why: Back to the card that the
    person just left is the common case and must be instant and exact (Q115); a frame cannot move in the DOM without
    a reload; two cards bound the memory and the sockets. `ARCHITECTURE.md`, 9.13 item 4.
108. *Status: live.*
    A kept hidden card keeps its socket open. Why: an idle socket costs nothing (hibernation, decision 23), its
    changes keep the hidden page current, so Back shows fresh data with no reconnect, and closing it would make Back
    a rebuild. Its writes leave at once, as in a hidden tab. `ARCHITECTURE.md`, 9.13 item 4 and 11.
109. *Status: superseded in part by 121.*
    The bar on a switched card is one button "‹ <title>", where the title is the previous page's `document.title`
    that rt sent, shown as text and cut to 40 characters; without one it says "‹ Back". It steps back to the entry
    that the previous card had at the switch (`history.go(-(i + 1))`). It shows while the entry has the label `b`.
    Why: iOS home-screen apps and in-app browsers have no Back button, and the label says where Back goes. The title
    comes from the page, so the server does not change. `ARCHITECTURE.md`, 9.13 item 5.
110. *Status: superseded in part by 118.*
    A refusal shows a note for 4 s, "This card is not open to you.", and changes nothing else. With an owner root
    the note says "This card is not open through links." and offers a button to `/open/<B>`; the shell does not go
    there by itself. Why: every refusal looks the same (decision 87), so the shell cannot know the reason; an owner
    is often a member of B, and `/open` signs them in through Access, but a top navigation leaves the cards, so the
    person chooses it. `ARCHITECTURE.md`, 9.13 item 7.
111. *Status: live.*
    In the chat viewer, a tap on a `kartka:` link asks the host to open `/open/<B>` in the browser (`ui/open-link`,
    with the host's confirmation), with the same gate and one request at a time. The card in chat does not change.
    Why: a chat card has a member's view session, not a root token, so there is no follow address; `/open` is the
    member's own way in, and it shows "Not found" to anyone else. `ARCHITECTURE.md`, 9.7 and 9.13 item 9.

## The trim stage (2026-12-23)

112. *Status: superseded in part by 121.*
    A separate stage makes the browser code and the guide base smaller, with no change of behaviour (the owner's choice
    after the budgets of stage 3 were missed: "a separate trimming stage"). Allowed: build settings, shared helpers,
    dead code, shorter internal names, CSS trims and merged duplicate logic. Not allowed: removing a feature, changing
    text that a person or a page sees, changing what a page can reach, weakening a check, or changing the bridge
    protocol or its versions. Every test keeps its assertions; only the rt size pin (43,700) and the guide caps change,
    each to the measured size plus 71 B: the base 6,214 B, the topic `limits` 2,138 B. rt keeps its syntax floor: no `#`
    class member, as before (rt also runs at top level, with no shell before it). Result: `rt.js` 43,634 B (from
    44,556), `shell.js` 49,209 B (from 50,796), the viewer 57,165 B (from 59,949), the guide base 6,143 B (from 6,715),
    within 6 KiB. Why: rt goes into every page and the guide base into every chat that writes one, so their bytes count
    the most (decision 71). The rt target of about 38,000 B needs one of the owner's options in
    `docs/history/architecture-16.md` item 52 (a light rt without the image proxy, or changes that a page can see); the
    stage takes none of them. `docs/history/architecture-16.md` item 52.

## Switches need a tap (2026-12-23)

113. *Status: superseded in part by 124.*
    A switch between cards needs `navigator.userActivation.isActive` of the top document, with at most
    `NAV_GATE.burst` in `burstMs`. The slow fallback of decision 93 no longer applies to switches, in the shell
    (`Deck`) and in the chat viewer (`ui/open-link`); it stays for pushes inside a card. With no activation, or in
    an engine without `navigator.userActivation`, nothing switches. The owner's words: "let's take the risk and
    remove the fallback". Why: with the fallback, a page could make the first switch of a tab with no tap at all,
    and then one per second (15); `navigator.userActivation` is in every engine since 2023. The risk: an engine that
    does not pass a tap in the frame up to the top cannot switch at all, and that is not measured on an iPhone yet
    (`docs/DEV.md` 6). `ARCHITECTURE.md`, 9.13 item 8 and 15; `docs/history/architecture-16.md` item 53. Changed by
    decision 124 (B25): the top's activation counts at `nav.go` or within `NAV_GATE.lateMs` (200 ms) after it, as
    Chromium passes a tap in an out-of-process frame up to the top that late.

## Separate rate budgets (2026-12-23)

114. *Status: superseded in part by 120 and 124.*
    Each link, and each member for its owner tokens, has three rate-limit budgets of 60 calls in any 60 seconds: its own
    `data.json` and text views (decision 69), the follows through it (decision 88), and the GET of its preview title
    (decision 68). Each budget has its own key in the Worker's pre-filter and in the Artifact DO's strict count:
    `l:<linkId>` or `m:<mid>` for the reads, `f:l:…` or `f:m:…` for the follows, `p:l:…` or `p:m:…` for the title, with
    `<artifact id>:` before each in the binding. A preview title of a follow URL is a follow. The owner tokens of one
    member still count as one, in each budget. The owner's words: "Separate limits for follows and previews" ("Окремі
    ліміти для переходів і прев'ю"). Why: an agent that polls `data.json` or the text view of a link must not starve the
    follows through that link or its preview title, and a burst of preview fetches must not make the link's view answer
    429. The limit stays a cost guard; one link can now make up to 180 counted calls a minute, and a title reads no
    document. `ARCHITECTURE.md`, 9.10 step 10; `docs/history/architecture-16.md` item 54. Changed by decision 120: a
    member has a fourth budget, `links` (`k:m:<mid>`), for the share panel's link request.
## The guide example (2026-12-23)

115. *Status: live.*
    The "Page runtime" example of the guide base updates rows in place by id. The owner's choice: "an example in
    the guide that updates in place", and a guard of the 6 KiB. The example removes the rows of documents that are
    gone first, finds each row by its id with `getElementById` (case-sensitive also in a page without a doctype),
    makes it only when it is missing, sets its text and moves it only when it is not at its place in the query's
    order. It never rebuilds the list and uses no `innerHTML`. The rows example of the topic `nav` and the runtime
    example of `README.md` have the same lines in the same order. A test runs the example texts of the guide (the
    base and `nav`) as a page against the real rt and shell, and checks that the README holds the same listener.
    The base stays at most 6 KiB (decision 79): a separate test checks 6,144 B, apart from `GUIDE_DEFAULT_MAX`, which
    stays the measured size plus 71 B. To make room, the base says other things in fewer words, and the line on
    images that innerHTML inserts moves to the topic `limits`; each cut leaves a line or a pointer that an agent
    follows. The base is 6,139 B (cap 6,210 B), `limits` 2,179 B (cap 2,250 B), `nav` 3,460 B (cap 3,531 B). Why:
    agents copy this example, and a rebuild on each snapshot takes the focus and the scroll place away, against the
    owner's goal "return exactly where you were". `docs/history/architecture-16.md` item 55.

## The note's button (2026-12-23)

116. *Status: live.*
    The "Open as member" button of the refusal note works only 500 ms after it shows (`NOTE_ARM_MS`); until then it
    is disabled. The owner's choice (Q11: "Затримка 500 мс для «Open as member»"). Why: a page can make the note
    appear over its own content within the person's last tap's activation, so a tap that the person aimed at the
    page could land on the button; a person who wants the button sees it first. `ARCHITECTURE.md`, 9.13 item 7 and
    15; `docs/history/architecture-16.md` item 56.

## Cards in chat (2026-12-23)

117. *Status: live.*
    A card appears in the chat only when an artifact is created the first time (`kartka_publish`), or when the person
    asks for it (`kartka_show`). Every other change is silent: `kartka_edit` has the plain model-only `_meta` and
    names no viewer, and the card already in the chat updates itself through its socket (a `reload` brings the new
    rev). `kartka_publish` only creates: its replace mode moves to `kartka_edit {ref, base_version, files, replace:
    true, title?}`, through the same `publishReplace`; `replace` does not combine with `edits`, `path` or `delete`,
    and takes no `links` (`link_create` makes them): `kartka_edit` with `links` is refused as `invalid`, never
    dropped without a word. `kartka_publish` with a `ref` or a `base_version` is refused as `invalid` and creates
    nothing; the reason names the new call. Both schemas are loose objects, so zod keeps the keys that the tool
    refuses, and tools/list does not list them. `CARD_TOOLS` is `kartka_publish` and `kartka_show`; the viewer still
    reads a `kartka_edit` result for a card that an older server mounted. The guide tells the agent
    to call `kartka_show` only when the person asks. The owner connects the connector again after the release, so
    claude.ai reads the new tool definitions. The owner's words: "Тобто картку відкривати я маю тільки за запитом і
    все... вона має відкритися або тільки після того, як ми її створили перший раз, або за моїм запитом. Все." ("So I
    should open the card only on request, that is all... it must open either only after we created it the first
    time, or on my request. That is all.") Why: the host mounts a new card after every call of a tool whose
    definition names the viewer, and the model cannot turn that off for one call, so each edit, and each full
    republish by `kartka_publish`, added one more card of the same page to the chat. The card that is already there
    shows each new version anyway, so the extra cards only took space. This changes decisions 43, 54 and 55.
    `ARCHITECTURE.md`, 7, 7.1, 9.7 and 15; `docs/history/architecture-16.md` item 57.

## The owner token leaves the address bar (2026-12-24)

118. *Status: superseded in part by 124 and 128.*
    No owner token stands in an address, in the page's bytes or in `history.state`. The owner's choice (Q8:
    "Прибрати (рекомендовано)", "remove it (recommended)"), with these answers:
    - Q1 a: card A is `/open/<A>`; card B opened through A is `/open/<B>?via=<A>`. At most one `via`; it must be an
      artifact id other than the path's id; other parameters are ignored, and the shell writes the canonical form.
    - Q2 a: an owner page has no "For agents" line. A person's link page keeps the static line, which names no URL:
      no token URL is painted on screen.
    - Q3 a: when the 12 h owner token ends, the page shows "Session ended" with "Sign in again", which is
      `location.reload()`. While the Access session lives, the reload mints a new token with no prompt.
    - Q4 a: an old owner address (`/<id>/o…/`, `/<B>/<A>~o…/`) keeps working for the tabs that were open; the shell
      replaces it with the `/open/…` form at once, with the same entry and state. Amended by the final review of
      2026-12-24: the Worker answers a load of such a path with 302 to its `/open/…` form (the fragment stays), so
      the page never runs a token from its path; the shell's own replace stays for an entry that Back or Forward
      reaches with no load.
    - Q5 a: an editor of B who is not a member of A and opens `/open/<B>?via=<A>` is sent to their own `/open/<B>`.
    - The token does not go in a `<meta>` of the page (the scout's first design): the page asks the same address for
      it with one same-origin `fetch` that carries the header `Kartka-Request: owner-token`. The Worker answers it
      only with `Sec-Fetch-Site: same-origin`, or none in Safari before 16.4 (and the Access cookie, as every
      `/open/*` request), as JSON with
      `Cache-Control: no-store`, `Cross-Origin-Resource-Policy: same-origin` and no CORS header. A navigation or a
      saved page cannot send a custom header, and another site's script needs a preflight, which gets no CORS
      answer. The path keeps two segments, so the Access destination `/open/*`, the cookie's path, the `/mcp` routing
      and the 404 of `/open/<id>/x` stay as they are.
    - The token lives in memory only. The deck holds the owner root and gives a rebuilt card its token from it; an
      owner address of another root reloads, so the Worker maps it. A person's own link URLs do not change.
    Why: the owner token is 12 h of owner rights. In the address it went out with Safari's Share, a copied address, a
    screenshot of the loader, the browser's history, autocomplete and synced tabs. The token request costs one more
    Worker request and one DO request on each load of an owner page. A browser that sends no `Sec-Fetch-Site`
    (every engine since 2023 sends it) cannot sign in. This changes decision 110: "Open as member" now lands with no
    redirect. `ARCHITECTURE.md`, 4.4, 9.13, 10.2 and 15; `docs/history/architecture-16.md` item 58.

## The server stays silent to link holders (2026-12-24)

119. *Status: superseded in part by 124.*
    A person's link learns no reason why it stopped working. The owner's choice: "3 екрани + сервер мовчить"
    ("three screens, and the server stays silent"), with these answers:
    - O1 a: the one answer reuses the words of a refused follow (4.11 item 7). The socket gets `bye revoked` and
      close 4000; HTTP gets 404 `{"error":"not_found"}` or "Not found."; a page's error code is `revoked`. No new
      wire value: open tabs from before keep ending for good.
    - O2 a: a link, owner or follow token that fails its check on `/ws` gets the same `bye revoked` and 4000 from the
      Worker at once, with no DO, so the shell shows "This link doesn't work" and not "No connection". A view session
      (the chat) keeps the 401. An owner token whose MAC holds and whose exp passed gets `bye expired`.
    - O3 a: the owner sees "Session ended" with "Sign in again" for every end but the trash; the trash shows "This link
      doesn't work" with no button (Sign in again would loop there: `/open` mints a token for a trashed card).
      Amended by the final review of 2026-12-24: the owner's card B through A (`/open/<B>?via=<A>`) whose path is
      cut (A lost the link, A is in the trash, the owner left A) ends `revoked` or with close 4000. Sign in again
      would loop there too: `/open` checks only the membership of A and mints the same token. Before its `exp` it
      shows the words of a refused switch, "This card is not open through links." with "Open as member" to
      `/open/<B>`.
    - O4 a: MCP with a person's link as `ref`: a member of that card hears the real reason (`revoked`, `expired`,
      `trashed` with its hint); anyone else that Access admits gets `not_found`, as a bare id gives them. This costs
      one more DO request, only when such a call fails.
    - O5 a: `data.json` answers a bad id or a bad token with the same JSON 404 as a dead link. With a bad query, a
      bad token gets the 400 of a real token; `index.md` does the same.
    - O6 a: a page's error code for a link holder's ended link is always `revoked`.
    - Owners and members keep the real reasons everywhere else: owner tokens on every route, members' chat cards,
      `kartka_trash`, its restore, `link_revoke`, `link_list` and MCP with a bare id. In chat a view session of a
      person's link (`vl`) hears what the link hears, also when a member of the card opened it; `viewer_open` makes
      no extra DO request. A member who wants the reason opens the card by its id (`vm`) or asks through MCP (O4 a).
      The first version signed a member bit into such a session (`vr`). The review of 2026-12-24 removed it (option
      B): one token kind less and one DO request less on each such call, for a reason that the member can get
      another way.
    - The reason stays hidden, but a forged token can still be told from a real one that is dead: on `/api` (401
      and 404), on the share URL, by the rate limit and in an MCP `ref`. Only a person who held the real link sees
      the "dead" side, so it tells nothing new (`ARCHITECTURE.md` 8).
    The shell has three end screens, as text: "This link doesn't work." (a link holder also reads "Ask the person who
    shared it for a new link."), "No connection.", and for the owner "Session ended." with "Sign in again". Why: the
    server told a link holder "revoked", "expired" or "deleted", so a person whose link was revoked learned that the
    owner had revoked it, and a forged link showed "Offline", then "Cannot connect", instead of an end. The cost: the
    word `revoked` still stands on the wire for every cause, and an old tab says "Link revoked." until it reloads.
    This changes the note of 4.11 item 7 that an open follow socket could still hear `expired` or `deleted`.
    `ARCHITECTURE.md`, 4.7, 4.11, 5.4, 8, 9.7, 10.2 rule 18 and 15; `docs/history/architecture-16.md` item 59.
## The share panel's links (2026-12-23)

120. *Status: live.*
    The owner's shell lists, makes and revokes the card's share links, for the share panel. The first version
    (2026-12-23) had three bearer routes, `/api/<id>/links…`, that took the card's own owner token. The owner's
    answer of 2026-12-24: "Як у макеті, через Access" ("as in the mockup, through Access"). So before any release
    the panel asks the owner address itself, as the shell asks for its token (decision 118):
    - `GET /open/<id>` with `Kartka-Request: links` lists the card's links: every working link with its URL (the
      Worker mints it) and the links that ended last, with no URL. A `POST` there makes or revokes one. No member
      email.
    - Only Access authenticates it: the member's session cookie, or the member's Access OAuth token (an MCP
      client's, which reaches no more than the MCP link tools). An owner token has no part in it, and the DO's link
      methods answer an owner token and a member's view session `not_found`. The Access email must be a member
      (author or editor) of the card in the path; anyone else, a member of another card included, gets the plain 404
      of `/open`.
    - Only the shell's own page may ask: the fetch metadata, and on a POST an `Origin` equal to the shell's origin,
      because the cookie alone authenticates the write. Anything else is the plain 404, with no DO request. No answer
      has a CORS header.
    - Each call takes one slot of a fourth rate budget per member, `links` (`k:m:<mid>`), after the member check.
      MCP takes none.
    The requests, their headers and answers: `ARCHITECTURE.md` 4.4 and 9.14.

    The answers of the first version that stay (the recommended answers of the 2026-12-23 scout):
    - Q7 a: the author and the editors share, as in MCP.
    - Q8 a: at most 100 working links per card (revoked and expired links do not count), refused past that with
      `too_large`. Each create keeps the 200 links that ended last (by the time they ended, not by `created_at`) and
      deletes the older ones, so a card holds at most 300 link rows.
    - Q9 a: the cap is one DO rule, so it applies to MCP `link_create` too.
    - Q10 a: the 366-day bound of `expires_in` also holds in the DO.
    - Q15 a: a revoke keeps the row in the list. A repeat revoke sends the cut again.
    - Q16 a: the list gives every working link and the 20 that ended last.

    MCP and the panel share one module of checks (`apps/core/src/domain/sharing.ts`, worded by `edge/share-links.ts`);
    the MCP keys and reasons stay. The person check refuses every control character (C1 too), the line and paragraph
    separators and the format characters (bidi, zero-width), except the joiners U+200C and U+200D, and text that is not
    well-formed UTF-16 (a lone surrogate), with `field: "person"`, for MCP and the panel, and in the DO. It is no full
    guard: right-to-left letters, combining marks and blank-looking letters still pass, so every surface shows a person
    as plain text. The bounds that the first version had for owner-token callers went with its routes: the required
    expiry, the mark of the links that a member's tokens made and their revoke when the member goes, the cap of 50 per
    member, the DO's strict count, and no fan-out on a token's repeat revoke.

    Why: the owner shares from the card itself, not only through an agent. After decision 118 an owner token leaks
    only through the developer tools (a HAR file) or a tab opened before 118. A leaked token could still read every
    link URL with no trace, and make or revoke links, for its 12 hours; that silent read was the main risk. Access
    closes it: a token alone reaches no link, in the Worker or in the DO. The cost: each panel call is two DO requests (the
    member, then the method), and the panel needs a live Access session. This changes decisions 17, 20 and 114
    (three budgets become four). `ARCHITECTURE.md`, 4.1, 4.2, 4.4, 7.1, 8, 9.10, 9.14, 10.2, 11 and 15;
    `docs/history/architecture-16.md` item 60.

## The base of the chrome: look and language (2026-12-24)

121. *Status: superseded in part by 123 and 124.*
    The shell's chrome gets one design base and the phone's language. The owner answered the scout of the UI base
    (2026-12-24) with "a" to Q2-Q6, Q11-Q14, Q17 and Q18, and gave the language list of Q1:
    - Q1: English (the base and the fallback), Ukrainian, Slovak, Czech, Polish, German, French, Spanish, Italian,
      Portuguese, Dutch, Romanian, Hungarian, Turkish, Japanese and Chinese. **Never Russian** (and never
      Belarusian): a phone with only Russian gets English, and Russian then Ukrainian gets Ukrainian.
    - Q2 a: `zh` is Simplified (`zh`, `zh-Hans`, `zh-CN`, `zh-SG`). A phone set to Traditional (`zh-TW`, `zh-HK`,
      `zh-Hant`) goes on to its next language, else English.
    - Q3 a: Brazilian Portuguese (`pt-BR`) and Latin American Spanish (`es-419`).
    - Q4 a: the shell walks the phone's list (`navigator.languages`), by the primary subtag.
    - Q5 a: the chrome carries `translate="no"`, as it is in the phone's language already. The card stays
      translatable.
    - Q6 a: no manual language switch.
    - Q11 a: `shell.css` moves to `apps/shell/src/shell.css`; the build minifies it into `static/`.
    - Q12 a: a test pins the sizes of `shell.js`, `shell.css`, the viewer and each locale file, with room.
    - Q13 a: the page pads the safe areas at the top, left and right, not at the bottom.
    - Q14 a: the yellow status bar and the blue note get neutral colours of the tokens now.
    - Q17 a: Claude writes the 15 translations; the owner checks Ukrainian.
    - Q18 a: one file per language. It holds the shell's words now, and the share panel's later. Superseded in
      part by decision 123: the share panel's words are 15 files of their own (`s-<code>.<hash>.json`).

    The loader, the end screens, the back pill and the share panel are later stages (the first three are below; the
    share panel is still to come). The base keeps today's texts and screens (decisions 118, 119) and routes their
    words through the new table. What it adds: design tokens in `shell.css`, light and dark, with reduced motion; a
    light and dark chrome, while a card with no colour scheme keeps its transparent canvas; `html[data-state]` from
    the card's state; the words by key, one served file per language, immutable, that the card never waits for
    (early text waits at most 800 ms). The details: `ARCHITECTURE.md` 3.2 and 9.15.

    Why: the chrome was English only, with hand colours and no dark scheme, and a person reads a link's end screen
    in the moment that matters most. The words go by key and by file, so a later stage adds a screen without new
    plumbing, and an English phone loads nothing more. Russian is left out by the owner's choice. The cost: a
    non-English phone makes one more request on its first open (then the browser cache answers), and an early end
    screen can show for up to 800 ms later. The chat viewer stays English at runtime: it is inlined in Claude, and
    the shell host's static files send no CORS header for it (`ARCHITECTURE.md` 9.15).

    The toast and the motion (the second stage, approved in the mockups as messages A and motion A):
    - One toast at the bottom centre of the stage, over the card: "Offline", "Back online" and the deck's notes
      ("Open as member" keeps decision 116), one at a time.
    - "Offline" waits until the state has held 2 s, and "Back online" comes only after that wait. A socket
      that comes back at once shows nothing. The QA pass (2026-12-24) added this; the owner has not yet said yes.
      The cost: for those 2 s nothing says that writes wait. A reconnect slower than 2 s still shows both.
    - The card switch is a fade-through in CSS that shows the direction (`html[data-nav]`), with no View Transitions
      API; a 2 px line shows only while a switch takes more than 300 ms; reduced motion keeps only fades.
    The details: `ARCHITECTURE.md` 9.13 items 5 and 7.

    Why: a message at the bottom centre never moves the card, and one channel keeps two messages from fighting. The
    direction tells the person where they went. Without the 2 s wait, a drop with an instant reconnect (a fake socket in
    headless Chromium) flashed "Offline" and then "Back online" for 2 s; a phone tab that wakes up is the expected
    real case. The cost: about 4.8 KB more stylesheet (the pin goes to 10,240 B),
    and on iOS 16-17, which have no `hasUAVisualTransition`, a swipe back can animate twice. The offline sentence of
    the chat viewer stays, so the toast takes two lines on a 360 px phone in English (three in French or German).
    `ARCHITECTURE.md`, 3.2, 9.13 items 3, 4, 5, 7 and 13, 9.15, 10.1, 11, 12 and 15;
    `docs/history/architecture-16.md` item 61.

    The loader, the end screens and the back pill (approved by the owner in round 2 of the mockups, 2026-12-24: the
    loader Д «Картка» ("the card"), the back pill's fold Б «Ховається під шеврон» ("it tucks under the chevron"),
    the end screens and their words in the 15 languages):
    - The cold-open loader: after 300 ms without the first frame, a small card glyph; from 5 s it also says "Still
      connecting…". A card ready within 300 ms shows no loader.
    - Three end screens fill the page, calm and never red: "This link doesn't work." keeps its words; "No
      connection." adds "Try again", which makes no reload; "Session ended." keeps "Sign in again" (a reload).
    - The back pill floats at the top left of the stage, over the card, so nothing moves: a drawn chevron and the
      previous card's title. 3 s after it shows, it folds into a circle; a tap opens it again, and a tap on the open
      pill goes back.
    - The pill's corner check (the owner's choice А «Розумна», "smart", 2026-12-24). Open, the pill can hide the
      title of card B. So at each show the shell asks B's rt whether the open pill's rectangle is busy (`nav.probe`,
      answered by `nav.busy`): free, the pill opens and folds after 3 s; busy, or no answer, it shows folded and
      never opens by itself.
    - `--kartka-top`: when the card has a Back, rt sets it to the pill's room before the card's box shows, and the
      guide tells a header at the top left to take `padding-top: var(--kartka-top, 0px)`.
    The details: `ARCHITECTURE.md` 9.13 item 5 and 9.15 items 10 and 11.

    Why: on a slow network the person sees that the card comes; a fast open shows nothing new. An end screen says
    what happened and what to do, calmly, in one place. The pill takes no row from the card, and folded it hides less
    of it. The cost: `shell.js` 59,045 B (+2.4 KB), past the Q12 total of 57,915 B by 1,130 B, and `shell.css`
    14,773 B (+5.6 KB); the pins go to 60,000 B (21,000 B gzip) and 15,360 B. The pill's width moves a grid track,
    the one transition that is not opacity or transform. The end screen's look needs `:has()`. This changes decision
    109 (the bar). The end screens of decisions 118 and 119 get a look, and two of them one more line.

    Why the corner check: the open pill must not hide the title that a person reads first. A card that gives the
    room keeps the open pill with its title. A card that gives no room gets a circle, and the title stays seen. A
    page can lie in its answer; then it only opens or folds its own pill. The page learns two things that it did not
    surely know: that it has a Back (`nav.top`, and that it gets a `nav.probe`), and the pill's size, whose width
    follows the length of A's title (no text). It already saw part of it: `hit` and a `kartka:` open show that it was
    opened from a card. Both sides check each shape strictly: the page drops a bad `nav.probe`, and the shell
    answers `invalid` to a bad `nav.busy` and drops an answer to an old ask. The cost: `rt.js` 45,056 B (+1,422; the
    pin goes from 43,700 B to 45,200 B), `shell.js` 60,673 B (21,415 B gzip; the pin goes from 60,000 B to
    61,440 B, the gzip pin stays 21,504 B), `shell.css` 15,246 B. The guide's base is 6,142 B (cap 6,144 B, decision
    115): 16 other lines say the same in fewer words, and the `nav` topic gains the details (3,655 B). The MCP tools,
    their schemas and `_meta` do not change. `NAV_VERSION` and `BRIDGE_VERSION` stay 1. `ARCHITECTURE.md`, 9.12,
    9.13 items 5, 10, 11 and 12; `docs/history/architecture-16.md` item 65.

    The accent (round 3 of the mockups, 2026-12-24): Б «Графіт» ("graphite"). `--accent` is `#1d1d1f` with `#fff` on
    it in light mode, and `#f5f5f7` with `#1d1d1f` on it in dark mode (was `#0a60d8` and `#5cb8ff`). It colours the
    one action (Try again, Sign in again, Open as member), the focus ring and the 2 px line. Why: the owner's choice.
    The text on it has 16.8:1 in light mode and 15.5:1 in dark mode (was 5.7:1 and 9.8:1). `ARCHITECTURE.md`, 3.2,
    9.13 items 3, 4, 5 and 7, 9.15, 11 and 15; `docs/history/architecture-16.md` item 62.

## A link's end moves (2026-12-24)

122. *Status: superseded in part by 124.*
    In the share panel, a tap on a link's expiry ring opens a sheet (round 3, variant Г «Аркуш»): "Extend" with +1
    day, +7 days, +30 days and "No end"; a link with no end gets "Add an end" with 1, 7 or 30 days from now. The
    owner wants it in the panel only: no MCP tool changes, so the connector needs no reconnect. The link request
    (decision 120) gets a third op, `extend`:
    - Only the panel's steps pass (1, 7 or 30 days, or no end; `EXTEND_STEPS_S`), in the Worker and in the DO. A
      fixed set lets no fraction, NaN, negative or huge number through; a new step needs a server change. `from:
      "now"` starts from now, only for a link with no end.
    - The new end is at most 366 days after the DO's clock. Only a working link moves: an extend never revives a
      link. An ended or unknown link gets the answer of a revoke for an unknown id, because a revoke of an ended link
      answers 200 and so has no other answer to copy. A member hears the real reason of a refusal (decision 119).
    - The guards are those of create and revoke, and the editors extend as they revoke. A member's Access OAuth
      token (an MCP client's) can send it too, as it can send a create; so it reaches one op that is not an MCP
      tool. That is no new power: `link_create` already makes a link with no end, or with any end up to 366 days.
    - The link token does not change: it holds no end (4.2), so the `links` row is the only authority, and the
      person's URL keeps working. The DO reads, checks and writes the row in one synchronous run.
    - Open sockets of the link get the new end, and a follow socket through it opens again once, so card A vouches
      with the new end (best effort; a lost fan-out ends at the old end, or at the recheck at 12 hours).
    - No log: create and revoke write none either.
    The op's body, answers and refusals: `ARCHITECTURE.md` 9.14.
    Why: the owner gives a person more time without a new URL to send, and the person's open tab keeps working. The
    cost: a change of the end makes the follow sockets through that link open again once. The fixed set ties the
    server to the panel's steps. `ARCHITECTURE.md` 4.4, 4.11 item 9, 8, 9.14 and 11;
    `docs/history/architecture-16.md` item 63.

## The share panel (2026-12-24)

123. *Status: superseded in part by 124.*
    The owner's shell gets the share panel: the owner makes, sends, lists, extends and revokes the card's links
    from the card itself. The owner chose these variants in round 3 of the mockups (2026-12-24):
    - Structure А «Спершу створити» ("create first"). The sheet opens on the form: the name, the access and the
      end, then "Create". After it comes "Link ready". Under both is one row, "Active links n ›", which pushes the
      list into the sheet with a back arrow.
    - The trigger В «Ланцюжок» ("the chain"). A round glass button at the top right of the stage, with a link-chain
      icon and the label "Share". It shows only on the owner's own card: level `owner` and the card's own owner
      token. A person's link, a follow card of another root and an end screen show no trigger.
    - The end В «Кільце» ("the ring"). Each row has a ring that empties as the link's time goes, and ∞ for a link
      with no end. The ring is a button: Г «Аркуш» ("the sheet"). A tap opens the link's details as a sheet from the
      bottom, over the panel: the big ring, the time left, the end, the creation, Extend (decision 122), Copy link
      and Revoke.
    - The access А «Слово» ("the word"): "View" or "Edit data" under the name.
    - The name А «Недавні імена» ("recent names"): chips of at most 8 names of the card's links, the newest first.
      Typing filters them. A tap fills the name.
    - The close А «× і дотик поза» ("× and a tap outside"): the × button, a tap on the scrim, and Esc. Esc in the
      details or in a revoke confirm closes only them.
    - The QR code А «Так, за кнопкою» ("yes, behind a button"). "Link ready" has a QR button. The code takes the
      place of the words in the same box, so no button moves.
    - The accent Б «Графіт» ("graphite"), the same as the chrome's (decision 121).

    How:
    - The panel loads only when the owner needs it. `share.<hash>.js` and `share.<hash>.css` load on the first tap
      of the trigger. The panel's words are 15 files of their own (`s-<code>.<hash>.json`), which `share.js` gets
      when the sheet opens. English is in the code. A person's link and the chat viewer never load these files.
    - One client sends the link request of decisions 120 and 122: `apps/shell/src/share/links.ts`. The panel, the
      probe and core's route test use it. It sends no token.
    - An extend goes once per tap. The client never sends it again by itself: the op has no request id, so a second
      request after a lost answer would add the time twice. A 404 of an extend or a revoke loads the list again.
    - "Link copied" is a toast in the sheet's top layer, at its foot. While the details are open, it shows just above
      their top edge, so it covers no date and no button.

    Why: the owner's choices. The owner makes a link in one step and sends it at once; the list and the details are one
    tap away. The cost: `share.js` about 43.8 KB (16.6 KB gzip) and `share.css` 24.9 KB, for the owner only and after a
    tap. `shell.js` grows by about 1.5 KB for the trigger and its loader. The panel's words need a review by a native
    speaker in each of the 15 other languages. `ARCHITECTURE.md` 9.14, 9.16 and 11; `docs/history/architecture-16.md`
    item 64.

## The refactor (2026-12-24)

124. *Status: live.*
    The code is rebuilt on a few shared models: each fact has one home, and no test keeps copies of it equal. People
    and agents see the same product. The owner approved the plan for the refactor (it is not in the repository; this
    entry keeps its answers) with the principle "no half measures: everything clean and quality", and answered its 14
    questions on 2026-12-24. Four rules were fixed before them:
    behaviour stays the same for people, except the items below; the MCP tool interface (names, parameters, answers)
    does not change; storage changes only by an approved migration; the work starts after the release of 2026-12-24.
    The answers, with the item ids (B…, MG…) that the commits and the tests name:
    - Q1: the size pins stay as small as they can, but a function is never cut to fit. Each browser model is
      measured, and dead code goes first. A pin goes up only when a function needs it, with the reason in a decision.
    - Q2: the wire and the facts that both sides use live in `packages/proto`, the hosts and the address model in a
      new `packages/site`. The shell never imports `apps/core`.
    - Q3 (B1): the alias mechanism goes, early: the alias tables, `/mcp` and `/open` on an alias host, the old image
      path shape, the alias branches of `isOpenUrl` and `parseRef`, and the alias steps of provision and release.
      The config refuses an `aliases` key. Every host but the two answers 404 on these paths.
    - Q4 b (B2, B3): an owner token works only on `/ws` and `/api`. On `data.json`, `index.md`, the text view and the
      preview title, an owner token, alone or as the root of a follow, is a bad token, with no rate slot and no DO
      request. An MCP `ref` that is an owner-token URL acts as the bare id, so MCP acts as the Access member. The
      Worker's 302 of an old owner address (decision 118) goes too: such an address gets the answer of a dead link,
      and the shell shows "This link doesn't work." and never runs the token. The shell's own replace of such an
      entry goes with it. So a member's read and title budgets (decision 114) have no route any more; its follow
      budget stays for `/ws`.
    - Q5 (B5, B6): two bridge messages that nobody read go, early. The shell posts no `state` notification
      (`{online, pending}`) to the page: rt never read it. rt sends no `ui.resize` by link, because the link shell
      dropped it; rt measures the content height only for chat, after the port brings a base.
    - Q6 (MG1, MG2, MG3): every migration candidate is approved, each as its own release after the refactor release:
      - MG1: the card edges and `reach` move out of `meta` into an `edges` table (decision 88). *Status: built,
        rehearsed; released in its own release* (decision 125).
      - MG2: the counters `page_rows` and `agent_uploads`, which `meta` held as JSON, move into a typed table.
        *Status: built, rehearsed; released in its own release* (decision 126).
      - MG3: the `files` columns get `NOT NULL`. *Status: built, rehearsed; released in its own release* (decision
        127).

      Each one is rehearsed first: offline on the frozen seed of the stored rows; in local workerd with the old build,
      then the new one, then the old one again, which must refuse; then live, with the logs watched for 24 hours. A
      migration has no rollback: `migrate()` refuses a DO whose stored `schema_version` is newer than the code, so
      only a forward fix is possible. The orphan `shell_links` meta rows need no migration: the Worker's deployment
      list shows that the builds which had that key (commits b04402d to d9fd7a4) never ran live.
    - Q7 (B8): a malformed MCP call gets JSON, `{"error": "invalid", "field": …, "reason": …}`, under the 10,000 B
      cap of every other MCP error (zod parses the arguments inside the tool's run). Before, the SDK answered in
      plain text with every issue and no cap: a `data_write` with thousands of bad ops answered hundreds of KB.
      tools/list does not change, so the connector needs no reconnect.
    - Q8: the small behaviour items, each one commit with its test first:
      - B4: a history entry from before 9.13 (with no run key `r`) is refused, so a top reload of such a tab opens
        the card as a first open.
      - B7: rt intercepts an external link in the bubble phase on `window`, in one link router, so a link that the
        page cancelled stays cancelled. Before, rt opened it anyway.
      - B9: the error answers of `/ws` send `Cache-Control: no-store`.
      - B10: the DO of an id that was never created writes nothing; only `create()` runs the migrations. So ids
        from `kartka:` edges, fan-outs and random refs leave no tables.
      - B11: the DO's trash, restore and member methods refuse owner tokens and view sessions with `not_found`,
        through one member-only guard, as the link methods do (decision 120).
      - B12: the share panel loads its words as the chrome does: a file that comes late still applies, with one
        retry when the page is back online.
      - B13: the cap notice of the share list uses the real `working_max`.
      - B14: one clipboard fallback field, not two.
      - B15: the unused keys `shareDone` and `shareFor` and the `viewer` tables that nothing loads go from
        `apps/shell/i18n`. A tab that was open at the deploy shows its panel in English until a reload, because
        the files get new names.
      - ~~B18: the guide and `kartka.d.ts` no longer say that `localStorage` does not work or does not persist: rt
        keeps it per link. The owner reads the new sentence first.~~ Replaced by B24 (below).
      - B21: the design tokens that only the share panel uses (about 15, light and dark) move from `shell.css` to
        `share.css`, so a link holder no longer downloads them.
    - Q9 a: the history in the docs moves, frozen, to `docs/history/`: the old section 16 of `ARCHITECTURE.md`, the
      records of the old modules file and the run logs of `docs/DEV.md`. This file keeps its numbers and the owner's
      answers, and gets a status on each entry and an index.
    - Q10 a: GitHub Actions run the checks on every push, with the example config. `pnpm release` runs `pnpm check`
      first and writes the release tag `r-YYYY-MM-DD[-label]`. Biome formats and lints the code. The workflow file
      goes to GitHub only after the owner says yes to that push.
    - Q11: code that exists only for old clients (an old rt in an open tab, a chat card that an older server
      mounted) goes now; it is not kept for a release. The compatibility between the Worker and the DOs for one
      release stays, because during a deploy old DOs run beside the new Worker.
    - Q12 a: the browser probe runs against the real Worker in local workerd, and its old builds come from the
      release tags. A browser for a test starts only with `--use-mock-keychain`.
    - Q13 a: smoke checks the owner routes after each deploy. It reads and checks the refusals: the token request,
      the links list, a POST with a wrong `Origin` (404) and the COOP header. It also writes on the smoke card: it
      creates a link, extends it by one day and revokes it, and then moves the card to the trash. The live check
      scripts move into the repository.
    - Q14: one refactor release at the end (the early items, the refactor, the behaviour items and the docs), then
      the three migrations, each as its own release.

    The new share panel, chosen in a new round of mockups (2026-12-24) and built within the refactor:
    - The link screen А «Екран у панелі» ("a screen in the panel"): one screen per link, pushed inside the panel,
      after "Create" and on a tap of a row.
    - The rows А «Шеврон ›» ("the chevron"): the whole row is one button to the link screen. It shows the avatar,
      the name, the level and the term, the ring (a status only, no longer a button) and a quiet ›. The row has no
      Copy. On a PC it has a hover state.
    - The end А «Рядок і кнопка» ("a line and a button"): no grey box. The ring, "N days left" with "until <date>",
      and one quiet "Extend" pill. The four choices (+1, +7 or +30 days and "No end", or "Add an end") show in place
      only after the tap; on a PC, as a small menu. "Created …" is a small line at the foot of the screen. The
      server does not change: the steps of decision 122 stay.
    - The swipe А «Як в iOS» ("as in iOS"): the sheet follows the finger and rests at two heights, fitted and full.
      A sheet at the top closes upward and goes full downward; a sheet at the bottom does the mirror.
    - The PC А «Поповер від кнопки» ("a popover from the button"): on a PC the panel is a popover of about 400 px
      under the chain button. Its views push inside it, and the details show in place. Esc, a click outside and ×
      close it.

    One more item, B23 (approved 2026-12-24): on the content host, a `Range` that starts past the end of a file
    answers 416 Range Not Satisfiable with `Content-Range: bytes */<size>` and no `immutable`, from the cache too.
    Before, a cache hit answered 200 with an empty body and `immutable`, so a browser could keep an empty file. One
    commit, its test first.

    One more item, B24 (approved 2026-12-24), replaces B18: a page keeps its device state as it does in a browser.
    There is one store and one API, the standard `localStorage`. Under it, the shell keeps one map per page in its
    own `localStorage`.
    - It is synchronous. Its values are ready before the page's first script runs, by link and in chat (the chat
      viewer also gives the frame the name mirror).
    - Each page has 64 KiB. A `setItem` over that throws the standard `QuotaExceededError`.
    - By link, the values stay on this device for this page. In chat, they stay while the card is open.
    - `sessionStorage` lives while the tab is open and survives a new version. It is the shell's memory, mirrored
      the same way.
    - Other tabs of the same page get the standard `storage` event.
    - `kartka.use("local")` and the `LocalStore` type go. No page of the owner uses either: all 10 real pages and
      the mockups were checked.
    - The shell drops the old data of both old stores once. Only the theme setting of the mockups is affected.
    - The guide and `kartka.d.ts` say this in one short true line.

    Why B24: the owner asked "why two ways of saving, if there can be one, ours", and asked for one general way that
    covers the most cases and stays flexible, concise and beautiful.

    The answers of 2026-12-25, each in the refactor release:
    - B25 («Лагодити», "fix it"): a tap on a `kartka:` link sometimes did nothing. In Chromium the frame is in
      another process, and the tap's activation reached the top up to 14 ms after the page's `nav.go` (2.5–4.5 % of
      Enter presses on desktop Chrome and Edge, more on a slow phone). A switch now needs the top's activation at
      `nav.go` or within `NAV_GATE.lateMs` (200 ms) after it, in the deck and in the chat viewer. Decision 113 holds:
      with no activation, nothing switches.
    - The PC А extras («Усе як у макеті», "everything as in the mockup"): on the link screen, "Copy link" and "Revoke
      link" in full words on a PC; ⌘C (Ctrl+C) or Enter on the focused link field copies; the link shows without
      `https://` (a copy gives the whole link); "Opened N times" («Відкрито N разів») in the footer line, on the phone
      and on a PC, as a plural message in each language (ARCHITECTURE 9.16 item 3). The PC А keyboard model (Esc, the
      Tab order, arrows as radios, Enter) is part of the design. The same answer takes four items of the PC chrome from
      the mockup's «Решта на ПК» ("the rest on a PC") tiles, each only on a PC window: the toast sits at the bottom
      left, 16 px in and at most 360 px wide (ARCHITECTURE 9.13 item 7); the end screen's icon is 28 px; Try again shows
      the retry icon (rotate-cw) before its words; and the hint "or press R" (`orPress`, the key in a `<kbd>`) shows
      under it (ARCHITECTURE 9.15 item 11). A phone keeps the toast at the bottom centre, the 32 px icon and no hint.
      Claude wrote the hint's words in the 15 languages: the owner checks Ukrainian, and the other 14 wait for the
      native review (VERIFY V36).
    - B26: for that count the server adds `Kartka-Request: opens` on `/open/<id>`, which answers each link's opens
      from the opens log. It is additive and lazy: the panel does not wait for it.
    - The term under one day reads «Ще 18 годин» ("18 hours left"), in the same frame as «Ще 6 днів», with the date
      beside it; not "Expires today" or "Expires tomorrow".
    - B27 («Лагодити»): on `/api`, a storage (R2) failure while the body streams answers 502 `unavailable`, which a
      client may retry, not 400 `invalid`; a bad request stays 400.
    - B28 («Відвоювати максимум», "win back the most"): the refactor had raised the `shell.js` gzip pin from 22,400 B
      to 23,168 B, and 320 B of the rise paid for structure (the Shell split into its parts), which Q1 does not
      allow. The bytes are won back with the same structure and the same function, and every pin then came down to
      its size rounded up to the next 64 B (`scripts/build/sizes.ts`):
      - The link shell drops the code that only the chat viewer runs (`CHAT_ONLY` in `scripts/build/build-lib.ts`,
        esbuild `dropLabels`): the page's HTML load with its chat CSP document, which `shell.js` had carried since
        before the live tag, and six smaller chat-only statements: -2,542 B (-1,107 B gzip). The viewer's build, the
        tests and the type check keep them.
      - Two small code shapes: the four navigator cases of the Shell's dispatch are one, and `parseCall` refuses
        through one local helper: -190 B (-24 B gzip).
      - Thirteen members of the share view are mangled, and `shell.js` takes the short names first: `share.js`
        -231 B (-56 B gzip).

      | bundle | live tag r-2026-12-24-pill | before (refactor 2f51e2f) | after | pin, before -> after |
      | --- | --- | --- | --- | --- |
      | `shell.js` | 62,153 B | 63,398 B | 60,666 B | 63,488 -> 60,672 B |
      | `shell.js` gzip | 22,019 B | 23,165 B | 22,036 B | 23,168 -> 22,080 B |
      | `shell.css` | 16,734 B | 17,222 B | 17,222 B | 17,408 -> 17,280 B |
      | rt (characters) | 45,056 | 43,856 | 43,856 | 45,200 -> 43,904 |
      | the chat viewer | 58,639 B | 58,481 B | 58,309 B | 60,000 -> 58,368 B |
      | `share.js` | 43,871 B | 44,290 B | 44,059 B | 46,080 -> 44,096 B |
      | `share.js` gzip | 16,611 B | 17,583 B | 17,527 B | 17,664 -> 17,536 B |
      | `share.css` | 24,995 B | 26,496 B | 26,496 B | 26,624 -> 26,560 B |
      | the largest `l-*.json` | 1,131 B | 1,121 B | 1,121 B | 1,200 -> 1,152 B |
      | the largest `s-*.json` | 2,454 B | 2,726 B | 2,726 B | 2,816 -> 2,752 B |

      What still lies above the live tag pays for function:
      - `shell.js`, 17 B gzip (its bytes are 1,487 B below the tag): B24, device state as in a browser (the one
        store, the tab's own session, eviction that spares the open pages, the memory fallback; its two finishes
        added 228 B and 259 B gzip), and B25, the tap's activation gate (about 90 B gzip). The structure of the refactor
        stays in the code (the Shell's parts, the one address grammar, the card's state and the deck's card life, the
        method checks, the seams; about 580 B gzip by the byte ledger): the cut above pays for it, not a pin.
      - `share.js`, 916 B gzip (188 B): the new share panel of this decision (the link screen, the rows, the end
        with Extend, the PC popover and the sheet gesture of `apps/shell/src/ui`), B26 and the open count as a plural
        message (120 B gzip).
      - `shell.css`, 488 B: the PC chrome of the PC А extras (the hover states, the end screen and the toast on a PC
        window, the retry icon, the `orPress` hint), after B21 moved the share panel's tokens out.
      - `share.css`, 1,501 B: the new panel's styles, the sheet's and the popover's (`ui.css`), and B21's tokens.
      - The largest `s-*.json`, 272 B: the new panel's words and the forms of the open count.
      - rt, the viewer and the largest `l-*.json` are below the tag.
    - B29 («Так, завантажити», "yes, download"): Biome formats and lints the code (Q10 a). `@biomejs/biome` 2.6.12
      is an exact root dev dependency from registry.npmjs.org; its platform binaries, such as
      `@biomejs/cli-darwin-arm64` 2.6.12 and the Linux one that CI uses, are its optional dependencies. The lockfile
      gained only `@biomejs/*` entries. `biome.jsonc` holds the choices, each with its reason:
      - The format is the code's own: two spaces, double quotes, semicolons, trailing commas, `(x) =>`, quoted keys
        kept quoted (the build mangles only unquoted names), and 120 columns, the width the comments wrap at. About
        96 % of the code lines already fit 120. A wider line would not match the code: 140 columns still changes 352
        files and 160 columns 307, against 419 at 120.
      - The import order stays the code's. Sorting moves 333 files and the order of the modules in each bundle:
        `shell.js` gzip goes from 22,036 B to 22,152 B, over its 22,080 B pin.
      - Not formatted: the docs (prose wrapped by hand), the style sheets (one short rule to a line, which Biome's
        CSS formatter cannot keep; they are still linted), and `packages/proto/src/page-api.ts`, which the MCP guide
        serves byte for byte as kartka.d.ts. Not read at all: every `frozen/` copy, the goldens, the probe's
        recordings, the files a script writes (the sameness baseline, the byte ledger, the storage seed, the lockfile)
        and the wrangler template.
      - The lint is Biome's recommended set. A rule is on where the code keeps it today. Nine rules are off
        everywhere: they name the code's own idioms, or their fix would change a built file (`useLiteralKeys`:
        a quoted name is never mangled; `useImportType`: under `verbatimModuleSyntax` the fix drops a module load).
        Other rules are off only in the files that need it (the `CHAT:` labels that the link build drops, false hits,
        the tests' hostile inputs). No lint fix was applied: a fix is a code change, made in its own commit with its
        test.
      - `pnpm format` writes the format and `pnpm lint` prints the findings. The first step of `pnpm check`, and so
        of CI, is `biome ci --error-on-warnings`: it changes nothing, and a warning fails it.
      - One commit holds only the formatter's output (`style: biome format`, 419 files). Every browser file and
        every generated module stayed byte-equal (`pnpm sameness`). The Worker bundle grew 2,714 B of whitespace:
        wrangler does not minify, and esbuild keeps the line breaks of object and call literals. With the
        whitespace removed, both bundles hash the same.

    Two finishes within the items, from the review of 2026-12-25:
    - B24: no write is lost unseen. When the browser refuses a write for want of room, the shell removes the areas
      of other pages, least recently used first, and tries again; what even that cannot store lives in the shell's
      memory for the document's life, as in a private window. By link, `sessionStorage` is the tab's own
      `sessionStorage`, so it also survives a top reload. A frame's name names its page, and rt reads only its own
      page's areas. The final review's blocker 1 (2026-12-25) adds the last rule: eviction never removes the area of
      a page that is open in any tab or kept in a deck (each card holds a shared Web Lock named by its page; without
      the Locks API nothing is evicted), it runs only on a quota error, and an area the host lost while a frame holds
      it is stored whole at the frame's next write, so no page ends with a part of its area. This is function, so
      the shell.js pins rose for it (decision 124 Q1): 63,000 -> 63,488 B and 23,040 -> 23,168 B gzip; it adds
      567 B (259 B gzip), and shell.js is 63,398 B (23,165 B gzip) on refactor b97900c (`scripts/build/sizes.ts`).
      B28 then lowered every pin.
    - B7: an outside link that the page did not cancel opens through `link.open`, also when a page handler stopped
      its propagation, and so does a download link to another origin: the frame never follows an outside link
      itself (in the sandbox that is blocked or replaces the card). A cancelled one still opens nothing. This keeps
      the behaviour from before B7 for a stopped click.

    Why: the owner asked for a mature architecture, not layers built on layers. One home for each fact removes the
    hand copies and the tests that keep them equal, and the early deletions free the bytes that the rewrites need.
    Each item is small and lands with its test first; only the migrations touch stored rows, and each gets a release
    of its own. The cost: an owner address from before decision 118 now shows a dead link; a tab from before 9.13
    reopens as a first open after a reload; each migration removes the rollback of its release; smoke writes on the
    live smoke card at each deploy; the old local data of every page is dropped once (B24). This changes decisions
    50 (B24: the local maps that browsers hold under `art:local:<id>` and `art:localStorage` are dropped once), 62
    (the alias hosts), 69 and 114 (a member's reads and title on the path routes), 88 (an owner root on the path
    routes, and MG1 moves the edges), 118 (Q4 a: the old owner addresses), 119 (owner tokens on the path routes), 121
    (B21: the share panel's tokens; on a PC, the toast's place and the end screen), 122 (the sheet of the extend) and
    123 (the ring is no longer a button; a row opens the link screen; the panel on a PC; the open count), and 106 and
    113 (B25: the tap's activation may come up to 200 ms after `nav.go`).

## The storage migrations (2026-12-25 and 2026-12-26)

125. *Status: live.*
    MG1 (decision 124 Q6). The card's edges and its reach move out of `meta` into their own table, `edges`: the
    Artifact schema goes from version 1 to 2. The owner approved the move; the layout below follows from it, the owner
    did not choose each part.
    - One row per edge of the current version: `id` the target card (the primary key), `n` its place in link order,
      `voucher` the email of its voucher or NULL. One more row, id `*`, holds the reach (`view` or `data`): no card id
      has that form, so the reach is in the same table and is never an edge. No reach row: not reachable.
    - The migration moves each `[id, voucher]` pair of the meta key `links` with its place, and the meta key `reach`
      to the reach row, then deletes both keys. It runs once per card, at its first wake on the new code, in the one
      transaction of `migrate()`. A value that is not a JSON array moves nothing, and a repeated id keeps its first
      place, so no stored value can make it fail. The read keeps the old checks (an id, an email or NULL, at most 100).
    - `vouch` reads one row. A commit writes only the rows that change, so the same list writes nothing; a changed
      list writes one row per edge that is new, moved or gone (before: one meta row for any change).
    - The release that ships MG1 also drops the shell's one-release sweep of the stores from before B24 (the
      `art:local:<id>` keys): no tab still runs a shell from before B24. shell.js goes down by 107 B (39 B gzip).
    - It is its own release. Before it, the rehearsal ran: offline on the frozen seed of the refactor and on a seed
      that the previous release wrote (an empty card, a full card, reach without edges, 100 edges, edges to a trashed
      card), and in local workerd (the old build, the new one, the old one again, which refuses). The release has no
      rollback: the old code refuses a card at version 2, so only a forward fix is possible.
    This changes decision 88: an edge lives in the card's `edges` table, not in its `meta`.
    Why: the meta key `links` (the edges) no longer shares its name with the table `links` (the share links); the
    edges are typed rows; `vouch` reads one row instead of one JSON array of up to 100 pairs. The cost: one release
    without a rollback, and a migration in every card at its next open. `ARCHITECTURE.md`, 4.11 item 3 and 5.2;
    `docs/DEV.md` 5, "A storage migration".

126. *Status: live.*
    MG2 (decision 124 Q6). The card's two day counters move out of `meta`, where each was JSON text, into their own
    table, `counters`: the Artifact schema goes from version 2 to 3. The owner approved the move; the layout below
    follows from it, the owner did not choose each part.
    - One row per counter: `k` its name (`page_rows` or `agent_uploads`, the old meta keys), `day` the UTC day number
      it counts, `n` its count (page rows, or agent-uploaded files), `bytes` the bytes of the agent uploads (NULL for
      the page rows). A row of another day counts as zero, and the counter's next write replaces it, as before.
    - The migration moves each value from which the old read took a count, as `JSON.parse` and the old checks took
      it (of two equal keys the last; `2.0` and `1e3` are integers), then deletes both keys. Every other value read
      as zero, so it moves nothing, and no stored value can make it fail. A value of another day moves as it is. It
      runs once per card, at its first wake on the new code, in the one transaction of `migrate()`.
    - Nothing else changes: the same rows are written at the same times (the page rows once per 1,000 rows and when
      a socket closes, with the share of each socket's attachment, `pend`; the agent uploads in the commit's
      transaction), and the same ceilings answer.
    - It is its own release. Before it, the rehearsal ran: offline on the frozen seed of the refactor and on a seed
      that the previous release (MG1's) wrote and read (an empty card, a full card, yesterday's counters, agent
      uploads at and one below both ceilings, page rows at the ceiling, and 47 stored values that no writer made), and
      in local workerd (the old build, the new one, the old one again, which refuses). The release has no rollback:
      the old code refuses a card at version 3, so only a forward fix is possible.
    Why: no JSON is left in `meta` but the manifest; the counters are typed rows, read with one keyed `SELECT`
    instead of a parse. The cost: one release without a rollback, and a migration in every card at its next open.
    `ARCHITECTURE.md` 5.2 and 10.2 item 8; `docs/DEV.md` 5, "A storage migration".

127. *Status: live.*
    MG3 (decision 124 Q6). Every column of the card's `files` table (a person's uploads: `id`, `name`, `type`, `size`,
    `by`, `at`) is NOT NULL: the Artifact schema goes from version 3 to 4. The owner approved the change; the steps
    below follow from it, the owner did not choose each part.
    - SQLite cannot add NOT NULL to a column, so the migration rebuilds the table in the one transaction of
      `migrate()`, at each card's first wake on the new code: a new table `files_new` with NOT NULL, the copy of every
      row, `DROP TABLE files`, then `ALTER TABLE files_new RENAME TO files`. The table has no index but its key, so no
      index is made again. Every row keeps its values and their types. The cost: one write per file row, once.
    - No writer of any release stored a NULL in `files`. The git history has one writer, `recordFile`, since the
      first commit: it binds an id that it checked, a name and a type that are non-blank text, a size that is a whole
      number of bytes, `by` from a row's NOT NULL column (the link's person, the member's email) or the follow's
      checked person, and `at` from the DO's clock. `id` is the key of a WITHOUT ROWID table, which SQLite keeps NOT
      NULL itself.
    - Still, a NULL takes the value that its readers gave it, so no stored value can make the copy fail: `size` 0
      (the day scan of the upload ceiling added no bytes for it), `at` 0 (in no day that a card loads, and first in
      the list, as NULL sorted), `by` '' (`forgetFile` matched no person), `name` and `type` '' (no reader gave them a
      meaning). A row with a NULL `at` now also pages on (the release refused the page after it) and counts on day 0,
      a day that no card's clock loads.
    - The release that ships MG3 also drops the one-release field "listFiles with no page" (decision 124 Q11, CODEMAP
      rule 11): every Worker and DO that MG3's deploy meets is of R1 or later, and each of them sends and reads the
      page. `listFiles` without a page is now `invalid`, and files_list no longer cuts the DO's page again.
    - It is its own release. Before it, the rehearsal ran: offline on the frozen seed of the refactor and on a seed
      that the previous release (MG2's) wrote and read (an empty card, a full card, 1,050 files over three days with
      two at each `at`, past one page of `listFiles`, and rows with a NULL in each column, with the release's read of
      each), and in local workerd (the old build, the new one, the old one again, which refuses). The release has no
      rollback: the old code refuses a card at version 4, so only a forward fix is possible.
    Why: the table says what every writer always did, so a later reader need not guard against a NULL. The cost: one
    release without a rollback, and a rebuild of `files` in every card at its next open. `ARCHITECTURE.md` 5.2;
    `docs/DEV.md` 5, "A storage migration".

## Addresses and the place (2026-12-29)

The owner asked for this on 2026-12-29: share the exact place they are on in a card, and fix the links. A second
link to a card in the same tab did nothing. This is stage 1 of the next design (its P12), with Copy and its toast
from that design's stage 2 (its P14), built now in today's kartka. The owner chose decision 130's behaviour. The
other details follow from that design's plan (its sections 4 and 5.2), and the owner did not choose each one.

- The owner's words (2026-12-29): «просто кнопочка шар має працювати як і основна кнопка, тупло відкривати панель і
  переводити в фокус усьо» ("the share button should simply work like the main button: open the panel and move the
  focus into it").

128. *Status: live.*
    A signed-in person's address of a card is `/<slug>-<id>/<place>`. `/open/<id>` becomes the sign-in entry.
    - The slug is the card's title in Latin letters (the Ukrainian table of 2010), only the part before a subtitle
      mark, at most 48 characters. The server ignores it: a renamed card keeps its old addresses. `/<id>` is the
      same card.
    - The place is the path after the key, and the page sees it as `location.hash`. It has two forms, which the
      Worker and the shell share (`packages/proto/src/place.ts`): the fragment, as the page wrote it, and the path
      form. The path form changes a place only by RFC 3986 §6.2.2 (hex in upper case, escapes of unreserved
      characters decoded) and escapes a character that a path segment may not hold; every other escape stays. The
      fragment goes into the path form with no loss and comes back byte for byte, so the form never merges two
      different fragments (`R%26D` is not `R&D`, and `?` is not `%3F`). The place rule refuses an encoded slash, a
      malformed escape, `<`, `>`, quotes, a backtick, space, `\`, `#`, controls, a text directive, dot and empty
      segments (one last `/` is a part of the place), and more than 512 characters. A refused place opens the card
      at its start.
    - A place that starts with a reserved segment (`index.md`, `data.json`, `_…`, a token or a segment near one, a
      cut token among them) goes behind the escape segment `_`. After a bare card id, a token or a segment near one
      is the old link, never a place: a cut or broken token is a dead link. A link keeps its grammar, and the place
      may follow its token: `/<id>/<token>/<place>`.
    - `/open/<id>[?via=<A>][&at=<place>]` answers a member with 302 to the signed-in address with the place, built
      from parsed parts; with `via`, to `/<id>?via=<A>` with no slug. The token request stays on `/open/<id>` (the
      Access cookie's path) and adds the title and the slug. The signed-in address is the shell with no gate. With
      no session, the shell goes to `/open/<id>?at=<place>` once. A 404 on the token request (no access) shows
      "This link doesn't work." with no button, not "Session ended.": a copied address can reach anyone. Through
      card A, the shell first goes to the sign-in entry once, so a member of B only gets B's own address.
    - The shell keeps the place in the top path, with no fragment; the frame gets it back as its fragment. rt never
      changes the page's own fragment. A top entry with no state at the address of the card on screen (a
      second link in the same tab) becomes the next entry of the card's run at its place. Back returns.
    - MCP's `open_url` and the share panel give the new addresses. `/<id>/<token>/`, `/<B>/<A>~<root>/` and
      `/open/<id>` keep working, and an old `#h` moves into the path. No migration, and no outsider link keys yet.
    This changes decision 102: the place of an address reaches the page, not only a plain key. It is text that the
    link writer chose. The place rule keeps markup, quotes, spaces and controls out of it, and the guide tells a page
    to use `location.hash` only as a key. It changes decision 118: the owner's address in the address bar is
    `/<slug>-<id>`, and `/open/<id>` redirects to it; in Q5 a the member goes to B's own signed-in address.
    Why: a readable address that names a place, which a person can copy and send. The cost: shell.js grows by about
    8.5 KB (3.0 KB gzip), a sign-in has one more redirect, and the place rule is one more grammar (one module that
    the Worker and the shell share). `ARCHITECTURE.md` 4.4, 8, 9.12, 9.13 and 9.17.

129. *Status: live.*
    A Copy button beside Share copies the signed-in address of the place the person is on, at once. A toast says
    «Скопійовано · відкриється на «<place name>»», with one action, «З початку», which copies the address with no
    place. At the card's start the toast says «Скопійовано».
    - Every signed-in person of the card sees it. A person who opened a link does not: their link is their own.
    - The place name is the page's title when it is not the card's title, else the last segment of the place; at
      most 60 characters. rt sends the page's title with a new, additive message, `ui.title`, only when the shell
      asks for it (the chat viewer does not).
    - The words are in the chrome's 15 languages. The rest of that design's stage 2 (the thin bar) is not built.
    Why: one tap stays one tap, and one more tap undoes the place. Note: the toast shows text that the page chose
    (its title, or its place). It is plain text, cut to 60 characters, inside the shell's own sentence; the page
    cannot choose the sentence or the action. `ARCHITECTURE.md` 9.17 item 4.

130. *Status: live.*
    `kartka.share({ place? })` in a page works as the shell's Share button. The owner's choice (2026-12-29, the words
    above).
    - For the owner of the card, the shell opens the same share panel and moves the focus into it: `"opened"`. For
      another signed-in person, the shell does what it gives them now, Copy with its toast: `"copied"`. For a person
      who opened a link: `"unavailable"`, and `kartka.canShare()` is false.
    - The page sends only a place, as `location.hash` gives it without `#`; the default is the place the person is
      on. The shell checks it with the place rule. The page never gets the address, picks no recipient and changes
      no access, and no text of the page goes into the message.
    - It works only in the person's tap in the frame (transient activation, as a switch between cards needs), at most
      once per second (the switch gate's numbers). Without a tap, too soon, or with a bad place: `"unavailable"`.
    - The bridge methods `ui.share` and `ui.canShare` are new and additive. An older shell answers "method not
      found", which rt turns into `"unavailable"` and false.
    Why: a page's own Share button that does what the shell's does, with no new screen and no new power for the
    page. Before, only a tap on the shell's button opened the panel (`ARCHITECTURE.md` 9.16 item 1); now the page's
    call in a tap does too. `ARCHITECTURE.md` 6, 9.16 item 1 and 9.17 item 5.
