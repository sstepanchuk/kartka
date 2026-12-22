// images/proxy.ts and images/sniff.ts: the image proxy under /img/ on u.kartka (ARCHITECTURE 9.9 step 5, 10.1). The
// outside sites are a stubbed fetch, so every rule is seen hop by hop.
import { imageProxyUrl } from "@kartka/proto/images";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { ZONE } from "../src/generated/deploy.gen.ts";
import { ORIGIN } from "../src/hosts.ts";
import { IMAGE_MAX_BYTES, serveImage, type ProxyDeps } from "../src/images/proxy.ts";
import { imageMac } from "../src/images/sign.ts";
import { sniffRaster } from "../src/images/sniff.ts";

const bytes = (...parts: (string | number[])[]): Uint8Array => {
  const out: number[] = [];
  for (const p of parts) {
    if (typeof p === "string") for (const c of p) out.push(c.charCodeAt(0));
    else out.push(...p);
  }
  return new Uint8Array(out);
};
const zeros = (n: number): number[] => new Array<number>(n).fill(0);
const be32 = (n: number): number[] => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];

/** 1x1 PNG, 68 bytes, valid CRCs (the one in scripts/smoke/smoke.ts). */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);
const JPEG = bytes([0xff, 0xd8, 0xff, 0xe0], zeros(60));
const GIF = bytes("GIF89a", [1, 0, 1, 0, 0, 0, 0], zeros(30));
const WEBP = bytes("RIFF", [36, 0, 0, 0], "WEBPVP8 ", zeros(40));
const AVIF = bytes(be32(28), "ftyp", "avif", zeros(4), "mif1", "miaf", "MA1B", zeros(30));
const AVIF_COMPAT = bytes(be32(24), "ftyp", "mif1", zeros(4), "miaf", "avif", zeros(30));
const HEIC = bytes(be32(24), "ftyp", "heic", zeros(4), "mif1", "heic", zeros(30));
const BMP = bytes("BM", zeros(12), [40, 0, 0, 0], zeros(40));
const ICO = bytes([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0], zeros(40));
const SVG = bytes(`<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`);
const HTML = bytes("<!doctype html><html><body>hi</body></html>");

describe("sniffRaster", () => {
  it("names each raster format by its first bytes", () => {
    expect(sniffRaster(PNG)).toBe("image/png");
    expect(sniffRaster(JPEG)).toBe("image/jpeg");
    expect(sniffRaster(GIF)).toBe("image/gif");
    expect(sniffRaster(WEBP)).toBe("image/webp");
    expect(sniffRaster(AVIF)).toBe("image/avif");
    expect(sniffRaster(AVIF_COMPAT)).toBe("image/avif");
    expect(sniffRaster(BMP)).toBe("image/bmp");
    expect(sniffRaster(ICO)).toBe("image/x-icon");
  });

  it("refuses SVG, HTML, HEIC, text that starts like a bitmap, cursors and short heads", () => {
    for (const b of [
      SVG,
      HTML,
      HEIC,
      bytes("BMW is a car brand, not a bitmap at all"),
      bytes([0, 0, 2, 0, 1, 0], zeros(20)),
      bytes([0, 0, 1, 0, 0, 0], zeros(20)),
      bytes("RIFF", zeros(4), "WAVE"),
      bytes([0xff, 0xd8]),
      bytes("GIF8"),
      new Uint8Array(0),
    ]) {
      expect(sniffRaster(b)).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// The proxy against a stubbed web

type Call = { url: string; init: RequestInit };
type Route = (init: RequestInit) => Response | Promise<Response>;

let run = 0;
/** A fresh host per test: the edge cache is shared by the whole file. */
const host = (): string => `pics${++run}.test`;

function web(routes: Record<string, Route>, timeoutMs = 5_000) {
  const calls: Call[] = [];
  const deps: ProxyDeps = {
    timeoutMs,
    fetch: async (url, init) => {
      calls.push({ url, init });
      const route = routes[url];
      return route ? route(init) : new Response("no such page", { status: 404 });
    },
  };
  return { calls, deps };
}

const image = (body: Uint8Array, headers: Record<string, string> = {}): Route => () => new Response(body, { headers });
const redirect = (to: string, status = 302): Route => () => new Response(null, { status, headers: { Location: to } });

async function proxyUrl(url: string): Promise<string> {
  return imageProxyUrl(ORIGIN.content, await imageMac(env.K_IMAGE, url), url);
}

async function ask(deps: ProxyDeps, url: string, method = "GET"): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await serveImage(new Request(url, { method }), env, ctx, deps);
  // Let the cache put land before the next request.
  const body = method === "HEAD" ? null : new Uint8Array(await res.arrayBuffer());
  await waitOnExecutionContext(ctx);
  return new Response(body, { status: res.status, headers: res.headers });
}

const IMAGE_HEADERS = (type: string): [string, string][] =>
  [
    ["access-control-allow-origin", "*"],
    ["cache-control", "public, max-age=2592000, immutable"],
    ["content-security-policy", "default-src 'none'; sandbox"],
    ["content-type", type],
    ["cross-origin-resource-policy", "cross-origin"],
    ["referrer-policy", "no-referrer"],
    ["x-content-type-options", "nosniff"],
    ["x-robots-tag", "none"],
  ] as [string, string][];

const headerList = (res: Response): [string, string][] => [...res.headers].filter(([k]) => k !== "content-length").sort();

describe("the proxy: MAC and shape", () => {
  it("answers 404 without fetching for a bad MAC, another shape, a query or a non-canonical URL", async () => {
    const h = host();
    const url = `https://${h}/a.png`;
    const { calls, deps } = web({ [url]: image(PNG) });
    const good = await proxyUrl(url);
    const wrongMac = good.replace(/\/[A-Za-z0-9_-]{22}\//, `/${"A".repeat(22)}/`);
    const otherUrl = imageProxyUrl(ORIGIN.content, await imageMac(env.K_IMAGE, url), `https://${h}/b.png`);
    for (const u of [
      wrongMac,
      otherUrl,
      `${good}?v=2`,
      `${good}/x`,
      `${ORIGIN.content}/img`,
      `${ORIGIN.content}/img/`,
      `${ORIGIN.content}/img/favicon.ico`,
      // The old image host's shape is not a content-host path.
      `${ORIGIN.content}${new URL(good).pathname.slice("/img".length)}`,
      await proxyUrl(`HTTPS://${h.toUpperCase()}/a.png`),
      await proxyUrl(`https://${h}/a b.png`),
    ]) {
      const res = await ask(deps, u);
      expect(res.status, u).toBe(404);
      expect(res.headers.get("Cache-Control"), u).toBe("no-store");
      expect(res.headers.get("Content-Security-Policy"), u).toBe("default-src 'none'; sandbox");
    }
    expect(calls).toEqual([]);
  });

  it("answers other methods with 405", async () => {
    const { calls, deps } = web({});
    const res = await ask(deps, await proxyUrl(`https://${host()}/a.png`), "POST");
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
    expect(calls).toEqual([]);
  });

  it("is what /img/ on u.kartka routes to", async () => {
    const res = await exports.default.fetch(new Request(`${ORIGIN.content}/img/${"A".repeat(22)}/aHR0cHM6Ly9hYg`));
    await res.body?.cancel();
    expect(res.status).toBe(404);
    expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
  });
});

describe("the proxy: host rules (400)", () => {
  it("refuses a signed URL the rules do not allow, without fetching", async () => {
    const { calls, deps } = web({});
    for (const url of [
      "https://127.0.0.1/a.png",
      "https://[::1]/a.png",
      "https://localhost/a.png",
      "https://printer.local/a.png",
      "https://metadata.google.internal/a.png",
      `https://${host()}:8443/a.png`,
      `https://x.${ZONE}/a.png`,
      "https://intranet/a.png",
    ]) {
      const res = await ask(deps, await proxyUrl(url));
      expect(res.status, url).toBe(400);
      expect(res.headers.get("Cache-Control"), url).toBe("public, max-age=600");
    }
    expect(calls).toEqual([]);
  });
});

describe("the proxy: fetching", () => {
  it("serves a PNG with the sniffed type and its own headers only, asking with a bare request", async () => {
    const url = `https://${host()}/a.png`;
    const { calls, deps } = web({
      [url]: image(PNG, { "Content-Type": "text/html", "Set-Cookie": "a=b", "X-Site": "1", "Access-Control-Allow-Origin": "https://evil.test" }),
    });
    const res = await ask(deps, await proxyUrl(url));
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
    expect(headerList(res)).toEqual(IMAGE_HEADERS("image/png"));
    expect(calls).toHaveLength(1);
    const init = calls[0]!.init;
    expect(init.method).toBe("GET");
    expect(init.redirect).toBe("manual");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(init.headers).toEqual({ "User-Agent": "Mozilla/5.0 (compatible; image-proxy)", Accept: "image/*" });
  });

  it("serves GIF, AVIF, JPEG, WebP, BMP and ICO by their bytes, whatever the site says", async () => {
    for (const [body, type] of [
      [GIF, "image/gif"],
      [AVIF, "image/avif"],
      [JPEG, "image/jpeg"],
      [WEBP, "image/webp"],
      [BMP, "image/bmp"],
      [ICO, "image/x-icon"],
    ] as const) {
      const url = `https://${host()}/i`;
      const { deps } = web({ [url]: image(body, { "Content-Type": "image/png" }) });
      const res = await ask(deps, await proxyUrl(url));
      expect(res.status, type).toBe(200);
      expect(res.headers.get("Content-Type")).toBe(type);
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(body);
    }
  });

  it("serves an image whose first bytes come in small chunks", async () => {
    const url = `https://${host()}/slow.png`;
    const chunked: Route = () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < PNG.length; i += 5) c.enqueue(PNG.slice(i, i + 5));
            c.close();
          },
        }),
      );
    const { deps } = web({ [url]: chunked });
    const res = await ask(deps, await proxyUrl(url));
    expect(res.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
  });

  it("refuses SVG, HTML and HEIC bodies with 502", async () => {
    for (const body of [SVG, HTML, HEIC, new Uint8Array(0)]) {
      const url = `https://${host()}/x.png`;
      const { deps } = web({ [url]: image(body, { "Content-Type": "image/png" }) });
      const res = await ask(deps, await proxyUrl(url));
      expect(res.status).toBe(502);
      expect(res.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });

  it("answers 502 for anything but a 200", async () => {
    for (const status of [204, 206, 304, 403, 404, 500, 503]) {
      const url = `https://${host()}/x.png`;
      const { deps } = web({ [url]: () => new Response(status === 204 || status === 304 ? null : PNG, { status }) });
      const res = await ask(deps, await proxyUrl(url));
      expect(res.status, String(status)).toBe(502);
    }
  });

  it("answers 502 when the site fails, and 504 when it is too slow", async () => {
    const url = `https://${host()}/x.png`;
    const failing = web({ [url]: () => Promise.reject(new TypeError("connection refused")) });
    expect((await ask(failing.deps, await proxyUrl(url))).status).toBe(502);

    const slowUrl = `https://${host()}/x.png`;
    const hang: Route = (init) =>
      new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
    const slow = web({ [slowUrl]: hang }, 50);
    expect((await ask(slow.deps, await proxyUrl(slowUrl))).status).toBe(504);
  });
});

describe("the proxy: redirects", () => {
  it("follows up to 3, checking each, with relative Locations resolved", async () => {
    const h = host();
    const url = `https://${h}/0`;
    const { calls, deps } = web({
      [url]: redirect(`https://${h}/1`, 301),
      [`https://${h}/1`]: redirect("/2", 307),
      [`https://${h}/2`]: redirect(`https://other-${h}/3`, 308),
      [`https://other-${h}/3`]: image(PNG),
    });
    const res = await ask(deps, await proxyUrl(url));
    expect(res.status).toBe(200);
    expect(calls.map((c) => c.url)).toEqual([url, `https://${h}/1`, `https://${h}/2`, `https://other-${h}/3`]);
    // One deadline over all hops.
    expect(new Set(calls.map((c) => c.init.signal)).size).toBe(1);
  });

  it("refuses a 4th redirect with 502", async () => {
    const h = host();
    const { calls, deps } = web({
      [`https://${h}/0`]: redirect(`https://${h}/1`),
      [`https://${h}/1`]: redirect(`https://${h}/2`),
      [`https://${h}/2`]: redirect(`https://${h}/3`),
      [`https://${h}/3`]: redirect(`https://${h}/4`),
      [`https://${h}/4`]: image(PNG),
    });
    expect((await ask(deps, await proxyUrl(`https://${h}/0`))).status).toBe(502);
    expect(calls).toHaveLength(4);
  });

  it("refuses a redirect to a host the rules do not allow with 400, without following it", async () => {
    for (const to of ["http://plain.test/a.png", "https://127.0.0.1/a.png", "https://localhost/", `https://u.${ZONE}/x`, "https://[::1]/"]) {
      const h = host();
      const { calls, deps } = web({ [`https://${h}/0`]: redirect(to) });
      const res = await ask(deps, await proxyUrl(`https://${h}/0`));
      expect(res.status, to).toBe(400);
      expect(calls, to).toHaveLength(1);
    }
  });

  it("answers 502 for a redirect without a usable Location", async () => {
    const h = host();
    const { deps } = web({ [`https://${h}/0`]: () => new Response(null, { status: 302 }) });
    expect((await ask(deps, await proxyUrl(`https://${h}/0`))).status).toBe(502);
  });
});

describe("the proxy: size", () => {
  it("refuses a Content-Length over 25 MB at once", async () => {
    const url = `https://${host()}/big.png`;
    let pulled = 0;
    const big: Route = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            pulled++;
            c.enqueue(PNG);
          },
        }),
        { headers: { "Content-Length": String(IMAGE_MAX_BYTES + 1) } },
      );
    const { deps } = web({ [url]: big });
    const res = await ask(deps, await proxyUrl(url));
    expect(res.status).toBe(502);
    expect(await res.text()).toContain("25 MB");
    expect(pulled).toBeLessThanOrEqual(1);
  });

  it("cuts a body that grows past 25 MB while streaming, and does not cache it", async () => {
    const url = `https://${host()}/grows.png`;
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const grows: Route = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.enqueue(sent === 0 ? PNG : chunk);
            sent += sent === 0 ? PNG.length : chunk.length;
            if (sent > IMAGE_MAX_BYTES + 2 * chunk.length) c.close();
          },
        }),
      );
    const { calls, deps } = web({ [url]: grows });
    const ctx = createExecutionContext();
    const res = await serveImage(new Request(await proxyUrl(url)), env, ctx, deps);
    expect(res.status).toBe(200);
    await expect(res.arrayBuffer()).rejects.toThrow();
    await waitOnExecutionContext(ctx);
    expect(await caches.default.match(new URL(await proxyUrl(url)).href)).toBeUndefined();
    // So the next request fetches again.
    sent = 0;
    const ctx2 = createExecutionContext();
    const again = await serveImage(new Request(await proxyUrl(url)), env, ctx2, deps);
    await expect(again.arrayBuffer()).rejects.toThrow();
    await waitOnExecutionContext(ctx2);
    expect(calls).toHaveLength(2);
  });
});

describe("the proxy: edge cache", () => {
  it("serves the second request from the cache, without fetching", async () => {
    const url = `https://${host()}/c.png`;
    const { calls, deps } = web({ [url]: image(PNG) });
    const p = await proxyUrl(url);
    const first = await ask(deps, p);
    const second = await ask(deps, p);
    expect(calls).toHaveLength(1);
    expect(second.status).toBe(200);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(PNG);
    // The cache may add its own (Age, CF-Cache-Status); ours are all there.
    expect(headerList(first)).toEqual(IMAGE_HEADERS("image/png"));
    for (const [k, v] of IMAGE_HEADERS("image/png")) expect(second.headers.get(k), k).toBe(v);
  });

  it("caches a failure for 10 minutes with its own status, but never a bad MAC", async () => {
    const url = `https://${host()}/e.png`;
    const { calls, deps } = web({ [url]: image(SVG) });
    const p = await proxyUrl(url);
    expect((await ask(deps, p)).status).toBe(502);
    const again = await ask(deps, p);
    expect(again.status).toBe(502);
    expect(again.headers.get("Cache-Control")).toBe("public, max-age=600");
    expect(again.headers.get("X-Kartka-Status")).toBeNull();
    expect(calls).toHaveLength(1);

    // The zone's Browser Cache TTL may rewrite Cache-Control on a hit; the reply still carries ours.
    const key = new URL(p).href;
    await caches.default.put(
      key,
      new Response("x", { headers: { "Cache-Control": "public, max-age=14400", "X-Kartka-Status": "502" } }),
    );
    const rewritten = await ask(deps, p);
    expect(rewritten.status).toBe(502);
    expect(rewritten.headers.get("Cache-Control")).toBe("public, max-age=600");
    expect(calls).toHaveLength(1);

    const bad = p.replace(/\/[A-Za-z0-9_-]{22}\//, `/${"B".repeat(22)}/`);
    await ask(deps, bad);
    expect(await caches.default.match(bad)).toBeUndefined();
  });

  it("answers HEAD with the headers and no body, and still fills the cache", async () => {
    const url = `https://${host()}/h.png`;
    const { calls, deps } = web({ [url]: image(PNG) });
    const p = await proxyUrl(url);
    const head = await ask(deps, p, "HEAD");
    expect(head.status).toBe(200);
    expect(head.headers.get("Content-Type")).toBe("image/png");
    expect(await head.text()).toBe("");
    const get = await ask(deps, p);
    expect(new Uint8Array(await get.arrayBuffer())).toEqual(PNG);
    const headAgain = await ask(deps, p, "HEAD");
    expect(await headAgain.text()).toBe("");
    expect(calls).toHaveLength(1);
  });
});

// The viewer's resourceDomains lists the images origin, and MCP Apps hosts feed resourceDomains into script-src,
// style-src and font-src too (ARCHITECTURE 10.1). That stays harmless only while the proxy never answers with a
// script, style or font type, and always with nosniff.
describe("every answer is an image type or plain text, with nosniff", () => {
  const ALLOWED = /^(?:image\/(?:jpeg|png|gif|webp|avif|bmp|x-icon)|text\/plain; charset=utf-8)$/;

  it("holds for images, refusals, errors, bad MACs, other methods and cache hits", async () => {
    const answers: Response[] = [];
    for (const body of [PNG, JPEG, GIF, WEBP, AVIF, BMP, ICO, SVG, HTML, HEIC]) {
      const url = `https://${host()}/i.js`;
      const { deps } = web({ [url]: image(body, { "Content-Type": "text/javascript" }) });
      const p = await proxyUrl(url);
      answers.push(await ask(deps, p), await ask(deps, p), await ask(deps, p, "HEAD"));
    }
    const missing = `https://${host()}/gone.css`;
    const { deps } = web({});
    answers.push(await ask(deps, await proxyUrl(missing)));
    answers.push(await ask(deps, `${ORIGIN.content}/img/${"A".repeat(22)}/aHR0cHM6Ly94LnRlc3QveC5qcw`));
    answers.push(await ask(deps, await proxyUrl(missing), "POST"));
    for (const res of answers) {
      expect(res.headers.get("Content-Type")).toMatch(ALLOWED);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
  });
});
