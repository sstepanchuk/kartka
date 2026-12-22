// kartka-core entry: routes by Host (ARCHITECTURE 3.1). The shell host is served by kartka-shell, which reaches the
// Durable Objects through script_name bindings, so it never arrives here.

import { handleContent } from "./content.ts";
import { HOST } from "./hosts.ts";
import { handleImages } from "./images/proxy.ts";
import { handleMcpHost } from "./mcp.ts";

export { ArtifactDO } from "./do/artifact.ts";
export { SpaceDO } from "./do/space.ts";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const host = new URL(request.url).hostname;
    if (host === HOST.mcp) return handleMcpHost(request, env, ctx);
    if (host === HOST.content) return handleContent(request, env);
    if (host === HOST.images) return handleImages(request, env, ctx);
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
