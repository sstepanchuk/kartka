// The four public hosts (ARCHITECTURE 2) and the URLs built on them. Shared by kartka-core and kartka-shell.
// The hosts come from kartka.config.json through scripts/configure.ts (docs/DEV.md 4), so no deployment's
// domain is written in the code.

import type { ArtifactId, FileId, Revision } from "@kartka/proto/ids";
import { HOST } from "./generated/deploy.gen.ts";

/**
 * `shell`: the shell for people with a link, static assets plus /ws, /api, data.json (kartka-shell). `mcp`: MCP and
 * owner sign-in, behind Cloudflare Access (kartka-core). `content`: untrusted agent HTML and files, read-only by
 * content token (kartka-core). `images`: the signed image proxy for images from other sites (kartka-core, 9.9).
 */
export { HOST };

export const ORIGIN = {
  shell: `https://${HOST.shell}`,
  mcp: `https://${HOST.mcp}`,
  content: `https://${HOST.content}`,
  images: `https://${HOST.images}`,
} as const;

/** Person's link or owner's browser link: `https://<shell host>/<id>/<token>/`. */
export function shellUrl(id: ArtifactId, token: string): string {
  return `${ORIGIN.shell}/${id}/${token}/`;
}

/** Owner sign-in through Access, which redirects to `shellUrl` with an owner token (4.4). */
export function openUrl(id: ArtifactId): string {
  return `${ORIGIN.mcp}/open/${id}`;
}

/**
 * An agent file of one publish on u.kartka (contracts.ts "Content in R2"); `path` is relative, without a leading
 * slash. With the default empty path this is the frame's base URL, so relative URLs in the page keep the rev.
 */
export function contentUrl(id: ArtifactId, contentToken: string, rev: Revision, path = ""): string {
  return `${ORIGIN.content}/${id}/${contentToken}/${rev}/${path}`;
}

/**
 * A person's uploaded file on u.kartka. Uploads are not versioned, but the content token is bound to a rev, so the
 * URL names the rev the token was minted for: the current one when the URL is made.
 */
export function contentFileUrl(id: ArtifactId, contentToken: string, rev: Revision, fileId: FileId): string {
  return contentUrl(id, contentToken, rev, `_f/${fileId}`);
}
