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

/** Largest viewer document kartka-core may embed (MODULES 10.3): it is sent whole on every `resources/read`. */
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
