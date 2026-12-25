// The two ratchets (scripts/ratchet/): the module graph on a fixture of every import and export form, the runtime
// cycles, the unused exports, the list rules (only shrink, a move keeps its lane), and the graph's runtime edges
// against esbuild's own on the real bundles.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type Plugin } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runtimeCycles, runtimeEdges } from "../ratchet/cycles.ts";
import { checked, ROOTS, unusedExports } from "../ratchet/exports.ts";
import { buildGraph, globFiles, resolver, sourceFiles, type Graph } from "../ratchet/graph.ts";
import { formatAllow, parseAllow, RATCHETS, updated, verdict } from "../ratchet/ratchet.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url));

/** A throwaway repository: `files` by repository-relative path. */
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "kartka-ratchet-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

describe("the module graph", () => {
  let root: string;
  let g: Graph;
  beforeAll(async () => {
    root = tree({
      "packages/wire/package.json": JSON.stringify({
        name: "@x/wire",
        exports: { ".": "./src/index.ts", "./ids": "./src/ids.ts" },
      }),
      "packages/wire/src/index.ts": 'export * from "./ids.ts";\nexport * as more from "./more.ts";\n',
      "packages/wire/src/ids.ts": "export const ID = 1;\nexport type Id = string;\nexport default 3;\n",
      "packages/wire/src/more.ts": "export const M = 1;\n",
      "apps/a/src/main.ts": [
        'import type { Id } from "@x/wire/ids";',
        'import { type Id as I2, ID } from "@x/wire";',
        'import * as all from "./all.ts";',
        'import def from "../../../packages/wire/src/ids.ts";',
        'import "./side.ts";',
        'export { ID as Again, default as Def } from "@x/wire/ids";',
        "export const [p, { q }] = [1, { q: 2 }];",
        'export default function main() { return import("./lazy.ts"); }',
        'let t: typeof import("./typed.ts").T.Inner;',
        'const raw = import.meta.glob("./g/*.ts");',
        'import data from "./data.json?raw";',
        "const local = 1;",
        "export { local as renamed };",
        "",
      ].join("\n"),
      "apps/a/src/all.ts": "export const A1 = 1;\n",
      "apps/a/src/side.ts": "export const S = 1;\n",
      "apps/a/src/lazy.ts": "export const L = 1;\n",
      "apps/a/src/typed.ts": "export namespace T { export type Inner = 1; }\nexport const unusedHere = 1;\n",
      "apps/a/src/g/one.ts": "export const G = 1;\n",
      "apps/a/src/data.json": "{}",
      "apps/a/node_modules/skip/index.ts": "export const never = 1;\n",
      "apps/a/src/types.d.ts": "declare const x: number;\n",
    });
    g = await buildGraph(root);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("reads every .ts file but node_modules and .d.ts", () => {
    expect(sourceFiles(root)).toEqual([
      "apps/a/src/all.ts",
      "apps/a/src/g/one.ts",
      "apps/a/src/lazy.ts",
      "apps/a/src/main.ts",
      "apps/a/src/side.ts",
      "apps/a/src/typed.ts",
      "packages/wire/src/ids.ts",
      "packages/wire/src/index.ts",
      "packages/wire/src/more.ts",
    ]);
  });

  it("resolves relative paths and workspace packages through their exports; npm and node: stay outside", () => {
    const r = resolver(root);
    expect(r("@x/wire", "apps/a/src/main.ts")).toBe("packages/wire/src/index.ts");
    expect(r("@x/wire/ids", "apps/a/src/main.ts")).toBe("packages/wire/src/ids.ts");
    expect(r("@x/wire/nope", "apps/a/src/main.ts")).toBeNull();
    expect(r("./all.ts", "apps/a/src/main.ts")).toBe("apps/a/src/all.ts");
    expect(r("./data.json?raw", "apps/a/src/main.ts")).toBe("apps/a/src/data.json");
    expect(r("vitest", "apps/a/src/main.ts")).toBeNull();
    expect(r("node:fs", "apps/a/src/main.ts")).toBeNull();
  });

  it("records each import form with its names, and each export", () => {
    const main = g.modules.get("apps/a/src/main.ts")!;
    const uses = main.uses.map((u) => [
      u.spec,
      u.kind,
      u.typeOnly,
      u.names === "*" ? "*" : u.names.map((n) => `${n.imported}${n.typeOnly ? ":type" : ""}`).join(","),
    ]);
    expect(uses).toEqual([
      ["@x/wire/ids", "static", true, "Id:type"],
      ["@x/wire", "static", false, "Id:type,ID"],
      ["./all.ts", "static", false, "*"],
      ["../../../packages/wire/src/ids.ts", "static", false, "default"],
      ["./side.ts", "static", false, ""],
      ["@x/wire/ids", "static", false, ""],
      ["./data.json?raw", "static", false, "default"],
      ["./lazy.ts", "dynamic", false, "*"],
      ["./typed.ts", "type", true, "T:type"],
      ["./g/*.ts", "glob", false, "*"],
    ]);
    expect([...main.exports.local].sort()).toEqual(["default", "p", "q", "renamed"]);
    expect([...main.exports.reexports]).toEqual([
      ["Again", { target: "packages/wire/src/ids.ts", name: "ID" }],
      ["Def", { target: "packages/wire/src/ids.ts", name: "default" }],
    ]);
    const index = g.modules.get("packages/wire/src/index.ts")!;
    expect(index.exports.stars).toEqual(["packages/wire/src/ids.ts"]);
    expect([...index.exports.namespaces]).toEqual([["more", "packages/wire/src/more.ts"]]);
  });

  it("matches Vite globs with *, ** and {a,b}", () => {
    const files = ["t/a.ts", "t/x/b.ts", "t/c.json", "t/d.ts"];
    expect(globFiles("./*.ts", "t/main.ts", files)).toEqual(["t/a.ts", "t/d.ts"]);
    expect(globFiles("./**/*.ts", "t/main.ts", files)).toEqual(["t/a.ts", "t/x/b.ts", "t/d.ts"]);
    expect(globFiles("./{a,d}.ts", "t/main.ts", files)).toEqual(["t/a.ts", "t/d.ts"]);
    expect(globFiles("pkg/*", "t/main.ts", files)).toEqual([]);
  });

  it("finds the unused exports: re-exports pass a use on, a namespace or dynamic import takes all, a root needs none", () => {
    expect(unusedExports(g, new Map())).toEqual([
      // main.ts: nothing imports it (it is no root here); its re-exports and its own exports are all unused.
      "apps/a/src/main.ts#Again",
      "apps/a/src/main.ts#Def",
      "apps/a/src/main.ts#default",
      "apps/a/src/main.ts#p",
      "apps/a/src/main.ts#q",
      "apps/a/src/main.ts#renamed",
      // A bare import takes no name.
      "apps/a/src/side.ts#S",
      // typeof import("./typed.ts").T takes T only.
      "apps/a/src/typed.ts#unusedHere",
      // index.ts: `ID` and `Id` reach ids.ts through `export *`; `more` is not imported.
      "packages/wire/src/index.ts#more",
      "packages/wire/src/more.ts#M",
    ]);
    // As a root, main.ts uses its own exports, and its re-exports pass the use on to ids.ts.
    const asRoot = unusedExports(g, new Map([["apps/a/src/main.ts", "the entry"]]));
    expect(asRoot).toEqual([
      "apps/a/src/side.ts#S",
      "apps/a/src/typed.ts#unusedHere",
      "packages/wire/src/index.ts#more",
      "packages/wire/src/more.ts#M",
    ]);
  });

  it("checks no test, config, generated module or frozen copy", () => {
    const skipped = [
      "a/x.test.ts",
      "a/vitest.config.ts",
      "a/src/generated/rt.gen.ts",
      "apps/core/test/oracle/frozen/packages/proto/src/ids.ts",
    ];
    expect(skipped.some(checked)).toBe(false);
    expect(["a/src/x.ts", "scripts/test/cf-fake.ts", "scripts/configure.ts"].every(checked)).toBe(true);
    expect(() => unusedExports(g, new Map([["apps/a/src/moved.ts", "an entry that moved"]]))).toThrow(
      "the root apps/a/src/moved.ts is not in the tree: update ROOTS in scripts/ratchet/exports.ts",
    );
  });
});

describe("runtime cycles", () => {
  it("a static import closes a cycle; import type and import() do not; `import { type X }` still does", async () => {
    const root = tree({
      "apps/a/src/a.ts": 'import { B } from "./b.ts";\nexport const A = B;\n',
      "apps/a/src/b.ts": 'import type { A } from "./a.ts";\nimport { C } from "./c.ts";\nexport const B = C;\n',
      "apps/a/src/c.ts": 'export const C = 1;\nexport const lazy = () => import("./a.ts");\n',
      "apps/a/src/d.ts": 'import { type E } from "./e.ts";\nexport type D = E;\n',
      "apps/a/src/e.ts": 'export { type D as E } from "./d.ts";\n',
      "apps/a/src/self.ts": 'import "./self.ts";\n',
    });
    try {
      const g = await buildGraph(root);
      expect(runtimeEdges(g).get("apps/a/src/b.ts")).toEqual(["apps/a/src/c.ts"]);
      expect(runtimeCycles(g)).toEqual([["apps/a/src/d.ts", "apps/a/src/e.ts"], ["apps/a/src/self.ts"]]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("the repository's runtime edges are esbuild's own, for every bundle and the Worker", async () => {
    const g = await buildGraph(REPO);
    for (const root of ROOTS.keys()) expect(g.modules.has(root), root).toBe(true);
    const edges = runtimeEdges(g);
    // npm packages, node: and cloudflare: stay outside, as the graph leaves them; the workspace packages resolve.
    const outside: Plugin = {
      name: "outside",
      setup(b) {
        b.onResolve({ filter: /.*/ }, (a) =>
          /^(\.|\/|@kartka\/)/.test(a.path) ? undefined : { path: a.path, external: true },
        );
      },
    };
    for (const entry of [
      "apps/shell/src/shell.ts",
      "apps/shell/src/rt.ts",
      "apps/shell/src/viewer.ts",
      "apps/shell/src/share/panel.ts",
      "apps/core/src/index.ts",
    ]) {
      const r = await build({
        entryPoints: [join(REPO, entry)],
        absWorkingDir: REPO,
        bundle: true,
        write: false,
        metafile: true,
        format: "esm",
        platform: "neutral",
        conditions: ["workerd", "worker", "browser"],
        external: ["/share.*"],
        plugins: [outside],
        tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
        logLevel: "silent",
      });
      for (const [file, input] of Object.entries(r.metafile.inputs)) {
        const theirs = [
          ...new Set(input.imports.filter((i) => i.kind === "import-statement" && !i.external).map((i) => i.path)),
        ].sort();
        expect(edges.get(file), `${entry}: ${file}`).toEqual(theirs);
      }
    }
  });
});

describe("the allow lists", () => {
  const exports = RATCHETS.find((r) => r.name === "exports")!;
  const cycles = RATCHETS.find((r) => r.name === "cycles")!;

  it("are one sorted entry a line, with an optional lane, and comments", () => {
    const text = formatAllow("// head", [
      { key: "b.ts#x", lane: null },
      { key: "a.ts#y", lane: "P1b" },
    ]);
    expect(text).toBe("// head\na.ts#y @P1b\nb.ts#x\n");
    expect(parseAllow(`${text}\n// note\n`)).toEqual([
      { key: "a.ts#y", lane: "P1b" },
      { key: "b.ts#x", lane: null },
    ]);
  });

  it("a check fails on a new entry and reports a gone one", () => {
    const v = verdict(
      [
        { key: "a.ts#x", lane: null },
        { key: "a.ts#gone", lane: null },
      ],
      ["a.ts#x", "b.ts#new"],
    );
    expect(v).toEqual({ added: ["b.ts#new"], gone: [{ key: "a.ts#gone", lane: null }], marked: [] });
  });

  it("names each entry still in the tree that a lane is to remove (--strict fails on one: the close-out X)", () => {
    const allowed = [
      { key: "a.ts#x", lane: null },
      { key: "a.ts#model", lane: "S1" },
      { key: "a.ts#gone", lane: "S3" },
    ];
    expect(verdict(allowed, ["a.ts#x", "a.ts#model"]).marked).toEqual([{ key: "a.ts#model", lane: "S1" }]);
    expect(verdict(allowed, ["a.ts#x"]).marked).toEqual([]);
  });

  it("--update takes a moved entry in place of the gone one and keeps its lane, and refuses growth", () => {
    const allowed = [
      { key: "apps/core/src/contracts.ts#ACCESS_TO_ERROR_CODE", lane: "P1b" },
      { key: "apps/core/src/a.ts#keep", lane: null },
    ];
    expect(
      updated(exports, allowed, ["apps/core/src/a.ts#keep", "apps/core/src/contracts/fault.ts#ACCESS_TO_ERROR_CODE"]),
    ).toEqual({
      entries: [
        { key: "apps/core/src/a.ts#keep", lane: null },
        { key: "apps/core/src/contracts/fault.ts#ACCESS_TO_ERROR_CODE", lane: "P1b" },
      ],
    });
    // Shrinking is always fine.
    expect(updated(exports, allowed, [])).toEqual({ entries: [] });
    // A new name is new, even with an entry gone: the list may not grow, nor trade one export for another.
    expect(updated(exports, allowed, ["apps/core/src/a.ts#keep", "apps/core/src/a.ts#other"])).toEqual({
      refused: ["apps/core/src/a.ts#other"],
    });
    // One gone entry covers one move only.
    expect(updated(exports, allowed, ["x.ts#ACCESS_TO_ERROR_CODE", "y.ts#ACCESS_TO_ERROR_CODE"])).toEqual({
      refused: ["y.ts#ACCESS_TO_ERROR_CODE"],
    });
    // A cycle moves when its files keep their names.
    expect(updated(cycles, [{ key: "a/x.ts a/y.ts", lane: null }], ["b/x.ts b/y.ts"])).toEqual({
      entries: [{ key: "b/x.ts b/y.ts", lane: null }],
    });
    expect(updated(cycles, [{ key: "a/x.ts a/y.ts", lane: null }], ["a/x.ts a/y.ts a/z.ts"])).toEqual({
      refused: ["a/x.ts a/y.ts a/z.ts"],
    });
  });
});
