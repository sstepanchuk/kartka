// `pnpm sameness` (DEV 2, CODEMAP 8): is this tree's output the same as the baseline's? It builds with the
// example config (the hosts are part of the bundles, so the hashes hold for that config only), then compares the
// sha256 and size of every built file, every export of every generated module, the Worker bundle and every recorded
// golden file with scripts/sameness.baseline.json. Any difference, a new file or a missing one exits 1.
//
// The Worker bundle is what `wrangler deploy` bundles, made here by esbuild with wrangler's resolve settings (no
// wrangler, no network), less esbuild's `// <path>` line before each module. A move of a core file keeps it equal
// (tried with a move to another directory and a rename, both reverted); a change of the import order does not.
//
//   pnpm sameness                    build, then compare
//   pnpm sameness --no-build         compare what is built (refused unless the example config built it)
//   pnpm sameness --record           build, then write the baseline (the coordinator's step after a merge)
//   pnpm sameness --save <dir>       also write readable copies of the bundles to <dir>
//   pnpm sameness --against <dir>    also diff the readable bundles with a <dir> that --save wrote (another tree)
//
// A "pure move" package must keep every entry. A "rewrite" may change bundle entries within its byte budget
// (`pnpm measure`), never a golden file without an approved change. Golden files are the recorded data in the test
// directories named *golden* or `record` (the harness .ts files beside them are code, not data).

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { builtConfig } from "./build/sizes.ts";
import { runMain } from "./lib/cli.ts";

export const REPO = fileURLToPath(new URL("../", import.meta.url));
export const BASELINE = join(REPO, "scripts/sameness.baseline.json");
const BUILD_SCRIPT = join(REPO, "scripts/build/build.ts");
export const EXAMPLE_CONFIG = "kartka.config.example.json";

type Entry = { bytes: number; sha256: string };
export type Baseline = { config: string; files: Record<string, Entry> };

const STATIC = "apps/shell/static";
const GENERATED = ["apps/core/src/generated", "apps/shell/src/generated", "packages/site/src/generated"];
/** The deployment files configure writes beside the bundles: their bytes are output too. */
const CONFIGURED = ["apps/core/wrangler.jsonc"];
/** The Worker's entry (wrangler.jsonc "main") and the bundle's entry key. */
const WORKER = "apps/core/src/index.ts";
export const WORKER_KEY = "worker bundle: apps/core/src/index.ts";
/** Where golden directories live: any directory below these whose name has "golden", or is "record". */
const TEST_ROOTS = ["apps", "packages", "scripts"];

const sha = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
const entry = (b: Buffer | string): Entry => ({ bytes: Buffer.byteLength(b), sha256: sha(b) });

/** A served file's logical name: the content hash in a name (share.<h>.js, l-<code>.<h>.json) is left out. */
export function staticKey(name: string): string {
  return name.replace(/^(share|[ls]-[a-z]{2})\.[0-9a-f]{8}\.(js|css|json)$/, "$1.$2");
}

/** The golden data files under `root`: in directories named *golden* or `record`, every file but .ts code. */
export function goldenFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, inGolden: boolean): void => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      if (d.name === "node_modules" || d.name.startsWith(".")) continue;
      const path = join(dir, d.name);
      if (d.isDirectory()) walk(path, inGolden || d.name.includes("golden") || d.name === "record");
      else if (inGolden && !d.name.endsWith(".ts")) out.push(path);
    }
  };
  for (const r of TEST_ROOTS) if (existsSync(join(root, r))) walk(join(root, r), false);
  return out.sort();
}

/** The values of a generated module, one entry per export (its comments are not output). */
async function moduleEntries(file: string): Promise<Record<string, Entry>> {
  const mod = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as Record<string, unknown>;
  const out: Record<string, Entry> = {};
  for (const name of Object.keys(mod).sort()) {
    const v = mod[name];
    out[`${relative(REPO, file)}#${name}`] = entry(typeof v === "string" ? v : JSON.stringify(v));
  }
  return out;
}

/**
 * The Worker as one ES module: wrangler's bundle settings (the workerd conditions, cloudflare: and node: left to the
 * runtime, nodejs_compat), npm packages included. esbuild's `// <path>` comments are left out, so a move is no change.
 */
export async function workerBundle(root = REPO): Promise<string> {
  const { build } = await import("esbuild");
  const r = await build({
    entryPoints: [join(root, WORKER)],
    absWorkingDir: join(root, "apps/core"),
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    mainFields: ["module", "main"],
    target: "es2024",
    external: ["cloudflare:*", "node:*"],
    legalComments: "none",
    charset: "utf8",
    logLevel: "error",
  });
  return r.outputFiles[0]!.text.split("\n")
    .filter((l) => !/^\s*\/\/ \S+\.(m?[jt]s|cjs|json)$/.test(l))
    .join("\n");
}

/** Every entry of the tree as built now. */
export async function snapshot(root = REPO): Promise<Record<string, Entry>> {
  const files: Record<string, Entry> = {};
  for (const name of readdirSync(join(root, STATIC)).sort()) {
    files[`${STATIC}/${staticKey(name)}`] = entry(readFileSync(join(root, STATIC, name)));
  }
  for (const dir of GENERATED) {
    for (const name of readdirSync(join(root, dir))
      .filter((f) => f.endsWith(".gen.ts"))
      .sort()) {
      Object.assign(files, await moduleEntries(join(root, dir, name)));
    }
  }
  for (const rel of CONFIGURED) files[rel] = entry(readFileSync(join(root, rel)));
  files[WORKER_KEY] = entry(await workerBundle(root));
  for (const path of goldenFiles(root)) files[relative(root, path)] = entry(readFileSync(path));
  return files;
}

type Difference = { key: string; was: Entry | null; now: Entry | null };

export function compare(was: Record<string, Entry>, now: Record<string, Entry>): Difference[] {
  const out: Difference[] = [];
  for (const key of [...new Set([...Object.keys(was), ...Object.keys(now)])].sort()) {
    const a = was[key] ?? null;
    const b = now[key] ?? null;
    if (a?.sha256 !== b?.sha256) out.push({ key, was: a, now: b });
  }
  return out;
}

/** One entry per line, sorted: two branches that change different entries merge cleanly. */
export function formatBaseline(b: Baseline): string {
  const keys = Object.keys(b.files).sort();
  const lines = keys.map(
    (k, i) => `    ${JSON.stringify(k)}: ${JSON.stringify(b.files[k])}${i < keys.length - 1 ? "," : ""}`,
  );
  return `{\n  "config": ${JSON.stringify(b.config)},\n  "files": {\n${lines.join("\n")}\n  }\n}\n`;
}

function describe(d: Difference): string {
  if (d.was === null) return `  new      ${d.key} (${d.now!.bytes} B)`;
  if (d.now === null) return `  missing  ${d.key} (was ${d.was.bytes} B)`;
  const delta = d.now.bytes - d.was.bytes;
  return `  changed  ${d.key}: ${d.was.bytes} -> ${d.now.bytes} B (${delta >= 0 ? "+" : ""}${delta})`;
}

function build(): void {
  const env: NodeJS.ProcessEnv = { ...process.env, KARTKA_CONFIG: EXAMPLE_CONFIG };
  delete env["KARTKA_STATE"];
  const r = spawnSync(process.execPath, [BUILD_SCRIPT], { cwd: REPO, env, stdio: ["ignore", "ignore", "inherit"] });
  if (r.status !== 0) throw new Error(`the build failed (exit ${r.status})`);
}

/** The bundles as readable text (one statement a line), so a diff of two trees shows what moved. */
async function readable(root = REPO): Promise<Map<string, string>> {
  const { transform } = await import("esbuild");
  const pretty = async (code: string): Promise<string> =>
    (await transform(code, { loader: "js", minify: false, logLevel: "error" })).code;
  const out = new Map<string, string>();
  for (const name of readdirSync(join(root, STATIC)).sort()) {
    const text = readFileSync(join(root, STATIC, name), "utf8");
    out.set(staticKey(name), name.endsWith(".js") ? await pretty(text) : text);
  }
  const gen = async (file: string): Promise<string> =>
    (await import(`${pathToFileURL(join(root, file)).href}?t=${Date.now()}`)).default as string;
  out.set("rt.js", await pretty(await gen("apps/core/src/generated/rt.gen.ts")));
  const viewer = await gen("apps/core/src/generated/viewer.gen.ts");
  out.set("viewer.html", viewer);
  const script = /<script>([\s\S]*)<\/script>/.exec(viewer)?.[1];
  if (script !== undefined) out.set("viewer.js", await pretty(script.replace(/\\x3C/g, "<")));
  out.set("worker.js", await workerBundle(root));
  return out;
}

async function main(argv: readonly string[]): Promise<number> {
  const flag = (name: string): boolean => argv.includes(name);
  const value = (name: string): string | null => {
    const i = argv.indexOf(name);
    if (i < 0) return null;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new Error(`${name} needs a directory`);
    return v;
  };
  const known = new Set(["--no-build", "--record", "--save", "--against"]);
  for (const a of argv) if (a.startsWith("--") && !known.has(a)) throw new Error(`unknown flag ${a}`);
  if (flag("--no-build")) {
    const config = builtConfig(REPO);
    if (config !== EXAMPLE_CONFIG)
      throw new Error(
        `the build in place is from ${config ?? "an unknown config"}; the baseline is for ${EXAMPLE_CONFIG} (run without --no-build)`,
      );
  } else build();

  const now = await snapshot();
  const save = value("--save");
  const against = value("--against");
  if (save !== null) {
    for (const [name, text] of await readable()) {
      mkdirSync(save, { recursive: true });
      writeFileSync(join(save, name), text);
    }
    console.log(`sameness: readable bundles written to ${save}`);
  }
  if (flag("--record")) {
    writeFileSync(BASELINE, formatBaseline({ config: EXAMPLE_CONFIG, files: now }));
    console.log(`sameness: ${Object.keys(now).length} entries recorded in ${relative(REPO, BASELINE)}`);
    return 0;
  }
  if (!existsSync(BASELINE)) throw new Error(`no baseline: ${relative(REPO, BASELINE)} (pnpm sameness --record)`);
  const base = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
  const diffs = compare(base.files, now);
  if (against !== null) {
    const scratch = mkdtempSync(join(tmpdir(), "kartka-sameness-"));
    try {
      for (const [name, text] of await readable()) {
        const other = join(against, name);
        if (!existsSync(other) || !statSync(other).isFile()) continue;
        if (readFileSync(other, "utf8") === text) continue;
        const mine = join(scratch, name);
        writeFileSync(mine, text);
        const d = spawnSync("diff", ["-u", other, mine], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
        const lines = d.stdout.split("\n");
        console.log(`--- ${name}: ${lines.length} diff lines${lines.length > 400 ? " (the first 400)" : ""}`);
        console.log(lines.slice(0, 400).join("\n"));
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }
  const equal = Object.keys(now).length - diffs.filter((d) => d.now !== null).length;
  if (diffs.length === 0) {
    console.log(`sameness: all ${equal} entries equal the baseline`);
    return 0;
  }
  console.log(`sameness: ${diffs.length} difference(s), ${equal} entries equal`);
  for (const d of diffs) console.log(describe(d));
  console.log(
    "A pure move keeps every entry. After an approved change the coordinator re-records: pnpm sameness --record",
  );
  return 1;
}

runMain(import.meta, "sameness", main, 2);
