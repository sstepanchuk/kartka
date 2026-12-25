// pnpm sameness (scripts/sameness.ts): the logical names of hashed files, the golden directories, the compare, the
// baseline's format, the Worker bundle.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BASELINE,
  compare,
  EXAMPLE_CONFIG,
  formatBaseline,
  goldenFiles,
  snapshot,
  staticKey,
  type Baseline,
  WORKER_KEY,
  workerBundle,
} from "../sameness.ts";

describe("sameness", () => {
  it("names a served file without the content hash in its name", () => {
    expect(staticKey("share.506eb136.js")).toBe("share.js");
    expect(staticKey("share.bd3a48f3.css")).toBe("share.css");
    expect(staticKey("l-uk.ab42e3e8.json")).toBe("l-uk.json");
    expect(staticKey("s-zh.21c12ea1.json")).toBe("s-zh.json");
    for (const name of ["shell.js", "index.html", "_headers", "l-uk.json", "share.js"])
      expect(staticKey(name)).toBe(name);
  });

  it("takes the data in directories named *golden* or record, never the .ts beside it", () => {
    const root = mkdtempSync(join(tmpdir(), "kartka-same-"));
    try {
      for (const f of [
        "apps/x/test/golden/a.txt",
        "apps/x/test/golden/h.ts",
        "apps/x/test/do/compat-golden/b.json",
        "apps/x/test/browser/record/c.json",
        "apps/x/test/other/d.txt",
        "apps/x/test/golden/.gitattributes",
      ]) {
        mkdirSync(dirname(join(root, f)), { recursive: true });
        writeFileSync(join(root, f), "x");
      }
      expect(goldenFiles(root).map((p) => p.slice(root.length + 1))).toEqual([
        "apps/x/test/browser/record/c.json",
        "apps/x/test/do/compat-golden/b.json",
        "apps/x/test/golden/a.txt",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a changed, a new and a missing entry, sorted", () => {
    const e = (sha256: string, bytes = 1) => ({ bytes, sha256 });
    expect(compare({ a: e("1"), b: e("2"), c: e("3") }, { a: e("1"), b: e("9", 2), d: e("4") })).toEqual([
      { key: "b", was: e("2"), now: e("9", 2) },
      { key: "c", was: e("3"), now: null },
      { key: "d", was: null, now: e("4") },
    ]);
  });

  it("writes one entry a line and reads back the same", () => {
    const b: Baseline = {
      config: EXAMPLE_CONFIG,
      files: { "z.js": { bytes: 2, sha256: "bb" }, "a.js": { bytes: 1, sha256: "aa" } },
    };
    const text = formatBaseline(b);
    expect(text.split("\n")[3]).toBe('    "a.js": {"bytes":1,"sha256":"aa"},');
    expect(JSON.parse(text)).toEqual(b);
  });

  it("the committed baseline is for the example config, and a snapshot of this tree has its shape", async () => {
    // Not a compare: a rewrite may change hashes (pnpm sameness says so); only the coordinator re-records.
    const base = JSON.parse(readFileSync(BASELINE, "utf8")) as Baseline;
    expect(base.config).toBe(EXAMPLE_CONFIG);
    const now = await snapshot();
    const keys = [
      "apps/shell/static/shell.js",
      "apps/shell/static/share.js",
      "apps/core/src/generated/rt.gen.ts#default",
      "apps/core/wrangler.jsonc",
      WORKER_KEY,
    ];
    for (const key of keys) {
      expect(base.files[key], key).toBeDefined();
      expect(now[key], key).toBeDefined();
    }
  });

  it("bundles the Worker without esbuild's path line before each module, and the same way twice", async () => {
    const a = await workerBundle();
    expect(a).toContain("export {");
    expect(a).not.toMatch(/^\s*\/\/ \S*(apps|packages|node_modules)\/\S+\.(m?[jt]s|json)$/m);
    expect(await workerBundle()).toBe(a);
  });
});
