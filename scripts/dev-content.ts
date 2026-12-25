// `pnpm dev:content` (docs/DEV.md 3): a second local copy of the Worker that answers as the content host
// (u.<domain>: agent content and the image proxy under /img/). wrangler dev presents every request under the Worker's
// first route (the domain), so this copy names the content host as the upstream; `pnpm dev` serves the domain. Its
// own Worker name keeps it from taking the main copy's place in the dev registry. The host comes from
// kartka.config.json, which a package.json script cannot read. Run from apps/core.

import { spawn } from "node:child_process";
import { configure } from "./configure.ts";

await configure();
// Imported after configure: the module is generated from the config.
const { WORKER } = await import("../apps/core/src/generated/deploy.gen.ts");
const { HOST } = await import("../packages/site/src/hosts.ts");

const args = [
  "dev",
  "--local",
  "--name",
  `${WORKER}-content`,
  "--local-upstream",
  HOST.content,
  "--port",
  "8789",
  "--inspector-port",
  "9232",
  "--persist-to",
  "../../.wrangler/state",
  ...process.argv.slice(2),
];
// pnpm puts the package's node_modules/.bin on PATH, so plain `wrangler` is the pinned one.
// Local dev may run on the example config; the build hook refuses it unless told (scripts/configure.ts).
const child = spawn("wrangler", args, { stdio: "inherit", env: { ...process.env, KARTKA_ALLOW_EXAMPLE: "1" } });
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal === null ? 1 : 128);
});
