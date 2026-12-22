// scripts/provision.ts (decisions Q90, Q91, Q95, Q96) against a fake Cloudflare API and a fake wrangler: what it
// reads, the plan, what it changes, and every refusal changing nothing. Made-up domains and ids only.
import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TOKEN_PERMISSIONS, UserError } from "../../../../scripts/cloudflare.ts";
import { KEY_NAMES, MIN_KEY_LENGTH } from "../../../../scripts/keys.ts";
import {
  accessDestinations,
  COOKIE_SETTINGS,
  OAUTH_CONFIGURATION,
  parseArgs,
  provision,
  reusableOwnersBody,
  updatedAppBody,
  zoneCandidates,
  type AccessApp,
  type ProvisionDeps,
} from "../../../../scripts/provision.ts";
import { MIN_SECRET_LENGTH } from "../../../core/src/tokens.ts";
import {
  ACCOUNT,
  APP_ID,
  AUD,
  fakeFetch,
  fakeRunner,
  provisionedState,
  TEAM,
  tempDeployment,
  TOKEN,
  type ApiCall,
  type Answer,
} from "./cf-fake.ts";

const LIVE_SHAPE = {
  domain: "krt.example.net",
  owners: ["owner@example.net", "second@example.net"],
  worker: "kartka-core",
  aliases: { "mcp.krt.example.net": "mcp", "img.krt.example.net": "images" },
};

/** The deployed application before the move: host-wide on the old MCP host, inline owners policy. */
function existingApp(): AccessApp {
  return {
    id: APP_ID,
    uid: APP_ID,
    type: "self_hosted",
    name: "kartka-mcp",
    aud: AUD,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-22T00:00:00Z",
    domain: "mcp.krt.example.net",
    self_hosted_domains: ["mcp.krt.example.net"],
    destinations: [{ type: "public", uri: "mcp.krt.example.net" }],
    app_launcher_visible: false,
    allowed_idps: ["idp-1", "idp-2"],
    session_duration: "730h",
    http_only_cookie_attribute: true,
    oauth_configuration: OAUTH_CONFIGURATION as unknown as { enabled: boolean },
    policies: [
      {
        id: "pol-1",
        uid: "pol-1",
        name: "owners",
        decision: "allow",
        include: [{ email: { email: "owner@example.net" } }, { email: { email: "second@example.net" } }],
        exclude: [],
        require: [],
        precedence: 1,
        reusable: false,
        created_at: "2026-12-20T00:00:00Z",
        updated_at: "2026-12-20T00:00:00Z",
      },
    ],
  };
}

/** The application after a provision: path destinations and cookies as provision sets them. */
function currentApp(): AccessApp {
  return Object.assign(existingApp(), COOKIE_SETTINGS, {
    domain: "krt.example.net/mcp",
    destinations: accessDestinations({ domain: "krt.example.net", aliases: LIVE_SHAPE.aliases } as never).map((uri) => ({ type: "public", uri })),
  });
}

type World = {
  zones: string[];
  app: AccessApp | null;
  /** What the account's application list holds (read only when there is no application id). */
  listed: AccessApp[];
  /** Reusable policies by id, as `/access/policies/{id}` answers; others 404. */
  reusable: Record<string, Record<string, unknown>>;
  workerSecrets: string[] | null | "forbidden";
  bucket: boolean;
  rules: { id: string; conditions: { prefix: string }; deleteObjectsTransition?: { condition: { maxAge: number; type: string } } }[];
};

function world(patch: Partial<World> = {}): World {
  return { zones: ["example.net"], app: null, listed: [], reusable: {}, workerSecrets: null, bucket: false, rules: [], ...patch };
}

function api(w: World): (call: ApiCall) => Answer | undefined {
  return (call) => {
    const { method, path, query } = call;
    if (method === "GET" && path === "/zones") {
      const name = query.get("name");
      return { result: w.zones.filter((z) => z === name).map((z) => ({ id: `zone-${z}`, name: z, account: { id: ACCOUNT } })) };
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT}/access/organizations`) return { result: { auth_domain: TEAM } };
    if (method === "GET" && path === `/accounts/${ACCOUNT}/access/apps/${APP_ID}`) {
      return w.app ? { result: w.app } : { status: 404, codes: [12130] };
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT}/access/apps`) {
      const page = Number(query.get("page") ?? "1");
      const per = Number(query.get("per_page") ?? "1000");
      return { result: w.listed.slice((page - 1) * per, page * per) };
    }
    const policy = /^\/accounts\/[0-9a-f]+\/access\/policies\/([^/]+)$/.exec(path);
    if (method === "GET" && policy) {
      const found = w.reusable[policy[1] ?? ""];
      return found ? { result: found } : { status: 404, codes: [12130] };
    }
    if (method === "PUT" && policy) return { result: call.body };
    if (method === "POST" && path === `/accounts/${ACCOUNT}/access/apps`) return { result: { ...(call.body as object), id: APP_ID, aud: AUD } };
    if (method === "PUT" && path === `/accounts/${ACCOUNT}/access/apps/${APP_ID}`) return { result: { ...(call.body as object), id: APP_ID, aud: AUD } };
    if (method === "GET" && /^\/accounts\/[0-9a-f]+\/workers\/scripts\/[a-z-]+\/secrets$/.test(path)) {
      if (w.workerSecrets === "forbidden") return { status: 403, codes: [10000] };
      if (w.workerSecrets === null) return { status: 404, codes: [10007] };
      return { result: w.workerSecrets.map((name) => ({ name, type: "secret_text" })) };
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT}/r2/buckets/kartka`) {
      return w.bucket ? { result: { name: "kartka" } } : { status: 404, codes: [10006] };
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT}/r2/buckets/kartka/lifecycle`) return { result: { rules: w.rules } };
    return undefined;
  };
}

function deps(w: World, env: NodeJS.ProcessEnv, extra: Partial<ProvisionDeps> = {}) {
  const f = fakeFetch(api(w));
  const r = fakeRunner();
  const lines: string[] = [];
  const configure = vi.fn(async () => ({ source: "kartka.config.json", changed: ["x"] }));
  const d: ProvisionDeps = {
    fetch: f.fetch,
    run: r.run,
    env,
    isTTY: false,
    ask: vi.fn(async () => "n"),
    log: (l) => lines.push(l),
    configure,
    ...extra,
  };
  return { d, calls: f.calls, runs: r.runs, lines, configure, out: () => lines.join("\n") };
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

const writes = (calls: ApiCall[]): ApiCall[] => calls.filter((c) => c.method !== "GET");

async function writeKeys(path: string, mode = 0o600, value: Record<string, string> | null = null): Promise<string> {
  await mkdir(dirname(path), { recursive: true });
  const keys = value ?? Object.fromEntries(KEY_NAMES.map((k, i) => [k, `${k.toLowerCase()}-${String(i).repeat(40)}`]));
  const text = JSON.stringify(keys);
  await writeFile(path, text, { mode });
  return text;
}

describe("the pieces", () => {
  it("tries the zone from the longest suffix down to two labels", () => {
    expect(zoneCandidates("a.b.example.net")).toEqual(["a.b.example.net", "b.example.net", "example.net"]);
    expect(zoneCandidates("example.net")).toEqual(["example.net"]);
  });

  it("scopes Access to /mcp and /open/* on the domain and each mcp alias, never an images alias", () => {
    const s = { ...LIVE_SHAPE, aliases: LIVE_SHAPE.aliases as Record<string, "mcp" | "images"> };
    expect(accessDestinations(s as never)).toEqual([
      "krt.example.net/mcp",
      "krt.example.net/open/*",
      "mcp.krt.example.net/mcp",
      "mcp.krt.example.net/open/*",
    ]);
  });

  it("keeps the key rules in step with the Worker", () => {
    expect(MIN_KEY_LENGTH).toBe(MIN_SECRET_LENGTH);
    const template = readFileSync(new URL("../../../core/wrangler.template.jsonc", import.meta.url), "utf8");
    expect(template).toContain(`"required": ${JSON.stringify(KEY_NAMES).replaceAll(",", ", ")}`);
  });

  it("parses its arguments", () => {
    expect(parseArgs([])).toEqual({ dryRun: false });
    expect(parseArgs(["--dry-run", "--app-id", APP_ID])).toEqual({ dryRun: true, appId: APP_ID });
    expect(parseArgs([`--app-id=${APP_ID}`])).toEqual({ dryRun: false, appId: APP_ID });
    expect(parseArgs(["-h"])).toBe("help");
    expect(() => parseArgs(["--yes"])).toThrow(/unknown argument --yes/);
  });
});

describe("refusals before any call", () => {
  it("refuses the example config", async () => {
    const t = await tempDeployment({ domain: "krt.example.net", owners: ["owner@example.net"] });
    const { d, calls } = deps(world(), { ...t.env, KARTKA_CONFIG: "kartka.config.example.json" });
    expect(await refusal(provision({ dryRun: true }, d))).toContain("kartka.config.example.json is in use");
    expect(calls).toEqual([]);
  });

  it("names the token's permissions when there is no token", async () => {
    const t = await tempDeployment({ domain: "krt.example.net", owners: ["owner@example.net"] });
    const { d, calls } = deps(world(), { ...t.env, CLOUDFLARE_API_TOKEN: "" });
    const msg = await refusal(provision({ dryRun: true }, d));
    for (const p of TOKEN_PERMISSIONS) expect(msg).toContain(p);
    expect(calls).toEqual([]);
  });

  it("refuses --app-id that is not the one in the state file", async () => {
    const t = await tempDeployment({ domain: "krt.example.net", owners: ["owner@example.net"] }, provisionedState());
    const { d, calls } = deps(world(), t.env);
    const other = "00000000-1111-2222-3333-444444444444";
    expect(await refusal(provision({ dryRun: false, appId: other }, d))).toContain("changes the AUD");
    expect(calls).toEqual([]);
  });
});

describe("a new deployment", () => {
  it("makes the application, state, keys, bucket and rule, then configures", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, worker: undefined, r2Location: "weur", aliases: { "img.krt.example.net": "images" } });
    const { d, calls, runs, configure, out } = deps(world({ zones: ["example.net", "net"] }), t.env);
    expect(await provision({ dryRun: false }, d)).toBe(0);

    // Every API call carries the token, and only as the bearer.
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    // The zone: the longest suffix Cloudflare knows, asked in order.
    expect(calls.filter((c) => c.path === "/zones").map((c) => c.query.get("name"))).toEqual(["krt.example.net", "example.net"]);
    // Without an application id the account's applications are listed (one full page here), only to refuse a clash;
    // no application is read or adopted.
    const lists = calls.filter((c) => c.method === "GET" && c.path.endsWith("/access/apps"));
    expect(lists.map((c) => c.query.toString())).toEqual(["page=1&per_page=1000"]);
    expect(calls.some((c) => c.path.includes("/access/apps/"))).toBe(false);

    const post = writes(calls);
    expect(post.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /accounts/${ACCOUNT}/access/apps`]);
    const body = post[0]?.body as Record<string, unknown>;
    expect(body).toMatchObject({
      type: "self_hosted",
      name: "kartka-mcp",
      domain: "krt.example.net/mcp",
      app_launcher_visible: false,
      session_duration: "730h",
      ...COOKIE_SETTINGS,
      oauth_configuration: OAUTH_CONFIGURATION,
    });
    // An images alias adds no destination: Access covers only /mcp and /open/*.
    expect(body["destinations"]).toEqual([
      { type: "public", uri: "krt.example.net/mcp" },
      { type: "public", uri: "krt.example.net/open/*" },
    ]);
    expect(body["policies"]).toEqual([
      {
        name: "owners",
        decision: "allow",
        include: [{ email: { email: "owner@example.net" } }, { email: { email: "second@example.net" } }],
        exclude: [],
        require: [],
        precedence: 1,
      },
    ]);

    expect(JSON.parse(await readFile(t.state, "utf8"))).toEqual(provisionedState("example.net"));

    // Keys: four new ones in a 0600 file in a 0700 directory, never printed.
    const keys = JSON.parse(await readFile(t.keys, "utf8")) as Record<string, string>;
    expect(Object.keys(keys)).toEqual([...KEY_NAMES]);
    for (const v of Object.values(keys)) {
      expect(v).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(out()).not.toContain(v);
    }
    expect((await stat(t.keys)).mode & 0o777).toBe(0o600);
    expect((await stat(dirname(t.keys))).mode & 0o777).toBe(0o700);
    expect(out()).toContain("REMINDER: copy");
    expect(out()).toContain("password manager");

    // R2 through wrangler: create with the location, then the rule with --force (no prompt), never `lifecycle set`.
    expect(runs.map((r) => r.args.join(" "))).toEqual([
      "r2 bucket create kartka --location weur",
      "r2 bucket lifecycle add kartka expire-staged-uploads up/ --expire-days 1 --force",
    ]);
    for (const r of runs) {
      expect(r.cmd).toMatch(/apps\/core\/node_modules\/\.bin\/wrangler$/);
      expect(r.env["CLOUDFLARE_API_TOKEN"]).toBe(TOKEN);
      expect(r.env["CLOUDFLARE_ACCOUNT_ID"]).toBe(ACCOUNT);
      expect(r.inherit).toBe(false);
    }
    expect(configure).toHaveBeenCalledWith({ path: t.config, state: t.state, env: t.env });
  });

  it("never makes a second application for a moved deployment (its app guards the mcp alias) without --app-id", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
    const unrelated = { ...existingApp(), id: "00000000-1111-2222-3333-444444444444", destinations: [{ type: "public", uri: "admin.example.net" }] };
    const { d, calls } = deps(world({ listed: [unrelated, existingApp()] }), t.env);
    const msg = await refusal(provision({ dryRun: true }, d));
    expect(msg).toContain(`Access application ${APP_ID} ("kartka-mcp") already covers mcp.krt.example.net`);
    expect(msg).toContain("--app-id <its id>");
    expect(msg).not.toContain(unrelated.id);
    expect(writes(calls)).toEqual([]);
  });

  it("never makes a second application when the state file is lost and no alias is left", async () => {
    // The review's case: aliases cleaned up, kartka.state.json gone, keys restored. The live application is found
    // on page 2 of the list and named for --app-id; nothing is created.
    const t = await tempDeployment({ ...LIVE_SHAPE, aliases: {} });
    await writeKeys(t.keys);
    const filler = Array.from({ length: 1000 }, (_, i) => ({
      ...existingApp(),
      id: `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`,
      destinations: [{ type: "public", uri: `app${i}.example.org` }],
    }));
    const { d, calls } = deps(world({ listed: [...filler, currentApp()] }), t.env);
    const msg = await refusal(provision({ dryRun: false }, d));
    expect(msg).toContain(`Access application ${APP_ID} ("kartka-mcp") already covers krt.example.net`);
    expect(calls.filter((c) => c.path.endsWith("/access/apps")).map((c) => c.query.get("page"))).toEqual(["1", "2"]);
    expect(writes(calls)).toEqual([]);
    expect(() => statSync(t.state)).toThrow();
  });

  it("does not count a wildcard or a look-alike host as a clash", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, aliases: {} });
    const other = (uri: string, i: number) => ({ ...existingApp(), id: `00000000-0000-0000-0000-00000000000${i}`, destinations: [{ type: "public", uri }] });
    const { d } = deps(world({ listed: [other("*.example.net", 1), other("xkrt.example.net/mcp", 2), other("krt.example.net.evil.org", 3)] }), t.env);
    expect(await provision({ dryRun: true }, d)).toBe(0);
  });

  it("takes the other code wrangler uses for a missing Worker", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, aliases: {} });
    const handler = api(world());
    const f = fakeFetch((call) => (call.path.endsWith("/secrets") ? { status: 404, codes: [10090] } : handler(call)));
    const { d } = deps(world(), t.env, { fetch: f.fetch });
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(Object.keys(JSON.parse(await readFile(t.keys, "utf8")) as object)).toEqual([...KEY_NAMES]);
  });

  it("writes nothing and runs nothing on --dry-run", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, aliases: {} });
    const { d, calls, runs, configure, out } = deps(world(), t.env);
    expect(await provision({ dryRun: true }, d)).toBe(0);
    expect(writes(calls)).toEqual([]);
    expect(runs).toEqual([]);
    expect(configure).not.toHaveBeenCalled();
    expect(() => statSync(t.state)).toThrow();
    expect(() => statSync(t.keys)).toThrow();
    expect(out()).toContain('create self-hosted application "kartka-core-mcp"');
    expect(out()).toContain("dry run: nothing changed");
  });

  it("keeps the application id even when a later step fails", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, aliases: {} });
    const { d } = deps(world(), t.env, { run: async () => ({ code: 1, stdout: "", stderr: "bucket quota" }) });
    expect(await refusal(provision({ dryRun: false }, d))).toContain("bucket quota");
    expect(JSON.parse(await readFile(t.state, "utf8"))).toMatchObject({ access: { appId: APP_ID, aud: AUD } });
  });
});

describe("an existing application (read by id from the state)", () => {
  it("moves the destinations to the paths, sets the cookies and keeps everything else and the AUD", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const app = existingApp();
    const ask = vi.fn(async () => "y");
    const { d, calls, out } = deps(world({ app, bucket: true, rules: [{ id: "expire-staged-uploads", conditions: { prefix: "up/" }, deleteObjectsTransition: { condition: { maxAge: 86400, type: "Age" } } }] }), t.env, { isTTY: true, ask });
    expect(await provision({ dryRun: false }, d)).toBe(0);
    // Removing the whole-host destination takes Access off that host: asked once, owners unchanged.
    expect(ask).toHaveBeenCalledExactlyOnceWith("Apply the Access changes shown above (removing 1 destination(s))? [y/N] ");
    expect(calls.some((c) => c.method === "GET" && c.path.endsWith("/access/apps"))).toBe(false);
    const put = writes(calls);
    expect(put.map((c) => c.method)).toEqual(["PUT"]);
    const body = put[0]?.body as Record<string, unknown>;
    for (const k of ["id", "uid", "aud", "created_at", "updated_at", "self_hosted_domains"]) expect(body).not.toHaveProperty(k);
    expect(body["destinations"]).toEqual(accessDestinations({ domain: "krt.example.net", aliases: LIVE_SHAPE.aliases } as never).map((uri) => ({ type: "public", uri })));
    expect(body["domain"]).toBe("krt.example.net/mcp");
    expect(body).toMatchObject({ ...COOKIE_SETTINGS, allowed_idps: ["idp-1", "idp-2"], session_duration: "730h", app_launcher_visible: false, name: "kartka-mcp", type: "self_hosted" });
    expect(body["oauth_configuration"]).toEqual(OAUTH_CONFIGURATION);
    // The owners policy goes back unchanged, by id, without its read-only fields.
    expect(body["policies"]).toEqual([
      {
        id: "pol-1",
        name: "owners",
        decision: "allow",
        include: [{ email: { email: "owner@example.net" } }, { email: { email: "second@example.net" } }],
        exclude: [],
        require: [],
        precedence: 1,
      },
    ]);
    expect(out()).toContain("+ destination krt.example.net/mcp");
    expect(out()).toContain("- destination mcp.krt.example.net (Access no longer guards it)");
    expect(out()).toContain("the AUD stays");
  });

  it("never removes a destination without a yes on a terminal", async () => {
    for (const [isTTY, answer, want] of [
      [false, "y", "removing 1 destination(s) must be confirmed and there is no terminal to confirm"],
      [true, "n", "not confirmed"],
    ] as const) {
      const t = await tempDeployment(LIVE_SHAPE, provisionedState());
      const app = currentApp();
      app.destinations = [...(app.destinations ?? []), { type: "public", uri: "krt.example.net/admin" }];
      const { d, calls, runs, out } = deps(world({ app, bucket: true, rules: [] }), t.env, { isTTY, ask: vi.fn(async () => answer) });
      expect(await refusal(provision({ dryRun: false }, d))).toContain(want);
      expect(out()).toContain("- destination krt.example.net/admin");
      expect(writes(calls)).toEqual([]);
      expect(runs).toEqual([]);
      expect(() => statSync(t.keys)).toThrow();
    }
  });

  it("changes nothing on Cloudflare when the application is already right", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const app = existingApp();
    Object.assign(app, COOKIE_SETTINGS, {
      destinations: accessDestinations({ domain: "krt.example.net", aliases: LIVE_SHAPE.aliases } as never).map((uri) => ({ type: "public", uri })),
    });
    const rule = { id: "expire-staged-uploads", conditions: { prefix: "up/" }, deleteObjectsTransition: { condition: { maxAge: 86400, type: "Age" } } };
    const { d, calls, runs, out } = deps(world({ app, bucket: true, rules: [rule] }), t.env);
    const before = await stat(t.state);
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(writes(calls)).toEqual([]);
    expect(runs).toEqual([]);
    expect((await stat(t.state)).mtimeMs).toBe(before.mtimeMs);
    expect(out()).toContain("is up to date");
  });

  it("refuses when the application in the state is gone, and its hint leads to a new one", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    const first = deps(world({ app: null }), t.env);
    const msg = await refusal(provision({ dryRun: false }, first.d));
    expect(msg).toContain("A new one gets a new AUD");
    expect(msg).toContain(`move ${t.state} away`);
    expect(writes(first.calls)).toEqual([]);

    // Follow the hint literally: the state file goes, the mcp alias stays in the config, and the deleted
    // application is no longer in the list.
    await rm(t.state);
    const second = deps(world({ app: null }), { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT });
    expect(await provision({ dryRun: false }, second.d)).toBe(0);
    expect(writes(second.calls).map((c) => `${c.method} ${c.path}`)).toEqual([`POST /accounts/${ACCOUNT}/access/apps`]);
    expect(JSON.parse(await readFile(t.state, "utf8"))).toMatchObject({ access: { appId: APP_ID, aud: AUD } });
  });

  it("refuses an --app-id that does not exist, with its own hint", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
    const { d, calls } = deps(world({ app: null }), { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT });
    const msg = await refusal(provision({ dryRun: false, appId: APP_ID }, d));
    expect(msg).toContain("check the id");
    expect(msg).not.toContain("move");
    expect(writes(calls)).toEqual([]);
  });

  it("refuses to adopt by --app-id an application that guards none of the deployment's hosts", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
    const app = { ...existingApp(), name: "admin", destinations: [{ type: "public", uri: "admin.example.net" }] };
    const ask = vi.fn(async () => "y");
    const { d, calls } = deps(world({ app }), { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, { isTTY: true, ask });
    const msg = await refusal(provision({ dryRun: false, appId: APP_ID }, d));
    expect(msg).toContain("covers none of krt.example.net, mcp.krt.example.net");
    expect(msg).toContain("admin.example.net");
    expect(ask).not.toHaveBeenCalled();
    expect(writes(calls)).toEqual([]);
  });

  it("adopts an application by --app-id once and records it", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
    await writeKeys(t.keys);
    const { d } = deps(world({ app: existingApp(), bucket: true, rules: [] }), { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, { isTTY: true, ask: vi.fn(async () => "y") });
    expect(await provision({ dryRun: false, appId: APP_ID }, d)).toBe(0);
    expect(JSON.parse(await readFile(t.state, "utf8"))).toEqual(provisionedState());
  });
});

describe("the owners policy (Q96)", () => {
  async function setup(answer: string, isTTY: boolean) {
    const t = await tempDeployment({ ...LIVE_SHAPE, owners: ["owner@example.net", "third@example.net"] }, provisionedState());
    const ask = vi.fn(async () => answer);
    const app = currentApp();
    app.policies?.[0]?.include?.unshift({ email_domain: { domain: "example.org" } });
    const ctx = deps(world({ app, bucket: true, rules: [] }), t.env, { isTTY, ask });
    return { t, ask, ...ctx };
  }

  it("without a terminal refuses with the diff and changes nothing", async () => {
    const { t, d, calls, runs, ask, out } = await setup("y", false);
    const msg = await refusal(provision({ dryRun: false }, d));
    expect(msg).toContain("no terminal to confirm");
    expect(out()).toContain("+ third@example.net");
    expect(out()).toContain("- second@example.net");
    expect(ask).not.toHaveBeenCalled();
    expect(writes(calls)).toEqual([]);
    expect(runs).toEqual([]);
    expect(() => statSync(t.keys)).toThrow();
  });

  it("on a terminal, anything but yes changes nothing", async () => {
    const { d, calls, ask } = await setup("", true);
    expect(await refusal(provision({ dryRun: false }, d))).toContain("not confirmed");
    expect(ask).toHaveBeenCalledOnce();
    expect(writes(calls)).toEqual([]);
  });

  it("on a terminal, yes changes the emails in place and keeps other rules", async () => {
    const { d, calls } = await setup("y", true);
    expect(await provision({ dryRun: false }, d)).toBe(0);
    const body = writes(calls)[0]?.body as { policies: { id: string; include: unknown[] }[] };
    expect(body.policies).toHaveLength(1);
    expect(body.policies[0]?.id).toBe("pol-1");
    expect(body.policies[0]?.include).toEqual([
      { email_domain: { domain: "example.org" } },
      { email: { email: "owner@example.net" } },
      { email: { email: "third@example.net" } },
    ]);
  });

  it("a dry run shows the diff, the kept rule and the warning without asking", async () => {
    const { d, ask, out } = await setup("y", true);
    expect(await provision({ dryRun: true }, d)).toBe(0);
    expect(ask).not.toHaveBeenCalled();
    expect(out()).toContain("+ third@example.net");
    expect(out()).toContain('= {"email_domain":{"domain":"example.org"}} (not an email; kept)');
    expect(out()).toContain('WARNING   policy "owners" also admits {"email_domain":{"domain":"example.org"}}');
  });

  it("warns about every rule that admits more than the owners, even when nothing differs", async () => {
    // The review's case: `everyone` in owners and a second allow policy. Nothing is changed (the rules may be on
    // purpose), but the plan no longer reads as safe.
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const app = currentApp();
    app.policies?.[0]?.include?.push({ everyone: {} });
    app.policies?.push(
      { id: "pol-2", name: "temp", decision: "allow", include: [{ email_domain: { domain: "gmail.com" } }], precedence: 2 },
      { id: "pol-3", name: "service", decision: "non_identity", include: [{ any_valid_service_token: {} }], precedence: 3 },
      { id: "pol-4", name: "block", decision: "deny", include: [{ geo: { country_code: "XX" } }], precedence: 4 },
    );
    const { d, calls, out } = deps(world({ app, bucket: true, rules: [] }), t.env);
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(writes(calls)).toEqual([]);
    expect(out()).toContain("is up to date");
    expect(out()).toContain('WARNING   policy "owners" also admits {"everyone":{}}');
    expect(out()).toContain('WARNING   policy "temp" (allow) admits {"email_domain":{"domain":"gmail.com"}}');
    expect(out()).toContain('WARNING   policy "service" (non_identity) admits {"any_valid_service_token":{}}');
    expect(out()).not.toContain('"block"');
  });

  it("changes a reusable owners policy with its own PUT after a yes, and keeps the application's reference", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, owners: ["owner@example.net", "third@example.net"] }, provisionedState());
    await writeKeys(t.keys);
    const app = currentApp();
    // The application's reply does not say the policy is reusable; its own endpoint does.
    app.policies = [{ id: "pol-r", name: "owners", decision: "allow", include: [], precedence: 1 }];
    const reusable = {
      id: "pol-r",
      name: "owners",
      decision: "allow",
      include: [{ group: { id: "grp-1" } }, { email: { email: "owner@example.net" } }, { email: { email: "second@example.net" } }],
      exclude: [],
      require: [],
      reusable: true,
      app_count: 2,
      created_at: "2026-12-20T00:00:00Z",
      updated_at: "2026-12-20T00:00:00Z",
    };
    // A destination to remove too, so the application gets a PUT in the same run.
    app.destinations = [...(app.destinations ?? []), { type: "public", uri: "krt.example.net/old" }];
    const ask = vi.fn(async () => "y");
    const { d, calls, out } = deps(world({ app, reusable: { "pol-r": reusable }, bucket: true, rules: [] }), t.env, { isTTY: true, ask });
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(out()).toContain('the reusable "owners" policy (used by 2 application(s); all of them change)');
    expect(ask).toHaveBeenCalledExactlyOnceWith('Apply the Access changes shown above (the "owners" policy, removing 1 destination(s))? [y/N] ');
    const w = writes(calls);
    expect(w.map((c) => `${c.method} ${c.path}`)).toEqual([
      `PUT /accounts/${ACCOUNT}/access/apps/${APP_ID}`,
      `PUT /accounts/${ACCOUNT}/access/policies/pol-r`,
    ]);
    // The application sends the reusable policy back as a reference, never inline.
    expect((w[0]?.body as { policies: unknown[] }).policies).toEqual([{ id: "pol-r", precedence: 1 }]);
    expect(w[1]?.body).toEqual({
      name: "owners",
      decision: "allow",
      include: [{ group: { id: "grp-1" } }, { email: { email: "owner@example.net" } }, { email: { email: "third@example.net" } }],
      exclude: [],
      require: [],
    });
  });

  it("writes the state before the reusable policy's update, so its failure cannot lose an adopted id", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, owners: ["owner@example.net", "third@example.net"] });
    await writeKeys(t.keys);
    const app = existingApp();
    app.policies = [{ id: "pol-r", name: "owners", decision: "allow", include: [], precedence: 1 }];
    const reusable = { id: "pol-r", name: "owners", decision: "allow", include: [{ email: { email: "owner@example.net" } }], reusable: true, app_count: 1 };
    const handler = api(world({ app, reusable: { "pol-r": reusable }, bucket: true, rules: [] }));
    const f = fakeFetch((call) => (call.method === "PUT" && call.path.endsWith("/access/policies/pol-r") ? { status: 500, codes: [10001] } : handler(call)));
    const { d } = deps(world(), { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, { fetch: f.fetch, isTTY: true, ask: vi.fn(async () => "y") });
    await expect(provision({ dryRun: false, appId: APP_ID }, d)).rejects.toThrow(/policies\/pol-r: HTTP 500/);
    expect(f.calls.filter((c) => c.method === "PUT").map((c) => c.path)).toEqual([
      `/accounts/${ACCOUNT}/access/apps/${APP_ID}`,
      `/accounts/${ACCOUNT}/access/policies/pol-r`,
    ]);
    expect(JSON.parse(await readFile(t.state, "utf8"))).toEqual(provisionedState());
  });

  it("treats a policy the reusable endpoint does not know as the application's own", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, owners: ["owner@example.net"] }, provisionedState());
    await writeKeys(t.keys);
    const app = currentApp();
    delete app.policies?.[0]?.reusable;
    const { d, calls } = deps(world({ app, bucket: true, rules: [] }), t.env, { isTTY: true, ask: vi.fn(async () => "y") });
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(calls.some((c) => c.method === "GET" && c.path.endsWith("/access/policies/pol-1"))).toBe(true);
    const w = writes(calls);
    expect(w.map((c) => c.method + " " + c.path)).toEqual([`PUT /accounts/${ACCOUNT}/access/apps/${APP_ID}`]);
    expect((w[0]?.body as { policies: { id: string; include: unknown[] }[] }).policies[0]).toMatchObject({
      id: "pol-1",
      include: [{ email: { email: "owner@example.net" } }],
    });
  });

  it("builds the reusable policy body without read-only fields or precedence", () => {
    const body = reusableOwnersBody(
      { id: "p", name: "owners", decision: "allow", include: [{ everyone: {} }, { email: { email: "a@example.net" } }], precedence: 3, reusable: true, app_count: 1, uid: "p" },
      ["b@example.net"],
    );
    expect(body).toEqual({ name: "owners", decision: "allow", include: [{ everyone: {} }, { email: { email: "b@example.net" } }] });
  });

  it("adds an owners policy after the others when the application has none", () => {
    const app = existingApp();
    app.policies = [{ id: "other", name: "admins", decision: "allow", include: [], precedence: 3 }];
    const body = updatedAppBody(app, { domain: "krt.example.net", owners: ["owner@example.net"], aliases: {} } as never, true);
    expect(body["policies"]).toEqual([
      { id: "other", name: "admins", decision: "allow", include: [], precedence: 3 },
      { name: "owners", decision: "allow", include: [{ email: { email: "owner@example.net" } }], exclude: [], require: [], precedence: 4 },
    ]);
  });
});

describe("keys (Q95)", () => {
  it("adopts an existing file and never writes it", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    const text = await writeKeys(t.keys);
    const { d, calls, out } = deps(world({ app: currentApp(), bucket: true, rules: [] }), t.env);
    await provision({ dryRun: false }, d);
    expect(await readFile(t.keys, "utf8")).toBe(text);
    expect(calls.some((c) => c.path.endsWith("/secrets"))).toBe(false);
    expect(out()).toContain(`adopt ${t.keys}`);
  });

  it("refuses a file with a short key, an unknown key, or one others can read", async () => {
    for (const [mode, value, want] of [
      [0o600, { K_LINK: "short", K_CONTENT: "x".repeat(40), K_VIEW: "x".repeat(40), K_IMAGE: "x".repeat(40) }, "K_LINK must be"],
      [0o600, { K_LINK: "x".repeat(40), K_CONTENT: "x".repeat(40), K_VIEW: "x".repeat(40), K_IMAGE: "x".repeat(40), K_OLD: "y" }, "unknown key K_OLD"],
      [0o644, null, "chmod 600"],
    ] as const) {
      const t = await tempDeployment(LIVE_SHAPE, provisionedState());
      await writeKeys(t.keys, mode, value as Record<string, string> | null);
      const { d, calls } = deps(world({ app: currentApp() }), t.env);
      const msg = await refusal(provision({ dryRun: false }, d));
      expect(msg).toContain(want);
      expect(msg).not.toContain("x".repeat(40));
      expect(writes(calls)).toEqual([]);
    }
  });

  it("refuses a keys file that is a link to a missing target, before any change", async () => {
    // A password-manager mount that is not mounted: `stat` would call the file absent and provision would plan new
    // keys, change Access and write the state, then fail to create the file.
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await mkdir(dirname(t.keys), { recursive: true });
    await symlink(join(t.dir, "not-mounted", "keys.json"), t.keys);
    const app = currentApp();
    app.destinations = [...(app.destinations ?? []), { type: "public", uri: "krt.example.net/old" }];
    const ask = vi.fn(async () => "y");
    const { d, calls, runs } = deps(world({ app }), t.env, { isTTY: true, ask });
    const before = await stat(t.state);
    expect(await refusal(provision({ dryRun: false }, d))).toContain("is a link to a file that does not exist");
    expect(ask).not.toHaveBeenCalled();
    expect(writes(calls)).toEqual([]);
    expect(runs).toEqual([]);
    expect((await stat(t.state)).mtimeMs).toBe(before.mtimeMs);
    expect(calls.some((c) => c.path.endsWith("/secrets"))).toBe(false);
  });

  it("refuses to make keys when the Worker already has some", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    const { d, calls, runs } = deps(world({ app: currentApp(), workerSecrets: ["OTHER", "K_LINK", "K_VIEW"] }), t.env);
    const msg = await refusal(provision({ dryRun: false }, d));
    expect(msg).toContain("already has K_LINK, K_VIEW");
    expect(msg).toContain("revoke");
    expect(writes(calls)).toEqual([]);
    expect(runs).toEqual([]);
    expect(() => statSync(t.keys)).toThrow();
  });

  it("refuses when the secret list cannot be read (never new keys on an auth error)", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    const { d } = deps(world({ app: currentApp(), workerSecrets: "forbidden" }), t.env);
    await expect(provision({ dryRun: false }, d)).rejects.toThrow(/HTTP 403/);
    expect(() => statSync(t.keys)).toThrow();
  });

  it("makes keys when the Worker exists without K_* secrets", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    const { d } = deps(world({ app: currentApp(), workerSecrets: ["OTHER"], bucket: true }), t.env);
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(Object.keys(JSON.parse(await readFile(t.keys, "utf8")) as object)).toEqual([...KEY_NAMES]);
  });
});

describe("R2", () => {
  it("adds only the missing lifecycle rule to an existing bucket", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const multipart = { id: "default-multipart-abort", conditions: { prefix: "" } };
    const { d, runs } = deps(world({ app: currentApp(), bucket: true, rules: [multipart] }), t.env);
    await provision({ dryRun: false }, d);
    expect(runs.map((r) => r.args.slice(0, 4).join(" "))).toEqual(["r2 bucket lifecycle add"]);
    expect(runs.some((r) => r.args.includes("set"))).toBe(false);
  });
});
