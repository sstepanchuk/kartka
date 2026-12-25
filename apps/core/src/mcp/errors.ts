// U3's MCP table (ARCHITECTURE 7.1): the hint of each Fault that a tool answers, with the next step for the model,
// and how a tool's failure becomes its answer. A new Fault fails the typecheck here until it has its row.

import type { CallToolResult } from "@modelcontextprotocol/server";
import type { EdgeFault, Fault, PublishFault } from "../contracts/fault.ts";
import { QUOTAS } from "../contracts/quotas.ts";
import type { Structured } from "./result.ts";

/** The faults a tool answers: every one but the edge's own (EdgeFault), which never reach a tool. */
export type McpFault = Exclude<Fault, EdgeFault>;

/** Every `error` a tool answers: its faults, and `internal` (run(): a bug or a failed service, logged; its reason says whether to retry). */
export type McpErrorCode = McpFault | "internal";

const GB = 1024 ** 3;

/**
 * Short hints for the model, keyed by error code, each with the next step (7.1). The publish pipeline's own refusals
 * (PublishFault) have none: each carries its reason.
 */
export const ERROR_HINTS: { readonly [F in Exclude<McpFault, PublishFault>]: string } = {
  not_found:
    "No such artifact, link, document or file, or you are not a member of it. kartka_list shows your artifacts.",
  revoked: "That link or membership was revoked. Ask the owner for a new link.",
  expired: "That link or token has expired. Ask the owner for a new link.",
  trashed: "The artifact is in the trash; kartka_trash {ref, restore: true} brings it back.",
  forbidden: "Your access level does not allow this.",
  invalid: "An argument is malformed; fix it and retry.",
  too_large: 'Over a size or count limit. guide {topic: "limits"} lists the limits.',
  conflict: "Someone changed it first; re-read, then retry with the current version.",
  exists: "An artifact with this id already exists.",
  // The upload rows of QUOTAS (contracts/quotas.ts), word for word as the guide's limits topic gives them.
  rate_limited:
    `An upload ceiling is reached: ${QUOTAS.upload_bytes.max / GB} GB or ${QUOTAS.upload_files.max.toLocaleString("en-US")} files per artifact ` +
    `per UTC day, or ${QUOTAS.space_uploads.max} uploads or ${QUOTAS.space_upload_bytes.max / GB} GB per person in 24 hours.`,
  unsupported_media: "Convert the file (HEIC to JPEG at full size) or send another one.",
};

/** The hint of an error code; undefined for a code that is not a tool's fault. */
export function hintOf(error: string): string | undefined {
  return Object.hasOwn(ERROR_HINTS, error) ? ERROR_HINTS[error as keyof typeof ERROR_HINTS] : undefined;
}

/** A tool error the model can act on: `{ error, ...details }` (a `conflict` carries the current version or doc). */
export function fail(error: McpErrorCode, details: Structured = {}): CallToolResult {
  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error, ...details }) }] };
}

/** What denied() throws: only answeredAs() reads it, so no other module sees a tool failure as a value. */
class ToolFailure extends Error {
  readonly error: McpErrorCode;
  readonly details: Structured;
  constructor(error: McpErrorCode, details: Structured = {}) {
    super(error);
    this.error = error;
    this.details = details;
  }
}

/** A tool's expected failure, from anywhere in its call: run() answers it (answeredAs). */
export function denied(error: McpErrorCode, details: Structured = {}): never {
  throw new ToolFailure(error, details);
}

/**
 * What run() answers for a throw out of a tool: denied()'s failure with its hint, or null for any other throw (a bug
 * or a failed service). The hint goes only where no `reason` names the next step already (7.1): a generic hint would
 * repeat it or contradict it.
 */
export function answeredAs(e: unknown): CallToolResult | null {
  if (!(e instanceof ToolFailure)) return null;
  const hint = hintOf(e.error);
  return fail(e.error, hint === undefined || e.details["reason"] !== undefined ? e.details : { ...e.details, hint });
}
