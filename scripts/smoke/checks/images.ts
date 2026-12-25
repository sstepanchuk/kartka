// Images from other sites (9.9): the server points the listed URL at the proxy under /img/ on the content host,
// and the proxy fetches it.

import { defineCheck } from "../context.ts";
import { expect, expectHeaders, need, snippet, SoftMiss } from "../expect.ts";
import { OUTSIDE_IMAGE, PICS } from "../fixtures.ts";
import { IMAGE_HEADERS, PROD } from "../profiles.ts";

export const unknownPath = defineCheck("u.kartka/img: unknown path -> 404", async (c) => {
  const res = await c.http(`${c.cfg.content}/img/x`);
  await res.body?.cancel();
  expect(res.status === 404, `HTTP ${res.status}, want 404`);
  expectHeaders(res, IMAGE_HEADERS);
  return "404, image proxy headers";
});

export const outsideImage = defineCheck("u.kartka: an outside image points at the proxy under /img/", async (c) => {
  const id = need(c.state.id, "artifact id");
  const ct = need(c.state.ct, "content token");
  const rev = need(c.state.rev, "rev");
  const res = await c.http(`${c.cfg.content}/${id}/${ct}/${rev}/${PICS}`);
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}`);
  const m = new RegExp(`<img src="(${RegExp.escape(PROD.content)}/img/[A-Za-z0-9_-]{22}/[A-Za-z0-9_-]+)"`).exec(text);
  expect(m !== null, `no proxy URL in ${PICS}: the image list was not written or not signed`);
  expect(text.includes(`<a href="${OUTSIDE_IMAGE}">`), "the link to the image was rewritten too");
  expect(text.includes('<script data-kartka-img="'), "no image map on rt's tag");
  c.state.imageUrl = m[1];
  return `${PICS}: proxy URL served, link kept, map on rt's tag`;
});

// Soft: the image lives on another site. Only its failure (502, 504, or our deadline) is soft; any other answer,
// and the headers, must be right.
export const proxy = defineCheck("u.kartka/img: the proxy serves the outside image (soft)", async (c) => {
  const url = need(c.state.imageUrl, "proxy URL");
  let res: Response;
  try {
    res = await c.http(c.rebase(url));
  } catch (e) {
    if (e instanceof Error && e.name === "TimeoutError") throw new SoftMiss(`timed out after ${c.timeout} ms`);
    throw e;
  }
  const body = new Uint8Array(await res.arrayBuffer());
  if (res.status === 502 || res.status === 504) {
    expectHeaders(res, IMAGE_HEADERS);
    throw new SoftMiss(
      `HTTP ${res.status} from ${new URL(OUTSIDE_IMAGE).host} through the proxy: the site may be down`,
    );
  }
  expect(res.status === 200, `HTTP ${res.status}: ${snippet(new TextDecoder().decode(body), 120)}`);
  const type = res.headers.get("content-type") ?? "";
  expect(/^image\/(jpeg|png|webp|gif|avif)$/.test(type), `content-type ${type}`);
  expectHeaders(res, IMAGE_HEADERS);
  expect(res.headers.get("set-cookie") === null, "sets a cookie");
  return `200, ${type}, ${body.byteLength} bytes, ${res.headers.get("cache-control")}`;
});
