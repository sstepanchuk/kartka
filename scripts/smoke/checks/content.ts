// The content host u.<domain>: the frame, the stored photo, and 404 for what it must not serve.

import { defineCheck } from "../context.ts";
import { expect, expectHeaders, need, sha256Hex } from "../expect.ts";
import { MARKER, MARKER_V2, ORIENTATION_EXIF, PAGE_HEAD, PHOTO } from "../fixtures.ts";
import { AGENT_HTML_HEADERS, FILES_HEADERS } from "../profiles.ts";

export const frame = defineCheck("u.kartka: frame HTML, rt injected, 10.1 headers", async (c) => {
  const id = need(c.state.id, "artifact id");
  const ct = need(c.state.ct, "content token");
  const rev = need(c.state.rev, "rev");
  const res = await c.http(c.frameUrl(id, ct, rev));
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}`);
  expect(
    res.headers.get("content-type") === "text/html; charset=utf-8",
    `content-type ${res.headers.get("content-type")}`,
  );
  expectHeaders(res, AGENT_HTML_HEADERS);
  const cache = res.headers.get("cache-control") ?? "";
  expect(/^private, max-age=\d+, immutable$/.test(cache), `cache-control ${JSON.stringify(cache)}`);
  expect(res.headers.get("set-cookie") === null, "sets a cookie");
  // rt goes first in <head>, once, and the page's own head follows it.
  // A version with outside images puts their map on rt's tag (ARCHITECTURE 9.9 step 6), for every page of it.
  const RT_TAG = /^<script(?: data-kartka-img="[^"]*")?>/;
  const after = text.slice(PAGE_HEAD.length);
  const tag = RT_TAG.exec(after);
  expect(text.startsWith(PAGE_HEAD) && tag !== null, "no <script> right after <head>");
  const end = text.indexOf("</script>", PAGE_HEAD.length);
  expect(end > 0 && text.startsWith('<meta charset="utf-8">', end + 9), "page head does not follow the runtime");
  expect((text.match(/<script[\s>]/g) ?? []).length === 1, "runtime injected more than once");
  expect(text.includes(MARKER), "page marker missing");
  return `200, runtime ${end - PAGE_HEAD.length - (tag?.[0].length ?? 8)} bytes inline${tag && tag[0].length > 8 ? ", with the image map" : ""}, ${cache}`;
});

export const photo = defineCheck("u.kartka: the uploaded photo has no GPS and keeps its orientation", async (c) => {
  const id = need(c.state.id, "artifact id");
  const ct = need(c.state.ct, "content token");
  const rev = need(c.state.rev, "rev");
  const stored = need(c.state.photoStored, "stored photo");
  const res = await c.http(`${c.cfg.content}/${id}/${ct}/${rev}/${PHOTO}`);
  const got = new Uint8Array(await res.arrayBuffer());
  expect(res.status === 200, `HTTP ${res.status}`);
  expect(res.headers.get("content-type") === "image/jpeg", `content-type ${res.headers.get("content-type")}`);
  expect(got.byteLength === stored.size && sha256Hex(got) === stored.sha256, "not the bytes the PUT reply described");
  expect(!Buffer.from(got).includes("SECRET"), "GPS, camera or XMP values are still in the stored photo");
  expect(Buffer.from(got).includes(ORIENTATION_EXIF), "the orientation was not kept");
  c.state.photoBytes = got;
  return `${got.byteLength} bytes, no GPS, camera or XMP, Orientation 6 kept`;
});

export const forgedToken = defineCheck("u.kartka: forged content token -> 404", async (c) => {
  const id = need(c.state.id, "artifact id");
  const ct = need(c.state.ct, "content token");
  const rev = need(c.state.rev, "rev");
  // The new tail must differ from the real one, or the forgery would be the valid token.
  const forged = `${ct.slice(0, -2)}${ct.endsWith("AA") ? "BB" : "AA"}`;
  const res = await c.http(c.frameUrl(id, forged, rev));
  await res.body?.cancel();
  expect(res.status === 404, `HTTP ${res.status}, want 404`);
  expectHeaders(res, {
    "x-content-type-options": "nosniff",
    "content-security-policy": FILES_HEADERS["content-security-policy"],
  });
  return "404";
});

// 6a. Images from other sites (9.9): the server points the listed URL at the proxy under /img/ on the content
// host, and the proxy fetches it.
// The one Worker serves the shell's static files only on the domain (src/index.ts gates by host).
export const noShellFile = defineCheck("u.kartka: no shell file, sandbox CSP on every 404", async (c) => {
  for (const path of ["/", "/shell.js", "/index.html"]) {
    const res = await c.http(`${c.cfg.content}${path}`);
    const text = await res.text();
    expect(res.status === 404, `${path}: HTTP ${res.status}, want 404`);
    expect(!text.includes("/shell.js"), `${path}: the shell page was served on the content host`);
    expectHeaders(res, {
      "x-content-type-options": "nosniff",
      "content-security-policy": FILES_HEADERS["content-security-policy"],
    });
  }
  return "/, /shell.js and /index.html: 404 with the files CSP";
});

export const newRev = defineCheck("u.kartka: new rev opens with the reload token, not the old one", async (c) => {
  const id = need(c.state.id, "artifact id");
  const newRev = need(c.state.newRev, "new rev");
  const newCt = need(c.state.newCt, "reload token");
  const oldCt = need(c.state.ct, "welcome token");
  const res = await c.http(c.frameUrl(id, newCt, newRev));
  const text = await res.text();
  expect(res.status === 200, `new rev: HTTP ${res.status}`);
  expect(text.includes(MARKER_V2), "new rev lacks the edited marker");
  const stale = await c.http(c.frameUrl(id, oldCt, newRev));
  await stale.body?.cancel();
  expect(stale.status === 404, `old token on new rev: HTTP ${stale.status}, want 404`);
  return "200 with the edit; old token 404";
});
