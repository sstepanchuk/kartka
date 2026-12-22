// Writes every deployment-specific file from kartka.config.json and kartka.state.json (docs/DEV.md 4). Run with
// `pnpm configure`; apps/shell/scripts/build.ts runs it too, so `pnpm build`, `typecheck`, `test` and wrangler's build
// hook never see a missing or stale file. Node 24+ strips the types itself.
//
// Inputs (decision Q90):
//   kartka.config.json  written by the owner: one `domain`, the `owners`, and optional overrides. Everything else is
//                       derived (the content host is `u.<domain>`) or defaulted. $KARTKA_CONFIG names another file
//                       (relative to the repo root); without one, the tracked kartka.config.example.json (fake values,
//                       tests pass with it).
//   kartka.state.json   written only by `pnpm provision`: the account, zone and Access application it found or made.
//                       $KARTKA_STATE names another file. Without one (and always with the example config), the
//                       tracked kartka.state.example.json, whose values are clearly fake.
// Output (all git-ignored):
//   apps/core/wrangler.jsonc               from apps/core/wrangler.template.jsonc (the one Worker, Q93)
//   apps/shell/static/_headers             the shell profile (ARCHITECTURE 10.1), the same strings the Worker sets
//   apps/core/src/generated/deploy.gen.ts  the values code and tests import (via hosts.ts)
//
// `--from-wrangler` (wrangler's build hook): wrangler read wrangler.jsonc before the hook ran, so a wrangler.jsonc
// that this run would change is an error, not a silent fix. The hook also refuses the example config or state, so a
// missing kartka.config.json or an unprovisioned deployment cannot deploy fake hosts and AUD; KARTKA_ALLOW_EXAMPLE=1
// allows it (the dev and types scripts set it: `wrangler dev` and `wrangler types` run the hook too).

import { existsSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** What a temporary alias host serves while a live deployment moves (Q97): the old MCP host or the old image host. */
export type AliasRole = "mcp" | "images";

/** kartka.config.json as the owner writes it. */
export type KartkaConfig = {
  /** The shell host; the content host is `u.<domain>`. */
  domain: string;
  /** Emails the Access policy lets in (decision Q96: provision shows a diff before it changes the policy). */
  owners: string[];
  /** Worker script name. The live deployment keeps "kartka-core", so its Durable Object namespaces stay. */
  worker?: string;
  r2Bucket?: string;
  /** Analytics Engine dataset for the opens log. */
  opensDataset?: string;
  /** R2 location hint for a bucket provision creates. */
  r2Location?: string;
  /** Where provision keeps the keys (Q95): one 0600 file outside the repo. "~/" is the home directory. */
  secretsFile?: string;
  /** Extra custom domains of the same Worker, each with the role of a host it replaces. */
  aliases?: Record<string, AliasRole>;
};

/** kartka.state.json, written only by `pnpm provision`. */
export type KartkaState = {
  accountId: string;
  /** The Cloudflare zone the domain lives in. */
  zone: string;
  /** The Access application that guards `<domain>/mcp` and `<domain>/open/*`. */
  access: { appId: string; teamDomain: string; aud: string };
};

/** Config and state with every default and derived value filled in: what the generated files are made from. */
export type ResolvedConfig = {
  domain: string;
  owners: string[];
  worker: string;
  r2Bucket: string;
  opensDataset: string;
  r2Location: string | null;
  /** Absolute path, "~" expanded. */
  secretsFile: string;
  aliases: Record<string, AliasRole>;
  /** `shell` = the domain (people, MCP, owner sign-in), `content` = `u.<domain>` (agent content, image proxy). */
  hosts: { shell: string; content: string };
  state: KartkaState;
};

export const REPO_ROOT = fileURLToPath(new URL("../", import.meta.url));
const repo = (rel: string): string => resolve(REPO_ROOT, rel);

export const EXAMPLE_FILE = "kartka.config.example.json";
export const STATE_FILE = "kartka.state.json";
export const STATE_EXAMPLE_FILE = "kartka.state.example.json";

export const DEFAULTS = { worker: "kartka", r2Bucket: "kartka", opensDataset: "kartka_opens" } as const;
/** The content host is this label plus the domain. */
export const CONTENT_PREFIX = "u.";
/** R2 location hints Cloudflare accepts. */
export const R2_LOCATIONS = ["wnam", "enam", "weur", "eeur", "apac", "oc"] as const;

// Each value lands inside a JSON string, a CSP or an SQL identifier, so the rules also keep quotes out.
const WORKER_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const HOSTNAME_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;
// Same rule as apps/core/src/access.ts: the Worker refuses every request on any other form.
export const TEAM_DOMAIN_RE = /^[a-z0-9-]+\.cloudflareaccess\.com$/;
export const AUD_RE = /^[0-9a-f]{64}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const DATASET_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
export const ACCOUNT_RE = /^[0-9a-f]{32}$/;
export const APP_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Lower case and trimmed: the form Access and the Worker compare (apps/core/src/access.ts normalizeEmail).
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

// A rule is a check plus the words a person reads when a value breaks it; a raw pattern is not helpful there.
type Rule = { test: (v: unknown) => boolean; hint: string };
type Field = { rule: Rule; optional: boolean };
type Shape = Readonly<Record<string, Field | { shape: Shape; optional: boolean }>>;

const str = (re: RegExp, hint: string): Rule => ({ test: (v) => typeof v === "string" && re.test(v), hint });
const req = (rule: Rule): Field => ({ rule, optional: false });
const opt = (rule: Rule): Field => ({ rule, optional: true });

const HOSTNAME = str(HOSTNAME_RE, "a lower-case hostname such as kartka.example.com");
const SECRETS_FILE: Rule = {
  test: (v) => typeof v === "string" && (v.startsWith("~/") || isAbsolute(v)) && !/[\0\n]/.test(v),
  hint: 'an absolute path or one starting with "~/"',
};
const OWNERS: Rule = {
  test: (v) =>
    Array.isArray(v) && v.length > 0 && v.every((e) => typeof e === "string" && e.length <= 254 && EMAIL_RE.test(e)),
  hint: "a non-empty list of lower-case email addresses",
};
const ALIASES: Rule = {
  test: (v) =>
    isRecord(v) &&
    Object.entries(v).every(([host, role]) => HOSTNAME_RE.test(host) && (role === "mcp" || role === "images")),
  hint: 'an object of hostname -> "mcp" or "images"',
};

const CONFIG_SHAPE: Shape = {
  domain: req(HOSTNAME),
  owners: req(OWNERS),
  worker: opt(str(WORKER_RE, "a Worker name: lower-case letters, digits and '-', up to 63")),
  r2Bucket: opt(str(BUCKET_RE, "an R2 bucket name: lower-case letters, digits and '-', 3 to 63")),
  opensDataset: opt(str(DATASET_RE, "a dataset name: letters, digits and '_', not starting with a digit")),
  r2Location: opt({ test: (v) => R2_LOCATIONS.includes(v as never), hint: `one of ${R2_LOCATIONS.join(", ")}` }),
  secretsFile: opt(SECRETS_FILE),
  aliases: opt(ALIASES),
};

const STATE_SHAPE: Shape = {
  accountId: req(str(ACCOUNT_RE, "32 lower-case hex characters (the Cloudflare account id)")),
  zone: req(HOSTNAME),
  access: {
    optional: false,
    shape: {
      appId: req(str(APP_ID_RE, "the Access application's UUID")),
      teamDomain: req(str(TEAM_DOMAIN_RE, "<team>.cloudflareaccess.com, lower case")),
      aud: req(str(AUD_RE, "64 lower-case hex characters (the Access application's AUD tag)")),
    },
  },
};

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** `path` is the dotted key of `value` ("" for the root). */
function checkShape(value: unknown, shape: Shape, path: string, errors: string[]): void {
  if (!isRecord(value)) {
    errors.push(`${path || "the file"} must be an object`);
    return;
  }
  const at = (key: string): string => (path ? `${path}.${key}` : key);
  // Unknown keys are refused: a typo would otherwise fall back to a default and fail far from here.
  for (const key of Object.keys(value)) if (!(key in shape)) errors.push(`unknown key ${at(key)}`);
  for (const [key, field] of Object.entries(shape)) {
    const v = value[key];
    if (v === undefined && field.optional) continue;
    if ("shape" in field) checkShape(v, field.shape, at(key), errors);
    else if (!field.rule.test(v)) errors.push(`${at(key)} must be ${field.rule.hint}, got ${JSON.stringify(v)}`);
  }
}

/**
 * The config of the two-Worker, four-host layout (before Q90-Q98), as the new file would say it, or null when the
 * value is not that shape. Only a hint: configure never rewrites the owner's file.
 */
export function migrationHint(raw: unknown): string | null {
  if (!isRecord(raw) || !isRecord(raw["hosts"]) || !isRecord(raw["workers"])) return null;
  const hosts = raw["hosts"];
  const workers = raw["workers"];
  const domain = hosts["shell"];
  if (typeof domain !== "string") return null;
  const next: Record<string, unknown> = { domain, owners: ["<owner email>"] };
  if (typeof workers["core"] === "string" && workers["core"] !== DEFAULTS.worker) next["worker"] = workers["core"];
  for (const key of ["r2Bucket", "opensDataset"] as const) {
    if (typeof raw[key] === "string" && raw[key] !== DEFAULTS[key]) next[key] = raw[key];
  }
  const aliases: Record<string, AliasRole> = {};
  if (typeof hosts["mcp"] === "string") aliases[hosts["mcp"]] = "mcp";
  if (typeof hosts["images"] === "string") aliases[hosts["images"]] = "images";
  next["aliases"] = aliases;
  const content = hosts["content"];
  const note =
    content === `${CONTENT_PREFIX}${domain}`
      ? ""
      : `\nThe content host becomes ${CONTENT_PREFIX}${domain} (it was ${String(content)}); pages published before keep their old URLs only while that host still answers.`;
  return (
    "this is the old config shape (workers, zone, hosts, access). The new file names one domain; zone and Access " +
    "come from kartka.state.json, which `pnpm provision` writes. Rewrite kartka.config.json as:\n" +
    JSON.stringify(next, null, 2) +
    note
  );
}

/** Checks a parsed config file; throws one error listing every problem. */
export function parseConfig(raw: unknown, source: string): KartkaConfig {
  const legacy = migrationHint(raw);
  if (legacy !== null) throw new Error(`${source}: ${legacy}`);
  const errors: string[] = [];
  checkShape(raw, CONFIG_SHAPE, "", errors);
  if (errors.length === 0) {
    const c = raw as KartkaConfig;
    const content = `${CONTENT_PREFIX}${c.domain}`;
    if (!HOSTNAME_RE.test(content)) errors.push(`the content host ${content} is not a valid hostname (domain too long)`);
    if (new Set(c.owners).size !== c.owners.length) errors.push("owners must not repeat an address");
    for (const host of Object.keys(c.aliases ?? {})) {
      if (host === c.domain || host === content) errors.push(`alias ${host} is one of the two hosts itself`);
    }
    if (c.secretsFile !== undefined && insideRepo(expandHome(c.secretsFile))) {
      errors.push(`secretsFile ${c.secretsFile} is inside the repository; keys must live outside it (Q95)`);
    }
  }
  if (errors.length > 0) throw new Error(`${source}:\n  ${errors.join("\n  ")}`);
  return raw as KartkaConfig;
}

/** Checks a parsed state file; throws one error listing every problem. */
export function parseState(raw: unknown, source: string): KartkaState {
  const errors: string[] = [];
  checkShape(raw, STATE_SHAPE, "", errors);
  if (errors.length > 0) throw new Error(`${source} (written by \`pnpm provision\`):\n  ${errors.join("\n  ")}`);
  return raw as KartkaState;
}

function expandHome(path: string): string {
  return path.startsWith("~/") ? resolve(homedir(), path.slice(2)) : resolve(path);
}

function insideRepo(path: string): boolean {
  const rel = relative(REPO_ROOT, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** Every default and derived value that does not need the state: what `pnpm provision` works from. */
export function resolveSettings(config: KartkaConfig): Omit<ResolvedConfig, "state"> {
  const { domain } = config;
  return {
    domain,
    owners: [...config.owners],
    worker: config.worker ?? DEFAULTS.worker,
    r2Bucket: config.r2Bucket ?? DEFAULTS.r2Bucket,
    opensDataset: config.opensDataset ?? DEFAULTS.opensDataset,
    r2Location: config.r2Location ?? null,
    secretsFile: expandHome(config.secretsFile ?? `~/.config/kartka/${domain}.secrets.json`),
    aliases: { ...(config.aliases ?? {}) },
    hosts: { shell: domain, content: `${CONTENT_PREFIX}${domain}` },
  };
}

/** Every default and derived value; `example` says the state is the tracked fake one (no zone check then). */
export function resolveConfig(config: KartkaConfig, state: KartkaState, example = false): ResolvedConfig {
  const { domain } = config;
  if (!example && domain !== state.zone && !domain.endsWith(`.${state.zone}`)) {
    throw new Error(`domain ${domain} is not in zone ${state.zone} (kartka.state.json); run \`pnpm provision\` again`);
  }
  return { ...resolveSettings(config), state };
}

/**
 * The shell profile (ARCHITECTURE 10.1): written to static/_headers, which production applies to asset responses,
 * and exported in deploy.gen.ts, which the Worker sets on every shell-host response itself. One source, so the two
 * cannot drift.
 */
export function shellHeaders(hosts: ResolvedConfig["hosts"]): Record<string, string> {
  return {
    "Content-Security-Policy":
      `default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self' ` +
      `wss://${hosts.shell}; frame-src https://${hosts.content}; frame-ancestors 'none'; base-uri 'none'; ` +
      `form-action 'none'`,
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "none",
    "X-Content-Type-Options": "nosniff",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  };
}

/**
 * Custom domains of the Worker: the two hosts, then the aliases in config order. A deploy detaches every custom
 * domain missing from this list (probe 2026-12-22), so an alias stays here until nothing uses the old host.
 */
export function routes(c: ResolvedConfig): { pattern: string; custom_domain: true }[] {
  return [c.hosts.shell, c.hosts.content, ...Object.keys(c.aliases)].map((pattern) => ({ pattern, custom_domain: true }));
}

type Values = { readonly [key: string]: string | Values };

/** What the wrangler template's placeholders name. `routes` is JSON text, put in without quotes. */
export function templateValues(c: ResolvedConfig): Values {
  const list = routes(c).map((r) => `    { "pattern": ${JSON.stringify(r.pattern)}, "custom_domain": true }`);
  return {
    worker: c.worker,
    routes: `[\n${list.join(",\n")}\n  ]`,
    r2Bucket: c.r2Bucket,
    opensDataset: c.opensDataset,
    access: { teamDomain: c.state.access.teamDomain, aud: c.state.access.aud },
  };
}

/** Replaces every `{{a.b}}` with that value; an unknown key is an error, so templates cannot drift. */
export function fillTemplate(template: string, values: Values, source: string): string {
  const filled = template.replace(/\{\{([A-Za-z0-9.]+)\}\}/g, (_, key: string) => {
    let v: string | Values | undefined = values;
    for (const part of key.split(".")) v = typeof v === "object" ? v[part] : undefined;
    if (typeof v !== "string") throw new Error(`${source}: unknown placeholder {{${key}}}`);
    return v;
  });
  // A placeholder the pattern above does not take (a typo with other characters) would ship as text.
  if (filled.includes("{{")) throw new Error(`${source}: a placeholder is left after filling`);
  return filled;
}

/** The TS module that code and tests import (through apps/core/src/hosts.ts for the hosts). */
export function deployModule(c: ResolvedConfig, source: string): string {
  const obj = (o: Record<string, string>, indent = ""): string =>
    `{\n${Object.entries(o).map(([k, v]) => `${indent}  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`).join("")}${indent}}`;
  return (
    `// Generated by scripts/configure.ts from ${source}. Do not edit: change the config and run pnpm configure.\n` +
    `// Separate exports, so bundles keep only what they use (the browser code needs only HOST and ALIASES).\n\n` +
    `export const WORKER = ${JSON.stringify(c.worker)};\n\n` +
    `export const ZONE = ${JSON.stringify(c.state.zone)};\n\n` +
    `/** shell: the domain (people, /mcp, /open). content: u.<domain> (agent content, /img). */\n` +
    `export const HOST = ${obj(c.hosts)} as const;\n\n` +
    `/** Temporary extra hosts of a moving deployment: each serves what the host it replaces served (Q97). */\n` +
    `export const ALIASES: Readonly<Record<string, "mcp" | "images">> = ${obj(c.aliases)};\n\n` +
    `export const ACCESS = ${obj({ teamDomain: c.state.access.teamDomain, aud: c.state.access.aud })} as const;\n\n` +
    `export const R2_BUCKET = ${JSON.stringify(c.r2Bucket)};\n\n` +
    `export const OPENS_DATASET = ${JSON.stringify(c.opensDataset)};\n\n` +
    `/** The shell profile (ARCHITECTURE 10.1), also written to apps/shell/static/_headers. */\n` +
    `export const SHELL_HEADERS = ${obj(shellHeaders(c.hosts))} as const;\n`
  );
}

export type Output = { path: string; text: string; wrangler: boolean };

/** Every generated file with its text, paths absolute. Pure apart from reading the template. */
export async function outputs(c: ResolvedConfig, source: string): Promise<Output[]> {
  const tpl = repo("apps/core/wrangler.template.jsonc");
  const text = fillTemplate(await readFile(tpl, "utf8"), templateValues(c), tpl);
  const headers = Object.entries(shellHeaders(c.hosts)).map(([k, v]) => `  ${k}: ${v}\n`).join("");
  return [
    {
      path: repo("apps/core/wrangler.jsonc"),
      text: `// Generated by scripts/configure.ts from wrangler.template.jsonc and ${source}. Do not edit.\n${text}`,
      wrangler: true,
    },
    {
      path: repo("apps/shell/static/_headers"),
      text:
        `# Generated by scripts/configure.ts from ${source}. Do not edit.\n` +
        `# Shell profile (ARCHITECTURE 10.1). Production applies it to static assets; the Worker sets the same headers\n` +
        `# on every shell-host response itself (SHELL_HEADERS in deploy.gen.ts). Each header stays on one line.\n` +
        `/*\n${headers}`,
      wrangler: false,
    },
    { path: repo("apps/core/src/generated/deploy.gen.ts"), text: deployModule(c, source), wrangler: false },
  ];
}

/**
 * Why this config must not reach a real deploy, or null. The file names alone miss a copy of an example under
 * $KARTKA_CONFIG or $KARTKA_STATE, so the fake AUD and example zone count too.
 */
export function exampleReason(c: ResolvedConfig, paths: { config: string; state: string }): string | null {
  if (basename(paths.config) === EXAMPLE_FILE) return `${EXAMPLE_FILE} is in use (there is no kartka.config.json)`;
  if (basename(paths.state) === STATE_EXAMPLE_FILE) {
    return `${STATE_EXAMPLE_FILE} is in use (there is no ${STATE_FILE}: run \`pnpm provision\`)`;
  }
  if (/^0+$/.test(c.state.access.aud)) return "access.aud is all zeros";
  const fake = (h: string): boolean => h === "example.com" || h.endsWith(".example.com");
  if (fake(c.state.zone) || fake(c.domain)) return `the zone or domain is under example.com`;
  return null;
}

/** Which config file this run reads: $KARTKA_CONFIG, the local one, or the tracked example. */
export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  // Relative to the repo root, not the cwd: package scripts run in apps/*.
  if (env["KARTKA_CONFIG"]) return resolve(REPO_ROOT, env["KARTKA_CONFIG"]);
  const local = repo("kartka.config.json");
  return existsSync(local) ? local : repo(EXAMPLE_FILE);
}

/**
 * Which state file goes with `config`: $KARTKA_STATE, else the example state for the example config (a real state
 * would put a real zone and AUD beside fake hosts), else kartka.state.json when provision wrote one, else the example.
 */
export function statePath(config: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env["KARTKA_STATE"]) return resolve(REPO_ROOT, env["KARTKA_STATE"]);
  const local = repo(STATE_FILE);
  return basename(config) !== EXAMPLE_FILE && existsSync(local) ? local : repo(STATE_EXAMPLE_FILE);
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    throw new Error(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** Reads, checks and resolves the config and state this run uses. Provision and release import this too. */
export async function loadConfig(
  opts: { path?: string; state?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ config: ResolvedConfig; paths: { config: string; state: string } }> {
  const env = opts.env ?? process.env;
  const config = opts.path ?? configPath(env);
  const state = opts.state ?? statePath(config, env);
  const parsed = parseConfig(await readJson(config), config);
  const st = parseState(await readJson(state), state);
  return { config: resolveConfig(parsed, st, basename(state) === STATE_EXAMPLE_FILE), paths: { config, state } };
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
  opts: { fromWrangler?: boolean; path?: string; state?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<{ source: string; changed: string[] }> {
  const env = opts.env ?? process.env;
  const { config, paths } = await loadConfig(opts);
  const source = basename(paths.config);
  if (opts.fromWrangler && env["KARTKA_ALLOW_EXAMPLE"] !== "1") {
    // wrangler runs this hook for `deploy`, `dev` and `types` alike; only the dev and types scripts opt in.
    const why = exampleReason(config, paths);
    if (why) {
      throw new Error(
        `${why}: wrangler would deploy fake hosts and Access values. Put your values in kartka.config.json and run ` +
          `\`pnpm provision\` (docs/DEV.md 4). For local wrangler dev only, set KARTKA_ALLOW_EXAMPLE=1.`,
      );
    }
  }
  const files = await outputs(config, source);
  const stale: Output[] = [];
  for (const f of files) if ((await readText(f.path)) !== f.text) stale.push(f);
  if (opts.fromWrangler) {
    const late = stale.filter((f) => f.wrangler).map((f) => f.path);
    if (late.length > 0) {
      throw new Error(`${late.join(", ")} is out of date with ${paths.config}; run \`pnpm configure\`, then start wrangler again`);
    }
  }
  for (const f of stale) {
    await mkdir(dirname(f.path), { recursive: true });
    // Write then rename: several package scripts may run this at the same time under `pnpm -r`.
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
