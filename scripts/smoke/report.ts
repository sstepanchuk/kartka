// The smoke output: one line per check, with its time, and every secret redacted.

import { SoftMiss } from "./expect.ts";

/**
 * Link, content and owner tokens all end in `.<22-char MAC>` (core tokens/mac.ts), an owner token after `o<mid>.<exp>`:
 * the whole dotted run goes, so a token minted after we saw it is caught too.
 */
const TOKEN_RE = /[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;

export class Reporter {
  /** Every secret seen so far; a check adds a token here before anything can print it. */
  readonly secrets = new Set<string>();
  readonly tally = { pass: 0, fail: 0, soft: 0 };
  /** Set on Ctrl-C: no new check starts, only the cleanup. */
  interrupted = false;
  private readonly timeout: number;
  private readonly print: (line: string) => void;

  constructor(timeout: number, print: (line: string) => void = (line) => console.log(line)) {
    this.timeout = timeout;
    this.print = print;
  }

  redact(text: string): string {
    let out = text;
    for (const s of this.secrets) if (s.length >= 8) out = out.split(s).join("<redacted>");
    // Upload URLs carry `<space id>.<secret>` (4.8), which TOKEN_RE does not match.
    return out.replace(TOKEN_RE, "<token>").replace(/\/up\/[A-Za-z0-9._-]+/g, "/up/<token>");
  }

  describe(e: unknown): string {
    if (e instanceof Error) {
      if (e.name === "TimeoutError") return `timed out after ${this.timeout} ms`;
      const cause = (e as { cause?: unknown }).cause;
      if (cause instanceof Error) {
        const code = (cause as { code?: unknown }).code;
        return `${e.message} (${typeof code === "string" ? code : cause.message})`;
      }
      return e.message;
    }
    return String(e);
  }

  /** Prints a line that is not a check (the run's header, the cleanup's "nothing to delete"), redacted. */
  line(text: string): void {
    this.print(this.redact(text));
  }

  /** Runs one check and prints PASS, FAIL or SOFT with its time; never throws. */
  async check(name: string, fn: () => Promise<string>): Promise<boolean> {
    if (this.interrupted && !name.startsWith("cleanup")) return false;
    const t0 = performance.now();
    let verdict: "PASS" | "FAIL" | "SOFT" = "PASS";
    let detail: string;
    try {
      detail = await fn();
    } catch (e) {
      verdict = e instanceof SoftMiss ? "SOFT" : "FAIL";
      detail = this.describe(e);
    }
    const ms = Math.round(performance.now() - t0);
    if (verdict === "PASS") this.tally.pass++;
    else if (verdict === "FAIL") this.tally.fail++;
    else this.tally.soft++;
    this.print(`${verdict} ${String(ms).padStart(6)} ms  ${name}${detail ? `: ${this.redact(detail)}` : ""}`);
    return verdict === "PASS";
  }
}
