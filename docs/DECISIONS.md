# kartka — decision tree

Date: 2026-12-20; decisions 32–52: 2026-12-21; decisions 53–65: 2026-12-22. Source: the interview with the owner
(Q1–Q47, Q52–Q87, Q90–Q98), five reports in `docs/research/` (A-mcp, B-cloudflare, C-sync, D-security-analogs,
E-mcp-apps), the P6 probe logs (kept privately, not published) and the probe of 2026-12-22 (`ARCHITECTURE.md`, 16
item 45).
Status: confirmed by the owner. Clarifications that came up during design are in `ARCHITECTURE.md`, section 16.

## People and clients
1. Owners: an email in the Zero Trust rule. A space is created at the first sign-in. Spaces are independent.
2. Clients: any MCP client (Claude Code, claude.ai web/desktop/mobile, Gemini CLI). Claude Duet and the Gemini
   app are region-gated (A-mcp), so they may not be available to every owner.

## Platform and hosts
3. Cloudflare Workers (Paid). We optimize costs as if the plan were Free.
4. MCP behind Access Managed OAuth (DCR). OAuth only, no secret URLs. Since decisions 61 and 62 the address is
   `kartka.example.com/mcp` (was the host `mcp.kartka.example.com`). Since decision 59 Access guards only the paths
   `/mcp` and `/open/*`.
   v1 has no Access service tokens (their JWT has no email). Scripts without a browser read
   `…/data.json` through a link. Later: a `client_id → email` map (Q45).
5. `kartka.example.com`: the public shell (static assets), WebSocket, files, `data.json`. ~~A separate Worker
   `kartka-shell`.~~ Changed by decision 61: one Worker serves the shell too.
6. `u.kartka.example.com`: the agent's HTML and files. Every response has `Content-Security-Policy: sandbox …` and
   `nosniff` (profiles in `ARCHITECTURE.md`, 10.1).
7. Language: TypeScript 7.1 in all our code (server, shell, page runtime, shared types). `tsc` from TS 7.1
   checks the types; the browser gets the generated JS. MCP SDK v2 (`@modelcontextprotocol/server`,
   `createMcpHandler`, stateless), version 2026-07-28 plus older ones. Agent pages are JS with `kartka.d.ts` types
   (Q44).
8. One repository (a pnpm workspace). Research in `docs/research`.

## Artifact
9. `index.html` plus optional files, no build step.
10. Only the latest version of the HTML. A publication sends `base_version`; the server rejects a stale one.
11. Libraries: only cdnjs, jsDelivr, unpkg, Google Fonts and own files. Outbound fetch is blocked.
12. The shell holds the link token. The agent's HTML runs in a sandbox iframe, which loads from `u.kartka` with a
    short-lived content token (it can only read HTML and files). The page API (`db`, `files`) goes through a
    postMessage bridge. Opening a page: shell (1–3 Worker requests since decision 61) + 1 HTML request (cache) + 1
    WebSocket to the DO.
13. Chat mode (MCP Apps), option A (Q47, report `research/E-mcp-apps.md`): one viewer window for all
    artifacts; the HTML in a closed child frame with the same bridge as through a link; live changes go directly
    over WebSocket. If Claude blocks our domain: a card with an "Open" button. No workarounds.
    Stage M4, only if prototype P6 shows that Claude shows our connector's windows (some reports say it often
    does not). P6 showed them on Android, and M4 is being built (46).
14. Deletion: trash for 30 days, then automatic deletion by one timer (alarm).

## Access
15. Link `https://kartka.example.com/<id>/<token>`. Token = `<linkId>.<HMAC(K_link, l|id|linkId)>`, 128 bits.
    The server stores no tokens and can show a link again. A leaked `K_link` allows forging any link;
    replacing the key voids all links (Q46). `Referrer-Policy: no-referrer`, `X-Robots-Tag: none`.
    GET changes nothing. The kind tag (`l|`, `o|`, `c|`, `v|`) in the MAC of each token: ARCHITECTURE 16, item 8;
    `v|` came back with M4 (38, 43), `i|` was removed together with invites (36).
16. Link levels: "view" and "data" (read and change all data, upload files).
    A link cannot change the HTML. "Contribution" (only one's own rows) can be added later.
17. Personal links: person + level, separate revocation, optional expiry.
18. Owner (Zero Trust / MCP): full access (HTML, data, links, deletion).
19. ~~Shared editing between owners: an invite link that the agent accepts after a Zero Trust sign-in.~~
    Replaced by decision 36 (members by email).
20. Management only through the agent; there is no admin panel.
21. The full opens log of links is in Workers Analytics Engine (≈3 months), not in Durable Objects.

## Data
22. Document database: 1 Durable Object (SQLite) per artifact. The API is like `db` in Claude (collections,
    documents, get/set/update/delete, where/orderBy/limit, onSnapshot). Field merge, last write wins.
    Agent writes with `ifVersion`.
23. Live updates over WebSocket with hibernation. No presence.
24. Current state only. Emergency backup: Durable Objects PITR, 30 days.
25. Online first: changes wait in memory while the connection is down.
26. The agent reads and writes through MCP tools. `…/<token>/data.json` is read-only. No subscriptions.

## Files
27. R2; the data holds only the id. The "data" level and the owner upload files.
28. Any types up to 25 MB. Files that are not images are served only as downloads.
29. The browser compresses photos (2048 px, WebP); the original is not kept.

## First step and risks
30. First step: a prototype. Check Access Managed OAuth in claude.ai, Claude Code and Gemini CLI, and also
    MCP Apps with WebSocket and a nested iframe in the chat. If something does not work, we go back to items 4
    and 13.
31. Risks: developers report (since late November 2026) that for some users Claude does not show the windows
    of custom connectors in the new mode;
    Access OAuth only with DCR (deprecated, works at least until summer 2027); the reputation of the deployment's
    domain in link filters is not checked; the cost of DO wake-ups must be measured.

## After design (Q53–Q55)
32. The content token is bound to a publication (`rev`, Q55). A new token does not open a replaced publication,
    even from the cache. For up to an hour more, only those who already had a token for it can see it. A new
    publication sends pages a new token together with `reload`. `ARCHITECTURE.md`, 4.3.
33. Ceiling on page writes: 1,000,000 rows per artifact per UTC day (Q53). This guards against a broken page; it
    is not a cost: a page that does nothing writes nothing. Past the ceiling, page writes get `rate_limited`
    until 00:00 UTC.
34. Agent writes through MCP (`data_write`) do not count toward this ceiling (Q54).

## Model tokens (Q52)
35. MCP is cheap in model tokens, and this was done before the deploy (Q52). A tool result is one text block
    without `structuredContent`, up to 40 KiB (`MCP_RESULT_MAX_BYTES`, ~10k tokens); a longer read pages with
    a cursor or `offset`/`limit`, and no byte is lost. `guide` without `topic` is a short core in plain text;
    `kartka.d.ts` and the details are topics. Tool descriptions are short. `ARCHITECTURE.md`, 7 and 16 item 12.

## After design (Q56–Q60)
36. Co-authors by email (Q56, Q58; replaces 19). The author adds an editor (`member_add`) and removes them
    (`member_remove`); an editor can leave on their own by passing their own email; the author cannot be removed.
    A removal at once closes the member's pages and removes the artifact from their space. Only an email that
    Access lets through can sign in. Up to 20 members. There are no invites (no token, no `/invite` page, no
    table). `ARCHITECTURE.md`, 4.6.
37. An agent write replay uses an optional MCP `writeId` in the `docs.w` column, by the same mechanism as the
    page's `wid` (Q59), but the match is exact: a replay is only the same `n`, so the agent can send writes in
    parallel. The price is confirmed (Q63): a replay after the same agent changed the same document again is not
    recognized, and then only `ifVersion` protects; `guide` tells the agent to retry a write before it writes to
    the same documents again. There are no extra rows. `idempotencyKey` and the `idem` table were removed
    (Q57.2). `ARCHITECTURE.md`, 7 and 15.
38. There are no view sessions and no `K_VIEW` key until M4 (Q57.1): M4 will add them together with the viewer
    in the chat (9.7). M4 added them (43; `ARCHITECTURE.md`, 4.7).
39. `apps/*/worker-configuration.d.ts` is not committed (Q57.3): `wrangler types` generates it during
    `typecheck`.
40. The daily upload ceiling is 1 GB per artifact per UTC day (Q60), and each file counts as 1 row of the daily
    page ceiling (decision 33). Past it, an upload gets `rate_limited` before the write to R2. A guard against a
    broken page, like the row ceiling. `ARCHITECTURE.md`, 10.2 item 8.

## After design (Q61–Q63)
41. The daily file ceiling is 10,000 uploaded files per artifact per UTC day (Q61), next to the 1 GB ceiling
    (decision 40). Past it, an upload gets `rate_limited` before the write to R2. A file costs 1 Class A: a
    million small files per day would cost ~$5, and with the ceiling at most ~$0.05. A delete of a missing
    document leaves no mark (1 row): the owner kept this replay limit. `ARCHITECTURE.md`, 10.2 item 8 and 15.
42. Page writes reach the DO in the order in which the page made them (Q62). The shell coalesces a write only
    with the last write in its queue (same document, still waiting up to 300 ms): `t1`, `t2`, `t1` are three
    writes; `t1`, `t1`, `t1` are one. Writes that alternate between documents are not coalesced.
    `ARCHITECTURE.md`, 5.4.

## Chat mode M4 (Q64–Q69)
Q64 and Q65 concerned prototype P6: a temporary probe card in the code, then a second version with a WebSocket test.
It was built, run on Android and removed; the results are in `ARCHITECTURE.md`, 16 items 30–31. They left no lasting
decision.

43. A card appears right after `kartka_publish` and `kartka_edit`, and on request through a new model-visible tool
    `kartka_show(ref)` for an existing artifact (Q66). The three tools name the viewer `ui://kartka/viewer-v1` in their
    `_meta`. The viewer gets a 10-minute view session from the app-only tool `viewer_open(ref)`; it opens the
    socket and uploads, at the level of the member or link it was minted for. Every tool still answers with one
    text block. `ARCHITECTURE.md`, 4.7 and 9.7.
44. Card height is a hybrid (Q67). A page up to about 500 px tall shows whole inline and is fully interactive. A
    taller page shows its top 500 px with a soft fade and a visible "Open fully" button, which asks the host for
    fullscreen (the side panel on web and Desktop, full screen on mobile); there the page fills the space and
    scrolls normally. Nothing scrolls inside an inline card: on mobile, vertical gestures inside it go to the
    conversation, and the host caps and clips inline height. A page that fills the whole 500 px (often one that
    scrolls inside a `100vh` box) gets the button too. `ARCHITECTURE.md`, 9.7.
45. The Worker checks no WebSocket `Origin`, and the viewer sets no `ui.domain` (Q68). A socket authenticates with
    an explicit token in the subprotocol and sends no cookies, so cross-site WebSocket hijacking does not apply; a
    client outside a browser can forge `Origin` anyway. `ARCHITECTURE.md`, 15 and 16 item 31.
46. M4 is built now (Q69): P6 showed the card on Android, in Claude Duet and in the normal chat. A card keeps the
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
  was copied. How, and what stayed behind: `ARCHITECTURE.md` 16 item 44 and `docs/DEV.md` 5.
- **Q86.** Public repository updates wait and go out together with later changes.
- **Q87.** The old bucket was deleted after the copy was verified.

47. The project is called kartka (Q70). It is published on GitHub under this name.
48. The public repository starts with a clean, fresh history (Q71). The earlier history is not published.
49. One public repository (Q72). Every value of one deployment lives in git-ignored files, never in the code.
    `kartka.example.com` and the other fake values are tracked in the example files. Since decision 58 the owner
    writes `kartka.config.json` (the domain, the owners, optional overrides), and `pnpm provision` writes
    `kartka.state.json` (the account, the zone, the Access application). `ARCHITECTURE.md`, 12; `docs/DEV.md`, 4.
50. Everything is renamed to kartka, with no synonyms (Q73). Packages are `@kartka/*`. The MCP tools are
    `kartka_publish`, `kartka_edit`, `kartka_read`, `kartka_list`, `kartka_delete`, `kartka_restore` and
    `kartka_show`; tools without the old name in them (`guide`, `link_*`, `member_*`, `data_*`, `files_list`,
    `viewer_open`) keep their names. The page global is `kartka` (`kartka.use("db")`), the contract for agents is
    `kartka.d.ts`, the WebSocket subprotocol is `kartka.v1` and the viewer is `ui://kartka/viewer-v1`. The bridge
    and message names, the MCP server info and the guide text changed too.
    - Kept on purpose: the `window.claude.use` compatibility. It is a feature for pages written for Claude
      artifacts, not an old name.
    - Kept because a rename would lose production data: the Durable Object class names (`ArtifactDO`,
      `SpaceDO`), the token formats and the storage layout. That includes the browser keys `art:local:<id>` and
      `art:localStorage`, under which people's browsers already hold their local maps.
51. The licence is the GNU Affero General Public License, version 3 (AGPL-3.0) (Q74). A changed copy that people
    use over a network must offer its source to them.
52. All docs are published, cleaned of personal and deployment data (Q75). The docs use the example config values
    (`kartka.example.com`, the Worker `kartka`, the bucket `kartka`, the dataset `kartka_opens`; before decision 61
    the Workers `kartka-core` and `kartka-shell`). The raw
    P6 probe logs are not published; they are kept privately.

## Outside images and agent uploads (Q76–Q80, Q83)
Q76 was an earlier answer on images from other sites. Q77 replaced it before anything was built, so it left no
decision.

53. Images from other sites load through a signed image proxy, like GitHub Camo (Q77). It had its own host until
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
54. Agents upload files out of band, then publish them by path (Q78). The flow follows the owner's Ledger project
    and works from Claude Duet's cloud sandbox.
    - `kartka_upload` declares 1–20 files `{path, size, sha256, type?}`, with or without `ref`. It answers each file
      with an upload id and a target shaped like the MCP files extension's `UploadTarget` (`fileId`, `url`, `method:
      "PUT"`, `headers`, `credentials: "omit"`, `expiresAt`), plus a one-line `curl`.
    - The URL is `PUT https://<shell host>/up/<token>`: the shell host is the one domain the owner allows in Duet.
      The token holds 32 random bytes, stored only as a hash. It is single-use, lives 15 minutes and is bound to the
      declared path, size and sha256. Unknown, used and expired tokens all answer 404.
    - The PUT needs `Content-Length` equal to the declared size, at most 25 MB. The server checks sha256 over the
      received bytes; a mismatch is 400 and the token stays usable. A repeat of the same bytes after success
      answers 200 with the same result; other bytes get 409.
    - `kartka_publish` takes `{path, upload: "<id>"}` next to `{path, text}` and `{path, base64}`, and `{path, keep:
      true}` keeps that file from `base_version`. One version per call.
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
55. `kartka_edit` can add, replace and delete files in the same call as text edits (Q78). Its input gains `files`
    (the same entries as `kartka_publish`, except `keep`) and `delete` (paths). One call is one new version; every
    file not named is kept. `index.html` cannot be deleted. Why one tool and not a new one: the agent already knows
    `kartka_edit` and `base_version`, and two calls would make two versions. `ARCHITECTURE.md`, 7 and 9.3.
56. The server always removes location and camera metadata from photos and videos before it stores them (Q79): on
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
57. Agent uploads keep the original (Q80): no compression by the server or by the agent. Only the metadata goes
    (decision 56). People's uploads from a page keep the browser's compression (decision 29). An uploaded file may
    be up to 25 MB, a version up to 250 MB in total. `ARCHITECTURE.md`, 7 and 9.8.

## One Worker, two hosts, two setup scripts (Q90–Q98)
The owner decided Q90–Q98 on 2026-12-22.
Later that day the owner also chose to retire the old shell Worker and both alias hosts at once, with no waiting
period. ARCHITECTURE 16 item 45 records the cost.

58. One `domain` key in the config (Q90). Everything else is derived or has a default. The content host is
    `u.<domain>`. The Worker is `kartka`, the bucket `kartka`, the dataset `kartka_opens`. The secrets file is
    `~/.config/kartka/<domain>.secrets.json`. There are no aliases. The config also lists the `owners`. Two root
    scripts set a deployment up: `pnpm provision` makes or checks the Cloudflare resources and the keys, and
    `pnpm release` deploys and checks. The names are not `setup` and `deploy`, because pnpm has built-in commands
    with those names. `docs/DEV.md`, 4 and 5.
59. `pnpm provision` creates and updates the Cloudflare Access application through the API (Q91). The application
    covers the paths `<domain>/mcp` and `<domain>/open/*`, not a host. Provision finds it by the id in
    `kartka.state.json` and never adopts one by its domain, so the AUD stays. Without an id it lists the account's
    applications only to refuse a second one for the same hosts. `ARCHITECTURE.md`, 4.10.
60. The image proxy moves onto the content host, under `/img/` (Q92). Artifact ids are 12 characters, so `/img`
    never names an artifact. The MAC does not cover the host, so URLs signed before the move stay valid.
    `ARCHITECTURE.md`, 4.9 and 9.9.
61. One Worker (Q93). It serves both hosts and holds both Durable Object classes. Its static files run the Worker
    first, and a host gate keeps them off the content host. A deployment from before keeps its old core Worker
    name, so its Durable Object namespaces stay. Replaces the separate `kartka-shell` Worker of decision 5.
    `ARCHITECTURE.md`, 3.
62. Two hosts: the domain and `u.<domain>` (Q94, Q97). The owner wanted the fewest hosts. One host was rejected.
    Agent HTML must stay off the origin that holds link tokens, the shell's local data and the owner's Access
    cookie. It is the same wall as between claude.ai and claudeusercontent.com. Temporary alias hosts with the role `mcp` or
    `images` keep old URLs working while a live deployment moves; URLs the server builds always name the two hosts.
    `ARCHITECTURE.md`, 2.
63. The four keys live in one file outside the repository, mode 0600 (Q95). Provision writes it once and never
    overwrites it, and reminds the owner to copy it into a password manager. `docs/DEV.md`, 4.
64. When `owners` in the config differs from the Access policy, provision shows the difference and changes the
    policy only after an explicit yes on a terminal (Q96). Without a terminal it refuses and prints the difference.
    There is no flag that skips the question. The same yes is needed before a destination is removed from the
    application, and a reusable `owners` policy is changed the same way. Rules that admit more than the listed
    emails are kept and shown as warnings on every run. `docs/DEV.md`, 5.
65. The rework above is done as one full change, not in stages (Q98). `ARCHITECTURE.md`, 16 item 45.
