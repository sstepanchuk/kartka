import { newArtifactId, newFileId, newRevision, type ArtifactId, type FileId, type Revision } from "@kartka/proto/ids";
import { listDurableObjectIds } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { chatSrcdoc } from "@kartka/proto/html";
import { describe, expect, it } from "vitest";
import {
  cacheKey,
  handleContent,
  imageVariant,
  injectRuntime,
  isInlineType,
  parseContentPath,
} from "../../../src/routes/content/serve.ts";
import { AGENT_HTML_CSP, FILES_CSP } from "../../../src/edge/headers.ts";
import { assetContentType, assetKey, assetPrefix, fileKey } from "../../../src/contracts/r2-keys.ts";
import RT_SOURCE, { RT_VERSION } from "../../../src/generated/rt.gen.ts";
import { contentFileUrl, contentUrl } from "@kartka/site/address";
import { ORIGIN } from "@kartka/site/hosts";
import { IMAGE_MAP_ATTR, imageProxyUrl, parseImageMap } from "@kartka/proto/images";
import { IMAGE_LIST_NAME } from "../../../src/images/extract.ts";
import { imageMac } from "../../../src/images/sign.ts";
import { mintContentToken } from "../../../src/tokens/mac.ts";
import { nowSec } from "../../../src/lib/time.ts";
import { tokenKeys } from "../../../src/env.ts";

const TAG = `<script>${RT_SOURCE}</script>`;
/** The image key id under the test K_IMAGE: part of every HTML and CSS cache key and ETag. */
const IMG = await imageVariant(env.K_IMAGE);

/** Splits the result at the injected tag, so a case reads as "what comes before" and "what comes after". */
function around(html: string): [string, string] {
  const out = injectRuntime(html);
  const at = out.indexOf(TAG);
  expect(at).toBeGreaterThanOrEqual(0);
  expect(out.indexOf(TAG, at + 1)).toBe(-1);
  return [out.slice(0, at), out.slice(at + TAG.length)];
}

// lol-html tokenizes comments and doctypes like a browser, so a script it reports as an element is a real one.
async function scriptElements(html: string): Promise<string[]> {
  const seen: string[] = [];
  let current = "";
  await new HTMLRewriter()
    .on("script", {
      element() {
        current = "";
      },
      text(t) {
        current += t.text;
        if (t.lastInTextNode) seen.push(current);
      },
    })
    .transform(new Response(html))
    .text();
  return seen;
}

describe("injectRuntime", () => {
  it("goes right after a plain <head>", () => {
    const html = "<!doctype html><html><head><title>t</title></head><body>x</body></html>";
    expect(around(html)).toEqual(["<!doctype html><html><head>", "<title>t</title></head><body>x</body></html>"]);
  });

  it("goes after <head> with attributes, even a quoted '>'", () => {
    const html = `<!DOCTYPE html><HTML lang="uk"><HEAD data-x="a>b"><meta charset="utf-8">`;
    expect(around(html)).toEqual([`<!DOCTYPE html><HTML lang="uk"><HEAD data-x="a>b">`, `<meta charset="utf-8">`]);
  });

  it("goes after the doctype when there is no <head> and no <html>", () => {
    const html = "<!doctype html><title>t</title><body>x</body>";
    expect(around(html)).toEqual(["<!doctype html>", "<title>t</title><body>x</body>"]);
  });

  it("goes after <html> when there is no <head>", () => {
    const html = "<!doctype html>\n<html lang=en>\n<body>x</body></html>";
    expect(around(html)).toEqual(["<!doctype html>\n<html lang=en>\n", "<body>x</body></html>"]);
  });

  it("goes first in a bare fragment", () => {
    expect(around("<p>hi</p>")).toEqual(["", "<p>hi</p>"]);
    expect(around("")).toEqual(["", ""]);
  });

  it("stays after a BOM, whitespace and comments before the doctype", () => {
    const html = "\uFEFF\n  <!-- a --><!----><!-->\n<?xml version=1?><!doctype html><head>";
    const [before, after] = around(html);
    expect(before).toBe(html);
    expect(after).toBe("");
  });

  it("skips a BOM only at the very start: a later one is text and opens <body>, so the tags go before it", () => {
    expect(around("<!doctype html>\uFEFF<html><head><title>t</title>")).toEqual([
      "<!doctype html>",
      "\uFEFF<html><head><title>t</title>",
    ]);
    expect(around("<!doctype html><html>\uFEFF<head>")).toEqual(["<!doctype html><html>", "\uFEFF<head>"]);
  });

  it("ignores a <head> inside a comment before the real one", () => {
    const html = "<!-- old: <head><title>x</title></head> --><!doctype html><html><head><title>t</title>";
    expect(around(html)).toEqual([
      "<!-- old: <head><title>x</title></head> --><!doctype html><html><head>",
      "<title>t</title>",
    ]);
  });

  it("ignores a <head> inside a comment when the page has no head", () => {
    const html = "<!doctype html><!-- see <head> --><body>x</body>";
    expect(around(html)).toEqual(["<!doctype html><!-- see <head> -->", "<body>x</body>"]);
  });

  it("does not take <header> for <head>", () => {
    const html = "<!doctype html><header>top</header><p>x</p>";
    expect(around(html)).toEqual(["<!doctype html>", "<header>top</header><p>x</p>"]);
  });

  it("does not take a later <head> in body text or a script for the real one", () => {
    const html = `<!doctype html><body><script>const s = "<head>";</script></body>`;
    expect(around(html)).toEqual(["<!doctype html>", `<body><script>const s = "<head>";</script></body>`]);
  });

  it("puts the runtime before every page script", () => {
    const [, after] = around("<!doctype html><html><head><script>kartka.x()</script>");
    expect(after).toBe("<script>kartka.x()</script>");
  });

  it("leaves the doctype first, so the page stays in standards mode", () => {
    for (const html of [
      "<!doctype html><title>t</title>",
      "<!DOCTYPE html>\n<body>x</body>",
      "<!--c--><!doctype html><p>x</p>",
    ]) {
      expect(injectRuntime(html).replace(/^(\s|<!--[\s\S]*?-->)*/, "")).toMatch(/^<!doctype html>/i);
    }
  });

  // The tokenizer opens a quoted value only right after "="; a quote in a name or an unquoted value is a plain
  // character, and the tag ends at the first ">". Otherwise a page could run a script before the runtime.
  it("ends <html> and <head> where the tokenizer does, with quotes in names and unquoted values", async () => {
    const cases: [string, string][] = [
      [`<!doctype html><html a=b"c>`, `<script>x</script><head x=">`],
      [`<!doctype html><html a"b=c'd>`, `<script>x</script><head x='>`],
      [`<!doctype html><html "x>`, `<script>x</script>`],
      [`<!doctype html><html><head a=b'c>`, `<script>x</script><b x='>`],
      [`<!doctype html><html a="b"c=d>`, `<script>x</script>`],
      [`<!doctype html><html a=/ b>`, `<script>x</script>`],
    ];
    for (const [before, after] of cases) {
      expect(around(before + after)).toEqual([before, after]);
      expect((await scriptElements(injectRuntime(before + after)))[0]).toBe(RT_SOURCE);
    }
  });

  it("never lets a page script come before the runtime, for any short attribute text (lol-html as the oracle)", async () => {
    const alphabet = [`a`, `=`, `"`, `'`, `/`, `>`, ` `];
    const texts = [""];
    for (let len = 1; len <= 4; len++) {
      for (const t of texts.filter((x) => x.length === len - 1)) for (const c of alphabet) texts.push(t + c);
    }
    for (const t of texts) {
      for (const html of [
        `<!doctype html><html ${t}><script>x</script><head y=">"><script>y</script>`,
        `<!doctype html><html><head ${t}><script>x</script><b y="'>"><script>y</script>`,
      ]) {
        const seen = await scriptElements(injectRuntime(html));
        // A tag left open by a quote runs to the end of the file: nothing runs at all, the runtime included.
        if (seen.length > 0) expect([t, seen[0]]).toEqual([t, RT_SOURCE]);
      }
    }
  });

  it("puts the chat policy <meta> and <base> before any script, the same way (chatSrcdoc)", async () => {
    const origins = { content: ORIGIN.content, shell: ORIGIN.shell };
    for (const html of [`<!doctype html><html a=b"c><script>x</script><head x=">`, PAGE]) {
      const order: string[] = [];
      await new HTMLRewriter()
        .on("meta, base, script", { element: (e) => void order.push(e.tagName) })
        .transform(new Response(chatSrcdoc(injectRuntime(html), `${ORIGIN.content}/x/`, origins)))
        .text();
      expect(order.slice(0, 3)).toEqual(["meta", "base", "script"]);
    }
  });

  it("yields a runtime script the parser sees as an element, not comment text", async () => {
    const cases = [
      "<!-- <head> --><!doctype html><html><head><title>t</title></head></html>",
      "<!doctype html><title>t</title><body>x</body>",
      "<!doctype html><!-- <head> --><header>h</header>",
    ];
    for (const html of cases) {
      expect(await scriptElements(injectRuntime(html))).toEqual([RT_SOURCE]);
    }
  });
});

// ---------------------------------------------------------------------------------------------------------
// u.kartka handler

const CONTENT = ORIGIN.content;

/** The 10.1 agent HTML CSP, written out here independently of routes/content/serve.ts so a drift there fails this test. */
const HTML_CSP_10_1 =
  "sandbox allow-scripts allow-forms; default-src 'none'; " +
  `script-src 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com ${ORIGIN.content}; ` +
  `style-src 'unsafe-inline' https://fonts.googleapis.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com ${ORIGIN.content}; ` +
  `font-src https://fonts.gstatic.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://unpkg.com ${ORIGIN.content} data:; ` +
  `img-src ${ORIGIN.content} data: blob:; media-src ${ORIGIN.content} data: blob:; ` +
  `connect-src ${ORIGIN.content}; frame-src 'none'; base-uri 'none'; form-action 'none'; ` +
  `frame-ancestors ${ORIGIN.shell}`;

// Cyrillic title on purpose: serving and runtime injection must keep the page's UTF-8 intact.
const PAGE = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><title>Хліб</title><script>kartka.go()</script></head><body>ok</body></html>`;

type Seeded = { id: ArtifactId; rev: Revision; ct: string; exp: number };

async function seed(files: Record<string, { body: string | Uint8Array; storedType?: string }>): Promise<Seeded> {
  const id = newArtifactId();
  const rev = newRevision(1);
  for (const [path, f] of Object.entries(files)) {
    await env.BUCKET.put(assetKey(id, rev, path), f.body, {
      httpMetadata: { contentType: f.storedType ?? assetContentType(path) },
      customMetadata: { sha256: "0".repeat(64) },
    });
  }
  const { token, exp } = await mintContentToken(env.K_CONTENT, id, rev);
  return { id, rev, ct: token, exp };
}

async function seedUpload(
  id: ArtifactId,
  body: string | Uint8Array,
  type: string | undefined,
  name: string,
): Promise<FileId> {
  const fileId = newFileId();
  await env.BUCKET.put(fileKey(id, fileId), body, {
    ...(type === undefined ? {} : { httpMetadata: { contentType: type } }),
    customMetadata: { name },
  });
  return fileId;
}

function get(url: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(url, init));
}

/** Status, body and every header, so two failures can be compared whole. */
async function snapshot(res: Response): Promise<{ status: number; body: string; headers: [string, string][] }> {
  return { status: res.status, body: await res.text(), headers: [...res.headers].sort() };
}

/** Body as text without the runtime's warning about decoding a binary type. */
async function bodyText(res: Response): Promise<string> {
  return new TextDecoder().decode(await res.arrayBuffer());
}

/** Polls until the background cache put lands (it runs in waitUntil after the response). */
async function untilCached(key: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const hit = await caches.default.match(key);
    if (hit) {
      await hit.body?.cancel();
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never cached: ${key}`);
}

function assetTarget(s: Seeded, path: string) {
  return { kind: "asset", id: s.id, rev: s.rev, path } as const;
}

describe("u.kartka grammar", () => {
  it("serves every accepted form", async () => {
    const s = await seed({ "index.html": { body: PAGE }, "img/a.b-c_d.png": { body: new Uint8Array([1, 2, 3]) } });
    const fileId = await seedUpload(s.id, new Uint8Array([9]), "image/webp", "photo.webp");
    for (const path of [`${s.rev}/index.html`, `${s.rev}/img/a.b-c_d.png`, `${s.rev}/_f/${fileId}`]) {
      const res = await get(`${CONTENT}/${s.id}/${s.ct}/${path}`);
      expect(res.status, path).toBe(200);
      await res.body?.cancel();
    }
    // A query string is ignored, so cache-busting suffixes in agent HTML still resolve.
    const q = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html?v=2`);
    expect(q.status).toBe(200);
    await q.body?.cancel();
  });

  it("answers every rejected form with the identical 404", async () => {
    const s = await seed({ "index.html": { body: PAGE }, "a.txt": { body: "a" } });
    const other = await seed({ "secret.txt": { body: "secret" } });
    const fileId = await seedUpload(s.id, "x", "text/plain; charset=utf-8", "x.txt");
    const expired = (await mintContentToken(env.K_CONTENT, s.id, s.rev, nowSec() - 2 * 24 * 3600)).token;
    const otherRev = newRevision(2);
    const otherRevCt = (await mintContentToken(env.K_CONTENT, s.id, otherRev)).token;
    const base = `${CONTENT}/${s.id}`;
    const urls = [
      `${base}/1.AAAAAAAAAAAAAAAAAAAAAA/${s.rev}/index.html`, // forged mac
      `${base}/${other.ct}/${s.rev}/index.html`, // another artifact's token
      `${base}/${expired}/${s.rev}/index.html`, // expired token
      `${base}/${otherRevCt}/${s.rev}/index.html`, // a token for another rev of the same artifact
      `${base}/${otherRevCt}/${s.rev}/_f/${fileId}`,
      `${base}/${s.ct}${s.ct}/${s.rev}/index.html`,
      `${base}//${s.rev}/index.html`,
      `${base}/${s.ct}/v1-SHOUTING/index.html`, // bad rev
      `${base}/${s.ct}/v01-abcdefgh/index.html`,
      `${base}/${s.ct}/${newRevision(1)}/index.html`, // well-formed rev that does not exist
      `${base}/${s.ct}/index.html`, // no rev
      `${base}/${s.ct}/${s.rev}/`, // empty path
      `${base}/${s.ct}/${s.rev}`,
      `${base}/${s.ct}/${s.rev}/missing.html`,
      `${base}/${s.ct}/${s.rev}/a//a.txt`,
      `${base}/${s.ct}/${s.rev}/_hidden.txt`,
      `${base}/${s.ct}/${s.rev}/a%2etxt`,
      `${base}/${s.ct}/${s.rev}/${"x".repeat(257)}`,
      `${base}/${s.ct}/${s.rev}/_f/${fileId.toUpperCase()}`, // bad file id
      `${base}/${s.ct}/${s.rev}/_f/${fileId}/extra`,
      `${base}/${s.ct}/${s.rev}/_f/${newFileId()}`, // missing upload
      `${base}/${s.ct}/${s.rev}/_f/`,
      `${base}/${s.ct}/_f/${fileId}`, // an upload without the token's rev
      `${base}/${s.ct}/v1-SHOUTING/_f/${fileId}`,
      `${CONTENT}/${s.id.toUpperCase()}/${s.ct}/${s.rev}/index.html`,
      `${CONTENT}/${s.id}x/${s.ct}/${s.rev}/index.html`,
      `${CONTENT}/`,
      `${CONTENT}/__cache/${s.id}/${s.rev}/index.html?rt=${RT_VERSION}`, // the cache key is not a route
    ];
    const reference = await snapshot(await get(urls[0]!));
    expect(reference.status).toBe(404);
    expect(reference.body).toBe("Not found");
    for (const url of urls.slice(1)) {
      expect(await snapshot(await get(url)), url).toEqual(reference);
    }
  });

  it("never leaves the artifact on traversal attempts, plain or encoded", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const victim = await seed({ "secret.txt": { body: "TOP SECRET" } });
    const base = `${CONTENT}/${s.id}/${s.ct}/${s.rev}`;
    const attempts = [
      `${base}/../../../${victim.id}/${victim.ct}/${victim.rev}/secret.txt`.replace(victim.ct, s.ct),
      `${base}/%2e%2e/%2e%2e/%2e%2e/${victim.id}/${s.ct}/${victim.rev}/secret.txt`,
      `${base}/..%2f..%2f..%2f${victim.id}%2f${s.ct}%2f${victim.rev}%2fsecret.txt`,
      `${base}/..%5c..%5c${victim.rev}%5csecret.txt`,
      `${base}/..\\..\\..\\${victim.id}\\${s.ct}\\${victim.rev}\\secret.txt`,
      `${base}/%252e%252e/secret.txt`,
      `${base}/.%2e/${victim.rev}/secret.txt`,
      `${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/..%2f..%2f..%2fa%2f${victim.id}%2f${victim.rev}%2fsecret.txt`,
    ];
    for (const url of attempts) {
      const res = await get(url);
      const body = await res.text();
      expect(body, url).not.toContain("TOP SECRET");
      expect(res.status, url).toBe(404);
    }
    // Dot segments inside one artifact resolve like a browser would, and stay inside it.
    const inside = await get(`${base}/x/../index.html`);
    expect(inside.status).toBe(200);
    await inside.body?.cancel();
  });

  it("answers other methods with 405 and the error headers", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    for (const method of ["POST", "PUT", "DELETE", "PATCH", "OPTIONS"]) {
      const res = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`, { method });
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("GET, HEAD");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("X-Robots-Tag")).toBe("none");
      await res.body?.cancel();
    }
  });

  it("checks the token by HMAC alone and never touches a Durable Object", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    // The handler gets the bucket, the cache, the keys, the clock and defer (ContentDeps), no binding of a DO.
    const deferred: Promise<unknown>[] = [];
    const deps = {
      bucket: env.BUCKET,
      cache: caches.default,
      keys: tokenKeys(env),
      now: () => Date.now(),
      defer: (w: Promise<unknown>) => void deferred.push(w),
    };
    for (const url of [
      `${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`,
      `${CONTENT}/${s.id}/1.AAAAAAAAAAAAAAAAAAAAAA/${s.rev}/index.html`,
      `${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${newFileId()}`,
    ]) {
      const res = await handleContent(new Request(url), deps);
      await res.body?.cancel();
    }
    await Promise.all(deferred);
    expect(await listDurableObjectIds(env.ARTIFACT)).toEqual([]);
    expect(await listDurableObjectIds(env.SPACE)).toEqual([]);
  });

  it("dates the token and the browser's max-age by deps.now, and keeps the miss's cache put through deps.defer", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const exp = Number(s.ct.split(".")[0]);
    const url = `${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`;
    const deferred: Promise<unknown>[] = [];
    const at = (sec: number) => ({
      bucket: env.BUCKET,
      cache: caches.default,
      keys: tokenKeys(env),
      now: () => sec * 1000,
      defer: (w: Promise<unknown>) => void deferred.push(w),
    });
    const live = await handleContent(new Request(url), at(exp - 100));
    expect(live.status).toBe(200);
    expect(live.headers.get("Cache-Control")).toBe("private, max-age=100, immutable");
    await live.body?.cancel();
    expect(deferred).toHaveLength(1);
    await Promise.all(deferred);
    const ended = await handleContent(new Request(url), at(exp));
    expect(ended.status).toBe(404);
    await ended.body?.cancel();
  });
});

describe("u.kartka CORS for the chat viewer (8, 9.7)", () => {
  // The card's origin: a new hash per mount (P6), so nothing may depend on it.
  const CARD = "https://0123456789abcdef0123456789abcdef.claudemcpcontent.com";
  const corsOf = (res: Response) => ({
    origin: res.headers.get("Access-Control-Allow-Origin"),
    credentials: res.headers.get("Access-Control-Allow-Credentials"),
    vary: res.headers.get("Vary"),
    cookie: res.headers.get("Set-Cookie"),
  });
  const open = { origin: "*", credentials: null, vary: null, cookie: null };

  it("a 200 HTML answer and a 404 both allow any origin, never with credentials", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    // What the viewer sends: a plain GET (no custom headers, credentials omitted), so no preflight.
    const ok = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`, { headers: { Origin: CARD } });
    expect(ok.status).toBe(200);
    expect(corsOf(ok)).toEqual(open);
    expect(await ok.text()).toBe(injectRuntime(PAGE));
    // The same answer from the cache.
    await untilCached(cacheKey(assetTarget(s, "index.html"), IMG));
    const hit = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`, { headers: { Origin: CARD } });
    expect(hit.status).toBe(200);
    expect(corsOf(hit)).toEqual(open);
    await hit.body?.cancel();
    for (const url of [
      `${CONTENT}/${s.id}/1.AAAAAAAAAAAAAAAAAAAAAA/${s.rev}/index.html`,
      `${CONTENT}/${s.id}/${s.ct}/${s.rev}/missing.html`,
    ]) {
      const nf = await get(url, { headers: { Origin: CARD } });
      expect(nf.status, url).toBe(404);
      expect(corsOf(nf), url).toEqual(open);
      await nf.body?.cancel();
    }
  });

  it("OPTIONS stays 405: u.kartka answers no preflight, and the viewer never needs one", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const res = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`, {
      method: "OPTIONS",
      headers: { Origin: CARD, "Access-Control-Request-Method": "GET" },
    });
    expect(res.status).toBe(405);
    expect(res.headers.get("Allow")).toBe("GET, HEAD");
    expect(res.headers.get("Access-Control-Allow-Methods")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Headers")).toBeNull();
    expect(res.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    await res.body?.cancel();
  });
});

describe("u.kartka agent HTML", () => {
  it("injects the runtime once, as the first element of the head", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const res = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`);
    const body = await res.text();
    expect(body).toBe(injectRuntime(PAGE));
    expect(body.startsWith(`<!doctype html><html lang="uk"><head>${TAG}<meta charset="utf-8">`)).toBe(true);
    expect(await scriptElements(body)).toEqual([RT_SOURCE, "kartka.go()"]);
  });

  it("sends the 10.1 agent HTML profile byte for byte", async () => {
    // Stored with a wrong type: the served type comes from the path.
    const s = await seed({ "index.html": { body: PAGE, storedType: "text/plain" } });
    // The Worker reads the clock somewhere between these two reads, so max-age lies in [exp - after, exp - before]
    // ([expected - 1, expected] when the request crosses one second boundary); one read after it flaked by a second.
    const before = nowSec();
    const res = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`);
    const after = nowSec();
    await res.body?.cancel();
    expect(res.status).toBe(200);
    const h = res.headers;
    expect(h.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(h.get("Content-Security-Policy")).toBe(HTML_CSP_10_1);
    expect(AGENT_HTML_CSP).toBe(HTML_CSP_10_1);
    expect(h.get("X-Content-Type-Options")).toBe("nosniff");
    expect(h.get("Referrer-Policy")).toBe("no-referrer");
    expect(h.get("X-Robots-Tag")).toBe("none");
    expect(h.get("Access-Control-Allow-Origin")).toBe("*");
    expect(h.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=()");
    expect(h.get("Content-Disposition")).toBeNull();
    expect(h.get("Set-Cookie")).toBeNull();
    expect(h.get("ETag")).toMatch(new RegExp(`^".+\\.${RT_VERSION}\\.${IMG}"$`));
    const maxAge = Number(/^private, max-age=(\d+), immutable$/.exec(h.get("Cache-Control") ?? "")?.[1]);
    expect(maxAge).toBeGreaterThanOrEqual(s.exp - after);
    expect(maxAge).toBeLessThanOrEqual(s.exp - before);
  });

  it("injects into every HTML file of a publish, not only index.html", async () => {
    const s = await seed({ "index.html": { body: PAGE }, "pages/two.htm": { body: "<p>two</p>" } });
    const res = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/pages/two.htm`);
    expect(await res.text()).toBe(`${TAG}<p>two</p>`);
    expect(res.headers.get("Content-Security-Policy")).toBe(HTML_CSP_10_1);
  });

  it("serves the second request from the cache, keyed without the token", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const key = cacheKey(assetTarget(s, "index.html"), IMG);
    expect(key).toBe(`${CONTENT}/__cache/${s.id}/${s.rev}/index.html?rt=${RT_VERSION}&img=${IMG}`);
    expect(key).not.toContain(s.ct);

    const first = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`);
    const firstBody = await first.text();
    await untilCached(key);
    await env.BUCKET.delete(assetKey(s.id, s.rev, "index.html"));

    // A different, later token for the same artifact hits the same entry.
    const { token: ct2 } = await mintContentToken(env.K_CONTENT, s.id, s.rev, nowSec() + 60);
    expect(ct2).not.toBe(s.ct);
    const second = await get(`${CONTENT}/${s.id}/${ct2}/${s.rev}/index.html`);
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(firstBody);
    expect(second.headers.get("Content-Security-Policy")).toBe(HTML_CSP_10_1);
    expect(second.headers.get("Content-Type")).toBe("text/html; charset=utf-8");
    expect(second.headers.get("ETag")).toBe(first.headers.get("ETag"));

    // The cache never stands in for the token check.
    const bad = await get(`${CONTENT}/${s.id}/1.AAAAAAAAAAAAAAAAAAAAAA/${s.rev}/index.html`);
    expect(bad.status).toBe(404);
    await bad.body?.cancel();
  });

  it("answers HEAD with the same headers and no body", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const url = `${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`;
    const getRes = await get(url);
    await getRes.text();
    const head = await get(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    const strip = (h: Headers) => [...h].filter(([k]) => k !== "cache-control" && k !== "content-length").sort();
    expect(strip(head.headers)).toEqual(strip(getRes.headers));
  });

  it("answers a matching If-None-Match with 304, on a miss and on a hit", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const url = `${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`;
    const first = await get(url);
    await first.text();
    const etag = first.headers.get("ETag")!;

    // Miss: nothing cached yet for this artifact, so the answer comes from the R2 etag.
    const fresh = await seed({ "index.html": { body: PAGE } });
    expect(await caches.default.match(cacheKey(assetTarget(fresh, "index.html"), IMG))).toBeUndefined();
    const r2Etag = (await env.BUCKET.head(assetKey(fresh.id, fresh.rev, "index.html")))!.etag;
    const miss = await get(`${CONTENT}/${fresh.id}/${fresh.ct}/${fresh.rev}/index.html`, {
      headers: { "If-None-Match": `W/"x", "${r2Etag}.${RT_VERSION}.${IMG}"` },
    });
    expect(miss.status).toBe(304);
    expect(await miss.text()).toBe("");

    await untilCached(cacheKey(assetTarget(s, "index.html"), IMG));
    const hit = await get(url, { headers: { "If-None-Match": etag } });
    expect(hit.status).toBe(304);
    expect(await hit.text()).toBe("");
    expect(hit.headers.get("ETag")).toBe(etag);
    expect(hit.headers.get("Content-Security-Policy")).toBe(HTML_CSP_10_1);

    const other = await get(url, { headers: { "If-None-Match": `"nope"` } });
    expect(other.status).toBe(200);
    await other.body?.cancel();
  });
});

describe("u.kartka files", () => {
  const FILES_PROFILE = {
    "content-security-policy": "sandbox; default-src 'none'",
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "cross-origin",
    "access-control-allow-origin": "*",
    "referrer-policy": "no-referrer",
    "x-robots-tag": "none",
  };

  async function fetchAsset(s: Seeded, path: string): Promise<Response> {
    return get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/${path}`);
  }

  it("takes agent file types from the extension, never from R2 metadata", async () => {
    const s = await seed({
      "data.json": { body: `{"a":1}`, storedType: "text/html" },
      "app.mjs": { body: "export {}", storedType: "image/png" },
      "style.CSS": { body: "p{}" },
      "blob.bin": { body: "x", storedType: "text/html" },
      LICENSE: { body: "MIT", storedType: "text/html" },
    });
    const want: Record<string, string> = {
      "data.json": "application/json; charset=utf-8",
      "app.mjs": "text/javascript; charset=utf-8",
      "style.CSS": "text/css; charset=utf-8",
      "blob.bin": "application/octet-stream",
      LICENSE: "application/octet-stream",
    };
    for (const [path, type] of Object.entries(want)) {
      const res = await fetchAsset(s, path);
      await res.body?.cancel();
      expect(res.headers.get("Content-Type"), path).toBe(type);
      expect(res.headers.get("Content-Security-Policy"), path).toBe(FILES_CSP);
      expect(res.headers.get("Content-Disposition"), path).toBe(`attachment; filename="${path}"`);
    }
  });

  it("sends the 10.1 files profile, inline only for images, video and audio", async () => {
    const s = await seed({
      "a/pic.png": { body: new Uint8Array([137, 80, 78, 71]) },
      "clip.mp4": { body: new Uint8Array([0]) },
      "song.mp3": { body: new Uint8Array([0]) },
      "doc.pdf": { body: "%PDF" },
      "notes.txt": { body: "hi" },
    });
    const inline = { "a/pic.png": true, "clip.mp4": true, "song.mp3": true, "doc.pdf": false, "notes.txt": false };
    for (const [path, isInline] of Object.entries(inline)) {
      const res = await fetchAsset(s, path);
      await res.body?.cancel();
      expect(res.status, path).toBe(200);
      for (const [k, v] of Object.entries(FILES_PROFILE)) expect(res.headers.get(k), `${path} ${k}`).toBe(v);
      expect(res.headers.get("Permissions-Policy"), path).toBeNull();
      expect(res.headers.get("Set-Cookie"), path).toBeNull();
      const leaf = path.slice(path.lastIndexOf("/") + 1);
      expect(res.headers.get("Content-Disposition"), path).toBe(isInline ? null : `attachment; filename="${leaf}"`);
    }
  });

  it("never serves SVG as a document: sandbox CSP and attachment, still usable from <img>", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
    const s = await seed({ "logo.svg": { body: svg } });
    const fileId = await seedUpload(s.id, svg, "image/svg+xml", "logo.svg");
    for (const url of [
      `${CONTENT}/${s.id}/${s.ct}/${s.rev}/logo.svg`,
      `${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${fileId}`,
    ]) {
      const res = await get(url);
      expect(await res.text()).toBe(svg);
      expect(res.headers.get("Content-Type")).toBe("image/svg+xml");
      expect(res.headers.get("Content-Security-Policy")).toBe(FILES_CSP);
      expect(res.headers.get("Content-Disposition")).toMatch(/^attachment/);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    }
    expect(isInlineType("image/svg+xml")).toBe(false);
    expect(isInlineType("IMAGE/SVG+XML; charset=utf-8")).toBe(false);
    expect(isInlineType("image/webp")).toBe(true);
  });

  it("serves an upload with its stored type and name, and the files profile even for stored HTML", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    // Cyrillic names on purpose: Content-Disposition must carry them percent-encoded.
    const photo = await seedUpload(s.id, new Uint8Array([1, 2]), "image/webp", "фото.webp");
    const pdf = await seedUpload(s.id, "%PDF", "application/pdf", `звіт (1)'*.pdf`);
    const html = await seedUpload(s.id, "<script>alert(1)</script>", "text/html", "x.html");
    const untyped = await seedUpload(s.id, "?", undefined, "");

    const p = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${photo}`);
    expect(new Uint8Array(await p.arrayBuffer())).toEqual(new Uint8Array([1, 2]));
    expect(p.headers.get("Content-Type")).toBe("image/webp");
    expect(p.headers.get("Content-Disposition")).toBeNull();
    for (const [k, v] of Object.entries(FILES_PROFILE)) expect(p.headers.get(k), k).toBe(v);

    const d = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${pdf}`);
    await d.body?.cancel();
    expect(d.headers.get("Content-Type")).toBe("application/pdf");
    expect(d.headers.get("Content-Disposition")).toBe(
      `attachment; filename*=UTF-8''%D0%B7%D0%B2%D1%96%D1%82%20%281%29%27%2A.pdf`,
    );

    const h = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${html}`);
    await h.body?.cancel();
    expect(h.headers.get("Content-Type")).toBe("text/html");
    expect(h.headers.get("Content-Security-Policy")).toBe(FILES_CSP);
    expect(h.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''x.html");

    const u = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${untyped}`);
    await u.body?.cancel();
    expect(u.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(u.headers.get("Content-Disposition")).toBe("attachment");
  });

  it("caches files and uploads without the token, keeping the upload's type and name", async () => {
    const s = await seed({ "a.css": { body: "p{}" } });
    // A Cyrillic name on purpose: the cached copy must keep the same percent-encoded name.
    const fileId = await seedUpload(s.id, "%PDF-1", "application/pdf", "Звіт.pdf");
    const assetKeyUrl = cacheKey(assetTarget(s, "a.css"), IMG);
    const fileKeyUrl = cacheKey({ kind: "file", id: s.id, fileId }, IMG);
    expect(assetKeyUrl).toBe(`${CONTENT}/__cache/${s.id}/${s.rev}/a.css?img=${IMG}`);
    expect(fileKeyUrl).toBe(`${CONTENT}/__cache/${s.id}/_f/${fileId}`);

    const a1 = await fetchAsset(s, "a.css");
    const f1 = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${fileId}`);
    expect(await a1.text()).toBe("p{}");
    expect(await bodyText(f1)).toBe("%PDF-1");
    await untilCached(assetKeyUrl);
    await untilCached(fileKeyUrl);
    await env.BUCKET.delete([assetKey(s.id, s.rev, "a.css"), fileKey(s.id, fileId)]);

    const a2 = await fetchAsset(s, "a.css");
    const f2 = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${fileId}`);
    expect(await a2.text()).toBe("p{}");
    expect(await bodyText(f2)).toBe("%PDF-1");
    expect([...a2.headers].sort()).toEqual([...a1.headers].sort());
    expect(f2.headers.get("Content-Type")).toBe("application/pdf");
    expect(f2.headers.get("Content-Disposition")).toBe(f1.headers.get("Content-Disposition"));
    expect(f2.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''%D0%97%D0%B2%D1%96%D1%82.pdf");
  });

  it("answers a range from the cache with 206, and a range on a miss with the whole file", async () => {
    const s = await seed({ "clip.mp4": { body: "0123456789" } });
    const url = `${CONTENT}/${s.id}/${s.ct}/${s.rev}/clip.mp4`;
    const miss = await get(url, { headers: { Range: "bytes=2-4" } });
    expect(miss.status).toBe(200);
    expect(await bodyText(miss)).toBe("0123456789");
    await untilCached(cacheKey(assetTarget(s, "clip.mp4"), IMG));
    const hit = await get(url, { headers: { Range: "bytes=2-4" } });
    expect(hit.status).toBe(206);
    expect(await bodyText(hit)).toBe("234");
    expect(hit.headers.get("Content-Range")).toBe("bytes 2-4/10");
    expect(hit.headers.get("Content-Type")).toBe("video/mp4");
    expect(hit.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
  });

  it("answers a range past the end on a hit with 416 and the size, as an error that nothing keeps (item B23)", async () => {
    const s = await seed({ "clip.mp4": { body: "0123456789" } });
    const url = `${CONTENT}/${s.id}/${s.ct}/${s.rev}/clip.mp4`;
    // A miss still gets the whole file (allowed by RFC 9110).
    const miss = await get(url, { headers: { Range: "bytes=50-60" } });
    expect(miss.status).toBe(200);
    expect(await bodyText(miss)).toBe("0123456789");
    await untilCached(cacheKey(assetTarget(s, "clip.mp4"), IMG));
    for (const method of ["GET", "HEAD"]) {
      const hit = await get(url, { method, headers: { Range: "bytes=50-60" } });
      expect(hit.status, method).toBe(416);
      expect(hit.headers.get("Content-Range"), method).toBe("bytes */10");
      expect(hit.headers.get("Cache-Control"), method).toBe("no-store");
      expect(hit.headers.get("Content-Security-Policy"), method).toBe(FILES_CSP);
      expect(hit.headers.get("Content-Type"), method).toBe("text/plain; charset=utf-8");
      expect(hit.headers.get("Access-Control-Allow-Origin"), method).toBe("*");
      expect(hit.headers.get("X-Content-Type-Options"), method).toBe("nosniff");
      expect(await hit.text(), method).toBe("");
    }
    // A range inside the file is still 206 from the cache.
    const inside = await get(url, { headers: { Range: "bytes=8-" } });
    expect(inside.status).toBe(206);
    expect(await bodyText(inside)).toBe("89");
  });
});

describe("u.kartka HEAD on a miss", () => {
  it("still fills the cache with the whole body", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const fileId = await seedUpload(s.id, "abcdef", "audio/ogg", "a.ogg");
    const url = `${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${fileId}`;
    const head = await get(url, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("Content-Type")).toBe("audio/ogg");
    await untilCached(cacheKey({ kind: "file", id: s.id, fileId }, IMG));
    await env.BUCKET.delete(fileKey(s.id, fileId));
    const res = await get(url);
    expect(await bodyText(res)).toBe("abcdef");
  });
});

describe("u.kartka content token bound to its rev (4.3)", () => {
  const forged = (s: Seeded): string => `${CONTENT}/${s.id}/1.AAAAAAAAAAAAAAAAAAAAAA/${s.rev}/index.html`;

  it("a token minted after a republish cannot open the old rev, even while R2 and the edge cache still hold it", async () => {
    const s = await seed({ "index.html": { body: "<p>old secret</p>" } });
    const first = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`);
    expect(await first.text()).toContain("old secret");
    await untilCached(cacheKey(assetTarget(s, "index.html"), IMG));
    // Republish: the new rev is in R2; the old one is not deleted yet (that runs in the background).
    const rev2 = newRevision(2);
    await env.BUCKET.put(assetKey(s.id, rev2, "index.html"), "<p>new</p>", {
      httpMetadata: { contentType: assetContentType("index.html") },
    });
    const ct2 = (await mintContentToken(env.K_CONTENT, s.id, rev2)).token;

    const reference = await snapshot(await get(forged(s)));
    expect(reference.status).toBe(404);
    expect(await snapshot(await get(`${CONTENT}/${s.id}/${ct2}/${s.rev}/index.html`))).toEqual(reference);
    // A token for rev A never opens rev B, either way round.
    expect(await snapshot(await get(`${CONTENT}/${s.id}/${s.ct}/${rev2}/index.html`))).toEqual(reference);
    const fresh = await get(`${CONTENT}/${s.id}/${ct2}/${rev2}/index.html`);
    expect(fresh.status).toBe(200);
    expect(await fresh.text()).toContain("<p>new</p>");
    // Whoever already holds the old rev's token still reads it until the entry ages out (EDGE_TTL_S).
    const stale = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`);
    expect(stale.status).toBe(200);
    await stale.body?.cancel();
  });

  it("uploads open under any rev, but only with a token for the rev in the URL; one cache entry serves all", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const fileId = await seedUpload(s.id, "photo", "image/webp", "a.webp");
    const rev2 = newRevision(2);
    const ct2 = (await mintContentToken(env.K_CONTENT, s.id, rev2)).token;
    const first = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${fileId}`);
    expect(await bodyText(first)).toBe("photo");
    await untilCached(cacheKey({ kind: "file", id: s.id, fileId }, IMG));
    await env.BUCKET.delete(fileKey(s.id, fileId));
    // After a republish, a fresh token reads the same upload (from the shared cache entry).
    const after = await get(`${CONTENT}/${s.id}/${ct2}/${rev2}/_f/${fileId}`);
    expect(after.status).toBe(200);
    expect(await bodyText(after)).toBe("photo");
    const reference = await snapshot(await get(forged(s)));
    for (const url of [
      `${CONTENT}/${s.id}/${ct2}/${s.rev}/_f/${fileId}`,
      `${CONTENT}/${s.id}/${s.ct}/${rev2}/_f/${fileId}`,
    ]) {
      expect(await snapshot(await get(url)), url).toEqual(reference);
    }
  });
});

describe("u.kartka URLs (hosts.ts)", () => {
  it("builds frame and upload URLs the handler accepts", async () => {
    const s = await seed({ "index.html": { body: PAGE } });
    const fileId = await seedUpload(s.id, new Uint8Array([1]), "image/png", "a.png");
    expect(contentUrl(s.id, s.ct, s.rev)).toBe(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/`);
    expect(contentFileUrl(s.id, s.ct, s.rev, fileId)).toBe(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/_f/${fileId}`);
    for (const url of [contentUrl(s.id, s.ct, s.rev, "index.html"), contentFileUrl(s.id, s.ct, s.rev, fileId)]) {
      const res = await get(url);
      expect(res.status, url).toBe(200);
      await res.body?.cancel();
    }
  });
});

describe("parseContentPath", () => {
  it("parses the two forms and nothing else", () => {
    const id = "abc123def456";
    const rev = "v3-abcdefgh";
    expect(parseContentPath(`/${id}/t/${rev}/a/b.js`)).toEqual({
      token: "t",
      rev,
      target: { kind: "asset", id, rev, path: "a/b.js" },
    });
    expect(parseContentPath(`/${id}/t/${rev}/_f/abcdefghijklmnop`)).toEqual({
      token: "t",
      rev,
      target: { kind: "file", id, fileId: "abcdefghijklmnop" },
    });
    for (const p of [
      "",
      "/",
      `/${id}`,
      `/${id}/t`,
      `/${id}/t/${rev}`,
      `/${id}/t/${rev}/`,
      `/${id}//${rev}/a`,
      `${id}/t/${rev}/a`,
      `/${id}/t/_f/abcdefghijklmnop`,
      `/${id}/t/${rev}/_f`,
      `/${id}/t/${rev}/_f/abcdefghijklmnop/x`,
    ]) {
      expect(parseContentPath(p), p).toBeNull();
    }
  });
});

describe("u.kartka outside images (9.9 steps 2-6)", () => {
  // Hosts outside every zone the config may name, so the rules let them through under both configs.
  const A = "https://pics.test/a.png?x=1&y=2";
  const B = "https://pics.test/b.png";
  const C = "https://pics.test/c.png";
  const proxied = async (url: string): Promise<string> =>
    imageProxyUrl(ORIGIN.content, await imageMac(env.K_IMAGE, url), url);

  const page =
    `<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="https://cdn.jsdelivr.net/x.css">` +
    `<style>.b{background:url(${B})}</style></head><body>` +
    `<img src="https://pics.test/a.png?x=1&amp;y=2" alt="a"><a href="${B}">b</a>` +
    `<div style="background-image:url(&quot;${B}&quot;)">d</div>` +
    `<script>const i = new Image(); i.src = "${C}";</script></body></html>`;
  const css = `@import url(${B});\n@font-face{src:url(${B})}\n.x{background:url('${B}') no-repeat}`;

  async function withList(urls: unknown[]): Promise<Seeded> {
    const s = await seed({ "index.html": { body: page }, "style.css": { body: css } });
    await env.BUCKET.put(`${assetPrefix(s.id, s.rev)}${IMAGE_LIST_NAME}`, JSON.stringify({ v: 1, urls }));
    return s;
  }

  it("points the listed URLs in image sinks at the proxy, and leaves links, scripts and stylesheets alone", async () => {
    const s = await withList([A, B, C]);
    const res = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`);
    const body = await res.text();
    const [pa, pb] = [await proxied(A), await proxied(B)];
    expect(body).toContain(`<img src="${pa}" alt="a">`);
    expect(body).toContain(`<style>.b{background:url(${pb})}</style>`);
    expect(body).toContain(`<div style="background-image:url(${pb})">d</div>`);
    // Not image sinks: a link, a stylesheet, a script's text.
    expect(body).toContain(`<a href="${B}">b</a>`);
    expect(body).toContain(`<link rel="stylesheet" href="https://cdn.jsdelivr.net/x.css">`);
    expect(body).toContain(`i.src = "${C}";`);
    expect(res.headers.get("Content-Security-Policy")).toBe(AGENT_HTML_CSP);
  });

  it("gives rt the signed map on its own tag, in list order, and rt is still the first element", async () => {
    const s = await withList([A, B, C]);
    const body = await (await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`)).text();
    let attr: string | null = null;
    const order: string[] = [];
    await new HTMLRewriter()
      .on("head > *", {
        element(e) {
          order.push(e.tagName);
          if (e.tagName === "script" && attr === null) attr = e.getAttribute(IMAGE_MAP_ATTR);
        },
      })
      .transform(new Response(body))
      .text();
    expect(order[0]).toBe("script");
    // The attribute is escaped; the parser gives back the JSON.
    const decoded = (attr ?? "")
      .replaceAll("&quot;", '"')
      .replaceAll("&amp;", "&")
      .replaceAll("&lt;", "<")
      .replaceAll("&gt;", ">");
    const map = parseImageMap(decoded);
    expect(map).toEqual({
      o: ORIGIN.content,
      u: [
        [A, await imageMac(env.K_IMAGE, A)],
        [B, await imageMac(env.K_IMAGE, B)],
        [C, await imageMac(env.K_IMAGE, C)],
      ],
    });
    expect(await scriptElements(body)).toEqual([RT_SOURCE, `const i = new Image(); i.src = "${C}";`]);
  });

  it("rewrites url() in a CSS file outside @import and @font-face, keyed and tagged by the image key id", async () => {
    const s = await withList([B]);
    const res = await fetchCss(s);
    const pb = await proxied(B);
    expect(await res.text()).toBe(
      `@import url(${B});\n@font-face{src:url(${B})}\n.x{background:url('${pb}') no-repeat}`,
    );
    const r2 = (await env.BUCKET.head(assetKey(s.id, s.rev, "style.css")))!;
    expect(res.headers.get("ETag")).toBe(`"${r2.etag}.${IMG}"`);
    expect(cacheKey(assetTarget(s, "style.css"), IMG)).toBe(`${CONTENT}/__cache/${s.id}/${s.rev}/style.css?img=${IMG}`);
    expect(cacheKey(assetTarget(s, "index.html"), IMG)).toBe(
      `${CONTENT}/__cache/${s.id}/${s.rev}/index.html?rt=${RT_VERSION}&img=${IMG}`,
    );
    expect(cacheKey(assetTarget(s, "a.png"), IMG)).toBe(`${CONTENT}/__cache/${s.id}/${s.rev}/a.png`);
    // The cached copy is the rewritten one.
    await untilCached(cacheKey(assetTarget(s, "style.css"), IMG));
    await env.BUCKET.delete(assetKey(s.id, s.rev, "style.css"));
    expect(await (await fetchCss(s)).text()).toContain(pb);
  });

  it("serves a version without a list as before: bare rt tag, nothing rewritten", async () => {
    const s = await seed({ "index.html": { body: page }, "style.css": { body: css } });
    const html = await (await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`)).text();
    expect(html).toBe(injectRuntime(page));
    expect(html).not.toContain(`<script ${IMAGE_MAP_ATTR}`);
    expect(await (await fetchCss(s)).text()).toBe(css);
  });

  it("signs only list entries the rules still allow, and ignores a broken list", async () => {
    const own = `${ORIGIN.content}/x.png`;
    const s = await withList([own, "http://pics.test/a.png", "https://10.0.0.1/a.png", B, 7]);
    const body = await (await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/index.html`)).text();
    expect(body).toContain(await proxied(B));
    expect(body).not.toContain(await imageMac(env.K_IMAGE, own));

    const broken = await seed({ "index.html": { body: page } });
    await env.BUCKET.put(`${assetPrefix(broken.id, broken.rev)}${IMAGE_LIST_NAME}`, "{not json");
    expect(await (await get(`${CONTENT}/${broken.id}/${broken.ct}/${broken.rev}/index.html`)).text()).toBe(
      injectRuntime(page),
    );
  });

  it("never serves the list itself", async () => {
    const s = await withList([B]);
    const res = await get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/${IMAGE_LIST_NAME}`);
    await res.body?.cancel();
    expect(res.status).toBe(404);
  });

  function fetchCss(s: Seeded): Promise<Response> {
    return get(`${CONTENT}/${s.id}/${s.ct}/${s.rev}/style.css`);
  }
});
