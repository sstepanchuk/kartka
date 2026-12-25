// What a tool is (ARCHITECTURE 7.1): one row of the tool table (tools/), which server.ts registers in order on every
// request's server and runs through run(). Every tool but `viewer_open` is model-only (`_meta.ui.visibility`);
// `kartka_publish` (it only creates) and `kartka_show` also name the chat card's viewer resource (viewer.ts CARD_META),
// so a card shows on a create and on request and never after an edit (decision 117). Descriptions are short: they
// are sent with every chat; the guide has the details.

import type { CallToolResult, ToolAnnotations } from "@modelcontextprotocol/server";
import type * as z from "zod";
import type { MemberCaller } from "../contracts/artifact-rpc.ts";
import type { McpDeps } from "../deps.ts";
import { lean } from "./schema.ts";

/** One call's world: the deps and the Access-verified member it acts for. */
export type ToolContext = { readonly deps: McpDeps; readonly me: MemberCaller };

/** A row as a tools/ module writes it: `call` gets the arguments as `input` parsed them. */
type ToolSpec<S extends z.ZodObject> = {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly input: S;
  readonly annotations: ToolAnnotations;
  readonly meta: Record<string, unknown>;
  readonly call: (args: z.output<S>, ctx: ToolContext) => Promise<CallToolResult>;
};

/** A row of the table: `listed` is the schema that tools/list shows (lean(), built once per isolate). */
export type Tool = ToolSpec<z.ZodObject> & { readonly listed: z.ZodObject };

/** A row, its arguments typed by its own schema. */
export function tool<S extends z.ZodObject>(spec: ToolSpec<S>): Tool {
  return { ...(spec as unknown as ToolSpec<z.ZodObject>), listed: lean(spec.input) };
}

export const MODEL_ONLY = { ui: { visibility: ["model"] } } as const;

export const READ: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
export const WRITE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
export const DESTRUCTIVE: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};
/** kartka_trash and member: each mode can undo or end access, and a repeat changes nothing more (7.1). */
export const DESTRUCTIVE_IDEMPOTENT: ToolAnnotations = { ...DESTRUCTIVE, idempotentHint: true };
