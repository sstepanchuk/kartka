// Post-deploy smoke test for kartka (docs/ARCHITECTURE.md 4, 5.4, 7, 8, 9, 10.1; docs/DEV.md 5).
//
// Usage (Node 24+ strips the types itself: no dependencies). The hosts come from kartka.config.json through
// apps/core/src/generated/deploy.gen.ts, so run `pnpm configure` (or `pnpm build`) first:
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
// is swapped, the path (ids, tokens, revs) is kept as the server sent it. Alias hosts are checked only against
// production: one local process answers as one host.
//
// What it does: declares an agent upload and PUTs a small JPEG with fake GPS to the domain as curl would, then
// publishes one test artifact with a unique title (the JPEG as {path, upload}) and its share link in the same call,
// then checks MCP and its discovery
// document, the shell page, two sockets, the content host (the stored JPEG has no GPS and keeps its orientation; no
// shell file is served there), the image proxy under /img/, a republish by kartka_edit and one by kartka_publish
// with {keep}, data.json, the agent view of the link (the text view, index.md and the preview title), a person's
// upload and link revocation. A short check of links between cards (ARCHITECTURE 4.11) publishes a target page with
// the reach meta, a source page that links to it with its share link in the same call, and a page that nothing links
// to: the target opens through the follow URL, the unlinked page does not. With alias hosts in the config (a
// deployment that moved, Q97) it also checks that an old MCP host still answers /mcp through Access and that an old
// image host still serves the old proxy URL shape. Then it moves every artifact it published to the trash with
// kartka_trash (purged after 30 days). The cleanup runs after failures and on Ctrl-C too.
// It prints one PASS/FAIL line per check, with its time. A SOFT line is a check that depends on another site (the
// outside image): it is reported but does not fail the run. Exit code: 0 if nothing FAILs, 1 on any FAIL, 2 on a
// usage error. Tokens and token-bearing URLs (upload URLs included) are never printed.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { ACCESS, ALIASES, HOST } from "../../apps/core/src/generated/deploy.gen.ts";

/** The two hosts (Q97): the domain (shell, /mcp, /open) and u.<domain> (agent content, the image proxy under /img/). */
const PROD = {
  shell: `https://${HOST.shell}`,
  content: `https://${HOST.content}`,
} as const;
/** The MCP endpoint, as a connector names it, and the Access application the token is for. */
const MCP_URL = `${PROD.shell}/mcp`;

type HostKey = keyof typeof PROD;
type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------------------
// Expected headers, typed out from ARCHITECTURE 10.1 and scripts/configure.ts shellHeaders (not imported, so a drift
// in the code shows up here). Only the hosts come from the config. They name the production origins even in local
// dev: the code has them built in.

const SHELL_HEADERS = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    `connect-src 'self' wss://${HOST.shell}; frame-src ${PROD.content}; frame-ancestors 'none'; ` +
    "base-uri 'none'; form-action 'none'",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
  "x-content-type-options": "nosniff",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

const CDNS = "https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com";
const AGENT_HTML_HEADERS = {
  "content-security-policy":
    "sandbox allow-scripts allow-forms; " +
    "default-src 'none'; " +
    `script-src 'unsafe-inline' ${CDNS} ${PROD.content}; ` +
    `style-src 'unsafe-inline' https://fonts.googleapis.com ${CDNS} ${PROD.content}; ` +
    `font-src https://fonts.gstatic.com ${CDNS} ${PROD.content} data:; ` +
    `img-src ${PROD.content} data: blob:; ` +
    `media-src ${PROD.content} data: blob:; ` +
    `connect-src ${PROD.content}; ` +
    "frame-src 'none'; " +
    "base-uri 'none'; " +
    "form-action 'none'; " +
    `frame-ancestors ${PROD.shell}`,
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
  "access-control-allow-origin": "*",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
};

/** The image proxy's replies, on the content host under /img/ and on an images alias (ARCHITECTURE 10.1, 9.9 step 5). */
const IMAGE_HEADERS = {
  "content-security-policy": "default-src 'none'; sandbox",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "cross-origin",
  "access-control-allow-origin": "*",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
};

const FILES_HEADERS = {
  "content-security-policy": "sandbox; default-src 'none'",
  "x-content-type-options": "nosniff",
  "cross-origin-resource-policy": "cross-origin",
  "access-control-allow-origin": "*",
};

/** `Vary` on every answer of the share URL: the four headers that detection reads (ARCHITECTURE 9.10 step 2). */
const SHARE_VARY = "Accept, User-Agent, Sec-Fetch-Mode, Sec-Fetch-Dest";

/** The text view on the shell host (ARCHITECTURE 10.1): index.md and the text answers of the share URL. */
const TEXT_VIEW_HEADERS = {
  "content-security-policy": "sandbox; default-src 'none'",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
};
const PLAIN = "text/plain; charset=utf-8";
const MARKDOWN = "text/markdown; charset=utf-8";

/**
 * Synthetic user agents (ARCHITECTURE 9.10 step 1): a browser without the navigate pair (rule 7, the shell), an AI
 * chat's fetcher (rule 5, the text view) and a link-preview bot (rule 4, the shell with the title).
 */
const BROWSER_UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
const CLAUDE_USER_UA = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0)";
const PREVIEW_BOT_UA = "TelegramBot (like TwitterBot)";

/** Headers the Worker sets on data.json (ARCHITECTURE 3.2). */
const DATA_JSON_HEADERS = {
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "none",
  "x-content-type-options": "nosniff",
};

/** Tools this script calls; the full list is not asserted, it is changing. */
const TOOLS_USED = [
  "guide",
  "kartka_publish",
  "kartka_edit",
  "kartka_upload",
  "kartka_read",
  "kartka_trash",
  "link_create",
  "link_list",
  "link_revoke",
  "member",
  "data_write",
  "data_query",
  "files_list",
];

// ---------------------------------------------------------------------------------------------------------
// Configuration

const USAGE = `usage: node scripts/smoke/smoke.ts [--token=<jwt>] [--shell=<origin>] [--content=<origin>] [--mcp=<origin>] [--timeout=<ms>]
  token:   --token, or KARTKA_ACCESS_TOKEN, or \`cloudflared access token -app=${MCP_URL}\`
           (sign in first with \`cloudflared access login ${MCP_URL}\`)
  origins: KARTKA_SHELL_ORIGIN, KARTKA_CONTENT_ORIGIN (defaults: the production hosts), KARTKA_MCP_ORIGIN (default: the shell origin)
  timeout: KARTKA_SMOKE_TIMEOUT, ms per request or socket wait (default 15000)`;

function usageError(message: string): never {
  console.error(`smoke: ${message}\n${USAGE}`);
  process.exit(2);
}

function parseArgs(argv: readonly string[]): Map<string, string> {
  const flags = new Set(["token", "mcp", "shell", "content", "timeout"]);
  const out = new Map<string, string>();
  for (const a of argv) {
    if (a === "--help" || a === "-h") {
      console.log(USAGE);
      process.exit(0);
    }
    const m = /^--([a-z]+)=(.*)$/s.exec(a);
    const name = m?.[1] ?? "";
    // Only the flag name is echoed: a stray value may be the token (`--token <jwt>` with a space).
    if (!m && flags.has(a.slice(2))) usageError(`write ${a}=<value>, with "="`);
    if (!m || !flags.has(name)) usageError(a.startsWith("--") ? `unknown option ${a.split("=")[0]}` : "use --name=value");
    out.set(name, m[2] ?? "");
  }
  return out;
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

const args = parseArgs(process.argv.slice(2));
const env = process.env;
const shellOrigin = originOf(args.get("shell") ?? env["KARTKA_SHELL_ORIGIN"] ?? PROD.shell, "shell");
const cfg = {
  shell: shellOrigin,
  content: originOf(args.get("content") ?? env["KARTKA_CONTENT_ORIGIN"] ?? PROD.content, "content"),
  // MCP lives on the domain; its own flag only for a setup that answers it elsewhere.
  mcp: originOf(args.get("mcp") ?? env["KARTKA_MCP_ORIGIN"] ?? shellOrigin, "mcp"),
};
/** Production: alias hosts (Q97) can be checked. Local dev answers one host per process, so they are skipped. */
const LIVE = cfg.shell === PROD.shell && cfg.content === PROD.content && cfg.mcp === PROD.shell;
const timeoutText = args.get("timeout") ?? env["KARTKA_SMOKE_TIMEOUT"] ?? "15000";
if (!/^[1-9][0-9]{2,6}$/.test(timeoutText)) usageError("timeout must be 100 to 9999999 ms");
const TIMEOUT = Number(timeoutText);

const accessToken = (args.get("token") ?? env["KARTKA_ACCESS_TOKEN"] ?? tokenFromCloudflared() ?? "").trim();
if (accessToken === "" || /\s/.test(accessToken)) {
  usageError(`no Access token: set KARTKA_ACCESS_TOKEN, or sign in with \`cloudflared access login ${MCP_URL}\``);
}

const authHeaders: Record<string, string> = { "cf-access-token": accessToken };
// No Access edge in local dev: the Worker reads the assertion header that Access would otherwise add.
if (cfg.mcp !== PROD.shell) authHeaders["Cf-Access-Jwt-Assertion"] = accessToken;

// ---------------------------------------------------------------------------------------------------------
// Output: one line per check, secrets redacted

const secrets = new Set<string>([accessToken]);

/** Link, owner and content tokens all end in `.<22-char MAC>` (tokens.ts); catches ones minted after we saw them. */
const TOKEN_RE = /[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g;

function redact(text: string): string {
  let out = text;
  for (const s of secrets) if (s.length >= 8) out = out.split(s).join("<redacted>");
  // Upload URLs carry `<space id>.<secret>` (4.8), which TOKEN_RE does not match.
  return out.replace(TOKEN_RE, "<token>").replace(/\/up\/[A-Za-z0-9._-]+/g, "/up/<token>");
}

const tally = { pass: 0, fail: 0, soft: 0 };

/** Thrown by a check that depends on another site when that site fails: reported as SOFT, not as a failure. */
class SoftMiss extends Error {}
/** Set on Ctrl-C: no new check starts, only the cleanup. */
let interrupted = false;

function describe(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === "TimeoutError") return `timed out after ${TIMEOUT} ms`;
    const cause = (e as { cause?: unknown }).cause;
    if (cause instanceof Error) {
      const code = (cause as { code?: unknown }).code;
      return `${e.message} (${typeof code === "string" ? code : cause.message})`;
    }
    return e.message;
  }
  return String(e);
}

/** Runs one check and prints PASS or FAIL with its time; never throws. */
async function check(name: string, fn: () => Promise<string>): Promise<boolean> {
  if (interrupted && !name.startsWith("cleanup")) return false;
  const t0 = performance.now();
  let verdict: "PASS" | "FAIL" | "SOFT" = "PASS";
  let detail: string;
  try {
    detail = await fn();
  } catch (e) {
    verdict = e instanceof SoftMiss ? "SOFT" : "FAIL";
    detail = describe(e);
  }
  const ms = Math.round(performance.now() - t0);
  if (verdict === "PASS") tally.pass++;
  else if (verdict === "FAIL") tally.fail++;
  else tally.soft++;
  console.log(`${verdict} ${String(ms).padStart(6)} ms  ${name}${detail ? `: ${redact(detail)}` : ""}`);
  return verdict === "PASS";
}

function expect(cond: boolean, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

/** A value an earlier step should have produced; its absence fails this step with the reason. */
function need<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`skipped: no ${what} from an earlier step`);
  return value;
}

function isObj(v: unknown): v is Json {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(v: unknown, what: string): string {
  if (typeof v !== "string" || v === "") throw new Error(`${what} missing or not a string`);
  return v;
}

function snippet(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function sha256Hex(b: Uint8Array): string {
  return createHash("sha256").update(b).digest("hex");
}

function kb(n: number): string {
  return `${n} bytes (~${Math.round(n / 4)} tokens at 4 bytes/token)`;
}

function headerDiffs(res: Response, want: Readonly<Record<string, string>>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(want)) {
    const got = res.headers.get(k);
    if (got !== v) out.push(`${k} is ${got === null ? "missing" : JSON.stringify(got)}, want ${JSON.stringify(v)}`);
  }
  return out;
}

function expectHeaders(res: Response, want: Readonly<Record<string, string>>): void {
  const diffs = headerDiffs(res, want);
  expect(diffs.length === 0, diffs.join("; "));
}

/** The docs array of a data reply, as objects. */
/**
 * `Vary` holds each of `names`, case-insensitively. An edge that compresses the answer may add `Accept-Encoding`,
 * so the list is not compared as one string.
 */
function expectVary(res: Response, names: string): void {
  const got = new Set((res.headers.get("vary") ?? "").split(",").map((v) => v.trim().toLowerCase()));
  const missing = names.split(",").map((v) => v.trim()).filter((v) => !got.has(v.toLowerCase()));
  expect(missing.length === 0, `vary ${JSON.stringify(res.headers.get("vary"))} lacks ${missing.join(", ")}`);
}

function docsOf(body: Json): Json[] {
  const docs = body["docs"];
  expect(Array.isArray(docs), `no docs array in reply (keys: ${Object.keys(body).join(", ")})`);
  return docs.filter(isObj);
}

function findDoc(docs: readonly Json[], path: string): Json | undefined {
  return docs.find((d) => d["path"] === path);
}

function dataOf(doc: Json | undefined): Json {
  return isObj(doc?.["data"]) ? doc["data"] : {};
}

// ---------------------------------------------------------------------------------------------------------
// HTTP

/** Every request: a deadline, and redirects reported rather than followed (an Access login page is not a 200). */
function http(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { redirect: "manual", ...init, signal: AbortSignal.timeout(TIMEOUT) });
}

/** The token of a person's link `<shell>/<id>/<token>/`, after checking that shape; the token joins the secrets. */
function shareToken(id: string, url: string): string {
  const u = new URL(url);
  const segs = u.pathname.split("/");
  // `/<id>/<token>/` splits into ["", id, token, ""].
  expect(segs.length === 4 && segs[0] === "" && segs[3] === "", "url is not /<id>/<token>/");
  const token = segs[2] ?? "";
  secrets.add(token);
  expect(u.origin === PROD.shell, `url origin is ${u.origin}, want ${PROD.shell}`);
  expect(segs[1] === id, "url names another artifact");
  expect(token.length > 0, "url has no token");
  return token;
}

/** A URL from a server reply, moved to the overridden origin of its host (local dev); unchanged otherwise. */
function rebase(url: string): string {
  const u = new URL(url);
  for (const k of Object.keys(PROD) as HostKey[]) {
    if (u.origin === PROD[k] && cfg[k] !== PROD[k]) return `${cfg[k]}${u.pathname}${u.search}`;
  }
  return url;
}

/**
 * The link as the server writes it in the agents line and the text view: always the production shell origin, from
 * the configured hosts, even when --shell points elsewhere.
 */
function shareUrl(): string {
  return `${PROD.shell}/${need(state.id, "artifact id")}/${need(state.linkToken, "link token")}/`;
}

// ---------------------------------------------------------------------------------------------------------
// MCP: stateless JSON-RPC over POST, answered as JSON or as SSE

type ToolReply = { isError: boolean; text: string; body: unknown; bytes: number; structured: boolean };

class McpClient {
  private nextId = 1;
  /**
   * Sent on every request but initialize. Replaced by the version initialize negotiates; the default lets tool
   * calls run even if initialize failed, since the server is stateless (the e2e test calls tools without it).
   */
  protocol = "2025-06-18";
  largest = { bytes: 0, tool: "" };

  private post(body: Json, auth: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (body["method"] !== "initialize") headers["MCP-Protocol-Version"] = this.protocol;
    return http(`${cfg.mcp}/mcp`, {
      method: "POST",
      headers: auth ? { ...headers, ...authHeaders } : headers,
      body: JSON.stringify(body),
    });
  }

  /** POST without credentials: for the refusal check. */
  unauthenticated(): Promise<Response> {
    return this.post({ jsonrpc: "2.0", id: 0, method: "tools/list" }, false);
  }

  async request(method: string, params?: Json): Promise<{ result: Json; bytes: number }> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }, true);
    const text = await res.text();
    if (res.status !== 200) {
      const where = res.headers.get("location");
      throw new Error(`HTTP ${res.status}${where ? ` to ${new URL(where, cfg.mcp).host}` : ""}: ${snippet(text)}`);
    }
    const msg = parseRpc(text, res.headers.get("content-type") ?? "", id);
    if (msg["error"] !== undefined) throw new Error(`JSON-RPC error ${snippet(JSON.stringify(msg["error"]))}`);
    expect(isObj(msg["result"]), "JSON-RPC reply without a result");
    return { result: msg["result"], bytes: bytes(text) };
  }

  async notify(method: string): Promise<number> {
    const res = await this.post({ jsonrpc: "2.0", method }, true);
    await res.body?.cancel();
    return res.status;
  }

  /** A tool call. The reply is read from content[0].text (structuredContent is being dropped). */
  async tool(name: string, toolArgs: Json): Promise<ToolReply> {
    const { result } = await this.request("tools/call", { name, arguments: toolArgs });
    const content = result["content"];
    const first = Array.isArray(content) && isObj(content[0]) ? content[0] : {};
    const text = typeof first["text"] === "string" ? first["text"] : "";
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // Plain text (guide); kept as the string.
    }
    const size = bytes(text);
    if (size > this.largest.bytes) this.largest = { bytes: size, tool: name };
    return { isError: result["isError"] === true, text, body, bytes: size, structured: "structuredContent" in result };
  }

  /** A tool call that must succeed with a JSON object. */
  async ok(name: string, toolArgs: Json): Promise<Json> {
    const r = await this.tool(name, toolArgs);
    if (r.isError) throw new Error(`${name} answered an error: ${snippet(r.text, 300)}`);
    expect(isObj(r.body), `${name} did not answer a JSON object: ${snippet(r.text)}`);
    return r.body;
  }
}

function parseRpc(text: string, contentType: string, id: number): Json {
  if (!contentType.includes("text/event-stream")) {
    const msg: unknown = JSON.parse(text);
    expect(isObj(msg), "reply is not a JSON-RPC object");
    return msg;
  }
  // SSE: the reply is the data event whose id matches; other events (notifications, priming) are ignored.
  for (const line of text.split("\n")) {
    if (!line.startsWith("data:")) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line.slice(5).trim());
    } catch {
      continue;
    }
    if (isObj(msg) && msg["id"] === id) return msg;
  }
  throw new Error(`no reply with id ${id} in the event stream: ${snippet(text)}`);
}

// ---------------------------------------------------------------------------------------------------------
// Sockets through the domain's /ws, every message queued from the start so none is missed between awaits

class Sock {
  readonly messages: Json[] = [];
  closed: { code: number; reason: string } | null = null;
  readonly ws: WebSocket;
  private waiters: (() => void)[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (e) => {
      try {
        const msg: unknown = JSON.parse(String(e.data));
        if (isObj(msg)) this.messages.push(msg);
      } catch {
        this.messages.push({ t: "unparsable" });
      }
      this.wake();
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.wake();
    });
  }

  /** The token rides in Sec-WebSocket-Protocol as ["kartka.v1", token], as the shell sends it (5.4). */
  static open(url: string, token: string): Promise<Sock> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, ["kartka.v1", token]);
      const sock = new Sock(ws);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error(`no open within ${TIMEOUT} ms`));
      }, TIMEOUT);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(sock);
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        // The upgrade was refused (bad token gives 401, bad id 404) or the network failed; browsers say 1006.
        reject(new Error("socket failed before open (refused upgrade or network error)"));
      });
    });
  }

  private wake(): void {
    for (const w of this.waiters.splice(0)) w();
  }

  private async waitFor<T>(what: string, poll: () => T | undefined, allowClosed = false): Promise<T> {
    const deadline = Date.now() + TIMEOUT;
    for (;;) {
      const hit = poll();
      if (hit !== undefined) return hit;
      if (this.closed && !allowClosed) throw new Error(`socket closed (${this.closed.code}) while waiting for ${what}`);
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise<void>((resolve) => {
        this.waiters.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }

  send(msg: Json): void {
    this.ws.send(JSON.stringify(msg));
  }

  /** The first queued message of type `t`, removed from the queue. */
  next(t: string): Promise<Json> {
    return this.waitFor(`"${t}"`, () => {
      const i = this.messages.findIndex((m) => m["t"] === t);
      return i < 0 ? undefined : this.messages.splice(i, 1)[0];
    }, t === "bye");
  }

  waitClosed(): Promise<{ code: number; reason: string }> {
    return this.waitFor("close", () => this.closed ?? undefined, true);
  }

  close(): void {
    if (this.closed === null && this.ws.readyState <= WebSocket.OPEN) this.ws.close(1000);
  }
}

// ---------------------------------------------------------------------------------------------------------
// Fixtures

const RUN = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
const TITLE = `smoke ${new Date().toISOString()} ${RUN}`;
const MARKER = `kartka-smoke-${RUN}`;
const MARKER_V2 = `kartka-smoke-v2-${RUN}`;
const PERSON = "smoke";
const PAGE_HEAD = '<!doctype html>\n<html lang="en">\n<head>';
const PAGE =
  `${PAGE_HEAD}<meta charset="utf-8"><title>kartka smoke</title></head>\n` +
  `<body><p id="marker">${MARKER}</p></body>\n</html>\n`;
/** 1x1 grey+alpha PNG, 68 bytes, valid CRCs: uploaded by a person, and published as an agent's binary file. */
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const PNG = Uint8Array.from(Buffer.from(PNG_B64, "base64"));
/** The agent's binary file in the publish. */
const DOT = "dot.png";
/**
 * A second page with an image from another site, written with "&amp;" as markup often is. Not index.html, whose
 * checks expect a bare rt tag. A public avatar, so the proxy fetches something that stays put.
 */
const PICS = "pics.html";
const OUTSIDE_IMAGE = "https://avatars.githubusercontent.com/u/9919?s=40&v=4";
const PICS_PAGE =
  `<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>kartka smoke images</title></head>\n` +
  `<body><img src="${OUTSIDE_IMAGE.replace("&", "&amp;")}" alt=""><a href="${OUTSIDE_IMAGE}">link</a></body>\n</html>\n`;
/**
 * An agent's photo, 445 bytes: a JPEG whose Exif holds a camera make, model and a GPS position, Orientation 6, and
 * XMP; every one of those values contains "SECRET". Built from apps/core/test/media/fixtures.ts (GPS_JPEG in
 * apps/shell/test/worker/e2e-upload.test.ts). The server must store it without them but with the orientation.
 */
const GPS_JPEG = Uint8Array.from(
  Buffer.from(
    "/9j/4AAQSkZJRgABAgAAAQABAAD/4QDmRXhpZgAATU0AKgAAAAgABAEPAAIAAAAMAAAAPgEQAAIAAAANAAAASgESAAMAAAABAAYAAIglAAQAAAABAAAAWAAAAABNQUtFLVNFQ1JFVABNT0RFTC1TRUNSRVQAAAAFAAEAAgAAAAJOAAAAAAIABQAAAAMAAACaAAMAAgAAAAJFAAAAAAQABQAAAAMAAACyABwABwAAABMAAADKAAAAAAAAADAAAAABAAAAKQAAAAEAAAAAAAAAAQAAABUAAAABAAAANgAAAAEAAAAAAAAAAUFTQ0lJAAAAU0VDUkVULUFSRUEA/+EAQGh0dHA6Ly9ucy5hZG9iZS5jb20veGFwLzEuMC8APHg6eG1wbWV0YT5TRUNSRVQtWE1QPC94OnhtcG1ldGE+/9sAQwABAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB/8AACwgAAQABAQERAP/EABMAAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQAAPwASNP8AVv/QeJr//wD/2Q==",
    "base64",
  ),
);
/** The Orientation-only Exif (big-endian, value 6) the cleaner writes in place of the camera's. */
const ORIENTATION_EXIF = Buffer.from("ffe100224578696600004d4d002a00000008000101120003000000010006000000000000", "hex");
const PHOTO = "photos/gps.jpg";
const DOC_MCP = "smoke/mcp";
const DOC_PAGE = "smoke/page";
/** Links between cards (4.11): a target page that opts in with the reach meta, and the source page that links to it. */
const MARKER_TARGET = `kartka-smoke-target-${RUN}`;
const REACH_META = '<meta name="kartka-reach" content="view">';
function followPage(title: string, body: string, head = ""): string {
  return (
    `${PAGE_HEAD}<meta charset="utf-8"><title>${title}</title>` +
    `<meta name="description" content="A kartka smoke test page.">${head}</head>\n<body>${body}</body>\n</html>\n`
  );
}

// ---------------------------------------------------------------------------------------------------------
// The run

const state: {
  id?: string;
  rev?: string;
  linkUrl?: string;
  linkToken?: string;
  linkId?: string;
  a?: Sock;
  b?: Sock;
  ct?: string;
  newRev?: string;
  newCt?: string;
  uploadId?: string;
  uploadUrl?: string;
  /** The agent upload of GPS_JPEG: its id, and the URL to PUT it to. */
  photoUpload?: string;
  photoTarget?: string;
  /** Size and sha256 of the stored (cleaned) photo, from the PUT reply. */
  photoStored?: { size: number; sha256: string };
  /** The stored photo as u.kartka served it in version 1. */
  photoBytes?: Uint8Array;
  /** The proxy URL that pics.html shows for OUTSIDE_IMAGE. */
  imageUrl?: string;
  /** Links between cards (4.11): the target, a reachable page that nothing links to, and the linking source. */
  followTarget?: string;
  followOther?: string;
  followSource?: string;
  /** The token of the source's share link: the root of the follow URL. */
  followRoot?: string;
} = {};

const mcp = new McpClient();
const started = performance.now();

console.log(`kartka smoke test, run ${RUN}`);
console.log(`  shell   ${cfg.shell}`);
console.log(`  content ${cfg.content}`);
console.log(`  mcp     ${cfg.mcp}/mcp`);
const aliasList = Object.entries(ALIASES);
if (aliasList.length > 0) {
  console.log(`  aliases ${aliasList.map(([h, r]) => `${h} (${r})`).join(", ")}${LIVE ? "" : ": skipped, local origins"}`);
}

async function runChecks(): Promise<void> {
  // 2. Without credentials /mcp must refuse: Access redirects or answers 401 before the Worker.
  await check("mcp: refused without a token", async () => {
    const res = await mcp.unauthenticated();
    await res.body?.cancel();
    const loc = res.headers.get("location");
    if (res.status >= 300 && res.status < 400) {
      expect(loc !== null, `HTTP ${res.status} without Location`);
      return `HTTP ${res.status} to ${new URL(loc, cfg.mcp).host}`;
    }
    expect(res.status === 401 || res.status === 403, `HTTP ${res.status}, want 401, 403 or a redirect to sign-in`);
    const challenge = res.headers.get("www-authenticate");
    return `HTTP ${res.status}${challenge ? `, WWW-Authenticate: ${snippet(challenge, 80)}` : ""}`;
  });

  // 2a. The discovery document a client may guess instead of reading the challenge (src/wellknown.ts). Access does
  // not cover this path (the application is scoped to /mcp and /open/*), so the Worker answers it.
  await check("mcp: protected resource metadata", async () => {
    const res = await http(`${cfg.mcp}/.well-known/oauth-protected-resource/mcp`);
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
    const body: unknown = JSON.parse(text);
    expect(isObj(body) && body["resource"] === MCP_URL, `resource ${snippet(text)}, want ${MCP_URL}`);
    const servers = JSON.stringify(body["authorization_servers"]);
    expect(servers === JSON.stringify([`https://${ACCESS.teamDomain}`]), `authorization_servers ${servers}`);
    return `resource ${MCP_URL}, authorization server ${ACCESS.teamDomain}`;
  });

  // 3. MCP with the token.
  await check("mcp: initialize", async () => {
    const { result } = await mcp.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "kartka-smoke", version: "1.0.0" },
    });
    const version = str(result["protocolVersion"], "protocolVersion");
    mcp.protocol = version;
    const info = isObj(result["serverInfo"]) ? result["serverInfo"] : {};
    expect(info["name"] === "kartka", `serverInfo.name is ${JSON.stringify(info["name"])}, want "kartka"`);
    const status = await mcp.notify("notifications/initialized");
    expect(status === 202 || status === 200, `notifications/initialized got HTTP ${status}`);
    return `protocol ${version}, server ${String(info["name"])} ${String(info["version"] ?? "")}`.trim();
  });

  await check("mcp: tools/list", async () => {
    const { result, bytes: replyBytes } = await mcp.request("tools/list", {});
    const tools = result["tools"];
    expect(Array.isArray(tools), "no tools array");
    const names = tools.filter(isObj).map((t) => String(t["name"]));
    const missing = TOOLS_USED.filter((n) => !names.includes(n));
    expect(missing.length === 0, `missing tools: ${missing.join(", ")}`);
    return `${names.length} tools, list ${kb(bytes(JSON.stringify(tools)))}; whole reply ${replyBytes} bytes`;
  });

  await check("mcp: guide", async () => {
    const r = await mcp.tool("guide", {});
    expect(!r.isError, `guide answered an error: ${snippet(r.text)}`);
    expect(r.text.length > 0, "guide text is empty");
    return `${kb(r.bytes)}${r.structured ? "; structuredContent also present (sent twice)" : ""}`;
  });

  // 3a. An agent upload (9.8), as an agent in a sandbox does it: declare, then curl -X PUT --data-binary @file.
  await check("mcp: kartka_upload declares a photo", async () => {
    const r = await mcp.tool("kartka_upload", {
      files: [{ path: PHOTO, size: GPS_JPEG.byteLength, sha256: sha256Hex(GPS_JPEG) }],
    });
    // The reply holds the secret upload URL: hide it before anything can print it.
    for (const m of r.text.matchAll(/https?:\/\/[^\s"']+\/up\/[A-Za-z0-9._-]+/g)) secrets.add(m[0]);
    expect(!r.isError, `kartka_upload answered an error: ${snippet(r.text, 300)}`);
    expect(isObj(r.body) && Array.isArray(r.body["files"]), "no files array");
    const f = r.body["files"][0];
    expect(isObj(f) && f["path"] === PHOTO, "no answer for the photo");
    // No target (ARCHITECTURE 7.1): the method, the type and the URL are in the curl line.
    const curl = str(f["curl"], "curl");
    const m = /^curl --fail-with-body -sS -X PUT -H 'Content-Type: ([^']+)' --data-binary @FILE '([^']+)'$/.exec(curl);
    expect(m !== null, "curl is not a PUT with a Content-Type and --data-binary @FILE");
    const url = m?.[2] ?? "";
    secrets.add(url.slice(url.lastIndexOf("/") + 1));
    expect(new URL(url).origin === PROD.shell && new URL(url).pathname.startsWith("/up/"), "the curl URL is not <shell>/up/<token>");
    expect(m?.[1] === "image/jpeg", `Content-Type ${String(m?.[1])}`);
    state.photoUpload = str(f["upload"], "upload");
    state.photoTarget = rebase(url);
    return `upload ${state.photoUpload}, PUT URL on the shell host`;
  });

  await check("upload: PUT /up/<token> (curl-style) cleans the photo", async () => {
    const url = need(state.photoTarget, "upload URL");
    const put = (): Promise<Response> =>
      http(url, { method: "PUT", body: GPS_JPEG, headers: { "Content-Type": "image/jpeg" } });
    const res = await put();
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
    expect(res.headers.get("cache-control") === "no-store", `cache-control ${res.headers.get("cache-control")}`);
    const body: unknown = JSON.parse(text);
    expect(isObj(body) && body["upload"] === state.photoUpload, `reply ${snippet(text)}`);
    expect(body["cleaned"] === true, "the photo was not cleaned");
    const size = Number(body["size"]);
    expect(size > 0 && size < GPS_JPEG.byteLength, `stored size ${size}, sent ${GPS_JPEG.byteLength}`);
    state.photoStored = { size, sha256: str(body["sha256"], "sha256") };
    // The same bytes again (a retry after a lost answer): the same reply, nothing new stored.
    const again = await put();
    const againText = await again.text();
    expect(again.status === 200 && againText === text, `retry: HTTP ${again.status}`);
    return `${GPS_JPEG.byteLength} bytes sent, ${size} stored; the retry answered the same`;
  });

  await check("mcp: kartka_publish", async () => {
    // Only a stored upload: a failed PUT must not take the whole run down with a refused claim.
    const photo = state.photoUpload === undefined || state.photoStored === undefined ? [] : [{ path: PHOTO, upload: state.photoUpload }];
    // The run's share link comes in the same call (ARCHITECTURE 7.1), as the guide's "Make and share" shows.
    const body = await mcp.ok("kartka_publish", {
      title: TITLE,
      files: [
        { path: "index.html", text: PAGE },
        { path: PICS, text: PICS_PAGE },
        { path: DOT, base64: PNG_B64 },
        ...photo,
      ],
      links: [{ person: PERSON, level: "data" }],
    });
    const id = str(body["id"], "id");
    expect(/^[a-z0-9]{12}$/.test(id), `id ${JSON.stringify(id)} is not 12 [a-z0-9]`);
    state.id = id;
    expect(body["version"] === 1, `version is ${JSON.stringify(body["version"])}, want 1`);
    // The link first: the checks after this one need it even when a shape check below fails.
    const links = Array.isArray(body["links"]) ? body["links"].filter(isObj) : [];
    const link = links[0];
    // Persons and errors only: a url carries a token that is not yet among the secrets.
    const shown = snippet(JSON.stringify(links.map((l) => [l["person"], l["error"]])));
    expect(links.length === 1 && link?.["person"] === PERSON && link["error"] === undefined, `links ${shown}`);
    state.linkId = str(link["link_id"], "links[0].link_id");
    state.linkToken = shareToken(id, str(link["url"], "links[0].url"));
    state.linkUrl = rebase(str(link["url"], "links[0].url"));
    // No rev and no file list (7.1): welcome carries the rev the frame needs.
    expect(body["rev"] === undefined && body["files"] === undefined, "the answer still carries rev or files");
    // index.html is new, so the answer shows how an AI chat reads it: the preview, and the warning of a page without
    // a description. chars comes only with a warning that it explains (7).
    const view = body["agent_view"];
    const warned = isObj(view) && Array.isArray(view["warnings"]) ? view["warnings"].filter(isObj).map((w) => w["code"]) : [];
    expect(isObj(view) && typeof view["preview"] === "string" && view["chars"] === undefined, "no agent_view preview, or chars");
    expect(warned.join() === "no_description", `agent_view warnings ${JSON.stringify(warned)}`);
    return `id ${id}, version 1, title "${TITLE}", agent_view preview ${String(view["preview"]).length} chars, link ${state.linkId} for "${PERSON}"`;
  });

  await check("mcp: link_create (level view)", async () => {
    const id = need(state.id, "artifact id");
    const person = `${PERSON}-view`;
    const body = await mcp.ok("link_create", { ref: id, person, level: "view" });
    shareToken(id, str(body["url"], "url"));
    // {link_id, person, level, url, expires_at?}: no active field (7.1).
    expect(body["level"] === "view" && body["person"] === person, `level ${String(body["level"])}, person ${String(body["person"])}`);
    expect(body["active"] === undefined, "the answer still carries active");
    return `link ${str(body["link_id"], "link_id")} for "${person}"`;
  });

  await check("mcp: data_write, and its retry with the same writeId", async () => {
    const id = need(state.id, "artifact id");
    const args = {
      ref: id,
      ops: [{ op: "set", path: DOC_MCP, data: { from: "mcp", marker: MARKER }, ifVersion: 0 }],
      writeId: `smoke-${RUN}.1`,
    };
    const body = await mcp.ok("data_write", args);
    const versions = JSON.stringify(body["versions"]);
    expect(versions === "[1]", `versions ${versions}, want [1]`);
    expect(body["replayed"] === undefined, "the first write answered replayed");
    // The same call again (a lost answer): applied once, answered from the write mark.
    const again = await mcp.ok("data_write", args);
    expect(again["replayed"] === true && JSON.stringify(again["versions"]) === "[1]", `retry: ${snippet(JSON.stringify(again))}`);
    return `${DOC_MCP} v1, seq ${String(body["seq"])}; retry replayed`;
  });

  await check("mcp: data_query", async () => {
    const id = need(state.id, "artifact id");
    const body = await mcp.ok("data_query", { ref: id, collection: "smoke" });
    // MCP shows a document as {id, v, data}: the path is the collection plus the id.
    const doc = docsOf(body).find((d) => `smoke/${String(d["id"])}` === DOC_MCP);
    expect(doc !== undefined, `${DOC_MCP} not in docs`);
    expect(dataOf(doc)["marker"] === MARKER, `${DOC_MCP} has other data: ${snippet(JSON.stringify(doc["data"]))}`);
    return `${DOC_MCP} found, seq ${String(body["seq"])}`;
  });

  await check("mcp: kartka_read", async () => {
    const id = need(state.id, "artifact id");
    const r = await mcp.tool("kartka_read", { ref: id, path: "index.html" });
    expect(!r.isError, `kartka_read answered an error: ${snippet(r.text)}`);
    // Looked up in the raw text, so paging fields (offset/limit, line numbers) do not matter.
    expect(r.text.includes(`<p id="marker">${MARKER}</p>`), "index.html text without the page marker");
    return `index.html read, reply ${r.bytes} bytes`;
  });

  await check("mcp: kartka_read with only ref is the outline", async () => {
    const id = need(state.id, "artifact id");
    const r = await mcp.tool("kartka_read", { ref: id });
    expect(!r.isError, `kartka_read answered an error: ${snippet(r.text)}`);
    // A header line with the files, the hint line, then the page as AI chats read it: the marker without its tag (7.1).
    const lines = r.text.split("\n");
    const head: unknown = JSON.parse(lines[0] ?? "");
    expect(isObj(head) && Array.isArray(head["files"]) && head["path"] === undefined, `header ${snippet(lines[0] ?? "")}`);
    expect((lines[1] ?? "").startsWith("Outline of index.html"), `no outline hint: ${snippet(lines[1] ?? "")}`);
    expect(lines.includes(MARKER) && !r.text.includes("<p"), "the outline lacks the marker line, or holds HTML");
    return `outline, reply ${r.bytes} bytes`;
  });

  await check("mcp: kartka_read of a binary file is its header only", async () => {
    const id = need(state.id, "artifact id");
    const r = await mcp.tool("kartka_read", { ref: id, path: DOT });
    expect(!r.isError, `kartka_read answered an error: ${snippet(r.text)}`);
    // One JSON header line, then the file's text, which a binary file does not have.
    const nl = r.text.indexOf("\n");
    const head: unknown = JSON.parse(nl < 0 ? r.text : r.text.slice(0, nl));
    // The size is in the file list ({path, size, sha}); the extension gives the type.
    const listed = isObj(head) && Array.isArray(head["files"]) ? head["files"].filter(isObj) : [];
    const entry = listed.find((f) => f["path"] === DOT);
    expect(
      isObj(head) && head["binary"] === true && entry?.["size"] === PNG.byteLength,
      `header ${snippet(nl < 0 ? r.text : r.text.slice(0, nl))}`,
    );
    expect(nl < 0 || r.text.slice(nl + 1) === "", "a binary file came with a body");
    return `${DOT}: ${PNG.byteLength} bytes, no body; reply ${r.bytes} bytes`;
  });

  await check("mcp: files_list", async () => {
    const id = need(state.id, "artifact id");
    const body = await mcp.ok("files_list", { ref: id });
    expect(Array.isArray(body["files"]), "no files array");
    return `${body["files"].length} files`;
  });

  // 4. The share link with ?view=app opens the static shell with the 10.1 headers and this link's agents line
  // (9.10 step 8). Node's fetch always sends `Sec-Fetch-Mode: cors`, even when the caller sets `navigate`, and the
  // user agent `node`, so the bare link gives it the text view (9.10 step 1). `?view=app` asks for the shell by name.
  await check("shell: link page (?view=app) and headers", async () => {
    const url = need(state.linkUrl, "link");
    const share = shareUrl();
    const res = await http(`${url}?view=app`);
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}${res.headers.get("location") ? " (redirect)" : ""}`);
    expect((res.headers.get("content-type") ?? "").startsWith("text/html"), `content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, SHELL_HEADERS);
    expectVary(res, SHARE_VARY);
    expect(res.headers.get("set-cookie") === null, "sets a cookie");
    const etag = res.headers.get("etag");
    expect(etag === null || /-h\d+"$/.test(etag), `etag ${String(etag)} has no hint suffix`);
    expect(text.includes("/shell.js"), "page does not load /shell.js");
    expect(text.includes(`this page as text: ${share}index.md`), "the agents line lacks this link's index.md URL");
    expect(text.includes(`its data as JSON: ${share}data.json`), "the agents line lacks this link's data.json URL");
    return "200, CSP, Referrer-Policy, X-Robots-Tag, nosniff, Permissions-Policy as in 10.1, Vary; agents line names index.md";
  });

  await check("shell: a browser user agent without the navigate pair gets the shell", async () => {
    const url = need(state.linkUrl, "link");
    const res = await http(url, { headers: { "User-Agent": BROWSER_UA } });
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}`);
    expect((res.headers.get("content-type") ?? "").startsWith("text/html"), `content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, SHELL_HEADERS);
    expectVary(res, SHARE_VARY);
    expect(text.includes("/shell.js") && text.includes(`${shareUrl()}index.md`), "not the shell with the agents line");
    return "200, the shell with the agents line";
  });

  // 5. Two sockets on the link.
  const wsUrl = (id: string): string => `${cfg.shell.replace(/^http/, "ws")}/ws/${id}`;

  await check("ws: two sockets open with kartka.v1", async () => {
    const id = need(state.id, "artifact id");
    const token = need(state.linkToken, "link token");
    state.a = await Sock.open(wsUrl(id), token);
    state.b = await Sock.open(wsUrl(id), token);
    for (const s of [state.a, state.b]) expect(s.ws.protocol === "kartka.v1", `subprotocol is ${JSON.stringify(s.ws.protocol)}`);
    return "2 sockets";
  });

  await check("ws: hello -> welcome on both", async () => {
    const a = need(state.a, "socket A");
    const b = need(state.b, "socket B");
    a.send({ t: "hello" });
    b.send({ t: "hello" });
    const wa = await a.next("welcome");
    const wb = await b.next("welcome");
    const rev = wa["rev"];
    expect(typeof rev === "string" && /^v1-[a-z0-9]{8}$/.test(rev), `A: rev ${JSON.stringify(rev)} is not v1-<8>`);
    for (const [w, n] of [[wa, "A"], [wb, "B"]] as const) {
      expect(w["level"] === "data", `${n}: level ${String(w["level"])}, want data`);
      expect(w["person"] === PERSON, `${n}: person ${JSON.stringify(w["person"])}`);
      expect(w["version"] === 1, `${n}: version ${String(w["version"])}`);
      expect(w["rev"] === rev, `${n}: rev ${String(w["rev"])}, A got ${rev}`);
      expect(typeof w["ct"] === "string" && w["ct"] !== "", `${n}: no content token`);
      secrets.add(String(w["ct"]));
      const exp = Number(w["ctExp"]);
      expect(exp > Date.now() + 23 * 3600_000, `${n}: ctExp ${String(w["ctExp"])} is under 23 h away`);
      expect(findDoc(docsOf(w), DOC_MCP) !== undefined, `${n}: snapshot lacks ${DOC_MCP} written over MCP`);
    }
    state.rev = rev;
    state.ct = String(wa["ct"]);
    return `level data, rev ${rev}, ${docsOf(wa).length} docs in snapshot, seq ${String(wa["seq"])}`;
  });

  await check("ws: write on A -> ack on A, changes on B", async () => {
    const a = need(state.a, "socket A");
    const b = need(state.b, "socket B");
    need(state.ct, "welcome");
    a.send({
      t: "write",
      rid: 1,
      wid: `smoke-${RUN}.1`,
      ops: [{ op: "set", path: DOC_PAGE, data: { from: "socket", marker: MARKER } }],
    });
    const ack = await a.next("ack");
    expect(ack["rid"] === 1, `ack rid ${String(ack["rid"])}`);
    expect(ack["error"] === undefined, `ack error ${String(ack["error"])}`);
    const results = Array.isArray(ack["results"]) ? ack["results"].filter(isObj) : [];
    expect(results[0]?.["path"] === DOC_PAGE && results[0]["v"] === 1, `ack results ${snippet(JSON.stringify(ack["results"]))}`);
    const changes = await b.next("changes");
    const doc = findDoc(docsOf(changes), DOC_PAGE);
    expect(doc !== undefined && dataOf(doc)["marker"] === MARKER, `B's changes lack ${DOC_PAGE}`);
    expect(!a.messages.some((m) => m["t"] === "changes"), "A got changes for its own write");
    return `ack v1 seq ${String(results[0]["seq"])}; B got changes`;
  });

  // 6. u.kartka: the frame URL as the shell builds it (apps/shell/src/shell/app.ts):
  // <content>/<id>/<ct>/<rev>/index.html.
  const frameUrl = (id: string, ct: string, rev: string): string => `${cfg.content}/${id}/${ct}/${rev}/index.html`;

  await check("u.kartka: frame HTML, rt injected, 10.1 headers", async () => {
    const id = need(state.id, "artifact id");
    const ct = need(state.ct, "content token");
    const rev = need(state.rev, "rev");
    const res = await http(frameUrl(id, ct, rev));
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}`);
    expect(res.headers.get("content-type") === "text/html; charset=utf-8", `content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, AGENT_HTML_HEADERS);
    const cache = res.headers.get("cache-control") ?? "";
    expect(/^private, max-age=\d+, immutable$/.test(cache), `cache-control ${JSON.stringify(cache)}`);
    expect(res.headers.get("set-cookie") === null, "sets a cookie");
    // rt goes first in <head>, once, and the page's own head follows it.
    // A version with outside images puts their map on rt's tag (ARCHITECTURE 9.9 step 6), for every page of it.
    const RT_TAG = /^<script(?: data-kartka-img="[^"]*")?>/;
    const after = text.slice(PAGE_HEAD.length);
    const tag = RT_TAG.exec(after);
    expect(text.startsWith(PAGE_HEAD) && tag !== null, "no <script> right after <head>");
    const end = text.indexOf("</script>", PAGE_HEAD.length);
    expect(end > 0 && text.startsWith('<meta charset="utf-8">', end + 9), "page head does not follow the runtime");
    expect((text.match(/<script[\s>]/g) ?? []).length === 1, "runtime injected more than once");
    expect(text.includes(MARKER), "page marker missing");
    return `200, runtime ${end - PAGE_HEAD.length - (tag?.[0].length ?? 8)} bytes inline${tag && tag[0].length > 8 ? ", with the image map" : ""}, ${cache}`;
  });

  await check("u.kartka: the uploaded photo has no GPS and keeps its orientation", async () => {
    const id = need(state.id, "artifact id");
    const ct = need(state.ct, "content token");
    const rev = need(state.rev, "rev");
    const stored = need(state.photoStored, "stored photo");
    const res = await http(`${cfg.content}/${id}/${ct}/${rev}/${PHOTO}`);
    const got = new Uint8Array(await res.arrayBuffer());
    expect(res.status === 200, `HTTP ${res.status}`);
    expect(res.headers.get("content-type") === "image/jpeg", `content-type ${res.headers.get("content-type")}`);
    expect(got.byteLength === stored.size && sha256Hex(got) === stored.sha256, "not the bytes the PUT reply described");
    expect(!Buffer.from(got).includes("SECRET"), "GPS, camera or XMP values are still in the stored photo");
    expect(Buffer.from(got).includes(ORIENTATION_EXIF), "the orientation was not kept");
    state.photoBytes = got;
    return `${got.byteLength} bytes, no GPS, camera or XMP, Orientation 6 kept`;
  });

  await check("u.kartka: forged content token -> 404", async () => {
    const id = need(state.id, "artifact id");
    const ct = need(state.ct, "content token");
    const rev = need(state.rev, "rev");
    // The new tail must differ from the real one, or the forgery would be the valid token.
    const forged = `${ct.slice(0, -2)}${ct.endsWith("AA") ? "BB" : "AA"}`;
    const res = await http(frameUrl(id, forged, rev));
    await res.body?.cancel();
    expect(res.status === 404, `HTTP ${res.status}, want 404`);
    expectHeaders(res, { "x-content-type-options": "nosniff", "content-security-policy": FILES_HEADERS["content-security-policy"] });
    return "404";
  });

  // 6a. Images from other sites (9.9): the server points the listed URL at the proxy under /img/ on the content
  // host, and the proxy fetches it.
  // The one Worker serves the shell's static files only on the domain (src/index.ts gates by host).
  await check("u.kartka: no shell file, sandbox CSP on every 404", async () => {
    for (const path of ["/", "/shell.js", "/index.html"]) {
      const res = await http(`${cfg.content}${path}`);
      const text = await res.text();
      expect(res.status === 404, `${path}: HTTP ${res.status}, want 404`);
      expect(!text.includes("/shell.js"), `${path}: the shell page was served on the content host`);
      expectHeaders(res, { "x-content-type-options": "nosniff", "content-security-policy": FILES_HEADERS["content-security-policy"] });
    }
    return "/, /shell.js and /index.html: 404 with the files CSP";
  });

  await check("u.kartka/img: unknown path -> 404", async () => {
    const res = await http(`${cfg.content}/img/x`);
    await res.body?.cancel();
    expect(res.status === 404, `HTTP ${res.status}, want 404`);
    expectHeaders(res, IMAGE_HEADERS);
    return "404, image proxy headers";
  });

  await check("u.kartka: an outside image points at the proxy under /img/", async () => {
    const id = need(state.id, "artifact id");
    const ct = need(state.ct, "content token");
    const rev = need(state.rev, "rev");
    const res = await http(`${cfg.content}/${id}/${ct}/${rev}/${PICS}`);
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}`);
    const m = new RegExp(`<img src="(${RegExp.escape(PROD.content)}/img/[A-Za-z0-9_-]{22}/[A-Za-z0-9_-]+)"`).exec(text);
    expect(m !== null, `no proxy URL in ${PICS}: the image list was not written or not signed`);
    expect(text.includes(`<a href="${OUTSIDE_IMAGE}">`), "the link to the image was rewritten too");
    expect(text.includes('<script data-kartka-img="'), "no image map on rt's tag");
    state.imageUrl = m[1];
    return `${PICS}: proxy URL served, link kept, map on rt's tag`;
  });

  // Soft: the image lives on another site. Only its failure (502, 504, or our deadline) is soft; any other answer,
  // and the headers, must be right.
  await check("u.kartka/img: the proxy serves the outside image (soft)", async () => {
    const url = need(state.imageUrl, "proxy URL");
    let res: Response;
    try {
      res = await http(rebase(url));
    } catch (e) {
      if (e instanceof Error && e.name === "TimeoutError") throw new SoftMiss(`timed out after ${TIMEOUT} ms`);
      throw e;
    }
    const body = new Uint8Array(await res.arrayBuffer());
    if (res.status === 502 || res.status === 504) {
      expectHeaders(res, IMAGE_HEADERS);
      throw new SoftMiss(`HTTP ${res.status} from ${new URL(OUTSIDE_IMAGE).host} through the proxy: the site may be down`);
    }
    expect(res.status === 200, `HTTP ${res.status}: ${snippet(new TextDecoder().decode(body), 120)}`);
    const type = res.headers.get("content-type") ?? "";
    expect(/^image\/(jpeg|png|webp|gif|avif)$/.test(type), `content-type ${type}`);
    expectHeaders(res, IMAGE_HEADERS);
    expect(res.headers.get("set-cookie") === null, "sets a cookie");
    return `200, ${type}, ${body.byteLength} bytes, ${res.headers.get("cache-control")}`;
  });

  // 6aa. Alias hosts of a moved deployment (Q97): old connector URLs and old cached pages keep working.
  for (const [host, role] of LIVE ? aliasList : []) {
    if (role === "mcp") {
      await check(`alias ${host}: /mcp refused without a token`, async () => {
        const res = await http(`https://${host}/mcp`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/list" }),
        });
        await res.body?.cancel();
        const challenge = res.headers.get("www-authenticate") ?? "";
        expect(res.status === 401, `HTTP ${res.status}, want 401 from Access`);
        expect(challenge.includes("resource_metadata="), "the 401 names no resource_metadata");
        return `401, WWW-Authenticate: ${snippet(challenge, 80)}`;
      });
    } else {
      // The same MAC: it covers the image URL only, never the host (apps/core/src/images/sign.ts).
      await check(`alias ${host}: the old proxy URL shape serves the image (soft)`, async () => {
        const url = need(state.imageUrl, "proxy URL");
        const old = `https://${host}${new URL(url).pathname.replace(/^\/img\//, "/")}`;
        let res: Response;
        try {
          res = await http(old);
        } catch (e) {
          if (e instanceof Error && e.name === "TimeoutError") throw new SoftMiss(`timed out after ${TIMEOUT} ms`);
          throw e;
        }
        const body = new Uint8Array(await res.arrayBuffer());
        if (res.status === 502 || res.status === 504) {
          expectHeaders(res, IMAGE_HEADERS);
          throw new SoftMiss(`HTTP ${res.status} from ${new URL(OUTSIDE_IMAGE).host} through the proxy: the site may be down`);
        }
        expect(res.status === 200, `HTTP ${res.status}: ${snippet(new TextDecoder().decode(body), 120)}`);
        expect(/^image\//.test(res.headers.get("content-type") ?? ""), `content-type ${res.headers.get("content-type")}`);
        expectHeaders(res, IMAGE_HEADERS);
        return `200, ${res.headers.get("content-type")}, ${body.byteLength} bytes`;
      });
    }
  }

  // 6b. Republish: sockets get reload with a token for the new rev; the old token cannot open it (4.3).
  await check("mcp: kartka_edit -> reload on both sockets", async () => {
    const id = need(state.id, "artifact id");
    const a = need(state.a, "socket A");
    const b = need(state.b, "socket B");
    need(state.rev, "welcome");
    const body = await mcp.ok("kartka_edit", { ref: id, base_version: 1, edits: [{ old: MARKER, new: MARKER_V2 }] });
    expect(body["version"] === 2, `version ${String(body["version"])}, want 2`);
    // The frame follows the rev in reload.
    const ra = await a.next("reload");
    const rev = ra["rev"];
    expect(typeof rev === "string" && /^v2-[a-z0-9]{8}$/.test(rev), `A: reload rev ${JSON.stringify(rev)} is not v2-<8>`);
    const rb = await b.next("reload");
    for (const [r, n] of [[ra, "A"], [rb, "B"]] as const) {
      expect(r["version"] === 2 && r["rev"] === rev, `${n}: reload version ${String(r["version"])} rev ${String(r["rev"])}`);
      const ct = str(r["ct"], `${n}: reload ct`);
      secrets.add(ct);
      expect(Number(r["ctExp"]) > Date.now() + 23 * 3600_000, `${n}: reload ctExp ${String(r["ctExp"])} is under 23 h away`);
    }
    state.newRev = rev;
    state.newCt = String(ra["ct"]);
    // No rev in the answer (7.1). The edit changed index.html a little: agent_view keeps the warning and has no
    // preview, because the page part's length moved by less than 20 % (7).
    expect(body["rev"] === undefined, `kartka_edit still says rev ${String(body["rev"])}`);
    const view = body["agent_view"];
    expect(isObj(view) && Array.isArray(view["warnings"]) && view["preview"] === undefined, "agent_view of a small edit is not its warning alone");
    return `version 2, rev ${rev}`;
  });

  await check("u.kartka: new rev opens with the reload token, not the old one", async () => {
    const id = need(state.id, "artifact id");
    const newRev = need(state.newRev, "new rev");
    const newCt = need(state.newCt, "reload token");
    const oldCt = need(state.ct, "welcome token");
    const res = await http(frameUrl(id, newCt, newRev));
    const text = await res.text();
    expect(res.status === 200, `new rev: HTTP ${res.status}`);
    expect(text.includes(MARKER_V2), "new rev lacks the edited marker");
    const stale = await http(frameUrl(id, oldCt, newRev));
    await stale.body?.cancel();
    expect(stale.status === 404, `old token on new rev: HTTP ${stale.status}, want 404`);
    return "200 with the edit; old token 404";
  });

  // 6c. Republish with {keep} (9.3): the files of base_version stay, binary ones included, without re-sending them.
  await check("mcp: kartka_publish with {keep} -> version 3, the photo unchanged", async () => {
    const id = need(state.id, "artifact id");
    const a = need(state.a, "socket A");
    need(state.newRev, "version 2");
    // The photo is in version 2 only if its upload worked; {keep} is checked either way.
    const before = state.photoBytes;
    const body = await mcp.ok("kartka_publish", {
      ref: id,
      base_version: 2,
      files: [
        { path: "index.html", keep: true },
        { path: PICS, keep: true },
        { path: DOT, keep: true },
        ...(before === undefined ? [] : [{ path: PHOTO, keep: true }]),
      ],
    });
    expect(body["version"] === 3, `version ${String(body["version"])}, want 3`);
    const reload = await a.next("reload");
    expect(reload["version"] === 3, `A: reload version ${String(reload["version"])}`);
    // After the reload is taken, so a failure here leaves no frame for the checks after it. A kept index.html did not
    // change: no agent_view (7).
    expect(body["agent_view"] === undefined, "agent_view for a kept index.html");
    const rev = str(reload["rev"], "reload rev");
    const ct = str(reload["ct"], "reload ct");
    secrets.add(ct);
    const page = await http(frameUrl(id, ct, rev));
    const text = await page.text();
    expect(page.status === 200 && text.includes(MARKER_V2), "the kept index.html lost the version 2 edit");
    const dot = await http(`${cfg.content}/${id}/${ct}/${rev}/${DOT}`);
    expect(Buffer.from(await dot.arrayBuffer()).equals(Buffer.from(PNG)), `${DOT}: HTTP ${dot.status} or other bytes`);
    if (before === undefined) return `version 3, rev ${rev}; page and ${DOT} kept (no photo: its upload failed above)`;
    const res = await http(`${cfg.content}/${id}/${ct}/${rev}/${PHOTO}`);
    const got = new Uint8Array(await res.arrayBuffer());
    expect(res.status === 200, `HTTP ${res.status}`);
    expect(Buffer.from(got).equals(Buffer.from(before)), "the kept photo differs from version 1");
    return `version 3, rev ${rev}; photo, ${DOT} and page kept`;
  });

  // 7. data.json next to the link.
  await check("data.json: 200, no-store, both docs", async () => {
    const url = need(state.linkUrl, "link");
    const res = await http(new URL("data.json", url).href);
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
    expect((res.headers.get("content-type") ?? "").startsWith("application/json"), `content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, DATA_JSON_HEADERS);
    const body: unknown = JSON.parse(text);
    expect(isObj(body), "body is not an object");
    expect(body["id"] === state.id && body["level"] === "data", `id/level ${String(body["id"])} ${String(body["level"])}`);
    const docs = docsOf(body);
    expect(dataOf(findDoc(docs, DOC_PAGE))["marker"] === MARKER, `${DOC_PAGE} (socket write) missing`);
    expect(findDoc(docs, DOC_MCP) !== undefined, `${DOC_MCP} (MCP write) missing`);
    return `${docs.length} docs, seq ${String(body["seq"])}`;
  });

  // 7b. The agent view of the link (9.10): the same URL gives a script the text view, index.md always does, and a
  // preview bot gets the shell with the artifact title. Each request takes one slot of the link's limit (60 per
  // minute); the run takes far fewer.
  await check("agent view: a script gets the text view on the bare link", async () => {
    const url = need(state.linkUrl, "link");
    const share = shareUrl();
    const res = await http(url);
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
    expect(res.headers.get("content-type") === PLAIN, `content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, TEXT_VIEW_HEADERS);
    expectVary(res, SHARE_VARY);
    expect(res.headers.get("etag") === null && res.headers.get("set-cookie") === null, "has an ETag or sets a cookie");
    expect(text.startsWith(`# ${TITLE}\n`), `first line ${snippet(text.split("\n")[0] ?? "")}`);
    expect(text.includes(`- This view: ${share}index.md`), "the header lacks the index.md URL");
    expect(text.includes(`- Data as JSON: ${share}data.json`), "the header lacks the data.json URL");
    expect(/----- begin untrusted content [0-9a-f]{16} -----/.test(text), "no fence");
    expect(text.includes("## Data") && text.includes(MARKER), `the data part lacks ${DOC_MCP}`);
    expect(text.includes("## What you can do"), "no footer");
    return `200 text/plain, ${text.length} chars, the text-view profile and Vary`;
  });

  await check("agent view: Accept text/markdown and a Claude-User agent", async () => {
    const url = need(state.linkUrl, "link");
    const md = await http(url, { headers: { Accept: "text/markdown, text/html, */*" } });
    const mdText = await md.text();
    expect(md.status === 200, `markdown: HTTP ${md.status}`);
    expect(md.headers.get("content-type") === MARKDOWN, `markdown: content-type ${md.headers.get("content-type")}`);
    expectHeaders(md, TEXT_VIEW_HEADERS);
    expectVary(md, SHARE_VARY);
    expect(mdText.startsWith(`# ${TITLE}\n`), "markdown: not the text view");
    const fetcher = await http(url, { headers: { "User-Agent": CLAUDE_USER_UA, Accept: "*/*" } });
    const fetcherText = await fetcher.text();
    expect(fetcher.status === 200, `Claude-User: HTTP ${fetcher.status}`);
    expect(fetcher.headers.get("content-type") === PLAIN, `Claude-User: content-type ${fetcher.headers.get("content-type")}`);
    expect(fetcherText.startsWith(`# ${TITLE}\n`), "Claude-User: not the text view");
    return "text/markdown for Accept; text/plain for Claude-User";
  });

  await check("agent view: index.md, part=page and part=data", async () => {
    const url = need(state.linkUrl, "link");
    const first = await http(new URL("index.md", url).href);
    const firstText = await first.text();
    expect(first.status === 200, `index.md: HTTP ${first.status}`);
    expect(first.headers.get("content-type") === PLAIN, `index.md: content-type ${first.headers.get("content-type")}`);
    expectHeaders(first, TEXT_VIEW_HEADERS);
    expectVary(first, "Accept");
    expect(firstText.startsWith(`# ${TITLE}\n`), "index.md: not the text view");
    const page = await http(new URL("index.md?part=page", url).href);
    const pageText = await page.text();
    expect(page.status === 200, `part=page: HTTP ${page.status}`);
    // The page's own text: the title in the header also holds RUN, so look for the marker paragraph.
    expect(pageText.includes("## Page text") && (pageText.includes(MARKER_V2) || pageText.includes(MARKER)), "part=page lacks the page's marker");
    expect(!pageText.includes("## Data"), "part=page has a data part");
    const data = await http(new URL("index.md?part=data", url).href);
    const dataText = await data.text();
    expect(data.status === 200, `part=data: HTTP ${data.status}`);
    expect(dataText.includes("## Data") && dataText.includes(MARKER), `part=data lacks ${DOC_MCP}`);
    expect(!dataText.includes("## Page text"), "part=data has the page text");
    const bad = await http(new URL("index.md?part=nope", url).href);
    await bad.body?.cancel();
    expect(bad.status === 400, `part=nope: HTTP ${bad.status}, want 400`);
    return "200 for the first view, the page part and the data part; 400 for a bad part";
  });

  await check("agent view: a preview bot gets the shell with the title", async () => {
    const url = need(state.linkUrl, "link");
    const res = await http(url, { headers: { "User-Agent": PREVIEW_BOT_UA } });
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}`);
    expect((res.headers.get("content-type") ?? "").startsWith("text/html"), `content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, { ...SHELL_HEADERS, "cache-control": "no-store" });
    expectVary(res, SHARE_VARY);
    expect(res.headers.get("etag") === null, "the title answer has an ETag");
    // TITLE holds no character that HTML escapes.
    expect(text.includes(`<title>${TITLE}</title>`), "no artifact title in <title>");
    expect(text.includes(`<meta property="og:title" content="${TITLE}">`), "no artifact title in og:title");
    return "200 text/html, no-store, the title in <title> and og:title";
  });

  // 8. A person's upload through the domain's /api, then read it back from the URL in the reply.
  await check("upload: POST /api/<id>/files", async () => {
    const id = need(state.id, "artifact id");
    const token = need(state.linkToken, "link token");
    const res = await http(`${cfg.shell}/api/${id}/files`, {
      method: "POST",
      body: PNG,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-File-Name": encodeURIComponent("smoke.png"),
        "Content-Type": "application/octet-stream",
      },
    });
    const text = await res.text();
    expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
    const body: unknown = JSON.parse(text);
    expect(isObj(body), "reply is not an object");
    const fileId = str(body["id"], "id");
    expect(/^[a-z0-9]{16}$/.test(fileId), `file id ${fileId}`);
    const url = str(body["url"], "url");
    expect(new URL(url).origin === PROD.content, `url origin ${new URL(url).origin}, want ${PROD.content}`);
    expect(new URL(url).pathname.endsWith(`/_f/${fileId}`), "url does not end in /_f/<id>");
    state.uploadId = fileId;
    state.uploadUrl = rebase(url);
    return `file ${fileId}, ${PNG.byteLength} bytes`;
  });

  await check("upload: u.kartka serves it as image/png", async () => {
    const url = need(state.uploadUrl, "upload url");
    const res = await http(url);
    const got = new Uint8Array(await res.arrayBuffer());
    expect(res.status === 200, `HTTP ${res.status}`);
    expect(res.headers.get("content-type") === "image/png", `content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, FILES_HEADERS);
    expect(res.headers.get("content-disposition") === null, "image served as attachment");
    expect(got.length === PNG.length && got.every((v, i) => v === PNG[i]), `body differs (${got.length} bytes)`);
    return "200, image/png, files profile headers, same bytes";
  });

  await check("mcp: files_list shows the upload", async () => {
    const id = need(state.id, "artifact id");
    const fileId = need(state.uploadId, "upload");
    const body = await mcp.ok("files_list", { ref: id });
    const files = Array.isArray(body["files"]) ? body["files"].filter(isObj) : [];
    const f = files.find((x) => x["id"] === fileId);
    expect(f !== undefined, "upload not listed");
    expect(f["type"] === "image/png" && f["size"] === PNG.byteLength, `listed as ${String(f["type"])}, ${String(f["size"])} bytes`);
    return `listed with name ${JSON.stringify(f["name"])}`;
  });

  // 9. Revoke the link: sockets get bye and 4000, data.json says 410.
  await check("mcp: members (read-only checks)", async () => {
    const id = need(state.id, "artifact id");
    const list = await mcp.ok("link_list", { ref: id });
    const members = Array.isArray(list["members"]) ? list["members"].filter(isObj) : [];
    const me = members[0];
    expect(members.length === 1 && me?.["role"] === "author", `link_list members ${snippet(JSON.stringify(list["members"]))}`);
    const email = str(me["email"], "members[0].email");
    // Adding the author again changes nothing; the author can never be removed.
    const add = await mcp.ok("member", { ref: id, email });
    expect(add["added"] === false, `member add of the author: ${snippet(JSON.stringify(add))}`);
    const r = await mcp.tool("member", { ref: id, email, remove: true });
    expect(r.isError && isObj(r.body) && r.body["error"] === "forbidden", `member remove of the author: ${snippet(r.text)}`);
    return "author listed; re-add is a no-op; removing the author is forbidden";
  });

  await check("mcp: link_revoke", async () => {
    const id = need(state.id, "artifact id");
    const linkId = need(state.linkId, "link id");
    const body = await mcp.ok("link_revoke", { ref: id, link_id: linkId });
    str(body["revoked_at"], "revoked_at");
    return `link ${linkId} revoked`;
  });

  await check("ws: bye revoked and close 4000 on both", async () => {
    const a = need(state.a, "socket A");
    const b = need(state.b, "socket B");
    const out: string[] = [];
    for (const [s, n] of [[a, "A"], [b, "B"]] as const) {
      const bye = await s.next("bye");
      expect(bye["reason"] === "revoked", `${n}: bye ${String(bye["reason"])}`);
      const { code } = await s.waitClosed();
      expect(code === 4000, `${n}: close ${code}, want 4000`);
      out.push(`${n} bye revoked, 4000`);
    }
    return out.join("; ");
  });

  await check("data.json: 410 after revoke", async () => {
    const url = need(state.linkUrl, "link");
    need(state.linkId, "revoked link");
    const res = await http(new URL("data.json", url).href);
    const text = await res.text();
    expect(res.status === 410, `HTTP ${res.status}, want 410`);
    const body: unknown = JSON.parse(text);
    expect(isObj(body) && body["error"] === "revoked", `body ${snippet(text)}`);
    return `410 ${text.trim()}`;
  });

  await check("agent view: 410 after revoke; a preview bot gets the plain shell", async () => {
    const url = need(state.linkUrl, "link");
    need(state.linkId, "revoked link");
    for (const [what, target] of [["share URL", url], ["index.md", new URL("index.md", url).href]] as const) {
      const res = await http(target);
      const text = await res.text();
      expect(res.status === 410, `${what}: HTTP ${res.status}, want 410`);
      expect(res.headers.get("content-type") === PLAIN, `${what}: content-type ${res.headers.get("content-type")}`);
      expectHeaders(res, TEXT_VIEW_HEADERS);
      expectVary(res, what === "index.md" ? "Accept" : SHARE_VARY);
      expect(text === "This link was revoked.", `${what}: body ${snippet(text)}`);
    }
    const bot = await http(url, { headers: { "User-Agent": PREVIEW_BOT_UA } });
    const botText = await bot.text();
    expect(bot.status === 200, `preview bot: HTTP ${bot.status}`);
    expect(!botText.includes(TITLE) && botText.includes("<title>kartka</title>"), "the preview bot still sees the title");
    return "410 \"This link was revoked.\" on both; the bot gets the shell without the title";
  });

  // 9a. Links between cards (4.11): a person's link to the source opens the target through the follow URL
  // `/<target>/<source>~<token>/`, and opens nothing that the source does not link to. Two requests on the source's
  // own link, none on the run's link.
  await check("links: a target with the reach meta, and a source that links to it, with its share link", async () => {
    const target = await mcp.ok("kartka_publish", {
      title: `${TITLE} target`,
      files: [{ path: "index.html", text: followPage("kartka smoke target", `<p>${MARKER_TARGET}</p>`, REACH_META) }],
    });
    state.followTarget = str(target["id"], "target id");
    const other = await mcp.ok("kartka_publish", {
      title: `${TITLE} unlinked`,
      files: [{ path: "index.html", text: followPage("kartka smoke unlinked", "<p>Nothing links here.</p>", REACH_META) }],
    });
    state.followOther = str(other["id"], "unlinked id");
    const source = await mcp.ok("kartka_publish", {
      title: `${TITLE} source`,
      files: [{ path: "index.html", text: followPage("kartka smoke source", `<p><a href="kartka:${state.followTarget}">The target</a></p>`) }],
      links: [{ person: PERSON, level: "view" }],
    });
    const id = str(source["id"], "source id");
    state.followSource = id;
    const links = Array.isArray(source["links"]) ? source["links"].filter(isObj) : [];
    expect(links.length === 1 && links[0]?.["error"] === undefined, `links ${snippet(JSON.stringify(links.map((l) => [l["person"], l["error"]])))}`);
    state.followRoot = shareToken(id, str(links[0]?.["url"], "links[0].url"));
    // The target is the publisher's own and opted in: no link warning (7, the link checks).
    const view = source["agent_view"];
    const warned = isObj(view) && Array.isArray(view["warnings"]) ? view["warnings"].filter(isObj).map((w) => String(w["code"])) : [];
    const linkCodes = warned.filter((c) => c === "unknown_card" || c === "not_yours" || c === "not_reachable");
    expect(linkCodes.length === 0, `agent_view link warnings ${JSON.stringify(linkCodes)}`);
    return `target ${state.followTarget}, unlinked ${state.followOther}, source ${id} with a link for "${PERSON}"`;
  });

  await check("links: the target opens through the follow URL; an unlinked page is 404", async () => {
    const id = need(state.followSource, "source id");
    const target = need(state.followTarget, "target id");
    const unlinked = need(state.followOther, "unlinked id");
    const token = need(state.followRoot, "source link token");
    const via = (card: string): string => `${cfg.shell}/${card}/${id}~${token}/index.md`;
    const res = await http(via(target));
    const text = await res.text();
    expect(res.status === 200, `target: HTTP ${res.status}: ${snippet(text)}`);
    expect(res.headers.get("content-type") === PLAIN, `target: content-type ${res.headers.get("content-type")}`);
    expectHeaders(res, TEXT_VIEW_HEADERS);
    expect(text.includes(MARKER_TARGET), "target: the text view lacks the target's text");
    const no = await http(via(unlinked));
    const noText = await no.text();
    expect(no.status === 404, `unlinked: HTTP ${no.status}, want 404`);
    expect(noText === "Not found.", `unlinked: body ${snippet(noText)}`);
    return `200 index.md through the source (${text.length} chars); 404 "Not found." for the unlinked page`;
  });
}

// 10. Cleanup, at most once: on the normal path, after a crash, or on Ctrl-C. Both paths await the same promise,
// so neither exits while the other's kartka_trash is still in flight.
let cleaning: Promise<void> | null = null;
function cleanup(): Promise<void> {
  cleaning ??= runCleanup();
  return cleaning;
}

async function runCleanup(): Promise<void> {
  state.a?.close();
  state.b?.close();
  const ids = [state.id, state.followSource, state.followTarget, state.followOther].filter((x): x is string => x !== undefined);
  if (ids.length === 0) {
    console.log("     -      cleanup: nothing published, nothing to delete");
    return;
  }
  for (const id of ids) {
    await check("cleanup: kartka_trash", async () => {
      const body = await mcp.ok("kartka_trash", { ref: id });
      return `artifact ${id} in the trash, purged at ${str(body["purge_at"], "purge_at")}`;
    });
  }
}

function finish(): never {
  const s = ((performance.now() - started) / 1000).toFixed(1);
  if (mcp.largest.bytes > 0) console.log(`largest MCP tool reply: ${mcp.largest.tool}, ${kb(mcp.largest.bytes)}`);
  const verdict = interrupted ? "INTERRUPTED" : tally.fail === 0 ? "OK" : "FAILED";
  const soft = tally.soft > 0 ? `, ${tally.soft} soft (another site failed; not counted)` : "";
  console.log(`${verdict}: ${tally.pass} passed, ${tally.fail} failed${soft} in ${s} s`);
  // Exit explicitly: a socket left half-open would keep Node alive.
  process.exit(interrupted ? 130 : tally.fail === 0 ? 0 : 1);
}

process.once("SIGINT", () => {
  console.log("interrupted; cleaning up");
  interrupted = true;
  void cleanup().finally(finish);
});

try {
  await runChecks();
} catch (e) {
  // check() never throws; this is a bug in the script itself.
  tally.fail++;
  console.log(`FAIL        -   script error: ${redact(describe(e))}`);
} finally {
  await cleanup();
}
finish();
