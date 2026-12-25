// The import grammar of the frozen copies (CODEMAP 8, the oracles), shared by vendor.ts (which rewrites the specifiers)
// and the frozen.test checks of both apps (which prove that a copy imports nothing live). Pure: no Node and no Workers
// imports.

/** The one file the copies read live: configuration written by scripts/configure.ts (the hosts, the alias table). */
export const LIVE_CONFIG = "apps/core/src/generated/deploy.gen.ts";

/** Where the copies read it through (live-config.ts), and the names that file gives. */
export const LIVE_ADAPTER = "apps/core/test/oracle/live-config.ts";
export const LIVE_NAMES: readonly string[] = ["HOST", "ALIASES"];

/**
 * The import and re-export statements of a module: a line that starts with `import` or `export` and names a module in
 * `from "x"` before its first `;`, or a bare `import "x"`. Group 1 is everything before the specifier, group 2 the
 * specifier. (These modules hold no dynamic import; a string such as "import" inside code is no match.)
 */
export const IMPORT_RE = /^((?:import|export)\b[^;]*?\bfrom\s*"|import\s*")([^"]+)"/gm;

/** The specifiers of one module, in order. */
export function specifiers(text: string): string[] {
  return [...text.matchAll(IMPORT_RE)].map((m) => m[2]!);
}

/**
 * Whether a frozen copy at `path` (a repo path inside the frozen tree `root`) may import `spec`: another copy of the
 * same tree, or the live config through LIVE_ADAPTER. `files` holds the tree's repo paths.
 */
export function importAllowed(
  root: string,
  path: string,
  spec: string,
  files: Readonly<Record<string, unknown>>,
): boolean {
  const inside = new URL(spec, `file:///frozen/${path}`).pathname;
  if (inside.startsWith("/frozen/") && Object.hasOwn(files, inside.slice("/frozen/".length))) return true;
  return new URL(spec, `file:///${root}/${path}`).pathname === `/${LIVE_ADAPTER}`;
}
