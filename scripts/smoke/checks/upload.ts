// Uploads: an agent's declared photo PUT as curl would, and a person's file through the domain's /api.

import { defineCheck } from "../context.ts";
import { expect, expectHeaders, isObj, need, snippet, str } from "../expect.ts";
import { GPS_JPEG, PNG } from "../fixtures.ts";
import { FILES_HEADERS, PROD } from "../profiles.ts";

export const photoPut = defineCheck("upload: PUT /up/<token> (curl-style) cleans the photo", async (c) => {
  const url = need(c.state.photoTarget, "upload URL");
  const put = (): Promise<Response> =>
    c.http(url, { method: "PUT", body: GPS_JPEG, headers: { "Content-Type": "image/jpeg" } });
  const res = await put();
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
  expect(res.headers.get("cache-control") === "no-store", `cache-control ${res.headers.get("cache-control")}`);
  const body: unknown = JSON.parse(text);
  expect(isObj(body) && body["upload"] === c.state.photoUpload, `reply ${snippet(text)}`);
  expect(body["cleaned"] === true, "the photo was not cleaned");
  const size = Number(body["size"]);
  expect(size > 0 && size < GPS_JPEG.byteLength, `stored size ${size}, sent ${GPS_JPEG.byteLength}`);
  c.state.photoStored = { size, sha256: str(body["sha256"], "sha256") };
  // The same bytes again (a retry after a lost answer): the same reply, nothing new stored.
  const again = await put();
  const againText = await again.text();
  expect(again.status === 200 && againText === text, `retry: HTTP ${again.status}`);
  return `${GPS_JPEG.byteLength} bytes sent, ${size} stored; the retry answered the same`;
});

// 8. A person's upload through the domain's /api, then read it back from the URL in the reply.
export const personPost = defineCheck("upload: POST /api/<id>/files", async (c) => {
  const id = need(c.state.id, "artifact id");
  const token = need(c.state.linkToken, "link token");
  const res = await c.http(`${c.cfg.shell}/api/${id}/files`, {
    method: "POST",
    body: PNG,
    headers: {
      Authorization: `Bearer ${token}`,
      "X-File-Name": encodeURIComponent("smoke.png"),
      "Content-Type": "application/octet-stream",
    },
  });
  const text = await res.text();
  expect(res.status === 200, `HTTP ${res.status}: ${snippet(text)}`);
  const body: unknown = JSON.parse(text);
  expect(isObj(body), "reply is not an object");
  const fileId = str(body["id"], "id");
  expect(/^[a-z0-9]{16}$/.test(fileId), `file id ${fileId}`);
  const url = str(body["url"], "url");
  expect(new URL(url).origin === PROD.content, `url origin ${new URL(url).origin}, want ${PROD.content}`);
  expect(new URL(url).pathname.endsWith(`/_f/${fileId}`), "url does not end in /_f/<id>");
  c.state.uploadId = fileId;
  c.state.uploadUrl = c.rebase(url);
  return `file ${fileId}, ${PNG.byteLength} bytes`;
});

export const personServed = defineCheck("upload: u.kartka serves it as image/png", async (c) => {
  const url = need(c.state.uploadUrl, "upload url");
  const res = await c.http(url);
  const got = new Uint8Array(await res.arrayBuffer());
  expect(res.status === 200, `HTTP ${res.status}`);
  expect(res.headers.get("content-type") === "image/png", `content-type ${res.headers.get("content-type")}`);
  expectHeaders(res, FILES_HEADERS);
  expect(res.headers.get("content-disposition") === null, "image served as attachment");
  expect(got.length === PNG.length && got.every((v, i) => v === PNG[i]), `body differs (${got.length} bytes)`);
  return "200, image/png, files profile headers, same bytes";
});
