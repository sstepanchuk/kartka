// `pnpm dev:content` and `pnpm dev:images` (docs/DEV.md 3): another local kartka-core that answers as the content
// host, or with the argument `images` as the image proxy's host. wrangler dev presents every request under the
// Worker's first route (the mcp host), so this copy names its host as the upstream. Its own Worker name keeps it
// from taking kartka-core's place in the dev registry. The host comes from kartka.config.json, which a package.json
// script cannot read. Run from apps/core.

import { spawn } from "node:child_process";
import { configure } from "./configure.ts";

await configure();
// Imported after configure: the module is generated from the config.
const { HOST, WORKER } = await import("../apps/core/src/generated/deploy.gen.ts");

const images = process.argv[2] === "images";
const host = images ? HOST.images : HOST.content;

const args = [
  "dev",
  "--local",
  "--name",
  `${WORKER.core}-${images ? "images" : "content"}`,
  "--local-upstream",
  host,
  "--port",
  images ? "8790" : "8789",
  "--inspector-port",
  images ? "9233" : "9232",
  "--persist-to",
  "../../.wrangler/state",
  ...process.argv.slice(images ? 3 : 2),
];
// pnpm puts the package's node_modules/.bin on PATH, so plain `wrangler` is the pinned one.
// Local dev may run on the example config; the build hook refuses it unless told (scripts/configure.ts).
const child = spawn("wrangler", args, { stdio: "inherit", env: { ...process.env, KARTKA_ALLOW_EXAMPLE: "1" } });
child.on("exit", (code, signal) => {
  process.exitCode = code ?? (signal === null ? 1 : 128);
});
