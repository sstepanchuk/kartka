// kartka-shell Worker (ARCHITECTURE 3.2, 8). Runs only for /ws/*, /api/*, /up/* and /*/*/data.json; everything else
// is a static asset. Checks the token's HMAC, then reaches the Artifact DO in kartka-core: RPC for data.json and uploads,
// one fresh upgrade request for the socket (contracts.ts FORWARD). A bad token never reaches (or creates) a DO.
// Never log a token or a full URL: data.json paths carry link and owner tokens.

import { cleanMedia } from "@kartka/core/media";
import { handleDataJson } from "./worker/data-json.ts";
import { API_CORS, API_PREFLIGHT, text, withHeaders } from "./worker/http.ts";
import { handleUp } from "./worker/up.ts";
import { handleUpload } from "./worker/upload.ts";
import { handleWs } from "./worker/ws.ts";

const NO_STORE = { "Cache-Control": "no-store" } as const;
/** Every `/api` answer, errors and the preflight included, so the chat viewer can read the status (8). */
const API_HEADERS = { ...NO_STORE, ...API_CORS } as const;

/** `/api/<id>/files` */
function isApi(segs: string[]): boolean {
  return segs.length === 3 && segs[0] === "api" && segs[2] === "files";
}

async function route(request: Request, env: Env, segs: string[], ctx: ExecutionContext | undefined): Promise<Response> {
  // /up/<token>: an agent's staged upload (9.8), cleaned of location and camera metadata before it is staged.
  if (segs.length === 2 && segs[0] === "up") return withHeaders(await handleUp(request, env, cleanMedia), NO_STORE);
  // /ws/<id>
  if (segs.length === 2 && segs[0] === "ws") return handleWs(request, env, segs[1] ?? "");
  if (isApi(segs)) {
    // The chat viewer's preflight: answered at once, with no token check and no DO (8).
    if (request.method === "OPTIONS") return withHeaders(new Response(null, { status: 204 }), { ...NO_STORE, ...API_PREFLIGHT });
    return withHeaders(await handleUpload(request, env, segs[1] ?? "", ctx), API_HEADERS);
  }
  // /<id>/<token>/data.json exactly (the run_worker_first glob also matches deeper paths)
  if (segs.length === 3 && segs[2] === "data.json") {
    return withHeaders(await handleDataJson(request, env, segs[0] ?? "", segs[1] ?? ""), NO_STORE);
  }
  return withHeaders(text(404, "Not found"));
}

export default {
  // `ctx` is optional only for unit tests that call fetch directly; the runtime always passes it.
  async fetch(request, env, ctx?: ExecutionContext): Promise<Response> {
    const segs = new URL(request.url).pathname.split("/").slice(1);
    try {
      return await route(request, env, segs, ctx);
    } catch {
      // Even a bug answers with the code headers; the error itself may hold a URL, so it is not logged.
      return withHeaders(text(500, "Internal error"), isApi(segs) ? API_HEADERS : NO_STORE);
    }
  },
} satisfies ExportedHandler<Env>;
