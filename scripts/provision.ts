// `pnpm provision [--dry-run] [--app-id <uuid>]` (docs/DEV.md 4, 5; decisions Q90, Q91, Q95, Q96): makes or brings up
// to date everything a deployment needs before `pnpm release`, from kartka.config.json alone. Idempotent: it reads
// first, prints a plan, and changes only what differs. `--dry-run` stops after the plan.
//
// 1. Zone: the zone whose name is the longest suffix of `domain`; with the account, into kartka.state.json.
// 2. Access (Q91): one self-hosted application, scoped to the paths `<domain>/mcp` and `<domain>/open/*` (and the same
//    two on every `mcp` alias), with Managed OAuth and dynamic client registration, path-scoped HttpOnly SameSite=Lax
//    cookies (probe 2026-12-22: the cookie then never reaches other shell paths or the content host) and a policy
//    "owners" listing config.owners. An application in the state file is read BY ID and never adopted by domain: a
//    domain change must move the application, not make a second one with a new AUD (every MCP request would 401).
//    Without an id, the account's applications are listed only to refuse when one already covers a kartka host (a
//    lost state file must not lead to a second application). The owners policy changes, and destinations are
//    removed, only after an explicit yes on a terminal (Q96); without one the run refuses. Rules that admit more
//    than the owners (another policy, a group, `everyone`) are kept and shown as WARNING lines in every plan.
//    `--app-id` adopts an existing application once (a deployment made before this script): its AUD stays. It must
//    already cover the domain or an mcp alias, so a mistyped id cannot strip another application's hosts.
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
import { readFile, rename, writeFile } from "node:fs/promises";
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
import {
  ApiError,
  askTerminal,
  createApi,
  isYes,
  spawnRunner,
  tail,
  tokenFrom,
  UserError,
  WRANGLER,
  wranglerEnv,
  type Api,
  type Fetch,
  type Runner,
} from "./cloudflare.ts";
import { generateKeys, KEY_NAMES, keysFileExists, readKeys, writeKeysFile } from "./keys.ts";

type Settings = Omit<ResolvedConfig, "state">;

// ---------------------------------------------------------------------------------------------------------
// What the Access application must look like

/** The live application's settings (probe 2026-12-22), kept for new applications. */
export const OAUTH_CONFIGURATION = {
  enabled: true,
  grant: { session_duration: "336h", access_token_lifetime: "15m" },
  dynamic_client_registration: {
    enabled: true,
    allowed_uris: ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"],
    allow_any_on_localhost: true,
    allow_any_on_loopback: true,
  },
} as const;

/** Path-scoped, HttpOnly, SameSite=Lax: the cookie reaches only /mcp and /open/* (probe 2026-12-22). */
export const COOKIE_SETTINGS = {
  http_only_cookie_attribute: true,
  path_cookie_attribute: true,
  same_site_cookie_attribute: "lax",
} as const;

export const POLICY_NAME = "owners";
export const LIFECYCLE_RULE = { id: "expire-staged-uploads", prefix: "up/", days: 1 } as const;

/** The hosts the application guards: the domain, then each `mcp` alias in config order. */
export function accessHosts(s: Pick<Settings, "domain" | "aliases">): string[] {
  return [s.domain, ...Object.entries(s.aliases).filter(([, role]) => role === "mcp").map(([h]) => h)];
}

/** `<host>/mcp` and `<host>/open/*` for the domain, then for each `mcp` alias in config order. */
export function accessDestinations(s: Settings): string[] {
  return accessHosts(s).flatMap((h) => [`${h}/mcp`, `${h}/open/*`]);
}

type Rule = Record<string, unknown>;
export type Policy = {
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
  oauth_configuration?: { enabled?: boolean };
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
export function newAppBody(s: Settings): Record<string, unknown> {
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
  return (p?.include ?? []).filter(isEmailRule).map((r) => String((r["email"] as { email: string }).email).trim().toLowerCase());
}

function publicUris(app: AccessApp): string[] {
  if (Array.isArray(app.destinations)) {
    return app.destinations.filter((d) => (d.type ?? "public") === "public" && typeof d.uri === "string").map((d) => d.uri as string);
  }
  return Array.isArray(app.self_hosted_domains) ? [...app.self_hosted_domains] : [];
}

/**
 * The kartka hosts (domain, mcp aliases) that an application's public destinations name. A destination is
 * `host[/path]`; only an exact host counts. A wildcard host is not expanded: what this finds is either refused (a
 * second application) or adopted, and adoption rewrites the destinations, so it must never catch a broader app.
 */
export function coveredHosts(app: AccessApp, s: Pick<Settings, "domain" | "aliases">): string[] {
  const hosts = new Set(publicUris(app).map((uri) => (uri.split("/")[0] ?? "").toLowerCase()));
  return accessHosts(s).filter((h) => hosts.has(h));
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
export function widerAccess(app: AccessApp, owners: Policy | undefined): string[] {
  const out: string[] = [];
  for (const r of (owners?.include ?? []).filter((r) => !isEmailRule(r))) {
    out.push(`policy "${POLICY_NAME}" also admits ${ruleText(r)}`);
  }
  for (const p of app.policies ?? []) {
    if (p.name === POLICY_NAME || p.decision === "deny") continue;
    const rules = p.include === undefined ? "(rules not in the reply; see the dashboard)" : p.include.map(ruleText).join(", ") || "nothing";
    out.push(`policy "${p.name ?? p.id ?? "?"}" (${p.decision ?? "?"}) admits ${rules}`);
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

export type AppDiff = {
  /** Destinations to add and to remove; the application then has exactly `accessDestinations`. */
  addDest: string[];
  removeDest: string[];
  /** Cookie settings that are not yet as COOKIE_SETTINGS says, as "name: from -> to". */
  cookies: string[];
  /** Managed OAuth is off or missing and gets OAUTH_CONFIGURATION. */
  oauth: boolean;
  /**
   * Owners policy: emails to add and remove; `missing` when the application has no policy named "owners";
   * `reusable` when it is an account-level policy (changed on its own, and other applications share it: `appCount`).
   */
  owners: { add: string[]; remove: string[]; missing: boolean; reusable: boolean; appCount: number | null };
  /** Who else Access admits (widerAccess): shown, never changed. */
  wider: string[];
};

/**
 * `owners`: the owners policy as provision read it; for a reusable policy that is the policy's own GET, which has
 * its rules for certain. Defaults to the application's entry.
 */
export function diffApp(app: AccessApp, s: Settings, owners?: Policy): AppDiff {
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
    owners: {
      add: s.owners.filter((e) => !current.includes(e)),
      remove: current.filter((e) => !s.owners.includes(e)),
      missing: policy === undefined,
      reusable: policy?.reusable === true,
      appCount: typeof policy?.["app_count"] === "number" ? policy["app_count"] : null,
    },
    wider: widerAccess(app, policy),
  };
}

export function ownersDiffer(d: AppDiff): boolean {
  return d.owners.missing || d.owners.add.length > 0 || d.owners.remove.length > 0;
}

/** Whether the application itself needs a PUT. A reusable owners policy is changed on its own (reusableOwnersBody). */
export function appDiffers(d: AppDiff): boolean {
  return (
    d.addDest.length > 0 ||
    d.removeDest.length > 0 ||
    d.cookies.length > 0 ||
    d.oauth ||
    (ownersDiffer(d) && !d.owners.reusable)
  );
}

/** The changes that need the owner's yes on a terminal (Q96): the owners policy, and any destination that loses Access. */
export function needsConsent(d: AppDiff): string[] {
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
 * policies) sent back as it is, with the destinations, cookie settings and, only when `changeOwners`, the owners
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
  if (app.oauth_configuration?.enabled !== true) body["oauth_configuration"] = OAUTH_CONFIGURATION;
  const policies = app.policies ?? [];
  // A reusable policy goes back as a reference; an application's own policy goes back whole, with its id, so it is
  // changed in place rather than made anew.
  const isReusable = (p: Policy): boolean => p.reusable === true || (p.id !== undefined && reusableIds.has(p.id));
  const sent = policies.map((p) => (isReusable(p) ? { id: p.id, precedence: p.precedence } : without(p, POLICY_READ_ONLY)));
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

export type ProvisionOptions = { dryRun: boolean; appId?: string };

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
export function provisionStatePath(env: NodeJS.ProcessEnv): string {
  return env["KARTKA_STATE"] ? resolve(REPO_ROOT, env["KARTKA_STATE"]) : resolve(REPO_ROOT, STATE_FILE);
}

async function readState(path: string): Promise<KartkaState | null> {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, "utf8"));
  } catch (e) {
    throw new UserError(`${path}: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    return parseState(raw, path);
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e));
  }
}

async function writeState(path: string, state: KartkaState): Promise<void> {
  parseState(state, "the new state");
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`);
  await rename(tmp, path);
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
  type LifecycleRule = { id?: string; conditions?: { prefix?: string }; deleteObjectsTransition?: { condition?: { maxAge?: number } } };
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
  if (r.code !== 0) throw new UserError(`wrangler ${args.slice(0, 4).join(" ")} failed:\n${tail(`${r.stdout}\n${r.stderr}`)}`);
}

/** Runs provision; returns the exit code. Refusals throw UserError. */
export async function provision(opts: ProvisionOptions, deps: ProvisionDeps): Promise<number> {
  const log = deps.log;
  const cfgPath = configPath(deps.env);
  if (basename(cfgPath) === EXAMPLE_FILE) {
    throw new UserError(`${EXAMPLE_FILE} is in use: copy it to kartka.config.json and put in your domain and owners`);
  }
  const statePath = provisionStatePath(deps.env);
  if (basename(statePath) === STATE_EXAMPLE_FILE) throw new UserError(`${STATE_EXAMPLE_FILE} is the tracked example; provision never writes it`);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(cfgPath, "utf8"));
  } catch (e) {
    throw new UserError(`${cfgPath}: ${e instanceof Error ? e.message : String(e)}`);
  }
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

  // --- Read everything ---------------------------------------------------------------------------------------
  const envAccount = deps.env["CLOUDFLARE_ACCOUNT_ID"]?.trim() || null;
  if (envAccount !== null && !ACCOUNT_RE.test(envAccount)) throw new UserError("CLOUDFLARE_ACCOUNT_ID must be 32 lower-case hex characters");
  if (envAccount && state && state.accountId !== envAccount) {
    throw new UserError(`${statePath} is for account ${state.accountId}, CLOUDFLARE_ACCOUNT_ID is ${envAccount}`);
  }
  const zone = await findZone(api, s.domain, envAccount ?? state?.accountId ?? null);
  const accountId = envAccount ?? state?.accountId ?? zone.account?.id ?? "";
  if (!ACCOUNT_RE.test(accountId)) throw new UserError("could not tell the account: set CLOUDFLARE_ACCOUNT_ID");

  const org = await api.get<{ auth_domain?: string }>(`/accounts/${accountId}/access/organizations`);
  const teamDomain = org.auth_domain?.toLowerCase() ?? "";
  if (!TEAM_DOMAIN_RE.test(teamDomain)) {
    throw new UserError(`the account's Zero Trust team domain is ${JSON.stringify(org.auth_domain ?? null)}; set up Zero Trust first`);
  }

  const appId = opts.appId ?? state?.access.appId ?? null;
  let app: AccessApp | null = null;
  if (appId !== null) {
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
    if (app.type !== "self_hosted") throw new UserError(`Access application ${appId} is of type ${String(app.type)}, not self_hosted`);
    if (!AUD_RE.test(app.aud)) throw new UserError(`Access application ${appId} has no usable AUD`);
    if (state === null && coveredHosts(app, s).length === 0) {
      // Adoption rewrites the destinations: an application that guards none of kartka's hosts is someone else's,
      // and its own hosts would lose Access.
      throw new UserError(
        `Access application ${appId} ("${app.name ?? ""}") covers none of ${accessHosts(s).join(", ")} ` +
          `(it has ${publicUris(app).join(", ") || "no public destination"}). --app-id adopts only this deployment's ` +
          `application; check the id.`,
      );
    }
  } else {
    // No id: a lost or moved state file. An application that already guards one of kartka's hosts is this
    // deployment's (or in the way); a second one would get a new AUD and lock the owner out of MCP. Listing is only
    // for this refusal: an application is never adopted by its domain.
    const clash = (await listApps(api, accountId)).filter((a) => coveredHosts(a, s).length > 0);
    if (clash.length > 0) {
      throw new UserError(
        clash
          .map((a) => `Access application ${a.id} ("${a.name ?? ""}") already covers ${coveredHosts(a, s).join(", ")}.`)
          .join("\n") +
          `\nIf it is this deployment's, adopt it with --app-id <its id> so its AUD stays; otherwise take those hosts ` +
          `out of it first. Provision never makes a second application for the same host.`,
      );
    }
  }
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

  // --- Plan --------------------------------------------------------------------------------------------------
  log(`provision: ${s.domain} (Worker ${s.worker}, account ${accountId})`);
  log(`  zone      ${zone.name}${state && state.zone !== zone.name ? ` (state said ${state.zone})` : ""}`);
  log(`  team      ${teamDomain}`);
  if (!app) {
    log(`  access    create self-hosted application "${s.worker}-mcp" for ${accessDestinations(s).join(", ")}`);
    log(`            Managed OAuth with DCR, path-scoped HttpOnly SameSite=Lax cookies, policy "${POLICY_NAME}": ${s.owners.join(", ")}`);
  } else if (diff && appDiffers(diff)) {
    log(`  access    update application ${app.id} ("${app.name ?? ""}"); the AUD stays`);
    for (const d of diff.addDest) log(`            + destination ${d}`);
    for (const d of diff.removeDest) log(`            - destination ${d} (Access no longer guards it)`);
    for (const c of diff.cookies) log(`            ~ ${c}`);
    if (diff.oauth) log("            ~ Managed OAuth with DCR turned on");
  } else {
    log(`  access    application ${app.id} is up to date`);
  }
  if (diff && ownersDiffer(diff)) {
    const where = diff.owners.reusable
      ? `the reusable "${POLICY_NAME}" policy (used by ${diff.owners.appCount ?? "?"} application(s); all of them change)`
      : `the "${POLICY_NAME}" policy`;
    log(`  owners    ${where} differs from kartka.config.json:`);
    if (diff.owners.missing) log(`            (the application has no policy named "${POLICY_NAME}"; one would be added)`);
    for (const e of diff.owners.add) log(`            + ${e}`);
    for (const e of diff.owners.remove) log(`            - ${e}`);
    const kept = (owners?.include ?? []).filter((r) => !isEmailRule(r));
    for (const r of kept) log(`            = ${ruleText(r)} (not an email; kept)`);
  }
  for (const w of diff?.wider ?? []) log(`  WARNING   ${w}: Access admits more than "owners", and anyone it admits can use every MCP tool`);
  log(keysExist ? `  keys      adopt ${s.secretsFile}` : `  keys      generate K_LINK, K_CONTENT, K_VIEW, K_IMAGE into ${s.secretsFile} (mode 600)`);
  if (!bucket.exists) log(`  r2        create bucket ${s.r2Bucket}${s.r2Location ? ` (location ${s.r2Location})` : ""}`);
  else log(`  r2        bucket ${s.r2Bucket} exists`);
  if (bucket.rule === "missing") log(`  r2        add lifecycle rule ${LIFECYCLE_RULE.id}: ${LIFECYCLE_RULE.prefix} expires after ${LIFECYCLE_RULE.days} day`);
  else if (bucket.rule === "different") log(`  r2        WARNING: rule ${LIFECYCLE_RULE.id} exists with other settings; left as it is`);
  log(`  configure write the generated files from the new state`);
  if (opts.dryRun) {
    log("dry run: nothing changed");
    return 0;
  }

  // --- Consent (Q96), still before the first change ------------------------------------------------------------
  const consent = diff ? needsConsent(diff) : [];
  if (consent.length > 0) {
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

  // --- Apply -------------------------------------------------------------------------------------------------
  let access: KartkaState["access"];
  if (!app) {
    const made = await api.post<AccessApp>(`/accounts/${accountId}/access/apps`, newAppBody(s));
    if (!APP_ID_RE.test(made.id) || !AUD_RE.test(made.aud)) throw new UserError("the new Access application came back without an id or AUD");
    access = { appId: made.id, teamDomain, aud: made.aud };
    log(`access: created application ${made.id}`);
  } else {
    // Every difference that needs a yes got one above, so any difference left means one PUT.
    const reusableIds = new Set(diff?.owners.reusable && owners?.id ? [owners.id] : []);
    if (diff && appDiffers(diff)) {
      const body = updatedAppBody(app, s, ownersDiffer(diff) && !diff.owners.reusable, reusableIds);
      const updated = await api.put<AccessApp>(`/accounts/${accountId}/access/apps/${app.id}`, body);
      if (updated.aud !== app.aud) throw new UserError(`the AUD of application ${app.id} changed on update; check the dashboard`);
      log(`access: updated application ${app.id}`);
    }
    access = { appId: app.id, teamDomain, aud: app.aud };
  }
  // Now, before anything else can fail: a lost id would make the next run create a second application.
  const next: KartkaState = { accountId, zone: zone.name, access };
  if (JSON.stringify(next) !== JSON.stringify(state)) {
    await writeState(statePath, next);
    log(`state: wrote ${statePath}`);
  }
  // After the state: the reusable policy's own update is the step most likely to fail (account-level, shared).
  if (diff && ownersDiffer(diff) && diff.owners.reusable && owners?.id) {
    await api.put(`/accounts/${accountId}/access/policies/${owners.id}`, reusableOwnersBody(owners, s.owners));
    log(`access: updated reusable policy ${owners.id} ("${POLICY_NAME}")`);
  }

  if (!keysExist) {
    await writeKeysFile(s.secretsFile, generateKeys());
    log(`keys: wrote ${s.secretsFile} (mode 600)`);
    log(
      `REMINDER: copy ${s.secretsFile} into your password manager now. It is the only copy of the keys; losing it ` +
        `means new keys, which revoke every link.`,
    );
  }

  if (!bucket.exists) {
    await wrangler(deps, ["r2", "bucket", "create", s.r2Bucket, ...(s.r2Location ? ["--location", s.r2Location] : [])], token, accountId);
    log(`r2: created bucket ${s.r2Bucket}`);
  }
  if (bucket.rule === "missing") {
    await wrangler(
      deps,
      ["r2", "bucket", "lifecycle", "add", s.r2Bucket, LIFECYCLE_RULE.id, LIFECYCLE_RULE.prefix, "--expire-days", String(LIFECYCLE_RULE.days), "--force"],
      token,
      accountId,
    );
    log(`r2: added lifecycle rule ${LIFECYCLE_RULE.id}`);
  }

  const { changed } = await deps.configure({ path: cfgPath, state: statePath, env: deps.env });
  log(`configure: ${changed.length === 0 ? "nothing changed" : `wrote ${changed.length} file(s)`}`);
  log("provision: done. Next: pnpm release");
  return 0;
}

const USAGE = `usage: pnpm provision [--dry-run] [--app-id <uuid>]
  --dry-run        read everything and print the plan; change nothing
  --app-id <uuid>  adopt this existing Access application (once, for a deployment made before provision existed)
Needs CLOUDFLARE_API_TOKEN, and CLOUDFLARE_ACCOUNT_ID unless kartka.state.json has the account.`;

export function parseArgs(argv: readonly string[]): ProvisionOptions | "help" {
  const opts: ProvisionOptions = { dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--help" || a === "-h") return "help";
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--app-id") opts.appId = argv[++i] ?? "";
    else if (a.startsWith("--app-id=")) opts.appId = a.slice("--app-id=".length);
    else throw new UserError(`unknown argument ${a}\n${USAGE}`);
  }
  return opts;
}

if (import.meta.main) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts === "help") {
      console.log(USAGE);
    } else {
      process.exitCode = await provision(opts, {
        fetch,
        run: spawnRunner,
        env: process.env,
        isTTY: process.stdin.isTTY === true && process.stdout.isTTY === true,
        ask: askTerminal,
        log: (line) => console.log(line),
        configure: runConfigure,
      });
    }
  } catch (e) {
    // A refusal says what to fix; a stack trace would only bury it.
    console.error(`provision: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
