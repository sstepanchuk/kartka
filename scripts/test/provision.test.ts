// scripts/provision.ts (decisions Q90, Q91, Q95, Q96) against a fake Cloudflare API and a fake wrangler: what it
// reads, the plan, what it changes, and every refusal changing nothing. Made-up domains and ids only.
import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { TOKEN_PERMISSIONS } from "../cloudflare.ts";
import { UserError } from "../lib/cli.ts";
import { KEY_NAMES, MIN_KEY_LENGTH } from "../keys.ts";
import {
  accessDestinations,
  COOKIE_SETTINGS,
  mergedOauth,
  missingOauthUris,
  OAUTH_CONFIGURATION,
  parseArgs,
  plan,
  provision,
  readWorld,
  reusableOwnersBody,
  updatedAppBody,
  zoneCandidates,
  type AccessApp,
  type ProvisionDeps,
  type World as ReadWorld,
} from "../provision.ts";
import { MIN_SECRET_LENGTH } from "../../apps/core/src/lib/bytes.ts";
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
};

/** An application of an older layout: host-wide on the domain, inline owners policy. */
function existingApp(): AccessApp {
  return {
    id: APP_ID,
    uid: APP_ID,
    type: "self_hosted",
    name: "kartka-mcp",
    aud: AUD,
    created_at: "2026-12-20T00:00:00Z",
    updated_at: "2026-12-22T00:00:00Z",
    domain: "krt.example.net",
    self_hosted_domains: ["krt.example.net"],
    destinations: [{ type: "public", uri: "krt.example.net" }],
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
    destinations: accessDestinations(LIVE_SHAPE).map((uri) => ({ type: "public", uri })),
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
  rules: {
    id: string;
    conditions: { prefix: string };
    deleteObjectsTransition?: { condition: { maxAge: number; type: string } };
  }[];
};

function world(patch: Partial<World> = {}): World {
  return {
    zones: ["example.net"],
    app: null,
    listed: [],
    reusable: {},
    workerSecrets: null,
    bucket: false,
    rules: [],
    ...patch,
  };
}

function api(w: World): (call: ApiCall) => Answer | undefined {
  return (call) => {
    const { method, path, query } = call;
    if (method === "GET" && path === "/zones") {
      const name = query.get("name");
      return {
        result: w.zones.filter((z) => z === name).map((z) => ({ id: `zone-${z}`, name: z, account: { id: ACCOUNT } })),
      };
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT}/access/organizations`)
      return { result: { auth_domain: TEAM } };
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
    if (method === "POST" && path === `/accounts/${ACCOUNT}/access/apps`)
      return { result: { ...(call.body as object), id: APP_ID, aud: AUD } };
    if (method === "PUT" && path === `/accounts/${ACCOUNT}/access/apps/${APP_ID}`)
      return { result: { ...(call.body as object), id: APP_ID, aud: AUD } };
    if (method === "GET" && /^\/accounts\/[0-9a-f]+\/workers\/scripts\/[a-z-]+\/secrets$/.test(path)) {
      if (w.workerSecrets === "forbidden") return { status: 403, codes: [10000] };
      if (w.workerSecrets === null) return { status: 404, codes: [10007] };
      return { result: w.workerSecrets.map((name) => ({ name, type: "secret_text" })) };
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT}/r2/buckets/kartka`) {
      return w.bucket ? { result: { name: "kartka" } } : { status: 404, codes: [10006] };
    }
    if (method === "GET" && path === `/accounts/${ACCOUNT}/r2/buckets/kartka/lifecycle`)
      return { result: { rules: w.rules } };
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

  it("scopes Access to /mcp and /open/* on the domain only (decision 58: there are no aliases)", () => {
    expect(accessDestinations(LIVE_SHAPE)).toEqual(["krt.example.net/mcp", "krt.example.net/open/*"]);
  });

  it("keeps the key rules in step with the Worker", () => {
    expect(MIN_KEY_LENGTH).toBe(MIN_SECRET_LENGTH);
    const template = readFileSync(new URL("../../apps/core/wrangler.template.jsonc", import.meta.url), "utf8");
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
    const t = await tempDeployment({ ...LIVE_SHAPE, worker: undefined, r2Location: "weur" });
    const { d, calls, runs, configure, out } = deps(world({ zones: ["example.net", "net"] }), t.env);
    expect(await provision({ dryRun: false }, d)).toBe(0);

    // Every API call carries the token, and only as the bearer.
    expect(calls.every((c) => c.auth === `Bearer ${TOKEN}`)).toBe(true);
    // The zone: the longest suffix Cloudflare knows, asked in order.
    expect(calls.filter((c) => c.path === "/zones").map((c) => c.query.get("name"))).toEqual([
      "krt.example.net",
      "example.net",
    ]);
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
    // Access covers only /mcp and /open/*.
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

  it("never makes a second application for a deployment whose app guards the whole domain without --app-id", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
    const unrelated = {
      ...existingApp(),
      id: "00000000-1111-2222-3333-444444444444",
      destinations: [{ type: "public", uri: "admin.example.net" }],
    };
    const { d, calls } = deps(world({ listed: [unrelated, existingApp()] }), t.env);
    const msg = await refusal(provision({ dryRun: true }, d));
    expect(msg).toContain(`Access application ${APP_ID} ("kartka-mcp") already covers krt.example.net.`);
    expect(msg).toContain("--app-id <its id>");
    expect(msg).not.toContain(unrelated.id);
    expect(writes(calls)).toEqual([]);
  });

  it("never makes a second application when the state file is lost", async () => {
    // The review's case: kartka.state.json gone, keys restored. The live application is found on page 2 of the list
    // and named for --app-id; nothing is created.
    const t = await tempDeployment(LIVE_SHAPE);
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
    const t = await tempDeployment(LIVE_SHAPE);
    const other = (uri: string, i: number) => ({
      ...existingApp(),
      id: `00000000-0000-0000-0000-00000000000${i}`,
      destinations: [{ type: "public", uri }],
    });
    const { d } = deps(
      world({
        listed: [other("*.example.net", 1), other("xkrt.example.net/mcp", 2), other("krt.example.net.evil.org", 3)],
      }),
      t.env,
    );
    expect(await provision({ dryRun: true }, d)).toBe(0);
  });

  it("takes the other code wrangler uses for a missing Worker", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
    const handler = api(world());
    const f = fakeFetch((call) => (call.path.endsWith("/secrets") ? { status: 404, codes: [10090] } : handler(call)));
    const { d } = deps(world(), t.env, { fetch: f.fetch });
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(Object.keys(JSON.parse(await readFile(t.keys, "utf8")) as object)).toEqual([...KEY_NAMES]);
  });

  it("writes nothing and runs nothing on --dry-run", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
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
    const t = await tempDeployment(LIVE_SHAPE);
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
    const { d, calls, out } = deps(
      world({
        app,
        bucket: true,
        rules: [
          {
            id: "expire-staged-uploads",
            conditions: { prefix: "up/" },
            deleteObjectsTransition: { condition: { maxAge: 86400, type: "Age" } },
          },
        ],
      }),
      t.env,
      { isTTY: true, ask },
    );
    expect(await provision({ dryRun: false }, d)).toBe(0);
    // Removing the whole-host destination takes Access off that host: asked once, owners unchanged.
    expect(ask).toHaveBeenCalledExactlyOnceWith(
      "Apply the Access changes shown above (removing 1 destination(s))? [y/N] ",
    );
    expect(calls.some((c) => c.method === "GET" && c.path.endsWith("/access/apps"))).toBe(false);
    const put = writes(calls);
    expect(put.map((c) => c.method)).toEqual(["PUT"]);
    const body = put[0]?.body as Record<string, unknown>;
    for (const k of ["id", "uid", "aud", "created_at", "updated_at", "self_hosted_domains"])
      expect(body).not.toHaveProperty(k);
    expect(body["destinations"]).toEqual(accessDestinations(LIVE_SHAPE).map((uri) => ({ type: "public", uri })));
    expect(body["domain"]).toBe("krt.example.net/mcp");
    expect(body).toMatchObject({
      ...COOKIE_SETTINGS,
      allowed_idps: ["idp-1", "idp-2"],
      session_duration: "730h",
      app_launcher_visible: false,
      name: "kartka-mcp",
      type: "self_hosted",
    });
    // Managed OAuth already has every redirect URI: it goes back as read.
    expect(body["oauth_configuration"]).toEqual(app.oauth_configuration);
    expect(out()).not.toContain("OAuth redirect URIs");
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
    expect(out()).toContain("- destination krt.example.net (Access no longer guards it)");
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
      const { d, calls, runs, out } = deps(world({ app, bucket: true, rules: [] }), t.env, {
        isTTY,
        ask: vi.fn(async () => answer),
      });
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
      destinations: accessDestinations(LIVE_SHAPE).map((uri) => ({ type: "public", uri })),
    });
    const rule = {
      id: "expire-staged-uploads",
      conditions: { prefix: "up/" },
      deleteObjectsTransition: { condition: { maxAge: 86400, type: "Age" } },
    };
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

    // Follow the hint literally: the state file goes, and the deleted application is no longer in the list.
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

  it("refuses to adopt by --app-id an application that does not guard the domain", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
    const app = { ...existingApp(), name: "admin", destinations: [{ type: "public", uri: "admin.example.net" }] };
    const ask = vi.fn(async () => "y");
    const { d, calls } = deps(world({ app }), { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT }, { isTTY: true, ask });
    const msg = await refusal(provision({ dryRun: false, appId: APP_ID }, d));
    expect(msg).toContain("does not cover krt.example.net");
    expect(msg).toContain("admin.example.net");
    expect(ask).not.toHaveBeenCalled();
    expect(writes(calls)).toEqual([]);
  });

  it("adopts an application by --app-id once and records it", async () => {
    const t = await tempDeployment(LIVE_SHAPE);
    await writeKeys(t.keys);
    const { d } = deps(
      world({ app: existingApp(), bucket: true, rules: [] }),
      { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
      { isTTY: true, ask: vi.fn(async () => "y") },
    );
    expect(await provision({ dryRun: false, appId: APP_ID }, d)).toBe(0);
    expect(JSON.parse(await readFile(t.state, "utf8"))).toEqual(provisionedState());
  });
});

describe("Managed OAuth redirect URIs (owner's decision of 2026-12-28)", () => {
  const WANT: readonly string[] = OAUTH_CONFIGURATION.dynamic_client_registration.allowed_uris;
  /** A redirect URI the owner added by hand on the dashboard. */
  const OWN = "https://own.example.org/oauth/callback";
  const RULE = {
    id: "expire-staged-uploads",
    conditions: { prefix: "up/" },
    deleteObjectsTransition: { condition: { maxAge: 86400, type: "Age" } },
  };

  /** Managed OAuth as an owner may have set it: other grant values, one toggle off, a field provision does not know. */
  function liveOauth(uris: readonly string[]): NonNullable<AccessApp["oauth_configuration"]> {
    return {
      enabled: true,
      grant: { session_duration: "24h", access_token_lifetime: "5m" },
      dynamic_client_registration: {
        enabled: true,
        allowed_uris: uris,
        allow_any_on_localhost: true,
        allow_any_on_loopback: false,
      },
      device_authorization: { enabled: false },
    };
  }

  function appWith(oauth: AccessApp["oauth_configuration"]): AccessApp {
    const app = currentApp();
    app.oauth_configuration = oauth;
    return app;
  }

  it("has no entry twice", () => {
    expect(new Set(WANT).size).toBe(WANT.length);
    expect(WANT.length).toBeGreaterThan(0);
  });

  it("merges any entries: the live list first, then the missing ones, a wildcard like any other string", () => {
    const oauth = liveOauth([OWN, "https://a.example.net/cb"]);
    for (const want of [["https://*/*"], ["https://a.example.net/cb", "https://b.example.net/*"], [], WANT]) {
      const missing = missingOauthUris(oauth, want);
      expect(missing).toEqual(want.filter((u) => u !== OWN && u !== "https://a.example.net/cb"));
      expect(mergedOauth(oauth, want)).toEqual({
        ...oauth,
        dynamic_client_registration: {
          ...oauth.dynamic_client_registration,
          allowed_uris: [OWN, "https://a.example.net/cb", ...missing],
        },
      });
    }
    // A wildcard the owner set does not stand for the entries it may match: they are still added.
    expect(missingOauthUris(liveOauth(["https://*/*"]), ["https://a.example.net/cb"])).toEqual([
      "https://a.example.net/cb",
    ]);
    // No DCR settings at all: only allowed_uris appears, no toggle is made up.
    expect(mergedOauth({ enabled: true }, ["https://*/*"])).toEqual({
      enabled: true,
      dynamic_client_registration: { allowed_uris: ["https://*/*"] },
    });
    // The settings read are not changed in place.
    expect(oauth.dynamic_client_registration?.allowed_uris).toEqual([OWN, "https://a.example.net/cb"]);
  });

  it("adds the missing URIs without a question, keeps the owner's own, and leaves grant and toggles as read", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const live = [OWN];
    const oauth = liveOauth(live);
    const ask = vi.fn(async () => "n");
    const { d, calls, runs, out } = deps(world({ app: appWith(oauth), bucket: true, rules: [RULE] }), t.env, {
      isTTY: false,
      ask,
    });
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(ask).not.toHaveBeenCalled();
    const put = writes(calls);
    expect(put.map((c) => `${c.method} ${c.path}`)).toEqual([`PUT /accounts/${ACCOUNT}/access/apps/${APP_ID}`]);
    const missing = WANT.filter((u) => !live.includes(u));
    expect((put[0]?.body as Record<string, unknown>)["oauth_configuration"]).toEqual({
      ...oauth,
      dynamic_client_registration: { ...oauth.dynamic_client_registration, allowed_uris: [...live, ...missing] },
    });
    expect(out()).toContain(`~ OAuth redirect URIs: +${missing.length} (added to the live list; none removed)`);
    for (const u of missing) expect(out()).toContain(`              + ${u}`);
    expect(runs).toEqual([]);
  });

  it("shows the missing URIs in a dry run and changes nothing", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const { d, calls, out } = deps(world({ app: appWith(liveOauth([OWN])), bucket: true, rules: [RULE] }), t.env);
    expect(await provision({ dryRun: true }, d)).toBe(0);
    expect(writes(calls)).toEqual([]);
    expect(out()).toContain(`~ OAuth redirect URIs: +${WANT.length} (added to the live list; none removed)`);
    expect(out()).not.toContain(`+ ${OWN}`);
  });

  it("is up to date when every URI is there, the owner's own too, and after its own update", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const merged = mergedOauth(liveOauth([OWN])) as AccessApp["oauth_configuration"];
    expect(missingOauthUris(merged)).toEqual([]);
    const { d, calls, out } = deps(world({ app: appWith(merged), bucket: true, rules: [RULE] }), t.env);
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(writes(calls)).toEqual([]);
    expect(out()).toContain("is up to date");
    expect(out()).not.toContain("OAuth redirect URIs");
  });

  it("turns Managed OAuth on with OAUTH_CONFIGURATION whole when it is off, as before", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const off = { ...liveOauth([OWN]), enabled: false };
    const { d, calls, out } = deps(world({ app: appWith(off), bucket: true, rules: [RULE] }), t.env);
    expect(await provision({ dryRun: false }, d)).toBe(0);
    const put = writes(calls);
    expect(put).toHaveLength(1);
    expect((put[0]?.body as Record<string, unknown>)["oauth_configuration"]).toEqual(OAUTH_CONFIGURATION);
    expect(out()).toContain("~ Managed OAuth with DCR turned on");
    expect(out()).not.toContain("OAuth redirect URIs");
    const app = appWith(off);
    expect(updatedAppBody(app, LIVE_SHAPE as never, false)["oauth_configuration"]).toBe(OAUTH_CONFIGURATION);
  });
});

describe("the owners policy (Q96)", () => {
  async function setup(answer: string, isTTY: boolean) {
    const t = await tempDeployment(
      { ...LIVE_SHAPE, owners: ["owner@example.net", "third@example.net"] },
      provisionedState(),
    );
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
      {
        id: "pol-2",
        name: "temp",
        decision: "allow",
        include: [{ email_domain: { domain: "gmail.com" } }],
        precedence: 2,
      },
      {
        id: "pol-3",
        name: "service",
        decision: "non_identity",
        include: [{ any_valid_service_token: {} }],
        precedence: 3,
      },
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

  it("warns about Access's own CORS settings, which would answer preflights on /mcp and /open/*, and keeps them (decision 120)", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const app = currentApp();
    app["options_preflight_bypass"] = true;
    app["cors_headers"] = {
      allow_all_headers: true,
      allow_all_methods: false,
      allow_all_origins: false,
      allow_credentials: true,
      allowed_headers: [],
      allowed_methods: ["POST"],
      allowed_origins: ["https://other.example.org"],
      max_age: 600,
    };
    const { d, calls, out } = deps(world({ app, bucket: true, rules: [] }), t.env);
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(writes(calls)).toEqual([]);
    expect(out()).toContain("is up to date");
    for (const line of [
      "options_preflight_bypass is true",
      "cors_headers.allow_all_headers is true",
      "cors_headers.allow_credentials is true",
      'cors_headers.allowed_methods is ["POST"]',
      'cors_headers.allowed_origins is ["https://other.example.org"]',
    ]) {
      expect(out()).toContain(`WARNING   Access ${line}`);
    }
    // Off and empty settings, and max_age, are no line.
    expect(out()).not.toContain("allow_all_methods");
    expect(out()).not.toContain("allow_all_origins");
    expect(out()).not.toContain("allowed_headers");
    expect(out()).not.toContain("max_age");
  });

  it("shows no CORS warning for an application with none, or with empty settings", async () => {
    for (const extra of [
      {},
      { options_preflight_bypass: false, cors_headers: { allowed_origins: [], allow_all_origins: false } },
    ]) {
      const t = await tempDeployment(LIVE_SHAPE, provisionedState());
      await writeKeys(t.keys);
      const app = { ...currentApp(), ...extra };
      const { d, out } = deps(world({ app, bucket: true, rules: [] }), t.env);
      expect(await provision({ dryRun: true }, d)).toBe(0);
      expect(out()).not.toContain("WARNING");
    }
  });

  it("changes a reusable owners policy with its own PUT after a yes, and keeps the application's reference", async () => {
    const t = await tempDeployment(
      { ...LIVE_SHAPE, owners: ["owner@example.net", "third@example.net"] },
      provisionedState(),
    );
    await writeKeys(t.keys);
    const app = currentApp();
    // The application's reply does not say the policy is reusable; its own endpoint does.
    app.policies = [{ id: "pol-r", name: "owners", decision: "allow", include: [], precedence: 1 }];
    const reusable = {
      id: "pol-r",
      name: "owners",
      decision: "allow",
      include: [
        { group: { id: "grp-1" } },
        { email: { email: "owner@example.net" } },
        { email: { email: "second@example.net" } },
      ],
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
    const { d, calls, out } = deps(world({ app, reusable: { "pol-r": reusable }, bucket: true, rules: [] }), t.env, {
      isTTY: true,
      ask,
    });
    expect(await provision({ dryRun: false }, d)).toBe(0);
    expect(out()).toContain('the reusable "owners" policy (used by 2 application(s); all of them change)');
    expect(ask).toHaveBeenCalledExactlyOnceWith(
      'Apply the Access changes shown above (the "owners" policy, removing 1 destination(s))? [y/N] ',
    );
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
      include: [
        { group: { id: "grp-1" } },
        { email: { email: "owner@example.net" } },
        { email: { email: "third@example.net" } },
      ],
      exclude: [],
      require: [],
    });
  });

  it("writes the state before the reusable policy's update, so its failure cannot lose an adopted id", async () => {
    const t = await tempDeployment({ ...LIVE_SHAPE, owners: ["owner@example.net", "third@example.net"] });
    await writeKeys(t.keys);
    const app = existingApp();
    app.policies = [{ id: "pol-r", name: "owners", decision: "allow", include: [], precedence: 1 }];
    const reusable = {
      id: "pol-r",
      name: "owners",
      decision: "allow",
      include: [{ email: { email: "owner@example.net" } }],
      reusable: true,
      app_count: 1,
    };
    const handler = api(world({ app, reusable: { "pol-r": reusable }, bucket: true, rules: [] }));
    const f = fakeFetch((call) =>
      call.method === "PUT" && call.path.endsWith("/access/policies/pol-r")
        ? { status: 500, codes: [10001] }
        : handler(call),
    );
    const { d } = deps(
      world(),
      { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT },
      { fetch: f.fetch, isTTY: true, ask: vi.fn(async () => "y") },
    );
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
    const { d, calls } = deps(world({ app, bucket: true, rules: [] }), t.env, {
      isTTY: true,
      ask: vi.fn(async () => "y"),
    });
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
      {
        id: "p",
        name: "owners",
        decision: "allow",
        include: [{ everyone: {} }, { email: { email: "a@example.net" } }],
        precedence: 3,
        reusable: true,
        app_count: 1,
        uid: "p",
      },
      ["b@example.net"],
    );
    expect(body).toEqual({
      name: "owners",
      decision: "allow",
      include: [{ everyone: {} }, { email: { email: "b@example.net" } }],
    });
  });

  it("adds an owners policy after the others when the application has none", () => {
    const app = existingApp();
    app.policies = [{ id: "other", name: "admins", decision: "allow", include: [], precedence: 3 }];
    const body = updatedAppBody(app, { domain: "krt.example.net", owners: ["owner@example.net"] } as never, true);
    expect(body["policies"]).toEqual([
      { id: "other", name: "admins", decision: "allow", include: [], precedence: 3 },
      {
        name: "owners",
        decision: "allow",
        include: [{ email: { email: "owner@example.net" } }],
        exclude: [],
        require: [],
        precedence: 4,
      },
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
      [
        0o600,
        { K_LINK: "short", K_CONTENT: "x".repeat(40), K_VIEW: "x".repeat(40), K_IMAGE: "x".repeat(40) },
        "K_LINK must be",
      ],
      [
        0o600,
        {
          K_LINK: "x".repeat(40),
          K_CONTENT: "x".repeat(40),
          K_VIEW: "x".repeat(40),
          K_IMAGE: "x".repeat(40),
          K_OLD: "y",
        },
        "unknown key K_OLD",
      ],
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

describe("the whole transcript (every printed line, question and change, in order)", () => {
  /** What a run showed and did: temp paths as <dir>; every API call (reads too, so their order is pinned) and wrangler run in order. */
  async function transcript(
    w: World,
    setup: {
      config?: Record<string, unknown>;
      state?: boolean;
      keys?: boolean;
      isTTY?: boolean;
      answer?: string;
      dryRun?: boolean;
      appId?: string;
    },
  ) {
    const t = await tempDeployment(setup.config ?? LIVE_SHAPE, setup.state === false ? undefined : provisionedState());
    if (setup.keys !== false) await writeKeys(t.keys);
    const ask = vi.fn(async (_question: string) => setup.answer ?? "y");
    const env = setup.state === false ? { ...t.env, CLOUDFLARE_ACCOUNT_ID: ACCOUNT } : t.env;
    const { d, calls, runs, lines } = deps(w, env, { isTTY: setup.isTTY ?? true, ask });
    let result: string;
    try {
      result = `exit ${await provision({ dryRun: setup.dryRun ?? false, ...(setup.appId ? { appId: setup.appId } : {}) }, d)}`;
    } catch (e) {
      result = `refused: ${(e as Error).message}`;
    }
    const clean = (s: string): string => s.split(t.dir).join("<dir>");
    return {
      lines: lines.map(clean),
      asks: ask.mock.calls.map((c) => clean(String(c[0]))),
      calls: calls.map((c) => `${c.method} ${c.path}${c.query.size > 0 ? `?${c.query.toString()}` : ""}`),
      runs: runs.map((r) => r.args.join(" ")),
      result: clean(result),
    };
  }
  const rule = {
    id: "expire-staged-uploads",
    conditions: { prefix: "up/" },
    deleteObjectsTransition: { condition: { maxAge: 86400, type: "Age" } },
  };

  it("a new deployment", async () => {
    expect(await transcript(world(), { state: false, keys: false })).toMatchInlineSnapshot(`
      {
        "asks": [],
        "calls": [
          "GET /zones?name=krt.example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /zones?name=example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/organizations",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/apps?page=1&per_page=1000",
          "GET /accounts/0123456789abcdef0123456789abcdef/workers/scripts/kartka-core/secrets",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka",
          "POST /accounts/0123456789abcdef0123456789abcdef/access/apps",
        ],
        "lines": [
          "provision: krt.example.net (Worker kartka-core, account 0123456789abcdef0123456789abcdef)",
          "  zone      example.net",
          "  team      team.cloudflareaccess.com",
          "  access    create self-hosted application "kartka-core-mcp" for krt.example.net/mcp, krt.example.net/open/*",
          "            Managed OAuth with DCR, path-scoped HttpOnly SameSite=Lax cookies, policy "owners": owner@example.net, second@example.net",
          "  keys      generate K_LINK, K_CONTENT, K_VIEW, K_IMAGE into <dir>/secrets/keys.json (mode 600)",
          "  r2        create bucket kartka",
          "  r2        add lifecycle rule expire-staged-uploads: up/ expires after 1 day",
          "  configure write the generated files from the new state",
          "access: created application 12345678-9abc-def0-1234-56789abcdef0",
          "state: wrote <dir>/kartka.state.json",
          "keys: wrote <dir>/secrets/keys.json (mode 600)",
          "REMINDER: copy <dir>/secrets/keys.json into your password manager now. It is the only copy of the keys; losing it means new keys, which revoke every link.",
          "r2: created bucket kartka",
          "r2: added lifecycle rule expire-staged-uploads",
          "configure: wrote 1 file(s)",
          "provision: done. Next: pnpm release",
        ],
        "result": "exit 0",
        "runs": [
          "r2 bucket create kartka",
          "r2 bucket lifecycle add kartka expire-staged-uploads up/ --expire-days 1 --force",
        ],
      }
    `);
  });

  it("a dry run of a new deployment", async () => {
    expect(await transcript(world(), { state: false, keys: false, dryRun: true })).toMatchInlineSnapshot(`
      {
        "asks": [],
        "calls": [
          "GET /zones?name=krt.example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /zones?name=example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/organizations",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/apps?page=1&per_page=1000",
          "GET /accounts/0123456789abcdef0123456789abcdef/workers/scripts/kartka-core/secrets",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka",
        ],
        "lines": [
          "provision: krt.example.net (Worker kartka-core, account 0123456789abcdef0123456789abcdef)",
          "  zone      example.net",
          "  team      team.cloudflareaccess.com",
          "  access    create self-hosted application "kartka-core-mcp" for krt.example.net/mcp, krt.example.net/open/*",
          "            Managed OAuth with DCR, path-scoped HttpOnly SameSite=Lax cookies, policy "owners": owner@example.net, second@example.net",
          "  keys      generate K_LINK, K_CONTENT, K_VIEW, K_IMAGE into <dir>/secrets/keys.json (mode 600)",
          "  r2        create bucket kartka",
          "  r2        add lifecycle rule expire-staged-uploads: up/ expires after 1 day",
          "  configure write the generated files from the new state",
          "dry run: nothing changed",
        ],
        "result": "exit 0",
        "runs": [],
      }
    `);
  });

  it("an application of the older layout, moved to the paths after a yes", async () => {
    expect(await transcript(world({ app: existingApp(), bucket: true, rules: [rule] }), {})).toMatchInlineSnapshot(`
      {
        "asks": [
          "Apply the Access changes shown above (removing 1 destination(s))? [y/N] ",
        ],
        "calls": [
          "GET /zones?name=krt.example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /zones?name=example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/organizations",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka/lifecycle",
          "PUT /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
        ],
        "lines": [
          "provision: krt.example.net (Worker kartka-core, account 0123456789abcdef0123456789abcdef)",
          "  zone      example.net",
          "  team      team.cloudflareaccess.com",
          "  access    update application 12345678-9abc-def0-1234-56789abcdef0 ("kartka-mcp"); the AUD stays",
          "            + destination krt.example.net/mcp",
          "            + destination krt.example.net/open/*",
          "            - destination krt.example.net (Access no longer guards it)",
          "            ~ path_cookie_attribute: null -> true",
          "            ~ same_site_cookie_attribute: null -> "lax"",
          "  keys      adopt <dir>/secrets/keys.json",
          "  r2        bucket kartka exists",
          "  configure write the generated files from the new state",
          "access: updated application 12345678-9abc-def0-1234-56789abcdef0",
          "configure: wrote 1 file(s)",
          "provision: done. Next: pnpm release",
        ],
        "result": "exit 0",
        "runs": [],
      }
    `);
  });

  it("a reusable owners policy and a destination to remove, after a yes", async () => {
    const app = currentApp();
    app.policies = [{ id: "pol-r", name: "owners", decision: "allow", include: [], precedence: 1 }];
    app.destinations = [...(app.destinations ?? []), { type: "public", uri: "krt.example.net/old" }];
    const reusable = {
      id: "pol-r",
      name: "owners",
      decision: "allow",
      include: [{ group: { id: "grp-1" } }, { email: { email: "owner@example.net" } }],
      reusable: true,
      app_count: 2,
    };
    expect(
      await transcript(world({ app, reusable: { "pol-r": reusable }, bucket: true, rules: [] }), {
        config: { ...LIVE_SHAPE, owners: ["owner@example.net", "third@example.net"] },
      }),
    ).toMatchInlineSnapshot(`
      {
        "asks": [
          "Apply the Access changes shown above (the "owners" policy, removing 1 destination(s))? [y/N] ",
        ],
        "calls": [
          "GET /zones?name=krt.example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /zones?name=example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/organizations",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/policies/pol-r",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka/lifecycle",
          "PUT /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
          "PUT /accounts/0123456789abcdef0123456789abcdef/access/policies/pol-r",
        ],
        "lines": [
          "provision: krt.example.net (Worker kartka-core, account 0123456789abcdef0123456789abcdef)",
          "  zone      example.net",
          "  team      team.cloudflareaccess.com",
          "  access    update application 12345678-9abc-def0-1234-56789abcdef0 ("kartka-mcp"); the AUD stays",
          "            - destination krt.example.net/old (Access no longer guards it)",
          "  owners    the reusable "owners" policy (used by 2 application(s); all of them change) differs from kartka.config.json:",
          "            + third@example.net",
          "            = {"group":{"id":"grp-1"}} (not an email; kept)",
          "  WARNING   policy "owners" also admits {"group":{"id":"grp-1"}}: Access admits more than "owners", and anyone it admits can use every MCP tool",
          "  keys      adopt <dir>/secrets/keys.json",
          "  r2        bucket kartka exists",
          "  r2        add lifecycle rule expire-staged-uploads: up/ expires after 1 day",
          "  configure write the generated files from the new state",
          "access: updated application 12345678-9abc-def0-1234-56789abcdef0",
          "access: updated reusable policy pol-r ("owners")",
          "r2: added lifecycle rule expire-staged-uploads",
          "configure: wrote 1 file(s)",
          "provision: done. Next: pnpm release",
        ],
        "result": "exit 0",
        "runs": [
          "r2 bucket lifecycle add kartka expire-staged-uploads up/ --expire-days 1 --force",
        ],
      }
    `);
  });

  it("an application that is up to date, with every warning", async () => {
    const app = currentApp();
    app.policies?.[0]?.include?.push({ everyone: {} });
    app.policies?.push({
      id: "pol-2",
      name: "temp",
      decision: "allow",
      include: [{ email_domain: { domain: "gmail.com" } }],
      precedence: 2,
    });
    app["options_preflight_bypass"] = true;
    app["cors_headers"] = { allow_credentials: true, allowed_origins: ["https://other.example.org"] };
    const changed = { ...rule, conditions: { prefix: "other/" } };
    expect(await transcript(world({ app, bucket: true, rules: [changed] }), {})).toMatchInlineSnapshot(`
      {
        "asks": [],
        "calls": [
          "GET /zones?name=krt.example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /zones?name=example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/organizations",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka/lifecycle",
        ],
        "lines": [
          "provision: krt.example.net (Worker kartka-core, account 0123456789abcdef0123456789abcdef)",
          "  zone      example.net",
          "  team      team.cloudflareaccess.com",
          "  access    application 12345678-9abc-def0-1234-56789abcdef0 is up to date",
          "  WARNING   policy "owners" also admits {"everyone":{}}: Access admits more than "owners", and anyone it admits can use every MCP tool",
          "  WARNING   policy "temp" (allow) admits {"email_domain":{"domain":"gmail.com"}}: Access admits more than "owners", and anyone it admits can use every MCP tool",
          "  WARNING   Access options_preflight_bypass is true: Access then answers or passes CORS preflights on /mcp and /open/*; the Worker's Origin and Sec-Fetch-Site check stays the guard of the owner's token and link requests",
          "  WARNING   Access cors_headers.allow_credentials is true: Access then answers or passes CORS preflights on /mcp and /open/*; the Worker's Origin and Sec-Fetch-Site check stays the guard of the owner's token and link requests",
          "  WARNING   Access cors_headers.allowed_origins is ["https://other.example.org"]: Access then answers or passes CORS preflights on /mcp and /open/*; the Worker's Origin and Sec-Fetch-Site check stays the guard of the owner's token and link requests",
          "  keys      adopt <dir>/secrets/keys.json",
          "  r2        bucket kartka exists",
          "  r2        WARNING: rule expire-staged-uploads exists with other settings; left as it is",
          "  configure write the generated files from the new state",
          "configure: wrote 1 file(s)",
          "provision: done. Next: pnpm release",
        ],
        "result": "exit 0",
        "runs": [],
      }
    `);
  });

  it("an owners change without a terminal, and with a no", async () => {
    const config = { ...LIVE_SHAPE, owners: ["owner@example.net", "third@example.net"] };
    const w = (): World => world({ app: currentApp(), bucket: true, rules: [] });
    expect(await transcript(w(), { config, isTTY: false })).toMatchInlineSnapshot(`
      {
        "asks": [],
        "calls": [
          "GET /zones?name=krt.example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /zones?name=example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/organizations",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka/lifecycle",
        ],
        "lines": [
          "provision: krt.example.net (Worker kartka-core, account 0123456789abcdef0123456789abcdef)",
          "  zone      example.net",
          "  team      team.cloudflareaccess.com",
          "  access    update application 12345678-9abc-def0-1234-56789abcdef0 ("kartka-mcp"); the AUD stays",
          "  owners    the "owners" policy differs from kartka.config.json:",
          "            + third@example.net",
          "            - second@example.net",
          "  keys      adopt <dir>/secrets/keys.json",
          "  r2        bucket kartka exists",
          "  r2        add lifecycle rule expire-staged-uploads: up/ expires after 1 day",
          "  configure write the generated files from the new state",
        ],
        "result": "refused: the "owners" policy must be confirmed and there is no terminal to confirm the change (Q96); run provision in a terminal, or make kartka.config.json match the application. Nothing was changed.",
        "runs": [],
      }
    `);
    expect(await transcript(w(), { config, answer: "n" })).toMatchInlineSnapshot(`
      {
        "asks": [
          "Apply the Access changes shown above (the "owners" policy)? [y/N] ",
        ],
        "calls": [
          "GET /zones?name=krt.example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /zones?name=example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/organizations",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka/lifecycle",
        ],
        "lines": [
          "provision: krt.example.net (Worker kartka-core, account 0123456789abcdef0123456789abcdef)",
          "  zone      example.net",
          "  team      team.cloudflareaccess.com",
          "  access    update application 12345678-9abc-def0-1234-56789abcdef0 ("kartka-mcp"); the AUD stays",
          "  owners    the "owners" policy differs from kartka.config.json:",
          "            + third@example.net",
          "            - second@example.net",
          "  keys      adopt <dir>/secrets/keys.json",
          "  r2        bucket kartka exists",
          "  r2        add lifecycle rule expire-staged-uploads: up/ expires after 1 day",
          "  configure write the generated files from the new state",
        ],
        "result": "refused: the Access changes were not confirmed; nothing was changed",
        "runs": [],
      }
    `);
  });

  it("an adoption by --app-id", async () => {
    expect(
      await transcript(world({ app: existingApp(), bucket: false, rules: [] }), { state: false, appId: APP_ID }),
    ).toMatchInlineSnapshot(`
      {
        "asks": [
          "Apply the Access changes shown above (removing 1 destination(s))? [y/N] ",
        ],
        "calls": [
          "GET /zones?name=krt.example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /zones?name=example.net&account.id=0123456789abcdef0123456789abcdef",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/organizations",
          "GET /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
          "GET /accounts/0123456789abcdef0123456789abcdef/r2/buckets/kartka",
          "PUT /accounts/0123456789abcdef0123456789abcdef/access/apps/12345678-9abc-def0-1234-56789abcdef0",
        ],
        "lines": [
          "provision: krt.example.net (Worker kartka-core, account 0123456789abcdef0123456789abcdef)",
          "  zone      example.net",
          "  team      team.cloudflareaccess.com",
          "  access    update application 12345678-9abc-def0-1234-56789abcdef0 ("kartka-mcp"); the AUD stays",
          "            + destination krt.example.net/mcp",
          "            + destination krt.example.net/open/*",
          "            - destination krt.example.net (Access no longer guards it)",
          "            ~ path_cookie_attribute: null -> true",
          "            ~ same_site_cookie_attribute: null -> "lax"",
          "  keys      adopt <dir>/secrets/keys.json",
          "  r2        create bucket kartka",
          "  r2        add lifecycle rule expire-staged-uploads: up/ expires after 1 day",
          "  configure write the generated files from the new state",
          "access: updated application 12345678-9abc-def0-1234-56789abcdef0",
          "state: wrote <dir>/kartka.state.json",
          "r2: created bucket kartka",
          "r2: added lifecycle rule expire-staged-uploads",
          "configure: wrote 1 file(s)",
          "provision: done. Next: pnpm release",
        ],
        "result": "exit 0",
        "runs": [
          "r2 bucket create kartka",
          "r2 bucket lifecycle add kartka expire-staged-uploads up/ --expire-days 1 --force",
        ],
      }
    `);
  });
});

describe("readWorld reads, plan decides", () => {
  it("reads with GETs only; the plan is made from what was read, with no call", async () => {
    const t = await tempDeployment(LIVE_SHAPE, provisionedState());
    await writeKeys(t.keys);
    const { d, calls, lines } = deps(world({ app: existingApp(), bucket: true, rules: [] }), t.env);
    const read: ReadWorld = await readWorld({ dryRun: false }, d);
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.filter((c) => c.method !== "GET")).toEqual([]);
    expect(lines).toEqual([]);
    const seen = calls.length;
    const p = plan(read);
    expect(calls.length).toBe(seen);
    expect(p).toMatchObject({
      consent: ["removing 1 destination(s)"],
      app: "update",
      reusablePolicy: false,
      keys: false,
      bucket: false,
      rule: true,
    });
    expect(p.lines.at(-1)).toBe("  configure write the generated files from the new state");
    // The same world gives the same plan; a changed world, its own.
    expect(plan(read)).toEqual(p);
    expect(plan({ ...read, keysExist: false, bucket: { exists: false, rule: "missing" } })).toMatchObject({
      keys: true,
      bucket: true,
      rule: true,
    });
    const fresh = plan({ ...read, app: null, owners: undefined, diff: null });
    expect(fresh).toMatchObject({ app: "create", consent: [], reusablePolicy: false });
    expect(fresh.lines).toContain(
      `            Managed OAuth with DCR, path-scoped HttpOnly SameSite=Lax cookies, policy "owners": owner@example.net, second@example.net`,
    );
  });
});
