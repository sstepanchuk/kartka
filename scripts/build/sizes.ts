// The size pins of the built browser code (decision 121, Q12 a; ARCHITECTURE 11): the one table. The build checks it
// after it has written every file (so `pnpm measure` can still show an over-pin build its numbers), scripts/test/
// sizes.test.ts checks it again on the files, and the byte ledger (ledger.json) records the room under each pin.
//
// A pin rises only with a written reason, in the same change: the refactor's rule (owner's answer to Q1) is as
// compact as possible, always with the full function; delete dead code first. Each pin is strict: a size must stay
// below it. The history of the pins, as their reasons were written:
//
// Measured after the base of the chrome: shell.js 55,087 B (19,355 B gzip), shell.css 4,274 B, the viewer 57,824 B,
// the largest locale file 802 B. After the toast and the motion: shell.js 56,501 B (19,911 B gzip), shell.css 9,076 B
// (2,949 B gzip), the largest locale file 845 B; after its QA pass shell.js 56,625 B (19,975 B gzip) and shell.css
// 9,168 B (2,991 B gzip). The stylesheet pin went from 5,000 to 10,240 B: the toast with its five icons (one SVG strip,
// about 1 KB), the line and the card switch are about 4.8 KB; the stages after this one (the loader, the end screen,
// the back pill) have the rest. After the review of decision 120 (no `vr` view shape, the old owner path fixes of the
// history): shell.js 56,807 B (20,040 B gzip), the viewer 57,802 B; after its security review (the deck scrubs an old
// owner path on every traversal): shell.js 56,760 B (20,048 B gzip). After stage 2: shell.js 59,045 B (20,816 B
// gzip), shell.css 14,773 B (4,197 B gzip), the largest locale file 1,047 B; the pins rose to 60,000 B, 21,000 B gzip
// and 15,360 B: the cold-open loader, the three end screens and the folding back pill with its reduced-motion
// crossfade (about 1.7 KB of script and 5.3 KB of stylesheet). The tree with the review of decision 120 and the
// graphite accent: shell.js 59,180 B (20,898 B gzip), shell.css 14,777 B. After the final review of the release:
// shell.js 59,731 B (21,127 B gzip), shell.css 15,000 B (4,234 B gzip), the viewer 58,025 B; the gzip pin rose to
// 21,504 B: the owner's third end (Open as member), the back label's clean-up, the locale retry and the loader's
// translate="no" (about 550 B, 230 B gzip), with room for the share panel's trigger.
// The share panel's plumbing (decision 123) added the trigger and the loader of share.js to
// shell.js: 58,194 B (20,580 B gzip), with five English words; shell.css 10,519 B (the trigger's glass circle, icon
// and focus ring, about 1.35 KB); the pins went to 59,500 B, 21,000 B gzip and 11,264 B. The panel itself is
// share.<hash>.js (4.7 KB) and share.<hash>.css (2.9 KB), loaded on the owner's first tap, with pins of their own.
// Round 3 put the whole panel in them (the parts, the view, the details sheet, the QR encoder of 4.5 KB): share.js
// 42,367 B (16,027 B gzip), share.css 24,824 B (5,587 B gzip, parts.css is most of it); the pins went from 6,144 and
// 4,096 to 46,080 (gzip 17,408) and 26,624. They load only for the owner, on the first tap, never for a person's link
// or the chat viewer. The panel's words left shell.js and the chrome's locale files (shareTitle and shareText
// retired: the largest l- file went from 1,095 B to 929 B, its pin stays 1,200); they are 15 files of their own,
// s-<code>.<hash>.json (the largest, uk, 2,442 B; pin 2,816), fetched by share.js on open. shell.js 58,097 B
// (20,527 B gzip) and shell.css 10,575 B (the chain icon of the trigger) stay in their pins. After the merge of
// stage 2 and the share panel (both on one shell): shell.js 60,656 B (21,437 B gzip), shell.css 16,184 B, the largest
// locale file 1,131 B (uk); the pins rose to 62,000 B, 22,000 B gzip and 17,408 B: stage 2's loader, end screens and
// back pill (about 1.7 KB of script, 5.3 KB of stylesheet) and the share trigger with its loader (about 1.5 KB of
// script, 1.4 KB of stylesheet) are now both in; each was measured on its own above. With the one link client
// (share/links.ts), the real extend and the toast above the details' buttons: share.js 43,644 B (16,429 B gzip),
// share.css 24,924 B, shell.css 16,265 B, all in their pins. With the release's final review merged in (Open as
// member, the back label's clean-up, the locale retry): shell.js 61,211 B (21,692 B gzip), shell.css 16,488 B, in the
// same pins. On its own branch, the back pill's corner check (decision 121, «Розумна»: the ask, its answer and
// timeout, the born-folded pill, nav.top) added about 940 B of script (shell.js 60,673 B, 21,415 B gzip, before the
// share panel). The merge of both: shell.js 62,153 B (22,019 B gzip), shell.css 16,734 B; the pins rose to 63,000 B
// and 22,400 B gzip: the smart back pill (decision 121 amendment, owner choice А) + the share trigger.
// The refactor's new panel (SH) left share.js 17,392 B gzip (43,827 B); item B26, the open count ("Opens: 3" on the
// link screen: the client's opens() with its answer check, the request value, the count map in the state holder),
// adds 74 B gzip (213 B): 17,466 B gzip, 44,040 B. No dead code was found in share.js to cut first; the gzip pin rose
// from 17,408 to 17,664 B, the byte pin stays.
// The open count as a plural message (lane G-OPENS, decision 124: «Відкрито N разів», "Opened once", "Not opened
// yet"): the English forms, `ui.n` (Intl.PluralRules picks the form, the exact 0 first, `other` last) and the decode's
// check of each form's slot add 250 B (120 B gzip): 44,290 B, 17,583 B gzip, in both pins (no pin rose). The words
// files grow by their forms: s-uk 2,726 B (pin 2,816).
// The refactor's lane F-CLI (U5, U6) finishes the card client on 62,402 B (22,243 B gzip): the one
// Clock with the browser's (clock.ts) +77 B (+23 B gzip); the Shell split into its outbox, reads and frames
// (outbox.ts, subs.ts, frames.ts: closures over the card's parts, whose single-letter locals cut 674 B of bytes but
// compress worse than one class's repeated this.#x) -674 B (+213 B gzip); parseLocation on the one address grammar
// (U5, proto pagePath) +125 B (+43 B gzip); the deck's card life union (U6) +186 B (+72 B gzip). These rises buy
// structure the plan asks for (one model per concept), not new function: shell.js 62,116 B (22,594 B gzip) on that
// base. Merged with refactor after F-PC (62,569 B, 22,315 B gzip), the lane's head is 62,283 B (22,663 B gzip). The
// gzip pin rose from 22,400 to 22,720 B; the byte pin stays.
// The finish of item B24 (lane F-STO: no write lost unseen, the browser store's eviction of other pages' areas, least
// recently used first, with the list of their order, and its memory fallback; the resync after a refused
// storage.set; the tab's sessionStorage as the session area) adds 530 B (228 B gzip), after the store was made small
// (its order one string, its key scan Object.keys, one loop for the write). With F-CLI and F-PC in: shell.js 62,813 B
// (22,891 B gzip). The gzip pin rose from 22,720 to 23,040 B; the byte pin stays.
// Item B24's last rule (lane G-STO, the final review's blocker 1: no eviction of a page that is open in any tab or kept
// in a deck, and never a partial area; decision 124) adds 567 B (259 B gzip): every card holds a shared Web Lock named
// by its page (holdArea); eviction runs only on a quota error, after the lock query, and skips each held name; the
// Shell knows when the host lost an area that the frame holds, names the next frame with it and stores it whole at the
// next write. That is new function (a page's data no longer goes while the page is open), after the code was made
// small first (the quota test one name pattern, the open names one list, one lookup for a lost area). On refactor
// b97900c: shell.js 62,831 -> 63,398 B (22,906 -> 23,165 B gzip). The byte pin rose from 63,000 to 63,488 B and the
// gzip pin from 23,040 to 23,168 B.
// Item B28 (the owner's answer «Відвоювати максимум», "win back the most", 2026-12-25; decision 124): the bytes were
// won back, then every pin came down to its size rounded up to the next 64 B. shell.js was 63,398 B (23,165 B gzip)
// on refactor 2f51e2f, against 62,153 B (22,019 B gzip) at the live tag r-2026-12-24-pill. The link shell drops the
// chat viewer's code (build-lib.ts CHAT_ONLY, esbuild dropLabels): the page's HTML load with the chat CSP document
// (proto html.ts), which shell.js had carried since before the tag, and six smaller chat-only statements: -2,542 B
// (-1,107 B gzip). The four navigator cases of the Shell's dispatch are one, and parseCall refuses through one local
// helper: -190 B (-24 B gzip). shell.js 60,666 B (22,036 B gzip, 2 B of it the mangle order below); the viewer
// 58,309 B. Every byte still above the tag pays for function: B24 (device state as in a browser, with its finish
// F-STO and G-STO), B25 (the tap's activation gate) and the rest of decision 124. share.js: thirteen members of the
// share view are mangled (mangle/share.ts), and shell.js takes the short names first (build.ts shellNames): 44,290 ->
// 44,059 B (17,583 -> 17,527 B gzip). It is above the tag by the new panel of decision 124 (the link screen, the rows,
// the PC popover and the sheet gesture, src/ui), B26 and the plural count.
// MG1's release (decision 125) drops the shell's one-release sweep of the stores from before B24 (dropOldStores, the
// `art:local:` keys): shell.js 60,666 -> 60,559 B (22,036 -> 21,997 B gzip), and both shell.js pins come down to the
// size rounded up to the next 64 B: 60,672 -> 60,608 B and 22,080 -> 22,016 B gzip. The viewer's bytes stay (58,309
// B); only its mangled names follow the shorter list.
// rt (apps/shell/test/dom/rt.test.ts kept its pin): 26,538 characters before navigation inside a card; 40,365 with
// it, 42,503 with the review fixes (native frame entries, the overlay anchor, the dialog on Forward, the zoom before
// nav.ready; ARCHITECTURE 9.12); 44,118 with moving between cards (the kartka: link tap, the row mark; 9.13); 44,556
// with the capture of a kartka: click that a page handler stops (9.13 item 1); 43,634 after the trim stage (shared
// helpers, literal constants, a second minify pass; decision 112); 45,056 with the back pill's corner check
// and --kartka-top (decision 121, «Розумна»: nav.probe, nav.busy, nav.top; about 1.4 KB): pin 45,200.
// Decisions 128 to 130 (the readable signed-in address with the place in the path, the second link in one tab, Copy
// with its toast, kartka.share), on master 4179400, new function after the dead re-export of parseOwnerAddress went:
// shell.js 60,559 -> 68,473 B (21,997 -> 24,684 gzip): the address model's card path, its place rule and escape
// (proto address.ts +1,031 B, place.ts +568 B), the shell's base, place and sign-in helpers (paths.ts +1,355 B), the
// sign-in with `at` and its loop guard (boot.ts +441 B), the entry flow and the share gate (shell.ts +1,242 B), Copy
// (views/copy.ts 1,216 B), the adopt of a pasted fragment (nav.ts and deck.ts +549 B), the panel at a place
// (trigger.ts +290 B), the six words and the toast's place (strings.ts and toast.ts +342 B), ui.title, ui.share and
// ui.canShare (client shell.ts and checks.ts +438 B). shell.css 17,280 -> 17,792 B: the Copy circle, its icon and its
// place beside the share trigger. rt 45,310 characters: the canonical fragment of a push and the page's title
// (ui.title), kartka.share and kartka.canShare; the viewer 61,112 B carries that rt and the client's three methods.
// share.js 44,113 B (17,548 gzip): the link URL at the place that kartka.share asked for. The largest locale file
// (uk) 1,421 B: the six Copy words. Each pin rose to its size rounded up to the next 64 B.
// The lossless place (decision 128 after its review): the fragment goes into the path form and comes back byte for
// byte (proto place.ts placeOfHash and hashOfPlace), and rt no longer rewrites the page's own fragment. shell.js
// 68,473 -> 68,921 B (24,684 -> 24,889 gzip) and the viewer 61,112 -> 61,598 B: place.ts carries both directions and
// the run of UTF-8 escapes. rt 45,310 -> 44,438 characters: it bundles no place.ts. Each pin went to its size rounded
// up to the next 64 B (rt's came down). A cut token is near one (proto address.ts nearToken: the start of a link or
// follow token): shell.js 68,921 -> 68,956 B (24,889 -> 24,912 gzip), the viewer 61,598 -> 61,633 B; the pins rose
// to 68,992 B, 24,960 B gzip and 61,696 B. A broken token with a place is its dead link (pagePath): +30 B, within
// the pin. The slug goes only onto an address that still names the card (paths.ts withSlug, after a traversal during
// the token request): shell.js 68,986 -> 69,019 B; the pin rose to 69,056 B. A path form that no fragment gives
// keeps its place (place.ts hashOfPlace), and the copy toast names the segment before a last "/": shell.js 69,019 ->
// 69,072 B (24,943 -> 24,956 gzip), the viewer 61,663 -> 61,698 B; the pins rose to 69,120 B and 61,760 B. withSlug
// builds the address from the parsed place: 69,072 -> 69,037 B. The copy toast names the place from the page's own
// fragment, each run of escapes decoded once: shell.js 69,037 -> 69,097 B (24,948 -> 24,987 gzip); the gzip pin rose
// to 25,024 B.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { LOCALE_FILE_RE, SHARE_FILE_RE, SHARE_LOCALE_RE } from "./build-lib.ts";

/** The built browser code that has a pin: the texts as served (rt as inlined into a page, the viewer document). */
type Built = {
  readonly shellJs: string;
  readonly shellCss: string;
  readonly shareJs: string;
  readonly shareCss: string;
  /** rt as the Worker inlines it: the escaped IIFE source (rt.gen.ts default). */
  readonly rt: string;
  /** The chat viewer's whole HTML document (viewer.gen.ts default). */
  readonly viewer: string;
  /** The chrome's locale files by served name (l-<code>.<hash>.json). */
  readonly locales: ReadonlyMap<string, string>;
  /** The share panel's word files by served name (s-<code>.<hash>.json). */
  readonly shareLocales: ReadonlyMap<string, string>;
};

/** How a pin counts: UTF-8 bytes, gzip level 9 bytes, or UTF-16 code units (rt's pin was always its string length). */
type Metric = "bytes" | "gzip" | "chars";

type Pin = {
  /** A size must stay below this. */
  readonly limit: number;
  readonly metric: Metric;
  /** The text it measures; a map pins each of its files, and the largest is reported. */
  readonly of: keyof Built;
};

/** Every pin of the browser code, in one table (the history and the reasons are above). */
export const SIZE_PINS = {
  "shell.js": { limit: 69_120, metric: "bytes", of: "shellJs" },
  "shell.js gzip": { limit: 25_024, metric: "gzip", of: "shellJs" },
  "shell.css": { limit: 17_856, metric: "bytes", of: "shellCss" },
  rt: { limit: 44_480, metric: "chars", of: "rt" },
  viewer: { limit: 61_760, metric: "bytes", of: "viewer" },
  "share.js": { limit: 44_160, metric: "bytes", of: "shareJs" },
  "share.js gzip": { limit: 17_600, metric: "gzip", of: "shareJs" },
  "share.css": { limit: 26_560, metric: "bytes", of: "shareCss" },
  "l-*.json": { limit: 1_472, metric: "bytes", of: "locales" },
  "s-*.json": { limit: 2_752, metric: "bytes", of: "shareLocales" },
} as const satisfies Record<string, Pin>;

export type PinName = keyof typeof SIZE_PINS;

export type Measured = {
  readonly pin: PinName;
  readonly limit: number;
  readonly size: number;
  /** The bytes a change may still add: limit - 1 - size (negative when over). */
  readonly free: number;
  /** For a pin over many files: the largest one. */
  readonly file?: string;
};

function sizeOf(text: string, metric: Metric): number {
  if (metric === "chars") return text.length;
  if (metric === "gzip") return gzipSync(text, { level: 9 }).length;
  return Buffer.byteLength(text);
}

/** Every pin with its size now, in table order. */
export function measure(built: Built): Measured[] {
  return (Object.entries(SIZE_PINS) as [PinName, Pin][]).map(([pin, p]) => {
    const value = built[p.of];
    let size = 0;
    let file: string | undefined;
    if (typeof value === "string") size = sizeOf(value, p.metric);
    else {
      for (const [name, text] of [...value].sort(([a], [b]) => (a < b ? -1 : 1))) {
        const s = sizeOf(text, p.metric);
        if (s > size) [size, file] = [s, name];
      }
    }
    return { pin, limit: p.limit, size, free: p.limit - 1 - size, ...(file === undefined ? {} : { file }) };
  });
}

/** The pins a build passes, as lines; empty when every size is below its pin. */
export function pinProblems(measured: readonly Measured[]): string[] {
  return measured
    .filter((m) => m.free < 0)
    .map(
      (m) =>
        `${m.pin}${m.file ? ` (${m.file})` : ""}: ${m.size} ${SIZE_PINS[m.pin].metric}, the pin is ${m.limit} (scripts/build/sizes.ts)`,
    );
}

/** The config file the build in place was made from (deploy.gen.ts's first line), or null if it does not say. */
export function builtConfig(repo: string): string | null {
  const head = readFileSync(join(repo, "apps/core/src/generated/deploy.gen.ts"), "utf8").split("\n", 1)[0] ?? "";
  return /from (\S+?)\.? Do not edit/.exec(head)?.[1] ?? null;
}

/** The built files as they are on disk under the repository root `repo`. */
export function readBuilt(repo: string): Built {
  const dir = join(repo, "apps/shell/static");
  const names = readdirSync(dir).sort();
  const text = (name: string): string => readFileSync(join(dir, name), "utf8");
  const one = (re: RegExp, ext: string): string => {
    const found = names.filter((n) => re.test(n) && n.endsWith(ext));
    if (found.length !== 1) throw new Error(`expected one ${re.source} ${ext} file in static/, found ${found.length}`);
    return text(found[0]!);
  };
  const files = (re: RegExp): Map<string, string> => new Map(names.filter((n) => re.test(n)).map((n) => [n, text(n)]));
  const gen = (file: string): string => {
    const src = readFileSync(join(repo, "apps/core/src/generated", file), "utf8");
    const m = /^export default (".*");$/m.exec(src);
    if (m === null) throw new Error(`${file}: no default export string`);
    return JSON.parse(m[1]!) as string;
  };
  return {
    shellJs: text("shell.js"),
    shellCss: text("shell.css"),
    shareJs: one(SHARE_FILE_RE, ".js"),
    shareCss: one(SHARE_FILE_RE, ".css"),
    rt: gen("rt.gen.ts"),
    viewer: gen("viewer.gen.ts"),
    locales: files(LOCALE_FILE_RE),
    shareLocales: files(SHARE_LOCALE_RE),
  };
}
