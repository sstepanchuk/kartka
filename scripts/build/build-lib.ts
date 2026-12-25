// Helpers of build.ts, split out so tests can import them without running the build (importing does no work).

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { CLIENT } from "./mangle/client.ts";
import { SHARE } from "./mangle/share.ts";
import { SHELL } from "./mangle/shell.ts";
import { VIEWER } from "./mangle/viewer.ts";

/**
 * Makes JS safe as the text of an inline <script>: no "</script" can close the element and no "<!--" can
 * switch the parser into its escaped states. Both become "\x3C...", which means the same "<" inside string,
 * template and regex literals (esbuild output only has "<" next to these sequences inside such literals).
 */
export function escapeInlineScript(source: string): string {
  return source.replace(/<(\/script|!--)/gi, "\\x3C$1");
}

/**
 * kartka.d.ts for agents (ARCHITECTURE 6), served by the MCP `guide` tool: packages/proto/src/page-api.ts plus the
 * globals it deliberately leaves out (`kartka`, `claude`). Pages use it from JS with `// @ts-check` and
 * `/// <reference path="./kartka.d.ts" />`.
 */
export function kartkaDts(pageApiSource: string): string {
  return (
    "// kartka.d.ts: types of the `kartka` runtime that every published page already has. Generated from\n" +
    '// packages/proto/src/page-api.ts. In a page: // @ts-check and /// <reference path="./kartka.d.ts" />\n\n' +
    pageApiSource.trimEnd() +
    "\n\ndeclare global {\n  var kartka: Kartka;\n  var claude: ClaudeCompat;\n}\n"
  );
}

/** Largest viewer document the Worker may embed (ARCHITECTURE 9.7): it is sent whole on every `resources/read`. */
export const VIEWER_MAX_BYTES = 120 * 1024;

/**
 * The chat viewer as one self-contained HTML document (ARCHITECTURE 9.7): the host loads it from a string, so the
 * CSS and the script are inlined and nothing is fetched. The script runs at the end of <body>, where the body
 * exists for the chrome it builds.
 */
export function viewerDocument(css: string, script: string): string {
  // A "</style" would end the element early; the build owns the CSS, so this is a bug, not input to escape.
  if (/<\/style/i.test(css)) throw new Error("viewer CSS must not contain </style");
  return (
    "<!doctype html>\n" +
    '<html lang="en">\n<head>\n' +
    '<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<meta name="color-scheme" content="light dark">\n' +
    "<title>kartka</title>\n" +
    `<style>${css}</style>\n` +
    "</head>\n<body>\n" +
    `<script>${escapeInlineScript(script)}</script>\n` +
    "</body>\n</html>\n"
  );
}

/**
 * The labels of the code that only the chat viewer runs: the page's HTML load with its chat CSP document
 * (client/frames.ts, proto html.ts chatSrcdoc), its state's reset, the retry of a page that did not load, the subprotocols of a fresh
 * view session (conn.ts), and `ui.scroll` and the port's content base (client/shell.ts). shell.js is the link shell,
 * whose card is never a chat card, so its build drops these statements (esbuild dropLabels). The viewer's build, the
 * tests and the type check keep them, and a label that stays costs no byte. A labeled statement must be dead by link
 * on its own: behind a chat-only condition, or in a method that only the viewer calls; the probe runs the built
 * shell.js, and the tests run the source.
 */
export const CHAT_ONLY: readonly string[] = ["CHAT"];

/**
 * Property names that the build shortens in shell.js and the viewer (esbuild `mangleProps`, ARCHITECTURE 3.2): members
 * and fields that live inside one bundle only. Not in rt: a page reaches rt's objects, so their names stay. A name
 * here must never cross a bundle or a build: no wire, storage or history key, no DOM or JS name, no word of proto,
 * core or rt, no quoted use. `mangleConflicts` checks the words and the quotes at each build (mangleShared and
 * MANGLE_OWN); build-lib.test.ts also checks the TS lib files. No key of a string table (src/shell/strings.ts) may be
 * here either: the views and the locale files look words up by key (decision 121); build-lib.test.ts checks it. The
 * other rules need a review: a new name goes here only after it.
 *
 * The names live in one file an area (mangle/), so two changes rarely edit one list; this is their union,
 * sorted. A name on two lists is an error (mangleListProblems).
 */
export const MANGLE_LISTS: Readonly<Record<string, readonly string[]>> = {
  client: CLIENT,
  shell: SHELL,
  viewer: VIEWER,
  share: SHARE,
};
export const MANGLED_PROPS: readonly string[] = Object.values(MANGLE_LISTS).flat().sort();

/** Why the lane lists are wrong, if they are: a name on two of them. */
export function mangleListProblems(lists: Readonly<Record<string, readonly string[]>>): string[] {
  const seen = new Map<string, string>();
  const out: string[] = [];
  for (const [lane, names] of Object.entries(lists)) {
    for (const n of names) {
      const other = seen.get(n);
      if (other !== undefined) out.push(`${n}: on the ${other} list and the ${lane} list`);
      else seen.set(n, lane);
    }
  }
  return out;
}

/**
 * The shell's own sources that cross a bundle or a build: rt is the frame's side of the bridge, built without
 * `mangleProps` (a listed name in rt could be a field that the shell posts to the frame or reads from it; mangled on
 * one side only, it would arrive as another name), and the share contract joins shell.js and share.js, two builds.
 */
const SHELL_SHARED: readonly string[] = [
  "apps/shell/src/rt",
  "apps/shell/src/rt.ts",
  // The contract between shell.js and share.js (U8).
  "apps/shell/src/share/host.ts",
  // The link request's wire (core routes/owner/links-api.ts), also imported by core's tests.
  "apps/shell/src/share/links.ts",
];

/**
 * The sources (from the repository root; a directory means its .ts files, without `generated/`) whose words no list
 * name may be, derived from the tree so that a new package is covered the day it lands: every packages/<name>/src and
 * every apps/<name>/src but the shell's (they name the wire, storage and server fields), and SHELL_SHARED.
 */
export function mangleShared(repo: string): string[] {
  const srcs = (dir: string): string[] =>
    readdirSync(join(repo, dir))
      .filter((n) => statSync(join(repo, dir, n, "src"), { throwIfNoEntry: false })?.isDirectory() === true)
      .sort()
      .map((n) => `${dir}/${n}/src`);
  return [...srcs("packages"), ...srcs("apps").filter((p) => p !== "apps/shell/src"), ...SHELL_SHARED];
}

/** The sources in which no list name may be quoted: esbuild does not rename a quoted name. */
export const MANGLE_OWN: readonly string[] = ["apps/shell/src"];

/** The `mangleProps` pattern for a name list: whole names only. */
export function mangleRegExp(names: readonly string[]): RegExp {
  return new RegExp(`^(?:${names.join("|")})$`);
}

/**
 * Why each list name may not be shortened, if any: it is a word of `shared` (the texts of mangleShared: proto, core
 * and rt), or it is quoted ("x", 'x' or `x`) in a code line of `own` (the texts of MANGLE_OWN, the browser sources),
 * which esbuild would not rename with the rest. Empty when the list is safe. It does not see an unquoted key of data
 * that leaves the bundle by another way (history.state, localStorage, window.name, the chat host's messages): the
 * review of MANGLED_PROPS covers those.
 */
export function mangleConflicts(names: readonly string[], shared: readonly string[], own: readonly string[]): string[] {
  const words = new Set<string>();
  for (const text of shared) for (const m of text.matchAll(/[A-Za-z_$][\w$]*/g)) words.add(m[0]);
  const out: string[] = [];
  for (const n of names) {
    if (!/^[A-Za-z_$][\w$]*$/.test(n)) out.push(`${n}: not a name`);
    else if (words.has(n)) out.push(`${n}: a word of proto, core or rt`);
    else {
      const quoted = new RegExp(`["'\`]${n}["'\`]`);
      const code = (line: string): boolean => !/^\s*(\/\/|\*|\/\*)/.test(line);
      if (own.some((text) => text.split("\n").some((l) => code(l) && quoted.test(l))))
        out.push(`${n}: quoted in the browser sources`);
    }
  }
  return out;
}

// -------------------------------------------------------------------------------------------------------------
// The chrome's languages (ARCHITECTURE 9.15, decision 121)

/** The `{name}` placeholders of a text, sorted. */
function placeholders(text: string): string {
  return [...text.matchAll(/\{(\w+)\}/g)]
    .map((m) => m[1])
    .sort()
    .join(",");
}

/**
 * Why the file set of apps/shell/i18n is wrong, if it is: it must be exactly the languages of `locales` but English
 * (English is strings.ts), and never one of `never` (Russian and Belarusian: decision 121).
 */
export function localeSetProblems(
  codes: readonly string[],
  locales: readonly string[],
  never: readonly string[],
): string[] {
  const out: string[] = [];
  for (const c of codes) {
    if (never.includes(c)) out.push(`${c}.json: never a language of the chrome (decision 121)`);
    else if (c === "en") out.push("en.json: English is src/shell/strings.ts");
    else if (!locales.includes(c)) out.push(`${c}.json: not in LOCALES`);
  }
  for (const l of locales) if (l !== "en" && !codes.includes(l)) out.push(`${l}.json: missing`);
  for (const n of never)
    if (locales.includes(n)) out.push(`LOCALES has ${n}: never a language of the chrome (decision 121)`);
  return out;
}

/**
 * Why one language's file is wrong, if it is. It must hold exactly one table, `shell`, with exactly the keys of `en`
 * (EN; the chat viewer stays English, decision 121, so no file holds its words), and each text must be a non-empty
 * one-line string with no space at either end, the same `{placeholders}` as its English, and at most max(2.5 x the
 * English, the English + 24) characters, so a translation cannot blow up a pill or a line.
 */
export function localeProblems(code: string, data: unknown, en: Readonly<Record<string, string>>): string[] {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return [`${code}: not a JSON object`];
  const obj = data as Record<string, unknown>;
  const out: string[] = [];
  for (const k of Object.keys(obj)) if (k !== "shell") out.push(`${code}: unknown part ${k}`);
  const got = obj["shell"];
  if (typeof got !== "object" || got === null || Array.isArray(got)) out.push(`${code}.shell: missing`);
  else out.push(...tableProblems(`${code}.shell`, got as Record<string, unknown>, en));
  return out;
}

/**
 * Why one table of a language is wrong (`at` names it in the message): exactly the keys of `want`, and each text a
 * non-empty one-line string with no space at either end, the same `{placeholders}` as its English, and at most
 * max(2.5 x the English, the English + 24) characters. A count's words (an English value that is an object, the share
 * panel's Plural) are an object with a form for exactly the English exact counts ("0") and the plural categories of
 * the locale `tag` (Intl.PluralRules); each form is such a text, with the placeholders of the English `other` or none,
 * measured against its English form, else `other`.
 */
function tableProblems(
  at: string,
  table: Readonly<Record<string, unknown>>,
  want: Readonly<Record<string, English>>,
  tag = "",
): string[] {
  const out: string[] = [];
  for (const k of Object.keys(table)) if (!(k in want)) out.push(`${at}.${k}: not an English key`);
  for (const [k, english] of Object.entries(want)) {
    const t = table[k];
    const here = `${at}.${k}`;
    if (typeof english === "string") {
      out.push(...textProblems(here, t, english, [placeholders(english)]));
      continue;
    }
    if (typeof t !== "object" || t === null || Array.isArray(t)) {
      out.push(`${here}: not the forms of a count`);
      continue;
    }
    const forms = Object.keys(t).sort().join();
    const need = [
      ...Object.keys(english).filter((c) => /^\d+$/.test(c)),
      ...new Intl.PluralRules(tag).resolvedOptions().pluralCategories,
    ]
      .sort()
      .join();
    if (forms !== need) out.push(`${here}: forms ${forms}, ${tag} has ${need}`);
    else
      for (const [c, f] of Object.entries(t))
        out.push(...textProblems(`${here}.${c}`, f, english[c] ?? english.other, [placeholders(english.other), ""]));
  }
  return out;
}

/** An English text, or a count's words: its forms by plural category or exact count, `other` always. */
type English = string | (Readonly<Record<string, string>> & { readonly other: string });

/** Why one text is wrong (see tableProblems): `slots` are the placeholder sets it may have. */
function textProblems(here: string, t: unknown, english: string, slots: readonly string[]): string[] {
  if (typeof t !== "string" || t === "") return [`${here}: missing or empty`];
  if (t !== t.trim() || /[\p{Cc}\u2028\u2029]/u.test(t)) return [`${here}: a space at an end, or a control character`];
  if (!slots.includes(placeholders(t)))
    return [
      `${here}: placeholders ${placeholders(t) || "none"}, English has ${slots.map((x) => x || "none").join(" or ")}`,
    ];
  if ([...t].length > Math.max(2.5 * [...english].length, [...english].length + 24))
    return [`${here}: ${[...t].length} characters, too long for "${english}"`];
  return [];
}

/**
 * Why one language's file of the share panel's words (src/share/i18n) is wrong: one flat table; its counts' forms are
 * those of the locale `tag` (localeTag of the code: pt-BR, es-419, zh-Hans).
 */
export function shareLocaleProblems(
  code: string,
  data: unknown,
  en: Readonly<Record<string, English>>,
  tag: string,
): string[] {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return [`${code}: not a JSON object`];
  return tableProblems(code, data as Record<string, unknown>, en, tag);
}

/** The served file of one language: `{"v": version, "shell": [the texts in the order of keys]}`. */
export function encodeLocale(
  shell: Readonly<Record<string, string>>,
  keys: readonly string[],
  version: string,
): string {
  return JSON.stringify({ v: version, shell: keys.map((k) => shell[k]) });
}

/** A served locale file's name: `l-<code>.<8 hex>.json`. */
export const LOCALE_FILE_RE = /^l-[a-z]{2}\.[0-9a-f]{8}\.json$/;

/** A served file of the share panel's words, loaded by share.js on open: `s-<code>.<8 hex>.json`. */
export const SHARE_LOCALE_RE = /^s-[a-z]{2}\.[0-9a-f]{8}\.json$/;

/** A served file of the owner's share panel (ARCHITECTURE 9.16 item 2): `share.<hash>.js` or `share.<hash>.css`. */
export const SHARE_FILE_RE = /^share\.[0-9a-f]{8}\.(?:js|css)$/;
