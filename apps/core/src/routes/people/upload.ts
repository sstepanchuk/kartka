// `POST /api/<id>/files` (ARCHITECTURE 9.5): one person's upload, the DO call of the row `api` (table.ts), which
// servePeople runs after the method, the id and the token's MAC. Body = the raw file, name in FILE_NAME_HEADER, token
// (link, owner, the chat viewer's view session 4.7, or a follow) in `Authorization: Bearer`. Order matters for cost:
// the size is checked before more than the first 64 bytes of the body are read and before any DO request. Then the
// DO records the file (level, revocation and trash are only known there), and only an accepted upload is streamed
// into R2: a refused one costs no R2 write and is never buffered. An accepted upload costs one DO request and one R2
// put.
// Photos and videos (9.5, decision 56) are read whole (at most 25 MB) and cleaned of location and camera metadata
// before they are recorded, so the row has the cleaned size and only cleaned bytes are stored. The DO is asked
// first (canUpload, which writes nothing), so a link that may not upload never makes the shell hold or clean a
// body, and the shared hold budget (edge/hold.ts) keeps parallel uploads within the isolate's memory. A media upload
// costs two DO requests; a refusal by the cleaner (HEIC, a broken file) costs one and no R2 write.
// A follow token `<A>~<root>` (4.11 item 7) takes no slot (as a link), and A vouches after the size checks, just
// before the first request to this card's DO: one more DO request. A media upload asks A once more after the body
// is read, just before the record: two more DO requests in all. Every answer is the row's (answers.ts API_ANSWERS).

import { type Caller } from "../../contracts/artifact-rpc.ts";
import type { Err, Ok } from "../../contracts/fault.ts";
import { fileKey } from "../../contracts/r2-keys.ts";
import type { ArtifactStub } from "../../contracts/stubs.ts";
import type { EdgeDeps } from "../../deps.ts";
import { contentFileUrl } from "@kartka/site/address";
import { needsCleaning } from "../../media/index.ts";
import { mintContentToken } from "../../tokens/mac.ts";
import { FILE_MAX_BYTES } from "@kartka/proto/data";
import { newFileId, type ArtifactId } from "@kartka/proto/ids";
import { decodeFileName, FILE_NAME_HEADER } from "@kartka/proto/files";
import { hold } from "../../edge/hold.ts";
import { contentLength, pumpExact, readExact, readHead, type Mismatch } from "../../edge/body.ts";
import { SNIFF_BYTES, sniffType } from "../../media/sniff.ts";
import type { Outcome, Refused } from "./answers.ts";
import { reach } from "./serve.ts";
import type { CallContext, LateFollow, PeopleProof, Success } from "./table.ts";

/** The token of `Authorization: Bearer <token>`; null without one. */
export function bearerToken(header: string | null): string | null {
  return header !== null && header.startsWith("Bearer ") ? header.slice(7).trim() : null;
}

const no = <O extends Outcome>(error: O): Err<O> => ({ ok: false, error });

async function drop(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<void> {
  await reader.cancel().catch(() => {});
}

/**
 * A body that is not its declared length: `too_large` past 25 MB, else `invalid`. A long one is counted on without
 * being kept, to tell too large from merely wrong.
 */
async function mismatch(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  m: Mismatch,
): Promise<Err<"too_large" | "invalid">> {
  if (m.kind === "short") return no("invalid");
  let n = m.seen;
  while (n <= FILE_MAX_BYTES) {
    const { done, value } = await reader.read();
    if (done) return no("invalid");
    n += value.byteLength;
  }
  await drop(reader);
  return no("too_large");
}

/** A follow's claims from A's vouch (uncounted), or A's refusal; any other caller's own. */
async function claimsOf(caller: Caller | LateFollow): Promise<Ok<{ claims: Caller }> | Refused> {
  return caller.kind === "follow_root" ? caller.vouch() : { ok: true, claims: caller };
}

export async function upload(c: CallContext<PeopleProof, object, "late">): Promise<Ok<Success["json"]> | Refused> {
  const { deps, request, id } = c;
  const length = contentLength(request.headers);
  if (length === "absent") return no("length");
  if (length === "bad") return no("invalid");
  if (length > FILE_MAX_BYTES) return no("too_large");
  if (length === 0 || request.body === null) return no("invalid");

  const reader = request.body.getReader();
  const { head, ended } = await readHead(reader, SNIFF_BYTES);
  // Mismatches visible in the head are refused before the DO.
  if (head.byteLength > length) return mismatch(reader, { kind: "long", seen: head.byteLength });
  if (ended && head.byteLength < length) return no("invalid");
  // A follow (4.11 item 7): A's MAC held; A vouches now, after the size checks, just before this card's DO.
  const first = await claimsOf(c.caller);
  if (!first.ok) {
    await drop(reader);
    return first;
  }
  const name = decodeFileName(request.headers.get(FILE_NAME_HEADER));
  const type = sniffType(head.subarray(0, SNIFF_BYTES), name);
  const stub = deps.artifact(id);
  const file = { name, type, length };
  if (!needsCleaning(head, type)) return store(deps, stub, first.claims, id, file, head, reader, null);

  // Photos and videos: the DO says yes before the body is held, then it is read whole and cleaned.
  const may = await reach(() => stub.canUpload(first.claims, length));
  if (!may.ok) {
    await drop(reader);
    return may;
  }
  const release = await hold(length);
  if (release === null) {
    await drop(reader);
    return { ok: false, error: "busy", reason: "too many large uploads at once; try again" };
  }
  try {
    const whole = await readExact(reader, length, head);
    if (!(whole instanceof Uint8Array)) return await mismatch(reader, whole);
    const result = deps.clean(whole, type);
    if (!result.ok) return { ok: false, error: "unsupported_media", reason: result.reason };
    // The body may take long, and this card cannot see A's rows: A vouches again just before the record, so a revoke,
    // a trash or a dropped edge on A in the meantime refuses it (4.11 item 7).
    const again = await claimsOf(c.caller);
    if (!again.ok) return again;
    return await store(deps, stub, again.claims, id, file, head, reader, result.bytes);
  } finally {
    release();
  }
}

/**
 * Records the file, then puts it: `cleaned` when the cleaner ran, else the rest of the body streamed after `head`.
 * The row has the size of what is stored.
 */
async function store(
  deps: EdgeDeps,
  stub: ArtifactStub,
  claims: Caller,
  id: ArtifactId,
  file: { name: string; type: string; length: number },
  head: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
  cleaned: Uint8Array | null,
): Promise<Ok<Success["json"]> | Refused> {
  const { name, type, length } = file;
  const fileId = newFileId();
  const key = fileKey(id, fileId);
  const recorded = await reach(() =>
    stub.recordFile(claims, { id: fileId, name, type, size: cleaned?.byteLength ?? length }),
  );
  if (!recorded.ok) {
    await drop(reader);
    return recorded;
  }

  const meta = { httpMetadata: { contentType: type }, customMetadata: { name } };
  let failure: Refused | null = null;
  try {
    if (cleaned !== null) {
      await deps.bucket.put(key, cleaned, meta);
    } else {
      // R2 needs a known length; FixedLengthStream carries the declared one, and pumpExact checks the body against it.
      const { readable, writable } = new FixedLengthStream(length);
      await Promise.all([
        deps.bucket.put(key, readable, meta),
        // A body of another length, or one whose reading failed, is the client's: 413 past 25 MB, else 400. Storage
        // that stops taking it is the server's, as a put that fails is: 502, so the client may try again (item B27).
        pumpExact(reader, writable, length, head).then((f) => {
          if (f === null) return;
          if (f.kind !== "write") failure = no(f.kind === "long" && f.seen > FILE_MAX_BYTES ? "too_large" : "invalid");
          throw new Error("the body did not reach R2 whole");
        }),
      ]);
    }
  } catch {
    // The row was recorded first; without the object it must go too. `defer` keeps the cleanup alive when the
    // failure is the client going away, which may cancel this handler.
    const cleanup = Promise.all([
      deps.bucket.delete(key).catch(() => {}),
      stub.forgetFile(claims, fileId).catch(() => {}),
    ]);
    deps.defer(cleanup);
    await cleanup;
    return failure ?? no("unavailable");
  }
  // The token is signed for the rev that was current when the DO recorded the file; uploads open under any rev.
  const { token: ct } = await mintContentToken(deps.keys.content, id, recorded.rev);
  return { ok: true, body: { id: fileId, url: contentFileUrl(id, ct, recorded.rev, fileId) } };
}
