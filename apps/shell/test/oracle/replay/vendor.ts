// The baseline of the client engine's replay (U6; CODEMAP 8, the replay): the card client as the owner runs it before
// the refactor, the Shell of the live release tag r-2026-12-24-pill (apps/shell/src/shell/app.ts, with the navigator
// it runs over, shell/nav.ts), so that replay.test.ts drives that Shell and the live one with the same script. The copy
// is not written by hand: this script copies the whole import closure of both entries at the tag with
// `git show <tag>:<path>`, every file byte for byte under one header line, into
//   apps/shell/test/oracle/replay/frozen/<repo path>
// The closure crosses the workspace (apps/shell/src, apps/core/src, packages/proto/src, as the tag's package.json
// `exports` resolve them), type-only imports included: the old Shell takes its own ShellDeps, never the live seam, so
// the frozen code imports no live code. The one exception is the generated deployment config (the hosts), read through
// apps/core/test/oracle/live-config.ts as the P0.7 oracles read it (imports.ts LIVE_NAMES), so both Shells judge one host.
//
// What is not byte for byte, and why: each import specifier is rewritten to the path of its copy. The tag's Shell
// imports `@kartka/core/hosts` and `@kartka/core/tokens`, and the shell no longer depends on @kartka/core; its
// `@kartka/proto/...` imports name the tag's proto, which the live package is not (B5, B24 and the U-model moves changed
// it). A package-name import cannot resolve to a copy without a resolver for this tree in the vitest and tsc configs,
// which the replay does not own. So the specifier is the one thing that changes, and SOURCE.json proves the rest:
// for every copy its sha256, the git blob id of the file at the tag, and each rewrite in order (`[tag specifier,
// copy specifier]`). replay.test.ts puts the tag's specifiers back, drops the header, and requires the tag's blob id,
// so a copy holds exactly the tag's bytes, and a hand edit fails.
//
//   node apps/shell/test/oracle/replay/vendor.ts r-2026-12-24-pill
//
// Every part of the tag's Shell runs in the replay: its socket, cache, outbox, subscriptions, frames, chat pages, upload,
// local map, navigation and probe. One method is not called: `local.load`, which the tag's rt sent once at start and
// which B24 removed with no successor (the frame's name carries the items), so the two Shells have no call to compare.
//
// Run after `pnpm configure` (live-config.ts reads the generated hosts). The baseline moves only to a newer live release
// tag: an approved change that lands in the refactor is an expectation of replay.test.ts (APPROVED), never a new copy.
// A Node script with no Node types in its tsconfig (test/oracle has none): it reaches Node through
// process.getBuiltinModule.

import { IMPORT_RE, LIVE_ADAPTER, LIVE_CONFIG, LIVE_NAMES } from "../../../../core/test/oracle/imports.ts";

type Fs = {
  mkdirSync(path: string, options: { recursive: true }): void;
  rmSync(path: string, options: { recursive: true; force: true }): void;
  writeFileSync(path: string, text: string): void;
};
type ChildProcess = {
  execFileSync(cmd: string, args: string[], options: { cwd: string; encoding: "utf8"; maxBuffer: number }): string;
};
type NodeCrypto = { createHash(alg: "sha256"): { update(text: string): { digest(enc: "hex"): string } } };
type Path = {
  posix: {
    join(...p: string[]): string;
    dirname(p: string): string;
    normalize(p: string): string;
    relative(a: string, b: string): string;
  };
};
declare const process: { getBuiltinModule(id: string): unknown; argv: string[]; exit(code: number): never };

const fs = process.getBuiltinModule("node:fs") as Fs;
const { execFileSync } = process.getBuiltinModule("node:child_process") as ChildProcess;
const { createHash } = process.getBuiltinModule("node:crypto") as NodeCrypto;
const { posix } = process.getBuiltinModule("node:path") as Path;

/** The frozen tree (a repository path), and the entries whose closure it holds. */
const OUT = "apps/shell/test/oracle/replay/frozen";
const ENTRIES = ["apps/shell/src/shell/app.ts", "apps/shell/src/shell/nav.ts"];

/** The workspace packages whose `exports` (at the tag) the copies resolve: package name -> its directory. */
const PACKAGES: Readonly<Record<string, string>> = { "@kartka/proto": "packages/proto", "@kartka/core": "apps/core" };

/** What SOURCE.json holds (replay.test.ts reads it). */
type ReplaySource = {
  /** The tag as named, its tag object, and the commit it points at. */
  ref: string;
  tag: string | null;
  sha: string;
  subject: string;
  /** Per repo path: the copy's sha256, the blob id at the tag, and each specifier rewrite in order. */
  files: Record<string, { sha256: string; blob: string; rewrites: [string, string][] }>;
};

function git(root: string, args: string[]): string {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function relative(fromFile: string, toFile: string): string {
  const r = posix.relative(posix.dirname(fromFile), toFile);
  return r.startsWith(".") ? r : `./${r}`;
}

/** The header every copy starts with; replay.test.ts reads the tag and the commit from it. */
function header(path: string, ref: string, sha: string): string {
  return `// FROZEN: ${path} at ${ref} (${sha}), copied by ${OUT.replace(/frozen$/, "vendor.ts")} (import specifiers rewritten only). Do not edit.\n`;
}

function resolver(root: string, sha: string): (from: string, spec: string) => string {
  const exportsOf = new Map<string, Record<string, string>>();
  return (from, spec) => {
    if (spec.startsWith(".")) return posix.normalize(posix.join(posix.dirname(from), spec));
    for (const [name, dir] of Object.entries(PACKAGES)) {
      if (spec !== name && !spec.startsWith(`${name}/`)) continue;
      let e = exportsOf.get(dir);
      if (e === undefined) {
        e = (JSON.parse(git(root, ["show", `${sha}:${dir}/package.json`])) as { exports: Record<string, string> })
          .exports;
        exportsOf.set(dir, e);
      }
      const target = e[spec === name ? "." : `.${spec.slice(name.length)}`];
      if (target === undefined)
        throw new Error(`vendor: ${from} imports ${spec}, which ${dir}/package.json does not export`);
      return posix.normalize(posix.join(dir, target));
    }
    throw new Error(`vendor: ${from} imports ${spec}, outside the workspace`);
  };
}

function vendor(root: string, ref: string): void {
  const sha = git(root, ["rev-parse", "--verify", `${ref}^{commit}`]).trim();
  const tagObject = git(root, ["rev-parse", "--verify", ref]).trim();
  const tag = tagObject === sha ? null : tagObject;
  const subject = git(root, ["log", "-1", "--format=%s", sha]).trim();
  const resolve = resolver(root, sha);
  fs.rmSync(posix.join(root, OUT), { recursive: true, force: true });
  const files: ReplaySource["files"] = {};
  const queue = [...ENTRIES];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const path = queue.shift()!;
    if (seen.has(path)) continue;
    seen.add(path);
    const text = git(root, ["show", `${sha}:${path}`]);
    const copy = posix.join(OUT, path);
    const rewrites: [string, string][] = [];
    const rewritten = text.replace(IMPORT_RE, (_m, lead: string, spec: string) => {
      const to = resolve(path, spec);
      let out: string;
      if (to === LIVE_CONFIG) {
        const names =
          /\{([^}]*)\}/
            .exec(lead)?.[1]
            ?.split(",")
            .map((n) => n.trim().replace(/^type\s+/, ""))
            .filter((n) => n !== "") ?? [];
        const unknown = names.filter((n) => !LIVE_NAMES.includes(n));
        if (names.length === 0 || unknown.length > 0)
          throw new Error(`${path} reads ${unknown.join(", ") || "all"} of the live config: add it to ${LIVE_ADAPTER}`);
        out = relative(copy, LIVE_ADAPTER);
      } else {
        queue.push(to);
        out = relative(path, to);
      }
      rewrites.push([spec, out]);
      return `${lead}${out}"`;
    });
    const body = header(path, ref, sha) + rewritten;
    fs.mkdirSync(posix.dirname(posix.join(root, copy)), { recursive: true });
    fs.writeFileSync(posix.join(root, copy), body);
    const blob = git(root, ["rev-parse", `${sha}:${path}`]).trim();
    files[path] = { sha256: createHash("sha256").update(body).digest("hex"), blob, rewrites };
  }
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
  const source: ReplaySource = { ref, tag, sha, subject, files: sorted };
  fs.writeFileSync(posix.join(root, OUT, "SOURCE.json"), `${JSON.stringify(source, null, 2)}\n`);
  console.log(`vendor: ${OUT}: ${Object.keys(files).length} files from ${ref} (${sha.slice(0, 7)})`);
}

const ref = process.argv[2];
if (ref === undefined || ref === "") {
  console.error(
    "usage: node apps/shell/test/oracle/replay/vendor.ts <release tag>   (the live release before the refactor)",
  );
  process.exit(2);
}
vendor(git(".", ["rev-parse", "--show-toplevel"]).trim(), ref);
