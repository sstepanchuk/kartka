// The module graph of the repository, from the TypeScript parser (TypeScript 7's API: one parse per file, no type
// check): what each .ts file imports and exports, and where each import resolves. The two ratchets read it:
// cycles.ts (no runtime import cycle) and exports.ts (no unused export). CODEMAP rule 10.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve, sep } from "node:path";

/** One imported name: `imported` is the name in the target ("default" for a default import). */
type ImportedName = { readonly imported: string; readonly typeOnly: boolean };

/** One module specifier of a file, with what it takes from the target. */
type ModuleUse = {
  readonly spec: string;
  /** The repository-relative file it resolves to, or null outside the repository (npm, node:, cloudflare:). */
  readonly target: string | null;
  /**
   * static: an import or export-from statement (a runtime edge unless typeOnly); dynamic: import("…");
   * type: typeof import("…") in a type; glob: a file import.meta.glob matches.
   */
  readonly kind: "static" | "dynamic" | "type" | "glob";
  /** The whole statement is `import type` / `export type` (erased; no runtime edge). */
  readonly typeOnly: boolean;
  /** The names it takes; "*" means every export (a namespace, dynamic or glob import). A re-export lists none. */
  readonly names: readonly ImportedName[] | "*";
};

/** What a file exports. */
type ModuleExports = {
  /** Names declared or listed here (`export const a`, `export { a as b }`, `export default`). */
  readonly local: ReadonlySet<string>;
  /** `export { a as b } from "x"`: b -> the target and a. */
  readonly reexports: ReadonlyMap<string, { readonly target: string | null; readonly name: string }>;
  /** `export * as ns from "x"`: ns -> the target. */
  readonly namespaces: ReadonlyMap<string, string | null>;
  /** `export * from "x"`: the targets. */
  readonly stars: readonly (string | null)[];
};

type ModuleInfo = { readonly file: string; readonly uses: readonly ModuleUse[]; readonly exports: ModuleExports };

export type Graph = { readonly repo: string; readonly modules: ReadonlyMap<string, ModuleInfo> };

/** The directories whose .ts files make the graph (node_modules and dot directories are skipped). */
const ROOTS = ["apps", "packages", "scripts"];

/** Every .ts file of the repository's packages (no .d.ts), repository-relative with "/" separators, sorted. */
export function sourceFiles(repo: string, roots: readonly string[] = ROOTS): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.name === "node_modules" || d.name.startsWith(".")) continue;
      const path = join(dir, d.name);
      if (d.isDirectory()) walk(path);
      else if (d.name.endsWith(".ts") && !d.name.endsWith(".d.ts")) out.push(relative(repo, path).split(sep).join("/"));
    }
  };
  for (const r of roots) if (existsSync(join(repo, r))) walk(join(repo, r));
  return out.sort();
}

type PackageExports = { readonly dir: string; readonly exports: Readonly<Record<string, string>> };

/** The workspace packages by name, with their `exports` maps (string targets only). */
function workspacePackages(repo: string): Map<string, PackageExports> {
  const out = new Map<string, PackageExports>();
  const members = (r: string) => (existsSync(join(repo, r)) ? readdirSync(join(repo, r)).map((n) => `${r}/${n}`) : []);
  const dirs = ["scripts", ...members("apps"), ...members("packages")];
  for (const dir of dirs) {
    const file = join(repo, dir, "package.json");
    if (!existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, "utf8")) as { name?: string; exports?: Record<string, unknown> };
    if (!pkg.name) continue;
    const exports: Record<string, string> = {};
    for (const [k, v] of Object.entries(pkg.exports ?? {})) if (typeof v === "string") exports[k] = v;
    out.set(pkg.name, { dir, exports });
  }
  return out;
}

/** A resolver of module specifiers, as the bundler resolves them (relative paths and the workspace packages). */
export function resolver(repo: string): (spec: string, from: string) => string | null {
  const packages = workspacePackages(repo);
  const file = (abs: string): string | null => {
    for (const p of [abs, `${abs}.ts`, join(abs, "index.ts")]) {
      if (existsSync(p) && statSync(p).isFile()) return relative(repo, p).split(sep).join("/");
    }
    return null;
  };
  return (specifier, from) => {
    // A query (Vite's "?raw") names the same file.
    const spec = specifier.replace(/\?.*$/, "");
    if (spec.startsWith("./") || spec.startsWith("../")) return file(resolve(repo, dirname(from), spec));
    const m = /^(@[^/]+\/[^/]+|[^@/][^/]*)(\/.*)?$/.exec(spec);
    const pkg = m ? packages.get(m[1]!) : undefined;
    if (!pkg) return null;
    const target = pkg.exports[m![2] ? `.${m![2]}` : "."];
    return target === undefined ? null : file(resolve(repo, pkg.dir, target));
  };
}

// The TypeScript 7 API (a native parser behind a small JS client) and its node kinds, loaded from the typescript
// package of this workspace.
type Node = { readonly kind: number; readonly parent?: Node; readonly [k: string]: unknown };
type TsApi = {
  createSourceFile(name: string, text: string): { sourceFile: Parsed; dispose(): void };
  close(): void;
};
type TsAst = { SyntaxKind: Readonly<Record<string, number>>; getChildren(n: Node): readonly Node[] };

/** The node kinds the analysis reads. */
const KINDS = [
  "CallExpression",
  "DefaultKeyword",
  "ExportAssignment",
  "ExportDeclaration",
  "ExportKeyword",
  "Identifier",
  "ImportDeclaration",
  "ImportType",
  "LiteralType",
  "NamespaceExport",
  "NamespaceImport",
  "QualifiedName",
  "VariableStatement",
] as const;
type Kinds = Readonly<Record<(typeof KINDS)[number], number>>;

async function loadTypeScript(): Promise<{ api: TsApi; ast: TsAst; kinds: Kinds }> {
  const require = createRequire(import.meta.url);
  const { API } = (await import(require.resolve("typescript/sync"))) as { API: new () => TsApi };
  const ast = (await import(require.resolve("typescript/ast"))) as TsAst;
  const kinds = {} as Record<(typeof KINDS)[number], number>;
  for (const k of KINDS) {
    const v = ast.SyntaxKind[k];
    if (v === undefined) throw new Error(`typescript/ast has no SyntaxKind.${k}`);
    kinds[k] = v;
  }
  return { api: new API(), ast, kinds };
}

const text = (n: unknown): string => (n as { text: string }).text;

type Parsed = Node & { statements: readonly Node[]; imports: readonly Node[] };
/** What analyse needs besides the parse: the node kinds, the file's resolver and every file a glob may match. */
type Context = {
  readonly kinds: Kinds;
  readonly resolve: (spec: string) => string | null;
  readonly files: readonly string[];
};

/** The parse of one file into its uses and exports. */
function analyse(ast: TsAst, sf: Parsed, file: string, source: string, ctx: Context): ModuleInfo {
  const resolve = ctx.resolve;
  const K = ctx.kinds;
  const uses: ModuleUse[] = [];
  const local = new Set<string>();
  const reexports = new Map<string, { target: string | null; name: string }>();
  const namespaces = new Map<string, string | null>();
  const stars: (string | null)[] = [];
  const has = (n: Node, kind: number): boolean =>
    ((n["modifiers"] as readonly Node[] | undefined) ?? []).some((m) => m.kind === kind);
  const bindingNames = (n: Node, out: string[]): void => {
    if (n.kind === K.Identifier) out.push(text(n));
    else for (const c of ast.getChildren(n)) bindingNames(c, out);
  };

  for (const st of sf.statements) {
    if (st.kind === K.ImportDeclaration) {
      const spec = text(st["moduleSpecifier"]);
      const clause = st["importClause"] as Node | undefined;
      const typeOnly = clause?.["isTypeOnly"] === true;
      let names: ImportedName[] | "*" = [];
      if (clause) {
        if (clause["name"]) names.push({ imported: "default", typeOnly });
        const bindings = clause["namedBindings"] as Node | undefined;
        if (bindings?.kind === K.NamespaceImport) names = "*";
        else if (bindings) {
          for (const e of bindings["elements"] as readonly Node[]) {
            names.push({
              imported: text(e["propertyName"] ?? e["name"]),
              typeOnly: typeOnly || e["isTypeOnly"] === true,
            });
          }
        }
      }
      uses.push({ spec, target: resolve(spec), kind: "static", typeOnly, names });
    } else if (st.kind === K.ExportDeclaration) {
      const typeOnly = st["isTypeOnly"] === true;
      const clause = st["exportClause"] as Node | undefined;
      const specNode = st["moduleSpecifier"] as Node | undefined;
      if (specNode === undefined) {
        // export { a, b as c }: local names
        for (const e of (clause?.["elements"] as readonly Node[] | undefined) ?? []) local.add(text(e["name"]));
        continue;
      }
      const spec = text(specNode);
      const target = resolve(spec);
      // A re-export is an edge, but it takes names only when its own export is used: exports.ts follows `stars`,
      // `namespaces` and `reexports`, so the use itself lists none.
      if (clause === undefined) stars.push(target);
      else if (clause.kind === K.NamespaceExport) namespaces.set(text(clause["name"]), target);
      else {
        for (const e of clause["elements"] as readonly Node[]) {
          reexports.set(text(e["name"]), { target, name: text(e["propertyName"] ?? e["name"]) });
        }
      }
      uses.push({ spec, target, kind: "static", typeOnly, names: [] });
    } else if (st.kind === K.ExportAssignment) {
      local.add("default");
    } else if (has(st, K.ExportKeyword)) {
      if (has(st, K.DefaultKeyword)) local.add("default");
      else if (st.kind === K.VariableStatement) {
        for (const d of (st["declarationList"] as Node)["declarations"] as readonly Node[]) {
          const out: string[] = [];
          bindingNames(d["name"] as Node, out);
          for (const n of out) local.add(n);
        }
      } else if (st["name"]) local.add(text(st["name"]));
    }
  }

  // import("x") and typeof import("x").Name: the specifiers the parser found outside the statements above.
  for (const lit of sf.imports) {
    const parent = lit.parent;
    if (parent === undefined || parent.kind === K.ImportDeclaration || parent.kind === K.ExportDeclaration) continue;
    const spec = text(lit);
    if (parent.kind === K.CallExpression) {
      uses.push({ spec, target: resolve(spec), kind: "dynamic", typeOnly: false, names: "*" });
    } else if (parent.kind === K.LiteralType && parent.parent?.kind === K.ImportType) {
      const qualifier = parent.parent?.["qualifier"] as Node | undefined;
      let first = qualifier;
      while (first && first.kind === K.QualifiedName) first = first["left"] as Node;
      const names: ModuleUse["names"] = first ? [{ imported: text(first), typeOnly: true }] : "*";
      uses.push({ spec, target: resolve(spec), kind: "type", typeOnly: true, names });
    }
  }

  // import.meta.glob("pattern", …): Vite expands it at test time; every .ts file it can match is used whole.
  for (const m of source.matchAll(/import\.meta\.glob\(\s*(["'`])([^"'`]+)\1/g)) {
    for (const target of globFiles(m[2]!, file, ctx.files))
      uses.push({ spec: m[2]!, target, kind: "glob", typeOnly: false, names: "*" });
  }

  return { file, uses, exports: { local, reexports, namespaces, stars } };
}

/** The .ts files of `files` that a Vite glob pattern (relative to `from`) matches: `*`, `**` and `{a,b}`. */
export function globFiles(pattern: string, from: string, files: readonly string[]): string[] {
  if (!pattern.startsWith("./") && !pattern.startsWith("../")) return [];
  const re = new RegExp(
    `^${pattern
      .replace(/[.+^$()|[\]\\]/g, "\\$&")
      .replace(/\{([^}]*)\}/g, (_, alts: string) => `(?:${alts.split(",").join("|")})`)
      .replace(/\*\*\//g, "(?:.*/)?")
      .replace(/\*/g, "[^/]*")}$`,
  );
  const base = dirname(from);
  return files.filter((f) => f.endsWith(".ts") && re.test(relativePosix(base, f)));
}

const relativePosix = (fromDir: string, to: string): string => {
  const r = relative(fromDir, to).split(sep).join("/");
  return r.startsWith(".") ? r : `./${r}`;
};

/** The graph of every file of `files` (repository-relative), parsed once. */
export async function buildGraph(repo: string, files: readonly string[] = sourceFiles(repo)): Promise<Graph> {
  const resolveSpec = resolver(repo);
  const { api, ast, kinds } = await loadTypeScript();
  const modules = new Map<string, ModuleInfo>();
  try {
    for (const file of files) {
      const source = readFileSync(join(repo, file), "utf8");
      const parsed = api.createSourceFile(`/${file}`, source);
      try {
        modules.set(
          file,
          analyse(ast, parsed.sourceFile, file, source, { kinds, resolve: (spec) => resolveSpec(spec, file), files }),
        );
      } finally {
        parsed.dispose();
      }
    }
  } finally {
    api.close();
  }
  return { repo, modules };
}
