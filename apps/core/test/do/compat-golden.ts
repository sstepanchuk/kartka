/// <reference types="vite/client" />
// Golden files of the phase-0 safety net (the storage goldens, CODEMAP 8): the storage and engine goldens under
// test/do/compat-golden/ and test/view/golden/. A golden pins the output of the release code exactly; a refactor
// that keeps behaviour keeps every file byte-equal.
//
// Compare (default): each test file hands in its golden files through `import.meta.glob(..., { query: "?raw" })`,
// so the bytes are read when Vite loads the test, and a missing file fails the test (it is never written quietly).
//
// Write: `VITE_KARTKA_GOLDEN_WRITE=1` rewrites every golden the run reaches and passes. Only VITE_-prefixed
// variables reach the tests in workerd (plain KARTKA_GOLDEN_WRITE does not), so the switch carries the prefix:
//   cd apps/core && VITE_KARTKA_GOLDEN_WRITE=1 npx vitest run test/do/compat-*.test.ts test/view/golden/
// The files are written on the host through the vitest plugin's loopback service, the same route vitest's own file
// snapshots take. Review the diff (git diff) before committing: a changed golden is a changed behaviour.

import { env } from "cloudflare:workers";
import { expect } from "vitest";
import { expectBites, flipLeaf, swapKeys } from "../support/teeth.ts";

const ENV = import.meta.env as Record<string, string | undefined>;

/** True when this run rewrites the goldens instead of comparing them. */
export const GOLDEN_WRITE = ENV["VITE_KARTKA_GOLDEN_WRITE"] === "1" || ENV["KARTKA_GOLDEN_WRITE"] === "1";

type Loopback = { fetch(url: string, init?: RequestInit): Promise<Response> };

/** The plugin's host service; its /snapshot route reads and writes host files (vitest file snapshots use it). */
function loopback(): Loopback {
  const svc = (env as unknown as Record<string, Loopback | undefined>)["__VITEST_POOL_WORKERS_LOOPBACK_SERVICE"];
  if (svc === undefined)
    throw new Error("golden: the vitest plugin's loopback service is missing; cannot write goldens");
  return svc;
}

function dirOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/"));
}

/** JSON as the goldens hold it: two-space indent, one final newline. Key order is the value's own. */
export function goldenJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** The same value with every object's keys sorted (for stores whose key order carries no meaning). */
export function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const o = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(o)
        .sort()
        .map((k) => [k, sortKeys(o[k])]),
    );
  }
  return value;
}

/**
 * A matcher for one directory of goldens. `files` is the eager raw glob of that directory, written in the test file
 * (`import.meta.glob("./compat-golden/*", { query: "?raw", import: "default", eager: true })`); `dir` is the same
 * directory relative to the test file ("./compat-golden").
 */
export function goldens(files: Record<string, string>, dir: string): (name: string, text: string) => Promise<void> {
  return async (name, text) => {
    const key = `${dir}/${name}`;
    if (GOLDEN_WRITE) {
      const testPath = expect.getState().testPath;
      if (testPath === undefined) throw new Error("golden: no test path");
      const path = `${dirOf(testPath)}/${key.replace(/^\.\//, "")}`;
      const res = await loopback().fetch(`http://placeholder/snapshot?path=${encodeURIComponent(path)}`, {
        method: "PUT",
        body: text,
      });
      if (res.status !== 204) throw new Error(`golden: writing ${path} answered ${res.status}`);
      return;
    }
    const want = files[key];
    if (want === undefined)
      throw new Error(`golden ${key} is missing; write it with VITE_KARTKA_GOLDEN_WRITE=1 (see compat-golden.ts)`);
    expect(text, `golden ${key} (rewrite with VITE_KARTKA_GOLDEN_WRITE=1 only for an approved change)`).toBe(want);
  };
}

/**
 * The mutation check of one golden (P0.4 additions): the value, rendered as the test renders it, equals the stored
 * file; the same value with two keys swapped or one leaf changed, rendered the same way, does not. `keyOrder: false`
 * for a render that sorts keys (key order carries no meaning there, so a swap does not count). No check when writing.
 */
export function bites(
  files: Record<string, string>,
  dir: string,
): (name: string, value: unknown, render?: (v: unknown) => string, opts?: { keyOrder?: boolean }) => void {
  return (name, value, render = goldenJson, opts = {}) => {
    if (GOLDEN_WRITE) return;
    const mutants: Record<string, string> = { "one leaf changed": render(flipLeaf(value)) };
    if (opts.keyOrder !== false) mutants["two keys swapped"] = render(swapKeys(value));
    expectBites(`${dir}/${name}`, files[`${dir}/${name}`], render(value), mutants);
  };
}
