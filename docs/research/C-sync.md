# C. Data and sync model for a personal artifacts runtime on Cloudflare

Researched 2026-12-20. Scope: one Durable Object (DO) per artifact, R2 for images. Agents write single-file HTML pages with no build step. Visitors open a link and enter data, and the data syncs live. Agents (Claude Code, claude.ai, Gemini) read and sometimes write the same data as plain JSON.

Constraints added mid-task by the user:
1. Use as little Cloudflare quota as possible (requests, DO duration, rows read and written, storage), work on the Workers Free plan, and need no extra round-trips on page load.
2. Share links have three levels: **view**, **contribute** (create entries, change only your own) and **edit** (change everything). A Zero Trust login gets full owner access. So the model needs per-entry ownership.
3. Agents read through an MCP tool and through a plain JSON URL that uses the same link token. MCP resource subscriptions are out of scope.

Source numbers `[n]` refer to the list at the end. Quota figures marked "estimate" are my own arithmetic from the published pricing rules, not measurements.

---

## 1. Recommendation in one paragraph

**Build a small, server-authoritative document store yourself, inside the artifact's DO (option 1).** Its page API should be a subset of Anthropic's `db` contract, so agents already know how to write against it. Store one SQLite row per document in a `WITHOUT ROWID` table, so each edit writes exactly one row, and add no secondary indexes. Push changes over a hibernatable WebSocket. `update` merges recursively, as Anthropic's does: arrays are replaced and `{"__delete__":true}` removes a field. Page writes can take an optional `ifVersion`, and agent (MCP) writes must take one. A server-managed `owner` column, exposed to pages as read-only `_owner`, enforces the "contribute" level. The page loads with its data already inlined in the HTML, so a read-only visitor costs one DO request and no WebSocket is needed to render. Add a `window.storage`-style KV shim on top of the same table, at almost no cost. Images go to R2 through a separate `assets` API, and documents store only the id. **Yjs is optional, for collaborative long text only.** It runs in a second DO class (y-durableobjects v2). Edit level may join any text; a contributor may join only the text of their own entry, checked when they connect. Its plain-text form is copied back into the document when the room goes idle, so MCP and JSON readers never see CRDT bytes.

**Runner-up: TinyBase 10.1** (`MergeableStore` + `WsServerDurableObject`). It is the only off-the-shelf engine that fits a no-build page: 16.7 KB gzipped [29], zero dependencies [29] and plain ESM on esm.sh [34]. It also runs a sync server on a SQLite DO [30], merges per cell [32], works offline-first, and since v10.1 can authorize each write per cell [31]. It loses to option 1 on server-side JSON read/write and server-side queries (both unverified, section 8), on how much the sync protocol talks on each connect (section 5), on the gap between its data model and the Firestore-like API agents already use, and on bus factor: one npm maintainer account, `tinyplex` [27].

---

## 2. Reference points: what Anthropic actually ships

### 2.1 `db` (runtime contract 0.2.111)
Source: tool output from `describe_capabilities(db, types:true)` and the `db_write` / `db_query` tool schemas, retrieved 2026-12-20 [4][5]. It has no public URL.

- **Data model.** JSON documents at slash paths. An even number of segments is a document, an odd number is a collection. Methods: `get`, `set` (full replace), `update` (merge; the document must already exist), `delete`, `add`, plus `where` (up to 10 filters), a single `orderBy`, `limit` (1–1000) and `onSnapshot` [4].
- **`update` semantics.** Nested objects merge recursively, and anything else, arrays included, replaces the field wholesale [4]. That is effectively RFC 7386 [46].
- **Page-side concurrency.** "Writes are last-writer-wins; there are no transactions." There is a cooperative `acquire` lease for single-writer cases [4]. **The page API has no `ifVersion`.**
- **Agent-side concurrency.** The MCP `db_write` tool *requires* `ifVersion` on every op that touches an existing document. A call of up to 50 ops commits all or none. It also offers `idempotencyKey`, a `merge` op and a `{"__delete__": true}` field sentinel. `db_query` returns each document's `version` and `updatedAt` [5].
  - The brief said Anthropic's db has per-document `ifVersion`. That is true only on the agent side. The split makes sense: agents read, think for a while, then write, so their writes go stale far more often than a human's click.
- **Limits.**
  - Documents: at most 256 KiB and 32 levels deep each, 25,000 per database, 100 MB per database [4][1].
  - Queries scan the collection without indexes, so keep collections to "hundreds to low thousands" of documents [4].
  - At most 64 subscriptions per view [4].
- **Offline and cache.** `metadata.fromCache` and `hasPendingWrites` are exposed. If the realtime stream is unavailable, it falls back to periodic refresh about every 30 s [4].
- **Images.** Never store images as base64 in documents. Use `assets` and store the id [4]. Uploads: up to 20 MB per file, 5,000 files and 1 GB per artifact [1].

### 2.2 `window.storage` (legacy)
- **Official facts.** It is called "legacy" storage: 20 MB per artifact, text only, and unpublishing deletes it. New artifacts get 100 MB and 25,000 documents [1].
- **Exact shape (unofficial).** The methods, key and value limits and last-write-wins come from community write-ups [3]. Treat them as unofficial.
  - `get(key, shared?)` → `{key, value, shared}`
  - `set(key, value, shared?)` → `{key, value, shared}`
  - `delete(key, shared?)` → `{key, deleted, shared}`
  - `list(prefix?, shared?)` → `{keys, prefix?, shared}`
  - Keys: under 200 characters, with no whitespace, `/`, `\` or quotes. Values: under 5 MB.
  - Concurrent updates are last-write-wins [3]. Rate limits, and a `get` of a missing key that *throws*, appear only in unofficial sources that this document does not cite.
  - No source documents a **subscription or live update**. Unofficial sources that this document does not cite advise batching related data into a single key. That pattern turns into "whole blob, last write wins" as soon as two people edit.

---

## 3. Comparison table

Legend: ✅ good fit · ⚠️ workable with caveats · ❌ poor fit for this use case.

| | **1. Own doc store on DO SQLite + WS** | **2. KV (`window.storage` style)** | **3. Single JSON state (Agents SDK `State`)** | **4a. Yjs (y-partyserver / y-durableobjects)** | **4b. Automerge** | **4c. Loro** | **5a. TinyBase** | **5b. LiveStore** | **5c. Jazz 2** | **5d. Replicache / Zero** |
|---|---|---|---|---|---|---|---|---|---|---|
| (a) No-build page code an agent writes reliably | ✅ The SDK is your own static script, and the API mirrors `db` [4] | ✅ 4 methods [3] | ✅ `AgentClient` has `setState` and `state` [9] | ⚠️ 28 KB gz plus a provider [28]. Two Yjs copies on a CDN break it [25][26] | ❌ 2.09 MB gz [28], plus a WASM loader | ❌ ~970 KB gz WASM [37] | ✅ 16.7 KB gz, no dependencies [29], ESM on esm.sh [34] | ❌ Needs Vite and a web worker [41] | ❌ Generated schema and permissions files [45]. Thin client ~160 KB gz [44] | ❌ Build step. Zero needs Postgres [43] |
| (b) Live sync, offline, same-item conflicts | ⚠️ Live over WS. Field-level last-write-wins through merge, optional `ifVersion`. Online-first unless you add an outbox | ❌ No live updates. Last-write-wins per key [3] | ❌ Every change rewrites and broadcasts the **whole** value [7][8] | ✅ Character-level merge, offline-capable | ✅ CRDT merge, offline | ✅ CRDT merge, offline | ✅ Per-cell last-write-wins on a hybrid logical clock, offline with a local persister [32][30] | ✅ Event-sourced, offline | ✅ Local-first client | ✅ |
| (c) Server reads/writes plain JSON (MCP + JSON URL) | ✅ The rows *are* JSON. Agent writes go through the same code path | ✅ | ✅ `this.state` [6] | ⚠️ `getYDoc()` / `updateYDoc()` exchange binary Yjs updates [23]. You must convert to and from JSON | ⚠️ WASM in the Worker | ⚠️ WASM in the Worker, `toJSON()` [37] | ⚠️ Via the store your `createPersister` builds [33]. Not verified, see section 8 | ❌ Event log | ⚠️ `db.all()` in a backend route [45] | ❌ |
| (d) Queries | ✅ Server side with SQLite JSON functions [14], or client side | ❌ Prefix list only [3] | ❌ Client side only | ❌ | ❌ | ❌ | ⚠️ TinyQL / indexes, in memory on the client | ✅ SQL on the client | ✅ | ✅ |
| (e) Images and blobs | ✅ R2 `assets`, id stored in the document | ❌ Text only [1] | ❌ | ❌ | ❌ | ❌ | ❌ (do it yourself) | ❌ | ✅ R2 blobs [45] | ❌ |
| Per-entry ownership ("contribute" level) | ✅ Server-managed `owner` column checked on each write (pages see it as read-only `_owner`) | ⚠️ Key-prefix convention | ❌ Must diff the whole state in `validateStateChange` [7] | ❌ Updates are opaque. y-partyserver has only a read-only mode [21] | ❌ | ❌ | ⚠️ `canWriteCell` / `authorize` (v10.1) [31]. The docs show role and table checks; a check against each row's owner, and handling of deletes, are unverified | ⚠️ | ✅ Permissions file [45] | ✅ |
| (f) Maturity, licence (Dec 2026) | Your own code. Design proven by Anthropic's `db` [4] | n/a | `agents` 0.37.1, Dec 17 2026, MIT [27]. `State` docs dated Oct 29 2026 [7] | yjs 13.6.33 stable (Sep 2026); v14 still RC (rc.31, Dec 2026) [24]. y-partyserver 2.2.0 (Apr 2026) [27]. y-durableobjects 2.1.0 rewrite (Dec 16 2026) [23][27]. All MIT/ISC | automerge 3.6.0 and automerge-repo **3.0.0, both Dec 18 2026**. The repo's backend was replaced (breaking) [36][27] | loro-crdt 1.21.2, MIT [27]. No DO server shipped, only a Node test server and a Rust server [39] | 10.1.0, Nov 12 2026, MIT, very active [27][31]. One main maintainer | 0.5.1, beta [40][27] | 2.0.0-beta.11 [27]. Cloudflare support "experimental" [45] | Replicache in maintenance mode [42]. Zero needs Postgres [43] |
| (g) Cloudflare quota per edit (estimate, section 5) | 1 WS message in, **1 row written** | Same as option 1 | 1 WS message, 1 row (but the row is the whole state) | 1 message per keystroke batch. y-durableobjects writes 61 rows for 300 edits/min [23] | n/a | n/a | Several messages on each connect. 1 row per change (whole store in JSON mode, or 1 row per Row in fragmented mode) [30] | n/a | n/a | n/a |
| Works on Workers Free (storage backend only; see note below) | ✅ SQLite DOs are allowed on Free [12] | ✅ | ✅ | ✅ (y-durableobjects v2 requires SQLite storage [23]) | ? | ? | ✅ (SQL persister) [30] | ? | ? | ❌ |

**Note on Free.** The ✅ in the last row checks only the storage backend. On Free, a Worker invocation gets 10 ms of CPU [16]. DO calls get 30 s of CPU by default; that row of the limits table makes no plan distinction [11]. Keep all sync logic in the DO, and let the Worker only route requests and check tokens.

**First-party option.** I found no Cloudflare data-sync product beyond the Agents SDK `State` capability [7] and the experimental `partysync` library [22]. "Cloudflare Realtime" means WebRTC (SFU, TURN, SIP), not data sync [19]. This means none was found, not that none exists.

---

## 4. Option notes (only what matters for the decision)

**3. Single JSON state (Agents SDK).**
- `State` "stores one JSON value in the Durable Object's SQLite database" [7].
- "Every change rewrites the whole value, so keep large or relational data in your own tables" [7].
- Clients push with `setState(...)` and receive the full state in `cf_agent_state` messages [8][9].
- So when two people edit different items at the same time, one overwrites the other.
- Per-entry ownership would need a synchronous diff of the whole state inside `validateStateChange` [7].
- **Use it at most for tiny page settings, not for data that people enter.**

**Patch formats.**
- JSON Merge Patch (RFC 7386): `null` removes a member, and a non-object value, *arrays included*, replaces the target wholesale [46]. It is simple and close to `db.update` [4], except that Anthropic deletes with a sentinel rather than `null` [5]. Because arrays are replaced whole, a list that several people edit should be one document per item, not an array inside one document.
- JSON Patch (RFC 6902): `add`, `remove`, `replace`, `move`, `copy`, `test` [47]. Its `test` op allows conditional edits inside arrays, but agents get JSON Pointer indexes wrong when the array shifts. Accept it only as an MCP power-user op, if at all.

**4a. Yjs.**
- Stable line: 13.6.33. v14 is still a release candidate (rc.31, December 2026) [24].
- Two DO options:
  - y-partyserver: `onLoad` / `onSave` hooks, a debounced save, and a read-only mode [21].
  - y-durableobjects v2 (Dec 16 2026): rewritten on SQLite for the lowest cost. 300 edits in a minute write 61 rows instead of 1,203. Idle rooms hibernate. RPC `getYDoc()` / `updateYDoc()`. Hono is a peer dependency [23].
- **Topology.** Each is its own DO base class (y-partyserver extends partyserver's `Server` [20][21]; y-durableobjects ships `YDurableObjects` [23]). Optional Yjs therefore means **a second DO class** keyed by `artifact/docPath/field`, not the artifact DO extending one of them.
- **CDN hazard.**
  - Yjs warns "Yjs was already imported… might break the CRDT algorithm" when two copies load [25].
  - esm.sh's build of `y-partyserver@2.2.0/provider` imports `yjs@^13.6.14` [26]. A page that imports `yjs@13.6.33` itself can end up with two module URLs.
  - Pin the shared dependency, for example with esm.sh `?deps=yjs@13.6.33` on the provider import, or ship provider and Yjs inside your own runtime script.

**4b/4c. Automerge and Loro.**
- Automerge 3.6.0 is 2.09 MB gzipped in its default entry [28].
- automerge-repo 3.0.0 replaced its network and storage options with a "Sedimentree backend" and made `change()` async. That is a breaking release, two days old [36].
- Loro's own docs say its WASM is "~970KB gzipped" [37].
- The Loro Protocol is designed for platforms like Cloudflare (it fragments messages under 256 KiB) [38], but the repo ships only a Node test server and a Rust server [39].
- Both are too heavy for agent-written pages on phones. Neither is needed for form-style data.

**5a. TinyBase.**
- Client: `createMergeableStore` + `createWsSynchronizer`. Server: extend `WsServerDurableObject` and return `createDurableObjectSqlStoragePersister` from `createPersister` [30].
  - JSON mode stores the whole store in one row.
  - Fragmented mode (v9+) stores one SQL row per TinyBase Row [30].
- Conflict model: a hybrid-logical-clock stamp per cell, last write wins [32].
- Object and array cells have been supported since v8.0 [31].
- v10.1 adds `authorize`, `canWriteCell` and `canWriteValue` on `WsServerDurableObject`. A refused change "is neither merged nor passed on" [31].
- v10.1 also cut reconnect traffic: about 8 kB instead of about 620 kB to resync a 10,000-row table with one changed row [31].
- Note: TinyBase's DO guide still mentions a "2MB row limit" [30]. Cloudflare's current limit is 8 MB per row or key+value [11].

**5b–5d.**
- LiveStore is beta (0.5.1). Its Cloudflare tutorial assumes a Vite app with a LiveStore web worker [40][41].
- Jazz 2 moved onto SQLite and "Support for Cloudflare as a target … will come next release" (Nov 2026) [44]. Its Cloudflare docs now exist but say "experimental" and import `./jazz.generated` and `jazz.permissions.json` [45]. The local-first client is about 3.4 MB gzipped [44].
- Replicache: "now in maintenance mode … open-sourced … no longer charge" [42].
- Zero's `zero-cache` "maintains a read-only replica of your Postgres database" [43].
- All of these are out for a no-build, Cloudflare-only personal system.

---

## 5. Quota: what typical actions cost (estimates)

Published rules used:
- **DO billing.** Requests: 100,000/day on Free; 1 M/month included on Paid, then $0.15/M. They include WebSocket messages, and *incoming* WebSocket messages are billed at a 20:1 ratio. Outgoing messages are free [12].
- **DO SQLite.** Free: 5 M rows read and 100,000 rows written per day, 5 GB stored. Paid: 25 B reads and 50 M writes per month included [12]. Rows written cost "whatever their size" [12][23].
- **Duration.** Free: 13,000 GB-s/day. A hibernatable WebSocket is not billed for duration while idle [12][13].
- **Ping/pong.** Cloudflare's docs exempt only *protocol* ping frames: they are answered without waking the DO [13], but browsers cannot send them from JavaScript. A third-party README says a text `ping` is auto-answered without waking the DO [23]. Whether that is billed is not documented, so the safest client sends no keepalive and simply reconnects when the socket drops.
- **Workers Free.** 100,000 requests/day and 10 ms CPU per invocation [16]. Requests to static assets are free and unlimited [17].
- **Indexes.** An index adds one extra written row per write that touches the indexed column. That is stated in D1's pricing [15], and DO SQLite billing "match[es] D1 pricing" [12].

| Action | Option 1 (recommended design) | Agents `State` | TinyBase | Yjs (y-durableobjects) |
|---|---|---|---|---|
| Page load, viewer | 1 Worker request → **1 DO request** that returns the HTML with the snapshot inlined. Rows read = documents in the inlined collections. **No WebSocket needed to render** | HTML request + WS upgrade before any data (state arrives over WS) [9] | HTML + WS + sync handshake (several messages) before data, unless cached locally | HTML + WS + sync step 1/2 |
| Go live | +1 Worker and +1 DO request (WS upgrade with `since=<seq>`), only if the page subscribes. Rows read on reconnect = all documents (no `seq` index, by design) | — | — | — |
| One edit | 1 incoming message: 1/20 of a request on Paid, **budget a full request on Free** (uncertain, see below). **1 row written** (`WITHOUT ROWID`, see section 6). Broadcast is free | 1 message carrying the whole state, 1 row rewritten (whole state) [7] | 1+ messages, 1 row (JSON mode rewrites the whole store) [30] | 1 message per update. Rows batched (61 rows for 300 edits/min) [23] |
| Idle open tab | 0 (hibernating, no client keepalive) | 0 if hibernating | 0 if hibernating | 0 (v2 hibernates) [23] |
| Agent read (MCP or JSON URL) | 1 Worker + 1 DO request. Rows read = documents under the collection's path prefix (a primary-key range scan). A `since=` read scans the whole table | Same, whole state | Same, plus loading the store (not verified) | Same, plus decoding Yjs → JSON |

**Design choices that follow from the quota rule.** Rows written are the scarce Free resource (100k/day vs 5 M reads/day [12]), so:
- **Use a `WITHOUT ROWID` table keyed on `path`.** In an ordinary SQLite table, a `TEXT PRIMARY KEY` creates a separate unique-index B-tree [48]. Per D1's rule, that index would count as a second written row on each insert [15]. A `WITHOUT ROWID` table stores rows in the primary-key B-tree itself [48].
- **No secondary indexes.** Each would add another written row [15]. Accept scans, which only cost cheap reads.
- **No per-edit changelog row.** Store a monotonically increasing `seq` on the document row itself, plus tombstone rows for deletes.
- **Debounce typing on the client.** Send one write per pause, as Anthropic's contract also requires: "coalesce a burst of input events into one write per pause" [4].
- **Batch outgoing frames.** This is Cloudflare's own advice for WebSocket throughput [13].
- **Serve the client SDK as a static asset.** That makes it free [17]. Read-only visitors never open a WebSocket unless the page subscribes.
- **Uncertain:** whether the 20:1 ratio for incoming messages also applies to the *Free* plan's 100k/day DO request cap. The footnote says "billing-only" [12].

---

## 6. Recommended design, concretely

**Storage (one DO per artifact, SQLite).**
- One table: `docs(path TEXT PRIMARY KEY, data TEXT /*JSON*/, v INT, seq INT, owner TEXT, updated_at INT, deleted INT) WITHOUT ROWID` [48].
  - A collection read is a primary-key range scan on the path prefix (`path >= 'tasks/' AND path < 'tasks0'`). It reads only that subtree, so no `coll` column or index is needed.
- **Where `seq` comes from.** The counter is kept in memory. After each wake, the first write runs `SELECT MAX(seq)`, which scans the table once (reads only, no extra written row). The alternative, a counter row, would add one written row per edit.
- The page HTML and the link tokens live in the same DO, so one call serves the page.
- Limits to adopt from Anthropic: a document ≤ 256 KiB [4]. That is well under DO's 8 MB row cap [11] and keeps WS frames small. Each DO has a 10 GB ceiling [11].

**Inlined snapshot.**
- The page declares which collections to inline. Inline only what the token's level may read, and cap the snapshot (for example 512 KB). Above the cap, the page loads the rest over the socket.
- The snapshot is user-entered data inside HTML, so it goes in `<script type="application/json">` with every `<` written as `\u003c`, as Anthropic's contract also requires for JSON in a script tag [4].

**Page API: a subset of `db` [4], served as `/_rt/db.js` (static, free).**
- Same as Anthropic:
  - `const db = await claude.use("db")`
  - `doc` / `collection` (even and odd path segments)
  - `get` / `set` / `update` / `delete` / `add` / `where` / `orderBy` / `limit` / `onSnapshot`
  - Snapshots with `exists`, `data()`, `metadata.{fromCache, hasPendingWrites}`
- **Keep:** last-write-wins by default, and Anthropic's `update` semantics.
  - Nested objects merge, and arrays are replaced wholesale [4].
  - Fields are deleted with the `{"__delete__": true}` sentinel, which is what `db_write` uses [5]. So `null` stays a storable value.
  - This deliberately differs from RFC 7386, where `null` deletes [46]. It keeps compatibility with code agents already write for Anthropic's `db`.
- **Add:**
  - An optional `{ifVersion}` on page writes. It rejects with `conflict` and returns the current document.
  - `db.me()` → `{level: "view"|"contribute"|"edit"|"owner", id}`.
- **Drop:**
  - Anthropic's org-role rules DSL (`interact`/`admin`, `{self}`), which is built for multi-user organizations [4].
  - Leases (add later if a page needs "claim a slot").

**Permissions.**
- The link token maps to a level. The Zero Trust identity maps to owner.
- On `contribute`, a page gets a random device secret (kept in `localStorage`). The server stores `hash(secret)` in the `owner` column on create, and refuses `update`/`delete` when the hash differs.
  - Pages see that value as a read-only `_owner` field. `db.me().id` returns the same hash, so a page can mark "yours".
  - Clients cannot write `_owner`.
  - Trade-off: a contributor's "own" entries are tied to that browser. A "claim code" can move them.
- `view` is read-only. `edit` and owner can change anything.
- MCP calls run as owner (service token) or at a link's level.

**Live updates and reconnect.**
- WebSocket Hibernation API [13].
- The client tracks the last `seq` it has seen. On reconnect, the server sends every document with `seq > since`, deletes included (tombstones).
- Writes are optimistic, with `hasPendingWrites` true until the server acknowledges them.
- **v1 is online-first:** an in-memory outbox replays on reconnect, and a page reload loses unsent edits. That is the explicit trade-off against TinyBase and the CRDTs.
- **v2 (optional):** persist the snapshot and outbox in IndexedDB for real offline use. This needs no protocol change.

**Queries.**
- `where` / `orderBy` / `limit` are evaluated in the DO with SQLite JSON functions (supported in DOs [14]) for `get` and MCP.
- Live queries get collection changes, and the client re-filters them.
- Keep collections to hundreds or a few thousand documents, as Anthropic does [4].

**MCP and the JSON URL.**
- Tools shaped like Anthropic's `db_get` / `db_list` / `db_query` / `db_write` [5]:
  - Plain JSON in and out, nothing Claude-specific, so they work from Gemini too.
  - `ifVersion` required on existing documents.
  - Atomic multi-op through a single DO transaction.
  - `idempotencyKey`.
  - Field deletion via the `{"__delete__": true}` sentinel [5].
- `GET /a/<slug>/db/<collection>.json?k=<token>[&since=<seq>]` returns the same JSON, filtered by the token's level. MCP subscriptions are not needed: `since=` makes polling cheap.

**KV shim.** `storage.get/set/delete/list(prefix)` maps to collection `kv`, with document id = key and body `{value}`. It costs a few lines, keeps `window.storage`-style prompts working [3], and is live by default.

**Images.** `assets.upload(blob)` → Worker → R2, returning `{id, url}`, and documents store the id (the same pattern Anthropic uses [4]). R2 free tier: 10 GB-month, 1 M Class A and 10 M Class B operations per month, free egress [18].

**Optional rich text (Yjs).**
- `const t = await claude.use("text")` binds a Y.Doc to `docPath#field`, hosted in a second DO class built on y-durableobjects v2 [23].
- **Mirror for readers.** When the room goes idle or its last client leaves (not on every flush), the DO writes the plain text (or a JSON rendering) into the owning document's field. MCP and JSON readers then see ordinary strings.
- **Access.**
  - Ownership is checked once, when a client connects: edit and owner may join any text, and a contributor may join only the text of a document whose `_owner` is theirs.
  - Inside a Y.Doc, nobody's edits can be restricted (see the table).
- **Quota cost.** A second DO, a second WebSocket per editing tab, Yjs's batched row writes [23], plus one cross-DO mirror write (one row in the artifact DO) per idle period.
- Pin Yjs as described in section 4.

**Is "tiny KV/doc API first, Yjs only for rich text" sensible? Yes.**
- Structured entries (forms, lists, votes, trackers) need ownership checks, server queries and JSON for agents. CRDTs make all three harder.
- Concurrent edits to the same long text are the one case where field-level last-write-wins visibly loses work, and Yjs is the lightest mature fix there (28 KB gzipped [28]).

---

## 7. When to pick the runner-up (TinyBase) instead
Choose TinyBase if real offline-first editing on phones, with automatic merge on reconnect, becomes a must-have and you do not want to write the outbox and IndexedDB layer. You would keep:
- R2 assets,
- a thin JSON/MCP route that reads the store in the DO,
- `canWriteCell` checks against an `owner` cell for the contribute level [31]. Verify this first, since it is unconfirmed (section 8).

The costs:
- Agents must learn TinyBase's tables/rows/cells API instead of a Firestore-like one.
- Server-side queries are lost.
- Each connect adds a handshake.

---

## 8. Uncertain or unverified
- **Anthropic API details.** The `db` contract and tool schemas are tool output (contract 0.2.111), not a public document [4][5]. The `window.storage` signatures and limits are unofficial (community sources) [3].
- **TinyBase server-side JSON access.** I did not confirm how a Worker or MCP handler reads and writes the DO-held store while no client is connected or after hibernation. The getters list only `getClientIds`, `getFragmentSize`, `getPathId` and `getRequestTimeoutSeconds` [33]. Reading would go through the store created in `createPersister`, and whether server-side writes propagate to clients is not verified.
- **Yjs on esm.sh.** The double-import risk is inferred from the esm.sh module stub [26] and issue #438 [25]. I did not run it in a browser.
- **Incoming WebSocket messages on Free.** Whether the 20:1 ratio applies to the Free plan's daily request cap is unclear [12]. Section 5 budgets 1:1.
- **Row counting for the primary-key index.** The one-row-per-edit claim relies on D1's statement that index writes count as rows [15] (DO SQLite billing mirrors D1 [12]) and on `WITHOUT ROWID` removing the separate index [48]. Confirm with the `rowsWritten` metadata of a test write.
- **TinyBase per-entry ownership.** Whether `canWriteCell` can check each row's owner against its existing data, and how it treats row deletes, is not verified [31][33].
- **Keepalive.** Whether the text `ping`/`pong` auto-response is free of DO request charges is undocumented [13][23].
- **Untested runtimes.** Automerge, Loro, LiveStore and Jazz on Workers Free were not tested ("?" in the table).
- **Package sizes.** Bundle sizes come from Bundlephobia [28] and include each package's own non-peer dependencies. Loro's figure is the project's own [37]. The Bundlephobia request for `agents` timed out, so no figure is given for it.

---

## Sources
1. Claude Help Center, "What are artifacts and how do I use them?" (storage limits, legacy storage, uploads): https://support.claude.com/en/articles/17153992-what-are-artifacts-and-how-do-i-use-them
2. (Removed on 2026-12-22: an unofficial source that is not cited in the public repository.)
3. Masset, "Claude Artifacts for Marketers" (community-documented `window.storage` limits, flagged as unofficial by the author): https://www.getmasset.com/resources/claude-artifacts-for-marketers
4. Anthropic artifacts runtime, `db` capability description and TypeScript types, contract 0.2.111. Output of the claude-artifacts MCP tool `describe_capabilities(capability:"db", types:true)`, retrieved 2026-12-20 (no public URL).
5. Anthropic claude-artifacts MCP tool schemas `db_write` and `db_query`, retrieved 2026-12-20 (no public URL).
6. Cloudflare Agents, "Store and sync state": https://developers.cloudflare.com/agents/agent-class/state/
7. Cloudflare Agents, `State` capability (last updated Oct 29 2026): https://developers.cloudflare.com/agents/runtime/capabilities/state/
8. Cloudflare Agents, Agent class internals (`cf_agents_state`, `cf_agent_state` messages): https://developers.cloudflare.com/agents/agent-class/internals/
9. Cloudflare Agents, client SDK (`useAgent`, `AgentClient`, `setState`): https://developers.cloudflare.com/agents/agent-class/communication-channels/chat/client-sdk/
10. Cloudflare Agents, limits: https://developers.cloudflare.com/agents/platform/limits/
11. Durable Objects limits (10 GB per DO, 8 MB key+value and row, 32 MiB WS message, 1,000 req/s soft): https://developers.cloudflare.com/durable-objects/platform/limits/
12. Durable Objects pricing (last updated Dec 11 2026; Free vs Paid, WS 20:1, SQLite rows, storage): https://developers.cloudflare.com/durable-objects/platform/pricing/
13. Durable Objects, "Use WebSockets" (Hibernation API, automatic ping/pong, batching): https://developers.cloudflare.com/durable-objects/best-practices/websockets/
14. Durable Objects SQLite storage API (JSON extension, FTS5): https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
15. D1 pricing (index adds a written row): https://developers.cloudflare.com/d1/platform/pricing/
16. Workers limits (Free 100,000 requests/day, 10 ms CPU): https://developers.cloudflare.com/workers/platform/limits/
17. Workers pricing (static asset requests free and unlimited): https://developers.cloudflare.com/workers/platform/pricing/
18. R2 pricing (free tier, Class A/B, free egress): https://developers.cloudflare.com/r2/pricing/
19. Cloudflare changelog (Realtime = SFU, TURN, SIP): https://developers.cloudflare.com/changelog/
20. cloudflare/partykit repo (partyserver 0.5.10 Aug 3 2026; packages list): https://github.com/cloudflare/partykit
21. y-partyserver README (onLoad/onSave, callbackOptions, read-only mode): https://github.com/cloudflare/partykit/blob/main/packages/y-partyserver/README.md
22. partysync README ("experimental library to synchronize state between a Durable Object and client"): https://github.com/cloudflare/partykit/blob/main/packages/partysync/README.md
23. napolab/y-durableobjects (v2 SQLite rewrite Dec 16 2026, cost table, flushInterval, getYDoc/updateYDoc, Hono peer dependency, text ping/pong): https://github.com/napolab/y-durableobjects
24. Yjs releases (v14.0.0-rc.31 pre-release; v13.6.33 stable): https://github.com/yjs/yjs/releases
25. Yjs issue #438, "Yjs was already imported": https://github.com/yjs/yjs/issues/438
26. esm.sh module stub for y-partyserver provider (imports `yjs@^13.6.14`): https://esm.sh/y-partyserver@2.2.0/provider
27. npm registry search API (versions, publish dates, licences, weekly downloads; queried 2026-12-20): https://registry.npmjs.org/-/v1/search?text=yjs (same endpoint per package: y-partyserver, y-durableobjects, @automerge/automerge, @automerge/automerge-repo, loro-crdt, tinybase, @livestore/livestore, jazz-tools, @rocicorp/zero, replicache, partyserver, partysync, agents)
28. Bundlephobia API (min/gzip sizes: yjs 13.6.33 28.2 KB; y-partyserver 2.2.0 4.5 KB; partysocket 1.3.0 4.0 KB; tinybase 10.1.0 16.9 KB; @automerge/automerge 3.6.0 2.09 MB; capnweb 0.13.1 16.4 KB): https://bundlephobia.com/api/size?package=yjs@13.6.33
29. TinyBase home (7.3–16.7 KB gz, zero dependencies): https://tinybase.org/
30. TinyBase, Cloudflare Durable Objects guide (WsServerDurableObject, SQL persister JSON vs fragmented mode): https://tinybase.org/guides/integrations/cloudflare-durable-objects/
31. TinyBase releases (v10.1 authorization and cheaper sync; v8.0 object/array cells; v9 fragmented rows): https://tinybase.org/guides/releases/
32. TinyBase, "Using A MergeableStore" (HLC, LWW, CRDT): https://tinybase.org/guides/synchronization/using-a-mergeablestore/
33. TinyBase API, WsServerDurableObject (getters, createPersister, authorization methods): https://tinybase.org/api/synchronizer-ws-server-durable-object/classes/creation/wsserverdurableobject/
34. esm.sh module stub for tinybase 10.1.0: https://esm.sh/tinybase@10.1.0
35. Automerge blog index (Automerge 3.0, "Automerge Anywhere", 2026 monthly posts): https://automerge.org/blog/
36. automerge-repo releases (v3.0.0, 2026-12-18, breaking backend change): https://github.com/automerge/automerge-repo/releases
37. Loro docs ("Loro WASM binary ~970KB gzipped"): https://loro.dev/docs
38. Loro Protocol blog (2025-10-30; designed for Cloudflare-like environments): https://loro.dev/blog/loro-protocol
39. loro-dev/protocol repo (packages, SimpleServer, Rust server): https://github.com/loro-dev/protocol
40. LiveStore docs (0.5.1, beta): https://docs.livestore.dev/
41. LiveStore tutorial, "Sync data to Cloudflare" (@livestore/sync-cf, web worker): https://docs.livestore.dev/tutorial/4-sync-data-via-cloudflare/
42. Replicache home (maintenance mode, open-sourced, free): https://replicache.dev/
43. Zero home (zero-cache replicates Postgres; self-hostable): https://zero.rocicorp.dev/
44. Jazz blog, "Jazz 2.0.0-alpha.60" (Nov 7 2026; SQLite; thin client ~160 KB; Cloudflare next): https://jazz.tools/blog/jazz-2-alpha-60
45. Jazz docs, Cloudflare deployment (experimental; generated schema/permissions; R2 blobs): https://jazz.tools/docs/setup/deployment/cloudflare-durable-objects
46. RFC 7386, JSON Merge Patch: https://www.rfc-editor.org/rfc/rfc7386
47. RFC 6902, JSON Patch: https://www.rfc-editor.org/rfc/rfc6902
48. SQLite, "Clustered Indexes and the WITHOUT ROWID Optimization" (`TEXT PRIMARY KEY` creates a separate unique index in a rowid table): https://www.sqlite.org/withoutrowid.html
