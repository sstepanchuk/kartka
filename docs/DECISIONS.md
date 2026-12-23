# kartka — decision tree

Date: 2026-12-20; decisions 32–52: 2026-12-21; decisions 53–86: 2026-12-22 (86 built and the note of 69 on
2026-12-23); decisions 87–113: 2026-12-23. Source: the interview with the owner (Q1–Q47, Q52–Q87, Q90–Q115), five
reports in `docs/research/` (A-mcp, B-cloudflare, C-sync, D-security-analogs, E-mcp-apps), the P6 probe logs (kept
privately, not published), the probe of 2026-12-22 (`ARCHITECTURE.md`, 16 item 45) and the links research note L3
with its Chromium probes (2026-12-23, `ARCHITECTURE.md` 9.12).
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
26. The agent reads and writes through MCP tools. `…/<token>/data.json` is read-only. No subscriptions. Since
    decision 67 an agent without MCP can also read the link as text (`…/<token>/index.md`), read-only too.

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
    without `structuredContent`, up to ~~40 KiB~~ 24 KiB since decision 78 (`MCP_RESULT_MAX_BYTES`, ~10k tokens); a
    longer read pages with a cursor or `offset`/`limit`, and no byte is lost. `guide` without `topic` is a short
    core in plain text; `kartka.d.ts` and the details are topics. Tool descriptions are short. `ARCHITECTURE.md`, 7
    and 16 item 12.

## After design (Q56–Q60)
36. Co-authors by email (Q56, Q58; replaces 19). The author adds an editor (~~`member_add`~~ `member`) and removes
    them (~~`member_remove`~~ `member` with `remove: true`; changed by decision 83); an editor can leave on their own
    by passing their own email; the author cannot be removed.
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

## Agent view (Q99–Q105)
The owner decided Q99, Q100, Q102, Q104 and Q105 on 2026-12-22. Q99 was overridden by the owner's free text: "write
artifacts for agents from the start, without render". This file records no decision for Q101 or Q103.

66. No rendering (Q99). The server never runs a page to read it: no headless browser and no template language. The
    author writes the page so that the server can read its markup and data. `ARCHITECTURE.md`, 6 and 9.10.
67. The share URL also serves agents (Q100). `/<id>/<token>/` gives a text view to `Accept: text/markdown`, to named
    user fetchers (such as `Claude-User` and `ChatGPT-User`) and to user agents that do not start with `Mozilla/`.
    Link-preview bots and browser agents are excluded. Browsers and anything uncertain get the shell, and
    `?view=app` always does. `/<id>/<token>/index.md` always gives the text view. The view only reads.
    `ARCHITECTURE.md`, 8 and 9.10.
68. Preview bots get the shell with the artifact title as `og:title` and `<title>` (Q102). Nothing else from the
    page goes to them. The title costs one DO request and logs no open. `ARCHITECTURE.md`, 9.10 step 9.
69. One rate limit of 60 requests per minute per link guards the text view and `data.json` together (Q104).
    `ARCHITECTURE.md`, 9.10 step 10. The design choices around it (the preview title shares the limit; the owner
    tokens of one member count as one link) are not part of this decision: `ARCHITECTURE.md`, 16 item 46.
    Note (2026-12-23): the Workers Rate Limiting binding counts per machine (measured live: 600 requests to one link
    in one minute got no 429), so it stays only as a cheap pre-filter. The limit itself is a count per link or
    member in the Artifact DO's memory, which `dataJson` and `agentView` share: at most 60 calls in any 60 seconds,
    then the same 429 with `Retry-After: 60`. It needs no extra request, and it starts over when the DO leaves
    memory. `ARCHITECTURE.md`, 9.10 step 10 and 16 item 48.
70. Pages are written for agents (Q105). The guide gives the rules: prose in HTML; lists in JSON islands
    (`<script type="application/json" id>`) that the script reads with `JSON.parse`; state in documents keyed by
    the island row ids, which the view merges by id; an optional notes block
    (`<script type="text/markdown" data-k-notes>`); a meta description; photos as files. There are no templates.
    `kartka_publish` and `kartka_edit` answer with `agent_view`: warnings, a preview and the size, each only when it
    applies (decision 86). It warns and never refuses; only `{{` in the notes refuses. `ARCHITECTURE.md`, 6, 7 and
    9.10.

## MCP protocol optimisation (Q106–Q109)
The owner decided Q106–Q109 on 2026-12-22 and approved every recommended option, plus "all the quality changes and
simplifications, no complications". `ARCHITECTURE.md`, 7.1 and 16 item 47, has the exact inputs and answers.

71. The MCP protocol spends as few model tokens as it can, then as little time (Q106–Q109). A change that adds
    complexity for a small gain is not made. Agent accuracy stays: clear names, a first sentence per tool with the
    words an agent searches for, and errors that name the next step. Sizes are measured on the real tokenizer
    (about 2.4 bytes per token for JSON and HTML, 1.1 for base64), not guessed at 4.
72. `kartka_read` never returns inline base64 (Q106). Each `data:…;base64,` run of more than 1,024 characters becomes
    a marker such as `…[220 KB elided]`. `raw: true` opts out. Offsets count the elided text. `kartka_publish` and
    `kartka_edit` refuse text that holds the marker (its bracket part, in inline, base64 or uploaded text), with a
    reason that names the next step, so the elided text can never replace the real data. The elided text is cached
    per (`rev`, `path`) in the Cache API; a publish puts the text files it wrote there.
73. `kartka_read {find, around}` returns the snippets around each exact match, with their offsets and the number of
    matches (Q106). The agent finds the `old` text of an edit without reading the whole file.
74. `kartka_read {known_version}` answers one line, `unchanged: true`, when the version is still current and the
    call is a plain read, without `find`, `offset` or `limit` (Q106, an extra the owner asked for). The server keeps only the latest manifest (decision 10), so it cannot list the
    files that changed since an older version; each file in the list carries a short `sha` instead. The input is a
    version, not a `rev`: every answer gives the version, and no answer gives the `rev` any more.
75. `data_query {ref}` without `collection` lists the collections with their document counts and the current
    `seq`, in one DO request that reads keys only (Q106). It uses the same `Store.counts` as the agent view.
76. `link_log` gives a summary by default: one row per link or member, with the number of opens, the first and the
    last time, the ways in (`via`) and the countries (Q106). `events: true` gives the old event list, paged. The
    summary is one Analytics SQL query with `GROUP BY` and `SUM(_sample_interval)`.
77. `kartka_publish {links: [{person, level, expires_in?}]}` makes up to 20 share links in the same call (Q107).
    Every entry is checked before the write. A link that fails after the commit is reported in its entry, next to
    the successful publish, with `link_create` as the next step.
78. One answer is at most 24 KiB, not 40 KiB (Q107; changes decision 35). Every answer leaves out `null` fields
    and fields the agent can derive, and gives times with whole seconds. `kartka_publish` and `kartka_edit` answer
    `{id, title, version, open_url}` without `rev` and without the file list, plus `agent_view` when `index.html`
    is new or changed and it has something to say (decisions 70 and 86); the chat card reads only `id`, `title`
    and `open_url`.
79. The `guide` base is shorter (Q107). The exact CSP line, the daily ceilings and the per-call caps move to a new
    topic `limits`, and "Make and share" loses what the server instructions and the tool list already say. The
    base drops from about 6.2 KB to about 5.1 KB, which leaves room for the agent view rules (decision 70): with
    them it is 6,073 B, under 6 KiB (6,075 B after decision 86 was built). Links between cards (decision 88) add
    362 B: 6,437 B, over 6 KiB (`ARCHITECTURE.md`, 16 item 49). The trim stage (decision 112) brings it under 6 KiB
    again: 6,143 B (cap 6,214 B, the measured size plus 71 B).
80. Compact answers (Q108; changes decision 54). Documents in `data_query` and `data_get` are `{id, v, data}`: no
    `path` and no `seq` per document; the collection is named once. Tombstones keep `deleted: true`.
    `kartka_upload` drops `target` and keeps `path`, `upload` and `curl`. `kartka_list` gives the `open_url`
    pattern once, `trashed_at` only in the trash and `role` only for `editor`. `files_list` gives one `url_base` and
    the file ids, and `by` only for files the caller did not upload. A `kartka_read` header gives `title` and `path`
    only on the first piece.
81. `Space` sync runs in the background (Q109). Each Artifact DO runs its `Space` calls one after another in one
    chain that it hands to `ctx.waitUntil`, so they keep their order. Answers no longer wait for them. A batch with
    a failed call runs once more; a second failure is only logged; `kartka_list` can lag a moment. The alarm purge
    still waits.
82. The full meaning of `ref` and `cursor` is in the server instructions (Q109). Each property keeps a short hint
    ("id, open_url or share link", "From the previous result."), because claude.ai can drop the instructions.
83. Rare tools merge (Q109; changes decisions 36 and 50). `kartka_trash {ref, restore?}` replaces `kartka_delete`
    and `kartka_restore`; `member {ref, email, remove?}` replaces `member_add` and `member_remove`. Both are
    annotated destructive and idempotent. There are 18 tools. The old names get no aliases: after the release the
    owner reconnects the connector (`docs/DEV.md`, 5).
84. Server-side copy of kept files in R2 (Q109): deferred. The Workers R2 binding has no copy method (Workers API
    reference, updated 2026-12-08); `CopyObject` exists only in the S3-compatible API, which needs an R2 API token
    as a new secret. That is more complexity than the gain. Edits keep copying kept files by streaming.
85. Speed changes that need no choice: `link_log` checks access and queries in parallel; marking uploads used after
    a publish is deferred; the Access keys are kept 12 hours; each isolate builds the tool schemas once;
    `cacheHints` of 5 minutes for the lists and `server/discover`; `listChanged: false`, because the lists never
    change while the server runs; the tool schemas lose `propertyNames` and empty
    `additionalProperties`, and the descriptions lose their "Returns …" echoes. The server already serves MCP
    2026-07-28 (decision 7). Not done, with the reasons in `ARCHITECTURE.md`, 7.1: `getMeta` in parallel with
    `uploadsCreate`, and the Access keys shared across isolates.
86. A minimal `agent_view` and `kartka_read` with only `ref` as a short outline (Q107). Deferred at first, built on
    2026-12-23 after the agent view work (decisions 66–70) was merged. `agent_view` keeps only what applies: the
    warnings, a short preview on a create or a large change (or when the previous extract is unknown, so the server
    cannot compare), and the size only where a warning needs it. With none of these the field is absent.
    `kartka_read {ref}` gives the file list and `index.html` as AI chats read it, from the agent view's extract and
    its cache, with no second parser; any other input reads the file's text as before.
    `ARCHITECTURE.md`, 7, 7.1 and 16 item 48. The exact rules (a preview of 300 characters, "a large change" as a
    move of at least 20 % in the page part's length, the size only with `content_in_script` or `content_dropped`)
    and the outline's file list are design choices, not part of this decision: `ARCHITECTURE.md`, 16 item 48.

## Links between cards (Q113–Q114)
The owner delegated Q113 on 2026-12-23. Q114 is the choice made under that delegation; `ARCHITECTURE.md`, 16 item
49, records it with the one change that the spec made.

87. The owner delegated the design of links between cards (Q113): "the clearest, most optimal and most flexible
    variant, not over-complicated". Three designs were studied: sets of cards, access derived from a link, and
    navigation. `ARCHITECTURE.md`, 16 item 49.
88. Follow access (Q114). A page links to another card with `kartka:<id>` (or `kartka:<id>#<row>`) in its
    published files; such an edge lives in the linking card's own `meta`, at most 100 per version. A person who
    holds a link or an owner token for card A opens card B through A with the token `<A>~<token of A>` in B's path:
    the shell page, the socket, uploads, `data.json` and the text view take it. At every open the Worker checks
    the HMAC for A, A vouches (the token is valid, A is not in the trash, A's current version links to B, and the
    member who added that link, its voucher, is still a member), and only then B checks itself (not in the trash,
    it opted in with `<meta name="kartka-reach" content="view|data">`, and the voucher is a member of B). An edge
    keeps its voucher while it stays: another member's later publish never vouches for it. The level is the lower
    of the link's level and the reach. An owner token opens B as `owner` when its member is a member of B (the
    decision said "whatever B's reach flag"; the spec also asks for the reach meta there, `ARCHITECTURE.md`, 16
    item 49). One hop only. A refusal looks the same for every reason. Revocation reaches open sockets by a
    fan-out, a 60 s cut list and a recheck every 12 hours. A follow takes one request of the rate limit of A's link
    (decision 69). Sets of cards and more than one hop are not part of it. `ARCHITECTURE.md`, 4.11, 6, 7 and 9.10.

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

89. One history owner (Q110, Q111). Only the top document makes history entries: the link shell, or the chat viewer
    with a memory stack. rt keeps the frame from making any: it changes the frame's own address only with the native
    `replaceState` or a fragment `location.replace`. The top address keeps the shell's path and query, and only its
    fragment follows the page; another file of the card lives only in the entry. Why: an entry that the frame makes
    becomes a dead Back press after each frame swap, and the shell swaps the frame on each new version and token
    refresh. `ARCHITECTURE.md`, 9.12.
90. Standard web APIs, no new page method (Q111). rt maps `history.pushState`, `replaceState`, `back`, `forward`,
    `go`, clicks on `#` links and on links to other `.html` files of the card, and `dialog.showModal()`. The only new
    thing for authors is the attribute `data-k-zoom`. `<details>`, popovers and `dialog.show()` make no entries. The
    guide base gains one block of 248 bytes and one topic line (decision 71: tokens first), and a new topic `nav`
    holds the details and the rows example. Why: code that agents already write then works, and every card behaves
    well by default. `ARCHITECTURE.md`, 6 and 9.12.
91. Version skew. The shell and the viewer declare navigation in the port message (`nav: {v: 1, at}`). rt takes over
    history, Escape and links only then; before that, its wrappers call the native functions. The hello,
    `BRIDGE_VERSION` and the frame's `name` do not change. Why: open tabs and home-screen apps keep an old `shell.js`
    across a deploy, a cached frame can bring an old `rt.js`, and the chat viewer may be older. An old shell refuses
    a hello with a third key, and an old rt reads the whole frame name as its local map. `ARCHITECTURE.md`, 9.12.
92. The page state of an entry comes with the port, not with the frame's `name`. rt sets it and fires one `popstate`
    when it is not null; the fragment is in the frame's address from the start. Why: decision 91. Pages therefore open
    their views in a `popstate` handler, and the guide says so. `ARCHITECTURE.md`, 9.12.
93. The push gate. A push is allowed right after a user activation of the top document, at most 4 per second. Without
    one, a push is allowed when the last one was more than 1 s ago and there were fewer than 10 in 30 s. Otherwise a
    view push becomes a replace, and a dialog or zoom push makes no entry. Two pushes within 50 ms make one entry. A
    push that only replaces an entry of the card above the current one (open, close, open) needs no gap, at most 10
    in 30 s: the history does not grow. Why: Chromium's Back skips entries made without an activation, and whether
    WebKit passes a tap in the frame up to the parent is not known. `ARCHITECTURE.md`, 9.12.
94. Caps. The page state of an entry is a JSON value of at most 16 KB, the fragment at most 256 characters, a card's
    run at most 50 entries, a step at most 50. A state that does not fit stays in the live frame only. The shell's
    check decides, because a page script can talk to the shell without rt. `ARCHITECTURE.md`, 9.12.
95. The clamp. A page's `history.back()`, `forward()` and `go(n)` stay inside the card's own entries; the browser's
    own Back is not limited. At the card's first entry, Back from a view shows the card's base view. Why: Q111; the
    page can never move the tab to another card or out of kartka. `ARCHITECTURE.md`, 9.12.
96. Dialog and zoom entries repeat the view under them. Back from one closes the overlay, and the page gets no
    `popstate`. A rebuilt frame cannot reopen a page dialog, so the shell steps back past it first; rt reopens its own
    zoom. In the same frame, Forward to a dialog's entry opens the dialog again; if the page removed it, rt steps
    back. Why: a common "close the viewer on popstate" handler must not close the layer under a dialog.
    `ARCHITECTURE.md`, 9.12.
97. Escape closes the top view inside the card only when the page leaves the key alone: no `preventDefault`, no
    history call and no dialog change during the key's dispatch, no native modal, popover or fullscreen, no focus in
    a text field, an entry that the card pushed, and a page view with a state (`history.state` not null). Why: Q111,
    without a double step on pages that handle Esc themselves. A `#x` link's entry has no state, so a page that
    closes its own overlay there on Esc does not also lose the link. `ARCHITECTURE.md`, 9.12.
98. Scroll and view restore (Q112). Each entry keeps the scroll position and a content anchor (the first visible
    element with an id, and its offset). After a new version, a token refresh, a reconnect with a new rev, a top
    reload or Back, the card comes back at the same place, with its view open. The new frame waits, invisible, until it
    has restored the position, at most 1 s; rt stops trying after 3 s or at the person's first input. The store is the
    shell's memory and the top document's `history.state` only: never `localStorage`, nothing to the server. Data
    re-renders rely on the browser's scroll anchoring and the guide rule "update rows in place". `ARCHITECTURE.md`,
    9.12.
99. `<img data-k-zoom>` is a built-in photo viewer in rt: full screen, pinch and double-tap zoom, swipe within a
    group, Back, Esc or a button to close, focus back to the image, `prefers-reduced-motion`, no network beyond the
    image. It sets styles through CSSOM only. Its entry names the image by group and index, never by URL. It works
    without navigation too, with no entry. `ARCHITECTURE.md`, 9.12.
100. The chat viewer keeps the card's entries in memory and shows a back button above the frame while a view is open.
    It never touches the host's history, and a page's `history.back()` never reaches claude.ai. Links to other files
    of the card work in chat: the viewer fetches the file and mounts it as the next frame. `ARCHITECTURE.md`, 9.7 and
    9.12.
101. Native frame entries (`location.hash =`) are marked and closed natively. rt cannot wrap `Location`. When the page
    makes a new frame entry with no state, rt marks it with the native `replaceState` and hides the mark from the
    page's `history.state` and `PopStateEvent.state`. The page's `back()` on a marked entry is the native one; rt
    also sends the view to the shell as `nav.replace`. A case that rt cannot tell (a push from the middle that drops
    one entry, the same `history.length` as a `location.replace`) gets no mark and goes to the shell's clamp; so does
    every such entry in the chat viewer, where the host page changes the tab's history too. Why:
    cards that exist today close hash tabs with `history.back()`, and a wrong mark could let the tab leave the card.
    `ARCHITECTURE.md`, 9.12.
102. The fragment of a shared address reaches the page at a first open only if it is a plain key (1 to 128 letters,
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

103. One new bridge message, `nav.go {id, row?, title?}`, page to shell, with the answer `null` at once. The shell
    and the viewer declare it with `go: true` in the port message's `nav`; rt takes `kartka:` links only then.
    `NAV_VERSION`, `BRIDGE_VERSION`, the hello and the frame name do not change. Why: an old rt ignores the key and
    an old shell never sets it, so nothing breaks in a mixed case. With an old shell the new rt cancels the tap, and
    it does nothing. With an old rt the tap stays native, as before 9.13: the frame becomes an error page in a new
    entry, and Back brings the card back (probe case 24). An answer that does not depend on the target makes every
    refusal look the same. `ARCHITECTURE.md`, 9.13.
104. The surface is a plain click of the person (`isTrusted`) on `<a href>` or `<area href>` whose `href` attribute,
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
105. The shell builds the target's address itself, from the checked id and the root token that it holds, with no
    request: `/<B>/<A>~<R>/` from the root card A or from any card opened through A, and `/<A>/<R>/` back to A.
    The page sends no URL and never sees one. Why: the follow grammar has one hop, so A stays the voucher for every
    card of the star; the server makes every access check at the target's socket (decision 87), so the shell adds
    no rule. `ARCHITECTURE.md`, 9.13 item 2 and 4.11.
106. A switch pushes one entry, with the target's path, when the target's socket says `welcome`, not at the tap.
    The tap's gate (the push gate of decision 93, one for all switches of the tab) decides at the tap; one switch at
    a time and at most one per second. A page that posts `nav.go` itself within a tap's activation can still switch
    once more with no new tap. A switch has no fallback (decision 113). A refusal or 10 s with no `welcome` pushes
    nothing. Why: a refused card must leave the history as it was, and the person stays on the card that they see
    until the next one can show. `ARCHITECTURE.md`, 9.13 items 3 and 8.
107. Each visit of a card is a run with its own key `r` in the entries; a navigator serves one run and touches the top
    history only while its card is on screen. A run that a switch opened also has `f`, the run below it, so a
    rebuilt run still knows it. The shell keeps at most two cards alive: the card on screen and the
    card that the person left last, each in its own box, the hidden one with `visibility: hidden` and `inert`. An
    older card stops and comes back from its entry and the path, as after a reload. Why: Back to the card that the
    person just left is the common case and must be instant and exact (Q115); a frame cannot move in the DOM without
    a reload; two cards bound the memory and the sockets. `ARCHITECTURE.md`, 9.13 item 4.
108. A kept hidden card keeps its socket open. Why: an idle socket costs nothing (hibernation, decision 23), its
    changes keep the hidden page current, so Back shows fresh data with no reconnect, and closing it would make Back
    a rebuild. Its writes leave at once, as in a hidden tab. `ARCHITECTURE.md`, 9.13 item 4 and 11.
109. The bar on a switched card is one button "‹ <title>", where the title is the previous page's `document.title`
    that rt sent, shown as text and cut to 40 characters; without one it says "‹ Back". It steps back to the entry
    that the previous card had at the switch (`history.go(-(i + 1))`). It shows while the entry has the label `b`.
    Why: iOS home-screen apps and in-app browsers have no Back button, and the label says where Back goes. The title
    comes from the page, so the server does not change. `ARCHITECTURE.md`, 9.13 item 5.
110. A refusal shows a note for 4 s, "This card is not open to you.", and changes nothing else. With an owner root
    the note says "This card is not open through links." and offers a button to `/open/<B>`; the shell does not go
    there by itself. Why: every refusal looks the same (decision 87), so the shell cannot know the reason; an owner
    is often a member of B, and `/open` signs them in through Access, but a top navigation leaves the cards, so the
    person chooses it. `ARCHITECTURE.md`, 9.13 item 7.
111. In the chat viewer, a tap on a `kartka:` link asks the host to open `/open/<B>` in the browser (`ui/open-link`,
    with the host's confirmation), with the same gate and one request at a time. The card in chat does not change.
    Why: a chat card has a member's view session, not a root token, so there is no follow address; `/open` is the
    member's own way in, and it shows "Not found" to anyone else. `ARCHITECTURE.md`, 9.7 and 9.13 item 9.

## The trim stage (2026-12-23)

112. A separate stage makes the browser code and the guide base smaller, with no change of behaviour (the owner's
    choice after the budgets of stage 3 were missed: "a separate trimming stage"). Allowed: build settings, shared
    helpers, dead code, shorter internal names, CSS trims and merged duplicate logic. Not allowed: removing a
    feature, changing text that a person or a page sees, changing what a page can reach, weakening a check, or
    changing the bridge protocol or its versions. Every test keeps its assertions; only the rt size pin (43,700)
    and the guide caps change, each to the measured size plus 71 B: the base 6,214 B, the topic `limits` 2,138 B.
    rt keeps its syntax floor: no `#` class member, as before (rt also runs at top level, with no shell before it).
    Result: `rt.js` 43,634 B (from 44,556), `shell.js` 49,209 B (from 50,796), the viewer 57,165 B (from 59,949),
    the guide base 6,143 B (from 6,715), within 6 KiB. Why: rt goes into every page and the guide base into every chat that writes
    one, so their bytes count the most (decision 71). The rt target of about 38,000 B needs one of the owner's
    options in `ARCHITECTURE.md`, 16 item 52 (a light rt without the image proxy, or changes that a page can see);
    the stage takes none of them. `ARCHITECTURE.md`, 16 item 52.

## Switches need a tap (2026-12-23)

113. A switch between cards needs `navigator.userActivation.isActive` of the top document, with at most
    `NAV_GATE.burst` in `burstMs`. The slow fallback of decision 93 no longer applies to switches, in the shell
    (`Deck`) and in the chat viewer (`ui/open-link`); it stays for pushes inside a card. With no activation, or in
    an engine without `navigator.userActivation`, nothing switches. The owner's words: "let's take the risk and
    remove the fallback". Why: with the fallback, a page could make the first switch of a tab with no tap at all,
    and then one per second (15); `navigator.userActivation` is in every engine since 2023. The risk: an engine that
    does not pass a tap in the frame up to the top cannot switch at all, and that is not measured on an iPhone yet
    (`docs/DEV.md` 6). `ARCHITECTURE.md`, 9.13 item 8, 15 and 16 item 53.
