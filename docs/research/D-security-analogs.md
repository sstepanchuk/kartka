# D. Security of hosting AI-generated HTML, capability URLs, and existing analogs

Research date: 2026-12-20. Context: a personal Claude-artifacts analog on Cloudflare (Workers + Durable Objects + R2 + existing Zero Trust/Access). Agents publish HTML/JS via a remote MCP server. Pages get a JS API for shared data, image upload and live sync. The owner shares pages by link (no login) with other people who can edit. Agents read data back via MCP.

Method: Firecrawl CLI only. The raw pages were kept locally and are not published. Every claim below carries its source URL. A † after a link means it is cited from a search-result snippet only (page not scraped). "Uncertain" marks claims that rest on secondary sources, search snippets, or my own inference.

---

## 0. Rules to adopt (summary)

1. **Serve artifact content from a separate, unbranded registrable domain, never from the domain of the owner UI or the MCP endpoint.** Give each artifact its own subdomain (`<id>.<content-domain>`). This separation is the classic sandbox-domain pattern ([Google 2012](https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html), [web.dev 2023](https://web.dev/articles/securely-hosting-user-data)). Claude ([code.claude.com](https://code.claude.com/docs/en/artifacts)) and artifacto ([GitHub](https://github.com/igorkasyanchuk/artifacto)) both use it.
2. **Don't count on the Public Suffix List.** The PSL "will generally decline small projects or experimental / lab requests" ([publicsuffix.org/submit](https://publicsuffix.org/submit/)). As a result, per-artifact subdomains are **cross-origin but same-site** with each other ([web.dev same-site](https://web.dev/articles/same-site-same-origin)). The rules that follow from that (inference):
   - Set no cookies on the content domain, or only host-only cookies.
   - Never use `Domain=`.
   - Never put anything important at the content apex.
3. **On Cloudflare, use a Worker route on `*.<content-domain>/*` plus a proxied wildcard DNS record, and keep artifact hosts one label deep.**
   - Custom Domains do not support wildcards ([CF docs](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)).
   - Universal SSL covers only the apex and one subdomain level ([same doc](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)).
   - Plannotator's Cloudflare deployment uses exactly this layout ([deploy README](https://github.com/plannotator/artifact-server/blob/main/deploy/cloudflare/README.md)).
4. **Run agent-written code in a sandboxed iframe with a strict CSP and no network access.** It should talk to a small trusted shell through a `MessageChannel` bridge. The token should live in the shell, not in the untrusted code.
   - Datasette Apps ([Simon Willison](https://simonwillison.net/2026/Jun/18/datasette-apps/)), artifacto and AgentShelf use this pattern, and so does the default CSP of the MCP Apps spec ([ext-apps spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)).
   - Claude is a hybrid: the artifact gets `connect-src 'self'` on its own per-artifact origin, and only connector calls go through a token-less parent bridge ([Pluto Security](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)).
   - here.now Site Data is the opposite shape: page code calls same-origin data endpoints directly ([here.now](https://here.now/docs)).
   - Load the frame by `src=` (a same-origin path served with a header CSP), or strip the fragment before mounting a `srcdoc` frame. A sandboxed `srcdoc` frame can read the parent's URL through `document.baseURI`; Chromium calls this "intended behavior" ([Chromium 40058108](https://issues.chromium.org/issues/40058108)).
   - See §1.6 for the comparison with the two alternatives.
5. **Put the capability token in the URL fragment** (`https://<id>.<content-domain>/#k=<token>`).
   - The browser never sends a fragment to the server ([Excalidraw](https://plus.excalidraw.com/blog/end-to-end-encryption)).
   - A fragment is never part of `Referer` ([MDN Referer](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Referer), [W3C Referrer Policy](https://www.w3.org/TR/referrer-policy/)).
   - So it is never in an HTTP request, which keeps it out of Cloudflare logs and the Worker's URL.
   - It is **not** hidden from chat apps. The chat app and its preview service get the whole link text, and some preview servers run page JavaScript (Instagram and LinkedIn, per [Mysk 2020](https://mysk.blog/2020/10/25/link-previews/)). So the page must do no writes on load; writes happen only after a user gesture (inference).
6. **Make tokens ≥128 bits from a CSPRNG and store only their SHA-256.**
   - Issue separate *view* and *edit* tokens, and several tokens per artifact (one per person) so you can revoke one without the others ([W3C TAG draft](https://www.w3.org/TR/capability-urls/)).
   - Support expiry and rotation. Answer revoked tokens with 404/410 ([W3C](https://www.w3.org/TR/capability-urls/)).
7. **A GET of a share link must never mutate state or consume anything.** Slack, Teams, WhatsApp, iMessage and others fetch links automatically ([Slack robots](https://api.slack.com/robots), [Flyn](https://www.flyn.to/blog/link-preview-bot-fetches-per-share), [Safeguard](https://safeguard.sh/resources/blog/a-link-is-fetched-before-anyone-clicks-it)). So there are no single-use links and no "first open claims the link".
8. **Send `X-Robots-Tag: noindex, nofollow` (or `none`) and `Referrer-Policy: no-referrer` on every content response.** Do **not** also block those paths in `robots.txt`, because a crawler that is blocked never sees the noindex ([Google Search Central](https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag)).
9. **Serve uploaded images (R2) as inactive content:**
   - a fixed safe `Content-Type`;
   - `X-Content-Type-Options: nosniff`;
   - `Content-Security-Policy: sandbox; default-src 'none'`;
   - `Cross-Origin-Resource-Policy`.

   ([web.dev](https://web.dev/articles/securely-hosting-user-data)). Treat SVG as active content.
10. **Scan HTML for secrets before publishing.** Pluto got an agent to embed a local `.env.local` into a published artifact in 10 of 85 prompt-injection attempts ([Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)).
11. **Keep Cloudflare Access on the owner UI and MCP only.** The content domain has to be reachable without login.
    - An Access *Bypass* policy turns off Access logging for that traffic ([CF Access policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)), so keep your own access log for share links.
    - Access app cookies are set on the protected domain ([CF authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/)), so a separate content domain never receives them.

---

## 1. Hosting AI-generated HTML that can call a data API

### 1.1 Why products isolate it

- Google moved high-risk content to isolated origins, "most commonly *.googleusercontent.com", so that sandboxed files "pose virtually no threat to the applications themselves, or to google.com authentication cookies" ([Google Security Blog, 2012](https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html)).
- For private documents, Google moved the access secret "from the Cookie header to a value embedded in the URL", unique per document. It noted that "there are more ways to accidentally leak a capability-bearing URL than there are to accidentally leak cookies", with `Referer` the main risk ([same](https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html)).
  - For higher-risk cases Google pairs URL tokens with "short-lived, document-specific cookies issued for specific subdomains" (FileComp).
  - For low-risk cases it uses globally valid, longer-lived URLs ([same](https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html)).
- The 2023 Google follow-up names two weaknesses of classic sandbox domains ([web.dev, D. Dworken](https://web.dev/articles/securely-hosting-user-data)):
  - auth on the sandbox domain needs capability URLs or separate cookies, which are "especially problematic" now that browsers restrict cross-site cookies;
  - user content "isn't isolated from other user content".
- Google's modern fix ([same](https://web.dev/articles/securely-hosting-user-data)):
  - a sandbox domain **added to the PSL**, so `foo.exampleusercontent.com` and `bar.exampleusercontent.com` are cross-site;
  - a static `/shim` at `$RANDOM.exampleusercontent.com/shim` receives content via `postMessage`;
  - the shim renders that content as a Blob inside a sandboxed iframe, "so it is no longer necessary to use capability URLs".
- Vivari's notes on a same-origin preview: preview code "can read the editor's session state, corrupt its persistence, and call its same-origin APIs" because cookies, localStorage, IndexedDB and Service Worker scope are keyed on origin ([Vivari, 2026](https://vivari.run/blog/three-ways-to-isolate-a-preview)).
- On phishing reports, artifacto advises giving the content domain "a boring, unbranded name: it will eventually be reported for somebody's phishing page" ([artifacto](https://github.com/igorkasyanchuk/artifacto)). CodeSandbox's `*.csb.app` preview service was suspended after abuse reports ([codesandbox-client#3751](https://github.com/codesandbox/codesandbox-client/issues/3751)†).

### 1.2 How existing products do it

| Product | Content origin | PSL status (checked against the [live PSL file](https://publicsuffix.org/list/public_suffix_list.dat)) | Notes |
|---|---|---|---|
| Claude artifacts | `<uuid>.frame.claudeusercontent.com` (per-artifact origin) ([Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)). The official docs say "a sandboxed `*.claudeusercontent.com` origin" ([code.claude.com](https://code.claude.com/docs/en/artifacts)). | `claudeusercontent.com` and `frame.claudeusercontent.com` are listed (Anthropic entry), so each `<uuid>.frame…` host is its own site. | See the CSP and bridge details below the table. |
| ChatGPT canvas / "HTML previews" / Apps | `web-sandbox.oaiusercontent.com`. **Uncertain:** sourced from an [OpenAI community thread](https://community.openai.com/t/mcp-results-are-not-rendering-in-the-product-list-widget/1372621)† and a [J. Rehberger post](https://x.com/wunderwuzzi23/status/1866617441821864214)† (search snippets). | `*.oaiusercontent.com` is listed (wildcard). | Parameter Labs found an account takeover in Oct 2026. It was fixed on 2026-10-26 (see §1.6) ([Parameter](https://www.parameter.ai/labs/we-found-a-gap-at-openai), [Simon Willison](https://simonwillison.net/tags/sandboxing/)). |
| Google | Historically `*.googleusercontent.com`. Now `product.usercontent.google.com`-style domains and PSL-listed sandbox domains ([web.dev](https://web.dev/articles/securely-hosting-user-data)). | `*.usercontent.goog` is listed. `googleusercontent.com` did **not** match in my copy of the PSL. | Shim plus postMessage plus a Blob in a sandboxed iframe. |
| Val Town | `*.web.val.run` | `val.run` and `web.val.run` are listed. | **Val Town is shutting down on Jan 10, 2027** ([docs.val.town](https://docs.val.town/)). |
| CodeSandbox | `*.csb.app` | `csb.app` and `preview.csb.app` are listed. | Previews were suspended over abuse ([#3751](https://github.com/codesandbox/codesandbox-client/issues/3751)†). |
| StackBlitz | One origin per project, port and session on `*.webcontainer.io` ([Vivari](https://vivari.run/blog/three-ways-to-isolate-a-preview)) | `w-staticblitz.com`, `w-credentialless-staticblitz.com` and `w-corp-staticblitz.com` are listed. `webcontainer.io` did **not** match in my copy. | Uses COOP/COEP for WebContainers ([StackBlitz blog](https://blog.stackblitz.com/posts/cross-browser-with-coop-coep/)†). |
| Observable | sandboxed iframes ([HN comment](https://news.ycombinator.com/item?id=16277064)†) | `static.observableusercontent.com` is listed. | |
| Cloudflare | `*.workers.dev`, `*.pages.dev`, `*.r2.dev` | `workers.dev`, `pages.dev` and `r2.dev` are listed (not wildcard). | So `<account>.workers.dev` is the registrable domain, and all Workers of one account are same-site with each other (my inference from the PSL rule; [web.dev](https://web.dev/articles/same-site-same-origin)). |

**Claude details.** Pluto reports the following CSP. It is quoted partially by a third party, not official:

```
default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; connect-src 'self'; form-action 'self'; object-src 'none'; webrtc 'block'; frame-ancestors 'self' https://claude.ai https://*.claude.ai; ...
```

Pluto also reports that camera, microphone and geolocation are denied, and that `fetch`, XHR, WebSocket, image beacons and `sendBeacon` to outside hosts were all blocked. Connector calls are made by the parent page, and the in-page bridge "holds no token" ([Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)).

**Claude public links.** Paid-plan links carry `x-robots-tag: none`. The free-plan `/public/artifacts/` route is crawlable and indexed ([Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)).

### 1.3 Same-site vs same-origin, cookies, PSL

- **Definition.** Same-site means the same scheme and the same eTLD+1. The eTLD comes from the PSL, so `project.github.io` is its own site ([web.dev](https://web.dev/articles/same-site-same-origin)).
- **Getting onto the PSL.** PRIVATE-section entries must come from the domain owner. They "generally decline small projects or experimental / lab requests or short-term entries", and the PSL "is not intended to be any indication of security or trust" ([publicsuffix.org/submit](https://publicsuffix.org/submit/)).
- **What that means for a personal system:** `a.<content-domain>` and `b.<content-domain>` are different **origins**, so their storage (localStorage, IndexedDB) is separate. They are the same **site**, so (inference from the definition above):
  - a cookie set with `Domain=<content-domain>` by one artifact is visible to all of them;
  - SameSite does not separate siblings.
  - Commenters on Google's 2012 post raise "cookie tossing" between subdomains ([comments on the Google post](https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html); a comment, not an official statement).
  - **Rule:** issue no cookies on the content domain, or only host-only, `__Host-`-style ones (my inference).
- **Content domain vs app domain.** Use a *different registrable domain* from the app/MCP domain, not a subdomain of it. artifacto: "`CONTENT_HOST` must be a **different registrable** domain, not a subdomain of the app — that is what makes it impossible for an artifact to receive an app cookie" ([artifacto](https://github.com/igorkasyanchuk/artifacto)).
- **When cross-site partitioning is too strong.** Vivari shows a cross-site boundary can be *too* strong: Chrome storage partitioning stopped a popped-out preview tab from reaching its Service Worker bridge. The fix there was two subdomains of one domain, which is acceptable "for trusted first-party code", while "for untrusted code at scale you want the cross-site boundary" ([Vivari](https://vivari.run/blog/three-ways-to-isolate-a-preview)).
- **Safari and cross-site cookies.** Safari blocks cookies for cross-site resources by default ([WebKit, 2020](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/)). So any design that depends on a cookie inside a **cross-site iframe** will fail on iPhones. This matters for family members on phones.

### 1.4 Cloudflare specifics

- **Custom Domains:** "do not support wildcard DNS records". Universal SSL "covers the apex and one level of subdomain only" ([CF Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)).
- **Routes:**
  - Routes support `*` (for example `https://*.example.com/images/*`).
  - There are no infix wildcards.
  - The most specific route wins ([CF Routes](https://developers.cloudflare.com/workers/configuration/routing/routes/)).
  - Vivari adds that the hostname wildcard has to be a prefix, so it uses a suffix marker (`*-vv.example.com/*`) and packs everything into one label to stay on free TLS ([Vivari](https://vivari.run/blog/three-ways-to-isolate-a-preview)).
- **Plannotator's layout:**
  - one D1 database and one private R2 bucket;
  - one application custom domain;
  - "one proxied wildcard DNS record and Worker route for version content";
  - "Cloudflare custom domains cannot provide the required wildcard content host by themselves"

  ([artifact-server CF deploy](https://github.com/plannotator/artifact-server/blob/main/deploy/cloudflare/README.md)).
- **Access cookies.** The `CF_Authorization` application token "is stored as a cookie on the protected domain". Wildcard-subdomain apps cannot get pre-emptive cookies ([CF authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/)).
- **Access Bypass.** It "does not enforce any Access security controls and requests are not logged". Cloudflare suggests Service Auth when you need logging ([CF Access policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)).

### 1.5 Browser-side controls

**iframe `sandbox`** ([MDN iframe](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)):
- Combining `allow-scripts` and `allow-same-origin` on a same-origin embed is "strongly discouraged", because the frame can then remove its own sandbox.
- Popups inherit the sandbox.
- Top navigation is blocked unless `allow-top-navigation*` is set.

**Opaque origin.** Without `allow-same-origin` the frame gets an opaque origin, with these effects:
- `localStorage`, `sessionStorage` and IndexedDB stop working ([artifacto](https://github.com/igorkasyanchuk/artifacto); [Datasette Apps](https://simonwillison.net/2026/Jun/18/datasette-apps/)).
- The page must persist state through the bridge.

**CSP via `<meta>` in srcdoc.**
- A `<meta http-equiv="Content-Security-Policy">` at the top of the iframe content cannot be removed or weakened by later script. Simon Willison tested this in Chromium and Firefox ([Simon Willison](https://simonwillison.net/2026/Apr/3/test-csp-iframe-escape/), [research repo](https://github.com/simonw/research/tree/main/test-csp-iframe-escape)).
- Datasette Apps uses `<iframe sandbox="allow-scripts" srcdoc>` with:

  ```
  default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:
  ```

  ([Simon Willison](https://simonwillison.net/2026/Jun/18/datasette-apps/)).

**CSP via header with the `sandbox` directive.**
- coda0 open-artifacts serves content with `Content-Security-Policy: sandbox allow-scripts ...; default-src 'none'`, plus `connect-src 'none'`, `nosniff` and `Referrer-Policy: no-referrer`. This gives artifacts an opaque origin ([open-artifacts](https://github.com/coda0HQ/open-artifacts)).
- web.dev says CSP `sandbox` alone is "likely a sufficient solution" if Spectre and renderer-compromise attacks are out of scope ([web.dev](https://web.dev/articles/securely-hosting-user-data)).

**MCP Apps default CSP** (official MCP extension, spec 2026-01-26). Hosts MUST apply this when a resource declares nothing:

```
default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'
```

Hosts "MUST NOT allow undeclared domains" ([ext-apps spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)).

**Navigation as an exfiltration channel.**
- CSP `navigate-to` was removed from the CSP spec. Chromium then removed its implementation code, and the same issue notes that Safari and Firefox do not support it ([Chromium issue 40918092](https://issues.chromium.org/40918092)).
- artifacto: "One thing no policy can stop: an artifact navigating its own frame… a URL is a channel that can carry data out." The iframe `sandbox` attribute only bounds what the destination page can do ([artifacto](https://github.com/igorkasyanchuk/artifacto)).
- **Uncertain / to test:** a search snippet of a Kenton Varda X thread suggests setting CSP `frame-src` on the *parent* to stop child frames from navigating away ([X thread](https://x.com/KentonVarda/status/1956103936861200687); only the question was retrievable). If that works, it is an extra reason to keep agent code inside a frame rather than at top level.

**Permissions-Policy.**
- An empty allowlist `feature=()` disables a feature in top-level and nested contexts ([MDN Permissions-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Permissions-Policy)).
- Deny camera, microphone, geolocation and similar by default.
- The MCP Apps spec maps declared `permissions` to the inner iframe's `allow` attribute ([ext-apps spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)).

**COOP, COEP and CORP.**
- web.dev lists `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` as defense in depth for user content, plus `Cross-Origin-Resource-Policy: same-site` for inactive content ([web.dev](https://web.dev/articles/securely-hosting-user-data)).
- COEP `require-corp` blocks third-party subresources that don't opt in ([here.now docs](https://here.now/docs)). Avoid it unless needed.

**`frame-ancestors`.**
- Pin it to the shell origin, or set `'none'` for raw endpoints ([web.dev](https://web.dev/articles/securely-hosting-user-data); Claude's value per [Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)).

### 1.6 Where authority lives: three options

**Constraints each option has to survive:**
- **(a) Safari blocks cross-site cookies in frames** ([WebKit](https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/)).
- **(b) An opaque origin kills browser storage** ([artifacto](https://github.com/igorkasyanchuk/artifacto)).
- **(c) Preview bots GET the link**, so no single-use exchange and no GET side effects ([Safeguard](https://safeguard.sh/resources/blog/a-link-is-fetched-before-anyone-clicks-it)).
- **(d) A fragment never reaches the server** ([Excalidraw](https://plus.excalidraw.com/blog/end-to-end-encryption)).

| Option | How | Pros | Cons / which constraints bite |
|---|---|---|---|
| **A. Token visible to page JS** | The page loads top-level at `<id>.<content-domain>/#k=…`. JS reads `location.hash` and calls same-origin `/api` with `Authorization: Bearer`. CSP `connect-src 'self'`. | Simplest. First-party, so (a) is not a problem. localStorage works. here.now Site Data has this shape, with same-origin `fetch` to `./.herenow/data/...` ([here.now](https://here.now/docs)). | Agent-written code holds the edit token. A prompt-injected page can exfiltrate it by self-navigation, since `navigate-to` is gone ([Chromium](https://issues.chromium.org/40918092)). The server must enforce view vs edit anyway. |
| **B. URL token exchanged for an HttpOnly host-only cookie on the per-artifact origin** | Plannotator: a bootstrap token, SHA-256 stored, bound to principal + version + content host, 2-minute expiry, exchanged **once**. It becomes a Secure, HttpOnly, host-only, SameSite cookie that expires after 15 minutes. "The clean content URL contains no credential." The content host accepts only GET/HEAD ([ADR 0002](https://github.com/plannotator/artifact-server/blob/main/project/spec/decisions/0002-shared-identity-and-private-content.md)). Google FileComp is similar ([Google 2012](https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html)). | Page JS cannot read the credential. The URL bar stays clean. | The single-use exchange conflicts with (c): a preview bot can burn the bootstrap. Plannotator mints bootstraps for *authenticated* principals, not for links shared in chat. The cookie must be first-party (top-level), otherwise (a) applies. JS still makes credentialed same-origin calls, so the page can *use* the authority even if it cannot read it. |
| **C. Trusted shell holds the token and bridges over MessageChannel** | The shell is served at `<id>.<content-domain>/` and reads `#k=`. It renders the agent's HTML in `<iframe sandbox="allow-scripts …">`, either by `src=` from a same-origin path with a header CSP `connect-src 'none'`, or by `srcdoc` with a meta CSP after stripping `#k=` from the shell URL (a sandboxed srcdoc frame can read the parent URL via `document.baseURI`, [Chromium 40058108](https://issues.chromium.org/issues/40058108)). The page calls `artifact.db.*` over a MessagePort, and the shell validates each call and makes it. Used by Datasette Apps ([post](https://simonwillison.net/2026/Jun/18/datasette-apps/)), artifacto "Saved state" ([README](https://github.com/igorkasyanchuk/artifacto)), AgentShelf ([GETTING_STARTED](https://github.com/AgentShelf-OSS/artifact-mcp/blob/master/GETTING_STARTED.md)) and the MCP Apps sandbox proxy ([spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)). Claude uses a parent bridge only for connector calls ([Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)). | The token never touches untrusted code. Per-operation allowlists (view link = read-only) are enforced in trusted code as well as on the server. Untrusted code gets no `fetch`/XHR/WebSocket. The shell is top-level and same-origin with `/api`, so (a) is not a problem, and the fragment token satisfies (c) and (d). | Opaque origin, so no localStorage (b); the bridge must offer storage. **C protects the token, not the data:** whatever the bridge hands the page can still leave by self-navigation (§1.5), unless the parent's `frame-src` blocks it (to test). The frame holds no credential, so uploads go through the bridge (File → shell → R2) and images come back as blobs (`img-src blob:`) or as unguessable per-image URLs allowed in `img-src` (inference). The bridge is new attack surface (see below). `history` API quirks: Datasette no-ops `history.back/forward/go` and mirrors fragment state ([datasette-apps README](https://github.com/datasette/datasette-apps)). Slightly more code. |

**Recommendation: C.** Serve the shell and the API from the same per-artifact origin. Carry the token in the fragment. Back it with server-side scope checks.

This is my synthesis. It is the only option that keeps the edit token away from agent-written code and also survives all four constraints. It does **not** stop exfiltration of data the page was given, so the owner still controls what an artifact may read. A could be offered as an explicit "trusted page" mode.

**postMessage / MessageChannel rules:**
- **Validate the sender and the message.** MDN: always verify the sender via `origin` and "possibly `source`", always validate message syntax, never use `*` as targetOrigin when you know the target ([MDN postMessage](https://developer.mozilla.org/en-US/docs/Web/API/Window/postMessage)).
- **Opaque-origin consequences.** With an opaque-origin child, `event.origin` is `"null"`, so the **shell must check `event.source === iframe.contentWindow`**. The child has to post to `*` because "an opaque origin cannot name itself". artifacto and AgentShelf both send `window.parent.postMessage(message, "*")` ([artifacto](https://github.com/igorkasyanchuk/artifacto), [AgentShelf](https://github.com/AgentShelf-OSS/artifact-mcp/blob/master/GETTING_STARTED.md)).
- **Move to a MessageChannel after a handshake.** Do one handshake via `postMessage`, then transfer a port and use only the port. Datasette ported to `MessageChannel()` "for defense in depth" ([Simon Willison](https://simonwillison.net/2026/Jun/18/datasette-apps/)).
- **The ChatGPT lesson (Parameter Labs, fixed 2026-10-26):** the preview sandbox itself held. But a *third-party library in the parent page* (MathLive) accepted `postMessage` from any origin, with no approved-window check, and wrote the payload with `innerHTML`. That let an attacker inject an **unsandboxed** iframe with chatgpt.com's identity, and from there take over accounts via a share link ([Parameter](https://www.parameter.ai/labs/we-found-a-gap-at-openai), [Simon Willison](https://simonwillison.net/tags/sandboxing/)).
  - **Rule:** the shell should be tiny and contain no third-party scripts that register `message` listeners.
  - Never `innerHTML` bridge payloads.
  - Use one schema-validated dispatcher.
- **Reconciling MCP Apps' `allow-same-origin`.** The MCP Apps sandbox proxy MUST have `allow-scripts allow-same-origin`, but it MUST be on a *different origin from the host* ([spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)). MDN's warning only applies when the embed is same-origin with its embedder ([MDN iframe](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe)). In option C the shell is top-level, and the *inner* frame must not get `allow-same-origin`, because it shares the shell's origin.
- **Standardisation opportunity.** MCP Apps defines the View↔host bridge as JSON-RPC 2.0 over `postMessage`, with `ui/initialize` and related methods ([spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)). Modelling the page API on it would let the same HTML also render as an MCP App (`ui://`, `text/html;profile=mcp-app`) inside MCP hosts. **Uncertain:** which Claude/Gemini clients render MCP Apps was not checked here.

### 1.7 Where to carry the token

**Fragment (`#k=`): recommended for share links.**
- Not sent to the server ([Excalidraw](https://plus.excalidraw.com/blog/end-to-end-encryption)).
- Never in `Referer` ([MDN Referer](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Referer); the [W3C Referrer Policy](https://www.w3.org/TR/referrer-policy/) strip algorithm sets the fragment to null).
- Never in Worker or CDN logs, since no HTTP request carries it. Chat apps and their preview services still see the full link text, fragment included, and some preview servers execute page JavaScript ([Mysk 2020](https://mysk.blog/2020/10/25/link-previews/)).
- It does still appear in the address bar, browser history and history sync, and page JS can read it ([W3C §4.1](https://www.w3.org/TR/capability-urls/)).

**Query or path (`?k=` or `/s/<token>`).**
- Sent to the server, so it ends up in logs and in what link previews fetch ([W3C §4.1](https://www.w3.org/TR/capability-urls/)).
- Exposed via `Referer` when a page links out. The browser default is `strict-origin-when-cross-origin`, which sends only the origin cross-origin ([MDN Referrer-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Referrer-Policy)). But agent-written HTML can override the policy with a `<meta>`, so don't rely on the default.
- Anvilnine/artifacts uses `?k=` signed capability links, with rotation to revoke ([anvilnine/artifacts](https://github.com/anvilnine/artifacts)).

**Hiding the URL.** W3C suggests `history.replaceState()` to hide a capability URL, but notes it breaks bookmarking unless the URL is restored on unload ([W3C §5.3](https://www.w3.org/TR/capability-urls/)). Strip the fragment with `replaceState` before mounting a `srcdoc` frame, and keep the token in shell memory or `sessionStorage`. A sandboxed srcdoc frame can read the parent's URL via `document.baseURI` ([Chromium 40058108](https://issues.chromium.org/issues/40058108)). Whether `baseURI` includes the fragment was not separately verified, so assume it does. If the frame is loaded by `src=` from its own path, that leak doesn't apply, but stripping still keeps the token out of the address bar. The cost is that the stripped URL can't be bookmarked.

**WebSocket auth.** The browser `WebSocket` constructor takes only `url` and `protocols`, with no custom headers ([MDN WebSocket](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket/WebSocket)). So authenticate in the first message, or with a short-lived ticket from a POST, rather than putting the long-lived token in the WS query string. This is my inference.

### 1.8 Risk that remains after isolation: content, not exfiltration

Pluto found that the sandbox held. The surviving risk is:
- "unreviewed HTML and script… carrying the credibility" of the domain;
- secrets pulled into the page by prompt injection: 10 of 85 attempts embedded `.env.local` into a hidden `<script>`.

"A control that lives in model judgment has a success rate, not a state" ([Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)).

Datasette Apps lesson: letting non-admins allow-list CSP hosts lets an app read all data and send it to that host. Datasette restricted CSP-origin editing to a dedicated permission ([Simon Willison](https://simonwillison.net/2026/Jun/18/datasette-apps/)).

**Rule:** the CSP allow-list for an artifact is set by the owner, not by the agent's HTML.

---

## 2. Capability URLs ("anyone with the link")

### 2.1 W3C TAG "Good Practices for Capability URLs"

**Status:** First Public Working Draft, 18 Feb 2014, "towards a TAG Finding. It is not expected to become a Recommendation" ([W3C](https://www.w3.org/TR/capability-urls/)).

**Key points** ([W3C](https://www.w3.org/TR/capability-urls/)):
- **Risk of exposure is "very high"** ([§4.1](https://www.w3.org/TR/capability-urls/)). Capability URLs leak through:
  - URL bars, server logs and browser history;
  - `Referer`;
  - third-party scripts;
  - history sync and toolbars;
  - ISPs and webmail;
  - URL shorteners;
  - and from there into search engines.
- **Detection is hard; revocation is coarse** ([§4.2–4.3](https://www.w3.org/TR/capability-urls/)). Allow *multiple* URLs per capability so one leaked URL can be revoked alone.
- **Recommendations** ([§5.1](https://www.w3.org/TR/capability-urls/)):
  - https only;
  - URLs should **expire**;
  - no third-party links or scripts on such pages, or `rel="noreferrer"` on links;
  - the owner can revoke, with multiple URLs per resource;
  - list the capability *path* (not individual URLs) in robots.txt;
  - **GET must not have side effects**;
  - return 404/410 after expiry.
- **Design** ([§5.2](https://www.w3.org/TR/capability-urls/)): unique and unguessable ("such as a UUID"). The draft gives no bit count.
- **UI** ([§5.3](https://www.w3.org/TR/capability-urls/)): tell users what a holder of the link can do.
- **Canonical URL** ([§5.4](https://www.w3.org/TR/capability-urls/)): have one canonical URL per resource. Capability URLs should 301 to it if the resource goes public.
- **Use cases** ([§3.1.2](https://www.w3.org/TR/capability-urls/)): different URLs for different people, and different URLs per action (edit, comment, view).

### 2.2 Token entropy and storage

- **RFC 6749 §10.10** (OAuth tokens, by analogy): guessing probability "MUST be less than or equal to 2^(-128) and SHOULD be less than or equal to 2^(-160)" ([RFC 6749](https://www.rfc-editor.org/rfc/rfc6749.html)). This is the source for the "128+ bits" figure.
- **OWASP:** session IDs need "at least 64 bits of entropy", from a CSPRNG ([OWASP Session Management](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html)). OWASP's reset-token guidance: CSPRNG, single use, expiry, `Referrer-Policy: no-referrer` ([OWASP Forgot Password](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html)).
- **For comparison:**
  - coda0 open-artifacts IDs are "12-char crypto-random" ([open-artifacts](https://github.com/coda0HQ/open-artifacts)). That is about 71 bits with base62 or 72 bits with base64url; the alphabet isn't stated. It is fine as an unlisted ID, while edit rights use a separate `writeToken`.
  - A UUIDv4 has 122 random bits (standard UUID layout; not fetched here).
- **Recommendation:** at least 128 random bits (22 base64url characters), and store only the SHA-256. Both coda0 (`writeToken`, "only its SHA-256 is stored") and plannotator ("SQLite stores token digests, never raw…") do this ([open-artifacts](https://github.com/coda0HQ/open-artifacts), [ADR 0002](https://github.com/plannotator/artifact-server/blob/main/project/spec/decisions/0002-shared-identity-and-private-content.md)).

### 2.3 View vs edit links, revocation, rotation, expiry: what others do

- **Google Drive.** General access is either "Restricted" or "Anyone with the link", combined with one role: Viewer, Commenter or Editor ([Google Drive help](https://support.google.com/drive/answer/2494822)). That is one link per role, so revoking means switching to Restricted.
- **Doodle.** A *participation* link and a separate *administration* link ([W3C §2.5](https://www.w3.org/TR/capability-urls/)).
- **Figma.** Password-protected files on paid plans. Link expiration is Enterprise-only ([Figma help](https://help.figma.com/hc/en-us/articles/360040531773-Share-files-and-prototypes)).
- **Excalidraw+.** Read-only presentation links use a separate `/p/readonly/<id>` path ([example link](https://link.excalidraw.com/p/readonly/aBWlNjEckdUlrszwwo6V)†). The full Excalidraw+ sharing model was not researched. tldraw's link-role model was not verified.
- **anvilnine/artifacts.**
  - Private by default, shared via a signed `?k=` capability link "you can rotate to revoke".
  - Can be switched to public or password.
  - Unguessable slugs and `noindex` everywhere.
  - API keys scoped `read` / `publish` / `full` with optional expiry.

  ([anvilnine/artifacts](https://github.com/anvilnine/artifacts)).
- **agent-docs.** Default share scope is "one snapshot for seven days". You create independent links per reviewer, each rotated or revoked separately ([balck3py/agent-docs](https://github.com/balck3py/agent-docs)).
- **here.now.** Access modes are `anyone_with_link`, `password` and `restricted` (email allowlist). Anonymous sites expire after 24 hours ([here.now docs](https://here.now/docs)).
- **Suggested model for this project** (synthesis):
  - an `artifact` has many `grants`, each with: token hash, role (`view` | `edit`), label ("Alice phone"), created, expires, last-used, revoked;
  - the MCP tools `share_create` / `share_list` / `share_revoke` are owner-only;
  - the owner UI sits behind Access.

### 2.4 Leakage channels and mitigations

**Link-preview bots.** Most important for "send in Telegram/WhatsApp".

- **Slack** ([Slack robots](https://api.slack.com/robots)):
  - `Slackbot-LinkExpanding 1.0` fetches the page and media;
  - `Slack-ImgProxy` fetches images;
  - results are cached about 30 minutes;
  - "We do not currently honor `robots.txt` files".
- **Server-side vs sender-side previews ([Mysk, 2020](https://mysk.blog/2020/10/25/link-previews/)):**
  - Previews generated by a server: Discord, Facebook Messenger, Google Hangouts, Instagram, LINE, LinkedIn, Slack, Twitter, Zoom.
  - Generated by the sender's device: iMessage, WhatsApp, and Signal when previews are on ([Mysk](https://mysk.blog/2020/10/25/link-previews/)).
  - Either way, the URL is GET-fetched before anyone clicks.
- **2026 summary** ([Flyn, verified Sep 2026](https://www.flyn.to/blog/link-preview-bot-fetches-per-share)):
  - WhatsApp documents a `WhatsApp/2.x` user agent with a 10-second window.
  - Telegram publishes nothing about its fetcher.
  - Apple Messages builds the preview on-device, borrowing the `facebookexternalhit`/`Twitterbot` tokens.
  - Slack and Teams cache for about 30 minutes.
  - **Uncertain:** WhatsApp's current behaviour (sender device vs Meta servers) differs between Mysk 2020 and Flyn 2026.
- **One-time links get consumed.** "That fetch consumes a single-use link or a time-limited token just as effectively as the intended recipient would have." Design so "the link itself grants nothing directly" ([Safeguard](https://safeguard.sh/resources/blog/a-link-is-fetched-before-anyone-clicks-it)).
- **Agents posting links.** Unfurling of links that agents post is a known data-exfiltration channel ([Embrace The Red](https://embracethered.com/blog/posts/2024/the-dangers-of-unfurling-and-what-you-can-do-about-it/)).
- **Mitigations:**
  - With a fragment token, a plain HTTP fetcher only sees the generic shell. But the chat provider has the full link text, and Instagram and LinkedIn preview servers were found running page JS for at least 20 seconds ([Mysk 2020](https://mysk.blog/2020/10/25/link-previews/)). So treat the link as possibly opened by a robot: no writes on load, and writes only after a user gesture (inference).
  - Keep `<title>` and OG tags generic. Never put artifact data into server-rendered metadata.
  - No state changes on GET ([W3C §5.1](https://www.w3.org/TR/capability-urls/)).
  - coda0 deliberately renders OG cards ([open-artifacts](https://github.com/coda0HQ/open-artifacts)). With private personal data, decide whether you want that.

**Search indexing.**
- `X-Robots-Tag: noindex` works as a header, and `none` = `noindex, nofollow` ([Google Search Central](https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag)).
- If robots.txt disallows a URL, "any information about indexing or serving rules will not be found and will therefore be ignored" ([Google Search Central](https://developers.google.com/search/docs/crawling-indexing/robots-meta-tag)).
- This **conflicts** with the W3C draft's robots.txt advice. Reconciled rule: send `X-Robots-Tag: none` on all content and do not robots.txt-disallow it. The fragment token means a crawler can only ever reach the token-less shell anyway.
- Pluto saw that claude.ai's free-plan public artifacts were indexed because they lacked both ([Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)).

**Referer.** Send `Referrer-Policy: no-referrer` ([OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Forgot_Password_Cheat_Sheet.html), [open-artifacts](https://github.com/coda0HQ/open-artifacts)). Remember that page HTML can override it, which is one more reason for fragment tokens ([MDN Referrer-Policy](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Referrer-Policy)).

**Prefetch.**
- Browsers send `Sec-Purpose: prefetch` for `<link rel=prefetch>` and speculative fetches ([MDN Sec-Purpose](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Sec-Purpose)).
- Another reason GETs must be side-effect-free.
- Optionally answer `Sec-Purpose: prefetch` requests with a non-cacheable response.

**History, sync and extensions.** Unavoidable for any capability URL ([W3C §4.1](https://www.w3.org/TR/capability-urls/)). Mitigate with:
- per-person tokens;
- expiry;
- "last used" visibility for the owner;
- quick revoke.

**Detection.** Log the token ID (not the token), IP, user agent and time per request, and surface unexpected clients ([W3C §4.2](https://www.w3.org/TR/capability-urls/)). Access Bypass won't log this for you ([CF](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)).

---

## 3. Existing analogs (2025-2026)

**Search coverage.** About 14 Firecrawl searches covered: "self-hosted claude artifacts", "artifacts mcp server", "publish html mcp", mcp-ui/MCP Apps, Val Town MCP, here.now, htmlhost, Cloudflare Artifacts, "artifacts with a backend", and "window.storage" clones.

**Gap.** None of the results combines all of:
- anonymous-link **editing** of shared data;
- **live sync** across viewers;
- **MCP read-back** of that data.

This is "not found in these searches", not "doesn't exist". The closest on data are artifacto (saved state), here.now Site Data and AgentShelf (viewer state + live data). The closest on Cloudflare security layout is plannotator.

### 3.1 Comparison table

| Project | What it does | Storage / sync / auth | Licence | Activity (as of 2026-12-20) | Reuse or inspiration |
|---|---|---|---|---|---|
| **plannotator/artifact-server** ([GitHub](https://github.com/plannotator/artifact-server)) | Self-hosted "alternative to Claude Code artifacts". MCP server plus skill, versions, comments, review/interact mode. | Cloudflare deploy uses D1 + R2. One trusted app origin plus one isolated **wildcard content domain**. Private content uses version-scoped bootstrap → HttpOnly cookie ([ADR 0002](https://github.com/plannotator/artifact-server/blob/main/project/spec/decisions/0002-shared-identity-and-private-content.md)). Login via WorkOS/OIDC (incl. Cloudflare Access, not live-verified per their docs) ([CF deploy](https://github.com/plannotator/artifact-server/blob/main/deploy/cloudflare/README.md)). The content host is GET/HEAD only, so there is **no page data API**. | MIT or Apache-2.0 | 392★, 61 forks, 16 contributors, v0.2.0 released 2026-12-16 | **Best reference for the Cloudflare security layout.** Could be forked for publish, versioning and comments, but the data, sync and capability-link editing would have to be added. Team-oriented, so heavier than needed. |
| **coda0HQ/open-artifacts** ([GitHub](https://github.com/coda0HQ/open-artifacts)) | Self-hosted Claude Code Artifacts **on Cloudflare** (Workers + D1 + R2). Agent skill plus CLI with a recipe-based build. | 12-character IDs, hashed per-artifact `writeToken`, optional `CREATE_TOKEN`. CSP `sandbox` header (opaque origin, `connect-src 'none'`). Client-side AES-GCM password encryption. OG card rendering. Optimistic concurrency via `baseVersion` → 409. No data API, no MCP server (REST plus skill). | MIT | 88★, last commit about Oct 2026 | Closest **stack**. Its Worker code for publish, versions, CSP and tokens can be reused. Inspiration for the password mode. |
| **Datasette Apps** ([GitHub](https://github.com/datasette/datasette-apps), [post](https://simonwillison.net/2026/Jun/18/datasette-apps/)) | HTML apps inside Datasette with SQL read and **stored write queries**. Agents create apps via Datasette Agent. | `srcdoc` sandbox plus meta CSP plus a **MessageChannel bridge** (`datasette.query()`, `datasette.storedQuery()`). Allow-listed writes. CSP-origin edits are a privileged permission. | Apache-2.0 | 46★, 140 commits, 0.4a0 (Nov 2026) | **Best design reference for the page↔data bridge and permissioned writes.** Python/SQLite, not Cloudflare. No live sync. |
| **here.now** ([docs](https://here.now/docs)) | Hosted instant hosting for agents (skill plus REST). Per-site origin `<slug>.here.now`. | **Site Data**: a `.herenow/data.json` manifest declares up to 10 collections with typed fields, per-operation `access` (`public` or `owner`), and `rateLimit`. Same-origin browser endpoints `./.herenow/data/:collection`, plus an owner API with an API key for agents. Access modes: link, password, restricted. Docs say no public MCP/OAuth and show no realtime. | Proprietary, hosted | Active | **Inspiration for the data API shape:** declarative collections plus per-op rules plus an owner/agent API. Not self-hostable. |
| **artifacto** ([GitHub](https://github.com/igorkasyanchuk/artifacto)) | Anonymous HTML hosting for agents. Links expire after 14 days. Click-to-comment. | Rails + Postgres + Redis. **Separate registrable content domain, one origin per artifact.** **Saved state** via `window.artifacto` and a postMessage bridge, stored as jsonb (64 KB cap). Anyone with the link can read and change state; replacing it wholesale needs the edit token. Documents the navigation-exfil limit. | MIT | 2★, 39 commits, active Dec 2026 | Very close in concept, with a **well-reasoned README**. Inspiration only (Rails). |
| **AgentShelf-OSS/artifact-mcp** ([GitHub](https://github.com/AgentShelf-OSS/artifact-mcp)) | Self-hosted MCP server plus gallery. | Rust/Axum + SQLite. Viewers sit behind **Cloudflare Access**. Revocable public links. **Viewer state bridge** (org or viewer scope, `state:hello`/`state:ready` over postMessage) ([GETTING_STARTED](https://github.com/AgentShelf-OSS/artifact-mcp/blob/master/GETTING_STARTED.md)). Live-data sources, Web Push reminders. | Apache-2.0 | 2★, 421 commits, active Dec 2026 | Feature set is closest to what you want (state, live data, Access). Tiny community and container-based. Inspiration. |
| **anvilnine/artifacts** (formerly kuyazee) ([GitHub](https://github.com/anvilnine/artifacts)) | Self-hosted publishing for HTML, JSX, Markdown, zip and builds. Built-in MCP. | Files, S3, git or Postgres. Scoped API keys with expiry. `?k=` capability links with rotation. noindex. | MIT | 13★, 284 commits | Inspiration for the link and key model. |
| **lexmount/artifact-site** ([GitHub](https://github.com/lexmount/artifact-site)) | Team home for AI pages. CLI plus remote MCP. Sandboxed, versioned links. | Postgres (per commits). | MIT or Apache-2.0 | 48★, active Dec 2026 | Inspiration. |
| **andidev30/the-artifact** ([listing](https://mcpmarket.com/server/the-artifact), [GitHub](https://github.com/andidev30/the-artifact)) | Self-hostable MCP publishing for HTML pages. Gallery with headless-Chromium thumbnails, organisations, one persistent link per page with version history and restore. | Sharing can be restricted, org-wide, public, or specific users by email. Sandboxed execution. Storage stack not stated in the listing. | Not stated in the listing | Listing shows 0 GitHub stars | Inspiration only. |
| **emaxe/open-artifacts**, **javimosch/machin-hart**, **kdowding/Stela**, **balck3py/agent-docs** ([1](https://github.com/emaxe/open-artifacts), [2](https://github.com/javimosch/machin-hart), [3](https://github.com/kdowding/Stela), [4](https://github.com/balck3py/agent-docs)) | Smaller self-hosted publishers: sandboxed iframes, CSP, OAuth device flow or MCP OAuth, revocable links. | SQLite/S3/Docker. Stela uses Node `node:sqlite` plus an opaque-origin `default-src 'none'` iframe. | MIT / MIT / MIT / Apache-2.0 | 5★ / 2★ / 1★ / 0★ | Inspiration only. |
| **MCP Apps** (official MCP extension, spec 2026-01-26) ([spec](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx)) | Standard for MCP servers to ship interactive HTML (`ui://`, `text/html;profile=mcp-app`) rendered by hosts. | Sandbox proxy on a different origin, CSP built from declared `connectDomains`/`resourceDomains`, JSON-RPC over postMessage, optional dedicated `domain` (for example `{hash}.claudemcpcontent.com`). | Spec (open) | Official | **Adopt its message protocol and CSP vocabulary** for the bridge. It is not a hosting service. |
| **Cloudflare Artifacts** ([docs](https://developers.cloudflare.com/artifacts/)) | "Versioned storage that speaks Git": a Git repo per task. "Available on all plans" per the docs (plannotator calls it closed beta, so the docs are newer). | Git-compatible repos with a Workers API. | Cloudflare product | GA per the docs | **A name collision, not an analog.** It could back version history (plannotator has optional support). |
| **Val Town MCP** ([docs](https://docs.val.town/guides/prompting/mcp)) | Lets agents create and deploy vals (`*.web.val.run`). | Hosted. | Proprietary | **Shutting down on Jan 10, 2027** ([docs.val.town](https://docs.val.town/)) | Don't build on it. |
| **Hosted "publish HTML" MCPs**: stacktr.ee, htmldrop, Publee, shipstatic, SendPage, HTMLPub (LeadPages), loveholidays/mcp-html-share (GCS), mcp-html-sync-server (WebSocket hot reload) ([stacktr.ee](https://stacktr.ee/mcp-publish-html), [htmldrop](https://github.com/vin-spiegel/htmldrop), [publee](https://github.com/publee-dev/mcp), [shipstatic](https://github.com/shipstatic/mcp), [htmlpub](https://github.com/LeadPages/htmlpub-mcp), [mcp-html-share](https://github.com/loveholidays/mcp-html-share), [html-sync](https://mcpmarket.com/server/html-sync)) | Publish an HTML page and get a link. | Mostly static. html-sync pushes HTML updates live but has no data model. Details are from listings and snippets, not audited. | Various | Various | Not reusable for data/sync. Shows the "publish" tool surface agents expect. |

**Not found or not verified:**
- A project literally named "htmlhost". The search returned host-html and htmlpub instead.
- The Reddit "Artifacts with a backend…" MCP project: only the title snippet was retrievable, and the repo was not identified ([search result](https://www.reddit.com/r/ClaudeAI/comments/1ygmp4y/artifacts_with_a_backend_an_open_source_mcp/)).

### 3.2 Reading of the landscape

- Almost every self-hosted analog converges on the same core:
  - separate content origin (or CSP `sandbox` / opaque origin);
  - little or no network from artifact code (Claude allows only the artifact's own origin; here.now allows same-origin data calls);
  - unguessable link plus hashed write token;
  - versions with the same URL.
- Persistence, where it exists, goes one of two ways: through a parent/shell bridge (artifacto, AgentShelf, Datasette; Claude for connector calls), or through same-origin endpoints on a per-site origin (here.now Site Data). Sources are in the table above.
- None of the projects above has Durable Objects-style live multi-user sync of page data (mcp-html-sync pushes HTML, not data). Building that part (DO per artifact plus WebSocket, with the shell relaying to the sandboxed frame) is new work.

---

## 4. Uncertainties and open questions

- **Claude's CSP** comes from a third-party write-up and the quote is truncated ([Pluto](https://pluto.security/blog/inside-claude-artifacts-how-your-agent-publishes-to-the-web/)). Anthropic's own docs only confirm the sandboxed `*.claudeusercontent.com` origin.
- **ChatGPT's sandbox host** (`web-sandbox.oaiusercontent.com`) rests on a community thread and a search snippet. The PSL wildcard `*.oaiusercontent.com` is verified.
- **Parent `frame-src` as a block on child self-navigation** is unverified. Test it in Chrome, Safari and Firefox before relying on it.
- **WhatsApp preview generation** (device vs server) has inconsistent sources. Telegram's fetcher is undocumented. Test with your own links and logs.
- **Same-site siblings.** Per-artifact subdomains of a non-PSL domain are same-site siblings. That is acceptable for a personal, single-author system if no cookies are set on the content domain. It would not be enough for a multi-tenant product.
- **MCP Apps support** in claude.ai, Claude mobile, Claude Desktop and Gemini clients was not checked in this pass.
- **srcdoc and `document.baseURI`.** That a sandboxed srcdoc frame can read the parent URL is confirmed as Chromium "intended behavior" ([Chromium 40058108](https://issues.chromium.org/issues/40058108)). Whether the fragment is included was not tested, so treat it as included.
- **Preview renderers running JS.** The Instagram/LinkedIn finding is from 2020 ([Mysk](https://mysk.blog/2020/10/25/link-previews/)); current behaviour of Telegram and WhatsApp preview services is unknown.
- **Star and commit counts** come from GitHub pages scraped on 2026-12-20.
