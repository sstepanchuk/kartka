# B. Cloudflare platform research for a personal "artifacts" system

Research date: 2026-12-20. All web access used the Firecrawl CLI. The raw pages were kept locally and are not published. Every claim has a source. "Last updated" dates are the dates the docs pages showed on the day of research. Items marked **UNVERIFIED** or **INFERRED** are my reasoning or could not be confirmed in the docs as of 2026-12-20.

Decisions from the user that this report takes into account (relayed by the coordinator):
- Personal system with one owner. Zero Trust login gives full owner access.
- Share links come in three levels: **view**, **contribute own entries**, **edit**.
- MCP resource subscriptions are dropped.
- **Hard constraint: use as little of Cloudflare's quotas as possible.** See sections 3b and 3c.

---

## 0. TL;DR for the architecture

1. **Auth for `/mcp`, simplest option: Cloudflare Access with Managed OAuth.** Put it on a dedicated hostname such as `mcp.example.com`. Access becomes the OAuth authorization server, and the Worker only validates the `Cf-Access-Jwt-Assertion` header (or reads `ctx.access`). Allowlist `https://claude.ai/api/mcp/auth_callback` and allow localhost and loopback redirect URIs for Claude Code and Gemini CLI. Add a **Service Auth** policy with a service token for headless agents that send `CF-Access-Client-Id` and `CF-Access-Client-Secret`. The Worker needs no OAuth code. Sources: [managed-oauth], [mcp-portals], [service-tokens].
2. **Caveat: Access Managed OAuth uses Dynamic Client Registration (DCR).** I found no CIMD support documented for Access as an authorization server as of 2026-12-20. MCP `2026-07-28` deprecates DCR, with removal "after summer 2027" [mcp-v2]. In claude.ai, pick "Automatic registration (DCR)". The fallback is `@cloudflare/workers-oauth-provider` v1, which supports CIMD and DCR, with Access for SaaS (OIDC) as the upstream sign-in [wop-1x], [secure-mcp-servers].
3. **Split public and protected content by hostname, not by path.**
   - `mcp.` and admin hostnames: fully behind Access.
   - Share pages, their WebSocket and uploads: on a **separate registrable domain** with no Access app at all, for example `<slug>.example-usercontent.net`.
   - Why: the `CF_Authorization` cookie is domain-scoped and **HttpOnly is off by default** [auth-cookie]. Untrusted HTML must not run on the Access host.
   - Cost: a Worker route plus a proxied wildcard DNS record. Universal SSL covers `*.example-usercontent.net` for free [routes], [wildcard-dns], [universal-ssl-limits].
4. **WebSockets and Access:** an Access app with a *Worker destination*, including the one-click "Protect this Worker", answers every WebSocket upgrade with 403. Use hostname-based apps [workers-access], [docs-issue-31885].
5. **Quotas:** one Durable Object per artifact with the Hibernation API costs no duration while idle. Incoming WebSocket messages are billed 20:1. Outgoing messages are free [do-pricing].
   - Workers Free gives 100k requests/day and 10 ms CPU per request [workers-limits].
   - Durable Objects Free gives 100k requests/day, 13,000 GB-s/day and 100k rows written/day [do-pricing].
   - KV Free allows only 1,000 writes/day. Avoid KV [workers-pricing].
6. **Free plan:** the design should fit Workers Free for one owner plus a few other people. The limits that bind first are 10 ms CPU per request, 100k DO rows written/day and 5,000 Images transformations/month. Unknowns: whether 10 ms CPU applies to DO handlers, R2 without a payment method, and Managed OAuth on Zero Trust Free. See section 3a.
7. **User decisions reflected here:** three share-link levels (view / contribute-own-entries / edit) are enforced by the Worker and DO, not by Access; Zero Trust login = full owner access; MCP resource subscriptions dropped, so stateless MCP in a plain Worker is enough.
8. **"Cloudflare Artifacts" is not this product.** It is Git-compatible versioned storage (GA 2026-12-10) [artifacts-ga]. The closest first-party analog is **Cloudflare OS** (open source, Aug 2026, early access). It is a reference design, not a drop-in [cf-os-blog], [cf-os-repo].

---

## 1. Cloudflare Access + MCP servers (as of Dec 2026)

### 1.1 The options Cloudflare documents

| Option | What it is | Fit for a single owner using Claude Code + claude.ai + Gemini |
|---|---|---|
| **A. Access self-hosted app + Managed OAuth** | Access returns `401` + `WWW-Authenticate` to non-browser clients and acts as an OAuth 2.0 authorization server: RFC 8414/9728 discovery, DCR, PKCE S256, public clients. The origin receives the normal signed `Cf-Access-Jwt-Assertion` [managed-oauth], [authenticate-agents]. | **Simplest.** No OAuth code in the Worker. Works for any client that does MCP OAuth with DCR + RFC 8707. |
| **A'. Same app with an MCP server application** | The same Managed OAuth applies to "MCP server applications". The doc says: "The MCP server must validate the Access JWT sent in the `Cf-Access-Jwt-Assertion` header" [managed-oauth]. | Equivalent to A, and adds MCP-specific dashboard entries. |
| **B. workers-oauth-provider v1 + Access for SaaS (OIDC)** | Your Worker is the OAuth authorization server, with CIMD, DCR, consent page and scopes. It signs the user in upstream through an Access for SaaS OIDC app, using client ID/secret and the `/cdn-cgi/access/sso/oidc/<CLIENT_ID>/{authorization,token,jwks}` endpoints [secure-mcp-servers], [mcp-authorization], [wop-1x]. | More code and a KV namespace for grants (`OAUTH_KV`) [mcp-authorization]. Gives you CIMD, scopes and your own consent page. |
| **C. MCP server portal** | Single endpoint that aggregates many MCP servers. GA 2026-09-24. Managed OAuth is on by default. Supports service tokens, Code Mode and logging [mcp-portals-ga], [managed-oauth-changelog]. | Overkill for one server. A service token through a portal needs Service Auth policies on both the portal and the server, plus `on_behalf: false` [mcp-portals]. |

### 1.2 Managed OAuth details that matter

- **Enabling it:** set **Advanced settings → Managed OAuth** on the app, or `oauth_configuration.enabled: true` through the API. It is opt-in for self-hosted apps and on by default for new portals [managed-oauth], [managed-oauth-changelog] (changelog 2026-03-20).
- **Settings:**
  - Allow localhost clients
  - Allow loopback clients
  - **Allowed redirect URIs**: wildcard `/*` is allowed for http(s); custom schemes must match exactly
  - Grant session duration (refresh token)
  - Access token lifetime: default 15 min; recommended 5–15 min with a 1–2 week grant session [managed-oauth]
- **Client requirement:** the client must support **RFC 8707** resource indicators [managed-oauth].
- **Discovery and registration:**
  - Metadata is served at `https://<app-domain>/.well-known/oauth-authorization-server`.
  - The protected-resource metadata pointer is `/.well-known/cloudflare-access-protected-resource/`.
  - The authorization server metadata lists `registration_endpoint` (DCR), `token_endpoint_auth_methods_supported` including `none`, and `S256` [managed-oauth], [authenticate-agents].
  - **I found no CIMD support for Access as an authorization server.** Every CIMD mention in the Access docs is about portals registering *to upstream* servers [mcp-portals].
- **Tokens are opaque** (`oauth:…`). Access resolves them and forwards a signed JWT assertion to the origin, so "your origin sees no difference" [managed-oauth].
- **Device flow:** the RFC 8628 device authorization grant is available for self-hosted and MCP server apps (2026-12-18), but not for portals or Access for SaaS [managed-oauth], [device-flow-changelog].
- **Conflict with your own OAuth:** do not enable Managed OAuth if you run your own OAuth server behind the app, because it replaces the app's 401 behaviour [managed-oauth].
- **claude.ai:** add `https://claude.ai/api/mcp/auth_callback` to **Allowed redirect URIs**. Claude connects "from Anthropic's cloud infrastructure… does not pass through the Cloudflare One Client", so the owner policy must be **identity-based**, not device posture or WARP [mcp-portals]. In claude.ai, choose "OAuth" then "Automatic registration (DCR)". The connector UI offers "Claude's OAuth client (CIMD)", "Automatic registration (DCR)" or "Your own OAuth client" [claude-connectors]. That claim comes from the companion research capture `research/connectors-auth.json`; I did not re-fetch it.
- **Gemini CLI:** supports `headers` in config and automatic OAuth discovery with DCR. Its callback is `http://localhost:<random-port>/oauth/callback`, so turn on "Allow localhost clients". It validates RFC 9207 `iss` when present [gemini-cli-mcp] (updated 2026-12-17).
  - **UNVERIFIED:** whether Access's `issuer` value passes Gemini's check. The doc example shows `"issuer": "<team>.cloudflareaccess.com"` without a scheme [authenticate-agents].
  - **UNVERIFIED:** how the Gemini app (web) connects to remote MCP. Not researched.
- **DCR deprecation:** MCP `2026-07-28` prefers pre-registered clients, then CIMD, with DCR as fallback. "DCR is deprecated for new implementations and is slated for removal after summer 2027" [mcp-v2]. Path A depends on Access adding CIMD before clients drop DCR. **UNVERIFIED** when either will happen.

### 1.3 Service tokens for MCP clients that send static headers

- **Headers:** `CF-Access-Client-Id` and `CF-Access-Client-Secret`. They need a **Service Auth** policy action; Allow policies do not match service tokens [service-tokens], [policies].
- **Single-header mode:** the app setting `"read_service_tokens_from_header": "Authorization"` accepts `Authorization: {"cf-access-client-id": "...", "cf-access-client-secret": "..."}`. This is for clients that can send only one header [service-tokens].
- **Strict service token authentication** (changelog 2026-10-02):
  - Failures always return 401/403, never 302.
  - Only Service Auth policies authorize the request.
  - No `CF_Authorization` cookie is returned.
  - It is on by default, and cannot be turned off, for Zero Trust orgs created on or after 2026-10-05 [strict-st].
- **Lifecycle:**
  - Default duration is 8760h (1 year); `forever` is allowed.
  - New secrets use the `cfast_…` format (since 2026-08-26).
  - Rotation supports a grace period.
  - Optional automatic cleanup of tokens inactive for 30–365 days (2026-09-22). Set an expiration alert [service-tokens], [inactive-st].
  - The account limit is now 1,000 tokens (2026-12-18) [zt-account-limits].
- **Claude Code / Gemini CLI:** Claude Code can send static headers (per the task brief), and Gemini CLI supports `headers` [gemini-cli-mcp], so a service token works for both.
- **claude.ai:** **UNCERTAIN.** The connector UI's "Custom header" requires an *approved* header name, and "Add extra header" exists [claude-connectors]. Whether `CF-Access-Client-*` is approved is unknown. The single-`Authorization` JSON form might work with "Authorization (no prefix)", but I have not tested it. Combining it with Managed OAuth on the same app (both use `Authorization`) is also **UNVERIFIED**.
- **What the Worker sees with a service token:** the JWT has `common_name` = Client ID and `sub` = `""` [app-token]. The Worker must accept **two JWT shapes**: user (email, `sub`) and service token (`common_name`).
- **Seats:** service tokens do not consume Zero Trust seats; only users who authenticate do [seats].

### 1.4 Validating `Cf-Access-Jwt-Assertion` in a Worker

- **JWKS:** `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, RS256.
  - Keys rotate every 6 weeks, and old keys stay valid for 7 days.
  - Match `kid` against the key set; do not hard-code keys or use `public_cert` [validate-jwt] (updated 2026-11-17).
- **Checks:**
  - `iss` must equal `https://<team>.cloudflareaccess.com`.
  - `aud` must equal the app's **AUD tag** (Access app → Additional settings). The AUD tag changes only if the app is deleted and recreated.
  - Validate the header, not the cookie [validate-jwt].
- **Code:** the official Workers example uses `jose` `createRemoteJWKSet(new URL(TEAM_DOMAIN + "/cdn-cgi/access/certs"))` plus `jwtVerify(token, JWKS, { issuer, audience })` [validate-jwt].
- **Shortcut: `ctx.access`.**
  - When Access fronts the Worker, `ctx.access` is set and `await ctx.access.getIdentity()` returns the identity without JWT parsing. `ctx.access` is undefined when Access did not authenticate the request [workers-access].
  - Limits: it does **not** propagate through Service Bindings or RPC. It is **not passed through the Static Assets router**; this also affects Vite-plugin frameworks that add `assets` [workers-access].
  - Local dev: `access.dev.{aud, identity}` in wrangler config [workers-access].
- **Full identity:** `/cdn-cgi/access/get-identity` returns the full identity, such as groups [app-token].
- **Exposure outside Access:**
  - Hostname-based Access protects only that hostname. Protecting the Worker itself protects every route, `workers.dev` and previews [workers-access].
  - With hostname-based Access, **disable `workers.dev` and preview URLs, or reject any request without a valid JWT**. **INFERRED** from the doc's scope description.

### 1.5 Recommendation for this owner

1. Use **Option A**: an Access self-hosted (or MCP server) app on `mcp.<owner-domain>` covering the **whole hostname**.
   - Managed OAuth on, with `claude.ai` callback, localhost and loopback allowed.
   - Policy 1: Allow, Include emails = owner, any IdP/OTP/passkey.
   - Policy 2: Service Auth, Include service token "agents".
2. The Worker checks `ctx.access` or verifies the JWT `aud`, and treats both JWT shapes as the owner.
3. Keep **Option B** as the documented fallback if claude.ai or Gemini stops doing DCR, or if Access OAuth misbehaves.
   - Quota note: Option B stores grants and tokens in KV (`OAUTH_KV`) [mcp-authorization], and Workers Free allows only 1,000 KV writes/day [workers-pricing]. With one owner and a few clients, the refresh traffic should stay far below that. **INFERRED**; it still counts against the quota-minimizing goal.
4. Do not use a portal; there is only one server.
5. Use stateless MCP `2026-07-28` in a plain Worker. `McpAgent` and its Durable Object are no longer needed for the protocol, and the Agents SDK has supported the stateless MCP spec since 2026-07-27 [mcp-v2]. Dropping resource subscriptions makes stateless MCP sufficient.

---

## 2. Mixing protected and public paths

### 2.1 Mechanisms

- **Path precedence:** the more specific app path wins, and nothing is inherited from the parent.
  - Wildcards work per label or segment; `example.com/alpha/*` does not cover `example.com/alpha`.
  - **Query strings, ports and `#` are not supported in app paths.** A `?k=token` is invisible to Access and must be handled by the Worker [app-paths] (updated 2026-12-09).
- **Public path override** (new, 2026-12-09):
  - Set under app → Destinations → *Manage public paths*, for example `/a/*`.
  - Matching requests skip Access authentication and all policies, "even if a catch-all Access application would otherwise match".
  - Patterns are exact or `/prefix/*`, with no implicit trailing slash [self-hosted-public-app], [public-path-changelog].
- **Bypass policy:**
  - No Access enforcement, and **no logging**. Identity selectors are not allowed.
  - Bypass and Service Auth policies are evaluated *before* Allow and Block [policies].
- **Allow + Include "Everyone"** still requires login, by any identity including any OTP email. The docs list it as a misconfiguration, not a way to make paths public [policies].
- **Service Auth** enforces policy and logging without IdP login. Cloudflare suggests it instead of Bypass when you want logs [policies].
- **Precedence across rule types for Workers:**
  1. Hostname/path app
  2. Worker-level app
  3. Account-level "Protect all Workers" [workers-access]

### 2.2 WebSockets through Access

- **Worker-destination Access apps** return `403` to WebSocket upgrades, authenticated or not. Use a **hostname-based** self-hosted app instead [workers-access], [docs-issue-31885] (issue opened 2026-07-04).
- **Hostname-based apps** proxy WebSocket upgrades after the usual 302-to-login and cookie flow [docs-issue-31885].
- **Changing an app to a public destination:** convert it in place. Recreating the app mints a new `aud` and breaks JWT checks [docs-issue-31885].
- **NOT FOUND in docs:**
  - What happens to an open WebSocket when the Access session expires.
  - How WebSocket upgrades behave under public path overrides.
- **Runtime updates:** they give connections up to 20 minutes to drain. Clients must reconnect [workers-limits].

### 2.3 Cleanest layout (recommendation)

- **Do not mix on one hostname.**
  - The docs do not say whether Managed OAuth discovery (`/.well-known/...` on the app hostname) works on an app scoped to a path like `/mcp` (not found as of 2026-12-20).
  - The `CF_Authorization` cookie is domain-scoped with HttpOnly off by default [auth-cookie]. Untrusted artifact HTML on the same host could read it.
- **Proposed layout:**
  - `mcp.owner.tld` and `admin.owner.tld`: Access hostname apps.
  - `*.owner-usercontent.tld`: **no** Access app. The Worker enforces share tokens.
  - Every request on the public domain carries no Access JWT, so authorization there belongs entirely to the Worker. **INFERRED** from [policies], [self-hosted-public-app].
- **Owner editing on the public domain:** the Access cookie for `admin.` is not sent to `*.usercontent.tld`.
  - Have the admin host mint a short-lived signed edit token and redirect with it.
  - Or let the owner use an edit-level share link.
  - **Design suggestion, not a Cloudflare feature.**
- **Share-link levels** (view / contribute-own / edit):
  - The Worker maps the token to a role.
  - The Durable Object stores the role per socket with `serializeAttachment`. The limit is 16 KiB per socket, and it survives hibernation [do-websockets].
  - "Contribute own entries" needs a per-visitor id. Issue a random contributor id on first visit and store it client-side on the usercontent origin. **Design suggestion.**

---

## 3. Platform limits and costs

### 3.1 Durable Objects (SQLite backend)

- **Storage limits:**
  - **10 GB** per object on Paid, **1 GB** on Free.
  - Unlimited per account on Paid, 5 GB on Free.
  - Key+value ≤ 8 MB.
  - Row, string or BLOB ≤ 8 MB.
  - SQL statement ≤ 100 KB; ≤ 100 bound parameters; 100 columns per table [do-limits] (updated 2026-11-13).
- **Throughput:** soft limit of **~1,000 requests/s per object**. Single-threaded; scale horizontally [do-limits].
- **Execution limits:**
  - CPU 30 s by default per request, WebSocket message or alarm; configurable up to 5 min (`limits.cpu_ms`).
  - Alarm handler wall time 15 min.
  - Received WebSocket messages ≤ **32 MiB** [do-limits].
- **Hibernation API:**
  - `ctx.acceptWebSocket(ws)` lets the object leave memory while clients stay connected.
  - Use `serializeAttachment` (≤ 16,384 bytes) to keep per-connection state.
  - `setWebSocketAutoResponse` handles ping/pong without waking the object.
  - `setTimeout`, `setInterval`, alarms and incoming requests keep the object awake.
  - Outgoing WebSockets do not hibernate [do-websockets].
- **Alarms:**
  - One alarm per object at a time.
  - At-least-once delivery, with up to 6 retries using exponential backoff from 2 s.
  - Each `setAlarm()` is billed as 1 row written [do-alarms], [do-pricing].

### 3.2 Workers request body (uploads) and R2

- **Incoming body size** depends on the **zone plan**: Free and Pro 100 MB, Business 200 MB, Enterprise up to 5 GB. URL ≤ 16 KB; headers ≤ 128 KB [workers-limits] (updated 2026-12-17).
- **R2 `put()` with a stream:** the stream needs a known length, such as a request body with `Content-Length` or a `FixedLengthStream` [r2-workers-api].
- **Single-part upload:** ≤ 5 GiB; multipart parts ≤ 10,000. Max 1 write/s to the same key [r2-limits].
- **Presigned URLs:**
  - They cannot be generated by the R2 binding. Use `aws4fetch` or the AWS SDK.
  - Valid for 1 s – 7 days. Methods GET, HEAD, PUT, DELETE (no POST forms).
  - They work **only on `<ACCOUNT_ID>.r2.cloudflarestorage.com`, not custom domains**.
  - Sign `Content-Type` (`allHeaders: true` in aws4fetch) [r2-presigned].
- **CORS for presigned uploads:** browser uploads need a bucket CORS rule with AllowedMethods and AllowedHeaders. Expired-URL 403s carry no CORS headers [r2-cors].
- **Recommendation for photos from phones:** upload through the Worker. It is within 100 MB and keeps one origin, so no CORS is needed. Presigned PUT only adds value for very large files.

### 3.3 Images (thumbnails and resizing)

- **Images binding** (`env.IMAGES.input(bytes).transform({...}).output({format})`): input up to **20 MB** from R2, a request body or a fetch result [images-binding].
- **Billing:** per **unique transformation per calendar month**. `format` and `quality` do not create new uniques. `.info()` is free [images-pricing], [images-binding].
- **Free plan:** 5,000 unique transformations/month. New ones beyond that return error `9422`, with no charge.
- **Paid:** $0.50 per 1,000 after the first 5,000 [images-pricing] (updated 2026-12-08).

### 3.4 Index of artifacts: KV vs D1 vs Durable Objects

- **KV:** eventually consistent, with changes taking up to 60 s or more to appear elsewhere. About 1 write/s per key. Free allows only **1,000 writes/day** [kv-how], [storage-options], [workers-pricing].
- **D1:**
  - 10 GB per database on Paid, 500 MB on Free.
  - Row ≤ 2 MB.
  - Free: 5M rows read and 100k rows written per day [d1-limits], [workers-pricing].
- **Durable Object:** a single "registry" object with SQLite is strongly consistent and transactional [storage-options]. It counts against the same DO quotas as the artifacts.
- **Recommendation:**
  - Keep the index in **one registry DO**, or in D1 if you want ad-hoc SQL from the dashboard.
  - **Avoid KV** for anything written per action.

### 3.5 Pricing, Workers Paid ($5/month minimum)

- **Workers Standard:**
  - 10M requests/month, then +$0.30/M.
  - 30M CPU-ms, then +$0.02/M CPU-ms.
  - Duration is not billed. No egress charge.
  - A WebSocket upgrade = 1 request; messages routed through a Worker are not requests.
  - Static-asset requests are free [workers-pricing] (updated 2026-12-08).
- **Durable Objects:** see section 3a.
- **R2 Standard:**
  - **$0.0185/GB-month** for subscriptions started on or after 2027-01-01.
  - Existing pay-as-you-go subscriptions keep $0.015 until **2027-03-15**.
  - Class A $4.50/M, Class B $0.36/M. **Egress free** [r2-pricing] (updated 2026-12-15).

## 3a. Exact Free vs Paid limits and billing units (as of 2026-12-20)

| Product / unit | Workers **Free** | Workers **Paid** | Source |
|---|---|---|---|
| Worker requests | **100,000/day** | 10M/month incl., +$0.30/M | [workers-limits], [workers-pricing] |
| Worker CPU | **10 ms per invocation** | 30M CPU-ms/month incl., +$0.02/M; max 5 min/invocation (default 30 s) | [workers-limits], [workers-pricing] |
| Subrequests | 50/request | 10,000/request | [workers-limits] |
| Cron Triggers | 5 per account | 1,000 per account | [workers-limits] |
| Static-asset requests | free, unlimited (but `run_worker_first` paths invoke the Worker; on Free over limit → 429) | free, unlimited | [assets-billing] |
| WebSocket in Workers | the upgrade = 1 request; messages through a Worker are not counted | same | [workers-pricing] |
| **DO availability** | SQLite-backed only | SQLite (KV backend only for legacy namespaces) | [do-pricing] |
| DO requests | **100,000/day**. HTTP, each RPC session, WebSocket messages and alarm invocations all count | 1M/month incl., +$0.15/M | [do-pricing] |
| DO incoming WebSocket messages | billed **20:1** (100 messages = 5 requests). Outgoing messages and protocol pings are free | same | [do-pricing] |
| DO duration | **13,000 GB-s/day** | 400,000 GB-s/month incl., +$12.50/M GB-s | [do-pricing] |
| Duration rules | wall-clock while active and **not eligible for hibernation**. Idle + hibernation-eligible = **not billed**, even before eviction. `accept()` (non-hibernation) bills the **whole connection time**. Billed at 128 MB per object regardless of use. Auto-responses are not charged | same | [do-pricing] |
| DO rows read | **5M/day** | 25B/month incl., +$0.001/M | [do-pricing] |
| DO rows written | **100,000/day**. Deletes count; each `setAlarm()` = 1 row; KV-style `put`/`get` on SQLite = rows | 50M/month incl., +$1.00/M | [do-pricing] |
| DO stored data | **5 GB total**, **1 GB per object** | 5 GB-month incl., +$0.20/GB-month; 10 GB per object | [do-pricing], [do-limits] |
| DO classes | 100 | 500 | [do-limits] |
| Free-plan overage | operations fail with an error; reset daily at 00:00 UTC | billed | [do-pricing] |
| KV reads / writes / deletes / lists | 100k / **1,000** / 1,000 / 1,000 per day; 1 GB | 10M / 1M / 1M / 1M per month; +$0.50/M reads, +$5/M writes; 1 GB +$0.50/GB-month | [workers-pricing] |
| D1 | 5M rows read/day, 100k rows written/day, 5 GB total, 500 MB per DB, 10 DBs | 25B read / 50M written per month incl., 5 GB incl. +$0.75/GB-month; 10 GB per DB | [workers-pricing], [d1-limits] |
| R2 (free tier, any plan) | 10 GB-month storage, **1M Class A**, **10M Class B** per month; egress free; Standard storage class only | $0.0185/GB-month (see dates above), A $4.50/M, B $0.36/M | [r2-pricing] |
| Images transformations | **5,000 unique/month**; over that, new ones fail (9422), no charge | first 5,000 incl., +$0.50/1,000 unique | [images-pricing] |
| Access / Zero Trust | **Free plan: $0**. The plans page describes it as "Best for teams under 50 users"; that is plan-page wording, not a documented hard seat cap. A seat is used by each user who authenticates and is held until removed. Service tokens use no seat. 500 apps, 1,000 service tokens | Pay-as-you-go $7/user/month | [zt-plans], [seats], [zt-account-limits] |
| Managed OAuth / MCP portals on the ZT Free plan | **UNVERIFIED.** The plans page lists Access controls as "Included" on Free; Managed OAuth is not listed separately | | [zt-plans] |

Quota arithmetic (**INFERRED** from the units above):
- Free DO duration of 13,000 GB-s/day ÷ 0.128 GB ≈ **101,500 object-seconds/day (~28 h)** of *active, non-hibernatable* time.
- With hibernating WebSockets, idle open tabs cost ~0 duration. Only message handling counts.

CPU on Free:
- The Worker gets 10 ms CPU per HTTP request and per Cron Trigger on Free. The average Worker uses ~2.2 ms; "authentication… typically 10–20 ms". Isolates have "some built-in flexibility" for occasional overruns, and errors return 1102 [workers-limits].
- **UNVERIFIED:** whether 10 ms also applies to DO invocations. The DO limits table says "30 seconds (default)" with a footnote I could not capture, and the FAQ says DOs have "the same per invocation CPU limits as any Workers" [do-limits].
- RS256 JWT verification via WebCrypto and cached JWKS should fit in 10 ms. **INFERRED**, not measured.

**Free-plan verdict (INFERRED):**
- For one owner and a handful of other users, the design fits **Workers Free** on request, DO and storage quotas, by orders of magnitude. For example, 100k Worker requests/day, 100k DO requests/day and 100k DO rows written/day versus an expected few hundred to a few thousand per day.
- The limits that bind first are:
  1. **10 ms CPU per request.** Watch MCP handlers that parse or serialize large HTML.
  2. **DO rows written/day.** Watch chatty edit sync.
  3. **5,000 Images transformations/month.** Avoid them with client-side resizing.
- Open unknowns for running entirely on Free:
  - Whether the 10 ms CPU limit applies to DO handlers.
  - Whether R2 can be enabled without a payment method (not checked).
  - Whether Access Managed OAuth is available on the Zero Trust Free plan (not listed separately; Access controls are "Included" on Free [zt-plans]).
- Workers Paid ($5/month) removes the CPU concern. It raises limits to monthly allowances and adds spending limits [workers-pricing], [do-pricing].

## 3b. Quota-minimizing patterns for this app

Patterns are grouped by which quota binds first for a small personal deployment: Durable Object rows, requests and duration (A), then Worker CPU and requests (B), then R2, Images and caching (C). Each shows what it saves and its source.

**A. DO duration, rows and requests (bind first)**

1. **Hibernation API everywhere.**
   - Use `ctx.acceptWebSocket`, never `accept()`.
   - Do not use `setTimeout` or `setInterval` in the DO.
   - Use `setWebSocketAutoResponse` for heartbeats.
   - Keep the share role (view / contribute / edit) and the contributor id in `serializeAttachment` (≤16 KiB).
   - Saves: almost all duration, because idle open tabs cost 0 GB-s [do-websockets], [do-pricing].
2. **Batch client writes.**
   - Debounce or coalesce edits client-side (for example 300–1000 ms) into one message.
   - In the DO, write one row per changed entity inside one transaction.
   - Avoid per-keystroke rows and per-message `setAlarm`, since each alarm = 1 row written.
   - Saves: rows written (Free 100k/day) and DO requests (incoming WS messages billed 20:1) [do-pricing].
3. **Touch the DO only for live data.**
   - Page load = HTML (not from the DO) plus one WebSocket upgrade. That is 1 Worker request + 1 DO request.
   - Push the initial data snapshot as the first server→client message; outgoing messages are free.
   - Do not add a separate HTTP `GET /data` [do-pricing], [workers-pricing].
4. **Use RPC sessions wisely.**
   - Each stub method call = 1 billed DO request.
   - MCP tools that read several things from one artifact should call one RPC method that returns everything, or chain calls on a returned `RpcTarget`, which bills as one session [do-pricing].
5. **Lazy maintenance instead of timers.**
   - Expire share links and clean up when they are next used.
   - If scheduling is unavoidable, set one DO alarm only when work exists. It costs 1 row per `setAlarm` plus 1 DO request per run, with at-least-once delivery.
   - Cron Triggers cost a Worker request per run and are limited to 5 on Free [do-alarms], [do-pricing], [workers-limits].

**B. Worker CPU and requests**

6. **Stateless MCP in a plain Worker.**
   - MCP `2026-07-28` needs no session DO.
   - A tool call = 1 Worker request, plus 1 DO request only if it touches artifact data.
   - Dropping resource subscriptions removes long-lived streams [mcp-v2].
7. **Cheap auth checks.**
   - Prefer `ctx.access` where available. It is unavailable behind Static Assets.
   - Otherwise create the `jose` JWKS set in global scope so isolates reuse it.
   - Keeps CPU inside 10 ms and avoids extra subrequests (50/request on Free) [workers-access], [validate-jwt], [workers-limits].
8. **Fail fast on the public hostname.**
   - Unknown slug or bad share token → 404 before touching R2 or a DO.
   - Let Access stop unauthenticated traffic to `mcp.` and `admin.` before the Worker runs. **INFERRED** that requests blocked by Access are not billed as Worker requests.
9. **Hostname dispatch and closed side doors.**
   - The same Worker serves the public usercontent domain (no Access) and the Access-protected `mcp.` and `admin.` hosts.
   - Dispatch on `Host`. On the MCP and admin handlers, **fail closed** unless a valid Access JWT for *that app's* `aud` is present. A request for `/mcp` arriving via the usercontent host must be rejected.
   - Disable `workers.dev` and preview URLs [workers-access], [validate-jwt]. **Design requirement INFERRED** from hostname-scoped Access.

**C. R2, Images and caching (bind last)**

10. **Thumbnails without Images quota.**
    - Resize in the browser (canvas) before upload, and upload the full image plus the thumbnail. This uses 0 Images transformations.
    - If you use the Images binding, transform **once at upload** and store the result in R2. Uniques are counted per calendar month, so on-the-fly transforms are counted again each month [images-pricing].
11. **Uploads straight through the Worker** (≤100 MB on a Free or Pro zone).
    - 1 Worker request + 1 R2 Class A per file.
    - A presigned PUT also costs a Worker request to mint the URL, plus CORS setup, so it saves nothing at this scale [workers-limits], [r2-presigned], [r2-cors].
12. **Serve published HTML and assets from R2 with immutable, content-hashed keys and long `Cache-Control`.** Optionally wrap with the Cache API.
    - The Cache API doc says "Workers deployed to **custom domains** have access to functional `cache` operations". It is **silent on route-attached Workers**, which is the wildcard-subdomain layout in section 5. **UNVERIFIED** there; test it before relying on it.
    - The cache is per data center and `cache.put` is not tiered.
    - A cache hit still costs 1 Worker request, but no R2 Class B and no DO request [cache-api], [r2-pricing].
    - "Workers Caching" bills each cached hit as a request [workers-pricing].
    - Alternative that skips the Worker for images: an R2 bucket on a custom domain. Images become public by unguessable URL; HMAC-signed URLs need WAF on the Pro plan [r2-presigned], [r2-limits].
13. **No KV for anything that changes.** Free allows only 1,000 writes/day. Keep the artifact index in a registry DO or D1 [workers-pricing].
14. **Spend safety on Paid.** Set Workers and DO spending limits and email alerts [workers-pricing], [do-pricing].

---

## 4. Is there a Cloudflare product named "Artifacts", or a first-party "publish pages from agents" template?

- **Cloudflare Artifacts** is a different thing with the same name.
  - "Versioned storage that speaks Git": repositories created by API, import, fork, a Workers binding, REST and Git protocol [artifacts-docs] (updated 2026-12-17).
  - Open beta 2026-10-01; **GA on 2026-12-10, including Workers Free**.
  - Free: 100 MB total, up to 32 MB per repo. Paid: first 1 GB, then +$0.50/GB-month, plus operation fees [artifacts-ga].
  - The SDK and a React repo-browser component shipped 2026-12-17 [artifacts-sdk].
  - Relevance: **optional**. It could store the version history of each published HTML page (commits, diffs). It does not host pages or sync data, and it would add a second quota to watch.
- **Cloudflare OS** is the closest first-party analog.
  - Open-sourced 2026-08-05 during Agents Week [cf-os-blog], [agents-week-aug-2026].
  - "Each 'file' can be its own application": the agent writes client and server code. The server runs as a **Dynamic Worker** instantiated as a **Durable Object Facet**, with its own SQLite. The client runs in a **sandboxed frame** and talks over **Cap'n Web** RPC.
  - Apps are private by default and can be shared for real-time collaboration, or as "blueprints".
  - Access gates entry [cf-os-blog].
  - Apache-2.0. The README warns of "heavy development… early access" (Aug 2026 release) [cf-os-repo].
  - Relevance: **a reference design, not a drop-in.**
    - It is an organization workspace with its own agent.
    - It is not built as an MCP publish target for external clients such as Claude Code and claude.ai.
    - It runs untrusted server code, which this design does not need.
    - The sandboxed client frame, per-app DO state and capability-scoped sharing patterns are worth copying.
- **No first-party template for "agent publishes HTML via MCP + share link" was found** (as of 2026-12-20).
  - Search surfaced only community projects, for example "protocontent" (https://github.com/jaronheard/protocontent). I did not review it.
  - The Cloudflare templates found were generic remote MCP servers, such as `cloudflare/ai/demos/remote-mcp-cf-access` [secure-mcp-servers].

---

## 5. Serving untrusted HTML on a separate hostname from the same Worker

- **Custom Domains:**
  - Exact hostname only, with **no wildcard** support.
  - Cloudflare creates the DNS record and an Advanced certificate automatically, which also covers multi-level hostnames.
  - Limit of 100 Custom Domains per zone [custom-domains], [workers-limits].
- **Routes:**
  - Patterns like `*.example.com/*` match subdomains only, and the most specific pattern wins.
  - They need a proxied DNS record; a **proxied wildcard `*` record is allowed on all plans**.
  - Limit of 1,000 routes per zone [routes], [wildcard-dns], [workers-limits].
- **TLS:**
  - **Universal SSL** (free) covers the apex and **first-level** subdomains only [universal-ssl-limits].
  - `<slug>.usercontent.tld` on its own zone is covered for free.
  - `<slug>.u.owner.tld` (second level) needs **Advanced Certificate Manager**, **$10/month per zone** [plans]. Use an advanced cert `*.u.owner.tld` (wildcards cover one level; up to 50 SANs) or **Total TLS**, which issues per-hostname certs (90-day) for proxied hostnames and needs ACM and a full DNS setup [acm], [total-tls].
  - Custom Domains get their own certificate without ACM, but cannot wildcard [custom-domains].
- **Recommendation:**
  - Register a **separate registrable domain** for user content. Add it as a zone, with a proxied `*` record and the route `*.usercontent.tld/*` → the same Worker. No ACM is needed.
  - Per-artifact subdomains give each artifact its own browser origin, so storage and service workers are not shared, and keep content off the owner's site. **Reasoning, standard web-origin model.**
  - Isolation matters because of the Access cookie behaviour in [auth-cookie].
  - Costs: domain registration (not researched) plus $0 on Cloudflare for DNS and Universal SSL.

---

## 6. Open questions and uncertainties

- Access Managed OAuth: no CIMD support found. Timing of the DCR deprecation in claude.ai and Gemini is unknown [mcp-v2].
- Managed OAuth on a path-scoped app, and its interaction with public path overrides: not documented. This is why the layout above avoids it.
- claude.ai sending `CF-Access-Client-*` headers, or the single-`Authorization` JSON form: unverified (header-name approval).
- claude.ai CIMD fetch issue #650 (opened 2026-07-20, still open) reports that `https://claude.ai/oauth/mcp-oauth-client-metadata` returned a Cloudflare challenge to datacenter fetchers. It matters only for Option B with CIMD; DCR is the fallback [cimd-issue].
- WebSocket behaviour when an Access session expires mid-connection: not found.
- Whether the Free 10 ms CPU limit applies to DO invocations: ambiguous [do-limits].
- Gemini CLI RFC 9207 `iss` check against Access's issuer format: unverified.
- Cache API on route-attached Workers (wildcard usercontent routes): the doc mentions only custom domains [cache-api]; test it.
- R2 availability without a payment method on Free accounts: not checked.

---

## Sources

- [managed-oauth] https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/ (updated 2026-12-18)
- [managed-oauth-changelog] https://developers.cloudflare.com/changelog/post/2026-03-20-managed-oauth/ (2026-03-20)
- [device-flow-changelog] https://developers.cloudflare.com/changelog/post/2026-12-18-access-oauth-device-flow/ (2026-12-18)
- [secure-mcp-servers] https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/secure-mcp-servers/ (updated 2026-12-08)
- [mcp-portals] https://developers.cloudflare.com/cloudflare-one/access-controls/ai-controls/mcp-portals/ (updated 2026-12-18)
- [mcp-portals-ga] https://developers.cloudflare.com/changelog/post/2026-09-24-mcp-portals-ga/ (2026-09-24)
- [portal-service-tokens] https://developers.cloudflare.com/changelog/post/2026-06-26-mcp-portal-service-tokens/ (2026-06-26)
- [authenticate-agents] https://developers.cloudflare.com/cloudflare-one/access-controls/authenticate-agents/ (updated 2026-12-07)
- [service-tokens] https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/ (updated 2026-12-18)
- [strict-st] https://developers.cloudflare.com/changelog/post/2026-10-02-strict-service-token-authentication/ (2026-10-02)
- [inactive-st] https://developers.cloudflare.com/changelog/post/2026-09-22-service-token-inactivity-cleanup/ (2026-09-22)
- [validate-jwt] https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/ (updated 2026-11-17)
- [app-token] https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/
- [auth-cookie] https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/
- [workers-access] https://developers.cloudflare.com/workers/configuration/cloudflare-access/ (updated 2026-11-02)
- [docs-issue-31885] https://github.com/cloudflare/cloudflare-docs/issues/31885 (opened 2026-07-04)
- [policies] https://developers.cloudflare.com/cloudflare-one/access-controls/policies/
- [app-paths] https://developers.cloudflare.com/cloudflare-one/access-controls/policies/app-paths/ (updated 2026-12-09)
- [self-hosted-public-app] https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/#make-specific-paths-public
- [public-path-changelog] https://developers.cloudflare.com/changelog/post/2026-12-09-access-public-path-overrides/ (2026-12-09)
- [mcp-authorization] https://developers.cloudflare.com/agents/model-context-protocol/protocol/authorization/ (updated 2026-10-27)
- [securing-mcp] https://developers.cloudflare.com/agents/model-context-protocol/guides/securing-mcp-server/ (updated 2026-10-27)
- [wop-1x] https://developers.cloudflare.com/changelog/post/2026-10-01-workers-oauth-provider-1x/ (2026-10-01)
- [mcp-v2] https://blog.cloudflare.com/mcp-v2/ (2026-08-06)
- [cimd-issue] https://github.com/anthropics/claude-ai-mcp/issues/650 (opened 2026-07-20, open)
- [gemini-cli-mcp] https://geminicli.com/docs/tools/mcp-server/ (updated 2026-12-17)
- [do-limits] https://developers.cloudflare.com/durable-objects/platform/limits/ (updated 2026-11-13)
- [do-pricing] https://developers.cloudflare.com/durable-objects/platform/pricing/ (updated 2026-12-11)
- [do-websockets] https://developers.cloudflare.com/durable-objects/best-practices/websockets/
- [do-alarms] https://developers.cloudflare.com/durable-objects/api/alarms/
- [workers-limits] https://developers.cloudflare.com/workers/platform/limits/ (updated 2026-12-17)
- [workers-pricing] https://developers.cloudflare.com/workers/platform/pricing/ (updated 2026-12-08)
- [assets-billing] https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/
- [cache-api] https://developers.cloudflare.com/workers/runtime-apis/cache/
- [r2-pricing] https://developers.cloudflare.com/r2/pricing/ (updated 2026-12-15)
- [r2-limits] https://developers.cloudflare.com/r2/platform/limits/ (updated 2026-12-15)
- [r2-presigned] https://developers.cloudflare.com/r2/api/s3/presigned-urls/ (updated 2026-11-12)
- [r2-cors] https://developers.cloudflare.com/r2/buckets/cors/ (updated 2026-12-08)
- [r2-workers-api] https://developers.cloudflare.com/r2/api/workers/workers-api-reference/
- [images-pricing] https://developers.cloudflare.com/images/pricing/ (updated 2026-12-08)
- [images-binding] https://developers.cloudflare.com/images/optimization/binding/ (updated 2026-12-08)
- [kv-how] https://developers.cloudflare.com/kv/concepts/how-kv-works/
- [d1-limits] https://developers.cloudflare.com/d1/platform/limits/
- [storage-options] https://developers.cloudflare.com/workers/platform/storage-options/
- [artifacts-docs] https://developers.cloudflare.com/artifacts/ (updated 2026-12-17)
- [artifacts-ga] https://developers.cloudflare.com/changelog/post/2026-12-10-artifacts-ga/ (2026-12-10)
- [artifacts-sdk] https://developers.cloudflare.com/changelog/post/2026-12-17-artifacts-sdk/ (2026-12-17)
- [cf-os-blog] https://blog.cloudflare.com/cloudflare-os/ (2026-08-05)
- [cf-os-repo] https://github.com/cloudflare/cloudflare-os (last commit 2026-12-18)
- [agents-week-aug-2026] https://blog.cloudflare.com/agents-week-review-august-2026/
- [custom-domains] https://developers.cloudflare.com/workers/configuration/routing/custom-domains/
- [routes] https://developers.cloudflare.com/workers/configuration/routing/routes/
- [wildcard-dns] https://developers.cloudflare.com/dns/manage-dns-records/reference/wildcard-dns-records/
- [universal-ssl-limits] https://developers.cloudflare.com/ssl/edge-certificates/universal-ssl/limitations/
- [acm] https://developers.cloudflare.com/ssl/edge-certificates/advanced-certificate-manager/
- [total-tls] https://developers.cloudflare.com/ssl/edge-certificates/additional-options/total-tls/ (updated 2026-04-16)
- [plans] https://www.cloudflare.com/plans/ (ACM "$10/mo")
- [zt-plans] https://www.cloudflare.com/plans/zero-trust-services/
- [seats] https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/
- [claude-connectors] https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp and https://claude.com/docs/connectors/building/authentication (captured by the companion research in `research/connectors-auth.json`; not re-fetched by me)
- [zt-account-limits] https://developers.cloudflare.com/cloudflare-one/account-limits/
