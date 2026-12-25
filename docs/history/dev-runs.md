# DEV run logs (frozen)

Moved verbatim from `docs/DEV.md` at commit a9f76e2; not edited. Bare section numbers below mean sections of
`docs/DEV.md`, and case numbers the cases of the navigation browser probe (DEV 2), as they were then.

---

## From DEV 2: the run results of the navigation browser probe

- Result on 2026-12-23, Chromium 156 (Chrome for Testing 156.0.8078.4), headless: 17 of 17 cases pass, 0 skipped
  (with the review fixes; cases 15 to 17 are new). Again on the tree merged with links between cards (ARCHITECTURE
  16 item 50): 17 of 17 with the old build of `e1e7e88`; cases 9 to 12 also pass with the old build of `7578a64`;
  with a follow token and the old build of `7578a64`, 17 of 17.
  The run prints the facts that ARCHITECTURE 9.12 had open for Chromium: Back after a top reload fires `popstate` in
  the reloaded document; a waiting frame lays out and fires `ResizeObserver`; a tap in the frame activates the top
  document; a top write in `pagehide` does not reach a reloaded document.
- Result on 2026-12-23, Chromium 156 (Chrome for Testing 156.0.8078.4), headless, after the integration of stage 3:
  25 of 25 cases pass with both old trees (`7578a64` and `e5bf50c`); with a follow token 20 of 20 (cases 9 to 12
  and 24 skip, as they have no old tree there). The run printed these Chromium facts for ARCHITECTURE 9.13: at B's push (at `welcome`) the top document's
  activation is still active; Back across paths after a top reload comes as `popstate` in the reloaded document; a
  kept hidden frame keeps its scroll and its typed text; the row of a hit is marked about 2 ms after it comes, for
  2 s, with one animation, and with none under reduced motion; the activation is still active 1.2 s after B shows,
  so B's own `nav.go` then switches (the limit of ARCHITECTURE 15); a native `kartka:` tap (the old rt) makes the
  frame an error page in a new entry, the same with the old and the new shell; Cmd, Shift and the middle button
  open a new tab at the `kartka:` address unless rt prevents them; the mouse's back button on B (a CDP mouse
  event) lands on A's entry, not past it. Headless Chromium has no toolbar, so its Back button stays to be checked
  by hand.
- Result after the fix stage of stage 3 (same Chromium, with both old trees): 26 of 26 cases pass.
  New facts: the note over the stage leaves the frame on screen at the same place and size (case 22); 5 `nav.go`
  posts with no tap in the tab give 1 switch, and the mouse's back button on that B stops at A (its press is itself
  an activation, case 25); a `kartka:` tap whose propagation the page stops (on the link, or `cancelBubble` on its
  parent), and one in an open shadow root, open B in place with one entry, and the page's handlers see
  `defaultPrevented` false; a link whose `onclick` returns false opens B too (case 26).
- Result after decision 113 (switches need a tap, 2026-12-23; same Chromium): 26 of 26 cases pass. Case 25 now
  checks that 5 posts with no tap give no switch and no entry, that a post in a new tab with no tap opens nothing,
  and that after a tapped switch the mouse's back button on B stops at A. A post 1.2 s after a tapped switch still
  switches (the tap's activation lasts, ARCHITECTURE 15).
- Case 23 found a race in rt (fixed, ARCHITECTURE 9.12 "Scroll and view restore"): in about 1 run in 3 the rebuilt
  frame of A ran its scripts before the shell page gave it a size, so rt's restore saw no layout, scrolled to 0 and
  stopped. After the fix it passed in 11 runs of 11.
- Result on 2026-12-24, Chromium 156 (Chrome for Testing 156.0.8078.47), headless, with both old trees: 31 of 31
  cases pass (27 cases, the owner variants 18o, 21o and 23o, and case 28). The run printed these Chromium facts:
  a same-origin `fetch` on `localhost` sends `Sec-Fetch-Site: same-origin`; the token request from another site
  with the custom header fails with `TypeError` (the preflight gets no CORS answer), and a `no-cors` one is
  `opaque`; a reload on B makes one token request with `via`; Back after that reload comes as `popstate` in the
  reloaded document, and the card of A takes its token from the root that the document holds. Case 22 once lost
  a tap on a cold browser ("timed out: the note") and passed on a rerun and in the full run. After the review
  fixes (`shell.js` 52,415 B) the full run passed again: 31 of 31, 0 skipped, the same browser.
- Result on 2026-12-24, Chromium 156 (Chrome for Testing), headless, with both old trees and the fixtures, after the
  base of the chrome (`shell.js` 55,087 B): 33 of 33 cases pass, 0 skipped. Case 29: dark `rgb(0, 0, 0)` through the
  canvas, the control `rgb(255, 255, 255)`, the `light dark` card `rgb(18, 18, 18)`, light `rgb(255, 255, 255)`.
  Case 30: with the file 3 s late, the card in 91 ms, the end screen in English at 852 ms and in Ukrainian at
  3,066 ms.
- Result on 2026-12-24, the same Chromium, with both old trees and the fixtures, after the toast and the motion
  (`shell.js` 56,501 B): 35 of 35 cases pass, 0 skipped. Case 31: the toast at rest 264 ms after it shows (from
  76 px below, opacity 0), gone 217 ms after the close, "Back online" for 2,010 ms; at 360 px "Offline" takes 2 lines
  (336 × 64 px), "Back online" 1 line (137 × 44 px), the owner's note 1 line with the action on its own row
  (336 × 82 px); at 1280 px the owner's note is 448 px wide, 2 lines, the action beside the text. With reduced
  motion it fades in 114 ms and out in 167 ms, with no move. Case 32: the card that comes is at rest after about
  250 ms and the one that leaves hidden after about 284 ms; B to C took 66 ms with no line; A to B took 1,052 ms
  (B waits for its row) and C to A 846 ms: the line came at 333 and 311 ms, and went at the reveal (it was on for
  more than 400 ms). Reduced motion: both at rest after 145 ms, with no move.
- Result on 2026-12-24, the same Chromium, with both old trees and the fixtures, after the QA pass of the toast and
  the motion (`shell.js` 56,625 B): 35 of 35 cases pass, 0 skipped. Case 31: a drop that the next socket heals
  showed no toast in 4.5 s; with the network gone there was no toast at 1.5 s, and "Offline" came after that, at
  rest 260 ms after it shows; gone 218 ms after the close; "Back online" for 1,969 ms. At 360 px "Offline" takes 2 lines
  (336 × 64 px), "Back online" 1 line (139 × 44 px), the owner's note 1 line with the action on its own row
  (336 × 82 px); at 1280 px the owner's note is 448 px wide, 2 lines. Reduced motion: in 109 ms, out 149 ms, no
  move. Case 32: at rest after about 250 ms, the old card hidden after about 284 ms; B to C 65 ms with no line; A
  to B 1,051 ms and C to A 840 ms, the line at 334 and 307 ms. Reduced motion: at rest after 150 ms.
- Result on 2026-12-24, the same Chromium, with no old build and no fixtures, after the review of decision 120
  (`shell.js` 56,807 B): 30 passed, 0 failed, 6 skipped (9 to 13 and 24). The owner variants and case 27 pass with
  the old owner path fixes of the history (ARCHITECTURE 9.13). After its security review (`shell.js` 56,760 B; the
  deck scrubs an old owner path on every traversal): the same 30 passed, 0 failed, 6 skipped, and case 33 measured
  the same headers. The probe has no case for a null-state entry at an old owner path; the DOM test covers it.
- Measured on 2026-12-24, headless Chromium, before the merge with decision 120: the fast open showed no loader
  (its page at about 42 ms, the card in at about 44 ms); the slow open showed the glyph at about 300 ms, the caption
  at about 5,000 ms and the reveal at about 6,030 ms; the open pill was 136 px wide and folded 2,993 to 2,999 ms
  after it showed. Two full runs each lost one tap (cases 31 and 35), and reruns passed; the cause is not proven.
  After that, `shown()` got its wait for `data-cold`.
- Result on 2026-12-24, with both old trees and the fixtures, after the loader, the end screens, the back pill and
  the graphite accent: 38 passed, 0 failed, 0 skipped (35 cases and the owner variants 18o, 21o and 23o).
- Result on 2026-12-24, with both old trees and the fixtures, after the back pill's corner check: 38 passed, 0
  failed, 0 skipped. Case 35: a free corner opened 1 ms after the ask and folded about 3,000 ms after it showed;
  `--kartka-top` came 3 ms before B's box showed (with the link that has no row); the button at x 120 gave a
  folded pill and the one at x 160 an open one; both old rts gave a folded pill about 1,003 ms after the ask.
- Result on 2026-12-24, with both old trees and the fixtures, after the share panel (decision 123) and the merge with
  the release's final review: 40 passed, 0 failed, 0 skipped (37 cases and the owner variants 18o, 21o and 23o).
- Result on 2026-12-24, with both old trees and the fixtures, after the merge of the share panel and the back
  pill's corner check: 40 passed, 0 failed, 0 skipped (cases 33 to 37 and the rest, with the owner variants 18o, 21o
  and 23o). Case 35: a free corner opened 0 ms after the ask and folded 3,001 ms after it showed; `--kartka-top`
  came 4 ms before B's box showed; both old rts gave a folded pill 1,001 and 1,003 ms after the ask. At 320 px the
  open pill (a long title, at rest: 192 px wide from x 8) ends at x 200 and the share trigger's 44 px box starts at
  x 272 (72 px between); the trigger shows only
  on the owner's card A, the pill only on a card with a Back, so they never meet.

## From DEV 5: Record: the cutover of 2026-12-22

The owner's deployment moves from two Workers and four hosts to one Worker and two hosts (ARCHITECTURE 16 item 45).
The plan: the config keeps `worker: "kartka-core"`, so the Durable Object namespaces stay. The old MCP and image
hosts become aliases. The old keys go into the secrets file before provision. Provision runs once with
`--app-id <the existing application's id>`, so the AUD stays: first with `--dry-run`, to check the plan (the old
whole-host destination goes, no owners difference or a reusable policy, no unexpected WARNING), then in a terminal,
because removing the old destination asks `y/N`. Release runs with `--take-over kartka-shell`, because
the old shell Worker owns the domain. Then the old shell Worker is deleted.

Results: ARCHITECTURE 16 item 45. The actual order differed in one step, on purpose:
1. Release ran first, with `kartka.state.json` written from the known live values.
2. The owner runs `pnpm provision` in a terminal after it, because its confirmation must come from the owner.

In between, the new paths answer 401 from the Worker itself, and the alias keeps the old connector working.
After provision, wait about a minute before the smoke test: an Access change takes that long to reach every
server, and until then a valid token can still get 401.

On the owner's request, `kartka-shell` and the aliases were retired the same day (ARCHITECTURE 16 item 45). The
waiting periods above stay the default for a move.

Earlier deploys:
- **First deploy, 2026-12-21.** The secrets went in with `wrangler deploy --secrets-file`. The certificates of the
  new second-level hosts came about 3 minutes after the deploy. The smoke test passed 28 of 28 (ARCHITECTURE 16
  item 29).
- **M4, the chat card, 2026-12-21** (item 35). **The rename to kartka** (items 37–38). **Images from other sites and
  agent uploads, 2026-12-22**: smoke 35 of 35 (item 42). **The move to new names, 2026-12-22** (item 44).
