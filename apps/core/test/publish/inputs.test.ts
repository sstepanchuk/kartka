// The publish inputs (publish/inputs.ts; ARCHITECTURE 9.3): prepareFiles decodes, types, hashes and sorts the
// inline files, scans every file that is not media for secrets, and refuses too much in one call.
import { describe, expect, it } from "vitest";
import {
  isBinaryType,
  prepareFiles as prepareWith,
  PUBLISH_TOTAL_MAX_BYTES,
  type FileInput,
  type InlineFile,
} from "../../src/publish/inputs.ts";
import type { Refused } from "../../src/publish/refusal.ts";
import { encodeBase64 } from "../../src/lib/bytes.ts";
import { keepAllCleaner } from "../support/deps.ts";

/** The refusal that prepareFiles below rejects with; a call that succeeds fails the test. */
async function failure(p: Promise<unknown>): Promise<Refused> {
  try {
    await p;
  } catch (e) {
    if (typeof e === "object" && e !== null && (e as Refused).ok === false) return e as Refused;
    throw e;
  }
  throw new Error("expected a refusal");
}

/** prepareFiles with a cleaner that keeps everything; every entry here is inline. A refusal rejects (failure()). */
async function prepareFiles(files: readonly FileInput[]): Promise<InlineFile[]> {
  const out = await prepareWith(files, keepAllCleaner);
  if (!out.ok) throw out;
  return out.files.map((f) => {
    if (f.source !== "inline") throw new Error(`${f.path} is not inline`);
    return f;
  });
}

describe("prepareFiles", () => {
  it("decodes, types, hashes and sorts by code unit", async () => {
    const files = await prepareFiles([
      { path: "index.html", text: "<p>é</p>" },
      { path: "Z.css", text: "p{}" },
      { path: "a/b.png", base64: encodeBase64(new Uint8Array([1, 2, 3])) },
    ]);
    expect(files.map((f) => f.path)).toEqual(["Z.css", "a/b.png", "index.html"]);
    const html = files[2];
    expect(html?.type).toBe("text/html; charset=utf-8");
    expect(html?.bytes.byteLength).toBe(9);
    expect(html?.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(files[1]?.text).toBeNull();
    expect(Array.from(files[1]?.bytes ?? [])).toEqual([1, 2, 3]);
  });

  it("scans text files given as base64 and rejects too much in total", async () => {
    const leaky = encodeBase64(new TextEncoder().encode("const k = 'AKIAIOSFODNN7EXAMPLE';"));
    const e = await failure(
      prepareFiles([
        { path: "index.html", text: "x" },
        { path: "app.js", base64: leaky },
      ]),
    );
    expect(e.error).toBe("secret_detected");
    const big = "x".repeat(2 * 1024 * 1024);
    const many = Array.from({ length: 6 }, (_, i) => ({ path: `f${i}.txt`, text: big }));
    const t = await failure(prepareFiles([{ path: "index.html", text: "x" }, ...many]));
    expect(t.error).toBe("too_large");
    expect(PUBLISH_TOTAL_MAX_BYTES).toBe(10 * 1024 * 1024);
    const count = Array.from({ length: 101 }, (_, i) => ({ path: `f${i}.txt`, text: "" }));
    expect((await failure(prepareFiles(count))).error).toBe("too_large");
  });
});

describe("prepareFiles secret scan of base64 files", () => {
  it("scans every file that is not known media, whatever its extension; images are only name-checked", async () => {
    const leak = encodeBase64(
      new TextEncoder().encode("AWS_SECRET_ACCESS_KEY=abcd1234abcd1234\nkey = AKIAIOSFODNN7EXAMPLE\n"),
    );
    for (const path of ["config.yaml", "creds.conf", "secrets", "settings.ini", "deploy.sh", "app.ts"]) {
      const e = await failure(
        prepareFiles([
          { path: "index.html", text: "x" },
          { path, base64: leak },
        ]),
      );
      expect(e.error, path).toBe("secret_detected");
    }
    // Media bytes are not text; a PNG that happens to contain the pattern is accepted.
    const png = await prepareFiles([
      { path: "index.html", text: "x" },
      { path: "a.png", base64: leak },
    ]);
    expect(png.map((f) => f.path)).toEqual(["a.png", "index.html"]);
    expect(isBinaryType("image/png")).toBe(true);
    expect(isBinaryType("image/svg+xml")).toBe(false);
    expect(isBinaryType("application/octet-stream")).toBe(false);
  });
});
