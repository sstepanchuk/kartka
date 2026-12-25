// `PUT /up/<token>` (ARCHITECTURE 4.8, 8, 9.8 step 2). handleUp is called directly with a fake cleaner, against the
// real Space DO and R2; through the Worker's router (the shell host) the route, 405, 404 and headers. The real cleaner
// on this route is in e2e/uploads.test.ts.
import { spaceStub, spaceStubById } from "../../../src/contracts/stubs.ts";
import { UPLOAD_TOKEN_TTL_MS } from "../../../src/contracts/space-rpc.ts";
import { stagedKey } from "../../../src/contracts/r2-keys.ts";
import { formatUploadToken, uploadKeyOf, type UploadId } from "../../../src/lib/upload-token.ts";
import { ORIGIN } from "@kartka/site/hosts";
import type { MediaCleaner } from "../../../src/media/index.ts";
import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleUp } from "../../../src/routes/people/up.ts";

const enc = new TextEncoder();

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function jpeg(n: number, fill = 7): Uint8Array {
  const b = new Uint8Array(n).fill(fill);
  b.set([0xff, 0xd8, 0xff], 0);
  return b;
}

/** A cleaner double: drops the last two bytes of a JPEG ("exif"), refuses bytes that start with 0, passes the rest. */
function fakeCleaner(): MediaCleaner & { calls: [string, number][] } {
  const calls: [string, number][] = [];
  const f: MediaCleaner = (bytes, type) => {
    calls.push([type, bytes.byteLength]);
    if (bytes[0] === 0) return { ok: false, code: "heif", reason: "HEIC: convert it to JPEG at full size." };
    if (type === "image/jpeg")
      return { ok: true, bytes: bytes.slice(0, bytes.byteLength - 2), format: "jpeg", removed: ["exif"] };
    return { ok: true, bytes, format: null, removed: [] };
  };
  return Object.assign(f, { calls });
}

/** Declares one upload for `email` (as kartka_upload does) and returns its URL and keys. */
async function declare(email: string, path: string, bytes: Uint8Array, now = Date.now()) {
  const space = spaceStub(env.SPACE, email);
  const spaceId = env.SPACE.idFromName(email).toString();
  const type = path.endsWith(".jpg")
    ? "image/jpeg"
    : path.endsWith(".txt")
      ? "text/plain; charset=utf-8"
      : "application/octet-stream";
  const r = await space.uploadsCreate([{ path, size: bytes.byteLength, sha256: await sha256(bytes), type }], null, now);
  if (!r.ok) throw new Error(r.error);
  const t = r.tickets[0];
  if (!t) throw new Error("no ticket");
  const key = await uploadKeyOf(t.secret);
  if (!key) throw new Error("bad secret");
  return {
    space,
    spaceId,
    id: t.id,
    tokenHash: key.tokenHash,
    type,
    url: `${ORIGIN.shell}/up/${formatUploadToken(spaceId, t.secret)}`,
  };
}

function putReq(
  url: string,
  body: Uint8Array | ReadableStream<Uint8Array> | null,
  headers: Record<string, string> = {},
  method = "PUT",
): Request {
  const length = body instanceof Uint8Array ? { "Content-Length": String(body.byteLength) } : {};
  return new Request(url, {
    method,
    body,
    headers: { ...length, ...headers },
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  } as RequestInit);
}

async function put(
  url: string,
  body: Uint8Array,
  clean: MediaCleaner,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await handleUp(putReq(url, body, headers), upDeps(env, clean));
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

/** A SPACE namespace that counts RPC calls on its stubs, to show which requests never reach a DO. */
/** The deps of `/up` on `e`'s Space namespace and R2, with `clean` as the media cleaner. */
function upDeps(e: Env, clean: MediaCleaner): Parameters<typeof handleUp>[1] {
  return { spaceById: (id) => spaceStubById(e.SPACE, id), bucket: e.BUCKET, now: () => Date.now(), clean };
}

function countingEnv(): { e: Env; gets: () => number } {
  let n = 0;
  const ns = {
    idFromName: (name: string) => env.SPACE.idFromName(name),
    idFromString: (id: string) => env.SPACE.idFromString(id),
    get: (id: DurableObjectId) => {
      const stub = env.SPACE.get(id) as unknown as Record<string, (...a: unknown[]) => unknown>;
      return new Proxy(
        {},
        {
          get:
            (_t, prop: string) =>
            (...args: unknown[]) => {
              n++;
              return stub[prop]?.(...args);
            },
        },
      );
    },
  };
  // Boundary: a test double around the real namespace binding.
  return { e: { ...env, SPACE: ns as unknown as Env["SPACE"] }, gets: () => n };
}

const NOT_FOUND = { error: "not_found", reason: "unknown, used or expired upload URL: call kartka_upload again" };

describe("PUT /up/<token>: shape, length and token checks", () => {
  it("anything but PUT is 405 with Allow: PUT", async () => {
    const d = await declare("up-405@example.com", "a.txt", enc.encode("hi"));
    for (const method of ["GET", "POST", "DELETE"]) {
      const res = await handleUp(
        putReq(d.url, method === "GET" ? null : enc.encode("hi"), {}, method),
        upDeps(env, fakeCleaner()),
      );
      expect(res.status, method).toBe(405);
      expect(res.headers.get("Allow")).toBe("PUT");
    }
  });

  it("a bad shape or a foreign space id is the same 404, before any DO", async () => {
    const d = await declare("up-shape@example.com", "a.txt", enc.encode("hi"));
    const secret = d.url.split(".").at(-1) ?? "";
    const foreign = env.ARTIFACT.idFromName("not-a-space").toString();
    const bad = [
      "",
      "x",
      d.spaceId,
      `${d.spaceId}.`,
      `${d.spaceId}.${secret}.x`,
      `${d.spaceId.toUpperCase()}.${secret}`,
      `${d.spaceId}.${secret.slice(1)}`,
      `${d.spaceId}.${"A".repeat(42)}B`, // not canonical base64url
      `${foreign}.${secret}`,
      `${"f".repeat(64)}.${secret}`,
    ];
    const { e, gets } = countingEnv();
    for (const token of bad) {
      const res = await handleUp(putReq(`${ORIGIN.shell}/up/${token}`, enc.encode("hi")), upDeps(e, fakeCleaner()));
      expect(res.status, token).toBe(404);
      expect(await res.json(), token).toEqual(NOT_FOUND);
    }
    expect(gets()).toBe(0);
  });

  it("411 without Content-Length, 400 for a bad one, 413 over 25 MB: all before the DO", async () => {
    const d = await declare("up-length@example.com", "a.txt", enc.encode("hi"));
    const { e, gets } = countingEnv();
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(enc.encode("hi"));
        c.close();
      },
    });
    expect((await handleUp(putReq(d.url, stream), upDeps(e, fakeCleaner()))).status).toBe(411);
    expect(
      (await handleUp(putReq(d.url, enc.encode("hi"), { "Content-Length": "2.0" }), upDeps(e, fakeCleaner()))).status,
    ).toBe(400);
    const big = await handleUp(
      putReq(d.url, enc.encode("hi"), { "Content-Length": String(FILE_MAX_BYTES + 1) }),
      upDeps(e, fakeCleaner()),
    );
    expect(big.status).toBe(413);
    expect(await big.json()).toEqual({ error: "too_large", max: FILE_MAX_BYTES });
    expect(gets()).toBe(0);
  });

  it("unknown, used and expired tokens all answer the same 404", async () => {
    const bytes = enc.encode("note");
    const unknown = await declare("up-gone@example.com", "u.txt", bytes);
    // Same space, a secret it never issued.
    const fresh = `${ORIGIN.shell}/up/${formatUploadToken(unknown.spaceId, "A".repeat(43))}`;
    const expired = await declare("up-gone@example.com", "e.txt", bytes, Date.now() - UPLOAD_TOKEN_TTL_MS - 1);
    const used = await declare("up-gone@example.com", "used.txt", bytes);
    expect((await put(used.url, bytes, fakeCleaner())).status).toBe(200);
    await used.space.uploadsUse([used.id]);
    for (const url of [fresh, expired.url, used.url]) {
      const r = await put(url, bytes, fakeCleaner());
      expect(r, url.slice(-10)).toEqual({ status: 404, body: NOT_FOUND });
    }
  });
});

describe("PUT /up/<token>: bytes, cleaning, retries", () => {
  it("a wrong length or sha256 is 400 and the URL stays usable; then a good PUT stores the cleaned bytes", async () => {
    const photo = jpeg(300);
    const d = await declare("up-retry@example.com", "photos/cat.jpg", photo);
    const clean = fakeCleaner();
    // Content-Length other than the declared size.
    expect(await put(d.url, photo.subarray(0, 299), clean)).toMatchObject({
      status: 400,
      body: { error: "size_mismatch", size: 300 },
    });
    // A body shorter or longer than its Content-Length.
    const short = await handleUp(
      putReq(d.url, photo.subarray(0, 100), { "Content-Length": "300" }),
      upDeps(env, clean),
    );
    expect(short.status).toBe(400);
    expect(await short.json()).toMatchObject({ error: "size_mismatch" });
    const long = await handleUp(putReq(d.url, jpeg(400), { "Content-Length": "300" }), upDeps(env, clean));
    expect(long.status).toBe(400);
    // The right length, other bytes.
    expect(await put(d.url, jpeg(300, 8), clean)).toMatchObject({ status: 400, body: { error: "sha256_mismatch" } });
    expect(clean.calls).toEqual([]);
    expect(await env.BUCKET.head(stagedKey(d.spaceId, d.id as UploadId))).toBeNull();

    const ok = await put(d.url, photo, clean, { "Content-Type": "image/jpeg" });
    const cleaned = photo.slice(0, 298);
    expect(ok).toEqual({
      status: 200,
      body: {
        upload: d.id,
        path: "photos/cat.jpg",
        size: 298,
        sha256: await sha256(cleaned),
        type: "image/jpeg",
        cleaned: true,
      },
    });
    expect(clean.calls).toEqual([["image/jpeg", 300]]);
    const obj = await env.BUCKET.get(stagedKey(d.spaceId, d.id as UploadId));
    expect(new Uint8Array((await obj?.arrayBuffer()) ?? new ArrayBuffer(0))).toEqual(cleaned);
    expect(obj?.httpMetadata?.contentType).toBe("image/jpeg");
    expect(obj?.customMetadata?.["sha256"]).toBe(await sha256(cleaned));
    expect(await d.space.uploadFind(d.id as UploadId, d.tokenHash, Date.now())).toMatchObject({
      state: "stored",
      stored: { size: 298, sha256: await sha256(cleaned), cleaned: true },
    });
  });

  it("after success: the same bytes answer 200 with the same reply and write nothing; other bytes are 409", async () => {
    const photo = jpeg(200);
    const d = await declare("up-replay@example.com", "a.jpg", photo);
    const clean = fakeCleaner();
    const first = await put(d.url, photo, clean);
    expect(first.status).toBe(200);
    const before = await env.BUCKET.head(stagedKey(d.spaceId, d.id as UploadId));
    const again = await put(d.url, photo, clean);
    expect(again).toEqual(first);
    expect(clean.calls).toHaveLength(1);
    const after = await env.BUCKET.head(stagedKey(d.spaceId, d.id as UploadId));
    expect(after?.uploaded.getTime()).toBe(before?.uploaded.getTime());
    expect(after?.etag).toBe(before?.etag);
    expect(await put(d.url, jpeg(200, 9), clean)).toMatchObject({ status: 409, body: { error: "conflict" } });
    expect(await put(d.url, jpeg(199), clean)).toMatchObject({ status: 409, body: { error: "conflict" } });
    expect(await put(d.url, photo, clean)).toEqual(first);
  });

  it("a cleaner refusal is 422 with its reason; the upload keeps waiting", async () => {
    const heic = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]);
    const d = await declare("up-refused@example.com", "a.jpg", heic);
    const r = await put(d.url, heic, fakeCleaner());
    expect(r).toEqual({
      status: 422,
      body: { error: "unsupported_media", code: "heif", reason: "HEIC: convert it to JPEG at full size." },
    });
    expect(await env.BUCKET.head(stagedKey(d.spaceId, d.id as UploadId))).toBeNull();
    expect(await d.space.uploadFind(d.id as UploadId, d.tokenHash, Date.now())).toMatchObject({ state: "pending" });
    // The same URL works once the cleaner takes the bytes.
    expect((await put(d.url, heic, (bytes) => ({ ok: true, bytes, format: null, removed: [] }))).body).toMatchObject({
      cleaned: false,
      size: heic.byteLength,
    });
  });
});

describe("through the Worker's router", () => {
  it("routes /up/<token>: GET is 405, a bad token 404, a text upload works; no-store and the code headers, no CORS", async () => {
    const get = await exports.default.fetch(new Request(`${ORIGIN.shell}/up/x`));
    expect(get.status).toBe(405);
    await get.arrayBuffer();
    const bad = await exports.default.fetch(putReq(`${ORIGIN.shell}/up/x`, enc.encode("hi")));
    expect(bad.status).toBe(404);
    expect(await bad.json()).toEqual(NOT_FOUND);
    for (const res of [get, bad]) {
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(res.headers.get("Referrer-Policy")).toBe("no-referrer");
      expect(res.headers.get("X-Robots-Tag")).toBe("none");
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
    }
    // Text passes the real cleaner unchanged.
    const note = enc.encode("Hello from the sandbox.\n");
    const d = await declare("up-router@example.com", "notes.txt", note);
    const res = await exports.default.fetch(putReq(d.url, note, { "Content-Type": d.type }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      upload: d.id,
      path: "notes.txt",
      size: note.byteLength,
      sha256: await sha256(note),
      type: d.type,
      cleaned: false,
    });
    // Deeper paths are not upload URLs.
    const deep = await exports.default.fetch(putReq(`${d.url}/x`, note));
    expect(deep.status).toBe(404);
    await deep.arrayBuffer();
  });
});
