// The tree rules on core's import graph (CODEMAP 2), from the ratchets' module graph (scripts/ratchet/graph.ts):
// rule 4, `domain/` is pure: it imports only `lib/`, `contracts/`, its own modules and proto, and it never names
// `Request` or `Env` (rule 6); rule 5, `do/` imports only `lib/`, `contracts/`, `domain/`, `tokens/`, its own modules,
// proto and the platform (`cloudflare:workers`), never `edge/`, `routes/`, `mcp/`, `publish/` or a surface. Every
// import counts, type-only ones too: a rule is about what a module knows. Rule 11: contracts/compat.ts names every
// module of core whose comments word a one-release compat field.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildGraph, sourceFiles, type Graph } from "../ratchet/graph.ts";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const CORE = "apps/core/src";

type Rule = {
  /** The folder of core the rule is about. */
  readonly dir: string;
  /** Core folders it may import from. */
  readonly core: readonly string[];
  /** Workspace packages it may import from. */
  readonly packages: readonly string[];
  /** Specifiers outside the repository (npm, node:, cloudflare:) it may import. */
  readonly outside: readonly string[];
};

const RULES: Readonly<Record<string, Rule>> = {
  "rule 4: domain/": { dir: "domain", core: ["lib", "contracts", "domain"], packages: ["proto"], outside: [] },
  "rule 5: do/": {
    dir: "do",
    core: ["lib", "contracts", "domain", "tokens", "do"],
    packages: ["proto"],
    outside: ["cloudflare:workers"],
  },
};

/** Every import of a module under `rule.dir` that the rule does not allow, as "<file> -> <target or specifier>". */
function broken(g: Graph, rule: Rule): string[] {
  const out: string[] = [];
  for (const [file, m] of g.modules) {
    if (!file.startsWith(`${CORE}/${rule.dir}/`)) continue;
    for (const u of m.uses) {
      const t = u.target;
      const ok =
        t === null
          ? rule.outside.includes(u.spec)
          : rule.core.some((d) => t.startsWith(`${CORE}/${d}/`)) ||
            rule.packages.some((p) => t.startsWith(`packages/${p}/`));
      if (!ok) out.push(`${file} -> ${t ?? u.spec}`);
    }
  }
  return out.sort();
}

/** The files of `dir` whose code (comments dropped) names `Request` or `Env`. */
function platformNames(repo: string, files: readonly string[], dir: string): string[] {
  return files
    .filter((f) => f.startsWith(`${CORE}/${dir}/`))
    .filter((f) => {
      const code = readFileSync(join(repo, f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/.*$/gm, "");
      return /\b(Request|Env)\b/.test(code);
    });
}

/** The words of a one-release compat field (CODEMAP rule 11): a reader of an older release, an old Worker or DO, R1. */
const COMPAT_WORDS = /\bolder release\b|\bold (?:Worker|DO)s?\b|\bone release\b|\bR1\b/;
const COMPAT = `${CORE}/contracts/compat.ts`;

/**
 * What breaks rule 11's list: a module whose comments word a compat field that compat.ts does not name (by its path
 * under core's src, in backticks), and a path that compat.ts names but the tree does not have.
 */
function compatUnnamed(repo: string, files: readonly string[]): string[] {
  const list = readFileSync(join(repo, COMPAT), "utf8");
  const named = new Set([...list.matchAll(/`([\w/-]+\.ts)`/g)].map((m) => `${CORE}/${m[1]}`));
  const comments = (f: string): string =>
    (readFileSync(join(repo, f), "utf8").match(/\/\*[\s\S]*?\*\/|\/\/.*$/gm) ?? []).join("\n");
  const unnamed = files
    .filter((f) => f !== COMPAT && !named.has(f) && COMPAT_WORDS.test(comments(f)))
    .map((f) => `${f}: not named`);
  const missing = [...named].filter((f) => !files.includes(f)).map((f) => `${f}: not in the tree`);
  return [...unnamed, ...missing].sort();
}

describe("core's tree rules", async () => {
  const files = sourceFiles(REPO).filter((f) => f.startsWith(`${CORE}/`));
  const g = await buildGraph(REPO, files);

  for (const [name, rule] of Object.entries(RULES)) {
    it(`${name} imports only what the rule allows`, () => {
      expect(
        [...g.modules.keys()].some((f) => f.startsWith(`${CORE}/${rule.dir}/`)),
        "the folder exists",
      ).toBe(true);
      expect(broken(g, rule)).toEqual([]);
    });
  }

  it("rule 6: domain/ knows nothing about Request or Env", () => {
    expect(platformNames(REPO, files, "domain")).toEqual([]);
  });

  it("rule 11: contracts/compat.ts names every module that words a one-release compat field", () => {
    expect(compatUnnamed(REPO, files)).toEqual([]);
  });

  it("the checks see a break: a tree that breaks each rule", async () => {
    const root = mkdtempSync(join(tmpdir(), "kartka-rules-"));
    try {
      const put = (path: string, text: string) => {
        mkdirSync(dirname(join(root, path)), { recursive: true });
        writeFileSync(join(root, path), text);
      };
      put(`${CORE}/routes/x.ts`, "export const x = 1;\n");
      put(`${CORE}/mcp/y.ts`, "export type Y = number;\n");
      put(`${CORE}/lib/z.ts`, "export const z = 1;\n");
      put("packages/site/src/h.ts", "export const h = 1;\n");
      put(
        `${CORE}/domain/a.ts`,
        'import { x } from "../routes/x.ts";\nimport { z } from "../lib/z.ts";\nexport const a = (r: Request) => x + z;\n',
      );
      put(
        `${CORE}/domain/b.ts`,
        'import type { Y } from "../mcp/y.ts";\nimport { h } from "../../../../packages/site/src/h.ts";\nexport const b: Y = h;\n',
      );
      put(
        `${CORE}/do/c.ts`,
        'import { x } from "../routes/x.ts";\nimport { a } from "../domain/a.ts";\nimport { DurableObject } from "cloudflare:workers";\nimport { z } from "zod";\nexport const c = [x, a, DurableObject, z];\n',
      );
      const fixture = sourceFiles(root);
      const fg = await buildGraph(root, fixture);
      expect(broken(fg, RULES["rule 4: domain/"]!)).toEqual([
        `${CORE}/domain/a.ts -> ${CORE}/routes/x.ts`,
        `${CORE}/domain/b.ts -> ${CORE}/mcp/y.ts`,
        `${CORE}/domain/b.ts -> packages/site/src/h.ts`,
      ]);
      expect(broken(fg, RULES["rule 5: do/"]!)).toEqual([
        `${CORE}/do/c.ts -> ${CORE}/routes/x.ts`,
        `${CORE}/do/c.ts -> zod`,
      ]);
      expect(platformNames(root, fixture, "domain")).toEqual([`${CORE}/domain/a.ts`]);
      put(COMPAT, "// The fields: `routes/x.ts` and `do/gone.ts`.\n");
      put(`${CORE}/mcp/y.ts`, "// An old DO answers every row.\nexport type Y = number;\n");
      put(`${CORE}/routes/x.ts`, "/** For one release. */\nexport const x = 1;\n");
      put(`${CORE}/lib/z.ts`, 'export const z = "an old Worker";\n');
      expect(compatUnnamed(root, sourceFiles(root))).toEqual([
        `${CORE}/do/gone.ts: not in the tree`,
        `${CORE}/mcp/y.ts: not named`,
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
