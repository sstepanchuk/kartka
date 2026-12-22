# kartka: parallel modules

Version 1, 2026-12-20; section 9 (integration) added the same day; section 10 (M4, the chat card: two modules)
added 2026-12-21; section 11 (outside images, agent uploads and the media cleaner: three builders) added
2026-12-22; section 12 (one Worker, two hosts: module ownership after the move) added 2026-12-22. Six modules were
built in parallel against fixed contracts, M4 added two more, and section 11 three more. This file says who owns
which file, which contract each module implements or consumes, and what its tests must show.

Sections 1–11 are build records. Their file paths, Worker names (`kartka-core`, `kartka-shell`) and hosts
(`mcp.kartka`, `img.kartka`) are as they were then. Section 12 maps them to the current tree and holds the current
ownership; where they differ, section 12 holds.

Read first, in this order:
1. `docs/ARCHITECTURE.md` and `docs/DECISIONS.md` (the source of truth).
2. `apps/core/src/contracts.ts`: the contract between modules, with semantics written into its comments.
3. `packages/proto/src/*`: wire types (`data.ts`, `ws.ts`, `bridge.ts`, `page-api.ts`), id formats (`ids.ts`) and
   validators (`guards.ts`).
4. `docs/research/F-build-facts.md` for platform facts. Follow it over memory.

---

## 0. Rules for every module

### Ownership

- Edit only the files listed under your module. You may create new files only under your module's listed
  directories and test-file prefixes.
- Everything else is frozen. That includes everything in section 7 and the files of other modules. If you need
  a change there (a new proto type, a contract tweak, a dependency, a config binding), do not edit it. Put it
  under `needs_from_others` in your result, naming the file and the exact change.
- Do not edit `package.json`, `wrangler.jsonc`, `tsconfig*.json` or `vitest.config.ts`.
  `worker-configuration.d.ts` is generated and not committed (below). The dependencies you have are listed below.

### Dependencies already installed

| Package | Runtime deps | Dev deps |
|---|---|---|
| `@kartka/core` (apps/core) | `@kartka/proto`, `@modelcontextprotocol/server` 2.6.0 (brings `@modelcontextprotocol/core` 2.6.0), `jose` 6.3.1, `zod` 4.6.7 | `vitest` 5.1.2, `@cloudflare/vitest-plugin` 1.13.0, `wrangler` 4.176.0, `@types/node` |
| `@kartka/shell` (apps/shell) | `@kartka/core` (exports `./contracts`, `./tokens`, `./hosts`, `./internal`, `./media`), `@kartka/proto` | `vitest`, `happy-dom` 21.0.4, `esbuild` 0.28.2 |

### Language and style

- TypeScript 7.1.2 only; `tsc` checks types. No hand-written JS. Strict types; `any` only at a boundary, with a
  comment that says why.
- Comments are brief, in English, and say why.
- Times: every DO row and RPC argument uses epoch **milliseconds**. Token `exp` (tokens.ts) uses unix
  **seconds**; on the wire, `ctExp` / `CtMessage.exp` are `exp * 1000`.
- Emails are lowercase and trimmed before they reach any DO.

### Cost rules (DECISIONS 3, ARCHITECTURE 11)

- No KV, no D1, no cron. The only DO timer is the trash alarm.
- Use hibernatable WebSockets only (`ctx.acceptWebSocket`), with no `setInterval` or `setTimeout` in DOs.
- One document change writes one row. No counter rows, no secondary indexes.
- Fail fast: a request with a bad token, id or shape is answered before any DO is touched.
- One DO request per flow. RPC methods take a `Caller` and check access themselves (contracts.ts header).

### Commands

From the repo root:

```
pnpm install
pnpm -r typecheck     # all packages; builds generated files first
pnpm -r test          # all packages
pnpm build            # shell.js, rt.gen.ts, kartka-d.gen.ts
pnpm --filter @kartka/core test     # one package
pnpm --filter @kartka/shell test
```

Never deploy, never create Cloudflare resources, never put secrets, never commit. Tests run with
`remoteBindings: false` and must not open a remote session.

### Generated files (built by `apps/shell/scripts/build.ts`; never edit, never commit)

- `apps/shell/static/shell.js`, built from `src/shell.ts`.
- `apps/core/src/generated/rt.gen.ts` exports `RT_VERSION` (a 16-hex hash) and, as default, the rt IIFE source
  ready for an inline `<script>`.
- `apps/core/src/generated/kartka-d.gen.ts` exports, as default, the `kartka.d.ts` text for agents (page-api.ts plus
  the `kartka` and `claude` globals).
- `apps/core/src/generated/viewer.gen.ts` exports `VIEWER_VERSION` and, as default, the chat viewer's HTML.
- `apps/core/worker-configuration.d.ts` (the `Env` types) is made by `wrangler types` (`pnpm types`), not by
  build.ts. core's `typecheck` runs it; run `pnpm types` yourself after a `wrangler.template.jsonc` change so the
  editor sees the new bindings. It is in `.gitignore`.
- `apps/core/wrangler.jsonc`, `apps/shell/static/_headers` and `apps/core/src/generated/deploy.gen.ts` are written by
  `scripts/configure.ts` from the template, `kartka.config.json` and `kartka.state.json` (DEV.md 4). build.ts runs
  it first.

The package `test` and `typecheck` scripts run the build first. `wrangler dev` and `wrangler deploy` run it
through the `build` hook.

### Test infrastructure

- **The Worker** (`apps/core/vitest.config.ts`): one workerd project that loads `wrangler.jsonc`. Every Worker test
  is here, the shell's code routes and the end-to-end test included (`test/shell/`).
  - Fixed keys `K_LINK`, `K_CONTENT`, `K_VIEW` and `K_IMAGE` are bound (read them from `env`).
  - A test `outboundService` answers the Access JWKS, the team's OAuth metadata and the end-to-end test's image
    site; any other outbound fetch gets 599.
  - Storage is isolated per test file and shared within a file, so use a distinct artifact id per test.
  - `cloudflare:test` gives `runInDurableObject`, `runDurableObjectAlarm` and `evictDurableObject`.
  - `exports.default.fetch` calls the Worker.
  - `ANALYTICS_SQL` exists but throws ("needs to be run remotely"). `OPENS` accepts writes and drops them.
  - Fake timers do not move SQLite time or fire alarms. Inject clocks instead.
- **The browser code** (`apps/shell/vitest.config.ts`) has two projects:
  - `dom` runs `test/dom/**/*.test.ts` under happy-dom. `shell.ts` and `rt.ts` run on import, so set
    `history.replaceState` and the DOM first, call `vi.resetModules()`, then use dynamic `import()`.
  - `node` runs `test/scripts/**/*.test.ts` (build scripts).

### Typed stubs

- Never call methods on `env.ARTIFACT.get(...)` directly. Recursive JSON types make the generated stub types
  fail with TS5114.
- Use `artifactStub(env.ARTIFACT, id)` and `spaceStub(env.SPACE, email)` from `contracts.ts`. They work in the
  Worker and in its tests. A class method with a recursive-JSON result also typechecks fine through `artifactStub`
  and inside `runInDurableObject` (verified).
- `contracts.ts` uses Workers types (`DurableObjectId`, `DurableObjectStorage`). Import it from Worker code and
  tests only, never from browser code (`shell.ts`, `rt.ts`, `src/shell/**`, `src/rt/**`).
- RPC results are plain objects. Branch on `ok`.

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
  `structuredContent` (ARCHITECTURE 16 item 12), at most `MCP_RESULT_MAX_BYTES` (40 KiB; errors 10,000 bytes).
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
  events, not counts (AE samples only far above a personal artifact's volume).
  Inject it so tests use a fake.
- **`guide`** returns plain text: without `topic` the basics (runtime, CSP, rules, limits, under 8 KB); topics
  `api` (the default export of `src/generated/kartka-d.gen.ts`), `data` and `tools`.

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
  **`kartka_list`** uses `spaceStub(env.SPACE, email).list`. **`kartka_delete`** and **`kartka_restore`** call `trash`
  and `restore`.
- **Links.** `link_create` and `link_list` mint tokens with `mintLinkToken` and build URLs with `shellUrl`.
  `link_revoke`. `link_log` uses `OpensReader`.
- **Members.** `member_add` and `member_remove` take `{ref, email}`, resolve `ref` with `ownerTarget` (the Access
  email; a link's token is ignored), normalize the email and call `addMember` or `removeMember`. Both return the
  member list (`email`, `role`); an editor who leaves gets `left: true` instead. `link_list` adds `members` to its
  first page, inside the page budget.
- **Data.** `data_get`, `data_query` and `data_write` validate with `validateWriteOps` and `validateQuery`
  first (fail fast), and check `writeId` with `parseMcpWriteId` (`<client>.<n>`, client of at least
  `MCP_WRITE_CLIENT_MIN` characters). Then they call `dataGet`, `dataQuery` and `dataWrite`; the DO namespaces the
  `writeId` per caller (section 2).
  `dataQuery` takes `{since?, cursor?, maxBytes}` and returns `StorePage` (the DO checks the cursor with
  `readCursorError` too); `data_query` wraps the cursor in an opaque string bound to the query.
- **`files_list`** uses `listFiles`. URLs are `contentFileUrl(id, ct, rev, fileId)`, with a fresh
  `mintContentToken` for the `rev` that `listFiles` returned.
- **Errors.** Map them to MCP tool errors whose text is the JSON `{ error, ...details, hint }`. A `conflict`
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
    `type ViewerOpenArgs = { ref: string }`.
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
     (`publishBody` already has `id`, `title`, `open_url`).
   - `kartka_show`: title "Show artifact", description exactly "Show an artifact as a live card in this chat. Returns
     id, title, version, open_url.", input `{ ref }`, annotations READ. `linkOrMemberTarget(ref)`, then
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
   the card is open." `guide()` stays under `GUIDE_DEFAULT_MAX`.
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
  minutes ahead; tools/list shows `CARD_META` on the three tools and `visibility: ["app"]` on `viewer_open`;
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
   to 25 MB): guide {topic: \"upload\"}." and the per-version limits.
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
| hold budget | `apps/core/src/hold.ts` | `apps/core/test/mcp-hold.test.ts`, `apps/core/test/shell/worker.test.ts` |
| mcp | `apps/core/src/mcp.ts`, `access.ts`, `owner.ts`, `publish.ts`, `wellknown.ts`, `apps/core/src/mcp/**` | `mcp*.test.ts`, `upload-mcp.test.ts`, `wellknown.test.ts` |
| content and image proxy | `apps/core/src/content.ts`, `apps/core/src/images/**` | `content.test.ts`, `images-*.test.ts`, `compat.test.ts` |
| store, artifact-do, space | `apps/core/src/do/**` (`store.ts`, `artifact.ts`, `space.ts`, `schema.ts`) | `store.test.ts`, `artifact.test.ts`, `space.test.ts`, `schema.test.ts` |
| media cleaner | `apps/core/src/media/**` | `apps/core/test/media/**` |
| browser shell, rt, viewer | `apps/shell/src/**`, `apps/shell/static/index.html`, `apps/shell/static/shell.css` | `apps/shell/test/dom/**` |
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
