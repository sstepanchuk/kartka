// The shell host: the domain itself (ARCHITECTURE 3.2, 8; decisions Q93, Q97). index.ts sends only requests whose
// Host is exactly the domain here. Three kinds of route, matched on the exact path shape:
// - People: the shell page on `/<id>/<token>/` and its static files (page.ts), the socket on `/ws/<id>`, uploads on
//   `/api/<id>/files`, agent uploads on `/up/<token>` and `/<id>/<token>/data.json`. Each checks its token's HMAC,
//   then reaches the Artifact DO: RPC for data.json and uploads, one fresh upgrade request for the socket
//   (contracts.ts FORWARD). A bad token never reaches (or creates) a DO.
// - Agents and the owner: `/mcp` and `/open/<id>` behind Cloudflare Access (mcp.ts, which re-checks the assertion).
//   The Access application is scoped to these two paths, so its cookie never reaches any other path here.
// - Discovery: the OAuth documents under /.well-known/ that Access does not answer on a path-scoped app (wellknown.ts).
// Anything else is 404 with the shell profile. Never log a token or a full URL: paths carry link and owner tokens.

import { isArtifactId } from "@kartka/proto/ids";
import { handleMcpPath, isMcpPath } from "../mcp.ts";
import { cleanMedia } from "../media/index.ts";
import { handleWellKnown, isWellKnownPath } from "../wellknown.ts";
import { handleDataJson } from "./data-json.ts";
import { API_CORS, API_PREFLIGHT, text, withHeaders } from "./http.ts";
import { serveAsset, serveShellPage, shellNotFound } from "./page.ts";
import { handleUp } from "./up.ts";
import { handleUpload } from "./upload.ts";
import { handleWs } from "./ws.ts";

const NO_STORE = { "Cache-Control": "no-store" } as const;
/** Every `/api` answer, errors and the preflight included, so the chat viewer can read the status (8). */
const API_HEADERS = { ...NO_STORE, ...API_CORS } as const;

/** `/api/<id>/files` */
function isApi(segs: string[]): boolean {
  return segs.length === 3 && segs[0] === "api" && segs[2] === "files";
}

/** `/<id>/<token>/` (or without the last slash): the shell page. The browser code reads both from the address. */
function isShellPage(segs: string[]): boolean {
  const n = segs.at(-1) === "" ? segs.length - 1 : segs.length;
  return n === 2 && isArtifactId(segs[0]) && /^[A-Za-z0-9_.-]{1,200}$/.test(segs[1] ?? "");
}

async function route(request: Request, env: Env, segs: string[], ctx: ExecutionContext): Promise<Response> {
  // /up/<token>: an agent's staged upload (9.8), cleaned of location and camera metadata before it is staged.
  if (segs.length === 2 && segs[0] === "up") return withHeaders(await handleUp(request, env, cleanMedia), NO_STORE);
  // /ws/<id>
  if (segs.length === 2 && segs[0] === "ws") return handleWs(request, env, segs[1] ?? "");
  if (isApi(segs)) {
    // The chat viewer's preflight: answered at once, with no token check and no DO (8).
    if (request.method === "OPTIONS") return withHeaders(new Response(null, { status: 204 }), { ...NO_STORE, ...API_PREFLIGHT });
    return withHeaders(await handleUpload(request, env, segs[1] ?? "", ctx), API_HEADERS);
  }
  // /<id>/<token>/data.json exactly
  if (segs.length === 3 && segs[2] === "data.json") {
    return withHeaders(await handleDataJson(request, env, segs[0] ?? "", segs[1] ?? ""), NO_STORE);
  }
  if (isShellPage(segs)) return serveShellPage(request, env);
  // `/` and the shell's own files (shell.js, shell.css ...): one segment only, whatever static/ holds.
  if (segs.length === 1) return serveAsset(request, env);
  return shellNotFound(request);
}

export async function handleShellHost(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const segs = url.pathname.split("/").slice(1);
  // Outside the catch below, as on the MCP host before Q93: an exception there reaches the runtime's error log (the
  // MCP SDK answers its own errors), while the people's routes must always answer with their headers.
  if (isMcpPath(segs)) return handleMcpPath(request, env, ctx, url.hostname);
  if (isWellKnownPath(segs)) return handleWellKnown(request, env, url.hostname);
  try {
    return await route(request, env, segs, ctx);
  } catch {
    // Even a bug answers with the code headers; the error itself may hold a URL, so it is not logged.
    return withHeaders(text(500, "Internal error"), isApi(segs) ? API_HEADERS : NO_STORE);
  }
}
