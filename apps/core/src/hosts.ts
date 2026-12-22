// The two public hosts (ARCHITECTURE 2, decisions Q92-Q97) and the URLs built on them. Shared by the Worker and the
// browser code. The hosts come from kartka.config.json through scripts/configure.ts (docs/DEV.md 4), so no
// deployment's domain is written in the code.

import type { ArtifactId, FileId, Revision } from "@kartka/proto/ids";
import { imageProxyUrl } from "@kartka/proto/images";
import { ALIASES, HOST } from "./generated/deploy.gen.ts";

/**
 * `shell`: the domain. The shell for people with a link (static files, /ws, /api, /up, data.json), MCP for agents and
 * owner sign-in (/mcp and /open/<id>, behind Cloudflare Access). `content`: `u.<domain>`. Untrusted agent HTML and
 * files, read-only by content token, and the signed image proxy under /img/ (9.9). Agent HTML never shares an origin
 * with link tokens, local data or the owner's Access cookie (Q94).
 */
export { HOST };

export const ORIGIN = {
  shell: `https://${HOST.shell}`,
  content: `https://${HOST.content}`,
} as const;

/** What a temporary alias host serves (Q97): `mcp` as the old MCP host did, `images` as the old image host did. */
export type AliasRole = "mcp" | "images";

let aliases: Readonly<Record<string, AliasRole>> = ALIASES;

/**
 * Test hook: route as if kartka.config.json listed these aliases (the example config lists none). `null` restores
 * the configured table. Every alias check reads the table through the two functions below.
 */
export function setAliasesForTests(table: Readonly<Record<string, AliasRole>> | null): void {
  aliases = table ?? ALIASES;
}

/** The role of an alias host, or null for any other host (the two hosts included). */
export function aliasRole(host: string): AliasRole | null {
  return Object.hasOwn(aliases, host) ? (aliases[host] ?? null) : null;
}

/** Every alias host. */
export function aliasHosts(): string[] {
  return Object.keys(aliases);
}

/** The MCP endpoint, as a connector names it. */
export const MCP_URL = `${ORIGIN.shell}/mcp`;

/** Person's link or owner's browser link: `https://<domain>/<id>/<token>/`. */
export function shellUrl(id: ArtifactId, token: string): string {
  return `${ORIGIN.shell}/${id}/${token}/`;
}

/** Owner sign-in through Access, which redirects to `shellUrl` with an owner token (4.4). */
export function openUrl(id: ArtifactId): string {
  return `${ORIGIN.shell}/open/${id}`;
}

/**
 * Whether `url` is an owner sign-in address for `id`: the current one, or `/open/<id>` on an mcp alias host, which
 * chat history and old cards still hold.
 */
export function isOpenUrl(url: string, id: ArtifactId): boolean {
  if (url === openUrl(id)) return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && aliasRole(u.hostname) === "mcp" && u.port === "" && u.pathname === `/open/${id}` && u.search === "";
}

/**
 * An agent file of one publish on the content host (contracts.ts "Content in R2"); `path` is relative, without a
 * leading slash. With the default empty path this is the frame's base URL, so relative URLs in the page keep the rev.
 */
export function contentUrl(id: ArtifactId, contentToken: string, rev: Revision, path = ""): string {
  return `${ORIGIN.content}/${id}/${contentToken}/${rev}/${path}`;
}

/**
 * A person's uploaded file on the content host. Uploads are not versioned, but the content token is bound to a rev,
 * so the URL names the rev the token was minted for: the current one when the URL is made.
 */
export function contentFileUrl(id: ArtifactId, contentToken: string, rev: Revision, fileId: FileId): string {
  return contentUrl(id, contentToken, rev, `_f/${fileId}`);
}

/** The proxy URL of an outside image (4.9, 9.9): `https://u.<domain>/img/<mac>/<base64url(url)>`. */
export function imageUrl(mac: string, url: string): string {
  return imageProxyUrl(ORIGIN.content, mac, url);
}
