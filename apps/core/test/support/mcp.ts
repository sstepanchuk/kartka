// Shared test support (CODEMAP 8): an MCP client for /mcp, one stateless POST per call (2025-06-18, the SDK's
// legacy stateless path), as Claude's connector sends it. Every reply keeps its raw status, sorted headers and body
// text next to the parsed JSON-RPC message, so goldens can compare bytes.
//
// Two transports: through the deployed Worker (`exports.default.fetch`, routed by Host, with production deps), or
// straight into handleAccessGate with injected deps. JSON-RPC ids count from 1 per client, so a fixed sequence of
// calls sends the same bodies on every run.

import { exports } from "cloudflare:workers";
import { ORIGIN } from "@kartka/site/hosts";
import type { CoreDeps } from "../../src/deps.ts";
import { handleAccessGate } from "../../src/edge/access-gate.ts";
import { ACCESS_ENV, accessHeaders } from "./access.ts";

type Json = Record<string, unknown>;
type Transport = (request: Request) => Promise<Response>;

/** `https://<domain>/mcp`. */
export const MCP_URL = `${ORIGIN.shell}/mcp`;
const MCP_PROTOCOL_VERSION = "2025-06-18";

/** The one Worker as the edge calls it. */
const viaWorker: Transport = (request) => exports.default.fetch(request);

/** handleAccessGate with `deps`, checked against the deployment's Access settings unless told otherwise. */
export function viaHandler(
  deps: CoreDeps,
  access: { ACCESS_TEAM_DOMAIN: string; ACCESS_AUD: string } = ACCESS_ENV,
): Transport {
  return (request) => handleAccessGate(request, access, deps);
}

/** A whole answer: status, headers sorted by name, the body text, and the JSON-RPC message (null when not JSON). */
type RpcReply = { status: number; headers: [string, string][]; text: string; message: Json | null };

export type ToolResult = {
  isError?: boolean;
  structuredContent?: Json;
  content?: { type: string; text: string }[];
  _meta?: Json;
};

/** The JSON-RPC message of a JSON or SSE body (the last `data:` line of a stream); null when it is neither. */
function parseRpcBody(contentType: string, text: string): Json | null {
  let raw = text;
  if (contentType.includes("text/event-stream")) {
    const last = text
      .split("\n")
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trim())
      .at(-1);
    if (last === undefined) return null;
    raw = last;
  }
  try {
    const v = JSON.parse(raw) as unknown;
    return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Json) : null;
  } catch {
    return null;
  }
}

/** The JSON-RPC message of a response (JSON, or the last `data:` line of a stream); it throws when there is none. */
export async function readRpc(res: Response): Promise<Json> {
  const text = await res.text();
  const message = parseRpcBody(res.headers.get("content-type") ?? "", text);
  if (message === null) throw new Error(`no JSON-RPC message in: ${text.slice(0, 300)}`);
  return message;
}

/** The text blocks of a tool result, joined. */
export function textOf(r: ToolResult): string {
  return (r.content ?? []).map((b) => b.text).join("");
}

type ClientOptions = {
  /** Default: through the Worker. */
  transport?: Transport;
  /** Default MCP_URL. */
  url?: string;
  /** Sent on every request after the defaults (an Origin, another protocol version, ...). */
  headers?: Record<string, string>;
};

/** A member's MCP session. `jwt` null sends no Access header (the 401 path). */
export class McpClient {
  readonly jwt: string | null;
  readonly transport: Transport;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  #nextId = 1;

  constructor(jwt: string | null, opts: ClientOptions = {}) {
    this.jwt = jwt;
    this.transport = opts.transport ?? viaWorker;
    this.url = opts.url ?? MCP_URL;
    this.headers = opts.headers ?? {};
  }

  /** The next request, with the next id; `params` undefined leaves the key out. */
  request(method: string, params?: unknown, headers: Record<string, string> = {}): Request {
    const body: Json = { jsonrpc: "2.0", id: this.#nextId++, method };
    if (params !== undefined) body["params"] = params;
    return new Request(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": MCP_PROTOCOL_VERSION,
        ...(this.jwt === null ? {} : accessHeaders(this.jwt)),
        ...this.headers,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  }

  /** One call, whatever its status. */
  async send(method: string, params?: unknown, headers: Record<string, string> = {}): Promise<RpcReply> {
    const res = await this.transport(this.request(method, params, headers));
    const text = await res.text();
    return {
      status: res.status,
      headers: [...res.headers].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      text,
      message: parseRpcBody(res.headers.get("content-type") ?? "", text),
    };
  }

  /** The JSON-RPC message of a call that must answer 200. */
  async rpc(method: string, params?: unknown): Promise<Json> {
    const r = await this.send(method, params);
    if (r.status !== 200 || r.message === null) throw new Error(`${method}: HTTP ${r.status}: ${r.text.slice(0, 300)}`);
    return r.message;
  }

  /** The `result` of a call that must succeed at the JSON-RPC level. */
  async result(method: string, params?: unknown): Promise<Json> {
    const msg = await this.rpc(method, params);
    if (msg["error"] !== undefined) throw new Error(`${method}: rpc error ${JSON.stringify(msg["error"])}`);
    return msg["result"] as Json;
  }

  initialize(clientInfo: { name: string; version: string } = { name: "kartka-test", version: "0" }): Promise<Json> {
    return this.result("initialize", { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo });
  }

  listTools(): Promise<Json> {
    return this.result("tools/list", {});
  }

  listResources(): Promise<Json> {
    return this.result("resources/list", {});
  }

  readResource(uri: string): Promise<Json> {
    return this.result("resources/read", { uri });
  }

  async call(name: string, args: Json = {}): Promise<ToolResult> {
    return (await this.result("tools/call", { name, arguments: args })) as ToolResult;
  }

  /** A tool that must succeed; its text. */
  async text(name: string, args: Json = {}): Promise<string> {
    const r = await this.call(name, args);
    if (r.isError) throw new Error(`${name} failed: ${textOf(r).slice(0, 300)}`);
    return textOf(r);
  }

  /** A tool that must succeed with JSON; the JSON. */
  async ok(name: string, args: Json = {}): Promise<Json> {
    return JSON.parse(await this.text(name, args)) as Json;
  }

  /** A tool that must succeed with a JSON header line and then raw text (kartka_read, a large data_get). */
  async chunk(name: string, args: Json = {}): Promise<{ head: Json; body: string }> {
    const text = await this.text(name, args);
    const nl = text.indexOf("\n");
    return { head: JSON.parse(text.slice(0, nl)) as Json, body: text.slice(nl + 1) };
  }

  /** A tool that must fail; its `{ error, ... }`. */
  async err(name: string, args: Json = {}): Promise<Json> {
    const r = await this.call(name, args);
    if (!r.isError) throw new Error(`${name} unexpectedly succeeded: ${textOf(r).slice(0, 300)}`);
    return JSON.parse(textOf(r)) as Json;
  }
}
