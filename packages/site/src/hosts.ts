// The two public hosts (ARCHITECTURE 2, decisions Q92-Q97; decision 58: there are no aliases), shared by the Worker
// and the browser code. The hosts come from kartka.config.json through scripts/configure.ts (docs/DEV.md 4), which
// writes src/generated/hosts.gen.ts, so no deployment's domain is written in the code. The URLs built on them are
// address.ts.

import { HOST } from "./generated/hosts.gen.ts";

/**
 * `shell`: the domain. The shell for people with a link (static files, /ws, /api, /up, data.json), MCP for agents and
 * the owner's pages (/mcp and /open/<id>, behind Cloudflare Access). `content`: `u.<domain>`. Untrusted agent HTML and
 * files, read-only by content token, and the signed image proxy under /img/ (9.9). Agent HTML never shares an origin
 * with link tokens, local data or the owner's Access cookie (Q94).
 */
export { HOST };

export const ORIGIN = {
  shell: `https://${HOST.shell}`,
  content: `https://${HOST.content}`,
} as const;

/** The MCP endpoint, as a connector names it. */
export const MCP_URL = `${ORIGIN.shell}/mcp`;
