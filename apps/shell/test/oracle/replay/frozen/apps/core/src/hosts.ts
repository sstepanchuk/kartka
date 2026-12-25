// FROZEN: apps/core/src/hosts.ts at r-2026-12-24-pill (2f5db8b63ab159ab26012f09711e9fe302fc5422), copied by apps/shell/test/oracle/replay/vendor.ts (import specifiers rewritten only). Do not edit.
// The two public hosts (ARCHITECTURE 2, decisions Q92-Q97) and the URLs built on them. Shared by the Worker and the
// browser code. The hosts come from kartka.config.json through scripts/configure.ts (docs/DEV.md 4), so no
// deployment's domain is written in the code.

import { isArtifactId, type ArtifactId, type FileId, type Revision } from "../../../packages/proto/src/ids.ts";
import { imageProxyUrl } from "../../../packages/proto/src/images.ts";
import { ALIASES, HOST } from "../../../../../../../../core/test/oracle/live-config.ts";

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

/** A person's link (or a follow URL, 4.11): `https://<domain>/<id>/<token>/`. Owner pages use `openUrl` (decision 118). */
export function shellUrl(id: ArtifactId, token: string): string {
  return `${ORIGIN.shell}/${id}/${token}/`;
}

/**
 * The owner's address of card `id` (4.4, decision 118): `/open/<id>`, or `/open/<id>?via=<A>` for card `id` opened
 * through card A. It holds no token: Access and the Worker map it to the member each time it loads.
 */
export function ownerAddress(id: ArtifactId, via?: ArtifactId): string {
  return `/open/${id}${via === undefined ? "" : `?via=${via}`}`;
}

/** Owner sign-in through Access: `https://<domain>/open/<id>` (or with `?via=<A>`). The shell page loads there (4.4). */
export function openUrl(id: ArtifactId, via?: ArtifactId): string {
  return `${ORIGIN.shell}${ownerAddress(id, via)}`;
}

/**
 * An owner address (decision 118): the path `/open/<id>` and at most one `via`, an artifact id other than `id`.
 * Other query parameters are ignored (a messenger may add its own); the shell always builds the canonical form.
 * Null for anything else, also for two `via` parameters, a bad id and `via` equal to `id`. The Worker and the shell
 * use this one parse.
 */
export function parseOwnerAddress(pathname: string, search: string): { id: ArtifactId; via?: ArtifactId } | null {
  const segs = pathname.split("/");
  const id = segs[2];
  if (segs.length !== 3 || segs[0] !== "" || segs[1] !== "open" || !isArtifactId(id)) return null;
  const vias = new URLSearchParams(search).getAll("via");
  if (vias.length === 0) return { id };
  const via = vias[0];
  if (vias.length !== 1 || !isArtifactId(via) || via === id) return null;
  return { id, via };
}

/**
 * The shell's own token request (decision 118): `GET /open/<id>[?via=<A>]` with this header and this value. A
 * custom header, not a path or an `Accept` value: no navigation, form, link or saved page can send it, a script on
 * another origin must pass a CORS preflight first, which the Worker never answers (Access answers none while its
 * application has no CORS settings: provision warns of any), and the path keeps its two segments
 * (the Access destination `/open/*`, the path of its cookie, `isMcpPath` and the `/open/<id>/x` 404 stay as they are).
 */
export const OWNER_TOKEN_HEADER = "Kartka-Request";
export const OWNER_TOKEN_VALUE = "owner-token";
/**
 * The share panel's link request (decision 120): `GET` or `POST /open/<id>` with OWNER_TOKEN_HEADER set to this
 * value. Access alone authenticates it (the member's session cookie, or the member's Access OAuth token): no owner
 * token lists, makes or revokes a link (owner.ts, and the DO's link methods).
 */
export const LINKS_REQUEST_VALUE = "links";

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
