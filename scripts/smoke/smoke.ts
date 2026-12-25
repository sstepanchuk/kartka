// Post-deploy smoke test for kartka (docs/ARCHITECTURE.md 4, 5.4, 7, 8, 9, 10.1; docs/DEV.md 5).
//
// Usage (Node 24+ strips the types itself: no dependencies). The hosts come from kartka.config.json through
// packages/site/src/generated/hosts.gen.ts, so run `pnpm configure` (or `pnpm build`) first:
//
//   cloudflared access login https://<domain>/mcp
//   KARTKA_ACCESS_TOKEN="$(cloudflared access token -app=https://<domain>/mcp)" node scripts/smoke/smoke.ts
//
// The Access app token goes to /mcp in the `cf-access-token` header, which Cloudflare Access accepts in place of its
// cookie. Without --token or KARTKA_ACCESS_TOKEN the script runs `cloudflared access token -app=...` itself.
//
// Options (flag, or env var):
//   --token=<jwt>       KARTKA_ACCESS_TOKEN     Access token for /mcp. Prefer the env var: argv shows in `ps`.
//   --shell=<origin>    KARTKA_SHELL_ORIGIN     default https://<domain>
//   --content=<origin>  KARTKA_CONTENT_ORIGIN   default https://u.<domain>
//   --mcp=<origin>      KARTKA_MCP_ORIGIN       where /mcp is asked, default the shell origin
//   --timeout=<ms>      KARTKA_SMOKE_TIMEOUT    deadline per request or socket wait, default 15000
//
// Local wrangler dev (docs/DEV.md 3: `pnpm dev` and `pnpm dev:content`):
//   node scripts/smoke/smoke.ts --shell=http://localhost:8787 --content=http://localhost:8789
// With the shell origin overridden no Access edge sits in front, so the token is also sent as Cf-Access-Jwt-Assertion
// (its audience must match ACCESS_AUD). Server replies name the production hosts; with an override only their origin
// is swapped, the path (ids, tokens, revs) is kept as the server sent it.
//
// What it does: declares an agent upload and PUTs a small JPEG with fake GPS to the domain as curl would, then
// publishes one test artifact with a unique title (the JPEG as {path, upload}) and its share link in the same call,
// then checks MCP and its discovery
// document, the shell page, two sockets, the content host (the stored JPEG has no GPS and keeps its orientation; no
// shell file is served there), the image proxy under /img/, a republish by kartka_edit with edits and one by
// kartka_edit replace: true with {keep}, that kartka_publish with a ref is refused (it only creates, decision 117)
// and that kartka_edit with links is refused (it makes no links), data.json, the agent view of the link (the text view, index.md and the preview title), a person's upload and link
// revocation. A short check of links between cards (ARCHITECTURE 4.11) publishes a target page with
// the reach meta, a source page that links to it with its share link in the same call, and a page that nothing links
// to: the target opens through the follow URL, the unlinked page does not. Then it moves every artifact it published
// to the trash with kartka_trash (purged after 30 days). The cleanup runs after failures and on Ctrl-C too.
// Then the owner routes (decisions 118, 120): the owner page /open/<id>, the shell's token request (and one
// through via) with its refusals, and the share panel's links requests on the run's card: the list, a write from
// another origin refused, and a link made for an hour, extended by a day and revoked. On the production origins the
// run starts with the token-free checks that `pnpm release` runs after its deploy (checks/deploy.ts).
// It prints one PASS/FAIL line per check, with its time. A SOFT line is a check that depends on another site (the
// outside image): it is reported but does not fail the run. Exit code: 0 if nothing FAILs, 1 on any FAIL, 2 on a
// usage error. Tokens and token-bearing URLs (upload URLs included) are never printed.

import { execFileSync } from "node:child_process";
import { parseFlags, runMain, UserError } from "../lib/cli.ts";
import * as agent from "./checks/agent.ts";
import * as content from "./checks/content.ts";
import { deployChecks } from "./checks/deploy.ts";
import * as follow from "./checks/follow.ts";
import * as images from "./checks/images.ts";
import * as mcp from "./checks/mcp.ts";
import * as owner from "./checks/owner.ts";
import * as shell from "./checks/shell.ts";
import * as upload from "./checks/upload.ts";
import * as ws from "./checks/ws.ts";
import { defineCheck, makeCtx, type Check, type Ctx, type Origins } from "./context.ts";
import { kb, str } from "./expect.ts";
import { RUN } from "./fixtures.ts";
import { MCP_URL, PROD, SHELL_HEADERS } from "./profiles.ts";
import { Reporter } from "./report.ts";

/** Every check, in the order they run: each hands its results on to the ones after it (Ctx.state). */
export const CHECKS: readonly Check[] = [
  // MCP and its discovery; the token-free refusal first.
  mcp.refusedWithoutToken,
  mcp.resourceMetadata,
  mcp.initialize,
  mcp.toolsList,
  mcp.guide,
  // An agent upload (9.8), as an agent in a sandbox does it: declare, then curl -X PUT --data-binary @file.
  mcp.uploadDeclare,
  upload.photoPut,
  // The run's card, with its share link in the same call, and the tools on it.
  mcp.publish,
  mcp.linkCreate,
  mcp.dataWrite,
  mcp.dataQuery,
  mcp.read,
  mcp.readOutline,
  mcp.readBinary,
  mcp.filesList,
  // The link's shell page, two sockets on the link, and the content host's frame.
  shell.linkPage,
  shell.browserAgent,
  ws.open,
  ws.welcome,
  ws.write,
  content.frame,
  content.photo,
  content.forgedToken,
  content.noShellFile,
  // Images from other sites (9.9).
  images.unknownPath,
  images.outsideImage,
  images.proxy,
  // Republish: sockets get reload with a token for the new rev; the old token cannot open it (4.3). Then replace with
  // {keep}, and the refusals of the shapes that are gone (decision 117).
  mcp.editReload,
  content.newRev,
  mcp.editReplace,
  mcp.publishRefRefused,
  mcp.editLinksRefused,
  // data.json next to the link, and the agent view of the link (9.10). Each request takes one slot of the link's
  // limit (60 per minute); the run takes far fewer.
  agent.dataJson,
  agent.textView,
  agent.markdown,
  agent.indexMd,
  agent.previewBot,
  // A person's upload through the domain's /api, then read back from the URL in the reply.
  upload.personPost,
  upload.personServed,
  mcp.filesListUpload,
  // Revoke the link: sockets get bye and 4000; data.json, the text view and a forged link learn no reason
  // (decision 119): 404 and `bye revoked`, the bytes of a bad token.
  mcp.members,
  mcp.linkRevoke,
  ws.bye,
  agent.dataJsonRevoked,
  agent.textViewRevoked,
  ws.forgedLinkToken,
  // Links between cards (4.11). Two requests on the source's own link, none on the run's link.
  follow.publish,
  follow.opens,
  // The owner routes (decisions 118, 120): the page, the token request and the share panel's links requests; the
  // write ones on the run's own card. After the follow checks: the token through via needs their cards.
  owner.page,
  owner.token,
  owner.tokenRefused,
  owner.links,
  owner.writeRefused,
  owner.linkLifecycle,
];

/**
 * The token-free checks that `pnpm release` runs after its deploy (checks/deploy.ts), first, when the run talks to
 * the production origins: only the live edge (Access, the custom domains) answers them.
 */
export function deployFirst(cfg: Origins): Check[] | null {
  if (cfg.shell !== PROD.shell || cfg.content !== PROD.content || cfg.mcp !== PROD.shell) return null;
  return deployChecks({ shell: PROD.shell, content: PROD.content, shellHeaders: SHELL_HEADERS }).map((d) =>
    defineCheck(d.name, (c) => d.run(c.http)),
  );
}

const USAGE = `usage: node scripts/smoke/smoke.ts [--token=<jwt>] [--shell=<origin>] [--content=<origin>] [--mcp=<origin>] [--timeout=<ms>]
  token:   --token, or KARTKA_ACCESS_TOKEN, or \`cloudflared access token -app=${MCP_URL}\`
           (sign in first with \`cloudflared access login ${MCP_URL}\`)
  origins: KARTKA_SHELL_ORIGIN, KARTKA_CONTENT_ORIGIN (defaults: the production hosts), KARTKA_MCP_ORIGIN (default: the shell origin)
  timeout: KARTKA_SMOKE_TIMEOUT, ms per request or socket wait (default 15000)`;

function usageError(message: string): never {
  throw new UserError(`${message}\n${USAGE}`);
}

function originOf(value: string, what: string): string {
  try {
    const u = new URL(value);
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("scheme");
    return u.origin;
  } catch {
    return usageError(`${what} is not an http(s) origin`);
  }
}

function tokenFromCloudflared(): string | null {
  try {
    const out = execFileSync("cloudflared", ["access", "token", `-app=${MCP_URL}`], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20_000,
    });
    const t = out.trim();
    return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(t) ? t : null;
  } catch {
    return null;
  }
}

/** The run's settings from the flags and the environment; a usage error throws UserError (exit 2). */
function settings(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): { cfg: Origins; timeout: number; accessToken: string } | "help" {
  // Only the flag name is ever echoed: a stray value may be the token (`--token <jwt>` with a space).
  const flags = parseFlags(
    argv,
    { token: "value", mcp: "value", shell: "value", content: "value", timeout: "value" },
    { usage: USAGE },
  );
  if (flags === "help") return "help";
  const shellOrigin = originOf(flags.shell ?? env["KARTKA_SHELL_ORIGIN"] ?? PROD.shell, "shell");
  const cfg = {
    shell: shellOrigin,
    content: originOf(flags.content ?? env["KARTKA_CONTENT_ORIGIN"] ?? PROD.content, "content"),
    // MCP lives on the domain; its own flag only for a setup that answers it elsewhere.
    mcp: originOf(flags.mcp ?? env["KARTKA_MCP_ORIGIN"] ?? shellOrigin, "mcp"),
  };
  const timeoutText = flags.timeout ?? env["KARTKA_SMOKE_TIMEOUT"] ?? "15000";
  if (!/^[1-9][0-9]{2,6}$/.test(timeoutText)) usageError("timeout must be 100 to 9999999 ms");
  const accessToken = (flags.token ?? env["KARTKA_ACCESS_TOKEN"] ?? tokenFromCloudflared() ?? "").trim();
  if (accessToken === "" || /\s/.test(accessToken)) {
    usageError(`no Access token: set KARTKA_ACCESS_TOKEN, or sign in with \`cloudflared access login ${MCP_URL}\``);
  }
  return { cfg, timeout: Number(timeoutText), accessToken };
}

// 10. Cleanup, at most once: on the normal path, after a crash, or on Ctrl-C. Both paths await the same promise,
// so neither exits while the other's kartka_trash is still in flight.
function cleaner(c: Ctx, report: Reporter): () => Promise<void> {
  let cleaning: Promise<void> | null = null;
  const run = async (): Promise<void> => {
    c.state.a?.close();
    c.state.b?.close();
    const ids = [c.state.id, c.state.followSource, c.state.followTarget, c.state.followOther].filter(
      (x): x is string => x !== undefined,
    );
    if (ids.length === 0) {
      report.line("     -      cleanup: nothing published, nothing to delete");
      return;
    }
    for (const id of ids) {
      await report.check("cleanup: kartka_trash", async () => {
        const body = await c.mcp.ok("kartka_trash", { ref: id });
        return `artifact ${id} in the trash, purged at ${str(body["purge_at"], "purge_at")}`;
      });
    }
  };
  return () => (cleaning ??= run());
}

async function main(argv: readonly string[]): Promise<number> {
  const s = settings(argv, process.env);
  if (s === "help") {
    console.log(USAGE);
    return 0;
  }
  const report = new Reporter(s.timeout);
  report.secrets.add(s.accessToken);
  const c = makeCtx({ cfg: s.cfg, timeout: s.timeout, accessToken: s.accessToken, secrets: report.secrets });
  const cleanup = cleaner(c, report);
  const started = performance.now();
  const finish = (): number => {
    const secs = ((performance.now() - started) / 1000).toFixed(1);
    if (c.mcp.largest.bytes > 0)
      report.line(`largest MCP tool reply: ${c.mcp.largest.tool}, ${kb(c.mcp.largest.bytes)}`);
    const { tally } = report;
    const verdict = report.interrupted ? "INTERRUPTED" : tally.fail === 0 ? "OK" : "FAILED";
    const soft = tally.soft > 0 ? `, ${tally.soft} soft (another site failed; not counted)` : "";
    report.line(`${verdict}: ${tally.pass} passed, ${tally.fail} failed${soft} in ${secs} s`);
    return report.interrupted ? 130 : tally.fail === 0 ? 0 : 1;
  };
  process.once("SIGINT", () => {
    report.line("interrupted; cleaning up");
    report.interrupted = true;
    // Exit explicitly: a socket left half-open would keep Node alive.
    void cleanup().finally(() => process.exit(finish()));
  });

  report.line(`kartka smoke test, run ${RUN}`);
  report.line(`  shell   ${c.cfg.shell}`);
  report.line(`  content ${c.cfg.content}`);
  report.line(`  mcp     ${c.cfg.mcp}/mcp`);
  const deploy = deployFirst(c.cfg);
  if (deploy === null)
    report.line("     -      the release checks: skipped, an origin is overridden (only the live edge answers them)");
  try {
    for (const check of [...(deploy ?? []), ...CHECKS]) await report.check(check.name, () => check.run(c));
  } catch (e) {
    // report.check() never throws; this is a bug in the script itself.
    report.tally.fail++;
    report.line(`FAIL        -   script error: ${report.describe(e)}`);
  } finally {
    await cleanup();
  }
  return finish();
}

// Exit explicitly: a socket left half-open would keep Node alive. A usage error exits with 2.
runMain(
  import.meta,
  "smoke",
  async (argv) => {
    const code = await main(argv);
    process.exit(code);
  },
  2,
);
