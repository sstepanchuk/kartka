// `POST /api/<id>/files` (ARCHITECTURE 9.5): one person's upload. Body = the raw file, name in FILE_NAME_HEADER,
// token (link, owner or the chat viewer's view session, 4.7) in `Authorization: Bearer`. Order matters for cost:
// method, id, HMAC and size are all checked before more than the first 64 bytes of the body are read and before
// any DO request. Then the DO records the file (level, revocation and trash are only known there), and only an
// accepted upload is streamed into R2: a refused one costs no R2 write and is never buffered. An accepted upload
// costs one DO request and one R2 put.
// Photos and videos (9.5, decision 56) are read whole (at most 25 MB) and cleaned of location and camera metadata
// before they are recorded, so the row has the cleaned size and only cleaned bytes are stored. The DO is asked
// first (canUpload, which writes nothing), so a link that may not upload never makes the shell hold or clean a
// body, and the shared hold budget (hold.ts) keeps parallel uploads within the isolate's memory. A media upload
// costs two DO requests; a refusal by the cleaner (HEIC, a broken file) costs one and no R2 write.
// A follow token `<A>~<root>` (4.11 item 7) is checked for A's MAC with the token, takes no slot (as a link), and A
// vouches after the size checks, just before the first request to this card's DO: one more DO request. A media
// upload asks A once more after the body is read, just before the record: two more DO requests in all. A bad
// follow token is 401, any refusal by A or B 404, level `view` 403.
// CORS for the chat viewer is the router's (router.ts).

import { artifactStub, fileKey, HTTP_STATUS, type Caller } from "../contracts.ts";
import { followRoot, isFollowToken, vouchFollow } from "./follow.ts";
import { contentFileUrl } from "../hosts.ts";
import { cleanMedia, needsCleaning } from "../media/index.ts";
import { mintContentToken, verifySocketToken } from "../tokens.ts";
import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { isArtifactId, newFileId, type ArtifactId } from "@kartka/proto/ids";
import { decodeFileName, FILE_NAME_HEADER } from "@kartka/proto/files";
import { hold } from "../hold.ts";
import { json, text } from "./http.ts";
import { SNIFF_BYTES, sniffType } from "./sniff.ts";

const LENGTH_RE = /^[0-9]{1,15}$/;

export function bearerToken(header: string | null): string {
  return header !== null && header.startsWith("Bearer ") ? header.slice(7).trim() : "";
}

/** The first chunks of the body, at least `want` bytes unless the body is shorter (`ended`: nothing more). */
export async function readHead(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  want: number,
): Promise<{ head: Uint8Array; ended: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  let ended = false;
  while (size < want) {
    const { done, value } = await reader.read();
    if (done) {
      ended = true;
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  if (chunks.length === 1 && chunks[0] !== undefined) return { head: chunks[0], ended };
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return { head: out, ended };
}

/** A body longer than declared: counts the rest without keeping it, to tell too large from merely wrong. */
async function overrun(reader: ReadableStreamDefaultReader<Uint8Array>, seen: number): Promise<Response> {
  let n = seen;
  while (n <= FILE_MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) return json(400, { error: "invalid" });
    n += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return json(413, { error: "too_large" });
}

/**
 * The whole body, `head` first, when it is exactly `length` bytes; else the answer for the mismatch (413 past
 * 25 MB, 400 otherwise). Never holds more than `length` bytes.
 */
async function readAll(head: Uint8Array, reader: ReadableStreamDefaultReader<Uint8Array>, length: number): Promise<Uint8Array | Response> {
  const out = new Uint8Array(length);
  out.set(head);
  let n = head.byteLength;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (n + value.byteLength > length) return overrun(reader, n + value.byteLength);
    out.set(value, n);
    n += value.byteLength;
  }
  return n === length ? out : json(400, { error: "invalid" });
}

/** Why the body did not match its declared length. */
class BodyMismatch extends Error {
  readonly tooLarge: boolean;
  constructor(tooLarge: boolean) {
    super("body length differs from Content-Length");
    this.tooLarge = tooLarge;
  }
}

/** `head` then the rest of `reader`, into `writable`; throws BodyMismatch unless exactly `length` bytes came. */
async function pump(head: Uint8Array, reader: ReadableStreamDefaultReader<Uint8Array>, writable: WritableStream, length: number): Promise<void> {
  const writer = writable.getWriter();
  try {
    let n = head.byteLength;
    if (n > length) throw new BodyMismatch(n > FILE_MAX_BYTES);
    if (n > 0) await writer.write(head);
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.byteLength;
      if (n > length) throw new BodyMismatch(n > FILE_MAX_BYTES);
      await writer.write(value);
    }
    if (n !== length) throw new BodyMismatch(false);
    await writer.close();
  } catch (e) {
    await writer.abort(e).catch(() => {});
    await reader.cancel().catch(() => {});
    throw e;
  }
}

export async function handleUpload(request: Request, env: Env, id: string, ctx?: ExecutionContext): Promise<Response> {
  if (request.method !== "POST") return text(405, "Method not allowed");
  if (!isArtifactId(id)) return text(404, "Not found");
  const token = bearerToken(request.headers.get("Authorization"));
  // A follow (4.11 item 7): A's MAC here; A's vouch after the size checks, just before this card's DO.
  const follow = isFollowToken(token) ? await followRoot(env, id, token, { slot: false }) : null;
  let claims: Caller | null = follow === null ? await verifySocketToken({ link: env.K_LINK, view: env.K_VIEW }, id, token) : null;
  if (follow === null ? claims === null : !follow.ok) return text(401, "Unauthorized");

  const lengthText = request.headers.get("Content-Length");
  if (lengthText === null) return json(411, { error: "invalid" });
  if (!LENGTH_RE.test(lengthText)) return json(400, { error: "invalid" });
  const length = Number(lengthText);
  if (length > FILE_MAX_BYTES) return json(413, { error: "too_large" });
  if (length === 0 || request.body === null) return json(400, { error: "invalid" });

  const reader = request.body.getReader();
  const { head, ended } = await readHead(reader, SNIFF_BYTES);
  // Mismatches visible in the head are refused before the DO.
  if (head.byteLength > length) return overrun(reader, head.byteLength);
  if (ended && head.byteLength < length) return json(400, { error: "invalid" });
  if (follow?.ok === true) {
    const f = await vouchFollow(env, id, follow, false);
    if (!f.ok) {
      await reader.cancel().catch(() => {});
      return f.why === "unavailable" ? json(502, { error: "unavailable" }) : json(404, { error: "not_found" });
    }
    claims = f.claims;
  }
  if (claims === null) return text(401, "Unauthorized");
  const name = decodeFileName(request.headers.get(FILE_NAME_HEADER));
  const type = sniffType(head.subarray(0, SNIFF_BYTES), name);
  const stub = artifactStub(env.ARTIFACT, id);
  if (!needsCleaning(head, type)) return store(env, ctx, stub, claims, id, { name, type, length }, head, reader, null);

  // Photos and videos: the DO says yes before the body is held, then it is read whole and cleaned.
  let may: Awaited<ReturnType<typeof stub.canUpload>>;
  try {
    may = await stub.canUpload(claims, length);
  } catch {
    await reader.cancel().catch(() => {});
    return json(502, { error: "unavailable" });
  }
  if (!may.ok) {
    await reader.cancel().catch(() => {});
    return json(HTTP_STATUS[may.error], { error: may.error });
  }
  const release = await hold(length);
  if (release === null) {
    await reader.cancel().catch(() => {});
    const busy = json(503, { error: "unavailable", reason: "too many large uploads at once; try again" });
    busy.headers.set("Retry-After", "5");
    return busy;
  }
  try {
    const whole = await readAll(head, reader, length);
    if (whole instanceof Response) return whole;
    const result = cleanMedia(whole, type);
    if (!result.ok) return json(415, { error: "invalid", reason: result.reason });
    if (follow?.ok === true) {
      // The body may take long, and this card cannot see A's rows: A vouches again just before the record, so a
      // revoke, a trash or a dropped edge on A in the meantime refuses it (4.11 item 7).
      const again = await vouchFollow(env, id, follow, false);
      if (!again.ok) return again.why === "unavailable" ? json(502, { error: "unavailable" }) : json(404, { error: "not_found" });
      claims = again.claims;
    }
    return await store(env, ctx, stub, claims, id, { name, type, length }, head, reader, result.bytes);
  } finally {
    release();
  }
}

/**
 * Records the file, then puts it: `cleaned` when the cleaner ran, else the rest of the body streamed after `head`.
 * The row has the size of what is stored.
 */
async function store(
  env: Env,
  ctx: ExecutionContext | undefined,
  stub: ReturnType<typeof artifactStub>,
  claims: Caller,
  id: ArtifactId,
  file: { name: string; type: string; length: number },
  head: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  cleaned: Uint8Array | null,
): Promise<Response> {
  const { name, type, length } = file;
  const size = cleaned?.byteLength ?? length;
  const fileId = newFileId();
  const key = fileKey(id, fileId);

  let recorded: Awaited<ReturnType<typeof stub.recordFile>>;
  try {
    recorded = await stub.recordFile(claims, { id: fileId, name, type, size });
  } catch {
    await reader.cancel().catch(() => {});
    return json(502, { error: "unavailable" });
  }
  if (!recorded.ok) {
    await reader.cancel().catch(() => {});
    return json(HTTP_STATUS[recorded.error], { error: recorded.error });
  }

  const meta = { httpMetadata: { contentType: type }, customMetadata: { name } };
  let failure: Response | null = null;
  try {
    if (cleaned !== null) {
      await env.BUCKET.put(key, cleaned, meta);
    } else {
      // R2 needs a known length; FixedLengthStream carries the declared one, and pump() checks the body against it.
      const { readable, writable } = new FixedLengthStream(length);
      await Promise.all([
        env.BUCKET.put(key, readable, meta),
        pump(head, reader, writable, length).catch((e: unknown) => {
          failure = e instanceof BodyMismatch && e.tooLarge ? json(413, { error: "too_large" }) : json(400, { error: "invalid" });
          throw e;
        }),
      ]);
    }
  } catch {
    // The row was recorded first; without the object it must go too. waitUntil keeps the cleanup alive when the
    // failure is the client going away, which may cancel this handler.
    const cleanup = Promise.all([env.BUCKET.delete(key).catch(() => {}), stub.forgetFile(claims, fileId).catch(() => {})]);
    ctx?.waitUntil(cleanup);
    await cleanup;
    return failure ?? json(502, { error: "unavailable" });
  }
  // The token is signed for the rev that was current when the DO recorded the file; uploads open under any rev.
  const { token: ct } = await mintContentToken(env.K_CONTENT, id, recorded.rev);
  return json(200, { id: fileId, url: contentFileUrl(id, ct, recorded.rev, fileId) });
}
