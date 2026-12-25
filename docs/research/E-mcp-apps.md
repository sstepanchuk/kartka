# E. Rendering a kartka artifact inline in chat as an MCP App (as of 2026-12-20)

Scope: how to show an agent-written, live, shared HTML page inside Claude (personal custom connector) and,
where cheap, ChatGPT and VS Code, without `document.write`, without token leakage, and without giving the page
the owner's authority. Builds on `A-mcp.md` sections 2.2-2.5 and 3.2.

Marks: **INFERRED** = my conclusion, not stated by a source. **NOT FOUND** = searched, no source found.
Source weight: Claude docs and the ext-apps spec are primary. GitHub issues in `anthropics/claude-ai-mcp` and
`modelcontextprotocol/ext-apps` are dated field reports by third parties, unless the author is marked as an
Anthropic maintainer. Claude's behaviour changed several times during 2026, so dates matter.

---

## Field result 2026-12-21 (Android)

Our own probe card ran on one Android phone, in two apps (`docs/history/architecture-16.md` items 30–31). The raw
records (card v1, and card v2 with the WebSocket run) are kept privately and are not published. This is a first-hand
result for the Android app only. Web, Desktop, iOS and Incognito were not tested. Where it differs from the field
reports below, it wins for Android only; the sections below mark those places.

- The card mounts in two separate apps. Claude Duet: `ClaudeAndroid` 1.261218.17; tool calls come with
  `X-Anthropic-Client: PersonalAgent` from `claude-code` 2.1.355-ccs, which does not declare
  `io.modelcontextprotocol/ui`. The normal chat: `ClaudeAndroid` 1.261218.19; tool calls come with
  `X-Anthropic-Client: Cowork` from the same `claude-code` build, which declares the `ui` extension there. In both,
  the client `claude-ai` (`X-Anthropic-Client: ClaudeAI`) reads the resource and sends the card's `tools/call`. So
  #1168 and #1377 (views do not mount on the Cowork route) did not reproduce on Android (section 8).
- `connectDomains` is applied (Q1, Q4). `getHostCapabilities().sandbox.csp.connectDomains` repeats both declared
  entries. A `no-cors` fetch to `https://kartka.example.com` worked (133-852 ms). A WebSocket to
  `wss://kartka.example.com` opened in 468-745 ms, echoed (round trip 72-193 ms) and closed cleanly (1000). There was
  no `securitypolicyviolation`. The card declared `https://` and `wss://` as separate entries. `resourceDomains`
  was not tested.
- Host context: `platform: "mobile"`, `displayMode: "inline"`, `availableDisplayModes: ["inline", "fullscreen"]`,
  theme, locale, 76 style variables, fonts. Host capabilities: `openLinks`, `updateModelContext`, `message`,
  `serverTools`, `serverResources`, `logging`, `sandbox`, `downloadFile`.
- A `fullscreen` request from a click in the card was granted in both apps (5.3). `ui/open-link` worked (5.2). A
  View call to an app-only server tool worked with no prompt (2.2). `ui/message` was always refused in Duet
  (`isError`, no prompt, as #1408 reports for iOS); the normal chat accepted it once, then refused repeats.
- The view's origin: `https://<32 hex>.claudemcpcontent.com`; our Worker saw the same value as the WebSocket
  `Origin`. With no `ui.domain`, the hash was different on each of four mounts (two per app). This matches the docs:
  without `ui.domain`, "each conversation has a different host" (1.1). Whether two mounts in one conversation share
  a host, and whether `ui.domain` fixes it, were not tested.
- Project decision Q68 (2026-12-21, ARCHITECTURE 9.7 and 15): kartka sets no `ui.domain`, and its Worker checks no
  WebSocket `Origin`. The socket authenticates with an explicit token in the subprotocol and sends no cookies, so
  cross-site WebSocket hijacking does not apply; a client outside a browser can forge `Origin` anyway. So the
  advice in section 9 to set `ui.domain` for an exact `Origin` check, and checklist item 9, are not followed.
- Not tested: nested `srcdoc` and `blob:` frames (5.1); calls from a child frame to `parent` or `top`; rejection of
  a View call to a model-only tool (2.2); how long a socket stays open (4).

---

## 0. Short answers

| Question | Answer |
| --- | --- |
| Q1 CSP in Claude | Docs (Dec 2026): `connectDomains` (incl. `wss://`) and `resourceDomains` are applied; `frameDomains` only for a limited set of orgs, after per-conversation approval; `baseUriDomains` ignored. Field reports (Feb-Aug 2026) show a hardcoded CSP with `connect-src 'self'` and no declared domains. **Android 2026-12-21: `connectDomains` applied (Field result). Web, Desktop, iOS: conflict unresolved.** |
| Q2 app-only tools | Claude's org-gated "app tools" are a different feature (tools the View registers for Claude). Server tools with `visibility: ["app"]` are used in Claude's own recipe with no gate. A View calls server tools with no approval prompt. Whether Claude rejects a View's call to a model-only tool: **NOT FOUND**. |
| Q3 per-artifact UI | No. `resourceUri` is fixed on the tool. Inline HTML in results and per-result resource links were deferred by the spec. Real servers pass HTML as data and render it in a nested `srcdoc` iframe. |
| Q4 WebSocket / cookies | WebSocket is documented (`connectDomains`, `wss://`), but see the Q1 conflict. Android 2026-12-21: `wss` opened and echoed (Field result). No cookies or session in the View: auth must be a token. |
| Q5 nested frames | Observed Claude CSP (Feb-Aug 2026): `frame-src 'self' blob: data:`, so nested `blob:`/`data:` frames passed. `srcdoc` frames are **INFERRED** to pass (not fetched, so `frame-src` does not apply); no direct capture. `ui/open-link` works with a confirmation modal. "Fullscreen" requests open the side panel and need a user gesture. |
| Q6 entry points | Yes for custom connectors, via `_meta["openai/ui"].entrypoints: [{type:"global"}]`, from the Artifacts page; gated by org access and the "unified" experience; web/Desktop only; opens with `{}` arguments. |
| Q7 alternatives | Embedded sites (`frameDomains`) are the official "show my web page" path, but gated for custom connectors. No link-unfurl or `resource_link` rendering path was found. |
| Does it render at all? | Open field reports (Oct-Dec 2026): in the new unified Chat/Cowork experience, views of custom connectors often do not mount, incl. one on Workers + Cloudflare Access (section 8). Incognito (old experience) works. Android 2026-12-21: our view mounted in the unified chat (Cowork route) and in Claude Duet (Field result); web, Desktop and iOS not tested. This qualifies requirement (d) for every option below. |

---

## 1. Q1: which `_meta.ui.csp` fields and `permissions` are honoured

### 1.1 Claude: what the current docs say

- Declare CSP on the content item returned by `resources/read`, together with the rest of `_meta.ui`. If `_meta.ui` is on the content item, Claude ignores `_meta.ui` on the `resources/list` entry.
  https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- "All external origins are blocked by default." https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- `connectDomains`: "origins your app reaches with `fetch`, `XMLHttpRequest`, or a WebSocket".
  https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- `resourceDomains`: origins for "scripts, styles, images, fonts, media, and web workers".
  https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- Each entry starts with its scheme, "such as `https://` or `wss://`". In `connectDomains` and `resourceDomains`,
  Claude drops an entry it can't read and applies the rest.
  https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- "If you set `baseUriDomains`, Claude ignores it and keeps the base URI on your app's own origin."
  https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- `resourceDomains` "also adds the listed origins to `script-src` and `style-src`".
  https://claude.com/docs/connectors/building/mcp-apps/transparent-theming
- The official quickstart declares `resourceDomains: ['https://unpkg.com']` so that its `App` script loads.
  The page itself "stops at what you can verify locally"; it does not report a test in Claude.
  https://claude.com/docs/connectors/building/mcp-apps/quickstart
- The troubleshooting page tells developers to allow `Origin: *.claudemcpcontent.com` on their own API, for
  requests "from your app ... calling your own API from client-side code". It says not to return
  `Access-Control-Allow-Credentials`. https://claude.com/docs/connectors/building/mcp-apps/troubleshooting
- No custom-connector restriction is stated for `connectDomains` or `resourceDomains`. **NOT FOUND**: any approval
  process or allowlist for these two fields.
- `frameDomains`: for a custom connector, sites load "Only after the user allows the origin in a conversation.
  Available to a limited set of organizations, and not in every conversation." Entries must be `https` origins;
  for a custom connector, "declare each site with no wildcard". If one origin is refused, the whole view doesn't
  open. https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- The view can read what Claude granted: `app.getHostCapabilities()?.sandbox?.csp?.frameDomains`; a missing list
  means "Claude hasn't reported what it allowed". https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- `ui.domain` = first 32 hex chars of SHA-256 of the exact connector URL + `.claudemcpcontent.com`; Claude
  validates it and shows an error on mismatch. https://claude.com/docs/connectors/building/mcp-apps/troubleshooting
- Without `ui.domain`, "each conversation has a different host". With it, conversations "can share one host,
  but don't depend on it in every conversation". https://claude.com/docs/connectors/building/mcp-apps/embedded-sites

### 1.2 Claude: what field reports show (conflicts with 1.1)

- Feb 2026, claude.ai web: enforced `frame-src 'self' blob: data:`; `connect-src` did include declared domains.
  https://github.com/anthropics/claude-ai-mcp/issues/40
- 2026-02-17, claude.ai with a Cloudflare tunnel: enforced `img-src 'self' data: blob: https://<tunnel>.trycloudflare.com
  https://assets.claude.ai`. The declared HTTPS origin was applied; `http://localhost:3000` was dropped. This is
  the only positive capture for `resourceDomains` found. https://github.com/anthropics/claude-ai-mcp/issues/40
- 2026-02-27, claude.ai web: `resourceDomains` and `connectDomains` "also not honored"; workaround was to inline
  the bundle server-side. https://github.com/anthropics/claude-ai-mcp/issues/40
- 2026-04-09, Anthropic maintainer (antonpk1): "we can't allow nested iframes on claude.ai at the moment (security
  concerns)". https://github.com/anthropics/claude-ai-mcp/issues/40
- 2026-04-21, Anthropic maintainer (ochafik): "`connectDomains` & `resourceDomains` should be working".
  https://github.com/anthropics/claude-ai-mcp/issues/40
- 2026-07-03, claude.ai: the view URL carried `connect-src=wss://...` as a query parameter, but the served
  header was `connect-src 'self'` and `frame-src 'self' blob: data:`. The reporter was building a WebSocket app.
  https://github.com/anthropics/claude-ai-mcp/issues/40
- 2026-07-29, Claude iOS v1.260716.0: enforced `connect-src 'self'`, `script-src 'self' 'unsafe-inline'
  'unsafe-eval' blob: data: https://assets.claude.ai`, `img-src 'self' data: blob: https://assets.claude.ai`,
  `font-src 'self' https:`; no declared domain appeared. https://github.com/anthropics/claude-ai-mcp/issues/40
- 2026-08-22, Claude Desktop macOS with a local stdio server: same hardcoded policy, `connect-src 'self'`,
  `frame-src 'self' blob: data:`, `worker-src 'self' blob: https://assets.claude.ai`.
  https://github.com/anthropics/claude-ai-mcp/issues/40
- The issue is still open; the last comments (Nov 2026) are about frames only.
  https://github.com/anthropics/claude-ai-mcp/issues/40
- **INFERRED**: either Claude now applies the declared domains (the docs were rewritten after these reports), or
  it applies them only on some routes. The latest field report is 4 months old. Treat both as possible until a
  prototype reads the live policy on web, Desktop, iOS and Android. Android was read on 2026-12-21: the declared
  `connectDomains` were applied (Field result).

### 1.3 Claude: `permissions`

- iOS: camera or microphone requested in `_meta.ui.permissions` can be used after the user allows it. Android:
  "no camera, microphone, or location access". Claude on mobile does not report these in
  `getHostCapabilities().sandbox.permissions`. https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- A view loses camera, microphone, location and clipboard write when Claude allows an embedded origin for it.
  For a custom connector, "plan for every view of the connector to lose them".
  https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- Plan for `Element.requestFullscreen()` to fail. https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- Field report: `clipboardWrite` not honoured by Claude Desktop (title only read).
  https://github.com/anthropics/claude-ai-mcp/issues/1004

### 1.4 ChatGPT (custom MCP server)

- ChatGPT implements MCP Apps; `_meta.ui.csp` (`connectDomains`, `resourceDomains`, optional `frameDomains`) is
  the "preferred metadata surface". https://developers.openai.com/plugins/reference
- `frameDomains`: "By default, widgets can't render subframes. Plugins can embed their own domain"; a
  justification is required at submission. https://developers.openai.com/plugins/reference
- Embedding pages from the MCP server's own registrable domain is allowed (e.g. `api.example.com/mcp` may embed
  `app.example.com`). https://developers.openai.com/plugins/build/chatgpt-ui
- **INFERRED**: `kartka.example.com` and `u.kartka.example.com` share the registrable domain `example.com`, so ChatGPT
  is the host most likely to allow framing `u.kartka`.
- Widget origin: `https://mcp-endpoint-<hash>.web-sandbox.oaiusercontent.com`, hash of the exact MCP URL.
  `_meta.ui.domain` no longer selects the sandbox subdomain. https://developers.openai.com/plugins/build/chatgpt-ui
- Custom servers are added at chatgpt.com/plugins > "Add custom MCP server"; "Account and workspace policies
  apply". https://developers.openai.com/plugins/deploy/connect-chatgpt
- **NOT FOUND**: whether an unsubmitted custom server's `frameDomains` need review; ChatGPT's support for
  `permissions` and for WebSockets.
- Field report (Feb 2026): ChatGPT respects `frameDomains`. https://github.com/anthropics/claude-ai-mcp/issues/40

### 1.5 VS Code

- MCP Apps are experimental; display mode `inline` only; camera, microphone, geolocation not supported;
  clipboard write supported. https://code.visualstudio.com/api/extension-guides/ai/mcp
- CSP is enforced from `connectDomains`, `resourceDomains`, `frameDomains`.
  https://code.visualstudio.com/api/extension-guides/ai/mcp
- Field report (Jan 2026): `frameDomains` works in VS Code. https://github.com/modelcontextprotocol/ext-apps/issues/387

---

## 2. Q2: app-only tools, visibility, and what a View can call

### 2.1 Two different features with similar names

- Claude's "app tools" are tools that the **View registers** (`app.registerTool`) so that Claude can change what
  the View shows. https://claude.com/docs/connectors/building/mcp-apps/app-tools
- These "aren't available in every organization or conversation", need a remote connector and the unified
  Claude experience. https://claude.com/docs/connectors/building/mcp-apps/app-tools
- **Server tools with `_meta.ui.visibility: ["app"]`** are a different thing: tools on our server that only the
  View should call. https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx
- Claude's own sign-in recipe uses them, with no availability gate: "Set the tool's `_meta.ui.visibility` to
  `["app"]`, which tells clients not to offer the tool to the model", then call it with `app.callServerTool()`.
  https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- The same page warns: "Don't rely on `visibility` to keep the token secret, in any client. A client can still
  let the model call the tool." https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- Claude only lists an entry-point app if `_meta.ui.visibility` "is omitted or contains `model`".
  https://claude.com/docs/connectors/building/mcp-apps/entry-points
- The official quickstart's "Roll again" button calls a server tool from the View with `app.callServerTool`,
  with no gate mentioned. https://claude.com/docs/connectors/building/mcp-apps/quickstart
- **INFERRED**: app-only server tools work for a personal custom connector; the earlier worry (A-mcp 3.2) came
  from mixing them up with View-registered "app tools".

### 2.2 What a View can call, and enforcement

- Spec: default visibility is `["model","app"]`; Host "MUST reject `tools/call` requests from apps for tools
  that don't include `"app"`"; app-only tools are callable "from the same server connection only".
  https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- So by default a View can call **every** tool of its own server.
  https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- Claude: "When your view calls your own server's tools with `app.callServerTool`, the user doesn't see the
  prompt." https://claude.com/docs/connectors/building/mcp-apps/app-tools
- Claude Desktop (local servers, Code session): a widget can call its own server's tools "with no approval
  prompt, even a tool that the user turned off or set to **Blocked**".
  https://claude.com/docs/third-party/claude-desktop/managed-mcp-servers
- **NOT FOUND**: whether Claude rejects a View's call to a tool whose visibility lacks `"app"`.
- **NOT FOUND**: whether the result of a View-initiated call enters the model's context in Claude.
- Consequence (**INFERRED**): if agent HTML runs in the View's own document, it can silently call
  `publish`/`delete`/`list` tools with the owner's OAuth. Requirement (b) cannot rest on `visibility`.

### 2.3 The shared-origin problem

- Claude serves all views of one connector from the same sandbox origin, and the iframe sandbox includes
  `allow-same-origin`; a `BroadcastChannel` reaches every other view of the connector in the conversation.
  https://claude.com/docs/connectors/building/mcp-apps/instance-supersession
- With a fixed `ui.domain`, that origin can be shared "across conversations and tabs".
  https://claude.com/docs/connectors/building/mcp-apps/instance-supersession
- **INFERRED**: code running in one view can read another view's `localStorage` and can probably script a
  sibling view through `top.frames[n]` (same-origin access through a cross-origin parent). Two artifacts open in
  one chat would not be isolated from each other.
- Field report (Feb 2026): claude.ai posted a non-JSON-RPC `{type: "auth_token", token: "eyJ...", payload}`
  message into the View's message stream. Anthropic fixed how it is handled; whether it is still sent is
  unknown. https://github.com/anthropics/claude-ai-mcp/issues/47
- **INFERRED**: untrusted page code must never run in the View's own realm.

---

## 3. Q3: per-artifact UI, and how others render dynamic HTML

### 3.1 Spec and hosts

- The tool declares `_meta.ui.resourceUri`; the resource "MUST exist on the server"; hosts "MAY prefetch and
  cache UI resource content". https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx
- Rejected alternatives: "Embedded resources" in tool results and "Resource links" in tool results were
  "deferred". https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx
- No spec version newer than `2026-01-26` exists; `specification/` holds `2026-01-26` and `draft`.
  https://github.com/modelcontextprotocol/ext-apps/tree/main/specification
- The draft lets `_meta.ui` vary per `resources/read` response ("per-response overrides"), but `resources/read`
  carries no tool-call context. https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx
- SDK v2.2.0 (2026-12-16) adds view state, entrypoints, and display modes on the resource; no dynamic resource.
  https://github.com/modelcontextprotocol/ext-apps/releases
- Open proposal (Apr 2026): an `htmlUri` next to `resourceUri` so hosts can stream HTML from a URL. Not adopted.
  https://github.com/modelcontextprotocol/ext-apps/issues/603
- ChatGPT: `openai/outputTemplate` is only an alias for `_meta.ui.resourceUri` on the tool descriptor.
  https://developers.openai.com/plugins/reference
- MCP-UI: MCP Apps hosts "will ignore the embedded resource and instead fetch the UI from the registered resource
  URI". https://mcpui.dev/guide/mcp-apps
- Claude refreshes a connector's tool list slowly: entry-point changes "can take up to about two hours to appear".
  https://claude.com/docs/connectors/building/mcp-apps/entry-points
- **INFERRED**: registering one tool per artifact (to get one resource per artifact) is not viable.
- Conclusion: a per-artifact `ui://` resource is impossible today. One generic shell is required.

### 3.2 Tool results are a poor channel for HTML or secrets in Claude

- Results over ~150,000 characters are written to the sandbox filesystem and "your app ... never hydrates".
  https://claude.com/docs/connectors/building/mcp-apps/troubleshooting
- ChatGPT: `structuredContent` and `content` are in the transcript; result `_meta` is "Delivered only to the
  component. Hidden from the model." https://developers.openai.com/plugins/reference
- Claude: **NOT FOUND** whether result `_meta` is kept out of the model's context.
- Field reports: Windows Desktop Chat omitted result `_meta` from Views of a local stdio server (Dec 2026)
  https://github.com/anthropics/claude-ai-mcp/issues/1384 ; after a reload Claude re-sent `tool-result` without
  `structuredContent` (Oct 2026) https://github.com/anthropics/claude-ai-mcp/issues/1158 ; a `resource_link`
  block in the result stopped the View receiving any result (Aug 2026)
  https://github.com/anthropics/claude-ai-mcp/issues/753 .
- Design consequence (**INFERRED**): the opening tool result should carry only the artifact id (in arguments and
  in text). The View should fetch everything else itself.

### 3.3 Open-source examples

Only two real examples render arbitrary dynamic HTML as an MCP App:

1. **GenUI_MCP** (adner): the tool returns `structuredContent.html`; one static viewer `ui://opengen/viewer.html`
   injects it into "a nested sandboxed `<iframe srcdoc=…>`". Claims to run in M365 Copilot, Claude Desktop and
   VS Code. https://github.com/adner/GenUI_MCP/blob/main/spec.md , https://github.com/adner/GenUI_MCP
2. **A2UI in MCP Apps** sample: the app runs "inside that opaque-origin `srcdoc` frame" with
   `sandbox="allow-scripts"`, and launcher tools are `visibility: ["model"]` while interaction tools are
   `visibility: ["app"]`. https://a2ui.org/guides/a2ui-in-mcp-apps/

For contrast:
- The ext-apps reference **host** (`basic-host`) injects View HTML into its inner iframe with
  `doc.open(); doc.write(html)`, falling back to `srcdoc`. That is host-side code, not a server pattern.
  https://github.com/modelcontextprotocol/ext-apps/blob/main/examples/basic-host/src/sandbox.ts
- `htmlrenderermcp` is not an MCP App: it stores HTML and returns a URL. https://github.com/minhajuddin/htmlrenderermcp

---

## 4. Q4: WebSocket, cookies, and auth from a View

- WebSocket to a declared origin is documented: `connectDomains` covers "a WebSocket", entries may start with
  `wss://`. https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- Spec example: `connectDomains: ["https://api.weather.com", "wss://realtime.service.com"]`.
  https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx
- Field reports through Aug 2026 show `connect-src 'self'` on web, Desktop and iOS (section 1.2).
  https://github.com/anthropics/claude-ai-mcp/issues/40
- Android, 2026-12-21 (Field result): a WebSocket to `wss://kartka.example.com`, declared in `connectDomains`, opened,
  echoed and closed cleanly, with no CSP violation. Its lifetime beyond one echo was not tested.
- iOS renders views in `WKWebView`; Android in `WebView`.
  https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- WebKit omits `Referer` on cross-origin subresource requests; allow on `Origin` instead.
  https://claude.com/docs/connectors/building/mcp-apps/troubleshooting
- **NOT FOUND**: any Claude statement on WebSocket limits (background, lifetime) in iOS or Android views.
- Views are unloaded and reloaded: "Claude can unload a copy that's far out of view"; a reloaded view "starts
  from your HTML". https://claude.com/docs/connectors/building/mcp-apps/instance-supersession ,
  https://claude.com/docs/connectors/building/mcp-apps/app-tools
- Cookies: "Claude passes no session to the site, and a call to `document.requestStorageAccess()` is rejected".
  Cookies can work only with `ui.domain`, `SameSite=None; Secure; Partitioned`, "in browsers that allow cookies in
  embedded sites". https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- For APIs reached from views: allow `*.claudemcpcontent.com` only for public files or "An API that requires a
  token that your app adds to each request", and don't return `Access-Control-Allow-Credentials`.
  https://claude.com/docs/connectors/building/mcp-apps/troubleshooting
- Conclusion: auth from a View must be a bearer token handed to the View. Confirmed.
- Opaque-origin frames (`sandbox` without `allow-same-origin`): `localStorage`, `sessionStorage`, `IndexedDB` and
  `document.cookie` throw `SecurityError`. https://a2ui.org/guides/a2ui-in-mcp-apps/
- No server push to a View in Claude: "Claude doesn't yet support ... Resource subscriptions" (A-mcp 3.2,
  https://claude.com/docs/connectors/building/index ). The ext-apps pattern for live data is an app-only tool
  that the View polls. https://apps.extensions.modelcontextprotocol.io/api/documents/Patterns.html

---

## 5. Q5: nested frames, open-link, fullscreen

### 5.1 Nested `srcdoc` / `blob:` frames

- Spec: without `frameDomains`, hosts use `frame-src 'none'`.
  https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
- Claude observed (Feb, Jul, Aug 2026): `frame-src 'self' blob: data:`. So `blob:` and `data:` frames passed.
  https://github.com/anthropics/claude-ai-mcp/issues/40 , https://github.com/modelcontextprotocol/ext-apps/issues/387
- CSP3: `frame-src` is a check on fetch requests for child navigables.
  https://w3c.github.io/webappsec-csp/#directive-frame-src
- CSP3 §7.8: `srcdoc`, `blob:`, `data:` documents "inherit a copy of the policies in the source document".
  https://w3c.github.io/webappsec-csp/#security-inherit-csp
- **INFERRED**: a `srcdoc` frame is not fetched, so `frame-src` does not block it, even under `'none'`. A
  secondary source says `frame-src 'none'` blocks frames "loading via the src attribute".
  https://content-security-policy.com/frame-src/ . A direct statement for `srcdoc`: **NOT FOUND**.
- **INFERRED** from §7.8: the nested frame gets the View's CSP. CDN scripts in the nested page still need
  `resourceDomains`; network calls still need `connectDomains`. A `<meta>` CSP inside the nested page can only
  tighten, not loosen.
- Claude docs do not mention nested `srcdoc`/`blob:` frames for views. **NOT FOUND**.
- Downloads: "no download starts from an `<a download>` link, a `blob:` URL, or a `data:` URL"; use
  `app.downloadFile`. https://claude.com/docs/connectors/building/mcp-apps/download-files

### 5.2 `ui/open-link`

- Works for custom connectors, always with an "Open external link" confirmation modal; only directory connectors
  can allowlist destinations. https://claude.com/docs/connectors/building/mcp-apps/external-links
- In embedded content, `window.open()` and `target="_blank"` don't open; send `ui/open-link` from the view.
  https://claude.com/docs/connectors/building/mcp-apps/embedded-sites

### 5.3 Display modes

- Claude offers `inline` and `fullscreen`. A `fullscreen` request needs a recent click or key press and focus;
  it opens the side panel where there is one; the side panel "isn't available in every organization or
  conversation". https://claude.com/docs/connectors/building/mcp-apps/display-modes
- Side panel and full-site views are "not available on Claude Mobile yet"; on mobile, fullscreen fills the screen.
  https://support.claude.com/en/articles/13454812-use-interactive-connectors-in-claude ,
  https://claude.com/docs/connectors/building/mcp-apps/design-guidelines
- `preferredDisplayMode: "fullscreen"` on the resource is a Claude extension that opens the side panel, not full
  screen. https://claude.com/docs/connectors/building/mcp-apps/display-modes
- Field report (Dec 2026): apps cannot reach the full window; requests on load are refused; only the host's own
  expand button reaches it. https://github.com/anthropics/claude-ai-mcp/issues/1406
- Android, 2026-12-21 (Field result): a `fullscreen` request from a click in the view was granted, in Claude Duet
  and in the normal chat.
- Inline height is capped and clipped; on mobile, vertical pans go to the conversation.
  https://claude.com/docs/connectors/building/mcp-apps/design-guidelines

---

## 6. Q6: opening the View without a tool call

- Mark a tool with `_meta["openai/ui"].entrypoints: [{ "type": "global" }]` and keep `_meta.ui.resourceUri`;
  the app then appears on the Artifacts page and can be pinned. https://claude.com/docs/connectors/building/mcp-apps/entry-points
- Custom connectors can have entry points, with no listing needed, "where available".
  https://claude.com/docs/connectors/building/directory-vs-custom
- Conditions: remote connector; unified Claude experience; organization access; tool visible to the model.
  https://claude.com/docs/connectors/building/mcp-apps/entry-points
- The view opens "with no request from the user and no existing conversation"; inputs must accept `{}`; on the
  web it opens a new conversation each time. https://claude.com/docs/connectors/building/mcp-apps/entry-points
- Draft spec also defines a `thread` entrypoint; Claude docs only describe `global`.
  https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/draft/apps.mdx
- **INFERRED**: an entry point can open a "kartka gallery" launcher, not a specific artifact. Not on mobile.

---

## 7. Q7: officially supported alternatives

- Embedded sites (`frameDomains` + `frame-ancestors https://<hash>.claudemcpcontent.com https://claude.ai`) are
  the official way to show "your product's own editor or dashboard" in a view. For custom connectors they are
  limited to some organizations, need user approval per conversation, and remove device features.
  https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- To sign the embedded site in, Claude's recipe is: an app-only tool returns "a short-lived, single-use token";
  the view posts it to the frame "with the target origin set to the site's exact origin".
  https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- `ui/open-link` to the normal URL, with the confirmation modal. https://claude.com/docs/connectors/building/mcp-apps/external-links
- Link unfurl / preview cards for custom connectors: **NOT FOUND**.
- `resource_link` rendering in Claude chat: **NOT FOUND**; a `resource_link` in a result broke View delivery in
  Aug 2026. https://github.com/anthropics/claude-ai-mcp/issues/753

---

## 8. Reliability risks for a personal custom connector (field reports)

- 2026-12-17 report: a custom connector on Cloudflare Workers, OAuth (DCR + PKCE) behind Cloudflare Access,
  protocol `2026-07-28`, ext-apps 2.0.4 (our stack) mounted views until 2026-12-16 09:01 UTC. From 10:53 UTC every
  app tool call arrived with `X-Anthropic-Client: Cowork`, no `resources/read` followed and no view appeared, on
  claude.ai web, Desktop and iOS. The same server renders in ChatGPT. Open, no maintainer reply.
  https://github.com/anthropics/claude-ai-mcp/issues/1377
- Same pattern since Oct 2026: views fail in the new combined Chat/Cowork experience and work in Incognito (old
  experience); a Dec 7 report confirms it for a remote custom connector on claude.ai web. No maintainer reply.
  https://github.com/anthropics/claude-ai-mcp/issues/1168
- Android, 2026-12-21 (Field result): our connector, on the same stack, mounted its view on the Cowork route and in
  Claude Duet. The pattern above did not reproduce there. Web, Desktop and iOS were not tested.
- **INFERRED** tension: side panel, entry points, View-registered app tools and embedded sites all require the
  unified experience (sections 2.1, 5.3, 6, 7), which is the route reported as not mounting views. On Android it
  mounted ours (Field result).
- Android mobile web: custom-connector views not rendering (title only read).
  https://github.com/anthropics/claude-ai-mcp/issues/714
- `ui.domain` was earlier ignored (Mar 2026) and later validated strictly.
  https://github.com/anthropics/claude-ai-mcp/issues/105 , https://github.com/anthropics/claude-ai-mcp/issues/40
- Views get a "Unverified" mark for custom connectors. https://claude.com/docs/connectors/building/testing

---

## 9. Clean design options

Common parts for all options (**INFERRED** design):
- One model-visible tool `show_artifact({artifact_id})` with `_meta.ui.resourceUri: "ui://kartka/viewer-v<N>"`.
  Its result carries only `artifact_id`, title and revision, in `content` text and `structuredContent`.
  No token in the result.
- The viewer resource is our static, trusted **shell**. It reads `artifact_id` from `tool-input`, which survives
  a reload better than `structuredContent` (issue #1158).
- The shell gets an artifact-scoped, short-lived **view session** from an app-only tool
  `kartka_view_open({artifact_id})`. The session allows only that artifact's data and files, with the link's rights.
  Its TTL is minutes. It is never stored in `localStorage` or view state. **INFERRED**: if the model ever sees it,
  it gains nothing the owner's agent lacks, and it never enters the transcript text.
- Agent HTML never runs in the shell's realm (section 2.3). It runs in a child frame with
  `sandbox="allow-scripts allow-forms"` and **no** `allow-same-origin`, so its origin is opaque. The child cannot
  touch the shell, sibling views, or the host channel (**INFERRED**; the reference proxy relays only messages
  whose `event.source` is the View, https://github.com/modelcontextprotocol/ext-apps/blob/main/examples/basic-host/src/sandbox.ts ).
- The child talks only to the shell, over a `MessageChannel` port handed over at load. The shell exposes only
  the `kartka` runtime API (`db`, files, links, theme, resize). This is the same bridge as the normal URL's
  `kartka.example.com` shell to `u.kartka` frame. The server enforces the artifact scope again via the session.
- Links go through the shell to `ui/open-link`. The runtime replaces `localStorage` with an in-memory or
  db-backed shim, because opaque origins throw on storage.
- Honest note on (a): options A and B still inject the agent HTML, through the child's `srcdoc` attribute. They
  avoid `document.write` and never write into the shell's own document. Only option C avoids injection entirely.
- `ui.domain`: needed only for C (`frame-ancestors` must name a fixed host). For A and B it is optional.
  **INFERRED** recommendation: set it, so the Worker can check one exact `Origin` instead of
  `*.claudemcpcontent.com`. The cost is a shared origin across conversations, which is harmless when the shell
  keeps nothing in browser storage and all agent code runs in opaque children. Not followed: kartka checks no
  `Origin` and sets no `ui.domain` (Q68, Field result).
- Requirement (d) for every option below is conditional on views mounting at all in the user's Claude
  experience (section 8).

### Option A: shell + opaque `srcdoc` child + direct HTTPS/WSS (needs `connectDomains`/`resourceDomains`)

- Shell CSP: `connectDomains: ["https://kartka.example.com", "wss://kartka.example.com"]`, `resourceDomains`: cdnjs,
  jsDelivr, unpkg, Google Fonts (`fonts.googleapis.com`, `fonts.gstatic.com`), `https://u.kartka.example.com`,
  `https://assets.claude.ai`. Set `ui.domain` to the hash value.
- Shell fetches the instrumented HTML from `https://kartka.example.com/...` with `Authorization: Bearer <view
  session>` and sets it as the child's `srcdoc`. The shell opens the WebSocket and sends the session in the first
  frame, not in the URL. The Worker checks `Origin` against `*.claudemcpcontent.com` (or the exact `ui.domain`)
  and never uses cookies. (kartka: no `ui.domain` and no `Origin` check, Q68, Field result.)
- The child loads CDN libraries directly. Its requests carry `Origin: null`; CDNs answer `ACAO: *`.
- Meets (a), (b), (c) fully. Meets (d) only if the live CSP really includes the declared domains and views mount
  (section 8).
- Depends on: section 1.1 (docs) being true for custom connectors on all surfaces; srcdoc not blocked (5.1).
- Verify: the live CSP via `securitypolicyviolation` and `getHostCapabilities().sandbox.csp`; `wss` open and
  long-lived on web, Desktop, iOS, Android; app backgrounding on iOS.

### Option B: shell + opaque `srcdoc` child, all traffic through MCP (works under the hardcoded CSP)

- App-only tools: `kartka_view_open` (returns the instrumented HTML in chunks if large; the Worker inlines CDN
  scripts and styles server-side), `kartka_db_*`, `kartka_file_get` (base64, shown via `blob:`/`data:` URLs, which the
  observed `img-src` allows), `kartka_file_put`, and `kartka_sync({session, cursor, wait_ms})`.
- Live updates: `kartka_sync` is a long-poll. The Worker (Durable Object) holds the call until a change or
  `wait_ms`, then the shell calls again. Latency is one MCP round trip through Anthropic.
- Meets (a) and (b). Meets (d) with no gated feature, as far as views mount (section 8): it uses only MCP Apps
  rendering, `callServerTool`, app-only visibility, and a nested `srcdoc` frame. It meets (c) as near-live, not
  as a socket.
- Depends on: View-to-server `tools/call` with no prompt (2.2); nested `srcdoc` allowed (5.1).
- Limits: no runtime CDN `import()`; no external web fonts on Desktop (observed `font-src 'self'
  https://assets.claude.ai`); every byte goes through Anthropic.
- Verify: maximum duration and concurrency of a View-initiated `tools/call` (SDK default timeout, Claude's 240 s
  tool limit, any rate limit); maximum result size for View-initiated calls; that results of these calls do not
  appear in the model's context.

### Option C: shell embeds the real `u.kartka` page (`frameDomains`), progressive enhancement

- Declare `frameDomains: ["https://u.kartka.example.com"]` and `ui.domain`; `u.kartka` sends
  `frame-ancestors https://<hash>.claudemcpcontent.com https://claude.ai`.
- The shell gets a single-use ticket from `kartka_view_open` and posts it to the frame with the exact target origin
  (Claude's documented recipe). The page then runs exactly as at the normal URL, with its own CSP, CDN access
  and WebSocket.
- Use it only when `getHostCapabilities().sandbox.csp.frameDomains` includes the origin; otherwise fall back to
  A or B. Likely to work in VS Code and ChatGPT (same registrable domain).
- Meets (a)-(c) best; fails (d) as a guarantee: limited orgs, approval per conversation, device features removed.
- C is not free to add. `frameDomains` sits on the one shared shell resource, so it affects every view:
  - if Claude's own check refuses the origin, the whole view doesn't open;
  - Claude asks the user again, for example in each new conversation;
  - for a custom connector, every view of the connector loses camera, microphone, location and clipboard write.
  https://claude.com/docs/connectors/building/mcp-apps/embedded-sites
- **INFERRED**: if C is wanted, register it as a second viewer resource on a second tool (e.g.
  `show_artifact_embedded`), so the A/B shell never declares `frameDomains`.

**Recommended (INFERRED):** one shell with transports A and B chosen at runtime (A if the live CSP allows
`wss://kartka.example.com`, else B), and C only as a separate tool after a prototype shows it is granted. All
options share the child bridge, so the artifact code is identical everywhere and identical to the normal URL.

### What is impossible today (Claude, personal custom connector)

- A per-artifact `ui://` resource, or a tool result that names its own UI (3.1).
- Making the View document itself be the artifact without injecting HTML (`document.write`/`innerHTML`) or a
  nested frame. Navigating the View to another origin or to `blob:` would break the host bridge (**INFERRED**).
- Guaranteed framing of `u.kartka` (5.1, 7).
- Guaranteed direct network access from a view (1.2). On Android it works (Field result); web, Desktop and iOS are
  not tested.
- Server push to a view; cookies or a session in a view (4).
- Opening links without the confirmation modal (5.2).
- Opening a specific artifact from Claude's UI without a tool call; entry points pass `{}` (6).
- Relying on `visibility` or on result `_meta` to keep secrets from the model (2.1, 3.2).
- Relying on views to mount in the unified Chat/Cowork experience, per open reports as of 2026-12-17 (8). On Android
  they mounted on 2026-12-21 (Field result); web, Desktop and iOS are not tested.

### Prototype checklist (P6)

Status 2026-12-21 (Field result, Android only): item 1 done for the unified chat and Claude Duet, not Incognito;
item 2 done for `getHostCapabilities()`, CSP events, `fetch` and `wss` to `kartka.example.com`, not for cdnjs, fonts or
`u.kartka`; item 9: the `Origin` was logged without `ui.domain`, and setting `ui.domain` is dropped (Q68). The rest is
open.

1. Does a trivial, self-contained view mount at all on our Worker + Cloudflare Access connector? Test both the
   unified Chat/Cowork experience and the old one (Incognito), and log `X-Anthropic-Client` per request
   (issues #1377, #1168).
2. In the shell, log `getHostCapabilities()` and every `securitypolicyviolation`. Try `fetch` and `wss` to
   `kartka.example.com`, a cdnjs script, a Google font, a `u.kartka` image. Test web (Chrome, Safari), Desktop (macOS,
   Windows), iOS, Android.
3. Create a `srcdoc` child and a `blob:` child with `sandbox="allow-scripts"`; confirm they render and inherit
   the CSP.
4. From the child, post a JSON-RPC `tools/call` to `parent`, `parent.parent` and `top`; confirm Claude ignores it.
5. Call a tool with `visibility: ["model"]` from the shell; see whether Claude rejects it. Check whether the
   app-only tool appears to the model.
6. After a silent `kartka_view_open`, ask Claude what the tool returned; check the conversation export.
7. Measure the longest View-initiated `tools/call` and parallel calls (for `kartka_sync`).
8. Reload the chat; check `tool-input`, `tool-result`, `structuredContent`, `toolInfo.id`.
9. Set `ui.domain`; log the `Origin` header at the Worker.
10. For C only, on a separate tool: is `frameDomains` granted, how often does Claude ask again, and which
    `permissions` do other views of the connector lose?
11. Test a `global` entry point for a launcher tool.
