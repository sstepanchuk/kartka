// The chat card (ARCHITECTURE 7, 9.7): the one MCP Apps resource that shows every artifact, and the `_meta` that
// makes the card tools name it. The viewer HTML is built by scripts/build/build.ts and served from memory, so
// `resources/read` touches no DO (11).

import { AGENT_CDNS, FONT_CSS_ORIGIN, FONT_FILE_ORIGIN } from "@kartka/proto/html";
import { VIEWER_MIME, VIEWER_URI } from "@kartka/proto/viewer";
import type { McpServer } from "@modelcontextprotocol/server";
import VIEWER_HTML from "../generated/viewer.gen.ts";
import { HOST, ORIGIN } from "@kartka/site/hosts";

/**
 * On `kartka_publish` (it only creates) and `kartka_show`: model-only like every other tool, and naming the viewer so
 * the host mounts a card after each call. The host mounts one after every call of a tool that names the viewer, and
 * the model cannot stop it per call, so a card shows only on a create and on request (decision 117); `kartka_edit`
 * has the plain model-only meta. The second key is the legacy form; the P6 card had both.
 */
export const CARD_META = {
  ui: { visibility: ["model"], resourceUri: VIEWER_URI },
  "ui/resourceUri": VIEWER_URI,
} as const;

/** On `viewer_open`: only the card calls it (4.7). Visibility is no guarantee; the session gives nothing new. */
export const APP_ONLY = { ui: { visibility: ["app"] } } as const;

/**
 * The resource item's `_meta.ui` (9.7). connectDomains: the socket and uploads on the domain (CSP3 does not let an
 * `https:` source match a `wss:` URL, so both), and the page HTML on u.<domain>. resourceDomains: what the page in the
 * srcdoc frame may load by link too (10.1: CDNs, fonts, its own files and outside images through the proxy, which
 * lives on the content host since Q92). No `domain`
 * (Q68), no `frameDomains` (it narrows every window and only some organizations get it), no `permissions`.
 */
const VIEWER_RESOURCE_META = {
  ui: {
    csp: {
      connectDomains: [ORIGIN.shell, `wss://${HOST.shell}`, ORIGIN.content],
      resourceDomains: [...AGENT_CDNS, FONT_CSS_ORIGIN, FONT_FILE_ORIGIN, ORIGIN.content],
    },
    prefersBorder: true,
  },
} as const;

export function registerViewer(server: McpServer): void {
  server.registerResource(
    "kartka_viewer",
    VIEWER_URI,
    { title: "kartka viewer", mimeType: VIEWER_MIME, description: "Live kartka page card." },
    async () => ({
      contents: [{ uri: VIEWER_URI, mimeType: VIEWER_MIME, text: VIEWER_HTML, _meta: VIEWER_RESOURCE_META }],
    }),
  );
}
