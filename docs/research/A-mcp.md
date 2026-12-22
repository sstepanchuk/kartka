# A. MCP standards, MCP Apps, client matrix, Cloudflare stack (as of 2026-12-20)

Research for a personal, self-hosted "artifacts" system: agents publish HTML pages through a remote MCP server on
Cloudflare Workers + Durable Objects + R2; people open pages by link, enter data, upload images; agents read the data
back through MCP. Clients: Claude Code, claude.ai custom connectors (web, desktop, mobile), Gemini.

All sources fetched 2026-12-20 with the Firecrawl CLI. The raw pages were kept locally and are not published.

Legend: **[V]** verified in a 2026 primary source; **[NV]** not verified (no 2026 source found; do not rely on it).

**Decisions these findings force (details in section 5):**
- **Region gates:** Claude Duet is not available for plans billed in the EEA, UK or Switzerland; Gemini app "custom
  apps" are US-only (18+, personal account). An owner billed in the EEA, UK or Switzerland can use neither for now.
- **Auth scope:** if "Gemini" means Gemini CLI, one static bearer token covers every client (all Claude surfaces +
  Gemini CLI) and OAuth can wait. OAuth (DCR or a pre-registered client) is needed only for the Gemini app or Gemini
  Enterprise.
- **Protocol:** latest stable spec is `2026-07-28` (stateless, no sessions/`initialize`); the endpoint must be
  dual-era because Claude still sends legacy requests on some connections.
- **Stack:** `@modelcontextprotocol/server` v2 + `createMcpHandler`; Cloudflare's `McpAgent` is deprecated.
- **Not available to a personal custom connector in Claude:** resource subscriptions, sampling, file transfers
  (Directory-only), embedded iframes of external sites (limited orgs).

---

## 1. MCP specification: versions and what changed

### 1.1 Version status

| Revision | Status on 2026-12-20 | Source |
| --- | --- | --- |
| `2026-07-28` | **Latest stable** ("Version 2026-07-28 (latest)" in the docs version picker) | https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning |
| `draft` | Next revision in progress. So far only small changes: CIMD reference bumped to `draft-ietf-oauth-client-id-metadata-document-03`; optional `_meta` restored on a few elicitation/sampling/roots param types | https://modelcontextprotocol.io/specification/draft/changelog |
| `2025-11-25` | Previous ("legacy era", last revision with `initialize`) | https://modelcontextprotocol.io/specification/2025-11-25/changelog |
| `2025-06-18` | Older legacy revision | https://modelcontextprotocol.io/specification/2025-06-18 |

The spec now names two eras: **legacy** = revisions with an `initialize` handshake (`2025-11-25` and earlier);
**modern** = per-request metadata (`2026-07-28` and later); a **dual-era** implementation supports both.
Source: https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning

### 1.2 What `2025-11-25` added (vs `2025-06-18`)

Source for all rows: https://modelcontextprotocol.io/specification/2025-11-25/changelog

- **Icons** on tools, resources, resource templates and prompts (SEP-973).
- **Incremental scope consent / step-up** via `WWW-Authenticate` (SEP-835).
- **URL-mode elicitation** (SEP-1036): send the user to a URL for sensitive interactions.
- **Client ID Metadata Documents (CIMD)** as the recommended client-registration mechanism (SEP-991).
- **Tasks** (experimental, SEP-1686): durable requests with polling.
- OpenID Connect Discovery 1.0 accepted for authorization-server discovery.
- RFC 9728 Protected Resource Metadata discovery aligned: `WWW-Authenticate` optional, `.well-known` fallback (SEP-985).
- JSON Schema 2020-12 as default dialect (SEP-1613); input-validation errors returned as tool execution errors
  (SEP-1303); SSE polling via server-side disconnect (SEP-1699); sampling with tools (SEP-1577).

(`outputSchema`/`structuredContent` and resource links in tool results already existed in `2025-06-18`;
see https://modelcontextprotocol.io/specification/2025-06-18/server/tools.)

### 1.3 What `2026-07-28` changed (vs `2025-11-25`): a breaking, stateless redesign

Source for all rows unless stated: https://modelcontextprotocol.io/specification/2026-07-28/changelog

**Transport and lifecycle**
- **No protocol sessions.** `Mcp-Session-Id` is removed from Streamable HTTP. `tools/list` etc. no longer vary per
  connection. Cross-call state uses explicit server-minted **handles passed as ordinary tool arguments** (SEP-2567).
  The tools page has a non-normative "Stateful Tools" section: handle = name, not capability; validate the caller's
  authorization against it on every call; state lifetime in the tool description; expired handle = tool execution
  error. https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- **No `initialize` handshake.** Every request carries `_meta`: `io.modelcontextprotocol/protocolVersion`,
  `io.modelcontextprotocol/clientCapabilities`, and SHOULD carry `io.modelcontextprotocol/clientInfo`; results SHOULD
  carry `io.modelcontextprotocol/serverInfo`. Mismatch -> `UnsupportedProtocolVersionError` (code `-32022`) listing
  `supported` versions (SEP-2575).
- **`server/discover`** (MUST implement): advertises versions, capabilities, identity. Clients MAY call it first.
  https://modelcontextprotocol.io/specification/2026-07-28/server/discover
- **HTTP GET stream removed; `resources/subscribe`/`unsubscribe` replaced by `subscriptions/listen`**: one long-lived
  POST whose SSE response carries opted-in notifications (`toolsListChanged`, `promptsListChanged`,
  `resourcesListChanged`, `resourceSubscriptions`), tagged with `io.modelcontextprotocol/subscriptionId`.
  `notifications/resources/updated` arrives on that stream. Progress/log notifications stay on the originating
  request's stream. https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/subscriptions ,
  https://modelcontextprotocol.io/specification/2026-07-28/server/resources
- **SSE resumability removed** (`Last-Event-ID`, event IDs). A broken stream loses the request; client re-issues it.
- Each JSON-RPC message is its own POST; server answers with JSON or a request-scoped SSE stream; closing the stream =
  cancellation; servers SHOULD send `X-Accel-Buffering: no` and SSE comment keep-alives on listen streams.
  https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- **Required HTTP headers on every POST:** `MCP-Protocol-Version` (must match `_meta`, else `400` + `HeaderMismatch`
  `-32020`), `Mcp-Method`, and `Mcp-Name` (for `tools/call`, `resources/read`, `prompts/get`) (SEP-2243). Tools can
  mirror parameters into headers with `x-mcp-header`. Unknown method -> `404` + `-32601`. Same source.
- **A modern-only server rejects legacy clients**: a legacy `initialize` lacks required headers and gets `400`; legacy
  clients "have no fall-forward mechanism". A modern-only server receiving GET/DELETE SHOULD answer `405` and ignore
  `Mcp-Session-Id`. Compatibility matrix: Legacy client x Dual-era server = works; Legacy client x Modern-only server
  = fails. https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning ,
  https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http
- `ping`, `logging/setLevel`, `notifications/roots/list_changed` removed; log level per request via `_meta`.

**Server-to-client interaction**
- **Multi Round-Trip Requests (MRTR)** replace server-initiated requests (`elicitation/create`,
  `sampling/createMessage`, `roots/list`): the server returns `resultType: "input_required"` with `inputRequests`;
  the client retries the original request with `inputResponses`. Every result has a required `resultType`
  (`"complete"` | `"input_required"`) (SEP-2322).
  https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr
- **URL-mode elicitation** stays (servers MUST use URL mode, not form mode, for secrets/credentials), but
  `notifications/elicitation/complete` and `elicitationId` are removed; correlate via `requestState`.
  https://modelcontextprotocol.io/specification/2026-07-28/client/elicitation

**Tools and resources**
- `inputSchema`/`outputSchema` may use any JSON Schema 2020-12 keyword; `structuredContent` may be any JSON value;
  a tool returning structured content SHOULD also return serialized JSON in a text block (SEP-2106).
  https://modelcontextprotocol.io/specification/2026-07-28/server/tools
- Tools carry `title`, `icons`, `annotations`; tool results can contain `resource_link` items (URI the client can
  fetch or subscribe to; not guaranteed to appear in `resources/list`). Same source.
- **Caching:** `ttlMs` and `cacheScope` (`public`/`private`) are required on `server/discover`, `*/list` and
  `resources/read` results (SEP-2549). `tools/list` SHOULD be deterministic.
  https://modelcontextprotocol.io/specification/2026-07-28/server/utilities/caching
- Resource-not-found error code changes `-32002` -> `-32602` (SEP-2164).

**Tasks, extensions, deprecations**
- **Tasks moved out of core** into the official extension `io.modelcontextprotocol/tasks` (polling via `tasks/get`,
  new `tasks/update`, no `tasks/list`) (SEP-2663). Stage: "Beta, to Core".
  https://modelcontextprotocol.io/extensions/overview
- **`extensions` field** added to `ClientCapabilities` and `ServerCapabilities`; identifiers like
  `io.modelcontextprotocol/ui`; if one side lacks an extension, the other MUST fall back to core behavior or reject.
  https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning
- **Deprecated** (12-month minimum window under the new lifecycle policy, SEP-2596): Roots, Sampling, Logging
  (SEP-2577); the old HTTP+SSE transport; **Dynamic Client Registration** (in favor of CIMD, PR #2858).
  https://modelcontextprotocol.io/specification/2026-07-28/deprecated
- OpenTelemetry trace context in `_meta` (`traceparent`, `tracestate`, `baggage`) (SEP-414).

### 1.4 Authorization in `2026-07-28`

Source: https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization and
https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization/client-registration

- Authorization is **OPTIONAL**; HTTP implementations that support it SHOULD conform.
- Based on OAuth 2.1 (draft-ietf-oauth-v2-1-13), RFC 6750, RFC 8414, RFC 8707, RFC 9728, RFC 9207, CIMD, OIDC
  Discovery; DCR (RFC 7591) retained but deprecated.
- MCP server MUST publish **RFC 9728 Protected Resource Metadata**; clients MUST use it to find the AS.
- AS MUST offer RFC 8414 or OIDC Discovery metadata; clients MUST support both.
- Clients MUST send **RFC 8707 `resource`** = canonical MCP server URI.
- Client registration priority for clients: (1) pre-registered credentials, (2) **CIMD** if AS metadata has
  `client_id_metadata_document_supported: true`, (3) DCR if `registration_endpoint` exists, (4) ask the user.
  CIMD `client_id` is an HTTPS URL with a path; document must include `client_id`, `client_name`, `redirect_uris`.
- **Scopes / step-up:** servers SHOULD put `scope` in `WWW-Authenticate`; runtime `insufficient_scope` (HTTP 403)
  triggers a step-up re-authorization by the client.
- New in 2026-07-28: AS SHOULD return `iss` in the authorization response (RFC 9207) and clients MUST validate it
  (SEP-2468); DCR clients MUST set `application_type` (SEP-837); client credentials are bound to the issuing AS
  (SEP-2352). https://modelcontextprotocol.io/specification/2026-07-28/changelog
- Auth extensions (OAuth Client Credentials, Enterprise-Managed Authorization) are **Stable** extensions in
  `ext-auth`. https://modelcontextprotocol.io/extensions/overview

### 1.5 Other official extensions worth knowing (stage per extensions overview)

Source: https://modelcontextprotocol.io/extensions/overview

| Extension | Id | Stage | Relevance here |
| --- | --- | --- | --- |
| MCP Apps | `io.modelcontextprotocol/ui` | Stable | Inline UI in chat (section 2) |
| Tasks | `io.modelcontextprotocol/tasks` | Beta, to Core | Long-running jobs |
| Skills over MCP | `io.modelcontextprotocol/skills` | Beta | Ship "how to publish an artifact" instructions with the server |
| Events | `io.modelcontextprotocol/events` | Beta | Agents learn that page data changed (poll, push, webhook); Claude not listed as supporting it |
| Server Cards | (SEP-2127) | Beta | Pre-connect metadata |
| file-uploads, filesystems | `experimental-ext-*` repos | Experimental | Out-of-band file transfer (possible future fit for image upload); do not depend on it |

---

## 2. MCP Apps (SEP-1865, `ext-apps`)

### 2.1 Versions

- Spec **`2026-01-26`**, status "Stable (2026-01-26)", extension id `io.modelcontextprotocol/ui`, MIME
  `text/html;profile=mcp-app`. https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- A **draft** spec continues (entrypoints, view state, app-provided tools, `ui/download-file`).
  https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx
- SDK `@modelcontextprotocol/ext-apps` **v2.2.0** (2026-12-16): view state persistence (`ui/set-view-state`),
  `_meta.ui.entrypoints`, display modes on the UI resource. v2.0.0 (2026-09-08) moved to MCP TS SDK 2.x split
  packages; "MCP Apps wire protocol is unchanged: 2.x Views run in 1.x hosts". https://github.com/modelcontextprotocol/ext-apps/releases

### 2.2 How a tool links to UI

Source: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx

- UI = an MCP resource with a `ui://` URI and `mimeType: "text/html;profile=mcp-app"`; content is a full HTML5
  document in `text` or `blob`.
- Tool declares `_meta.ui.resourceUri: "ui://..."` and optional `_meta.ui.visibility: ["model","app"]`
  (`["app"]` = callable only by the View, hidden from the model). The flat `_meta["ui/resourceUri"]` is deprecated.
- Resource `_meta.ui`: `csp` {`connectDomains` -> connect-src (fetch/XHR/WebSocket), `resourceDomains` -> img/script/
  style/font/media-src, `frameDomains` -> frame-src, `baseUriDomains` -> base-uri}, `permissions` (camera, mic, ...),
  `domain` (dedicated sandbox origin, e.g. `{hash}.claudemcpcontent.com`), `prefersBorder`. Draft: may sit on the
  `resources/list` entry or the `resources/read` content item (content item wins).
- With no `csp`, host MUST apply: `default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self'
  'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'`. Host MUST NOT allow undeclared
  domains. Without `frameDomains`: `frame-src 'none'`.
- Draft `entrypoints` (`[{type:"global"}]` or `"thread"`): user can open the View directly from the host UI
  (borrowed from OpenAI's `openai/ui` entrypoints). https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx

### 2.3 Host <-> View protocol (JSON-RPC over `postMessage`)

Source: https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx

- Handshake: `ui/initialize` -> `ui/notifications/initialized` (View acts as an MCP client; host acts as server/proxy).
- Standard MCP methods the View may call: `tools/call`, `resources/read`, `notifications/message`, `ping`.
- View -> Host requests: `ui/open-link` (open URL in browser), `ui/message` (add a message to the conversation),
  `ui/update-model-context` (context for the model's next turn; last update wins), `ui/request-display-mode`
  (inline/fullscreen/pip). Draft adds `ui/set-view-state`, `ui/download-file`.
- Host -> View notifications: `ui/notifications/tool-input`, `tool-input-partial`, `tool-result`, `tool-cancelled`,
  `host-context-changed` (theme, locale, display mode...), `size-changed`, `ui/resource-teardown`.
- Web hosts render through a cross-origin **sandbox proxy** (`ui/notifications/sandbox-proxy-ready`,
  `sandbox-resource-ready`); draft also describes single-iframe rendering and mentions Google Gemini's
  SafeContentFrame as an example of that approach (an example of technique, not a statement that Gemini supports MCP Apps).

### 2.4 Who renders MCP Apps (Dec 2026)

- Official overview: "currently supported by Claude, Claude Desktop, VS Code GitHub Copilot, Microsoft 365 Copilot,
  Goose, Postman, MCPJam, Archestra.AI". https://modelcontextprotocol.io/extensions/apps/overview
- Community client matrix (raw MDX): MCP Apps = yes for Claude (web), Claude Desktop, VS Code GitHub Copilot,
  M365 Copilot, Goose, **ChatGPT**, Cursor, Glean, Paperclip; partial for Kiro, Cherry Studio; **not marked for
  Claude Code**; **Gemini (CLI or app) is not listed at all** (absence is not proof of "no").
  https://modelcontextprotocol.io/extensions/client-matrix ,
  https://raw.githubusercontent.com/modelcontextprotocol/modelcontextprotocol/main/docs/extensions/client-matrix.mdx
- Claude mobile apps: see section 3 (client matrix).

### 2.5 Same page inline in chat AND at a normal URL?

Facts from the spec (https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx):
- UI resources are **predeclared templates**: `_meta.ui.resourceUri` sits on the **tool definition** (in
  `tools/list`), "Resource MUST exist on the server", and the host "MAY prefetch and cache UI resource content" and
  reviews templates at connection setup. Design rationale: "Separate template (static) from data (dynamic)"; inline
  embedding and per-result resource links were considered and deferred. So the `ui://` URI is fixed per tool, **not
  per artifact**.
- The View HTML comes from `resources/read`, not from your URL. Data for one call arrives via
  `ui/notifications/tool-input` and `ui/notifications/tool-result`.
- From inside the sandbox the View can reach your Worker only through origins declared in the resource's `csp`:
  `connectDomains` (fetch/WebSocket), `resourceDomains` (scripts, styles, images, fonts), `frameDomains` (nested
  iframes). It can also call your MCP tools through the host (`tools/call`, through the user's connector auth).

What this allows (design inference, not stated by the spec):
- **One "artifact viewer" shell** registered as e.g. `ui://artifacts/viewer` on an `open_artifact` tool (plus
  app-only tools with `visibility: ["app"]` for reading and writing data). The tool result carries the artifact id
  (and optionally its HTML or a short-lived token); the shell renders it and talks to the Worker via app-only
  `tools/call` or, if `connectDomains` is honoured, directly over fetch/WebSocket for live sync. The same artifact
  stays published at its normal URL.
- **CSP is fixed per shell**, so agent-written pages that pull CDN scripts, fonts or images need those origins listed
  in the shell's `resourceDomains` up front (or the pages must be self-contained / served from your own declared
  domain such as the R2 public bucket).
- **Iframing the public URL** inside the shell needs `frameDomains`; in Claude this is blocked for most custom
  connectors (section 3.2), so treat it as unavailable.
- The in-chat View is a cross-origin sandbox and cannot see the user's cookies on your domain; any direct
  fetch/WebSocket auth must come from a token handed in by the tool result.

---

## 3. Client auth and transport matrix (Dec 2026)

### 3.1 Summary table

| Client | MCP revision spoken | Static header / API key | OAuth registration | No-auth | MCP Apps rendered | Limits / gating |
| --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** (CLI, desktop Code tab, VS Code ext.) | v2 runtime: `2026-07-28` if the server supports it, else legacy; v1 runtime (Bedrock/Vertex/Foundry, telemetry off) is legacy only [V] | Yes: `--header "Authorization: Bearer ..."`, `headers`, `headersHelper` (dynamic, 10 s timeout, re-run on 401/403) [V] | Own **CIMD** + RFC 8252 loopback redirect `http://localhost:<port>/callback` (port varies; `--callback-port` to fix); also DCR (`--callback-port` example "with dynamic client registration"); pre-configured client credentials supported [V] | Implied (auth only triggered by 401/403), not stated [NV] | **No** (`ui://` resources hidden from `@` and resource list) [V] | Tool result 25k tokens (`MAX_MCP_OUTPUT_TOKENS`); claude.ai connectors also appear automatically when logged in with claude.ai [V] |
| **claude.ai custom connector** (web, Desktop, Cowork, **iOS/Android**) | `server/discover` first; uses `2026-07-28` if listed, but "some Claude connections use the older `initialize` handshake without asking first" [V] | Yes: "API key" sign-in, sent as `Authorization: Bearer`, `Authorization` (no prefix), or approved custom header (`authorization`, `x-api-key`, `x-auth-token` pre-approved); plus "extra headers" [V] | "Claude's OAuth client (CIMD)", "Automatic registration (DCR)", or "Your own OAuth client"; redirect `https://claude.ai/api/mcp/auth_callback`. CIMD chosen only if AS metadata has `client_id_metadata_document_supported: true` **and** `"none"` in `token_endpoint_auth_methods_supported`, else DCR [V] | Yes ("No sign-in") [V] | **Yes** on web, Desktop, **iOS** (WKWebView); Android not stated [V/NV] | All plans incl. Free (Free = 1 custom connector); Team/Enterprise: only Owners add; server must be public on port 443, reached from Anthropic IPs; result ~150k chars; 240 s per tool call; **no resource subscriptions, no sampling** [V] |
| **Claude Duet** (separate app: iOS, Android, Mac, claude.ai/duet) | Same connector infrastructure (inferred) | Inherits the account's connectors [V] | Same as claude.ai [inferred] | - | NV | Pro/Max/Ultra/Team only; **not available for plans billed in the EEA, UK or Switzerland** (waitlist) [V] |
| **Gemini CLI** | NV (no 2026 source found) | Yes: `httpUrl` + `headers` [V] | Auto discovery on 401, **DCR** if supported; redirect `http://localhost:<random-port>/oauth/callback`; validates RFC 9207 `iss` [V]; CIMD NV | Implied (OAuth only on 401), not stated [NV] | Unknown (third-party tracker, 2026-11-29) | Needs a local browser for OAuth [V] |
| **Gemini app** (gemini.google.com + mobile) "custom apps" | NV ("must follow the standard MCP specifications") | NV (not offered in the documented flow) | **DCR**, or client ID/secret under "Advanced features" [V]; CIMD not supported per a community expert answer, Aug 2026 [community, not official] | NV | Yes per Connected Apps docs (`_meta.ui.resourceUri` -> sandboxed iframe) [V] | **US only, 18+, personal Google account, English, History on**; add on web, then usable on mobile and web [V] |
| **Gemini Enterprise – Business edition** | NV | **No** (only "No authentication" or OAuth 2.0) [V] | Pre-registered only: admin enters Authorization URL, Token URL, client ID/secret, scopes; redirect `https://vertexaisearch.cloud.google.com/oauth-redirect` [V] | Yes [V] | Yes (MCP Apps announced Oct 2026) [V] | **Pre-GA**; Streamable HTTP only; admin adds in Manage team > Connected apps; off by default [V] |

### 3.2 Sources and details

**Claude Code** - https://code.claude.com/docs/en/mcp
- `claude mcp add --transport http <name> <url> --header "Authorization: Bearer ..."`; JSON `type: "http"` (alias
  `streamable-http`), `headers`, `headersHelper`.
- Two client runtimes: v1 on TS SDK 1.x, v2 on TS SDK 2.0 "which adds MCP protocol revision 2026-07-28"; v2 is used on
  v2.1.232+ in sessions that fetch feature flags; v2 "asks HTTP, stdio, and claude.ai connector servers whether they
  support the newer revision and uses it with those that do"; it receives `list_changed` over a held-open stream;
  validates OAuth `iss`. Env vars `MCP_SDK_GENERATION` (`v1`/`v2`), `MCP_PROTOCOL_NEGOTIATION` (`auto`/`legacy`).
- OAuth: 401/403 triggers sign-in via `/mcp` or `claude mcp login`; tokens refreshed; `--callback-port`;
  pre-configured client credentials; scope restriction; metadata override.
- MCP events (Events extension) supported in public beta, only for servers added to Claude Code directly on
  `2026-07-28` (not claude.ai connectors), Pro/Max/Ultra, `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS=1`.
- MCP tasks supported on `2026-07-28` connections.
- Claude Code uses its own CIMD and loopback redirect, not the client Anthropic holds for claude.ai:
  https://claude.com/docs/connectors/building/authentication

**claude.ai custom connectors** - https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp
- Available on Free, Pro, Max, Ultra, Team, Enterprise (Free: one connector). Sign-in method: OAuth / API key /
  No sign-in; OAuth variants CIMD / DCR / own client; "Sign in when needed" (lazy auth); "Add extra header".
- Connection always originates from Anthropic's cloud "across every Claude client, including claude.ai, Claude
  Desktop, Cowork, and the mobile apps"; port 443 only.
- Refresh tokens: Claude requests `offline_access` when listed in `scopes_supported`.
- Interactive connectors (MCP Apps) render inline or fullscreen.

Claude connector developer docs:
- https://claude.com/docs/connectors/building/index : Streamable HTTP (legacy HTTP+SSE also accepted); OAuth follows
  the 2025-03-26 / 2025-06-18 / 2025-11-25 authorization specs; redirect `https://claude.ai/api/mcp/auth_callback` plus
  loopback for Claude Code; "Claude doesn't yet support ... Resource subscriptions, Sampling, advanced or draft
  capabilities" except Skills over MCP and (beta) file transfers; limits table (~150k chars, 240 s).
- https://claude.com/docs/connectors/building/authentication : auth types `oauth_dcr`, `oauth_cimd`,
  `oauth_anthropic_creds`, `custom_connection`, `static_headers` (custom connectors on all plans), `none`; 401 with
  `WWW-Authenticate: Bearer resource_metadata="..."` is required (Claude ignores it on 200); `resource` must equal the
  URL exactly as the user enters it; probing fallback `/.well-known/oauth-protected-resource/<path>`; 10 s for
  discovery/registration/token endpoints, 30 s for refresh; Claude Code needs port-agnostic loopback for both
  `localhost` and `127.0.0.1`.
- https://claude.com/docs/connectors/building/elicitation : "Target specification version 2026-07-28, and keep
  serving older versions from the same endpoint ... a server that speaks 2026-07-28 alone can't answer them"; answer
  `server/discover` within a second or two; on 2025-11-25 and earlier don't rely on forms/links; use
  `@modelcontextprotocol/server` 2.x. Elicitation shown in web/desktop/mobile chats and Claude Code.
- https://claude.com/docs/connectors/building/files : file uploads/downloads (experimental extension
  `io.modelcontextprotocol/files`) work **only for Directory-listed connectors** with approved storage hosts, so not
  for a personal custom connector.
- https://claude.com/docs/connectors/building/mcp-apps/getting-started : `ui.domain` for Claude =
  first 32 hex chars of SHA-256 of the exact connector URL + `.claudemcpcontent.com`; side panel, entry points, app
  tools and embedded sites in custom connectors "aren't available in every organization".
- https://claude.com/docs/connectors/building/mcp-apps/embedded-sites : `frameDomains` for **custom connectors** is
  available "to a limited set of organizations, and not in every conversation"; elsewhere the origin is blocked and
  the view opens without the site; framed site must send `frame-ancestors https://<hash>.claudemcpcontent.com
  https://claude.ai`. So the "iframe the public URL" approach is not reliable for a personal connector.
- https://claude.com/docs/connectors/building/mcp-apps/troubleshooting : iOS renders MCP Apps in `WKWebView`; fetches
  from the View carry `Origin: *.claudemcpcontent.com` (allowlist by Origin, not Referer). This implies Views can call
  your own API cross-origin; explicit `connectDomains` behaviour in Claude was not separately documented [NV].

**Claude Duet** - https://claude.com/resources/articles/claude-duet , https://support.claude.com/en/articles/17631495-get-started-with-claude-duet
- Anthropic's proactive-agent app (research preview 2026-10-23, out of preview 2026-12-10). Runs on the user's
  Claude account: "the memory, skills, and connectors you've set up in Claude are there from your first message";
  works in its own cloud VM and browser.
- Not available when the paid plan is billed in the UK, Switzerland or the EEA (waitlist).
- Whether Duet renders MCP Apps or exposes custom connectors identically: not documented [NV].
- The other "Duet" is Google's old brand: "Duet AI for Google Workspace is now Gemini for Google Workspace"
  (Feb 2024). https://blog.google/products-and-platforms/products/workspace/google-gemini-workspace/ ,
  https://workspace.google.com/blog/product-announcements/duet-ai . No current Google product named Duet was found.

**Gemini CLI** - https://geminicli.com/docs/tools/mcp-server/
- Config keys: `url` (SSE), `httpUrl` (Streamable HTTP), `headers`, `timeout`, `trust`, `authProviderType`
  (`dynamic_discovery`, `google_credentials`, `service_account_impersonation`), `oauth` block.
- OAuth: on 401, discovers endpoints, performs DCR "if supported", local browser + loopback
  `http://localhost:<random-port>/oauth/callback` (or `redirectUri`); validates RFC 9207 `iss`.
- Protocol revision and MCP Apps support: not found in primary sources [NV]; third-party tracker marks MCP Apps,
  elicitation, sampling "Unknown" (https://devhunt.org/can-i-use/gemini-cli, checked 2026-11-29).

**Gemini app (consumer)** - https://support.google.com/gemini/answer/17209137
- "Connect & manage custom apps for Gemini Apps": add by MCP server URL in Settings > Connected Apps on
  gemini.google.com; then usable on web and mobile. Requirements: 18+, **in the US**, personal Google account,
  History on, English only. If the server lacks DCR, enter credentials under "Advanced features".
- Developer docs (Connected Apps Platform): https://developers.google.com/connected-apps/mcp (tools may bind
  `_meta.ui.resourceUri: "ui://..."` and the client renders interactive widgets in sandboxed iframes);
  https://developers.google.com/connected-apps/mcp/oauth (OAuth 2.1 + PKCE; RFC 8414 or OIDC discovery; DCR or manual
  client ID/secret; redirect URIs under `https://oauth-redirect.googleusercontent.com/...`).
- CIMD: "Gemini connected apps only support DCR and pre-registered OAuth clients" (community expert answer,
  2026-08-11): https://support.google.com/gemini/thread/458671204

**Gemini Enterprise** - https://support.google.com/g/answer/17106276 (Business edition, updated 2026-09-15, Pre-GA),
https://docs.cloud.google.com/gemini/enterprise/docs/connectors/custom-mcp-server/set-up-custom-mcp-server ,
https://cloud.google.com/blog/topics/developers-practitioners/devs-guide-to-mcp-apps-in-gemini (2026-10-19),
https://itbrief.news/story/google-adds-interactive-mcp-apps-to-gemini-enterprise (2026-10-29)
- Team admin adds the MCP server; auth "No authentication" or OAuth 2.0 with manually entered endpoints and a client
  you register (redirect `https://vertexaisearch.cloud.google.com/oauth-redirect`). Streamable HTTP only; server and IdP
  must be public. Enterprise (Cloud console) path needs org-policy override
  `discoveryengine.managed.disableCustomMcpServerConnector`.
- MCP Apps render in Gemini Enterprise (inline, fullscreen, side panel).

### 3.3 Is one static token enough for all clients?

- **All Claude surfaces: yes.** claude.ai custom connector with "API key" -> `Authorization: Bearer <token>` works on
  every plan and reaches web, Desktop, Cowork and mobile (and Duet, by inheritance); Claude Code takes the same header,
  or simply inherits the claude.ai connector when logged in with claude.ai.
  https://claude.com/docs/connectors/building/authentication
- **Gemini CLI: yes** (`headers`).
- **Gemini app and Gemini Enterprise: no.** Neither documents a static-header option; they need OAuth with DCR
  (app) or a pre-registered client (app "Advanced", Enterprise). So supporting Gemini's chat products means running an
  OAuth authorization server (e.g. `workers-oauth-provider` with DCR and/or a pre-registered client; enable CIMD for
  Claude/Claude Code too). The consumer Gemini app feature is also **US-only**.

---

## 4. Building the remote MCP server on Cloudflare Workers

### 4.1 Official TypeScript SDK

- **v2 is the stable line**, split into `@modelcontextprotocol/server`, `@modelcontextprotocol/client`,
  `@modelcontextprotocol/core`, plus middleware packages `@modelcontextprotocol/node`, `express`, `hono`
  (and `server-legacy`, `codemod`). v2 "implementing the 2026-07-28 MCP spec", released **2026-07-27**. v1
  (`@modelcontextprotocol/sdk`, latest 1.32.3) gets fixes for at least six months after that.
  https://github.com/modelcontextprotocol/typescript-sdk
- Latest: **2.6.0** (2026-12-17), adds experimental Events (SEP-3415), Tasks and Skills extensions.
  https://github.com/modelcontextprotocol/typescript-sdk/releases
- **SDK `createMcpHandler`** (from `@modelcontextprotocol/server`) returns `{ fetch }` and runs as-is on Cloudflare
  Workers; a fresh `McpServer` per request; no Host/Origin validation by default (use
  `hostHeaderValidationResponse`/`originValidationResponse`); auth passed as `handler.fetch(req, { authInfo })`.
  https://ts.sdk.modelcontextprotocol.io/v2/serving/web-standard.md
- **Dual-era by default:** "The handler serves 2025-era clients statelessly from the same factory by default."
  `legacy: 'stateless'` (default) answers `initialize` from a fresh instance with no sessions (legacy GET/DELETE ->
  405); `legacy: 'reject'` makes it modern-only. `isLegacyRequest()` + `legacyStatelessFallback()` let you route.
  https://ts.sdk.modelcontextprotocol.io/v2/serving/http.md , https://ts.sdk.modelcontextprotocol.io/v2/serving/legacy-clients.md

### 4.2 Cloudflare Agents SDK

- Latest `agents@0.37.1` (2026-12-17). https://github.com/cloudflare/agents/releases
- **`McpAgent` is deprecated and feature-frozen** (since Agents SDK v0.20.0, the MCP SDK v2 upgrade); no removal
  version announced. `experimental_createMcpHandler` is deprecated too. `createLegacyMcpHandler` exists only as a
  temporary bridge for sessionful v1 servers.
  https://developers.cloudflare.com/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2/
- **Agents `createMcpHandler`** (from `agents/mcp/server`, distinct from the SDK's function of the same name) serves an
  MCP SDK v2 server factory; "stateless: it builds a fresh server for every request, so you do not need a Durable
  Object, protocol session, or WebSocket". Options: `route` (`/mcp`), `corsOptions`, `allowedHostnames`,
  `authContext`, `legacy: "stateless" | "reject"` (default `"stateless"`), `responseMode`, `maxSubscriptions` (1024),
  `keepAliveMs` (15000). Elicitation works through MRTR (`input_required`).
  https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/
- `handler.notify.resourceUpdated(uri)` etc. publish to open `subscriptions/listen` streams, but **notifications are
  isolate-local**: a notify in one Worker isolate does not reach a listen stream in another. Same source.
  (Design inference: for cross-device fan-out of `resources/updated` to MCP clients, a per-artifact Durable Object
  should own the listen streams, or skip MCP subscriptions and let agents poll/read.)
- Legacy-lane limits: with `legacy: "stateless"`, legacy clients get ordinary tools/resources/prompts but no session,
  no pushed elicitation/sampling/roots, no GET stream. Same source and the migration guide.
- Cloudflare docs pin `@modelcontextprotocol/server@2.3.1` ("keep the v2 version exact") while the SDK is at 2.6.0;
  check the `agents` peer range at install time. https://developers.cloudflare.com/agents/model-context-protocol/guides/migrate-to-mcp-sdk-v2/

### 4.3 `@cloudflare/workers-oauth-provider`

Source: https://github.com/cloudflare/workers-oauth-provider

- Latest **v1.5.0** (2026-12-17). States conformance with **MCP authorization 2026-07-28**, OAuth 2.1, RFCs 6750,
  7009, 7591, 7636, 8414 and more; CI runs the official MCP conformance runner, covering auth revisions
  `2025-03-26`, `2025-06-18`, `2025-11-25`, `2026-07-28`.
- Two shapes: recommended split `OAuthAuthorizationServer` + `OAuthResourceServer` (Service Binding between them), or
  single-Worker `OAuthProvider` (`apiRoute: '/mcp'`, your `/authorize` page as `defaultHandler`).
- Supports **CIMD** (`clientIdMetadataDocumentEnabled: true`, needs `global_fetch_strictly_public` compat flag),
  pre-registered clients and DCR; publishes **RFC 9728** metadata; issues tokens per resource (audience);
  `requiredScopes` + `insufficientScope()` for step-up. Needs a KV namespace `OAUTH_KV`. Upgrading from 0.x/1.0/1.1
  has a migration guide (a resource-matching change signed users out in one reported upgrade).
- Pairs with the Agents handler: wrap `createMcpHandler` in `OAuthResourceServer`; tools read
  `getMcpAuthContext()?.props`. https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/

### 4.4 Which supports the latest spec?

| Component | Speaks 2026-07-28 | Serves legacy (2025) clients | Status |
| --- | --- | --- | --- |
| `@modelcontextprotocol/server` 2.x `createMcpHandler` | Yes | Yes by default (stateless) | Recommended upstream |
| `agents/mcp/server` `createMcpHandler` (agents 0.37.x) | Yes (wraps SDK v2) | Yes by default (stateless) | Recommended by Cloudflare |
| `McpAgent` (Durable Object per session) | No (SDK v1) | Yes, sessionful | Deprecated, feature-frozen |
| `@modelcontextprotocol/sdk` 1.x | No | Yes | Maintenance only |
| `workers-oauth-provider` 1.5.0 | Auth 2026-07-28 | Older auth revisions too | Current |


---

## 5. What this means for the architecture

1. **Serve dual-era from one endpoint.** Target `2026-07-28` (stateless, `server/discover`, MRTR, `Mcp-Method`/
   `Mcp-Name` headers, `ttlMs`/`cacheScope`) but keep answering legacy `initialize`: Claude's hosted connectors and
   Claude Code's v1 runtime still send legacy requests, and a modern-only server fails them. The SDK's and Agents'
   `createMcpHandler` do this by default (`legacy: "stateless"`). Sources: section 1.3, 3.2, 4.1.
2. **Use `@modelcontextprotocol/server` v2 + `createMcpHandler` (SDK or `agents/mcp/server`); do not use `McpAgent`**
   (deprecated, feature-frozen, SDK v1 only). Durable Objects stay, but as the artifact data store (per-artifact SQLite
   + WebSocket for the browser pages), not as MCP session holders. State that spans calls goes into explicit handles
   (artifact id) checked against the caller on every call.
3. **Do not depend on MCP resource subscriptions for agents.** Claude doesn't support them; notifications in the
   Cloudflare handler are isolate-local. Agents should read data on demand (tool or `resources/read`, with
   `ttlMs`/`cacheScope`). Events extension is beta and only Claude Code (directly added servers) supports it.
4. **Inline display via MCP Apps is possible in Claude web/Desktop/iOS, ChatGPT, VS Code, Gemini app and Gemini
   Enterprise, but not in Claude Code.** Because `ui://` resources are static templates bound to the tool definition,
   build one viewer shell (`ui://artifacts/viewer`) that receives the artifact id/HTML in the tool result; the same
   artifact also lives at its public URL. Inside chat, read/write data with app-only `tools/call` (optionally
   `connectDomains` to the Worker for live sync). CSP is fixed per shell, so declare in `resourceDomains` every CDN
   that agent-written pages may load, or keep pages self-contained. Don't rely on `frameDomains` to iframe the public
   URL: Claude blocks it for most custom connectors. Set `ui.domain` to the Claude hash if the View needs a stable
   origin.
5. **Auth:** a static bearer token covers all Claude surfaces and Gemini CLI. Gemini app/Enterprise need OAuth.
   `workers-oauth-provider` 1.5.0 supports 2026-07-28 auth, RFC 9728, CIMD, DCR and pre-registered clients; if OAuth
   is added, advertise CIMD correctly (`client_id_metadata_document_supported: true` plus `"none"` in
   `token_endpoint_auth_methods_supported`) and keep DCR on for Gemini; accept redirect URIs
   `https://claude.ai/api/mcp/auth_callback`, loopback (any port, `localhost` and `127.0.0.1`), Gemini's redirects.
   Return a 401 with `WWW-Authenticate: Bearer resource_metadata=...` (Claude ignores it on 200) and list
   `offline_access` for refresh tokens.
6. **Image uploads through MCP are not available to a personal connector** (Claude file transfers need a Directory
   listing). Upload images through the artifact web page (direct to R2 via signed URL) instead.
7. **Limits to design for:** claude.ai ~150k chars per tool result and 240 s per call; Claude Code 25k tokens per result.

## 6. Open points and uncertainties

- Gemini CLI: which MCP revision it speaks, whether it supports CIMD and MCP Apps: no 2026 primary source found.
- Gemini app: whether a static header or no-auth server works; whether MCP Apps render on Gemini mobile.
- Claude Android: MCP Apps rendering not stated (iOS is). Claude Duet: whether it renders MCP Apps.
- Claude `connectDomains` handling for custom connectors is implied (cross-origin fetch with
  `Origin: *.claudemcpcontent.com`), not explicitly documented.
- The community client matrix is community-maintained; Gemini products are absent from it.
- Cloudflare docs pin `@modelcontextprotocol/server@2.3.1`; latest SDK is 2.6.0. Check the `agents` peer range.
- Claude Duet and the Gemini app's custom apps are region-gated (Duet: not for plans billed in EEA/UK/CH; Gemini custom
  apps: US only), which matters for owners in the affected regions.

## Method note

All web content was fetched with the Firecrawl CLI, with one exception: the raw `client-matrix.mdx` file and the
`.md` version of the client-matrix page were first downloaded once with `curl` by mistake. Those copies were deleted
and the raw MDX was fetched again through Firecrawl (a local raw copy, not published); every matrix row cited here,
including M365 Copilot, Glean, Paperclip, Kiro and Cherry Studio, was re-checked against the Firecrawl copy.
