// The unused exports of a graph (CODEMAP rule 10): an export that no other file takes. The workspace
// packages are private and all their importers are in this repository, so a package's `exports` map makes nothing
// used by itself; only an import does. Tests are importers like any other file.
//
// Used by an import: a named or default import takes its names; a namespace import, a dynamic import() and a file
// that import.meta.glob matches take every export; `typeof import("x").Name` takes Name. A re-export (`export *`,
// `export * as ns`, `export { a } from`) passes a use on to its target; on its own it takes nothing.
// Used as a root: the entries that something outside the graph loads (ROOTS). Not checked: tests, configs, the
// generated modules and the vendored copies under a `frozen/` directory (the oracles' copies of a release, which
// must stay byte-equal to it), as `checked` says.

import type { Graph } from "./graph.ts";

/** Files whose every export is used by something outside the import graph. */
export const ROOTS: ReadonlyMap<string, string> = new Map([
  ["apps/core/src/index.ts", "the Worker: wrangler takes its default export and the Durable Object classes"],
  ["apps/shell/src/shell.ts", "the shell.js bundle"],
  ["apps/shell/src/rt.ts", "the rt bundle, inlined into each page"],
  ["apps/shell/src/viewer.ts", "the chat viewer bundle"],
  ["apps/shell/src/share/panel.ts", "share.js: shell.js loads it with import(SHARE_JS), a URL, not a path"],
  ["packages/proto/src/page-api.ts", "read as text: it becomes kartka.d.ts for agents"],
  [
    "apps/shell/test/dom/workers-stub.ts",
    "the dom project's `cloudflare:workers` (an alias in apps/shell/vitest.config.ts)",
  ],
  [
    "apps/shell/test/dom/share-fake.ts",
    "share.js in shell-share.test.ts: shell.ts calls its mount() at the mocked SHARE_JS path",
  ],
]);

/** Whether a file's exports are checked: not a test, a config, a generated module or a frozen copy. */
export function checked(file: string): boolean {
  if (file.endsWith(".test.ts") || /(^|\/)[\w.-]+\.config\.ts$/.test(file)) return false;
  return !file.includes("/generated/") && !file.includes("/frozen/");
}

/** Every unused export of the checked files, as "file#name", sorted. */
export function unusedExports(g: Graph, roots: ReadonlyMap<string, string> = ROOTS): string[] {
  const used = new Set<string>();
  const markAll = (file: string | null, seen = new Set<string>()): void => {
    const m = file === null ? undefined : g.modules.get(file);
    if (m === undefined || seen.has(m.file)) return;
    seen.add(m.file);
    for (const name of m.exports.local) used.add(`${m.file}#${name}`);
    for (const [name, r] of m.exports.reexports) {
      used.add(`${m.file}#${name}`);
      mark(r.target, r.name);
    }
    for (const [name, target] of m.exports.namespaces) {
      used.add(`${m.file}#${name}`);
      markAll(target, seen);
    }
    for (const target of m.exports.stars) markAll(target, seen);
  };
  const mark = (file: string | null, name: string, seen = new Set<string>()): void => {
    const m = file === null ? undefined : g.modules.get(file);
    if (m === undefined || seen.has(m.file)) return;
    seen.add(m.file);
    if (m.exports.local.has(name)) used.add(`${m.file}#${name}`);
    else if (m.exports.reexports.has(name)) {
      used.add(`${m.file}#${name}`);
      const r = m.exports.reexports.get(name)!;
      mark(r.target, r.name);
    } else if (m.exports.namespaces.has(name)) {
      used.add(`${m.file}#${name}`);
      markAll(m.exports.namespaces.get(name)!);
    } else if (name !== "default") {
      // `export *` passes every name but the default one.
      for (const target of m.exports.stars) mark(target, name, seen);
    }
  };

  for (const root of roots.keys()) {
    if (!g.modules.has(root))
      throw new Error(`the root ${root} is not in the tree: update ROOTS in scripts/ratchet/exports.ts`);
    markAll(root);
  }
  for (const m of g.modules.values()) {
    for (const u of m.uses) {
      if (u.target === null || u.target === m.file) continue;
      if (u.names === "*") markAll(u.target);
      else for (const n of u.names) mark(u.target, n.imported);
    }
  }

  const out: string[] = [];
  for (const m of g.modules.values()) {
    if (!checked(m.file)) continue;
    const names = [...m.exports.local, ...m.exports.reexports.keys(), ...m.exports.namespaces.keys()];
    for (const name of new Set(names)) if (!used.has(`${m.file}#${name}`)) out.push(`${m.file}#${name}`);
  }
  return out.sort();
}
