// `pnpm release [--take-over <worker>] [--detach <host>]` (docs/DEV.md 5; decisions Q90, Q93, Q95, Q97): builds and
// deploys the one Worker for the provisioned deployment, then checks that every host answers as it should.
//
// 1. Refuses the example config or a missing kartka.state.json (`pnpm provision` first), and a keys file that is
//    missing, malformed or readable by others.
// 2. `pnpm build` (configure, then the browser code), with the same config and state.
// 3. Custom domains, checked before anything is deployed (probe 2026-12-22):
//    - A non-interactive `wrangler deploy` takes a custom domain from another Worker silently and at once. A host of
//      `routes` that belongs to another Worker is refused unless `--take-over` names exactly that Worker (the move
//      of a live deployment: the domain belonged to the old shell Worker).
//    - A deploy detaches every custom domain of this Worker missing from `routes`, and its certificate is deleted.
//      Each such host must be named with `--detach` (an alias retired on purpose), or the run refuses.
// 4. `wrangler deploy --secrets-file <temp file>`: the keys go up with the version. The temp file is a 0600 copy of
//    the keys file in a 0700 directory, removed afterwards (also on Ctrl-C, a closed terminal or a kill:
//    removeTempOnExit). No key is ever printed.
// 5. Waits until each host answers over TLS (a new custom domain's certificate takes minutes), then checks: the
//    shell page with the shell CSP; a 404 with the sandbox CSP on the content host; a 401 on /mcp whose challenge
//    names resource_metadata (Access); the same on each alias for its role.
//
// Needs CLOUDFLARE_API_TOKEN (permissions: TOKEN_PERMISSIONS in scripts/cloudflare.ts); the account comes from
// kartka.state.json.

import { rmSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  exampleReason,
  loadConfig,
  REPO_ROOT,
  routes,
  shellHeaders,
  type ResolvedConfig,
} from "./configure.ts";
import {
  CORE_DIR,
  createApi,
  spawnRunner,
  tokenFrom,
  UserError,
  WRANGLER,
  wranglerEnv,
  type Api,
  type Fetch,
  type Runner,
} from "./cloudflare.ts";
import { readKeys } from "./keys.ts";

export type ReleaseOptions = { takeOver: string[]; detach: string[] };

export type ReleaseDeps = {
  /** The Cloudflare API and the checks against the hosts. */
  fetch: Fetch;
  run: Runner;
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Where the temp secrets directory goes. */
  tmpRoot: string;
  /** Told the temp directory while it exists (null after), so a signal handler can remove it. */
  onTempDir?: (dir: string | null) => void;
};

/** How long to wait for a host's TLS (certificates of new custom domains took ~3 minutes, docs/DEV.md 5). */
export const TLS_WAIT_MS = 15 * 60_000;
export const RETRY_MS = 10_000;
/** A check is tried this often, RETRY_MS apart, while the new version spreads over the edge. */
export const CHECK_TRIES = 6;

type WorkerDomain = { hostname: string; service: string };

export type DomainPlan = {
  /** Hosts of `routes` that belong to another Worker, with that Worker. */
  foreign: Map<string, string>;
  /** Custom domains of this Worker that are not in `routes`: the deploy would detach them. */
  detaching: string[];
};

async function workerDomains(api: Api, accountId: string, query: Record<string, string>): Promise<WorkerDomain[]> {
  return api.get<WorkerDomain[]>(`/accounts/${accountId}/workers/domains`, query);
}

export async function planDomains(api: Api, c: ResolvedConfig): Promise<DomainPlan> {
  const accountId = c.state.accountId;
  const hosts = routes(c).map((r) => r.pattern);
  const foreign = new Map<string, string>();
  for (const host of hosts) {
    // The filter is the API's; the exact match is ours, so a near name never counts.
    for (const d of await workerDomains(api, accountId, { hostname: host })) {
      if (d.hostname === host && d.service !== c.worker) foreign.set(host, d.service);
    }
  }
  const mine = await workerDomains(api, accountId, { service: c.worker });
  const detaching = mine.filter((d) => d.service === c.worker && !hosts.includes(d.hostname)).map((d) => d.hostname);
  return { foreign, detaching: [...new Set(detaching)] };
}

/** The refusals of step 3; empty when the deploy may go ahead. */
export function domainProblems(plan: DomainPlan, opts: ReleaseOptions, worker: string): string[] {
  const problems: string[] = [];
  for (const [host, owner] of plan.foreign) {
    if (!opts.takeOver.includes(owner)) {
      problems.push(
        `${host} is a custom domain of Worker ${owner}. The deploy would move it to ${worker} at once; if that is ` +
          `the plan, run again with --take-over ${owner}`,
      );
    }
  }
  const owners = new Set(plan.foreign.values());
  for (const w of opts.takeOver) {
    if (!owners.has(w)) problems.push(`--take-over ${w}: that Worker has none of the hosts`);
  }
  for (const host of plan.detaching) {
    if (!opts.detach.includes(host)) {
      problems.push(
        `${host} is a custom domain of ${worker} but not in kartka.config.json; the deploy would detach it and its ` +
          `certificate is deleted. Put it back in "aliases", or run again with --detach ${host}`,
      );
    }
  }
  for (const host of opts.detach) {
    if (!plan.detaching.includes(host)) problems.push(`--detach ${host}: the deploy would not detach that host`);
  }
  return problems;
}

function withoutKey(env: NodeJS.ProcessEnv, key: string): NodeJS.ProcessEnv {
  const out = { ...env };
  delete out[key];
  return out;
}

async function waitForTls(deps: ReleaseDeps, host: string): Promise<boolean> {
  const deadline = deps.now() + TLS_WAIT_MS;
  for (;;) {
    try {
      const res = await deps.fetch(`https://${host}/`, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(RETRY_MS) });
      await res.body?.cancel();
      return true;
    } catch {
      // No certificate yet, or the name does not resolve yet.
    }
    if (deps.now() >= deadline) return false;
    await deps.sleep(RETRY_MS);
  }
}

type Check = { host: string; name: string; run: () => Promise<string> };

function expect(cond: boolean, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

function sandboxCheck(deps: ReleaseDeps, host: string, what: string): Check {
  return {
    host,
    name: `${host}: ${what}`,
    run: async () => {
      const res = await deps.fetch(`https://${host}/`, { redirect: "manual", signal: AbortSignal.timeout(RETRY_MS) });
      await res.body?.cancel();
      const csp = res.headers.get("content-security-policy") ?? "";
      expect(res.status === 404, `HTTP ${res.status}, want 404`);
      expect(/(^|;\s*)sandbox(\s|;|$)/.test(csp), `CSP ${JSON.stringify(csp)} has no sandbox`);
      expect(res.headers.get("x-content-type-options") === "nosniff", "no nosniff");
      return "404 with the sandbox CSP";
    },
  };
}

function mcpCheck(deps: ReleaseDeps, host: string): Check {
  return {
    host,
    name: `${host}/mcp: Access asks for sign-in`,
    run: async () => {
      const res = await deps.fetch(`https://${host}/mcp`, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
        signal: AbortSignal.timeout(RETRY_MS),
      });
      await res.body?.cancel();
      const challenge = res.headers.get("www-authenticate") ?? "";
      expect(res.status === 401, `HTTP ${res.status}, want 401`);
      expect(challenge.includes("resource_metadata="), "the 401 names no resource_metadata");
      return "401 with resource_metadata";
    },
  };
}

export function checks(deps: ReleaseDeps, c: ResolvedConfig): Check[] {
  const csp = shellHeaders(c.hosts)["Content-Security-Policy"];
  const list: Check[] = [
    {
      host: c.hosts.shell,
      name: `${c.hosts.shell}: shell page`,
      run: async () => {
        const res = await deps.fetch(`https://${c.hosts.shell}/`, { redirect: "manual", signal: AbortSignal.timeout(RETRY_MS) });
        await res.body?.cancel();
        expect(res.status === 200, `HTTP ${res.status}, want 200`);
        expect(res.headers.get("content-security-policy") === csp, "not the shell CSP");
        return "200 with the shell CSP";
      },
    },
    sandboxCheck(deps, c.hosts.content, "content host"),
    mcpCheck(deps, c.hosts.shell),
  ];
  for (const [host, role] of Object.entries(c.aliases)) {
    list.push(role === "mcp" ? mcpCheck(deps, host) : sandboxCheck(deps, host, "images alias"));
  }
  return list;
}

async function runCheck(deps: ReleaseDeps, check: Check): Promise<boolean> {
  let last = "";
  for (let i = 0; i < CHECK_TRIES; i++) {
    try {
      deps.log(`  PASS ${check.name}: ${await check.run()}`);
      return true;
    } catch (e) {
      last = e instanceof Error ? e.message : String(e);
    }
    if (i < CHECK_TRIES - 1) await deps.sleep(RETRY_MS);
  }
  deps.log(`  FAIL ${check.name}: ${last}`);
  return false;
}

/** Runs the release; returns the exit code (1 when a check after the deploy failed). Refusals throw UserError. */
export async function release(opts: ReleaseOptions, deps: ReleaseDeps): Promise<number> {
  const log = deps.log;
  let loaded: Awaited<ReturnType<typeof loadConfig>>;
  try {
    loaded = await loadConfig({ env: deps.env });
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e));
  }
  const { config: c, paths } = loaded;
  const why = exampleReason(c, paths);
  if (why) throw new UserError(`${why}: release deploys only a provisioned deployment (pnpm provision, docs/DEV.md 4)`);
  const keys = await readKeys(c.secretsFile);
  const token = tokenFrom(deps.env);
  const envAccount = deps.env["CLOUDFLARE_ACCOUNT_ID"]?.trim();
  if (envAccount && envAccount !== c.state.accountId) {
    throw new UserError(`CLOUDFLARE_ACCOUNT_ID is ${envAccount}, but ${paths.state} is for account ${c.state.accountId}`);
  }
  const accountId = c.state.accountId;
  const api = createApi(token, deps.fetch);
  // The build and the deploy hook pick these files, not whatever $KARTKA_* the shell happens to hold.
  const files = { KARTKA_CONFIG: paths.config, KARTKA_STATE: paths.state };
  const hosts = routes(c).map((r) => r.pattern);

  log(`release: Worker ${c.worker}, hosts ${hosts.join(", ")}`);
  const built = await deps.run("pnpm", ["build"], {
    cwd: REPO_ROOT,
    env: { ...withoutKey(deps.env, "KARTKA_ALLOW_EXAMPLE"), ...files },
    inherit: true,
  });
  if (built.code !== 0) throw new UserError("pnpm build failed; nothing was deployed");

  const plan = await planDomains(api, c);
  for (const [host, owner] of plan.foreign) log(`  ${host}: custom domain of Worker ${owner}, taken over by this deploy`);
  for (const host of plan.detaching) log(`  ${host}: detached by this deploy`);
  const problems = domainProblems(plan, opts, c.worker);
  if (problems.length > 0) throw new UserError(`${problems.join("\n")}\nNothing was deployed.`);

  const dir = await mkdtemp(join(deps.tmpRoot, "kartka-release-"));
  deps.onTempDir?.(dir);
  let deployed: Awaited<ReturnType<Runner>>;
  try {
    const file = join(dir, "secrets.json");
    await writeFile(file, JSON.stringify(keys), { mode: 0o600, flag: "wx" });
    deployed = await deps.run(WRANGLER, ["deploy", "--secrets-file", file], {
      cwd: CORE_DIR,
      env: { ...wranglerEnv(deps.env, token, accountId), ...files },
      inherit: true,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
    deps.onTempDir?.(null);
  }
  if (deployed.code !== 0) throw new UserError("wrangler deploy failed (its output is above)");

  log("waiting for TLS on every host (a new custom domain's certificate takes a few minutes)");
  const tls = await Promise.all(hosts.map(async (h) => [h, await waitForTls(deps, h)] as const));
  const noTls = tls.filter(([, ok]) => !ok).map(([h]) => h);
  for (const h of noTls) log(`  FAIL ${h}: no TLS answer within ${TLS_WAIT_MS / 60_000} minutes`);

  let passed = 0;
  const list = checks(deps, c).filter((ch) => !noTls.includes(ch.host));
  for (const ch of list) if (await runCheck(deps, ch)) passed++;
  const failed = list.length - passed + noTls.length;
  log(
    `release: ${c.worker} deployed to ${hosts.length} host(s); ${passed} of ${list.length + noTls.length} checks passed` +
      (failed === 0 ? ". Next: node scripts/smoke/smoke.ts" : ""),
  );
  return failed === 0 ? 0 : 1;
}

/** The signals that end a release early, with their numbers (the exit code is 128 + n, as a shell reports it). */
export const CLEANUP_SIGNALS = { SIGINT: 2, SIGTERM: 15, SIGHUP: 1 } as const;

/** What removeTempOnExit needs of `process`, so a test can hand it a fake. */
export type ExitHooks = {
  on(event: "exit", listener: () => void): unknown;
  once(event: NodeJS.Signals, listener: () => void): unknown;
  exit(code: number): void;
};

/**
 * Removes the temp secrets directory on any exit. Node runs neither `finally` blocks nor "exit" listeners when a
 * signal kills it, and SIGHUP (terminal closed, SSH dropped) and SIGTERM (a kill, a CI cancel) do kill it by
 * default. So each of these signals turns into `exit(128 + n)`, whose "exit" listener removes the directory: the keys
 * never stay behind in $TMPDIR as a second copy (Q95). Only SIGKILL can still leave it.
 */
export function removeTempOnExit(proc: ExitHooks, dir: () => string | null): void {
  proc.on("exit", () => {
    const d = dir();
    if (d) rmSync(d, { recursive: true, force: true });
  });
  for (const [signal, n] of Object.entries(CLEANUP_SIGNALS)) {
    proc.once(signal as NodeJS.Signals, () => proc.exit(128 + n));
  }
}

const USAGE = `usage: pnpm release [--take-over <worker>]... [--detach <host>]...
  --take-over <worker>  let this deploy move custom domains that belong to that Worker
  --detach <host>       let this deploy detach a custom domain of this Worker that the config no longer lists
Needs CLOUDFLARE_API_TOKEN; the account, zone and Access values come from kartka.state.json (pnpm provision).`;

export function parseArgs(argv: readonly string[]): ReleaseOptions | "help" {
  const opts: ReleaseOptions = { takeOver: [], detach: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? "";
    if (a === "--help" || a === "-h") return "help";
    const m = /^--(take-over|detach)(?:=(.*))?$/.exec(a);
    if (!m) throw new UserError(`unknown argument ${a}\n${USAGE}`);
    const value = m[2] ?? argv[++i];
    if (!value) throw new UserError(`--${m[1]} needs a value\n${USAGE}`);
    (m[1] === "take-over" ? opts.takeOver : opts.detach).push(value);
  }
  return opts;
}

if (import.meta.main) {
  // The temp secrets directory goes away on any exit, Ctrl-C included (wrangler gets the same signal).
  let temp: string | null = null;
  removeTempOnExit(process, () => temp);
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts === "help") {
      console.log(USAGE);
    } else {
      process.exitCode = await release(opts, {
        fetch,
        run: spawnRunner,
        env: process.env,
        log: (line) => console.log(line),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        now: Date.now,
        tmpRoot: tmpdir(),
        onTempDir: (dir) => {
          temp = dir;
        },
      });
    }
  } catch (e) {
    console.error(`release: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
