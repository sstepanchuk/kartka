// The MCP server (ARCHITECTURE 7, 7.1): one McpServer per request (stateless), built for one Access-verified member.
// It registers the viewer resource and the tool table in order, and runs every call through run(): the only place a
// tool's failure becomes its answer, and every answer is held to its cap there.
//
// U8, the seam between the MCP transport (mcp/http.ts) and this server: buildServer, of the type
// BuildServer fixed in P1-M (a lane may not change it, refactor rule R6).

import { McpServer, type CallToolResult } from "@modelcontextprotocol/server";
import type { MemberCaller } from "../contracts/artifact-rpc.ts";
import { MCP_ERROR_MAX_BYTES, MCP_RESULT_MAX_BYTES } from "../contracts/quotas.ts";
import type { McpDeps } from "../deps.ts";
import { logFailure } from "../lib/log.ts";
import { MINUTE_MS } from "../lib/time.ts";
import { answeredAs, denied, fail } from "./errors.ts";
import { resultBytes } from "./result.ts";
import type { Tool, ToolContext } from "./tool.ts";
import { DATA_TOOLS } from "./tools/data.ts";
import { PAGE_TOOLS } from "./tools/pages.ts";
import { SHARING_TOOLS } from "./tools/sharing.ts";
import { VIEWER_TOOLS } from "./tools/viewer.ts";
import { registerViewer } from "./viewer.ts";

type BuildServer = (deps: McpDeps, me: MemberCaller) => McpServer;

const SERVER_INFO = { name: "kartka", version: "1.0.0" } as const;

/**
 * Sent once per session (7.1, decision 82). claude.ai often drops them, so each ref and cursor property keeps a
 * short hint too.
 */
const SERVER_INSTRUCTIONS =
  "kartka publishes HTML pages with live shared data. Call guide before writing a page. kartka_publish creates a " +
  "page and its share links; data_query reads what people entered. ref: an artifact id, its open_url, or a " +
  "person's share link (you then act at that link's level). cursor: copy it unchanged from the previous result " +
  "to get the next page.";

/**
 * How long a 2026-07-28 client may keep the lists, the viewer and server/discover (7.1). Five minutes is short on
 * purpose: tool names change with a release, and there are no aliases.
 */
const CACHE_HINT = { ttlMs: 5 * MINUTE_MS, cacheScope: "private" } as const;
const CACHE_HINTS = {
  "tools/list": CACHE_HINT,
  "resources/list": CACHE_HINT,
  "resources/read": CACHE_HINT,
  "server/discover": CACHE_HINT,
};
/**
 * The lists never change while the server runs (the SDK says they may by default). So a 2026-07-28
 * subscriptions/listen ends at once instead of holding a stream open on the Worker.
 */
const CAPABILITIES = { tools: { listChanged: false }, resources: { listChanged: false } };

/** The tool table, in tools/list order. */
const TOOLS: readonly Tool[] = [...PAGE_TOOLS, ...SHARING_TOOLS, ...DATA_TOOLS, ...VIEWER_TOOLS];

/** The tools this server registers, in order. */
export const TOOL_NAMES: readonly string[] = TOOLS.map((t) => t.name);

/** An issue's path as the tools name a field (`ops[0].op`); `arguments` when the arguments themselves are wrong. */
function fieldOf(path: readonly PropertyKey[]): string {
  let out = "";
  for (const k of path) out += typeof k === "number" ? `[${k}]` : out === "" ? String(k) : `.${String(k)}`;
  return out === "" ? "arguments" : out;
}

/**
 * One tool call. The arguments are parsed with the row's schema first (lean() lets the SDK pass them as sent): a
 * malformed call answers its first issue, `{error: "invalid", field, reason}`, as the tools' own checks do (item B8).
 * Expected failures come back as results; anything else is logged (without arguments: they can hold tokens).
 */
async function run(tool: Tool, raw: unknown, ctx: ToolContext): Promise<CallToolResult> {
  let r: CallToolResult;
  try {
    const parsed = tool.input.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      denied("invalid", {
        field: fieldOf(issue?.path ?? []),
        reason: issue?.message ?? "the arguments do not fit the schema",
      });
    }
    r = await tool.call(parsed.data, ctx);
  } catch (e) {
    const refused = answeredAs(e);
    if (refused === null) {
      logFailure(`mcp tool ${tool.name} failed`, e);
      return fail("internal", { reason: "unexpected server error; retrying may help" });
    }
    r = refused;
  }
  // Every answer is built to fit; this backstop keeps a bug from flooding the model's context instead.
  const max = r.isError === true ? MCP_ERROR_MAX_BYTES : MCP_RESULT_MAX_BYTES;
  const n = resultBytes(r);
  if (n > max) {
    console.error(`mcp tool ${tool.name}: answer of ${n} bytes is over the ${max} byte cap`);
    return fail("internal", { reason: "the answer was over the size cap (a server bug)" });
  }
  return r;
}

export const buildServer: BuildServer = (deps, me) => {
  const server = new McpServer(SERVER_INFO, {
    instructions: SERVER_INSTRUCTIONS,
    cacheHints: CACHE_HINTS,
    capabilities: CAPABILITIES,
  });
  const ctx: ToolContext = { deps, me };
  registerViewer(server);
  for (const tool of TOOLS) {
    server.registerTool(
      tool.name,
      {
        title: tool.title,
        description: tool.description,
        inputSchema: tool.listed,
        annotations: tool.annotations,
        _meta: tool.meta,
      },
      async (args: unknown) => run(tool, args, ctx),
    );
  }
  return server;
};
