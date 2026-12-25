// Route goldens (P0.3): the content host u.<domain> (routes/content/serve.ts): agent files of one rev by content token
// (HTML with rt and the image rewrite, CSS, scripts, images, SVG, files that download), people's uploads under `_f/`,
// the edge cache (a miss, a hit, 304, 206), every 404 form, the method, the 500; then the image proxy under /img/
// against the outbound image site of vitest.config.ts. No DO is ever touched on this host: every case shows `do: -`.

import { IMAGE_LIST_NAME } from "../../src/images/extract.ts";
import { imageMac } from "../../src/images/sign.ts";
import { assetKey, fileKey } from "../../src/contracts/r2-keys.ts";
import { imageUrl } from "@kartka/site/address";
import { cacheKey, imageVariant } from "../../src/routes/content/serve.ts";
import type { ArtifactId, FileId, Revision } from "@kartka/proto/ids";
import { beforeAll, describe, expect, it } from "vitest";
import {
  advance,
  brokenKeys,
  CONTENT,
  env,
  expectCaseBites,
  freezeClock,
  GOLDEN_WRITE,
  makeRig,
  noOrphans,
  nowS,
  req,
  Scrub,
  send,
  Table,
  type Rig,
  type Sent,
} from "./harness.ts";
import { contentToken, Ids } from "./seed.ts";
import { guardConsole } from "../support/console-guard.ts";

guardConsole();

freezeClock();
noOrphans("content.");

const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);
/** Outside images, each with a query of its own so no other test file's cache entry answers here. */
const CAT = "https://pics.e2e.test/cat.png?routes=1";
const CAT_CSS = "https://pics.e2e.test/cat.png?routes=css";
const HTML = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><title>Хліб</title><link rel="stylesheet" href="style.css"></head><body><img src="${CAT}" alt="cat"><script src="app.js"></script></body></html>`;
const CSS = `body { background: url("${CAT_CSS}") }\n`;

let rig: Rig;
let scrub: Scrub;
let k: { id: ArtifactId; rev: Revision };
let bare: { id: ArtifactId; rev: Revision };
let ct: string;
const FILE_NAMED = "routesfile000001" as FileId;
const FILE_BARE = "routesfile000002" as FileId;
const FILE_IMAGE = "routesfile000003" as FileId;

beforeAll(async () => {
  scrub = new Scrub();
  rig = makeRig(scrub);
  const ids = new Ids("ct");
  k = ids.next();
  bare = ids.next();
  scrub.add(k.id, "<K>");
  scrub.add(k.rev, "<K.rev>");
  scrub.add(bare.id, "<N>");
  scrub.add(bare.rev, "<N.rev>");
  const put = (key: string, body: string | Uint8Array, type?: string) =>
    env.BUCKET.put(key, body, {
      ...(type === undefined ? {} : { httpMetadata: { contentType: type } }),
      customMetadata: { sha256: "0".repeat(64) },
    });
  await put(assetKey(k.id, k.rev, "index.html"), HTML, "text/html; charset=utf-8");
  await put(assetKey(k.id, k.rev, "style.css"), CSS, "text/css; charset=utf-8");
  await put(assetKey(k.id, k.rev, "app.js"), "kartka.go();\n", "text/javascript; charset=utf-8");
  await put(assetKey(k.id, k.rev, "img/a.png"), PNG, "text/plain");
  await put(assetKey(k.id, k.rev, "logo.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>', "image/svg+xml");
  await put(assetKey(k.id, k.rev, "data/report.pdf"), "%PDF-1.4\n", "application/pdf");
  await put(assetKey(k.id, k.rev, IMAGE_LIST_NAME), JSON.stringify({ v: 1, urls: [CAT, CAT_CSS] }), "application/json");
  await put(assetKey(bare.id, bare.rev, "index.html"), "<p>no head here</p>", "text/html");
  await put(assetKey(bare.id, bare.rev, "plain.css"), "p { color: red }\n", "text/css");
  await env.BUCKET.put(fileKey(k.id, FILE_NAMED), "a,b\n1,2\n", {
    httpMetadata: { contentType: "text/csv" },
    customMetadata: { name: "Звіт (1).csv" },
  });
  await env.BUCKET.put(fileKey(k.id, FILE_BARE), "raw", {});
  await env.BUCKET.put(fileKey(k.id, FILE_IMAGE), PNG, {
    httpMetadata: { contentType: "image/png" },
    customMetadata: { name: "photo.png" },
  });
  ct = await contentToken(k);
});

/** Waits until a cache put of `waitUntil` (routes/content/serve.ts uses the global one) has landed. */
async function untilCached(key: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    const hit = await caches.default.match(key);
    if (hit) {
      await hit.body?.cancel();
      return;
    }
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`never cached: ${key}`);
}

const get = (path: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
  req(path, { host: CONTENT, ...init });

describe("agent files and uploads", () => {
  it("each type, the cache, every 404, the method and the 500", async () => {
    const t = new Table(
      "content.files",
      "u.<domain>/<id>/<content token>/<rev>/<path> and /_f/<file id>: headers by type, the edge cache, the refusals.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const base = `/${k.id}/${ct}/${k.rev}`;
    const img = await imageVariant(env.K_IMAGE);
    const target = (path: string) => ({ kind: "asset", id: k.id, rev: k.rev, path }) as const;

    add(await send(rig, "index.html: a miss (R2, the image rewrite, rt injected)", get(`${base}/index.html`)));
    await untilCached(cacheKey(target("index.html"), img));
    add(await send(rig, "index.html: a hit (no R2)", get(`${base}/index.html`)));
    add(await send(rig, "index.html: HEAD", get(`${base}/index.html`, { method: "HEAD" })));
    const etag = (await send(rig, "the ETag", get(`${base}/index.html`, { method: "HEAD" }))).headers.get("ETag") ?? "";
    add(
      await send(
        rig,
        "index.html: If-None-Match of its ETag (304)",
        get(`${base}/index.html`, { headers: { "If-None-Match": etag } }),
      ),
    );
    add(
      await send(
        rig,
        "index.html: Range on a hit (206)",
        get(`${base}/index.html`, { headers: { Range: "bytes=0-15" } }),
      ),
    );
    add(await send(rig, "index.html: a query is ignored", get(`${base}/index.html?v=2`)));
    add(await send(rig, "style.css: rewritten", get(`${base}/style.css`)));
    add(await send(rig, "app.js: a script downloads if opened", get(`${base}/app.js`)));
    add(await send(rig, "img/a.png: inline, the type from the path (not R2's)", get(`${base}/img/a.png`)));
    add(await send(rig, "logo.svg: active content downloads", get(`${base}/logo.svg`)));
    add(await send(rig, "data/report.pdf: downloads with its name", get(`${base}/data/report.pdf`)));
    add(await send(rig, "_img.json, the image list, is never served (404, no R2)", get(`${base}/${IMAGE_LIST_NAME}`)));
    const bct = await contentToken(bare);
    add(
      await send(
        rig,
        "HTML with no head: rt where the head opens, no image map",
        get(`/${bare.id}/${bct}/${bare.rev}/index.html`),
      ),
    );
    add(await send(rig, "CSS with no image list: as stored", get(`/${bare.id}/${bct}/${bare.rev}/plain.css`)));
    add(await send(rig, "an upload with a name (attachment, RFC 8187)", get(`${base}/_f/${FILE_NAMED}`)));
    add(await send(rig, "an upload with no name and no type", get(`${base}/_f/${FILE_BARE}`)));
    add(await send(rig, "an image upload (inline)", get(`${base}/_f/${FILE_IMAGE}`)));
    // The cases below are hits: each waits for the miss's cache put (not awaited by the Worker) to land.
    await untilCached(cacheKey({ kind: "file", id: k.id, fileId: FILE_NAMED }, img));
    add(
      await send(
        rig,
        "an upload under another rev's token (a hit)",
        get(
          `/${k.id}/${await contentToken({ id: k.id, rev: "v2-ct000009" as Revision })}/v2-ct000009/_f/${FILE_NAMED}`,
        ),
      ),
    );
    advance(3600_000);
    await untilCached(cacheKey(target("app.js"), img));
    add(await send(rig, "an hour later: max-age is the token's time left (a hit)", get(`${base}/app.js`)));

    const expired = await contentToken(k, 2 * 86400);
    const other = await contentToken(bare);
    const notFound: [string, string][] = [
      ["a forged MAC", `/${k.id}/${nowS() + 3600}.AAAAAAAAAAAAAAAAAAAAAA/${k.rev}/index.html`],
      ["another artifact's token", `/${k.id}/${other}/${k.rev}/index.html`],
      ["an expired token", `/${k.id}/${expired}/${k.rev}/index.html`],
      [
        "a token for another rev",
        `/${k.id}/${await contentToken({ id: k.id, rev: "v2-ct000009" as Revision })}/${k.rev}/index.html`,
      ],
      ["a missing file", `${base}/nope.html`],
      [
        "a well-formed rev that does not exist",
        `/${k.id}/${await contentToken({ id: k.id, rev: "v1-ct000099" as Revision })}/v1-ct000099/index.html`,
      ],
      ["a bad rev", `/${k.id}/${ct}/v01-ct000001/index.html`],
      ["no path", `${base}/`],
      ["a path that starts with _", `${base}/_x.html`],
      ["a dot segment, encoded", `${base}/%2e%2e/x`],
      ["a backslash, encoded", `${base}/img%5Ca.png`],
      ["an upload id of no file", `${base}/_f/routesfile000009`],
      ["a bad upload id", `${base}/_f/NOPE`],
      ["_f with a path after it", `${base}/_f/${FILE_NAMED}/x`],
      ["the cache's own path", `/__cache/${k.id}/${k.rev}/index.html`],
      ["the root", "/"],
      ["an id only", `/${k.id}`],
      ["shell.js is never here", "/shell.js"],
    ];
    for (const [name, path] of notFound) add(await send(rig, `404: ${name}`, get(path)));
    add(await send(rig, "404: HEAD", get(`${base}/nope.html`, { method: "HEAD" })));
    for (const m of ["POST", "PUT", "DELETE", "OPTIONS"])
      add(await send(rig, `method ${m} (405)`, get(`${base}/index.html`, { method: m })));
    add(await send(rig, "500: every HMAC throws (the files profile)", get(`${base}/app.js`), { env: brokenKeys(rig) }));
    add(await send(rig, "500: HEAD", get(`${base}/app.js`, { method: "HEAD" }), { env: brokenKeys(rig) }));
    for (const s of t.text().matchAll(/^do: (.*)$/gm)) expect(s[1], "the content host asks no DO").toBe("-");
    await t.check();
  });
});

describe("the image proxy", () => {
  it("/img/<mac>/<base64url(url)>: each answer", async () => {
    const t = new Table(
      "content.images",
      "u.<domain>/img/<mac>/<base64url(url)>: the MAC first, then the edge cache, then the site (vitest.config.ts outbound).",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const signed = async (url: string) => new URL(imageUrl(await imageMac(env.K_IMAGE, url), url)).pathname;
    const cat = await signed("https://pics.e2e.test/cat.png?routes=img");
    add(await send(rig, "an image: a miss (fetched, type sniffed, no site header passes)", get(cat)));
    await untilCached(`${CONTENT}${cat}`);
    add(await send(rig, "the same image: a hit", get(cat)));
    add(await send(rig, "HEAD on a hit", get(cat, { method: "HEAD" })));
    add(await send(rig, "two redirects, then the image", get(await signed("https://pics.e2e.test/hop/1?routes=1"))));
    add(
      await send(
        rig,
        "three redirects (the most), then the image",
        get(await signed("https://pics.e2e.test/far/1?routes=1")),
      ),
    );
    add(await send(rig, "four redirects (502)", get(await signed("https://pics.e2e.test/far/0?routes=1"))));
    add(
      await send(rig, "an SVG behind an image type (502)", get(await signed("https://pics.e2e.test/vector?routes=1"))),
    );
    add(
      await send(
        rig,
        "a redirect to a private address (400)",
        get(await signed("https://pics.e2e.test/away?routes=1")),
      ),
    );
    add(await send(rig, "declared over 25 MB (502)", get(await signed("https://pics.e2e.test/big.png?routes=1"))));
    add(await send(rig, "the site answers 599 (502)", get(await signed("https://pics.e2e.test/missing.png?routes=1"))));
    const failed = await signed("https://pics.e2e.test/missing.png?routes=1");
    await untilCached(`${CONTENT}${failed}`);
    add(await send(rig, "a cached failure keeps its status", get(failed)));
    add(await send(rig, "a host that is not allowed (400)", get(await signed("https://127.0.0.1/cat.png"))));
    add(await send(rig, "a forged MAC (404)", get(`/img/${"A".repeat(22)}/${cat.split("/")[3]}`)));
    add(await send(rig, "a query on the proxy URL (404)", get(`${cat}?x=1`)));
    add(await send(rig, "/img alone (404)", get("/img")));
    add(await send(rig, "/img/ with one part (404)", get(`/img/${cat.split("/")[2]}`)));
    for (const m of ["POST", "PUT"]) add(await send(rig, `method ${m} (405)`, get(cat, { method: m })));
    add(await send(rig, "every HMAC throws (500, the files profile)", get(cat), { env: brokenKeys(rig) }));
    await t.check();
  });
});

describe("the mutation check", () => {
  it.skipIf(GOLDEN_WRITE)("the goldens bite: a changed status, header or body byte fails the compare", async () => {
    await expectCaseBites(rig, "content.files", "404: the root", () => get("/"));
  });
});
