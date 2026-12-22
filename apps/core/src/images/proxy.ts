// The image proxy (ARCHITECTURE 9.9 step 5, 10.1), like GitHub Camo: the browser asks only us, and we fetch the image
// from its site. A URL works only with its MAC (4.9), which only a version's image list gets, so the proxy cannot be
// pointed at a URL that no published code names. Images live only in the edge cache, never in R2: if the original
// goes away, the image breaks.
//
// It answers on the content host under /img/ (decision Q92), and on an `images` alias host in the old image host's
// path shape, without the prefix, so pages cached before the move keep their images. The MAC covers only the URL
// (sign.ts), never the host, so a URL signed for the old host verifies on the alias unchanged. Both shapes share
// one cache entry, keyed by the current URL.

import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { parseImageProxyPath } from "@kartka/proto/images";
import { imageKey } from "../env.ts";
import { imageUrl } from "../hosts.ts";
import { proxyableUrl } from "./rules.ts";
import { verifyImageMac } from "./sign.ts";
import { SNIFF_BYTES, sniffRaster } from "./sniff.ts";

/** Largest image served, checked on Content-Length and again while streaming. */
export const IMAGE_MAX_BYTES = FILE_MAX_BYTES;
/** One deadline over every hop and the body. */
export const IMAGE_TIMEOUT_MS = 10_000;
export const IMAGE_REDIRECTS_MAX = 3;
/** Edge lifetime of an image (30 days) and of a failure (10 minutes). */
export const IMAGE_TTL_S = 30 * 24 * 60 * 60;
export const IMAGE_ERROR_TTL_S = 10 * 60;

// Generic, so the site learns nothing about the page or the person.
const USER_AGENT = "Mozilla/5.0 (compatible; image-proxy)";
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** On every reply, errors included. No header of the site passes through. */
const SAFE_HEADERS: Readonly<Record<string, string>> = {
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "cross-origin",
  "Access-Control-Allow-Origin": "*",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "none",
};

// The Cache API may refuse to store a 4xx or 5xx (miniflare does), so a failure is stored as a 200 that carries its
// real status here and is turned back on the way out. The edge entry is never served without this Worker.
const ERROR_STATUS_HEADER = "X-Kartka-Status";

/** What the proxy uses from outside; tests swap the fetch and shorten the deadline. */
export type ProxyDeps = { fetch: (url: string, init: RequestInit) => Promise<Response>; timeoutMs: number };

/** Where the request came in: `/img/<mac>/<b64>` on the content host, or `/<mac>/<b64>` on an `images` alias. */
export type ProxyShape = "content" | "legacy";

export function handleImages(request: Request, env: Env, ctx: ExecutionContext, shape: ProxyShape): Promise<Response> {
  return serveImage(request, env, ctx, { fetch: (url, init) => fetch(url, init), timeoutMs: IMAGE_TIMEOUT_MS }, shape);
}

export async function serveImage(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  deps: ProxyDeps,
  shape: ProxyShape = "content",
): Promise<Response> {
  const head = request.method === "HEAD";
  if (request.method !== "GET" && !head) return text(405, "Method not allowed", { Allow: "GET, HEAD" });
  const { pathname, search } = new URL(request.url);
  // A query would make a second cache entry for the same image.
  const parsed = search === "" ? parseImageProxyPath(pathname, shape === "legacy") : null;
  // One spelling per URL, and the MAC before anything else: a guess costs nothing but this Worker.
  const valid = parsed !== null && canonical(parsed.url) === parsed.url;
  if (!valid || !(await verifyImageMac(imageKey(env), parsed.url, parsed.mac))) return text(404, "Not found");

  // The current URL of this image, whichever shape asked: one entry per image. The content host runs this Worker
  // first on every request, so the entry is never served without it.
  const key = imageUrl(parsed.mac, parsed.url);
  const hit = await caches.default.match(key);
  if (hit) return reply(fromCache(hit), head);

  const fresh = await fetchImage(parsed.url, deps);
  let entry: Response;
  let out: Response;
  if (fresh.ok) {
    const headers = {
      ...SAFE_HEADERS,
      "Content-Type": fresh.type,
      "Cache-Control": `public, max-age=${IMAGE_TTL_S}, immutable`,
    };
    const [body, copy] = fresh.body.tee();
    out = new Response(body, { headers });
    entry = new Response(copy, { headers });
  } else {
    const cache = `public, max-age=${IMAGE_ERROR_TTL_S}`;
    out = text(fresh.status, fresh.reason, { "Cache-Control": cache });
    entry = text(200, fresh.reason, { "Cache-Control": cache, [ERROR_STATUS_HEADER]: String(fresh.status) });
  }
  // A failed put (a body past the cap, the cache unavailable) only costs a later fetch.
  ctx.waitUntil(caches.default.put(key, entry).catch(() => {}));
  return reply(out, head);
}

function canonical(url: string): string | null {
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}

type Fetched =
  | { ok: true; type: string; body: ReadableStream<Uint8Array> }
  | { ok: false; status: 400 | 502 | 504; reason: string };

const fail = (status: 400 | 502 | 504, reason: string): Fetched => ({ ok: false, status, reason });
const failed = (signal: AbortSignal): Fetched =>
  signal.aborted ? fail(504, "The image site did not answer in time.") : fail(502, "The image site failed.");

async function fetchImage(start: string, deps: ProxyDeps): Promise<Fetched> {
  const signal = AbortSignal.timeout(deps.timeoutMs);
  let url = proxyableUrl(start);
  if (url === null) return fail(400, "This image host is not allowed.");
  for (let hops = 0; ; hops++) {
    let res: Response;
    try {
      // A Worker's fetch sends no cookies and no Referer; these are the only headers.
      res = await deps.fetch(url.href, {
        method: "GET",
        redirect: "manual",
        headers: { "User-Agent": USER_AGENT, Accept: "image/*" },
        signal,
      });
    } catch {
      return failed(signal);
    }
    if (REDIRECTS.has(res.status)) {
      await res.body?.cancel();
      if (hops >= IMAGE_REDIRECTS_MAX) return fail(502, "Too many redirects.");
      const location = res.headers.get("Location");
      let next: URL | null = null;
      try {
        next = location === null ? null : new URL(location, url);
      } catch {
        // stays null
      }
      if (next === null) return fail(502, "A redirect without a valid Location.");
      url = proxyableUrl(next.href);
      if (url === null) return fail(400, "A redirect to a host that is not allowed.");
      continue;
    }
    if (res.status !== 200 || res.body === null) {
      await res.body?.cancel();
      return fail(502, `The image site answered ${res.status}.`);
    }
    const length = Number(res.headers.get("Content-Length") ?? "0");
    if (length > IMAGE_MAX_BYTES) {
      await res.body.cancel();
      return fail(502, "The image is larger than 25 MB.");
    }
    return sniffed(res.body.getReader(), signal);
  }
}

/** Reads enough of the body to tell the format, then streams the rest through a byte counter. */
async function sniffed(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal): Promise<Fetched> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < SNIFF_BYTES) {
      const r = await reader.read();
      if (r.done) break;
      chunks.push(r.value);
      total += r.value.byteLength;
    }
  } catch {
    return failed(signal);
  }
  const first = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    first.set(c, at);
    at += c.byteLength;
  }
  const type = sniffRaster(first);
  if (type === null || total > IMAGE_MAX_BYTES) {
    await reader.cancel().catch(() => {});
    return fail(502, type === null ? "Not a JPEG, PNG, WebP, GIF, AVIF, BMP or ICO image." : "Larger than 25 MB.");
  }
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      if (total > 0) c.enqueue(first);
    },
    async pull(c) {
      try {
        const r = await reader.read();
        if (r.done) return c.close();
        total += r.value.byteLength;
        // Content-Length may be missing or wrong; the count is what holds.
        if (total > IMAGE_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return c.error(new Error("image larger than 25 MB"));
        }
        c.enqueue(r.value);
      } catch (e) {
        c.error(e);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return { ok: true, type, body };
}

function fromCache(hit: Response): Response {
  const status = Number(hit.headers.get(ERROR_STATUS_HEADER) ?? "200");
  const headers = new Headers(hit.headers);
  headers.delete(ERROR_STATUS_HEADER);
  // On a hit the zone's Browser Cache TTL may raise a lower max-age (seen live on 2026-12-22: a cached failure came
  // back with max-age=14400, so a broken image would stay broken for 4 hours). Our own lifetime always wins.
  headers.set("Cache-Control", status === 200 ? `public, max-age=${IMAGE_TTL_S}, immutable` : `public, max-age=${IMAGE_ERROR_TTL_S}`);
  return new Response(hit.body, { status, headers });
}

function reply(res: Response, head: boolean): Response {
  if (!head) return res;
  void res.body?.cancel();
  return new Response(null, { status: res.status, headers: res.headers });
}

function text(status: number, body: string, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { ...SAFE_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}
