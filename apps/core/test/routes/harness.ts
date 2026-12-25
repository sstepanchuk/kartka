// The route goldens' harness (CODEMAP 8). Every request goes through the Worker's own entry
// (src/index.ts `fetch`, routed by Host) with the real bindings wrapped, so a golden records what the edge does: the
// status, every header, the body bytes, each Durable Object call with its arguments, each rate-limit slot, each R2
// operation and each ASSETS request. Nothing in src/ is changed or hooked: the Access assertion is signed with the
// per-run key whose JWKS the Worker fetches like production (vitest.config.ts).
//
// Determinism: the clock is frozen (vi fake Date, which the DOs in this isolate share), card ids and revisions are
// fixed per file, and every value that is random by design (link ids, member ids, file ids, upload ids, the text
// view's nonce) is replaced by a named placeholder (Scrub). Build outputs are placeholders too (BUILD_SCRUBS), so a
// rebuild of the browser code does not touch these goldens; `pnpm sameness` checks those bytes.
//
// Goldens: one text file per route family under ./golden/. Default: compare, never write; a missing file fails.
// Write: `VITE_KARTKA_GOLDEN_WRITE=1` (only `VITE_` variables reach workerd) or vitest's own `-u`. In apps/core,
// after `pnpm configure`: `VITE_KARTKA_GOLDEN_WRITE=1 npx vitest run test/routes`; review the diff, then commit it.

import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env as baseEnv } from "cloudflare:workers";
import { afterAll, expect, vi } from "vitest";
import { RT_VERSION } from "../../src/generated/rt.gen.ts";
import { expectBites, flipByte, flipHeader } from "../support/teeth.ts";
import { signAccess } from "../support/access.ts";
import RT_SOURCE from "../../src/generated/rt.gen.ts";
import worker from "../../src/index.ts";

/** Test-only binding from vitest.config.ts: the private half of the Access team's JWKS. */
export const env = baseEnv as Env;

// ---------------------------------------------------------------------------------------------------------
// Clock

/** 2026-12-24 12:00:00 UTC: the release day of the tag under test. */
const T0 = Date.UTC(2026, 11, 24, 12, 0, 0);

/** Freezes Date (and only Date: timers stay real) at T0. Call in beforeAll; afterAll restores it. */
export function freezeClock(at = T0): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at);
  afterAll(() => {
    vi.useRealTimers();
  });
}

/** Moves the frozen clock forward. */
export function advance(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

export function nowS(): number {
  return Math.floor(Date.now() / 1000);
}

// ---------------------------------------------------------------------------------------------------------
// Placeholders

/** Values to replace with names in every recorded line: the longest first, so a token goes before its link id. */
export class Scrub {
  private readonly pairs = new Map<string, string>();

  add(value: string, name: string): string {
    if (value === "") throw new Error(`empty value for ${name}`);
    const had = this.pairs.get(value);
    if (had !== undefined && had !== name) throw new Error(`${value} is already ${had}, not ${name}`);
    this.pairs.set(value, name);
    return value;
  }

  has(value: string): boolean {
    return this.pairs.has(value);
  }

  apply(text: string): string {
    let out = text;
    // The text view's fence nonce: random by design (view/render/view.ts newNonce).
    const nonce = /untrusted content ([0-9a-f]{16}) -----/.exec(out)?.[1];
    if (nonce !== undefined) out = out.replaceAll(nonce, "<nonce>");
    for (const [from, to] of [...this.pairs].sort((a, b) => b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1))) {
      out = out.replaceAll(from, to);
    }
    return out;
  }
}

/**
 * Build outputs that a browser-code rebuild changes: the rt source and version (content HTML, its ETag and cache
 * key), the hashed names of the locale and share files. Their bytes are `pnpm sameness`'s; here they are names.
 */
export function buildScrub(text: string): string {
  const out = text.replaceAll(RT_SOURCE, "<RT_SOURCE>").replaceAll(RT_VERSION, "<RT_VERSION>");
  return out
    .replace(/\b([ls])-([a-z]{2})\.[0-9a-f]{8}\.json\b/g, "$1-$2.<hash>.json")
    .replace(/\bshare\.[0-9a-f]{8}\.(js|css)\b/g, "share.<hash>.$1");
}

// ---------------------------------------------------------------------------------------------------------
// The recording env

type Rec = { do: string[]; slots: string[]; r2: string[]; assets: string[] };

export type Rig = {
  env: Env;
  rec: Rec;
  /** Binding keys (after scrub) that the fake LINK_RATE refuses. */
  full: Set<string>;
  /** When true, LINK_RATE.limit throws (a binding error lets the request through). */
  bindingThrows: { on: boolean };
  /**
   * `<DO name>.<method>` (raw DO name) whose call throws, as an unreachable DO would; `r2.put` fails every put,
   * `r2.put.midway` a streamed put after its first chunk.
   */
  failing: Set<string>;
  scrub: Scrub;
  counters: { file: number };
};

function argText(a: unknown): string {
  if (a instanceof Request) {
    const hs = [...a.headers].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([k, v]) => `${k}: ${v}`);
    return `Request(${a.method} ${a.url} {${hs.join("; ")}})`;
  }
  if (a === undefined) return "undefined";
  return JSON.stringify(a);
}

/** A stub whose every method call is recorded as `<label>.<method>(args)`, and may be made to throw. */
function recordingStub<T extends object>(stub: T, name: string, label: string, rig: Rig): T {
  return new Proxy(stub, {
    get(t, k) {
      const v = Reflect.get(t, k) as unknown;
      if (typeof k !== "string" || typeof v !== "function" || k === "then") return v;
      return (...args: unknown[]) => {
        // The Worker mints a file id per upload (newFileId), refused or not: named in call order.
        const file = k === "recordFile" ? (args[1] as { id?: unknown } | undefined)?.id : undefined;
        if (typeof file === "string" && !rig.scrub.has(file)) rig.scrub.add(file, `<file:${++rig.counters.file}>`);
        rig.rec.do.push(`${label}.${k}(${args.map(argText).join(", ")})`);
        if (rig.failing.has(`${name}.${k}`)) return Promise.reject(new Error("test: DO unavailable"));
        // Reflect.apply: an RPC method stub answers every property, `apply` too, as a remote method.
        return Reflect.apply(v as (...a: unknown[]) => unknown, t, args);
      };
    },
  });
}

export function makeRig(scrub = new Scrub()): Rig {
  const rec: Rec = { do: [], slots: [], r2: [], assets: [] };
  const rig: Rig = {
    env: undefined as unknown as Env,
    rec,
    full: new Set(),
    bindingThrows: { on: false },
    failing: new Set(),
    scrub,
    counters: { file: 0 },
  };
  const artifactNames = new Map<string, string>();
  const art = env.ARTIFACT;
  const ARTIFACT = {
    idFromName: (name: string) => {
      const id = art.idFromName(name);
      artifactNames.set(id.toString(), name);
      return id;
    },
    idFromString: (s: string) => art.idFromString(s),
    get: (id: DurableObjectId) => {
      const name = artifactNames.get(id.toString()) ?? id.toString();
      return recordingStub(art.get(id), name, name, rig);
    },
  };
  const spaceNames = new Map<string, string>();
  const sp = env.SPACE;
  const SPACE = {
    idFromName: (name: string) => {
      const id = sp.idFromName(name);
      spaceNames.set(id.toString(), `space(${name})`);
      return id;
    },
    idFromString: (s: string) => {
      const id = sp.idFromString(s);
      spaceNames.set(id.toString(), `space(${s})`);
      return id;
    },
    get: (id: DurableObjectId) => {
      const name = spaceNames.get(id.toString()) ?? `space(${id.toString()})`;
      return recordingStub(sp.get(id), name, name, rig);
    },
  };
  const LINK_RATE = {
    limit: async ({ key }: RateLimitOptions) => {
      const k = scrub.apply(key);
      if (rig.bindingThrows.on) {
        rec.slots.push(`${k} (binding error)`);
        throw new Error("test: binding error");
      }
      const ok = !rig.full.has(k);
      rec.slots.push(ok ? k : `${k} (refused)`);
      return { success: ok };
    },
  };
  const b = env.BUCKET;
  const BUCKET = {
    get: (key: string, opts?: R2GetOptions) => {
      rec.r2.push(`get ${key}`);
      return b.get(key, opts);
    },
    head: (key: string) => {
      rec.r2.push(`head ${key}`);
      return b.head(key);
    },
    put: (key: string, value: Parameters<R2Bucket["put"]>[1], opts?: R2PutOptions) => {
      const meta = opts === undefined ? "" : ` ${JSON.stringify(opts)}`;
      rec.r2.push(`put ${key}${meta}`);
      if (rig.failing.has("r2.put")) return Promise.reject(new Error("test: R2 put failed"));
      // R2 takes the first chunk of a streamed body, then fails, as a put can mid-stream.
      if (rig.failing.has("r2.put.midway") && value instanceof ReadableStream) {
        const r = (value as ReadableStream<Uint8Array>).getReader();
        return r
          .read()
          .then(() => r.cancel(new Error("test: R2 put failed midway")))
          .then(() => Promise.reject(new Error("test: R2 put failed midway")));
      }
      return b.put(key, value, opts);
    },
    delete: (keys: string | string[]) => {
      rec.r2.push(`delete ${JSON.stringify(keys)}`);
      return b.delete(keys);
    },
    list: (opts?: R2ListOptions) => {
      rec.r2.push(`list ${JSON.stringify(opts ?? {})}`);
      return b.list(opts);
    },
  };
  const ASSETS = {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input as RequestInfo, init);
      const hs = [...req.headers].sort((x, y) => (x[0] < y[0] ? -1 : 1)).map(([k, v]) => `${k}: ${v}`);
      rec.assets.push(`${req.method} ${new URL(req.url).pathname}${hs.length > 0 ? ` {${hs.join("; ")}}` : ""}`);
      return env.ASSETS.fetch(req);
    },
  };
  rig.env = {
    ...env,
    ARTIFACT: ARTIFACT as unknown as Env["ARTIFACT"],
    SPACE: SPACE as unknown as Env["SPACE"],
    LINK_RATE: LINK_RATE as unknown as Env["LINK_RATE"],
    BUCKET: BUCKET as unknown as R2Bucket,
    ASSETS: ASSETS as unknown as Env["ASSETS"],
  };
  return rig;
}

/** An env whose token keys are too short: every HMAC throws, which reaches each route's own 500 profile. */
export function brokenKeys(rig: Rig): Env {
  return { ...rig.env, K_LINK: "short", K_CONTENT: "short", K_VIEW: "short", K_IMAGE: "short" };
}

// ---------------------------------------------------------------------------------------------------------
// Requests and their record

export type Sent = {
  status: number;
  headers: Headers;
  bytes: Uint8Array;
  text: string;
  json: unknown;
  /** The record lines of this case, scrubbed. */
  lines: string[];
};

const RT_BYTES = new TextEncoder().encode(RT_SOURCE).byteLength;

/** `content-length: n` and `content-range: bytes a-b/n` of HTML with rt: n as `<RT_SOURCE>+k`. */
function rtLength(h: string, status: number): string {
  const named = (n: string) => `<RT_SOURCE>+${Number(n) - RT_BYTES}`;
  // A 206's length is the range's own.
  if (h.startsWith("content-length: ")) return status === 206 ? h : `content-length: ${named(h.slice(16))}`;
  return h.startsWith("content-range: ") ? h.replace(/\/(\d+)$/, (_m, n: string) => `/${named(n)}`) : h;
}

/** Request headers worth showing: what the test set, sorted, the Access assertion named. */
function requestLines(req: Request, scrub: Scrub): string[] {
  const out: string[] = [];
  for (const [k, v] of [...req.headers].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    out.push(`> ${k}: ${k === "cf-access-jwt-assertion" ? (jwtNames.get(v) ?? "<jwt>") : buildScrub(scrub.apply(v))}`);
  }
  return out;
}

/**
 * Headers the runtime's Cache API adds on a hit, with the wall clock in them; a route that passes a hit's headers
 * through (the image proxy) shows them. Their presence is pinned, not their value.
 */
const CLOCK_HEADERS: ReadonlySet<string> = new Set(["date", "age"]);

/** Response headers, sorted; clock-owned values named. */
function headerLines(h: Headers): string[] {
  const out: string[] = [];
  for (const [k, v] of [...h].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)))
    out.push(`${k}: ${CLOCK_HEADERS.has(k) ? "<runtime clock>" : v}`);
  return out;
}

const decoder = new TextDecoder();

function isTextual(type: string | null): boolean {
  if (type === null) return true;
  return /^(text\/|application\/json)/i.test(type);
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Known bodies, printed by name: the static index.html once per file, and build outputs. */
export class Bodies {
  private readonly named = new Map<string, string>();
  /** Lines of a named HTML body to diff against (the shell page). */
  private base: { name: string; lines: string[] } | null = null;

  name(text: string, name: string): void {
    this.named.set(text, name);
  }

  /** A body that other bodies are shown as a diff of (index.html and its rewrites). */
  diffBase(text: string, name: string): void {
    this.name(text, name);
    this.base = { name, lines: text.split("\n") };
  }

  describe(text: string): string[] | null {
    const n = this.named.get(text);
    if (n !== undefined) return [`< body: ${n}`];
    if (this.base === null) return null;
    const lines = text.split("\n");
    if (lines.length !== this.base.lines.length || text.length < 200) return null;
    const out = [`< body: ${this.base.name} with:`];
    for (let i = 0; i < lines.length; i++)
      if (lines[i] !== this.base.lines[i]) out.push(`<   line ${i + 1}: ${JSON.stringify(lines[i])}`);
    return out;
  }
}

/**
 * The shell's index.html as ASSETS serves it, as the base other shell pages are shown as a diff of. Its ETag is a
 * build output (ASSETS' hash of the built file), so it is named, not pinned; its `-h1` variants stay visible.
 */
export async function shellIndex(scrub: Scrub): Promise<Bodies> {
  const index = await env.ASSETS.fetch(new Request(`${SHELL}/`));
  const etag = (index.headers.get("ETag") ?? "").replace(/^(?:W\/)?"|"$/g, "");
  if (etag !== "") scrub.add(etag, "<index.html etag>");
  const bodies = new Bodies();
  bodies.diffBase(await index.text(), "<index.html>");
  return bodies;
}

/** The ETag ASSETS gives the shell's index.html in this build, quoted as a browser sends it back (never pinned). */
export async function indexEtag(): Promise<string> {
  const e = (await env.ASSETS.fetch(new Request(`${SHELL}/`))).headers.get("ETag") ?? "";
  return `"${e.replace(/^(?:W\/)?"|"$/g, "")}"`;
}

type SendOpts = {
  env?: Env;
  bodies?: Bodies;
  note?: string;
  /** Names random values of the answer (a file id, an upload id) before the record is scrubbed. */
  learn?: (json: unknown, text: string) => void;
  /** Changes the Worker's answer before it is recorded (the mutation checks: a changed answer must fail). */
  mutate?: (res: Response) => Response | Promise<Response>;
};

/** The body's bytes; a stream that fails part way (a body cut at a cap) gives the bytes before it and the error. */
async function readBody(res: Response): Promise<{ bytes: Uint8Array<ArrayBuffer>; failed: string | null }> {
  if (res.body === null) return { bytes: new Uint8Array(0), failed: null };
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  let failed: string | null = null;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      parts.push(r.value);
      size += r.value.byteLength;
    }
  } catch (e) {
    failed = e instanceof Error ? e.message : String(e);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.byteLength;
  }
  return { bytes, failed };
}

/** One request through the Worker's entry; `ctx.waitUntil` work is awaited before the record is read. */
export async function send(rig: Rig, title: string, req: Request, opts: SendOpts = {}): Promise<Sent> {
  rig.rec.do.length = 0;
  rig.rec.slots.length = 0;
  rig.rec.r2.length = 0;
  rig.rec.assets.length = 0;
  const reqLines = requestLines(req, rig.scrub);
  const url = new URL(req.url);
  const method = req.method;
  const ctx = createExecutionContext();
  let res: Response;
  try {
    res = await worker.fetch(req as Request<unknown, IncomingRequestCfProperties>, opts.env ?? rig.env, ctx);
  } catch (e) {
    // An exception that leaves the Worker (the routes outside the shell's catch: /mcp, /open): the runtime answers
    // with its own error page. Pinned as such.
    await waitOnExecutionContext(ctx).catch(() => {});
    const s = rig.scrub;
    const lines = [
      `## ${s.apply(title)}`,
      `> ${method} ${url.host === "kartka.example.com" ? "" : `//${url.host}`}${buildScrub(s.apply(url.pathname + url.search))}`,
      ...reqLines,
    ];
    lines.push(`< throws: ${e instanceof Error ? e.message : String(e)} (the runtime's own error answer)`);
    lines.push(rig.rec.do.length === 0 ? "do: -" : `do: ${rig.rec.do.map((d) => s.apply(d)).join("\n  ")}`);
    lines.push(rig.rec.slots.length === 0 ? "slots: -" : `slots: ${rig.rec.slots.join(", ")}`);
    return { status: 0, headers: new Headers(), bytes: new Uint8Array(0), text: "", json: null, lines };
  }
  if (opts.mutate !== undefined) res = await opts.mutate(res);
  let bytes = new Uint8Array(0);
  let failed: string | null = null;
  let wsLines: string[] = [];
  if (res.webSocket !== null) {
    wsLines = await socketLines(res.webSocket);
  } else {
    ({ bytes, failed } = await readBody(res));
  }
  await waitOnExecutionContext(ctx);
  const type = res.headers.get("Content-Type");
  const text = isTextual(type) ? decoder.decode(bytes) : "";
  let json: unknown = null;
  try {
    json = text === "" ? null : JSON.parse(text);
  } catch {
    json = null;
  }
  opts.learn?.(json, text);
  const s = rig.scrub;
  const lines: string[] = [`## ${s.apply(title)}`];
  if (opts.note !== undefined) lines.push(`(${opts.note})`);
  const where = url.host === "kartka.example.com" ? "" : `//${url.host}`;
  lines.push(`> ${method} ${where}${buildScrub(s.apply(url.pathname + url.search))}`);
  lines.push(...reqLines);
  lines.push(`< ${res.status}`);
  // Agent HTML carries rt: its length and a range's total hold rt's bytes, which a rebuild changes.
  const withRt = (res.headers.get("ETag") ?? "").includes(RT_VERSION);
  for (const h of headerLines(res.headers))
    lines.push(`< ${buildScrub(s.apply(withRt ? rtLength(h, res.status) : h))}`);
  if (failed !== null) {
    // How many bytes came before the error depends on how far the reader got (an errored stream drops what it had
    // queued): not pinned; `bytes` of the answer holds them.
    lines.push(`< body: the stream failed${bytes.byteLength > 0 ? " part way" : " before its first byte"}: ${failed}`);
  } else if (res.webSocket !== null) {
    lines.push(...wsLines.map((l) => buildScrub(s.apply(l))));
  } else if (bytes.byteLength === 0) {
    lines.push("< body: (none)");
  } else if (!isTextual(type)) {
    lines.push(`< body: ${bytes.byteLength} bytes, sha256 ${await sha256Hex(bytes)}`);
  } else {
    const named = opts.bodies?.describe(text);
    if (named !== undefined && named !== null) lines.push(...named);
    else {
      const shown = buildScrub(s.apply(text));
      const body = shown.split("\n");
      if (body.length === 1) lines.push(`< body: ${body[0]}`);
      else {
        lines.push(`< body (${body.length} lines):`);
        for (const l of body) lines.push(`<| ${l}`);
      }
    }
  }
  lines.push(rig.rec.do.length === 0 ? "do: -" : `do: ${rig.rec.do.map((d) => s.apply(d)).join("\n  ")}`);
  lines.push(rig.rec.slots.length === 0 ? "slots: -" : `slots: ${rig.rec.slots.join(", ")}`);
  if (rig.rec.r2.length > 0) lines.push(`r2: ${rig.rec.r2.map((r) => buildScrub(s.apply(r))).join("\n  ")}`);
  if (rig.rec.assets.length > 0) lines.push(`assets: ${rig.rec.assets.map((a) => buildScrub(s.apply(a))).join(", ")}`);
  return { status: res.status, headers: res.headers, bytes, text, json, lines };
}

/** The socket's first message (the welcome, or a refusal's bye) and its close, then the client closes. */
async function socketLines(ws: WebSocket): Promise<string[]> {
  const msgs: string[] = [];
  let resolveFirst: () => void = () => {};
  const first = new Promise<void>((r) => {
    resolveFirst = r;
  });
  const closed = new Promise<string>((r) => {
    ws.addEventListener("close", (ev) => {
      r(`ws close: ${ev.code} ${JSON.stringify(ev.reason)}`);
      resolveFirst();
    });
  });
  ws.addEventListener("message", (ev) => {
    msgs.push(typeof ev.data === "string" ? ev.data : "(binary)");
    resolveFirst();
  });
  ws.accept();
  // The protocol's first message (proto ws.ts HelloMessage); nothing comes before it on a live socket.
  try {
    ws.send(JSON.stringify({ t: "hello" }));
  } catch {
    // a refused socket may be closed already
  }
  const timeout = new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 3000));
  await Promise.race([first, timeout]);
  // A refusal (`bye`, or a close with no message) closes right after: wait for it. A live socket stays open, and
  // the test closes it after a short grace (a close that came anyway would show).
  const refused = msgs.length === 0 || /^\{"t":"bye"/.test(msgs[0] ?? "");
  const close = await Promise.race([closed, new Promise<null>((r) => setTimeout(() => r(null), refused ? 3000 : 50))]);
  const out = msgs.map((m) => `ws message: ${m}`);
  if (close !== null) out.push(close);
  else {
    out.push("ws close: (open; the test closed it)");
    try {
      ws.close(1000, "test");
    } catch {
      // already closing
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------
// Request builders

export const SHELL = "https://kartka.example.com";
export const CONTENT = "https://u.kartka.example.com";

export const CHROME =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
/** What a browser's navigation sends (view/detect.ts rule 3). */
export const NAVIGATE: Readonly<Record<string, string>> = {
  "Sec-Fetch-Mode": "navigate",
  "Sec-Fetch-Dest": "document",
  "User-Agent": CHROME,
};
/** A link-preview bot (view/detect.ts rule 4). */
export const BOT: Readonly<Record<string, string>> = { "User-Agent": "TelegramBot (like TwitterBot)" };
/** An agent that asks for markdown (rule 2). */
export const MARKDOWN: Readonly<Record<string, string>> = { Accept: "text/markdown", "User-Agent": "curl/8.7.1" };
/** A plain client (rule 6). */
export const CURL: Readonly<Record<string, string>> = { "User-Agent": "curl/8.7.1" };

export function req(
  path: string,
  init: { method?: string; headers?: Record<string, string>; body?: BodyInit | null; host?: string } = {},
): Request {
  const base = init.host ?? SHELL;
  return new Request(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: init.headers ?? {},
    ...(init.body === undefined || init.body === null ? {} : { body: init.body }),
  });
}

// ---------------------------------------------------------------------------------------------------------
// Access assertions (RS256, as Access forwards them): support/access.ts signAccess, the per-run key of vitest.config.ts

const jwtNames = new Map<string, string>();

/** An Access assertion for `email`, valid for 10 minutes from the frozen clock; it shows as `<jwt:email>`. */
export async function accessJwt(
  email: string,
  over: { aud?: string; iss?: string; exp?: number } = {},
): Promise<string> {
  const now = nowS();
  const jwt = await signAccess(email, {
    now,
    ...(over.aud === undefined ? {} : { aud: [over.aud] }),
    ...(over.iss === undefined ? {} : { iss: over.iss }),
    ...(over.exp === undefined ? {} : { ttl: over.exp - now }),
  });
  const tag =
    over.aud !== undefined
      ? ":wrong-aud"
      : over.iss !== undefined
        ? ":wrong-iss"
        : over.exp !== undefined
          ? ":exp"
          : "";
  jwtNames.set(jwt, `<jwt:${email}${tag}>`);
  return jwt;
}

// ---------------------------------------------------------------------------------------------------------
// Goldens

const GOLDENS = import.meta.glob("./golden/*.txt", { query: "?raw", import: "default", eager: true });

type SnapshotStateLike = { _updateSnapshot?: string };

function writeMode(): boolean {
  if (import.meta.env["VITE_KARTKA_GOLDEN_WRITE"] === "1") {
    const st = (expect.getState() as unknown as { snapshotState?: SnapshotStateLike }).snapshotState;
    if (st === undefined || st._updateSnapshot === undefined)
      throw new Error("this vitest has no snapshot state: write the goldens with `vitest run test/routes -u`");
    st._updateSnapshot = "all";
    return true;
  }
  return (
    (expect.getState() as unknown as { snapshotState?: SnapshotStateLike }).snapshotState?._updateSnapshot === "all"
  );
}

/** A golden table: the cases of one route family, in order, compared whole with ./golden/<name>.txt. */
export class Table {
  readonly name: string;
  private readonly parts: string[] = [];

  constructor(name: string, intro: string) {
    this.name = name;
    this.parts.push(`# ${name}\n\n${intro.trim()}\n`);
  }

  add(lines: readonly string[]): void {
    this.parts.push(lines.join("\n"));
  }

  text(): string {
    return `${this.parts.join("\n\n")}\n`;
  }

  async check(): Promise<void> {
    const path = `./golden/${this.name}.txt`;
    claimed.add(path);
    const got = this.text();
    if (writeMode()) {
      await expect(got).toMatchFileSnapshot(path);
      return;
    }
    const want = GOLDENS[path];
    if (want === undefined)
      throw new Error(`no golden ${path}: write it with VITE_KARTKA_GOLDEN_WRITE=1 or vitest -u (harness.ts header)`);
    expect(got, `${path} (update: VITE_KARTKA_GOLDEN_WRITE=1)`).toBe(want);
  }
}

const claimed = new Set<string>();

/** The goldens are being written (`VITE_KARTKA_GOLDEN_WRITE=1`): the mutation checks skip, there is nothing to bite. */
export const GOLDEN_WRITE = import.meta.env["VITE_KARTKA_GOLDEN_WRITE"] === "1";

/** One case's block (from its `## title` line) of the stored golden ./golden/<table>.txt, or undefined. */
function storedCase(table: string, title: string): string | undefined {
  const text = GOLDENS[`./golden/${table}.txt`];
  if (typeof text !== "string") return undefined;
  const blocks = text.replace(/\n$/, "").split(/\n\n(?=## )/);
  const mine = blocks.filter((b) => b === `## ${title}` || b.startsWith(`## ${title}\n`));
  if (mine.length > 1) throw new Error(`${table}: ${mine.length} cases are titled ${JSON.stringify(title)}`);
  return mine[0];
}

/**
 * The mutation check of a routes golden file: a case that holds no state (it answers the same each time) is sent
 * again and must equal its stored block; then sent with its status, one header, or one byte of its body changed,
 * each of which must differ from it.
 */
export async function expectCaseBites(
  rig: Rig,
  table: string,
  title: string,
  request: () => Request,
  opts: SendOpts = {},
): Promise<void> {
  // A write run (the env switch or vitest -u) has nothing to bite: the stored files are the ones being replaced.
  if (writeMode()) return;
  const render = async (mutate?: (res: Response) => Response | Promise<Response>) =>
    (await send(rig, title, request(), mutate === undefined ? opts : { ...opts, mutate })).lines.join("\n");
  const same = (res: Response, init: { status?: number; headers?: Headers; body?: BodyInit | null }) =>
    new Response(init.body === undefined ? res.body : init.body, {
      status: init.status ?? res.status,
      headers: init.headers ?? res.headers,
    });
  expectBites(`${table}: ${title}`, storedCase(table, title), await render(), {
    "the status": await render((res) => same(res, { status: res.status === 404 ? 410 : 404 })),
    "a header": await render((res) => same(res, { headers: flipHeader(res.headers) })),
    "one byte of the body": await render(async (res) => {
      const text = await res.text();
      return same(res, { body: text === "" ? "a" : flipByte(text) });
    }),
  });
}

/**
 * In afterAll of a test file: every golden whose name starts with `prefix` was compared by some test of the file, so
 * a dropped table fails instead of leaving a stale file.
 */
export function noOrphans(prefix: string): void {
  afterAll(() => {
    if (writeMode()) return;
    const mine = Object.keys(GOLDENS).filter((p) => p.startsWith(`./golden/${prefix}`));
    expect(
      mine.filter((p) => !claimed.has(p)),
      `goldens of ${prefix} that no test compared`,
    ).toEqual([]);
  });
}
