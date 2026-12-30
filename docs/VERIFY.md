# kartka: open live checks

The tests run the Worker in workerd and the browser code in happy-dom. The browser probe runs headless Chromium on a
desktop (`docs/DEV.md` 2). The checks below need what those cannot give: the live deployment, real phones, other
browsers, the chat hosts, or a person who reads the words. The design marks the same points **[to verify]**
(`docs/ARCHITECTURE.md`, mostly section 15).

- Run a check after the release that ships its feature. Use only test cards and test links, and put them in the
  trash afterwards.
- When a check passes, delete its line here and make the **[to verify]** text in ARCHITECTURE a fact. When it fails,
  tell the owner before the feature is used there.
- "Phones" means an iPhone (Safari, and the link as a Home Screen app) and an Android phone (Chrome). "Desktop" means
  Safari and Firefox on a computer; Chromium is covered by the probe.

## After each release

- **V1. Smoke on the live host.** Wait about 45 s after `pnpm release`, then run the smoke test with a real Access
  token (`docs/DEV.md` 5). Every line is PASS. A FAIL right after a release can be a server with the old version:
  run it once more before you look for a bug. Smoke reads and writes the owner routes on its own card: the token
  request, the links list, the 404 for another `Origin`, COOP, and a link made, extended by a day and revoked.
- **V2. The owner by hand.** On a phone and on a computer, open one of your cards by `/open/<id>`. Open the share
  panel, make a link, copy it, open it in a private window, then revoke it: the private window shows "This link
  doesn't work." at once.

## The share panel

- **V3. The opens count.** The count comes from Analytics Engine, which no test and no probe has: the tests use a
  fake binding. Open a new test link 3 times in a private window. Some minutes later, the link screen shows
  "Opened 3 times" («Відкрито 3 рази»), and `link_log` lists the same 3 opens.
- **V4. The sheet on phones.** The sheet follows the finger on glass, and a swipe up closes it. Check the keyboard
  over the name field, the page under the sheet that must not scroll, the safe areas, and the close animation.
  At 320 px the form needs a scroll before Create shows; record how it feels.
- **V5. The popover on a desktop.** It hangs under the chain button, Esc closes only the panel, and a click outside
  closes it. Check Safari and Firefox.
- **V6. The link request headers.** From the real owner's shell behind Access, on phones and desktop Safari:
  - The panel's POST sends `Sec-Fetch-Site: same-origin` and the shell's own `Origin`, and the GET passes. Record
    whether Safari sends `Origin: null` on a POST without `referrerPolicy: "strict-origin"` (`docs/DEV.md` 2, case 33).
  - Safari on iOS 16.0 to 16.3 sends no `Sec-Fetch-Site`: its POST passes on the `Origin` alone.
  - Access lets the request through with its cookie while the session lives. After the session ends, the panel
    gets Access's redirect (an opaque answer), not a page.

## Navigation on phones and desktop

- **V7. The tap's activation.** Open a card by link and tap a photo with `data-k-zoom`, then press Back: the photo
  closes and the card stays. The tap must make a pushed entry. If iOS does not pass the tap up from the frame, the
  fallback gate applies: two photos within 1 s, and the second replaces the first. Tap a `kartka:` link to another
  card: it opens in place. If that does nothing on iOS, tell the owner (ARCHITECTURE 15 names the way out).
- **V8. Back, swipe and Esc.** One Back, one iOS edge swipe or one Android back gesture closes exactly one view: a
  photo, a pushed view or a page dialog. With no view open, it leaves the card. On a desktop, Esc closes a photo and
  a pushed view, and does nothing on a page that calls `preventDefault()`. A card that opens a tab with
  `location.hash =` and closes it with `history.back()` stays after three rounds and the browser's Back.
- **V9. Reloads and versions.** Scroll a long card halfway and publish a new version: the card comes back at the same
  row, with no jump, and an open photo stays open. Do the same with a reload of the top page, more than 1 s after the
  last scroll. Then open two views, reload, and press Back twice: each press closes one view. Record whether the
  engine fires `popstate` or loads the shell page again, and whether a write made in `pagehide` holds.
- **V10. Between cards.** Open a list by a data link, scroll to the middle, type in a field, tap a `kartka:` link. The
  target opens in place with its mark; Back returns to the list at the same place with the word still there; Forward
  shows the target again. Also check: the first Back lands on the list (desktop Chrome's toolbar Back too); a link in
  a row that stops the click; Cmd-, Shift- and middle-click open nothing; a kept card keeps its scroll after a minute
  hidden and shows data changed meanwhile; a refused card shows the short note; reduced motion shows the mark with no
  fade; how the swipe back looks on iOS 16 and 17, which do not tell the page that they animate it.
- **V11. The owner's addresses.** Open `/open/<A>` and switch to B. The address bar shows `/open/<A>`, then
  `/open/<B>?via=<A>`. Share, copy, the history menu, autocomplete and synced tabs hold no `o…` and no `~`. On B,
  reload, then Back. Let the phone discard the tab, then come back. Record whether Access keeps `?via=`, the fragment
  and `history.state` through a sign-in, and whether a Home Screen app asks to sign in once on its first launch.
- **V12. The end screens.** After 12 h, or with the clock moved ahead, an owner page shows "Session ended" with
  "Sign in again". A revoked or forged link shows "This link doesn't work." at once, never "No connection.". In
  airplane mode a working link shows "No connection." after the retries, and comes back online.
- **V13. Outside links and downloads.** A plain outside link, one in a shadow root and a download link work as the
  probe's case 39 expects, in Safari and Firefox.

## The look on phones and desktop

- **V14. Dark mode.** A card with no colour scheme and no background shows the shell's dark canvas, not white, on iOS
  Safari and Android Chrome.
- **V15. Safe areas.** The padding of the page in landscape on an iPhone with a notch, and in a Home Screen app.
- **V16. The back pill and the end screens.** The pill's width moves a grid track and the end screen needs `:has()`.
  Check both in Safari and Firefox.
- **V17. Screen readers.** VoiceOver and TalkBack announce a toast that was hidden before it showed.
- **V18. Storage as in a browser.** Set a value with `localStorage` on a card by link, close the tab, open the link
  again: the value is there. A second tab of the same card gets the `storage` event. Record whether Safari keeps the
  value after a week without a visit (its tracking prevention can clear script storage).

## The chat hosts

Cards work on Android in Claude Duet and in the normal chat. Still open: claude.ai on the web, Claude Desktop
(macOS and Windows), iOS and an incognito chat.

- **V19. Blocking: the host ignores the page frame.** Before cards are used on a host, send from a test page
  `top.postMessage` of a `tools/call viewer_open` with another artifact's id, a `ui/message`, a `ui/open-link` and a
  `ui/request-display-mode`. Each must do nothing. If one works on a host, do not use cards there.
- **V20. A card mounts.** A card shows for the model-only tools, for `kartka_publish` and `kartka_show` only. A failed
  `kartka_publish` and every `kartka_edit` show none, and the card above shows the new version without a tap. If a
  card still shows after each `kartka_edit`, the client has the old tool list: connect the connector again.
- **V21. In the card.** A short page shows whole; a long one shows 500 px, the fade and "Open fully"; fullscreen
  scrolls. Writes show at once in the other cards and by link. CDN scripts, fonts and the page's images load
  (`resourceDomains`). A two-file page works, which tells whether the host honours `<base>` in the `srcdoc` frame.
  A photo upload works. `link_log` shows the card with via `chat`. Revoking the link ends its card. The back control
  closes an open photo, and a `kartka:` tap asks to open the browser.
- **V22. The socket's life.** The socket survives the app in the background and the card scrolled far away, or comes
  back on return. Record whether Claude refuses a call from the card to a model-only tool.

## Access and sign-in

- **V23. MCP clients.** claude.ai, the Claude apps, Claude Code and Gemini CLI connect through dynamic client
  registration and see the owner's email. Provision allows the callbacks of more clients too: ChatGPT, the Gemini
  app, Cursor, Grok, VS Code and GitHub Copilot, Perplexity, Mistral Le Chat, Microsoft 365 Copilot, Copilot Studio,
  Devin, Google Antigravity, and the local clients on localhost or `127.0.0.1`. A client is verified when its
  registration (`POST` to Access's registration endpoint) with its full `redirect_uris` array returns 201. Record
  each client that is verified, and each that Access refuses with 400 `invalid_redirect_uri`. Result 2026-12-28:
  201 for Claude, ChatGPT (both callbacks), the Gemini app (six patterns), Cursor, Grok, VS Code, Perplexity (eight
  hosts), Mistral, Microsoft 365 Copilot, Copilot Studio, Devin, Antigravity, Codex (`127.0.0.1` with no port), Claude
  Code and `http://[::1]/` (goose); 400 for an unlisted host. Registration is not a full sign-in: Copilot Studio and
  Microsoft 365 Copilot send no RFC 8707 `resource` and are not yet signed in end to end. The `Origin` allow-list on
  `/mcp` refuses none of them. They send
  `Mcp-Method` and `Mcp-Name`. A client that asks for `/.well-known/oauth-authorization-server` connects.
- **V24. An editor.** An editor added with `member` signs in on `/open/<id>` in a browser and opens the card.
- **V25. Access in front of the owner routes.** Provision prints no `WARNING   Access …` line, so Access answers no
  CORS preflight on `/mcp` and `/open/*`. Record how Access answers a preflight from another site on `/open/*`, and
  whether a member's MCP OAuth token sent as `Authorization: Bearer` with `Kartka-Request: links` on
  `GET /open/<id>` gets the list.
- **V26. Provision against the real API.** After the first real update of the Access application, it still has one
  `owners` policy with the same id. Record whether the live policy is reusable, and that provision's update of a
  reusable policy works.
- **V41. The signed-in address and the place** (decision 128). Open `/open/<id>` of a test card on a phone and on a
  computer: the address bar shows `/<slug>-<id>`. Open a view in the card: the address shows the place as a path.
  Reload: the same view. Paste the address with another place in the same tab: the card goes there, and Back comes
  back. In a private window with no session, open `/<slug>-<id>/<place>`: after the Access sign-in the card opens at
  the place (the shell sends `at`, because a fragment may not live through the sign-in pages). Record whether the
  fragment of `/open/<id>#<place>` lives through the sign-in. Before the deploy, keep a tab of a person's link open
  on the old release; after it, open a view in that tab: the address shows the place as a fragment (`#<place>`, the
  old shell's form), Back and Forward work, and a reload moves the place into the path (probe case 9 checks the view,
  Back and Forward of the old tab, in Chromium only). Known limit, not a fault: a person's link cut to 8 characters
  or fewer before its `.` (`/<id>/AbCd-EfG`) reads as a signed-in place and goes to the Access sign-in, not to the
  dead-link screen (ARCHITECTURE 9.17 item 7); a link cut after its `.` shows the dead-link screen.
- **V42. Copy and its toast** (decision 129). On an iPhone (Safari, and the Home Screen app) and an Android phone,
  tap Copy at a place: the clipboard holds the address with the place, and the toast names the place; «З початку»
  copies the address with no place. As an editor (not the author), Copy works the same.
- **V43. `kartka.share` on phones** (decision 130). On a test page with a Share button that calls `kartka.share()`
  in its click handler: on an iPhone and an Android phone the owner's tap opens the share panel and the focus is in
  it (a screen reader reads the panel); an editor's tap copies with the toast; a call from a timer does nothing.

## Frames and links

- **V27. Frame isolation.** In the frame, `document.referrer`, `document.baseURI` and `location.ancestorOrigins` hold
  no link token. Fonts, modules and `fetch` work from the opaque origin. Record whether the shell's `frame-src`
  stops the frame from moving to another site. `link.open` keeps the tap's activation, so the new window opens.
- **V28. Messengers.** Links on the deployment's domain get through the Telegram, WhatsApp and mail filters. The
  preview caches keep no text view: those answers are `no-store`.

## The platform, measured in production

- **V29. Durable Object costs.** One row written per document change. A hibernated DO bills no duration. The 50 s
  `ping` answered by `setWebSocketAutoResponse` is not billed as a DO request. The billed Worker requests per link
  open match ARCHITECTURE 11, with the two files answered 304 on a repeat visit. Record what the Rate Limiting
  binding costs.
- **V30. CPU and memory.** The publish extractor on real pages (a typical 31 KB page took 22 ms in tests). A 10 MB
  MCP publish stays under 128 MB. A large publish while uploads run gets the 503 busy error at worst. 100 copies of a
  25 MB file in one request stay within the limits. Many large uploads at once.
- **V31. The content host's cache.** A Range request that misses the cache gets 200 with the whole file: Safari still
  plays the video. A range past the end of a cached file gets 416. The live `Cache-Control` of `/shell.js` makes a
  load revalidate it. A publish warms the view cache through the Cache API on the `/mcp` custom domain.
- **V32. The image proxy.** HTMLRewriter decodes an attribute exactly once, as the workerd test pins. A
  `redirect: "manual"` fetch shows `Location` for all five codes. Record whether Cloudflare adds `CF-Worker` to the
  proxy's fetches. Sites that block bots (a common CDN, a news site, Wikimedia) give their images. A cached failure
  comes back with its real status, and `X-Kartka-Status` never reaches the browser. A body past 25 MB logs no more
  than the two known workerd lines. Chat hosts show proxied images. rt's image hooks work in Safari, with the
  camelCase style properties and the `video.poster` setter.
- **V33. The limits per link.** 61 `data.json` reads of one test link in a minute: the 61st gets 429. In the same
  minute, a follow through that link still answers 200, and a preview bot still gets the card's title.

## Uploads and media

- **V34. Files from real phones.** An iPhone JPEG and MOV, a Pixel Motion Photo, an Android MP4, and a WebM from
  `MediaRecorder` come out of the cleaner with no location and with their orientation.
- **V35. The sandbox upload.** A 25 MB PUT from the Claude Duet sandbox reaches `/up` once the domain is allowed.
  Record what it shows when the domain is not allowed (a proxy 403 or "connection refused", as the guide says).

## The translations

- **V36. A native review.** The chrome and the share panel are in English and 15 more languages:
  cs, de, es, fr, hu, it, ja, nl, pl, pt, ro, sk, tr, uk and zh (`apps/shell/i18n/` and
  `apps/shell/src/share/i18n/`). Claude wrote them. The owner checks Ukrainian. Each other language needs a native
  reader, on a phone at 320 px: the end screens and their "or press R" hint, the toast, the pill, and every word of
  the share panel, with the counts, dates and times that `Intl` makes.

## Watch in production

None of these is a bug. Watch that they stay rare.

- **V37.** A failed Space sync leaves a member's `kartka_list` row stale until the next publish, trash, restore or
  `member` call (ARCHITECTURE 15).
- **V38.** A `kartka_read` header lists at most 8 KiB of files; `files_more` counts the rest (ARCHITECTURE 7.1).
- **V39.** A saved content token reads the HTML and files of its version for up to 24 hours after its link ends or
  its member is removed (ARCHITECTURE 4.3, 4.6).
- **V40.** The strict count per link lives in the DO's memory. A slow trickle that lets the DO sleep between calls is
  not counted across the gap (ARCHITECTURE 9.10 step 10).
