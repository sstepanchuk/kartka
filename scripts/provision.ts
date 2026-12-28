// `pnpm provision [--dry-run] [--app-id <uuid>]` (docs/DEV.md 4, 5; decisions Q90, Q91, Q95, Q96): makes or brings up
// to date everything a deployment needs before `pnpm release`, from kartka.config.json alone. Idempotent: it reads
// first, prints a plan, and changes only what differs. `--dry-run` stops after the plan.
//
// 1. Zone: the zone whose name is the longest suffix of `domain`; with the account, into kartka.state.json.
// 2. Access (Q91): one self-hosted application, scoped to the paths `<domain>/mcp` and `<domain>/open/*`, with
//    Managed OAuth and dynamic client registration, path-scoped HttpOnly SameSite=Lax
//    cookies (probe 2026-12-22: the cookie then never reaches other shell paths or the content host) and a policy
//    "owners" listing config.owners. An application in the state file is read BY ID and never adopted by domain: a
//    domain change must move the application, not make a second one with a new AUD (every MCP request would 401).
//    Without an id, the account's applications are listed only to refuse when one already covers the domain (a
//    lost state file must not lead to a second application). The owners policy changes, and destinations are
//    removed, only after an explicit yes on a terminal (Q96); without one the run refuses. Rules that admit more
//    than the owners (another policy, a group, `everyone`) are kept and shown as WARNING lines in every plan, and so
//    are Access's own CORS settings (a preflight bypass, allowed origins).
//    `--app-id` adopts an existing application once (a deployment made before this script): its AUD stays. It must
//    already cover the domain, so a mistyped id cannot strip another application's hosts.
// 3. Keys (Q95): adopts `secretsFile` if it exists, never regenerates it. Without it, refuses when the Worker already
//    has K_* secrets (new keys would revoke every link); otherwise makes four keys in a 0600 file.
// 4. R2: the bucket, and the lifecycle rule that deletes staged agent uploads after a day. Rules are listed first and
//    only the missing one is added: `lifecycle set --file` would drop the bucket's default multipart rule.
// 5. `pnpm configure` with the new state.
//
// Every read and every refusal comes before the first change, so a refused run changes nothing. The state file is
// written right after the Access application exists, so a later failure cannot lose its id.
//
// Needs CLOUDFLARE_API_TOKEN (permissions: TOKEN_PERMISSIONS in scripts/cloudflare.ts) and CLOUDFLARE_ACCOUNT_ID,
// or an accountId in kartka.state.json, or a token that sees the zone (its account is then used).

import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import {
  ACCOUNT_RE,
  APP_ID_RE,
  AUD_RE,
  configPath,
  configure as runConfigure,
  EXAMPLE_FILE,
  parseConfig,
  parseState,
  REPO_ROOT,
  resolveSettings,
  STATE_EXAMPLE_FILE,
  STATE_FILE,
  TEAM_DOMAIN_RE,
  type KartkaState,
  type ResolvedConfig,
} from "./configure.ts";
import { ApiError, createApi, tokenFrom, WRANGLER, wranglerEnv, type Api, type Fetch } from "./cloudflare.ts";
import { askTerminal, isYes, parseFlags, runMain, UserError } from "./lib/cli.ts";
import { readJson, writeAtomic } from "./lib/fs.ts";
import { spawnRunner, tail, type Runner } from "./lib/run.ts";
import { generateKeys, KEY_NAMES, keysFileExists, readKeys, writeKeysFile } from "./keys.ts";

type Settings = Omit<ResolvedConfig, "state">;

// ---------------------------------------------------------------------------------------------------------
// What the Access application must look like

/**
 * Managed OAuth. A new application gets all of it. Grant and toggles are the live application's settings (probe
 * 2026-12-22). The callbacks are those of the popular MCP clients (the owner's decision of 2026-12-28): any of them
 * may connect, and sign-in stays limited to the owners policy. On an existing application provision only adds the
 * callbacks it lacks (diffApp).
 *
 * Access refuses a whole registration (400 `invalid_redirect_uri`) if one of its redirect_uris is not allowed, so a
 * client's every callback must be here. An http(s) entry may end in `/*` to match sub-paths; a custom scheme matches
 * exactly. Loopback clients (Claude Code, Codex, Gemini CLI, Zed, MCP Inspector, goose, Kiro, mcp-remote) need no
 * entry: the two toggles allow any `http://localhost:*` and `http://127.0.0.1:*` callback (`http://[::1]/` passed
 * too, probe 2026-12-28). Access has no allow-any entry: a host wildcard must name a full domain (`*.example.com`).
 */
export const OAUTH_CONFIGURATION = {
  enabled: true,
  grant: { session_duration: "336h", access_token_lifetime: "15m" },
  dynamic_client_registration: {
    enabled: true,
    allowed_uris: [
      // Claude: claude.ai, the Desktop and mobile apps, Cowork.
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
      // ChatGPT (and Codex cloud): a per-connection callback, as Access has no RFC 9207 `iss`; the stable one too.
      "https://chatgpt.com/connector/oauth/*",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      // Gemini app: the six patterns Google asks to allow; its registration sends all of them.
      "https://oauth-redirect.googleusercontent.com/r/*",
      "https://oauth-redirect-sandbox.googleusercontent.com/r/*",
      "https://oauth-redirect-test.googleusercontent.com/r/*",
      "https://oauth-redirect.googleusercontent.com/a/*",
      "https://oauth-redirect-sandbox.googleusercontent.com/a/*",
      "https://oauth-redirect-test.googleusercontent.com/a/*",
      // Cursor: the desktop scheme, cloud agents, the bot (its localhost:8787 callback is a loopback one).
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "https://www.cursor.com/agents/mcp/oauth/callback",
      "https://www.cursor.com/bot/mcp/oauth/callback",
      // Grok: grok.com and the xAI console connectors.
      "https://grok.com/connectors-oauth-exchange-code/",
      "https://console.x.ai/connectors-oauth-exchange-code/",
      // VS Code and GitHub Copilot: the web redirects it registers next to its loopback ones.
      "https://vscode.dev/redirect",
      "https://insiders.vscode.dev/redirect",
      // Perplexity: the eight hosts of its client metadata.
      "https://www.perplexity.ai/rest/connections/oauth_callback",
      "https://enterprise.perplexity.ai/rest/connections/oauth_callback",
      "https://staging.perplexity.ai/rest/connections/oauth_callback",
      "https://testing.perplexity.ai/rest/connections/oauth_callback",
      "https://www.perplexity.com/rest/connections/oauth_callback",
      "https://enterprise.perplexity.com/rest/connections/oauth_callback",
      "https://staging.perplexity.com/rest/connections/oauth_callback",
      "https://testing.perplexity.com/rest/connections/oauth_callback",
      // Mistral Le Chat.
      "https://callback.mistral.ai/v1/integrations_auth/oauth2_callback",
      // Microsoft 365 Copilot (Teams token store).
      "https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect",
      // Copilot Studio: a per-connector callback, and the bare path some setups use.
      "https://global.consent.azure-apim.net/redirect/*",
      "https://global.consent.azure-apim.net/redirect",
      // Devin (cloud): the registered callback and the client-metadata one.
      "https://api.devin.ai/mcp/oauth/callback",
      "https://api.devin.ai/mcp/oauth/document-callback",
      // Google Antigravity.
      "https://antigravity.google/oauth-callback",
    ],
    allow_any_on_localhost: true,
    allow_any_on_loopback: true,
  },
} as const;

type OauthConfiguration = NonNullable<AccessApp["oauth_configuration"]>;

/** The redirect URIs every application should allow. */
const OAUTH_URIS: readonly string[] = OAUTH_CONFIGURATION.dynamic_client_registration.allowed_uris;

/**
 * The entries of `want` that the Managed OAuth settings `oauth` lack, in `want`'s order. Exact strings, whatever
 * the entries are (a wildcard too): no entry is read as covering another.
 */
export function missingOauthUris(oauth: OauthConfiguration | undefined, want = OAUTH_URIS): string[] {
  const have = oauth?.dynamic_client_registration?.allowed_uris ?? [];
  return want.filter((u) => !have.includes(u));
}

/**
 * `oauth` (an application's own settings) with only `allowed_uris` changed: the live list, then the missing
 * entries of `want`. An entry the owner added by hand stays; grant, toggles and every other field stay as read.
 */
export function mergedOauth(oauth: OauthConfiguration | undefined, want = OAUTH_URIS): Record<string, unknown> {
  const dcr = oauth?.dynamic_client_registration ?? {};
  return {
    ...oauth,
    dynamic_client_registration: {
      ...dcr,
      allowed_uris: [...(dcr.allowed_uris ?? []), ...missingOauthUris(oauth, want)],
    },
  };
}

/** Path-scoped, HttpOnly, SameSite=Lax: the cookie reaches only /mcp and /open/* (probe 2026-12-22). */
export const COOKIE_SETTINGS = {
  http_only_cookie_attribute: true,
  path_cookie_attribute: true,
  same_site_cookie_attribute: "lax",
} as const;

const POLICY_NAME = "owners";
const LIFECYCLE_RULE = { id: "expire-staged-uploads", prefix: "up/", days: 1 } as const;

/** `<domain>/mcp` and `<domain>/open/*`: the two paths the application guards (decision 58: there are no aliases). */
export function accessDestinations(s: Pick<Settings, "domain">): string[] {
  return [`${s.domain}/mcp`, `${s.domain}/open/*`];
}

type Rule = Record<string, unknown>;
type Policy = {
  id?: string;
  name?: string;
  decision?: string;
  include?: Rule[];
  exclude?: Rule[];
  require?: Rule[];
  precedence?: number;
  reusable?: boolean;
  [key: string]: unknown;
};
type Destination = { type?: string; uri?: string; [key: string]: unknown };
export type AccessApp = {
  id: string;
  aud: string;
  type?: string;
  name?: string;
  domain?: string;
  destinations?: Destination[];
  self_hosted_domains?: string[];
  policies?: Policy[];
  oauth_configuration?: {
    enabled?: boolean;
    grant?: { session_duration?: string; access_token_lifetime?: string; [key: string]: unknown };
    dynamic_client_registration?: {
      enabled?: boolean;
      allowed_uris?: readonly string[];
      allow_any_on_localhost?: boolean;
      allow_any_on_loopback?: boolean;
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
  [key: string]: unknown;
};

function ownersPolicy(owners: readonly string[], precedence: number, base: Policy = {}): Policy {
  // Rules other than plain emails (a group, an email domain) stay as the owner set them.
  const others = (base.include ?? []).filter((r) => !isEmailRule(r));
  return {
    ...base,
    name: POLICY_NAME,
    decision: base.decision ?? "allow",
    include: [...others, ...owners.map((email) => ({ email: { email } }))],
    exclude: base.exclude ?? [],
    require: base.require ?? [],
    precedence: base.precedence ?? precedence,
  };
}

/** The body that creates the application. */
function newAppBody(s: Settings): Record<string, unknown> {
  const dests = accessDestinations(s);
  return {
    type: "self_hosted",
    name: `${s.worker}-mcp`,
    domain: dests[0],
    destinations: dests.map((uri) => ({ type: "public", uri })),
    app_launcher_visible: false,
    session_duration: "730h",
    ...COOKIE_SETTINGS,
    oauth_configuration: OAUTH_CONFIGURATION,
    policies: [ownersPolicy(s.owners, 1)],
  };
}

function isEmailRule(r: Rule): boolean {
  const e = r["email"];
  return typeof e === "object" && e !== null && typeof (e as { email?: unknown }).email === "string";
}

function emailsOf(p: Policy | undefined): string[] {
  return (p?.include ?? []).filter(isEmailRule).map((r) =>
    String((r["email"] as { email: string }).email)
      .trim()
      .toLowerCase(),
  );
}

function publicUris(app: AccessApp): string[] {
  if (Array.isArray(app.destinations)) {
    return app.destinations
      .filter((d) => (d.type ?? "public") === "public" && typeof d.uri === "string")
      .map((d) => d.uri as string);
  }
  return Array.isArray(app.self_hosted_domains) ? [...app.self_hosted_domains] : [];
}

/**
 * Whether an application's public destinations name the domain. A destination is `host[/path]`; only an exact host
 * counts. A wildcard host is not expanded: what this finds is either refused (a second application) or adopted, and
 * adoption rewrites the destinations, so it must never catch a broader app.
 */
function coversDomain(app: AccessApp, s: Pick<Settings, "domain">): boolean {
  return publicUris(app).some((uri) => (uri.split("/")[0] ?? "").toLowerCase() === s.domain);
}

function ruleText(r: Rule): string {
  return JSON.stringify(r);
}

/**
 * What else lets people through besides the owners' emails, as plan lines: non-email include rules of the owners
 * policy, and every other policy that is not a deny. The MCP tools have no allow-list of their own (ARCHITECTURE
 * 4.10): whoever Access admits can publish. Provision keeps these rules (the owner may have set a group on purpose),
 * so they are shown on every run rather than diffed, which would ask or refuse forever.
 */
function widerAccess(app: AccessApp, owners: Policy | undefined): string[] {
  const out: string[] = [];
  for (const r of (owners?.include ?? []).filter((r) => !isEmailRule(r))) {
    out.push(`policy "${POLICY_NAME}" also admits ${ruleText(r)}`);
  }
  for (const p of app.policies ?? []) {
    if (p.name === POLICY_NAME || p.decision === "deny") continue;
    const rules =
      p.include === undefined
        ? "(rules not in the reply; see the dashboard)"
        : p.include.map(ruleText).join(", ") || "nothing";
    out.push(`policy "${p.name ?? p.id ?? "?"}" (${p.decision ?? "?"}) admits ${rules}`);
  }
  return out;
}

/**
 * Access's own CORS settings of the application, as plan lines: `options_preflight_bypass` on, and each
 * `cors_headers` field that is true or a non-empty list. With them Access answers a preflight on /mcp and /open/*
 * itself, or passes it to the Worker, which answers none (ARCHITECTURE 9.14 item 6). The Worker's own Origin and
 * Sec-Fetch-Site check then is the guard of the owner's token and link requests in a browser. Provision keeps these
 * settings (an owner may have set them on purpose) and shows them on every run, as widerAccess does. A setting that
 * is absent, off or empty is no line, and so is `max_age`.
 */
function accessCors(app: AccessApp): string[] {
  const out: string[] = [];
  if (app["options_preflight_bypass"] === true) out.push("options_preflight_bypass is true");
  const c = app["cors_headers"];
  if (typeof c === "object" && c !== null && !Array.isArray(c)) {
    for (const [k, v] of Object.entries(c)) {
      if (v === true || (Array.isArray(v) && v.length > 0)) out.push(`cors_headers.${k} is ${JSON.stringify(v)}`);
    }
  }
  return out;
}

/** Fields of a GET reply that an update must not send back. */
const APP_READ_ONLY = ["id", "uid", "aud", "created_at", "updated_at", "self_hosted_domains"];
const POLICY_READ_ONLY = ["uid", "created_at", "updated_at", "reusable", "app_count"];

function without<T extends Record<string, unknown>>(o: T, keys: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (!keys.includes(k)) out[k] = v;
  return out;
}

type AppDiff = {
  /** Destinations to add and to remove; the application then has exactly `accessDestinations`. */
  addDest: string[];
  removeDest: string[];
  /** Cookie settings that are not yet as COOKIE_SETTINGS says, as "name: from -> to". */
  cookies: string[];
  /** Managed OAuth is off or missing and gets OAUTH_CONFIGURATION. */
  oauth: boolean;
  /** Managed OAuth is on and lacks these redirect URIs of OAUTH_CONFIGURATION; they are added (mergedOauth). */
  oauthUris: string[];
  /**
   * Owners policy: emails to add and remove; `missing` when the application has no policy named "owners";
   * `reusable` when it is an account-level policy (changed on its own, and other applications share it: `appCount`).
   */
  owners: { add: string[]; remove: string[]; missing: boolean; reusable: boolean; appCount: number | null };
  /** Who else Access admits (widerAccess): shown, never changed. */
  wider: string[];
  /** Access's own CORS settings (accessCors): shown, never changed. */
  cors: string[];
};

/**
 * `owners`: the owners policy as provision read it; for a reusable policy that is the policy's own GET, which has
 * its rules for certain. Defaults to the application's entry.
 */
function diffApp(app: AccessApp, s: Settings, owners?: Policy): AppDiff {
  const want = accessDestinations(s);
  const have = publicUris(app);
  const cookies: string[] = [];
  for (const [k, v] of Object.entries(COOKIE_SETTINGS)) {
    if (app[k] !== v) cookies.push(`${k}: ${JSON.stringify(app[k] ?? null)} -> ${JSON.stringify(v)}`);
  }
  const policy = owners ?? (app.policies ?? []).find((p) => p.name === POLICY_NAME);
  const current = emailsOf(policy);
  return {
    addDest: want.filter((d) => !have.includes(d)),
    removeDest: have.filter((d) => !want.includes(d)),
    cookies,
    oauth: app.oauth_configuration?.enabled !== true,
    oauthUris: app.oauth_configuration?.enabled === true ? missingOauthUris(app.oauth_configuration) : [],
    owners: {
      add: s.owners.filter((e) => !current.includes(e)),
      remove: current.filter((e) => !s.owners.includes(e)),
      missing: policy === undefined,
      reusable: policy?.reusable === true,
      appCount: typeof policy?.["app_count"] === "number" ? policy["app_count"] : null,
    },
    wider: widerAccess(app, policy),
    cors: accessCors(app),
  };
}

function ownersDiffer(d: AppDiff): boolean {
  return d.owners.missing || d.owners.add.length > 0 || d.owners.remove.length > 0;
}

/** Whether the application itself needs a PUT. A reusable owners policy is changed on its own (reusableOwnersBody). */
function appDiffers(d: AppDiff): boolean {
  return (
    d.addDest.length > 0 ||
    d.removeDest.length > 0 ||
    d.cookies.length > 0 ||
    d.oauth ||
    d.oauthUris.length > 0 ||
    (ownersDiffer(d) && !d.owners.reusable)
  );
}

/** The changes that need the owner's yes on a terminal (Q96): the owners policy, and any destination that loses Access. */
function needsConsent(d: AppDiff): string[] {
  const out: string[] = [];
  if (ownersDiffer(d)) out.push(`the "${POLICY_NAME}" policy`);
  if (d.removeDest.length > 0) out.push(`removing ${d.removeDest.length} destination(s)`);
  return out;
}

/**
 * The PUT body for a reusable owners policy (`/access/policies/{id}`): the policy as read, with its email rules
 * replaced and every other rule kept. Precedence belongs to each application's link, not to the policy.
 */
export function reusableOwnersBody(policy: Policy, owners: readonly string[]): Record<string, unknown> {
  const body = without(policy, [...POLICY_READ_ONLY, "id", "precedence"]);
  const others = (policy.include ?? []).filter((r) => !isEmailRule(r));
  body["include"] = [...others, ...owners.map((email) => ({ email: { email } }))];
  return body;
}

/**
 * The PUT body for an existing application: everything it has (identity providers, session lengths, OAuth, other
 * policies) sent back as it is, with the destinations, cookie settings, the OAuth redirect URIs it lacks
 * (mergedOauth; OAUTH_CONFIGURATION whole when Managed OAuth is off) and, only when `changeOwners`, the owners
 * policy made right. The update replaces the whole application, so a field left out would be reset. A reusable
 * owners policy always goes back as a reference: reusable and inline policies cannot be mixed on one application
 * (API reference, "Update an Access application"), and it is changed with its own PUT.
 */
export function updatedAppBody(
  app: AccessApp,
  s: Settings,
  changeOwners: boolean,
  /** Policies known to be reusable from their own GET, when the application's reply does not say so. */
  reusableIds: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const dests = accessDestinations(s);
  const body = without(app, APP_READ_ONLY);
  const others = (app.destinations ?? []).filter((d) => (d.type ?? "public") !== "public");
  body["domain"] = dests[0];
  body["destinations"] = [...dests.map((uri) => ({ type: "public", uri })), ...others];
  Object.assign(body, COOKIE_SETTINGS);
  body["oauth_configuration"] =
    app.oauth_configuration?.enabled === true ? mergedOauth(app.oauth_configuration) : OAUTH_CONFIGURATION;
  const policies = app.policies ?? [];
  // A reusable policy goes back as a reference; an application's own policy goes back whole, with its id, so it is
  // changed in place rather than made anew.
  const isReusable = (p: Policy): boolean => p.reusable === true || (p.id !== undefined && reusableIds.has(p.id));
  const sent = policies.map((p) =>
    isReusable(p) ? { id: p.id, precedence: p.precedence } : without(p, POLICY_READ_ONLY),
  );
  const at = policies.findIndex((p) => p.name === POLICY_NAME);
  const owners = policies[at];
  if (changeOwners && (owners === undefined || !isReusable(owners))) {
    const next = Math.max(0, ...policies.map((p) => p.precedence ?? 0)) + 1;
    if (at < 0) sent.push(ownersPolicy(s.owners, next));
    else sent[at] = ownersPolicy(s.owners, next, without(policies[at] as Policy, POLICY_READ_ONLY) as Policy);
  }
  body["policies"] = sent;
  return body;
}

// ---------------------------------------------------------------------------------------------------------
// The run

type ProvisionOptions = { dryRun: boolean; appId?: string };

export type ProvisionDeps = {
  fetch: Fetch;
  run: Runner;
  env: NodeJS.ProcessEnv;
  /** Whether stdin and stdout are a terminal: only then may the owners policy change (Q96). */
  isTTY: boolean;
  ask: (question: string) => Promise<string>;
  log: (line: string) => void;
  configure: typeof runConfigure;
};

type Zone = { id: string; name: string; account?: { id?: string } };
const WORKER_NOT_FOUND = [10007, 10090];
type Bucket = { exists: boolean; rule: "ok" | "missing" | "different" };

/** Which state file provision writes: $KARTKA_STATE or kartka.state.json (never the tracked example). */
function provisionStatePath(env: NodeJS.ProcessEnv): string {
  return env["KARTKA_STATE"] ? resolve(REPO_ROOT, env["KARTKA_STATE"]) : resolve(REPO_ROOT, STATE_FILE);
}

async function readState(path: string): Promise<KartkaState | null> {
  if (!existsSync(path)) return null;
  const raw = await readJson(path);
  try {
    return parseState(raw, path);
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e));
  }
}

async function writeState(path: string, state: KartkaState): Promise<void> {
  parseState(state, "the new state");
  await writeAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
}

/** Labels from the full domain down to two, longest first: the zone is the first one Cloudflare knows. */
export function zoneCandidates(domain: string): string[] {
  const labels = domain.split(".");
  const out: string[] = [];
  for (let i = 0; i <= labels.length - 2; i++) out.push(labels.slice(i).join("."));
  return out;
}

/** The account's largest page of Access applications (API reference: `per_page` at most 1000). */
const APPS_PER_PAGE = 1000;

/** Every Access application of the account. `Api.get` returns only `result`, so a short page ends the list. */
async function listApps(api: Api, accountId: string): Promise<AccessApp[]> {
  const all: AccessApp[] = [];
  for (let page = 1; ; page++) {
    const batch = await api.get<AccessApp[]>(`/accounts/${accountId}/access/apps`, {
      page: String(page),
      per_page: String(APPS_PER_PAGE),
    });
    all.push(...batch);
    if (batch.length < APPS_PER_PAGE) return all;
  }
}

/**
 * The application's owners policy as it really is. The application's reply may not say whether a policy is
 * reusable; the reusable-policy endpoint does (`reusable`, `app_count`), and has its rules. A 404 there means an
 * application's own policy. Any other error refuses: the owners diff must not rest on a guess.
 */
async function readOwnersPolicy(api: Api, accountId: string, app: AccessApp): Promise<Policy | undefined> {
  const listed = (app.policies ?? []).find((p) => p.name === POLICY_NAME);
  if (listed === undefined || listed.id === undefined || listed.reusable === false) return listed;
  try {
    const own = await api.get<Policy>(`/accounts/${accountId}/access/policies/${listed.id}`);
    return own.reusable === true ? own : listed;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return listed;
    throw e;
  }
}

async function findZone(api: Api, domain: string, accountId: string | null): Promise<Zone> {
  for (const name of zoneCandidates(domain)) {
    const query: Record<string, string> = { name };
    if (accountId) query["account.id"] = accountId;
    const zones = await api.get<Zone[]>("/zones", query);
    const hit = zones.find((z) => z.name === name);
    if (hit) return hit;
  }
  throw new UserError(
    `no zone of ${accountId ? `account ${accountId}` : "this token"} holds ${domain}; add the zone to Cloudflare first`,
  );
}

/** The names of the Worker's secrets, or null when the Worker does not exist. Any other error refuses (fail closed). */
async function workerSecretNames(api: Api, accountId: string, worker: string): Promise<string[] | null> {
  try {
    const list = await api.get<{ name: string }[]>(`/accounts/${accountId}/workers/scripts/${worker}/secrets`);
    return list.map((s) => s.name);
  } catch (e) {
    // The codes wrangler itself takes for "no such Worker" (isWorkerNotFoundError). Only that answer means "no keys
    // yet"; an auth or any other error must not lead to new keys.
    if (e instanceof ApiError && e.status === 404 && e.codes.some((c) => WORKER_NOT_FOUND.includes(c))) return null;
    throw e;
  }
}

async function bucketState(api: Api, accountId: string, bucket: string): Promise<Bucket> {
  try {
    await api.get(`/accounts/${accountId}/r2/buckets/${bucket}`);
  } catch (e) {
    // A wrong "missing" is harmless: the create then fails with "already exists".
    if (e instanceof ApiError && e.status === 404) return { exists: false, rule: "missing" };
    throw e;
  }
  type LifecycleRule = {
    id?: string;
    conditions?: { prefix?: string };
    deleteObjectsTransition?: { condition?: { maxAge?: number } };
  };
  const lc = await api.get<{ rules?: LifecycleRule[] }>(`/accounts/${accountId}/r2/buckets/${bucket}/lifecycle`);
  const rule = (lc.rules ?? []).find((r) => r.id === LIFECYCLE_RULE.id);
  if (!rule) return { exists: true, rule: "missing" };
  const same =
    rule.conditions?.prefix === LIFECYCLE_RULE.prefix &&
    rule.deleteObjectsTransition?.condition?.maxAge === LIFECYCLE_RULE.days * 86_400;
  return { exists: true, rule: same ? "ok" : "different" };
}

async function wrangler(deps: ProvisionDeps, args: string[], token: string, accountId: string): Promise<void> {
  // From the repo root, where no wrangler config is found: these commands need none, and it keeps wrangler from
  // offering to edit one.
  const r = await deps.run(WRANGLER, args, { cwd: REPO_ROOT, env: wranglerEnv(deps.env, token, accountId) });
  if (r.code !== 0)
    throw new UserError(`wrangler ${args.slice(0, 4).join(" ")} failed:\n${tail(`${r.stdout}\n${r.stderr}`)}`);
}

/** Everything provision reads before its first change, with every refusal on the way. */
export type World = {
  cfgPath: string;
  statePath: string;
  s: Settings;
  state: KartkaState | null;
  token: string;
  api: Api;
  zone: Zone;
  accountId: string;
  teamDomain: string;
  /** This deployment's application, read by id; null when provision makes one. */
  app: AccessApp | null;
  /** Its owners policy as it really is (a reusable one from its own endpoint). */
  owners: Policy | undefined;
  diff: AppDiff | null;
  keysExist: boolean;
  bucket: Bucket;
};

/** What a run will do: the lines it prints first, the changes that need a yes (Q96), and the changes in order. */
type Plan = {
  lines: string[];
  consent: string[];
  app: "create" | "update" | "none";
  reusablePolicy: boolean;
  keys: boolean;
  bucket: boolean;
  rule: boolean;
};

/** Runs provision; returns the exit code. Refusals throw UserError. */
export async function provision(opts: ProvisionOptions, deps: ProvisionDeps): Promise<number> {
  const world = await readWorld(opts, deps);
  const p = plan(world);
  for (const line of p.lines) deps.log(line);
  if (opts.dryRun) {
    deps.log("dry run: nothing changed");
    return 0;
  }
  await confirm(p.consent, deps);
  await apply(world, p, deps);
  return 0;
}

/** Every read and every refusal, in this order; nothing here changes anything. */
export async function readWorld(opts: ProvisionOptions, deps: ProvisionDeps): Promise<World> {
  const cfgPath = configPath(deps.env);
  if (basename(cfgPath) === EXAMPLE_FILE) {
    throw new UserError(`${EXAMPLE_FILE} is in use: copy it to kartka.config.json and put in your domain and owners`);
  }
  const statePath = provisionStatePath(deps.env);
  if (basename(statePath) === STATE_EXAMPLE_FILE)
    throw new UserError(`${STATE_EXAMPLE_FILE} is the tracked example; provision never writes it`);
  const raw = await readJson(cfgPath);
  let s: Settings;
  try {
    s = resolveSettings(parseConfig(raw, cfgPath));
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e));
  }
  const state = await readState(statePath);
  if (opts.appId !== undefined) {
    if (!APP_ID_RE.test(opts.appId)) throw new UserError("--app-id must be the Access application's UUID (lower case)");
    if (state && state.access.appId !== opts.appId) {
      throw new UserError(
        `${statePath} already names Access application ${state.access.appId}; adopting another one changes the AUD. ` +
          `Remove --app-id, or move the state file away first if you mean it.`,
      );
    }
  }
  const token = tokenFrom(deps.env);
  const api = createApi(token, deps.fetch);

  const envAccount = deps.env["CLOUDFLARE_ACCOUNT_ID"]?.trim() || null;
  if (envAccount !== null && !ACCOUNT_RE.test(envAccount))
    throw new UserError("CLOUDFLARE_ACCOUNT_ID must be 32 lower-case hex characters");
  if (envAccount && state && state.accountId !== envAccount) {
    throw new UserError(`${statePath} is for account ${state.accountId}, CLOUDFLARE_ACCOUNT_ID is ${envAccount}`);
  }
  const zone = await findZone(api, s.domain, envAccount ?? state?.accountId ?? null);
  const accountId = envAccount ?? state?.accountId ?? zone.account?.id ?? "";
  if (!ACCOUNT_RE.test(accountId)) throw new UserError("could not tell the account: set CLOUDFLARE_ACCOUNT_ID");

  const org = await api.get<{ auth_domain?: string }>(`/accounts/${accountId}/access/organizations`);
  const teamDomain = org.auth_domain?.toLowerCase() ?? "";
  if (!TEAM_DOMAIN_RE.test(teamDomain)) {
    throw new UserError(
      `the account's Zero Trust team domain is ${JSON.stringify(org.auth_domain ?? null)}; set up Zero Trust first`,
    );
  }

  const app = await readApp(api, accountId, opts, s, state, statePath);
  const owners = app ? await readOwnersPolicy(api, accountId, app) : undefined;
  const diff = app ? diffApp(app, s, owners) : null;

  const keysExist = await keysFileExists(s.secretsFile);
  if (keysExist) await readKeys(s.secretsFile);
  else {
    const names = await workerSecretNames(api, accountId, s.worker);
    const present = KEY_NAMES.filter((k) => names?.includes(k));
    if (present.length > 0) {
      throw new UserError(
        `${s.secretsFile} does not exist, but Worker ${s.worker} already has ${present.join(", ")}. New keys would revoke ` +
          `every link and token. Put the Worker's current keys into that file (mode 600; from your password manager or ` +
          `the file you last deployed with) and run again.`,
      );
    }
  }

  const bucket = await bucketState(api, accountId, s.r2Bucket);
  return {
    cfgPath,
    statePath,
    s,
    state,
    token,
    api,
    zone,
    accountId,
    teamDomain,
    app,
    owners,
    diff,
    keysExist,
    bucket,
  };
}

/**
 * The deployment's Access application, read by id (the state's, or --app-id once); null when there is none to read.
 * Without an id the account's applications are listed only to refuse when one already covers the domain.
 */
async function readApp(
  api: Api,
  accountId: string,
  opts: ProvisionOptions,
  s: Settings,
  state: KartkaState | null,
  statePath: string,
): Promise<AccessApp | null> {
  const appId = opts.appId ?? state?.access.appId ?? null;
  if (appId === null) {
    // No id: a lost or moved state file. An application that already guards the domain is this deployment's (or in
    // the way); a second one would get a new AUD and lock the owner out of MCP. Listing is only for this refusal: an
    // application is never adopted by its domain.
    const clash = (await listApps(api, accountId)).filter((a) => coversDomain(a, s));
    if (clash.length > 0) {
      throw new UserError(
        clash.map((a) => `Access application ${a.id} ("${a.name ?? ""}") already covers ${s.domain}.`).join("\n") +
          `\nIf it is this deployment's, adopt it with --app-id <its id> so its AUD stays; otherwise take that host ` +
          `out of it first. Provision never makes a second application for the same host.`,
      );
    }
    return null;
  }
  let app: AccessApp;
  try {
    app = await api.get<AccessApp>(`/accounts/${accountId}/access/apps/${appId}`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) {
      throw new UserError(
        opts.appId !== undefined
          ? `Access application ${appId} (--app-id) does not exist in account ${accountId}; check the id ` +
              `(Zero Trust > Access > Applications).`
          : `Access application ${appId} (${statePath}) does not exist. A new one gets a new AUD, so MCP refuses ` +
              `every request until \`pnpm release\` deploys it. To make one, move ${statePath} away and run provision ` +
              `again, then release.`,
      );
    }
    throw e;
  }
  if (app.type !== "self_hosted")
    throw new UserError(`Access application ${appId} is of type ${String(app.type)}, not self_hosted`);
  if (!AUD_RE.test(app.aud)) throw new UserError(`Access application ${appId} has no usable AUD`);
  if (state === null && !coversDomain(app, s)) {
    // Adoption rewrites the destinations: an application that does not guard the domain is someone else's, and its
    // own hosts would lose Access.
    throw new UserError(
      `Access application ${appId} ("${app.name ?? ""}") does not cover ${s.domain} ` +
        `(it has ${publicUris(app).join(", ") || "no public destination"}). --app-id adopts only this deployment's ` +
        `application; check the id.`,
    );
  }
  return app;
}

/** The plan of a run from what it read: the lines to print and the changes, in order. Pure. */
export function plan(w: World): Plan {
  const { s, state, zone, app, diff, owners, bucket } = w;
  const lines: string[] = [];
  const log = (line: string): void => void lines.push(line);
  log(`provision: ${s.domain} (Worker ${s.worker}, account ${w.accountId})`);
  log(`  zone      ${zone.name}${state && state.zone !== zone.name ? ` (state said ${state.zone})` : ""}`);
  log(`  team      ${w.teamDomain}`);
  if (!app) {
    log(`  access    create self-hosted application "${s.worker}-mcp" for ${accessDestinations(s).join(", ")}`);
    log(
      `            Managed OAuth with DCR, path-scoped HttpOnly SameSite=Lax cookies, policy "${POLICY_NAME}": ${s.owners.join(", ")}`,
    );
  } else if (diff && appDiffers(diff)) {
    log(`  access    update application ${app.id} ("${app.name ?? ""}"); the AUD stays`);
    for (const d of diff.addDest) log(`            + destination ${d}`);
    for (const d of diff.removeDest) log(`            - destination ${d} (Access no longer guards it)`);
    for (const c of diff.cookies) log(`            ~ ${c}`);
    if (diff.oauth) log("            ~ Managed OAuth with DCR turned on");
    if (diff.oauthUris.length > 0) {
      log(`            ~ OAuth redirect URIs: +${diff.oauthUris.length} (added to the live list; none removed)`);
      for (const u of diff.oauthUris) log(`              + ${u}`);
    }
  } else {
    log(`  access    application ${app.id} is up to date`);
  }
  if (diff && ownersDiffer(diff)) {
    const where = diff.owners.reusable
      ? `the reusable "${POLICY_NAME}" policy (used by ${diff.owners.appCount ?? "?"} application(s); all of them change)`
      : `the "${POLICY_NAME}" policy`;
    log(`  owners    ${where} differs from kartka.config.json:`);
    if (diff.owners.missing)
      log(`            (the application has no policy named "${POLICY_NAME}"; one would be added)`);
    for (const e of diff.owners.add) log(`            + ${e}`);
    for (const e of diff.owners.remove) log(`            - ${e}`);
    const kept = (owners?.include ?? []).filter((r) => !isEmailRule(r));
    for (const r of kept) log(`            = ${ruleText(r)} (not an email; kept)`);
  }
  for (const wider of diff?.wider ?? [])
    log(`  WARNING   ${wider}: Access admits more than "owners", and anyone it admits can use every MCP tool`);
  for (const c of diff?.cors ?? []) {
    log(
      `  WARNING   Access ${c}: Access then answers or passes CORS preflights on /mcp and /open/*; the Worker's Origin and Sec-Fetch-Site check stays the guard of the owner's token and link requests`,
    );
  }
  log(
    w.keysExist
      ? `  keys      adopt ${s.secretsFile}`
      : `  keys      generate K_LINK, K_CONTENT, K_VIEW, K_IMAGE into ${s.secretsFile} (mode 600)`,
  );
  if (!bucket.exists)
    log(`  r2        create bucket ${s.r2Bucket}${s.r2Location ? ` (location ${s.r2Location})` : ""}`);
  else log(`  r2        bucket ${s.r2Bucket} exists`);
  if (bucket.rule === "missing")
    log(
      `  r2        add lifecycle rule ${LIFECYCLE_RULE.id}: ${LIFECYCLE_RULE.prefix} expires after ${LIFECYCLE_RULE.days} day`,
    );
  else if (bucket.rule === "different")
    log(`  r2        WARNING: rule ${LIFECYCLE_RULE.id} exists with other settings; left as it is`);
  log(`  configure write the generated files from the new state`);
  return {
    lines,
    consent: diff ? needsConsent(diff) : [],
    // Every difference that needs a yes gets one before apply, so any difference left means one PUT.
    app: !app ? "create" : diff && appDiffers(diff) ? "update" : "none",
    reusablePolicy: diff !== null && ownersDiffer(diff) && diff.owners.reusable && owners?.id !== undefined,
    keys: !w.keysExist,
    bucket: !bucket.exists,
    rule: bucket.rule === "missing",
  };
}

/** The yes of Q96, still before the first change: only on a terminal, and only "y" or "yes". */
async function confirm(consent: readonly string[], deps: ProvisionDeps): Promise<void> {
  if (consent.length === 0) return;
  if (!deps.isTTY) {
    throw new UserError(
      `${consent.join(" and ")} must be confirmed and there is no terminal to confirm the change (Q96); run ` +
        `provision in a terminal, or make kartka.config.json match the application. Nothing was changed.`,
    );
  }
  if (!isYes(await deps.ask(`Apply the Access changes shown above (${consent.join(", ")})? [y/N] `))) {
    throw new UserError("the Access changes were not confirmed; nothing was changed");
  }
}

/** The changes of the plan, in order. The state file is written as soon as the application exists. */
async function apply(w: World, p: Plan, deps: ProvisionDeps): Promise<void> {
  const { s, api, accountId, app, diff, owners, token } = w;
  const log = deps.log;
  let access: KartkaState["access"];
  if (p.app === "create" || !app) {
    const made = await api.post<AccessApp>(`/accounts/${accountId}/access/apps`, newAppBody(s));
    if (!APP_ID_RE.test(made.id) || !AUD_RE.test(made.aud))
      throw new UserError("the new Access application came back without an id or AUD");
    access = { appId: made.id, teamDomain: w.teamDomain, aud: made.aud };
    log(`access: created application ${made.id}`);
  } else {
    if (p.app === "update" && diff) {
      const reusableIds = new Set(diff.owners.reusable && owners?.id ? [owners.id] : []);
      const body = updatedAppBody(app, s, ownersDiffer(diff) && !diff.owners.reusable, reusableIds);
      const updated = await api.put<AccessApp>(`/accounts/${accountId}/access/apps/${app.id}`, body);
      if (updated.aud !== app.aud)
        throw new UserError(`the AUD of application ${app.id} changed on update; check the dashboard`);
      log(`access: updated application ${app.id}`);
    }
    access = { appId: app.id, teamDomain: w.teamDomain, aud: app.aud };
  }
  // Now, before anything else can fail: a lost id would make the next run create a second application.
  const next: KartkaState = { accountId, zone: w.zone.name, access };
  if (JSON.stringify(next) !== JSON.stringify(w.state)) {
    await writeState(w.statePath, next);
    log(`state: wrote ${w.statePath}`);
  }
  // After the state: the reusable policy's own update is the step most likely to fail (account-level, shared).
  if (p.reusablePolicy && owners?.id) {
    await api.put(`/accounts/${accountId}/access/policies/${owners.id}`, reusableOwnersBody(owners, s.owners));
    log(`access: updated reusable policy ${owners.id} ("${POLICY_NAME}")`);
  }

  if (p.keys) {
    await writeKeysFile(s.secretsFile, generateKeys());
    log(`keys: wrote ${s.secretsFile} (mode 600)`);
    log(
      `REMINDER: copy ${s.secretsFile} into your password manager now. It is the only copy of the keys; losing it ` +
        `means new keys, which revoke every link.`,
    );
  }

  if (p.bucket) {
    await wrangler(
      deps,
      ["r2", "bucket", "create", s.r2Bucket, ...(s.r2Location ? ["--location", s.r2Location] : [])],
      token,
      accountId,
    );
    log(`r2: created bucket ${s.r2Bucket}`);
  }
  if (p.rule) {
    await wrangler(
      deps,
      [
        "r2",
        "bucket",
        "lifecycle",
        "add",
        s.r2Bucket,
        LIFECYCLE_RULE.id,
        LIFECYCLE_RULE.prefix,
        "--expire-days",
        String(LIFECYCLE_RULE.days),
        "--force",
      ],
      token,
      accountId,
    );
    log(`r2: added lifecycle rule ${LIFECYCLE_RULE.id}`);
  }

  const { changed } = await deps.configure({ path: w.cfgPath, state: w.statePath, env: deps.env });
  log(`configure: ${changed.length === 0 ? "nothing changed" : `wrote ${changed.length} file(s)`}`);
  log("provision: done. Next: pnpm release");
}

const USAGE = `usage: pnpm provision [--dry-run] [--app-id <uuid>]
  --dry-run        read everything and print the plan; change nothing
  --app-id <uuid>  adopt this existing Access application (once, for a deployment made before provision existed)
Needs CLOUDFLARE_API_TOKEN, and CLOUDFLARE_ACCOUNT_ID unless kartka.state.json has the account.`;

export function parseArgs(argv: readonly string[]): ProvisionOptions | "help" {
  const f = parseFlags(argv, { "dry-run": "bool", "app-id": "value" }, { usage: USAGE, spaced: true });
  if (f === "help") return "help";
  return { dryRun: f["dry-run"], ...(f["app-id"] === undefined ? {} : { appId: f["app-id"] }) };
}

runMain(import.meta, "provision", async (argv) => {
  const opts = parseArgs(argv);
  if (opts === "help") {
    console.log(USAGE);
    return 0;
  }
  return provision(opts, {
    fetch,
    run: spawnRunner,
    env: process.env,
    isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
    ask: askTerminal,
    log: (line) => console.log(line),
    configure: runConfigure,
  });
});
