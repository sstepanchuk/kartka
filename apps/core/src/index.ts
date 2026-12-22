// The one Worker's entry (ARCHITECTURE 3.1; decisions Q93, Q97): routes by Host, exact equality only.
// - The domain: the shell, its code routes, /mcp, /open/<id> and the OAuth documents (shell/router.ts).
// - u.<domain>: agent content and the image proxy under /img/ (content.ts). Every reply there carries a sandbox CSP;
//   no path there reaches the shell's static files, which only shell/page.ts asks ASSETS for.
// - Alias hosts of a moving deployment (kartka.config.json `aliases`): an `mcp` alias serves /mcp, /open/<id> and the
//   OAuth documents as the domain does; an `images` alias serves the old image host's path shape. URLs the server
//   builds always name the two hosts.
// Any other host is 404.

import { handleContentHost } from "./content.ts";
import { aliasRole, HOST } from "./hosts.ts";
import { handleMcpPath, isMcpPath } from "./mcp.ts";
import { handleShellHost } from "./shell/router.ts";
import { handleWellKnown, isWellKnownPath } from "./wellknown.ts";

export { ArtifactDO } from "./do/artifact.ts";
export { SpaceDO } from "./do/space.ts";

const NOT_FOUND_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/plain; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "none",
};

function notFound(request: Request): Response {
  return new Response(request.method === "HEAD" ? null : "Not found", { status: 404, headers: NOT_FOUND_HEADERS });
}

/** An `mcp` alias host: only what the old MCP host answered, plus the discovery documents for its own /mcp. */
function handleMcpAlias(request: Request, env: Env, ctx: ExecutionContext, host: string): Promise<Response> | Response {
  const segs = new URL(request.url).pathname.split("/").slice(1);
  if (isMcpPath(segs)) return handleMcpPath(request, env, ctx, host);
  if (isWellKnownPath(segs)) return handleWellKnown(request, env, host);
  return notFound(request);
}

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const host = new URL(request.url).hostname;
    if (host === HOST.shell) return handleShellHost(request, env, ctx);
    if (host === HOST.content) return handleContentHost(request, env, ctx);
    const role = aliasRole(host);
    if (role === "mcp") return handleMcpAlias(request, env, ctx, host);
    if (role === "images") return handleContentHost(request, env, ctx, true);
    return notFound(request);
  },
} satisfies ExportedHandler<Env>;
