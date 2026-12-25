// Running other programs (wrangler, pnpm, git) behind one function type, so a test passes a fake that records the
// calls and never starts a process.

import { spawn } from "node:child_process";

export type RunResult = { code: number; stdout: string; stderr: string };
/**
 * Runs a command. `inherit`: the person sees its output and may answer its prompts (deploy, build, check); otherwise
 * the output is captured and stdin is closed, so a command never waits on a question nobody sees.
 */
export type Runner = (
  cmd: string,
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; inherit?: boolean },
) => Promise<RunResult>;

export const spawnRunner: Runner = (cmd, args, opts) =>
  new Promise((done, fail) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: opts.inherit ? "inherit" : ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (d: Buffer) => (stdout += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (stderr += d.toString()));
    child.on("error", fail);
    child.on("close", (code, signal) => done({ code: code ?? (signal === null ? 1 : 128), stdout, stderr }));
  });

/** The last lines of a captured output, for an error message. */
export function tail(text: string, lines = 8): string {
  return text.trim().split("\n").slice(-lines).join("\n");
}
