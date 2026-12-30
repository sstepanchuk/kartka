// The builds a probe run compares: this tree, and the releases that open tabs may still hold (DEV
// 2): the newest release tag before HEAD, and while it is less than 24 hours old, the one before it too. Each tag is
// built once, with the example config, into its own git worktree under KARTKA_PROBE_BUILDS (default
// <KARTKA_PROBE_DIR>/builds/<tag>), and reused by every later run. A run serves a copy of each build's static files, so
// a rebuild of the cache during the run changes nothing.
//
// The tag's dependencies: when its lockfile pins the same packages as this tree's (only the workspace importers
// differ), the worktree takes this tree's installed packages (the root's by a link, each workspace package's own
// links copied, so they point into the tag's own tree); else `pnpm install --offline`.
//
// KARTKA_PROBE_TAGS=<tag>[,<tag>] names the tags instead (for example to check a run as it will be when the newest tag
// is a day old); an empty value runs no skew pair.

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readFile, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO } from "../harness/imports.ts";

/**
 * A built tree: its shell static files (the Worker's assets), its rt (what the content host inlines), and whether its
 * shell writes the place in the top path (decision 128) or, as a release before it, in the top fragment.
 */
export type Build = { name: string; staticDir: string; rt: string; placePath: boolean };

const RT_GEN = "apps/core/src/generated/rt.gen.ts";
/** The place rule of decision 128: a tree that has it writes the place in the top path. */
const PLACE = "packages/proto/src/place.ts";
const STATIC = "apps/shell/static";
const DAY_S = 86_400;

export async function loadBuild(name: string, root: string): Promise<Build> {
  const mod = (await import(pathToFileURL(join(root, RT_GEN)).href)) as { default: string };
  return { name, staticDir: join(root, STATIC), rt: mod.default, placePath: existsSync(join(root, PLACE)) };
}

function run(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): void {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  if (r.status !== 0)
    throw new Error(
      `${cmd} ${args.join(" ")} in ${cwd}: exit ${r.status}\n${(r.stderr || r.stdout || String(r.error)).slice(-1500)}`,
    );
}

const git = (args: string[]): string => {
  const r = spawnSync("git", args, { cwd: REPO, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.trim()}`);
  return r.stdout;
};

/**
 * The release tags a run uses: the newest `r-*` tag that HEAD contains (by its commit: the tags were made by hand,
 * several at once), and while that release is less than 24 hours old (by its tag), the one before it too.
 */
function releaseTags(nowS = Math.floor(Date.now() / 1000)): string[] {
  const tags = git([
    "tag",
    "--list",
    "r-*",
    "--merged",
    "HEAD",
    "--format=%(refname:short) %(*committerdate:unix) %(committerdate:unix) %(creatordate:unix)",
  ])
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => {
      const [name, peeled, own, made] = l.split(" ") as [string, string, string, string];
      return { name, commit: Number(peeled || own), made: Number(made) };
    })
    .sort((a, b) => b.commit - a.commit);
  if (tags.length === 0) return [];
  return nowS - tags[0]!.made < DAY_S && tags.length > 1 ? [tags[0]!.name, tags[1]!.name] : [tags[0]!.name];
}

/** The lockfile from its last `packages:` section on (after the workspace importers): the packages it installs. */
const pinned = async (root: string): Promise<string> => {
  const text = await readFile(join(root, "pnpm-lock.yaml"), "utf8");
  return text.slice(text.lastIndexOf("\npackages:"));
};

/** The workspace packages of a tree: its lockfile's importers, but the root. */
const workspaceDirs = async (root: string): Promise<string[]> => {
  const text = await readFile(join(root, "pnpm-lock.yaml"), "utf8");
  const importers = text.slice(text.lastIndexOf("\nimporters:"), text.lastIndexOf("\npackages:"));
  return [...importers.matchAll(/^ {2}([^\s'][^:]*):$/gm)].map((m) => m[1]!).filter((d) => d !== ".");
};

/** The tag's dependencies, from this tree's install when the pins match, else from pnpm's store. */
async function install(dir: string, env: NodeJS.ProcessEnv): Promise<void> {
  if ((await pinned(dir)) !== (await pinned(REPO)) || !existsSync(join(REPO, "node_modules"))) {
    run("pnpm", ["install", "--offline", "--frozen-lockfile"], dir, env);
    return;
  }
  if (!existsSync(join(dir, "node_modules"))) await symlink(join(REPO, "node_modules"), join(dir, "node_modules"));
  for (const d of await workspaceDirs(dir)) {
    const from = join(REPO, d, "node_modules");
    if (existsSync(from) && existsSync(join(dir, d)) && !existsSync(join(dir, d, "node_modules")))
      await cp(from, join(dir, d, "node_modules"), { recursive: true, verbatimSymlinks: true });
  }
}

const built = (dir: string): boolean => existsSync(join(dir, RT_GEN)) && existsSync(join(dir, STATIC, "shell.js"));

/** The tag's build in `cache`, made once (a lock directory keeps two probes from building it at the same time). */
async function ensureBuilt(tag: string, cache: string): Promise<string> {
  const dir = join(cache, tag);
  if (built(dir)) return dir;
  await mkdir(cache, { recursive: true });
  const lock = `${dir}.lock`;
  for (const end = Date.now() + 15 * 60_000; ; ) {
    try {
      await mkdir(lock);
      break;
    } catch {
      if (Date.now() > end) throw new Error(`${lock} stayed for 15 minutes: remove it if no build is running`);
      await new Promise((r) => setTimeout(r, 2000));
      if (built(dir)) return dir;
    }
  }
  try {
    if (!existsSync(dir)) git(["worktree", "add", "--detach", dir, tag]);
    console.log(`building ${tag} in ${dir} (once)`);
    const env = { ...process.env, KARTKA_CONFIG: "kartka.config.example.json" };
    await install(dir, env);
    // The tag's own scripts, with node (pnpm refuses a linked node_modules): the build of scripts/build/, or the older
    // scripts/build/build.ts.
    run(process.execPath, ["scripts/configure.ts"], dir, env);
    if (existsSync(join(dir, "scripts/build/build.ts"))) run(process.execPath, ["scripts/build/build.ts"], dir, env);
    else run(process.execPath, ["scripts/build.ts"], join(dir, "apps/shell"), env);
    if (!built(dir)) throw new Error(`the build of ${tag} made no ${RT_GEN} or ${STATIC}/shell.js`);
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
  return dir;
}

/**
 * The release builds of this run, newest first, each with its own copy of its static files under `work`. `cache`:
 * where the tag builds stay between runs.
 */
export async function releaseBuilds(cache: string, work: string): Promise<Build[]> {
  const out: Build[] = [];
  const named = process.env["KARTKA_PROBE_TAGS"];
  const tags = named === undefined ? releaseTags() : named.split(",").filter((t) => t !== "");
  for (const tag of tags) {
    const dir = await ensureBuilt(tag, cache);
    const b = await loadBuild(tag, dir);
    const copy = join(work, `static-${tag}`);
    await rm(copy, { recursive: true, force: true });
    await cp(b.staticDir, copy, { recursive: true });
    out.push({ ...b, staticDir: copy });
  }
  return out;
}
