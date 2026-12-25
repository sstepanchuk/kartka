// A fake Cloudflare API, wrangler and set of hosts for the provision and release tests. Nothing here reaches the
// network: every URL the scripts fetch must be answered by a handler, or the test fails on the unknown call.
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Fetch } from "../cloudflare.ts";
import type { Runner, RunResult } from "../lib/run.ts";

export const TOKEN = "test-token-0123456789abcdef";
export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const APP_ID = "12345678-9abc-def0-1234-56789abcdef0";
export const AUD = "ab".repeat(32);
export const TEAM = "team.cloudflareaccess.com";

export type ApiCall = { method: string; path: string; query: URLSearchParams; body: unknown; auth: string | null };
/** A handler's answer: a result (200), or a status with Cloudflare error codes. */
export type Answer = { result: unknown } | { status: number; codes?: number[] };
type Handler = (call: ApiCall) => Answer | undefined;

/** Answers for host URLs (`https://<host>/...`), keyed by "<METHOD> <url>". A thrown value is a network error. */
type HostHandler = (method: string, url: string, init: RequestInit | undefined) => Response | undefined;

export function fakeFetch(
  api: Handler,
  hosts: HostHandler = () => undefined,
): { fetch: Fetch; calls: ApiCall[]; hostCalls: string[] } {
  const calls: ApiCall[] = [];
  const hostCalls: string[] = [];
  const fetch: Fetch = async (url, init) => {
    const u = new URL(url);
    const method = init?.method ?? "GET";
    if (u.origin === "https://api.cloudflare.com") {
      const path = u.pathname.replace(/^\/client\/v4/, "");
      const headers = new Headers(init?.headers);
      const call: ApiCall = {
        method,
        path,
        query: u.searchParams,
        body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
        auth: headers.get("authorization"),
      };
      calls.push(call);
      const answer = api(call);
      if (answer === undefined) throw new Error(`unexpected API call ${method} ${path}?${u.searchParams.toString()}`);
      if ("result" in answer) return Response.json({ success: true, errors: [], messages: [], result: answer.result });
      return Response.json(
        {
          success: false,
          errors: (answer.codes ?? []).map((code) => ({ code, message: `error ${code}` })),
          result: null,
        },
        { status: answer.status },
      );
    }
    hostCalls.push(`${method} ${url}`);
    const res = hosts(method, url, init);
    if (res === undefined) throw new Error(`unexpected host call ${method} ${url}`);
    return res;
  };
  return { fetch, calls, hostCalls };
}

export type RunCall = { cmd: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; inherit: boolean };

export function fakeRunner(answer: (call: RunCall) => Partial<RunResult> | void = () => {}): {
  run: Runner;
  runs: RunCall[];
} {
  const runs: RunCall[] = [];
  const run: Runner = async (cmd, args, opts) => {
    const call: RunCall = { cmd, args: [...args], cwd: opts.cwd, env: opts.env, inherit: opts.inherit === true };
    runs.push(call);
    const r = answer(call) ?? {};
    return { code: r.code ?? 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { run, runs };
}

/** A temp directory with kartka.config.json (and optionally a state file); paths are absolute. */
export async function tempDeployment(
  config: Record<string, unknown>,
  state?: Record<string, unknown>,
): Promise<{ dir: string; config: string; state: string; keys: string; env: NodeJS.ProcessEnv }> {
  const dir = await mkdtemp(join(tmpdir(), "kartka-test-"));
  const keys = join(dir, "secrets", "keys.json");
  const configFile = join(dir, "kartka.config.json");
  const stateFile = join(dir, "kartka.state.json");
  await writeFile(configFile, JSON.stringify({ secretsFile: keys, ...config }));
  if (state) await writeFile(stateFile, JSON.stringify(state));
  return {
    dir,
    config: configFile,
    state: stateFile,
    keys,
    env: {
      KARTKA_CONFIG: configFile,
      KARTKA_STATE: stateFile,
      CLOUDFLARE_API_TOKEN: TOKEN,
      PATH: process.env["PATH"] ?? "",
    },
  };
}

export function provisionedState(zone = "example.net"): Record<string, unknown> {
  return { accountId: ACCOUNT, zone, access: { appId: APP_ID, teamDomain: TEAM, aud: AUD } };
}
