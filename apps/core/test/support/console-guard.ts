// The log guard of every golden run (CODEMAP 8: no token or URL in any log).
// `guardConsole()` at the top of a golden test file wraps console.log, info, warn, error, debug and trace for the
// whole file: the Worker, the Durable Objects and the test share this isolate's console, so every line any of them
// writes is captured (the call still goes through to vitest). In afterAll the file fails when a captured line holds a
// string shaped like a token, any http(s) URL (one that carries a token is named so), or a test secret. The failure
// names the line with each match replaced by its kind, never the match itself: a guard that printed the token would
// leak it into the CI log.
//
// The wrappers are plain assignments, not vi spies, so vi.restoreAllMocks() in a test file does not take them off.
// Not seen here: what workerd itself prints ("uncaught exception ..." lines), which bypasses `console`.

import { env } from "cloudflare:workers";
import { afterAll, expect } from "vitest";

const METHODS = ["log", "info", "warn", "error", "debug", "trace"] as const;
type Method = (typeof METHODS)[number];

/** One captured console call: the method and its arguments as one line of text. */
export type LogLine = { method: Method; text: string };

/** A token-shaped string (tokens/mac.ts header; lib/upload-token.ts; an Access JWT), by its kind. */
const SHAPES: readonly [kind: string, re: RegExp][] = [
  // An Access assertion: three base64url parts, the first two JSON objects ("eyJ").
  ["jwt", /eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{8,}/g],
  // An upload token: the Space's 64 hex digits, a dot, the 43-character secret (formatUploadToken).
  ["upload token", /(?<![A-Za-z0-9_-])[0-9a-f]{64}\.[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g],
  // Every MAC token: a link `<linkId>.<mac>`, an owner `o<mid>.<exp>.<mac>`, a content `<exp>.<mac>`, a view session
  // `v<k><id>.<exp>.<mac>`, and a follow `<A>~<root>` through its root. The MAC is 22 base64url characters.
  ["mac token", /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{1,64}(?:\.[1-9][0-9]{0,10})?\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g],
];

/** A URL; its path may hold a token segment (a person's link, a follow, a content URL, an upload URL). */
const URL_RE = /https?:\/\/[^\s"'<>`]+/g;
const TOKEN_SEGMENT_RE =
  /^(?:[A-Za-z0-9_-]{1,64}(?:\.[1-9][0-9]{0,10})?\.[A-Za-z0-9_-]{22}|[a-z0-9]{12}~.+|[0-9a-f]{64}\.[A-Za-z0-9_-]{43})$/;

/** The test Worker's secrets (vitest.config.ts TEST_KEYS and the Access private key): never in a log either. */
function secrets(): string[] {
  const e = env as unknown as Record<string, unknown>;
  return ["K_LINK", "K_CONTENT", "K_VIEW", "K_IMAGE", "E2E_ACCESS_KEY"].flatMap((k) =>
    typeof e[k] === "string" && (e[k] as string).length >= 16 ? [e[k] as string] : [],
  );
}

/** What a finding says: the line with each match named by its kind (the match itself never printed). */
type Finding = { method: Method; kinds: string[]; redacted: string };

/** The token-shaped strings, URLs and secrets in `lines`; empty when the log is clean. */
export function findTokens(lines: readonly LogLine[], extraSecrets: readonly string[] = secrets()): Finding[] {
  const out: Finding[] = [];
  for (const line of lines) {
    const kinds: string[] = [];
    let text = line.text;
    for (const s of extraSecrets) {
      if (text.includes(s)) {
        kinds.push("secret");
        text = text.replaceAll(s, "<secret>");
      }
    }
    // Any URL fails (no token or URL in any log); one that carries a token is named as such.
    text = text.replace(URL_RE, (url) => {
      let path = "";
      try {
        path = new URL(url).pathname;
      } catch {
        // not a URL the parser takes: still a URL in a log
      }
      const kind = path.split("/").some((seg) => TOKEN_SEGMENT_RE.test(seg)) ? "url with a token" : "url";
      kinds.push(kind);
      return `<${kind}>`;
    });
    for (const [kind, re] of SHAPES) {
      text = text.replace(re, () => {
        kinds.push(kind);
        return `<${kind}>`;
      });
    }
    if (kinds.length > 0) out.push({ method: line.method, kinds, redacted: text });
  }
  return out;
}

function show(a: unknown): string {
  if (typeof a === "string") return a;
  if (a instanceof Error) return `${a.name}: ${a.message}${a.stack === undefined ? "" : `\n${a.stack}`}`;
  try {
    const s = JSON.stringify(a);
    return s === undefined ? String(a) : s;
  } catch {
    return String(a);
  }
}

/**
 * Captures the console of this test file from now on, and fails the file in afterAll when a line holds a token, a URL
 * or a test secret. Call it once, at the top of the file (module scope), so the beforeAll work of the
 * file is captured too. Returns the captured lines (tests may read them).
 */
export function guardConsole(): LogLine[] {
  const lines: LogLine[] = [];
  const original = new Map<Method, (...a: unknown[]) => void>();
  for (const m of METHODS) {
    const f = console[m].bind(console) as (...a: unknown[]) => void;
    original.set(m, f);
    console[m] = (...args: unknown[]): void => {
      lines.push({ method: m, text: args.map(show).join(" ") });
      f(...args);
    };
  }
  afterAll(() => {
    for (const [m, f] of original) console[m] = f;
    const found = findTokens(lines);
    expect(
      found.map((f) => `console.${f.method}: ${f.kinds.join(", ")}: ${f.redacted.slice(0, 300)}`),
      "no token, URL or secret in the console output of a golden run (CODEMAP 8)",
    ).toEqual([]);
  });
  return lines;
}
