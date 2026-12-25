# ARCHITECTURE section 16: clarifications and change history (frozen)

Moved verbatim from `docs/ARCHITECTURE.md` at commit a9f76e2; not edited. Bare section numbers below mean sections
of `docs/ARCHITECTURE.md` as they were then.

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

46. **Agent view: pages that AI chats can read (Q99–Q105; 0, 2, 3.1, 3.2, 6, 7, 8, 9.1, 9.4, 9.10, 10.1, 10.2, 11,
    12, 15; MODULES 13).** 2026-12-22. Specified and built on the same day.

    **The problem.** People paste share links into AI chats. The chat's fetcher runs no JavaScript and gets the
    empty shell. So the model saw nothing, or guessed.

    **What changed.**
    - Pages are written for agents from the start, and nothing renders them (Q99, Q105). The author contract (6) puts
      prose in HTML, lists in JSON islands that the script reads with `JSON.parse`, and state in documents keyed by
      the island row ids. It also allows optional notes, a meta description, and photos as files. There are no
      templates. `rt.js` and the page CSP do not change.
    - The share URL negotiates (Q100). `Accept: text/markdown`, named user fetchers and user agents that do not start
      with `Mozilla/` get a markdown or plain-text view. Browsers and anything uncertain get the shell.
      `/<id>/<token>/index.md` always gives the view. Preview bots get the shell with the title (Q102).
    - The view (9.10) is one Worker request and one DO request (`agentView`). It holds:
      - the page's static text, from an HTMLRewriter extract cached by `rev`;
      - the islands as tables, with the state merged by id;
      - the notes;
      - up to 64 KiB of documents.

      Untrusted text sits in a fence with a random nonce, and the answer has at most 20,000 characters. A cut line
      gives the absolute URL that fetches the rest, or says that the rest is past the extractor's caps.
    - The shell's agents line names the link's own `index.md` and `data.json` URLs. The Worker writes them with
      HTMLRewriter, with no DO request.
    - One rate limit, 60 requests per minute per link, guards `data.json` and the view (Q104). It uses the Workers
      Rate Limiting binding `LINK_RATE`. Two parts are design choices, not the owner's decision: the preview title
      takes a slot of the same limit, and the owner tokens of one member count as one link (key `<id>:m:<mid>`).
    - `kartka_publish` and `kartka_edit` answer with `agent_view`: the size, warnings with fixed codes and a
      600-character preview (7). It warns and never refuses. Only `{{` in the notes refuses the publish.
    - The opens log gains the via `agent` (one event per first view).

    **What did not change.** No Durable Object schema change and no migration: the counts come from the existing
    `docs` table, and the extract lives in the Cache API, not in R2 or the DO. The token formats are unchanged. The
    content cache key does not change, because `rt.js` does not change.

    **What was considered and dropped.**
    - A headless browser (Browser Rendering): a cost per view, seconds of latency, and the page's own scripts on the
      server.
    - A template language for HTML: it doubles the author's work, it is a new attack surface, and islands give the
      same data with plain `JSON.parse`.
    - A `_view.json` stored with each version: one more R2 object per version, and it would not follow a new
      extractor without a migration.
    - The DO putting merged collections first: the DO does not know the islands. The "not loaded" rule (9.10 step 5)
      keeps the answer true.

    **Open for the owner.** Like Q101 and Q103, these have no decision:
    - **Decided on 2026-12-23 (decision 114, item 54).** Should the preview title share the limit of Q104, or get
      its own key (`<id>:p:<linkId>`)? Today a burst of preview fetches over 60 a minute makes the link's text view
      and `data.json` answer 429 for up to a minute (the DO's strict count, item 48). Now the preview title has its
      own budget, with the key `<id>:p:l:<linkId>` or `<id>:p:m:<mid>`.
    - Should the owner tokens of one member count as one link? Still open. Item 54 keeps one count per member in
      each budget.

    **Open, to verify in production.**
    - The extractor's CPU: the test workerd measured seconds for 2 MB of markup (9.10 step 6).
    - The false positives of `content_in_script` on real pages.
    - The Cache API on `/mcp`, which the publish feedback uses (7).
    - The charge of the Rate Limiting binding (9.10 step 10).
    - How messenger preview caches treat `Vary`.
    - The new smoke checks; no deployment has run them yet.

47. **MCP answers for the fewest tokens and turns (Q106–Q109; 4.5, 4.6, 7, 7.1, 9.4, 9.6, 9.8, 11, 15; MODULES 14;
    DEV 5, 6).** 2026-12-22. Specification; built 2026-12-23 (measured at the end of this item).

    **The problem.** An audit on the real tokenizer found about 2.4 bytes per token for JSON and HTML, not 4. A 40 KiB
    answer was about 17k tokens, and about 37k when it held base64. A page with inline photos could not be read at
    all (44 pieces, about 1.6M tokens). Lists repeated paths, URLs and nulls on every item, and three common flows
    needed an extra model turn: reading a page only to learn its collections, `link_create` once per person, and
    `link_log` events read one by one.

    **What changed.**
    - `kartka_read` elides inline base64 (`raw: true` keeps it), finds text (`find`, `around`) and answers one line
      when `known_version` is still current. Publish and edit refuse the elision marker.
    - `data_query {ref}` lists the collections with counts. `link_log` gives one row per person by default.
      `kartka_publish` makes share links in the same call.
    - Every answer is at most 24 KiB, has no nulls and has whole-second times. Documents drop `path` and `seq`;
      `kartka_upload` drops `target`; `kartka_list` gives the `open_url` pattern once; `files_list` gives one URL base;
      publish and edit drop `rev` and the file list.
    - 18 tools: `kartka_trash` and `member` replace four. `ref` and `cursor` are defined once in the server
      instructions. The guide base moves the exact CSP and the daily ceilings to the new `limits` topic.
    - `Space` sync runs in the background in one ordered chain per Artifact DO. `link_log` checks access and queries
      in parallel; `uploadsUse` is deferred; the Access keys are kept 12 hours; `tools/list` schemas are built once
      per isolate; `cacheHints` are 5 minutes; the lists declare `listChanged: false`.

    **What did not change.** No Durable Object schema change and no migration: the overview uses a key-only pass over
    the existing `docs` table. Token formats, `rt.js`, `data.json`, the WebSocket protocol and the chat card's
    fields (`id`, `title`, `open_url`) do not change.

    **What was considered and dropped.**
    - Naming the files that changed since an older `rev`: the server keeps only the latest manifest (decision 10).
      The file list carries a short `sha` instead, and `known_version` replaces the owner's `rev`, which no answer
      shows any more.
    - Server-side copy of kept files: the R2 binding has no copy (7.1). Deferred.
    - Sharing the Access keys across isolates through the Cache API, and `getMeta` in parallel with `uploadsCreate`:
      7.1 gives the reasons.
    - Aliases for the old tool names: a client with a stale tool list reconnects instead.
    - A `response_format` field on every tool, short JSON keys, guide text in the server instructions.

    **Deferred (decision 86).** `kartka_read` without `path` as a short outline, and a minimal `agent_view`. Both
    use `apps/core/src/agent/extract.ts`. The merge with item 46 changed neither ("Merged with item 46", below).
    Item 48 built both.

    **Measured after the build.** The audit's fixtures ran against the base commit and against the build, with the
    same calls. Tokens use the measured ratios (2.4 bytes per token for JSON and HTML, 1.1 for base64), plus about 50
    per call.
    - Publish and share with one person: 3 calls and about 2.9k tokens before, 2 calls and about 2.3k now. With three
      people: 5 calls before, 2 now.
    - Read the data of a shared page: about 3.1k tokens before, about 1.0k now (the overview is 66 B).
    - Edit in a new chat with `find`: about 4.7k tokens before, about 2.5k now. On the 1.8 MB page with six inline
      photos: 46 calls and about 1.6M tokens before, 3 calls and about 2.8k now.
    - `link_log` of 100 opens by 3 people: 11,271 B before, 472 B now.
    - Costs that grew: the tool list the model sees, 8,082 B to 8,489 B (about +170 tokens per chat that loads every
      tool); the server instructions, 179 B to 343 B; a whole read of a 30 KB page, 1 piece to 2 (24 KiB cap).

    **Merged with item 46 (2026-12-23).** Both changes stay. The publish and edit answers keep the shape of 7.1 and
    add `agent_view` when `index.html` is new or changed (7); it has no `null`. The `tools` topic names it, and the
    guide base keeps the agent view rules of 6. Measured on the merged tree:
    - the tool list: 12,748 B on the wire and 8,489 B that the model sees, as before the merge;
    - the guide base: 6,073 B (5,114 B and 959 B of agent view rules);
    - the 20-link publish with a 200-character title and the budget's `agent_view` fixture (2,720 B): 8,776 B,
      and about 9.6 KB with an `agent_view` at its 3.5 KB bound.

    Each cap in `mcp-budget.test.ts` is the measured size plus 71 B. The publish answers measured above had no
    `agent_view`. A changed page now adds one: its preview (at most 600 characters) and its warnings, at most about
    3.5 KB. The smoke test makes its share link in the publish call and checks the new shapes. Item 48 made
    `agent_view` minimal and changed these figures.

48. **The `kartka_read` outline, a minimal `agent_view` and a strict count per link (decision 86, the note of
    decision 69; 7, 7.1, 9.3, 9.10, 11; MODULES 13, 14; DEV 5, 6).** 2026-12-23. Built on the tree that merges
    items 46 and 47.

    **The problem.**
    - `kartka_read {ref}` gave the first piece of `index.html`: up to 24 KiB, about 6k to 10k tokens, when an agent
      that comes back to a page needs a few hundred to know what it holds.
    - Every publish or edit of `index.html` carried the whole `agent_view` (`chars`, often `warnings: []`, and a
      600-character preview), also for a one-word edit.
    - The Workers Rate Limiting binding counts per machine. Measured live: 600 requests to one link in one minute got
      no 429 (9.10 step 10). So the limit of Q104 did not hold.

    **What changed.**
    - `kartka_read` with only `ref` gives an outline (7.1): the header with the file list, a hint line, then
      `index.html` as AI chats read it (the description and page lines up to 1,500 characters, the headings after
      them, the notes, one line per island with its rows, fields and first ids). It comes from the agent view's
      extract and its Cache API entry; there is no second parser. Any other input reads the text as before. The tool
      description says so, and `path` lost its hint.
    - `agent_view` keeps only what applies (7): `warnings` when a check fires; `preview` (300 characters, not 600)
      on a create, when the page part's length moved by at least 20 %, or when the previous extract is unknown;
      `chars` only next to `content_in_script` or `content_dropped`. With none of these the field is absent. The checks, the cache write and the orphan
      check run as before.
    - The Artifact DO counts the calls of each link or member in memory (`RollingLimit`): at most 60 in any 60
      seconds, for `data.json` and the text view together. Past it the DO answers `rate_limited`, and the Worker
      gives the same 429 with `Retry-After: 60` as for the binding. The binding stays as a pre-filter.

    **Measured.** Two live page shapes, published through the real tools in the test workerd with their real file
    lists and sizes (not kept in the repository: they hold private text). Tokens at 2.4 B per token; Cyrillic text
    is closer to 3.0, so the figures are upper bounds.
    - A shopping list in Ukrainian: one file of 15 KB, one island of 24 rows, notes. The outline is 1,123 B (header
      138 B, body 984 B), about 470 tokens. The first raw piece is 15,348 B, about 6.4k tokens.
    - A car comparison: 37 KB of HTML and 16 photos, one island of 16 rows, notes. The outline is 2,460 B (header
      1,017 B with 17 files, body 1,442 B), about 1,025 tokens. The first raw piece is 24,565 B (the cap), about
      10.2k tokens. It is over the target of 200–600 tokens because of the file list (about 420 tokens). The list
      stays in the outline: its `sha` tells the agent which files changed ("Open for the owner", below).
    - `agent_view` of a create: 380 B and 511 B, the preview alone (before: 867 B and 679 B). A price edit of the
      same pages: no `agent_view`, so the answers are 134 B and 133 B (before: the whole field again).
    - The tool list: 12,763 B on the wire and 8,504 B that the model sees (+15 B each). The guide base: 6,075 B
      (+2 B: its `agent_view` line now says "may return"). The `tools` topic: 4,990 B (+336 B). The 20-link publish
      of the budget test: 7,876 B (8,776 B before). The `agent_view` worst case: 2,201 B (3,101 B before). The
      outline worst case: 18,839 B.

    **Review fixes** (2026-12-23, before the merge commit).
    - An unknown previous extract counts as a change, so the answer has the preview (7). Before, a full replace
      after a cache miss (another data centre, an eviction, an `EXTRACT_VERSION` bump) that emptied the page got no
      `agent_view` at all. `viewAnswer` lost its `created` input: a create has no previous extract.
    - A `find` with no match has one line in its body that says why (`FIND_NONE`, 7.1). Text copied from the
      outline often matches nothing, because the outline decodes and joins the page text.
    - Only the outline, a binary answer and a stale `known_version` list the files. A first text piece no longer
      repeats them: on the car page that is 1,017 B (about 420 tokens) less per outline-then-read, or that much
      more text in a piece at the cap. The `tools` topic is 4,973 B (-17 B).
    - The outline cuts a line only when at least 40 characters are left. Else the text part stops before it, so no
      stub such as `It…` shows.
    - The `agent_view` bound is the measured worst case plus 71 B, as for every MCP cap: 2,272 B (2.5 KiB before).
      A real page with a bad island id of three-byte characters (the only `where` that is not ASCII) stays under
      the worst case.
    - 7.1 says that `around` without `find` is ignored. MODULES 4 says 24 KiB, not 40 KiB.

    **What did not change.** No Durable Object schema change, no migration and no stored state: the count lives in
    memory. Token formats, the extract format (`EXTRACT_VERSION` stays 1), `data.json` and the text view's answers
    do not change, and neither do the binding and its key.

    **What was considered and dropped.**
    - Script and collection counts in the outline: they need a second pass over the HTML or a DO request.
    - The count in DO storage, or in KV: a write per view, or an extra request.
    - The count before the access checks: a revoked link would answer 429, not 410.

    **Open for the owner.** These are design choices of the build, not the owner's decision:
    - The outline of a page with many files misses the target of 200–600 tokens. The car page's body alone is about
      600 tokens (1,442 B), and the file list adds about 420 (1,017 B for 17 files). A compact list (one text line
      per file, about half the bytes) would bring it to about 800 tokens, but it is a second format for the same
      list. Since the review, a text piece does not repeat the list, so an agent pays for it once.
    - The 20 % rule for a preview on a change. It measures the length of the page part only, so a rewrite of about
      the same length gets no preview.
    - `chars` comes only with `content_in_script` and `content_dropped`.
    - A warning that the page keeps comes again on every edit, about 140 B each (for example `no_description`).
      The cached extract can tell only 2 of the 9 codes as old (`no_description`, `island_ids`). Sending `fix` only
      for new codes would make a required field optional, and an agent in a new conversation would lose the only
      signal. So every answer still lists each warning in full.
    - The strict count is memory only; it starts over when the DO leaves memory.

49. **Links between cards: follow access (Q113–Q114, decisions 87–88; 4.2, 4.5, 4.11, 5.2, 5.4, 6, 7, 8, 9.10,
    9.11, 10.2, 11; MODULES 15).** 2026-12-23. The branch `links`: the spec, two build stages and an integration
    stage (the end-to-end flow, DEV 2), then the merge with items 47 and 48 (below).

    **The problem.** The owner wants cards that link to each other: a shopping list whose items open their
    recipes. A person has a link to one card only. Before this item, a link to the list opened nothing else, and
    the owner had to make and send one link per recipe.

    **What changed.**
    - The owner delegated the choice (Q113): "the clearest, most optimal and most flexible variant, not
      over-complicated". Three designs were studied: sets of cards (L1), access derived from the link (L2) and
      navigation (L3). The choice (Q114) is L2's follow access with a per-target URL in the path.
    - A page links with `kartka:<id>` or `kartka:<id>#<row>` (6). The publish keeps the first 100 such ids of the
      version's text files as A's edges, in A's `meta` (4.11 items 1 and 3).
    - A card opts in with `<meta name="kartka-reach" content="view|data">` (4.11 item 2). The default is "not
      reachable".
    - A follow token `<A>~<token of A>` in the path of B opens B through A, after the Worker checks the HMAC, A
      vouches, and B checks itself (4.11 items 4 and 5). Its level is the lower of the link's level and the reach.
    - Every route that takes a person's token takes it or refuses it on purpose (4.11 item 7). MCP refuses it on
      the tools that act with a token (4.5).
    - Revocation reaches open follow sockets by fan-out, a 60 s cut list in memory, and a recheck every 12 hours
      with the new close code 4001 (4.11 items 8 and 9; 5.4).
    - The opens log gets a sixth blob, `from` (4.11 item 10).
    - The text view lists the card's links with follow URLs, and the extract shows `(kartka:<id>)` after a linked
      text. `EXTRACT_VERSION` becomes 2 (9.10 steps 6 and 11).
    - `agent_view` gets three warnings: `unknown_card`, `not_yours` and `not_reachable` (7).
    - The guide gets one base bullet and the topic `links` (7).

    **Review fixes (before the deploy).**
    - A voucher for each edge (4.11 items 3 and 13). The first build stored one `publisher` for the whole version,
      the last committer. Then an editor could put `kartka:<P>` in any file of A, and the author's next unrelated
      publish would vouch for it, so the editor's own link to A would read the author's card P. Now each edge keeps
      the member who added it while it stays, and an edge that moves into a full list gets no voucher. The
      `publisher` key is gone. A's commit sends no `recheck` any more, and the link checks look only at the
      publisher's own edges.
    - A commit of B that changes its `reach` closes the follow sockets before the `reload`, so a version closed to
      links never reaches them with a content token (4.11 item 9).
    - A media upload through a follow asks A again after the body, just before `recordFile` (4.11 item 7).
    - The note of the links section in a view through a follow token names the one hop (9.10 step 11).
    - The guide says what works before the shell's stage: AI chats follow links; the browser does not open a
      linked page yet (7, 4.11 item 14).
    - A repeat of `kartka_trash`, or of a member removal by the author, sends its cut again, as a repeat of
      `link_revoke` does. So calling again repairs a fan-out that failed (4.11 item 9). Before, only the first call
      sent it, and a lost cut left open follow sockets live until the recheck at 12 hours. A repeated removal cannot
      send the `m:<mid>` cut again, because the mid is gone.

    **One change against DECISION.md, made in this spec.** The decision let an owner token open a linked card of
    its own member "whatever B's reach flag". This spec asks for the reach meta in that case too. Reason: the
    acceptance rule of this work is "no existing link or owner token opens anything that it did not open before,
    unless the owner's own published page links to a target that opted in". Without the reach meta, an owner token
    of A (it lives 12 hours and stands in a URL) would open B as well. With it, the rule holds with no exception.
    The cost: an owner who follows a link to a card of their own without the meta gets the refusal, and the
    shell offers them `/open/<B>` (9.13 item 7). The owner can reverse this; it is one check in B's DO.

    **Design choices that are not the owner's decision.**
    - The token form `<A>~<token>` (one `~`), and a per-route branch instead of widening `verifyPathToken`.
    - Edges from every text file of the version, not only from `index.html` hrefs: one regex, the same input as the
      image list, recomputed on every publish.
    - The same refusal for every reason: 404 on HTTP, `bye revoked` on the socket. No new `ByeReason`, because the
      unchanged shell must still type-check and show a known screen.
    - An owner token whose member is not a member of B falls back to the voucher's membership, at the reach
      level, as L2 2.1 and 2.3 say: its member could make a link to A and follow that.
    - Follows take a slot of A's link also on `/ws`.
    - The link warnings check at most 10 edges with `getMeta` as the publisher, only edges that it vouches for. They
      never use the Space, so they never lag a publish and never tell whether a card that the publisher cannot open
      exists.
    - Uploads work through a follow at level `data`, because the unchanged shell offers `files` at that level.
    - An edge to an id with no card wakes an empty DO for that id when it is followed, checked or cut (4.11 item
      13). Only ids in a member's own published page can do this, at most 100 per version.

    **What did not change.** No DO schema change and no migration (two new keys of `meta`). No new secret, key,
    token kind with a MAC, MCP tool or Space method. The formats of the existing tokens are unchanged, so
    `compat.test.ts` stays as it is. The shell's code does not change in this stage; it opens follow URLs because
    it imports `isPathTokenShape`.

    **What was considered and dropped.**
    - Sets of cards (L1): more owner steps, a new artifact kind, tool and token kind, and a set link that shares
      every later card of the set.
    - L2's fragment address `/<A>/<token>/#<B>`: it collides with the in-card `#` state and leaves B's `index.md`
      and `data.json` out.
    - More than one hop, backlinks, a graph view, embeds and a chooser drawn by the shell: deferred.
    - The reach flag in the Space row: it would need a new column (DDL).

    **Open for the owner.**
    - The change against DECISION.md above.
    - **Decided on 2026-12-23 (decision 114, item 54).** Should follows have their own rate-limit key
      (`<A>:f:<rootId>`), so that an agent that polls `data.json` through a link cannot starve that link's follows?
      Since the merge, a follow also shares A's strict count with the link's own reads (9.10 step 10). Now follows
      have their own budget, with the key `<A>:f:l:<linkId>` or `<A>:f:m:<mid>`: the `l` or `m` stays, because a
      `linkId` and a `mid` can be the same string.
    - The guide base is 6,437 B after the merge, over the 6 KiB of decision 79: keep it (cap 6,508 B), or cut about
      293 B from the base?
    - A view of B through A gives B's untrusted content next to A's root token (15, agent view through a follow;
      4.11 item 13). A writer of B can try to get the model to send A's token on. Keep it as it is, or reduce it:
      (1) the header of a follow view prints its URLs without the token (the links section and the fetched URL still
      hold it, and 10.2 rule 13 asks for absolute URLs); (2) a follow view leaves out B's documents, or shows them
      only at reach `data`, and `data.json` through A gets the same rule (B's page text from B's members stays)?

    **Open, to verify in production.**
    - That browsers, messengers and AI fetchers keep `~` in the path as it is (RFC 3986 says they must).
    - The fan-out from a DO during a busy hour, and its retry.
    - That Analytics Engine returns an empty string for the sixth blob of old rows.

    **The merge with items 47 and 48 (2026-12-23).** The branch was built on item 46 and used the numbers that
    master had already given to the MCP optimisation, so its decisions are 87–88 (were 71–72), this item is 49 (was
    47) and its MODULES section is 15 (was 14); the Q numbers stay Q113–Q114. The follow token goes through every new
    code path of items 47 and 48 (MODULES 15.6):
    - The strict count (9.10 step 10): A's `vouch` counts a follow against A's link, under the key of the Worker's
      pre-filter, on every route that takes a slot; B counts none. Without this, a follow would reach B's DO, whose
      count is per card, and one link could read up to 100 cards at 60 a minute each.
    - The minimal `agent_view` (7): the link warnings join the feedback before `viewAnswer`, so a link warning
      alone gives `{warnings}`, and a publish without warnings and with a small change gives no field.
    - `kartka_trash` and `member` (7.1) call the DO's `trash`, `restore`, `addMember` and `removeMember`, so a
      trash and a member removal run their fan-outs (4.11 item 9). A restore needs none: A's live checks pass
      again, and B's cut entries end after 60 s.
    - Space sync in the background (decision 81): `commitVersion` queues its Space calls after the fan-out of the
      dropped edges and answers `{meta, previousRev, vouched}`; `trash` starts its fan-out before the alarm's
      await.
    - Compact answers (7.1): `link_log` gives `from` in its events and in its summary rows, whose query groups by
      the sixth blob too, so a follow's opens stay apart from direct opens of the same id.
    - MCP refs (4.5): no change. A follow URL stays refused by the read and data tools with a next step (pass the
      page id), and the short hint "id, open_url or share link" of decision 82 holds: a follow URL is no share link.
    - The guide (7): the base keeps the bullet on `kartka:` links and points the CSP to `limits`; the topic `links`
      names `kartka_trash`, `member` and a publish with `links` in its example.
    - The caps, measured on the merged tree with the example config and set to the measured size plus 71 B: the
      guide base 6,437 B (cap 6,508 B, over the 6 KiB of decision 79 by the links bullet and its topic line),
      `tools/list` 12,771 B (cap 12,842 B), its model-visible part 8,512 B (cap 8,583 B), the topic `links` 2,041 B
      (cap 2,112 B), the `agent_view` worst case 2,217 B (bound 2,288 B). The 20-link publish stays 7,876 B (cap
      7,947 B). The other topics: `api` 13,192 B, `data` 3,168 B, `tools` 5,062 B, `upload` 1,413 B, `limits`
      1,787 B; each now has its own cap in `mcp-budget.test.ts`, that plus 71 B (13,263 B, 3,239 B, 5,133 B,
      1,484 B, 1,858 B). Two worst cases that had only the 24 KiB cap get one too: the 100-file publish, 1,940 B
      (cap 2,011 B), and the outline, 18,839 B as before (cap 18,910 B).
    - The smoke test (DEV 5) gets a short follow check.

50. **Navigation inside a card, stage 1 (Q110–Q112; decisions 89–102; 0, 3.2, 3.4, 4.11, 5.4, 6, 7, 7.1, 9.1, 9.7,
    9.12, 10.1, 10.2, 11, 15; MODULES 16; DEV 2, 6).** 2026-12-23. Version 1.14. The branch `nav`, then the merge
    with items 47–49 (below). The owner approved the links brainstorm (Q110).
    The owner asked that Back inside a card closes the view that is open in it (a photo, a dialog, a tab, another
    view) and never takes the person out of the card (Q111), and that a card update keeps the scroll place (Q112).
    Every card must behave well by default, so the design uses the standard web APIs that agents already write.

    **What changed.**
    - Only the top document makes history entries: the link shell, or the chat viewer with a memory stack. rt maps
      `history.pushState`, `replaceState`, `back`, `forward` and `go`, clicks on `#` links and on links to other
      `.html` files of the card, and `dialog.showModal()` onto them (9.12).
    - The shell's port message gains `nav: {v: 1, at}` (`NAV_VERSION`). rt takes over only then. The hello,
      `BRIDGE_VERSION` and the frame's `name` stay as they were, so every pair of old and new shell and rt works.
    - New bridge methods `nav.push`, `nav.replace`, `nav.step`, `nav.ready` and `ui.pos`, and the notification
      `nav.state` (`packages/proto/src/bridge.ts`).
    - A push gate (activation, or one per second and 10 in 30 s), caps (16 KB of JSON state, a 256-character
      fragment, 50 entries per card) and a clamp that keeps a page's `history.back()` inside its card.
    - Esc closes the top view when the page leaves the key alone.
    - Scroll and view restore after a new version, a token refresh, a reconnect with a new rev, a top reload and Back.
      A new frame waits, invisible, until it has restored the position, at most 1 s.
    - `<img data-k-zoom>`: a built-in photo viewer in rt.
    - The chat viewer gets a back button above the frame, and links to other files of the card work in chat.
    - The guide base gains one block, "Views and Back", and one topic line (6): 297 bytes on the merged tree. A new
      topic `nav` holds the details and the rows example. On the branch the base gained 748 bytes: 497 for a longer
      block and 251 for a "Page runtime" example that updated rows in place by id (the merge, below).

    **Review fixes** (the same day, before release). A review of stage 1 found 11 faults; each fix has DOM or unit
    tests, and the browser probe gained cases 15 to 17:
    - A shared link's fragment reached the page, which may read `location.hash` as HTML: a first open now passes only
      a plain key (9.12 "A first open").
    - `location.hash =` then the page's `back()` went to the shell, which at the card's first entry went back past
      the card's native entry or did nothing visible. rt now marks such native entries and passes `back()` on to
      the native one; one case that rt cannot tell stays (9.12 "What rt cannot take over").
    - Back from a `#x` link came back at the section, not at the old place; the entry under a dialog or the photo
      viewer had no anchor (9.12 "Scroll and view restore").
    - Esc at a link's entry also undid the link when the page closed an overlay of its own (9.12 "Escape", rule 6).
    - Forward to a page dialog's entry did not open the dialog (9.12 "Applying an entry", step 4).
    - A rebuilt frame with an open photo showed the page first, then faded the photo in; a second `showModal` made a
      second entry; "open, close, open" within 1 s without activation gave no entry on an engine with the fallback;
      the guide example's row ids could match other elements. All fixed.
    - The scroll of a box inside the page is not restored: documented, and the guide says to let the document scroll.

    **What did not change.** No Durable Object schema change and no migration. No token format change. No server code
    changes except the guide. The Worker sees nothing new: the top address changes only in its fragment. `RT_VERSION`
    changes once, so the content cache keys change once (3.4).

    **What was considered and dropped.**
    - The state seeded through the frame's `name` (L3 2.2): an old rt from the browser cache would read it as local
      keys of the page.
    - A capability flag in the hello: an old shell refuses a hello with a third key, so the page would lose its data.
    - An entry per view made by the frame itself: it turns into a dead Back press after each frame swap (M4).
    - A full page load for each view, with the browser's back-forward cache: no exact restore where the cache misses,
      and impossible in chat.
    - A `data-k-hit` highlight and a wait for script-rendered rows: they belong to links between cards (stage 2).

    **Measured sizes, for the owner to decide** (minified, `kartka.config.example.json`). All three budgets of 9.12
    "Costs" are missed, by about two times:

    | File | Before | After | Growth | Budget |
    |---|---|---|---|---|
    | `rt.js` | 26,538 B | 42,503 B | +15,965 B | +6,000 B |
    | `shell.js` | 35,276 B | 45,353 B | +10,077 B | +5,000 B |
    | the viewer | 48,991 B | 59,997 B | +11,006 B | +6,000 B |

    Of this, the review fixes add 2,138 B to `rt.js`, 303 B to `shell.js` and 299 B to the viewer. Nothing was cut
    and no budget was raised: the owner decides whether to accept these sizes or to ask for cuts. On the branch the
    guide stayed in its caps of that time: the base 7,920 of 8,192 bytes, tools/list 12,769 of 12,834, the `nav`
    topic 3,062 bytes. The merge (below) re-measured them.

    **Browser probe** (`apps/shell/test/browser/nav-probe.ts`, `docs/DEV.md` 2). Chromium 156, headless: 17 of 17
    cases pass (MODULES 16.3). It found three faults in rt, now fixed with DOM tests: the page's `popstate` on Back
    to a view with no fragment showed `location.hash` `#k-` (9.12 "Applying an entry", step 3); an Esc soon after a
    push left the closed view's entry (9.12 "Escape", rule 5); a `nav.state` from before a push closed the photo or
    the view that the push carried (9.12 "A state from before a push"). It measured three Chromium facts that were open:
    Back after a top reload fires `popstate` in the reloaded document; a waiting frame with `opacity: 0` lays out and
    fires `ResizeObserver`; a tap or click in the frame activates the top document. It also measured a limit: a top
    write in `pagehide` does not reach a reloaded document, so a reload within 1 s of the last change loses that
    change (9.12 "Save"; for the owner to decide).

    **Open, to verify.** The WebKit and Firefox behaviour in `docs/DEV.md` 6, first of all whether a tap in the frame
    activates the top document on iOS, and the chat viewer's activation (9.12 "The chat viewer").

    **The merge with items 47–49** (2026-12-23). The branch was built on item 46; items 47–49 changed the same docs
    and the guide on master. The merge keeps both sides (MODULES 16.5):
    - Numbers: the branch's decisions 71–84 are 89–102, its 9.11 is 9.12, its rule 15 of 10.2 is rule 16, its item
      47 is this item 50, and its MODULES section 14 is section 16. Master's numbers stay.
    - The guide, tokens first (decision 71): the base keeps master's text and gains only the block "Views and Back"
      (248 bytes) and the topic line (48 bytes). The topic `nav` takes the rest of the branch's block and the rows
      example. The topic `links` tells how a page links to other cards (`kartka:ID`), the topic `nav` how it links
      inside itself (`#id` and its other `.html` files): each text is in one place.
    - A follow address (`/<B>/<A>~<root>/`, 4.11) is one card for the navigator, as any other (9.12): DOM tests in
      `shell-nav.test.ts` (a link root and an owner root) and the browser probe with `KARTKA_PROBE_TOKEN` (DEV 2)
      show the entries with B's id and the follow path, a recheck close, the restore after a new version and a
      reload of the top page. rt leaves a `kartka:` link alone (a test in `rt-nav.test.ts`).
    - Measured on the merged tree with the example config, each cap the measured size plus 71 B: the guide base
      6,734 B (cap 6,805 B), `tools/list` 12,777 B (cap 12,848 B), its model-visible part 8,518 B (cap 8,589 B), the
      topic `nav` 3,376 B (cap 3,447 B, also in `mcp-units.test.ts`; 304 B over the branch's 3 KiB, because the
      topic took the rows example and keeps the branch's rules that Esc closes only a view pushed with a state and
      that the page reads `location.hash` at start).
      The other topics, the publish worst cases and the outline measure as in item 49. `rt.js` 42,503 B (the size
      pin stays 42,600 B), `shell.js` 45,660 B, the viewer 60,449 B. Master alone builds 26,538 B, 35,583 B and
      49,443 B, so the growth in the table above holds.
    - The checks pass. The browser probe passes 17 of 17 cases, and the skew cases 9 to 12 pass again against the
      build of `7578a64`, which open tabs keep after the deploy. At a follow address all 17 pass too (cases 9 to 12
      with that build: the one of `e1e7e88` knows no follow token).

    **Open for the owner, decided** (decision 115, 2026-12-23; item 55). The "Page runtime" example of the base
    rebuilt its list with `replaceChildren`, while the block asks to update rows in place by id. An example that
    updates in place costs about 160 to 250 bytes more in the base; the topic `nav` has one. The owner chose the
    example that updates in place (278 bytes more, its comment included) and a test that keeps the base within
    6 KiB.

51. **Moving between cards, stage 3 (Q115; decisions 103–111; 0, 3.2, 4.11, 6, 9.7, 9.11, 9.12, 9.13, 10.2, 11, 15;
    MODULES 17; DEV 2, 6).** 2026-12-23. Version 1.15. The spec of stage 3 of the links research note L3; the build
    follows MODULES 17. The owner's words (Q115): "Tap a product, and you are carried to its dish (or dishes). Going
    back is important: open a card, look, go back to exactly where you were. Convenient, like a good app."

    **What changes.**
    - rt takes a tap on a whole `kartka:` link (`<a href>`, `<area href>`) and sends `nav.go {id, row?, title?}`, only
      when the port message's `nav` has `go: true`. It never sends a URL (decisions 103, 104). Every other click on
      a `kartka:` link is prevented: natively the address makes the card an error page, or a dead new tab (9.13
      item 1, measured by probe case 24).
    - The shell builds the target's path from the root token that it holds: `/<B>/<A>~<R>/`, the same from a follow
      card (one hop), the root card's own address for A (decision 105). It pushes one entry when the target's socket
      says `welcome` (decision 106). It keeps the card that the person left alive and hidden, at most two cards
      (decision 107), with its socket open (decision 108). A bar "‹ <title>" steps back (decision 109).
    - The first frame of a switched card scrolls to the row and marks it for 2 s, waiting up to 5 s for it (9.13
      item 6).
    - A refusal leaves the person on the card with a note, and with an owner root offers `/open/<B>` (decision 110).
      The chat viewer asks the host to open `/open/<B>` (decision 111).
    - The guide: the base bullet loses "not yet in the browser" (289 bytes, 19 fewer); the topic `links` gains a block
      "In the browser" and loses the "for now only AI chats" lines (2,108 bytes; cap 2,112 bytes).

    **What does not change.** The server, the DO, the tokens, the WebSocket protocol, `NAV_VERSION` and
    `BRIDGE_VERSION`, the hello, the frame name and the welcome. The bar's title comes from the page (`nav.go`
    `title`), not from the server: a `welcome.title` would be one more line in the DO and one more field to keep in
    the shell; this was considered and dropped.

    **Design choices that are not the owner's decision.** The run key `r` and the label `b` in the entry; the push at
    `welcome`, not at the tap; the kept card's socket open; `history.go(-(i + 1))` for the bar; the outline colour and
    the 40-character cut of the label; the chat behaviour; the English words of the notes (the shell's UI language).
    Each is in 9.13 and in decisions 103–111.

    **Budgets.** `rt.js` +1,500 bytes, `shell.js` +5,000 bytes, the viewer +800 bytes at most, against 42,503, 45,660
    and 60,449 bytes (MODULES 17.4). Measured: `rt.js` 44,157 (+1,654, 154 over its budget; the owner decides),
    `shell.js` 50,511 (+4,851), the viewer 59,819 (−630).

    **Measured in Chromium 156** (probe cases 18 to 25, `docs/DEV.md` 2): the activation at B's push, `popstate`
    across paths after a top reload, a kept hidden frame's scroll and typed text, the mark of a row, and a native
    `kartka:` tap (an error page in a new entry, with the deployed build too). The probe also found a race in rt's
    restore (a frame with no size yet), fixed in 9.12 "Scroll and view restore".

    **Open, to verify.** WebKit and Firefox: the tap's activation at the top, Back's skip of an entry with no
    activation, a hidden frame's scroll, and `popstate` across paths after a top reload (`docs/DEV.md` 6). In
    In Chromium too, the toolbar's Back button (the probe measured the mouse's back button only).

52. **The trim stage (decision 112; 3.2, 6, 7.1, 9.12, 9.13, 11; MODULES 18; DEV 2).** 2026-12-23. Version 1.16.
    The owner's choice after item 51 missed its budgets: "a separate trimming stage". The bundles and the guide base
    become smaller, and nothing that a page, a person or an agent's tool call sees changes, apart from the guide text.

    **Sizes** (bytes; gzip -9 by the `gzip` tool; the build with `kartka.config.example.json`):

    | | Before (1ae5e72) | After | Change |
    |---|---|---|---|
    | `rt.js` (the inline text) | 44,556 (16,755) | 43,634 (16,708) | −922 (−47) |
    | `shell.js` | 50,796 (17,615) | 49,209 (17,212) | −1,587 (−403) |
    | the viewer document | 59,949 (20,563) | 57,165 (19,833) | −2,784 (−730) |
    | the guide base | 6,715 (3,260) | 6,143 (3,041) | −572 (−219) |
    | the topic `limits` | 1,787 (810) | 2,067 (944) | +280 (+134) |

    **Methods.**
    - Source: constants that the browser bundles share with the Worker are plain literals, which esbuild drops when a
      bundle does not use them (a product such as `1024 * 1024` stays); a test checks each against its formula.
      `/* @__PURE__ */` marks two more. `Infinity` for `Number.POSITIVE_INFINITY`. Shared helpers for repeated code:
      in rt the `state` getters, the window listeners, `nav.replace` of the page's view, rt's own address changes,
      the rejections with a `KartkaError`, the http(s) test, the copy of a value that the page gets, the image
      setters and the snapshot metadata; in proto one string guard factory (`matches`); in the shell one
      notification sender and one end of an opening card. A dead member (`NavControl.classify`) goes. TS `private`
      members become `#` members in the viewer's `Viewer`, `HostRpc`, `ViewSession` and `Theme` (none of them is
      reachable from a page). rt gets no `#` member: it had none, and a `#` method needs Safari 15 or Firefox 90 to
      parse. rt also runs at top level with no shell before it (the page renders without data), so its syntax floor
      stays as it was; a test checks the built rt for `#` members.
    - Build: `shell.js` and the viewer shorten a checked list of 34 property names (`MANGLED_PROPS` in
      `build-lib.ts`, esbuild `mangleProps`). The build fails if a name of the list is a word of proto, core or rt
      (rt is the frame's side of the bridge and keeps its names, so a listed name there could be a field that crosses
      the bridge) or is quoted in the browser code; a unit test also checks it against the TS lib files. Other ways
      out of a bundle (`history.state`, `localStorage`, `window.name`, the chat host's messages) need the review of
      each new name. Every
      bundle gets a second esbuild minify pass with the same syntax floor (es2022).
    - The guide: the base keeps every rule, in fewer words, and the full list of error codes. The file path rule,
      the line on files opened directly and the image proxy numbers move to `limits`; the base says that the proxy
      takes raster images only, and its "limits" line names each moved detail. Caps: `GUIDE_DEFAULT_MAX` 6,214 B
      (6,143 + 71), `limits` 2,138 B (2,067 + 71); the other caps do not change. The rt size pin is 43,700.

    **What does not change.** The bridge protocol, `BRIDGE_VERSION`, `NAV_VERSION`, every wire name, the WebSocket
    protocol, the server, person-visible and page-visible text, and every test assertion except the size pin and
    the two guide caps. `RT_VERSION` and `VIEWER_VERSION` are content hashes, so they change once. Old open tabs
    keep working: the probe's version-skew cases (9, 10, 24) pass. New tests: `literals.test.ts` (core), the
    mangle list checks in `build-lib.test.ts`, the check that the built rt has no `#` member (`rt.test.ts`), and
    `viewer-built.test.ts`, which runs the built viewer document under happy-dom (before this stage no test ran it).
    Checks: core 1,028 tests and shell 577 pass, typecheck passes, and the browser probe passes 26 of 26 after each
    group of cuts and after the review fixes.

    **The targets.** `rt.js` was to be at most about 38,000 bytes. The allowed methods stop at 43,634 here: the
    code is dense, and most of its strings are page-visible text, CSS and wire names. The one cut of that size is
    the image proxy (`rt/images.ts` and `proto/images.ts`, about 5.6 KB), which runs only when rt's tag has an image
    map. These options are the owner's to decide, and the stage does none of them:
    - a second, light rt for versions with no image map (about 37,900 B measured on a scratch copy): a change to
      `injectRuntime` and to the tests that expect one `RT_SOURCE` for every page;
    - `#` members in rt's `Bridge` and `Store` (about −290 B) and one `Object.freeze` alias (about −140 B): a page
      can reach these objects or replace `Object.freeze`, so it would see a difference, and `#` members also raise
      rt's syntax floor (Safari 15, Firefox 90);
    - a second minifier (oxc, about −400 to −500 B raw and −500 to −650 B gzip a bundle): one more tool under every
      bundle;
    - a minified `shell.css` (3,237 → about 1,980 B): the tracked file becomes a build input.
53. **Switches need a tap (decision 113; 9.13 item 8, 10 item 17, 15; MODULES 16.3, 17.3; DEV 2, 6).** 2026-12-23.
    Version 1.17. The owner's answer to the open question of 15 ("a switch without a tap"): remove the fallback.
    `PushGate.allow` is now true only with `navigator.userActivation.isActive` of the top document, and fewer than
    `NAV_GATE.burst` in `burstMs`. It serves the deck's switches and the chat viewer's `ui/open-link`; pushes inside
    a card keep the fallback of 9.12. Before, a page could make the first switch of a tab with no tap at all, and
    then one per second; now, with no tap in the tab, nothing switches (probe case 25), and a page can switch
    without a new tap only within the activation of the person's last tap. The risk the owner took: an engine that
    does not pass a tap in the frame up to the top cannot switch at all; the iPhone checklist (`docs/DEV.md` 6)
    checks it. Tests: `deck-units`, `shell-deck` and `viewer-go` gate tests and probe case 25 now expect no switch
    without an activation. Checks: core 1,028 and shell 577 tests pass, typecheck passes, probe 26 of 26.
54. **Separate rate-limit budgets for follows and the preview title (decision 114; 4.11, 8, 9.10, 9.11, 9.13, 10.2,
    11; MODULES 13, 15, 19; DEV 2, 5, 6).** 2026-12-23. The owner's answer to the open questions of items 46 and 49
    ("Separate limits for follows and previews", "Окремі ліміти для переходів і прев'ю").

    **The problem.** One link had one rate limit of 60 calls a minute (Q104), and three kinds of calls shared it:
    the link's own `data.json` and text views, every follow through the link (4.11), and the GET of its preview
    title. An agent that polls `data.json` or the text view of a link at 60 a minute made every follow through that
    link answer 429 and gave a messenger the plain shell with no title. A burst of preview fetches made the link's
    view and `data.json` answer 429.

    **What changed.**
    - Each link, and each member for its owner tokens, has three budgets, each 60 calls in any 60 seconds: its reads,
      the follows through it, and its preview title (9.10 step 10). The budgets apply in both layers: the keys of
      the binding `LINK_RATE` and the keys of the DO's strict count (`RollingLimit`).
    - The keys (9.10 step 10): the reads keep `l:<linkId>` and `m:<mid>`; the follows take `f:l:<linkId>` and
      `f:m:<mid>`; the preview title takes `p:l:<linkId>` and `p:m:<mid>`. The binding puts `<artifact id>:` before
      each. No id alphabet holds `:`, so two keys cannot be the same. The shapes of the open questions
      (`<A>:f:<rootId>` and `<id>:p:<linkId>`) lose the `l` or `m`; a `linkId` and a `mid` have the same alphabet and
      length, so the same string could be both.
    - `agent/limit.ts`: `RateBudget` (`read`, `follow`, `preview`), `budgetKey(root, budget)` for the DO's keys,
      and `rateKey` and `takeSlot` with an optional budget (reads when it is not given).
    - `ArtifactDO.agentView` takes `{head: true, preview: true}` for the preview title and counts it in the preview
      budget. `preview` without `head`, or in any other shape that is `invalid` (`head` with `after`, a bad
      `noOpen`), counts as a read, so the preview budget never reads a document. A text view's HEAD and
      `part=page` still send `{head: true}` and count as reads.
    - `ArtifactDO.vouch(root, to, {count: true})` counts in the follow budget of the root. It still counts right
      after the root's own checks and before the edge check, so the answer past the limit does not depend on `to`.
    - The Worker: the preview title's GET takes the preview slot (`titleAnswer`); every follow route that takes a
      slot takes the follow slot (`followRoot`): `data.json`, the text view, `/ws` and the preview title of a follow
      URL. A preview title through A is a follow, so it counts in the follow budget of A's link, not in A's preview
      budget: every call that A's `vouch` counts is a follow.

    **What did not change.** The binding (one `LINK_RATE` namespace, limit 60, period 60) and the config: no new
    binding, no provision step. No DO schema change, no migration, no stored state. Token formats. The keys of the
    reads. The answers past a limit: 429 with `Retry-After: 60` on the text view, `data.json` and `/ws`, the plain
    shell for a preview bot. A refused call is not counted. The access checks come before every count, so a revoked
    or expired root is never `rate_limited`. The owner tokens of one member count as one (item 46, still open). An
    upload takes no slot; a preview bot's HEAD takes no slot and no DO request. `vouch`'s options do not change
    shape. During a deploy, an old DO ignores `preview` and counts the title as a read, as before.

    **Cost** (11). One link can now make up to 180 counted calls a minute: 60 reads, 60 follows and 60 titles. The
    reads and follows of one leaked link read at most twice the documents of before; a title reads no document.

    **Why.** The limit is a cost guard (Q104), not a quota that one kind of client may use up for the others. A
    person who follows a link, and a messenger that shows its title, should not get 429 or no title because an agent
    polls the same link.

    **Tests.**
    - `agent-limit.test.ts`: "keys the three budgets apart (decision 114)" (six distinct keys, also when a `linkId`
      and a `mid` are the same string; the DO's keys are the binding's keys without `<id>:`); "takeSlot takes the
      slot of the budget that it is given"; "three budgets per link and member" (real DO: past 60 reads the preview
      title and a follow pass; previews alone and follows alone stop at 60; past the follows the answer is the
      same for a card that is no edge; a vouch without `count` takes none; a rolling window; a revoked link is
      never `rate_limited`); "`preview` only with `head`".
    - `agent-route.test.ts`: "a full read slot leaves the title alone, and a full preview slot leaves the text view
      and data.json alone" (link and owner tokens).
    - `follow-routes.test.ts`: "each kind takes its own key"; "a full key refuses only its own kind"; and in "the
      strict count of A's link: three budgets": "past 60 reads of a link in 60 s its reads get 429, but the follows
      through it and its preview title still pass", "follows alone stop at 60" (the old test's checks: 429 on
      every counted route, the same for a B that A does not link to, B's DO not asked, uploads count none, another
      link apart, a rolling minute) and "previews alone stop at 60".
    - Assertions that pinned the shared budget, changed to the new keys: in `follow-routes.test.ts`, the slot key
      of the follow text view, of data.json and `/ws`, of an owner root, and of the preview bot through A
      (`<A>:l:…` and `<A>:m:…` became `<A>:f:l:…` and `<A>:f:m:…`); the full key of "over the limit"; the test
      "follows and A's own reads share one 60 a minute", replaced by "follows alone stop at 60" (A's own read past
      the follows now passes). In `agent-route.test.ts` "preview bots": the slot key (`<id>:p:l:…`) and the DO
      options (`{head: true, preview: true}`).
    - Checks with the example config: core 1,037 tests and shell 577 pass (core had 1,028), typecheck and build
      pass. `rt.js`, `shell.js` and the viewer do not change.

    **Open for the owner.** An agent that polls card B through A's follow token still shares the follow budget of
    A's link with the follow sockets through that link and with B's title through A.
55. **The guide example updates rows in place; a 6 KiB guard (decision 115; 6, 7.1, 9.12; MODULES 18.3, 18.4).**
    2026-12-23. The owner's choice for the open item of item 50 ("an example in the guide that updates in place",
    with a guard of the 6 KiB): the "Page runtime" example of the guide base updates rows in place by id, and a test
    guards the 6 KiB of the base (decision 79). Why: agents copy this
    example. A rebuild on each snapshot makes new row elements, so the focus goes and the browser cannot keep the
    visible row still (9.12), against the owner's goal "return exactly where you were".

    **The example.** The listener of the block is now:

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

    It removes the rows whose documents are gone first. Then, in the query's order, it finds each row by its id
    ("t-" and the document id, so no other element matches) with `getElementById`, makes the row only when it is
    missing, sets its text with `textContent` and moves it only when it is not at its place. A deleted row, a row
    that leaves the query, a new row and a new text move no other row; only a new order moves rows. The comment of
    the `update` line now says `{ ifVersion: d.version }`, not `snap.version`: a query snapshot has no `version`.

    **Bytes.** The example adds 278 bytes: 243 of code and 35 of its comment, over the estimate of item 50. The
    base says other things in fewer words, 286 bytes in all (7.1 lists each cut and the line or pointer that stays):
    6,143 → 6,135 bytes (gzip -9: 3,041 → 3,048). The cuts: "on any device" (14), "(each old exactly once)" (24),
    "later with since = the seq it returned" (43), "work and" (9), the line on images that innerHTML inserts (66,
    moved to `limits`), "index.html is required" (24), "(up to 25 MB)" (14), the "More" lines "api" (31) and
    "upload" (58), and the fix `snap.version` → `d.version` (3). `limits` grows from 2,067 to 2,179 bytes. Kept on
    purpose: the raster-only words, the full list of error codes, and "files opened directly" in the "limits" line.
    The review fixes (below) make the base 6,139 bytes (gzip -9: 3,042) and `nav` 3,460 bytes (was 3,376). Caps:
    `GUIDE_DEFAULT_MAX` 6,210 bytes (6,139 + 71), `GUIDE_TOPIC_MAX.limits` 2,250 bytes (2,179 + 71),
    `GUIDE_TOPIC_MAX.nav` 3,531 bytes (3,460 + 71, also in `mcp-units.test.ts`); the other caps do not change.

    **Tests.**
    - `apps/shell/test/dom/bridge-integration.test.ts`, "the guide's examples as a page (decision 115)": it cuts the
      listener statement out of `guideText()`, the text that the `guide` tool sends, and runs it as the page's
      script with the real rt and the real shell. It does the same with the rows example of the topic `nav` (the
      lines after "when data changes:", as the body of the same listener). The shell's query gives the order of the
      rows. A row keeps its element and its focus when an earlier row leaves the query, when a new row comes first,
      when another row is deleted and when its own text changes; after a new order the rows are right. The test
      fails against the old example of the base and against the old example of `nav`, which removed gone rows last
      (measured before the fix: the focus went at the first deletion). A third test checks that `README.md` holds
      the base's listener statement, line for line, and no `replaceChildren` (a `?raw` import). The dom project of
      `apps/shell/vitest.config.ts` maps `cloudflare:workers` to `test/dom/workers-stub.ts`, because guide.ts
      reaches `content.ts`. The test imports guide.ts and README.md by computed paths, so the dom typecheck does not
      follow them.
    - `mcp-budget.test.ts`: a new test, "keeps the guide base within 6 KiB (decision 79), apart from its cap",
      checks the base against `GUIDE_BASE_TARGET` (6,144 bytes). Its message says what to do: say a rule in fewer
      words, or move a detail to a topic with a pointer; do not raise the target.
    - `mcp-units.test.ts`: a new test pins the main lines of the example (`document.getElementById(id)`), no
      `replaceChildren` and no `querySelector` in the base, the removal line in `nav` and no `lastElementChild`
      there, and each line or pointer that a cut relies on. No pin was on the old example line; every pin holds.

    **Review fixes** (the same day, before the merge).
    - The topic `nav` had its own rows example, which removed the rows of gone documents last. When an earlier row
      left the query, each later row moved with `insertBefore` first, and a moved row loses the focus and cannot
      anchor the scroll. So "The browser then keeps the visible row still" was false for the most common change.
      `nav` now has the lines of the base's listener in the same order, and one sentence on why: "Remove gone rows
      first: a moved row loses the focus." The shell test runs it too, so the two cannot drift apart.
    - The base found a row with `list.querySelector("#t-" + d.id)`. In a page without a doctype (quirks mode) an ID
      selector matches ASCII case-insensitively (HTML 5.2, 4.15). The guide asks for no doctype, and kartka adds
      none (3.4). By link the frame loads the page from its u.kartka address, so such a page is in quirks mode; in
      Claude chat the srcdoc frame never is. Data ids are case-sensitive (`PATH_SEGMENT_RE`), so `tasks/Milk` and
      `tasks/milk` would share one row. The base now uses `document.getElementById(id)`, case-sensitive in every
      mode, as `nav` did: 4 bytes more. The "t-" prefix keeps other elements from matching.
    - The runtime example of `README.md` rebuilt its list with `replaceChildren`. It now shows the base's listener,
      line for line, with one sentence on why, and the shell test keeps the two the same.

    Checks: core 1,030 tests (2 new) and shell 580 (3 new) pass; typecheck and build pass.
56. **"Open as member" is armed after 500 ms (decision 116; 9.13 item 7, 15; MODULES 17).** 2026-12-23. The owner's
    choice (Q11) for the open risk of 15 ("a bait for Open as member"). `noteView` makes the note's button disabled
    and enables it `NOTE_ARM_MS` (500 ms) after it shows; its click handler also checks that it is enabled. A tap
    that the person aimed at the page under the note in that time does nothing. The test "an owner root offers Open
    as member…" checks a click at once and at 499 ms (nothing) and at 500 ms (the top navigation).
57. **Cards only on create and on request; replace moves to `kartka_edit` (decision 117; 0, 4.5, 7, 7.1, 9.3, 9.7,
    11, 15; MODULES 20; DEV 2, 5, 6).** 2026-12-23. The owner's decision: "Тобто картку відкривати я маю тільки за
    запитом і все... вона має відкритися або тільки після того, як ми її створили перший раз, або за моїм запитом.
    Все." A card appears in the chat only when an artifact is created the first time, or when the person asks for
    it. Every change is silent.

    **Why.** The host (claude.ai) mounts a new card after every call of a tool whose definition names the viewer
    (`_meta.ui.resourceUri`), and the model cannot turn that off for one call. `CARD_META` was on `kartka_publish`,
    `kartka_edit` and `kartka_show`, and `kartka_publish` with a `ref` replaced every file, so each edit and each full
    republish added one more card of the same page. The card that is already in the chat shows each new version
    anyway: a `reload` on its socket brings the new rev (9.7 step 8), so nothing is lost.

    **What changed.**
    - `CARD_META` is on `kartka_publish` and `kartka_show` only; `kartka_edit` has the plain model-only `_meta`
      (`{ui: {visibility: ["model"]}}`). `CARD_TOOLS` (`packages/proto/src/viewer.ts`) is `["kartka_publish",
      "kartka_show"]`. No code uses it to decide anything: the viewer parses any card tool result by its shape, so a
      card that an older server mounted for a `kartka_edit` still works when the host sends that result again.
      `VIEWER_URI` stays `ui://kartka/viewer-v1`, and the viewer build does not change.
    - `kartka_publish` only creates. Its replace mode moves to `kartka_edit {ref, base_version, files, replace: true,
      title?}`: `files` is the whole file set of the new version (`text`, `base64`, `upload` or `keep: true`), every
      file it does not name is deleted, and `title` renames. It calls the same `publishReplace` (7). `replace` with
      non-empty `edits`, `path` or non-empty `delete` is `invalid` with that `field`; without `files` it is
      `invalid` with `field: "files"`; `title` without `replace: true` is `invalid` with `field: "title"`.
      `kartka_edit` takes no `links`, with or without `replace: true`: `link_create` makes them, and the answer has
      no `links`. A `links` key is `invalid` with `field: "links"` and the reason "kartka_edit makes no links;
      link_create makes them", before any DO request; an empty list counts as absent.
    - Safety of the move: zod drops an unknown key of a plain object, so a dropped `ref` would turn an old replace
      with a title into a second artifact, and dropped `links` would make no link without a word. So the
      `kartka_publish` and `kartka_edit` schemas are loose objects (`z.looseObject`): zod keeps every key, and the
      handlers refuse the ones the tool does not take. `kartka_publish` does not list `ref` or `base_version`, and
      `kartka_edit` does not list `links`; `lean()` drops the empty `additionalProperties: {}`, so tools/list shows
      only what each tool takes. The first check of `kartka_publish` refuses `ref` or `base_version`, of any type,
      before anything else: `{"error": "invalid", "field": "ref", "reason": "kartka_publish only creates; to
      replace every file: kartka_edit {ref, base_version, files, replace: true}; to make links: link_create"}` (or
      `field: "base_version"`).
      `{path, keep: true}` in a create says "keep: true works only in kartka_edit with replace: true (it keeps the
      file of base_version)", and `keep` in a `kartka_edit` without `replace` "kartka_edit keeps every file it does
      not change; drop keep (it is only for replace: true)".
    - The descriptions (7.1): `kartka_publish` "Create an artifact (title, files); links makes share links in the same
      call. To change one: kartka_edit."; `kartka_edit` "Replace text in one file (each old exactly once), add,
      replace or delete files, or with replace: true send the whole file set: one new version."; `kartka_show` "Show
      an artifact as a live card in this chat, only when the person asks; a shown card updates itself.". Hints:
      `kartka_publish.files` "{path} with one of text, base64 or
      upload; must include index.html.", `kartka_edit.replace` "true: files is the whole new file set; {path, keep:
      true} keeps a file.", `kartka_edit.title` "With replace: true.". The `kartka_read` hint of a cut file list
      says "the file list is cut; kartka_edit keeps every file, but with replace: true it deletes each file it does
      not name".
    - The guide (7.1). `CARD_NOTE`: "In Claude chat, kartka_publish shows the page as a live card, kartka_edit
      updates it, and kartka_show shows it again when asked. Under 500 px tall it shows whole, else its top with an
      Open fully button. Put what matters first. kartka.use("local") lasts only while the card is open." (281 B,
      34 B more). The intro and the runtime line say the same in 30 B less, so the base is 6,143 B, within its
      6,144 B. The topic `tools` gives `kartka_publish` a create-only line, `kartka_edit ... replace: true` its own
      line, "kartka_edit shows no new card: the card already in the chat updates itself, and so does every older
      card.", and "Call it only when the person asks to see it" for `kartka_show`. The topic `upload` says that a
      replace keeps a file with `{path, keep: true}`. Every rule stays.

    **Sizes.** tools/list 12,814 B (was 12,777; cap 12,885 B, under the 13,000 B ceiling), of which the model sees
    8,634 B (was 8,518; cap 8,705 B). The guide base 6,143 B (cap 6,214 B), `tools` 5,540 B (cap 5,611 B), `upload`
    1,445 B (cap 1,516 B); the other topics do not change.

    **Tests.** `mcp.test.ts`, `mcp-viewer.test.ts` and `shell/e2e.test.ts` expect the card meta on the two tools and
    the plain meta on `kartka_edit`, and the new `kartka_show` description. The publish-replace calls of
    `mcp-tools.test.ts` and `upload-mcp.test.ts` are now `kartka_edit {replace: true}` with the same checks; the
    link on a replace is gone with the feature. New: "kartka_publish only creates: with ref or base_version it is
    refused and creates nothing (decision 117)" (it counts the R2 objects and the listed artifacts before and after,
    with a real create as the control, and fails when the guard is removed); "kartka_edit replace: true makes files
    the whole file set: keep, a title, the rest deleted; stale is a conflict"; "kartka_edit replace: true with edits,
    path or delete, or without files, and kartka_edit with links, is refused before any DO request"; "kartka_edit
    replace: true takes an unbound
    upload once; a file it does not name is gone (decision 117)"; and in `mcp-units.test.ts` "the tools and upload
    topics teach the create-only kartka_publish and kartka_edit replace: true (decision 117)". The replace test also
    checks that a replace with `links` is refused, leaves the rev as it was and makes no link, and that `links: []`
    is absent; the refusal table has `links` with and without `replace` (and a `links` that is not a list); the
    "only creates" test has a `ref` that is a number. The lean-schema test of `mcp-budget.test.ts` checks the
    property lists of `kartka_publish` (`title`, `files`, `links`) and `kartka_edit` (no `links`). With either
    schema made a plain `z.object` again, the "only creates" test or the two `links` tests fail. The smoke test
    replaces with `kartka_edit {replace: true}` and `{keep}`, checks that `kartka_publish {ref}` is refused and that
    `kartka_edit` with `links` is refused (check 6e, with a stale `base_version`, so it writes nothing on any
    server), and checks that only `kartka_publish` and `kartka_show` name the viewer. Checks with the example config: core 1,044
    tests (core had 1,039) and shell 580 pass; typecheck (with `scripts/smoke`) and build pass; `viewer.gen.ts`,
    `rt.gen.ts`, `kartka-d.gen.ts` and `shell.js` are byte-identical to the build before the change.

    **Migration.** claude.ai reads the tool definitions when the connector connects. After the release the owner
    connects the kartka connector again (disconnect and connect), so claude.ai stops mounting a card after each
    `kartka_edit` and learns the new `kartka_edit` input. Until then an old definition can still offer
    `kartka_publish` with `ref`; the server refuses it and creates nothing. Cards already in old chats keep working.

    **Review fixes** (2026-12-23, within this item). `kartka_edit` dropped `links` without a word (zod strips a key
    that is not in the schema), and the refusal of an old `kartka_publish` replace sent the agent there with its
    links: now `kartka_edit` refuses `links` (7), and the refusal of `kartka_publish` also names `link_create`.
    `kartka_publish` listed `base_version` with no hint and `ref` with "Refused: use kartka_edit.": both are out of
    its schema now, and the loose schema keeps them for the guard, 100 B less in tools/list. In 7, the cost of
    `kartka_edit` (2 DO requests, streaming copies) is back on its own bullet; it had moved under "`kartka_publish`
    only creates". The card lines in 7.1 close their quote. Decisions 54 and 55 say what decision 117 changed.
58. **The owner token leaves the address bar (decision 118; 3.2, 4.4, 4.11, 8, 9.1, 9.10, 9.12, 9.13, 10.1, 10.2,
    11, 15; MODULES 15, 17; DEV 2, 5).** 2026-12-24. The owner's choice (Q8): "Прибрати (рекомендовано)", with Q1 a
    to Q5 a. Before, `/open/<id>` answered 302 to `/<id>/o<mid>.<exp>.<mac>/`, and each switch pushed
    `/<B>/<A>~o…/`. So Safari's Share, a copied address, a screenshot of the loader (its agents line named two token
    URLs), the browser's history, autocomplete and synced tabs carried 12 h of owner rights.

    **What changed.**
    - The owner's addresses are `/open/<A>` and `/open/<B>?via=<A>` (`ownerAddress`, `parseOwnerAddress` in
      `hosts.ts`, which the shell imports). `GET /open/…` serves the shell page with no token and no agents line
      (`ownerShell`). The shell asks the same address for its token with `Kartka-Request: owner-token`; the Worker
      answers only `Sec-Fetch-Site: same-origin`, as JSON with `no-store` and no CORS (4.4).
    - A member of B who is not a member of A gets a 302 to `/open/<B>` (Q5 a). An mcp alias redirects to the shell
      host's `/open/…`, with no token.
    - The shell holds the token in memory only. The deck holds the owner root, builds each address with
      `cardToken` and `addressOf`, and rebuilds a card on a traversal with `cardAt`. An owner address of another root
      reloads the page. `windowHistory` gives an owner address its own query only, in its canonical form.
    - Old owner paths keep working; the boot and the deck replace them with the `/open/…` form, with the same entry
      and state (Q4 a). They and owner-root follow paths get the shell with no agents line.
    - A link page gets the static agents line, which names no URL (Q2 a): the Worker no longer rewrites it, and
      `HINT_VERSION` is gone. An old `-h1` ETag gives one 200.
    - The end screens are text in the existing `#status` line: "Session ended." with the button "Sign in again"
      (`location.reload()`, Q3 a), "No connection." (a network error at the token request; the shell asks again on
      `online` or when the tab shows), and "This link doesn't work." `statusView` adds the button.

    **The deviation from the scout.** The scout put the token in a `<meta>` of the `/open` answer, unless a saved
    page or a web archive keeps the page's bytes. The approved design keeps the token out of the page's bytes too, and
    paints no token URL on screen (Q2 a). So the token comes by a same-origin `fetch` with a custom header, which no navigation, saved page,
    preview or other site can send. It costs one more Worker request and one more DO request on each owner load (11).
    The path keeps its two segments, so the Access destination, the cookie's path, `isMcpPath` and the 404 of
    `/open/<id>/x` do not change.

    **Tests.** Core: `mcp.test.ts` ("/open serves a member the shell page itself…", "the shell's token request gets
    a 12 h owner token…", "the token request from another site, a frame of u.<domain>, with no Sec-Fetch-Site or
    another value is 404, with no DO", the `?via=<A>` block with Q5 a and the bad forms, the alias and the 404s);
    `tokens.test.ts` ("owner addresses (decision 118)"); `agent-route.test.ts`, `routing.test.ts` and
    `follow-routes.test.ts` (the static line, no line for owner shapes); `shell/e2e.test.ts` reads the token
    through the token request. Shell: `shell.test.ts` ("shell.ts on an owner address (decision 118)", 7 tests, and
    the `statusView` button); `shell-deck.test.ts` (owner switches with no token in any address, Back after a reload
    on B, another root reloads, an old path in an entry); `deck-units.test.ts` (`cardAt`, `addressOf`, the owner
    `windowHistory`). The probe (DEV 2) adds owner variants of cases 18, 21 and 23 (18o, 21o, 23o: `location.href`,
    every top entry and the tab's history hold no owner token) and case 27 (an old path scrubbed in place, another
    root reloads and asks once, Session ended and Sign in again, another site cannot read the token).

    **Sizes.** `shell.js` 52,415 B (49,227 before), the viewer 57,625 B (57,165 before; item 59), `rt.js` 43,634 B
    (unchanged). The guide and tools/list do not change.

    **The smoke test** (not run here) expects the static agents line and no link token in a link page, and an ETag
    with no `-h` suffix. Live checks of owner paths: DEV 5.
59. **The server stays silent to link holders (decision 119; 4.2, 4.7, 4.11, 5.4, 8, 9.6, 9.7, 9.10, 10.2 rule
    18, 11, 15; MODULES 15, 17, 22; DEV 2, 5).** 2026-12-24. The owner's choice: "3 екрани + сервер мовчить", with O1 a to O6 a.
    Before, a person's link heard why it stopped: 410 `revoked`, `expired` or `trashed` on `data.json`, `/api` and
    the text view, and `bye revoked`, `expired` or `deleted` on the socket. A forged link got 401 on `/ws`, which the
    shell read as a drop: "Offline", then "Cannot connect".

    **What changed.**
    - The DO: `access(…, person = true)` on the routes that people reach makes every refusal of a link caller
      `not_found`, the trash too. Every `bye` goes through `bye()`, which says `revoked` to a link socket and a follow
      socket; owner sockets and members' chat cards by id (`vm`) hear the real reason. A refused upgrade of a link or
      follow claim says `revoked`. One test, `hidesReason`, names who learns no reason: a link, a follow, and a view
      session of a link.
    - The view session (4.7): `viewer_open` with a person's link mints `vl` for everyone, a member of the card too,
      with no extra DO request. `vl` answers as the link on `/ws` and `/api`. The first version signed a member bit
      into the session of a member (`vr`, one more DO request on each call). The review of 2026-12-24 removed it
      (option B): a member gets the reason from the card by its id, or through MCP (O4 a).
    - The Worker: `/ws` answers a link, owner or follow token that fails its check with its own 101, `bye revoked`
      and 4000 (`refusedSocket`, renamed from `refusedFollowSocket`); an owner token whose MAC holds and whose `exp`
      passed hears `expired`; a view session and a token of no path shape keep 401. `data.json` answers a bad id or
      token with the JSON 404 of a dead link.
    - MCP: a person's link as `ref` that the card refuses (`revoked`, `expired`, `trashed`, `not_found`) tells the
      reason only to a member of that card (one more DO request, `getMemberByEmail`, only on a refusal); anyone else
      gets `not_found` (O4 a).
    - `data.json` and `index.md` read the query before the HMAC (no I/O), so a bad token with a bad query gets the
      400 that a real token gets; a real token still takes its slot first (9.10 step 10).
    - The shell: `endScreen` and `endText` map every end of a link holder to "This link doesn't work." with "Ask the
      person who shared it for a new link." (no button), and every end of the owner to "Session ended." with "Sign in
      again", but the trash ("This link doesn't work.", no button: a reload would loop). `uploadErrorCode` maps 401,
      404, 410, `not_found` and `trashed` to `revoked`. The chat viewer words the reasons in its own `LINES` ("Link
      revoked.", "Link expired.", "Artifact deleted." and the rest); before, it borrowed them from the shell's `TEXT`.
      A member's card by id hears the real reason; a card of a person's link hears `revoked`, whoever opened it.
    - The wire values do not change (O1 a): `ByeReason` keeps three values, and an old tab still ends for good.

    **Tests.** Core: `artifact.test.ts` ("a person's link learns no reason (decision 119)": a route matrix of revoked,
    expired, trashed and purged, the same matrix for a `vl` session, whoever opened it, open `vl` sockets at an
    expiry and the trash, and the real reasons of an owner token and a member's chat card by id; the trash, expiry
    and canUpload tests; `parseSocketClaims` refuses a `member` key);
    `worker.test.ts` (forged, other-artifact and bad-MAC owner tokens give 101, `bye revoked`, 4000; an expired
    owner token whose MAC holds gives `bye expired`; a token of no path shape gives 401; a dead link and a forged one
    give the same `data.json` bytes, with a bad query too); `agent-route.test.ts` (the same bytes as a forged token
    on `index.md`, with a bad query too); `mcp-viewer.test.ts` ("a dead link as ref (decision 119)…", which counts
    the extra DO requests: none on a live call, `viewer_open` included; the owner's link session is the stranger's);
    `mcp-tools.test.ts`, `agent-limit.test.ts`, `follow-routes.test.ts` and `shell/e2e.test.ts` (step 11: 404
    `not_found` after a revoke, and the forged socket ends with `bye revoked` and 4000; "a chat card of a person's
    link learns no reason, also when a member opened it": two `vl` sessions and a `vm` one through MCP, the trash, a
    reconnect and an upload). Shell: `shell-app.test.ts`
    (one screen for a link holder; the owner's screens), `shell-units.test.ts` (`uploadErrorCode`, `endScreen` and
    `endText`), `viewer.test.ts` (the viewer's own `LINES`). The probe adds case 28 (a forged link shows "This link doesn't work."
    at once, never "No connection", with one socket and no button).

    **The smoke test** (typechecked, not run here) expects 404 `{"error":"not_found"}` from `data.json` after the
    revoke, the same bytes for a forged token, 404 "Not found." from the text view, and a new check: a forged link
    on `/ws` gets `bye revoked` and 4000.

    **Checks with the example config** (both items): core 1,058 tests (1,044 before), shell 597 (580 before);
    typecheck (with `scripts/smoke`) and build pass; the probe 31 of 31 (DEV 2), run again after the review fixes.

60. **The share panel's links (decision 120; 2, 3.2, 4.1, 4.2, 4.4, 4.6, 4.7, 5.2, 5.4, 7.1, 8, 9.7, 9.10, 9.14,
    10.1, 10.2, 11, 12, 15; MODULES 2, 4, 12.2, 22, 23; DEV 2, 5, 6).** 2026-12-24. The owner's shell can list, make and
    revoke the card's share links, for the share panel (9.14). The answers taken (decision 120): Q7 a (the author and
    editors, as in MCP), Q8 a (at most 100 working links; keep the 200 rows that ended last), Q9 a (the cap holds for
    MCP too), Q10 a (the 366-day bound in the DO too), Q15 a (a revoke keeps the row), Q16 a (every working link and
    the 20 that ended last). The first version had three bearer routes under `/api/<id>/links` that took the card's
    owner token; it was never released. The owner's answer of 2026-12-24, "Як у макеті, через Access", moved the
    request behind Access.

    **What changed.**
    - The link request on the owner address: `GET` and `POST /open/<id>` with `Kartka-Request: links`
      (`apps/core/src/owner.ts`, `linksAnswer`; 4.4, 8, 9.14). Only Access authenticates it. The member
      must be a member of the card in the path; `?via=` and an alias host get 404. The fetch metadata as for the
      token request; a POST must carry the shell's `Origin` (absent and `null` refused). JSON of at most 1 KiB, ops
      `create` (`expires_in` optional: absent is a link that never ends) and `revoke`. The list gives every working
      link with its URL and the 20 that ended last, with the counts. No CORS header; `no-store`, CORP same-origin,
      `Vary: Kartka-Request` (the plain 404 of a non-member keeps the bytes of every `/open` refusal). `mcp.ts` lets
      a POST to `/open/<id>` through only with that header.
    - A fourth rate budget for members, `links` (`k:m:<mid>`; 9.10 step 10): one slot in the binding per call, after
      the member check (`McpDeps.linksSlot`). The DO has no strict count for links. `budgetKey` takes the letter of a
      budget from a table: the old ternary would have put any new budget under the preview title's `p:`.
    - The DO, for MCP and the panel alike: at most 100 working links (`too_large`), the ended rows past the 200 that ended last
      deleted at each create (by the end: the earlier of `revoked_at` and `expires_at`, then the id), and
      `expiresAt` at most 366 days and 60 s ahead. The link methods need the owner level, as before decision 120,
      and the Access caller itself (`linkCaller`; their parameter is now a `MemberCaller`): an owner token and a
      member's view session get `not_found` (9.14 item 7).
    - `apps/core/src/share-links.ts` holds the checks and the row shape that MCP and the panel share. The MCP keys
      and reasons stay. `link_create` past the cap answers `too_large` with the reason "at most 100 working links;
      revoke one with link_revoke".
    - The person check (7.1): `PERSON_BAD_RE` refuses every Cc (C1 too), Zl, Zp and Cf, except the joiners U+200C
      and U+200D, and a person must be well-formed UTF-16 (no lone surrogate), in `share-links.ts` and in the DO.
      Titles and file names keep `CONTROL_RE` (it moves to `contracts.ts`). It is no full guard of the text: 7.1
      says what passes.
    - The prune goes by the end, not by `created_at`, so a link revoked a moment ago stays, and a repeat revoke
      still finds it and sends its cut again.
    - The shell: `apps/shell/src/paths.ts` gets `linksInit` (the fetch options, with `referrerPolicy:
      "strict-origin"`) and `ownerLinks`, a typed client that no UI calls yet. (Item 64 moves the client to
      `apps/shell/src/share/links.ts`: `linksInit` and `linksApi`; `ownerLinks` is gone.)
    - `bearerToken` and `readHead` move from `shell/upload.ts` to `shell/http.ts`; `owner.ts` reads the POST body
      with `readHead`.

    **What the review of 2026-12-24 removed, with the bearer routes.** Everything that existed only for owner-token
    callers: the mark of the links that owner tokens made (a meta key), the cap of 50 working links per member, the
    required expiry for token callers, the DO's strict count for them, the revokes of those links in `removeMember`,
    the rule that a token's repeat revoke sends no fan-out, and the array of cuts in `followCut`, which takes one cut
    again. Why: after decision 118 a leaked owner token comes only from
    the developer tools (a HAR file) or a tab from before 118, and its main harm was a silent read of every link URL
    (or links planted that outlive it); the Access session closes that, so the bounds for token callers had nothing
    left to bound. The same review dropped the `vr` view session of decision 119 (item 59) and fixed two shell paths
    that could copy an old owner path into a new history entry (`windowHistory.url` and `Deck#onPop`, 9.13).

    **The security review of 2026-12-24** found five things; each is fixed or written down:
    - `Deck#onPop` returned before its scrub for an entry of no card, so Back to an old owner path with a null state
      (a fragment typed in a tab from before 118) left the owner token in the address, and `#scrub` threw on a null
      state. Now the scrub comes first on every traversal and keeps the address's fragment (9.13).
    - The rule "no owner token lists, makes or revokes a link" held only at the Worker's call sites. The DO now holds
      it too (`linkCaller`; 9.14 item 7).
    - The link request's plain 404 of a non-member is not JSON: the docs said every answer after the fetch metadata
      was (8). The code stays: the 404 must be the same bytes as every refusal.
    - "Nothing on /open answers a preflight" holds only while the Access application has no CORS settings, and a
      card on `u.<domain>` cannot send the request at all (its sandbox, its `connect-src`). Provision now prints a
      WARNING for each CORS setting of the application (`accessCors`; DEV 5), and 9.14 item 6 names the Worker's
      fetch metadata check as the guard that does not depend on Access.
    - A member's Access OAuth token (Managed OAuth) passes Access on `/open/*` too, with any headers: the reach of
      the MCP link tools, as the same member (9.14 item 6; **[to verify]** live, DEV 6).

    **Tests.** `owner-links.test.ts` (new, MODULES 23.3): the list's shape and order with URLs only for working
    links and no email, a create with and without `expires_in`, a revoke and its repeat, a member of A asking
    `/open/<B>` (404, one DO request, no slot), a stranger, `?via=`, an alias host, `HEAD`, `PUT`, `OPTIONS` and a
    POST without the header (404, no DO), the fetch metadata (a GET with a foreign or `null` Origin; a POST with an
    absent, `null` or foreign Origin, or `Sec-Fetch-Site` same-site, cross-site or none: 404, no DO), the framing
    (415, 411, 413, a wrong `Content-Length`) and every 400 reason, the slot (429 with `Retry-After`, after the member
    check), the cap's 413, the trash's 410, a DO that throws (502), the answer headers, and one pass through the
    Worker with the real binding. `share-links.test.ts` (the person characters, the lone surrogate, `endedFirst`,
    `linkInfo`); `artifact.test.ts` (an owner token and a member's view session reach no link method and change
    nothing, the cap, the prune by the end, the 366-day bound, no strict count for links, the person check in the
    DO, a repeat revoke sends the cut again and a token's revoke sends none); `routing.test.ts` (the old `/api/<id>/links` paths
    are 404 with no CORS for every method); `agent-limit.test.ts` (the new key); `mcp-tools.test.ts` (the cap's
    reason, a bidi override); `owner-links.test.ts` also pins the plain 404's headers. Shell: `paths.test.ts`
    (`linksInit` and `ownerLinks`; since item 64 `share.test.ts`); `shell-deck.test.ts` (Back to an old owner path with a null state, also through
    A); `provision.test.ts` (the CORS warnings). The new tests of the deck, the DO and the provision warning
    failed on the code before their fix; the 404 pin passed on it. Two guards were each removed
    once by hand: the POST's Origin rule and the refusal of `via`; a test failed each time.

    **The probe** (DEV 2) adds case 33: a same-origin request from the shell page (`Referrer-Policy: no-referrer`),
    as the server receives it. Chrome for Testing 156: the GET sends no `Origin` and `Sec-Fetch-Site: same-origin`;
    the panel's POST sends the shell's `Origin` and `Referer` with the origin alone; the same POST without
    `referrerPolicy` also sends the shell's `Origin` (no `Referer`), and so does mode `same-origin` with or without
    the option. So Chrome does not send `Origin: null` here; the option is for an engine that follows the Fetch
    standard to the letter.

    **Checks with the example config:** core 1,089 tests in 47 files and shell 654 tests in 34 files pass;
    typecheck (with `scripts/smoke`) and build pass. `shell.js` 56,807 B (20,040 B gzip), the viewer 57,802 B,
    `rt.js` 43,634 B. The nav probe (Chrome for Testing 156, headless, no old build and no fixtures): 30 passed, 0
    failed, 6 skipped. tools/list does not change. After the security review: core 1,090 tests in 47 files and
    shell 657 in 34 files pass, typecheck and build pass; `shell.js` 56,760 B (20,048 B gzip), the viewer and
    `rt.js` unchanged; the nav probe again 30 passed, 0 failed, 6 skipped.

    **Not in this item.** The share panel itself (its UI, strings and lazy module). How Safari and Firefox send
    `Origin` on the panel's POST is not measured **[to verify]** (15; DEV 6).

61. **The base of the chrome: look and language (decision 121; 3.2, 9.13 items 3, 4, 5, 7 and 13, 9.15, 10.1, 11,
    12, 15; MODULES 0, 24; DEV 2).** 2026-12-24. The answers taken: Q1 (16 languages, never Russian), Q2-Q6, Q11-Q14, Q17
    and Q18, all a.

    **What changed.**
    - `apps/shell/src/shell.css` (moved from `static/`, which now gets the build's minified copy) holds the design
      tokens, light and dark, and reduced motion. The yellow status bar and the blue note are neutral now.
      `.frame { color-scheme: light }`. `body` pads the safe areas at the top and the sides; the boxes, the bar and
      the note pad nothing.
    - `index.html`: `<html data-state="loading">`, the `color-scheme` meta, two `theme-color` metas, and
      `translate="no"` on `#status` and `.agents`. `<meta charset="utf-8">` stays as it is (the probe puts its
      content origin after it), and so do `<title>`, `og:title` and the agents line (the Worker's rewrite reads them).
    - `html[data-state]` follows the status key (`state.ts`). The Shell sends `(text, key, signIn)`, and the deck
      adds `owner` (the root is owner shaped), so the view words an end screen itself.
    - Every word of the shell and of the viewer is in `src/shell/strings.ts`: `TEXT` (from `app.ts`), `DECK_TEXT`
      (from `deck.ts`), `DOM_TEXT`, `LINES` (from `viewer/app.ts`) and `VIEWER_TEXT`. `app.ts`, `deck.ts` and
      `viewer/app.ts` re-export what they had. The deck's notes are keys. The English is word for word as before.
    - `apps/shell/i18n/<code>.json`: 15 languages, written by Claude, checked by the build. The build writes
      `static/l-<code>.<hash>.json` and `src/generated/locale.gen.ts`, and refuses a file for `ru` or `be`.
    - `src/shell/locale.ts`: `pickLocale`, one fetch, at most 800 ms for early text, `lang` and the Intl tag.
    - The Worker sends a locale file of the current hash with `Cache-Control: public, max-age=31536000, immutable`
      (`HASHED_ASSET_RE`, `IMMUTABLE` in `apps/core/src/shell/page.ts`).
    - `MANGLED_PROPS` lost `cannotConnect`, `cannotOpen`, `notOpen`, `notShared` and `openAsMember`: views now look
      words up by key, and a shortened key would miss its word. A test checks that no key of a table is on the list.
    - The tables are built by pure calls, so esbuild drops a table that a bundle does not use: `shell.js` has none of
      the viewer's own words and the viewer none of the deck's, as before (a test reads both bundles).

    **Sizes** (minified; gzip -9 in brackets). `shell.js` 52,415 B (18,276 B) → 55,087 B (19,355 B); `shell.css`
    3,237 B (1,300 B, not minified) → 4,274 B (1,478 B); `index.html` 1,050 B → 1,532 B; the viewer 57,625 B
    (20,096 B) → 57,824 B (20,171 B); rt and `kartka.d.ts` byte-identical. 15 locale files, 420 B to 802 B.

    **Tests.** `apps/shell/test/dom/locale.test.ts` (new: `pickLocale`, `fill`, `stateOf`, `statusLine`, the English
    of the view against `endText`, `decodeLocale`, `startLocale` with a fake fetch and timers);
    `apps/shell/test/scripts/locales.test.ts` (new: the build's checks, the real files, the served files, the
    bundles' words, no bare locale call, `translate="no"`); `apps/shell/test/scripts/sizes.test.ts` (new: the size
    pins, and the built stylesheet's safe areas and frame scheme); `shell.test.ts` (`data-state` at each
    screen, the frame's title, a Ukrainian phone, an old hash, `ru`, `ru, uk`); `shell-deck.test.ts` (notes as keys);
    `apps/core/test/routing.test.ts` (immutable for the current hash, 404 `no-store` for another or for `ru`, never
    on the content host). The probe: cases 27 and 28 check `data-state`; case 29 the card's canvas in dark mode with
    a control; case 30 the language (DEV 2).

    **The toast and the motion** (2026-12-24, the second stage; 9.13 items 3, 4, 5, 7 and 13; DECISIONS 121).
    - `toastView` in `dom.ts` replaces the note line. One toast at the bottom centre of the stage (it keeps the id
      `#note`), and the 2 px line at the top of the stage (`#line`). The queue: a note of the deck, else "Back
      online" (2 s), else "Offline" (with a close). The action stays a button, armed after 500 ms (decision 116).
    - The deck sends `net(NetToast)`: "Offline" of a card that opened goes to the toast, and the status line gets no
      text (`statusView` hides it when the text is null; `data-state` stays `offline`). "Back online" only when the
      card on screen connects again, never at a swap.
    - The deck sets `html[data-nav]` at each swap: `forward`, `back` or `none`. `HistoryLike.onPop` passes
      `hasUAVisualTransition`; with it the deck says `none`.
    - `shell.css`: the move between cards (a fade-through with a 24 px shift), the toast (it rises in and sinks out,
      `@starting-style` and `transition-behavior: allow-discrete`), the line, `#stage { overflow: clip }`, reduced
      motion, forced colours and more contrast.
    - Two new keys, `online` and `hide` (`TOAST_TEXT`), in the 15 files: 18 keys.

    **Sizes.** `shell.js` 55,087 B (19,355 B) → 56,501 B (19,911 B), 1,414 B left of the Q12 total of 57,915 B;
    `shell.css` 4,274 B → 9,076 B (2,949 B), pin 5,000 → 10,240 B; locale files 447 B to 845 B.

    **Tests.** `apps/shell/test/dom/shell-toast.test.ts` (new: the order of the messages, the close, "Back online",
    the armed action, the line's least time); `shell-deck.test.ts` (`data-nav` forward, back, none with
    `hasUAVisualTransition` and on a rebuild; offline to the toast and back online; no "Back online" at a swap; a
    card that never opened keeps the status line; the line); `shell.test.ts` (the stage's children, `statusView`
    with a null text); `sizes.test.ts` (the pin, the bottom safe area only on the toast, only opacity and transform
    move); `locales.test.ts` (three `translate="no"`). The probe: case 22 reads the toast and the line; case 31
    (new) the toast; case 32 (new) the move and the line; `shown()` waits until the box stops moving (DEV 2).

    **Not in this item.** The loader, the end-screen visuals, the back pill and the share panel. The chat viewer in
    the phone's language (9.15 item 9). A toast of one line on a 360 px phone: the offline sentence is the chat
    viewer's too, so it stays, and takes two lines.

    **The QA pass** (2026-12-24: a code review and screenshots of the real shell at 360, 390 and 1280 px, light and
    dark, reduced motion, forced colours, more contrast, mid-animation frames at 1/10 speed, and seven languages).
    - "Offline" waits until the state has held 2 s (`OFFLINE_MS`), and "Back online" comes only after that wait. A
      fake socket that came back in 0.3 s (headless Chromium) had flashed "Offline" and then "Back online" for 2 s;
      now it shows nothing. A phone tab that wakes up is the expected real case. Probe case 31 checks it. The
      owner has not yet said yes to it (DECISIONS 121).
    - The toast's text is `--fs-sub` (500), as in both rounds of the mockups (it was a new 400 token).
    - Japanese and Chinese ends had a space after `。`; `statusView` joins them with none. Japanese broke lines
      inside words (`戻っ|た`); `:lang(ja) { word-break: auto-phrase }` (from the round-2 kit) breaks between phrases.
    - In forced colours the action gets a `ButtonText` border, as in the mockup; the mask icons stay visible.
    - `state.ts` and the stylesheet's header no longer say that a rule draws `data-state`.
    - Checked and right: no inline style and no style write; no Russian anywhere; every key in the 15 files; English
      makes no fetch; the card never waits for the locale, and a file 3 s late moves no frame; a Back in the middle
      of a forward move turns both boxes round with no jump.
    - Contrast (WCAG, from the tokens; the glass at 86 % over white or black): the toast's text 11.8:1 to 16.4:1
      light, 8.2:1 to 13.9:1 dark; the action 5.7:1 light (white on `#0a60d8`), 9.8:1 dark (black on `#5cb8ff`).
    - Sizes: `shell.js` 56,625 B (19,975 B), 1,290 B left of the Q12 total of 57,915 B; `shell.css` 9,168 B.

62. **The loader, the end screens and the back pill; the graphite accent (decision 121; 0, 3.2, 9.13 items 3, 4,
    5 and 7, 9.15, 11, 15; MODULES 17, 24; DEV 2, 6).** 2026-12-24. The owner approved them in round 2 of the
    mockups: the loader Д «Картка», the back pill's fold Б «Ховається під шеврон», the end screens and their words
    in the 15 languages. In round 3 the owner chose the accent Б «Графіт». It is an amendment of decision 121, with
    no new number.

    **What changed.**
    - `dom.ts`: `loaderView` (new; `LOADER_MS`, `LATE_MS`; 9.15 item 10). `statusView` draws the end screens: one
      span per sentence and one button, "Sign in again" or "Try again" (`retry`; 9.15 item 11). `backBar` is the
      pill: in `#stage`, before the card boxes; the fold after `FOLD_MS`; the whole title in `aria-label` (9.13 item
      5). `barText`
      has no "‹ ".
    - `deck.ts`: `DeckDeps.cold`, `Deck.retry()`. `app.ts`: `Shell.retry()`. `state.ts`: `statusLine` adds
      `netLine` and `sessionLine`. `strings.ts`: `SCREEN_TEXT`.
    - `shell.ts`: the loader from the first moment; "Try again" goes to the owner's token request or to the deck.
    - `shell.css`: the end screens, the loader, the pill and its crossfade for reduced motion; the icon strip moves
      to `:root` (`--icons`, seven cells); each `mask` has a `-webkit-mask` too; `.agents` hides during the cold
      open. The accent: `#1d1d1f` and `#f5f5f7` (was `#0a60d8` and `#5cb8ff`), with `#fff` and `#1d1d1f` on it.
    - Four keys in the 15 locale files: 22 in all.

    **Sizes.** `shell.js` 56,625 B (19,975 B) → 59,045 B (20,816 B), 1,130 B past the Q12 total of 57,915 B;
    `shell.css` 9,168 B → 14,773 B (4,197 B); the largest locale file 1,047 B (`uk`); the viewer 57,824 B →
    57,881 B (it bundles `state.ts`). The pins rose to 60,000 B, 21,000 B gzip and 15,360 B. The tree with the review
    of decision 120 and the accent builds `shell.js` 59,180 B (20,898 B: 102 B under the gzip pin) and `shell.css`
    14,777 B. The share panel's trigger is still to come.

    **Contrast** (WCAG): the text on the accent is 16.8:1 in light mode (white on `#1d1d1f`) and 15.5:1 in dark mode
    (`#1d1d1f` on `#f5f5f7`).

    **Tests.** `apps/shell/test/dom/shell-chrome.test.ts` (new): `loaderView` (no loader under 300 ms, the glyph at
    300 ms, the caption at 5 s, at least 400 ms once it showed); `backBar` (the whole title in `aria-label`, the fold
    at 3 s, a tap on the circle opens it and does not go back, a tap on the open pill goes back, a mouse holds it
    open and a touch does not, a new title opens it, null hides it). `shell-deck.test.ts`, "the cold open": the
    loader waits for `nav.ready`, not for `welcome`; the `NAV_REVEAL_MAX_MS` fallback; `failing` ends it;
    `deck.retry` connects at once with no reload and can fail again; a link that does not work ends it.
    `shell.test.ts`: the children of `#stage` in order (the line, the toast, the pill, the loader, the card);
    `data-cold` at the start; the words of the end screens; "Try again" for the owner's token request, with no
    reload; `statusView` with a retry, and the same words build nothing. `locale.test.ts`: `statusLine`.
    `sizes.test.ts`: the pins, the end screen's bottom safe area, and the grid track only on `.back button` and
    `.back.fold button`.

    **The probe** (DEV 2): case 34 (the cold open) and case 35 (the back pill). Two full runs each lost one tap
    (cases 31 and 35), and reruns passed; the cause is not proven. Now `openDeck` and `shown()` wait while `#stage`
    has `data-cold="wait"`, when the box takes no taps. The last run, with both old trees and the fixtures: 38
    passed, 0 failed, 0 skipped.

    **Checks:** core 1,090 tests in 47 files and shell 670 in 35 files pass.

    **The final review** (2026-12-24): the owner's card through A whose path is cut ends with "This card is not
    open through links." and "Open as member" (`member`, 5.4; decision 119 O3 a amended), not with a "Session ended"
    loop; the Worker answers an old owner path with 302 to its `/open/…` form (4.4; decision 118 Q4 a amended);
    `Cross-Origin-Opener-Policy: same-origin` on the shell profile and every `/open` answer (10.1); the back label
    is cleaned of the characters of `PERSON_BAD_RE` and its `aria-label` cut at 64 (9.13 item 5); the line's
    `--bg` edge, the pill's two-ring focus and the blur of the reduced-motion circle; one locale retry at `online`
    (9.15 item 8); `translate="no"` on the loader. `shell.js` 59,731 B (21,127 B gzip; the gzip pin rose to
    21,504 B), `shell.css` 15,000 B (4,234 B), the viewer 58,025 B. Checks: core 1,090 tests in 47 files, shell
    677 in 35 files. The probe, with both old trees and the fixtures: 38 passed, 0 failed, 0 skipped (case 27 now
    checks the 302: the fragment kept, one entry, one token request; the first run failed it on a wrong new check,
    fixed). `KARTKA_SHOTS` adds the line and the focused pill over a white and a black card, light and dark.

    **Not in this item.** The share panel. Safari and Firefox (15).

63. **A link's end moves (decision 122; 4.4, 4.11 item 9, 8, 9.14 items 2-4 and 6-8, 11; MODULES 15, 23, 25).** 2026-12-24.
    The owner's choice for the share panel (round 3, variant Г «Аркуш»): a tap on a link's expiry ring opens a sheet
    with "Extend" (+1 day, +7 days, +30 days, "No end"), or "Add an end" (1, 7 or 30 days from now) for a link with
    no end. In the panel only: MCP does not change, so the connector needs no reconnect.

    **What changed.**
    - The link request gets `POST {"op": "extend", link_id, expires_in, from?}` (`owner.ts` `parseOp`; 9.14 item 2).
      `expires_in` is required: 86,400, 604,800 or 2,592,000, or `null`. `from: "now"` only for a link with no end.
      The answer is `{link}`, the row of the list with its `url`.
    - The DO's `extendLink`: `linkCaller`, the input again, then the row in one synchronous run. Unknown, revoked or
      expired: `not_found`. `from` against the row and the 366-day bound: `invalid` with `field` and `reason`, which
      the Worker passes on as 400. Then the new end in the row, in each link socket's attachment (`until`), and a
      `recheck` fan-out to the edges.
    - The link token holds no end (4.2), and no Worker route checks an end before the DO. So the URL stays, and the
      person's open tabs and chat cards keep working past the old end.
    - `apps/shell/src/paths.ts`: `LinksOp` gains the extend (a type; no UI calls it yet). Item 64 moves `LinksOp` to
      `apps/shell/src/share/links.ts`, and the panel sends it.

    **The guards and the tests that pin them** (`owner-links.test.ts`, `artifact.test.ts`):
    - Access only (401 without it), the fetch metadata and `Origin`, the framing: the tests of decision 120 run for
      every POST before the op is read.
    - The body: the keys, the link id, `expires_in` absent or out of the set (`1e400` too), and `from`: 400, no DO.
    - A non-member of the card in the path: the plain 404, one DO request, no slot. A full slot: 429.
    - Unknown, revoked and expired: one 404 JSON, the same bytes, and the rows stay ended (never revived). The trash:
      410 for a working and an unknown id.
    - The DO: an owner token and a `vm` session get `not_found`; a stranger `not_found`; a link `forbidden`; NaN,
      Infinity, a fraction, a negative, `MAX_SAFE_INTEGER` and a string are a bare `invalid`.
    - Sockets: open past the old end (after an eviction too), `bye revoked` at the new end; no end keeps a socket
      open; an added end closes it. `data.json` works after the old end. A follow socket through the link closes
      with 4001, and A then vouches with the new end.

    **Checks with the example config:** core 1,098 tests in 47 files (1,090 before) and shell 657 tests in 34 files
    pass; typecheck and build pass. `rt.js` 43,634 B and the viewer 57,802 B do not change. tools/list does not
    change.

    **Not in this item.** The sheet itself (its UI and strings). An extend has no request id: a retry after a lost
    answer adds the time twice, so the panel sends one extend at a time and redraws from the answer.

64. **The share panel (decision 123; 9.14 items 5 and 9, 9.15, 9.16, 11; MODULES 23, 25, 26; DEV 2).** 2026-12-24.
    The owner's round-3 choices: А «Спершу створити», В «Ланцюжок», В «Кільце» with Г «Аркуш», А «Слово», А
    «Недавні імена», А «× і дотик поза», А QR «Так, за кнопкою» and Б «Графіт». The panel uses the link request of
    decisions 120 and 122.

    **What changed.**
    - The trigger in `shell.js` (`share/trigger.ts`), and the panel in the lazy `share.<hash>.js` and
      `share.<hash>.css`, with its words in 15 files `s-<code>.<hash>.json` (9.16 items 1 to 4).
    - The views (9.16 item 6): the form first with the recent names, Link ready with the QR code behind a button, the
      list with rings and the revoke confirm, the details sheet with Extend.
    - One link client, `apps/shell/src/share/links.ts` (9.16 item 5). It replaces `linksInit`, `ownerLinks` and their
      types in `apps/shell/src/paths.ts`. The panel, the probe and core's route test use it. The list reads `links`,
      `working`, `working_max` and `ended`; a create sends each field by itself; an extend sends a step or `null`,
      `from: "now"` only with a step, and never again by itself.
    - A 400 `from` (a stale row), and a 404 of an extend or a revoke, load the list again; the details follow it.
    - The details' buttons stack when their words do not fit (uk). "Link copied" sits 8 px above the details' top
      edge while they are open: in the first build it covered their dates.
    - The details' time left starts with a capital in every language (`capital`, by the locale's rules). The uk
      label of the expiry chips is «Термін» (was «Діє»). The worst words of the other files are fixed: one register
      in Romanian and Turkish, and «Gültigkeit», «Újra {time} múlva», «Link wordt gemaakt…», «Chwilowo
      niedostępne» and others.
    - No trigger over the end screens (`html[data-state]` `link`, `net` and `session`).
    - The merge with the release's final review (16 item 62): the status hook carries `member` to the share
      trigger's wrapper too. The history item of decision 122 is 63 now (it was 62 on its branch).
    - Its security review: the copy field shown when the clipboard refuses (`send.ts`) had the URL, token included,
      as its `aria-label`. Its name is "Link" now (`env.label`), with `spellcheck` off; the URL is in `.value` only,
      as in "Link ready" (9.16 item 6; `share.test.ts` checks that no attribute holds it).

    **Sizes** (9.16 item 8): `share.js` 43,871 B (16,611 B gzip), `share.css` 24,995 B, `s-uk` 2,454 B; `shell.js`
    61,211 B (21,692 B gzip), `shell.css` 16,488 B. The pins of `shell.js` rose to 62,000 B and 22,000 B gzip and of
    `shell.css` to 17,408 B when the share trigger met stage 2 (`sizes.test.ts` says why).

    **Checks** with the example config: configure, typecheck, test and build pass; core 1,100 tests in 47 files,
    shell 794 in 44 files.

    **The probe** (DEV 2): cases 36 (the trigger and the sheet) and 37 (the panel). With both old trees and the
    fixtures: 40 passed, 0 failed, 0 skipped (37 cases and the owner variants 18o, 21o and 23o).

    **Not in this item.** iOS Safari and Firefox (15). A drag to close the details. A native speaker's review of the
    panel's words.

65. **The back pill's corner check and `--kartka-top` (decision 121; 7.1, 9.12, 9.13 items 5, 10, 11 and 12;
    MODULES 24.6; DEV 2).** 2026-12-24. The owner chose А «Розумна» ("smart") of four mockups. It is an amendment
    of decision 121, with no new number. It was item 63 on its branch (`ui-pill`); items 63 and 64 came first
    with the merge of the share panel.

    **What changed.**
    - `packages/proto/src/bridge.ts`: `NavPortInfo.top`, `NAV_TOP_MAX`, `NAV_PROBE_PX_MAX`, `NavRect`,
      `NavProbeParams`, `NavBusyParams`; `nav.busy` in `NavGoMethods`; `NavPillNotifications` (`nav.probe`).
    - rt: `probeOf` and `onProbe` (`rt/bridge.ts`); `cornerBusy` (`rt/dom.ts`); `runtime.ts` sets `--kartka-top`
      first in its port handler and answers `nav.probe`.
    - The shell: `ShellDeps.top`, `Shell.probe(rect, done)` and the answer `nav.busy` (`app.ts`); `CHECKS`
      (`bridge.ts`); `PillAsk` and `DeckDeps.bar(label, ask?)` (`deck.ts`); `BACK_TOP` and the `wait` and `born`
      classes of `backBar` (`dom.ts`); `shell.css` hides `.back.wait` with no motion.
    - The guide: one line in the base's page runtime and one bullet in the `nav` topic. 16 other lines of the base
      say the same in fewer words, and no rule goes (7.1).

    **Sizes.** `rt.js` 43,634 B → 45,056 B (pin 43,700 B → 45,200 B). `shell.js` 60,673 B, 21,415 B gzip (pin
    60,000 B → 61,440 B; the gzip pin 21,504 B stays, 89 B left). `shell.css` 15,246 B (pin 15,360 B). The viewer
    58,639 B. The guide's base 6,142 B (cap 6,144 B), the `nav` topic 3,655 B (cap 3,531 B → 3,726 B).

    **What the page learns.** The page can lie; then it only opens or folds its own pill. It learns that it has a
    Back (`top`, and that a `nav.probe` comes) and the pill's size; the width follows the length of A's title, not
    its text. It saw part of this before: `hit`, and the fact that a `kartka:` link opened it.

    **Tests.** `apps/shell/test/dom/rt-pill.test.ts` (new): `cornerBusy` (a title, a wide heading, a button, an
    image, an empty corner, a hidden and a transparent element, the fallback with no `checkVisibility`, a header
    with `padding-top: var(--kartka-top, 0px)`, the grid), `probeOf`, `--kartka-top` before `nav.ready` (52 px, 0 px,
    bad values), `nav.probe` → `nav.busy`. `shell-chrome.test.ts`: busy is born folded and never opens by itself, a
    tap opens it, a tap goes back, the fold again 3 s later; free; no answer; an old answer. `shell-deck.test.ts`,
    "the corner check": `nav.top` in the port message, busy, free, no answer, one ask per show, a reload waits for
    `nav.ready`, a card that ends first, a bad `nav.busy`. `deck-units.test.ts`: the `nav.busy` check.
    `mcp-units.test.ts`: the guide's lines. `rt.test.ts` and `sizes.test.ts`: the pins.

    **The probe** (DEV 2), case 35. A free corner (a header with the room): open 136 px wide 1 ms after the ask,
    folded about 3,000 ms after it showed, `--kartka-top: 52px` set 3 ms before B's box showed (B shows at its
    `nav.ready`: the link has no row), no layout shift. A busy corner
    (B's rows): born folded, no change in 3 s, a tap opens it, folded about 3,000 ms later, a tap goes back. An
    empty corner with the new rt: open. The rectangle's place: a 20 px button at x 120 (under the open pill, out of
    the circle) gives folded; at x 160 (past the pill) and a title at y 48 give open. The old rt and the old-nav rt:
    folded about 1,003 ms after the ask. Shots at
    390 px, light and dark. The full run, with both old trees and the fixtures: 38 passed, 0 failed, 0 skipped.

    **Checks:** core 1,091 tests in 47 files and shell 705 in 36 files pass.

    **The merge with the share panel** (items 63 and 64). The probe's case 35 keeps its number; the share panel's
    cases are 36 and 37. `shell.js` 62,153 B (22,019 B gzip): the pins rose to 63,000 B and 22,400 B gzip
    (`sizes.test.ts` says why); `shell.css` 16,734 B (pin 17,408 B); `rt.js` 45,056 B; the viewer 58,639 B. At 320 px
    the open pill (a long title) ends at x 200 and the share trigger's box starts at x 272. Checks with the example config: configure,
    typecheck, test and build pass; core 1,101 tests in 47 files, shell 822 in 45 files. The probe, with both old
    trees and the fixtures: 40 passed, 0 failed, 0 skipped.
