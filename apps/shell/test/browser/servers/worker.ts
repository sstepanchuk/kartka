// The real Worker (apps/core) for the probe, in local workerd through Miniflare, as `wrangler dev` runs it: the
// bindings of apps/core/wrangler.jsonc (written by `pnpm build`, which runs `pnpm configure`: the example config, as
// scripts/probe.ts sets it), the Worker bundle of `pnpm sameness`, and the shell's static files as its assets. Local
// only: no Cloudflare account, no network. The Worker's only fetch that leaves it, the Access key set, is answered
// here (servers/access.ts); any other is refused and kept in `outbound`.
//
// Each run makes its own secrets (the Worker signs and checks its tokens itself; the probe never needs them), and its
// storage lives in memory: `reset()` starts the Worker again on empty storage and seeds it again.

import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { REPO, workerBundle } from "../harness/imports.ts";
import type { Access } from "./access.ts";

const WRANGLER_JSONC = join(REPO, "apps/core/wrangler.jsonc");

type Options = Record<string, unknown>;
type Miniflare = {
  ready: Promise<URL>;
  dispose(): Promise<void>;
  getDurableObjectNamespace(binding: string, worker?: string): Promise<Namespace>;
};
type Namespace = { idFromName(name: string): unknown; get(id: unknown): ArtifactRpc };
type Result = { ok: boolean; error?: string } & Record<string, unknown>;
type Member = { kind: "member"; email: string };
export type LinkRow = {
  id: string;
  person: string;
  level: "view" | "data";
  expiresAt: number | null;
  revokedAt: number | null;
  createdAt: number;
};
/** The ArtifactDO methods the probe seeds with (apps/core/src/do/artifact/index.ts), over RPC. */
type ArtifactRpc = {
  create(input: {
    id: string;
    title: string;
    author: string;
    rev: string;
    manifest: { path: string; size: number; type: string; sha256: string }[];
  }): Promise<Result>;
  createLink(
    caller: Member,
    input: { person: string; level: "view" | "data"; expiresAt: number | null },
  ): Promise<Result & { link?: LinkRow }>;
  revokeLink(caller: Member, linkId: string): Promise<Result>;
};

type Runtime = {
  Miniflare: new (o: unknown) => Miniflare;
  convertV4MiniflareOptions(o: unknown): unknown;
  workerOptions(): Options;
};

let runtime: Promise<Runtime> | null = null;

/** wrangler (apps/core's dependency) and the Miniflare it runs. */
function loadRuntime(): Promise<Runtime> {
  runtime ??= (async () => {
    if (!existsSync(WRANGLER_JSONC))
      throw new Error(`no ${WRANGLER_JSONC}: run pnpm build first (it runs pnpm configure)`);
    const wranglerPath = createRequire(join(REPO, "apps/core/package.json")).resolve("wrangler");
    const wrangler = (await import(pathToFileURL(wranglerPath).href)) as {
      unstable_getMiniflareWorkerOptions(path: string): { workerOptions: Options };
    };
    const mf = (await import(pathToFileURL(createRequire(wranglerPath).resolve("miniflare")).href)) as Omit<
      Runtime,
      "workerOptions"
    >;
    return {
      Miniflare: mf.Miniflare,
      convertV4MiniflareOptions: mf.convertV4MiniflareOptions,
      // wrangler's own reading of the config. The required secrets are this run's (no warning about them); the three
      // keys that only wrangler's dev server uses do not convert.
      workerOptions: () => {
        const {
          rootPath: _root,
          modulesRules: _rules,
          connectHandlers: _handlers,
          ...options
        } = wrangler.unstable_getMiniflareWorkerOptions(WRANGLER_JSONC).workerOptions;
        return options;
      },
    };
  })();
  return runtime;
}

let bundle: Promise<string> | null = null;

export class LocalWorker {
  /** The Worker's address on this machine (plain HTTP; servers/edge.ts is its front). */
  url!: URL;
  /** Fetches the Worker made that the probe refused (only the Access key set is answered). */
  readonly outbound: string[] = [];
  private mf: Miniflare | null = null;
  private readonly secrets: Record<string, string>;
  private readonly assets: string;
  private readonly access: Access;
  private readonly seed: (w: LocalWorker) => Promise<void>;

  private constructor(assets: string, access: Access, seed: (w: LocalWorker) => Promise<void>) {
    this.assets = assets;
    this.access = access;
    this.seed = seed;
    const key = (): string => randomBytes(30).toString("base64url");
    this.secrets = { K_LINK: key(), K_CONTENT: key(), K_VIEW: key(), K_IMAGE: key() };
  }

  /** The Worker with `assets` as its static files (a build's apps/shell/static), seeded by `seed`. */
  static async start(assets: string, access: Access, seed: (w: LocalWorker) => Promise<void>): Promise<LocalWorker> {
    const w = new LocalWorker(assets, access, seed);
    await w.boot();
    return w;
  }

  private async boot(): Promise<void> {
    const rt = await loadRuntime();
    bundle ??= workerBundle(REPO);
    const script = await bundle;
    for (const [k, v] of Object.entries(this.secrets)) process.env[k] = v;
    // wrangler's own notes ("Using secrets defined in process.env") are not the probe's.
    process.env["WRANGLER_LOG"] ??= "error";
    const options = rt.workerOptions();
    const assets = options["assets"] as Options;
    this.mf = new rt.Miniflare(
      rt.convertV4MiniflareOptions({
        host: "127.0.0.1",
        port: 0,
        workers: [
          {
            ...options,
            name: "kartka",
            modules: true,
            script,
            scriptPath: join(REPO, "apps/core/src/index.js"),
            assets: { ...assets, directory: this.assets },
            bindings: { ...(options["bindings"] as Options), ...this.secrets },
            outboundService: async (req: Request): Promise<Response> => {
              if (req.url === this.access.certsUrl)
                return new Response(this.access.jwks, { headers: { "Content-Type": "application/json" } });
              this.outbound.push(`${req.method} ${req.url}`);
              return new Response("the probe refuses this fetch", { status: 503 });
            },
          },
        ],
      }),
    );
    this.url = await this.mf.ready;
    await this.seed(this);
  }

  /** The card `id`'s Durable Object. */
  async artifact(id: string): Promise<ArtifactRpc> {
    const ns = await this.mf!.getDurableObjectNamespace("ARTIFACT", "kartka");
    return ns.get(ns.idFromName(id));
  }

  /** A card authored by `author`, with one page (its bytes are never read: the probe serves the card's content). */
  async card(id: string, author: string, title = id): Promise<void> {
    const res = await (await this.artifact(id)).create({
      id,
      title,
      author,
      rev: "v1-aaaaaaaa",
      manifest: [{ path: "index.html", size: 1, type: "text/html; charset=utf-8", sha256: "0".repeat(64) }],
    });
    if (!res.ok) throw new Error(`the Worker refused card ${id}: ${JSON.stringify(res)}`);
  }

  /** Empty storage, a new address, and the seed again (the open tabs keep their pages). */
  async reset(): Promise<void> {
    await this.mf?.dispose();
    this.mf = null;
    await this.boot();
  }

  async close(): Promise<void> {
    await this.mf?.dispose();
    this.mf = null;
  }
}
