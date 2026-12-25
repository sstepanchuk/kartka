// scripts/configure.ts (docs/DEV.md 4; decisions Q90-Q98): the config and state files are checked, every default and
// derived value is filled in, the one wrangler template is filled, and the files on disk are what the current config
// gives. Uses the tracked examples and made-up domains, so nothing here knows a real deployment.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { describe, expect, it } from "vitest";
import * as deployed from "../../apps/core/src/generated/deploy.gen.ts";
import * as hosts from "../../packages/site/src/generated/hosts.gen.ts";
import { LINK_RATE_LIMIT, LINK_RATE_PERIOD_S } from "../../apps/core/src/contracts/quotas.ts";
import {
  configPath,
  configure,
  deployModule,
  hostsModule,
  exampleReason,
  fillTemplate,
  loadConfig,
  migrationHint,
  outputs,
  parseConfig,
  parseState,
  REPO_ROOT,
  resolveConfig,
  routes,
  shellHeaders,
  statePath,
  type KartkaConfig,
  type KartkaState,
  type ResolvedConfig,
} from "../configure.ts";

const EXAMPLE_PATH = `${REPO_ROOT}kartka.config.example.json`;
const STATE_EXAMPLE_PATH = `${REPO_ROOT}kartka.state.example.json`;
const example = (): KartkaConfig => JSON.parse(readFileSync(EXAMPLE_PATH, "utf8")) as KartkaConfig;
const exampleState = (): KartkaState => JSON.parse(readFileSync(STATE_EXAMPLE_PATH, "utf8")) as KartkaState;

/** A provisioned state for the made-up zone example.net. */
const realState = (): KartkaState => ({
  accountId: "0123456789abcdef0123456789abcdef",
  zone: "example.net",
  access: {
    appId: "12345678-9abc-def0-1234-56789abcdef0",
    teamDomain: "team.cloudflareaccess.com",
    aud: "ab".repeat(32),
  },
});

/** The live deployment's shape (it kept the names of before Q93), on a made-up domain. */
const LIVE: KartkaConfig = {
  domain: "krt.example.net",
  owners: ["owner@example.net"],
  worker: "kartka-core",
  r2Bucket: "kartka",
  opensDataset: "kartka_opens",
};

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected an error");
}

/** wrangler.jsonc as JSON: every comment in the template is on its own line. */
function parseJsonc(text: string): Record<string, unknown> {
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, "")) as Record<string, unknown>;
}

async function wranglerOf(c: ResolvedConfig): Promise<Record<string, unknown>> {
  const files = await outputs(c, "test.json");
  return parseJsonc(files.find((f) => f.path.endsWith("apps/core/wrangler.jsonc"))?.text ?? "");
}

describe("parseConfig", () => {
  it("takes the example: one domain and the owners, every other key optional", () => {
    const c = parseConfig(example(), "example");
    expect(c).toEqual({ domain: "kartka.example.com", owners: ["owner@example.com"] });
    expect(parseConfig(LIVE, "live")).toEqual(LIVE);
  });

  it("lists every problem at once, unknown keys included", () => {
    const bad = { ...example(), worker: "Kartka Core", owners: [], extra: 1 };
    const msg = errorOf(() => parseConfig(bad, "bad.json"));
    expect(msg).toContain("unknown key extra");
    expect(msg).toContain("worker must be a Worker name");
    expect(msg).toContain("owners must be a non-empty list of lower-case email addresses");
    expect(msg).not.toContain("^[");
  });

  it("refuses values that would break out of JSON, CSP or SQL", () => {
    for (const patch of [
      { domain: 'kartka.example.com"; x' },
      { domain: "kartka.example.com https://evil.example" },
      { domain: "Kartka.example.com" },
      { opensDataset: 'kartka"opens' },
      { r2Bucket: "Kartka" },
      { owners: ['a"@example.com'] },
      { owners: ["Owner@Example.com"] },
      { r2Location: "mars" },
      { secretsFile: "relative/keys.json" },
    ]) {
      expect(() => parseConfig({ ...example(), ...patch }, "bad.json"), JSON.stringify(patch)).toThrow();
    }
  });

  it("needs domain and owners; refuses repeated owners", () => {
    expect(errorOf(() => parseConfig({ owners: ["a@example.com"] }, "x"))).toContain(
      "domain must be a lower-case hostname",
    );
    expect(errorOf(() => parseConfig({ domain: "k.example.com" }, "x"))).toContain("owners must be");
    expect(errorOf(() => parseConfig({ ...example(), owners: ["a@example.com", "a@example.com"] }, "x"))).toContain(
      "must not repeat",
    );
  });

  it("refuses the aliases key of before (item B1; decision 58: there are no aliases), whatever its value", () => {
    for (const aliases of [{}, { "mcp.krt.example.net": "mcp" }, { "img.krt.example.net": "images" }]) {
      expect(errorOf(() => parseConfig({ ...example(), aliases }, "x.json"))).toContain("unknown key aliases");
    }
  });

  it("keeps the keys file outside the repository (Q95)", () => {
    expect(errorOf(() => parseConfig({ ...example(), secretsFile: `${REPO_ROOT}keys.json` }, "x"))).toContain(
      "inside the repository",
    );
    expect(parseConfig({ ...example(), secretsFile: "~/.config/kartka/k.json" }, "x").secretsFile).toBe(
      "~/.config/kartka/k.json",
    );
  });

  it("answers the old shape with the new file it would be, and never takes it", () => {
    const old = {
      workers: { core: "kartka-core", shell: "kartka-shell" },
      zone: "example.net",
      hosts: {
        shell: "krt.example.net",
        mcp: "mcp.krt.example.net",
        content: "u.krt.example.net",
        images: "img.krt.example.net",
      },
      access: { teamDomain: "team.cloudflareaccess.com", aud: "ab".repeat(32) },
      r2Bucket: "kartka",
      opensDataset: "kartka_opens",
    };
    const msg = errorOf(() => parseConfig(old, "kartka.config.json"));
    expect(msg).toContain("old config shape");
    const hint = migrationHint(old) ?? "";
    const suggested = JSON.parse(hint.slice(hint.indexOf("{"))) as Record<string, unknown>;
    // The old MCP and image hosts are not carried over (item B1): the new file names the domain only.
    expect(suggested).toEqual({ domain: "krt.example.net", owners: ["<owner email>"], worker: "kartka-core" });
    // With the owner filled in, the suggestion is a config configure takes.
    expect(() => parseConfig({ ...suggested, owners: ["owner@example.net"] }, "suggested.json")).not.toThrow();
    expect(migrationHint(example())).toBeNull();
  });
});

describe("parseState", () => {
  it("takes the example state and a real one", () => {
    expect(parseState(exampleState(), "x").zone).toBe("example.com");
    expect(parseState(realState(), "x")).toEqual(realState());
  });

  it("lists every problem and refuses unknown keys", () => {
    const msg = errorOf(() =>
      parseState(
        {
          ...realState(),
          accountId: "x",
          access: { ...realState().access, aud: "short", teamDomain: "t.example.com" },
          more: 1,
        },
        "s.json",
      ),
    );
    for (const part of [
      "accountId",
      "access.aud must be 64",
      "access.teamDomain",
      "unknown key more",
      "pnpm provision",
    ]) {
      expect(msg).toContain(part);
    }
  });
});

describe("resolveConfig", () => {
  it("derives the content host and fills every default", () => {
    const r = resolveConfig(parseConfig(example(), "x"), exampleState(), true);
    expect(r.hosts).toEqual({ shell: "kartka.example.com", content: "u.kartka.example.com" });
    expect([r.worker, r.r2Bucket, r.opensDataset, r.r2Location]).toEqual(["kartka", "kartka", "kartka_opens", null]);
    expect(Object.keys(r).sort()).toEqual([
      "domain",
      "hosts",
      "opensDataset",
      "owners",
      "r2Bucket",
      "r2Location",
      "secretsFile",
      "state",
      "worker",
    ]);
    expect(r.secretsFile).toBe(`${homedir()}/.config/kartka/kartka.example.com.secrets.json`);
  });

  it("keeps the overrides of the live shape", () => {
    const r = resolveConfig(LIVE, realState());
    expect(r.hosts).toEqual({ shell: "krt.example.net", content: "u.krt.example.net" });
    expect(r.worker).toBe("kartka-core");
    expect(routes(r).map((x) => x.pattern)).toEqual(["krt.example.net", "u.krt.example.net"]);
  });

  it("needs the domain in the provisioned zone, but not with the example state", () => {
    expect(errorOf(() => resolveConfig({ ...LIVE, domain: "krt.example.org" }, realState()))).toContain(
      "not in zone example.net",
    );
    expect(resolveConfig({ ...LIVE, domain: "krt.example.org" }, exampleState(), true).domain).toBe("krt.example.org");
  });
});

describe("fillTemplate", () => {
  it("fills nested keys and refuses unknown or malformed placeholders", () => {
    const v = { a: "1", b: { c: "2" } };
    expect(fillTemplate('"{{a}}" {{b.c}}', v, "t")).toBe('"1" 2');
    expect(errorOf(() => fillTemplate("{{b.nope}}", v, "t"))).toContain("unknown placeholder {{b.nope}}");
    expect(errorOf(() => fillTemplate("{{b}}", v, "t"))).toContain("unknown placeholder {{b}}");
    expect(errorOf(() => fillTemplate("{{b-c}}", v, "t"))).toContain("placeholder is left");
  });
});

describe("outputs", () => {
  it("writes one wrangler config, the shell's _headers, deploy.gen.ts and site's hosts.gen.ts, all filled", async () => {
    const c = resolveConfig(parseConfig(example(), "x"), exampleState(), true);
    const files = await outputs(c, "kartka.config.example.json");
    expect(files.map((f) => f.path.slice(REPO_ROOT.length)).sort()).toEqual([
      "apps/core/src/generated/deploy.gen.ts",
      "apps/core/wrangler.jsonc",
      "apps/shell/static/_headers",
      "packages/site/src/generated/hosts.gen.ts",
    ]);
    for (const f of files) {
      expect(f.text).not.toContain("{{");
      expect(f.text.startsWith(f.path.endsWith("_headers") ? "# Generated" : "// Generated")).toBe(true);
    }
    const w = await wranglerOf(c);
    expect(w["name"]).toBe("kartka");
    expect(w["routes"]).toEqual([
      { pattern: "kartka.example.com", custom_domain: true },
      { pattern: "u.kartka.example.com", custom_domain: true },
    ]);
    // The shell's files, behind the Worker's Host gate (src/index.ts).
    expect(w["assets"]).toEqual({
      directory: "../shell/static",
      binding: "ASSETS",
      run_worker_first: true,
      not_found_handling: "none",
      html_handling: "auto-trailing-slash",
    });
    expect(w["secrets"]).toEqual({ required: ["K_LINK", "K_CONTENT", "K_VIEW", "K_IMAGE"] });
    expect(w["vars"]).toEqual({ ACCESS_TEAM_DOMAIN: "example-team.cloudflareaccess.com", ACCESS_AUD: "0".repeat(64) });
    // LINK_RATE from the quota table (U4): no number typed in the template.
    expect(w["ratelimits"]).toEqual([
      { name: "LINK_RATE", namespace_id: "1001", simple: { limit: LINK_RATE_LIMIT, period: LINK_RATE_PERIOD_S } },
    ]);
    expect(readFileSync(`${REPO_ROOT}apps/core/wrangler.template.jsonc`, "utf8")).toContain(
      '"simple": {{linkRate}} }]',
    );
  });

  it("the live shape keeps its Worker name, Durable Objects, bucket and dataset, and routes its two hosts", async () => {
    const w = await wranglerOf(resolveConfig(LIVE, realState()));
    expect(w["name"]).toBe("kartka-core");
    expect(w["routes"]).toEqual(
      ["krt.example.net", "u.krt.example.net"].map((pattern) => ({ pattern, custom_domain: true })),
    );
    // Exactly what kartka-core had before Q93: the DO namespaces and stored data stay. No script_name any more.
    expect(w["durable_objects"]).toEqual({
      bindings: [
        { name: "ARTIFACT", class_name: "ArtifactDO" },
        { name: "SPACE", class_name: "SpaceDO" },
      ],
    });
    expect(w["migrations"]).toEqual([{ tag: "v1", new_sqlite_classes: ["ArtifactDO", "SpaceDO"] }]);
    expect(w["r2_buckets"]).toEqual([{ binding: "BUCKET", bucket_name: "kartka" }]);
    expect(w["analytics_engine_datasets"]).toEqual([{ binding: "OPENS", dataset: "kartka_opens" }]);
    expect(w["vars"]).toEqual({ ACCESS_TEAM_DOMAIN: "team.cloudflareaccess.com", ACCESS_AUD: "ab".repeat(32) });
  });

  it("gives the module code imports, with the same shell profile as _headers", async () => {
    const c = resolveConfig(LIVE, realState());
    const text = deployModule(c, "kartka.config.json");
    expect(text).toContain('export const WORKER = "kartka-core";');
    expect(text).toContain('export const ZONE = "example.net";');
    // The hosts are site's (hostsModule), not the Worker module's.
    expect(text).not.toContain("HOST");
    expect(hostsModule(c, "kartka.config.json")).toContain(
      'export const HOST = {\n  "shell": "krt.example.net",\n  "content": "u.krt.example.net",\n} as const;',
    );
    // No alias table (item B1).
    expect(text).not.toContain("ALIASES");
    expect(text).toContain('export const OPENS_DATASET = "kartka_opens";');
    const csp = shellHeaders(c.hosts)["Content-Security-Policy"] ?? "";
    expect(csp).toContain("connect-src 'self' wss://krt.example.net;");
    expect(csp).toContain("frame-src https://u.krt.example.net;");
    expect(text).toContain(JSON.stringify(csp));
    // The shell page severs any opener of another origin (ARCHITECTURE 10.1): nothing of the shell needs one.
    expect(shellHeaders(c.hosts)["Cross-Origin-Opener-Policy"]).toBe("same-origin");
    const headers = (await outputs(c, "x")).find((f) => f.path.endsWith("_headers"))?.text ?? "";
    for (const [k, v] of Object.entries(shellHeaders(c.hosts))) expect(headers).toContain(`\n  ${k}: ${v}\n`);
  });
});

describe("the generated files on disk", () => {
  it("match the config and state this run reads", async () => {
    const { config, paths } = await loadConfig();
    expect(paths.config).toBe(configPath());
    expect(paths.state).toBe(statePath(paths.config));
    for (const f of await outputs(config, paths.config.slice(paths.config.lastIndexOf("/") + 1))) {
      expect(readFileSync(f.path, "utf8"), f.path).toBe(f.text);
    }
    expect(hosts.HOST).toEqual(config.hosts);
    expect(Object.keys(hosts)).toEqual(["HOST"]);
    expect(deployed.WORKER).toEqual(config.worker);
    expect(Object.keys(deployed).sort()).toEqual([
      "ACCESS",
      "OPENS_DATASET",
      "R2_BUCKET",
      "SHELL_HEADERS",
      "WORKER",
      "ZONE",
    ]);
    expect(deployed.SHELL_HEADERS).toEqual(shellHeaders(config.hosts));
  });

  it("the example config always takes the example state", () => {
    expect(statePath(EXAMPLE_PATH, {})).toBe(STATE_EXAMPLE_PATH);
    expect(statePath(EXAMPLE_PATH, { KARTKA_STATE: "s.json" })).toBe(`${REPO_ROOT}s.json`);
  });
});

describe("the example config or state never reaches a deploy", () => {
  const paths = { config: "/x/kartka.config.json", state: "/x/kartka.state.json" };

  it("spots the example by file name, all-zero AUD or example domain", () => {
    const fake = resolveConfig(parseConfig(example(), "x"), exampleState(), true);
    expect(exampleReason(fake, { config: EXAMPLE_PATH, state: STATE_EXAMPLE_PATH })).toContain(
      "kartka.config.example.json",
    );
    expect(exampleReason(fake, { ...paths, state: STATE_EXAMPLE_PATH })).toContain("pnpm provision");
    expect(exampleReason(fake, paths)).toContain("access.aud is all zeros");
    const real = resolveConfig(LIVE, realState());
    expect(exampleReason({ ...real, domain: "k.example.com" }, paths)).toContain("example.com");
    expect(exampleReason(real, paths)).toBeNull();
  });

  it("is refused by wrangler's build hook unless KARTKA_ALLOW_EXAMPLE=1", async () => {
    // Refused before any file is written, so the files on disk stay as the current config made them.
    await expect(configure({ fromWrangler: true, path: EXAMPLE_PATH, env: {} })).rejects.toThrow(
      /KARTKA_ALLOW_EXAMPLE=1/,
    );
  });
});
