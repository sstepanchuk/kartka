// Route goldens (P0.3 additions): the gaps that notes/P0.3.md named and a test can reach.
// - The hold budget's 503 on people's uploads (POST /api/<id>/files) and agents' staged uploads (PUT /up/<token>),
//   with the budget full (hold-full.ts).
// - The image proxy's failures that the outbound fake of vitest.config.ts cannot make: the site does not answer in
//   time (504), a redirect without a Location or with one that is no URL, the fetch throws, a 200 without a body, a
//   body that fails before its type is known, and a body that grows past 25 MB while it streams. The global fetch is
//   replaced for those cases only (the proxy calls it; nothing else on the content host does), and
//   AbortSignal.timeout's 10 s becomes 50 ms.
// - Conditional requests and Range: on a content cache miss, on people's uploads (`_f/`), and on the image proxy.
// Not here, with the reason: the link request's 403 (no member caller reaches it through /open), the /ws protocol
// after hello (the DO's, P0.6). Other hosts, the old alias hosts included, are routing.test.ts's.

import { encodeFileName, FILE_NAME_HEADER } from "@kartka/proto/files";
import type { FileId } from "@kartka/proto/ids";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { spaceStub } from "../../src/contracts/stubs.ts";
import { assetKey, fileKey } from "../../src/contracts/r2-keys.ts";
import { formatUploadToken, uploadKeyOf } from "../../src/lib/upload-token.ts";
import { cacheKey, imageVariant } from "../../src/routes/content/serve.ts";
import { imageUrl } from "@kartka/site/address";
import { imageMac } from "../../src/images/sign.ts";
import { guardConsole } from "../support/console-guard.ts";
import {
  CONTENT,
  env,
  expectCaseBites,
  freezeClock,
  GOLDEN_WRITE,
  makeRig,
  noOrphans,
  req,
  Scrub,
  send,
  Table,
  type Rig,
  type Sent,
} from "./harness.ts";
import { whileFull } from "./hold-full.ts";
import { AUTHOR, contentToken, Ids, type Card } from "./seed.ts";
import { makeWorld, type World } from "./world.ts";

guardConsole();

freezeClock();
noOrphans("edge-gaps.");

/** 1x1 PNG (scripts/smoke/smoke.ts): a whole image, so the media cleaner takes it. */
const PNG = Uint8Array.from(
  atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="),
  (c) => c.charCodeAt(0),
);
const FILE = "routesgapfile001" as FileId;

let rig: Rig;
let w: World;
let k: Card;
let ct: string;

beforeAll(async () => {
  const scrub = new Scrub();
  rig = makeRig(scrub);
  w = await makeWorld(new Ids("eg"), scrub);
  k = w.a;
  ct = await contentToken(k);
  const put = (key: string, body: string | Uint8Array, type: string) =>
    env.BUCKET.put(key, body, { httpMetadata: { contentType: type }, customMetadata: { sha256: "0".repeat(64) } });
  await put(
    assetKey(k.id, k.rev, "app.js"),
    "kartka.go(); // a script of forty bytes.\n",
    "text/javascript; charset=utf-8",
  );
  await put(assetKey(k.id, k.rev, "notes.txt"), "0123456789abcdefghij\n", "text/plain; charset=utf-8");
  await env.BUCKET.put(fileKey(k.id, FILE), "a,b\n1,2\n3,4\n", {
    httpMetadata: { contentType: "text/csv" },
    customMetadata: { name: "table.csv" },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** Waits until a cache put of `waitUntil` has landed. */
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

describe("the hold budget is full (503)", () => {
  it("/api and /up", async () => {
    const t = new Table(
      "edge-gaps.hold",
      "A photo upload (/api) and a staged upload (/up) while the isolate's hold budget is full (hold-full.ts): each waits 20 s, then 503.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const upload = () =>
      req(`/api/${k.id}/files`, {
        method: "POST",
        headers: {
          "Content-Length": String(PNG.byteLength),
          Authorization: `Bearer ${w.links.data.token}`,
          [FILE_NAME_HEADER]: encodeFileName("photo.png"),
        },
        body: PNG,
      });
    add(await whileFull(() => send(rig, "/api: a photo (the DO says yes, then the hold waits)", upload())));
    add(
      await whileFull(() =>
        send(
          rig,
          "/api: a text file needs no hold",
          req(`/api/${k.id}/files`, {
            method: "POST",
            headers: {
              "Content-Length": "5",
              Authorization: `Bearer ${w.links.data.token}`,
              [FILE_NAME_HEADER]: encodeFileName("note.txt"),
            },
            body: "hello",
          }),
        ),
      ),
    );

    const space = spaceStub(env.SPACE, AUTHOR);
    const spaceId = env.SPACE.idFromName(AUTHOR).toString();
    w.scrub.add(spaceId, "<space:author>");
    const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", PNG))]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
    const r = await space.uploadsCreate(
      [{ path: "img/p.png", size: PNG.byteLength, sha256: sha, type: "image/png" }],
      null,
      Date.now(),
    );
    if (!r.ok) throw new Error(r.error);
    const tk = r.tickets[0];
    if (tk === undefined) throw new Error("no ticket");
    const key = await uploadKeyOf(tk.secret);
    if (key === null) throw new Error("bad secret");
    w.scrub.add(tk.secret, "<secret:1>");
    w.scrub.add(tk.id, "<upload:1>");
    w.scrub.add(key.tokenHash, "<secret:1#sha256>");
    const up = () =>
      req(`/up/${formatUploadToken(spaceId, tk.secret)}`, {
        method: "PUT",
        headers: { "Content-Length": String(PNG.byteLength) },
        body: PNG,
      });
    add(await whileFull(() => send(rig, "/up: the declared PNG (the hold waits)", up())));
    add(await send(rig, "/up: the same PUT once the budget is free", up()));
    await t.check();
  });
});

describe("the image proxy's failures", () => {
  it("each failure the site can cause", async () => {
    const t = new Table(
      "edge-gaps.images",
      "u.<domain>/img/<mac>/<base64url(url)> against a replaced fetch: each way the site fails. A failure is cached as 200 with its status in a header; each case has its own URL.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const site = (answer: (url: string, init: RequestInit) => Promise<Response>) =>
      vi.stubGlobal("fetch", vi.fn(answer));
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(50));

    site(
      (_u, init) =>
        new Promise<Response>((_r, reject) =>
          init.signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    add(
      await send(
        rig,
        "the site never answers (504 after the timeout)",
        get(await signed("https://pics.e2e.test/slow.png?gap=1")),
      ),
    );
    site(async () => new Response(null, { status: 302 }));
    add(await send(rig, "a redirect without Location (502)", get(await signed("https://pics.e2e.test/hop.png?gap=2"))));
    site(async () => new Response(null, { status: 301, headers: { Location: "http://[" } }));
    add(
      await send(
        rig,
        "a redirect whose Location is no URL (502)",
        get(await signed("https://pics.e2e.test/hop.png?gap=3")),
      ),
    );
    site(async () => {
      throw new Error("test: connection reset");
    });
    add(await send(rig, "the fetch throws (502)", get(await signed("https://pics.e2e.test/reset.png?gap=4"))));
    site(async () => new Response(null, { status: 200 }));
    add(await send(rig, "a 200 without a body (502)", get(await signed("https://pics.e2e.test/empty.png?gap=5"))));
    site(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(c) {
              c.error(new Error("test: the body broke"));
            },
          }),
          { status: 200, headers: { "Content-Type": "image/png" } },
        ),
    );
    add(
      await send(
        rig,
        "the body fails before its type is known (502)",
        get(await signed("https://pics.e2e.test/broken.png?gap=6")),
      ),
    );
    const MB = new Uint8Array(1024 * 1024);
    site(async () => {
      let sent = 0;
      return new Response(
        new ReadableStream<Uint8Array>({
          pull(c) {
            if (sent === 0) c.enqueue(PNG);
            else c.enqueue(MB);
            sent++;
          },
        }),
        { status: 200, headers: { "Content-Type": "image/png" } },
      );
    });
    const endless = await send(
      rig,
      "no Content-Length and a body past 25 MB: 200, then the stream fails",
      get(await signed("https://pics.e2e.test/endless.png?gap=7")),
    );
    add(endless);
    expect(endless.bytes.byteLength, "the bytes before the error: never past 25 MB").toBeLessThanOrEqual(
      25 * 1024 * 1024,
    );
    vi.unstubAllGlobals();
    const failed = await signed("https://pics.e2e.test/reset.png?gap=4");
    await untilCached(`${CONTENT}${failed}`);
    add(await send(rig, "the cached failure of the fetch that threw (its status kept)", get(failed)));
    await t.check();
  });
});

describe("conditional requests and Range", () => {
  it("on a content cache miss, on _f/ uploads and on the image proxy", async () => {
    const t = new Table(
      "edge-gaps.conditional",
      "If-None-Match, If-Modified-Since and Range where the content goldens send none: a cache miss of an agent file, people's uploads under _f/, the image proxy.",
    );
    const add = (s: Sent): void => t.add(s.lines);
    const base = `/${k.id}/${ct}/${k.rev}`;
    const img = await imageVariant(env.K_IMAGE);
    add(await send(rig, "app.js: Range on a miss", get(`${base}/app.js`, { headers: { Range: "bytes=0-9" } })));
    add(
      await send(
        rig,
        "notes.txt: If-None-Match * on a miss",
        get(`${base}/notes.txt`, { headers: { "If-None-Match": "*" } }),
      ),
    );
    await untilCached(cacheKey({ kind: "asset", id: k.id, rev: k.rev, path: "notes.txt" }, img));
    add(
      await send(
        rig,
        "notes.txt: a Range past the end on a hit",
        get(`${base}/notes.txt`, { headers: { Range: "bytes=500-600" } }),
      ),
    );
    // The runtime's multipart boundary is random: named.
    const boundary = (_json: unknown, text: string) => {
      const b = /^--(\S+)/.exec(text)?.[1];
      if (b !== undefined && !w.scrub.has(b)) w.scrub.add(b, "<multipart boundary>");
    };
    add(
      await send(
        rig,
        "notes.txt: two ranges on a hit",
        get(`${base}/notes.txt`, { headers: { Range: "bytes=0-1,4-5" } }),
        { learn: boundary },
      ),
    );
    add(
      await send(
        rig,
        "notes.txt: If-Modified-Since on a hit",
        get(`${base}/notes.txt`, { headers: { "If-Modified-Since": "Wed, 01 Jan 2031 00:00:00 GMT" } }),
      ),
    );

    const f = `${base}/_f/${FILE}`;
    add(await send(rig, "_f/: Range on a miss", get(f, { headers: { Range: "bytes=0-3" } })));
    await untilCached(cacheKey({ kind: "file", id: k.id, fileId: FILE }, img));
    const etag = (await send(rig, "the ETag", get(f, { method: "HEAD" }))).headers.get("ETag");
    add(await send(rig, "_f/: Range on a hit", get(f, { headers: { Range: "bytes=4-7" } })));
    add(
      await send(
        rig,
        "_f/: If-None-Match of its ETag on a hit",
        get(f, { headers: { "If-None-Match": etag ?? "(none)" } }),
      ),
    );
    add(
      await send(
        rig,
        "_f/: If-None-Match of another ETag on a hit",
        get(f, { headers: { "If-None-Match": '"other"' } }),
      ),
    );

    const cat = await signed("https://pics.e2e.test/cat.png?gap=cond");
    add(await send(rig, "image: a miss", get(cat)));
    await untilCached(`${CONTENT}${cat}`);
    add(await send(rig, "image: If-None-Match * on a hit", get(cat, { headers: { "If-None-Match": "*" } })));
    add(
      await send(
        rig,
        "image: If-Modified-Since on a hit",
        get(cat, { headers: { "If-Modified-Since": "Wed, 01 Jan 2031 00:00:00 GMT" } }),
      ),
    );
    add(await send(rig, "image: Range on a hit", get(cat, { headers: { Range: "bytes=0-7" } })));
    await t.check();
  });

  it.skipIf(GOLDEN_WRITE)("the goldens bite: a changed status, header or body byte fails the compare", async () => {
    // A hit of the cache: the same answer each time.
    const f = `/${k.id}/${ct}/${k.rev}/_f/${FILE}`;
    await expectCaseBites(rig, "edge-gaps.conditional", "_f/: If-None-Match of another ETag on a hit", () =>
      get(f, { headers: { "If-None-Match": '"other"' } }),
    );
  });
});

async function signed(url: string): Promise<string> {
  return new URL(imageUrl(await imageMac(env.K_IMAGE, url), url)).pathname;
}
