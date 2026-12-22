// `PUT /up/<space id>.<secret>` (ARCHITECTURE 4.8, 8, 9.8 step 2): one staged agent upload, sent by `curl` from the
// agent's sandbox. The token's shape, its space id (`idFromString`) and the secret's length are checked before any
// DO; then the Space DO finds the row by the secret's hash. The token has no MAC, so a well-formed token with a real
// space id costs one Space request: the one route where a guess reaches a DO (MODULES 11.0).
//
// The declared size and sha256 are of the original bytes, so the length, the hash and the replay check use them. The
// media cleaner then runs on those bytes with the path's type, and the cleaned bytes are what is staged and recorded.
// A refusal or a mismatch leaves the upload waiting, so the agent can PUT again. Unknown, used and expired tokens all
// get the same 404. No CORS: agents call this from a shell. Never log the token or the URL.

import { parseUploadToken, spaceStubById, stagedKey, uploadKeyOf, type UploadId, type UploadRecord } from "@kartka/core/contracts";
import type { MediaCleaner } from "@kartka/core/media";
import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { hold } from "./hold.ts";
import { json } from "./http.ts";

const LENGTH_RE = /^[0-9]{1,15}$/;

/** One body for every token that opens nothing, so the answer does not tell which part was wrong. */
function notFound(): Response {
  return json(404, { error: "not_found", reason: "unknown, used or expired upload URL: call kartka_upload again" });
}

function conflict(): Response {
  return json(409, { error: "conflict", reason: "this upload is already stored with other bytes: call kartka_upload again" });
}

async function drop(request: Request): Promise<void> {
  await request.body?.cancel().catch(() => {});
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** The whole body when it is exactly `length` bytes, else null. Never holds more than `length` bytes. */
async function readExactly(body: ReadableStream<Uint8Array> | null, length: number): Promise<Uint8Array | null> {
  if (body === null) return null;
  const out = new Uint8Array(length);
  const reader = body.getReader();
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > length) {
      await reader.cancel().catch(() => {});
      return null;
    }
    out.set(value, n);
    n += value.byteLength;
  }
  return n === length ? out : null;
}

/** The reply: the stored (cleaned) bytes' size and sha256. */
function stored(r: UploadRecord): Response {
  if (r.stored === null) return notFound();
  return json(200, { upload: r.id, path: r.path, size: r.stored.size, sha256: r.stored.sha256, type: r.type, cleaned: r.stored.cleaned });
}

export async function handleUp(request: Request, env: Env, clean: MediaCleaner): Promise<Response> {
  if (request.method !== "PUT") {
    await drop(request);
    const res = json(405, { error: "method_not_allowed", reason: "PUT the file's bytes" });
    res.headers.set("Allow", "PUT");
    return res;
  }
  const parsed = parseUploadToken(new URL(request.url).pathname.split("/")[2] ?? "");
  const key = parsed === null ? null : await uploadKeyOf(parsed.secret);
  const stub = parsed === null || key === null ? null : spaceStubById(env.SPACE, parsed.spaceId);
  if (parsed === null || key === null || stub === null) {
    await drop(request);
    return notFound();
  }

  const lengthText = request.headers.get("Content-Length");
  if (lengthText === null) {
    await drop(request);
    return json(411, { error: "length_required", reason: "send Content-Length (curl --data-binary @FILE does)" });
  }
  if (!LENGTH_RE.test(lengthText)) {
    await drop(request);
    return json(400, { error: "invalid", reason: "bad Content-Length" });
  }
  const length = Number(lengthText);
  if (length > FILE_MAX_BYTES) {
    await drop(request);
    return json(413, { error: "too_large", max: FILE_MAX_BYTES });
  }

  let rec: UploadRecord | null;
  try {
    rec = await stub.uploadFind(key.id, key.tokenHash, Date.now());
  } catch {
    await drop(request);
    return json(502, { error: "unavailable" });
  }
  if (rec === null) {
    await drop(request);
    return notFound();
  }
  const done = rec.state === "stored";
  const sizeMismatch = () =>
    json(400, { error: "size_mismatch", size: rec.size, reason: "the body is not the declared size; the URL still works" });
  if (length !== rec.size) {
    await drop(request);
    return done ? conflict() : sizeMismatch();
  }
  // The body and its cleaned copy count toward the isolate's hold budget, like people's uploads.
  const release = await hold(length);
  if (release === null) {
    await drop(request);
    const busy = json(503, { error: "unavailable", reason: "too many large uploads at once; run the same curl again" });
    busy.headers.set("Retry-After", "5");
    return busy;
  }
  try {
    return await receive(request, env, clean, stub, rec, parsed.spaceId, key, length, done, sizeMismatch);
  } finally {
    release();
  }
}

/** Reads, checks, cleans and stages the body of a PUT whose length matched the declared size. */
async function receive(
  request: Request,
  env: Env,
  clean: MediaCleaner,
  stub: NonNullable<ReturnType<typeof spaceStubById>>,
  rec: UploadRecord,
  spaceId: string,
  key: { id: UploadId; tokenHash: string },
  length: number,
  done: boolean,
  sizeMismatch: () => Response,
): Promise<Response> {
  const bytes = await readExactly(request.body, length);
  if (bytes === null) return done ? conflict() : sizeMismatch();
  const sha = await sha256Hex(bytes);
  if (sha !== rec.sha256) {
    return done ? conflict() : json(400, { error: "sha256_mismatch", reason: "the bytes do not match the declared sha256; the URL still works" });
  }
  // The same bytes after success: the stored result again, nothing written.
  if (done) return stored(rec);

  const cleaned = clean(bytes, rec.type);
  if (!cleaned.ok) return json(422, { error: "unsupported_media", code: cleaned.code, reason: cleaned.reason });
  const storedSha = cleaned.bytes === bytes ? sha : await sha256Hex(cleaned.bytes);
  let after: UploadRecord | null;
  try {
    // Deterministic cleaning: a racing PUT of the same bytes writes the same object.
    await env.BUCKET.put(stagedKey(spaceId, key.id), cleaned.bytes, {
      httpMetadata: { contentType: rec.type },
      customMetadata: { sha256: storedSha },
    });
    after = await stub.uploadStored(key.id, key.tokenHash, { size: cleaned.bytes.byteLength, sha256: storedSha, cleaned: cleaned.removed.length > 0 }, Date.now());
  } catch {
    return json(502, { error: "unavailable" });
  }
  // Null: the token expired meanwhile; the object goes with the lifecycle rule.
  return after === null ? notFound() : stored(after);
}
