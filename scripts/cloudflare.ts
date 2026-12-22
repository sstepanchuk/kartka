// What `pnpm provision` and `pnpm release` share (decisions Q90, Q91, Q95): a small Cloudflare API client, the
// wrangler runner and the yes/no prompt. Everything that reaches outside the process is a parameter, so the tests
// run both scripts against a fake API and a fake wrangler and never touch an account.
//
// The token comes from $CLOUDFLARE_API_TOKEN and goes only into the Authorization header and wrangler's environment;
// no message here ever includes it.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { resolve } from "node:path";
import { REPO_ROOT } from "./configure.ts";

export const API_BASE = "https://api.cloudflare.com/client/v4";

/**
 * The token permissions both scripts need, as the dashboard's "Create Custom Token" names them. Printed when the
 * token is missing or the API refuses it, and listed in docs/DEV.md.
 */
export const TOKEN_PERMISSIONS = [
  "Account / Access: Apps and Policies / Edit        (provision: the Access application and its owners policy)",
  "Account / Access: Organizations, Identity Providers, and Groups / Read   (provision: the team domain)",
  "Account / Workers Scripts / Edit                  (provision: secret names; release: custom domains, deploy)",
  "Account / Workers R2 Storage / Edit               (provision: the bucket and its lifecycle rule)",
  "Account / Account Settings / Read                 (wrangler)",
  "Zone / Zone / Read                                (provision: find the zone; release: custom domains)",
  "Zone / Workers Routes / Edit                      (release: custom domains)",
  "Zone / DNS / Edit                                 (release: the DNS records custom domains create)",
] as const;

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** A refusal or failure the person can act on: the scripts print its message alone, without a stack. */
export class UserError extends Error {
  override name = "UserError";
}

/** A Cloudflare API reply that was not a success. `codes` are the API's own error codes (10007 and the like). */
export class ApiError extends Error {
  override name = "ApiError";
  readonly status: number;
  readonly codes: number[];
  constructor(message: string, status: number, codes: number[]) {
    super(message);
    this.status = status;
    this.codes = codes;
  }
}

type Envelope = { success?: unknown; result?: unknown; errors?: unknown };

function errorsOf(body: Envelope | null): { codes: number[]; text: string } {
  const list = Array.isArray(body?.errors) ? body.errors : [];
  const codes: number[] = [];
  const parts: string[] = [];
  for (const e of list) {
    if (typeof e !== "object" || e === null) continue;
    const { code, message } = e as { code?: unknown; message?: unknown };
    if (typeof code === "number") codes.push(code);
    parts.push(`${typeof code === "number" ? `${code} ` : ""}${typeof message === "string" ? message : ""}`.trim());
  }
  return { codes, text: parts.join("; ") };
}

export type Api = {
  get<T>(path: string, query?: Record<string, string>): Promise<T>;
  post<T>(path: string, body: unknown): Promise<T>;
  put<T>(path: string, body: unknown): Promise<T>;
};

/** The v4 API with a bearer token. Every method returns `result` or throws ApiError with the API's codes. */
export function createApi(token: string, fetchFn: Fetch = fetch): Api {
  async function call<T>(method: string, path: string, query?: Record<string, string>, body?: unknown): Promise<T> {
    const qs = query ? `?${new URLSearchParams(query).toString()}` : "";
    const init: RequestInit = {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      signal: AbortSignal.timeout(30_000),
    };
    if (body !== undefined) init.body = JSON.stringify(body);
    const res = await fetchFn(`${API_BASE}${path}${qs}`, init);
    let parsed: Envelope | null = null;
    try {
      parsed = (await res.json()) as Envelope;
    } catch {
      // A non-JSON error page; the status says enough.
    }
    if (res.ok && parsed?.success === true) return parsed.result as T;
    const { codes, text } = errorsOf(parsed);
    const hint = res.status === 401 || res.status === 403 ? " (check the token's permissions: docs/DEV.md 4)" : "";
    throw new ApiError(`${method} ${path}: HTTP ${res.status}${text ? `: ${text}` : ""}${hint}`, res.status, codes);
  }
  return {
    get: (path, query) => call("GET", path, query),
    post: (path, body) => call("POST", path, undefined, body),
    put: (path, body) => call("PUT", path, undefined, body),
  };
}

/** The pinned wrangler of apps/core (not whatever is on PATH). */
export const WRANGLER = resolve(REPO_ROOT, "apps/core/node_modules/.bin/wrangler");
export const CORE_DIR = resolve(REPO_ROOT, "apps/core");

export type RunResult = { code: number; stdout: string; stderr: string };
/**
 * Runs a command. `inherit`: the person sees its output and may answer its prompts (deploy, build); otherwise the
 * output is captured and stdin is closed, so a command never waits on a question nobody sees.
 */
export type Runner = (
  cmd: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; inherit?: boolean },
) => Promise<RunResult>;

export const spawnRunner: Runner = (cmd, args, opts) =>
  new Promise((done, fail) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", fail);
    child.on("close", (code, signal) => done({ code: code ?? (signal === null ? 1 : 128), stdout, stderr }));
  });

/** Names of secrets that wrangler would read from the environment over the secrets file; never passed on. */
const KEY_ENV_RE = /^K_[A-Z]+$/;

/**
 * The environment for wrangler: the account and token, without any K_* variable (wrangler lets the process
 * environment override the secrets file) and without KARTKA_ALLOW_EXAMPLE (the build hook must refuse fake values).
 */
export function wranglerEnv(env: NodeJS.ProcessEnv, token: string, accountId: string): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (!KEY_ENV_RE.test(k) && k !== "KARTKA_ALLOW_EXAMPLE") out[k] = v;
  out["CLOUDFLARE_API_TOKEN"] = token;
  out["CLOUDFLARE_ACCOUNT_ID"] = accountId;
  return out;
}

/** The last lines of a captured output, for an error message. */
export function tail(text: string, lines = 8): string {
  return text.trim().split("\n").slice(-lines).join("\n");
}

/** Asks a question on the terminal; the answer is trimmed. */
export async function askTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Only "y" or "yes" is a yes (Q96: the default is no). */
export function isYes(answer: string): boolean {
  return /^(y|yes)$/i.test(answer.trim());
}

/** The token from the environment, or a UserError that lists the permissions it needs. */
export function tokenFrom(env: NodeJS.ProcessEnv): string {
  const token = env["CLOUDFLARE_API_TOKEN"]?.trim() ?? "";
  if (token === "" || /\s/.test(token)) {
    throw new UserError(
      `set CLOUDFLARE_API_TOKEN to an API token with these permissions (docs/DEV.md 4):\n  ${TOKEN_PERMISSIONS.join("\n  ")}`,
    );
  }
  return token;
}
