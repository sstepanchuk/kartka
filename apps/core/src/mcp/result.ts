// Tool results (ARCHITECTURE 7): one text block, the only thing the model reads. No `structuredContent`: no tool
// declares an outputSchema, so it would only send the same JSON twice. Every result stays under a byte cap
// (decision Q52), so a client never drops or cuts it and an answer costs at most about 10k tokens.

import type { CallToolResult } from "@modelcontextprotocol/server";

export type Structured = Record<string, unknown>;

const encoder = new TextEncoder();

export function utf8Bytes(s: string): number {
  return encoder.encode(s).byteLength;
}

export function jsonBytes(v: unknown): number {
  return utf8Bytes(JSON.stringify(v));
}

export function ok(body: Structured): CallToolResult {
  return okText(JSON.stringify(body));
}

export function okText(text: string): CallToolResult {
  return { content: [{ type: "text", text }] };
}

/** A JSON header line, then raw text (a file or a document's JSON) that a JSON string would escape. */
export function okChunk(head: Structured, raw: string): CallToolResult {
  return okText(`${JSON.stringify(head)}\n${raw}`);
}

/** UTF-8 bytes of a result's text, what the caps count. */
export function resultBytes(r: CallToolResult): number {
  let n = 0;
  for (const b of r.content) if (b.type === "text") n += utf8Bytes(b.text);
  return n;
}
