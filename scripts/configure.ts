// Writes every deployment-specific file from kartka.config.json (docs/DEV.md 4). Run with `pnpm configure`;
// apps/shell/scripts/build.ts runs it too, so `pnpm build`, `typecheck`, `test` and wrangler's build hook never
// see a missing or stale file. Node 24+ strips the types itself.
//
// Input: $KARTKA_CONFIG if set (relative to the repo root), else kartka.config.json at the repo root (git-ignored,
// the deployment's values), else kartka.config.example.json (tracked, fake values; tests pass with it).
// Output (all git-ignored):
//   apps/core/wrangler.jsonc, apps/shell/wrangler.jsonc   from wrangler.template.jsonc next to them
//   apps/shell/static/_headers                            from apps/shell/_headers.template
//   apps/core/src/generated/deploy.gen.ts                 the values code and tests import (via hosts.ts)
//
// `--from-wrangler` (wrangler's build hook): wrangler read wrangler.jsonc before the hook ran, so a wrangler.jsonc
// that this run would change is an error, not a silent fix. The hook also refuses the example config, so a missing
// kartka.config.json cannot deploy fake hosts and AUD; KARTKA_ALLOW_EXAMPLE=1 allows it (the dev and types scripts
// set it: `wrangler dev` and `wrangler types` run the hook too).

import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type KartkaConfig = {
  /** Worker script names. kartka-shell binds kartka-core's Durable Objects by this `script_name`. */
  workers: { core: string; shell: string };
  /** The Cloudflare zone the four hosts live in. */
  zone: string;
  /** Custom domains: the shell for people, MCP behind Access, untrusted agent content, and the image proxy. */
  hosts: { shell: string; mcp: string; content: string; images: string };
  /** Cloudflare Access: team domain and the AUD tag of the MCP host's Access application. */
  access: { teamDomain: string; aud: string };
  r2Bucket: string;
  /** Analytics Engine dataset for the opens log. */
  opensDataset: string;
};

export const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const repo = (rel: string): string => resolve(REPO_ROOT, rel);

// Each value lands inside a JSON string, a CSP or an SQL identifier, so the rules also keep quotes out.
const WORKER_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
// Same rule as apps/core/src/access.ts: the Worker refuses every request on any other form.
const TEAM_DOMAIN_RE = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
const AUD_RE = /^[0-9a-f]{64}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const DATASET_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

// A rule is a pattern plus the words a person reads when a value breaks it; the raw pattern is not helpful there.
type Rule = { re: RegExp; hint: string };
type Shape = { readonly [key: string]: Rule | Shape };
const WORKER: Rule = { re: WORKER_RE, hint: "a Worker name: lower-case letters, digits and '-', up to 63" };
const HOSTNAME: Rule = { re: HOSTNAME_RE, hint: "a lower-case hostname such as kartka.example.com" };
const SHAPE: Shape = {
  workers: { core: WORKER, shell: WORKER },
  zone: HOSTNAME,
  hosts: { shell: HOSTNAME, mcp: HOSTNAME, content: HOSTNAME, images: HOSTNAME },
  access: {
    teamDomain: { re: TEAM_DOMAIN_RE, hint: "<team>.cloudflareaccess.com, lower case" },
    aud: { re: AUD_RE, hint: "64 lower-case hex characters (the Access app's AUD tag)" },
  },
  r2Bucket: { re: BUCKET_RE, hint: "an R2 bucket name: lower-case letters, digits and '-', 3 to 63" },
  opensDataset: { re: DATASET_RE, hint: "a dataset name: letters, digits and '_', not starting with a digit" },
};

function isRule(v: Rule | Shape): v is Rule {
  return v["re"] instanceof RegExp;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `path` is the dotted key of `value` ("" for the root). */
function checkShape(value: unknown, shape: Shape, path: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${path || "the config"} must be an object`);
    return;
  }
  const at = (key: string): string => (path ? `${path}.${key}` : key);
  // Unknown keys are refused: a typo would otherwise fall back to nothing and fail far from here.
  for (const key of Object.keys(value)) if (!(key in shape)) errors.push(`unknown key ${at(key)}`);
  for (const [key, rule] of Object.entries(shape)) {
    const v = value[key];
    if (isRule(rule)) {
      if (typeof v !== "string" || !rule.re.test(v)) errors.push(`${at(key)} must be ${rule.hint}, got ${JSON.stringify(v)}`);
    } else {
      checkShape(v, rule, at(key), errors);
    }
  }
}

/** Checks a parsed config file; throws one error listing every problem. */
export function parseConfig(raw: unknown, source: string): KartkaConfig {
  const errors: string[] = [];
  checkShape(raw, SHAPE, "", errors);
  if (errors.length === 0) {
    const c = raw as KartkaConfig;
    const hosts = [c.hosts.shell, c.hosts.mcp, c.hosts.content, c.hosts.images];
    if (new Set(hosts).size !== hosts.length) {
      errors.push("hosts.shell, hosts.mcp, hosts.content and hosts.images must differ");
    }
    for (const h of hosts) if (h !== c.zone && !h.endsWith(`.${c.zone}`)) errors.push(`host ${h} is not in zone ${c.zone}`);
    if (c.workers.core === c.workers.shell) errors.push("workers.core and workers.shell must differ");
  }
  if (errors.length > 0) throw new Error(`${source}:\n  ${errors.join("\n  ")}`);
  return raw as KartkaConfig;
}

/** Replaces every `{{a.b}}` with that config value; an unknown key is an error, so templates cannot drift. */
export function fillTemplate(template: string, config: KartkaConfig, source: string): string {
  const filled = template.replace(/\{\{([A-Za-z0-9.]+)\}\}/g, (_, key: string) => {
    let v: unknown = config;
    for (const part of key.split(".")) v = isRecord(v) ? v[part] : undefined;
    if (typeof v !== "string") throw new Error(`${source}: unknown placeholder {{${key}}}`);
    return v;
  });
  // A placeholder the pattern above does not take (a typo with other characters) would ship as text.
  if (filled.includes("{{")) throw new Error(`${source}: a placeholder is left after filling`);
  return filled;
}

/** The TS module that code and tests import (through apps/core/src/hosts.ts for the hosts). */
export function deployModule(config: KartkaConfig, source: string): string {
  const obj = (o: Record<string, string>): string =>
    `{\n${Object.entries(o).map(([k, v]) => `  ${k}: ${JSON.stringify(v)},\n`).join("")}} as const`;
  return (
    `// Generated by scripts/configure.ts from ${source}. Do not edit: change the config and run pnpm configure.\n` +
    `// Separate exports, so bundles keep only what they use (the browser code needs only HOST).\n\n` +
    `export const WORKER = ${obj(config.workers)};\n\n` +
    `export const ZONE = ${JSON.stringify(config.zone)};\n\n` +
    `export const HOST = ${obj(config.hosts)};\n\n` +
    `export const ACCESS = ${obj(config.access)};\n\n` +
    `export const R2_BUCKET = ${JSON.stringify(config.r2Bucket)};\n\n` +
    `export const OPENS_DATASET = ${JSON.stringify(config.opensDataset)};\n`
  );
}

export type Output = { path: string; text: string; wrangler: boolean };

/** Every generated file with its text, paths absolute. Pure apart from reading the templates. */
export async function outputs(config: KartkaConfig, source: string): Promise<Output[]> {
  const out: Output[] = [];
  for (const app of ["core", "shell"]) {
    const tpl = repo(`apps/${app}/wrangler.template.jsonc`);
    const text = fillTemplate(await readFile(tpl, "utf8"), config, tpl);
    out.push({
      path: repo(`apps/${app}/wrangler.jsonc`),
      text: `// Generated by scripts/configure.ts from wrangler.template.jsonc and ${source}. Do not edit.\n${text}`,
      wrangler: true,
    });
  }
  const headers = repo("apps/shell/_headers.template");
  const headersText = fillTemplate(await readFile(headers, "utf8"), config, headers);
  out.push({
    path: repo("apps/shell/static/_headers"),
    text: `# Generated by scripts/configure.ts from apps/shell/_headers.template and ${source}. Do not edit.\n${headersText}`,
    wrangler: false,
  });
  out.push({ path: repo("apps/core/src/generated/deploy.gen.ts"), text: deployModule(config, source), wrangler: false });
  return out;
}

export const EXAMPLE_FILE = "kartka.config.example.json";

/**
 * Why this config must not reach a real deploy, or null. The file name alone misses a copy of the example under
 * $KARTKA_CONFIG, so the fake AUD and zone count too.
 */
export function exampleReason(config: KartkaConfig, path: string): string | null {
  if (basename(path) === EXAMPLE_FILE) return `${EXAMPLE_FILE} is in use (there is no kartka.config.json)`;
  if (/^0+$/.test(config.access.aud)) return "access.aud is all zeros";
  if (config.zone === "example.com" || config.zone.endsWith(".example.com")) return `the zone is ${config.zone}`;
  return null;
}

/** Which config file this run reads: $KARTKA_CONFIG, the local one, or the tracked example. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  // Relative to the repo root, not the cwd: package scripts run in apps/*.
  if (env["KARTKA_CONFIG"]) return resolve(REPO_ROOT, env["KARTKA_CONFIG"]);
  const local = repo("kartka.config.json");
  return existsSync(local) ? local : repo(EXAMPLE_FILE);
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch {
    return null;
  }
}

/**
 * Writes the outputs that differ from what is on disk and returns their paths. Unchanged files are not touched,
 * so `wrangler dev` does not see a config change and restart.
 */
export async function configure(
  opts: { fromWrangler?: boolean; path?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ source: string; changed: string[] }> {
  const env = opts.env ?? process.env;
  const path = opts.path ?? configPath(env);
  const source = basename(path);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  const config = parseConfig(raw, path);
  if (opts.fromWrangler && env["KARTKA_ALLOW_EXAMPLE"] !== "1") {
    // wrangler runs this hook for `deploy`, `dev` and `types` alike; only the dev and types scripts opt in.
    const why = exampleReason(config, path);
    if (why) {
      throw new Error(
        `${why}: wrangler would deploy the example's fake hosts and Access values. Put your values in ` +
          `kartka.config.json (docs/DEV.md 4). For local wrangler dev only, set KARTKA_ALLOW_EXAMPLE=1.`,
      );
    }
  }
  const files = await outputs(config, source);
  const stale: Output[] = [];
  for (const f of files) if ((await readText(f.path)) !== f.text) stale.push(f);
  if (opts.fromWrangler) {
    const late = stale.filter((f) => f.wrangler).map((f) => f.path);
    if (late.length > 0) {
      throw new Error(`${late.join(", ")} is out of date with ${path}; run \`pnpm configure\`, then start wrangler again`);
    }
  }
  for (const f of stale) {
    await mkdir(dirname(f.path), { recursive: true });
    // Write then rename: core's and shell's builds may run this at the same time under `pnpm -r`.
    const tmp = `${f.path}.${process.pid}.tmp`;
    await writeFile(tmp, f.text);
    await rename(tmp, f.path);
  }
  return { source, changed: stale.map((f) => f.path) };
}

if (import.meta.main) {
  try {
    const { source, changed } = await configure({ fromWrangler: process.argv.includes("--from-wrangler") });
    console.log(`configure: ${source}, ${changed.length === 0 ? "nothing changed" : `wrote ${changed.length} file(s)`}`);
  } catch (e) {
    // The message says what to fix; a stack trace would only bury it.
    console.error(`configure: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
