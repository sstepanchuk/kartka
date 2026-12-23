// End to end for agent uploads (ARCHITECTURE 9.8): MCP kartka_upload -> PUT /up/<token>
// (handleUp with a cleaner double) -> kartka_publish {path, upload} -> the stored bytes on u.kartka ->
// kartka_edit adds a second upload and deletes a file. Then the real media cleaner on all three ways a photo or a
// video comes in (decision 56): `/up` and `/api/<id>/files` through the Worker's router, and inline base64 in
// kartka_publish through the MCP defaultDeps.
// The Access assertion is signed with the per-run key whose JWKS the Worker fetches, as in e2e.test.ts.

import type { MediaCleaner } from "../../src/media/index.ts";
import { mintContentToken } from "../../src/tokens.ts";
import { artifactStub } from "../../src/contracts.ts";
import { ORIGIN } from "../../src/hosts.ts";
import { env as baseEnv, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { handleUp } from "../../src/shell/up.ts";
import { FILE_NAME_HEADER, encodeFileName } from "@kartka/proto/files";
import {
  APP0,
  EOI,
  MDAT_PAYLOAD,
  SOI,
  XMP_APP1,
  box,
  bytes,
  cameraExif,
  contains,
  exifApp1,
  ftyp,
  hasSecret,
  join,
  jpegFrame,
  minimalExif,
  movie,
  same,
} from "../media/fixtures.ts";

type E2EEnv = { E2E_ACCESS_KEY: string };
const env = baseEnv as Env & E2EEnv;

/** The Worker's fetch handler as the edge calls it: every host, routed by Host (src/index.ts). */
const worker = {
  fetch: (input: string | URL | Request, init?: RequestInit): Promise<Response> =>
    exports.default.fetch(new Request(input, init)),
};
type Json = Record<string, unknown>;

const enc = new TextEncoder();
const OWNER = "uploader@example.com";

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function accessJwt(email: string): Promise<string> {
  const key = await crypto.subtle.importKey("jwk", JSON.parse(env.E2E_ACCESS_KEY) as JsonWebKey, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, [
    "sign",
  ]);
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", kid: "e2e", typ: "JWT" })));
  const payload = b64url(
    enc.encode(JSON.stringify({ iss: `https://${env.ACCESS_TEAM_DOMAIN}`, aud: [env.ACCESS_AUD], email, iat: now, exp: now + 600, sub: "e2e-up" })),
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

let rpcId = 1;

/** One tools/call on /mcp; the parsed text of its one block. */
async function tool(jwt: string, name: string, args: Json): Promise<{ isError: boolean; body: Json }> {
  const res = await worker.fetch(`${ORIGIN.shell}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      "Cf-Access-Jwt-Assertion": jwt,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId++, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(res.status).toBe(200);
  const text = await res.text();
  const line = (res.headers.get("content-type") ?? "").includes("text/event-stream")
    ? (text.split("\n").filter((l) => l.startsWith("data:")).at(-1)?.slice(5).trim() ?? "null")
    : text;
  const msg = JSON.parse(line) as { result: { isError?: boolean; content: { text: string }[] } };
  return { isError: msg.result.isError === true, body: JSON.parse(msg.result.content[0]?.text ?? "null") as Json };
}

async function ok(jwt: string, name: string, args: Json): Promise<Json> {
  const r = await tool(jwt, name, args);
  if (r.isError) throw new Error(`${name} failed: ${JSON.stringify(r.body)}`);
  return r.body;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The cleaner double: a "JPEG" loses its last 4 bytes (its "Exif"), anything else passes. */
const cleaner: MediaCleaner = (bytes, type) =>
  type === "image/jpeg" ? { ok: true, bytes: bytes.slice(0, -4), format: "jpeg", removed: ["exif"] } : { ok: true, bytes, format: null, removed: [] };

function jpeg(n: number, fill: number): Uint8Array {
  const b = new Uint8Array(n).fill(fill);
  b.set([0xff, 0xd8, 0xff, 0xe1], 0);
  return b;
}

type Answer = { path: string; upload: string; curl: string };

/** The request the agent's curl line makes (7.1: the URL and the type are only in curl). */
function curlRequest(a: Answer, bytes: Uint8Array): Request {
  const m = /^curl --fail-with-body -sS -X PUT -H 'Content-Type: ([^']+)' --data-binary @FILE '([^']+)'$/.exec(a.curl);
  if (!m?.[1] || !m[2]) throw new Error(`unexpected curl: ${a.curl}`);
  return new Request(m[2], { method: "PUT", body: bytes, headers: { "Content-Type": m[1], "Content-Length": String(bytes.byteLength) } });
}

/** What the agent's curl does with an answer. */
async function putFile(a: Answer, bytes: Uint8Array): Promise<Response> {
  return handleUp(curlRequest(a, bytes), env, cleaner);
}

async function declare(jwt: string, files: Record<string, Uint8Array>, ref?: string): Promise<Answer[]> {
  const list = await Promise.all(Object.entries(files).map(async ([path, b]) => ({ path, size: b.byteLength, sha256: await sha256(b) })));
  return (await ok(jwt, "kartka_upload", { ...(ref !== undefined ? { ref } : {}), files: list }))["files"] as Answer[];
}

/** The live rev, read from the DO: publish and edit answers no longer carry it (7.1). */
async function revOf(id: string, email: string): Promise<string> {
  const got = await artifactStub(env.ARTIFACT, id as never).getMeta({ kind: "member", email });
  if (!got.ok) throw new Error(`getMeta: ${got.error}`);
  return got.meta.rev;
}

/** A file of the live version on u.kartka, with a content token minted for that rev (the shell's own key). */
async function content(id: string, rev: string, path: string): Promise<Response> {
  const { token } = await mintContentToken(env.K_CONTENT, id as never, rev as never);
  return worker.fetch(`${ORIGIN.content}/${id}/${token}/${rev}/${path}`);
}

describe("end to end: kartka_upload -> PUT /up -> kartka_publish {upload} -> u.kartka -> kartka_edit", () => {
  it("stores the cleaned bytes, publishes them, and edits with a second upload and a delete", async () => {
    const jwt = await accessJwt(OWNER);
    const photo = jpeg(5000, 3);
    const notes = enc.encode("Bread, milk.\n");

    // 1. Declare: one URL per file on the shell host, for 15 minutes.
    const answers = await declare(jwt, { "photos/cat.jpg": photo, "notes.txt": notes });
    expect(answers.map((a) => a.path)).toEqual(["photos/cat.jpg", "notes.txt"]);
    for (const a of answers) expect(curlRequest(a, photo).url.startsWith(`${ORIGIN.shell}/up/`)).toBe(true);
    const [cat, txt] = answers as [Answer, Answer];

    // 2. PUT: the reply describes the stored (cleaned) bytes.
    const put = await putFile(cat, photo);
    expect(put.status).toBe(200);
    const cleaned = photo.slice(0, -4);
    expect(await put.json()).toEqual({ upload: cat.upload, path: "photos/cat.jpg", size: cleaned.byteLength, sha256: await sha256(cleaned), type: "image/jpeg", cleaned: true });
    // Text goes through the Worker's own route too (no cleaner needed for it).
    const viaRouter = await exports.default.fetch(curlRequest(txt, notes));
    expect(viaRouter.status).toBe(200);
    expect(await viaRouter.json()).toMatchObject({ upload: txt.upload, size: notes.byteLength, cleaned: false });

    // 3. Publish a new artifact from the unbound uploads.
    const page = '<!doctype html><html><body><img src="photos/cat.jpg"></body></html>';
    const pub = await ok(jwt, "kartka_publish", {
      title: "Cat",
      files: [{ path: "index.html", text: page }, { path: "photos/cat.jpg", upload: cat.upload }, { path: "notes.txt", upload: txt.upload }],
    });
    const id = String(pub["id"]);
    const rev = await revOf(id, OWNER);
    // The answer does not list the files (7.1); a binary file's read header does, each with its size and sha.
    const listed = (await ok(jwt, "kartka_read", { ref: id, path: "photos/cat.jpg" }))["files"] as { path: string; size: number }[];
    expect(listed.map(({ path, size }) => ({ path, size }))).toEqual([
      { path: "index.html", size: enc.encode(page).byteLength },
      { path: "notes.txt", size: notes.byteLength },
      { path: "photos/cat.jpg", size: cleaned.byteLength },
    ]);

    // 4. u.kartka serves exactly the stored bytes.
    const img = await content(id, rev, "photos/cat.jpg");
    expect(img.status).toBe(200);
    expect(img.headers.get("content-type")).toBe("image/jpeg");
    expect(new Uint8Array(await img.arrayBuffer())).toEqual(cleaned);
    const txtRes = await content(id, rev, "notes.txt");
    expect(await txtRes.text()).toBe("Bread, milk.\n");

    // 5. Single use: the URL is dead and the id cannot be published again.
    const again = await putFile(cat, photo);
    expect(again.status).toBe(404);
    await again.arrayBuffer();
    // The Worker marks the uploads used after the answer (7.1); until then the first publish still holds them.
    const reused = () => tool(jwt, "kartka_publish", { title: "Again", files: [{ path: "index.html", text: page }, { path: "photos/cat.jpg", upload: cat.upload }] });
    let reuse = await reused();
    for (let i = 0; i < 50 && reuse.body["error"] === "conflict"; i++) reuse = await reused();
    expect(reuse).toMatchObject({ isError: true, body: { error: "invalid", upload: cat.upload } });

    // 6. kartka_edit: a second upload bound to this artifact, and a delete, in one version.
    const dog = jpeg(3000, 9);
    const [dogAnswer] = (await declare(jwt, { "photos/dog.jpg": dog }, id)) as [Answer];
    expect((await putFile(dogAnswer, dog)).status).toBe(200);
    const edited = await ok(jwt, "kartka_edit", {
      ref: id,
      base_version: 1,
      edits: [{ old: '<img src="photos/cat.jpg">', new: '<img src="photos/cat.jpg"><img src="photos/dog.jpg">' }],
      files: [{ path: "photos/dog.jpg", upload: dogAnswer.upload }],
      delete: ["notes.txt"],
    });
    expect(edited).toMatchObject({ id, version: 2 });
    const rev2 = await revOf(id, OWNER);
    const files2 = (await ok(jwt, "kartka_read", { ref: id, path: "photos/dog.jpg" }))["files"] as { path: string }[];
    expect(files2.map((f) => f.path)).toEqual(["index.html", "photos/cat.jpg", "photos/dog.jpg"]);
    expect(new Uint8Array(await (await content(id, rev2, "photos/dog.jpg")).arrayBuffer())).toEqual(dog.slice(0, -4));
    expect(new Uint8Array(await (await content(id, rev2, "photos/cat.jpg")).arrayBuffer())).toEqual(cleaned);
    const gone = await content(id, rev2, "notes.txt");
    expect(gone.status).toBe(404);
    await gone.arrayBuffer();
    expect(await (await content(id, rev2, "index.html")).text()).toContain('<img src="photos/dog.jpg">');
  });
});

// ---------------------------------------------------------------------------------------------------------
// The real cleaner on every path (9.5, 9.8). Fixtures are the cleaner's own (apps/core/test/media): every location,
// camera and XMP value holds the word SECRET.

/** A JPEG with camera Exif (make, model, GPS, Orientation 6) and XMP; and the bytes the cleaner must store. */
const GPS_JPEG = bytes(SOI, APP0, exifApp1(cameraExif(false, 6)), XMP_APP1, jpegFrame(), EOI);
const GPS_JPEG_CLEAN = bytes(SOI, APP0, minimalExif(false, 6), jpegFrame(), EOI);
/** An MP4 with ©xyz, loci, the Apple location keys and make and model; cleaned in place, same size. */
const GPS_MP4 = join(same(ftyp("isom", "isom", "iso2", "mp41")), box("mdat", MDAT_PAYLOAD), movie());
/** HEIC: refused everywhere, with the hint to convert to JPEG. */
const HEIC = bytes(ftyp("heic", "mif1", "heic"), box("meta", new Uint8Array(8)).d);

function base64(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return btoa(s);
}

/** The agent's curl, through the shell Worker's router (the real cleaner). */
async function curlPut(a: Answer, b: Uint8Array): Promise<Response> {
  return exports.default.fetch(curlRequest(a, b));
}

/** A person's upload from the page, through the shell Worker's router. */
async function personUpload(id: string, token: string, b: Uint8Array, name: string): Promise<Response> {
  return exports.default.fetch(
    new Request(`${ORIGIN.shell}/api/${id}/files`, {
      method: "POST",
      body: b,
      headers: { Authorization: `Bearer ${token}`, "Content-Length": String(b.byteLength), [FILE_NAME_HEADER]: encodeFileName(name) },
    }),
  );
}

async function bodyOf(res: Response): Promise<Uint8Array> {
  return new Uint8Array(await res.arrayBuffer());
}

describe("end to end: location and camera metadata never reach storage (decision 56)", () => {
  it("cleans a JPEG and an MP4 on /up, /api and inline, keeps the orientation, and refuses HEIC on all three", async () => {
    expect(hasSecret(GPS_JPEG) && hasSecret(GPS_MP4.d)).toBe(true);
    const jwt = await accessJwt("media@example.com");

    // 1. Agent upload: the declared sha256 is of the original bytes; the reply describes the cleaned ones.
    const [jpg, mp4, heic] = (await declare(jwt, { "photos/gps.jpg": GPS_JPEG, "clips/gps.mp4": GPS_MP4.d, "photos/phone.jpg": HEIC })) as [
      Answer,
      Answer,
      Answer,
    ];
    const putJpg = await curlPut(jpg, GPS_JPEG);
    expect(putJpg.status).toBe(200);
    expect(await putJpg.json()).toMatchObject({ size: GPS_JPEG_CLEAN.byteLength, sha256: await sha256(GPS_JPEG_CLEAN), cleaned: true });
    const putMp4 = await curlPut(mp4, GPS_MP4.d);
    expect(putMp4.status).toBe(200);
    expect(await putMp4.json()).toMatchObject({ size: GPS_MP4.d.byteLength, sha256: await sha256(GPS_MP4.c), cleaned: true });
    const putHeic = await curlPut(heic, HEIC);
    expect(putHeic.status).toBe(422);
    expect(await putHeic.json()).toMatchObject({ error: "unsupported_media", code: "heif" });

    // 2. Inline base64: the same cleaner in the MCP publish; a HEIC is refused with the hint.
    const page = '<!doctype html><html><body><img src="photos/gps.jpg"><video src="clips/gps.mp4"></video></body></html>';
    const refused = await tool(jwt, "kartka_publish", {
      title: "Refused",
      files: [{ path: "index.html", text: page }, { path: "photos/phone.jpg", base64: base64(HEIC) }],
    });
    expect(refused.isError).toBe(true);
    expect(refused.body).toMatchObject({ error: "unsupported_media", path: "photos/phone.jpg" });
    expect(String(refused.body["reason"])).toContain("JPEG");
    const pub = await ok(jwt, "kartka_publish", {
      title: "Trip",
      files: [
        { path: "index.html", text: page },
        { path: "photos/gps.jpg", upload: jpg.upload },
        { path: "clips/gps.mp4", upload: mp4.upload },
        { path: "inline/gps.jpg", base64: base64(GPS_JPEG) },
        { path: "inline/gps.mp4", base64: base64(GPS_MP4.d) },
      ],
    });
    const id = String(pub["id"]);
    const rev = await revOf(id, "media@example.com");
    for (const [path, want] of [
      ["photos/gps.jpg", GPS_JPEG_CLEAN],
      ["clips/gps.mp4", GPS_MP4.c],
      ["inline/gps.jpg", GPS_JPEG_CLEAN],
      ["inline/gps.mp4", GPS_MP4.c],
    ] as const) {
      const got = await bodyOf(await content(id, rev, path));
      expect(got, path).toEqual(want);
      expect(hasSecret(got), path).toBe(false);
    }
    // Orientation survives in a minimal Exif.
    expect(contains(GPS_JPEG_CLEAN, minimalExif(false, 6))).toBe(true);

    // 3. A person's upload from the page (/api/<id>/files, link level data).
    const link = await ok(jwt, "link_create", { ref: id, person: "Ann", level: "data" });
    const token = new URL(String(link["url"])).pathname.split("/")[2] ?? "";
    for (const [name, dirty, want, type] of [
      ["IMG_0001.jpg", GPS_JPEG, GPS_JPEG_CLEAN, "image/jpeg"],
      ["clip.mp4", GPS_MP4.d, GPS_MP4.c, "video/mp4"],
    ] as const) {
      const res = await personUpload(id, token, dirty, name);
      expect(res.status, name).toBe(200);
      const { url } = (await res.json()) as { url: string };
      const file = await worker.fetch(url);
      expect(file.headers.get("content-type"), name).toBe(type);
      const got = await bodyOf(file);
      expect(got, name).toEqual(want);
      expect(hasSecret(got), name).toBe(false);
    }
    const files = (await ok(jwt, "files_list", { ref: id }))["files"] as { name: string; size: number }[];
    expect(files.map((f) => [f.name, f.size]).sort()).toEqual([
      ["IMG_0001.jpg", GPS_JPEG_CLEAN.byteLength],
      ["clip.mp4", GPS_MP4.c.byteLength],
    ]);
    const heicRes = await personUpload(id, token, HEIC, "IMG_0002.HEIC");
    expect(heicRes.status).toBe(415);
    expect(await heicRes.json()).toMatchObject({ error: "invalid" });
    expect(((await ok(jwt, "files_list", { ref: id }))["files"] as unknown[]).length).toBe(2);
  });
});
