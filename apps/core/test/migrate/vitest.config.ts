// The offline rehearsal of a storage migration (CODEMAP 8): every storage compat file of
// test/do/ (the frozen seed of P0.4 for the read direction, and the write scenario) runs with the item's migration
// lists, and reads its dumps through the item's release view; the goldens must stay byte-equal. No golden is
// written here: a run with VITE_KARTKA_GOLDEN_WRITE is refused.
//
//   cd apps/core && KARTKA_CONFIG=../../kartka.config.example.json VITE_KARTKA_REHEARSE=<item> \
//     npx vitest run --config test/migrate/vitest.config.ts
//
// <item> is a file name of test/migrate/items/ (noop proves the harness). The root `pnpm build` must have run.
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import base from "../../vitest.config.ts";

const CORE = resolve(import.meta.dirname, "../..");
const DO_TESTS = resolve(CORE, "test/do");

if (!process.env["VITE_KARTKA_REHEARSE"])
  throw new Error("rehearse: set VITE_KARTKA_REHEARSE=<item> (a file name of test/migrate/items/)");
if (process.env["VITE_KARTKA_GOLDEN_WRITE"] || process.env["KARTKA_GOLDEN_WRITE"])
  throw new Error("rehearse: compares only; goldens are never written here");

/** Hands the storage compat files compat-view.ts where they import ./compat-support.ts. */
const releaseView: Plugin = {
  name: "kartka-rehearse-release-view",
  enforce: "pre",
  resolveId(id, importer) {
    if (id !== "./compat-support.ts" || importer === undefined || resolve(importer, "..") !== DO_TESTS) return null;
    return resolve(import.meta.dirname, "compat-view.ts");
  },
};

export default defineConfig({
  ...base,
  root: CORE,
  plugins: [...(base.plugins ?? []), releaseView],
  test: { ...base.test, include: ["test/do/compat-*.test.ts"], setupFiles: ["test/migrate/setup.ts"] },
});
