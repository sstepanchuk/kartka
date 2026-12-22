// scripts/release.ts (decisions Q93, Q95, Q97) against a fake Cloudflare API, a fake wrangler and fake hosts:
// the refusals before a deploy, the custom-domain checks, the temp secrets file, and the checks after it.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { UserError } from "../../../../scripts/cloudflare.ts";
import { shellHeaders } from "../../../../scripts/configure.ts";
import { KEY_NAMES } from "../../../../scripts/keys.ts";
import {
  CLEANUP_SIGNALS,
  domainProblems,
  parseArgs,
  release,
  removeTempOnExit,
  TLS_WAIT_MS,
  type ExitHooks,
  type ReleaseDeps,
} from "../../../../scripts/release.ts";
import { ACCOUNT, fakeFetch, fakeRunner, provisionedState, tempDeployment, TOKEN, type ApiCall, type RunCall } from "./cf-fake.ts";

const LIVE_SHAPE = {
  domain: "krt.example.net",
  owners: ["owner@example.net"],
  worker: "kartka-core",
  r2Bucket: "kartka",
  opensDataset: "kartka_opens",
  aliases: { "mcp.krt.example.net": "mcp", "img.krt.example.net": "images" },
};
const HOSTS = ["krt.example.net", "u.krt.example.net", "mcp.krt.example.net", "img.krt.example.net"];
const KEYS = Object.fromEntries(KEY_NAMES.map((k) => [k, `${k}-${"s".repeat(40)}`]));

type Domains = Record<string, string>;

function cfApi(domains: Domains): (call: ApiCall) => { result: unknown } | undefined {
  return (call) => {
    if (call.method === "GET" && call.path === `/accounts/${ACCOUNT}/workers/domains`) {
      const host = call.query.get("hostname");
      const service = call.query.get("service");
      const all = Object.entries(domains).map(([hostname, svc]) => ({ hostname, service: svc, id: hostname }));
      return { result: all.filter((d) => (host === null || d.hostname === host) && (service === null || d.service === service)) };
    }
    return undefined;
  };
}

const sandbox = { "Content-Security-Policy": "sandbox; default-src 'none'", "X-Content-Type-Options": "nosniff" };

/** The hosts as the new Worker answers them; `broken` lists hosts whose reply is wrong. */
function goodHosts(broken: string[] = [], tlsFailures = 0): (m: string, url: string) => Response | undefined {
  let failures = tlsFailures;
  return (method, url) => {
    const u = new URL(url);
    if (method === "HEAD" && u.pathname === "/") {
      if (failures > 0) {
        failures--;
        throw new TypeError("fetch failed");
      }
      return new Response(null, { status: 200 });
    }
    const bad = broken.includes(u.hostname);
    if (u.pathname === "/mcp" && method === "POST") {
      return new Response(null, {
        status: bad ? 200 : 401,
        headers: { "WWW-Authenticate": `Bearer resource_metadata="https://${u.hostname}/.well-known/cloudflare-access-protected-resource/mcp"` },
      });
    }
    if (u.hostname === "krt.example.net" && u.pathname === "/") {
      return new Response("<!doctype html>", { status: 200, headers: shellHeaders({ shell: "krt.example.net", content: "u.krt.example.net" }) });
    }
    if (u.pathname === "/") return new Response(null, { status: 404, headers: bad ? {} : sandbox });
    return undefined;
  };
}

async function setup(opts: { domains?: Domains; keysMode?: number; noKeys?: boolean; config?: Record<string, unknown> } = {}) {
  const t = await tempDeployment(opts.config ?? LIVE_SHAPE, provisionedState());
  if (!opts.noKeys) {
    await mkdir(dirname(t.keys), { recursive: true });
    await writeFile(t.keys, JSON.stringify(KEYS), { mode: opts.keysMode ?? 0o600 });
  }
  const tmpRoot = await mkdtemp(join(tmpdir(), "kartka-release-root-"));
  return { t, tmpRoot, domains: opts.domains ?? Object.fromEntries(HOSTS.map((h) => [h, "kartka-core"])) };
}

function makeDeps(
  s: Awaited<ReturnType<typeof setup>>,
  over: { hosts?: (m: string, u: string) => Response | undefined; run?: (c: RunCall) => { code?: number } | void; env?: NodeJS.ProcessEnv } = {},
) {
  let clock = 0;
  const seen: { file: string; mode: number; text: string }[] = [];
  const r = fakeRunner((call) => {
    const at = call.args.indexOf("--secrets-file");
    if (at >= 0) {
      const file = call.args[at + 1] ?? "";
      seen.push({ file, mode: statSync(file).mode & 0o777, text: readFileSync(file, "utf8") });
    }
    return over.run?.(call);
  });
  const f = fakeFetch(cfApi(s.domains), over.hosts ?? goodHosts());
  const lines: string[] = [];
  const temps: (string | null)[] = [];
  const deps: ReleaseDeps = {
    fetch: f.fetch,
    run: r.run,
    env: over.env ?? { ...s.t.env, KARTKA_ALLOW_EXAMPLE: "1", K_LINK: "from-env-must-not-pass" },
    log: (l) => lines.push(l),
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    tmpRoot: s.tmpRoot,
    onTempDir: (d) => temps.push(d),
  };
  return { deps, runs: r.runs, calls: f.calls, seen, lines, temps, out: () => lines.join("\n") };
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(UserError);
    return (e as Error).message;
  }
  throw new Error("expected a refusal");
}

const deployed = (runs: RunCall[]): RunCall[] => runs.filter((r) => r.args[0] === "deploy");

describe("refusals before the deploy", () => {
  it("refuses the example config and a missing state", async () => {
    const s = await setup();
    const { deps, runs } = makeDeps(s, { env: { ...s.t.env, KARTKA_CONFIG: "kartka.config.example.json", KARTKA_STATE: undefined } });
    expect(await refusal(release({ takeOver: [], detach: [] }, deps))).toContain("kartka.config.example.json is in use");
    const noState = makeDeps(s, { env: { ...s.t.env, KARTKA_STATE: "kartka.state.example.json" } });
    expect(await refusal(release({ takeOver: [], detach: [] }, noState.deps))).toContain("run `pnpm provision`");
    expect(runs).toEqual([]);
  });

  it("refuses without the keys file, or with one others can read", async () => {
    const none = await setup({ noKeys: true });
    expect(await refusal(release({ takeOver: [], detach: [] }, makeDeps(none).deps))).toContain("pnpm provision");
    const open = await setup({ keysMode: 0o644 });
    expect(await refusal(release({ takeOver: [], detach: [] }, makeDeps(open).deps))).toContain("chmod 600");
  });

  it("refuses an account that is not the state's", async () => {
    const s = await setup();
    const { deps } = makeDeps(s, { env: { ...s.t.env, CLOUDFLARE_ACCOUNT_ID: "f".repeat(32) } });
    expect(await refusal(release({ takeOver: [], detach: [] }, deps))).toContain("is for account");
  });

  it("stops when the build fails", async () => {
    const s = await setup();
    const { deps, runs } = makeDeps(s, { run: (c) => (c.cmd === "pnpm" ? { code: 1 } : undefined) });
    expect(await refusal(release({ takeOver: [], detach: [] }, deps))).toContain("pnpm build failed");
    expect(deployed(runs)).toEqual([]);
  });
});

describe("custom domains", () => {
  it("refuses a host of another Worker unless --take-over names exactly that Worker", async () => {
    const s = await setup({
      domains: { "krt.example.net": "kartka-shell", "u.krt.example.net": "kartka-core", "mcp.krt.example.net": "kartka-core", "img.krt.example.net": "kartka-core" },
    });
    const a = makeDeps(s);
    const msg = await refusal(release({ takeOver: [], detach: [] }, a.deps));
    expect(msg).toContain("krt.example.net is a custom domain of Worker kartka-shell");
    expect(msg).toContain("--take-over kartka-shell");
    expect(deployed(a.runs)).toEqual([]);

    const b = makeDeps(s);
    expect(await refusal(release({ takeOver: ["kartka-other"], detach: [] }, b.deps))).toContain("--take-over kartka-other: that Worker has none");
    expect(deployed(b.runs)).toEqual([]);

    const c = makeDeps(s);
    expect(await release({ takeOver: ["kartka-shell"], detach: [] }, c.deps)).toBe(0);
    expect(deployed(c.runs)).toHaveLength(1);
    expect(c.out()).toContain("krt.example.net: custom domain of Worker kartka-shell, taken over");
  });

  it("matches hostnames exactly", async () => {
    const plan = { foreign: new Map<string, string>(), detaching: [] };
    expect(domainProblems(plan, { takeOver: [], detach: [] }, "kartka")).toEqual([]);
    const s = await setup({ domains: { "x.krt.example.net": "other", ...Object.fromEntries(HOSTS.map((h) => [h, "kartka-core"])) } });
    // The fake API filters by hostname too; the near name never comes back as a foreign owner.
    expect(await release({ takeOver: [], detach: [] }, makeDeps(s).deps)).toBe(0);
  });

  it("refuses to detach a custom domain the config dropped unless --detach names it", async () => {
    const config = { ...LIVE_SHAPE, aliases: { "mcp.krt.example.net": "mcp" } };
    const s = await setup({ config });
    const a = makeDeps(s);
    const msg = await refusal(release({ takeOver: [], detach: [] }, a.deps));
    expect(msg).toContain("img.krt.example.net is a custom domain of kartka-core but not in kartka.config.json");
    expect(deployed(a.runs)).toEqual([]);
    const b = makeDeps(s);
    expect(await refusal(release({ takeOver: [], detach: ["mcp.krt.example.net"] }, b.deps))).toContain("would not detach that host");
    const c = makeDeps(s);
    expect(await release({ takeOver: [], detach: ["img.krt.example.net"] }, c.deps)).toBe(0);
    expect(c.out()).toContain("img.krt.example.net: detached by this deploy");
  });
});

describe("the deploy", () => {
  it("deploys with a 0600 temp copy of the keys, removed afterwards, and never prints a key", async () => {
    const s = await setup();
    const { deps, runs, seen, temps, out } = makeDeps(s);
    expect(await release({ takeOver: [], detach: [] }, deps)).toBe(0);

    const build = runs.find((r) => r.cmd === "pnpm");
    expect(build?.args).toEqual(["build"]);
    expect(build?.env["KARTKA_ALLOW_EXAMPLE"]).toBeUndefined();
    expect(build?.env["KARTKA_CONFIG"]).toBe(s.t.config);

    const [deploy] = deployed(runs);
    expect(deploy?.cmd).toMatch(/apps\/core\/node_modules\/\.bin\/wrangler$/);
    expect(deploy?.cwd).toMatch(/apps\/core$/);
    expect(deploy?.inherit).toBe(true);
    expect(deploy?.env["CLOUDFLARE_API_TOKEN"]).toBe(TOKEN);
    expect(deploy?.env["CLOUDFLARE_ACCOUNT_ID"]).toBe(ACCOUNT);
    expect(deploy?.env["KARTKA_STATE"]).toBe(s.t.state);
    // wrangler lets the environment override the secrets file; no K_* and no example opt-in reach it.
    expect(deploy?.env["K_LINK"]).toBeUndefined();
    expect(deploy?.env["KARTKA_ALLOW_EXAMPLE"]).toBeUndefined();

    expect(seen).toHaveLength(1);
    expect(seen[0]?.mode).toBe(0o600);
    expect(JSON.parse(seen[0]?.text ?? "")).toEqual(KEYS);
    expect(seen[0]?.file.startsWith(s.tmpRoot)).toBe(true);
    expect(existsSync(seen[0]?.file ?? "")).toBe(false);
    expect(existsSync(dirname(seen[0]?.file ?? ""))).toBe(false);
    expect(temps.at(-1)).toBeNull();

    for (const v of Object.values(KEYS)) expect(out()).not.toContain(v);
    expect(out()).toContain("5 of 5 checks passed");
  });

  it("removes the temp file when wrangler fails", async () => {
    const s = await setup();
    const { deps, seen } = makeDeps(s, { run: (c) => (c.args[0] === "deploy" ? { code: 1 } : undefined) });
    expect(await refusal(release({ takeOver: [], detach: [] }, deps))).toContain("wrangler deploy failed");
    expect(existsSync(seen[0]?.file ?? "x")).toBe(false);
  });
});

describe("the temp secrets directory on a signal", () => {
  async function tempWithKeys(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "kartka-release-"));
    await writeFile(join(dir, "secrets.json"), "{}", { mode: 0o600 });
    return dir;
  }

  it("turns SIGINT, SIGTERM and SIGHUP into an exit that removes it", async () => {
    expect(CLEANUP_SIGNALS).toEqual({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 });
    for (const [signal, n] of Object.entries(CLEANUP_SIGNALS)) {
      const dir = await tempWithKeys();
      const proc = new EventEmitter() as EventEmitter & ExitHooks;
      const codes: number[] = [];
      proc.exit = (code: number) => {
        codes.push(code);
        proc.emit("exit");
      };
      removeTempOnExit(proc, () => dir);
      proc.emit(signal);
      expect(codes).toEqual([128 + n]);
      expect(existsSync(dir)).toBe(false);
    }
  });

  it("leaves nothing behind when a real process gets SIGHUP or SIGTERM", async () => {
    const script = new URL("../../../../scripts/release.ts", import.meta.url).pathname;
    for (const signal of ["SIGHUP", "SIGTERM"] as const) {
      const dir = await tempWithKeys();
      const child = spawn(
        process.execPath,
        ["--input-type=module", "-e", `const m = await import(${JSON.stringify(script)}); m.removeTempOnExit(process, () => ${JSON.stringify(dir)}); console.log("ready"); setInterval(() => {}, 1000);`],
        { stdio: ["ignore", "pipe", "inherit"] },
      );
      await new Promise<void>((ready) => child.stdout.once("data", () => ready()));
      const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
      child.kill(signal);
      expect(await exited).toBe(128 + CLEANUP_SIGNALS[signal]);
      expect(existsSync(dir)).toBe(false);
    }
  });
});

describe("after the deploy", () => {
  it("checks every host for its role, the aliases included", async () => {
    const s = await setup();
    const { deps, out } = makeDeps(s);
    await release({ takeOver: [], detach: [] }, deps);
    expect(out()).toContain("PASS krt.example.net: shell page: 200 with the shell CSP");
    expect(out()).toContain("PASS u.krt.example.net: content host: 404 with the sandbox CSP");
    expect(out()).toContain("PASS krt.example.net/mcp: Access asks for sign-in: 401 with resource_metadata");
    expect(out()).toContain("PASS mcp.krt.example.net/mcp: Access asks for sign-in");
    expect(out()).toContain("PASS img.krt.example.net: images alias: 404 with the sandbox CSP");
  });

  it("waits for TLS and reports a failed check with exit code 1", async () => {
    const s = await setup();
    const { deps, out } = makeDeps(s, { hosts: goodHosts(["u.krt.example.net"], 3) });
    expect(await release({ takeOver: [], detach: [] }, deps)).toBe(1);
    expect(out()).toContain("FAIL u.krt.example.net: content host");
    expect(out()).toContain("4 of 5 checks passed");
  });

  it("gives up on a host without TLS after the wait", async () => {
    const s = await setup();
    const hosts = goodHosts();
    const { deps, out } = makeDeps(s, {
      hosts: (m, url) => {
        if (new URL(url).hostname === "img.krt.example.net") throw new TypeError("fetch failed");
        return hosts(m, url);
      },
    });
    expect(await release({ takeOver: [], detach: [] }, deps)).toBe(1);
    expect(out()).toContain(`FAIL img.krt.example.net: no TLS answer within ${TLS_WAIT_MS / 60_000} minutes`);
  });
});

describe("arguments", () => {
  it("takes repeated --take-over and --detach, with or without =", () => {
    expect(parseArgs(["--take-over", "kartka-shell", "--detach=img.example.net"])).toEqual({ takeOver: ["kartka-shell"], detach: ["img.example.net"] });
    expect(parseArgs([])).toEqual({ takeOver: [], detach: [] });
    expect(() => parseArgs(["--take-over"])).toThrow(/needs a value/);
    expect(() => parseArgs(["--yes"])).toThrow(/unknown argument/);
  });
});
