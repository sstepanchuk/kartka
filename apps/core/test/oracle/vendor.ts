// The oracles' frozen copies (CODEMAP 8, the oracles). A rewrite of a pure module must give the
// output of the code it replaces, so the tests here run the old code beside the new one. The old code is not written by
// hand: this script copies it from one commit, file by file, with only the import specifiers rewritten, into
//   apps/core/test/oracle/frozen/<repo path>    (tokens.ts and its closure; the proto guards and query)
//   apps/shell/test/oracle/frozen/<repo path>   (the shell's bridge.ts, nav.ts, paths.ts and their closure)
// Each copy takes the whole import closure of its entries, so the frozen code imports no live code. The one exception is
// the generated deployment config (`apps/core/src/generated/deploy.gen.ts`: the hosts and the alias table), which is
// configuration, not logic: the copies read the live file through live-config.ts (only the names it gives), so old and
// new code run against the same hosts, and a config without the alias table (Q3) leaves the copies an empty one.
//
// Run from anywhere in the repo, after `pnpm configure`, with the commit to copy (a release tag, or the `refactor` head
// that an approved change landed on; never a lane's own HEAD, whose commits are not the baseline):
//   node apps/core/test/oracle/vendor.ts <commit>
// It rewrites both frozen/ trees and their SOURCE.json (the commit, and the sha256 of every copy, which
// tokens.test.ts and the shell's pure.test.ts check, so a hand edit fails). Re-vendor only when an approved change
// lands, and commit the copies with the change that they record.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { IMPORT_RE, LIVE_ADAPTER, LIVE_CONFIG, LIVE_NAMES } from "./imports.ts";

type Target = { out: string; entries: string[] };

/** Repo paths. Each frozen tree holds the closure of its entries. */
const TARGETS: readonly Target[] = [
  {
    out: "apps/core/test/oracle/frozen",
    entries: ["apps/core/src/tokens.ts", "packages/proto/src/guards.ts", "packages/proto/src/query.ts"],
  },
  {
    out: "apps/shell/test/oracle/frozen",
    entries: [
      "apps/shell/src/shell/bridge.ts",
      "apps/shell/src/shell/nav.ts",
      "apps/shell/src/paths.ts",
      "packages/proto/src/query.ts",
    ],
  },
];

/** The workspace packages whose `exports` the copies resolve: package name -> its directory. */
const PACKAGES: Readonly<Record<string, string>> = { "@kartka/proto": "packages/proto", "@kartka/core": "apps/core" };

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function resolver(root: string, sha: string): (from: string, spec: string) => string {
  const exportsOf = new Map<string, Record<string, string>>();
  const pkgExports = (dir: string): Record<string, string> => {
    let e = exportsOf.get(dir);
    if (e === undefined) {
      e = (JSON.parse(git(root, ["show", `${sha}:${dir}/package.json`])) as { exports: Record<string, string> })
        .exports;
      exportsOf.set(dir, e);
    }
    return e;
  };
  return (from, spec) => {
    if (spec.startsWith(".")) return posix.normalize(posix.join(posix.dirname(from), spec));
    for (const [name, dir] of Object.entries(PACKAGES)) {
      if (spec !== name && !spec.startsWith(`${name}/`)) continue;
      const sub = spec === name ? "." : `.${spec.slice(name.length)}`;
      const target = pkgExports(dir)[sub];
      if (target === undefined)
        throw new Error(`vendor: ${from} imports ${spec}, which ${dir}/package.json does not export`);
      return posix.normalize(posix.join(dir, target));
    }
    throw new Error(`vendor: ${from} imports ${spec}, outside the workspace: an oracle must stay pure`);
  };
}

function relative(fromFile: string, toFile: string): string {
  const r = posix.relative(posix.dirname(fromFile), toFile);
  return r.startsWith(".") ? r : `./${r}`;
}

type Source = { ref: string; sha: string; subject: string; files: Record<string, string> };

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** The header every copy starts with; frozen.test.ts reads the commit from it. */
function header(path: string, sha: string): string {
  return `// FROZEN: ${path} at ${sha}, copied by apps/core/test/oracle/vendor.ts (imports rewritten only). Do not edit.\n`;
}

function vendor(root: string, ref: string): void {
  const sha = git(root, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const subject = git(root, ["log", "-1", "--format=%s", sha]).trim();
  const resolve = resolver(root, sha);
  for (const t of TARGETS) {
    const outDir = join(root, t.out);
    rmSync(outDir, { recursive: true, force: true });
    const files: Record<string, string> = {};
    const queue = [...t.entries];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const path = queue.shift()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const text = git(root, ["show", `${sha}:${path}`]);
      // Each specifier, resolved to a repo path, becomes a path between copies (or to the live config).
      const rewritten = text.replace(IMPORT_RE, (_m, lead: string, spec: string) => {
        const to = resolve(path, spec);
        if (to === LIVE_CONFIG) {
          const names =
            /\{([^}]*)\}/
              .exec(lead)?.[1]
              ?.split(",")
              .map((n) => n.trim().replace(/^type\s+/, ""))
              .filter((n) => n !== "") ?? [];
          const unknown = names.filter((n) => !LIVE_NAMES.includes(n));
          if (names.length === 0 || unknown.length > 0)
            throw new Error(
              `${path} reads ${unknown.join(", ") || "all"} of the live config: add it to ${LIVE_ADAPTER}`,
            );
          return `${lead}${relative(posix.join(t.out, path), LIVE_ADAPTER)}"`;
        }
        queue.push(to);
        return `${lead}${relative(path, to)}"`;
      });
      const body = header(path, sha) + rewritten;
      const file = join(outDir, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body);
      files[path] = sha256(body);
    }
    const source: Source = {
      ref,
      sha,
      subject,
      files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1))),
    };
    writeFileSync(join(outDir, "SOURCE.json"), `${JSON.stringify(source, null, 2)}\n`);
    console.log(`vendor: ${t.out}: ${Object.keys(files).length} files from ${sha.slice(0, 7)} (${ref})`);
  }
}

if (import.meta.main) {
  const ref = process.argv[2];
  if (ref === undefined || ref === "") {
    console.error("usage: node apps/core/test/oracle/vendor.ts <commit>   (the baseline commit, e.g. a release tag)");
    process.exit(2);
  }
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  vendor(root, ref);
}
