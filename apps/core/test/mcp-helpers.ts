// Shared helpers for the mcp module tests: a local Access key pair, signed assertions, a tiny MCP client over
// handleMcpRequest, and deps wired to the real DOs and R2 with a fake opens log.

import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { setAccessKeysForTests } from "../src/access.ts";
import { extractForPublish, type Extract } from "../src/agent/extract.ts";
import type { AgentFeedbackDeps } from "../src/agent/feedback.ts";
import { artifactStub, spaceStub, type OpenEvent, type OpenGroup, type OpensQuery, type OpensReader } from "../src/contracts.ts";
import { tokenKeys } from "../src/env.ts";
import type { VersionExtras } from "../src/images/types.ts";
import type { ArtifactDO } from "../src/do/artifact.ts";
import type { McpDeps } from "../src/mcp/deps.ts";
import { OPENS_GROUPS_MAX } from "../src/mcp/opens.ts";
import type { MediaCleaner } from "../src/media/index.ts";
import { handleMcpRequest } from "../src/mcp.ts";
import { ACCESS } from "../src/generated/deploy.gen.ts";
import { ORIGIN } from "../src/hosts.ts";

// The configured team domain, as in wrangler.jsonc; the AUD stays fake, tests pass ACCESS_ENV themselves.
export const TEAM = ACCESS.teamDomain;
export const AUD = "a".repeat(64);
export const ACCESS_ENV = { ACCESS_TEAM_DOMAIN: TEAM, ACCESS_AUD: AUD };
export const MCP_URL = `${ORIGIN.shell}/mcp`;

export type Keys = { privateKey: CryptoKey; otherKey: CryptoKey };

/** Installs a local JWKS as the Access key source; `otherKey` is a valid key that is not in the set. */
export async function installAccessKeys(): Promise<Keys> {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const other = await generateKeyPair("RS256", { extractable: true });
  const jwk = await exportJWK(publicKey);
  setAccessKeysForTests(createLocalJWKSet({ keys: [{ ...jwk, kid: "k1", alg: "RS256", use: "sig" }] }));
  return { privateKey, otherKey: other.privateKey };
}

export async function accessJwt(
  key: CryptoKey,
  claims: JWTPayload & { email?: string },
  opts: { iss?: string; aud?: string; exp?: number | string } = {},
): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(opts.iss ?? `https://${TEAM}`)
    .setAudience(opts.aud ?? AUD)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? "10m")
    .sign(key);
}

/** The opens log in memory, with the reader's filters and order (newest first, ties over every column). */
export class FakeOpens implements OpensReader {
  events: OpenEvent[] = [];
  calls: { artifactId: string; opts: unknown }[] = [];
  async list(artifactId: string, opts: OpensQuery = {}): Promise<OpenEvent[]> {
    this.calls.push({ artifactId, opts });
    return this.select(opts);
  }
  private select(opts: OpensQuery): OpenEvent[] {
    const cols = (e: OpenEvent): string[] => [e.via, e.subject, e.id, e.person, e.country ?? "", e.from ?? ""];
    const sorted = this.events
      .filter((e) => opts.id === undefined || e.id === opts.id)
      .filter((e) => opts.since === undefined || Math.floor(e.at / 1000) >= Math.floor(opts.since / 1000))
      .filter((e) => opts.before === undefined || Math.floor(e.at / 1000) < Math.floor(opts.before / 1000))
      .sort((a, b) => {
        if (a.at !== b.at) return b.at - a.at;
        const [x, y] = [cols(a).join("\u0000"), cols(b).join("\u0000")];
        return x < y ? -1 : x > y ? 1 : 0;
      });
    const from = opts.offset ?? 0;
    return sorted.slice(from, from + (opts.limit ?? 100));
  }
  /** The summary query in memory: one group per (subject, id, person, via, country, from), each event one open. */
  async summary(artifactId: string, opts: Pick<OpensQuery, "id" | "since"> = {}): Promise<OpenGroup[]> {
    this.calls.push({ artifactId, opts: { summary: true, ...opts } });
    const groups = new Map<string, OpenGroup>();
    for (const e of this.select({ ...opts, limit: Number.MAX_SAFE_INTEGER })) {
      const key = [e.subject, e.id, e.person, e.via, e.country ?? "", e.from ?? ""].join("\u0000");
      const g = groups.get(key);
      if (g === undefined) {
        const { at, ...rest } = e;
        groups.set(key, { ...rest, opens: 1, first: at, last: at });
      } else {
        g.opens += 1;
        g.first = Math.min(g.first, e.at);
        g.last = Math.max(g.last, e.at);
      }
    }
    return [...groups.values()].sort((a, b) => b.last - a.last).slice(0, OPENS_GROUPS_MAX);
  }
}

/** 1x1 grey+alpha PNG, 68 bytes, valid CRCs (as in scripts/smoke/smoke.ts): a real image any cleaner accepts. */
export const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
export const PNG = Uint8Array.from(atob(PNG_B64), (c) => c.charCodeAt(0));

/** A cleaner double that changes nothing (the real one is builder B's; tests here own their own fakes). */
export const keepAllCleaner: MediaCleaner = (bytes) => ({ ok: true, bytes, format: null, removed: [] });

/** An extras double that makes none. */
export const noExtras: VersionExtras = () => [];

/** The extract cache in memory (`<id>/<rev>` keys), with the real publish extractor: tests see hits and misses. */
export function memoryFeedback(): AgentFeedbackDeps & { cache: Map<string, Extract> } {
  const cache = new Map<string, Extract>();
  return {
    cache,
    extract: extractForPublish,
    readCached: async (id, rev) => cache.get(`${id}/${rev}`) ?? null,
    writeCached: (id, rev, x) => {
      cache.set(`${id}/${rev}`, x);
    },
  };
}

/** Deps on the real DOs and R2; `deferred` collects background work so tests can await it. */
export function realDeps(overrides: Partial<McpDeps> = {}): McpDeps & { deferred: Promise<unknown>[]; opensFake: FakeOpens } {
  const deferred: Promise<unknown>[] = [];
  const opensFake = new FakeOpens();
  return {
    agentFeedback: memoryFeedback(),
    artifact: (id) => artifactStub(env.ARTIFACT, id),
    space: (email) => spaceStub(env.SPACE, email),
    spaceId: (email) => env.SPACE.idFromName(email.trim().toLowerCase()).toString(),
    clean: keepAllCleaner,
    versionExtras: noExtras,
    bucket: env.BUCKET,
    cache: caches.default,
    opens: opensFake,
    now: () => Date.now(),
    keys: tokenKeys(env),
    defer: (p) => {
      deferred.push(p);
    },
    ...overrides,
    deferred,
    opensFake,
  };
}

/**
 * Waits for an artifact's background Space calls (decision 81): kartka_list can lag a write by a moment, so a test
 * that lists right after a publish, trash, restore or member change calls this first.
 */
export async function spaceSynced(id: string): Promise<void> {
  await runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), (i: ArtifactDO) => i["spaceChain"]);
}

/** An artifact's live rev, read from its DO: publish and edit answers do not carry it (7.1). */
export async function revOf(id: string): Promise<string> {
  return runInDurableObject(env.ARTIFACT.get(env.ARTIFACT.idFromName(id)), (_i, st) =>
    st.storage.sql.exec<{ v: string }>("SELECT v FROM meta WHERE k = 'rev'").one().v,
  );
}

let nextId = 1;

/** Reads a JSON-RPC response from a JSON or SSE body. */
export async function readRpc(res: Response): Promise<Record<string, unknown>> {
  const type = res.headers.get("content-type") ?? "";
  const text = await res.text();
  if (type.includes("text/event-stream")) {
    const datas = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim());
    const last = datas.at(-1);
    if (last === undefined) throw new Error(`no data in SSE body: ${text}`);
    return JSON.parse(last) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

export function rpcRequest(jwt: string | null, method: string, params: unknown, headers: Record<string, string> = {}): Request {
  const h: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
    ...headers,
  };
  if (jwt !== null) h["Cf-Access-Jwt-Assertion"] = jwt;
  return new Request(MCP_URL, {
    method: "POST",
    headers: h,
    body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }),
  });
}

export type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: { type: string; text: string }[];
};

/** The one text block of a result. */
export function textOf(r: ToolResult): string {
  return (r.content ?? []).map((b) => b.text).join("");
}

/** A member's MCP session: one stateless POST per call. */
export class Client {
  private readonly jwt: string;
  // null: through the deployed Worker (exports.default.fetch) with its own env and production deps.
  private readonly deps: McpDeps | null;
  constructor(jwt: string, deps: McpDeps | null) {
    this.jwt = jwt;
    this.deps = deps;
  }

  async rpc(method: string, params: unknown): Promise<Record<string, unknown>> {
    const req = rpcRequest(this.jwt, method, params);
    const res = this.deps === null ? await exports.default.fetch(req) : await handleMcpRequest(req, ACCESS_ENV, this.deps);
    if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${await res.text()}`);
    return readRpc(res);
  }

  async call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const msg = await this.rpc("tools/call", { name, arguments: args });
    if (msg["error"]) throw new Error(`rpc error: ${JSON.stringify(msg["error"])}`);
    return msg["result"] as ToolResult;
  }

  /** Calls a tool that must succeed with JSON and returns it. */
  async ok(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const r = await this.call(name, args);
    if (r.isError) throw new Error(`${name} failed: ${textOf(r)}`);
    return JSON.parse(textOf(r)) as Record<string, unknown>;
  }

  /** Calls a tool that must succeed and returns its text. */
  async text(name: string, args: Record<string, unknown> = {}): Promise<string> {
    const r = await this.call(name, args);
    if (r.isError) throw new Error(`${name} failed: ${textOf(r)}`);
    return textOf(r);
  }

  /** Calls a tool that answers a JSON header line and then raw text (kartka_read, a large data_get). */
  async chunk(name: string, args: Record<string, unknown> = {}): Promise<{ head: Record<string, unknown>; body: string }> {
    const text = await this.text(name, args);
    const nl = text.indexOf("\n");
    return { head: JSON.parse(text.slice(0, nl)) as Record<string, unknown>, body: text.slice(nl + 1) };
  }

  /** Calls a tool that must fail and returns its `{ error, ... }`. */
  async err(name: string, args: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const r = await this.call(name, args);
    if (!r.isError) throw new Error(`${name} unexpectedly succeeded: ${textOf(r).slice(0, 300)}`);
    return JSON.parse(textOf(r)) as Record<string, unknown>;
  }
}

export const PAGE = `<!doctype html><html><head><title>t</title></head><body><h1>Hello</h1><script src="app.js"></script></body></html>`;
