// pnpm probe (scripts/probe.ts): the flags become the probe's variables, over the environment.
import { describe, expect, it } from "vitest";
import { probeEnv } from "../probe.ts";

describe("probe", () => {
  it("fills the probe's variables from the flags, over the environment, with the example config by default", () => {
    const { env, build } = probeEnv(["--chrome", "/c", "--builds=/b", "--cases", "1,5"], {
      KARTKA_PROBE_BUILDS: "/was",
      KARTKA_FIXTURES: "/fx",
    });
    expect(build).toBe(true);
    expect(env).toEqual({
      KARTKA_CONFIG: "kartka.config.example.json",
      KARTKA_CHROME: "/c",
      KARTKA_PROBE_BUILDS: "/b",
      KARTKA_FIXTURES: "/fx",
      NAV_CASES: "1,5",
    });
    expect(probeEnv(["--tags", "r-1,r-2"], {}).env).toEqual({
      KARTKA_CONFIG: "kartka.config.example.json",
      KARTKA_PROBE_TAGS: "r-1,r-2",
    });
    expect(probeEnv(["--no-build"], { KARTKA_CONFIG: "other.json" })).toEqual({
      env: { KARTKA_CONFIG: "other.json" },
      build: false,
    });
  });

  it("refuses an unknown flag and a flag without its value", () => {
    expect(() => probeEnv(["--chrom", "/c"], {})).toThrow("unknown argument --chrom");
    expect(() => probeEnv(["--dir"], {})).toThrow("--dir needs a value");
    // The old trees of the skew cases are gone: their flags are unknown now (nav-probe.ts refuses their variables).
    expect(() => probeEnv(["--old", "/o"], {})).toThrow("unknown argument --old");
    expect(() => probeEnv(["--old-nav=/o"], {})).toThrow("unknown argument --old-nav");
  });
});
