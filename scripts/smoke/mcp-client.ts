// MCP as smoke speaks it: stateless JSON-RPC over POST, answered as JSON or as SSE.

import { bytes, expect, isObj, snippet, type Json } from "./expect.ts";

/** A request with the run's deadline, redirects reported rather than followed. */
export type Http = (url: string, init?: RequestInit) => Promise<Response>;

type ToolReply = { isError: boolean; text: string; body: unknown; bytes: number; structured: boolean };

export class McpClient {
  private nextId = 1;
  /**
   * Sent on every request but initialize. Replaced by the version initialize negotiates; the default lets tool
   * calls run even if initialize failed, since the server is stateless (the e2e test calls tools without it).
   */
  protocol = "2025-06-18";
  largest = { bytes: 0, tool: "" };
  private readonly http: Http;
  /** Where /mcp is asked: the shell origin, or --mcp. */
  private readonly origin: string;
  private readonly auth: Readonly<Record<string, string>>;

  constructor(http: Http, origin: string, auth: Readonly<Record<string, string>>) {
    this.http = http;
    this.origin = origin;
    this.auth = auth;
  }

  private post(body: Json, auth: boolean): Promise<Response> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    };
    if (body["method"] !== "initialize") headers["MCP-Protocol-Version"] = this.protocol;
    return this.http(`${this.origin}/mcp`, {
      method: "POST",
      headers: auth ? { ...headers, ...this.auth } : headers,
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
      throw new Error(`HTTP ${res.status}${where ? ` to ${new URL(where, this.origin).host}` : ""}: ${snippet(text)}`);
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
