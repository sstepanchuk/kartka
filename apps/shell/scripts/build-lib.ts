// Pure helpers of build.ts, split out so tests can import them without running the build.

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
    "// packages/proto/src/page-api.ts. In a page: // @ts-check and /// <reference path=\"./kartka.d.ts\" />\n\n" +
    pageApiSource.trimEnd() +
    "\n\ndeclare global {\n  var kartka: Kartka;\n  var claude: ClaudeCompat;\n}\n"
  );
}

/** Largest viewer document the Worker may embed (MODULES 10.3): it is sent whole on every `resources/read`. */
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
 * Property names that the build shortens in shell.js and the viewer (esbuild `mangleProps`, MODULES 18.1): members
 * and fields that live inside one bundle only. Not in rt: a page reaches rt's objects, so their names stay. A name
 * here must never cross a bundle or a build: no wire, storage or history key, no DOM or JS name, no word of proto,
 * core or rt, no quoted use. `mangleConflicts` checks the words and the quotes at each build (MANGLE_SHARED and
 * MANGLE_OWN); build-lib.test.ts also checks the TS lib files. The other rules need a review: a new name goes here
 * only after it.
 */
export const MANGLED_PROPS: readonly string[] = [
  "applyChanges", "canBack", "cannotConnect", "cannotOpen", "contentBase", "hasPending", "healthy", "holdUntil",
  "loadCollection", "makeCard", "mountFrame", "notOpen", "notShared", "nudge", "onChange", "onEscape", "onMessage",
  "onOnline", "onPageHide", "onPush", "onScreen", "onSecurityViolation", "onStatus", "onVisibilityChange",
  "onWindowResize", "openAsMember", "park", "putCurrent", "remount", "setScroll", "uploadUrl", "waiters", "welcomed",
  "wsUrl",
];

/**
 * The sources (from the repository root; a directory means its .ts files, without `generated/`) whose words no list
 * name may be: proto and core name the wire, storage and server fields, and rt is the frame's side of the bridge,
 * built without `mangleProps`. A listed name in rt could be a field that the shell posts to the frame or reads from
 * it; mangled on one side only, it would arrive as another name.
 */
export const MANGLE_SHARED: readonly string[] = [
  "packages/proto/src",
  "apps/core/src",
  "apps/shell/src/rt",
  "apps/shell/src/rt.ts",
];

/** The sources in which no list name may be quoted: esbuild does not rename a quoted name. */
export const MANGLE_OWN: readonly string[] = ["apps/shell/src"];

/** The `mangleProps` pattern for a name list: whole names only. */
export function mangleRegExp(names: readonly string[]): RegExp {
  return new RegExp(`^(?:${names.join("|")})$`);
}

/**
 * Why each list name may not be shortened, if any: it is a word of `shared` (the texts of MANGLE_SHARED: proto, core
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
      if (own.some((text) => text.split("\n").some((l) => code(l) && quoted.test(l)))) out.push(`${n}: quoted in the browser sources`);
    }
  }
  return out;
}
