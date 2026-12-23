// Tool results (ARCHITECTURE 7): one text block, the only thing the model reads. No `structuredContent`: no tool
// declares an outputSchema, so it would only send the same JSON twice. Every result stays under a byte cap
// (decision Q52), so a client never drops or cuts it and an answer costs at most about 10k tokens.

import type { CallToolResult } from "@modelcontextprotocol/server";

export type Structured = Record<string, unknown>;

/**
 * Largest result, in UTF-8 bytes of its text (Q107, ARCHITECTURE 7.1): about 10k tokens of JSON at 2.4 bytes per
 * token. Claude Code warns past 10k tokens and moves a result past 25k tokens or 50,000 characters out of the
 * conversation.
 */
export const MCP_RESULT_MAX_BYTES = 24 * 1024;
/** Largest error: Claude Code keeps only both ends of error text over about 11,000 characters. */
export const MCP_ERROR_MAX_BYTES = 10_000;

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

/** A tool error the model can act on: `{ error, ...details }` (a `conflict` carries the current version or doc). */
export function fail(error: string, details: Structured = {}): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error, ...details }) }] };
}

/** UTF-8 bytes of a result's text, what the caps count. */
export function resultBytes(r: CallToolResult): number {
  let n = 0;
  for (const b of r.content) if (b.type === "text") n += utf8Bytes(b.text);
  return n;
}

/** Thrown inside a tool to return `fail(...)` from deep helpers without threading results through. */
export class ToolFailure extends Error {
  readonly error: string;
  readonly details: Structured;
  constructor(error: string, details: Structured = {}) {
    super(error);
    this.error = error;
    this.details = details;
  }
}

/** Short hints for the model, keyed by error code, each with the next step (7.1). */
export const ERROR_HINTS: Readonly<Record<string, string>> = {
  not_found: "No such artifact, link, document or file, or you are not a member of it. kartka_list shows your artifacts.",
  revoked: "That link or membership was revoked. Ask the owner for a new link.",
  expired: "That link or token has expired. Ask the owner for a new link.",
  trashed: "The artifact is in the trash; kartka_trash {ref, restore: true} brings it back.",
  forbidden: "Your access level does not allow this.",
  invalid: "An argument is malformed; fix it and retry.",
  too_large: 'Over a size or count limit. guide {topic: "limits"} lists the limits.',
  conflict: "Someone changed it first; re-read, then retry with the current version.",
  exists: "An artifact with this id already exists.",
  rate_limited:
    "An upload ceiling is reached: 1 GB or 10,000 files per artifact per UTC day, or 500 uploads or 2 GB per person in 24 hours.",
  unsupported_media: "Convert the file (HEIC to JPEG at full size) or send another one.",
};

/** The error's hint goes only where no `reason` names the next step already (7.1): a generic hint would repeat it or contradict it. */
export function failCode(error: string, details: Structured = {}): CallToolResult {
  const hint = ERROR_HINTS[error];
  return fail(error, hint === undefined || details["reason"] !== undefined ? details : { ...details, hint });
}
