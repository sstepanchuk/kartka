# ARCHITECTURE sections 13 and 14: the prototype and the stages (frozen)

Moved verbatim from `docs/ARCHITECTURE.md` at commit c0b41c4; not edited. Bare section numbers below mean sections
of `docs/ARCHITECTURE.md` as they were then. The prototype's checks that are still open are in `docs/VERIFY.md`.

---

## 13. Prototype (first step)

Goal: check everything marked **[to verify]** before we write the main code. The result is a table
"works / does not work" in `docs/SPIKE.md`.

| # | What we check | How | Success criterion |
|---|---|---|---|
| P1 | Access Managed OAuth | A Worker with a `whoami` tool on `kartka/mcp`; connect claude.ai (web), Claude iOS, Claude Code, Gemini CLI | All four see your email; Gemini CLI accepts `iss` from Access |
| P2 | Browser sign-in on `kartka/open/*` | Open `/open/test` | Access shows the sign-in and returns to the Worker with a JWT. **Probe 2026-12-22:** on a path-scoped application, `/open/*` reaches the Worker with the assertion (16 item 45) |
| P3 | Frame isolation | Shell on `kartka`, frame from `u.kartka` with profile 10.1 | `referrer`, `baseURI`, `ancestorOrigins` do not contain the token; modules, fonts and `fetch` from an empty origin work; whether the shell's `frame-src` blocks frame navigation to a foreign address; whether Telegram, WhatsApp and mail let the deployment's domain through; a click on an external link in the frame opens a tab in iOS Safari and in Safari on Mac (`link.open` calls `window.open` in the shell from a port task, not from a click handler; whether user activation gets through from the frame is not verified) |
| P4 | Assets on several hosts | One Worker with assets on `kartka` and `u.kartka` | Either we prove that two Workers are necessary, or we simplify to one. **Closed 2026-12-22:** with `run_worker_first: true` and a host gate, the content host never got a shell file; one Worker (Q93, 16 item 45) |
| P5 | DO and rows | Echo over WebSocket with hibernation; 100 changes | 1 row written per change; a sleeping DO does not count time |
| P6 | MCP Apps | A simple viewer in claude.ai web, desktop, iOS, Android; the new mode and the old one (incognito); log `X-Anthropic-Client` | The window shows; `getHostCapabilities()` and `securitypolicyviolation` show whether `kartka`, `u.kartka`, CDN are let through; `wss` opens and stays alive; a child `srcdoc` frame works, `<base>` is allowed; a call from the frame to `parent`/`top` is ignored; Claude rejects a call from the viewer to a tool with `visibility: ["model"]`; `Origin` = `ui.domain` (dropped by Q68). **Android, 2026-12-21 (16 item 31):** the window shows in Claude Duet and in the normal chat (Cowork route); `connectDomains` is applied, `fetch` and `wss` to `kartka` work, no CSP violation; the window runs at `https://<32 hex>.claudemcpcontent.com`, a new hash on each mount. Open: web, desktop, iOS, incognito, `u.kartka` and CDN, a socket that stays alive, the `srcdoc` frame, the `parent`/`top` and model-only checks |
| P7 | Log | An event in AE; reading it back from the Worker through the Analytics SQL binding | `link_log` returns events; the SQL from `apps/core/src/mcp/opens.ts` (column names, `$` parameters, time format) works on the real binding |

If P1 fails, we go back to decision 4 (MCP sign-in). If P3 fails, to decision 12. If P6 fails, to decision 13.

---

## 14. Stages after the prototype

1. **M1 Core.** `kartka_publish/edit/read/list`, links, `Artifact` DO with documents, WebSocket, shell,
   `rt.js` (`db`, `local`, `storage`), `data.json`, `guide`.
2. **M2 Files.** Uploads, compression, `files_list`, header profile for files.
3. **M3 People.** Owner sign-in in the browser, members by email, `Space` DO for editors, trash, opens log.
4. **M4 Chat.** Option A (9.7). P6 showed the cards on Android (16 item 31), and the owner decided to build it now
   (Q69, 2026-12-21). Design: 4.7 and 9.7. The work is split into two parallel modules (`docs/MODULES.md`, section
   10). Where a host does not show the card, the agent gives the link as before. Web, Desktop and iOS are checked on
   the live system (15).
