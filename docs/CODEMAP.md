# kartka: code map

Where each module lives, what it is for, what it gives, and which test covers it. The design is in
`docs/ARCHITECTURE.md`, the commands in `docs/DEV.md`. The build records of the modules are frozen in
`docs/history/modules-records.md`; the docs and the code cite a section there as
"`docs/history/modules-records.md` n.m".

## 1. The models

Each concept has one model. Every surface reads it through its own projection, and the wire bytes stay as they are.

| | Model | Home | Proof |
|---|---|---|---|
| U1 | **Caller.** A `Grant` (a link or a member) and a `Proof` (link, owner, view, access, follow). Every tag, budget key and write mark comes from `grantTag`. The surface policies and `disclose` (decision 119) say what each surface takes and tells. | `apps/core/src/domain/caller.ts`, `apps/core/src/domain/policy.ts` | `apps/core/test/domain/caller.test.ts`, `apps/core/test/domain/policy.test.ts`, the access matrix `apps/core/test/oracle/access-matrix.test.ts`, the wire forms `apps/core/test/oracle/caller-wire.test.ts`, the socket transcripts |
| U2 | **People routes.** `ROUTES`: each route as data (match, methods, header profile, proofs, query parser, DO call, answers). One pipeline, `servePeople`, runs them all. `edge/headers.ts` is the only home of a header set. | `apps/core/src/routes/people/table.ts`, `apps/core/src/routes/people/serve.ts`, `apps/core/src/edge/headers.ts` | the route goldens; the row-key check `apps/core/test/routes/rows.test.ts`; `apps/core/test/routes/people/kinds.test.ts` |
| U3 | **Fault.** One `Fault` union of the DO codes and the edge outcomes. Each surface has one table from a fault to its answer. | `apps/core/src/contracts/fault.ts`; the tables in `apps/core/src/routes/people/answers.ts`, `apps/core/src/mcp/errors.ts`, `apps/core/src/do/artifact/sockets/protocol.ts` (`BYE_OF`) and `apps/shell/src/client/faults.ts` | the exhaustiveness test `apps/core/test/contracts/fault.test.ts`; `apps/core/test/routes/people/answers.test.ts`; `apps/shell/test/dom/client-faults.test.ts`; the MCP and route goldens |
| U4 | **Quotas.** Every limit that counts calls or bytes, with who enforces it and what a call past it gets. Configure writes wrangler's `LINK_RATE` from it. | `apps/core/src/contracts/quotas.ts`; the client's copies in `packages/proto/src/pacing.ts` | `apps/core/test/contracts/quotas.test.ts`; `scripts/test/configure.test.ts`; the guide golden |
| U5 | **Address.** One `Address` union of every URL on the two hosts, with `parseAddress` and `formatAddress`; the host-free grammars below it. | `packages/site/src/address.ts`; `packages/proto/src/address.ts`, `packages/proto/src/content-url.ts` | `packages/site/test/address.test.ts`; the round trip `apps/core/test/address-model.test.ts`; `apps/shell/test/dom/address-views.test.ts`; the token oracle `apps/core/test/oracle/tokens.test.ts` |
| U6 | **Card state.** One union of what a card client knows of its card, one pure `step`, and one access strategy (by link or in chat). The deck keeps each card's life (`opening`, `screen`, `kept`, `stopped`). | `apps/shell/src/client/card-state.ts`, `apps/shell/src/client/access.ts`, `apps/shell/src/shell/deck.ts` | `apps/shell/test/dom/client-card-state.test.ts`; `apps/shell/test/dom/client-access.test.ts`; the replay `apps/shell/test/oracle/replay.test.ts`; the probe and its recordings |
| U7 | **Shell-rt protocol.** One JSON-RPC envelope kit for both peers, the checks of every call from the page, and rt's one boot record. | `apps/shell/src/client/jsonrpc.ts`, `apps/shell/src/client/checks.ts`, `apps/shell/src/rt/boot.ts` | `apps/shell/test/dom/client-jsonrpc.test.ts`; `apps/shell/test/dom/client-checks.test.ts`; `apps/shell/test/dom/rt-boot.test.ts`; the frozen `CHECKS` in `apps/shell/test/oracle/pure.test.ts`; the bridge recordings |
| U8 | **The seams.** What a request, a tool, a card or the share panel needs from outside itself, as one typed object, so a test passes fakes. | `apps/core/src/deps.ts`, `apps/core/src/mcp/server.ts` (`buildServer`), `apps/shell/src/client/hooks.ts`, `apps/shell/src/client/clock.ts`, `apps/shell/src/share/host.ts` | the typecheck; `apps/shell/test/dom/client-seams.test.ts`; the core fakes in `apps/core/test/support/deps.ts` |

## 2. The rules of the tree

**Packages.**
1. Apps import packages; an app never imports another app. The shell imports `@kartka/proto` and `@kartka/site`
   only. `scripts` imports `@kartka/core` for its quota table (`@kartka/core/quotas`).
2. `packages/proto` is browser-safe shared code: the wire and the facts both sides state. It does no I/O and imports
   nothing outside proto. A constant that the browser bundles share is a plain literal, so esbuild inlines it
   (`packages/proto/test/literals.test.ts`).
3. `packages/site` holds what depends on the deployment: the hosts and the Address model (U5). It is browser-safe.

**Inside core** (`scripts/test/source-rules.test.ts` checks rules 4 and 5, and rule 6 for `domain/`).

4. `domain/` is pure: it imports only `lib/`, `contracts/`, `domain/` and proto.
5. `do/` imports only `lib/`, `contracts/`, `domain/`, `tokens/`, `do/`, proto and `cloudflare:workers`. It never
   imports `edge/`, `routes/`, `mcp/` or `publish/`. The DOs return Fault codes (U3); the surfaces word them.
6. `view/`, `domain/` and `lib/` know nothing about `Request` or `Env`.

**Everywhere.**
7. One home for each fact: a constant, a grammar or a header set lives in one module, beside the grammar or the
   enforcer that uses it. Only the quotas have a central table (U4).
8. A model replaces what it models: the old copy goes in the same change. No wrapper over old code.
9. Modules are named by responsibility, not by history or size.
10. No runtime import cycle and no unused export (`pnpm ratchet`; both allow-lists are empty and may only shrink).
11. A contract between the Worker and the DOs changes additively for one release: during a deploy an old Worker
    meets a new DO and the other way round. The old field goes in the next release. R1 is the refactor release
    (decision 124 Q14): `apps/core/src/contracts/compat.ts` names each field it keeps (the extend refusal's `reason`,
    the `now` that an old Worker still sends to `uploadsUse`), the modules that hold it and the release that removes
    it (`listFiles` with no page went in MG3's release, decision 127); `scripts/test/source-rules.test.ts` fails when
    a module words such a field and compat.ts does not name it.
12. Tests mirror the source tree. A module that moves takes its tests with it.

**Language and style.** TypeScript 7.1.2 only, strict; `any` only at a boundary, with a comment that says why.
Comments are short, in English, and say why. Every DO row and RPC argument holds epoch milliseconds; a token's
`exp` is unix seconds. Emails are lower case and trimmed before they reach a DO.

**Cost rules** (DECISIONS 3, ARCHITECTURE 11). No KV, no D1, no cron; the only DO timer is the trash alarm.
Hibernatable WebSockets only (`ctx.acceptWebSocket`), with no `setInterval` or `setTimeout` in a DO. One document
change writes one row: no counter rows, no secondary indexes. A request with a bad token, id or shape is answered
before any DO is touched. One DO request per flow.

**Typed stubs.** Never call methods on `env.ARTIFACT.get(...)` directly: recursive JSON types make the generated
stub types fail (TS5114). Use `artifactStub` and `spaceStub` from `apps/core/src/contracts/stubs.ts`. RPC results
are plain objects; branch on `ok`.

**Generated files** (never edit them, never commit them). `pnpm build` writes `apps/shell/static/shell.js`,
`shell.css`, `share.<hash>.js`, `share.<hash>.css`, `l-<code>.<hash>.json` and `s-<code>.<hash>.json`;
`apps/shell/src/generated/` (the locale and share hashes); and `apps/core/src/generated/rt.gen.ts`,
`kartka-d.gen.ts` and `viewer.gen.ts`. `pnpm configure` writes `apps/core/wrangler.jsonc`,
`apps/shell/static/_headers`, `apps/core/src/generated/deploy.gen.ts` and `packages/site/src/generated/hosts.gen.ts`
(`docs/DEV.md` 4). `wrangler types` writes `apps/core/worker-configuration.d.ts`.

## 3. packages/proto

Source under `packages/proto/src/`, tests under `packages/proto/test/`. Each module is a package export
(`@kartka/proto/<name>`).

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `address.ts` | The token grammar without hosts: the kind a token looks like, a follow token's parts, the lifetimes, the shell and page paths, the signed-in card address, the key split, the near-token rule and the escape of a reserved place (U5; decision 128). | `tokenShape`, `splitFollowToken`, `shellPath`, `pagePath`, `cardPath`, `cardKey`, `placeOf`, `placePathOf`, `cardPathOf`, `openPath`, `viaOf` | `address.test.ts`; `apps/core/test/address-model.test.ts` |
| `bridge.ts` | The page-shell bridge: JSON-RPC 2.0 over a MessagePort, the handshake, the methods and notifications. | `BRIDGE_VERSION`, `BridgeMethods`, `BridgeNotifications`, `RPC_ERROR` | `apps/shell/test/dom/rt-bridge.test.ts` |
| `content-url.ts` | The content host's URLs without hosts: a publish's base and an upload under it (U5). | `contentUrlAt`, `contentFileUrlAt`, `contentPath` | `content-url.test.ts` |
| `data.ts` | The document model: JSON values, paths, the delete sentinel, the size and rate bounds. | `JsonValue`, `DELETE_FIELD`, `DOC_MAX_BYTES`, `WRITES_PER_SECOND_MAX` | `guards.test.ts` |
| `drift.ts` | A type-only check that `page-api.ts` stays equal to the wire types. | none | the package typecheck |
| `files.ts` | A card file's path, and a person's upload's file name in its header. | `ASSET_PATH_RE`, `encodeFileName`, `decodeFileName` | `files.test.ts` |
| `guards.ts` | Total validators for hostile input (socket JSON, structured clones from a page). | `validateWriteOps`, `validateQuery`, `isNavHash`, `isHttpUrl` | `guards.test.ts` |
| `html.ts` | The agent HTML rules that the Worker and the chat viewer share: the CSP, the head insert, the srcdoc. | `agentCsp`, `AGENT_CDNS`, `insertAtHead`, `chatSrcdoc` | `apps/core/test/routes/content/serve.test.ts` |
| `ids.ts` | Id formats and their brands. | `ArtifactId`, `isArtifactId`, `TITLE_MAX`, `revisionVersion` | `ids.test.ts` |
| `images.ts` | The image proxy's URL, and the URL rewrite that the Worker and rt both do. | `imageProxyUrl`, `parseImageProxyPath`, `rewriteSrcset`, `rewriteCssUrls` | `images.test.ts` |
| `json.ts` | The bounded walk of a JSON value and its UTF-8 size. | `walk`, `jsonByteLength`, `isPlainObject` | `apps/core/test/oracle/data.test.ts` |
| `nav.ts` | Navigation inside a card and between cards: the constants, grammars and bridge methods. | `NAV_VERSION`, `NAV_HASH_RE`, `NAV_ENTRIES_MAX`, `NavMethods` | `nav.test.ts` |
| `place.ts` | The place inside a card: its path form, the fragment that goes into it with no loss and comes back byte for byte, and the place rule, shared by the Worker and the shell (decision 128). No imports. | `canonicalPlace`, `placeOfHash`, `hashOfPlace`, `PLACE_MAX` | `apps/core/test/address-model.test.ts` |
| `pacing.ts` | The client's copies of the server's pacing numbers (U4). | `SOCKET_RATE`, `NAV_GATE`, `RATE_WINDOW_MS` | `apps/core/test/contracts/quotas.test.ts` |
| `page-api.ts` | The public page API, served to agents as `kartka.d.ts`; types only, no imports. | `Kartka`, `Db`, `FileStore`, `KvStore` | `apps/shell/test/dom/bridge-integration.test.ts` |
| `paths.ts` | Document, collection and field paths. | `isDocPath`, `pathSegments`, `parentOf` | `apps/core/test/oracle/data.test.ts` |
| `slug.ts` | The slug of a card's title: the Ukrainian table of 2010, at most 48 characters (decision 128). | `slugOf`, `SLUG_MAX` | `apps/core/test/address-model.test.ts` |
| `query.ts` | The store's query and write semantics, for clients that hold documents. | `runQuery`, `applyOp`, `mergePatch`, `coalesce` | `query.test.ts` |
| `share.ts` | The share panel's wire: the request header, levels, caps, extend steps, the link and opens shapes. | `KARTKA_REQUEST_HEADER`, `EXTEND_STEPS_S`, `LinkWire`, `OpensWire`, `LinksOp` | `apps/core/test/routes/owner/links-api.test.ts` |
| `storage.ts` | A page's Web Storage on the wire: the areas, the cap, the frame name. | `StorageArea`, `STORAGE_MAX_BYTES`, `STORAGE_NAME_PREFIX` | `apps/shell/test/dom/client-storage.test.ts` |
| `viewer.ts` | The chat viewer's contract with the MCP tools. | `VIEWER_URI`, `CARD_TOOLS`, `parseCardToolResult`, `parseViewerOpenResult` | `apps/shell/test/dom/viewer.test.ts` |
| `ws.ts` | The socket protocol between a card client and the Artifact DO. | `WS_SUBPROTOCOL`, `ClientMessage`, `ServerMessage`, `ByeReason` | `ws.test.ts` |

## 4. packages/site

Source under `packages/site/src/`, tests under `packages/site/test/`.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `hosts.ts` | The two public hosts, from the generated `hosts.gen.ts`. | `HOST`, `ORIGIN`, `MCP_URL` | `apps/core/test/address-model.test.ts` |
| `address.ts` | U5: every URL of the deployment as one `Address`; a `ref`; the owner's sign-in entry and signed-in address. | `parseAddress`, `formatAddress`, `parseRef`, `shellUrl`, `followUrl`, `openUrl`, `cardUrl`, `isOpenUrl`, `ownerAddress` | `address.test.ts` |

## 5. apps/core: the Worker

Source under `apps/core/src/`, tests under `apps/core/test/`. One Worker serves the shell host and the content host.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `index.ts` | The entry: routes each request by host and path, builds its `CoreDeps`, exports the DO classes. | `default`, `ArtifactDO`, `SpaceDO` | `routing.test.ts` |
| `deps.ts` | U8: `CoreDeps` and one narrow view per surface. | `CoreDeps`, `EdgeDeps`, `OwnerDeps`, `ContentDeps`, `PublishDeps`, `McpDeps` | `support/deps.ts` |
| `env.ts` | The token keys from the bindings (the `Env` types are generated). | `tokenKeys` | `routes/content/serve.test.ts` |

**contracts/**: the shapes that cross between the Worker and the DOs, and the tables that more than one side reads.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `artifact-rpc.ts` | The Artifact DO's contract: its callers, rows, RPC inputs and answers. | `Caller`, `Subject`, `LinkRow`, `MemberRow`, `ArtifactMeta` | `contracts/artifact-rpc.test.ts` |
| `compat.ts` | The one-release compat fields of the Worker-DO contracts, each with the release that removes it (rule 11). | `FROM_REASON`, `EXTEND_REASON_OF` | `domain/sharing.test.ts` |
| `fault.ts` | U3: the one `Fault` union. | `Fault`, `EdgeFault`, `PublishFault`, `Denied`, `Ok`, `Err` | `contracts/fault.test.ts` |
| `forward.ts` | How the shell host's routes reach the Artifact DO: RPC, and the socket upgrade with its claims header. | `buildUpgradeRequest`, `parseSocketClaims`, `parseFollowClaims`, `CLAIMS_HEADER` | `oracle/caller-wire.test.ts` |
| `opens.ts` | The opens log's dataset layout and its reader's shape. | `OPENS_LAYOUT`, `OpenEvent`, `OpensReader` | `analytics/opens.test.ts` |
| `quotas.ts` | U4: the quota table. | `QUOTAS`, `LINK_RATE_LIMIT`, `LINK_RATE_PERIOD_S`, `MCP_RESULT_MAX_BYTES` | `contracts/quotas.test.ts` |
| `r2-keys.ts` | The R2 key layout, the manifest and the staged uploads. | `assetKey`, `fileKey`, `Manifest`, `assetContentType` | `contracts/r2-keys.test.ts` |
| `space-rpc.ts` | The Space DO's contract: the owner's index and the staged uploads. | `SpaceEntry`, `UploadDeclare`, `UPLOAD_KEEP_MS` | `contracts/space-rpc.test.ts` |
| `stubs.ts` | Typed stubs of the two DOs. | `artifactStub`, `spaceStub`, `spaceStubById` | `contracts/stubs.test.ts` |

**domain/**: pure rules (rule 4).

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `caller.ts` | U1: grants, proofs, the tags and keys built from them. | `Grant`, `Caller`, `grantTag`, `budgetKey`, `rateKey`, `socketTags`, `markClient` | `domain/caller.test.ts` |
| `policy.ts` | U1: the surface policies and `disclose` (decision 119). | `PERSON_ROUTE`, `AGENT_TOOL`, `MEMBER_ADMIN`, `MEMBER_ONLY`, `MEMBER_ONLY_TRASHED`, `disclose`, `admit` | `domain/policy.test.ts` |
| `levels.ts` | The order of the access levels. | `LEVELS`, `levelAllows`, `minLevel` | `domain/levels.test.ts` |
| `sharing.ts` | The share-link rules: person, level, expiry, extend, the order of rows. | `checkPerson`, `checkLevel`, `checkExtend`, `isWorking`, `EXPIRES_IN_MAX_S` | `domain/sharing.test.ts` |
| `edges.ts` | Links between cards: the `kartka:` grammar and the edge scan of a version. | `parseKartkaLink`, `scanEdges`, `reachOf` | `domain/edges.test.ts` |
| `follow.ts` | The follow rules: the delegation, the follow tags, the cuts. | `delegation`, `followSocketTags`, `cutKey`, `cutMatches` | `domain/follow.test.ts` |

**tokens/** and **lib/**

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `tokens/mac.ts` | Mint and verify each token kind: link, owner, content, view, follow. | `mintLinkToken`, `verifyLinkToken`, `verifyRootToken`, `verifyFollowToken` | `tokens/mac.test.ts` |
| `lib/bytes.ts` | Bytes, base64, hex, sha256 and HMAC. | `hmacSha256`, `sha256Hex`, `base64url`, `timingSafeEqual` | `lib/bytes.test.ts` |
| `lib/char-refs.ts` | HTML character references for the two readers that decode them. | `refDecoder` | `lib/char-refs.test.ts` |
| `lib/log.ts` | The one shape of a failure in the logs: the message only. | `logFailure` | `lib/log.test.ts` |
| `lib/r2.ts` | R2 batch deletes. | `deleteKeys`, `deletePrefix` | `lib/r2.test.ts` |
| `lib/rolling.ts` | A rolling-window counter in memory (the strict count per link). | `RollingLimit` | `lib/rolling.test.ts` |
| `lib/time.ts` | Time units and ISO forms. | `nowSec`, `iso`, `DAY_MS` | `lib/time.test.ts` |
| `lib/upload-token.ts` | The agent-upload token in an upload URL. | `formatUploadToken`, `parseUploadToken`, `uploadKeyOf` | `lib/upload-token.test.ts` |

**edge/**: the kit that every surface builds on.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `access.ts` | Verify a Cloudflare Access assertion. | `verifyAccess`, `normalizeEmail` | `edge/access.test.ts` |
| `access-gate.ts` | The gate in front of `/mcp` and `/open/*`. | `isAccessGatePath`, `handleAccessGate` | `edge/access-gate.test.ts` |
| `answer.ts` | A JSON or text answer with its status. | `json`, `text`, `busy` | `routes/people/answers.test.ts` |
| `body.ts` | Request and response bodies: declared length, a bounded head, an exact read. | `contentLength`, `readHead`, `readExact`, `pumpExact` | `edge/body.test.ts` |
| `headers.ts` | U2: every header set, one per kind of answer. | `CODE`, `API`, `OWNER`, `CONTENT`, `TEXT_VIEW` | `routing.test.ts` |
| `hold.ts` | The bytes the large-body routes hold at once in one isolate. | `hold`, `holdWhile`, `heldBytes` | `edge/hold.test.ts` |
| `share-links.ts` | The words of the share links and a link as the surfaces show it. | `linkInfo`, `linkBody`, `linkUrl` | `edge/share-links.test.ts` |
| `slots.ts` | The rate limit per link: one slot of a budget. | `takeSlot` | `edge/slots.test.ts` |

**routes/**: what people and the owner's browser reach.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `routes/people/table.ts` | U2: the people routes as data. | `ROUTES`, `PeopleRoute`, `rowsAt` | `routes/people/table.test.ts` |
| `routes/people/serve.ts` | U2: the one pipeline: method, id, query, proof, slot, DO call, answer. | `servePeople`, `reach` | `routes/people/kinds.test.ts` |
| `routes/people/answers.ts` | U3: the answer of each outcome, per route. | `READ_ANSWERS`, `WS_ANSWERS`, `API_ANSWERS`, `refusal` | `routes/people/answers.test.ts` |
| `routes/people/page.ts` | The shell's page and static files on the shell host. | `servePage`, `serveAsset`, `HASHED_ASSET_RE` | `routes/shell-files.test.ts` |
| `routes/people/page-rewrite.ts` | The shell page's two rewrites: the preview title and the owner shell. | `titleShell`, `ownerShell` | `routes/people/text-view.test.ts` |
| `routes/people/text-view.ts` | The text view, `index.md` and the preview title. | `textView`, `title`, `parseIndexMdQuery` | `routes/people/text-view.test.ts` |
| `routes/people/ws.ts` | `GET /ws/<id>`: the token in the subprotocol, the upgrade. | `upgrade`, `offeredToken` | `routes/people/code-routes.test.ts` |
| `routes/people/upload.ts` | `POST /api/<id>/files`: a person's upload. | `upload`, `bearerToken` | `routes/sockets-uploads.test.ts` |
| `routes/people/up.ts` | `PUT /up/<space id>.<secret>`: an agent's staged upload. | `handleUp` | `routes/people/up.test.ts` |
| `routes/owner/page.ts` | `/open/<id>[?via=<A>]`: the owner page and its token request. | `serveOpen`, `notFound` | `routes/owner/page.test.ts` |
| `routes/owner/links-api.ts` | The share panel's link and opens requests on the owner address. | `linksAnswer`, `opensAnswer`, `LINKS_ANSWERS` | `routes/owner/links-api.test.ts` |
| `routes/content/serve.ts` | The content host: agent HTML and files by content token, rt inlined, the cache. | `handleContentHost`, `injectRuntime`, `parseContentPath` | `routes/content/serve.test.ts` |
| `routes/discovery.ts` | The OAuth discovery documents next to `/mcp`. | `handleWellKnown`, `isWellKnownPath` | `routes/discovery.test.ts` |

**mcp/**: the agents' surface.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `http.ts` | The transport on `/mcp`: the Origin allow-list, the methods, the hold budget. | `serveMcp` | `mcp/http.test.ts` |
| `server.ts` | U8: one server per request, with the viewer resource and the tool table. | `buildServer`, `TOOL_NAMES` | `mcp/budget.test.ts` |
| `tool.ts` | What a tool is: one row of the tool table. | `tool`, `Tool`, `ToolContext` | `mcp/access.test.ts` |
| `access.ts` | Who a tool acts as: the read and owner resolution of a `ref`. | `readAs`, `ownerAs`, `refused` | `mcp/access.test.ts` |
| `errors.ts` | U3: the hint of each fault that a tool answers. | `ERROR_HINTS`, `fail`, `denied`, `answeredAs` | `contracts/fault.test.ts` |
| `guide.ts` | The `guide` tool's text. | `guideText`, `GUIDE_TOPICS`, `ALLOWED_CDNS` | `mcp/guide.test.ts` |
| `page.ts` | Paging under the result cap: cursors, packing, text slices. | `encodeCursor`, `decodeCursor`, `pack`, `keysetPage` | `mcp/budget.test.ts` |
| `read.ts` | `kartka_read`'s outline and literal search. | `outlineText`, `findSnippets` | `mcp/read.test.ts` |
| `result.ts` | Tool results: one text block. | `ok`, `okText`, `okChunk`, `resultBytes` | `mcp/golden/answers.test.ts` |
| `schema.ts` | The input schemas and their shared atoms. | `lean`, `ref`, `cursor`, `docPath` | `mcp/golden/edges.test.ts` |
| `viewer.ts` | The chat card's MCP Apps resource and `_meta`. | `registerViewer`, `CARD_META`, `APP_ONLY` | `mcp/tools/viewer.test.ts` |
| `tools/pages.ts` | The page tools: guide, publish, edit, upload, read, list, show, trash. | `PAGE_TOOLS` | `mcp/tools/pages.test.ts` |
| `tools/data.ts` | The data tools: documents and uploaded files. | `DATA_TOOLS` | `mcp/tools/data.test.ts` |
| `tools/sharing.ts` | The sharing tools: links, who opened them, members. | `SHARING_TOOLS`, `makeLinks` | `mcp/tools/sharing.test.ts` |
| `tools/viewer.ts` | `kartka_show` and the card-only `viewer_open`. | `VIEWER_TOOLS` | `mcp/tools/viewer.test.ts` |

**publish/**: one pipeline for `kartka_publish` and `kartka_edit`.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `pipeline.ts` | Validate, write, commit: a new card or a new version. | `publishNew`, `publishReplace`, `publishVersion` | `publish/pipeline.test.ts` |
| `edit.ts` | `kartka_edit`'s exact replacements and file changes. | `editArtifact`, `applyEdits` | `publish/edit.test.ts` |
| `inputs.ts` | The input bounds and `prepareFiles`: decode, clean, scan, hash. | `prepareFiles`, `checkTitle`, `PUBLISH_FILE_MAX_BYTES` | `publish/inputs.test.ts` |
| `sources.ts` | Where a version's files come from: inline, a staged upload, the base version. | `resolveSources`, `claimUploads`, `releaseUploads` | `publish/pipeline.test.ts` |
| `write.ts` | Write a version under a fresh R2 prefix, then commit or delete it. | `writeVersion`, `commitOrDelete` | `publish/cleanup.test.ts` |
| `secrets.ts` | The secret scan at publish. | `scanText`, `scanName` | `publish/secrets.test.ts` |
| `read-cache.ts` | A stored file's text for `kartka_read`, and its cache copy. | `readAsset`, `readCached`, `elide` | `publish/read-cache.test.ts` |
| `feedback.ts` | What a publish tells the agent: the agent view and the link checks. | `agentViewField`, `linkChecks` | `mcp/tools/pages.test.ts` |
| `refusal.ts` | U3: the pipeline's expected failure. | `Refused`, `refused` | `publish/inputs.test.ts` |

**do/**: the two Durable Objects (rule 5).

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `schema.ts` | The SQLite schema of both DOs and the migration runner. | `ARTIFACT_MIGRATIONS`, `SPACE_MIGRATIONS`, `migrate`, `REACH_ROW`, `COUNTER` | `do/schema.test.ts`, `migrate/mg1.test.ts`, `migrate/mg2.test.ts`, `migrate/mg3.test.ts` |
| `store.ts` | The documents of one artifact: one row per document change. | `DocStore`, `Store` | `do/store.test.ts` |
| `artifact/index.ts` | `ArtifactDO`: the thin class over the RPC groups below. | `ArtifactDO` | the `do/artifact/` tests |
| `artifact/card.ts` | One card's state inside its DO, shared by every group. | `Card`, `Host` | the `do/artifact/` tests |
| `artifact/access.ts` | Who a caller is on this card, through U1's policies. | `access`, `need`, `resolveAccess` | `do/artifact/access.test.ts` |
| `artifact/rows.ts` | The link and member rows and their SQL. | `CardRows` | `do/artifact/access.test.ts` |
| `artifact/meta.ts` | The card's `meta` rows and their codecs, its `edges` rows (the edges and the reach) and its `counters` rows (the day counters). | `MetaRepo` | `do/artifact/meta.test.ts`, `do/artifact/budget.test.ts` |
| `artifact/input.ts` | The refusal and the text check that every group shares. | `err`, `isText` | the `do/artifact/` tests |
| `artifact/lifecycle.ts` | Create, commit, trash, restore and the trash alarm. | `create`, `commitVersion`, `trash`, `restore`, `alarm` | `do/artifact/lifecycle.test.ts` |
| `artifact/data.ts` | The data over RPC: MCP, `data.json`, the agent view. | `dataQuery`, `dataWrite`, `dataJson`, `agentView` | `do/artifact/data.test.ts` |
| `artifact/files.ts` | The `files` rows of people's uploads. | `recordFile`, `canUpload`, `listFiles` | `do/artifact/files.test.ts` |
| `artifact/budget.ts` | The day's write and upload ceilings, and when their `counters` rows are written. | `DailyBudget` | `do/artifact/budget.test.ts` |
| `artifact/members.ts` | The editors. | `addMember`, `removeMember` | `do/artifact/members.test.ts` |
| `artifact/share-links.ts` | Create, list, revoke and extend share links. | `createLink`, `listLinks`, `revokeLink`, `extendLink` | `do/artifact/share-links.test.ts` |
| `artifact/follow.ts` | Links between cards: A vouches, B keeps the cuts. | `vouch`, `followCut`, `Follows` | `do/artifact/follow.test.ts` |
| `artifact/opens.ts` | One opens-log point where access is granted. | `logOpen` | `do/artifact/sockets/protocol.test.ts` |
| `artifact/space-sync.ts` | The background chain that keeps each member's Space row. | `SpaceSync`, `spaceEntry` | `do/artifact/space-sync.test.ts` |
| `artifact/sockets/protocol.ts` | The card's sockets: upgrade, hello, welcome, `sub`, `write`, `ct_req`, bye. | `upgrade`, `message`, `closed`, `BYE_OF` | `do/artifact/sockets/protocol.test.ts` |
| `artifact/sockets/state.ts` | What a socket carries across hibernation. | `SocketAttachment`, `socketCaller` | `do/artifact/sockets/state.test.ts` |
| `space/index.ts` | `SpaceDO`: one per owner. | `SpaceDO` | `do/space/index-rows.test.ts` |
| `space/index-rows.ts` | The owner's index of cards. | `upsert`, `list`, `markTrashed` | `do/space/index-rows.test.ts` |
| `space/uploads.ts` | The owner's staged agent uploads. | `Uploads` | `do/space/uploads.test.ts` |

**view/**: the agent view, pure (rule 6).

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `detect.ts` | Who asks for a share link: a browser, an agent or a preview bot. | `negotiate`, `prefersMarkdown`, `PREVIEW_BOT_TOKENS` | `view/detect.test.ts` |
| `markdown.ts` | The markdown primitives of the text view. | `mdValue`, `tableRow`, `escapeInline` | `view/markdown.test.ts` |
| `feedback.ts` | The agent-view warnings of a publish. | `feedback`, `AGENT_WARNINGS_MAX` | `view/feedback.test.ts` |
| `extract/index.ts` | The extractor: static text, JSON islands and notes of `index.html`. | `extractView`, `extractForPublish` | `view/extract/index.test.ts` |
| `extract/model.ts` | The extract's shape and limits. | `Extract`, `EXTRACT_VERSION`, `EXTRACT_LIMITS` | `view/extract/index.test.ts` |
| `extract/collector.ts` | The extract's HTMLRewriter state machine. | `Collector`, `scriptKind` | `view/extract/collector.test.ts` |
| `extract/islands.ts` | The JSON islands within their budget. | `Islands` | `view/extract/islands.test.ts` |
| `extract/notes.ts` | The author's notes. | `Notes` | `view/extract/notes.test.ts` |
| `extract/scripts.ts` | The inline scripts, for the publish checks. | `scriptFacts` | `view/extract/index.test.ts` |
| `extract/text.ts` | Text helpers: references, whitespace, link and image addresses. | `decodeRefs`, `collapse`, `linkUrl` | `lib/char-refs.test.ts` |
| `extract/cache.ts` | The extract's Cache API entry. | `loadExtract`, `readExtract`, `writeExtract` | `view/extract/cache.test.ts` |
| `render/view.ts` | The text view: header, notice, fenced content, footer. | `renderView`, `renderPagePart` | `view/render/view.test.ts` |
| `render/context.ts` | One answer as it is built: input, context, body writer. | `RenderInput`, `Ctx`, `Section` | `view/render/links.test.ts` |
| `render/data.ts` | The data part: documents as tables. | `dataSection`, `writeDocTable` | `view/render/data.test.ts` |
| `render/islands.ts` | The islands merged with the loaded documents. | `islandSection`, `mergeIslands` | `view/render/islands.test.ts` |
| `render/links.ts` | The links to other kartka pages. | `linksSection` | `view/render/links.test.ts` |

**images/**, **media/** and **analytics/**

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `images/extract.ts` | A version's image list, made at publish. | `extractImageUrls`, `parseImageList` | `images-extract.test.ts` |
| `images/rules.ts` | Which outside URLs the proxy may fetch. | `proxyableUrl` | `images-rules.test.ts` |
| `images/sign.ts` | The MAC of a proxied image URL. | `imageMac`, `verifyImageMac` | `images-sign.test.ts` |
| `images/rewrite.ts` | Point the listed URLs at the proxy in served HTML and CSS. | `rewriteHtml`, `rewriteCss` | `images-rewrite.test.ts` |
| `images/proxy.ts` | The image proxy under `/img/`. | `handleImages`, `serveImage` | `images-proxy.test.ts` |
| `images/decode.ts` | The spellings a URL may take in a text file. | `decodeHtmlEntities`, `decodeJsEscapes` | `images-extract.test.ts` |
| `images/types.ts` | The seam between publish and the image list. | `VersionText`, `VersionExtras` | `publish/pipeline.test.ts` |
| `media/index.ts` | The media cleaner: no location or camera data, the orientation kept. | `cleanMedia`, `needsCleaning` | `media/detect.test.ts` |
| `media/sniff.ts` | What a file is, by its first bytes. | `sniff`, `sniffType`, `sniffRaster` | `media/sniff.test.ts` |
| `media/bytes.ts` | Bounded byte reads and patches. | `Reader`, `applyPatches`, `assemble` | `media/bounds.test.ts` |
| `media/exif.ts` | The orientation: the only Exif kept. | `readOrientation`, `orientationTiff` | `media/orientation.test.ts` |
| `media/jpeg.ts`, `media/png.ts`, `media/gif.ts`, `media/webp.ts` | One cleaner per image format, each an allowlist. | `cleanJpeg`, `cleanPng`, `cleanGif`, `cleanWebp` | `media/fuzz.test.ts` |
| `media/isobmff.ts`, `media/webm.ts` | The video cleaners (MP4, MOV, AVIF; WebM). | `cleanIsobmff`, `cleanWebm` | `media/video.test.ts` |
| `media/still.ts` | BMP and ICO checks. | `checkBmp`, `cleanIco` | `media/still.test.ts` |
| `analytics/opens.ts` | The opens log reader for `link_log` and the panel's count. | `linkOpens`, `opensQuery`, `summarize` | `analytics/opens.test.ts` |

## 6. apps/shell: the browser code

Source under `apps/shell/src/`, tests under `apps/shell/test/`. Three entries, each one bundle: `shell.ts`
(`shell.js`, the link and owner shell), `rt.ts` (rt, inlined into every agent page) and `viewer.ts` (the chat
card). The share panel is a lazy fourth bundle, `share/panel.ts`. The words of the chrome are in
`apps/shell/i18n/<code>.json`, the panel's in `share/i18n/<code>.json`.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `shell.ts` | The shell's entry: the locale, the deck, the share trigger, Copy, the page's `kartka.share` (decisions 128 to 130). | none (runs on import) | `dom/shell.test.ts`; `dom/shell-share.test.ts` |
| `rt.ts` | rt's entry. | none (runs on import) | `dom/rt.test.ts` |
| `viewer.ts` | The chat viewer's entry. | none (runs on import) | `dom/viewer.test.ts` |
| `paths.ts` | The shell's addresses: the location, the signed-in address, the place in the path, the sign-in entry, the owner root, the owner token request (decision 128). | `parseLocation`, `parseCardLocation`, `baseOf`, `placeUrl`, `placeHashAt`, `signInPath`, `addressOf`, `ownerToken`, `cardPath` | `dom/paths.test.ts`; `dom/deck-units.test.ts` |

**client/**: the card client that the shell and the viewer share.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `shell.ts` | The card client: the socket protocol and the bridge server over the parts below. | `Shell` | `dom/client-shell.test.ts` |
| `card-state.ts` | U6: one card's state and its pure step. | `CardState`, `step`, `endScreenOf`, `canShare` | `dom/client-card-state.test.ts` |
| `access.ts` | U6: how a card proves who reads it: by link, or in chat. | `CardAccess`, `linkAccess`, `chatAccess` | `dom/client-access.test.ts` |
| `hooks.ts` | U8: what a card client needs from its host. | `CardHooks`, `ShellDeps`, `StatusView` | `dom/client-seams.test.ts` |
| `clock.ts` | U8: a card's one clock. | `Clock`, `browserClock` | `dom/client-clock.test.ts` |
| `jsonrpc.ts` | U7: the envelope kit. | `envelopeOf`, `success`, `failure` | `dom/client-jsonrpc.test.ts` |
| `checks.ts` | U7: the checks of every call from the page. | `parseCall`, `isBridgeHello` | `dom/client-checks.test.ts` |
| `faults.ts` | U3: the browser's fault tables. | `CARD_ENDS`, `END_CODE`, `FINAL_LINE`, `linksNotice` | `dom/client-faults.test.ts` |
| `conn.ts` | The WebSocket: one at a time, backoff, the ping. | `Wire`, `browserSocketFactory` | `dom/client-conn.test.ts` |
| `cache.ts` | The document cache and the outbox overlay. | `DocCache` | `dom/client-cache.test.ts` |
| `outbox.ts` | When the page's writes leave. | `cardOutbox` | `dom/client-outbox.test.ts` |
| `subs.ts` | The card's reads: `sub`, snapshots. | `cardSubs` | `dom/client-subs.test.ts` |
| `frame.ts` | The sandboxed frame and the wait of a new frame. | `sandboxedFrame`, `waitingFrame` | `dom/client-frame.test.ts` |
| `frames.ts` | The frame on screen and the one that waits on top. | `cardFrames` | `dom/client-frames.test.ts` |
| `storage.ts` | A page's Web Storage, the shell's half. | `browserStore`, `memoryStore`, `applyChanges` | `dom/client-storage.test.ts` |
| `upload.ts` | A page's file upload. | `upload` | `dom/client-upload.test.ts` |

**rt/**: the runtime in the agent's page.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `runtime.ts` | Wires the bridge, the globals, storage, navigation, links and the frame height. | `startRuntime` | `dom/rt.test.ts` |
| `boot.ts` | U7: what rt knows of its frame before the shell speaks. | `frameBoot`, `portBase` | `dom/rt-boot.test.ts` |
| `bridge.ts` | The page side of the bridge. | `Bridge` | `dom/rt-bridge.test.ts` |
| `db.ts`, `snap.ts`, `values.ts`, `errors.ts` | `kartka.use("db")`, its frozen snapshots and its errors. | `createDb`, `docSnapshot`, `KartkaError` | `dom/rt-db.test.ts` |
| `files.ts`, `kv.ts` | `kartka.use("files")` (images made smaller first) and `kartka.use("storage")`. | `createFiles`, `createKv` | `dom/rt.test.ts` |
| `storage.ts` | `localStorage` and `sessionStorage` as in a browser. | `installStorage` | `dom/rt.test.ts` |
| `links.ts` | The one link router: every click and `window.open`. | `installLinks` | `dom/rt-links.test.ts` |
| `nav/nav.ts`, `nav/dialogs.ts`, `nav/esc.ts`, `nav/mark.ts`, `nav/pos.ts`, `nav/url.ts` | Navigation inside a card, the page's half: history, dialogs, Esc, native entries, the position. | `installNav`, `installDialogs`, `onEsc`, `classify` | `dom/rt-nav.test.ts` |
| `restore.ts` | Where the person is, and how to get back there. | `currentPos`, `restorePos` | `dom/rt-restore.test.ts` |
| `hit.ts` | The row of a `kartka:ID#ROW` link. | `showHit` | `dom/rt-hit.test.ts` |
| `zoom.ts` | The photo viewer for `data-k-zoom`. | `installZoom` | `dom/rt-zoom.test.ts` |
| `images.ts` | Images from other sites, the page's half. | `installImageProxy` | `dom/rt-images.test.ts` |
| `dom.ts`, `motion.ts` | The content height, the scroll lock, reduced motion. | `observeContentHeight`, `motion` | `dom/rt-chat.test.ts` |

**shell/**: the link shell's chrome.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `deck.ts` | U6: the cards of one tab and moving between them. | `Deck` | `dom/shell-deck.test.ts` |
| `nav.ts` | Navigation inside a card, the top document's half: history, the gates. | `PushGate`, `SwitchGate`, `windowHistory` | `dom/shell-nav.test.ts` |
| `stage.ts` | A card's box in the stage, its frames, its socket URL. | `cardBox`, `socketUrl` | `dom/shell-stage.test.ts` |
| `boot.ts` | The owner page's boot: the owner token, in memory only; the sign-in with the place and its loop guard (decision 128). | `bootOwner` | `dom/shell.test.ts` |
| `locale.ts` | The chrome's language at runtime. | `startLocale`, `fetchTable` | `dom/locale.test.ts` |
| `strings.ts` | Every word of the chrome in English. | `EN`, `LOCALES`, `fill` | `dom/locale.test.ts` |
| `timing.ts` | The chrome's timings. | `LOADER_MS`, `FOLD_MS` | `dom/shell-views-loader.test.ts` |
| `views/loader.ts` | The cold-open loader. | `loaderView` | `dom/shell-views-loader.test.ts` |
| `views/pill.ts` | The back pill. | `backPill` | `dom/shell-views-pill.test.ts` |
| `views/status-view.ts` | The card's state in words and the end screens. | `statusView` | `dom/shell-views-status.test.ts` |
| `views/toast.ts` | The toast and the line. | `toastView` | `dom/shell-views-toast.test.ts` |
| `views/copy.ts` | Copy: the button, the address of the place, the clipboard, the toast's words (decision 129). | `copyButton`, `placeName`, `writeText` | `dom/shell-share.test.ts` |

**share/** and **ui/**: the owner's share panel. `share/trigger.ts` is in `shell.js`; the rest is `share.js`.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `share/host.ts` | U8: the one contract between `shell.js` and `share.js`; types only. | `ShareHost`, `SharePanel`, `ShareModule` | `dom/client-seams.test.ts` |
| `share/trigger.ts` | The chain button and the lazy load. | `shareTrigger` | `dom/shell-share.test.ts` |
| `share/panel.ts` | The panel's entry: one dialog, the phone's sheet or the PC popover. | `mount`, `wordsPath` | `dom/share.test.ts` |
| `share/links.ts` | The one client of the link and opens requests. | `linksApi`, `linksInit` | `dom/share.test.ts` |
| `share/view/state.ts` | The panel's state holder. | `panelState` | `dom/share-state.test.ts` |
| `share/view/form.ts`, `share/view/radio.ts` | The form: name, level, expiry, Create. | `form`, `radioGroup` | `dom/share-view-form.test.ts` |
| `share/view/link-screen.ts` | One link's screen: copy, send, QR, extend, revoke, opens. | `linkScreen` | `dom/share-view-link.test.ts` |
| `share/view/rows.ts` | Active links and the ended ones. | `linkRows` | `dom/share-view-rows.test.ts` |
| `share/view/format.ts`, `share/view/bits.ts` | How a link's term reads, and the small shared pieces. | `termOf`, `leftOf`, `metaLine` | `dom/share-view-format.test.ts` |
| `share/view/notice.ts`, `share/view/dom.ts` | The notices and the DOM helpers. | `notice`, `el`, `icon` | `dom/share-safety.test.ts` |
| `share/send.ts` | Copy and send a minted link. | `copyLink`, `sendLink` | `dom/share-state.test.ts` |
| `share/qr.ts` | A small QR encoder. | `qrEncode`, `qrSvg` | `dom/share-qr.test.ts` |
| `share/words.ts` | The panel's English words; a count's plural forms. | `SHARE_EN`, `shareText`, `Plural`, `fits` | `dom/share-safety.test.ts` |
| `share/types.ts` | The panel's own types. | `ShareCtx`, `ShareView` | `dom/share-state.test.ts` |
| `ui/sheet-drag.ts` | The sheet that follows the finger. | `sheetDrag` | `dom/ui-sheet-drag.test.ts` |
| `ui/popover.ts` | The PC popover under its button. | `popover`, `placement` | `dom/ui-popover.test.ts` |

**viewer/**: the chat card.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `viewer/app.ts` | The viewer: the card client in chat mode. | `Viewer` | `dom/viewer.test.ts` |
| `viewer/host.ts` | The MCP Apps host bridge. | `HostRpc` | `dom/viewer-bridge.test.ts` |
| `viewer/layout.ts` | The card's height rules. | `layoutOf`, `inlineCap` | `dom/viewer-layout.test.ts` |
| `viewer/chrome.ts`, `viewer/theme.ts` | The viewer's own DOM and the host's look on it. | `buildChrome`, `Theme` | `dom/viewer.test.ts` |
| `viewer/refs.ts`, `viewer/session.ts` | Which card and whose; the view session. | `cardRef`, `ViewSession` | `dom/viewer.test.ts` |

## 7. scripts

Source under `scripts/`, tests under `scripts/test/`.

| Module | Responsibility | Public surface | Test |
|---|---|---|---|
| `check.ts` | `pnpm check`: Biome (`biome ci`, `biome.jsonc`), configure, build, typecheck, test, ratchet. | `STEPS`, the command | `check.test.ts`, CI |
| `configure.ts` | Every deployment file from the config and the state. | `configure`, `exampleReason` | `configure.test.ts` |
| `build/build.ts` | Builds the browser code. | the command | `build-lib.test.ts` |
| `build/build-lib.ts` | The build's helpers and checks: the viewer document, `kartka.d.ts`, the mangle lists, the chat-only labels, the word files. | `MANGLED_PROPS`, `CHAT_ONLY`, `kartkaDts`, `viewerDocument` | `build-lib.test.ts`, `sizes.test.ts` |
| `build/mangle/client.ts`, `build/mangle/shell.ts`, `build/mangle/share.ts`, `build/mangle/viewer.ts` | The shortened names, one list per area. | `CLIENT`, `SHELL`, `SHARE`, `VIEWER` | `build-lib.test.ts` |
| `build/sizes.ts` | The size pins. | `SIZE_PINS`, `measure`, `pinProblems` | `sizes.test.ts` |
| `sameness.ts` | `pnpm sameness`. | `snapshot`, `compare` | `sameness.test.ts` |
| `measure.ts` | `pnpm measure` and the ledger. | `report`, `ledgerOf` | `measure.test.ts` |
| `ratchet/ratchet.ts`, `ratchet/graph.ts`, `ratchet/cycles.ts`, `ratchet/exports.ts` | `pnpm ratchet` over the module graph. | `buildGraph`, `runtimeCycles`, `unusedExports` | `ratchet.test.ts` |
| `probe.ts` | `pnpm probe`: the probe's environment from its flags. | `probeEnv` | `probe.test.ts` |
| `provision.ts` | `pnpm provision`. | `provision` | `provision.test.ts` |
| `release.ts` | `pnpm release`. | `release`, `tagName` | `release.test.ts` |
| `cloudflare.ts` | The Cloudflare API client and the pinned wrangler. | `createApi`, `TOKEN_PERMISSIONS` | `provision.test.ts` |
| `keys.ts` | The keys file. | `generateKeys`, `readKeys`, `writeKeysFile` | `provision.test.ts` |
| `dev-content.ts` | `pnpm dev:content`. | the command | none |
| `lib/cli.ts`, `lib/fs.ts`, `lib/run.ts` | Flags, the entry wrapper, atomic writes, running programs. | `parseFlags`, `runMain`, `writeAtomic`, `spawnRunner` | `lib.test.ts` |
| `smoke/smoke.ts` and `smoke/checks/` | The smoke test, one module per area. | `CHECKS` | `smoke.test.ts`, `smoke-owner.test.ts` |
| `smoke/context.ts`, `smoke/expect.ts`, `smoke/fixtures.ts`, `smoke/profiles.ts`, `smoke/report.ts`, `smoke/mcp-client.ts`, `smoke/socket.ts` | What every check gets: origins, clients, assertions, the expected headers, the redacting report. | `Ctx`, `expect`, `Reporter` | `smoke.test.ts` |

## 8. Test infrastructure

### The runners

- **Core** (`apps/core/vitest.config.ts`): one workerd project that loads `apps/core/wrangler.jsonc`. The keys are
  fixed test values; the Access key pair is made per run, and the test `outboundService` answers its JWKS and the
  end-to-end test's image site (any other outbound fetch gets 599). Storage is shared inside a test file, so each test
  uses its own card id. `cloudflare:test` gives `runInDurableObject`,
  `runDurableObjectAlarm` and `evictDurableObject`. `ANALYTICS_SQL` exists but throws, so code reads the opens log
  through `OpensReader`. Fake timers do not move SQLite time or fire alarms: inject a clock.
- **Shell** (`apps/shell/vitest.config.ts`): the project `dom` under happy-dom, for `apps/shell/test/dom/`
  and `apps/shell/test/oracle/`.
  The entries run on import, so a test sets the address and the DOM, calls `vi.resetModules()`, then imports.
  `apps/shell/test/dom/bridge-integration.test.ts` runs the guide's examples and the README's listener;
  `cloudflare:workers` maps to `apps/shell/test/dom/workers-stub.ts`.
- **proto, site, scripts**: vitest in Node.

### Goldens

A golden is a recorded answer of the released code, byte for byte. A refactor that keeps behaviour keeps every
golden file equal. A golden changes only with an approved change: write it, read the diff, commit it with the
change. Never edit a golden file by hand.

| Family | Directory | What it pins |
|---|---|---|
| Routes | `apps/core/test/routes/golden/` | every people and owner route × token kind × failure: status, headers, body, each DO, slot, R2 and asset call (`routes/harness.ts`, the cards in `routes/world.ts`) |
| MCP | `apps/core/test/mcp/golden/files/` | every tool's answer, the edge cases and the lists (`mcp/golden/golden.ts`) |
| Sockets | `apps/core/test/sockets/golden/files/` | the socket transcripts per caller kind: every frame, close code and Worker answer (`sockets/golden/transcript.ts`) |
| Storage | `apps/core/test/do/compat-golden/` | the DO rows written and read, the R2 keys, the marks, the purge (`do/compat-golden.ts`, the frozen seed `do/compat-seed.json`) |
| Agent view | `apps/core/test/view/golden/` | the extracts, the publish feedback and the rendered views of three fixture pages |
| Media | `apps/core/test/media/golden/` | what the sniffer says of each fixture file |
| Oracles | `apps/core/test/oracle/golden/` | the access matrix and the caller's wire forms |
| rt bridge | `apps/shell/test/dom/rt-golden/` | rt's bridge messages and links, as vitest file snapshots |
| Probe | `apps/shell/test/browser/record/` | each probe case's shell-rt messages, and each skew pair's |

- **Write:** `VITE_KARTKA_GOLDEN_WRITE=1` for core (only `VITE_` variables reach workerd), `-u` for the rt bridge
  snapshots, `KARTKA_PROBE_RECORD=write` for the probe.
- **Determinism:** the clock is frozen, ids come from a seed (`apps/core/test/support/ids.ts`), and every value that
  is random by design or comes from the build is a named placeholder.
- **Teeth:** each golden suite also mutates one answer (a header, the order of two keys, one byte) and shows that the
  compare fails (`apps/core/test/support/teeth.ts`).
- **No secret in a log:** every golden file starts `guardConsole()` (`apps/core/test/support/console-guard.ts`). The
  file fails when a log line holds a token-shaped string, any URL or a test secret, and the failure never prints it.

### Oracles

An oracle runs the code that a rewrite replaced beside the new code, on the same seeded input, and asks for the same
output.
- `apps/core/test/oracle/vendor.ts` copies the old code from one commit, file by file, into
  `apps/core/test/oracle/frozen/`, with only the import specifiers changed, and writes its `SOURCE.json` (the commit and each file's sha256). The copies are
  never edited by hand; a check proves that they import nothing live.
- `apps/core/test/oracle/gen.ts` makes the inputs: the token and address grammars with one-edit mutations, and
  hostile values for the guards. `VITE_KARTKA_ORACLE_SEED` sets another base seed and `VITE_KARTKA_ORACLE_SCALE`
  multiplies the case counts (`docs/DEV.md` 2).
- Core: `oracle/tokens.test.ts`, `oracle/data.test.ts`, `oracle/access-matrix.test.ts`, `oracle/caller-wire.test.ts`.
  Shell: `apps/shell/test/oracle/pure.test.ts`, and `apps/shell/test/oracle/rules.test.ts` for the rules that
  live inside classes (`apps/shell/test/oracle/rules.ts` writes each one once as a pure model of the frozen code).

### The replay

`apps/shell/test/oracle/replay.test.ts` drives the card client of the live release before the refactor (the tag
`r-2026-12-24-pill`: its Shell and navigator, `apps/shell/test/oracle/replay/frozen/`, copied byte for byte by
`apps/shell/test/oracle/replay/vendor.ts`, which rewrites only the import specifiers) and the live one with the same
seeded script of socket, port, timer, visibility, storage and host events. Every output must come out the same and in
the same order, except the lines that one entry of its `APPROVED` table claims: an item the owner approved (B5,
B24), the exact lines it changes on one side, and what they become. Each entry must claim lines in its modes, and a
difference that no entry claims fails. An approved change of the client is a new entry; the baseline moves only to a
newer live release tag.

### The probe

The browser probe (`apps/shell/test/browser/nav-probe.ts`, run by `pnpm probe`) drives a real Chromium against the
real Worker in local workerd. Its flags, cases and switches are in `docs/DEV.md` 2. Rules:
- It starts its browser only through `apps/shell/test/browser/cdp.ts` `Browser.launch`, with a temporary profile and
  `--use-mock-keychain --password-store=basic`. Never start a test browser without the mock keychain.
- One probe at a time on a machine: serialise runs with a lock, and run a timed-out case alone before you look for a
  bug.
- `--builds` keeps the release tags' builds between runs; `--fixtures` gives the real card pages; `--chrome` names
  the browser. Run it when a change touches `apps/shell/src`, `packages/proto` or a route that the shell reaches.
- Each case's recording (`apps/shell/test/browser/record/`) must equal its file; a skew pair has its own file per release tag.

### Sameness, measure, ratchet

- `pnpm sameness` compares every built file, every generated export, the Worker bundle and every golden file with
  `scripts/sameness.baseline.json`. A "pure move" keeps every entry. Any other change explains each entry that
  moved, and the baseline is recorded again after the merge.
- `pnpm measure` holds each pinned file against its pin in `scripts/build/sizes.ts` and the byte ledger in
  `scripts/build/ledger.json`. A pin rises only with a written reason, in its commit and in the ledger.
- `pnpm ratchet` holds the module graph: no new runtime cycle, no new unused export (`scripts/ratchet/`).
- `pnpm format` writes Biome's format and `pnpm lint` prints its findings (`biome.jsonc` at the root; DEV 2). The first
  step of `pnpm check` is `biome ci`, which changes nothing and fails on a warning.

### The migration rehearsal

A change of the DOs' stored rows is an item under `apps/core/test/migrate/items/`. It is rehearsed twice before its
own release: offline, every storage compat test under the item's migration lists
(`apps/core/test/migrate/vitest.config.ts`, `VITE_KARTKA_REHEARSE=<item>`), and in local workerd on one state, old
release, new build, old again, new again (`scripts/test/migrate-rehearse.ts`). `apps/core/test/migrate/README.md`
gives the steps.

- **Landed items.** Once an item's entry is in `src/do/schema.ts`, `test/migrate/landed.ts` lists it. The storage
  compat files read each dump through `goldenDumpOf` (`test/do/compat-support.ts`): the landed items' exact undo, so
  the frozen goldens and the frozen seed keep the rows of release r-2026-12-25. `dumpOf` stays the storage as it is.
  An item's own test reads its seed through `releaseBefore` (the undo of that item and of every item after it), so
  it still holds when a later item lands.
- **An item's own seed.** MG1's cases that the frozen seed lacks (an empty card, 100 edges, reach without edges,
  edges to a trashed card, the follow writes) are `test/migrate/mg1/`: `world.ts` makes them through the RPC paths of
  the release before MG1, `seed.make.ts` records `seed.json` there (its own vitest config; not in the main suite), and
  `test/migrate/mg1.test.ts` wakes the current code on it. `migrate-rehearse.ts --offline` checks the seed again on a
  fresh worktree of that release. MG2's are `test/migrate/mg2/`, written by MG1's release: an empty card, a full card,
  yesterday's counters, agent uploads at and one below both ceilings, page rows at the ceiling, the writes that count,
  and 47 stored values that no writer made, with the release's read of each (`test/migrate/mg2.test.ts`). MG3's are
  `test/migrate/mg3/`, written by MG2's release: an empty card (no file ever), a full card (files by a link, a member
  and two follows, one forgotten), 1,050 files over three days (more than one `listFiles` page), the pages, the day
  scans and the writes that use the rows, and rows with a NULL in each column, with the release's reads of them
  (`test/migrate/mg3.test.ts`: the same answers, each NULL as its filled value).
- **Follows on migrated cards.** `test/migrate/replant.ts` puts a card back in the goldens' release rows; the follow
  transcripts (`test/sockets/golden/`, a link root and an owner root) run once more on such cards, with the same
  files.
