// The content host (u.kartka): agent HTML and files, read-only by content token (ARCHITECTURE 3.1, 3.4, 4.3, 8,
// 10.1).
//
// No Durable Object is touched here. The token is checked by HMAC alone, and the publish revision is part of the
// URL (contracts/r2-keys.ts), so the R2 key follows from the path without asking anyone for the current
// version. A rev never changes after commit, which makes every key immutable and lets the Cache API keep each
// response until it ages out; the cache key never contains the token. The token is signed for the rev in its URL
// (4.3), so a token handed out after a republish cannot open the replaced rev, even where the edge still caches it.
//
// HTML and CSS of a version also get its outside image URLs pointed at the proxy (9.9 steps 2-4): the version's
// `_img.json` is read and signed on each R2 read, and the cache key carries the image key id, so a rotated K_IMAGE
// re-signs on the next serve. The proxy itself answers under /img/ on this host (Q92, images/proxy.ts).
//
// Every reply of this host, errors and a thrown bug included, carries a sandbox CSP and nosniff: agent HTML its own
// policy, everything else FILES_CSP or the proxy's. Nothing here can reach the shell's static files (index.ts).

import { escapeAttr, insertAtHead } from "@kartka/proto/html";
import type { ArtifactId, FileId, Revision } from "@kartka/proto/ids";
import { contentPath } from "@kartka/proto/content-url";
import { IMAGE_MAP_ATTR, IMAGE_PROXY_PREFIX, type ImageMap } from "@kartka/proto/images";
import { ASSET_PATH_MAX, ASSET_PATH_RE } from "@kartka/proto/files";
import {
  assetContentType,
  assetKey,
  assetPrefix,
  DEFAULT_ASSET_TYPE,
  fileKey,
  type AssetPath,
} from "../../contracts/r2-keys.ts";
import RT_SOURCE, { RT_VERSION } from "../../generated/rt.gen.ts";
import { HOST, ORIGIN } from "@kartka/site/hosts";
import { imageUrl } from "@kartka/site/address";
import { IMAGE_LIST_NAME, parseImageList } from "../../images/extract.ts";
import { handleImages } from "../../images/proxy.ts";
import { rewriteCss, rewriteHtml, type SignedImages } from "../../images/rewrite.ts";
import { imageKeyId, imageMac } from "../../images/sign.ts";
import { verifyContentToken } from "../../tokens/mac.ts";
import { nowSec } from "../../lib/time.ts";
import type { ContentDeps } from "../../deps.ts";
import { AGENT_HTML_CSP, CONTENT, CONTENT_ERROR, FILES_CSP, PERMISSIONS_POLICY } from "../../edge/headers.ts";

/**
 * Puts rt.js inline as the first thing in <head>, so the same HTML works by link and in chat (3.4) and runs
 * before any page script. Only the leading prolog and the <html>/<head> start tags are scanned, so a "<head>"
 * in a comment, string or body text is never taken for the real one. With no <head> tag the script goes where
 * the parser would open the implied head. The build already escaped "</script" inside the source. A version with
 * outside images gives rt their map on its own tag (9.9 step 6); without one the tag is a bare `<script>`.
 */
export function injectRuntime(html: string, map: ImageMap | null = null): string {
  const attr = map === null || map.u.length === 0 ? "" : ` ${IMAGE_MAP_ATTR}="${escapeAttr(JSON.stringify(map))}"`;
  return insertAtHead(html, `<script${attr}>${RT_SOURCE}</script>`);
}

// ---------------------------------------------------------------------------------------------------------
// Header profiles (ARCHITECTURE 10.1; the policies: edge/headers.ts).

/** Agent files and uploads shown in place; everything else downloads if navigated to. SVG is active content. */
export function isInlineType(type: string): boolean {
  const mime = type.split(";", 1)[0]!.trim().toLowerCase();
  if (mime === "image/svg+xml") return false;
  return mime.startsWith("image/") || mime.startsWith("video/") || mime.startsWith("audio/");
}

// RFC 8187 ext-value: encodeURIComponent leaves ' ( ) * unescaped, and attr-char does not allow them.
function rfc8187(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

// ---------------------------------------------------------------------------------------------------------
// URL grammar (U5: proto content-url.ts contentPath; contracts/r2-keys.ts; ARCHITECTURE 4.3)

type Target =
  { kind: "asset"; id: ArtifactId; rev: Revision; path: AssetPath } | { kind: "file"; id: ArtifactId; fileId: FileId };

/** `rev` is what the token must be signed for; for an upload it only names the token's rev, not the file's. */
type Parsed = { token: string; rev: Revision; target: Target };

/**
 * The model's content path (proto contentPath: `/<id>/<ct>/<rev>/<path>` or `/<id>/<ct>/<rev>/_f/<fileId>`) with an
 * agent file's path checked against the asset path grammar. The pathname is taken as the URL parser left it (dot
 * segments already resolved) and never percent-decoded: a valid path has no `%`, so an encoded `/`, `.` or `\` cannot
 * reach a key.
 */
export function parseContentPath(pathname: string): Parsed | null {
  const p = pathname.startsWith("/") ? contentPath(pathname.slice(1).split("/")) : null;
  if (p === null) return null;
  if (p.kind === "file") return { token: p.ct, rev: p.rev, target: { kind: "file", id: p.id, fileId: p.fileId } };
  if (p.path.length > ASSET_PATH_MAX || !ASSET_PATH_RE.test(p.path)) return null;
  return { token: p.ct, rev: p.rev, target: { kind: "asset", id: p.id, rev: p.rev, path: p.path } };
}

function r2Key(t: Target): string {
  return t.kind === "asset" ? assetKey(t.id, t.rev, t.path) : fileKey(t.id, t.fileId);
}

function isHtml(t: Target): boolean {
  return t.kind === "asset" && assetContentType(t.path).startsWith("text/html");
}

function isCss(t: Target): boolean {
  return t.kind === "asset" && assetContentType(t.path).startsWith("text/css");
}

/**
 * Cache API key of a target: (id, rev, path) plus the rt version for injected HTML, never the token. HTML and CSS
 * also carry `img` (imageVariant), because their image URLs are signed with K_IMAGE and name the proxy. Uploads
 * are keyed by file id alone (never reused, and not versioned), so every rev's URL shares one entry. The key
 * lives on u.kartka's own host, and every request there runs this Worker first, so `/__cache/...` is never served
 * from the cache directly.
 */
export function cacheKey(t: Target, img: string): string {
  const base = `https://${HOST.content}/__cache/${t.id}/`;
  if (t.kind === "file") return `${base}_f/${t.fileId}`;
  const query = isHtml(t) ? `?rt=${RT_VERSION}&img=${img}` : isCss(t) ? `?img=${img}` : "";
  return `${base}${t.rev}/${t.path}${query}`;
}

/**
 * Names the proxy URL form that rewritten HTML and CSS hold. It changed when the proxy moved onto this host under
 * /img/ (Q92): an entry or ETag from before names the old image host, which the agent policy no longer allows, so
 * the tag keeps such an entry from ever being served or revalidated. Change it whenever imageUrl's output changes.
 */
const IMAGE_URL_FORM = "u1";

/** The `img` part of cache keys and ETags: the image key id (a rotated K_IMAGE re-signs) and IMAGE_URL_FORM. */
export async function imageVariant(key: string): Promise<string> {
  return `${await imageKeyId(key)}-${IMAGE_URL_FORM}`;
}

/** A version's image list, signed: the map rewrite.ts uses, and the one rt gets. Empty without a list. */
type VersionImages = { signed: SignedImages; map: ImageMap | null };

const NO_IMAGES: VersionImages = { signed: new Map(), map: null };

async function versionImages(bucket: R2Bucket, key: string, id: ArtifactId, rev: Revision): Promise<VersionImages> {
  const obj = await bucket.get(`${assetPrefix(id, rev)}${IMAGE_LIST_NAME}`);
  // A version published before image lists, or one that names no outside image.
  if (obj === null) return NO_IMAGES;
  const urls = parseImageList(await obj.text()) ?? [];
  if (urls.length === 0) return NO_IMAGES;
  const macs = await Promise.all(urls.map((u) => imageMac(key, u)));
  const signed = new Map(urls.map((u, i) => [u, imageUrl(macs[i]!, u)]));
  return { signed, map: { o: ORIGIN.content, u: urls.map((u, i) => [u, macs[i]!] as const) } };
}

// ---------------------------------------------------------------------------------------------------------
// Handler

/**
 * Edge lifetime of a cache entry. Keys are immutable, but nothing deletes an entry when its rev is replaced or the
 * artifact is purged (Cache API deletes reach only one data center), so this bounds how long removed content can
 * still be served there. Only to holders of a token for that rev: tokens minted after a republish are for the new
 * rev. A purge, unlike a republish, leaves old tokens of the current rev valid, and this hour bounds that too.
 * One hour costs at most one R2 read per file per data center per hour.
 */
const EDGE_TTL_S = 60 * 60;
/** Carries an upload's name inside its cache entry (URI-encoded, so it is a valid header value). */
const NAME_HEADER = "X-Kartka-Name";
/** Request headers the cache may answer from: 304 on a matching ETag, 206 on a range, 416 on one past the end. */
const CONDITIONAL_HEADERS = ["If-None-Match", "Range"] as const;

/** What a response is made of, whether it came from the cache or from R2. */
type Stored = {
  status: 200 | 206 | 304 | 416;
  body: ReadableStream | string | null;
  /** Served type: from the path for agent files, from R2 metadata for uploads. */
  type: string;
  etag: string | null;
  length: string | null;
  range: string | null;
  /** Upload name, for the download file name. */
  name: string | null;
};

/** The content host (index.ts): the image proxy under /img/, agent content everywhere else. */
export async function handleContentHost(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: ContentDeps,
): Promise<Response> {
  const head = request.method === "HEAD";
  try {
    const { pathname } = new URL(request.url);
    if (pathname === IMAGE_PROXY_PREFIX || pathname.startsWith(`${IMAGE_PROXY_PREFIX}/`)) {
      return await handleImages(request, env, ctx, deps.keys.image);
    }
    return await handleContent(request, deps);
  } catch {
    // A bug still answers with the files policy; the error may hold a URL with a token, so it is not logged.
    return new Response(head ? null : "Internal error", { status: 500, headers: CONTENT_ERROR });
  }
}

/** Agent files and uploads by content token: the bucket, the cache and the keys only, so no DO can be reached. */
export async function handleContent(request: Request, deps: ContentDeps): Promise<Response> {
  const head = request.method === "HEAD";
  if (request.method !== "GET" && !head) {
    return new Response(null, { status: 405, headers: { ...CONTENT_ERROR, Allow: "GET, HEAD" } });
  }
  const parsed = parseContentPath(new URL(request.url).pathname);
  if (!parsed) return notFound(head);
  const { token, rev, target } = parsed;
  const now = nowSec(deps.now());
  const claims = await verifyContentToken(deps.keys.content, target.id, rev, token, now);
  if (!claims) return notFound(head);

  const img = isHtml(target) || isCss(target) ? await imageVariant(deps.keys.image) : "";
  const stored = (await fromCache(target, img, request, deps)) ?? (await fromR2(target, img, request, deps));
  if (!stored) return notFound(head);
  return respond(target, stored, claims.exp - now, head);
}

async function fromCache(target: Target, img: string, request: Request, deps: ContentDeps): Promise<Stored | null> {
  const headers = new Headers();
  for (const h of CONDITIONAL_HEADERS) {
    const v = request.headers.get(h);
    if (v !== null) headers.set(h, v);
  }
  const hit = await deps.cache.match(new Request(cacheKey(target, img), { headers }));
  if (!hit) return null;
  const status = hit.status === 206 || hit.status === 304 || hit.status === 416 ? hit.status : 200;
  const name = hit.headers.get(NAME_HEADER);
  return {
    status,
    body: hit.body,
    type:
      target.kind === "asset" ? assetContentType(target.path) : (hit.headers.get("Content-Type") ?? DEFAULT_ASSET_TYPE),
    etag: hit.headers.get("ETag"),
    length: hit.headers.get("Content-Length"),
    range: hit.headers.get("Content-Range"),
    name: name === null ? null : safeDecode(name),
  };
}

async function fromR2(target: Target, img: string, request: Request, deps: ContentDeps): Promise<Stored | null> {
  const html = isHtml(target);
  const css = isCss(target);
  // The list is read beside the file, not after it: one more Class B read per miss, no added wait.
  const [obj, images] = await Promise.all([
    deps.bucket.get(r2Key(target)),
    target.kind === "asset" && (html || css)
      ? versionImages(deps.bucket, deps.keys.image, target.id, target.rev)
      : NO_IMAGES,
  ]);
  if (!obj) return null;
  // Agent files take their type from the path, never from what was stored (ARCHITECTURE 9.8 step 1).
  const type =
    target.kind === "asset" ? assetContentType(target.path) : (obj.httpMetadata?.contentType ?? DEFAULT_ASSET_TYPE);
  const name = target.kind === "file" ? (obj.customMetadata?.name ?? null) : null;

  let body: ReadableStream | string;
  let etag: string;
  let length: string;
  let toCache: ReadableStream | string;
  if (html) {
    const page = await obj.text();
    // HTMLRewriter runs only when there is something to point at the proxy; rt goes in after it, untouched.
    const rewritten =
      images.signed.size === 0
        ? page
        : await rewriteHtml(new Response(page, { headers: { "Content-Type": type } }), images.signed).text();
    body = toCache = injectRuntime(rewritten, images.map);
    // The same R2 object gives different bytes under another runtime or another image key.
    etag = `"${obj.etag}.${RT_VERSION}.${img}"`;
    length = String(new TextEncoder().encode(body).byteLength);
  } else if (css && images.signed.size > 0) {
    body = toCache = rewriteCss(await obj.text(), images.signed);
    etag = `"${obj.etag}.${img}"`;
    length = String(new TextEncoder().encode(body).byteLength);
  } else if (css) {
    [body, toCache] = obj.body.tee();
    etag = `"${obj.etag}.${img}"`;
    length = String(obj.size);
  } else {
    [body, toCache] = obj.body.tee();
    etag = `"${obj.etag}"`;
    length = String(obj.size);
  }

  const entry = new Headers({
    "Content-Type": type,
    "Content-Length": length,
    ETag: etag,
    "Cache-Control": `public, max-age=${EDGE_TTL_S}`,
  });
  if (name !== null) entry.set(NAME_HEADER, encodeURIComponent(name));
  // A failed put (too large, cache unavailable) only costs a later R2 read.
  deps.defer(deps.cache.put(cacheKey(target, img), new Response(toCache, { headers: entry })).catch(() => {}));

  if (etagMatches(request.headers.get("If-None-Match"), etag)) {
    if (typeof body !== "string") await body.cancel();
    return { status: 304, body: null, type, etag, length: null, range: null, name };
  }
  // A range on a miss gets the whole file (allowed by RFC 9110); later requests get 206 from the cache.
  return { status: 200, body, type, etag, length, range: null, name };
}

/** The answer of a stored file; `ttl`: the seconds its token has left. */
function respond(target: Target, s: Stored, ttl: number, head: boolean): Response {
  if (s.status === 416) return unsatisfiable(s);
  const headers = new Headers(CONTENT);
  headers.set("Content-Type", s.type);
  if (isHtml(target)) {
    headers.set("Content-Security-Policy", AGENT_HTML_CSP);
    headers.set("Permissions-Policy", PERMISSIONS_POLICY);
  } else {
    headers.set("Content-Security-Policy", FILES_CSP);
    headers.set("Cross-Origin-Resource-Policy", "cross-origin");
    if (!isInlineType(s.type)) headers.set("Content-Disposition", disposition(target, s.name));
  }
  // Immutable for the browser, but only while the token in this URL is alive (4.3: revocation lags at most
  // one token lifetime). `private`: the URL holds a token, so no shared cache may keep it.
  headers.set("Cache-Control", `private, max-age=${Math.max(0, ttl)}, immutable`);
  if (s.etag !== null) headers.set("ETag", s.etag);
  if (s.range !== null) headers.set("Content-Range", s.range);
  if (s.length !== null && s.status !== 304) headers.set("Content-Length", s.length);
  if ((head || s.status === 304) && s.body !== null && typeof s.body !== "string") void s.body.cancel();
  return new Response(head || s.status === 304 ? null : s.body, { status: s.status, headers });
}

/**
 * A range past the end of a cached file (item B23): 416 with the file's size in `Content-Range`, as the cache gives
 * it (RFC 9110 15.5.17), in the error profile, so no browser keeps it as the file. A miss sends the whole file.
 */
function unsatisfiable(s: Stored): Response {
  if (s.body !== null && typeof s.body !== "string") void s.body.cancel();
  const headers = new Headers(CONTENT_ERROR);
  if (s.range !== null) headers.set("Content-Range", s.range);
  return new Response(null, { status: 416, headers });
}

function disposition(target: Target, name: string | null): string {
  if (target.kind === "asset") {
    // Path segments are [A-Za-z0-9._-], safe inside quotes.
    return `attachment; filename="${target.path.slice(target.path.lastIndexOf("/") + 1)}"`;
  }
  return name ? `attachment; filename*=UTF-8''${rfc8187(name)}` : "attachment";
}

function etagMatches(header: string | null, etag: string): boolean {
  if (header === null) return false;
  if (header.trim() === "*") return true;
  // Weak comparison (RFC 9110 13.1.2): W/ prefixes are ignored.
  const strip = (t: string): string => t.trim().replace(/^W\//, "");
  return header.split(",").some((t) => strip(t) === strip(etag));
}

function safeDecode(v: string): string | null {
  try {
    return decodeURIComponent(v);
  } catch {
    return null;
  }
}

// Same answer for every failure (bad shape, bad or expired token, another artifact's or another rev's token,
// missing object), so u.kartka says nothing about which ids, revs or files exist.
function notFound(head: boolean): Response {
  return new Response(head ? null : "Not found", { status: 404, headers: CONTENT_ERROR });
}
