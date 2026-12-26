// The local workerd rehearsal of a storage migration (CODEMAP 8; decision 124 Q6: MG1-MG3,
// each its own release after the refactor release). It builds two commits, runs them in turn on ONE local state
// directory, and drives each through the real Worker the way the smoke test drives production (MCP with an Access
// assertion, the share links, the follow URLs, the socket, the uploads, the content host), but in local workerd only:
//
//   1. OLD (a release tag): make cards with links, a member, a follow, files and uploads; read everything twice (the
//      reads must not depend on the run); stop.
//   2. NEW (the migration's commit) on the same state: each read that reaches a DO must answer what OLD answered
//      (the shell page and a page's HTML carry the build's own files, so those two are compared within a build);
//      every DO wakes at the new schema_version. With --item, the item's release view
//      (apps/core/test/migrate/items/<item>.ts) must turn each new DO's rows into the old ones exactly.
//   3. OLD again: each DO class the migration touched must refuse to open (migrate() throws "schema_version N is
//      newer than this code (M)", seen in the runtime log), the reads that reach such a DO fail, the others answer
//      as in 1, and no row changes. So the loss of the rollback is seen, not assumed.
//   4. NEW again: the same reads as in 2, then a write, its read back and a new card; then a page write and an agent
//      upload on A, whose day counters must count on from the rows that NEW read after the migration (2).
//
//   node scripts/test/migrate-rehearse.ts [--new <ref>] [--old <ref>] [--item <name>] [--builds <dir>] [--state <dir>]
//     [--keep <dir>]
//   node scripts/test/migrate-rehearse.ts --offline --item <name> [--new <ref>] [--old <ref>] [--builds <dir>]
//
// --offline runs the offline rehearsal on the same two builds instead, the workerd tests in each build's own tree:
// the item's own seed (apps/core/test/migrate/<item>/, when the new build has one) is made again in the OLD build's
// tree and must equal the recorded seed.json; then, in the NEW build's tree, every storage compat file under the
// item's lists (test/migrate/vitest.config.ts) and the main suite's test/migrate/ files.
//
// --old defaults to the newest r-* tag, --new to HEAD. Each ref is built in its own detached git worktree under
// --builds (default <tmp>/kartka-rehearse/builds; reused while it is clean and at the same commit): `pnpm install
// --offline` (a lockfile whose entries this tree's lockfile holds is trusted as it is), configure with the example
// config, and `wrangler deploy --dry-run --outdir` with that tree's own wrangler. The state directory (--state,
// default a new <tmp>/kartka-rehearse/state-<time>; it must be empty) is what `wrangler dev --persist-to` would use;
// it keeps reads/<phase>.json and logs/<phase>.log for review. The runtime is the Miniflare of the tree this script is
// in, the same for both builds, as production runs both on one platform. Local only: the example config, fake keys,
// a key pair made per run for the Access assertions (the Worker's JWKS fetch is answered locally), every other
// outbound request refused; nothing reaches Cloudflare. No token is printed. --keep <dir> (new or empty) keeps a copy
// of the state after each phase (<dir>/<phase>, a --persist-to directory for `wrangler dev`) and the world's ids and
// link tokens (<dir>/world.json: tokens of the fake keys, valid on these copies only), for a pass by hand.
//
// Exit code: 0 when every check passes, 1 when one fails, 2 on a usage error.

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

// node:sqlite (Node 24) warns on load that it is experimental: that one line only is dropped, the rest still print.
const shown = process.listeners("warning");
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (!(w.name === "ExperimentalWarning" && /SQLite/.test(w.message))) for (const l of shown) l(w);
});
const { DatabaseSync } = await import("node:sqlite");

const REPO = fileURLToPath(new URL("../../", import.meta.url));
type Kind = "artifact" | "space";
const KINDS: readonly Kind[] = ["artifact", "space"];
const CLASS: Readonly<Record<Kind, string>> = { artifact: "ArtifactDO", space: "SpaceDO" };
/** Fake keys: the state never meets a real key (vitest.config.ts uses other fakes the same way). */
const KEYS = {
  K_LINK: "rehearse-link-key-0123456789abcdefghijklmn",
  K_CONTENT: "rehearse-content-key-0123456789abcdefghij",
  K_VIEW: "rehearse-view-key-0123456789abcdefghijklmn",
  K_IMAGE: "rehearse-image-key-0123456789abcdefghijk",
} as const;
const OWNER = "owner@example.com";
const EDITOR = "editor@example.com";

type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------------------------------------
// Arguments

const USAGE =
  "usage: node scripts/test/migrate-rehearse.ts [--offline] [--new <ref>] [--old <ref>] [--item <name>] [--builds <dir>] [--state <dir>] [--keep <dir>]";

type Args = {
  old: string;
  new: string;
  item: string | null;
  builds: string;
  state: string;
  keep: string | null;
  offline: boolean;
};

function parseArgs(argv: readonly string[]): Args {
  const flags = new Map<string, string>();
  let offline = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--offline") {
      offline = true;
      continue;
    }
    const [flag, inline] = a.split("=", 2) as [string, string | undefined];
    if (!["--old", "--new", "--item", "--builds", "--state", "--keep"].includes(flag))
      throw new UsageError(`unknown argument ${a}`);
    const value = inline ?? argv[++i];
    if (value === undefined || value === "") throw new UsageError(`${flag} needs a value`);
    flags.set(flag, value);
  }
  const base = join(tmpdir(), "kartka-rehearse");
  if (offline && !flags.has("--item")) throw new UsageError("--offline needs --item <name>");
  if (offline && (flags.has("--state") || flags.has("--keep")))
    throw new UsageError("--offline uses no state directory");
  return {
    offline,
    old: flags.get("--old") ?? newestTag(),
    new: flags.get("--new") ?? "HEAD",
    item: flags.get("--item") ?? null,
    builds: resolve(flags.get("--builds") ?? join(base, "builds")),
    state: resolve(flags.get("--state") ?? join(base, `state-${new Date().toISOString().replace(/[:.]/g, "-")}`)),
    keep: flags.has("--keep") ? resolve(flags.get("--keep")!) : null,
  };
}

class UsageError extends Error {}

function git(args: readonly string[], cwd = REPO): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function newestTag(): string {
  const tag = git(["tag", "--list", "r-*", "--sort=-creatordate"]).split("\n")[0];
  if (!tag) throw new UsageError("no r-* release tag: pass --old <ref>");
  return tag;
}

// ---------------------------------------------------------------------------------------------------------
// Builds

type Build = {
  readonly label: string;
  readonly root: string;
  readonly sha: string;
  /** The Worker as `wrangler deploy` would upload it. */
  readonly bundle: string;
  readonly config: string;
  /** The migration list lengths of its src/do/schema.ts: the schema_version its DOs open at. */
  readonly lists: Readonly<Record<Kind, number>>;
};

function run(
  cmd: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
): { ok: boolean; out: string } {
  const r = spawnSync(cmd, args, { cwd, env, encoding: "utf8" });
  return { ok: r.status === 0, out: `${r.stdout ?? ""}${r.stderr ?? ""}` };
}

function must(r: { ok: boolean; out: string }, what: string): void {
  if (!r.ok) throw new Error(`${what} failed:\n${r.out.slice(-2000)}`);
}

/** The `packages:` and `snapshots:` entries of a pnpm lockfile, each as its text. */
function lockEntries(text: string): Set<string> {
  const out = new Set<string>();
  let section = "";
  let entry: string[] = [];
  const flush = (): void => {
    if (entry.length > 0) out.add(`${section}\n${entry.join("\n").trimEnd()}`);
    entry = [];
  };
  for (const line of text.split("\n")) {
    if (/^\S/.test(line)) {
      flush();
      section = line;
    } else if (/^ {2}\S/.test(line)) {
      flush();
      entry.push(line);
    } else if (entry.length > 0) entry.push(line);
  }
  flush();
  return new Set([...out].filter((e) => e.startsWith("packages:") || e.startsWith("snapshots:")));
}

/**
 * pnpm verifies a lockfile against its supply-chain policies with the registry's metadata, which an offline install
 * cannot fetch for a lockfile it has not verified before. An older release's lockfile whose every entry this tree's
 * (verified) lockfile holds byte for byte names no package this tree has not installed, so it is trusted.
 */
function install(root: string): void {
  if (existsSync(join(root, "node_modules", ".modules.yaml"))) return;
  const first = run("pnpm", ["install", "--offline", "--frozen-lockfile"], root);
  if (first.ok) return;
  const mine = lockEntries(readFileSync(join(REPO, "pnpm-lock.yaml"), "utf8"));
  const theirs = [...lockEntries(readFileSync(join(root, "pnpm-lock.yaml"), "utf8"))];
  const unknown = theirs.filter((e) => !mine.has(e));
  if (unknown.length > 0)
    throw new Error(
      `pnpm install --offline failed, and ${unknown.length} lockfile entries are not in this tree's:\n${first.out.slice(-1500)}`,
    );
  must(run("pnpm", ["install", "--offline", "--frozen-lockfile", "--trust-lockfile"], root), `pnpm install in ${root}`);
}

async function build(ref: string, builds: string): Promise<Build> {
  const sha = git(["rev-parse", "--verify", `${ref}^{commit}`]);
  const label = `${ref.replace(/[^A-Za-z0-9._-]+/g, "_")}-${sha.slice(0, 12)}`;
  const root = join(builds, label);
  if (existsSync(root)) {
    if (git(["rev-parse", "HEAD"], root) !== sha) throw new Error(`${root} is not at ${sha}: remove it`);
    if (git(["status", "--porcelain", "--untracked-files=no"], root) !== "")
      throw new Error(`${root} has changes: remove it`);
  } else {
    mkdirSync(builds, { recursive: true });
    git(["worktree", "add", "--detach", root, sha]);
  }
  install(root);
  // The example config and state only (configure pairs them); a real config is never read.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    KARTKA_CONFIG: "kartka.config.example.json",
    KARTKA_ALLOW_EXAMPLE: "1",
  };
  delete env["KARTKA_STATE"];
  must(run(process.execPath, ["scripts/configure.ts"], root, env), `configure in ${root}`);
  const bundle = join(builds, `${label}.bundle`);
  must(
    run("pnpm", ["exec", "wrangler", "deploy", "--dry-run", "--outdir", bundle], join(root, "apps/core"), env),
    `the bundle of ${ref}`,
  );
  const schema = (await import(pathToFileURL(join(root, "apps/core/src/do/schema.ts")).href)) as Record<
    string,
    unknown
  >;
  const len = (name: string): number => {
    const list = schema[name];
    if (!Array.isArray(list)) throw new Error(`${ref}: src/do/schema.ts has no ${name}`);
    return list.length;
  };
  return {
    label: `${ref} (${sha.slice(0, 12)})`,
    root,
    sha,
    bundle,
    config: join(root, "apps/core/wrangler.jsonc"),
    lists: { artifact: len("ARTIFACT_MIGRATIONS"), space: len("SPACE_MIGRATIONS") },
  };
}

// ---------------------------------------------------------------------------------------------------------
// The runtime: Miniflare, from this tree, with the Worker of a build

type MfSocket = {
  accept(): void;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "message", fn: (e: { data: unknown }) => void): void;
  addEventListener(type: "close", fn: (e: { code: number; reason: string }) => void): void;
};
type MfResponse = Response & { webSocket?: MfSocket | null };
type Mf = {
  ready: Promise<URL>;
  dispatchFetch(url: string, init?: RequestInit): Promise<MfResponse>;
  dispose(): Promise<void>;
};
type MfModule = {
  Miniflare: new (opts: unknown) => Mf;
  NoOpLog: new () => unknown;
  convertV4MiniflareOptions(opts: unknown): unknown;
};
type Wrangler = {
  unstable_getMiniflareWorkerOptions(configPath: string): { workerOptions: Json & { bindings?: Json } };
  unstable_readConfig(args: { config: string }): { name?: string };
};

const coreRequire = createRequire(join(REPO, "apps/core/package.json"));
process.env["WRANGLER_LOG"] = "error";
const wrangler = coreRequire("wrangler") as Wrangler;
const mfModule = (await import(
  pathToFileURL(createRequire(coreRequire.resolve("wrangler")).resolve("miniflare")).href
)) as MfModule;

/** Access as Cloudflare would forward it: RS256 assertions for the configured team and AUD, keys made per run. */
class Access {
  private readonly keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  readonly jwks = JSON.stringify({
    keys: [{ ...this.keys.publicKey.export({ format: "jwk" }), kid: "rehearse", alg: "RS256", use: "sig" }],
  });
  readonly team: string;
  private readonly aud: string;

  constructor(team: string, aud: string) {
    this.team = team;
    this.aud = aud;
  }

  assertion(email: string): string {
    const b64 = (o: Json): string => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const head = `${b64({ alg: "RS256", kid: "rehearse", typ: "JWT" })}.${b64({ iss: `https://${this.team}`, aud: [this.aud], email, sub: email, iat: now, exp: now + 3600 })}`;
    return `${head}.${sign("RSA-SHA256", Buffer.from(head), this.keys.privateKey).toString("base64url")}`;
  }
}

class Runtime {
  private readonly mf: Mf;
  /** Sent with every request: the entry then keeps each request's Host, so one runtime serves both hosts. */
  private readonly secret: string;
  /** Every line the runtime logged (the Worker's console and the uncaught exceptions). */
  readonly logs: string[];
  /** Hosts of the outbound requests it refused. */
  readonly blocked: string[];

  private constructor(mf: Mf, secret: string, logs: string[], blocked: string[]) {
    this.mf = mf;
    this.secret = secret;
    this.logs = logs;
    this.blocked = blocked;
  }

  static async start(b: Build, state: string, access: Access, logFile: string): Promise<Runtime> {
    const { workerOptions } = wrangler.unstable_getMiniflareWorkerOptions(b.config);
    const name = wrangler.unstable_readConfig({ config: b.config }).name;
    if (!name) throw new Error(`${b.config} has no name`);
    // One bundled module: the rules for loose files do not apply.
    const { modulesRules: _rules, ...options } = workerOptions;
    const secret = randomBytes(24).toString("base64url");
    const logs: string[] = [];
    const blocked: string[] = [];
    writeFileSync(logFile, "");
    const mf = new mfModule.Miniflare(
      mfModule.convertV4MiniflareOptions({
        log: new mfModule.NoOpLog(),
        handleStructuredLogs: (l: { level: string; message: string }) => {
          logs.push(l.message);
          appendFileSync(logFile, `${l.level} ${redact(l.message)}\n`);
        },
        // What `wrangler dev --persist-to <state>` uses.
        resourcePersistencePath: join(state, "v3"),
        unsafeProxySharedSecret: secret,
        workers: [
          {
            ...options,
            name,
            rootPath: b.bundle,
            modules: [{ type: "ESModule", path: join(b.bundle, "index.js") }],
            // The config's required secrets, as `.dev.vars` would give them to `wrangler dev`: the fakes.
            bindings: { ...options.bindings, ...KEYS },
            outboundService: async (r: Request): Promise<Response> => {
              if (r.url === `https://${access.team}/cdn-cgi/access/certs`)
                return new Response(access.jwks, { headers: { "Content-Type": "application/json" } });
              blocked.push(new URL(r.url).host);
              return new Response("blocked by the rehearsal", { status: 599 });
            },
          },
        ],
      }),
    );
    const url = await mf.ready;
    appendFileSync(logFile, `info runtime at ${url.href}\n`);
    return new Runtime(mf, secret, logs, blocked);
  }

  fetch(url: string, init: RequestInit = {}): Promise<MfResponse> {
    const headers = new Headers(init.headers);
    headers.set("MF-Proxy-Shared-Secret", this.secret);
    return this.mf.dispatchFetch(url, { ...init, headers });
  }

  stop(): Promise<void> {
    return this.mf.dispose();
  }
}

// ---------------------------------------------------------------------------------------------------------
// Clients: MCP (JSON-RPC over POST, JSON or SSE), the socket, plain HTTP

const TOKEN_RE =
  /[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\/up\/[A-Za-z0-9._-]+/g;

/** Every token the run made (link tokens, the upload URL): masked by value, should a pattern miss one. */
const SECRET = new Set<string>();

/** No token in a printed line, a log file or a saved read. */
function redact(text: string): string {
  let out = text.replace(TOKEN_RE, "<token>");
  for (const t of SECRET) out = out.replaceAll(t, "<token>");
  return out;
}

type ToolAnswer = { status: number; isError: boolean; text: string; body: unknown };

class Mcp {
  private id = 0;
  private readonly rt: Runtime;
  private readonly shell: string;
  private readonly access: Access;

  constructor(rt: Runtime, shell: string, access: Access) {
    this.rt = rt;
    this.shell = shell;
    this.access = access;
  }

  async tool(name: string, args: Json, as = OWNER): Promise<ToolAnswer> {
    const id = ++this.id;
    const res = await this.rt.fetch(`${this.shell}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
        "Cf-Access-Jwt-Assertion": this.access.assertion(as),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
    });
    const raw = await res.text();
    let msg: Json | null = null;
    for (const line of (res.headers.get("content-type") ?? "").includes("text/event-stream")
      ? raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5))
      : [raw]) {
      try {
        const m = JSON.parse(line) as Json;
        if (m["id"] === id) msg = m;
      } catch {
        // not this reply
      }
    }
    const result = (msg?.["result"] ?? null) as Json | null;
    const content = Array.isArray(result?.["content"]) ? (result["content"] as Json[]) : [];
    const text =
      typeof content[0]?.["text"] === "string"
        ? (content[0]["text"] as string)
        : msg === null
          ? raw
          : JSON.stringify(msg["error"] ?? null);
    let body: unknown = text;
    try {
      body = JSON.parse(text);
    } catch {
      // plain text
    }
    return { status: res.status, isError: result === null || result["isError"] === true, text, body };
  }

  async ok(name: string, args: Json, as = OWNER): Promise<Json> {
    const a = await this.tool(name, args, as);
    if (a.isError || a.body === null || typeof a.body !== "object")
      throw new Error(`${name}: ${redact(a.text).slice(0, 300)}`);
    return a.body as Json;
  }
}

class Sock {
  readonly frames: Json[] = [];
  closed: { code: number; reason: string } | null = null;
  private wake: (() => void)[] = [];

  private readonly ws: MfSocket;

  private constructor(ws: MfSocket) {
    this.ws = ws;
    ws.addEventListener("message", (e) => {
      if (e.data !== "pong") this.frames.push(JSON.parse(String(e.data)) as Json);
      this.notify();
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code, reason: e.reason };
      this.notify();
    });
  }

  /** The upgrade as the shell makes it: the token in the subprotocol (ARCHITECTURE 5.4). */
  static async open(
    rt: Runtime,
    shell: string,
    id: string,
    token: string,
  ): Promise<{ status: number; sock: Sock | null }> {
    const res = await rt.fetch(`${shell}/ws/${id}`, {
      headers: { Upgrade: "websocket", "Sec-WebSocket-Protocol": `kartka.v1, ${token}` },
    });
    if (!res.webSocket) {
      await res.body?.cancel();
      return { status: res.status, sock: null };
    }
    res.webSocket.accept();
    return { status: res.status, sock: new Sock(res.webSocket) };
  }

  private notify(): void {
    for (const w of this.wake.splice(0)) w();
  }

  /** The next frame of type `t` (or null when the socket closes or nothing comes within 5 s). */
  async next(t: string): Promise<Json | null> {
    const end = Date.now() + 5000;
    for (;;) {
      const i = this.frames.findIndex((f) => f["t"] === t);
      if (i >= 0) return this.frames.splice(i, 1)[0] ?? null;
      if (this.closed !== null || Date.now() > end) return null;
      await new Promise<void>((r) => {
        this.wake.push(r);
        setTimeout(r, 100);
      });
    }
  }

  send(m: Json): void {
    this.ws.send(JSON.stringify(m));
  }

  close(): void {
    if (this.closed === null) this.ws.close(1000, "done");
  }
}

// ---------------------------------------------------------------------------------------------------------
// The world: cards made through the OLD build

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const page = (title: string, body: string, head = ""): string =>
  `<!doctype html>\n<html lang="en">\n<head><meta charset="utf-8"><title>${title}</title><meta name="description" content="A kartka migration rehearsal page.">${head}</head>\n<body>${body}</body>\n</html>\n`;

type World = {
  A: string;
  B: string;
  C: string;
  /** Reach `view`, no edges. */
  R: string;
  /** No edge, no reach, no link: the least a card holds. */
  E: string;
  /** EDGES_MAX (100) edges: B, C (in the trash), E, 96 cards never created, R last. */
  H: string;
  /** A card id that was never created, H's edge at place 3. */
  never: string;
  /** Link tokens by person on A (Eve's is revoked), and Hal's on H. */
  tok: Record<string, string>;
  fileId: string;
};

/** The n-th card id that was never created. */
const neverId = (n: number): string => `rehnever${String(n).padStart(4, "0")}`;

function tokenOf(id: string, url: unknown): string {
  const m = typeof url === "string" ? new RegExp(`/${id}/([^/]+)/?$`).exec(new URL(url).pathname) : null;
  if (!m?.[1]) throw new Error("a link answer without a share URL");
  SECRET.add(m[1]);
  return m[1];
}

/** An agent upload of PNG at `path`, as smoke makes one: declare, then PUT the bytes to the URL of the curl line. */
async function agentUpload(rt: Runtime, mcp: Mcp, path: string): Promise<string> {
  const up = await mcp.ok("kartka_upload", {
    files: [{ path, size: PNG.byteLength, sha256: createHash("sha256").update(PNG).digest("hex") }],
  });
  const f = (up["files"] as Json[] | undefined)?.[0];
  const curl = /'(https?:\/\/[^']+\/up\/[^']+)'$/.exec(String(f?.["curl"] ?? ""));
  if (!curl?.[1] || typeof f?.["upload"] !== "string") throw new Error("kartka_upload: no upload URL");
  SECRET.add(new URL(curl[1]).pathname);
  const put = await rt.fetch(curl[1], { method: "PUT", body: PNG, headers: { "Content-Type": "image/png" } });
  if (put.status !== 200) throw new Error(`PUT /up: HTTP ${put.status}`);
  await put.body?.cancel();
  return f["upload"];
}

/** A person's upload of PNG through link `token` of card `id`, as the shell posts one; the new file's id. */
async function personUpload(rt: Runtime, shell: string, id: string, token: string, name: string): Promise<string> {
  const file = await rt.fetch(`${shell}/api/${id}/files`, {
    method: "POST",
    body: PNG,
    headers: {
      Authorization: `Bearer ${token}`,
      "X-File-Name": encodeURIComponent(name),
      "Content-Type": "application/octet-stream",
    },
  });
  const body = (await file.json()) as Json;
  if (file.status !== 200 || typeof body["id"] !== "string") throw new Error(`POST /api/files: HTTP ${file.status}`);
  return body["id"];
}

async function makeWorld(rt: Runtime, mcp: Mcp, shell: string): Promise<World> {
  const B = String(
    (
      await mcp.ok("kartka_publish", {
        title: "rehearse B",
        files: [
          {
            path: "index.html",
            text: page("rehearse B", "<p>The target.</p>", '<meta name="kartka-reach" content="data">'),
          },
        ],
      })
    )["id"],
  );
  const photo = await agentUpload(rt, mcp, "img/photo.png");
  const a = await mcp.ok("kartka_publish", {
    title: "rehearse A",
    files: [
      {
        path: "index.html",
        text: page(
          "rehearse A",
          `<p id="v">one</p><p><a href="kartka:${B}">The target</a></p><img src="img/photo.png" alt="">`,
        ),
      },
      { path: "img/photo.png", upload: photo },
      { path: "dot.png", base64: PNG.toString("base64") },
    ],
    links: [
      { person: "Bob", level: "data" },
      { person: "Eve", level: "view" },
    ],
  });
  const A = String(a["id"]);
  const tok: Record<string, string> = {};
  for (const l of (a["links"] as Json[] | undefined) ?? []) tok[String(l["person"])] = tokenOf(A, l["url"]);
  if (!tok["Bob"] || !tok["Eve"]) throw new Error("kartka_publish: the links are missing");
  await mcp.ok("member", { ref: A, email: EDITOR });
  // The editor publishes version 2, so the edge to B carries the editor as its voucher.
  await mcp.ok(
    "kartka_edit",
    { ref: A, base_version: 1, edits: [{ old: '<p id="v">one</p>', new: '<p id="v">two</p>' }] },
    EDITOR,
  );
  await mcp.ok("data_write", {
    ref: A,
    ops: [
      { op: "set", path: "tasks/t1", data: { title: "first", done: false } },
      { op: "set", path: "tasks/t2", data: { title: "second", n: 2 } },
    ],
    writeId: "rehearse.1",
  });
  await mcp.ok("data_write", {
    ref: `${shell}/${A}/${tok["Bob"]}/`,
    ops: [{ op: "set", path: "notes/bob", data: { text: "by Bob's link" } }],
    writeId: "rehearse-bob.1",
  });
  // A page write through Bob's socket (the page_rows counter and a write mark of the page's client).
  const { sock } = await Sock.open(rt, shell, A, tok["Bob"]);
  if (sock === null) throw new Error("the socket of Bob's link did not open");
  sock.send({ t: "hello" });
  if ((await sock.next("welcome")) === null) throw new Error("no welcome on Bob's socket");
  sock.send({
    t: "write",
    rid: 1,
    wid: "tabBob-rehearse.1",
    ops: [{ op: "update", path: "tasks/t1", data: { done: true } }],
  });
  if ((await sock.next("ack")) === null) throw new Error("no ack of Bob's page write");
  sock.close();
  // Two of a person's uploads through Bob's link (the `files` rows, MG3).
  const fileId = await personUpload(rt, shell, A, tok["Bob"], "bob.png");
  await personUpload(rt, shell, A, tok["Bob"], "bob 2 ç.png");
  const gus = await mcp.ok("link_create", { ref: A, person: "Gus", level: "view", expires_in: 30 * 86400 });
  tok["Gus"] = tokenOf(A, gus["url"]);
  const links = await mcp.ok("link_list", { ref: A });
  const eve = ((links["links"] as Json[] | undefined) ?? []).find((l) => l["person"] === "Eve");
  await mcp.ok("link_revoke", { ref: A, link_id: String(eve?.["link_id"] ?? "") });
  const C = String(
    (
      await mcp.ok("kartka_publish", {
        title: "rehearse C",
        files: [{ path: "index.html", text: page("rehearse C", "<p>To the trash.</p>") }],
      })
    )["id"],
  );
  await mcp.ok("kartka_trash", { ref: C });
  // The edge cases of a card's edges (MG1): reach without edges, an empty card, a card at the cap whose edges reach a
  // card in the trash, cards never created and, at the last place, a card with reach.
  const publish = async (title: string, body: string, head = ""): Promise<Json> =>
    mcp.ok("kartka_publish", { title, files: [{ path: "index.html", text: page(title, body, head) }] });
  const R = String(
    (await publish("rehearse R", "<p>Reach, no edges.</p>", '<meta name="kartka-reach" content="view">'))["id"],
  );
  const E = String((await publish("rehearse E", "<p>Empty.</p>"))["id"]);
  const targets = [B, C, E, ...Array.from({ length: 96 }, (_, i) => neverId(i + 1)), R];
  const h = await mcp.ok("kartka_publish", {
    title: "rehearse H",
    files: [
      {
        path: "index.html",
        text: page("rehearse H", targets.map((t) => `<a href="kartka:${t}">${t}</a>`).join("\n")),
      },
    ],
    links: [{ person: "Hal", level: "data" }],
  });
  const H = String(h["id"]);
  const hal = ((h["links"] as Json[] | undefined) ?? []).find((l) => l["person"] === "Hal");
  tok["Hal"] = tokenOf(H, hal?.["url"]);
  return { A, B, C, R, E, H, never: neverId(1), tok, fileId };
}

// ---------------------------------------------------------------------------------------------------------
// The reads: the same calls on every build; each names the DO classes it reaches

type Rec = { refused: boolean; value: unknown };
type Read = {
  readonly name: string;
  /** The DO classes it reaches: it must fail while one of them refuses to open. */
  readonly touches: readonly Kind[];
  /** It serves the build's own files (the shell page, a page's injected runtime): compared within a build only. */
  readonly own?: true;
  readonly run: () => Promise<Rec>;
};

/**
 * What depends on the clock or on chance, not on the rows: masked, so two runs on the same rows compare equal.
 * Each pattern is the narrowest that covers the value; anything else that differs is a finding.
 */
const UNSTEADY: readonly (readonly [RegExp, string])[] = [
  // A content token (`<exp>.<mac>`): minted per request, its exp from the clock.
  [/\b\d{10}\.[A-Za-z0-9_-]{22}(?![A-Za-z0-9_-])/g, "<ct>"],
  // The socket's welcome: the content token's expiry.
  [/"ctExp":\d+/g, '"ctExp":"<ms>"'],
  // files_list: when the content token of url_base ends (now + its life).
  [/(\\?"url_expires_at\\?":\\?")\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ/g, "$1<iso>"],
  // The content host: an immutable answer lives as long as its content token still does.
  [/private, max-age=\d+, immutable/g, "private, max-age=<s>, immutable"],
  // The text view: when it was built, and the nonce of its untrusted-content fence.
  [/(data as of seq \d+), \d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "$1, <now>"],
  [/(lines marked |untrusted content )[0-9a-f]{16}\b/g, "$1<nonce>"],
];

function steady(text: string): string {
  return UNSTEADY.reduce((t, [re, to]) => t.replace(re, to), text);
}

async function httpRec(res: Response): Promise<Rec> {
  const type = res.headers.get("content-type") ?? "";
  const bytes = new Uint8Array(await res.arrayBuffer());
  const textual = /^(text\/|application\/json)/.test(type) || bytes.length === 0;
  const headers = [...res.headers].filter(([k]) => k !== "date").sort(([a], [b]) => (a < b ? -1 : 1));
  const body = textual
    ? steady(new TextDecoder().decode(bytes))
    : `sha256:${createHash("sha256").update(bytes).digest("hex")} ${bytes.length} B`;
  return {
    refused: res.status >= 500,
    value: { status: res.status, headers: headers.map(([k, v]) => `${k}: ${steady(v)}`), body },
  };
}

function toolRec(a: ToolAnswer): Rec {
  return {
    refused: a.status >= 500 || a.isError,
    value: { status: a.status, isError: a.isError, text: steady(a.text) },
  };
}

/** The content token and rev of the last welcome: the content host needs no DO, so its reads use the last one seen. */
const lastCt: { ct: string; rev: string } = { ct: "", rev: "" };

function reads(rt: Runtime, mcp: Mcp, w: World, shell: string, content: string): Read[] {
  const bob = w.tok["Bob"]!;
  const hal = w.tok["Hal"]!;
  const get =
    (url: string, ua?: string, method = "GET"): (() => Promise<Rec>) =>
    async () =>
      httpRec(await rt.fetch(url, { method, headers: ua ? { "User-Agent": ua } : {} }));
  const tool =
    (name: string, args: Json, as = OWNER): (() => Promise<Rec>) =>
    async () =>
      toolRec(await mcp.tool(name, args, as));
  const CLAUDE = "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0)";
  const BROWSER =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36";
  return [
    { name: "mcp kartka_list (owner)", touches: ["space"], run: tool("kartka_list", {}) },
    { name: "mcp kartka_list trashed (owner)", touches: ["space"], run: tool("kartka_list", { trashed: true }) },
    { name: "mcp kartka_list (editor)", touches: ["space"], run: tool("kartka_list", {}, EDITOR) },
    { name: "mcp kartka_read A", touches: ["artifact"], run: tool("kartka_read", { ref: w.A }) },
    {
      name: "mcp kartka_read A index.html (editor)",
      touches: ["artifact"],
      run: tool("kartka_read", { ref: w.A, path: "index.html" }, EDITOR),
    },
    { name: "mcp kartka_read B", touches: ["artifact"], run: tool("kartka_read", { ref: w.B }) },
    { name: "mcp kartka_read C (in the trash)", touches: ["artifact"], run: tool("kartka_read", { ref: w.C }) },
    {
      name: "mcp data_query A tasks",
      touches: ["artifact"],
      run: tool("data_query", { ref: w.A, collection: "tasks" }),
    },
    { name: "mcp data_get A notes/bob", touches: ["artifact"], run: tool("data_get", { ref: w.A, path: "notes/bob" }) },
    { name: "mcp files_list A", touches: ["artifact"], run: tool("files_list", { ref: w.A }) },
    { name: "mcp link_list A", touches: ["artifact"], run: tool("link_list", { ref: w.A }) },
    { name: "link Bob data.json", touches: ["artifact"], run: get(`${shell}/${w.A}/${bob}/data.json`) },
    { name: "link Bob index.md", touches: ["artifact"], run: get(`${shell}/${w.A}/${bob}/index.md`) },
    { name: "link Bob share URL, an AI chat", touches: ["artifact"], run: get(`${shell}/${w.A}/${bob}/`, CLAUDE) },
    { name: "link Bob share URL, a browser", touches: [], own: true, run: get(`${shell}/${w.A}/${bob}/`, BROWSER) },
    { name: "link Gus data.json", touches: ["artifact"], run: get(`${shell}/${w.A}/${w.tok["Gus"]}/data.json`) },
    {
      name: "link Eve data.json (revoked)",
      touches: ["artifact"],
      run: get(`${shell}/${w.A}/${w.tok["Eve"]}/data.json`),
    },
    {
      name: "follow A~Bob into B, index.md",
      touches: ["artifact"],
      run: get(`${shell}/${w.B}/${w.A}~${bob}/index.md`),
    },
    {
      name: "follow A~Bob into B, data.json",
      touches: ["artifact"],
      run: get(`${shell}/${w.B}/${w.A}~${bob}/data.json`),
    },
    { name: "mcp kartka_read H (100 edges)", touches: ["artifact"], run: tool("kartka_read", { ref: w.H }) },
    { name: "mcp kartka_read R (reach, no edges)", touches: ["artifact"], run: tool("kartka_read", { ref: w.R }) },
    { name: "mcp kartka_read E (empty)", touches: ["artifact"], run: tool("kartka_read", { ref: w.E }) },
    { name: "link Hal index.md (100 edges)", touches: ["artifact"], run: get(`${shell}/${w.H}/${hal}/index.md`) },
    {
      name: "follow H~Hal into B (place 1), data.json",
      touches: ["artifact"],
      run: get(`${shell}/${w.B}/${w.H}~${hal}/data.json`),
    },
    {
      name: "follow H~Hal into R (place 100, reach view), index.md",
      touches: ["artifact"],
      run: get(`${shell}/${w.R}/${w.H}~${hal}/index.md`),
    },
    {
      name: "follow H~Hal into R (reach view), data.json at view",
      touches: ["artifact"],
      run: get(`${shell}/${w.R}/${w.H}~${hal}/data.json`),
    },
    {
      name: "follow H~Hal into C (in the trash, refused)",
      touches: ["artifact"],
      run: get(`${shell}/${w.C}/${w.H}~${hal}/index.md`),
    },
    {
      name: "follow H~Hal into E (no reach, refused)",
      touches: ["artifact"],
      run: get(`${shell}/${w.E}/${w.H}~${hal}/index.md`),
    },
    {
      name: "follow H~Hal into a card never created (refused)",
      touches: ["artifact"],
      run: get(`${shell}/${w.never}/${w.H}~${hal}/index.md`),
    },
    {
      name: "follow A~Bob into R (no edge, refused)",
      touches: ["artifact"],
      run: get(`${shell}/${w.R}/${w.A}~${bob}/index.md`),
    },
    {
      name: "socket Bob: welcome and the tasks",
      touches: ["artifact"],
      run: async () => {
        const { status, sock } = await Sock.open(rt, shell, w.A, bob);
        if (sock === null) return { refused: true, value: { status } };
        sock.send({ t: "hello" });
        const welcome = await sock.next("welcome");
        if (welcome === null) {
          sock.close();
          return { refused: true, value: { status, closed: sock.closed } };
        }
        lastCt.ct = String(welcome["ct"]);
        lastCt.rev = String(welcome["rev"]);
        sock.send({ t: "sub", rid: 1, collection: "tasks" });
        const docs = await sock.next("docs");
        sock.close();
        return { refused: false, value: JSON.parse(steady(JSON.stringify({ status, welcome, docs }))) as unknown };
      },
    },
    {
      name: "content A index.html",
      touches: [],
      own: true,
      run: async () => httpRec(await rt.fetch(`${content}/${w.A}/${lastCt.ct}/${lastCt.rev}/index.html`)),
    },
    {
      name: "content A img/photo.png (the agent upload)",
      touches: [],
      run: async () => httpRec(await rt.fetch(`${content}/${w.A}/${lastCt.ct}/${lastCt.rev}/img/photo.png`)),
    },
    {
      name: "content A _f/<file> (Bob's upload)",
      touches: [],
      run: async () => httpRec(await rt.fetch(`${content}/${w.A}/${lastCt.ct}/${lastCt.rev}/_f/${w.fileId}`)),
    },
  ];
}

async function readAll(list: readonly Read[]): Promise<Record<string, Rec>> {
  const out: Record<string, Rec> = {};
  for (const r of list) out[r.name] = await r.run();
  return out;
}

/**
 * After the migration, writes that count (MG2): a page write over Bob's socket (one document row of A's page_rows) and
 * a version of A with one agent upload (one file of agent_uploads, with its stored bytes). The socket closes first, so
 * its close handler stores its row before the edit reaches the same DO.
 */
async function countOn(rt: Runtime, mcp: Mcp, w: World, shell: string): Promise<void> {
  const { sock } = await Sock.open(rt, shell, w.A, w.tok["Bob"]!);
  if (sock === null) throw new Error("the socket of Bob's link did not open");
  sock.send({ t: "hello" });
  if ((await sock.next("welcome")) === null) throw new Error("no welcome on Bob's socket");
  sock.send({ t: "write", rid: 1, wid: "tabBob-rehearse.2", ops: [{ op: "set", path: "tasks/t4", data: {} }] });
  if ((await sock.next("ack")) === null) throw new Error("no ack of Bob's page write");
  sock.close();
  const again = await agentUpload(rt, mcp, "img/again.png");
  // makeWorld leaves A at version 2 (the editor's edit), and no step after it publishes A.
  await mcp.ok("kartka_edit", { ref: w.A, base_version: 2, files: [{ path: "img/again.png", upload: again }] });
}

/** The Artifact DO of card `id` in a snapshot. */
function cardOf(s: Snapshot, id: string): Dump {
  const d = Object.values(s).find(
    (e) => e.kind === "artifact" && e.dump.tables["meta"]?.some((r) => r["k"] === "id" && r["v"] === id),
  )?.dump;
  if (d === undefined) throw new Error(`no DO holds card ${id}`);
  return d;
}

/**
 * A day counter of a card's DO as the budget reads it, in either layout: a `counters` row (MG2 and later; `bytes` as
 * `b`) or the JSON text of its `meta` key (before MG2). Null when it has none.
 */
function dayCounter(d: Dump, k: "page_rows" | "agent_uploads"): { d: number; n: number; b?: number } | null {
  if (d.tables["counters"] !== undefined) {
    const r = d.tables["counters"].find((c) => c["k"] === k);
    if (r === undefined) return null;
    return { d: Number(r["day"]), n: Number(r["n"]), ...(r["bytes"] === null ? {} : { b: Number(r["bytes"]) }) };
  }
  const v = d.tables["meta"]?.find((r) => r["k"] === k)?.["v"];
  return typeof v === "string" ? (JSON.parse(v) as { d: number; n: number; b?: number }) : null;
}

/**
 * A's day counters before and after countOn: on the same UTC day, page_rows one more and agent_uploads one more file
 * and more bytes; if the day turned between the runs, each starts again from the write.
 */
function countedOn(before: Dump, after: Dump): { ok: boolean; detail: string } {
  const [r0, r1] = [dayCounter(before, "page_rows"), dayCounter(after, "page_rows")];
  const [u0, u1] = [dayCounter(before, "agent_uploads"), dayCounter(after, "agent_uploads")];
  const detail = `page_rows ${JSON.stringify(r0)} -> ${JSON.stringify(r1)}, agent_uploads ${JSON.stringify(u0)} -> ${JSON.stringify(u1)}`;
  if (r0 === null || r1 === null || u0 === null || u1 === null) return { ok: false, detail };
  const rows = r1.d === r0.d ? r1.n === r0.n + 1 : r1.n === 1;
  const sameDay = u1.d === u0.d;
  const files = sameDay ? u1.n === u0.n + 1 : u1.n === 1;
  const bytes = (u1.b ?? 0) > (sameDay ? (u0.b ?? 0) : 0);
  return { ok: rows && files && bytes, detail };
}

// ---------------------------------------------------------------------------------------------------------
// Storage, read from the state directory while no runtime runs (the same dump shape as test/do/compat-support.ts)

type Cell = string | number | null | { $type: string; v: unknown };
type Dump = {
  schema: { type: string; name: string; tbl_name: string; sql: string | null }[];
  tables: Record<string, Record<string, Cell>[]>;
  alarm: number | null;
  kv: string[];
};
type Snapshot = Record<string, { kind: Kind; dump: Dump }>;

const USER = "name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";

/** The alarm of each DO of a class (ms), from the class's metadata.sqlite, by the DO's file name. */
function alarmsOf(dir: string): Map<string, number> {
  const out = new Map<string, number>();
  const path = join(dir, "metadata.sqlite");
  if (!existsSync(path)) return out;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const q = db.prepare("SELECT actor_id, scheduled_time FROM _cf_ALARM WHERE scheduled_time IS NOT NULL");
    // Nanoseconds: past the safe integers of a number.
    q.setReadBigInts(true);
    for (const r of q.all()) out.set(String(r["actor_id"]), Number(BigInt(r["scheduled_time"] as bigint) / 1_000_000n));
  } finally {
    db.close();
  }
  return out;
}

function dumpFile(path: string, alarm: number | null): Dump {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    // node:sqlite's rows have no prototype; plain objects, as workerd's rows are, so an item's release view that
    // builds a schema entry anew (MG3's DDL text) compares equal under isDeepStrictEqual.
    const schema = db
      .prepare(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE ${USER} ORDER BY type DESC, name`)
      .all()
      .map((r) => ({ ...r })) as Dump["schema"];
    const tables: Dump["tables"] = {};
    for (const t of schema) {
      if (t.type !== "table") continue;
      const cols = db
        .prepare(`SELECT name FROM pragma_table_info('${t.name}') ORDER BY cid`)
        .all()
        .map((c) => String(c["name"]));
      const typed = cols.map((c, i) => `typeof("${c}") AS "t${i}"`).join(", ");
      const rows = db.prepare(`SELECT *, ${typed} FROM "${t.name}" ORDER BY 1`).all();
      tables[t.name] = rows.map((r) =>
        Object.fromEntries(
          cols.map((c, i): [string, Cell] => {
            const v = r[c];
            const type = String(r[`t${i}`]);
            if (type === "null" && v === null) return [c, null];
            if (type === "text" && typeof v === "string") return [c, v];
            if (type === "integer" && typeof v === "number" && Number.isSafeInteger(v)) return [c, v];
            return [c, { $type: type, v: v instanceof Uint8Array ? [...v] : (v as unknown) }];
          }),
        ),
      );
    }
    const hasKv = db.prepare("SELECT 1 FROM sqlite_master WHERE name = '_cf_KV'").all().length > 0;
    const kv = hasKv
      ? db
          .prepare("SELECT key FROM _cf_KV ORDER BY key")
          .all()
          .map((r) => String(r["key"]))
      : [];
    return { schema, tables, alarm, kv };
  } finally {
    db.close();
  }
}

function snapshot(state: string, worker: string): Snapshot {
  const out: Snapshot = {};
  for (const kind of KINDS) {
    const dir = join(state, "v3", "do", `${worker}-${CLASS[kind]}`);
    if (!existsSync(dir)) continue;
    const alarms = alarmsOf(dir);
    for (const f of readdirSync(dir).sort()) {
      if (!f.endsWith(".sqlite") || f === "metadata.sqlite") continue;
      const id = f.slice(0, -".sqlite".length);
      out[`${kind} ${id}`] = { kind, dump: dumpFile(join(dir, f), alarms.get(id) ?? null) };
    }
  }
  return out;
}

/** A DO's key as printed: its class and the first 12 characters of its id. */
const short = (key: string): string => key.slice(0, key.indexOf(" ") + 13);

/** A DO that holds no table: one of a card that was never created, which a read only asked (B10). */
const blank = (d: Dump): boolean => d.schema.length === 0;

/** Every DO that holds tables is at its class's version in `lists`; the blank ones stay blank. */
function atVersion(s: Snapshot, lists: Readonly<Record<Kind, number>>): { ok: boolean; detail: string } {
  const keys = Object.keys(s).sort();
  const off = keys.filter((k) =>
    blank(s[k]!.dump) ? versionOf(s[k]!.dump) !== null : versionOf(s[k]!.dump) !== lists[s[k]!.kind],
  );
  const blanks = keys.filter((k) => blank(s[k]!.dump)).length;
  return {
    ok: off.length === 0,
    detail:
      off.length > 0 ? off.map((k) => `${short(k)}=${versionOf(s[k]!.dump)}`).join(" ") : `${blanks} DOs hold no table`,
  };
}

function versionOf(d: Dump): number | null {
  const v = (d.tables["meta"] ?? []).find((r) => r["k"] === "schema_version")?.["v"];
  return typeof v === "string" ? Number(v) : null;
}

/** Rows added and removed per table, for a report. */
function tableDiff(a: Dump, b: Dump): string {
  const parts: string[] = [];
  for (const t of [...new Set([...Object.keys(a.tables), ...Object.keys(b.tables)])].sort()) {
    const x = new Set((a.tables[t] ?? []).map((r) => JSON.stringify(r)));
    const y = new Set((b.tables[t] ?? []).map((r) => JSON.stringify(r)));
    const gone = [...x].filter((r) => !y.has(r)).length;
    const added = [...y].filter((r) => !x.has(r)).length;
    if (gone + added > 0) parts.push(`${t} -${gone} +${added}`);
  }
  if (!isDeepStrictEqual(a.schema, b.schema)) parts.push("DDL changed");
  if (a.alarm !== b.alarm) parts.push("alarm changed");
  if (!isDeepStrictEqual(a.kv, b.kv)) parts.push("kv keys changed");
  return parts.join(", ") || "same";
}

// ---------------------------------------------------------------------------------------------------------
// Checks

let failed = 0;

function check(ok: boolean, name: string, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `: ${redact(detail)}` : ""}`);
}

/** The read names whose records differ, with the first differing record of each side. */
function differ(a: Record<string, Rec>, b: Record<string, Rec>, names: readonly string[]): string[] {
  return names.filter((n) => !isDeepStrictEqual(a[n]?.value, b[n]?.value));
}

function firstDiff(a: Record<string, Rec>, b: Record<string, Rec>, names: readonly string[]): string {
  const n = names[0];
  if (n === undefined) return "";
  return `${names.length} differ, first "${n}":\n    was ${JSON.stringify(a[n]?.value).slice(0, 400)}\n    now ${JSON.stringify(b[n]?.value).slice(0, 400)}`;
}

/** What the script uses of an item (apps/core/test/migrate/item.ts: the type lives with the workerd tests). */
type Item = {
  readonly from: Readonly<Record<Kind, number>>;
  readonly entries: Readonly<Record<Kind, readonly string[]>>;
  release(dump: Dump): Dump;
};

async function loadItem(b: Build, name: string): Promise<Item> {
  const file = join(b.root, "apps/core/test/migrate/items", `${name}.ts`);
  if (!existsSync(file)) throw new UsageError(`${b.label} has no apps/core/test/migrate/items/${name}.ts`);
  const item = ((await import(pathToFileURL(file).href)) as { default?: Item }).default;
  if (item === undefined || typeof item.release !== "function") throw new Error(`${file} exports no item`);
  return item;
}

async function phase(
  name: string,
  b: Build,
  ctx: Ctx,
  body: (rt: Runtime, mcp: Mcp) => Promise<void>,
): Promise<Runtime> {
  console.log(`\n${name}: ${b.label}`);
  const rt = await Runtime.start(b, ctx.state, ctx.access, join(ctx.state, "logs", `${name}.log`));
  try {
    await body(rt, new Mcp(rt, ctx.shell, ctx.access));
  } finally {
    await rt.stop();
  }
  if (ctx.keep !== null) cpSync(join(ctx.state, "v3"), join(ctx.keep, name, "v3"), { recursive: true });
  check(rt.blocked.length === 0, `${name}: no outbound request but the Access keys`, rt.blocked.join(", "));
  return rt;
}

type Ctx = { state: string; keep: string | null; access: Access; shell: string; content: string; worker: string };

function save(state: string, phaseName: string, recs: Record<string, Rec>): void {
  writeFileSync(join(state, "reads", `${phaseName}.json`), `${redact(JSON.stringify(recs, null, 2))}\n`);
}

/** The item's lists must be the old build's plus its entries, the new build's. */
function checkItem(name: string, item: Item, oldB: Build, newB: Build): void {
  for (const k of KINDS) {
    if (item.from[k] !== oldB.lists[k] || item.from[k] + item.entries[k].length !== newB.lists[k]) {
      throw new UsageError(
        `item ${name}: ${k} from ${item.from[k]} + ${item.entries[k].length}, but the builds hold ${oldB.lists[k]} and ${newB.lists[k]}`,
      );
    }
  }
}

/** One vitest run in a build's apps/core, with the example config. */
function vitest(b: Build, args: readonly string[], extra: NodeJS.ProcessEnv = {}): { ok: boolean; out: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    KARTKA_CONFIG: "kartka.config.example.json",
    NO_COLOR: "1",
    ...extra,
  };
  delete env["FORCE_COLOR"];
  delete env["KARTKA_STATE"];
  delete env["VITE_KARTKA_GOLDEN_WRITE"];
  delete env["KARTKA_GOLDEN_WRITE"];
  return run("pnpm", ["exec", "vitest", "run", ...args], join(b.root, "apps/core"), env);
}

/** The run's "Test Files" and "Tests" lines (NO_COLOR is set), else the end of its output. */
function summary(out: string): string {
  const lines = out.split("\n").filter((l) => /^\s*(Test Files|Tests)\s/.test(l));
  return lines.map((l) => l.trim()).join("; ") || out.slice(-1500);
}

/** --offline: the item's own seed made again by the old build, then the offline rehearsal in the new build's tree. */
async function offline(args: Args): Promise<number> {
  const name = args.item!;
  console.log(`migrate-rehearse --offline: old ${args.old}, new ${args.new}, item ${name}\n  builds ${args.builds}`);
  const oldB = await build(args.old, args.builds);
  const newB = await build(args.new, args.builds);
  const item = await loadItem(newB, name);
  checkItem(name, item, oldB, newB);
  console.log(`  old ${oldB.label}; new ${newB.label}`);

  const own = join(newB.root, "apps/core/test/migrate", name);
  if (existsSync(join(own, "vitest.config.ts"))) {
    const dest = join(oldB.root, "apps/core/test/migrate", name);
    if (existsSync(dest)) throw new Error(`${dest} exists: remove it, or give a new --builds`);
    cpSync(own, dest, { recursive: true });
    try {
      const r = vitest(oldB, ["--config", `test/migrate/${name}/vitest.config.ts`]);
      check(
        r.ok,
        `offline: the old build makes item ${name}'s seed again, and it equals the recorded seed.json`,
        summary(r.out),
      );
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
  } else console.log(`  item ${name} has no seed of its own (test/migrate/${name}/): the frozen seed only`);

  const compat = vitest(newB, ["--config", "test/migrate/vitest.config.ts"], { VITE_KARTKA_REHEARSE: name });
  check(
    compat.ok,
    `offline: the new build's storage compat files pass under item ${name}'s lists and release view`,
    summary(compat.out),
  );
  const suite = vitest(newB, ["test/migrate/"]);
  check(suite.ok, "offline: the new build's test/migrate/ files of the main suite pass", summary(suite.out));
  console.log(`\nmigrate-rehearse --offline: ${failed === 0 ? "all checks passed" : `${failed} check(s) failed`}`);
  return failed === 0 ? 0 : 1;
}

async function main(argv: readonly string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.offline) return offline(args);
  if (existsSync(args.state) && readdirSync(args.state).length > 0)
    throw new UsageError(`${args.state} is not empty: give a new --state`);
  if (args.keep !== null && existsSync(args.keep) && readdirSync(args.keep).length > 0)
    throw new UsageError(`${args.keep} is not empty: give a new --keep`);
  mkdirSync(join(args.state, "logs"), { recursive: true });
  mkdirSync(join(args.state, "reads"), { recursive: true });
  console.log(`migrate-rehearse: old ${args.old}, new ${args.new}${args.item ? `, item ${args.item}` : ""}`);
  console.log(`  builds ${args.builds}\n  state  ${args.state}`);

  const oldB = await build(args.old, args.builds);
  const newB = await build(args.new, args.builds);
  const item = args.item === null ? null : await loadItem(newB, args.item);
  console.log(
    `  old ${oldB.label}: schema ${oldB.lists.artifact} / ${oldB.lists.space}; new ${newB.label}: schema ${newB.lists.artifact} / ${newB.lists.space} (Artifact / Space)`,
  );
  if (item !== null) checkItem(args.item!, item, oldB, newB);
  const changed = KINDS.filter((k) => newB.lists[k] !== oldB.lists[k]);
  for (const k of KINDS)
    if (newB.lists[k] < oldB.lists[k]) throw new UsageError(`the new build has fewer ${k} migrations than the old one`);

  // HOST is in packages/site's hosts.gen.ts since P1a (7ee37dd); a build from before it has HOST in core's deploy.gen.ts.
  const hostsGen = ["packages/site/src/generated/hosts.gen.ts", "apps/core/src/generated/deploy.gen.ts"]
    .map((f) => join(newB.root, f))
    .find((f) => existsSync(f));
  if (hostsGen === undefined) throw new Error(`${newB.label} has no generated hosts module`);
  const hosts = (await import(pathToFileURL(hostsGen).href)) as { HOST: { shell: string; content: string } };
  const opts = wrangler.unstable_getMiniflareWorkerOptions(newB.config).workerOptions.bindings ?? {};
  const ctx: Ctx = {
    state: args.state,
    keep: args.keep,
    access: new Access(String(opts["ACCESS_TEAM_DOMAIN"]), String(opts["ACCESS_AUD"])),
    shell: `https://${hosts.HOST.shell}`,
    content: `https://${hosts.HOST.content}`,
    worker: wrangler.unstable_readConfig({ config: newB.config }).name ?? "",
  };

  // The reads that serve a build's own files (`own`) are compared only within one build; all others across builds.
  let world: World | null = null;
  let names: string[] = [];
  let across: string[] = [];
  let reaches: (name: string) => boolean = () => false;
  let r1: Record<string, Rec> = {};
  await phase("1-old", oldB, ctx, async (rt, mcp) => {
    world = await makeWorld(rt, mcp, ctx.shell);
    if (ctx.keep !== null) {
      mkdirSync(ctx.keep, { recursive: true });
      writeFileSync(join(ctx.keep, "world.json"), `${JSON.stringify(world, null, 2)}\n`);
    }
    const list = reads(rt, mcp, world, ctx.shell, ctx.content);
    names = list.map((r) => r.name);
    across = list.filter((r) => r.own !== true).map((r) => r.name);
    const touches = new Map(list.map((r) => [r.name, r.touches]));
    reaches = (n) => (touches.get(n) ?? []).some((k) => changed.includes(k));
    r1 = await readAll(list);
    const again = await readAll(list);
    save(ctx.state, "1-old", r1);
    const d = differ(r1, again, names);
    check(
      d.length === 0,
      `1-old: two passes of the ${names.length} reads answer the same (nothing in them depends on the run)`,
      firstDiff(r1, again, d),
    );
    check(
      names.every((n) => !r1[n]?.refused),
      "1-old: every read is served",
      names.filter((n) => r1[n]?.refused).join(", "),
    );
    const png = `sha256:${createHash("sha256").update(PNG).digest("hex")} ${PNG.byteLength} B`;
    const bytes = (n: string): unknown => (r1[n]?.value as { status?: number; body?: unknown } | undefined)?.body;
    const uploads = names.filter((n) => n.startsWith("content A ") && n.endsWith("upload)"));
    check(
      uploads.length === 2 && uploads.every((n) => bytes(n) === png),
      "1-old: both uploads come back from the content host byte for byte",
      uploads.map((n) => `${n}: ${String(bytes(n)).slice(0, 80)}`).join("; "),
    );
  });
  if (world === null) throw new Error("no world");
  const w: World = world;
  const s1 = snapshot(ctx.state, ctx.worker);
  const keys = Object.keys(s1).sort();
  check(
    keys.filter((k) => k.startsWith("artifact")).length >= 3 && keys.filter((k) => k.startsWith("space")).length >= 2,
    "1-old: the cards and both Spaces are stored",
    `${keys.length} DOs`,
  );
  const v1 = atVersion(s1, oldB.lists);
  check(
    v1.ok,
    "1-old: every DO with tables holds the old schema_version; a never-created card's holds none (B10)",
    v1.detail,
  );

  let r2: Record<string, Rec> = {};
  await phase("2-new", newB, ctx, async (rt, mcp) => {
    r2 = await readAll(reads(rt, mcp, w, ctx.shell, ctx.content));
    save(ctx.state, "2-new", r2);
    const d = differ(r1, r2, across);
    check(
      d.length === 0,
      `2-new: the ${across.length} reads that do not serve the build's own files answer what the old build answered`,
      firstDiff(r1, r2, d),
    );
    check(
      names.every((n) => !r2[n]?.refused),
      "2-new: every read is served",
      names.filter((n) => r2[n]?.refused).join(", "),
    );
  });
  const s2 = snapshot(ctx.state, ctx.worker);
  check(isDeepStrictEqual(Object.keys(s2).sort(), keys), "2-new: the same DOs, no new one");
  const v2 = atVersion(s2, newB.lists);
  check(
    v2.ok && keys.every((k) => blank(s2[k]!.dump) === blank(s1[k]!.dump)),
    "2-new: every DO with tables woke and holds the new schema_version; a never-created card's still holds none",
    v2.detail,
  );
  const filesOff = keys.filter((k) => !isDeepStrictEqual(s2[k]!.dump.tables["files"], s1[k]!.dump.tables["files"]));
  check(
    filesOff.length === 0,
    "2-new: every card's `files` rows are the same, value for value (MG3 rebuilt the table with NOT NULL)",
    filesOff.map(short).join(", "),
  );
  if (item !== null) {
    const off = keys.filter((k) => !isDeepStrictEqual(item.release(s2[k]!.dump), s1[k]!.dump));
    check(
      off.length === 0,
      `2-new: item ${args.item}'s release view turns every DO back into its old rows`,
      off.map((k) => `${short(k)}: ${tableDiff(s1[k]!.dump, item.release(s2[k]!.dump))}`).join("; "),
    );
  } else {
    for (const k of keys)
      console.log(`  rows ${short(k)}: ${tableDiff(s1[k]!.dump, s2[k]!.dump)} (no --item: not checked)`);
  }

  await phase("3-old-again", oldB, ctx, async (rt, mcp) => {
    const r3 = await readAll(reads(rt, mcp, w, ctx.shell, ctx.content));
    save(ctx.state, "3-old-again", r3);
    const refusing = names.filter(reaches);
    const wrong = names.filter((n) => (reaches(n) ? !r3[n]?.refused : !isDeepStrictEqual(r3[n]?.value, r1[n]?.value)));
    check(
      wrong.length === 0,
      `3-old-again: the ${refusing.length} reads that reach a migrated DO fail; the other ${names.length - refusing.length} answer as in 1-old`,
      wrong.join(", "),
    );
    if (changed.length === 0) {
      const refusals = rt.logs.filter((l) => / is newer than this code /.test(l));
      check(
        refusals.length === 0,
        "3-old-again: no DO refuses to open (the builds hold the same migrations)",
        refusals[0] ?? "",
      );
    }
    for (const k of changed) {
      const text = `schema_version ${newB.lists[k]} is newer than this code (${oldB.lists[k]})`;
      check(
        rt.logs.some((l) => l.includes(text)),
        `3-old-again: ${CLASS[k]} refuses to open ("${text}" in the runtime log)`,
      );
    }
  });
  const s3 = snapshot(ctx.state, ctx.worker);
  check(isDeepStrictEqual(s3, s2), "3-old-again: the old build changed no row");

  await phase("4-new-again", newB, ctx, async (rt, mcp) => {
    const r4 = await readAll(reads(rt, mcp, w, ctx.shell, ctx.content));
    save(ctx.state, "4-new-again", r4);
    const d = differ(r2, r4, names);
    check(d.length === 0, `4-new-again: all ${names.length} reads answer as in 2-new`, firstDiff(r2, r4, d));
    const write = await mcp.tool("data_write", {
      ref: w.A,
      ops: [{ op: "set", path: "tasks/t3", data: { title: "after the migration" } }],
    });
    const after = await mcp.tool("data_get", { ref: w.A, path: "tasks/t3" });
    const d2 = await mcp.tool("kartka_publish", {
      title: "rehearse D",
      files: [{ path: "index.html", text: page("rehearse D", "<p>New.</p>") }],
    });
    check(
      !write.isError && !after.isError && after.text.includes("after the migration") && !d2.isError,
      "4-new-again: a write, its read back and a new card work",
    );
    const upId = await personUpload(rt, ctx.shell, w.A, w.tok["Bob"]!, "after.png");
    const filesOf = (text: unknown): Json[] =>
      ((JSON.parse(String(text)) as Json)["files"] as Json[] | undefined) ?? [];
    const list = await mcp.tool("files_list", { ref: w.A });
    const files = list.isError ? [] : filesOf(list.text);
    const was = filesOf((r2["mcp files_list A"]?.value as Json | undefined)?.["text"]);
    const up = files.find((f) => f["id"] === upId);
    check(
      files.length === was.length + 1 &&
        isDeepStrictEqual(files.slice(0, -1), was) &&
        files.at(-1) === up &&
        up?.["by"] === "Bob" &&
        up?.["name"] === "after.png",
      "4-new-again: a person's upload lands in the rebuilt `files` table and files_list lists it last, after the rows of 2-new",
      `${was.length} -> ${files.length} files`,
    );
    await countOn(rt, mcp, w, ctx.shell);
  });
  const s4 = snapshot(ctx.state, ctx.worker);
  const v4 = atVersion(s4, newB.lists);
  check(
    v4.ok && keys.every((k) => blank(s4[k]!.dump) === blank(s1[k]!.dump)),
    "4-new-again: every DO with tables, the new card's too, holds the new schema_version; the blank ones stay blank",
    v4.detail,
  );
  const c = countedOn(cardOf(s2, w.A), cardOf(s4, w.A));
  check(
    c.ok,
    "4-new-again: A's day counters count on from the stored rows (one page row, one agent upload and its bytes)",
    c.detail,
  );

  console.log(
    `\nmigrate-rehearse: ${failed === 0 ? "all checks passed" : `${failed} check(s) failed`}; reads and logs in ${args.state}`,
  );
  return failed === 0 ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (e) {
    if (e instanceof UsageError) {
      console.error(`migrate-rehearse: ${e.message}\n${USAGE}`);
      process.exitCode = 2;
    } else {
      console.error(`migrate-rehearse: ${redact(e instanceof Error ? (e.stack ?? e.message) : String(e))}`);
      process.exitCode = 1;
    }
  }
}
