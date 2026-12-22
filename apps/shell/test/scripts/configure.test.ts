// scripts/configure.ts (docs/DEV.md 4): the config file is checked, every template is filled, and the files on disk
// are what the current config gives. Uses the tracked example, so nothing here knows a real deployment.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as deployed from "../../../core/src/generated/deploy.gen.ts";
import {
  configPath,
  configure,
  deployModule,
  exampleReason,
  fillTemplate,
  outputs,
  parseConfig,
  REPO_ROOT,
  type KartkaConfig,
} from "../../../../scripts/configure.ts";

const EXAMPLE_PATH = `${REPO_ROOT}kartka.config.example.json`;
const example = (): KartkaConfig => JSON.parse(readFileSync(EXAMPLE_PATH, "utf8")) as KartkaConfig;

function errorOf(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected an error");
}

describe("parseConfig", () => {
  it("takes the example, whose values are clearly fake", () => {
    const c = parseConfig(example(), "example");
    expect(c.hosts.shell.endsWith(".example.com")).toBe(true);
    expect(c.workers).toEqual({ core: "kartka-core", shell: "kartka-shell" });
  });

  it("lists every problem at once", () => {
    const bad = {
      ...example(),
      workers: { core: "Kartka Core", shell: "kartka-shell" },
      access: { teamDomain: "team.example.com", aud: "short" },
      extra: 1,
    };
    const msg = errorOf(() => parseConfig(bad, "bad.json"));
    expect(msg).toContain("unknown key extra");
    expect(msg).toContain("workers.core");
    expect(msg).toContain("access.teamDomain");
    expect(msg).toContain("access.aud");
  });

  it("refuses values that would break out of JSON, CSP or SQL", () => {
    for (const patch of [
      { hosts: { ...example().hosts, shell: 'kartka.example.com"; x' } },
      { hosts: { ...example().hosts, content: "u.kartka.example.com https://evil.example" } },
      { opensDataset: 'kartka"opens' },
      { r2Bucket: "Kartka" },
    ]) {
      expect(() => parseConfig({ ...example(), ...patch }, "bad.json")).toThrow();
    }
  });

  it("names nested keys without a stray dot and explains each rule in words", () => {
    const msg = errorOf(() => parseConfig({ zone: "x" }, "bad.json"));
    expect(msg).toContain("workers must be an object");
    expect(msg).toContain("access must be an object");
    expect(msg).not.toMatch(/\w\. must/);
    const aud = errorOf(() => parseConfig({ ...example(), access: { ...example().access, aud: "short" } }, "x"));
    expect(aud).toContain('access.aud must be 64 lower-case hex characters');
    expect(aud).not.toContain("^[");
  });

  it("needs four distinct hosts in the zone and two distinct Workers", () => {
    const e = example();
    expect(errorOf(() => parseConfig({ ...e, hosts: { ...e.hosts, mcp: e.hosts.shell } }, "x"))).toContain("must differ");
    expect(errorOf(() => parseConfig({ ...e, zone: "example.org" }, "x"))).toContain("not in zone");
    expect(errorOf(() => parseConfig({ ...e, workers: { core: "a", shell: "a" } }, "x"))).toContain("must differ");
  });

  it("requires hosts.images: present, a hostname, in the zone and unlike the other three", () => {
    const e = example();
    const { images: _, ...three } = e.hosts;
    expect(errorOf(() => parseConfig({ ...e, hosts: three }, "x"))).toContain("hosts.images must be a lower-case hostname");
    expect(errorOf(() => parseConfig({ ...e, hosts: { ...e.hosts, images: "img.kartka.example.com/*" } }, "x"))).toContain(
      "hosts.images",
    );
    expect(errorOf(() => parseConfig({ ...e, hosts: { ...e.hosts, images: "img.example.org" } }, "x"))).toContain(
      "host img.example.org is not in zone example.com",
    );
    for (const other of [e.hosts.shell, e.hosts.mcp, e.hosts.content]) {
      expect(errorOf(() => parseConfig({ ...e, hosts: { ...e.hosts, images: other } }, "x"))).toContain(
        "hosts.shell, hosts.mcp, hosts.content and hosts.images must differ",
      );
    }
  });
});

describe("fillTemplate", () => {
  it("fills nested keys and refuses unknown or malformed placeholders", () => {
    const c = example();
    expect(fillTemplate('"{{hosts.mcp}}" {{r2Bucket}}', c, "t")).toBe(`"${c.hosts.mcp}" ${c.r2Bucket}`);
    expect(errorOf(() => fillTemplate("{{hosts.nope}}", c, "t"))).toContain("unknown placeholder {{hosts.nope}}");
    expect(errorOf(() => fillTemplate("{{hosts-mcp}}", c, "t"))).toContain("placeholder is left");
  });
});

describe("outputs", () => {
  it("fills every template completely, with the config's values only", async () => {
    const c = parseConfig(example(), "example");
    const files = await outputs(c, "kartka.config.example.json");
    expect(files.map((f) => f.path.slice(REPO_ROOT.length)).sort()).toEqual([
      "apps/core/src/generated/deploy.gen.ts",
      "apps/core/wrangler.jsonc",
      "apps/shell/static/_headers",
      "apps/shell/wrangler.jsonc",
    ]);
    for (const f of files) {
      expect(f.text).not.toContain("{{");
      expect(f.text.startsWith(f.path.endsWith("_headers") ? "# Generated" : "// Generated")).toBe(true);
    }
    const core = files.find((f) => f.path.endsWith("apps/core/wrangler.jsonc"))?.text ?? "";
    const shell = files.find((f) => f.path.endsWith("apps/shell/wrangler.jsonc"))?.text ?? "";
    expect(core).toContain(`"name": "${c.workers.core}"`);
    expect(core).toContain(`{ "pattern": "${c.hosts.mcp}", "custom_domain": true }`);
    expect(core).toContain(`{ "pattern": "${c.hosts.images}", "custom_domain": true }`);
    expect(core).toContain('"secrets": { "required": ["K_LINK", "K_CONTENT", "K_VIEW", "K_IMAGE"] }');
    // The proxy is kartka-core's alone: the shell neither serves the host nor holds the key.
    expect(shell).not.toContain(c.hosts.images);
    expect(shell).not.toContain("K_IMAGE");
    expect(core).toContain(`"ACCESS_AUD": "${c.access.aud}"`);
    expect(shell).toContain(`"script_name": "${c.workers.core}"`);
    // Stored data depends on these; the config must never reach them.
    expect(core).toContain('"migrations": [{ "tag": "v1", "new_sqlite_classes": ["ArtifactDO", "SpaceDO"] }]');
  });

  it("gives the module code imports", () => {
    const text = deployModule(parseConfig(example(), "example"), "kartka.config.example.json");
    expect(text).toContain('export const HOST = {\n  shell: "kartka.example.com",');
    expect(text).toContain('export const OPENS_DATASET = "kartka_opens";');
    expect(text).toContain('  images: "img.kartka.example.com",\n} as const;');
  });
});

describe("the generated files on disk", () => {
  it("match the config this run reads", async () => {
    const path = configPath();
    const c = parseConfig(JSON.parse(readFileSync(path, "utf8")), path);
    for (const f of await outputs(c, path.slice(path.lastIndexOf("/") + 1))) {
      expect(readFileSync(f.path, "utf8"), f.path).toBe(f.text);
    }
    expect(deployed.HOST).toEqual(c.hosts);
    expect(deployed.WORKER).toEqual(c.workers);
  });
});

describe("the example config never reaches a deploy", () => {
  const real = (): KartkaConfig => {
    const e = example();
    return {
      ...e,
      zone: "deploy.test",
      hosts: { shell: "k.deploy.test", mcp: "mcp.k.deploy.test", content: "u.k.deploy.test", images: "img.k.deploy.test" },
      access: { ...e.access, aud: "ab".repeat(32) },
    };
  };

  it("spots the example by file name, all-zero AUD or example zone", () => {
    expect(exampleReason(example(), EXAMPLE_PATH)).toContain("kartka.config.example.json");
    expect(exampleReason(example(), "/x/copy.json")).toContain("access.aud is all zeros");
    expect(exampleReason({ ...real(), zone: "example.com" }, "/x/copy.json")).toContain("example.com");
    expect(exampleReason(real(), "/x/kartka.config.json")).toBeNull();
  });

  it("is refused by wrangler's build hook unless KARTKA_ALLOW_EXAMPLE=1", async () => {
    // Refused before any file is read or written, so the files on disk stay as the current config made them.
    await expect(configure({ fromWrangler: true, path: EXAMPLE_PATH, env: {} })).rejects.toThrow(/KARTKA_ALLOW_EXAMPLE=1/);
  });
});
