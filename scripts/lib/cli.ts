// What every script's command line shares: the refusal type, the flag parser, the entry wrapper and the yes/no
// prompt. Nothing in scripts/lib/ imports the rest of scripts/.

import { createInterface } from "node:readline/promises";

/** A refusal or a mistake the person can act on: a script prints its message alone, without a stack. */
export class UserError extends Error {
  override name = "UserError";
}

/** `bool` takes no value; `value` takes one, at most once; `list` takes one each time it is given. */
type FlagKind = "bool" | "value" | "list";
type FlagSpec = Readonly<Record<string, FlagKind>>;
type Flags<S extends FlagSpec> = {
  -readonly [K in keyof S]: S[K] extends "bool" ? boolean : S[K] extends "value" ? string | undefined : string[];
};

/**
 * The flags of `argv` by `spec` (names without the dashes), or "help" when -h or --help is anywhere. A value comes
 * as `--name=value`, or as the next argument when `spaced` (never another flag then). A mistake throws UserError that
 * names the flag only, never a value (it may be a token), followed by `usage` when given.
 */
export function parseFlags<S extends FlagSpec>(
  argv: readonly string[],
  spec: S,
  opts: { usage?: string; spaced?: boolean } = {},
): Flags<S> | "help" {
  if (argv.some((a) => a === "-h" || a === "--help")) return "help";
  const refuse = (message: string): never => {
    throw new UserError(opts.usage === undefined ? message : `${message}\n${opts.usage}`);
  };
  const out: Record<string, boolean | string | string[] | undefined> = {};
  for (const [name, kind] of Object.entries(spec))
    out[name] = kind === "bool" ? false : kind === "list" ? [] : undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const m = /^--([a-z][a-z0-9-]*)(?:=(.*))?$/s.exec(a);
    if (m === null)
      return refuse(
        a.startsWith("-") ? `unknown argument ${a.split("=")[0]}` : "unknown argument: a value without its --flag",
      );
    const name = m[1]!;
    const kind = spec[name];
    if (kind === undefined) return refuse(`unknown argument --${name}`);
    if (kind === "bool") {
      if (m[2] !== undefined) return refuse(`--${name} takes no value`);
      out[name] = true;
      continue;
    }
    let value = m[2];
    if (value === undefined) {
      if (opts.spaced !== true) return refuse(`write --${name}=<value>, with "="`);
      value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) return refuse(`--${name} needs a value`);
      i++;
    }
    if (value === "") return refuse(`--${name} needs a value`);
    if (kind === "list") (out[name] as string[]).push(value);
    else if (out[name] !== undefined) return refuse(`--${name} is given twice`);
    else out[name] = value;
  }
  return out as Flags<S>;
}

/**
 * Runs `main` with the arguments when the module is the process's entry (a test that imports it runs nothing) and
 * sets the exit code it returns. A thrown error prints `<name>: <message>` without a stack (a refusal says what to
 * fix) and exits with `failCode`.
 */
export function runMain(
  meta: ImportMeta,
  name: string,
  main: (argv: readonly string[]) => number | Promise<number>,
  failCode = 1,
): void {
  if (!meta.main) return;
  void (async () => {
    try {
      process.exitCode = await main(process.argv.slice(2));
    } catch (e) {
      console.error(`${name}: ${e instanceof Error ? e.message : String(e)}`);
      process.exitCode = failCode;
    }
  })();
}

/** Asks a question on the terminal; the answer is trimmed. */
export async function askTerminal(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

/** Only "y" or "yes" is a yes (decision Q96: the default is no). */
export function isYes(answer: string): boolean {
  return /^(y|yes)$/i.test(answer.trim());
}
