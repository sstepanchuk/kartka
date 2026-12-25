# MODULES records, sections 1–26 (frozen)

Moved verbatim from `docs/MODULES.md` at commit a9f76e2; not edited. Bare section numbers below mean sections of
this file; paths, Worker names and hosts are as they were then.

---

## 1. store

Document storage inside ArtifactDO: field-level last-writer-wins, versions, seq, tombstones and queries.

**Owned files**
- `apps/core/src/do/store.ts`
- `apps/core/test/store.test.ts` (more files: `apps/core/test/store-*.test.ts`)

**Implements.** `Store` from contracts.ts, as `export class DocStore implements Store`, with
`DocStore satisfies StoreConstructor`. The semantics are the "Store" block of contracts.ts. In short:
- **set and update.** `set` replaces the document. `update` merges with proto `query.ts` `mergePatch`, the one copy
  of the rules the shell uses too: nested objects merge, arrays and primitives replace, `{"__delete__": true}`
  removes a field, and `null` is stored as a value. Before merging, the store refuses a `__proto__` key or an
  `undefined` value as `invalid`. `update` on a missing document or a tombstone fails with `not_found`.
- **delete.** It leaves a tombstone. On an absent document or an existing tombstone it is a no-op that writes
  nothing.
- **Versions.** v starts at 1 and adds 1 for every applied op, tombstones included. `ifVersion: 0` means the
  document must not exist. Ops are checked in order within one write. `requireIfVersion` turns an op on a live
  document without `ifVersion` into `conflict`.
- **Size.** `DOC_MAX_BYTES` is checked on the merged document.
- **Atomic writes.** Up to `OPS_PER_WRITE_MAX` ops run in one `transactionSync`, all or nothing.
- **seq.** One new seq per write that changes anything, shared by all its rows and results.
- **Write marks** (`writeId`, contracts.ts "Store"): the parsed WebSocket `wid` (grammar `WRITE_ID_RE` in proto
  `ws.ts`), or an MCP `writeId` whose client the DO prefixed with `@m<mid>:` or `@l<linkId>:` and marked `exact`.
  Every changed row records the client's `n` in `w`, keeping the WRITE_CLIENTS_KEPT most recently writing clients.
  A write is a replay when a touched row holds a mark of its client >= its `n` (a tab), or == its `n` (`exact`, an
  agent, which sends in any order): it writes nothing and returns `replayed: true` with the rows' current versions
  and no `changed`. A write without an id keeps the marks already recorded. Parsing `w` is total: anything that is not
  a mark is dropped.
- **Lazy purge.** Inside a write, at most once per `PURGE_INTERVAL_MS`, the purge removes tombstones older than
  `TOMBSTONE_TTL_MS`.
  - It always sets `meta.purged_at`, and raises `meta.seq_floor` only when a purged tombstone's seq is higher.
  - An absent `purged_at` counts as due. So the first write of an artifact, and the first write after each
    interval, writes one extra meta row.
  - Deciding whether it is due reads `meta` only and never scans `docs`.
- **Seq never goes backwards.** On construction, `currentSeq = max(MAX(docs.seq), seq_floor)`. This fixes
  "MAX(seq) can go backwards after purge".
- **`since`.** It is usable only when `seqFloor <= since <= currentSeq`; otherwise the result has `reset: true`.
- **Queries.**
  - Scan by primary-key range (`path >= 'c/' AND path < 'c0'`), then keep direct children (`isChildOf`).
  - `where`: range operators compare only values of the same JSON type, and a missing field never matches.
  - `orderBy`: missing fields sort last, and ties break by path. No `limit` means as many as fit the page.
  - Prefer SQLite JSON functions (`json_extract`, `json_type`, `json_each`), but the semantics are what counts.
- **`snapshot`.** It takes whole collections in path order while they fit in `maxBytes` and lists the rest in
  `omitted`.
- **`page`.** The one paged read, for MCP `data_query`, `data.json` and `sub` (each with its own `maxBytes`). Query
  `null` reads every document of the artifact in path order. `whole: true` never makes a stub.

**Consumes**
- From `do/schema.ts`: tables `docs`, `meta` and the keys `ARTIFACT_META.seqFloor` and
  `ARTIFACT_META.purgedAt`. Construct the store only after `migrate()`.
- From proto `data.ts`, `guards.ts` and `query.ts`: `DOC_MAX_BYTES`, `TOMBSTONE_TTL_MS`, `jsonByteLength`,
  `isPlainObject`, `isChildOf`, `docIdOf`, `parentOf` and `mergePatch`.
- The store does not validate shapes. Callers pass ops checked by `validateWriteOps` and queries checked by
  `validateQuery`.

**Tests** (`store.test.ts`, inside `runInDurableObject` on a fresh ArtifactDO, with a fake clock). Each item below
needs a test:
- **Writes.**
  - set, update and delete each produce their documented v and seq. A write that changes nothing keeps the seq.
  - Merge rules: nested merge, array replace, `__delete__`, `null` kept, and a missing field deleted as a no-op.
  - `update` on absent and on tombstoned documents gives `not_found`.
  - `ifVersion`: a match, a mismatch giving `conflict` with `current` (a tombstone, or null), and `0` for absent
    and for tombstone.
  - `requireIfVersion` makes a live doc without `ifVersion` a `conflict`.
  - Several ops on one path in one write each see the previous op.
  - A failure in op k rolls back ops 0..k-1 (read back afterwards).
  - The merged size over `DOC_MAX_BYTES` gives `too_large`.
- **Write marks.**
  - A replay returns the current versions with `replayed: true` and writes nothing; a lower `n` is a replay too
    for a tab, and a new write for an `exact` (agent) mark.
  - Another client, or the same client name under another prefix, is not a replay.
  - A write without a mark keeps the recorded marks, so a re-create after a delete is still caught.
- **Rows written.** One changed doc writes exactly 1 row when no purge is due, with or without a write mark
  (count `rowsWritten` through a proxy on `sql.exec`, as in `test/schema.test.ts`; measure the second write,
  since the first one purges). A replay writes 0.
- **Purge.**
  - It runs only when due.
  - It keeps young tombstones.
  - It sets `seq_floor`.
  - After it purges the newest tombstone, a fresh `DocStore` on the same storage still reports the old
    `currentSeq`, and the next write gets a higher seq.
- **Reset.** `changesSince` and `page({since})` give `reset` for `since < seqFloor` and for `since > currentSeq`;
  `changesSince` also for changes over `maxBytes`.
- **Queries.**
  - Every `WhereOp`, including type-mismatched values and missing fields.
  - `orderBy` asc and desc, with missing fields last and ties by path.
  - `limit`.
  - Nested subcollections are excluded.
  - With `since`, tombstones come back; `limit` caps each page (`docs` plus `left`).
- **snapshot.** A collection that does not fit is omitted whole; smaller later collections still fit.
- **page** (every paged read; ARCHITECTURE 7 and 16 items 12, 21). One page of a full read or a feed within `maxBytes`,
  with a keyset `ReadCursor` to the next: path order, (sort value, path) for `orderBy`, (seq, path) for a feed,
  which may be cut inside one write. A document over `maxBytes` comes back as a `DocStub` (from the row length,
  without parsing the body). Sorted modes and feeds read keys first and bodies only for the page. A feed cursor
  is usable only while `seq_floor < seq`; otherwise the answer is a reset full read. Sort values over
  `ORDER_KEY_MAX` code points are cut in the cursor; the full value comes from the boundary row if its seq is
  unchanged, else the read goes on from the prefix (may repeat, never skips). A null query reads the whole
  artifact; `whole: true` pages keep large documents whole (one per page if need be). `query`, `readAll` and the
  whole-group feed are gone: `data.json` and `sub` page with `page` too.

---

## 2. artifact-do

The two Durable Object classes: ArtifactRPC and SpaceRPC, the WebSocket protocol, the trash alarm and the
opens log.

**Owned files**
- `apps/core/src/do/artifact.ts`, `apps/core/src/do/space.ts`
- `apps/core/src/do/artifact/**` (new helpers, e.g. `socket.ts`, `access.ts`, `claims.ts`)
- `apps/core/test/artifact.test.ts`, `apps/core/test/space.test.ts`, `apps/core/test/socket.test.ts` (more
  files: `artifact-*.test.ts`)

**Implements**
- `export class ArtifactDO extends DurableObject<Env> implements ArtifactRPC`.
- `export class SpaceDO extends DurableObject<Env> implements SpaceRPC`.
- `alarm()`.
- The WebSocket protocol of `packages/proto/src/ws.ts`.

Keep the class names and `migrate(...)` in the constructors. `src/index.ts` re-exports both classes.

**Consumes**
- `Store` through `new DocStore(ctx.storage)` from `./store.ts`.
  - Until the store module lands, build against the `Store` interface with an injectable factory.
  - Before handing over, add at least one integration test with the real `DocStore`.
- tokens.ts: `mintContentToken(env.K_CONTENT, id, rev)` for `welcome.ct`, `ct` replies and `reload.ct`, with
  `ctExp = exp * 1000`. The token is signed for `rev` (ARCHITECTURE 4.3): every message pairs it with that rev.
- contracts.ts:
  - `artifactPrefixes` for the alarm.
  - `spaceStub` for Space sync.
  - `OPENS_LAYOUT` for `env.OPENS.writeDataPoint` (do not await it).
  - The FORWARD rules for `fetch`.
  - `TRASH_TTL_MS`, `MEMBERS_MAX` and `parseMcpWriteId` (the MCP `writeId`).
- proto: `parseClientMessage`, `parseWriteId`, `validateWriteOps`, `validateQuery`, `SNAPSHOT_MAX_BYTES`,
  `RATE_WINDOW_MS` and `SOCKET_RATE` (the per-socket limits the shell paces by, `ws.ts`), `WS_CLOSE`,
  `newMemberId` and `newLinkId`.

**Behaviour that other modules rely on**

*Access* (`resolveAccess`, used by every method that takes a `Caller`):
- **No artifact** (no `meta.id`): `not_found` for everyone.
- **Link:**
  - No row gives `not_found`; `revoked_at` gives `revoked`; `expires_at <= now` gives `expired`.
  - `person` and `level` come from the row.
- **Owner token** (view sessions come with M4, ARCHITECTURE 9.7):
  - `exp * 1000 <= now` gives `expired`.
  - No member with that mid gives `revoked`.
  - The level is `owner`, and `person` is the email local part.
- **MemberCaller:** a non-member gets `not_found`, so the answer does not reveal that the artifact exists.
- **Trash:** `trashed` for everything except `getMeta` and `restore` by members.
- **Role checks:** only the author may `trash`, `restore` or `addMember`, else `forbidden`. `removeMember`: the
  author removes editors, an editor only their own email, and nobody the author. Writes need level `data`, else
  `forbidden`.

*WebSocket*:
- `fetch` accepts only `GET` with `Upgrade: websocket` and a `CLAIMS_HEADER` that strictly parses as
  `SocketClaims` (kind, id guards, integer `exp`); anything else is 400. `UPGRADE_META_HEADER` carries
  `{country}`.
- If access is denied: accept the socket, send `bye` (`revoked`, `expired`, or `deleted` for trashed), close
  with 4000, and return 101 anyway.
- If access is granted, accept with:
  - tags `l:<linkId>` or `m:<mid>`;
  - `serializeAttachment({ kind, id, level, person, by, until, sid })`, later also `hello` and the unflushed page
    rows (`pend`, `pd`);
  - a 101 response with `Sec-WebSocket-Protocol: kartka.v1`;
  - `setWebSocketAutoResponse` for ping and pong.
- **`hello`.** Answer with `welcome`, which carries `level`, `person`, `version`, `rev`, `ct`, `ctExp` and `seq`.
  `docs` is a full snapshot (`SNAPSHOT_MAX_BYTES`, with `omitted`) or `changesSince(since)` (on `reset`, a full
  snapshot with `reset: true`).
  `hello` comes first and once: any other message before it, or a second `hello`, closes the socket with 4400, and
  broadcasts skip sockets that have not said it.
- **Opens.** Write one opens event with via `ws` where the socket is accepted (access granted), whatever it sends
  next: one per accepted socket, so `link_log` counts socket opens, every reconnect included.
- **`write`.**
  - At `view` level, answer `ack` with `forbidden`.
  - Otherwise `applyWrite(ops, person, { writeId })` with the `wid` parsed by `parseWriteId`, answer `ack` to the
    sender, and send `changes` to every other socket.
  - Over `SOCKET_RATE.write` (writes or ops) in one `RATE_WINDOW_MS` window on one socket: close with 4429. The
    window is fixed and opens at the first message `RATE_WINDOW_MS` or more after the last one opened, as proto
    `ws.ts` describes it to the shell's `AnswerPacer`.
- **Other messages.**
  - `sub` gets `docs` with the whole collection, in frames of `SUB_FRAME_MAX_BYTES` (`page`, `whole: true`), sent
    back to back with `more: true` on all but the last. Over `SOCKET_RATE.sub` in a window: `docs` with
    `rate_limited`, and the socket stays.
  - `ct_req` gets `ct` with the `rev` its token is signed for (at most once per `CT_REQ_INTERVAL_MS`).
  - A publish that commits while `welcome` or `ct` is being minted: the reply carries the new rev and the token
    `commitVersion` minted for it, and comes after the `reload` (`tokenFor` in artifact.ts).
  - Invalid input without a `rid` closes the socket with 4400.
- **Broadcasts.**
  - `revokeLink` sends `bye: revoked` to sockets tagged `l:<id>` and closes them.
  - `removeMember` sends `bye: revoked` to sockets tagged `m:<mid>` and closes them, in the same synchronous run
    as the row delete.
  - `dataWrite` with an MCP `writeId` stores the mark as `@m<mid>:<client>` or `@l<linkId>:<client>` (`@` is
    outside the `wid` alphabet), so an agent never shares a mark with a tab or another member.
  - `trash` sends `bye: deleted` to all sockets.
  - `commitVersion` sends `reload {version, rev, ct, ctExp}` to all sockets: `ct` is a token for the new rev,
    minted before the commit, so the commit and the broadcast happen in one synchronous run.
  - `dataWrite` sends `changes` to all sockets unless the write was `replayed`.

*Publishing*:
- **`create`.**
  - `rev` must be version 1.
  - The manifest must be valid: paths match `ASSET_PATH_RE`, there are at most `MANIFEST_MAX_FILES`, sizes are
    at most `ASSET_MAX_BYTES`, `ASSET_ENTRY` is present, the list is sorted with no duplicates, and each
    `sha256` is 64 lowercase hex chars. Otherwise the result is `invalid`.
  - The title is 1 to `TITLE_MAX` chars.
  - Writes meta, adds the author member, and upserts the author's Space entry.
- **`commitVersion`.** `rev` must be version `baseVersion + 1`, otherwise `invalid`. A stale `baseVersion` gives
  `conflict` with the current version and rev. On success it returns `previousRev`.

*Space sync*: ArtifactDO is the only writer of Space rows. Through `spaceStub`, awaited and not
fire-and-forget, it updates every member's entry on `create`, `commitVersion` (`title` and `updatedAt`),
`addMember`, `removeMember` (which calls `remove`, also when an editor leaves), `trash`, `restore` and the alarm
(which calls `remove`). After a publish (`create`, `commitVersion`) a Space failure is logged, not thrown, so mcp
never deletes a revision that is already live. `addMember`, `removeMember`, `trash` and `restore` throw and
repair the rows on retry: `addMember` upserts for an existing member too, and `removeMember` calls `remove` even
when the email is no member (also for a caller who removes their own email after they left).

*Trash*:
- `trash` sets `trashed_at` and `setAlarm(trashedAt + TRASH_TTL_MS)`.
- `restore` clears `trashed_at` and calls `deleteAlarm()`.
- **`alarm()`.** If still trashed and due:
  1. Write `meta.purging` (once) and re-arm the alarm at `now + PURGE_RETRY_MS` (1 hour).
  2. List and delete every R2 key under both `artifactPrefixes(id)`, in batches.
  3. Call `remove` on every member's Space.
  4. Call `ctx.storage.deleteAll()` (it also deletes the re-armed alarm) and write the `gone` marker.

  A failure in steps 2 to 4 is logged, not thrown: the re-armed alarm runs the purge again, every hour, until it
  finishes, and `restore` keeps answering `trashed`. Otherwise it is a no-op, so it is safe to run twice.

*Files*: `recordFile` and `listFiles` also return the current `rev`, which the caller signs the URLs' content
token for. `recordFile` answers `rate_limited` past today's upload ceilings: `UPLOAD_BYTES_PER_DAY_MAX` bytes and
`UPLOAD_FILES_PER_DAY_MAX` files, and each file is one row of `ROWS_PER_DAY_MAX` with the page writes. The day's
files and bytes come from the `files` rows (one `SELECT` when the budget loads), so they need no counter of their
own; `forgetFile` gives them back.

*`dataJson`*:
- `page(collection ? {collection} : null, { maxBytes: READ_PAGE_MAX_BYTES, whole: true })`, with `since` as a feed.
  `after` is the keyset cursor on the wire: a path cursor without `since`, a (`since`, `after`) feed cursor with
  it. A feed body cut inside a write carries that write's seq, so the next `since` resumes inside it. A `reset`
  body is a full read: it goes on with `after` alone.
- It writes one opens event with via `data.json`.
- `country` comes from options.

*Members*: `addMember` takes a normalized email (`isEmail`: trimmed, lower case) and gives a fresh `mid`; adding
an existing member answers `added: false` and keeps its row. At most `MEMBERS_MAX` members (`too_large`). Not
while trashed. `removeMember` works in the trash too. `listLinks` returns the members with the links.

*Links* (section 23): the link methods take a `MemberCaller` and need the owner level and the Access caller itself
(`linkCaller`): an owner token and a member's view session (`vm`) pass the owner level as the member's row, but get
`not_found`, with nothing read or written. A link fails the level first (`forbidden`), a follow `not_found`.
`createLink` refuses at SHARE_LINKS_WORKING_MAX working links (`too_large`), an `expiresAt` past 366 days and 60 s
(`invalid`), and a person with a character of PERSON_BAD_RE or that is not well-formed UTF-16 (`invalid`), and
deletes the ended rows past the SHARE_LINKS_ENDED_KEPT that ended last (the end is the earlier of `revoked_at` and
`expires_at`). No strict count for links. A repeat `revokeLink` sends the fan-out again.

**Tests** (`artifact.test.ts`, `space.test.ts`, `socket.test.ts`):
- Every RPC method's success path and each of its error kinds, through `artifactStub(env.ARTIFACT, id)`.
- Access: revoked, expired and missing links; an expired owner token; a removed member; non-member email;
  trashed (and `getMeta`/`restore` still working).
- WebSocket, through `stub.fetch(new Request(DO_WS_URL, { headers: { Upgrade: "websocket", ... } }))`:
  - the 101 response and its `kartka.v1` subprotocol;
  - `welcome` contents;
  - `write`, then `ack` to the sender and `changes` to a second socket;
  - `forbidden` at view level;
  - the rate-limit close with 4429;
  - the 4400 close on garbage input;
  - `bye` on revoke and on trash;
  - a message round trip after `evictDurableObject(stub)` (hibernation).
- Daily ceilings: page rows, upload bytes and upload files each refuse with `rate_limited` past their limit, after
  an eviction too; `forgetFile` gives an upload back.
- FORWARD: a request without a claims header, with malformed claims, or that is not an upgrade gets 400.
- Alarm (use `runDurableObjectAlarm`):
  - R2 objects under both prefixes are gone;
  - the Space row is removed;
  - storage is empty;
  - a restore before the alarm cancels it.
- Space: `upsert`, then `list` (ordered by `updatedAt` desc, with the `trashed` filter and the `query` escape
  cases `%`, `_` and `\`), then `markTrashed`, `restore` and `remove`.

---

## 3. content (u.kartka)

Serves agent HTML and files, and people's uploads, on `u.kartka.example.com`. It never touches a Durable Object.

**Owned files**
- `apps/core/src/content.ts`
- `apps/core/src/content/**`
- `apps/core/test/content.test.ts` (more files: `content-*.test.ts`)

**Implements.** `handleContent(request, env)`, called by `src/index.ts`. Keep the name and signature, and keep
`injectRuntime`.

**URL grammar** (contracts.ts "Content in R2"):
- `GET|HEAD /<id>/<ct>/<rev>/<path>` serves `assetKey(id, rev, path)`. It needs `isArtifactId`, a valid content
  token, `isRevision(rev)` and a path matching `ASSET_PATH_RE` (length at most `ASSET_PATH_MAX`).
- `GET|HEAD /<id>/<ct>/<rev>/_f/<fileId>` serves `fileKey(id, fileId)`. It needs `isFileId`. Asset paths never
  start with `_`, so the two forms cannot be confused.
- The content token must be signed for the `rev` in the URL (`verifyContentToken(key, id, rev, token)`). For an
  upload the rev only names the token's rev: uploads are not versioned, and their cache key is per `fileId`.
- Other methods get 405. Every other failure (bad shape, bad token, a token for another rev, missing object) gets
  the **same** 404, with `X-Robots-Tag: none`.

**Behaviour**
- **Types.** For agent files, `Content-Type` is `assetContentType(path)`, never the R2 metadata. For uploads, it
  is the object's `httpMetadata.contentType` (set server-side by kartka-shell).
- **HTML** (`text/html`):
  - Run `injectRuntime`, then send the 10.1 "agent HTML" header profile, CSP exactly as in ARCHITECTURE 10.1.
  - Cache the injected result with the Cache API under a key without the token:
    `https://u.kartka.example.com/__cache/<id>/<rev>/<path>?rt=<RT_VERSION>`. A rev never changes, so the cache
    entry never goes stale.
- **Other agent files and uploads:**
  - Send the 10.1 "files" profile: `CSP: sandbox; default-src 'none'`, `nosniff`, `CORP: cross-origin` and
    `ACAO: *`.
  - Add `Content-Disposition: attachment` for everything except `image/*`, `video/*` and `audio/*`. SVG is
    served with the sandbox CSP.
- **On every response:** `Referrer-Policy: no-referrer`, `X-Robots-Tag: none`, and no cookies.

**Tests** (`content.test.ts`; seed R2 through `env.BUCKET.put` with keys from contracts.ts):
- **Grammar.** Every accepted form; every rejected form gets the identical 404 (bad token, wrong artifact's
  token, bad rev, traversal, `_f` with a bad id, a missing object). 405 for POST.
- **HTML.**
  - Runtime injected once, as the first element of the head.
  - Headers match 10.1 byte for byte.
  - A second request is served from the cache (delete the R2 object and expect the same body).
  - HEAD has no body.
- **Other files.**
  - Types come from the extension, not from R2 metadata.
  - Attachment versus inline by type.
  - An upload uses its stored type.
- The existing `injectRuntime` cases stay.

---

## 4. mcp (mcp.kartka)

The MCP server and owner sign-in, all behind Cloudflare Access.

**Owned files**
- `apps/core/src/mcp.ts`, `apps/core/src/access.ts`, `apps/core/src/publish.ts`, `apps/core/src/owner.ts`
- `apps/core/src/mcp/**`
- `apps/core/test/mcp.test.ts` and every `apps/core/test/mcp-*.ts` (tests and the `mcp-helpers.ts` helper)

**Implements.** `handleMcpHost(request, env, ctx)`, called by `src/index.ts`. Keep the name and signature. It
covers:
- **Access JWT on every request, before anything else.** Verify `Cf-Access-Jwt-Assertion` with jose:
  - JWKS from `https://<ACCESS_TEAM_DOMAIN>/cdn-cgi/access/certs`;
  - `iss = https://<ACCESS_TEAM_DOMAIN>` and `aud = ACCESS_AUD`.
  - No valid JWT gives 401. Normalize the email (lowercase, trimmed) into a `MemberCaller`.
  - Make the key source injectable so tests use a locally generated key pair.
- **`POST /mcp`.** `createMcpHandler` from `@modelcontextprotocol/server`, stateless, with the tools of
  ARCHITECTURE 7 (not `kartka_show` or `viewer_open`; those are M4). Every tool returns one text block and no
  `structuredContent` (ARCHITECTURE 16 item 12), at most `MCP_RESULT_MAX_BYTES` (24 KiB since decision 78; errors 10,000 bytes).
  `run()` turns a bigger answer into `internal` as a backstop. Long reads page: `cursor` strings (`src/mcp/page.ts`)
  for `data_query` and the lists, `offset`/`limit` in characters for `kartka_read` and `data_get` (a JSON header line,
  then the raw text). The JSON Schemas in tools/list drop `$schema`, safe-integer bounds and string length bounds;
  zod still validates them.
- **`GET /open/<id>`.**
  1. `getMemberByEmail`, then `mintOwnerToken(env.K_LINK, id, mid)`.
  2. Redirect with 302 to `shellUrl(id, token)`.
  3. A non-member gets 404.
- **`OpensReader`** over `env.ANALYTICS_SQL` in `src/mcp/opens.ts` (the `OPENS_LAYOUT` columns). It returns one
  event per Analytics Engine row and does not select `_sample_interval`, because `OpensReader.list` returns
  events, not counts (AE samples only far above a personal artifact's volume). `OpensReader.summary` (14) groups
  the rows and counts them with `SUM(_sample_interval)`. Inject it so tests use a fake.
- **`guide`** returns plain text: without `topic` the basics (runtime, rules, short limits; 6,139 B since
  decision 115, capped at 6,210 B, and at most 6 KiB by its own test, decision 79; ARCHITECTURE 16 items 49, 50, 52
  and 55); topics `api` (the default export of `src/generated/kartka-d.gen.ts`), `data`, `tools`, `upload`, `limits`
  (every limit, the file path rule, the image proxy numbers and the line on images that innerHTML inserts, the daily
  ceilings and the exact CSP; 2,179 B, cap 2,250 B), `links`
  (links between cards, ARCHITECTURE 4.11) and `nav` (views, Back, the photo viewer and scroll, ARCHITECTURE 9.12).

**Flows**
- **`ref`.** `parseRef`, then:
  - a bare id, or an open link, becomes a `MemberCaller`;
  - a person's link becomes `verifySocketToken`, and its claims become the `Caller`; a bad MAC is an error
    before any DO is touched;
  - anything else (a URL of any other shape) is `invalid`.
- **`kartka_publish`.**
  1. Validate the files: `ASSET_PATH_RE`, `MANIFEST_MAX_FILES`, `ASSET_MAX_BYTES` and `ASSET_ENTRY`.
  2. Scan for secrets (ARCHITECTURE 7).
  3. Compute sha256 values.
  4. Take `rev = newRevision(1)` for a new artifact, or `newRevision(base_version + 1)`.
  5. Put every file to `assetKey`, with `httpMetadata.contentType = assetContentType(path)` and
     `customMetadata.sha256`.
  6. Call `create` (with `newArtifactId()`) or `commitVersion`.
  7. On any failure, delete the uploaded rev prefix. On success, call `ctx.waitUntil` to delete `previousRev`.

  This costs 1 DO request; the Space update happens inside the DO.
- **`kartka_edit`.** Read the current files from R2 (`meta.manifest` and `meta.rev`), apply the edits (each `old`
  must match exactly once), then republish all files under a new rev.
- **`kartka_read`** uses `getMeta` plus R2; a binary file (not a text type) answers its header only and reads no R2.
  With only `ref` it answers the outline: `getMeta`, then `loadExtract` (the agent view's Cache API entry, else one
  R2 read) and `outlineText` (14).
  **`kartka_list`** uses `spaceStub(env.SPACE, email).list`. **`kartka_trash`** calls `trash`, or `restore` with
  `restore: true` (14).
- **Links.** `link_create` and `link_list` mint tokens with `mintLinkToken` and build URLs with `shellUrl`, through
  `linkUrl` and `linkBody` of `apps/core/src/share-links.ts`. `link_list` still shows the `url` of every working
  link (the Access member may see it; the shell's list may not). `link_create` and `kartka_publish`'s `links` take
  their checks from there too (section 23), and `link_create` answers the cap's `too_large` with a reason.
  `link_revoke`. `link_log` uses `OpensReader`.
- **Members.** `member` takes `{ref, email, remove?}` (14), resolves `ref` with `ownerTarget` (the Access
  email; a link's token is ignored), normalizes the email and calls `addMember`, or `removeMember` with
  `remove: true`. Both modes return the member list (`email`, `role`); an editor who leaves gets `left: true` instead.
  `link_list` adds `members` to its first page, inside the page budget.
- **Data.** `data_get`, `data_query` and `data_write` validate with `validateWriteOps` and `validateQuery`
  first (fail fast), and check `writeId` with `parseMcpWriteId` (`<client>.<n>`, client of at least
  `MCP_WRITE_CLIENT_MIN` characters). Then they call `dataGet`, `dataQuery` and `dataWrite`; the DO namespaces the
  `writeId` per caller (section 2).
  `dataQuery` takes `{since?, cursor?, maxBytes}` and returns `StorePage` (the DO checks the cursor with
  `readCursorError` too); `data_query` wraps the cursor in an opaque string bound to the query.
- **`files_list`** uses `listFiles`. URLs are `contentFileUrl(id, ct, rev, fileId)`, with a fresh
  `mintContentToken` for the `rev` that `listFiles` returned.
- **Errors.** Map them to MCP tool errors whose text is the JSON `{ error, ...details, hint? }`: the hint only when
  the details carry no `reason` (ARCHITECTURE 7.1). A `conflict`
  includes the current version or document (a stub if the whole document would pass the error cap).

**Design for parallel work.** Put the logic behind a `deps` object:
`{ artifact(id): ArtifactStub, space(email): SpaceStub, bucket: R2Bucket, opens: OpensReader, now(): number, keys }`.
Unit tests can then use fakes before artifact-do lands. Add end-to-end tests over `exports.default.fetch` with
real DOs once it does.

**Tests**
- **JWT.**
  - Rejected when missing, expired, with the wrong `aud`, the wrong `iss`, or a bad signature.
  - Accepted and normalized when valid.
  - `/mcp`, `/open` and any other path (which is then 404) require it.
- **Each tool.** The happy path and its main errors. Includes a publish conflict that deletes the uploaded
  prefix; check it in R2.
- **Fail fast.** A bad `ref` token or bad ops never reach a DO (assert with a fake `deps.artifact` that throws).
- `/open` redirects to the right `shellUrl` with a token that `verifyOwnerToken` accepts.
- `link_log` maps fake `OpensReader` rows.
- **Token budget** (`apps/core/test/mcp-budget.test.ts`). tools/list, the default guide and the largest answer of
  every reading tool stay under their budgets, and every byte of every long read is reachable by paging.

---

## 5. shell (kartka-shell Worker and the browser shell)

**Owned files**
- `apps/shell/src/worker.ts`, `apps/shell/src/shell.ts`, `apps/shell/src/paths.ts`
- `apps/shell/src/shell/**` (new browser modules), `apps/shell/src/worker/**` (new Worker modules)
- `apps/shell/static/index.html`, `apps/shell/static/shell.css`, `apps/shell/_headers.template` (written to
  `static/_headers` by `pnpm configure`, DEV.md 4)
- `apps/shell/test/worker/**` (workerd project), `apps/shell/test/dom/shell*.test.ts` (dom project)

**Implements, Worker side** (runs only for `/ws/*`, `/api/*` and `/*/*/data.json`):
- **`/ws/<id>`.**
  - Checks: upgrade, `isArtifactId`, subprotocol `[kartka.v1, token]`, then `verifySocketToken`.
  - Forward **exactly per FORWARD** in contracts.ts: a fresh `Request(DO_WS_URL)` with only `Upgrade`,
    `CLAIMS_HEADER` and `UPGRADE_META_HEADER`, never derived from the client request.
  - The current `forward()` copies client headers and must be replaced.
  - Return the DO's 101 untouched.
- **`POST /api/<id>/files`.**
  1. Read `Authorization: Bearer <token>` and run `verifySocketToken`.
  2. Require `Content-Length`, at most `FILE_MAX_BYTES`, else 413.
  3. Decide the type server-side from magic bytes. Image, video and audio formats keep their type; anything
     else becomes `application/octet-stream`.
  4. Take `newFileId()`.
  5. Call `artifactStub(...).recordFile(claims, ...)`. If it does not return ok (level, revocation, trash, or
     `rate_limited` past the daily upload ceiling), map the error with `HTTP_STATUS`: nothing reached R2.
  6. Stream the body to `fileKey(id, fileId)` with `httpMetadata.contentType` and `customMetadata.name`. If the
     body does not match `Content-Length`, delete the object and `forgetFile`.
  7. Reply `{ id, url }`. `url` is `contentFileUrl(id, ct, rev, fileId)`, with `rev` from `recordFile` and `ct`
     from `mintContentToken(env.K_CONTENT, id, rev)`.

  Wire format (shell and Worker agree; constants in `apps/shell/src/paths.ts`): the body is the raw file; the
  name goes percent-encoded in `X-File-Name` (`FILE_NAME_HEADER`, cleaned, at most `FILE_NAME_MAX` = 200
  chars); the token in `Authorization: Bearer`. The client's `Content-Type` is ignored. A missing
  `Content-Length` is 411, a malformed one or one that disagrees with the body is 400, over 25 MB (declared or
  read) is 413.

  The upload costs 1 DO request.
- **`GET|HEAD /<id>/<token>/data.json`.**
  - Link- or owner-shaped tokens only; anything else is 404. Validate `?collection=` (`isCollectionPath`),
    `?since=` (non-negative integer) and `?after=` (`isDocPath`; with `since` too, for the next page of a feed),
    else 400.
  - Call `dataJson(claims, { collection, since, after, country: request.cf?.country })`. Map errors with
    `HTTP_STATUS`.
  - Reply with JSON and `Cache-Control: no-store`.
- **Headers.** Every Worker response sets `Referrer-Policy: no-referrer`, `X-Robots-Tag: none` and `nosniff`
  (except a 101).
- **Logging.** Never log tokens or full URLs (invocation logs are off for this reason).

**Implements, browser side** (`shell.ts` and `src/shell/**`):
- **Socket and frame.**
  - Parse the location (`paths.ts`) and open `wss://kartka.example.com/ws/<id>` with `socketProtocols(token)`.
    Send `hello` (with `since` on reconnect), then handle `welcome`.
  - Frame: `<iframe sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer">` with
    `src = contentUrl(id, ct, rev, "index.html")` and `name = "kartka-local:<id>:" + JSON of the stored local map`
    (rt reads it synchronously, so localStorage reads during parsing see stored values).
- **Bridge server.**
  - Follow proto `bridge.ts` exactly. Accept the hello only if `event.source === iframe.contentWindow`, transfer
    one port, and use one schema-validated dispatcher.
  - Never use `innerHTML` with network or bridge data.
- **Cache and writes.**
  - The doc cache serves `db.get`, `db.query` and `db.subscribe` snapshots, with `fromCache` and
    `hasPendingWrites`. A query runs over the cache with pending writes (proto `query.ts`), and only its result
    is posted, when it changed.
  - Optimistic writes go to an in-memory outbox, strictly in order: the rid is given at enqueue, so rid order is
    first-send order. Unacked writes are replayed after a reconnect in that order with `wid = <tab id>.<rid>`; the
    tab id comes from proto `ws.ts` `newWriteClient`, next to the `wid` grammar the DO parses.
  - A one-op `set` or `update` without `ifVersion` waits up to `WRITE_COALESCE_MS` from its first write; a later
    such write to the same document joins it with proto `coalesce` only while it is the outbox's last write, so the
    DO applies writes in the page's order (t1, t2, t1 stays three writes). Any other write sends everything before it.
    A sent write never changes. A hidden tab holds nothing (pages save on `visibilitychange` or `pagehide`).
  - `write` and `sub` go through proto `ws.ts` `AnswerPacer` with `SOCKET_RATE` (the limits the DO checks): a message
    holds its place until `RATE_WINDOW_MS` after its answer, which keeps every DO window under the limit whatever the
    delays. A `rate_limited` `sub` is asked again through the pacer. A write that touches a document an earlier
    unacknowledged conditional write touches waits for that ack, and so does everything after it.
- **Messages.**
  - `ack` and `changes` update the cache.
  - `sub` loads collections listed in `welcome.omitted`.
  - `reload` reloads the frame at once, at the new `rev` with the token it carries. Keep a token and its rev as
    one value and build frame and file URLs only from such a pair. The old port keeps taking `db.write` and
    `local.update`, answers nothing and is not closed (closing would drop its queue).
  - `bye` removes the frame and shows a short note; do not reconnect.
- **Content token.** Refresh it per ARCHITECTURE 4.3: `ct_req` when the tab becomes visible with less than an
  hour left; on the new `ct` (with its `rev`), reload the frame if it still has under an hour left (a `reload`
  since the request may already have brought a token).
- **Local map and links.**
  - The local map lives in `localStorage` under `art:local:<id>`. `local.update` applies key (and field) changes
    to what is stored, so two tabs keep each other's keys; the 64 KB cap is on the stored result.
  - `link.open` only opens URLs that pass `isHttpUrl`, with `noopener,noreferrer`.
- **Uploads.** `files.upload` is a `fetch` POST to `/api/<id>/files` with the bearer token. It answers the page
  with the file id only; rt builds the URL (`files.url`) from the frame's own address.

**Tests**
- **workerd** (`test/worker/`):
  - Every rejection path before any DO (already present; keep them).
  - With the auxiliary kartka-core: `/ws` with a valid token gives 101 with `kartka.v1`, once artifact-do lands
    (until then the existing test accepts 501).
  - A client-supplied `X-Kartka-Claims` never reaches the DO. Prove it with claims for another link id: the DO
    must see the verified ones.
  - `data.json` with each error mapped to its status, and a success body.
  - Upload: the R2 object exists after success and is deleted after a revoked link (use `env.BUCKET`). Too
    large gives 413. The type is decided server-side.
- **dom** (`test/dom/shell*.test.ts`), with a fake WebSocket and a fake frame:
  - The handshake source check: a foreign window is ignored.
  - The dispatcher rejects malformed calls.
  - Optimistic writes, `ack` and rollback on `conflict`.
  - The outbox replays after a reconnect, in the same order with the same `wid`s.
  - Coalescing keeps the page's order: t1, t2, t1 is three writes in order; t1, t1, t1 is one.
  - `reload` and `bye` handling.
  - The `ct` refresh timing.

---

## 6. rt (page runtime)

The `kartka` API inside every agent page. It is inlined, so keep it small and dependency-free.

**Owned files**
- `apps/shell/src/rt.ts`
- `apps/shell/src/rt/**`
- `apps/shell/test/dom/rt*.test.ts`

**Implements** `packages/proto/src/page-api.ts` (`Kartka`, `Db`, `FileStore`, `LocalStore`, `KvStore`,
`KartkaError`) as a client of proto `bridge.ts`:
- **Handshake.** Post `BridgeHello` to `window.parent` with `"*"`. Accept the port only from `window.parent`,
  only once.
- **References and snapshots.**
  - `doc()` and `collection()` validate paths and throw `TypeError`. Building a reference never touches the
    network.
  - `onSnapshot` goes through `db.subscribe` with page-chosen `sid` values. `error` fires at most once.
  - Snapshots are frozen. `version` is 0 when the document does not exist.
- **Writes.** Each write goes to the shell at once, one `db.write` per call; the shell coalesces, and rt holds
  nothing. Errors become `KartkaError` with `code`, and `current` on `conflict`.
- **files.**
  - `upload` shrinks images to `IMAGE_MAX_PX` as WebP (`createImageBitmap` plus `OffscreenCanvas`, falling back
    to canvas) and leaves other files as they are.
  - `url(id)` is synchronous: it builds the URL from the frame's own address,
    `<origin>/<id>/<ct>/<rev>/_f/<fileId>` (the content token is signed for that rev).
  - `files` is null at level `view`.
- **`local`** is loaded by `local.load` before `use("local")` resolves; reads are synchronous; changes go by key in
  `local.update`, one message per turn of page code. **`storage`** maps to the `kv` collection with documents
  `{ value }`.
- **Globals and shims.**
  - `window.claude = { use: kartka.use }`.
  - An in-memory `localStorage` shim, seeded from `local`.
  - Clicks on external `http(s)` links go to `link.open`.
  - A `ResizeObserver` drives `ui.resize`.

**Tests** (`test/dom/rt*.test.ts`), with a fake shell on the other end of a `MessageChannel`:
- The handshake ignores ports from other sources, and a second port.
- Path validation.
- Every db method maps to the right bridge call.
- Writes leave at once, one call each; local changes go per turn, by key.
- `onSnapshot` delivery, `metadata` and unsubscribe.
- Error mapping to `KartkaError`.
- `files` is null at `view`.
- `local` sync reads; the `storage` list prefix.
- `window.claude.use === kartka.use`.
- Link interception.
- The rt bundle stays inline-safe (`rt.gen.ts` contains no `</script` and no `<!--`).

---

## 7. Frozen files (coordinator)

The coordinator owns these files; ask for changes through `needs_from_others`.

| File | Why it is frozen |
|---|---|
| `apps/core/src/contracts.ts` | The contract itself. |
| `apps/core/src/do/schema.ts` | DDL and the migration runner; a new table or column is a new migration. |
| `apps/core/src/tokens.ts`, `hosts.ts`, `internal.ts`, `env.ts` | Token formats, hosts and keys shared by everyone. `hosts.ts` now has `contentUrl(id, ct, rev, path = "")` (the rev is a URL segment) and `contentFileUrl(id, ct, rev, fileId)` (the token is signed for that rev; ARCHITECTURE 4.3). |
| `apps/core/src/index.ts` | Host routing; it only calls `handleMcpHost` and `handleContent` and re-exports the DOs. |
| `packages/proto/**` | Wire types for the server, shell, rt and agents. Additive changes only, through the coordinator. `query.ts` holds the store's query semantics for clients (shell cache, rt overlay). |
| `apps/shell/scripts/**`, `apps/shell/test/scripts/**` | Builds rt, shell.js and kartka.d.ts. |
| All `package.json`, `wrangler.jsonc`, `tsconfig*.json`, `vitest.config.ts`, `.gitignore`, `.dev.vars.example` | Configuration. |
| `apps/core/test/schema.test.ts`, `contracts.test.ts`, `tokens.test.ts`, `routing.test.ts` | Coordinator tests. |

## 8. Hand-offs

```
store ──► artifact-do ──► shell (positive /ws, data.json, upload tests)
                    └───► mcp (end-to-end tests)
content: independent (seeds R2 directly)
rt: independent (fake shell over MessageChannel)
shell (browser) and rt: meet only at proto bridge.ts
```

Each module must be green on its own with `pnpm -r typecheck` and `pnpm -r test` before it hands over. A
placeholder test that encodes "not implemented yet" (for example `artifact.test.ts` expecting 501, the u.kartka
501 in `content.test.ts`, the `/mcp` 501 in `mcp.test.ts`, or `[101, 501]` in the shell's `/ws` test) belongs to
the module named in its file. That module replaces it.

The shell's `data.json` positive test currently asserts only "not 404" and `no-store`. Once `dataJson` exists, an
unknown artifact maps `not_found` to 404, so the shell module must seed an artifact (through `create`) before it
asserts success.

## 9. Integration (after the six modules)

What the coordinator added when the modules met, and the tests that hold them together:

- **End to end, both Workers** (`apps/shell/test/worker/e2e.test.ts`, workerd project). kartka-shell is the test
  Worker; kartka-core is the auxiliary Worker, reached through a test-only `CORE` service binding for mcp.kartka and
  u.kartka. The Access JWKS is served to kartka-core by a test `outboundService` from a key pair made per run in
  `apps/shell/vitest.config.ts`, so production code has no test hook on this path. The flow: MCP `kartka_publish`
  with a signed Access assertion, `link_create` (data), two sockets get `welcome`, a write gives `ack` to the
  writer and `changes` to the other, MCP `data_query` (by id and by link) and `data.json` see it, an MCP
  `data_write` reaches both sockets, u.kartka serves `index.html` with rt inlined first in `<head>` and the 10.1
  headers (typed out from the doc, not imported), relative files resolve under the rev, an upload through
  `/api` is served from u.kartka and listed by `files_list`, `/open` gives an owner token that opens a socket,
  then `link_revoke` sends `bye revoked` + close 4000 to both sockets and to a new one, and `data.json`, uploads
  and the MCP link ref answer `revoked` (410). The content token keeps reading HTML after revocation, by design
  (ARCHITECTURE 4.3). The shell's own rules meet the real DO there too: writes and subs at full `AnswerPacer`
  speed get no 4429 and no `rate_limited` (and one write past the limit at once does get 4429), and random pairs
  of writes and their `coalesce` leave the same document in the store, the one `applyOp` predicts. A reconnecting
  tab resends its unacknowledged write with the same `wid` (`newWriteClient()` + `.` + rid) on a new socket after
  `hello {since}`, and a late frame of the old socket with a lower `n` arrives too: both answer `replayed` with
  the current versions and send no `changes`. `sub`, `ct_req` or `write` before `hello`, and a second `hello`,
  close the socket with 4400, the early write is not applied, and a socket that has not said `hello` receives
  nothing.
- **rt with the real shell** (`apps/shell/test/dom/bridge-integration.test.ts`, dom project): real
  `startRuntime` and real `Shell` over one bridge, with only the socket and frame faked. Query results evaluated
  by the shell; 25 writes in one tick held to the DO's write limit until answers come; quick edits to one
  document joined into one write; a conflict rejects with `KartkaError` and rolls back; the local map with rt's
  `art:localStorage` items survives a page reload, and two tabs keep each other's keys; a frame swap loses no
  write; the frame name seeds rt's window.name mirror; a view link gets no files and no writes.
- **One query implementation for clients** (`packages/proto/src/query.ts`). The shell runs it (rt no longer
  evaluates queries); it also holds the write-op rules (`applyOp`, `mergePatch`, `coalesce`), and the store merges
  `update` with the same `mergePatch`. `apps/core/test/query-parity.test.ts` checks the queries
  against the real `DocStore` on over 1,000 random valid queries over mixed-type documents (strings whose
  UTF-16 and code point orders differ, nested fields, arrays, null, missing fields).
- **Declined optional proto additions** (artifact-do's report): `parseClientMessage` returning the failed `t`,
  and a `not_found` `ByeReason`. The DO's mapping (`deleted` for a missing artifact, `revoked` for a missing link
  or member) is enough for the shell, which treats every `bye` as final.
- **Other hand-off requests and what became of them.**
  - Fixed before integration (green when it started): the mcp TS1294 errors, `store-probe.test.ts`, the
    `shell-fakes.ts` TS2322, the flaky `rt.test.ts` cases, and every "not implemented" placeholder test.
  - rt asked the shell to seed the iframe `name`: done (one `LOCAL_NAME_PREFIX` in proto `bridge.ts`, used by
    both; tested in `bridge-integration.test.ts`).
  - rt asked for the rollback `db.snapshot` before the error response: already so. The shell posts the snapshot
    synchronously in `changed()`; the rejected `db.write` reaches the port a microtask later.
  - rt asked to pace socket writes and to accept `art:localStorage` in `local.save` (now `local.update`): already
    so (now paced by answers at the DO's full limits; the validator accepts any JSON value), now tested end to
    end.
  - content asked the `guide` tool to use its CSP: `guide.ts` now quotes `AGENT_HTML_CSP` from `content.ts`, and
    a test checks every CDN the guide names is in it.
  - store's snapshot-headroom note: no change. `SNAPSHOT_MAX_BYTES` (512 KB) is a cost and latency budget, and
    nothing depends on the exact frame size, which stays far below the WebSocket message limit.
  - shell asked for `_headers` to allow a local u.kartka origin: declined. Production CSP (`frame-src` on the
    shell, `frame-ancestors` on u.kartka) names production origins only, so the `kartka-content-origin` meta cannot
    show a frame in a local browser; browser checks run on the deployed hosts (`docs/DEV.md` section 3).
  - The `contentUrl` / `contentFileUrl` signatures, the upload wire format and mcp's helper ownership are recorded
    in sections 4, 5 and 7 above.

---

## 10. M4: the chat card (two parallel modules)

Added 2026-12-21. Design: `docs/ARCHITECTURE.md` 4.7, 5.4, 7, 8, 9.7, 10, 15 and 16 item 32; decisions 43–46. Two
modules, `core` and `shell`, build at the same time with disjoint files. Sections 0–9 still hold where this section
says nothing else; for M4 this section's ownership replaces section 7.

### 10.1 Already done by the coordinator (frozen for both modules)

Both modules compile against these; `pnpm -r typecheck` and `pnpm -r test` were green with them.

- **Tokens** (`apps/core/src/tokens.ts`, implemented):
  - `VIEW_TTL_S = 600`.
  - `type ViewClaims = { kind: "view"; subject: "link"; linkId: LinkId; exp: number } | { kind: "view"; subject:
    "member"; mid: MemberId; exp: number }` (`exp` unix seconds).
  - `type ViewSubject = { kind: "link"; linkId: LinkId } | { kind: "member"; mid: MemberId }`.
  - `type PathClaims = LinkClaims | OwnerClaims`; `type SocketClaims = PathClaims | ViewClaims`;
    `type SocketKeys = { link: string; view: string }`.
  - `mintViewToken(kView: string, artifactId: ArtifactId, subject: ViewSubject, now?: number, ttl?: number):
    Promise<Minted>`: token `vm<mid>.<exp>.<mac>` or `vl<linkId>.<exp>.<mac>`, MAC of `v|<id>|<m or l>|<sub id>|<exp>`.
  - `verifyViewToken(kView: string, artifactId: string, token: string, now?: number): Promise<ViewClaims | null>`.
  - `verifyPathToken(kLink: string, artifactId: string, token: string, now?: number): Promise<PathClaims | null>`:
    the old `verifySocketToken`, for data.json and MCP refs. All existing callers use it now.
  - `verifySocketToken(keys: SocketKeys, artifactId: string, token: string, now?: number):
    Promise<SocketClaims | null>`: link, owner or view; for `/ws` and `/api` only.
  - `tokenShape(token)` also returns `"view"`.
- **Secrets.** `K_VIEW` is in `secrets.required` of both `wrangler.jsonc`, in both `.dev.vars.example`, in
  `TEST_KEYS` of both `vitest.config.ts` (`"test-view-key-0123456789abcdefghijklmnop"`), so `Env.K_VIEW` exists in
  both Workers. `tokenKeys(env)` returns `{ link, content, view }`, and `McpDeps.keys.view` holds `K_VIEW`.
- **`contracts.ts`.** `OpenVia = "ws" | "chat" | "data.json"`. `Caller` includes `ViewClaims` (through
  `SocketClaims`). FORWARD: view claims travel in `X-Kartka-Claims` as `JSON.stringify(claims)`, exactly
  `{"kind":"view","subject":"link","linkId":"<linkId>","exp":<int>}` or
  `{"kind":"view","subject":"member","mid":"<mid>","exp":<int>}`.
- **`packages/proto/src/viewer.ts`** (exported as `@kartka/proto/viewer` and from `@kartka/proto`):
  - `VIEWER_URI = "ui://kartka/viewer-v1"`, `VIEWER_MIME = "text/html;profile=mcp-app"`,
    `MCP_APPS_PROTOCOL = "2026-01-26"`.
  - `CARD_TOOLS = ["kartka_publish", "kartka_edit", "kartka_show"]`, `VIEWER_OPEN_TOOL = "viewer_open"`,
    `type ViewerOpenArgs = { ref: string }`. Since decision 117 `CARD_TOOLS` is `["kartka_publish", "kartka_show"]`
    (section 20).
  - `type CardToolResult = { id: ArtifactId; title?: string; open_url?: string }` and
    `parseCardToolResult(text: string): CardToolResult | null`.
  - `type ViewerOpenResult = { id: ArtifactId; title: string; session: string; exp: number; open_url: string }`
    (`exp` epoch ms) and `parseViewerOpenResult(text: string): ViewerOpenResult | null`.
  - `VIEW_REFRESH_MARGIN_MS = 60_000`, `CARD_INLINE_MAX_PX = 500`, `CARD_FADE_PX = 64`, `CARD_LINE_PX = 48`.
- **`packages/proto/src/html.ts`** (`@kartka/proto/html`): `headStart(html): number`, `AGENT_CDNS`,
  `FONT_CSS_ORIGIN`, `FONT_FILE_ORIGIN`, `agentCsp(origins: { content: string; shell: string }, frame: "link" |
  "chat"): string` and `chatSrcdoc(html: string, base: string, origins): string`. `content.ts` now uses
  `headStart` and `agentCsp(ORIGIN, "link")`; the u.kartka policy string did not change (its test passes).
- **`packages/proto/src/bridge.ts`**: `BridgePortMessage = { kartka: "port"; v: 1; base?: string }`;
  `type ScrollParams = { enabled: boolean }`; `BridgeNotifications["ui.scroll"]: ScrollParams`. The `ui.resize`
  comment now states how rt measures.
- **Generated viewer module.** `apps/core/src/generated/viewer.gen.ts`, written only by
  `apps/shell/scripts/build.ts`:
  ```ts
  export const VIEWER_VERSION: string; // 16 hex chars: sha256 of the HTML
  export default string;               // the whole viewer HTML document, starting with "<!doctype html>"
  ```
  The build bundles the real viewer into it (10.3 step 5); before the shell module it wrote a placeholder with these
  exports. core imports `import VIEWER_HTML, { VIEWER_VERSION } from "../generated/viewer.gen.ts"`.
- **`apps/shell/tsconfig.client.json`** includes `src/viewer.ts`.

If a module needs a change in any of these, it does not make it: it names the file and the exact change under
`needs_from_others` in its result.

### 10.2 Module `core`

**Owns:** `apps/core/src/do/**`, `apps/core/src/mcp/**`, `apps/core/src/mcp.ts`, `apps/core/src/content.ts`,
`apps/core/src/publish.ts`, `apps/core/src/owner.ts`, `apps/core/src/access.ts`, `apps/core/test/**`, and
`apps/core/src/tokens.ts` for tests and bug fixes only (no change to formats, names or signatures). Not:
`contracts.ts`, `hosts.ts`, `internal.ts`, `env.ts`, `index.ts`, `src/generated/**`, configs, `packages/proto/**`.

**Does:**
1. **DO, view claims** (`do/artifact.ts`).
   - `parseSocketClaims` also accepts the two view shapes, with exact keys (`exp,kind,linkId,subject` and
     `exp,kind,mid,subject`), `isLinkId` / `isMemberId`, and a positive safe-integer `exp`. Anything else stays null
     (the old test shapes `{kind: "view", k, id, exp}` stay null).
   - `access()`, case `"view"`: `exp * 1000 <= now` gives `expired`; subject `link` then goes through `linkSubject`;
     subject `member` goes through `memberByMid` (missing: `revoked`), as for an owner token. The trash rule is
     the same as for a link or owner token.
   - `fetch()`: the attachment and tag come from the subject as today (`l:<linkId>` / `m:<mid>`, `until` for a
     link). `logOpen` gets via `"chat"` when `claims.kind === "view"`, else `"ws"`.
   - `recordFile`, `forgetFile` and the rest take view claims through `access()` with no other change.
     `dataJson` answers `not_found` for view claims at run time too (the type already forbids them).
2. **Opens log** (`mcp/opens.ts`): accept via `"chat"` when reading rows; `link_log` shows it.
3. **MCP** (`mcp/tools.ts`, a new `mcp/viewer.ts` if useful):
   - The resource: `registerResource("kartka_viewer", VIEWER_URI, { title: "kartka viewer", mimeType: VIEWER_MIME,
     description: "Live kartka page card." }, …)` returning one content item `{ uri: VIEWER_URI, mimeType:
     VIEWER_MIME, text: VIEWER_HTML, _meta: { ui: { csp: { connectDomains: [ORIGIN.shell, "wss://" + HOST.shell,
     ORIGIN.content], resourceDomains: [...AGENT_CDNS, FONT_CSS_ORIGIN, FONT_FILE_ORIGIN, ORIGIN.content] },
     prefersBorder: true } } }`. No `domain`, `frameDomains` or `permissions`.
   - `CARD_META = { ui: { visibility: ["model"], resourceUri: VIEWER_URI }, "ui/resourceUri": VIEWER_URI }` on
     `kartka_publish`, `kartka_edit` and `kartka_show` (instead of `MODEL_ONLY`). Their results do not change otherwise
     (`publishBody` already has `id`, `title`, `open_url`). Since decision 117 only on `kartka_publish` and
     `kartka_show`; `kartka_edit` has `MODEL_ONLY` again (section 20).
   - `kartka_show`: title "Show artifact", description exactly "Show an artifact as a live card in this chat. Returns
     id, title, version, open_url." (since decision 117: "Show an artifact as a live card in this chat, only when the
     person asks; a shown card updates itself.", section 20), input `{ ref }`,
     annotations READ. `linkOrMemberTarget(ref)`, then
     `getMeta(caller)`; an error maps as in other tools (`failCode`). `getMeta` lets members through to a trashed
     artifact, so the tool itself answers `trashed` when `meta.trashedAt !== null`. Result
     `ok({ id, title, version, open_url })`. `open_url`: when the target's caller is link claims, the person's link,
     rebuilt as `shellUrl(id, await mintLinkToken(deps.keys.link, id, caller.linkId))` (the same link the model was
     given); otherwise (an id, `open_url` or an owner link) `openUrl(id)`.
   - `viewer_open`: title "View session", description exactly "Used by the kartka card only.", input `{ ref }`,
     annotations READ, `_meta: { ui: { visibility: ["app"] } }`. Same target, `getMeta` and trash rule as
     `kartka_show`. The subject comes from the `access.subject` that `getMeta` returns: `link` gives
     `{ kind: "link", linkId }`, `member` gives `{ kind: "member", mid }` (an owner link resolves to its member).
     `mintViewToken(deps.keys.view, id, subject, nowSec())`. Result
     `ok({ id, title, session: token, exp: exp * 1000, open_url })` (`ViewerOpenResult`; the same `open_url` rule).
   - `TOOL_NAMES` gets `"kartka_show"` and `"viewer_open"` at the end (19 tools). Update the comment at the top of
     `tools.ts` (no longer "every tool is model-only").
4. **Guide** (`mcp/guide.ts`): one short paragraph in the base text, at most 300 bytes, for example: "In Claude chat,
   kartka_publish, kartka_edit and kartka_show also show the page as a live card: up to 500 px tall it shows whole, a
   taller page shows its top with an Open fully button. Put what matters first. kartka.use("local") lasts only while
   the card is open." `guide()` stays under `GUIDE_DEFAULT_MAX`. (Since the trim stage, section 18.3: "…tall it
   shows whole, else its top with an Open fully button." Since decision 117, section 20: "In Claude chat,
   kartka_publish shows the page as a live card, kartka_edit updates it, and kartka_show shows it again when
   asked.")
5. **Budget** (`test/mcp-budget.test.ts`): measure tools/list. Set `TOOLS_LIST_MAX` to the measured size rounded up
   to the next 100 B, with a comment that names M4 (two tools and the viewer `_meta` on three). It must stay at most
   12,000 B; if it is over, shorten the two new descriptions, not older ones.
6. **u.kartka CORS** (`content.ts`): no code change is expected (every response already has
   `Access-Control-Allow-Origin: *`). Add tests: a 200 HTML answer and a 404 both carry `Access-Control-Allow-Origin:
   *` and no `Access-Control-Allow-Credentials`; `OPTIONS` stays 405.

**Tests** (`apps/core/test/**`):
- `tokens.test.ts`: view mint and verify round trip for both subjects; expired; wrong artifact; wrong key; a view MAC
  under `K_LINK` does not verify; an owner token does not verify as a view one and back; `verifySocketToken` takes
  all three kinds and refuses content tokens; `verifyPathToken` refuses a valid view token; `tokenShape` for both
  view forms; a linkId starting with `vm`/`vl` in a two-field token is still a link.
- `artifact.test.ts`: `parseSocketClaims` view cases; a view socket for a link and for a member gets `welcome` at
  that level and person; it gets `bye expired` when `exp` is past, `bye revoked` when the link is revoked or the
  member removed (also for an open socket: the tag closes it), `bye deleted` on trash; an upload record with view
  claims works at `data` and is `forbidden` at `view`; the open event has via `chat` (spy on `env.OPENS` inside
  `runInDurableObject`, as the existing opens tests do, or the nearest equivalent).
- MCP tests: `kartka_show` by id, by link (link level, `open_url` is the link), trashed, a stranger (`not_found`);
  `viewer_open` gives a session that `verifyViewToken(env.K_VIEW, …)` turns into the right claims and an `exp` 10
  minutes ahead; tools/list shows `CARD_META` on the three tools (two since decision 117, section 20) and
  `visibility: ["app"]` on `viewer_open`;
  `resources/list` and `resources/read` give the viewer with the MIME type and `_meta.ui` exactly as above, and its
  text is `VIEWER_HTML`. Every reply stays one text block with no `structuredContent`.
- All existing tests stay green.

### 10.3 Module `shell`

**Owns:** `apps/shell/src/**` (worker, shell, rt and the new viewer), `apps/shell/static/**`,
`apps/shell/scripts/**`, `apps/shell/test/**`, and the build output `apps/core/src/generated/viewer.gen.ts` (made
by the build, never by hand). Not: `apps/shell/wrangler.jsonc`, `vitest.config.ts`, `package.json`, tsconfigs,
anything under `apps/core` except that build output, `packages/proto/**`.

**Does:**
1. **Worker.**
   - `/ws/<id>`: `verifySocketToken({ link: env.K_LINK, view: env.K_VIEW }, id, token)`; forward the claims as today
     (`buildUpgradeRequest(claims: SocketClaims, …)`). No `Origin` check (Q68; the two pinning tests stay).
   - `/api/<id>/files`: the same check. CORS (ARCHITECTURE 8): `OPTIONS /api/<id>/files` answers at once, with no
     token check and no DO, 204 and `Access-Control-Allow-Origin: *`, `Access-Control-Allow-Methods: POST`,
     `Access-Control-Allow-Headers: authorization, content-type, x-file-name`, `Access-Control-Max-Age: 600`, plus
     the usual Worker headers. Every `POST` answer, errors included (400, 401, 411, 413, 429, 5xx), adds
     `Access-Control-Allow-Origin: *`. Never `Access-Control-Allow-Credentials`.
   - `data.json` keeps `verifyPathToken` (a view session there is 404).
2. **rt.**
   - Height (`rt/dom.ts`): only when the port message carried `base` (chat), measure the root at
     `height: max-content` (set it, read `getBoundingClientRect().height`, restore the old inline value),
     `Math.ceil`; observe `document.documentElement` and, once it exists, `document.body`; send `ui.resize` only on
     change, at most once per animation frame. Without `base` (link mode) rt keeps today's measure unchanged.
   - Port (`rt/bridge.ts`): accept `{ kartka: "port", v: 1 }` with an optional `base`. Keep `base` only if it is an
     `https:` URL whose path is `/<artifactId>/<token>/<rev>/` (the `contentBase()` test in `rt/files.ts`); else
     ignore it. `files.url` uses this base first, then the frame's address, then `document.baseURI`.
   - `ui.scroll` (notification): `enabled: false` saves the root's inline `overflow`, sets
     `overflow: hidden !important` on the root and calls `scrollTo(0, 0)`; `enabled: true` restores the saved value.
     Without the message nothing changes.
   - Link mode behaves exactly as before.
3. **Shell in chat mode** (`src/shell/app.ts` and helpers). One `Shell` class, a mode in its deps. Link mode keeps
   every current behaviour and test. Chat mode differs only as 9.7 step 7 and step 9 say:
   - The token comes from a provider, read before every connect and every upload: it returns the held session while
     it has at least `VIEW_REFRESH_MARGIN_MS` left by the device clock (4.7), else calls `viewer_open` (one call at a
     time). From `SESSION_DROP_AFTER` (3) failures in a row a connect that closes before `welcome` drops the held
     session, and so does an upload answered 401 (`ShellChat.refused`). `Connection` gets its subprotocols per
     attempt. `tokenExpiry` and `end("expired")` apply to link mode only. Link mode ends with `invalid` on any address
     token that is not a link or owner token (`isPathTokenShape`).
   - The frame is a srcdoc frame: fetch the HTML (`credentials: "omit"`, `referrerPolicy: "no-referrer"`, no custom
     headers), `chatSrcdoc(html, contentUrl(id, ct, rev), ORIGIN)`, then `<iframe sandbox="allow-scripts allow-forms"
     referrerpolicy="no-referrer" srcdoc>`. One retry after 1 s, then the fallback card. A new rev replaces the
     frame once its HTML is in.
   - The port message carries `base: contentUrl(id, ct, rev)` of the frame it serves.
   - `local.*` in an in-memory map of the card; `link.open` sends `ui/open-link`; `ui.resize` goes to the layout;
     uploads go to `https://kartka.example.com/api/<id>/files` with the session as Bearer.
4. **Viewer** (`src/viewer.ts` entry, `src/viewer/**`): the MCP Apps host bridge (hand-written JSON-RPC over
   `window.parent.postMessage`, as the removed P6 probe card did), the card states and layout,
   exactly as ARCHITECTURE 9.7: handshake (`ui/initialize`, then `ui/notifications/initialized`), `ping`,
   `ui/resource-teardown`, `tool-result`, `tool-cancelled`, `host-context-changed`, the ref rule (9.7 step 2: the
   result's `open_url` when it names the result's `id`, else the `id`; tool-input is not used), `viewer_open`
   (`tools/call`, 20 s timeout; a refusal in `FINAL_CODES` or an unreadable text is final; `internal`, any other code,
   a host's own error result, a transport error or a timeout is one failed attempt), the socket, the frame (laid out
   `c` px tall until its first `ui.resize`), the height rules (`CARD_*` constants, the cap from `containerDimensions`,
   `size-changed {width, height}` once per animation frame, `ui.scroll`), "Open fully" (`ui/request-display-mode` sent
   synchronously in the click handler; "Open in browser" when fullscreen is not available), fullscreen and back, the
   fallback card in its final and still-trying forms (9.7 step 10), the theme from host variables for the chrome only.
   Text only through `textContent`. One `message` listener: JSON-RPC only from `window.parent`, the bridge hello only
   from the frame's `contentWindow`. Request ids are random; a late `ui/initialize` answer still brings its host
   context.
5. **Build** (`scripts/build.ts`, `scripts/build-lib.ts`): bundle `src/viewer.ts` as an IIFE (same esbuild options as
   rt), escape it with `escapeInlineScript`, and inline it with the viewer CSS into one HTML document
   (`<!doctype html>`, `<meta charset="utf-8">`, `<meta name="viewport" …>`, `<meta name="color-scheme" content="light
   dark">`, one `<style>`, one `<script>`). No external URL. Write `viewer.gen.ts` with the exports of 10.1 (the
   placeholder step goes). Keep it under 120 KB. core's `pnpm gen` (and so core's typecheck and tests) runs this
   build, so `src/viewer.ts` must bundle at every step of the work.

**Tests** (`apps/shell/test/**`):
- workerd (`test/worker/`): a view session with a bad MAC, another artifact's, or past `exp` is 401 before any DO; a
  valid one reaches the real DO and gets 101 and `welcome` at the link's level and person; `OPTIONS /api/<id>/files`
  gives the CORS headers with no DO and no token; `POST` answers (success and each error) carry
  `Access-Control-Allow-Origin: *` and no credentials header; data.json with a valid view session is 404; the
  existing tests stay green.
- dom: rt height (max-content, change-only, once per frame), the port `base` (kept, refused when malformed),
  `files.url` with a base, `ui.scroll` on and off; the viewer with a fake host window, fake socket and fake fetch: the
  handshake, the ref rule (`open_url` of the result as a link or `/open/<id>`, an `open_url` for another id is
  ignored, `isError` and `tool-cancelled` collapse), each `viewer_open` error kind (final or retried), session refresh
  by margin on the device clock and after a refused connect or upload, a reload swaps the frame, the srcdoc has the
  meta and base before rt, the frame's sandbox attribute, heights (a new frame is `c` tall before its first
  `ui.resize`, < 500 whole, ≥ 500 clipped with button, the cap from `maxHeight`, a `100vh` page shows at the cap with
  the button and without a loop), size-changed throttling, "Open fully" in the click handler and the fallback to
  open-link, fullscreen and back with `ui.scroll`, each fallback trigger and each terminal line, messages from a
  foreign source ignored, uploads with the session; link mode unchanged (all existing dom tests pass unchanged).
- node (`test/scripts/`): `viewer.gen.ts` has both exports, the HTML starts with `<!doctype html>`, has no external
  URL, and its script has no `</script` and no `<!--`.

### 10.4 Integration (coordinator, after both modules)

Done 2026-12-21 (ARCHITECTURE 16 item 33):

- The shell's "forwarded" `/ws` test is tightened to 101 with `welcome`, for a data link and a view link.
- `apps/shell/test/worker/e2e.test.ts`, "the chat card (M4)": the card `_meta` in tools/list and `visibility:
  ["app"]` on `viewer_open`; `resources/read` gives the built HTML (`VIEWER_VERSION` is its hash) with the MIME
  type and CSP written out; `viewer_open` by the result's `open_url` (member, twice) and by a person's link from
  `kartka_show`; the sessions open `/ws` from a card origin with the right level and person; data both ways; an upload
  with the session through `/api` (preflight and CORS headers); a forged, another artifact's and an expired
  session are 401, and data.json takes none; a republish sends `reload` to every card and the tab, and the new HTML
  is readable from u.kartka with `ACAO *` and no credentials; `link_revoke` closes the link's card and tab with `bye
  revoked`, the member's cards stay, and `viewer_open` and `kartka_show` by the link answer `revoked`.
- `apps/shell/test/dom/viewer-bridge.test.ts`: the real rt with the real viewer over one bridge, only the host,
  socket, fetch and layout numbers faked. `FakeHost` moved to `test/dom/host-fakes.ts` for both viewer tests.
- Review fixes (ARCHITECTURE 16 item 34): `headStart` follows the HTML tokenizer; the link shell refuses a view
  session in the address; `viewer_open` retries all but definite refusals; the session deadline uses the device
  clock and a refused connect drops the session; `h >= c` shows "Open fully"; report-only CSP events are ignored; a
  late `ui/initialize` answer counts; host request ids are random.
- Still to do: the checks of `docs/DEV.md` section 6 (M4) on the live system.

## 11. Outside images, agent uploads and the media cleaner (three parallel builders)

Added 2026-12-22. Design: `docs/ARCHITECTURE.md` 2, 3, 4.8, 4.9, 5.2, 5.3, 7, 8, 9.3, 9.5, 9.8, 9.9, 10, 11, 15 and 16
item 39; decisions 53–57. Three builders, A (upload path), B (media cleaner) and C (image proxy), work at the same
time in one working tree with disjoint files. Sections 0–9 hold where this section says nothing else; for this work
the lists below replace section 0 "Ownership" and section 7.

### 11.0 Rules for the three builders

- **Files.** Edit only the files your list names, and create new files only where it says. Everything else is
  frozen: the files of 11.1, the other builders' files, the docs. If you need a change there, name the file and the
  exact change under `needs_from_others` in your result. A config file your list names may be edited by you only.
- **Config.** Run every command with `KARTKA_CONFIG=kartka.config.example.json`. The real `kartka.config.json` gets
  `hosts.images` only at integration (11.5); once C makes the key required, the real config no longer builds.
- **Gate.** Your gate is the typecheck of the packages you touch and the tests of the files you own (the old ones
  stay green, the new ones pass). The others work in the same tree, so an error in a file you do not own is not
  yours: rerun later or report it. The whole repo green is the integration's job.
- **Fail fast.** Section 0's rule holds with one exception: the `/up` token has no MAC, so a well-formed token with a
  real space id reaches the `Space` DO (ARCHITECTURE 4.8).
- **Seams.** Where you call another builder's code, you take it as a parameter or a dependency with the exact type
  below, and wire a named placeholder. The integration step replaces each placeholder (11.5). Never import a value
  from another builder's files.
- Never deploy, commit, touch `.git`, put secrets or touch the Cloudflare account. Web lookups only with the
  `firecrawl` CLI.
- TypeScript 7.1, strict; brief English why-comments; the style of the code around you.

### 11.1 Done by the design step (frozen)

`pnpm -r typecheck` was green with these.

- `apps/core/src/media/index.ts`: the types `MediaFormat`, `CleanResult` and `MediaCleaner = (bytes: Uint8Array,
  type: string) => CleanResult`. B adds the two functions to this file (11.3); nobody changes the types.
- `apps/core/src/images/types.ts`: `VersionText = { path: string; type: string; text: string }`, ``VersionExtra = {
  name: `_${string}`; body: string; contentType: string }`` and `VersionExtras = (texts: readonly VersionText[]) =>
  readonly VersionExtra[]`. Nobody edits it.
- `apps/core/package.json` exports `"./media": "./src/media/index.ts"`, so kartka-shell imports
  `@kartka/core/media`.

**Seams between the builders** (each placeholder is replaced at integration, 11.5):

| Seam | Defined by | Type | Placeholder until integration | Real value |
|---|---|---|---|---|
| Inline media in publish and edit | A, `McpDeps.clean` (`mcp/deps.ts`) | `MediaCleaner` | `passThroughCleaner` (`publish.ts`) | B's `cleanMedia` |
| Agent upload PUT | A, `handleUp(request, env, clean)` (`apps/shell/src/worker/up.ts`) | `MediaCleaner` | `refuseMediaCleaner` (`up.ts`) | B's `cleanMedia` |
| People's upload | `apps/shell/src/worker/upload.ts` (nobody's in the build) | `needsCleaning`, `cleanMedia` | none: unchanged | B's functions, wired at integration |
| The image list of a version | A, `McpDeps.versionExtras` | `VersionExtras` | `noVersionExtras` (`publish.ts`) | C's `imageListExtras` |

### 11.2 Builder A: the upload path

**Owns:** `apps/core/src/contracts.ts`, `apps/core/src/do/schema.ts`, `apps/core/src/do/space.ts`,
`apps/core/src/do/artifact.ts`, `apps/core/src/publish.ts`, `apps/core/src/mcp/tools.ts`, `apps/core/src/mcp/deps.ts`,
`apps/core/src/mcp/guide.ts`, `apps/core/src/mcp/result.ts`; in `apps/core/test/`: `contracts.test.ts`,
`schema.test.ts`, `space.test.ts`, `artifact.test.ts`, `mcp-tools.test.ts`, `mcp-units.test.ts`,
`mcp-budget.test.ts`, `mcp-helpers.ts`, `mcp.test.ts` and new `upload-*.test.ts`; `apps/shell/src/worker.ts` (the
`/up` route only), `apps/shell/src/worker/http.ts`, a new `apps/shell/src/worker/up.ts`,
`apps/shell/wrangler.template.jsonc`, and new `apps/shell/test/worker/up.test.ts` and
`apps/shell/test/worker/e2e-upload.test.ts`. Not: `content.ts`, `index.ts`, `hosts.ts`, `env.ts`, `tokens.ts`,
`mcp/viewer.ts`, `mcp.ts`, `media/**`, `images/**`, `apps/shell/src/worker/upload.ts`, `sniff.ts`, any
`vitest.config.ts`, `packages/proto/**`.

**Does:**
1. **`contracts.ts`.**
   - `ASSET_MAX_BYTES = FILE_MAX_BYTES` (25 MiB, from `@kartka/proto/data`); `VERSION_MAX_BYTES = 250 * 1024 *
     1024`. `ASSET_TYPES` gains `mov: "video/quicktime"`, `m4v: "video/x-m4v"`, `"3gp": "video/3gpp"`, `m4a:
     "audio/mp4"`, `bmp: "image/bmp"`, `flac: "audio/flac"`, `aac: "audio/aac"`.
   - `type UploadId = Brand<"UploadId">`, `UPLOAD_ID_RE = /^[A-Za-z0-9_-]{22}$/`, `isUploadId(v: unknown): v is
     UploadId`.
   - `UPLOAD_DECLARE_MAX = 20`, `UPLOAD_TOKEN_TTL_MS = 15 * 60_000`, `UPLOAD_KEEP_MS = 24 * 3_600_000`,
     `UPLOADS_PER_SPACE_MAX = 500`, `UPLOAD_BYTES_PER_SPACE_MAX = 2 * 1024 ** 3`, `STAGED_PREFIX = "up/"`.
   - `stagedKey(spaceId: string, id: UploadId): string` → `` `up/${spaceId}/${id}` ``.
   - `formatUploadToken(spaceId: string, secret: string): string` → `` `${spaceId}.${secret}` ``;
     `parseUploadToken(token: string): { spaceId: string; secret: string } | null` (`spaceId` `/^[0-9a-f]{64}$/`,
     `secret` `/^[A-Za-z0-9_-]{43}$/`, exactly one `.`); `uploadKeyOf(secret: string): Promise<{ id: UploadId;
     tokenHash: string } | null>` (decode to exactly 32 bytes, `tokenHash` = hex sha256 of them, `id` = base64url
     of its first 16 bytes; null when the secret does not decode to 32 bytes).
   - `type SpaceNamespaceLike = NamespaceLike & { idFromString(id: string): DurableObjectId }` and
     `spaceStubById(ns: SpaceNamespaceLike, spaceId: string): SpaceStub | null` (null when `idFromString` throws).
   - Types: `UploadDeclare = { path: AssetPath; size: number; sha256: string; type: string }`, `UploadTicket = { id:
     UploadId; secret: string; expiresAt: number }`, `UploadState = "pending" | "stored" | "used"`, `StoredUpload =
     { size: number; sha256: string; cleaned: boolean }`, `UploadRecord = { id: UploadId; path: AssetPath; size:
     number; sha256: string; type: string; artifactId: ArtifactId | null; state: UploadState; stored: StoredUpload |
     null; tokenExp: number; createdAt: number }`, `StagedUpload = { id: UploadId; path: AssetPath; key: string;
     size: number; sha256: string; type: string }` (size and sha256 of the stored bytes).
   - `SpaceRPC` gains (all times epoch ms):
     ```ts
     uploadsCreate(files: readonly UploadDeclare[], artifactId: ArtifactId | null, now: number):
       Promise<Ok<{ tickets: UploadTicket[] }> | (Err<"rate_limited"> & { retryAt: number })>;
     uploadFind(id: UploadId, tokenHash: string, now: number): Promise<UploadRecord | null>;
     uploadStored(id: UploadId, tokenHash: string, stored: StoredUpload, now: number): Promise<UploadRecord | null>;
     uploadsClaim(ids: readonly UploadId[], artifactId: ArtifactId, now: number, nonce: string): Promise<
       Ok<{ uploads: StagedUpload[] }> |
       { ok: false; error: "not_found" | "invalid" | "conflict"; upload: UploadId; reason: string }>;
     uploadsRelease(ids: readonly UploadId[], nonce: string): Promise<void>;
     uploadsUse(ids: readonly UploadId[], now: number): Promise<void>;
     ```
   - `CreateInput` and `CommitInput` gain `uploaded?: { files: number; bytes: number }`; `create` and
     `commitVersion` may answer `Err<"rate_limited">`.
2. **`do/schema.ts`.** `SPACE_MIGRATIONS[1]`: the `uploads` table exactly as ARCHITECTURE 5.3; `[2]` adds its lease
   columns. `SPACE_TABLES =
   ["artifacts", "meta", "uploads"]`. `ARTIFACT_META.agentUploads = "agent_uploads"`.
3. **`do/space.ts`.**
   - `uploadsCreate`: delete rows with `created_at < now - UPLOAD_KEEP_MS` and their staged objects
     (`this.env.BUCKET.delete(keys)`, errors logged and ignored); count rows and declared bytes left; refuse
     `rate_limited` past 500 or 2 GiB; else make one 32-byte secret per file (`crypto.getRandomValues`), insert the
     rows (`pending`, `token_exp = now + UPLOAD_TOKEN_TTL_MS`) and return the tickets in input order. The DO's own
     id is `this.ctx.id.toString()`.
   - `uploadFind`: the row when its `token_hash` matches, its state is not `used` and `now < token_exp`; else null.
   - `uploadStored`: same check; a `pending` row becomes `stored` with the given values; a `stored` row stays as it
     is. Returns the row after.
   - `uploadsClaim`: the same purge first; then for each id, in order: no row or older than `UPLOAD_KEEP_MS` →
     `not_found`; `pending` past `token_exp` → `not_found` ("call kartka_upload again"); `pending` ("not uploaded
     yet"), `used`, or bound to another artifact → `invalid` with a reason; a live lease of another publish →
     `conflict`. All good: the rows get `claim_nonce = nonce`, `claim_exp = now + UPLOAD_CLAIM_MS` in the same
     step, and the answer is the staged uploads with `stagedKey`.
   - `uploadsRelease`: clears the lease of rows still `stored` under this nonce (a publish that failed before its
     commit).
   - `uploadsUse`: mark the rows `used`, clear the lease, and delete their staged objects.
4. **`do/artifact.ts`.** `isManifest`: each size ≤ `ASSET_MAX_BYTES`, the sum ≤ `VERSION_MAX_BYTES`. `create` and
   `commitVersion` with `uploaded`: check `files + n ≤ UPLOAD_FILES_PER_DAY_MAX` and `bytes + b ≤
   UPLOAD_BYTES_PER_DAY_MAX` against the day's budget, answer `rate_limited` past them, else write
   `meta.agent_uploads` (`{"d", "n", "b"}`, adding to today's values) in the same transaction. `loadBudget` adds
   today's `agent_uploads` to `files` and `bytes`.
5. **`publish.ts`.** The pipeline of ARCHITECTURE 9.3, shared by `kartka_publish` and `kartka_edit`.
   - `FileInput = { path; text?; base64?; upload?; keep? }`, exactly one source each; `upload` and `keep` as
     ARCHITECTURE 7. `prepareFiles(files, clean: MediaCleaner)` cleans inline media (`isBinaryType` image or
     video) and maps a refusal to `ToolFailure("unsupported_media", { path, reason })`.
   - Limits of ARCHITECTURE 7: 2 MB per inline or non-media file, 10 MB inline per call, 10 MB non-media per
     version, 25 MB per uploaded media file, 100 files and `VERSION_MAX_BYTES` per version.
   - Kept and uploaded files are copied R2 to R2 through `FixedLengthStream`, at most 4 at a time (a `put` holds
     one of the Worker's six connections waiting for headers until R2 answers); never `arrayBuffer()` on a media
     file. The secret scan reads uploaded non-media files (≤ 2 MB each).
   - Every text file (`isTextType`) of the new version goes, in manifest order, to `deps.versionExtras`; each
     returned extra is put at `assetPrefix(id, rev) + extra.name` before the commit.
   - `uploadsClaim` (the new rev as nonce) before writing, `uploadsRelease` when a step before the commit throws,
     `uploadsUse` after a successful commit (an error there is logged, not thrown).
   - `editArtifact(deps, caller, id, baseVersion, req: { path?: string; edits?: readonly EditInput[]; files?:
     readonly FileInput[]; delete?: readonly string[] })`: builds the file list (keep the rest) and runs the same
     pipeline; it no longer reads every file.
   - Placeholders, exported, each with a comment that integration replaces it:
     `passThroughCleaner: MediaCleaner = (bytes) => ({ ok: true, bytes, format: null, removed: [] })` and
     `noVersionExtras: VersionExtras = () => []`.
6. **`mcp/deps.ts`.** `McpDeps` gains `clean: MediaCleaner`, `versionExtras: VersionExtras` and `spaceId(email:
   string): string` (`env.SPACE.idFromName(email.trim().toLowerCase()).toString()`). `defaultDeps` sets
   `passThroughCleaner` and `noVersionExtras`.
7. **`mcp/tools.ts`.**
   - `kartka_upload` after `kartka_edit` in `TOOL_NAMES` (20 tools); title "Upload files"; description at most one
     sentence, e.g. "Declare files to send by HTTP PUT (media up to 25 MB); then publish them as {path, upload}.";
     input `{ ref?, files: [{ path, size, sha256, type? }] }` (1–20); `MODEL_ONLY`. Checks and answer exactly as
     ARCHITECTURE 9.8 step 1, URL `` `${ORIGIN.shell}/up/${formatUploadToken(deps.spaceId(email), secret)}` ``,
     `expiresAt` as an RFC 3339 string. A `ref` must resolve to the caller as author or editor (`getMeta`).
   - `kartka_publish` file entries and `kartka_edit` `files` / `delete` / optional `edits` as ARCHITECTURE 7. Keep
     the descriptions short.
8. **`mcp/guide.ts`.** `GUIDE_TOPICS` gains `"upload"`; its text is ARCHITECTURE 9.8 step 5, under 1.5 KB, with the
   shell host from `HOST.shell`. The base text gains two lines: under "Page rules", "Images from other https sites
   work when the full URL is written in the page's HTML, CSS or JS: the server serves them through its image proxy
   (raster images up to 25 MB, at most 500 URLs per version)."; under "Limits", "Bigger files (a photo, a video up
   to 25 MB): guide {topic: \"upload\"}." and the per-version limits. (Since the trim stage both lines are shorter
   and the numbers are in `limits`: section 18.3.)
9. **`mcp/result.ts`.** `ERROR_HINTS` gains `rate_limited` ("An upload ceiling is reached: 1 GB or 10,000 files
   per artifact per UTC day, or 500 uploads or 2 GB per person in 24 hours.") and `unsupported_media` ("Convert the
   file (HEIC to JPEG at full size) or send another one.").
10. **Shell `/up`.** `apps/shell/src/worker/up.ts`: `export async function handleUp(request: Request, env: Env,
    clean: MediaCleaner): Promise<Response>`, exactly ARCHITECTURE 8 and 9.8 step 2, with `import type {
    MediaCleaner } from "@kartka/core/media"`. Also `export const refuseMediaCleaner: MediaCleaner`: refuses with
    `code: "unsupported"` when `type` is `image/*` other than SVG or `video/*`, passes anything else unchanged.
    `worker.ts` routes `/up/<token>` to `handleUp(request, env, refuseMediaCleaner)` before the other routes.
    `wrangler.template.jsonc`: `run_worker_first` gains `"/up/*"`.
11. **Budget** (`mcp-budget.test.ts`). `TOOLS_LIST_MAX` = the measured size, with a comment naming Q78 and the
    measured growth; the hard ceiling in the same test goes from 12,000 to 13,000 B (ARCHITECTURE 16 item 39). Add
    the answer of a 20-file `kartka_upload` with the longest paths to the measured answers. If the measured list is
    over 13,000 B, first drop the `.describe()` texts of the new fields and shorten the new descriptions (never the
    old ones); if it is still over, stop and report the measured size under `needs_from_others`.
12. **Tool count.** `mcp.test.ts` expects 20 tools, `kartka_show` and `viewer_open` still last.
13. **Fixtures for the real cleaner.** `mcp-tools.test.ts` publishes `img/dot.png` as the 8-byte PNG signature,
    and `mcp-budget.test.ts` publishes `bin.png` with bytes that are not a PNG. After integration the real cleaner
    refuses both. Use a valid 1×1 PNG (the 68-byte one in `scripts/smoke/smoke.ts`), or a non-media path for bytes
    that only need to be binary. Unit tests of `prepareFiles` pass their own fake cleaner.

**Tests:**
- Units: token format and `uploadKeyOf` (a known secret gives a known id and hash; wrong lengths are null);
  `spaceStubById` with a foreign or malformed id; limits; file entry shapes; `editArtifact` request shapes.
- `space.test.ts`: create (caps at 500 and 2 GiB, purge of old rows and objects), find (wrong hash, used,
  expired), stored (idempotent), claim (each refusal and its reason; bound and unbound), use (rows and objects).
- `artifact.test.ts`: the manifest limits; `uploaded` counts toward the day and `rate_limited` past it, together with
  people's files; `agent_uploads` of another day is ignored.
- MCP: `kartka_upload` answers (shape, `UploadTarget` fields, `curl`, 15-minute `expiresAt`), refusals (bad sha256,
  size 0, over 25 MB, text over 2 MB, a `.heic` path, a duplicate path, 21 files, a `ref` of a stranger or a trashed
  artifact, the person's caps); publish with `upload`, with `keep`, with both, a new artifact from unbound uploads,
  every claim refusal, the version limits, a stale `base_version` (the upload stays usable), reuse after a commit
  (`invalid`); `kartka_edit` with only `files`, only `delete`, all three, deleting `index.html`; a fake
  `versionExtras` gets every text file and its extras land under the new `rev`; a fake `clean` sees inline media
  and its refusal is `unsupported_media`; a 25 MB uploaded file is copied, never read whole (spy on
  `arrayBuffer`, or the nearest equivalent).
- `up.test.ts` (workerd, `handleUp` called directly with a fake cleaner): 405, bad shapes, a foreign space id, 411,
  413, unknown, used and expired tokens (all the same 404), wrong length and wrong sha256 (400, then a good PUT
  works), a refusal (422), success, the same bytes again (200, same body, no new R2 write), other bytes (409);
  through `SELF`, only what does not depend on the cleaner: `GET /up/x` is 405 and a bad token is 404.
- `e2e-upload.test.ts`: MCP `kartka_upload` → PUT (`handleUp` with a fake cleaner) → `kartka_publish {path,
  upload}` → the file on u.kartka has the stored bytes; then `kartka_edit` adds a second upload and deletes a file.

### 11.3 Builder B: the media cleaner

**Owns:** `apps/core/src/media/**` (`index.ts` with its frozen types, and new sibling files) and
`apps/core/test/media/**`, including, if B wants a fast gate, a Node-only `apps/core/test/media/vitest.config.ts`.
Not: anything else.

**Does:**
- In `index.ts`, with exactly these signatures:
  ```ts
  export function cleanMedia(bytes: Uint8Array, type: string): CleanResult;   // satisfies MediaCleaner
  export function needsCleaning(head: Uint8Array, type: string): boolean;
  ```
  `needsCleaning` is true when `head` (the first 64 bytes or fewer) has the magic of a format in `MediaFormat`, or
  `type` is `image/*` other than `image/svg+xml`, or `video/*`.
- Detection by magic bytes, never by `type`; the rules of ARCHITECTURE 9.8 ("The media cleaner") and decision 56 for
  each format, the refusal codes of `CleanResult`. ISOBMFF brands: `avif`, `avis` → AVIF; `heic`, `heix`, `heim`,
  `heis`, `hevc`, `hevx`, `hevm`, `hevs`, and `mif1` or `msf1` without `avif` → HEIF (refused); `qt  ` → MOV; `3gp*`,
  `3g2*` → 3GP; `M4V `, `M4VH`, `M4VP` → M4V; other video brands (`isom`, `iso2`–`iso9`, `mp41`, `mp42`, `avc1`,
  `dash`) → MP4; `M4A `, `M4B `, `M4P ` → audio, passed unchanged.
- Pure TypeScript over `Uint8Array` and `DataView`: no Workers or Node APIs, no regular expressions over the bytes,
  no recursion without a depth bound, every length checked against the bounds before use. Linear time; at most one
  output copy. Never throws: any malformed input is `unparseable`.
- Deterministic and idempotent: `cleanMedia(cleanMedia(x).bytes)` gives the same bytes again.
- JPEG Orientation: read IFD0 of the original Exif (both byte orders); when tag 0x0112 is there, write a minimal
  APP1 (`Exif\0\0`, the same byte order, IFD0 with that one entry, no next IFD). An Exif that does not parse is
  dropped whole and no Orientation is written. Since Q83 (ARCHITECTURE 16 item 43), PNG and WebP keep it too, with
  the same minimal TIFF from `exif.ts`. PNG puts it in the first `eXIf`, before `IDAT`, with a new CRC. WebP puts
  it in the first `EXIF` chunk and keeps the VP8X EXIF flag; it accepts an `Exif\0\0` prefix and writes none.

**Tests** (`apps/core/test/media/**`). Fixtures are built in code, byte by byte, with GPS, camera make and model,
XMP, comments and orientation in each format: JPEG (both Exif byte orders, XMP, APP13, COM, ICC, Adobe APP14, MPF
with an appended second JPEG that has its own Exif), PNG (each dropped chunk, iCCP kept, APNG chunks kept), WebP
(VP8X with EXIF and XMP, flags after), GIF (comment and XMP extensions, NETSCAPE loop kept), AVIF (Exif and XMP items
blanked, `iloc` offsets still valid, file size unchanged), MP4 and MOV (`udta/©xyz`, `loci`, `©mak`, `©mod`, XMP,
`meta/keys`+`ilst` with `com.apple.quicktime.location.ISO6709`, `make`, `model`; 64-bit box sizes; `moov` at the
end; size unchanged), WebM (`Tags` to `Void`, size unchanged), and HEIC, TIFF and JPEG XL refusals. Each test checks
that the location and camera bytes are gone and that everything else is byte for byte the same. Every fixture
truncated at every length up to 512 bytes, and at random points after, gives a result and never throws, and never
`ok: true` with the GPS bytes still there. Text, PDF, audio and fonts pass unchanged. A 25 MB JPEG cleans in under
1 s.

### 11.4 Builder C: the image proxy

**Owns:** `scripts/configure.ts`, `kartka.config.example.json`, `apps/core/wrangler.template.jsonc`,
`apps/core/.dev.vars.example`, `apps/core/vitest.config.ts`, `apps/shell/vitest.config.ts`,
`apps/core/src/hosts.ts`, `apps/core/src/env.ts`, `apps/core/src/index.ts`, `apps/core/src/content.ts`,
`apps/core/src/mcp/viewer.ts`, `apps/core/src/images/**` except `types.ts`, `packages/proto/src/html.ts`, a new
`packages/proto/src/images.ts`, `packages/proto/package.json` (the `./images` export only),
`packages/proto/src/index.ts` (one `export * from "./images.ts"` line, if no name clashes), `apps/shell/src/rt.ts`,
a new `apps/shell/src/rt/images.ts`, the `chatSrcdoc` call in `apps/shell/src/shell/app.ts` (that line only),
`scripts/smoke/smoke.ts`; tests: `apps/core/test/content.test.ts`, `routing.test.ts`, `mcp-viewer.test.ts`, new
`apps/core/test/images-*.test.ts`, `apps/shell/test/worker/e2e.test.ts`, `apps/shell/test/scripts/configure.test.ts`,
`apps/shell/test/dom/**`. Not: `kartka.config.json` (the coordinator's, 11.5), anything of A or B.

**Does:**
1. **Config.** `hosts.images`: required, a host in the zone, different from the other three; `HOST.images` in
   `deploy.gen.ts`; the example gets `img.kartka.example.com`. kartka-core's template: a third custom-domain route
   `{{hosts.images}}` and `K_IMAGE` in `secrets.required` (and its comment); `.dev.vars.example` gets `K_IMAGE`.
   Both vitest configs: `K_IMAGE: "test-image-key-0123456789abcdefghijklm"` in `TEST_KEYS`; the shell config's
   `coreOutbound` answers the proxy's test fetches from fixtures (an image, an SVG, a redirect chain, a big body,
   a slow answer) and still fails loudly on anything else.
2. **Hosts and routing.** `ORIGIN.images` in `hosts.ts`; `imageKey(env: Env): string` in `env.ts` (`tokenKeys` keeps
   its shape); `index.ts` sends `HOST.images` to `handleImages(request, env, ctx)`.
3. **`packages/proto/src/images.ts`** (exported as `@kartka/proto/images`):
   ```ts
   export const IMAGE_MAP_ATTR = "data-kartka-img";
   export const IMAGE_URL_MAX = 2048;
   export type ImageMap = { o: string; u: readonly (readonly [url: string, mac: string])[] };
   // `${origin}/${mac}/${base64url(utf8(url))}`
   export function imageProxyUrl(origin: string, mac: string, url: string): string;
   export function parseImageProxyPath(pathname: string): { mac: string; url: string } | null;
   export function parseImageMap(json: string | null): ImageMap | null;
   ```
4. **`apps/core/src/images/`:**
   ```ts
   // sign.ts
   export async function imageMac(key: string, url: string): Promise<string>; // HMAC(key, "i|" + url), 22 chars
   export async function verifyImageMac(key: string, url: string, mac: string): Promise<boolean>;
   export async function imageKeyId(key: string): Promise<string>;                     // 8 hex chars, for cache keys
   // rules.ts
   export function proxyableUrl(raw: string): URL | null; // ARCHITECTURE 9.9 step 5 rules, own zone too
   // extract.ts
   export const IMAGE_LIST_NAME = "_img.json";
   export const IMAGE_LIST_MAX = 500;
   export function extractImageUrls(texts: readonly VersionText[]): string[];
   export const imageListExtras: VersionExtras;            // [] when no URL, else one `_img.json`
   export function parseImageList(body: string): string[] | null;
   // rewrite.ts
   export type SignedImages = ReadonlyMap<string, string>; // original URL -> proxy URL
   export function rewriteCss(css: string, signed: SignedImages): string;
   export function rewriteHtml(response: Response, signed: SignedImages): Response; // HTMLRewriter, 9.9 step 3
   // sniff.ts
   export function sniffRaster(head: Uint8Array): string | null;                       // MIME type or null
   // proxy.ts
   export async function handleImages(request: Request, env: Env, ctx: ExecutionContext): Promise<Response>;
   ```
5. **`content.ts`.** On an R2 read of HTML or CSS: read `_img.json` of the `rev`, sign, rewrite, and for HTML put the
   map on rt's `<script>` (`injectRuntime(html, map)`); cache keys and ETags gain the image key id (ARCHITECTURE
   3.4). `AGENT_HTML_CSP = agentCsp(ORIGIN, "link")` picks up the images origin through `ORIGIN`.
6. **`packages/proto/src/html.ts`.** `agentCsp(origins: { content: string; shell: string; images: string }, frame)`
   and `chatSrcdoc(html, base, origins: { content: string; shell: string; images: string })`: `img-src` gains
   `images`, nothing else changes. `apps/shell/src/shell/app.ts` passes `images: ORIGIN.images`.
7. **`mcp/viewer.ts`.** `resourceDomains` gains `ORIGIN.images`.
8. **rt.** `apps/shell/src/rt/images.ts`: `readImageMap(script: Element | null): ImageMap | null` and
   `installImageProxy(map: ImageMap): () => void`, the hooks of ARCHITECTURE 9.9 step 6. `rt.ts` reads
   `document.currentScript` and installs them before `startRuntime`, and removes the attribute.
9. **Smoke** (`scripts/smoke/smoke.ts`): the new CSP string; `https://<images host>/x` is 404; a published page with
   an outside image URL serves the proxy URL in its HTML.
10. **Fixture.** `apps/shell/test/worker/e2e.test.ts` uploads `PNG`, a 20-byte cut-off PNG; after integration the
    real cleaner refuses it. Replace it now with the valid 68-byte 1×1 PNG of `scripts/smoke/smoke.ts` (the test's
    other expectations follow its length).

**Tests:**
- `images-sign`: round trip, wrong key, a changed URL, length; `imageKeyId` stable.
- `images-rules`: every refused host form (IPv4 in decimal, octal and hex forms, IPv6, `localhost`, `a.localhost`,
  `.local`, `.internal`, `.arpa`, a single label, a port, user info, http, the own zone) and ordinary hosts.
- `images-extract`: plain, entity and escape spellings; `//host` in `url()` and `src`; dedupe and order;
  excluded extensions and font origins; the 500 and 256 KiB caps; `<a href>` URLs are listed but never rewritten.
- `images-rewrite`: each sink of step 3, `srcset` with descriptors, `style` attributes, `<style>` text, CSS files
  with `@import` and `@font-face` left alone, entities in attributes, nothing else touched (`<a>`, `<script>`
  text, `<link>`).
- `images-proxy` (outbound fetch stubbed): bad MAC 404, each rule 400, redirects (3 allowed, the 4th refused, a
  redirect to a refused host), timeout 504, non-200, SVG and HTML bodies 502, `Content-Length` over 25 MB, a
  stream that grows past 25 MB, a GIF and an AVIF served with the sniffed type, every reply header, the cache
  (second request no fetch), HEAD, 405.
- `content.test.ts`: the new policy string; a version with a list serves rewritten HTML and CSS and the map on
  rt's tag; a version without a list is unchanged; the cache key and ETag carry the image key id; `_img.json` is
  404 on u.kartka.
- `mcp-viewer.test.ts`, `e2e.test.ts`: `resourceDomains` and the written-out CSP with the images origin.
- `configure.test.ts`: the new key is required, in the zone and distinct.
- dom: rt hooks (each setter, `setAttribute`, `style` setters and `cssText`, `new Image()`, the observer for
  `innerHTML`), the map attribute removed, URLs not in the map untouched; `chatSrcdoc` CSP with the images origin.

### 11.5 Integration (coordinator, after the three builders)

Done 2026-12-22: ARCHITECTURE 16 item 40.

1. **Config.** Add `hosts.images` to `kartka.config.json` (the production value is the coordinator's and never goes
   into a tracked file). Then the real config builds again.
2. **Wire the seams** (11.1):
   - `apps/core/src/mcp/deps.ts`, `defaultDeps`: `clean: passThroughCleaner` → `clean: cleanMedia` (from
     `../media/index.ts`); `versionExtras: noVersionExtras` → `versionExtras: imageListExtras` (from
     `../images/extract.ts`).
   - `apps/shell/src/worker.ts`: `handleUp(request, env, refuseMediaCleaner)` → `handleUp(request, env,
     cleanMedia)` (from `@kartka/core/media`).
   - `apps/shell/src/worker/upload.ts` (people's uploads, ARCHITECTURE 9.5): after `readHead`, when
     `needsCleaning(head, type)`, read the rest of the body (exactly `Content-Length`, at most 25 MB), call
     `cleanMedia(bytes, type)`; a refusal answers 415 `{error: "invalid", reason}` with no DO write and no R2;
     else `recordFile` with the cleaned size and `put` the cleaned bytes. Other files keep the streaming path.
     Since 11.6, `ArtifactRPC.canUpload` answers first and the body waits for room in the hold budget.
   - Delete the three placeholders once nothing uses them.
   - `apps/shell/test/worker/worker.test.ts` (nobody's in the build): its `PNG` is a 16-byte cut-off PNG, which the
     real cleaner refuses; use the valid 68-byte one. Its `Content-Length` cases for `/api` (over 25 MB: 413; a
     body shorter or longer than the header: today's 400 and no row) must keep their answers on the buffered path.
   - `README.md` (nobody's in the build): the four hosts, `K_IMAGE`, the lifecycle rule, `kartka_upload` and the
     Duet allowed-domains step, in its own words.
3. **Tests.** A JPEG and an MP4 with GPS through `/up`, through `/api/<id>/files` and inline in `kartka_publish`:
   the stored bytes have no GPS and keep their orientation; a HEIC is refused on all three paths. A page with an
   outside `<img>`, a CSS background and a JS `img.src` end to end: `_img.json` written at publish, proxy URLs in
   the served HTML and CSS, the map on rt's tag, the proxy answering from a stubbed site, and the same in the chat
   `srcdoc`. `kartka_read` shows the original URLs.
4. **Budgets.** Measure tools/list and the guide again after C's CSP change and A's guide lines; `TOOLS_LIST_MAX`
   follows the measured size (at most 13,000 B), the guide stays under `GUIDE_DEFAULT_MAX`.
5. **Checks.** `pnpm -r typecheck`, `pnpm -r test`, `pnpm build` and `tsc --noEmit -p scripts/smoke/tsconfig.json`,
   with the real config and with `KARTKA_CONFIG=kartka.config.example.json`.
6. **Docs.** ARCHITECTURE 16 gets an item for the integration (what moved from this design, measured sizes);
   DEV 6 keeps the open checks.

### 11.6 Review fixes (2026-12-22)

The review after 11.5 changed these contracts. Where 11.1 to 11.5 say otherwise, this list holds (ARCHITECTURE 16,
item 41).

- **`ArtifactRPC.canUpload(caller, size)`.** The checks of `recordFile` (level `data`, revocation, trash, today's
  ceiling) without a write. The shell's `/api/<id>/files` calls it before it reads a photo or video whole;
  `recordFile` still runs after cleaning. kartka-core must therefore deploy before kartka-shell.
- **`SpaceRPC`.** `uploadsCreate` answers `rate_limited` with `retryAt` (when the oldest row frees).
  `uploadsClaim(ids, artifactId, now, nonce)` leases the uploads to the publish (`claim_nonce`, `claim_exp`,
  `UPLOAD_CLAIM_MS` = 5 minutes) in the step that checks them, refuses a live lease of another publish with
  `conflict`, and answers `not_found` for a `pending` row whose URL expired. `uploadsRelease(ids, nonce)` drops a
  publish's lease. Only `uploadsCreate` and `uploadsClaim` purge. `SPACE_MIGRATIONS[2]` adds the two columns.
- **`publish.ts`.** The rev is the lease nonce; a failure before the commit releases. Every put and copy carries
  `customMetadata.cleaned = "1"` (`CLEANED_META`); a kept object without it is read, cleaned and put, one at a time.
  `checkDataImages(path, text, clean)` refuses new text files (and `kartka_edit`'s `new` text) whose `data:image`
  photos the cleaner cannot check or would strip of more than text, a time stamp or a comment.
  A kept file gone because of a newer commit is `conflict`. `rate_limited` at commit carries `scope: "artifact"`.
- **Media cleaner.** PNG, WebP and GIF by allowlist; `cmov` refused; an unknown `ftyp` brand walked as MP4 unless
  the type is an image (the shell's `cleanAs` is gone); `MAX_UNITS` = 10,000 removed units, coalesced drops
  (`Pieces` in `bytes.ts`), at most 64 `ftyp` brands, ICO images cleaned once each, `iloc` skips other items'
  extents in one step.
- **Shell.** `hold.ts`: a per-isolate budget of 58 MB for bodies and cleaned copies on `/up` and `/api`; past a
  20 s wait, 503 with `Retry-After`.
- **Tools.** `kartka_edit`'s `files` accepts `keep` in its schema, so its "drop keep" answer is reachable. The
  `curl` line uses `--fail-with-body`. The image list puts image-like URLs first.

---

## 12. One Worker, two hosts: ownership after the move (2026-12-22)

Decisions Q90–Q98 (DECISIONS 58–65; ARCHITECTURE 16 item 45). One Worker in `apps/core` serves both hosts.
`apps/shell` holds only browser code, static files and the build. This section holds the current ownership; where
sections 0–11 name other paths, this section holds.

### 12.1 Where the old files went

| Before | Now |
|---|---|
| `apps/shell/src/worker.ts` (the kartka-shell Worker's router) | `apps/core/src/shell/router.ts` |
| `apps/shell/src/worker/{data-json,http,sniff,up,upload,ws}.ts` | `apps/core/src/shell/` (same names) |
| `apps/shell/src/worker/hold.ts` | `apps/core/src/hold.ts` (shared by uploads and MCP) |
| `apps/shell/test/worker/{worker,up,e2e,e2e-upload}.test.ts` | `apps/core/test/shell/` (same names) |
| the browser half of the old Worker tests (`parseLocation`, `socketProtocols`) | `apps/shell/test/dom/paths.test.ts` |
| the upload file-name helpers | `packages/proto/src/files.ts` |
| `apps/shell/wrangler.template.jsonc`, `apps/shell/_headers.template`, `apps/shell/.dev.vars.example`, `apps/shell/tsconfig.client.json`, `apps/shell/test/worker/{env.d.ts,tsconfig.json}` | deleted; `_headers` is written by `scripts/configure.ts` |

### 12.2 Modules and their files

| Module | Owned files | Tests |
|---|---|---|
| host gate | `apps/core/src/index.ts`, `apps/core/src/hosts.ts` | `apps/core/test/routing.test.ts` |
| shell routes | `apps/core/src/shell/**` (`router.ts`, `page.ts`, `ws.ts`, `upload.ts`, `up.ts`, `data-json.ts`, `http.ts`, `sniff.ts`) | `apps/core/test/shell/**` |
| share links | `apps/core/src/share-links.ts` (section 23) | `apps/core/test/share-links.test.ts` |
| hold budget | `apps/core/src/hold.ts` | `apps/core/test/mcp-hold.test.ts`, `apps/core/test/shell/worker.test.ts` |
| mcp | `apps/core/src/mcp.ts`, `access.ts`, `owner.ts`, `publish.ts`, `wellknown.ts`, `apps/core/src/mcp/**` | `mcp*.test.ts`, `owner-links.test.ts`, `upload-mcp.test.ts`, `wellknown.test.ts` |
| content and image proxy | `apps/core/src/content.ts`, `apps/core/src/images/**` | `content.test.ts`, `images-*.test.ts`, `compat.test.ts` |
| store, artifact-do, space | `apps/core/src/do/**` (`store.ts`, `artifact.ts`, `space.ts`, `schema.ts`) | `store.test.ts`, `artifact.test.ts`, `space.test.ts`, `schema.test.ts` |
| media cleaner | `apps/core/src/media/**` | `apps/core/test/media/**` |
| agent view | `apps/core/src/agent/**` (`detect.ts`, `extract.ts`, `render.ts`, `limit.ts`, `hint.ts`, `route.ts`, `feedback.ts`; section 13) | `apps/core/test/agent-*.test.ts` |
| browser shell, rt, viewer | `apps/shell/src/**` (with `src/shell.css`), `apps/shell/i18n/**`, `apps/shell/static/index.html` | `apps/shell/test/dom/**`, `apps/shell/test/scripts/locales.test.ts`, `sizes.test.ts` |
| build and config | `apps/shell/scripts/**`, `scripts/configure.ts`, the wrangler template | `apps/shell/test/scripts/**` |
| provision and release | `scripts/provision.ts`, `scripts/release.ts`, `scripts/cloudflare.ts`, `scripts/keys.ts` | `apps/shell/test/scripts/provision.test.ts`, `release.test.ts` (fakes in `cf-fake.ts`) |
| smoke and local dev | `scripts/smoke/**`, `scripts/dev-content.ts` | typecheck only |

### 12.3 Contracts that changed

- **`hosts.ts`.** `ORIGIN` has `shell` and `content` only. `MCP_URL` is `https://<domain>/mcp`; `openUrl(id)` is
  `https://<domain>/open/<id>`; `imageUrl(mac, url)` is `https://u.<domain>/img/<mac>/<b64>`. `aliasRole(host)`
  and `aliasHosts()` read the alias table; `isOpenUrl(url, id)` also accepts `/open/<id>` on an `mcp` alias;
  `setAliasesForTests(table)` is the test hook.
- **`deploy.gen.ts`.** Exports `WORKER`, `ZONE`, `HOST` (`shell`, `content`), `ALIASES`, `ACCESS` (`teamDomain`,
  `aud`), `R2_BUCKET`, `OPENS_DATASET` and `SHELL_HEADERS`. Code reads the hosts through `hosts.ts`.
- **`tokens.ts`.** Only `parseRef` changed: `/open/<id>` on the domain or on an `mcp` alias. Token formats and keys
  did not change; `apps/core/test/compat-fixtures.ts` holds tokens made by the code before the move.
- **proto.** `imageProxyUrl(origin, mac, url)` builds `<origin>/img/<mac>/<b64>` (`IMAGE_PROXY_PREFIX`);
  `parseImageProxyPath(path, legacy)` reads both shapes. `AgentOrigins` is `{content, shell}`: no images origin.
  `ImageMap.o` is the content origin.
- **`content.ts`.** `handleContentHost(request, env, ctx, legacyImages)` serves the content host and an `images`
  alias. `IMAGE_URL_FORM` (`"u1"`) is part of HTML and CSS cache keys and ETags.
- **`mcp.ts`.** `isMcpPath`, `handleMcpPath(request, env, ctx, host)` and `servesMcp(host)`. Large bodies take from
  the hold budget; `McpDeps.holdWaitMs` shortens the wait in tests.
- **`shell/page.ts`.** `serveShellPage` asks `ASSETS` for `/`; `serveAsset` serves one-segment paths; both set
  `SHELL_HEADERS`.

### 12.4 Rules after the move

- `apps/shell` is browser code. It must not import Workers types or `contracts.ts` (section 0, "Typed stubs").
- Only `shell/page.ts` asks `env.ASSETS`, and only the shell host reaches it.
- Every content-host reply, errors included, carries a sandbox CSP and `nosniff`. A new content route must keep it;
  `routing.test.ts` checks it for every route shape.
- Frozen, as in section 7: `contracts.ts`, `do/schema.ts`, `tokens.ts`, `hosts.ts`, `index.ts`, `internal.ts`,
  `env.ts`, `packages/proto/**`, the wrangler template, every `package.json`, `tsconfig*.json` and
  `vitest.config.ts`.

---

## 13. Agent view (2026-12-22)

Decisions Q99–Q105 (DECISIONS 66–70; ARCHITECTURE 6, 7, 8, 9.10, 10, 11 and 16 item 46). The spec stage wrote the
docs and the shared types in `contracts.ts`. The build stages implement the modules below. Sections 0 and 12.4 hold
where this section says nothing else. Item 48 (2026-12-23) changed `limit.ts` (`RollingLimit`), `feedback.ts`
(`viewAnswer`) and the `rate_limited` answer of `dataJson` and `agentView`; the text below shows them.

### 13.1 Done by the spec stage (frozen)

`apps/core/src/contracts.ts`, next to `DataJson`:

```ts
export const AGENT_VIEW_MAX_BYTES = 64 * 1024;
export const AGENT_VIEW_COUNTS_MAX = 100;
export const AGENT_VIEW_COUNT_ROWS_MAX = 10_000;
export type AgentViewOptions = { head?: true; after?: DocPath; noOpen?: true; country?: string | null };
export type AgentViewData = {
  seq: number;
  docs: (LiveDoc | DocStub)[];
  counts: Record<CollectionPath, number>;
  countsCut?: true;
  more?: true;
  after?: DocPath;
};
export type AgentView = {
  id: ArtifactId;
  title: string;
  version: number;
  rev: Revision;
  level: Level;
  person: string | null;
  updatedAt: number;
  data?: AgentViewData;
};
```

The artifact-do stage added the RPC method to `ArtifactRPC` and `counts` to the `Store` interface (13.3). The
integration stage added `noOpen`: the Worker sets it on every data page, so that only the first view logs an open
(ARCHITECTURE 9.10 step 7). Section 19 added `preview?: true` (only with `head`): the preview title's GET, which
counts in the preview budget of its link or member.

### 13.2 New files under `apps/core/src/agent/`

All are new. Only the Worker imports them; `apps/shell` never does. Each module is pure where it can be, and gets
its I/O as arguments, so that tests need no Workers runtime except for HTMLRewriter. `render.ts` imports only types
from `extract.ts`. `extract.ts` and `hint.ts` import the escape and table helpers from `render.ts`, so that the
extract's island budget counts the exact lines that the renderer prints.

**`agent/detect.ts`** (pure; ARCHITECTURE 9.10 step 1):

```ts
export type AgentChoice = "shell" | "title" | "markdown" | "plain";
/** Case-insensitive substrings, as of 2026-12-22. */
export const PREVIEW_BOT_TOKENS: readonly string[];
export const USER_FETCHER_TOKENS: readonly string[];
export const BROWSER_AGENT_TOKENS: readonly string[];
/** `Accept, User-Agent, Sec-Fetch-Mode, Sec-Fetch-Dest`: on every answer of `/<id>/<token>/`. */
export const AGENT_VARY: string;
/** Rule 2: the largest q of text/markdown or text/x-markdown is > 0 and ≥ the q of the most specific text/html match. */
export function prefersMarkdown(accept: string | null): boolean;
/** Rules 1–7 in order. Reads `view` from the query and four headers; no I/O. */
export function negotiate(url: URL, headers: Headers): AgentChoice;
```

**`agent/extract.ts`** (HTMLRewriter; 9.10 step 6):

```ts
export const EXTRACT_VERSION: number; // starts at 1; raise it with any change to the output
export const EXTRACT_LIMITS: {
  readonly inputBytes: number;       // 2 MiB
  readonly textChars: number;        // 7,000
  readonly lineChars: number;        // 1,000
  readonly notesChars: number;       // 2,000
  readonly islands: number;          // 8
  readonly islandBytes: number;      // 256 KiB
  readonly islandRows: number;       // 200
  readonly islandTableChars: number; // 7,000: island tables without state, headings and skip lines included
  readonly islandFields: number;     // 12
  readonly islandIds: number;        // 2,000: ids kept for merge, all islands together
  readonly fieldNameChars: number;   // 64
  readonly titleChars: number;       // 200
  readonly descriptionChars: number; // 300
};
export type IslandSkipReason = "bad_id" | "too_large" | "invalid_json" | "not_rows" | "too_many";
export type ExtractIsland = {
  id: string;           // matches [A-Za-z0-9_-]{1,64}
  fields: string[];     // escaped names, first-seen order, at most 12
  moreFields: string[]; // escaped names past the 12th
  keyed: boolean;       // every row, shown or not, has a unique id that is a string or a finite number
  ids: string[];        // raw row ids as strings for the kept rows; "" for a row without one
  allIds: string[];     // raw ids of all rows that match PATH_SEGMENT_RE, within islandIds
  partlyKnown: boolean; // allIds stopped at the islandIds cap
  rows: string[][];     // escaped cells (mdValue), in `fields` order, for the kept rows
  total: number;        // all rows of the island, kept or not
};
/** What the view needs. Every string except `ids` is already escaped for markdown. Cached as JSON. */
export type Extract = {
  v: number;            // EXTRACT_VERSION
  title: string;
  description: string;
  lines: string[];      // prefixed page lines, at most textChars in total
  lineTotal: number;    // all page lines, kept or not
  notes: string;
  islands: ExtractIsland[];
  skipped: { id: string; reason: IslandSkipReason }[];
};
/** Publish only, never cached: the view extract plus the inputs of the checks in ARCHITECTURE 7. */
export type PublishExtract = {
  view: Extract;
  rawLines: string[];            // page lines before escaping and prefixes, within textChars: content_duplicated reads them
  rawNotes: string;              // notes before any processing: the `{{` check reads it
  islandStrings: string[];       // distinct island string values of 8+ characters, whitespace collapsed, at most 500
  scriptLiterals: string[];      // prose literals of the inline scripts
  invalid: string[];             // ids of islands that JSON.parse refused
  badShape: string[];            // ids of islands skipped for bad_id, too_large, not_rows or too_many
  inlineMedia: boolean;          // a data: URL or a base64 run of 32 KB or more in an inline script
};
export function extractView(html: string | ReadableStream<Uint8Array>): Promise<Extract>;
export function extractForPublish(html: string): Promise<PublishExtract>;
/** Page lines plus island rows: the input of `content_dropped`. */
export function extractUnits(x: Extract): number;
/** `https://<shell host>/__extract/<id>/<rev>/<EXTRACT_VERSION>`; never a served path. */
export function extractCacheKey(id: ArtifactId, rev: Revision): string;
export type ExtractStore = {
  cache: Cache;                       // caches.default in the Worker
  bucket: R2Bucket;                   // env.BUCKET
  waitUntil(p: Promise<unknown>): void;
};
/** The cache entry; null on a miss or when its JSON is not an Extract of this version. */
export function readExtract(store: ExtractStore, id: ArtifactId, rev: Revision): Promise<Extract | null>;
/** 30 days: the key never goes stale, so only eviction or a new rev or EXTRACT_VERSION ends an entry. */
export const EXTRACT_TTL_S = 30 * 24 * 60 * 60;
/** Puts the entry with max-age=EXTRACT_TTL_S, through waitUntil. Never throws. */
export function writeExtract(store: ExtractStore, id: ArtifactId, rev: Revision, x: Extract): void;
/** Cache, else one R2 read of a/<id>/<rev>/index.html, extract and write. Null when R2 has no such object. */
export function loadExtract(store: ExtractStore, id: ArtifactId, rev: Revision): Promise<Extract | null>;
```

**`agent/render.ts`** (pure; 9.10 steps 4 and 5):

```ts
export const VIEW_MAX_CHARS = 20_000;
export const HEADER_MAX_CHARS = 1_000;
export const FOOTER_MAX_CHARS = 600;
export const FIRST_VIEW_TEXT_CHARS = 4_000;
export const VALUE_MAX_CHARS = 300;
export const TABLE_FIELDS_MAX = 12;
export const MERGED_FIELDS_MAX = 4;
export type ViewPart = "first" | "page" | "data";
/** Absolute URLs, built with hosts.ts `shellUrl(id, token)` from the validated segments only. */
export type ViewUrls = {
  share: string;    // …/<id>/<token>/
  view: string;     // …/index.md
  dataJson: string; // …/data.json
};
export type RenderInput = {
  part: ViewPart;
  view: AgentView;          // `data` is absent for "page"
  extract: Extract | null;  // null for "data", and when R2 had no index.html at view.rev ("page changed")
  after?: DocPath;          // the request's `after`, on a data page
  urls: ViewUrls;
  nonce: string;            // newNonce()
  now: number;              // ms, the "as of" time
};
/** One table cell: to text, controls out, line breaks as " ⏎ ", cut with "… (+N chars)", markdown-escaped. */
export function mdValue(v: unknown, max?: number): string;
/** A header value (title, person): controls out, whitespace collapsed, cut at `max`, escaped as mdValue. */
export function oneLine(s: string, max: number): string;
/** A field name in a header cell or a "more fields" line: mdValue with a cap of 64. */
export function fieldName(name: string): string;
/** 16 lowercase hex characters from crypto.getRandomValues. */
export function newNonce(): string;
export type MergeResult = {
  /** Per island id: the collections that merge into it, with their merged field names. */
  merged: Map<string, { collection: CollectionPath; fields: string[] }[]>;
  /** Per merged collection: its loaded documents whose id is in no allIds of its island (empty when partly known). */
  orphans: Map<CollectionPath, (LiveDoc | DocStub)[]>;
  /** Per merged collection: how many loaded documents belong to rows that the view does not show. */
  hidden: Map<CollectionPath, number>;
  /** Collections that merged into no island, in path order. */
  plain: CollectionPath[];
};
/** The merge-by-id rule of 9.10 step 5 over the loaded documents, with each island's allIds. */
export function mergeIslands(islands: readonly ExtractIsland[], data: AgentViewData): MergeResult;
/** True when `<collection>/<rowId>` lies inside the range this answer loaded: a missing row is "(no document)". */
export function isLoaded(path: DocPath, data: AgentViewData, after?: DocPath): boolean;
/** The page part inside the fence: page text (no first-view cut), notes, island tables without state. */
export function renderPagePart(x: Extract): string;
/** The whole answer, at most VIEW_MAX_CHARS. */
export function renderView(input: RenderInput): string;
// Helpers that extract.ts and hint.ts share:
export function cutText(s: string, n: number): string;           // first n UTF-16 units, never half a surrogate pair
export function escapeInline(s: string): string;                 // a backslash before \ ` | < > [ ] (notes, as mdValue)
export function stripControls(s: string): string;                // mdValue's control removal; a break becomes a space
export function tableRow(cells: readonly string[]): string;      // `| a | b |`
export function tableHead(columns: readonly string[]): [string, string];
export function rowIdCell(id: string, index: number): string;    // the escaped id, or `(row <n>)`
export function islandHeading(id: string, total: number, merged?: readonly string[]): string;
export function moreRowsLine(id: string, n: number): string;     // `(<n> more rows of <id> are not available as text)`
export function moreFieldsLine(names: readonly string[]): string; // `(more fields, not shown here: …)`, at most 600
export function skipLine(s: { id: string; reason: IslandSkipReason }): string; // `(island <id> is not shown: …)`
```

**`agent/limit.ts`** (9.10 step 10):

```ts
export const LINK_RATE_LIMIT = 60;    // must equal the template's simple.limit
export const LINK_RATE_PERIOD_S = 60; // must equal the template's simple.period
export const RETRY_AFTER_S = 60;
/** The budgets of one link or member (decisions 114 and 120, sections 19 and 21), each LINK_RATE_LIMIT per period. */
export type RateBudget = "read" | "follow" | "preview" | "links";
/** A link token or link subject, or an owner token or member subject. */
export type RateRoot = { kind: "link"; linkId: string } | { kind: "owner" | "member"; mid: string };
/**
 * The DO's key: `l:<linkId>`/`m:<mid>` (reads), `f:l:…`/`f:m:…` (follows), `p:l:…`/`p:m:…` (preview title),
 * `k:m:<mid>` (the share panel's link request on /open, in the binding only).
 */
export function budgetKey(root: RateRoot, budget?: RateBudget): string;
/** `<id>:` and budgetKey: `<id>:l:<linkId>`, `<id>:f:m:<mid>`, …. `budget` defaults to `read`. */
export function rateKey(id: ArtifactId, claims: PathClaims | RateRoot, budget?: RateBudget): string;
/** One slot of env.LINK_RATE in `budget`, the pre-filter (per machine). True: allowed. A binding error allows. */
export function takeSlot(env: Env, id: ArtifactId, claims: PathClaims | RateRoot, budget?: RateBudget): Promise<boolean>;
/**
 * The strict count (item 48): at most LINK_RATE_LIMIT calls per key in any LINK_RATE_PERIOD_S, a rolling window,
 * in memory only. ArtifactDO keeps one (`pathRate`); `dataJson` and `agentView` take the reads key (`l:<linkId>` or
 * `m:<mid>`) after their access checks, `agentView` with `{head: true, preview: true}` the preview key, and `vouch`
 * with `count` the follow key; a member caller takes none. Idle keys go when the map holds 1,024.
 */
export class RollingLimit {
  /** True: counted and allowed. False: over the limit; the call is not counted. */
  take(key: string, now: number): boolean;
}
```

**`agent/hint.ts`** (9.10 steps 8 and 9). Since decision 118 (section 21) no rewrite writes a URL: `HINT_VERSION`,
`agentsLine`, `hintEtag`, `assetIfNoneMatch` and `rewriteShell` are gone.

```ts
/** The preview title: controls out, whitespace collapsed, cut at 200. No markdown escaping (see titleShell). */
export function plainLine(s: string, max: number): string;
/**
 * The shell with the artifact title in <title> and meta[property="og:title"], for a preview bot. `no-store`, no ETag,
 * no Last-Modified, no Content-Length. setInnerContent escapes `& < >`; setAttribute escapes `"` but not `&`, so the
 * title's `&` becomes `&amp;` first. The agents line stays static.
 */
export function titleShell(res: Response, title: string): Response;
/** An owner page (decision 118): the shell without p.agents, with the same headers as titleShell. */
export function ownerShell(res: Response): Response;
```

**`agent/route.ts`** (9.10 steps 2, 3, 8 and 9):

```ts
/** The text-view profile of ARCHITECTURE 10.1, without Content-Type and Vary. */
export const TEXT_VIEW_HEADERS: Readonly<Record<string, string>>;
/** `text/markdown; charset=utf-8` when prefersMarkdown(Accept), else `text/plain; charset=utf-8`. */
export function textViewType(headers: Headers): string;
export type IndexMdQuery = { part: ViewPart; after?: DocPath };
/** `part` (page|data) and `after` at most once each; `after` a document path and not with part=page. Null: 400. */
export function parseIndexMdQuery(params: URLSearchParams): IndexMdQuery | null;
/** GET or HEAD of `/<id>/<token>/`: negotiate, then the shell with the agents line, the title, or the view. */
export function handleShareUrl(request: Request, env: Env, ctx: ExecutionContext, id: string, token: string): Promise<Response>;
/** GET or HEAD of `/<id>/<token>/index.md`. */
export function handleIndexMd(request: Request, env: Env, ctx: ExecutionContext, id: string, token: string): Promise<Response>;
/** `Accept`: the Vary of index.md. The router's catch-all 500 uses it with TEXT_VIEW_HEADERS. */
export const INDEX_MD_VARY: string;
```

**`agent/feedback.ts`** (ARCHITECTURE 7, "Agent view feedback"):

```ts
export type AgentWarningCode =
  | "island_invalid" | "island_shape" | "island_ids" | "content_in_script" | "content_duplicated"
  | "content_dropped" | "orphan_state" | "no_description" | "inline_media";
export type AgentWarning = { code: AgentWarningCode; where?: string; fix: string };
/** `changed`: the previous extract is unknown, or the page part's length moved by VIEW_CHANGED_SHARE or more. */
export type AgentViewFeedback = { chars: number; warnings: AgentWarning[]; preview: string; changed: boolean };
/** What the answer carries: each key only when it applies (ARCHITECTURE 7). */
export type AgentViewField = { chars?: number; warnings?: AgentWarning[]; preview?: string };
/** Fixed sentences, each at most 140 bytes. */
export const AGENT_FIX: Readonly<Record<AgentWarningCode, string>>;
export const AGENT_WARNINGS_MAX = 6;
export const PREVIEW_MAX_CHARS = 300;
export const VIEW_CHANGED_SHARE = 0.2;
/** "Notes are not a template: remove {{ from the data-k-notes block." or null. */
export function notesTemplateError(x: PublishExtract): string | null;
/** Every check except orphan_state. `prev` is the previous version's extract when known. */
export function feedback(next: PublishExtract, prev: Extract | null): AgentViewFeedback;
/** The orphan_state trigger. */
export function needsOrphanCheck(created: boolean, next: Extract, prev: Extract | null): boolean;
/** The orphan_state rule over the first data page; null when there is no orphan. */
export function orphanWarning(next: Extract, prev: Extract | null, data: AgentViewData): AgentWarning | null;
/** True when `code` would stay among the first AGENT_WARNINGS_MAX; else its check is not worth a DO request. */
export function hasRoom(fb: AgentViewFeedback, code: AgentWarningCode): boolean;
/** Adds a warning in table order and keeps at most AGENT_WARNINGS_MAX. */
export function withWarning(fb: AgentViewFeedback, w: AgentWarning): AgentViewFeedback;
/** warnings if any; preview when `changed` (a create too); chars with content_in_script or content_dropped. Else undefined. */
export function viewAnswer(fb: AgentViewFeedback): AgentViewField | undefined;
/** The seam that publish.ts takes through McpDeps; tests pass fakes. */
export type AgentFeedbackDeps = {
  extract(html: string): Promise<PublishExtract>;
  readCached(id: ArtifactId, rev: Revision): Promise<Extract | null>;
  writeCached(id: ArtifactId, rev: Revision, x: Extract): void;
};
```

### 13.3 Changes outside `agent/`

Each change names its module (12.2). Frozen files change only in the stage that owns them.

| File | Module | Change |
|---|---|---|
| `apps/core/src/contracts.ts` | frozen | `ArtifactRPC` gains `agentView(caller: LinkClaims \| OwnerClaims \| MemberCaller, opts?: AgentViewOptions): Promise<Ok<{ body: AgentView }> \| Denied \| Invalid \| Err<"rate_limited">>`; `dataJson` gains `Err<"rate_limited">` too (item 48). `OpenVia` gains `"agent"`. |
| `apps/core/src/do/artifact.ts` | artifact-do | Implements `agentView` (9.10 step 7): checks as `dataJson`, plus `MemberCaller`; `head`; one `Store.page(null, {maxBytes: AGENT_VIEW_MAX_BYTES, cursor?})`; the counts pass (none for a member: empty `counts`); `logOpen(…, "agent", …)` only for link and owner tokens without `head`, `after` and `noOpen`. Item 48: `readAccess`, shared by `dataJson` and `agentView`, takes one call of the `RollingLimit` after the access checks and answers `rate_limited` past it. Section 19: `readAccess` takes a budget (`read` or `preview`); `agentView` with `{head: true, preview: true}` counts in the preview budget; `preview` without `head`, or with an `invalid` shape (`after`, a bad `noOpen`), is `invalid` and counts as a read. |
| `apps/core/src/do/store.ts` | store | `counts(maxRows: number, maxCollections: number): { counts: Record<CollectionPath, number>; cut: boolean }`: one key-only pass over live documents in path order. Tombstones count toward `maxRows`, so the pass reads at most `maxRows + 1` rows. No schema change. |
| `apps/core/src/mcp/opens.ts` | mcp | `OPEN_VIAS` gains `agent: true` (it must match `OpenVia`). `link_log` shows it. |
| `apps/core/src/tokens.ts` | frozen | `parseRef` also accepts `/<id>/<token>/index.md` on the shell host, as the same `Ref`. Token formats do not change. |
| `apps/core/wrangler.template.jsonc` | frozen | `"ratelimits": [{ "name": "LINK_RATE", "namespace_id": "1001", "simple": { "limit": 60, "period": 60 } }]`. `wrangler types` then gives `Env.LINK_RATE: RateLimit`. |
| `apps/core/src/shell/router.ts` | shell routes | `/<id>/<token>/index.md` → `handleIndexMd`; `isShellPage` → `handleShareUrl` for GET and HEAD (405 as before for others). The catch-all 500 keeps its headers; on the agent routes it adds the text-view profile. |
| `apps/core/src/shell/page.ts` | shell routes | New `serveShellIndex(request: Request, env: Env, ifNoneMatch: string \| null): Promise<Response>`: ASSETS `/` with only that `If-None-Match` (no `If-Modified-Since`, no `Range`), with the shell headers. `serveShellPage` stays for other callers. |
| `apps/core/src/shell/data-json.ts` | shell routes | `takeSlot` after `verifyPathToken`; over the limit, or `rate_limited` from the DO: 429 `{"error": "rate_limited"}` with `Retry-After: 60`. |
| `apps/core/src/publish.ts`, `mcp/tools.ts`, `mcp/deps.ts` | mcp | `McpDeps.agentFeedback: AgentFeedbackDeps`. Publish and edit run `extractForPublish` on a new or changed `index.html` during validation, refuse `notesTemplateError`, get `prev` (`readCached` of the previous `rev`, else the base text on `kartka_edit` with `edits`), and after the commit call `writeCached`, `feedback`, and under `needsOrphanCheck` one `agentView` as the member. The answer gains `agent_view`. Tool descriptions do not change. |
| `apps/core/src/mcp/guide.ts` | mcp | The base gains the rules of ARCHITECTURE 6, "Pages that agents can read", in at most 600 bytes. The `tools` topic names the `agent_view` codes, says when each key comes, and names the outline of `kartka_read {ref}` (item 48). |
| `apps/shell/static/index.html` | browser shell | `<meta property="og:title" content="kartka">` in the head; the agents line text becomes "For agents: add index.md to this address for a text view, or data.json for the data as JSON". |
| `scripts/smoke/smoke.ts` | smoke | Check 4 fetches the link with `?view=app` (Node's fetch has the user agent `node` and sends `Sec-Fetch-Mode: cors` even when told `navigate`, so the bare link gives the text view) and expects the agents line with `index.md`. New checks: a browser user agent without the navigate pair gets the shell; the bare link gives `text/plain` with the text-view profile and `Vary`; `Accept: text/markdown` gives `text/markdown`, and a `Claude-User` agent `text/plain`; `index.md`, `?part=page` and `?part=data` give 200, and `?part=nope` 400; a preview bot gets `<title>` and `og:title` with `no-store`; after `link_revoke` the link and `index.md` give 410 (404 "Not found." since decision 119, section 22), and the bot gets the plain shell. |
| `scripts/release.ts` | provision and release | No change: its quick check fetches `/`, which is not negotiated. |

**Tests that change.**
- `apps/core/test/routing.test.ts`: a link page no longer equals `/` byte for byte, because the agents line differs.
  It must equal `/` with the static line swapped for `agentsLine` of that link (since decision 118 it equals `/`
  again: the line is static, section 21). Fetches of link pages that expect
  the shell send `Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document`; `SELF.fetch` sends no user agent, which
  gives the text view. `index.md` joins the route shapes, and one test covers negotiation.
- `apps/core/test/tokens.test.ts`: `parseRef` takes `…/index.md`, with and without a query.
- `apps/core/test/artifact.test.ts` and `store.test.ts`: `agentView` and `counts` (13.3).
- `apps/core/test/mcp-tools.test.ts`, `mcp-units.test.ts`, `mcp-budget.test.ts` and `mcp-helpers.ts`: `agent_view`,
  the guide rules and the size bound.
- No change: `apps/core/test/shell/worker.test.ts` and `e2e.test.ts` fetch no link page, so their `FakeStub` needs
  no `agentView`. `apps/shell/test/dom/shell.test.ts` writes its own agents line (`a`) into its fixture.

**New tests** (each module owns its own). `agent-fixtures.ts` holds the synthetic pages, URLs and data builders
that the extract and render tests share. `agent-limit.test.ts` covers `limit.ts`, the 429 of `data.json`, and the
strict count (`RollingLimit`, and through `ArtifactDO` and the Worker: the shared count, a member not counted, the
rolling window, a revoked link still refused (410, now 404 `not_found`, section 22), a reset after the DO leaves
memory). Section 19 adds the three budgets.
- `agent-detect.test.ts`: every rule; the request headers of Claude Code, claude.ai, ChatGPT, Gemini and Node;
  `GoogleAgent-URLContext` against `Google-Agent`; `Accept` q edge cases (`text/markdown;q=0`, `*/*` only, a bad
  q, `text/*;q=0.9` against `text/markdown;q=0.9`).
- `agent-extract.test.ts`: the line rules and their examples; skipped elements; entities; island reasons; the
  caps; notes escaping; the cache key; `loadExtract` with a fake cache and bucket (hit, miss, no object).
- `agent-render.test.ts`: `mdValue` on every escape; field names with `|` and line breaks; the fence (a nonce of
  16 hex; notes lines with `#`, `-----`, `   #` and a setext `===` escaped); merge by id (keyed over all rows, half
  rule, one island only, stubs, `(no document)` against `(not loaded)` across a cut, documents of rows not shown,
  partly known islands, orphans); every cut line; the 20,000 cap on a 2 MB page with 64 KiB of data.
- `agent-route.test.ts`: statuses (404 bad token on `index.md`, shell on the share URL; 410, which a person's link
  now hears as 404, section 22; 429 with `Retry-After`; 502; 400 query); the text-view profile on every answer; the
  content type by `Accept`; `Vary`; HEAD; the agents line (static since section 21); the ETag and a 304; the title answer `no-store` with an escaped title (`<`, `"`,
  `&`) and no backslashes.
- `agent-feedback.test.ts`: each code's rule at its threshold; `{{` refusal; the trigger; `viewAnswer` (which keys
  come, `chars` with its two codes, the 20 % rule, an unknown previous extract as a change); the size bound of
  `agent_view` (2,201 B measured with 300 three-byte characters and 6 warnings, so at most 2,272 B: that plus
  71 B; a real page with a bad island id of three-byte characters stays under the worst case). After the merge
  with section 15 two link codes are among the six longest: 2,217 B, so 2,288 B.
- `mcp-budget.test.ts`: a publish with a 300-character non-ASCII preview and 6 warnings stays under the answer cap
  (24 KiB since decision 78). 14.2 gives the caps measured after the merge with section 14 and after item 48.

### 13.4 Rules for the agent view

- Never put page or data text into `text/html` on the shell host, except the title through `titleShell`. Never put
  a token or a token URL into it either (decision 118).
- Build every URL from `shellUrl(id, token)` and the validated segments; never from `Host` or page text.
- Key the extract cache by id, `rev` and `EXTRACT_VERSION` only.
- No DO schema change, no new R2 object, no change to `rt.js` or the token formats.
- One DO request per text view and per GET of a preview title; none for the agents line or a preview bot's HEAD.
- One extract format: the outline of `kartka_read` reads the same cached extract as the text view; never parse
  the HTML a second way.
- The strict count lives only in `ArtifactDO` memory; no row and no extra request for it.

---

## 14. MCP protocol optimisation (Q106–Q109, 2026-12-22)

DECISIONS 71–86; ARCHITECTURE 7.1 (the exact inputs and answers) and 16 items 47 and 48 (the outline and the
minimal `agent_view` of decision 86, built 2026-12-23). The ownership of section 12.2 holds. No Durable Object
schema change, no migration, no new secret. Token formats, `rt.js`, `data.json`, the WebSocket protocol and the
viewer do not change: `compat.test.ts` and the shell tests stay green as they are.

### 14.1 Files that change

| File | Change |
|---|---|
| `apps/core/src/mcp/tools.ts` | 18 tools (`kartka_trash`, `member`); the new inputs and answers of 7.1; the exact descriptions and server instructions; `kartka_read` with only `ref` answers the outline from `loadExtract` (item 48); `lean()` also drops `propertyNames: {type: "string"}` and an empty `additionalProperties: {}`; the JSON Schemas built once per isolate; `cacheHints` and `capabilities` (`listChanged: false`) in the `McpServer` options; `iso()` with whole seconds |
| `apps/core/src/mcp/read.ts` (new) | `elide(text)`, `ELISION_MARKER_RE` (the bracket part), `findSnippets(text, find, around, budget)`, `decodeText`, the versioned Cache API key and `readCached`/`primeRead`; `FIND_NONE`, the body of a `find` answer with no match; pure functions, unit-tested. Item 48 adds `outlineText(x: Extract \| null): string` (the body of the `kartka_read {ref}` outline, ARCHITECTURE 7.1) with `OUTLINE_HINT`, `OUTLINE_MISSING` and its caps; it uses `cutText`, `mdValue` and `skipLine` of `agent/render.ts` |
| `apps/core/src/mcp/result.ts` | `MCP_RESULT_MAX_BYTES` = 24 KiB; `ERROR_HINTS` with the next step, added only to an error without a `reason` (7.1) |
| `apps/core/src/mcp/opens.ts` | the summary query (`GROUP BY`, `SUM(_sample_interval)`) as `summary(...)` next to `list(...)`; `opensSummaryQuery`, `rowToGroup` (a count as a number or a 64-bit string), `summarize` (the fold, pure) and `OPENS_GROUPS_MAX` (2,000) |
| `apps/core/src/mcp/guide.ts` | a shorter base, the new topic `limits` (`GUIDE_TOPICS`), the `tools` and `data` topics for the new shapes |
| `apps/core/src/mcp/deps.ts` | `McpDeps.cache: Cache` (`caches.default` in production) for the read cache |
| `apps/core/src/publish.ts` | the elision marker guard on `files[].text`, base64 and uploaded text files and `edits[]`; a next step in each `not_found` reason; after a commit, `primeRead` for each inline text file; `uploadsUse` through `deps.defer`; `agent_view` through `viewAnswer` (item 48) |
| `apps/core/src/access.ts` | `createRemoteJWKSet(url, {cacheMaxAge: 12 h})` |
| `apps/core/src/do/artifact.ts` | the `dataCollections(caller)` RPC; one ordered `Space` chain handed to `ctx.waitUntil` for create, commit, trash, restore, `addMember` and `removeMember`; a failed batch runs once more |
| `apps/core/src/do/store.ts` | `Store.counts(maxRows, maxCollections)`, copied verbatim from the agent view work (same signature); the merge kept one copy |
| `apps/core/src/contracts.ts` | the `dataCollections` type on `ArtifactStub`: `Promise<Ok<{collections: Record<CollectionPath, number>; cut: boolean; seq: number}> \| Denied>`; `OpenGroup` and `OpensReader.summary(artifactId, opts)`; the comment that names `kartka_restore` |

Not changed: `LiveDoc`, `Store.page`, `data.json`, `sub`, `rt.js`, `packages/proto/**`, the viewer, `do/schema.ts`,
`do/space.ts`, `tokens.ts`, `hosts.ts`.

### 14.2 Tests that change

- `mcp-budget.test.ts`: the tool list cap is the new measured size plus the same 71 B headroom: 12,763 B measured
  after item 48, so 12,834 B. A second cap holds what the model reads (`TOOLS_VISIBLE_MAX`): name, description and
  input schema of the 17 tools whose `_meta.ui.visibility` has `model`, 8,504 B measured, so 8,575 B (after the merge
  with section 15: 12,842 B and 8,583 B, and the guide base 6,508 B; 15.6). A change that drops
  client-only fields (title, annotations, `_meta`) can no longer hide new description bytes under the wire cap. The guide
  base cap is 6 KiB: 6,073 B measured after the merge (5,114 B, plus the agent view rules of 959 B, item 46), plus
  71 B; 6,075 B after item 48. The 20-link publish (a 200-character title and the `agent_view` fixture of 1,820 B) has its own cap,
  `PUBLISH_MAX`: 7,876 B measured after item 48, so 7,947 B. The server instructions are capped at 400 B (343 B measured); every guide topic at one answer. `data_query` requires
  only `ref`; its property order stays `ref, collection, where, orderBy, limit, since, cursor`. The 100-file case checks
  the 24 KiB cap on the publish answer (no file list now), the outline header (8 KiB of files, `files_more`; no
  text piece repeats the list), the outline of the same version with a body at its cap (18,839 B) and a missing path. Add the worst cases of 7.1: 20 links in a publish, `member` with 20 long emails, the `limits`
  topic.
- `mcp-tools.test.ts`, `mcp.test.ts`, `mcp-units.test.ts`, `mcp-viewer.test.ts`, `upload-mcp.test.ts` and
  `shell/e2e.test.ts`: the new tool names and answer shapes. Item 48: a raw read passes `path`; the outline (its
  exact body against `outlineText`, the cache hit, each input that gives raw text, a link's `level`, a gone R2
  object, `around` alone, outline text as a `find` with `FIND_NONE`); `agent_view` on a create, a large change, a
  small edit and a replace after a cache miss. New cases: elision and the marker guard, `find`,
  `known_version`, the collections overview, the `link_log` summary (with sampled rows) and `events: true`,
  `links` in a publish (a failed link next to a successful publish), `limit` or `cursor` without `events`, and
  `where` without `collection`. Review fixes: `links: []` publishes without links; the marker with `...` or no
  ellipsis, in base64 and in an uploaded text file; `known_version` with `find` or `offset`; the read cache filled by
  a publish and `raw: true` cached apart; `ops[i].path` and an `update` of a missing document in `data_write`; the
  `not_found` reason of `link_revoke`; `restore` once the purge started; reasons without the generic hint.
- `mcp.test.ts`: `server/discover` lists 2026-07-28 and `listChanged: false`; `tools/list`, `resources/list` and
  `resources/read` on a modern request carry the cache hint; a 2025-era `tools/list` gets the same tools without it.
- `artifact.test.ts`: a batch with a failed `Space` call runs once more, in order. `Space` checks after create,
  commit, trash, restore and members first wait for the
  background chain: the DO's `spaceChain` field, awaited through `runInDurableObject` (an instance field, so not
  an RPC method). `mcp-helpers.ts` has the same as `spaceSynced(id)`, and `revOf(id)` reads the rev that answers no
  longer carry. New order case: a `removeMember` right after a commit never leaves a row.
- `store.test.ts`: `Store.counts`, the same cases as the agent view work; the merge kept one copy.

### 14.3 Files outside the build that name the old tools or 40 KB

`README.md` (the tool table and "One tool answer | 40 KB"), `scripts/smoke/smoke.ts` (`kartka_delete`,
`member_add`, `member_remove`), `apps/core/src/contracts.ts` (a comment). The build stage updates them. After the
merge with section 13, `smoke.ts` also makes its share link in the publish call (`links`), makes a second link with
`link_create`, and checks `agent_view` and that no answer carries `rev`, `files` or `active`. After item 48 it
checks the minimal `agent_view` (a preview and one warning on the create, the warning alone on a small edit), reads
the raw text with `path`, and checks the outline of `kartka_read {ref}`.

### 14.4 Release

After the deploy, reconnect the connector in claude.ai and start new Claude Code sessions: the server keeps no
aliases for `kartka_delete`, `kartka_restore`, `member_add` and `member_remove` (`docs/DEV.md`, 5).

---

## 15. Links between cards: follow access (2026-12-23)

Decisions Q113–Q114 (DECISIONS 87–88; ARCHITECTURE 4.2, 4.5, 4.11, 5.2, 5.4, 6, 7, 8, 9.10, 9.11, 10.2, 11 and 16
item 49). The spec stage wrote the docs and the shared types. The build stages implemented the modules below.
Sections 0 and 12.4 hold where this section says nothing else. `apps/shell` does not change in this branch: the
shell's navigation between cards is a later stage. The branch was built on section 13 and merged after section 14:
15.6 lists what the merge changed.

### 15.1 Done by the spec stage (frozen)

`apps/core/src/contracts.ts`, in a new block before `ArtifactRPC`:

```ts
export const LINKS_MAX = 100;
export const LINKS_SHOWN_MAX = 20;
export const LINK_CHECKS_MAX = 10;
export const FOLLOW_CUT_MS = 60_000;
export const FOLLOW_RECHECK_MS = 12 * 60 * 60 * 1000;
export const FOLLOW_TOKEN_MAX = 57;
export const FOLLOW_CLAIMS_MAX = 4096;
export const FOLLOW_FANOUT_CONCURRENCY = 10;
export type Reach = "view" | "data";
export type FollowRootTag = `l:${string}` | `m:${string}`;
export type Vouch = {
  root: "link" | "member";
  rootId: LinkId | MemberId;
  level: Level;
  person: string;
  publisher: string;      // the edge's voucher (the member of A who added it): B checks that it is a member of B
  member: string | null;  // owner root: the token's member (owner level when a member of B); link root: null
  until: number | null;   // link root: expires_at (ms); owner root: null
};
export type FollowClaims = { kind: "follow"; from: ArtifactId } & Vouch;
export type FollowCut = { from: ArtifactId; root?: FollowRootTag; mode: "cut" | "recheck" };
```

Optional fields, so that the tree type-checks before the build: `CreateInput.links?`, `CreateInput.reach?`,
`CommitInput.links?`, `CommitInput.reach?`, `AgentView.links?` and `OpenEvent.from?`. An absent `links` means an
empty list, never "keep", so edges never outlive their version; only an absent `reach` keeps the stored value. The
build keeps both fields optional: `publish.ts` always sends `links`, and the DO reads an absent `links` as an empty
list, so a caller that forgets it fails closed. (Required fields would change every test call of `create` and
`commitVersion`, which the parallel branches also edit.)

`packages/proto/src/ws.ts`: `WS_CLOSE.recheck = 4001`. The shell already reconnects on every code except 4000, so
it needs no change.

### 15.2 Types and methods that the build stages added

These change shared types whose users must change in the same step, so the spec did not add them (the typecheck
would fail). Each row names the stage that added it.

| Where | Change | Stage |
|---|---|---|
| `ArtifactRPC` | `vouch(root: PathClaims, to: ArtifactId, opts?: { count?: true }): Promise<Ok<{ vouch: Vouch }> \| Err<"not_found"> \| Err<"rate_limited">>` (`opts` and `rate_limited`: the merge, 15.6; `count` takes the follow budget since section 19) | artifact-do |
| `ArtifactRPC` | `followCut(cut: FollowCut): Promise<void>` | artifact-do |
| `ArtifactRPC` | `dataJson(caller: LinkClaims \| OwnerClaims \| FollowClaims, …)`; `agentView(caller: LinkClaims \| OwnerClaims \| MemberCaller \| FollowClaims, …)`; both also answer `Err<"rate_limited">` since section 14 | artifact-do |
| `Caller` | `SocketClaims \| MemberCaller \| FollowClaims`, so `canUpload`, `recordFile` and `forgetFile` take it | artifact-do |
| `Subject` | `\| { kind: "follow"; from: ArtifactId; root: "link" \| "member"; rootId: string; person: string; level: Level; mid: MemberId; by: string }`: `mid` is B's member row that carried the access, `by` what `docs.by` gets | artifact-do |
| `ArtifactMeta` | `reach: Reach \| null`. Never spread `ArtifactMeta` into an MCP answer. | artifact-do |
| `ArtifactRPC` | `commitVersion` answers `Ok<{ meta; previousRev; vouched: ArtifactId[] }>`: the new version's edges whose voucher is the caller (4.11 item 3), ids only, for the link checks | review fix |
| `OPENS_LAYOUT` | `blobs: [..., "country", "from"]`; `artifact.test.ts` pins the new order | artifact-do |
| `tokens.ts` | `TokenShape` gains `"follow"`; `Ref` gains `{ kind: "follow"; id: ArtifactId; from: ArtifactId; token: string; root: string; tokenKind: "link" \| "owner" }` (`token` is the whole `<A>~<root>`) | frozen (spec owner), done in the tokens step of the build |

### 15.3 Files and signatures

**`apps/core/src/links.ts`** (new, pure, browser-safe: the shell's later stage imports it as it imports `tokens.ts`):

```ts
/** A whole `kartka:` link: the href as written, trimmed (ARCHITECTURE 4.11 item 1). */
export const KARTKA_LINK_RE: RegExp; // /^kartka:([a-z0-9]{12})(?:#([A-Za-z0-9_-]{1,64}))?$/
/** The edge scan over text files; global. */
export const KARTKA_LINK_SCAN_RE: RegExp; // /(?<![A-Za-z0-9_.+-])kartka:([a-z0-9]{12})(?![A-Za-z0-9_-])/g
export function parseKartkaLink(href: string): { id: ArtifactId; row: string | null } | null;
/** index.html first, then the given order; each id once; without `self`; at most LINKS_MAX. */
export function scanLinks(texts: readonly VersionText[], self: ArtifactId): ArtifactId[];
/** The content of a `kartka-reach` meta: "view" | "data" after trim and lower case, else null. */
export function reachOf(content: string | null): Reach | null;
/** The URL of target `to` for a viewer who holds `rootToken` of card `from`: B's follow URL, or A's own URL when to === from. */
export function followUrl(to: ArtifactId, from: ArtifactId, rootToken: string): string;
```

**`apps/core/src/tokens.ts`** (frozen file; the tokens step):

```ts
export const FOLLOW_SEP = "~";
/** `<A>~<root>`: the grammar of 4.11 item 4 only (no MAC). Null for anything else, nested tokens included. */
export function splitFollowToken(token: string): { from: ArtifactId; root: string; rootKind: "link" | "owner" } | null;
/** The grammar, from !== b, then verifyPathToken(kLink, from, root, nowSec). */
export async function verifyFollowToken(
  kLink: string,
  b: ArtifactId,
  token: string,
  nowSec?: number,
): Promise<{ from: ArtifactId; root: PathClaims } | null>;
```

`tokenShape` returns `"follow"` when `splitFollowToken` succeeds; `isPathTokenShape` accepts `"link" | "owner" |
"follow"`; `verifyPathToken` and `verifySocketToken` keep returning null for `"follow"`. `parseRef` returns the
`follow` kind for `/<B>/<A>~<root>/`, `…/data.json` and `…/index.md` on the shell host.

**`apps/core/src/shell/follow.ts`** (new, shell routes):

```ts
export type FollowFailure = "bad" | "rate_limited" | "refused" | "unavailable";
export type FollowRoot = { ok: true; from: ArtifactId; root: PathClaims } | { ok: false; why: "bad" | "rate_limited" };
export type FollowResult =
  | { ok: true; from: ArtifactId; root: PathClaims; claims: FollowClaims }
  | { ok: false; why: FollowFailure };
/** The token holds `~`: the route takes the follow branch (a bad grammar then answers "bad"). */
export function isFollowToken(token: string): boolean;
/** Steps 1–3: grammar, A !== b, HMAC of the root for A, then one follow slot of A's link when `slot` (19). No DO. */
export async function followRoot(env: Env, b: ArtifactId, token: string, opts: { slot: boolean }): Promise<FollowRoot>;
/**
 * Step 4: A's vouch, and the FollowClaims built from its answer. "unavailable": A's DO threw (502). `count` (the
 * routes that took a slot in step 3): A's strict count takes one call in the follow budget too; past it,
 * "rate_limited" (the merge, 15.6; section 19).
 */
export async function vouchFollow(env: Env, b: ArtifactId, r: { from: ArtifactId; root: PathClaims }, count: boolean): Promise<FollowResult>;
/**
 * followRoot, then vouchFollow. "bad": answer as a bad token of the route. "refused": the same answer for every
 * reason.
 */
export async function followAccess(env: Env, b: ArtifactId, token: string, opts: { slot: boolean }): Promise<FollowResult>;
/**
 * /ws refused by A, or a bad link, owner or follow token (decision 119): a WebSocketPair that the Worker accepts,
 * `bye <reason>`, close 4000, with the kartka.v1 header. Renamed from refusedFollowSocket (section 22).
 */
export function refusedSocket(reason?: ByeReason /* "revoked" */): Response;
```

The routes call `followRoot` and `vouchFollow` on their own where a check comes between them: `data.json` parses
its query and the text view its `?part=` after the slot and before the DO; `/api` checks the size and the head of the
body before the DO.

**Changes in existing files.**

| File | Module | Change |
|---|---|---|
| `apps/core/src/do/schema.ts` | artifact-do | `ARTIFACT_META` gains `links` (`[id, voucher]` pairs) and `reach`. No migration, no `schemaVersion` change. |
| `apps/core/src/do/artifact.ts` | artifact-do | `create` and `commitVersion` write `links` and `reach` (only when sent) in the commit's transaction, each only when it changes. Each edge gets its voucher from the DO's own rows (4.11 item 3): kept edges keep theirs, added edges get the author on `create` and the caller on `commitVersion`, and null when the old list was full. `commitVersion` answers `vouched` (the caller's edges, ids only). `readMeta` fills `reach`; `links` is read with its own `SELECT` (`readEdges`; `readLinks` gives the ids only). `vouch` (4.11 item 5 step 4; the edge's voucher in `Vouch.publisher`; every refusal `not_found`). `access` gets `case "follow"` (step 5; every refusal `not_found`). `parseSocketClaims` takes the follow kind: exact keys `from, kind, level, member, person, publisher, root, rootId, until`, each type checked, at most `FOLLOW_CLAIMS_MAX` characters (the other kinds keep their 512). The upgrade of a follow: refusal → `bye revoked` (never `deleted`, even when B does not exist); accept → the attachment and the four tags of 4.11 item 8, and `logOpen` with `from`. `webSocketMessage` and `broadcast` check `recheckAt` (close 4001) after `until`. `followCut`: `cut` sends `bye revoked` by tag (`f:<A>` or `f:<A>:<root>`) and stores `Map<string, number>` entries (pruned past `FOLLOW_CUT_MS` on each use); `recheck` closes with 4001. The fan-out (4.11 item 9) from `revokeLink`, `trash`, `removeMember` (a cut with no root to the edges that the member vouched for, root `m:<mid>` to the rest; a repeat by the author sends the cut with no root again, `trash` and `revokeLink` send theirs again too) and `commitVersion` (a cut to the dropped edges only), in `ctx.waitUntil`, through `env.ARTIFACT`, `FOLLOW_FANOUT_CONCURRENCY` at once, one retry. A commit of B whose `reach` changed closes the sockets tagged `f` with 4001 before its `reload`. `byOf` gives `subject.by` for a follow. `agentView` returns `links`. `dataJson`, `agentView`, `canUpload`, `recordFile` and `forgetFile` take `FollowClaims` (they call `access` or `require` with `follow = true`); every other method answers `not_found` to a follow. `parseFollowClaims` is exported for the tests; `person` is at most `EMAIL_MAX` characters. |
| `apps/core/src/publish.ts` | mcp | `scanLinks(texts, id)` after the read-back; `reach` from the extract of a new or changed `index.html` (null when that extract is null); both to `create` and `commitVersion`. After the commit, with a new or changed `index.html` only: the link checks of ARCHITECTURE 7 (`getMeta` as the publisher on the first `LINK_CHECKS_MAX` edges that it vouches for: all edges of a new card, else `vouched`; at most 10 at once, each failure skipped) into `linkWarnings`. Since the merge, `agentViewField` adds them before `viewAnswer`, so a link warning alone still gives the minimal `agent_view` (15.6). |
| `apps/core/src/agent/feedback.ts` | agent view | `AgentWarningCode` gains `unknown_card`, `not_yours`, `not_reachable`, after `inline_media` in `ORDER`, with the three `AGENT_FIX` sentences of ARCHITECTURE 7. New pure `linkWarnings(checks: readonly { id: ArtifactId; state: "unknown" \| "not_yours" \| "not_reachable" \| "ok" }[]): AgentWarning[]` (each code once, `where` the first id), and the merge keeps `ORDER` and `AGENT_WARNINGS_MAX`. A card that is another author's and not reachable gives two entries, so it gets both codes; only `unknown` excludes the others. |
| `apps/core/src/agent/extract.ts` | agent view | `EXTRACT_VERSION = 2`. A handler for `a[href*="kartka:" i]` adds ` (kartka:<id>[#<row>])` when `parseKartkaLink` takes the raw href (9.10 step 6). The meta handler reads `kartka-reach`; `PublishExtract` gains `reach: Reach \| null`. |
| `apps/core/src/agent/render.ts` | agent view | `RenderInput` gains `links?: { lines: { id: ArtifactId; url: string }[]; more: number } \| null` and `follow?: boolean` (optional, so the existing callers do not change; absent means none and false). The links section of 9.10 step 11, with its room kept before the body; a follow view gets the note that names the one hop. A URL that holds `~` prints as `<url>` everywhere. The footer of a follow view (9.10 step 4). |
| `apps/core/src/agent/route.ts` | agent view | `handleShareUrl` and `handleIndexMd` branch on the follow shape: `followRoot` (slot), the query, `vouchFollow`, then `agentView(claims)`; every refusal 404 "Not found."; a bad follow token answers as a bad token (the shell on the share URL, 404 "Not found." on `index.md`); the title answer through a follow (HEAD: the HMAC only); `viewUrls(B, token)`; the link URLs with `followUrl` and the root that the viewer holds (A for a follow, else this card). |
| `apps/core/src/shell/router.ts` | shell routes | The token segment class gains `~` (`[A-Za-z0-9_.~-]{1,200}`) for the share URL, `index.md` and `data.json`. |
| `apps/core/src/shell/data-json.ts` | shell routes | The follow branch: `followRoot` (slot), the query, `vouchFollow`, then `dataJson(claims)`. "bad" answers as a bad token (text 404 "Not found"; since decision 119 the JSON 404 `{"error": "not_found"}`); "rate_limited" 429; "refused" and every refusal of B 404 `{"error": "not_found"}`; "unavailable" or a throw 502; `invalid` 400. |
| `apps/core/src/shell/ws.ts` | shell routes | The follow branch before `verifySocketToken`: "bad" 401 (since decision 119 `refusedToken`: `bye revoked`, or `bye expired` for an owner root past its `exp`); "rate_limited" 429; "refused" `refusedFollowSocket()` (now `refusedSocket()`); "unavailable" 502; else the upgrade with the follow claims (ASCII JSON: `asciiJson`, exported). The comment of `offeredToken` names `~`. |
| `apps/core/src/shell/upload.ts` | shell routes | The follow branch: `followRoot` without a slot ("bad" 401), the size and head checks, then `vouchFollow` ("refused" 404 `{"error": "not_found"}`, "unavailable" 502); then the calls with the claims. A media upload calls `vouchFollow` again after the body is read and cleaned, just before `recordFile`, with the same answers. |
| `apps/core/src/mcp/refs.ts` | mcp | `ownerTarget` takes the id of a follow ref. `linkOrMemberTarget` refuses it: `ToolFailure("invalid", { field: "ref", reason: "a link through another page (with ~) opens only in a browser or by fetch; pass the page id" })`. |
| `apps/core/src/mcp/opens.ts` | mcp | Reads the sixth blob as `src` (not `from`: an SQL keyword) and adds `blob6` to the tie-breaking `ORDER BY`, which must name every column; `rowToEvent` sets `from` only for a valid artifact id. Since the merge, the summary query (section 14) groups by `blob6` too, and `summarize` keeps a follow's opens apart from direct opens of the same id. `Row.src` is optional: a row from before the sixth blob has none. |
| `apps/core/src/mcp/secrets.ts` | mcp | The `kartka_link` rule's token class allows `~`, so a follow URL in a published file is a finding. |
| `apps/core/src/mcp/guide.ts` | mcp | `GUIDE_TOPICS` gains `"links"`. The base gains one bullet in "Page rules" and one line in "More" (ARCHITECTURE 7, about 320 B). The topic text: the rules of 4.11 for authors (with the voucher rule) and the shopping list ↔ recipes example. The `tools` topic names the three new codes. It must not say that the browser opens a linked card: it says that for now only AI chats follow links (through the text view) and that the browser does not yet. The topic was 2,045 B, under the 2,048 B of its test. After the merge (the tool names of section 14, publish with `links` in the example) it is 2,041 B, and its test cap is that plus 71 B: 2,112 B. The shell's later stage rewords it rather than adds to it. |
| `apps/core/src/mcp/tools.ts` | mcp | `link_log` shows `from`: in each event of `events: true` and in each row of the summary (since the merge). No new tool, no new field in common answers, no new tool description. |
| `apps/core/test/mcp-budget.test.ts` | mcp | The topic loop takes `GUIDE_TOPICS`, `links` included. After the merge every cap is the measured size plus 71 B (15.6): `TOOLS_LIST_MAX` 12,842 B, `TOOLS_VISIBLE_MAX` 8,583 B, `GUIDE_DEFAULT_MAX` 6,508 B, `GUIDE_TOPIC_MAX` (one cap per topic), `PUBLISH_FILES_MAX` 2,011 B, `OUTLINE_WORST_MAX` 18,910 B; `PUBLISH_MAX` stays 7,947 B. |

### 15.4 Tests

No real domains, emails or tokens: `example.com` hosts, synthetic ids, emails at `example.com`, tokens minted with
the test keys. `compat.test.ts` and `compat-fixtures.ts` do not change and stay green.

- `apps/core/test/links.test.ts` (new): `scanLinks` (order, index.html first, each id once, self dropped, cap at
  100, `xkartka:` and a 13th id character refused, `#row` kept out of the id, `kartka&#58;` not an edge, JSON and
  script text); `parseKartkaLink`; `reachOf`; `followUrl` (A's own URL when the target is A).
- `apps/core/test/tokens.test.ts`: `tokenShape` and `isPathTokenShape` of follow tokens; `splitFollowToken`
  (one `~`; two `~`; A = B; a view, content or upload token after `~`; lengths 44, 57 and 58; `%7E`; an id with
  upper case); `verifyFollowToken` (link root, owner root, expired owner root, a MAC made for B, a MAC made for
  another A); `parseRef` of follow URLs with `data.json` and `index.md`; the old shapes unchanged.
- `apps/core/test/artifact.test.ts` (DO):
  - meta keys: written only on change (row counts), `reach` kept when not sent, a first publish with links; the
    vouchers: a kept edge keeps its voucher, an added edge gets the committer, an edge that enters a full list
    gets none;
  - `vouch`: allowed for a link and an owner root; refused for a revoked link, an expired link, an expired owner
    token, a removed member, a missing edge, a trashed A, a voucher who left A, `to` = A, a card from before the
    deploy (no `links`); the voucher is the member who added the edge, never a later committer;
  - follow access on B: reach none, `view`, `data`; the level `min`; an owner root whose member is or is not a
    member of B (owner level, or the reach level through the voucher); a voucher who is not a member of B; a
    trashed B; a B that does not exist (`bye revoked`, not
    `deleted`); a cut entry before and after 60 s (`ArtifactDO.clock`);
  - sockets: the attachment and the four tags; `until` → `bye expired` (`bye revoked` since section 22);
    `recheckAt` → close 4001 without `bye`;
    `removeMember` on B cuts the follow sockets through `m:<mid>`; a commit of B that changes `reach` → 4001
    before the `reload`, so a follow socket gets no `reload` and no content token for that version;
  - `followCut`: `cut` by root and by `from`, `recheck`, an array of cuts and its bound (decision 120);
  - the fan-out from `revokeLink`, `trash`, `removeMember` (a member who vouched for edges), a commit that drops
    edges, a `recheck` from `extendLink` that changes the end (section 25), and none from a commit by another member, with a spy on the target stubs and one failed call retried; a
    repeat of `trash` and of a member removal after both attempts failed sends the cut again (not `m:<mid>`);
  - `dataJson` and `agentView` with `FollowClaims`; `canUpload` with `data` (allowed) and `view` (`forbidden`);
  - the opens event with `from` in the sixth blob.
- `apps/core/test/follow-routes.test.ts` (new, workerd): for the text view (share URL and `index.md`), `data.json`,
  `/ws` and `/api`: allowed; the edge missing; the reach missing; a revoked root; an expired root; a trashed A; a
  trashed B; a nested follow token; the wrong owner (the voucher not a member of B; an owner root whose member is not
  a member of B: the reach level through the voucher, or refused when the voucher is not a member either); an edge
  that an editor added and the author's later commit kept (refused on every route; the author's own new edge opens); a
  data write through a `view` reach (the socket `write` gets `forbidden`, the upload 403); a media upload whose root
  is revoked while its body comes in (404, also after B's cut entry); a bad HMAC; A = B; over the rate limit (429, the
  slot on A's follow key since section 19); the preview bot's title through a follow; the shell page with the follow
  agents line. Each refusal is byte-for-byte the same answer on its route. The invariant: a card from before the
  deploy (no `links`) or a B without `reach` opens nothing, for a link and an owner root, on every route. A missing
  edge reaches A's DO only. A follow token in a content path or `/up/` is 404; a non-ASCII person reaches B through
  the ASCII claims header.
- `apps/core/test/agent-render.test.ts`: the links section (20 lines and the "more" line; the URLs of a follow
  view through A; A's plain URL; autolinks; the room kept; no section on a data part); the footer of a follow view.
- `apps/core/test/agent-extract.test.ts`: the `kartka:` href rule; `reach` in `PublishExtract`; the cache key
  with version 2.
- `apps/core/test/agent-feedback.test.ts`: `linkWarnings` (each code, the order, the cap of 6, `where`).
- `apps/core/test/mcp-tools.test.ts`: the publish warnings with fake targets; `links` and `reach` in the commit
  input; a follow ref refused by `kartka_read`, the data tools, `kartka_show` and `viewer_open`, and taken as the
  id by the owner tools; `link_log` with `from`. `mcp-units.test.ts`: `opensQuery` and `rowToEvent` with the sixth
  blob; the secret scan finds a follow URL.
- `apps/core/test/mcp-budget.test.ts`: as in 15.3.
- `apps/core/test/shell/e2e.test.ts`, group "links between cards": the flow of ARCHITECTURE 9.11 through the
  Worker's fetch handler, with every id, token and URL from a server answer (DEV 2).

### 15.5 Rules for links between cards

- No DO schema change: two keys of `meta`, an in-memory map, socket tags and attachment fields. No new secret,
  key, MCP tool or Space method.
- The formats of the existing tokens do not change. A follow token is only checked by `verifyFollowToken`.
- The Worker never touches B's DO before A vouched, and never A's DO before the HMAC and the slot.
- Every refusal of a follow is the same answer on its route, whatever the reason.
- Only the Worker builds `FollowClaims`, and only from `vouch`'s answer. B trusts them as it trusts link claims.
- A follow is a third kind everywhere. `artifact.ts` picks the attachment `id`, `until` and the tag with
  `kind === "link" ? … : …` today, and a follow `Subject` has a `mid`, so the typecheck does not catch a follow that
  falls into the member branch. Every such pick handles `follow` on its own, and `artifact.test.ts` checks that a
  follow socket has no `l:` tag, the member's mid only in `m:<mid>`, and its own `id` and `until`.
- No token, email or URL in the opens log: the sixth blob holds A's id only.
- Edges come only from the version's files, never from data. B's links in a view of B through A go through A.
- `apps/shell` does not change in this branch.

### 15.6 The merge with the MCP optimisation (section 14, 2026-12-23)

The branch was built on section 13; section 14 changed the same files on master. The merge keeps both, and the
follow token goes through every new code path of section 14 (ARCHITECTURE 16 item 49):

| Where | What the merge did |
|---|---|
| `do/artifact.ts`, `shell/follow.ts`, `shell/data-json.ts`, `agent/route.ts` | The strict count (`RollingLimit`, 9.10 step 10) counts a follow against A's link: `vouch(root, to, { count: true })` takes one call of A's count under the key of A's own reads (`l:<linkId>` or `m:<mid>`, the key of the Worker's pre-filter `<A>:l:<linkId>`), right after the root's own checks and before the edge check, so the answer past the limit does not depend on B. The routes that take a slot of A's link pass `count` (data.json, the text view, the preview title's GET, `/ws`); uploads take none. B's `readAccess` counts no follow. Past the limit: 429 with `Retry-After: 60`, as for a link. Section 19 moved the follows to their own key (`f:l:<linkId>` or `f:m:<mid>`, binding `<A>:f:l:<linkId>`). |
| `do/artifact.ts` | `commitVersion` answers `{ meta, previousRev, vouched }` and queues its Space calls (`spaceSync`) without an await, after the fan-out of the dropped edges. `trash` runs the fan-out on every call, also on a repeat (4.11 item 9), before the alarm's await; `restore` needs none (the live checks pass again once B's cut entry is gone). `removeMember` runs the member's cut next to its `spaceSync`. |
| `mcp/tools.ts` | `kartka_trash` (trash and restore) and `member` (add and `remove: true`) call the same DO methods, so they run the fan-outs of 4.11 item 9. `link_log` shows `from` in its events (whole seconds, no `null`) and in its summary rows. |
| `publish.ts`, `agent/feedback.ts` | The link warnings go into the feedback before `viewAnswer`: the field keeps only what applies (decision 86), and a link warning alone gives `{warnings}`. The publish answer has no `rev` and no file list. |
| `mcp/guide.ts` | `GUIDE_TOPICS` is `api, data, tools, upload, limits, links`. The base keeps the kartka: link bullet, and the CSP line points to `limits`. The `tools` topic's `agent_view` line is the minimal one with the three link codes. |
| `mcp/refs.ts` | No change. A follow URL stays refused as a ref of the read and data tools, with a reason that names the next step (pass the page id); the owner tools take its card id. The short hints of decision 82 ("id, open_url or share link") still hold: a follow URL is no share link. |
| `scripts/smoke/smoke.ts` | A short follow check (DEV 5): a target with the reach meta, a source that links to it with its share link in the same publish, the target's `index.md` through the follow URL (200), a reachable page that the source does not link to (404); every published artifact goes to the trash. |

Tests added by the merge: `follow-routes.test.ts` (the strict count shared by A's reads and follows, 429 on every
counted route and for a B that A does not link to, none for uploads, a rolling minute; `kartka_trash` and
`member {remove: true}` through MCP cut the follow sockets on B, and a restore opens B again after the cut entry);
`mcp-tools.test.ts` (a link warning alone in the minimal `agent_view`; `link_log` events and summary with `from`);
`mcp-units.test.ts` (the summary keeps `from` apart). Caps measured on the merged tree with the example config:
tools/list 12,771 B (cap 12,842 B), model-visible 8,512 B (cap 8,583 B), the guide base 6,437 B (cap 6,508 B; over
the 6 KiB of decision 79, by the links bullet and its topic line), the topics `api` 13,192 B, `data` 3,168 B,
`tools` 5,062 B, `upload` 1,413 B, `limits` 1,787 B, `links` 2,041 B (each topic capped at its size plus 71 B in
`GUIDE_TOPIC_MAX`), the 20-link publish 7,876 B (cap 7,947 B), the 100-file publish 1,940 B (cap 2,011 B), the
`agent_view` worst case 2,217 B (bound 2,288 B), the outline worst case 18,839 B (cap 18,910 B).

## 16. Navigation inside a card, stage 1 (2026-12-23)

Decisions Q110–Q112 (DECISIONS 89–102; ARCHITECTURE 0, 3.2, 3.4, 5.4, 6, 9.1, 9.7, 9.12, 10.1, 10.2, 11, 15 and 16
item 50). The spec stage wrote the docs and the proto types. The build stage implements the files below. All of them
except the guide and its tests are in the "browser shell, rt, viewer" module (12.2). That module also owns
`apps/shell/test/browser/**`, the new `apps/core/test/nav-file.test.ts`, and the `typecheck` line of
`apps/shell/package.json`. The guide and its tests are in the mcp module. Sections 0 and 12.4 hold where this section
says nothing else.

### 16.1 Done by the spec stage (frozen)

`packages/proto/src/bridge.ts`, section "Navigation inside a card":

- Constants: `NAV_VERSION` (1), `NAV_STATE_MAX_BYTES` (16,384), `NAV_HASH_MAX` (256), `NAV_HASH_RE`, `NAV_KEY_RE`,
  `NAV_FILE_RE`, `NAV_FILE_MAX` (256), `NAV_ZOOM_RE`, `NAV_ANCHOR_MAX` (128), `NAV_POS_MAX` (10,000,000),
  `NAV_ENTRIES_MAX` (50), `NAV_STEP_MAX` (50), `NAV_GATE` (`{mergeMs: 50, burst: 4, burstMs: 1000, gapMs: 1000,
  windowMs: 30000, windowMax: 10}`), `NAV_POS_IDLE_MS` (150), `NAV_RESTORE_MAX_MS` (3000), `NAV_REVEAL_MAX_MS` (1000).
- Types:

```ts
export type NavView = { e: string; h: string; s?: JsonValue };
export type NavPos = { y: number; a?: string; ay?: number };
export type NavPushParams =
  | (NavView & { kind: "view"; p?: string })
  | { kind: "dialog" }
  | { kind: "zoom"; z: string };
export type NavPushResult = { pushed: boolean; i: number };
export type NavReplaceParams = (NavView & { kind: "view" }) | { kind: "zoom"; z: string };
export type NavStepParams = { n: number };
export type NavStateParams = NavView & { i: number; d?: true; z?: string; pos?: NavPos };
export type NavStart = Omit<NavStateParams, "e" | "d"> & { e?: string };
export type NavPortInfo = { v: typeof NAV_VERSION; at: NavStart };
export interface NavMethods {
  "nav.push": { params: NavPushParams; result: NavPushResult };
  "nav.replace": { params: NavReplaceParams; result: null };
  "nav.step": { params: NavStepParams; result: null };
  "nav.ready": { params: undefined; result: null };
  "ui.pos": { params: NavPos; result: null };
}
export interface NavNotifications { "nav.state": NavStateParams }
// and, on the existing type:
export type BridgePortMessage = { kartka: "port"; v: typeof BRIDGE_VERSION; base?: string; nav?: NavPortInfo };
```

`BridgeHello`, `BRIDGE_VERSION` (1) and the frame name format do not change (ARCHITECTURE 9.12 "Handshake and
version skew").

**The build stage's first step** (one commit, before the modules): in `bridge.ts`, `interface BridgeMethods extends
NavMethods` and `interface BridgeNotifications extends NavNotifications`. Then `CHECKS` in
`apps/shell/src/shell/bridge.ts` gets the five methods (16.2), and `Shell.dispatch` and the viewer route them (16.2),
so the typecheck stays green. No other proto change: rt and the shell check params with the constants above, and
`jsonByteLength` (`guards.ts`) measures `s`.

### 16.2 Files and signatures

**`apps/shell/src/shell/nav.ts`** (new; pure except for the injected `HistoryLike`; used by the link shell and the
viewer):

```ts
/** The part of window.history and its popstate that the navigator uses. Link: the top window. Chat: MemoryHistory. */
export interface HistoryLike {
  readonly state: unknown;
  readonly length: number;
  /** The address's fragment, read once at a first open ("" for MemoryHistory). */
  readonly hash: string;
  /** `h`: "" or a fragment that matches NAV_HASH_RE. windowHistory makes the URL pathname + search + h of its own
   *  window; MemoryHistory ignores it. The navigator never passes a URL. */
  pushState(state: unknown, h: string): void;
  replaceState(state: unknown, h: string): void;
  go(delta: number): void;
  /** Runs `cb` with the new state after each traversal, asynchronously, as popstate does. */
  onPop(cb: (state: unknown) => void): () => void;
}
/** An array of entries and an index. A push drops the entries after the index. */
export class MemoryHistory implements HistoryLike { constructor(); readonly index: number; }
/** `history` and `popstate` of a window. */
export function windowHistory(win: Window): HistoryLike;

export type NavEntry = {
  kartka: typeof NAV_VERSION; c: ArtifactId; i: number; p?: string;
  e?: string; h: string; s?: JsonValue; d?: true; z?: string; pos?: NavPos;
};
export function isNavEntry(v: unknown, card: ArtifactId): v is NavEntry;

export type GateVerdict = "push" | "merge" | "refuse";
export class PushGate {
  constructor(clock: () => number, activation: () => boolean);
  /** `i`: the current entry; `atLastPush`: the current entry is the one the last allowed push made; `reuse`: the
   *  push only replaces an entry of this card above `i` (no growth; at most windowMax in windowMs, no gap). */
  decide(i: number, atLastPush: boolean, reuse?: boolean): GateVerdict;
}
/** A fragment of the address that a first open may give the page: a plain key (ARCHITECTURE 9.12 "A first open"). */
export function isLinkHash(h: string): boolean;
/** The target index of a step: cur + n clamped to [0, last]; `last` is the highest i this document has seen. */
export function clampStep(cur: number, last: number, n: number): number;

/** What the navigator asks of the card it serves (the Shell). */
export type NavCard = {
  /** Send `nav.state` to the current frame. */
  state(params: NavStateParams): void;
  /** Build a new frame for the current entry (another file, or a page-dialog entry after a step back). */
  remount(): void;
};
export type NavDeps = {
  card: ArtifactId;
  history: HistoryLike;
  clock: () => number;
  /** navigator.userActivation.isActive of the top document (the viewer's document in chat); false when missing. */
  activation: () => boolean;
  /** Timers, so tests can drive TOP_WRITE_MS and the 1 s wait for a traversal. */
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
};
/** At most one top history write per this many ms for `nav.replace` and `ui.pos` (Safari: 100 calls per 30 s). */
export const TOP_WRITE_MS = 1000;
/** A traversal that brings no popstate in this time is over (a step the browser ignored), ms. */
export const POP_WAIT_MS = 1000;
export class Navigator {
  constructor(deps: NavDeps);
  /** Reads `history.state`; writes the first entry when it is not this card's (ARCHITECTURE 9.12 "Entries"). */
  attach(card: NavCard): void;
  /** For the next frame: its file, its fragment and the `at` of the port message. */
  frame(): { p: string | null; h: string; at: NavStart };
  /** The `at` of the current entry. */
  start(): NavStart;
  /** The frame's nav.* and ui.pos calls, already checked by CHECKS. Never throws for params that passed CHECKS. */
  call<M extends keyof NavMethods>(method: M, params: NavMethods[M]["params"]): Promise<NavMethods[M]["result"]>;
  /** Steps back once if cur.i > 0 (Esc in the shell page, the viewer's back control). */
  back(): void;
  /** Write the current entry with its last position now (pagehide, hidden). */
  save(): void;
  readonly canBack: boolean;
  onChange: () => void;   // canBack changed (the viewer's back control)
  readonly entry: NavEntry; // a copy of the current entry, for tests
  detach(): void;
}
```

There is no `Navigator.ready()`: the Shell handles `nav.ready` itself, and only the current port's `nav.ready` shows
the waiting frame. The navigator does one history operation at a time: `nav.push`, `nav.replace` and `nav.step` wait
in a queue, and a step waits up to `POP_WAIT_MS` for its `popstate`. `ui.pos` applies at once to the entry on screen
(its write waits for `TOP_WRITE_MS`). A top `pushState` that throws counts as a refused push, so `i` stays true to the
real history. The shell's keys are `k.<random6>.<n>`, so keys from before a reload do not collide with new ones.

**`apps/shell/src/shell/app.ts`** (Shell):
- `ShellDeps` gains `nav?: Navigator` and `mountFrame(source, name, opts?: { wait: boolean }): FrameHandle`.
  `FrameHandle` gains `reveal(): void` (no-op when the frame did not wait).
- `swapFrame` and `mountPage` mount the new frame with `wait` when a frame is on screen or `at.pos` is set. The old
  frame stays (and its port keeps draining, as `closePort` does today) until `nav.ready` or `NAV_REVEAL_MAX_MS`, then
  goes; then `reveal()`. The link frame's `src` is `…/<rev>/<p or index.html><h>`. Chat fetches `<base><p>` and passes
  `<base><p>` to `chatSrcdoc` as the `<base href>` (the root stays for `index.html`); the port's `base` stays the root.
- `onWindowMessage` adds `nav: { v: NAV_VERSION, at }` to the port message when `deps.nav` is set.
- `dispatch` routes `nav.push`, `nav.replace`, `nav.step`, `nav.ready` and `ui.pos` to the navigator (no navigator:
  `nav.push` answers `{pushed: false, i: 0}`, the others `null`). `onDrainMessage` drops them.
- `Shell` passes `attach` a `NavCard` object (it does not implement the type): `state` notifies `nav.state` on the
  current port; `remount` runs `swapFrame` with the latest content. `nav.*` calls from a draining port are dropped.
- `FrameHandle.reveal` is required. The link host and the viewer share one `waitingFrame` helper (`shell/dom.ts`) and
  a `MountOptions` type `{wait}`.

**`apps/shell/src/shell/bridge.ts`**: `CHECKS` for the five methods, exact keys (ARCHITECTURE 9.12 "Caps and
checks"); a state over the cap is `"too_large"`.

**`apps/shell/src/shell/dom.ts`**: `domFrameHost(doc, container)` takes `opts.wait`: the frame gets the class
`wait`, `inert` and `aria-hidden="true"`, and `reveal()` removes them and moves focus to the frame if the old frame
had it. `browserActivation(win: Window): () => boolean` reads `navigator.userActivation?.isActive === true`.

**`apps/shell/src/shell.ts`**: builds `new Navigator({ card: id, history: windowHistory(window), … })`; listens for
`pagehide` and hidden (`save`) and for `keydown` Escape on the shell document (`back`).

**`apps/shell/static/shell.css`**: `.stage { position: relative }`; `.frame.wait { position: absolute; inset: 0;
opacity: 0; pointer-events: none }`.

**`apps/shell/src/rt/nav.ts`** (new):

```ts
/**
 * Wraps History.prototype (pushState, replaceState, back, forward, go, and the state getter),
 * PopStateEvent.prototype.state and HTMLDialogElement.prototype.showModal, and adds the popstate (first, capture),
 * hashchange (capture), click (window, bubble), keydown (window, capture), close, scroll, pagehide and
 * visibilitychange listeners. Runs before any page script. Until `enable` runs, every wrapper calls the native
 * function and every listener returns at once. `zoom`: rt's photo viewer, whose dialog is not a page dialog.
 */
export function installNav(zoom: ZoomControl): NavControl;
export type NavControl = {
  /** From Bridge.onPort when the port message has nav.v === NAV_VERSION. `chat`: the frame is about:srcdoc. */
  enable(bridge: Bridge, nav: NavPortInfo, chat: boolean): void;
  /** nav.state from the shell. */
  apply(state: NavStateParams): void;
  /** Whether a click on this URL stays in the card (same document plus fragment, or another .html file). */
  classify(url: URL): NavLink | null;   // { kind: "hash"; h } | { kind: "file"; p; h }
  /** The chat viewer locked (true) or freed (false) the page's scroll: no position goes out or comes back. */
  lock(locked: boolean): void;
  /** The zoom's hooks. */
  zoomOpened(z: string): void;
  zoomMoved(z: string): void;
  zoomClosed(): void;
  stop(): void;
};
```

rt's own view keys are `<random8>.<n>`. rt sends `ui.pos` before each `nav.push` and again after a push that made an
entry. The Esc rule waits for the answer of a `nav.push` that has none yet. A `nav.state` that comes while a
`nav.push` has no answer is from before that push: rt applies it, but keeps what the waiting push carries (the page's
new view for a `view` push, the open viewer for a `zoom` push; ARCHITECTURE 9.12 "A state from before a push"). On the fragment path to an empty fragment rt holds back the browser's `popstate`
(it would show `location.hash` `#k-`) and fires its own after the fragment is gone (ARCHITECTURE 9.12 "Applying an
entry", step 3).

The review fixes (ARCHITECTURE 9.12) add to `nav.ts`: the mark on a native frame entry (`location.hash =`), with the
`state` getters of `History.prototype` and `PopStateEvent.prototype` wrapped while rt is installed and given back by
`stop`; a `hashchange` listener (capture) next to the `popstate` one; `nav.replace` for each native view change; the
native `back()` on a marked entry (one at a time), never in chat; the Esc rule 6 (`history.state !== null`);
`ui.pos` before a `#x` link's `location.replace` and before the native `showModal`, and none while a `nav.push` has
no answer; a `showModal` on an open modal dialog makes no
entry; page dialogs that a traversal closed are kept with their index and opened again on Forward (`nav.step -1` if
the dialog is gone); `nav.ready` waits for the zoom of the entry.

**`apps/shell/src/rt/restore.ts`** (new; pure where it can be):

```ts
/** The first element with an id at the top of the viewport (ARCHITECTURE 9.12 "Scroll and view restore", step 1). */
export function pickAnchor(doc: Document, win: Window): { a: string; ay: number } | null;
/** `last`: the last position with an anchor. Under an overlay (no anchor found) with `scrollY` still `last.y`, the
 *  position keeps `last.a`, with that element's top now. */
export function currentPos(doc: Document, win: Window, last?: NavPos | null): NavPos;
/** The scroll target now: the anchor's top back at ay, else y; and whether it is final (the anchor is there, or the
 *  position has none). */
export function targetY(pos: NavPos, doc: Document, win: Window): [number, boolean];
/** Tries on each ResizeObserver change until it lands, the person acts, or NAV_RESTORE_MAX_MS; then `done`. A
 *  frame with innerHeight 0 (not sized yet, no layout) is not tried: its first size change tries again. */
export function restorePos(pos: NavPos, done: () => void): () => void;
/** The wait of a restore and of a hit: the person's first wheel, touch, pointer or key event, or `ms`, ends it and
 *  calls `done`; `step` runs on each size change of the root and of <body>. Returns the stop and whether it runs. */
export function waitFor(ms: number, done: () => void, step: () => void): [stop: () => void, live: () => boolean];
```

**`apps/shell/src/rt/zoom.ts`** (new):

```ts
/** The photo viewer for img[data-k-zoom] (ARCHITECTURE 9.12). Works without nav: then it makes no entries. */
export function installZoom(hooks: ZoomHooks): ZoomControl;
export type ZoomHooks = { opened(z: string): void; moved(z: string): void; closed(): void };
export type ZoomControl = {
  show(z: string): boolean; close(): void; readonly open: string | null;
  owns(d: Element): boolean;   // the viewer's own dialog, not a page dialog
  stop(): void;
};
export function zoomKey(img: HTMLImageElement, doc: Document): string;   // "<index>:<group>"
```

The zoom's own `<img>` takes the opener's `currentSrc` (or `src` when `currentSrc` is empty). That URL is already
the proxy URL or a content URL, which is not a key of rt's image map, so rt's image hooks (`rt/images.ts`) pass it
untouched, and the browser serves it from its memory cache. The zoom never sets `srcset`. It fades in with the Web
Animations API (no style rule) and closes at once, with no fade.

**`apps/shell/src/rt/runtime.ts`** and **`rt.ts`**: `installZoom(hooks)`, then `installNav(zoom)`, run at the top of rt, before
`installStorage`; `bridge.onPort` passes `nav` to `enable`. **`apps/shell/src/rt/bridge.ts`**: `onPort(base, nav:
NavPortInfo | null)`; `receive` routes `nav.state` to `onNavState`. **`apps/shell/src/rt/dom.ts`**:
`interceptLinks` leaves a link that `classify` takes to rt/nav.ts; external links stay as they are.

**`apps/shell/src/viewer/app.ts`**: a `Navigator` over `MemoryHistory`, made per card in `begin`; the Shell gets it
as `deps.nav`. `mountFrame(srcdoc, opts)` supports `wait` as the link host does. **`viewer/chrome.ts`**: `Chrome`
gains `back: HTMLButtonElement` in a `div.bar` above the stage (`<button class="back" type="button"
aria-label="Back">‹</button>`), hidden while `canBack` is false; `layout()` counts its height, `BACK_BAR_PX` (28,
`viewer/layout.ts`). `ViewerDeps` gains `activation`. In fullscreen the card is a flex column, so the bar does not
clip the frame. **`viewer/viewer.css`**: the bar and the waiting frame.

**`apps/core/src/mcp/guide.ts`** (mcp): `GUIDE_TOPICS` gains `"nav"` (the last value). The base gains one block
before "## Limits", "## Views and Back" (248 bytes, ARCHITECTURE 6), and the line `- "nav": views, Back, the photo
viewer, scroll.` at the end of "## More" (48 bytes). On the branch the base also had a "Page runtime" example that
updated the rows in place by id; the merge with section 14 moved it into the topic (tokens first, decision 71), so
that example kept `replaceChildren` (16.5) until decision 115 (18.3). The topic `nav` was this text (3,376 bytes,
measured); decision 115 changed its "Scroll" example (3,460 bytes, 18.3):

```
# Views, Back and scroll

One history
- A page shares one Back history with its tab; in Claude chat the card has its own back button.
  history.pushState, replaceState, back(), forward(), go(n), <a href="#id"> links and links to this page's
  other .html files join it. Back never leaves the page: at its first entry, history.back() shows the page
  with no view open.
- Show a view when you push its entry (pushState fires no popstate). Show and hide views in the popstate
  handler; a close button calls history.back(). After a reload or a new version the page gets popstate with the
  saved state.
- Push one entry per tap; without a recent tap a push only replaces the current entry.
- The state is small JSON (at most 16 KB). Never put file URLs in it: they change with each new version.
  Store an index or the path as written, such as "p1.webp".
- dialog.showModal() adds an entry: Back and Esc close the dialog, and closing it removes the entry.
  <details>, popovers and dialog.show() add none.
- Esc closes the top view pushed with a state (not null) when the page leaves the key alone. A page that
  handles Esc for a view calls history.back() there, or preventDefault() for another use. Close functions
  must also work on a closed view.
- At start, read location.hash: it comes from the link, so use it only as a key (getElementById, a lookup),
  never as HTML or code.
- Avoid location.hash =, location.href = and navigation.navigate(): after a new version Back cannot close
  their entries. Keep views in the hash or the state, not in the query or the path.

Photo viewer with no script
- <img src="p1.webp" alt="Kitchen" data-k-zoom> opens full screen on a tap: pinch or double-tap to zoom,
  swipe to the next photo, Back, Esc or the close button to close. Images with the same data-k-zoom value
  form one group, for example data-k-zoom="garden".

Example: your own viewer
<div id="gallery"><img src="p1.webp" alt="Kitchen"><img src="p2.webp" alt="Garden"></div>
<div id="viewer" hidden><img id="big" alt=""><button id="close">Close</button></div>
<script>
const viewer = document.getElementById("viewer"), big = document.getElementById("big");
const show = (src) => { if (src) big.src = src; viewer.hidden = !src; };
document.getElementById("gallery").addEventListener("click", (e) => {
  const src = e.target.getAttribute("src");
  if (src) { history.pushState({ photo: src }, "", "#photo"); show(src); }
});
addEventListener("popstate", (e) => show(e.state?.photo));
document.getElementById("close").addEventListener("click", () => history.back());
addEventListener("keydown", (e) => { if (e.key === "Escape" && !viewer.hidden) history.back(); });
</script>

Scroll
- After a new version, a reload or Back the page comes back at the same place. Let the document scroll,
  not a box in it (no height: 100vh with overflow: auto).
- Put ids on rows ("t-" + data id, so no other element matches) and update rows in place by id; do not
  rebuild a list. The browser then keeps the visible row still when data changes:
snap.docs.forEach((d, k) => {
  const id = "t-" + d.id, li = document.getElementById(id) ?? list.appendChild(document.createElement("li"));
  li.id = id; li.textContent = d.data().title;
  if (list.children[k] !== li) list.insertBefore(li, list.children[k]);
});
while (list.children.length > snap.docs.length) list.lastElementChild.remove();
```

The viewer example keeps `getAttribute("src")` (the path as written), never `.src` (the resolved URL holds the
content token and the rev). Its Esc handler calls `history.back()`, so rt's Esc rule sees a history call and does
not step again. The rows example prefixes the ids (`"t-" + d.id`): a data id such as `"top"` could match another
element of the page.

### 16.3 Tests

**Unit** (`apps/shell/test/dom/nav-units.test.ts`):
- `PushGate`: activation; the burst of 4 in 1 s; the fallback (gap 1 s, 10 in 30 s); merge within 50 ms only at
  the last push's entry; the cap at `i + 1 = 50`; a missing `userActivation`; reuse (open, close, open within the
  gap without activation gives an entry, at most `windowMax` in `windowMs`).
- `isLinkHash` at a first open: `#<img src=x onerror=…>`, `#a"b`, `#tab=2` and `#/x` give the base view;
  `#photo-3`, `#r050.b_1` and a percent-encoded Cyrillic id pass; a page-made `h` such as `#q=1&t=2` still comes
  back from the entry after a reload.
- `clampStep`: below 0, above `last`, `|n| > NAV_STEP_MAX` refused by CHECKS first. `last` after a reload is `cur.i`,
  after a push the new `i`, and a traversal raises it; a forward step never passes it.
- `isNavEntry`: another card, another `kartka` number, bad fields.
- `Navigator` over `MemoryHistory`: a fresh start with and without a valid fragment; push, merge, refuse (a view
  becomes a replace, an overlay changes nothing); a step past the first entry gives the base view; a step to a
  page-dialog entry on rebuild steps back once; Forward keeps the position from memory; `nav.replace` writes the top
  state at most once per `TOP_WRITE_MS`, and at once before a push; a top write that throws is kept and written
  again; `save` on hidden.
- CHECKS: every method with good params, extra keys, a state of 16,384 and 16,385 bytes, a non-JSON state, a fragment
  with `:~:` and one of 257 characters, `p` with `..` or `_` first, `z` out of form, `n` of 0, 1.5 and 51, `ui.pos`
  with `a` and no `ay`.
- `restore.ts`: `pickAnchor` skips fixed, sticky and dialog content; `targetY` with an anchor that moved, with no
  anchor, and with `y` past the end.
- `NAV_FILE_RE` against `ASSET_PATH_RE` (`apps/core/test/nav-file.test.ts`, new; a core test, because only core may
  import `contracts.ts`): the same verdict on a list of paths that end in `.html` or `.htm`.

**Guide tests** (mcp module): `mcp-units.test.ts` (the base block "Views and Back" holds the essentials in at most
250 bytes; the `nav` topic has the viewer example with `getAttribute("src")` and no `.src` read, the rows example,
the rule that Esc closes only a view pushed with a state (not null), the rule to read `location.hash` at start,
and at most 3,447 bytes, the cap of `GUIDE_TOPIC_MAX`; 3,531 bytes since decision 115), `mcp-tools.test.ts` (`guide {topic: "nav"}` answers the topic, and the basics name it),
and `mcp-budget.test.ts`, whose topic loop takes `GUIDE_TOPICS` and caps `nav` in `GUIDE_TOPIC_MAX`. `mcp.test.ts`
maps `GUIDE_TOPICS` and needs no change.

**DOM** (happy-dom; `apps/shell/test/dom/rt-nav.test.ts`, `shell-nav.test.ts`, `viewer-nav.test.ts`):
- Without `nav` in the port message every wrapper is native: `pushState` adds a frame entry, a `#x` click is not
  prevented, Esc does nothing, `showModal` sends nothing. Same before the port arrives.
- With `nav`: `pushState` sends `nav.push` with the page's fragment and state and calls the native `replaceState`;
  a bad URL throws and sends nothing; a non-JSON state goes without `s`; `back()` sends `nav.step -1`; `go(0)` stays
  native; a `#x` click and an `other.html#x` click are prevented and sent; a click with Ctrl, a `target="_blank"` link
  and a click the page prevented are left alone; `showModal` sends `{kind: "dialog"}`, and its `close` sends `nav.step
  -1` only when its entry is current.
- `nav.state`: the same `e` fires nothing; another `e` with a state fires `popstate` (and `hashchange` when the
  fragment changed); dialogs above `i` close; `z` opens and closes the zoom. On the fragment path to no fragment the
  page's `popstate` never sees `#k-`: a browser that fires its own during `location.replace` is held back. A
  `nav.state` that comes while a push has no answer keeps what that push carries: the page's new view, but a page
  dialog that Back left still closes (`rt-nav.test.ts`); a new zoom, but the view under it still changes
  (`rt-zoom.test.ts`).
- Esc: a page handler that calls `history.back()` gives one step; `preventDefault` gives none; an open modal dialog,
  a focused input and `i = 0` give none; Esc while a `nav.push` has no answer yet steps back once the answer comes;
  a `#x` link's entry and a `pushState(null, …)` view give none.
- Native frame entries: `location.hash =` then the page's `back()` calls the native `back()` (no `nav.step`) and
  the page reads `history.state` and `PopStateEvent.state` as null; after a `back()` the next `location.hash =` is
  not marked and its `back()` is `nav.step`; `go(-1)` acts as `back()`; a `history.length` that a waiting push may
  have changed gives no mark; `stop` gives the getters back; in chat no mark (`rt-nav-chat.test.ts`).
- Position: the `#x` link sends `ui.pos` with the old place before the push, and the scroll after it waits for the
  push's answer; a dialog and the photo viewer keep the
  anchor of the entry under them; Forward to a dialog entry opens the dialog again, a removed dialog steps back; a
  second `showModal` makes no second push; a rebuilt frame sends `nav.ready` only after the zoom opened (no fade) or
  rt gave up.
- Chat: `pushState("#x")` in a frame whose base is the content host goes to `about:srcdoc#x`.
- The shell with the real rt over one bridge (as `bridge-integration.test.ts`): a push, a Back through the fake
  top history, a frame swap that carries `at` with the state and `pos`, and the old frame removed after `nav.ready`.
- Version skew in happy-dom: a new shell with a fake old rt (hello only, never `nav.*`) reveals after
  `NAV_REVEAL_MAX_MS`; a port message without `nav` leaves the new rt native.
- The viewer: the back control shows after a push and hides at index 0; a click steps back; the bar counts in
  `size-changed`.
- `zoom.ts`: open by click, Enter and Space; `role` and labels; focus back to the image; groups; the reduced-motion
  path sets no transition; no request other than the image (no new `img` with another URL). With
  `installImageProxy` active, a proxied outside image opens with the same proxy URL.

**Browser probe** (`apps/shell/test/browser/nav-probe.ts`, not run by vitest; `docs/DEV.md` 2). Its own
`tsconfig.json`, added to the shell's `typecheck`. It starts Chromium from `KARTKA_CHROME` with `--use-mock-keychain
--password-store=basic`, `--remote-debugging-port=0` and `--user-data-dir` set to a fresh subdirectory of
`KARTKA_PROBE_DIR` for each run (the probe refuses to start without it, so it never uses a default profile); it stops
only that process. A shell server serves `static/` with a fake socket injected by
`Page.addScriptToEvaluateOnNewDocument` (it answers `hello` with `welcome` and the fixture data, `ct` and `reload` on
demand, and acks writes), and `<meta name="kartka-content-origin">` pointing at a content server that inlines the
built rt with proto `headStart`. Cases:
1. A gallery with `data-k-zoom`: tap a photo (CDP `Input.dispatchTouchEvent`), press Back (`history.back()` of the
   top through CDP, and `Page.navigateToHistoryEntry`). The photo is closed, the card is still there, and the top
   history length grew by exactly one.
2. A long list: scroll to a row, send `reload` with a new rev. After the reveal the same row is within 2 px of its old
   place. The frame's `scrollY` when rt sends `nav.ready` is the target, and every frame that the page painted after
   the reveal (a scroll sample in a task after each paint, for 1 s) is within 2 px of it: the person never sees the
   top of the page.
3. The owner's edit pattern on `car-v11.html` (push on open, close on `popstate`, the close button calls
   `history.back()`): open the overlay, close it with the button, then with Back, then with Esc; each time one
   entry goes and the card stays. The same page unchanged (its own Esc calls `close()` directly) also closes and
   leaves no dead entry.
4. Regression fixtures with a fake db: `kauf-v3.html` (ticks in `ticks`) and `car-v11.html` (votes in `answers`,
   photos `ph/<id>.webp`, `target="_blank"` advert links). Each renders the same text with the new rt as with the
   old one, a write reaches the fake socket, a `_blank` link opens a new target, and the console has no error.
5. Version skew: the old `shell.js` (`KARTKA_OLD_BUILD`) with the new rt, and the new shell with the old rt. Both load,
   write, and keep the native behaviour; with the old rt the new frame shows after `NAV_REVEAL_MAX_MS`.
6. A top reload at a pushed view restores the view and the scroll; Back after it closes the view. The probe reloads
   after the shell wrote the position (`TOP_WRITE_MS`), and prints whether a top write in `pagehide` reaches the
   reloaded document (Chromium: no; ARCHITECTURE 9.12 "Save"). It also prints whether that Back came as `popstate`
   or as a new load of the shell page (ARCHITECTURE 9.12 "Entries").

The fixture pages come from paths the probe takes as arguments (`KARTKA_FIXTURES`); none is committed with a real
domain, name or token.

The probe prints 17 numbered cases; "probe case N" in ARCHITECTURE 9.12 and 16 item 50 means these numbers. 1: the
photo viewer (case 1 above, with Esc, the top's `history.back()` and a new version). 2: `pushState` and `popstate`,
Forward, Esc in the shell page and a `#x` link with `:target`; Back from the link returns to `scrollY` 300. 3: the
clamp (`back()`, `go(-9)`, `forward()` and a shared fragment stay in the card); a link fragment that is not a plain
key never reaches the page. 4: the gate (5 pushes without activation give one entry; 5 taps give 4; open, close,
open within 1 s without activation gives the second open an entry). 5: the restore (case 2 above, a reconnect with a
new rev and a top reload). 6: another file of the card and Back. 7: a page dialog (`showModal`, Back, Esc,
`close()`, Forward opens it again). 8: case 6 above. 9 and 10: case 5 above. 11 and 12: case 4 above. 13: case 3
above. 14: a slow shell page (busy for 300 ms after the step of an Esc): a photo tapped in that time stays open and
gets its entry (ARCHITECTURE 9.12 "A state from before a push"). 15: with a page before the card in the tab (so an
exit would show): `#h2` and `#h3` by `location.hash =`, then the page's `back()` twice, pop natively, and on the
marked `#h2` the page reads `history.state` and the `popstate` state as null, and its own `replaceState` keeps the
mark; then `location.hash =` and `back()`, three rounds (rounds 1 and 3 pop the frame entry natively), then the
browser's Back and two more `back()` calls: the tab never leaves the card. 16: at a `#x` link's entry, the page's own overlay
closes on Esc and the entry stays. 17: a page dialog and a photo in a fixed bar open and close at a row; the entry
under them keeps the anchor, and a new version lands on the same row. Result on 2026-12-23, Chromium 156 headless:
17 pass, 0 fail, 0 skipped (`docs/DEV.md` 2). In a scratch copy with the review fixes taken out, cases 2, 3, 4, 7,
15, 16 and 17 fail.

### 16.4 Rules for navigation

- No server change except `guide.ts`; no DO schema, token or route change. The Worker never sees the fragment.
- No new `kartka` page method in stage 1. rt and the shell leave a `kartka:` link alone (a tap does nothing in
  stage 1, ARCHITECTURE 4.11); no `data-k-hit`, live hidden cards or bar between cards. Stage 3 adds them (section
  17); still with no page method.
- rt never sets a style attribute or inserts a `<style>`: CSSOM only.
- Size budgets, minified: `rt.js` +6,000 bytes at most (26,538 today), `shell.js` +5,000 (35,276), the viewer
  +6,000 (48,991). Measured after the integrate stage: `rt.js` 40,365 (+13,827), `shell.js` 45,050 (+9,774), the
  viewer 59,698 (+10,707). After the review fixes: `rt.js` 42,503 (+15,965; the fixes +2,138), `shell.js` 45,353
  (+10,077; +303), the viewer 59,997 (+11,006; +299). All three budgets are missed; nothing was cut and no budget was
  raised. The owner decides (ARCHITECTURE 16 item 50). The rt size pin in `apps/shell/test/dom/rt.test.ts` is
  raised from 40,500 to 42,600 bytes, by the measured growth of the fixes.
- Guide budgets: the base gains one block of at most 250 bytes and one topic line; every other detail goes to the
  topic `nav`. tools/list grows only by the `"nav"` enum value (`,"nav"`: 6 bytes). The caps are the measured sizes
  on the merged tree plus 71 B (16.5). On the branch, before the merge with section 14, the base was 7,920 of its
  8,192-byte cap of that time, with the rows example in it.
- Every top history call is in a `try`. The shell never builds a top URL from page text other than a fragment that
  matches `NAV_HASH_RE`. A first open gives the frame the address's fragment only if `isLinkHash` passes.

### 16.5 The merge with the MCP optimisation and links between cards (sections 14 and 15, 2026-12-23)

The branch was built on section 13; sections 14 and 15 changed the same docs and the guide on master. The merge
keeps both sides (ARCHITECTURE 16 item 50):

| Where | What the merge did |
|---|---|
| docs | The branch's decisions 71–84 are 89–102, its ARCHITECTURE 9.11 is 9.12, its rule 15 of 10.2 is rule 16, its item 47 is item 50, and its MODULES section 14 is section 16. Every reference in the docs and in the code comments of the branch follows; master's 71–88, 9.11, item 47 and section 14 keep their numbers. |
| `mcp/guide.ts` | `GUIDE_TOPICS` is `api, data, tools, upload, limits, links, nav`. The base keeps master's text, with its `replaceChildren` example, and gains the block "Views and Back" (248 B) and the topic line `nav` (48 B): 297 B in all, with the blank line, not the branch's 748 B. The topic `nav` takes the rows example and the rest of the branch's base block (16.2). The topics `links` (other cards, `kartka:ID`) and `nav` (this card: `#id` and its other `.html` files) say each thing once. |
| `test/mcp-budget.test.ts`, `mcp-units.test.ts`, `mcp-tools.test.ts` | The topic loop of section 14 with `nav` in `GUIDE_TOPIC_MAX`; the block and topic tests of 16.3. |
| `test/dom/shell-nav.test.ts` | A card opened at a follow address `/<B>/<A>~<root>/` (ARCHITECTURE 4.11), with a link root and with an owner root (`tokenExpiry` reads its `exp`): `parseLocation` takes it, the token goes in the subprotocol list, every entry keeps the follow path and B's id, a `WS_CLOSE.recheck` close reconnects with the frame and the entries kept, and a new version and a reload of the top page come back at the same entry. |
| `test/dom/rt-nav.test.ts` | A click on `kartka:ID` and `kartka:ID#ROW` sends no `nav.push` or `link.open`. Since section 17 it runs with a port message without `go`, and the click is prevented (17.3, ARCHITECTURE 9.13 item 1). |
| `test/browser/nav-probe.ts` | `KARTKA_PROBE_TOKEN` runs the cases with another token, a follow token included; the old build is now that of `7578a64` (DEV 2). |

Caps measured on the merged tree with the example config, each the measured size plus 71 B: tools/list 12,777 B
(cap 12,848 B), model-visible 8,518 B (cap 8,589 B), the guide base 6,734 B (cap 6,805 B), the topics `api`
13,192 B, `data` 3,168 B, `tools` 5,062 B, `upload` 1,413 B, `limits` 1,787 B and `links` 2,041 B (caps as in 15.6),
`nav` 3,376 B (cap 3,447 B), the 20-link publish 7,876 B (cap 7,947 B), the 100-file publish 1,940 B (cap
2,011 B), the outline worst case 18,839 B (cap 18,910 B). Bundles, minified: `rt.js` 42,503 B (the size pin in
`rt.test.ts` stays 42,600 B), `shell.js` 45,660 B, the viewer 60,449 B. Master alone builds 26,538 B, 35,583 B and
49,443 B, so the branch adds the same 15,965 B, 10,077 B and 11,006 B as before the merge (16.4).

## 17. Moving between cards, stage 3 (2026-12-23)

Decision Q115 (DECISIONS 103–111; ARCHITECTURE 0, 3.2, 4.11, 6, 9.7, 9.11, 9.12, 9.13, 10.2, 11, 15 and 16 item 51).
The spec stage wrote the docs and the proto types. The build stage implements the files below. All of them except
the guide, its tests and `apps/core/test/nav-link.test.ts` are in the "browser shell, rt, viewer" module (12.2); the
guide and its tests are in the mcp module, and the new core test in the core module. No server file changes: no DO,
route, token, schema or WebSocket change. Sections 0, 12.4 and 16 hold where this section says nothing else.

### 17.1 Done by the spec stage (frozen)

`packages/proto/src/bridge.ts`, section "Moving between cards", and two changes in section "Navigation inside a
card":

```ts
export const NAV_LINK_RE = /^kartka:([a-z0-9]{12})(?:#([A-Za-z0-9_-]{1,64}))?$/;  // = core KARTKA_LINK_RE
export const NAV_ROW_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const NAV_TITLE_MAX = 200;       // UTF-16 code units, = core TITLE_MAX
export const NAV_HIT_WAIT_MS = 5000;
export const NAV_HIT_MS = 2000;
export const NAV_GO_MAX_MS = 10_000;
export type NavGoParams = { id: ArtifactId; row?: string; title?: string };
export interface NavGoMethods {
  "nav.go": { params: NavGoParams; result: null };
}
// changed:
export type NavStart = Omit<NavStateParams, "e" | "d"> & { e?: string; hit?: string };
export type NavPortInfo = { v: typeof NAV_VERSION; at: NavStart; go?: true };
```

`NAV_VERSION` (1), `BRIDGE_VERSION` (1), `BridgeHello`, `BridgePortMessage` and the frame name do not change.
`bridge.ts` now imports the type `ArtifactId` from `./ids.ts`.

**The build stage's first step** (one commit, before the modules): `interface BridgeMethods extends NavMethods,
NavGoMethods`. Then `CHECKS` in `apps/shell/src/shell/bridge.ts` gets `nav.go` (17.2), `Shell.dispatch` routes it to
`deps.go` (no `go`: `null`), the viewer routes it (17.2), and `onDrainMessage` drops it, so the typecheck stays
green.

### 17.2 Files and signatures

**`apps/shell/src/shell/bridge.ts`**: `CHECKS["nav.go"]`: an object with exactly the keys `id`, `row`, `title`
(`row` and `title` optional); `isArtifactId(id)`; `row` matches `NAV_ROW_RE`; `title` a string of at most
`NAV_TITLE_MAX` code units. Anything else is `"invalid"`.

**`apps/shell/src/paths.ts`** (pure; imports `splitFollowToken`, `tokenShape` and `FOLLOW_SEP` from
`@kartka/core/tokens`):

Since decision 118, `cardPath` is `addressOf(to, cardToken(cur, to))`: an owner root gives `/open/<to>?via=<A>` or
`/open/<A>`, never a token path. The deck uses `cardToken`, `addressOf` and `cardAt` (section 21).

```ts
/**
 * The path of card `to` for the person who holds the card on screen `cur` (ARCHITECTURE 9.13 item 2):
 * root card A with link token R: `/<to>/<A>~<R>/`; a follow card `/<X>/<A>~<R>/`: `/<to>/<A>~<R>/`,
 * or `/<A>/<R>/` when `to` is A. An owner root: its /open address. Null when `to` is `cur.id` or `cur.token` is not a
 * path token.
 */
export function cardPath(cur: { id: ArtifactId; token: string }, to: ArtifactId): string | null;
/** Whether the root token of `token` (itself, or the root of a follow token) is an owner token. */
export function isOwnerRoot(token: string): boolean;
/** `/open/<id>` and `#<row>`: the member's own way in (4.10). */
export function openPath(id: ArtifactId, row?: string): string;
```

**`apps/shell/src/shell/nav.ts`** (changes):

```ts
export interface HistoryLike {
  // …as in 16.2, and:
  /** `path`: only from addressOf, checked with parseLocation or, for an owner address, its canonical form
   *  (windowHistory throws on any other). The URL of a link path is path + the window's own search + h; an owner
   *  address carries its own query (section 21). MemoryHistory ignores it. */
  pushState(state: unknown, h: string, path?: string): void;
}
export type NavEntry = { /* …as in 16.2, and: */ r?: string; b?: string; f?: string };
/** The run key: 8 of [a-z0-9]. */
export const NAV_RUN_RE: RegExp;
export function newRun(random: (n: number) => Uint8Array): string;
/** `run` absent: any run of `card` passes (a first open and a reload adopt the entry's run). */
export function isNavEntry(v: unknown, card: ArtifactId, run?: string): v is NavEntry;
export class PushGate {
  // …as in 16.2, and:
  /** A switch (ARCHITECTURE 9.13 item 8): true only with an activation, and fewer than NAV_GATE.burst allowed in
   *  burstMs. No fallback without a tap (DECISIONS 113): with no activation, or no userActivation, nothing switches.
   *  No merge, no reuse, no entry cap. An allowed switch counts in this gate's windows. */
  allow(): boolean;
}
export type NavDeps = {
  // …as in 16.2, and:
  /** The run of a card that a switch or a rebuild opens; a first open with no entry of this card makes one. */
  run?: string;
  /** `b` for every entry of this run (a switch): the label, "" for none. */
  label?: string;
  /** `f` for every entry of this run (a switch): the run of the card that it was switched to from. */
  from?: string;
  /** The row of a switch: the first entry's `h` is "#" + row, and the first port message's `at` gets `hit` once
   *  (ARCHITECTURE 9.13 item 6): `start()` gives it and uses it up; `frame()` shows it and does not. A view key
   *  (`e`) or a position in the entry drops it. */
  hit?: string;
  /** A switch target: `attach` reads and writes no top history until `enter`. */
  hidden?: true;
  /** The deck drives traversals with `pop`; the navigator adds no `onPop` listener. */
  deck?: true;
};
export class Navigator {
  // …as in 16.2, and:
  /** Whether `state` is an entry of this run. */
  owns(state: unknown): boolean;
  /** The deck's switch push: push the current entry with `path` and become the card on screen. False when the
   *  top pushState threw (then nothing changed). */
  enter(path: string): boolean;
  /** Before a switch push: write the current entry now, set last = cur.i, stop touching the top history. */
  park(): void;
  /** A traversal left this run: stop touching the top history; write nothing. */
  leave(): void;
  /** A traversal came to this run (`owns(state)`): become the card on screen and apply it as a popstate. */
  pop(state: unknown): void;
  readonly onScreen: boolean;
  /** `b` of the current entry, or null: the bar's label. */
  readonly label: string | null;
  /** `f` of the current entry: the run below this one, when a switch opened it. */
  readonly from: string | undefined;
  /** This run's key (the entries' `r`), "" for none. */
  readonly run: string;
  /** Runs after each push of the card on screen: the deck stops a kept card whose entries it removed. */
  onPush: () => void;
}
```

While `onScreen` is false the navigator follows ARCHITECTURE 9.13 item 4: `ui.pos` and `nav.replace` stay in memory
(written at `pop`), `nav.push` answers `{pushed: false, i}` (a view becomes a replace in memory), `nav.step` is
ignored, `back`, `save` and `detach` write nothing, and `frame` drops `d` in memory instead of the quiet `go(-1)`.
A push by the card on screen copies `r`, `b` and `f`. Without `deck`, `run`, `label`, `from`, `hit` and `hidden` (the
viewer, and every test of 16.3), the navigator behaves exactly as in 16.2.

**`apps/shell/src/shell/deck.ts`** (new; the cards of one tab, ARCHITECTURE 9.13):

```ts
export type DeckCard = {
  readonly id: ArtifactId;
  readonly token: string;
  readonly run: string;
  readonly shell: Shell;
  readonly nav: Navigator;
  readonly box: HTMLElement;
};
export type DeckDeps = {
  doc: Document;
  stage: HTMLElement;   // #stage
  history: HistoryLike; // windowHistory(window)
  location: Pick<Location, "pathname">; // a rebuild reads the path; the note's button assigns through noteView
  /** Builds a Shell and its Navigator for one card; the deck gives the callbacks below. */
  makeCard(at: { id: ArtifactId; token: string; run?: string; label?: string; from?: string; hit?: string;
    hidden: boolean }, hooks: CardHooks): { shell: Shell; nav: Navigator; box: HTMLElement };
  status(text: string | null): void;              // #status
  note(n: DeckNote | null): void;                 // #note, the toast since 24.4; `opening` turns the line on
  net(n: NetToast): void;                         // the toast's Offline and Back online (24.4)
  bar(label: string | null): void;                // #back; null hides it
  cold?(on: boolean): void;                       // the cold-open loader (24.5)
  clock: () => number;
  activation: () => boolean;
  random: (n: number) => Uint8Array;
  setTimeout(cb: () => void, ms: number): unknown;
  clearTimeout(t: unknown): void;
};
export type CardHooks = {
  status(text: string | null, key: StatusKey | null): void;
  welcome(): void;                       // the first welcome of this card's socket
  shown(): void;                         // the first frame is ready: nav.ready or NAV_REVEAL_MAX_MS after mount
  go(params: NavGoParams): void;         // nav.go from this card's current port
  visible(): boolean;                    // document visible and this card on screen
};
export type DeckNote = { text: string; action?: { label: string; path: string } };
/** The note's words and times (ARCHITECTURE 9.13 item 7). */
export const DECK_TEXT: { opening: string; notOpen: string; notShared: string; openAsMember: string;
  cannotOpen: string; back: string };
export const NOTE_MS = 4000;
export const NOTE_ACTION_MS = 8000;
export const OPENING_MS = 300;
/** The bar's label is cut to this many characters, with "…". */
export const BAR_LABEL_MAX = 40;
export class Deck {
  constructor(deps: DeckDeps);
  /** The first card, from the address (parseLocation). */
  start(id: ArtifactId, token: string): void;
  /** The card on screen. */
  readonly current: DeckCard | null;
  /** The live cards: on screen, kept, opening. At most 3, and 2 once the opening card shows. */
  readonly cards: readonly DeckCard[];
  /** The bar's button: write the current entry, then history.go(-(i + 1)); one entry more while an opening card
   *  has its entry (after its welcome, before its reveal). */
  back(): void;
  /** "Try again" on "No connection" (24.5): the card on screen connects again, with no reload. */
  retry(): void;
  /** Window events: message to every live card; online to every card; visibilitychange to every card (and save
   *  on hidden); pagehide and the shell page's Esc to the card on screen. */
  onWindowMessage(e: MessageEvent): void;
  onOnline(): void;
  onVisibilityChange(): void;
  onPageHide(): void;
  onEscape(): void;
}
```

The deck holds one `PushGate` for all switches of the tab (`new PushGate(clock, activation)`, apart from each
card's own gate). On `nav.go` it drops the call unless it comes from the card on screen and its current port, no
switch is opening, more than `NAV_GATE.gapMs` passed since the last allowed switch, `cardToken` and `addressOf`
give a token and an address, and `gate.allow()` is true.

The deck holds the only `onPop` listener. On a traversal it calls `pop` on the live navigator that owns the new
state and `leave` on the others; if none owns it and `cardAt(location, root)` and `isNavEntry(state, id)` pass, it
makes a card from the address and the entry (a rebuild; an owner address of another root reloads, section 21); if neither, it does nothing (the card on screen
keeps the entry, as in 9.12). A traversal while a card is opening stops that card first. Each switch passes the run
it came from to the new card's navigator (`from`, the entries' `f`), and the deck stops the kept card when the card
on screen pushes and the kept card's `nav.from` is the run of the card on screen (its entries are gone). The entry
keeps `f`, so this also holds for a kept card that a reload or a traversal rebuilt. Box classes: `card` always; `wait` while opening (with `inert` and
`aria-hidden`); `away` when kept (with `inert` and `aria-hidden`).

**`apps/shell/src/shell/app.ts`** (Shell): `ShellDeps` gains `go?: (p: NavGoParams) => void`, `welcome?: () => void`
and `shown?: () => void`. With `go`, the port message's `nav` gets `go: true`, and `dispatch` routes `nav.go` from
the current port to it (answer `null` at once). `welcome` runs once, at the first `welcome`. `shown` runs once, when
the first frame is ready (`nav.ready` of the current port, or `NAV_REVEAL_MAX_MS` after its mount). A Shell without
these deps behaves as in 16.2. `link.open` opens a window only while `visible()` is true: in the deck, only for the
card on screen in a visible tab (ARCHITECTURE 9.13 item 8).

**`apps/shell/src/shell/dom.ts`**: `cardBox(doc, stage): HTMLElement` (a `div.card`); `backBar(doc, before:
Element, onBack: () => void): (label: string | null) => void` (makes `<nav id="back" class="back">` with one
`<button type="button">`, `textContent` only); `noteView(doc, stage: Element, assign: (path: string) => void, timer?:
(f: () => void, ms: number) => unknown): (n: DeckNote | null) => void` (makes `<p id="note" class="note"
role="status" aria-live="polite">` as the first child of the stage, with an optional `<button>` that calls
`assign(path)`, disabled until `timer` fires after `NOTE_ARM_MS`, 500 ms, DECISIONS 116; shell.ts gives
`location.assign`, `timer` defaults to `setTimeout`). `domFrameHost(doc, box)` takes the card's box; `waitingFrame` stays inside it.
Since 24.4 `toastView` replaces `noteView`: the toast `<div id="note" class="toast">` and the line `#line`.
Since 24.5 `backBar(doc, stage, onBack, s?, timer?)` puts the pill in `#stage`, before the card boxes, and
`loaderView` adds the cold-open loader.

**`apps/shell/src/shell.ts`**: builds the `Deck` with `windowHistory(window)` and `makeCard` (one `Navigator` with
`deck: true` and one `Shell` with `go`, `welcome`, `shown` and `visible` from the hooks, `mountFrame:
domFrameHost(document, box)`); wires `message`, `online`, `visibilitychange`, `pagehide` and Esc to the deck;
`deck.start(loc.id, loc.token)`.

**`apps/shell/static/shell.css`**: `.card { position: relative }`; `.card.wait { position: absolute; inset: 0;
opacity: 0; pointer-events: none }`; `.card.away { position: absolute; inset: 0; visibility: hidden }`; `.back`
(one line above the stage, the button left, the label cut with `text-overflow: ellipsis`); `.note` (`position:
absolute` at the top of the stage, over the card on screen, so no frame moves; a contrast of at least 4.5:1; the
safe-area inset at its top when neither the status bar nor the bar shows). The order is `#status`, the bar,
`#stage`, and the note is the first child of `#stage`. The shell CSP keeps `style-src 'self'`: classes only.

**`apps/shell/src/rt/bridge.ts`** (changes): `navInfo` keeps `go: true` when the port message's `nav.go === true`
(any other value: no `go`), and keeps `at.hit` only when it matches `NAV_ROW_RE` and `at` has no `e` and no `pos`
(else it drops `hit` and keeps the rest of `at`). Today it rebuilds `{v, at}` and would drop `go`.

**`apps/shell/src/rt/nav.ts`** (changes): `enable` reads `nav.go` and `nav.at.hit`, and runs `showHit` (below) for
a frame with `hit` where it runs `restorePos` for a frame with `pos` (16.2); `runtime.ts` does not change. The click
listener of 16.2, before `classify`: an `<a>` or `<area>` whose raw `href` attribute, trimmed, matches
`NAV_LINK_RE` (ARCHITECTURE 9.13 item 1). A click with `isTrusted` false is prevented and sends nothing. A link to the own card with a row goes on as a `#row` link; without a row it is
prevented and nothing is sent. Another card: `ui.pos`, `preventDefault`, then `send("nav.go", {id, row?,
title?})`. Every other click on a `kartka:` link is prevented and sends nothing: with Ctrl, Cmd, Shift or Alt, the
middle button (the same listener on `auxclick`), `download`, before the port message, or without `go` (a 16.2 port
message). A click that a page handler prevented, and the right, back and forward buttons, are left alone. A
second listener on `window`, in the capture phase (`click` and `auxclick`), takes `kartka:` links only: it finds the
link in `composedPath()`, calls the native `preventDefault()`, puts its own `preventDefault` and `defaultPrevented`
on the event (they show only the page's cancel), and keeps the link in a `WeakMap`. The bubble listener reads the
link from there; if it has not run when the dispatch ends (a page handler stopped the propagation), a task after
the dispatch runs it (the fix stage, ARCHITECTURE 9.13 item 1).

```ts
/** The page's title for nav.go: white space collapsed, trimmed, cut to NAV_TITLE_MAX; undefined when empty. */
export function navTitle(doc: Document): string | undefined;
```

**`apps/shell/src/rt/hit.ts`** (new):

```ts
/**
 * Finds the element with id `row` now or within NAV_HIT_WAIT_MS (a MutationObserver on childList, subtree and the
 * id attribute), scrolls it to the middle of the viewport with no smooth scroll, marks it for NAV_HIT_MS
 * (data-k-hit and a CSSOM outline, old values and priorities restored; a WAAPI fade only without
 * prefers-reduced-motion), then calls `done`. The person's first wheel, touch, pointer or key event ends the wait
 * (restore.ts `waitFor`, which `restorePos` also uses); `done` also runs when the wait ends with no element. A frame
 * with innerHeight 0 looks for the row again at its first size change. Returns a stop function.
 */
export function showHit(doc: Document, row: string, done: () => void): () => void;
export const HIT_OUTLINE = "3px solid #f5a623";
export const HIT_OFFSET = "2px";
export const HIT_FADE_MS = 400;
```

rt sends `nav.ready` for a frame with `at.hit` only after `showHit` called `done`. A frame without `hit` is as in
16.2.

**`apps/shell/src/viewer/app.ts`**: the viewer's Shell gets `go`: the gate (`deps.activation` through
`PushGate.allow`, with no fallback since DECISIONS 113), one request at a time, then `ui/open-link` with
`openUrl(id)` and `#<row>`; no `welcome` and no
`shown` (one card). Nothing else in the viewer changes.

**`apps/core/test/nav-link.test.ts`** (new; core module): `NAV_LINK_RE` against `KARTKA_LINK_RE` and
`parseKartkaLink` on a list of hrefs (good ids with and without rows, an upper-case id, 11 and 13 characters, a row
of 64 and 65, `kartka://`, a query, white space at both ends), and `NAV_TITLE_MAX === TITLE_MAX`.

**`apps/core/src/mcp/guide.ts`** (mcp): the base bullet of "Page rules" and the topic `links` become the texts below.
The comment above `LINKS` says that a tap opens the card in place (9.13). No other topic, enum or tool changes.

The base bullet (289 bytes; 308 before):

```
- Link to your other pages with <a href="kartka:ID"> (kartka:ID#ROW for one row); it holds no token. A link to
  this page then also opens that page if it has <meta name="kartka-reach" content="view">: a tap opens it in
  place, Back returns, AI chats read it too. guide {topic: "links"}.
```

The topic `links` (2,108 bytes with `LINKS_MAX` 100 and `ASSET_ENTRY` `index.html`; 2,041 before; cap 2,112):

```
# Links between your pages

Write <a href="kartka:ID">Borscht</a>, or kartka:ID#ROW to point at one row (ROW: 1-64 of A-Z a-z 0-9 _ -).
ID is a page id from kartka_list. Every kartka:ID in the version's text files counts: in HTML, in a JSON island
value, in a script. At most ${LINKS_MAX} pages count, in the order they first appear. A link holds no token: it
is safe in a page.

In the browser
- A tap opens the linked page in place, at the element with id ROW (also one a script adds), marked for 2 s.
  Back returns to this page as it was.
- Only <a href> opens pages, not location or window.open.
- A page they cannot open: a short note, no change. In Claude chat a tap opens the browser.

Who opens a linked page
- A person with a link to this page opens a linked page through it, at their link's level or lower.
- The linked page must agree: its ${ASSET_ENTRY} has <meta name="kartka-reach" content="view">, or "data" to also
  let them change its data and upload files. Without it, links open the page for nobody.
- The member who adds a link must be able to open the linked page; the link stays theirs while it is in the page.
  To take it over, publish without it, then add it again.
- An owner of this page who is also an owner of the linked page opens it with full rights.
- One step only: from a linked page, a person reaches only this page and the pages that this page links to.
- Only the current version's links count. link_revoke, kartka_trash, member with remove: true and a publish
  without the link close the linked pages at once.

Example: a shopping list and recipes
1. Publish the recipes with <meta name="kartka-reach" content="view"> and id="borscht" on that recipe.
2. Publish the list with links: [{person: "Alice", level: "data"}]; next to beets put
   <a href="kartka:r7m2k9q4x1ba#borscht">Borscht</a>. Alice taps it; Back returns her to the list where
   she was.

kartka_publish and kartka_edit warn in agent_view about links that you added: unknown_card (not a page you can
open), not_yours (another owner's page: it works only while you can edit it), not_reachable (no kartka-reach meta).
```

Dropped from the topic to keep it under its cap: "a link added to a page that has 100 opens nothing" (the line
"At most 100 pages count, in the order they first appear" says it), "For now only their AI chat does (the text view
lists the URLs); the browser does not yet", and the example's JSON island and its last sentence. ARCHITECTURE 4.11
keeps every rule.

### 17.3 Tests

**Unit** (`apps/shell/test/dom/deck-units.test.ts`, new):
- `cardPath`: a link root (`/<B>/<A>~<R>/`), an owner root (`/open/<B>?via=<A>` since decision 118), from a follow card to a
  third card (`/<C>/<A>~<R>/`: still A, one hop), from a follow card to A (`/<A>/<R>/`), to the card on screen
  (null), a token that is not a path token (null), and the result passes `parseLocation` and `tokenShape` in each
  case.
- `isOwnerRoot`: a link token, an owner token, a follow token with each root kind. `openPath` with and without a row.
- `PushGate.allow` (DECISIONS 113): with an activation up to the burst in `burstMs`, then again after it; with no
  activation never, after any gap or window; a missing `userActivation` never.
- `newRun` matches `NAV_RUN_RE`; `isNavEntry` with `run`: another run refused, no `r` is run `""`, `b` of 201 code
  units refused, an entry of 16.2 (no `r`, no `b`) still passes without `run`; `f` passes only as a run key (not `""`,
  not an array), and a switch from the run `""` writes no `f`.
- `Navigator` with `deck`, `hidden`, `run`, `label` and `hit` over `MemoryHistory`: `attach` hidden touches nothing;
  `enter` pushes one entry with `r`, `b`, `h = "#<row>"`, and the first `start()` gives `at.hit` (the row) once,
  then never again (`frame()` shows it before and uses nothing up; a view key drops it);
  `park` writes the position and sets `last`; while not on screen a push is refused, a step ignored, `ui.pos` kept
  in memory and written at `pop`; `pop` with the same view fires no `nav.state` with another `e`; a push copies `r`
  and `b`; `from` puts `f` on the first entry and on each push, and a rebuild reads it back from the entry; a
  `frame` at a dialog entry while hidden drops `d` and calls no `go`.
- CHECKS `nav.go`: good params; an extra key; a bad id; a row of 65 and one with `.`; a title of 201 code units; a
  title that is not a string.

**DOM** (happy-dom; `apps/shell/test/dom/rt-go.test.ts`, `rt-hit.test.ts`, `shell-deck.test.ts`,
`viewer-go.test.ts`, new):
- rt intercept (`rt-go.test.ts`): with `go`, a click on `kartka:<B>` and `kartka:<B>#row` sends `ui.pos`, then one
  `nav.go` with the id, the row and the title, and is prevented; ` kartka:<B> ` (white space) works; `KARTKA:…`,
  `kartka://…`, `kartka:<B>?x`, `kartka:<B>#a.b` and a 13-character id send nothing and are not prevented; a
  click with `isTrusted` false (happy-dom's default; the other cases set it to true) is prevented and sends nothing;
  Ctrl, Cmd, Shift, Alt, the middle button (`click` and `auxclick`) and `download` are prevented and send nothing;
  a click the page prevented and the right, back and forward buttons are left alone, and `auxclick` on other links
  is not prevented; `target="_blank"` still sends `nav.go`; `<area href>` works; a script-set `href` works; the own
  card with a row acts as `#row` and without a row sends nothing; `location.assign("kartka:…")` sends nothing.
  Without `go` (a 16.2 port message, a `go` other than `true`, no `nav`) and before the port message, a `kartka:`
  click is prevented and sends nothing; after the port message the same tap sends `nav.go`. The 16.5 row of
  `rt-nav.test.ts` checks the same prevent. A page handler that stops the propagation (on the link, on its row,
  `stopImmediatePropagation`): the native action is cancelled (`dispatchEvent` answers false), the handler sees
  `defaultPrevented` false, and `nav.go` comes after the dispatch; a stop and a `preventDefault` (Vue's
  `@click.stop.prevent`) send nothing; a modified click with a stop sends nothing; a `#row` link and a link to
  another file under a stop are not cancelled. A link in an open shadow root sends `nav.go`, and the page's
  `preventDefault` there still counts (happy-dom does not retarget, so probe case 26 checks the shadow root).
  `navTitle`: white space, 300 characters, empty.
- Hit (`rt-hit.test.ts`): a row that is there; a row that a script adds after 1 s (found); one that never comes
  (`done` at 5 s, no mark); the first wheel or key ends the wait; the mark: `data-k-hit` and the outline for 2 s,
  then the old inline `outline` and its priority back; with `prefers-reduced-motion: reduce` no `animate` call; no
  style attribute written other than through CSSOM; `nav.ready` only after `done`; a frame with `innerHeight` 0 marks
  nothing until its first size change (`rt-restore.test.ts` has the same case for a restore).
- Address builder and switch (`shell-deck.test.ts`, the real Shell and Deck with a fake socket per path, a fake
  frame host and a fake top history with paths):
  - From a link root: a `nav.go` gives a socket at `/ws/<B>` with `<A>~<R>` in the subprotocol list; nothing is
    pushed before `welcome`; after it, exactly one push with path `/<B>/<A>~<R>/#row` and `r`, `b`, `i = 0`.
  - The same from an owner root (since section 21 the pushes are `/open/<B>?via=<A>` and `/open/<A>`, and no top
    URL holds the owner token); from the follow card B to C (`<A>~<R>` again) and to A (`/<A>/<R>/`); to the card
    on screen (nothing).
  - Kept-frame stack: A → B keeps A's box (`away`) and frame; Back shows A's same frame with no new socket and no
    `nav.state` with another `e`; Forward shows B's same frame; A → B → C stops A (its socket closes, its box goes)
    and keeps B; Back from C shows B at once; Back again rebuilds A from the path and the entry, at its position; a
    push on A while B is above stops B; after a top reload on B (a second deck on the same top history) Back
    rebuilds A, and a push on A still stops B (its entries carry `f`).
  - Back bar: the deck cleans the title (control and bidi characters and U+200B go, emoji joiners stay, white space
    collapses; a blank title says "‹ Back").
  - A `nav.go` while the tab is hidden does nothing (no socket, no card). In chat (`viewer-go.test.ts`) a hidden
    viewer sends no `ui/open-link`.
  - Back bar: hidden on the first card; shown on B with the title, cut to 40 with "…", "‹ Back" with no title;
    `textContent` only (a title with `<b>` shows as text); its click writes the entry, then `go(-(i + 1))` with
    `i` = 0 and with two views of B open; hidden again on A; a click while the next card has its entry but does not
    show yet (after `welcome`, before `nav.ready`) calls `go(-2)` and lands on the entry before this card, and the
    opening card stops.
  - Errors: `bye revoked` before `welcome` gives the note "This card is not open to you.", no push, B's box gone, A
    on screen and its status unchanged; `failing` or no `welcome` in `NAV_GO_MAX_MS` gives "Cannot open the card.
    Try again."; an owner root gives "This card is not open through links." and the button to `/open/<B>#row`
    (`location.assign` only on its click, and only `NOTE_ARM_MS` after it shows); "Opening…" after 300 ms, gone at the reveal; the waiting card's
    "Loading…" never reaches `#status`.
  - Gate: one gate for the tab; with no activation nothing switches, also after `NAV_GATE.gapMs` and on the new
    card (DECISIONS 113), and a tap then switches; with activation, the card B that just opened can switch to C
    after `NAV_GATE.gapMs` (the limit of ARCHITECTURE 15, tested so that a change is seen), and without it cannot; a second `nav.go` while one waits is dropped; a
    `nav.go` within `NAV_GATE.gapMs` of the last switch is dropped; a `nav.go` from the kept card's port, from a
    draining port, or from the waiting card is dropped; a `popstate` while B waits stops B with no note.
  - Sockets and visibility: the kept card's socket stays open; its `visible()` is false, so a content token
    refresh waits; at Back it gets `onVisibilityChange` and refreshes.
  - Skew: a page that never sends `nav.ready` (an rt from before 9.12; the 9.12 rt sends it) shows at
    `NAV_REVEAL_MAX_MS`; with a port message of an old shell (no `go`) the new rt prevents a `kartka:` click and
    sends nothing (`rt-go.test.ts`).
  - Safety: no message to any frame and no frame `src` holds a token other than the frame's own content token;
    `nav.go` answers `null` for a refused and for a good target alike; `link.open` opens a window for the card on
    screen only, not for the kept card's page and not for a card that is opening.
- Chat (`viewer-go.test.ts`): `nav.go` with activation sends one `ui/open-link` with `openUrl(B)#row`; a second while
  the first has no answer sends nothing; without activation nothing, also after the gap, and a tap then sends one; the card's memory
  history does not change.

**Guide tests** (mcp module, `mcp-tools.test.ts`): the links test ("one bullet in the basics, the topic with the
example…") flips. The topic contains "A tap opens the linked page in place", "Back returns to this page as it was",
"Only <a href> opens pages" and "In Claude chat a tap opens the browser"; it no longer contains "the browser does
not yet." and the `not.toMatch(/\btap|click/i)` check goes; the basics contain "a tap opens it in place, Back
returns, AI chats read it too." and no longer "not yet in the browser."; every other check stays, and the cap stays
2,112 B. `mcp-budget.test.ts` needs no new
cap: the base shrinks by 19 B (6,715 B of its 6,805 B cap).

**Browser probe** (`apps/shell/test/browser/nav-probe.ts`, cases 18 to 26; `docs/DEV.md` 2). The fake socket answers
per card id and token (DEV 2); fixture cards: the list A (a long list, a text field, links to B with a row, to C, to
R and to S, and three more links to B for case 26), the recipes B (the row `borscht` added by a script 1.5 s after load, a link to C and one back to A), C,
a refusing card R and a silent card S.
18. Tap the link to B (CDP touch) on A scrolled to 2,000 px with a word typed in the field: one new top entry with
    B's follow path; B shows at the row; Back (the top's `history.back()`) shows A within one frame: the same
    frame (a marker variable in A's page survives), `scrollY` 2,000 ± 2, the word still in the field, no new socket
    for A, and the top document's activation is still active at B's push (Chromium's Back skip needs it); the
    mouse's back button on B lands on A's entry, not past it (headless Chromium has no toolbar; its Back button is
    checked by hand).
19. Forward shows B's same frame at its scroll; then the bar's button returns to A, with two views of B open first.
20. The row: found 1.5 s after load, in the middle of the viewport, `data-k-hit` for about 2 s and then gone; again
    with `Emulation.setEmulatedMedia` `prefers-reduced-motion: reduce`: `document.getAnimations()` is empty.
21. A top reload on B: the bar shows; Back brings A back from its entry at its scroll (a rebuild); the probe prints
    whether Back across paths came as `popstate` or as a new load of the shell page.
22. Refusals: the link to R leaves A on screen with the note, the top history length and entry unchanged, one box in
    `#stage`, and the frame on screen at the same place and size while the note shows (the note lies over its top); the link to S gives "Cannot open the card. Try again." after 10 s and pushes nothing; with an owner
    token for A the note has "Open as member" (not clicked).
23. A → B → C → Back → Back: C's socket opened with `<A>~<R>`; A stopped when C showed; Back to B is instant; Back to
    A rebuilds it; from B the link back to A opens `/<A>/<R>/`.
24. Version skew and the native cases: the old `shell.js` and `rt.js` of `e5bf50c` (`KARTKA_OLD_NAV_BUILD`, a second
    old tree; cases 9 to 12 keep `KARTKA_OLD_BUILD` at `7578a64`) with the new rt, and the new shell with that old
    rt, and the old shell with the old rt (the deployed build): with the new rt a tap on a `kartka:` link changes
    nothing (no entry, no frame, no socket, no error in the console). The old rt leaves the tap native, with the old
    shell as with the new one: the frame becomes an error page in a new entry, and Back brings the card back; the
    probe checks that the new shell does the same as the deployed build. Navigation inside the card still works in
    each. With the new shell and rt, an Alt, Ctrl, Cmd or Shift click and a middle click open no new target, switch
    nothing and keep A's frame; a `target="_blank"` `kartka:` link opens B in place; the probe prints what
    `location.assign("kartka:…")` does (measured: an error page in a new entry; Back brings the card back).
25. The gate: a page script calls `a.click()` on a `kartka:` link 5 times with no tap: no switch; a page script
    that took the port (`e.ports[0]` of the port message) posts `nav.go` 5 times in 1 s with no tap: no switch and
    no entry (DECISIONS 113); two taps 200 ms apart: one switch; C posts `nav.go` 1.2 s after it shows, with no new
    tap: the probe prints whether it switched (the chain of ARCHITECTURE 15, within the tap's activation); in a new
    tab with no tap at all, A's page posts `nav.go` once: no switch and no entry; then a tap switches to B, and the
    mouse's back button on B must land on A (its press is itself an activation, so the toolbar's Back stays to
    verify by hand).
26. A `kartka:` tap that a page handler keeps from rt's bubble listener (the fix stage): `stopPropagation()` on the
    link, `cancelBubble = true` on its parent, and a link in an open shadow root. Each tap opens B in place with one
    entry and B's path; Back shows A's same frame, which never left the card; the page's handlers saw
    `defaultPrevented` false. A link whose `onclick` returns false opens B too (the limit of ARCHITECTURE 9.13 item
    1: rt does not see that cancel).

Each case also checks that no frame `src`, no `postMessage` to a page and no top entry's state holds a token other
than the frame's own content token (a link's follow token is only in the top path and the socket's subprotocol
list). With an owner root (cases 18o, 21o, 23o and 27, section 21) no top URL, no tab history entry and no byte of
the page holds the owner token either.

### 17.4 Rules

- No server change: the title for the bar comes from the page (`nav.go` `title`). If the build finds a server change
  unavoidable, it stops and says why.
- No new `kartka` page method and no change to `KARTKA_D_TS` or the `api` topic (71 B of headroom there).
- rt never sets a style attribute or inserts a `<style>`: CSSOM only. The shell uses classes only (`style-src
  'self'`).
- The shell never builds a top path from page text: only `addressOf` (a checked id and the shell's own token; an
  owner token never stands in it, decision 118) and `openPath` (a checked id and row). Every top history call is in
  a `try`.
- One switch at a time; the gate decides at `nav.go`; the push happens at `welcome`; nothing is pushed for a refusal.
- Size budgets, minified, against `e5bf50c` (`rt.js` 42,503, `shell.js` 45,660, the viewer 60,449): `rt.js` +1,500
  at most, `shell.js` +5,000, the viewer +800. The rt size pin in `apps/shell/test/dom/rt.test.ts` (42,600) moves to
  the measured size rounded up to the next 100 bytes, and the build reports the three sizes. If a budget is missed,
  the build reports it and cuts nothing in the guide or the tests to meet it; the owner decides. Measured by the
  build stage (`rt.gen.ts` and `viewer.gen.ts` as `build.ts` prints them, `wc -c static/shell.js`): `rt.js` 44,118
  (+1,615: 115 over the budget; `hit.ts` 0.8 KB, the `kartka:` click 0.5 KB), `shell.js` 50,511 (+4,851), the
  viewer 59,819 (−630). Measured after the integration stage: `rt.js` 44,157 (+1,654: 154 over the budget; +20 for
  the wait of a frame with no size, 9.12 "Scroll and view restore", and +19 for `preventDefault` on every `kartka:`
  click that opens no card, 9.13 item 1, both found by the probe), `shell.js` 50,511 (+4,851), the viewer 59,819
  (−630). With `#` names only in `Deck` and `Navigator`: `shell.js` 53,326 (+7,666) and the
  viewer 62,702 (+2,253); with none, `shell.js` 54,412 (+8,752). Measured after the fix stage: `rt.js` 44,556
  (+2,053: 553 over the budget; +399 for the capture listener that cancels a `kartka:` click whose propagation a
  page handler stops, 9.13 item 1), `shell.js` 50,657 (+4,997: 3 under the budget; +146 for `link.open` only on
  screen, the bar's extra step and `f` in the entries), the viewer 59,927 (−522). Measured at the release (after the re-review): `rt.js` 44,556, `shell.js` 50,796 (+5,136:
  136 over the budget; +139 for the visible-tab check of `nav.go` and the bar title's cleanup), the viewer 59,949
  (−500; +22 for its visible check). The rt size pin was 44,600. The budgets are the owner's decision (16 item 51).
  The trim stage (section 18) makes them 43,634, 49,209 and 57,165; the pin is 43,700.
- Guide budgets: the base does not grow (it shrinks by 19 B); the topic `links` stays at most 2,112 B; tools/list
  does not change.
- The 16.2 and 16.3 behaviour holds for one card: every test of section 16 passes unchanged, except the 16.5 row of
  `rt-nav.test.ts`, which now runs with a 16.2 port message (no `go`) and expects the `kartka:` click prevented
  (the integration, ARCHITECTURE 9.13 item 1), and the expected port messages and first
  entries: the port message of the link shell and of the viewer now has `go: true` (`shell.test.ts`,
  `viewer.test.ts`, `viewer-nav.test.ts`, `viewer-bridge.test.ts`), and the link shell's first entry has `r`
  (`shell.test.ts`).
- Private class members in the shell and the viewer (`Shell`, `Navigator`, `PushGate`, `MemoryHistory`,
  `Connection`, `DocCache`, `Deck`, the viewer's new `go` state) have `#` names: esbuild shortens those and keeps
  `private` names whole. No test reads them. Since the trim stage (18.2) also the viewer's `Viewer`, `HostRpc`,
  `ViewSession` and `Theme`. rt has no `#` member (18.1): its classes keep `private`.

## 18. The trim stage (2026-12-23)

The stage of ARCHITECTURE 16 item 52 and decision 112: smaller bundles and a smaller guide base, with no change of
behaviour. One builder, no new module; the owners of section 12 hold.

### 18.1 Rules

- Every test keeps its assertions. Only these change: the rt size pin (`apps/shell/test/dom/rt.test.ts`, 43,700),
  `GUIDE_DEFAULT_MAX` (6,214 B) and `GUIDE_TOPIC_MAX.limits` (2,138 B) in `apps/core/test/mcp-budget.test.ts`, each
  cap the measured size plus 71 B. New tests may come.
- Nothing that a page can reach changes in rt: the names and members of `Bridge`, `Store`, `DocRef` and the
  snapshots, the frozen objects, the use of `Object.freeze` at call time. So rt gets no `mangleProps` and keeps
  `private` in `Bridge` and `Store`.
- rt keeps its syntax floor: no `#` class member in any rt class, `Local` included. rt had none before this stage;
  a `#` method needs Safari 15 or Firefox 90 to parse, and rt also runs at top level with no shell before it (the
  page renders without data), where a parse error would stop all of it. `rt.test.ts` checks the built rt.
- `MANGLED_PROPS` (`apps/shell/scripts/build-lib.ts`) lists the property names that `shell.js` and the viewer
  shorten. A name goes on the list only if it lives inside one bundle: not a key of the wire, of `history.state`,
  of `localStorage`, of `window.name` or of a `postMessage`; not a DOM or JS name; not a word of
  `packages/proto/src`, `apps/core/src` or rt (`apps/shell/src/rt/` and `rt.ts`: the frame's side of the bridge,
  built without `mangleProps`); never quoted in `apps/shell/src`. `build.ts` checks the last two at each build
  (`mangleConflicts` over `MANGLE_SHARED` and `MANGLE_OWN`) and fails with the name; `build-lib.test.ts` also checks
  the TS lib files. The check does not see an unquoted key of `history.state`, `localStorage`, `window.name` or the
  chat host's messages inside the shell code: those need the review of each new name. Mangled names differ between
  builds, so data that one build writes and another reads must never use a listed name. `onPop` and
  `onWindowMessage` are not on the list: rt has both words.
- The bundles get a second esbuild minify pass with the same target (es2022). No other minifier.
- Sizes: `rt.gen.ts` and `viewer.gen.ts` as `build.ts` prints them, `wc -c static/shell.js`; gzip with
  `gzip -9 -c < file` (from stdin, so no file name in the header).

### 18.2 Files

| File | Change |
|---|---|
| `packages/proto/src/data.ts`, `apps/core/src/tokens.ts`, `packages/proto/src/ids.ts` | `PATH_MAX_LENGTH`, `UPLOAD_BYTES_PER_DAY_MAX`, `TOMBSTONE_TTL_MS`, `FILE_MAX_BYTES`, `OWNER_TTL_S`, `CONTENT_TTL_S` and `BASE64URL` are literals with the formula in a comment; `/* @__PURE__ */` on `DELETE_FIELD`'s `Object.freeze` and on the token encoder. A bundle that does not use them drops them. |
| `packages/proto/src/ids.ts`, `guards.ts`; `apps/shell/src/shell/bridge.ts` | `matches(re)`, one string guard factory: `isArtifactId`, `isLinkId`, `isMemberId`, `isFileId`, `isRevision`, `isPathSegment`, `isNavKey`, `isNavZoom`. Each call carries `/* @__PURE__ */`, so an unused guard goes. |
| `packages/proto/src/ws.ts`, `guards.ts`; `apps/shell/src/shell/app.ts` | `Infinity` for `Number.POSITIVE_INFINITY`. |
| `apps/shell/src/rt/nav.ts` | `getters` (both `state` getters, install and `stop`), `replaceView`, `on` (window listeners with the abort signal), `asOwn` (rt's own address changes), `nextKey`, `busy`. `NavControl.classify` goes (no caller). |
| `apps/shell/src/rt/errors.ts`, `bridge.ts`, `db.ts`, `local.ts` | `rejectWith(code, message?)` for `Promise.reject(new KartkaError(…))`. `Bridge` gets no new member. |
| `apps/shell/src/rt/base.ts`, `dom.ts`, `local.ts`, `values.ts`, `kv.ts`, `images.ts`, `snap.ts` | `isWeb(u)`, `copyOut(v)`, a table for the five image property setters, one snapshot `metadata` builder. `Local` keeps TS `private` (18.1). |
| `apps/shell/src/shell/app.ts`, `deck.ts` | `#notify(method, params)`; `Deck#endOpening`. |
| `apps/shell/src/viewer/app.ts`, `host.ts`, `session.ts`, `theme.ts` | `#` members for every TS `private` one. |
| `apps/shell/scripts/build-lib.ts`, `build.ts` | `MANGLED_PROPS`, `MANGLE_SHARED`, `MANGLE_OWN`, `mangleRegExp`, `mangleConflicts`; the check, `mangleProps` for `shell.js` and the viewer, and `reminify` (the second pass) for all three bundles. `shell.js` is now written by `build.ts` after the second pass. |
| `apps/core/src/mcp/guide.ts` | The texts of 18.3. |

### 18.3 The guide texts that change

The base (6,143 B; was 6,715 B). Each line as the trim stage left it (decision 115 changed some again; see the
end of this section):
- The intro: "An artifact is a static web page (index.html plus optional files). People open it by a personal link on
  any device. What they enter is saved in its database and shown live to everyone who has it open. You read and
  write the same data with the data_* tools."
- `CARD_NOTE`: "…under 500 px tall it shows whole, else its top with an Open fully button. Put what matters first.
  …" (all its pins hold; 300 B at most).
- "Nothing to include: the global `kartka` is loaded first in <head>." The runtime example has no alignment spaces
  before its comments.
- "Paths: up to 8 segments of A-Z a-z 0-9 _ -. An even count is a document ("tasks/t1"), an odd count a collection.
  …" (the 1–128 characters of a segment: `api`).
- "Failures reject with KartkaError; branch on .code: conflict, forbidden, too_large, offline, not_found, invalid,
  rate_limited, expired, revoked. window.claude.use is kartka.use. All types: guide {topic: "api"}." (every code
  stays in the base)
- "## Page rules (the CSP enforces them; a violation just fails)"; "… form submission (handle submit and call
  preventDefault). …"
- "Images from other https sites work when the full URL is written in the page's HTML, CSS or JS (a raster-only
  image proxy). In JS set them by property or setAttribute: one inserted by innerHTML is blocked once (an error
  event) first." (an SVG from another site does not work: the base still says so)
- "Never put secrets, API keys or kartka links in a page: everyone with a link can read it. kartka_publish refuses
  them." (the `tools` topic names `secret_detected`).
- "## Limits": "index.html is required; at most 100 files and 250 MB per version." and "Inline files ({path, text},
  {path, base64}): 2 MB each; bigger media (up to 25 MB): guide {topic: "upload"}." The path rule and the line on
  files opened directly go to `limits`; the `rate_limited` line stays.
- "## More": `"api": the full kartka.d.ts.`, `"data": versions, conflicts, change feeds, paging, large documents.`,
  `"upload": photos, videos and big files from your shell.`, `"limits": sizes, file paths, files opened directly,
  image proxy, daily ceilings, the exact CSP.` (it names each detail that moved there); the `tools`, `links` and
  `nav` lines stay.

The topic `limits` (2,067 B; was 1,787 B), under "Per version": the path line ends "Paths: up to 256 characters,
segments of letters, digits and "._-" joined by "/", not starting with "_"."; two new lines: "Opened directly, a file
that is not HTML, an image, audio or video downloads; loading it from the page works." and "Images from other https
sites: raster images up to 25 MB, at most 500 URLs per version."

**Decision 115** (ARCHITECTURE 16 item 55; the base 6,139 B, `limits` 2,179 B, `nav` 3,460 B). The listener of
"Page runtime" is now this text (the shell test cuts it out from the line that starts `db.collection(` to the line
`});`). `README.md`, "Runtime", shows the same statement, line for line:

```js
db.collection("tasks").where("done", "==", false).orderBy("at").onSnapshot((snap) => {
  const ids = new Set(snap.docs.map((d) => "t-" + d.id));
  for (const li of [...list.children]) if (!ids.has(li.id)) li.remove();
  snap.docs.forEach((d, k) => { // in place: scroll and focus stay
    const id = "t-" + d.id, li = document.getElementById(id) ?? document.createElement("li");
    li.id = id; li.textContent = d.data().title;
    if (list.children[k] !== li) list.insertBefore(li, list.children[k]);
  });
});
```

`getElementById` is case-sensitive in every mode; an ID selector (`querySelector("#t-…")`) is not in a page
without a doctype opened by link (quirks mode; a chat card's srcdoc frame never is), and data ids are
case-sensitive.

The other lines that change, as they now read:
- The `update` line: `await db.doc("tasks/t1").update({ done: true }); // { ifVersion: d.version } writes only
  if unchanged` (a query snapshot has no `version`).
- The intro: "An artifact is a static web page (index.html plus optional files). People open it by a personal link.
  What they enter is saved in its database and shown live to everyone who has it open. You read and write the same
  data with the data_* tools."
- "Make and share", steps 3 and 4: "3. To change the page: kartka_read {ref, find: "<text>"} shows where it is; then
  kartka_edit {ref, base_version, edits: [{old, new}]}. A stale base_version fails with conflict." and "4. To see
  what people entered: data_query {ref} lists the collections; then data_query {ref, collection}." (the tool
  descriptions of `kartka_edit` and `data_query` say "each old exactly once" and `since`).
- "Page rules": "… Plain <a href="https://..."> links open in a new tab." and "Images from other https sites work
  when the full URL is written in the page's HTML, CSS or JS (a raster-only image proxy). In JS set them by
  property or setAttribute."
- "## Limits": "At most 100 files and 250 MB per version." and "Inline files ({path, text}, {path, base64}): 2 MB
  each; bigger media: guide {topic: "upload"}." (the intro and step 1 say that index.html is required).
- "## More": the lines "api" and "upload" go. The base points to them where they are needed (`All types: guide
  {topic: "api"}.` and `bigger media: guide {topic: "upload"}.`); the lines "data", "tools", "limits", "links" and
  "nav" stay.
- The topic `limits`, "Per version": the images line ends "… at most 500 URLs per version. In JS set them by
  property or setAttribute: one inserted by innerHTML is blocked once (an error event) first."
- The topic `nav`, "Scroll": the rows bullet and its example now read as below. The example has the lines of the
  base's listener in the same order, so gone rows go first and a deletion moves no other row (the shell test cuts
  the lines after "when data changes:" and runs them as the body of the base's listener):

```
- Put ids on rows ("t-" + data id, so no other element matches) and update rows in place by id; do not
  rebuild a list. Remove gone rows first: a moved row loses the focus. The browser then keeps the visible
  row still when data changes:
const ids = new Set(snap.docs.map((d) => "t-" + d.id));
for (const li of [...list.children]) if (!ids.has(li.id)) li.remove();
snap.docs.forEach((d, k) => {
  const id = "t-" + d.id, li = document.getElementById(id) ?? document.createElement("li");
  li.id = id; li.textContent = d.data().title;
  if (list.children[k] !== li) list.insertBefore(li, list.children[k]);
});
```

### 18.4 Tests and sizes

- New: `apps/core/test/literals.test.ts` (each literal equals its formula; the base64url alphabet of link and member
  ids); `MANGLED_PROPS` in `apps/shell/test/scripts/build-lib.test.ts` (no TS lib word, safe for the sources, rt
  read as shared, the guard's own cases, whole names only); in `apps/shell/test/dom/rt.test.ts`, no `#` member in
  the built rt; `apps/shell/test/dom/viewer-built.test.ts` (the built viewer document's
  script under happy-dom with the real rt as the page: the handshake, `viewer_open`, the socket, the frame's port
  and data both ways). Before this stage no test ran the built viewer.
- Measured with the example config (bytes, gzip -9 in brackets): `rt.js` 43,634 (16,708), `shell.js` 49,209
  (17,212), the viewer 57,165 (19,833); before 44,556 (16,755), 50,796 (17,615), 59,949 (20,563). The guide base
  6,143 (3,041; before 6,715 and 3,260), `limits` 2,067 (944); the other topics as in 17.
- core 1,028 tests and shell 577 pass; the browser probe passes 26 of 26 (`docs/DEV.md` 2) after each group of
  cuts and after the review fixes, the skew cases 9, 10 and 24 included.
- Decision 115 (ARCHITECTURE 16 item 55) adds five tests:
  - `apps/shell/test/dom/bridge-integration.test.ts`, "the guide's examples as a page (decision 115)", two tests:
    the listener statement cut out of `guideText()`, and the rows example of `guideText("nav")` as the body of the
    same listener, each runs as the page's script with the real rt and the real shell. Rows follow the shell's
    query order. Row c keeps its element and its focus when an earlier row leaves the query, when a new row sorts
    first, when another row is deleted and when its own text changes. After a new order the rows are right and c is
    the same element. They fail against the old `replaceChildren` example and against the old rows example of
    `nav`, which removed gone rows last. A third test: `README.md` holds the base's listener statement and no
    `replaceChildren`.
  - `apps/core/test/mcp-budget.test.ts`, "keeps the guide base within 6 KiB (decision 79), apart from its cap": at
    most `GUIDE_BASE_TARGET` (6,144 B), with a message that says to cut or to move a detail with a pointer, and not
    to raise the target. `GUIDE_DEFAULT_MAX` is 6,210 B (6,139 + 71), `GUIDE_TOPIC_MAX.limits` 2,250 B (2,179 + 71),
    `GUIDE_TOPIC_MAX.nav` 3,531 B (3,460 + 71; the same cap in `mcp-units.test.ts`).
  - `apps/core/test/mcp-units.test.ts`, "the runtime example updates rows in place by id; what the base said in
    fewer words stays reachable (decision 115)": the main lines of the example, no `replaceChildren` and no
    `querySelector` in the base, the removal line in `nav` and no `lastElementChild` there, and each line or pointer
    that a cut relies on, in the base and in the topics `limits`, `tools` and `data`.
  Measured: the guide base 6,139 (3,042), `limits` 2,179 (1,011), `nav` 3,460 (1,625); the other topics do not
  change. core 1,030 tests and shell 580 pass.

## 19. Separate rate budgets (2026-12-23)

ARCHITECTURE 16 item 54 and decision 114. One builder, no new module; the owners of section 12 hold. Each link, and
each member for its owner tokens, gets three budgets of LINK_RATE_LIMIT calls per LINK_RATE_PERIOD_S: its reads,
the follows through it, and its preview title (ARCHITECTURE 9.10 step 10).

### 19.1 Rules

- The keys of the reads (`l:<linkId>`, `m:<mid>`, and `<id>:` before them in the binding) do not change.
- Every key keeps the `l` or `m` of its root: a `linkId` and a `mid` share one alphabet and length.
- The binding, its config and the answers past a limit do not change. No DO schema change, no stored state.
- Every count comes after the access checks, and `vouch` counts before the edge check, so no answer past a limit
  tells anything new. A refused call is not counted.
- A preview title through a follow URL is a follow: every call that A's `vouch` counts is in the follow budget.
- The RPC change is additive: an old DO ignores `preview` and counts a read; `vouch`'s options keep their shape.

### 19.2 Files and signatures

| File | Module | Change |
|---|---|---|
| `apps/core/src/agent/limit.ts` | agent view | `RateBudget`, `RateRoot`, `budgetKey(root, budget = "read")`; `rateKey` and `takeSlot` take an optional `budget` (13.2). |
| `apps/core/src/contracts.ts` | coordinator | `AgentViewOptions.preview?: true`: only with `head`, else `invalid`; a link or owner token then counts in its preview budget. The comments of `dataJson`, `agentView` and `vouch` name the budgets. |
| `apps/core/src/do/artifact.ts` | artifact-do | `readAccess(caller, member, budget: "read" \| "preview" = "read")` counts under `budgetKey(subject, budget)`. `agentView` picks `preview` only for a valid `{head: true, preview: true}` (no `after`, `noOpen` absent or `true`), before `readAccess`; `preview` in any other shape is `invalid` after a count in the reads, as the other option errors. `vouch` with `count` takes `budgetKey(subject, "follow")`. |
| `apps/core/src/agent/route.ts` | agent view | `titleAnswer`: `takeSlot(env, id, claims, "preview")` and `agentView(claims, { head: true, preview: true })`. The follow branches are unchanged: `followRoot` takes the follow slot. |
| `apps/core/src/shell/follow.ts` | shell routes | `followRoot` with `slot` takes `takeSlot(env, A, root, "follow")`. Signatures unchanged (15.3). |
| `apps/core/src/shell/data-json.ts`, `apps/core/src/shell/ws.ts` | shell routes | Comments only. |

### 19.3 Tests

- `apps/core/test/agent-limit.test.ts`: "keys the three budgets apart (decision 114)"; "takeSlot takes the slot of
  the budget that it is given"; in the real DO, "three budgets per link and member" and "`preview` only with
  `head`".
- `apps/core/test/agent-route.test.ts`: "a full read slot leaves the title alone, and a full preview slot leaves
  the text view and data.json alone". Changed: "preview bots" expects the key `<id>:p:l:<linkId>` and the DO
  options `{head: true, preview: true}`.
- `apps/core/test/follow-routes.test.ts`: "each kind takes its own key"; "a full key refuses only its own kind";
  "past 60 reads of a link in 60 s its reads get 429, but the follows through it and its preview title still
  pass"; "follows alone stop at 60" (it replaces "follows and A's own reads share one 60 a minute" and keeps its
  other checks); "previews alone stop at 60". Changed: the follow slot keys in "a follow that passes" (three
  tests), "over the limit" and the preview bot through A expect `<A>:f:l:…` or `<A>:f:m:…`.
- Checks with the example config: core 1,037 tests and shell 577 pass; typecheck and build pass.

## 20. Cards only on create and on request (2026-12-23)

ARCHITECTURE 16 item 57 and decision 117. One builder, no new module; the owners of section 12 hold. A card shows in
the chat only after a create (`kartka_publish`) and on request (`kartka_show`). `kartka_publish` only creates, and
its replace mode moves to `kartka_edit` with `replace: true`.

### 20.1 Rules

- Only `kartka_publish` and `kartka_show` carry `CARD_META`. `kartka_edit` has `MODEL_ONLY`. `VIEWER_URI`, the
  viewer resource and the viewer build do not change (`viewer.gen.ts` stays byte-identical).
- The viewer reads a card tool result by its shape (`parseCardToolResult`), never by the tool's name, so a card that
  an older server mounted for `kartka_edit` keeps working.
- `kartka_publish` never writes when it gets `ref` or `base_version`: its first check refuses the call. Neither is
  in its schema, but the schema is a loose object (`z.looseObject`), so zod keeps them: zod drops an unknown key of a
  plain object, and a dropped `ref` would make a second artifact. `lean()` drops the empty `additionalProperties: {}`,
  so tools/list does not show them.
- `kartka_edit` with `replace: true` calls the existing `publishReplace`; no fork of the pipeline. `replace` does not
  combine with non-empty `edits`, `path` or non-empty `delete`, and it needs non-empty `files`.
- `kartka_edit` takes no `links`, with or without `replace` (`link_create` makes them). The key is not in its schema,
  which is a loose object too, so zod keeps it and the handler refuses it (an empty list is absent); a plain object
  would drop it, and the links would go without a word.
- Every check of `kartka_edit` that refuses a call runs after `ownerTarget` (an invalid `ref` is still
  `invalid` with `field: "ref"`) and before any DO request.

### 20.2 Files and signatures

| File | Module | Change |
|---|---|---|
| `packages/proto/src/viewer.ts` | coordinator | `CARD_TOOLS = ["kartka_publish", "kartka_show"] as const`. The doc comments of `CARD_TOOLS` and `CardToolResult` name decision 117 and the old `kartka_edit` cards. |
| `apps/core/src/mcp/viewer.ts` | MCP | The comment of `CARD_META` (only on `kartka_publish` and `kartka_show`). |
| `apps/core/src/mcp/tools.ts` | MCP | The `kartka_publish` schema is a `z.looseObject`: `title?`, `files` (hint "{path} with one of text, base64 or upload; must include index.html.") and `links?`; `ref` and `base_version` are not declared, and the handler refuses them. The `kartka_edit` schema is a `z.looseObject` too (it lists no `links`, and the handler refuses them) and adds `replace?: boolean` (hint "true: files is the whole new file set; {path, keep: true} keeps a file.") and `title?: string` (hint "With replace: true."). New constants `PUBLISH_ONLY_CREATES`, `REPLACE_ONLY` and `EDIT_NO_LINKS`; `FILES_MORE_HINT` names `replace: true`. `kartka_publish`: `_meta: CARD_META`, it calls only `publishNew`. `kartka_edit`: `_meta: MODEL_ONLY`; with `replace === true` it calls `publishReplace(deps, caller, id, args.base_version, files, args.title)`, else `editArtifact` as before (a `title` without `replace` is `invalid`). The descriptions of `kartka_publish`, `kartka_edit` and `kartka_show` (ARCHITECTURE 7.1). |
| `apps/core/src/publish.ts` | publish | Signatures unchanged. New reasons `KEEP_ON_CREATE` (keep in a create) and `EDIT_KEEP` (keep in `kartka_edit` without `replace`). Comments name `kartka_edit` with `replace: true` as the caller of `publishReplace`. |
| `apps/core/src/mcp/guide.ts` | MCP | `CARD_NOTE` (when a card shows), the intro and the runtime line in fewer words; the `tools` topic (the create-only `kartka_publish`, the `kartka_edit ... replace: true` line, "kartka_edit shows no new card", "Call it only when the person asks" for `kartka_show`); the `upload` topic step 4. |
| `apps/shell/src/viewer/refs.ts` | viewer | Comment only. |
| `scripts/smoke/smoke.ts` | smoke | Check 6c is `kartka_edit {ref, base_version: 2, replace: true, files: [...keep]}` with the same checks; new check 6d "mcp: kartka_publish {ref} is refused; it only creates"; new check 6e "mcp: kartka_edit with links is refused; link_create makes them" (`replace: true`, `{keep}` and a stale `base_version: 1`, so a server without the check answers `conflict` and writes nothing); the tools/list check expects the viewer `_meta` on `kartka_publish` and `kartka_show` only. |

The refusals, exactly:

| Call | `field` (or `path`) | `reason` |
|---|---|---|
| `kartka_publish` with `ref` | `ref` | "kartka_publish only creates; to replace every file: kartka_edit {ref, base_version, files, replace: true}; to make links: link_create" |
| `kartka_publish` with `base_version` (no `ref`) | `base_version` | the same |
| `kartka_publish` (a create) with `{path, keep: true}` | `path`: the first kept path | "keep: true works only in kartka_edit with replace: true (it keeps the file of base_version)" |
| `kartka_edit` with `keep` and no `replace` | `path`: that path | "kartka_edit keeps every file it does not change; drop keep (it is only for replace: true)" |
| `kartka_edit` `replace: true` with `edits`, `path` or `delete` | that key | "replace: true takes files (every file of the new version) and title?; send edits, path or delete in another kartka_edit" |
| `kartka_edit` `replace: true` without `files` | `files` | "replace: true needs files: every file of the new version, with index.html" |
| `kartka_edit` with `title` and no `replace` | `title` | "title changes only with replace: true" |
| `kartka_edit` with `links` (any value but `[]`), with or without `replace` | `links` | "kartka_edit makes no links; link_create makes them" |

### 20.3 Tests

- `apps/core/test/mcp-tools.test.ts`: the publish-replace calls are `kartka_edit {..., replace: true}` with the same
  checks; the links test makes no links on the replace (the answer has no `links`). New: "kartka_publish only
  creates: with ref or base_version it is refused and creates nothing (decision 117)" (R2 objects under `a/`, the
  `kartka_list` count and the artifact's rev before and after, and a real create as the control; it fails with the
  guard removed, or with the schema a plain `z.object`; one of its `ref`s is a number); "kartka_edit replace: true
  makes files the whole file set: keep, a title, the rest deleted; stale is a conflict" (also: a replace with
  `links` is refused, the rev stays and `link_list` is empty; `links: []` is absent); "kartka_edit replace: true
  with edits, path or delete, or without files, and kartka_edit with links, is refused before any DO request" (also
  `title` without `replace`, and `links` with and without `replace` and as a string). With the `kartka_edit` schema
  a plain `z.object`, the two `links` tests fail.
- `apps/core/test/upload-mcp.test.ts`: the publish-replace calls move to `kartka_edit {replace: true}`; the keep
  reason on a create is `KEEP_ON_CREATE`. Renamed: "kartka_edit replace: true: a stale base_version is conflict and
  the upload stays usable; keep carries files over unread". New: "kartka_edit replace: true takes an unbound upload
  once; a file it does not name is gone (decision 117)".
- `apps/core/test/mcp.test.ts`, `apps/core/test/mcp-viewer.test.ts`, `apps/core/test/shell/e2e.test.ts`: the card
  meta on `kartka_publish` and `kartka_show` only, `{ui: {visibility: ["model"]}}` on `kartka_edit`, the new
  `kartka_show` description, `CARD_TOOLS` with two tools.
- `apps/core/test/mcp-units.test.ts`: the `CARD_NOTE` pins; new "the tools and upload topics teach the create-only
  kartka_publish and kartka_edit replace: true (decision 117)".
- `apps/core/test/mcp-budget.test.ts`: `TOOLS_LIST_MAX` 12,885 B (12,814 B measured), `TOOLS_VISIBLE_MAX` 8,705 B
  (8,634 B), `GUIDE_DEFAULT_MAX` 6,214 B (6,143 B), `GUIDE_TOPIC_MAX.tools` 5,611 B (5,540 B), `upload` 1,516 B
  (1,445 B); the `FILES_MORE_HINT` pin. The lean-schema test checks the listed properties: `kartka_publish` has
  `title`, `files` and `links`; `kartka_edit` has no `links`.
- Checks with the example config: core 1,044 tests in 45 files (core had 1,039) and shell 580 tests in 30 files
  pass; typecheck (with `scripts/smoke`) and build pass; `viewer.gen.ts`, `rt.gen.ts`, `kartka-d.gen.ts` and `shell.js` are
  byte-identical to the build before the change.

## 21. The owner token leaves the address bar (2026-12-24)

Decision 118, ARCHITECTURE 4.4 and 16 item 58. One build stage; the tree is the one of section 20.

### 21.1 Rules

- No owner token in an address, in the page's bytes, in `history.state` or in storage. `NavEntry`, `ENTRY_KEYS` and
  `isNavEntry` do not change, so an old shell still takes every entry after a rollback.
- The owner's addresses come from one pair of functions, `ownerAddress` and `parseOwnerAddress` (`hosts.ts`), which
  the Worker and the shell share. The path keeps its two segments.
- The token request needs the header `Kartka-Request: owner-token`, `Sec-Fetch-Site: same-origin` or none (Safari
  before 16.4), and no `Origin` or the shell's own; anything else gets 404 with no DO request. Its answer has no CORS header.
- A person's link addresses do not change. The shell's chrome does not change: the end screens are text in
  `#status`, and the one button is in it.

### 21.2 Files and signatures

**`apps/core/src/hosts.ts`:**

```ts
/** `/open/<id>`, or `/open/<id>?via=<A>` for card `id` opened through card A. No token. */
export function ownerAddress(id: ArtifactId, via?: ArtifactId): string;
/** `${ORIGIN.shell}` + ownerAddress. */
export function openUrl(id: ArtifactId, via?: ArtifactId): string;
/** Exactly `/open/<id>`, at most one `via`, an artifact id other than `id`; other parameters ignored. Else null. */
export function parseOwnerAddress(pathname: string, search: string): { id: ArtifactId; via?: ArtifactId } | null;
export const OWNER_TOKEN_HEADER = "Kartka-Request";
export const OWNER_TOKEN_VALUE = "owner-token";
```

**`apps/core/src/owner.ts`:**

```ts
/**
 * GET|HEAD /open/<id>[?via=<A>]. The root is A with via, else id. With OWNER_TOKEN_HEADER: the token answer (below).
 * Without it: a member of the root gets the shell page (ownerShell, Vary: Kartka-Request) on the shell host, or a
 * 302 to openUrl on an alias; with via, a member of id who is not a member of A gets a 302 to openUrl(id); else 404.
 */
export async function handleOpen(request: Request, host: string, id: string, me: MemberCaller, deps: McpDeps): Promise<Response>;
// tokenAnswer (private): HOST.shell, the header value and Sec-Fetch-Site same-origin, else 404 with no DO; a member
// of the root gets {"token": t} (with via: "<A>~t"), no-store, Cross-Origin-Resource-Policy: same-origin,
// Vary: Kartka-Request; else 404.
```

| File | Change |
|---|---|
| `apps/core/src/mcp/deps.ts` | `McpDeps.shellPage(request): Promise<Response>`: the ASSETS `index.html` (`serveShellIndex`). `test/mcp-helpers.ts` gives it in `realDeps`. |
| `apps/core/src/mcp.ts` | `/open/<id>` calls `handleOpen` with the host. |
| `apps/core/src/agent/hint.ts` | `titleShell` and `ownerShell` (13.2); `HINT_VERSION`, `agentsLine`, `hintEtag`, `assetIfNoneMatch` and `rewriteShell` are gone. |
| `apps/core/src/agent/route.ts` | `shellAnswer`: an owner token, or a follow token with an owner root, gets `ownerShell` (since the final review: 302 to its `/open` form, `ownerForm`); a link page gets the ASSETS shell as it is, with only `If-None-Match` forwarded. The preview title through `titleShell`. |
| `apps/shell/static/index.html` | The comment names `/open/<id>`. The static agents line stays. |

**`apps/shell/src/paths.ts`** (pure):

```ts
export { ownerAddress, parseOwnerAddress };
export type Root = { a: ArtifactId; r: string };
/** The owner root behind a token (an owner token, or a follow token with an owner root); null for a link root. */
export function ownerRoot(id: ArtifactId, token: string): Root | null;
/** The token of card `to` for the holder of `cur`: R on the root card A, else `<A>~<R>`; null as cardPath was. */
export function cardToken(cur: { id: ArtifactId; token: string }, to: ArtifactId): string | null;
/** The top address for `token`: a link `/<id>/<token>/`; an owner root `/open/<id>` or `/open/<id>?via=<A>`. */
export function addressOf(id: ArtifactId, token: string): string | null;
/** addressOf(to, cardToken(cur, to)). */
export function cardPath(cur: { id: ArtifactId; token: string }, to: ArtifactId): string | null;
/**
 * The card at a top address: a link path gives its own token; an owner address the held root's token, or null for
 * another root (the caller reloads); an old owner path the held root's token when it is the same card A, with `old`.
 */
export function cardAt(loc: { pathname: string; search: string }, root: Root | null): { id: ArtifactId; token: string | null; old?: true } | null;
export type OwnerBoot = { token: string } | { end: "session" | "offline" | "gone" };
/**
 * The token request: the same address with OWNER_TOKEN_HEADER, redirect "manual", cache "no-store", credentials
 * "same-origin". A network error: offline. A 200 with a token of the address's shape: the token; of another shape:
 * gone. Anything else (an opaque redirect from Access, 401, 404, bad JSON): session.
 */
export async function ownerToken(fetch: (url: string, init: RequestInit) => Promise<Response>, addr: { id: ArtifactId; via?: ArtifactId }): Promise<OwnerBoot>;
```

| File | Change |
|---|---|
| `apps/shell/src/shell/nav.ts` | `HistoryLike.replaceState(state, h, path?)`. `windowHistory`: an owner address in its canonical form carries its own query (path + h); a link path keeps the old check and the window's search. |
| `apps/shell/src/shell/deck.ts` | `DeckDeps.location: Pick<Location, "pathname" \| "search">`, `DeckDeps.reload()`, `DeckDeps.status(text, signIn?)`; `#root` from `ownerRoot` in `start`; `#onGo` with `cardToken` and `addressOf`; `#onPop` with `cardAt`: a null token calls `reload()`, an old path is replaced by its /open form (in a `try`) before the rebuild. Each card keeps `signIn` with its last status. |
| `apps/shell/src/shell/dom.ts` | `statusView(el, action?) → (text, signIn?)`: with `signIn` and an action, " " and one button. |
| `apps/shell/src/shell/app.ts` | `TEXT`: `failing` "No connection.", `gone` "This link doesn't work.", `goneAsk` "Ask the person who shared it for a new link.", `session` "Session ended.", `signIn` "Sign in again" (the reason words left it). `Terminal`, `StatusKey` as a union, `EndScreen`, `endScreen(key, token, expired)`, `endText(screen, token)`. `#end` shows `endText` with `signIn` on "session". `#say` takes the keys that are not ends. |
| `apps/shell/src/shell.ts` | `NO_ARTIFACT = endText("gone", "")`. The boot: an owner address (made canonical with `replaceState`) runs `bootOwner` (the token request; "Session ended" with the button, "This link doesn't work", or "No connection" and a new try on `online` or when the tab shows); an old owner path is replaced by its /open form before `deck.start` (since the final review the Worker sends a 302 first, so only a page that an older Worker served gets here); a link path as before. `statusView` gets the Sign in again action (`location.reload()`); the deck gets `reload`. |
| `apps/shell/src/viewer/app.ts` | `LINES` gets the viewer's own reason lines (`revoked`, `expired`, `deleted`, `closed`, `invalid`), which `TEXT` no longer has; `finalLine` and the status use them. |

### 21.3 Tests

- `apps/core/test/mcp.test.ts`: the `/open` block (the page, the token request, the refusals with no DO, `?via=<A>`
  with Q5 a and the bad forms, the alias, the 404s).
- `apps/core/test/tokens.test.ts`: "owner addresses (decision 118)".
- `apps/core/test/agent-route.test.ts`, `routing.test.ts`, `follow-routes.test.ts`: the static line
  (`STATIC_LINE`), no line and `no-store` for owner shapes, an old `-h1` ETag gives 200.
- `apps/core/test/shell/e2e.test.ts`: `ownerToken(id, jwt)` asks the token request as the shell does; the owner's
  sockets use it.
- `apps/shell/test/dom/shell.test.ts`: "shell.ts on an owner address (decision 118)" (7 tests) and the `statusView`
  button.
- `apps/shell/test/dom/shell-deck.test.ts`: the top fake has `search` and checks the path as `windowHistory` does;
  owner switches and Back, a reload on B, another root reloads, an old path in an entry.
- `apps/shell/test/dom/deck-units.test.ts`: `cardPath`, `cardToken`, `cardAt`, `addressOf`, the owner
  `windowHistory`.
- `apps/shell/test/dom/shell-app.test.ts`, `viewer.test.ts`: the new texts (`GONE`), `LINES`.
- The probe (`apps/shell/test/browser/nav-probe.ts`, `fixtures.ts`): the shell server plays `/open/<id>` and the
  token request (`Owner` on the pair: the mints and a refuse switch); `/cross.html` on the content server;
  `openDeck` navigates to the owner address; `noLeak` checks `location.href`, the outer HTML, the top history URLs
  and the tab's history; cases 18o, 21o, 23o and 27 (DEV 2).

**Sizes** (example config): `shell.js` 52,415 B (49,227 B before), the viewer 57,625 B (57,165 B), `rt.js` 43,634 B.
The guide base stays 6,143 B, and tools/list does not change.

## 22. The server stays silent to link holders (2026-12-24)

Decision 119, ARCHITECTURE 4.7, 5.4, 8, 9.7, 10.2 rule 18 and 16 item 59. The same stage as section 21.

### 22.1 Rules

- One choke point for each side: `access(…, person = true)` for every refusal of a link caller on a person's route,
  and `bye()` for every `bye`. No route adds its own reason.
- No new wire value: `ByeReason` stays `revoked | expired | deleted`, and HTTP uses `not_found`.
- Owner tokens, members' chat cards by id (`vm`) and MCP members keep the real reasons. One predicate in the DO,
  `hidesReason(caller)`, names who learns no reason: a link, a follow, and a view session of a link. `access` and the
  refused upgrade use it, and `bye` is quiet for a link or follow attachment.
- Every chat card of a person's link (`vl`) answers as the link, also when a member of the card opened it:
  `viewer_open` makes no extra DO request (option B of the review of 2026-12-24; the first version signed a member
  bit, `vr`, which the review removed).
- A bad token with a bad query gets the 400 of a real token on `data.json` and `index.md`; the query is read first,
  and a real token still takes its slot before the 400.

### 22.2 Files and signatures

| File | Change |
|---|---|
| `apps/core/src/do/artifact.ts` | `hidesReason(c: Caller): boolean`: a link, a follow, or view claims of a link. `access(caller, meta, allowTrashed, person)` (the flag was `follow`): `person` and `hidesReason(caller)` make every refusal and the trash `not_found`; a view session's past `exp` goes through that rule too. `require(…, person)`. `bye(ws, reason)` says `revoked` to a link socket (a link token's or a `vl` session's) and to a follow socket. A refused upgrade of a caller that `hidesReason` says `revoked`. `parseSocketClaims` takes the two view shapes of FORWARD and no other key. |
| `apps/core/src/shell/follow.ts` | `refusedSocket(reason: ByeReason = "revoked"): Response` (was `refusedFollowSocket()`). |
| `apps/core/src/shell/ws.ts` | `refusedToken(env, id, token)`: a token of no path shape 401; an owner token, or a follow token's owner root of another card, whose MAC holds (`verifyOwnerToken(…, 0)`) `refusedSocket("expired")`; else `refusedSocket("revoked")`. Used for a bad `verifySocketToken` and for the follow branch's "bad". |
| `apps/core/src/shell/data-json.ts` | `notFound(head)`: JSON 404 `{"error": "not_found"}` for a bad id, a bad token and a bad follow token. `badToken(query, head)`: 400 `invalid` when the query is bad, else `notFound`. The query is parsed before the HMAC; `followDataJson(…, query)` takes it. |
| `apps/core/src/agent/route.ts` | `handleIndexMd`: the query is parsed first; a bad token or a bad follow token gets 400 "Bad query." when the query is bad, else 404 "Not found.". |
| `apps/core/src/mcp/tools.ts` | `QUIET_ERRORS` (`revoked`, `expired`, `trashed`, `not_found`) and `refused(t, error)` in `buildServer`: with a link `ref` and a quiet error, `getMemberByEmail` of the card; a non-member gets `not_found`. Used by `kartka_show`, `kartka_read`, `data_get`, `data_query` (both paths), `data_write` (the non-index branch), `files_list` and `viewer_open`. A live `viewer_open` with a link `ref` mints `vl` with no extra DO request. |
| `apps/shell/src/shell/app.ts` | `uploadErrorCode`: `trashed` and `not_found` by name, and 401, 404 and 410 by status, give `revoked`. `endScreen` and `endText` (section 21). |
| `packages/proto/src/ws.ts` | Comments only: `ByeReason` and the close codes. |
| `apps/shell/src/viewer/app.ts` | Comment only on `LINES`: a card of a link says "Link revoked." for every end. |
| `scripts/smoke/smoke.ts` | After the revoke: `data.json` 404 `not_found` and the same bytes for a forged token; the text view 404 "Not found."; new check "ws: a forged link token ends at once: 101, bye revoked, 4000". Typechecked, not run. |

### 22.3 Tests

- `apps/core/test/artifact.test.ts`: "a person's link learns no reason (decision 119)" (a route matrix of revoked,
  expired, trashed and purged; the same matrix for a `vl` session, whoever opened it; open `vl` sockets at an expiry
  and the trash; the real reasons of an owner token and a member's chat card by id, and no mark on a link socket's
  attachment); the trash, expiry, idle expiry, `canUpload` and follow `until` tests (a link's session hears
  `revoked`, a member's session the reason); `parseSocketClaims` refuses a `member` key.
- `apps/core/test/shell/worker.test.ts`: `raw()` and `firstBye()` helpers; `/ws` with forged, other-artifact and
  bad-MAC owner tokens (101, `bye revoked`, 4000), an expired owner token whose MAC holds (`bye expired`), a token of
  no path shape (401); the `data.json` same-bytes test, with a bad query too (400 for a dead link, a forged token
  and a forged follow); the upload 404.
- `apps/core/test/agent-route.test.ts`: a revoked link gives 404 "Not found.", the bytes of a forged token on
  `index.md`, with `?part=x` too (400).
- `apps/core/test/mcp-viewer.test.ts`: "a dead link as ref (decision 119)…": 8 tool calls, a member hears why, a
  stranger `not_found`, and `getMemberByEmail` runs only on a failure, never on a live call (`viewer_open`
  included; a `Proxy` counts it); the owner's link session is the stranger's.
- `apps/core/test/mcp-tools.test.ts`, `agent-limit.test.ts`, `follow-routes.test.ts`, `shell/e2e.test.ts` (step 11;
  step 3 expects `vl` for the owner too; "a chat card of a person's link learns no reason, also when a member opened
  it": two `vl` sessions and a `vm` one through MCP, the trash, a reconnect, an upload and `viewer_open`).
- `apps/shell/test/dom/shell-units.test.ts`: `uploadErrorCode`; `endScreen` and `endText` for link, follow and
  owner tokens.
- The probe: case 28 (DEV 2).
- Checks with the example config (sections 21 and 22): core 1,058 tests in 45 files (1,044 before) and shell 597
  in 30 files (580 before) pass; typecheck (with `scripts/smoke`) and build pass; the probe 31 of 31.
## 23. The share panel's links (2026-12-24)

ARCHITECTURE 9.14, 16 item 60 and decision 120. One builder, no new module beyond `share-links.ts`; the owners of
section 12 hold (`owner.ts` is mcp's, `paths.ts` and the deck are the shell's). The owner's shell lists, makes and
revokes the card's share links through the owner address: `GET` and `POST /open/<id>` with `Kartka-Request: links`,
on the Access session. The first version had bearer routes under `/api/<id>/links` that took the card's owner token;
the review of 2026-12-24 removed them before any release (decision 120). The share panel (its UI) is not part of
this section.

### 23.1 Rules

- Only Access admits a caller (the member's session cookie, or the member's Access OAuth token): `handleMcpRequest`
  verifies the assertion, and `owner.ts` gets the `MemberCaller` from it. No owner token is read for links: not
  `Authorization`, not the address. The DO's link methods refuse any caller that is not a `MemberCaller`.
- The email must be a member of the card in the path (`getMemberByEmail(id)`), on the shell host, with no `via`.
  Every refusal is the plain 404 of `/open` (`notFound()`): the same bytes for a non-member and for a request that
  is not the shell page's own.
- `fromShellPage(request, write)`: `Sec-Fetch-Site` same-origin or absent; with `write` (a POST) `Origin` must equal
  `ORIGIN.shell`, else `Origin` is absent or the shell's. The token request uses it with `write` false.
- Nothing before the member check touches a DO: the method, the fetch metadata, the POST framing and the body come
  first (ARCHITECTURE 9.14 item 3). The slot comes after the member check, so a stranger takes no slot.
- No CORS: no `Access-Control-*` header and no preflight answer from the Worker. Every JSON answer has
  `JSON_HEADERS` (`no-store`, `Cross-Origin-Resource-Policy: same-origin`, `Vary: Kartka-Request`); the plain 404 has
  the headers of `notFound()` (text, no CORP, no `Vary`).
- `fromShellPage` guards browsers only. A member's Access OAuth token (an MCP client) also passes Access on
  `/open/*` and can send any headers: its reach is that of the MCP link tools, as the same member.
- Answers hold no member email and no `members`; the Worker mints each URL, for working links only. Nothing is
  logged.
- MCP and the panel use the same checks and the same row shape (`share-links.ts`). The MCP keys and reasons do not
  change; the MCP changes in behaviour: a person with a character of `PERSON_BAD_RE` (controls, line breaks, bidi and
  other format characters; the two joiners pass) or with a lone surrogate is `invalid` with a `field`.
- The DO holds the bounds for MCP and the panel alike: the cap of working links, the prune of ended rows by the end,
  the 366-day bound and the person check. The link methods take a `MemberCaller` and require the owner level and
  the Access caller itself (`linkCaller`): an owner token and a member's view session get `not_found`, so no later
  call site of the Worker can give a token a link. The DO has no strict count for links, and a repeat revoke sends
  the fan-out again.
- The cap check, the prune and the insert of `createLink` are one synchronous run: no `await` between them.
- "Newest" for working links means `created_at` descending, then the id descending (`newestFirst`). For ended links
  it means the end descending, the earlier of `revoked_at` and `expires_at`, then the id (`endedFirst`), in the DO's
  prune and in the Worker's list alike.
- New constants of the Worker are plain literals in `contracts.ts`, `hosts.ts` and `owner.ts`. `linksInit` and
  `ownerLinks` in `paths.ts` are in no bundle until a UI imports them (the build drops them from `shell.js`).
  Section 26 moves the client to `apps/shell/src/share/links.ts` (`linksInit`, `linksApi`), in `share.js` only, and
  removes these names from `paths.ts`.

### 23.2 Files and signatures

| File | Module | Change |
|---|---|---|
| `apps/core/src/share-links.ts` | share links | New, pure: `EXPIRES_IN_MIN_S` (60), `EXPIRES_IN_MAX_S` (366 days, from `tools.ts`), the reasons `PERSON_REASON`, `PERSON_CONTROL_REASON` ("no control, bidi, line break or invisible format characters (joiners pass)"), `PERSON_UTF16_REASON` ("well-formed Unicode text (no lone surrogate)"), `LEVEL_REASON`, `EXPIRES_REASON`, `WORKING_MAX_REASON`; `type Checked<T>`; `checkPerson(v: unknown): Checked<string>` (`PERSON_BAD_RE`, then `isWellFormed`); `checkLevel(v: unknown): Checked<LinkLevel>`; `expiresAtOf(v: unknown, nowMs): Checked<number \| null>`; `isWorking(l, nowMs)`; `newestFirst(a, b)`; `endOf(l)`; `endedFirst(a, b)`; `iso(ms)` (from `tools.ts`); `linkUrl(kLink, id, linkId)`; `type LinkBody`; `linkInfo(l): LinkBody` (no `url`); `linkBody(kLink, id, l, nowMs): Promise<LinkBody>`. |
| `apps/core/src/owner.ts` | mcp | `LINKS_BODY_MAX` (1,024), `ENDED_SHOWN_MAX` (20). `handleOpen` sends `Kartka-Request: links` to `linksAnswer` before its method check: on the shell host and with no `via`, else `notFound()`. Private: `fromShellPage(request, write)`; `linksAnswer(request, id, me, deps): Promise<Response \| null>` (null: the plain 404); `postFraming` (415, 411, 400, 413); `readBody` (at most 1,025 bytes through `readHead`; 413, 400); `parseOp` (`create` with only `op`, `person`, `level`, `expires_in`; `revoke` with only `op`, `link_id`; the reasons of `share-links.ts`); `refused(error)` (the cap's 413 has the reason "at most 100 working links; revoke one first" and no `field`); `limited()` (429, `Retry-After: 60`). The list: the working rows (`newestFirst`) and the first 20 ended ones (`endedFirst`) through `linkBody`, and `working`, `working_max`, `ended`. A DO that throws: 502 `{"error": "unavailable"}`. |
| `apps/core/src/mcp.ts` | mcp | A `POST /open/<id>` reaches `handleOpen` only with `Kartka-Request: links`; else 404. |
| `apps/core/src/mcp/deps.ts` | mcp | `McpDeps.linksSlot(id: ArtifactId, mid: MemberId): Promise<boolean>`; `defaultDeps` gives `takeSlot(env, id, {kind: "member", mid}, "links")`. `test/mcp-helpers.ts` `realDeps` allows every call. |
| `apps/core/src/hosts.ts` | coordinator | `LINKS_REQUEST_VALUE = "links"`, beside `OWNER_TOKEN_VALUE`. |
| `apps/core/src/shell/http.ts` | shell routes | `bearerToken` and `readHead` move here from `upload.ts`, which imports them. |
| `apps/core/src/agent/limit.ts` | agent view | `RateBudget` gains `links`; `budgetKey` takes its letter from `BUDGET_TAG` (`follow: "f"`, `preview: "p"`, `links: "k"`) in place of the ternary that would have put any new budget under `p:`. `rateKey` and `takeSlot` take `PathClaims \| RateRoot`. |
| `apps/core/src/contracts.ts` | coordinator | `CONTROL_RE` (from `artifact.ts`; titles and file names), `PERSON_BAD_RE` (`/[\p{Cc}\p{Zl}\p{Zp}]\|(?![\u200c\u200d])\p{Cf}/u`), `SHARE_LINKS_WORKING_MAX` (100), `SHARE_LINKS_ENDED_KEPT` (200), `LINK_EXPIRES_SLACK_MS` (60,000). `createLink` returns `… \| Err<"too_large">`. `createLink`, `listLinks` and `revokeLink` take `caller: MemberCaller` (was `Caller`). |
| `apps/core/src/do/artifact.ts` | artifact-do | Private `linkCaller(caller: MemberCaller): Denied \| null`: `require(caller, "owner")`, then `not_found` for a caller whose `kind` is not `member` (an owner token, a `vm` session); the link methods call it first (`extendLink` too, section 25). `createLink`: `linkCaller`, the input (`isText`, `PERSON_BAD_RE`, `isWellFormed`, the level), the 366-day bound, the working count (`too_large` at the cap), the prune (`DELETE … ORDER BY MIN(COALESCE(revoked_at, expires_at), COALESCE(expires_at, revoked_at)) DESC, id DESC LIMIT -1 OFFSET 200`), the insert. `listLinks` and `revokeLink` as before decision 120, after `linkCaller`; `removeMember`, `followCut` and `fanOut` as before decision 120. `readAccess` takes `budget: "read" \| "preview"`. |
| `apps/core/src/mcp/tools.ts` | mcp | `checkPerson` and `expiresAt` are thin wrappers over `share-links.ts` that throw `ToolFailure("invalid", {field, reason})`; `checkLinks` uses `checkLevel`; `linkUrl`, `linkBody` and `iso` come from `share-links.ts`. `link_create` answers `too_large` with `LINK_CAP_NEXT`: "at most 100 working links; revoke one with link_revoke". |
| `apps/shell/src/paths.ts` | shell | `type LinksOp`, `type ShareLink`, `type ShareLinks`, `type LinksAnswer<T>`; `linksInit(op?: LinksOp): RequestInit` (`credentials: "same-origin"`, `cache: "no-store"`, `redirect: "manual"`, `referrerPolicy: "strict-origin"`, the header, and JSON for a POST); `ownerLinks(fetch, id)` and `ownerLinks(fetch, id, op)`: the 200 body, or `{ok: false, status, error, field?, reason?}` (`offline` for a network error, `session` for Access's redirect or the plain 404). Removed in section 26 (the client is `share/links.ts`). |
| `apps/shell/src/shell/nav.ts` | shell | `windowHistory`: with no `path`, an old owner path in the address is written in its `/open` form (`addressOf`), with no query of the window. |
| `apps/shell/src/shell/deck.ts` | shell | `#onPop` computes `cardAt` first and puts the `/open` form of an old owner path in the address before anything else: before the return for an entry of no card (a null state too), before a live run's `nav.pop` and before a rebuild (`#scrub(state, id, token)`). `#scrub` keeps a nav entry's `h`, else the address's fragment (`history.hash`; `windowHistory` drops one that is not a nav fragment), and the same state. |
| `scripts/provision.ts` | provision | `accessCors(app): string[]` (`options_preflight_bypass` true, each `cors_headers` field that is true or a non-empty list); `AppDiff.cors`; a `WARNING   Access …` line per entry in every plan, as for `widerAccess`. It is not in `appDiffers` or `needsConsent`, and provision keeps the settings. |
| `apps/shell/test/browser/nav-probe.ts` | shell | `LinksSeen` on `Owner.links`; the shell server answers the link request before the token request; case 33 (imports `linksInit`, from `share/links.ts` since section 26). |

### 23.3 Tests

- New `apps/core/test/share-links.test.ts`: the reasons word for word; `checkPerson` (trim, length, control
  characters, a non-string); `checkPerson` and `PERSON_BAD_RE` on C1, U+2028 and U+2029, the bidi controls, the
  zero-width space, the word joiner, the BOM, the soft hyphen and a tag character, with `CONTROL_RE` unchanged, and
  ZWNJ, ZWJ emoji, a variation selector and accents passing; a lone surrogate (`PERSON_UTF16_REASON`, not the
  regex), a whole pair passing, and what still passes (right-to-left letters, combining marks, U+3164);
  `checkLevel`; `expiresAtOf` (absent, the bounds, a fraction, a string, `null`); `isWorking`; `newestFirst`;
  `endOf` and `endedFirst` (an old link revoked now comes first, revoked after expiry ends at the expiry, ties by
  id); `iso`; `linkBody` (key order, `url` only while working, equal to `linkUrl`) and `linkInfo` (the same row
  without `url`).
- New `apps/core/test/owner-links.test.ts`, through `handleMcpRequest` with the real DO and deps that record each DO
  method and each slot: the list (working links newest first with the URL of `linkUrl`, then the 20 that ended
  last with none, the counts, no `@`, two DO requests, the slot key `<id>:k:m:<mid>`), the editor's list; a create
  with and without `expires_in` (key order, the link works); a revoke, its repeat, an unknown link (404 JSON); a
  member of A asking `/open/<B>`, a stranger and another card's author (the plain 404, one DO request, no slot);
  `?via=`, `HEAD`, `PUT`, `DELETE`, `OPTIONS`, a POST with `owner-token` or no header, a wrong header value and an
  alias host (404, no DO); the fetch metadata (a GET with no Origin, with no `Sec-Fetch-Site`, with the shell's
  Origin passes; `same-site`, `cross-site`, `none`, the content origin, a foreign one and `null` are 404 with no DO;
  a POST with no `Sec-Fetch-Site` passes; with no Origin, `null`, another origin, `same-site` or `cross-site` it is
  404 with no DO); the framing (415, 413, a bad and a short `Content-Length`, 411) and every 400 reason, with no DO;
  a full slot (429 with `Retry-After: 60`, after the member check, no link method); the cap's 413 and a revoke that
  frees a place; the trash's 410 on all three; a DO that throws (502); the answer headers on every JSON answer; and
  one pass through `exports.default.fetch` with the real binding (200 with no CORS, a POST with no Origin 404, no
  assertion 401).
- `apps/core/test/artifact.test.ts`, describe "links": an owner token and a member's view session pass
  `resolveAccess` at the owner level, but `listLinks`, `createLink` and `revokeLink` answer them `not_found`, and the
  list, the link and its open socket stay as they were (red before the fix); a link is `forbidden`; the cap for the
  author and an editor (a revoked and an expired link free a place); the pruning (an expired row and 200 revoked
  ones, written by SQL; working rows never go; the pruned link is `not_found`); no strict count (the author and an
  editor make 70 calls in a minute); the person check in the DO for both (`PERSON_BAD_RE` and a lone surrogate); the
  prune by the end (an old link revoked a moment ago stays and a repeat revoke still finds it); the 366-day bound
  for both. Describe "follow", item 9: a repeat revoke sends the cut again; an owner token's and a `vm` session's
  revoke is `not_found` and sends none (red before the fix).
- `apps/core/test/mcp-tools.test.ts`: "link_create past SHARE_LINKS_WORKING_MAX working links is too_large with the
  next step (decision 120)"; a person `"A\nB"` is `invalid` with `field: "person"` and the reason "no control,
  bidi, line break or invisible format characters (joiners pass)", before any DO, and so is a bidi override; the
  `kartka_publish` table has a person with a control character. The pins of `link_create`, `link_list` and
  `link_revoke` pass unchanged.
- `apps/core/test/mcp-budget.test.ts`: the worst-case link list is the most rows a card keeps: 200 revoked and 100
  working links.
- `apps/core/test/agent-limit.test.ts`: "keys the links budget of a member (the share panel, decision 120) apart from
  the three others".
- `apps/core/test/routing.test.ts`: `SHAPES` keeps `/api/<id>/links` and `/api/<id>/links/<linkId>/revoke`, so every
  host pins 404 for them; "reaches each code route's own handler" checks `GET`, `POST` and `OPTIONS` with a bearer
  header: 404 and no CORS header.
- `apps/shell/test/dom/paths.test.ts`: `linksInit` (no `Authorization`, `referrerPolicy: "strict-origin"`) and
  `ownerLinks` (the address, the body, a refusal's fields, the plain 404 and the sign-in redirect as `session`,
  `offline`). Section 26 moves these tests to `share.test.ts` (`linksInit`, `linksApi`).
- `apps/shell/test/dom/shell-deck.test.ts`: "Back to an old owner path that a live run owns: …": after Back the
  address is `/open/<A>`, and a push after it copies no token (red before the fix). "Back to an old owner path in an
  entry of no card (a null state): …": for `/<A>/o…/` and `/<B>/<A>~o…/` the entry becomes `/open/<A>#x` and
  `/open/<B>?via=<A>#x` with its null state, no entry holds the token, and the card on screen stays (red before the
  fix of the review of 2026-12-24).
- `apps/core/test/owner-links.test.ts`: the plain 404 has the headers of every `/open` refusal: `text/plain`,
  `no-store`, `nosniff`, and no CORP, no `Vary` and no CORS header.
- `apps/shell/test/scripts/provision.test.ts`: Access's own CORS settings (`options_preflight_bypass`, a true
  `cors_headers` flag, a non-empty list) each give a `WARNING   Access …` line and change nothing (red before the
  fix); an application with none, or with off and empty ones, gives no warning.
  `apps/shell/test/dom/deck-units.test.ts`: the real `windowHistory` writes `/open/<A>` and `/open/<B>?via=<A>`
  for old owner paths with no `path`, and keeps a link path and its query (red before the fix).
  `apps/shell/test/dom/shell-nav.test.ts`: a shell that starts at an old follow path with an owner root writes the
  `/open` form at its first entry.
- The probe: case 33 (DEV 2).
- Checks with the example config: core 1,089 tests in 47 files and shell 654 in 34 files pass; typecheck (with
  `scripts/smoke`) and build pass; the probe 30 passed, 0 failed, 6 skipped (no old build, no fixtures). After the
  security review: core 1,090 in 47 files and shell 657 in 34 files; the probe the same.

## 24. The base of the chrome (2026-12-24)

ARCHITECTURE 9.13 items 5 and 7, 9.15, 16 items 61 and 62 and decision 121. One builder; the owners of sections 16
and 17 hold for `apps/shell/src/shell/`. This section is the rules that every later chrome stage (the loader, the
end screens, the back pill, the share panel) keeps. The second stage added the toast, the line and the move between
cards (24.4). Then came the loader, the end screens, the back pill and the graphite accent (24.5).

### 24.1 Rules

- **Never Russian.** `LOCALES` never has `ru` or `be`, and `apps/shell/i18n` never has their file: the build stops,
  and `locales.test.ts` fails. `pickLocale` skips them in the phone's list.
- **Words by key.** A view shows a word only through `Strings.t(key, vars)` (`locale.ts`), never as a literal. A new
  word is a key of the English table in `strings.ts` and of all 15 files, in the same commit. The tests check that
  every file has exactly the English keys.
- **No key on `MANGLED_PROPS`.** Views look words up by key, so a key of `EN` or `VIEWER_EN` is never on the list
  (`build-lib.ts`; a test checks it).
- **Positional files.** A served file is `{"v", "shell": [...]}` in the key order of `EN`. A new key, or a new
  order, changes `v`; a tab with the old `shell.js` then reads the new file as no file and stays English. Never
  reuse a key for other words: give the new words a new key.
- **No bare locale calls.** Every Intl call and every `toLocale…String` takes `Strings.tag`; never the browser's
  default locale (a test reads `apps/shell/src`).
- **The card never waits for the words.** `startLocale` starts before the deck and blocks nothing. Early text waits
  at most `LOCALE_WAIT_MS`. English makes no fetch.
- **`translate="no"`** on each piece of the chrome (`#status`, `.agents`, the pill, the toast, the line, and each new
  piece), not on `<html>`: the card stays translatable.
- **One state attribute.** The look comes from `html[data-state]` (`stateOf`), the stage's `data-cold` and classes,
  never from a style that a script writes (CSP `style-src 'self'`). Motion uses `opacity` and `transform`; under
  reduced motion only opacity. The one exception is the back pill's grid track (`.back button`, `.back.fold
  button`); `sizes.test.ts` allows it there only.
- **Tokens only.** A colour, a radius, a type size or a time in `shell.css` is a token of `:root`, light and dark.
- **The pins.** `sizes.test.ts` pins the sizes of `shell.js`, `shell.css`, the viewer and each locale file. A
  stage that passes one raises the pin in the same change and says why.
- **One channel for short messages.** A new short message goes into the toast (`toastView`), with a key and a place
  in its order, never into a new element. `#status` is for screen readers while a card has not opened, and for the
  end screens.
- **The boxes move by CSS only.** The deck sets `html[data-nav]` and the classes in one task; no script animates a
  box. A box keeps its layout in every class, so a swap shifts nothing.

### 24.2 Files and signatures

| File | Change |
|---|---|
| `apps/shell/src/shell/strings.ts` | New, no imports: `TEXT`, `DECK_TEXT`, `DOM_TEXT`, `EN` and `type TextKey`; `LINES`, `VIEWER_TEXT`, `VIEWER_EN`; `LOCALES` and `type Locale`; `NEVER` (`["ru", "be"]`); `localeTag(l)`; `pickLocale(langs: readonly string[]): Locale`; `fill(text, vars?)`. `EN` and `VIEWER_EN` come from `/* @__PURE__ */` calls, so a bundle drops the table it does not use. |
| `apps/shell/src/shell/state.ts` | New, pure: `type ShellState`; `stateOf(key, signIn)`; `endLine(session, owner)`; `statusLine(key, signIn, owner): readonly TextKey[] \| null`. |
| `apps/shell/src/shell/locale.ts` | New: `LOCALE_WAIT_MS` (800); `type Strings = {t, tag, settled, on}`; `ENGLISH`; `localePath(l)`; `decodeLocale(data)`; `type LocaleDeps`; `startLocale(deps): Strings`; `languagesOf(nav)`. |
| `apps/shell/src/shell/app.ts` | `TEXT` moves to `strings.ts` and is re-exported; `endText` joins the English of `endLine`. |
| `apps/shell/src/shell/deck.ts` | `DECK_TEXT` from `strings.ts`, re-exported. `DeckNote = {key, action?: {key: "openAsMember", path}}`. `DeckDeps.status(text, key, signIn, owner)`; a card keeps its last key. |
| `apps/shell/src/shell/dom.ts` | `type StatusFn`; `statusView(el, {action?, root?, strings?})` sets `data-state` and words the key; `createFrame(…, title)`, `domFrameHost(…, strings)`, `barText(label, strings)`, `backBar(…, strings)` and `noteView(…, strings)` take the strings (default `ENGLISH`); the bar and the note get `translate="no"`. |
| `apps/shell/src/shell.ts` | `startLocale` first; the strings go to the views; the frame's title follows them; a made `#status` gets `translate="no"`; `bootOwner` sends keys. |
| `apps/shell/src/viewer/app.ts`, `viewer/chrome.ts` | `LINES` and the viewer's words from `strings.ts` (English at runtime). |
| `apps/shell/src/shell.css` | Moved from `static/`; tokens, light and dark, reduced motion, `body` safe areas, `.frame { color-scheme: light }`, neutral status and note. |
| `apps/shell/static/index.html` | `data-state="loading"`, the `color-scheme` meta, two `theme-color` metas, `translate="no"` on `#status` and `.agents`. |
| `apps/shell/i18n/<code>.json` | New: 15 files, `{"shell": {16 keys}, "viewer": {15 keys}}` (18 shell keys after 24.4, 22 after 24.5). |
| `apps/shell/scripts/build-lib.ts` | `type LocaleTables`; `localeSetProblems(codes, locales, never)`; `localeProblems(code, data, en)`; `encodeLocale(shell, keys, version)`; `LOCALE_FILE_RE`. Five keys leave `MANGLED_PROPS`. |
| `apps/shell/scripts/build.ts` | Checks and writes the locale files and `locale.gen.ts` before `shell.js`; minifies `src/shell.css`; `writeIn(dir, name, text)` writes through a temporary file. |
| `apps/core/src/shell/page.ts` | `HASHED_ASSET_RE`, `IMMUTABLE`; `fromAssets` sets `Cache-Control` for a 200 or 304 of a locale file. |
| `.gitignore` | `apps/shell/static/shell.css`, `apps/shell/static/l-*.json`, `apps/shell/src/generated/`. |

### 24.3 Tests

- New `apps/shell/test/dom/locale.test.ts`: `pickLocale` (the primary subtag, case and `_`, `ru` and `be` alone and
  first, Simplified and Traditional Chinese, an empty or unknown list), `LOCALES`, `localeTag` with Intl, `fill`;
  `stateOf` for every key, `statusLine`, the view's English equal to `endText`; `decodeLocale` (another `v`, length,
  an empty or non-string word); `startLocale` (English with no fetch; one fetch with `credentials: "omit"`; 404, a
  bad file and a network error give English; the 800 ms settle; a late file once more; `lang`); `languagesOf`.
- New `apps/shell/test/scripts/locales.test.ts`: `localeProblems` and `localeSetProblems` case by case; the 15 real
  files (the keys and their order, no `ru` or `be`, the same word for the frame and Back in both parts, Ukrainian
  word for word); each served file equal to `encodeLocale` of its source, named by `LOCALE_HASH`; the bundles
  (`shell.js` has no word that only the viewer has, the viewer none of the deck's); no key on `MANGLED_PROPS`; no
  bare locale call in `apps/shell/src`; `translate="no"` in `index.html` and `dom.ts`.
- New `apps/shell/test/scripts/sizes.test.ts`: the size pins; the built `shell.css` pads the safe areas only on
  `body`, at the top, right and left; `:root` is `light dark` and `.frame` is `light`.
- `shell.test.ts`: `data-state` on `/`, at loading, with the card, after `bye`, and for the owner's three ends; the
  frame's title; `statusView` with keys, `data-state` and strings that settle late; a Ukrainian phone (one fetch, the
  Ukrainian end screen, `lang="uk"`, the socket before the file); an old hash (404: English); `ru` (no fetch);
  `ru, uk`.
- `shell-deck.test.ts`: the notes as keys, and the note's words.
- `apps/core/test/routing.test.ts`: a locale file of the current hash is 200 with `IMMUTABLE` and the shell profile,
  for GET and HEAD; another hash, `ru`, `be` and `en` are 404 `no-store`; `shell.js` is not immutable; the content
  host serves none.
- The probe: cases 27 and 28 check `data-state`; new cases 29 (the card's canvas in dark mode, with a control) and
  30 (the language, `ru`, and a slow file). DEV 2.

### 24.4 The toast and the motion (the second stage)

| File | Change |
|---|---|
| `apps/shell/src/shell/strings.ts` | `TOAST_TEXT` (`online` "Back online", `hide` "Hide"), last in `EN`. |
| `apps/shell/src/shell/nav.ts` | `HistoryLike.onPop(cb: (state, ua?: boolean) => void)`: `windowHistory` passes `PopStateEvent.hasUAVisualTransition`. |
| `apps/shell/src/shell/deck.ts` | `type NetToast = "offline" \| "online" \| null`; `type NavDir = "forward" \| "back" \| "none"`; `DeckDeps.net(n)`. `#tell(card, was?)` gives the status and the toast of the card on screen: "Offline" of a card that opened goes to the toast (status text null). `#swap(to, nav)` sets `html[data-nav]` before the classes. `#onPop(state, ua)` picks the direction from the runs (`nav.from`). |
| `apps/shell/src/shell/dom.ts` | `ONLINE_MS` (2000), `OFFLINE_MS` (2000), `LINE_MIN_MS` (400); `toastView(doc, stage, assign, timer?, s?): {note(n), net(n)}` replaces `noteView`: `#line` and the toast `#note` first in `#stage`. "Offline" shows only once the state has held `OFFLINE_MS`, and "Back online" only after that. `statusView` hides `#status` when the text is null; `data-state` still follows the key; it joins the sentences of an end with no space when the tag is `ja` or `zh`. |
| `apps/shell/src/shell.ts` | Spreads `toastView(…)` into the deck's deps (`note`, `net`). |
| `apps/shell/src/shell.css` | The move (`.card`, `.card.wait`, `.card.away`, `[data-nav]`), `#stage { overflow: clip }`, the line, the toast (its icons as one SVG strip of masks; its text `--fs-sub`), reduced motion, forced colours, more contrast, `:lang(ja) { word-break: auto-phrase }`. |
| `apps/shell/i18n/<code>.json` | `online` and `hide` in each of the 15 files. |
| `apps/shell/test/browser/fixtures.ts` | `__probe.offline`: each new fake socket fails with 1006. |

Tests: new `apps/shell/test/dom/shell-toast.test.ts` (the order note, "Back online", "Offline"; the close; the wait
of "Offline" and no "Back online" without it; the same message keeps the toast; the armed action; the line's least
time). `shell-deck.test.ts`:
`data-nav` (forward, back, Forward; none with `hasUAVisualTransition` and on a rebuild); offline to the toast and
back online; the close until the state changes; no "Back online" at a swap; a card that never opened keeps the
status line; a note over "Offline"; the line. `shell.test.ts`: the stage's children; `statusView` with a null text;
no space between the sentences of an end in `ja` and `zh`.
`sizes.test.ts`: the pins, the bottom safe area only on the toast, only opacity and transform move.
`locales.test.ts`: three `translate="no"` in `dom.ts` (four since the final review: the loader too). The probe: case 22 reads the toast and the line; new cases 31
(the toast) and 32 (the move and the line); `shown()` waits until the box on screen stops moving. DEV 2.

### 24.5 The loader, the end screens and the back pill; the accent

ARCHITECTURE 9.13 item 5, 9.15 items 10 and 11, 16 item 62.

| File | Change |
|---|---|
| `apps/shell/src/shell/strings.ts` | `SCREEN_TEXT` (`late` "Still connecting…", `netLine` "Check your internet connection.", `retry` "Try again", `sessionLine` "Sign in to open this card again."), last in `EN`. The link shell only: the chat viewer does not bundle it. |
| `apps/shell/src/shell/state.ts` | `statusLine`: `failing` gives `["failing", "netLine"]`; a terminal with `signIn` gives `["session", "sessionLine"]`; the rest as before. `endLine` does not change. |
| `apps/shell/src/shell/dom.ts` | `statusView(el, {action?, retry?, root?, strings?})`: one span per sentence; at most one button (`signIn` with `action`, or `retry` on `failing` with `retry`); the same words again build nothing. `LOADER_MS` (`OPENING_MS`), `LATE_MS` (5000); `loaderView(doc, stage, timer?, s?): (on: boolean) => void` prepends `div.loader` and sets `#stage[data-cold]` and `aria-busy`. `barText(label, s?)` has no "‹ ". `FOLD_MS` (3000); `backBar(doc, stage, onBack, s?, timer?)` prepends the pill to `#stage`: classes `back`, `back fold`, `back unfold`, and the whole title in `aria-label`. |
| `apps/shell/src/shell/deck.ts` | `DeckDeps.cold?(on)`; `#cold` and `#warm(card \| null)`: on at `start()` and `retry()`, off at that card's first `shown`, or at its terminal or `failing` status. `#swap` gives the wait to a card that has not connected, else ends it. `retry()`: if the key of the card on screen is `failing`, `Shell.retry()`. |
| `apps/shell/src/shell/app.ts` | `Shell.retry()`: unless terminal, status `loading` and `conn.nudge()`. |
| `apps/shell/src/shell.ts` | `loaderView` right after `#stage` exists, on at once. `statusView` gets `retry`. `type Boot = {cold, retry}`; `bootOwner(addr, status, start, ui)` turns the loader off when its request fails, and routes "Try again" to that request until it runs again, then back to `deck.retry()`. |
| `apps/shell/src/shell.css` | `#status` for screen readers, and the end screens by `data-state` (`.status:has(> span)`, `--n` per state, `--t-end`, `--z-end`); the loader; the pill (`--z-pill`, the grid `18px 1fr` to `18px 0fr`, the plain circle under reduced motion); `--icons` in `:root` (seven cells), `-webkit-mask` with each `mask`; `.agents` hidden while `#stage` has `data-cold`; the accent `#1d1d1f`, dark `#f5f5f7`, with `--on-accent` `#fff`, dark `#1d1d1f`. |
| `apps/shell/i18n/<code>.json` | The four keys in each of the 15 files: 22 shell keys. |
| `apps/shell/test/browser/nav-probe.ts` | Cases 34 and 35; new `openDeck` options `phone`, `wait` and `script`; `openDeck` and `shown()` wait while `#stage` has `data-cold="wait"`; `KARTKA_SHOTS`. |

Tests: new `apps/shell/test/dom/shell-chrome.test.ts` (`loaderView`, `backBar`); `shell-deck.test.ts` ("the cold
open"); `shell.test.ts`; `locale.test.ts`; `sizes.test.ts` (the pins 60,000 B, 21,000 B gzip and 15,360 B; the
gzip pin is 21,504 B since the final review). What each checks: ARCHITECTURE 16 item 62. The probe: cases 34 and
35 (DEV 2).

**The final review (2026-12-24).** ARCHITECTURE 16 item 62, "The final review".

| File | Change |
|---|---|
| `apps/shell/src/shell/app.ts` | `EndScreen` adds `member`; `endScreen` gives it for a follow token with an owner root that ends `revoked` or `closed` before its `exp`; `ShellDeps.status` takes `member` (the path of "Open as member"). |
| `apps/shell/src/shell/deck.ts` | `CardHooks.status` and `DeckDeps.status` carry `member`; the deck puts in `DECK_TEXT.notShared`; `LABEL_BAD_RE`, `cleanLabel`, `BAR_ARIA_MAX` (64). |
| `apps/shell/src/shell/state.ts`, `dom.ts`, `shell.ts` | `statusLine(…, member)` gives `notShared`; `statusView({open})` draws "Open as member" (`location.assign`); `barText` and the pill's `aria-label` clean the label; the loader gets `translate="no"`. |
| `apps/shell/src/shell/locale.ts` | `LocaleDeps.online`: one more fetch after a network error, at the next `online`. |
| `apps/shell/src/shell.css` | `.line` 3 px with a 1 px `--bg` edge under its 2 px segment; `.back button:focus-visible` a ring of `--bg` and `--accent`; the reduced-motion circle has the blur. |
| `apps/core/src/agent/route.ts`, `shell/page.ts` | An owner-shaped path: 302 to its `/open/…` form (`ownerForm`, `shellRedirect`), also for a preview bot. |
| `scripts/configure.ts`, `apps/core/src/owner.ts` | `Cross-Origin-Opener-Policy: same-origin` in the shell profile and on every `/open` answer. |
| `apps/shell/test/browser/nav-probe.ts` | The shell server's 302 of an old owner path; case 27 checks it; `KARTKA_SHOTS` adds the line and the focused pill over a white and a black card. |

### 24.6 The back pill's corner check and `--kartka-top`

ARCHITECTURE 9.13 items 5, 10, 11 and 12, 16 item 65; decision 121 (А «Розумна»).

| File | Change |
|---|---|
| `packages/proto/src/bridge.ts` | `NavPortInfo.top?` (1 to `NAV_TOP_MAX`, 200); `NAV_PROBE_PX_MAX` (2,000); `NavRect {x, y, w, h}`; `NavProbeParams` (`NavRect` and `n`); `NavBusyParams {n, busy}`; `NavGoMethods` gains `nav.busy` → `null`; `NavPillNotifications` (`nav.probe`), in `BridgeNotifications`. |
| `apps/shell/src/rt/bridge.ts` | `navInfo` keeps `top` only as an integer 1 to `NAV_TOP_MAX`. `probeOf(p): NavProbeParams \| null`: exactly the keys `h, n, w, x, y`, `n` a safe integer, the others 0 to `NAV_PROBE_PX_MAX`. `onProbe(p)`, called for a good `nav.probe`. |
| `apps/shell/src/rt/dom.ts` | `cornerBusy(r: NavRect, doc?): boolean`: `elementsFromPoint` at the middle of each cell of a 12 px grid (2 × 2 at least), each element once, `html` and `body` skipped; busy if a visible element has its own text with a text rectangle that crosses `r`, or is a control or media element (`BUSY_TAG`, `[role=button]`, `[tabindex]`). |
| `apps/shell/src/rt/runtime.ts` | First in `onPort`: `--kartka-top` on `documentElement` (`setProperty`), `${top}px` or `0px`. `onProbe` sends `nav.busy {n, busy: cornerBusy(p)}`. |
| `apps/shell/src/shell/bridge.ts` | `CHECKS["nav.busy"]`: exactly `n` (a safe integer) and `busy` (a boolean). |
| `apps/shell/src/shell/app.ts` | `ShellDeps.top?(): number`, put in the port message as `nav.top` when above 0. `Shell.probe(rect, done)`: one ask at a time (`n`), sent at the first shown frame or at once; `NAV_REVEAL_MAX_MS` with no answer, the end or `failing` gives `done(null)`; `nav.busy` with the last `n` gives `done(busy)`. |
| `apps/shell/src/shell/deck.ts` | `type PillAsk = (r: NavRect, done: (busy: boolean \| null) => void) => void`; `DeckDeps.bar(label, ask?)`; `#bar(card)` passes `card.shell.probe` at `start()` and each `#swap`. |
| `apps/shell/src/shell/dom.ts` | `BACK_TOP` (52). `backBar`'s function takes `(label, ask?)`; each call is a show: class `back wait`, the button's box in `#stage` to `ask`; free gives `back` and the fold timer; busy or `null` gives `back fold born`. No `ask`: free. |
| `apps/shell/src/shell.ts` | `top: () => (nav.label === null ? 0 : BACK_TOP)` in the Shell deps. |
| `apps/shell/src/shell.css` | `.back.wait:not([hidden])` unseen, with no transition or animation; `.back.born` has no chevron swell; reduced motion: no transform on `.back.wait`. |
| `apps/core/src/mcp/guide.ts` | The base's page runtime: "A top-left header takes padding-top: var(--kartka-top, 0px) for Back."; the `nav` topic: one bullet with 52px; 16 other lines of the base in fewer words. No tool, schema or `_meta` changes. |
| `apps/shell/test/browser/nav-probe.ts` | `Fixture.rt?` (a card's own rt); `roomPage`; case 35: a free corner, a busy corner, the rectangle's place (a button under the pill and past it, a title under it), an empty corner, the old rt and the old-nav rt, reduced motion; shots `pill-free-open-*`, `pill-busy-folded-*`, `pill-busy-tapped-*`. |

Tests: new `apps/shell/test/dom/rt-pill.test.ts`; `shell-chrome.test.ts`, `shell-deck.test.ts` and
`deck-units.test.ts` ("the corner check"); `mcp-units.test.ts`, `mcp-budget.test.ts` (the `nav` topic cap 3,726 B);
`rt.test.ts` (45,200 B) and `sizes.test.ts` (`shell.js` 61,440 B on its branch; 63,000 B and 22,400 B gzip after
the merge with the share panel). What each checks: ARCHITECTURE 16 item 65.

## 25. A link's end moves (2026-12-24)

ARCHITECTURE 9.14, 16 item 63 and decision 122. One builder; no new module. The share panel's link request gets
a third op, `extend`. MCP does not change: no tool, no schema and no description.

### 25.1 Rules

- The Worker (`owner.ts` `parseOp`) takes only the keys `op`, `link_id`, `expires_in` and `from`. `expires_in` is
  required: one of `EXTEND_STEPS_S` (86,400, 604,800, 2,592,000) or `null`. `from` is absent or `"now"`, and
  `"now"` needs a number. These checks come before any DO request, as the checks of a create.
- The DO (`extendLink`) checks the same input again, as RPC input is unparsed. After `linkCaller`, it reads the
  row. An unknown, revoked or expired link is `not_found`. `from` must fit the row: `fromNow` exactly when the
  link has no end. The new end is at most `EXPIRES_IN_MAX_S` after the DO's clock. From the read to the write
  there is no await.
- The token and the URL do not change. The row is the only authority for the end.
- A change of the end sets `until` in the attachment of each socket tagged `l:<linkId>` (kind `link`), and fans
  `{from, root: "l:<linkId>", mode: "recheck"}` out to the card's edges. No change (no end again): no write, no
  fan-out.
- No log.

### 25.2 Files and signatures

| File | Module | Change |
|---|---|---|
| `apps/core/src/share-links.ts` | share links | `EXTEND_STEPS_S`, `EXTEND_REASON`, `FROM_REASON`, `EXTEND_FAR_REASON`; `type ExtendInput = {by: number \| null; fromNow: boolean}`; `checkExtend(by, from)` gives `{ok, value}` or `{ok: false, field, reason}`. |
| `apps/core/src/contracts.ts` | coordinator | `type ExtendRefused = Invalid & {field: "expires_in" \| "from"; reason: string}`. `ArtifactStub.extendLink(caller: MemberCaller, linkId: LinkId, input: {by, fromNow}): Promise<Ok<{link: LinkRow}> \| Denied \| Invalid \| ExtendRefused>`. |
| `apps/core/src/do/artifact.ts` | artifact-do | `extendLink`: `linkCaller`, the input, the row, `from` and the 366-day bound, `UPDATE links SET expires_at = ? WHERE id = ? AND revoked_at IS NULL`, the attachments, the `recheck` fan-out. |
| `apps/core/src/owner.ts` | mcp | `EXTEND_KEYS`; `OP_REASON` is now `"create", "revoke" or "extend"`; `EXTEND_BODY_REASON` "op, link_id, expires_in and from (optional) only". `LinksOp` gains `{op: "extend", linkId, input}`. An `ExtendRefused` of the DO is 400 with its `field` and `reason`; the rest as `refused`. The answer is `{link}` through `linkBody`. |
| `apps/shell/src/paths.ts` | shell | `LinksOp` gains `{op: "extend"; link_id; expires_in: number \| null; from?: "now"}` (a type only; no UI calls it yet). Section 26: `LinksOp` is in `share/links.ts` now, with `expires_in` one of `EXTEND_STEPS_S` or null. |

### 25.3 Tests

- `apps/core/test/artifact.test.ts`: +7 days on the end; `null`; `null` again (no change); `from` against the row;
  add an end from now; up to 366 days from the DO's clock, and past it with the end kept; a bare `invalid` for a
  step outside the set, a fraction, NaN, Infinity, a negative, `MAX_SAFE_INTEGER`, a string, a non-boolean
  `fromNow`, and `null` with `fromNow`. Unknown, revoked, expired and a bad id are one `not_found`, and the rows stay
  ended; a stranger `not_found`; a link `forbidden`; the trash `trashed` for a working and an unknown id. An owner
  token and a `vm` session get `not_found`. Sockets: a link socket and a chat card stay open past the old end
  (after an eviction too), and a link socket ends at the new end; `data.json` works after the old end; no end keeps
  a socket open a year on; an added end closes it. The fan-out: `recheck` to every edge on a change, none with no
  change, a refusal or an owner token; a real follow socket closes with 4001, and A vouches with the new end.
- `apps/core/test/owner-links.test.ts`: the extend answer (the row of the list, the same `url`), two DO requests and
  one slot, an editor, `from` against the row (400 after the member), from now, past 366 days; revoked, expired and
  unknown give the same 404 JSON bytes, and the rows stay ended; the trash 410 for a working and an unknown id; the
  body refusals before any DO (keys, link id, `expires_in` absent or outside the set, `1e400`, `from`); the
  non-member's plain 404 and the 429 of the slot for an extend too.
- `apps/core/test/share-links.test.ts`: the steps and the three reasons word for word; `checkExtend` (a step, `null`,
  `from`; out of the set, NaN, Infinity, a fraction, a string; `from` with `null` or another value).
- `apps/shell/test/dom/paths.test.ts`: an extend is the same POST, and a refusal keeps its `field`.

## 26. The share panel (2026-12-24)

ARCHITECTURE 9.14, 9.16, 16 item 64 and decision 123. The owner's share panel: the trigger in `shell.js`, the
panel in the lazy `share.<hash>.js` and `share.<hash>.css`, and its words in 15 lazy files. A new folder of the
shell builder, `apps/shell/src/share/`; no new module of the Worker.

### 26.1 Rules

- `shell.js` holds only `share/trigger.ts` and the types of `share/api.ts`. The rest of `src/share/**` is in
  `share.js` only. The chat viewer bundles no file of `src/share/`.
- `share/links.ts` is the one client of the link request (9.14 item 5): no DOM type and no Workers API, so core's
  tests import it. The panel, the probe and `apps/core/test/owner-links.test.ts` use it. It sends no token and
  takes the path from the card's id.
- An extend goes once per tap, never again by itself. `expires_in` is one of `EXTEND_STEPS_S` or `null`; any other
  number is refused before a request.
- The panel's words: the keys of `SHARE_PARTS_EN`, each starting with `share`, none on `MANGLED_PROPS`; each
  `parts/i18n/<code>.json` has the same keys and the same `{name}` slots (the build checks them). Text goes in with
  `textContent`; no style is written.
- The toast of the sheet lives in the dialog. A view may mark one element with `data-toast-above`: the toast then
  goes in it (the details' wrap, so it sits above their top edge). On close it goes back to the dialog's foot.

### 26.2 Files and signatures

| File | Module | Change |
|---|---|---|
| `apps/shell/src/share/trigger.ts` | shell | `shareAllowed(card, key)`; `shareTrigger(deps): {sync(card, key), isOpen(), note(n), button}`: the button in `#stage`, the lazy `import()` of `SHARE_JS` and the `<link>` of `SHARE_CSS` on the first touch, once per page. `COPIED_MS` (2000). |
| `apps/shell/src/share/api.ts` | shell | Types only, on `MANGLE_SHARED`: `ShareHost`, `ShareCard`, `SharePanel {open, close, isOpen}`, `ShareModule {mount}`, `ShareCtx`, `ShareView`, `MountContent`, `CopyResult`, `SendResult`; re-exports `links.ts`. |
| `apps/shell/src/share/links.ts` | shell | `LINKS_HEADER`, `LINKS_VALUE`, `EXTEND_STEPS_S`, `ExtendStep`, `LinkLevel`, `LinkRow`, `LinksOp` (create, revoke, extend), `LinksError` (`session`, `offline`, `rate`, `cap`, `invalid`, `unavailable` with `status`), `LinksResult<T>`, `LinksApi {list, create, revoke, extend}`, `linksInit(op?)`, `linksApi(fetch, path)`. |
| `apps/shell/src/share/panel.ts` | shell (share.js entry) | `mount(host, content = panelContent): SharePanel`: the `<dialog class="sheet">`, its toast, the words (`wordsPath(code)`, `decodeWords`), `sheetReady`, `CLOSE_MAX_MS` (450), `CSS_WAIT_MS` (1000), `TOAST_MS` (2000). |
| `apps/shell/src/share/view.ts` | shell | `panelContent`: the form, Link ready, the list, the details and Extend; `recentNames`, `capital(s, tag)`, `YEAR_MS`, `RATE_WAIT_S`, `NAMES_MAX`. A 404 of an extend or a revoke, and a 400 `from`, reload the list. |
| `apps/shell/src/share/send.ts` | shell | `isLinkUrl`, `copyLink(url, env)`, `sendLink(url, person, env)` (Web Share with the URL only; else copy). The clipboard refused: a read-only `input.sheet-url` in the sheet, the URL in `.value` only, `aria-label` `env.label` ("Link", never the URL: it holds the token), `spellcheck` off. |
| `apps/shell/src/share/qr.ts` | shell | `qrEncode(text, mask?)`, `qrSvg(doc, text, label)`, `versionFor`, `penalty`, `formatBits`, `versionBits`, `QR_MAX_VERSION` (10), `QUIET` (4). |
| `apps/shell/src/share/parts/*.ts`, `parts/i18n/<code>.json` | shell | The parts: `form`, `linkReady`, `linkRow`, `linkList`, `notice`, `radioGroup`, `expiryOf`, `expiryNode`, `accessText`, `dateTime`, `linkState`; `SHARE_PARTS_EN`, `shareText(tag, table)`, `decodeShareTable`; 15 words files. |
| `apps/shell/src/share/share.css`, `parts.css` | shell | The sheet, the views, the details (a column from the bottom: the toast above the sheet), the parts (`sp-` classes). |
| `apps/shell/src/shell.ts`, `shell/strings.ts`, `shell.css`, `i18n/*.json` | shell | The trigger after the loader in `#stage`; the status wrapper calls `share.sync`; the Esc guard; `SHARE_TEXT` (`share`, `close`, `copied`); section 7 of `shell.css` (the trigger, hidden over the end screens). |
| `apps/shell/scripts/build.ts`, `build-lib.ts` | shell | `share.js` and `share.css` before `shell.js` with one mangle cache; `src/generated/share.gen.ts`, `share-locale.gen.ts`; `SHARE_FILE_RE`, `SHARE_LOCALE_RE`; the build deletes old `static/share.*` and `static/s-*`. |
| `apps/core/src/shell/page.ts` | shell host | `HASHED_ASSET_RE` also takes `share.<hash>.(js\|css)` and `s-<code>.<hash>.json`: immutable. |
| `apps/shell/src/paths.ts` | shell | Removed: `LinksOp`, `ShareLink`, `ShareLinks`, `LinksAnswer`, `linksInit`, `ownerLinks` (now `share/links.ts`). |

### 26.3 Tests

- `apps/shell/test/dom/share.test.ts`: the trigger's rules (a follow token at level owner too), one lazy load, a
  retry after a failed load, the sheet (words, focus, its stylesheet, Esc, the scrim, ×, the 450 ms fallback), the
  words files, and the client (`linksInit`, `linksApi`: every request shape and error).
- `share-panel.test.ts`: the form, Link ready, the list, revoke (a 404 reloads the list), the details (the capital
  of the time left, the toast above them), Extend (one request per tap, the route's refusals, the 366 days).
- `share-parts-{form,format,list,ready,safety}.test.ts`, `share-qr.test.ts` (a v2 matrix that `BarcodeDetector`
  decoded), `shell-share.test.ts` (through `shell.ts`).
- `apps/core/test/owner-links.test.ts`: "the panel's own client … passes the route".
- `apps/shell/test/scripts/sizes.test.ts`: the pins of `share.js`, `share.css` and the words files; no panel words in
  `shell.js`, an `l-` file or the viewer.
- The probe: cases 36 and 37 (DEV 2).
