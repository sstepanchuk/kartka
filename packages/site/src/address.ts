// The addresses of this deployment (U5; ARCHITECTURE 4.1-4.5, 4.11; decision 118): one `Address` union of every URL
// on the two hosts of hosts.ts, `parseAddress` and `formatAddress`, and the views that the Worker and the browser code
// use: a person's link, the owner's address, the content host's URLs, the image proxy's, and the parse of a `ref`
// (7). The host-free grammar of each kind is proto (address.ts shellPath, content-url.ts contentPath, images.ts).

import {
  cardPath,
  cardPathOf,
  FOLLOW_SEP,
  isPathTokenShape,
  openPath,
  openPathOf,
  pagePath,
  pagePathOf,
  pathOf,
  shellPath,
  splitFollowToken,
  tokenShape,
  viaOf,
  type ShellPath,
} from "@kartka/proto/address";
import {
  contentFileUrlAt,
  contentPath,
  contentPathUrl,
  contentUrlAt,
  type ContentPath,
} from "@kartka/proto/content-url";
import { isArtifactId, type ArtifactId, type FileId, type Revision } from "@kartka/proto/ids";
import { imageProxyUrl, parseImageProxyPath } from "@kartka/proto/images";
import { slugOf } from "@kartka/proto/slug";
import { HOST, ORIGIN } from "./hosts.ts";

// ---------------------------------------------------------------------------------------------------------
// The model

/** The image proxy's URL of an outside image (4.9, 9.9): its MAC and the URL. */
export type ImagePath = { readonly kind: "image"; readonly mac: string; readonly url: string };

/**
 * Every URL of this deployment: a route of the shell host (proto ShellPath: the shell page, data.json and index.md
 * under a token, the owner's address, the socket, the uploads), a path of the content host (proto ContentPath) or
 * the image proxy. The kind names the host.
 */
export type Address = ShellPath | ContentPath | ImagePath;

/** An https URL on `host` with no user, password or port: the only form of this deployment's addresses. */
function on(url: URL, host: string): boolean {
  return url.protocol === "https:" && url.hostname === host && !url.username && !url.password && !url.port;
}

/**
 * The address a URL names, with its parts checked by its kind's grammar (proto shellPath, contentPath,
 * parseImageProxyPath); the fragment is not part of it, nor the query, but an owner address's `via`. Null for
 * anything else, also another host or scheme.
 */
export function parseAddress(text: string): Address | null {
  const url = urlOf(text);
  if (url === null) return null;
  const segs = url.pathname.split("/").slice(1);
  if (on(url, HOST.shell)) return shellPath(segs, url.search);
  if (!on(url, HOST.content)) return null;
  const img = parseImageProxyPath(url.pathname);
  return img === null ? contentPath(segs) : { kind: "image", ...img };
}

function urlOf(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

/** The canonical URL of an address: `parseAddress(formatAddress(a))` is `a`. */
export function formatAddress(a: Address): string {
  if (a.kind === "image") return imageProxyUrl(ORIGIN.content, a.mac, a.url);
  if (a.kind === "content" || a.kind === "file") return contentPathUrl(ORIGIN.content, a);
  return `${ORIGIN.shell}${pathOf(a)}`;
}

// ---------------------------------------------------------------------------------------------------------
// Views

/** A person's link (or a follow URL, 4.11): `https://<domain>/<id>/<token>/`. Owner pages use `openUrl` (decision 118). */
export function shellUrl(id: ArtifactId, token: string): string {
  return `${ORIGIN.shell}${pagePathOf(id, token)}`;
}

/**
 * The URL of card `to` for a viewer who holds `rootToken`, a link or owner token of card `from` (4.11, 9.10 step 11):
 * B's follow URL `/<to>/<from>~<rootToken>/`, or `from`'s own URL when `to` is `from`. Only validated ids and a
 * validated token may come in: the core text view prints the URL outside the untrusted fence.
 */
export function followUrl(to: ArtifactId, from: ArtifactId, rootToken: string): string {
  return to === from ? shellUrl(from, rootToken) : shellUrl(to, `${from}${FOLLOW_SEP}${rootToken}`);
}

/**
 * The owner's address of card `id` (4.4, decision 118): proto openPathOf, `/open/<id>`, or `/open/<id>?via=<A>` for
 * card `id` opened through card A. It holds no token: Access and the Worker map it to the member each time it loads.
 */
export { openPathOf as ownerAddress };

/**
 * The sign-in entry through Access: `https://<domain>/open/<id>` (or with `?via=<A>`). It answers a redirect to the
 * signed-in address (4.4, decision 128).
 */
export function openUrl(id: ArtifactId, via?: ArtifactId): string {
  return `${ORIGIN.shell}${openPathOf(id, via)}`;
}

/**
 * A signed-in person's address of card `id` (9.17, decision 128): `https://<domain>/<slug>-<id>`, the slug of `title`
 * (proto slug.ts; `/<id>` with none), and `/<place>` when given. `open_url` of the MCP tools.
 */
export function cardUrl(id: ArtifactId, title = "", place = ""): string {
  return `${ORIGIN.shell}${cardPathOf(id, slugOf(title), place)}`;
}

/**
 * An owner address (decision 118): the model's open route (proto openPath and viaOf) of an absolute pathname, as
 * `{ id, via? }`. The shell always builds the canonical form. The Worker and the shell use this one parse.
 */
export function parseOwnerAddress(pathname: string, search: string): { id: ArtifactId; via?: ArtifactId } | null {
  const [lead, ...segs] = pathname.split("/");
  const id = lead === "" ? openPath(segs)?.id : undefined;
  const via = id && viaOf(id, search);
  return !id || via === null ? null : via ? { id, via } : { id };
}

/**
 * Whether `url` is exactly a member's own address of `id` with no place and no `via`: the sign-in entry `openUrl(id)`,
 * or the canonical signed-in address with any slug (`cardUrl`).
 */
export function isOpenUrl(url: string, id: ArtifactId): boolean {
  if (url === openUrl(id)) return true;
  const u = urlOf(url);
  const card = u === null || !on(u, HOST.shell) || u.search !== "" ? null : cardPath(u.pathname.split("/").slice(1));
  return card?.id === id && card.place === "" && url === `${ORIGIN.shell}${cardPathOf(id, card.slug)}`;
}

/** An agent file of one publish on this deployment's content host: proto content-url.ts contentUrlAt. */
export function contentUrl(id: ArtifactId, contentToken: string, rev: Revision, path = ""): string {
  return contentUrlAt(ORIGIN.content, id, contentToken, rev, path);
}

/** A person's uploaded file on this deployment's content host: proto content-url.ts contentFileUrlAt. */
export function contentFileUrl(id: ArtifactId, contentToken: string, rev: Revision, fileId: FileId): string {
  return contentFileUrlAt(ORIGIN.content, id, contentToken, rev, fileId);
}

/** The proxy URL of an outside image (4.9, 9.9): `https://u.<domain>/img/<mac>/<base64url(url)>`. */
export function imageUrl(mac: string, url: string): string {
  return imageProxyUrl(ORIGIN.content, mac, url);
}

// ---------------------------------------------------------------------------------------------------------
// References (7: `ref` takes an artifact id or any of its URLs). Syntax only: tokens are not verified here.

export type Ref =
  /**
   * A bare artifact id; also an owner-token URL of before decision 118 (`/<id>/o…/`, or `/<id>/<A>~o…/` through card
   * A, with data.json or index.md too), whose token is never read (item B2: an owner token never stands in an address).
   */
  | { kind: "id"; id: ArtifactId }
  /** `https://<shell host>/<id>/<token>/`, `…/data.json` or `…/index.md`, with a link-shaped token. */
  | { kind: "link"; id: ArtifactId; token: string }
  /**
   * The same URLs with a follow token `<from>~<root>` and a link-shaped root (4.11 item 4): card `id` through card
   * `from`. `token` is the whole segment. MCP takes only the id from it, for the owner tools, and refuses it
   * everywhere else (4.5).
   */
  | { kind: "follow"; id: ArtifactId; from: ArtifactId; token: string; root: string }
  /** `https://<domain>/open/<id>`, or a signed-in address `https://<domain>/<slug>-<id>/<place>` (decision 128); a `via` is not part of the ref. */
  | { kind: "open"; id: ArtifactId };

/**
 * A `ref` (7): a view of the Address model. A bare id, or a shell-host URL (parseAddress's host rule) whose path,
 * less one trailing slash, is the model's owner address (openPath, a via left out) or card address (pagePath) with a
 * token of an address shape.
 */
export function parseRef(input: string): Ref | null {
  const text = input.trim();
  if (isArtifactId(text)) return { kind: "id", id: text };
  const url = urlOf(text);
  if (url === null || !on(url, HOST.shell)) return null;
  const segs = url.pathname.split("/").slice(1);
  // One trailing slash is allowed; empty segments elsewhere are not. The query is not part of a ref, a via neither.
  if (segs.length > 1 && segs.at(-1) === "") segs.pop();
  if (segs.includes("")) return null;
  const open = openPath(segs);
  if (open !== null) return open;
  const p = pagePath(segs);
  if (p === null) {
    const card = cardPath(segs);
    return card === null ? null : { kind: "open", id: card.id };
  }
  const { id, token } = p;
  const shape = tokenShape(token);
  if (!isPathTokenShape(shape)) return null;
  if (shape === "link") return { kind: "link", id, token };
  if (shape === "owner") return { kind: "id", id };
  const f = splitFollowToken(token);
  // A follow token never names its own path's card (4.11 item 4).
  if (f === null || f.from === id) return null;
  return f.rootKind === "owner" ? { kind: "id", id } : { kind: "follow", id, from: f.from, token, root: f.root };
}
