// The owner route `/open/<id>` on the shell host (and an mcp alias host), behind Access like /mcp (ARCHITECTURE 4.4,
// 8). GET never changes state: /open mints a short owner token and stores nothing. The redirect always goes to the
// shell host, so an old open_url on an alias lands on the current shell.

import { isArtifactId } from "@kartka/proto/ids";
import type { MemberCaller } from "./contracts.ts";
import { shellUrl } from "./hosts.ts";
import type { McpDeps } from "./mcp/deps.ts";
import { mintOwnerToken } from "./tokens.ts";

const BASE_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "none",
  "X-Content-Type-Options": "nosniff",
} as const;

export function notFound(): Response {
  return new Response("Not found", { status: 404, headers: { ...BASE_HEADERS, "Content-Type": "text/plain" } });
}

/**
 * `GET /open/<id>`: a member (author or editor) gets a 12-hour owner token and is sent to the shell. Anyone
 * else gets 404, which does not reveal that the artifact exists. One DO request.
 */
export async function handleOpen(id: string, me: MemberCaller, deps: McpDeps): Promise<Response> {
  if (!isArtifactId(id)) return notFound();
  const member = await deps.artifact(id).getMemberByEmail(me.email);
  if (!member) return notFound();
  const { token } = await mintOwnerToken(deps.keys.link, id, member.mid, Math.floor(deps.now() / 1000));
  return new Response(null, { status: 302, headers: { ...BASE_HEADERS, Location: shellUrl(id, token) } });
}
